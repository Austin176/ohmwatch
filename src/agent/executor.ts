import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { TypedLlmProvider } from '../llm/provider.ts';
import { canonicalJson, generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath } from '../security/pathGuard.ts';
import {
  buildTrustedPlanEnvelope,
  createExecutionPlan,
  isTrustedPlanEnvelope,
  validateExecutionPlan,
  type ExecutionPlan,
  type PlanStep,
  type PlanStepKind,
  type StepExecutionStatus,
  type TrustedPlanEnvelope,
} from './planner.ts';
import { DEFAULT_TOOL_REGISTRY, type UnifiedToolRegistry } from './toolRegistry.ts';
import type { ToolDispatchOutcome, ToolRetrySafety } from './types.ts';

export const DEFAULT_EXECUTOR_BUDGET_MS = 120_000;
export const DEFAULT_EXECUTOR_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CONTEXT_BYTES = 512 * 1024;
const MAX_AUDIT_REF_CHARS = 512;
const MAX_ERROR_MESSAGE_CHARS = 512;

/**
 * Tools supported by Phase 2C-B / 2C-C1 deterministic read-only Serial Executor Core.
 * `plan_fix` is explicitly excluded until Phase 2C-E one-time capability tokens are implemented.
 */
const PHASE_2CB_SUPPORTED_TOOLS: ReadonlySet<string> = new Set([
  'scan',
  'inspect_project',
  'query_datasheet',
]);

/**
 * All 7 declarative `PlanCondition` types supported by the Phase 2C-C1 DAG Scheduler.
 * Kept module-private so external callers cannot mutate the underlying Set at runtime.
 * Unknown condition types are rejected fail-closed (never defaulted to true; no JS eval).
 */
const INTERNAL_SUPPORTED_PLAN_CONDITIONS = new Set<string>([
  'always',
  'provider_available',
  'has_scan_id',
  'has_candidate_findings',
  'explicit_fix_plan_requested',
  'step_succeeded',
  'step_status_in',
]);

export function isSupportedPlanCondition(conditionType: string): boolean {
  return INTERNAL_SUPPORTED_PLAN_CONDITIONS.has(conditionType);
}

export function listSupportedPlanConditions(): readonly string[] {
  return Object.freeze(Array.from(INTERNAL_SUPPORTED_PLAN_CONDITIONS));
}

const ALL_STEP_STATUSES: ReadonlySet<string> = new Set<StepExecutionStatus>([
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
 * Strict finite state transition table for step execution.
 * Terminal states have zero outgoing transitions and can NEVER be reverted or promoted to `OK`.
 */
export const VALID_STEP_TRANSITIONS: Readonly<Record<StepExecutionStatus, readonly StepExecutionStatus[]>> =
  Object.freeze({
    PENDING: Object.freeze<StepExecutionStatus[]>(['RUNNING', 'SKIPPED', 'HALTED', 'CANCELLED', 'REJECTED']),
    RUNNING: Object.freeze<StepExecutionStatus[]>([
      'OK',
      'DEGRADED',
      'ERROR',
      'REJECTED',
      'RETRY',
      'HALTED',
      'AWAITING_APPROVAL',
      'CANCELLED',
    ]),
    RETRY: Object.freeze<StepExecutionStatus[]>(['RUNNING', 'CANCELLED', 'HALTED', 'ERROR']),
    OK: Object.freeze<StepExecutionStatus[]>([]),
    REJECTED: Object.freeze<StepExecutionStatus[]>([]),
    ERROR: Object.freeze<StepExecutionStatus[]>([]),
    SKIPPED: Object.freeze<StepExecutionStatus[]>([]),
    DEGRADED: Object.freeze<StepExecutionStatus[]>([]),
    HALTED: Object.freeze<StepExecutionStatus[]>([]),
    AWAITING_APPROVAL: Object.freeze<StepExecutionStatus[]>([]),
    CANCELLED: Object.freeze<StepExecutionStatus[]>([]),
  });

/**
 * Module-private set of irreversible terminal step statuses.
 * Never exported directly so external JavaScript code cannot call Set.prototype.add/delete/clear.
 */
const INTERNAL_TERMINAL_STEP_STATUSES = new Set<StepExecutionStatus>([
  'OK',
  'REJECTED',
  'ERROR',
  'SKIPPED',
  'DEGRADED',
  'HALTED',
  'AWAITING_APPROVAL',
  'CANCELLED',
]);

export function isTerminalStepStatus(status: StepExecutionStatus): boolean {
  return INTERNAL_TERMINAL_STEP_STATUSES.has(status);
}

export function listTerminalStepStatuses(): readonly StepExecutionStatus[] {
  return Object.freeze(Array.from(INTERNAL_TERMINAL_STEP_STATUSES));
}

export function canTransitionStepStatus(from: StepExecutionStatus, to: StepExecutionStatus): boolean {
  const allowed = VALID_STEP_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function assertValidStepTransition(
  from: StepExecutionStatus,
  to: StepExecutionStatus,
  stepId?: string,
): void {
  if (!canTransitionStepStatus(from, to)) {
    const label = stepId ? ` for step "${stepId}"` : '';
    throw new Error(
      `State machine error [INVALID_STEP_TRANSITION]: illegal transition ${from} -> ${to}${label}.`,
    );
  }
}

export interface FrozenExecutionPlanSnapshot {
  readonly planId: string;
  readonly planDigest: string;
  readonly task: string;
  readonly projectPath: string;
  readonly createdAt: string;
  readonly explicitFixPlanRequested: boolean;
  readonly topologicalOrder: readonly string[];
  readonly stepsById: ReadonlyMap<string, Readonly<PlanStep>>;
  readonly envelope: Readonly<TrustedPlanEnvelope>;
}

export type PlanCompleteness = 'COMPLETE' | 'PARTIAL_DEGRADED' | 'SECURITY_HALTED' | 'CANCELLED';

export type ExecutorRunState = 'SUCCEEDED' | 'DEGRADED' | 'FAILED' | 'REJECTED' | 'HALTED' | 'CANCELLED';

export interface StepExecutionRecord {
  readonly stepId: string;
  readonly kind: PlanStepKind;
  readonly toolName?: string;
  status: StepExecutionStatus;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  readonly retrySafety: ToolRetrySafety;
  attempt: number;
  inputReference?: Record<string, unknown> | null;
  outputReference?: Record<string, unknown> | null;
  output?: unknown;
  source?: 'deterministic_tool' | 'controlled_datasheet' | 'report_synthesizer';
  errorCode?: string;
  errorMessage?: string;
  skipReason?: string;
  sideEffectUncertain?: boolean;
}

export type CoverageGapCode =
  | 'INSPECT_TRUNCATED'
  | 'DATASHEET_NOT_FOUND'
  | 'DATASHEET_PARTS_UNMATCHED'
  | 'DATASHEET_TRUNCATED'
  | 'DATASHEET_FACTS_TRUNCATED'
  | 'DATASHEET_WARNINGS_TRUNCATED';

export interface CoverageGap {
  readonly code: CoverageGapCode;
  readonly stepId: string;
  readonly toolName: 'inspect_project' | 'query_datasheet';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface InspectCoverageMetadata {
  readonly truncated: boolean;
  readonly totalComponentCount?: number;
  readonly returnedComponentCount?: number;
  readonly totalNetCount?: number;
  readonly returnedNetCount?: number;
  readonly truncationDetails?: Readonly<Record<string, unknown>>;
}

export interface DatasheetFactSourceRef {
  readonly partNumber: string;
  readonly profileId: string;
  readonly source: string;
  readonly section: string;
}

export interface UnmatchedComponentRef {
  readonly uniqueId: string;
  readonly designator: string;
  readonly partNumber?: string;
}

export interface DatasheetCoverageMetadata {
  readonly found: boolean;
  readonly truncated: boolean;
  readonly queriedComponentCount?: number;
  readonly matchedComponentCount?: number;
  readonly unmatchedComponentCount?: number;
  readonly missingPartNumberComponentCount?: number;
  readonly unmatchedPartNumbers?: readonly string[];
  readonly totalUnmatchedPartNumberCount?: number;
  readonly returnedUnmatchedPartNumberCount?: number;
  readonly unmatchedPartNumbersTruncated?: boolean;
  readonly unmatchedDesignators?: readonly string[];
  readonly totalUnmatchedDesignatorCount?: number;
  readonly returnedUnmatchedDesignatorCount?: number;
  readonly unmatchedDesignatorsTruncated?: boolean;
  readonly unmatchedComponentRefs?: readonly UnmatchedComponentRef[];
  readonly totalUnmatchedComponentRefCount?: number;
  readonly returnedUnmatchedComponentRefCount?: number;
  readonly unmatchedComponentRefsTruncated?: boolean;
  readonly totalFactCount: number;
  readonly returnedFactCount: number;
  readonly totalWarningCount: number;
  readonly returnedWarningCount: number;
  readonly factsTruncated: boolean;
  readonly warningsTruncated: boolean;
  readonly queryPartNumbersTruncated?: boolean;
  readonly warningTextTruncatedCount?: number;
  readonly nestedFactFieldsTruncatedCount?: number;
  /** Preserved controlled datasheet provenance for every returned fact. */
  readonly sources: readonly DatasheetFactSourceRef[];
}

export interface PlanExecutionContext {
  readonly taskId: string;
  readonly planId: string;
  readonly planDigest: string;
  readonly authorizedProjectId: string;
  readonly authorizedProjectPath: string;
  /** Trusted flag derived strictly from caller-provided TypedLlmProvider (never model-controlled). */
  readonly providerAvailable: boolean;
  /** Trusted flag derived strictly from TrustedPlanEnvelope (never plan or model). */
  readonly trustedExplicitFixPlanRequested: boolean;
  readonly startedAt: string;
  readonly deadline: number;
  readonly maxContextBytes: number;
  currentStepId?: string;
  /** Verified scanId produced strictly after trusted step_scan succeeded and passed project check. */
  scanId?: string;
  scanVerified: boolean;
  sourceHash?: string;
  /** Deterministic rule findings from step_scan (strictly separate from candidateFindings). */
  deterministicFindings: ReadonlyArray<Record<string, unknown>>;
  /** Unverified AI candidate findings (strictly separate from deterministicFindings; Executor-owned). */
  candidateFindings: ReadonlyArray<Record<string, unknown>>;
  inspectSummary?: Record<string, unknown>;
  inspectCoverage?: InspectCoverageMetadata;
  datasheetFacts?: ReadonlyArray<Record<string, unknown>>;
  datasheetWarnings?: ReadonlyArray<string>;
  datasheetCoverage?: DatasheetCoverageMetadata;
  readonly coverageGaps: CoverageGap[];
  readonly stepResults: Map<string, StepExecutionRecord>;
  readonly degradedReasons: string[];
}

export interface DeterministicReportSummary {
  readonly taskId: string;
  readonly planId: string;
  readonly planDigest: string;
  readonly projectId: string;
  readonly scanId?: string;
  readonly sourceHash?: string;
  readonly completeness: PlanCompleteness;
  readonly deterministicFindingCount: number;
  readonly severityCounts: Readonly<{
    critical: number;
    high: number;
    medium: number;
    low: number;
  }>;
  readonly inspectedComponentCount?: number;
  readonly inspectedNetCount?: number;
  readonly inspectTruncated?: boolean;
  readonly inspectCoverage?: InspectCoverageMetadata;
  readonly datasheetFound?: boolean;
  readonly datasheetTruncated?: boolean;
  readonly datasheetFactCount?: number;
  readonly datasheetTotalFactCount?: number;
  readonly datasheetReturnedFactCount?: number;
  readonly datasheetWarningCount?: number;
  readonly datasheetTotalWarningCount?: number;
  readonly datasheetReturnedWarningCount?: number;
  readonly datasheetFactsTruncated?: boolean;
  readonly datasheetWarningsTruncated?: boolean;
  readonly datasheetCoverage?: DatasheetCoverageMetadata;
  readonly coverageGaps: readonly CoverageGap[];
  readonly stepStatuses: Readonly<Record<string, StepExecutionStatus>>;
  readonly completedSteps: readonly string[];
  readonly skippedSteps: readonly {
    stepId: string;
    origin: PlanStep['origin'];
    skipReason?: string;
  }[];
  readonly failedSteps: readonly {
    stepId: string;
    status: 'ERROR' | 'DEGRADED';
    errorCode?: string;
    errorMessage?: string;
  }[];
  readonly rejectedSteps: readonly {
    stepId: string;
    errorCode?: string;
    errorMessage?: string;
  }[];
  readonly haltedSteps: readonly {
    stepId: string;
    errorCode?: string;
    errorMessage?: string;
  }[];
  readonly unexecutedReviews: readonly string[];
  readonly failedOrSkippedSteps: readonly {
    stepId: string;
    status: StepExecutionStatus;
    errorCode?: string;
    skipReason?: string;
  }[];
  readonly degradedReasons: readonly string[];
  readonly findings: ReadonlyArray<Record<string, unknown>>;
}

export interface PlannedAgentResult {
  taskId: string;
  planId: string;
  planDigest?: string;
  authorizedProjectId?: string;
  authorizedProjectPath?: string;
  state: ExecutorRunState;
  completeness: PlanCompleteness;
  scanId?: string;
  deterministicFindingCount: number;
  durationMs: number;
  summaryText: string;
  report?: DeterministicReportSummary;
  topologicalOrder: readonly string[];
  stepResults: Record<string, StepExecutionRecord>;
  degradedReasons: string[];
  errorCode?: string;
  errorMessage?: string;
}

export interface ExecuteValidatedPlanOptions {
  plan: ExecutionPlan;
  envelope: TrustedPlanEnvelope;
  store?: WorkflowStore;
  registry?: UnifiedToolRegistry;
  /** Optional trusted LLM provider (in Phase 2C-C1 used solely to derive `providerAvailable`, never invoked for llm_analysis). */
  provider?: TypedLlmProvider;
  allowedRoots?: string[];
  budgetMs?: number;
  stepTimeoutMs?: number;
  maxPlanSteps?: number;
  maxContextBytes?: number;
  signal?: AbortSignal;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  /** Optional read-only hook invoked after each step reaches terminal status (receives frozen copy). */
  onStepCompleted?: (record: Readonly<StepExecutionRecord>) => void;
}

export interface RunPlannedAgentOptions {
  projectPath: string;
  task: string;
  /**
   * Explicit FixPlan flag from trusted caller.
   * NOTE: In Phase 2C-B / 2C-C1, any plan requesting FixPlan is rejected fail-closed until Phase 2C-E.
   */
  explicitFixPlanRequested?: boolean;
  /**
   * Defaults to `false` in Phase 2C-B / 2C-C1 (deterministic read-only audit chain).
   * Setting `true` produces `llm_analysis`, which preflight rejects fail-closed before any tool runs.
   */
  enableAiReview?: boolean;
  store?: WorkflowStore;
  registry?: UnifiedToolRegistry;
  provider?: TypedLlmProvider;
  allowedRoots?: string[];
  budgetMs?: number;
  stepTimeoutMs?: number;
  maxPlanSteps?: number;
  maxContextBytes?: number;
  signal?: AbortSignal;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  onStepCompleted?: (record: Readonly<StepExecutionRecord>) => void;
}

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => deepFreezeClone(item))) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      copy[k] = deepFreezeClone(v);
    }
  }
  return Object.freeze(copy) as T;
}

function sameCanonicalPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function boundReference(ref: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!ref) return null;
  const serialized = JSON.stringify(ref);
  if (serialized.length <= MAX_AUDIT_REF_CHARS) return ref;
  return { truncatedRef: serialized.slice(0, MAX_AUDIT_REF_CHARS) + '...' };
}

function summarizeInputArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'scan') {
    return {
      projectBasename: typeof args.projectPath === 'string' ? basename(args.projectPath) : '',
      keys: Object.keys(args),
    };
  }
  const summary: Record<string, unknown> = { keys: Object.keys(args) };
  if (typeof args.scanId === 'string') summary.scanId = args.scanId;
  if (typeof args.partNumber === 'string') summary.partNumber = args.partNumber;
  return boundReference(summary) ?? summary;
}

function summarizeToolOutput(toolName: string, outcome: ToolDispatchOutcome): Record<string, unknown> {
  const out =
    outcome.output && typeof outcome.output === 'object' && !Array.isArray(outcome.output)
      ? (outcome.output as Record<string, unknown>)
      : {};
  const summary: Record<string, unknown> = {
    ok: outcome.ok,
    rejected: outcome.rejected,
  };
  if (outcome.scanId) summary.scanId = outcome.scanId;
  if (outcome.planId) summary.planId = outcome.planId;
  if (toolName === 'scan' && typeof out.findingCount === 'number') {
    summary.findingCount = out.findingCount;
  }
  if (toolName === 'inspect_project') {
    if (typeof out.totalComponentCount === 'number') summary.totalComponentCount = out.totalComponentCount;
    if (typeof out.totalNetCount === 'number') summary.totalNetCount = out.totalNetCount;
    if (typeof out.truncated === 'boolean') summary.truncated = out.truncated;
  }
  if (toolName === 'query_datasheet') {
    if (typeof out.found === 'boolean') summary.found = out.found;
    if (typeof out.totalFactCount === 'number') summary.totalFactCount = out.totalFactCount;
    if (typeof out.totalWarningCount === 'number') summary.totalWarningCount = out.totalWarningCount;
    if (typeof out.truncated === 'boolean') summary.truncated = out.truncated;
  }
  if (outcome.error?.code) summary.errorCode = outcome.error.code;
  return boundReference(summary) ?? summary;
}

function buildFrozenPlanSnapshot(
  plan: ExecutionPlan,
  envelope: TrustedPlanEnvelope,
  topologicalOrder: readonly string[],
): FrozenExecutionPlanSnapshot {
  const frozenEnvelope = deepFreezeClone(envelope);
  const frozenSteps: Array<Readonly<PlanStep>> = plan.steps.map((step) =>
    deepFreezeClone({
      ...step,
      // Runtime mutable status lives solely inside Executor's internal stepResults map
      status: 'PENDING' as StepExecutionStatus,
    }),
  );
  const frozenOrder = Object.freeze([...topologicalOrder]);
  const digestPayload = {
    planId: plan.planId,
    task: plan.task,
    projectPath: plan.projectPath,
    createdAt: plan.createdAt,
    explicitFixPlanRequested: plan.explicitFixPlanRequested,
    topologicalOrder: frozenOrder,
    steps: frozenSteps,
  };
  const planDigest = createHash('sha256').update(canonicalJson(digestPayload), 'utf-8').digest('hex');

  const stepsById = new Map<string, Readonly<PlanStep>>();
  for (const s of frozenSteps) {
    stepsById.set(s.stepId, s);
  }

  return Object.freeze({
    planId: plan.planId,
    planDigest,
    task: plan.task,
    projectPath: plan.projectPath,
    createdAt: plan.createdAt,
    explicitFixPlanRequested: plan.explicitFixPlanRequested,
    topologicalOrder: frozenOrder,
    stepsById,
    envelope: frozenEnvelope,
  });
}

interface PreflightFailure {
  code: string;
  message: string;
}

function runPhase2cbPreflight(snapshot: FrozenExecutionPlanSnapshot): PreflightFailure | null {
  // Hard block FixPlan in Phase 2C-B (deferred to Phase 2C-E one-time capability tokens)
  if (snapshot.explicitFixPlanRequested || snapshot.envelope.trustedExplicitFixPlanRequested) {
    return {
      code: 'FIX_PLAN_DISABLED_IN_PHASE_2CB',
      message:
        'FixPlan execution (step_plan_fix / plan_fix) is disabled in Phase 2C-B until Phase 2C-E one-time capability tokens are implemented.',
    };
  }

  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId);
    if (!step || step.stepId !== stepId || stepId !== stepId.trim()) {
      return {
        code: 'INVALID_PLAN_SNAPSHOT',
        message: `Snapshot is missing or has mismatched step "${stepId}" from topologicalOrder.`,
      };
    }

    if (
      step.stepId === 'step_plan_fix' ||
      step.toolName === 'plan_fix' ||
      step.allowedTools.includes('plan_fix')
    ) {
      return {
        code: 'FIX_PLAN_DISABLED_IN_PHASE_2CB',
        message: `Step "${step.stepId}" schedules plan_fix, which is disabled in Phase 2C-B until Phase 2C-E.`,
      };
    }

    if (step.kind === 'tool') {
      if (!step.toolName || !PHASE_2CB_SUPPORTED_TOOLS.has(step.toolName)) {
        return {
          code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
          message: `Step "${step.stepId}" uses tool "${step.toolName ?? ''}", which is not enabled in Phase 2C-B deterministic read-only core.`,
        };
      }
      if (!step.allowedTools.includes(step.toolName)) {
        return {
          code: 'POLICY_VIOLATION',
          message: `Step "${step.stepId}" toolName "${step.toolName}" is not listed in allowedTools.`,
        };
      }
    } else if (step.kind === 'synthesize_report') {
      if (step.stepId !== 'step_report') {
        return {
          code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
          message: `Only baseline "step_report" is supported for synthesize_report in Phase 2C-B (got "${step.stepId}").`,
        };
      }
    } else {
      return {
        code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
        message: `Step "${step.stepId}" has kind "${step.kind}", which is not supported in Phase 2C-B (deferred to Phase 2C-C).`,
      };
    }

    if (!isSupportedPlanCondition(step.condition.type)) {
      return {
        code: 'INVALID_CONDITION',
        message: `Step "${step.stepId}" uses unsupported condition "${String((step.condition as { type?: unknown }).type)}" (rejected fail-closed).`,
      };
    }

    if (step.argsTemplate) {
      for (const [k, v] of Object.entries(step.argsTemplate)) {
        if (typeof v === 'string' && v.startsWith('$context.') && v !== '$context.scanId') {
          return {
            code: 'INVALID_CONTEXT_REF',
            message: `Step "${step.stepId}" argument "${k}" references unsupported context path "${v}" in Phase 2C-B.`,
          };
        }
      }
    }
  }

  return null;
}

function resolveStepArgs(
  step: Readonly<PlanStep>,
  ctx: PlanExecutionContext,
): { ok: true; args: Record<string, unknown> } | { ok: false; code: string; message: string } {
  const template = step.argsTemplate ?? {};
  const resolved: Record<string, unknown> = {};

  for (const [key, rawVal] of Object.entries(template)) {
    if (typeof rawVal === 'string' && rawVal.startsWith('$context.')) {
      if (rawVal === '$context.scanId') {
        if (!ctx.scanId || !ctx.scanVerified) {
          return {
            ok: false,
            code: 'MISSING_CONTEXT_VALUE',
            message: `Step "${step.stepId}" requires verified $context.scanId, which is not available.`,
          };
        }
        resolved[key] = ctx.scanId;
      } else {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" references unknown context path "${rawVal}".`,
        };
      }
    } else if (step.toolName === 'scan' && key === 'projectPath') {
      // Always pass canonical authorized project path derived from trusted envelope
      resolved[key] = ctx.authorizedProjectPath;
    } else {
      resolved[key] = rawVal;
    }
  }

  if (step.toolName === 'scan') {
    resolved.projectPath = ctx.authorizedProjectPath;
  }

  return { ok: true, args: resolved };
}

function verifyProjectBoundOutcome(params: {
  outcome: ToolDispatchOutcome;
  store: WorkflowStore;
  allowedRoots?: string[];
  authorizedProjectId: string;
  authorizedProjectPath: string;
}): { ok: true; scanRecord?: ScanRecord } | { ok: false; code: string; message: string } {
  const outObj =
    params.outcome.output && typeof params.outcome.output === 'object' && !Array.isArray(params.outcome.output)
      ? (params.outcome.output as Record<string, unknown>)
      : null;

  if (outObj && typeof outObj.projectId === 'string' && outObj.projectId.trim()) {
    if (outObj.projectId.trim() !== params.authorizedProjectId) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Tool output projectId "${outObj.projectId}" does not match authorizedProjectId "${params.authorizedProjectId}".`,
      };
    }
  }

  if (outObj && typeof outObj.projectPath === 'string' && outObj.projectPath.trim()) {
    try {
      const outResolved = resolveEprj3Target(outObj.projectPath, { allowedRoots: params.allowedRoots });
      const outReal = resolveTrustedProjectPath(outResolved.rootDir, { allowedRoots: params.allowedRoots }).realPath;
      if (!sameCanonicalPath(outReal, params.authorizedProjectPath)) {
        return {
          ok: false,
          code: 'CROSS_PROJECT_DENIED',
          message: 'Tool output projectPath does not match authorized canonical project path.',
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Tool output projectPath failed path guard: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const candidateScanId =
    params.outcome.scanId ?? (outObj && typeof outObj.scanId === 'string' ? outObj.scanId.trim() : undefined);

  if (candidateScanId) {
    const scanRec = params.store.getScan(candidateScanId);
    if (!scanRec) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Scan record "${candidateScanId}" could not be verified in WorkflowStore.`,
      };
    }
    if (scanRec.projectId !== params.authorizedProjectId) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Scan "${candidateScanId}" belongs to project "${scanRec.projectId}", not authorized "${params.authorizedProjectId}".`,
      };
    }
    try {
      const recReal = resolveTrustedProjectPath(scanRec.projectPath, { allowedRoots: params.allowedRoots }).realPath;
      if (!sameCanonicalPath(recReal, params.authorizedProjectPath)) {
        return {
          ok: false,
          code: 'CROSS_PROJECT_DENIED',
          message: `Scan "${candidateScanId}" canonical project path does not match authorized project path (basename collision blocked).`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Scan "${candidateScanId}" path verification failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true, scanRecord: scanRec };
  }

  return { ok: true };
}

/**
 * Collects all direct and transitive DAG dependency ancestors of `stepId`.
 */
export function collectAncestorStepIds(
  stepId: string,
  stepsById: ReadonlyMap<string, Readonly<PlanStep>>,
): ReadonlySet<string> {
  const visited = new Set<string>();
  const initialDeps = stepsById.get(stepId)?.dependsOn;
  const stack: string[] = Array.isArray(initialDeps)
    ? initialDeps.filter((dep): dep is string => typeof dep === 'string')
    : [];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = stepsById.get(cur);
    if (node && Array.isArray(node.dependsOn)) {
      for (const dep of node.dependsOn) {
        if (typeof dep === 'string') stack.push(dep);
      }
    }
  }
  return visited;
}

export interface PlanConditionEvaluationResult {
  readonly matched: boolean;
  readonly rejected?: boolean;
  readonly errorCode?: string;
  readonly skipReason?: string;
  readonly message?: string;
}

/**
 * Deterministic runtime evaluator for all 7 declarative `PlanCondition` types.
 * - Never executes arbitrary JS expressions (`eval` / `new Function` prohibited).
 * - Reads exclusively from trusted Executor `PlanExecutionContext` (never model-supplied flags/status).
 * - Enforces DAG ancestor containment & terminal-state checks on `step_succeeded` / `step_status_in`.
 * - Never allows `step_status_in` to bypass `REJECTED`, `HALTED`, or `CANCELLED`.
 */
export function evaluatePlanCondition(
  step: Readonly<PlanStep>,
  stepsById: ReadonlyMap<string, Readonly<PlanStep>>,
  ctx: Readonly<PlanExecutionContext>,
): PlanConditionEvaluationResult {
  const cond = step.condition as { type?: unknown; stepId?: unknown; statuses?: unknown };
  if (!cond || typeof cond !== 'object' || typeof cond.type !== 'string') {
    return {
      matched: false,
      rejected: true,
      errorCode: 'INVALID_CONDITION',
      message: `Step "${step.stepId}" has malformed condition.`,
    };
  }

  switch (cond.type) {
    case 'always':
      return { matched: true };

    case 'provider_available':
      if (ctx.providerAvailable === true) {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: 'PROVIDER_UNAVAILABLE',
        message: 'Trusted LLM provider is not available.',
      };

    case 'has_scan_id': {
      const scanRec = ctx.stepResults.get('step_scan');
      const hasVerifiedScan =
        scanRec?.status === 'OK' &&
        ctx.scanVerified === true &&
        typeof ctx.scanId === 'string' &&
        ctx.scanId.trim().length > 0;
      if (hasVerifiedScan) {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: 'MISSING_SCAN_ID',
        message: 'Verified project-bound scanId from step_scan is not available.',
      };
    }

    case 'has_candidate_findings':
      if (Array.isArray(ctx.candidateFindings) && ctx.candidateFindings.length > 0) {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: 'NO_CANDIDATE_FINDINGS',
        message: 'No candidate findings are present in trusted context.',
      };

    case 'explicit_fix_plan_requested':
      // Strictly derived from TrustedPlanEnvelope (never plan.explicitFixPlanRequested or model input)
      if (ctx.trustedExplicitFixPlanRequested === true) {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: 'FIX_PLAN_NOT_REQUESTED',
        message: 'Explicit FixPlan was not requested in TrustedPlanEnvelope.',
      };

    case 'step_succeeded': {
      const targetId = typeof cond.stepId === 'string' ? cond.stepId : '';
      if (!targetId || targetId !== targetId.trim() || !stepsById.has(targetId)) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'INVALID_CONDITION',
          message: `Step "${step.stepId}" step_succeeded references unknown or non-canonical step "${targetId}".`,
        };
      }
      const ancestors = collectAncestorStepIds(step.stepId, stepsById);
      if (!ancestors.has(targetId)) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'INVALID_CONDITION_ANCESTOR',
          message: `Step "${step.stepId}" step_succeeded references non-ancestor step "${targetId}".`,
        };
      }
      const targetRec = ctx.stepResults.get(targetId);
      if (!targetRec || !isTerminalStepStatus(targetRec.status)) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'UPSTREAM_NOT_TERMINAL',
          message: `Step "${step.stepId}" cannot evaluate step_succeeded on non-terminal ancestor "${targetId}".`,
        };
      }
      // Strictly requires `OK` (DEGRADED is NOT OK)
      if (targetRec.status === 'OK') {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: `CONDITION_STEP_NOT_SUCCEEDED:${targetId}`,
        message: `Ancestor "${targetId}" finished with "${targetRec.status}" (expected "OK").`,
      };
    }

    case 'step_status_in': {
      const targetId = typeof cond.stepId === 'string' ? cond.stepId : '';
      const statuses = cond.statuses;
      if (
        !targetId ||
        targetId !== targetId.trim() ||
        !stepsById.has(targetId) ||
        !Array.isArray(statuses) ||
        statuses.length === 0 ||
        !statuses.every((s) => typeof s === 'string' && ALL_STEP_STATUSES.has(s))
      ) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'INVALID_CONDITION',
          message: `Step "${step.stepId}" step_status_in has invalid stepId or statuses.`,
        };
      }
      const ancestors = collectAncestorStepIds(step.stepId, stepsById);
      if (!ancestors.has(targetId)) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'INVALID_CONDITION_ANCESTOR',
          message: `Step "${step.stepId}" step_status_in references non-ancestor step "${targetId}".`,
        };
      }
      const targetRec = ctx.stepResults.get(targetId);
      if (!targetRec || !isTerminalStepStatus(targetRec.status)) {
        return {
          matched: false,
          rejected: true,
          errorCode: 'UPSTREAM_NOT_TERMINAL',
          message: `Step "${step.stepId}" cannot evaluate step_status_in on non-terminal ancestor "${targetId}".`,
        };
      }
      // Security invariant: REJECTED, HALTED, CANCELLED, and AWAITING_APPROVAL can NEVER be bypassed via step_status_in
      if (
        targetRec.status === 'REJECTED' ||
        targetRec.status === 'HALTED' ||
        targetRec.status === 'CANCELLED' ||
        targetRec.status === 'AWAITING_APPROVAL'
      ) {
        return {
          matched: false,
          rejected: targetRec.status === 'REJECTED',
          errorCode: 'SECURITY_STATUS_NOT_BYPASSABLE',
          skipReason: `UPSTREAM_${targetRec.status}:${targetId}`,
          message: `Step "${step.stepId}" cannot bypass "${targetRec.status}" ancestor "${targetId}" via step_status_in.`,
        };
      }
      if ((statuses as readonly StepExecutionStatus[]).includes(targetRec.status)) {
        return { matched: true };
      }
      return {
        matched: false,
        skipReason: `CONDITION_STATUS_NOT_MATCHED:${targetId}:${targetRec.status}`,
        message: `Ancestor "${targetId}" status "${targetRec.status}" is not in [${(statuses as string[]).join(', ')}].`,
      };
    }

    default:
      return {
        matched: false,
        rejected: true,
        errorCode: 'INVALID_CONDITION',
        message: `Step "${step.stepId}" uses unsupported condition type "${cond.type}" (rejected fail-closed).`,
      };
  }
}

export interface DagDependencyGateResult {
  readonly canProceed: boolean;
  readonly blockStatus?: 'HALTED' | 'CANCELLED' | 'SKIPPED';
  readonly blockReason?: string;
  readonly propagatedDegradedReasons: readonly string[];
}

/**
 * Evaluates DAG upstream dependency propagation rules for a non-report step.
 * - Security/hard-stop states (`REJECTED`, `HALTED`, `CANCELLED`, `AWAITING_APPROVAL`, non-terminal)
 *   can NEVER be bypassed by any condition.
 * - `ERROR` defaults to `HALTED` unless the step explicitly declares `step_status_in` targeting that
 *   exact terminal `ERROR` ancestor.
 * - `DEGRADED` permits continuation while propagating degradation reasons.
 * - `SKIPPED` propagates `SKIPPED` unless explicitly tolerated by `step_status_in` targeting that ancestor.
 */
export function evaluateDagDependencies(
  step: Readonly<PlanStep>,
  stepsById: ReadonlyMap<string, Readonly<PlanStep>>,
  ctx: Readonly<PlanExecutionContext>,
): DagDependencyGateResult {
  const propagatedDegradedReasons: string[] = [];
  const ancestors = collectAncestorStepIds(step.stepId, stepsById);

  const explicitlyTolerates = (depId: string, status: 'ERROR' | 'SKIPPED'): boolean => {
    if (step.condition.type !== 'step_status_in') return false;
    return (
      step.condition.stepId === depId &&
      ancestors.has(depId) &&
      step.condition.statuses.includes(status)
    );
  };

  // Pass 1: Hard-stop / security states take absolute precedence across ALL direct dependencies
  for (const depId of step.dependsOn) {
    const depRec = ctx.stepResults.get(depId);
    const depStatus = depRec?.status;
    if (!depStatus || !isTerminalStepStatus(depStatus)) {
      return {
        canProceed: false,
        blockStatus: 'HALTED',
        blockReason: `UPSTREAM_NOT_TERMINAL:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'CANCELLED') {
      return {
        canProceed: false,
        blockStatus: 'CANCELLED',
        blockReason: `UPSTREAM_CANCELLED:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'REJECTED') {
      return {
        canProceed: false,
        blockStatus: 'HALTED',
        blockReason: `UPSTREAM_REJECTED:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'HALTED') {
      return {
        canProceed: false,
        blockStatus: 'HALTED',
        blockReason: `UPSTREAM_HALTED:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'AWAITING_APPROVAL') {
      return {
        canProceed: false,
        blockStatus: 'HALTED',
        blockReason: `UPSTREAM_AWAITING_APPROVAL:${depId}`,
        propagatedDegradedReasons,
      };
    }
  }

  // Pass 2: ERROR, SKIPPED, and DEGRADED propagation
  for (const depId of step.dependsOn) {
    const depStatus = ctx.stepResults.get(depId)!.status;
    if (depStatus === 'ERROR') {
      if (explicitlyTolerates(depId, 'ERROR')) {
        propagatedDegradedReasons.push(`${step.stepId}: TOLERATED_UPSTREAM_ERROR:${depId}`);
        continue;
      }
      return {
        canProceed: false,
        blockStatus: 'HALTED',
        blockReason: `UPSTREAM_ERROR:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'SKIPPED') {
      if (explicitlyTolerates(depId, 'SKIPPED')) {
        continue;
      }
      return {
        canProceed: false,
        blockStatus: 'SKIPPED',
        blockReason: `UPSTREAM_SKIPPED:${depId}`,
        propagatedDegradedReasons,
      };
    }
    if (depStatus === 'DEGRADED') {
      propagatedDegradedReasons.push(`${step.stepId}: UPSTREAM_DEGRADED:${depId}`);
    }
  }

  return { canProceed: true, propagatedDegradedReasons };
}

function buildDeterministicReport(
  snapshot: FrozenExecutionPlanSnapshot,
  ctx: PlanExecutionContext,
  completeness: PlanCompleteness,
): { report: DeterministicReportSummary; summaryText: string } {
  const stepStatuses: Record<string, StepExecutionStatus> = {};
  const completedSteps: string[] = [];
  const skippedSteps: Array<{ stepId: string; origin: PlanStep['origin']; skipReason?: string }> = [];
  const failedSteps: Array<{
    stepId: string;
    status: 'ERROR' | 'DEGRADED';
    errorCode?: string;
    errorMessage?: string;
  }> = [];
  const rejectedSteps: Array<{ stepId: string; errorCode?: string; errorMessage?: string }> = [];
  const haltedSteps: Array<{ stepId: string; errorCode?: string; errorMessage?: string }> = [];
  const unexecutedReviews: string[] = [];
  const failedOrSkippedSteps: Array<{
    stepId: string;
    status: StepExecutionStatus;
    errorCode?: string;
    skipReason?: string;
  }> = [];

  for (const stepId of snapshot.topologicalOrder) {
    const stepDef = snapshot.stepsById.get(stepId);
    const rec = ctx.stepResults.get(stepId);
    const status = rec?.status ?? 'PENDING';
    stepStatuses[stepId] = status;
    if (stepId === 'step_report') continue;

    if (status === 'OK') {
      completedSteps.push(stepId);
    } else {
      failedOrSkippedSteps.push({
        stepId,
        status,
        ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}),
        ...(rec?.skipReason ? { skipReason: rec.skipReason } : {}),
      });
      if (status === 'SKIPPED') {
        skippedSteps.push({
          stepId,
          origin: stepDef?.origin ?? 'deterministic_baseline',
          ...(rec?.skipReason ? { skipReason: rec.skipReason } : {}),
        });
        unexecutedReviews.push(`${stepId} (SKIPPED${rec?.skipReason ? `: ${rec.skipReason}` : ''})`);
      } else if (status === 'ERROR' || status === 'DEGRADED') {
        failedSteps.push({
          stepId,
          status,
          ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}),
          ...(rec?.errorMessage ? { errorMessage: rec.errorMessage } : {}),
        });
      } else if (status === 'REJECTED') {
        rejectedSteps.push({
          stepId,
          ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}),
          ...(rec?.errorMessage ? { errorMessage: rec.errorMessage } : {}),
        });
        unexecutedReviews.push(`${stepId} (REJECTED${rec?.errorCode ? `: ${rec.errorCode}` : ''})`);
      } else if (status === 'HALTED') {
        haltedSteps.push({
          stepId,
          ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}),
          ...(rec?.errorMessage ? { errorMessage: rec.errorMessage } : {}),
        });
        unexecutedReviews.push(`${stepId} (HALTED${rec?.errorCode ? `: ${rec.errorCode}` : ''})`);
      } else if (status === 'CANCELLED') {
        unexecutedReviews.push(`${stepId} (CANCELLED)`);
      }
    }
  }

  let critical = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  for (const f of ctx.deterministicFindings) {
    const sev = String(f.severity ?? '').toLowerCase();
    if (sev === 'critical') critical++;
    else if (sev === 'high') high++;
    else if (sev === 'medium') medium++;
    else if (sev === 'low') low++;
  }

  const inspectedComponentCount =
    ctx.inspectCoverage?.totalComponentCount ??
    (typeof ctx.inspectSummary?.totalComponentCount === 'number'
      ? (ctx.inspectSummary.totalComponentCount as number)
      : undefined);
  const inspectedNetCount =
    ctx.inspectCoverage?.totalNetCount ??
    (typeof ctx.inspectSummary?.totalNetCount === 'number'
      ? (ctx.inspectSummary.totalNetCount as number)
      : undefined);
  const inspectTruncated =
    ctx.inspectCoverage?.truncated ??
    (typeof ctx.inspectSummary?.truncated === 'boolean' ? (ctx.inspectSummary.truncated as boolean) : undefined);

  const dsCov = ctx.datasheetCoverage;
  const datasheetFactCount = dsCov
    ? dsCov.returnedFactCount
    : ctx.datasheetFacts
      ? ctx.datasheetFacts.length
      : undefined;
  const datasheetWarningCount = dsCov
    ? dsCov.returnedWarningCount
    : ctx.datasheetWarnings
      ? ctx.datasheetWarnings.length
      : undefined;

  const frozenCoverageGaps = Object.freeze(ctx.coverageGaps.map((g) => deepFreezeClone(g)));

  const report: DeterministicReportSummary = Object.freeze({
    taskId: ctx.taskId,
    planId: ctx.planId,
    planDigest: ctx.planDigest,
    projectId: ctx.authorizedProjectId,
    ...(ctx.scanId ? { scanId: ctx.scanId } : {}),
    ...(ctx.sourceHash ? { sourceHash: ctx.sourceHash } : {}),
    completeness,
    deterministicFindingCount: ctx.deterministicFindings.length,
    severityCounts: Object.freeze({ critical, high, medium, low }),
    ...(inspectedComponentCount !== undefined ? { inspectedComponentCount } : {}),
    ...(inspectedNetCount !== undefined ? { inspectedNetCount } : {}),
    ...(inspectTruncated !== undefined ? { inspectTruncated } : {}),
    ...(ctx.inspectCoverage ? { inspectCoverage: deepFreezeClone(ctx.inspectCoverage) } : {}),
    ...(dsCov
      ? {
          datasheetFound: dsCov.found,
          datasheetTruncated: dsCov.truncated,
          datasheetTotalFactCount: dsCov.totalFactCount,
          datasheetReturnedFactCount: dsCov.returnedFactCount,
          datasheetTotalWarningCount: dsCov.totalWarningCount,
          datasheetReturnedWarningCount: dsCov.returnedWarningCount,
          datasheetFactsTruncated: dsCov.factsTruncated,
          datasheetWarningsTruncated: dsCov.warningsTruncated,
          datasheetCoverage: deepFreezeClone(dsCov),
        }
      : {}),
    ...(datasheetFactCount !== undefined ? { datasheetFactCount } : {}),
    ...(datasheetWarningCount !== undefined ? { datasheetWarningCount } : {}),
    coverageGaps: frozenCoverageGaps,
    stepStatuses: Object.freeze(stepStatuses),
    completedSteps: Object.freeze(completedSteps),
    skippedSteps: Object.freeze(skippedSteps.map((s) => Object.freeze(s))),
    failedSteps: Object.freeze(failedSteps.map((s) => Object.freeze(s))),
    rejectedSteps: Object.freeze(rejectedSteps.map((s) => Object.freeze(s))),
    haltedSteps: Object.freeze(haltedSteps.map((s) => Object.freeze(s))),
    unexecutedReviews: Object.freeze(unexecutedReviews),
    failedOrSkippedSteps: Object.freeze(failedOrSkippedSteps),
    degradedReasons: Object.freeze([...ctx.degradedReasons]),
    findings: ctx.deterministicFindings,
  });

  const parts: string[] = [
    `[OhmWatch Deterministic Audit Report] project=${ctx.authorizedProjectId}`,
    `completeness=${completeness}`,
    `scanId=${ctx.scanId ?? 'none'}`,
    `findings=${ctx.deterministicFindings.length} (critical=${critical}, high=${high}, medium=${medium}, low=${low})`,
  ];
  if (inspectedComponentCount !== undefined && inspectedNetCount !== undefined) {
    parts.push(`topology=${inspectedComponentCount} components / ${inspectedNetCount} nets`);
  }
  if (dsCov) {
    parts.push(`datasheetFacts=${dsCov.returnedFactCount}/${dsCov.totalFactCount} (found=${dsCov.found})`);
  } else if (datasheetFactCount !== undefined) {
    parts.push(`datasheetFacts=${datasheetFactCount}`);
  }
  if (frozenCoverageGaps.length > 0) {
    parts.push(`coverageGaps=${frozenCoverageGaps.map((g) => g.code).join(',')}`);
  }
  if (failedOrSkippedSteps.length > 0) {
    parts.push(
      `incompleteSteps=${failedOrSkippedSteps.map((s) => `${s.stepId}:${s.status}${s.errorCode ? `(${s.errorCode})` : ''}`).join(',')}`,
    );
  }

  return { report, summaryText: parts.join(' | ') };
}

function recordPreflightRejection(params: {
  store: WorkflowStore;
  taskId: string;
  planId: string;
  planDigest?: string;
  authorizedProjectId?: string;
  errorCode: string;
  errorMessage: string;
  t0: number;
}): PlannedAgentResult {
  const safeMessage = truncateText(params.errorMessage, MAX_ERROR_MESSAGE_CHARS);
  params.store.appendAudit({
    event: 'PLAN_VALIDATION_FAILED',
    taskId: params.taskId,
    planId: params.planId,
    ...(params.planDigest ? { planDigest: params.planDigest } : {}),
    ...(params.authorizedProjectId ? { authorizedProjectId: params.authorizedProjectId } : {}),
    errorCode: params.errorCode,
    errorMessage: safeMessage,
  });
  return {
    taskId: params.taskId,
    planId: params.planId,
    ...(params.planDigest ? { planDigest: params.planDigest } : {}),
    ...(params.authorizedProjectId ? { authorizedProjectId: params.authorizedProjectId } : {}),
    state: 'REJECTED',
    completeness: 'SECURITY_HALTED',
    deterministicFindingCount: 0,
    durationMs: Date.now() - params.t0,
    summaryText: `Plan execution rejected before running any tool [${params.errorCode}]: ${safeMessage}`,
    topologicalOrder: [],
    stepResults: {},
    degradedReasons: [],
    errorCode: params.errorCode,
    errorMessage: safeMessage,
  };
}

/**
 * Executes a validated `ExecutionPlan` serially using `UnifiedToolRegistry`.
 *
 * Security invariants enforced in Phase 2C-B:
 * 1. Requires a genuine `TrustedPlanEnvelope` minted by `buildTrustedPlanEnvelope()` (WeakSet brand).
 * 2. Re-runs `PlanValidator` (`validateExecutionPlan`) and deep-freezes an immutable plan snapshot.
 * 3. Rejects FixPlan (`step_plan_fix` / `plan_fix`), unsupported step kinds (e.g. `llm_analysis`),
 *    and unsupported conditions BEFORE running any tool.
 * 4. Derives trusted project identity (`authorizedProjectId` + canonical `authorizedProjectPath`)
 *    exclusively from `envelope.trustedProjectPath`, verifying both on every tool result.
 * 5. Dispatches every tool strictly via `registry.dispatch('agent', ...)`; never calls underlying
 *    application/fixer functions directly and never supplies a FixPlan capability token.
 * 6. Enforces irreversible terminal states; late-settling promises after timeout only append
 *    `TOOL_SETTLED_AFTER_TIMEOUT` audit entries and never mutate terminal step state or context.
 */
export async function executeValidatedPlan(
  options: ExecuteValidatedPlanOptions,
): Promise<PlannedAgentResult> {
  const t0 = Date.now();
  const taskId = generateId('task');
  const store = options.store ?? new WorkflowStore();
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const budgetMs = options.budgetMs ?? DEFAULT_EXECUTOR_BUDGET_MS;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_EXECUTOR_STEP_TIMEOUT_MS;
  const rawPlanId =
    options.plan && typeof options.plan.planId === 'string' && options.plan.planId.trim()
      ? options.plan.planId.trim()
      : 'unknown_plan';

  // 1. Verify TrustedPlanEnvelope presence and unforgeable runtime brand
  if (!options.envelope) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: 'MISSING_TRUSTED_ENVELOPE',
      errorMessage: 'Executor requires a TrustedPlanEnvelope minted by buildTrustedPlanEnvelope().',
      t0,
    });
  }
  if (!isTrustedPlanEnvelope(options.envelope)) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: 'UNTRUSTED_ENVELOPE',
      errorMessage: 'Rejected forged or plain-object TrustedPlanEnvelope (must come from buildTrustedPlanEnvelope()).',
      t0,
    });
  }

  // 2. Re-validate plan against TrustedPlanEnvelope via PlanValidator
  const validation = validateExecutionPlan(options.plan, {
    registry,
    envelope: options.envelope,
    maxPlanSteps: options.maxPlanSteps,
  });
  if (!validation.valid) {
    const primaryCode = validation.issues[0]?.code ?? 'PLAN_VALIDATION_FAILED';
    const summary = validation.issues.map((i) => `${i.code}:${i.message}`).join('; ');
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: primaryCode,
      errorMessage: summary,
      t0,
    });
  }

  // 3. Deep-clone & freeze immutable execution snapshot + compute planDigest
  //    (caller's mutable `options.plan` and `options.envelope` are never read again below)
  const snapshot = buildFrozenPlanSnapshot(options.plan, options.envelope, validation.topologicalOrder);

  // 4. Phase 2C-B scope & safety preflight (FixPlan block, supported kinds/tools/conditions) BEFORE any tool runs
  const preflightError = runPhase2cbPreflight(snapshot);
  if (preflightError) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: snapshot.planId,
      planDigest: snapshot.planDigest,
      errorCode: preflightError.code,
      errorMessage: preflightError.message,
      t0,
    });
  }

  // 5. Derive trusted project identity strictly from frozen envelope.trustedProjectPath
  let authorizedProjectPath: string;
  let authorizedProjectId: string;
  try {
    const target = resolveEprj3Target(snapshot.envelope.trustedProjectPath, {
      allowedRoots: options.allowedRoots,
    });
    const resolved = resolveTrustedProjectPath(target.rootDir, {
      allowedRoots: options.allowedRoots,
    });
    authorizedProjectPath = resolved.realPath;
    authorizedProjectId = basename(authorizedProjectPath);
  } catch (err) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: snapshot.planId,
      planDigest: snapshot.planDigest,
      errorCode: 'POLICY_VIOLATION',
      errorMessage: err instanceof Error ? err.message : String(err),
      t0,
    });
  }

  const startedAt = new Date(t0).toISOString();
  const deadline = t0 + budgetMs;
  const maxContextBytes = options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES;
  // Trusted boolean flags derived strictly from trusted caller inputs & frozen envelope (never model output)
  const providerAvailable = Boolean(options.provider && typeof options.provider.chat === 'function');
  const trustedExplicitFixPlanRequested = snapshot.envelope.trustedExplicitFixPlanRequested === true;

  const ctx: PlanExecutionContext = {
    taskId,
    planId: snapshot.planId,
    planDigest: snapshot.planDigest,
    authorizedProjectId,
    authorizedProjectPath,
    providerAvailable,
    trustedExplicitFixPlanRequested,
    startedAt,
    deadline,
    maxContextBytes,
    scanVerified: false,
    deterministicFindings: [],
    candidateFindings: Object.freeze([]),
    coverageGaps: [],
    stepResults: new Map<string, StepExecutionRecord>(),
    degradedReasons: [],
  };

  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    ctx.stepResults.set(stepId, {
      stepId: step.stepId,
      kind: step.kind,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      status: 'PENDING',
      retrySafety: step.retrySafety,
      attempt: 0,
      inputReference: null,
      outputReference: null,
    });
  }

  store.appendAudit({
    event: 'PLAN_EXECUTION_STARTED',
    taskId,
    planId: snapshot.planId,
    planDigest: snapshot.planDigest,
    authorizedProjectId,
    stepCount: snapshot.topologicalOrder.length,
    budgetMs,
    stepTimeoutMs,
  });

  const transitionStep = (stepId: string, nextStatus: StepExecutionStatus, reason?: string): void => {
    const rec = ctx.stepResults.get(stepId);
    if (!rec) {
      throw new Error(`State machine error: unknown stepId "${stepId}".`);
    }
    const prevStatus = rec.status;
    assertValidStepTransition(prevStatus, nextStatus, stepId);
    rec.status = nextStatus;
    store.appendAudit({
      event: 'PLAN_STEP_TRANSITION',
      taskId,
      planId: snapshot.planId,
      stepId,
      fromStatus: prevStatus,
      toStatus: nextStatus,
      ...(reason ? { reason } : {}),
      authorizedProjectId,
    });
  };

  const emitStepAudit = (rec: StepExecutionRecord): void => {
    const nowIso = new Date().toISOString();
    if (!rec.startedAt) rec.startedAt = nowIso;
    if (!rec.completedAt) rec.completedAt = nowIso;
    if (rec.durationMs === undefined) rec.durationMs = 0;

    store.appendAudit({
      event: 'PLAN_STEP_AUDIT',
      taskId,
      planId: snapshot.planId,
      stepId: rec.stepId,
      toolName: rec.toolName ?? rec.kind,
      executionStatus: rec.status,
      startedAt: rec.startedAt,
      completedAt: rec.completedAt,
      durationMs: rec.durationMs,
      retrySafety: rec.retrySafety,
      attempt: rec.attempt,
      inputReference: boundReference(rec.inputReference),
      outputReference: boundReference(rec.outputReference),
      errorCode: rec.errorCode ?? null,
      errorMessage: rec.errorMessage ? truncateText(rec.errorMessage, MAX_ERROR_MESSAGE_CHARS) : null,
      authorizedProjectId,
      ...(rec.sideEffectUncertain ? { sideEffectUncertain: true } : {}),
    });

    if (options.onStepCompleted) {
      try {
        options.onStepCompleted(deepFreezeClone(rec));
      } catch (err) {
        // P2-03: Isolate external observer exceptions — never abort Executor or alter terminal step status;
        // WorkflowStore.appendAudit automatically redacts sensitive credentials.
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        store.appendAudit({
          event: 'STEP_CALLBACK_FAILED',
          taskId,
          planId: snapshot.planId,
          stepId: rec.stepId,
          executionStatus: rec.status,
          errorMessage: truncateText(rawErrMsg, MAX_ERROR_MESSAGE_CHARS),
          authorizedProjectId,
        });
      }
    }
  };

  let generatedReport: DeterministicReportSummary | undefined;
  let generatedSummaryText = '';

  // 6. Serial topological execution
  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    const rec = ctx.stepResults.get(stepId)!;
    ctx.currentStepId = stepId;

    // 6a. Deterministic report step waits for ALL preceding enabled steps to reach terminal states
    if (step.kind === 'synthesize_report') {
      const priorStepIds = snapshot.topologicalOrder.filter((id) => id !== stepId);
      const priorRecords = priorStepIds.map((id) => ctx.stepResults.get(id)!);

      // Fail-closed guard: step_report must NEVER synthesize while any prior enabled step is still non-terminal
      const nonTerminalPrior = priorRecords.find((r) => !isTerminalStepStatus(r.status));
      if (nonTerminalPrior) {
        const nowIso = new Date().toISOString();
        rec.startedAt = nowIso;
        rec.completedAt = nowIso;
        rec.durationMs = 0;
        rec.errorCode = 'UPSTREAM_NOT_TERMINAL';
        rec.errorMessage = `step_report refused to synthesize while "${nonTerminalPrior.stepId}" is in non-terminal status "${nonTerminalPrior.status}".`;
        transitionStep(stepId, 'HALTED', `UPSTREAM_NOT_TERMINAL:${nonTerminalPrior.stepId}`);
        const built = buildDeterministicReport(snapshot, ctx, 'PARTIAL_DEGRADED');
        generatedReport = built.report;
        generatedSummaryText = built.summaryText;
        rec.output = built.report;
        emitStepAudit(rec);
        continue;
      }

      const anyRejected = priorRecords.some((r) => r.status === 'REJECTED');
      const anyCancelled = Boolean(options.signal?.aborted) || priorRecords.some((r) => r.status === 'CANCELLED');
      const scanRec = ctx.stepResults.get('step_scan');
      const scanSucceeded = scanRec?.status === 'OK';
      const anyRequiredOrFailureIncomplete = priorRecords.some((r) => {
        if (r.status === 'OK') return false;
        const stepDef = snapshot.stepsById.get(r.stepId);
        // Expected optional step SKIPPED does not degrade completeness when all required baseline steps succeeded
        if (r.status === 'SKIPPED' && stepDef?.origin === 'llm_optional') return false;
        return true;
      });

      // Precedence invariant: SECURITY_HALTED / REJECTED ALWAYS takes precedence over CANCELLED.
      // Only treat execution as plain CANCELLED when NO step was REJECTED by security policy.
      if (!anyRejected && anyCancelled) {
        const nowIso = new Date().toISOString();
        rec.startedAt = nowIso;
        rec.completedAt = nowIso;
        rec.durationMs = 0;
        rec.errorCode = 'CANCELLED';
        rec.errorMessage = 'Execution cancelled before report synthesis.';
        transitionStep(stepId, 'CANCELLED', 'CANCELLED');
        const built = buildDeterministicReport(snapshot, ctx, 'CANCELLED');
        generatedReport = built.report;
        generatedSummaryText = built.summaryText;
        rec.output = built.report;
        rec.outputReference = {
          completeness: 'CANCELLED',
          deterministicFindingCount: built.report.deterministicFindingCount,
          incompleteStepCount: built.report.failedOrSkippedSteps.length,
          coverageGapCount: built.report.coverageGaps.length,
        };
        emitStepAudit(rec);
        continue;
      }

      if (anyRejected && anyCancelled) {
        ctx.degradedReasons.push(`${stepId}: CANCELLED_AFTER_SECURITY_REJECTION`);
      }

      const stepT0 = Date.now();
      rec.startedAt = new Date(stepT0).toISOString();
      rec.attempt = 1;
      rec.source = 'report_synthesizer';
      rec.inputReference = {
        scanId: ctx.scanId ?? null,
        stepCount: priorRecords.length,
        coverageGapCount: ctx.coverageGaps.length,
      };
      transitionStep(stepId, 'RUNNING', 'START_SYNTHESIZE_REPORT');

      const hasCoverageGaps = ctx.coverageGaps.length > 0;
      const completeness: PlanCompleteness = anyRejected
        ? 'SECURITY_HALTED'
        : !scanSucceeded || anyRequiredOrFailureIncomplete || hasCoverageGaps
          ? 'PARTIAL_DEGRADED'
          : 'COMPLETE';

      // P2-01: Transition step_report to its final irreversible status BEFORE building report.stepStatuses
      // so report.stepStatuses[stepId] === result.stepResults[stepId].status for every step (never RUNNING).
      if (completeness === 'COMPLETE') {
        transitionStep(stepId, 'OK', 'REPORT_COMPLETE');
      } else if (completeness === 'SECURITY_HALTED' || !scanSucceeded) {
        rec.errorCode = anyRejected ? 'SECURITY_HALTED' : scanRec?.errorCode ?? 'SCAN_FAILED';
        rec.errorMessage = anyRejected
          ? anyCancelled
            ? 'Execution halted due to security/policy rejection (cancellation was also observed during execution).'
            : 'Execution halted due to security/policy rejection.'
          : 'Deterministic baseline scan did not succeed; full audit could not be completed.';
        transitionStep(stepId, 'HALTED', rec.errorCode);
      } else {
        rec.errorCode = 'PARTIAL_DEGRADED';
        rec.errorMessage =
          anyRequiredOrFailureIncomplete && hasCoverageGaps
            ? `Report synthesized with partial results; some steps failed/skipped and evidence coverage has gaps (${ctx.coverageGaps.map((g) => g.code).join(', ')}).`
            : hasCoverageGaps
              ? `Report synthesized with partial coverage (${ctx.coverageGaps.map((g) => g.code).join(', ')}); tool execution succeeded but evidence coverage is incomplete.`
              : 'Report synthesized with partial results; some downstream steps did not succeed.';
        transitionStep(stepId, 'DEGRADED', 'PARTIAL_DEGRADED');
      }

      const built = buildDeterministicReport(snapshot, ctx, completeness);
      generatedReport = built.report;
      generatedSummaryText = built.summaryText;
      rec.output = built.report;
      rec.outputReference = {
        completeness,
        deterministicFindingCount: built.report.deterministicFindingCount,
        incompleteStepCount: built.report.failedOrSkippedSteps.length,
        coverageGapCount: built.report.coverageGaps.length,
      };
      rec.completedAt = new Date().toISOString();
      rec.durationMs = Date.now() - stepT0;
      emitStepAudit(rec);
      continue;
    }

    // 6b. Cancellation and global deadline checks before starting a tool step
    if (options.signal?.aborted) {
      const nowIso = new Date().toISOString();
      rec.startedAt = nowIso;
      rec.completedAt = nowIso;
      rec.durationMs = 0;
      rec.errorCode = 'CANCELLED';
      rec.errorMessage = 'Execution cancelled via AbortSignal before step start.';
      transitionStep(stepId, 'CANCELLED', 'ABORT_SIGNAL');
      emitStepAudit(rec);
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const nowIso = new Date().toISOString();
      rec.startedAt = nowIso;
      rec.completedAt = nowIso;
      rec.durationMs = 0;
      rec.errorCode = 'DEADLINE_EXCEEDED';
      rec.errorMessage = 'Global execution deadline exceeded before step start.';
      ctx.degradedReasons.push(`${stepId}: DEADLINE_EXCEEDED`);
      transitionStep(stepId, 'HALTED', 'DEADLINE_EXCEEDED');
      emitStepAudit(rec);
      continue;
    }

    // 6c. Upstream DAG dependency status gate (with strict security precedence & explicit step_status_in ERROR tolerance)
    const depGate = evaluateDagDependencies(step, snapshot.stepsById, ctx);
    for (const reason of depGate.propagatedDegradedReasons) {
      ctx.degradedReasons.push(reason);
    }
    if (!depGate.canProceed && depGate.blockStatus) {
      const nowIso = new Date().toISOString();
      rec.startedAt = nowIso;
      rec.completedAt = nowIso;
      rec.durationMs = 0;
      const reason = depGate.blockReason ?? 'DEPENDENCY_BLOCKED';
      if (depGate.blockStatus === 'SKIPPED') {
        rec.skipReason = reason;
      } else {
        rec.errorCode = reason.split(':')[0];
        rec.errorMessage = `Dependency gate stopped "${stepId}" (${reason}).`;
      }
      if (step.origin !== 'llm_optional' || depGate.blockStatus !== 'SKIPPED') {
        ctx.degradedReasons.push(`${stepId}: ${reason}`);
      }
      transitionStep(stepId, depGate.blockStatus, reason);
      emitStepAudit(rec);
      continue;
    }

    // 6d. Declarative PlanCondition evaluation (all 7 conditions supported in Phase 2C-C1)
    const condEval = evaluatePlanCondition(step, snapshot.stepsById, ctx);
    if (!condEval.matched) {
      const nowIso = new Date().toISOString();
      rec.startedAt = nowIso;
      rec.completedAt = nowIso;
      rec.durationMs = 0;
      if (condEval.rejected) {
        rec.errorCode = condEval.errorCode ?? 'INVALID_CONDITION';
        rec.errorMessage = condEval.message ?? `Condition rejected fail-closed for "${stepId}".`;
        ctx.degradedReasons.push(`${stepId}: ${rec.errorCode}`);
        transitionStep(stepId, 'REJECTED', rec.errorCode);
      } else {
        rec.skipReason = condEval.skipReason ?? 'CONDITION_NOT_MET';
        if (step.origin !== 'llm_optional') {
          ctx.degradedReasons.push(`${stepId}: ${rec.skipReason}`);
        }
        transitionStep(stepId, 'SKIPPED', rec.skipReason);
      }
      emitStepAudit(rec);
      continue;
    }

    // 6e. Resolve tool arguments strictly from structured template
    const toolName = step.toolName!;
    const resolvedArgsRes = resolveStepArgs(step, ctx);
    if (!resolvedArgsRes.ok) {
      const nowIso = new Date().toISOString();
      rec.startedAt = nowIso;
      rec.completedAt = nowIso;
      rec.durationMs = 0;
      rec.errorCode = resolvedArgsRes.code;
      rec.errorMessage = resolvedArgsRes.message;
      transitionStep(stepId, 'REJECTED', resolvedArgsRes.code);
      emitStepAudit(rec);
      continue;
    }
    const resolvedArgs = resolvedArgsRes.args;

    // 6f. Execute tool strictly through UnifiedToolRegistry with bounded timeout & late-settlement guard
    const stepT0 = Date.now();
    rec.startedAt = new Date(stepT0).toISOString();
    rec.attempt = 1;
    rec.inputReference = summarizeInputArgs(toolName, resolvedArgs);
    rec.source = toolName === 'query_datasheet' ? 'controlled_datasheet' : 'deterministic_tool';
    transitionStep(stepId, 'RUNNING', `DISPATCH_${toolName.toUpperCase()}`);

    const effectiveTimeoutMs = Math.min(stepTimeoutMs, Math.max(1, deadline - Date.now()));
    const stepController = new AbortController();
    const onExternalAbort = (): void => stepController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const semantics = registry.getToolExecutionSemantics(toolName, 'agent');
    const dispatchPromise = registry.dispatch('agent', toolName, resolvedArgs, {
      store,
      allowedRoots: options.allowedRoots,
      authorizedProjectId,
      authorizedProjectPath,
      // Phase 2C-B invariant: Executor NEVER mints or passes a FixPlan capability token
      trustedPlanFixCapability: undefined,
      signal: stepController.signal,
      snapshotProvider: options.snapshotProvider,
    });

    type RaceResult =
      | { kind: 'outcome'; outcome: ToolDispatchOutcome }
      | { kind: 'timeout' }
      | { kind: 'aborted' }
      | { kind: 'threw'; error: unknown };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const raceResult: RaceResult = await new Promise<RaceResult>((resolveRace) => {
      const finish = (res: RaceResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onExternalAbort);
        resolveRace(res);
      };

      timer = setTimeout(() => {
        stepController.abort();
        finish({ kind: 'timeout' });
      }, effectiveTimeoutMs);

      const onAbortRace = (): void => {
        finish({ kind: 'aborted' });
      };
      if (options.signal?.aborted) {
        onAbortRace();
        return;
      }
      options.signal?.addEventListener('abort', onAbortRace, { once: true });

      dispatchPromise.then(
        (outcome) => {
          options.signal?.removeEventListener('abort', onAbortRace);
          if (settled) {
            // Late-settling promise after timeout/cancel: audit ONLY, never mutate terminal step state or context!
            store.appendAudit({
              event: 'TOOL_SETTLED_AFTER_TIMEOUT',
              taskId,
              planId: snapshot.planId,
              stepId,
              toolName,
              authorizedProjectId,
              terminalStatus: rec.status,
              lateOk: outcome.ok,
              lateRejected: outcome.rejected,
              ...(outcome.scanId ? { lateScanId: outcome.scanId } : {}),
              ...(outcome.error?.code ? { lateErrorCode: outcome.error.code } : {}),
            });
            return;
          }
          finish({ kind: 'outcome', outcome });
        },
        (err) => {
          options.signal?.removeEventListener('abort', onAbortRace);
          if (settled) {
            store.appendAudit({
              event: 'TOOL_SETTLED_AFTER_TIMEOUT',
              taskId,
              planId: snapshot.planId,
              stepId,
              toolName,
              authorizedProjectId,
              terminalStatus: rec.status,
              lateOk: false,
              lateErrorMessage: truncateText(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS),
            });
            return;
          }
          finish({ kind: 'threw', error: err });
        },
      );
    });

    rec.completedAt = new Date().toISOString();
    rec.durationMs = Date.now() - stepT0;

    if (raceResult.kind === 'timeout') {
      rec.errorCode = 'TOOL_TIMEOUT';
      rec.errorMessage = `Tool "${toolName}" exceeded timeout (${effectiveTimeoutMs}ms).`;
      rec.sideEffectUncertain = semantics.businessSideEffect !== 'none';
      ctx.degradedReasons.push(`${stepId}: TOOL_TIMEOUT`);
      transitionStep(stepId, 'ERROR', 'TOOL_TIMEOUT');
      emitStepAudit(rec);
      continue;
    }

    if (raceResult.kind === 'aborted') {
      rec.errorCode = 'CANCELLED';
      rec.errorMessage = `Tool "${toolName}" cancelled via AbortSignal.`;
      rec.sideEffectUncertain = semantics.businessSideEffect !== 'none';
      ctx.degradedReasons.push(`${stepId}: CANCELLED`);
      transitionStep(stepId, 'CANCELLED', 'ABORT_SIGNAL');
      emitStepAudit(rec);
      continue;
    }

    if (raceResult.kind === 'threw') {
      const msg = raceResult.error instanceof Error ? raceResult.error.message : String(raceResult.error);
      rec.errorCode = 'EXECUTION_ERROR';
      rec.errorMessage = truncateText(msg, MAX_ERROR_MESSAGE_CHARS);
      rec.sideEffectUncertain = semantics.businessSideEffect !== 'none';
      ctx.degradedReasons.push(`${stepId}: EXECUTION_ERROR`);
      transitionStep(stepId, 'ERROR', 'EXECUTION_ERROR');
      emitStepAudit(rec);
      continue;
    }

    const outcome = raceResult.outcome;
    rec.outputReference = summarizeToolOutput(toolName, outcome);

    if (!outcome.ok) {
      rec.errorCode = outcome.error?.code ?? (outcome.rejected ? 'POLICY_VIOLATION' : 'EXECUTION_ERROR');
      rec.errorMessage = truncateText(
        outcome.error?.message ?? `Tool "${toolName}" failed.`,
        MAX_ERROR_MESSAGE_CHARS,
      );
      if (outcome.rejected) {
        ctx.degradedReasons.push(`${stepId}: ${rec.errorCode}`);
        transitionStep(stepId, 'REJECTED', rec.errorCode);
      } else {
        ctx.degradedReasons.push(`${stepId}: ${rec.errorCode}`);
        transitionStep(stepId, 'ERROR', rec.errorCode);
      }
      emitStepAudit(rec);
      continue;
    }

    // 6g. Cross-project identity verification before writing ANY tool result to PlanExecutionContext
    const projectCheck = verifyProjectBoundOutcome({
      outcome,
      store,
      allowedRoots: options.allowedRoots,
      authorizedProjectId,
      authorizedProjectPath,
    });
    if (!projectCheck.ok) {
      rec.errorCode = projectCheck.code;
      rec.errorMessage = projectCheck.message;
      ctx.degradedReasons.push(`${stepId}: ${projectCheck.code}`);
      transitionStep(stepId, 'REJECTED', projectCheck.code);
      emitStepAudit(rec);
      continue;
    }

    // 6h. Persist verified tool output into bounded PlanExecutionContext
    rec.output = outcome.output;
    const outObj =
      outcome.output && typeof outcome.output === 'object' && !Array.isArray(outcome.output)
        ? (outcome.output as Record<string, unknown>)
        : {};

    if (toolName === 'scan') {
      const verifiedScanId = outcome.scanId ?? (typeof outObj.scanId === 'string' ? outObj.scanId : undefined);
      if (!verifiedScanId) {
        rec.errorCode = 'INVALID_TOOL_OUTPUT';
        rec.errorMessage = 'Tool "scan" succeeded without returning a verified scanId.';
        transitionStep(stepId, 'ERROR', 'INVALID_TOOL_OUTPUT');
        emitStepAudit(rec);
        continue;
      }
      ctx.scanId = verifiedScanId;
      ctx.scanVerified = true;
      ctx.sourceHash =
        projectCheck.scanRecord?.sourceHash ??
        (typeof outObj.sourceHash === 'string' ? outObj.sourceHash : undefined);
      ctx.deterministicFindings = Array.isArray(outObj.findings)
        ? (outObj.findings as Array<Record<string, unknown>>)
        : [];
    } else if (toolName === 'inspect_project') {
      ctx.inspectSummary = outObj;
      const totalComponentCount =
        typeof outObj.totalComponentCount === 'number' ? outObj.totalComponentCount : undefined;
      const returnedComponentCount =
        typeof outObj.returnedComponentCount === 'number' ? outObj.returnedComponentCount : undefined;
      const totalNetCount = typeof outObj.totalNetCount === 'number' ? outObj.totalNetCount : undefined;
      const returnedNetCount = typeof outObj.returnedNetCount === 'number' ? outObj.returnedNetCount : undefined;

      const truncationDetails =
        outObj.truncationDetails &&
        typeof outObj.truncationDetails === 'object' &&
        !Array.isArray(outObj.truncationDetails)
          ? (outObj.truncationDetails as Record<string, unknown>)
          : undefined;

      const coverageObj =
        outObj.coverage && typeof outObj.coverage === 'object' && !Array.isArray(outObj.coverage)
          ? (outObj.coverage as Record<string, unknown>)
          : undefined;
      const covTotals =
        coverageObj?.totals && typeof coverageObj.totals === 'object' && !Array.isArray(coverageObj.totals)
          ? (coverageObj.totals as Record<string, unknown>)
          : undefined;
      const covReturned =
        coverageObj?.returned && typeof coverageObj.returned === 'object' && !Array.isArray(coverageObj.returned)
          ? (coverageObj.returned as Record<string, unknown>)
          : undefined;

      let coverageCountTruncated = false;
      if (covTotals && covReturned) {
        for (const key of Object.keys(covTotals)) {
          const tot = covTotals[key];
          const ret = covReturned[key];
          if (typeof tot === 'number' && typeof ret === 'number' && tot > ret) {
            coverageCountTruncated = true;
            break;
          }
        }
      }

      const rawComponents = Array.isArray(outObj.components)
        ? (outObj.components as Array<Record<string, unknown>>)
        : [];
      const rawNets = Array.isArray(outObj.nets) ? (outObj.nets as Array<Record<string, unknown>>) : [];

      // Fail-closed truncation check: top-level `false` can NEVER override inner truncation evidence
      const componentsTruncated =
        truncationDetails?.componentsTruncated === true ||
        (totalComponentCount !== undefined &&
          returnedComponentCount !== undefined &&
          totalComponentCount > returnedComponentCount) ||
        (totalComponentCount !== undefined && rawComponents.length > 0 && totalComponentCount > rawComponents.length);

      const netsTruncated =
        truncationDetails?.netsTruncated === true ||
        (totalNetCount !== undefined && returnedNetCount !== undefined && totalNetCount > returnedNetCount) ||
        (totalNetCount !== undefined && rawNets.length > 0 && totalNetCount > rawNets.length);

      const componentPinsTruncated =
        (typeof truncationDetails?.componentPinsTruncatedCount === 'number' &&
          truncationDetails.componentPinsTruncatedCount > 0) ||
        rawComponents.some(
          (c) =>
            c.pinsTruncated === true ||
            (typeof c.pinCount === 'number' && Array.isArray(c.pins) && c.pinCount > c.pins.length),
        );

      const netConnectionsTruncated =
        (typeof truncationDetails?.netConnectionsTruncatedCount === 'number' &&
          truncationDetails.netConnectionsTruncatedCount > 0) ||
        rawNets.some(
          (n) =>
            n.connectionsTruncated === true ||
            (typeof n.pinCount === 'number' && Array.isArray(n.connections) && n.pinCount > n.connections.length),
        );

      const coverageTruncated =
        truncationDetails?.coverageTruncated === true ||
        (Array.isArray(truncationDetails?.coverageTruncationReasons) &&
          truncationDetails.coverageTruncationReasons.length > 0) ||
        coverageObj?.truncated === true ||
        (Array.isArray(coverageObj?.truncationReasons) && coverageObj.truncationReasons.length > 0) ||
        coverageCountTruncated;

      const truncated =
        outObj.truncated === true ||
        componentsTruncated ||
        netsTruncated ||
        componentPinsTruncated ||
        netConnectionsTruncated ||
        coverageTruncated;

      ctx.inspectCoverage = {
        truncated,
        ...(totalComponentCount !== undefined ? { totalComponentCount } : {}),
        ...(returnedComponentCount !== undefined ? { returnedComponentCount } : {}),
        ...(totalNetCount !== undefined ? { totalNetCount } : {}),
        ...(returnedNetCount !== undefined ? { returnedNetCount } : {}),
        ...(truncationDetails ? { truncationDetails } : {}),
      };
      if (truncated) {
        const gap: CoverageGap = {
          code: 'INSPECT_TRUNCATED',
          stepId,
          toolName: 'inspect_project',
          message: `inspect_project output was truncated (returned ${ctx.inspectCoverage.returnedComponentCount ?? '?'}/${ctx.inspectCoverage.totalComponentCount ?? '?'} components, ${ctx.inspectCoverage.returnedNetCount ?? '?'}/${ctx.inspectCoverage.totalNetCount ?? '?'} nets).`,
          details: {
            ...(truncationDetails ?? {}),
            componentsTruncated,
            netsTruncated,
            componentPinsTruncated,
            netConnectionsTruncated,
            coverageTruncated,
          },
        };
        ctx.coverageGaps.push(gap);
        ctx.degradedReasons.push(`${stepId}: INSPECT_TRUNCATED`);
      }
    } else if (toolName === 'query_datasheet') {
      const rawFacts = Array.isArray(outObj.facts) ? (outObj.facts as Array<Record<string, unknown>>) : [];
      const rawWarnings = Array.isArray(outObj.warnings) ? (outObj.warnings as string[]) : [];
      ctx.datasheetFacts = rawFacts;
      ctx.datasheetWarnings = rawWarnings;

      const found = typeof outObj.found === 'boolean' ? outObj.found : rawFacts.length > 0;
      const totalFactCount = typeof outObj.totalFactCount === 'number' ? outObj.totalFactCount : rawFacts.length;
      const returnedFactCount =
        typeof outObj.returnedFactCount === 'number' ? outObj.returnedFactCount : rawFacts.length;
      const totalWarningCount =
        typeof outObj.totalWarningCount === 'number' ? outObj.totalWarningCount : rawWarnings.length;
      const returnedWarningCount =
        typeof outObj.returnedWarningCount === 'number' ? outObj.returnedWarningCount : rawWarnings.length;

      // Component-level coverage metadata (strictly separating real part numbers from designators)
      const queriedComponentCount =
        typeof outObj.queriedComponentCount === 'number' ? outObj.queriedComponentCount : undefined;
      const matchedComponentCount =
        typeof outObj.matchedComponentCount === 'number' ? outObj.matchedComponentCount : undefined;
      const unmatchedComponentCount =
        typeof outObj.unmatchedComponentCount === 'number'
          ? outObj.unmatchedComponentCount
          : queriedComponentCount !== undefined && matchedComponentCount !== undefined
            ? Math.max(0, queriedComponentCount - matchedComponentCount)
            : undefined;
      const missingPartNumberComponentCount =
        typeof outObj.missingPartNumberComponentCount === 'number'
          ? outObj.missingPartNumberComponentCount
          : undefined;
      const unmatchedPartNumbers = Array.isArray(outObj.unmatchedPartNumbers)
        ? (outObj.unmatchedPartNumbers.filter((x): x is string => typeof x === 'string') as string[])
        : undefined;
      const totalUnmatchedPartNumberCount =
        typeof outObj.totalUnmatchedPartNumberCount === 'number'
          ? outObj.totalUnmatchedPartNumberCount
          : unmatchedPartNumbers?.length;
      const returnedUnmatchedPartNumberCount =
        typeof outObj.returnedUnmatchedPartNumberCount === 'number'
          ? outObj.returnedUnmatchedPartNumberCount
          : unmatchedPartNumbers?.length;
      const unmatchedPartNumbersTruncated =
        outObj.unmatchedPartNumbersTruncated === true ||
        (totalUnmatchedPartNumberCount !== undefined &&
          returnedUnmatchedPartNumberCount !== undefined &&
          totalUnmatchedPartNumberCount > returnedUnmatchedPartNumberCount);

      const unmatchedDesignators = Array.isArray(outObj.unmatchedDesignators)
        ? (outObj.unmatchedDesignators.filter((x): x is string => typeof x === 'string') as string[])
        : undefined;
      const totalUnmatchedDesignatorCount =
        typeof outObj.totalUnmatchedDesignatorCount === 'number'
          ? outObj.totalUnmatchedDesignatorCount
          : unmatchedDesignators?.length;
      const returnedUnmatchedDesignatorCount =
        typeof outObj.returnedUnmatchedDesignatorCount === 'number'
          ? outObj.returnedUnmatchedDesignatorCount
          : unmatchedDesignators?.length;
      const unmatchedDesignatorsTruncated =
        outObj.unmatchedDesignatorsTruncated === true ||
        (totalUnmatchedDesignatorCount !== undefined &&
          returnedUnmatchedDesignatorCount !== undefined &&
          totalUnmatchedDesignatorCount > returnedUnmatchedDesignatorCount);

      const unmatchedComponentRefs: UnmatchedComponentRef[] | undefined = Array.isArray(outObj.unmatchedComponentRefs)
        ? (outObj.unmatchedComponentRefs as Array<Record<string, unknown>>)
            .filter(
              (r) =>
                r &&
                typeof r === 'object' &&
                typeof r.uniqueId === 'string' &&
                typeof r.designator === 'string',
            )
            .map((r) => ({
              uniqueId: r.uniqueId as string,
              designator: r.designator as string,
              ...(typeof r.partNumber === 'string' && r.partNumber.trim()
                ? { partNumber: r.partNumber.trim() }
                : {}),
            }))
        : undefined;
      const totalUnmatchedComponentRefCount =
        typeof outObj.totalUnmatchedComponentRefCount === 'number'
          ? outObj.totalUnmatchedComponentRefCount
          : unmatchedComponentRefs?.length;
      const returnedUnmatchedComponentRefCount =
        typeof outObj.returnedUnmatchedComponentRefCount === 'number'
          ? outObj.returnedUnmatchedComponentRefCount
          : unmatchedComponentRefs?.length;
      const unmatchedComponentRefsTruncated =
        outObj.unmatchedComponentRefsTruncated === true ||
        (totalUnmatchedComponentRefCount !== undefined &&
          returnedUnmatchedComponentRefCount !== undefined &&
          totalUnmatchedComponentRefCount > returnedUnmatchedComponentRefCount);

      // Fail-closed truncation check: top-level `false` can NEVER override any inner truncation evidence
      const factsTruncated =
        outObj.factsTruncated === true ||
        totalFactCount > returnedFactCount ||
        totalFactCount > rawFacts.length;

      const warningsTruncated =
        outObj.warningsTruncated === true ||
        totalWarningCount > returnedWarningCount ||
        totalWarningCount > rawWarnings.length;

      const totalQueryPartNumberCount =
        typeof outObj.totalQueryPartNumberCount === 'number' ? outObj.totalQueryPartNumberCount : undefined;
      const returnedQueryPartNumberCount =
        typeof outObj.returnedQueryPartNumberCount === 'number' ? outObj.returnedQueryPartNumberCount : undefined;
      const queryPartNumbersTruncated =
        outObj.queryPartNumbersTruncated === true ||
        (totalQueryPartNumberCount !== undefined &&
          returnedQueryPartNumberCount !== undefined &&
          totalQueryPartNumberCount > returnedQueryPartNumberCount);

      const warningTextTruncatedCount =
        typeof outObj.warningTextTruncatedCount === 'number' ? outObj.warningTextTruncatedCount : 0;
      const nestedFromObj =
        typeof outObj.nestedFactFieldsTruncatedCount === 'number' ? outObj.nestedFactFieldsTruncatedCount : 0;
      const nestedFromItems = rawFacts.filter((f) => {
        const sectionCountMismatch =
          (typeof f.totalSectionCount === 'number' &&
            typeof f.returnedSectionCount === 'number' &&
            f.totalSectionCount > f.returnedSectionCount) ||
          (typeof f.totalSectionCount === 'number' &&
            Array.isArray(f.sections) &&
            f.totalSectionCount > f.sections.length);
        const pinRuleCountMismatch =
          (typeof f.totalPinRuleCount === 'number' &&
            typeof f.returnedPinRuleCount === 'number' &&
            f.totalPinRuleCount > f.returnedPinRuleCount) ||
          (typeof f.totalPinRuleCount === 'number' &&
            Array.isArray(f.pinRules) &&
            f.totalPinRuleCount > f.pinRules.length);
        const lcscIdCountMismatch =
          (typeof f.totalLcscIdCount === 'number' &&
            typeof f.returnedLcscIdCount === 'number' &&
            f.totalLcscIdCount > f.returnedLcscIdCount) ||
          (typeof f.totalLcscIdCount === 'number' &&
            Array.isArray(f.lcscIds) &&
            f.totalLcscIdCount > f.lcscIds.length);
        return (
          f.truncated === true ||
          f.sectionsTruncated === true ||
          f.summaryTruncated === true ||
          f.lcscIdsTruncated === true ||
          f.pinRulesTruncated === true ||
          sectionCountMismatch ||
          pinRuleCountMismatch ||
          lcscIdCountMismatch
        );
      }).length;
      const nestedFactFieldsTruncatedCount = Math.max(nestedFromObj, nestedFromItems);

      const truncated =
        outObj.truncated === true ||
        factsTruncated ||
        warningsTruncated ||
        queryPartNumbersTruncated ||
        unmatchedPartNumbersTruncated ||
        unmatchedDesignatorsTruncated ||
        unmatchedComponentRefsTruncated ||
        warningTextTruncatedCount > 0 ||
        nestedFactFieldsTruncatedCount > 0 ||
        totalFactCount > returnedFactCount ||
        totalWarningCount > returnedWarningCount;

      // Preserve controlled datasheet provenance for every returned fact
      const sources: DatasheetFactSourceRef[] = rawFacts.map((f) => ({
        partNumber: typeof f.partNumber === 'string' ? f.partNumber : '',
        profileId: typeof f.profileId === 'string' ? f.profileId : '',
        source: typeof f.source === 'string' ? f.source : '',
        section: typeof f.section === 'string' ? f.section : '',
      }));

      ctx.datasheetCoverage = {
        found,
        truncated,
        ...(queriedComponentCount !== undefined ? { queriedComponentCount } : {}),
        ...(matchedComponentCount !== undefined ? { matchedComponentCount } : {}),
        ...(unmatchedComponentCount !== undefined ? { unmatchedComponentCount } : {}),
        ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
        ...(unmatchedPartNumbers !== undefined ? { unmatchedPartNumbers } : {}),
        ...(totalUnmatchedPartNumberCount !== undefined ? { totalUnmatchedPartNumberCount } : {}),
        ...(returnedUnmatchedPartNumberCount !== undefined ? { returnedUnmatchedPartNumberCount } : {}),
        ...(unmatchedPartNumbers !== undefined || outObj.unmatchedPartNumbersTruncated !== undefined
          ? { unmatchedPartNumbersTruncated }
          : {}),
        ...(unmatchedDesignators !== undefined ? { unmatchedDesignators } : {}),
        ...(totalUnmatchedDesignatorCount !== undefined ? { totalUnmatchedDesignatorCount } : {}),
        ...(returnedUnmatchedDesignatorCount !== undefined ? { returnedUnmatchedDesignatorCount } : {}),
        ...(unmatchedDesignators !== undefined || outObj.unmatchedDesignatorsTruncated !== undefined
          ? { unmatchedDesignatorsTruncated }
          : {}),
        ...(unmatchedComponentRefs !== undefined ? { unmatchedComponentRefs } : {}),
        ...(totalUnmatchedComponentRefCount !== undefined ? { totalUnmatchedComponentRefCount } : {}),
        ...(returnedUnmatchedComponentRefCount !== undefined ? { returnedUnmatchedComponentRefCount } : {}),
        ...(unmatchedComponentRefs !== undefined || outObj.unmatchedComponentRefsTruncated !== undefined
          ? { unmatchedComponentRefsTruncated }
          : {}),
        totalFactCount,
        returnedFactCount,
        totalWarningCount,
        returnedWarningCount,
        factsTruncated,
        warningsTruncated,
        ...(queryPartNumbersTruncated || outObj.queryPartNumbersTruncated !== undefined
          ? { queryPartNumbersTruncated }
          : {}),
        ...(warningTextTruncatedCount > 0 || outObj.warningTextTruncatedCount !== undefined
          ? { warningTextTruncatedCount }
          : {}),
        ...(nestedFactFieldsTruncatedCount > 0 || outObj.nestedFactFieldsTruncatedCount !== undefined
          ? { nestedFactFieldsTruncatedCount }
          : {}),
        sources,
      };

      if (!found) {
        ctx.coverageGaps.push({
          code: 'DATASHEET_NOT_FOUND',
          stepId,
          toolName: 'query_datasheet',
          message:
            'No matching controlled datasheet profile was found for project components; datasheet evidence is missing.',
          details: {
            totalFactCount,
            returnedFactCount,
            ...(queriedComponentCount !== undefined ? { queriedComponentCount } : {}),
            ...(unmatchedComponentCount !== undefined ? { unmatchedComponentCount } : {}),
            ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
          },
        });
        ctx.degradedReasons.push(`${stepId}: DATASHEET_NOT_FOUND`);
      }
      if (unmatchedComponentCount !== undefined && unmatchedComponentCount > 0) {
        const preview = [
          ...(unmatchedPartNumbers ?? []).slice(0, 3),
          ...(missingPartNumberComponentCount ? [`${missingPartNumberComponentCount} missing partNumber`] : []),
        ].join(', ');
        ctx.coverageGaps.push({
          code: 'DATASHEET_PARTS_UNMATCHED',
          stepId,
          toolName: 'query_datasheet',
          message: `${unmatchedComponentCount} of ${queriedComponentCount ?? '?'} queried component(s) lack controlled datasheet profiles (${preview || 'unlisted'}).`,
          details: {
            queriedComponentCount,
            matchedComponentCount,
            unmatchedComponentCount,
            ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
            unmatchedPartNumbers: unmatchedPartNumbers ?? [],
            ...(totalUnmatchedPartNumberCount !== undefined ? { totalUnmatchedPartNumberCount } : {}),
            unmatchedPartNumbersTruncated,
            unmatchedDesignators: unmatchedDesignators ?? [],
            ...(totalUnmatchedDesignatorCount !== undefined ? { totalUnmatchedDesignatorCount } : {}),
            unmatchedDesignatorsTruncated,
          },
        });
        ctx.degradedReasons.push(`${stepId}: DATASHEET_PARTS_UNMATCHED`);
      }
      if (factsTruncated) {
        ctx.coverageGaps.push({
          code: 'DATASHEET_FACTS_TRUNCATED',
          stepId,
          toolName: 'query_datasheet',
          message: `Datasheet facts were truncated (returned ${returnedFactCount} of ${totalFactCount}).`,
          details: { totalFactCount, returnedFactCount },
        });
        ctx.degradedReasons.push(`${stepId}: DATASHEET_FACTS_TRUNCATED`);
      }
      if (warningsTruncated) {
        ctx.coverageGaps.push({
          code: 'DATASHEET_WARNINGS_TRUNCATED',
          stepId,
          toolName: 'query_datasheet',
          message: `Datasheet warnings were truncated (returned ${returnedWarningCount} of ${totalWarningCount}).`,
          details: { totalWarningCount, returnedWarningCount },
        });
        ctx.degradedReasons.push(`${stepId}: DATASHEET_WARNINGS_TRUNCATED`);
      }
      if (truncated) {
        ctx.coverageGaps.push({
          code: 'DATASHEET_TRUNCATED',
          stepId,
          toolName: 'query_datasheet',
          message: `query_datasheet output was truncated (facts=${returnedFactCount}/${totalFactCount}, warnings=${returnedWarningCount}/${totalWarningCount}).`,
          details: {
            factsTruncated,
            warningsTruncated,
            queryPartNumbersTruncated,
            unmatchedPartNumbersTruncated,
            warningTextTruncatedCount,
            nestedFactFieldsTruncatedCount,
          },
        });
        ctx.degradedReasons.push(`${stepId}: DATASHEET_TRUNCATED`);
      }
    }

    transitionStep(stepId, 'OK', 'TOOL_OK');
    emitStepAudit(rec);
  }

  // 7. Compute final Executor state & emit completion audit
  const stepResultsObj: Record<string, StepExecutionRecord> = {};
  const stepStatusSummary: Record<string, StepExecutionStatus> = {};
  for (const [id, r] of ctx.stepResults.entries()) {
    stepResultsObj[id] = { ...r };
    stepStatusSummary[id] = r.status;
  }

  const allRecords = Array.from(ctx.stepResults.values());
  const anyRejected = allRecords.some((r) => r.status === 'REJECTED');
  const anyCancelled = allRecords.some((r) => r.status === 'CANCELLED');
  const scanOk = ctx.stepResults.get('step_scan')?.status === 'OK';
  const reportStatus = ctx.stepResults.get('step_report')?.status;

  let finalState: ExecutorRunState;
  let completeness: PlanCompleteness;
  let finalErrorCode: string | undefined;
  let finalErrorMessage: string | undefined;

  // Precedence: 1. SECURITY_HALTED / REJECTED -> 2. CANCELLED -> 3. FAILED -> 4. DEGRADED -> 5. SUCCEEDED
  if (anyRejected) {
    finalState = 'REJECTED';
    completeness = 'SECURITY_HALTED';
    const rejectedStep = allRecords.find((r) => r.status === 'REJECTED');
    finalErrorCode = rejectedStep?.errorCode ?? 'POLICY_VIOLATION';
    finalErrorMessage = rejectedStep?.errorMessage ?? 'Step rejected by security policy.';
  } else if (anyCancelled) {
    finalState = 'CANCELLED';
    completeness = 'CANCELLED';
    finalErrorCode = 'CANCELLED';
    finalErrorMessage = 'Planned execution cancelled.';
  } else if (!scanOk) {
    finalState = 'FAILED';
    completeness = 'PARTIAL_DEGRADED';
    const scanStep = ctx.stepResults.get('step_scan');
    finalErrorCode = scanStep?.errorCode ?? 'SCAN_FAILED';
    finalErrorMessage = scanStep?.errorMessage ?? 'Deterministic baseline scan failed.';
  } else if (
    reportStatus === 'DEGRADED' ||
    ctx.coverageGaps.length > 0 ||
    allRecords.some((r) => {
      if (r.stepId === 'step_report') return r.status !== 'OK';
      if (r.status === 'OK') return false;
      const stepDef = snapshot.stepsById.get(r.stepId);
      if (r.status === 'SKIPPED' && stepDef?.origin === 'llm_optional') return false;
      return true;
    })
  ) {
    finalState = 'DEGRADED';
    completeness = 'PARTIAL_DEGRADED';
  } else {
    finalState = 'SUCCEEDED';
    completeness = 'COMPLETE';
  }

  const durationMs = Date.now() - t0;
  store.appendAudit({
    event: 'PLAN_EXECUTION_COMPLETED',
    taskId,
    planId: snapshot.planId,
    planDigest: snapshot.planDigest,
    authorizedProjectId,
    finalState,
    completeness,
    durationMs,
    ...(ctx.scanId ? { scanId: ctx.scanId } : {}),
    stepStatusSummary,
  });

  return {
    taskId,
    planId: snapshot.planId,
    planDigest: snapshot.planDigest,
    authorizedProjectId,
    authorizedProjectPath,
    state: finalState,
    completeness,
    ...(ctx.scanId ? { scanId: ctx.scanId } : {}),
    deterministicFindingCount: ctx.deterministicFindings.length,
    durationMs,
    summaryText: generatedSummaryText || `Planned execution finished with state=${finalState}.`,
    ...(generatedReport ? { report: generatedReport } : {}),
    topologicalOrder: snapshot.topologicalOrder,
    stepResults: stepResultsObj,
    degradedReasons: [...ctx.degradedReasons],
    ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
    ...(finalErrorMessage ? { errorMessage: finalErrorMessage } : {}),
  };
}

/**
 * Trusted top-level entry point for planned Agent execution (coexists cleanly with `runBoundedAgent`).
 *
 * In Phase 2C-B:
 * - Builds both the unforgeable `TrustedPlanEnvelope` and deterministic `ExecutionPlan` with
 *   `enableAiReview = false` by default (deterministic read-only audit chain).
 * - Never invokes LLM tool-calling loops and never delegates `plan_fix` / `approve` / `apply`.
 */
export async function runPlannedAgent(options: RunPlannedAgentOptions): Promise<PlannedAgentResult> {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const enableAiReview = options.enableAiReview ?? false;

  const envelope = buildTrustedPlanEnvelope({
    task: options.task,
    projectPath: options.projectPath,
    explicitFixPlanRequested: options.explicitFixPlanRequested,
    enableAiReview,
    registry,
  });

  const plan = await createExecutionPlan({
    task: options.task,
    projectPath: options.projectPath,
    explicitFixPlanRequested: envelope.trustedExplicitFixPlanRequested,
    enableAiReview,
    registry,
    maxPlanSteps: options.maxPlanSteps,
    signal: options.signal,
  });

  return executeValidatedPlan({
    plan,
    envelope,
    store: options.store,
    registry,
    provider: options.provider,
    allowedRoots: options.allowedRoots,
    budgetMs: options.budgetMs,
    stepTimeoutMs: options.stepTimeoutMs,
    maxPlanSteps: options.maxPlanSteps,
    maxContextBytes: options.maxContextBytes,
    signal: options.signal,
    snapshotProvider: options.snapshotProvider,
    onStepCompleted: options.onStepCompleted,
  });
}
