// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  DEFAULT_DIAGNOSTIC_RESERVE_BYTES,
  DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES,
  DEFAULT_MAX_CONTEXT_BYTES,
  HARD_MAX_CONTEXT_BYTES,
  MAX_CONTEXT_STRING_BYTES,
  MAX_CONTEXT_TRAVERSAL_DEPTH,
  MAX_CONTEXT_TRAVERSAL_NODES,
  MAX_EMERGENCY_DIAGNOSTIC_RECORDS,
  MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES,
  MIN_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES,
  TrustedExecutionContext,
  __testOnly_createFaultInjectedContext,
  computeDiagnosticReserveBytes,
  computeEmergencyDiagnosticReserveBytes,
  createInternalExecutionContext,
  isAllowedContextRefPath,
  isTrustedExecutionContext,
  listAllowedContextRefPaths,
  measureJsonStringUtf8Bytes,
  sanitizeAndMeasureJsonValue,
  validateArgsTemplateSafety,
  validateContextByteBudget,
  validatePlanArgsTemplatesPreflight,
  type CoverageGap,
} from '../src/agent/context.ts';
import * as executorExports from '../src/agent/executor.ts';
import { executeValidatedPlan, runPlannedAgent } from '../src/agent/executor.ts';
import {
  buildTrustedPlanEnvelope,
  createExecutionPlan,
  type ExecutionPlan,
  type PlanStep,
} from '../src/agent/planner.ts';
import { runBoundedAgent } from '../src/agent/runtime.ts';
import type {
  CommitCandidateFindingsParams,
  CommitValidatedFindingsParams,
  UnverifiedCandidateFinding,
} from '../src/agent/semanticTypes.ts';
import { UnifiedToolRegistry } from '../src/agent/toolRegistry.ts';
import { defaultToolErrorMapper } from '../src/agent/policy.ts';
import type { ToolDescriptor } from '../src/agent/types.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { MAX_FINDINGS_PER_RESPONSE, type VerifiedAuditFinding } from '../src/evidence/schema.ts';
import { validateSemanticCandidates } from '../src/evidence/validator.ts';
import type { TypedLlmProvider } from '../src/llm/provider.ts';
import { WorkflowStore, type ScanRecord } from '../src/security/approval.ts';

function makeProjectFixture(root: string, relDir: string): string {
  const dir = join(root, relDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.eprj3'), JSON.stringify({ name: basename(dir), relDir }), 'utf-8');
  return dir;
}

function makeSnapshot(projectName: string, extraComponents = 0): ProjectSnapshot {
  const components: ProjectSnapshot['components'] = [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
      ],
    },
  ];
  for (let i = 0; i < extraComponents; i++) {
    components.push({
      uniqueId: `u_extra_${i}`,
      designator: `U${10 + i}`,
      partNumber: 'STM32F103C8T6',
      displayName: `Extra_${i}_${'电'.repeat(20)}`,
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
      ],
    });
  }
  return {
    projectName,
    capturedAt: '2026-12-06T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: [
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' }] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}

function makeStep(overrides: Partial<PlanStep> & { stepId: string }): PlanStep {
  return {
    title: overrides.stepId,
    goal: overrides.stepId,
    kind: 'tool',
    toolName: 'inspect_project',
    allowedTools: ['inspect_project'],
    dependsOn: ['step_scan'],
    condition: { type: 'has_scan_id' },
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: false,
    origin: 'llm_optional',
    ...overrides,
  };
}

function assertBudgetInvariants(ctx: TrustedExecutionContext, label = ''): void {
  const summary = ctx.getBudgetSummary();
  const sumSlots = Object.values(summary.slotBytes).reduce((a, b) => a + b, 0);
  assert.equal(
    sumSlots,
    summary.estimatedBytes,
    `${label}: sum(slotBytes)=${sumSlots} must strictly equal estimatedBytes=${summary.estimatedBytes}`,
  );
  assert.ok(
    summary.estimatedBytes <= summary.maxContextBytes,
    `${label}: estimatedBytes=${summary.estimatedBytes} must never exceed maxContextBytes=${summary.maxContextBytes}`,
  );
  assert.equal(
    summary.remainingBudgetBytes,
    summary.maxContextBytes - summary.estimatedBytes,
    `${label}: remainingBudgetBytes must equal maxContextBytes - estimatedBytes`,
  );
}

interface VerifiedUnitEnv {
  root: string;
  projA: string;
  store: WorkflowStore;
  scanA: ScanRecord;
  ctx: TrustedExecutionContext;
  stepsById: Map<string, PlanStep>;
  stepScan: PlanStep;
  stepInspect: PlanStep;
  cleanup: () => void;
}

async function createVerifiedUnitEnv(overrides?: {
  taskId?: string;
  planId?: string;
  relDir?: string;
  maxContextBytes?: number;
  measureStringOverride?: (str: string) => number;
  bindStore?: boolean;
}): Promise<VerifiedUnitEnv> {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-unit-'));
  const relDir = overrides?.relDir ?? 'proj-a';
  const projA = makeProjectFixture(root, relDir);
  const projectId = basename(projA);
  const store = new WorkflowStore(join(root, 'state'));
  const scanRes = await executeScan({
    projectPath: projA,
    store,
    allowedRoots: [root],
    snapshotProvider: async () => makeSnapshot(projectId),
  });
  const scanA = store.getScan(scanRes.scanId)!;
  assert.ok(scanA, 'Persisted ScanRecord must exist in WorkflowStore');

  const baseOptions = {
    taskId: overrides?.taskId ?? 'task_1',
    planId: overrides?.planId ?? 'plan_1',
    planDigest: 'digest_1',
    authorizedProjectId: projectId,
    authorizedProjectPath: scanA.projectPath,
    providerAvailable: false,
    trustedExplicitFixPlanRequested: false,
    startedAt: '2026-12-06T00:00:00.000Z',
    deadline: Date.now() + 60_000,
    maxContextBytes: overrides?.maxContextBytes,
    store: overrides?.bindStore === false ? undefined : store,
    allowedRoots: [root],
  };
  const ctx = overrides?.measureStringOverride
    ? __testOnly_createFaultInjectedContext(baseOptions, overrides.measureStringOverride)
    : createInternalExecutionContext(baseOptions);

  const stepScan = makeStep({
    stepId: 'step_scan',
    toolName: 'scan',
    allowedTools: ['scan'],
    dependsOn: [],
    condition: { type: 'always' },
    retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
    idempotent: false,
    locked: true,
    origin: 'deterministic_baseline',
  });
  const stepInspect = makeStep({
    stepId: 'step_inspect',
    toolName: 'inspect_project',
    allowedTools: ['inspect_project'],
    dependsOn: ['step_scan'],
    argsTemplate: { scanId: '$context.scanId' },
    locked: true,
    origin: 'deterministic_baseline',
  });

  const stepsById = new Map<string, PlanStep>([
    ['step_scan', stepScan],
    ['step_inspect', stepInspect],
  ]);

  if (!overrides?.measureStringOverride) {
    const i1 = ctx.initStepRecord({
      stepId: 'step_scan',
      kind: 'tool',
      toolName: 'scan',
      status: 'PENDING',
      retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
      attempt: 0,
    });
    assert.equal(i1.ok, true);
    const i2 = ctx.initStepRecord({
      stepId: 'step_inspect',
      kind: 'tool',
      toolName: 'inspect_project',
      status: 'PENDING',
      retrySafety: 'SAFE',
      attempt: 0,
    });
    assert.equal(i2.ok, true);
  }

  return {
    root,
    projA: scanA.projectPath,
    store,
    scanA,
    ctx,
    stepsById,
    stepScan,
    stepInspect,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function commitValidScan(env: VerifiedUnitEnv): void {
  const res = env.ctx.commitScanResult({
    stepId: 'step_scan',
    projectId: basename(env.projA),
    projectPath: env.projA,
    store: env.store,
    allowedRoots: [env.root],
    scanId: env.scanA.scanId,
    sourceHash: env.scanA.sourceHash,
    deterministicFindings: [{ findingId: 'f1', ruleId: 'R1', severity: 'low' }],
    verifiedScanRecord: env.scanA,
  });
  assert.equal(res.ok, true);
  env.ctx.updateStepRecord('step_scan', (r) => {
    r.status = 'OK';
  });
}

// ============================================================================
// A. Context Resolver (C2-A1-01 .. C2-A1-18)
// ============================================================================

test('C2-A1-01 ~ C2-A1-04: resolves top-level, nested object, array, and multi-layer $context.scanId references cleanly', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    commitValidScan(env);
    const { ctx, stepsById, scanA, store, root } = env;

    assert.deepEqual(listAllowedContextRefPaths(), ['$context.scanId']);
    assert.equal(isAllowedContextRefPath('$context.scanId'), true);
    assert.equal(isAllowedContextRefPath('$context.authorizedProjectPath'), false);

    // C2-A1-01: top-level
    const s1 = makeStep({ stepId: 'opt_1', argsTemplate: { scanId: '$context.scanId' } });
    stepsById.set(s1.stepId, s1);
    const r1 = ctx.resolveStepArgs({ step: s1, stepsById, store, allowedRoots: [root] });
    assert.equal(r1.ok, true);
    if (r1.ok) assert.deepEqual(r1.args, { scanId: scanA.scanId });

    // C2-A1-02: nested object
    const s2 = makeStep({ stepId: 'opt_2', argsTemplate: { query: { targetScan: '$context.scanId', strict: true } } });
    stepsById.set(s2.stepId, s2);
    const r2 = ctx.resolveStepArgs({ step: s2, stepsById, store, allowedRoots: [root] });
    assert.equal(r2.ok, true);
    if (r2.ok) assert.deepEqual(r2.args, { query: { targetScan: scanA.scanId, strict: true } });

    // C2-A1-03: array
    const s3 = makeStep({ stepId: 'opt_3', argsTemplate: { refs: ['$context.scanId', 'static_ref'] } });
    stepsById.set(s3.stepId, s3);
    const r3 = ctx.resolveStepArgs({ step: s3, stepsById, store, allowedRoots: [root] });
    assert.equal(r3.ok, true);
    if (r3.ok) assert.deepEqual(r3.args, { refs: [scanA.scanId, 'static_ref'] });

    // C2-A1-04: multi-layer nested objects + arrays + primitives
    const s4 = makeStep({
      stepId: 'opt_4',
      argsTemplate: {
        scanId: '$context.scanId',
        options: {
          includeEvidence: true,
          limit: 10,
          note: null,
          references: [{ id: '$context.scanId', nestedArr: ['$context.scanId'] }],
        },
      },
    });
    stepsById.set(s4.stepId, s4);
    const r4 = ctx.resolveStepArgs({ step: s4, stepsById, store, allowedRoots: [root] });
    assert.equal(r4.ok, true);
    if (r4.ok) {
      assert.deepEqual(r4.args, {
        scanId: scanA.scanId,
        options: {
          includeEvidence: true,
          limit: 10,
          note: null,
          references: [{ id: scanA.scanId, nestedArr: [scanA.scanId] }],
        },
      });
    }
    assertBudgetInvariants(ctx, 'C2-A1-01..04');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-05 ~ C2-A1-09: rejects unknown paths, __proto__, constructor, prototype, and string interpolation with INVALID_CONTEXT_REF', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    commitValidScan(env);
    const { ctx, stepsById, store, root } = env;

    const forbiddenRefs = [
      // C2-A1-05: unknown / unwhitelisted paths
      '$context.unknown',
      '$context.fixPlanId',
      '$context.authorizedProjectPath',
      '$context.steps.step_scan',
      '$context.candidateFindings',
      // C2-A1-06: __proto__
      '$context.__proto__',
      // C2-A1-07: constructor
      '$context.constructor',
      // C2-A1-08: prototype
      '$context.prototype',
      // C2-A1-09: string interpolation & expressions
      'scan-$context.scanId',
      ' $context.scanId ',
      'prefix-$context.scanId-suffix',
      '$context.scanId + ".json"',
    ];

    for (const [idx, badRef] of forbiddenRefs.entries()) {
      const step = makeStep({
        stepId: `opt_bad_ref_${idx}`,
        argsTemplate: { nested: { arr: [badRef] } },
      });
      stepsById.set(step.stepId, step);

      const pre = validateArgsTemplateSafety(step.argsTemplate);
      assert.equal(pre.ok, false, `validateArgsTemplateSafety must reject ${badRef}`);
      if (!pre.ok) assert.equal(pre.code, 'INVALID_CONTEXT_REF');

      const res = ctx.resolveStepArgs({ step, stepsById, store, allowedRoots: [root] });
      assert.equal(res.ok, false, `resolveStepArgs must reject ${badRef}`);
      if (!res.ok) assert.equal(res.code, 'INVALID_CONTEXT_REF');
    }

    // Also reject dangerous own property names (__proto__, constructor, prototype) inside argsTemplate
    for (const dangerousKey of ['__proto__', 'constructor', 'prototype']) {
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, dangerousKey, {
        value: 'evil',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      const step = makeStep({ stepId: `opt_key_${dangerousKey}`, argsTemplate: obj });
      stepsById.set(step.stepId, step);
      const res = ctx.resolveStepArgs({ step, stepsById, store, allowedRoots: [root] });
      assert.equal(res.ok, false, `Must reject dangerous property key ${dangerousKey}`);
      if (!res.ok) assert.equal(res.code, 'INVALID_CONTEXT_REF');
    }
    assertBudgetInvariants(ctx, 'C2-A1-05..09');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-10 ~ C2-A1-13: enforces DAG ancestor visibility, strict OK status, verified scanId, and cross-project isolation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-vis-'));
  try {
    const projA = makeProjectFixture(root, 'proj-a');
    const projB = makeProjectFixture(root, 'proj-b');
    const store = new WorkflowStore(join(root, 'state'));
    const scanA = await executeScan({
      projectPath: projA,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-a'),
    });
    const scanB = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-b'),
    });
    const scanRecA = store.getScan(scanA.scanId)!;

    const makeCtxForProjA = () => {
      const ctx = createInternalExecutionContext({
        taskId: 'task_vis',
        planId: 'plan_vis',
        planDigest: 'digest_vis',
        authorizedProjectId: 'proj-a',
        authorizedProjectPath: scanRecA.projectPath,
        providerAvailable: false,
        trustedExplicitFixPlanRequested: false,
        startedAt: '2026-12-06T00:00:00.000Z',
        deadline: Date.now() + 60_000,
        store,
        allowedRoots: [root],
      });
      const stepScan = makeStep({
        stepId: 'step_scan',
        toolName: 'scan',
        allowedTools: ['scan'],
        dependsOn: [],
        condition: { type: 'always' },
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        idempotent: false,
        locked: true,
        origin: 'deterministic_baseline',
      });
      const stepInspect = makeStep({
        stepId: 'step_inspect',
        toolName: 'inspect_project',
        allowedTools: ['inspect_project'],
        dependsOn: ['step_scan'],
        argsTemplate: { scanId: '$context.scanId' },
        locked: true,
        origin: 'deterministic_baseline',
      });
      const stepsById = new Map<string, PlanStep>([
        ['step_scan', stepScan],
        ['step_inspect', stepInspect],
      ]);
      ctx.initStepRecord({
        stepId: 'step_scan',
        kind: 'tool',
        toolName: 'scan',
        status: 'PENDING',
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        attempt: 0,
      });
      ctx.initStepRecord({
        stepId: 'step_inspect',
        kind: 'tool',
        toolName: 'inspect_project',
        status: 'PENDING',
        retrySafety: 'SAFE',
        attempt: 0,
      });
      return { ctx, stepsById, stepScan, stepInspect };
    };

    // C2-A1-10: non-ancestor step cannot read $context.scanId (even when step_scan is OK)
    const { ctx, stepsById } = makeCtxForProjA();
    assert.equal(
      ctx.commitScanResult({
        stepId: 'step_scan',
        projectId: 'proj-a',
        projectPath: projA,
        store,
        allowedRoots: [root],
        scanId: scanA.scanId,
        deterministicFindings: [],
        verifiedScanRecord: scanRecA,
      }).ok,
      true,
    );
    ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });

    const nonAncestor = makeStep({
      stepId: 'opt_unrelated',
      dependsOn: [],
      argsTemplate: { scanId: '$context.scanId' },
    });
    stepsById.set(nonAncestor.stepId, nonAncestor);
    const rNonAnc = ctx.resolveStepArgs({ step: nonAncestor, stepsById, store, allowedRoots: [root] });
    assert.equal(rNonAnc.ok, false);
    if (!rNonAnc.ok) assert.equal(rNonAnc.code, 'INVALID_CONTEXT_REF');

    // Self-reference on step_scan is also rejected
    const scanWithSelfRef = makeStep({
      stepId: 'step_scan',
      toolName: 'scan',
      allowedTools: ['scan'],
      dependsOn: [],
      argsTemplate: { projectPath: projA, extra: '$context.scanId' },
    });
    const rSelf = ctx.resolveStepArgs({ step: scanWithSelfRef, stepsById, store, allowedRoots: [root] });
    assert.equal(rSelf.ok, false);
    if (!rSelf.ok) assert.equal(rSelf.code, 'INVALID_CONTEXT_REF');

    // C2-A1-11: non-OK ancestor step_scan (ERROR / DEGRADED / SKIPPED / PENDING / HALTED / REJECTED) rejected
    for (const badStatus of ['PENDING', 'ERROR', 'DEGRADED', 'SKIPPED', 'HALTED', 'REJECTED'] as const) {
      const setup = makeCtxForProjA();
      assert.equal(
        setup.ctx.commitScanResult({
          stepId: 'step_scan',
          projectId: 'proj-a',
          projectPath: projA,
          store,
          allowedRoots: [root],
          scanId: scanA.scanId,
          deterministicFindings: [],
          verifiedScanRecord: scanRecA,
        }).ok,
        true,
      );
      setup.ctx.updateStepRecord('step_scan', (r) => {
        r.status = badStatus;
      });
      const rBadStatus = setup.ctx.resolveStepArgs({
        step: setup.stepInspect,
        stepsById: setup.stepsById,
        store,
        allowedRoots: [root],
      });
      assert.equal(rBadStatus.ok, false, `Must reject $context.scanId when step_scan is ${badStatus}`);
      if (!rBadStatus.ok) assert.equal(rBadStatus.code, 'INVALID_CONTEXT_REF');
    }

    // C2-A1-12: unverified scanId (step_scan marked OK without verified scan commit) rejected
    const unverified = makeCtxForProjA();
    unverified.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });
    const rUnver = unverified.ctx.resolveStepArgs({
      step: unverified.stepInspect,
      stepsById: unverified.stepsById,
      store,
      allowedRoots: [root],
    });
    assert.equal(rUnver.ok, false);
    if (!rUnver.ok) assert.equal(rUnver.code, 'INVALID_CONTEXT_REF');

    // C2-A1-13: cross-project scanId rejected immediately at commitScanResult AND cannot resolve downstream
    const cross = makeCtxForProjA();
    const crossCommit = cross.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: projA,
      store,
      allowedRoots: [root],
      scanId: scanB.scanId,
      deterministicFindings: [],
    });
    assert.equal(crossCommit.ok, false);
    if (!crossCommit.ok) assert.equal(crossCommit.code, 'CROSS_PROJECT_DENIED');
    assert.equal(cross.ctx.scanVerified, false);

    cross.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });
    const rCross = cross.ctx.resolveStepArgs({
      step: cross.stepInspect,
      stepsById: cross.stepsById,
      store,
      allowedRoots: [root],
    });
    assert.equal(rCross.ok, false);
    if (!rCross.ok) assert.equal(rCross.code, 'INVALID_CONTEXT_REF');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-14 ~ C2-A1-18: preserves frozen argsTemplate immutability, returns independent copies, and rejects cycles, excessive depth/nodes, and accessor getters without invoking them', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    commitValidScan(env);
    const { ctx, stepsById, scanA, store, root } = env;

    // C2-A1-14: frozen argsTemplate untouched & independent copies returned
    const frozenNested = Object.freeze({ ref: '$context.scanId' });
    const frozenTemplate = Object.freeze({ scanId: '$context.scanId', nested: frozenNested });
    const stepOk = makeStep({ stepId: 'opt_imm', argsTemplate: frozenTemplate });
    stepsById.set(stepOk.stepId, stepOk);
    const resA = ctx.resolveStepArgs({ step: stepOk, stepsById, store, allowedRoots: [root] });
    const resB = ctx.resolveStepArgs({ step: stepOk, stepsById, store, allowedRoots: [root] });
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    if (resA.ok && resB.ok) {
      assert.notStrictEqual(resA.args, resB.args);
      assert.notStrictEqual(resA.args.nested, resB.args.nested);
      (resA.args.nested as Record<string, unknown>).ref = 'mutated';
      assert.equal((resB.args.nested as Record<string, unknown>).ref, scanA.scanId);
      assert.equal(frozenNested.ref, '$context.scanId');
    }

    // C2-A1-15: circular reference rejected
    const cyclic: Record<string, unknown> = { scanId: '$context.scanId' };
    cyclic.self = cyclic;
    const stepCycle = makeStep({ stepId: 'opt_cycle', argsTemplate: cyclic });
    stepsById.set(stepCycle.stepId, stepCycle);
    const rCycle = ctx.resolveStepArgs({ step: stepCycle, stepsById, store, allowedRoots: [root] });
    assert.equal(rCycle.ok, false);
    if (!rCycle.ok) assert.equal(rCycle.code, 'INVALID_CONTEXT_REF');

    // C2-A1-16: excessive depth (> MAX_CONTEXT_TRAVERSAL_DEPTH = 32) rejected
    let deep: Record<string, unknown> = { leaf: '$context.scanId' };
    for (let i = 0; i < MAX_CONTEXT_TRAVERSAL_DEPTH + 2; i++) {
      deep = { child: deep };
    }
    const stepDeep = makeStep({ stepId: 'opt_deep', argsTemplate: deep });
    stepsById.set(stepDeep.stepId, stepDeep);
    const rDeep = ctx.resolveStepArgs({ step: stepDeep, stepsById, store, allowedRoots: [root] });
    assert.equal(rDeep.ok, false);
    if (!rDeep.ok) assert.equal(rDeep.code, 'INVALID_CONTEXT_REF');

    // C2-A1-17: excessive node count (> MAX_CONTEXT_TRAVERSAL_NODES = 10,000) rejected
    const hugeArr = new Array<number>(MAX_CONTEXT_TRAVERSAL_NODES + 5).fill(1);
    const stepHuge = makeStep({ stepId: 'opt_nodes', argsTemplate: { items: hugeArr } });
    stepsById.set(stepHuge.stepId, stepHuge);
    const rHuge = ctx.resolveStepArgs({ step: stepHuge, stepsById, store, allowedRoots: [root] });
    assert.equal(rHuge.ok, false);
    if (!rHuge.ok) assert.equal(rHuge.code, 'INVALID_CONTEXT_REF');

    // C2-A1-18: accessor getter rejected WITHOUT invoking getter
    let getterInvoked = 0;
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, 'scanId', {
      enumerable: true,
      configurable: true,
      get() {
        getterInvoked++;
        return '$context.scanId';
      },
    });
    const stepGetter = makeStep({ stepId: 'opt_getter', argsTemplate: withGetter });
    stepsById.set(stepGetter.stepId, stepGetter);
    const rGetter = ctx.resolveStepArgs({ step: stepGetter, stepsById, store, allowedRoots: [root] });
    assert.equal(rGetter.ok, false);
    if (!rGetter.ok) assert.equal(rGetter.code, 'INVALID_CONTEXT_REF');
    assert.equal(getterInvoked, 0, 'Accessor getter must NEVER be invoked during inspection');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// B. Context Byte Budget (C2-A1-19 .. C2-A1-32)
// ============================================================================

test('C2-A1-19 ~ C2-A1-23: validates default 512 KiB budget, valid custom budgets, and rejects negative, non-integer, NaN, Infinity, and > 2 MiB budgets', async () => {
  // C2-A1-19: default 512 KiB
  assert.equal(DEFAULT_MAX_CONTEXT_BYTES, 512 * 1024);
  assert.equal(HARD_MAX_CONTEXT_BYTES, 2 * 1024 * 1024);
  const def = validateContextByteBudget(undefined);
  assert.equal(def.ok, true);
  if (def.ok) assert.equal(def.maxContextBytes, 512 * 1024);

  // C2-A1-20: valid custom budgets
  for (const good of [1, 4096, 512 * 1024, HARD_MAX_CONTEXT_BYTES]) {
    const r = validateContextByteBudget(good);
    assert.equal(r.ok, true, `Budget ${good} must be accepted`);
    if (r.ok) assert.equal(r.maxContextBytes, good);
  }

  // C2-A1-21: negative and zero rejected
  for (const bad of [-1024, -1, 0]) {
    const r = validateContextByteBudget(bad);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'INVALID_CONTEXT_BUDGET');
  }

  // C2-A1-22: non-integer, NaN, Infinity rejected
  for (const bad of [1024.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const r = validateContextByteBudget(bad);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'INVALID_CONTEXT_BUDGET');
  }

  // C2-A1-23: > 2 MiB rejected
  const over = validateContextByteBudget(HARD_MAX_CONTEXT_BYTES + 1);
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.code, 'INVALID_CONTEXT_BUDGET');

  // Executor rejects invalid budget BEFORE executing any tool
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-badbudget-'));
  try {
    const proj = makeProjectFixture(root, 'proj-bgt');
    const store = new WorkflowStore(join(root, 'state'));
    let snapshotCalls = 0;
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      allowedRoots: [root],
      maxContextBytes: HARD_MAX_CONTEXT_BYTES + 1,
      snapshotProvider: async () => {
        snapshotCalls++;
        return makeSnapshot('proj-bgt');
      },
    });
    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.equal(res.errorCode, 'INVALID_CONTEXT_BUDGET');
    assert.equal(snapshotCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-24 ~ C2-A1-25: measures UTF-8 bytes accurately for Chinese, Emoji, quotes, backslashes, and control characters (never string.length)', () => {
  // C2-A1-24: Chinese characters (3 UTF-8 bytes each)
  const zh = '电源芯片去耦电容';
  const zhRes = measureJsonStringUtf8Bytes(zh);
  assert.equal(zhRes.ok, true);
  if (zhRes.ok) {
    assert.equal(zhRes.bytes, Buffer.byteLength(JSON.stringify(zh), 'utf8'));
    assert.equal(zhRes.bytes, zh.length * 3 + 2);
    assert.ok(zhRes.bytes > zh.length + 2);
  }

  // C2-A1-25: Emoji (4 UTF-8 bytes), quotes, backslashes, control chars
  const tricky = '⚡😀🚀"\\/\n\t\r\u0001\u001f';
  const trickyRes = measureJsonStringUtf8Bytes(tricky);
  assert.equal(trickyRes.ok, true);
  if (trickyRes.ok) {
    assert.equal(trickyRes.bytes, Buffer.byteLength(JSON.stringify(tricky), 'utf8'));
  }

  // Structured object UTF-8 byte count matches Buffer.byteLength(JSON.stringify(obj), 'utf8') exactly
  const sampleObj = {
    title: '电路检查 😀',
    escaped: 'a"b\\c\n\u0007',
    nums: [0, -0, 42, 3.14, true, false, null],
  };
  const san = sanitizeAndMeasureJsonValue(sampleObj);
  assert.equal(san.ok, true);
  if (san.ok) {
    assert.equal(san.utf8Bytes, Buffer.byteLength(JSON.stringify(sampleObj), 'utf8'));
  }
});

test('C2-A1-26 ~ C2-A1-29: tracks multi-slot bytes accurately, deducts old bytes on replacement, rejects over-budget writes atomically, and records structured CoverageGap', async () => {
  const env = await createVerifiedUnitEnv({ maxContextBytes: 2048 });
  try {
    const { ctx, projA, store, root, scanA } = env;

    // C2-A1-26: multi-slot accumulation without double counting
    const scanRes = ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: projA,
      store,
      allowedRoots: [root],
      scanId: scanA.scanId,
      sourceHash: scanA.sourceHash,
      deterministicFindings: [{ id: 'f1', title: '电路风险' }],
      verifiedScanRecord: scanA,
    });
    assert.equal(scanRes.ok, true);
    const afterScanBytes = ctx.estimatedBytes;
    assert.ok(afterScanBytes > 0);
    assertBudgetInvariants(ctx, 'afterScan');

    const inspectSmall = ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: projA,
      allowedRoots: [root],
      rawOutput: { scanId: scanA.scanId, projectId: 'proj-a', components: [{ designator: 'U1' }] },
      inspectCoverage: { truncated: false, totalComponentCount: 1, returnedComponentCount: 1 },
    });
    assert.equal(inspectSmall.ok, true);
    const afterInspect1 = ctx.estimatedBytes;
    assert.ok(afterInspect1 > afterScanBytes);
    assertBudgetInvariants(ctx, 'afterInspect1');

    // Prompt budget reservation helper (C2-B readiness)
    const reserve1 = ctx.reservePromptBudget(128);
    assert.equal(reserve1.ok, true);
    const afterReserve1 = ctx.estimatedBytes;
    assert.equal(afterReserve1, afterInspect1 + 128);

    // C2-A1-27: replacing a slot deducts previous bytes rather than double-counting
    const reserve2 = ctx.reservePromptBudget(64);
    assert.equal(reserve2.ok, true);
    assert.equal(ctx.estimatedBytes, afterInspect1 + 64);

    const inspectReplacement = ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: projA,
      allowedRoots: [root],
      rawOutput: { scanId: scanA.scanId, projectId: 'proj-a', components: [{ designator: 'U1' }] },
      inspectCoverage: { truncated: false, totalComponentCount: 1, returnedComponentCount: 1 },
    });
    assert.equal(inspectReplacement.ok, true);
    assert.equal(ctx.estimatedBytes, afterInspect1 + 64, 'Identical slot replacement must not increase estimatedBytes');
    assertBudgetInvariants(ctx, 'afterReplacement');

    // C2-A1-28 & C2-A1-29: over-budget write is atomically rejected, preserves prior data, and records budgeted CoverageGap
    const beforeOverflowSlots = { ...ctx.getBudgetSummary().slotBytes };
    const overRes = ctx.commitDatasheetResult({
      stepId: 'step_datasheet',
      projectId: 'proj-a',
      projectPath: projA,
      allowedRoots: [root],
      facts: [{ partNumber: 'STM32', summary: '电'.repeat(1000) }],
      warnings: [],
      coverage: {
        found: true,
        truncated: false,
        totalFactCount: 1,
        returnedFactCount: 1,
        totalWarningCount: 0,
        returnedWarningCount: 0,
        factsTruncated: false,
        warningsTruncated: false,
        sources: [],
      },
    });
    assert.equal(overRes.ok, false);
    if (!overRes.ok) {
      assert.equal(overRes.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(overRes.slot, 'datasheetFacts');
      assert.ok((overRes.requestedBytes ?? 0) > (overRes.remainingBudgetBytes ?? 0));
      assert.equal(overRes.emergencyDiagnosticRecorded, true);
    }

    // Prior committed scan & inspect data MUST remain intact; rejected datasheet MUST NOT be stored
    const snap = ctx.getSnapshot();
    assert.equal(snap.scanId, scanA.scanId);
    assert.ok(snap.inspectSummary);
    assert.equal(snap.datasheetFacts, undefined, 'Rejected over-budget datasheet must not be readable downstream');
    const afterOverflowSummary = ctx.getBudgetSummary();
    assert.equal(afterOverflowSummary.slotBytes.scanMeta, beforeOverflowSlots.scanMeta);
    assert.equal(afterOverflowSummary.slotBytes.deterministicFindings, beforeOverflowSlots.deterministicFindings);
    assert.equal(afterOverflowSummary.slotBytes.inspectSummary, beforeOverflowSlots.inspectSummary);
    assert.equal(afterOverflowSummary.slotBytes.inspectCoverage, beforeOverflowSlots.inspectCoverage);
    assert.equal(afterOverflowSummary.slotBytes.promptReserved, beforeOverflowSlots.promptReserved);
    assert.equal(afterOverflowSummary.slotBytes.datasheetFacts, undefined);
    assert.ok((afterOverflowSummary.slotBytes.budgetOverflowDiagnostics ?? 0) > 0);
    assertBudgetInvariants(ctx, 'afterOverflow');

    const overflowDiag = (snap.budgetOverflowDiagnostics ?? []).find((d) => d.code === 'CONTEXT_BUDGET_EXCEEDED');
    assert.ok(overflowDiag, 'Must record structured CONTEXT_BUDGET_EXCEEDED in dedicated budgetOverflowDiagnostics slot');
    assert.equal(overflowDiag?.slot, 'datasheetFacts');
    assert.equal(typeof overflowDiag?.requestedBytes, 'number');
    assert.equal(typeof overflowDiag?.remainingBudgetBytes, 'number');
    assert.equal(overflowDiag?.overflowCount, 1);
    assert.equal(snap.coverageGaps.length, 0, 'Must not double-store budget overflow into normal coverageGaps');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-30: over-budget write during Executor run degrades to PARTIAL_DEGRADED (never COMPLETE) and preserves prior scan findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-exec-bgt-'));
  try {
    const proj = makeProjectFixture(root, 'proj-tight');
    const store = new WorkflowStore(join(root, 'state'));

    // Measure baseline scan size first, then set maxContextBytes large enough for scan + stepResults
    // but too small for large inspect_project output (20 Chinese-padded components)
    const fullRun = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-tight', 20),
    });
    assert.equal(fullRun.state, 'SUCCEEDED');
    assert.ok(fullRun.contextBudget);
    const scanSlotBytes =
      (fullRun.contextBudget!.slotBytes.scanMeta ?? 0) +
      (fullRun.contextBudget!.slotBytes.deterministicFindings ?? 0) +
      (fullRun.contextBudget!.slotBytes.stepResults ?? 0);
    const tightBudget = scanSlotBytes + 512; // Fits scan, rejects large inspect_project!

    const tightRun = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      allowedRoots: [root],
      maxContextBytes: tightBudget,
      snapshotProvider: async () => makeSnapshot('proj-tight', 20),
    });

    assert.equal(tightRun.stepResults.step_scan.status, 'OK');
    assert.equal(tightRun.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(tightRun.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.notEqual(tightRun.completeness, 'COMPLETE', 'Must NEVER forge COMPLETE on CONTEXT_BUDGET_EXCEEDED');
    assert.equal(tightRun.completeness, 'PARTIAL_DEGRADED');
    assert.equal(tightRun.state, 'DEGRADED');
    assert.ok(
      tightRun.report?.coverageGaps.some((g) => g.code === 'CONTEXT_BUDGET_EXCEEDED'),
      'Report must disclose CONTEXT_BUDGET_EXCEEDED CoverageGap',
    );
    assert.equal(tightRun.report?.inspectedComponentCount, undefined, 'Rejected inspect_project must not leak into report');
    assert.ok(tightRun.contextBudget!.estimatedBytes <= tightRun.contextBudget!.maxContextBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-31 ~ C2-A1-32: rejects gigantic strings safely and fails closed when byte measurement throws or returns invalid count', async () => {
  // C2-A1-31: gigantic string > MAX_CONTEXT_STRING_BYTES rejected immediately without JSON.stringify
  const giant = 'A'.repeat(MAX_CONTEXT_STRING_BYTES + 10);
  const strCheck = measureJsonStringUtf8Bytes(giant);
  assert.equal(strCheck.ok, false);
  const sanGiant = sanitizeAndMeasureJsonValue({ blob: giant });
  assert.equal(sanGiant.ok, false);
  if (!sanGiant.ok) assert.equal(sanGiant.code, 'INVALID_CONTEXT_DATA');

  // C2-A1-32: serialization/measurement failure -> fail-closed (never skips budget check)
  const throwingEnv = await createVerifiedUnitEnv({
    measureStringOverride: () => {
      throw new Error('SIMULATED_MEASURER_CRASH');
    },
  });
  const nanEnv = await createVerifiedUnitEnv({
    measureStringOverride: () => Number.NaN,
  });
  try {
    const rThrow = throwingEnv.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: throwingEnv.projA,
      store: throwingEnv.store,
      allowedRoots: [throwingEnv.root],
      scanId: throwingEnv.scanA.scanId,
      deterministicFindings: [],
      verifiedScanRecord: throwingEnv.scanA,
    });
    assert.equal(rThrow.ok, false);
    if (!rThrow.ok) assert.equal(rThrow.code, 'CONTEXT_SERIALIZATION_ERROR');
    assert.equal(throwingEnv.ctx.scanId, undefined);

    const rNan = nanEnv.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: nanEnv.projA,
      store: nanEnv.store,
      allowedRoots: [nanEnv.root],
      scanId: nanEnv.scanA.scanId,
      deterministicFindings: [],
      verifiedScanRecord: nanEnv.scanA,
    });
    assert.equal(rNan.ok, false);
    if (!rNan.ok) assert.equal(rNan.code, 'CONTEXT_SERIALIZATION_ERROR');
    assert.equal(nanEnv.ctx.scanId, undefined);
  } finally {
    throwingEnv.cleanup();
    nanEnv.cleanup();
  }
});

// ============================================================================
// C. Context Isolation & Runtime Immutability (C2-A1-33 .. C2-A1-42)
// ============================================================================

test('C2-A1-33 ~ C2-A1-38: enforces task isolation, project isolation, private internal state, snapshot immutability, non-JSON rejection, and zero shared mutability', async () => {
  const envA = await createVerifiedUnitEnv({ taskId: 'task_A', planId: 'plan_A', relDir: 'proj-a' });
  const envB = await createVerifiedUnitEnv({ taskId: 'task_B', planId: 'plan_B', relDir: 'proj-b' });
  try {
    const taskA = envA.ctx;
    const taskB = envB.ctx;
    assert.equal(isTrustedExecutionContext(taskA), true);
    assert.equal(isTrustedExecutionContext({ taskId: 'forged' }), false);

    const sharedInputFindings = [{ findingId: 'f1', meta: { nested: 'original' } }];
    assert.equal(
      taskA.commitScanResult({
        stepId: 'step_scan',
        projectId: 'proj-a',
        projectPath: envA.projA,
        store: envA.store,
        allowedRoots: [envA.root],
        scanId: envA.scanA.scanId,
        deterministicFindings: sharedInputFindings,
        verifiedScanRecord: envA.scanA,
      }).ok,
      true,
    );
    assert.equal(
      taskB.commitScanResult({
        stepId: 'step_scan',
        projectId: 'proj-b',
        projectPath: envB.projA,
        store: envB.store,
        allowedRoots: [envB.root],
        scanId: envB.scanA.scanId,
        deterministicFindings: sharedInputFindings,
        verifiedScanRecord: envB.scanA,
      }).ok,
      true,
    );

    // Mutating original caller array/object MUST NOT affect Task A or Task B
    sharedInputFindings[0].meta.nested = 'MUTATED_EXTERNALLY';
    sharedInputFindings.push({ findingId: 'f_injected', meta: { nested: 'evil' } });

    const snapA = taskA.getSnapshot();
    const snapB = taskB.getSnapshot();
    assert.equal(snapA.scanId, envA.scanA.scanId);
    assert.equal(snapB.scanId, envB.scanA.scanId);
    assert.equal(snapA.deterministicFindings.length, 1);
    assert.equal(snapB.deterministicFindings.length, 1);
    assert.equal((snapA.deterministicFindings[0].meta as { nested: string }).nested, 'original');
    assert.notStrictEqual(snapA.deterministicFindings[0], snapB.deterministicFindings[0]);

    // C2-A1-34: Project A rejects Project B writes
    const crossWrite = taskA.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-b',
      projectPath: envB.projA,
      allowedRoots: [envA.root, envB.root],
      rawOutput: { scanId: envB.scanA.scanId, projectId: 'proj-b' },
      inspectCoverage: { truncated: false },
    });
    assert.equal(crossWrite.ok, false);
    if (!crossWrite.ok) assert.equal(crossWrite.code, 'CROSS_PROJECT_DENIED');

    // C2-A1-35 & C2-A1-36: External code cannot access private fields or pollute internal context via snapshot
    assert.deepEqual(Object.keys(taskA), []);
    assert.throws(() => {
      (snapA.deterministicFindings as unknown[]).push({ forged: true });
    });
    assert.throws(() => {
      (snapA.deterministicFindings[0].meta as Record<string, unknown>).nested = 'polluted';
    });
    // Snapshot's stepResults is genuinely read-only (throws TypeError on delete/set/clear)
    assert.throws(() => {
      (snapA.stepResults as unknown as Map<string, unknown>).delete('step_scan');
    }, TypeError);
    assert.ok(taskA.getStepRecord('step_scan'), 'Snapshot mutation attempt must not mutate internal Context');

    // C2-A1-37: Tool outputs with non-JSON types rejected; inspect_project strips non-whitelisted raw file fields
    const badValues: unknown[] = [
      () => 'fn',
      Symbol('s'),
      BigInt(1),
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(),
      new Map([['a', 1]]),
      new Set([1]),
      new (class CustomObj {
        x = 1;
      })(),
    ];
    for (const bv of badValues) {
      const r = sanitizeAndMeasureJsonValue({ bad: bv });
      assert.equal(r.ok, false, `Must reject non-JSON value ${typeof bv}`);
    }

    const rawInspectWithExtraBlob = {
      scanId: envA.scanA.scanId,
      projectId: 'proj-a',
      components: [{ designator: 'U1' }],
      rawEprj3FileContents: 'SHOULD_NOT_ENTER_CONTEXT_RAW_BLOB',
    };
    assert.equal(
      taskA.commitInspectResult({
        stepId: 'step_inspect',
        projectId: 'proj-a',
        projectPath: envA.projA,
        allowedRoots: [envA.root],
        rawOutput: rawInspectWithExtraBlob,
        inspectCoverage: { truncated: false },
      }).ok,
      true,
    );
    assert.equal(
      'rawEprj3FileContents' in (taskA.getSnapshot().inspectSummary ?? {}),
      false,
      'Raw project file fields must not be stored in bounded inspectSummary',
    );
  } finally {
    envA.cleanup();
    envB.cleanup();
  }
});

test('C2-A1-39 ~ C2-A1-42: failed/future step outputs are invisible; candidateFindings cannot enter deterministicFindings or validatedFindings', async () => {
  const env = await createVerifiedUnitEnv();
  const env2 = await createVerifiedUnitEnv();
  try {
    const { ctx, stepsById, store, root } = env;

    // C2-A1-39: failed step output invisible
    ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'ERROR';
    });
    const rFailed = ctx.resolveStepArgs({
      step: makeStep({ stepId: 'step_inspect', argsTemplate: { scanId: '$context.scanId' } }),
      stepsById,
      store,
      allowedRoots: [root],
    });
    assert.equal(rFailed.ok, false);
    if (!rFailed.ok) assert.equal(rFailed.code, 'INVALID_CONTEXT_REF');

    // C2-A1-40: future step outputs cannot be referenced
    const stepFuture = makeStep({ stepId: 'opt_future', dependsOn: ['step_inspect'], argsTemplate: {} });
    stepsById.set(stepFuture.stepId, stepFuture);
    const stepReadingFuture = makeStep({
      stepId: 'step_inspect',
      dependsOn: ['step_scan'],
      argsTemplate: { future: '$context.steps.opt_future' },
    });
    const rFuture = ctx.resolveStepArgs({ step: stepReadingFuture, stepsById, store, allowedRoots: [root] });
    assert.equal(rFuture.ok, false);
    if (!rFuture.ok) assert.equal(rFuture.code, 'INVALID_CONTEXT_REF');

    // C2-A1-41: candidateFindings cannot be written into deterministicFindings
    const ctx2 = env2.ctx;
    const candIntoDet1 = ctx2.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: env2.projA,
      store: env2.store,
      allowedRoots: [env2.root],
      scanId: env2.scanA.scanId,
      deterministicFindings: [{ findingId: 'ai_1', source: 'llm', title: 'Unverified AI guess' }],
      verifiedScanRecord: env2.scanA,
    });
    assert.equal(candIntoDet1.ok, false);
    if (!candIntoDet1.ok) assert.equal(candIntoDet1.code, 'FORBIDDEN_CONTEXT_WRITE');

    const candIntoDet2 = ctx2.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: env2.projA,
      store: env2.store,
      allowedRoots: [env2.root],
      scanId: env2.scanA.scanId,
      deterministicFindings: [{ findingId: 'ai_2', evidenceStatus: 'CANDIDATE_UNVERIFIED', title: 'Candidate' }],
      verifiedScanRecord: env2.scanA,
    });
    assert.equal(candIntoDet2.ok, false);
    if (!candIntoDet2.ok) assert.equal(candIntoDet2.code, 'FORBIDDEN_CONTEXT_WRITE');

    // C2-A1-42: candidateFindings & validatedFindings & identity slots are write-protected in C2-A1
    for (const forbiddenSlot of ['candidateFindings', 'validatedFindings', 'authorizedProjectId', 'authorizedProjectPath']) {
      const guard = ctx2.writeProtectedSlotGuard(forbiddenSlot);
      assert.equal(guard.ok, false);
      assert.equal(guard.code, 'FORBIDDEN_CONTEXT_WRITE');
    }
    const snap = ctx2.getSnapshot();
    assert.deepEqual(snap.candidateFindings, []);
    assert.equal('validatedFindings' in snap, false);
  } finally {
    env.cleanup();
    env2.cleanup();
  }
});

// ============================================================================
// D. Regression & Executor Security Boundaries (C2-A1-43 .. C2-A1-50)
// ============================================================================

test('C2-A1-43 ~ C2-A1-50: Executor rejects bad nested argsTemplate before Registry.dispatch(), preserves C1 DAG/state-machine/SECURITY_HALTED/runBoundedAgent compatibility, blocks plan_fix/apply/llm_analysis, and makes 0 Provider.chat() calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-reg-'));
  try {
    const proj = makeProjectFixture(root, 'proj-reg');
    const store = new WorkflowStore(join(root, 'state'));
    let providerChatCalls = 0;

    const mockProvider: TypedLlmProvider = {
      id: 'c2a1-mock-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        providerChatCalls++;
        return {
          text: 'Completed readonly explanation.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };

    // 1) Nested invalid $context.* in argsTemplate is rejected BEFORE Registry.dispatch() (0 tool calls)
    let spyDispatchCalls = 0;
    const spyRegistry = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Spy scan',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          spyDispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Spy inspect',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          spyDispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Spy datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          spyDispatchCalls++;
          return { output: {} };
        },
      },
    ] as ToolDescriptor[]);

    const task = '检查电路并测试递归参数拒绝';
    const env = buildTrustedPlanEnvelope({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const basePlan = await createExecutionPlan({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const report = basePlan.steps[basePlan.steps.length - 1];
    const badNestedPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        makeStep({
          stepId: 'opt_bad_nested_ref',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
          dependsOn: ['step_scan'],
          argsTemplate: { nested: { ref: 'scan-$context.scanId' } },
        }),
        { ...report, dependsOn: [...report.dependsOn, 'opt_bad_nested_ref'] },
      ],
    };

    const rejectedRes = await executeValidatedPlan({
      plan: badNestedPlan,
      envelope: env,
      store,
      registry: spyRegistry,
      provider: mockProvider,
      allowedRoots: [root],
    });
    assert.equal(rejectedRes.state, 'REJECTED');
    assert.equal(rejectedRes.completeness, 'SECURITY_HALTED');
    assert.equal(rejectedRes.errorCode, 'INVALID_CONTEXT_REF');
    assert.equal(spyDispatchCalls, 0, 'Invalid nested argsTemplate must reject BEFORE Registry.dispatch()');

    // 2) plan_fix still blocked (C2-A1-48)
    const fixBlocked = await runPlannedAgent({
      projectPath: proj,
      task: '请生成修复计划',
      explicitFixPlanRequested: true,
      store,
      provider: mockProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-reg'),
    });
    assert.equal(fixBlocked.state, 'REJECTED');
    assert.equal(fixBlocked.completeness, 'SECURITY_HALTED');
    assert.equal(fixBlocked.errorCode, 'FIX_PLAN_DISABLED_IN_PHASE_2CB');

    // 3) Forged / non-baseline llm_analysis still blocked (C2-A1-49 evolved for Phase 4)
    const forgedLlmPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'opt_llm_analysis',
          title: 'Forged llm_analysis',
          goal: 'Attempt non-baseline llm_analysis',
          kind: 'llm_analysis',
          allowedTools: [],
          dependsOn: ['step_scan'],
          condition: { type: 'has_scan_id' },
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        { ...report, dependsOn: [...report.dependsOn, 'opt_llm_analysis'] },
      ],
    };
    const llmBlocked = await executeValidatedPlan({
      plan: forgedLlmPlan,
      envelope: env,
      store,
      provider: mockProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-reg'),
    });
    assert.equal(llmBlocked.state, 'REJECTED');
    assert.equal(llmBlocked.completeness, 'SECURITY_HALTED');
    assert.equal(providerChatCalls, 0, 'Forged llm_analysis must be rejected before Provider.chat()');

    // 4) Normal deterministic planned execution succeeds with 0 Provider.chat() calls (C2-A1-45, C2-A1-50)
    const normalRun = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      provider: mockProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-reg'),
    });
    assert.equal(normalRun.state, 'SUCCEEDED');
    assert.equal(normalRun.completeness, 'COMPLETE');
    assert.ok(normalRun.contextBudget && normalRun.contextBudget.estimatedBytes > 0);
    assert.equal(providerChatCalls, 0, 'Planned Executor in C2-A1 must make 0 Provider.chat() calls');

    // 5) runBoundedAgent remains 100% compatible (C2-A1-44)
    const bounded = await runBoundedAgent({
      projectPath: proj,
      task: '解释扫描结果',
      provider: mockProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-reg'),
    });
    assert.equal(bounded.state, 'SUCCEEDED');
    assert.equal(bounded.terminationReason, 'COMPLETED_READONLY');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// E. Phase 2C-C2-A1-R1 Security & Budget Hardening (C2-A1-R1-01 .. C2-A1-R1-24)
// ============================================================================

test('C2-A1-R1-01 ~ C2-A1-R1-06: enforces cumulative byte cap mid-traversal, multi-step resolvedArgs budget, single-string cap, UTF-8 multi-byte exactness, ledger preservation, and fail-closed measurer errors', async () => {
  // C2-A1-R1-01: 3 x 200 KiB strings (> 512 KiB) abort mid-traversal BEFORE visiting/cloning trailing nodes
  let trailingVisited = 0;
  const payload3x200k: Record<string, unknown> = {
    a: 'A'.repeat(200 * 1024),
    b: 'B'.repeat(200 * 1024),
    c: 'C'.repeat(200 * 1024),
  };
  Object.defineProperty(payload3x200k, 'trailingAfterOverflow', {
    enumerable: true,
    configurable: true,
    get() {
      trailingVisited++;
      return 'should-never-even-be-inspected';
    },
  });
  const r1 = sanitizeAndMeasureJsonValue(payload3x200k, { maxTotalBytes: DEFAULT_MAX_CONTEXT_BYTES });
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.ok((r1.requestedBytes ?? 0) > DEFAULT_MAX_CONTEXT_BYTES);
  }
  assert.equal(trailingVisited, 0, 'Must abort mid-traversal before touching trailing nodes');
  const vt1 = validateArgsTemplateSafety(payload3x200k, { maxTotalBytes: DEFAULT_MAX_CONTEXT_BYTES });
  assert.equal(vt1.ok, false);
  if (!vt1.ok) assert.equal(vt1.code, 'CONTEXT_BUDGET_EXCEEDED');

  // C2-A1-R1-03: single string > 256 KiB continues to be rejected as INVALID_CONTEXT_DATA
  const r3 = sanitizeAndMeasureJsonValue({ big: 'X'.repeat(MAX_CONTEXT_STRING_BYTES + 1) });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.code, 'INVALID_CONTEXT_DATA');

  // C2-A1-R1-04: multi-byte Chinese (3B) + Emoji (4B) cumulative UTF-8 budget exactness
  const multiObj = {
    zh1: '电源保护电路设计'.repeat(5), // 40 chars * 3 = 120 UTF-8 bytes + 2 quotes
    em1: '⚡😀🚀🔋'.repeat(10), // 40 emoji (80 UTF-16 code units, 160 UTF-8 bytes) + 2 quotes
  };
  const exactBytes = Buffer.byteLength(JSON.stringify(multiObj), 'utf8');
  assert.ok(exactBytes > multiObj.zh1.length + multiObj.em1.length);
  const fitExact = sanitizeAndMeasureJsonValue(multiObj, { maxTotalBytes: exactBytes });
  assert.equal(fitExact.ok, true);
  if (fitExact.ok) assert.equal(fitExact.utf8Bytes, exactBytes);
  const overByOne = sanitizeAndMeasureJsonValue(multiObj, { maxTotalBytes: exactBytes - 1 });
  assert.equal(overByOne.ok, false);
  if (!overByOne.ok) assert.equal(overByOne.code, 'CONTEXT_BUDGET_EXCEEDED');

  // C2-A1-R1-02 & C2-A1-R1-05: cumulative resolvedArgs across steps exceeding 512 KiB rejects later step,
  // leaves prior resolvedArgs ledger untouched, AND blocks Registry.dispatch() in Executor
  const env = await createVerifiedUnitEnv({ maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES });
  try {
    commitValidScan(env);
    const chunk200k = 'P'.repeat(200 * 1024);
    const stepOpt1 = makeStep({
      stepId: 'opt_arg_1',
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', note: chunk200k },
    });
    const stepOpt2 = makeStep({
      stepId: 'opt_arg_2',
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', note: chunk200k },
    });
    const stepOpt3 = makeStep({
      stepId: 'opt_arg_3',
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', note: chunk200k },
    });
    env.stepsById.set(stepOpt1.stepId, stepOpt1);
    env.stepsById.set(stepOpt2.stepId, stepOpt2);
    env.stepsById.set(stepOpt3.stepId, stepOpt3);

    const res1 = env.ctx.resolveStepArgs({ step: stepOpt1, stepsById: env.stepsById, store: env.store, allowedRoots: [env.root] });
    assert.equal(res1.ok, true);
    const res2 = env.ctx.resolveStepArgs({ step: stepOpt2, stepsById: env.stepsById, store: env.store, allowedRoots: [env.root] });
    assert.equal(res2.ok, true);
    assertBudgetInvariants(env.ctx, 'after-opt2');

    const resolvedSlotBytesBefore = env.ctx.getBudgetSummary().slotBytes.resolvedArgs;
    assert.ok((resolvedSlotBytesBefore ?? 0) > 400 * 1024);

    // Third 200 KiB step overflows 512 KiB cumulative budget
    const res3 = env.ctx.resolveStepArgs({ step: stepOpt3, stepsById: env.stepsById, store: env.store, allowedRoots: [env.root] });
    assert.equal(res3.ok, false);
    if (!res3.ok) assert.equal(res3.code, 'CONTEXT_BUDGET_EXCEEDED');

    // C2-A1-R1-05: original resolvedArgs ledger MUST remain untouched
    assert.equal(
      env.ctx.getBudgetSummary().slotBytes.resolvedArgs,
      resolvedSlotBytesBefore,
      'Failed resolveStepArgs must preserve existing resolvedArgs ledger bytes',
    );
    assertBudgetInvariants(env.ctx, 'after-opt3-rejected');

    // Also verify end-to-end in Executor: when Plan argsTemplates fit preflight (2 x 200 KiB = 400 KiB <= 512 KiB),
    // but scan findings consume ~150 KiB during runtime, opt_big_2 overflows in resolveStepArgs and NEVER calls Registry.dispatch()
    const dispatchedSteps: string[] = [];
    const registry = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Scan',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchedSteps.push('scan');
          return {
            scanId: env.scanA.scanId,
            output: {
              scanId: env.scanA.scanId,
              projectId: basename(env.projA),
              projectPath: env.projA,
              sourceHash: env.scanA.sourceHash,
              findingCount: 1,
              findings: [{ id: 'f_pad', summary: 'F'.repeat(150 * 1024) }],
            },
          };
        },
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Inspect',
        inputSchema: {
          type: 'object',
          properties: { scanId: { type: 'string' }, note: { type: 'string' } },
          required: ['scanId'],
          additionalProperties: false,
        },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async (args) => {
          dispatchedSteps.push(`inspect:${typeof args.note === 'string' ? args.note.length : 0}`);
          return {
            output: {
              scanId: env.scanA.scanId,
              projectId: basename(env.projA),
              totalComponentCount: 1,
              returnedComponentCount: 1,
              totalNetCount: 1,
              returnedNetCount: 1,
              truncated: false,
            },
          };
        },
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchedSteps.push('datasheet');
          return {
            output: {
              found: true,
              facts: [],
              warnings: [],
              totalFactCount: 0,
              returnedFactCount: 0,
              totalWarningCount: 0,
              returnedWarningCount: 0,
              truncated: false,
            },
          };
        },
      },
    ] as ToolDescriptor[]);

    const task = '检查电路并验证累计参数预算';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: env.projA, enableAiReview: false, registry });
    const basePlan = await createExecutionPlan({ task, projectPath: env.projA, enableAiReview: false, registry });
    const reportStep = basePlan.steps[basePlan.steps.length - 1];
    const cumulativePlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        makeStep({
          stepId: 'opt_big_1',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
          dependsOn: ['step_scan'],
          argsTemplate: { scanId: '$context.scanId', note: 'A'.repeat(200 * 1024) },
        }),
        makeStep({
          stepId: 'opt_big_2_overflow',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
          dependsOn: ['step_scan'],
          argsTemplate: { scanId: '$context.scanId', note: 'B'.repeat(200 * 1024) },
        }),
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_big_1', 'opt_big_2_overflow'] },
      ],
    };

    const execRes = await executeValidatedPlan({
      plan: cumulativePlan,
      envelope,
      store: env.store,
      registry,
      allowedRoots: [env.root],
      maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES,
    });
    assert.equal(execRes.stepResults.opt_big_1.status, 'OK');
    assert.equal(execRes.stepResults.opt_big_2_overflow.status, 'HALTED');
    assert.equal(execRes.stepResults.opt_big_2_overflow.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(
      dispatchedSteps.filter((s) => s === `inspect:${200 * 1024}`).length,
      1,
      'Overflowing step opt_big_2_overflow must NEVER reach Registry.dispatch()',
    );
    assert.equal(execRes.completeness, 'PARTIAL_DEGRADED');
    assert.ok(execRes.contextBudget!.estimatedBytes <= execRes.contextBudget!.maxContextBytes);
  } finally {
    env.cleanup();
  }

  // C2-A1-R1-06: measurer exception in resolveStepArgs NEVER returns ok: true
  let failOnCall = false;
  const failEnv = await createVerifiedUnitEnv({
    measureStringOverride: (s) => {
      if (failOnCall) throw new Error('INJECTED_MEASURER_FAILURE');
      const r = measureJsonStringUtf8Bytes(s);
      if (!r.ok) throw new Error(r.message);
      return r.bytes;
    },
  });
  try {
    assert.equal(
      failEnv.ctx.initStepRecord({
        stepId: 'step_scan',
        kind: 'tool',
        toolName: 'scan',
        status: 'PENDING',
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        attempt: 0,
      }).ok,
      true,
    );
    assert.equal(
      failEnv.ctx.initStepRecord({
        stepId: 'step_inspect',
        kind: 'tool',
        toolName: 'inspect_project',
        status: 'PENDING',
        retrySafety: 'SAFE',
        attempt: 0,
      }).ok,
      true,
    );
    commitValidScan(failEnv);
    failOnCall = true;
    const rFail = failEnv.ctx.resolveStepArgs({
      step: failEnv.stepInspect,
      stepsById: failEnv.stepsById,
      store: failEnv.store,
      allowedRoots: [failEnv.root],
    });
    assert.equal(rFail.ok, false, 'resolveStepArgs must NEVER return ok: true when measurer throws');
    if (!rFail.ok) assert.equal(rFail.code, 'CONTEXT_SERIALIZATION_ERROR');
  } finally {
    failEnv.cleanup();
  }
});

test('C2-A1-R1-07 ~ C2-A1-R1-10: blocks >512KiB raw tool output bypass, rejects getter/cycle/non-JSON outputs without invoking getters, removes StepExecutionRecord.output, and preserves report synthesis compatibility', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-r1-taskb-'));
  try {
    const proj = makeProjectFixture(root, 'proj-taskb');
    const store = new WorkflowStore(join(root, 'state'));
    const preScan = await executeScan({
      projectPath: proj,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-taskb'),
    });
    const scanRec = store.getScan(preScan.scanId)!;

    const buildCustomRegistry = (inspectHandler: () => Promise<{ output: unknown }>) =>
      new UnifiedToolRegistry([
        {
          name: 'scan',
          agentName: 'scan',
          mcpName: 'ohmwatch_scan',
          description: 'Scan',
          inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
          permissions: ['read:project'],
          exposure: 'both',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: async () => ({
            scanId: scanRec.scanId,
            output: {
              scanId: scanRec.scanId,
              projectId: 'proj-taskb',
              projectPath: scanRec.projectPath,
              sourceHash: scanRec.sourceHash,
              findingCount: 0,
              findings: [],
            },
          }),
        },
        {
          name: 'inspect_project',
          agentName: 'inspect_project',
          description: 'Inspect',
          inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
          permissions: ['read:state'],
          exposure: 'agent',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: inspectHandler,
        },
        {
          name: 'query_datasheet',
          agentName: 'query_datasheet',
          description: 'Datasheet',
          inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
          permissions: ['read:state'],
          exposure: 'agent',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: async () => ({
            output: {
              found: true,
              facts: [],
              warnings: [],
              totalFactCount: 0,
              returnedFactCount: 0,
              totalWarningCount: 0,
              returnedWarningCount: 0,
              truncated: false,
            },
          }),
        },
      ] as ToolDescriptor[]);

    // C2-A1-R1-07: raw tool output > 512 KiB (even in unprojected raw fields!) cannot bypass budget into Context
    const hugeRegistry = buildCustomRegistry(async () => ({
      output: {
        scanId: scanRec.scanId,
        projectId: 'proj-taskb',
        totalComponentCount: 1,
        returnedComponentCount: 1,
        truncated: false,
        rawBlobA: 'A'.repeat(200 * 1024),
        rawBlobB: 'B'.repeat(200 * 1024),
        rawBlobC: 'C'.repeat(200 * 1024),
      },
    }));
    const hugeRes = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      registry: hugeRegistry,
      allowedRoots: [root],
    });
    assert.equal(hugeRes.stepResults.step_scan.status, 'OK');
    assert.equal(hugeRes.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(hugeRes.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(hugeRes.stepResults.step_inspect.output, undefined);
    assert.equal(hugeRes.completeness, 'PARTIAL_DEGRADED');
    assert.ok(hugeRes.contextBudget!.estimatedBytes <= hugeRes.contextBudget!.maxContextBytes);
    assert.ok(hugeRes.report?.coverageGaps.some((g) => g.code === 'CONTEXT_BUDGET_EXCEEDED'));

    // C2-A1-R1-08: tool output containing getter, circular reference, or non-JSON (Map/Date/Function) ->
    // getter NEVER invoked, step REJECTED, completeness SECURITY_HALTED
    let getterHits = 0;
    const getterOut: Record<string, unknown> = {
      scanId: scanRec.scanId,
      projectId: 'proj-taskb',
    };
    Object.defineProperty(getterOut, 'evilTrap', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return 'SHOULD_NEVER_EXECUTE';
      },
    });
    Object.defineProperty(getterOut, 'totalComponentCount', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return 99;
      },
    });
    const getterRes = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      registry: buildCustomRegistry(async () => ({ output: getterOut })),
      allowedRoots: [root],
    });
    assert.equal(getterHits, 0, 'Untrusted tool output getter MUST NEVER be invoked');
    assert.equal(getterRes.stepResults.step_inspect.status, 'REJECTED');
    assert.equal(getterRes.stepResults.step_inspect.errorCode, 'INVALID_CONTEXT_DATA');
    assert.equal(getterRes.completeness, 'SECURITY_HALTED');
    assert.equal(getterRes.stepResults.step_inspect.output, undefined);

    const cyclicOut: Record<string, unknown> = { scanId: scanRec.scanId, projectId: 'proj-taskb' };
    cyclicOut.self = cyclicOut;
    const cycleRes = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      registry: buildCustomRegistry(async () => ({ output: cyclicOut })),
      allowedRoots: [root],
    });
    assert.equal(cycleRes.stepResults.step_inspect.status, 'REJECTED');
    assert.equal(cycleRes.stepResults.step_inspect.errorCode, 'INVALID_CONTEXT_DATA');
    assert.equal(cycleRes.completeness, 'SECURITY_HALTED');

    const nonJsonRes = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      registry: buildCustomRegistry(async () => ({
        output: { scanId: scanRec.scanId, projectId: 'proj-taskb', badMap: new Map([['k', 'v']]), badDate: new Date() },
      })),
      allowedRoots: [root],
    });
    assert.equal(nonJsonRes.stepResults.step_inspect.status, 'REJECTED');
    assert.equal(nonJsonRes.stepResults.step_inspect.errorCode, 'INVALID_CONTEXT_DATA');
    assert.equal(nonJsonRes.completeness, 'SECURITY_HALTED');

    // C2-A1-R1-09 & C2-A1-R1-10: StepExecutionRecord.output is undefined on ALL steps,
    // initStepRecord / tryUpdateStepRecord forbid writing `output`, AND report synthesis + stepStatuses stay 100% consistent
    const normalRes = await runPlannedAgent({
      projectPath: proj,
      task: '检查电路',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('proj-taskb'),
    });
    assert.equal(normalRes.state, 'SUCCEEDED');
    assert.equal(normalRes.completeness, 'COMPLETE');
    assert.ok(normalRes.report);
    for (const [sid, rec] of Object.entries(normalRes.stepResults)) {
      assert.equal(rec.output, undefined, `Step "${sid}" must NOT store raw output on StepExecutionRecord`);
      assert.equal(
        normalRes.report!.stepStatuses[sid],
        rec.status,
        `report.stepStatuses["${sid}"] must equal result.stepResults["${sid}"].status`,
      );
    }

    const env = await createVerifiedUnitEnv();
    try {
      const initForbidden = env.ctx.initStepRecord({
        stepId: 'step_bad_out',
        kind: 'tool',
        toolName: 'inspect_project',
        status: 'PENDING',
        retrySafety: 'SAFE',
        attempt: 0,
        output: { raw: 'should-be-blocked' },
      });
      assert.equal(initForbidden.ok, false);
      if (!initForbidden.ok) assert.equal(initForbidden.code, 'FORBIDDEN_CONTEXT_WRITE');

      const updateForbidden = env.ctx.tryUpdateStepRecord('step_scan', (r) => {
        r.output = { raw: 'also-blocked' };
      });
      assert.equal(updateForbidden.ok, false);
      if (!updateForbidden.ok) assert.equal(updateForbidden.code, 'FORBIDDEN_CONTEXT_WRITE');
      assert.equal(env.ctx.getStepRecord('step_scan')?.output, undefined);
    } finally {
      env.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-R1-11 ~ C2-A1-R1-16: enforces unified budget on coverageGaps, degradedReasons, stepResults, and #recordBudgetExceededGap; guarantees estimatedBytes<=maxContextBytes, sum(slotBytes)===estimatedBytes, and intact state on failure', async () => {
  assert.equal(DEFAULT_DIAGNOSTIC_RESERVE_BYTES, DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES);
  assert.equal(DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES, 1024);
  assert.equal(computeDiagnosticReserveBytes(DEFAULT_MAX_CONTEXT_BYTES), 1024);
  assert.equal(computeDiagnosticReserveBytes(1600), 400);

  const env = await createVerifiedUnitEnv({ maxContextBytes: 1600 });
  try {
    const { ctx, projA, store, root, scanA } = env;
    assertBudgetInvariants(ctx, 'initial');

    // Commit valid scan first so we can verify prior data stays intact across all subsequent failing writes
    const scanCommit = ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: projA,
      store,
      allowedRoots: [root],
      scanId: scanA.scanId,
      sourceHash: scanA.sourceHash,
      deterministicFindings: [{ id: 'f_keep', title: '保留的确定性发现' }],
      verifiedScanRecord: scanA,
    });
    assert.equal(scanCommit.ok, true);
    assertBudgetInvariants(ctx, 'after-scan');

    // C2-A1-R1-11: oversized appendCoverageGap rejected with CONTEXT_BUDGET_EXCEEDED without mutating #coverageGaps
    const gapsBefore = ctx.getSnapshot().coverageGaps.length;
    const bigGapRes = ctx.appendCoverageGap({
      code: 'INSPECT_TRUNCATED',
      stepId: 'step_inspect',
      toolName: 'inspect_project',
      message: 'G'.repeat(2000),
    });
    assert.equal(bigGapRes.ok, false);
    if (!bigGapRes.ok) assert.equal(bigGapRes.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(ctx.getSnapshot().coverageGaps.length, gapsBefore);
    assertBudgetInvariants(ctx, 'after-failed-gap');

    // C2-A1-R1-12: oversized appendDegradedReason rejected with CONTEXT_BUDGET_EXCEEDED without mutating #degradedReasons
    const reasonsBefore = ctx.getSnapshot().degradedReasons.length;
    const bigReasonRes = ctx.appendDegradedReason('R'.repeat(2000));
    assert.equal(bigReasonRes.ok, false);
    if (!bigReasonRes.ok) assert.equal(bigReasonRes.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(ctx.getSnapshot().degradedReasons.length, reasonsBefore);
    assertBudgetInvariants(ctx, 'after-failed-reason');

    // C2-A1-R1-13: oversized tryUpdateStepRecord rejected with CONTEXT_BUDGET_EXCEEDED without mutating prior record
    const prevStepScan = ctx.getStepRecord('step_scan')!;
    const bigStepUpdate = ctx.tryUpdateStepRecord('step_scan', (r) => {
      r.errorMessage = 'E'.repeat(2000);
    });
    assert.equal(bigStepUpdate.ok, false);
    if (!bigStepUpdate.ok) assert.equal(bigStepUpdate.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(ctx.getStepRecord('step_scan')?.errorMessage, prevStepScan.errorMessage);
    assertBudgetInvariants(ctx, 'after-failed-step-update');

    // C2-A1-R1-14: trigger #recordBudgetExceededGap via over-budget inspect write -> diagnostic bytes strictly accounted
    const summaryBeforeOverflow = ctx.getBudgetSummary();
    const bigInspect = ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: projA,
      allowedRoots: [root],
      rawOutput: {
        scanId: scanA.scanId,
        projectId: 'proj-a',
        components: [{ designator: 'U1', note: '电'.repeat(600) }],
      },
      inspectCoverage: { truncated: false, totalComponentCount: 1, returnedComponentCount: 1 },
    });
    assert.equal(bigInspect.ok, false);
    if (!bigInspect.ok) {
      assert.equal(bigInspect.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(bigInspect.emergencyDiagnosticRecorded, true);
    }
    assertBudgetInvariants(ctx, 'after-budget-exceeded-gap');

    const summaryAfterOverflow = ctx.getBudgetSummary();
    assert.ok(
      (summaryAfterOverflow.slotBytes.budgetOverflowDiagnostics ?? 0) >
        (summaryBeforeOverflow.slotBytes.budgetOverflowDiagnostics ?? 0),
      '#recordBudgetExceededGap must account written diagnostic bytes in dedicated slotBytes.budgetOverflowDiagnostics',
    );
    assert.ok(
      (summaryAfterOverflow.slotBytes.degradedReasons ?? 0) > (summaryBeforeOverflow.slotBytes.degradedReasons ?? 0),
      '#recordBudgetExceededGap must account written degradedReason bytes in slotBytes.degradedReasons',
    );

    // Also test failing reservePromptBudget
    const badReserve = ctx.reservePromptBudget(5000);
    assert.equal(badReserve.ok, false);
    if (!badReserve.ok) assert.equal(badReserve.code, 'CONTEXT_BUDGET_EXCEEDED');
    assertBudgetInvariants(ctx, 'after-failed-prompt-reserve');

    // C2-A1-R1-15 & C2-A1-R1-16: prior committed scan data & findings remain 100% intact across every failed write
    const snap = ctx.getSnapshot();
    assert.equal(snap.scanId, scanA.scanId);
    assert.equal(snap.scanVerified, true);
    assert.equal(snap.deterministicFindings.length, 1);
    assert.equal(snap.deterministicFindings[0].id, 'f_keep');
    assert.equal(snap.inspectSummary, undefined);
    assertBudgetInvariants(ctx, 'final-R1-11..16');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-R1-17 ~ C2-A1-R1-22: enforces mandatory real WorkflowStore ScanRecord verification, blocks missing store, forged ScanRecord, missing scanId, cross-project scan, and same-basename sibling collision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-r1-taskd-'));
  try {
    const teamAShared = makeProjectFixture(root, 'team-a/shared');
    const teamBShared = makeProjectFixture(root, 'team-b/shared');
    const otherProj = makeProjectFixture(root, 'other-proj');
    const store = new WorkflowStore(join(root, 'state'));

    const scanTeamA = await executeScan({
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('shared'),
    });
    const scanTeamB = await executeScan({
      projectPath: teamBShared,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('shared'),
    });
    const scanOther = await executeScan({
      projectPath: otherProj,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('other-proj'),
    });

    const recTeamA = store.getScan(scanTeamA.scanId)!;
    const recTeamB = store.getScan(scanTeamB.scanId)!;
    const recOther = store.getScan(scanOther.scanId)!;

    const makeCtx = (bindStore: boolean) => {
      const ctx = createInternalExecutionContext({
        taskId: 'task_d',
        planId: 'plan_d',
        planDigest: 'digest_d',
        authorizedProjectId: 'shared',
        authorizedProjectPath: recTeamA.projectPath,
        providerAvailable: false,
        trustedExplicitFixPlanRequested: false,
        startedAt: '2026-12-06T00:00:00.000Z',
        deadline: Date.now() + 60_000,
        store: bindStore ? store : undefined,
        allowedRoots: [root],
      });
      const stepScan = makeStep({
        stepId: 'step_scan',
        toolName: 'scan',
        allowedTools: ['scan'],
        dependsOn: [],
        condition: { type: 'always' },
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        idempotent: false,
        locked: true,
        origin: 'deterministic_baseline',
      });
      const stepInspect = makeStep({
        stepId: 'step_inspect',
        toolName: 'inspect_project',
        allowedTools: ['inspect_project'],
        dependsOn: ['step_scan'],
        argsTemplate: { scanId: '$context.scanId' },
        locked: true,
        origin: 'deterministic_baseline',
      });
      const stepsById = new Map<string, PlanStep>([
        ['step_scan', stepScan],
        ['step_inspect', stepInspect],
      ]);
      ctx.initStepRecord({
        stepId: 'step_scan',
        kind: 'tool',
        toolName: 'scan',
        status: 'PENDING',
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        attempt: 0,
      });
      ctx.initStepRecord({
        stepId: 'step_inspect',
        kind: 'tool',
        toolName: 'inspect_project',
        status: 'PENDING',
        retrySafety: 'SAFE',
        attempt: 0,
      });
      return { ctx, stepsById, stepInspect };
    };

    // C2-A1-R1-17: no WorkflowStore -> commitScanResult rejected, scanVerified remains false
    const noStoreCtx = makeCtx(false).ctx;
    const rNoStore = noStoreCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      allowedRoots: [root],
      scanId: recTeamA.scanId,
      deterministicFindings: [],
      verifiedScanRecord: recTeamA,
    });
    assert.equal(rNoStore.ok, false);
    if (!rNoStore.ok) assert.equal(rNoStore.code, 'CROSS_PROJECT_DENIED');
    assert.equal(noStoreCtx.scanVerified, false);

    // C2-A1-R1-18: forged ScanRecord object (tampered sourceHash or non-persisted fake record) rejected
    const forgedCtx = makeCtx(true).ctx;
    const forgedRecord: ScanRecord = {
      ...recTeamA,
      scanId: 'scan_forged_not_in_store',
    };
    const rForged1 = forgedCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: forgedRecord.scanId,
      deterministicFindings: [],
      verifiedScanRecord: forgedRecord,
    });
    assert.equal(rForged1.ok, false);
    if (!rForged1.ok) assert.equal(rForged1.code, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedCtx.scanVerified, false);

    const tamperedHashRecord: ScanRecord = {
      ...recTeamA,
      sourceHash: 'tampered_hash_0000',
    };
    const rForged2 = forgedCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: recTeamA.scanId,
      deterministicFindings: [],
      verifiedScanRecord: tamperedHashRecord,
    });
    assert.equal(rForged2.ok, false);
    if (!rForged2.ok) assert.equal(rForged2.code, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedCtx.scanVerified, false);

    // C2-A1-R1-19: non-existent scanId in WorkflowStore rejected
    const rMissing = forgedCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: 'scan_does_not_exist_999',
      deterministicFindings: [],
    });
    assert.equal(rMissing.ok, false);
    if (!rMissing.ok) assert.equal(rMissing.code, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedCtx.scanVerified, false);

    // C2-A1-R1-20: cross-project ScanRecord (other-proj) rejected
    const rCrossProj = forgedCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: recOther.scanId,
      deterministicFindings: [],
      verifiedScanRecord: recOther,
    });
    assert.equal(rCrossProj.ok, false);
    if (!rCrossProj.ok) assert.equal(rCrossProj.code, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedCtx.scanVerified, false);

    // C2-A1-R1-21: same-basename sibling directory collision (team-a/shared vs team-b/shared) rejected
    const rSiblingCommit = forgedCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: recTeamB.scanId,
      deterministicFindings: [],
      verifiedScanRecord: recTeamB,
    });
    assert.equal(rSiblingCommit.ok, false);
    if (!rSiblingCommit.ok) assert.equal(rSiblingCommit.code, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedCtx.scanVerified, false);

    // C2-A1-R1-22: legitimate same-project persisted ScanRecord passes commitScanResult AND resolveStepArgs
    const okSetup = makeCtx(true);
    const rOkCommit = okSetup.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'shared',
      projectPath: teamAShared,
      store,
      allowedRoots: [root],
      scanId: recTeamA.scanId,
      deterministicFindings: [{ id: 'f_ok' }],
      verifiedScanRecord: recTeamA,
    });
    assert.equal(rOkCommit.ok, true);
    assert.equal(okSetup.ctx.scanVerified, true);
    okSetup.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });

    // Also verify resolveStepArgs rejects when given a different empty store (or no store bound & none passed)
    const emptyStore = new WorkflowStore(join(root, 'empty-state'));
    const rEmptyStore = okSetup.ctx.resolveStepArgs({
      step: okSetup.stepInspect,
      stepsById: okSetup.stepsById,
      store: emptyStore,
      allowedRoots: [root],
    });
    assert.equal(rEmptyStore.ok, false);
    if (!rEmptyStore.ok) assert.equal(rEmptyStore.code, 'INVALID_CONTEXT_REF');

    // Legitimate store succeeds
    const rOkResolve = okSetup.ctx.resolveStepArgs({
      step: okSetup.stepInspect,
      stepsById: okSetup.stepsById,
      store,
      allowedRoots: [root],
    });
    assert.equal(rOkResolve.ok, true);
    if (rOkResolve.ok) assert.deepEqual(rOkResolve.args, { scanId: recTeamA.scanId });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-R1-23 ~ C2-A1-R1-24: snapshot cloning fails closed (CONTEXT_SNAPSHOT_FAILED) without returning raw references, and snapshot immutability isolates internal state', async () => {
  // C2-A1-R1-23: simulated sanitization failure during getSnapshot / tryGetSnapshot fails closed
  let shouldCrashSnapshot = false;
  const env = await createVerifiedUnitEnv({
    measureStringOverride: (s) => {
      if (shouldCrashSnapshot) throw new Error('SIMULATED_SNAPSHOT_CLONE_FAILURE');
      const r = measureJsonStringUtf8Bytes(s);
      if (!r.ok) throw new Error(r.message);
      return r.bytes;
    },
  });
  try {
    assert.equal(
      env.ctx.initStepRecord({
        stepId: 'step_scan',
        kind: 'tool',
        toolName: 'scan',
        status: 'PENDING',
        retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
        attempt: 0,
      }).ok,
      true,
    );
    commitValidScan(env);
    assert.equal(
      env.ctx.appendCoverageGap({
        code: 'INSPECT_TRUNCATED',
        stepId: 'step_inspect',
        toolName: 'inspect_project',
        message: 'partial coverage',
      }).ok,
      true,
    );

    // Normal snapshot works & C2-A1-R1-24: mutating snapshot arrays/objects throws and mutating Map does not affect Context
    const okSnapRes = env.ctx.tryGetSnapshot();
    assert.equal(okSnapRes.ok, true);
    if (okSnapRes.ok) {
      const snap = okSnapRes.snapshot;
      assert.throws(() => {
        (snap.deterministicFindings as unknown[]).push({ forged: true });
      });
      assert.throws(() => {
        (snap.deterministicFindings[0] as Record<string, unknown>).severity = 'critical';
      });
      assert.throws(() => {
        (snap.coverageGaps as unknown as CoverageGap[]).push({
          code: 'DATASHEET_NOT_FOUND',
          stepId: 'x',
          toolName: 'query_datasheet',
          message: 'injected',
        });
      });
      assert.throws(() => {
        (snap.degradedReasons as unknown as string[]).push('injected_reason');
      });
      // Mutating snapshot Map throws TypeError and does NOT mutate internal stepResults
      assert.throws(() => {
        (snap.stepResults as unknown as Map<string, unknown>).clear();
      }, TypeError);
      assert.ok(env.ctx.getStepRecord('step_scan'), 'Snapshot clear attempt must not mutate internal Context');
    }

    // Trigger failure during snapshot cloning -> MUST fail closed (never return raw internal references)
    shouldCrashSnapshot = true;
    const failedSnapRes = env.ctx.tryGetSnapshot();
    assert.equal(failedSnapRes.ok, false);
    if (!failedSnapRes.ok) {
      assert.equal(failedSnapRes.code, 'CONTEXT_SNAPSHOT_FAILED');
    }
    assert.throws(() => env.ctx.getSnapshot(), /CONTEXT_SNAPSHOT_FAILED/);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// F. Phase 2C-C2-A1-R2 Final Context Engine Security Hardening (C2-A1-R2-01 .. C2-A1-R2-33)
// ============================================================================

test('C2-A1-R2-01 ~ C2-A1-R2-07: isolates emergency diagnostic reserve from stepResults, coverageGaps, and degradedReasons; guarantees bounded overflow recording, explicit failure reporting, and exact budget invariants', async () => {
  // Verify reserve boundary: < 1024B cannot guarantee reserve; >= 1024B reserves min(1024, floor(max/4)) >= 256B
  assert.equal(computeEmergencyDiagnosticReserveBytes(512), 0);
  assert.equal(computeEmergencyDiagnosticReserveBytes(MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES), MIN_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES);
  assert.equal(computeEmergencyDiagnosticReserveBytes(4096), DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES);

  // C2-A1-R2-01: Heavy initStepRecord / tryUpdateStepRecord CANNOT consume emergency diagnostic reserve
  const env1 = await createVerifiedUnitEnv({ maxContextBytes: 2048 });
  try {
    const reserve = env1.ctx.emergencyDiagnosticReserveBytes;
    assert.equal(reserve, 512);
    assert.equal(env1.ctx.emergencyDiagnosticGuaranteed, true);

    let stepOverflowSeen = false;
    for (let i = 0; i < 40; i++) {
      const r = env1.ctx.initStepRecord({
        stepId: `step_fill_${i}`,
        kind: 'tool',
        toolName: 'inspect_project',
        status: 'PENDING',
        retrySafety: 'SAFE',
        attempt: 0,
        errorMessage: 'X'.repeat(40),
      });
      assertBudgetInvariants(env1.ctx, `R2-01-init-${i}`);
      if (!r.ok) {
        assert.equal(r.code, 'CONTEXT_BUDGET_EXCEEDED');
        stepOverflowSeen = true;
        break;
      }
    }
    assert.equal(stepOverflowSeen, true, 'Normal stepResults writes must hit normal pool ceiling');
    const sum1 = env1.ctx.getBudgetSummary();
    assert.equal(sum1.remainingEmergencyDiagnosticBytes, reserve, 'stepResults must NEVER consume emergency reserve');
    assert.ok(sum1.estimatedBytes <= sum1.maxContextBytes - reserve);
  } finally {
    env1.cleanup();
  }

  // C2-A1-R2-02: Ordinary appendCoverageGap CANNOT consume emergency diagnostic reserve
  const env2 = await createVerifiedUnitEnv({ maxContextBytes: 2048 });
  try {
    const reserve = env2.ctx.emergencyDiagnosticReserveBytes;
    let gapFull = false;
    for (let i = 0; i < 30; i++) {
      const r = env2.ctx.appendCoverageGap({
        code: 'INSPECT_TRUNCATED',
        stepId: `step_${i}`,
        toolName: 'inspect_project',
        message: 'M'.repeat(120),
      });
      assertBudgetInvariants(env2.ctx, `R2-02-gap-${i}`);
      if (!r.ok) {
        assert.equal(r.code, 'CONTEXT_BUDGET_EXCEEDED');
        gapFull = true;
        break;
      }
    }
    assert.equal(gapFull, true);
    assert.equal(
      env2.ctx.getBudgetSummary().remainingEmergencyDiagnosticBytes,
      reserve,
      'Normal coverageGaps must NEVER consume emergency reserve',
    );
  } finally {
    env2.cleanup();
  }

  // C2-A1-R2-03 & C2-A1-R2-04 & C2-A1-R2-05: Ordinary degradedReasons CANNOT consume emergency reserve;
  // after exhausting normal pool, CONTEXT_BUDGET_EXCEEDED STILL records emergency diagnostic AND repeated overflows stay bounded
  const env3 = await createVerifiedUnitEnv({ maxContextBytes: 2048 });
  try {
    const reserve = env3.ctx.emergencyDiagnosticReserveBytes;
    let reasonFull = false;
    for (let i = 0; i < 40; i++) {
      const r = env3.ctx.appendDegradedReason(`reason_${i}_${'D'.repeat(80)}`);
      assertBudgetInvariants(env3.ctx, `R2-03-reason-${i}`);
      if (!r.ok) {
        assert.equal(r.code, 'CONTEXT_BUDGET_EXCEEDED');
        reasonFull = true;
        break;
      }
    }
    assert.equal(reasonFull, true);
    // Exhaust remaining tiny slack of normal pool with promptReserved
    const remNormal = env3.ctx.remainingNormalBudgetBytes;
    if (remNormal > 0) {
      assert.equal(env3.ctx.reservePromptBudget(remNormal).ok, true);
    }
    assert.equal(env3.ctx.remainingNormalBudgetBytes, 0, 'Normal pool must now be 100% exhausted');
    assert.equal(env3.ctx.remainingEmergencyDiagnosticBytes, reserve, 'Emergency reserve must STILL be 100% untouched');

    // C2-A1-R2-04: Trigger CONTEXT_BUDGET_EXCEEDED when normal pool is completely full -> emergency diagnostic STILL writes!
    const overflow1 = env3.ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: env3.projA,
      allowedRoots: [env3.root],
      rawOutput: { scanId: env3.scanA.scanId, projectId: 'proj-a', components: [{ designator: 'U1' }] },
      inspectCoverage: { truncated: false, totalComponentCount: 1, returnedComponentCount: 1 },
    });
    assert.equal(overflow1.ok, false);
    if (!overflow1.ok) {
      assert.equal(overflow1.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(overflow1.emergencyDiagnosticRecorded, true, 'Emergency diagnostic MUST succeed even when normal pool is full');
    }
    const snapAfter1 = env3.ctx.getSnapshot();
    const diagsAfter1 = snapAfter1.budgetOverflowDiagnostics ?? [];
    assert.equal(diagsAfter1.length, 1);
    assert.equal(diagsAfter1[0].code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(diagsAfter1[0].stepId, 'step_inspect');
    assert.equal(diagsAfter1[0].overflowCount, 1);
    assertBudgetInvariants(env3.ctx, 'R2-04-after-emergency-write');

    // C2-A1-R2-05: Repeatedly trigger budget overflows across many steps/slots -> strictly bounded in count and bytes
    for (let i = 0; i < 20; i++) {
      const rep = env3.ctx.recordEmergencyBudgetOverflow({
        stepId: `step_flood_${i}`,
        toolName: 'inspect_project',
        slot: `slot_${i}`,
        requestedBytes: 9999 + i,
        remainingBudgetBytes: 0,
      });
      assert.equal(rep.recorded, true);
      assertBudgetInvariants(env3.ctx, `R2-05-flood-${i}`);
    }
    const sumAfterFlood = env3.ctx.getBudgetSummary();
    assert.ok(
      (sumAfterFlood.slotBytes.budgetOverflowDiagnostics ?? 0) <= reserve,
      'Emergency diagnostic bytes must NEVER exceed emergency reserve slice',
    );
    const snapAfterFlood = env3.ctx.getSnapshot();
    const diagsAfterFlood = snapAfterFlood.budgetOverflowDiagnostics ?? [];
    assert.ok(diagsAfterFlood.length <= MAX_EMERGENCY_DIAGNOSTIC_RECORDS);
    const totalTrackedOverflows = diagsAfterFlood.reduce((a, d) => a + d.overflowCount, 0);
    assert.equal(totalTrackedOverflows, 21, 'Cumulative overflowCount must reflect all 21 bounded overflow events');
  } finally {
    env3.cleanup();
  }

  // C2-A1-R2-06 & C2-A1-R2-07: Ultra-tiny custom budget (< 1024B) explicitly sets emergencyDiagnosticGuaranteed=false,
  // and when space is exhausted, emergency diagnostic write failure is explicitly reported (recorded=false), NEVER lied about
  const envTiny = await createVerifiedUnitEnv({ maxContextBytes: 512 });
  try {
    assert.equal(envTiny.ctx.emergencyDiagnosticGuaranteed, false);
    assert.equal(envTiny.ctx.emergencyDiagnosticReserveBytes, 0);
    // Fill all remaining bytes in tiny 512B budget
    const rem = envTiny.ctx.remainingNormalBudgetBytes;
    assert.equal(envTiny.ctx.reservePromptBudget(rem).ok, true);
    assert.equal(envTiny.ctx.remainingBudgetBytes, 0);

    const failOverflow = envTiny.ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: envTiny.projA,
      allowedRoots: [envTiny.root],
      rawOutput: { scanId: envTiny.scanA.scanId, projectId: 'proj-a' },
      inspectCoverage: { truncated: false },
    });
    assert.equal(failOverflow.ok, false);
    if (!failOverflow.ok) {
      assert.equal(failOverflow.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(
        failOverflow.emergencyDiagnosticRecorded,
        false,
        'Must explicitly report emergencyDiagnosticRecorded=false when tiny budget cannot fit diagnostic',
      );
      assert.ok(failOverflow.emergencyDiagnosticError && failOverflow.emergencyDiagnosticError.length > 0);
    }
    assertBudgetInvariants(envTiny.ctx, 'R2-06-tiny-budget-exhausted');
  } finally {
    envTiny.cleanup();
  }
});

test('C2-A1-R2-08 ~ C2-A1-R2-15: enforces Plan-wide cumulative argsTemplate preflight BEFORE Frozen Plan Snapshot without mutating Plan, triggering getters, or dispatching tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-r2-taskb-'));
  try {
    const proj = makeProjectFixture(root, 'proj-r2b');
    const store = new WorkflowStore(join(root, 'state'));
    let dispatchCalls = 0;

    const spyRegistry = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Spy scan',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Spy inspect',
        inputSchema: {
          type: 'object',
          properties: { scanId: { type: 'string' }, payload: { type: 'string' }, note: { type: 'string' } },
          required: ['scanId'],
          additionalProperties: false,
        },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Spy datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
    ] as ToolDescriptor[]);

    const task = '验证整体 Plan 累计 argsTemplate 预检';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const basePlan = await createExecutionPlan({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const reportStep = basePlan.steps[basePlan.steps.length - 1];

    // C2-A1-R2-08, R2-09, R2-14, R2-15: 3 independent steps x 200 KiB (> 512 KiB total, each individually < 512 KiB)
    // rejected BEFORE buildFrozenPlanSnapshot() (planDigest === undefined), 0 Registry.dispatch() calls, original Plan untouched
    const sA = makeStep({
      stepId: 'opt_a',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', payload: 'A'.repeat(200 * 1024) },
    });
    const sB = makeStep({
      stepId: 'opt_b',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', payload: 'B'.repeat(200 * 1024) },
    });
    const sC = makeStep({
      stepId: 'opt_c',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
      argsTemplate: { scanId: '$context.scanId', payload: 'C'.repeat(200 * 1024) },
    });
    // Verify each individual argsTemplate is valid on its own (C2-A1-R2-09)
    assert.equal(validateArgsTemplateSafety(sA.argsTemplate, { maxTotalBytes: DEFAULT_MAX_CONTEXT_BYTES }).ok, true);
    assert.equal(validateArgsTemplateSafety(sB.argsTemplate, { maxTotalBytes: DEFAULT_MAX_CONTEXT_BYTES }).ok, true);
    assert.equal(validateArgsTemplateSafety(sC.argsTemplate, { maxTotalBytes: DEFAULT_MAX_CONTEXT_BYTES }).ok, true);

    const overflowPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        sA,
        sB,
        sC,
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_a', 'opt_b', 'opt_c'] },
      ],
    };
    const originalPlanSnapshotJson = JSON.stringify(overflowPlan);

    const resOverflow = await executeValidatedPlan({
      plan: overflowPlan,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
      maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES,
    });
    assert.equal(resOverflow.state, 'REJECTED');
    assert.equal(resOverflow.completeness, 'SECURITY_HALTED');
    assert.equal(resOverflow.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(
      resOverflow.planDigest,
      undefined,
      'Must reject BEFORE buildFrozenPlanSnapshot() (planDigest is only computed inside Step 3)',
    );
    assert.equal(dispatchCalls, 0, 'C2-A1-R2-14: Registry.dispatch() calls must be 0 on cumulative preflight overflow');
    assert.equal(JSON.stringify(overflowPlan), originalPlanSnapshotJson, 'C2-A1-R2-15: Original Plan must never be mutated');

    // C2-A1-R2-10 & C2-A1-R2-11: Exact UTF-8 boundary across multiple steps with Chinese (3B) + Emoji (4B)
    const stepMulti1 = makeStep({
      stepId: 'opt_zh',
      argsTemplate: { scanId: '$context.scanId', note: '电源去耦设计⚡' },
    });
    const stepMulti2 = makeStep({
      stepId: 'opt_em',
      argsTemplate: { scanId: '$context.scanId', note: '电容耐压裕量😀🚀' },
    });
    const expectedCombinedObj = {
      opt_zh: stepMulti1.argsTemplate,
      opt_em: stepMulti2.argsTemplate,
    };
    const exactUtf8Bytes = Buffer.byteLength(JSON.stringify(expectedCombinedObj), 'utf8');
    const exactCheck = validatePlanArgsTemplatesPreflight([stepMulti1, stepMulti2], {
      maxTotalBytes: exactUtf8Bytes,
    });
    assert.equal(exactCheck.ok, true, 'C2-A1-R2-10: Exact legal boundary must pass');
    if (exactCheck.ok) {
      assert.equal(exactCheck.totalUtf8Bytes, exactUtf8Bytes, 'C2-A1-R2-11: Multi-step Chinese+Emoji UTF-8 bytes must be exact');
    }
    const oneByteShort = validatePlanArgsTemplatesPreflight([stepMulti1, stepMulti2], {
      maxTotalBytes: exactUtf8Bytes - 1,
    });
    assert.equal(oneByteShort.ok, false);
    if (!oneByteShort.ok) assert.equal(oneByteShort.code, 'CONTEXT_BUDGET_EXCEEDED');

    // C2-A1-R2-12: Later step contains accessor getter -> getter NEVER invoked, rejected BEFORE snapshot creation
    let getterHits = 0;
    const getterTemplate: Record<string, unknown> = { scanId: '$context.scanId' };
    Object.defineProperty(getterTemplate, 'trap', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return 'EVIL';
      },
    });
    const planWithGetter: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        makeStep({ stepId: 'opt_safe_1', toolName: 'inspect_project', allowedTools: ['inspect_project'], dependsOn: ['step_scan'], argsTemplate: { scanId: '$context.scanId' } }),
        makeStep({ stepId: 'opt_later_getter', toolName: 'inspect_project', allowedTools: ['inspect_project'], dependsOn: ['step_scan'], argsTemplate: getterTemplate }),
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_safe_1', 'opt_later_getter'] },
      ],
    };
    const resGetter = await executeValidatedPlan({
      plan: planWithGetter,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(getterHits, 0, 'C2-A1-R2-12: Accessor getter in later step must NEVER be triggered');
    assert.equal(resGetter.state, 'REJECTED');
    assert.equal(resGetter.errorCode, 'INVALID_CONTEXT_REF');
    assert.equal(resGetter.planDigest, undefined, 'Must reject before buildFrozenPlanSnapshot()');
    assert.equal(dispatchCalls, 0);

    // C2-A1-R2-13: Circular reference or dangerous property in multi-step plan -> fail-closed before snapshot creation
    const cyclicTpl: Record<string, unknown> = { scanId: '$context.scanId' };
    cyclicTpl.self = cyclicTpl;
    const planWithCycle: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        makeStep({ stepId: 'opt_cycle', toolName: 'inspect_project', allowedTools: ['inspect_project'], dependsOn: ['step_scan'], argsTemplate: cyclicTpl }),
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_cycle'] },
      ],
    };
    const resCycle = await executeValidatedPlan({
      plan: planWithCycle,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(resCycle.state, 'REJECTED');
    assert.equal(resCycle.errorCode, 'INVALID_CONTEXT_REF');
    assert.equal(resCycle.planDigest, undefined);

    const dangerousTpl: Record<string, unknown> = { scanId: '$context.scanId' };
    Object.defineProperty(dangerousTpl, 'constructor', {
      value: 'pollute',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const planWithDangerous: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        makeStep({ stepId: 'opt_proto', toolName: 'inspect_project', allowedTools: ['inspect_project'], dependsOn: ['step_scan'], argsTemplate: dangerousTpl }),
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_proto'] },
      ],
    };
    const resDangerous = await executeValidatedPlan({
      plan: planWithDangerous,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(resDangerous.state, 'REJECTED');
    assert.equal(resDangerous.errorCode, 'INVALID_CONTEXT_REF');
    assert.equal(resDangerous.planDigest, undefined);
    assert.equal(dispatchCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A1-R2-16 ~ C2-A1-R2-22: enforces WorkflowStore as sole authoritative sourceHash; blocks caller/tool forged overwrite, missing-authority backfill, preserves scanVerified=false and prior context on failure', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    const authHash = env.scanA.sourceHash;
    assert.ok(typeof authHash === 'string' && authHash.length > 0);

    // Pre-commit inspect summary so we can verify prior Context data survives sourceHash rejection (C2-A1-R2-22)
    const preInspect = env.ctx.commitInspectResult({
      stepId: 'step_inspect',
      projectId: 'proj-a',
      projectPath: env.projA,
      allowedRoots: [env.root],
      rawOutput: { scanId: env.scanA.scanId, projectId: 'proj-a', totalComponentCount: 1 },
      inspectCoverage: { truncated: false, totalComponentCount: 1, returnedComponentCount: 1 },
    });
    assert.equal(preInspect.ok, true);
    const bytesBeforeReject = env.ctx.estimatedBytes;

    // C2-A1-R2-18, R2-21, R2-22: Caller supplies mismatched sourceHash -> rejected, scanVerified stays false, prior data intact
    const mismatchRes = env.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: env.projA,
      store: env.store,
      allowedRoots: [env.root],
      scanId: env.scanA.scanId,
      sourceHash: 'forged_caller_source_hash_999',
      deterministicFindings: [{ id: 'f_bad' }],
      verifiedScanRecord: env.scanA,
    });
    assert.equal(mismatchRes.ok, false);
    if (!mismatchRes.ok) assert.equal(mismatchRes.code, 'CROSS_PROJECT_DENIED');
    assert.equal(env.ctx.scanVerified, false, 'C2-A1-R2-21: scanVerified must remain false on sourceHash mismatch');
    assert.equal(env.ctx.sourceHash, undefined);
    assert.equal(env.ctx.estimatedBytes, bytesBeforeReject, 'C2-A1-R2-22: Prior Context bytes must remain untouched');
    assert.ok(env.ctx.getSnapshot().inspectSummary, 'C2-A1-R2-22: Prior committed inspectSummary must remain intact');

    // C2-A1-R2-16: Omitting caller sourceHash writes authoritative WorkflowStore sourceHash
    const omitRes = env.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: env.projA,
      store: env.store,
      allowedRoots: [env.root],
      scanId: env.scanA.scanId,
      deterministicFindings: [{ id: 'f_auth' }],
      verifiedScanRecord: env.scanA,
    });
    assert.equal(omitRes.ok, true);
    assert.equal(env.ctx.scanVerified, true);
    assert.equal(env.ctx.sourceHash, authHash, 'C2-A1-R2-16: Must store authoritative WorkflowStore sourceHash');

    // C2-A1-R2-17: Caller supplying exact matching sourceHash succeeds
    const matchRes = env.ctx.commitScanResult({
      stepId: 'step_scan',
      projectId: 'proj-a',
      projectPath: env.projA,
      store: env.store,
      allowedRoots: [env.root],
      scanId: env.scanA.scanId,
      sourceHash: authHash,
      deterministicFindings: [{ id: 'f_match' }],
      verifiedScanRecord: env.scanA,
    });
    assert.equal(matchRes.ok, true);
    assert.equal(env.ctx.sourceHash, authHash);

    // C2-A1-R2-20: Authoritative ScanRecord missing sourceHash -> caller CANNOT backfill it
    const envNoHash = await createVerifiedUnitEnv();
    try {
      const storeWithoutHash = {
        getScan(id: string): ScanRecord | undefined {
          const real = envNoHash.store.getScan(id);
          if (!real) return undefined;
          return { ...real, sourceHash: '' };
        },
      } as unknown as WorkflowStore;
      const backfillRes = envNoHash.ctx.commitScanResult({
        stepId: 'step_scan',
        projectId: 'proj-a',
        projectPath: envNoHash.projA,
        store: storeWithoutHash,
        allowedRoots: [envNoHash.root],
        scanId: envNoHash.scanA.scanId,
        sourceHash: 'caller_backfilled_hash',
        deterministicFindings: [],
      });
      assert.equal(backfillRes.ok, false, 'C2-A1-R2-20: Caller must not backfill missing authoritative sourceHash');
      if (!backfillRes.ok) assert.equal(backfillRes.code, 'CROSS_PROJECT_DENIED');
      assert.equal(envNoHash.ctx.scanVerified, false);
      assert.equal(envNoHash.ctx.sourceHash, undefined);
    } finally {
      envNoHash.cleanup();
    }

    // C2-A1-R2-19: Tool output forging sourceHash in Executor cannot overwrite authoritative value -> rejected fail-closed
    const forgedHashRegistry = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Scan with forged sourceHash',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({
          scanId: env.scanA.scanId,
          output: {
            scanId: env.scanA.scanId,
            projectId: 'proj-a',
            projectPath: env.projA,
            sourceHash: 'FORGED_TOOL_OUTPUT_HASH_DEADBEEF',
            findingCount: 0,
            findings: [],
          },
        }),
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Inspect',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({ output: {} }),
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({ output: {} }),
      },
    ] as ToolDescriptor[]);

    const forgedToolRes = await runPlannedAgent({
      projectPath: env.projA,
      task: '检查电路',
      store: env.store,
      registry: forgedHashRegistry,
      allowedRoots: [env.root],
    });
    assert.equal(forgedToolRes.stepResults.step_scan.status, 'REJECTED');
    assert.equal(forgedToolRes.stepResults.step_scan.errorCode, 'CROSS_PROJECT_DENIED');
    assert.equal(forgedToolRes.completeness, 'SECURITY_HALTED');
    assert.equal(forgedToolRes.report?.sourceHash, undefined, 'Forged tool sourceHash must never enter Context or Report');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-R2-23 ~ C2-A1-R2-28: enforces TrustedExecutionContext creation boundary, removes production measurer injection, blocks external Context injection into Executor, and preserves identity & runBoundedAgent compatibility', async () => {
  // C2-A1-R2-23: Plain objects & forged prototypes cannot forge trusted Context; direct `new TrustedExecutionContext()` throws
  assert.equal(isTrustedExecutionContext({}), false);
  assert.equal(isTrustedExecutionContext(Object.create(TrustedExecutionContext.prototype)), false);
  assert.throws(() => {
    new TrustedExecutionContext({
      taskId: 't',
      planId: 'p',
      planDigest: 'd',
      authorizedProjectId: 'proj',
      authorizedProjectPath: '/tmp/proj',
      providerAvailable: false,
      trustedExplicitFixPlanRequested: false,
      startedAt: '2026-12-06T00:00:00.000Z',
      deadline: Date.now() + 1000,
    });
  }, TypeError);

  // C2-A1-R2-24: Production executor exports do NOT expose Context constructor, brand check, or fault injector;
  // production factories & sanitizer actively reject `measureStringOverride` at runtime
  const exportedKeys = Object.keys(executorExports);
  assert.equal(exportedKeys.includes('TrustedExecutionContext'), false);
  assert.equal(exportedKeys.includes('isTrustedExecutionContext'), false);
  assert.equal(exportedKeys.includes('createInternalExecutionContext'), false);
  assert.equal(exportedKeys.includes('__testOnly_createFaultInjectedContext'), false);

  const injectedSan = sanitizeAndMeasureJsonValue(
    { text: 'hello' },
    { measureStringOverride: () => 2 } as unknown as Record<string, unknown>,
  );
  assert.equal(injectedSan.ok, false);
  if (!injectedSan.ok) assert.equal(injectedSan.code, 'INVALID_CONTEXT_DATA');

  assert.throws(() => {
    createInternalExecutionContext({
      taskId: 't',
      planId: 'p',
      planDigest: 'd',
      authorizedProjectId: 'proj',
      authorizedProjectPath: '/tmp/proj',
      providerAvailable: false,
      trustedExplicitFixPlanRequested: false,
      startedAt: '2026-12-06T00:00:00.000Z',
      deadline: Date.now() + 1000,
      measureStringOverride: () => 2,
    } as unknown as Parameters<typeof createInternalExecutionContext>[0]);
  }, /FORBIDDEN_CONTEXT_WRITE/);

  // C2-A1-R2-27: Untrusted input cannot trick UTF-8 byte measurement via custom prototype/toString/length tricks
  const trickObj = {
    zh: '电路保护⚡',
    length: 1,
    toString: 'not-a-function',
  };
  const measuredTrick = sanitizeAndMeasureJsonValue(trickObj);
  assert.equal(measuredTrick.ok, true);
  if (measuredTrick.ok) {
    assert.equal(measuredTrick.utf8Bytes, Buffer.byteLength(JSON.stringify(trickObj), 'utf8'));
  }

  // C2-A1-R2-25, R2-26, R2-28: External Context injection into executeValidatedPlan is rejected fail-closed;
  // Executor creates its own Context with exact project/task identity; runBoundedAgent remains 100% compatible
  const env = await createVerifiedUnitEnv();
  try {
    const task = '验证 Context 创建边界';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: env.projA, enableAiReview: false });
    const plan = await createExecutionPlan({ task, projectPath: env.projA, enableAiReview: false });

    const injectedExec = await executeValidatedPlan({
      plan,
      envelope,
      store: env.store,
      allowedRoots: [env.root],
      context: env.ctx,
    } as unknown as Parameters<typeof executeValidatedPlan>[0]);
    assert.equal(injectedExec.state, 'REJECTED');
    assert.equal(injectedExec.completeness, 'SECURITY_HALTED');
    assert.equal(injectedExec.errorCode, 'FORBIDDEN_CONTEXT_WRITE');

    // C2-A1-R2-26: Normal Executor execution creates its own task-isolated Context with exact identity
    const cleanExec = await executeValidatedPlan({
      plan,
      envelope,
      store: env.store,
      allowedRoots: [env.root],
      snapshotProvider: async () => makeSnapshot('proj-a'),
    });
    assert.equal(cleanExec.state, 'SUCCEEDED');
    assert.equal(cleanExec.authorizedProjectId, 'proj-a');
    assert.equal(cleanExec.authorizedProjectPath, env.projA);
    assert.ok(cleanExec.taskId.startsWith('task_'));
    assert.equal(cleanExec.planId, plan.planId);
    assert.ok(cleanExec.planDigest && cleanExec.planDigest.length === 64);

    // C2-A1-R2-28: runBoundedAgent compatibility unchanged
    const mockProvider: TypedLlmProvider = {
      id: 'r2-compat-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        return {
          text: 'Readonly analysis complete.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };
    const boundedRes = await runBoundedAgent({
      projectPath: env.projA,
      task: '解释扫描结果',
      provider: mockProvider,
      store: env.store,
      allowedRoots: [env.root],
      snapshotProvider: async () => makeSnapshot('proj-a'),
    });
    assert.equal(boundedRes.state, 'SUCCEEDED');
    assert.equal(boundedRes.terminationReason, 'COMPLETED_READONLY');
  } finally {
    env.cleanup();
  }
});

test('C2-A1-R2-29 ~ C2-A1-R2-33: snapshot.stepResults is genuinely read-only at runtime (set/delete/clear and nested mutations all throw) while remaining ReadonlyMap-compatible and leaving internal Context unaffected', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    env.ctx.updateStepRecord('step_scan', (r) => {
      r.inputReference = { project: 'proj-a', nested: { safe: true } };
    });
    commitValidScan(env);

    const snap = env.ctx.getSnapshot();
    const stepMap = snap.stepResults as unknown as Map<string, Record<string, unknown>>;

    // ReadonlyMap consumers work seamlessly
    assert.equal(snap.stepResults.size, 2);
    assert.equal(snap.stepResults.has('step_scan'), true);
    assert.equal(snap.stepResults.get('step_scan')?.status, 'OK');
    assert.deepEqual(Array.from(snap.stepResults.keys()), ['step_scan', 'step_inspect']);
    assert.equal(Array.from(snap.stepResults.values()).length, 2);
    assert.equal(Array.from(snap.stepResults.entries()).length, 2);
    let visitedCount = 0;
    snap.stepResults.forEach((_val, _key, mapRef) => {
      visitedCount++;
      assert.strictEqual(mapRef, snap.stepResults, 'forEach 3rd arg must be read-only facade, never raw backing Map');
    });
    assert.equal(visitedCount, 2);

    // C2-A1-R2-29: set() rejected (both direct and via Map.prototype.set.call)
    assert.throws(() => {
      stepMap.set('forged_step', { stepId: 'forged_step', status: 'OK' });
    }, TypeError);
    assert.throws(() => {
      Map.prototype.set.call(snap.stepResults, 'forged_step', { stepId: 'forged_step' });
    }, TypeError);

    // C2-A1-R2-30: delete() rejected (both direct and via Map.prototype.delete.call)
    assert.throws(() => {
      stepMap.delete('step_scan');
    }, TypeError);
    assert.throws(() => {
      Map.prototype.delete.call(snap.stepResults, 'step_scan');
    }, TypeError);

    // C2-A1-R2-31: clear() rejected (both direct and via Map.prototype.clear.call)
    assert.throws(() => {
      stepMap.clear();
    }, TypeError);
    assert.throws(() => {
      Map.prototype.clear.call(snap.stepResults);
    }, TypeError);

    // C2-A1-R2-32: mutating nested StepExecutionRecord and nested inputReference throws TypeError
    const scanRecSnap = snap.stepResults.get('step_scan')! as unknown as Record<string, unknown>;
    assert.throws(() => {
      scanRecSnap.status = 'ERROR';
    }, TypeError);
    assert.throws(() => {
      (scanRecSnap.inputReference as Record<string, unknown>).project = 'hacked';
    }, TypeError);
    assert.throws(() => {
      ((scanRecSnap.inputReference as Record<string, unknown>).nested as Record<string, unknown>).safe = false;
    }, TypeError);

    // C2-A1-R2-33: all mutation attempts left snapshot AND internal Context 100% intact
    assert.equal(snap.stepResults.size, 2);
    assert.equal(snap.stepResults.get('step_scan')?.status, 'OK');
    assert.equal(env.ctx.getStepRecord('step_scan')?.status, 'OK');
    assert.equal(
      ((env.ctx.getStepRecord('step_scan')?.inputReference as Record<string, unknown>).nested as Record<string, unknown>)
        .safe,
      true,
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// G. Phase 2C-C2-A1-R2-F1 Final Audit Propagation & Preflight Hardening (F1-01 .. F1-07)
// ============================================================================

function readAuditEvents(store: WorkflowStore): Array<Record<string, unknown>> {
  try {
    const raw = readFileSync(store.auditLogPath, 'utf-8').trim();
    if (!raw) return [];
    return raw.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

test('F1-01 ~ F1-02: rejects step.argsTemplate getter, getter/setter, setter-only, step.stepId getter, and prototype-inherited argsTemplate WITHOUT triggering accessors (planDigest=undefined, Registry.dispatch=0)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-f1-desc-'));
  try {
    const proj = makeProjectFixture(root, 'proj-f1-desc');
    const store = new WorkflowStore(join(root, 'state'));
    let dispatchCalls = 0;

    const spyRegistry = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Spy scan',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Spy inspect',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Spy datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          dispatchCalls++;
          return { output: {} };
        },
      },
    ] as ToolDescriptor[]);

    const task = '验证 Step 属性描述符防护';
    const envelope = buildTrustedPlanEnvelope({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const basePlan = await createExecutionPlan({ task, projectPath: proj, enableAiReview: false, registry: spyRegistry });
    const reportStep = basePlan.steps[basePlan.steps.length - 1];

    // F1-01a: step.argsTemplate is a getter on an optional step -> direct preflight & Executor both reject with getterHits === 0
    let getterHits = 0;
    const optGetterStep = makeStep({
      stepId: 'opt_getter_tpl',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
    });
    delete (optGetterStep as unknown as Record<string, unknown>).argsTemplate;
    Object.defineProperty(optGetterStep, 'argsTemplate', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return { scanId: '$context.scanId' };
      },
    });

    const directPre1 = validatePlanArgsTemplatesPreflight([optGetterStep]);
    assert.equal(directPre1.ok, false);
    if (!directPre1.ok) assert.equal(directPre1.code, 'INVALID_CONTEXT_REF');
    assert.equal(getterHits, 0, 'F1-01: direct preflight must NEVER invoke step.argsTemplate getter');

    const planWithOptGetter: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        optGetterStep,
        { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_getter_tpl'] },
      ],
    };
    const resOptGetter = await executeValidatedPlan({
      plan: planWithOptGetter,
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(getterHits, 0, 'F1-01: Executor must NEVER invoke step.argsTemplate getter');
    assert.equal(resOptGetter.state, 'REJECTED');
    assert.equal(resOptGetter.completeness, 'SECURITY_HALTED');
    assert.equal(resOptGetter.planDigest, undefined, 'F1-01: Must reject before buildFrozenPlanSnapshot()');
    assert.equal(dispatchCalls, 0, 'F1-01: Registry.dispatch() calls must be 0');

    // F1-01b: step.argsTemplate is a getter on a BASELINE step (earliest read in validateExecutionPlan)
    const baselineStepsWithGetter = basePlan.steps.map((s) => {
      if (s.stepId !== 'step_inspect') return s;
      const clone: Record<string, unknown> = { ...s };
      delete clone.argsTemplate;
      Object.defineProperty(clone, 'argsTemplate', {
        enumerable: true,
        configurable: true,
        get() {
          getterHits++;
          return { scanId: '$context.scanId' };
        },
      });
      return clone as unknown as PlanStep;
    });
    const resBaselineGetter = await executeValidatedPlan({
      plan: { ...basePlan, steps: baselineStepsWithGetter },
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(getterHits, 0, 'F1-01: Baseline step.argsTemplate getter must NEVER be invoked in validateExecutionPlan');
    assert.equal(resBaselineGetter.state, 'REJECTED');
    assert.equal(resBaselineGetter.planDigest, undefined);
    assert.equal(dispatchCalls, 0);

    // F1-01c: step.stepId as getter & prototype-inherited argsTemplate rejected without invoking getters
    const stepWithIdGetter = { ...makeStep({ stepId: 'placeholder' }) } as unknown as Record<string, unknown>;
    delete stepWithIdGetter.stepId;
    Object.defineProperty(stepWithIdGetter, 'stepId', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return 'opt_id_getter';
      },
    });
    const preIdGetter = validatePlanArgsTemplatesPreflight([stepWithIdGetter as unknown as PlanStep]);
    assert.equal(preIdGetter.ok, false);
    assert.equal(getterHits, 0);

    const protoWithTpl = {};
    Object.defineProperty(protoWithTpl, 'argsTemplate', {
      enumerable: true,
      configurable: true,
      get() {
        getterHits++;
        return { scanId: '$context.scanId' };
      },
    });
    const inheritedStep = Object.assign(Object.create(protoWithTpl), makeStep({ stepId: 'opt_inherited_tpl' }));
    delete inheritedStep.argsTemplate;
    const preInherited = validatePlanArgsTemplatesPreflight([inheritedStep as PlanStep]);
    assert.equal(preInherited.ok, false);
    assert.equal(getterHits, 0, 'Prototype-inherited argsTemplate must be rejected without triggering getter');

    const resInherited = await executeValidatedPlan({
      plan: {
        ...basePlan,
        steps: [
          ...basePlan.steps.slice(0, -1),
          inheritedStep as PlanStep,
          { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_inherited_tpl'] },
        ],
      },
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(getterHits, 0);
    assert.equal(resInherited.state, 'REJECTED');
    assert.equal(resInherited.planDigest, undefined);
    assert.equal(dispatchCalls, 0);

    // F1-02: step.argsTemplate is getter/setter accessor AND setter-only accessor -> rejected without triggering either
    let accessorHits = 0;
    const getterSetterStep = makeStep({
      stepId: 'opt_get_set_tpl',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
    });
    delete (getterSetterStep as unknown as Record<string, unknown>).argsTemplate;
    Object.defineProperty(getterSetterStep, 'argsTemplate', {
      enumerable: true,
      configurable: true,
      get() {
        accessorHits++;
        return { scanId: '$context.scanId' };
      },
      set() {
        accessorHits++;
      },
    });
    const preGetSet = validatePlanArgsTemplatesPreflight([getterSetterStep]);
    assert.equal(preGetSet.ok, false);
    assert.equal(accessorHits, 0);

    const resGetSet = await executeValidatedPlan({
      plan: {
        ...basePlan,
        steps: [
          ...basePlan.steps.slice(0, -1),
          getterSetterStep,
          { ...reportStep, dependsOn: [...reportStep.dependsOn, 'opt_get_set_tpl'] },
        ],
      },
      envelope,
      store,
      registry: spyRegistry,
      allowedRoots: [root],
    });
    assert.equal(accessorHits, 0, 'F1-02: getter/setter accessor must NEVER be invoked');
    assert.equal(resGetSet.state, 'REJECTED');
    assert.equal(resGetSet.planDigest, undefined);
    assert.equal(dispatchCalls, 0);

    const setterOnlyStep = makeStep({
      stepId: 'opt_set_only_tpl',
      toolName: 'inspect_project',
      allowedTools: ['inspect_project'],
      dependsOn: ['step_scan'],
    });
    delete (setterOnlyStep as unknown as Record<string, unknown>).argsTemplate;
    Object.defineProperty(setterOnlyStep, 'argsTemplate', {
      enumerable: true,
      configurable: true,
      set() {
        accessorHits++;
      },
    });
    const preSetOnly = validatePlanArgsTemplatesPreflight([setterOnlyStep]);
    assert.equal(preSetOnly.ok, false);
    assert.equal(accessorHits, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F1-03 ~ F1-07: propagates EMERGENCY_DIAGNOSTIC_WRITE_FAILED across resolveStepArgs, commitScanResult, commitInspectResult, commitDatasheetResult, and raw tool output without duplicates or false positives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a1-f1-audit-'));
  try {
    const proj = makeProjectFixture(root, 'p');

    const makeFixtureRun = async (params: {
      subDir: string;
      maxContextBytes: number;
      compactScanRecord?: boolean;
      scanFindings?: unknown[];
      inspectOutput?: Record<string, unknown>;
      datasheetOutput?: Record<string, unknown>;
    }) => {
      const store = new WorkflowStore(join(root, params.subDir));
      const preScan = await executeScan({
        projectPath: proj,
        store,
        allowedRoots: [root],
        snapshotProvider: async () => makeSnapshot('p'),
      });
      let scanRec = store.getScan(preScan.scanId)!;
      if (params.compactScanRecord) {
        // Persist a compact authoritative ScanRecord so step_scan fits inside <1024B (reserve=0) with room for downstream resolveStepArgs
        scanRec = { ...scanRec, scanId: 'scan_f1_01', sourceHash: '' };
        store.saveScan(scanRec);
      }

      const registry = new UnifiedToolRegistry([
        {
          name: 'scan',
          agentName: 'scan',
          mcpName: 'ohmwatch_scan',
          description: 'Scan',
          inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
          permissions: ['read:project'],
          exposure: 'both',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: async () => ({
            scanId: scanRec.scanId,
            output: {
              scanId: scanRec.scanId,
              projectId: 'p',
              projectPath: scanRec.projectPath,
              ...(scanRec.sourceHash ? { sourceHash: scanRec.sourceHash } : {}),
              findings: params.scanFindings ?? [],
            },
          }),
        },
        {
          name: 'inspect_project',
          agentName: 'inspect_project',
          description: 'Inspect',
          inputSchema: {
            type: 'object',
            properties: { scanId: { type: 'string' }, note: { type: 'string' } },
            required: ['scanId'],
            additionalProperties: false,
          },
          permissions: ['read:state'],
          exposure: 'agent',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: async () => ({
            output: params.inspectOutput ?? {
              scanId: scanRec.scanId,
              projectId: 'p',
              totalComponentCount: 1,
              returnedComponentCount: 1,
              totalNetCount: 1,
              returnedNetCount: 1,
              truncated: false,
            },
          }),
        },
        {
          name: 'query_datasheet',
          agentName: 'query_datasheet',
          description: 'Datasheet',
          inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
          permissions: ['read:state'],
          exposure: 'agent',
          readonlyProject: true,
          executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
          errorMapping: defaultToolErrorMapper,
          executionHandler: async () => ({
            output: params.datasheetOutput ?? {
              found: true,
              facts: [],
              warnings: [],
              totalFactCount: 0,
              returnedFactCount: 0,
              totalWarningCount: 0,
              returnedWarningCount: 0,
              truncated: false,
            },
          }),
        },
      ] as ToolDescriptor[]);

      const task = '验证紧急诊断失败审计传播';
      const envelope = buildTrustedPlanEnvelope({ task, projectPath: proj, enableAiReview: false, registry });
      const plan = await createExecutionPlan({ task, projectPath: proj, enableAiReview: false, registry });

      const result = await executeValidatedPlan({
        plan,
        envelope,
        store,
        registry,
        allowedRoots: [root],
        maxContextBytes: params.maxContextBytes,
      });
      const events = readAuditEvents(store).filter((e) => e.event === 'EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
      return { result, events, store, scanRec };
    };

    const assertAuditShape = (ev: Record<string, unknown>, expectedStepId: string, expectedTool: string) => {
      assert.equal(ev.event, 'EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
      assert.equal(typeof ev.taskId, 'string');
      assert.equal(typeof ev.planId, 'string');
      assert.equal(ev.stepId, expectedStepId);
      assert.equal(ev.toolName, expectedTool);
      assert.equal(ev.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(typeof ev.errorMessage, 'string');
      assert.ok((ev.errorMessage as string).length > 0 && (ev.errorMessage as string).length <= 512);
      assert.equal(ev.authorizedProjectId, 'p');
    };

    // F1-03: resolveStepArgs returns emergencyDiagnosticRecorded=false -> persists EMERGENCY_DIAGNOSTIC_WRITE_FAILED
    const f103 = await makeFixtureRun({
      subDir: 'state-f103',
      maxContextBytes: 1000, // < 1024 => emergencyDiagnosticReserveBytes = 0; leaves ~27B after step_scan
      scanFindings: [],
    });
    assert.equal(f103.result.stepResults.step_scan.status, 'OK');
    assert.equal(f103.result.stepResults.step_inspect.status, 'HALTED');
    assert.equal(f103.result.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    const f103Event = f103.events.find((e) => e.stepId === 'step_inspect');
    assert.ok(f103Event, 'F1-03: resolveStepArgs diagnostic failure must emit EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
    assertAuditShape(f103Event!, 'step_inspect', 'inspect_project');

    // F1-04: commitInspectResult returns emergencyDiagnosticRecorded=false -> persists EMERGENCY_DIAGNOSTIC_WRITE_FAILED
    const f104 = await makeFixtureRun({
      subDir: 'state-f104',
      maxContextBytes: 1020,
      compactScanRecord: true,
      scanFindings: [],
      inspectOutput: {
        projectId: 'p',
        totalComponentCount: 1,
        returnedComponentCount: 1,
        truncated: false,
        components: [{ designator: 'U1', note: 'I'.repeat(300) }],
      },
    });
    assert.equal(f104.result.stepResults.step_scan.status, 'OK');
    assert.equal(f104.result.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(f104.result.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    const f104Event = f104.events.find((e) => e.stepId === 'step_inspect');
    assert.ok(f104Event, 'F1-04: commitInspectResult diagnostic failure must emit EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
    assertAuditShape(f104Event!, 'step_inspect', 'inspect_project');

    // F1-05a: commitScanResult returns emergencyDiagnosticRecorded=false -> persists EMERGENCY_DIAGNOSTIC_WRITE_FAILED
    const f105Scan = await makeFixtureRun({
      subDir: 'state-f105-scan',
      maxContextBytes: 720,
      scanFindings: [{ id: 'f1', note: 'Z'.repeat(200) }],
    });
    assert.equal(f105Scan.result.stepResults.step_scan.status, 'ERROR');
    const f105ScanEvent = f105Scan.events.find((e) => e.stepId === 'step_scan');
    assert.ok(f105ScanEvent, 'F1-05: commitScanResult diagnostic failure must emit EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
    assertAuditShape(f105ScanEvent!, 'step_scan', 'scan');

    // F1-05b: commitDatasheetResult diagnostic failure contract + end-to-end query_datasheet audit propagation
    const envDsTiny = await createVerifiedUnitEnv({ maxContextBytes: 512 });
    try {
      const rem = envDsTiny.ctx.remainingNormalBudgetBytes;
      assert.equal(envDsTiny.ctx.reservePromptBudget(rem).ok, true);
      const dsFail = envDsTiny.ctx.commitDatasheetResult({
        stepId: 'step_datasheet',
        projectId: 'proj-a',
        projectPath: envDsTiny.projA,
        allowedRoots: [envDsTiny.root],
        facts: [{ partNumber: 'STM32', note: 'D'.repeat(200) }],
        warnings: [],
        coverage: {
          found: true,
          truncated: false,
          totalFactCount: 1,
          returnedFactCount: 1,
          totalWarningCount: 0,
          returnedWarningCount: 0,
          factsTruncated: false,
          warningsTruncated: false,
          sources: [],
        },
      });
      assert.equal(dsFail.ok, false);
      if (!dsFail.ok) {
        assert.equal(dsFail.code, 'CONTEXT_BUDGET_EXCEEDED');
        assert.equal(dsFail.emergencyDiagnosticRecorded, false);
        assert.ok(dsFail.emergencyDiagnosticError && dsFail.emergencyDiagnosticError.length > 0);
      }
    } finally {
      envDsTiny.cleanup();
    }

    const f105Ds = await makeFixtureRun({
      subDir: 'state-f105-ds',
      maxContextBytes: 1023,
      compactScanRecord: true,
      scanFindings: [],
      inspectOutput: { truncated: false },
      datasheetOutput: {
        found: true,
        facts: [{ partNumber: 'STM32', profileId: 'p1', source: 'local', section: 'abs', note: 'D'.repeat(350) }],
        warnings: [],
        totalFactCount: 1,
        returnedFactCount: 1,
        totalWarningCount: 0,
        returnedWarningCount: 0,
        truncated: false,
      },
    });
    assert.equal(f105Ds.result.stepResults.step_scan.status, 'OK');
    const f105DsEvent = f105Ds.events.find((e) => e.stepId === 'step_datasheet');
    assert.ok(f105DsEvent, 'F1-05: query_datasheet diagnostic failure must emit EMERGENCY_DIAGNOSTIC_WRITE_FAILED');
    assertAuditShape(f105DsEvent!, 'step_datasheet', 'query_datasheet');

    // F1-06: Normal emergencyDiagnosticRecorded=true (>= 1024B budget) must emit ZERO EMERGENCY_DIAGNOSTIC_WRITE_FAILED events
    const f106 = await makeFixtureRun({
      subDir: 'state-f106-ok-diag',
      maxContextBytes: 2048,
      scanFindings: [],
      inspectOutput: {
        projectId: 'p',
        totalComponentCount: 1,
        returnedComponentCount: 1,
        truncated: false,
        components: [{ designator: 'U1', note: 'B'.repeat(1600) }],
      },
    });
    assert.equal(f106.result.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(f106.result.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.ok(
      (f106.result.report?.budgetOverflowDiagnostics?.length ?? 0) > 0,
      'F1-06: Emergency diagnostic must be recorded inside reserved slice',
    );
    assert.equal(
      f106.events.length,
      0,
      'F1-06: emergencyDiagnosticRecorded=true must NOT emit EMERGENCY_DIAGNOSTIC_WRITE_FAILED',
    );

    // F1-07: Raw tool output > maxContextBytes emits EXACTLY ONE EMERGENCY_DIAGNOSTIC_WRITE_FAILED (no duplicate)
    //        AND throwing store.appendAudit during EMERGENCY_DIAGNOSTIC_WRITE_FAILED never crashes Executor or alters terminal status
    const f107 = await makeFixtureRun({
      subDir: 'state-f107-raw',
      maxContextBytes: 1020,
      compactScanRecord: true,
      scanFindings: [],
      inspectOutput: {
        projectId: 'p',
        totalComponentCount: 1,
        returnedComponentCount: 1,
        truncated: false,
        giantRawBlob: 'R'.repeat(2000),
      },
    });
    assert.equal(f107.result.stepResults.step_scan.status, 'OK');
    assert.equal(f107.result.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(f107.result.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    const f107InspectEvents = f107.events.filter((e) => e.stepId === 'step_inspect');
    assert.equal(
      f107InspectEvents.length,
      1,
      'F1-07: Raw tool output overflow must emit exactly ONE EMERGENCY_DIAGNOSTIC_WRITE_FAILED without duplication',
    );
    assertAuditShape(f107InspectEvents[0], 'step_inspect', 'inspect_project');

    // Audit write throwing on EMERGENCY_DIAGNOSTIC_WRITE_FAILED must not crash Executor or change terminal status
    const throwingStore = new WorkflowStore(join(root, 'state-f107-throw'));
    const origAppend = throwingStore.appendAudit.bind(throwingStore);
    throwingStore.appendAudit = (ev: Record<string, unknown>) => {
      if (ev.event === 'EMERGENCY_DIAGNOSTIC_WRITE_FAILED') {
        throw new Error('SIMULATED_AUDIT_IO_FAILURE');
      }
      origAppend(ev);
    };
    const preThrowScan = await executeScan({
      projectPath: proj,
      store: throwingStore,
      allowedRoots: [root],
      snapshotProvider: async () => makeSnapshot('p'),
    });
    const compactThrowRec = { ...throwingStore.getScan(preThrowScan.scanId)!, scanId: 'scan_f1_02', sourceHash: '' };
    throwingStore.saveScan(compactThrowRec);
    const throwReg = new UnifiedToolRegistry([
      {
        name: 'scan',
        agentName: 'scan',
        mcpName: 'ohmwatch_scan',
        description: 'Scan',
        inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        permissions: ['read:project'],
        exposure: 'both',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({
          scanId: compactThrowRec.scanId,
          output: { scanId: compactThrowRec.scanId, projectId: 'p', projectPath: compactThrowRec.projectPath, findings: [] },
        }),
      },
      {
        name: 'inspect_project',
        agentName: 'inspect_project',
        description: 'Inspect',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({ output: { projectId: 'p', giantRawBlob: 'R'.repeat(2000) } }),
      },
      {
        name: 'query_datasheet',
        agentName: 'query_datasheet',
        description: 'Datasheet',
        inputSchema: { type: 'object', properties: { scanId: { type: 'string' } }, required: ['scanId'], additionalProperties: false },
        permissions: ['read:state'],
        exposure: 'agent',
        readonlyProject: true,
        executionSemantics: { retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log' },
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => ({ output: { found: true, facts: [], warnings: [] } }),
      },
    ] as ToolDescriptor[]);
    const envThrow = buildTrustedPlanEnvelope({ task: 'audit throw safety', projectPath: proj, enableAiReview: false, registry: throwReg });
    const planThrow = await createExecutionPlan({ task: 'audit throw safety', projectPath: proj, enableAiReview: false, registry: throwReg });
    const resThrow = await executeValidatedPlan({
      plan: planThrow,
      envelope: envThrow,
      store: throwingStore,
      registry: throwReg,
      allowedRoots: [root],
      maxContextBytes: 1020,
    });
    assert.equal(resThrow.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(resThrow.completeness, 'PARTIAL_DEGRADED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// G. Phase 2C-C2-B-LLM Phase 1 Context Engine (C2-B-LLM-31 .. C2-B-LLM-42)
// ============================================================================

function makeValidCandidateFinding(
  overrides?: Partial<{
    raw: Partial<UnverifiedCandidateFinding['raw']>;
    provenance: Partial<UnverifiedCandidateFinding['provenance']>;
  }>,
): UnverifiedCandidateFinding {
  return {
    raw: {
      ruleId: 'AI-DECOUPLING-CHECK',
      category: 'electrical',
      severity: 'high',
      title: 'U1 VDD 缺少近端去耦电容',
      designators: ['U1'],
      nets: ['3V3'],
      evidence: 'U1.VDD 连接至 3V3，未见 100nF 旁路电容。',
      suggestion: '在 U1.VDD 与 GND 之间放置 100nF X7R 电容。',
      ...overrides?.raw,
    },
    trustLabel: 'UNVERIFIED',
    sourceStepId: 'step_semantic_review',
    provenance: {
      configuredModel: 'gemini-2.5-pro',
      responseModel: 'gemini-2.5-pro-001',
      promptVersion: 'c2b-v1',
      promptHash: 'sha256:abcdef0123456789',
      durationMs: 420,
      usage: { inputTokens: 800, outputTokens: 210 },
      ...overrides?.provenance,
    },
  };
}

function makeValidVerifiedFinding(overrides?: Partial<VerifiedAuditFinding>): VerifiedAuditFinding {
  return {
    ruleId: 'AI-DECOUPLING-CHECK',
    category: 'electrical',
    severity: 'medium',
    title: 'U1 VDD 缺少近端去耦电容',
    designators: ['U1'],
    nets: ['3V3'],
    evidence: 'U1.VDD 连接至 3V3，未见 100nF 旁路电容。',
    suggestion: '在 U1.VDD 与 GND 之间放置 100nF X7R 电容。',
    autoFixable: false,
    evidenceStatus: 'REVIEW_REQUIRED',
    validationLevel: 'L3',
    anchors: [{ componentId: 'u1', designator: 'U1' }],
    ...overrides,
  };
}

function attachSemanticAndValidateSteps(env: VerifiedUnitEnv): {
  stepSemantic: PlanStep;
  stepValidate: PlanStep;
} {
  const stepSemantic: PlanStep = {
    stepId: 'step_semantic_review',
    title: '执行 AI 跨手册深度语义审查',
    goal: '产出未验证候选问题',
    kind: 'llm_analysis',
    allowedTools: [],
    dependsOn: ['step_inspect'],
    condition: { type: 'provider_available' },
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: true,
    origin: 'deterministic_baseline',
  };
  const stepValidate: PlanStep = {
    stepId: 'step_validate_findings',
    title: '验证 AI 候选发现',
    goal: '过滤幻觉并锚定 L3/L4 证据',
    kind: 'tool',
    toolName: 'validate_findings',
    allowedTools: ['validate_findings'],
    argsTemplate: {
      scanId: '$context.scanId',
      findings: '$context.candidateFindings',
    },
    dependsOn: ['step_semantic_review'],
    condition: { type: 'has_candidate_findings' },
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: true,
    origin: 'deterministic_baseline',
  };
  env.stepsById.set(stepSemantic.stepId, stepSemantic);
  env.stepsById.set(stepValidate.stepId, stepValidate);
  assert.equal(
    env.ctx.initStepRecord({
      stepId: 'step_semantic_review',
      kind: 'llm_analysis',
      status: 'PENDING',
      retrySafety: 'SAFE',
      attempt: 0,
    }).ok,
    true,
  );
  assert.equal(
    env.ctx.initStepRecord({
      stepId: 'step_validate_findings',
      kind: 'tool',
      toolName: 'validate_findings',
      status: 'PENDING',
      retrySafety: 'SAFE',
      attempt: 0,
    }).ok,
    true,
  );
  return { stepSemantic, stepValidate };
}

test('C2-B-LLM-31 ~ C2-B-LLM-33: commitCandidateFindings enforces step_semantic_review ownership, UNVERIFIED anti-forgery, 32-item cap, cross-project isolation, and deep freeze', async () => {
  const env = await createVerifiedUnitEnv();
  const envOther = await createVerifiedUnitEnv({ relDir: 'proj-other' });
  try {
    commitValidScan(env);
    const { ctx, projA, root } = env;
    const projectId = basename(projA);
    const beforeDetCount = ctx.getSnapshot().deterministicFindings.length;

    // 1. Valid UNVERIFIED candidate commits cleanly and is deep-frozen
    const mutableCandidate = makeValidCandidateFinding({
      raw: {
        document: { partNumber: 'STM32F103C8T6', section: '5.3.1', parameter: 'VDD' },
      },
    });
    const okRes = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId,
      projectPath: projA,
      allowedRoots: [root],
      candidates: [mutableCandidate],
    });
    assert.equal(okRes.ok, true);
    assertBudgetInvariants(ctx, 'C2-B-LLM-31-ok');

    // Mutating original input after commit must not affect Context
    (mutableCandidate.raw as { title: string }).title = 'MUTATED_AFTER_COMMIT';
    (mutableCandidate.raw.designators as string[]).push('U999');

    const snap = ctx.getSnapshot();
    assert.equal(snap.candidateFindings.length, 1);
    assert.equal(snap.candidateFindings[0].trustLabel, 'UNVERIFIED');
    assert.equal(snap.candidateFindings[0].sourceStepId, 'step_semantic_review');
    assert.equal(snap.candidateFindings[0].raw.title, 'U1 VDD 缺少近端去耦电容');
    assert.deepEqual(snap.candidateFindings[0].raw.designators, ['U1']);
    assert.equal(Object.isFrozen(snap.candidateFindings), true);
    assert.equal(Object.isFrozen(snap.candidateFindings[0]), true);
    assert.equal(Object.isFrozen(snap.candidateFindings[0].raw), true);
    assert.equal(Object.isFrozen(snap.candidateFindings[0].raw.designators), true);
    assert.equal(Object.isFrozen(snap.candidateFindings[0].provenance), true);
    assert.throws(() => {
      (snap.candidateFindings[0].raw as { title: string }).title = 'POLLUTE';
    });
    // Must never modify deterministicFindings or commit validatedFindings
    assert.equal(snap.deterministicFindings.length, beforeDetCount);
    assert.equal('validatedFindings' in snap, false);
    assert.equal(snap.validatedFindingsMeta, undefined);
    // writeProtectedSlotGuard still blocks direct writes to all protected/controlled slots
    for (const protectedSlot of [
      'authorizedProjectId',
      'authorizedProjectPath',
      'candidateFindings',
      'validatedFindings',
      'validatedFindingsMeta',
    ]) {
      const g = ctx.writeProtectedSlotGuard(protectedSlot);
      assert.equal(g.ok, false);
      assert.equal(g.code, 'FORBIDDEN_CONTEXT_WRITE');
    }

    // 2. Non-step_semantic_review stepId rejected
    for (const badStepId of ['step_scan', 'step_inspect', 'step_validate_findings', 'opt_llm']) {
      const rBadStep = ctx.commitCandidateFindings({
        stepId: badStepId as unknown as 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [makeValidCandidateFinding()],
      });
      assert.equal(rBadStep.ok, false);
      if (!rBadStep.ok) assert.equal(rBadStep.code, 'FORBIDDEN_CONTEXT_WRITE');
    }

    // 3. Forged trustLabel / sourceStepId / verification fields rejected (wrapper AND raw)
    const forgedPayloads: unknown[] = [
      { ...makeValidCandidateFinding(), trustLabel: 'VERIFIED' },
      { ...makeValidCandidateFinding(), trustLabel: 'CONFIRMED' },
      { ...makeValidCandidateFinding(), sourceStepId: 'step_scan' },
      { ...makeValidCandidateFinding(), validationLevel: 'L4' },
      { ...makeValidCandidateFinding(), evidenceStatus: 'CONFIRMED' },
      { ...makeValidCandidateFinding(), anchors: [{ componentId: 'u1', designator: 'U1' }] },
      { ...makeValidCandidateFinding(), autoFixable: true },
      { ...makeValidCandidateFinding(), reviewStatus: 'CONFIRMED' },
      { ...makeValidCandidateFinding(), verified: true },
      { ...makeValidCandidateFinding(), confirmed: true },
      makeValidCandidateFinding({ raw: { validationLevel: 'L3' } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { evidenceStatus: 'CONFIRMED' } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { anchors: [] } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { autoFixable: false } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { reviewStatus: 'CONFIRMED' } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { verified: true } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
      makeValidCandidateFinding({ raw: { confirmed: true } as unknown as Partial<UnverifiedCandidateFinding['raw']> }),
    ];
    for (const [idx, forged] of forgedPayloads.entries()) {
      const rForged = ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [forged as UnverifiedCandidateFinding],
      });
      assert.equal(rForged.ok, false, `Forged payload #${idx} must be rejected`);
      if (!rForged.ok) assert.equal(rForged.code, 'FORBIDDEN_CONTEXT_WRITE');
    }

    // 4. Exceeding MAX_FINDINGS_PER_RESPONSE (32) rejected; boundary 32 succeeds
    const tooMany = Array.from({ length: MAX_FINDINGS_PER_RESPONSE + 1 }, (_, i) =>
      makeValidCandidateFinding({ raw: { title: `Finding ${i}` } }),
    );
    const rTooMany = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId,
      projectPath: projA,
      allowedRoots: [root],
      candidates: tooMany,
    });
    assert.equal(rTooMany.ok, false);
    if (!rTooMany.ok) assert.equal(rTooMany.code, 'INVALID_CONTEXT_DATA');

    const exactMax = Array.from({ length: MAX_FINDINGS_PER_RESPONSE }, (_, i) =>
      makeValidCandidateFinding({ raw: { title: `Finding ${i}` } }),
    );
    const rExactMax = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId,
      projectPath: projA,
      allowedRoots: [root],
      candidates: exactMax,
    });
    assert.equal(rExactMax.ok, true);
    assert.equal(ctx.getSnapshot().candidateFindings.length, MAX_FINDINGS_PER_RESPONSE);

    // 5. Cross-project write rejected with CROSS_PROJECT_DENIED
    const rCrossId = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId: 'proj-other',
      projectPath: envOther.projA,
      allowedRoots: [root, envOther.root],
      candidates: [makeValidCandidateFinding()],
    });
    assert.equal(rCrossId.ok, false);
    if (!rCrossId.ok) assert.equal(rCrossId.code, 'CROSS_PROJECT_DENIED');

    const rCrossPath = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId,
      projectPath: envOther.projA,
      allowedRoots: [root, envOther.root],
      candidates: [makeValidCandidateFinding()],
    });
    assert.equal(rCrossPath.ok, false);
    if (!rCrossPath.ok) assert.equal(rCrossPath.code, 'CROSS_PROJECT_DENIED');

    assertBudgetInvariants(ctx, 'C2-B-LLM-31..33-final');
  } finally {
    env.cleanup();
    envOther.cleanup();
  }
});

test('C2-B-LLM-34 ~ C2-B-LLM-36: commitValidatedFindings enforces security gates, L3/L4 policy, stats conservation, and 2-slot atomic commit/rollback', async () => {
  const env = await createVerifiedUnitEnv();
  const envOther = await createVerifiedUnitEnv({ relDir: 'proj-other' });
  const envNoStore = await createVerifiedUnitEnv({ bindStore: false });
  try {
    commitValidScan(env);
    attachSemanticAndValidateSteps(env);
    const { ctx, projA, root, store, scanA } = env;
    const projectId = basename(projA);

    // Commit candidateFindings first to ensure validatedFindings never overwrites it
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [makeValidCandidateFinding()],
      }).ok,
      true,
    );

    // 1. Upstream step_semantic_review must be OK (PENDING/ERROR/DEGRADED/SKIPPED/HALTED/REJECTED all rejected)
    for (const badStatus of ['PENDING', 'ERROR', 'DEGRADED', 'SKIPPED', 'HALTED', 'REJECTED'] as const) {
      ctx.updateStepRecord('step_semantic_review', (r) => {
        r.status = badStatus;
      });
      const rNotOk = ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId,
        projectPath: projA,
        store,
        allowedRoots: [root],
        scanId: scanA.scanId,
        findings: [makeValidVerifiedFinding()],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      });
      assert.equal(rNotOk.ok, false, `Must reject commitValidatedFindings when step_semantic_review is ${badStatus}`);
      if (!rNotOk.ok) assert.equal(rNotOk.code, 'FORBIDDEN_CONTEXT_WRITE');
    }

    // Mark step_semantic_review OK
    ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });

    // 2. Non-step_validate_findings stepId rejected
    const rWrongStep = ctx.commitValidatedFindings({
      stepId: 'step_semantic_review' as unknown as 'step_validate_findings',
      projectId,
      projectPath: projA,
      store,
      allowedRoots: [root],
      scanId: scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rWrongStep.ok, false);
    if (!rWrongStep.ok) assert.equal(rWrongStep.code, 'FORBIDDEN_CONTEXT_WRITE');

    // 3. Missing WorkflowStore & cross-project scanId rejected
    attachSemanticAndValidateSteps(envNoStore);
    envNoStore.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    const rNoStore = envNoStore.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId: basename(envNoStore.projA),
      projectPath: envNoStore.projA,
      allowedRoots: [envNoStore.root],
      scanId: envNoStore.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rNoStore.ok, false);
    if (!rNoStore.ok) assert.equal(rNoStore.code, 'CROSS_PROJECT_DENIED');

    const rCrossScan = ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: projA,
      store: envOther.store,
      allowedRoots: [root, envOther.root],
      scanId: envOther.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rCrossScan.ok, false);
    if (!rCrossScan.ok) assert.equal(rCrossScan.code, 'CROSS_PROJECT_DENIED');

    // 4. Policy violations: illegal severity, autoFixable=true, evidenceStatus=CONFIRMED, illegal validationLevel, invalid anchors
    const badFindings: Array<{ label: string; finding: VerifiedAuditFinding; expectedCode: string }> = [
      { label: 'severity=critical', finding: makeValidVerifiedFinding({ severity: 'critical' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'severity=high', finding: makeValidVerifiedFinding({ severity: 'high' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'autoFixable=true', finding: makeValidVerifiedFinding({ autoFixable: true }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'evidenceStatus=CONFIRMED', finding: makeValidVerifiedFinding({ evidenceStatus: 'CONFIRMED' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'evidenceStatus=REJECTED', finding: makeValidVerifiedFinding({ evidenceStatus: 'REJECTED' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'reviewStatus=CONFIRMED', finding: makeValidVerifiedFinding({ reviewStatus: 'CONFIRMED' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'validationLevel=L0', finding: makeValidVerifiedFinding({ validationLevel: 'L0' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'validationLevel=L2', finding: makeValidVerifiedFinding({ validationLevel: 'L2' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'validationLevel=L5', finding: makeValidVerifiedFinding({ validationLevel: 'L5' }), expectedCode: 'FORBIDDEN_CONTEXT_WRITE' },
      { label: 'anchors=[]', finding: makeValidVerifiedFinding({ anchors: [] }), expectedCode: 'INVALID_CONTEXT_DATA' },
      { label: 'anchors=undefined', finding: makeValidVerifiedFinding({ anchors: undefined }), expectedCode: 'INVALID_CONTEXT_DATA' },
    ];
    for (const { label, finding, expectedCode } of badFindings) {
      const rBad = ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId,
        projectPath: projA,
        store,
        allowedRoots: [root],
        scanId: scanA.scanId,
        findings: [finding],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      });
      assert.equal(rBad.ok, false, `Must reject ${label}`);
      if (!rBad.ok) assert.equal(rBad.code, expectedCode);
    }

    // 5. Stats conservation violations rejected
    const badStatsList: Array<{ label: string; stats: CommitValidatedFindingsParams['stats'] }> = [
      {
        label: 'validatedCount !== findings.length',
        stats: { rawItemCount: 2, validatedCount: 2, hallucinationDroppedCount: 0, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 0 },
      },
      {
        label: 'sum !== rawItemCount',
        stats: { rawItemCount: 5, validatedCount: 1, hallucinationDroppedCount: 1, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 1 },
      },
      {
        label: 'unrelatedNetDroppedCount > hallucinationDroppedCount',
        stats: { rawItemCount: 3, validatedCount: 1, hallucinationDroppedCount: 1, unrelatedNetDroppedCount: 2, duplicateDroppedCount: 1 },
      },
      {
        label: 'negative stat',
        stats: { rawItemCount: 1, validatedCount: 1, hallucinationDroppedCount: -1, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 1 },
      },
      {
        label: 'non-integer stat',
        stats: { rawItemCount: 2.5, validatedCount: 1, hallucinationDroppedCount: 1.5, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 0 },
      },
    ];
    for (const { label, stats } of badStatsList) {
      const rStats = ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId,
        projectPath: projA,
        store,
        allowedRoots: [root],
        scanId: scanA.scanId,
        findings: [makeValidVerifiedFinding()],
        stats,
      });
      assert.equal(rStats.ok, false, `Must reject bad stats (${label})`);
      if (!rStats.ok) assert.equal(rStats.code, 'INVALID_CONTEXT_DATA');
    }

    // Confirm nothing was committed yet
    assert.equal('validatedFindings' in ctx.getSnapshot(), false);
    assert.equal(ctx.getSnapshot().validatedFindingsMeta, undefined);

    // 6. Valid L3 (including real validateSemanticCandidates output with document: undefined) + L4 commit atomically
    const realValidated = validateSemanticCandidates(
      [
        {
          ruleId: 'AI-L3-TEST',
          category: 'electrical',
          severity: 'high', // validator caps to medium
          title: 'U1 电源退耦待复核',
          designators: ['U1'],
          nets: ['3V3'],
          evidence: 'U1 VDD 接 3V3',
          suggestion: '增加去耦电容',
        },
      ],
      scanA.snapshot,
    );
    assert.equal(realValidated.validFindings.length, 1);
    const l4Finding = makeValidVerifiedFinding({
      ruleId: 'AI-L4-TEST',
      severity: 'low',
      validationLevel: 'L4',
      anchors: [
        {
          componentId: 'u1',
          designator: 'U1',
          document: {
            partNumber: 'STM32F103C8T6',
            revision: 'Rev 17',
            url: 'https://example.invalid/stm32',
            section: '5.3.1',
            parameter: 'VDD',
          },
        },
      ],
    });

    const okCommit = ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: projA,
      store,
      allowedRoots: [root],
      scanId: scanA.scanId,
      findings: [realValidated.validFindings[0], l4Finding],
      stats: {
        rawItemCount: 5,
        validatedCount: 2,
        hallucinationDroppedCount: 2,
        unrelatedNetDroppedCount: 1,
        duplicateDroppedCount: 1,
      },
    });
    assert.equal(okCommit.ok, true);
    assertBudgetInvariants(ctx, 'C2-B-LLM-34-ok');

    const snapAfter = ctx.getSnapshot();
    assert.equal(snapAfter.validatedFindings?.length, 2);
    assert.equal(snapAfter.validatedFindings?.[0].validationLevel, 'L3');
    assert.equal(snapAfter.validatedFindings?.[1].validationLevel, 'L4');
    assert.deepEqual(snapAfter.validatedFindingsMeta, {
      scanId: scanA.scanId,
      rawItemCount: 5,
      validatedCount: 2,
      hallucinationDroppedCount: 2,
      unrelatedNetDroppedCount: 1,
      duplicateDroppedCount: 1,
    });
    assert.equal(Object.isFrozen(snapAfter.validatedFindings), true);
    assert.equal(Object.isFrozen(snapAfter.validatedFindings?.[0]), true);
    assert.equal(Object.isFrozen(snapAfter.validatedFindingsMeta), true);
    // deterministicFindings and candidateFindings untouched
    assert.equal(snapAfter.deterministicFindings.length, 1);
    assert.equal(snapAfter.candidateFindings.length, 1);
    assert.ok((ctx.getBudgetSummary().slotBytes.validatedFindings ?? 0) > 0);
    assert.ok((ctx.getBudgetSummary().slotBytes.validatedFindingsMeta ?? 0) > 0);

    // 7. 2-slot atomic rollback on budget overflow (metadata fits, findings overflow -> NEITHER slot committed!)
    const envTight = await createVerifiedUnitEnv({ maxContextBytes: 2048 });
    try {
      commitValidScan(envTight);
      attachSemanticAndValidateSteps(envTight);
      envTight.ctx.updateStepRecord('step_semantic_review', (r) => {
        r.status = 'OK';
      });
      // Leave just enough normal budget for metadata (~170B) + a tiny margin, but NOT for oversized finding
      const remNormal = envTight.ctx.remainingNormalBudgetBytes;
      assert.ok(remNormal > 250, `Expected >250B remaining normal budget, got ${remNormal}`);
      assert.equal(envTight.ctx.reservePromptBudget(remNormal - 240).ok, true);

      const slotsBefore = { ...envTight.ctx.getBudgetSummary().slotBytes };
      const overflowRes = envTight.ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId: basename(envTight.projA),
        projectPath: envTight.projA,
        store: envTight.store,
        allowedRoots: [envTight.root],
        scanId: envTight.scanA.scanId,
        findings: [makeValidVerifiedFinding({ evidence: '电'.repeat(200) })],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      });
      assert.equal(overflowRes.ok, false);
      if (!overflowRes.ok) {
        assert.equal(overflowRes.code, 'CONTEXT_BUDGET_EXCEEDED');
        assert.equal(overflowRes.emergencyDiagnosticRecorded, true);
      }
      // BOTH validatedFindings and validatedFindingsMeta must be rolled back completely!
      const snapTight = envTight.ctx.getSnapshot();
      assert.equal('validatedFindings' in snapTight, false);
      assert.equal(snapTight.validatedFindingsMeta, undefined);
      const slotsAfter = envTight.ctx.getBudgetSummary().slotBytes;
      assert.equal(slotsAfter.validatedFindings, undefined);
      assert.equal(slotsAfter.validatedFindingsMeta, undefined);
      assert.equal(slotsAfter.deterministicFindings, slotsBefore.deterministicFindings);
      assert.equal(slotsAfter.scanMeta, slotsBefore.scanMeta);
      assertBudgetInvariants(envTight.ctx, 'C2-B-LLM-36-atomic-rollback');
    } finally {
      envTight.cleanup();
    }
  } finally {
    env.cleanup();
    envOther.cleanup();
    envNoStore.cleanup();
  }
});

test('C2-B-LLM-37 ~ C2-B-LLM-39: $context.candidateFindings enforces 9-point access guard, schema-adapts to deep-cloned raw[], and respects resolvedArgs budget', async () => {
  const env = await createVerifiedUnitEnv();
  const envOtherStore = await createVerifiedUnitEnv({ relDir: 'proj-other' });
  try {
    commitValidScan(env);
    const { stepValidate } = attachSemanticAndValidateSteps(env);
    const { ctx, stepsById, store, root, projA, scanA } = env;
    const projectId = basename(projA);

    // 1. Uncommitted candidateFindings -> rejected
    ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    const rUncommitted = ctx.resolveStepArgs({ step: stepValidate, stepsById, store, allowedRoots: [root] });
    assert.equal(rUncommitted.ok, false);
    if (!rUncommitted.ok) assert.equal(rUncommitted.code, 'INVALID_CONTEXT_REF');

    // 2. Empty candidateFindings [] -> rejected
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [],
      }).ok,
      true,
    );
    const rEmpty = ctx.resolveStepArgs({ step: stepValidate, stepsById, store, allowedRoots: [root] });
    assert.equal(rEmpty.ok, false);
    if (!rEmpty.ok) assert.equal(rEmpty.code, 'INVALID_CONTEXT_REF');

    // Commit valid non-empty candidates
    const cand1 = makeValidCandidateFinding();
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [cand1],
      }).ok,
      true,
    );

    // 3. Valid step_validate_findings resolves $context.candidateFindings -> deep-cloned candidate.raw[]
    const rValid = ctx.resolveStepArgs({ step: stepValidate, stepsById, store, allowedRoots: [root] });
    assert.equal(rValid.ok, true);
    if (rValid.ok) {
      assert.equal(rValid.args.scanId, scanA.scanId);
      assert.ok(Array.isArray(rValid.args.findings));
      const findingsArg = rValid.args.findings as Array<Record<string, unknown>>;
      assert.equal(findingsArg.length, 1);
      assert.deepEqual(findingsArg[0], cand1.raw);
      // Wrapper fields MUST NOT leak into validate_findings args
      assert.equal('trustLabel' in findingsArg[0], false);
      assert.equal('sourceStepId' in findingsArg[0], false);
      assert.equal('provenance' in findingsArg[0], false);

      // Mutating returned args must NOT mutate Context internal state
      (findingsArg[0] as Record<string, unknown>).title = 'MUTATED_IN_CALLER';
      ((findingsArg[0] as Record<string, unknown>).designators as string[]).push('U999');
      findingsArg.push({ forged: true });
      const snapCheck = ctx.getSnapshot();
      assert.equal(snapCheck.candidateFindings.length, 1);
      assert.equal(snapCheck.candidateFindings[0].raw.title, cand1.raw.title);
      assert.deepEqual(snapCheck.candidateFindings[0].raw.designators, ['U1']);
    }
    assert.ok((ctx.getBudgetSummary().slotBytes.resolvedArgs ?? 0) > 0);
    assertBudgetInvariants(ctx, 'C2-B-LLM-37-ok');

    // 4. Reject ordinary tool (inspect_project), wrong stepId, unlocked step, llm_optional step
    const deniedSteps: Array<{ label: string; step: PlanStep }> = [
      {
        label: 'ordinary tool inspect_project',
        step: {
          ...stepValidate,
          stepId: 'step_inspect',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
        },
      },
      {
        label: 'wrong stepId with validate_findings tool',
        step: {
          ...stepValidate,
          stepId: 'opt_validate_alias',
        },
      },
      {
        label: 'step_validate_findings with wrong toolName',
        step: {
          ...stepValidate,
          toolName: 'query_datasheet',
          allowedTools: ['query_datasheet'],
        },
      },
      {
        label: 'unlocked step_validate_findings',
        step: {
          ...stepValidate,
          locked: false,
        },
      },
      {
        label: 'llm_optional step_validate_findings',
        step: {
          ...stepValidate,
          origin: 'llm_optional',
        },
      },
      {
        label: 'interpolated $context.candidateFindings',
        step: {
          ...stepValidate,
          argsTemplate: { scanId: '$context.scanId', findings: 'prefix-$context.candidateFindings' },
        },
      },
    ];
    for (const { label, step } of deniedSteps) {
      const localMap = new Map(stepsById);
      localMap.set(step.stepId, step);
      const r = ctx.resolveStepArgs({ step, stepsById: localMap, store, allowedRoots: [root] });
      assert.equal(r.ok, false, `Must reject ${label}`);
      if (!r.ok) assert.equal(r.code, 'INVALID_CONTEXT_REF');
    }

    // 5. Reject when step_semantic_review is NOT a DAG ancestor
    const nonAncestorValidate: PlanStep = {
      ...stepValidate,
      dependsOn: ['step_scan'],
    };
    const mapWithoutSemanticEdge = new Map(stepsById);
    mapWithoutSemanticEdge.set('step_validate_findings', nonAncestorValidate);
    const rNoAncestor = ctx.resolveStepArgs({
      step: nonAncestorValidate,
      stepsById: mapWithoutSemanticEdge,
      store,
      allowedRoots: [root],
    });
    assert.equal(rNoAncestor.ok, false);
    if (!rNoAncestor.ok) assert.equal(rNoAncestor.code, 'INVALID_CONTEXT_REF');

    // 6. Reject when step_semantic_review status !== 'OK'
    for (const badStatus of ['PENDING', 'ERROR', 'DEGRADED', 'SKIPPED', 'HALTED', 'REJECTED'] as const) {
      ctx.updateStepRecord('step_semantic_review', (r) => {
        r.status = badStatus;
      });
      const rBadSem = ctx.resolveStepArgs({ step: stepValidate, stepsById, store, allowedRoots: [root] });
      assert.equal(rBadSem.ok, false, `Must reject when step_semantic_review is ${badStatus}`);
      if (!rBadSem.ok) assert.equal(rBadSem.code, 'INVALID_CONTEXT_REF');
    }
    ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });

    // 7. Reject when persisted scanId verification fails (wrong store)
    const rBadStore = ctx.resolveStepArgs({
      step: stepValidate,
      stepsById,
      store: envOtherStore.store,
      allowedRoots: [root, envOtherStore.root],
    });
    assert.equal(rBadStore.ok, false);
    if (!rBadStore.ok) assert.equal(rBadStore.code, 'INVALID_CONTEXT_REF');

    // 8. Reject when scanId is not verified (#scanVerified === false)
    const envUnverified = await createVerifiedUnitEnv();
    try {
      const { stepValidate: svUnver } = attachSemanticAndValidateSteps(envUnverified);
      envUnverified.ctx.updateStepRecord('step_semantic_review', (r) => {
        r.status = 'OK';
      });
      assert.equal(
        envUnverified.ctx.commitCandidateFindings({
          stepId: 'step_semantic_review',
          projectId: basename(envUnverified.projA),
          projectPath: envUnverified.projA,
          allowedRoots: [envUnverified.root],
          candidates: [makeValidCandidateFinding()],
        }).ok,
        true,
      );
      const rUnver = envUnverified.ctx.resolveStepArgs({
        step: { ...svUnver, argsTemplate: { findings: '$context.candidateFindings' } },
        stepsById: envUnverified.stepsById,
        store: envUnverified.store,
        allowedRoots: [envUnverified.root],
      });
      assert.equal(rUnver.ok, false);
      if (!rUnver.ok) assert.equal(rUnver.code, 'INVALID_CONTEXT_REF');
    } finally {
      envUnverified.cleanup();
    }

    // 9. Reject with CONTEXT_BUDGET_EXCEEDED when expanded candidateFindings overflows resolvedArgs budget
    const envBudget = await createVerifiedUnitEnv({ maxContextBytes: 4096 });
    try {
      commitValidScan(envBudget);
      const { stepValidate: svBudget } = attachSemanticAndValidateSteps(envBudget);
      envBudget.ctx.updateStepRecord('step_semantic_review', (r) => {
        r.status = 'OK';
      });
      assert.equal(
        envBudget.ctx.commitCandidateFindings({
          stepId: 'step_semantic_review',
          projectId: basename(envBudget.projA),
          projectPath: envBudget.projA,
          allowedRoots: [envBudget.root],
          candidates: [makeValidCandidateFinding({ raw: { evidence: 'A'.repeat(600) } })],
        }).ok,
        true,
      );
      // Leave room for the small argsTemplate (~65B) but NOT for the expanded ~750B candidate raw payload
      const remNormal = envBudget.ctx.remainingNormalBudgetBytes;
      assert.equal(envBudget.ctx.reservePromptBudget(remNormal - 200).ok, true);

      const resolvedBytesBefore = envBudget.ctx.getBudgetSummary().slotBytes.resolvedArgs;
      const rOver = envBudget.ctx.resolveStepArgs({
        step: svBudget,
        stepsById: envBudget.stepsById,
        store: envBudget.store,
        allowedRoots: [envBudget.root],
      });
      assert.equal(rOver.ok, false);
      if (!rOver.ok) {
        assert.equal(rOver.code, 'CONTEXT_BUDGET_EXCEEDED');
        assert.equal(rOver.emergencyDiagnosticRecorded, true);
      }
      assert.equal(envBudget.ctx.getBudgetSummary().slotBytes.resolvedArgs, resolvedBytesBefore);
      assertBudgetInvariants(envBudget.ctx, 'C2-B-LLM-39-resolvedArgs-overflow');
    } finally {
      envBudget.cleanup();
    }
  } finally {
    env.cleanup();
    envOtherStore.cleanup();
  }
});

test('C2-B-LLM-40 ~ C2-B-LLM-42: enforces budget invariants, emergency reserve protection, atomic candidate rollback, and reservePromptBudget diagnostics & release', async () => {
  const env = await createVerifiedUnitEnv({ maxContextBytes: 4096 });
  const envTiny = await createVerifiedUnitEnv({ maxContextBytes: 768 });
  try {
    commitValidScan(env);
    attachSemanticAndValidateSteps(env);
    env.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    const { ctx, projA, root, store, scanA } = env;
    const projectId = basename(projA);
    const reserve = ctx.emergencyDiagnosticReserveBytes;
    assert.equal(reserve, DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES);

    // 1. reservePromptBudget validates non-negative finite integers
    for (const bad of [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const r = ctx.reservePromptBudget(bad);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, 'INVALID_CONTEXT_DATA');
    }
    assertBudgetInvariants(ctx, 'C2-B-LLM-40-invalid-prompt-inputs');

    // 2. Normal prompt reservation & clean release via reservePromptBudget(0)
    const beforeReserveBytes = ctx.estimatedBytes;
    assert.equal(ctx.reservePromptBudget(256).ok, true);
    assert.equal(ctx.getBudgetSummary().slotBytes.promptReserved, 256);
    assert.equal(ctx.estimatedBytes, beforeReserveBytes + 256);
    assertBudgetInvariants(ctx, 'C2-B-LLM-40-reserve-256');

    assert.equal(ctx.reservePromptBudget(0).ok, true);
    assert.equal(ctx.getBudgetSummary().slotBytes.promptReserved, undefined);
    assert.equal(ctx.estimatedBytes, beforeReserveBytes);
    assertBudgetInvariants(ctx, 'C2-B-LLM-40-release-0');

    // 3. Normal commit + replacement deducts old bytes cleanly
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [makeValidCandidateFinding()],
      }).ok,
      true,
    );
    const candBytes1 = ctx.getBudgetSummary().slotBytes.candidateFindings ?? 0;
    assert.ok(candBytes1 > 0);
    assertBudgetInvariants(ctx, 'C2-B-LLM-40-cand1');

    // Identical replacement must NOT double-count
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [makeValidCandidateFinding()],
      }).ok,
      true,
    );
    assert.equal(ctx.getBudgetSummary().slotBytes.candidateFindings, candBytes1);
    assertBudgetInvariants(ctx, 'C2-B-LLM-40-cand-replace');

    // 4. Exhaust normal pool completely -> emergency reserve stays 100% untouched;
    //    reservePromptBudget overflow & commitCandidateFindings overflow both fail atomically
    //    and record bounded emergency diagnostics with emergencyDiagnosticRecorded=true
    const remToFill = ctx.remainingNormalBudgetBytes;
    assert.equal(ctx.reservePromptBudget(remToFill).ok, true);
    assert.equal(ctx.remainingNormalBudgetBytes, 0);
    assert.equal(ctx.remainingEmergencyDiagnosticBytes, reserve);

    const promptOver = ctx.reservePromptBudget(remToFill + 1);
    assert.equal(promptOver.ok, false);
    if (!promptOver.ok) {
      assert.equal(promptOver.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(promptOver.slot, 'promptReserved');
      assert.equal(promptOver.emergencyDiagnosticRecorded, true);
    }
    assert.equal(ctx.getBudgetSummary().slotBytes.promptReserved, remToFill, 'Failed reservePromptBudget must preserve prior reservation');
    assert.ok(
      (ctx.getSnapshot().budgetOverflowDiagnostics ?? []).some((d) => d.slot === 'promptReserved'),
      'Over-budget reservePromptBudget must record bounded emergency diagnostic',
    );
    assertBudgetInvariants(ctx, 'C2-B-LLM-41-prompt-overflow');

    const candBeforeOver = ctx.getSnapshot().candidateFindings;
    const candOver = ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId,
      projectPath: projA,
      allowedRoots: [root],
      candidates: [makeValidCandidateFinding({ raw: { evidence: 'X'.repeat(500) } })],
    });
    assert.equal(candOver.ok, false);
    if (!candOver.ok) {
      assert.equal(candOver.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(candOver.slot, 'candidateFindings');
      assert.equal(candOver.emergencyDiagnosticRecorded, true);
    }
    // Original candidateFindings & deterministicFindings remain 100% untouched after atomic rollback
    assert.deepEqual(ctx.getSnapshot().candidateFindings, candBeforeOver);
    assert.equal(ctx.getBudgetSummary().slotBytes.candidateFindings, candBytes1);
    assertBudgetInvariants(ctx, 'C2-B-LLM-41-cand-overflow');

    // Release promptReserved(0) -> now validatedFindings fits cleanly
    assert.equal(ctx.reservePromptBudget(0).ok, true);
    assert.equal(
      ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId,
        projectPath: projA,
        store,
        allowedRoots: [root],
        scanId: scanA.scanId,
        findings: [makeValidVerifiedFinding()],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      }).ok,
      true,
    );
    assertBudgetInvariants(ctx, 'C2-B-LLM-42-post-release-commit');

    // 5. Tiny budget (< 1024B, emergencyDiagnosticReserveBytes === 0): when fully exhausted,
    //    reservePromptBudget and commitCandidateFindings explicitly report emergencyDiagnosticRecorded=false
    assert.equal(envTiny.ctx.emergencyDiagnosticReserveBytes, 0);
    const tinyRem = envTiny.ctx.remainingNormalBudgetBytes;
    assert.equal(envTiny.ctx.reservePromptBudget(tinyRem).ok, true);
    assert.equal(envTiny.ctx.remainingBudgetBytes, 0);

    const tinyPromptOver = envTiny.ctx.reservePromptBudget(tinyRem + 10);
    assert.equal(tinyPromptOver.ok, false);
    if (!tinyPromptOver.ok) {
      assert.equal(tinyPromptOver.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(tinyPromptOver.emergencyDiagnosticRecorded, false);
      assert.ok(tinyPromptOver.emergencyDiagnosticError && tinyPromptOver.emergencyDiagnosticError.length > 0);
    }
    const tinyCandOver = envTiny.ctx.commitCandidateFindings({
      stepId: 'step_semantic_review',
      projectId: basename(envTiny.projA),
      projectPath: envTiny.projA,
      allowedRoots: [envTiny.root],
      candidates: [makeValidCandidateFinding()],
    });
    assert.equal(tinyCandOver.ok, false);
    if (!tinyCandOver.ok) {
      assert.equal(tinyCandOver.code, 'CONTEXT_BUDGET_EXCEEDED');
      assert.equal(tinyCandOver.emergencyDiagnosticRecorded, false);
      assert.ok(tinyCandOver.emergencyDiagnosticError && tinyCandOver.emergencyDiagnosticError.length > 0);
    }
    assertBudgetInvariants(envTiny.ctx, 'C2-B-LLM-42-tiny-exhausted');
  } finally {
    env.cleanup();
    envTiny.cleanup();
  }
});

// ============================================================================
// H. Phase 1.2 Context Engine Security Hardening (P1-1, P1-2, P2)
// ============================================================================

test('C2-B-LLM-P12-01 ~ C2-B-LLM-P12-03 (P1-1): enforces Context-bound WorkflowStore trust chain across commitScanResult, commitValidatedFindings, resolveScanIdRef, and resolveCandidateFindingsRef', async () => {
  const envNoStore = await createVerifiedUnitEnv({ bindStore: false });
  const envBound = await createVerifiedUnitEnv();
  const rootExtra = mkdtempSync(join(tmpdir(), 'ohmwatch-p12-store-'));
  try {
    const projectIdNoStore = basename(envNoStore.projA);
    const projectIdBound = basename(envBound.projA);

    // Fake store duck-typing getScan() returning a seemingly valid same-project ScanRecord
    const fakeStoreForNoStore = {
      getScan: (id: string) => (id === envNoStore.scanA.scanId ? envNoStore.scanA : undefined),
    } as unknown as WorkflowStore;

    // P1-1-A: Unbound Context MUST reject fakeStore (and even an unbound real WorkflowStore)
    attachSemanticAndValidateSteps(envNoStore);
    envNoStore.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });
    envNoStore.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    for (const candidateStore of [fakeStoreForNoStore, envNoStore.store]) {
      const rScan = envNoStore.ctx.commitScanResult({
        stepId: 'step_scan',
        projectId: projectIdNoStore,
        projectPath: envNoStore.projA,
        store: candidateStore,
        allowedRoots: [envNoStore.root],
        scanId: envNoStore.scanA.scanId,
        sourceHash: envNoStore.scanA.sourceHash,
        deterministicFindings: [],
        verifiedScanRecord: envNoStore.scanA,
      });
      assert.equal(rScan.ok, false, 'Unbound Context must fail-closed on commitScanResult even with injected store');
      if (!rScan.ok) assert.equal(rScan.code, 'CROSS_PROJECT_DENIED');
      assert.equal(envNoStore.ctx.scanVerified, false);

      const rVal = envNoStore.ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId: projectIdNoStore,
        projectPath: envNoStore.projA,
        store: candidateStore,
        allowedRoots: [envNoStore.root],
        scanId: envNoStore.scanA.scanId,
        findings: [makeValidVerifiedFinding()],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      });
      assert.equal(rVal.ok, false, 'Unbound Context must fail-closed on commitValidatedFindings even with injected store');
      if (!rVal.ok) assert.equal(rVal.code, 'CROSS_PROJECT_DENIED');
      assert.equal('validatedFindings' in envNoStore.ctx.getSnapshot(), false);
      assert.equal(envNoStore.ctx.getSnapshot().validatedFindingsMeta, undefined);
    }

    // Also reject a Context constructed with a plain duck-typed fakeStore (not instanceof WorkflowStore)
    const fakeBoundCtx = createInternalExecutionContext({
      taskId: 'task_fake_bound',
      planId: 'plan_fake_bound',
      planDigest: 'digest_fake_bound',
      authorizedProjectId: projectIdBound,
      authorizedProjectPath: envBound.projA,
      providerAvailable: false,
      trustedExplicitFixPlanRequested: false,
      startedAt: '2026-12-06T00:00:00.000Z',
      deadline: Date.now() + 60_000,
      store: {
        getScan: (id: string) => (id === envBound.scanA.scanId ? envBound.scanA : undefined),
      } as unknown as WorkflowStore,
      allowedRoots: [envBound.root],
    });
    const rFakeBound = fakeBoundCtx.commitScanResult({
      stepId: 'step_scan',
      projectId: projectIdBound,
      projectPath: envBound.projA,
      allowedRoots: [envBound.root],
      scanId: envBound.scanA.scanId,
      sourceHash: envBound.scanA.sourceHash,
      deterministicFindings: [],
      verifiedScanRecord: envBound.scanA,
    });
    assert.equal(rFakeBound.ok, false, 'Non-WorkflowStore duck-typed bound store must fail-closed');
    if (!rFakeBound.ok) assert.equal(rFakeBound.code, 'CROSS_PROJECT_DENIED');

    // P1-1-B: Bound Context with real store MUST reject different fakeStore AND different WorkflowStore instance
    //         even when they return the exact same scanId and project identity
    const fakeStoreForBound = {
      getScan: (id: string) => (id === envBound.scanA.scanId ? envBound.scanA : undefined),
    } as unknown as WorkflowStore;
    const clonedRealStore = new WorkflowStore(join(rootExtra, 'cloned-state'));
    clonedRealStore.saveScan(envBound.scanA);

    const { stepValidate } = attachSemanticAndValidateSteps(envBound);

    for (const substitutedStore of [fakeStoreForBound, clonedRealStore]) {
      const rSubScan = envBound.ctx.commitScanResult({
        stepId: 'step_scan',
        projectId: projectIdBound,
        projectPath: envBound.projA,
        store: substitutedStore,
        allowedRoots: [envBound.root],
        scanId: envBound.scanA.scanId,
        sourceHash: envBound.scanA.sourceHash,
        deterministicFindings: [],
        verifiedScanRecord: envBound.scanA,
      });
      assert.equal(rSubScan.ok, false, 'commitScanResult must reject substituted store');
      if (!rSubScan.ok) assert.equal(rSubScan.code, 'CROSS_PROJECT_DENIED');
    }

    // Commit legitimately with bound store so we can test resolveScanIdRef, resolveCandidateFindingsRef, commitValidatedFindings
    commitValidScan(envBound);
    envBound.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    assert.equal(
      envBound.ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId: projectIdBound,
        projectPath: envBound.projA,
        allowedRoots: [envBound.root],
        candidates: [makeValidCandidateFinding()],
      }).ok,
      true,
    );

    for (const substitutedStore of [fakeStoreForBound, clonedRealStore]) {
      const rSubScanRef = envBound.ctx.resolveStepArgs({
        step: envBound.stepInspect,
        stepsById: envBound.stepsById,
        store: substitutedStore,
        allowedRoots: [envBound.root],
      });
      assert.equal(rSubScanRef.ok, false, 'resolveScanIdRef must reject substituted store');
      if (!rSubScanRef.ok) assert.equal(rSubScanRef.code, 'INVALID_CONTEXT_REF');

      const rSubCandRef = envBound.ctx.resolveStepArgs({
        step: stepValidate,
        stepsById: envBound.stepsById,
        store: substitutedStore,
        allowedRoots: [envBound.root],
      });
      assert.equal(rSubCandRef.ok, false, 'resolveCandidateFindingsRef must reject substituted store');
      if (!rSubCandRef.ok) assert.equal(rSubCandRef.code, 'INVALID_CONTEXT_REF');

      const rSubVal = envBound.ctx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId: projectIdBound,
        projectPath: envBound.projA,
        store: substitutedStore,
        allowedRoots: [envBound.root],
        scanId: envBound.scanA.scanId,
        findings: [makeValidVerifiedFinding()],
        stats: {
          rawItemCount: 1,
          validatedCount: 1,
          hallucinationDroppedCount: 0,
          unrelatedNetDroppedCount: 0,
          duplicateDroppedCount: 0,
        },
      });
      assert.equal(rSubVal.ok, false, 'commitValidatedFindings must reject substituted store');
      if (!rSubVal.ok) assert.equal(rSubVal.code, 'CROSS_PROJECT_DENIED');
      assert.equal('validatedFindings' in envBound.ctx.getSnapshot(), false);
      assert.equal(envBound.ctx.getSnapshot().validatedFindingsMeta, undefined);
    }

    // P1-1-C: Using the real bound store (passed explicitly OR omitted) succeeds end-to-end
    const rOkScanRef = envBound.ctx.resolveStepArgs({
      step: envBound.stepInspect,
      stepsById: envBound.stepsById,
      store: envBound.store,
      allowedRoots: [envBound.root],
    });
    assert.equal(rOkScanRef.ok, true);

    const rOkCandRefOmittedStore = envBound.ctx.resolveStepArgs({
      step: stepValidate,
      stepsById: envBound.stepsById,
      allowedRoots: [envBound.root],
    });
    assert.equal(rOkCandRefOmittedStore.ok, true);

    const rOkVal = envBound.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId: projectIdBound,
      projectPath: envBound.projA,
      store: envBound.store,
      allowedRoots: [envBound.root],
      scanId: envBound.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rOkVal.ok, true);
    assert.equal(envBound.ctx.getSnapshot().validatedFindings?.length, 1);
    assertBudgetInvariants(envBound.ctx, 'C2-B-LLM-P12-01..03');
  } finally {
    envNoStore.cleanup();
    envBound.cleanup();
    rmSync(rootExtra, { recursive: true, force: true });
  }
});

test('C2-B-LLM-P12-04 ~ C2-B-LLM-P12-08 (P1-2): commitValidatedFindings enforces current verified scanId, step_scan OK, and atomic uncommitted state on failure', async () => {
  const envUncommittedScan = await createVerifiedUnitEnv();
  const envCurrent = await createVerifiedUnitEnv();
  try {
    // Helper to assert BOTH validatedFindings & validatedFindingsMeta remain completely uncommitted
    const assertValidatedUncommitted = (ctx: TrustedExecutionContext, label: string) => {
      const snap = ctx.getSnapshot();
      assert.equal('validatedFindings' in snap, false, `${label}: validatedFindings must remain uncommitted`);
      assert.equal(snap.validatedFindings, undefined, `${label}: validatedFindings must be undefined`);
      assert.equal(snap.validatedFindingsMeta, undefined, `${label}: validatedFindingsMeta must be undefined`);
      const slots = ctx.getBudgetSummary().slotBytes;
      assert.equal(slots.validatedFindings, undefined, `${label}: slotBytes.validatedFindings must be absent`);
      assert.equal(slots.validatedFindingsMeta, undefined, `${label}: slotBytes.validatedFindingsMeta must be absent`);
    };

    // P1-2-A: Context NEVER called commitScanResult(), even though real WorkflowStore holds historical scan of same project
    attachSemanticAndValidateSteps(envUncommittedScan);
    envUncommittedScan.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    const rNoCommitScan1 = envUncommittedScan.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId: basename(envUncommittedScan.projA),
      projectPath: envUncommittedScan.projA,
      store: envUncommittedScan.store,
      allowedRoots: [envUncommittedScan.root],
      scanId: envUncommittedScan.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rNoCommitScan1.ok, false, 'Must fail when commitScanResult() was never called (step_scan PENDING)');
    if (!rNoCommitScan1.ok) assert.equal(rNoCommitScan1.code, 'FORBIDDEN_CONTEXT_WRITE');
    assertValidatedUncommitted(envUncommittedScan.ctx, 'P1-2-A-pending-scan');

    // Even if step_scan is manually set OK without commitScanResult (#scanVerified === false), must STILL fail
    envUncommittedScan.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });
    const rNoCommitScan2 = envUncommittedScan.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId: basename(envUncommittedScan.projA),
      projectPath: envUncommittedScan.projA,
      store: envUncommittedScan.store,
      allowedRoots: [envUncommittedScan.root],
      scanId: envUncommittedScan.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rNoCommitScan2.ok, false, 'Must fail when #scanVerified === false despite step_scan OK');
    if (!rNoCommitScan2.ok) assert.equal(rNoCommitScan2.code, 'FORBIDDEN_CONTEXT_WRITE');
    assertValidatedUncommitted(envUncommittedScan.ctx, 'P1-2-A-unverified-scan');

    // Create a second historical scan (SCAN-B) for the SAME project in the SAME store, plus a cross-project scan in the SAME store
    const projectId = basename(envCurrent.projA);
    const scanBRes = await executeScan({
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      snapshotProvider: async () => makeSnapshot(projectId),
    });
    assert.notEqual(scanBRes.scanId, envCurrent.scanA.scanId);

    const otherProjDir = makeProjectFixture(envCurrent.root, 'proj-other-same-store');
    const scanOtherProjRes = await executeScan({
      projectPath: otherProjDir,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      snapshotProvider: async () => makeSnapshot('proj-other-same-store'),
    });

    // Commit SCAN-A on envCurrent, attach semantic/validate steps
    commitValidScan(envCurrent);
    attachSemanticAndValidateSteps(envCurrent);
    envCurrent.ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });

    // Also verify step_scan !== 'OK' fails closed even after commitScanResult()
    envCurrent.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'ERROR';
    });
    const rScanStepNotOk = envCurrent.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      scanId: envCurrent.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rScanStepNotOk.ok, false);
    if (!rScanStepNotOk.ok) assert.equal(rScanStepNotOk.code, 'FORBIDDEN_CONTEXT_WRITE');
    assertValidatedUncommitted(envCurrent.ctx, 'P1-2-step_scan-not-ok');

    envCurrent.ctx.updateStepRecord('step_scan', (r) => {
      r.status = 'OK';
    });

    // P1-2-B: Verified SCAN-A, passing historical SCAN-B of same project in same store -> MUST FAIL
    const rHistoricalScanB = envCurrent.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      scanId: scanBRes.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rHistoricalScanB.ok, false, 'Must reject historical SCAN-B when current scan is SCAN-A');
    if (!rHistoricalScanB.ok) assert.equal(rHistoricalScanB.code, 'CROSS_PROJECT_DENIED');
    assertValidatedUncommitted(envCurrent.ctx, 'P1-2-B-historical-scanB');

    // Whitespace-padded current scanId must also be rejected (strict params.scanId === this.#scanId)
    const rPaddedScanId = envCurrent.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      scanId: ` ${envCurrent.scanA.scanId} `,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rPaddedScanId.ok, false);
    if (!rPaddedScanId.ok) assert.equal(rPaddedScanId.code, 'CROSS_PROJECT_DENIED');
    assertValidatedUncommitted(envCurrent.ctx, 'P1-2-B-padded-scanId');

    // P1-2-C: Verified SCAN-A, passing other-project scanId from same store -> MUST FAIL
    const rOtherProjectScan = envCurrent.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      scanId: scanOtherProjRes.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rOtherProjectScan.ok, false, 'Must reject cross-project scanId');
    if (!rOtherProjectScan.ok) assert.equal(rOtherProjectScan.code, 'CROSS_PROJECT_DENIED');
    assertValidatedUncommitted(envCurrent.ctx, 'P1-2-C-other-project');

    // P1-2-D: Current SCAN-A valid + step_scan OK + step_semantic_review OK -> SUCCEEDS
    const rCurrentOk = envCurrent.ctx.commitValidatedFindings({
      stepId: 'step_validate_findings',
      projectId,
      projectPath: envCurrent.projA,
      store: envCurrent.store,
      allowedRoots: [envCurrent.root],
      scanId: envCurrent.scanA.scanId,
      findings: [makeValidVerifiedFinding()],
      stats: {
        rawItemCount: 1,
        validatedCount: 1,
        hallucinationDroppedCount: 0,
        unrelatedNetDroppedCount: 0,
        duplicateDroppedCount: 0,
      },
    });
    assert.equal(rCurrentOk.ok, true);
    const snapOk = envCurrent.ctx.getSnapshot();
    assert.equal(snapOk.validatedFindings?.length, 1);
    assert.equal(snapOk.validatedFindingsMeta?.scanId, envCurrent.scanA.scanId);
    assertBudgetInvariants(envCurrent.ctx, 'C2-B-LLM-P12-04..08');
  } finally {
    envUncommittedScan.cleanup();
    envCurrent.cleanup();
  }
});

test('C2-B-LLM-P12-09 ~ C2-B-LLM-P12-15 (P2): restricts $context.candidateFindings strictly to top-level argsTemplate.findings and rejects all alternate, nested, array, interpolated, or duplicate placements', async () => {
  const env = await createVerifiedUnitEnv();
  try {
    commitValidScan(env);
    const { stepValidate } = attachSemanticAndValidateSteps(env);
    const { ctx, stepsById, store, root, projA, scanA } = env;
    const projectId = basename(projA);

    ctx.updateStepRecord('step_semantic_review', (r) => {
      r.status = 'OK';
    });
    const cand = makeValidCandidateFinding();
    assert.equal(
      ctx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId,
        projectPath: projA,
        allowedRoots: [root],
        candidates: [cand],
      }).ok,
      true,
    );

    const resolvedSlotBefore = ctx.getBudgetSummary().slotBytes.resolvedArgs;

    // All 6 forbidden placements on an otherwise fully authorized step_validate_findings
    const forbiddenTemplates: Array<{ label: string; argsTemplate: Record<string, unknown> }> = [
      // 1. Other top-level key
      {
        label: 'other top-level key (items)',
        argsTemplate: { scanId: '$context.scanId', items: '$context.candidateFindings' },
      },
      {
        label: 'other top-level key (candidates)',
        argsTemplate: { scanId: '$context.scanId', candidates: '$context.candidateFindings' },
      },
      // 2. Nested object
      {
        label: 'nested object under findings',
        argsTemplate: { scanId: '$context.scanId', findings: { list: '$context.candidateFindings' } },
      },
      {
        label: 'nested object under wrapper.findings',
        argsTemplate: { scanId: '$context.scanId', wrapper: { findings: '$context.candidateFindings' } },
      },
      // 3. Nested array
      {
        label: 'nested 2D array under findings',
        argsTemplate: { scanId: '$context.scanId', findings: [['$context.candidateFindings']] },
      },
      // 4. Array element
      {
        label: 'array element under findings',
        argsTemplate: { scanId: '$context.scanId', findings: ['$context.candidateFindings'] },
      },
      // 5. String interpolation
      {
        label: 'string interpolation prefix',
        argsTemplate: { scanId: '$context.scanId', findings: 'prefix-$context.candidateFindings' },
      },
      {
        label: 'string interpolation whitespace',
        argsTemplate: { scanId: '$context.scanId', findings: ' $context.candidateFindings ' },
      },
      // 6. Duplicate occurrences across multiple argument positions
      {
        label: 'duplicate in findings and extra top-level key',
        argsTemplate: {
          scanId: '$context.scanId',
          findings: '$context.candidateFindings',
          extra: '$context.candidateFindings',
        },
      },
      {
        label: 'duplicate in scanId and findings',
        argsTemplate: {
          scanId: '$context.candidateFindings',
          findings: '$context.candidateFindings',
        },
      },
      {
        label: 'duplicate in findings and nested copy',
        argsTemplate: {
          scanId: '$context.scanId',
          findings: '$context.candidateFindings',
          nested: { copy: '$context.candidateFindings' },
        },
      },
    ];

    for (const { label, argsTemplate } of forbiddenTemplates) {
      const badStep: PlanStep = { ...stepValidate, argsTemplate };
      const localMap = new Map(stepsById);
      localMap.set('step_validate_findings', badStep);
      const r = ctx.resolveStepArgs({ step: badStep, stepsById: localMap, store, allowedRoots: [root] });
      assert.equal(r.ok, false, `Must reject $context.candidateFindings placement: ${label}`);
      if (!r.ok) assert.equal(r.code, 'INVALID_CONTEXT_REF');
    }
    assert.equal(
      ctx.getBudgetSummary().slotBytes.resolvedArgs,
      resolvedSlotBefore,
      'Rejected placements must not modify resolvedArgs ledger',
    );

    // Positive: canonical top-level { scanId: '$context.scanId', findings: '$context.candidateFindings' } succeeds
    const rOk = ctx.resolveStepArgs({ step: stepValidate, stepsById, store, allowedRoots: [root] });
    assert.equal(rOk.ok, true);
    if (rOk.ok) {
      assert.equal(rOk.args.scanId, scanA.scanId);
      assert.deepEqual(rOk.args.findings, [cand.raw]);
    }
    assertBudgetInvariants(ctx, 'C2-B-LLM-P12-09..15');
  } finally {
    env.cleanup();
  }
});
