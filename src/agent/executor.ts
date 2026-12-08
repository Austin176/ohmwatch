// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { MAX_RAW_RESPONSE_BYTES, type VerifiedAuditFinding } from '../evidence/schema.ts';
import { ProviderError, type TypedLlmProvider, type TypedLlmResponse } from '../llm/provider.ts';
import { canonicalJson, generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath } from '../security/pathGuard.ts';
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
  computeDiagnosticReserveBytes,
  computeEmergencyDiagnosticReserveBytes,
  createInternalExecutionContext,
  isAllowedContextRefPath,
  listAllowedContextRefPaths,
  measureJsonStringUtf8Bytes,
  sanitizeAndMeasureJsonValue,
  validateArgsTemplateSafety,
  validateContextByteBudget,
  validatePlanArgsTemplatesPreflight,
  type BudgetOverflowDiagnostic,
  type ContextBudgetSummary,
  type ContextSlotName,
  type ContextSnapshotResult,
  type ContextWriteErrorCode,
  type ContextWriteResult,
  type CoverageGap,
  type CoverageGapCode,
  type DatasheetCoverageMetadata,
  type DatasheetFactSourceRef,
  type EmergencyDiagnosticWriteResult,
  type InspectCoverageMetadata,
  type PlanArgsTemplatesPreflightResult,
  type PlanExecutionContext,
  type ResolveStepArgsResult,
  type StepExecutionRecord,
  type UnmatchedComponentRef,
} from './context.ts';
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
import {
  buildSemanticReviewProjection,
  parseSemanticReviewResponse,
} from './promptProjection.ts';
import type {
  SemanticCandidateProvenance,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
} from './semanticTypes.ts';
import {
  DEFAULT_TOOL_REGISTRY,
  MAX_INSPECT_PINS_PER_COMPONENT,
  type UnifiedToolRegistry,
} from './toolRegistry.ts';
import type { ToolDispatchOutcome, ToolRetrySafety } from './types.ts';

export {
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
  computeDiagnosticReserveBytes,
  computeEmergencyDiagnosticReserveBytes,
  isAllowedContextRefPath,
  listAllowedContextRefPaths,
  measureJsonStringUtf8Bytes,
  sanitizeAndMeasureJsonValue,
  validateArgsTemplateSafety,
  validateContextByteBudget,
  validatePlanArgsTemplatesPreflight,
  type BudgetOverflowDiagnostic,
  type ContextBudgetSummary,
  type ContextSlotName,
  type ContextSnapshotResult,
  type ContextWriteErrorCode,
  type ContextWriteResult,
  type CoverageGap,
  type CoverageGapCode,
  type DatasheetCoverageMetadata,
  type DatasheetFactSourceRef,
  type EmergencyDiagnosticWriteResult,
  type InspectCoverageMetadata,
  type PlanArgsTemplatesPreflightResult,
  type PlanExecutionContext,
  type ResolveStepArgsResult,
  type StepExecutionRecord,
  type UnmatchedComponentRef,
};

export const DEFAULT_EXECUTOR_BUDGET_MS = 120_000;
export const DEFAULT_EXECUTOR_STEP_TIMEOUT_MS = 30_000;
const MAX_AUDIT_REF_CHARS = 512;
const MAX_ERROR_MESSAGE_CHARS = 512;

export interface ParsedInspectPin {
  readonly raw: string;
  readonly pinNumber: string;
  readonly normalizedPinNumber: string;
  readonly pinName: string;
  readonly net: string;
}

export interface InspectPinConflict {
  readonly componentUniqueId: string;
  readonly componentDesignator: string;
  readonly pinNumber: string;
  readonly conflictType: 'NAME_MISMATCH' | 'NET_MISMATCH' | 'NAME_AND_NET_MISMATCH';
  readonly existing: { readonly pinName: string; readonly net: string; readonly raw: string };
  readonly incoming: { readonly pinName: string; readonly net: string; readonly raw: string };
}

/**
 * Strictly parses an `inspect_project` pin entry (`<pinName>(#<pinNumber>)-><net>`).
 * Returns `null` when the pin number is missing, blank, malformed, or unparseable so
 * malformed pin rows can never be silently counted toward pagination completeness.
 */
export function parseInspectPinString(pinStr: string): ParsedInspectPin | null {
  if (typeof pinStr !== 'string') return null;
  const m = pinStr.match(/^(.*)\(#([^)]+)\)->(.*)$/);
  if (!m) return null;
  const pinName = m[1].trim();
  const rawPinNumber = m[2].trim();
  const net = m[3].trim();
  if (!pinName || !rawPinNumber || !/^[A-Za-z0-9_.-]{1,32}$/.test(rawPinNumber)) {
    return null;
  }
  const normalizedPinNumber = /^\d+$/.test(rawPinNumber)
    ? String(Number(rawPinNumber))
    : rawPinNumber.toUpperCase();
  return {
    raw: pinStr,
    pinNumber: rawPinNumber,
    normalizedPinNumber,
    pinName,
    net,
  };
}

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

export type ValidationCommitState = 'COMMITTED' | 'NOT_RUN' | 'NOT_COMMITTED';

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
  readonly budgetOverflowDiagnostics?: readonly BudgetOverflowDiagnostic[];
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
  /** Three strictly mutually-exclusive finding sets (Rev.2.3 §10.1). */
  readonly deterministicFindings: ReadonlyArray<Record<string, unknown>>;
  readonly validatedSemanticFindings: ReadonlyArray<VerifiedAuditFinding>;
  readonly unverifiedCandidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
  readonly semanticValidationStats?: Readonly<ValidatedFindingsMetadata>;
  readonly validationCommitState: ValidationCommitState;
  /** Backwards-compatible alias strictly equal to `deterministicFindings`. */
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
  contextBudget?: Readonly<ContextBudgetSummary>;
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

type StepRaceTerminalReason = 'resolved' | 'rejected' | 'sync_throw' | 'timeout' | 'aborted';

type StepRaceOutcome<T> =
  | { kind: 'resolved'; value: T }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'threw'; error: unknown };

/**
 * Unified, idempotent race primitive for both LLM and tool step execution (Phase 4.1 / 4.1.1).
 * Guarantees that:
 * - At most ONE listener is registered on `externalSignal`.
 * - Every exit path (resolved, rejected, sync_throw, timeout, aborted) records an explicit
 *   `terminalReason` and clears the timer + removes the `externalSignal` listener immediately
 *   and idempotently — even if the underlying Promise NEVER settles.
 * - Late-settling promises (resolve or reject after timeout or external abort) receive the
 *   exact `terminalReason` so callers distinguish `*_SETTLED_AFTER_TIMEOUT` from
 *   `*_SETTLED_AFTER_ABORT` without mutating terminal state or causing unhandled rejections.
 */
async function raceStepOperation<T>(params: {
  timeoutMs: number;
  externalSignal?: AbortSignal;
  start: (stepSignal: AbortSignal) => Promise<T>;
  onLateResolve: (value: T, terminalReason: StepRaceTerminalReason) => void;
  onLateReject: (error: unknown, terminalReason: StepRaceTerminalReason) => void;
}): Promise<StepRaceOutcome<T>> {
  if (params.externalSignal?.aborted) {
    return { kind: 'aborted' };
  }

  const internalController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let terminalReason: StepRaceTerminalReason | undefined;
  let cleanedUp = false;
  let externalListenerAttached = false;

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (externalListenerAttached && params.externalSignal) {
      params.externalSignal.removeEventListener('abort', onExternalAbort);
      externalListenerAttached = false;
    }
  };

  let resolveRace!: (res: StepRaceOutcome<T>) => void;
  const finish = (res: StepRaceOutcome<T>, reason: StepRaceTerminalReason): void => {
    if (terminalReason !== undefined) return;
    terminalReason = reason;
    cleanup();
    resolveRace(res);
  };

  const onExternalAbort = (): void => {
    internalController.abort();
    finish({ kind: 'aborted' }, 'aborted');
  };

  return await new Promise<StepRaceOutcome<T>>((resolve) => {
    resolveRace = resolve;

    if (params.externalSignal) {
      if (params.externalSignal.aborted) {
        onExternalAbort();
        return;
      }
      params.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      externalListenerAttached = true;
    }

    timer = setTimeout(() => {
      internalController.abort();
      finish({ kind: 'timeout' }, 'timeout');
    }, params.timeoutMs);

    let operationPromise: Promise<T>;
    try {
      operationPromise = params.start(internalController.signal);
    } catch (syncErr) {
      finish({ kind: 'threw', error: syncErr }, 'sync_throw');
      return;
    }

    operationPromise.then(
      (value) => {
        if (terminalReason !== undefined) {
          try {
            params.onLateResolve(value, terminalReason);
          } catch {
            // Audit failures on late settlement must never surface as unhandled rejections
          }
          return;
        }
        finish({ kind: 'resolved', value }, 'resolved');
      },
      (err) => {
        if (terminalReason !== undefined) {
          try {
            params.onLateReject(err, terminalReason);
          } catch {
            // Audit failures on late settlement must never surface as unhandled rejections
          }
          return;
        }
        finish({ kind: 'threw', error: err }, 'rejected');
      },
    );
  });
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
  if (toolName === 'validate_findings' && Array.isArray(args.findings)) {
    summary.candidateCount = args.findings.length;
  }
  return boundReference(summary) ?? summary;
}

/**
 * Reads an own data property safely via `Object.getOwnPropertyDescriptor` WITHOUT invoking
 * accessor getters or walking the prototype chain. Returns `undefined` for non-objects,
 * missing properties, or accessor getters/setters.
 */
function getOwnDataProperty(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
    return undefined;
  }
  return desc.value;
}

function summarizeToolOutput(toolName: string, outcome: ToolDispatchOutcome): Record<string, unknown> {
  const rawOut = outcome.output;
  const summary: Record<string, unknown> = {
    ok: outcome.ok,
    rejected: outcome.rejected,
  };
  if (outcome.scanId) summary.scanId = outcome.scanId;
  if (outcome.planId) summary.planId = outcome.planId;
  if (toolName === 'scan') {
    const findingCount = getOwnDataProperty(rawOut, 'findingCount');
    if (typeof findingCount === 'number') summary.findingCount = findingCount;
  }
  if (toolName === 'inspect_project') {
    const totalComponentCount = getOwnDataProperty(rawOut, 'totalComponentCount');
    const totalNetCount = getOwnDataProperty(rawOut, 'totalNetCount');
    const truncated = getOwnDataProperty(rawOut, 'truncated');
    if (typeof totalComponentCount === 'number') summary.totalComponentCount = totalComponentCount;
    if (typeof totalNetCount === 'number') summary.totalNetCount = totalNetCount;
    if (typeof truncated === 'boolean') summary.truncated = truncated;
  }
  if (toolName === 'query_datasheet') {
    const found = getOwnDataProperty(rawOut, 'found');
    const totalFactCount = getOwnDataProperty(rawOut, 'totalFactCount');
    const totalWarningCount = getOwnDataProperty(rawOut, 'totalWarningCount');
    const truncated = getOwnDataProperty(rawOut, 'truncated');
    if (typeof found === 'boolean') summary.found = found;
    if (typeof totalFactCount === 'number') summary.totalFactCount = totalFactCount;
    if (typeof totalWarningCount === 'number') summary.totalWarningCount = totalWarningCount;
    if (typeof truncated === 'boolean') summary.truncated = truncated;
  }
  if (toolName === 'validate_findings') {
    const rawItemCount = getOwnDataProperty(rawOut, 'rawItemCount');
    const validatedCount = getOwnDataProperty(rawOut, 'validatedCount');
    const hallucinationDroppedCount = getOwnDataProperty(rawOut, 'hallucinationDroppedCount');
    const unrelatedNetDroppedCount = getOwnDataProperty(rawOut, 'unrelatedNetDroppedCount');
    const duplicateDroppedCount = getOwnDataProperty(rawOut, 'duplicateDroppedCount');
    if (typeof rawItemCount === 'number') summary.rawItemCount = rawItemCount;
    if (typeof validatedCount === 'number') summary.validatedCount = validatedCount;
    if (typeof hallucinationDroppedCount === 'number') summary.hallucinationDroppedCount = hallucinationDroppedCount;
    if (typeof unrelatedNetDroppedCount === 'number') summary.unrelatedNetDroppedCount = unrelatedNetDroppedCount;
    if (typeof duplicateDroppedCount === 'number') summary.duplicateDroppedCount = duplicateDroppedCount;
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

function hasLockedBaselineStepInEnvelope(
  envelope: Readonly<TrustedPlanEnvelope>,
  stepId: string,
  kind: PlanStepKind,
  toolName?: string,
): boolean {
  return envelope.requiredBaselineSteps.some(
    (s) =>
      s.stepId === stepId &&
      s.kind === kind &&
      s.toolName === toolName &&
      s.locked === true &&
      s.origin === 'deterministic_baseline',
  );
}

function runPhase2cbPreflight(
  snapshot: FrozenExecutionPlanSnapshot,
  maxContextBytes = DEFAULT_MAX_CONTEXT_BYTES,
): PreflightFailure | null {
  // Hard block FixPlan in Phase 2C-B/C2-B (deferred to Phase 2C-E one-time capability tokens)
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
      if (step.toolName === 'validate_findings') {
        const isLockedBaselineValidate =
          step.stepId === 'step_validate_findings' &&
          step.locked === true &&
          step.origin === 'deterministic_baseline' &&
          step.allowedTools.length === 1 &&
          step.allowedTools[0] === 'validate_findings' &&
          hasLockedBaselineStepInEnvelope(snapshot.envelope, 'step_validate_findings', 'tool', 'validate_findings');
        if (!isLockedBaselineValidate) {
          return {
            code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
            message: `Tool "validate_findings" is strictly restricted to locked deterministic_baseline "step_validate_findings" (got "${step.stepId}").`,
          };
        }
      } else if (!step.toolName || !PHASE_2CB_SUPPORTED_TOOLS.has(step.toolName)) {
        return {
          code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
          message: `Step "${step.stepId}" uses tool "${step.toolName ?? ''}", which is not enabled in read-only Executor core.`,
        };
      }
      if (!step.allowedTools.includes(step.toolName)) {
        return {
          code: 'POLICY_VIOLATION',
          message: `Step "${step.stepId}" toolName "${step.toolName}" is not listed in allowedTools.`,
        };
      }
    } else if (step.kind === 'llm_analysis') {
      const isLockedBaselineSemanticReview =
        step.stepId === 'step_semantic_review' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        step.allowedTools.length === 0 &&
        step.toolName === undefined &&
        hasLockedBaselineStepInEnvelope(snapshot.envelope, 'step_semantic_review', 'llm_analysis', undefined);
      if (!isLockedBaselineSemanticReview) {
        return {
          code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
          message: `Step "${step.stepId}" with kind "llm_analysis" rejected: only locked deterministic_baseline "step_semantic_review" with allowedTools=[] and toolName=undefined is permitted.`,
        };
      }
    } else if (step.kind === 'synthesize_report') {
      const isLockedBaselineReport =
        step.stepId === 'step_report' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        step.allowedTools.length === 0 &&
        step.toolName === undefined &&
        hasLockedBaselineStepInEnvelope(snapshot.envelope, 'step_report', 'synthesize_report', undefined);
      if (!isLockedBaselineReport) {
        return {
          code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
          message: `Only locked deterministic_baseline "step_report" is supported for synthesize_report (got "${step.stepId}").`,
        };
      }
    } else {
      return {
        code: 'UNSUPPORTED_STEP_IN_PHASE_2CB',
        message: `Step "${step.stepId}" has unsupported kind "${String(step.kind)}".`,
      };
    }

    if (!isSupportedPlanCondition(step.condition.type)) {
      return {
        code: 'INVALID_CONDITION',
        message: `Step "${step.stepId}" uses unsupported condition "${String((step.condition as { type?: unknown }).type)}" (rejected fail-closed).`,
      };
    }

    if (step.argsTemplate !== undefined) {
      const templateCheck = validateArgsTemplateSafety(step.argsTemplate, {
        maxTotalBytes: maxContextBytes,
        stepContext: {
          stepId: step.stepId,
          toolName: step.toolName,
          locked: step.locked,
          origin: step.origin,
        },
      });
      if (!templateCheck.ok) {
        return {
          code: templateCheck.code,
          message: `Step "${step.stepId}" ${templateCheck.message}`,
        };
      }
    }
  }

  return null;
}

function verifyProjectBoundOutcome(params: {
  outcome: ToolDispatchOutcome;
  store: WorkflowStore;
  allowedRoots?: string[];
  authorizedProjectId: string;
  authorizedProjectPath: string;
}): { ok: true; scanRecord?: ScanRecord } | { ok: false; code: string; message: string } {
  const rawOut = params.outcome.output;
  const outProjectId = getOwnDataProperty(rawOut, 'projectId');
  const outProjectPath = getOwnDataProperty(rawOut, 'projectPath');
  const outScanId = getOwnDataProperty(rawOut, 'scanId');

  if (typeof outProjectId === 'string' && outProjectId.trim()) {
    if (outProjectId.trim() !== params.authorizedProjectId) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        message: `Tool output projectId "${outProjectId}" does not match authorizedProjectId "${params.authorizedProjectId}".`,
      };
    }
  }

  if (typeof outProjectPath === 'string' && outProjectPath.trim()) {
    try {
      const outResolved = resolveEprj3Target(outProjectPath, { allowedRoots: params.allowedRoots });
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
    params.outcome.scanId ?? (typeof outScanId === 'string' ? outScanId.trim() : undefined);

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

function normalizeEquivText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeSortedStringSet(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  const set = new Set<string>();
  for (const item of arr) {
    if (typeof item === 'string') {
      const norm = item.trim().toUpperCase();
      if (norm) set.add(norm);
    }
  }
  return Array.from(set).sort();
}

function stringArraysExactEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isExactEquivalentFinding(
  candidate: Readonly<UnverifiedCandidateFinding>,
  other: {
    readonly designators?: unknown;
    readonly nets?: unknown;
    readonly title?: unknown;
    readonly evidence?: unknown;
    readonly ruleId?: unknown;
    readonly category?: unknown;
  },
): boolean {
  // 1. Complete designators set equality (non-empty; partial overlap NEVER deduplicates)
  const candDes = normalizeSortedStringSet(candidate.raw.designators);
  const otherDes = normalizeSortedStringSet(other.designators);
  if (candDes.length === 0 || !stringArraysExactEqual(candDes, otherDes)) return false;

  // 2. Complete nets set equality (partial overlap NEVER deduplicates)
  const candNets = normalizeSortedStringSet(candidate.raw.nets ?? []);
  const otherNets = normalizeSortedStringSet(other.nets ?? []);
  if (!stringArraysExactEqual(candNets, otherNets)) return false;

  // 3. Normalized title equality
  const candTitle = normalizeEquivText(candidate.raw.title);
  const otherTitle = normalizeEquivText(other.title);
  if (!candTitle || candTitle !== otherTitle) return false;

  // 4. Normalized evidence equality (different evidence NEVER deduplicates)
  const candEv = normalizeEquivText(candidate.raw.evidence);
  const otherEv = normalizeEquivText(other.evidence);
  if (!candEv || candEv !== otherEv) return false;

  // 5. ruleId / category non-conflict
  const candRule = normalizeEquivText(candidate.raw.ruleId);
  const otherRule = normalizeEquivText(other.ruleId);
  if (candRule && otherRule && candRule !== otherRule) return false;

  const candCat = normalizeEquivText(candidate.raw.category);
  const otherCat = normalizeEquivText(other.category);
  if (candCat && otherCat && candCat !== otherCat) return false;

  return true;
}

/**
 * Full-equivalence pre-report deduplication allowed STRICTLY when `validationCommitState === 'NOT_RUN'`
 * (Rev.2.3 §10.1). Never deduplicates by ruleId alone, never deduplicates on partial designator/net
 * overlap, never drops candidates with distinct evidence, and never splits composite candidates.
 */
export function deduplicateUnverifiedCandidatesExact(
  candidates: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>,
  deterministicFindings: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<Readonly<UnverifiedCandidateFinding>> {
  const kept: Readonly<UnverifiedCandidateFinding>[] = [];
  for (const cand of candidates) {
    const dupDeterministic = deterministicFindings.some((d) => isExactEquivalentFinding(cand, d));
    if (dupDeterministic) continue;
    const dupKept = kept.some((k) =>
      isExactEquivalentFinding(cand, {
        designators: k.raw.designators,
        nets: k.raw.nets,
        title: k.raw.title,
        evidence: k.raw.evidence,
        ruleId: k.raw.ruleId,
        category: k.raw.category,
      }),
    );
    if (dupKept) continue;
    kept.push(cand);
  }
  return Object.freeze(kept);
}

function buildDeterministicReport(
  snapshot: FrozenExecutionPlanSnapshot,
  ctx: PlanExecutionContext,
  completeness: PlanCompleteness,
  validationCommitState: ValidationCommitState,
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

  const overflowDiagnostics = ctx.budgetOverflowDiagnostics ?? [];
  const projectedOverflowGaps: CoverageGap[] = overflowDiagnostics.map((d) => ({
    code: 'CONTEXT_BUDGET_EXCEEDED',
    stepId: d.stepId,
    toolName: d.toolName,
    message: `Context budget exceeded while committing "${d.slot}" (${d.requestedBytes}B requested, ${d.remainingBudgetBytes}B remaining, occurrences=${d.overflowCount}).`,
    details: {
      slot: d.slot,
      requestedBytes: d.requestedBytes,
      remainingBudgetBytes: d.remainingBudgetBytes,
      overflowCount: d.overflowCount,
    },
  }));
  const frozenCoverageGaps = Object.freeze(
    [...ctx.coverageGaps, ...projectedOverflowGaps].map((g) => deepFreezeClone(g)),
  );
  const frozenOverflowDiagnostics = Object.freeze(overflowDiagnostics.map((d) => deepFreezeClone(d)));

  // Three strictly mutually-exclusive finding sets (Rev.2.3 §10.1):
  // - COMMITTED: validatedSemanticFindings = committed validatedFindings, unverifiedCandidateFindings = []
  // - NOT_COMMITTED: validatedSemanticFindings = [], unverifiedCandidateFindings = [], semanticValidationStats = undefined
  // - NOT_RUN: validatedSemanticFindings = [], semanticValidationStats = undefined,
  //            unverifiedCandidateFindings = full-equivalence deduplicated candidateFindings
  const deterministicFindings = ctx.deterministicFindings;
  const validatedSemanticFindings: ReadonlyArray<VerifiedAuditFinding> =
    validationCommitState === 'COMMITTED' ? (ctx.validatedFindings ?? Object.freeze([])) : Object.freeze([]);
  const semanticValidationStats: Readonly<ValidatedFindingsMetadata> | undefined =
    validationCommitState === 'COMMITTED' ? ctx.validatedFindingsMeta : undefined;
  const unverifiedCandidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>> =
    validationCommitState === 'NOT_RUN' && ctx.candidateFindings.length > 0
      ? deduplicateUnverifiedCandidatesExact(ctx.candidateFindings, deterministicFindings)
      : Object.freeze([]);

  const report: DeterministicReportSummary = Object.freeze({
    taskId: ctx.taskId,
    planId: ctx.planId,
    planDigest: ctx.planDigest,
    projectId: ctx.authorizedProjectId,
    ...(ctx.scanId ? { scanId: ctx.scanId } : {}),
    ...(ctx.sourceHash ? { sourceHash: ctx.sourceHash } : {}),
    completeness,
    deterministicFindingCount: deterministicFindings.length,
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
    ...(frozenOverflowDiagnostics.length > 0 ? { budgetOverflowDiagnostics: frozenOverflowDiagnostics } : {}),
    stepStatuses: Object.freeze(stepStatuses),
    completedSteps: Object.freeze(completedSteps),
    skippedSteps: Object.freeze(skippedSteps.map((s) => Object.freeze(s))),
    failedSteps: Object.freeze(failedSteps.map((s) => Object.freeze(s))),
    rejectedSteps: Object.freeze(rejectedSteps.map((s) => Object.freeze(s))),
    haltedSteps: Object.freeze(haltedSteps.map((s) => Object.freeze(s))),
    unexecutedReviews: Object.freeze(unexecutedReviews),
    failedOrSkippedSteps: Object.freeze(failedOrSkippedSteps),
    degradedReasons: Object.freeze([...ctx.degradedReasons]),
    deterministicFindings,
    validatedSemanticFindings,
    unverifiedCandidateFindings,
    ...(semanticValidationStats ? { semanticValidationStats } : {}),
    validationCommitState,
    findings: deterministicFindings,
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
  const rawPlanId =
    options.plan && typeof options.plan.planId === 'string' && options.plan.planId.trim()
      ? options.plan.planId.trim()
      : 'unknown_plan';

  // Ensure default WorkflowStore construction never creates directories inside the target project
  let store: WorkflowStore;
  if (options.store) {
    store = options.store;
  } else {
    let preResolvedProjectPath: string | undefined;
    if (
      options.envelope &&
      isTrustedPlanEnvelope(options.envelope) &&
      typeof options.envelope.trustedProjectPath === 'string' &&
      options.envelope.trustedProjectPath.trim()
    ) {
      try {
        const preTarget = resolveEprj3Target(options.envelope.trustedProjectPath, {
          allowedRoots: options.allowedRoots,
        });
        preResolvedProjectPath = resolveTrustedProjectPath(preTarget.rootDir, {
          allowedRoots: options.allowedRoots,
        }).realPath;
      } catch {
        // Invalid or non-existent project path will be rejected cleanly at step 5 (POLICY_VIOLATION)
      }
    }
    try {
      store = preResolvedProjectPath
        ? new WorkflowStore(undefined, {
            projectPath: preResolvedProjectPath,
            allowedRoots: options.allowedRoots,
          })
        : new WorkflowStore();
    } catch (err) {
      const safeMsg = truncateText(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS);
      return {
        taskId,
        planId: rawPlanId,
        ...(preResolvedProjectPath ? { authorizedProjectId: basename(preResolvedProjectPath) } : {}),
        state: 'REJECTED',
        completeness: 'SECURITY_HALTED',
        deterministicFindingCount: 0,
        durationMs: Date.now() - t0,
        summaryText: `Plan execution rejected before running any tool [STATE_DIR_ISOLATION_VIOLATION]: ${safeMsg}`,
        topologicalOrder: [],
        stepResults: {},
        degradedReasons: [],
        errorCode: 'STATE_DIR_ISOLATION_VIOLATION',
        errorMessage: safeMsg,
      };
    }
  }
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const budgetMs = options.budgetMs ?? DEFAULT_EXECUTOR_BUDGET_MS;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_EXECUTOR_STEP_TIMEOUT_MS;

  // 0. Reject any caller attempt to inject an externally constructed Context or custom measurer
  const rawOptionsRecord = options as unknown as Record<string, unknown>;
  if (
    rawOptionsRecord &&
    typeof rawOptionsRecord === 'object' &&
    ('context' in rawOptionsRecord || 'execCtx' in rawOptionsRecord || 'executionContext' in rawOptionsRecord)
  ) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: 'FORBIDDEN_CONTEXT_WRITE',
      errorMessage: 'External Context injection is strictly forbidden; Executor always constructs its own task-isolated Context.',
      t0,
    });
  }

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

  // 2b. Validate Context Engine UTF-8 byte budget BEFORE freezing snapshot or running any tool
  const budgetValidation = validateContextByteBudget(options.maxContextBytes);
  if (!budgetValidation.ok) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: budgetValidation.code,
      errorMessage: budgetValidation.message,
      t0,
    });
  }

  // 2c. Plan-wide cumulative argsTemplate structural & UTF-8 byte-budget preflight BEFORE freezing snapshot.
  //     Shares ONE cumulative byte budget across ALL steps (zero cloning, getter-safe, aborts immediately on overflow).
  const planArgsPreflight = validatePlanArgsTemplatesPreflight(options.plan.steps, {
    maxTotalBytes: budgetValidation.maxContextBytes,
  });
  if (!planArgsPreflight.ok) {
    return recordPreflightRejection({
      store,
      taskId,
      planId: rawPlanId,
      errorCode: planArgsPreflight.code,
      errorMessage: `Plan argsTemplate preflight rejected at step "${planArgsPreflight.stepId}": ${planArgsPreflight.message}`,
      t0,
    });
  }

  // 3. Deep-clone & freeze immutable execution snapshot + compute planDigest
  //    (caller's mutable `options.plan` and `options.envelope` are never read again below)
  const snapshot = buildFrozenPlanSnapshot(options.plan, options.envelope, validation.topologicalOrder);

  // 4. Phase 2C-B scope & safety preflight (FixPlan block, supported kinds/tools/conditions) BEFORE any tool runs
  const preflightError = runPhase2cbPreflight(snapshot, budgetValidation.maxContextBytes);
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

  // 5b. Enforce physical isolation of WorkflowStore stateDir (and OHMWATCH_TMP_DIR) from target project BEFORE running any tool
  try {
    store.assertIsolatedFromProject(authorizedProjectPath, options.allowedRoots);
  } catch (err) {
    const safeMsg = truncateText(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS);
    return {
      taskId,
      planId: snapshot.planId,
      planDigest: snapshot.planDigest,
      authorizedProjectId,
      state: 'REJECTED',
      completeness: 'SECURITY_HALTED',
      deterministicFindingCount: 0,
      durationMs: Date.now() - t0,
      summaryText: `Plan execution rejected before running any tool [STATE_DIR_ISOLATION_VIOLATION]: ${safeMsg}`,
      topologicalOrder: [],
      stepResults: {},
      degradedReasons: [],
      errorCode: 'STATE_DIR_ISOLATION_VIOLATION',
      errorMessage: safeMsg,
    };
  }

  const startedAt = new Date(t0).toISOString();
  const deadline = t0 + budgetMs;
  const maxContextBytes = budgetValidation.maxContextBytes;
  // Trusted boolean flags derived strictly from trusted caller inputs & frozen envelope (never model output)
  const providerAvailable = Boolean(options.provider && typeof options.provider.chat === 'function');
  const trustedExplicitFixPlanRequested = snapshot.envelope.trustedExplicitFixPlanRequested === true;

  // Task-isolated, runtime-immutable Context Engine instance constructed strictly by Executor
  const execCtx = createInternalExecutionContext({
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
    store,
    allowedRoots: options.allowedRoots,
  });

  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    const initRes = execCtx.initStepRecord({
      stepId: step.stepId,
      kind: step.kind,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      status: 'PENDING',
      retrySafety: step.retrySafety,
      attempt: 0,
      inputReference: null,
      outputReference: null,
    });
    if (!initRes.ok) {
      return recordPreflightRejection({
        store,
        taskId,
        planId: snapshot.planId,
        planDigest: snapshot.planDigest,
        errorCode: initRes.code,
        errorMessage: `Failed to initialize step "${step.stepId}" within context byte budget: ${initRes.message}`,
        t0,
      });
    }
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
    maxContextBytes,
  });

  const safeUpdateStep = (
    stepId: string,
    updater: (r: StepExecutionRecord) => void,
    fallbackUpdater?: (r: StepExecutionRecord) => void,
  ): Readonly<StepExecutionRecord> => {
    const res = execCtx.tryUpdateStepRecord(stepId, updater);
    if (res.ok) return res.record;
    if (fallbackUpdater) {
      const fb = execCtx.tryUpdateStepRecord(stepId, fallbackUpdater);
      if (fb.ok) return fb.record;
    }
    return execCtx.getStepRecord(stepId)!;
  };

  const transitionStep = (stepId: string, nextStatus: StepExecutionStatus, reason?: string): void => {
    const cur = execCtx.getStepRecord(stepId);
    if (!cur) {
      throw new Error(`State machine error: unknown stepId "${stepId}".`);
    }
    const prevStatus = cur.status;
    assertValidStepTransition(prevStatus, nextStatus, stepId);
    const trRes = execCtx.tryUpdateStepRecord(stepId, (r) => {
      r.status = nextStatus;
    });
    if (!trRes.ok) {
      // Compact optional text metadata on this record so irreversible status transition fits inside budget
      const compactRes = execCtx.tryUpdateStepRecord(stepId, (r) => {
        r.status = nextStatus;
        delete r.errorMessage;
        delete r.inputReference;
        delete r.outputReference;
      });
      if (!compactRes.ok) {
        // Second-tier compaction: drop optional provenance/timestamp fields on this step record
        // so irreversible status transitions (e.g. RUNNING -> DEGRADED, +1 byte) fit within strict budget.
        let minimalRes = execCtx.tryUpdateStepRecord(stepId, (r) => {
          r.status = nextStatus;
          delete r.errorMessage;
          delete r.inputReference;
          delete r.outputReference;
          delete r.source;
          delete r.startedAt;
        });
        if (!minimalRes.ok) {
          // Third-tier compaction: trim optional free-text errorMessage (already persisted in audit log)
          // from prior step records so irreversible state transitions remain deterministic across 1-byte durationMs variance.
          for (const prevStepId of snapshot.topologicalOrder) {
            if (prevStepId === stepId) continue;
            const prevRec = execCtx.getStepRecord(prevStepId);
            if (prevRec?.errorMessage) {
              execCtx.tryUpdateStepRecord(prevStepId, (r) => {
                delete r.errorMessage;
              });
            }
          }
          minimalRes = execCtx.tryUpdateStepRecord(stepId, (r) => {
            r.status = nextStatus;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
            delete r.source;
            delete r.startedAt;
          });
        }
        if (!minimalRes.ok) {
          throw new Error(`Context error [${minimalRes.code}]: ${minimalRes.message}`);
        }
      }
    }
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

  const emitStepAudit = (stepId: string): void => {
    const nowIso = new Date().toISOString();
    const rec = safeUpdateStep(stepId, (r) => {
      if (!r.startedAt) r.startedAt = nowIso;
      if (!r.completedAt) r.completedAt = nowIso;
      if (r.durationMs === undefined) r.durationMs = 0;
    });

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

  /**
   * Unified persistent audit helper for explicit emergency diagnostic write failures.
   * - Emits `EMERGENCY_DIAGNOSTIC_WRITE_FAILED` strictly when `emergencyDiagnosticRecorded === false`.
   * - Never emits when `true` or `undefined`.
   * - Bounds & delegates redaction to `WorkflowStore.appendAudit()`, isolating any audit error
   *   so it can never crash the Executor or alter security terminal state.
   */
  const auditEmergencyDiagnosticFailure = (params: {
    stepId: string;
    toolName: string;
    emergencyDiagnosticRecorded?: boolean;
    errorCode?: string;
    errorMessage?: string;
  }): void => {
    if (params.emergencyDiagnosticRecorded !== false) {
      return;
    }
    try {
      store.appendAudit({
        event: 'EMERGENCY_DIAGNOSTIC_WRITE_FAILED',
        taskId,
        planId: snapshot.planId,
        stepId: params.stepId,
        toolName: params.toolName,
        errorCode: params.errorCode ?? 'CONTEXT_BUDGET_EXCEEDED',
        errorMessage: truncateText(
          params.errorMessage ?? 'Emergency diagnostic reserve unavailable.',
          MAX_ERROR_MESSAGE_CHARS,
        ),
        authorizedProjectId,
      });
    } catch {
      // Audit failure must never crash Executor or weaken security terminal status
    }
  };

  let generatedReport: DeterministicReportSummary | undefined;
  let generatedSummaryText = '';
  const validationState: { commitState: ValidationCommitState } = { commitState: 'NOT_RUN' };

  const isBenignSkip = (r: Readonly<StepExecutionRecord>): boolean => {
    if (r.status !== 'SKIPPED') return false;
    const stepDef = snapshot.stepsById.get(r.stepId);
    if (stepDef?.origin === 'llm_optional') return true;
    // Rev.2.3 §12: Legal zero-candidate semantic review (step_semantic_review=OK -> step_validate_findings=SKIPPED:NO_CANDIDATE_FINDINGS)
    // is a normal completion path and must NOT degrade overall completeness.
    if (
      r.stepId === 'step_validate_findings' &&
      r.skipReason === 'NO_CANDIDATE_FINDINGS' &&
      execCtx.getStepRecord('step_semantic_review')?.status === 'OK'
    ) {
      return true;
    }
    return false;
  };

  // 6. Serial topological execution
  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    execCtx.setCurrentStepId(stepId);

    // 6a. Deterministic report step waits for ALL preceding enabled steps to reach terminal states
    if (step.kind === 'synthesize_report') {
      const priorStepIds = snapshot.topologicalOrder.filter((id) => id !== stepId);
      const priorRecords = priorStepIds.map((id) => execCtx.getStepRecord(id)!);

      // Fail-closed guard: step_report must NEVER synthesize while any prior enabled step is still non-terminal
      const nonTerminalPrior = priorRecords.find((r) => !isTerminalStepStatus(r.status));
      if (nonTerminalPrior) {
        const nowIso = new Date().toISOString();
        safeUpdateStep(
          stepId,
          (r) => {
            r.startedAt = nowIso;
            r.completedAt = nowIso;
            r.durationMs = 0;
            r.errorCode = 'UPSTREAM_NOT_TERMINAL';
            r.errorMessage = `step_report refused to synthesize while "${nonTerminalPrior.stepId}" is in non-terminal status "${nonTerminalPrior.status}".`;
          },
          (r) => {
            r.errorCode = 'UPSTREAM_NOT_TERMINAL';
          },
        );
        transitionStep(stepId, 'HALTED', `UPSTREAM_NOT_TERMINAL:${nonTerminalPrior.stepId}`);
        const built = buildDeterministicReport(
          snapshot,
          execCtx.getSnapshot(),
          'PARTIAL_DEGRADED',
          validationState.commitState,
        );
        generatedReport = built.report;
        generatedSummaryText = built.summaryText;
        emitStepAudit(stepId);
        continue;
      }

      const anyRejected = priorRecords.some((r) => r.status === 'REJECTED');
      const anyCancelled = Boolean(options.signal?.aborted) || priorRecords.some((r) => r.status === 'CANCELLED');
      const scanRec = execCtx.getStepRecord('step_scan');
      const scanSucceeded = scanRec?.status === 'OK';
      const anyRequiredOrFailureIncomplete = priorRecords.some((r) => {
        if (r.status === 'OK') return false;
        if (isBenignSkip(r)) return false;
        return true;
      });

      // Precedence invariant: SECURITY_HALTED / REJECTED ALWAYS takes precedence over CANCELLED.
      // Only treat execution as plain CANCELLED when NO step was REJECTED by security policy.
      if (!anyRejected && anyCancelled) {
        const nowIso = new Date().toISOString();
        safeUpdateStep(
          stepId,
          (r) => {
            r.startedAt = nowIso;
            r.completedAt = nowIso;
            r.durationMs = 0;
            r.errorCode = 'CANCELLED';
            r.errorMessage = 'Execution cancelled before report synthesis.';
          },
          (r) => {
            r.errorCode = 'CANCELLED';
          },
        );
        transitionStep(stepId, 'CANCELLED', 'CANCELLED');
        const built = buildDeterministicReport(snapshot, execCtx.getSnapshot(), 'CANCELLED', validationState.commitState);
        generatedReport = built.report;
        generatedSummaryText = built.summaryText;
        safeUpdateStep(stepId, (r) => {
          r.outputReference = {
            completeness: 'CANCELLED',
            deterministicFindingCount: built.report.deterministicFindingCount,
            incompleteStepCount: built.report.failedOrSkippedSteps.length,
            coverageGapCount: built.report.coverageGaps.length,
          };
        });
        emitStepAudit(stepId);
        continue;
      }

      if (anyRejected && anyCancelled) {
        execCtx.appendDegradedReason(`${stepId}: CANCELLED_AFTER_SECURITY_REJECTION`);
      }

      const snapBeforeReport = execCtx.getSnapshot();
      const stepT0 = Date.now();
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = new Date(stepT0).toISOString();
          r.attempt = 1;
          r.source = 'report_synthesizer';
          r.inputReference = {
            scanId: snapBeforeReport.scanId ?? null,
            stepCount: priorRecords.length,
            coverageGapCount: snapBeforeReport.coverageGaps.length,
          };
        },
        (r) => {
          r.attempt = 1;
          r.source = 'report_synthesizer';
        },
      );
      transitionStep(stepId, 'RUNNING', 'START_SYNTHESIZE_REPORT');

      const snapOverflowDiags = snapBeforeReport.budgetOverflowDiagnostics ?? [];
      const hasCoverageGaps = snapBeforeReport.coverageGaps.length > 0 || snapOverflowDiags.length > 0;
      const completeness: PlanCompleteness = anyRejected
        ? 'SECURITY_HALTED'
        : !scanSucceeded || anyRequiredOrFailureIncomplete || hasCoverageGaps || validationState.commitState === 'NOT_COMMITTED'
          ? 'PARTIAL_DEGRADED'
          : 'COMPLETE';

      // P2-01: Transition step_report to its final irreversible status BEFORE building report.stepStatuses
      // so report.stepStatuses[stepId] === result.stepResults[stepId].status for every step (never RUNNING).
      if (completeness === 'COMPLETE') {
        transitionStep(stepId, 'OK', 'REPORT_COMPLETE');
      } else if (completeness === 'SECURITY_HALTED' || !scanSucceeded) {
        const errCode = anyRejected ? 'SECURITY_HALTED' : scanRec?.errorCode ?? 'SCAN_FAILED';
        transitionStep(stepId, 'HALTED', errCode);
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = errCode;
            r.errorMessage = anyRejected
              ? anyCancelled
                ? 'Execution halted due to security/policy rejection (cancellation was also observed during execution).'
                : 'Execution halted due to security/policy rejection.'
              : 'Deterministic baseline scan did not succeed; full audit could not be completed.';
          },
          (r) => {
            r.errorCode = errCode;
          },
        );
      } else {
        const allGapCodes = [
          ...snapBeforeReport.coverageGaps.map((g) => g.code),
          ...snapOverflowDiags.map((d) => d.code),
        ];
        transitionStep(stepId, 'DEGRADED', 'PARTIAL_DEGRADED');
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = 'PARTIAL_DEGRADED';
            r.errorMessage =
              anyRequiredOrFailureIncomplete && hasCoverageGaps
                ? `Report synthesized with partial results; some steps failed/skipped and evidence coverage has gaps (${allGapCodes.join(', ')}).`
                : hasCoverageGaps
                  ? `Report synthesized with partial coverage (${allGapCodes.join(', ')}); tool execution succeeded but evidence coverage is incomplete.`
                  : 'Report synthesized with partial results; some downstream steps did not succeed.';
          },
          (r) => {
            r.errorCode = 'PARTIAL_DEGRADED';
          },
        );
      }

      const built = buildDeterministicReport(snapshot, execCtx.getSnapshot(), completeness, validationState.commitState);
      generatedReport = built.report;
      generatedSummaryText = built.summaryText;
      safeUpdateStep(
        stepId,
        (r) => {
          r.outputReference = {
            completeness,
            deterministicFindingCount: built.report.deterministicFindingCount,
            incompleteStepCount: built.report.failedOrSkippedSteps.length,
            coverageGapCount: built.report.coverageGaps.length,
          };
          r.completedAt = new Date().toISOString();
          r.durationMs = Date.now() - stepT0;
        },
        (r) => {
          r.completedAt = new Date().toISOString();
          r.durationMs = Date.now() - stepT0;
        },
      );
      emitStepAudit(stepId);
      continue;
    }

    // 6b. Cancellation and global deadline checks before starting a tool step
    if (options.signal?.aborted) {
      const nowIso = new Date().toISOString();
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          r.errorCode = 'CANCELLED';
          r.errorMessage = 'Execution cancelled via AbortSignal before step start.';
        },
        (r) => {
          r.errorCode = 'CANCELLED';
        },
      );
      transitionStep(stepId, 'CANCELLED', 'ABORT_SIGNAL');
      emitStepAudit(stepId);
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const nowIso = new Date().toISOString();
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          r.errorCode = 'DEADLINE_EXCEEDED';
          r.errorMessage = 'Global execution deadline exceeded before step start.';
        },
        (r) => {
          r.errorCode = 'DEADLINE_EXCEEDED';
        },
      );
      execCtx.appendDegradedReason(`${stepId}: DEADLINE_EXCEEDED`);
      transitionStep(stepId, 'HALTED', 'DEADLINE_EXCEEDED');
      emitStepAudit(stepId);
      continue;
    }

    // 6c. Upstream DAG dependency status gate (with strict security precedence & explicit step_status_in ERROR tolerance)
    const stepSnap = execCtx.getSnapshot();
    const depGate = evaluateDagDependencies(step, snapshot.stepsById, stepSnap);
    for (const reason of depGate.propagatedDegradedReasons) {
      execCtx.appendDegradedReason(reason);
    }
    if (!depGate.canProceed && depGate.blockStatus) {
      const nowIso = new Date().toISOString();
      const reason = depGate.blockReason ?? 'DEPENDENCY_BLOCKED';
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          if (depGate.blockStatus === 'SKIPPED') {
            r.skipReason = reason;
          } else {
            r.errorCode = reason.split(':')[0];
            r.errorMessage = `Dependency gate stopped "${stepId}" (${reason}).`;
          }
        },
        (r) => {
          if (depGate.blockStatus === 'SKIPPED') {
            r.skipReason = reason;
          } else {
            r.errorCode = reason.split(':')[0];
          }
        },
      );
      if (step.origin !== 'llm_optional' || depGate.blockStatus !== 'SKIPPED') {
        execCtx.appendDegradedReason(`${stepId}: ${reason}`);
      }
      transitionStep(stepId, depGate.blockStatus, reason);
      emitStepAudit(stepId);
      continue;
    }

    // 6d. Declarative PlanCondition evaluation (all 7 conditions supported in Phase 2C-C1)
    const condEval = evaluatePlanCondition(step, snapshot.stepsById, stepSnap);
    if (!condEval.matched) {
      const nowIso = new Date().toISOString();
      if (condEval.rejected) {
        const errCode = condEval.errorCode ?? 'INVALID_CONDITION';
        safeUpdateStep(
          stepId,
          (r) => {
            r.startedAt = nowIso;
            r.completedAt = nowIso;
            r.durationMs = 0;
            r.errorCode = errCode;
            r.errorMessage = condEval.message ?? `Condition rejected fail-closed for "${stepId}".`;
          },
          (r) => {
            r.errorCode = errCode;
          },
        );
        execCtx.appendDegradedReason(`${stepId}: ${errCode}`);
        transitionStep(stepId, 'REJECTED', errCode);
      } else {
        const skipReason = condEval.skipReason ?? 'CONDITION_NOT_MET';
        safeUpdateStep(
          stepId,
          (r) => {
            r.startedAt = nowIso;
            r.completedAt = nowIso;
            r.durationMs = 0;
            r.skipReason = skipReason;
          },
          (r) => {
            r.skipReason = skipReason;
          },
        );
        const isBenignZeroCandidateSkip =
          stepId === 'step_validate_findings' &&
          skipReason === 'NO_CANDIDATE_FINDINGS' &&
          execCtx.getStepRecord('step_semantic_review')?.status === 'OK';
        if (step.origin !== 'llm_optional' && !isBenignZeroCandidateSkip) {
          execCtx.appendDegradedReason(`${stepId}: ${skipReason}`);
        }
        transitionStep(stepId, 'SKIPPED', skipReason);
      }
      emitStepAudit(stepId);
      continue;
    }

    // 6d-llm. Controlled Read-Only LLM Semantic Review (`step_semantic_review` ONLY, Rev.2.3 §7/§9/§10)
    if (step.kind === 'llm_analysis') {
      const isValidLockedSemanticStep =
        step.stepId === 'step_semantic_review' &&
        step.locked === true &&
        step.origin === 'deterministic_baseline' &&
        step.allowedTools.length === 0 &&
        step.toolName === undefined;
      if (!isValidLockedSemanticStep) {
        const nowIso = new Date().toISOString();
        safeUpdateStep(stepId, (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          r.errorCode = 'POLICY_VIOLATION';
          r.errorMessage = `Untrusted llm_analysis step "${stepId}" denied at runtime.`;
        });
        execCtx.appendDegradedReason(`${stepId}: POLICY_VIOLATION`);
        transitionStep(stepId, 'REJECTED', 'POLICY_VIOLATION');
        emitStepAudit(stepId);
        continue;
      }

      const activeProvider = options.provider;
      if (!activeProvider || typeof activeProvider.chat !== 'function') {
        const nowIso = new Date().toISOString();
        safeUpdateStep(stepId, (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          r.skipReason = 'PROVIDER_UNAVAILABLE';
        });
        execCtx.appendDegradedReason(`${stepId}: PROVIDER_UNAVAILABLE`);
        transitionStep(stepId, 'SKIPPED', 'PROVIDER_UNAVAILABLE');
        emitStepAudit(stepId);
        continue;
      }

      const stepT0 = Date.now();
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = new Date(stepT0).toISOString();
          r.attempt = 1;
          r.source = 'llm_semantic_review';
        },
        (r) => {
          r.attempt = 1;
          r.source = 'llm_semantic_review';
        },
      );
      transitionStep(stepId, 'RUNNING', 'START_SEMANTIC_REVIEW');

      const failSemanticDegraded = (code: string, message: string): void => {
        const doneIso = new Date().toISOString();
        safeUpdateStep(
          stepId,
          (r) => {
            r.completedAt = doneIso;
            r.durationMs = Date.now() - stepT0;
            r.errorCode = code;
            r.errorMessage = truncateText(message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.completedAt = doneIso;
            r.durationMs = Date.now() - stepT0;
            r.errorCode = code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        execCtx.appendDegradedReason(`${stepId}: ${code}`);
        transitionStep(stepId, 'DEGRADED', code);
        emitStepAudit(stepId);
      };

      // 1) Read immutable Context snapshot & project whitelisted prompt (<= 64 KiB)
      const ctxSnapRes = execCtx.tryGetSnapshot();
      if (!ctxSnapRes.ok) {
        failSemanticDegraded(ctxSnapRes.code, ctxSnapRes.message);
        continue;
      }

      const projection = buildSemanticReviewProjection({
        snapshot: ctxSnapRes.snapshot,
        analysisGoal: snapshot.task,
      });
      if (!projection.ok) {
        failSemanticDegraded(projection.code, projection.message);
        continue;
      }

      // 2) Reserve prompt UTF-8 bytes inside unified Context normal pool BEFORE calling Provider
      const reserveRes = execCtx.reservePromptBudget(projection.utf8Bytes);
      if (!reserveRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'step_semantic_review',
          emergencyDiagnosticRecorded: reserveRes.emergencyDiagnosticRecorded,
          errorCode: reserveRes.code,
          errorMessage: reserveRes.emergencyDiagnosticError ?? reserveRes.message,
        });
        execCtx.reservePromptBudget(0);
        failSemanticDegraded(reserveRes.code, reserveRes.message);
        continue;
      }

      safeUpdateStep(stepId, (r) => {
        r.inputReference = {
          promptVersion: projection.promptVersion,
          promptHash: projection.promptHash,
          promptUtf8Bytes: projection.utf8Bytes,
          messageCount: projection.messages.length,
        };
      });

      // 3) Invoke Provider.chat() strictly with [system, user], NO tools, bounded timeout & late-settlement guard.
      //    Prompt reservation is GUARANTEED to be released (`reservePromptBudget(0)`) in `finally`.
      //    Timer and AbortSignal listeners are cleaned up idempotently on ALL exit paths via `raceStepOperation()`.
      let llmRace: StepRaceOutcome<TypedLlmResponse>;
      try {
        const effectiveTimeoutMs = Math.min(stepTimeoutMs, Math.max(1, deadline - Date.now()));
        llmRace = await raceStepOperation<TypedLlmResponse>({
          timeoutMs: effectiveTimeoutMs,
          externalSignal: options.signal,
          start: (llmSignal) =>
            activeProvider.chat({
              messages: [
                { role: projection.messages[0].role, content: projection.messages[0].content },
                { role: projection.messages[1].role, content: projection.messages[1].content },
              ],
              signal: llmSignal,
              timeoutMs: effectiveTimeoutMs,
              temperature: 0.1,
              maxTokens: 2048,
            }),
          onLateResolve: (response, terminalReason) => {
            store.appendAudit({
              event: terminalReason === 'aborted' ? 'LLM_SETTLED_AFTER_ABORT' : 'LLM_SETTLED_AFTER_TIMEOUT',
              taskId,
              planId: snapshot.planId,
              stepId,
              authorizedProjectId,
              terminationReason: terminalReason,
              terminalStatus:
                execCtx.getStepRecord(stepId)?.status ?? (terminalReason === 'aborted' ? 'CANCELLED' : 'DEGRADED'),
              lateOk: true,
              lateFinishReason: response?.finishReason ?? 'unknown',
            });
          },
          onLateReject: (err, terminalReason) => {
            store.appendAudit({
              event: terminalReason === 'aborted' ? 'LLM_SETTLED_AFTER_ABORT' : 'LLM_SETTLED_AFTER_TIMEOUT',
              taskId,
              planId: snapshot.planId,
              stepId,
              authorizedProjectId,
              terminationReason: terminalReason,
              terminalStatus:
                execCtx.getStepRecord(stepId)?.status ?? (terminalReason === 'aborted' ? 'CANCELLED' : 'DEGRADED'),
              lateOk: false,
              lateErrorMessage: truncateText(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS),
            });
          },
        });
      } finally {
        execCtx.reservePromptBudget(0);
      }

      const llmCompletedIso = new Date().toISOString();
      const llmDurationMs = Date.now() - stepT0;
      safeUpdateStep(stepId, (r) => {
        r.completedAt = llmCompletedIso;
        r.durationMs = llmDurationMs;
      });

      // External AbortSignal cancellation takes absolute priority over LLM_TIMEOUT / DEGRADED / NETWORK_ERROR (Rev.2.3 §12)
      if (llmRace.kind === 'aborted' || options.signal?.aborted) {
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = 'CANCELLED';
            r.errorMessage = 'Semantic review cancelled via external AbortSignal.';
          },
          (r) => {
            r.errorCode = 'CANCELLED';
          },
        );
        transitionStep(stepId, 'CANCELLED', 'ABORT_SIGNAL');
        emitStepAudit(stepId);
        continue;
      }

      if (llmRace.kind === 'timeout') {
        failSemanticDegraded('LLM_TIMEOUT', `Semantic review exceeded timeout (${stepTimeoutMs}ms).`);
        continue;
      }

      if (llmRace.kind === 'threw') {
        const err = llmRace.error;
        const errCode =
          err instanceof ProviderError
            ? err.code === 'TIMEOUT'
              ? 'LLM_TIMEOUT'
              : `PROVIDER_${err.code}`
            : 'PROVIDER_ERROR';
        const errMsg = err instanceof Error ? err.message : String(err);
        failSemanticDegraded(errCode, errMsg);
        continue;
      }

      // 4) Strict Model Response Security Gates (Rev.2.3 §7):
      //    toolCalls.length === 0, finishReason === 'stop', utf8Bytes <= MAX_RAW_RESPONSE_BYTES
      const llmResp = llmRace.value;
      if (!llmResp || typeof llmResp !== 'object') {
        failSemanticDegraded('INVALID_RESPONSE', 'Provider returned empty or non-object response.');
        continue;
      }
      if (!Array.isArray(llmResp.toolCalls) || llmResp.toolCalls.length > 0) {
        failSemanticDegraded(
          'LLM_TOOL_CALLS_FORBIDDEN',
          `Model attempted tool calling during read-only semantic review (toolCalls=${Array.isArray(llmResp.toolCalls) ? llmResp.toolCalls.length : 'invalid'}).`,
        );
        continue;
      }
      if (llmResp.finishReason !== 'stop') {
        failSemanticDegraded(
          'LLM_INVALID_FINISH_REASON',
          `Model finishReason "${String(llmResp.finishReason)}" is not "stop" (fail-closed).`,
        );
        continue;
      }
      if (typeof llmResp.text !== 'string' || Buffer.byteLength(llmResp.text, 'utf8') > MAX_RAW_RESPONSE_BYTES) {
        failSemanticDegraded(
          'RESPONSE_TOO_LARGE',
          `Model response text exceeds MAX_RAW_RESPONSE_BYTES (${MAX_RAW_RESPONSE_BYTES}).`,
        );
        continue;
      }

      // 5) Strict JSON schema & anti-forgery & prompt-injection parser (Rev.2.3 §7.2)
      const parsedResp = parseSemanticReviewResponse(llmResp.text);
      if (!parsedResp.ok) {
        if (parsedResp.code === 'PROMPT_INJECTION_DETECTED') {
          store.appendAudit({
            event: 'LLM_PROMPT_INJECTION_BLOCKED',
            taskId,
            planId: snapshot.planId,
            stepId,
            authorizedProjectId,
            blockedCount: parsedResp.blockedCount ?? 0,
            blockedCandidates: parsedResp.blockedCandidates ?? [],
          });
        }
        failSemanticDegraded(parsedResp.code, parsedResp.message);
        continue;
      }

      if (parsedResp.blockedPromptInjectionCount > 0) {
        store.appendAudit({
          event: 'LLM_PROMPT_INJECTION_BLOCKED',
          taskId,
          planId: snapshot.planId,
          stepId,
          authorizedProjectId,
          blockedCount: parsedResp.blockedPromptInjectionCount,
          blockedCandidates: parsedResp.blockedPromptInjections,
        });
      }

      // 6) Construct strict Provenance (NO endpointHost!) and wrap every candidate as UNVERIFIED
      const cleanUsage: { inputTokens?: number; outputTokens?: number } = {};
      if (
        typeof llmResp.usage?.inputTokens === 'number' &&
        Number.isInteger(llmResp.usage.inputTokens) &&
        llmResp.usage.inputTokens >= 0
      ) {
        cleanUsage.inputTokens = llmResp.usage.inputTokens;
      }
      if (
        typeof llmResp.usage?.outputTokens === 'number' &&
        Number.isInteger(llmResp.usage.outputTokens) &&
        llmResp.usage.outputTokens >= 0
      ) {
        cleanUsage.outputTokens = llmResp.usage.outputTokens;
      }
      const configuredModel =
        typeof llmResp.modelIdentity?.configuredModel === 'string' && llmResp.modelIdentity.configuredModel.trim()
          ? llmResp.modelIdentity.configuredModel.trim()
          : activeProvider.id;
      const responseModel =
        typeof llmResp.modelIdentity?.responseModel === 'string' && llmResp.modelIdentity.responseModel.trim()
          ? llmResp.modelIdentity.responseModel.trim()
          : configuredModel;
      const provenance: SemanticCandidateProvenance = {
        configuredModel,
        responseModel,
        promptVersion: projection.promptVersion,
        promptHash: projection.promptHash,
        durationMs:
          typeof llmResp.durationMs === 'number' && Number.isFinite(llmResp.durationMs) && llmResp.durationMs >= 0
            ? llmResp.durationMs
            : llmDurationMs,
        ...(Object.keys(cleanUsage).length > 0 ? { usage: cleanUsage } : {}),
      };

      const wrappedCandidates: UnverifiedCandidateFinding[] = parsedResp.findings.map((raw) => ({
        raw,
        trustLabel: 'UNVERIFIED',
        sourceStepId: 'step_semantic_review',
        provenance,
      }));

      // 7) Commit UNVERIFIED candidates atomically into Context Engine
      const candCommitRes = execCtx.commitCandidateFindings({
        stepId: 'step_semantic_review',
        projectId: authorizedProjectId,
        projectPath: authorizedProjectPath,
        allowedRoots: options.allowedRoots,
        candidates: wrappedCandidates,
      });
      if (!candCommitRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'step_semantic_review',
          emergencyDiagnosticRecorded: candCommitRes.emergencyDiagnosticRecorded,
          errorCode: candCommitRes.code,
          errorMessage: candCommitRes.emergencyDiagnosticError ?? candCommitRes.message,
        });
        if (candCommitRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
          failSemanticDegraded(candCommitRes.code, candCommitRes.message);
        } else {
          safeUpdateStep(
            stepId,
            (r) => {
              r.errorCode = candCommitRes.code;
              r.errorMessage = truncateText(candCommitRes.message, MAX_ERROR_MESSAGE_CHARS);
            },
            (r) => {
              r.errorCode = candCommitRes.code;
            },
          );
          execCtx.appendDegradedReason(`${stepId}: ${candCommitRes.code}`);
          transitionStep(stepId, 'REJECTED', candCommitRes.code);
          emitStepAudit(stepId);
        }
        continue;
      }

      safeUpdateStep(stepId, (r) => {
        r.outputReference = {
          finishReason: 'stop',
          candidateCount: wrappedCandidates.length,
          blockedPromptInjectionCount: parsedResp.blockedPromptInjectionCount,
          configuredModel,
          responseModel,
          promptVersion: projection.promptVersion,
          promptHash: projection.promptHash,
        };
      });
      transitionStep(stepId, 'OK', 'SEMANTIC_REVIEW_OK');
      emitStepAudit(stepId);
      continue;
    }

    // 6e. Resolve tool arguments recursively via Context Engine BEFORE Registry.dispatch()
    const toolName = step.toolName!;
    const resolvedArgsRes = execCtx.resolveStepArgs({
      step,
      stepsById: snapshot.stepsById,
      store,
      allowedRoots: options.allowedRoots,
    });
    if (!resolvedArgsRes.ok) {
      auditEmergencyDiagnosticFailure({
        stepId,
        toolName,
        emergencyDiagnosticRecorded: resolvedArgsRes.emergencyDiagnosticRecorded,
        errorCode: resolvedArgsRes.code,
        errorMessage: resolvedArgsRes.emergencyDiagnosticError ?? resolvedArgsRes.message,
      });
      const nowIso = new Date().toISOString();
      safeUpdateStep(
        stepId,
        (r) => {
          r.startedAt = nowIso;
          r.completedAt = nowIso;
          r.durationMs = 0;
          r.errorCode = resolvedArgsRes.code;
          r.errorMessage = truncateText(resolvedArgsRes.message, MAX_ERROR_MESSAGE_CHARS);
        },
        (r) => {
          r.errorCode = resolvedArgsRes.code;
          delete r.errorMessage;
          delete r.inputReference;
          delete r.outputReference;
        },
      );
      if (resolvedArgsRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
        transitionStep(stepId, 'HALTED', resolvedArgsRes.code);
      } else {
        execCtx.appendDegradedReason(`${stepId}: ${resolvedArgsRes.code}`);
        transitionStep(stepId, 'REJECTED', resolvedArgsRes.code);
      }
      emitStepAudit(stepId);
      continue;
    }
    const resolvedArgs = resolvedArgsRes.args;

    // 6f. Execute tool strictly through UnifiedToolRegistry with bounded timeout & late-settlement guard
    const stepT0 = Date.now();
    const stepSource: StepExecutionRecord['source'] =
      toolName === 'query_datasheet'
        ? 'controlled_datasheet'
        : toolName === 'validate_findings'
          ? 'evidence_validator'
          : 'deterministic_tool';
    safeUpdateStep(
      stepId,
      (r) => {
        r.startedAt = new Date(stepT0).toISOString();
        r.attempt = 1;
        r.inputReference = summarizeInputArgs(toolName, resolvedArgs);
        r.source = stepSource;
      },
      (r) => {
        r.attempt = 1;
        r.source = stepSource;
      },
    );
    transitionStep(stepId, 'RUNNING', `DISPATCH_${toolName.toUpperCase()}`);

    const effectiveTimeoutMs = Math.min(stepTimeoutMs, Math.max(1, deadline - Date.now()));
    const semantics = registry.getToolExecutionSemantics(toolName, 'agent');
    const raceResult = await raceStepOperation<ToolDispatchOutcome>({
      timeoutMs: effectiveTimeoutMs,
      externalSignal: options.signal,
      start: (stepSignal) =>
        registry.dispatch('agent', toolName, resolvedArgs, {
          store,
          allowedRoots: options.allowedRoots,
          authorizedProjectId,
          authorizedProjectPath,
          // Phase 2C-B invariant: Executor NEVER mints or passes a FixPlan capability token
          trustedPlanFixCapability: undefined,
          signal: stepSignal,
          snapshotProvider: options.snapshotProvider,
        }),
      onLateResolve: (outcome, terminalReason) => {
        // Late-settling promise after timeout/abort: audit ONLY, never mutate terminal step state or context!
        store.appendAudit({
          event: terminalReason === 'aborted' ? 'TOOL_SETTLED_AFTER_ABORT' : 'TOOL_SETTLED_AFTER_TIMEOUT',
          taskId,
          planId: snapshot.planId,
          stepId,
          toolName,
          authorizedProjectId,
          terminationReason: terminalReason,
          terminalStatus:
            execCtx.getStepRecord(stepId)?.status ?? (terminalReason === 'aborted' ? 'CANCELLED' : 'ERROR'),
          lateOk: outcome.ok,
          lateRejected: outcome.rejected,
          ...(outcome.scanId ? { lateScanId: outcome.scanId } : {}),
          ...(outcome.error?.code ? { lateErrorCode: outcome.error.code } : {}),
        });
      },
      onLateReject: (err, terminalReason) => {
        store.appendAudit({
          event: terminalReason === 'aborted' ? 'TOOL_SETTLED_AFTER_ABORT' : 'TOOL_SETTLED_AFTER_TIMEOUT',
          taskId,
          planId: snapshot.planId,
          stepId,
          toolName,
          authorizedProjectId,
          terminationReason: terminalReason,
          terminalStatus:
            execCtx.getStepRecord(stepId)?.status ?? (terminalReason === 'aborted' ? 'CANCELLED' : 'ERROR'),
          lateOk: false,
          lateErrorMessage: truncateText(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS),
        });
      },
    });

    const completedIso = new Date().toISOString();
    const stepDurationMs = Date.now() - stepT0;
    safeUpdateStep(stepId, (r) => {
      r.completedAt = completedIso;
      r.durationMs = stepDurationMs;
    });

    if (raceResult.kind === 'timeout') {
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = 'TOOL_TIMEOUT';
          r.errorMessage = `Tool "${toolName}" exceeded timeout (${effectiveTimeoutMs}ms).`;
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
        (r) => {
          r.errorCode = 'TOOL_TIMEOUT';
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
      );
      execCtx.appendDegradedReason(`${stepId}: TOOL_TIMEOUT`);
      transitionStep(stepId, 'ERROR', 'TOOL_TIMEOUT');
      emitStepAudit(stepId);
      continue;
    }

    if (raceResult.kind === 'aborted') {
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = 'CANCELLED';
          r.errorMessage = `Tool "${toolName}" cancelled via AbortSignal.`;
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
        (r) => {
          r.errorCode = 'CANCELLED';
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
      );
      execCtx.appendDegradedReason(`${stepId}: CANCELLED`);
      transitionStep(stepId, 'CANCELLED', 'ABORT_SIGNAL');
      emitStepAudit(stepId);
      continue;
    }

    if (raceResult.kind === 'threw') {
      const msg = raceResult.error instanceof Error ? raceResult.error.message : String(raceResult.error);
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = 'EXECUTION_ERROR';
          r.errorMessage = truncateText(msg, MAX_ERROR_MESSAGE_CHARS);
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
        (r) => {
          r.errorCode = 'EXECUTION_ERROR';
          r.sideEffectUncertain = semantics.businessSideEffect !== 'none';
        },
      );
      execCtx.appendDegradedReason(`${stepId}: EXECUTION_ERROR`);
      transitionStep(stepId, 'ERROR', 'EXECUTION_ERROR');
      emitStepAudit(stepId);
      continue;
    }

    const outcome = raceResult.value;
    safeUpdateStep(stepId, (r) => {
      r.outputReference = summarizeToolOutput(toolName, outcome);
    });

    if (!outcome.ok) {
      const errCode = outcome.error?.code ?? (outcome.rejected ? 'POLICY_VIOLATION' : 'EXECUTION_ERROR');
      const errMsg = truncateText(
        outcome.error?.message ?? `Tool "${toolName}" failed.`,
        MAX_ERROR_MESSAGE_CHARS,
      );
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = errCode;
          r.errorMessage = errMsg;
        },
        (r) => {
          r.errorCode = errCode;
        },
      );
      execCtx.appendDegradedReason(`${stepId}: ${errCode}`);
      if (outcome.rejected) {
        transitionStep(stepId, 'REJECTED', errCode);
      } else {
        transitionStep(stepId, 'ERROR', errCode);
      }
      emitStepAudit(stepId);
      continue;
    }

    const handleValidationNotCommitted = (errCode: string, errMessage: string, nextStatus: 'DEGRADED' | 'REJECTED'): void => {
      validationState.commitState = 'NOT_COMMITTED';
      store.appendAudit({
        event: 'VALIDATION_RESULT_NOT_COMMITTED',
        taskId,
        planId: snapshot.planId,
        stepId,
        scanId: execCtx.getSnapshot().scanId ?? null,
        errorCode: errCode,
        errorMessage: truncateText(errMessage, MAX_ERROR_MESSAGE_CHARS),
        authorizedProjectId,
      });
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = errCode;
          r.errorMessage = truncateText(errMessage, MAX_ERROR_MESSAGE_CHARS);
        },
        (r) => {
          r.errorCode = errCode;
          delete r.errorMessage;
          delete r.inputReference;
          delete r.outputReference;
        },
      );
      execCtx.appendDegradedReason(`${stepId}: VALIDATION_RESULT_NOT_COMMITTED`);
      transitionStep(stepId, nextStatus, 'VALIDATION_RESULT_NOT_COMMITTED');
      emitStepAudit(stepId);
    };

    // 6g. Cross-project identity verification before writing ANY tool result to Context Engine
    const projectCheck = verifyProjectBoundOutcome({
      outcome,
      store,
      allowedRoots: options.allowedRoots,
      authorizedProjectId,
      authorizedProjectPath,
    });
    if (!projectCheck.ok) {
      if (toolName === 'validate_findings') {
        handleValidationNotCommitted(projectCheck.code, projectCheck.message, 'REJECTED');
        continue;
      }
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = projectCheck.code;
          r.errorMessage = truncateText(projectCheck.message, MAX_ERROR_MESSAGE_CHARS);
        },
        (r) => {
          r.errorCode = projectCheck.code;
        },
      );
      execCtx.appendDegradedReason(`${stepId}: ${projectCheck.code}`);
      transitionStep(stepId, 'REJECTED', projectCheck.code);
      emitStepAudit(stepId);
      continue;
    }

/**
 * Getter-safe normalization strictly for `validate_findings` tool output:
 * `src/evidence/validator.ts` sets `anchor.document = verifiedDoc ?? undefined` on L3 anchors.
 * Because Context Engine strictly forbids `undefined` values in JSON slots, omit ONLY an own
 * data property `document: undefined` inside `findings[i].anchors[j]` without ever invoking
 * getters/accessors or masking any other `undefined` / non-JSON value.
 */
function normalizeValidatorAnchorOptionalDocument(rawOutput: unknown): unknown {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return rawOutput;
  const proto = Object.getPrototypeOf(rawOutput);
  if (proto !== Object.prototype && proto !== null) return rawOutput;
  const findingsDesc = Object.getOwnPropertyDescriptor(rawOutput, 'findings');
  if (!findingsDesc || findingsDesc.get || findingsDesc.set || !Array.isArray(findingsDesc.value)) {
    return rawOutput;
  }
  let changed = false;
  const normalizedFindings = findingsDesc.value.map((finding: unknown) => {
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return finding;
    const fProto = Object.getPrototypeOf(finding);
    if (fProto !== Object.prototype && fProto !== null) return finding;
    const anchorsDesc = Object.getOwnPropertyDescriptor(finding, 'anchors');
    if (!anchorsDesc || anchorsDesc.get || anchorsDesc.set || !Array.isArray(anchorsDesc.value)) {
      return finding;
    }
    let anchorChanged = false;
    const normalizedAnchors = anchorsDesc.value.map((anchor: unknown) => {
      if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return anchor;
      const aProto = Object.getPrototypeOf(anchor);
      if (aProto !== Object.prototype && aProto !== null) return anchor;
      const docDesc = Object.getOwnPropertyDescriptor(anchor, 'document');
      if (!docDesc || docDesc.get || docDesc.set || docDesc.value !== undefined) {
        return anchor;
      }
      anchorChanged = true;
      const copy: Record<string, unknown> = {};
      for (const k of Object.keys(anchor)) {
        if (k === 'document') continue;
        const d = Object.getOwnPropertyDescriptor(anchor, k);
        if (d) Object.defineProperty(copy, k, d);
      }
      return copy;
    });
    if (!anchorChanged) return finding;
    changed = true;
    const fCopy: Record<string, unknown> = {};
    for (const k of Object.keys(finding)) {
      if (k === 'anchors') {
        fCopy.anchors = normalizedAnchors;
      } else {
        const d = Object.getOwnPropertyDescriptor(finding, k);
        if (d) Object.defineProperty(fCopy, k, d);
      }
    }
    return fCopy;
  });
  if (!changed) return rawOutput;
  const outCopy: Record<string, unknown> = {};
  for (const k of Object.keys(rawOutput)) {
    if (k === 'findings') {
      outCopy.findings = normalizedFindings;
    } else {
      const d = Object.getOwnPropertyDescriptor(rawOutput, k);
      if (d) Object.defineProperty(outCopy, k, d);
    }
  }
  return outCopy;
}

    // 6h. Sanitize & measure raw tool output BEFORE reading any nested properties (getter-safe, cycle-safe, budget-bounded)
    //     Raw `outcome.output` is NEVER stored on StepExecutionRecord (`r.output`).
    const rawOutputCandidate =
      outcome.output === undefined
        ? {}
        : toolName === 'validate_findings'
          ? normalizeValidatorAnchorOptionalDocument(outcome.output)
          : outcome.output;
    const sanitizedRawOutput = sanitizeAndMeasureJsonValue<Record<string, unknown>>(rawOutputCandidate, {
      freeze: false,
      maxTotalBytes: execCtx.maxContextBytes,
    });
    if (!sanitizedRawOutput.ok) {
      if (sanitizedRawOutput.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const gapToolName: CoverageGap['toolName'] =
          toolName === 'scan' || toolName === 'inspect_project' || toolName === 'query_datasheet' || toolName === 'validate_findings'
            ? toolName
            : 'context_engine';
        const diagRes = execCtx.recordEmergencyBudgetOverflow({
          stepId,
          toolName: gapToolName,
          slot: toolName === 'validate_findings' ? 'validatedFindings' : toolName,
          requestedBytes: sanitizedRawOutput.requestedBytes ?? execCtx.maxContextBytes + 1,
          remainingBudgetBytes: execCtx.remainingNormalBudgetBytes,
        });
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName,
          emergencyDiagnosticRecorded: diagRes.recorded,
          errorCode: diagRes.code ?? 'CONTEXT_BUDGET_EXCEEDED',
          errorMessage: diagRes.message,
        });
        if (toolName === 'validate_findings') {
          handleValidationNotCommitted(sanitizedRawOutput.code, sanitizedRawOutput.message, 'DEGRADED');
          continue;
        }
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = sanitizedRawOutput.code;
            r.errorMessage = truncateText(sanitizedRawOutput.message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.errorCode = sanitizedRawOutput.code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        execCtx.appendDegradedReason(`${stepId}: CONTEXT_BUDGET_EXCEEDED:${toolName}`);
        transitionStep(stepId, toolName === 'scan' ? 'ERROR' : 'DEGRADED', 'CONTEXT_BUDGET_EXCEEDED');
      } else {
        if (toolName === 'validate_findings') {
          handleValidationNotCommitted(sanitizedRawOutput.code, sanitizedRawOutput.message, 'REJECTED');
          continue;
        }
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = sanitizedRawOutput.code;
            r.errorMessage = truncateText(sanitizedRawOutput.message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.errorCode = sanitizedRawOutput.code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        execCtx.appendDegradedReason(`${stepId}: ${sanitizedRawOutput.code}`);
        transitionStep(stepId, 'REJECTED', sanitizedRawOutput.code);
      }
      emitStepAudit(stepId);
      continue;
    }

    if (
      !sanitizedRawOutput.value ||
      typeof sanitizedRawOutput.value !== 'object' ||
      Array.isArray(sanitizedRawOutput.value)
    ) {
      if (toolName === 'validate_findings') {
        handleValidationNotCommitted('INVALID_CONTEXT_DATA', 'Tool "validate_findings" returned a non-object output payload.', 'REJECTED');
        continue;
      }
      safeUpdateStep(
        stepId,
        (r) => {
          r.errorCode = 'INVALID_CONTEXT_DATA';
          r.errorMessage = `Tool "${toolName}" returned a non-object output payload.`;
        },
        (r) => {
          r.errorCode = 'INVALID_CONTEXT_DATA';
        },
      );
      execCtx.appendDegradedReason(`${stepId}: INVALID_CONTEXT_DATA`);
      transitionStep(stepId, 'REJECTED', 'INVALID_CONTEXT_DATA');
      emitStepAudit(stepId);
      continue;
    }

    const outObj = sanitizedRawOutput.value;

    if (toolName === 'scan') {
      const verifiedScanId = outcome.scanId ?? (typeof outObj.scanId === 'string' ? outObj.scanId : undefined);
      if (!verifiedScanId) {
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = 'INVALID_TOOL_OUTPUT';
            r.errorMessage = 'Tool "scan" succeeded without returning a verified scanId.';
          },
          (r) => {
            r.errorCode = 'INVALID_TOOL_OUTPUT';
          },
        );
        transitionStep(stepId, 'ERROR', 'INVALID_TOOL_OUTPUT');
        emitStepAudit(stepId);
        continue;
      }

      // Authoritative sourceHash comes EXCLUSIVELY from WorkflowStore ScanRecord (never fallback to tool output).
      // If untrusted tool output supplied a `sourceHash` field, reject fail-closed on any mismatch or missing authority.
      const authoritativeSourceHash =
        typeof projectCheck.scanRecord?.sourceHash === 'string' && projectCheck.scanRecord.sourceHash.trim()
          ? projectCheck.scanRecord.sourceHash.trim()
          : undefined;
      if (outObj.sourceHash !== undefined) {
        const toolHash = typeof outObj.sourceHash === 'string' ? outObj.sourceHash.trim() : '';
        if (!toolHash || !authoritativeSourceHash || toolHash !== authoritativeSourceHash) {
          safeUpdateStep(
            stepId,
            (r) => {
              r.errorCode = 'CROSS_PROJECT_DENIED';
              r.errorMessage =
                'Tool "scan" output sourceHash does not match authoritative WorkflowStore ScanRecord.sourceHash (fail-closed).';
            },
            (r) => {
              r.errorCode = 'CROSS_PROJECT_DENIED';
            },
          );
          execCtx.appendDegradedReason(`${stepId}: CROSS_PROJECT_DENIED`);
          transitionStep(stepId, 'REJECTED', 'CROSS_PROJECT_DENIED');
          emitStepAudit(stepId);
          continue;
        }
      }

      const findings = Array.isArray(outObj.findings) ? outObj.findings : [];

      const commitRes = execCtx.commitScanResult({
        stepId,
        projectId: authorizedProjectId,
        projectPath: authorizedProjectPath,
        store,
        allowedRoots: options.allowedRoots,
        scanId: verifiedScanId,
        sourceHash: authoritativeSourceHash,
        deterministicFindings: findings,
        verifiedScanRecord: projectCheck.scanRecord,
      });
      if (!commitRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'scan',
          emergencyDiagnosticRecorded: commitRes.emergencyDiagnosticRecorded,
          errorCode: commitRes.code,
          errorMessage: commitRes.emergencyDiagnosticError ?? commitRes.message,
        });
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = commitRes.code;
            r.errorMessage = truncateText(commitRes.message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.errorCode = commitRes.code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        if (commitRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
          transitionStep(stepId, 'ERROR', commitRes.code);
        } else {
          execCtx.appendDegradedReason(`${stepId}: ${commitRes.code}`);
          transitionStep(stepId, 'REJECTED', commitRes.code);
        }
        emitStepAudit(stepId);
        continue;
      }
    } else if (toolName === 'inspect_project') {
      // Phase 4.2.1 + 4.2.2: Automatic bounded pin pagination with strict pin-number-keyed deduplication,
      // conflict detection, offset/monotonicity/totalPinCount/missing-pin integrity validation, and Context budget enforcement.
      const MAX_PIN_PAGINATION_PAGES_PER_COMPONENT = 16;
      const initialComponents = Array.isArray(outObj.components)
        ? (outObj.components as Array<Record<string, unknown>>)
        : [];
      const inspectScanId =
        typeof outObj.scanId === 'string' && outObj.scanId.trim()
          ? outObj.scanId.trim()
          : outcome.scanId?.trim() ?? '';

      const allPinConflicts: InspectPinConflict[] = [];
      const allPaginationAnomalies: Array<{
        componentUniqueId: string;
        componentDesignator: string;
        errorCode: string;
        pagesFetched: number;
        totalPinCount?: number;
        uniquePinCount: number;
        duplicateExactCount: number;
        conflictCount: number;
        unparseablePinCount: number;
        missingPinNumbers?: readonly string[];
      }> = [];

      if (initialComponents.length > 0) {
        let paginationMutated = false;
        const mergedComponents: Array<Record<string, unknown>> = [];

        for (const comp of initialComponents) {
          const hasMore = comp.hasMorePins === true;
          const totalPinCount =
            typeof comp.totalPinCount === 'number' && Number.isInteger(comp.totalPinCount) && comp.totalPinCount >= 0
              ? comp.totalPinCount
              : typeof comp.pinCount === 'number' && Number.isInteger(comp.pinCount) && comp.pinCount >= 0
                ? comp.pinCount
                : undefined;
          const firstPinOffset =
            typeof comp.pinOffset === 'number' && Number.isInteger(comp.pinOffset) ? comp.pinOffset : 0;
          const firstNextOffset =
            typeof comp.nextPinOffset === 'number' && Number.isInteger(comp.nextPinOffset)
              ? comp.nextPinOffset
              : undefined;
          const compUid = typeof comp.uniqueId === 'string' ? comp.uniqueId.trim() : '';
          const compDes = typeof comp.designator === 'string' ? comp.designator.trim() : '';

          const rawPage1Pins = Array.isArray(comp.pins) ? (comp.pins as unknown[]) : [];
          const shouldValidatePins =
            hasMore || rawPage1Pins.length > 0 || (totalPinCount !== undefined && totalPinCount > 0);

          if (!shouldValidatePins) {
            mergedComponents.push(comp);
            continue;
          }

          const mergedPins: string[] = [];
          const seenByPinNumber = new Map<string, ParsedInspectPin>();
          const compConflicts: InspectPinConflict[] = [];
          const unparseablePins: string[] = [];
          let duplicateExactCount = 0;

          const ingestPagePins = (rawPins: unknown[]): void => {
            for (const entry of rawPins) {
              if (typeof entry !== 'string') {
                unparseablePins.push(String(entry));
                continue;
              }
              const parsed = parseInspectPinString(entry);
              if (!parsed) {
                unparseablePins.push(entry);
                continue;
              }
              const existing = seenByPinNumber.get(parsed.normalizedPinNumber);
              if (!existing) {
                seenByPinNumber.set(parsed.normalizedPinNumber, parsed);
                mergedPins.push(parsed.raw);
                continue;
              }
              if (existing.pinName === parsed.pinName && existing.net === parsed.net) {
                // Identical pin number + name + net: safe deduplication
                duplicateExactCount++;
                continue;
              }
              // Same pin number with differing pinName or net -> CONFLICT (never merge, never claim complete)
              const conflictType: InspectPinConflict['conflictType'] =
                existing.pinName !== parsed.pinName && existing.net !== parsed.net
                  ? 'NAME_AND_NET_MISMATCH'
                  : existing.pinName !== parsed.pinName
                    ? 'NAME_MISMATCH'
                    : 'NET_MISMATCH';
              compConflicts.push({
                componentUniqueId: compUid || compDes || 'unknown',
                componentDesignator: compDes || compUid || 'unknown',
                pinNumber: parsed.normalizedPinNumber,
                conflictType,
                existing: { pinName: existing.pinName, net: existing.net, raw: existing.raw },
                incoming: { pinName: parsed.pinName, net: parsed.net, raw: parsed.raw },
              });
            }
          };

          ingestPagePins(rawPage1Pins);

          // Single-page component (no pagination needed): enforce the EXACT same integrity standard as multi-page!
          if (!hasMore) {
            const uniquePinCount = seenByPinNumber.size;
            const returnedPinCountMismatch =
              typeof comp.returnedPinCount === 'number' &&
              (!Number.isInteger(comp.returnedPinCount) || comp.returnedPinCount !== rawPage1Pins.length);
            const totalPinCountMismatch =
              totalPinCount !== undefined && uniquePinCount !== totalPinCount;
            const hasSinglePageDuplicates = duplicateExactCount > 0;
            const hasNonZeroOffset = firstPinOffset !== 0;

            // Compute diagnostic missing numeric pins when uniquePinCount < totalPinCount
            let missingPinNumbers: string[] | undefined;
            if (totalPinCount !== undefined && totalPinCount > 0 && uniquePinCount < totalPinCount && seenByPinNumber.size > 0) {
              const parsedNums = Array.from(seenByPinNumber.keys());
              const allPurePosInts = parsedNums.every((k) => /^[1-9]\d*$/.test(k));
              if (allPurePosInts) {
                const missing: string[] = [];
                for (let n = 1; n <= totalPinCount; n++) {
                  if (!seenByPinNumber.has(String(n))) missing.push(String(n));
                }
                if (missing.length > 0) missingPinNumbers = missing.slice(0, 32);
              }
            }
            const hasMissingPins = totalPinCountMismatch;

            const singlePageIntegrityFailed =
              compConflicts.length > 0 ||
              unparseablePins.length > 0 ||
              returnedPinCountMismatch ||
              hasSinglePageDuplicates ||
              hasMissingPins ||
              hasNonZeroOffset;

            if (singlePageIntegrityFailed) {
              if (compConflicts.length > 0) {
                allPinConflicts.push(...compConflicts);
              }
              const errCode =
                compConflicts.length > 0
                  ? 'INSPECT_PIN_CONFLICT'
                  : unparseablePins.length > 0
                    ? 'UNPARSEABLE_PIN_NUMBER'
                    : returnedPinCountMismatch
                      ? 'SINGLE_PAGE_RETURNED_PIN_COUNT_MISMATCH'
                      : hasMissingPins && hasSinglePageDuplicates
                        ? 'SINGLE_PAGE_DUPLICATE_MASKING_MISSING_PIN'
                        : hasSinglePageDuplicates
                          ? 'SINGLE_PAGE_DUPLICATE_PIN'
                          : hasNonZeroOffset
                            ? 'SINGLE_PAGE_NONZERO_OFFSET'
                            : 'SINGLE_PAGE_TOTAL_PIN_COUNT_MISMATCH';

              allPaginationAnomalies.push({
                componentUniqueId: compUid || compDes || 'unknown',
                componentDesignator: compDes || compUid || 'unknown',
                errorCode: errCode,
                pagesFetched: 1,
                totalPinCount,
                uniquePinCount,
                duplicateExactCount,
                conflictCount: compConflicts.length,
                unparseablePinCount: unparseablePins.length,
                ...(missingPinNumbers ? { missingPinNumbers } : {}),
              });
              paginationMutated = true;
              mergedComponents.push({
                ...comp,
                pins: mergedPins,
                returnedPinCount: mergedPins.length,
                uniquePinCount,
                pinsTruncated: true,
                ...(compConflicts.length > 0 ? { pinConflictCount: compConflicts.length } : {}),
                ...(unparseablePins.length > 0 ? { unparseablePinCount: unparseablePins.length } : {}),
                ...(hasSinglePageDuplicates ? { duplicatePinCount: duplicateExactCount } : {}),
              });
            } else {
              mergedComponents.push(comp);
            }
            continue;
          }

          // Multi-page component pagination with strict integrity verification
          let paginationError: string | null = null;
          let paginationAborted = false;
          let pagesFetched = 1;
          let nextOffset: number | null = firstNextOffset ?? null;
          const seenOffsets = new Set<number>([firstPinOffset]);

          if (!inspectScanId || !compUid || totalPinCount === undefined || totalPinCount <= 0) {
            paginationError = 'INVALID_PAGINATION_METADATA';
          } else if (firstPinOffset !== 0) {
            paginationError = 'INVALID_INITIAL_PIN_OFFSET';
          } else if (nextOffset === null || nextOffset <= 0 || nextOffset >= totalPinCount) {
            paginationError = 'NON_MONOTONIC_OR_INVALID_INITIAL_NEXT_OFFSET';
          } else {
            seenOffsets.add(nextOffset);
          }

          while (
            paginationError === null &&
            nextOffset !== null &&
            pagesFetched < MAX_PIN_PAGINATION_PAGES_PER_COMPONENT
          ) {
            if (options.signal?.aborted || Date.now() >= deadline) {
              paginationAborted = true;
              paginationError = 'PAGINATION_ABORTED_OR_DEADLINE';
              break;
            }
            const requestedOffset = nextOffset;
            const pageOutcome = await registry.dispatch(
              'agent',
              'inspect_project',
              {
                scanId: inspectScanId,
                componentUniqueId: compUid,
                ...(compDes ? { componentDesignator: compDes } : {}),
                pinOffset: requestedOffset,
                pinLimit: MAX_INSPECT_PINS_PER_COMPONENT,
              },
              {
                store,
                allowedRoots: options.allowedRoots,
                authorizedProjectId,
                authorizedProjectPath,
                snapshotProvider: options.snapshotProvider,
              },
            );
            if (!pageOutcome.ok || pageOutcome.rejected || !pageOutcome.output) {
              paginationError = pageOutcome.error?.code || 'PAGE_DISPATCH_FAILED';
              break;
            }
            const sanitizedPage = sanitizeAndMeasureJsonValue<Record<string, unknown>>(pageOutcome.output, {
              freeze: false,
              maxTotalBytes: execCtx.maxContextBytes,
            });
            if (!sanitizedPage.ok || !sanitizedPage.value || typeof sanitizedPage.value !== 'object') {
              paginationError = sanitizedPage.ok ? 'INVALID_PAGE_PAYLOAD' : sanitizedPage.code;
              break;
            }
            const pageComps = Array.isArray(sanitizedPage.value.components)
              ? (sanitizedPage.value.components as Array<Record<string, unknown>>)
              : [];
            if (pageComps.length !== 1) {
              paginationError = 'INVALID_PAGE_COMPONENT_COUNT';
              break;
            }
            const pc = pageComps[0];
            // Strict cross-component isolation check
            if (pc.uniqueId !== compUid || (compDes && pc.designator !== compDes)) {
              paginationError = 'CROSS_COMPONENT_MISMATCH';
              break;
            }
            // Strict totalPinCount consistency check across pages
            if (
              typeof pc.totalPinCount === 'number' &&
              (!Number.isInteger(pc.totalPinCount) || pc.totalPinCount !== totalPinCount)
            ) {
              paginationError = 'TOTAL_PIN_COUNT_MISMATCH';
              break;
            }
            // Strict pinOffset echo check (reject non-monotonic or wrong page offset)
            if (
              typeof pc.pinOffset !== 'number' ||
              !Number.isInteger(pc.pinOffset) ||
              pc.pinOffset !== requestedOffset
            ) {
              paginationError = 'PAGE_OFFSET_MISMATCH';
              break;
            }
            if (!Array.isArray(pc.pins) || pc.pins.length === 0) {
              paginationError = 'EMPTY_OR_MALFORMED_PAGE_PINS';
              break;
            }
            const rawPcPins = pc.pins as unknown[];
            if (typeof pc.returnedPinCount === 'number' && pc.returnedPinCount !== rawPcPins.length) {
              paginationError = 'RETURNED_PIN_COUNT_MISMATCH';
              break;
            }

            ingestPagePins(rawPcPins);
            pagesFetched++;

            const pcHasMore = pc.hasMorePins === true;
            const pcNextOffset =
              typeof pc.nextPinOffset === 'number' && Number.isInteger(pc.nextPinOffset)
                ? pc.nextPinOffset
                : null;
            if (!pcHasMore) {
              if (pc.nextPinOffset !== null && pc.nextPinOffset !== undefined) {
                paginationError = 'INCONSISTENT_NEXT_OFFSET_AT_END';
              }
              nextOffset = null;
              break;
            }
            if (pcNextOffset === null) {
              paginationError = 'MISSING_NEXT_PIN_OFFSET';
              break;
            }
            if (pcNextOffset <= requestedOffset) {
              paginationError = 'NON_MONOTONIC_NEXT_PIN_OFFSET';
              break;
            }
            if (seenOffsets.has(pcNextOffset)) {
              paginationError = 'DUPLICATE_NEXT_PIN_OFFSET';
              break;
            }
            if (totalPinCount !== undefined && pcNextOffset >= totalPinCount) {
              paginationError = 'NEXT_PIN_OFFSET_OUT_OF_BOUNDS';
              break;
            }
            seenOffsets.add(pcNextOffset);
            nextOffset = pcNextOffset;
          }

          if (paginationError === null && nextOffset !== null && pagesFetched >= MAX_PIN_PAGINATION_PAGES_PER_COMPONENT) {
            paginationError = 'MAX_PAGINATION_PAGES_EXCEEDED';
          }

          const uniquePinCount = seenByPinNumber.size;

          // Compute diagnostic missing numeric pins when uniquePinCount < totalPinCount
          let missingPinNumbers: string[] | undefined;
          if (totalPinCount !== undefined && totalPinCount > 0 && uniquePinCount < totalPinCount && seenByPinNumber.size > 0) {
            const parsedNums = Array.from(seenByPinNumber.keys());
            const allPurePosInts = parsedNums.every((k) => /^[1-9]\d*$/.test(k));
            if (allPurePosInts) {
              const missing: string[] = [];
              for (let n = 1; n <= totalPinCount; n++) {
                if (!seenByPinNumber.has(String(n))) {
                  missing.push(String(n));
                }
              }
              if (missing.length > 0) {
                missingPinNumbers = missing.slice(0, 32);
              }
            }
          }

          const hasMissingPins =
            totalPinCount === undefined || uniquePinCount !== totalPinCount;

          const paginationComplete =
            !paginationAborted &&
            paginationError === null &&
            compConflicts.length === 0 &&
            unparseablePins.length === 0 &&
            nextOffset === null &&
            !hasMissingPins &&
            mergedPins.length === totalPinCount;

          if (compConflicts.length > 0) {
            allPinConflicts.push(...compConflicts);
          }
          if (!paginationComplete) {
            const errCode =
              compConflicts.length > 0
                ? 'INSPECT_PIN_CONFLICT'
                : paginationError ??
                  (unparseablePins.length > 0 ? 'UNPARSEABLE_PIN_NUMBER' : 'MISSING_PINS_IN_PAGINATION');
            allPaginationAnomalies.push({
              componentUniqueId: compUid || compDes || 'unknown',
              componentDesignator: compDes || compUid || 'unknown',
              errorCode: errCode,
              pagesFetched,
              totalPinCount,
              uniquePinCount,
              duplicateExactCount,
              conflictCount: compConflicts.length,
              unparseablePinCount: unparseablePins.length,
              ...(missingPinNumbers ? { missingPinNumbers } : {}),
            });
          }

          paginationMutated = true;
          mergedComponents.push({
            ...comp,
            pins: mergedPins,
            returnedPinCount: mergedPins.length,
            ...(totalPinCount !== undefined ? { totalPinCount } : {}),
            uniquePinCount,
            pinOffset: 0,
            hasMorePins: !paginationComplete,
            nextPinOffset: paginationComplete ? null : nextOffset,
            pinsTruncated: !paginationComplete,
            pagesFetched,
            ...(compConflicts.length > 0 ? { pinConflictCount: compConflicts.length } : {}),
            ...(unparseablePins.length > 0 ? { unparseablePinCount: unparseablePins.length } : {}),
          });
        }

        if (paginationMutated) {
          outObj.components = mergedComponents;
          const remainingPinsTruncatedCount = mergedComponents.filter(
            (c) =>
              c.pinsTruncated === true ||
              (typeof c.pinCount === 'number' && Array.isArray(c.pins) && c.pinCount > c.pins.length),
          ).length;
          if (outObj.truncationDetails && typeof outObj.truncationDetails === 'object' && !Array.isArray(outObj.truncationDetails)) {
            const td = { ...(outObj.truncationDetails as Record<string, unknown>) };
            td.componentPinsTruncatedCount = remainingPinsTruncatedCount;
            if (allPinConflicts.length > 0) {
              td.pinConflictCount = allPinConflicts.length;
            }
            if (allPaginationAnomalies.length > 0) {
              td.paginationAnomalyCount = allPaginationAnomalies.length;
            }
            outObj.truncationDetails = td;
            outObj.truncated = Boolean(
              td.componentsTruncated === true ||
                td.netsTruncated === true ||
                remainingPinsTruncatedCount > 0 ||
                allPinConflicts.length > 0 ||
                allPaginationAnomalies.length > 0 ||
                (typeof td.netConnectionsTruncatedCount === 'number' && td.netConnectionsTruncatedCount > 0) ||
                td.coverageTruncated === true,
            );
          } else if (allPinConflicts.length > 0 || allPaginationAnomalies.length > 0 || remainingPinsTruncatedCount > 0) {
            outObj.truncated = true;
          }
        }
      }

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

      const inspectCoverage: InspectCoverageMetadata = {
        truncated,
        ...(totalComponentCount !== undefined ? { totalComponentCount } : {}),
        ...(returnedComponentCount !== undefined ? { returnedComponentCount } : {}),
        ...(totalNetCount !== undefined ? { totalNetCount } : {}),
        ...(returnedNetCount !== undefined ? { returnedNetCount } : {}),
        ...(truncationDetails ? { truncationDetails } : {}),
      };

      const commitRes = execCtx.commitInspectResult({
        stepId,
        projectId: authorizedProjectId,
        projectPath: authorizedProjectPath,
        allowedRoots: options.allowedRoots,
        rawOutput: outObj,
        inspectCoverage,
      });
      if (!commitRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'inspect_project',
          emergencyDiagnosticRecorded: commitRes.emergencyDiagnosticRecorded,
          errorCode: commitRes.code,
          errorMessage: commitRes.emergencyDiagnosticError ?? commitRes.message,
        });
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = commitRes.code;
            r.errorMessage = truncateText(commitRes.message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.errorCode = commitRes.code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        if (commitRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
          transitionStep(stepId, 'DEGRADED', commitRes.code);
        } else {
          execCtx.appendDegradedReason(`${stepId}: ${commitRes.code}`);
          transitionStep(stepId, 'REJECTED', commitRes.code);
        }
        emitStepAudit(stepId);
        continue;
      }

      if (allPinConflicts.length > 0) {
        store.appendAudit({
          event: 'INSPECT_PIN_CONFLICT',
          taskId,
          planId: snapshot.planId,
          stepId,
          scanId: inspectScanId || null,
          authorizedProjectId,
          conflictCount: allPinConflicts.length,
          conflicts: allPinConflicts.slice(0, 8),
        });
        execCtx.appendCoverageGap({
          code: 'INSPECT_PIN_CONFLICT',
          stepId,
          toolName: 'inspect_project',
          message: `Pin pagination detected ${allPinConflicts.length} conflicting pin definition(s) on identical pin numbers (e.g., ${allPinConflicts[0].componentDesignator}#${allPinConflicts[0].pinNumber}: ${allPinConflicts[0].conflictType}).`,
          details: {
            conflictCount: allPinConflicts.length,
            conflicts: allPinConflicts.slice(0, 8),
          },
        });
        execCtx.appendDegradedReason(`${stepId}: INSPECT_PIN_CONFLICT`);
      }

      if (allPaginationAnomalies.length > 0) {
        store.appendAudit({
          event: 'INSPECT_PAGINATION_INTEGRITY_ERROR',
          taskId,
          planId: snapshot.planId,
          stepId,
          scanId: inspectScanId || null,
          authorizedProjectId,
          anomalyCount: allPaginationAnomalies.length,
          anomalies: allPaginationAnomalies.slice(0, 8),
        });
      }

      if (truncated || allPinConflicts.length > 0 || allPaginationAnomalies.length > 0) {
        const gap: CoverageGap = {
          code: 'INSPECT_TRUNCATED',
          stepId,
          toolName: 'inspect_project',
          message: `inspect_project output was truncated or failed pagination integrity (returned ${inspectCoverage.returnedComponentCount ?? '?'}/${inspectCoverage.totalComponentCount ?? '?'} components, ${inspectCoverage.returnedNetCount ?? '?'}/${inspectCoverage.totalNetCount ?? '?'} nets${allPinConflicts.length > 0 ? `, pinConflicts=${allPinConflicts.length}` : ''}${allPaginationAnomalies.length > 0 ? `, paginationAnomalies=${allPaginationAnomalies.length}` : ''}).`,
          details: {
            ...(truncationDetails ?? {}),
            componentsTruncated,
            netsTruncated,
            componentPinsTruncated,
            netConnectionsTruncated,
            coverageTruncated,
            ...(allPinConflicts.length > 0 ? { pinConflictCount: allPinConflicts.length } : {}),
            ...(allPaginationAnomalies.length > 0 ? { paginationAnomalies: allPaginationAnomalies.slice(0, 8) } : {}),
          },
        };
        execCtx.appendCoverageGap(gap);
        execCtx.appendDegradedReason(`${stepId}: INSPECT_TRUNCATED`);
      }

      if (allPinConflicts.length > 0) {
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = 'INSPECT_PIN_CONFLICT';
            r.errorMessage = truncateText(
              `Pin pagination detected ${allPinConflicts.length} conflicting pin definition(s) on identical pin numbers.`,
              MAX_ERROR_MESSAGE_CHARS,
            );
          },
          (r) => {
            r.errorCode = 'INSPECT_PIN_CONFLICT';
          },
        );
        transitionStep(stepId, 'DEGRADED', 'INSPECT_PIN_CONFLICT');
        emitStepAudit(stepId);
        continue;
      }
    } else if (toolName === 'query_datasheet') {
      const rawFacts = Array.isArray(outObj.facts) ? (outObj.facts as Array<Record<string, unknown>>) : [];
      const rawWarnings = Array.isArray(outObj.warnings) ? (outObj.warnings as string[]) : [];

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

      // Tiered Datasheet Coverage Policy & Trust Boundary metadata (Phase 4.2.1 + 4.2.2; fail-closed fallback for legacy/mock outputs)
      const policyVersion = typeof outObj.policyVersion === 'string' ? outObj.policyVersion : undefined;
      const trustModelVersion = typeof outObj.trustModelVersion === 'string' ? outObj.trustModelVersion : undefined;
      const approvedProjectProfileCount =
        typeof outObj.approvedProjectProfileCount === 'number' ? outObj.approvedProjectProfileCount : undefined;
      const unverifiedProjectProfileCount =
        typeof outObj.unverifiedProjectProfileCount === 'number' ? outObj.unverifiedProjectProfileCount : undefined;
      const invalidProjectProfileCount =
        typeof outObj.invalidProjectProfileCount === 'number' ? outObj.invalidProjectProfileCount : undefined;
      const unverifiedBlockingComponentCount =
        typeof outObj.unverifiedBlockingComponentCount === 'number'
          ? outObj.unverifiedBlockingComponentCount
          : undefined;
      const requiredComponentCount =
        typeof outObj.requiredComponentCount === 'number' ? outObj.requiredComponentCount : undefined;
      const requiredMatchedCount =
        typeof outObj.requiredMatchedCount === 'number' ? outObj.requiredMatchedCount : undefined;
      const requiredUnmatchedCount =
        typeof outObj.requiredUnmatchedCount === 'number' ? outObj.requiredUnmatchedCount : undefined;
      const optionalComponentCount =
        typeof outObj.optionalComponentCount === 'number' ? outObj.optionalComponentCount : undefined;
      const optionalMatchedCount =
        typeof outObj.optionalMatchedCount === 'number' ? outObj.optionalMatchedCount : undefined;
      const optionalUnmatchedCount =
        typeof outObj.optionalUnmatchedCount === 'number' ? outObj.optionalUnmatchedCount : undefined;
      const notApplicableComponentCount =
        typeof outObj.notApplicableComponentCount === 'number' ? outObj.notApplicableComponentCount : undefined;
      const unknownComponentCount =
        typeof outObj.unknownComponentCount === 'number' ? outObj.unknownComponentCount : undefined;
      const rawBlockingUnmatchedCount =
        typeof outObj.blockingUnmatchedCount === 'number' ? outObj.blockingUnmatchedCount : undefined;
      const nonBlockingUnmatchedCount =
        typeof outObj.nonBlockingUnmatchedCount === 'number' ? outObj.nonBlockingUnmatchedCount : undefined;
      const requiredCoverageRatio =
        typeof outObj.requiredCoverageRatio === 'number' || outObj.requiredCoverageRatio === null
          ? (outObj.requiredCoverageRatio as number | null)
          : undefined;
      const optionalCoverageRatio =
        typeof outObj.optionalCoverageRatio === 'number' || outObj.optionalCoverageRatio === null
          ? (outObj.optionalCoverageRatio as number | null)
          : undefined;
      const unknownComponentRefs: UnmatchedComponentRef[] | undefined = Array.isArray(outObj.unknownComponentRefs)
        ? (outObj.unknownComponentRefs as Array<Record<string, unknown>>)
            .filter((r) => r && typeof r === 'object' && typeof r.uniqueId === 'string' && typeof r.designator === 'string')
            .map((r) => ({
              uniqueId: r.uniqueId as string,
              designator: r.designator as string,
              ...(typeof r.partNumber === 'string' && r.partNumber.trim() ? { partNumber: r.partNumber.trim() } : {}),
            }))
        : undefined;
      const sanitizeBreakdown = (rawList: unknown) =>
        Array.isArray(rawList)
          ? (rawList as Array<Record<string, unknown>>)
              .filter(
                (r) =>
                  r &&
                  typeof r === 'object' &&
                  typeof r.uniqueId === 'string' &&
                  typeof r.designator === 'string' &&
                  typeof r.requirement === 'string',
              )
              .map((r) => ({
                uniqueId: r.uniqueId as string,
                designator: r.designator as string,
                ...(typeof r.partNumber === 'string' && r.partNumber.trim() ? { partNumber: r.partNumber.trim() } : {}),
                matched: r.matched === true,
                ...(typeof r.trustLevel === 'string'
                  ? {
                      trustLevel: r.trustLevel as
                        | 'BUILTIN_VERIFIED'
                        | 'PROJECT_APPROVED'
                        | 'PROJECT_UNVERIFIED'
                        | 'INVALID',
                    }
                  : {}),
                ...(typeof r.profileId === 'string' && r.profileId.trim() ? { profileId: r.profileId.trim() } : {}),
                ...(typeof r.profileSha256 === 'string' && r.profileSha256.trim()
                  ? { profileSha256: r.profileSha256.trim() }
                  : {}),
                ...(typeof r.approvalId === 'string' && r.approvalId.trim() ? { approvalId: r.approvalId.trim() } : {}),
                requirement: r.requirement as 'REQUIRED' | 'OPTIONAL' | 'NOT_APPLICABLE' | 'UNKNOWN',
                blocking: r.blocking === true,
                reasonCode: typeof r.reasonCode === 'string' ? r.reasonCode : 'UNKNOWN',
                basis: typeof r.basis === 'string' ? r.basis : '',
                affectedRules: Array.isArray(r.affectedRules)
                  ? r.affectedRules.filter((x): x is string => typeof x === 'string')
                  : [],
                ...(Array.isArray(r.coveredRules)
                  ? { coveredRules: r.coveredRules.filter((x): x is string => typeof x === 'string') }
                  : {}),
                ...(Array.isArray(r.missingConstraintRules)
                  ? {
                      missingConstraintRules: r.missingConstraintRules.filter(
                        (x): x is string => typeof x === 'string',
                      ),
                    }
                  : {}),
              }))
          : undefined;
      const optionalDisclosures = sanitizeBreakdown(outObj.optionalDisclosures);
      const componentPolicyBreakdown = sanitizeBreakdown(outObj.componentPolicyBreakdown);

      // Fail-closed cross-check: a forged `blockingUnmatchedCount: 0` cannot mask required/unknown/unverified/rule-incomplete components
      const computedBlockingFromBreakdown =
        componentPolicyBreakdown !== undefined
          ? componentPolicyBreakdown.filter(
              (e) =>
                e.blocking ||
                (!e.matched && (e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN')) ||
                ((e.trustLevel === 'PROJECT_UNVERIFIED' || e.trustLevel === 'INVALID') &&
                  (e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN')),
            ).length
          : 0;
      const computedUnverifiedBlockingFromBreakdown =
        componentPolicyBreakdown !== undefined
          ? componentPolicyBreakdown.filter(
              (e) =>
                e.trustLevel === 'PROJECT_UNVERIFIED' &&
                (e.blocking || e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN'),
            ).length
          : 0;
      const effectiveUnverifiedBlockingCount = Math.max(
        unverifiedBlockingComponentCount ?? 0,
        computedUnverifiedBlockingFromBreakdown,
      );
      const computedBlockingFromCounts =
        (requiredUnmatchedCount ?? 0) + (unknownComponentCount ?? 0);
      const hasTieredPolicy =
        rawBlockingUnmatchedCount !== undefined ||
        requiredUnmatchedCount !== undefined ||
        unknownComponentCount !== undefined;
      const effectiveBlockingUnmatchedCount = hasTieredPolicy
        ? Math.max(
            rawBlockingUnmatchedCount ?? 0,
            computedBlockingFromCounts,
            computedBlockingFromBreakdown,
            effectiveUnverifiedBlockingCount,
          )
        : (unmatchedComponentCount ?? 0);

      const datasheetCoverage: DatasheetCoverageMetadata = {
        found,
        truncated,
        ...(policyVersion !== undefined ? { policyVersion } : {}),
        ...(trustModelVersion !== undefined ? { trustModelVersion } : {}),
        ...(approvedProjectProfileCount !== undefined ? { approvedProjectProfileCount } : {}),
        ...(unverifiedProjectProfileCount !== undefined ? { unverifiedProjectProfileCount } : {}),
        ...(invalidProjectProfileCount !== undefined ? { invalidProjectProfileCount } : {}),
        ...(unverifiedBlockingComponentCount !== undefined || effectiveUnverifiedBlockingCount > 0
          ? { unverifiedBlockingComponentCount: effectiveUnverifiedBlockingCount }
          : {}),
        ...(queriedComponentCount !== undefined ? { queriedComponentCount } : {}),
        ...(matchedComponentCount !== undefined ? { matchedComponentCount } : {}),
        ...(unmatchedComponentCount !== undefined ? { unmatchedComponentCount } : {}),
        ...(requiredComponentCount !== undefined ? { requiredComponentCount } : {}),
        ...(requiredMatchedCount !== undefined ? { requiredMatchedCount } : {}),
        ...(requiredUnmatchedCount !== undefined ? { requiredUnmatchedCount } : {}),
        ...(optionalComponentCount !== undefined ? { optionalComponentCount } : {}),
        ...(optionalMatchedCount !== undefined ? { optionalMatchedCount } : {}),
        ...(optionalUnmatchedCount !== undefined ? { optionalUnmatchedCount } : {}),
        ...(notApplicableComponentCount !== undefined ? { notApplicableComponentCount } : {}),
        ...(unknownComponentCount !== undefined ? { unknownComponentCount } : {}),
        ...(hasTieredPolicy ? { blockingUnmatchedCount: effectiveBlockingUnmatchedCount } : {}),
        ...(nonBlockingUnmatchedCount !== undefined ? { nonBlockingUnmatchedCount } : {}),
        ...(requiredCoverageRatio !== undefined ? { requiredCoverageRatio } : {}),
        ...(optionalCoverageRatio !== undefined ? { optionalCoverageRatio } : {}),
        ...(unknownComponentRefs !== undefined ? { unknownComponentRefs } : {}),
        ...(optionalDisclosures !== undefined ? { optionalDisclosures } : {}),
        ...(componentPolicyBreakdown !== undefined ? { componentPolicyBreakdown } : {}),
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

      const commitRes = execCtx.commitDatasheetResult({
        stepId,
        projectId: authorizedProjectId,
        projectPath: authorizedProjectPath,
        allowedRoots: options.allowedRoots,
        facts: rawFacts,
        warnings: rawWarnings,
        coverage: datasheetCoverage,
      });
      if (!commitRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'query_datasheet',
          emergencyDiagnosticRecorded: commitRes.emergencyDiagnosticRecorded,
          errorCode: commitRes.code,
          errorMessage: commitRes.emergencyDiagnosticError ?? commitRes.message,
        });
        safeUpdateStep(
          stepId,
          (r) => {
            r.errorCode = commitRes.code;
            r.errorMessage = truncateText(commitRes.message, MAX_ERROR_MESSAGE_CHARS);
          },
          (r) => {
            r.errorCode = commitRes.code;
            delete r.errorMessage;
            delete r.inputReference;
            delete r.outputReference;
          },
        );
        if (commitRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
          transitionStep(stepId, 'DEGRADED', commitRes.code);
        } else {
          execCtx.appendDegradedReason(`${stepId}: ${commitRes.code}`);
          transitionStep(stepId, 'REJECTED', commitRes.code);
        }
        emitStepAudit(stepId);
        continue;
      }

      if (totalWarningCount > 0) {
        execCtx.appendCoverageGap({
          code: 'DATASHEET_LOAD_WARNING',
          stepId,
          toolName: 'query_datasheet',
          message: `Datasheet loader rejected or warned on ${totalWarningCount} project profile(s) (${rawWarnings.slice(0, 2).join('; ') || 'see datasheetWarnings'}).`,
          details: { totalWarningCount, returnedWarningCount },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_LOAD_WARNING`);
      }

      if (effectiveUnverifiedBlockingCount > 0) {
        execCtx.appendCoverageGap({
          code: 'DATASHEET_PROFILE_UNVERIFIED',
          stepId,
          toolName: 'query_datasheet',
          message: `${effectiveUnverifiedBlockingCount} REQUIRED/UNKNOWN component(s) matched only PROJECT_UNVERIFIED project datasheet profile(s); independent WorkflowStore approval is required to clear blocking coverage.`,
          details: {
            unverifiedBlockingComponentCount: effectiveUnverifiedBlockingCount,
            unverifiedProjectProfileCount: unverifiedProjectProfileCount ?? effectiveUnverifiedBlockingCount,
          },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_PROFILE_UNVERIFIED`);
      }

      const requiresAnyDatasheet =
        !hasTieredPolicy ||
        effectiveBlockingUnmatchedCount > 0 ||
        (requiredComponentCount ?? 0) > 0 ||
        (unknownComponentCount ?? 0) > 0 ||
        (queriedComponentCount ?? 0) === 0;

      if (!found && requiresAnyDatasheet) {
        execCtx.appendCoverageGap({
          code: 'DATASHEET_NOT_FOUND',
          stepId,
          toolName: 'query_datasheet',
          message:
            'No matching controlled datasheet profile was found for required/unknown project components; datasheet evidence is missing.',
          details: {
            totalFactCount,
            returnedFactCount,
            ...(queriedComponentCount !== undefined ? { queriedComponentCount } : {}),
            ...(unmatchedComponentCount !== undefined ? { unmatchedComponentCount } : {}),
            ...(hasTieredPolicy ? { blockingUnmatchedCount: effectiveBlockingUnmatchedCount } : {}),
            ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
          },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_NOT_FOUND`);
      }
      if (effectiveBlockingUnmatchedCount > 0) {
        const preview = [
          ...(unmatchedPartNumbers ?? []).slice(0, 3),
          ...(missingPartNumberComponentCount ? [`${missingPartNumberComponentCount} missing partNumber`] : []),
        ].join(', ');
        execCtx.appendCoverageGap({
          code: 'DATASHEET_PARTS_UNMATCHED',
          stepId,
          toolName: 'query_datasheet',
          message: `${effectiveBlockingUnmatchedCount} blocking (${unmatchedComponentCount ?? effectiveBlockingUnmatchedCount} total unmatched) of ${queriedComponentCount ?? '?'} queried component(s) lack controlled datasheet profiles (${preview || 'unlisted'}).`,
          details: {
            queriedComponentCount,
            matchedComponentCount,
            unmatchedComponentCount,
            ...(hasTieredPolicy
              ? {
                  blockingUnmatchedCount: effectiveBlockingUnmatchedCount,
                  requiredUnmatchedCount,
                  unknownComponentCount,
                  optionalUnmatchedCount,
                  notApplicableComponentCount,
                }
              : {}),
            ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
            unmatchedPartNumbers: unmatchedPartNumbers ?? [],
            ...(totalUnmatchedPartNumberCount !== undefined ? { totalUnmatchedPartNumberCount } : {}),
            unmatchedPartNumbersTruncated,
            unmatchedDesignators: unmatchedDesignators ?? [],
            ...(totalUnmatchedDesignatorCount !== undefined ? { totalUnmatchedDesignatorCount } : {}),
            unmatchedDesignatorsTruncated,
          },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_PARTS_UNMATCHED`);
      }
      if (factsTruncated) {
        execCtx.appendCoverageGap({
          code: 'DATASHEET_FACTS_TRUNCATED',
          stepId,
          toolName: 'query_datasheet',
          message: `Datasheet facts were truncated (returned ${returnedFactCount} of ${totalFactCount}).`,
          details: { totalFactCount, returnedFactCount },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_FACTS_TRUNCATED`);
      }
      if (warningsTruncated) {
        execCtx.appendCoverageGap({
          code: 'DATASHEET_WARNINGS_TRUNCATED',
          stepId,
          toolName: 'query_datasheet',
          message: `Datasheet warnings were truncated (returned ${returnedWarningCount} of ${totalWarningCount}).`,
          details: { totalWarningCount, returnedWarningCount },
        });
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_WARNINGS_TRUNCATED`);
      }
      if (truncated) {
        execCtx.appendCoverageGap({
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
        execCtx.appendDegradedReason(`${stepId}: DATASHEET_TRUNCATED`);
      }
    } else if (toolName === 'validate_findings') {
      const outScanId =
        typeof outObj.scanId === 'string' && outObj.scanId.trim()
          ? outObj.scanId.trim()
          : outcome.scanId?.trim() ?? '';
      const rawFindings = outObj.findings;
      const isNonNegInt = (v: unknown): v is number =>
        typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0;

      if (
        !outScanId ||
        !Array.isArray(rawFindings) ||
        !isNonNegInt(outObj.rawItemCount) ||
        !isNonNegInt(outObj.validatedCount) ||
        !isNonNegInt(outObj.hallucinationDroppedCount) ||
        !isNonNegInt(outObj.unrelatedNetDroppedCount) ||
        !isNonNegInt(outObj.duplicateDroppedCount)
      ) {
        handleValidationNotCommitted(
          'INVALID_CONTEXT_DATA',
          'Tool "validate_findings" output failed schema validation (missing scanId, findings array, or integer stats).',
          'DEGRADED',
        );
        continue;
      }

      const rawItemCount = outObj.rawItemCount;
      const validatedCount = outObj.validatedCount;
      const hallucinationDroppedCount = outObj.hallucinationDroppedCount;
      const unrelatedNetDroppedCount = outObj.unrelatedNetDroppedCount;
      const duplicateDroppedCount = outObj.duplicateDroppedCount;

      if (
        validatedCount !== rawFindings.length ||
        validatedCount + hallucinationDroppedCount + duplicateDroppedCount !== rawItemCount ||
        unrelatedNetDroppedCount > hallucinationDroppedCount
      ) {
        handleValidationNotCommitted(
          'INVALID_CONTEXT_DATA',
          `Tool "validate_findings" stats conservation failed (raw=${rawItemCount}, validated=${validatedCount}, hallucination=${hallucinationDroppedCount}, unrelatedNet=${unrelatedNetDroppedCount}, duplicate=${duplicateDroppedCount}).`,
          'DEGRADED',
        );
        continue;
      }

      const valCommitRes = execCtx.commitValidatedFindings({
        stepId: 'step_validate_findings',
        projectId: authorizedProjectId,
        projectPath: authorizedProjectPath,
        store,
        allowedRoots: options.allowedRoots,
        scanId: outScanId,
        findings: rawFindings as ReadonlyArray<Readonly<VerifiedAuditFinding>>,
        stats: {
          rawItemCount,
          validatedCount,
          hallucinationDroppedCount,
          unrelatedNetDroppedCount,
          duplicateDroppedCount,
        },
      });
      if (!valCommitRes.ok) {
        auditEmergencyDiagnosticFailure({
          stepId,
          toolName: 'validate_findings',
          emergencyDiagnosticRecorded: valCommitRes.emergencyDiagnosticRecorded,
          errorCode: valCommitRes.code,
          errorMessage: valCommitRes.emergencyDiagnosticError ?? valCommitRes.message,
        });
        const nextStatus: 'DEGRADED' | 'REJECTED' =
          valCommitRes.code === 'CONTEXT_BUDGET_EXCEEDED' || valCommitRes.code === 'INVALID_CONTEXT_DATA'
            ? 'DEGRADED'
            : 'REJECTED';
        handleValidationNotCommitted(valCommitRes.code, valCommitRes.message, nextStatus);
        continue;
      }

      validationState.commitState = 'COMMITTED';
    }

    transitionStep(stepId, 'OK', 'TOOL_OK');
    emitStepAudit(stepId);
  }

  // 7. Compute final Executor state & emit completion audit
  const finalSnap = execCtx.getSnapshot();
  const contextBudget = execCtx.getBudgetSummary();
  const stepResultsObj: Record<string, StepExecutionRecord> = {};
  const stepStatusSummary: Record<string, StepExecutionStatus> = {};
  for (const [id, r] of finalSnap.stepResults.entries()) {
    stepResultsObj[id] = { ...r };
    stepStatusSummary[id] = r.status;
  }

  const allRecords = Array.from(finalSnap.stepResults.values());
  const anyRejected = allRecords.some((r) => r.status === 'REJECTED');
  const anyCancelled = allRecords.some((r) => r.status === 'CANCELLED');
  const scanOk = finalSnap.stepResults.get('step_scan')?.status === 'OK';
  const reportStatus = finalSnap.stepResults.get('step_report')?.status;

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
    const scanStep = finalSnap.stepResults.get('step_scan');
    finalErrorCode = scanStep?.errorCode ?? 'SCAN_FAILED';
    finalErrorMessage = scanStep?.errorMessage ?? 'Deterministic baseline scan failed.';
  } else if (
    reportStatus === 'DEGRADED' ||
    validationState.commitState === 'NOT_COMMITTED' ||
    finalSnap.coverageGaps.length > 0 ||
    (finalSnap.budgetOverflowDiagnostics?.length ?? 0) > 0 ||
    allRecords.some((r) => {
      if (r.stepId === 'step_report') return r.status !== 'OK';
      if (r.status === 'OK') return false;
      if (isBenignSkip(r)) return false;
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
    ...(finalSnap.scanId ? { scanId: finalSnap.scanId } : {}),
    contextEstimatedBytes: contextBudget.estimatedBytes,
    contextMaxBytes: contextBudget.maxContextBytes,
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
    ...(finalSnap.scanId ? { scanId: finalSnap.scanId } : {}),
    deterministicFindingCount: finalSnap.deterministicFindings.length,
    durationMs,
    summaryText: generatedSummaryText || `Planned execution finished with state=${finalState}.`,
    ...(generatedReport ? { report: generatedReport } : {}),
    topologicalOrder: snapshot.topologicalOrder,
    stepResults: stepResultsObj,
    degradedReasons: [...finalSnap.degradedReasons],
    contextBudget,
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
