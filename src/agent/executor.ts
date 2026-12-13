// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { MAX_RAW_RESPONSE_BYTES, type VerifiedAuditFinding } from '../evidence/schema.ts';
import { ProviderError, type TypedLlmProvider, type TypedLlmResponse } from '../llm/provider.ts';
import { canonicalJson, generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath, sameCanonicalPath } from '../security/pathGuard.ts';
import {
  DEFAULT_MAX_CONTEXT_BYTES,
  createInternalExecutionContext,
  sanitizeAndMeasureJsonValue,
  validateArgsTemplateSafety,
  validateContextByteBudget,
  validatePlanArgsTemplatesPreflight,
  type BudgetOverflowDiagnostic,
  type ComponentPolicyBreakdownEntry,
  type ContextBudgetSummary,
  type ContextWriteResult,
  type CoverageGap,
  type CoverageGapCode,
  type DatasheetCoverageMetadata,
  type DatasheetFactSourceRef,
  type InspectCoverageMetadata,
  type PlanExecutionContext,
  type StepExecutionRecord,
  type TrustedExecutionContext,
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
  MAX_AGENT_REVIEW_PROMPT_BYTES,
  buildSemanticReviewProjection,
  parseSemanticReviewResponse,
} from './promptProjection.ts';
import {
  deepFreezePlain,
  getOwnDataProperty,
  isNonNegativeFiniteInteger,
  isOwnDataDescriptor,
  isPlainRecord,
  stringArraysEqual,
  trimString,
  truncateChars,
} from './safeJson.ts';
import type {
  SemanticCandidateProvenance,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
} from './semanticTypes.ts';
import { DEFAULT_TOOL_REGISTRY, MAX_INSPECT_PINS_PER_COMPONENT, type UnifiedToolRegistry } from './toolRegistry.ts';
import type { ToolDispatchOutcome } from './types.ts';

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
} from './context.ts';

export const DEFAULT_EXECUTOR_BUDGET_MS = 120_000;
export const DEFAULT_EXECUTOR_STEP_TIMEOUT_MS = 30_000;
const MAX_AUDIT_REF_CHARS = 512;
const MAX_ERROR_MESSAGE_CHARS = 512;
const MAX_PIN_PAGINATION_PAGES_PER_COMPONENT = 16;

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

export function parseInspectPinString(pinStr: string): ParsedInspectPin | null {
  if (typeof pinStr !== 'string') return null;
  const m = pinStr.match(/^(.*)\(#([^)]+)\)->(.*)$/);
  if (!m) return null;
  const pinName = m[1].trim();
  const rawPinNumber = m[2].trim();
  const net = m[3].trim();
  if (!pinName || !rawPinNumber || !/^[A-Za-z0-9_.-]{1,32}$/.test(rawPinNumber)) return null;
  const normalizedPinNumber = /^\d+$/.test(rawPinNumber) ? String(Number(rawPinNumber)) : rawPinNumber.toUpperCase();
  return { raw: pinStr, pinNumber: rawPinNumber, normalizedPinNumber, pinName, net };
}

const PHASE_2CB_SUPPORTED_TOOLS: ReadonlySet<string> = new Set(['scan', 'inspect_project', 'query_datasheet']);
const INTERNAL_SUPPORTED_PLAN_CONDITIONS = new Set<string>(
  'always provider_available has_scan_id has_candidate_findings explicit_fix_plan_requested step_succeeded step_status_in'.split(' '),
);

export const isSupportedPlanCondition = (conditionType: string): boolean => INTERNAL_SUPPORTED_PLAN_CONDITIONS.has(conditionType);
export const listSupportedPlanConditions = (): readonly string[] => Object.freeze(Array.from(INTERNAL_SUPPORTED_PLAN_CONDITIONS));

const ALL_STEP_STATUSES: ReadonlySet<string> = new Set<StepExecutionStatus>(
  'PENDING RUNNING OK REJECTED ERROR SKIPPED RETRY DEGRADED HALTED AWAITING_APPROVAL CANCELLED'.split(' ') as StepExecutionStatus[],
);

const EMPTY_TRANSITIONS = Object.freeze<StepExecutionStatus[]>([]);
export const VALID_STEP_TRANSITIONS: Readonly<Record<StepExecutionStatus, readonly StepExecutionStatus[]>> = Object.freeze({
  PENDING: Object.freeze<StepExecutionStatus[]>(['RUNNING', 'SKIPPED', 'HALTED', 'CANCELLED', 'REJECTED']),
  RUNNING: Object.freeze<StepExecutionStatus[]>(['OK', 'DEGRADED', 'ERROR', 'REJECTED', 'RETRY', 'HALTED', 'AWAITING_APPROVAL', 'CANCELLED']),
  RETRY: Object.freeze<StepExecutionStatus[]>(['RUNNING', 'CANCELLED', 'HALTED', 'ERROR']),
  OK: EMPTY_TRANSITIONS,
  REJECTED: EMPTY_TRANSITIONS,
  ERROR: EMPTY_TRANSITIONS,
  SKIPPED: EMPTY_TRANSITIONS,
  DEGRADED: EMPTY_TRANSITIONS,
  HALTED: EMPTY_TRANSITIONS,
  AWAITING_APPROVAL: EMPTY_TRANSITIONS,
  CANCELLED: EMPTY_TRANSITIONS,
});

const INTERNAL_TERMINAL_STEP_STATUSES = new Set<StepExecutionStatus>(
  'OK REJECTED ERROR SKIPPED DEGRADED HALTED AWAITING_APPROVAL CANCELLED'.split(' ') as StepExecutionStatus[],
);

export const isTerminalStepStatus = (status: StepExecutionStatus): boolean => INTERNAL_TERMINAL_STEP_STATUSES.has(status);
export const listTerminalStepStatuses = (): readonly StepExecutionStatus[] => Object.freeze(Array.from(INTERNAL_TERMINAL_STEP_STATUSES));

export function canTransitionStepStatus(from: StepExecutionStatus, to: StepExecutionStatus): boolean {
  const allowed = VALID_STEP_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function assertValidStepTransition(from: StepExecutionStatus, to: StepExecutionStatus, stepId?: string): void {
  if (!canTransitionStepStatus(from, to)) {
    throw new Error(`State machine error [INVALID_STEP_TRANSITION]: illegal transition ${from} -> ${to}${stepId ? ` for step "${stepId}"` : ''}.`);
  }
}

export interface FrozenExecutionPlanSnapshot {
  readonly planId: string; readonly planDigest: string; readonly task: string; readonly projectPath: string;
  readonly createdAt: string; readonly explicitFixPlanRequested: boolean;
  readonly topologicalOrder: readonly string[];
  readonly stepsById: ReadonlyMap<string, Readonly<PlanStep>>;
  readonly envelope: Readonly<TrustedPlanEnvelope>;
}

export type PlanCompleteness = 'COMPLETE' | 'PARTIAL_DEGRADED' | 'SECURITY_HALTED' | 'CANCELLED';
export type ExecutorRunState = 'SUCCEEDED' | 'DEGRADED' | 'FAILED' | 'REJECTED' | 'HALTED' | 'CANCELLED';
export type ValidationCommitState = 'COMMITTED' | 'NOT_RUN' | 'NOT_COMMITTED';

export interface DeterministicReportSummary {
  readonly taskId: string; readonly planId: string; readonly planDigest: string; readonly projectId: string;
  readonly scanId?: string; readonly sourceHash?: string; readonly completeness: PlanCompleteness;
  readonly deterministicFindingCount: number;
  readonly severityCounts: Readonly<{ critical: number; high: number; medium: number; low: number }>;
  readonly inspectedComponentCount?: number; readonly inspectedNetCount?: number; readonly inspectTruncated?: boolean;
  readonly inspectCoverage?: InspectCoverageMetadata;
  readonly datasheetFound?: boolean; readonly datasheetTruncated?: boolean;
  readonly datasheetFactCount?: number; readonly datasheetTotalFactCount?: number; readonly datasheetReturnedFactCount?: number;
  readonly datasheetWarningCount?: number; readonly datasheetTotalWarningCount?: number; readonly datasheetReturnedWarningCount?: number;
  readonly datasheetFactsTruncated?: boolean; readonly datasheetWarningsTruncated?: boolean;
  readonly datasheetCoverage?: DatasheetCoverageMetadata;
  readonly coverageGaps: readonly CoverageGap[];
  readonly budgetOverflowDiagnostics?: readonly BudgetOverflowDiagnostic[];
  readonly stepStatuses: Readonly<Record<string, StepExecutionStatus>>;
  readonly completedSteps: readonly string[];
  readonly skippedSteps: readonly { stepId: string; origin: PlanStep['origin']; skipReason?: string }[];
  readonly failedSteps: readonly { stepId: string; status: 'ERROR' | 'DEGRADED'; errorCode?: string; errorMessage?: string }[];
  readonly rejectedSteps: readonly { stepId: string; errorCode?: string; errorMessage?: string }[];
  readonly haltedSteps: readonly { stepId: string; errorCode?: string; errorMessage?: string }[];
  readonly unexecutedReviews: readonly string[];
  readonly failedOrSkippedSteps: readonly { stepId: string; status: StepExecutionStatus; errorCode?: string; skipReason?: string }[];
  readonly degradedReasons: readonly string[];
  readonly deterministicFindings: ReadonlyArray<Record<string, unknown>>;
  readonly validatedSemanticFindings: ReadonlyArray<VerifiedAuditFinding>;
  readonly unverifiedCandidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
  readonly semanticValidationStats?: Readonly<ValidatedFindingsMetadata>;
  readonly validationCommitState: ValidationCommitState;
  readonly findings: ReadonlyArray<Record<string, unknown>>;
}

export interface PlannedAgentResult {
  taskId: string; planId: string; planDigest?: string;
  authorizedProjectId?: string; authorizedProjectPath?: string;
  state: ExecutorRunState; completeness: PlanCompleteness; scanId?: string;
  deterministicFindingCount: number; durationMs: number; summaryText: string;
  report?: DeterministicReportSummary; topologicalOrder: readonly string[];
  stepResults: Record<string, StepExecutionRecord>; degradedReasons: string[];
  contextBudget?: Readonly<ContextBudgetSummary>; errorCode?: string; errorMessage?: string;
}

export interface ExecuteValidatedPlanOptions {
  plan: ExecutionPlan; envelope: TrustedPlanEnvelope;
  store?: WorkflowStore; registry?: UnifiedToolRegistry; provider?: TypedLlmProvider;
  allowedRoots?: string[]; budgetMs?: number; stepTimeoutMs?: number; maxPlanSteps?: number; maxContextBytes?: number;
  signal?: AbortSignal; snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  onStepCompleted?: (record: Readonly<StepExecutionRecord>) => void;
}

export interface RunPlannedAgentOptions {
  projectPath: string; task: string; explicitFixPlanRequested?: boolean; enableAiReview?: boolean;
  store?: WorkflowStore; registry?: UnifiedToolRegistry; provider?: TypedLlmProvider;
  allowedRoots?: string[]; budgetMs?: number; stepTimeoutMs?: number; maxPlanSteps?: number; maxContextBytes?: number;
  signal?: AbortSignal; snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  onStepCompleted?: (record: Readonly<StepExecutionRecord>) => void;
}

type StepRaceTerminalReason = 'resolved' | 'rejected' | 'sync_throw' | 'timeout' | 'aborted';
type StepRaceOutcome<T> = { kind: 'resolved'; value: T } | { kind: 'timeout' } | { kind: 'aborted' } | { kind: 'threw'; error: unknown };

async function raceStepOperation<T>(params: {
  timeoutMs: number;
  externalSignal?: AbortSignal;
  start: (stepSignal: AbortSignal) => Promise<T>;
  onLateResolve: (value: T, terminalReason: StepRaceTerminalReason) => void;
  onLateReject: (error: unknown, terminalReason: StepRaceTerminalReason) => void;
}): Promise<StepRaceOutcome<T>> {
  if (params.externalSignal?.aborted) return { kind: 'aborted' };

  const internalController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let terminalReason: StepRaceTerminalReason | undefined;
  let cleanedUp = false;
  let externalListenerAttached = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (externalListenerAttached && params.externalSignal) {
      params.externalSignal.removeEventListener('abort', onExternalAbort);
      externalListenerAttached = false;
    }
  };

  let resolveRace!: (res: StepRaceOutcome<T>) => void;
  const finish = (res: StepRaceOutcome<T>, reason: StepRaceTerminalReason) => {
    if (terminalReason !== undefined) return;
    terminalReason = reason;
    cleanup();
    resolveRace(res);
  };
  const onExternalAbort = () => { internalController.abort(); finish({ kind: 'aborted' }, 'aborted'); };

  return await new Promise<StepRaceOutcome<T>>((resolve) => {
    resolveRace = resolve;
    if (params.externalSignal) {
      if (params.externalSignal.aborted) { onExternalAbort(); return; }
      params.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      externalListenerAttached = true;
    }
    timer = setTimeout(() => { internalController.abort(); finish({ kind: 'timeout' }, 'timeout'); }, params.timeoutMs);

    let op: Promise<T>;
    try { op = params.start(internalController.signal); }
    catch (syncErr) { finish({ kind: 'threw', error: syncErr }, 'sync_throw'); return; }

    op.then(
      (value) => {
        if (terminalReason !== undefined) { try { params.onLateResolve(value, terminalReason); } catch { /* noop */ } return; }
        finish({ kind: 'resolved', value }, 'resolved');
      },
      (err) => {
        if (terminalReason !== undefined) { try { params.onLateReject(err, terminalReason); } catch { /* noop */ } return; }
        finish({ kind: 'threw', error: err }, 'rejected');
      },
    );
  });
}

function boundReference(ref: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!ref) return null;
  const s = JSON.stringify(ref);
  return s.length <= MAX_AUDIT_REF_CHARS ? ref : { truncatedRef: s.slice(0, MAX_AUDIT_REF_CHARS) + '...' };
}

function summarizeInputArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'scan') {
    return { projectBasename: typeof args.projectPath === 'string' ? basename(args.projectPath) : '', keys: Object.keys(args) };
  }
  const summary: Record<string, unknown> = { keys: Object.keys(args) };
  if (typeof args.scanId === 'string') summary.scanId = args.scanId;
  if (typeof args.partNumber === 'string') summary.partNumber = args.partNumber;
  if (toolName === 'validate_findings' && Array.isArray(args.findings)) summary.candidateCount = args.findings.length;
  return boundReference(summary) ?? summary;
}

const TOOL_SUMMARY_FIELDS: Record<string, ReadonlyArray<readonly [string, 'number' | 'boolean']>> = {
  scan: [['findingCount', 'number']],
  inspect_project: [['totalComponentCount', 'number'], ['totalNetCount', 'number'], ['truncated', 'boolean']],
  query_datasheet: [['found', 'boolean'], ['totalFactCount', 'number'], ['totalWarningCount', 'number'], ['truncated', 'boolean']],
  validate_findings: [
    ['rawItemCount', 'number'], ['validatedCount', 'number'], ['hallucinationDroppedCount', 'number'],
    ['unrelatedNetDroppedCount', 'number'], ['duplicateDroppedCount', 'number'],
  ],
};

function summarizeToolOutput(toolName: string, outcome: ToolDispatchOutcome): Record<string, unknown> {
  const summary: Record<string, unknown> = { ok: outcome.ok, rejected: outcome.rejected };
  if (outcome.scanId) summary.scanId = outcome.scanId;
  if (outcome.planId) summary.planId = outcome.planId;
  for (const [field, kind] of TOOL_SUMMARY_FIELDS[toolName] ?? []) {
    const val = getOwnDataProperty(outcome.output, field);
    if (typeof val === kind) summary[field] = val;
  }
  if (outcome.error?.code) summary.errorCode = outcome.error.code;
  return boundReference(summary) ?? summary;
}

function buildFrozenPlanSnapshot(
  plan: ExecutionPlan,
  envelope: TrustedPlanEnvelope,
  topologicalOrder: readonly string[],
): FrozenExecutionPlanSnapshot {
  const frozenEnvelope = deepFreezePlain(envelope);
  const frozenSteps = plan.steps.map((step) => deepFreezePlain({ ...step, status: 'PENDING' as StepExecutionStatus }));
  const frozenOrder = Object.freeze([...topologicalOrder]);
  const planDigest = createHash('sha256')
    .update(canonicalJson({
      planId: plan.planId, task: plan.task, projectPath: plan.projectPath, createdAt: plan.createdAt,
      explicitFixPlanRequested: plan.explicitFixPlanRequested, topologicalOrder: frozenOrder, steps: frozenSteps,
    }), 'utf-8')
    .digest('hex');
  const stepsById = new Map<string, Readonly<PlanStep>>(frozenSteps.map((s) => [s.stepId, s]));
  return Object.freeze({
    planId: plan.planId, planDigest, task: plan.task, projectPath: plan.projectPath, createdAt: plan.createdAt,
    explicitFixPlanRequested: plan.explicitFixPlanRequested, topologicalOrder: frozenOrder, stepsById, envelope: frozenEnvelope,
  });
}

function isLockedBaselineStep(
  step: Readonly<PlanStep>,
  envelope: Readonly<TrustedPlanEnvelope>,
  expectedStepId: string,
  expectedKind: PlanStepKind,
  expectedToolName?: string,
): boolean {
  const expectedAllowed = expectedToolName ? step.allowedTools.length === 1 && step.allowedTools[0] === expectedToolName : step.allowedTools.length === 0;
  return (
    step.stepId === expectedStepId && step.kind === expectedKind && step.toolName === expectedToolName &&
    step.locked === true && step.origin === 'deterministic_baseline' && expectedAllowed &&
    envelope.requiredBaselineSteps.some(
      (s) => s.stepId === expectedStepId && s.kind === expectedKind && s.toolName === expectedToolName && s.locked === true && s.origin === 'deterministic_baseline',
    )
  );
}

function runPhase2cbPreflight(snapshot: FrozenExecutionPlanSnapshot, maxContextBytes = DEFAULT_MAX_CONTEXT_BYTES): { code: string; message: string } | null {
  if (snapshot.explicitFixPlanRequested || snapshot.envelope.trustedExplicitFixPlanRequested) {
    return {
      code: 'FIX_PLAN_DISABLED_IN_PHASE_2CB',
      message: 'FixPlan execution (step_plan_fix / plan_fix) is disabled in Phase 2C-B until Phase 2C-E one-time capability tokens are implemented.',
    };
  }
  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId);
    if (!step || step.stepId !== stepId || stepId !== stepId.trim()) {
      return { code: 'INVALID_PLAN_SNAPSHOT', message: `Snapshot is missing or has mismatched step "${stepId}" from topologicalOrder.` };
    }
    if (step.stepId === 'step_plan_fix' || step.toolName === 'plan_fix' || step.allowedTools.includes('plan_fix')) {
      return { code: 'FIX_PLAN_DISABLED_IN_PHASE_2CB', message: `Step "${step.stepId}" schedules plan_fix, which is disabled in Phase 2C-B until Phase 2C-E.` };
    }
    if (step.kind === 'tool') {
      if (step.toolName === 'validate_findings') {
        if (!isLockedBaselineStep(step, snapshot.envelope, 'step_validate_findings', 'tool', 'validate_findings')) {
          return { code: 'UNSUPPORTED_STEP_IN_PHASE_2CB', message: `Tool "validate_findings" is strictly restricted to locked deterministic_baseline "step_validate_findings" (got "${step.stepId}").` };
        }
      } else if (!step.toolName || !PHASE_2CB_SUPPORTED_TOOLS.has(step.toolName)) {
        return { code: 'UNSUPPORTED_STEP_IN_PHASE_2CB', message: `Step "${step.stepId}" uses tool "${step.toolName ?? ''}", which is not enabled in read-only Executor core.` };
      }
      if (!step.allowedTools.includes(step.toolName)) {
        return { code: 'POLICY_VIOLATION', message: `Step "${step.stepId}" toolName "${step.toolName}" is not listed in allowedTools.` };
      }
    } else if (step.kind === 'llm_analysis') {
      if (!isLockedBaselineStep(step, snapshot.envelope, 'step_semantic_review', 'llm_analysis')) {
        return { code: 'UNSUPPORTED_STEP_IN_PHASE_2CB', message: `Step "${step.stepId}" with kind "llm_analysis" rejected: only locked deterministic_baseline "step_semantic_review" with allowedTools=[] and toolName=undefined is permitted.` };
      }
    } else if (step.kind === 'synthesize_report') {
      if (!isLockedBaselineStep(step, snapshot.envelope, 'step_report', 'synthesize_report')) {
        return { code: 'UNSUPPORTED_STEP_IN_PHASE_2CB', message: `Only locked deterministic_baseline "step_report" is supported for synthesize_report (got "${step.stepId}").` };
      }
    } else {
      return { code: 'UNSUPPORTED_STEP_IN_PHASE_2CB', message: `Step "${step.stepId}" has unsupported kind "${String(step.kind)}".` };
    }

    if (!isSupportedPlanCondition(step.condition.type)) {
      return { code: 'INVALID_CONDITION', message: `Step "${step.stepId}" uses unsupported condition "${String((step.condition as { type?: unknown }).type)}" (rejected fail-closed).` };
    }
    if (step.argsTemplate !== undefined) {
      const tplCheck = validateArgsTemplateSafety(step.argsTemplate, {
        maxTotalBytes: maxContextBytes,
        stepContext: { stepId: step.stepId, toolName: step.toolName, locked: step.locked, origin: step.origin },
      });
      if (!tplCheck.ok) return { code: tplCheck.code, message: `Step "${step.stepId}" ${tplCheck.message}` };
    }
  }
  return null;
}

function verifyProjectBoundOutcome(params: {
  outcome: ToolDispatchOutcome; store: WorkflowStore; allowedRoots?: string[];
  authorizedProjectId: string; authorizedProjectPath: string;
}): { ok: true; scanRecord?: ScanRecord } | { ok: false; code: string; message: string } {
  const rawOut = params.outcome.output;
  const outProjectId = trimString(getOwnDataProperty(rawOut, 'projectId'));
  const outProjectPath = trimString(getOwnDataProperty(rawOut, 'projectPath'));
  const outScanId = trimString(getOwnDataProperty(rawOut, 'scanId'));

  if (outProjectId && outProjectId !== params.authorizedProjectId) {
    return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Tool output projectId "${outProjectId}" does not match authorizedProjectId "${params.authorizedProjectId}".` };
  }
  if (outProjectPath) {
    try {
      const outReal = resolveTrustedProjectPath(resolveEprj3Target(outProjectPath, { allowedRoots: params.allowedRoots }).rootDir, { allowedRoots: params.allowedRoots }).realPath;
      if (!sameCanonicalPath(outReal, params.authorizedProjectPath)) {
        return { ok: false, code: 'CROSS_PROJECT_DENIED', message: 'Tool output projectPath does not match authorized canonical project path.' };
      }
    } catch (err) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Tool output projectPath failed path guard: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const candidateScanId = params.outcome.scanId ?? (outScanId || undefined);
  if (candidateScanId) {
    const scanRec = params.store.getScan(candidateScanId);
    if (!scanRec) return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Scan record "${candidateScanId}" could not be verified in WorkflowStore.` };
    if (scanRec.projectId !== params.authorizedProjectId) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Scan "${candidateScanId}" belongs to project "${scanRec.projectId}", not authorized "${params.authorizedProjectId}".` };
    }
    try {
      const recReal = resolveTrustedProjectPath(scanRec.projectPath, { allowedRoots: params.allowedRoots }).realPath;
      if (!sameCanonicalPath(recReal, params.authorizedProjectPath)) {
        return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Scan "${candidateScanId}" canonical project path does not match authorized project path (basename collision blocked).` };
      }
    } catch (err) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', message: `Scan "${candidateScanId}" path verification failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, scanRecord: scanRec };
  }
  return { ok: true };
}

export function collectAncestorStepIds(stepId: string, stepsById: ReadonlyMap<string, Readonly<PlanStep>>): ReadonlySet<string> {
  const visited = new Set<string>();
  const initial = stepsById.get(stepId)?.dependsOn;
  const stack: string[] = Array.isArray(initial) ? initial.filter((d): d is string => typeof d === 'string') : [];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const deps = stepsById.get(cur)?.dependsOn;
    if (Array.isArray(deps)) for (const d of deps) if (typeof d === 'string') stack.push(d);
  }
  return visited;
}

export interface PlanConditionEvaluationResult {
  readonly matched: boolean; readonly rejected?: boolean; readonly errorCode?: string;
  readonly skipReason?: string; readonly message?: string;
}

export function evaluatePlanCondition(
  step: Readonly<PlanStep>,
  stepsById: ReadonlyMap<string, Readonly<PlanStep>>,
  ctx: Readonly<PlanExecutionContext>,
): PlanConditionEvaluationResult {
  const cond = step.condition as { type?: unknown; stepId?: unknown; statuses?: unknown };
  if (!cond || typeof cond !== 'object' || typeof cond.type !== 'string') {
    return { matched: false, rejected: true, errorCode: 'INVALID_CONDITION', message: `Step "${step.stepId}" has malformed condition.` };
  }

  switch (cond.type) {
    case 'always': return { matched: true };
    case 'provider_available':
      return ctx.providerAvailable === true ? { matched: true } : { matched: false, skipReason: 'PROVIDER_UNAVAILABLE', message: 'Trusted LLM provider is not available.' };
    case 'has_scan_id': {
      const ok = ctx.stepResults.get('step_scan')?.status === 'OK' && ctx.scanVerified === true && Boolean(trimString(ctx.scanId));
      return ok ? { matched: true } : { matched: false, skipReason: 'MISSING_SCAN_ID', message: 'Verified project-bound scanId from step_scan is not available.' };
    }
    case 'has_candidate_findings':
      return Array.isArray(ctx.candidateFindings) && ctx.candidateFindings.length > 0
        ? { matched: true }
        : { matched: false, skipReason: 'NO_CANDIDATE_FINDINGS', message: 'No candidate findings are present in trusted context.' };
    case 'explicit_fix_plan_requested':
      return ctx.trustedExplicitFixPlanRequested === true
        ? { matched: true }
        : { matched: false, skipReason: 'FIX_PLAN_NOT_REQUESTED', message: 'Explicit FixPlan was not requested in TrustedPlanEnvelope.' };
    case 'step_succeeded':
    case 'step_status_in': {
      const isStatusIn = cond.type === 'step_status_in';
      const targetId = typeof cond.stepId === 'string' ? cond.stepId : '';
      const statuses = cond.statuses;
      const statusesValid = !isStatusIn || (Array.isArray(statuses) && statuses.length > 0 && statuses.every((s) => typeof s === 'string' && ALL_STEP_STATUSES.has(s)));
      if (!targetId || targetId !== targetId.trim() || !stepsById.has(targetId) || !statusesValid) {
        return { matched: false, rejected: true, errorCode: 'INVALID_CONDITION', message: `Step "${step.stepId}" ${cond.type} has invalid stepId or statuses.` };
      }
      if (!collectAncestorStepIds(step.stepId, stepsById).has(targetId)) {
        return { matched: false, rejected: true, errorCode: 'INVALID_CONDITION_ANCESTOR', message: `Step "${step.stepId}" ${cond.type} references non-ancestor step "${targetId}".` };
      }
      const targetRec = ctx.stepResults.get(targetId);
      if (!targetRec || !isTerminalStepStatus(targetRec.status)) {
        return { matched: false, rejected: true, errorCode: 'UPSTREAM_NOT_TERMINAL', message: `Step "${step.stepId}" cannot evaluate ${cond.type} on non-terminal ancestor "${targetId}".` };
      }
      if (!isStatusIn) {
        return targetRec.status === 'OK'
          ? { matched: true }
          : { matched: false, skipReason: `CONDITION_STEP_NOT_SUCCEEDED:${targetId}`, message: `Ancestor "${targetId}" finished with "${targetRec.status}" (expected "OK").` };
      }
      if (targetRec.status === 'REJECTED' || targetRec.status === 'HALTED' || targetRec.status === 'CANCELLED' || targetRec.status === 'AWAITING_APPROVAL') {
        return {
          matched: false, rejected: targetRec.status === 'REJECTED', errorCode: 'SECURITY_STATUS_NOT_BYPASSABLE',
          skipReason: `UPSTREAM_${targetRec.status}:${targetId}`,
          message: `Step "${step.stepId}" cannot bypass "${targetRec.status}" ancestor "${targetId}" via step_status_in.`,
        };
      }
      return (statuses as readonly StepExecutionStatus[]).includes(targetRec.status)
        ? { matched: true }
        : { matched: false, skipReason: `CONDITION_STATUS_NOT_MATCHED:${targetId}:${targetRec.status}`, message: `Ancestor "${targetId}" status "${targetRec.status}" is not in [${(statuses as string[]).join(', ')}].` };
    }
    default:
      return { matched: false, rejected: true, errorCode: 'INVALID_CONDITION', message: `Step "${step.stepId}" uses unsupported condition type "${cond.type}" (rejected fail-closed).` };
  }
}

export interface DagDependencyGateResult {
  readonly canProceed: boolean;
  readonly blockStatus?: 'HALTED' | 'CANCELLED' | 'SKIPPED';
  readonly blockReason?: string;
  readonly propagatedDegradedReasons: readonly string[];
}

export function evaluateDagDependencies(
  step: Readonly<PlanStep>,
  stepsById: ReadonlyMap<string, Readonly<PlanStep>>,
  ctx: Readonly<PlanExecutionContext>,
): DagDependencyGateResult {
  const propagatedDegradedReasons: string[] = [];
  const ancestors = collectAncestorStepIds(step.stepId, stepsById);
  const tolerates = (depId: string, status: 'ERROR' | 'SKIPPED') =>
    step.condition.type === 'step_status_in' && step.condition.stepId === depId && ancestors.has(depId) && step.condition.statuses.includes(status);

  for (const depId of step.dependsOn) {
    const depStatus = ctx.stepResults.get(depId)?.status;
    if (!depStatus || !isTerminalStepStatus(depStatus)) {
      return { canProceed: false, blockStatus: 'HALTED', blockReason: `UPSTREAM_NOT_TERMINAL:${depId}`, propagatedDegradedReasons };
    }
    if (depStatus === 'CANCELLED') return { canProceed: false, blockStatus: 'CANCELLED', blockReason: `UPSTREAM_CANCELLED:${depId}`, propagatedDegradedReasons };
    if (depStatus === 'REJECTED' || depStatus === 'HALTED' || depStatus === 'AWAITING_APPROVAL') {
      return { canProceed: false, blockStatus: 'HALTED', blockReason: `UPSTREAM_${depStatus}:${depId}`, propagatedDegradedReasons };
    }
  }
  for (const depId of step.dependsOn) {
    const depStatus = ctx.stepResults.get(depId)!.status;
    if (depStatus === 'ERROR') {
      if (tolerates(depId, 'ERROR')) { propagatedDegradedReasons.push(`${step.stepId}: TOLERATED_UPSTREAM_ERROR:${depId}`); continue; }
      return { canProceed: false, blockStatus: 'HALTED', blockReason: `UPSTREAM_ERROR:${depId}`, propagatedDegradedReasons };
    }
    if (depStatus === 'SKIPPED') {
      if (tolerates(depId, 'SKIPPED')) continue;
      return { canProceed: false, blockStatus: 'SKIPPED', blockReason: `UPSTREAM_SKIPPED:${depId}`, propagatedDegradedReasons };
    }
    if (depStatus === 'DEGRADED') propagatedDegradedReasons.push(`${step.stepId}: UPSTREAM_DEGRADED:${depId}`);
  }
  return { canProceed: true, propagatedDegradedReasons };
}

const normalizeEquivText = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').toLowerCase() : '');
function normalizeSortedStringSet(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  const set = new Set<string>();
  for (const item of arr) if (typeof item === 'string' && item.trim()) set.add(item.trim().toUpperCase());
  return Array.from(set).sort();
}

function isExactEquivalentFinding(
  cand: Readonly<UnverifiedCandidateFinding>,
  other: { readonly designators?: unknown; readonly nets?: unknown; readonly title?: unknown; readonly evidence?: unknown; readonly ruleId?: unknown; readonly category?: unknown },
): boolean {
  const cDes = normalizeSortedStringSet(cand.raw.designators);
  if (cDes.length === 0 || !stringArraysEqual(cDes, normalizeSortedStringSet(other.designators))) return false;
  if (!stringArraysEqual(normalizeSortedStringSet(cand.raw.nets ?? []), normalizeSortedStringSet(other.nets ?? []))) return false;
  const cTitle = normalizeEquivText(cand.raw.title);
  if (!cTitle || cTitle !== normalizeEquivText(other.title)) return false;
  const cEv = normalizeEquivText(cand.raw.evidence);
  if (!cEv || cEv !== normalizeEquivText(other.evidence)) return false;
  const cRule = normalizeEquivText(cand.raw.ruleId), oRule = normalizeEquivText(other.ruleId);
  if (cRule && oRule && cRule !== oRule) return false;
  const cCat = normalizeEquivText(cand.raw.category), oCat = normalizeEquivText(other.category);
  return !(cCat && oCat && cCat !== oCat);
}

export function deduplicateUnverifiedCandidatesExact(
  candidates: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>,
  deterministicFindings: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<Readonly<UnverifiedCandidateFinding>> {
  const kept: Readonly<UnverifiedCandidateFinding>[] = [];
  for (const cand of candidates) {
    if (deterministicFindings.some((d) => isExactEquivalentFinding(cand, d))) continue;
    if (kept.some((k) => isExactEquivalentFinding(cand, k.raw))) continue;
    kept.push(cand);
  }
  return Object.freeze(kept);
}

function copyObjReplacing(obj: Record<string, unknown>, key: string, replacement?: unknown, omit = false): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (k === key) { if (!omit) copy[k] = replacement; continue; }
    const d = Object.getOwnPropertyDescriptor(obj, k);
    if (d) Object.defineProperty(copy, k, d);
  }
  return copy;
}

/** Getter-safe normalization omitting ONLY `document: undefined` on `validate_findings` anchors. */
function normalizeValidatorAnchorOptionalDocument(rawOutput: unknown): unknown {
  if (!isPlainRecord(rawOutput)) return rawOutput;
  const fDesc = Object.getOwnPropertyDescriptor(rawOutput, 'findings');
  if (!isOwnDataDescriptor(fDesc) || !Array.isArray(fDesc.value)) return rawOutput;
  let changed = false;
  const normalizedFindings = fDesc.value.map((finding: unknown) => {
    if (!isPlainRecord(finding)) return finding;
    const aDesc = Object.getOwnPropertyDescriptor(finding, 'anchors');
    if (!isOwnDataDescriptor(aDesc) || !Array.isArray(aDesc.value)) return finding;
    let anchorChanged = false;
    const normalizedAnchors = aDesc.value.map((anchor: unknown) => {
      if (!isPlainRecord(anchor)) return anchor;
      const docDesc = Object.getOwnPropertyDescriptor(anchor, 'document');
      if (!isOwnDataDescriptor(docDesc) || docDesc.value !== undefined) return anchor;
      anchorChanged = true;
      return copyObjReplacing(anchor, 'document', undefined, true);
    });
    if (!anchorChanged) return finding;
    changed = true;
    return copyObjReplacing(finding, 'anchors', normalizedAnchors);
  });
  return changed ? copyObjReplacing(rawOutput, 'findings', normalizedFindings) : rawOutput;
}

function computeMissingNumericPins(seenByPinNumber: Map<string, ParsedInspectPin>, totalPinCount?: number): string[] | undefined {
  if (totalPinCount === undefined || totalPinCount <= 0 || seenByPinNumber.size >= totalPinCount || seenByPinNumber.size === 0) return undefined;
  const keys = Array.from(seenByPinNumber.keys());
  if (!keys.every((k) => /^[1-9]\d*$/.test(k))) return undefined;
  const missing: string[] = [];
  for (let n = 1; n <= totalPinCount; n++) if (!seenByPinNumber.has(String(n))) missing.push(String(n));
  return missing.length > 0 ? missing.slice(0, 32) : undefined;
}

interface PaginationAnomaly {
  componentUniqueId: string; componentDesignator: string; errorCode: string; pagesFetched: number;
  totalPinCount?: number; uniquePinCount: number; duplicateExactCount: number;
  conflictCount: number; unparseablePinCount: number; missingPinNumbers?: readonly string[];
}

async function paginateInspectComponents(params: {
  outObj: Record<string, unknown>;
  inspectScanId: string;
  registry: UnifiedToolRegistry;
  store: WorkflowStore;
  allowedRoots?: string[];
  authorizedProjectId: string;
  authorizedProjectPath: string;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  signal?: AbortSignal;
  deadline: number;
  maxContextBytes: number;
}): Promise<{ allPinConflicts: InspectPinConflict[]; allPaginationAnomalies: PaginationAnomaly[] }> {
  const { outObj, inspectScanId, registry, store, allowedRoots, authorizedProjectId, authorizedProjectPath, snapshotProvider, signal, deadline, maxContextBytes } = params;
  const initialComponents = Array.isArray(outObj.components) ? (outObj.components as Array<Record<string, unknown>>) : [];
  const allPinConflicts: InspectPinConflict[] = [];
  const allPaginationAnomalies: PaginationAnomaly[] = [];
  if (initialComponents.length === 0) return { allPinConflicts, allPaginationAnomalies };

  let paginationMutated = false;
  const mergedComponents: Array<Record<string, unknown>> = [];

  for (const comp of initialComponents) {
    const hasMore = comp.hasMorePins === true;
    const totalPinCount = isNonNegativeFiniteInteger(comp.totalPinCount) ? comp.totalPinCount
      : isNonNegativeFiniteInteger(comp.pinCount) ? comp.pinCount : undefined;
    const firstPinOffset = typeof comp.pinOffset === 'number' && Number.isInteger(comp.pinOffset) ? comp.pinOffset : 0;
    const firstNextOffset = typeof comp.nextPinOffset === 'number' && Number.isInteger(comp.nextPinOffset) ? comp.nextPinOffset : undefined;
    const compUid = trimString(comp.uniqueId);
    const compDes = trimString(comp.designator);
    const rawPage1Pins = Array.isArray(comp.pins) ? (comp.pins as unknown[]) : [];

    if (!hasMore && rawPage1Pins.length === 0 && !(totalPinCount !== undefined && totalPinCount > 0)) {
      mergedComponents.push(comp);
      continue;
    }

    const mergedPins: string[] = [];
    const seenByPinNumber = new Map<string, ParsedInspectPin>();
    const compConflicts: InspectPinConflict[] = [];
    const unparseablePins: string[] = [];
    let duplicateExactCount = 0;

    const compId = { componentUniqueId: compUid || compDes || 'unknown', componentDesignator: compDes || compUid || 'unknown' };
    const pushAnomaly = (errorCode: string, pagesFetched: number, uniquePinCount: number, missingPinNumbers?: readonly string[]) =>
      allPaginationAnomalies.push({
        ...compId, errorCode, pagesFetched, totalPinCount, uniquePinCount, duplicateExactCount,
        conflictCount: compConflicts.length, unparseablePinCount: unparseablePins.length,
        ...(missingPinNumbers ? { missingPinNumbers } : {}),
      });

    const ingestPagePins = (rawPins: unknown[]) => {
      for (const entry of rawPins) {
        if (typeof entry !== 'string') { unparseablePins.push(String(entry)); continue; }
        const parsed = parseInspectPinString(entry);
        if (!parsed) { unparseablePins.push(entry); continue; }
        const existing = seenByPinNumber.get(parsed.normalizedPinNumber);
        if (!existing) { seenByPinNumber.set(parsed.normalizedPinNumber, parsed); mergedPins.push(parsed.raw); continue; }
        if (existing.pinName === parsed.pinName && existing.net === parsed.net) { duplicateExactCount++; continue; }
        const conflictType: InspectPinConflict['conflictType'] =
          existing.pinName !== parsed.pinName && existing.net !== parsed.net ? 'NAME_AND_NET_MISMATCH'
            : existing.pinName !== parsed.pinName ? 'NAME_MISMATCH' : 'NET_MISMATCH';
        compConflicts.push({
          ...compId, pinNumber: parsed.normalizedPinNumber, conflictType,
          existing: { pinName: existing.pinName, net: existing.net, raw: existing.raw },
          incoming: { pinName: parsed.pinName, net: parsed.net, raw: parsed.raw },
        });
      }
    };
    ingestPagePins(rawPage1Pins);

    if (!hasMore) {
      const uniquePinCount = seenByPinNumber.size;
      const returnedMismatch = typeof comp.returnedPinCount === 'number' && (!Number.isInteger(comp.returnedPinCount) || comp.returnedPinCount !== rawPage1Pins.length);
      const hasMissingPins = totalPinCount !== undefined && uniquePinCount !== totalPinCount;
      const hasDups = duplicateExactCount > 0;
      const hasNonZeroOffset = firstPinOffset !== 0;
      const missingPinNumbers = computeMissingNumericPins(seenByPinNumber, totalPinCount);
      if (compConflicts.length > 0 || unparseablePins.length > 0 || returnedMismatch || hasDups || hasMissingPins || hasNonZeroOffset) {
        if (compConflicts.length > 0) allPinConflicts.push(...compConflicts);
        const errorCode =
          compConflicts.length > 0 ? 'INSPECT_PIN_CONFLICT'
            : unparseablePins.length > 0 ? 'UNPARSEABLE_PIN_NUMBER'
            : returnedMismatch ? 'SINGLE_PAGE_RETURNED_PIN_COUNT_MISMATCH'
            : hasMissingPins && hasDups ? 'SINGLE_PAGE_DUPLICATE_MASKING_MISSING_PIN'
            : hasDups ? 'SINGLE_PAGE_DUPLICATE_PIN'
            : hasNonZeroOffset ? 'SINGLE_PAGE_NONZERO_OFFSET'
            : 'SINGLE_PAGE_TOTAL_PIN_COUNT_MISMATCH';
        pushAnomaly(errorCode, 1, uniquePinCount, missingPinNumbers);
        paginationMutated = true;
        mergedComponents.push({
          ...comp, pins: mergedPins, returnedPinCount: mergedPins.length, uniquePinCount, pinsTruncated: true,
          ...(compConflicts.length > 0 ? { pinConflictCount: compConflicts.length } : {}),
          ...(unparseablePins.length > 0 ? { unparseablePinCount: unparseablePins.length } : {}),
          ...(hasDups ? { duplicatePinCount: duplicateExactCount } : {}),
        });
      } else {
        mergedComponents.push(comp);
      }
      continue;
    }

    let paginationError: string | null = null;
    let paginationAborted = false;
    let pagesFetched = 1;
    let nextOffset: number | null = firstNextOffset ?? null;
    const seenOffsets = new Set<number>([firstPinOffset]);

    if (!inspectScanId || !compUid || totalPinCount === undefined || totalPinCount <= 0) paginationError = 'INVALID_PAGINATION_METADATA';
    else if (firstPinOffset !== 0) paginationError = 'INVALID_INITIAL_PIN_OFFSET';
    else if (nextOffset === null || nextOffset <= 0 || nextOffset >= totalPinCount) paginationError = 'NON_MONOTONIC_OR_INVALID_INITIAL_NEXT_OFFSET';
    else seenOffsets.add(nextOffset);

    while (paginationError === null && nextOffset !== null && pagesFetched < MAX_PIN_PAGINATION_PAGES_PER_COMPONENT) {
      if (signal?.aborted || Date.now() >= deadline) { paginationAborted = true; paginationError = 'PAGINATION_ABORTED_OR_DEADLINE'; break; }
      const requestedOffset = nextOffset;
      const pageOutcome = await registry.dispatch('agent', 'inspect_project', {
        scanId: inspectScanId, componentUniqueId: compUid, ...(compDes ? { componentDesignator: compDes } : {}),
        pinOffset: requestedOffset, pinLimit: MAX_INSPECT_PINS_PER_COMPONENT,
      }, { store, allowedRoots, authorizedProjectId, authorizedProjectPath, snapshotProvider });
      if (!pageOutcome.ok || pageOutcome.rejected || !pageOutcome.output) { paginationError = pageOutcome.error?.code || 'PAGE_DISPATCH_FAILED'; break; }
      const sanPage = sanitizeAndMeasureJsonValue<Record<string, unknown>>(pageOutcome.output, { freeze: false, maxTotalBytes: maxContextBytes });
      if (!sanPage.ok || !sanPage.value || typeof sanPage.value !== 'object') { paginationError = sanPage.ok ? 'INVALID_PAGE_PAYLOAD' : sanPage.code; break; }
      const pageComps = Array.isArray(sanPage.value.components) ? (sanPage.value.components as Array<Record<string, unknown>>) : [];
      if (pageComps.length !== 1) { paginationError = 'INVALID_PAGE_COMPONENT_COUNT'; break; }
      const pc = pageComps[0];
      if (pc.uniqueId !== compUid || (compDes && pc.designator !== compDes)) { paginationError = 'CROSS_COMPONENT_MISMATCH'; break; }
      if (typeof pc.totalPinCount === 'number' && (!Number.isInteger(pc.totalPinCount) || pc.totalPinCount !== totalPinCount)) { paginationError = 'TOTAL_PIN_COUNT_MISMATCH'; break; }
      if (typeof pc.pinOffset !== 'number' || !Number.isInteger(pc.pinOffset) || pc.pinOffset !== requestedOffset) { paginationError = 'PAGE_OFFSET_MISMATCH'; break; }
      if (!Array.isArray(pc.pins) || pc.pins.length === 0) { paginationError = 'EMPTY_OR_MALFORMED_PAGE_PINS'; break; }
      if (typeof pc.returnedPinCount === 'number' && pc.returnedPinCount !== pc.pins.length) { paginationError = 'RETURNED_PIN_COUNT_MISMATCH'; break; }

      ingestPagePins(pc.pins as unknown[]);
      pagesFetched++;
      if (pc.hasMorePins !== true) {
        if (pc.nextPinOffset !== null && pc.nextPinOffset !== undefined) paginationError = 'INCONSISTENT_NEXT_OFFSET_AT_END';
        nextOffset = null;
        break;
      }
      const pcNextOffset = typeof pc.nextPinOffset === 'number' && Number.isInteger(pc.nextPinOffset) ? pc.nextPinOffset : null;
      if (pcNextOffset === null) { paginationError = 'MISSING_NEXT_PIN_OFFSET'; break; }
      if (pcNextOffset <= requestedOffset) { paginationError = 'NON_MONOTONIC_NEXT_PIN_OFFSET'; break; }
      if (seenOffsets.has(pcNextOffset)) { paginationError = 'DUPLICATE_NEXT_PIN_OFFSET'; break; }
      if (totalPinCount !== undefined && pcNextOffset >= totalPinCount) { paginationError = 'NEXT_PIN_OFFSET_OUT_OF_BOUNDS'; break; }
      seenOffsets.add(pcNextOffset);
      nextOffset = pcNextOffset;
    }

    if (paginationError === null && nextOffset !== null && pagesFetched >= MAX_PIN_PAGINATION_PAGES_PER_COMPONENT) {
      paginationError = 'MAX_PAGINATION_PAGES_EXCEEDED';
    }
    const uniquePinCount = seenByPinNumber.size;
    const missingPinNumbers = computeMissingNumericPins(seenByPinNumber, totalPinCount);
    const hasMissingPins = totalPinCount === undefined || uniquePinCount !== totalPinCount;
    const paginationComplete = !paginationAborted && paginationError === null && compConflicts.length === 0 &&
      unparseablePins.length === 0 && nextOffset === null && !hasMissingPins && mergedPins.length === totalPinCount;

    if (compConflicts.length > 0) allPinConflicts.push(...compConflicts);
    if (!paginationComplete) {
      const errorCode = compConflicts.length > 0 ? 'INSPECT_PIN_CONFLICT'
        : paginationError ?? (unparseablePins.length > 0 ? 'UNPARSEABLE_PIN_NUMBER' : 'MISSING_PINS_IN_PAGINATION');
      pushAnomaly(errorCode, pagesFetched, uniquePinCount, missingPinNumbers);
    }
    paginationMutated = true;
    mergedComponents.push({
      ...comp, pins: mergedPins, returnedPinCount: mergedPins.length,
      ...(totalPinCount !== undefined ? { totalPinCount } : {}),
      uniquePinCount, pinOffset: 0, hasMorePins: !paginationComplete, nextPinOffset: paginationComplete ? null : nextOffset,
      pinsTruncated: !paginationComplete, pagesFetched,
      ...(compConflicts.length > 0 ? { pinConflictCount: compConflicts.length } : {}),
      ...(unparseablePins.length > 0 ? { unparseablePinCount: unparseablePins.length } : {}),
    });
  }

  if (paginationMutated) {
    outObj.components = mergedComponents;
    const remPinsTrunc = mergedComponents.filter((c) => c.pinsTruncated === true || (typeof c.pinCount === 'number' && Array.isArray(c.pins) && c.pinCount > c.pins.length)).length;
    if (outObj.truncationDetails && typeof outObj.truncationDetails === 'object' && !Array.isArray(outObj.truncationDetails)) {
      const td: Record<string, unknown> = { ...(outObj.truncationDetails as Record<string, unknown>), componentPinsTruncatedCount: remPinsTrunc };
      if (allPinConflicts.length > 0) td.pinConflictCount = allPinConflicts.length;
      if (allPaginationAnomalies.length > 0) td.paginationAnomalyCount = allPaginationAnomalies.length;
      outObj.truncationDetails = td;
      outObj.truncated = Boolean(
        td.componentsTruncated === true || td.netsTruncated === true || remPinsTrunc > 0 || allPinConflicts.length > 0 ||
        allPaginationAnomalies.length > 0 || (typeof td.netConnectionsTruncatedCount === 'number' && td.netConnectionsTruncatedCount > 0) || td.coverageTruncated === true,
      );
    } else if (allPinConflicts.length > 0 || allPaginationAnomalies.length > 0 || remPinsTrunc > 0) {
      outObj.truncated = true;
    }
  }
  return { allPinConflicts, allPaginationAnomalies };
}

function analyzeInspectCoverage(outObj: Record<string, unknown>) {
  const num = (k: string) => (typeof outObj[k] === 'number' ? (outObj[k] as number) : undefined);
  const totalComponentCount = num('totalComponentCount'), returnedComponentCount = num('returnedComponentCount');
  const totalNetCount = num('totalNetCount'), returnedNetCount = num('returnedNetCount');
  const truncationDetails = isPlainRecord(outObj.truncationDetails) ? outObj.truncationDetails : undefined;
  const coverageObj = isPlainRecord(outObj.coverage) ? outObj.coverage : undefined;
  const covTotals = coverageObj && isPlainRecord(coverageObj.totals) ? coverageObj.totals : undefined;
  const covReturned = coverageObj && isPlainRecord(coverageObj.returned) ? coverageObj.returned : undefined;
  const coverageCountTruncated = Boolean(
    covTotals && covReturned && Object.keys(covTotals).some((k) => typeof covTotals[k] === 'number' && typeof covReturned[k] === 'number' && (covTotals[k] as number) > (covReturned[k] as number)),
  );
  const rawComponents = Array.isArray(outObj.components) ? (outObj.components as Array<Record<string, unknown>>) : [];
  const rawNets = Array.isArray(outObj.nets) ? (outObj.nets as Array<Record<string, unknown>>) : [];

  const componentsTruncated = truncationDetails?.componentsTruncated === true ||
    (totalComponentCount !== undefined && returnedComponentCount !== undefined && totalComponentCount > returnedComponentCount) ||
    (totalComponentCount !== undefined && rawComponents.length > 0 && totalComponentCount > rawComponents.length);
  const netsTruncated = truncationDetails?.netsTruncated === true ||
    (totalNetCount !== undefined && returnedNetCount !== undefined && totalNetCount > returnedNetCount) ||
    (totalNetCount !== undefined && rawNets.length > 0 && totalNetCount > rawNets.length);
  const componentPinsTruncated = (typeof truncationDetails?.componentPinsTruncatedCount === 'number' && truncationDetails.componentPinsTruncatedCount > 0) ||
    rawComponents.some((c) => c.pinsTruncated === true || (typeof c.pinCount === 'number' && Array.isArray(c.pins) && c.pinCount > c.pins.length));
  const netConnectionsTruncated = (typeof truncationDetails?.netConnectionsTruncatedCount === 'number' && truncationDetails.netConnectionsTruncatedCount > 0) ||
    rawNets.some((n) => n.connectionsTruncated === true || (typeof n.pinCount === 'number' && Array.isArray(n.connections) && n.pinCount > n.connections.length));
  const coverageTruncated = truncationDetails?.coverageTruncated === true ||
    (Array.isArray(truncationDetails?.coverageTruncationReasons) && truncationDetails.coverageTruncationReasons.length > 0) ||
    coverageObj?.truncated === true || (Array.isArray(coverageObj?.truncationReasons) && coverageObj.truncationReasons.length > 0) || coverageCountTruncated;

  const truncated = outObj.truncated === true || componentsTruncated || netsTruncated || componentPinsTruncated || netConnectionsTruncated || coverageTruncated;
  const inspectCoverage: InspectCoverageMetadata = {
    truncated,
    ...(totalComponentCount !== undefined ? { totalComponentCount } : {}),
    ...(returnedComponentCount !== undefined ? { returnedComponentCount } : {}),
    ...(totalNetCount !== undefined ? { totalNetCount } : {}),
    ...(returnedNetCount !== undefined ? { returnedNetCount } : {}),
    ...(truncationDetails ? { truncationDetails } : {}),
  };
  return { inspectCoverage, truncated, truncationDetails, componentsTruncated, netsTruncated, componentPinsTruncated, netConnectionsTruncated, coverageTruncated };
}

function sanitizeComponentRefs(raw: unknown): UnmatchedComponentRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Array<Record<string, unknown>>)
    .filter((r) => r && typeof r === 'object' && typeof r.uniqueId === 'string' && typeof r.designator === 'string')
    .map((r) => ({
      uniqueId: r.uniqueId as string, designator: r.designator as string,
      ...(typeof r.partNumber === 'string' && r.partNumber.trim() ? { partNumber: r.partNumber.trim() } : {}),
    }));
}

function sanitizePolicyBreakdown(raw: unknown): ComponentPolicyBreakdownEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Array<Record<string, unknown>>)
    .filter((r) => r && typeof r === 'object' && typeof r.uniqueId === 'string' && typeof r.designator === 'string' && typeof r.requirement === 'string')
    .map((r) => ({
      uniqueId: r.uniqueId as string, designator: r.designator as string,
      ...(typeof r.partNumber === 'string' && r.partNumber.trim() ? { partNumber: r.partNumber.trim() } : {}),
      matched: r.matched === true,
      ...(typeof r.trustLevel === 'string' ? { trustLevel: r.trustLevel as ComponentPolicyBreakdownEntry['trustLevel'] } : {}),
      ...(typeof r.profileId === 'string' && r.profileId.trim() ? { profileId: r.profileId.trim() } : {}),
      ...(typeof r.profileSha256 === 'string' && r.profileSha256.trim() ? { profileSha256: r.profileSha256.trim() } : {}),
      ...(typeof r.approvalId === 'string' && r.approvalId.trim() ? { approvalId: r.approvalId.trim() } : {}),
      requirement: r.requirement as ComponentPolicyBreakdownEntry['requirement'],
      blocking: r.blocking === true,
      reasonCode: typeof r.reasonCode === 'string' ? r.reasonCode : 'UNKNOWN',
      basis: typeof r.basis === 'string' ? r.basis : '',
      affectedRules: Array.isArray(r.affectedRules) ? r.affectedRules.filter((x): x is string => typeof x === 'string') : [],
      ...(Array.isArray(r.coveredRules) ? { coveredRules: r.coveredRules.filter((x): x is string => typeof x === 'string') } : {}),
      ...(Array.isArray(r.missingConstraintRules) ? { missingConstraintRules: r.missingConstraintRules.filter((x): x is string => typeof x === 'string') } : {}),
    }));
}

function extractDatasheetAnalysis(outObj: Record<string, unknown>, stepId: string) {
  const num = (k: string) => (typeof outObj[k] === 'number' ? (outObj[k] as number) : undefined);
  const strArr = (k: string) => (Array.isArray(outObj[k]) ? outObj[k].filter((x): x is string => typeof x === 'string') : undefined);
  const rawFacts = Array.isArray(outObj.facts) ? (outObj.facts as Array<Record<string, unknown>>) : [];
  const rawWarnings = Array.isArray(outObj.warnings) ? (outObj.warnings as string[]) : [];

  const found = typeof outObj.found === 'boolean' ? outObj.found : rawFacts.length > 0;
  const totalFactCount = num('totalFactCount') ?? rawFacts.length, returnedFactCount = num('returnedFactCount') ?? rawFacts.length;
  const totalWarningCount = num('totalWarningCount') ?? rawWarnings.length, returnedWarningCount = num('returnedWarningCount') ?? rawWarnings.length;
  const queriedComponentCount = num('queriedComponentCount'), matchedComponentCount = num('matchedComponentCount');
  const unmatchedComponentCount = num('unmatchedComponentCount') ??
    (queriedComponentCount !== undefined && matchedComponentCount !== undefined ? Math.max(0, queriedComponentCount - matchedComponentCount) : undefined);
  const missingPartNumberComponentCount = num('missingPartNumberComponentCount');

  const listStat = <T>(items: T[] | undefined, totKey: string, retKey: string, truncKey: string) => {
    const total = num(totKey) ?? items?.length, returned = num(retKey) ?? items?.length;
    const truncated = outObj[truncKey] === true || (total !== undefined && returned !== undefined && total > returned);
    return { items, total, returned, truncated, emitTrunc: items !== undefined || outObj[truncKey] !== undefined };
  };
  const partStat = listStat(strArr('unmatchedPartNumbers'), 'totalUnmatchedPartNumberCount', 'returnedUnmatchedPartNumberCount', 'unmatchedPartNumbersTruncated');
  const desStat = listStat(strArr('unmatchedDesignators'), 'totalUnmatchedDesignatorCount', 'returnedUnmatchedDesignatorCount', 'unmatchedDesignatorsTruncated');
  const refStat = listStat(sanitizeComponentRefs(outObj.unmatchedComponentRefs), 'totalUnmatchedComponentRefCount', 'returnedUnmatchedComponentRefCount', 'unmatchedComponentRefsTruncated');

  const factsTruncated = outObj.factsTruncated === true || totalFactCount > returnedFactCount || totalFactCount > rawFacts.length;
  const warningsTruncated = outObj.warningsTruncated === true || totalWarningCount > returnedWarningCount || totalWarningCount > rawWarnings.length;
  const totalQpn = num('totalQueryPartNumberCount'), retQpn = num('returnedQueryPartNumberCount');
  const queryPartNumbersTruncated = outObj.queryPartNumbersTruncated === true || (totalQpn !== undefined && retQpn !== undefined && totalQpn > retQpn);
  const warningTextTruncatedCount = num('warningTextTruncatedCount') ?? 0;

  const isFieldTrunc = (f: Record<string, unknown>, totKey: string, retKey: string, arrKey: string) =>
    (typeof f[totKey] === 'number' && typeof f[retKey] === 'number' && (f[totKey] as number) > (f[retKey] as number)) ||
    (typeof f[totKey] === 'number' && Array.isArray(f[arrKey]) && (f[totKey] as number) > (f[arrKey] as unknown[]).length);
  const nestedFromItems = rawFacts.filter((f) =>
    f.truncated === true || f.sectionsTruncated === true || f.summaryTruncated === true || f.lcscIdsTruncated === true || f.pinRulesTruncated === true ||
    isFieldTrunc(f, 'totalSectionCount', 'returnedSectionCount', 'sections') ||
    isFieldTrunc(f, 'totalPinRuleCount', 'returnedPinRuleCount', 'pinRules') ||
    isFieldTrunc(f, 'totalLcscIdCount', 'returnedLcscIdCount', 'lcscIds'),
  ).length;
  const nestedFactFieldsTruncatedCount = Math.max(num('nestedFactFieldsTruncatedCount') ?? 0, nestedFromItems);

  const truncated = outObj.truncated === true || factsTruncated || warningsTruncated || queryPartNumbersTruncated ||
    partStat.truncated || desStat.truncated || refStat.truncated ||
    warningTextTruncatedCount > 0 || nestedFactFieldsTruncatedCount > 0 || totalFactCount > returnedFactCount || totalWarningCount > returnedWarningCount;

  const sources: DatasheetFactSourceRef[] = rawFacts.map((f) => ({
    partNumber: typeof f.partNumber === 'string' ? f.partNumber : '',
    profileId: typeof f.profileId === 'string' ? f.profileId : '',
    source: typeof f.source === 'string' ? f.source : '',
    section: typeof f.section === 'string' ? f.section : '',
  }));

  const unverifiedProjectProfileCount = num('unverifiedProjectProfileCount'), unverifiedBlockingComponentCount = num('unverifiedBlockingComponentCount');
  const requiredComponentCount = num('requiredComponentCount'), requiredUnmatchedCount = num('requiredUnmatchedCount');
  const optionalUnmatchedCount = num('optionalUnmatchedCount'), notApplicableComponentCount = num('notApplicableComponentCount');
  const unknownComponentCount = num('unknownComponentCount'), rawBlockingUnmatchedCount = num('blockingUnmatchedCount');
  const unknownComponentRefs = sanitizeComponentRefs(outObj.unknownComponentRefs);
  const optionalDisclosures = sanitizePolicyBreakdown(outObj.optionalDisclosures);
  const componentPolicyBreakdown = sanitizePolicyBreakdown(outObj.componentPolicyBreakdown);

  const computedBlockingFromBreakdown = componentPolicyBreakdown?.filter((e) =>
    e.blocking || (!e.matched && (e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN')) ||
    ((e.trustLevel === 'PROJECT_UNVERIFIED' || e.trustLevel === 'INVALID') && (e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN')),
  ).length ?? 0;
  const computedUnverifiedFromBreakdown = componentPolicyBreakdown?.filter((e) =>
    e.trustLevel === 'PROJECT_UNVERIFIED' && (e.blocking || e.requirement === 'REQUIRED' || e.requirement === 'UNKNOWN'),
  ).length ?? 0;
  const effectiveUnverifiedBlockingCount = Math.max(unverifiedBlockingComponentCount ?? 0, computedUnverifiedFromBreakdown);
  const hasTieredPolicy = rawBlockingUnmatchedCount !== undefined || requiredUnmatchedCount !== undefined || unknownComponentCount !== undefined;
  const effectiveBlockingUnmatchedCount = hasTieredPolicy
    ? Math.max(rawBlockingUnmatchedCount ?? 0, (requiredUnmatchedCount ?? 0) + (unknownComponentCount ?? 0), computedBlockingFromBreakdown, effectiveUnverifiedBlockingCount)
    : (unmatchedComponentCount ?? 0);

  const covBag: Record<string, unknown> = {
    found, truncated, totalFactCount, returnedFactCount, totalWarningCount, returnedWarningCount, factsTruncated, warningsTruncated, sources,
  };
  for (const k of ['policyVersion', 'trustModelVersion']) if (typeof outObj[k] === 'string') covBag[k] = outObj[k];
  for (const k of [
    'approvedProjectProfileCount', 'unverifiedProjectProfileCount', 'invalidProjectProfileCount',
    'queriedComponentCount', 'matchedComponentCount', 'unmatchedComponentCount',
    'requiredComponentCount', 'requiredMatchedCount', 'requiredUnmatchedCount',
    'optionalComponentCount', 'optionalMatchedCount', 'optionalUnmatchedCount',
    'notApplicableComponentCount', 'unknownComponentCount', 'nonBlockingUnmatchedCount', 'missingPartNumberComponentCount',
  ]) { const v = num(k); if (v !== undefined) covBag[k] = v; }
  if (unmatchedComponentCount !== undefined && covBag.unmatchedComponentCount === undefined) covBag.unmatchedComponentCount = unmatchedComponentCount;
  for (const k of ['requiredCoverageRatio', 'optionalCoverageRatio']) {
    if (typeof outObj[k] === 'number' || outObj[k] === null) covBag[k] = outObj[k];
  }
  const optPairs: ReadonlyArray<readonly [string, unknown]> = [
    ['unverifiedBlockingComponentCount', unverifiedBlockingComponentCount !== undefined || effectiveUnverifiedBlockingCount > 0 ? effectiveUnverifiedBlockingCount : undefined],
    ['blockingUnmatchedCount', hasTieredPolicy ? effectiveBlockingUnmatchedCount : undefined],
    ['unknownComponentRefs', unknownComponentRefs], ['optionalDisclosures', optionalDisclosures], ['componentPolicyBreakdown', componentPolicyBreakdown],
    ['unmatchedPartNumbers', partStat.items], ['totalUnmatchedPartNumberCount', partStat.total], ['returnedUnmatchedPartNumberCount', partStat.returned],
    ['unmatchedPartNumbersTruncated', partStat.emitTrunc ? partStat.truncated : undefined],
    ['unmatchedDesignators', desStat.items], ['totalUnmatchedDesignatorCount', desStat.total], ['returnedUnmatchedDesignatorCount', desStat.returned],
    ['unmatchedDesignatorsTruncated', desStat.emitTrunc ? desStat.truncated : undefined],
    ['unmatchedComponentRefs', refStat.items], ['totalUnmatchedComponentRefCount', refStat.total], ['returnedUnmatchedComponentRefCount', refStat.returned],
    ['unmatchedComponentRefsTruncated', refStat.emitTrunc ? refStat.truncated : undefined],
    ['queryPartNumbersTruncated', queryPartNumbersTruncated || outObj.queryPartNumbersTruncated !== undefined ? queryPartNumbersTruncated : undefined],
    ['warningTextTruncatedCount', warningTextTruncatedCount > 0 || outObj.warningTextTruncatedCount !== undefined ? warningTextTruncatedCount : undefined],
    ['nestedFactFieldsTruncatedCount', nestedFactFieldsTruncatedCount > 0 || outObj.nestedFactFieldsTruncatedCount !== undefined ? nestedFactFieldsTruncatedCount : undefined],
  ];
  for (const [k, v] of optPairs) if (v !== undefined) covBag[k] = v;
  const datasheetCoverage = covBag as unknown as DatasheetCoverageMetadata;

  const gaps: CoverageGap[] = [];
  const pushGap = (code: CoverageGapCode, message: string, details: Record<string, unknown>) =>
    gaps.push({ code, stepId, toolName: 'query_datasheet', message, details });

  if (totalWarningCount > 0) {
    pushGap('DATASHEET_LOAD_WARNING', `Datasheet loader rejected or warned on ${totalWarningCount} project profile(s) (${rawWarnings.slice(0, 2).join('; ') || 'see datasheetWarnings'}).`, { totalWarningCount, returnedWarningCount });
  }
  if (effectiveUnverifiedBlockingCount > 0) {
    pushGap('DATASHEET_PROFILE_UNVERIFIED', `${effectiveUnverifiedBlockingCount} REQUIRED/UNKNOWN component(s) matched only PROJECT_UNVERIFIED project datasheet profile(s); independent WorkflowStore approval is required to clear blocking coverage.`, {
      unverifiedBlockingComponentCount: effectiveUnverifiedBlockingCount,
      unverifiedProjectProfileCount: unverifiedProjectProfileCount ?? effectiveUnverifiedBlockingCount,
    });
  }
  const requiresAny = !hasTieredPolicy || effectiveBlockingUnmatchedCount > 0 || (requiredComponentCount ?? 0) > 0 || (unknownComponentCount ?? 0) > 0 || (queriedComponentCount ?? 0) === 0;
  if (!found && requiresAny) {
    pushGap('DATASHEET_NOT_FOUND', 'No matching controlled datasheet profile was found for required/unknown project components; datasheet evidence is missing.', {
      totalFactCount, returnedFactCount,
      ...(queriedComponentCount !== undefined ? { queriedComponentCount } : {}),
      ...(unmatchedComponentCount !== undefined ? { unmatchedComponentCount } : {}),
      ...(hasTieredPolicy ? { blockingUnmatchedCount: effectiveBlockingUnmatchedCount } : {}),
      ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
    });
  }
  if (effectiveBlockingUnmatchedCount > 0) {
    const preview = [...(partStat.items ?? []).slice(0, 3), ...(missingPartNumberComponentCount ? [`${missingPartNumberComponentCount} missing partNumber`] : [])].join(', ');
    pushGap('DATASHEET_PARTS_UNMATCHED', `${effectiveBlockingUnmatchedCount} blocking (${unmatchedComponentCount ?? effectiveBlockingUnmatchedCount} total unmatched) of ${queriedComponentCount ?? '?'} queried component(s) lack controlled datasheet profiles (${preview || 'unlisted'}).`, {
      queriedComponentCount, matchedComponentCount, unmatchedComponentCount,
      ...(hasTieredPolicy ? { blockingUnmatchedCount: effectiveBlockingUnmatchedCount, requiredUnmatchedCount, unknownComponentCount, optionalUnmatchedCount, notApplicableComponentCount } : {}),
      ...(missingPartNumberComponentCount !== undefined ? { missingPartNumberComponentCount } : {}),
      unmatchedPartNumbers: partStat.items ?? [], ...(partStat.total !== undefined ? { totalUnmatchedPartNumberCount: partStat.total } : {}),
      unmatchedPartNumbersTruncated: partStat.truncated,
      unmatchedDesignators: desStat.items ?? [], ...(desStat.total !== undefined ? { totalUnmatchedDesignatorCount: desStat.total } : {}),
      unmatchedDesignatorsTruncated: desStat.truncated,
    });
  }
  if (factsTruncated) pushGap('DATASHEET_FACTS_TRUNCATED', `Datasheet facts were truncated (returned ${returnedFactCount} of ${totalFactCount}).`, { totalFactCount, returnedFactCount });
  if (warningsTruncated) pushGap('DATASHEET_WARNINGS_TRUNCATED', `Datasheet warnings were truncated (returned ${returnedWarningCount} of ${totalWarningCount}).`, { totalWarningCount, returnedWarningCount });
  if (truncated) {
    pushGap('DATASHEET_TRUNCATED', `query_datasheet output was truncated (facts=${returnedFactCount}/${totalFactCount}, warnings=${returnedWarningCount}/${totalWarningCount}).`, {
      factsTruncated, warningsTruncated, queryPartNumbersTruncated, unmatchedPartNumbersTruncated: partStat.truncated, warningTextTruncatedCount, nestedFactFieldsTruncatedCount,
    });
  }
  return { rawFacts, rawWarnings, datasheetCoverage, gaps };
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
  const failedSteps: Array<{ stepId: string; status: 'ERROR' | 'DEGRADED'; errorCode?: string; errorMessage?: string }> = [];
  const rejectedSteps: Array<{ stepId: string; errorCode?: string; errorMessage?: string }> = [];
  const haltedSteps: Array<{ stepId: string; errorCode?: string; errorMessage?: string }> = [];
  const unexecutedReviews: string[] = [];
  const failedOrSkippedSteps: Array<{ stepId: string; status: StepExecutionStatus; errorCode?: string; skipReason?: string }> = [];

  const stepErr = (stepId: string, rec?: Readonly<StepExecutionRecord>) => ({
    stepId, ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}), ...(rec?.errorMessage ? { errorMessage: rec.errorMessage } : {}),
  });
  for (const stepId of snapshot.topologicalOrder) {
    const rec = ctx.stepResults.get(stepId);
    const status = rec?.status ?? 'PENDING';
    stepStatuses[stepId] = status;
    if (stepId === 'step_report') continue;
    if (status === 'OK') { completedSteps.push(stepId); continue; }

    failedOrSkippedSteps.push({ stepId, status, ...(rec?.errorCode ? { errorCode: rec.errorCode } : {}), ...(rec?.skipReason ? { skipReason: rec.skipReason } : {}) });
    if (status === 'SKIPPED') {
      skippedSteps.push({ stepId, origin: snapshot.stepsById.get(stepId)?.origin ?? 'deterministic_baseline', ...(rec?.skipReason ? { skipReason: rec.skipReason } : {}) });
      unexecutedReviews.push(`${stepId} (SKIPPED${rec?.skipReason ? `: ${rec.skipReason}` : ''})`);
    } else if (status === 'ERROR' || status === 'DEGRADED') {
      failedSteps.push({ ...stepErr(stepId, rec), status });
    } else if (status === 'REJECTED' || status === 'HALTED') {
      (status === 'REJECTED' ? rejectedSteps : haltedSteps).push(stepErr(stepId, rec));
      unexecutedReviews.push(`${stepId} (${status}${rec?.errorCode ? `: ${rec.errorCode}` : ''})`);
    } else if (status === 'CANCELLED') {
      unexecutedReviews.push(`${stepId} (CANCELLED)`);
    }
  }

  let critical = 0, high = 0, medium = 0, low = 0;
  for (const f of ctx.deterministicFindings) {
    const sev = String(f.severity ?? '').toLowerCase();
    if (sev === 'critical') critical++; else if (sev === 'high') high++; else if (sev === 'medium') medium++; else if (sev === 'low') low++;
  }

  const inspectedComponentCount = ctx.inspectCoverage?.totalComponentCount ?? (typeof ctx.inspectSummary?.totalComponentCount === 'number' ? ctx.inspectSummary.totalComponentCount : undefined);
  const inspectedNetCount = ctx.inspectCoverage?.totalNetCount ?? (typeof ctx.inspectSummary?.totalNetCount === 'number' ? ctx.inspectSummary.totalNetCount : undefined);
  const inspectTruncated = ctx.inspectCoverage?.truncated ?? (typeof ctx.inspectSummary?.truncated === 'boolean' ? ctx.inspectSummary.truncated : undefined);
  const dsCov = ctx.datasheetCoverage;
  const datasheetFactCount = dsCov ? dsCov.returnedFactCount : ctx.datasheetFacts?.length;
  const datasheetWarningCount = dsCov ? dsCov.returnedWarningCount : ctx.datasheetWarnings?.length;

  const overflowDiagnostics = ctx.budgetOverflowDiagnostics ?? [];
  const projectedOverflowGaps: CoverageGap[] = overflowDiagnostics.map((d) => ({
    code: 'CONTEXT_BUDGET_EXCEEDED', stepId: d.stepId, toolName: d.toolName,
    message: `Context budget exceeded while committing "${d.slot}" (${d.requestedBytes}B requested, ${d.remainingBudgetBytes}B remaining, occurrences=${d.overflowCount}).`,
    details: { slot: d.slot, requestedBytes: d.requestedBytes, remainingBudgetBytes: d.remainingBudgetBytes, overflowCount: d.overflowCount },
  }));
  const frozenCoverageGaps = Object.freeze([...ctx.coverageGaps, ...projectedOverflowGaps].map((g) => deepFreezePlain(g)));
  const frozenOverflowDiagnostics = Object.freeze(overflowDiagnostics.map((d) => deepFreezePlain(d)));

  const deterministicFindings = ctx.deterministicFindings;
  const validatedSemanticFindings: ReadonlyArray<VerifiedAuditFinding> = validationCommitState === 'COMMITTED' ? (ctx.validatedFindings ?? Object.freeze([])) : Object.freeze([]);
  const semanticValidationStats = validationCommitState === 'COMMITTED' ? ctx.validatedFindingsMeta : undefined;
  const unverifiedCandidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>> =
    validationCommitState === 'NOT_RUN' && ctx.candidateFindings.length > 0
      ? deduplicateUnverifiedCandidatesExact(ctx.candidateFindings, deterministicFindings)
      : Object.freeze([]);

  const report: DeterministicReportSummary = Object.freeze({
    taskId: ctx.taskId, planId: ctx.planId, planDigest: ctx.planDigest, projectId: ctx.authorizedProjectId,
    ...(ctx.scanId ? { scanId: ctx.scanId } : {}),
    ...(ctx.sourceHash ? { sourceHash: ctx.sourceHash } : {}),
    completeness, deterministicFindingCount: deterministicFindings.length,
    severityCounts: Object.freeze({ critical, high, medium, low }),
    ...(inspectedComponentCount !== undefined ? { inspectedComponentCount } : {}),
    ...(inspectedNetCount !== undefined ? { inspectedNetCount } : {}),
    ...(inspectTruncated !== undefined ? { inspectTruncated } : {}),
    ...(ctx.inspectCoverage ? { inspectCoverage: deepFreezePlain(ctx.inspectCoverage) } : {}),
    ...(dsCov ? {
      datasheetFound: dsCov.found, datasheetTruncated: dsCov.truncated,
      datasheetTotalFactCount: dsCov.totalFactCount, datasheetReturnedFactCount: dsCov.returnedFactCount,
      datasheetTotalWarningCount: dsCov.totalWarningCount, datasheetReturnedWarningCount: dsCov.returnedWarningCount,
      datasheetFactsTruncated: dsCov.factsTruncated, datasheetWarningsTruncated: dsCov.warningsTruncated,
      datasheetCoverage: deepFreezePlain(dsCov),
    } : {}),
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
    deterministicFindings, validatedSemanticFindings, unverifiedCandidateFindings,
    ...(semanticValidationStats ? { semanticValidationStats } : {}),
    validationCommitState, findings: deterministicFindings,
  });

  const parts = [
    `[OhmWatch Deterministic Audit Report] project=${ctx.authorizedProjectId}`,
    `completeness=${completeness}`,
    `scanId=${ctx.scanId ?? 'none'}`,
    `findings=${deterministicFindings.length} (critical=${critical}, high=${high}, medium=${medium}, low=${low})`,
  ];
  if (inspectedComponentCount !== undefined && inspectedNetCount !== undefined) parts.push(`topology=${inspectedComponentCount} components / ${inspectedNetCount} nets`);
  if (dsCov) parts.push(`datasheetFacts=${dsCov.returnedFactCount}/${dsCov.totalFactCount} (found=${dsCov.found})`);
  else if (datasheetFactCount !== undefined) parts.push(`datasheetFacts=${datasheetFactCount}`);
  if (frozenCoverageGaps.length > 0) parts.push(`coverageGaps=${frozenCoverageGaps.map((g) => g.code).join(',')}`);
  if (failedOrSkippedSteps.length > 0) {
    parts.push(`incompleteSteps=${failedOrSkippedSteps.map((s) => `${s.stepId}:${s.status}${s.errorCode ? `(${s.errorCode})` : ''}`).join(',')}`);
  }
  return { report, summaryText: parts.join(' | ') };
}

function makeRejectedResult(params: {
  taskId: string; planId: string; planDigest?: string; authorizedProjectId?: string;
  errorCode: string; errorMessage: string; t0: number; store?: WorkflowStore;
}): PlannedAgentResult {
  const safeMessage = truncateChars(params.errorMessage, MAX_ERROR_MESSAGE_CHARS);
  if (params.store) {
    params.store.appendAudit({
      event: 'PLAN_VALIDATION_FAILED', taskId: params.taskId, planId: params.planId,
      ...(params.planDigest ? { planDigest: params.planDigest } : {}),
      ...(params.authorizedProjectId ? { authorizedProjectId: params.authorizedProjectId } : {}),
      errorCode: params.errorCode, errorMessage: safeMessage,
    });
  }
  return {
    taskId: params.taskId, planId: params.planId,
    ...(params.planDigest ? { planDigest: params.planDigest } : {}),
    ...(params.authorizedProjectId ? { authorizedProjectId: params.authorizedProjectId } : {}),
    state: 'REJECTED', completeness: 'SECURITY_HALTED', deterministicFindingCount: 0,
    durationMs: Date.now() - params.t0,
    summaryText: `Plan execution rejected before running any tool [${params.errorCode}]: ${safeMessage}`,
    topologicalOrder: [], stepResults: {}, degradedReasons: [], errorCode: params.errorCode, errorMessage: safeMessage,
  };
}

export async function executeValidatedPlan(options: ExecuteValidatedPlanOptions): Promise<PlannedAgentResult> {
  const t0 = Date.now();
  const taskId = generateId('task');
  const rawPlanId = trimString(options.plan?.planId) || 'unknown_plan';

  let store: WorkflowStore;
  if (options.store) {
    store = options.store;
  } else {
    let preResolvedProjectPath: string | undefined;
    if (options.envelope && isTrustedPlanEnvelope(options.envelope) && trimString(options.envelope.trustedProjectPath)) {
      try {
        const preTarget = resolveEprj3Target(options.envelope.trustedProjectPath, { allowedRoots: options.allowedRoots });
        preResolvedProjectPath = resolveTrustedProjectPath(preTarget.rootDir, { allowedRoots: options.allowedRoots }).realPath;
      } catch { /* validated below */ }
    }
    try {
      store = preResolvedProjectPath
        ? new WorkflowStore(undefined, { projectPath: preResolvedProjectPath, allowedRoots: options.allowedRoots })
        : new WorkflowStore();
    } catch (err) {
      return makeRejectedResult({
        taskId, planId: rawPlanId,
        ...(preResolvedProjectPath ? { authorizedProjectId: basename(preResolvedProjectPath) } : {}),
        errorCode: 'STATE_DIR_ISOLATION_VIOLATION', errorMessage: err instanceof Error ? err.message : String(err), t0,
      });
    }
  }

  const reject = (errorCode: string, errorMessage: string, extra?: { planId?: string; planDigest?: string; authorizedProjectId?: string; audit?: boolean }) =>
    makeRejectedResult({
      taskId, planId: extra?.planId ?? rawPlanId, planDigest: extra?.planDigest, authorizedProjectId: extra?.authorizedProjectId,
      errorCode, errorMessage, t0, store: extra?.audit === false ? undefined : store,
    });

  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const budgetMs = options.budgetMs ?? DEFAULT_EXECUTOR_BUDGET_MS;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_EXECUTOR_STEP_TIMEOUT_MS;

  const rawOptionsRecord = options as unknown as Record<string, unknown>;
  if (rawOptionsRecord && typeof rawOptionsRecord === 'object' && ('context' in rawOptionsRecord || 'execCtx' in rawOptionsRecord || 'executionContext' in rawOptionsRecord)) {
    return reject('FORBIDDEN_CONTEXT_WRITE', 'External Context injection is strictly forbidden; Executor always constructs its own task-isolated Context.');
  }
  if (!options.envelope) return reject('MISSING_TRUSTED_ENVELOPE', 'Executor requires a TrustedPlanEnvelope minted by buildTrustedPlanEnvelope().');
  if (!isTrustedPlanEnvelope(options.envelope)) return reject('UNTRUSTED_ENVELOPE', 'Rejected forged or plain-object TrustedPlanEnvelope (must come from buildTrustedPlanEnvelope()).');

  const validation = validateExecutionPlan(options.plan, { registry, envelope: options.envelope, maxPlanSteps: options.maxPlanSteps });
  if (!validation.valid) {
    return reject(validation.issues[0]?.code ?? 'PLAN_VALIDATION_FAILED', validation.issues.map((i) => `${i.code}:${i.message}`).join('; '));
  }
  const budgetValidation = validateContextByteBudget(options.maxContextBytes);
  if (!budgetValidation.ok) return reject(budgetValidation.code, budgetValidation.message);

  const planArgsPreflight = validatePlanArgsTemplatesPreflight(options.plan.steps, { maxTotalBytes: budgetValidation.maxContextBytes });
  if (!planArgsPreflight.ok) {
    return reject(planArgsPreflight.code, `Plan argsTemplate preflight rejected at step "${planArgsPreflight.stepId}": ${planArgsPreflight.message}`);
  }

  const snapshot = buildFrozenPlanSnapshot(options.plan, options.envelope, validation.topologicalOrder);
  const preflightError = runPhase2cbPreflight(snapshot, budgetValidation.maxContextBytes);
  if (preflightError) return reject(preflightError.code, preflightError.message, { planId: snapshot.planId, planDigest: snapshot.planDigest });

  let authorizedProjectPath: string;
  let authorizedProjectId: string;
  try {
    const target = resolveEprj3Target(snapshot.envelope.trustedProjectPath, { allowedRoots: options.allowedRoots });
    authorizedProjectPath = resolveTrustedProjectPath(target.rootDir, { allowedRoots: options.allowedRoots }).realPath;
    authorizedProjectId = basename(authorizedProjectPath);
  } catch (err) {
    return reject('POLICY_VIOLATION', err instanceof Error ? err.message : String(err), { planId: snapshot.planId, planDigest: snapshot.planDigest });
  }

  try {
    store.assertIsolatedFromProject(authorizedProjectPath, options.allowedRoots);
  } catch (err) {
    return reject('STATE_DIR_ISOLATION_VIOLATION', err instanceof Error ? err.message : String(err), {
      planId: snapshot.planId, planDigest: snapshot.planDigest, authorizedProjectId, audit: false,
    });
  }

  const deadline = t0 + budgetMs;
  const maxContextBytes = budgetValidation.maxContextBytes;
  const providerAvailable = Boolean(options.provider && typeof options.provider.chat === 'function');
  const execCtx: TrustedExecutionContext = createInternalExecutionContext({
    taskId, planId: snapshot.planId, planDigest: snapshot.planDigest,
    authorizedProjectId, authorizedProjectPath, providerAvailable,
    trustedExplicitFixPlanRequested: snapshot.envelope.trustedExplicitFixPlanRequested === true,
    startedAt: new Date(t0).toISOString(), deadline, maxContextBytes, store, allowedRoots: options.allowedRoots,
  });

  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    const initRes = execCtx.initStepRecord({
      stepId: step.stepId, kind: step.kind, ...(step.toolName ? { toolName: step.toolName } : {}),
      status: 'PENDING', retrySafety: step.retrySafety, attempt: 0, inputReference: null, outputReference: null,
    });
    if (!initRes.ok) {
      return reject(initRes.code, `Failed to initialize step "${step.stepId}" within context byte budget: ${initRes.message}`, { planId: snapshot.planId, planDigest: snapshot.planDigest });
    }
  }

  store.appendAudit({
    event: 'PLAN_EXECUTION_STARTED', taskId, planId: snapshot.planId, planDigest: snapshot.planDigest,
    authorizedProjectId, stepCount: snapshot.topologicalOrder.length, budgetMs, stepTimeoutMs, maxContextBytes,
  });

  const safeUpdateStep = (
    stepId: string,
    updater: (r: StepExecutionRecord) => void,
    fallbackUpdater?: (r: StepExecutionRecord) => void,
  ): Readonly<StepExecutionRecord> => {
    const res = execCtx.tryUpdateStepRecord(stepId, updater);
    if (res.ok) return res.record;
    if (fallbackUpdater) { const fb = execCtx.tryUpdateStepRecord(stepId, fallbackUpdater); if (fb.ok) return fb.record; }
    return execCtx.getStepRecord(stepId)!;
  };

  const setStepError = (stepId: string, errorCode: string, errorMessage: string, opts?: { instantNowIso?: string; sideEffectUncertain?: boolean }) => {
    safeUpdateStep(
      stepId,
      (r) => {
        if (opts?.instantNowIso) { r.startedAt = opts.instantNowIso; r.completedAt = opts.instantNowIso; r.durationMs = 0; }
        r.errorCode = errorCode;
        r.errorMessage = truncateChars(errorMessage, MAX_ERROR_MESSAGE_CHARS);
        if (opts?.sideEffectUncertain !== undefined) r.sideEffectUncertain = opts.sideEffectUncertain;
      },
      (r) => {
        r.errorCode = errorCode;
        if (opts?.sideEffectUncertain !== undefined) r.sideEffectUncertain = opts.sideEffectUncertain;
        delete r.errorMessage; delete r.inputReference; delete r.outputReference;
      },
    );
  };

  const transitionStep = (stepId: string, nextStatus: StepExecutionStatus, reason?: string): void => {
    const cur = execCtx.getStepRecord(stepId);
    if (!cur) throw new Error(`State machine error: unknown stepId "${stepId}".`);
    const prevStatus = cur.status;
    assertValidStepTransition(prevStatus, nextStatus, stepId);

    const applyMinimal = (r: StepExecutionRecord) => {
      r.status = nextStatus;
      delete r.errorMessage; delete r.inputReference; delete r.outputReference; delete r.source; delete r.startedAt;
    };
    let res = execCtx.tryUpdateStepRecord(stepId, (r) => { r.status = nextStatus; });
    if (!res.ok) res = execCtx.tryUpdateStepRecord(stepId, (r) => { r.status = nextStatus; delete r.errorMessage; delete r.inputReference; delete r.outputReference; });
    if (!res.ok) res = execCtx.tryUpdateStepRecord(stepId, applyMinimal);
    if (!res.ok) {
      for (const prevId of snapshot.topologicalOrder) {
        if (prevId !== stepId && execCtx.getStepRecord(prevId)?.errorMessage) {
          execCtx.tryUpdateStepRecord(prevId, (r) => { delete r.errorMessage; });
        }
      }
      res = execCtx.tryUpdateStepRecord(stepId, applyMinimal);
    }
    if (!res.ok) throw new Error(`Context error [${res.code}]: ${res.message}`);
    store.appendAudit({
      event: 'PLAN_STEP_TRANSITION', taskId, planId: snapshot.planId, stepId,
      fromStatus: prevStatus, toStatus: nextStatus, ...(reason ? { reason } : {}), authorizedProjectId,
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
      event: 'PLAN_STEP_AUDIT', taskId, planId: snapshot.planId, stepId: rec.stepId,
      toolName: rec.toolName ?? rec.kind, executionStatus: rec.status,
      startedAt: rec.startedAt, completedAt: rec.completedAt, durationMs: rec.durationMs,
      retrySafety: rec.retrySafety, attempt: rec.attempt,
      inputReference: boundReference(rec.inputReference), outputReference: boundReference(rec.outputReference),
      errorCode: rec.errorCode ?? null,
      errorMessage: rec.errorMessage ? truncateChars(rec.errorMessage, MAX_ERROR_MESSAGE_CHARS) : null,
      authorizedProjectId, ...(rec.sideEffectUncertain ? { sideEffectUncertain: true } : {}),
    });
    if (options.onStepCompleted) {
      try { options.onStepCompleted(deepFreezePlain(rec)); }
      catch (err) {
        store.appendAudit({
          event: 'STEP_CALLBACK_FAILED', taskId, planId: snapshot.planId, stepId: rec.stepId,
          executionStatus: rec.status, errorMessage: truncateChars(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS),
          authorizedProjectId,
        });
      }
    }
  };

  const auditEmergencyDiagnosticFailure = (params: {
    stepId: string; toolName: string; emergencyDiagnosticRecorded?: boolean; errorCode?: string; errorMessage?: string;
  }) => {
    if (params.emergencyDiagnosticRecorded !== false) return;
    try {
      store.appendAudit({
        event: 'EMERGENCY_DIAGNOSTIC_WRITE_FAILED', taskId, planId: snapshot.planId, stepId: params.stepId,
        toolName: params.toolName, errorCode: params.errorCode ?? 'CONTEXT_BUDGET_EXCEEDED',
        errorMessage: truncateChars(params.errorMessage ?? 'Emergency diagnostic reserve unavailable.', MAX_ERROR_MESSAGE_CHARS),
        authorizedProjectId,
      });
    } catch { /* never crash executor */ }
  };

  const terminateStep = (
    stepId: string,
    status: StepExecutionStatus,
    code: string,
    message: string,
    opts?: { instant?: boolean; appendDegraded?: boolean; sideEffectUncertain?: boolean; transitionReason?: string; stepT0?: number },
  ) => {
    if (opts?.stepT0 !== undefined) {
      const doneIso = new Date().toISOString();
      safeUpdateStep(stepId, (r) => { r.completedAt = doneIso; r.durationMs = Date.now() - opts.stepT0!; });
    }
    setStepError(stepId, code, message, {
      instantNowIso: opts?.instant ? new Date().toISOString() : undefined,
      sideEffectUncertain: opts?.sideEffectUncertain,
    });
    if (opts?.appendDegraded) execCtx.appendDegradedReason(`${stepId}: ${code}`);
    transitionStep(stepId, status, opts?.transitionReason ?? code);
    emitStepAudit(stepId);
  };

  const skipStep = (stepId: string, skipReason: string, appendDegraded: boolean) => {
    const nowIso = new Date().toISOString();
    safeUpdateStep(stepId, (r) => { r.startedAt = nowIso; r.completedAt = nowIso; r.durationMs = 0; r.skipReason = skipReason; }, (r) => { r.skipReason = skipReason; });
    if (appendDegraded) execCtx.appendDegradedReason(`${stepId}: ${skipReason}`);
    transitionStep(stepId, 'SKIPPED', skipReason);
    emitStepAudit(stepId);
  };

  const handleCommitFailure = (stepId: string, toolName: string, commitRes: Extract<ContextWriteResult, { readonly ok: false }>, budgetStatus: 'ERROR' | 'DEGRADED') => {
    auditEmergencyDiagnosticFailure({
      stepId, toolName, emergencyDiagnosticRecorded: commitRes.emergencyDiagnosticRecorded,
      errorCode: commitRes.code, errorMessage: commitRes.emergencyDiagnosticError ?? commitRes.message,
    });
    terminateStep(stepId, commitRes.code === 'CONTEXT_BUDGET_EXCEEDED' ? budgetStatus : 'REJECTED', commitRes.code, commitRes.message, {
      appendDegraded: commitRes.code !== 'CONTEXT_BUDGET_EXCEEDED',
    });
  };

  let generatedReport: DeterministicReportSummary | undefined;
  let generatedSummaryText = '';
  const validationState: { commitState: ValidationCommitState } = { commitState: 'NOT_RUN' };

  const isBenignSkip = (r: Readonly<StepExecutionRecord>): boolean => {
    if (r.status !== 'SKIPPED') return false;
    if (snapshot.stepsById.get(r.stepId)?.origin === 'llm_optional') return true;
    return r.stepId === 'step_validate_findings' && r.skipReason === 'NO_CANDIDATE_FINDINGS' && execCtx.getStepRecord('step_semantic_review')?.status === 'OK';
  };

  const runSynthesizeReportStep = (stepId: string) => {
    const priorRecords = snapshot.topologicalOrder.filter((id) => id !== stepId).map((id) => execCtx.getStepRecord(id)!);
    const nonTerminalPrior = priorRecords.find((r) => !isTerminalStepStatus(r.status));
    if (nonTerminalPrior) {
      setStepError(stepId, 'UPSTREAM_NOT_TERMINAL', `step_report refused to synthesize while "${nonTerminalPrior.stepId}" is in non-terminal status "${nonTerminalPrior.status}".`, { instantNowIso: new Date().toISOString() });
      transitionStep(stepId, 'HALTED', `UPSTREAM_NOT_TERMINAL:${nonTerminalPrior.stepId}`);
      const built = buildDeterministicReport(snapshot, execCtx.getSnapshot(), 'PARTIAL_DEGRADED', validationState.commitState);
      generatedReport = built.report; generatedSummaryText = built.summaryText;
      emitStepAudit(stepId);
      return;
    }

    const anyRejected = priorRecords.some((r) => r.status === 'REJECTED');
    const anyCancelled = Boolean(options.signal?.aborted) || priorRecords.some((r) => r.status === 'CANCELLED');
    const scanRec = execCtx.getStepRecord('step_scan');
    const scanSucceeded = scanRec?.status === 'OK';
    const anyRequiredOrFailureIncomplete = priorRecords.some((r) => r.status !== 'OK' && !isBenignSkip(r));

    if (!anyRejected && anyCancelled) {
      setStepError(stepId, 'CANCELLED', 'Execution cancelled before report synthesis.', { instantNowIso: new Date().toISOString() });
      transitionStep(stepId, 'CANCELLED', 'CANCELLED');
      const built = buildDeterministicReport(snapshot, execCtx.getSnapshot(), 'CANCELLED', validationState.commitState);
      generatedReport = built.report; generatedSummaryText = built.summaryText;
      safeUpdateStep(stepId, (r) => {
        r.outputReference = { completeness: 'CANCELLED', deterministicFindingCount: built.report.deterministicFindingCount, incompleteStepCount: built.report.failedOrSkippedSteps.length, coverageGapCount: built.report.coverageGaps.length };
      });
      emitStepAudit(stepId);
      return;
    }
    if (anyRejected && anyCancelled) execCtx.appendDegradedReason(`${stepId}: CANCELLED_AFTER_SECURITY_REJECTION`);

    const snapBefore = execCtx.getSnapshot();
    const stepT0 = Date.now();
    safeUpdateStep(
      stepId,
      (r) => {
        r.startedAt = new Date(stepT0).toISOString(); r.attempt = 1; r.source = 'report_synthesizer';
        r.inputReference = { scanId: snapBefore.scanId ?? null, stepCount: priorRecords.length, coverageGapCount: snapBefore.coverageGaps.length };
      },
      (r) => { r.attempt = 1; r.source = 'report_synthesizer'; },
    );
    transitionStep(stepId, 'RUNNING', 'START_SYNTHESIZE_REPORT');

    const overflowDiags = snapBefore.budgetOverflowDiagnostics ?? [];
    const hasCoverageGaps = snapBefore.coverageGaps.length > 0 || overflowDiags.length > 0;
    const completeness: PlanCompleteness = anyRejected ? 'SECURITY_HALTED'
      : !scanSucceeded || anyRequiredOrFailureIncomplete || hasCoverageGaps || validationState.commitState === 'NOT_COMMITTED'
        ? 'PARTIAL_DEGRADED' : 'COMPLETE';

    if (completeness === 'COMPLETE') {
      transitionStep(stepId, 'OK', 'REPORT_COMPLETE');
    } else if (completeness === 'SECURITY_HALTED' || !scanSucceeded) {
      const errCode = anyRejected ? 'SECURITY_HALTED' : scanRec?.errorCode ?? 'SCAN_FAILED';
      transitionStep(stepId, 'HALTED', errCode);
      setStepError(stepId, errCode, anyRejected
        ? (anyCancelled ? 'Execution halted due to security/policy rejection (cancellation was also observed during execution).' : 'Execution halted due to security/policy rejection.')
        : 'Deterministic baseline scan did not succeed; full audit could not be completed.');
    } else {
      const allGapCodes = [...snapBefore.coverageGaps.map((g) => g.code), ...overflowDiags.map((d) => d.code)];
      transitionStep(stepId, 'DEGRADED', 'PARTIAL_DEGRADED');
      setStepError(stepId, 'PARTIAL_DEGRADED', anyRequiredOrFailureIncomplete && hasCoverageGaps
        ? `Report synthesized with partial results; some steps failed/skipped and evidence coverage has gaps (${allGapCodes.join(', ')}).`
        : hasCoverageGaps
          ? `Report synthesized with partial coverage (${allGapCodes.join(', ')}); tool execution succeeded but evidence coverage is incomplete.`
          : 'Report synthesized with partial results; some downstream steps did not succeed.');
    }

    const built = buildDeterministicReport(snapshot, execCtx.getSnapshot(), completeness, validationState.commitState);
    generatedReport = built.report; generatedSummaryText = built.summaryText;
    safeUpdateStep(
      stepId,
      (r) => {
        r.outputReference = { completeness, deterministicFindingCount: built.report.deterministicFindingCount, incompleteStepCount: built.report.failedOrSkippedSteps.length, coverageGapCount: built.report.coverageGaps.length };
        r.completedAt = new Date().toISOString(); r.durationMs = Date.now() - stepT0;
      },
      (r) => { r.completedAt = new Date().toISOString(); r.durationMs = Date.now() - stepT0; },
    );
    emitStepAudit(stepId);
  };

  const runSemanticReviewStep = async (step: Readonly<PlanStep>) => {
    const stepId = step.stepId;
    if (!(stepId === 'step_semantic_review' && step.locked === true && step.origin === 'deterministic_baseline' && step.allowedTools.length === 0 && step.toolName === undefined)) {
      terminateStep(stepId, 'REJECTED', 'POLICY_VIOLATION', `Untrusted llm_analysis step "${stepId}" denied at runtime.`, { instant: true, appendDegraded: true });
      return;
    }
    const activeProvider = options.provider;
    if (!activeProvider || typeof activeProvider.chat !== 'function') {
      skipStep(stepId, 'PROVIDER_UNAVAILABLE', true);
      return;
    }

    const stepT0 = Date.now();
    safeUpdateStep(stepId, (r) => { r.startedAt = new Date(stepT0).toISOString(); r.attempt = 1; r.source = 'llm_semantic_review'; }, (r) => { r.attempt = 1; r.source = 'llm_semantic_review'; });
    transitionStep(stepId, 'RUNNING', 'START_SEMANTIC_REVIEW');
    const failDegraded = (code: string, msg: string) => terminateStep(stepId, 'DEGRADED', code, msg, { appendDegraded: true, stepT0 });

    const ctxSnapRes = execCtx.tryGetSnapshot();
    if (!ctxSnapRes.ok) { failDegraded(ctxSnapRes.code, ctxSnapRes.message); return; }

    const projection = buildSemanticReviewProjection({ snapshot: ctxSnapRes.snapshot, analysisGoal: snapshot.task, maxPromptBytes: MAX_AGENT_REVIEW_PROMPT_BYTES });
    if (!projection.ok) { failDegraded(projection.code, projection.message); return; }

    const reserveRes = execCtx.reservePromptBudget(projection.utf8Bytes);
    if (!reserveRes.ok) {
      auditEmergencyDiagnosticFailure({ stepId, toolName: 'step_semantic_review', emergencyDiagnosticRecorded: reserveRes.emergencyDiagnosticRecorded, errorCode: reserveRes.code, errorMessage: reserveRes.emergencyDiagnosticError ?? reserveRes.message });
      execCtx.reservePromptBudget(0);
      failDegraded(reserveRes.code, reserveRes.message);
      return;
    }
    safeUpdateStep(stepId, (r) => {
      r.inputReference = { promptVersion: projection.promptVersion, promptHash: projection.promptHash, promptUtf8Bytes: projection.utf8Bytes, messageCount: projection.messages.length };
    });

    let llmRace: StepRaceOutcome<TypedLlmResponse>;
    try {
      const effectiveTimeoutMs = Math.min(stepTimeoutMs, Math.max(1, deadline - Date.now()));
      const lateBase = (reason: StepRaceTerminalReason) => ({
        event: reason === 'aborted' ? 'LLM_SETTLED_AFTER_ABORT' : 'LLM_SETTLED_AFTER_TIMEOUT',
        taskId, planId: snapshot.planId, stepId, authorizedProjectId, terminationReason: reason,
        terminalStatus: execCtx.getStepRecord(stepId)?.status ?? (reason === 'aborted' ? 'CANCELLED' : 'DEGRADED'),
      });
      llmRace = await raceStepOperation<TypedLlmResponse>({
        timeoutMs: effectiveTimeoutMs, externalSignal: options.signal,
        start: (llmSignal) => activeProvider.chat({
          messages: [{ role: projection.messages[0].role, content: projection.messages[0].content }, { role: projection.messages[1].role, content: projection.messages[1].content }],
          signal: llmSignal, timeoutMs: effectiveTimeoutMs, temperature: 0.1, maxTokens: 2048,
        }),
        onLateResolve: (resp, reason) => store.appendAudit({ ...lateBase(reason), lateOk: true, lateFinishReason: resp?.finishReason ?? 'unknown' }),
        onLateReject: (err, reason) => store.appendAudit({ ...lateBase(reason), lateOk: false, lateErrorMessage: truncateChars(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS) }),
      });
    } finally {
      execCtx.reservePromptBudget(0);
    }

    const llmDurationMs = Date.now() - stepT0;
    safeUpdateStep(stepId, (r) => { r.completedAt = new Date().toISOString(); r.durationMs = llmDurationMs; });

    if (llmRace.kind === 'aborted' || options.signal?.aborted) {
      terminateStep(stepId, 'CANCELLED', 'CANCELLED', 'Semantic review cancelled via external AbortSignal.', { transitionReason: 'ABORT_SIGNAL' });
      return;
    }
    if (llmRace.kind === 'timeout') { failDegraded('LLM_TIMEOUT', `Semantic review exceeded timeout (${stepTimeoutMs}ms).`); return; }
    if (llmRace.kind === 'threw') {
      const err = llmRace.error;
      const errCode = err instanceof ProviderError ? (err.code === 'TIMEOUT' ? 'LLM_TIMEOUT' : `PROVIDER_${err.code}`) : 'PROVIDER_ERROR';
      failDegraded(errCode, err instanceof Error ? err.message : String(err));
      return;
    }

    const llmResp = llmRace.value;
    if (!llmResp || typeof llmResp !== 'object') { failDegraded('INVALID_RESPONSE', 'Provider returned empty or non-object response.'); return; }
    if (!Array.isArray(llmResp.toolCalls) || llmResp.toolCalls.length > 0) {
      failDegraded('LLM_TOOL_CALLS_FORBIDDEN', `Model attempted tool calling during read-only semantic review (toolCalls=${Array.isArray(llmResp.toolCalls) ? llmResp.toolCalls.length : 'invalid'}).`);
      return;
    }
    if (llmResp.finishReason !== 'stop') { failDegraded('LLM_INVALID_FINISH_REASON', `Model finishReason "${String(llmResp.finishReason)}" is not "stop" (fail-closed).`); return; }
    if (typeof llmResp.text !== 'string' || Buffer.byteLength(llmResp.text, 'utf8') > MAX_RAW_RESPONSE_BYTES) {
      failDegraded('RESPONSE_TOO_LARGE', `Model response text exceeds MAX_RAW_RESPONSE_BYTES (${MAX_RAW_RESPONSE_BYTES}).`);
      return;
    }

    const parsedResp = parseSemanticReviewResponse(llmResp.text);
    const auditBlocked = (count: number, blockedCandidates: unknown) =>
      store.appendAudit({ event: 'LLM_PROMPT_INJECTION_BLOCKED', taskId, planId: snapshot.planId, stepId, authorizedProjectId, blockedCount: count, blockedCandidates });

    if (!parsedResp.ok) {
      if (parsedResp.code === 'PROMPT_INJECTION_DETECTED') auditBlocked(parsedResp.blockedCount ?? 0, parsedResp.blockedCandidates ?? []);
      failDegraded(parsedResp.code, parsedResp.message);
      return;
    }
    if (parsedResp.blockedPromptInjectionCount > 0) auditBlocked(parsedResp.blockedPromptInjectionCount, parsedResp.blockedPromptInjections);

    const cleanUsage: { inputTokens?: number; outputTokens?: number } = {};
    if (isNonNegativeFiniteInteger(llmResp.usage?.inputTokens)) cleanUsage.inputTokens = llmResp.usage!.inputTokens;
    if (isNonNegativeFiniteInteger(llmResp.usage?.outputTokens)) cleanUsage.outputTokens = llmResp.usage!.outputTokens;
    const configuredModel = trimString(llmResp.modelIdentity?.configuredModel) || activeProvider.id;
    const responseModel = trimString(llmResp.modelIdentity?.responseModel) || configuredModel;
    const provenance: SemanticCandidateProvenance = {
      configuredModel, responseModel, promptVersion: projection.promptVersion, promptHash: projection.promptHash,
      durationMs: typeof llmResp.durationMs === 'number' && Number.isFinite(llmResp.durationMs) && llmResp.durationMs >= 0 ? llmResp.durationMs : llmDurationMs,
      ...(Object.keys(cleanUsage).length > 0 ? { usage: cleanUsage } : {}),
    };
    const wrappedCandidates: UnverifiedCandidateFinding[] = parsedResp.findings.map((raw) => ({
      raw, trustLabel: 'UNVERIFIED', sourceStepId: 'step_semantic_review', provenance,
    }));

    const candCommitRes = execCtx.commitCandidateFindings({
      stepId: 'step_semantic_review', projectId: authorizedProjectId, projectPath: authorizedProjectPath,
      allowedRoots: options.allowedRoots, candidates: wrappedCandidates,
    });
    if (!candCommitRes.ok) {
      auditEmergencyDiagnosticFailure({ stepId, toolName: 'step_semantic_review', emergencyDiagnosticRecorded: candCommitRes.emergencyDiagnosticRecorded, errorCode: candCommitRes.code, errorMessage: candCommitRes.emergencyDiagnosticError ?? candCommitRes.message });
      if (candCommitRes.code === 'CONTEXT_BUDGET_EXCEEDED') failDegraded(candCommitRes.code, candCommitRes.message);
      else terminateStep(stepId, 'REJECTED', candCommitRes.code, candCommitRes.message, { appendDegraded: true });
      return;
    }

    safeUpdateStep(stepId, (r) => {
      r.outputReference = {
        finishReason: 'stop', candidateCount: wrappedCandidates.length,
        blockedPromptInjectionCount: parsedResp.blockedPromptInjectionCount,
        configuredModel, responseModel, promptVersion: projection.promptVersion, promptHash: projection.promptHash,
      };
    });
    transitionStep(stepId, 'OK', 'SEMANTIC_REVIEW_OK');
    emitStepAudit(stepId);
  };

  // 6. Serial topological execution
  for (const stepId of snapshot.topologicalOrder) {
    const step = snapshot.stepsById.get(stepId)!;
    execCtx.setCurrentStepId(stepId);

    if (step.kind === 'synthesize_report') { runSynthesizeReportStep(stepId); continue; }

    if (options.signal?.aborted) {
      terminateStep(stepId, 'CANCELLED', 'CANCELLED', 'Execution cancelled via AbortSignal before step start.', { instant: true, transitionReason: 'ABORT_SIGNAL' });
      continue;
    }
    if (deadline - Date.now() <= 0) {
      terminateStep(stepId, 'HALTED', 'DEADLINE_EXCEEDED', 'Global execution deadline exceeded before step start.', { instant: true, appendDegraded: true });
      continue;
    }

    const stepSnap = execCtx.getSnapshot();
    const depGate = evaluateDagDependencies(step, snapshot.stepsById, stepSnap);
    for (const reason of depGate.propagatedDegradedReasons) execCtx.appendDegradedReason(reason);
    if (!depGate.canProceed && depGate.blockStatus) {
      const reason = depGate.blockReason ?? 'DEPENDENCY_BLOCKED';
      if (depGate.blockStatus === 'SKIPPED') {
        skipStep(stepId, reason, step.origin !== 'llm_optional');
      } else {
        terminateStep(stepId, depGate.blockStatus, reason.split(':')[0], `Dependency gate stopped "${stepId}" (${reason}).`, {
          instant: true, appendDegraded: true, transitionReason: reason,
        });
      }
      continue;
    }

    const condEval = evaluatePlanCondition(step, snapshot.stepsById, stepSnap);
    if (!condEval.matched) {
      if (condEval.rejected) {
        terminateStep(stepId, 'REJECTED', condEval.errorCode ?? 'INVALID_CONDITION', condEval.message ?? `Condition rejected fail-closed for "${stepId}".`, { instant: true, appendDegraded: true });
      } else {
        const skipReason = condEval.skipReason ?? 'CONDITION_NOT_MET';
        const isBenignZeroCand = stepId === 'step_validate_findings' && skipReason === 'NO_CANDIDATE_FINDINGS' && execCtx.getStepRecord('step_semantic_review')?.status === 'OK';
        skipStep(stepId, skipReason, step.origin !== 'llm_optional' && !isBenignZeroCand);
      }
      continue;
    }

    if (step.kind === 'llm_analysis') { await runSemanticReviewStep(step); continue; }

    // Tool step execution
    const toolName = step.toolName!;
    const resolvedArgsRes = execCtx.resolveStepArgs({ step, stepsById: snapshot.stepsById, store, allowedRoots: options.allowedRoots });
    if (!resolvedArgsRes.ok) {
      auditEmergencyDiagnosticFailure({ stepId, toolName, emergencyDiagnosticRecorded: resolvedArgsRes.emergencyDiagnosticRecorded, errorCode: resolvedArgsRes.code, errorMessage: resolvedArgsRes.emergencyDiagnosticError ?? resolvedArgsRes.message });
      terminateStep(stepId, resolvedArgsRes.code === 'CONTEXT_BUDGET_EXCEEDED' ? 'HALTED' : 'REJECTED', resolvedArgsRes.code, resolvedArgsRes.message, {
        instant: true, appendDegraded: resolvedArgsRes.code !== 'CONTEXT_BUDGET_EXCEEDED',
      });
      continue;
    }
    const resolvedArgs = resolvedArgsRes.args;

    const stepT0 = Date.now();
    const stepSource: StepExecutionRecord['source'] =
      toolName === 'query_datasheet' ? 'controlled_datasheet' : toolName === 'validate_findings' ? 'evidence_validator' : 'deterministic_tool';
    safeUpdateStep(
      stepId,
      (r) => { r.startedAt = new Date(stepT0).toISOString(); r.attempt = 1; r.inputReference = summarizeInputArgs(toolName, resolvedArgs); r.source = stepSource; },
      (r) => { r.attempt = 1; r.source = stepSource; },
    );
    transitionStep(stepId, 'RUNNING', `DISPATCH_${toolName.toUpperCase()}`);

    const effectiveTimeoutMs = Math.min(stepTimeoutMs, Math.max(1, deadline - Date.now()));
    const semantics = registry.getToolExecutionSemantics(toolName, 'agent');
    const lateToolBase = (reason: StepRaceTerminalReason) => ({
      event: reason === 'aborted' ? 'TOOL_SETTLED_AFTER_ABORT' : 'TOOL_SETTLED_AFTER_TIMEOUT',
      taskId, planId: snapshot.planId, stepId, toolName, authorizedProjectId, terminationReason: reason,
      terminalStatus: execCtx.getStepRecord(stepId)?.status ?? (reason === 'aborted' ? 'CANCELLED' : 'ERROR'),
    });
    const raceResult = await raceStepOperation<ToolDispatchOutcome>({
      timeoutMs: effectiveTimeoutMs, externalSignal: options.signal,
      start: (stepSignal) => registry.dispatch('agent', toolName, resolvedArgs, {
        store, allowedRoots: options.allowedRoots, authorizedProjectId, authorizedProjectPath,
        trustedPlanFixCapability: undefined, signal: stepSignal, snapshotProvider: options.snapshotProvider,
      }),
      onLateResolve: (out, reason) => store.appendAudit({
        ...lateToolBase(reason), lateOk: out.ok, lateRejected: out.rejected,
        ...(out.scanId ? { lateScanId: out.scanId } : {}), ...(out.error?.code ? { lateErrorCode: out.error.code } : {}),
      }),
      onLateReject: (err, reason) => store.appendAudit({
        ...lateToolBase(reason), lateOk: false, lateErrorMessage: truncateChars(err instanceof Error ? err.message : String(err), MAX_ERROR_MESSAGE_CHARS),
      }),
    });

    safeUpdateStep(stepId, (r) => { r.completedAt = new Date().toISOString(); r.durationMs = Date.now() - stepT0; });
    const uncertain = semantics.businessSideEffect !== 'none';

    if (raceResult.kind === 'timeout') {
      terminateStep(stepId, 'ERROR', 'TOOL_TIMEOUT', `Tool "${toolName}" exceeded timeout (${effectiveTimeoutMs}ms).`, { appendDegraded: true, sideEffectUncertain: uncertain });
      continue;
    }
    if (raceResult.kind === 'aborted') {
      terminateStep(stepId, 'CANCELLED', 'CANCELLED', `Tool "${toolName}" cancelled via AbortSignal.`, { appendDegraded: true, sideEffectUncertain: uncertain, transitionReason: 'ABORT_SIGNAL' });
      continue;
    }
    if (raceResult.kind === 'threw') {
      terminateStep(stepId, 'ERROR', 'EXECUTION_ERROR', raceResult.error instanceof Error ? raceResult.error.message : String(raceResult.error), { appendDegraded: true, sideEffectUncertain: uncertain });
      continue;
    }

    const outcome = raceResult.value;
    safeUpdateStep(stepId, (r) => { r.outputReference = summarizeToolOutput(toolName, outcome); });

    if (!outcome.ok) {
      const errCode = outcome.error?.code ?? (outcome.rejected ? 'POLICY_VIOLATION' : 'EXECUTION_ERROR');
      terminateStep(stepId, outcome.rejected ? 'REJECTED' : 'ERROR', errCode, outcome.error?.message ?? `Tool "${toolName}" failed.`, { appendDegraded: true });
      continue;
    }

    const handleValidationNotCommitted = (errCode: string, errMessage: string, nextStatus: 'DEGRADED' | 'REJECTED') => {
      validationState.commitState = 'NOT_COMMITTED';
      store.appendAudit({
        event: 'VALIDATION_RESULT_NOT_COMMITTED', taskId, planId: snapshot.planId, stepId,
        scanId: execCtx.getSnapshot().scanId ?? null, errorCode: errCode,
        errorMessage: truncateChars(errMessage, MAX_ERROR_MESSAGE_CHARS), authorizedProjectId,
      });
      setStepError(stepId, errCode, errMessage);
      execCtx.appendDegradedReason(`${stepId}: VALIDATION_RESULT_NOT_COMMITTED`);
      transitionStep(stepId, nextStatus, 'VALIDATION_RESULT_NOT_COMMITTED');
      emitStepAudit(stepId);
    };

    const projectCheck = verifyProjectBoundOutcome({ outcome, store, allowedRoots: options.allowedRoots, authorizedProjectId, authorizedProjectPath });
    if (!projectCheck.ok) {
      if (toolName === 'validate_findings') handleValidationNotCommitted(projectCheck.code, projectCheck.message, 'REJECTED');
      else terminateStep(stepId, 'REJECTED', projectCheck.code, projectCheck.message, { appendDegraded: true });
      continue;
    }

    const rawOutputCandidate = outcome.output === undefined ? {} : toolName === 'validate_findings' ? normalizeValidatorAnchorOptionalDocument(outcome.output) : outcome.output;
    const sanitizedRaw = sanitizeAndMeasureJsonValue<Record<string, unknown>>(rawOutputCandidate, { freeze: false, maxTotalBytes: execCtx.maxContextBytes });
    if (!sanitizedRaw.ok) {
      if (sanitizedRaw.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const gapTool: CoverageGap['toolName'] = toolName === 'scan' || toolName === 'inspect_project' || toolName === 'query_datasheet' || toolName === 'validate_findings' ? toolName : 'context_engine';
        const diagRes = execCtx.recordEmergencyBudgetOverflow({
          stepId, toolName: gapTool, slot: toolName === 'validate_findings' ? 'validatedFindings' : toolName,
          requestedBytes: sanitizedRaw.requestedBytes ?? execCtx.maxContextBytes + 1, remainingBudgetBytes: execCtx.remainingNormalBudgetBytes,
        });
        auditEmergencyDiagnosticFailure({ stepId, toolName, emergencyDiagnosticRecorded: diagRes.recorded, errorCode: diagRes.code ?? 'CONTEXT_BUDGET_EXCEEDED', errorMessage: diagRes.message });
        if (toolName === 'validate_findings') { handleValidationNotCommitted(sanitizedRaw.code, sanitizedRaw.message, 'DEGRADED'); continue; }
        setStepError(stepId, sanitizedRaw.code, sanitizedRaw.message);
        execCtx.appendDegradedReason(`${stepId}: CONTEXT_BUDGET_EXCEEDED:${toolName}`);
        transitionStep(stepId, toolName === 'scan' ? 'ERROR' : 'DEGRADED', 'CONTEXT_BUDGET_EXCEEDED');
        emitStepAudit(stepId);
      } else if (toolName === 'validate_findings') {
        handleValidationNotCommitted(sanitizedRaw.code, sanitizedRaw.message, 'REJECTED');
      } else {
        terminateStep(stepId, 'REJECTED', sanitizedRaw.code, sanitizedRaw.message, { appendDegraded: true });
      }
      continue;
    }

    if (!sanitizedRaw.value || typeof sanitizedRaw.value !== 'object' || Array.isArray(sanitizedRaw.value)) {
      if (toolName === 'validate_findings') handleValidationNotCommitted('INVALID_CONTEXT_DATA', 'Tool "validate_findings" returned a non-object output payload.', 'REJECTED');
      else terminateStep(stepId, 'REJECTED', 'INVALID_CONTEXT_DATA', `Tool "${toolName}" returned a non-object output payload.`, { appendDegraded: true });
      continue;
    }

    const outObj = sanitizedRaw.value;

    if (toolName === 'scan') {
      const verifiedScanId = outcome.scanId ?? (typeof outObj.scanId === 'string' ? outObj.scanId : undefined);
      if (!verifiedScanId) {
        terminateStep(stepId, 'ERROR', 'INVALID_TOOL_OUTPUT', 'Tool "scan" succeeded without returning a verified scanId.');
        continue;
      }
      const authHash = trimString(projectCheck.scanRecord?.sourceHash) || undefined;
      if (outObj.sourceHash !== undefined) {
        const toolHash = trimString(outObj.sourceHash);
        if (!toolHash || !authHash || toolHash !== authHash) {
          terminateStep(stepId, 'REJECTED', 'CROSS_PROJECT_DENIED', 'Tool "scan" output sourceHash does not match authoritative WorkflowStore ScanRecord.sourceHash (fail-closed).', { appendDegraded: true });
          continue;
        }
      }
      const commitRes = execCtx.commitScanResult({
        stepId, projectId: authorizedProjectId, projectPath: authorizedProjectPath, store, allowedRoots: options.allowedRoots,
        scanId: verifiedScanId, sourceHash: authHash, deterministicFindings: Array.isArray(outObj.findings) ? outObj.findings : [],
        verifiedScanRecord: projectCheck.scanRecord,
      });
      if (!commitRes.ok) { handleCommitFailure(stepId, 'scan', commitRes, 'ERROR'); continue; }
    } else if (toolName === 'inspect_project') {
      const inspectScanId = trimString(outObj.scanId) || trimString(outcome.scanId);
      const { allPinConflicts, allPaginationAnomalies } = await paginateInspectComponents({
        outObj, inspectScanId, registry, store, allowedRoots: options.allowedRoots,
        authorizedProjectId, authorizedProjectPath, snapshotProvider: options.snapshotProvider,
        signal: options.signal, deadline, maxContextBytes: execCtx.maxContextBytes,
      });
      const cov = analyzeInspectCoverage(outObj);
      const commitRes = execCtx.commitInspectResult({
        stepId, projectId: authorizedProjectId, projectPath: authorizedProjectPath,
        allowedRoots: options.allowedRoots, rawOutput: outObj, inspectCoverage: cov.inspectCoverage,
      });
      if (!commitRes.ok) { handleCommitFailure(stepId, 'inspect_project', commitRes, 'DEGRADED'); continue; }

      if (allPinConflicts.length > 0) {
        store.appendAudit({
          event: 'INSPECT_PIN_CONFLICT', taskId, planId: snapshot.planId, stepId,
          scanId: inspectScanId || null, authorizedProjectId, conflictCount: allPinConflicts.length, conflicts: allPinConflicts.slice(0, 8),
        });
        execCtx.appendCoverageGap({
          code: 'INSPECT_PIN_CONFLICT', stepId, toolName: 'inspect_project',
          message: `Pin pagination detected ${allPinConflicts.length} conflicting pin definition(s) on identical pin numbers (e.g., ${allPinConflicts[0].componentDesignator}#${allPinConflicts[0].pinNumber}: ${allPinConflicts[0].conflictType}).`,
          details: { conflictCount: allPinConflicts.length, conflicts: allPinConflicts.slice(0, 8) },
        });
        execCtx.appendDegradedReason(`${stepId}: INSPECT_PIN_CONFLICT`);
      }
      if (allPaginationAnomalies.length > 0) {
        store.appendAudit({
          event: 'INSPECT_PAGINATION_INTEGRITY_ERROR', taskId, planId: snapshot.planId, stepId,
          scanId: inspectScanId || null, authorizedProjectId, anomalyCount: allPaginationAnomalies.length, anomalies: allPaginationAnomalies.slice(0, 8),
        });
      }
      if (cov.truncated || allPinConflicts.length > 0 || allPaginationAnomalies.length > 0) {
        execCtx.appendCoverageGap({
          code: 'INSPECT_TRUNCATED', stepId, toolName: 'inspect_project',
          message: `inspect_project output was truncated or failed pagination integrity (returned ${cov.inspectCoverage.returnedComponentCount ?? '?'}/${cov.inspectCoverage.totalComponentCount ?? '?'} components, ${cov.inspectCoverage.returnedNetCount ?? '?'}/${cov.inspectCoverage.totalNetCount ?? '?'} nets${allPinConflicts.length > 0 ? `, pinConflicts=${allPinConflicts.length}` : ''}${allPaginationAnomalies.length > 0 ? `, paginationAnomalies=${allPaginationAnomalies.length}` : ''}).`,
          details: {
            ...(cov.truncationDetails ?? {}), componentsTruncated: cov.componentsTruncated, netsTruncated: cov.netsTruncated,
            componentPinsTruncated: cov.componentPinsTruncated, netConnectionsTruncated: cov.netConnectionsTruncated, coverageTruncated: cov.coverageTruncated,
            ...(allPinConflicts.length > 0 ? { pinConflictCount: allPinConflicts.length } : {}),
            ...(allPaginationAnomalies.length > 0 ? { paginationAnomalies: allPaginationAnomalies.slice(0, 8) } : {}),
          },
        });
        execCtx.appendDegradedReason(`${stepId}: INSPECT_TRUNCATED`);
      }
      if (allPinConflicts.length > 0) {
        terminateStep(stepId, 'DEGRADED', 'INSPECT_PIN_CONFLICT', `Pin pagination detected ${allPinConflicts.length} conflicting pin definition(s) on identical pin numbers.`);
        continue;
      }
    } else if (toolName === 'query_datasheet') {
      const ds = extractDatasheetAnalysis(outObj, stepId);
      const commitRes = execCtx.commitDatasheetResult({
        stepId, projectId: authorizedProjectId, projectPath: authorizedProjectPath,
        allowedRoots: options.allowedRoots, facts: ds.rawFacts, warnings: ds.rawWarnings, coverage: ds.datasheetCoverage,
      });
      if (!commitRes.ok) { handleCommitFailure(stepId, 'query_datasheet', commitRes, 'DEGRADED'); continue; }
      for (const gap of ds.gaps) {
        execCtx.appendCoverageGap(gap);
        execCtx.appendDegradedReason(`${stepId}: ${gap.code}`);
      }
    } else if (toolName === 'validate_findings') {
      const outScanId = trimString(outObj.scanId) || trimString(outcome.scanId);
      const rawFindings = outObj.findings;
      if (
        !outScanId || !Array.isArray(rawFindings) ||
        !isNonNegativeFiniteInteger(outObj.rawItemCount) || !isNonNegativeFiniteInteger(outObj.validatedCount) ||
        !isNonNegativeFiniteInteger(outObj.hallucinationDroppedCount) || !isNonNegativeFiniteInteger(outObj.unrelatedNetDroppedCount) ||
        !isNonNegativeFiniteInteger(outObj.duplicateDroppedCount)
      ) {
        handleValidationNotCommitted('INVALID_CONTEXT_DATA', 'Tool "validate_findings" output failed schema validation (missing scanId, findings array, or integer stats).', 'DEGRADED');
        continue;
      }
      const { rawItemCount, validatedCount, hallucinationDroppedCount, unrelatedNetDroppedCount, duplicateDroppedCount } = outObj;
      if (validatedCount !== rawFindings.length || validatedCount + hallucinationDroppedCount + duplicateDroppedCount !== rawItemCount || unrelatedNetDroppedCount > hallucinationDroppedCount) {
        handleValidationNotCommitted('INVALID_CONTEXT_DATA', `Tool "validate_findings" stats conservation failed (raw=${rawItemCount}, validated=${validatedCount}, hallucination=${hallucinationDroppedCount}, unrelatedNet=${unrelatedNetDroppedCount}, duplicate=${duplicateDroppedCount}).`, 'DEGRADED');
        continue;
      }
      const valCommitRes = execCtx.commitValidatedFindings({
        stepId: 'step_validate_findings', projectId: authorizedProjectId, projectPath: authorizedProjectPath,
        store, allowedRoots: options.allowedRoots, scanId: outScanId,
        findings: rawFindings as ReadonlyArray<Readonly<VerifiedAuditFinding>>,
        stats: { rawItemCount, validatedCount, hallucinationDroppedCount, unrelatedNetDroppedCount, duplicateDroppedCount },
      });
      if (!valCommitRes.ok) {
        auditEmergencyDiagnosticFailure({ stepId, toolName: 'validate_findings', emergencyDiagnosticRecorded: valCommitRes.emergencyDiagnosticRecorded, errorCode: valCommitRes.code, errorMessage: valCommitRes.emergencyDiagnosticError ?? valCommitRes.message });
        handleValidationNotCommitted(valCommitRes.code, valCommitRes.message, valCommitRes.code === 'CONTEXT_BUDGET_EXCEEDED' || valCommitRes.code === 'INVALID_CONTEXT_DATA' ? 'DEGRADED' : 'REJECTED');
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
  for (const [id, r] of finalSnap.stepResults.entries()) { stepResultsObj[id] = { ...r }; stepStatusSummary[id] = r.status; }

  const allRecords = Array.from(finalSnap.stepResults.values());
  const anyRejected = allRecords.some((r) => r.status === 'REJECTED');
  const anyCancelled = allRecords.some((r) => r.status === 'CANCELLED');
  const scanOk = finalSnap.stepResults.get('step_scan')?.status === 'OK';
  const reportStatus = finalSnap.stepResults.get('step_report')?.status;

  let finalState: ExecutorRunState;
  let completeness: PlanCompleteness;
  let finalErrorCode: string | undefined;
  let finalErrorMessage: string | undefined;

  if (anyRejected) {
    finalState = 'REJECTED'; completeness = 'SECURITY_HALTED';
    const rej = allRecords.find((r) => r.status === 'REJECTED');
    finalErrorCode = rej?.errorCode ?? 'POLICY_VIOLATION';
    finalErrorMessage = rej?.errorMessage ?? 'Step rejected by security policy.';
  } else if (anyCancelled) {
    finalState = 'CANCELLED'; completeness = 'CANCELLED';
    finalErrorCode = 'CANCELLED'; finalErrorMessage = 'Planned execution cancelled.';
  } else if (!scanOk) {
    finalState = 'FAILED'; completeness = 'PARTIAL_DEGRADED';
    const scanStep = finalSnap.stepResults.get('step_scan');
    finalErrorCode = scanStep?.errorCode ?? 'SCAN_FAILED';
    finalErrorMessage = scanStep?.errorMessage ?? 'Deterministic baseline scan failed.';
  } else if (
    reportStatus === 'DEGRADED' || validationState.commitState === 'NOT_COMMITTED' ||
    finalSnap.coverageGaps.length > 0 || (finalSnap.budgetOverflowDiagnostics?.length ?? 0) > 0 ||
    allRecords.some((r) => (r.stepId === 'step_report' ? r.status !== 'OK' : r.status !== 'OK' && !isBenignSkip(r)))
  ) {
    finalState = 'DEGRADED'; completeness = 'PARTIAL_DEGRADED';
  } else {
    finalState = 'SUCCEEDED'; completeness = 'COMPLETE';
  }

  const durationMs = Date.now() - t0;
  store.appendAudit({
    event: 'PLAN_EXECUTION_COMPLETED', taskId, planId: snapshot.planId, planDigest: snapshot.planDigest,
    authorizedProjectId, finalState, completeness, durationMs,
    ...(finalSnap.scanId ? { scanId: finalSnap.scanId } : {}),
    contextEstimatedBytes: contextBudget.estimatedBytes, contextMaxBytes: contextBudget.maxContextBytes, stepStatusSummary,
  });

  return {
    taskId, planId: snapshot.planId, planDigest: snapshot.planDigest, authorizedProjectId, authorizedProjectPath,
    state: finalState, completeness, ...(finalSnap.scanId ? { scanId: finalSnap.scanId } : {}),
    deterministicFindingCount: finalSnap.deterministicFindings.length, durationMs,
    summaryText: generatedSummaryText || `Planned execution finished with state=${finalState}.`,
    ...(generatedReport ? { report: generatedReport } : {}),
    topologicalOrder: snapshot.topologicalOrder, stepResults: stepResultsObj,
    degradedReasons: [...finalSnap.degradedReasons], contextBudget,
    ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
    ...(finalErrorMessage ? { errorMessage: finalErrorMessage } : {}),
  };
}

export async function runPlannedAgent(options: RunPlannedAgentOptions): Promise<PlannedAgentResult> {
  const registry = options.registry ?? DEFAULT_TOOL_REGISTRY;
  const enableAiReview = options.enableAiReview ?? false;
  const envelope = buildTrustedPlanEnvelope({
    task: options.task, projectPath: options.projectPath,
    explicitFixPlanRequested: options.explicitFixPlanRequested, enableAiReview, registry,
  });
  const plan = await createExecutionPlan({
    task: options.task, projectPath: options.projectPath,
    explicitFixPlanRequested: envelope.trustedExplicitFixPlanRequested, enableAiReview,
    registry, maxPlanSteps: options.maxPlanSteps, signal: options.signal,
  });
  return executeValidatedPlan({
    plan, envelope, store: options.store, registry, provider: options.provider,
    allowedRoots: options.allowedRoots, budgetMs: options.budgetMs, stepTimeoutMs: options.stepTimeoutMs,
    maxPlanSteps: options.maxPlanSteps, maxContextBytes: options.maxContextBytes, signal: options.signal,
    snapshotProvider: options.snapshotProvider, onStepCompleted: options.onStepCompleted,
  });
}
