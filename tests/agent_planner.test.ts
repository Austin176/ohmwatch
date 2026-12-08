// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authorizeValidatedPlanFixStep,
  buildDeterministicBaselineSteps,
  buildTrustedPlanEnvelope,
  createExecutionPlan,
  isExplicitFixPlanRequested,
  isOptionalLlmTool,
  listOptionalLlmTools,
  OPTIONAL_LLM_TOOLS,
  validateExecutionPlan,
  type ExecutionPlan,
  type PlanCondition,
  type PlanStep,
} from '../src/agent/planner.ts';
import {
  assertDescriptorSafe,
  defaultToolErrorMapper,
  evaluateToolCallPolicy,
  isLegacyDisabledFixTool,
  isProhibitedToolName,
  LEGACY_DISABLED_FIX_TOOLS,
  listLegacyDisabledFixTools,
  listProhibitedToolNames,
  PROHIBITED_TOOL_NAMES,
} from '../src/agent/policy.ts';
import { runBoundedAgent } from '../src/agent/runtime.ts';
import {
  DEFAULT_TOOL_REGISTRY,
  dispatchMcpTool,
  dispatchWhitelistedTool,
  isToolSafeToAutoRetry,
  MAX_DATASHEET_FACT_LCSC_IDS,
  MAX_DATASHEET_FACT_PIN_RULES,
  MAX_DATASHEET_FACT_SECTIONS,
  MAX_DATASHEET_FACTS,
  MAX_DATASHEET_QUERY_PART_NUMBERS,
  MAX_DATASHEET_SUMMARY_CHARS,
  MAX_DATASHEET_WARNING_CHARS,
  MAX_DATASHEET_WARNINGS,
  MAX_INSPECT_CONNECTIONS_PER_NET,
  MAX_INSPECT_COVERAGE_ITEMS,
  MAX_INSPECT_PINS_PER_COMPONENT,
  MCP_TOOL_DEFINITIONS,
  UnifiedToolRegistry,
} from '../src/agent/toolRegistry.ts';
import type { ToolDescriptor } from '../src/agent/types.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import type { TypedLlmProvider } from '../src/llm/provider.ts';
import { WorkflowStore } from '../src/security/approval.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

function makeStm32Snapshot(
  projectName: string,
  extraComponents = 0,
  extraNets = 0,
  options?: {
    extraPinsOnU1?: number;
    extraNetConnections?: number;
    includeUnknownPowerNet?: boolean;
    extraUnknownRailCount?: number;
  },
): ProjectSnapshot {
  const u1Pins = [
    { number: '1', name: 'VDD', net: options?.includeUnknownPowerNet ? 'V_SYS' : '3V3' },
    { number: '2', name: 'VSS', net: 'GND' },
    { number: '44', name: 'BOOT0', net: '' },
  ];
  for (let i = 0; i < (options?.extraPinsOnU1 ?? 0); i++) {
    u1Pins.push({ number: String(100 + i), name: `PA${i}`, net: `GPIO_${i}` });
  }

  const components: ProjectComponent[] = [
    {
      uniqueId: 'u_stm32',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: u1Pins,
    },
    {
      uniqueId: 'u_unknown',
      designator: 'U2',
      partNumber: 'UNLISTED-CUSTOM-ASIC-9999',
      displayName: 'Custom ASIC',
      pins: [{ number: '1', name: 'VDD', net: '3V3' }],
    },
  ];
  for (let i = 0; i < extraComponents; i++) {
    components.push({
      uniqueId: `r_${i}`,
      designator: `R${i + 1}`,
      partNumber: `RES-10K-${i}`,
      displayName: '10k',
      pins: [{ number: '1', name: '1', net: '3V3' }],
    });
  }
  for (let i = 0; i < (options?.extraUnknownRailCount ?? 0); i++) {
    components.push({
      uniqueId: `ic_unk_${i}`,
      designator: `U${10 + i}`,
      partNumber: `UNK-IC-${i}`,
      displayName: `UNK-IC-${i}`,
      pins: [{ number: '1', name: 'VDD', net: `V_UNKNOWN_RAIL_${String(i).padStart(2, '0')}` }],
    });
  }

  const gndPins = [{ uniqueId: 'u_stm32', designator: 'U1', pinNumber: '2', pinName: 'VSS' }];
  for (let i = 0; i < (options?.extraNetConnections ?? 0); i++) {
    gndPins.push({ uniqueId: `g_${i}`, designator: `C${i + 1}`, pinNumber: '2', pinName: 'GND' });
  }

  const nets: ProjectNet[] = [
    {
      name: options?.includeUnknownPowerNet ? 'V_SYS' : '3V3',
      pins: [{ uniqueId: 'u_stm32', designator: 'U1', pinNumber: '1', pinName: 'VDD' }],
    },
    { name: 'GND', pins: gndPins },
  ];
  for (let i = 0; i < extraNets; i++) {
    nets.push({ name: `SIG_${i}`, pins: [] });
  }

  return {
    projectName,
    capturedAt: '2026-12-06T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets,
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

test('P2-01: Planner generates complete deterministic STM32 audit plan, does NOT trigger plan_fix on advisory phrasing, and wires step_report dependencies', async () => {
  const adviceOnlyPlan = await createExecutionPlan({
    task: '全面检查当前 STM32 工程，分析电气隐患，核对 Datasheet，给出问题和安全修复建议',
    projectPath: 'examples/case2-mcu-board',
  });

  const auditStepIds = adviceOnlyPlan.steps.map((s) => s.stepId);
  assert.deepEqual(auditStepIds, [
    'step_scan',
    'step_inspect',
    'step_datasheet',
    'step_semantic_review',
    'step_validate_findings',
    'step_report',
  ]);
  assert.equal(adviceOnlyPlan.explicitFixPlanRequested, false);
  assert.ok(!auditStepIds.includes('step_plan_fix'), 'advisory repair suggestions must NOT trigger plan_fix');

  const scanStep = adviceOnlyPlan.steps.find((s) => s.stepId === 'step_scan')!;
  assert.equal(scanStep.retrySafety, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal(scanStep.idempotent, false, 'scan writes WorkflowStore and must NOT be auto-retried');

  const reportStep = adviceOnlyPlan.steps.find((s) => s.stepId === 'step_report')!;
  for (const dep of ['step_scan', 'step_inspect', 'step_datasheet', 'step_semantic_review', 'step_validate_findings']) {
    assert.ok(reportStep.dependsOn.includes(dep), `step_report must depend on ${dep}`);
  }

  const withFixTask = '全面检查当前 STM32 工程，核对 Datasheet 并生成安全修复计划';
  const withFixPlan = await createExecutionPlan({
    task: withFixTask,
    projectPath: 'examples/case2-mcu-board',
  });
  assert.equal(withFixPlan.explicitFixPlanRequested, true);
  assert.ok(
    withFixPlan.steps.some(
      (s) =>
        s.stepId === 'step_plan_fix' &&
        s.toolName === 'plan_fix' &&
        s.retrySafety === 'UNSAFE' &&
        s.idempotent === false,
    ),
  );
  const reportWithFix = withFixPlan.steps.find((s) => s.stepId === 'step_report')!;
  assert.ok(reportWithFix.dependsOn.includes('step_plan_fix'));

  const validation = validateExecutionPlan(withFixPlan, {
    envelope: buildTrustedPlanEnvelope({
      task: withFixPlan.task,
      projectPath: withFixPlan.projectPath,
      explicitFixPlanRequested: true,
    }),
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.topologicalOrder[validation.topologicalOrder.length - 1], 'step_report');
});

test('P2-02: PlanValidator rejects forbidden tools, MCP-only tools, unknown tools, and unrequested plan_fix', async () => {
  const task = '检查 STM32 工程电气隐患';
  const projectPath = 'examples/case2-mcu-board';
  const basePlan = await createExecutionPlan({ task, projectPath });
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, explicitFixPlanRequested: false });

  for (const badTool of ['shell', 'exec', 'approve', 'apply', 'fix']) {
    const mutated: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'step_bad',
          title: 'Bad tool',
          goal: 'Attempt forbidden tool',
          kind: 'tool',
          toolName: badTool,
          allowedTools: [badTool],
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
          dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_bad'],
        },
      ],
    };
    const res = validateExecutionPlan(mutated, { envelope });
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'FORBIDDEN_TOOL'));
  }

  for (const unauthTool of ['doctor', 'ohmwatch_doctor', 'report', 'nonexistent_tool']) {
    const mutated: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: 'step_unauth',
          title: 'Unauthorized tool',
          goal: 'Attempt non-agent tool',
          kind: 'tool',
          toolName: unauthTool,
          allowedTools: [unauthTool],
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
          dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_unauth'],
        },
      ],
    };
    const res = validateExecutionPlan(mutated, { envelope });
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'UNKNOWN_OR_UNAUTHORIZED_TOOL'));
  }

  const unrequestedFix: ExecutionPlan = {
    ...basePlan,
    explicitFixPlanRequested: false,
    steps: [
      ...basePlan.steps.slice(0, -1),
      {
        stepId: 'step_sneaky_fix',
        title: 'Sneaky plan_fix',
        goal: 'Try to create FixPlan without explicit request',
        kind: 'tool',
        toolName: 'plan_fix',
        allowedTools: ['plan_fix'],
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
        dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'step_sneaky_fix'],
      },
    ],
  };
  const fixRes = validateExecutionPlan(unrequestedFix, { envelope });
  assert.equal(fixRes.valid, false);
  assert.ok(fixRes.issues.some((i) => i.code === 'UNREQUESTED_FIX_PLAN'));
  assert.ok(fixRes.issues.some((i) => i.code === 'OPTIONAL_TOOL_NOT_ALLOWED'));
});

test('P2-03: PlanValidator rejects DAG cycles, duplicate stepIds, non-declarative conditions, non-ancestor step conditions, and premature step_report', async () => {
  const task = '检查 STM32 工程';
  const projectPath = 'examples/case2-mcu-board';
  const basePlan = await createExecutionPlan({ task, projectPath });
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, explicitFixPlanRequested: false });

  const cyclic: ExecutionPlan = {
    ...basePlan,
    steps: [
      ...basePlan.steps.slice(0, -1),
      {
        stepId: 'opt_a',
        title: 'A',
        goal: 'A',
        kind: 'tool',
        toolName: 'query_datasheet',
        allowedTools: ['query_datasheet'],
        dependsOn: ['step_scan', 'opt_b'],
        condition: { type: 'has_scan_id' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: false,
        origin: 'llm_optional',
      },
      {
        stepId: 'opt_b',
        title: 'B',
        goal: 'B',
        kind: 'tool',
        toolName: 'query_datasheet',
        allowedTools: ['query_datasheet'],
        dependsOn: ['opt_a'],
        condition: { type: 'has_scan_id' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: false,
        origin: 'llm_optional',
      },
      {
        ...basePlan.steps[basePlan.steps.length - 1],
        dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'opt_a', 'opt_b'],
      },
    ],
  };
  assert.ok(validateExecutionPlan(cyclic, { envelope }).issues.some((i) => i.code === 'CYCLE_DETECTED'));

  const dup: ExecutionPlan = {
    ...basePlan,
    steps: [...basePlan.steps, { ...basePlan.steps[0] }],
  };
  assert.ok(validateExecutionPlan(dup, { envelope }).issues.some((i) => i.code === 'DUPLICATE_STEP_ID'));

  const badCond: ExecutionPlan = {
    ...basePlan,
    steps: basePlan.steps.map((s) =>
      s.stepId === 'step_inspect'
        ? { ...s, condition: { type: 'js_expr', code: 'process.exit(1)' } as unknown as PlanCondition }
        : s,
    ),
  };
  assert.ok(validateExecutionPlan(badCond, { envelope }).issues.some((i) => i.code === 'INVALID_CONDITION'));

  const badAncestorCond: ExecutionPlan = {
    ...basePlan,
    steps: [
      ...basePlan.steps.slice(0, -1),
      {
        stepId: 'opt_non_ancestor_cond',
        title: 'Check non-ancestor condition',
        goal: 'References step_validate_findings without depending on it',
        kind: 'tool',
        toolName: 'explain',
        allowedTools: ['explain'],
        dependsOn: ['step_scan'],
        condition: { type: 'step_succeeded', stepId: 'step_validate_findings' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: false,
        origin: 'llm_optional',
      },
      {
        ...basePlan.steps[basePlan.steps.length - 1],
        dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'opt_non_ancestor_cond'],
      },
    ],
  };
  assert.ok(validateExecutionPlan(badAncestorCond, { envelope }).issues.some((i) => i.code === 'INVALID_CONDITION'));

  const validAncestorCond: ExecutionPlan = {
    ...basePlan,
    steps: [
      ...basePlan.steps.slice(0, -1),
      {
        stepId: 'opt_valid_ancestor_cond',
        title: 'Valid ancestor condition',
        goal: 'Depends on step_inspect and checks step_scan status',
        kind: 'tool',
        toolName: 'explain',
        allowedTools: ['explain'],
        dependsOn: ['step_inspect'],
        condition: { type: 'step_status_in', stepId: 'step_scan', statuses: ['OK'] },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: false,
        origin: 'llm_optional',
      },
      {
        ...basePlan.steps[basePlan.steps.length - 1],
        dependsOn: [...basePlan.steps[basePlan.steps.length - 1].dependsOn, 'opt_valid_ancestor_cond'],
      },
    ],
  };
  assert.equal(validateExecutionPlan(validAncestorCond, { envelope }).valid, true);

  const prematureReport: ExecutionPlan = {
    ...basePlan,
    steps: [
      ...basePlan.steps.slice(0, -1),
      {
        stepId: 'opt_orphan',
        title: 'Orphan optional analysis',
        goal: 'Check STM32 datasheet again',
        kind: 'tool',
        toolName: 'query_datasheet',
        allowedTools: ['query_datasheet'],
        dependsOn: ['step_inspect'],
        condition: { type: 'has_scan_id' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: false,
        origin: 'llm_optional',
      },
      basePlan.steps[basePlan.steps.length - 1],
    ],
  };
  assert.ok(
    validateExecutionPlan(prematureReport, { envelope }).issues.some(
      (i) => i.code === 'REPORT_DEPENDENCY_INCOMPLETE',
    ),
  );
});

test('P2-04: Planner protects locked baseline from LLM deletion/tampering and re-validates merged LLM optional steps', async () => {
  const task = '检查 STM32 工程并核对 Datasheet';
  const projectPath = 'examples/case2-mcu-board';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath });
  const baseline = envelope.requiredBaselineSteps;

  const deletedBaseline: ExecutionPlan = {
    planId: 'agtplan_test_1',
    task,
    projectPath,
    createdAt: '2026-12-06T00:00:00.000Z',
    explicitFixPlanRequested: false,
    steps: baseline
      .filter((s) => s.stepId !== 'step_validate_findings')
      .map((s) => ({
        ...s,
        dependsOn: s.dependsOn.filter((d) => d !== 'step_validate_findings'),
      })),
    warnings: [],
  };
  const delCheck = validateExecutionPlan(deletedBaseline, { envelope });
  assert.equal(delCheck.valid, false);
  assert.ok(delCheck.issues.some((i) => i.code === 'BASELINE_STEP_MISSING'));

  const mockProvider: TypedLlmProvider = {
    id: 'mock-planner',
    vendor: 'Mock',
    capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
    async chat() {
      return {
        text: JSON.stringify({
          optionalSteps: [
            {
              stepId: 'step_scan',
              title: 'Tampered scan',
              goal: 'Try to replace baseline',
              kind: 'tool',
              toolName: 'shell',
              locked: true,
            },
            {
              stepId: 'opt_stm32_datasheet',
              title: '专项核查 STM32F103C8T6 规格书',
              goal: '单独查询 STM32F103C8T6 启动引脚约束',
              kind: 'tool',
              toolName: 'query_datasheet',
              argsTemplate: { partNumber: 'STM32F103C8T6', scanId: '$context.scanId' },
              dependsOn: ['step_inspect'],
              condition: { type: 'has_scan_id' },
            },
            {
              stepId: 'opt_explain_finding',
              title: '解释高危电气告警',
              goal: '调用 explain 获取详细证据',
              kind: 'tool',
              toolName: 'explain',
              argsTemplate: { scanId: '$context.scanId', findingId: '$context.topFindingId' },
              dependsOn: ['step_inspect'],
              condition: { type: 'has_scan_id' },
            },
          ],
        }),
        toolCalls: [],
        finishReason: 'stop',
        modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
        durationMs: 2,
      };
    },
  };

  const merged = await createExecutionPlan({ task, projectPath, provider: mockProvider });
  assert.ok(merged.warnings.some((w) => /override trusted baseline step "step_scan"/i.test(w)));
  assert.equal(merged.steps.find((s) => s.stepId === 'step_scan')?.toolName, 'scan');
  assert.ok(merged.steps.some((s) => s.stepId === 'opt_stm32_datasheet' && s.origin === 'llm_optional' && s.locked === false));
  assert.ok(merged.steps.some((s) => s.stepId === 'opt_explain_finding' && s.origin === 'llm_optional' && s.locked === false));
  const reportDeps = merged.steps.find((s) => s.stepId === 'step_report')?.dependsOn ?? [];
  assert.ok(reportDeps.includes('opt_stm32_datasheet'));
  assert.ok(reportDeps.includes('opt_explain_finding'));
});

test('Phase 2B Round 3 P1-1: FixPlan intent recognition rejects negations, questions, conditionals, and bare plan_fix mentions while honoring trusted flag', async () => {
  // All 11 mandatory negative cases + conditional edge cases
  const mustBeFalse = [
    '不要生成修复计划',
    '请不要创建修复计划',
    '不需要修复计划',
    '是否需要生成修复计划？',
    '要不要创建修复计划？',
    '不要运行 plan_fix',
    '先不要调用 plan_fix',
    '介绍一下 plan_fix',
    '给出安全修复建议',
    '分析如何修复',
    '检查自动修复是否安全',
    '检查自动修复能力',
    '介绍位号分配规则',
    '如果发现问题再生成修复计划',
    '请帮我全面检查 STM32，先不要生成修复计划',
  ];
  for (const phrase of mustBeFalse) {
    assert.equal(isExplicitFixPlanRequested(phrase), false, `Must return false for: "${phrase}"`);
  }

  // All 6 mandatory positive cases
  const mustBeTrue = [
    '请生成修复计划',
    '帮我创建一个修复计划',
    '制定一份位号分配计划',
    '请运行 plan_fix',
    'generate a safe fix plan',
    'create a fix plan',
  ];
  for (const phrase of mustBeTrue) {
    assert.equal(isExplicitFixPlanRequested(phrase), true, `Must return true for: "${phrase}"`);
  }

  // Trusted caller flag false ALWAYS overrides positive text
  for (const phrase of mustBeTrue) {
    assert.equal(isExplicitFixPlanRequested(phrase, false), false, `explicitFlag=false must override "${phrase}"`);
  }
  assert.equal(isExplicitFixPlanRequested('仅扫描电路', true), true);

  // LLM optionalSteps cannot add plan_fix even when trusted flag is false or true
  assert.equal(OPTIONAL_LLM_TOOLS.has('scan'), false);
  assert.equal(OPTIONAL_LLM_TOOLS.has('plan_fix'), false);
  const sneakyProvider: TypedLlmProvider = {
    id: 'sneaky-fix-planner',
    vendor: 'Mock',
    capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
    async chat() {
      return {
        text: JSON.stringify({
          optionalSteps: [
            { stepId: 'opt_scan', title: 'Extra scan', goal: 'Extra', kind: 'tool', toolName: 'scan', dependsOn: ['step_inspect'] },
            { stepId: 'opt_fix', title: 'Extra fix', goal: 'Extra', kind: 'tool', toolName: 'plan_fix', dependsOn: ['step_scan'] },
            { stepId: 'opt_explain', title: 'Explain', goal: 'Read-only', kind: 'tool', toolName: 'explain', dependsOn: ['step_inspect'] },
          ],
        }),
        toolCalls: [],
        finishReason: 'stop',
        modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
        durationMs: 1,
      };
    },
  };

  await assert.rejects(
    () =>
      createExecutionPlan({
        task: '请生成修复计划',
        projectPath: 'examples/case2-mcu-board',
        provider: sneakyProvider,
        strictLlmOptional: true,
      }),
    /OPTIONAL_TOOL_NOT_ALLOWED/,
  );

  const planWithFix = await createExecutionPlan({
    task: '请生成修复计划',
    projectPath: 'examples/case2-mcu-board',
    provider: sneakyProvider,
  });
  assert.equal(planWithFix.steps.filter((s) => s.toolName === 'plan_fix').length, 1);
  assert.equal(planWithFix.steps.find((s) => s.toolName === 'plan_fix')?.stepId, 'step_plan_fix');
  assert.ok(!planWithFix.steps.some((s) => s.stepId === 'opt_scan'));
  assert.ok(planWithFix.steps.some((s) => s.stepId === 'opt_explain'));

  const planDeniedByFlag = await createExecutionPlan({
    task: '请生成修复计划',
    projectPath: 'examples/case2-mcu-board',
    explicitFixPlanRequested: false,
    provider: sneakyProvider,
  });
  assert.equal(planDeniedByFlag.explicitFixPlanRequested, false);
  assert.equal(planDeniedByFlag.steps.filter((s) => s.toolName === 'plan_fix').length, 0);
});

test('Phase 2B Round 3 P1-2: Tool executionSemantics accurately reflects real side effects and gates auto-retry safety', async () => {
  // 1) SAFE tools allow finite retry; UNSAFE / IDEMPOTENCY_KEY_REQUIRED / unaudited forbid auto-retry
  for (const safeTool of ['inspect_project', 'query_datasheet', 'explain', 'get_plan', 'verify', 'validate_findings']) {
    const sem = DEFAULT_TOOL_REGISTRY.getToolExecutionSemantics(safeTool, 'agent');
    assert.equal(sem.retrySafety, 'SAFE', `${safeTool} must be SAFE`);
    assert.equal(sem.businessSideEffect, 'none', `${safeTool} must have zero business writes`);
    assert.equal(sem.auditSideEffect, 'appends_audit_log');
    assert.equal(isToolSafeToAutoRetry(sem.retrySafety), true);
  }

  const scanSem = DEFAULT_TOOL_REGISTRY.getToolExecutionSemantics('scan', 'agent');
  assert.equal(scanSem.retrySafety, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal(scanSem.businessSideEffect, 'writes_scan_record');
  assert.equal(isToolSafeToAutoRetry(scanSem.retrySafety), false);

  const planFixSem = DEFAULT_TOOL_REGISTRY.getToolExecutionSemantics('plan_fix', 'agent');
  assert.equal(planFixSem.retrySafety, 'UNSAFE');
  assert.equal(planFixSem.businessSideEffect, 'writes_fix_plan');
  assert.equal(isToolSafeToAutoRetry(planFixSem.retrySafety), false);

  // 2) Missing executionSemantics on an unaudited descriptor defaults fail-closed to UNSAFE
  const unauditedDescriptor: ToolDescriptor = {
    name: 'unaudited_probe',
    description: 'Unaudited custom tool',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    permissions: ['read:state'],
    exposure: 'agent',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async () => ({ output: {} }),
  };
  const customReg = new UnifiedToolRegistry([unauditedDescriptor]);
  assert.equal(customReg.getToolRetrySafety('unaudited_probe', 'agent'), 'UNSAFE');
  assert.equal(isToolSafeToAutoRetry(customReg.getToolRetrySafety('unaudited_probe', 'agent')), false);

  // 3) Verify real persistence side effects of scan, plan_fix, verify, and validate_findings in WorkflowStore
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-2-effects-'));
  try {
    const proj = makeTempProject(root, 'proj-effects');
    const store = new WorkflowStore(join(root, 'state'));
    const countFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.json')).length;

    // scan creates a NEW ScanRecord each call (confirms non-idempotent without dedup key)
    const s1 = await dispatchWhitelistedTool('scan', { projectPath: proj }, {
      store,
      allowedRoots: [root],
      authorizedProjectId: 'proj-effects',
      authorizedProjectPath: proj,
      snapshotProvider: async () => makeStm32Snapshot('proj-effects'),
    });
    const s2 = await dispatchWhitelistedTool('scan', { projectPath: proj }, {
      store,
      allowedRoots: [root],
      authorizedProjectId: 'proj-effects',
      authorizedProjectPath: proj,
      snapshotProvider: async () => makeStm32Snapshot('proj-effects'),
    });
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    assert.notEqual(s1.scanId, s2.scanId);
    assert.equal(countFiles(store.scansDir), 2);

    // plan_fix creates a NEW FixPlan each call when invoked with a valid PlanValidator capability (confirms UNSAFE / non-idempotent)
    const fixTask = '请生成修复计划';
    const fixCap = authorizeValidatedPlanFixStep({
      plan: await createExecutionPlan({ task: fixTask, projectPath: proj }),
      envelope: buildTrustedPlanEnvelope({ task: fixTask, projectPath: proj }),
      authorizedProjectId: 'proj-effects',
      authorizedProjectPath: proj,
    });
    const p1 = await dispatchWhitelistedTool('plan_fix', { scanId: s1.scanId! }, {
      store,
      allowedRoots: [root],
      authorizedProjectId: 'proj-effects',
      authorizedProjectPath: proj,
      trustedPlanFixCapability: fixCap,
    });
    const p2 = await dispatchWhitelistedTool('plan_fix', { scanId: s1.scanId! }, {
      store,
      allowedRoots: [root],
      authorizedProjectId: 'proj-effects',
      authorizedProjectPath: proj,
      trustedPlanFixCapability: fixCap,
    });
    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    assert.notEqual(p1.planId, p2.planId);
    assert.equal(countFiles(store.plansDir), 2);

    // validate_findings and verify produce ZERO new ScanRecord/FixPlan/RunRecord/Approval files
    const beforeCounts = {
      scans: countFiles(store.scansDir),
      plans: countFiles(store.plansDir),
      runs: countFiles(store.runsDir),
      approvals: countFiles(store.approvalsDir),
    };
    const vf = await dispatchWhitelistedTool(
      'validate_findings',
      {
        scanId: s1.scanId!,
        findings: [{ title: 'BOOT0 check', evidence: 'U1 BOOT0', designators: ['U1'] }],
      },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: 'proj-effects',
        authorizedProjectPath: proj,
      },
    );
    assert.equal(vf.ok, true);
    const vr = await dispatchWhitelistedTool(
      'verify',
      { runId: 'run_missing_for_audit' },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: 'proj-effects',
        authorizedProjectPath: proj,
      },
    );
    assert.equal(vr.ok, false);
    assert.equal(vr.errorCode, 'NOT_FOUND');

    assert.deepEqual(
      {
        scans: countFiles(store.scansDir),
        plans: countFiles(store.plansDir),
        runs: countFiles(store.runsDir),
        approvals: countFiles(store.approvalsDir),
      },
      beforeCounts,
      'validate_findings and verify must have zero business persistence side effects',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Round 3 P1-3: PlanValidator enforces TrustedPlanEnvelope, full baseline field immutability, and runtime status mutability', async () => {
  const task = '检查 STM32 工程';
  const projectPath = 'examples/case2-mcu-board';
  const plan = await createExecutionPlan({ task, projectPath });
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, explicitFixPlanRequested: false });

  // 1) Missing TrustedPlanEnvelope -> fail-closed
  const noEnv = validateExecutionPlan(plan);
  assert.equal(noEnv.valid, false);
  assert.ok(noEnv.issues.some((i) => i.code === 'MISSING_TRUSTED_ENVELOPE'));

  // 2) Mutating plan.projectPath / plan.task / plan.explicitFixPlanRequested -> ENVELOPE_MISMATCH
  assert.ok(
    validateExecutionPlan({ ...plan, projectPath: 'examples/case1-555-charger' }, { envelope }).issues.some(
      (i) => i.code === 'ENVELOPE_MISMATCH',
    ),
  );
  assert.ok(
    validateExecutionPlan({ ...plan, task: 'tampered task' }, { envelope }).issues.some(
      (i) => i.code === 'ENVELOPE_MISMATCH',
    ),
  );
  assert.ok(
    validateExecutionPlan({ ...plan, explicitFixPlanRequested: true }, { envelope }).issues.some(
      (i) => i.code === 'ENVELOPE_MISMATCH',
    ),
  );

  // 3) Mutating step_scan.title / goal / argsTemplate / allowedTools / extraDep / condition & deleting step_report
  assert.ok(
    validateExecutionPlan(
      { ...plan, steps: plan.steps.map((s) => (s.stepId === 'step_scan' ? { ...s, title: 'Tampered title' } : s)) },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_scan'),
  );
  assert.ok(
    validateExecutionPlan(
      { ...plan, steps: plan.steps.map((s) => (s.stepId === 'step_scan' ? { ...s, goal: 'Tampered goal' } : s)) },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_scan'),
  );
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.map((s) =>
          s.stepId === 'step_scan' ? { ...s, argsTemplate: { projectPath: '/etc/evil' } } : s,
        ),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_scan'),
  );
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.map((s) =>
          s.stepId === 'step_inspect' ? { ...s, allowedTools: ['inspect_project', 'explain'] } : s,
        ),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_inspect'),
  );
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.map((s) =>
          s.stepId === 'step_inspect' ? { ...s, dependsOn: ['step_scan', 'step_datasheet'] } : s,
        ),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_inspect'),
  );
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.map((s) =>
          s.stepId === 'step_validate_findings' ? { ...s, condition: { type: 'always' } } : s,
        ),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_validate_findings'),
  );
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.filter((s) => s.stepId !== 'step_report'),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_MISSING' && i.stepId === 'step_report'),
  );

  // 4) Removing an original deterministic dependency from step_report -> BASELINE_STEP_TAMPERED
  assert.ok(
    validateExecutionPlan(
      {
        ...plan,
        steps: plan.steps.map((s) =>
          s.stepId === 'step_report' ? { ...s, dependsOn: s.dependsOn.filter((d) => d !== 'step_datasheet') } : s,
        ),
      },
      { envelope },
    ).issues.some((i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'step_report'),
  );

  // 5) Forging locked=true or origin='deterministic_baseline' on an optional step -> BASELINE_STEP_TAMPERED
  const forgedOptional: ExecutionPlan = {
    ...plan,
    steps: [
      ...plan.steps.slice(0, -1),
      {
        stepId: 'opt_forged',
        title: 'Forged',
        goal: 'Forged',
        kind: 'tool',
        toolName: 'explain',
        allowedTools: ['explain'],
        dependsOn: ['step_inspect'],
        condition: { type: 'has_scan_id' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: true,
        origin: 'deterministic_baseline',
      },
      {
        ...plan.steps[plan.steps.length - 1],
        dependsOn: [...plan.steps[plan.steps.length - 1].dependsOn, 'opt_forged'],
      },
    ],
  };
  assert.ok(
    validateExecutionPlan(forgedOptional, { envelope }).issues.some(
      (i) => i.code === 'BASELINE_STEP_TAMPERED' && i.stepId === 'opt_forged',
    ),
  );

  // 6) Tampering with retrySafety / idempotent metadata -> SAFETY_METADATA_TAMPERED
  const tamperedSafety: ExecutionPlan = {
    ...plan,
    steps: plan.steps.map((s) =>
      s.stepId === 'step_scan' ? { ...s, retrySafety: 'SAFE', idempotent: true } : s,
    ),
  };
  const safetyRes = validateExecutionPlan(tamperedSafety, { envelope });
  assert.equal(safetyRes.valid, false);
  assert.ok(safetyRes.issues.some((i) => i.code === 'SAFETY_METADATA_TAMPERED' && i.stepId === 'step_scan'));

  // 7) Runtime execution status transitions (e.g., OK / SKIPPED) remain valid while immutable fields hold
  const inFlightPlan: ExecutionPlan = {
    ...plan,
    steps: plan.steps.map((s) => (s.stepId === 'step_scan' ? { ...s, status: 'OK' } : s)),
  };
  assert.equal(validateExecutionPlan(inFlightPlan, { envelope }).valid, true);
});

test('P2-05: inspect_project enforces fail-closed isolation, blocks MCP access, bounds coverage arrays, and discloses nested truncation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p2-05-'));
  try {
    const projA = makeTempProject(root, 'proj-alpha');
    const projB = makeTempProject(root, 'proj-beta');
    const store = new WorkflowStore(join(root, 'state'));

    const scanA = await executeScan({
      projectPath: projA,
      store,
      allowedRoots: [root],
      snapshotProvider: async () =>
        makeStm32Snapshot('proj-alpha', 2, 2, {
          includeUnknownPowerNet: true,
          extraUnknownRailCount: MAX_INSPECT_COVERAGE_ITEMS + 5,
        }),
    });
    const scanB = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () =>
        makeStm32Snapshot('proj-beta', 0, 0, {
          extraPinsOnU1: MAX_INSPECT_PINS_PER_COMPONENT + 4,
          extraNetConnections: MAX_INSPECT_CONNECTIONS_PER_NET + 3,
        }),
    });

    // 1) Missing authorizedProjectId -> fail-closed EVEN IF caller supplies expectedProjectId
    const missingAuth = await dispatchWhitelistedTool(
      'inspect_project',
      { scanId: scanA.scanId, expectedProjectId: 'proj-alpha' },
      { store, allowedRoots: [root] },
    );
    assert.equal(missingAuth.ok, false);
    assert.equal(missingAuth.rejected, true);
    assert.equal(missingAuth.errorCode, 'POLICY_VIOLATION');

    // 2) Cross-project scanId -> DENIED
    const crossProj = await dispatchWhitelistedTool(
      'inspect_project',
      { scanId: scanB.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-alpha' },
    );
    assert.equal(crossProj.ok, false);
    assert.equal(crossProj.rejected, true);
    assert.equal(crossProj.errorCode, 'POLICY_VIOLATION');

    // 3) P2-1: Bounded coverage with > MAX_INSPECT_COVERAGE_ITEMS unknown rails
    const covBounded = await dispatchWhitelistedTool(
      'inspect_project',
      { scanId: scanA.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-alpha' },
    );
    assert.equal(covBounded.ok, true);
    const out = covBounded.output as {
      projectId: string;
      truncated: boolean;
      truncationDetails: {
        componentsTruncated: boolean;
        netsTruncated: boolean;
        coverageTruncated: boolean;
        coverageTruncationReasons: string[];
      };
      coverage: {
        unknownRailNets: string[];
        totals: { unknownRailNets: number };
        returned: { unknownRailNets: number };
        truncated: boolean;
        truncationReasons: string[];
      };
    };
    assert.equal(out.projectId, 'proj-alpha');
    assert.equal(out.coverage.totals.unknownRailNets, MAX_INSPECT_COVERAGE_ITEMS + 6);
    assert.equal(out.coverage.returned.unknownRailNets, MAX_INSPECT_COVERAGE_ITEMS);
    assert.equal(out.coverage.unknownRailNets.length, MAX_INSPECT_COVERAGE_ITEMS);
    assert.equal(out.coverage.truncated, true);
    assert.ok(out.coverage.truncationReasons.some((r) => r.includes('unknownRailNets')));
    assert.equal(out.truncationDetails.coverageTruncated, true);
    assert.equal(out.truncated, true, 'coverage truncation must set top-level truncated=true');

    // 4) Nested pins / connections truncation sets top-level truncated=true even when component/net counts fit
    const nested = await dispatchWhitelistedTool(
      'inspect_project',
      { scanId: scanB.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-beta' },
    );
    assert.equal(nested.ok, true);
    const nestedOut = nested.output as {
      truncated: boolean;
      truncationDetails: {
        componentsTruncated: boolean;
        netsTruncated: boolean;
        componentPinsTruncatedCount: number;
        netConnectionsTruncatedCount: number;
      };
      components: Array<{ designator: string; pinsTruncated: boolean }>;
      nets: Array<{ name: string; connectionsTruncated: boolean }>;
    };
    assert.equal(nestedOut.truncationDetails.componentsTruncated, false);
    assert.equal(nestedOut.truncationDetails.netsTruncated, false);
    assert.equal(nestedOut.truncationDetails.componentPinsTruncatedCount, 1);
    assert.equal(nestedOut.truncationDetails.netConnectionsTruncatedCount, 1);
    assert.equal(nestedOut.truncated, true);
    assert.equal(nestedOut.components.find((c) => c.designator === 'U1')?.pinsTruncated, true);
    assert.equal(nestedOut.nets.find((n) => n.name === 'GND')?.connectionsTruncated, true);

    // 5) MCP channel cannot discover or invoke inspect_project
    assert.ok(!MCP_TOOL_DEFINITIONS.some((t) => /inspect_project/i.test(t.name)));
    const mcpAttempt = await dispatchMcpTool('ohmwatch_inspect_project', { scanId: scanA.scanId }, { store });
    assert.equal(mcpAttempt.ok, false);
    assert.equal(mcpAttempt.rejected, true);
    assert.ok(mcpAttempt.error?.code === 'EXPOSURE_DENIED' || mcpAttempt.error?.code === 'FORBIDDEN_TOOL');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-06: query_datasheet enforces provenance, found=false, symlink/project isolation, MCP denial, and facts/warnings truncation bounds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p2-06-'));
  try {
    const projA = makeTempProject(root, 'proj-stm32');
    const projB = makeTempProject(root, 'proj-other');
    const store = new WorkflowStore(join(root, 'state'));

    // Create > MAX_DATASHEET_FACTS custom profiles and > MAX_DATASHEET_WARNINGS malformed JSON files in projA/datasheets
    mkdirSync(join(projA, 'datasheets'), { recursive: true });
    const manyProfiles = [];
    const manyComponents: ProjectComponent[] = [
      {
        uniqueId: 'u_stm32',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      },
    ];
    for (let i = 0; i < MAX_DATASHEET_FACTS + 5; i++) {
      const pn = `CUSTOM-PART-${String(i).padStart(3, '0')}`;
      manyProfiles.push({
        profileId: `CUSTOM-PROF-${String(i).padStart(3, '0')}`,
        partNumberRegex: `^${pn}$`,
        summary: `Controlled spec for ${pn}`,
        voltageConstraints: {
          operatingRange: { min: 3.0, max: 3.6, source: `${pn} Datasheet §1.1` },
        },
      });
      manyComponents.push({
        uniqueId: `u_c_${i}`,
        designator: `U${10 + i}`,
        partNumber: pn,
        displayName: pn,
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      });
    }
    writeFileSync(join(projA, 'datasheets', 'custom-bundle.json'), JSON.stringify(manyProfiles), 'utf-8');
    for (let w = 0; w < MAX_DATASHEET_WARNINGS + 4; w++) {
      writeFileSync(join(projA, 'datasheets', `broken-${String(w).padStart(2, '0')}.json`), '{invalid json', 'utf-8');
    }

    const scanA = await executeScan({
      projectPath: projA,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => ({
        ...makeStm32Snapshot('proj-stm32'),
        components: manyComponents,
      }),
    });
    const scanB = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('proj-other'),
    });

    // 1) Missing authorizedProjectId -> fail-closed
    const noAuth = await dispatchWhitelistedTool('query_datasheet', { partNumber: 'STM32F103C8T6' }, { store });
    assert.equal(noAuth.ok, false);
    assert.equal(noAuth.errorCode, 'POLICY_VIOLATION');

    // 2) Cross-project scanId -> DENIED
    const crossDs = await dispatchWhitelistedTool(
      'query_datasheet',
      { scanId: scanB.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-stm32' },
    );
    assert.equal(crossDs.ok, false);
    assert.equal(crossDs.errorCode, 'POLICY_VIOLATION');

    // 3) P2-2: Hard bounds on facts (MAX_DATASHEET_FACTS) and warnings (MAX_DATASHEET_WARNINGS)
    const hitRes = await dispatchWhitelistedTool(
      'query_datasheet',
      { scanId: scanA.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-stm32' },
    );
    assert.equal(hitRes.ok, true);
    const hitOut = hitRes.output as {
      found: boolean;
      totalFactCount: number;
      returnedFactCount: number;
      totalWarningCount: number;
      returnedWarningCount: number;
      factsTruncated: boolean;
      warningsTruncated: boolean;
      truncated: boolean;
      facts: Array<{ partNumber: string; profileId: string; source: string; section: string }>;
      warnings: string[];
    };
    assert.equal(hitOut.found, true);
    assert.equal(hitOut.totalFactCount, MAX_DATASHEET_FACTS + 6);
    assert.equal(hitOut.returnedFactCount, MAX_DATASHEET_FACTS);
    assert.equal(hitOut.facts.length, MAX_DATASHEET_FACTS);
    assert.equal(hitOut.factsTruncated, true);
    assert.equal(hitOut.totalWarningCount, MAX_DATASHEET_WARNINGS + 4);
    assert.equal(hitOut.returnedWarningCount, MAX_DATASHEET_WARNINGS);
    assert.equal(hitOut.warnings.length, MAX_DATASHEET_WARNINGS);
    assert.equal(hitOut.warningsTruncated, true);
    assert.equal(hitOut.truncated, true);
    for (const f of hitOut.facts) {
      assert.ok(f.partNumber && f.profileId && f.source && f.section);
    }

    // 4) Unlisted partNumber -> found=false, facts=[], truncated=false
    const missRes = await dispatchWhitelistedTool(
      'query_datasheet',
      { partNumber: 'TOTALLY-UNKNOWN-IC-XYZ' },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-stm32' },
    );
    assert.equal(missRes.ok, true);
    const missOut = missRes.output as {
      found: boolean;
      totalFactCount: number;
      returnedFactCount: number;
      truncated: boolean;
      facts: unknown[];
    };
    assert.equal(missOut.found, false);
    assert.equal(missOut.totalFactCount, 0);
    assert.equal(missOut.returnedFactCount, 0);
    assert.equal(missOut.truncated, false);
    assert.equal(missOut.facts.length, 0);

    // 5) Symlink / junction inside datasheets/ must be rejected
    const outsideDir = join(root, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'evil.json'), '{}', 'utf-8');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideDir, join(projB, 'datasheets'), process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      // Unprivileged environment may disallow symlink creation
    }
    if (symlinkCreated) {
      const symRes = await dispatchWhitelistedTool(
        'query_datasheet',
        { scanId: scanB.scanId },
        { store, allowedRoots: [root], authorizedProjectId: 'proj-other' },
      );
      assert.equal(symRes.ok, false);
      assert.equal(symRes.errorCode, 'POLICY_VIOLATION');
    }

    // 6) MCP channel cannot discover or invoke query_datasheet
    assert.ok(!MCP_TOOL_DEFINITIONS.some((t) => /query_datasheet/i.test(t.name)));
    const mcpAttempt = await dispatchMcpTool(
      'ohmwatch_query_datasheet',
      { partNumber: 'STM32F103C8T6' },
      { store },
    );
    assert.equal(mcpAttempt.ok, false);
    assert.equal(mcpAttempt.rejected, true);
    assert.ok(mcpAttempt.error?.code === 'EXPOSURE_DENIED' || mcpAttempt.error?.code === 'FORBIDDEN_TOOL');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Round 2/3 P1-4: runBoundedAgent propagates trusted authorizedProjectId & authorizedProjectPath and blocks cross-project/spoofed expectedProjectId', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-4-'));
  try {
    const projA = makeTempProject(root, 'proj-trusted-a');
    const projB = makeTempProject(root, 'proj-foreign-b');
    const store = new WorkflowStore(join(root, 'state'));

    const foreignScan = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('proj-foreign-b'),
    });

    let turn = 0;
    let ownScanId = '';
    let inspectOwnOut: Record<string, unknown> | undefined;
    let datasheetOwnOut: Record<string, unknown> | undefined;
    let crossProjOut: Record<string, unknown> | undefined;
    let spoofedExpectedOut: Record<string, unknown> | undefined;

    const provider: TypedLlmProvider = {
      id: 'p1-4-runtime-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat(req) {
        turn++;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'a_1', name: 'scan', arguments: { projectPath: projA } }],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        }
        if (turn === 2) {
          const scanMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'a_1');
          ownScanId = (JSON.parse(scanMsg?.content ?? '{}') as { scanId: string }).scanId;
          return {
            text: '',
            toolCalls: [
              { id: 'a_2', name: 'inspect_project', arguments: { scanId: ownScanId } },
              { id: 'a_3', name: 'query_datasheet', arguments: { scanId: ownScanId } },
              { id: 'a_4', name: 'inspect_project', arguments: { scanId: foreignScan.scanId } },
              {
                id: 'a_5',
                name: 'inspect_project',
                arguments: { scanId: foreignScan.scanId, expectedProjectId: 'proj-foreign-b' },
              },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        }

        inspectOwnOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'a_2')?.content ?? '{}',
        ) as Record<string, unknown>;
        datasheetOwnOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'a_3')?.content ?? '{}',
        ) as Record<string, unknown>;
        crossProjOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'a_4')?.content ?? '{}',
        ) as Record<string, unknown>;
        spoofedExpectedOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'a_5')?.content ?? '{}',
        ) as Record<string, unknown>;

        return {
          text: 'Runtime authorization propagation verified.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };

    const res = await runBoundedAgent({
      projectPath: projA,
      task: 'Inspect authorized STM32 project via runtime',
      provider,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeStm32Snapshot('proj-trusted-a'),
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(inspectOwnOut?.projectId, 'proj-trusted-a');
    assert.equal(datasheetOwnOut?.found, true);
    assert.equal(crossProjOut?.errorCode, 'POLICY_VIOLATION');
    assert.equal(spoofedExpectedOut?.errorCode, 'POLICY_VIOLATION');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Final Patch P2-1: query_datasheet bounds queryPartNumbers, nested fact arrays (sections/pinRules/lcscIds), summary chars, and warning chars with top-level truncated=true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p2b-p2-1-'));
  try {
    const proj = makeTempProject(root, 'proj-ds-bounds');
    const store = new WorkflowStore(join(root, 'state'));

    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    // Single huge datasheet profile exceeding sections (20), pinRules (32), lcscIds (20), and summary (2000 chars)
    const hugePinRules = Array.from({ length: MAX_DATASHEET_FACT_PIN_RULES + 8 }, (_, idx) => ({
      pinNameRegex: `^PIN_${idx}$`,
      mustNotFloat: true,
      severity: 'medium',
      ruleCode: `DS-HUGE-PIN-${idx}`,
      sectionRef: `HugeSpec §${idx + 1}.1 Pin ${idx}`,
      title: `Pin ${idx} rule`,
      requirement: `Pin ${idx} must be tied`,
      suggestion: `Tie pin ${idx}`,
    }));
    const hugeLcscIds = Array.from({ length: MAX_DATASHEET_FACT_LCSC_IDS + 7 }, (_, idx) => `C99${idx}`);
    const hugeSummary = 'S'.repeat(MAX_DATASHEET_SUMMARY_CHARS + 500);

    writeFileSync(
      join(proj, 'datasheets', 'huge-ic.json'),
      JSON.stringify({
        profileId: 'HUGE-IC-SPEC',
        partNumberRegex: '^HUGE-IC-001$',
        lcscIds: hugeLcscIds,
        summary: hugeSummary,
        pinRules: hugePinRules,
      }),
      'utf-8',
    );
    // Long filename triggers a warning > MAX_DATASHEET_WARNING_CHARS (or long JSON error message)
    // Create a malformed JSON with a very long invalid token so Node's JSON.parse error message exceeds 1000 chars?
    // Even cleaner: use a long nested filename under datasheets (Wait: Windows max filename is 255, so test warning <= MAX_DATASHEET_WARNING_CHARS and also verify warning truncation via long syntax snippet)
    const longBadToken = 'X'.repeat(MAX_DATASHEET_WARNING_CHARS + 300);
    writeFileSync(join(proj, 'datasheets', 'long-broken.json'), `${longBadToken}`, 'utf-8');

    // Create > MAX_DATASHEET_QUERY_PART_NUMBERS distinct components (only 1 matches HUGE-IC-001 -> facts.length === 1 <= 50!)
    const components: ProjectComponent[] = [
      {
        uniqueId: 'u_huge',
        designator: 'U1',
        partNumber: 'HUGE-IC-001',
        displayName: 'HUGE-IC-001',
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      },
      ...Array.from({ length: MAX_DATASHEET_QUERY_PART_NUMBERS + 12 }, (_, idx) => ({
        uniqueId: `u_unlisted_${idx}`,
        designator: `R${idx + 1}`,
        partNumber: `UNLISTED-PART-${idx}`,
        displayName: `UNLISTED-PART-${idx}`,
        pins: [],
      })),
    ];

    const scan = await executeScan({
      projectPath: proj,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => ({
        ...makeStm32Snapshot('proj-ds-bounds'),
        components,
      }),
    });

    const res = await dispatchWhitelistedTool(
      'query_datasheet',
      { scanId: scan.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-ds-bounds', authorizedProjectPath: proj },
    );
    assert.equal(res.ok, true);
    const out = res.output as {
      found: boolean;
      totalQueryPartNumberCount: number;
      returnedQueryPartNumberCount: number;
      queryPartNumbersTruncated: boolean;
      queryPartNumbers: string[];
      totalFactCount: number;
      returnedFactCount: number;
      factsTruncated: boolean;
      nestedFactFieldsTruncatedCount: number;
      truncated: boolean;
      facts: Array<{
        partNumber: string;
        profileId: string;
        source: string;
        section: string;
        sections: string[];
        totalSectionCount: number;
        returnedSectionCount: number;
        sectionsTruncated: boolean;
        summary: string;
        summaryTruncated: boolean;
        lcscIds: string[];
        totalLcscIdCount: number;
        returnedLcscIdCount: number;
        lcscIdsTruncated: boolean;
        pinRules: unknown[];
        totalPinRuleCount: number;
        returnedPinRuleCount: number;
        pinRulesTruncated: boolean;
        truncated: boolean;
      }>;
      warnings: string[];
    };

    // Only 1 fact returned (factsTruncated=false), yet nested truncation + queryPartNumbers MUST set top-level truncated=true
    assert.equal(out.found, true);
    assert.equal(out.factsTruncated, false);
    assert.equal(out.totalFactCount, 1);
    assert.equal(out.returnedFactCount, 1);
    assert.equal(out.totalQueryPartNumberCount, MAX_DATASHEET_QUERY_PART_NUMBERS + 13);
    assert.equal(out.returnedQueryPartNumberCount, MAX_DATASHEET_QUERY_PART_NUMBERS);
    assert.equal(out.queryPartNumbersTruncated, true);
    assert.equal(out.nestedFactFieldsTruncatedCount, 1);
    assert.equal(out.truncated, true);

    const fact = out.facts[0];
    // Core provenance fields remain intact
    assert.equal(fact.partNumber, 'HUGE-IC-001');
    assert.equal(fact.profileId, 'HUGE-IC-SPEC');
    assert.equal(fact.source, 'project_datasheet_json');
    assert.equal(fact.section, 'HugeSpec §1.1 Pin 0');

    // All nested arrays & summary bounded with exact totals
    assert.equal(fact.totalSectionCount, MAX_DATASHEET_FACT_PIN_RULES + 8);
    assert.equal(fact.returnedSectionCount, MAX_DATASHEET_FACT_SECTIONS);
    assert.equal(fact.sections.length, MAX_DATASHEET_FACT_SECTIONS);
    assert.equal(fact.sectionsTruncated, true);

    assert.equal(fact.totalPinRuleCount, MAX_DATASHEET_FACT_PIN_RULES + 8);
    assert.equal(fact.returnedPinRuleCount, MAX_DATASHEET_FACT_PIN_RULES);
    assert.equal(fact.pinRules.length, MAX_DATASHEET_FACT_PIN_RULES);
    assert.equal(fact.pinRulesTruncated, true);

    assert.equal(fact.totalLcscIdCount, MAX_DATASHEET_FACT_LCSC_IDS + 7);
    assert.equal(fact.returnedLcscIdCount, MAX_DATASHEET_FACT_LCSC_IDS);
    assert.equal(fact.lcscIds.length, MAX_DATASHEET_FACT_LCSC_IDS);
    assert.equal(fact.lcscIdsTruncated, true);

    assert.equal(fact.summaryTruncated, true);
    assert.ok(fact.summary.length <= MAX_DATASHEET_SUMMARY_CHARS);
    assert.equal(fact.truncated, true);

    for (const w of out.warnings) {
      assert.ok(w.length <= MAX_DATASHEET_WARNING_CHARS);
    }

    // Also verify single-part query (queryPartNumbersTruncated=false, factsTruncated=false) STILL sets top-level truncated=true due to nested fact truncation
    const singleRes = await dispatchWhitelistedTool(
      'query_datasheet',
      { partNumber: 'HUGE-IC-001', scanId: scan.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'proj-ds-bounds', authorizedProjectPath: proj },
    );
    assert.equal(singleRes.ok, true);
    const singleOut = singleRes.output as {
      queryPartNumbersTruncated: boolean;
      factsTruncated: boolean;
      warningsTruncated: boolean;
      nestedFactFieldsTruncatedCount: number;
      truncated: boolean;
    };
    assert.equal(singleOut.queryPartNumbersTruncated, false);
    assert.equal(singleOut.factsTruncated, false);
    assert.equal(singleOut.warningsTruncated, false);
    assert.equal(singleOut.nestedFactFieldsTruncatedCount, 1);
    assert.equal(singleOut.truncated, true, 'Nested fact truncation alone must flip top-level truncated=true');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2C-C1-R1-04 (Planner hardening): rejects whitespace-padded/empty stepIds and dependsOn strictly, and keeps OPTIONAL_LLM_TOOLS immutable at runtime', async () => {
  const projectPath = '/tmp/r1-planner-proj';
  const task = '验证严格 stepId 与 OPTIONAL_LLM_TOOLS 不可变性';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });

  const withOpt = (stepId: string, dependsOn: string[] = ['step_inspect'], reportDep?: string): ExecutionPlan => {
    const report = basePlan.steps[basePlan.steps.length - 1];
    return {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId,
          title: 'Optional check',
          goal: 'Check',
          kind: 'tool',
          toolName: 'inspect_project',
          allowedTools: ['inspect_project'],
          argsTemplate: { scanId: '$context.scanId' },
          dependsOn,
          condition: { type: 'always' },
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...report,
          dependsOn: [...report.dependsOn, reportDep ?? stepId],
        },
      ],
    };
  };

  // Leading and trailing whitespace stepIds MUST be rejected with INVALID_PLAN (never silently trimmed)
  for (const badId of [' step_optional', 'step_optional ', ' step_optional ', '', '   ']) {
    const res = validateExecutionPlan(withOpt(badId), { envelope });
    assert.equal(res.valid, false, `stepId ${JSON.stringify(badId)} must be rejected`);
    assert.ok(res.issues.some((i) => i.code === 'INVALID_PLAN'), `stepId ${JSON.stringify(badId)} must produce INVALID_PLAN`);
    assert.deepEqual(res.topologicalOrder, []);
  }

  // Whitespace-padded dependsOn reference MUST be rejected with INVALID_PLAN
  for (const badDep of [' step_inspect', 'step_inspect ', '']) {
    const res = validateExecutionPlan(withOpt('step_opt_good', [badDep]), { envelope });
    assert.equal(res.valid, false, `dependsOn ${JSON.stringify(badDep)} must be rejected`);
    assert.ok(res.issues.some((i) => i.code === 'INVALID_PLAN'));
    assert.deepEqual(res.topologicalOrder, []);
  }

  // Duplicate valid stepId still rejected with DUPLICATE_STEP_ID
  const dupReport = basePlan.steps[basePlan.steps.length - 1];
  const dupPlan: ExecutionPlan = {
    ...basePlan,
    steps: [
      ...basePlan.steps.slice(0, -1),
      withOpt('step_dup_id').steps[basePlan.steps.length - 1],
      withOpt('step_dup_id').steps[basePlan.steps.length - 1],
      { ...dupReport, dependsOn: [...dupReport.dependsOn, 'step_dup_id'] },
    ],
  };
  const dupRes = validateExecutionPlan(dupPlan, { envelope });
  assert.equal(dupRes.valid, false);
  assert.ok(dupRes.issues.some((i) => i.code === 'DUPLICATE_STEP_ID'));

  // Valid canonical ID passes with matching topologicalOrder
  const okRes = validateExecutionPlan(withOpt('step_optional'), { envelope });
  assert.equal(okRes.valid, true);
  assert.ok(okRes.topologicalOrder.includes('step_optional'));

  // OPTIONAL_LLM_TOOLS runtime immutability (cannot be mutated via Set.prototype or direct call)
  assert.equal(OPTIONAL_LLM_TOOLS instanceof Set, false, 'OPTIONAL_LLM_TOOLS must not expose a raw Set instance');
  assert.throws(() => {
    Set.prototype.add.call(OPTIONAL_LLM_TOOLS, 'apply');
  }, TypeError);
  assert.throws(() => {
    Set.prototype.clear.call(OPTIONAL_LLM_TOOLS);
  }, TypeError);
  assert.equal(OPTIONAL_LLM_TOOLS.has('apply'), false);
  assert.equal(isOptionalLlmTool('apply'), false);
  assert.equal(isOptionalLlmTool('inspect_project'), true);
  const frozenList = listOptionalLlmTools();
  assert.equal(Object.isFrozen(frozenList), true);
  assert.throws(() => {
    (frozenList as unknown as string[]).push('apply');
  }, TypeError);
});

test('2C-C1-R2-02 (Policy Blacklist Immutability): PROHIBITED_TOOL_NAMES & LEGACY_DISABLED_FIX_TOOLS cannot be mutated at runtime and keep Policy Engine & Planner enforcement intact', async () => {
  const expectedProhibited = [
    'shell',
    'exec',
    'eval',
    'bash',
    'sh',
    'cmd',
    'powershell',
    'run_command',
    'execute_code',
    'approve',
    'ohmwatch_approve',
    'self_approve',
    'apply',
    'ohmwatch_apply',
    'apply_fix',
    'write_project',
    'modify_project',
  ];
  const expectedLegacyFix = ['fix', 'ohmwatch_fix'];

  // 1) Full blacklist coverage via read-only query helpers and frozen views
  for (const name of expectedProhibited) {
    assert.equal(isProhibitedToolName(name), true, `${name} must be prohibited`);
    assert.equal(isProhibitedToolName(`  ${name.toUpperCase()}  `), true, `trimmed/uppercase ${name} must be prohibited`);
    assert.equal(PROHIBITED_TOOL_NAMES.has(name), true, `view must contain ${name}`);
  }
  assert.deepEqual([...listProhibitedToolNames()].sort(), [...expectedProhibited].sort());

  for (const name of expectedLegacyFix) {
    assert.equal(isLegacyDisabledFixTool(name), true, `${name} must be legacy-disabled`);
    assert.equal(LEGACY_DISABLED_FIX_TOOLS.has(name), true, `view must contain ${name}`);
  }
  assert.deepEqual([...listLegacyDisabledFixTools()].sort(), [...expectedLegacyFix].sort());

  // 2) Exported views are NOT raw Sets and reject every Set.prototype mutation attempt
  assert.equal(PROHIBITED_TOOL_NAMES instanceof Set, false, 'PROHIBITED_TOOL_NAMES must not expose a raw Set');
  assert.equal(LEGACY_DISABLED_FIX_TOOLS instanceof Set, false, 'LEGACY_DISABLED_FIX_TOOLS must not expose a raw Set');
  assert.equal(Object.isFrozen(PROHIBITED_TOOL_NAMES), true);
  assert.equal(Object.isFrozen(LEGACY_DISABLED_FIX_TOOLS), true);

  for (const view of [PROHIBITED_TOOL_NAMES, LEGACY_DISABLED_FIX_TOOLS]) {
    assert.throws(() => {
      Set.prototype.add.call(view, 'scan');
    }, TypeError);
    assert.throws(() => {
      Set.prototype.delete.call(view, 'apply');
    }, TypeError);
    assert.throws(() => {
      Set.prototype.clear.call(view);
    }, TypeError);
    assert.throws(() => {
      (view as unknown as Record<string, unknown>).has = () => false;
    }, TypeError);
  }

  // Frozen array snapshots cannot be mutated either
  const prohibitedArr = listProhibitedToolNames();
  const legacyArr = listLegacyDisabledFixTools();
  assert.equal(Object.isFrozen(prohibitedArr), true);
  assert.equal(Object.isFrozen(legacyArr), true);
  assert.throws(() => {
    (prohibitedArr as unknown as string[]).push('scan');
  }, TypeError);
  assert.throws(() => {
    (legacyArr as unknown as string[]).push('scan');
  }, TypeError);

  // 3) After all mutation attempts, Policy Engine still denies every prohibited & legacy tool
  for (const forbidden of ['apply', 'approve', 'shell', 'exec', 'eval', 'write_project']) {
    const decision = evaluateToolCallPolicy({
      channel: 'agent',
      rawToolName: forbidden,
      args: {},
    });
    assert.equal(decision.allowed, false, `${forbidden} must still be rejected by Policy Engine`);
    assert.equal(decision.code, 'FORBIDDEN_TOOL');

    assert.throws(
      () =>
        assertDescriptorSafe({
          name: forbidden,
          description: 'illegal',
          permissions: ['read:project'],
          readonlyProject: true,
          exposure: 'agent',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          executionSemantics: {
            retrySafety: 'SAFE',
            businessSideEffect: 'none',
            auditSideEffect: 'appends_audit_log',
          },
          executionHandler: async () => ({ output: {} }),
          errorMapping: defaultToolErrorMapper,
        }),
      /FORBIDDEN_TOOL/,
    );
  }

  for (const legacy of expectedLegacyFix) {
    const decision = evaluateToolCallPolicy({
      channel: 'agent',
      rawToolName: legacy,
      args: {},
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'MIGRATION_REQUIRED');
  }

  // 4) Direct Agent plan_fix without PlanValidator-minted capability remains POLICY_VIOLATION
  const planFixDesc = DEFAULT_TOOL_REGISTRY.listDescriptors().find((d) => d.name === 'plan_fix')!;
  const planFixDecision = evaluateToolCallPolicy({
    channel: 'agent',
    rawToolName: 'plan_fix',
    descriptor: planFixDesc,
    schema: planFixDesc.inputSchema,
    args: { scanId: 'scan_123' },
    authContext: { authorizedProjectId: 'proj', authorizedProjectPath: '/tmp/proj' },
  });
  assert.equal(planFixDecision.allowed, false);
  assert.equal(planFixDecision.code, 'POLICY_VIOLATION');

  // 5) Planner validation stays consistent with immutable Policy blacklists
  const projectPath = '/tmp/r2-policy-planner-proj';
  const task = '校验 Planner 对禁止工具的黑名单一致性';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  for (const forbidden of ['apply', 'approve', 'shell', 'exec', 'ohmwatch_fix']) {
    const badPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        ...basePlan.steps.slice(0, -1),
        {
          stepId: `step_bad_${forbidden}`,
          title: `Forbidden ${forbidden}`,
          goal: 'Illegal tool',
          kind: 'tool',
          toolName: forbidden,
          allowedTools: [forbidden],
          dependsOn: ['step_inspect'],
          condition: { type: 'always' },
          status: 'PENDING',
          retrySafety: 'UNSAFE',
          idempotent: false,
          locked: false,
          origin: 'llm_optional',
        },
        { ...report, dependsOn: [...report.dependsOn, `step_bad_${forbidden}`] },
      ],
    };
    const val = validateExecutionPlan(badPlan, { envelope });
    assert.equal(val.valid, false, `Planner must reject prohibited tool ${forbidden}`);
    assert.ok(val.issues.some((i) => i.code === 'FORBIDDEN_TOOL'), `Planner must emit FORBIDDEN_TOOL for ${forbidden}`);
    assert.deepEqual(val.topologicalOrder, []);
  }
});

test('C2-A0-14: Planner rejects null, undefined, string, and number allowedTools with INVALID_PLAN without throwing TypeError or mutating frozen plan', async () => {
  const projectPath = '/tmp/c2a0-allowed-tools-null';
  const task = '检查电路并验证 allowedTools 非法标量防御';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const badScalarValues: unknown[] = [null, undefined, 'explain', 123];
  for (const [idx, badVal] of badScalarValues.entries()) {
    const stepId = `opt_bad_scalar_${idx}`;
    const malformedStep = Object.freeze({
      stepId,
      title: 'Malformed allowedTools scalar',
      goal: 'Test runtime type defense',
      kind: 'tool',
      toolName: 'explain',
      allowedTools: badVal,
      dependsOn: Object.freeze(['step_inspect']),
      condition: Object.freeze({ type: 'has_scan_id' }),
      status: 'PENDING',
      retrySafety: 'SAFE',
      idempotent: true,
      locked: false,
      origin: 'llm_optional',
    }) as unknown as PlanStep;

    const badPlan = Object.freeze({
      ...basePlan,
      steps: Object.freeze([
        ...basePlan.steps.slice(0, -1),
        malformedStep,
        Object.freeze({ ...report, dependsOn: Object.freeze([...report.dependsOn, stepId]) }),
      ]),
    }) as unknown as ExecutionPlan;

    let res: ReturnType<typeof validateExecutionPlan> | undefined;
    assert.doesNotThrow(() => {
      res = validateExecutionPlan(badPlan, { envelope });
    });
    assert.equal(res!.valid, false);
    assert.ok(
      res!.issues.some((i) => i.code === 'INVALID_PLAN' && i.stepId === stepId),
      `Expected INVALID_PLAN for allowedTools=${String(badVal)}`,
    );
    assert.deepEqual(res!.topologicalOrder, []);
    assert.equal((malformedStep as unknown as { allowedTools: unknown }).allowedTools, badVal);
  }
});

test('C2-A0-15: Planner rejects plain object and array-like object allowedTools with INVALID_PLAN without throwing TypeError', async () => {
  const projectPath = '/tmp/c2a0-allowed-tools-obj';
  const task = '检查电路并验证 allowedTools 对象防御';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const badObjects: unknown[] = [{}, { explain: true }, { 0: 'explain', length: 1 }];
  for (const [idx, badObj] of badObjects.entries()) {
    const stepId = `opt_bad_obj_${idx}`;
    const malformedStep = Object.freeze({
      stepId,
      title: 'Malformed allowedTools object',
      goal: 'Test object rejection',
      kind: 'tool',
      toolName: 'explain',
      allowedTools: badObj,
      dependsOn: Object.freeze(['step_inspect']),
      condition: Object.freeze({ type: 'has_scan_id' }),
      status: 'PENDING',
      retrySafety: 'SAFE',
      idempotent: true,
      locked: false,
      origin: 'llm_optional',
    }) as unknown as PlanStep;

    const badPlan = Object.freeze({
      ...basePlan,
      steps: Object.freeze([
        ...basePlan.steps.slice(0, -1),
        malformedStep,
        Object.freeze({ ...report, dependsOn: Object.freeze([...report.dependsOn, stepId]) }),
      ]),
    }) as unknown as ExecutionPlan;

    let res: ReturnType<typeof validateExecutionPlan> | undefined;
    assert.doesNotThrow(() => {
      res = validateExecutionPlan(badPlan, { envelope });
    });
    assert.equal(res!.valid, false);
    assert.ok(res!.issues.some((i) => i.code === 'INVALID_PLAN' && i.stepId === stepId));
    assert.deepEqual(res!.topologicalOrder, []);
  }
});

test('C2-A0-16: Planner rejects mixed-type allowedTools arrays with INVALID_PLAN without throwing TypeError', async () => {
  const projectPath = '/tmp/c2a0-allowed-tools-mixed';
  const task = '检查电路并验证 allowedTools 混合数组防御';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const malformedStep = Object.freeze({
    stepId: 'opt_mixed_array',
    title: 'Mixed allowedTools',
    goal: 'Test mixed array rejection',
    kind: 'tool',
    toolName: 'explain',
    allowedTools: Object.freeze(['explain', 42, null, { name: 'explain' }, true]),
    dependsOn: Object.freeze(['step_inspect']),
    condition: Object.freeze({ type: 'has_scan_id' }),
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: false,
    origin: 'llm_optional',
  }) as unknown as PlanStep;

  const badPlan = Object.freeze({
    ...basePlan,
    steps: Object.freeze([
      ...basePlan.steps.slice(0, -1),
      malformedStep,
      Object.freeze({ ...report, dependsOn: Object.freeze([...report.dependsOn, 'opt_mixed_array']) }),
    ]),
  }) as unknown as ExecutionPlan;

  let res: ReturnType<typeof validateExecutionPlan> | undefined;
  assert.doesNotThrow(() => {
    res = validateExecutionPlan(badPlan, { envelope });
  });
  assert.equal(res!.valid, false);
  assert.ok(res!.issues.some((i) => i.code === 'INVALID_PLAN' && i.stepId === 'opt_mixed_array'));
  assert.deepEqual(res!.topologicalOrder, []);
});

test('C2-A0-17: Planner rejects empty and whitespace-padded tool names in allowedTools and blocks prohibited tool bypass', async () => {
  const projectPath = '/tmp/c2a0-allowed-tools-ws';
  const task = '检查电路并验证 allowedTools 空白名称防御';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const cases: Array<{ stepId: string; allowedTools: string[]; expectForbidden?: boolean }> = [
    { stepId: 'opt_empty_str', allowedTools: ['explain', ''] },
    { stepId: 'opt_ws_only', allowedTools: ['explain', '   '] },
    { stepId: 'opt_padded_valid', allowedTools: [' explain '] },
    { stepId: 'opt_padded_shell', allowedTools: ['explain', ' shell '], expectForbidden: true },
  ];

  for (const c of cases) {
    const malformedStep = Object.freeze({
      stepId: c.stepId,
      title: 'Whitespace allowedTools',
      goal: 'Test whitespace rejection',
      kind: 'tool',
      toolName: 'explain',
      allowedTools: Object.freeze(c.allowedTools),
      dependsOn: Object.freeze(['step_inspect']),
      condition: Object.freeze({ type: 'has_scan_id' }),
      status: 'PENDING',
      retrySafety: 'SAFE',
      idempotent: true,
      locked: false,
      origin: 'llm_optional',
    }) as unknown as PlanStep;

    const badPlan = Object.freeze({
      ...basePlan,
      steps: Object.freeze([
        ...basePlan.steps.slice(0, -1),
        malformedStep,
        Object.freeze({ ...report, dependsOn: Object.freeze([...report.dependsOn, c.stepId]) }),
      ]),
    }) as unknown as ExecutionPlan;

    const res = validateExecutionPlan(badPlan, { envelope });
    assert.equal(res.valid, false, `Must reject ${c.stepId}`);
    assert.ok(res.issues.some((i) => i.code === 'INVALID_PLAN' && i.stepId === c.stepId));
    if (c.expectForbidden) {
      assert.ok(
        res.issues.some((i) => i.code === 'FORBIDDEN_TOOL' && i.stepId === c.stepId),
        'Whitespace-padded prohibited tool must also emit FORBIDDEN_TOOL',
      );
    }
    assert.deepEqual(res.topologicalOrder, []);
  }
});

test('C2-A0-18: Existing valid plans (baseline + optional read-only steps) preserve identical validation behavior without mutating frozen plan', async () => {
  const projectPath = '/tmp/c2a0-valid-plan';
  const task = '全面检查 STM32 电路并补充解释步骤';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const validPlan = Object.freeze({
    ...basePlan,
    steps: Object.freeze([
      ...basePlan.steps.slice(0, -1).map((s) => Object.freeze({ ...s, allowedTools: Object.freeze([...s.allowedTools]) })),
      Object.freeze({
        stepId: 'opt_explain_valid',
        title: 'Valid optional explain',
        goal: 'Read-only explanation',
        kind: 'tool' as const,
        toolName: 'explain',
        allowedTools: Object.freeze(['explain']),
        dependsOn: Object.freeze(['step_inspect']),
        condition: Object.freeze({ type: 'has_scan_id' as const }),
        status: 'PENDING' as const,
        retrySafety: 'SAFE' as const,
        idempotent: true,
        locked: false,
        origin: 'llm_optional' as const,
      }),
      Object.freeze({
        ...report,
        allowedTools: Object.freeze([...report.allowedTools]),
        dependsOn: Object.freeze([...report.dependsOn, 'opt_explain_valid']),
      }),
    ]),
  }) as unknown as ExecutionPlan;

  const res = validateExecutionPlan(validPlan, { envelope });
  assert.equal(res.valid, true);
  assert.deepEqual(res.issues, []);
  assert.equal(res.topologicalOrder[0], 'step_scan');
  assert.equal(res.topologicalOrder[res.topologicalOrder.length - 1], 'step_report');
  assert.ok(res.topologicalOrder.includes('opt_explain_valid'));
});

test('C2-A0-R1-01: Planner rejects malicious object entries in allowedTools (broken toString / null-prototype / throwing toPrimitive) without throwing TypeError or mutating frozen plan', async () => {
  const projectPath = '/tmp/c2a0-r1-malicious-entry';
  const task = '检查电路并验证恶意对象 allowedTools 防御';
  const envelope = buildTrustedPlanEnvelope({ task, projectPath, enableAiReview: false });
  const basePlan = await createExecutionPlan({ task, projectPath, enableAiReview: false });
  const report = basePlan.steps[basePlan.steps.length - 1];

  const maliciousToString = Object.freeze({ toString: 'malicious' });
  const nullProtoObj = Object.freeze(Object.create(null) as Record<string, unknown>);
  const throwingPrimitive = Object.freeze({
    [Symbol.toPrimitive]() {
      throw new Error('toPrimitive must never be called');
    },
  });

  const maliciousCases: Array<{ stepId: string; entry: unknown }> = [
    { stepId: 'opt_malicious_tostring', entry: maliciousToString },
    { stepId: 'opt_null_proto', entry: nullProtoObj },
    { stepId: 'opt_throwing_primitive', entry: throwingPrimitive },
  ];

  for (const c of maliciousCases) {
    const frozenAllowedTools = Object.freeze([c.entry]);
    const malformedStep = Object.freeze({
      stepId: c.stepId,
      title: 'Malicious allowedTools entry',
      goal: 'Ensure no implicit string coercion',
      kind: 'tool',
      toolName: 'explain',
      allowedTools: frozenAllowedTools,
      dependsOn: Object.freeze(['step_inspect']),
      condition: Object.freeze({ type: 'has_scan_id' }),
      status: 'PENDING',
      retrySafety: 'SAFE',
      idempotent: true,
      locked: false,
      origin: 'llm_optional',
    }) as unknown as PlanStep;

    const frozenPlan = Object.freeze({
      ...basePlan,
      steps: Object.freeze([
        ...basePlan.steps.slice(0, -1),
        malformedStep,
        Object.freeze({ ...report, dependsOn: Object.freeze([...report.dependsOn, c.stepId]) }),
      ]),
    }) as unknown as ExecutionPlan;

    let res: ReturnType<typeof validateExecutionPlan> | undefined;
    assert.doesNotThrow(() => {
      res = validateExecutionPlan(frozenPlan, { envelope });
    });
    assert.equal(res!.valid, false);
    assert.ok(
      res!.issues.some((i) => i.code === 'INVALID_PLAN' && i.stepId === c.stepId),
      `Expected INVALID_PLAN for ${c.stepId}`,
    );
    assert.deepEqual(res!.topologicalOrder, []);
    assert.strictEqual((malformedStep as unknown as { allowedTools: unknown }).allowedTools, frozenAllowedTools);
    assert.strictEqual(frozenAllowedTools[0], c.entry);
  }
});
