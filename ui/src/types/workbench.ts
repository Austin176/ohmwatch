import type { VendorProtocol } from '../../../src/llm/vendorRegistry.ts';
import type { ClassifiedGerberFile } from '../../../src/gerber/gerberImporter.ts';
import type { PreflightBoard, SimulationPreflight } from '../../../src/application/simulationPreflight.ts';

export type { PreflightBoard, SimulationPreflight };

export interface ModelConfig {
  provider: string;
  protocol: VendorProtocol;
  reasoningEffort?: string;
  thinkingBudget?: number;
  includeThoughts?: boolean;
  model: string;
  apiKey: string;
  baseUrl: string;
  envKey?: string;
  enableWebSearch?: boolean;
  crossReviewModel?: string;
  crossReviewProvider?: string;
  crossReviewProtocol?: VendorProtocol;
  crossReviewBaseUrl?: string;
  crossReviewApiKey?: string;
}

export type NavTab =
  | 'dashboard'
  | 'projects'
  | 'schematic'
  | 'pcb'
  | 'gerber'
  | 'fullflow'
  | 'poweron'
  | 'bringup'
  | 'circuit'
  | 'findings'
  | 'gaps'
  | 'policy'
  | 'history';

export interface ExampleItem {
  label: string;
  path: string;
  group: string;
  title?: string;
  description?: string;
  role?: 'tutorial-buggy' | 'tutorial-fixed' | 'benchmark';
  pairId?: string;
  schematicPath?: string;
  pairedFixedPath?: string;
  pairedBuggyPath?: string;
  gerberPath?: string;
  recommended?: boolean;
}

export interface PresetItem {
  id: string;
  name: string;
  desc: string;
}

export type ReviewStage = 'SCH' | 'PCB' | 'GBR' | 'SYNC';
export type UnifiedConclusion = 'PASS' | 'FAIL' | 'RISK' | 'UNKNOWN' | 'NOT_APPLICABLE';
export type StageRunState = 'NOT_RUN' | 'RUNNING' | 'COMPLETED' | 'CANCELLED' | 'STALE' | 'UNSUPPORTED';

export interface StageExecutionSummary {
  stage: ReviewStage;
  runState: StageRunState;
  conclusion: UnifiedConclusion;
  findingsCount?: number;
  findingCount?: number;
  coverageNote?: string;
  staleReason?: string;
  errorMessage?: string;
  reason?: string;
}

export interface AuditProvenance {
  parserVersion: string;
  fabProfileId?: string;
  fabProfileVersion?: string;
  gerberExportTrust?: 'verified_export_chain' | 'external_unverified_import' | 'not_applicable';
  verifiedGraphicsMatch?: boolean | null;
  provenanceNote?: string;
}

export interface OverallReleaseVerdict {
  status: 'MEETS_CURRENT_REVIEW_CRITERIA' | 'BLOCKED' | 'INCOMPLETE';
  message: string;
  blockingStages: ReviewStage[];
  unverifiedStages: ReviewStage[];
  guaranteesFabricationSuccess: false;
}

export interface FabProfileItem {
  id: string;
  name: string;
  version: string;
}

export interface CrossReviewNoteUi {
  ruleId: string;
  designators: string[];
  assessment: 'confirmed' | 'possible_false_positive' | 'needs_more_evidence' | 'shared_root_cause';
  rationale: string;
  legalAlternativeNote?: string;
  additionalEvidenceNeeded?: string[];
  sharedRootCauseGroup?: string;
  preservesDeterministicFinding: true;
}

export interface AiToolCallRecordUi {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  cached: boolean;
  latencyMs: number;
  summary: string;
}

export interface InvestigationPacketUi {
  schemaVersion: '1.0';
  projectName: string;
  scanId?: string;
  projectPath?: string;
  componentCount: number;
  netCount: number;
  summaryCounts: {
    dividerAndThermalLeads: number;
    uncoveredIcLeads: number;
    connectionAnomalies: number;
    unknownRailNets: number;
    deterministicCrossReviewTargets: number;
  };
  guidedPrompt: string;
  guidedPromptEn: string;
}

export interface Finding {
  boardId?: string;
  findingKey?: string;
  evidenceHash?: string;
  waiverStatus?: 'stale';
  ruleId: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  category?: string;
  stage?: ReviewStage;
  conclusion?: UnifiedConclusion;
  authority?: string;
  factSources?: string[];
  pcbRegion?: string | { x: number; y: number; layer?: string };
  gerberLayers?: string[];
  autoFixable?: boolean;
  title: string;
  evidence?: string;
  suggestion?: string;
  designators: string[];
  nets: string[];
  datasheetUrl?: string;
  source?: 'deterministic' | 'ai-semantic';
  verificationStatus?: 'VERIFIED' | 'SUPPORTED_RISK' | 'HYPOTHESIS' | 'REJECTED';
  verificationBasis?: string[];
  discoveryReason?: string;
  knownFacts?: string[];
  missingFacts?: string[];
  legalAlternatives?: string[];
  toolEvidenceUsed?: string[];
}

export interface ScanRecord {
  projectProof?: string;
  boardDigest?: string;
  scanId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  createdAt: string;
  findings: Finding[];
  stages?: ReviewStage[];
  fabProfileId?: string;
  stageSummaries?: Record<ReviewStage, StageExecutionSummary>;
  provenance?: AuditProvenance;
  overallReleaseVerdict?: OverallReleaseVerdict;
  missingOperatingConditions?: string[];
  coverage?: {
    waivedFindings?: Array<Partial<import('../../../src/policy/boardPolicy.ts').WaivedFindingRecord>>;
    passedFindingKeys?: string[];
    derivedRails?: Array<{
      net: string;
      voltageV: number;
      minV?: number;
      maxV?: number;
      source?: string;
      basis?: string;
    }>;
    engineeringResults?: Array<{
      boardName?: string; boardId?: string;
      ruleId: string; ruleVersion: string; designators: string[]; nets: string[];
      conclusion: UnifiedConclusion | 'NOT_RUN'; detail: string; source: string; disposition?: 'WAIVED' | 'SHADOW';
      inputs?: Record<string, number>;
    }>;
  };
  reviewStatus?: {
    state: 'ISSUES_FOUND' | 'INCOMPLETE' | 'REVIEW_REQUIRED' | 'NO_KNOWN_FINDINGS';
    collectionIssues: string[];
    evidenceGaps: string[];
    findingsCount: number;
    waivedCount: number;
  };
  simulationPreflight?: SimulationPreflight;
  snapshot?: {
    boards?: Array<NonNullable<ScanRecord['snapshot']> & { boardId: string }>;
    projectName?: string;
    projectUuid?: string;
    boardName?: string;
    components?: Array<{
      uniqueId?: string;
      designator: string;
      partNumber?: string;
      lcscId?: string;
      manufacturer?: string;
      displayName?: string;
      footprint?: string;
      value?: string;
      libraryValue?: string;
      addIntoBom?: boolean;
      partClass?: string;
      supplyVoltage?: string;
      ratedVoltage?: string;
      datasheetUrl?: string;
      pins?: Array<{ number: string; name: string; net: string }>;
    }>;
    nets?: Array<{
      name: string;
      pins?: Array<{ designator: string; pinNumber: string; pinName: string }>;
    }>;
    netlistSource?: string;
    sourceProvenance?: { format?: string; sourcePath?: string; sourceHash?: string };
    offlineCoverageWarnings?: string[];
    uncertainDesignators?: string[];
    uncertainPinKeys?: string[];
    schDocumentState?: 'available' | 'not_available' | 'unknown';
    schRouting?: {
      totalWireSegments?: number;
      danglingWireEndpoints?: Array<{ pageIndex: number; net?: string; x: number; y: number }>;
      detachedNetLabels?: Array<{ pageIndex: number; net: string; designator?: string }>;
    };
    nativeDrcExecuted?: boolean;
    schDrcPassed?: boolean;
    schDrcStrictPassed?: boolean;
    schDrcDegraded?: boolean;
    schDrcItems?: unknown[];
    pcbDrcItems?: unknown[];
    pcbDrcState?: string;
    pcbStackup?: {
      layerCount: number;
      boardThicknessMm?: number;
      copperWeightOz?: number;
      layers?: Array<{ id: number; name: string; type: string; thicknessUm?: number; copperOz?: number }>;
    };
    pcbRouting?: {
      hasRouting?: boolean;
      copperLayerCount?: number;
      totalTraceSegments?: number;
      totalVias?: number;
      unroutedRatlineCount?: number;
      netTraces?: Array<{ net: string; segmentCount: number; totalLengthMil: number; minWidthMil: number }>;
    };
    pcbTraceSegments?: Array<{ id?: string; net: string; layer: number; x1Mil: number; y1Mil: number; x2Mil: number; y2Mil: number; widthMil: number }>;
    pcbVias?: Array<{ id?: string; net: string; xMil: number; yMil: number; holeDiameterMil: number; diameterMil: number }>;
    pcbPads?: Array<{ id?: string; uniqueId?: string; pcbDesignator?: string; designator: string; pinNumber: string; net: string; layer: number; xMil: number; yMil: number; drillMil?: number; padWidthMil?: number; padHeightMil?: number }>;
    pcbComponents?: Array<{ designator: string; footprint?: string; layer: number; xMil: number; yMil: number; rotationDeg?: number }>;
    pcbCopperAreas?: Array<{ id?: string; net: string; layer: number; areaMm2?: number; bboxMil?: { minX: number; minY: number; maxX: number; maxY: number } }>;
    pcbBoardOutlineMil?: { minX: number; minY: number; maxX: number; maxY: number };
    gerberData?: {
      sourceDir?: string;
      parsed?: boolean;
      fabProfileId?: string;
      unsupportedReason?: string;
      files?: Array<{ path: string; layerRole: string; sha256: string; format: string }>;
      packageData?: {
        copperLayerCount?: number;
        sourceKind?: string;
        sourceSha256?: string;
        jobFile?: { layerCount?: number; boardThicknessMm?: number; sizeMm?: { x: number; y: number } };
        files?: ClassifiedGerberFile[];
      };
    };
  };
}

export interface ScanDiffSummary {
  fixed: Finding[];
  changed: Finding[];
  waived: Finding[];
  unverified: Finding[];
  remaining: Finding[];
  added: Finding[];
  previousScanAt: string;
}

export interface LcedaStatus {
  detected: boolean | null;
  binaryPath: string | null;
  source: 'env' | 'saved' | 'auto' | 'path' | 'none' | null;
}

export interface DatasheetCoverageItem {
  designator: string;
  partNumber: string;
  lcscId?: string;
  datasheetUrl?: string;
  value: string;
  footprint: string;
  pinCount: number;
  pinNames?: string[];
  requirement: string;
  status: string;
  matchedProfileId: string | null;
  trustLevel: string | null;
  reason?: string;
}

export interface UserLibraryEntry {
  profile: {
    profileId: string;
    partNumberRegex: string;
    summary?: string;
    lcscIds?: string[];
    documentSha256?: string;
  };
  rawProfile: Record<string, unknown>;
  fileName: string;
  savedAt: string;
  sourceType: string;
  documentName?: string;
  documentSha256?: string;
  lcscId?: string;
}

export interface DatasheetCoverageSummary {
  totalComponents: number;
  coveredCount: number;
  gapCount: number;
  gaps: DatasheetCoverageItem[];
  covered: DatasheetCoverageItem[];
}

export interface RunRecordSummary {
  runId: string;
  planId: string;
  projectId: string;
  state: string;
  actorId?: string;
  createdAt?: string;
  updatedAt?: string;
  isolatedContainerDir?: string;
  publishedOutputDir?: string;
  exportedEpro2Path?: string;
  openablePath?: string | null;
  errorMessage?: string;
  artifactsAvailable?: {
    exportedEpro2: boolean;
    publishedOutputDir: boolean;
    isolatedContainerDir: boolean;
  };
}

export interface BoardPolicyModel {
  schemaVersion: 1;
  preset?: string;
  description?: string;
  rules: {
    capDeratingFactor: number;
    i2cPullupPolicy: 'required' | 'external-on-host';
    smtExtendedCheck: boolean;
    usbcRoleOverride: 'auto' | 'sink' | 'source' | 'drp';
  };
  autofix: {
    allowedKinds: string[];
    preferredPackage: 'auto' | '0402' | '0603' | '0805';
    i2cPullupValue: '4.7k' | '2.2k';
    placementMode: 'hybrid' | 'safe-zone-only';
  };
  waivers: Array<{ findingKey?: string; evidenceHash?: string; ruleId: string; target: string; reason: string }>;
  operatingConditions?: {
    railVoltages?: Record<string, { min?: number; nom: number; max?: number }>;
  };
}

export interface BoardProfileData {
  recommendedPreset: string;
  reasons: string[];
  signals: {
    activeIcCount: number;
    hasMcuOrDsp: boolean;
    hasI2c: boolean;
    hasUsbC: boolean;
    maxVoltage: number | null;
    dominantPackage: string;
    componentCount: number;
  };
  suggestedPolicy: BoardPolicyModel;
}

export const DEFAULT_CUSTOM_POLICY: BoardPolicyModel = {
  schemaVersion: 1,
  description: '自定义全板型审查策略',
  rules: {
    capDeratingFactor: 1.5,
    i2cPullupPolicy: 'required',
    smtExtendedCheck: true,
    usbcRoleOverride: 'auto',
  },
  autofix: {
    allowedKinds: ['assign_designator', 'ground_exposed_pad', 'attach_pin_passive', 'add_i2c_pullup'],
    preferredPackage: 'auto',
    i2cPullupValue: '4.7k',
    placementMode: 'hybrid',
  },
  waivers: [],
};

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  provider: 'deepseek',
  protocol: 'openai-compatible',
  model: 'deepseek-flash',
  apiKey: '',
  baseUrl: 'https://api.deepseek.com/v1',
  envKey: 'DEEPSEEK_API_KEY',
};

export const SEVERITY_META: Record<
  Finding['severity'],
  { label: string; shortLabel: string; badgeClass: string; order: number }
> = {
  critical: {
    label: '致命烧板',
    shortLabel: '致命',
    badgeClass: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
    order: 0,
  },
  high: {
    label: '高危隐患',
    shortLabel: '高危',
    badgeClass: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    order: 1,
  },
  medium: {
    label: '建议整改',
    shortLabel: '中危',
    badgeClass: 'border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-primary)]',
    order: 2,
  },
  low: {
    label: '优化提示',
    shortLabel: '提示',
    badgeClass: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]',
    order: 3,
  },
  info: {
    label: '信息说明',
    shortLabel: '信息',
    badgeClass: 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]',
    order: 4,
  },
};

export interface ExemptPartEntry {
  partNumber: string;
  category: string;
  note?: string;
  addedAt: string;
}

export type UserFeedbackKind =
  | 'false_positive'
  | 'false_negative'
  | 'unsupported_component'
  | 'unsupported_topology'
  | 'incorrect_evidence'
  | 'incorrect_autofix'
  | 'crash'
  | 'feature_request'
  | 'wrong_diagnosis'
  | 'missed_bug'
  | 'rule_idea';

export interface UserFeedbackEntry {
  id: string;
  kind: UserFeedbackKind;
  createdAt: string;
  boardHint?: string;
  ruleId?: string;
  partNumbers?: string[];
  footprints?: string[];
  pinNames?: string[];
  toolClaimed?: string;
  actualIssue: string;
  resolutionOrEvidence?: string;
}

export type PowerOnPhaseIndex = 0 | 1 | 2 | 3;

export interface PowerOnThermalEstimate {
  model: 'ldo_linear' | 'dcdc_efficiency' | 'mosfet_conduction' | 'resistor_ohmic' | 'rail_short' | 'manual_override' | 'unknown';
  powerW: number | null;
  ratedPowerW?: number;
  deltaTC: number | null;
  tjC: number | null;
  rThetaJaCPerW?: number;
  vinV?: number;
  voutV?: number;
  assumedCurrentA?: number;
  resistanceOhms?: number;
  thermalStatus: 'cool' | 'warm' | 'hot' | 'critical' | 'unknown';
  formula: string;
  assumption: string;
  sectionRef?: string;
}

export interface PowerOnRailNode {
  id: string;
  net: string;
  voltageV: number | null;
  minV?: number;
  maxV?: number;
  source: string;
  basis: string;
  role: 'input' | 'regulated' | 'unknown';
  status: 'nominal' | 'overstressed' | 'shorted' | 'unpowered_cc' | 'unknown';
  vbusBlocked?: boolean;
  downstreamCompCount: number;
  healthyPassiveGroup?: {
    count: number;
    capacitors: number;
    resistors: number;
    others: number;
    designators: string[];
  };
  healthyHeaderGroup?: {
    count: number;
    designators: string[];
  };
}

export interface PowerOnComponentNode {
  id: string;
  designator: string;
  uniqueId?: string;
  partNumber: string;
  displayName: string;
  footprint?: string;
  category:
    | 'source'
    | 'bridge'
    | 'regulator'
    | 'ic'
    | 'mosfet'
    | 'header'
    | 'led'
    | 'diode'
    | 'capacitor'
    | 'resistor'
    | 'other';
  tier: 0 | 1 | 2 | 3;
  primaryRail: string | null;
  connectedRails: string[];
  supplyV: number | null;
  absMaxV?: number;
  opMinV?: number;
  opMaxV?: number;
  profileId?: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'ok';
  faultIds: string[];
  pcbPos?: { xMil: number; yMil: number; layer: number; rotationDeg?: number };
  thermal?: PowerOnThermalEstimate;
}

export interface PowerOnEdge {
  id: string;
  kind:
    | 'power_flow'
    | 'fault_overvoltage'
    | 'fault_backpower_esd'
    | 'fault_short'
    | 'fault_overcurrent'
    | 'fault_instability'
    | 'fault_startup';
  fromId: string;
  toId: string;
  net: string;
  voltageV?: number | null;
  deltaV?: number;
  phase: PowerOnPhaseIndex;
  severity: 'critical' | 'high' | 'medium' | 'ok';
  label: string;
  mechanism: string;
  findingRuleId?: string;
}

export interface PowerOnFaultEvent {
  id: string;
  phase: PowerOnPhaseIndex;
  timestampLabel: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  ruleId: string;
  title: string;
  pathologySummary: string;
  formula?: string;
  assumption?: string;
  evidence: string;
  suggestion: string;
  datasheetUrl?: string;
  designators: string[];
  nets: string[];
  affectedNodeIds: string[];
}

export type PcbVectorPath =
  | { kind: 'polyline'; points: Array<{ xMil: number; yMil: number }>; closed?: boolean; widthMil?: number }
  | { kind: 'rect'; xMil: number; yMil: number; widthMil: number; heightMil: number; rotationDeg?: number; cornerRadiusMil?: number; widthMilEdge?: number }
  | { kind: 'circle'; cxMil: number; cyMil: number; radiusMil: number; widthMil?: number };

export interface PcbSilkscreenPath {
  layer: number;
  designator?: string;
  path: PcbVectorPath;
}

export interface PowerOnPcbGeometry {
  outlineMil: { minX: number; minY: number; maxX: number; maxY: number };
  outlinePaths?: PcbVectorPath[];
  mountingHoles?: Array<{ xMil: number; yMil: number; radiusMil: number }>;
  pads?: Array<{
    designator: string;
    pinNumber: string;
    net: string;
    layer: number;
    xMil: number;
    yMil: number;
    widthMil: number;
    heightMil: number;
    drillMil?: number;
    shape: 'rect' | 'ellipse' | 'oval' | 'polygon';
    rotationDeg?: number;
    kind: 'power' | 'fault' | 'signal' | 'hole';
  }>;
  silkscreenPaths?: PcbSilkscreenPath[];
  hasBottomComponents?: boolean;
  geometrySource?: 'epcb2_exact' | 'component_fallback';
  components: Array<{
    designator: string;
    partNumber: string;
    footprint?: string;
    pinCount?: number;
    layer: number;
    xMil: number;
    yMil: number;
    rotationDeg?: number;
    category: PowerOnComponentNode['category'];
    severity: PowerOnComponentNode['severity'];
    tjC: number | null;
    powerW: number | null;
    thermalStatus: PowerOnThermalEstimate['thermalStatus'];
    primaryRail: string | null;
  }>;
  traces: Array<{
    net: string;
    layer: number;
    x1Mil: number;
    y1Mil: number;
    x2Mil: number;
    y2Mil: number;
    widthMil: number;
    kind: 'power' | 'fault' | 'signal';
  }>;
  vias: Array<{
    net: string;
    xMil: number;
    yMil: number;
    diameterMil: number;
    kind: 'power' | 'fault' | 'signal';
  }>;
}

export interface PowerOnPhaseSummary {
  index: PowerOnPhaseIndex;
  timestampLabel: string;
  labelZh: string;
  labelEn: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'UNKNOWN';
  eventIds: string[];
}

export interface PowerOnSimulationModel {
  schemaVersion: 1;
  boardSummary: {
    projectName: string;
    boardName?: string;
    hasSchematic: boolean;
    hasPcbGeometry: boolean;
    pcbUnavailableReason?: string;
    componentCount: number;
    netCount: number;
    overallVerdict: 'DAMAGE_RISK' | 'INSTABILITY_RISK' | 'INCOMPLETE_DATA' | 'NOMINAL';
    worstTjC: number | null;
    worstThermalDesignator?: string;
    totalEstimatedPowerW: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    unknownRailCount: number;
    vbusBlockedByMissingCc: boolean;
  };
  conditions: {
    ambientTempC: number;
    loadScale: number;
    railVoltageOverrides: Record<string, number>;
    forceVbusSupply: boolean;
    componentPowerOverridesW?: Record<string, { powerW: number; rThetaJaCPerW?: number }>;
  };
  phases: PowerOnPhaseSummary[];
  rails: PowerOnRailNode[];
  nodes: PowerOnComponentNode[];
  edges: PowerOnEdge[];
  events: PowerOnFaultEvent[];
  pcbGeometry?: PowerOnPcbGeometry;
}
