// SPDX-License-Identifier: AGPL-3.0-only
import type { BoardPolicy, WaivedFindingRecord } from '../policy/boardPolicy.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { WorkflowStore } from '../security/approval.ts';
import type {
  CheckConclusion,
  FactSource,
  ReviewStage,
  RuleAuthority,
  RuleEvaluationRecord,
  RuleLifecycle,
  StageRunState,
  StructuredEvidence,
} from './ruleContract.ts';
import type { StageDependencyHashes } from './stageInvalidation.ts';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface StageExecutionSummary {
  stage: ReviewStage;
  runState: StageRunState;
  conclusion: CheckConclusion;
  executedRules: number;
  counts: Record<CheckConclusion, number>;
  findingsCount: number;
  coverageNote?: string;
  releaseImpact: 'NONE' | 'BLOCKING' | 'UNVERIFIED_STAGE' | 'STALE_RESULTS';
  staleReason?: string;
  errorMessage?: string;
  dependencyHash?: string;
}

export interface AuditFinding {
  boardId?: string;
  findingKey?: string;
  evidenceHash?: string;
  waiverStatus?: 'stale';
  ruleId: string;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm';
  severity: Severity;
  title: string;
  designators: string[];
  nets: string[];
  pinTarget?: { instance: string; number: string; name: string; expected: string; observed: string };
  evidence: string;
  suggestion: string;
  datasheetUrl?: string;
  /** V0.6.1 policy: true ONLY for DFM-UNANNOTATED-DESIGNATOR; all electrical/PCB rules are false. */
  autoFixable: boolean;
  reviewStatus?: 'CONFIRMED' | 'REVIEW_REQUIRED';
  /** P1-66: LCSC IDs / part numbers kept separate from component designators. */
  relatedParts?: string[];
  /** P1-66: PCB object type pairs (e.g. "Track↔Track") kept separate from component designators. */
  objectTypes?: string[];
  /** Physical board coordinate / region for PCB or Gerber findings (mm). */
  pcbRegion?: string | { x: number; y: number; layer?: string };
  /** Affected Gerber/Excellon relative file paths for CAM findings. */
  gerberLayers?: string[];
  /** P3-69: Explicit truncation notice when evidence shows only a prefix of violations. */
  truncated?: { shown: number; total: number };
  /** P1-83 (10.2): Total violation count for aggregate findings (directionally evaluated in verify). */
  aggregate?: { total: number };
  /** P2-82 (10.3): Stable component uniqueIds used for designator-rename-invariant fingerprinting. */
  componentIds?: string[];
  /** Unified Rule Contract metadata (additive, backwards-compatible). */
  ruleVersion?: string;
  stage?: ReviewStage;
  authority?: RuleAuthority;
  conclusion?: CheckConclusion;
  factSources?: FactSource[];
  lifecycle?: RuleLifecycle;
  structuredEvidence?: StructuredEvidence;
  /** Engineering assumptions and applicability caveats for non-L0 heuristic or physical rules. */
  assumptions?: string;
  /** Concrete manual verification procedure in EasyEDA Pro. */
  manualCheckStep?: string;
}

export interface DeterministicAuditOptions {
  /** Optional project root directory used to load custom `<projectRootDir>/datasheets/*.json` profiles. */
  projectRootDir?: string;
  /** Actual input path for stage hashes, distinct from the directory containing datasheets. */
  stageSourcePath?: string;
  /** Optional independent WorkflowStore used to verify PROJECT_APPROVED datasheet profiles. */
  store?: WorkflowStore;
  /** Optional PathGuard allowedRoots used when verifying project-bound datasheet approvals. */
  allowedRoots?: string[];
  /** Optional board-type policy customizing contextual thresholds, rule modes, and explicit waivers. */
  policy?: BoardPolicy;
  /** Optional user-approved local library profiles (strictly lower priority than BUILTIN_VERIFIED). */
  extraTrustedProfiles?: DatasheetConstraintProfile[];
  /** Optional rule IDs to run in SHADOW lifecycle mode (isolated from activeFindings and autofix). */
  shadowRuleIds?: string[];
  /** Optional subset of review stages to execute (default: all stages SCH/PCB/GBR/SYNC). */
  stages?: ReviewStage[];
  /** Optional AbortSignal for cooperative stage cancellation. */
  signal?: AbortSignal;
  /** Optional non-safety-floor rule IDs explicitly disabled by caller. */
  disabledRuleIds?: string[];
  /** Optional fab process capability profile ID or custom JSON path for Gerber/CAM review. */
  fabProfileId?: string;
  /** Optional verified export-chain PCB content hash proving Gerber was exported from that exact PCB. */
  verifiedExportChainPcbHash?: string;
}

export interface OverallReleaseVerdict {
  status: 'MEETS_CURRENT_REVIEW_CRITERIA' | 'BLOCKED' | 'INCOMPLETE';
  message: string;
  blockingStages: ReviewStage[];
  unverifiedStages: ReviewStage[];
  guaranteesFabricationSuccess: false;
}

export interface DeviceCoverageSummary {
  totalActiveIcs: number;
  matchedBuiltinVerified: number;
  matchedBuiltinCited: number;
  matchedProjectApproved: number;
  matchedUserLibrary: number;
  unmatched: number;
  unknownParts: string[];
}

export interface DerivedRailTelemetry {
  net: string;
  voltageV: number;
  minV?: number;
  maxV?: number;
  source: FactSource;
  basis: string;
}

export interface AuditProvenance {
  parserVersion: string;
  fabProfileId?: string;
  fabProfileVersion?: string;
  gerberExportTrust: 'verified_export_chain' | 'external_unverified_import' | 'not_applicable';
  verifiedGraphicsMatch: boolean | null;
  provenanceNote: string;
}

export interface AuditCoverage {
  passedFindingKeys?: string[];
  engineeringResults?: import('./engineering/run.ts').EngineeringResult[];
  unknownRailNets: string[];
  unknownSupplySpecs: string[];
  unknownCapRated: string[];
  unknownMinVoltage?: string[];
  netlistUnavailable?: boolean;
  datasheetLoadWarnings?: string[];
  skippedRules?: string[];
  skippedByRule?: Record<string, number>;
  waivedFindings?: WaivedFindingRecord[];
  ruleEvaluations?: RuleEvaluationRecord[];
  shadowFindings?: AuditFinding[];
  deviceCoverage?: DeviceCoverageSummary;
  missingOperatingConditions?: string[];
  derivedRails?: DerivedRailTelemetry[];
  stageSummaries?: Record<ReviewStage, StageExecutionSummary>;
  stageHashes?: StageDependencyHashes;
  provenance?: AuditProvenance;
  overallReleaseVerdict?: OverallReleaseVerdict;
}
