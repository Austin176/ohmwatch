// SPDX-License-Identifier: AGPL-3.0-only
// Browser/Node isomorphic types for 3-stage anti-smoke hardware bring-up plans.
// Zero `node:*` dependencies.

import type { CheckConclusion, ReviewStage } from '../analyzer/ruleContract.ts';

export type BringupStageId = 0 | 1 | 2;

export type BringupVerdict = 'PASS' | 'FAIL' | 'MANUAL' | 'PENDING';

export type BringupBoardStatus = 'READY' | 'PARTIAL' | 'UNKNOWN';

export type BringupTargetStatus = 'SPECIFIED' | 'UNSPECIFIED';

export type BringupItemKind =
  | 'visual_check'
  | 'rail_short_check'
  | 'rail_voltage_check'
  | 'clock_check'
  | 'reset_boot_check'
  | 'i2c_check'
  | 'usb_check'
  | 'uart_check'
  | 'spi_check'
  | 'can_rs485_check';

export type BringupCoordinateStatus = 'EXACT' | 'UNKNOWN';

export type BringupPadCategory =
  | 'testpoint'
  | 'header_connector'
  | 'large_passive'
  | 'medium_passive'
  | 'small_passive'
  | 'coarse_ic'
  | 'fine_pitch_ic';

export type BringupFaultMode =
  | 'short_to_gnd'
  | 'rail_zero_volt'
  | 'rail_undervoltage'
  | 'rail_overvoltage'
  | 'clock_fault'
  | 'reset_fault'
  | 'bus_fault'
  | 'visual_fault'
  | 'unknown_fault';

export interface BringupSnapshotComponent {
  uniqueId?: string;
  designator: string;
  partNumber?: string;
  displayName?: string;
  footprint?: string;
  libraryFootprint?: string;
  partClass?: string;
  value?: string;
  libraryValue?: string;
  description?: string;
  addIntoBom?: boolean;
  supplyVoltage?: string;
  ratedVoltage?: string;
  pins?: Array<{ number: string; name: string; net: string; noConnect?: boolean }>;
}

export interface BringupSnapshotNet {
  name: string;
  pins?: Array<{ uniqueId?: string; designator: string; pinNumber: string; pinName: string }>;
}

export interface BringupSnapshotPad {
  designator: string;
  pinNumber: string;
  net: string;
  layer: number;
  xMil: number;
  yMil: number;
  padWidthMil?: number;
  padHeightMil?: number;
  drillMil?: number;
  shape?: string;
  estimatedSize?: boolean;
  isMountingHole?: boolean;
}

export interface BringupSnapshotPcbComponent {
  designator: string;
  footprint?: string;
  layer: number;
  xMil: number;
  yMil: number;
  rotationDeg?: number;
}

export interface BringupSnapshotLike {
  boardId?: string;
  boardName?: string;
  projectName?: string;
  capturedAt?: string;
  netlistSource?: string;
  sourceProvenance?: { format?: string; sourcePath?: string; sourceHash?: string };
  gerberData?: { parsed?: boolean; files?: ReadonlyArray<unknown> };
  boards?: BringupSnapshotLike[];
  components?: BringupSnapshotComponent[];
  nets?: BringupSnapshotNet[];
  pcbPads?: BringupSnapshotPad[];
  pcbComponents?: BringupSnapshotPcbComponent[];
}

export interface BringupFindingLike {
  boardId?: string;
  findingKey?: string;
  ruleId: string;
  severity: string;
  stage?: ReviewStage;
  conclusion?: CheckConclusion | string;
  title: string;
  evidence?: string;
  suggestion?: string;
  designators: string[];
  nets: string[];
}

export interface BringupDerivedRailLike {
  net: string;
  voltageV: number;
  minV?: number;
  maxV?: number;
  source?: string;
  basis?: string;
}

export interface BringupPowerOnModelLike {
  rails?: Array<{
    id: string;
    net: string;
    voltageV: number | null;
    minV?: number;
    maxV?: number;
    source?: string;
    basis?: string;
    role?: 'input' | 'regulated' | 'unknown';
    status?: string;
    vbusBlocked?: boolean;
  }>;
  nodes?: Array<{
    id: string;
    designator: string;
    category: string;
    primaryRail?: string | null;
    connectedRails?: string[];
  }>;
  edges?: Array<{
    kind: string;
    fromId: string;
    toId: string;
    net: string;
  }>;
}

export interface BringupPolicyLike {
  operatingConditions?: {
    railVoltages?: Record<string, { min?: number; nom: number; max?: number }>;
  };
}

export interface BringupPlanInput {
  snapshot: BringupSnapshotLike | null | undefined;
  findings?: ReadonlyArray<BringupFindingLike>;
  derivedRails?: ReadonlyArray<BringupDerivedRailLike>;
  powerOnModel?: BringupPowerOnModelLike | null;
  policy?: BringupPolicyLike | null;
  projectName?: string;
  sourceHash?: string;
}

export interface RankedProbePad {
  designator: string;
  pinNumber: string;
  pinName?: string;
  net: string;
  footprint?: string;
  category: BringupPadCategory;
  categoryLabel: string;
  score: number;
  coordinateStatus: BringupCoordinateStatus;
  layer: number | null;
  layerLabel: string;
  xMil: number | null;
  yMil: number | null;
  xMm: number | null;
  yMm: number | null;
  padWidthMil: number | null;
  padHeightMil: number | null;
  drillMil: number | null;
  nearestOtherNetMil: number | null;
  probeWarning?: 'FINE_PITCH_AVOID' | 'TIGHT_SPACING' | 'BOTTOM_SIDE';
  reason: string;
}

export interface PadRankResult {
  net: string;
  coordinateStatus: BringupCoordinateStatus;
  candidates: RankedProbePad[];
  bestPad: RankedProbePad | null;
  note?: string;
}

export interface BringupPowerTopologyEdge {
  fromRail: string;
  toRail: string;
  viaDesignator: string;
  viaKind: 'regulator' | 'bridge';
}

export interface BringupRailSummary {
  net: string;
  returnGroundNet: string;
  topologyRank: number;
  role: 'input' | 'regulated' | 'unknown';
  nominalV: number | null;
  minV: number | null;
  maxV: number | null;
  targetStatus: BringupTargetStatus;
  voltageBasis: string;
  isLowResistanceCoreRail: boolean;
  upstreamRails: string[];
  upstreamComponents: string[];
  bridgeComponents: string[];
  decouplingCapCount: number;
  connectedDesignators: string[];
  vbusCcWarning?: string;
}

export interface BringupCheckThresholds {
  unit: 'Ω' | 'V' | 'MHz' | 'check';
  nominal?: number | null;
  min?: number | null;
  max?: number | null;
  shortThresholdOhm?: number;
  /** Low-resistance core rails (<=1.2V) may normally read a few ohms; values inside [shortThresholdOhm, manualBandMaxOhm) are marked MANUAL. */
  manualBandMaxOhm?: number;
  toleranceBasis?: string;
}

export interface BringupCheckItem {
  id: string;
  boardId: string;
  stage: BringupStageId;
  order: number;
  kind: BringupItemKind;
  title: string;
  subtitle?: string;
  net?: string;
  referenceNet?: string;
  designators: string[];
  targetStatus: BringupTargetStatus;
  targetSummary: string;
  thresholds: BringupCheckThresholds;
  isLowResistanceCoreRail?: boolean;
  lowResistanceWarning?: string;
  currentLimitAdvice?: string;
  cautionNotes: string[];
  coordinateStatus: BringupCoordinateStatus;
  recommendedPads: RankedProbePad[];
  bestPad: RankedProbePad | null;
  relatedFindingKeys: string[];
  relatedRuleIds: string[];
}

export interface BringupMeasurement {
  /** Numeric reading in item's native unit (Ω for Stage 0, V for Stage 1 / voltage checks, MHz for clocks). */
  measuredValue?: number | null;
  /** True when continuity buzzer sounded during Stage 0 probing. */
  continuityBeep?: boolean;
  /** Explicit engineer verdict for visual / qualitative / manual-review items. */
  manualStatus?: 'PASS' | 'FAIL' | 'MANUAL';
  /** Free-form engineer observation note. */
  note?: string;
  /** Optional ISO timestamp when updated. */
  updatedAt?: string;
}

export interface BringupEvaluationResult {
  itemId: string;
  verdict: BringupVerdict;
  faultMode?: BringupFaultMode;
  reason: string;
  formattedReading: string;
}

export interface BringupProgressSummary {
  total: number;
  pass: number;
  fail: number;
  manual: number;
  pending: number;
  byStage: Record<BringupStageId, { total: number; pass: number; fail: number; manual: number; pending: number }>;
}

export interface BringupFaultFindingRef {
  findingKey: string;
  ruleId: string;
  severity: string;
  title: string;
  evidence: string;
  suggestion: string;
  designators: string[];
  nets: string[];
  relation: 'direct_net' | 'direct_component' | 'upstream_power';
}

export interface BringupFaultStep {
  step: number;
  title: string;
  action: string;
  involvedDesignators: string[];
  involvedNets: string[];
}

export interface BringupFaultTreeResult {
  itemId: string;
  boardId: string;
  faultMode: BringupFaultMode;
  headline: string;
  relatedFindings: BringupFaultFindingRef[];
  steps: BringupFaultStep[];
  locateDesignators: string[];
  locateNets: string[];
}

export interface BoardBringupPlan {
  boardId: string;
  boardName: string;
  status: BringupBoardStatus;
  statusReason?: string;
  coordinateStatus: BringupCoordinateStatus;
  topologySource: 'power_on_model' | 'offline_reconstructed' | 'none';
  topologyWarnings: string[];
  coverageWarnings: string[];
  rails: BringupRailSummary[];
  topologyEdges: BringupPowerTopologyEdge[];
  items: BringupCheckItem[];
  findings: BringupFindingLike[];
}

export interface BringupPlan {
  schemaVersion: '1.0';
  projectName: string;
  sourceHash?: string;
  multiBoard: boolean;
  boards: BoardBringupPlan[];
}

export interface BringupExportOptions {
  boardId?: string;
  exportedAt?: string;
  knownSecrets?: ReadonlyArray<string | undefined>;
}
