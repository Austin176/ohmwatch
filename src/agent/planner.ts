// SPDX-License-Identifier: AGPL-3.0-only
import { generateId } from '../security/approval.ts';
import type { TypedLlmProvider } from '../llm/provider.ts';
import { isLegacyDisabledFixTool, isProhibitedToolName, mintTrustedPlanFixCapability } from './policy.ts';
import {
  createImmutableStringSetView,
  deepFreezePlain,
  inspectOwnDataProperty,
  stringArraysEqual,
  type ImmutableStringSetView,
} from './safeJson.ts';
import { DEFAULT_TOOL_REGISTRY, isToolSafeToAutoRetry, type UnifiedToolRegistry } from './toolRegistry.ts';
import type { ToolRetrySafety, TrustedPlanFixCapability } from './types.ts';

export const MAX_PLAN_STEPS = 12;

const INTERNAL_OPTIONAL_LLM_TOOLS = new Set<string>('inspect_project query_datasheet explain get_plan verify'.split(' '));
export const isOptionalLlmTool = (toolName: string): boolean => INTERNAL_OPTIONAL_LLM_TOOLS.has(toolName);
export const listOptionalLlmTools = (): readonly string[] => Object.freeze(Array.from(INTERNAL_OPTIONAL_LLM_TOOLS));
export const OPTIONAL_LLM_TOOLS: Readonly<ImmutableStringSetView> = createImmutableStringSetView(INTERNAL_OPTIONAL_LLM_TOOLS);

export type StepExecutionStatus =
  | 'PENDING' | 'RUNNING' | 'OK' | 'REJECTED' | 'ERROR' | 'SKIPPED'
  | 'RETRY' | 'DEGRADED' | 'HALTED' | 'AWAITING_APPROVAL' | 'CANCELLED';

const VALID_STEP_STATUSES = new Set<StepExecutionStatus>(
  'PENDING RUNNING OK REJECTED ERROR SKIPPED RETRY DEGRADED HALTED AWAITING_APPROVAL CANCELLED'.split(' ') as StepExecutionStatus[],
);
const SIMPLE_CONDITION_TYPES = new Set<string>(
  'always provider_available has_scan_id has_candidate_findings explicit_fix_plan_requested'.split(' '),
);

export type PlanCondition =
  | { type: 'always' } | { type: 'provider_available' } | { type: 'has_scan_id' }
  | { type: 'has_candidate_findings' } | { type: 'explicit_fix_plan_requested' }
  | { type: 'step_succeeded'; stepId: string }
  | { type: 'step_status_in'; stepId: string; statuses: readonly StepExecutionStatus[] };

export type PlanStepKind = 'tool' | 'llm_analysis' | 'synthesize_report';

export interface PlanStep {
  stepId: string; title: string; goal: string; kind: PlanStepKind; toolName?: string;
  allowedTools: readonly string[]; argsTemplate?: Record<string, unknown>;
  dependsOn: readonly string[]; condition: PlanCondition; status: StepExecutionStatus;
  retrySafety: ToolRetrySafety; idempotent: boolean; locked: boolean;
  origin: 'deterministic_baseline' | 'llm_optional';
}

export interface ExecutionPlan {
  planId: string; task: string; projectPath: string; createdAt: string;
  explicitFixPlanRequested: boolean; steps: PlanStep[]; warnings: string[];
}

export interface TrustedPlanEnvelope {
  trustedProjectPath: string; trustedTask: string;
  trustedExplicitFixPlanRequested: boolean; requiredBaselineSteps: readonly PlanStep[];
}

export interface PlanValidationIssue {
  code:
    | 'INVALID_PLAN' | 'DUPLICATE_STEP_ID' | 'FORBIDDEN_TOOL' | 'UNKNOWN_OR_UNAUTHORIZED_TOOL'
    | 'OPTIONAL_TOOL_NOT_ALLOWED' | 'UNREQUESTED_FIX_PLAN' | 'DUPLICATE_FIX_PLAN_STEP'
    | 'INVALID_CONDITION' | 'MISSING_DEPENDENCY' | 'CYCLE_DETECTED'
    | 'MISSING_TRUSTED_ENVELOPE' | 'UNTRUSTED_ENVELOPE' | 'ENVELOPE_MISMATCH'
    | 'BASELINE_STEP_MISSING' | 'BASELINE_STEP_TAMPERED' | 'SAFETY_METADATA_TAMPERED'
    | 'REPORT_DEPENDENCY_INCOMPLETE';
  stepId?: string;
  message: string;
}

export interface PlanValidationResult { valid: boolean; issues: PlanValidationIssue[]; topologicalOrder: string[]; }
export type PlannerRegistryView = Pick<UnifiedToolRegistry, 'listForAgent' | 'getToolRetrySafety'>;

export interface BaselinePlanOptions {
  task: string; projectPath: string; explicitFixPlanRequested?: boolean;
  enableAiReview?: boolean; registry?: PlannerRegistryView;
}
export interface CreateExecutionPlanOptions extends BaselinePlanOptions {
  provider?: TypedLlmProvider; maxPlanSteps?: number; strictLlmOptional?: boolean; signal?: AbortSignal;
}
export interface ValidateExecutionPlanOptions {
  registry?: PlannerRegistryView; envelope?: TrustedPlanEnvelope; maxPlanSteps?: number;
}

const NEGATIVE_FIX_PLAN_REGEX =
  /(?:不要|别|无需|无须|不需要|不用|不必|禁止|切勿|暂不|先不要|先不|不生成|不创建|不制定|不运行|不调用|跳过)[^。；\n]{0,16}(?:修复计划|位号分配计划|plan_fix|fix[\s_-]?plan)|(?:don'?t|do\s+not|never|skip|without|no)\s+(?:generate|create|build|prepare|run|call|execute|need)?\s*(?:a\s+)?(?:safe\s+)?(?:fix[\s_-]?plan|plan_fix)\b/i;
const QUESTION_OR_CONDITIONAL_FIX_PLAN_REGEX =
  /[?？]|(?:是否|要不要|能不能|可不可以|可以吗|需不需要|有没有|如果|假如|倘若|若需要|视情况|介绍|解释|说明|什么是|如何|怎么|能力|规则)|\b(?:should\s+we|do\s+we\s+need|can\s+we|whether|if\s+needed|if\s+necessary|explain|describe|what\s+is|how\s+does)\b/i;
const EXPLICIT_FIX_PLAN_POSITIVE_REGEX =
  /(?:(?:生成|创建|制定|建立|输出|起草)(?:一份|一个|受控|安全|自动)?(?:修复计划|位号分配计划|fix\s*plan))|(?:(?:请|帮我|给我|立即|开始)\s*(?:运行|执行|调用)\s*plan_fix\b)|(?:(?:^|[\s,;:.])(?:please\s+)?(?:generate|create|build|prepare|run|execute)\s+(?:a\s+)?(?:safe\s+)?(?:fix[\s_-]?plan|plan_fix)\b)/i;

export function isExplicitFixPlanRequested(task: string, explicitFlag?: boolean): boolean {
  if (explicitFlag !== undefined) return explicitFlag;
  const text = task.trim();
  if (!text || NEGATIVE_FIX_PLAN_REGEX.test(text) || QUESTION_OR_CONDITIONAL_FIX_PLAN_REGEX.test(text)) return false;
  return EXPLICIT_FIX_PLAN_POSITIVE_REGEX.test(text);
}

function resolveStepRetrySafety(kind: PlanStepKind, toolName: string | undefined, registry: PlannerRegistryView): ToolRetrySafety {
  if (kind !== 'tool') return 'SAFE';
  return typeof toolName === 'string' && toolName.trim() ? registry.getToolRetrySafety(toolName.trim(), 'agent') : 'UNSAFE';
}

export function buildDeterministicBaselineSteps(options: BaselinePlanOptions): PlanStep[] {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const fixPlanRequested = isExplicitFixPlanRequested(options.task, options.explicitFixPlanRequested);
  const enableAiReview = options.enableAiReview ?? true;

  const makeStep = (
    stepId: string, title: string, goal: string, kind: PlanStepKind,
    dependsOn: readonly string[], condition: PlanCondition,
    toolName?: string, argsTemplate?: Record<string, unknown>,
  ): PlanStep => {
    const retrySafety = resolveStepRetrySafety(kind, toolName, registry);
    return {
      stepId, title, goal, kind, ...(toolName ? { toolName } : {}),
      allowedTools: toolName ? [toolName] : [], ...(argsTemplate ? { argsTemplate } : {}),
      dependsOn, condition, status: 'PENDING', retrySafety,
      idempotent: isToolSafeToAutoRetry(retrySafety), locked: true, origin: 'deterministic_baseline',
    };
  };

  const steps: PlanStep[] = [
    makeStep('step_scan', '执行工程确定性规则扫描', '在隔离只读副本中检查工程结构、网表与确定性电气/DFM/跨规格书规则，持久化 scanId',
      'tool', [], { type: 'always' }, 'scan', { projectPath: options.projectPath }),
    makeStep('step_inspect', '提取授权工程器件与网络拓扑摘要', '从已持久化的 scanId 读取有界元器件、网络与覆盖率摘要（不重扫、不跨工程）',
      'tool', ['step_scan'], { type: 'has_scan_id' }, 'inspect_project', { scanId: '$context.scanId' }),
    makeStep('step_datasheet', '查询受控 Datasheet 规格书约束', '按工程器件查询受控规格书档案，记录可追溯的 Datasheet 事实来源',
      'tool', ['step_inspect'], { type: 'has_scan_id' }, 'query_datasheet', { scanId: '$context.scanId' }),
  ];

  const reportDeps: string[] = ['step_scan', 'step_inspect', 'step_datasheet'];
  if (enableAiReview) {
    steps.push(
      makeStep('step_semantic_review', '执行 AI 跨手册深度语义审查', '基于有界上下文与受控规格书事实产出未验证候选问题（不得绕过证据验证）',
        'llm_analysis', ['step_inspect', 'step_datasheet'], { type: 'provider_available' }),
      makeStep('step_validate_findings', '验证 AI 候选发现的电路与手册证据', '经由 validate_findings 工具过滤幻觉并锚定 L3/L4 证据',
        'tool', ['step_semantic_review'], { type: 'has_candidate_findings' }, 'validate_findings',
        { scanId: '$context.scanId', findings: '$context.candidateFindings' }),
    );
    reportDeps.push('step_semantic_review', 'step_validate_findings');
  }
  if (fixPlanRequested) {
    steps.push(
      makeStep('step_plan_fix', '生成受控审批修复计划', '仅在用户明确要求时生成冻结的 FixPlan（assign_designator + 人工建议），等待独立人工审批',
        'tool', ['step_scan'], { type: 'explicit_fix_plan_requested' }, 'plan_fix', { scanId: '$context.scanId' }),
    );
    reportDeps.push('step_plan_fix');
  }
  steps.push(
    makeStep('step_report', '汇总已验证证据并生成最终工程报告', '整合确定性扫描、受控 Datasheet 事实、通过验证的 L3/L4 发现与人工修复建议',
      'synthesize_report', Array.from(new Set(reportDeps)), { type: 'always' }),
  );
  return steps;
}

const TRUSTED_PLAN_ENVELOPES = new WeakSet<TrustedPlanEnvelope>();
export const isTrustedPlanEnvelope = (envelope: unknown): envelope is TrustedPlanEnvelope =>
  Boolean(envelope && typeof envelope === 'object' && TRUSTED_PLAN_ENVELOPES.has(envelope as TrustedPlanEnvelope));

export function buildTrustedPlanEnvelope(options: BaselinePlanOptions): TrustedPlanEnvelope {
  const trustedExplicitFixPlanRequested = isExplicitFixPlanRequested(options.task, options.explicitFixPlanRequested);
  const frozenEnvelope: TrustedPlanEnvelope = deepFreezePlain({
    trustedProjectPath: options.projectPath, trustedTask: options.task, trustedExplicitFixPlanRequested,
    requiredBaselineSteps: buildDeterministicBaselineSteps({ ...options, explicitFixPlanRequested: trustedExplicitFixPlanRequested }),
  });
  TRUSTED_PLAN_ENVELOPES.add(frozenEnvelope);
  return frozenEnvelope;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

export function isStepAncestor(candidateAncestorId: string, targetStepId: string, stepById: ReadonlyMap<string, Readonly<PlanStep>>): boolean {
  const visited = new Set<string>();
  const deps = stepById.get(targetStepId)?.dependsOn;
  const stack: string[] = Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === candidateAncestorId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = stepById.get(cur);
    if (node && Array.isArray(node.dependsOn)) for (const d of node.dependsOn) if (typeof d === 'string') stack.push(d);
  }
  return false;
}

function computeTopologicalOrder(stepById: Map<string, PlanStep>): string[] {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of stepById.keys()) { inDegree.set(id, 0); dependents.set(id, []); }
  for (const [id, step] of stepById.entries()) {
    for (const dep of new Set(Array.isArray(step.dependsOn) ? step.dependsOn : [])) {
      if (typeof dep !== 'string' || !dep || dep !== dep.trim() || !stepById.has(dep) || dep === id) continue;
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }
  const queue = Array.from(inDegree.entries()).filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  return order;
}

function validateCondition(
  cond: unknown, stepId: string, allStepIds: Set<string>,
  stepById: Map<string, PlanStep>, dagAcyclic: boolean, issues: PlanValidationIssue[],
): void {
  const pushCondErr = (message: string): void => { issues.push({ code: 'INVALID_CONDITION', stepId, message }); };
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
    pushCondErr(`Step "${stepId}" must define a declarative PlanCondition object.`);
    return;
  }
  const c = cond as Record<string, unknown>;
  const keys = Object.keys(c);
  const type = c.type;
  if (typeof type === 'string' && SIMPLE_CONDITION_TYPES.has(type)) {
    if (keys.length !== 1) pushCondErr(`Step "${stepId}" condition "${type}" contains unsupported extra keys.`);
    return;
  }
  if (type === 'step_succeeded' || type === 'step_status_in') {
    const isStatusIn = type === 'step_status_in';
    const validStatuses = !isStatusIn || (Array.isArray(c.statuses) && c.statuses.length > 0 && c.statuses.every((s) => typeof s === 'string' && VALID_STEP_STATUSES.has(s as StepExecutionStatus)));
    if (keys.length !== (isStatusIn ? 3 : 2) || typeof c.stepId !== 'string' || !allStepIds.has(c.stepId) || !validStatuses) {
      pushCondErr(isStatusIn ? `Step "${stepId}" condition "step_status_in" has invalid stepId or statuses.` : `Step "${stepId}" condition "step_succeeded" references unknown or invalid stepId.`);
      return;
    }
    if (dagAcyclic && !isStepAncestor(c.stepId, stepId, stepById)) {
      pushCondErr(`Step "${stepId}" condition "${type}" references "${c.stepId}", which is not a dependency ancestor of "${stepId}".`);
    }
    return;
  }
  pushCondErr(`Step "${stepId}" uses unsupported condition type "${String(type)}".`);
}

export function validateExecutionPlan(plan: ExecutionPlan, options: ValidateExecutionPlanOptions = {}): PlanValidationResult {
  const issues: PlanValidationIssue[] = [];
  const push = (code: PlanValidationIssue['code'], message: string, stepId?: string) =>
    issues.push(stepId !== undefined ? { code, stepId, message } : { code, message });

  const maxPlanSteps = options.maxPlanSteps ?? MAX_PLAN_STEPS;
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const allowedAgentTools = new Set(registry.listForAgent().map((t) => t.name));

  const envelope = options.envelope;
  if (
    !envelope || !envelope.trustedProjectPath?.trim() || !envelope.trustedTask?.trim() ||
    typeof envelope.trustedExplicitFixPlanRequested !== 'boolean' ||
    !Array.isArray(envelope.requiredBaselineSteps) || envelope.requiredBaselineSteps.length === 0
  ) {
    push('MISSING_TRUSTED_ENVELOPE', 'PlanValidator requires a complete TrustedPlanEnvelope (trustedProjectPath, trustedTask, trustedExplicitFixPlanRequested, requiredBaselineSteps).');
  } else if (!isTrustedPlanEnvelope(envelope)) {
    push('UNTRUSTED_ENVELOPE', 'TrustedPlanEnvelope was not minted by trusted buildTrustedPlanEnvelope(); forged or plain JSON envelopes are rejected.');
  }
  if (!plan || !plan.planId?.trim() || !plan.createdAt?.trim() || !plan.task?.trim() || !plan.projectPath?.trim()) {
    push('INVALID_PLAN', 'Plan must include non-empty planId, createdAt, task, and projectPath.');
  }
  if (envelope) {
    if (plan.projectPath !== envelope.trustedProjectPath) push('ENVELOPE_MISMATCH', `Plan projectPath "${plan.projectPath}" does not match trustedProjectPath "${envelope.trustedProjectPath}".`);
    if (plan.task !== envelope.trustedTask) push('ENVELOPE_MISMATCH', 'Plan task does not match trustedTask in TrustedPlanEnvelope.');
    if (plan.explicitFixPlanRequested !== envelope.trustedExplicitFixPlanRequested) {
      push('ENVELOPE_MISMATCH', `Plan explicitFixPlanRequested (${String(plan.explicitFixPlanRequested)}) does not match trustedExplicitFixPlanRequested (${String(envelope.trustedExplicitFixPlanRequested)}).`);
    }
  }
  if (!Array.isArray(plan?.steps) || plan.steps.length === 0) {
    push('INVALID_PLAN', 'Plan must contain at least one step.');
    return { valid: false, issues, topologicalOrder: [] };
  }
  if (plan.steps.length > maxPlanSteps) push('INVALID_PLAN', `Plan has ${plan.steps.length} steps, exceeding maxPlanSteps (${maxPlanSteps}).`);

  const baselineById = new Map<string, PlanStep>((envelope?.requiredBaselineSteps ?? []).map((b) => [b.stepId, b]));
  const stepById = new Map<string, PlanStep>();
  for (const step of plan.steps) {
    const idCheck = inspectOwnDataProperty(step, 'stepId', false, 'Step');
    if (!idCheck.ok) { push('INVALID_PLAN', idCheck.message); continue; }
    const rawId = idCheck.value;
    if (typeof rawId !== 'string' || !rawId.trim()) { push('INVALID_PLAN', 'Every step must have a non-empty stepId.'); continue; }
    if (rawId !== rawId.trim()) { push('INVALID_PLAN', `Step ID "${rawId}" must not contain leading or trailing whitespace.`, rawId); continue; }
    if (stepById.has(rawId)) { push('DUPLICATE_STEP_ID', `Duplicate stepId "${rawId}" in plan.`, rawId); continue; }
    const tplCheck = inspectOwnDataProperty(step, 'argsTemplate', false, 'Step');
    if (!tplCheck.ok) { push('INVALID_PLAN', tplCheck.message, rawId); continue; }
    stepById.set(rawId, step);
  }

  const allStepIds = new Set(stepById.keys());
  const topologicalOrder = computeTopologicalOrder(stepById);
  const dagAcyclic = topologicalOrder.length === allStepIds.size;
  if (!dagAcyclic) push('CYCLE_DETECTED', 'Execution plan contains a dependency cycle (not a valid DAG).');

  let planFixCount = 0;
  for (const step of plan.steps) {
    const idCheck = inspectOwnDataProperty(step, 'stepId', false, 'Step');
    if (!idCheck.ok || typeof idCheck.value !== 'string' || !idCheck.value || idCheck.value !== idCheck.value.trim()) continue;
    const id = idCheck.value;
    const isBaselineId = baselineById.has(id);

    if (step.kind !== 'tool' && step.kind !== 'llm_analysis' && step.kind !== 'synthesize_report') push('INVALID_PLAN', `Invalid step kind "${String(step.kind)}".`, id);
    if (!VALID_STEP_STATUSES.has(step.status)) push('INVALID_PLAN', `Step "${id}" has invalid execution status "${String(step.status)}".`, id);
    if (!isBaselineId && (step.locked !== false || step.origin !== 'llm_optional')) {
      push('BASELINE_STEP_TAMPERED', `Non-baseline step "${id}" cannot claim locked=true or origin="deterministic_baseline".`, id);
    }

    const rawAllowedTools: unknown = step.allowedTools;
    const allowedToolsIsArray = Array.isArray(rawAllowedTools);
    const validAllowedToolNames: string[] = [];
    if (!allowedToolsIsArray) {
      push('INVALID_PLAN', `Step "${id}" allowedTools must be an array of valid tool names.`, id);
    } else {
      for (const entry of rawAllowedTools) {
        if (typeof entry !== 'string') {
          push('INVALID_PLAN', `Step "${id}" allowedTools contains a non-string value (type: ${entry === null ? 'null' : typeof entry}).`, id);
        } else if (!entry || entry !== entry.trim()) {
          push('INVALID_PLAN', `Step "${id}" allowedTools contains an empty or whitespace-padded tool name.`, id);
          const trimmed = entry.trim();
          if (trimmed && (isProhibitedToolName(trimmed) || isLegacyDisabledFixTool(trimmed))) push('FORBIDDEN_TOOL', `Step "${id}" references prohibited tool "${trimmed}".`, id);
        } else {
          validAllowedToolNames.push(entry);
        }
      }
    }

    for (const [kind, reqId] of [['llm_analysis', 'step_semantic_review'], ['synthesize_report', 'step_report']] as const) {
      if (step.kind === kind && !(id === reqId && step.locked === true && step.origin === 'deterministic_baseline' && allowedToolsIsArray && validAllowedToolNames.length === 0 && step.toolName === undefined && baselineById.has(reqId))) {
        push('BASELINE_STEP_TAMPERED', `Step "${id}" uses kind "${kind}", which is strictly restricted to locked deterministic_baseline "${reqId}" with allowedTools=[] and toolName=undefined present in requiredBaselineSteps.`, id);
      }
    }
    if ((step.toolName === 'validate_findings' || validAllowedToolNames.includes('validate_findings')) &&
        !(id === 'step_validate_findings' && step.kind === 'tool' && step.toolName === 'validate_findings' && step.locked === true && step.origin === 'deterministic_baseline' && baselineById.has('step_validate_findings'))) {
      push(isBaselineId ? 'BASELINE_STEP_TAMPERED' : 'OPTIONAL_TOOL_NOT_ALLOWED', `Step "${id}" references "validate_findings", which is strictly restricted to locked deterministic_baseline "step_validate_findings" present in requiredBaselineSteps.`, id);
    }

    const toolNamesToCheck: string[] = [];
    if (step.kind === 'tool') {
      if (typeof step.toolName !== 'string' || !step.toolName || step.toolName !== step.toolName.trim()) {
        push('INVALID_PLAN', `Tool step "${id}" must specify a non-empty toolName without leading/trailing whitespace.`, id);
      } else {
        toolNamesToCheck.push(step.toolName);
        if (allowedToolsIsArray && !validAllowedToolNames.includes(step.toolName)) push('INVALID_PLAN', `Tool step "${id}" allowedTools must include "${step.toolName}".`, id);
      }
    } else if (step.toolName !== undefined) {
      push('INVALID_PLAN', `Non-tool step "${id}" (${step.kind}) must not declare toolName.`, id);
    }
    toolNamesToCheck.push(...validAllowedToolNames);

    let toolAllowedInRegistry = true;
    for (const toolName of toolNamesToCheck) {
      if (isProhibitedToolName(toolName) || isLegacyDisabledFixTool(toolName)) {
        toolAllowedInRegistry = false; push('FORBIDDEN_TOOL', `Step "${id}" references prohibited tool "${toolName}".`, id);
      } else if (!allowedAgentTools.has(toolName)) {
        toolAllowedInRegistry = false; push('UNKNOWN_OR_UNAUTHORIZED_TOOL', `Step "${id}" references unknown or non-agent tool "${toolName}".`, id);
      } else if (!isBaselineId && !isOptionalLlmTool(toolName)) {
        push('OPTIONAL_TOOL_NOT_ALLOWED', `Optional LLM step "${id}" is not allowed to invoke "${toolName}" (restricted to OPTIONAL_LLM_TOOLS).`, id);
      }
    }

    if (step.kind !== 'tool' || toolAllowedInRegistry) {
      const expectedSafety = resolveStepRetrySafety(step.kind, step.toolName, registry);
      const expectedIdempotent = isToolSafeToAutoRetry(expectedSafety);
      if (step.retrySafety !== expectedSafety || step.idempotent !== expectedIdempotent) {
        push('SAFETY_METADATA_TAMPERED', `Step "${id}" retrySafety/idempotent (${step.retrySafety}/${String(step.idempotent)}) does not match trusted Registry semantics (${expectedSafety}/${String(expectedIdempotent)}).`, id);
      }
    }
    if (step.toolName === 'plan_fix') {
      planFixCount++;
      if (!(envelope ? envelope.trustedExplicitFixPlanRequested : plan.explicitFixPlanRequested)) {
        push('UNREQUESTED_FIX_PLAN', `Step "${id}" schedules plan_fix without explicit user fix-plan request.`, id);
      }
    }

    if (!Array.isArray(step.dependsOn)) {
      push('INVALID_PLAN', `Step "${id}" dependsOn must be an array of valid stepIds.`, id);
    } else {
      for (const dep of step.dependsOn) {
        if (typeof dep !== 'string' || !dep || dep !== dep.trim()) push('INVALID_PLAN', `Step "${id}" dependsOn contains empty or whitespace-padded stepId "${String(dep)}".`, id);
        else if (dep === id) push('CYCLE_DETECTED', `Step "${id}" cannot depend on itself.`, id);
        else if (!allStepIds.has(dep)) push('MISSING_DEPENDENCY', `Step "${id}" depends on unknown step "${dep}".`, id);
      }
    }
    validateCondition(step.condition, id, allStepIds, stepById, dagAcyclic, issues);
  }

  if (planFixCount > 1) push('DUPLICATE_FIX_PLAN_STEP', `Plan contains ${planFixCount} plan_fix steps; at most one trusted baseline step_plan_fix is allowed.`);

  for (const base of envelope?.requiredBaselineSteps ?? []) {
    const actual = stepById.get(base.stepId);
    if (!actual) { push('BASELINE_STEP_MISSING', `Trusted baseline step "${base.stepId}" was deleted from the plan.`, base.stepId); continue; }
    const actualDeps = Array.isArray(actual.dependsOn) ? actual.dependsOn : null;
    const depsValid = actualDeps !== null && (base.stepId === 'step_report'
      ? base.dependsOn.every((d) => actualDeps.includes(d)) && actualDeps.every((d) => base.dependsOn.includes(d) || (!baselineById.has(d) && allStepIds.has(d)))
      : stringArraysEqual(actualDeps, base.dependsOn));
    const tplCheck = inspectOwnDataProperty(actual, 'argsTemplate', false, 'Step');
    if (
      !tplCheck.ok || actual.title !== base.title || actual.goal !== base.goal || actual.kind !== base.kind ||
      actual.toolName !== base.toolName || actual.retrySafety !== base.retrySafety || actual.idempotent !== base.idempotent ||
      actual.locked !== true || actual.origin !== 'deterministic_baseline' || !stringArraysEqual(actual.allowedTools, base.allowedTools) ||
      stableJson(tplCheck.value ?? null) !== stableJson(base.argsTemplate ?? null) ||
      stableJson(actual.condition) !== stableJson(base.condition) || !depsValid
    ) {
      push('BASELINE_STEP_TAMPERED', `Trusted baseline step "${base.stepId}" immutable fields were modified.`, base.stepId);
    }
  }

  if (!stepById.get('step_report')) {
    if (!baselineById.has('step_report')) push('BASELINE_STEP_MISSING', 'Final step "step_report" is missing from the plan.', 'step_report');
  } else if (dagAcyclic) {
    for (const id of stepById.keys()) {
      if (id !== 'step_report' && !isStepAncestor(id, 'step_report', stepById)) {
        push('REPORT_DEPENDENCY_INCOMPLETE', `Final step "step_report" does not depend on enabled step "${id}" (directly or transitively).`, 'step_report');
      }
    }
  }

  return { valid: issues.length === 0, issues, topologicalOrder: issues.length === 0 ? topologicalOrder : [] };
}

interface RawOptionalStepProposal {
  stepId?: unknown; title?: unknown; goal?: unknown; kind?: unknown;
  toolName?: unknown; argsTemplate?: unknown; dependsOn?: unknown; condition?: unknown;
}

function parseOptionalStepsFromLlmText(text: string): RawOptionalStepProposal[] {
  const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()) as { optionalSteps?: unknown };
  return parsed && typeof parsed === 'object' && Array.isArray(parsed.optionalSteps) ? (parsed.optionalSteps as RawOptionalStepProposal[]) : [];
}

function toOptionalPlanStep(raw: RawOptionalStepProposal, registry: PlannerRegistryView): PlanStep {
  const stepId = typeof raw.stepId === 'string' ? raw.stepId.trim() : '';
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : stepId;
  const goal = typeof raw.goal === 'string' && raw.goal.trim() ? raw.goal.trim() : title;
  const kind = (raw.kind === 'llm_analysis' ? 'llm_analysis' : 'tool') as PlanStepKind;
  const toolName = kind === 'tool' && typeof raw.toolName === 'string' ? raw.toolName.trim() : undefined;
  const dependsOn = Array.isArray(raw.dependsOn)
    ? raw.dependsOn.filter((d): d is string => typeof d === 'string' && Boolean(d.trim())).map((d) => d.trim())
    : ['step_inspect'];
  const retrySafety = resolveStepRetrySafety(kind, toolName, registry);
  return {
    stepId, title, goal, kind, ...(toolName !== undefined ? { toolName } : {}),
    allowedTools: toolName ? [toolName] : [],
    ...(raw.argsTemplate && typeof raw.argsTemplate === 'object' && !Array.isArray(raw.argsTemplate) ? { argsTemplate: raw.argsTemplate as Record<string, unknown> } : {}),
    dependsOn, condition: (raw.condition ?? { type: 'has_scan_id' }) as PlanCondition,
    status: 'PENDING', retrySafety, idempotent: isToolSafeToAutoRetry(retrySafety), locked: false, origin: 'llm_optional',
  };
}

const cloneBaselineSteps = (steps: readonly PlanStep[]): PlanStep[] =>
  steps.map((s) => ({ ...s, dependsOn: [...s.dependsOn], allowedTools: [...s.allowedTools], ...(s.argsTemplate ? { argsTemplate: { ...s.argsTemplate } } : {}) }));

export async function createExecutionPlan(options: CreateExecutionPlanOptions): Promise<ExecutionPlan> {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const maxPlanSteps = options.maxPlanSteps ?? MAX_PLAN_STEPS;
  const envelope = buildTrustedPlanEnvelope({
    task: options.task, projectPath: options.projectPath,
    explicitFixPlanRequested: options.explicitFixPlanRequested, enableAiReview: options.enableAiReview, registry,
  });
  const baselineSteps = envelope.requiredBaselineSteps;
  const baselineIds = new Set(baselineSteps.map((s) => s.stepId));
  const warnings: string[] = [];
  const acceptedOptionalSteps: PlanStep[] = [];

  if (options.provider) {
    const allowedOptionalTools = registry.listForAgent().map((t) => t.name).filter(isOptionalLlmTool);
    const rejectProposal = (code: string, msg: string) => {
      if (options.strictLlmOptional) throw new Error(`Plan validation error [${code}]: ${msg}`);
      warnings.push(msg);
    };
    try {
      const resp = await options.provider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 OhmWatch 任务规划助手。你只能提出可选只读补充分析步骤（optionalSteps），不得删除或修改基础审查步骤，不得添加 scan 或 plan_fix，不得调用禁止工具（shell/exec/approve/apply）。' +
              `允许的可选只读工具白名单：${allowedOptionalTools.join(', ')}。仅输出 JSON：{"optionalSteps":[{stepId,title,goal,kind,toolName,argsTemplate,dependsOn,condition}]}。`,
          },
          { role: 'user', content: `任务：${options.task}\n已有基线步骤：${baselineSteps.map((s) => s.stepId).join(', ')}` },
        ],
        signal: options.signal,
      });
      for (const raw of parseOptionalStepsFromLlmText(resp.text)) {
        const cand = toOptionalPlanStep(raw, registry);
        if (baselineIds.has(cand.stepId)) rejectProposal('BASELINE_STEP_TAMPERED', `LLM attempted to override trusted baseline step "${cand.stepId}" — rejected.`);
        else if (cand.kind !== 'tool') rejectProposal('BASELINE_STEP_TAMPERED', `LLM optional step "${cand.stepId}" requested disallowed kind "${cand.kind}" (only read-only tool steps allowed) — rejected.`);
        else if (!cand.toolName || !isOptionalLlmTool(cand.toolName)) rejectProposal('OPTIONAL_TOOL_NOT_ALLOWED', `LLM optional step "${cand.stepId}" requested disallowed tool "${cand.toolName ?? ''}" — rejected.`);
        else acceptedOptionalSteps.push(cand);
      }
    } catch (err) {
      if (options.strictLlmOptional) throw err;
      warnings.push(`LLM optional planning degraded to deterministic baseline: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const mergedSteps = cloneBaselineSteps(baselineSteps);
  const reportIndex = mergedSteps.findIndex((s) => s.stepId === 'step_report');
  if (acceptedOptionalSteps.length > 0 && reportIndex >= 0) {
    mergedSteps.splice(reportIndex, 0, ...acceptedOptionalSteps);
    const reportStep = mergedSteps[mergedSteps.length - 1];
    reportStep.dependsOn = Array.from(new Set([...reportStep.dependsOn, ...acceptedOptionalSteps.map((s) => s.stepId)]));
  }

  const plan: ExecutionPlan = {
    planId: generateId('agtplan'), task: options.task, projectPath: options.projectPath,
    createdAt: new Date().toISOString(), explicitFixPlanRequested: envelope.trustedExplicitFixPlanRequested,
    steps: mergedSteps, warnings,
  };

  const validation = validateExecutionPlan(plan, { registry, envelope, maxPlanSteps });
  if (!validation.valid) {
    if (acceptedOptionalSteps.length > 0 && !options.strictLlmOptional) {
      warnings.push(`Rejected invalid LLM optional steps (${validation.issues.map((i) => `${i.code}:${i.message}`).join('; ')}); reverted to deterministic baseline.`);
      const fallbackPlan: ExecutionPlan = { ...plan, steps: cloneBaselineSteps(baselineSteps) };
      const fallbackCheck = validateExecutionPlan(fallbackPlan, { registry, envelope, maxPlanSteps });
      if (!fallbackCheck.valid) throw new Error(`Plan validation error: ${fallbackCheck.issues.map((i) => `${i.code}: ${i.message}`).join('; ')}`);
      return fallbackPlan;
    }
    throw new Error(`Plan validation error: ${validation.issues.map((i) => `${i.code}: ${i.message}`).join('; ')}`);
  }
  return plan;
}

export function authorizeValidatedPlanFixStep(params: {
  plan: ExecutionPlan; envelope: TrustedPlanEnvelope;
  authorizedProjectId: string; authorizedProjectPath: string; registry?: PlannerRegistryView;
}): TrustedPlanFixCapability {
  const authId = params.authorizedProjectId.trim(), authPath = params.authorizedProjectPath.trim();
  if (!authId || !authPath) throw new Error('Policy error [POLICY_VIOLATION]: authorizedProjectId and authorizedProjectPath are required to authorize plan_fix.');
  if (!params.envelope.trustedExplicitFixPlanRequested) throw new Error('Policy error [POLICY_VIOLATION]: cannot authorize plan_fix when trustedExplicitFixPlanRequested is false.');
  const validation = validateExecutionPlan(params.plan, { registry: params.registry, envelope: params.envelope });
  if (!validation.valid) throw new Error(`Policy error [POLICY_VIOLATION]: plan failed PlanValidator (${validation.issues.map((i) => i.code).join(', ')}).`);
  const fixStep = params.plan.steps.find((s) => s.stepId === 'step_plan_fix' && s.toolName === 'plan_fix' && s.locked === true && s.origin === 'deterministic_baseline');
  if (!fixStep) throw new Error('Policy error [POLICY_VIOLATION]: validated plan does not contain trusted baseline step_plan_fix.');
  return mintTrustedPlanFixCapability({ planId: params.plan.planId, authorizedProjectId: authId, authorizedProjectPath: authPath });
}
