// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCoverage, AuditFinding, Severity } from '../analyzer/types.ts';
import type { CheckConclusion, ReviewStage } from '../analyzer/ruleContract.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy, PolicyWaiver, WaivedFindingRecord } from '../policy/boardPolicy.ts';

export type RevisionSourceKind = 'epro2' | 'epro' | 'eprj3' | 'project_dir' | 'scan_report_json' | 'scan_record_json' | 'snapshot';

export interface RevisionSideSummary {
  label: string;
  sourcePath?: string;
  sourceKind: RevisionSourceKind;
  projectName: string;
  sourceHash?: string;
  capturedAt?: string;
  offline: boolean;
  snapshotAvailable: boolean;
  externalTables?: import('../collector/externalTables.ts').ExternalTables;
  hasPcb: boolean;
  componentCount: number;
  netCount: number;
  findingCount: number;
  passedFindingKeyCount: number | null;
}

export interface RevisionArtifact {
  label: string;
  sourcePath?: string;
  sourceKind: RevisionSourceKind;
  projectName: string;
  sourceHash?: string;
  capturedAt?: string;
  offline: boolean;
  snapshot?: ProjectSnapshot;
  findings: AuditFinding[];
  coverage?: AuditCoverage;
  waivers?: PolicyWaiver[];
}

export interface ComponentDiffSummary {
  designator: string;
  uniqueId?: string;
  partNumber: string;
  displayName?: string;
  value?: string;
  ratedVoltage?: string;
  footprint?: string;
  libraryFootprint?: string;
  lcscId?: string;
  addIntoBom?: boolean;
  pinCount: number;
}

export interface FieldChange {
  field: string;
  before?: string | boolean;
  after?: string | boolean;
}

export interface ComponentModification {
  designator: string;
  before: ComponentDiffSummary;
  after: ComponentDiffSummary;
  changes: FieldChange[];
}

export interface PinRewiringChange {
  uniqueId?: string;
  designator: string;
  pinNumber: string;
  pinName: string;
  kind: 'reconnected' | 'connected' | 'disconnected' | 'pin_added' | 'pin_removed';
  beforeNet: string;
  afterNet: string;
}

export interface NetDiffSummary {
  name: string;
  pinCount: number;
  endpoints: string[];
}

export interface NetModification {
  name: string;
  beforePinCount: number;
  afterPinCount: number;
  addedPins: string[];
  removedPins: string[];
}

export interface PcbPlacementChange {
  uniqueId?: string;
  designator: string;
  kind: 'added' | 'removed' | 'moved' | 'layer_changed' | 'rotated' | 'footprint_changed';
  before?: { xMil: number; yMil: number; layer: number; rotationDeg?: number; footprint?: string };
  after?: { xMil: number; yMil: number; layer: number; rotationDeg?: number; footprint?: string };
  deltaMil?: number;
}

export interface PcbNetTraceChange {
  net: string;
  kind: 'added' | 'removed' | 'modified';
  beforeMinWidthMil?: number;
  afterMinWidthMil?: number;
  beforeLengthMil?: number;
  afterLengthMil?: number;
  beforeSegments?: number;
  afterSegments?: number;
}

export interface PcbRevisionDiff {
  hasBasePcb: boolean;
  hasHeadPcb: boolean;
  stackupChanged: boolean;
  beforeLayerCount?: number;
  afterLayerCount?: number;
  outlineChanged: boolean;
  beforeOutlineMm?: { widthMm: number; heightMm: number };
  afterOutlineMm?: { widthMm: number; heightMm: number };
  metrics: {
    traceSegments: { before: number; after: number; delta: number };
    vias: { before: number; after: number; delta: number };
    pads: { before: number; after: number; delta: number };
    copperAreas: { before: number; after: number; delta: number };
    pcbComponents: { before: number; after: number; delta: number };
    unroutedRatlines?: { before: number; after: number; delta: number };
    upchargeVias: { before: number; after: number; delta: number };
    extremeVias: { before: number; after: number; delta: number };
    annularRingVias: { before: number; after: number; delta: number };
  };
  placementChanges: PcbPlacementChange[];
  netTraceChanges: PcbNetTraceChange[];
  addedCopperPours: Array<{ net: string; layer: number }>;
  removedCopperPours: Array<{ net: string; layer: number }>;
}

export type HighRiskChangeCategory =
  | 'power_rail_broken_or_removed'
  | 'decoupling_cap_removed_or_reduced'
  | 'voltage_rating_or_divider_changed'
  | 'critical_interface_or_protection_changed';

export interface HighRiskChange {
  id: string;
  category: HighRiskChangeCategory;
  severity: 'critical' | 'high';
  boardId?: string;
  title: string;
  detail: string;
  designators: string[];
  nets: string[];
}

export type FindingDiffCategory = 'new' | 'fixed' | 'regressed' | 'unchanged' | 'unverified';

export type UnverifiedFindingReason =
  | 'missing_passed_finding_keys'
  | 'not_in_passed_finding_keys'
  | 'waived_in_head'
  | 'missing_finding_key'
  | 'board_unmatched';

export interface FindingDiffEntry {
  category: FindingDiffCategory;
  boardId?: string;
  ruleId: string;
  findingKey?: string;
  title: string;
  severity: Severity;
  beforeSeverity?: Severity;
  conclusion?: CheckConclusion;
  beforeConclusion?: CheckConclusion;
  designators: string[];
  nets: string[];
  baseEvidenceHash?: string;
  headEvidenceHash?: string;
  evidenceChanged?: boolean;
  reason?: UnverifiedFindingReason | string;
  baseFinding?: AuditFinding;
  headFinding?: AuditFinding;
}

export interface FindingDiffClassification {
  new: FindingDiffEntry[];
  fixed: FindingDiffEntry[];
  regressed: FindingDiffEntry[];
  unchanged: FindingDiffEntry[];
  unverified: FindingDiffEntry[];
}

export type WaiverDiffStatus = 'reusable' | 'invalidated' | 'resolved_or_not_triggered';

export interface WaiverDiffEntry {
  status: WaiverDiffStatus;
  boardId?: string;
  ruleId: string;
  target: string;
  reason: string;
  approvedBy?: string;
  findingKey?: string;
  waiverEvidenceHash?: string;
  headEvidenceHash?: string;
  invalidationReason?: 'evidence_hash_changed' | 'stale_waiver' | 'legacy_unhashed_waiver';
  verifiedPass?: boolean;
  designators: string[];
  nets: string[];
  waivedRecord?: WaivedFindingRecord;
}

export interface WaiverDiffSummary {
  reusable: WaiverDiffEntry[];
  invalidated: WaiverDiffEntry[];
  resolvedOrNotTriggered: WaiverDiffEntry[];
}

export interface BoardAlignmentInfo {
  isMultiBoard: boolean;
  aligned: boolean;
  matchedBoards: Array<{ boardId: string; baseName?: string; headName?: string }>;
  unmatchedBaseBoards: Array<{ boardId: string; boardName?: string; reason: 'missing_in_head' }>;
  unmatchedHeadBoards: Array<{ boardId: string; boardName?: string; reason: 'missing_in_base' }>;
  warnings: string[];
}

export interface BoardRevisionDiff {
  boardId: string;
  boardName?: string;
  alignmentStatus: 'matched' | 'only_in_base' | 'only_in_head';
  snapshotAvailable: boolean;
  components: {
    added: ComponentDiffSummary[];
    removed: ComponentDiffSummary[];
    modified: ComponentModification[];
  };
  pinChanges: PinRewiringChange[];
  nets: {
    added: NetDiffSummary[];
    removed: NetDiffSummary[];
    modified: NetModification[];
  };
  pcb?: PcbRevisionDiff;
  highRiskChanges: HighRiskChange[];
  findings: FindingDiffClassification;
  waivers: WaiverDiffSummary;
}

export interface RevisionDiffSummary {
  componentsAdded: number;
  componentsRemoved: number;
  componentsModified: number;
  pinChanges: number;
  netsAdded: number;
  netsRemoved: number;
  netsModified: number;
  highRiskChanges: number;
  findings: {
    new: number;
    fixed: number;
    regressed: number;
    unchanged: number;
    unverified: number;
  };
  waivers: {
    reusable: number;
    invalidated: number;
    resolvedOrNotTriggered: number;
  };
  pcbChanged: boolean;
}

export interface RevisionDiffReport {
  tool: 'OhmWatch';
  version: string;
  generatedAt: string;
  base: RevisionSideSummary;
  head: RevisionSideSummary;
  boardAlignment: BoardAlignmentInfo;
  summary: RevisionDiffSummary;
  highRiskChanges: HighRiskChange[];
  findings: FindingDiffClassification;
  waivers: WaiverDiffSummary;
  boards: BoardRevisionDiff[];
  limitations: string[];
}

export interface RevisionDiffOptions {
  toolVersion?: string;
  policy?: BoardPolicy;
}

export interface DiffTargetsOptions {
  basePath: string;
  headPath: string;
  offline?: boolean;
  policyPath?: string;
  policy?: BoardPolicy;
  stages?: ReviewStage[];
  toolVersion?: string;
}
