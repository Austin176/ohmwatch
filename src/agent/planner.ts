// SPDX-License-Identifier: AGPL-3.0-only
import { generateId } from '../security/approval.ts';
import type { TypedLlmProvider } from '../llm/provider.ts';
import {
  isLegacyDisabledFixTool,
  isProhibitedToolName,
  mintTrustedPlanFixCapability,
} from './policy.ts';
import {
  DEFAULT_TOOL_REGISTRY,
  isToolSafeToAutoRetry,
  type UnifiedToolRegistry,
} from './toolRegistry.ts';
import type { ToolRetrySafety, TrustedPlanFixCapability } from './types.ts';

export const MAX_PLAN_STEPS = 12;

/**
 * Independent read-only tool whitelist for LLM-proposed optional steps.
 * `scan` (writes ScanRecord), `plan_fix` (writes FixPlan), and `validate_findings`
 * (locked deterministic baseline `step_validate_findings` only, Rev.2.3 §10/§11)
 * are strictly excluded so only the trusted deterministic baseline can schedule them.
 * Underlying Set is kept module-private so external callers cannot mutate it via Set.prototype.
 */
const INTERNAL_OPTIONAL_LLM_TOOLS = new Set<string>([
  'inspect_project',
  'query_datasheet',
  'explain',
  'get_plan',
  'verify',
]);

export function isOptionalLlmTool(toolName: string): boolean {
  return INTERNAL_OPTIONAL_LLM_TOOLS.has(toolName);
}

export function listOptionalLlmTools(): readonly string[] {
  return Object.freeze(Array.from(INTERNAL_OPTIONAL_LLM_TOOLS));
}

export const OPTIONAL_LLM_TOOLS: Readonly<{
  readonly size: number;
  has(toolName: string): boolean;
  values(): IterableIterator<string>;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  forEach(callbackfn: (value: string, value2: string) => void): void;
  [Symbol.iterator](): IterableIterator<string>;
}> = Object.freeze({
  get size(): number {
    return INTERNAL_OPTIONAL_LLM_TOOLS.size;
  },
  has(toolName: string): boolean {
    return INTERNAL_OPTIONAL_LLM_TOOLS.has(toolName);
  },
  values(): IterableIterator<string> {
    return INTERNAL_OPTIONAL_LLM_TOOLS.values();
  },
  keys(): IterableIterator<string> {
    return INTERNAL_OPTIONAL_LLM_TOOLS.keys();
  },
  entries(): IterableIterator<[string, string]> {
    return INTERNAL_OPTIONAL_LLM_TOOLS.entries();
  },
  forEach(callbackfn: (value: string, value2: string) => void): void {
    for (const v of INTERNAL_OPTIONAL_LLM_TOOLS) {
      callbackfn(v, v);
    }
  },
  [Symbol.iterator](): IterableIterator<string> {
    return INTERNAL_OPTIONAL_LLM_TOOLS[Symbol.iterator]();
  },
});

export type StepExecutionStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'OK'
  | 'REJECTED'
  | 'ERROR'
  | 'SKIPPED'
  | 'RETRY'
  | 'DEGRADED'
  | 'HALTED'
  | 'AWAITING_APPROVAL'
  | 'CANCELLED';

const VALID_STEP_STATUSES = new Set<StepExecutionStatus>([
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
]);

/**
 * Finite declarative condition union for plan steps.
 * Arbitrary JavaScript expressions, `eval`, and `new Function` are strictly prohibited.
 */
export type PlanCondition =
  | { type: 'always' }
  | { type: 'provider_available' }
  | { type: 'has_scan_id' }
  | { type: 'has_candidate_findings' }
  | { type: 'explicit_fix_plan_requested' }
  | { type: 'step_succeeded'; stepId: string }
  | { type: 'step_status_in'; stepId: string; statuses: readonly StepExecutionStatus[] };

export type PlanStepKind = 'tool' | 'llm_analysis' | 'synthesize_report';

export interface PlanStep {
  stepId: string;
  title: string;
  goal: string;
  kind: PlanStepKind;
  toolName?: string;
  allowedTools: readonly string[];
  argsTemplate?: Record<string, unknown>;
  dependsOn: readonly string[];
  condition: PlanCondition;
  /** Mutable runtime execution status (validated against VALID_STEP_STATUSES, not frozen to PENDING). */
  status: StepExecutionStatus;
  /** Trusted retry safety derived strictly from UnifiedToolRegistry metadata (never model-controlled). */
  retrySafety: ToolRetrySafety;
  /** True strictly when `retrySafety === 'SAFE'` (never inferred from tool name strings). */
  idempotent: boolean;
  /** Trusted baseline steps cannot be removed or modified by LLM augmentation. */
  locked: boolean;
  origin: 'deterministic_baseline' | 'llm_optional';
}

export interface ExecutionPlan {
  planId: string;
  task: string;
  projectPath: string;
  createdAt: string;
  explicitFixPlanRequested: boolean;
  steps: PlanStep[];
  warnings: string[];
}

/**
 * Trusted Plan Envelope supplied by trusted caller code (never extracted from model outputs).
 * Binds immutable plan-level metadata together with the trusted deterministic baseline steps.
 */
export interface TrustedPlanEnvelope {
  trustedProjectPath: string;
  trustedTask: string;
  trustedExplicitFixPlanRequested: boolean;
  requiredBaselineSteps: readonly PlanStep[];
}

export interface PlanValidationIssue {
  code:
    | 'INVALID_PLAN'
    | 'DUPLICATE_STEP_ID'
    | 'FORBIDDEN_TOOL'
    | 'UNKNOWN_OR_UNAUTHORIZED_TOOL'
    | 'OPTIONAL_TOOL_NOT_ALLOWED'
    | 'UNREQUESTED_FIX_PLAN'
    | 'DUPLICATE_FIX_PLAN_STEP'
    | 'INVALID_CONDITION'
    | 'MISSING_DEPENDENCY'
    | 'CYCLE_DETECTED'
    | 'MISSING_TRUSTED_ENVELOPE'
    | 'UNTRUSTED_ENVELOPE'
    | 'ENVELOPE_MISMATCH'
    | 'BASELINE_STEP_MISSING'
    | 'BASELINE_STEP_TAMPERED'
    | 'SAFETY_METADATA_TAMPERED'
    | 'REPORT_DEPENDENCY_INCOMPLETE';
  stepId?: string;
  message: string;
}

export interface PlanValidationResult {
  valid: boolean;
  issues: PlanValidationIssue[];
  topologicalOrder: string[];
}

export type PlannerRegistryView = Pick<UnifiedToolRegistry, 'listForAgent' | 'getToolRetrySafety'>;

export interface BaselinePlanOptions {
  task: string;
  projectPath: string;
  explicitFixPlanRequested?: boolean;
  enableAiReview?: boolean;
  registry?: PlannerRegistryView;
}

export interface CreateExecutionPlanOptions extends BaselinePlanOptions {
  /** Optional LLM provider for proposing additional optional read-only analysis steps only. */
  provider?: TypedLlmProvider;
  /** Maximum total steps allowed in the merged plan (default 12). */
  maxPlanSteps?: number;
  /** If true, invalid LLM optional steps fail planning instead of degrading to deterministic baseline. */
  strictLlmOptional?: boolean;
  signal?: AbortSignal;
}

export interface ValidateExecutionPlanOptions {
  registry?: PlannerRegistryView;
  /**
   * Mandatory trusted Plan Envelope built by trusted caller code.
   * PlanValidator refuses integrity acceptance if missing or incomplete (fail-closed).
   */
  envelope?: TrustedPlanEnvelope;
  maxPlanSteps?: number;
}

// Negation / prohibition takes highest precedence over any positive phrase
const NEGATIVE_FIX_PLAN_REGEX =
  /(?:不要|别|无需|无须|不需要|不用|不必|禁止|切勿|暂不|先不要|先不|不生成|不创建|不制定|不运行|不调用|跳过)[^。；\n]{0,16}(?:修复计划|位号分配计划|plan_fix|fix[\s_-]?plan)|(?:don'?t|do\s+not|never|skip|without|no)\s+(?:generate|create|build|prepare|run|call|execute|need)?\s*(?:a\s+)?(?:safe\s+)?(?:fix[\s_-]?plan|plan_fix)\b/i;

// Interrogative / conditional / informational phrasing must never default-trigger FixPlan creation
const QUESTION_OR_CONDITIONAL_FIX_PLAN_REGEX =
  /[?？]|(?:是否|要不要|能不能|可不可以|可以吗|需不需要|有没有|如果|假如|倘若|若需要|视情况|介绍|解释|说明|什么是|如何|怎么|能力|规则)|\b(?:should\s+we|do\s+we\s+need|can\s+we|whether|if\s+needed|if\s+necessary|explain|describe|what\s+is|how\s+does)\b/i;

// Only explicit imperative creation/execution requests match (bare `plan_fix` mention removed)
const EXPLICIT_FIX_PLAN_POSITIVE_REGEX =
  /(?:(?:生成|创建|制定|建立|输出|起草)(?:一份|一个|受控|安全|自动)?(?:修复计划|位号分配计划|fix\s*plan))|(?:(?:请|帮我|给我|立即|开始)\s*(?:运行|执行|调用)\s*plan_fix\b)|(?:(?:^|[\s,;:.])(?:please\s+)?(?:generate|create|build|prepare|run|execute)\s+(?:a\s+)?(?:safe\s+)?(?:fix[\s_-]?plan|plan_fix)\b)/i;

/**
 * Determines whether the user explicitly requested a persisted FixPlan (`plan_fix`).
 * Precedence:
 * 1. Trusted caller parameter `explicitFlag` ALWAYS overrides natural language.
 * 2. Negative/prohibitive expressions override positive keywords -> false.
 * 3. Questions, conditionals, and informational queries -> false.
 * 4. Only unambiguous imperative creation/execution requests -> true.
 */
export function isExplicitFixPlanRequested(task: string, explicitFlag?: boolean): boolean {
  if (explicitFlag !== undefined) return explicitFlag;
  const text = task.trim();
  if (!text) return false;
  if (NEGATIVE_FIX_PLAN_REGEX.test(text)) return false;
  if (QUESTION_OR_CONDITIONAL_FIX_PLAN_REGEX.test(text)) return false;
  return EXPLICIT_FIX_PLAN_POSITIVE_REGEX.test(text);
}

function resolveStepRetrySafety(
  kind: PlanStepKind,
  toolName: string | undefined,
  registry: PlannerRegistryView,
): ToolRetrySafety {
  if (kind !== 'tool') {
    // Pure in-memory synthesis / LLM analysis steps do not persist WorkflowStore records
    return 'SAFE';
  }
  if (typeof toolName !== 'string' || !toolName.trim()) {
    return 'UNSAFE';
  }
  return registry.getToolRetrySafety(toolName.trim(), 'agent');
}

/**
 * Generates the trusted deterministic baseline steps for hardware audit tasks.
 * Retry safety metadata is derived strictly from UnifiedToolRegistry descriptors (never tool-name heuristics).
 */
export function buildDeterministicBaselineSteps(options: BaselinePlanOptions): PlanStep[] {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const fixPlanRequested = isExplicitFixPlanRequested(options.task, options.explicitFixPlanRequested);
  const enableAiReview = options.enableAiReview ?? true;

  const makeToolBaselineStep = (params: {
    stepId: string;
    title: string;
    goal: string;
    toolName: string;
    argsTemplate?: Record<string, unknown>;
    dependsOn: readonly string[];
    condition: PlanCondition;
  }): PlanStep => {
    const retrySafety = resolveStepRetrySafety('tool', params.toolName, registry);
    return {
      stepId: params.stepId,
      title: params.title,
      goal: params.goal,
      kind: 'tool',
      toolName: params.toolName,
      allowedTools: [params.toolName],
      ...(params.argsTemplate ? { argsTemplate: params.argsTemplate } : {}),
      dependsOn: params.dependsOn,
      condition: params.condition,
      status: 'PENDING',
      retrySafety,
      idempotent: isToolSafeToAutoRetry(retrySafety),
      locked: true,
      origin: 'deterministic_baseline',
    };
  };

  const steps: PlanStep[] = [
    makeToolBaselineStep({
      stepId: 'step_scan',
      title: '执行工程确定性规则扫描',
      goal: '在隔离只读副本中检查工程结构、网表与确定性电气/DFM/跨规格书规则，持久化 scanId',
      toolName: 'scan',
      argsTemplate: { projectPath: options.projectPath },
      dependsOn: [],
      condition: { type: 'always' },
    }),
    makeToolBaselineStep({
      stepId: 'step_inspect',
      title: '提取授权工程器件与网络拓扑摘要',
      goal: '从已持久化的 scanId 读取有界元器件、网络与覆盖率摘要（不重扫、不跨工程）',
      toolName: 'inspect_project',
      argsTemplate: { scanId: '$context.scanId' },
      dependsOn: ['step_scan'],
      condition: { type: 'has_scan_id' },
    }),
    makeToolBaselineStep({
      stepId: 'step_datasheet',
      title: '查询受控 Datasheet 规格书约束',
      goal: '按工程器件查询受控规格书档案，记录可追溯的 Datasheet 事实来源',
      toolName: 'query_datasheet',
      argsTemplate: { scanId: '$context.scanId' },
      dependsOn: ['step_inspect'],
      condition: { type: 'has_scan_id' },
    }),
  ];

  const reportDeps: string[] = ['step_scan', 'step_inspect', 'step_datasheet'];

  if (enableAiReview) {
    steps.push(
      {
        stepId: 'step_semantic_review',
        title: '执行 AI 跨手册深度语义审查',
        goal: '基于有界上下文与受控规格书事实产出未验证候选问题（不得绕过证据验证）',
        kind: 'llm_analysis',
        allowedTools: [],
        dependsOn: ['step_inspect', 'step_datasheet'],
        condition: { type: 'provider_available' },
        status: 'PENDING',
        retrySafety: 'SAFE',
        idempotent: true,
        locked: true,
        origin: 'deterministic_baseline',
      },
      makeToolBaselineStep({
        stepId: 'step_validate_findings',
        title: '验证 AI 候选发现的电路与手册证据',
        goal: '经由 validate_findings 工具过滤幻觉并锚定 L3/L4 证据',
        toolName: 'validate_findings',
        argsTemplate: {
          scanId: '$context.scanId',
          findings: '$context.candidateFindings',
        },
        dependsOn: ['step_semantic_review'],
        condition: { type: 'has_candidate_findings' },
      }),
    );
    reportDeps.push('step_semantic_review', 'step_validate_findings');
  }

  if (fixPlanRequested) {
    steps.push(
      makeToolBaselineStep({
        stepId: 'step_plan_fix',
        title: '生成受控审批修复计划',
        goal: '仅在用户明确要求时生成冻结的 FixPlan（assign_designator + 人工建议），等待独立人工审批',
        toolName: 'plan_fix',
        argsTemplate: { scanId: '$context.scanId' },
        dependsOn: ['step_scan'],
        condition: { type: 'explicit_fix_plan_requested' },
      }),
    );
    reportDeps.push('step_plan_fix');
  }

  steps.push({
    stepId: 'step_report',
    title: '汇总已验证证据并生成最终工程报告',
    goal: '整合确定性扫描、受控 Datasheet 事实、通过验证的 L3/L4 发现与人工修复建议',
    kind: 'synthesize_report',
    allowedTools: [],
    dependsOn: Array.from(new Set(reportDeps)),
    condition: { type: 'always' },
    status: 'PENDING',
    retrySafety: 'SAFE',
    idempotent: true,
    locked: true,
    origin: 'deterministic_baseline',
  });

  return steps;
}

/**
 * Unforgeable runtime brand registry for `TrustedPlanEnvelope` objects minted by
 * `buildTrustedPlanEnvelope()`. Plain JSON objects or LLM-crafted envelopes are rejected fail-closed.
 */
const TRUSTED_PLAN_ENVELOPES = new WeakSet<TrustedPlanEnvelope>();

function deepFreezePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => deepFreezePlain(item))) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = deepFreezePlain(v);
    }
  }
  return Object.freeze(out) as T;
}

/**
 * Returns true strictly if `envelope` was minted by trusted `buildTrustedPlanEnvelope()`.
 */
export function isTrustedPlanEnvelope(envelope: unknown): envelope is TrustedPlanEnvelope {
  return Boolean(
    envelope && typeof envelope === 'object' && TRUSTED_PLAN_ENVELOPES.has(envelope as TrustedPlanEnvelope),
  );
}

/**
 * Constructs an immutable, unforgeable TrustedPlanEnvelope from trusted caller options.
 */
export function buildTrustedPlanEnvelope(options: BaselinePlanOptions): TrustedPlanEnvelope {
  const trustedExplicitFixPlanRequested = isExplicitFixPlanRequested(
    options.task,
    options.explicitFixPlanRequested,
  );
  const requiredBaselineSteps = buildDeterministicBaselineSteps({
    ...options,
    explicitFixPlanRequested: trustedExplicitFixPlanRequested,
  });
  const frozenEnvelope: TrustedPlanEnvelope = deepFreezePlain({
    trustedProjectPath: options.projectPath,
    trustedTask: options.task,
    trustedExplicitFixPlanRequested,
    requiredBaselineSteps,
  });
  TRUSTED_PLAN_ENVELOPES.add(frozenEnvelope);
  return frozenEnvelope;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function stringListEqual(a: readonly string[], b: readonly string[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isStepAncestor(
  candidateAncestorId: string,
  targetStepId: string,
  stepById: ReadonlyMap<string, Readonly<PlanStep>>,
): boolean {
  const visited = new Set<string>();
  const targetDeps = stepById.get(targetStepId)?.dependsOn;
  const stack: string[] = Array.isArray(targetDeps)
    ? targetDeps.filter((dep): dep is string => typeof dep === 'string')
    : [];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === candidateAncestorId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = stepById.get(cur);
    if (node && Array.isArray(node.dependsOn)) {
      for (const dep of node.dependsOn) {
        if (typeof dep === 'string') stack.push(dep);
      }
    }
  }
  return false;
}

function validateCondition(
  cond: unknown,
  stepId: string,
  allStepIds: Set<string>,
  stepById: Map<string, PlanStep>,
  dagAcyclic: boolean,
  issues: PlanValidationIssue[],
): void {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
    issues.push({
      code: 'INVALID_CONDITION',
      stepId,
      message: `Step "${stepId}" must define a declarative PlanCondition object.`,
    });
    return;
  }
  const c = cond as Record<string, unknown>;
  const keys = Object.keys(c);
  const type = c.type;

  if (
    type === 'always' ||
    type === 'provider_available' ||
    type === 'has_scan_id' ||
    type === 'has_candidate_findings' ||
    type === 'explicit_fix_plan_requested'
  ) {
    if (keys.length !== 1) {
      issues.push({
        code: 'INVALID_CONDITION',
        stepId,
        message: `Step "${stepId}" condition "${type}" contains unsupported extra keys.`,
      });
    }
    return;
  }

  if (type === 'step_succeeded') {
    if (keys.length !== 2 || typeof c.stepId !== 'string' || !allStepIds.has(c.stepId)) {
      issues.push({
        code: 'INVALID_CONDITION',
        stepId,
        message: `Step "${stepId}" condition "step_succeeded" references unknown or invalid stepId.`,
      });
      return;
    }
    if (dagAcyclic && !isStepAncestor(c.stepId, stepId, stepById)) {
      issues.push({
        code: 'INVALID_CONDITION',
        stepId,
        message: `Step "${stepId}" condition "step_succeeded" references "${c.stepId}", which is not a dependency ancestor of "${stepId}".`,
      });
    }
    return;
  }

  if (type === 'step_status_in') {
    const validStatuses =
      Array.isArray(c.statuses) &&
      c.statuses.length > 0 &&
      c.statuses.every((s) => typeof s === 'string' && VALID_STEP_STATUSES.has(s as StepExecutionStatus));
    if (keys.length !== 3 || typeof c.stepId !== 'string' || !allStepIds.has(c.stepId) || !validStatuses) {
      issues.push({
        code: 'INVALID_CONDITION',
        stepId,
        message: `Step "${stepId}" condition "step_status_in" has invalid stepId or statuses.`,
      });
      return;
    }
    if (dagAcyclic && !isStepAncestor(c.stepId, stepId, stepById)) {
      issues.push({
        code: 'INVALID_CONDITION',
        stepId,
        message: `Step "${stepId}" condition "step_status_in" references "${c.stepId}", which is not a dependency ancestor of "${stepId}".`,
      });
    }
    return;
  }

  issues.push({
    code: 'INVALID_CONDITION',
    stepId,
    message: `Step "${stepId}" uses unsupported condition type "${String(type)}".`,
  });
}

/**
 * PlanValidator: strictly validates any ExecutionPlan against the TrustedPlanEnvelope,
 * Agent tool whitelist, OPTIONAL_LLM_TOOLS boundary, Policy Engine prohibitions,
 * Registry retrySafety semantics, declarative condition & ancestor constraints,
 * DAG acyclicity, full baseline field immutability, and report dependency completeness.
 */
export function validateExecutionPlan(
  plan: ExecutionPlan,
  options: ValidateExecutionPlanOptions = {},
): PlanValidationResult {
  const issues: PlanValidationIssue[] = [];
  const maxPlanSteps = options.maxPlanSteps ?? MAX_PLAN_STEPS;
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const allowedAgentTools = new Set(registry.listForAgent().map((t) => t.name));

  // P1-3 & Phase 2C-B: Fail-closed if TrustedPlanEnvelope is missing, forged, or incomplete
  const envelope = options.envelope;
  if (
    !envelope ||
    !envelope.trustedProjectPath?.trim() ||
    !envelope.trustedTask?.trim() ||
    typeof envelope.trustedExplicitFixPlanRequested !== 'boolean' ||
    !Array.isArray(envelope.requiredBaselineSteps) ||
    envelope.requiredBaselineSteps.length === 0
  ) {
    issues.push({
      code: 'MISSING_TRUSTED_ENVELOPE',
      message:
        'PlanValidator requires a complete TrustedPlanEnvelope (trustedProjectPath, trustedTask, trustedExplicitFixPlanRequested, requiredBaselineSteps).',
    });
  } else if (!isTrustedPlanEnvelope(envelope)) {
    issues.push({
      code: 'UNTRUSTED_ENVELOPE',
      message:
        'TrustedPlanEnvelope was not minted by trusted buildTrustedPlanEnvelope(); forged or plain JSON envelopes are rejected.',
    });
  }

  if (!plan || !plan.planId?.trim() || !plan.createdAt?.trim() || !plan.task?.trim() || !plan.projectPath?.trim()) {
    issues.push({
      code: 'INVALID_PLAN',
      message: 'Plan must include non-empty planId, createdAt, task, and projectPath.',
    });
  }

  if (envelope) {
    if (plan.projectPath !== envelope.trustedProjectPath) {
      issues.push({
        code: 'ENVELOPE_MISMATCH',
        message: `Plan projectPath "${plan.projectPath}" does not match trustedProjectPath "${envelope.trustedProjectPath}".`,
      });
    }
    if (plan.task !== envelope.trustedTask) {
      issues.push({
        code: 'ENVELOPE_MISMATCH',
        message: 'Plan task does not match trustedTask in TrustedPlanEnvelope.',
      });
    }
    if (plan.explicitFixPlanRequested !== envelope.trustedExplicitFixPlanRequested) {
      issues.push({
        code: 'ENVELOPE_MISMATCH',
        message: `Plan explicitFixPlanRequested (${String(plan.explicitFixPlanRequested)}) does not match trustedExplicitFixPlanRequested (${String(envelope.trustedExplicitFixPlanRequested)}).`,
      });
    }
  }

  if (!Array.isArray(plan?.steps) || plan.steps.length === 0) {
    issues.push({ code: 'INVALID_PLAN', message: 'Plan must contain at least one step.' });
    return { valid: false, issues, topologicalOrder: [] };
  }
  if (plan.steps.length > maxPlanSteps) {
    issues.push({
      code: 'INVALID_PLAN',
      message: `Plan has ${plan.steps.length} steps, exceeding maxPlanSteps (${maxPlanSteps}).`,
    });
  }

  const baselineById = new Map<string, PlanStep>();
  for (const b of envelope?.requiredBaselineSteps ?? []) {
    baselineById.set(b.stepId, b);
  }

  const hasInheritedProp = (obj: object, prop: string): boolean => {
    let proto = Object.getPrototypeOf(obj);
    while (proto !== null) {
      if (Object.getOwnPropertyDescriptor(proto, prop) !== undefined) return true;
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  };

  const inspectStepOwnProp = (
    stepObj: unknown,
    prop: string,
  ): { ok: true; present: boolean; value: unknown } | { ok: false; reason: string } => {
    if (!stepObj || typeof stepObj !== 'object' || Array.isArray(stepObj)) {
      return { ok: false, reason: 'Step must be a plain object.' };
    }
    const desc = Object.getOwnPropertyDescriptor(stepObj, prop);
    if (!desc) {
      if (hasInheritedProp(stepObj, prop)) {
        return { ok: false, reason: `Step property "${prop}" inherited from prototype chain is forbidden.` };
      }
      return { ok: true, present: false, value: undefined };
    }
    if (desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
      return { ok: false, reason: `Step property "${prop}" accessor getter/setter is forbidden.` };
    }
    return { ok: true, present: true, value: desc.value };
  };

  const stepById = new Map<string, PlanStep>();
  for (const step of plan.steps) {
    const idCheck = inspectStepOwnProp(step, 'stepId');
    if (!idCheck.ok) {
      issues.push({ code: 'INVALID_PLAN', message: idCheck.reason });
      continue;
    }
    const rawId = idCheck.value;
    if (typeof rawId !== 'string' || rawId.length === 0 || rawId.trim().length === 0) {
      issues.push({ code: 'INVALID_PLAN', message: 'Every step must have a non-empty stepId.' });
      continue;
    }
    if (rawId !== rawId.trim()) {
      issues.push({
        code: 'INVALID_PLAN',
        stepId: rawId,
        message: `Step ID "${rawId}" must not contain leading or trailing whitespace.`,
      });
      continue;
    }
    if (stepById.has(rawId)) {
      issues.push({ code: 'DUPLICATE_STEP_ID', stepId: rawId, message: `Duplicate stepId "${rawId}" in plan.` });
      continue;
    }
    // Check own-property descriptor of `argsTemplate` without triggering accessors before baseline check
    const tplPropCheck = inspectStepOwnProp(step, 'argsTemplate');
    if (!tplPropCheck.ok) {
      issues.push({ code: 'INVALID_PLAN', stepId: rawId, message: tplPropCheck.reason });
      continue;
    }
    stepById.set(rawId, step);
  }

  const allStepIds = new Set(stepById.keys());

  // Kahn's algorithm for DAG acyclicity & topological order
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of allStepIds) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, step] of stepById.entries()) {
    const rawDeps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    for (const dep of new Set(rawDeps)) {
      if (typeof dep !== 'string' || dep.length === 0 || dep !== dep.trim()) continue;
      if (!allStepIds.has(dep) || dep === id) continue;
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    topologicalOrder.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  const dagAcyclic = topologicalOrder.length === allStepIds.size;
  if (!dagAcyclic) {
    issues.push({
      code: 'CYCLE_DETECTED',
      message: 'Execution plan contains a dependency cycle (not a valid DAG).',
    });
  }

  let planFixCount = 0;

  for (const step of plan.steps) {
    const idCheck = inspectStepOwnProp(step, 'stepId');
    if (!idCheck.ok) {
      continue;
    }
    const id = idCheck.value;
    if (typeof id !== 'string' || id.length === 0 || id !== id.trim()) {
      continue;
    }
    const isBaselineId = baselineById.has(id);

    if (step.kind !== 'tool' && step.kind !== 'llm_analysis' && step.kind !== 'synthesize_report') {
      issues.push({ code: 'INVALID_PLAN', stepId: id, message: `Invalid step kind "${String(step.kind)}".` });
    }

    if (!VALID_STEP_STATUSES.has(step.status)) {
      issues.push({
        code: 'INVALID_PLAN',
        stepId: id,
        message: `Step "${id}" has invalid execution status "${String(step.status)}".`,
      });
    }

    // Never trust model-supplied `locked` or `origin` on non-baseline steps
    if (!isBaselineId && (step.locked !== false || step.origin !== 'llm_optional')) {
      issues.push({
        code: 'BASELINE_STEP_TAMPERED',
        stepId: id,
        message: `Non-baseline step "${id}" cannot claim locked=true or origin="deterministic_baseline".`,
      });
    }

    const rawAllowedTools: unknown = step.allowedTools;
    const allowedToolsIsArray = Array.isArray(rawAllowedTools);
    const validAllowedToolNames: string[] = [];

    if (!allowedToolsIsArray) {
      issues.push({
        code: 'INVALID_PLAN',
        stepId: id,
        message: `Step "${id}" allowedTools must be an array of valid tool names.`,
      });
    } else {
      for (const entry of rawAllowedTools) {
        if (typeof entry !== 'string') {
          const entryType = entry === null ? 'null' : typeof entry;
          issues.push({
            code: 'INVALID_PLAN',
            stepId: id,
            message: `Step "${id}" allowedTools contains a non-string value (type: ${entryType}).`,
          });
          continue;
        }
        if (entry.length === 0 || entry !== entry.trim()) {
          issues.push({
            code: 'INVALID_PLAN',
            stepId: id,
            message: `Step "${id}" allowedTools contains an empty or whitespace-padded tool name.`,
          });
          const trimmedEntry = entry.trim();
          if (trimmedEntry.length > 0 && (isProhibitedToolName(trimmedEntry) || isLegacyDisabledFixTool(trimmedEntry))) {
            issues.push({
              code: 'FORBIDDEN_TOOL',
              stepId: id,
              message: `Step "${id}" references prohibited tool "${trimmedEntry}".`,
            });
          }
          continue;
        }
        validAllowedToolNames.push(entry);
      }
    }

    // Rev.2.3 §10/§11: Strict locked baseline admission for `llm_analysis`, `validate_findings`, and `synthesize_report`
    if (step.kind === 'llm_analysis') {
      const hasValidSemanticBaseline =
        id === 'step_semantic_review' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        allowedToolsIsArray &&
        validAllowedToolNames.length === 0 &&
        step.toolName === undefined &&
        baselineById.has('step_semantic_review');
      if (!hasValidSemanticBaseline) {
        issues.push({
          code: 'BASELINE_STEP_TAMPERED',
          stepId: id,
          message:
            `Step "${id}" uses kind "llm_analysis", which is strictly restricted to locked deterministic_baseline ` +
            `"step_semantic_review" with allowedTools=[] and toolName=undefined present in requiredBaselineSteps.`,
        });
      }
    }

    if (step.kind === 'synthesize_report') {
      const hasValidReportBaseline =
        id === 'step_report' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        allowedToolsIsArray &&
        validAllowedToolNames.length === 0 &&
        step.toolName === undefined &&
        baselineById.has('step_report');
      if (!hasValidReportBaseline) {
        issues.push({
          code: 'BASELINE_STEP_TAMPERED',
          stepId: id,
          message:
            `Step "${id}" uses kind "synthesize_report", which is strictly restricted to locked deterministic_baseline ` +
            `"step_report" with allowedTools=[] and toolName=undefined present in requiredBaselineSteps.`,
        });
      }
    }

    if (step.toolName === 'validate_findings' || validAllowedToolNames.includes('validate_findings')) {
      const hasValidValidateBaseline =
        id === 'step_validate_findings' &&
        step.kind === 'tool' &&
        step.toolName === 'validate_findings' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        baselineById.has('step_validate_findings');
      if (!hasValidValidateBaseline) {
        issues.push({
          code: isBaselineId ? 'BASELINE_STEP_TAMPERED' : 'OPTIONAL_TOOL_NOT_ALLOWED',
          stepId: id,
          message:
            `Step "${id}" references "validate_findings", which is strictly restricted to locked deterministic_baseline ` +
            `"step_validate_findings" present in requiredBaselineSteps.`,
        });
      }
    }

    const toolNamesToCheck: string[] = [];
    if (step.kind === 'tool') {
      if (typeof step.toolName !== 'string' || step.toolName.length === 0 || step.toolName !== step.toolName.trim()) {
        issues.push({
          code: 'INVALID_PLAN',
          stepId: id,
          message: `Tool step "${id}" must specify a non-empty toolName without leading/trailing whitespace.`,
        });
      } else {
        toolNamesToCheck.push(step.toolName);
        if (allowedToolsIsArray && !validAllowedToolNames.includes(step.toolName)) {
          issues.push({
            code: 'INVALID_PLAN',
            stepId: id,
            message: `Tool step "${id}" allowedTools must include "${step.toolName}".`,
          });
        }
      }
    } else if (step.toolName !== undefined) {
      issues.push({
        code: 'INVALID_PLAN',
        stepId: id,
        message: `Non-tool step "${id}" (${step.kind}) must not declare toolName.`,
      });
    }

    for (const t of validAllowedToolNames) {
      toolNamesToCheck.push(t);
    }

    let toolAllowedInRegistry = true;
    for (const toolName of toolNamesToCheck) {
      if (isProhibitedToolName(toolName) || isLegacyDisabledFixTool(toolName)) {
        toolAllowedInRegistry = false;
        issues.push({
          code: 'FORBIDDEN_TOOL',
          stepId: id,
          message: `Step "${id}" references prohibited tool "${toolName}".`,
        });
      } else if (!allowedAgentTools.has(toolName)) {
        toolAllowedInRegistry = false;
        issues.push({
          code: 'UNKNOWN_OR_UNAUTHORIZED_TOOL',
          stepId: id,
          message: `Step "${id}" references unknown or non-agent tool "${toolName}".`,
        });
      } else if (!isBaselineId && !isOptionalLlmTool(toolName)) {
        issues.push({
          code: 'OPTIONAL_TOOL_NOT_ALLOWED',
          stepId: id,
          message: `Optional LLM step "${id}" is not allowed to invoke "${toolName}" (restricted to OPTIONAL_LLM_TOOLS).`,
        });
      }
    }

    // P1-2: Verify step retrySafety & idempotent strictly match trusted Registry metadata
    if (step.kind !== 'tool' || toolAllowedInRegistry) {
      const expectedSafety = resolveStepRetrySafety(step.kind, step.toolName, registry);
      const expectedIdempotent = isToolSafeToAutoRetry(expectedSafety);
      if (step.retrySafety !== expectedSafety || step.idempotent !== expectedIdempotent) {
        issues.push({
          code: 'SAFETY_METADATA_TAMPERED',
          stepId: id,
          message: `Step "${id}" retrySafety/idempotent (${step.retrySafety}/${String(step.idempotent)}) does not match trusted Registry semantics (${expectedSafety}/${String(expectedIdempotent)}).`,
        });
      }
    }

    if (step.toolName === 'plan_fix') {
      planFixCount++;
      const trustedFixAllowed = envelope
        ? envelope.trustedExplicitFixPlanRequested
        : plan.explicitFixPlanRequested;
      if (!trustedFixAllowed) {
        issues.push({
          code: 'UNREQUESTED_FIX_PLAN',
          stepId: id,
          message: `Step "${id}" schedules plan_fix without explicit user fix-plan request.`,
        });
      }
    }

    if (!Array.isArray(step.dependsOn)) {
      issues.push({
        code: 'INVALID_PLAN',
        stepId: id,
        message: `Step "${id}" dependsOn must be an array of valid stepIds.`,
      });
    } else {
      for (const dep of step.dependsOn) {
        if (typeof dep !== 'string' || dep.length === 0 || dep !== dep.trim()) {
          issues.push({
            code: 'INVALID_PLAN',
            stepId: id,
            message: `Step "${id}" dependsOn contains empty or whitespace-padded stepId "${String(dep)}".`,
          });
        } else if (dep === id) {
          issues.push({
            code: 'CYCLE_DETECTED',
            stepId: id,
            message: `Step "${id}" cannot depend on itself.`,
          });
        } else if (!allStepIds.has(dep)) {
          issues.push({
            code: 'MISSING_DEPENDENCY',
            stepId: id,
            message: `Step "${id}" depends on unknown step "${dep}".`,
          });
        }
      }
    }

    validateCondition(step.condition, id, allStepIds, stepById, dagAcyclic, issues);
  }

  if (planFixCount > 1) {
    issues.push({
      code: 'DUPLICATE_FIX_PLAN_STEP',
      message: `Plan contains ${planFixCount} plan_fix steps; at most one trusted baseline step_plan_fix is allowed.`,
    });
  }

  // P1-3: Full immutable-field verification of every trusted baseline step (excluding mutable `status`)
  for (const baseStep of envelope?.requiredBaselineSteps ?? []) {
    const actual = stepById.get(baseStep.stepId);
    if (!actual) {
      issues.push({
        code: 'BASELINE_STEP_MISSING',
        stepId: baseStep.stepId,
        message: `Trusted baseline step "${baseStep.stepId}" was deleted from the plan.`,
      });
      continue;
    }

    const isReport = baseStep.stepId === 'step_report';
    const actualDeps = Array.isArray(actual.dependsOn) ? actual.dependsOn : null;
    const depsValid =
      actualDeps !== null &&
      (isReport
        ? baseStep.dependsOn.every((d) => actualDeps.includes(d)) &&
          actualDeps.every(
            (d) => baseStep.dependsOn.includes(d) || (!baselineById.has(d) && allStepIds.has(d)),
          )
        : stringListEqual(actualDeps, baseStep.dependsOn));

    const actualTplCheck = inspectStepOwnProp(actual, 'argsTemplate');
    const actualArgsTemplateValue = actualTplCheck.ok ? actualTplCheck.value : undefined;

    if (
      !actualTplCheck.ok ||
      actual.title !== baseStep.title ||
      actual.goal !== baseStep.goal ||
      actual.kind !== baseStep.kind ||
      actual.toolName !== baseStep.toolName ||
      actual.retrySafety !== baseStep.retrySafety ||
      actual.idempotent !== baseStep.idempotent ||
      actual.locked !== true ||
      actual.origin !== 'deterministic_baseline' ||
      !stringListEqual(actual.allowedTools, baseStep.allowedTools) ||
      stableJson(actualArgsTemplateValue ?? null) !== stableJson(baseStep.argsTemplate ?? null) ||
      stableJson(actual.condition) !== stableJson(baseStep.condition) ||
      !depsValid
    ) {
      issues.push({
        code: 'BASELINE_STEP_TAMPERED',
        stepId: baseStep.stepId,
        message: `Trusted baseline step "${baseStep.stepId}" immutable fields were modified.`,
      });
    }
  }

  // Ensure step_report exists and depends on every other enabled step
  const reportStep = stepById.get('step_report');
  if (!reportStep) {
    if (!baselineById.has('step_report')) {
      issues.push({
        code: 'BASELINE_STEP_MISSING',
        stepId: 'step_report',
        message: 'Final step "step_report" is missing from the plan.',
      });
    }
  } else if (dagAcyclic) {
    for (const [id] of stepById.entries()) {
      if (id === 'step_report') continue;
      if (!isStepAncestor(id, 'step_report', stepById)) {
        issues.push({
          code: 'REPORT_DEPENDENCY_INCOMPLETE',
          stepId: 'step_report',
          message: `Final step "step_report" does not depend on enabled step "${id}" (directly or transitively).`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    topologicalOrder: issues.length === 0 ? topologicalOrder : [],
  };
}

interface RawOptionalStepProposal {
  stepId?: unknown;
  title?: unknown;
  goal?: unknown;
  kind?: unknown;
  toolName?: unknown;
  argsTemplate?: unknown;
  dependsOn?: unknown;
  condition?: unknown;
}

function parseOptionalStepsFromLlmText(text: string): RawOptionalStepProposal[] {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned) as { optionalSteps?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.optionalSteps)) {
    return [];
  }
  return parsed.optionalSteps as RawOptionalStepProposal[];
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
  const condition = (raw.condition ?? { type: 'has_scan_id' }) as PlanCondition;
  const argsTemplate =
    raw.argsTemplate && typeof raw.argsTemplate === 'object' && !Array.isArray(raw.argsTemplate)
      ? (raw.argsTemplate as Record<string, unknown>)
      : undefined;

  // Never trust model-supplied `locked`, `origin`, `retrySafety`, or `idempotent`:
  // derive execution safety strictly from UnifiedToolRegistry metadata.
  const retrySafety = resolveStepRetrySafety(kind, toolName, registry);
  return {
    stepId,
    title,
    goal,
    kind,
    ...(toolName !== undefined ? { toolName } : {}),
    allowedTools: toolName ? [toolName] : [],
    ...(argsTemplate ? { argsTemplate } : {}),
    dependsOn,
    condition,
    status: 'PENDING',
    retrySafety,
    idempotent: isToolSafeToAutoRetry(retrySafety),
    locked: false,
    origin: 'llm_optional',
  };
}

/**
 * Creates and validates a structured ExecutionPlan bound to a TrustedPlanEnvelope.
 * - Deterministic baseline steps are always built by trusted code.
 * - Optional LLM provider may only propose supplementary read-only steps from OPTIONAL_LLM_TOOLS;
 *   it can never delete or alter baseline steps, nor add `scan` or `plan_fix`.
 * - Planner never executes tools.
 */
export async function createExecutionPlan(options: CreateExecutionPlanOptions): Promise<ExecutionPlan> {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const maxPlanSteps = options.maxPlanSteps ?? MAX_PLAN_STEPS;
  const envelope = buildTrustedPlanEnvelope({
    task: options.task,
    projectPath: options.projectPath,
    explicitFixPlanRequested: options.explicitFixPlanRequested,
    enableAiReview: options.enableAiReview,
    registry,
  });
  const baselineSteps = envelope.requiredBaselineSteps;
  const baselineIds = new Set(baselineSteps.map((s) => s.stepId));
  const warnings: string[] = [];
  const acceptedOptionalSteps: PlanStep[] = [];

  if (options.provider) {
    const allowedOptionalTools = registry
      .listForAgent()
      .map((t) => t.name)
      .filter((name) => isOptionalLlmTool(name));
    try {
      const resp = await options.provider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 OhmWatch 任务规划助手。你只能提出可选只读补充分析步骤（optionalSteps），' +
              '不得删除或修改基础审查步骤，不得添加 scan 或 plan_fix，不得调用禁止工具（shell/exec/approve/apply）。' +
              `允许的可选只读工具白名单：${allowedOptionalTools.join(', ')}。` +
              '仅输出 JSON：{"optionalSteps":[{stepId,title,goal,kind,toolName,argsTemplate,dependsOn,condition}]}。',
          },
          {
            role: 'user',
            content: `任务：${options.task}\n已有基线步骤：${baselineSteps.map((s) => s.stepId).join(', ')}`,
          },
        ],
        signal: options.signal,
      });

      const rawProposals = parseOptionalStepsFromLlmText(resp.text);
      for (const raw of rawProposals) {
        const candidate = toOptionalPlanStep(raw, registry);
        if (baselineIds.has(candidate.stepId)) {
          const msg = `LLM attempted to override trusted baseline step "${candidate.stepId}" — rejected.`;
          if (options.strictLlmOptional) {
            throw new Error(`Plan validation error [BASELINE_STEP_TAMPERED]: ${msg}`);
          }
          warnings.push(msg);
          continue;
        }
        if (candidate.kind !== 'tool') {
          const msg = `LLM optional step "${candidate.stepId}" requested disallowed kind "${candidate.kind}" (only read-only tool steps allowed) — rejected.`;
          if (options.strictLlmOptional) {
            throw new Error(`Plan validation error [BASELINE_STEP_TAMPERED]: ${msg}`);
          }
          warnings.push(msg);
          continue;
        }
        if (candidate.kind === 'tool' && (!candidate.toolName || !isOptionalLlmTool(candidate.toolName))) {
          const msg = `LLM optional step "${candidate.stepId}" requested disallowed tool "${candidate.toolName ?? ''}" — rejected.`;
          if (options.strictLlmOptional) {
            throw new Error(`Plan validation error [OPTIONAL_TOOL_NOT_ALLOWED]: ${msg}`);
          }
          warnings.push(msg);
          continue;
        }
        acceptedOptionalSteps.push(candidate);
      }
    } catch (err) {
      if (options.strictLlmOptional) throw err;
      warnings.push(
        `LLM optional planning degraded to deterministic baseline: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Merge: keep all trusted baseline steps intact, insert optional steps before step_report,
  // and ensure step_report depends on every enabled optional step.
  const mergedSteps: PlanStep[] = baselineSteps.map((s) => ({
    ...s,
    dependsOn: [...s.dependsOn],
    allowedTools: [...s.allowedTools],
    ...(s.argsTemplate ? { argsTemplate: { ...s.argsTemplate } } : {}),
  }));

  const reportIndex = mergedSteps.findIndex((s) => s.stepId === 'step_report');
  if (acceptedOptionalSteps.length > 0 && reportIndex >= 0) {
    mergedSteps.splice(reportIndex, 0, ...acceptedOptionalSteps);
    const reportStep = mergedSteps[mergedSteps.length - 1];
    reportStep.dependsOn = Array.from(
      new Set([...reportStep.dependsOn, ...acceptedOptionalSteps.map((s) => s.stepId)]),
    );
  }

  const plan: ExecutionPlan = {
    planId: generateId('agtplan'),
    task: options.task,
    projectPath: options.projectPath,
    createdAt: new Date().toISOString(),
    explicitFixPlanRequested: envelope.trustedExplicitFixPlanRequested,
    steps: mergedSteps,
    warnings,
  };

  const validation = validateExecutionPlan(plan, {
    registry,
    envelope,
    maxPlanSteps,
  });

  if (!validation.valid) {
    if (acceptedOptionalSteps.length > 0 && !options.strictLlmOptional) {
      warnings.push(
        `Rejected invalid LLM optional steps (${validation.issues.map((i) => `${i.code}:${i.message}`).join('; ')}); reverted to deterministic baseline.`,
      );
      const fallbackPlan: ExecutionPlan = {
        ...plan,
        steps: baselineSteps.map((s) => ({
          ...s,
          dependsOn: [...s.dependsOn],
          allowedTools: [...s.allowedTools],
          ...(s.argsTemplate ? { argsTemplate: { ...s.argsTemplate } } : {}),
        })),
      };
      const fallbackCheck = validateExecutionPlan(fallbackPlan, {
        registry,
        envelope,
        maxPlanSteps,
      });
      if (!fallbackCheck.valid) {
        throw new Error(
          `Plan validation error: ${fallbackCheck.issues.map((i) => `${i.code}: ${i.message}`).join('; ')}`,
        );
      }
      return fallbackPlan;
    }

    throw new Error(
      `Plan validation error: ${validation.issues.map((i) => `${i.code}: ${i.message}`).join('; ')}`,
    );
  }

  return plan;
}

/**
 * Issues an unforgeable `TrustedPlanFixCapability` ONLY after `PlanValidator` confirms that:
 * 1. The plan passes full validation against the caller's `TrustedPlanEnvelope`;
 * 2. `envelope.trustedExplicitFixPlanRequested` is explicitly `true`;
 * 3. The trusted deterministic baseline `step_plan_fix` exists, is locked, and targets `plan_fix`.
 *
 * Designed as the sole trusted authorization handoff to future Phase 2C Executor.
 */
export function authorizeValidatedPlanFixStep(params: {
  plan: ExecutionPlan;
  envelope: TrustedPlanEnvelope;
  authorizedProjectId: string;
  authorizedProjectPath: string;
  registry?: PlannerRegistryView;
}): TrustedPlanFixCapability {
  const authId = params.authorizedProjectId.trim();
  const authPath = params.authorizedProjectPath.trim();
  if (!authId || !authPath) {
    throw new Error(
      'Policy error [POLICY_VIOLATION]: authorizedProjectId and authorizedProjectPath are required to authorize plan_fix.',
    );
  }
  if (!params.envelope.trustedExplicitFixPlanRequested) {
    throw new Error(
      'Policy error [POLICY_VIOLATION]: cannot authorize plan_fix when trustedExplicitFixPlanRequested is false.',
    );
  }

  const validation = validateExecutionPlan(params.plan, {
    registry: params.registry,
    envelope: params.envelope,
  });
  if (!validation.valid) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: plan failed PlanValidator (${validation.issues.map((i) => i.code).join(', ')}).`,
    );
  }

  const fixStep = params.plan.steps.find(
    (s) =>
      s.stepId === 'step_plan_fix' &&
      s.toolName === 'plan_fix' &&
      s.locked === true &&
      s.origin === 'deterministic_baseline',
  );
  if (!fixStep) {
    throw new Error(
      'Policy error [POLICY_VIOLATION]: validated plan does not contain trusted baseline step_plan_fix.',
    );
  }

  return mintTrustedPlanFixCapability({
    planId: params.plan.planId,
    authorizedProjectId: authId,
    authorizedProjectPath: authPath,
  });
}
