// SPDX-License-Identifier: AGPL-3.0-only
import { basename } from 'node:path';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { MAX_FINDINGS_PER_RESPONSE, type VerifiedAuditFinding } from '../evidence/schema.ts';
import { WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath } from '../security/pathGuard.ts';
import { isStepAncestor, type PlanStep, type PlanStepKind, type StepExecutionStatus } from './planner.ts';
import type {
  CommitCandidateFindingsParams,
  CommitValidatedFindingsParams,
  RawSemanticCandidateInput,
  SemanticCandidateProvenance,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
} from './semanticTypes.ts';
import type { ToolRetrySafety } from './types.ts';

export type {
  CommitCandidateFindingsParams,
  CommitValidatedFindingsParams,
  RawSemanticCandidateInput,
  SemanticCandidateProvenance,
  UnverifiedCandidateFinding,
  ValidatedFindingsMetadata,
};

export const DEFAULT_MAX_CONTEXT_BYTES = 512 * 1024; // 512 KiB
export const HARD_MAX_CONTEXT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_CONTEXT_TRAVERSAL_DEPTH = 32;
export const MAX_CONTEXT_TRAVERSAL_NODES = 10_000;
export const MAX_CONTEXT_STRING_BYTES = 256 * 1024; // 256 KiB single-string cap
export const MIN_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES = 256; // Minimum viable slice for a bounded emergency overflow record
export const MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES = 1024; // Budgets below 1 KiB cannot guarantee emergency diagnostic reserve
export const DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES = 1024; // 1 KiB dedicated exclusively to emergency budget overflow diagnostics
/** Alias retained for backwards compatibility with R1 callers. */
export const DEFAULT_DIAGNOSTIC_RESERVE_BYTES = DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES;
export const MAX_EMERGENCY_DIAGNOSTIC_RECORDS = 4;

const DANGEROUS_PROPERTY_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * First-edition strict `$context.*` whitelist.
 * Only paths with an explicit verified tool consumer are permitted.
 * `authorizedProjectPath`, `fixPlanId`, `steps.*`, and prototype keys are strictly forbidden.
 */
const INTERNAL_ALLOWED_CONTEXT_REF_PATHS: ReadonlySet<string> = new Set(['$context.scanId']);

/**
 * ONLY the dedicated `budgetOverflowDiagnostics` slot may draw from the reserved
 * emergency diagnostic slice. `stepResults`, `coverageGaps`, `degradedReasons`, and all
 * engineering data slots share the normal budget pool and can NEVER consume the emergency reserve.
 */
const EMERGENCY_DIAGNOSTIC_SLOT: ContextSlotName = 'budgetOverflowDiagnostics';

export function isAllowedContextRefPath(refPath: string): boolean {
  return typeof refPath === 'string' && INTERNAL_ALLOWED_CONTEXT_REF_PATHS.has(refPath);
}

export function listAllowedContextRefPaths(): readonly string[] {
  return Object.freeze(Array.from(INTERNAL_ALLOWED_CONTEXT_REF_PATHS));
}

export type CoverageGapCode =
  | 'INSPECT_TRUNCATED'
  | 'INSPECT_PIN_CONFLICT'
  | 'DATASHEET_NOT_FOUND'
  | 'DATASHEET_PARTS_UNMATCHED'
  | 'DATASHEET_PROFILE_UNVERIFIED'
  | 'DATASHEET_LOAD_WARNING'
  | 'DATASHEET_TRUNCATED'
  | 'DATASHEET_FACTS_TRUNCATED'
  | 'DATASHEET_WARNINGS_TRUNCATED'
  | 'CONTEXT_BUDGET_EXCEEDED';

export interface CoverageGap {
  readonly code: CoverageGapCode;
  readonly stepId: string;
  readonly toolName: 'inspect_project' | 'query_datasheet' | 'scan' | 'validate_findings' | 'context_engine';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Bounded emergency diagnostic record dedicated exclusively to `CONTEXT_BUDGET_EXCEEDED` events.
 * Stored in its own reserved slot (`budgetOverflowDiagnostics`) so ordinary `stepResults`,
 * `coverageGaps`, and `degradedReasons` can never starve budget-overflow visibility.
 */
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

export interface ComponentPolicyBreakdownEntry {
  readonly uniqueId: string;
  readonly designator: string;
  readonly partNumber?: string;
  readonly matched: boolean;
  readonly trustLevel?: 'BUILTIN_VERIFIED' | 'PROJECT_APPROVED' | 'PROJECT_UNVERIFIED' | 'INVALID';
  readonly profileId?: string;
  readonly profileSha256?: string;
  readonly approvalId?: string;
  readonly requirement: 'REQUIRED' | 'OPTIONAL' | 'NOT_APPLICABLE' | 'UNKNOWN';
  readonly blocking: boolean;
  readonly reasonCode: string;
  readonly basis: string;
  readonly affectedRules: readonly string[];
  readonly coveredRules?: readonly string[];
  readonly missingConstraintRules?: readonly string[];
}

export interface DatasheetCoverageMetadata {
  readonly found: boolean;
  readonly truncated: boolean;
  readonly policyVersion?: string;
  readonly trustModelVersion?: string;
  readonly approvedProjectProfileCount?: number;
  readonly unverifiedProjectProfileCount?: number;
  readonly invalidProjectProfileCount?: number;
  readonly unverifiedBlockingComponentCount?: number;
  readonly queriedComponentCount?: number;
  readonly matchedComponentCount?: number;
  readonly unmatchedComponentCount?: number;
  readonly requiredComponentCount?: number;
  readonly requiredMatchedCount?: number;
  readonly requiredUnmatchedCount?: number;
  readonly optionalComponentCount?: number;
  readonly optionalMatchedCount?: number;
  readonly optionalUnmatchedCount?: number;
  readonly notApplicableComponentCount?: number;
  readonly unknownComponentCount?: number;
  readonly blockingUnmatchedCount?: number;
  readonly nonBlockingUnmatchedCount?: number;
  readonly requiredCoverageRatio?: number | null;
  readonly optionalCoverageRatio?: number | null;
  readonly unknownComponentRefs?: readonly UnmatchedComponentRef[];
  readonly optionalDisclosures?: readonly ComponentPolicyBreakdownEntry[];
  readonly componentPolicyBreakdown?: readonly ComponentPolicyBreakdownEntry[];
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
  /** Deprecated for internal Context storage: raw tool outputs are never stored on StepExecutionRecord. */
  output?: unknown;
  source?: 'deterministic_tool' | 'controlled_datasheet' | 'llm_semantic_review' | 'evidence_validator' | 'report_synthesizer';
  errorCode?: string;
  errorMessage?: string;
  skipReason?: string;
  sideEffectUncertain?: boolean;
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
  /** Current accounted UTF-8 context bytes across all tracked slots. */
  readonly estimatedBytes?: number;
  currentStepId?: string;
  /** Verified scanId produced strictly after trusted step_scan succeeded and passed WorkflowStore + project check. */
  scanId?: string;
  scanVerified: boolean;
  sourceHash?: string;
  /** Deterministic rule findings from step_scan (strictly separate from candidateFindings and validatedFindings). */
  deterministicFindings: ReadonlyArray<Record<string, unknown>>;
  /** Unverified AI candidate findings from step_semantic_review (strictly separate from deterministicFindings and validatedFindings; Executor-owned). */
  candidateFindings: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
  /** Evidence-validated L3/L4 findings committed by step_validate_findings (undefined until committed). */
  validatedFindings?: ReadonlyArray<VerifiedAuditFinding>;
  /** Accounting metadata paired atomically with validatedFindings (undefined until committed). */
  validatedFindingsMeta?: Readonly<ValidatedFindingsMetadata>;
  inspectSummary?: Record<string, unknown>;
  inspectCoverage?: InspectCoverageMetadata;
  datasheetFacts?: ReadonlyArray<Record<string, unknown>>;
  datasheetWarnings?: ReadonlyArray<string>;
  datasheetCoverage?: DatasheetCoverageMetadata;
  readonly coverageGaps: readonly CoverageGap[];
  readonly budgetOverflowDiagnostics?: readonly BudgetOverflowDiagnostic[];
  readonly stepResults: ReadonlyMap<string, Readonly<StepExecutionRecord>>;
  readonly degradedReasons: readonly string[];
}

export type ContextSlotName =
  | 'scanMeta'
  | 'deterministicFindings'
  | 'candidateFindings'
  | 'validatedFindings'
  | 'validatedFindingsMeta'
  | 'inspectSummary'
  | 'inspectCoverage'
  | 'datasheetFacts'
  | 'datasheetWarnings'
  | 'datasheetCoverage'
  | 'coverageGaps'
  | 'budgetOverflowDiagnostics'
  | 'stepResults'
  | 'resolvedArgs'
  | 'degradedReasons'
  | 'promptReserved';

export interface ContextBudgetSummary {
  readonly maxContextBytes: number;
  /** Dedicated emergency budget slice carved strictly inside `maxContextBytes` for `budgetOverflowDiagnostics`. */
  readonly emergencyDiagnosticReserveBytes: number;
  /** False when `maxContextBytes` is too small (< 1024 B) to guarantee reserving an emergency diagnostic slice. */
  readonly emergencyDiagnosticGuaranteed: boolean;
  /** Alias for `emergencyDiagnosticReserveBytes` (backwards-compatible field name). */
  readonly diagnosticReserveBytes: number;
  readonly estimatedBytes: number;
  readonly remainingBudgetBytes: number;
  /** Remaining room in the normal pool (`maxContextBytes - emergencyDiagnosticReserveBytes`), shared by data, stepResults, coverageGaps, and degradedReasons. */
  readonly remainingNormalBudgetBytes: number;
  /** Alias for `remainingNormalBudgetBytes` (backwards-compatible field name). */
  readonly remainingDataBudgetBytes: number;
  /** Remaining room inside the dedicated emergency diagnostic slice. */
  readonly remainingEmergencyDiagnosticBytes: number;
  readonly slotBytes: Readonly<Record<string, number>>;
}

export type ContextWriteErrorCode =
  | 'CONTEXT_BUDGET_EXCEEDED'
  | 'INVALID_CONTEXT_DATA'
  | 'CROSS_PROJECT_DENIED'
  | 'FORBIDDEN_CONTEXT_WRITE'
  | 'CONTEXT_SERIALIZATION_ERROR';

export type ContextWriteResult =
  | {
      readonly ok: true;
      readonly estimatedBytes: number;
      readonly remainingBudgetBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: ContextWriteErrorCode;
      readonly slot?: string;
      readonly requestedBytes?: number;
      readonly remainingBudgetBytes?: number;
      /** Explicit status of emergency diagnostic recording on CONTEXT_BUDGET_EXCEEDED (never silently assumed true). */
      readonly emergencyDiagnosticRecorded?: boolean;
      readonly emergencyDiagnosticError?: string;
      readonly message: string;
    };

export type ContextBudgetValidationResult =
  | { readonly ok: true; readonly maxContextBytes: number }
  | { readonly ok: false; readonly code: 'INVALID_CONTEXT_BUDGET'; readonly message: string };

export type ResolveStepArgsResult =
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly emergencyDiagnosticRecorded?: boolean;
      readonly emergencyDiagnosticError?: string;
      readonly message: string;
    };

export type ContextSnapshotResult =
  | { readonly ok: true; readonly snapshot: Readonly<PlanExecutionContext> }
  | { readonly ok: false; readonly code: 'CONTEXT_SNAPSHOT_FAILED'; readonly message: string };

export type PlanArgsTemplatesPreflightResult =
  | { readonly ok: true; readonly totalUtf8Bytes: number; readonly totalNodes: number }
  | {
      readonly ok: false;
      readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly stepId: string;
      readonly requestedBytes?: number;
      readonly message: string;
    };

export interface JsonSanitizeOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxStringBytes?: number;
  /** Maximum cumulative UTF-8 JSON bytes allowed for the entire value (defaults to DEFAULT_MAX_CONTEXT_BYTES, hard-capped at HARD_MAX_CONTEXT_BYTES). */
  maxTotalBytes?: number;
  freeze?: boolean;
}

export type JsonSanitizeResult<T = unknown> =
  | { readonly ok: true; readonly value: T; readonly utf8Bytes: number; readonly nodeCount: number }
  | {
      readonly ok: false;
      readonly code: 'INVALID_CONTEXT_DATA' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
      readonly requestedBytes?: number;
      readonly message: string;
    };

const BOUNDED_INSPECT_SUMMARY_KEYS: ReadonlySet<string> = new Set([
  'scanId',
  'projectId',
  'sourceHash',
  'totalComponentCount',
  'totalNetCount',
  'returnedComponentCount',
  'returnedNetCount',
  'truncated',
  'truncationDetails',
  'pcbDrcState',
  'schDrcPassed',
  'coverage',
  'components',
  'nets',
]);

/**
 * Verification/trust fields that LLM candidate findings are strictly forbidden to forge (Rev.2.3 §7.3).
 */
const FORBIDDEN_CANDIDATE_FORGED_FIELDS: ReadonlySet<string> = new Set([
  'validationLevel',
  'evidenceStatus',
  'anchors',
  'autoFixable',
  'reviewStatus',
  'verified',
  'confirmed',
]);

const ALLOWED_CANDIDATE_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  'raw',
  'trustLabel',
  'sourceStepId',
  'provenance',
]);

const ALLOWED_RAW_CANDIDATE_KEYS: ReadonlySet<string> = new Set([
  'ruleId',
  'category',
  'severity',
  'title',
  'designators',
  'nets',
  'evidence',
  'suggestion',
  'document',
]);

const ALLOWED_PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  'configuredModel',
  'responseModel',
  'promptVersion',
  'promptHash',
  'durationMs',
  'usage',
]);

const ALLOWED_PROVENANCE_USAGE_KEYS: ReadonlySet<string> = new Set(['inputTokens', 'outputTokens']);

const ALLOWED_DOCUMENT_REF_KEYS: ReadonlySet<string> = new Set([
  'partNumber',
  'revision',
  'url',
  'section',
  'parameter',
]);

const ALLOWED_VALIDATED_STATS_KEYS: ReadonlySet<string> = new Set([
  'rawItemCount',
  'validatedCount',
  'hallucinationDroppedCount',
  'unrelatedNetDroppedCount',
  'duplicateDroppedCount',
]);

const VALID_FINDING_CATEGORIES: ReadonlySet<string> = new Set(['electrical', 'protocol', 'derating', 'dfm']);
const VALID_RAW_SEVERITIES: ReadonlySet<string> = new Set(['critical', 'high', 'medium', 'low']);
const VALID_VALIDATED_SEVERITIES: ReadonlySet<string> = new Set(['medium', 'low']);
const VALID_VALIDATED_LEVELS: ReadonlySet<string> = new Set(['L3', 'L4']);

const OPTIONAL_ANCHOR_KEYS_OMIT_UNDEFINED: ReadonlySet<string> = new Set(['pinId', 'netId', 'document']);
const OPTIONAL_FINDING_KEYS_OMIT_UNDEFINED: ReadonlySet<string> = new Set([
  'datasheetUrl',
  'reviewStatus',
  'relatedParts',
  'objectTypes',
  'truncated',
  'aggregate',
  'componentIds',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype);
}

function validateDocumentRefObject(
  doc: unknown,
  label: string,
): { ok: true } | { ok: false; code: 'INVALID_CONTEXT_DATA' | 'FORBIDDEN_CONTEXT_WRITE'; message: string } {
  if (!isPlainRecord(doc)) {
    return { ok: false, code: 'INVALID_CONTEXT_DATA', message: `${label} must be a plain object.` };
  }
  for (const key of Object.getOwnPropertyNames(doc)) {
    if (FORBIDDEN_CANDIDATE_FORGED_FIELDS.has(key)) {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        message: `${label} contains forbidden forged field "${key}".`,
      };
    }
    if (!ALLOWED_DOCUMENT_REF_KEYS.has(key)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: `${label} contains unsupported property "${key}".`,
      };
    }
  }
  if (!isNonEmptyString(doc.partNumber) || !isNonEmptyString(doc.section)) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_DATA',
      message: `${label} requires non-empty string partNumber and section.`,
    };
  }
  for (const optKey of ['revision', 'url', 'parameter'] as const) {
    if (doc[optKey] !== undefined && typeof doc[optKey] !== 'string') {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: `${label}.${optKey} must be a string.`,
      };
    }
  }
  return { ok: true };
}

function normalizeOptionalUndefinedOnValidatedFindings(
  findings: readonly unknown[],
): { ok: true; value: unknown[] } | { ok: false; message: string } {
  const outFindings: unknown[] = [];
  for (let i = 0; i < findings.length; i++) {
    const rawFinding = findings[i];
    if (!isPlainRecord(rawFinding)) {
      return { ok: false, message: `validatedFindings[${i}] must be a plain object.` };
    }
    if (Object.getOwnPropertySymbols(rawFinding).length > 0) {
      return { ok: false, message: `validatedFindings[${i}] contains forbidden Symbol property.` };
    }
    const normalizedFinding: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(rawFinding)) {
      if (DANGEROUS_PROPERTY_NAMES.has(key)) {
        return { ok: false, message: `validatedFindings[${i}] contains dangerous property "${key}".` };
      }
      const desc = Object.getOwnPropertyDescriptor(rawFinding, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
        return { ok: false, message: `validatedFindings[${i}].${key} has forbidden accessor getter/setter.` };
      }
      if (!desc.enumerable) {
        return { ok: false, message: `validatedFindings[${i}].${key} is non-enumerable.` };
      }
      if (desc.value === undefined && OPTIONAL_FINDING_KEYS_OMIT_UNDEFINED.has(key)) {
        continue;
      }
      if (key === 'anchors' && Array.isArray(desc.value)) {
        if (desc.value.length > MAX_CONTEXT_TRAVERSAL_NODES) {
          return {
            ok: false,
            message: `validatedFindings[${i}].anchors exceeds maximum node limit (${MAX_CONTEXT_TRAVERSAL_NODES}).`,
          };
        }
        const normalizedAnchors: unknown[] = [];
        for (let j = 0; j < desc.value.length; j++) {
          const anchorDesc = Object.getOwnPropertyDescriptor(desc.value, String(j));
          if (!anchorDesc || anchorDesc.get !== undefined || anchorDesc.set !== undefined || !('value' in anchorDesc)) {
            return {
              ok: false,
              message: `validatedFindings[${i}].anchors[${j}] is sparse or uses forbidden accessor.`,
            };
          }
          const rawAnchor = anchorDesc.value;
          if (!isPlainRecord(rawAnchor)) {
            return { ok: false, message: `validatedFindings[${i}].anchors[${j}] must be a plain object.` };
          }
          if (Object.getOwnPropertySymbols(rawAnchor).length > 0) {
            return { ok: false, message: `validatedFindings[${i}].anchors[${j}] contains forbidden Symbol property.` };
          }
          const normalizedAnchor: Record<string, unknown> = {};
          for (const aKey of Object.getOwnPropertyNames(rawAnchor)) {
            if (DANGEROUS_PROPERTY_NAMES.has(aKey)) {
              return {
                ok: false,
                message: `validatedFindings[${i}].anchors[${j}] contains dangerous property "${aKey}".`,
              };
            }
            const aDesc = Object.getOwnPropertyDescriptor(rawAnchor, aKey);
            if (!aDesc || aDesc.get !== undefined || aDesc.set !== undefined || !('value' in aDesc)) {
              return {
                ok: false,
                message: `validatedFindings[${i}].anchors[${j}].${aKey} has forbidden accessor getter/setter.`,
              };
            }
            if (!aDesc.enumerable) {
              return {
                ok: false,
                message: `validatedFindings[${i}].anchors[${j}].${aKey} is non-enumerable.`,
              };
            }
            if (aDesc.value === undefined && OPTIONAL_ANCHOR_KEYS_OMIT_UNDEFINED.has(aKey)) {
              continue;
            }
            normalizedAnchor[aKey] = aDesc.value;
          }
          normalizedAnchors.push(normalizedAnchor);
        }
        normalizedFinding.anchors = normalizedAnchors;
        continue;
      }
      normalizedFinding[key] = desc.value;
    }
    outFindings.push(normalizedFinding);
  }
  return { ok: true, value: outFindings };
}

function sameCanonicalPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Computes the dedicated emergency diagnostic reserve carved strictly INSIDE `maxContextBytes`.
 *
 * - Budgets `< 1024` bytes are too small to guarantee an emergency reserve alongside normal execution:
 *   returns `0` (`emergencyDiagnosticGuaranteed = false`) rather than falsely claiming a guarantee.
 * - Budgets `>= 1024` bytes carve `min(1024, floor(maxContextBytes / 4))` (>= 256 bytes) exclusively
 *   for `budgetOverflowDiagnostics`. No ordinary data, stepResults, coverageGaps, or degradedReasons
 *   write can consume this slice.
 */
export function computeEmergencyDiagnosticReserveBytes(maxContextBytes: number): number {
  if (maxContextBytes < MIN_BUDGET_FOR_EMERGENCY_RESERVE_BYTES) return 0;
  return Math.min(DEFAULT_EMERGENCY_DIAGNOSTIC_RESERVE_BYTES, Math.floor(maxContextBytes / 4));
}

/** Backwards-compatible alias for `computeEmergencyDiagnosticReserveBytes`. */
export function computeDiagnosticReserveBytes(maxContextBytes: number): number {
  return computeEmergencyDiagnosticReserveBytes(maxContextBytes);
}

/**
 * Creates a genuinely read-only `ReadonlyMap` facade backed by an unreachable closure-private `Map`.
 * Unlike `Object.freeze(new Map())`, calling `.set()`, `.delete()`, `.clear()`, or
 * `Map.prototype.set.call(facade, ...)` all throw `TypeError`, while all `ReadonlyMap` read APIs
 * (`size`, `get`, `has`, `keys`, `values`, `entries`, `[Symbol.iterator]`, `forEach`) remain compatible.
 */
function createImmutableReadonlyMap<K, V>(entries: ReadonlyArray<readonly [K, V]>): ReadonlyMap<K, V> {
  const backing = new Map<K, V>(entries);
  const facade = {
    get size(): number {
      return backing.size;
    },
    get(key: K): V | undefined {
      return backing.get(key);
    },
    has(key: K): boolean {
      return backing.has(key);
    },
    keys(): MapIterator<K> {
      return backing.keys();
    },
    values(): MapIterator<V> {
      return backing.values();
    },
    entries(): MapIterator<[K, V]> {
      return backing.entries();
    },
    [Symbol.iterator](): MapIterator<[K, V]> {
      return backing[Symbol.iterator]();
    },
    forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
      for (const [k, v] of backing.entries()) {
        callbackfn.call(thisArg, v, k, facade as ReadonlyMap<K, V>);
      }
    },
    set(): never {
      throw new TypeError('Snapshot stepResults is read-only: set() is forbidden.');
    },
    delete(): never {
      throw new TypeError('Snapshot stepResults is read-only: delete() is forbidden.');
    },
    clear(): never {
      throw new TypeError('Snapshot stepResults is read-only: clear() is forbidden.');
    },
    [Symbol.toStringTag]: 'ReadonlyMap',
  };
  return Object.freeze(facade) as unknown as ReadonlyMap<K, V>;
}

/**
 * Validates the Context Engine UTF-8 byte budget.
 * - Undefined -> DEFAULT_MAX_CONTEXT_BYTES (512 KiB)
 * - Must be a finite positive integer in [1, HARD_MAX_CONTEXT_BYTES (2 MiB)].
 */
export function validateContextByteBudget(rawBudget?: number): ContextBudgetValidationResult {
  if (rawBudget === undefined) {
    return { ok: true, maxContextBytes: DEFAULT_MAX_CONTEXT_BYTES };
  }
  if (typeof rawBudget !== 'number' || !Number.isFinite(rawBudget) || !Number.isInteger(rawBudget)) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_BUDGET',
      message: `maxContextBytes must be a finite positive integer (1..${HARD_MAX_CONTEXT_BYTES}).`,
    };
  }
  if (rawBudget < 1) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_BUDGET',
      message: `maxContextBytes must be >= 1 byte (got ${rawBudget}).`,
    };
  }
  if (rawBudget > HARD_MAX_CONTEXT_BYTES) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_BUDGET',
      message: `maxContextBytes (${rawBudget}) exceeds HARD_MAX_CONTEXT_BYTES (${HARD_MAX_CONTEXT_BYTES}).`,
    };
  }
  return { ok: true, maxContextBytes: rawBudget };
}

/**
 * Computes the exact UTF-8 byte length of a JSON-serialized string (including surrounding quotes
 * and JSON escape sequences for quotes, backslashes, control characters, and lone surrogates)
 * WITHOUT calling `JSON.stringify` on unbounded strings.
 * Correctly accounts for multi-byte UTF-8 (Chinese = 3 bytes, Emoji surrogate pairs = 4 bytes),
 * aborting immediately if the string exceeds `maxStringBytes`.
 */
export function measureJsonStringUtf8Bytes(
  str: string,
  maxStringBytes = MAX_CONTEXT_STRING_BYTES,
): { ok: true; bytes: number } | { ok: false; bytesSoFar: number; message: string } {
  let bytes = 2; // Opening and closing '"'
  if (bytes > maxStringBytes) {
    return {
      ok: false,
      bytesSoFar: bytes,
      message: `String UTF-8 serialized size exceeds limit (${maxStringBytes} bytes).`,
    };
  }
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 6;
        }
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }

    if (bytes > maxStringBytes) {
      return {
        ok: false,
        bytesSoFar: bytes,
        message: `String UTF-8 serialized size exceeds limit (${maxStringBytes} bytes).`,
      };
    }
  }
  return { ok: true, bytes };
}

/**
 * Validates, deep-clones, optionally deep-freezes, and measures the exact cumulative JSON UTF-8
 * byte size of a plain JSON value in a single bounded pass.
 *
 * Security & memory invariants:
 * - Tracks live cumulative UTF-8 bytes (`cumulativeBytes`) during traversal and ABORTS IMMEDIATELY
 *   before traversing or cloning remaining nodes once `maxTotalBytes` is exceeded (never clones an
 *   oversized object before checking budget).
 * - Enforces `maxTotalBytes <= HARD_MAX_CONTEXT_BYTES` (2 MiB).
 * - Rejects Function, Symbol, BigInt, undefined, NaN, Infinity, -Infinity, Date, Map, Set,
 *   RegExp, Error, TypedArray, class instances, circular references, dangerous keys
 *   (`__proto__`, `constructor`, `prototype`), Symbol keys, non-enumerable properties, and
 *   accessor getters/setters (checked via `Object.getOwnPropertyDescriptor` WITHOUT invoking getters).
 * - Fails closed on any unexpected measurement exception.
 */
/**
 * Production JSON sanitizer & cumulative UTF-8 byte measurer.
 * Always uses the fixed trusted `measureJsonStringUtf8Bytes` implementation;
 * rejects any caller-injected custom measurer option fail-closed.
 */
export function sanitizeAndMeasureJsonValue<T = unknown>(
  value: unknown,
  options: JsonSanitizeOptions = {},
): JsonSanitizeResult<T> {
  if (options && typeof options === 'object' && 'measureStringOverride' in options) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_DATA',
      message: 'Custom measurer injection (measureStringOverride) is forbidden in production API.',
    };
  }
  return internalSanitizeAndMeasureJsonValue<T>(value, options, undefined);
}

/**
 * Internal core implementation shared by production `sanitizeAndMeasureJsonValue`
 * (where `faultInjector` is ALWAYS `undefined`) and isolated test-only fault injection.
 */
function internalSanitizeAndMeasureJsonValue<T = unknown>(
  value: unknown,
  options: JsonSanitizeOptions,
  faultInjector: ((str: string) => number) | undefined,
): JsonSanitizeResult<T> {
  const maxDepth = options.maxDepth ?? MAX_CONTEXT_TRAVERSAL_DEPTH;
  const maxNodes = options.maxNodes ?? MAX_CONTEXT_TRAVERSAL_NODES;
  const maxStringBytes = options.maxStringBytes ?? MAX_CONTEXT_STRING_BYTES;
  const budgetCheck = validateContextByteBudget(options.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES);
  if (!budgetCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_DATA',
      message: budgetCheck.message,
    };
  }
  const maxTotalBytes = budgetCheck.maxContextBytes;
  const shouldFreeze = options.freeze ?? true;
  const measureString = faultInjector;

  let nodeCount = 0;
  let cumulativeBytes = 0;
  const activeAncestors = new Set<object>();

  const addCumulativeBytes = (
    delta: number,
  ): { ok: true } | { ok: false; code: 'CONTEXT_BUDGET_EXCEEDED'; requestedBytes: number; message: string } => {
    cumulativeBytes += delta;
    if (cumulativeBytes > maxTotalBytes) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        requestedBytes: cumulativeBytes,
        message: `Cumulative JSON UTF-8 size exceeded maxTotalBytes (${maxTotalBytes} bytes) during traversal.`,
      };
    }
    return { ok: true };
  };

  const measureAndChargeString = (
    s: string,
  ):
    | { ok: true; bytes: number }
    | {
        ok: false;
        code: 'INVALID_CONTEXT_DATA' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
        requestedBytes?: number;
        message: string;
      } => {
    const remainingTotal = maxTotalBytes - cumulativeBytes;
    if (measureString) {
      try {
        const b = measureString(s);
        if (typeof b !== 'number' || !Number.isFinite(b) || !Number.isInteger(b) || b < 2) {
          return {
            ok: false,
            code: 'CONTEXT_SERIALIZATION_ERROR',
            message: 'UTF-8 string byte measurement returned an invalid byte count (fail-closed).',
          };
        }
        if (b > maxStringBytes) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `String UTF-8 serialized size (${b}) exceeds single-string limit (${maxStringBytes} bytes).`,
          };
        }
        const charge = addCumulativeBytes(b);
        if (!charge.ok) return charge;
        return { ok: true, bytes: b };
      } catch (err) {
        return {
          ok: false,
          code: 'CONTEXT_SERIALIZATION_ERROR',
          message: `UTF-8 string byte measurement failed (fail-closed): ${err instanceof Error ? err.message : 'unknown error'}`,
        };
      }
    }

    // Check against tighter of single-string cap and remaining total budget BEFORE traversing all chars
    const effectiveLimit = Math.min(maxStringBytes, Math.max(0, remainingTotal));
    const res = measureJsonStringUtf8Bytes(s, effectiveLimit);
    if (!res.ok) {
      // Distinguish single-string cap vs cumulative budget cap
      if (effectiveLimit === maxStringBytes && res.bytesSoFar > maxStringBytes) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          message: `String UTF-8 serialized size exceeds single-string limit (${maxStringBytes} bytes).`,
        };
      }
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        requestedBytes: cumulativeBytes + res.bytesSoFar,
        message: `Cumulative JSON UTF-8 size exceeded maxTotalBytes (${maxTotalBytes} bytes) while measuring string.`,
      };
    }
    const charge = addCumulativeBytes(res.bytes);
    if (!charge.ok) return charge;
    return { ok: true, bytes: res.bytes };
  };

  type WalkResult =
    | { ok: true; cloned: unknown }
    | {
        ok: false;
        code: 'INVALID_CONTEXT_DATA' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_SERIALIZATION_ERROR';
        requestedBytes?: number;
        message: string;
      };

  const walk = (cur: unknown, depth: number): WalkResult => {
    nodeCount++;
    if (nodeCount > maxNodes) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: `JSON value exceeds maximum traversal node limit (${maxNodes}).`,
      };
    }
    if (depth > maxDepth) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: `JSON value exceeds maximum traversal depth (${maxDepth}).`,
      };
    }

    if (cur === null) {
      const c = addCumulativeBytes(4);
      if (!c.ok) return c;
      return { ok: true, cloned: null };
    }

    const t = typeof cur;
    if (t === 'boolean') {
      const c = addCumulativeBytes(cur ? 4 : 5);
      if (!c.ok) return c;
      return { ok: true, cloned: cur };
    }
    if (t === 'number') {
      if (!Number.isFinite(cur)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          message: 'Non-finite numbers (NaN / Infinity) are forbidden in Context Engine.',
        };
      }
      const normalized = Object.is(cur, -0) ? 0 : (cur as number);
      const c = addCumulativeBytes(Buffer.byteLength(String(normalized), 'utf8'));
      if (!c.ok) return c;
      return { ok: true, cloned: normalized };
    }
    if (t === 'string') {
      const m = measureAndChargeString(cur as string);
      if (!m.ok) return m;
      return { ok: true, cloned: cur };
    }
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: `Non-JSON value of type "${t}" is forbidden in Context Engine.`,
      };
    }

    const obj = cur as object;
    if (activeAncestors.has(obj)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: 'Circular reference detected; forbidden in Context Engine.',
      };
    }

    if (Array.isArray(obj)) {
      if (Object.getOwnPropertySymbols(obj).length > 0) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          message: 'Symbol properties on arrays are forbidden in Context Engine.',
        };
      }
      const ownNames = Object.getOwnPropertyNames(obj);
      const len = obj.length;
      for (const name of ownNames) {
        if (name === 'length') continue;
        if (DANGEROUS_PROPERTY_NAMES.has(name)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Dangerous property "${name}" is forbidden on array.`,
          };
        }
        const idx = Number(name);
        if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Non-index own property "${name}" is forbidden on array.`,
          };
        }
      }

      // Charge '[' and ']' upfront before allocating elements
      const bracketCharge = addCumulativeBytes(2);
      if (!bracketCharge.ok) return bracketCharge;

      activeAncestors.add(obj);
      try {
        const clonedArr: unknown[] = [];
        for (let i = 0; i < len; i++) {
          if (i > 0) {
            const commaCharge = addCumulativeBytes(1);
            if (!commaCharge.ok) return commaCharge;
          }
          const desc = Object.getOwnPropertyDescriptor(obj, String(i));
          if (!desc) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_DATA',
              message: `Sparse array hole at index ${i} (undefined) is forbidden in Context Engine.`,
            };
          }
          if (desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_DATA',
              message: `Accessor property at array index ${i} is forbidden in Context Engine.`,
            };
          }
          const elemRes = walk(desc.value, depth + 1);
          if (!elemRes.ok) return elemRes;
          clonedArr.push(elemRes.cloned);
        }
        return {
          ok: true,
          cloned: shouldFreeze ? Object.freeze(clonedArr) : clonedArr,
        };
      } finally {
        activeAncestors.delete(obj);
      }
    }

    // Strict plain object check: reject Date, Map, Set, RegExp, Error, TypedArray, class instances, etc.
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: 'Non-plain objects (Date/Map/Set/class instances/custom prototypes) are forbidden in Context Engine.',
      };
    }

    if (Object.getOwnPropertySymbols(obj).length > 0) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        message: 'Symbol own properties are forbidden in Context Engine.',
      };
    }

    const ownKeys = Object.getOwnPropertyNames(obj);
    // Charge '{' and '}' upfront before cloning properties
    const braceCharge = addCumulativeBytes(2);
    if (!braceCharge.ok) return braceCharge;

    activeAncestors.add(obj);
    try {
      const clonedObj: Record<string, unknown> = {};
      let writtenKeys = 0;

      for (const key of ownKeys) {
        if (DANGEROUS_PROPERTY_NAMES.has(key)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Dangerous property name "${key}" is forbidden in Context Engine.`,
          };
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Missing property descriptor for "${key}".`,
          };
        }
        if (desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Accessor property "${key}" (getter/setter) is forbidden in Context Engine.`,
          };
        }
        if (!desc.enumerable) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            message: `Non-enumerable property "${key}" is forbidden in Context Engine.`,
          };
        }

        if (writtenKeys > 0) {
          const commaCharge = addCumulativeBytes(1);
          if (!commaCharge.ok) return commaCharge;
        }
        const keyCharge = measureAndChargeString(key);
        if (!keyCharge.ok) return keyCharge;
        const colonCharge = addCumulativeBytes(1);
        if (!colonCharge.ok) return colonCharge;

        const valRes = walk(desc.value, depth + 1);
        if (!valRes.ok) return valRes;

        Object.defineProperty(clonedObj, key, {
          value: valRes.cloned,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        writtenKeys++;
      }

      return {
        ok: true,
        cloned: shouldFreeze ? Object.freeze(clonedObj) : clonedObj,
      };
    } finally {
      activeAncestors.delete(obj);
    }
  };

  try {
    const res = walk(value, 0);
    if (!res.ok) return res;
    return {
      ok: true,
      value: res.cloned as T,
      utf8Bytes: cumulativeBytes,
      nodeCount,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'CONTEXT_SERIALIZATION_ERROR',
      message: `Context JSON sanitization/measurement failed (fail-closed): ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}

/**
 * Recursively validates an `argsTemplate` structure BEFORE execution or snapshot freezing.
 * - Enforces cumulative UTF-8 byte cap (`maxTotalBytes`), plain JSON structure, no cycles,
 *   no accessors, no dangerous keys, and bounded depth/nodes.
 * - Ensures any string containing `$context.` is strictly a full exact match in the allowed whitelist.
 */
export function validateArgsTemplateSafety(
  template: unknown,
  options?: {
    maxDepth?: number;
    maxNodes?: number;
    maxStringBytes?: number;
    maxTotalBytes?: number;
    stepContext?: {
      readonly stepId?: string;
      readonly toolName?: string;
      readonly locked?: boolean;
      readonly origin?: string;
    };
  },
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED'; readonly message: string } {
  if (template === undefined) {
    return { ok: true };
  }
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_REF',
      message: 'argsTemplate must be a plain JSON object.',
    };
  }

  const sanitized = sanitizeAndMeasureJsonValue<Record<string, unknown>>(template, {
    maxDepth: options?.maxDepth,
    maxNodes: options?.maxNodes,
    maxStringBytes: options?.maxStringBytes,
    maxTotalBytes: options?.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES,
    freeze: false,
  });
  if (!sanitized.ok) {
    if (sanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        message: `argsTemplate exceeds byte budget: ${sanitized.message}`,
      };
    }
    return {
      ok: false,
      code: 'INVALID_CONTEXT_REF',
      message: `Unsafe argsTemplate rejected: ${sanitized.message}`,
    };
  }

  const sc = options?.stepContext;
  const allowTopLevelCandidateFindings =
    sc?.stepId === 'step_validate_findings' &&
    sc?.toolName === 'validate_findings' &&
    sc?.locked === true &&
    sc?.origin === 'deterministic_baseline';

  const inspectRefs = (
    val: unknown,
    isTopLevelFindingsField: boolean,
  ): { ok: true } | { ok: false; code: 'INVALID_CONTEXT_REF'; message: string } => {
    if (typeof val === 'string') {
      if (val === '$context.candidateFindings' && isTopLevelFindingsField && allowTopLevelCandidateFindings) {
        return { ok: true };
      }
      if (val.includes('$context.') && !isAllowedContextRefPath(val)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Unsupported or interpolated context reference "${val}" is forbidden.`,
        };
      }
      return { ok: true };
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        const r = inspectRefs(item, false);
        if (!r.ok) return r;
      }
      return { ok: true };
    }
    if (val && typeof val === 'object') {
      for (const key of Object.getOwnPropertyNames(val)) {
        const r = inspectRefs((val as Record<string, unknown>)[key], false);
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

/**
 * Performs a zero-clone, bounded, cumulative UTF-8 byte & structural preflight across ALL
 * `step.argsTemplate` objects in a Plan BEFORE `buildFrozenPlanSnapshot()` or any tool execution.
 *
 * Security & memory invariants:
 * - Shares ONE cumulative UTF-8 byte budget (`maxTotalBytes`) and ONE cumulative node counter
 *   across all steps in the Plan (never resets budget per step).
 * - Never clones the Plan and never constructs a temporary merged object.
 * - Inspects every property exclusively via `Object.getOwnPropertyDescriptor` (never invokes getters).
 * - Rejects circular references, non-plain objects, non-JSON values, Symbol keys, non-enumerable
 *   properties, dangerous keys (`__proto__`, `constructor`, `prototype`), excessive depth/nodes,
 *   unwhitelisted/interpolated `$context.*` refs, and cumulative UTF-8 budget overflow — aborting
 *   immediately on the first violation without traversing remaining nodes or steps.
 */
/**
 * Walks the prototype chain strictly via `Object.getOwnPropertyDescriptor` (never invoking getters)
 * to detect forbidden prototype-inherited properties such as `argsTemplate` or `stepId`.
 */
function hasInheritedPropertyDescriptor(obj: object, prop: string): boolean {
  let proto = Object.getPrototypeOf(obj);
  while (proto !== null) {
    if (Object.getOwnPropertyDescriptor(proto, prop) !== undefined) {
      return true;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * Safely inspects an own data property on a `PlanStep` via `Object.getOwnPropertyDescriptor`
 * WITHOUT ever invoking accessor getters/setters or reading from the prototype chain.
 */
function inspectStepOwnDataProperty(
  step: unknown,
  prop: string,
  required: boolean,
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false; readonly message: string } {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { ok: false, message: 'Plan step must be a plain object.' };
  }
  const desc = Object.getOwnPropertyDescriptor(step, prop);
  if (!desc) {
    if (hasInheritedPropertyDescriptor(step, prop)) {
      return {
        ok: false,
        message: `Plan step "${prop}" inherited from prototype chain is forbidden.`,
      };
    }
    if (required) {
      return {
        ok: false,
        message: `Plan step is missing own data property "${prop}".`,
      };
    }
    return { ok: true, present: false, value: undefined };
  }
  if (desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
    return {
      ok: false,
      message: `Plan step "${prop}" must be a plain own data property (accessor getter/setter forbidden).`,
    };
  }
  return { ok: true, present: true, value: desc.value };
}

export function validatePlanArgsTemplatesPreflight(
  steps: ReadonlyArray<Readonly<PlanStep>>,
  options: {
    maxTotalBytes?: number;
    maxDepth?: number;
    maxNodes?: number;
    maxStringBytes?: number;
    /** When true, also validates `$context.*` whitelist during preflight (default false: Phase 2C-B preflight checks unsupported step kinds first, then validates `$context.*` refs). */
    validateContextRefs?: boolean;
  } = {},
): PlanArgsTemplatesPreflightResult {
  const budgetCheck = validateContextByteBudget(options.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES);
  if (!budgetCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_CONTEXT_REF',
      stepId: '',
      message: budgetCheck.message,
    };
  }
  const maxTotalBytes = budgetCheck.maxContextBytes;
  const maxDepth = options.maxDepth ?? MAX_CONTEXT_TRAVERSAL_DEPTH;
  const maxNodes = options.maxNodes ?? MAX_CONTEXT_TRAVERSAL_NODES;
  const maxStringBytes = options.maxStringBytes ?? MAX_CONTEXT_STRING_BYTES;
  const validateContextRefs = options.validateContextRefs === true;

  // Accounts for the outer `{}` of the cumulative resolvedArgs ledger across steps
  let cumulativeBytes = 2;
  if (cumulativeBytes > maxTotalBytes) {
    const firstStepIdCheck =
      steps.length > 0 ? inspectStepOwnDataProperty(steps[0], 'stepId', false) : { ok: true as const, present: false, value: '' };
    const firstStepId = firstStepIdCheck.ok && typeof firstStepIdCheck.value === 'string' ? firstStepIdCheck.value : '';
    return {
      ok: false,
      code: 'CONTEXT_BUDGET_EXCEEDED',
      stepId: firstStepId,
      requestedBytes: cumulativeBytes,
      message: `Cumulative Plan argsTemplate budget (${maxTotalBytes} bytes) is too small to hold empty container.`,
    };
  }
  let totalNodes = 0;
  let templateEntryCount = 0;

  for (const step of steps) {
    // 1. Validate `stepId` strictly via own-property descriptor BEFORE any direct property access
    const stepIdCheck = inspectStepOwnDataProperty(step, 'stepId', true);
    if (!stepIdCheck.ok) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        stepId: '',
        message: stepIdCheck.message,
      };
    }
    if (typeof stepIdCheck.value !== 'string' || !stepIdCheck.value.trim()) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        stepId: '',
        message: 'Plan step "stepId" must be a non-empty string.',
      };
    }
    const stepId = stepIdCheck.value;

    // 2. Validate `argsTemplate` strictly via own-property descriptor BEFORE reading it
    //    (blocks own accessor getter/setter AND prototype-inherited argsTemplate without triggering getters)
    const tplCheck = inspectStepOwnDataProperty(step, 'argsTemplate', false);
    if (!tplCheck.ok) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        stepId,
        message: `Step "${stepId}" rejected: ${tplCheck.message}`,
      };
    }
    if (!tplCheck.present || tplCheck.value === undefined) continue;
    const tpl = tplCheck.value;

    if (tpl === null || typeof tpl !== 'object' || Array.isArray(tpl)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        stepId,
        message: `Step "${stepId}" argsTemplate must be a plain JSON object.`,
      };
    }

    // Account for "," (after first entry) + "<stepId>": overhead in cumulative budget
    if (templateEntryCount > 0) {
      cumulativeBytes += 1;
      if (cumulativeBytes > maxTotalBytes) {
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          stepId,
          requestedBytes: cumulativeBytes,
          message: `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step "${stepId}".`,
        };
      }
    }

    const remForKey = Math.max(0, maxTotalBytes - cumulativeBytes);
    const keyMeasure = measureJsonStringUtf8Bytes(stepId, Math.min(maxStringBytes, remForKey));
    if (!keyMeasure.ok) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        stepId,
        requestedBytes: cumulativeBytes + keyMeasure.bytesSoFar,
        message: `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step key "${stepId}".`,
      };
    }
    cumulativeBytes += keyMeasure.bytes + 1; // key + ':'
    if (cumulativeBytes > maxTotalBytes) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        stepId,
        requestedBytes: cumulativeBytes,
        message: `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) at step "${stepId}".`,
      };
    }

    // Read-only bounded traversal sharing cumulativeBytes & totalNodes (zero cloning)
    const activeAncestors = new Set<object>();

    const chargeBytes = (
      delta: number,
    ): { ok: true } | { ok: false; code: 'CONTEXT_BUDGET_EXCEEDED'; requestedBytes: number; message: string } => {
      cumulativeBytes += delta;
      if (cumulativeBytes > maxTotalBytes) {
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          requestedBytes: cumulativeBytes,
          message: `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) during traversal of step "${stepId}".`,
        };
      }
      return { ok: true };
    };

    const measureStr = (
      s: string,
      checkContextRef: boolean,
    ):
      | { ok: true }
      | { ok: false; code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED'; requestedBytes?: number; message: string } => {
      if (checkContextRef && s.includes('$context.') && !isAllowedContextRefPath(s)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" contains unsupported or interpolated context reference "${s}".`,
        };
      }
      const rem = Math.max(0, maxTotalBytes - cumulativeBytes);
      const effectiveLimit = Math.min(maxStringBytes, rem);
      const res = measureJsonStringUtf8Bytes(s, effectiveLimit);
      if (!res.ok) {
        if (effectiveLimit === maxStringBytes && res.bytesSoFar > maxStringBytes) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_REF',
            message: `Step "${stepId}" string exceeds single-string UTF-8 limit (${maxStringBytes} bytes).`,
          };
        }
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          requestedBytes: cumulativeBytes + res.bytesSoFar,
          message: `Cumulative Plan argsTemplates exceeded maxContextBytes (${maxTotalBytes} bytes) while measuring string in step "${stepId}".`,
        };
      }
      return chargeBytes(res.bytes);
    };

    const inspectNode = (
      cur: unknown,
      depth: number,
    ):
      | { ok: true }
      | { ok: false; code: 'INVALID_CONTEXT_REF' | 'CONTEXT_BUDGET_EXCEEDED'; requestedBytes?: number; message: string } => {
      totalNodes++;
      if (totalNodes > maxNodes) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Cumulative Plan argsTemplates exceeded maximum traversal node limit (${maxNodes}) at step "${stepId}".`,
        };
      }
      if (depth > maxDepth) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" argsTemplate exceeds maximum traversal depth (${maxDepth}).`,
        };
      }

      if (cur === null) return chargeBytes(4);
      const t = typeof cur;
      if (t === 'boolean') return chargeBytes(cur ? 4 : 5);
      if (t === 'number') {
        if (!Number.isFinite(cur)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_REF',
            message: `Step "${stepId}" argsTemplate contains non-finite number.`,
          };
        }
        const normalized = Object.is(cur, -0) ? 0 : (cur as number);
        return chargeBytes(Buffer.byteLength(String(normalized), 'utf8'));
      }
      if (t === 'string') {
        return measureStr(cur as string, validateContextRefs);
      }
      if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" argsTemplate contains forbidden non-JSON type "${t}".`,
        };
      }

      const obj = cur as object;
      if (activeAncestors.has(obj)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" argsTemplate contains a circular reference.`,
        };
      }

      if (Array.isArray(obj)) {
        if (Object.getOwnPropertySymbols(obj).length > 0) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_REF',
            message: `Step "${stepId}" argsTemplate array contains forbidden Symbol property.`,
          };
        }
        const ownNames = Object.getOwnPropertyNames(obj);
        const len = obj.length;
        for (const name of ownNames) {
          if (name === 'length') continue;
          if (DANGEROUS_PROPERTY_NAMES.has(name)) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" argsTemplate array contains dangerous property "${name}".`,
            };
          }
          const idx = Number(name);
          if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" argsTemplate array contains non-index own property "${name}".`,
            };
          }
        }
        const br = chargeBytes(2);
        if (!br.ok) return br;

        activeAncestors.add(obj);
        try {
          for (let i = 0; i < len; i++) {
            if (i > 0) {
              const cm = chargeBytes(1);
              if (!cm.ok) return cm;
            }
            const desc = Object.getOwnPropertyDescriptor(obj, String(i));
            if (!desc) {
              return {
                ok: false,
                code: 'INVALID_CONTEXT_REF',
                message: `Step "${stepId}" argsTemplate contains sparse array hole at index ${i}.`,
              };
            }
            if (desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
              return {
                ok: false,
                code: 'INVALID_CONTEXT_REF',
                message: `Step "${stepId}" argsTemplate array index ${i} has forbidden accessor getter/setter.`,
              };
            }
            const r = inspectNode(desc.value, depth + 1);
            if (!r.ok) return r;
          }
          return { ok: true };
        } finally {
          activeAncestors.delete(obj);
        }
      }

      const proto = Object.getPrototypeOf(obj);
      if (proto !== Object.prototype) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" argsTemplate contains non-plain object (Date/Map/Set/class instance).`,
        };
      }
      if (Object.getOwnPropertySymbols(obj).length > 0) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" argsTemplate contains forbidden Symbol property.`,
        };
      }

      const ownKeys = Object.getOwnPropertyNames(obj);
      const brace = chargeBytes(2);
      if (!brace.ok) return brace;

      activeAncestors.add(obj);
      try {
        let written = 0;
        for (const key of ownKeys) {
          if (DANGEROUS_PROPERTY_NAMES.has(key)) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" argsTemplate contains dangerous property "${key}".`,
            };
          }
          const desc = Object.getOwnPropertyDescriptor(obj, key);
          if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" argsTemplate property "${key}" has forbidden accessor getter/setter.`,
            };
          }
          if (!desc.enumerable) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" argsTemplate property "${key}" is non-enumerable.`,
            };
          }
          if (written > 0) {
            const cm = chargeBytes(1);
            if (!cm.ok) return cm;
          }
          const km = measureStr(key, false);
          if (!km.ok) return km;
          const col = chargeBytes(1);
          if (!col.ok) return col;
          const vr = inspectNode(desc.value, depth + 1);
          if (!vr.ok) return vr;
          written++;
        }
        return { ok: true };
      } finally {
        activeAncestors.delete(obj);
      }
    };

    try {
      const stepRes = inspectNode(tpl, 0);
      if (!stepRes.ok) {
        return {
          ok: false,
          code: stepRes.code,
          stepId,
          ...(stepRes.requestedBytes !== undefined ? { requestedBytes: stepRes.requestedBytes } : {}),
          message: stepRes.message,
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: 'CONTEXT_SERIALIZATION_ERROR',
        stepId,
        message: `Step "${stepId}" argsTemplate preflight failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      };
    }

    templateEntryCount++;
  }

  return { ok: true, totalUtf8Bytes: cumulativeBytes, totalNodes };
}

/**
 * Module-private construction token so external callers cannot call `new TrustedExecutionContext()`
 * directly. Note: this enforces structural creation boundaries in normal module architecture and
 * prevents accidental/plain-object forgery; it is NOT claimed to be a cryptographic boundary
 * against arbitrary hostile code running in the same V8 isolate.
 */
const INTERNAL_CONTEXT_CONSTRUCT_TOKEN = Symbol('OHMWATCH_INTERNAL_CONTEXT_CONSTRUCT');

/**
 * Structural runtime brand registry for `TrustedExecutionContext` instances minted via
 * `createInternalExecutionContext`. Prevents plain objects or forged wrappers from impersonating
 * an internal Context instance (defense-in-depth; not a substitute for Executor ownership).
 */
const TRUSTED_EXECUTION_CONTEXTS = new WeakSet<TrustedExecutionContext>();

export function isTrustedExecutionContext(value: unknown): value is TrustedExecutionContext {
  return Boolean(value && typeof value === 'object' && TRUSTED_EXECUTION_CONTEXTS.has(value as TrustedExecutionContext));
}

export interface CreateInternalExecutionContextOptions {
  readonly taskId: string;
  readonly planId: string;
  readonly planDigest: string;
  readonly authorizedProjectId: string;
  readonly authorizedProjectPath: string;
  readonly providerAvailable: boolean;
  readonly trustedExplicitFixPlanRequested: boolean;
  readonly startedAt: string;
  readonly deadline: number;
  readonly maxContextBytes?: number;
  /** Trusted WorkflowStore bound for real persisted ScanRecord verification. */
  readonly store?: WorkflowStore;
  /** Trusted allowedRoots for canonical path verification. */
  readonly allowedRoots?: string[];
}

/** Alias retained for internal type clarity. */
export type CreateTrustedExecutionContextOptions = CreateInternalExecutionContextOptions;

/**
 * Production internal factory for creating a task-isolated `TrustedExecutionContext`.
 * Intended exclusively for `src/agent/executor.ts` (never re-exported from `executor.ts` public API).
 * Always uses the fixed trusted UTF-8 byte measurer; rejects any injected `measureStringOverride`.
 */
export function createInternalExecutionContext(
  options: CreateInternalExecutionContextOptions,
): TrustedExecutionContext {
  if (options && typeof options === 'object' && 'measureStringOverride' in options) {
    throw new Error(
      'Context error [FORBIDDEN_CONTEXT_WRITE]: custom measurer injection (measureStringOverride) is forbidden in production Context creation.',
    );
  }
  return new TrustedExecutionContext(options, INTERNAL_CONTEXT_CONSTRUCT_TOKEN, undefined);
}

/**
 * Isolated test-only helper for deterministic byte-measurement / snapshot fault injection tests.
 * NEVER re-exported from `src/agent/executor.ts` and NEVER reachable through any production option.
 */
export function __testOnly_createFaultInjectedContext(
  options: CreateInternalExecutionContextOptions,
  faultInjector: (str: string) => number,
): TrustedExecutionContext {
  if (typeof faultInjector !== 'function') {
    throw new TypeError('faultInjector must be a function.');
  }
  return new TrustedExecutionContext(options, INTERNAL_CONTEXT_CONSTRUCT_TOKEN, faultInjector);
}

export interface CommitScanResultParams {
  readonly stepId: string;
  readonly projectId: string;
  readonly projectPath: string;
  /** Required WorkflowStore (may also be bound on TrustedExecutionContext) used to verify real persisted ScanRecord. */
  readonly store?: WorkflowStore;
  readonly allowedRoots?: string[];
  readonly scanId: string;
  readonly sourceHash?: string;
  readonly deterministicFindings: unknown;
  /** Optional caller-supplied ScanRecord, strictly cross-checked against WorkflowStore (never trusted standalone). */
  readonly verifiedScanRecord?: ScanRecord;
}

export interface CommitInspectResultParams {
  readonly stepId: string;
  readonly projectId: string;
  readonly projectPath: string;
  readonly allowedRoots?: string[];
  readonly rawOutput: Record<string, unknown>;
  readonly inspectCoverage: InspectCoverageMetadata;
}

export interface CommitDatasheetResultParams {
  readonly stepId: string;
  readonly projectId: string;
  readonly projectPath: string;
  readonly allowedRoots?: string[];
  readonly facts: unknown;
  readonly warnings: unknown;
  readonly coverage: DatasheetCoverageMetadata;
}

export interface ResolveStepArgsParams {
  readonly step: Readonly<PlanStep>;
  readonly stepsById: ReadonlyMap<string, Readonly<PlanStep>>;
  readonly store?: WorkflowStore;
  readonly allowedRoots?: string[];
}

function buildCompactStepRecord(rec: StepExecutionRecord): Record<string, unknown> {
  // Raw `output` is NEVER retained on internal StepExecutionRecord (eliminates unmeasured hidden storage)
  const entry: Record<string, unknown> = {
    stepId: rec.stepId,
    kind: rec.kind,
    status: rec.status,
    retrySafety: rec.retrySafety,
    attempt: rec.attempt,
  };
  if (rec.toolName !== undefined) entry.toolName = rec.toolName;
  if (rec.startedAt !== undefined) entry.startedAt = rec.startedAt;
  if (rec.completedAt !== undefined) entry.completedAt = rec.completedAt;
  if (rec.durationMs !== undefined) entry.durationMs = rec.durationMs;
  if (rec.inputReference !== undefined && rec.inputReference !== null) entry.inputReference = rec.inputReference;
  if (rec.outputReference !== undefined && rec.outputReference !== null) entry.outputReference = rec.outputReference;
  if (rec.source !== undefined) entry.source = rec.source;
  if (rec.errorCode !== undefined) entry.errorCode = rec.errorCode;
  if (rec.errorMessage !== undefined) entry.errorMessage = rec.errorMessage;
  if (rec.skipReason !== undefined) entry.skipReason = rec.skipReason;
  if (rec.sideEffectUncertain !== undefined) entry.sideEffectUncertain = rec.sideEffectUncertain;
  return entry;
}

/**
 * Trusted task-isolated, runtime-immutable Context Engine for Phase 2C-C2+.
 *
 * All mutable internal state is stored in private ES fields (`#...`) inaccessible to external
 * callers, tools, or models. Every write (data AND diagnostic) is validated, measured in exact
 * UTF-8 JSON bytes against `maxContextBytes`, deep-frozen, and committed atomically so:
 *   1. `estimatedBytes <= maxContextBytes` ALWAYS holds.
 *   2. `sum(slotBytes) === estimatedBytes` ALWAYS holds.
 *   3. Failed writes leave ALL previous internal data and ledgers completely unchanged.
 */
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
      throw new TypeError(
        'TrustedExecutionContext cannot be constructed directly; use Executor-owned internal factory.',
      );
    }
    if (!options.taskId?.trim() || !options.planId?.trim() || !options.planDigest?.trim()) {
      throw new Error('Context error [INVALID_CONTEXT_DATA]: taskId, planId, and planDigest are required.');
    }
    if (!options.authorizedProjectId?.trim() || !options.authorizedProjectPath?.trim()) {
      throw new Error(
        'Context error [POLICY_VIOLATION]: authorizedProjectId and authorizedProjectPath are required (fail-closed).',
      );
    }
    const budgetCheck = validateContextByteBudget(options.maxContextBytes);
    if (!budgetCheck.ok) {
      throw new Error(`Context error [${budgetCheck.code}]: ${budgetCheck.message}`);
    }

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

  get taskId(): string {
    return this.#taskId;
  }

  get planId(): string {
    return this.#planId;
  }

  get planDigest(): string {
    return this.#planDigest;
  }

  get authorizedProjectId(): string {
    return this.#authorizedProjectId;
  }

  get authorizedProjectPath(): string {
    return this.#authorizedProjectPath;
  }

  get providerAvailable(): boolean {
    return this.#providerAvailable;
  }

  get trustedExplicitFixPlanRequested(): boolean {
    return this.#trustedExplicitFixPlanRequested;
  }

  get startedAt(): string {
    return this.#startedAt;
  }

  get deadline(): number {
    return this.#deadline;
  }

  get maxContextBytes(): number {
    return this.#maxContextBytes;
  }

  get emergencyDiagnosticReserveBytes(): number {
    return this.#emergencyDiagnosticReserveBytes;
  }

  get emergencyDiagnosticGuaranteed(): boolean {
    return this.#emergencyDiagnosticGuaranteed;
  }

  get diagnosticReserveBytes(): number {
    return this.#emergencyDiagnosticReserveBytes;
  }

  get estimatedBytes(): number {
    return this.#estimatedBytes;
  }

  get remainingBudgetBytes(): number {
    return Math.max(0, this.#maxContextBytes - this.#estimatedBytes);
  }

  get remainingNormalBudgetBytes(): number {
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const normalUsed = this.#estimatedBytes - emergencyUsed;
    const effectiveEmergencyFloor = Math.max(emergencyUsed, this.#emergencyDiagnosticReserveBytes);
    return Math.max(0, this.#maxContextBytes - normalUsed - effectiveEmergencyFloor);
  }

  get remainingDataBudgetBytes(): number {
    return this.remainingNormalBudgetBytes;
  }

  get remainingEmergencyDiagnosticBytes(): number {
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const normalUsed = this.#estimatedBytes - emergencyUsed;
    const cap =
      this.#emergencyDiagnosticReserveBytes > 0
        ? Math.min(this.#emergencyDiagnosticReserveBytes, this.#maxContextBytes - normalUsed)
        : this.#maxContextBytes - normalUsed;
    return Math.max(0, cap - emergencyUsed);
  }

  get currentStepId(): string | undefined {
    return this.#currentStepId;
  }

  get scanId(): string | undefined {
    return this.#scanId;
  }

  get scanVerified(): boolean {
    return this.#scanVerified;
  }

  get sourceHash(): string | undefined {
    return this.#sourceHash;
  }

  getBudgetSummary(): Readonly<ContextBudgetSummary> {
    const slotBytesObj: Record<string, number> = {};
    for (const [k, v] of this.#slotBytes.entries()) {
      slotBytesObj[k] = v;
    }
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

  setCurrentStepId(stepId: string | undefined): void {
    this.#currentStepId = stepId;
  }

  #getEmergencyDiagnosticUsedBytes(): number {
    return this.#slotBytes.get(EMERGENCY_DIAGNOSTIC_SLOT) ?? 0;
  }

  #recomputeEstimatedBytesFromLedger(): void {
    let sum = 0;
    for (const v of this.#slotBytes.values()) {
      sum += v;
    }
    this.#estimatedBytes = sum;
  }

  #sanitize<T>(value: unknown, freeze = true, maxTotalBytes = this.#maxContextBytes): JsonSanitizeResult<T> {
    return internalSanitizeAndMeasureJsonValue<T>(
      value,
      {
        freeze,
        maxTotalBytes: Math.min(maxTotalBytes, HARD_MAX_CONTEXT_BYTES),
      },
      this.#faultInjector,
    );
  }

  #setSlotBytes(slot: ContextSlotName, bytes: number): void {
    if (bytes <= 0) {
      this.#slotBytes.delete(slot);
    } else {
      this.#slotBytes.set(slot, bytes);
    }
    this.#recomputeEstimatedBytesFromLedger();
  }

  /**
   * Computes remaining room for a candidate batch write with strict isolation of the emergency
   * diagnostic slice:
   * - Normal writes (`isEmergencyDiagnosticWrite = false`) — which include ALL engineering data,
   *   `stepResults`, `coverageGaps`, and `degradedReasons` — can NEVER consume a single byte of
   *   `#emergencyDiagnosticReserveBytes`.
   * - Emergency diagnostic writes (`isEmergencyDiagnosticWrite = true`, exclusively
   *   `budgetOverflowDiagnostics`) are strictly bounded inside `#emergencyDiagnosticReserveBytes`
   *   (or remaining free bytes when reserve is 0 on tiny budgets < 1 KiB) and NEVER exceed `maxContextBytes`.
   */
  #maxTotalBytesForBatch(slots: readonly ContextSlotName[], isEmergencyDiagnosticWrite: boolean): number {
    let oldSum = 0;
    const seen = new Set<ContextSlotName>();
    for (const s of slots) {
      if (!seen.has(s)) {
        seen.add(s);
        oldSum += this.#slotBytes.get(s) ?? 0;
      }
    }
    if (isEmergencyDiagnosticWrite) {
      const maxRemainingInContext = Math.max(0, this.#maxContextBytes - (this.#estimatedBytes - oldSum));
      if (this.#emergencyDiagnosticReserveBytes > 0) {
        return Math.min(this.#emergencyDiagnosticReserveBytes, maxRemainingInContext);
      }
      return maxRemainingInContext;
    }
    const emergencyUsed = this.#getEmergencyDiagnosticUsedBytes();
    const effectiveEmergencyFloor = Math.max(emergencyUsed, this.#emergencyDiagnosticReserveBytes);
    const otherNormalBytes = this.#estimatedBytes - emergencyUsed - oldSum;
    return Math.max(0, this.#maxContextBytes - effectiveEmergencyFloor - otherNormalBytes);
  }

  #checkAtomicBatchBudget(
    batch: ReadonlyArray<{ slot: ContextSlotName; bytes: number }>,
    isEmergencyDiagnosticWrite = false,
  ): { ok: true; nextTotalBytes: number } | { ok: false; requestedBytes: number; remainingBudgetBytes: number } {
    const allowedForBatch = this.#maxTotalBytesForBatch(
      batch.map((b) => b.slot),
      isEmergencyDiagnosticWrite,
    );
    let newSum = 0;
    let oldSum = 0;
    const seen = new Set<ContextSlotName>();
    for (const item of batch) {
      if (!seen.has(item.slot)) {
        seen.add(item.slot);
        oldSum += this.#slotBytes.get(item.slot) ?? 0;
      }
      newSum += item.bytes;
    }
    const nextTotalBytes = this.#estimatedBytes - oldSum + newSum;
    if (newSum > allowedForBatch || nextTotalBytes > this.#maxContextBytes) {
      return {
        ok: false,
        requestedBytes: newSum,
        remainingBudgetBytes: allowedForBatch,
      };
    }
    return { ok: true, nextTotalBytes };
  }

  /**
   * Records a strictly bounded, JSON-sanitized emergency budget-overflow diagnostic into the
   * dedicated `budgetOverflowDiagnostics` slot carved inside `maxContextBytes`.
   *
   * - Never writes duplicate entries into `#coverageGaps` (zero double-counting).
   * - Bounds growth strictly to `MAX_EMERGENCY_DIAGNOSTIC_RECORDS` (4 entries) and the reserved
   *   emergency byte slice by merging same `(stepId, slot)` events or evicting the oldest entry
   *   while tracking cumulative `overflowCount`.
   * - NEVER silently ignores write failures: returns explicit `{ recorded, code?, message? }`.
   */
  recordEmergencyBudgetOverflow(params: {
    stepId: string;
    toolName: CoverageGap['toolName'];
    slot: string;
    requestedBytes: number;
    remainingBudgetBytes: number;
  }): EmergencyDiagnosticWriteResult {
    const allowedEmergencyBytes = this.#maxTotalBytesForBatch([EMERGENCY_DIAGNOSTIC_SLOT], true);
    if (allowedEmergencyBytes < 2) {
      return {
        recorded: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        message: `Emergency diagnostic reserve unavailable (${allowedEmergencyBytes} bytes remaining in maxContextBytes=${this.#maxContextBytes}).`,
      };
    }

    const safeStepId = typeof params.stepId === 'string' ? params.stepId.slice(0, 64) : 'unknown';
    const safeSlot = typeof params.slot === 'string' ? params.slot.slice(0, 64) : 'unknown';
    const safeRequested = Number.isFinite(params.requestedBytes) ? Math.max(0, Math.trunc(params.requestedBytes)) : 0;
    const safeRemaining = Number.isFinite(params.remainingBudgetBytes)
      ? Math.max(0, Math.trunc(params.remainingBudgetBytes))
      : 0;

    // Build candidate bounded list: merge same (stepId, slot) or cap at MAX_EMERGENCY_DIAGNOSTIC_RECORDS
    const buildCandidate = (
      existing: readonly Readonly<BudgetOverflowDiagnostic>[],
      maxEntries: number,
    ): BudgetOverflowDiagnostic[] => {
      const next = existing.map((d) => ({ ...d }));
      const matchIdx = next.findIndex((d) => d.stepId === safeStepId && d.slot === safeSlot);
      if (matchIdx >= 0) {
        next[matchIdx] = {
          code: 'CONTEXT_BUDGET_EXCEEDED',
          stepId: safeStepId,
          toolName: params.toolName,
          slot: safeSlot,
          requestedBytes: safeRequested,
          remainingBudgetBytes: safeRemaining,
          overflowCount: next[matchIdx].overflowCount + 1,
        };
      } else {
        const totalPriorOverflows = next.length >= maxEntries ? next[0].overflowCount : 0;
        if (next.length >= maxEntries) {
          next.shift();
        }
        next.push({
          code: 'CONTEXT_BUDGET_EXCEEDED',
          stepId: safeStepId,
          toolName: params.toolName,
          slot: safeSlot,
          requestedBytes: safeRequested,
          remainingBudgetBytes: safeRemaining,
          overflowCount: 1 + totalPriorOverflows,
        });
      }
      return next;
    };

    const tryCommitList = (
      candidateList: BudgetOverflowDiagnostic[],
    ): { ok: true } | { ok: false; code: ContextWriteErrorCode; message: string } => {
      const san = this.#sanitize<ReadonlyArray<Readonly<BudgetOverflowDiagnostic>>>(
        candidateList,
        true,
        allowedEmergencyBytes,
      );
      if (!san.ok) {
        return { ok: false, code: san.code, message: san.message };
      }
      const check = this.#checkAtomicBatchBudget(
        [{ slot: EMERGENCY_DIAGNOSTIC_SLOT, bytes: san.utf8Bytes }],
        true,
      );
      if (!check.ok) {
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          message: `Emergency diagnostic (${check.requestedBytes}B) exceeds reserved slice (${check.remainingBudgetBytes}B).`,
        };
      }
      this.#budgetOverflowDiagnostics.length = 0;
      for (const item of san.value) {
        this.#budgetOverflowDiagnostics.push(item);
      }
      this.#setSlotBytes(EMERGENCY_DIAGNOSTIC_SLOT, san.utf8Bytes);
      return { ok: true };
    };

    // 1. Try bounded list up to MAX_EMERGENCY_DIAGNOSTIC_RECORDS
    const firstAttempt = tryCommitList(buildCandidate(this.#budgetOverflowDiagnostics, MAX_EMERGENCY_DIAGNOSTIC_RECORDS));
    if (firstAttempt.ok) {
      return { recorded: true };
    }
    if (firstAttempt.code !== 'CONTEXT_BUDGET_EXCEEDED') {
      return { recorded: false, code: firstAttempt.code, message: firstAttempt.message };
    }

    // 2. Compact to a single bounded latest-overflow record preserving cumulative overflowCount
    const cumulativeCount =
      this.#budgetOverflowDiagnostics.reduce((acc, d) => acc + d.overflowCount, 0) + 1;
    const singleAttempt = tryCommitList([
      {
        code: 'CONTEXT_BUDGET_EXCEEDED',
        stepId: safeStepId.slice(0, 32),
        toolName: params.toolName,
        slot: safeSlot.slice(0, 32),
        requestedBytes: safeRequested,
        remainingBudgetBytes: safeRemaining,
        overflowCount: cumulativeCount,
      },
    ]);
    if (singleAttempt.ok) {
      return { recorded: true };
    }
    return { recorded: false, code: singleAttempt.code, message: singleAttempt.message };
  }

  #recordBudgetExceededGap(params: {
    stepId: string;
    toolName: CoverageGap['toolName'];
    slot: string;
    requestedBytes: number;
    remainingBudgetBytes: number;
  }): EmergencyDiagnosticWriteResult {
    const emergencyRes = this.recordEmergencyBudgetOverflow(params);
    // Best-effort bounded degraded reason in the normal pool (never touches emergency reserve)
    this.appendDegradedReason(`${params.stepId}: CONTEXT_BUDGET_EXCEEDED:${params.slot}`);
    return emergencyRes;
  }

  #verifyProjectIdentity(
    projectId: string,
    projectPath: string,
    allowedRoots?: readonly string[],
  ): { ok: true; canonicalPath: string } | { ok: false; message: string } {
    const effectiveRoots = allowedRoots ? [...allowedRoots] : this.#allowedRoots ? [...this.#allowedRoots] : undefined;
    const pid = typeof projectId === 'string' ? projectId.trim() : '';
    const ppath = typeof projectPath === 'string' ? projectPath.trim() : '';
    if (!pid || pid !== this.#authorizedProjectId) {
      return {
        ok: false,
        message: `Project ID "${pid}" does not match authorizedProjectId "${this.#authorizedProjectId}".`,
      };
    }
    if (!ppath) {
      return {
        ok: false,
        message: 'Project path is required for context write verification.',
      };
    }
    try {
      const resolved = resolveEprj3Target(ppath, { allowedRoots: effectiveRoots });
      const real = resolveTrustedProjectPath(resolved.rootDir, { allowedRoots: effectiveRoots }).realPath;
      const authResolved = resolveEprj3Target(this.#authorizedProjectPath, { allowedRoots: effectiveRoots });
      const authReal = resolveTrustedProjectPath(authResolved.rootDir, { allowedRoots: effectiveRoots }).realPath;
      if (!sameCanonicalPath(real, authReal)) {
        return {
          ok: false,
          message: 'Canonical project path does not match authorizedProjectPath (cross-project write blocked).',
        };
      }
      if (basename(real) !== this.#authorizedProjectId) {
        return {
          ok: false,
          message: 'Canonical project basename does not match authorizedProjectId.',
        };
      }
      return { ok: true, canonicalPath: real };
    } catch (err) {
      return {
        ok: false,
        message: `Project path verification failed: ${err instanceof Error ? err.message : 'invalid path'}`,
      };
    }
  }

  /**
   * Verifies that `scanId` corresponds to a REAL persisted `ScanRecord` in the Context-bound
   * private `this.#store` (`WorkflowStore`) belonging strictly to `authorizedProjectId` and
   * canonical `authorizedProjectPath`.
   *
   * Security invariants (Phase 1.2 P1-1):
   * - Exclusively trusts the `WorkflowStore` instance bound at Context construction (`this.#store`).
   * - Fails closed when `this.#store` is unbound or is not a real `WorkflowStore` instance.
   * - Rejects any caller-supplied `params.store` whose object identity differs from `this.#store`
   *   (blocks `fakeStore` injection and cross-store substitution).
   * - Rejects missing ScanRecord, forged caller objects, cross-project scans, and same-basename
   *   sibling directory collisions.
   */
  #verifyPersistedScanRecord(params: {
    scanId: string;
    store?: WorkflowStore;
    allowedRoots?: readonly string[];
    callerSuppliedRecord?: ScanRecord;
  }): { ok: true; scanRecord: ScanRecord } | { ok: false; message: string } {
    const boundStore = this.#store;
    if (!(boundStore instanceof WorkflowStore) || typeof boundStore.getScan !== 'function') {
      return {
        ok: false,
        message: 'Context is not bound to a trusted WorkflowStore instance (fail-closed).',
      };
    }
    if (params.store !== undefined && params.store !== boundStore) {
      return {
        ok: false,
        message: 'Caller-supplied store does not match the Context-bound WorkflowStore instance (store substitution denied).',
      };
    }
    const scanId = typeof params.scanId === 'string' ? params.scanId.trim() : '';
    if (!scanId) {
      return { ok: false, message: 'scanId must be a non-empty string.' };
    }
    const persisted = boundStore.getScan(scanId);
    if (!persisted) {
      return {
        ok: false,
        message: `Persisted ScanRecord "${scanId}" does not exist in WorkflowStore.`,
      };
    }
    if (persisted.scanId !== scanId) {
      return {
        ok: false,
        message: `Persisted ScanRecord scanId mismatch ("${persisted.scanId}" !== "${scanId}").`,
      };
    }
    const projCheck = this.#verifyProjectIdentity(persisted.projectId, persisted.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return {
        ok: false,
        message: `Persisted ScanRecord "${scanId}" failed project ownership check: ${projCheck.message}`,
      };
    }

    // If caller also supplied a ScanRecord object, cross-check it against the authoritative WorkflowStore record
    if (params.callerSuppliedRecord !== undefined) {
      const supplied = params.callerSuppliedRecord;
      if (
        !supplied ||
        typeof supplied !== 'object' ||
        supplied.scanId !== persisted.scanId ||
        supplied.projectId !== persisted.projectId ||
        supplied.sourceHash !== persisted.sourceHash
      ) {
        return {
          ok: false,
          message: `Caller-supplied ScanRecord for "${scanId}" does not match authoritative WorkflowStore record (forged record rejected).`,
        };
      }
      const suppliedProjCheck = this.#verifyProjectIdentity(
        supplied.projectId,
        supplied.projectPath,
        params.allowedRoots,
      );
      if (!suppliedProjCheck.ok || !sameCanonicalPath(suppliedProjCheck.canonicalPath, projCheck.canonicalPath)) {
        return {
          ok: false,
          message: `Caller-supplied ScanRecord path for "${scanId}" does not match authorized canonical path.`,
        };
      }
    }

    return { ok: true, scanRecord: persisted };
  }

  /**
   * Reserves UTF-8 bytes for C2-B prompt input construction.
   * Replaces any prior reservation cleanly (no double-counting), releases transient budget when
   * `bytes === 0`, respects `emergencyDiagnosticReserveBytes`, and records a bounded emergency
   * diagnostic on `CONTEXT_BUDGET_EXCEEDED` with explicit `emergencyDiagnosticRecorded`.
   */
  reservePromptBudget(bytes: number): ContextWriteResult {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || !Number.isInteger(bytes) || bytes < 0) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'promptReserved',
        message: 'Prompt budget reservation must be a finite non-negative integer.',
      };
    }
    const normalizedBytes = bytes === 0 ? 0 : bytes;
    const check = this.#checkAtomicBatchBudget([{ slot: 'promptReserved', bytes: normalizedBytes }], false);
    if (!check.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: this.#currentStepId ?? 'context_engine',
        toolName: 'context_engine',
        slot: 'promptReserved',
        requestedBytes: check.requestedBytes,
        remainingBudgetBytes: check.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'promptReserved',
        requestedBytes: check.requestedBytes,
        remainingBudgetBytes: check.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Cannot reserve ${normalizedBytes} bytes for prompt input (${check.remainingBudgetBytes} bytes remaining).`,
      };
    }
    this.#setSlotBytes('promptReserved', normalizedBytes);
    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  #measureAndCommitStepResultsMap(
    candidateMap: Map<string, Readonly<StepExecutionRecord>>,
  ): ContextWriteResult {
    const compactAll: Record<string, unknown> = {};
    for (const [id, r] of candidateMap.entries()) {
      compactAll[id] = buildCompactStepRecord(r as StepExecutionRecord);
    }
    const maxForSlot = this.#maxTotalBytesForBatch(['stepResults'], false);
    if (maxForSlot < 2) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'stepResults',
        requestedBytes: 2,
        remainingBudgetBytes: maxForSlot,
        message: `Normal context budget exhausted for stepResults (${maxForSlot} bytes remaining; emergency diagnostic reserve protected).`,
      };
    }
    const measured = this.#sanitize(compactAll, false, maxForSlot);
    if (!measured.ok) {
      return {
        ok: false,
        code: measured.code,
        slot: 'stepResults',
        ...(measured.requestedBytes !== undefined ? { requestedBytes: measured.requestedBytes } : {}),
        remainingBudgetBytes: maxForSlot,
        message: measured.message,
      };
    }
    const check = this.#checkAtomicBatchBudget([{ slot: 'stepResults', bytes: measured.utf8Bytes }], false);
    if (!check.ok) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'stepResults',
        requestedBytes: check.requestedBytes,
        remainingBudgetBytes: check.remainingBudgetBytes,
        message: `Context budget exceeded updating stepResults (${check.requestedBytes} > ${check.remainingBudgetBytes}).`,
      };
    }

    this.#stepResults.clear();
    for (const [id, r] of candidateMap.entries()) {
      this.#stepResults.set(id, r);
    }
    this.#setSlotBytes('stepResults', measured.utf8Bytes);
    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  initStepRecord(record: StepExecutionRecord): ContextWriteResult {
    if (record.output !== undefined) {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'stepResults',
        message: 'Raw tool output must not be stored on StepExecutionRecord.',
      };
    }
    const compact = buildCompactStepRecord(record);
    const san = this.#sanitize<Readonly<StepExecutionRecord>>(compact, true, this.#maxContextBytes);
    if (!san.ok) {
      return { ok: false, code: san.code, slot: 'stepResults', message: san.message };
    }
    const candidateMap = new Map(this.#stepResults);
    candidateMap.set(record.stepId, san.value);
    return this.#measureAndCommitStepResultsMap(candidateMap);
  }

  getStepRecord(stepId: string): Readonly<StepExecutionRecord> | undefined {
    const rec = this.#stepResults.get(stepId);
    if (!rec) return undefined;
    const cloned = this.#sanitize<Readonly<StepExecutionRecord>>(
      buildCompactStepRecord(rec as StepExecutionRecord),
      true,
      this.#maxContextBytes,
    );
    if (!cloned.ok) {
      throw new Error(`Context error [CONTEXT_SNAPSHOT_FAILED]: failed to clone step record "${stepId}".`);
    }
    return cloned.value;
  }

  getAllStepRecords(): ReadonlyArray<Readonly<StepExecutionRecord>> {
    const out: Readonly<StepExecutionRecord>[] = [];
    for (const id of this.#stepResults.keys()) {
      const rec = this.getStepRecord(id);
      if (rec) out.push(rec);
    }
    return Object.freeze(out);
  }

  /**
   * Atomically updates a step execution record under full JSON sanitization and budget enforcement.
   * Rejects any attempt to store raw `output` on `StepExecutionRecord` and leaves the prior record
   * untouched on budget overflow or sanitization/measurement failure.
   */
  tryUpdateStepRecord(
    stepId: string,
    updater: (rec: StepExecutionRecord) => void,
  ):
    | (ContextWriteResult & { readonly ok: true; readonly record: Readonly<StepExecutionRecord> })
    | (ContextWriteResult & { readonly ok: false }) {
    const existing = this.#stepResults.get(stepId);
    if (!existing) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'stepResults',
        message: `Unknown stepId "${stepId}".`,
      };
    }
    const draftClone = this.#sanitize<StepExecutionRecord>(
      buildCompactStepRecord(existing as StepExecutionRecord),
      false,
      this.#maxContextBytes,
    );
    if (!draftClone.ok) {
      return { ok: false, code: draftClone.code, slot: 'stepResults', message: draftClone.message };
    }

    const draft = draftClone.value;
    updater(draft);

    if (draft.output !== undefined) {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'stepResults',
        message: `Storing raw "output" on StepExecutionRecord ("${stepId}") is forbidden; use dedicated verified context slots.`,
      };
    }

    const san = this.#sanitize<Readonly<StepExecutionRecord>>(
      buildCompactStepRecord(draft),
      true,
      this.#maxContextBytes,
    );
    if (!san.ok) {
      return { ok: false, code: san.code, slot: 'stepResults', message: san.message };
    }

    const candidateMap = new Map(this.#stepResults);
    candidateMap.set(stepId, san.value);
    const commitRes = this.#measureAndCommitStepResultsMap(candidateMap);
    if (!commitRes.ok) {
      return commitRes;
    }
    return {
      ...commitRes,
      record: san.value,
    };
  }

  /**
   * Convenience wrapper around `tryUpdateStepRecord` that returns the updated frozen record
   * (or keeps the previous record intact if a secondary metadata update exceeds tight budget).
   */
  updateStepRecord(stepId: string, updater: (rec: StepExecutionRecord) => void): Readonly<StepExecutionRecord> {
    const res = this.tryUpdateStepRecord(stepId, updater);
    if (!res.ok) {
      throw new Error(`Context error [${res.code}]: ${res.message}`);
    }
    return res.record;
  }

  /**
   * Atomically validates, measures, and appends a `CoverageGap` under strict budget enforcement.
   * Never pushes an unvalidated fallback or exceeds `maxContextBytes`.
   */
  appendCoverageGap(gap: CoverageGap): ContextWriteResult {
    const maxForSlot = this.#maxTotalBytesForBatch(['coverageGaps'], false);
    if (maxForSlot < 2) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'coverageGaps',
        requestedBytes: 2,
        remainingBudgetBytes: maxForSlot,
        message: `Normal context budget exhausted for coverageGaps (${maxForSlot} bytes remaining; emergency diagnostic reserve protected).`,
      };
    }
    const sanitizedGap = this.#sanitize<Readonly<CoverageGap>>(gap, true, maxForSlot);
    if (!sanitizedGap.ok) {
      return {
        ok: false,
        code: sanitizedGap.code,
        slot: 'coverageGaps',
        ...(sanitizedGap.requestedBytes !== undefined ? { requestedBytes: sanitizedGap.requestedBytes } : {}),
        remainingBudgetBytes: maxForSlot,
        message: sanitizedGap.message,
      };
    }

    const candidateList = [...this.#coverageGaps, sanitizedGap.value];
    const measuredAll = this.#sanitize(candidateList, false, maxForSlot);
    if (!measuredAll.ok) {
      return {
        ok: false,
        code: measuredAll.code,
        slot: 'coverageGaps',
        ...(measuredAll.requestedBytes !== undefined ? { requestedBytes: measuredAll.requestedBytes } : {}),
        remainingBudgetBytes: maxForSlot,
        message: measuredAll.message,
      };
    }
    const check = this.#checkAtomicBatchBudget([{ slot: 'coverageGaps', bytes: measuredAll.utf8Bytes }], false);
    if (!check.ok) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'coverageGaps',
        requestedBytes: check.requestedBytes,
        remainingBudgetBytes: check.remainingBudgetBytes,
        message: `Context budget exceeded appending CoverageGap (${check.requestedBytes} > ${check.remainingBudgetBytes}).`,
      };
    }

    this.#coverageGaps.push(sanitizedGap.value);
    this.#setSlotBytes('coverageGaps', measuredAll.utf8Bytes);
    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Atomically validates, measures, and appends a degraded reason under strict normal-pool budget enforcement
   * (cannot consume the emergency diagnostic reserve).
   */
  appendDegradedReason(reason: string): ContextWriteResult {
    if (typeof reason !== 'string' || !reason.trim()) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'degradedReasons',
        message: 'Degraded reason must be a non-empty string.',
      };
    }
    const maxForSlot = this.#maxTotalBytesForBatch(['degradedReasons'], false);
    if (maxForSlot < 2) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'degradedReasons',
        requestedBytes: 2,
        remainingBudgetBytes: maxForSlot,
        message: `Normal context budget exhausted for degradedReasons (${maxForSlot} bytes remaining; emergency diagnostic reserve protected).`,
      };
    }
    const candidateList = [...this.#degradedReasons, reason];
    const measuredAll = this.#sanitize(candidateList, false, maxForSlot);
    if (!measuredAll.ok) {
      return {
        ok: false,
        code: measuredAll.code,
        slot: 'degradedReasons',
        ...(measuredAll.requestedBytes !== undefined ? { requestedBytes: measuredAll.requestedBytes } : {}),
        remainingBudgetBytes: maxForSlot,
        message: measuredAll.message,
      };
    }
    const check = this.#checkAtomicBatchBudget([{ slot: 'degradedReasons', bytes: measuredAll.utf8Bytes }], false);
    if (!check.ok) {
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'degradedReasons',
        requestedBytes: check.requestedBytes,
        remainingBudgetBytes: check.remainingBudgetBytes,
        message: `Context budget exceeded appending degradedReason (${check.requestedBytes} > ${check.remainingBudgetBytes}).`,
      };
    }

    this.#degradedReasons.push(reason);
    this.#setSlotBytes('degradedReasons', measuredAll.utf8Bytes);
    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Explicitly forbids direct/uncontrolled writes to protected identity slots (`authorizedProjectId`,
   * `authorizedProjectPath`) and Executor-controlled finding slots (`candidateFindings`,
   * `validatedFindings`, `validatedFindingsMeta`). Controlled finding writes must go exclusively
   * through `commitCandidateFindings()` or `commitValidatedFindings()`.
   */
  writeProtectedSlotGuard(
    slotName: string,
  ): { readonly ok: false; readonly code: 'FORBIDDEN_CONTEXT_WRITE'; readonly slot: string; readonly message: string } {
    return {
      ok: false,
      code: 'FORBIDDEN_CONTEXT_WRITE',
      slot: slotName,
      message: `Direct write to protected/controlled context slot "${slotName}" is strictly forbidden; use authorized Executor commit methods only.`,
    };
  }

  /**
   * Atomically validates, rejects forged verification fields, sanitizes, freezes, and commits
   * unverified AI candidate findings exclusively from `step_semantic_review` into `candidateFindings`
   * (Rev.2.3 §7.3). Never touches `deterministicFindings`, `validatedFindings`, or `validatedFindingsMeta`.
   */
  commitCandidateFindings(params: CommitCandidateFindingsParams): ContextWriteResult {
    if (!params || typeof params !== 'object') {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'candidateFindings',
        message: 'commitCandidateFindings params must be a plain object.',
      };
    }

    // 1. Strict stepId ownership gate
    if (params.stepId !== 'step_semantic_review') {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'candidateFindings',
        message: `Only "step_semantic_review" may write candidateFindings (got "${String(params.stepId)}").`,
      };
    }

    // 2. Project identity verification
    const projCheck = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'candidateFindings', message: projCheck.message };
    }

    // 3. Array & upper-bound count validation (MAX_FINDINGS_PER_RESPONSE = 32)
    if (!Array.isArray(params.candidates)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'candidateFindings',
        message: 'candidates must be an array of UnverifiedCandidateFinding objects.',
      };
    }
    if (params.candidates.length > MAX_FINDINGS_PER_RESPONSE) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'candidateFindings',
        message: `candidates length (${params.candidates.length}) exceeds MAX_FINDINGS_PER_RESPONSE (${MAX_FINDINGS_PER_RESPONSE}).`,
      };
    }

    // 4. Pre-allocation normal-pool budget check (never touches emergency diagnostic reserve)
    const allowedSlotBytes = this.#maxTotalBytesForBatch(['candidateFindings'], false);
    if (allowedSlotBytes < 2) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'context_engine',
        slot: 'candidateFindings',
        requestedBytes: 2,
        remainingBudgetBytes: allowedSlotBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'candidateFindings',
        requestedBytes: 2,
        remainingBudgetBytes: allowedSlotBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exhausted before committing candidateFindings (${allowedSlotBytes} bytes remaining).`,
      };
    }

    // 5. JSON sanitization, deep clone, deep freeze, and exact UTF-8 byte measurement
    const sanitized = this.#sanitize<ReadonlyArray<Readonly<UnverifiedCandidateFinding>>>(
      params.candidates,
      true,
      allowedSlotBytes,
    );
    if (!sanitized.ok) {
      if (sanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const reqBytes = sanitized.requestedBytes ?? allowedSlotBytes + 1;
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'context_engine',
          slot: 'candidateFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedSlotBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'candidateFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedSlotBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: sanitized.message,
        };
      }
      return {
        ok: false,
        code: sanitized.code,
        slot: 'candidateFindings',
        message: sanitized.message,
      };
    }

    // 6. Strict trust-label, sourceStepId, anti-forgery, raw schema, and provenance checks
    for (let i = 0; i < sanitized.value.length; i++) {
      const item = sanitized.value[i] as unknown;
      if (!isPlainRecord(item)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}] must be a plain object.`,
        };
      }

      for (const key of Object.getOwnPropertyNames(item)) {
        if (FORBIDDEN_CANDIDATE_FORGED_FIELDS.has(key)) {
          return {
            ok: false,
            code: 'FORBIDDEN_CONTEXT_WRITE',
            slot: 'candidateFindings',
            message: `candidates[${i}] contains forbidden forged verification field "${key}".`,
          };
        }
        if (!ALLOWED_CANDIDATE_WRAPPER_KEYS.has(key)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'candidateFindings',
            message: `candidates[${i}] contains unsupported property "${key}".`,
          };
        }
      }

      if (item.trustLabel !== 'UNVERIFIED') {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'candidateFindings',
          message: `candidates[${i}].trustLabel must be strictly "UNVERIFIED" (got "${String(item.trustLabel)}").`,
        };
      }
      if (item.sourceStepId !== 'step_semantic_review') {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'candidateFindings',
          message: `candidates[${i}].sourceStepId must be strictly "step_semantic_review" (got "${String(item.sourceStepId)}").`,
        };
      }

      // Validate raw candidate payload
      const raw = item.raw;
      if (!isPlainRecord(raw)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw must be a plain object.`,
        };
      }
      for (const rKey of Object.getOwnPropertyNames(raw)) {
        if (FORBIDDEN_CANDIDATE_FORGED_FIELDS.has(rKey)) {
          return {
            ok: false,
            code: 'FORBIDDEN_CONTEXT_WRITE',
            slot: 'candidateFindings',
            message: `candidates[${i}].raw contains forbidden forged verification field "${rKey}".`,
          };
        }
        if (!ALLOWED_RAW_CANDIDATE_KEYS.has(rKey)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'candidateFindings',
            message: `candidates[${i}].raw contains unsupported property "${rKey}".`,
          };
        }
      }
      if (!isNonEmptyString(raw.title)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.title must be a non-empty string.`,
        };
      }
      if (!isNonEmptyString(raw.evidence)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.evidence must be a non-empty string.`,
        };
      }
      if (
        !Array.isArray(raw.designators) ||
        raw.designators.length === 0 ||
        !raw.designators.every((d) => isNonEmptyString(d))
      ) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.designators must be a non-empty array of non-empty strings.`,
        };
      }
      if (raw.ruleId !== undefined && !isNonEmptyString(raw.ruleId)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.ruleId must be a non-empty string when provided.`,
        };
      }
      if (raw.category !== undefined && (typeof raw.category !== 'string' || !VALID_FINDING_CATEGORIES.has(raw.category))) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.category "${String(raw.category)}" is invalid.`,
        };
      }
      if (raw.severity !== undefined && (typeof raw.severity !== 'string' || !VALID_RAW_SEVERITIES.has(raw.severity))) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.severity "${String(raw.severity)}" is invalid.`,
        };
      }
      if (raw.nets !== undefined && (!Array.isArray(raw.nets) || !raw.nets.every((n) => isNonEmptyString(n)))) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.nets must be an array of non-empty strings when provided.`,
        };
      }
      if (raw.suggestion !== undefined && typeof raw.suggestion !== 'string') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].raw.suggestion must be a string when provided.`,
        };
      }
      if (raw.document !== undefined) {
        const docCheck = validateDocumentRefObject(raw.document, `candidates[${i}].raw.document`);
        if (!docCheck.ok) {
          return { ok: false, code: docCheck.code, slot: 'candidateFindings', message: docCheck.message };
        }
      }

      // Validate provenance
      const prov = item.provenance;
      if (!isPlainRecord(prov)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].provenance must be a plain object.`,
        };
      }
      for (const pKey of Object.getOwnPropertyNames(prov)) {
        if (!ALLOWED_PROVENANCE_KEYS.has(pKey)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'candidateFindings',
            message: `candidates[${i}].provenance contains unsupported property "${pKey}".`,
          };
        }
      }
      if (
        !isNonEmptyString(prov.configuredModel) ||
        !isNonEmptyString(prov.responseModel) ||
        !isNonEmptyString(prov.promptVersion) ||
        !isNonEmptyString(prov.promptHash)
      ) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].provenance requires non-empty configuredModel, responseModel, promptVersion, and promptHash.`,
        };
      }
      if (typeof prov.durationMs !== 'number' || !Number.isFinite(prov.durationMs) || prov.durationMs < 0) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'candidateFindings',
          message: `candidates[${i}].provenance.durationMs must be a non-negative finite number.`,
        };
      }
      if (prov.usage !== undefined) {
        if (!isPlainRecord(prov.usage)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'candidateFindings',
            message: `candidates[${i}].provenance.usage must be a plain object when provided.`,
          };
        }
        for (const uKey of Object.getOwnPropertyNames(prov.usage)) {
          if (!ALLOWED_PROVENANCE_USAGE_KEYS.has(uKey)) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_DATA',
              slot: 'candidateFindings',
              message: `candidates[${i}].provenance.usage contains unsupported property "${uKey}".`,
            };
          }
          if (!isNonNegativeFiniteInteger(prov.usage[uKey])) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_DATA',
              slot: 'candidateFindings',
              message: `candidates[${i}].provenance.usage.${uKey} must be a non-negative finite integer.`,
            };
          }
        }
      }
    }

    // 7. Final atomic budget verification & commit
    const budgetCheck = this.#checkAtomicBatchBudget(
      [{ slot: 'candidateFindings', bytes: sanitized.utf8Bytes }],
      false,
    );
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'context_engine',
        slot: 'candidateFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'candidateFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing candidateFindings (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      };
    }

    this.#candidateFindings = sanitized.value;
    this.#candidateFindingsCommitted = true;
    this.#setSlotBytes('candidateFindings', sanitized.utf8Bytes);

    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Atomically validates, verifies real persisted `ScanRecord` + `step_semantic_review === 'OK'`,
   * enforces L3/L4 + severity/autoFixable/evidenceStatus/anchors invariants and stats conservation,
   * and commits `validatedFindings` + `validatedFindingsMeta` as a single atomic 2-slot batch
   * (Rev.2.3 §8.1). Never touches `deterministicFindings`, `candidateFindings`, or the emergency
   * diagnostic reserve.
   */
  commitValidatedFindings(params: CommitValidatedFindingsParams): ContextWriteResult {
    if (!params || typeof params !== 'object') {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindings',
        message: 'commitValidatedFindings params must be a plain object.',
      };
    }

    // 1. Strict stepId gate
    if (params.stepId !== 'step_validate_findings') {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'validatedFindings',
        message: `Only "step_validate_findings" may write validatedFindings (got "${String(params.stepId)}").`,
      };
    }

    // 2. Project identity verification
    const projCheck = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'validatedFindings', message: projCheck.message };
    }

    // 3 & 4. Mandatory Context-bound WorkflowStore & persisted scanId verification (P1-1)
    const scanRecCheck = this.#verifyPersistedScanRecord({
      scanId: params.scanId,
      store: params.store,
      allowedRoots: params.allowedRoots,
    });
    if (!scanRecCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'validatedFindings', message: scanRecCheck.message };
    }
    const authoritativeScan = scanRecCheck.scanRecord;

    // 5. Mandatory current-scan identity & upstream step_scan === 'OK' verification (P1-2)
    const scanStepRec = this.#stepResults.get('step_scan');
    if (!scanStepRec || scanStepRec.status !== 'OK') {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'validatedFindings',
        message: `Cannot commit validatedFindings while "step_scan" status is "${scanStepRec?.status ?? 'MISSING'}" (must be "OK").`,
      };
    }
    if (!this.#scanVerified || typeof this.#scanId !== 'string' || !this.#scanId.trim()) {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'validatedFindings',
        message: 'Cannot commit validatedFindings before current scan is verified in Context (fail-closed).',
      };
    }
    if (
      typeof params.scanId !== 'string' ||
      params.scanId !== this.#scanId ||
      authoritativeScan.scanId !== this.#scanId
    ) {
      return {
        ok: false,
        code: 'CROSS_PROJECT_DENIED',
        slot: 'validatedFindings',
        message: `Validated findings scanId "${String(params.scanId)}" does not match current verified Context scanId "${this.#scanId}".`,
      };
    }

    // 6. Upstream step_semantic_review must exist and have status === 'OK'
    const semanticRec = this.#stepResults.get('step_semantic_review');
    if (!semanticRec || semanticRec.status !== 'OK') {
      return {
        ok: false,
        code: 'FORBIDDEN_CONTEXT_WRITE',
        slot: 'validatedFindings',
        message: `Cannot commit validatedFindings while "step_semantic_review" status is "${semanticRec?.status ?? 'MISSING'}" (must be "OK").`,
      };
    }

    // 6. Validate findings array bounds
    if (!Array.isArray(params.findings)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindings',
        message: 'findings must be an array of VerifiedAuditFinding objects.',
      };
    }
    if (params.findings.length > MAX_FINDINGS_PER_RESPONSE) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindings',
        message: `findings length (${params.findings.length}) exceeds MAX_FINDINGS_PER_RESPONSE (${MAX_FINDINGS_PER_RESPONSE}).`,
      };
    }

    // 7. Inspect & validate stats conservation strictly via own data property descriptors (no getters)
    if (!isPlainRecord(params.stats) || Object.getOwnPropertySymbols(params.stats).length > 0) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindingsMeta',
        message: 'stats must be a plain object with non-negative finite integer counts.',
      };
    }
    const rawStats = params.stats as Record<string, unknown>;
    const extractedStats: Record<string, number> = {};
    for (const key of Object.getOwnPropertyNames(rawStats)) {
      if (DANGEROUS_PROPERTY_NAMES.has(key) || !ALLOWED_VALIDATED_STATS_KEYS.has(key)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindingsMeta',
          message: `stats contains unsupported or dangerous property "${key}".`,
        };
      }
      const desc = Object.getOwnPropertyDescriptor(rawStats, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc) || !desc.enumerable) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindingsMeta',
          message: `stats.${key} must be an enumerable plain data property.`,
        };
      }
      if (!isNonNegativeFiniteInteger(desc.value)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindingsMeta',
          message: `stats.${key} must be a non-negative finite integer.`,
        };
      }
      extractedStats[key] = desc.value;
    }
    for (const requiredStat of ALLOWED_VALIDATED_STATS_KEYS) {
      if (!(requiredStat in extractedStats)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindingsMeta',
          message: `stats is missing required field "${requiredStat}".`,
        };
      }
    }

    const rawItemCount = extractedStats.rawItemCount;
    const validatedCount = extractedStats.validatedCount;
    const hallucinationDroppedCount = extractedStats.hallucinationDroppedCount;
    const unrelatedNetDroppedCount = extractedStats.unrelatedNetDroppedCount;
    const duplicateDroppedCount = extractedStats.duplicateDroppedCount;

    if (validatedCount !== params.findings.length) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindingsMeta',
        message: `Stats conservation violated: validatedCount (${validatedCount}) !== findings.length (${params.findings.length}).`,
      };
    }
    if (validatedCount + hallucinationDroppedCount + duplicateDroppedCount !== rawItemCount) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindingsMeta',
        message: `Stats conservation violated: validatedCount (${validatedCount}) + hallucinationDroppedCount (${hallucinationDroppedCount}) + duplicateDroppedCount (${duplicateDroppedCount}) !== rawItemCount (${rawItemCount}).`,
      };
    }
    if (unrelatedNetDroppedCount > hallucinationDroppedCount) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindingsMeta',
        message: `Stats conservation violated: unrelatedNetDroppedCount (${unrelatedNetDroppedCount}) > hallucinationDroppedCount (${hallucinationDroppedCount}).`,
      };
    }

    // 8. Normalize optional undefined keys on VerifiedAuditFinding / EvidenceAnchor (matches validator.ts L3 output)
    const normalizedFindingsRes = normalizeOptionalUndefinedOnValidatedFindings(params.findings);
    if (!normalizedFindingsRes.ok) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'validatedFindings',
        message: normalizedFindingsRes.message,
      };
    }

    // 9. Atomic 2-slot batch budget pre-check & sanitization
    const allowedBatchBytes = this.#maxTotalBytesForBatch(['validatedFindings', 'validatedFindingsMeta'], false);
    if (allowedBatchBytes < 4) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'validate_findings',
        slot: 'validatedFindings',
        requestedBytes: 4,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'validatedFindings',
        requestedBytes: 4,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exhausted before committing validatedFindings (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const metadataObj: ValidatedFindingsMetadata = {
      scanId: authoritativeScan.scanId,
      rawItemCount,
      validatedCount,
      hallucinationDroppedCount,
      unrelatedNetDroppedCount,
      duplicateDroppedCount,
    };

    const metaSanitized = this.#sanitize<Readonly<ValidatedFindingsMetadata>>(metadataObj, true, allowedBatchBytes);
    if (!metaSanitized.ok) {
      let diag: EmergencyDiagnosticWriteResult | undefined;
      if (metaSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'validate_findings',
          slot: 'validatedFindingsMeta',
          requestedBytes: metaSanitized.requestedBytes ?? allowedBatchBytes + 1,
          remainingBudgetBytes: allowedBatchBytes,
        });
      }
      return {
        ok: false,
        code: metaSanitized.code,
        slot: 'validatedFindingsMeta',
        ...(metaSanitized.requestedBytes !== undefined ? { requestedBytes: metaSanitized.requestedBytes } : {}),
        remainingBudgetBytes: allowedBatchBytes,
        ...(diag ? { emergencyDiagnosticRecorded: diag.recorded, ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}) } : {}),
        message: metaSanitized.message,
      };
    }

    const remainingForFindings = allowedBatchBytes - metaSanitized.utf8Bytes;
    if (remainingForFindings < 2) {
      const reqBytes = metaSanitized.utf8Bytes + 2;
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'validate_findings',
        slot: 'validatedFindings',
        requestedBytes: reqBytes,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'validatedFindings',
        requestedBytes: reqBytes,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing validatedFindings (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const findingsSanitized = this.#sanitize<ReadonlyArray<VerifiedAuditFinding>>(
      normalizedFindingsRes.value,
      true,
      remainingForFindings,
    );
    if (!findingsSanitized.ok) {
      if (findingsSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const reqBytes = metaSanitized.utf8Bytes + (findingsSanitized.requestedBytes ?? remainingForFindings + 1);
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'validate_findings',
          slot: 'validatedFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'validatedFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: findingsSanitized.message,
        };
      }
      return {
        ok: false,
        code: findingsSanitized.code,
        slot: 'validatedFindings',
        message: findingsSanitized.message,
      };
    }

    // 10. Strict per-finding security policy & anchor invariants
    for (let i = 0; i < findingsSanitized.value.length; i++) {
      const f = findingsSanitized.value[i] as unknown;
      if (!isPlainRecord(f)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}] must be a plain object.`,
        };
      }
      if (f.autoFixable !== false) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].autoFixable must be strictly false.`,
        };
      }
      if (typeof f.validationLevel !== 'string' || !VALID_VALIDATED_LEVELS.has(f.validationLevel)) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].validationLevel must be "L3" or "L4" (got "${String(f.validationLevel)}").`,
        };
      }
      if (f.evidenceStatus !== 'REVIEW_REQUIRED') {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].evidenceStatus must be strictly "REVIEW_REQUIRED" (got "${String(f.evidenceStatus)}").`,
        };
      }
      if (f.reviewStatus !== undefined && f.reviewStatus !== 'REVIEW_REQUIRED') {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].reviewStatus cannot escalate to "${String(f.reviewStatus)}".`,
        };
      }
      if (typeof f.severity !== 'string' || !VALID_VALIDATED_SEVERITIES.has(f.severity)) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].severity must be "medium" or "low" (got "${String(f.severity)}").`,
        };
      }
      if (
        !isNonEmptyString(f.ruleId) ||
        !isNonEmptyString(f.title) ||
        !isNonEmptyString(f.evidence) ||
        !isNonEmptyString(f.suggestion)
      ) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}] requires non-empty ruleId, title, evidence, and suggestion.`,
        };
      }
      if (typeof f.category !== 'string' || !VALID_FINDING_CATEGORIES.has(f.category)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].category "${String(f.category)}" is invalid.`,
        };
      }
      if (
        !Array.isArray(f.designators) ||
        f.designators.length === 0 ||
        !f.designators.every((d) => isNonEmptyString(d))
      ) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].designators must be a non-empty array of non-empty strings.`,
        };
      }
      if (!Array.isArray(f.nets) || !f.nets.every((n) => typeof n === 'string')) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].nets must be an array of strings.`,
        };
      }
      if (!Array.isArray(f.anchors) || f.anchors.length === 0) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'validatedFindings',
          message: `validatedFindings[${i}].anchors must be a non-empty valid array.`,
        };
      }
      for (let j = 0; j < f.anchors.length; j++) {
        const anchor = f.anchors[j] as unknown;
        if (!isPlainRecord(anchor) || !isNonEmptyString(anchor.componentId) || !isNonEmptyString(anchor.designator)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'validatedFindings',
            message: `validatedFindings[${i}].anchors[${j}] requires non-empty componentId and designator.`,
          };
        }
        if (anchor.pinId !== undefined && !isNonEmptyString(anchor.pinId)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'validatedFindings',
            message: `validatedFindings[${i}].anchors[${j}].pinId must be a non-empty string when provided.`,
          };
        }
        if (anchor.netId !== undefined && !isNonEmptyString(anchor.netId)) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_DATA',
            slot: 'validatedFindings',
            message: `validatedFindings[${i}].anchors[${j}].netId must be a non-empty string when provided.`,
          };
        }
        if (anchor.document !== undefined) {
          const docCheck = validateDocumentRefObject(anchor.document, `validatedFindings[${i}].anchors[${j}].document`);
          if (!docCheck.ok) {
            return { ok: false, code: docCheck.code, slot: 'validatedFindings', message: docCheck.message };
          }
        }
      }
    }

    // 11. Final atomic 2-slot batch budget verification & simultaneous commit
    const budgetCheck = this.#checkAtomicBatchBudget(
      [
        { slot: 'validatedFindings', bytes: findingsSanitized.utf8Bytes },
        { slot: 'validatedFindingsMeta', bytes: metaSanitized.utf8Bytes },
      ],
      false,
    );
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'validate_findings',
        slot: 'validatedFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'validatedFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing validatedFindings (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      };
    }

    this.#validatedFindings = findingsSanitized.value;
    this.#validatedFindingsMeta = metaSanitized.value;
    this.#setSlotBytes('validatedFindings', findingsSanitized.utf8Bytes);
    this.#setSlotBytes('validatedFindingsMeta', metaSanitized.utf8Bytes);

    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Atomically validates, verifies real persisted `ScanRecord` in `WorkflowStore`, measures
   * cumulative UTF-8 bytes before full allocation, freezes, and commits `step_scan` outputs.
   */
  commitScanResult(params: CommitScanResultParams): ContextWriteResult {
    // 1. Project identity verification
    const projCheck = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'scanMeta', message: projCheck.message };
    }

    // 2. Mandatory real persisted ScanRecord verification against WorkflowStore (never trust raw scanId or forged object)
    const scanRecCheck = this.#verifyPersistedScanRecord({
      scanId: params.scanId,
      store: params.store,
      allowedRoots: params.allowedRoots,
      callerSuppliedRecord: params.verifiedScanRecord,
    });
    if (!scanRecCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'scanMeta', message: scanRecCheck.message };
    }
    const authoritativeScan = scanRecCheck.scanRecord;

    // 2b. Authoritative sourceHash enforcement: WorkflowStore is the SOLE authority.
    //     Caller-supplied sourceHash can NEVER overwrite or backfill a missing authoritative sourceHash;
    //     any mismatch fails closed BEFORE any context state is touched.
    const authoritativeSourceHash =
      typeof authoritativeScan.sourceHash === 'string' && authoritativeScan.sourceHash.trim()
        ? authoritativeScan.sourceHash.trim()
        : undefined;
    if (params.sourceHash !== undefined) {
      if (typeof params.sourceHash !== 'string' || !params.sourceHash.trim()) {
        return {
          ok: false,
          code: 'CROSS_PROJECT_DENIED',
          slot: 'scanMeta',
          message: 'Caller-supplied sourceHash must be a non-empty string matching authoritative ScanRecord.sourceHash.',
        };
      }
      const callerSourceHash = params.sourceHash.trim();
      if (!authoritativeSourceHash) {
        return {
          ok: false,
          code: 'CROSS_PROJECT_DENIED',
          slot: 'scanMeta',
          message:
            'Authoritative WorkflowStore ScanRecord has no sourceHash; caller-supplied sourceHash cannot backfill it (fail-closed).',
        };
      }
      if (callerSourceHash !== authoritativeSourceHash) {
        return {
          ok: false,
          code: 'CROSS_PROJECT_DENIED',
          slot: 'scanMeta',
          message: `Caller-supplied sourceHash does not match authoritative WorkflowStore ScanRecord.sourceHash for "${authoritativeScan.scanId}".`,
        };
      }
    }

    // 3. Data type, structure, and pre-allocation cumulative UTF-8 budget validation
    if (!Array.isArray(params.deterministicFindings)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'deterministicFindings',
        message: 'deterministicFindings must be an array of plain finding objects.',
      };
    }

    const allowedBatchBytes = this.#maxTotalBytesForBatch(['scanMeta', 'deterministicFindings'], false);
    if (allowedBatchBytes < 2) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'scan',
        slot: 'deterministicFindings',
        requestedBytes: 2,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'deterministicFindings',
        requestedBytes: 2,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exhausted before committing scan result (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const effectiveSourceHash = authoritativeSourceHash;
    const scanMetaObj: Record<string, unknown> = {
      scanId: authoritativeScan.scanId,
      ...(effectiveSourceHash ? { sourceHash: effectiveSourceHash } : {}),
    };

    const metaSanitized = this.#sanitize<Record<string, unknown>>(scanMetaObj, true, allowedBatchBytes);
    if (!metaSanitized.ok) {
      let diag: EmergencyDiagnosticWriteResult | undefined;
      if (metaSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'scan',
          slot: 'scanMeta',
          requestedBytes: metaSanitized.requestedBytes ?? allowedBatchBytes + 1,
          remainingBudgetBytes: allowedBatchBytes,
        });
      }
      return {
        ok: false,
        code: metaSanitized.code,
        slot: 'scanMeta',
        ...(metaSanitized.requestedBytes !== undefined ? { requestedBytes: metaSanitized.requestedBytes } : {}),
        remainingBudgetBytes: allowedBatchBytes,
        ...(diag ? { emergencyDiagnosticRecorded: diag.recorded, ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}) } : {}),
        message: metaSanitized.message,
      };
    }

    const remainingForFindings = allowedBatchBytes - metaSanitized.utf8Bytes;
    if (remainingForFindings < 2) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'scan',
        slot: 'deterministicFindings',
        requestedBytes: metaSanitized.utf8Bytes + 2,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'deterministicFindings',
        requestedBytes: metaSanitized.utf8Bytes + 2,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing scan findings (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const findingsSanitized = this.#sanitize<ReadonlyArray<Record<string, unknown>>>(
      params.deterministicFindings,
      true,
      remainingForFindings,
    );
    if (!findingsSanitized.ok) {
      if (findingsSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const reqBytes = metaSanitized.utf8Bytes + (findingsSanitized.requestedBytes ?? remainingForFindings + 1);
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'scan',
          slot: 'deterministicFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'deterministicFindings',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: findingsSanitized.message,
        };
      }
      return {
        ok: false,
        code: findingsSanitized.code,
        slot: 'deterministicFindings',
        message: findingsSanitized.message,
      };
    }

    for (const item of findingsSanitized.value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'deterministicFindings',
          message: 'Every deterministicFinding must be a plain JSON object.',
        };
      }
      if (
        (item as Record<string, unknown>).source === 'llm' ||
        (item as Record<string, unknown>).evidenceStatus === 'CANDIDATE_UNVERIFIED'
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTEXT_WRITE',
          slot: 'deterministicFindings',
          message: 'Candidate/LLM findings must never be written into deterministicFindings.',
        };
      }
    }

    // 4. Final atomic budget verification & commit
    const budgetCheck = this.#checkAtomicBatchBudget(
      [
        { slot: 'scanMeta', bytes: metaSanitized.utf8Bytes },
        { slot: 'deterministicFindings', bytes: findingsSanitized.utf8Bytes },
      ],
      false,
    );
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'scan',
        slot: 'deterministicFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'deterministicFindings',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing scan result (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      };
    }

    this.#scanId = authoritativeScan.scanId;
    this.#scanVerified = true;
    this.#sourceHash = effectiveSourceHash || undefined;
    this.#deterministicFindings = findingsSanitized.value;
    this.#setSlotBytes('scanMeta', metaSanitized.utf8Bytes);
    this.#setSlotBytes('deterministicFindings', findingsSanitized.utf8Bytes);

    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Atomically validates, projects bounded fields, checks cumulative UTF-8 budget before full cloning,
   * freezes, and commits `inspect_project` outputs.
   */
  commitInspectResult(params: CommitInspectResultParams): ContextWriteResult {
    const projCheck = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'inspectSummary', message: projCheck.message };
    }

    if (!params.rawOutput || typeof params.rawOutput !== 'object' || Array.isArray(params.rawOutput)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'inspectSummary',
        message: 'inspect_project output must be a plain JSON object.',
      };
    }

    const allowedBatchBytes = this.#maxTotalBytesForBatch(['inspectSummary', 'inspectCoverage'], false);
    if (allowedBatchBytes < 4) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'inspect_project',
        slot: 'inspectSummary',
        requestedBytes: 4,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'inspectSummary',
        requestedBytes: 4,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exhausted before committing inspect_project (${allowedBatchBytes} bytes remaining).`,
      };
    }

    // Project strictly whitelisted bounded summary keys using own-property descriptors (no getters)
    const projectedSummary: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(params.rawOutput)) {
      if (!BOUNDED_INSPECT_SUMMARY_KEYS.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(params.rawOutput, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_DATA',
          slot: 'inspectSummary',
          message: `Accessor property "${key}" forbidden in inspect_project output.`,
        };
      }
      if (desc.value !== undefined) {
        projectedSummary[key] = desc.value;
      }
    }

    const covSanitized = this.#sanitize<Readonly<InspectCoverageMetadata>>(
      params.inspectCoverage,
      true,
      allowedBatchBytes,
    );
    if (!covSanitized.ok) {
      let diag: EmergencyDiagnosticWriteResult | undefined;
      if (covSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'inspect_project',
          slot: 'inspectCoverage',
          requestedBytes: covSanitized.requestedBytes ?? allowedBatchBytes + 1,
          remainingBudgetBytes: allowedBatchBytes,
        });
      }
      return {
        ok: false,
        code: covSanitized.code,
        slot: 'inspectCoverage',
        ...(covSanitized.requestedBytes !== undefined ? { requestedBytes: covSanitized.requestedBytes } : {}),
        remainingBudgetBytes: allowedBatchBytes,
        ...(diag ? { emergencyDiagnosticRecorded: diag.recorded, ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}) } : {}),
        message: covSanitized.message,
      };
    }

    const remainingForSummary = allowedBatchBytes - covSanitized.utf8Bytes;
    if (remainingForSummary < 2) {
      const reqBytes = covSanitized.utf8Bytes + 2;
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'inspect_project',
        slot: 'inspectSummary',
        requestedBytes: reqBytes,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'inspectSummary',
        requestedBytes: reqBytes,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing inspect_project summary (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const summarySanitized = this.#sanitize<Readonly<Record<string, unknown>>>(
      projectedSummary,
      true,
      remainingForSummary,
    );
    if (!summarySanitized.ok) {
      if (summarySanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const reqBytes = covSanitized.utf8Bytes + (summarySanitized.requestedBytes ?? remainingForSummary + 1);
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'inspect_project',
          slot: 'inspectSummary',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'inspectSummary',
          requestedBytes: reqBytes,
          remainingBudgetBytes: allowedBatchBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: summarySanitized.message,
        };
      }
      return { ok: false, code: summarySanitized.code, slot: 'inspectSummary', message: summarySanitized.message };
    }

    const budgetCheck = this.#checkAtomicBatchBudget(
      [
        { slot: 'inspectSummary', bytes: summarySanitized.utf8Bytes },
        { slot: 'inspectCoverage', bytes: covSanitized.utf8Bytes },
      ],
      false,
    );
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'inspect_project',
        slot: 'inspectSummary',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'inspectSummary',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing inspect_project result (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      };
    }

    this.#inspectSummary = summarySanitized.value;
    this.#inspectCoverage = covSanitized.value;
    this.#setSlotBytes('inspectSummary', summarySanitized.utf8Bytes);
    this.#setSlotBytes('inspectCoverage', covSanitized.utf8Bytes);

    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Atomically validates, checks cumulative UTF-8 budget before full cloning, freezes, and commits
   * `query_datasheet` outputs. Datasheet content is strictly stored as untrusted plain JSON data.
   */
  commitDatasheetResult(params: CommitDatasheetResultParams): ContextWriteResult {
    const projCheck = this.#verifyProjectIdentity(params.projectId, params.projectPath, params.allowedRoots);
    if (!projCheck.ok) {
      return { ok: false, code: 'CROSS_PROJECT_DENIED', slot: 'datasheetFacts', message: projCheck.message };
    }

    if (!Array.isArray(params.facts) || !Array.isArray(params.warnings)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_DATA',
        slot: 'datasheetFacts',
        message: 'query_datasheet facts and warnings must be arrays.',
      };
    }

    const allowedBatchBytes = this.#maxTotalBytesForBatch(
      ['datasheetFacts', 'datasheetWarnings', 'datasheetCoverage'],
      false,
    );
    if (allowedBatchBytes < 6) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'query_datasheet',
        slot: 'datasheetFacts',
        requestedBytes: 6,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'datasheetFacts',
        requestedBytes: 6,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exhausted before committing query_datasheet (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const covSanitized = this.#sanitize<Readonly<DatasheetCoverageMetadata>>(params.coverage, true, allowedBatchBytes);
    if (!covSanitized.ok) {
      let diag: EmergencyDiagnosticWriteResult | undefined;
      if (covSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'query_datasheet',
          slot: 'datasheetCoverage',
          requestedBytes: covSanitized.requestedBytes ?? allowedBatchBytes + 1,
          remainingBudgetBytes: allowedBatchBytes,
        });
      }
      return {
        ok: false,
        code: covSanitized.code,
        slot: 'datasheetCoverage',
        ...(covSanitized.requestedBytes !== undefined ? { requestedBytes: covSanitized.requestedBytes } : {}),
        remainingBudgetBytes: allowedBatchBytes,
        ...(diag ? { emergencyDiagnosticRecorded: diag.recorded, ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}) } : {}),
        message: covSanitized.message,
      };
    }

    const remAfterCov = allowedBatchBytes - covSanitized.utf8Bytes;
    if (remAfterCov < 4) {
      const req = covSanitized.utf8Bytes + 4;
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'query_datasheet',
        slot: 'datasheetFacts',
        requestedBytes: req,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'datasheetFacts',
        requestedBytes: req,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing query_datasheet (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const warningsSanitized = this.#sanitize<ReadonlyArray<string>>(params.warnings, true, remAfterCov);
    if (!warningsSanitized.ok) {
      if (warningsSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const req = covSanitized.utf8Bytes + (warningsSanitized.requestedBytes ?? remAfterCov + 1);
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'query_datasheet',
          slot: 'datasheetWarnings',
          requestedBytes: req,
          remainingBudgetBytes: allowedBatchBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'datasheetWarnings',
          requestedBytes: req,
          remainingBudgetBytes: allowedBatchBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: warningsSanitized.message,
        };
      }
      return { ok: false, code: warningsSanitized.code, slot: 'datasheetWarnings', message: warningsSanitized.message };
    }

    const remForFacts = remAfterCov - warningsSanitized.utf8Bytes;
    if (remForFacts < 2) {
      const req = covSanitized.utf8Bytes + warningsSanitized.utf8Bytes + 2;
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'query_datasheet',
        slot: 'datasheetFacts',
        requestedBytes: req,
        remainingBudgetBytes: allowedBatchBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'datasheetFacts',
        requestedBytes: req,
        remainingBudgetBytes: allowedBatchBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing query_datasheet facts (${allowedBatchBytes} bytes remaining).`,
      };
    }

    const factsSanitized = this.#sanitize<ReadonlyArray<Record<string, unknown>>>(params.facts, true, remForFacts);
    if (!factsSanitized.ok) {
      if (factsSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const req =
          covSanitized.utf8Bytes + warningsSanitized.utf8Bytes + (factsSanitized.requestedBytes ?? remForFacts + 1);
        const diag = this.#recordBudgetExceededGap({
          stepId: params.stepId,
          toolName: 'query_datasheet',
          slot: 'datasheetFacts',
          requestedBytes: req,
          remainingBudgetBytes: allowedBatchBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          slot: 'datasheetFacts',
          requestedBytes: req,
          remainingBudgetBytes: allowedBatchBytes,
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: factsSanitized.message,
        };
      }
      return { ok: false, code: factsSanitized.code, slot: 'datasheetFacts', message: factsSanitized.message };
    }

    const budgetCheck = this.#checkAtomicBatchBudget(
      [
        { slot: 'datasheetFacts', bytes: factsSanitized.utf8Bytes },
        { slot: 'datasheetWarnings', bytes: warningsSanitized.utf8Bytes },
        { slot: 'datasheetCoverage', bytes: covSanitized.utf8Bytes },
      ],
      false,
    );
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: params.stepId,
        toolName: 'query_datasheet',
        slot: 'datasheetFacts',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        slot: 'datasheetFacts',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Context budget exceeded committing query_datasheet result (${budgetCheck.requestedBytes} bytes requested, ${budgetCheck.remainingBudgetBytes} bytes remaining).`,
      };
    }

    this.#datasheetFacts = factsSanitized.value;
    this.#datasheetWarnings = warningsSanitized.value;
    this.#datasheetCoverage = covSanitized.value;
    this.#setSlotBytes('datasheetFacts', factsSanitized.utf8Bytes);
    this.#setSlotBytes('datasheetWarnings', warningsSanitized.utf8Bytes);
    this.#setSlotBytes('datasheetCoverage', covSanitized.utf8Bytes);

    return {
      ok: true,
      estimatedBytes: this.#estimatedBytes,
      remainingBudgetBytes: this.remainingBudgetBytes,
    };
  }

  /**
   * Safely and recursively resolves `step.argsTemplate` against trusted internal context.
   *
   * Enforces:
   * - Pre-allocation cumulative UTF-8 byte cap (`maxTotalBytes`).
   * - Plain JSON only (rejects functions, symbols, BigInt, undefined, NaN/Infinity, Date/Map/Set,
   *   non-plain objects, cycles, dangerous keys, accessor properties, depth > 32, nodes > 10,000).
   * - Exact whole-string `$context.*` references only (no interpolation, no dynamic JS expressions).
   * - Strict first-edition whitelist (`$context.scanId` only; `authorizedProjectPath` is never exposed).
   * - Full DAG ancestor visibility via reused `isStepAncestor('step_scan', step.stepId, stepsById)`,
   *   strict `step_scan.status === 'OK'`, `scanVerified === true`, and real WorkflowStore ScanRecord check.
   * - Strict resolvedArgs budget accounting: if resolvedArgs exceeds remaining budget or fails
   *   measurement, fails closed with `CONTEXT_BUDGET_EXCEEDED` / `CONTEXT_SERIALIZATION_ERROR`
   *   WITHOUT returning `ok: true` and WITHOUT modifying the existing `resolvedArgs` ledger.
   */
  resolveStepArgs(params: ResolveStepArgsParams): ResolveStepArgsResult {
    const { step, stepsById, store, allowedRoots } = params;
    const stepIdCheck = inspectStepOwnDataProperty(step, 'stepId', true);
    if (!stepIdCheck.ok || typeof stepIdCheck.value !== 'string' || !stepIdCheck.value.trim()) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        message: stepIdCheck.ok ? 'Step "stepId" must be a non-empty string.' : stepIdCheck.message,
      };
    }
    const tplCheck = inspectStepOwnDataProperty(step, 'argsTemplate', false);
    if (!tplCheck.ok) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        message: `Step "${stepIdCheck.value}" rejected: ${tplCheck.message}`,
      };
    }
    const rawTemplate: unknown = !tplCheck.present || tplCheck.value === undefined ? {} : tplCheck.value;

    if (rawTemplate === null || typeof rawTemplate !== 'object' || Array.isArray(rawTemplate)) {
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        message: `Step "${step.stepId}" argsTemplate must be a plain JSON object.`,
      };
    }

    // 1. Validate & clone template under strict cumulative UTF-8 budget cap
    const maxTemplateBytes = this.#maxTotalBytesForBatch(['resolvedArgs'], false);
    if (maxTemplateBytes < 2) {
      const diag = this.#recordBudgetExceededGap({
        stepId: step.stepId,
        toolName: 'context_engine',
        slot: 'resolvedArgs',
        requestedBytes: 2,
        remainingBudgetBytes: maxTemplateBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Step "${step.stepId}" resolvedArgs cannot fit in remaining context budget (${maxTemplateBytes} bytes).`,
      };
    }

    const sanitizedTemplate = this.#sanitize<Record<string, unknown>>(rawTemplate, false, maxTemplateBytes);
    if (!sanitizedTemplate.ok) {
      if (sanitizedTemplate.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const diag = this.#recordBudgetExceededGap({
          stepId: step.stepId,
          toolName: 'context_engine',
          slot: 'resolvedArgs',
          requestedBytes: sanitizedTemplate.requestedBytes ?? maxTemplateBytes + 1,
          remainingBudgetBytes: maxTemplateBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: `Step "${step.stepId}" argsTemplate exceeded context byte budget: ${sanitizedTemplate.message}`,
        };
      }
      if (sanitizedTemplate.code === 'CONTEXT_SERIALIZATION_ERROR') {
        return {
          ok: false,
          code: 'CONTEXT_SERIALIZATION_ERROR',
          message: `Step "${step.stepId}" argsTemplate measurement failed: ${sanitizedTemplate.message}`,
        };
      }
      return {
        ok: false,
        code: 'INVALID_CONTEXT_REF',
        message: `Step "${step.stepId}" argsTemplate validation failed: ${sanitizedTemplate.message}`,
      };
    }

    const resolveScanIdRef = ():
      | { readonly ok: true; readonly value: string }
      | { readonly ok: false; readonly code: 'INVALID_CONTEXT_REF'; readonly message: string } => {
      if (!stepsById.has('step_scan')) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" references $context.scanId, but "step_scan" is not part of the current plan.`,
        };
      }
      if (!isStepAncestor('step_scan', step.stepId, stepsById)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" cannot reference $context.scanId because "step_scan" is not a DAG ancestor.`,
        };
      }
      const scanStepRec = this.#stepResults.get('step_scan');
      if (!scanStepRec || scanStepRec.status !== 'OK') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" cannot reference $context.scanId while "step_scan" status is "${scanStepRec?.status ?? 'MISSING'}" (must be "OK").`,
        };
      }
      if (!this.#scanVerified || typeof this.#scanId !== 'string' || !this.#scanId.trim()) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" requires verified $context.scanId, which is not available.`,
        };
      }
      // Mandatory real WorkflowStore ScanRecord + project ownership verification
      const recCheck = this.#verifyPersistedScanRecord({
        scanId: this.#scanId,
        store,
        allowedRoots,
      });
      if (!recCheck.ok) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${step.stepId}" $context.scanId failed ScanRecord verification: ${recCheck.message}`,
        };
      }
      return { ok: true, value: recCheck.scanRecord.scanId };
    };

    const stepId = stepIdCheck.value;
    const resolveCandidateFindingsRef = ():
      | { readonly ok: true; readonly value: Record<string, unknown>[] }
      | { readonly ok: false; readonly code: 'INVALID_CONTEXT_REF' | 'CONTEXT_SERIALIZATION_ERROR'; readonly message: string } => {
      // 1. stepId === 'step_validate_findings'
      if (stepId !== 'step_validate_findings') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" is forbidden from referencing $context.candidateFindings (only "step_validate_findings" allowed).`,
        };
      }
      // 2. toolName === 'validate_findings'
      const toolNameCheck = inspectStepOwnDataProperty(step, 'toolName', true);
      if (!toolNameCheck.ok || toolNameCheck.value !== 'validate_findings') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings because toolName must be "validate_findings".`,
        };
      }
      // 3. locked === true
      const lockedCheck = inspectStepOwnDataProperty(step, 'locked', true);
      if (!lockedCheck.ok || lockedCheck.value !== true) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings because locked must be true.`,
        };
      }
      // 4. origin === 'deterministic_baseline'
      const originCheck = inspectStepOwnDataProperty(step, 'origin', true);
      if (!originCheck.ok || originCheck.value !== 'deterministic_baseline') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings because origin must be "deterministic_baseline".`,
        };
      }
      // 5. step_semantic_review must be a DAG ancestor of step_validate_findings
      if (!stepsById.has('step_semantic_review') || !isStepAncestor('step_semantic_review', stepId, stepsById)) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings because "step_semantic_review" is not a DAG ancestor.`,
        };
      }
      // 6. step_semantic_review.status === 'OK'
      const semanticRec = this.#stepResults.get('step_semantic_review');
      if (!semanticRec || semanticRec.status !== 'OK') {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings while "step_semantic_review" status is "${semanticRec?.status ?? 'MISSING'}" (must be "OK").`,
        };
      }
      // 7. #scanVerified === true
      if (!this.#scanVerified || typeof this.#scanId !== 'string' || !this.#scanId.trim()) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings without verified scanId.`,
        };
      }
      // 8. Persisted scanId verification succeeds
      const recCheck = this.#verifyPersistedScanRecord({
        scanId: this.#scanId,
        store,
        allowedRoots,
      });
      if (!recCheck.ok) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" $context.candidateFindings failed ScanRecord verification: ${recCheck.message}`,
        };
      }
      // 9. candidateFindings must be committed and non-empty
      if (!this.#candidateFindingsCommitted || this.#candidateFindings.length === 0) {
        return {
          ok: false,
          code: 'INVALID_CONTEXT_REF',
          message: `Step "${stepId}" cannot reference $context.candidateFindings because no committed candidateFindings are present.`,
        };
      }

      // Schema adaptation: deep-clone each candidate.raw (never pass UnverifiedCandidateFinding wrappers)
      const adaptedRawList: Record<string, unknown>[] = [];
      for (const candidate of this.#candidateFindings) {
        const clonedRaw = this.#sanitize<Record<string, unknown>>(candidate.raw, false, this.#maxContextBytes);
        if (!clonedRaw.ok) {
          return {
            ok: false,
            code: 'CONTEXT_SERIALIZATION_ERROR',
            message: `Step "${stepId}" failed to clone $context.candidateFindings raw payload: ${clonedRaw.message}`,
          };
        }
        adaptedRawList.push(clonedRaw.value);
      }
      return { ok: true, value: adaptedRawList };
    };

    let candidateFindingsRefCount = 0;

    const resolveNode = (
      node: unknown,
      isTopLevelScanProjectPath: boolean,
      isTopLevelValidateFindingsSlot: boolean,
    ):
      | { ok: true; value: unknown }
      | { ok: false; code: 'INVALID_CONTEXT_REF' | 'CONTEXT_SERIALIZATION_ERROR'; message: string } => {
      if (typeof node === 'string') {
        if (isTopLevelScanProjectPath) {
          if (node.includes('$context.')) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${step.stepId}" cannot reference "${node}" in projectPath.`,
            };
          }
          return { ok: true, value: this.#authorizedProjectPath };
        }
        if (node === '$context.scanId') {
          const resolvedScan = resolveScanIdRef();
          if (!resolvedScan.ok) return resolvedScan;
          return { ok: true, value: resolvedScan.value };
        }
        if (node === '$context.candidateFindings') {
          if (!isTopLevelValidateFindingsSlot) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" may only reference $context.candidateFindings strictly as top-level argsTemplate.findings.`,
            };
          }
          candidateFindingsRefCount++;
          if (candidateFindingsRefCount > 1) {
            return {
              ok: false,
              code: 'INVALID_CONTEXT_REF',
              message: `Step "${stepId}" cannot reference $context.candidateFindings more than once.`,
            };
          }
          const resolvedCandidates = resolveCandidateFindingsRef();
          if (!resolvedCandidates.ok) return resolvedCandidates;
          return { ok: true, value: resolvedCandidates.value };
        }
        if (node.includes('$context.')) {
          return {
            ok: false,
            code: 'INVALID_CONTEXT_REF',
            message: `Step "${step.stepId}" contains unsupported, dangerous, or interpolated context reference "${node}".`,
          };
        }
        return { ok: true, value: node };
      }

      if (Array.isArray(node)) {
        const outArr: unknown[] = [];
        for (const item of node) {
          const itemRes = resolveNode(item, false, false);
          if (!itemRes.ok) return itemRes;
          outArr.push(itemRes.value);
        }
        return { ok: true, value: outArr };
      }

      if (node && typeof node === 'object') {
        const outObj: Record<string, unknown> = {};
        for (const key of Object.getOwnPropertyNames(node)) {
          const val = (node as Record<string, unknown>)[key];
          const childRes = resolveNode(val, false, false);
          if (!childRes.ok) return childRes;
          outObj[key] = childRes.value;
        }
        return { ok: true, value: outObj };
      }

      return { ok: true, value: node };
    };

    const resolvedTop: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(sanitizedTemplate.value)) {
      const rawVal = sanitizedTemplate.value[key];
      const isScanProjectPath = step.toolName === 'scan' && key === 'projectPath';
      const isTopLevelValidateFindingsSlot = key === 'findings';
      const res = resolveNode(rawVal, isScanProjectPath, isTopLevelValidateFindingsSlot);
      if (!res.ok) return res;
      resolvedTop[key] = res.value;
    }

    if (step.toolName === 'scan') {
      resolvedTop.projectPath = this.#authorizedProjectPath;
    }

    // 2. Enforce strict cumulative resolvedArgs budget accounting (never return ok:true on overflow or measurement failure)
    const compactArgs: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(resolvedTop)) {
      compactArgs[key] =
        step.toolName === 'scan' && key === 'projectPath' ? basename(this.#authorizedProjectPath) : resolvedTop[key];
    }

    const allowedResolvedSlotBytes = this.#maxTotalBytesForBatch(['resolvedArgs'], false);
    const compactSanitized = this.#sanitize<Readonly<Record<string, unknown>>>(
      compactArgs,
      true,
      allowedResolvedSlotBytes,
    );
    if (!compactSanitized.ok) {
      if (compactSanitized.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const diag = this.#recordBudgetExceededGap({
          stepId: step.stepId,
          toolName: 'context_engine',
          slot: 'resolvedArgs',
          requestedBytes: compactSanitized.requestedBytes ?? allowedResolvedSlotBytes + 1,
          remainingBudgetBytes: allowedResolvedSlotBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: `Step "${step.stepId}" resolvedArgs exceeded context byte budget (${allowedResolvedSlotBytes} bytes remaining).`,
        };
      }
      return {
        ok: false,
        code: compactSanitized.code === 'CONTEXT_SERIALIZATION_ERROR' ? 'CONTEXT_SERIALIZATION_ERROR' : 'INVALID_CONTEXT_REF',
        message: `Step "${step.stepId}" resolvedArgs measurement failed: ${compactSanitized.message}`,
      };
    }

    // Build candidate map without mutating `#resolvedArgsByStep` until budget check succeeds
    const candidateResolvedObj: Record<string, unknown> = {};
    for (const [sid, val] of this.#resolvedArgsByStep.entries()) {
      if (sid !== step.stepId) {
        candidateResolvedObj[sid] = val;
      }
    }
    candidateResolvedObj[step.stepId] = compactSanitized.value;

    const totalRes = this.#sanitize(candidateResolvedObj, false, allowedResolvedSlotBytes);
    if (!totalRes.ok) {
      if (totalRes.code === 'CONTEXT_BUDGET_EXCEEDED') {
        const diag = this.#recordBudgetExceededGap({
          stepId: step.stepId,
          toolName: 'context_engine',
          slot: 'resolvedArgs',
          requestedBytes: totalRes.requestedBytes ?? allowedResolvedSlotBytes + 1,
          remainingBudgetBytes: allowedResolvedSlotBytes,
        });
        return {
          ok: false,
          code: 'CONTEXT_BUDGET_EXCEEDED',
          emergencyDiagnosticRecorded: diag.recorded,
          ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
          message: `Cumulative resolvedArgs across steps exceeded context byte budget (${allowedResolvedSlotBytes} bytes remaining).`,
        };
      }
      return {
        ok: false,
        code: 'CONTEXT_SERIALIZATION_ERROR',
        message: `Cumulative resolvedArgs measurement failed (fail-closed): ${totalRes.message}`,
      };
    }

    const budgetCheck = this.#checkAtomicBatchBudget([{ slot: 'resolvedArgs', bytes: totalRes.utf8Bytes }], false);
    if (!budgetCheck.ok) {
      const diag = this.#recordBudgetExceededGap({
        stepId: step.stepId,
        toolName: 'context_engine',
        slot: 'resolvedArgs',
        requestedBytes: budgetCheck.requestedBytes,
        remainingBudgetBytes: budgetCheck.remainingBudgetBytes,
      });
      return {
        ok: false,
        code: 'CONTEXT_BUDGET_EXCEEDED',
        emergencyDiagnosticRecorded: diag.recorded,
        ...(diag.message ? { emergencyDiagnosticError: diag.message } : {}),
        message: `Cumulative resolvedArgs (${budgetCheck.requestedBytes} bytes) exceeded remaining context budget (${budgetCheck.remainingBudgetBytes} bytes).`,
      };
    }

    // Atomic commit to resolvedArgs ledger
    this.#resolvedArgsByStep.set(step.stepId, compactSanitized.value);
    this.#setSlotBytes('resolvedArgs', totalRes.utf8Bytes);

    return { ok: true, args: resolvedTop };
  }

  /**
   * Produces an isolated, runtime-immutable deep-cloned snapshot of `PlanExecutionContext`.
   * Fail-closed: NEVER returns raw internal references if cloning/sanitization fails.
   */
  tryGetSnapshot(): ContextSnapshotResult {
    const cloneStrict = <T>(val: T, slotLabel: string): { ok: true; value: T } | { ok: false; message: string } => {
      if (val === undefined) return { ok: true, value: val };
      const r = this.#sanitize<T>(val, true, this.#maxContextBytes);
      if (!r.ok) {
        return {
          ok: false,
          message: `Failed to safely clone snapshot slot "${slotLabel}" (${r.code}: ${r.message}).`,
        };
      }
      return { ok: true, value: r.value };
    };

    const stepEntries: Array<readonly [string, Readonly<StepExecutionRecord>]> = [];
    for (const [id, rec] of this.#stepResults.entries()) {
      const clonedRec = cloneStrict(buildCompactStepRecord(rec as StepExecutionRecord), `stepResults.${id}`);
      if (!clonedRec.ok) {
        return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: clonedRec.message };
      }
      stepEntries.push([id, clonedRec.value as unknown as Readonly<StepExecutionRecord>]);
    }
    const immutableStepMap = createImmutableReadonlyMap(stepEntries);

    const detFindings = cloneStrict(this.#deterministicFindings, 'deterministicFindings');
    if (!detFindings.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: detFindings.message };

    const candFindings = cloneStrict(this.#candidateFindings, 'candidateFindings');
    if (!candFindings.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: candFindings.message };

    const valFindings = cloneStrict(this.#validatedFindings, 'validatedFindings');
    if (!valFindings.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: valFindings.message };

    const valFindingsMeta = cloneStrict(this.#validatedFindingsMeta, 'validatedFindingsMeta');
    if (!valFindingsMeta.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: valFindingsMeta.message };

    const inspectSum = cloneStrict(this.#inspectSummary, 'inspectSummary');
    if (!inspectSum.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: inspectSum.message };

    const inspectCov = cloneStrict(this.#inspectCoverage, 'inspectCoverage');
    if (!inspectCov.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: inspectCov.message };

    const dsFacts = cloneStrict(this.#datasheetFacts, 'datasheetFacts');
    if (!dsFacts.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: dsFacts.message };

    const dsWarnings = cloneStrict(this.#datasheetWarnings, 'datasheetWarnings');
    if (!dsWarnings.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: dsWarnings.message };

    const dsCov = cloneStrict(this.#datasheetCoverage, 'datasheetCoverage');
    if (!dsCov.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: dsCov.message };

    const gaps = cloneStrict([...this.#coverageGaps], 'coverageGaps');
    if (!gaps.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: gaps.message };

    const overflowDiags = cloneStrict([...this.#budgetOverflowDiagnostics], 'budgetOverflowDiagnostics');
    if (!overflowDiags.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: overflowDiags.message };

    const reasons = cloneStrict([...this.#degradedReasons], 'degradedReasons');
    if (!reasons.ok) return { ok: false, code: 'CONTEXT_SNAPSHOT_FAILED', message: reasons.message };

    const snapshot: PlanExecutionContext = {
      taskId: this.#taskId,
      planId: this.#planId,
      planDigest: this.#planDigest,
      authorizedProjectId: this.#authorizedProjectId,
      authorizedProjectPath: this.#authorizedProjectPath,
      providerAvailable: this.#providerAvailable,
      trustedExplicitFixPlanRequested: this.#trustedExplicitFixPlanRequested,
      startedAt: this.#startedAt,
      deadline: this.#deadline,
      maxContextBytes: this.#maxContextBytes,
      estimatedBytes: this.#estimatedBytes,
      ...(this.#currentStepId !== undefined ? { currentStepId: this.#currentStepId } : {}),
      ...(this.#scanId !== undefined ? { scanId: this.#scanId } : {}),
      scanVerified: this.#scanVerified,
      ...(this.#sourceHash !== undefined ? { sourceHash: this.#sourceHash } : {}),
      deterministicFindings: detFindings.value,
      candidateFindings: candFindings.value,
      ...(valFindings.value !== undefined ? { validatedFindings: valFindings.value } : {}),
      ...(valFindingsMeta.value !== undefined ? { validatedFindingsMeta: valFindingsMeta.value } : {}),
      ...(inspectSum.value !== undefined ? { inspectSummary: inspectSum.value } : {}),
      ...(inspectCov.value !== undefined ? { inspectCoverage: inspectCov.value } : {}),
      ...(dsFacts.value !== undefined ? { datasheetFacts: dsFacts.value } : {}),
      ...(dsWarnings.value !== undefined ? { datasheetWarnings: dsWarnings.value } : {}),
      ...(dsCov.value !== undefined ? { datasheetCoverage: dsCov.value } : {}),
      coverageGaps: gaps.value as readonly CoverageGap[],
      budgetOverflowDiagnostics: overflowDiags.value as readonly BudgetOverflowDiagnostic[],
      stepResults: immutableStepMap,
      degradedReasons: reasons.value as readonly string[],
    };

    return { ok: true, snapshot: Object.freeze(snapshot) };
  }

  /**
   * Returns a runtime-immutable deep-cloned snapshot, throwing fail-closed (`CONTEXT_SNAPSHOT_FAILED`)
   * if sanitization or cloning fails (never returns raw internal references).
   */
  getSnapshot(): Readonly<PlanExecutionContext> {
    const res = this.tryGetSnapshot();
    if (!res.ok) {
      throw new Error(`Context error [${res.code}]: ${res.message}`);
    }
    return res.snapshot;
  }
}
