// SPDX-License-Identifier: AGPL-3.0-only
import type { Severity } from '../analyzer/types.ts';

export type AiFindingVerificationStatus =
  | 'VERIFIED'
  | 'SUPPORTED_RISK'
  | 'HYPOTHESIS'
  | 'REJECTED';

export type OperatingStateProvenance =
  | 'known_actual'
  | 'topology_provable'
  | 'user_declared'
  | 'ai_hypothesized'
  | 'undetermined';

export interface AiFixOption {
  summary: string;
  changes: string[];
  basis: string;
  sideEffects?: string;
  applicability?: string;
  complexity?: 'low' | 'medium' | 'high';
  unverifiedParts?: string[];
}

/**
 * Structured candidate finding produced by the AI Hardware Review Engine.
 * Enforces all 12 required grounding fields so generic checklist spam is rejected.
 */
export type AiReviewStage = 'SCH' | 'PCB' | 'GBR';

export interface AiCandidateFinding {
  id: string;
  ruleId?: string;
  stage?: AiReviewStage;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm' | 'topology' | 'power_integrity';
  severity: Severity;
  title: string;
  designators: string[];
  pins?: string[];
  nets: string[];
  pcbRegion?: string;
  toolCallIds?: string[];
  objectIds?: string[];
  endpointsMm?: number[];
  widthMm?: number;
  layer?: number;
  boardId?: string;
  gerberLayers?: string[];
  invalidSpecClaim?: boolean;
  claimedSpecValue?: {
    designator: string;
    parameter: 'abs_max_v' | 'operating_v_max' | 'operating_v_min';
    valueV: number;
  };
  discoveryReason: string;
  triggerCondition: string;
  knownFacts: string[];
  missingFacts: string[];
  evidence: string;
  legalAlternatives: string[];
  impact: string;
  recommendedVerification: string;
  optionalFixes: AiFixOption[];
  operatingState?: {
    state: string;
    provenance: OperatingStateProvenance;
  };
  /** Optional objective verification check requested by AI (e.g. 'inductive_flyback_absence', 'partial_power_backfeed'). */
  objectiveCheckKind?:
    | 'inductive_flyback_absence'
    | 'partial_power_backfeed'
    | 'pin_net_short_or_conflict'
    | 'floating_critical_pin'
    | 'datasheet_bound_violation'
    | 'pcb_geometry_recheck'
    | 'gerber_manufacturing_recheck'
    | 'custom_unverified';
}

export interface VerifiedAiFinding extends AiCandidateFinding {
  stage: AiReviewStage;
  autoFixable: false;
  verificationStatus: AiFindingVerificationStatus;
  verificationBasis: string[];
  rejectionReasons?: string[];
  sourceEngine: 'ai_independent_review';
  toolEvidenceUsed: string[];
}

export interface DeterministicCrossReviewNote {
  ref?: string;
  ruleId: string;
  designators: string[];
  assessment: 'confirmed' | 'possible_false_positive' | 'needs_more_evidence' | 'shared_root_cause';
  rationale: string;
  legalAlternativeNote?: string;
  additionalEvidenceNeeded?: string[];
  sharedRootCauseGroup?: string;
  /** Deterministic findings are NEVER deleted/hidden by AI; this is strictly an advisory annotation. */
  preservesDeterministicFinding: true;
}

export interface AiToolCallRecord {
  callId?: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  cached: boolean;
  latencyMs: number;
  summary: string;
}

export interface MissingConditionPromptItem {
  parameterKey: string;
  description: string;
  affectedChecks: string[];
  canAcquireAutomatically: boolean;
  priority: 'high' | 'medium' | 'low';
  suggestedMeasurementOrInput: string;
}

export interface HardwareFaultTreeCandidate {
  rank: number;
  hypothesis: string;
  status: 'confirmed_by_evidence' | 'candidate_hypothesis';
  involvedDesignators: string[];
  involvedNets: string[];
  supportingFacts: string[];
  nextBestMeasurement: string;
  expectedIfTrue: string;
}

export interface HardwareDebugDiagnosisResult {
  symptom: string;
  providedMeasurements: Record<string, string>;
  candidates: HardwareFaultTreeCandidate[];
  warnings: string[];
}
