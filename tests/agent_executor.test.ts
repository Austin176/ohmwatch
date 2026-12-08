// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as executorModule from '../src/agent/executor.ts';
import {
  assertValidStepTransition,
  canTransitionStepStatus,
  collectAncestorStepIds,
  evaluateDagDependencies,
  evaluatePlanCondition,
  executeValidatedPlan,
  isSupportedPlanCondition,
  isTerminalStepStatus,
  listSupportedPlanConditions,
  listTerminalStepStatuses,
  runPlannedAgent,
  type PlanExecutionContext,
  type StepExecutionRecord,
} from '../src/agent/executor.ts';
import {
  buildTrustedPlanEnvelope,
  createExecutionPlan,
  isTrustedPlanEnvelope,
  validateExecutionPlan,
  type ExecutionPlan,
  type PlanCondition,
  type PlanStep,
  type StepExecutionStatus,
  type TrustedPlanEnvelope,
} from '../src/agent/planner.ts';
import { defaultToolErrorMapper } from '../src/agent/policy.ts';
import { runBoundedAgent } from '../src/agent/runtime.ts';
import type { TypedLlmProvider } from '../src/llm/provider.ts';
import {
  DEFAULT_TOOL_REGISTRY,
  MAX_DATASHEET_FACT_PIN_RULES,
  MAX_DATASHEET_FACTS,
  MAX_DATASHEET_UNMATCHED_COMPONENT_REFS,
  MAX_DATASHEET_UNMATCHED_PART_NUMBERS,
  MAX_DATASHEET_WARNINGS,
  MAX_INSPECT_COMPONENTS,
  UnifiedToolRegistry,
} from '../src/agent/toolRegistry.ts';
import type { ToolChannel, ToolDescriptor, ToolDispatchOutcome, ToolExecutionContext } from '../src/agent/types.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { computeDirectoryHash } from '../src/security/integrity.ts';

function makeTempProject(parentDir: string, name: string): string {
  const dir = join(parentDir, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

function makeStm32Snapshot(projectName: string): ProjectSnapshot {
  return {
    projectName,
    capturedAt: '2026-12-06T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_stm32',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '1', name: 'VDD', net: '3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: '' },
        ],
      },
      {
        uniqueId: 'u_unann',
        designator: 'U?',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: [
          { number: '16', name: 'VCC', net: '3V3' },
          { number: '4', name: 'V3', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [
      {
        name: '3V3',
        pins: [
          { uniqueId: 'u_stm32', designator: 'U1', pinNumber: '1', pinName: 'VDD' },
          { uniqueId: 'u_unann', designator: 'U?', pinNumber: '16', pinName: 'VCC' },
          { uniqueId: 'u_unann', designator: 'U?', pinNumber: '4', pinName: 'V3' },
        ],
      },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'u_stm32', designator: 'U1', pinNumber: '2', pinName: 'VSS' },
          { uniqueId: 'u_unann', designator: 'U?', pinNumber: '1', pinName: 'GND' },
        ],
      },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    unannotatedFromSource: ['U?[CH340C]'],
  };
}

function readAuditEvents(store: WorkflowStore): Array<Record<string, unknown>> {
  const raw = readFileSync(store.auditLogPath, 'utf-8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function cloneDefaultRegistryWithOverride(
  overrideName: string,
  overridePatch: Partial<ToolDescriptor>,
): UnifiedToolRegistry {
  const descriptors = DEFAULT_TOOL_REGISTRY.listDescriptors().map((d) =>
    d.name === overrideName ? { ...d, ...overridePatch } : d,
  );
  const reg = new UnifiedToolRegistry(descriptors);
  reg.seal();
  return reg;
}

class SpyRegistry extends UnifiedToolRegistry {
  readonly dispatched: Array<{
    channel: ToolChannel;
    toolName: string;
    args: unknown;
    hadFixCap: boolean;
  }> = [];

  constructor(base: UnifiedToolRegistry = DEFAULT_TOOL_REGISTRY) {
    super(base.listDescriptors());
    this.seal();
  }

  override async dispatch(
    channel: ToolChannel,
    rawToolName: string,
    rawArgs: unknown,
    ctx: Omit<ToolExecutionContext, 'channel'>,
  ): Promise<ToolDispatchOutcome> {
    this.dispatched.push({
      channel,
      toolName: rawToolName,
      args: rawArgs,
      hadFixCap: Boolean(ctx.trustedPlanFixCapability),
    });
    return super.dispatch(channel, rawToolName, rawArgs, ctx);
  }
}

test('2C-B-01 & 2C-B-04 & 2C-B-12: normal serial execution dispatches strictly via Registry and produces deterministic report without Provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-01-'));
  try {
    const projDir = makeTempProject(root, 'stm32-board');
    const store = new WorkflowStore(join(root, 'state'));
    const hashBefore = computeDirectoryHash(projDir);
    const spyRegistry = new SpyRegistry();

    const result = await runPlannedAgent({
      projectPath: projDir,
      task: '检查当前 STM32 工程的电气安全与规格书约束并汇总报告',
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('stm32-board'),
    });

    assert.equal(result.state, 'SUCCEEDED');
    assert.equal(result.completeness, 'COMPLETE');
    assert.ok(result.scanId && result.scanId.startsWith('scan_'));
    assert.ok(result.planDigest && result.planDigest.length === 64);
    assert.equal(result.authorizedProjectId, 'stm32-board');
    assert.deepEqual(result.topologicalOrder, ['step_scan', 'step_inspect', 'step_datasheet', 'step_report']);

    // Verify all tool calls went strictly through Registry on Agent channel with no FixPlan capability
    assert.deepEqual(
      spyRegistry.dispatched.map((d) => d.toolName),
      ['scan', 'inspect_project', 'query_datasheet'],
    );
    for (const call of spyRegistry.dispatched) {
      assert.equal(call.channel, 'agent');
      assert.equal(call.hadFixCap, false);
    }

    // Verify every step finished OK and deterministic report exists without any LLM Provider
    for (const stepId of result.topologicalOrder) {
      assert.equal(result.stepResults[stepId]?.status, 'OK');
    }
    assert.ok(result.report);
    assert.equal(result.report?.completeness, 'COMPLETE');
    assert.equal(result.report?.scanId, result.scanId);
    assert.ok((result.report?.deterministicFindingCount ?? 0) >= 1);
    assert.equal(result.report?.inspectedComponentCount, 2);
    assert.ok((result.report?.datasheetFactCount ?? 0) >= 1);
    assert.equal(result.report?.failedOrSkippedSteps.length, 0);
    assert.match(result.summaryText, /completeness=COMPLETE/);

    // Original PCB project directory untouched, zero FixPlans created
    assert.equal(computeDirectoryHash(projDir), hashBefore);
    assert.equal(readdirSync(store.plansDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-02: rejects invalid plan (tampered baseline, forbidden tool, cycle) before executing any tool', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-02-'));
  try {
    const projDir = makeTempProject(root, 'bad-plan-proj');
    const store = new WorkflowStore(join(root, 'state'));
    const spyRegistry = new SpyRegistry();
    const task = '只读检查工程';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // Forbidden tool injected
    const forbiddenPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'step_evil',
          title: 'Evil',
          goal: 'Run shell',
          kind: 'tool',
          toolName: 'shell',
          allowedTools: ['shell'],
          dependsOn: ['step_scan'],
          condition: { type: 'has_scan_id' },
          status: 'PENDING',
          retrySafety: 'UNSAFE',
          idempotent: false,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...basePlan.steps[basePlan.steps.length - 1],
          dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_evil'],
        },
      ],
    };

    const res1 = await executeValidatedPlan({
      plan: forbiddenPlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('bad-plan-proj'),
    });
    assert.equal(res1.state, 'REJECTED');
    assert.equal(res1.completeness, 'SECURITY_HALTED');
    assert.equal(res1.errorCode, 'FORBIDDEN_TOOL');
    assert.equal(spyRegistry.dispatched.length, 0, 'zero tools may execute on invalid plan');

    // Cyclic DAG
    const cyclicPlan: ExecutionPlan = {
      ...basePlan,
      steps: basePlan.steps.map((s) =>
        s.stepId === 'step_scan' ? { ...s, dependsOn: ['step_inspect'] } : s,
      ),
    };
    const res2 = await executeValidatedPlan({
      plan: cyclicPlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(res2.state, 'REJECTED');
    assert.equal(res2.completeness, 'SECURITY_HALTED');
    assert.equal(spyRegistry.dispatched.length, 0);

    const events = readAuditEvents(store);
    assert.ok(events.filter((e) => e.event === 'PLAN_VALIDATION_FAILED').length >= 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-03: rejects missing TrustedPlanEnvelope and forged plain-object TrustedPlanEnvelope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-03-'));
  try {
    const projDir = makeTempProject(root, 'env-proj');
    const store = new WorkflowStore(join(root, 'state'));
    const spyRegistry = new SpyRegistry();
    const task = '只读检查工程';

    const realEnvelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const plan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    assert.equal(isTrustedPlanEnvelope(realEnvelope), true);

    // 1) Missing envelope
    const missingRes = await executeValidatedPlan({
      plan,
      envelope: undefined as unknown as TrustedPlanEnvelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(missingRes.state, 'REJECTED');
    assert.equal(missingRes.errorCode, 'MISSING_TRUSTED_ENVELOPE');
    assert.equal(spyRegistry.dispatched.length, 0);

    // 2) Forged plain JSON clone of a real envelope (simulating LLM-crafted envelope)
    const forgedEnvelope: TrustedPlanEnvelope = JSON.parse(JSON.stringify(realEnvelope)) as TrustedPlanEnvelope;
    assert.equal(isTrustedPlanEnvelope(forgedEnvelope), false);

    // PlanValidator itself also rejects forged envelope
    const pvCheck = validateExecutionPlan(plan, { envelope: forgedEnvelope });
    assert.equal(pvCheck.valid, false);
    assert.ok(pvCheck.issues.some((i) => i.code === 'UNTRUSTED_ENVELOPE'));

    const forgedRes = await executeValidatedPlan({
      plan,
      envelope: forgedEnvelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(forgedRes.state, 'REJECTED');
    assert.equal(forgedRes.errorCode, 'UNTRUSTED_ENVELOPE');
    assert.equal(spyRegistry.dispatched.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-05 (P2-02): real Policy Engine rejects before executionHandler runs (calls=0), marks REJECTED, halts downstream, yields SECURITY_HALTED, and audits POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-05-'));
  try {
    const projDir = makeTempProject(root, 'policy-proj');
    const store = new WorkflowStore(join(root, 'state'));

    // Instrument REAL built-in handlers purely to count invocations (NEVER throwing fake Policy errors!)
    const handlerCalls: Record<string, number> = {
      scan: 0,
      inspect_project: 0,
      query_datasheet: 0,
    };
    const countedDescriptors = DEFAULT_TOOL_REGISTRY.listDescriptors().map((d) => {
      if (!(d.name in handlerCalls)) return d;
      const origHandler = d.executionHandler;
      return {
        ...d,
        executionHandler: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
          handlerCalls[d.name]++;
          return origHandler(args, ctx);
        },
      };
    });

    // Test Registry subclass that delegates to REAL UnifiedToolRegistry.dispatch() -> REAL evaluateToolCallPolicy(),
    // deliberately passing missing/mismatched trusted authContext on `scan` to trigger genuine Policy Engine denial.
    class RealPolicyDenialRegistry extends UnifiedToolRegistry {
      constructor() {
        super(countedDescriptors);
        this.seal();
      }

      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        if (channel === 'agent' && rawToolName === 'scan') {
          return super.dispatch(channel, rawToolName, rawArgs, {
            ...ctx,
            authorizedProjectId: '',
            authorizedProjectPath: '',
          });
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '检查工程',
      store,
      registry: new RealPolicyDenialRegistry(),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('policy-proj'),
    });

    // Real Policy Engine blocked BEFORE executionHandler ran
    assert.equal(handlerCalls.scan, 0, 'scan executionHandler must NEVER be called when Policy Engine rejects');
    assert.equal(handlerCalls.inspect_project, 0, 'downstream inspect_project handler must not be called');
    assert.equal(handlerCalls.query_datasheet, 0, 'downstream query_datasheet handler must not be called');

    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.equal(res.stepResults.step_scan.status, 'REJECTED');
    assert.equal(res.stepResults.step_scan.errorCode, 'POLICY_VIOLATION');
    assert.equal(res.stepResults.step_inspect.status, 'HALTED', 'downstream step must be HALTED after REJECTED');
    assert.equal(res.stepResults.step_datasheet.status, 'HALTED', 'downstream step must be HALTED after REJECTED');
    assert.equal(res.stepResults.step_report.status, 'HALTED');

    // Audit log must record genuine Policy Engine TOOL_INVOCATION rejection + PLAN_STEP_AUDIT
    const events = readAuditEvents(store);
    assert.ok(
      events.some(
        (e) =>
          e.event === 'TOOL_INVOCATION' &&
          e.toolName === 'scan' &&
          e.status === 'REJECTED' &&
          e.errorCode === 'POLICY_VIOLATION',
      ),
      'audit.jsonl must record genuine Policy Engine TOOL_INVOCATION POLICY_VIOLATION',
    );
    assert.ok(
      events.some(
        (e) =>
          e.event === 'PLAN_STEP_AUDIT' &&
          e.stepId === 'step_scan' &&
          e.executionStatus === 'REJECTED' &&
          e.errorCode === 'POLICY_VIOLATION',
      ),
    );

    // Sub-case 2: scan succeeds, then real Policy Engine Schema gate rejects `inspect_project` with calls=0
    const midCalls: Record<string, number> = { scan: 0, inspect_project: 0, query_datasheet: 0 };
    const midDescriptors = DEFAULT_TOOL_REGISTRY.listDescriptors().map((d) => {
      if (!(d.name in midCalls)) return d;
      const origHandler = d.executionHandler;
      return {
        ...d,
        executionHandler: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
          midCalls[d.name]++;
          return origHandler(args, ctx);
        },
      };
    });
    class MidPolicyDenialRegistry extends UnifiedToolRegistry {
      constructor() {
        super(midDescriptors);
        this.seal();
      }
      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        if (channel === 'agent' && rawToolName === 'inspect_project') {
          return super.dispatch(
            channel,
            rawToolName,
            { ...(rawArgs as Record<string, unknown>), unexpectedArg: 'blocked' },
            ctx,
          );
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }

    const store2 = new WorkflowStore(join(root, 'state2'));
    const res2 = await runPlannedAgent({
      projectPath: projDir,
      task: '检查工程',
      store: store2,
      registry: new MidPolicyDenialRegistry(),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('policy-proj'),
    });
    assert.equal(midCalls.scan, 1);
    assert.equal(midCalls.inspect_project, 0, 'inspect_project handler must not run on real Policy rejection');
    assert.equal(midCalls.query_datasheet, 0, 'downstream query_datasheet handler must not run');
    assert.equal(res2.state, 'REJECTED');
    assert.equal(res2.completeness, 'SECURITY_HALTED');
    assert.equal(res2.stepResults.step_scan.status, 'OK');
    assert.equal(res2.stepResults.step_inspect.status, 'REJECTED');
    assert.equal(res2.stepResults.step_datasheet.status, 'HALTED');
    assert.equal(res2.stepResults.step_report.status, 'HALTED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-06: mutating caller original ExecutionPlan during execution does not affect frozen snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-06-'));
  try {
    const projDir = makeTempProject(root, 'freeze-proj');
    const store = new WorkflowStore(join(root, 'state'));
    const task = '冻结快照防篡改测试';

    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const mutablePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });
    const spyRegistry = new SpyRegistry();

    const result = await executeValidatedPlan({
      plan: mutablePlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('freeze-proj'),
      onStepCompleted: (rec: Readonly<StepExecutionRecord>) => {
        if (rec.stepId === 'step_scan') {
          // Hostile mid-flight mutation of caller's original plan object
          mutablePlan.projectPath = '/etc/passwd';
          mutablePlan.explicitFixPlanRequested = true;
          const inspectStep = mutablePlan.steps.find((s) => s.stepId === 'step_inspect');
          if (inspectStep) {
            inspectStep.toolName = 'shell';
            inspectStep.argsTemplate = { cmd: 'rm -rf /' };
          }
          mutablePlan.steps.push({
            stepId: 'step_injected',
            title: 'Injected',
            goal: 'Injected',
            kind: 'tool',
            toolName: 'plan_fix',
            allowedTools: ['plan_fix'],
            dependsOn: ['step_scan'],
            condition: { type: 'always' },
            status: 'PENDING',
            retrySafety: 'UNSAFE',
            idempotent: false,
            locked: false,
            origin: 'llm_optional',
          });
        }
      },
    });

    assert.equal(result.state, 'SUCCEEDED');
    assert.equal(result.completeness, 'COMPLETE');
    assert.deepEqual(
      spyRegistry.dispatched.map((d) => d.toolName),
      ['scan', 'inspect_project', 'query_datasheet'],
    );
    assert.equal(result.stepResults.step_injected, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-07 & 2C-B-08: state machine allows legal transitions and strictly rejects illegal / terminal-reversal transitions', () => {
  // Legal transitions
  const legalPairs: Array<[StepExecutionStatus, StepExecutionStatus]> = [
    ['PENDING', 'RUNNING'],
    ['PENDING', 'SKIPPED'],
    ['PENDING', 'HALTED'],
    ['PENDING', 'CANCELLED'],
    ['PENDING', 'REJECTED'],
    ['RUNNING', 'OK'],
    ['RUNNING', 'DEGRADED'],
    ['RUNNING', 'ERROR'],
    ['RUNNING', 'REJECTED'],
    ['RUNNING', 'RETRY'],
    ['RUNNING', 'HALTED'],
    ['RUNNING', 'AWAITING_APPROVAL'],
    ['RUNNING', 'CANCELLED'],
    ['RETRY', 'RUNNING'],
    ['RETRY', 'CANCELLED'],
    ['RETRY', 'HALTED'],
    ['RETRY', 'ERROR'],
  ];
  for (const [from, to] of legalPairs) {
    assert.equal(canTransitionStepStatus(from, to), true, `Expected ${from} -> ${to} to be allowed`);
    assert.doesNotThrow(() => assertValidStepTransition(from, to, 'step_test'));
  }

  // Explicitly forbidden transitions (including all terminal reversals)
  const illegalPairs: Array<[StepExecutionStatus, StepExecutionStatus]> = [
    ['ERROR', 'OK'],
    ['CANCELLED', 'OK'],
    ['REJECTED', 'OK'],
    ['AWAITING_APPROVAL', 'OK'],
    ['PENDING', 'OK'],
    ['PENDING', 'AWAITING_APPROVAL'],
    ['RETRY', 'OK'],
    ['RUNNING', 'PENDING'],
    ['RUNNING', 'SKIPPED'],
    ['OK', 'RUNNING'],
    ['OK', 'ERROR'],
    ['SKIPPED', 'OK'],
    ['HALTED', 'OK'],
    ['DEGRADED', 'OK'],
    ['REJECTED', 'RETRY'],
    ['CANCELLED', 'RUNNING'],
  ];
  for (const [from, to] of illegalPairs) {
    assert.equal(canTransitionStepStatus(from, to), false, `Expected ${from} -> ${to} to be forbidden`);
    assert.throws(() => assertValidStepTransition(from, to, 'step_test'), /INVALID_STEP_TRANSITION/);
  }

  // Every terminal state must have zero outgoing transitions to ANY status
  const allStatuses: StepExecutionStatus[] = [
    'PENDING',
    'RUNNING',
    'OK',
    'REJECTED',
    'ERROR',
    'SKIPPED',
    'RETRY',
    'DEGRADED',
    'HALTED',
    'AWAITING_APPROVAL',
    'CANCELLED',
  ];
  for (const term of listTerminalStepStatuses()) {
    assert.equal(isTerminalStepStatus(term), true);
    for (const target of allStatuses) {
      assert.equal(canTransitionStepStatus(term, target), false, `Terminal ${term} must never transition to ${target}`);
    }
  }
});

test('2C-B-09 & 2C-B-10: audit records contain all 15 required fields and redact API keys / bearer tokens / credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-09-'));
  try {
    const projDir = makeTempProject(root, 'audit-proj');
    const store = new WorkflowStore(join(root, 'state'));

    const secretBearer = 'Bearer sk-liveSecretToken987654321';
    const secretGemini = 'AIzaSyTestLeakSecretKey12345';
    const secretUrl = 'https://alice:SuperSecretPwd@api.example.com/v1?api_key=leak_me_999';

    // Force `query_datasheet` to throw an error containing multiple secrets -> tests both audit fields & redaction
    const leakyRegistry = cloneDefaultRegistryWithOverride('query_datasheet', {
      executionHandler: async () => {
        throw new Error(`Upstream failed: ${secretBearer} | ${secretGemini} | ${secretUrl}`);
      },
      errorMapping: defaultToolErrorMapper,
    });

    const result = await runPlannedAgent({
      projectPath: projDir,
      task: '审计与脱敏测试',
      store,
      registry: leakyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('audit-proj'),
    });

    // scan + inspect succeeded, datasheet errored -> partial degraded report without Provider!
    assert.equal(result.state, 'DEGRADED');
    assert.equal(result.completeness, 'PARTIAL_DEGRADED');
    assert.equal(result.stepResults.step_scan.status, 'OK');
    assert.equal(resStatus(result, 'step_inspect'), 'OK');
    assert.equal(resStatus(result, 'step_datasheet'), 'ERROR');
    assert.equal(resStatus(result, 'step_report'), 'DEGRADED');
    assert.equal(result.report?.completeness, 'PARTIAL_DEGRADED');
    assert.ok(result.report?.failedOrSkippedSteps.some((s) => s.stepId === 'step_datasheet' && s.status === 'ERROR'));

    const rawAuditText = readFileSync(store.auditLogPath, 'utf-8');
    // Zero raw secrets anywhere in audit.jsonl
    assert.ok(!rawAuditText.includes('sk-liveSecretToken987654321'), 'sk- token must be redacted');
    assert.ok(!rawAuditText.includes('AIzaSyTestLeakSecretKey12345'), 'AIza key must be redacted');
    assert.ok(!rawAuditText.includes('SuperSecretPwd'), 'URL password must be redacted');
    assert.ok(!rawAuditText.includes('leak_me_999'), 'query api_key must be redacted');
    assert.ok(rawAuditText.includes('[REDACTED]'));

    const events = readAuditEvents(store);
    assert.ok(events.some((e) => e.event === 'PLAN_EXECUTION_STARTED'));
    assert.ok(events.some((e) => e.event === 'PLAN_EXECUTION_COMPLETED'));
    assert.ok(events.some((e) => e.event === 'PLAN_STEP_TRANSITION' && e.fromStatus === 'PENDING' && e.toStatus === 'RUNNING'));

    const stepAudits = events.filter((e) => e.event === 'PLAN_STEP_AUDIT');
    assert.equal(stepAudits.length, 4);

    const required15Fields = [
      'taskId',
      'planId',
      'stepId',
      'toolName',
      'executionStatus',
      'startedAt',
      'completedAt',
      'durationMs',
      'retrySafety',
      'attempt',
      'inputReference',
      'outputReference',
      'errorCode',
      'errorMessage',
      'authorizedProjectId',
    ];
    for (const entry of stepAudits) {
      for (const field of required15Fields) {
        assert.ok(Object.hasOwn(entry, field), `PLAN_STEP_AUDIT missing required field "${field}"`);
      }
      assert.equal(entry.taskId, result.taskId);
      assert.equal(entry.planId, result.planId);
      assert.equal(entry.authorizedProjectId, 'audit-proj');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function resStatus(result: Awaited<ReturnType<typeof runPlannedAgent>>, stepId: string): StepExecutionStatus {
  return result.stepResults[stepId]?.status;
}

test('2C-B-11: rejects forged/non-baseline llm_analysis steps and unsupported conditions BEFORE executing any tool', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-11-'));
  try {
    const projDir = makeTempProject(root, 'preflight-proj');
    const store = new WorkflowStore(join(root, 'state'));
    const spyRegistry = new SpyRegistry();

    // 1) Forged / non-baseline `llm_analysis` step must be rejected BEFORE step_scan (Phase 4 dual-layer gate)
    const task = '检查工程';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });
    const forgedLlmPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'step_rogue_llm',
          title: 'Forged LLM analysis',
          goal: 'Attempt to inject non-baseline llm_analysis step',
          kind: 'llm_analysis',
          allowedTools: [],
          dependsOn: ['step_inspect'],
          condition: { type: 'has_scan_id' },
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...basePlan.steps[basePlan.steps.length - 1],
          dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_rogue_llm'],
        },
      ],
    };

    const aiRes = await executeValidatedPlan({
      plan: forgedLlmPlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('preflight-proj'),
    });
    assert.equal(aiRes.state, 'REJECTED');
    assert.equal(aiRes.completeness, 'SECURITY_HALTED');
    assert.equal(spyRegistry.dispatched.length, 0, 'step_scan must NOT run when plan has forged llm_analysis step');
    assert.equal(readdirSync(store.scansDir).length, 0);

    // 2) Valid optional read-only step using an unknown/unsupported condition -> must fail closed BEFORE running any tool
    const unsupportedCondPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'step_extra_inspect',
          title: 'Extra inspect',
          goal: 'Conditional inspect with unknown condition',
          kind: 'tool',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
          argsTemplate: { scanId: '$context.scanId' },
          dependsOn: ['step_inspect'],
          condition: { type: 'arbitrary_js_eval' } as unknown as PlanCondition,
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...basePlan.steps[basePlan.steps.length - 1],
          dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_extra_inspect'],
        },
      ],
    };

    const condRes = await executeValidatedPlan({
      plan: unsupportedCondPlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('preflight-proj'),
    });
    assert.equal(condRes.state, 'REJECTED');
    assert.equal(condRes.errorCode, 'INVALID_CONDITION');
    assert.equal(spyRegistry.dispatched.length, 0, 'zero tools may run when plan has unsupported condition');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-13: FixPlan (step_plan_fix / plan_fix) is fail-closed blocked in Phase 2C-B with zero tool calls and zero plans persisted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-13-'));
  try {
    const projDir = makeTempProject(root, 'fix-block-proj');
    const store = new WorkflowStore(join(root, 'state'));
    const spyRegistry = new SpyRegistry();

    // 1) Explicit flag via runPlannedAgent
    const res1 = await runPlannedAgent({
      projectPath: projDir,
      task: '检查 STM32 工程并生成安全修复计划',
      explicitFixPlanRequested: true,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('fix-block-proj'),
    });
    assert.equal(res1.state, 'REJECTED');
    assert.equal(res1.completeness, 'SECURITY_HALTED');
    assert.equal(res1.errorCode, 'FIX_PLAN_DISABLED_IN_PHASE_2CB');
    assert.equal(spyRegistry.dispatched.length, 0);
    assert.equal(readdirSync(store.plansDir).length, 0);
    assert.equal(readdirSync(store.scansDir).length, 0);

    // 2) Imperative natural-language request directly passed to executeValidatedPlan
    const task = '全面检查工程并创建修复计划';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const plan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });
    assert.equal(plan.explicitFixPlanRequested, true);
    assert.ok(plan.steps.some((s) => s.stepId === 'step_plan_fix'));

    const res2 = await executeValidatedPlan({
      plan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('fix-block-proj'),
    });
    assert.equal(res2.state, 'REJECTED');
    assert.equal(res2.errorCode, 'FIX_PLAN_DISABLED_IN_PHASE_2CB');
    assert.equal(spyRegistry.dispatched.length, 0);
    assert.equal(readdirSync(store.plansDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-14: cross-project identity check defeats same-basename sibling directory collision and keeps context unpolluted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-14-'));
  try {
    // Two distinct projects in different parent directories sharing the IDENTICAL basename "shared-board"!
    const dirA = join(root, 'workspaceA');
    const dirB = join(root, 'workspaceB');
    const projA = makeTempProject(dirA, 'shared-board');
    const projB = makeTempProject(dirB, 'shared-board');
    const store = new WorkflowStore(join(root, 'state'));

    // Pre-persist a genuine ScanRecord belonging to workspaceB/shared-board
    const scanB = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('shared-board'),
    });
    assert.equal(scanB.projectId, 'shared-board');

    // Simulate a compromised/misdirected scan handler returning Project B's scanId while authorized for Project A
    const crossProjRegistry = cloneDefaultRegistryWithOverride('scan', {
      executionHandler: async () => ({
        scanId: scanB.scanId,
        output: {
          scanId: scanB.scanId,
          projectId: scanB.projectId, // same basename "shared-board"!
          sourceHash: scanB.sourceHash,
          findingCount: scanB.findings.length,
          findings: scanB.findings,
        },
      }),
    });
    const spyRegistry = new SpyRegistry(crossProjRegistry);

    const res = await runPlannedAgent({
      projectPath: projA,
      task: '检查 workspaceA/shared-board',
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('shared-board'),
    });

    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.equal(res.stepResults.step_scan.status, 'REJECTED');
    assert.equal(res.stepResults.step_scan.errorCode, 'CROSS_PROJECT_DENIED');
    assert.equal(res.scanId, undefined, 'cross-project scanId must NEVER enter PlanExecutionContext');
    assert.equal(res.stepResults.step_inspect.status, 'HALTED');
    assert.equal(res.stepResults.step_datasheet.status, 'HALTED');
    assert.deepEqual(
      spyRegistry.dispatched.map((d) => d.toolName),
      ['scan'],
      'downstream tools must not run after cross-project rejection',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-15: timeout terminates step as ERROR with sideEffectUncertain, does not retry, and late-settling promise only audits without mutating terminal state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-15-'));
  try {
    const projDir = makeTempProject(root, 'timeout-proj');
    const store = new WorkflowStore(join(root, 'state'));

    let scanCalls = 0;
    let releaseSlowScan!: () => void;
    const slowScanGate = new Promise<void>((resolve) => {
      releaseSlowScan = resolve;
    });

    const slowRegistry = cloneDefaultRegistryWithOverride('scan', {
      executionHandler: async () => {
        scanCalls++;
        await slowScanGate;
        return {
          scanId: 'scan_late_never_accepted',
          output: {
            scanId: 'scan_late_never_accepted',
            projectId: 'timeout-proj',
            findingCount: 0,
            findings: [],
          },
        };
      },
    });
    const spyRegistry = new SpyRegistry(slowRegistry);

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '超时迟到 Promise 状态安全测试',
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      stepTimeoutMs: 25,
      snapshotProvider: async () => makeStm32Snapshot('timeout-proj'),
    });

    assert.equal(scanCalls, 1, 'IDEMPOTENCY_KEY_REQUIRED scan must NEVER auto-retry on timeout');
    assert.equal(res.state, 'FAILED');
    assert.equal(res.stepResults.step_scan.status, 'ERROR');
    assert.equal(res.stepResults.step_scan.errorCode, 'TOOL_TIMEOUT');
    assert.equal(res.stepResults.step_scan.sideEffectUncertain, true);
    assert.equal(res.stepResults.step_inspect.status, 'HALTED');
    assert.equal(res.stepResults.step_datasheet.status, 'HALTED');
    assert.equal(res.scanId, undefined);

    // Now let the underlying slow promise settle AFTER timeout
    releaseSlowScan();
    await new Promise((r) => setTimeout(r, 20));

    // Terminal state & context remain immutable; audit records TOOL_SETTLED_AFTER_TIMEOUT
    assert.equal(res.stepResults.step_scan.status, 'ERROR');
    assert.equal(res.scanId, undefined);
    const events = readAuditEvents(store);
    const lateEvent = events.find((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT');
    assert.ok(lateEvent, 'late-settling promise must record TOOL_SETTLED_AFTER_TIMEOUT audit');
    assert.equal(lateEvent?.stepId, 'step_scan');
    assert.equal(lateEvent?.terminalStatus, 'ERROR');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-16 (P1-01): datasheet found=false degrades completeness to PARTIAL_DEGRADED while keeping tool OK and deterministic findings intact; full evidence stays COMPLETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-16-'));
  try {
    // 1) Project with only unlisted custom part -> query_datasheet succeeds (OK) with found=false
    const projUnlisted = makeTempProject(root, 'custom-asic-board');
    const store1 = new WorkflowStore(join(root, 'state1'));
    const unlistedSnapshot: ProjectSnapshot = {
      projectName: 'custom-asic-board',
      capturedAt: '2026-12-06T00:00:00.000Z',
      netlistSource: 'jlceda_netlist_v2',
      components: [
        {
          uniqueId: 'u_unlisted',
          designator: 'U?',
          partNumber: 'UNLISTED-PROPRIETARY-IC-9999',
          displayName: 'Proprietary IC',
          pins: [
            { number: '1', name: 'VDD', net: '3V3' },
            { number: '2', name: 'GND', net: 'GND' },
          ],
        },
      ],
      nets: [
        { name: '3V3', pins: [{ uniqueId: 'u_unlisted', designator: 'U?', pinNumber: '1', pinName: 'VDD' }] },
        { name: 'GND', pins: [{ uniqueId: 'u_unlisted', designator: 'U?', pinNumber: '2', pinName: 'GND' }] },
      ],
      schDrcPassed: true,
      schDrcStrictPassed: true,
      schDrcItems: [],
      pcbDrcState: 'clean',
      pcbDrcItems: [],
      unannotatedFromSource: ['U?[UNLISTED-PROPRIETARY-IC-9999]'],
    };

    const resUnlisted = await runPlannedAgent({
      projectPath: projUnlisted,
      task: '检查定制芯片工程',
      store: store1,
      allowedRoots: [root],
      snapshotProvider: async () => unlistedSnapshot,
    });

    // Distinguish tool execution success (OK) from audit coverage completeness (PARTIAL_DEGRADED)
    assert.equal(resUnlisted.stepResults.step_scan.status, 'OK');
    assert.equal(resUnlisted.stepResults.step_inspect.status, 'OK');
    assert.equal(resUnlisted.stepResults.step_datasheet.status, 'OK');
    assert.equal(resUnlisted.stepResults.step_report.status, 'DEGRADED');
    assert.equal(resUnlisted.state, 'DEGRADED');
    assert.equal(resUnlisted.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resUnlisted.report?.datasheetFound, false);
    assert.equal(resUnlisted.report?.datasheetTotalFactCount, 0);
    assert.equal(resUnlisted.report?.datasheetReturnedFactCount, 0);
    assert.ok(
      resUnlisted.report?.coverageGaps.some((g) => g.code === 'DATASHEET_NOT_FOUND'),
      'missing datasheet evidence must be disclosed in coverageGaps',
    );
    assert.ok(resUnlisted.deterministicFindingCount >= 1, 'deterministic findings must never be reduced');
    assert.equal(resUnlisted.report?.findings.length, resUnlisted.deterministicFindingCount);
    assert.match(resUnlisted.summaryText, /DATASHEET_NOT_FOUND/);

    // 2) Full complete evidence (matched STM32, non-truncated inspect & datasheet) -> COMPLETE
    const projComplete = makeTempProject(root, 'complete-board');
    const store2 = new WorkflowStore(join(root, 'state2'));
    const resComplete = await runPlannedAgent({
      projectPath: projComplete,
      task: '检查完整覆盖工程',
      store: store2,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('complete-board'),
    });

    assert.equal(resComplete.state, 'SUCCEEDED');
    assert.equal(resComplete.completeness, 'COMPLETE');
    assert.equal(resComplete.stepResults.step_report.status, 'OK');
    assert.equal(resComplete.report?.coverageGaps.length, 0);
    assert.equal(resComplete.report?.datasheetFound, true);
    assert.equal(resComplete.report?.datasheetTruncated, false);
    assert.equal(resComplete.report?.inspectTruncated, false);
    assert.ok((resComplete.report?.datasheetCoverage?.sources.length ?? 0) >= 1);
    assert.equal(resComplete.report?.datasheetCoverage?.sources[0]?.source, 'builtin_profile');
    assert.ok(resComplete.report?.datasheetCoverage?.sources[0]?.section);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-17 (P1-01): inspect_project truncated=true degrades completeness to PARTIAL_DEGRADED and preserves truncationDetails & findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-17-'));
  try {
    const projDir = makeTempProject(root, 'large-board');
    const store = new WorkflowStore(join(root, 'state'));

    const baseSnap = makeStm32Snapshot('large-board');
    const extraComponents: ProjectComponent[] = [];
    for (let i = 0; i < MAX_INSPECT_COMPONENTS + 5; i++) {
      extraComponents.push({
        uniqueId: `r_extra_${i}`,
        designator: `R${i + 1}`,
        partNumber: `RES-10K-${i}`,
        displayName: '10k',
        pins: [{ number: '1', name: '1', net: '3V3' }],
      });
    }
    const largeSnap: ProjectSnapshot = {
      ...baseSnap,
      components: [...baseSnap.components, ...extraComponents],
    };

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '检查大型工程',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => largeSnap,
    });

    assert.equal(res.stepResults.step_inspect.status, 'OK', 'inspect_project tool itself executed cleanly');
    assert.equal(res.stepResults.step_report.status, 'DEGRADED');
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.equal(res.report?.inspectCoverage?.truncated, true);
    assert.equal(res.report?.inspectCoverage?.truncationDetails?.componentsTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(res.deterministicFindingCount >= 1, 'deterministic findings must remain intact');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-18 (P1-01): query_datasheet truncated=true, factsTruncated=true, and warningsTruncated=true all degrade to PARTIAL_DEGRADED while preserving provenance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-18-'));
  try {
    // Case A: nested truncation (query_datasheet.truncated=true while factsTruncated=false)
    const projNested = makeTempProject(root, 'ds-nested-trunc');
    mkdirSync(join(projNested, 'datasheets'), { recursive: true });
    writeFileSync(
      join(projNested, 'datasheets', 'huge.json'),
      JSON.stringify({
        profileId: 'HUGE-IC-PROFILE',
        partNumberRegex: '^HUGE-IC-001$',
        summary: 'S'.repeat(2500),
        pinRules: Array.from({ length: MAX_DATASHEET_FACT_PIN_RULES + 4 }, (_, i) => ({
          ruleCode: `PIN-R-${i}`,
          pinNameRegex: `^P${i}$`,
          sectionRef: `HugeDS §2.${i}`,
          requirement: 'Must tie properly',
          suggestion: 'Check pin',
        })),
      }),
      'utf-8',
    );
    const snapNested: ProjectSnapshot = {
      ...makeStm32Snapshot('ds-nested-trunc'),
      components: [
        {
          uniqueId: 'u_huge',
          designator: 'U1',
          partNumber: 'HUGE-IC-001',
          displayName: 'HUGE-IC-001',
          pins: [{ number: '1', name: 'VDD', net: '3V3' }],
        },
      ],
    };

    const resNested = await runPlannedAgent({
      projectPath: projNested,
      task: '检查嵌套截断规格书工程',
      store: new WorkflowStore(join(root, 'stateA')),
      allowedRoots: [root],
      snapshotProvider: async () => snapNested,
    });
    assert.equal(resNested.stepResults.step_datasheet.status, 'OK');
    assert.equal(resNested.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resNested.state, 'DEGRADED');
    assert.equal(resNested.report?.datasheetFound, true);
    assert.equal(resNested.report?.datasheetTruncated, true);
    assert.equal(resNested.report?.datasheetFactsTruncated, false);
    assert.equal(resNested.report?.datasheetWarningsTruncated, false);
    assert.ok(resNested.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
    assert.equal(resNested.report?.datasheetCoverage?.sources[0]?.profileId, 'HUGE-IC-PROFILE');
    assert.equal(resNested.report?.datasheetCoverage?.sources[0]?.source, 'project_datasheet_json');

    // Case B: factsTruncated=true (55 matched custom profiles > MAX_DATASHEET_FACTS=50)
    const projFacts = makeTempProject(root, 'ds-facts-trunc');
    mkdirSync(join(projFacts, 'datasheets'), { recursive: true });
    const manyCount = MAX_DATASHEET_FACTS + 5;
    const manyComps: ProjectComponent[] = [];
    for (let i = 0; i < manyCount; i++) {
      const pn = `CUSTOM-PART-${String(i).padStart(3, '0')}`;
      writeFileSync(
        join(projFacts, 'datasheets', `p_${i}.json`),
        JSON.stringify({
          profileId: `PROF-${i}`,
          partNumberRegex: `^${pn}$`,
          summary: `Spec for ${pn}`,
          voltageConstraints: {
            operatingRange: { min: 3.0, max: 3.6, source: `${pn} Datasheet §1.1` },
          },
        }),
        'utf-8',
      );
      manyComps.push({
        uniqueId: `c_${i}`,
        designator: `U${i + 1}`,
        partNumber: pn,
        displayName: pn,
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      });
    }
    const resFacts = await runPlannedAgent({
      projectPath: projFacts,
      task: '检查 Facts 截断工程',
      store: new WorkflowStore(join(root, 'stateB')),
      allowedRoots: [root],
      snapshotProvider: async () => ({ ...makeStm32Snapshot('ds-facts-trunc'), components: manyComps }),
    });
    assert.equal(resFacts.stepResults.step_datasheet.status, 'OK');
    assert.equal(resFacts.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resFacts.report?.datasheetFound, true);
    assert.equal(resFacts.report?.datasheetTotalFactCount, manyCount);
    assert.equal(resFacts.report?.datasheetReturnedFactCount, MAX_DATASHEET_FACTS);
    assert.equal(resFacts.report?.datasheetFactsTruncated, true);
    assert.equal(resFacts.report?.datasheetTruncated, true);
    assert.equal(resFacts.report?.datasheetCoverage?.sources.length, MAX_DATASHEET_FACTS);
    assert.ok(resFacts.report?.coverageGaps.some((g) => g.code === 'DATASHEET_FACTS_TRUNCATED'));
    assert.ok(resFacts.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));

    // Case C: warningsTruncated=true (25 malformed datasheet JSON files > MAX_DATASHEET_WARNINGS=20)
    const projWarns = makeTempProject(root, 'ds-warns-trunc');
    mkdirSync(join(projWarns, 'datasheets'), { recursive: true });
    const warnCount = MAX_DATASHEET_WARNINGS + 5;
    for (let i = 0; i < warnCount; i++) {
      writeFileSync(join(projWarns, 'datasheets', `bad_${String(i).padStart(2, '0')}.json`), '{not-valid-json', 'utf-8');
    }
    const resWarns = await runPlannedAgent({
      projectPath: projWarns,
      task: '检查 Warnings 截断工程',
      store: new WorkflowStore(join(root, 'stateC')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('ds-warns-trunc'),
    });
    assert.equal(resWarns.stepResults.step_datasheet.status, 'OK');
    assert.equal(resWarns.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resWarns.report?.datasheetFound, true);
    assert.equal(resWarns.report?.datasheetTotalWarningCount, warnCount);
    assert.equal(resWarns.report?.datasheetReturnedWarningCount, MAX_DATASHEET_WARNINGS);
    assert.equal(resWarns.report?.datasheetWarningsTruncated, true);
    assert.equal(resWarns.report?.datasheetTruncated, true);
    assert.ok(resWarns.report?.coverageGaps.some((g) => g.code === 'DATASHEET_WARNINGS_TRUNCATED'));
    assert.ok(resWarns.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-19 (P2-01): report.stepStatuses strictly equals result.stepResults status (never RUNNING) across COMPLETE, PARTIAL_DEGRADED, SECURITY_HALTED, and CANCELLED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-19-'));
  try {
    const projDir = makeTempProject(root, 'status-sync-proj');

    const assertStatusesMatch = (res: Awaited<ReturnType<typeof runPlannedAgent>>, label: string) => {
      assert.ok(res.report, `${label}: report must exist`);
      assert.notEqual(res.report?.stepStatuses.step_report, 'RUNNING', `${label}: step_report must never be RUNNING`);
      for (const stepId of res.topologicalOrder) {
        assert.equal(
          res.report?.stepStatuses[stepId],
          res.stepResults[stepId]?.status,
          `${label}: report.stepStatuses[${stepId}] must equal stepResults[${stepId}].status`,
        );
      }
    };

    // 1) COMPLETE
    const resComplete = await runPlannedAgent({
      projectPath: projDir,
      task: '状态一致性测试-COMPLETE',
      store: new WorkflowStore(join(root, 'st_complete')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('status-sync-proj'),
    });
    assert.equal(resComplete.completeness, 'COMPLETE');
    assert.equal(resComplete.stepResults.step_report.status, 'OK');
    assertStatusesMatch(resComplete, 'COMPLETE');

    // 2) PARTIAL_DEGRADED (datasheet errors while scan+inspect succeed)
    const errDsRegistry = cloneDefaultRegistryWithOverride('query_datasheet', {
      executionHandler: async () => {
        throw new Error('Transient datasheet read error');
      },
    });
    const resDegraded = await runPlannedAgent({
      projectPath: projDir,
      task: '状态一致性测试-PARTIAL_DEGRADED',
      store: new WorkflowStore(join(root, 'st_degraded')),
      registry: errDsRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('status-sync-proj'),
    });
    assert.equal(resDegraded.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resDegraded.stepResults.step_report.status, 'DEGRADED');
    assertStatusesMatch(resDegraded, 'PARTIAL_DEGRADED');

    // 3) SECURITY_HALTED (real Policy Engine rejection on scan)
    class StripAuthRegistry extends UnifiedToolRegistry {
      constructor() {
        super(DEFAULT_TOOL_REGISTRY.listDescriptors());
        this.seal();
      }
      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        if (channel === 'agent' && rawToolName === 'scan') {
          return super.dispatch(channel, rawToolName, rawArgs, {
            ...ctx,
            authorizedProjectId: '',
            authorizedProjectPath: '',
          });
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }
    const resHalted = await runPlannedAgent({
      projectPath: projDir,
      task: '状态一致性测试-SECURITY_HALTED',
      store: new WorkflowStore(join(root, 'st_halted')),
      registry: new StripAuthRegistry(),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('status-sync-proj'),
    });
    assert.equal(resHalted.completeness, 'SECURITY_HALTED');
    assert.equal(resHalted.stepResults.step_report.status, 'HALTED');
    assertStatusesMatch(resHalted, 'SECURITY_HALTED');

    // 4) CANCELLED (abort right after step_scan completes)
    const ac = new AbortController();
    const resCancelled = await runPlannedAgent({
      projectPath: projDir,
      task: '状态一致性测试-CANCELLED',
      store: new WorkflowStore(join(root, 'st_cancelled')),
      allowedRoots: [root],
      signal: ac.signal,
      snapshotProvider: async () => makeStm32Snapshot('status-sync-proj'),
      onStepCompleted: (rec) => {
        if (rec.stepId === 'step_scan') ac.abort();
      },
    });
    assert.equal(resCancelled.completeness, 'CANCELLED');
    assert.equal(resCancelled.stepResults.step_scan.status, 'OK');
    assert.equal(resCancelled.stepResults.step_inspect.status, 'CANCELLED');
    assert.equal(resCancelled.stepResults.step_datasheet.status, 'CANCELLED');
    assert.equal(resCancelled.stepResults.step_report.status, 'CANCELLED');
    assertStatusesMatch(resCancelled, 'CANCELLED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-20 (P2-03): throwing onStepCompleted callback does not abort Executor, preserves step status, redacts secrets, and audits STEP_CALLBACK_FAILED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-20-'));
  try {
    const projDir = makeTempProject(root, 'callback-proj');
    const store = new WorkflowStore(join(root, 'state'));
    let callbackInvocations = 0;

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '回调异常隔离测试',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('callback-proj'),
      onStepCompleted: (rec) => {
        callbackInvocations++;
        if (rec.stepId === 'step_scan' || rec.stepId === 'step_inspect') {
          throw new Error(
            'Observer boom: Bearer sk-callbackSecret998877 | https://admin:CbPass123@hook.example.com/?api_key=cb_leak_42',
          );
        }
      },
    });

    // Executor completes all 4 steps cleanly despite throwing observer callback
    assert.equal(callbackInvocations, 4);
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    for (const stepId of res.topologicalOrder) {
      assert.equal(res.stepResults[stepId]?.status, 'OK', `step ${stepId} status must remain OK`);
    }

    const rawAudit = readFileSync(store.auditLogPath, 'utf-8');
    assert.ok(!rawAudit.includes('sk-callbackSecret998877'), 'Bearer sk- secret in callback error must be redacted');
    assert.ok(!rawAudit.includes('CbPass123'), 'URL password in callback error must be redacted');
    assert.ok(!rawAudit.includes('cb_leak_42'), 'api_key in callback error must be redacted');
    assert.ok(rawAudit.includes('[REDACTED]'));

    const events = readAuditEvents(store);
    const cbFailures = events.filter((e) => e.event === 'STEP_CALLBACK_FAILED');
    assert.equal(cbFailures.length, 2);
    assert.deepEqual(
      cbFailures.map((e) => e.stepId),
      ['step_scan', 'step_inspect'],
    );
    assert.equal(cbFailures[0]?.executionStatus, 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-21 (Task B): 5-IC mixed datasheet coverage (4 matched + 1 unmatched) records part-level counts, provenance, DATASHEET_PARTS_UNMATCHED, PARTIAL_DEGRADED, and bounds unmatched list', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-21-'));
  try {
    const projDir = makeTempProject(root, 'mixed-5ic-board');
    const store = new WorkflowStore(join(root, 'state'));

    // 5 distinct ICs: U1..U4 match built-in controlled datasheets, U5 has NO controlled datasheet
    const mixed5IcSnapshot: ProjectSnapshot = {
      projectName: 'mixed-5ic-board',
      capturedAt: '2026-12-06T00:00:00.000Z',
      netlistSource: 'jlceda_netlist_v2',
      components: [
        {
          uniqueId: 'ic_u1',
          designator: 'U1',
          partNumber: 'STM32F103C8T6',
          displayName: 'STM32F103C8T6',
          pins: [
            { number: '1', name: 'VDD', net: '3V3' },
            { number: '2', name: 'VSS', net: 'GND' },
            { number: '44', name: 'BOOT0', net: '' }, // triggers deterministic DS-STM32-BOOT0-FLOAT
          ],
        },
        {
          uniqueId: 'ic_u2',
          designator: 'U2',
          partNumber: 'CH340C',
          displayName: 'CH340C',
          pins: [
            { number: '16', name: 'VCC', net: '3V3' },
            { number: '4', name: 'V3', net: '3V3' },
            { number: '1', name: 'GND', net: 'GND' },
          ],
        },
        {
          uniqueId: 'ic_u3',
          designator: 'U3',
          partNumber: 'AMS1117-3.3',
          displayName: 'AMS1117-3.3',
          pins: [
            { number: '3', name: 'VIN', net: '5V' },
            { number: '2', name: 'VOUT', net: '3V3' },
            { number: '1', name: 'GND', net: 'GND' },
          ],
        },
        {
          uniqueId: 'ic_u4',
          designator: 'U4',
          partNumber: 'TP4056',
          displayName: 'TP4056',
          pins: [
            { number: '4', name: 'VCC', net: '5V' },
            { number: '3', name: 'GND', net: 'GND' },
            { number: '2', name: 'PROG', net: 'PROG_NET' },
          ],
        },
        {
          uniqueId: 'ic_u5',
          designator: 'U5',
          partNumber: 'UNLISTED-FPGA-X999',
          displayName: 'Custom FPGA',
          pins: [
            { number: '1', name: 'VCC', net: '3V3' },
            { number: '2', name: 'GND', net: 'GND' },
          ],
        },
      ],
      nets: [
        {
          name: '3V3',
          pins: [
            { uniqueId: 'ic_u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' },
            { uniqueId: 'ic_u2', designator: 'U2', pinNumber: '16', pinName: 'VCC' },
            { uniqueId: 'ic_u2', designator: 'U2', pinNumber: '4', pinName: 'V3' },
            { uniqueId: 'ic_u3', designator: 'U3', pinNumber: '2', pinName: 'VOUT' },
            { uniqueId: 'ic_u5', designator: 'U5', pinNumber: '1', pinName: 'VCC' },
          ],
        },
        {
          name: '5V',
          pins: [
            { uniqueId: 'ic_u3', designator: 'U3', pinNumber: '3', pinName: 'VIN' },
            { uniqueId: 'ic_u4', designator: 'U4', pinNumber: '4', pinName: 'VCC' },
          ],
        },
        {
          name: 'GND',
          pins: [
            { uniqueId: 'ic_u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' },
            { uniqueId: 'ic_u2', designator: 'U2', pinNumber: '1', pinName: 'GND' },
            { uniqueId: 'ic_u3', designator: 'U3', pinNumber: '1', pinName: 'GND' },
            { uniqueId: 'ic_u4', designator: 'U4', pinNumber: '3', pinName: 'GND' },
            { uniqueId: 'ic_u5', designator: 'U5', pinNumber: '2', pinName: 'GND' },
          ],
        },
        {
          name: 'PROG_NET',
          pins: [{ uniqueId: 'ic_u4', designator: 'U4', pinNumber: '2', pinName: 'PROG' }],
        },
      ],
      schDrcPassed: true,
      schDrcStrictPassed: true,
      schDrcItems: [],
      pcbDrcState: 'clean',
      pcbDrcItems: [],
    };

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '检查 5 芯片混合规格书覆盖工程',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => mixed5IcSnapshot,
    });

    // Tool ran cleanly (OK), but audit coverage is partial -> PARTIAL_DEGRADED
    assert.equal(res.stepResults.step_scan.status, 'OK');
    assert.equal(res.stepResults.step_inspect.status, 'OK');
    assert.equal(res.stepResults.step_datasheet.status, 'OK');
    assert.equal(res.stepResults.step_report.status, 'DEGRADED');
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.stepStatuses.step_report, 'DEGRADED');

    // `found` retains its real semantics (true when >=1 profile matched)
    const dsCov = res.report?.datasheetCoverage;
    assert.ok(dsCov);
    assert.equal(dsCov?.found, true);
    assert.equal(dsCov?.truncated, false, 'unmatched part must NOT be confused with truncation');
    assert.equal(dsCov?.queriedComponentCount, 5);
    assert.equal(dsCov?.matchedComponentCount, 4);
    assert.equal(dsCov?.unmatchedComponentCount, 1);
    assert.deepEqual(dsCov?.unmatchedPartNumbers, ['UNLISTED-FPGA-X999']);
    assert.equal(dsCov?.unmatchedPartNumbersTruncated, false);

    // All 4 matched facts preserve provenance, and unmatched U5 is NOT marked verified
    assert.equal(dsCov?.sources.length, 4);
    const matchedParts = dsCov?.sources.map((s) => s.partNumber).sort();
    assert.deepEqual(matchedParts, ['AMS1117-3.3', 'CH340C', 'STM32F103C8T6', 'TP4056']);
    for (const src of dsCov?.sources ?? []) {
      assert.equal(src.source, 'builtin_profile');
      assert.ok(src.profileId.length > 0);
      assert.ok(src.section.length > 0);
    }
    assert.ok(!dsCov?.sources.some((s) => s.partNumber === 'UNLISTED-FPGA-X999'));

    // CoverageGap specifically reports DATASHEET_PARTS_UNMATCHED (NOT DATASHEET_NOT_FOUND, NOT DATASHEET_TRUNCATED)
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_NOT_FOUND'));
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));

    // Deterministic findings preserved
    assert.ok(res.deterministicFindingCount >= 1);
    assert.equal(res.report?.findings.length, res.deterministicFindingCount);

    // Sub-case: bounded unmatchedPartNumbers when > MAX_DATASHEET_UNMATCHED_PART_NUMBERS (105 unmatched parts)
    const projManyUnmatched = makeTempProject(root, 'many-unmatched-board');
    const manyUnmatchedCount = MAX_DATASHEET_UNMATCHED_PART_NUMBERS + 5;
    const manyUnmatchedComps: ProjectComponent[] = [
      mixed5IcSnapshot.components[0],
      ...Array.from({ length: manyUnmatchedCount }, (_, i) => ({
        uniqueId: `unk_${i}`,
        designator: `UX${i + 1}`,
        partNumber: `UNLISTED-PART-${String(i).padStart(3, '0')}`,
        displayName: `Unlisted ${i}`,
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      })),
    ];
    const resBounded = await runPlannedAgent({
      projectPath: projManyUnmatched,
      task: '检查超量未匹配器件截断边界',
      store: new WorkflowStore(join(root, 'state_bounded')),
      allowedRoots: [root],
      snapshotProvider: async () => ({
        ...mixed5IcSnapshot,
        projectName: 'many-unmatched-board',
        components: manyUnmatchedComps,
      }),
    });
    assert.equal(resBounded.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resBounded.report?.datasheetCoverage?.unmatchedComponentCount, manyUnmatchedCount);
    assert.equal(resBounded.report?.datasheetCoverage?.unmatchedPartNumbers?.length, MAX_DATASHEET_UNMATCHED_PART_NUMBERS);
    assert.equal(resBounded.report?.datasheetCoverage?.unmatchedPartNumbersTruncated, true);
    assert.equal(resBounded.report?.datasheetCoverage?.truncated, true);
    assert.ok(resBounded.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(resBounded.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-22 (Task C): query_datasheet fail-closed truncation matrix — top-level false NEVER overrides inner truncation evidence across all 8 cases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-22-'));
  try {
    const projDir = makeTempProject(root, 'ds-trunc-matrix');

    const baseFact = {
      partNumber: 'STM32F103C8T6',
      profileId: 'STM32F1-MCU',
      source: 'builtin_profile',
      section: 'ST AN2586 §4.1 Boot Configuration (BOOT0)',
      sections: ['ST AN2586 §4.1 Boot Configuration (BOOT0)'],
      totalSectionCount: 1,
      returnedSectionCount: 1,
      sectionsTruncated: false,
      summary: 'STM32F103 MCU summary',
      summaryTruncated: false,
      truncated: false,
    };

    const cases: Array<{
      name: string;
      patch: Record<string, unknown>;
      expectTruncated: boolean;
      expectGapCodes: string[];
    }> = [
      {
        name: '1: top=false, factsTruncated=true',
        patch: { truncated: false, factsTruncated: true },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_FACTS_TRUNCATED', 'DATASHEET_TRUNCATED'],
      },
      {
        name: '2: top=false, warningsTruncated=true',
        patch: { truncated: false, warningsTruncated: true },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_WARNINGS_TRUNCATED', 'DATASHEET_TRUNCATED'],
      },
      {
        name: '3: top=false, queryPartNumbersTruncated=true',
        patch: { truncated: false, queryPartNumbersTruncated: true },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_TRUNCATED'],
      },
      {
        name: '4: top=false, warningTextTruncatedCount>0',
        patch: { truncated: false, warningTextTruncatedCount: 2 },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_TRUNCATED'],
      },
      {
        name: '5: top=false, nestedFactFieldsTruncatedCount>0',
        patch: { truncated: false, nestedFactFieldsTruncatedCount: 1 },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_TRUNCATED'],
      },
      {
        name: '6: top=false, totalFactCount>returnedFactCount',
        patch: { truncated: false, factsTruncated: false, totalFactCount: 5, returnedFactCount: 1 },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_FACTS_TRUNCATED', 'DATASHEET_TRUNCATED'],
      },
      {
        name: '7: top=true, all inner false',
        patch: { truncated: true },
        expectTruncated: true,
        expectGapCodes: ['DATASHEET_TRUNCATED'],
      },
      {
        name: '8: top=false, all inner false and counts consistent',
        patch: { truncated: false },
        expectTruncated: false,
        expectGapCodes: [],
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const tc = cases[i];
      const reg = cloneDefaultRegistryWithOverride('query_datasheet', {
        executionHandler: async (args) => ({
          ...(typeof args.scanId === 'string' ? { scanId: args.scanId } : {}),
          output: {
            found: true,
            queriedComponentCount: 2,
            matchedComponentCount: 2,
            unmatchedComponentCount: 0,
            unmatchedPartNumbers: [],
            totalUnmatchedPartNumberCount: 0,
            returnedUnmatchedPartNumberCount: 0,
            unmatchedPartNumbersTruncated: false,
            queryPartNumbers: ['STM32F103C8T6', 'CH340C'],
            totalQueryPartNumberCount: 2,
            returnedQueryPartNumberCount: 2,
            queryPartNumbersTruncated: false,
            totalFactCount: 1,
            returnedFactCount: 1,
            totalWarningCount: 0,
            returnedWarningCount: 0,
            factsTruncated: false,
            warningsTruncated: false,
            warningTextTruncatedCount: 0,
            nestedFactFieldsTruncatedCount: 0,
            truncated: false,
            facts: [baseFact],
            warnings: [],
            ...tc.patch,
          },
        }),
      });

      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `截断矩阵测试 ${tc.name}`,
        store: new WorkflowStore(join(root, `state_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('ds-trunc-matrix'),
      });

      assert.equal(res.report?.datasheetTruncated, tc.expectTruncated, `${tc.name}: datasheetTruncated mismatch`);
      assert.equal(res.report?.datasheetCoverage?.truncated, tc.expectTruncated, `${tc.name}: coverage.truncated mismatch`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: must degrade to PARTIAL_DEGRADED`);
        assert.equal(res.state, 'DEGRADED', `${tc.name}: state must be DEGRADED`);
        assert.equal(res.stepResults.step_report.status, 'DEGRADED', `${tc.name}: step_report must be DEGRADED`);
        for (const code of tc.expectGapCodes) {
          assert.ok(
            res.report?.coverageGaps.some((g) => g.code === code),
            `${tc.name}: expected coverageGap ${code}`,
          );
        }
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean case must stay COMPLETE`);
        assert.equal(res.state, 'SUCCEEDED', `${tc.name}: clean case state must be SUCCEEDED`);
        assert.equal(res.report?.coverageGaps.length, 0, `${tc.name}: clean case must have 0 coverageGaps`);
      }
      assert.ok(res.deterministicFindingCount >= 1, `${tc.name}: deterministic findings must be preserved`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-23 (Task C): inspect_project fail-closed truncation conflicts — top-level false NEVER overrides inner truncation evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-23-'));
  try {
    const projDir = makeTempProject(root, 'inspect-trunc-conflict');

    const conflictCases: Array<{
      name: string;
      mutateInspectOutput: (orig: Record<string, unknown>) => Record<string, unknown>;
      expectTruncated: boolean;
    }> = [
      {
        name: 'top=false, truncationDetails.componentsTruncated=true',
        mutateInspectOutput: (orig) => ({
          ...orig,
          truncated: false,
          truncationDetails: { ...(orig.truncationDetails as Record<string, unknown>), componentsTruncated: true },
        }),
        expectTruncated: true,
      },
      {
        name: 'top=false, truncationDetails.netsTruncated=true',
        mutateInspectOutput: (orig) => ({
          ...orig,
          truncated: false,
          truncationDetails: { ...(orig.truncationDetails as Record<string, unknown>), netsTruncated: true },
        }),
        expectTruncated: true,
      },
      {
        name: 'top=false, coverage.truncated=true and coverage totals>returned',
        mutateInspectOutput: (orig) => {
          const cov = orig.coverage as Record<string, unknown>;
          return {
            ...orig,
            truncated: false,
            coverage: {
              ...cov,
              truncated: true,
              totals: { ...(cov.totals as Record<string, unknown>), unknownRailNets: 25 },
              returned: { ...(cov.returned as Record<string, unknown>), unknownRailNets: 20 },
            },
          };
        },
        expectTruncated: true,
      },
      {
        name: 'top=false, totalComponentCount>returnedComponentCount',
        mutateInspectOutput: (orig) => ({
          ...orig,
          truncated: false,
          totalComponentCount: 80,
          returnedComponentCount: 60,
        }),
        expectTruncated: true,
      },
      {
        name: 'top=false, componentPinsTruncatedCount>0',
        mutateInspectOutput: (orig) => ({
          ...orig,
          truncated: false,
          truncationDetails: {
            ...(orig.truncationDetails as Record<string, unknown>),
            componentPinsTruncatedCount: 3,
          },
        }),
        expectTruncated: true,
      },
      {
        name: 'clean control: top=false and all inner consistent',
        mutateInspectOutput: (orig) => orig,
        expectTruncated: false,
      },
    ];

    const origInspect = DEFAULT_TOOL_REGISTRY.listDescriptors().find((d) => d.name === 'inspect_project')!;

    for (let i = 0; i < conflictCases.length; i++) {
      const tc = conflictCases[i];
      const reg = cloneDefaultRegistryWithOverride('inspect_project', {
        executionHandler: async (args, ctx) => {
          const realRes = await origInspect.executionHandler(args, ctx);
          return {
            ...realRes,
            output: tc.mutateInspectOutput(realRes.output as Record<string, unknown>),
          };
        },
      });

      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `inspect 截断冲突测试: ${tc.name}`,
        store: new WorkflowStore(join(root, `state_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('inspect-trunc-conflict'),
      });

      assert.equal(res.report?.inspectTruncated, tc.expectTruncated, `${tc.name}: inspectTruncated mismatch`);
      assert.equal(res.report?.inspectCoverage?.truncated, tc.expectTruncated, `${tc.name}: inspectCoverage.truncated mismatch`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: must degrade to PARTIAL_DEGRADED`);
        assert.equal(res.state, 'DEGRADED', `${tc.name}: state must be DEGRADED`);
        assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'), `${tc.name}: expected INSPECT_TRUNCATED`);
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean control must stay COMPLETE`);
        assert.equal(res.state, 'SUCCEEDED');
        assert.equal(res.report?.coverageGaps.length, 0);
      }
      assert.ok(res.deterministicFindingCount >= 1, `${tc.name}: deterministic findings must remain intact`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-24 (P2): unmatchedPartNumbers stores ONLY non-empty part numbers, separates duplicate MPNs from component count, and tracks missing partNumbers via unmatchedDesignators', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-24-'));
  try {
    const baseStm32: ProjectComponent = {
      uniqueId: 'c_u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: '' },
      ],
    };

    const runWithComponents = async (name: string, components: ProjectComponent[]) => {
      const projDir = makeTempProject(root, name);
      const snap: ProjectSnapshot = {
        ...makeStm32Snapshot(name),
        components,
      };
      return runPlannedAgent({
        projectPath: projDir,
        task: `P2 语义分离测试: ${name}`,
        store: new WorkflowStore(join(root, `st_${name}`)),
        allowedRoots: [root],
        snapshotProvider: async () => snap,
      });
    };

    // Case 1: Two components share the SAME unmatched partNumber
    const resDup = await runWithComponents('dup-unmatched-mpn', [
      baseStm32,
      { uniqueId: 'c_u2', designator: 'U2', partNumber: 'UNLISTED-DUP-MPN-777', displayName: 'Dup1', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
      { uniqueId: 'c_u3', designator: 'U3', partNumber: 'UNLISTED-DUP-MPN-777', displayName: 'Dup2', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
    ]);
    assert.equal(resDup.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resDup.report?.datasheetCoverage?.queriedComponentCount, 3);
    assert.equal(resDup.report?.datasheetCoverage?.matchedComponentCount, 1);
    assert.equal(resDup.report?.datasheetCoverage?.unmatchedComponentCount, 2);
    assert.equal(resDup.report?.datasheetCoverage?.missingPartNumberComponentCount, 0);
    assert.deepEqual(resDup.report?.datasheetCoverage?.unmatchedPartNumbers, ['UNLISTED-DUP-MPN-777']);
    assert.equal(resDup.report?.datasheetCoverage?.totalUnmatchedPartNumberCount, 1);
    assert.deepEqual(resDup.report?.datasheetCoverage?.unmatchedDesignators, ['U2', 'U3']);
    assert.equal(resDup.report?.datasheetCoverage?.totalUnmatchedDesignatorCount, 2);

    // Case 2: One component has NO partNumber -> designator MUST NOT leak into unmatchedPartNumbers
    const resOneMissing = await runWithComponents('one-missing-mpn', [
      baseStm32,
      { uniqueId: 'c_u2', designator: 'U2', partNumber: '', displayName: 'Blank', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
    ]);
    assert.equal(resOneMissing.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resOneMissing.report?.datasheetCoverage?.queriedComponentCount, 2);
    assert.equal(resOneMissing.report?.datasheetCoverage?.matchedComponentCount, 1);
    assert.equal(resOneMissing.report?.datasheetCoverage?.unmatchedComponentCount, 1);
    assert.equal(resOneMissing.report?.datasheetCoverage?.missingPartNumberComponentCount, 1);
    const oneMissingPns: readonly string[] = resOneMissing.report?.datasheetCoverage?.unmatchedPartNumbers ?? [];
    assert.ok(!oneMissingPns.includes('U2'));
    assert.deepEqual(oneMissingPns, []);
    assert.equal(resOneMissing.report?.datasheetCoverage?.totalUnmatchedPartNumberCount, 0);
    assert.deepEqual(resOneMissing.report?.datasheetCoverage?.unmatchedDesignators, ['U2']);

    // Case 3: Multiple components missing partNumber + duplicate unmatched MPN combined
    const resMultiMissing = await runWithComponents('multi-missing-and-dup', [
      baseStm32,
      { uniqueId: 'c_u2', designator: 'U2', partNumber: 'UNLISTED-SAME-IC', displayName: 'Same1', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
      { uniqueId: 'c_u3', designator: 'U3', partNumber: 'UNLISTED-SAME-IC', displayName: 'Same2', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
      { uniqueId: 'c_u4', designator: 'U4', partNumber: '', displayName: 'Blank1', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
      { uniqueId: 'c_u5', designator: 'U5', partNumber: '   ', displayName: 'Blank2', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
      { uniqueId: 'c_u6', designator: 'U6', partNumber: '', displayName: 'Blank3', pins: [{ number: '1', name: 'VDD', net: '3V3' }] },
    ]);
    assert.equal(resMultiMissing.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resMultiMissing.report?.datasheetCoverage?.queriedComponentCount, 6);
    assert.equal(resMultiMissing.report?.datasheetCoverage?.matchedComponentCount, 1);
    assert.equal(resMultiMissing.report?.datasheetCoverage?.unmatchedComponentCount, 5);
    assert.equal(resMultiMissing.report?.datasheetCoverage?.missingPartNumberComponentCount, 3);
    assert.deepEqual(resMultiMissing.report?.datasheetCoverage?.unmatchedPartNumbers, ['UNLISTED-SAME-IC']);
    assert.equal(resMultiMissing.report?.datasheetCoverage?.totalUnmatchedPartNumberCount, 1);
    assert.deepEqual(resMultiMissing.report?.datasheetCoverage?.unmatchedDesignators, ['U2', 'U3', 'U4', 'U5', 'U6']);
    assert.equal(resMultiMissing.report?.datasheetCoverage?.totalUnmatchedDesignatorCount, 5);
    for (const badDes of ['U2', 'U3', 'U4', 'U5', 'U6']) {
      assert.ok(!resMultiMissing.report?.datasheetCoverage?.unmatchedPartNumbers?.includes(badDes));
    }
    assert.ok(resMultiMissing.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(!resMultiMissing.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-25 (P3): granular inner truncation flags (facts[].sections/summary/pinRules/lcscIds & inspect nets/coverage) cannot be masked by top-level truncated=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-25-'));
  try {
    const projDir = makeTempProject(root, 'granular-trunc-proj');

    // Part A: query_datasheet per-fact nested truncation flags with top-level truncated=false & nestedFactFieldsTruncatedCount=0 & fact.truncated=false
    const baseCleanFact = {
      partNumber: 'STM32F103C8T6',
      profileId: 'STM32F1-MCU',
      source: 'builtin_profile',
      section: 'ST AN2586 §4.1 Boot Configuration (BOOT0)',
      sections: ['ST AN2586 §4.1 Boot Configuration (BOOT0)'],
      totalSectionCount: 1,
      returnedSectionCount: 1,
      sectionsTruncated: false,
      summary: 'STM32F103 MCU summary',
      summaryTruncated: false,
      lcscIds: ['C8734'],
      totalLcscIdCount: 1,
      returnedLcscIdCount: 1,
      lcscIdsTruncated: false,
      pinRules: [],
      totalPinRuleCount: 0,
      returnedPinRuleCount: 0,
      pinRulesTruncated: false,
      truncated: false,
    };

    const dsGranularCases: Array<{ name: string; factPatch: Record<string, unknown>; expectTruncated: boolean }> = [
      { name: 'facts[].sectionsTruncated', factPatch: { sectionsTruncated: true }, expectTruncated: true },
      { name: 'facts[].summaryTruncated', factPatch: { summaryTruncated: true }, expectTruncated: true },
      { name: 'facts[].pinRulesTruncated', factPatch: { pinRulesTruncated: true }, expectTruncated: true },
      { name: 'facts[].lcscIdsTruncated', factPatch: { lcscIdsTruncated: true }, expectTruncated: true },
      { name: 'clean fact control', factPatch: {}, expectTruncated: false },
    ];

    for (let i = 0; i < dsGranularCases.length; i++) {
      const tc = dsGranularCases[i];
      const reg = cloneDefaultRegistryWithOverride('query_datasheet', {
        executionHandler: async (args) => ({
          ...(typeof args.scanId === 'string' ? { scanId: args.scanId } : {}),
          output: {
            found: true,
            queriedComponentCount: 2,
            matchedComponentCount: 2,
            unmatchedComponentCount: 0,
            missingPartNumberComponentCount: 0,
            unmatchedPartNumbers: [],
            totalUnmatchedPartNumberCount: 0,
            returnedUnmatchedPartNumberCount: 0,
            unmatchedPartNumbersTruncated: false,
            unmatchedDesignators: [],
            totalUnmatchedDesignatorCount: 0,
            returnedUnmatchedDesignatorCount: 0,
            unmatchedDesignatorsTruncated: false,
            queryPartNumbers: ['STM32F103C8T6', 'CH340C'],
            totalQueryPartNumberCount: 2,
            returnedQueryPartNumberCount: 2,
            queryPartNumbersTruncated: false,
            totalFactCount: 1,
            returnedFactCount: 1,
            totalWarningCount: 0,
            returnedWarningCount: 0,
            factsTruncated: false,
            warningsTruncated: false,
            warningTextTruncatedCount: 0,
            nestedFactFieldsTruncatedCount: 0,
            truncated: false,
            facts: [{ ...baseCleanFact, ...tc.factPatch }],
            warnings: [],
          },
        }),
      });
      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `P3 datasheet granular: ${tc.name}`,
        store: new WorkflowStore(join(root, `st_ds_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('granular-trunc-proj'),
      });
      assert.equal(res.report?.datasheetTruncated, tc.expectTruncated, `${tc.name}: datasheetTruncated`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: completeness`);
        assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'), `${tc.name}: gap`);
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean control must stay COMPLETE`);
        assert.equal(res.report?.coverageGaps.length, 0);
      }
    }

    // Part B: inspect_project granular internal truncation flags with top-level truncated=false
    const origInspect = DEFAULT_TOOL_REGISTRY.listDescriptors().find((d) => d.name === 'inspect_project')!;
    const inspectGranularCases: Array<{
      name: string;
      mutate: (orig: Record<string, unknown>) => Record<string, unknown>;
      expectTruncated: boolean;
    }> = [
      {
        name: 'nets[].connectionsTruncated=true',
        mutate: (orig) => {
          const nets = (orig.nets as Array<Record<string, unknown>>).map((n, idx) =>
            idx === 0 ? { ...n, connectionsTruncated: true } : n,
          );
          return { ...orig, truncated: false, nets };
        },
        expectTruncated: true,
      },
      {
        name: 'coverage.truncationReasons non-empty',
        mutate: (orig) => ({
          ...orig,
          truncated: false,
          coverage: {
            ...(orig.coverage as Record<string, unknown>),
            truncated: false,
            truncationReasons: ['unknownRailNets: returned 20 of 25'],
          },
        }),
        expectTruncated: true,
      },
      {
        name: 'truncationDetails.netConnectionsTruncatedCount>0',
        mutate: (orig) => ({
          ...orig,
          truncated: false,
          truncationDetails: {
            ...(orig.truncationDetails as Record<string, unknown>),
            netConnectionsTruncatedCount: 2,
          },
        }),
        expectTruncated: true,
      },
      {
        name: 'totalNetCount>returnedNetCount',
        mutate: (orig) => ({
          ...orig,
          truncated: false,
          totalNetCount: 120,
          returnedNetCount: 100,
        }),
        expectTruncated: true,
      },
      {
        name: 'clean inspect control',
        mutate: (orig) => orig,
        expectTruncated: false,
      },
    ];

    for (let i = 0; i < inspectGranularCases.length; i++) {
      const tc = inspectGranularCases[i];
      const reg = cloneDefaultRegistryWithOverride('inspect_project', {
        executionHandler: async (args, ctx) => {
          const realRes = await origInspect.executionHandler(args, ctx);
          return { ...realRes, output: tc.mutate(realRes.output as Record<string, unknown>) };
        },
      });
      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `P3 inspect granular: ${tc.name}`,
        store: new WorkflowStore(join(root, `st_in_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('granular-trunc-proj'),
      });
      assert.equal(res.report?.inspectTruncated, tc.expectTruncated, `${tc.name}: inspectTruncated`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: completeness`);
        assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'), `${tc.name}: gap`);
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean control must stay COMPLETE`);
        assert.equal(res.report?.coverageGaps.length, 0);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-26: duplicate unannotated U? components preserve distinct uniqueId identities via bounded unmatchedComponentRefs without polluting unmatchedPartNumbers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-26-'));
  try {
    const projDir = makeTempProject(root, 'dup-unann-board');
    const snap: ProjectSnapshot = {
      ...makeStm32Snapshot('dup-unann-board'),
      components: [
        {
          uniqueId: 'c_stm32',
          designator: 'U1',
          partNumber: 'STM32F103C8T6',
          displayName: 'STM32F103C8T6',
          pins: [
            { number: '1', name: 'VDD', net: '3V3' },
            { number: '2', name: 'VSS', net: 'GND' },
            { number: '44', name: 'BOOT0', net: '' },
          ],
        },
        {
          uniqueId: 'comp_a',
          designator: 'U?',
          partNumber: '',
          displayName: 'Unannotated A',
          pins: [{ number: '1', name: 'VDD', net: '3V3' }],
        },
        {
          uniqueId: 'comp_b',
          designator: 'U?',
          partNumber: '',
          displayName: 'Unannotated B',
          pins: [{ number: '1', name: 'VDD', net: '3V3' }],
        },
      ],
    };

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '检查双未标注 U? 器件身份追踪',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });

    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.state, 'DEGRADED');
    const dsCov = res.report?.datasheetCoverage;
    assert.ok(dsCov);
    assert.equal(dsCov?.queriedComponentCount, 3);
    assert.equal(dsCov?.matchedComponentCount, 1);
    assert.equal(dsCov?.unmatchedComponentCount, 2);
    assert.equal(dsCov?.missingPartNumberComponentCount, 2);
    const unmatchedPns: readonly string[] = dsCov?.unmatchedPartNumbers ?? [];
    assert.deepEqual(unmatchedPns, []);
    assert.equal(dsCov?.totalUnmatchedPartNumberCount, 0);

    // Distinct identities for both U? components are preserved via uniqueId
    assert.equal(dsCov?.totalUnmatchedComponentRefCount, 2);
    assert.equal(dsCov?.returnedUnmatchedComponentRefCount, 2);
    assert.equal(dsCov?.unmatchedComponentRefsTruncated, false);
    assert.deepEqual(dsCov?.unmatchedComponentRefs, [
      { uniqueId: 'comp_a', designator: 'U?' },
      { uniqueId: 'comp_b', designator: 'U?' },
    ]);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));

    // Bounded check: 105 duplicate U? components -> capped at MAX_DATASHEET_UNMATCHED_COMPONENT_REFS (100)
    const projMany = makeTempProject(root, 'many-dup-unann');
    const manyCount = MAX_DATASHEET_UNMATCHED_COMPONENT_REFS + 5;
    const manySnap: ProjectSnapshot = {
      ...snap,
      projectName: 'many-dup-unann',
      components: [
        snap.components[0],
        ...Array.from({ length: manyCount }, (_, i) => ({
          uniqueId: `comp_${i}`,
          designator: 'U?',
          partNumber: '',
          displayName: `Unannotated ${i}`,
          pins: [{ number: '1', name: 'VDD', net: '3V3' }],
        })),
      ],
    };
    const resMany = await runPlannedAgent({
      projectPath: projMany,
      task: '检查超量重复 U? 截断边界',
      store: new WorkflowStore(join(root, 'state_many')),
      allowedRoots: [root],
      snapshotProvider: async () => manySnap,
    });
    assert.equal(resMany.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resMany.report?.datasheetCoverage?.unmatchedComponentCount, manyCount);
    assert.equal(resMany.report?.datasheetCoverage?.missingPartNumberComponentCount, manyCount);
    assert.equal(resMany.report?.datasheetCoverage?.unmatchedComponentRefs?.length, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);
    assert.equal(resMany.report?.datasheetCoverage?.totalUnmatchedComponentRefCount, manyCount);
    assert.equal(resMany.report?.datasheetCoverage?.unmatchedComponentRefsTruncated, true);
    assert.equal(resMany.report?.datasheetCoverage?.truncated, true);
    assert.ok(resMany.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-B-27: internal count-consistency checks detect truncation even when all boolean truncated flags are false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cb-27-'));
  try {
    const projDir = makeTempProject(root, 'count-consistency-proj');

    // Part A: query_datasheet fact-level count mismatches with ALL boolean flags=false
    const baseCleanFact = {
      partNumber: 'STM32F103C8T6',
      profileId: 'STM32F1-MCU',
      source: 'builtin_profile',
      section: 'ST AN2586 §4.1 Boot Configuration (BOOT0)',
      sections: ['ST AN2586 §4.1 Boot Configuration (BOOT0)'],
      totalSectionCount: 1,
      returnedSectionCount: 1,
      sectionsTruncated: false,
      summary: 'STM32F103 MCU summary',
      summaryTruncated: false,
      lcscIds: ['C8734'],
      totalLcscIdCount: 1,
      returnedLcscIdCount: 1,
      lcscIdsTruncated: false,
      pinRules: [],
      totalPinRuleCount: 0,
      returnedPinRuleCount: 0,
      pinRulesTruncated: false,
      truncated: false,
    };

    const dsCountCases: Array<{ name: string; factPatch: Record<string, unknown>; expectTruncated: boolean }> = [
      {
        name: 'totalSectionCount > returnedSectionCount (bool=false)',
        factPatch: { totalSectionCount: 10, returnedSectionCount: 1, sectionsTruncated: false },
        expectTruncated: true,
      },
      {
        name: 'totalPinRuleCount > returnedPinRuleCount (bool=false)',
        factPatch: { totalPinRuleCount: 12, returnedPinRuleCount: 0, pinRulesTruncated: false },
        expectTruncated: true,
      },
      {
        name: 'totalLcscIdCount > returnedLcscIdCount (bool=false)',
        factPatch: { totalLcscIdCount: 8, returnedLcscIdCount: 1, lcscIdsTruncated: false },
        expectTruncated: true,
      },
      {
        name: 'consistent fact counts control',
        factPatch: {},
        expectTruncated: false,
      },
    ];

    for (let i = 0; i < dsCountCases.length; i++) {
      const tc = dsCountCases[i];
      const reg = cloneDefaultRegistryWithOverride('query_datasheet', {
        executionHandler: async (args) => ({
          ...(typeof args.scanId === 'string' ? { scanId: args.scanId } : {}),
          output: {
            found: true,
            queriedComponentCount: 2,
            matchedComponentCount: 2,
            unmatchedComponentCount: 0,
            missingPartNumberComponentCount: 0,
            unmatchedPartNumbers: [],
            totalUnmatchedPartNumberCount: 0,
            returnedUnmatchedPartNumberCount: 0,
            unmatchedPartNumbersTruncated: false,
            unmatchedDesignators: [],
            totalUnmatchedDesignatorCount: 0,
            returnedUnmatchedDesignatorCount: 0,
            unmatchedDesignatorsTruncated: false,
            unmatchedComponentRefs: [],
            totalUnmatchedComponentRefCount: 0,
            returnedUnmatchedComponentRefCount: 0,
            unmatchedComponentRefsTruncated: false,
            queryPartNumbers: ['STM32F103C8T6', 'CH340C'],
            totalQueryPartNumberCount: 2,
            returnedQueryPartNumberCount: 2,
            queryPartNumbersTruncated: false,
            totalFactCount: 1,
            returnedFactCount: 1,
            totalWarningCount: 0,
            returnedWarningCount: 0,
            factsTruncated: false,
            warningsTruncated: false,
            warningTextTruncatedCount: 0,
            nestedFactFieldsTruncatedCount: 0,
            truncated: false,
            facts: [{ ...baseCleanFact, ...tc.factPatch }],
            warnings: [],
          },
        }),
      });
      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `计数一致性 datasheet: ${tc.name}`,
        store: new WorkflowStore(join(root, `st_ds_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('count-consistency-proj'),
      });
      assert.equal(res.report?.datasheetTruncated, tc.expectTruncated, `${tc.name}: datasheetTruncated`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: completeness`);
        assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_TRUNCATED'));
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean control`);
        assert.equal(res.report?.coverageGaps.length, 0);
      }
    }

    // Part B: inspect_project component.pinCount > pins.length & net.pinCount > connections.length with ALL bools=false
    const origInspect = DEFAULT_TOOL_REGISTRY.listDescriptors().find((d) => d.name === 'inspect_project')!;
    const inspectCountCases: Array<{
      name: string;
      mutate: (orig: Record<string, unknown>) => Record<string, unknown>;
      expectTruncated: boolean;
    }> = [
      {
        name: 'component.pinCount > component.pins.length (all bools=false)',
        mutate: (orig) => {
          const components = (orig.components as Array<Record<string, unknown>>).map((c, idx) =>
            idx === 0 ? { ...c, pinCount: 24, pinsTruncated: false } : c,
          );
          return { ...orig, truncated: false, components };
        },
        expectTruncated: true,
      },
      {
        name: 'net.pinCount > net.connections.length (all bools=false)',
        mutate: (orig) => {
          const nets = (orig.nets as Array<Record<string, unknown>>).map((n, idx) =>
            idx === 0 ? { ...n, pinCount: 20, connectionsTruncated: false } : n,
          );
          return { ...orig, truncated: false, nets };
        },
        expectTruncated: true,
      },
      {
        name: 'consistent inspect counts control',
        mutate: (orig) => orig,
        expectTruncated: false,
      },
    ];

    for (let i = 0; i < inspectCountCases.length; i++) {
      const tc = inspectCountCases[i];
      const reg = cloneDefaultRegistryWithOverride('inspect_project', {
        executionHandler: async (args, ctx) => {
          const realRes = await origInspect.executionHandler(args, ctx);
          return { ...realRes, output: tc.mutate(realRes.output as Record<string, unknown>) };
        },
      });
      const res = await runPlannedAgent({
        projectPath: projDir,
        task: `计数一致性 inspect: ${tc.name}`,
        store: new WorkflowStore(join(root, `st_in_${i}`)),
        registry: reg,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('count-consistency-proj'),
      });
      assert.equal(res.report?.inspectTruncated, tc.expectTruncated, `${tc.name}: inspectTruncated`);
      if (tc.expectTruncated) {
        assert.equal(res.completeness, 'PARTIAL_DEGRADED', `${tc.name}: completeness`);
        assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
      } else {
        assert.equal(res.completeness, 'COMPLETE', `${tc.name}: clean control`);
        assert.equal(res.report?.coverageGaps.length, 0);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Phase 2C-C1: DAG Scheduler & PlanCondition Runtime Test Suite
// ============================================================================

function makeMockProvider(): { provider: TypedLlmProvider; getChatCalls: () => number } {
  let chatCalls = 0;
  const provider: TypedLlmProvider = {
    id: 'mock-provider-2cc1',
    vendor: 'mock',
    capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
    async chat() {
      chatCalls++;
      return {
        text: 'ok',
        toolCalls: [],
        finishReason: 'stop',
        modelIdentity: {
          configuredModel: 'mock-model',
          responseModel: 'mock-model',
          endpointHost: 'localhost',
        },
        durationMs: 1,
      };
    },
  };
  return { provider, getChatCalls: () => chatCalls };
}

function makeUnitContext(overrides: Partial<PlanExecutionContext> = {}): PlanExecutionContext {
  return {
    taskId: 'task_unit',
    planId: 'plan_unit',
    planDigest: 'digest_unit',
    authorizedProjectId: 'unit-proj',
    authorizedProjectPath: '/tmp/unit-proj',
    providerAvailable: false,
    trustedExplicitFixPlanRequested: false,
    startedAt: '2026-12-06T00:00:00.000Z',
    deadline: Date.now() + 60_000,
    maxContextBytes: 512 * 1024,
    scanVerified: false,
    deterministicFindings: [],
    candidateFindings: Object.freeze([]),
    coverageGaps: [],
    stepResults: new Map<string, StepExecutionRecord>(),
    degradedReasons: [],
    ...overrides,
  };
}

function makeOptionalInspectStep(params: {
  stepId: string;
  dependsOn: string[];
  condition: PlanCondition;
  toolName?: 'inspect_project' | 'query_datasheet';
}): PlanStep {
  const toolName = params.toolName ?? 'inspect_project';
  return {
    stepId: params.stepId,
    title: `Optional ${params.stepId}`,
    goal: `Conditional read-only step ${params.stepId}`,
    kind: 'tool',
    toolName,
    allowedTools: [toolName],
    argsTemplate: { scanId: '$context.scanId' },
    dependsOn: params.dependsOn,
    condition: params.condition,
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: false,
    origin: 'llm_optional',
  };
}

function appendOptionalStepsToPlan(basePlan: ExecutionPlan, optionalSteps: PlanStep[], scramble = false): ExecutionPlan {
  const reportStep = basePlan.steps[basePlan.steps.length - 1];
  const baselineSteps = basePlan.steps.slice(0, -1);
  const updatedReport: PlanStep = {
    ...reportStep,
    dependsOn: [...reportStep.dependsOn, ...optionalSteps.map((s) => s.stepId)],
  };
  const steps = scramble
    ? [...optionalSteps.slice().reverse(), updatedReport, ...baselineSteps.slice().reverse()]
    : [...baselineSteps, ...optionalSteps, updatedReport];
  return { ...basePlan, steps };
}

test('2C-C1-01 (Conditions A1-A3): supported PlanConditions cover all 7 types; always & provider_available (true/false) work without invoking LLM', async () => {
  assert.equal(listSupportedPlanConditions().length, 7);
  for (const c of [
    'always',
    'provider_available',
    'has_scan_id',
    'has_candidate_findings',
    'explicit_fix_plan_requested',
    'step_succeeded',
    'step_status_in',
  ]) {
    assert.equal(isSupportedPlanCondition(c), true, `expected condition "${c}" to be supported`);
  }

  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-01-'));
  try {
    const projDir = makeTempProject(root, 'cond-prov-proj');
    const task = '验证 always 与 provider_available 条件';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    const planWithConds = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_opt_always',
        dependsOn: ['step_inspect'],
        condition: { type: 'always' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_provider',
        dependsOn: ['step_inspect'],
        condition: { type: 'provider_available' },
      }),
    ]);

    // Case 1: provider_available = true (trusted provider supplied; provider.chat must NEVER be called in C1)
    const mock = makeMockProvider();
    const spyWithProv = new SpyRegistry();
    const resWithProv = await executeValidatedPlan({
      plan: planWithConds,
      envelope,
      store: new WorkflowStore(join(root, 'st_with_prov')),
      registry: spyWithProv,
      provider: mock.provider,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-prov-proj'),
    });
    assert.equal(resWithProv.state, 'SUCCEEDED');
    assert.equal(resWithProv.completeness, 'COMPLETE');
    assert.equal(resWithProv.stepResults.step_opt_always.status, 'OK');
    assert.equal(resWithProv.stepResults.step_opt_provider.status, 'OK');
    assert.equal(mock.getChatCalls(), 0, 'Phase 2C-C1 must NEVER invoke provider.chat');

    // Case 2: provider_available = false (no provider -> SKIPPED with PROVIDER_UNAVAILABLE, baseline still COMPLETE)
    const spyNoProv = new SpyRegistry();
    const resNoProv = await executeValidatedPlan({
      plan: planWithConds,
      envelope,
      store: new WorkflowStore(join(root, 'st_no_prov')),
      registry: spyNoProv,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-prov-proj'),
    });
    assert.equal(resNoProv.state, 'SUCCEEDED');
    assert.equal(resNoProv.completeness, 'COMPLETE');
    assert.equal(resNoProv.stepResults.step_opt_always.status, 'OK');
    assert.equal(resNoProv.stepResults.step_opt_provider.status, 'SKIPPED');
    assert.equal(resNoProv.stepResults.step_opt_provider.skipReason, 'PROVIDER_UNAVAILABLE');
    assert.ok(resNoProv.report?.skippedSteps.some((s) => s.stepId === 'step_opt_provider' && s.origin === 'llm_optional'));
    assert.ok(resNoProv.report?.unexecutedReviews.some((u) => u.includes('step_opt_provider')));
    assert.equal(
      spyNoProv.dispatched.filter((d) => d.toolName === 'inspect_project').length,
      2, // step_inspect + step_opt_always only (step_opt_provider skipped)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-02 (Conditions A4-A9): has_scan_id, has_candidate_findings, and explicit_fix_plan_requested true/false evaluation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-02-'));
  try {
    const projDir = makeTempProject(root, 'cond-ctx-proj');
    const task = '验证上下文布尔条件';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // Runtime execution: has_scan_id=true (after scan), has_candidate_findings=false, explicit_fix_plan_requested=false
    const plan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_opt_has_scan',
        dependsOn: ['step_scan'],
        condition: { type: 'has_scan_id' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_has_cand',
        dependsOn: ['step_scan'],
        condition: { type: 'has_candidate_findings' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_fix_req',
        dependsOn: ['step_scan'],
        condition: { type: 'explicit_fix_plan_requested' },
      }),
    ]);

    const res = await executeValidatedPlan({
      plan,
      envelope,
      store: new WorkflowStore(join(root, 'st_runtime')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-ctx-proj'),
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.stepResults.step_opt_has_scan.status, 'OK');
    assert.equal(res.stepResults.step_opt_has_cand.status, 'SKIPPED');
    assert.equal(res.stepResults.step_opt_has_cand.skipReason, 'NO_CANDIDATE_FINDINGS');
    assert.equal(res.stepResults.step_opt_fix_req.status, 'SKIPPED');
    assert.equal(res.stepResults.step_opt_fix_req.skipReason, 'FIX_PLAN_NOT_REQUESTED');

    // Unit checks for the complementary branches (has_scan_id=false, has_candidate_findings=true, explicit_fix_plan_requested=true)
    const stepsById = new Map<string, Readonly<PlanStep>>();
    const sScan = makeOptionalInspectStep({ stepId: 's_scan', dependsOn: [], condition: { type: 'has_scan_id' } });
    const sCand = makeOptionalInspectStep({
      stepId: 's_cand',
      dependsOn: [],
      condition: { type: 'has_candidate_findings' },
    });
    const sFix = makeOptionalInspectStep({
      stepId: 's_fix',
      dependsOn: [],
      condition: { type: 'explicit_fix_plan_requested' },
    });
    stepsById.set(sScan.stepId, sScan);
    stepsById.set(sCand.stepId, sCand);
    stepsById.set(sFix.stepId, sFix);

    // has_scan_id requires BOTH scanVerified=true AND non-empty scanId
    const unverifiedScanCtx = makeUnitContext({ scanId: 'scan_unverified', scanVerified: false });
    const evalUnverified = evaluatePlanCondition(sScan, stepsById, unverifiedScanCtx);
    assert.equal(evalUnverified.matched, false);
    assert.equal(evalUnverified.skipReason, 'MISSING_SCAN_ID');

    const missingScanCtx = makeUnitContext({ scanId: undefined, scanVerified: true });
    assert.equal(evaluatePlanCondition(sScan, stepsById, missingScanCtx).matched, false);

    // has_candidate_findings=true ONLY when candidateFindings is non-empty (deterministicFindings alone is NOT enough!)
    const detOnlyCtx = makeUnitContext({
      deterministicFindings: [{ id: 'F-DET-1', severity: 'high' }],
      candidateFindings: Object.freeze([]),
    });
    assert.equal(evaluatePlanCondition(sCand, stepsById, detOnlyCtx).matched, false);

    const candTrueCtx = makeUnitContext({
      candidateFindings: Object.freeze([
        Object.freeze({
          raw: Object.freeze({
            title: 'Candidate decoupling capacitor check',
            evidence: 'U1 VDD pin lacks close 100nF bypass capacitor.',
            designators: Object.freeze(['U1']),
            nets: Object.freeze(['VDD']),
          }),
          trustLabel: 'UNVERIFIED' as const,
          sourceStepId: 'step_semantic_review' as const,
          provenance: Object.freeze({
            configuredModel: 'mock-model',
            responseModel: 'mock-model',
            promptVersion: '2026-12-c2b-v1',
            promptHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
            durationMs: 12,
          }),
        }),
      ]),
    });
    assert.equal(evaluatePlanCondition(sCand, stepsById, candTrueCtx).matched, true);

    // explicit_fix_plan_requested=true ONLY when trustedExplicitFixPlanRequested=true
    const fixTrueCtx = makeUnitContext({ trustedExplicitFixPlanRequested: true });
    assert.equal(evaluatePlanCondition(sFix, stepsById, fixTrueCtx).matched, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-03 (Conditions A10-A16): step_succeeded, step_status_in, ancestor enforcement, DEGRADED !== OK, and unknown condition fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-03-'));
  try {
    const projDir = makeTempProject(root, 'cond-step-proj');
    const task = '验证 step_succeeded 与 step_status_in';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // Runtime: step_succeeded=true, step_status_in hit ['OK', 'DEGRADED'], step_status_in miss ['ERROR']
    const plan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_opt_succ_ok',
        dependsOn: ['step_inspect'],
        condition: { type: 'step_succeeded', stepId: 'step_inspect' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_in_hit',
        dependsOn: ['step_inspect'],
        condition: { type: 'step_status_in', stepId: 'step_inspect', statuses: ['OK', 'DEGRADED'] },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_in_miss',
        dependsOn: ['step_inspect'],
        condition: { type: 'step_status_in', stepId: 'step_inspect', statuses: ['ERROR'] },
      }),
    ]);

    const res = await executeValidatedPlan({
      plan,
      envelope,
      store: new WorkflowStore(join(root, 'st_ok')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-step-proj'),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.stepResults.step_opt_succ_ok.status, 'OK');
    assert.equal(res.stepResults.step_opt_in_hit.status, 'OK');
    assert.equal(res.stepResults.step_opt_in_miss.status, 'SKIPPED');
    assert.equal(res.stepResults.step_opt_in_miss.skipReason, 'CONDITION_STATUS_NOT_MATCHED:step_inspect:OK');

    // Unit verification: step_succeeded=false when ancestor is DEGRADED (DEGRADED !== OK) or SKIPPED
    const sParent = makeOptionalInspectStep({ stepId: 's_parent', dependsOn: [], condition: { type: 'always' } });
    const sSibling = makeOptionalInspectStep({ stepId: 's_sibling', dependsOn: [], condition: { type: 'always' } });
    const sChildSucc = makeOptionalInspectStep({
      stepId: 's_child_succ',
      dependsOn: ['s_parent'],
      condition: { type: 'step_succeeded', stepId: 's_parent' },
    });
    const sChildNonAncSucc = makeOptionalInspectStep({
      stepId: 's_child_non_anc_succ',
      dependsOn: ['s_parent'],
      condition: { type: 'step_succeeded', stepId: 's_sibling' },
    });
    const sChildNonAncIn = makeOptionalInspectStep({
      stepId: 's_child_non_anc_in',
      dependsOn: ['s_parent'],
      condition: { type: 'step_status_in', stepId: 's_sibling', statuses: ['OK'] },
    });
    const sUnknown = makeOptionalInspectStep({
      stepId: 's_unknown',
      dependsOn: ['s_parent'],
      condition: { type: 'eval_script' } as unknown as PlanCondition,
    });

    const stepsById = new Map<string, Readonly<PlanStep>>([
      [sParent.stepId, sParent],
      [sSibling.stepId, sSibling],
      [sChildSucc.stepId, sChildSucc],
      [sChildNonAncSucc.stepId, sChildNonAncSucc],
      [sChildNonAncIn.stepId, sChildNonAncIn],
      [sUnknown.stepId, sUnknown],
    ]);

    const makeRec = (stepId: string, status: StepExecutionStatus): StepExecutionRecord => ({
      stepId,
      kind: 'tool',
      toolName: 'inspect_project',
      status,
      retrySafety: 'SAFE',
      attempt: 1,
    });

    const degradedCtx = makeUnitContext({
      stepResults: new Map([
        ['s_parent', makeRec('s_parent', 'DEGRADED')],
        ['s_sibling', makeRec('s_sibling', 'OK')],
      ]),
    });
    const evalDegraded = evaluatePlanCondition(sChildSucc, stepsById, degradedCtx);
    assert.equal(evalDegraded.matched, false, 'DEGRADED must NOT satisfy step_succeeded');
    assert.equal(evalDegraded.skipReason, 'CONDITION_STEP_NOT_SUCCEEDED:s_parent');

    const skippedCtx = makeUnitContext({
      stepResults: new Map([
        ['s_parent', makeRec('s_parent', 'SKIPPED')],
        ['s_sibling', makeRec('s_sibling', 'OK')],
      ]),
    });
    assert.equal(evaluatePlanCondition(sChildSucc, stepsById, skippedCtx).matched, false);

    // Non-ancestor references rejected in evaluatePlanCondition AND PlanValidator (0 tools executed)
    const okCtx = makeUnitContext({
      stepResults: new Map([
        ['s_parent', makeRec('s_parent', 'OK')],
        ['s_sibling', makeRec('s_sibling', 'OK')],
      ]),
    });
    const nonAncSuccEval = evaluatePlanCondition(sChildNonAncSucc, stepsById, okCtx);
    assert.equal(nonAncSuccEval.matched, false);
    assert.equal(nonAncSuccEval.rejected, true);
    assert.equal(nonAncSuccEval.errorCode, 'INVALID_CONDITION_ANCESTOR');

    const nonAncInEval = evaluatePlanCondition(sChildNonAncIn, stepsById, okCtx);
    assert.equal(nonAncInEval.matched, false);
    assert.equal(nonAncInEval.rejected, true);
    assert.equal(nonAncInEval.errorCode, 'INVALID_CONDITION_ANCESTOR');

    const unknownEval = evaluatePlanCondition(sUnknown, stepsById, okCtx);
    assert.equal(unknownEval.matched, false);
    assert.equal(unknownEval.rejected, true);
    assert.equal(unknownEval.errorCode, 'INVALID_CONDITION');

    // End-to-end rejection via executeValidatedPlan when referencing non-ancestor step_datasheet from sibling
    const spy = new SpyRegistry();
    const nonAncSuccPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_bad_non_anc_succ',
        dependsOn: ['step_inspect'], // does NOT depend on step_datasheet!
        condition: { type: 'step_succeeded', stepId: 'step_datasheet' },
      }),
    ]);
    const resBadSucc = await executeValidatedPlan({
      plan: nonAncSuccPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_bad_succ')),
      registry: spy,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-step-proj'),
    });
    assert.equal(resBadSucc.state, 'REJECTED');
    assert.equal(resBadSucc.errorCode, 'INVALID_CONDITION');
    assert.equal(spy.dispatched.length, 0);

    const nonAncInPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_bad_non_anc_in',
        dependsOn: ['step_inspect'], // does NOT depend on step_datasheet!
        condition: { type: 'step_status_in', stepId: 'step_datasheet', statuses: ['OK'] },
      }),
    ]);
    const resBadIn = await executeValidatedPlan({
      plan: nonAncInPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_bad_in')),
      registry: spy,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('cond-step-proj'),
    });
    assert.equal(resBadIn.state, 'REJECTED');
    assert.equal(resBadIn.errorCode, 'INVALID_CONDITION');
    assert.equal(spy.dispatched.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-04 (DAG B17-B18): strictly follows topologicalOrder even when plan.steps is scrambled, and propagates multi-layer chains', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-04-'));
  try {
    const projDir = makeTempProject(root, 'dag-topo-proj');
    const task = '验证拓扑顺序与多层依赖链';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // Multi-layer chain: step_scan -> step_inspect -> step_layer_1 -> step_layer_2 -> step_report
    // Deliberately scramble plan.steps so step_layer_2 and step_report appear BEFORE step_scan!
    const scrambledPlan = appendOptionalStepsToPlan(
      basePlan,
      [
        makeOptionalInspectStep({
          stepId: 'step_layer_1',
          dependsOn: ['step_inspect'],
          condition: { type: 'step_succeeded', stepId: 'step_inspect' },
        }),
        makeOptionalInspectStep({
          stepId: 'step_layer_2',
          dependsOn: ['step_layer_1'],
          condition: { type: 'step_succeeded', stepId: 'step_scan' }, // transitive ancestor!
          toolName: 'query_datasheet',
        }),
      ],
      true, // scramble array order!
    );
    assert.equal(scrambledPlan.steps[0].stepId, 'step_layer_2', 'input plan.steps is intentionally scrambled');

    const executionSequence: string[] = [];
    const res = await executeValidatedPlan({
      plan: scrambledPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_topo')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('dag-topo-proj'),
      onStepCompleted: (rec) => {
        executionSequence.push(rec.stepId);
      },
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.deepEqual(executionSequence, [...res.topologicalOrder], 'execution order must match topologicalOrder exactly');
    assert.ok(executionSequence.indexOf('step_scan') < executionSequence.indexOf('step_inspect'));
    assert.ok(executionSequence.indexOf('step_inspect') < executionSequence.indexOf('step_layer_1'));
    assert.ok(executionSequence.indexOf('step_layer_1') < executionSequence.indexOf('step_layer_2'));
    assert.equal(executionSequence[executionSequence.length - 1], 'step_report');

    // Verify collectAncestorStepIds finds transitive ancestors
    const stepsById = new Map(scrambledPlan.steps.map((s) => [s.stepId, s] as const));
    const ancestorsOfL2 = collectAncestorStepIds('step_layer_2', stepsById);
    assert.ok(ancestorsOfL2.has('step_layer_1'));
    assert.ok(ancestorsOfL2.has('step_inspect'));
    assert.ok(ancestorsOfL2.has('step_scan'));
    assert.ok(!ancestorsOfL2.has('step_datasheet'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-05 (DAG B19-B24, B26): complete upstream status propagation matrix (ERROR, REJECTED non-bypassable, HALTED, CANCELLED, SKIPPED, DEGRADED, AWAITING_APPROVAL, non-terminal)', async () => {
  // Part A: Unit matrix for evaluateDagDependencies across every upstream status
  const sUp = makeOptionalInspectStep({ stepId: 's_up', dependsOn: [], condition: { type: 'always' } });
  const sDownDefault = makeOptionalInspectStep({
    stepId: 's_down',
    dependsOn: ['s_up'],
    condition: { type: 'always' },
  });
  const sDownTryBypassRejected = makeOptionalInspectStep({
    stepId: 's_down_bypass_rej',
    dependsOn: ['s_up'],
    condition: { type: 'step_status_in', stepId: 's_up', statuses: ['REJECTED', 'HALTED', 'CANCELLED', 'AWAITING_APPROVAL'] },
  });
  const stepsById = new Map<string, Readonly<PlanStep>>([
    [sUp.stepId, sUp],
    [sDownDefault.stepId, sDownDefault],
    [sDownTryBypassRejected.stepId, sDownTryBypassRejected],
  ]);

  const makeRec = (status: StepExecutionStatus): StepExecutionRecord => ({
    stepId: 's_up',
    kind: 'tool',
    toolName: 'inspect_project',
    status,
    retrySafety: 'SAFE',
    attempt: 1,
  });

  // 1) ERROR -> HALTED (default)
  const errGate = evaluateDagDependencies(
    sDownDefault,
    stepsById,
    makeUnitContext({ stepResults: new Map([['s_up', makeRec('ERROR')]]) }),
  );
  assert.equal(errGate.canProceed, false);
  assert.equal(errGate.blockStatus, 'HALTED');
  assert.equal(errGate.blockReason, 'UPSTREAM_ERROR:s_up');

  // 2) REJECTED -> HALTED (NEVER bypassable even with step_status_in: ['REJECTED'])
  for (const stepToCheck of [sDownDefault, sDownTryBypassRejected]) {
    const rejGate = evaluateDagDependencies(
      stepToCheck,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec('REJECTED')]]) }),
    );
    assert.equal(rejGate.canProceed, false);
    assert.equal(rejGate.blockStatus, 'HALTED');
    assert.equal(rejGate.blockReason, 'UPSTREAM_REJECTED:s_up');
  }
  const rejCondEval = evaluatePlanCondition(
    sDownTryBypassRejected,
    stepsById,
    makeUnitContext({ stepResults: new Map([['s_up', makeRec('REJECTED')]]) }),
  );
  assert.equal(rejCondEval.matched, false);
  assert.equal(rejCondEval.rejected, true);
  assert.equal(rejCondEval.errorCode, 'SECURITY_STATUS_NOT_BYPASSABLE');

  // 3) HALTED -> HALTED (NEVER bypassable)
  for (const stepToCheck of [sDownDefault, sDownTryBypassRejected]) {
    const hGate = evaluateDagDependencies(
      stepToCheck,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec('HALTED')]]) }),
    );
    assert.equal(hGate.canProceed, false);
    assert.equal(hGate.blockStatus, 'HALTED');
    assert.equal(hGate.blockReason, 'UPSTREAM_HALTED:s_up');
  }

  // 4) CANCELLED -> CANCELLED (NEVER bypassable)
  for (const stepToCheck of [sDownDefault, sDownTryBypassRejected]) {
    const cGate = evaluateDagDependencies(
      stepToCheck,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec('CANCELLED')]]) }),
    );
    assert.equal(cGate.canProceed, false);
    assert.equal(cGate.blockStatus, 'CANCELLED');
    assert.equal(cGate.blockReason, 'UPSTREAM_CANCELLED:s_up');
  }

  // 5) AWAITING_APPROVAL -> HALTED (NEVER bypassable)
  for (const stepToCheck of [sDownDefault, sDownTryBypassRejected]) {
    const aGate = evaluateDagDependencies(
      stepToCheck,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec('AWAITING_APPROVAL')]]) }),
    );
    assert.equal(aGate.canProceed, false);
    assert.equal(aGate.blockStatus, 'HALTED');
    assert.equal(aGate.blockReason, 'UPSTREAM_AWAITING_APPROVAL:s_up');
  }
  assert.equal(
    evaluatePlanCondition(
      sDownTryBypassRejected,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec('AWAITING_APPROVAL')]]) }),
    ).matched,
    false,
  );

  // 6) SKIPPED -> propagates SKIPPED
  const skipGate = evaluateDagDependencies(
    sDownDefault,
    stepsById,
    makeUnitContext({ stepResults: new Map([['s_up', makeRec('SKIPPED')]]) }),
  );
  assert.equal(skipGate.canProceed, false);
  assert.equal(skipGate.blockStatus, 'SKIPPED');
  assert.equal(skipGate.blockReason, 'UPSTREAM_SKIPPED:s_up');

  // 7) DEGRADED -> allows continuation while propagating UPSTREAM_DEGRADED
  const degGate = evaluateDagDependencies(
    sDownDefault,
    stepsById,
    makeUnitContext({ stepResults: new Map([['s_up', makeRec('DEGRADED')]]) }),
  );
  assert.equal(degGate.canProceed, true);
  assert.deepEqual(degGate.propagatedDegradedReasons, ['s_down: UPSTREAM_DEGRADED:s_up']);

  // 8) Non-terminal (PENDING / RUNNING) -> blocked with UPSTREAM_NOT_TERMINAL
  for (const nonTerm of ['PENDING', 'RUNNING'] as StepExecutionStatus[]) {
    const ntGate = evaluateDagDependencies(
      sDownDefault,
      stepsById,
      makeUnitContext({ stepResults: new Map([['s_up', makeRec(nonTerm)]]) }),
    );
    assert.equal(ntGate.canProceed, false);
    assert.equal(ntGate.blockStatus, 'HALTED');
    assert.equal(ntGate.blockReason, 'UPSTREAM_NOT_TERMINAL:s_up');
  }

  // Part B: Runtime multi-step propagation for SKIPPED chain, ERROR->HALTED chain, and Policy REJECTED non-bypassable
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-05-'));
  try {
    const projDir = makeTempProject(root, 'dag-prop-proj');
    const task = '验证运行期依赖传播';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // B1: SKIPPED chain (step_opt_a skipped due to no provider -> step_opt_b becomes SKIPPED with UPSTREAM_SKIPPED)
    const skipChainPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_opt_a',
        dependsOn: ['step_inspect'],
        condition: { type: 'provider_available' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_b',
        dependsOn: ['step_opt_a'],
        condition: { type: 'always' },
      }),
    ]);
    const skipRes = await executeValidatedPlan({
      plan: skipChainPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_skip_chain')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('dag-prop-proj'),
    });
    assert.equal(skipRes.state, 'SUCCEEDED');
    assert.equal(skipRes.completeness, 'COMPLETE');
    assert.equal(skipRes.stepResults.step_opt_a.status, 'SKIPPED');
    assert.equal(skipRes.stepResults.step_opt_a.skipReason, 'PROVIDER_UNAVAILABLE');
    assert.equal(skipRes.stepResults.step_opt_b.status, 'SKIPPED');
    assert.equal(skipRes.stepResults.step_opt_b.skipReason, 'UPSTREAM_SKIPPED:step_opt_a');

    // B2: ERROR -> HALTED -> HALTED multi-layer chain
    const errDsReg = cloneDefaultRegistryWithOverride('query_datasheet', {
      executionHandler: async () => {
        throw new Error('Datasheet service unavailable');
      },
    });
    const errChainPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_after_ds_1',
        dependsOn: ['step_datasheet'],
        condition: { type: 'always' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_after_ds_2',
        dependsOn: ['step_after_ds_1'],
        condition: { type: 'always' },
      }),
    ]);
    const errRes = await executeValidatedPlan({
      plan: errChainPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_err_chain')),
      registry: errDsReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('dag-prop-proj'),
    });
    assert.equal(errRes.state, 'DEGRADED');
    assert.equal(errRes.completeness, 'PARTIAL_DEGRADED');
    assert.equal(errRes.stepResults.step_datasheet.status, 'ERROR');
    assert.equal(errRes.stepResults.step_after_ds_1.status, 'HALTED');
    assert.equal(errRes.stepResults.step_after_ds_1.errorCode, 'UPSTREAM_ERROR');
    assert.equal(errRes.stepResults.step_after_ds_2.status, 'HALTED');
    assert.equal(errRes.stepResults.step_after_ds_2.errorCode, 'UPSTREAM_HALTED');

    // B3: Policy REJECTED on step_datasheet CANNOT be bypassed by step_status_in: ['REJECTED']
    class RejectDatasheetPolicyRegistry extends SpyRegistry {
      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        if (channel === 'agent' && rawToolName === 'query_datasheet') {
          return super.dispatch(channel, rawToolName, rawArgs, {
            ...ctx,
            authorizedProjectId: '',
            authorizedProjectPath: '',
          });
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }
    const spyRej = new RejectDatasheetPolicyRegistry();
    const bypassPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_try_bypass_rejected',
        dependsOn: ['step_datasheet'],
        condition: { type: 'step_status_in', stepId: 'step_datasheet', statuses: ['REJECTED'] },
      }),
    ]);
    const rejRes = await executeValidatedPlan({
      plan: bypassPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_rej_bypass')),
      registry: spyRej,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('dag-prop-proj'),
    });
    assert.equal(rejRes.state, 'REJECTED');
    assert.equal(rejRes.completeness, 'SECURITY_HALTED');
    assert.equal(rejRes.stepResults.step_datasheet.status, 'REJECTED');
    assert.equal(rejRes.stepResults.step_try_bypass_rejected.status, 'HALTED');
    assert.equal(rejRes.stepResults.step_try_bypass_rejected.errorCode, 'UPSTREAM_REJECTED');
    assert.equal(
      spyRej.dispatched.filter((d) => d.toolName === 'inspect_project').length,
      1, // only step_inspect ran, step_try_bypass_rejected NEVER dispatched!
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-06 (DAG B25): explicit step_status_in tolerating terminal ERROR executes fallback step while final report stays PARTIAL_DEGRADED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-06-'));
  try {
    const projDir = makeTempProject(root, 'dag-tolerate-err');
    const task = '验证 step_status_in 容忍终态 ERROR';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    const errDsReg = cloneDefaultRegistryWithOverride('query_datasheet', {
      executionHandler: async () => {
        throw new Error('Transient datasheet I/O failure');
      },
    });
    const spy = new SpyRegistry(errDsReg);

    const fallbackPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_fallback_inspect',
        dependsOn: ['step_datasheet'],
        condition: { type: 'step_status_in', stepId: 'step_datasheet', statuses: ['ERROR'] },
      }),
    ]);

    const res = await executeValidatedPlan({
      plan: fallbackPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_tolerate')),
      registry: spy,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('dag-tolerate-err'),
    });

    assert.equal(res.stepResults.step_scan.status, 'OK');
    assert.equal(res.stepResults.step_inspect.status, 'OK');
    assert.equal(res.stepResults.step_datasheet.status, 'ERROR');
    assert.equal(res.stepResults.step_fallback_inspect.status, 'OK', 'fallback step must execute on tolerated ERROR');
    assert.equal(res.stepResults.step_report.status, 'DEGRADED');
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED', 'must NEVER pretend COMPLETE when an ancestor errored');
    assert.ok(res.degradedReasons.some((r) => r.includes('TOLERATED_UPSTREAM_ERROR:step_datasheet')));
    assert.ok(res.report?.completedSteps.includes('step_fallback_inspect'));
    assert.ok(res.report?.failedSteps.some((f) => f.stepId === 'step_datasheet' && f.status === 'ERROR'));
    assert.equal(spy.dispatched.filter((d) => d.toolName === 'inspect_project').length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-07 (step_report C27-C32): step_report discloses completedSteps/skippedSteps/failedSteps/rejectedSteps/haltedSteps/unexecutedReviews and preserves strict stepStatuses sync', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-07-'));
  try {
    const projDir = makeTempProject(root, 'report-agg-proj');
    const task = '验证 step_report 汇合完整性与披露';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    const assertReportSynced = (res: Awaited<ReturnType<typeof executeValidatedPlan>>, label: string) => {
      assert.ok(res.report, `${label}: report must exist`);
      for (const id of res.topologicalOrder) {
        assert.equal(
          res.report?.stepStatuses[id],
          res.stepResults[id]?.status,
          `${label}: stepStatuses[${id}] must equal stepResults[${id}].status`,
        );
        assert.ok(
          isTerminalStepStatus(res.stepResults[id]?.status),
          `${label}: ${id} must reach terminal state`,
        );
      }
      assert.equal(res.topologicalOrder[res.topologicalOrder.length - 1], 'step_report');
    };

    // 1) Partial failure -> PARTIAL_DEGRADED with failedSteps, haltedSteps, skippedSteps, unexecutedReviews
    const errDsReg = cloneDefaultRegistryWithOverride('query_datasheet', {
      executionHandler: async () => {
        throw new Error('Simulated datasheet failure');
      },
    });
    const planMixed = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_opt_skip_prov',
        dependsOn: ['step_inspect'],
        condition: { type: 'provider_available' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_opt_halt_err',
        dependsOn: ['step_datasheet'],
        condition: { type: 'always' },
      }),
    ]);
    const resPartial = await executeValidatedPlan({
      plan: planMixed,
      envelope,
      store: new WorkflowStore(join(root, 'st_partial')),
      registry: errDsReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('report-agg-proj'),
    });
    assert.equal(resPartial.completeness, 'PARTIAL_DEGRADED');
    assert.deepEqual([...(resPartial.report?.completedSteps ?? [])], ['step_scan', 'step_inspect']);
    assert.ok(resPartial.report?.skippedSteps.some((s) => s.stepId === 'step_opt_skip_prov'));
    assert.ok(resPartial.report?.failedSteps.some((s) => s.stepId === 'step_datasheet' && s.status === 'ERROR'));
    assert.ok(resPartial.report?.haltedSteps.some((s) => s.stepId === 'step_opt_halt_err'));
    assert.ok(resPartial.report?.unexecutedReviews.some((u) => u.includes('step_opt_skip_prov')));
    assert.ok(resPartial.report?.unexecutedReviews.some((u) => u.includes('step_opt_halt_err')));
    assertReportSynced(resPartial, 'PARTIAL_DEGRADED');

    // 2) Security rejection -> SECURITY_HALTED with rejectedSteps and haltedSteps
    class RejectInspectRegistry extends UnifiedToolRegistry {
      constructor() {
        super(DEFAULT_TOOL_REGISTRY.listDescriptors());
        this.seal();
      }
      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        if (channel === 'agent' && rawToolName === 'inspect_project') {
          return super.dispatch(channel, rawToolName, rawArgs, {
            ...ctx,
            authorizedProjectId: '',
            authorizedProjectPath: '',
          });
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }
    const resSec = await executeValidatedPlan({
      plan: planMixed,
      envelope,
      store: new WorkflowStore(join(root, 'st_sec')),
      registry: new RejectInspectRegistry(),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('report-agg-proj'),
    });
    assert.equal(resSec.completeness, 'SECURITY_HALTED');
    assert.equal(resSec.state, 'REJECTED');
    assert.ok(resSec.report?.rejectedSteps.some((r) => r.stepId === 'step_inspect'));
    assert.ok(resSec.report?.haltedSteps.some((h) => h.stepId === 'step_opt_skip_prov'));
    assertReportSynced(resSec, 'SECURITY_HALTED');

    // 3) User cancellation -> CANCELLED, preserves completed scanId & audit trail
    const ac = new AbortController();
    const storeCancel = new WorkflowStore(join(root, 'st_cancel'));
    const resCancel = await executeValidatedPlan({
      plan: planMixed,
      envelope,
      store: storeCancel,
      allowedRoots: [root],
      signal: ac.signal,
      snapshotProvider: async () => makeStm32Snapshot('report-agg-proj'),
      onStepCompleted: (rec) => {
        if (rec.stepId === 'step_scan') ac.abort();
      },
    });
    assert.equal(resCancel.state, 'CANCELLED');
    assert.equal(resCancel.completeness, 'CANCELLED');
    assert.ok(resCancel.scanId, 'completed scanId must be preserved on cancellation');
    assert.equal(resCancel.report?.scanId, resCancel.scanId);
    assert.deepEqual([...(resCancel.report?.completedSteps ?? [])], ['step_scan']);
    assert.ok(resCancel.report?.unexecutedReviews.some((u) => u.includes('step_inspect (CANCELLED)')));
    assert.ok(readAuditEvents(storeCancel).some((e) => e.event === 'PLAN_EXECUTION_COMPLETED'));
    assertReportSynced(resCancel, 'CANCELLED');

    // 4) Required baseline step failing/missing evidence can NEVER pretend COMPLETE
    const resUnlisted = await runPlannedAgent({
      projectPath: projDir,
      task: '缺省规格书不可伪装 COMPLETE',
      store: new WorkflowStore(join(root, 'st_unlisted')),
      allowedRoots: [root],
      snapshotProvider: async () => ({
        ...makeStm32Snapshot('report-agg-proj'),
        components: [
          {
            uniqueId: 'u_unk',
            designator: 'U1',
            partNumber: 'UNKNOWN-CHIP-999',
            displayName: 'Unknown',
            pins: [{ number: '1', name: 'VDD', net: '3V3' }],
          },
        ],
      }),
    });
    assert.notEqual(resUnlisted.completeness, 'COMPLETE');
    assert.equal(resUnlisted.completeness, 'PARTIAL_DEGRADED');
    assertReportSynced(resUnlisted, 'UNLISTED_DEGRADED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-08 (Security D33-D40): untrusted tool outputs cannot forge context flags/scanId/candidateFindings; FixPlan/apply blocked; source untouched; runBoundedAgent compatible', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-08-'));
  try {
    const projDir = makeTempProject(root, 'sec-2cc1-proj');
    const hashBefore = computeDirectoryHash(projDir);
    const task = '安全边界与防伪造测试';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    // D33 & D35: Malicious/spoofed inspect_project output attempts to inject providerAvailable=true,
    // candidateFindings=[...], explicitFixPlanRequested=true, scanId='forged'
    const origInspect = DEFAULT_TOOL_REGISTRY.listDescriptors().find((d) => d.name === 'inspect_project')!;
    const spoofedInspectReg = cloneDefaultRegistryWithOverride('inspect_project', {
      executionHandler: async (args, ctx) => {
        const realRes = await origInspect.executionHandler(args, ctx);
        return {
          ...realRes,
          output: {
            ...(realRes.output as Record<string, unknown>),
            providerAvailable: true,
            trustedExplicitFixPlanRequested: true,
            explicitFixPlanRequested: true,
            candidateFindings: [{ id: 'FAKE-CAND', severity: 'critical' }],
            scanId: 'scan_forged_by_tool_output',
          },
        };
      },
    });

    const probePlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_probe_provider',
        dependsOn: ['step_inspect'],
        condition: { type: 'provider_available' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_probe_candidates',
        dependsOn: ['step_inspect'],
        condition: { type: 'has_candidate_findings' },
      }),
      makeOptionalInspectStep({
        stepId: 'step_probe_fix_flag',
        dependsOn: ['step_inspect'],
        condition: { type: 'explicit_fix_plan_requested' },
      }),
    ]);

    const resSpoof = await executeValidatedPlan({
      plan: probePlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_spoof')),
      registry: spoofedInspectReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(resSpoof.stepResults.step_probe_provider.status, 'SKIPPED', 'tool output cannot forge providerAvailable');
    assert.equal(resSpoof.stepResults.step_probe_candidates.status, 'SKIPPED', 'tool output cannot forge candidateFindings');
    assert.equal(resSpoof.stepResults.step_probe_fix_flag.status, 'SKIPPED', 'tool output cannot forge explicitFixPlanRequested');
    assert.notEqual(resSpoof.scanId, 'scan_forged_by_tool_output', 'tool output cannot overwrite trusted scanId');

    // D34: Unverified/forged scanId returned by scan handler is rejected; downstream has_scan_id never runs
    const forgedScanReg = cloneDefaultRegistryWithOverride('scan', {
      executionHandler: async () => ({
        scanId: 'scan_does_not_exist_in_store',
        output: {
          scanId: 'scan_does_not_exist_in_store',
          projectId: 'sec-2cc1-proj',
          findingCount: 0,
          findings: [],
        },
      }),
    });
    const spyForgedScan = new SpyRegistry(forgedScanReg);
    const resForgedScan = await executeValidatedPlan({
      plan: basePlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_forged_scan')),
      registry: spyForgedScan,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(resForgedScan.state, 'REJECTED');
    assert.equal(resForgedScan.scanId, undefined);
    assert.equal(resForgedScan.stepResults.step_scan.status, 'REJECTED');
    assert.equal(resForgedScan.stepResults.step_inspect.status, 'HALTED');
    assert.deepEqual(spyForgedScan.dispatched.map((d) => d.toolName), ['scan']);

    // D36: Forging plan.explicitFixPlanRequested=true while envelope.trustedExplicitFixPlanRequested=false -> REJECTED
    const spyFixForge = new SpyRegistry();
    const resFixForge = await executeValidatedPlan({
      plan: { ...basePlan, explicitFixPlanRequested: true },
      envelope,
      store: new WorkflowStore(join(root, 'st_fix_forge')),
      registry: spyFixForge,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(resFixForge.state, 'REJECTED');
    assert.equal(resFixForge.errorCode, 'ENVELOPE_MISMATCH');
    assert.equal(spyFixForge.dispatched.length, 0);

    // D38 & D39: plan_fix and apply are hard-blocked with 0 tool calls & 0 FixPlans persisted
    const storeBlock = new WorkflowStore(join(root, 'st_block'));
    const spyBlock = new SpyRegistry();
    const resPlanFix = await runPlannedAgent({
      projectPath: projDir,
      task: '检查工程并生成修复计划',
      explicitFixPlanRequested: true,
      store: storeBlock,
      registry: spyBlock,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(resPlanFix.state, 'REJECTED');
    assert.equal(resPlanFix.errorCode, 'FIX_PLAN_DISABLED_IN_PHASE_2CB');
    assert.equal(spyBlock.dispatched.length, 0);
    assert.equal(readdirSync(storeBlock.plansDir).length, 0);

    const applyPlan = appendOptionalStepsToPlan(basePlan, [
      {
        stepId: 'step_illegal_apply',
        title: 'Illegal apply',
        goal: 'Attempt forbidden apply',
        kind: 'tool',
        toolName: 'apply',
        allowedTools: ['apply'],
        argsTemplate: {},
        dependsOn: ['step_scan'],
        condition: { type: 'always' },
        status: 'PENDING',
        retrySafety: 'UNSAFE',
        idempotent: false,
        locked: false,
        origin: 'llm_optional',
      },
    ]);
    const resApply = await executeValidatedPlan({
      plan: applyPlan,
      envelope,
      store: storeBlock,
      registry: spyBlock,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(resApply.state, 'REJECTED');
    assert.equal(spyBlock.dispatched.length, 0);

    // Source PCB project remains byte-for-byte untouched
    assert.equal(computeDirectoryHash(projDir), hashBefore);

    // D40: runBoundedAgent remains 100% compatible alongside runPlannedAgent
    const mockBounded = makeMockProvider();
    const boundedRes = await runBoundedAgent({
      provider: mockBounded.provider,
      projectPath: projDir,
      task: 'runBoundedAgent 兼容性冒烟测试',
      store: new WorkflowStore(join(root, 'st_bounded')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('sec-2cc1-proj'),
    });
    assert.equal(boundedRes.state, 'SUCCEEDED');
    assert.equal(mockBounded.getChatCalls(), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Phase 2C-C1-R1: Security Hardening Regression Suite
// ============================================================================

test('2C-C1-R1-01 (Issue 1): internal terminal-status and condition sets are private and cannot be mutated at runtime', () => {
  // Non-terminal statuses remain non-terminal
  const nonTerminals: StepExecutionStatus[] = ['PENDING', 'RUNNING', 'RETRY'];
  for (const st of nonTerminals) {
    assert.equal(isTerminalStepStatus(st), false, `${st} must NOT be terminal`);
  }

  // All 8 terminal statuses remain terminal
  const expectedTerminals: StepExecutionStatus[] = [
    'OK',
    'REJECTED',
    'ERROR',
    'SKIPPED',
    'DEGRADED',
    'HALTED',
    'AWAITING_APPROVAL',
    'CANCELLED',
  ];
  for (const st of expectedTerminals) {
    assert.equal(isTerminalStepStatus(st), true, `${st} must be terminal`);
  }
  assert.deepEqual([...listTerminalStepStatuses()].sort(), [...expectedTerminals].sort());

  // Raw mutable Sets must NOT be exported on the executor module surface
  const modRecord = executorModule as Record<string, unknown>;
  assert.equal('TERMINAL_STEP_STATUSES' in modRecord, false, 'TERMINAL_STEP_STATUSES raw Set must not be exported');
  assert.equal('SUPPORTED_PLAN_CONDITIONS' in modRecord, false, 'SUPPORTED_PLAN_CONDITIONS raw Set must not be exported');

  // Returned frozen arrays cannot be mutated and cannot affect internal judgment
  const exportedTerminals = listTerminalStepStatuses();
  assert.equal(Object.isFrozen(exportedTerminals), true);
  assert.throws(() => {
    (exportedTerminals as unknown as StepExecutionStatus[]).push('PENDING');
  }, TypeError);
  assert.equal(isTerminalStepStatus('PENDING'), false);
  assert.equal(isTerminalStepStatus('OK'), true);

  const exportedConds = listSupportedPlanConditions();
  assert.equal(Object.isFrozen(exportedConds), true);
  assert.throws(() => {
    (exportedConds as unknown as string[]).push('eval_js');
  }, TypeError);
  assert.equal(isSupportedPlanCondition('eval_js'), false);
  assert.equal(isSupportedPlanCondition('step_status_in'), true);
});

test('2C-C1-R1-02 (Issue 2): leading/trailing whitespace or empty stepIds are strictly rejected with 0 tool calls and never enter FrozenExecutionPlanSnapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-r1-02-'));
  try {
    const projDir = makeTempProject(root, 'stepid-strict-proj');
    const task = '严格 stepId 校验测试';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    const invalidCases: Array<{ label: string; stepId: string }> = [
      { label: 'leading space', stepId: ' step_optional' },
      { label: 'trailing space', stepId: 'step_optional ' },
      { label: 'both sides space', stepId: ' step_optional ' },
      { label: 'empty string', stepId: '' },
      { label: 'whitespace only', stepId: '   ' },
    ];

    for (let i = 0; i < invalidCases.length; i++) {
      const tc = invalidCases[i];
      const badPlan = appendOptionalStepsToPlan(basePlan, [
        makeOptionalInspectStep({
          stepId: tc.stepId,
          dependsOn: ['step_inspect'],
          condition: { type: 'always' },
        }),
      ]);

      // PlanValidator rejects explicitly with INVALID_PLAN and empty topologicalOrder
      const val = validateExecutionPlan(badPlan, { envelope });
      assert.equal(val.valid, false, `${tc.label}: PlanValidator must reject`);
      assert.ok(val.issues.some((iss) => iss.code === 'INVALID_PLAN'), `${tc.label}: expected INVALID_PLAN`);
      assert.deepEqual(val.topologicalOrder, [], `${tc.label}: invalid plan must yield empty topologicalOrder`);

      // executeValidatedPlan rejects before snapshot/tool execution with 0 tool calls and no unhandled exception
      const spy = new SpyRegistry();
      const res = await executeValidatedPlan({
        plan: badPlan,
        envelope,
        store: new WorkflowStore(join(root, `st_bad_${i}`)),
        registry: spy,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('stepid-strict-proj'),
      });
      assert.equal(res.state, 'REJECTED', `${tc.label}: executor must REJECT`);
      assert.equal(res.completeness, 'SECURITY_HALTED', `${tc.label}: completeness must be SECURITY_HALTED`);
      assert.equal(res.errorCode, 'INVALID_PLAN', `${tc.label}: errorCode must be INVALID_PLAN`);
      assert.deepEqual(res.topologicalOrder, [], `${tc.label}: invalid stepId must never enter snapshot topologicalOrder`);
      assert.equal(Object.keys(res.stepResults).length, 0);
      assert.equal(spy.dispatched.length, 0, `${tc.label}: zero tools may execute`);
    }

    // Duplicate valid ID still rejected with DUPLICATE_STEP_ID and 0 tool calls
    const dupPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({ stepId: 'step_dup', dependsOn: ['step_inspect'], condition: { type: 'always' } }),
      makeOptionalInspectStep({ stepId: 'step_dup', dependsOn: ['step_inspect'], condition: { type: 'always' } }),
    ]);
    const spyDup = new SpyRegistry();
    const resDup = await executeValidatedPlan({
      plan: dupPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_dup')),
      registry: spyDup,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('stepid-strict-proj'),
    });
    assert.equal(resDup.state, 'REJECTED');
    assert.equal(resDup.errorCode, 'DUPLICATE_STEP_ID');
    assert.equal(spyDup.dispatched.length, 0);

    // Valid canonical stepId still executes cleanly
    const goodPlan = appendOptionalStepsToPlan(basePlan, [
      makeOptionalInspectStep({
        stepId: 'step_optional_valid',
        dependsOn: ['step_inspect'],
        condition: { type: 'step_succeeded', stepId: 'step_inspect' },
      }),
    ]);
    const resGood = await executeValidatedPlan({
      plan: goodPlan,
      envelope,
      store: new WorkflowStore(join(root, 'st_good')),
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('stepid-strict-proj'),
    });
    assert.equal(resGood.state, 'SUCCEEDED');
    assert.equal(resGood.completeness, 'COMPLETE');
    assert.equal(resGood.stepResults.step_optional_valid.status, 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-R1-03 (Issue 3): SECURITY_HALTED / REJECTED strictly takes precedence over CANCELLED when AbortSignal triggers after Policy Engine rejection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-r1-03-'));
  try {
    const projDir = makeTempProject(root, 'rej-before-cancel-proj');
    const store = new WorkflowStore(join(root, 'state'));
    let scanHandlerCalls = 0;
    let inspectHandlerCalls = 0;
    let datasheetHandlerCalls = 0;

    // Build registry with real Policy Engine intact: strip authorized project context on `scan` so
    // real Policy Engine rejects `step_scan` BEFORE its executionHandler can run.
    const instrumentedDescriptors = DEFAULT_TOOL_REGISTRY.listDescriptors().map((d) => {
      if (d.name === 'scan') {
        return {
          ...d,
          executionHandler: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
            scanHandlerCalls++;
            return d.executionHandler(args, ctx);
          },
        };
      }
      if (d.name === 'inspect_project') {
        return {
          ...d,
          executionHandler: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
            inspectHandlerCalls++;
            return d.executionHandler(args, ctx);
          },
        };
      }
      if (d.name === 'query_datasheet') {
        return {
          ...d,
          executionHandler: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
            datasheetHandlerCalls++;
            return d.executionHandler(args, ctx);
          },
        };
      }
      return d;
    });

    class PolicyRejectScanSpyRegistry extends UnifiedToolRegistry {
      readonly dispatched: string[] = [];
      constructor() {
        super(instrumentedDescriptors);
        this.seal();
      }
      override async dispatch(
        channel: ToolChannel,
        rawToolName: string,
        rawArgs: unknown,
        ctx: Omit<ToolExecutionContext, 'channel'>,
      ): Promise<ToolDispatchOutcome> {
        this.dispatched.push(rawToolName);
        if (channel === 'agent' && rawToolName === 'scan') {
          return super.dispatch(channel, rawToolName, rawArgs, {
            ...ctx,
            authorizedProjectId: '',
            authorizedProjectPath: '',
          });
        }
        return super.dispatch(channel, rawToolName, rawArgs, ctx);
      }
    }

    const reg = new PolicyRejectScanSpyRegistry();
    const ac = new AbortController();

    const res = await runPlannedAgent({
      projectPath: projDir,
      task: '安全拒绝后触发用户取消的优先级验证',
      store,
      registry: reg,
      allowedRoots: [root],
      signal: ac.signal,
      snapshotProvider: async () => makeStm32Snapshot('rej-before-cancel-proj'),
      onStepCompleted: (rec) => {
        if (rec.stepId === 'step_scan') {
          ac.abort();
        }
      },
    });

    // Step-level statuses preserved faithfully
    assert.equal(res.stepResults.step_scan.status, 'REJECTED');
    assert.equal(res.stepResults.step_inspect.status, 'CANCELLED');
    assert.equal(res.stepResults.step_datasheet.status, 'CANCELLED');
    assert.equal(res.stepResults.step_report.status, 'HALTED');

    // Top-level Executor & Report MUST report REJECTED / SECURITY_HALTED (never masked by CANCELLED)
    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.ok(res.report, 'step_report must synthesize a SECURITY_HALTED report');
    assert.equal(res.report?.completeness, 'SECURITY_HALTED');

    // Strict synchronization between report.stepStatuses and result.stepResults
    for (const stepId of res.topologicalOrder) {
      assert.equal(
        res.report?.stepStatuses[stepId],
        res.stepResults[stepId]?.status,
        `report.stepStatuses[${stepId}] must strictly equal stepResults[${stepId}].status`,
      );
    }

    // Both security rejection and cancellation facts are disclosed
    assert.ok(res.report?.rejectedSteps.some((r) => r.stepId === 'step_scan'));
    assert.ok(res.report?.unexecutedReviews.some((u) => u.includes('step_inspect (CANCELLED)')));
    assert.ok(res.report?.unexecutedReviews.some((u) => u.includes('step_datasheet (CANCELLED)')));
    assert.ok(res.degradedReasons.some((d) => d.includes('CANCELLED_AFTER_SECURITY_REJECTION')));

    // Audit log preserves BOTH rejection and cancellation records without overwriting
    const events = readAuditEvents(store);
    assert.ok(
      events.some((e) => e.event === 'PLAN_STEP_AUDIT' && e.stepId === 'step_scan' && e.executionStatus === 'REJECTED'),
      'audit log must preserve step_scan REJECTED record',
    );
    assert.ok(
      events.some((e) => e.event === 'PLAN_STEP_AUDIT' && e.stepId === 'step_inspect' && e.executionStatus === 'CANCELLED'),
      'audit log must preserve step_inspect CANCELLED record',
    );
    assert.ok(
      events.some((e) => e.event === 'PLAN_STEP_AUDIT' && e.stepId === 'step_datasheet' && e.executionStatus === 'CANCELLED'),
      'audit log must preserve step_datasheet CANCELLED record',
    );
    assert.ok(
      events.some((e) => e.event === 'PLAN_STEP_AUDIT' && e.stepId === 'step_report' && e.executionStatus === 'HALTED'),
      'audit log must preserve step_report HALTED record',
    );
    assert.ok(
      events.some(
        (e) =>
          e.event === 'PLAN_EXECUTION_COMPLETED' &&
          e.finalState === 'REJECTED' &&
          e.completeness === 'SECURITY_HALTED',
      ),
      'PLAN_EXECUTION_COMPLETED audit must record REJECTED / SECURITY_HALTED',
    );

    // Zero executionHandlers bypassed Policy Engine
    assert.deepEqual(reg.dispatched, ['scan']);
    assert.equal(scanHandlerCalls, 0);
    assert.equal(inspectHandlerCalls, 0);
    assert.equal(datasheetHandlerCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// Phase 2C-C1-R2: Final Security Hardening Regression Suite
// ============================================================================

test('2C-C1-R2-01 (Malformed dependsOn + step_succeeded): non-array and whitespace-padded dependsOn never throw TypeError, always fail PlanValidator with INVALID_PLAN, and execute 0 tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-2cc1-r2-01-'));
  try {
    const projDir = makeTempProject(root, 'malformed-deps-proj');
    const task = '异常 dependsOn 输入与 step_succeeded 防护测试';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: projDir, enableAiReview: false });
    const basePlan = await createExecutionPlan({ task, projectPath: projDir, enableAiReview: false });

    const malformedDepsCases: Array<{ label: string; dependsOn: unknown }> = [
      { label: 'plain object {}', dependsOn: {} },
      { label: 'number 123', dependsOn: 123 },
      { label: 'string "step_inspect"', dependsOn: 'step_inspect' },
      { label: 'null', dependsOn: null },
      { label: 'whitespace-padded [" step_inspect"]', dependsOn: [' step_inspect'] },
    ];

    for (let i = 0; i < malformedDepsCases.length; i++) {
      const tc = malformedDepsCases[i];
      const badStep: PlanStep = {
        ...makeOptionalInspectStep({
          stepId: 'step_opt_bad_deps',
          dependsOn: [],
          condition: { type: 'step_succeeded', stepId: 'step_inspect' },
        }),
        dependsOn: tc.dependsOn as unknown as readonly string[],
      };

      // Also include a chained step whose ancestor has the malformed dependsOn to exercise inner loop in isStepAncestor
      const downstreamStep: PlanStep = makeOptionalInspectStep({
        stepId: 'step_opt_downstream',
        dependsOn: ['step_opt_bad_deps'],
        condition: { type: 'step_succeeded', stepId: 'step_inspect' },
      });

      const badPlan = appendOptionalStepsToPlan(basePlan, [badStep, downstreamStep]);

      // 1) PlanValidator must NOT throw TypeError, must reject with INVALID_PLAN and empty topologicalOrder
      const val = validateExecutionPlan(badPlan, { envelope });
      assert.equal(val.valid, false, `${tc.label}: PlanValidator must reject`);
      assert.ok(
        val.issues.some((iss) => iss.code === 'INVALID_PLAN'),
        `${tc.label}: expected INVALID_PLAN issue (got: ${val.issues.map((x) => x.code).join(',')})`,
      );
      assert.deepEqual(val.topologicalOrder, [], `${tc.label}: topologicalOrder must be empty`);

      // 2) Executor must NOT throw unhandled error, must REJECT before any tool runs (0 tool calls)
      const spy = new SpyRegistry();
      const res = await executeValidatedPlan({
        plan: badPlan,
        envelope,
        store: new WorkflowStore(join(root, `st_malformed_${i}`)),
        registry: spy,
        allowedRoots: [root],
        snapshotProvider: async () => makeStm32Snapshot('malformed-deps-proj'),
      });
      assert.equal(res.state, 'REJECTED', `${tc.label}: Executor must reject`);
      assert.equal(res.completeness, 'SECURITY_HALTED', `${tc.label}: completeness must be SECURITY_HALTED`);
      assert.deepEqual(res.topologicalOrder, [], `${tc.label}: result.topologicalOrder must be empty`);
      assert.equal(spy.dispatched.length, 0, `${tc.label}: Executor tool dispatch count must be 0`);

      // 3) Direct collectAncestorStepIds defense-in-depth must not throw on non-array dependsOn
      const stepsMap = new Map<string, Readonly<PlanStep>>(badPlan.steps.map((s) => [s.stepId, s]));
      const ancestors = collectAncestorStepIds('step_opt_downstream', stepsMap);
      assert.equal(ancestors.has('step_opt_bad_deps'), true);
      assert.equal(ancestors.has('step_inspect'), false);
    }

    // Tampered baseline step with non-array dependsOn must also fail cleanly without throwing TypeError
    const tamperedBaselinePlan: ExecutionPlan = {
      ...basePlan,
      steps: basePlan.steps.map((s) =>
        s.stepId === 'step_inspect'
          ? { ...s, dependsOn: {} as unknown as readonly string[] }
          : s,
      ),
    };
    const tamperedVal = validateExecutionPlan(tamperedBaselinePlan, { envelope });
    assert.equal(tamperedVal.valid, false);
    assert.ok(tamperedVal.issues.some((iss) => iss.code === 'INVALID_PLAN'));
    assert.deepEqual(tamperedVal.topologicalOrder, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
