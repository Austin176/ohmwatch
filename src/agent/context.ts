// SPDX-License-Identifier: AGPL-3.0-only
import { basename } from 'node:path';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { MAX_FINDINGS_PER_RESPONSE, type VerifiedAuditFinding } from '../evidence/schema.ts';
import { WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath, sameCanonicalPath } from '../security/pathGuard.ts';
import { isStepAncestor, type PlanStep, type PlanStepKind, type StepExecutionStatus } from './planner.ts';
import {
  DANGEROUS_KEY_NAMES,
  inspectOwnDataProperty,
  isNonEmptyString,
  isNonNegativeFiniteInteger,
  isOwnDataDescriptor,
  isStrictPlainObject,
  trimString,
} from './safeJson.ts';
import type {
  CommitCandidateFindingsParams,
  CommitValidatedFindingsParams,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
} from './semanticTypes.ts';
import type { ToolRetrySafety } from './types.ts';

export { isNonEmptyString, isNonNegativeFiniteInteger };
export type {
  CommitCandidateFindingsParams,
  CommitValidatedFindingsParams,
  RawSemanticCandidateInput,
  SemanticCandidateProvenance,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
} from './semanticTypes.ts';

export const DEFAULT_MAX_CONTEXT_BYTES = 512 * 1024;
export const HARD_MAX_CONTEXT_BYTES = 2 * 1024 * 1024;
export const MAX_CONTEXT_TRAVERSAL_DEPTH = 32;
export const MAX_CONTEXT_TRAVERSAL_NODES = 10_000;
export const MAX_CONTEXT_STRING_BYTES = 256 * 1024;
export const MIN_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES = 256;
export const MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES = 1024;
export const DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES = 1024;
export const DEFAULT_DIAGNOSTIC_RESERVE_BYTES = DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES;
export const MAX_EMERGENCY_DIAGNOSTIC_RECORDS = 4;

const INTERNAL_ALLOWED_CONTEXT_REF_PATHS: ReadonlySet<string> = new Set(['$context.scanId']);
const EMERGENCY_DIAGNOSTIC_SLOT: ContextSlotName = 'budgetOverflowDiagnostics';

export const isAllowedContextRefPath = (refPath: string): boolean =>
  typeof refPath === 'string' && INTERNAL_ALLOWED_CONTEXT_REF_PATHS.has(refPath);
export const listAllowedContextRefPaths = (): readonly string[] =>
  Object.freeze(Array.from(INTERNAL_ALLOWED_CONTEXT_REF_PATHS));

export type CoverageGapCode =
  | 'INSPECT_TRUNCATED' | 'INSPECT_PIN_CONFLICT' | 'DATASHEET_NOT_FOUND' | 'DATASHEET_PARTS_UNMATCHED'
  | 'DATASHEET_PROFILE_UNVERIFIED' | 'DATASHEET_LOAD_WARNING' | 'DATASHEET_TRUNCATED'
  | 'DATASHEET_FACTS_TRUNCATED' | 'DATASHEET_WARNINGS_TRUNCATED' | 'CONTEXT_BUDGET_EXCEEDED';

export interface CoverageGap {
  readonly code: CoverageGapCode;
  readonly stepId: string;
  readonly toolName: 'inspect_project' | 'query_datasheet' | 'scan' | 'validate_findings' | 'context_engine';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BudgetOverflowDiagnostic {
  readonly code: 'CONTEXT_BUDGET_EXCEEDED';
  readonly stepId: string;
  readonly toolName: CoverageGap['toolName'];
  readonly slot: string;
  readonly requestedBytes: number;
  readonly remainingBudgetBytes: number;
  readonly overflowCount: number;
}

export interface EmergencyDiagnosticWriteResult {
  readonly recorded: boolean;
  readonly code?: ContextWriteErrorCode;
  readonly message?: string;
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
  readonly partNumber: string; readonly profileId: string; readonly source: string; readonly section: string;
}

export interface UnmatchedComponentRef {
  readonly uniqueId: string; readonly designator: string; readonly partNumber?: string;
}

export interface ComponentPolicyBreakdownEntry {
  readonly uniqueId: string; readonly designator: string; readonly partNumber?: string;
  readonly matched: boolean;
  readonly trustLevel?: 'BUILTIN_VERIFIED' | 'PROJECT_APPROVED' | 'PROJECT_UNVERIFIED' | 'INVALID';
  readonly profileId?: string; readonly profileSha256?: string; readonly approvalId?: string;
  readonly requirement: 'REQUIRED' | 'OPTIONAL' | 'NOT_APPLICABLE' | 'UNKNOWN';
  readonly blocking: boolean; readonly reasonCode: string; readonly basis: string;
  readonly affectedRules: readonly string[];
  readonly coveredRules?: readonly string[];
  readonly missingConstraintRules?: readonly string[];
}

export interface DatasheetCoverageMetadata {
  readonly found: boolean; readonly truncated: boolean;
  readonly policyVersion?: string; readonly trustModelVersion?: string;
  readonly approvedProjectProfileCount?: number; readonly unverifiedProjectProfileCount?: number;
  readonly invalidProjectProfileCount?: number; readonly unverifiedBlockingComponentCount?: number;
  readonly queriedComponentCount?: number; readonly matchedComponentCount?: number; readonly unmatchedComponentCount?: number;
  readonly requiredComponentCount?: number; readonly requiredMatchedCount?: number; readonly requiredUnmatchedCount?: number;
  readonly optionalComponentCount?: number; readonly optionalMatchedCount?: number; readonly optionalUnmatchedCount?: number;
  readonly notApplicableComponentCount?: number; readonly unknownComponentCount?: number;
  readonly blockingUnmatchedCount?: number; readonly nonBlockingUnmatchedCount?: number;
  readonly requiredCoverageRatio?: number | null; readonly optionalCoverageRatio?: number | null;
  readonly unknownComponentRefs?: readonly UnmatchedComponentRef[];
  readonly optionalDisclosures?: readonly ComponentPolicyBreakdownEntry[];
  readonly componentPolicyBreakdown?: readonly ComponentPolicyBreakdownEntry[];
  readonly missingPartNumberComponentCount?: number;
  readonly unmatchedPartNumbers?: readonly string[];
  readonly totalUnmatchedPartNumberCount?: number; readonly returnedUnmatchedPartNumberCount?: number; readonly unmatchedPartNumbersTruncated?: boolean;
  readonly unmatchedDesignators?: readonly string[];
  readonly totalUnmatchedDesignatorCount?: number; readonly returnedUnmatchedDesignatorCount?: number; readonly unmatchedDesignatorsTruncated?: boolean;
  readonly unmatchedComponentRefs?: readonly UnmatchedComponentRef[];
  readonly totalUnmatchedComponentRefCount?: number; readonly returnedUnmatchedComponentRefCount?: number; readonly unmatchedComponentRefsTruncated?: boolean;
  readonly totalFactCount: number; readonly returnedFactCount: number;
  readonly totalWarningCount: number; readonly returnedWarningCount: number;
  readonly factsTruncated: boolean; readonly warningsTruncated: boolean;
  readonly queryPartNumbersTruncated?: boolean; readonly warningTextTruncatedCount?: number;
  readonly nestedFactFieldsTruncatedCount?: number;
  readonly sources: readonly DatasheetFactSourceRef[];
}

export interface StepExecutionRecord {
  readonly stepId: string; readonly kind: PlanStepKind; readonly toolName?: string;
  status: StepExecutionStatus;
  startedAt?: string; completedAt?: string; durationMs?: number;
  readonly retrySafety: ToolRetrySafety; attempt: number;
  inputReference?: Record<string, unknown> | null;
  outputReference?: Record<string, unknown> | null;
  output?: unknown;
  source?: 'deterministic_tool' | 'controlled_datasheet' | 'llm_semantic_review' | 'evidence_validator' | 'report_synthesizer';
  errorCode?: string; errorMessage?: string; skipReason?: string; sideEffectUncertain?: boolean;
}

export interface PlanExecutionContext {
  readonly taskId: string; readonly planId: string; readonly planDigest: string;
  readonly authorizedProjectId: string; readonly authorizedProjectPath: string;
  readonly providerAvailable: boolean; readonly trustedExplicitFixPlanRequested: boolean;
  readonly startedAt: string; readonly deadline: number; readonly maxContextBytes: number;
  readonly estimatedBytes?: number; currentStepId?: string;
  scanId?: string; scanVerified: boolean; sourceHash?: string;
  deterministicFindings: ReadonlyArray<Record<string, unknown>>;
  candidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
  validatedFindings?: ReadonlyArray<VerifiedAuditFinding>;
  validatedFindingsMeta?: Readonly<ValidatedFindingsMetadata>;
  inspectSummary?: Record<string, unknown>; inspectCoverage?: InspectCoverageMetadata;
  datasheetFacts?: ReadonlyArray<Record<string, unknown>>;
  datasheetWarnings?: ReadonlyArray<string>;
  datasheetCoverage?: DatasheetCoverageMetadata;
  readonly coverageGaps: readonly CoverageGap[];
  readonly budgetOverflowDiagnostics?: readonly BudgetOverflowDiagnostic[];
  readonly stepResults: ReadonlyMap<string, Readonly<StepExecutionRecord>>;
  readonly degradedReasons: readonly string[];
}

export type ContextSlotName =
  | 'scanMeta' | 'deterministicFindings' | 'candidateFindings' | 'validatedFindings' | 'validatedFindingsMeta'
  | 'inspectSummary' | 'inspectCoverage' | 'datasheetFacts' | 'datasheetWarnings' | 'datasheetCoverage'
  | 'coverageGaps' | 'budgetOverflowDiagnostics' | 'stepResults' | 'resolvedArgs' | 'degradedReasons' | 'promptReserved';

export interface ContextBudgetSummary {
  readonly maxContextBytes: number;
  readonly emergencyDiagnosticReserveBytes: number;
  readonly emergencyDiagnosticGuaranteed: boolean;
  readonly diagnosticReserveBytes: number;
  readonly estimatedBytes: number;
  readonly remainingBudgetBytes: number;
  readonly remainingNormalBudgetBytes: number;
  readonly remainingDataBudgetBytes: number;
  readonly remainingEmergencyDiagnosticBytes: number;
  readonly slotBytes: Readonly<Record<string, number>>;
}

export type ContextWriteErrorCode =
  | 'CONTEXT_BUDGET_EXCEEDED' | 'INVALID_CONTEXT_DATA' | 'CROSS_PROJECT_DENIED'
  | 'FORBIDDEN_CONTEXT_WRITE' | 'CONTEXT_SERIALIZATION_ERROR';

export type ContextWriteResult =
  | { readonly ok: true; readonly estimatedBytes: number; readonly remainingBudgetBytes: number }
  | {
      readonly ok: false; readonly code: ContextWriteErrorCode; readonly slot?: string;
      readonly requestedBytes?: number; readonly remainingBudgetBytes?: number;
      readonly emergencyDiagnosticRecorded?: boolean; readonly emergencyDiagnosticError?: string;
      readonly message: string;
    };

export type ContextBudgetValidationResult =
  | { readonly ok: true; readonly maxContextBytes: number }
  | { readonly ok: false; readonly code: 'INVALID_CONTEXT_BUDGET'; readonly message: string };

export type ResolveStepArgsResult =
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | {
      readonly ok: false; readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly emergencyDiagnosticRecorded?: boolean; readonly emergencyDiagnosticError?: string;
      readonly message: string;
    };

export type ContextSnapshotResult =
  | { readonly ok: true; readonly snapshot: Readonly<PlanExecutionContext> }
  | { readonly ok: false; readonly code: 'CONTEXT_SNAPSHOT_FAILED'; readonly message: string };

export type PlanArgsTemplatesPreflightResult =
  | { readonly ok: true; readonly totalUtf8Bytes: number; readonly totalNodes: number }
  | {
      readonly ok: false; readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly stepId: string; readonly requestedBytes?: number; readonly message: string;
    };

export interface JsonSanitizeOptions {
  maxDepth?: number; maxNodes?: number; maxStringBytes?: number; maxTotalBytes?: number; freeze?: boolean;
}

export type JsonSanitizeResult<T = unknown> =
  | { readonly ok: true; readonly value: T; readonly utf8Bytes: number; readonly nodeCount: number }
  | {
      readonly ok: false; readonly code: 'INVALID_CONTEXT_DATA' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly requestedBytes?: number; readonly message: string;
    };

const BOUNDED_INSPECT_SUMMARY_KEYS = new Set(
  'scanId projectId sourceHash totalComponentCount totalNetCount returnedComponentCount returnedNetCount truncated truncationDetails pcbDrcState schDrcPassed coverage components nets'.split(' '),
);
const FORBIDDEN_CANDIDATE_FORGED_FIELDS = new Set(
  'validationLevel evidenceStatus anchors autoFixable reviewStatus verified confirmed'.split(' '),
);
const ALLOWED_CANDIDATE_WRAPPER_KEYS = new Set('raw trustLabel sourceStepId provenance'.split(' '));
const ALLOWED_RAW_CANDIDATE_KEYS = new Set('ruleId category severity title designators nets evidence suggestion document'.split(' '));
const ALLOWED_PROVENANCE_KEYS = new Set('configuredModel responseModel promptVersion promptHash durationMs usage'.split(' '));
const ALLOWED_PROVENANCE_USAGE_KEYS = new Set(['inputTokens', 'outputTokens']);
const ALLOWED_DOCUMENT_REF_KEYS = new Set('partNumber revision url section parameter'.split(' '));
const ALLOWED_VALIDATED_STATS_KEYS = new Set(
  'rawItemCount validatedCount hallucinationDroppedCount unrelatedNetDroppedCount duplicateDroppedCount'.split(' '),
);
const VALID_FINDING_CATEGORIES = new Set(['electrical', 'protocol', 'derating', 'dfm']);
const VALID_RAW_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const VALID_VALIDATED_SEVERITIES = new Set(['medium', 'low']);
const VALID_VALIDATED_LEVELS = new Set(['L3', 'L4']);
const OPTIONAL_ANCHOR_KEYS_OMIT_UNDEFINED = new Set(['pinId', 'netId', 'document']);
const OPTIONAL_FINDING_KEYS_OMIT_UNDEFINED = new Set(
  'datasheetUrl reviewStatus relatedParts objectTypes truncated aggregate componentIds'.split(' '),
);

function failWrite<C extends ContextWriteErrorCode>(
  code: C,
  slot: string,
  message: string,
  extra?: {
    requestedBytes?: number; remainingBudgetBytes?: number;
    emergencyDiagnosticRecorded?: boolean; emergencyDiagnosticError?: string;
  },
) {
  return { ok: false as const, code, slot, message, ...extra };
}

function checkObjectKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  forbidden?: ReadonlySet<string>,
): { ok: true } | { ok: false; code: 'INVALID_CONTEXT_DATA' | 'FORBIDDEN_CONTEXT_WRITE'; message: string } {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (forbidden?.has(key)) return { ok: false, code: 'FORBIDDEN_CONTEXT_WRITE', message: `${label} contains forbidden forged field "${key}".` };
    if (!allowed.has(key)) return { ok: false, code: 'INVALID_CONTEXT_DATA', message: `${label} contains unsupported property "${key}".` };
  }
  return { ok: true };
}

function validateDocumentRefObject(
  doc: unknown,
  label: string,
): { ok: true } | { ok: false; code: 'INVALID_CONTEXT_DATA' | 'FORBIDDEN_CONTEXT_WRITE'; message: string } {
  if (!isStrictPlainObject(doc)) return { ok: false, code: 'INVALID_CONTEXT_DATA', message: `${label} must be a plain object.` };
  const keyCheck = checkObjectKeys(doc, ALLOWED_DOCUMENT_REF_KEYS, label, FORBIDDEN_CANDIDATE_FORGED_FIELDS);
  if (!keyCheck.ok) return keyCheck;
  if (!isNonEmptyString(doc.partNumber) || !isNonEmptyString(doc.section)) {
    return { ok: false, code: 'INVALID_CONTEXT_DATA', message: `${label} requires non-empty string partNumber and section.` };
  }
  for (const optKey of ['revision', 'url', 'parameter'] as const) {
    if (doc[optKey] !== undefined && typeof doc[optKey] !== 'string') {
      return { ok: false, code: 'INVALID_CONTEXT_DATA', message: `${label}.${optKey} must be a string.` };
    }
  }
  return { ok: true };
}

function copyStrictPlainProps(
  obj: unknown,
  label: string,
  omitUndefinedKeys: ReadonlySet<string>,
  transformProp?: (key: string, val: unknown) => { ok: true; value: unknown } | { ok: false; message: string },
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  if (!isStrictPlainObject(obj)) return { ok: false, message: `${label} must be a plain object.` };
  if (Object.getOwnPropertySymbols(obj).length > 0) return { ok: false, message: `${label} contains forbidden Symbol property.` };
  const out: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (DANGEROUS_KEY_NAMES.has(key)) return { ok: false, message: `${label} contains dangerous property "${key}".` };
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!isOwnDataDescriptor(desc)) return { ok: false, message: `${label}.${key} has forbidden accessor getter/setter.` };
    if (!desc.enumerable) return { ok: false, message: `${label}.${key} is non-enumerable.` };
    if (desc.value === undefined && omitUndefinedKeys.has(key)) continue;
    if (transformProp) {
      const tr = transformProp(key, desc.value);
      if (!tr.ok) return tr;
      out[key] = tr.value;
    } else {
      out[key] = desc.value;
    }
  }
  return { ok: true, value: out };
}

function normalizeOptionalUndefinedOnValidatedFindings(
  findings: readonly unknown[],
): { ok: true; value: unknown[] } | { ok: false; message: string } {
  const outFindings: unknown[] = [];
  for (let i = 0; i < findings.length; i++) {
    const fRes = copyStrictPlainProps(findings[i], `validatedFindings[${i}]`, OPTIONAL_FINDING_KEYS_OMIT_UNDEFINED, (key, val) => {
      if (key !== 'anchors' || !Array.isArray(val)) return { ok: true, value: val };
      if (val.length > MAX_CONTEXT_TRAVERSAL_NODES) {
        return { ok: false, message: `validatedFindings[${i}].anchors exceeds maximum node limit (${MAX_CONTEXT_TRAVERSAL_NODES}).` };
      }
      const normalizedAnchors: unknown[] = [];
      for (let j = 0; j < val.length; j++) {
        const aDesc = Object.getOwnPropertyDescriptor(val, String(j));
        if (!isOwnDataDescriptor(aDesc)) {
          return { ok: false, message: `validatedFindings[${i}].anchors[${j}] is sparse or uses forbidden accessor.` };
        }
        const aRes = copyStrictPlainProps(aDesc.value, `validatedFindings[${i}].anchors[${j}]`, OPTIONAL_ANCHOR_KEYS_OMIT_UNDEFINED);
        if (!aRes.ok) return aRes;
        normalizedAnchors.push(aRes.value);
      }
      return { ok: true, value: normalizedAnchors };
    });
    if (!fRes.ok) return fRes;
    outFindings.push(fRes.value);
  }
  return { ok: true, value: outFindings };
}

export function computeEmergencyDiagnosticReserveBytes(maxContextBytes: number): number {
  if (maxContextBytes < MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES) return 0;
  return Math.min(DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES, Math.floor(maxContextBytes / 4));
}
export const computeDiagnosticReserveBytes = computeEmergencyDiagnosticReserveBytes;

function createImmutableReadonlyMap<K, V>(entries: ReadonlyArray<readonly [K, V]>): ReadonlyMap<K, V> {
  const backing = new Map<K, V>(entries);
  const facade = {
    get size(): number { return backing.size; },
    get: (k: K) => backing.get(k),
    has: (k: K) => backing.has(k),
    keys: () => backing.keys(),
    values: () => backing.values(),
    entries: () => backing.entries(),
    [Symbol.iterator]: () => backing[Symbol.iterator](),
    forEach(cb: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
      for (const [k, v] of backing.entries()) cb.call(thisArg, v, k, facade as ReadonlyMap<K, V>);
    },
    set(): never { throw new TypeError('Snapshot stepResults is read-only: set() is forbidden.'); },
    delete(): never { throw new TypeError('Snapshot stepResults is read-only: delete() is forbidden.'); },
    clear(): never { throw new TypeError('Snapshot stepResults is read-only: clear() is forbidden.'); },
    [Symbol.toStringTag]: 'ReadonlyMap',
  };
  return Object.freeze(facade) as unknown as ReadonlyMap<K, V>;
}

export function validateContextByteBudget(rawBudget?: number): ContextBudgetValidationResult {
  if (rawBudget === undefined) return { ok: true, maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES };
  if (typeof rawBudget !== 'number' || !Number.isFinite(rawBudget) || !Number.isInteger(rawBudget)) {
    return { ok: false, code: 'INVALID_CONTEXT_BUDGET', message: `maxContextBytes must be a finite positive integer (1..${HARD_MAX_CONTEXT_BYTES}).` };
  }
  if (rawBudget < 1) return { ok: false, code: 'INVALID_CONTEXT_BUDGET', message: `maxContextBytes must be >= 1 byte (got ${rawBudget}).` };
  if (rawBudget > HARD_MAX_CONTEXT_BYTES) {
    return { ok: false, code: 'INVALID_CONTEXT_BUDGET', message: `maxContextBytes (${rawBudget}) exceeds HARD_MAX_CONTEXT_BYTES (${HARD_MAX_CONTEXT_BYTES}).` };
  }
  return { ok: true, maxContextBytes: rawBudget };
}

export function measureJsonStringUtf8Bytes(
  str: string,
  maxStringBytes = MAX_CONTEXT_STRING_BYTES,
): { ok: true; bytes: number } | { ok: false; bytesSoFar: number; message: string } {
  const over = (bytesSoFar: number) => ({ ok: false as const, bytesSoFar, message: `String UTF-8 serialized size exceeds limit (${maxStringBytes} bytes).` });
  let bytes = 2;
  if (bytes > maxStringBytes) return over(bytes);
  for (let i = 0, len = str.length; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes += 2;
    else if (code < 0x20 || (code >= 0xdc00 && code <= 0xdfff)) bytes += 6;
    else if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; } else { bytes += 6; }
    } else bytes += 3;
    if (bytes > maxStringBytes) return over(bytes);
  }
  return { ok: true, bytes };
}

type WalkErrorCode = 'INVALID_CONTEXT_DATA' | 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
type WalkStepResult =
  | { ok: true; cloned: unknown }
  | { ok: false; code: WalkErrorCode; requestedBytes?: number; message: string };

/**
 * Unified single-pass bounded JSON validator, UTF-8 byte measurer, and optional cloner/freezer.
 * Shared by `sanitizeAndMeasureJsonValue` (clone=true) and `validatePlanArgsTemplatesPreflight` (clone=false).
 */
function walkAndMeasureJson(params: {
  value: unknown;
  maxDepth: number;
  maxNodes: number;
  maxStringBytes: number;
  maxTotalBytes: number;
  clone: boolean;
  freeze: boolean;
  invalidCode: 'INVALID_CONTEXT_DATA' | 'INVALID_CONTEXT_REF';
  state: { nodeCount: number; cumulativeBytes: number };
  faultInjector?: (str: string) => number;
  checkStringValue?: (str: string) => { ok: true } | { ok: false; message: string };
}): WalkStepResult {
  const { maxDepth, maxNodes, maxStringBytes, maxTotalBytes, clone, freeze, invalidCode, state, faultInjector, checkStringValue } = params;
  const activeAncestors = new Set<object>();
  const invalid = (message: string): WalkStepResult => ({ ok: false, code: invalidCode, message });

  const chargeBytes = (delta: number): WalkStepResult | null => {
    state.cumulativeBytes += delta;
    if (state.cumulativeBytes > maxTotalBytes) {
      return {
        ok: false, code: 'CONTEXT_BUDGET_EXCEEDED', requestedBytes: state.cumulativeBytes,
        message: `Cumulative JSON UTF-8 size exceeded maxTotalBytes (${maxTotalBytes} bytes) during traversal.`,
      };
    }
    return null;
  };

  const measureStr = (s: string, isValue: boolean): WalkStepResult | null => {
    if (isValue && checkStringValue) {
      const check = checkStringValue(s);
      if (!check.ok) return invalid(check.message);
    }
    if (faultInjector) {
      try {
        const b = faultInjector(s);
        if (typeof b !== 'number' || !Number.isFinite(b) || !Number.isInteger(b) || b < 2) {
          return { ok: false, code: 'CONTEXT_SERIALIZATION_ERROR', message: 'UTF-8 string byte measurement returned an invalid byte count (fail-closed).' };
        }
        if (b > maxStringBytes) return invalid(`String UTF-8 serialized size (${b}) exceeds single-string limit (${maxStringBytes} bytes).`);
        return chargeBytes(b);
      } catch (err) {
        return { ok: false, code: 'CONTEXT_SERIALIZATION_ERROR', message: `UTF-8 string byte measurement failed (fail-closed): ${err instanceof Error ? err.message : 'unknown error'}` };
      }
    }
    const rem = Math.max(0, maxTotalBytes - state.cumulativeBytes);
    const effectiveLimit = Math.min(maxStringBytes, rem);
    const res = measureJsonStringUtf8Bytes(s, effectiveLimit);
    if (!res.ok) {
      if (effectiveLimit === maxStringBytes && res.bytesSoFar > maxStringBytes) {
        return invalid(`String UTF-8 serialized size exceeds single-string limit (${maxStringBytes} bytes).`);
      }
      return {
        ok: false, code: 'CONTEXT_BUDGET_EXCEEDED', requestedBytes: state.cumulativeBytes + res.bytesSoFar,
        message: `Cumulative JSON UTF-8 size exceeded maxTotalBytes (${maxTotalBytes} bytes) while measuring string.`,
      };
    }
    return chargeBytes(res.bytes);
  };

  const walk = (cur: unknown, depth: number): WalkStepResult => {
    state.nodeCount++;
    if (state.nodeCount > maxNodes) return invalid(`JSON value exceeds maximum traversal node limit (${maxNodes}).`);
    if (depth > maxDepth) return invalid(`JSON value exceeds maximum traversal depth (${maxDepth}).`);

    if (cur === null) return chargeBytes(4) ?? { ok: true, cloned: null };
    const t = typeof cur;
    if (t === 'boolean') return chargeBytes(cur ? 4 : 5) ?? { ok: true, cloned: cur };
    if (t === 'number') {
      if (!Number.isFinite(cur)) return invalid('Non-finite numbers (NaN / Infinity) are forbidden in Context Engine.');
      const normalized = Object.is(cur, -0) ? 0 : (cur as number);
      return chargeBytes(Buffer.byteLength(String(normalized), 'utf8')) ?? { ok: true, cloned: normalized };
    }
    if (t === 'string') return measureStr(cur as string, true) ?? { ok: true, cloned: cur };
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
      return invalid(`Non-JSON value of type "${t}" is forbidden in Context Engine.`);
    }

    const obj = cur as object;
    if (activeAncestors.has(obj)) return invalid('Circular reference detected; forbidden in Context Engine.');

    if (Array.isArray(obj)) {
      if (Object.getOwnPropertySymbols(obj).length > 0) return invalid('Symbol properties on arrays are forbidden in Context Engine.');
      const len = obj.length;
      for (const name of Object.getOwnPropertyNames(obj)) {
        if (name === 'length') continue;
        if (DANGEROUS_KEY_NAMES.has(name)) return invalid(`Dangerous property "${name}" is forbidden on array.`);
        const idx = Number(name);
        if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
          return invalid(`Non-index own property "${name}" is forbidden on array.`);
        }
      }
      const br = chargeBytes(2);
      if (br) return br;
      activeAncestors.add(obj);
      try {
        const clonedArr: unknown[] | undefined = clone ? [] : undefined;
        for (let i = 0; i < len; i++) {
          if (i > 0) { const cm = chargeBytes(1); if (cm) return cm; }
          const desc = Object.getOwnPropertyDescriptor(obj, String(i));
          if (!desc) return invalid(`Sparse array hole at index ${i} (undefined) is forbidden in Context Engine.`);
          if (!isOwnDataDescriptor(desc)) return invalid(`Accessor property at array index ${i} is forbidden in Context Engine.`);
          const elemRes = walk(desc.value, depth + 1);
          if (!elemRes.ok) return elemRes;
          if (clonedArr) clonedArr.push(elemRes.cloned);
        }
        return { ok: true, cloned: clonedArr ? (freeze ? Object.freeze(clonedArr) : clonedArr) : undefined };
      } finally {
        activeAncestors.delete(obj);
      }
    }

    if (Object.getPrototypeOf(obj) !== Object.prototype) {
      return invalid('Non-plain objects (Date/Map/Set/class instances/custom prototypes) are forbidden in Context Engine.');
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) return invalid('Symbol own properties are forbidden in Context Engine.');

    const brace = chargeBytes(2);
    if (brace) return brace;
    activeAncestors.add(obj);
    try {
      const clonedObj: Record<string, unknown> | undefined = clone ? {} : undefined;
      let writtenKeys = 0;
      for (const key of Object.getOwnPropertyNames(obj)) {
        if (DANGEROUS_KEY_NAMES.has(key)) return invalid(`Dangerous property name "${key}" is forbidden in Context Engine.`);
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc) return invalid(`Missing property descriptor for "${key}".`);
        if (!isOwnDataDescriptor(desc)) return invalid(`Accessor property "${key}" (getter/setter) is forbidden in Context Engine.`);
        if (!desc.enumerable) return invalid(`Non-enumerable property "${key}" is forbidden in Context Engine.`);
        if (writtenKeys > 0) { const cm = chargeBytes(1); if (cm) return cm; }
        const km = measureStr(key, false);
        if (km) return km;
        const col = chargeBytes(1);
        if (col) return col;
        const valRes = walk(desc.value, depth + 1);
        if (!valRes.ok) return valRes;
        if (clonedObj) {
          Object.defineProperty(clonedObj, key, { value: valRes.cloned, writable: true, enumerable: true, configurable: true });
        }
        writtenKeys++;
      }
      return { ok: true, cloned: clonedObj ? (freeze ? Object.freeze(clonedObj) : clonedObj) : undefined };
    } finally {
      activeAncestors.delete(obj);
    }
  };

  try {
    return walk(params.value, 0);
  } catch (err) {
    return {
      ok: false, code: 'CONTEXT_SERIALIZATION_ERROR',
      message: `Context JSON sanitization/measurement failed (fail-closed): ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}

export function sanitizeAndMeasureJsonValue<T = unknown>(
  value: unknown,
  options: JsonSanitizeOptions = {},
): JsonSanitizeResult<T> {
  if (options && typeof options === 'object' && 'measureStringOverride' in options) {
    return { ok: false, code: 'INVALID_CONTEXT_DATA', message: 'Custom measurer injection (measureStringOverride) is forbidden in production API.' };
  }
  return internalSanitizeAndMeasureJsonValue<T>(value, options, undefined);
}

function internalSanitizeAndMeasureJsonValue<T = unknown>(
  value: unknown,
  options: JsonSanitizeOptions,
  faultInjector: ((str: string) => number) | undefined,
): JsonSanitizeResult<T> {
  const budgetCheck = validateContextByteBudget(options.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES);
  if (!budgetCheck.ok) return { ok: false, code: 'INVALID_CONTEXT_DATA', message: budgetCheck.message };
  const state = { nodeCount: 0, cumulativeBytes: 0 };
  const res = walkAndMeasureJson({
    value,
    maxDepth: options.maxDepth ?? MAX_CONTEXT_TRAVERSAL_DEPTH,
    maxNodes: options.maxNodes ?? MAX_CONTEXT_TRAVERSAL_NODES,
    maxStringBytes: options.maxStringBytes ?? MAX_CONTEXT_STRING_BYTES,
    maxTotalBytes: budgetCheck.maxContextBytes,
    clone: true,
    freeze: options.freeze ?? true,
    invalidCode: 'INVALID_CONTEXT_DATA',
    state,
    faultInjector,
  });
  if (!res.ok) {
    return {
      ok: false,
      code: res.code === 'INVALID_CONTEXT_REF' ? 'INVALID_CONTEXT_DATA' : res.code,
      ...(res.requestedBytes !== undefined ? { requestedBytes: res.requestedBytes } : {}),
      message: res.message,
    };
  }
  return { ok: true, value: res.cloned as T, utf8Bytes: state.cumulativeBytes, nodeCount: state.nodeCount };
}

export function validateArgsTemplateSafety(
  template: unknown,
  options?: {
    maxDepth?: number; maxNodes?: number; maxStringBytes?: number; maxTotalBytes?: number;
    stepContext?: { readonly stepId?: string; readonly toolName?: string; readonly locked?: boolean; readonly origin?: string };
  },
): { readonly ok: true } | { readonly ok: false; readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED'; readonly message: string } {
  if (template === undefined) return { ok: true };
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    return { ok: false, code: 'INVALID_CONTEXT_REF', message: 'argsTemplate must be a plain JSON object.' };
  }
  const sanitized = sanitizeAndMeasureJsonValue<Record<string, unknown>>(template, {
    maxDepth: options?.maxDepth, maxNodes: options?.maxNodes, maxStringBytes: options?.maxStringBytes,
    maxTotalBytes: options?.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES, freeze: false,
  });
  if (!sanitized.ok) {
    return sanitized.code === 'CONTEXT_BUDGET_EXCEEDED'
      ? { ok: false, code: 'CONTEXT_BUDGET_EXCEEDED', message: `argsTemplate exceeds byte budget: ${sanitized.message}` }
      : { ok: false, code: 'INVALID_CONTEXT_REF', message: `Unsafe argsTemplate rejected: ${sanitized.message}` };
  }

  const sc = options?.stepContext;
  const allowTopLevelCandidateFindings =
    sc?.stepId === 'step_validate_findings' && sc?.toolName === 'validate_findings' && sc?.locked === true && sc?.origin === 'deterministic_baseline';

  const inspectRefs = (val: unknown, isTopLevelFindings: boolean): { ok: true } | { ok: false; code: 'INVALID_CONTEXT_REF'; message: string } => {
    if (typeof val === 'string') {
      if (val === '$context.candidateFindings' && isTopLevelFindings && allowTopLevelCandidateFindings) return { ok: true };
      if (val.includes('$context.') && !isAllowedContextRefPath(val)) {
        return { ok: false, code: 'INVALID_CONTEXT_REF', message: `Unsupported or interpolated context reference "${val}" is forbidden.` };
      }
      return { ok: true };
    }
    if (Array.isArray(val)) {
      for (const item of val) { const r = inspectRefs(item, false); if (!r.ok) return r; }
    } else if (val && typeof val === 'object') {
      for (const k of Object.getOwnPropertyNames(val)) {
        const r = inspectRefs((val as Record<string, unknown>)[k], false);
        if (!r.ok) return r;
      }
    }
    return { ok: true };
  };

  for (const topKey of Object.getOwnPropertyNames(sanitized.value)) {
    const r = inspectRefs(sanitized.value[topKey], topKey === 'findings');
    if (!r.ok) return r;
  }
  return { ok: true };
}

export function validatePlanArgsTemplatesPreflight(
  steps: ReadonlyArray<Readonly<PlanStep>>,
  options: { maxTotalBytes?: number; maxDepth?: number; maxNodes?: number; maxStringBytes?: number; validateContextRefs?: boolean } = {},
): PlanArgsTemplatesPreflightResult {
  const budgetCheck = validateContextByteBudget(options.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES);
  if (!budgetCheck.ok) return { ok: false, code: 'INVALID_CONTEXT_REF', stepId: '', message: budgetCheck.message };
  const maxTotalBytes = budgetCheck.maxContextBytes;
  const maxDepth = options.maxDepth ?? MAX_CONTEXT_TRAVERSAL_DEPTH;
  const maxNodes = options.maxNodes ?? MAX_CONTEXT_TRAVERSAL_NODES;
  const maxStringBytes = options.maxStringBytes ?? MAX_CONTEXT_STRING_BYTES;
  const validateContextRefs = options.validateContextRefs === true;

  const errBudget = (stepId: string, requestedBytes: number, message: string): PlanArgsTemplatesPreflightResult => ({
    ok: false, code: 'CONTEXT_BUDGET_EXCEEDED', stepId, requestedBytes, message,
  });
  const state = { nodeCount: 0, cumulativeBytes: 2 };
  if (state.cumulativeBytes > maxTotalBytes) {
    const firstCheck = steps.length > 0 ? inspectOwnDataProperty(steps[0], 'stepId') : { ok: true as const, present: false, value: '' };
    return errBudget(firstCheck.ok && typeof firstCheck.value === 'string' ? firstCheck.value : '', state.cumulativeBytes, `Cumulative Plan argsTemplate budget (${maxTotalBytes} bytes) is too small to hold empty container.`);
  }

  let templateEntryCount = 0;
  for (const step of steps) {
    const stepIdCheck = inspectOwnDataProperty(step, 'stepId', true);
    if (!stepIdCheck.ok || typeof stepIdCheck.value !== 'string' || !stepIdCheck.value.trim()) {
      return { ok: false, code: 'INVALID_CONTEXT_REF', stepId: '', message: stepIdCheck.ok ? 'Plan step "stepId" must be a non-empty string.' : stepIdCheck.message };
    }
    const stepId = stepIdCheck.value;
    const tplCheck = inspectOwnDataProperty(step, 'argsTemplate', false);
    if (!tplCheck.ok) return { ok: false, code: 'INVALID_CONTEXT_REF', stepId, message: `Step "${stepId}" rejected: ${tplCheck.message}` };
    if (!tplCheck.present || tplCheck.value === undefined) continue;
    const tpl = tplCheck.value;
    if (tpl === null || typeof tpl !== 'object' || Array.isArray(tpl)) {
      return { ok: false, code: 'INVALID_CONTEXT_REF', stepId, message: `Step "${stepId}" argsTemplate must be a plain JSON object.` };
    }

    if (templateEntryCount > 0 && ++state.cumulativeBytes > maxTotalBytes) {
      return errBudget(stepId, state.cumulativeBytes, `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step "${stepId}".`);
    }
    const keyMeasure = measureJsonStringUtf8Bytes(stepId, Math.min(maxStringBytes, Math.max(0, maxTotalBytes - state.cumulativeBytes)));
    if (!keyMeasure.ok) {
      return errBudget(stepId, state.cumulativeBytes + keyMeasure.bytesSoFar, `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step key "${stepId}".`);
    }
    state.cumulativeBytes += keyMeasure.bytes + 1;
    if (state.cumulativeBytes > maxTotalBytes) {
      return errBudget(stepId, state.cumulativeBytes, `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step "${stepId}".`);
    }

    const res = walkAndMeasureJson({
      value: tpl, maxDepth, maxNodes, maxStringBytes, maxTotalBytes,
      clone: false, freeze: false, invalidCode: 'INVALID_CONTEXT_REF', state,
      checkStringValue: validateContextRefs
        ? (s) => (s.includes('$context.') && !isAllowedContextRefPath(s)
            ? { ok: false, message: `Step "${stepId}" contains unsupported or interpolated context reference "${s}".` }
            : { ok: true })
        : undefined,
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code === 'INVALID_CONTEXT_DATA' ? 'INVALID_CONTEXT_REF' : res.code,
        stepId,
        ...(res.requestedBytes !== undefined ? { requestedBytes: res.requestedBytes } : {}),
        message: `Step "${stepId}" ${res.message}`,
      };
    }
    templateEntryCount++;
  }
  return { ok: true, totalUtf8Bytes: state.cumulativeBytes, totalNodes: state.nodeCount };
}

const INTERNAL_CONTEXT_CONSTRUCT_TOKEN = Symbol('OHMWATCH_INTERNAL_CONTEXT_CONSTRUCT');
const TRUSTED_EXECUTION_CONTEXTS = new WeakSet<TrustedExecutionContext>();

export const isTrustedExecutionContext = (value: unknown): value is TrustedExecutionContext =>
  Boolean(value && typeof value === 'object' && TRUSTED_EXECUTION_CONTEXTS.has(value as TrustedExecutionContext));

export interface CreateInternalExecutionContextOptions {
  readonly taskId: string; readonly planId: string; readonly planDigest: string;
  readonly authorizedProjectId: string; readonly authorizedProjectPath: string;
  readonly providerAvailable: boolean; readonly trustedExplicitFixPlanRequested: boolean;
  readonly startedAt: string; readonly deadline: number; readonly maxContextBytes?: number;
  readonly store?: WorkflowStore; readonly allowedRoots?: string[];
}

export function createInternalExecutionContext(options: CreateInternalExecutionContextOptions): TrustedExecutionContext {
  if (options && typeof options === 'object' && 'measureStringOverride' in options) {
    throw new Error('Context error [FORBIDDEN_CONTEXT_WRITE]: custom measurer injection (measureStringOverride) is forbidden in production Context creation.');
  }
  return new TrustedExecutionContext(options, INTERNAL_CONTEXT_CONSTRUCT_TOKEN, undefined);
}

export function __testOnly_createFaultInjectedContext(
  options: CreateInternalExecutionContextOptions,
  faultInjector: (str: string) => number,
): TrustedExecutionContext {
  if (typeof faultInjector !== 'function') throw new TypeError('faultInjector must be a function.');
  return new TrustedExecutionContext(options, INTERNAL_CONTEXT_CONSTRUCT_TOKEN, faultInjector);
}

export interface CommitScanResultParams {
  readonly stepId: string; readonly projectId: string; readonly projectPath: string;
  readonly store?: WorkflowStore; readonly allowedRoots?: string[];
  readonly scanId: string; readonly sourceHash?: string;
  readonly deterministicFindings: unknown; readonly verifiedScanRecord?: ScanRecord;
}
export interface CommitInspectResultParams {
  readonly stepId: string; readonly projectId: string; readonly projectPath: string;
  readonly allowedRoots?: string[]; readonly rawOutput: Record<string, unknown>;
  readonly inspectCoverage: InspectCoverageMetadata;
}
export interface CommitDatasheetResultParams {
  readonly stepId: string; readonly projectId: string; readonly projectPath: string;
  readonly allowedRoots?: string[]; readonly facts: unknown; readonly warnings: unknown;
  readonly coverage: DatasheetCoverageMetadata;
}
export interface ResolveStepArgsParams {
  readonly step: Readonly<PlanStep>;
  readonly stepsById: ReadonlyMap<string, Readonly<PlanStep>>;
  readonly store?: WorkflowStore;
  readonly allowedRoots?: string[];
}

const COMPACT_STEP_OPTIONAL_KEYS = [
  'toolName', 'startedAt', 'completedAt', 'durationMs', 'source',
  'errorCode', 'errorMessage', 'skipReason', 'sideEffectUncertain',
] as const;

function buildCompactStepRecord(rec: StepExecutionRecord): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    stepId: rec.stepId, kind: rec.kind, status: rec.status, retrySafety: rec.retrySafety, attempt: rec.attempt,
  };
  for (const k of COMPACT_STEP_OPTIONAL_KEYS) if (rec[k] !== undefined) entry[k] = rec[k];
  if (rec.inputReference !== undefined && rec.inputReference !== null) entry.inputReference = rec.inputReference;
  if (rec.outputReference !== undefined && rec.outputReference !== null) entry.outputReference = rec.outputReference;
  return entry;
}

function validateCandidateItem(item: unknown, i: number): ContextWriteResult | null {
  const err = (code: ContextWriteErrorCode, msg: string) => failWrite(code, 'candidateFindings', msg);
  if (!isStrictPlainObject(item)) return err('INVALID_CONTEXT_DATA', `candidates[${i}] must be a plain object.`);
  const wKeys = checkObjectKeys(item, ALLOWED_CANDIDATE_WRAPPER_KEYS, `candidates[${i}]`, FORBIDDEN_CANDIDATE_FORGED_FIELDS);
  if (!wKeys.ok) return err(wKeys.code, wKeys.message);
  if (item.trustLabel !== 'UNVERIFIED') return err('FORBIDDEN_CONTEXT_WRITE', `candidates[${i}].trustLabel must be strictly "UNVERIFIED" (got "${String(item.trustLabel)}").`);
  if (item.sourceStepId !== 'step_semantic_review') return err('FORBIDDEN_CONTEXT_WRITE', `candidates[${i}].sourceStepId must be strictly "step_semantic_review" (got "${String(item.sourceStepId)}").`);

  const raw = item.raw;
  if (!isStrictPlainObject(raw)) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw must be a plain object.`);
  const rKeys = checkObjectKeys(raw, ALLOWED_RAW_CANDIDATE_KEYS, `candidates[${i}].raw`, FORBIDDEN_CANDIDATE_FORGED_FIELDS);
  if (!rKeys.ok) return err(rKeys.code, rKeys.message);
  if (!isNonEmptyString(raw.title) || !isNonEmptyString(raw.evidence)) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw requires non-empty title and evidence.`);
  if (!Array.isArray(raw.designators) || raw.designators.length === 0 || !raw.designators.every(isNonEmptyString)) {
    return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.designators must be a non-empty array of non-empty strings.`);
  }
  if (raw.ruleId !== undefined && !isNonEmptyString(raw.ruleId)) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.ruleId must be a non-empty string when provided.`);
  if (raw.category !== undefined && (typeof raw.category !== 'string' || !VALID_FINDING_CATEGORIES.has(raw.category))) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.category "${String(raw.category)}" is invalid.`);
  if (raw.severity !== undefined && (typeof raw.severity !== 'string' || !VALID_RAW_SEVERITIES.has(raw.severity))) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.severity "${String(raw.severity)}" is invalid.`);
  if (raw.nets !== undefined && (!Array.isArray(raw.nets) || !raw.nets.every(isNonEmptyString))) return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.nets must be an array of non-empty strings when provided.`);
  if (raw.suggestion !== undefined && typeof raw.suggestion !== 'string') return err('INVALID_CONTEXT_DATA', `candidates[${i}].raw.suggestion must be a string when provided.`);
  if (raw.document !== undefined) {
    const docCheck = validateDocumentRefObject(raw.document, `candidates[${i}].raw.document`);
    if (!docCheck.ok) return err(docCheck.code, docCheck.message);
  }

  const prov = item.provenance;
  if (!isStrictPlainObject(prov)) return err('INVALID_CONTEXT_DATA', `candidates[${i}].provenance must be a plain object.`);
  const pKeys = checkObjectKeys(prov, ALLOWED_PROVENANCE_KEYS, `candidates[${i}].provenance`);
  if (!pKeys.ok) return err(pKeys.code, pKeys.message);
  if (!isNonEmptyString(prov.configuredModel) || !isNonEmptyString(prov.responseModel) || !isNonEmptyString(prov.promptVersion) || !isNonEmptyString(prov.promptHash)) {
    return err('INVALID_CONTEXT_DATA', `candidates[${i}].provenance requires non-empty configuredModel, responseModel, promptVersion, and promptHash.`);
  }
  if (typeof prov.durationMs !== 'number' || !Number.isFinite(prov.durationMs) || prov.durationMs < 0) {
    return err('INVALID_CONTEXT_DATA', `candidates[${i}].provenance.durationMs must be a non-negative finite number.`);
  }
  if (prov.usage !== undefined) {
    if (!isStrictPlainObject(prov.usage)) return err('INVALID_CONTEXT_DATA', `candidates[${i}].provenance.usage must be a plain object when provided.`);
    const uKeys = checkObjectKeys(prov.usage, ALLOWED_PROVENANCE_USAGE_KEYS, `candidates[${i}].provenance.usage`);
    if (!uKeys.ok) return err(uKeys.code, uKeys.message);
    for (const uk of Object.getOwnPropertyNames(prov.usage)) {
      if (!isNonNegativeFiniteInteger(prov.usage[uk])) return err('INVALID_CONTEXT_DATA', `candidates[${i}].provenance.usage.${uk} must be a non-negative finite integer.`);
    }
  }
  return null;
}

function validateVerifiedFinding(f: unknown, i: number): ContextWriteResult | null {
  const err = (code: ContextWriteErrorCode, msg: string) => failWrite(code, 'validatedFindings', msg);
  if (!isStrictPlainObject(f)) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}] must be a plain object.`);
  if (f.autoFixable !== false) return err('FORBIDDEN_CONTEXT_WRITE', `validatedFindings[${i}].autoFixable must be strictly false.`);
  if (typeof f.validationLevel !== 'string' || !VALID_VALIDATED_LEVELS.has(f.validationLevel)) return err('FORBIDDEN_CONTEXT_WRITE', `validatedFindings[${i}].validationLevel must be "L3" or "L4" (got "${String(f.validationLevel)}").`);
  if (f.evidenceStatus !== 'REVIEW_REQUIRED') return err('FORBIDDEN_CONTEXT_WRITE', `validatedFindings[${i}].evidenceStatus must be strictly "REVIEW_REQUIRED" (got "${String(f.evidenceStatus)}").`);
  if (f.reviewStatus !== undefined && f.reviewStatus !== 'REVIEW_REQUIRED') return err('FORBIDDEN_CONTEXT_WRITE', `validatedFindings[${i}].reviewStatus cannot escalate to "${String(f.reviewStatus)}".`);
  if (typeof f.severity !== 'string' || !VALID_VALIDATED_SEVERITIES.has(f.severity)) return err('FORBIDDEN_CONTEXT_WRITE', `validatedFindings[${i}].severity must be "medium" or "low" (got "${String(f.severity)}").`);
  if (!isNonEmptyString(f.ruleId) || !isNonEmptyString(f.title) || !isNonEmptyString(f.evidence) || !isNonEmptyString(f.suggestion)) {
    return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}] requires non-empty ruleId, title, evidence, and suggestion.`);
  }
  if (typeof f.category !== 'string' || !VALID_FINDING_CATEGORIES.has(f.category)) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].category "${String(f.category)}" is invalid.`);
  if (!Array.isArray(f.designators) || f.designators.length === 0 || !f.designators.every(isNonEmptyString)) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].designators must be a non-empty array of non-empty strings.`);
  if (!Array.isArray(f.nets) || !f.nets.every((n) => typeof n === 'string')) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].nets must be an array of strings.`);
  if (!Array.isArray(f.anchors) || f.anchors.length === 0) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].anchors must be a non-empty valid array.`);
  for (let j = 0; j < f.anchors.length; j++) {
    const a = f.anchors[j] as unknown;
    if (!isStrictPlainObject(a) || !isNonEmptyString(a.componentId) || !isNonEmptyString(a.designator)) {
      return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].anchors[${j}] requires non-empty componentId and designator.`);
    }
    if (a.pinId !== undefined && !isNonEmptyString(a.pinId)) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].anchors[${j}].pinId must be a non-empty string when provided.`);
    if (a.netId !== undefined && !isNonEmptyString(a.netId)) return err('INVALID_CONTEXT_DATA', `validatedFindings[${i}].anchors[${j}].netId must be a non-empty string when provided.`);
    if (a.document !== undefined) {
      const docCheck = validateDocumentRefObject(a.document, `validatedFindings[${i}].anchors[${j}].document`);
      if (!docCheck.ok) return err(docCheck.code, docCheck.message);
    }
  }
  return null;
}

export class TrustedExecutionContext {
  readonly #taskId: string;
  readonly #planId: string;
  readonly #planDigest: string;
  readonly #authorizedProjectId: string;
  readonly #authorizedProjectPath: string;
  readonly #providerAvailable: boolean;
  readonly #trustedExplicitFixPlanRequested: boolean;
  readonly #startedAt: string;
  readonly #deadline: number;
  readonly #maxContextBytes: number;
  readonly #emergencyDiagnosticReserveBytes: number;
  readonly #emergencyDiagnosticGuaranteed: boolean;
  readonly #store?: WorkflowStore;
  readonly #allowedRoots?: readonly string[];
  readonly #faultInjector?: (str: string) => number;

  #currentStepId?: string;
  #scanId?: string;
  #scanVerified = false;
  #sourceHash?: string;
  #deterministicFindings: ReadonlyArray<Record<string, unknown>> = Object.freeze([]);
  #candidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>> = Object.freeze([]);
  #candidateFindingsCommitted = false;
  #validatedFindings?: ReadonlyArray<VerifiedAuditFinding>;
  #validatedFindingsMeta?: Readonly<ValidatedFindingsMetadata>;
  #inspectSummary?: Readonly<Record<string, unknown>>;
  #inspectCoverage?: Readonly<InspectCoverageMetadata>;
  #datasheetFacts?: ReadonlyArray<Record<string, unknown>>;
  #datasheetWarnings?: ReadonlyArray<string>;
  #datasheetCoverage?: Readonly<DatasheetCoverageMetadata>;
  readonly #coverageGaps: Readonly<CoverageGap>[] = [];
  readonly #budgetOverflowDiagnostics: Readonly<BudgetOverflowDiagnostic>[] = [];
  readonly #stepResults = new Map<string, Readonly<StepExecutionRecord>>();
  readonly #resolvedArgsByStep = new Map<string, Readonly<Record<string, unknown>>>();
  readonly #degradedReasons: string[] = [];
  readonly #slotBytes = new Map<ContextSlotName, number>();
  #estimatedBytes = 0;

  constructor(
    options: CreateInternalExecutionContextOptions,
    internalToken?: symbol,
    faultInjector?: (str: string) => number,
  ) {
    if (internalToken !== INTERNAL_CONTEXT_CONSTRUCT_TOKEN) {
      throw new TypeError('TrustedExecutionContext cannot be constructed directly; use Executor-owned internal factory.');
    }
    if (!options.taskId?.trim() || !options.planId?.trim() || !options.planDigest?.trim()) {
      throw new Error('Context error [INVALID_CONTEXT_DATA]: taskId, planId, and planDigest are required.');
    }
    if (!options.authorizedProjectId?.trim() || !options.authorizedProjectPath?.trim()) {
      throw new Error('Context error [POLICY_VIOLATION]: authorizedProjectId and authorizedProjectPath are required (fail-closed).');
    }
    const budgetCheck = validateContextByteBudget(options.maxContextBytes);
    if (!budgetCheck.ok) throw new Error(`Context error [${budgetCheck.code}]: ${budgetCheck.message}`);

    this.#taskId = options.taskId.trim();
    this.#planId = options.planId.trim();
    this.#planDigest = options.planDigest.trim();
    this.#authorizedProjectId = options.authorizedProjectId.trim();
    this.#authorizedProjectPath = options.authorizedProjectPath.trim();
    this.#providerAvailable = options.providerAvailable === true;
    this.#trustedExplicitFixPlanRequested = options.trustedExplicitFixPlanRequested === true;
    this.#startedAt = options.startedAt;
    this.#deadline = options.deadline;
    this.#maxContextBytes = budgetCheck.maxContextBytes;
    this.#emergencyDiagnosticReserveBytes = computeEmergencyDiagnosticReserveBytes(this.#maxContextBytes);
    this.#emergencyDiagnosticGuaranteed = this.#emergencyDiagnosticReserveBytes >= MIN_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES;
    this.#store = options.store;
    this.#allowedRoots = options.allowedRoots ? Object.freeze([...options.allowedRoots]) : undefined;
    this.#faultInjector = faultInjector;
    TRUSTED_EXECUTION_CONTEXTS.add(this);
  }

  get taskId(): string { return this.#taskId; }
  get planId(): string { return this.#planId; }
  get planDigest(): string { return this.#planDigest; }
  get authorizedProjectId(): string { return this.#authorizedProjectId; }
  get authorizedProjectPath(): string { return this.#authorizedProjectPath; }
  get providerAvailable(): boolean { return this.#providerAvailable; }
  get trustedExplicitFixPlanRequested(): boolean { return this.#trustedExplicitFixPlanRequested; }
  get startedAt(): string { return this.#startedAt; }
  get deadline(): number { return this.#deadline; }
  get maxContextBytes(): number { return this.#maxContextBytes; }
  get emergencyDiagnosticReserveBytes(): number { return this.#emergencyDiagnosticReserveBytes; }
  get emergencyDiagnosticGuaranteed(): boolean { return this.#emergencyDiagnosticGuaranteed; }
  get diagnosticReserveBytes(): number { return this.#emergencyDiagnosticReserveBytes; }
  get estimatedBytes(): number { return this.#estimatedBytes; }
  get remainingBudgetBytes(): number { return Math.max(0, this.#maxContextBytes - this.#estimatedBytes); }
  get remainingNormalBudgetBytes(): number {
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const normalUsed = this.#estimatedBytes - emergencyUsed;
    return Math.max(0, this.#maxContextBytes - normalUsed - Math.max(emergencyUsed, this.#emergencyDiagnosticReserveBytes));
  }
  get remainingDataBudgetBytes(): number { return this.remainingNormalBudgetBytes; }
  get remainingEmergencyDiagnosticBytes(): number {
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const normalUsed = this.#estimatedBytes - emergencyUsed;
    const cap = this.#emergencyDiagnosticReserveBytes > 0
      ? Math.min(this.#emergencyDiagnosticReserveBytes, this.#maxContextBytes - normalUsed)
      : this.#maxContextBytes - normalUsed;
    return Math.max(0, cap - emergencyUsed);
  }
  get currentStepId(): string | undefined { return this.#currentStepId; }
  get scanId(): string | undefined { return this.#scanId; }
  get scanVerified(): boolean { return this.#scanVerified; }
  get sourceHash(): string | undefined { return this.#sourceHash; }

  getBudgetSummary(): Readonly<ContextBudgetSummary> {
    const slotBytesObj: Record<string, number> = {};
    for (const [k, v] of this.#slotBytes.entries()) slotBytesObj[k] = v;
    const remNormal = this.remainingNormalBudgetBytes;
    return Object.freeze({
      maxContextBytes: this.#maxContextBytes,
      emergencyDiagnosticReserveBytes: this.#emergencyDiagnosticReserveBytes,
      emergencyDiagnosticGuaranteed: this.#emergencyDiagnosticGuaranteed,
      diagnosticReserveBytes: this.#emergencyDiagnosticReserveBytes,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
      remainingNormalBudgetBytes: remNormal,
      remainingDataBudgetBytes: remNormal,
      remainingEmergencyDiagnosticBytes: this.remainingEmergencyDiagnosticBytes,
      slotBytes: Object.freeze(slotBytesObj),
    });
  }

  setCurrentStepId(stepId: string | undefined): void { this.#currentStepId = stepId; }

  #getEmergencyDiagnosticUsedBytes(): number { return this.#slotBytes.get(EMERGENCY_DIAGNOSTIC_SLOT) ?? 0; }

  #recomputeEstimatedBytesFromLedger(): void {
    let sum = 0;
    for (const v of this.#slotBytes.values()) sum += v;
    this.#estimatedBytes = sum;
  }

  #sanitize<T>(value: unknown, freeze = true, maxTotalBytes = this.#maxContextBytes): JsonSanitizeResult<T> {
    return internalSanitizeAndMeasureJsonValue<T>(
      value, { freeze, maxTotalBytes: Math.min(maxTotalBytes, HARD_MAX_CONTEXT_BYTES) }, this.#faultInjector,
    );
  }

  #setSlotBytes(slot: ContextSlotName, bytes: number): void {
    if (bytes <= 0) this.#slotBytes.delete(slot); else this.#slotBytes.set(slot, bytes);
    this.#recomputeEstimatedBytesFromLedger();
  }

  #okWrite(): ContextWriteResult {
    return { ok: true, estimatedBytes: this.#estimatedBytes, remainingBudgetBytes: this.remainingBudgetBytes };
  }

  #failBudgetOverflow(params: {
    stepId: string; toolName: CoverageGap['toolName']; slot: string;
    requestedBytes: number; remainingBudgetBytes: number; message: string;
  }) {
    const diag = this.#recordBudgetExceededGap(params);
    return failWrite('CONTEXT_BUDGET_EXCEEDED', params.slot, params.message, {
      requestedBytes: params.requestedBytes, remainingBudgetBytes: params.remainingBudgetBytes,
      emergencyDiagnosticRecorded: diag.recorded, ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
    });
  }

  #maxTotalBytesForBatch(slots: readonly ContextSlotName[], isEmergencyDiagnosticWrite: boolean): number {
    let oldSum = 0;
    for (const s of new Set(slots)) oldSum += this.#slotBytes.get(s) ?? 0;
    if (isEmergencyDiagnosticWrite) {
      const rem = Math.max(0, this.#maxContextBytes - (this.#estimatedBytes - oldSum));
      return this.#emergencyDiagnosticReserveBytes > 0 ? Math.min(this.#emergencyDiagnosticReserveBytes, rem) : rem;
    }
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const otherNormalBytes = this.#estimatedBytes - emergencyUsed - oldSum;
    return Math.max(0, this.#maxContextBytes - Math.max(emergencyUsed, this.#emergencyDiagnosticReserveBytes) - otherNormalBytes);
  }

  #checkAtomicBatchBudget(
    batch: ReadonlyArray<{ slot: ContextSlotName; bytes: number }>,
    isEmergencyDiagnosticWrite = false,
  ): { ok: true; nextTotalBytes: number } | { ok: false; requestedBytes: number; remainingBudgetBytes: number } {
    const allowedForBatch = this.#maxTotalBytesForBatch(batch.map((b) => b.slot), isEmergencyDiagnosticWrite);
    let newSum = 0, oldSum = 0;
    const seen = new Set<ContextSlotName>();
    for (const item of batch) {
      if (!seen.has(item.slot)) { seen.add(item.slot); oldSum += this.#slotBytes.get(item.slot) ?? 0; }
      newSum += item.bytes;
    }
    const nextTotalBytes = this.#estimatedBytes - oldSum + newSum;
    if (newSum > allowedForBatch || nextTotalBytes > this.#maxContextBytes) {
      return { ok: false, requestedBytes: newSum, remainingBudgetBytes: allowedForBatch };
    }
    return { ok: true, nextTotalBytes };
  }

  /**
   * Sanitizes and budget-checks a multi-slot batch sequentially within normal pool bytes,
   * recording emergency diagnostics on budget overflow without mutating any slot.
   */
  #sanitizeNormalBatch(params: {
    stepId: string;
    toolName: CoverageGap['toolName'];
    primarySlot: ContextSlotName;
    entries: ReadonlyArray<{ slot: ContextSlotName; value: unknown }>;
  }): { ok: true; values: unknown[]; bytes: number[] } | { ok: false; result: ContextWriteResult } {
    const { stepId, toolName, primarySlot, entries } = params;
    const slots = entries.map((e) => e.slot);
    const minTotal = entries.length * 2;
    const allowedBatchBytes = this.#maxTotalBytesForBatch(slots, false);
    if (allowedBatchBytes < minTotal) {
      return {
        ok: false,
        result: this.#failBudgetOverflow({
          stepId, toolName, slot: primarySlot, requestedBytes: minTotal, remainingBudgetBytes: allowedBatchBytes,
          message: `Context budget exhausted before committing ${primarySlot} (${allowedBatchBytes} bytes remaining).`,
        }),
      };
    }

    const values: unknown[] = [];
    const bytes: number[] = [];
    let usedSoFar = 0;

    for (let idx = 0; idx < entries.length; idx++) {
      const { slot, value } = entries[idx];
      const minRemaining = (entries.length - idx) * 2;
      const rem = allowedBatchBytes - usedSoFar;
      if (rem < minRemaining) {
        return {
          ok: false,
          result: this.#failBudgetOverflow({
            stepId, toolName, slot, requestedBytes: usedSoFar + minRemaining, remainingBudgetBytes: allowedBatchBytes,
            message: `Context budget exceeded committing ${slot} (${allowedBatchBytes} bytes remaining).`,
          }),
        };
      }
      const san = this.#sanitize(value, true, rem);
      if (!san.ok) {
        if (san.code === 'CONTEXT_BUDGET_EXCEEDED') {
          const reqBytes = usedSoFar + (san.requestedBytes ?? rem + 1);
          return {
            ok: false,
            result: this.#failBudgetOverflow({ stepId, toolName, slot, requestedBytes: reqBytes, remainingBudgetBytes: allowedBatchBytes, message: san.message }),
          };
        }
        return { ok: false, result: failWrite(san.code, slot, san.message, idx === 0 ? { remainingBudgetBytes: allowedBatchBytes } : undefined) };
      }
      values.push(san.value);
      bytes.push(san.utf8Bytes);
      usedSoFar += san.utf8Bytes;
    }

    return { ok: true, values, bytes };
  }

  #commitBatchSlots(
    stepId: string,
    toolName: CoverageGap['toolName'],
    primarySlot: ContextSlotName,
    batch: ReadonlyArray<{ slot: ContextSlotName; bytes: number }>,
    applyState: () => void,
  ): ContextWriteResult {
    const budgetCheck = this.#checkAtomicBatchBudget(batch, false);
    if (!budgetCheck.ok) {
      return this.#failBudgetOverflow({
        stepId, toolName, slot: primarySlot, requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        message: `Context budget exceeded committing ${primarySlot} (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      });
    }
    applyState();
    for (const item of batch) this.#setSlotBytes(item.slot, item.bytes);
    return this.#okWrite();
  }

  recordEmergencyBudgetOverflow(params: {
    stepId: string; toolName: CoverageGap['toolName']; slot: string; requestedBytes: number; remainingBudgetBytes: number;
  }): EmergencyDiagnosticWriteResult {
    const allowedEmergencyBytes = this.#maxTotalBytesForBatch([EMERGENCY_DIAGNOSTIC_SLOT], true);
    if (allowedEmergencyBytes < 2) {
      return {
        recorded: false, code: 'CONTEXT_BUDGET_EXCEEDED',
        message: `Emergency diagnostic reserve unavailable (${allowedEmergencyBytes} bytes remaining in maxContextBytes=${this.#maxContextBytes}).`,
      };
    }

    const safeStepId = typeof params.stepId === 'string' ? params.stepId.slice(0, 64) : 'unknown';
    const safeSlot = typeof params.slot === 'string' ? params.slot.slice(0, 64) : 'unknown';
    const safeRequested = Number.isFinite(params.requestedBytes) ? Math.max(0, Math.trunc(params.requestedBytes)) : 0;
    const safeRemaining = Number.isFinite(params.remainingBudgetBytes) ? Math.max(0, Math.trunc(params.remainingBudgetBytes)) : 0;

    const tryCommitList = (candidateList: BudgetOverflowDiagnostic[]) => {
      const san = this.#sanitize<ReadonlyArray<Readonly<BudgetOverflowDiagnostic>>>(candidateList, true, allowedEmergencyBytes);
      if (!san.ok) return { ok: false as const, code: san.code, message: san.message };
      const check = this.#checkAtomicBatchBudget([{ slot: EMERGENCY_DIAGNOSTIC_SLOT, bytes: san.utf8Bytes }], true);
      if (!check.ok) {
        return { ok: false as const, code: 'CONTEXT_BUDGET_EXCEEDED' as const, message: `Emergency diagnostic (${check.requestedBytes}B) exceeds reserved slice (${check.remainingBudgetBytes}B).` };
      }
      this.#budgetOverflowDiagnostics.splice(0, this.#budgetOverflowDiagnostics.length, ...san.value);
      this.#setSlotBytes(EMERGENCY_DIAGNOSTIC_SLOT, san.utf8Bytes);
      return { ok: true as const };
    };

    const makeOverflowRec = (sid: string, slotName: string, overflowCount: number): BudgetOverflowDiagnostic => ({
      code: 'CONTEXT_BUDGET_EXCEEDED', stepId: sid, toolName: params.toolName, slot: slotName,
      requestedBytes: safeRequested, remainingBudgetBytes: safeRemaining, overflowCount,
    });
    const next = this.#budgetOverflowDiagnostics.map((d) => ({ ...d }));
    const matchIdx = next.findIndex((d) => d.stepId === safeStepId && d.slot === safeSlot);
    if (matchIdx >= 0) {
      next[matchIdx] = makeOverflowRec(safeStepId, safeSlot, next[matchIdx].overflowCount + 1);
    } else {
      const prior = next.length >= MAX_EMERGENCY_DIAGNOSTIC_RECORDS ? next.shift()!.overflowCount : 0;
      next.push(makeOverflowRec(safeStepId, safeSlot, 1 + prior));
    }

    const first = tryCommitList(next);
    if (first.ok) return { recorded: true };
    if (first.code !== 'CONTEXT_BUDGET_EXCEEDED') return { recorded: false, code: first.code, message: first.message };

    const cumulativeCount = this.#budgetOverflowDiagnostics.reduce((acc, d) => acc + d.overflowCount, 0) + 1;
    const single = tryCommitList([makeOverflowRec(safeStepId.slice(0, 32), safeSlot.slice(0, 32), cumulativeCount)]);
    return single.ok ? { recorded: true } : { recorded: false, code: single.code, message: single.message };
  }

  #recordBudgetExceededGap(params: {
    stepId: string; toolName: CoverageGap['toolName']; slot: string; requestedBytes: number; remainingBudgetBytes: number;
  }): EmergencyDiagnosticWriteResult {
    const res = this.recordEmergencyBudgetOverflow(params);
    this.appendDegradedReason(`${params.stepId}: CONTEXT_BUDGET_EXCEEDED:${params.slot}`);
    return res;
  }

  #verifyProjectIdentity(
    projectId: string,
    projectPath: string,
    allowedRoots?: readonly string[],
  ): { ok: true; canonicalPath: string } | { ok: false; message: string } {
    const effectiveRoots = allowedRoots ? [...allowedRoots] : this.#allowedRoots ? [...this.#allowedRoots] : undefined;
    const pid = trimString(projectId);
    const ppath = trimString(projectPath);
    if (!pid || pid !== this.#authorizedProjectId) {
      return { ok: false, message: `Project ID "${pid}" does not match authorizedProjectId "${this.#authorizedProjectId}".` };
    }
    if (!ppath) return { ok: false, message: 'Project path is required for context write verification.' };
    try {
      const real = resolveTrustedProjectPath(resolveEprj3Target(ppath, { allowedRoots: effectiveRoots }).rootDir, { allowedRoots: effectiveRoots }).realPath;
      const authReal = resolveTrustedProjectPath(resolveEprj3Target(this.#authorizedProjectPath, { allowedRoots: effectiveRoots }).rootDir, { allowedRoots: effectiveRoots }).realPath;
      if (!sameCanonicalPath(real, authReal)) return { ok: false, message: 'Canonical project path does not match authorizedProjectPath (cross-project write blocked).' };
      if (basename(real) !== this.#authorizedProjectId) return { ok: false, message: 'Canonical project basename does not match authorizedProjectId.' };
      return { ok: true, canonicalPath: real };
    } catch (err) {
      return { ok: false, message: `Project path verification failed: ${err instanceof Error ? err.message : 'invalid path'}` };
    }
  }

  #verifyPersistedScanRecord(params: {
    scanId: string; store?: WorkflowStore; allowedRoots?: readonly string[]; callerSuppliedRecord?: ScanRecord;
  }): { ok: true; scanRecord: ScanRecord } | { ok: false; message: string } {
    const boundStore = this.#store;
    if (!(boundStore instanceof WorkflowStore) || typeof boundStore.getScan !== 'function') {
      return { ok: false, message: 'Context is not bound to a trusted WorkflowStore instance (fail-closed).' };
    }
    if (params.store !== undefined && params.store !== boundStore) {
      return { ok: false, message: 'Caller-supplied store does not match the Context-bound WorkflowStore instance (store substitution denied).' };
    }
    const scanId = trimString(params.scanId);
    if (!scanId) return { ok: false, message: 'scanId must be a non-empty string.' };
    const persisted = boundStore.getScan(scanId);
    if (!persisted) return { ok: false, message: `Persisted ScanRecord "${scanId}" does not exist in WorkflowStore.` };
    if (persisted.scanId !== scanId) return { ok: false, message: `Persisted ScanRecord scanId mismatch ("${persisted.scanId}" !== "${scanId}").` };

    const projCheck = this.#verifyProjectIdentity(persisted.projectId, persisted.projectPath, params.allowedRoots);
    if (!projCheck.ok) return { ok: false, message: `Persisted ScanRecord "${scanId}" failed project ownership check: ${projCheck.message}` };

    if (params.callerSuppliedRecord !== undefined) {
      const s = params.callerSuppliedRecord;
      if (!s || typeof s !== 'object' || s.scanId !== persisted.scanId || s.projectId !== persisted.projectId || s.sourceHash !== persisted.sourceHash) {
        return { ok: false, message: `Caller-supplied ScanRecord for "${scanId}" does not match authoritative WorkflowStore record (forged record rejected).` };
      }
      const sProj = this.#verifyProjectIdentity(s.projectId, s.projectPath, params.allowedRoots);
      if (!sProj.ok || !sameCanonicalPath(sProj.canonicalPath, projCheck.canonicalPath)) {
        return { ok: false, message: `Caller-supplied ScanRecord path for "${scanId}" does not match authorized canonical path.` };
      }
    }
    return { ok: true, scanRecord: persisted };
  }

  reservePromptBudget(bytes: number): ContextWriteResult {
    if (!isNonNegativeFiniteInteger(bytes)) {
      return failWrite('INVALID_CONTEXT_DATA', 'promptReserved', 'Prompt budget reservation must be a finite non-negative integer.');
    }
    const check = this.#checkAtomicBatchBudget([{ slot: 'promptReserved', bytes }], false);
    if (!check.ok) {
      return this.#failBudgetOverflow({
        stepId: this.#currentStepId ?? 'context_engine', toolName: 'context_engine', slot: 'promptReserved',
        requestedBytes: check.requestedBytes, remainingBudgetBytes: check.remainingBudgetBytes,
        message: `Cannot reserve ${bytes} bytes for prompt input (${check.remainingBudgetBytes} bytes remaining).`,
      });
    }
    this.#setSlotBytes('promptReserved', bytes);
    return this.#okWrite();
  }

  #commitSingleNormalSlot(slot: ContextSlotName, payloadToMeasure: unknown, apply: () => void): ContextWriteResult {
    const maxForSlot = this.#maxTotalBytesForBatch([slot], false);
    if (maxForSlot < 2) {
      return failWrite('CONTEXT_BUDGET_EXCEEDED', slot, `Normal context budget exhausted for ${slot} (${maxForSlot} bytes remaining; emergency diagnostic reserve protected).`, { requestedBytes: 2, remainingBudgetBytes: maxForSlot });
    }
    const measured = this.#sanitize(payloadToMeasure, false, maxForSlot);
    if (!measured.ok) {
      return failWrite(measured.code, slot, measured.message, {
        ...(measured.requestedBytes !== undefined ? { requestedBytes: measured.requestedBytes } : {}),
        remainingBudgetBytes: maxForSlot,
      });
    }
    const check = this.#checkAtomicBatchBudget([{ slot, bytes: measured.utf8Bytes }], false);
    if (!check.ok) {
      return failWrite('CONTEXT_BUDGET_EXCEEDED', slot, `Context budget exceeded updating ${slot} (${check.requestedBytes} > ${check.remainingBudgetBytes}).`, { requestedBytes: check.requestedBytes, remainingBudgetBytes: check.remainingBudgetBytes });
    }
    apply();
    this.#setSlotBytes(slot, measured.utf8Bytes);
    return this.#okWrite();
  }

  #measureAndCommitStepResultsMap(candidateMap: Map<string, Readonly<StepExecutionRecord>>): ContextWriteResult {
    const compactAll: Record<string, unknown> = {};
    for (const [id, r] of candidateMap.entries()) compactAll[id] = buildCompactStepRecord(r as StepExecutionRecord);
    return this.#commitSingleNormalSlot('stepResults', compactAll, () => {
      this.#stepResults.clear();
      for (const [id, r] of candidateMap.entries()) this.#stepResults.set(id, r);
    });
  }

  initStepRecord(record: StepExecutionRecord): ContextWriteResult {
    if (record.output !== undefined) return failWrite('FORBIDDEN_CONTEXT_WRITE', 'stepResults', 'Raw tool output must not be stored on StepExecutionRecord.');
    const san = this.#sanitize<Readonly<StepExecutionRecord>>(buildCompactStepRecord(record), true, this.#maxContextBytes);
    if (!san.ok) return failWrite(san.code, 'stepResults', san.message);
    const candidateMap = new Map(this.#stepResults);
    candidateMap.set(record.stepId, san.value);
    return this.#measureAndCommitStepResultsMap(candidateMap);
  }

  getStepRecord(stepId: string): Readonly<StepExecutionRecord> | undefined {
    const rec = this.#stepResults.get(stepId);
    if (!rec) return undefined;
    const cloned = this.#sanitize<Readonly<StepExecutionRecord>>(buildCompactStepRecord(rec as StepExecutionRecord), true, this.#maxContextBytes);
    if (!cloned.ok) throw new Error(`Context error [CONTEXT_SNAPSHOT_FAILED]: failed to clone step record "${stepId}".`);
    return cloned.value;
  }

  getAllStepRecords(): ReadonlyArray<Readonly<StepExecutionRecord>> {
    const out: Readonly<StepExecutionRecord>[] = [];
    for (const id of this.#stepResults.keys()) { const rec = this.getStepRecord(id); if (rec) out.push(rec); }
    return Object.freeze(out);
  }

  tryUpdateStepRecord(
    stepId: string,
    updater: (rec: StepExecutionRecord) => void,
  ): (ContextWriteResult & { readonly ok: true; readonly record: Readonly<StepExecutionRecord> }) | (ContextWriteResult & { readonly ok: false }) {
    const existing = this.#stepResults.get(stepId);
    if (!existing) return failWrite('INVALID_CONTEXT_DATA', 'stepResults', `Unknown stepId "${stepId}".`);
    const draftClone = this.#sanitize<StepExecutionRecord>(buildCompactStepRecord(existing as StepExecutionRecord), false, this.#maxContextBytes);
    if (!draftClone.ok) return failWrite(draftClone.code, 'stepResults', draftClone.message);
    const draft = draftClone.value;
    updater(draft);
    if (draft.output !== undefined) {
      return failWrite('FORBIDDEN_CONTEXT_WRITE', 'stepResults', `Storing raw "output" on StepExecutionRecord ("${stepId}") is forbidden; use dedicated verified context slots.`);
    }
    const san = this.#sanitize<Readonly<StepExecutionRecord>>(buildCompactStepRecord(draft), true, this.#maxContextBytes);
    if (!san.ok) return failWrite(san.code, 'stepResults', san.message);
    const candidateMap = new Map(this.#stepResults);
    candidateMap.set(stepId, san.value);
    const commitRes = this.#measureAndCommitStepResultsMap(candidateMap);
    return commitRes.ok ? { ...commitRes, record: san.value } : commitRes;
  }

  updateStepRecord(stepId: string, updater: (rec: StepExecutionRecord) => void): Readonly<StepExecutionRecord> {
    const res = this.tryUpdateStepRecord(stepId, updater);
    if (!res.ok) throw new Error(`Context error [${res.code}]: ${res.message}`);
    return res.record;
  }

  #appendNormalListSlot<T>(slot: 'coverageGaps' | 'degradedReasons', targetList: T[], item: T, sanitizeItemFirst: boolean): ContextWriteResult {
    let cleanItem = item;
    if (sanitizeItemFirst) {
      const maxForSlot = this.#maxTotalBytesForBatch([slot], false);
      if (maxForSlot < 2) {
        return failWrite('CONTEXT_BUDGET_EXCEEDED', slot, `Normal context budget exhausted for ${slot} (${maxForSlot} bytes remaining; emergency diagnostic reserve protected).`, { requestedBytes: 2, remainingBudgetBytes: maxForSlot });
      }
      const sanItem = this.#sanitize<T>(item, true, maxForSlot);
      if (!sanItem.ok) {
        return failWrite(sanItem.code, slot, sanItem.message, {
          ...(sanItem.requestedBytes !== undefined ? { requestedBytes: sanItem.requestedBytes } : {}),
          remainingBudgetBytes: maxForSlot,
        });
      }
      cleanItem = sanItem.value;
    }
    return this.#commitSingleNormalSlot(slot, [...targetList, cleanItem], () => { targetList.push(cleanItem); });
  }

  appendCoverageGap(gap: CoverageGap): ContextWriteResult {
    return this.#appendNormalListSlot('coverageGaps', this.#coverageGaps, gap, true);
  }

  appendDegradedReason(reason: string): ContextWriteResult {
    if (typeof reason !== 'string' || !reason.trim()) {
      return failWrite('INVALID_CONTEXT_DATA', 'degradedReasons', 'Degraded reason must be a non-empty string.');
    }
    return this.#appendNormalListSlot('degradedReasons', this.#degradedReasons, reason, false);
  }

  writeProtectedSlotGuard(slotName: string) {
    return failWrite('FORBIDDEN_CONTEXT_WRITE', slotName, `Direct write to protected/controlled context slot "${slotName}" is strictly forbidden; use authorized Executor commit methods only.`);
  }

  #guardCommitIdentity(
    slot: string,
    params: { readonly stepId: string; readonly projectId: string; readonly projectPath: string; readonly allowedRoots?: readonly string[] },
    requiredStepId?: string,
  ): ContextWriteResult | null {
    if (!params || typeof params !== 'object') return failWrite('INVALID_CONTEXT_DATA', slot, `${slot} commit params must be a plain object.`);
    if (requiredStepId && params.stepId !== requiredStepId) {
      return failWrite('FORBIDDEN_CONTEXT_WRITE', slot, `Only "${requiredStepId}" may write ${slot} (got "${String(params.stepId)}").`);
    }
    const proj = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    return proj.ok ? null : failWrite('CROSS_PROJECT_DENIED', slot, proj.message);
  }

  commitCandidateFindings(params: CommitCandidateFindingsParams): ContextWriteResult {
    const guard = this.#guardCommitIdentity('candidateFindings', params, 'step_semantic_review');
    if (guard) return guard;
    if (!Array.isArray(params.candidates)) return failWrite('INVALID_CONTEXT_DATA', 'candidateFindings', 'candidates must be an array of UnverifiedCandidateFinding objects.');
    if (params.candidates.length > MAX_FINDINGS_PER_RESPONSE) {
      return failWrite('INVALID_CONTEXT_DATA', 'candidateFindings', `candidates length (${params.candidates.length}) exceeds MAX_FINDINGS_PER_RESPONSE (${MAX_FINDINGS_PER_RESPONSE}).`);
    }

    const batch = this.#sanitizeNormalBatch({
      stepId: params.stepId, toolName: 'context_engine', primarySlot: 'candidateFindings',
      entries: [{ slot: 'candidateFindings', value: params.candidates }],
    });
    if (!batch.ok) return batch.result;
    const candidates = batch.values[0] as ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
    for (let i = 0; i < candidates.length; i++) {
      const err = validateCandidateItem(candidates[i], i);
      if (err) return err;
    }
    return this.#commitBatchSlots(params.stepId, 'context_engine', 'candidateFindings', [{ slot: 'candidateFindings', bytes: batch.bytes[0] }], () => {
      this.#candidateFindings = candidates;
      this.#candidateFindingsCommitted = true;
    });
  }

  commitValidatedFindings(params: CommitValidatedFindingsParams): ContextWriteResult {
    const guard = this.#guardCommitIdentity('validatedFindings', params, 'step_validate_findings');
    if (guard) return guard;
    const scanRecCheck = this.#verifyPersistedScanRecord({ scanId: params.scanId, store: params.store, allowedRoots: params.allowedRoots });
    if (!scanRecCheck.ok) return failWrite('CROSS_PROJECT_DENIED', 'validatedFindings', scanRecCheck.message);
    const authoritativeScan = scanRecCheck.scanRecord;

    const scanStepRec = this.#stepResults.get('step_scan');
    if (!scanStepRec || scanStepRec.status !== 'OK') return failWrite('FORBIDDEN_CONTEXT_WRITE', 'validatedFindings', `Cannot commit validatedFindings while "step_scan" status is "${scanStepRec?.status ?? 'MISSING'}" (must be "OK").`);
    if (!this.#scanVerified || !trimString(this.#scanId)) return failWrite('FORBIDDEN_CONTEXT_WRITE', 'validatedFindings', 'Cannot commit validatedFindings before current scan is verified in Context (fail-closed).');
    if (typeof params.scanId !== 'string' || params.scanId !== this.#scanId || authoritativeScan.scanId !== this.#scanId) {
      return failWrite('CROSS_PROJECT_DENIED', 'validatedFindings', `Validated findings scanId "${String(params.scanId)}" does not match current verified Context scanId "${this.#scanId}".`);
    }
    const semanticRec = this.#stepResults.get('step_semantic_review');
    if (!semanticRec || semanticRec.status !== 'OK') return failWrite('FORBIDDEN_CONTEXT_WRITE', 'validatedFindings', `Cannot commit validatedFindings while "step_semantic_review" status is "${semanticRec?.status ?? 'MISSING'}" (must be "OK").`);
    if (!Array.isArray(params.findings)) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindings', 'findings must be an array of VerifiedAuditFinding objects.');
    if (params.findings.length > MAX_FINDINGS_PER_RESPONSE) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindings', `findings length (${params.findings.length}) exceeds MAX_FINDINGS_PER_RESPONSE (${MAX_FINDINGS_PER_RESPONSE}).`);

    if (!isStrictPlainObject(params.stats) || Object.getOwnPropertySymbols(params.stats).length > 0) {
      return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', 'stats must be a plain object with non-negative finite integer counts.');
    }
    const extractedStats: Record<string, number> = {};
    for (const key of Object.getOwnPropertyNames(params.stats)) {
      if (DANGEROUS_KEY_NAMES.has(key) || !ALLOWED_VALIDATED_STATS_KEYS.has(key)) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', `stats contains unsupported or dangerous property "${key}".`);
      const desc = Object.getOwnPropertyDescriptor(params.stats, key);
      if (!isOwnDataDescriptor(desc) || !desc.enumerable) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', `stats.${key} must be an enumerable plain data property.`);
      if (!isNonNegativeFiniteInteger(desc.value)) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', `stats.${key} must be a non-negative finite integer.`);
      extractedStats[key] = desc.value;
    }
    for (const req of ALLOWED_VALIDATED_STATS_KEYS) {
      if (!(req in extractedStats)) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', `stats is missing required field "${req}".`);
    }
    const { rawItemCount, validatedCount, hallucinationDroppedCount, unrelatedNetDroppedCount, duplicateDroppedCount } = extractedStats;
    if (validatedCount !== params.findings.length || validatedCount + hallucinationDroppedCount + duplicateDroppedCount !== rawItemCount || unrelatedNetDroppedCount > hallucinationDroppedCount) {
      return failWrite('INVALID_CONTEXT_DATA', 'validatedFindingsMeta', `Stats conservation violated (raw=${rawItemCount}, validated=${validatedCount}, findings=${params.findings.length}, hallucination=${hallucinationDroppedCount}, unrelatedNet=${unrelatedNetDroppedCount}, duplicate=${duplicateDroppedCount}).`);
    }

    const normRes = normalizeOptionalUndefinedOnValidatedFindings(params.findings);
    if (!normRes.ok) return failWrite('INVALID_CONTEXT_DATA', 'validatedFindings', normRes.message);

    const metadataObj: ValidatedFindingsMetadata = {
      scanId: authoritativeScan.scanId, rawItemCount, validatedCount, hallucinationDroppedCount, unrelatedNetDroppedCount, duplicateDroppedCount,
    };
    const batch = this.#sanitizeNormalBatch({
      stepId: params.stepId, toolName: 'validate_findings', primarySlot: 'validatedFindings',
      entries: [{ slot: 'validatedFindingsMeta', value: metadataObj }, { slot: 'validatedFindings', value: normRes.value }],
    });
    if (!batch.ok) return batch.result;

    const metaVal = batch.values[0] as Readonly<ValidatedFindingsMetadata>;
    const findingsVal = batch.values[1] as ReadonlyArray<VerifiedAuditFinding>;
    for (let i = 0; i < findingsVal.length; i++) {
      const err = validateVerifiedFinding(findingsVal[i], i);
      if (err) return err;
    }
    return this.#commitBatchSlots(
      params.stepId, 'validate_findings', 'validatedFindings',
      [{ slot: 'validatedFindings', bytes: batch.bytes[1] }, { slot: 'validatedFindingsMeta', bytes: batch.bytes[0] }],
      () => { this.#validatedFindings = findingsVal; this.#validatedFindingsMeta = metaVal; },
    );
  }

  commitScanResult(params: CommitScanResultParams): ContextWriteResult {
    const guard = this.#guardCommitIdentity('scanMeta', params);
    if (guard) return guard;
    const scanRecCheck = this.#verifyPersistedScanRecord({
      scanId: params.scanId, store: params.store, allowedRoots: params.allowedRoots, callerSuppliedRecord: params.verifiedScanRecord,
    });
    if (!scanRecCheck.ok) return failWrite('CROSS_PROJECT_DENIED', 'scanMeta', scanRecCheck.message);
    const authoritativeScan = scanRecCheck.scanRecord;

    const authoritativeSourceHash = trimString(authoritativeScan.sourceHash) || undefined;
    if (params.sourceHash !== undefined) {
      const callerHash = trimString(params.sourceHash);
      if (!callerHash || !authoritativeSourceHash || callerHash !== authoritativeSourceHash) {
        return failWrite('CROSS_PROJECT_DENIED', 'scanMeta', `Caller-supplied sourceHash does not match authoritative WorkflowStore ScanRecord.sourceHash for "${authoritativeScan.scanId}".`);
      }
    }
    if (!Array.isArray(params.deterministicFindings)) return failWrite('INVALID_CONTEXT_DATA', 'deterministicFindings', 'deterministicFindings must be an array of plain finding objects.');

    const scanMetaObj = { scanId: authoritativeScan.scanId, ...(authoritativeSourceHash ? { sourceHash: authoritativeSourceHash } : {}) };
    const batch = this.#sanitizeNormalBatch({
      stepId: params.stepId, toolName: 'scan', primarySlot: 'deterministicFindings',
      entries: [{ slot: 'scanMeta', value: scanMetaObj }, { slot: 'deterministicFindings', value: params.deterministicFindings }],
    });
    if (!batch.ok) return batch.result;

    const findingsVal = batch.values[1] as ReadonlyArray<Record<string, unknown>>;
    for (const item of findingsVal) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return failWrite('INVALID_CONTEXT_DATA', 'deterministicFindings', 'Every deterministicFinding must be a plain JSON object.');
      if (item.source === 'llm' || item.evidenceStatus === 'CANDIDATE_UNVERIFIED') return failWrite('FORBIDDEN_CONTEXT_WRITE', 'deterministicFindings', 'Candidate/LLM findings must never be written into deterministicFindings.');
    }
    return this.#commitBatchSlots(
      params.stepId, 'scan', 'deterministicFindings',
      [{ slot: 'scanMeta', bytes: batch.bytes[0] }, { slot: 'deterministicFindings', bytes: batch.bytes[1] }],
      () => { this.#scanId = authoritativeScan.scanId; this.#scanVerified = true; this.#sourceHash = authoritativeSourceHash; this.#deterministicFindings = findingsVal; },
    );
  }

  commitInspectResult(params: CommitInspectResultParams): ContextWriteResult {
    const guard = this.#guardCommitIdentity('inspectSummary', params);
    if (guard) return guard;
    if (!params.rawOutput || typeof params.rawOutput !== 'object' || Array.isArray(params.rawOutput)) {
      return failWrite('INVALID_CONTEXT_DATA', 'inspectSummary', 'inspect_project output must be a plain JSON object.');
    }
    const projectedSummary: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(params.rawOutput)) {
      if (!BOUNDED_INSPECT_SUMMARY_KEYS.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(params.rawOutput, key);
      if (!isOwnDataDescriptor(desc)) return failWrite('INVALID_CONTEXT_DATA', 'inspectSummary', `Accessor property "${key}" forbidden in inspect_project output.`);
      if (desc.value !== undefined) projectedSummary[key] = desc.value;
    }
    const batch = this.#sanitizeNormalBatch({
      stepId: params.stepId, toolName: 'inspect_project', primarySlot: 'inspectSummary',
      entries: [{ slot: 'inspectCoverage', value: params.inspectCoverage }, { slot: 'inspectSummary', value: projectedSummary }],
    });
    if (!batch.ok) return batch.result;
    return this.#commitBatchSlots(
      params.stepId, 'inspect_project', 'inspectSummary',
      [{ slot: 'inspectSummary', bytes: batch.bytes[1] }, { slot: 'inspectCoverage', bytes: batch.bytes[0] }],
      () => { this.#inspectCoverage = batch.values[0] as Readonly<InspectCoverageMetadata>; this.#inspectSummary = batch.values[1] as Readonly<Record<string, unknown>>; },
    );
  }

  commitDatasheetResult(params: CommitDatasheetResultParams): ContextWriteResult {
    const guard = this.#guardCommitIdentity('datasheetFacts', params);
    if (guard) return guard;
    if (!Array.isArray(params.facts) || !Array.isArray(params.warnings)) return failWrite('INVALID_CONTEXT_DATA', 'datasheetFacts', 'query_datasheet facts and warnings must be arrays.');
    const batch = this.#sanitizeNormalBatch({
      stepId: params.stepId, toolName: 'query_datasheet', primarySlot: 'datasheetFacts',
      entries: [{ slot: 'datasheetCoverage', value: params.coverage }, { slot: 'datasheetWarnings', value: params.warnings }, { slot: 'datasheetFacts', value: params.facts }],
    });
    if (!batch.ok) return batch.result;
    return this.#commitBatchSlots(
      params.stepId, 'query_datasheet', 'datasheetFacts',
      [{ slot: 'datasheetFacts', bytes: batch.bytes[2] }, { slot: 'datasheetWarnings', bytes: batch.bytes[1] }, { slot: 'datasheetCoverage', bytes: batch.bytes[0] }],
      () => {
        this.#datasheetCoverage = batch.values[0] as Readonly<DatasheetCoverageMetadata>;
        this.#datasheetWarnings = batch.values[1] as ReadonlyArray<string>;
        this.#datasheetFacts = batch.values[2] as ReadonlyArray<Record<string, unknown>>;
      },
    );
  }

  resolveStepArgs(params: ResolveStepArgsParams): ResolveStepArgsResult {
    const { step, stepsById, store, allowedRoots } = params;
    const stepIdCheck = inspectOwnDataProperty(step, 'stepId', true);
    if (!stepIdCheck.ok || typeof stepIdCheck.value !== 'string' || !stepIdCheck.value.trim()) {
      return { ok: false, code: 'INVALID_CONTEXT_REF', message: stepIdCheck.ok ? 'Step "stepId" must be a non-empty string.' : stepIdCheck.message };
    }
    const stepId = stepIdCheck.value;
    const tplCheck = inspectOwnDataProperty(step, 'argsTemplate', false);
    if (!tplCheck.ok) return { ok: false, code: 'INVALID_CONTEXT_REF', message: `Step "${stepId}" rejected: ${tplCheck.message}` };
    const rawTemplate: unknown = !tplCheck.present || tplCheck.value === undefined ? {} : tplCheck.value;
    if (rawTemplate === null || typeof rawTemplate !== 'object' || Array.isArray(rawTemplate)) {
      return { ok: false, code: 'INVALID_CONTEXT_REF', message: `Step "${stepId}" argsTemplate must be a plain JSON object.` };
    }

    const failArgsBudget = (requestedBytes: number, remainingBudgetBytes: number, message: string): ResolveStepArgsResult => {
      const diag = this.#recordBudgetExceededGap({ stepId, toolName: 'context_engine', slot: 'resolvedArgs', requestedBytes, remainingBudgetBytes });
      return {
        ok: false, code: 'CONTEXT_BUDGET_EXCEEDED', emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}), message,
      };
    };
    const mapArgsSanitizeErr = (
      res: Extract<JsonSanitizeResult<unknown>, { readonly ok: false }>,
      allowed: number,
      budgetMsg: string,
      otherMsg: string,
      forceSerErr = false,
    ): ResolveStepArgsResult =>
      res.code === 'CONTEXT_BUDGET_EXCEEDED'
        ? failArgsBudget(res.requestedBytes ?? allowed + 1, allowed, budgetMsg)
        : { ok: false, code: forceSerErr || res.code === 'CONTEXT_SERIALIZATION_ERROR' ? 'CONTEXT_SERIALIZATION_ERROR' : 'INVALID_CONTEXT_REF', message: otherMsg };

    const maxTemplateBytes = this.#maxTotalBytesForBatch(['resolvedArgs'], false);
    if (maxTemplateBytes < 2) {
      return failArgsBudget(2, maxTemplateBytes, `Step "${stepId}" resolvedArgs cannot fit in remaining context budget (${maxTemplateBytes} bytes).`);
    }
    const sanitizedTemplate = this.#sanitize<Record<string, unknown>>(rawTemplate, false, maxTemplateBytes);
    if (!sanitizedTemplate.ok) {
      return mapArgsSanitizeErr(sanitizedTemplate, maxTemplateBytes, `Step "${stepId}" argsTemplate exceeded context byte budget: ${sanitizedTemplate.message}`, `Step "${stepId}" argsTemplate validation failed: ${sanitizedTemplate.message}`);
    }

    const refErr = (message: string) => ({ ok: false as const, code: 'INVALID_CONTEXT_REF' as const, message });
    const verifyAncestorAndScan = (ancestorId: string, refLabel: string): { ok: true; scanId: string } | { ok: false; code: 'INVALID_CONTEXT_REF'; message: string } => {
      if (!stepsById.has(ancestorId) || !isStepAncestor(ancestorId, stepId, stepsById)) {
        return refErr(`Step "${stepId}" cannot reference ${refLabel} because "${ancestorId}" is not a DAG ancestor.`);
      }
      const ancRec = this.#stepResults.get(ancestorId);
      if (!ancRec || ancRec.status !== 'OK') return refErr(`Step "${stepId}" cannot reference ${refLabel} while "${ancestorId}" status is "${ancRec?.status ?? 'MISSING'}" (must be "OK").`);
      if (!this.#scanVerified || !trimString(this.#scanId)) return refErr(`Step "${stepId}" requires verified $context.scanId for ${refLabel}.`);
      const recCheck = this.#verifyPersistedScanRecord({ scanId: this.#scanId!, store, allowedRoots });
      return recCheck.ok ? { ok: true, scanId: recCheck.scanRecord.scanId } : refErr(`Step "${stepId}" ${refLabel} failed ScanRecord verification: ${recCheck.message}`);
    };

    const resolveScanIdRef = (): { ok: true; value: string } | { ok: false; code: 'INVALID_CONTEXT_REF'; message: string } => {
      const check = verifyAncestorAndScan('step_scan', '$context.scanId');
      return check.ok ? { ok: true, value: check.scanId } : check;
    };

    const resolveCandidateFindingsRef = (): { ok: true; value: Record<string, unknown>[] } | { ok: false; code: 'INVALID_CONTEXT_REF' | 'CONTEXT_SERIALIZATION_ERROR'; message: string } => {
      if (stepId !== 'step_validate_findings') return refErr(`Step "${stepId}" is forbidden from referencing $context.candidateFindings (only "step_validate_findings" allowed).`);
      for (const [prop, expected] of [['toolName', 'validate_findings'], ['locked', true], ['origin', 'deterministic_baseline']] as const) {
        const chk = inspectOwnDataProperty(step, prop, true);
        if (!chk.ok || chk.value !== expected) return refErr(`Step "${stepId}" cannot reference $context.candidateFindings because ${prop} must be ${JSON.stringify(expected)}.`);
      }
      const ancCheck = verifyAncestorAndScan('step_semantic_review', '$context.candidateFindings');
      if (!ancCheck.ok) return ancCheck;
      if (!this.#candidateFindingsCommitted || this.#candidateFindings.length === 0) {
        return refErr(`Step "${stepId}" cannot reference $context.candidateFindings because no committed candidateFindings are present.`);
      }
      const adapted: Record<string, unknown>[] = [];
      for (const c of this.#candidateFindings) {
        const cloned = this.#sanitize<Record<string, unknown>>(c.raw, false, this.#maxContextBytes);
        if (!cloned.ok) return { ok: false, code: 'CONTEXT_SERIALIZATION_ERROR', message: `Step "${stepId}" failed to clone $context.candidateFindings raw payload: ${cloned.message}` };
        adapted.push(cloned.value);
      }
      return { ok: true, value: adapted };
    };

    let candidateFindingsRefCount = 0;
    const resolveNode = (node: unknown, isTopScanPath: boolean, isTopFindingsSlot: boolean): { ok: true; value: unknown } | { ok: false; code: 'INVALID_CONTEXT_REF' | 'CONTEXT_SERIALIZATION_ERROR'; message: string } => {
      if (typeof node === 'string') {
        if (isTopScanPath) return node.includes('$context.') ? refErr(`Step "${stepId}" cannot reference "${node}" in projectPath.`) : { ok: true, value: this.#authorizedProjectPath };
        if (node === '$context.scanId') return resolveScanIdRef();
        if (node === '$context.candidateFindings') {
          if (!isTopFindingsSlot) return refErr(`Step "${stepId}" may only reference $context.candidateFindings strictly as top-level argsTemplate.findings.`);
          if (++candidateFindingsRefCount > 1) return refErr(`Step "${stepId}" cannot reference $context.candidateFindings more than once.`);
          return resolveCandidateFindingsRef();
        }
        return node.includes('$context.') ? refErr(`Step "${stepId}" contains unsupported, dangerous, or interpolated context reference "${node}".`) : { ok: true, value: node };
      }
      if (Array.isArray(node)) {
        const arr: unknown[] = [];
        for (const item of node) { const r = resolveNode(item, false, false); if (!r.ok) return r; arr.push(r.value); }
        return { ok: true, value: arr };
      }
      if (node && typeof node === 'object') {
        const obj: Record<string, unknown> = {};
        for (const k of Object.getOwnPropertyNames(node)) {
          const r = resolveNode((node as Record<string, unknown>)[k], false, false);
          if (!r.ok) return r;
          obj[k] = r.value;
        }
        return { ok: true, value: obj };
      }
      return { ok: true, value: node };
    };

    const resolvedTop: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(sanitizedTemplate.value)) {
      const r = resolveNode(sanitizedTemplate.value[k], step.toolName === 'scan' && k === 'projectPath', k === 'findings');
      if (!r.ok) return r;
      resolvedTop[k] = r.value;
    }
    if (step.toolName === 'scan') resolvedTop.projectPath = this.#authorizedProjectPath;

    const compactArgs: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(resolvedTop)) {
      compactArgs[k] = step.toolName === 'scan' && k === 'projectPath' ? basename(this.#authorizedProjectPath) : resolvedTop[k];
    }

    const allowedResolvedBytes = this.#maxTotalBytesForBatch(['resolvedArgs'], false);
    const compactSan = this.#sanitize<Readonly<Record<string, unknown>>>(compactArgs, true, allowedResolvedBytes);
    if (!compactSan.ok) {
      return mapArgsSanitizeErr(compactSan, allowedResolvedBytes, `Step "${stepId}" resolvedArgs exceeded context byte budget (${allowedResolvedBytes} bytes remaining).`, `Step "${stepId}" resolvedArgs measurement failed: ${compactSan.message}`);
    }

    const candidateResolvedObj: Record<string, unknown> = {};
    for (const [sid, val] of this.#resolvedArgsByStep.entries()) if (sid !== stepId) candidateResolvedObj[sid] = val;
    candidateResolvedObj[stepId] = compactSan.value;

    const totalRes = this.#sanitize(candidateResolvedObj, false, allowedResolvedBytes);
    if (!totalRes.ok) {
      return mapArgsSanitizeErr(totalRes, allowedResolvedBytes, `Cumulative resolvedArgs across steps exceeded context byte budget (${allowedResolvedBytes} bytes remaining).`, `Cumulative resolvedArgs measurement failed (fail-closed): ${totalRes.message}`, true);
    }

    const budgetCheck = this.#checkAtomicBatchBudget([{ slot: 'resolvedArgs', bytes: totalRes.utf8Bytes }], false);
    if (!budgetCheck.ok) {
      return failArgsBudget(budgetCheck.requestedBytes, budgetCheck.remainingBudgetBytes, `Cumulative resolvedArgs (${budgetCheck.requestedBytes} bytes) exceeded remaining context budget (${budgetCheck.remainingBudgetBytes} bytes).`);
    }

    this.#resolvedArgsByStep.set(stepId, compactSan.value);
    this.#setSlotBytes('resolvedArgs', totalRes.utf8Bytes);
    return { ok: true, args: resolvedTop };
  }

  tryGetSnapshot(): ContextSnapshotResult {
    const cloneStrict = <T>(val: T, slotLabel: string): { ok: true; value: T } | { ok: false; message: string } => {
      if (val === undefined) return { ok: true, value: val };
      const r = this.#sanitize<T>(val, true, this.#maxContextBytes);
      return r.ok ? { ok: true, value: r.value } : { ok: false, message: `Failed to safely clone snapshot slot "${slotLabel}" (${r.code}: ${r.message}).` };
    };

    const stepEntries: Array<readonly [string, Readonly<StepExecutionRecord>]> = [];
    for (const [id, rec] of this.#stepResults.entries()) {
      const clonedRec = cloneStrict(buildCompactStepRecord(rec as StepExecutionRecord), `stepResults.${id}`);
      if (!clonedRec.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: clonedRec.message };
      stepEntries.push([id, clonedRec.value as unknown as Readonly<StepExecutionRecord>]);
    }

    const slotsToClone: ReadonlyArray<readonly [string, unknown]> = [
      ['deterministicFindings', this.#deterministicFindings], ['candidateFindings', this.#candidateFindings],
      ['validatedFindings', this.#validatedFindings], ['validatedFindingsMeta', this.#validatedFindingsMeta],
      ['inspectSummary', this.#inspectSummary], ['inspectCoverage', this.#inspectCoverage],
      ['datasheetFacts', this.#datasheetFacts], ['datasheetWarnings', this.#datasheetWarnings],
      ['datasheetCoverage', this.#datasheetCoverage], ['coverageGaps', [...this.#coverageGaps]],
      ['budgetOverflowDiagnostics', [...this.#budgetOverflowDiagnostics]], ['degradedReasons', [...this.#degradedReasons]],
    ];
    const cloned: Record<string, unknown> = {};
    for (const [name, val] of slotsToClone) {
      const res = cloneStrict(val, name);
      if (!res.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: res.message };
      if (res.value !== undefined) cloned[name] = res.value;
    }

    const snapshot: PlanExecutionContext = Object.assign(
      {
        taskId: this.#taskId, planId: this.#planId, planDigest: this.#planDigest,
        authorizedProjectId: this.#authorizedProjectId, authorizedProjectPath: this.#authorizedProjectPath,
        providerAvailable: this.#providerAvailable, trustedExplicitFixPlanRequested: this.#trustedExplicitFixPlanRequested,
        startedAt: this.#startedAt, deadline: this.#deadline, maxContextBytes: this.#maxContextBytes,
        estimatedBytes: this.#estimatedBytes, scanVerified: this.#scanVerified,
        ...(this.#currentStepId !== undefined ? { currentStepId: this.#currentStepId } : {}),
        ...(this.#scanId !== undefined ? { scanId: this.#scanId } : {}),
        ...(this.#sourceHash !== undefined ? { sourceHash: this.#sourceHash } : {}),
        stepResults: createImmutableReadonlyMap(stepEntries),
      },
      cloned,
    ) as unknown as PlanExecutionContext;
    return { ok: true, snapshot: Object.freeze(snapshot) };
  }

  getSnapshot(): Readonly<PlanExecutionContext> {
    const res = this.tryGetSnapshot();
    if (!res.ok) throw new Error(`Context error [${res.code}]: ${res.message}`);
    return res.snapshot;
  }
}
