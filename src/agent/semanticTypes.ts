// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding, Severity } from '../analyzer/rules.ts';
import type { EvidenceDocumentRef, VerifiedAuditFinding } from '../evidence/schema.ts';
import type { TypedLlmResponse } from '../llm/provider.ts';
import type { WorkflowStore } from '../security/approval.ts';

/**
 * Unverified raw candidate finding payload produced by `step_semantic_review`.
 * Strictly aligns with `validate_findings` tool input schema (Rev.2.3 §7.3).
 */
export interface RawSemanticCandidateInput {
  readonly ruleId?: string;
  readonly category?: AuditFinding['category'];
  readonly severity?: Severity;
  readonly title: string;
  readonly designators: readonly string[];
  readonly nets?: readonly string[];
  readonly evidence: string;
  readonly suggestion?: string;
  readonly document?: Readonly<
    Pick<EvidenceDocumentRef, 'partNumber' | 'section'> &
      Partial<Pick<EvidenceDocumentRef, 'revision' | 'url' | 'parameter'>>
  >;
}

/**
 * Provenance metadata attached to every unverified semantic candidate finding (Rev.2.3 §7.3).
 */
export interface SemanticCandidateProvenance {
  readonly configuredModel: string;
  readonly responseModel: string;
  readonly promptVersion: string;
  readonly promptHash: string;
  readonly durationMs: number;
  readonly usage?: Readonly<NonNullable<TypedLlmResponse['usage']>>;
}

/**
 * Wrapper stored in Context Engine `candidateFindings` slot.
 * Always tagged `UNVERIFIED` and traceable exclusively to `step_semantic_review`.
 */
export interface UnverifiedCandidateFinding {
  readonly raw: Readonly<RawSemanticCandidateInput>;
  readonly trustLabel: 'UNVERIFIED';
  readonly sourceStepId: 'step_semantic_review';
  readonly provenance: Readonly<SemanticCandidateProvenance>;
}

/**
 * Accounting metadata persisted alongside `validatedFindings` in `validatedFindingsMeta` (Rev.2.3 §8.1).
 */
export interface ValidatedFindingsMetadata {
  readonly scanId: string;
  readonly rawItemCount: number;
  readonly validatedCount: number;
  readonly hallucinationDroppedCount: number;
  readonly unrelatedNetDroppedCount: number;
  readonly duplicateDroppedCount: number;
}

/**
 * Parameters for `TrustedExecutionContext.commitCandidateFindings()` (Rev.2.3 §7.3).
 */
export interface CommitCandidateFindingsParams {
  readonly stepId: 'step_semantic_review';
  readonly projectId: string;
  readonly projectPath: string;
  readonly allowedRoots?: readonly string[];
  readonly candidates: ReadonlyArray<Readonly<UnverifiedCandidateFinding>>;
}

/**
 * Parameters for `TrustedExecutionContext.commitValidatedFindings()` (Rev.2.3 §8.1).
 */
export interface CommitValidatedFindingsParams {
  readonly stepId: 'step_validate_findings';
  readonly projectId: string;
  readonly projectPath: string;
  readonly store?: WorkflowStore;
  readonly allowedRoots?: readonly string[];
  readonly scanId: string;
  readonly findings: ReadonlyArray<Readonly<VerifiedAuditFinding>>;
  readonly stats: Readonly<Omit<ValidatedFindingsMetadata, 'scanId'>>;
}
