// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained single-file offline interactive hardware audit HTML renderer.
// Pure browser-safe TypeScript (zero `node:*` dependencies, zero external CDN/network assets).

import { assessReviewStatus, schematicDrcLabel, type ReviewStatus } from '../analyzer/reviewStatus.ts';
import type { CheckConclusion, ReviewStage, RuleEvaluationRecord } from '../analyzer/ruleContract.ts';
import type { AuditCoverage, AuditFinding, StageExecutionSummary } from '../analyzer/types.ts';
import type { PreflightBoard, SimulationPreflight } from '../application/simulationPreflight.ts';
import {
  buildBringupPlan,
  lookupBringupFaultTree,
  type BringupCheckItem,
  type BringupFaultTreeResult,
} from '../bringup/index.ts';
import { isGroundNet } from '../netClass.ts';
import type { ScanReportData } from './markdown.ts';
import {
  escapeHtml,
  extractSafeBasename,
  OFFLINE_REPORT_CSP,
  safeJsonForHtmlScript,
  sanitizeStringArray,
  sanitizeText,
  sanitizeUrlForReport,
} from './sanitize.ts';

export const INTERACTIVE_HTML_LIMITS = {
  maxTraces: 15_000,
  maxPads: 8_000,
  maxVias: 5_000,
  maxCopper: 1_500,
  maxPcbComponents: 2_000,
} as const;

export const SIM_PREFLIGHT_BOUNDARY_NOTE = '求解收敛仅代表所列工况，未验证功能为 UNKNOWN';

type RegulatorStepKey = keyof PreflightBoard['regulatorTraces'][number]['steps'];
const REGULATOR_STEP_ORDER: readonly RegulatorStepKey[] = [
  'sw',
  'inductor',
  'feedback',
  'inputCap',
  'outputCap',
  'output',
] as const;

const REGULATOR_STEP_LABELS: Record<RegulatorStepKey, string> = {
  sw: 'SW',
  inductor: '电感',
  feedback: '反馈',
  inputCap: '输入电容',
  outputCap: '输出电容',
  output: '输出',
};

type EmptyPadCategory = keyof PreflightBoard['emptyPads']['counts'];
const EMPTY_PAD_GROUP_ORDER: readonly EmptyPadCategory[] = [
  'SCHEMATIC_NC',
  'PCB_EMPTY',
  'MAPPING_MISSING_OR_AMBIGUOUS',
] as const;

const EMPTY_PAD_GROUP_LABELS: Record<EmptyPadCategory, string> = {
  SCHEMATIC_NC: '显式 NC',
  PCB_EMPTY: '仅 PCB 空网',
  MAPPING_MISSING_OR_AMBIGUOUS: '映射缺失',
};

const REVIEW_LABELS: Record<ReviewStatus['state'], string> = {
  ISSUES_FOUND: '发现问题',
  INCOMPLETE: '审查不完整',
  REVIEW_REQUIRED: '需要人工复核',
  NO_KNOWN_FINDINGS: '已执行检查未发现已知问题',
};

const SEVERITY_LABELS: Record<string, string> = {
  critical: '致命烧板',
  high: '高危隐患',
  medium: '建议整改',
  low: '优化提示',
  info: '信息',
};

const STAGES_ORDER: readonly ReviewStage[] = ['SCH', 'PCB', 'GBR', 'SYNC'] as const;

export interface InteractiveHtmlSnapshotBoard {
  boardId?: string;
  boardName?: string;
  projectName?: string;
  netlistSource?: string;
  sourceProvenance?: { format?: string; sourcePath?: string; sourceHash?: string };
  gerberData?: { parsed?: boolean; files?: ReadonlyArray<unknown> };
  boards?: InteractiveHtmlSnapshotBoard[];
  components?: Array<{
    designator: string;
    partNumber?: string;
    displayName?: string;
    value?: string;
    footprint?: string;
    libraryFootprint?: string;
    partClass?: string;
    description?: string;
    addIntoBom?: boolean;
    pins?: Array<{ number: string; name: string; net: string; noConnect?: boolean }>;
  }>;
  nets?: Array<{
    name: string;
    pins?: Array<{ designator: string; pinNumber: string; pinName: string }>;
  }>;
  pcbBoardOutlineMil?: { minX: number; minY: number; maxX: number; maxY: number };
  pcbTraceSegments?: Array<{
    net: string;
    layer: number;
    x1Mil: number;
    y1Mil: number;
    x2Mil: number;
    y2Mil: number;
    widthMil: number;
  }>;
  pcbPads?: Array<{
    designator: string;
    pinNumber: string;
    net: string;
    layer: number;
    xMil: number;
    yMil: number;
    drillMil?: number;
    padWidthMil?: number;
    padHeightMil?: number;
  }>;
  pcbVias?: Array<{
    net: string;
    xMil: number;
    yMil: number;
    holeDiameterMil: number;
    diameterMil: number;
  }>;
  pcbCopperAreas?: Array<{
    net: string;
    layer: number;
    bboxMil?: { minX: number; minY: number; maxX: number; maxY: number };
  }>;
  pcbComponents?: Array<{
    designator: string;
    footprint?: string;
    layer: number;
    xMil: number;
    yMil: number;
    rotationDeg?: number;
  }>;
}

export interface InteractiveHtmlReportOptions {
  locale?: 'zh' | 'en';
  snapshot?: InteractiveHtmlSnapshotBoard | null;
  presetName?: string;
  sourceHash?: string;
  reviewStatus?: ReviewStatus | null;
  /** True when adapting legacy scan records that lack computed reviewStatus. */
  legacyReviewStatusMissing?: boolean;
  knownSecrets?: ReadonlyArray<string | undefined>;
  knownPaths?: ReadonlyArray<string | undefined>;
  verbose?: boolean;
}

interface CompactBoardGeometry {
  hasPcb: boolean;
  outline: [number, number, number, number] | null;
  // [layer, x1, y1, x2, y2, width, netIdx]
  traces: Array<[number, number, number, number, number, number, number]>;
  // [layer, x, y, w, h, drill, desIdx, netIdx, pinStr]
  pads: Array<[number, number, number, number, number, number, number, number, string]>;
  // [x, y, dia, hole, netIdx]
  vias: Array<[number, number, number, number, number]>;
  // [layer, minX, minY, maxX, maxY, netIdx]
  copper: Array<[number, number, number, number, number, number]>;
  // [layer, x, y, desIdx]
  pcbComps: Array<[number, number, number, number]>;
  truncation: {
    truncated: boolean;
    shownTotal: number;
    rawTotal: number;
    traces: [number, number];
    pads: [number, number];
    vias: [number, number];
    copper: [number, number];
  };
}

interface CompactBoardPayload {
  boardId: string;
  label: string;
  desNames: string[];
  netNames: string[];
  // [desIdx, partNumber, value, footprint, partClass, category(0..3)]
  components: Array<[number, string, string, string, string, number]>;
  // [netIdx, kindCode('p'|'g'|'s'), Array<[desIdx, pinNumber, pinName]>]
  nets: Array<[number, 'p' | 'g' | 's', Array<[number, string, string]>]>;
  pcb: CompactBoardGeometry;
}

interface SanitizedFindingPayload {
  id: string;
  idx: number;
  boardId: string;
  ruleId: string;
  severity: string;
  stage: ReviewStage;
  conclusion: CheckConclusion | 'UNKNOWN';
  authority: string;
  waiverStatus?: 'stale';
  title: string;
  evidence: string;
  suggestion: string;
  assumptions?: string;
  manualCheckStep?: string;
  designators: string[];
  nets: string[];
  relatedParts: string[];
  objectTypes: string[];
  pcbRegion?: { x: number; y: number; layer?: string } | string;
  gerberLayers: string[];
  datasheetUrl: string | null;
  autoFixable: boolean;
}

interface EmbeddedReportPayload {
  schemaVersion: '1b-1';
  meta: {
    tool: string;
    version: string;
    mode: string;
    projectName: string;
    capturedAt: string;
    sourceHash: string;
    presetName: string;
    policySource: string;
    policyFile: string;
    componentCount: number;
    netCount: number;
    netlistSource: string;
    schDrcLabel: string;
    schDrcItemCount: number;
    pcbDrcState: string;
    pcbDrcCount: number;
    formatValidationProblems: number;
    offline: boolean;
  };
  review: {
    state: ReviewStatus['state'] | 'LEGACY_MISSING';
    label: string;
    collectionIssues: string[];
    evidenceGaps: string[];
    waivedCount: number;
    overallReleaseVerdict?: {
      status: string;
      message: string;
      blockingStages: string[];
      unverifiedStages: string[];
    };
    provenance?: {
      parserVersion: string;
      fabProfileId?: string;
      fabProfileVersion?: string;
      gerberExportTrust?: string;
      provenanceNote?: string;
    };
    stageHashes?: Record<string, string>;
  };
  stages: Array<{
    stage: ReviewStage;
    runState: string;
    conclusion: string;
    findingsCount: number;
    note: string;
  }>;
  ruleSummary: {
    conclusions: Record<CheckConclusion, number>;
    execution: { NOT_RUN: number; UNSUPPORTED: number };
    rows: Array<{
      ruleId: string;
      stage: string;
      authority: string;
      lifecycle: string;
      runState: string;
      conclusion: string;
      counts: Record<CheckConclusion, number>;
    }>;
  };
  coverage: {
    netlistUnavailable: boolean;
    unknownRailNets: string[];
    unknownSupplySpecs: string[];
    unknownCapRated: string[];
    unknownMinVoltage: string[];
    missingOperatingConditions: string[];
    datasheetLoadWarnings: string[];
    deviceCoverage?: {
      totalActiveIcs: number;
      matched: number;
      unmatched: number;
      unknownParts: string[];
    };
    uncoveredIcs: Array<{
      designator: string;
      partNumber: string;
      footprint: string;
      pinCount: number;
      suggestedFileName: string;
    }>;
    engineeringResults: Array<{
      ruleId: string;
      ruleVersion: string;
      conclusion: string;
      disposition?: string;
      subject: string;
      detail: string;
      source: string;
    }>;
  };
  waivers: Array<{
    boardId: string;
    ruleId: string;
    title: string;
    original: string;
    subject: string;
    reason: string;
    approvedBy: string;
  }>;
  aiReview?: {
    aiExecuted: boolean;
    totalTokensUsed: number;
    toolCallCount: number;
    warnings: string[];
    findings: Array<{
      verificationStatus: string;
      title: string;
      designators: string[];
      verificationBasis: string[];
      recommendedVerification: string;
    }>;
    crossReviewNotes: Array<{
      ruleId: string;
      assessment: string;
      rationale: string;
    }>;
  };
  boards: CompactBoardPayload[];
  findings: SanitizedFindingPayload[];
  bringup: SanitizedBringupBoardPayload[];
  hasPreflight: boolean;
}

interface SanitizedBringupPadPayload {
  designator: string;
  pinNumber: string;
  net: string;
  categoryLabel: string;
  coordinateStatus: 'EXACT' | 'UNKNOWN';
  layerLabel: string;
  xMm: number | null;
  yMm: number | null;
  probeWarning?: string;
  reason: string;
}

interface SanitizedBringupFaultPayload {
  faultMode: string;
  headline: string;
  relatedFindings: Array<{
    findingId: string;
    ruleId: string;
    severity: string;
    title: string;
    evidence: string;
    suggestion: string;
    designators: string[];
  }>;
  steps: Array<{
    step: number;
    title: string;
    action: string;
    involvedDesignators: string[];
  }>;
}

interface SanitizedBringupItemPayload {
  id: string;
  boardId: string;
  stage: 0 | 1 | 2;
  order: number;
  kind: string;
  title: string;
  subtitle?: string;
  net?: string;
  referenceNet?: string;
  designators: string[];
  targetStatus: 'SPECIFIED' | 'UNSPECIFIED';
  targetSummary: string;
  thresholds: BringupCheckItem['thresholds'];
  isLowResistanceCoreRail?: boolean;
  lowResistanceWarning?: string;
  currentLimitAdvice?: string;
  cautionNotes: string[];
  coordinateStatus: 'EXACT' | 'UNKNOWN';
  bestPad: SanitizedBringupPadPayload | null;
  recommendedPads: SanitizedBringupPadPayload[];
  faultTrees: Record<string, SanitizedBringupFaultPayload>;
}

interface SanitizedBringupBoardPayload {
  boardId: string;
  boardName: string;
  status: 'READY' | 'PARTIAL' | 'UNKNOWN';
  statusReason?: string;
  coordinateStatus: 'EXACT' | 'UNKNOWN';
  topologySource: string;
  coverageWarnings: string[];
  topologyWarnings: string[];
  items: SanitizedBringupItemPayload[];
}

const round1 = (v: number): number => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);

function classifyNetKind(name: string): 'p' | 'g' | 's' {
  const n = name.trim();
  if (isGroundNet(n) || /^(?:GND|VSS)[A-Z0-9_-]*$/i.test(n)) return 'g';
  if (/^(?:(?:VBUS|VBAT|VIN|VOUT|VDD|VCC)[A-Z0-9_-]*|[+-]?\d+(?:\.\d+V|V\d*)(?:[_-].+)?)$/i.test(n)) {
    return 'p';
  }
  return 's';
}

function classifyComponentSection(c: {
  designator: string;
  partClass?: string;
  partNumber?: string;
  displayName?: string;
  value?: string;
}): number {
  const info = [c.partClass, c.partNumber, c.displayName, c.value].filter(Boolean).join(' ');
  if (/regulator|power|buck|boost|ldo|ams1117|lm2596|稳压|电源/i.test(info) || /^(VR|BAT|BT)\d/i.test(c.designator)) {
    return 0;
  }
  if (/connector|header|连接器/i.test(info) || /^(J|P|CN|USB|CON)\d/i.test(c.designator)) {
    return 2;
  }
  return /^(U|IC|MCU)\d/i.test(c.designator) || /mcu|microcontroller|处理器/i.test(info) ? 1 : 3;
}

function inferFindingStage(f: AuditFinding): ReviewStage {
  if (f.stage) return f.stage;
  if (/^(PCB-|DFM-PCB-)/i.test(f.ruleId)) return 'PCB';
  if (/^(GBR-|CAM-)/i.test(f.ruleId)) return 'GBR';
  if (/^SYNC-/i.test(f.ruleId)) return 'SYNC';
  return 'SCH';
}

function selectWithPriority<T>(items: readonly T[], cap: number, isPriority: (item: T) => boolean): T[] {
  if (items.length <= cap) return items.slice();
  const priority: T[] = [];
  const rest: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isPriority(item)) {
      if (priority.length < cap) priority.push(item);
    } else if (priority.length + rest.length < cap) {
      rest.push(item);
    }
  }
  if (priority.length >= cap) return priority;
  const remaining = cap - priority.length;
  return priority.concat(rest.slice(0, remaining));
}

function buildCompactBoard(
  snap: InteractiveHtmlSnapshotBoard | undefined,
  boardId: string,
  label: string,
  boardFindings: readonly SanitizedFindingPayload[],
  knownSecrets?: ReadonlyArray<string | undefined>,
  knownPaths?: ReadonlyArray<string | undefined>,
): CompactBoardPayload {
  const desMap = new Map<string, number>();
  const desNames: string[] = [];
  const internDes = (raw: string): number => {
    const clean = sanitizeText(raw, knownSecrets, knownPaths).trim();
    const key = clean.toUpperCase();
    const existing = desMap.get(key);
    if (existing !== undefined) return existing;
    const idx = desNames.length;
    desNames.push(clean);
    desMap.set(key, idx);
    return idx;
  };

  const netMap = new Map<string, number>();
  const netNames: string[] = [];
  const internNet = (raw: string): number => {
    const clean = sanitizeText(raw, knownSecrets, knownPaths).trim();
    const existing = netMap.get(clean);
    if (existing !== undefined) return existing;
    const idx = netNames.length;
    netNames.push(clean);
    netMap.set(clean, idx);
    return idx;
  };

  const priorityNets = new Set<string>();
  const priorityDes = new Set<string>();
  for (const f of boardFindings) {
    for (const d of f.designators) priorityDes.add(d.toUpperCase());
    for (const n of f.nets) priorityNets.add(n);
  }

  const components: CompactBoardPayload['components'] = [];
  const seenDes = new Set<number>();
  for (const c of snap?.components ?? []) {
    const desClean = sanitizeText(c.designator, knownSecrets, knownPaths).trim();
    if (!desClean) continue;
    const dIdx = internDes(desClean);
    if (seenDes.has(dIdx)) continue;
    seenDes.add(dIdx);
    const pn = sanitizeText(c.partNumber || c.displayName || '', knownSecrets, knownPaths).trim();
    const val = sanitizeText(c.value || '', knownSecrets, knownPaths).trim();
    const fp = sanitizeText(c.footprint || '', knownSecrets, knownPaths).trim();
    const cls = sanitizeText(c.partClass || '', knownSecrets, knownPaths).trim();
    const cat = classifyComponentSection({
      designator: desClean,
      partClass: cls,
      partNumber: pn,
      displayName: sanitizeText(c.displayName || '', knownSecrets, knownPaths),
      value: val,
    });
    components.push([dIdx, pn, val, fp, cls, cat]);
  }

  const nets: CompactBoardPayload['nets'] = [];
  for (const net of snap?.nets ?? []) {
    const nameClean = sanitizeText(net.name, knownSecrets, knownPaths).trim();
    if (!nameClean) continue;
    const nIdx = internNet(nameClean);
    const kind = classifyNetKind(nameClean);
    const pins: Array<[number, string, string]> = [];
    for (const p of net.pins ?? []) {
      const pDes = sanitizeText(p.designator, knownSecrets, knownPaths).trim();
      if (!pDes) continue;
      const dIdx = internDes(pDes);
      if (!seenDes.has(dIdx)) {
        seenDes.add(dIdx);
        components.push([dIdx, '', '', '', '', classifyComponentSection({ designator: pDes })]);
      }
      pins.push([
        dIdx,
        sanitizeText(p.pinNumber, knownSecrets, knownPaths).trim(),
        sanitizeText(p.pinName, knownSecrets, knownPaths).trim(),
      ]);
    }
    nets.push([nIdx, kind, pins]);
  }

  // PCB Geometry projection with deterministic caps & priority retention
  const rawTraces = snap?.pcbTraceSegments ?? [];
  const rawPads = snap?.pcbPads ?? [];
  const rawVias = snap?.pcbVias ?? [];
  const rawCopper = snap?.pcbCopperAreas ?? [];
  const rawPcbComps = snap?.pcbComponents ?? [];

  const isImportantNet = (netName: string): boolean => {
    if (!netName) return false;
    return priorityNets.has(netName) || classifyNetKind(netName) !== 's';
  };

  const keptTraces = selectWithPriority(rawTraces, INTERACTIVE_HTML_LIMITS.maxTraces, (t) =>
    isImportantNet(t.net),
  );
  const keptPads = selectWithPriority(
    rawPads,
    INTERACTIVE_HTML_LIMITS.maxPads,
    (p) => priorityDes.has((p.designator || '').toUpperCase()) || isImportantNet(p.net),
  );
  const keptVias = selectWithPriority(rawVias, INTERACTIVE_HTML_LIMITS.maxVias, (v) =>
    isImportantNet(v.net),
  );
  const validCopper = rawCopper.filter((a) => Boolean(a.bboxMil));
  const keptCopper = selectWithPriority(validCopper, INTERACTIVE_HTML_LIMITS.maxCopper, (a) =>
    isImportantNet(a.net),
  );
  const keptPcbComps = selectWithPriority(rawPcbComps, INTERACTIVE_HTML_LIMITS.maxPcbComponents, (c) =>
    priorityDes.has((c.designator || '').toUpperCase()),
  );

  const traces: CompactBoardGeometry['traces'] = keptTraces.map((t) => [
    Math.trunc(t.layer || 1),
    round1(t.x1Mil),
    round1(t.y1Mil),
    round1(t.x2Mil),
    round1(t.y2Mil),
    round1(t.widthMil || 6),
    t.net ? internNet(t.net) : -1,
  ]);
  const pads: CompactBoardGeometry['pads'] = keptPads.map((p) => [
    Math.trunc(p.layer || 1),
    round1(p.xMil),
    round1(p.yMil),
    round1(p.padWidthMil ?? 24),
    round1(p.padHeightMil ?? 24),
    round1(p.drillMil ?? 0),
    p.designator ? internDes(p.designator) : -1,
    p.net ? internNet(p.net) : -1,
    sanitizeText(p.pinNumber || '', knownSecrets, knownPaths).trim(),
  ]);
  const vias: CompactBoardGeometry['vias'] = keptVias.map((v) => [
    round1(v.xMil),
    round1(v.yMil),
    round1(v.diameterMil || 24),
    round1(v.holeDiameterMil || 12),
    v.net ? internNet(v.net) : -1,
  ]);
  const copper: CompactBoardGeometry['copper'] = keptCopper.map((a) => {
    const bb = a.bboxMil!;
    return [
      Math.trunc(a.layer || 1),
      round1(bb.minX),
      round1(bb.minY),
      round1(bb.maxX),
      round1(bb.maxY),
      a.net ? internNet(a.net) : -1,
    ];
  });
  const pcbComps: CompactBoardGeometry['pcbComps'] = keptPcbComps.map((c) => [
    Math.trunc(c.layer || 1),
    round1(c.xMil),
    round1(c.yMil),
    c.designator ? internDes(c.designator) : -1,
  ]);

  const ob = snap?.pcbBoardOutlineMil;
  const outline: [number, number, number, number] | null =
    ob && Number.isFinite(ob.minX) && Number.isFinite(ob.maxX) && ob.maxX > ob.minX && ob.maxY > ob.minY
      ? [round1(ob.minX), round1(ob.minY), round1(ob.maxX), round1(ob.maxY)]
      : null;

  const hasPcb = Boolean(
    outline || traces.length > 0 || pads.length > 0 || vias.length > 0 || copper.length > 0 || pcbComps.length > 0,
  );
  const rawTotal = rawTraces.length + rawPads.length + rawVias.length + validCopper.length;
  const shownTotal = traces.length + pads.length + vias.length + copper.length;

  return {
    boardId,
    label,
    desNames,
    netNames,
    components,
    nets,
    pcb: {
      hasPcb,
      outline,
      traces,
      pads,
      vias,
      copper,
      pcbComps,
      truncation: {
        truncated: shownTotal < rawTotal,
        shownTotal,
        rawTotal,
        traces: [traces.length, rawTraces.length],
        pads: [pads.length, rawPads.length],
        vias: [vias.length, rawVias.length],
        copper: [copper.length, validCopper.length],
      },
    },
  };
}

function formatRatio(ratio: { n: number; d: number }): string {
  return ratio.d > 0 ? `${ratio.n}/${ratio.d}` : 'UNKNOWN';
}

const preflightTerms: Record<string, string> = {
  "离线局部直流/电路预检（非整板功能/实板硬件签核）": "Offline local DC and circuit preflight (no board-level functional or hardware sign-off)",
  "功能:": "Function:",
  "求解收敛仅代表所列工况，未验证功能为 UNKNOWN": "Convergence applies only to the listed cases. Unverified functionality remains UNKNOWN",
  "仅验证所列工况，功能未核实": "Only the listed cases were checked. Functionality remains unverified",
  "逐板结果见明细，收敛不代表功能通过": "See individual boards. Convergence does not establish functional correctness",
  "首版报告不内嵌直流波形图；如需交互查看直流/瞬态曲线，请在桌面端前往「电路仿真」实验室重新运行。": "This report omits DC plots. Rerun in the desktop Circuit Simulation lab to explore DC and transient curves.",
  "缺少原理图元件，无法预检": "No schematic components available for preflight",
  "没有可执行的局部直流工况": "No runnable local DC cases",
  "部分或全部工况求解失败": "One or more cases failed to solve",
  "预检求解不可用或中断": "Preflight solver unavailable or interrupted",
  "预检总时限已到，未运行": "Preflight timed out before execution",
  "预检总时限已到": "Preflight timed out",
  "单工况求解超时": "Case timed out",
  "缺少预检求解资源 simulationWorker.mjs，请安装完整发行包": "Missing simulationWorker.mjs. Install the complete distribution",
  "元件分类": "Parts classified",
  "非 NC 引脚有网": "Connected non-NC pins",
  "实际求解涉及元件": "Parts included in solutions",
  "工况收敛": "Cases converged",
  "成功/尝试": "Succeeded/attempted",
  "跳过": "Skipped",
  "拒绝": "Rejected",
  "执行错误": "Execution errors",
  "范围外": "Out of scope",
  "未运行": "Not run",
  "局部工况": "Local cases",
  "与跳过": "and skipped",
  "开关稳压器六步追踪（拓扑证据）": "Six-step switching regulator trace (topology evidence)",
  "电感": "Inductor",
  "反馈": "Feedback",
  "输入电容": "Input capacitor",
  "输出电容": "Output capacitor",
  "输出": "Output",
  "空网焊盘三类归因": "Unassigned pads by cause",
  "空网焊盘": "Unassigned pads",
  "未采集 PCB 焊盘（不得解读为零异常）": "PCB pads were not collected. Issues cannot be ruled out",
  "显式 NC": "Explicit NC",
  "仅 PCB 空网": "Unassigned on PCB only",
  "映射缺失": "Missing mapping",
  "仅支持 op/dc": "Only op/dc supported",
  "无附加负载": "No added load",
  "假设电源上升沿为 RC 时间常数的 0.1%，仅测充电时序，不推断门限": "Assumed supply rise time of 0.1% of the RC time constant. Charging time only, no threshold inference",
  "仅原图无源支路，不含芯片、传输线或协议验证": "Original passive branch only. ICs, transmission lines and protocols excluded",
  "隔离局部理想测试，未计区外器件": "Isolated ideal local test excluding external components",
  "假设 1 Hz–1 MHz 测量输入电流": "Assumed 1 Hz–1 MHz sweep for input current",
  "按标称时间尺度扫描频率": "Frequency sweep based on nominal time scale",
  "假设脉冲，按标称 RC 定时": "Assumed pulse with nominal RC timing",
  "假设输入 ±5% 扫描，仅检查固定比例传递，无稳压反馈": "Assumed ±5% input sweep, fixed ratio only, no regulation feedback",
  "假设输入 ": "Assumed input ",
  "（器件档案与变换方向可用区间中点）": " (midpoint of the valid range for the device profile and conversion direction)",
  "档案设定": "profile setting",
  "无附加电阻": "No added resistance",
  "仅理想导通平均双端口，按工作点固定变比，假设已使能；未模拟闭环、开关、限流、外部支路和寄生": "Ideal averaged conducting two-port with fixed operating-point ratio, assumed enabled. No feedback, switching, current limiting, external branches or parasitics",
  "静态工作点": "DC operating point",
  "仅隔离端口测试，区外连接与负载不参与": "Isolated port test excluding external connections and loads",
  "激励 ": "Stimulus ",
  " V 假设": " V assumed",
  " 原图 ": " original circuit ",
  "假设通用结模型": "Assumed generic junction model",
  "不验证击穿、浪涌、反向恢复或发光性能": "Breakdown, surge, reverse recovery and light output unverified",
  "正反扫，电流以流入激励源为正": "Forward and reverse sweeps. Positive current flows into the source",
  "通用 UART 端口帧等效，假设固件启用 115200、8N1、LSB 先发、3.3 V，50 Ω 输出、10 pF 输入，外接 100 Ω 回环夹具，采样阈值 0.25/0.75 VIO。隔离外部驱动，不推断板上已有回环、外设寄存器、固件、USB 或芯片功能": "Generic UART frame model assuming firmware enables 115200 baud, 8N1, LSB first, 3.3 V, 50 Ω output, 10 pF input, external 100 Ω loopback fixture and 0.25/0.75 VIO thresholds. External drivers isolated. No inference about onboard loopback, peripheral registers, firmware, USB or IC functionality",
  "局部诊断": "Local diagnostic",
  "端口灵敏度测试，": "Port sensitivity test, ",
  " 路，每脚假设 ": " channels, assumed per pin ",
  "、源阻 ": ", source resistance ",
  "、单端负载 ": ", single-ended load ",
  "、差分负载 ": ", differential load ",
  "，1 V 阶跃。无 IBIS、互连、协议或时序结论": ", 1 V step. No IBIS, interconnect, protocol or timing conclusions",
  "未标明来源的参数均为假设，未验证芯片内部或整板行为": "Unsourced parameters are assumptions. Internal IC and board behavior unverified",
  "假设 PHY 已正常供电，单端输出阻抗合计 ": "Assumed powered PHY, total single-ended output impedance ",
  "，外接每端 25 pF 和 15 kΩ，测 J/K 与双低电平，仅端口线态，无枚举、PD 或眼图合规结论": ", external 25 pF and 15 kΩ per pin. J/K and both-low line states only. No enumeration, PD or eye diagram compliance conclusions",
  "仅下拉电阻钳位电流，参考端取电阻接地端，不推断 MCU 采样状态": "Pull-down clamp current only, referenced to the grounded resistor terminal. MCU sampling state unknown",
  "局部端口测量，仅标称支路，负端为测试参考，不推断板上地或工作电压": "Local nominal branch measurement with negative terminal as reference. No inference about board ground or operating voltage",
  "测试源内阻假设 ": "Assumed source resistance ",
  "假设 ": "Assumed ",
  "直流扫描": "DC sweep",
  "按键两端接线明确，测试释放和闭合两个假设状态": "Switch terminals identified. Testing assumed open and closed states",
  "假设常开，触点 ": "Assumed normally open, contact resistance ",
  "，回线 ": ", return path ",
  "，上拉 ": ", pull-up ",
  "，测试方向为假设，仅局部通路，不含区外负载、抖动及协议": ", assumed direction. Local path only, excluding other loads, contact bounce and protocols",
  "板上并联支路": "Onboard parallel branch",
  "每触点假设 ": "Assumed resistance per contact ",
  "，仅选定一对引脚，仅板上支路": ", one selected pin pair, onboard branch only",
  "，仅选定一对引脚，外部负载 ": ", one selected pin pair, external load ",
  "未匹配可核验的端口模型、脚序及负载": "No verifiable port model, pin order and load matched",
  "需验证有源器件模型及负载": "Verify active device model and load",
  "参考地未知": "Unknown ground reference"
};
const preflightPattern = termPattern(preflightTerms);

function englishPreflightText(text: string) {
  return text.replace(preflightPattern, key => preflightTerms[key]);
}

function renderSsrPreflightSection(
  preflight: SimulationPreflight,
  locale?: InteractiveHtmlReportOptions['locale'],
  knownSecrets?: ReadonlyArray<string | undefined>,
  knownPaths?: ReadonlyArray<string | undefined>,
): string {
  const clean = (v: unknown) => sanitizeText(v, knownSecrets, knownPaths);
  const t = locale === 'en' ? englishPreflightText : (text: string) => text;
  const diagnostic = (value: unknown) => escapeHtml(t(clean(value)));
  const boardsHtml = preflight.boards
    .map((board) => {
      const { counts: c, coverage: v, emptyPads: pads } = board;
      const jobsHtml = board.jobs.length
        ? `<div class="pf-block"><div class="pf-sub">${t('局部工况')} (${board.jobs.length})</div><ul class="pf-list">${board.jobs
            .map((j) => {
              const val = j.result ? `${j.result.value} ${j.result.unit}` : j.reason || '';
              return `<li><code>${escapeHtml(clean(j.moduleId))}</code> · <code>${escapeHtml(clean(j.mode))}</code> · <code>${escapeHtml(clean(j.probe))}</code> · <strong>${escapeHtml(clean(j.state))}</strong>${val ? ` · ${diagnostic(val)}` : ''}${j.assumption ? ` <span class="pf-dim">(${diagnostic(j.assumption)})</span>` : ''}</li>`;
            })
            .join('')}</ul></div>`
        : '';

      const rejSkipItems = [
        ...board.rejected.map(
          (item) =>
            `<li><span class="pf-tag warn">${t('拒绝')} ${escapeHtml(clean(item.code || ''))}</span> <code>${escapeHtml(clean(item.moduleId))}</code> · ${diagnostic(item.reason)}</li>`,
        ),
        ...board.skipped.map(
          (item) =>
            `<li><span class="pf-tag">${t('跳过')}</span> <code>${escapeHtml(clean(item.moduleId))}</code> · ${diagnostic(item.reason)}</li>`,
        ),
      ];
      const rejSkipHtml = rejSkipItems.length
        ? `<div class="pf-block"><div class="pf-sub">${t('拒绝')} (${board.rejected.length}) ${t('与跳过')} (${board.skipped.length})</div><ul class="pf-list">${rejSkipItems.join('')}</ul></div>`
        : '';

      const tracesHtml = board.regulatorTraces.length
        ? `<div class="pf-block"><div class="pf-sub">${t('开关稳压器六步追踪（拓扑证据）')}</div>${board.regulatorTraces
            .map((trace) => {
              const stepsHtml = REGULATOR_STEP_ORDER.map((key) => {
                const step = trace.steps[key];
                const pins = step.candidates
                  .map((p) => `${clean(p.ref)}.${clean(p.pin)}=${clean(p.net || p.node)}`)
                  .join(', ');
                return `<li><strong>${escapeHtml(t(REGULATOR_STEP_LABELS[key]))}</strong>: <code>${escapeHtml(clean(step.result))}</code>${step.reason ? ` · ${diagnostic(step.reason)}` : ''}${pins ? ` · <code>${escapeHtml(pins)}</code>` : ''}</li>`;
              }).join('');
              return `<div class="pf-trace"><code>${escapeHtml(clean(trace.moduleId))}</code> [${escapeHtml(trace.refs.map(clean).join(', '))}]<ul class="pf-list">${stepsHtml}</ul></div>`;
            })
            .join('')}</div>`
        : '';

      const padsHtml = !pads.available
        ? `<div class="pf-block"><div class="pf-sub">${t('空网焊盘')}</div><div class="pf-dim">UNKNOWN · ${t('未采集 PCB 焊盘（不得解读为零异常）')}</div></div>`
        : `<div class="pf-block"><div class="pf-sub">${t('空网焊盘三类归因')}</div><ul class="pf-list">${EMPTY_PAD_GROUP_ORDER.map((groupKey) => {
            const label = EMPTY_PAD_GROUP_LABELS[groupKey];
            const count = pads.counts[groupKey] ?? 0;
            const groupItems = pads.items
              .filter((p) => p.reason === groupKey)
              .map((p) => `${clean(p.designator)}.${clean(p.pinNumber)}${p.schematicNet ? `(${clean(p.schematicNet)})` : ''}`)
              .join(', ');
            return `<li><strong>${escapeHtml(t(label))} (${escapeHtml(groupKey)})</strong>: ${count}${groupItems ? ` · <code>${escapeHtml(groupItems)}</code>` : ''}</li>`;
          }).join('')}</ul></div>`;

      return `<details class="pf-board" open>
  <summary><strong>${escapeHtml(clean(board.boardId))}</strong> · ${diagnostic(board.reason)}</summary>
  <div class="pf-stats">
    <span>${t('元件分类')} ${escapeHtml(formatRatio(v.classified))}</span>
    <span>${t('非 NC 引脚有网')} ${escapeHtml(formatRatio(v.connectedPins))}</span>
    <span>${t('实际求解涉及元件')} ${escapeHtml(formatRatio(v.solvedParts))}</span>
    <span>${t('工况收敛')} ${escapeHtml(formatRatio(v.converged))}</span>
    <span>${t('成功/尝试')} ${c.succeeded}/${c.attempted}</span>
    <span>${t('跳过')} ${c.skipped}</span>
    <span>${t('拒绝')} ${c.rejected}</span>
    <span>${t('执行错误')} ${c.errors}</span>
    <span>${t('范围外')} ${c.outOfScope}</span>
    <span>${t('未运行')} ${c.unattempted}</span>
  </div>
  ${jobsHtml}${rejSkipHtml}${tracesHtml}${padsHtml}
</details>`;
    })
    .join('\n');

  return `<section class="preflight" id="ow-preflight">
  <div class="pf-head">
    <strong>${diagnostic(preflight.scope)}</strong>
    <span class="pf-tag">${t('功能:')} ${escapeHtml(clean(preflight.status))}</span>
  </div>
  <div class="pf-note">${escapeHtml(t(SIM_PREFLIGHT_BOUNDARY_NOTE))} · ${diagnostic(preflight.reason)}</div>
  <div class="pf-dim">${t('首版报告不内嵌直流波形图；如需交互查看直流/瞬态曲线，请在桌面端前往「电路仿真」实验室重新运行。')}</div>
  ${boardsHtml}
</section>`;
}

function buildReportPayload(
  report: ScanReportData,
  options?: InteractiveHtmlReportOptions,
): EmbeddedReportPayload {
  const knownSecrets = options?.knownSecrets;
  const knownPaths = options?.knownPaths;
  const clean = (v: unknown) => sanitizeText(v, knownSecrets, knownPaths);
  const cleanArr = (arr: ReadonlyArray<unknown> | undefined | null) =>
    sanitizeStringArray(arr, knownSecrets, knownPaths);
  const proj = report.project;
  const cov: AuditCoverage | undefined = report.coverage;

  const projectName = extractSafeBasename(proj.name, 'OhmWatch-Project', knownSecrets);
  const offline =
    report.mode === 'offline-readonly' ||
    proj.nativeDrcExecuted === false ||
    (proj.netlistSource === 'epro2_schema' && Boolean(proj.schDrcDegraded));
  const schDrc =
    proj.schDocumentState === 'not_available'
      ? 'NOT_APPLICABLE'
      : offline
        ? 'NOT_RUN'
        : schematicDrcLabel(proj);

  const computedReview: ReviewStatus | null = options?.legacyReviewStatusMissing
    ? null
    : options?.reviewStatus !== undefined
      ? options.reviewStatus
      : assessReviewStatus(proj, report.findings, cov);

  const reviewState = computedReview ? computedReview.state : 'LEGACY_MISSING';
  const reviewLabel = computedReview
    ? REVIEW_LABELS[computedReview.state]
    : '历史记录缺少审查状态，请复扫';

  // Build board list with strict boardId isolation
  const rawSnap = options?.snapshot ?? null;
  const defaultBoardId = clean(rawSnap?.boardId || proj.boardName || projectName || 'main') || 'main';
  const rawBoards: Array<{ boardId: string; label: string; snap?: InteractiveHtmlSnapshotBoard }> =
    rawSnap?.boards && rawSnap.boards.length > 0
      ? rawSnap.boards.map((b, idx) => {
          const bid = clean(b.boardId || b.boardName || `board-${idx + 1}`) || `board-${idx + 1}`;
          const lbl = clean(b.boardName || b.boardId || `子板 ${idx + 1}`) || bid;
          return { boardId: bid, label: lbl, snap: b };
        })
      : [{ boardId: defaultBoardId, label: clean(rawSnap?.boardName || proj.boardName || projectName || '主控板'), snap: rawSnap ?? undefined }];

  const validBoardIds = new Set(rawBoards.map((b) => b.boardId));
  const singleBoardId = rawBoards.length === 1 ? rawBoards[0].boardId : '';

  const usedFindingIds = new Set<string>();
  const findings: SanitizedFindingPayload[] = report.findings.map((f, idx) => {
    const rawBoardId = clean(f.boardId || '').trim();
    const resolvedBoardId =
      rawBoardId && validBoardIds.has(rawBoardId)
        ? rawBoardId
        : rawBoardId || singleBoardId;
    const pcbRegion =
      f.pcbRegion && typeof f.pcbRegion === 'object'
        ? {
            x: round1(f.pcbRegion.x),
            y: round1(f.pcbRegion.y),
            ...(f.pcbRegion.layer ? { layer: clean(f.pcbRegion.layer) } : {}),
          }
        : typeof f.pcbRegion === 'string' && f.pcbRegion.trim()
          ? clean(f.pcbRegion)
          : undefined;
    const baseFindingId =
      clean(f.findingKey || '') ||
      `${clean(f.ruleId)}|${resolvedBoardId}|${idx}`;
    let findingId = usedFindingIds.has(baseFindingId) ? `${baseFindingId}#${idx}` : baseFindingId;
    for (let suffix = 1; usedFindingIds.has(findingId); suffix += 1) {
      findingId = `${baseFindingId}#${idx}_${suffix}`;
    }
    usedFindingIds.add(findingId);
    return {
      id: findingId,
      idx: idx + 1,
      boardId: resolvedBoardId,
      ruleId: clean(f.ruleId),
      severity: clean(f.severity || 'medium').toLowerCase(),
      stage: inferFindingStage(f),
      conclusion: (f.conclusion as CheckConclusion | undefined) ?? 'UNKNOWN',
      authority: clean(f.authority || ''),
      ...(f.waiverStatus === 'stale' ? { waiverStatus: 'stale' as const } : {}),
      title: clean(f.title),
      evidence: clean(f.evidence),
      suggestion: clean(f.suggestion),
      ...(f.assumptions ? { assumptions: clean(f.assumptions) } : {}),
      ...(f.manualCheckStep ? { manualCheckStep: clean(f.manualCheckStep) } : {}),
      designators: cleanArr(f.designators),
      nets: cleanArr(f.nets),
      relatedParts: cleanArr(f.relatedParts),
      objectTypes: cleanArr(f.objectTypes),
      ...(pcbRegion !== undefined ? { pcbRegion } : {}),
      gerberLayers: cleanArr(f.gerberLayers),
      datasheetUrl: sanitizeUrlForReport(f.datasheetUrl, knownSecrets),
      autoFixable: Boolean(f.autoFixable),
    };
  });

  const boards: CompactBoardPayload[] = rawBoards.map((rb) => {
    const scopedFindings =
      rawBoards.length === 1
        ? findings
        : findings.filter((f) => f.boardId === rb.boardId);
    return buildCompactBoard(rb.snap, rb.boardId, rb.label, scopedFindings, knownSecrets, knownPaths);
  });

  // Stages summary
  const stageMap = cov?.stageSummaries as Record<ReviewStage, StageExecutionSummary> | undefined;
  const stages = STAGES_ORDER.map((st) => {
    const s = stageMap?.[st];
    const fCount = s
      ? s.findingsCount ?? (s as unknown as { findingCount?: number }).findingCount ?? 0
      : findings.filter((f) => f.stage === st).length;
    return {
      stage: st,
      runState: clean(s?.runState || 'NOT_RUN'),
      conclusion: clean(s?.conclusion || 'UNKNOWN'),
      findingsCount: fCount,
      note: clean(s?.errorMessage || s?.staleReason || s?.coverageNote || ''),
    };
  });

  // 5-state rule matrix
  const conclusions: Record<CheckConclusion, number> = {
    PASS: 0,
    FAIL: 0,
    RISK: 0,
    UNKNOWN: 0,
    NOT_APPLICABLE: 0,
  };
  const execution = { NOT_RUN: 0, UNSUPPORTED: 0 };
  const ruleRows: EmbeddedReportPayload['ruleSummary']['rows'] = [];
  for (const row of (cov?.ruleEvaluations ?? []) as RuleEvaluationRecord[]) {
    if (row.runState === 'UNSUPPORTED') execution.UNSUPPORTED += 1;
    else if (row.runState === 'NOT_RUN' || row.conclusion === 'NOT_RUN') execution.NOT_RUN += 1;
    else {
      const c = (row.conclusion ?? 'UNKNOWN') as CheckConclusion;
      if (c in conclusions) conclusions[c] += 1;
      else conclusions.UNKNOWN += 1;
    }
    ruleRows.push({
      ruleId: clean(row.ruleId),
      stage: clean(row.stage || inferFindingStage({ ruleId: row.ruleId } as AuditFinding)),
      authority: clean(row.authority || ''),
      lifecycle: clean(row.lifecycle || 'ACTIVE'),
      runState: clean(row.runState || 'COMPLETED'),
      conclusion: clean(row.conclusion || 'UNKNOWN'),
      counts: {
        PASS: row.counts?.PASS ?? 0,
        FAIL: row.counts?.FAIL ?? 0,
        RISK: row.counts?.RISK ?? 0,
        UNKNOWN: row.counts?.UNKNOWN ?? 0,
        NOT_APPLICABLE: row.counts?.NOT_APPLICABLE ?? 0,
      },
    });
  }

  // Waivers
  const waivers: EmbeddedReportPayload['waivers'] = (cov?.waivedFindings ?? []).map((w) => {
    const subject = [
      w.boardId ? clean(w.boardId) : '',
      ...cleanArr(w.designators),
      ...cleanArr(w.nets),
    ]
      .filter(Boolean)
      .join(', ') || clean(w.waiver?.target || '');
    const orig = [
      w.originalSeverity ? clean(w.originalSeverity).toUpperCase() : '',
      w.originalAuthority ? clean(w.originalAuthority) : '',
      w.originalConclusion ? clean(w.originalConclusion) : '',
    ]
      .filter(Boolean)
      .join(' / ');
    return {
      boardId: clean(w.boardId || singleBoardId),
      ruleId: clean(w.ruleId || ''),
      title: clean(w.title || ''),
      original: orig || '-',
      subject: subject || '-',
      reason: clean(w.waiver?.reason || ''),
      approvedBy: clean(w.waiver?.approvedBy || ''),
    };
  });

  // Coverage
  const dc = cov?.deviceCoverage;
  const coverage: EmbeddedReportPayload['coverage'] = {
    netlistUnavailable: Boolean(cov?.netlistUnavailable),
    unknownRailNets: cleanArr(cov?.unknownRailNets),
    unknownSupplySpecs: cleanArr(cov?.unknownSupplySpecs),
    unknownCapRated: cleanArr(cov?.unknownCapRated),
    unknownMinVoltage: cleanArr(cov?.unknownMinVoltage),
    missingOperatingConditions: cleanArr(cov?.missingOperatingConditions),
    datasheetLoadWarnings: cleanArr(cov?.datasheetLoadWarnings),
    ...(dc
      ? {
          deviceCoverage: {
            totalActiveIcs: dc.totalActiveIcs,
            matched:
              dc.matchedBuiltinVerified +
              (dc.matchedBuiltinCited ?? 0) +
              dc.matchedProjectApproved +
              dc.matchedUserLibrary,
            unmatched: dc.unmatched,
            unknownParts: cleanArr(dc.unknownParts),
          },
        }
      : {}),
    uncoveredIcs: (report.uncoveredIcs ?? []).map((g) => ({
      designator: clean(g.designator),
      partNumber: clean(g.partNumber),
      footprint: clean(g.footprint || '-'),
      pinCount: g.pinCount,
      suggestedFileName: extractSafeBasename(g.suggestedFileName, clean(g.suggestedFileName), knownSecrets),
    })),
    engineeringResults: (cov?.engineeringResults ?? [])
      .filter((r) => r.conclusion !== 'NOT_RUN')
      .map((r) => ({
        ruleId: clean(r.ruleId),
        ruleVersion: clean(r.ruleVersion),
        conclusion: clean(r.conclusion),
        ...(r.disposition ? { disposition: clean(r.disposition) } : {}),
        subject: [
          clean(r.boardName || r.boardId || ''),
          ...cleanArr(r.designators),
          ...cleanArr(r.nets),
        ]
          .filter(Boolean)
          .join(' / '),
        detail: clean(r.detail),
        source: clean(r.source),
      })),
  };

  // AI review (strict allowlist: never include toolCalls raw arguments)
  const aiReview: EmbeddedReportPayload['aiReview'] = report.aiReview
    ? {
        aiExecuted: Boolean(report.aiReview.telemetry?.aiExecuted),
        totalTokensUsed: Number(report.aiReview.telemetry?.totalTokensUsed ?? 0),
        toolCallCount: Number(report.aiReview.telemetry?.toolCallCount ?? 0),
        warnings: cleanArr(report.aiReview.warnings),
        findings: (report.aiReview.findings ?? [])
          .filter((x) => x.verificationStatus !== 'REJECTED')
          .map((f) => ({
            verificationStatus: clean(f.verificationStatus),
            title: clean(f.title),
            designators: cleanArr(f.designators),
            verificationBasis: cleanArr(f.verificationBasis),
            recommendedVerification: clean(f.recommendedVerification),
          })),
        crossReviewNotes: (report.aiReview.crossReviewNotes ?? []).map((n) => ({
          ruleId: clean(n.ruleId),
          assessment: clean(n.assessment),
          rationale: clean(n.rationale),
        })),
      }
    : undefined;

  const policyFile = report.activePolicy?.policyPath
    ? extractSafeBasename(report.activePolicy.policyPath, 'policy.json', knownSecrets)
    : '';
  const presetName = clean(
    options?.presetName ||
      report.activePolicy?.presetName ||
      report.activePolicy?.policy?.preset ||
      'default',
  );
  const stageHashes = cov?.stageHashes
    ? Object.fromEntries(
        Object.entries(cov.stageHashes)
          .filter(([, v]) => typeof v === 'string' && v.trim())
          .map(([k, v]) => [k, clean(v).slice(0, 12)]),
      )
    : undefined;

  // Build sanitized 3-stage bring-up checklist payload (strictly per-board isolated)
  const rawBringupPlan = buildBringupPlan({
    snapshot: rawSnap,
    findings: report.findings,
    derivedRails: cov?.derivedRails,
    policy: report.activePolicy?.policy,
    projectName,
    sourceHash: options?.sourceHash,
  });

  const findingIdByKey = new Map<string, string>();
  const findingIdByRuleBoard = new Map<string, string>();
  for (const sf of findings) {
    findingIdByKey.set(sf.id, sf.id);
    const rbKey = `${sf.ruleId}|${sf.boardId}`;
    if (!findingIdByRuleBoard.has(rbKey)) findingIdByRuleBoard.set(rbKey, sf.id);
    if (!findingIdByRuleBoard.has(`${sf.ruleId}|`)) findingIdByRuleBoard.set(`${sf.ruleId}|`, sf.id);
  }

  const sanitizeFaultTree = (
    ft: BringupFaultTreeResult,
    boardIdForLookup: string,
  ): SanitizedBringupFaultPayload => ({
    faultMode: clean(ft.faultMode),
    headline: clean(ft.headline),
    relatedFindings: ft.relatedFindings.map((rf) => {
      const cleanedKey = clean(rf.findingKey);
      const resolvedId =
        findingIdByKey.get(cleanedKey) ??
        findingIdByRuleBoard.get(`${clean(rf.ruleId)}|${boardIdForLookup}`) ??
        findingIdByRuleBoard.get(`${clean(rf.ruleId)}|`) ??
        cleanedKey;
      return {
        findingId: resolvedId,
        ruleId: clean(rf.ruleId),
        severity: clean(rf.severity),
        title: clean(rf.title),
        evidence: clean(rf.evidence),
        suggestion: clean(rf.suggestion),
        designators: cleanArr(rf.designators),
      };
    }),
    steps: ft.steps.map((st) => ({
      step: st.step,
      title: clean(st.title),
      action: clean(st.action),
      involvedDesignators: cleanArr(st.involvedDesignators),
    })),
  });

  const bringup: SanitizedBringupBoardPayload[] = rawBringupPlan.boards.map((bp, idx) => {
    const matchedBoardId = boards[idx]?.boardId ?? clean(bp.boardId);
    const mapPad = (p: NonNullable<BringupCheckItem['bestPad']>): SanitizedBringupPadPayload => ({
      designator: clean(p.designator),
      pinNumber: clean(p.pinNumber),
      net: clean(p.net),
      categoryLabel: clean(p.categoryLabel),
      coordinateStatus: p.coordinateStatus,
      layerLabel: clean(p.layerLabel),
      xMm: p.xMm,
      yMm: p.yMm,
      ...(p.probeWarning ? { probeWarning: clean(p.probeWarning) } : {}),
      reason: clean(p.reason),
    });

    return {
      boardId: matchedBoardId,
      boardName: clean(bp.boardName),
      status: bp.status,
      ...(bp.statusReason ? { statusReason: clean(bp.statusReason) } : {}),
      coordinateStatus: bp.coordinateStatus,
      topologySource: clean(bp.topologySource),
      coverageWarnings: cleanArr(bp.coverageWarnings),
      topologyWarnings: cleanArr(bp.topologyWarnings),
      items: bp.items.map((item) => {
        const faultTrees: Record<string, SanitizedBringupFaultPayload> = {};
        if (item.kind === 'rail_voltage_check') {
          faultTrees.rail_zero_volt = sanitizeFaultTree(
            lookupBringupFaultTree(bp, item, { measuredValue: 0 }),
            matchedBoardId,
          );
          if (typeof item.thresholds.min === 'number') {
            faultTrees.rail_undervoltage = sanitizeFaultTree(
              lookupBringupFaultTree(bp, item, { measuredValue: Math.max(0.2, item.thresholds.min * 0.6) }),
              matchedBoardId,
            );
          }
          if (typeof item.thresholds.max === 'number') {
            faultTrees.rail_overvoltage = sanitizeFaultTree(
              lookupBringupFaultTree(bp, item, { measuredValue: item.thresholds.max * 1.4 }),
              matchedBoardId,
            );
          }
        } else {
          const ft = lookupBringupFaultTree(bp, item, { manualStatus: 'FAIL' });
          faultTrees[ft.faultMode] = sanitizeFaultTree(ft, matchedBoardId);
        }

        return {
          id: clean(item.id),
          boardId: matchedBoardId,
          stage: item.stage,
          order: item.order,
          kind: clean(item.kind),
          title: clean(item.title),
          ...(item.subtitle ? { subtitle: clean(item.subtitle) } : {}),
          ...(item.net ? { net: clean(item.net) } : {}),
          ...(item.referenceNet ? { referenceNet: clean(item.referenceNet) } : {}),
          designators: cleanArr(item.designators),
          targetStatus: item.targetStatus,
          targetSummary: clean(item.targetSummary),
          thresholds: {
            ...item.thresholds,
            ...(item.thresholds.toleranceBasis
              ? { toleranceBasis: clean(item.thresholds.toleranceBasis) }
              : {}),
          },
          ...(item.isLowResistanceCoreRail ? { isLowResistanceCoreRail: true } : {}),
          ...(item.lowResistanceWarning
            ? { lowResistanceWarning: clean(item.lowResistanceWarning) }
            : {}),
          ...(item.currentLimitAdvice
            ? { currentLimitAdvice: clean(item.currentLimitAdvice) }
            : {}),
          cautionNotes: cleanArr(item.cautionNotes),
          coordinateStatus: item.coordinateStatus,
          bestPad: item.bestPad ? mapPad(item.bestPad) : null,
          recommendedPads: item.recommendedPads.map(mapPad),
          faultTrees,
        };
      }),
    };
  });

  return {
    schemaVersion: '1b-1',
    meta: {
      tool: clean(report.tool || 'OhmWatch'),
      version: clean(report.version || '1.3.1'),
      mode: clean(report.mode || 'offline-readonly'),
      projectName,
      capturedAt: clean(proj.capturedAt || ''),
      sourceHash: clean(options?.sourceHash || '').slice(0, 16),
      presetName,
      policySource: clean(report.activePolicy?.source || 'default'),
      policyFile,
      componentCount: proj.componentCount || boards.reduce((sum, b) => sum + b.components.length, 0),
      netCount: proj.netCount || boards.reduce((sum, b) => sum + b.nets.length, 0),
      netlistSource: clean(proj.netlistSource || 'unknown'),
      schDrcLabel: schDrc,
      schDrcItemCount: proj.schDrcItemCount ?? 0,
      pcbDrcState: clean(proj.pcbDrcState === 'skipped' ? 'NOT_RUN' : proj.pcbDrcState || 'UNKNOWN'),
      pcbDrcCount: proj.pcbDrcCount ?? 0,
      formatValidationProblems: proj.formatValidationProblems ?? 0,
      offline,
    },
    review: {
      state: reviewState,
      label: reviewLabel,
      collectionIssues: cleanArr(computedReview?.collectionIssues),
      evidenceGaps: cleanArr(computedReview?.evidenceGaps),
      waivedCount: computedReview?.waivedCount ?? waivers.length,
      ...(cov?.overallReleaseVerdict
        ? {
            overallReleaseVerdict: {
              status: clean(cov.overallReleaseVerdict.status),
              message: clean(cov.overallReleaseVerdict.message),
              blockingStages: cleanArr(cov.overallReleaseVerdict.blockingStages),
              unverifiedStages: cleanArr(cov.overallReleaseVerdict.unverifiedStages),
            },
          }
        : {}),
      ...(cov?.provenance
        ? {
            provenance: {
              parserVersion: clean(cov.provenance.parserVersion),
              ...(cov.provenance.fabProfileId ? { fabProfileId: clean(cov.provenance.fabProfileId) } : {}),
              ...(cov.provenance.fabProfileVersion ? { fabProfileVersion: clean(cov.provenance.fabProfileVersion) } : {}),
              ...(cov.provenance.gerberExportTrust ? { gerberExportTrust: clean(cov.provenance.gerberExportTrust) } : {}),
              ...(cov.provenance.provenanceNote ? { provenanceNote: clean(cov.provenance.provenanceNote) } : {}),
            },
          }
        : {}),
      ...(stageHashes && Object.keys(stageHashes).length > 0 ? { stageHashes } : {}),
    },
    stages,
    ruleSummary: {
      conclusions,
      execution,
      rows: ruleRows,
    },
    coverage,
    waivers,
    ...(aiReview ? { aiReview } : {}),
    boards,
    findings,
    bringup,
    hasPreflight: Boolean(report.simulationPreflight),
  };
}

function findingImpact(f: SanitizedFindingPayload, en: boolean) {
  const t = (zh: string, english: string) => en ? english : zh;
  if (f.conclusion === 'UNKNOWN') return t('现有证据不足，直接改板可能误改。请先核实下方条件。', 'The evidence is incomplete. Verify the conditions below before changing the board.');
  switch (f.ruleId) {
    case 'ELEC-LED-CURRENT-LIMIT': return t('如果驱动器不限流，LED 电流可能过大而损坏。', 'Without current limiting, excess current may damage the LED.');
    case 'DS-STM32-BOOT0-FLOAT': return t('上电时可能选错启动模式，程序无法运行。', 'The MCU may boot into the wrong mode and skip your program.');
    case 'DS-CH340-V3-DECOUPLE': return t('供电波动可能使 USB 串口连接不稳定。', 'Supply noise may interrupt the USB serial link.');
    case 'DS-LDO-INPUT-CAP-INSUFFICIENT':
    case 'PCB-DECOUPLING-LOOP-DISTANCE': return t('负载突然变化时，芯片附近的电压可能不稳。', 'A sudden load change may disturb the supply at the chip.');
    case 'PROTO-I2C-MISSING-PULLUP': return t('没有上拉时，总线可能回不到高电平，器件无法通信。', 'Without a pull-up, the bus may fail to return high and communication can stall.');
    case 'PCB-HIGH-SPEED-RETURN-PATH': return t('回流绕远可能增加干扰，需结合实际地平面确认。', 'A longer return path may increase interference. Check the ground plane.');
    case 'SYNC-SCH-PCB-COMPONENT': return t('实物可能少装、多装或无法装上设计中的器件。', 'Parts may be missing, unexpected or incompatible with the footprint.');
    case 'PCB-DIFF-PAIR-LENGTH-MISMATCH': return t('两路信号到达时间可能不同，影响高速通信。', 'The two signals may arrive at different times and disrupt fast links.');
    case 'DFM-JLCPCB-SMT-EXTENDED': return t('扩展库可能增加贴装费。可比较同规格基础库报价。', 'Extended parts may add assembly fees. Compare equivalent basic parts.');
    default: return f.conclusion === 'FAIL'
      ? t('当前设计未满足这条检查要求，投板前需修复或确认例外依据。', 'This check failed. Correct the issue or document an exception before fabrication.')
      : t('请结合实际工况核对下方证据，确认是否影响你的设计。', 'Check the evidence against actual operating conditions to assess the impact.');
  }
}

function renderSsrFindingCard(f: SanitizedFindingPayload, showBoard: boolean, en: boolean): string {
  const t = (zh: string, english: string) => en ? english : zh;
  const sevLabel = en ? f.severity : SEVERITY_LABELS[f.severity] ?? f.severity;
  const chips = [
    ...f.designators.map(
      (d) => `<button type="button" class="chip dev" data-focus-des="${escapeHtml(d)}">${escapeHtml(d)}</button>`,
    ),
    ...f.nets.map(
      (n) => `<button type="button" class="chip net" data-focus-net="${escapeHtml(n)}">${escapeHtml(n)}</button>`,
    ),
  ].join('');
  const searchHay = escapeHtml(
    `${f.ruleId} ${f.title} ${f.evidence} ${f.designators.join(' ')} ${f.nets.join(' ')} ${f.boardId}`.toLowerCase(),
  );
  return `<article class="card" data-fid="${escapeHtml(f.id)}" data-board="${escapeHtml(f.boardId)}" data-sev="${escapeHtml(f.severity)}" data-stage="${escapeHtml(f.stage)}" data-conc="${escapeHtml(f.conclusion)}" data-stale="${f.waiverStatus === 'stale' ? '1' : '0'}" data-search="${searchHay}">
  <header class="card-head">
    <label class="chk-wrap" title="${t('标记已人工复核', 'Mark as reviewed')}"><input type="checkbox" class="ow-chk" data-fid="${escapeHtml(f.id)}" />${t('已核验','Verified')}</label>
    <label class="chk-wrap"><input type="checkbox" class="ow-plan" data-fid="${escapeHtml(f.id)}" />${t('计划修','Planned')}</label>
    <span class="badge ${escapeHtml(f.severity)}">${escapeHtml(sevLabel)}</span>
    <span class="pill stage">${escapeHtml(f.stage)}</span>
    <span class="pill conc-${escapeHtml(f.conclusion.toLowerCase())}">${escapeHtml(f.conclusion)}</span>
    ${f.authority ? `<span class="pill auth">${escapeHtml(f.authority)}</span>` : ''}
    ${showBoard && f.boardId ? `<span class="pill board">${escapeHtml(f.boardId)}</span>` : ''}
    ${f.waiverStatus === 'stale' ? `<span class="pill warn">${t('豁免失效', 'Stale waiver')}</span>` : ''}
    <button type="button" class="title" title="${escapeHtml(f.title)}">${f.idx}. ${escapeHtml(f.title)}</button>
    <button type="button" class="btn ow-ai">${t('复制 AI 问诊包','Copy AI brief')}</button>
  </header>
  <div class="card-body">
    <p class="ev"><strong>${t('不修会怎样','Impact')} · </strong>${escapeHtml(findingImpact(f, en))}</p>
    <div class="chips"><strong>${t('证据定位','Evidence')}</strong>${chips}</div>
    <p class="ev">${escapeHtml(f.evidence || t('缺少证据，请人工核对。','Evidence missing. Verify manually.'))}</p>
    <div class="sug"><strong>${t('具体怎么改','Next step')} · </strong>${escapeHtml(f.suggestion || t('对照原理图和器件规格核实，修改后重新扫描。','Check the schematic and part specifications, then rescan after edits.'))}</div>
    ${f.assumptions ? `<div class="note-line"><strong>${t('适用前提：', 'Assumptions: ')}</strong>${escapeHtml(f.assumptions)}</div>` : ''}
    ${f.manualCheckStep ? `<div class="note-line"><strong>${t('人工复核：', 'Manual check: ')}</strong>${escapeHtml(f.manualCheckStep)}</div>` : ''}
    <div class="meta-row">
      <code>${escapeHtml(f.ruleId)}</code>
      ${f.datasheetUrl ? `<a href="${escapeHtml(f.datasheetUrl)}" target="_blank" rel="noopener noreferrer">查看原厂 Datasheet →</a>` : ''}
    </div>
  </div>
</article>`;
}

// Translate planner prose only. Designators, coordinates and thresholds stay in the original model.
const bringupTerms: Record<string, string> = {
  '频率未标注（示波器 10x 探头核对起振，录入后判 MANUAL）': 'Frequency unknown. Check oscillation with a 10x probe and review the reading manually (MANUAL).',
  '元件未标注标称频率': 'Nominal frequency unspecified',
  '当前快照缺少 PCB 焊盘坐标数据，所有测点坐标诚实标注为 UNKNOWN，仅提供原理图推荐位号与引脚。': 'No PCB pad coordinates. All probe locations are UNKNOWN. Only schematic references and pins are available.',
  '无 PCB 坐标（仅原理图位号）': 'no PCB coordinates (schematic reference only)',
  '电源输入级轨': 'Input rail',
  '目标电压未指定（录入后判 MANUAL 人工复核）': 'No target voltage (MANUAL review after entry)',
  '未知标称电压（缺少规格书或工况声明，录入实测后仅记 MANUAL 人工复核）': 'Nominal voltage unknown without specifications or operating conditions. Review measurements manually.',
  '拓扑第': 'Stage',
  '级（输入源轨）：实验室可调电源先设输出 目标输入电压、限流': ' (input rail): Set the bench supply to the target voltage and limit current to',
  '后上电，观察无恒流保护（CC）与异常发热再测压。': 'before power-up. Check for current limiting and abnormal heat before measuring.',
  '该轨缺少明确目标电压与容差定义，录入实测电压后系统将诚实标注为 MANUAL（人工复核），不会瞎判 PASS/FAIL。': 'Target voltage or tolerance missing. Measurements require MANUAL review.',
  'CC 证据不足，先核实端口角色、脚映射及装配，暂不改动端接。': 'Insufficient CC evidence. Verify port role, pin mapping and fitted parts before changing termination.',
  '小封装阻容': 'Small passives',
  '小封装无源器件': 'Small passive',
  '请用尖头表笔轻触': 'Touch gently with a fine probe',
  "断电外观与极性/焊接目检": "Power-off visual, polarity and solder inspection",
  "上电前先目视排查连锡、极性反接、漏贴与高危静态告警": "Before applying power, check for bridges, reversed polarity, missing parts and high-risk findings.",
  "无连锡、无极性反接、无明显焊接缺陷（人工勾选）": "No solder bridges, reversed polarity or visible solder defects (manual check)",
  "确认所有极性器件（二极管、钽/电解电容、IC 一脚方向、电源接口）与丝印极性一致，无连锡/立碑/错料。": "Check diodes, tantalum and electrolytic capacitors, IC pin 1 and power connectors against the silkscreen. Check for bridges, tombstoning and incorrect parts.",
  "参考地待确认": "Reference ground unverified",
  "请核实同域回流路径和地焊盘，确认前禁止接线或上电。": "Verify the return path and ground pad in the same domain before connecting or powering the board.",
  "缺少唯一同域去耦回路或可定位参考地焊盘，待确认。": "has no unique local decoupling loop or identifiable ground pad. Verify the return path.",
  "蜂鸣档无长鸣且对地阻值 >= 10Ω（< 10Ω 判 FAIL 短路）": "No sustained beep and resistance to ground ≥ 10Ω (below 10Ω is a short, FAIL)",
  "常规电源轨断电防短路阈值 (>=10Ω)": "Power-off short check on a standard rail (≥ 10Ω)",
  "常规电源轨": "Standard rail",
  "蜂鸣档/电阻档核对无短路": "Check continuity or resistance for shorts",
  "大封装阻容/无源": "Large passive",
  "大封装无源器件": "Large passive",
  "顶层 Top": "Top",
  "底层 Bottom": "Bottom",
  "通孔 Multi-Layer": "Through-hole",
  "，焊盘 ": ", pad ",
  "，焊盘宽大易测": ", large pad for easy probing",
  "排针/连接器": "Header / connector",
  "，便于表笔/鳄鱼夹接触": ", accessible with a probe or clip",
  "坐标 UNKNOWN": "Coordinates UNKNOWN",
  "尚未录入实测数据": "No measurement recorded",
  "尚未录入实测电压": "No voltage recorded",
  "尚未录入实测结果": "No result recorded",
  "电压未知": "Unknown voltage",
  "轨压点测": "rail voltage check",
  "上游 ": "Upstream ",
  "（参考地 ": " (ground ",
  "经验参考 ±5%（由网络名推断，未查器件手册容差）": "Approximate ±5% from net name. Datasheet tolerance unverified.",
  "策略工况声明": "Policy operating conditions",
  "晶振/时钟": "Crystal / clock",
  "起振核对": "startup check",
  "信号网络": "Signal nets",
  "负载电容": "load capacitors",
  "示波器 10x 探头测得频率约": "10× oscilloscope probe, stable waveform near",
  "（±5%）且波形稳定": " (±5%)",
  "测量无源晶振必须使用示波器 10x 探头轻触输出端（XTAL_OUT），1x 探头电容易压停起振。": "Lightly touch XTAL_OUT with a 10× probe. A 1× probe may stop oscillation.",
  "晶振标称频率粗测窗口 ±5%（精确频偏需频率计）": "Approximate frequency window ±5%. Use a counter for precision.",
  "复位链路": "Reset",
  "启动/调试引脚": "Boot / debug pin",
  "电平核对": "level check",
  "上拉电阻 ": "Pull-up ",
  "释放态高电平 ": "Released high level ",
  "（上拉至 ": " (pulled up to ",
  "确认复位按键未卡死、RC 延时正常且未持续拉低主控复位脚。": "Check for a stuck reset button, incorrect RC delay or reset held low.",
  "关联器件：": "Related parts: ",
  "未确定有效电平极性或上拉供电轨（实测后人工确认 MANUAL）": "Active polarity or pull-up rail unknown. Review manually after measurement (MANUAL).",
  "确认启动模式引脚（如 BOOT0）或 SWD/JTAG 调试接口电平未被异常拉偏或短路。": "Check boot straps (e.g. BOOT0) and SWD/JTAG for incorrect bias or shorts.",
  "极性/目标电平未声明": "Polarity / target level unspecified",
  "I2C 总线": "I2C bus",
  "空闲电平核对": "idle level check",
  "未检测到本板上拉电阻（需核对是否外置上拉或漏贴）": "No on-board pull-up found. Check for external or missing resistors.",
  "缺少明确本板上拉轨电压（录入实测电压后判 MANUAL 人工复核）": "Unknown pull-up voltage. Record the reading for manual review (MANUAL).",
  "未确认本板有效上拉电阻，若测得总线悬空或 0V 请优先检查上拉电阻与从设备拉死问题。": "Pull-ups unverified. If floating or at 0V, check pull-ups and devices holding the bus low.",
  "USB 接口": "USB port",
  "核实此端口角色、独立 CC 路径和数据脚极性": "Check port role, independent CC paths and data polarity",
  "按端口角色和控制器手册确认 CC 接法，复核适用的数据通路": "Verify CC wiring against the port role and controller datasheet. Check applicable data paths.",
  "请按实际端口用途确认控制器配置与枚举要求。": "Verify controller configuration and enumeration requirements for the intended role.",
  "UART 串口": "UART",
  "核对 TX/RX 收发交叉无冲突、空闲高电平与电平域匹配": "Check TX/RX crossover, idle high and matching logic domains.",
  "串口空闲态 TX 为逻辑高电平，收发回环/日志输出正常（人工复核）": "TX idle high, successful loopback or log output (manual review)",
  "确认 TX↔RX 交叉连接且跨压域串口无 5V 倒灌 3.3V IO。": "Verify TX↔RX crossover and check for 5V backfeed into 3.3V I/O.",
  " 核对": " check",
  "插件": "Through-hole",
  "——避让优先，严防表笔打滑短接邻脚": ". Avoid probing. A slip can short adjacent pins.",
  "中封装阻容": "Medium passive",
  "中封装无源器件": "Medium passive",
  "优于直接触碰 IC 引脚": "preferable to probing IC pins",
  "粗脚器件/IC": "Wide-pitch part / IC",
  "粗脚器件测点": "Wide-pitch pad",
  "密脚 IC (避让兜底)": "Fine-pitch IC (last resort)",
  "密脚 IC 兜底测点": "Fine-pitch fallback pad",
  "（邻近异网间距仅 ": " (other net only ",
  "）——避让优先，严防表笔打滑短接邻脚": " away). Avoid if possible. Probe slip can short adjacent pins.",
  "低有效复位上拉轨 ": "Active-low reset pull-up rail ",
  " 释放高电平参考 ": " released level ",
  "缺少已确认上拉轨电压": "Pull-up voltage unconfirmed",
  "USB 静态/枚举核对": "USB wiring and enumeration",
  "UART 逻辑域取决于主控供电": "UART logic depends on MCU supply",
  "上拉 ": "Pull-up ",
  "空闲高电平 ": "Idle high ",
  "（上拉轨 ": " (pull-up rail ",
  "I2C 空闲上拉轨 ": "I2C idle pull-up rail ",
  " 窗口": " window",
  "空闲态 SDA/SCL 应稳定在高电平，若持续被拉低则排查从设备死锁或总线短路。": "SDA/SCL should remain high at idle. Check for stuck devices or bus shorts if held low.",
  "0V 无输出排查树": "0V output troubleshooting",
  " 依赖上游轨 ": " depends on ",
  "（经 ": " (via ",
  "稳压/桥接器件": "regulator / bridge",
  "），请先确认上游输入端电压正常。": "). Check the input voltage first.",
  " 实测高于允许上限，请立刻切断电源并隔离下游核心负载（MCU/传感器），严禁继续带载通电。": " exceeds the limit. Disconnect power immediately and isolate downstream loads (MCU/sensors). Do not power under load.",
  " 对 GND 短路/阻值异常排查树": " short or abnormal resistance to ground",
  " 欠压异常排查树": " undervoltage troubleshooting",
  " 过压危险排查树": " overvoltage troubleshooting",
  " 复位/启动链路排查树": " reset / boot troubleshooting",
  " 时钟/晶振异常排查树": " clock troubleshooting",
  " 通信接口异常排查树": " interface troubleshooting",
  " 下拉反馈电阻开路或错料会直接导致输出冲顶；LDO 若输入输出直通或跨压域经保护二极管倒灌也会抬高 ": " incorrect or open feedback resistor can maximize output. An LDO short or diode backfeed can also raise ",
  "，请断电逐项核查。": ". Disconnect power before checking.",
  "严禁直接通电！先目检 ": "Do not apply power. Inspect ",
  " 关联的 TVS/防反接二极管、电解/钽电容极性，以及密脚 IC（QFN/LQFP）相邻电源与 GND 引脚是否存在连锡。": " TVS, protection diodes, electrolytic and tantalum capacitor polarity and solder bridges between adjacent supply and ground pins on QFN/LQFP parts.",
  "优先复核已命中的 ": "First review ",
  " 条静态审查告警": " related static findings",
  "优先拆开串联磁珠/电感/保险丝/0Ω 电阻（": "Isolate the series bead, inductor, fuse or 0Ω resistor (",
  "），分别测前后两段对 GND 阻值，缩小故障域。": "). Measure both sides to ground to narrow the fault.",
  "低压限流烧机法（热成像/松香定位发热源）": "Current-limited low-voltage thermal inspection",
  "使用 10x 示波器探头测量起振引脚（切忌 1x 档压停晶振）": "Probe the clock with a 10× probe. A 1× probe may stop oscillation.",
  "保持断电，确认电源与回流端属于同一隔离域。": "Keep power disconnected. Verify supply and return share the same isolation domain.",
  "先查上游输入电源轨是否已建立正常电压": "Verify upstream voltage first",
  "复核 FB 反馈分压电阻阻值、焊接质量与负载过流": "Check feedback resistance, soldering and load current",
  "如仍无法定位，可使用可调电源设 0.8V~1.0V、限流 0.5A~1A 注入 ": "If unresolved, the plan suggests current-limited injection at 0.8–1.0V and 0.5–1A into ",
  "，配合热成像或松香烟雾观察率先升温器件（注意切勿超过该轨耐压）。": " with thermal inspection. Verify the rail limits first and never exceed them.",
  "对照原理图和 PCB 确认唯一参考焊盘，再更新工单。": "Verify a unique reference pad against schematic and PCB before updating the plan.",
  "排查 FB 下分压电阻虚焊/开路、LDO 击穿或串压": "Check for open feedback divider, LDO failure or backfeed",
  "排查看门狗/复位监控芯片或下载器占用": "Check watchdog, reset supervisor or programmer",
  "断开串联隔离元件二分定位短路在供电侧还是负载侧": "Isolate the series link to distinguish supply and load shorts",
  "断电检查电源入口、二极管/钽电容极性与焊锡连桥": "With power off, inspect input, diode and capacitor polarity and solder bridges",
  "断电测量稳压器 FB 上/下分压电阻实际阻值是否错料或虚焊；核查下游负载是否存在发热芯片拉低 ": "Power off and check feedback divider values and solder joints. Check for loads dragging down ",
  " 电压。": ".",
  "核实地焊盘": "Verify ground pad",
  "核实电源域": "Verify supply domain",
  "核对总线供电、终端电阻（如 CAN/RS-485 120Ω）、TX/RX 收发交叉关系以及跨压域电平兼容性。": "Check bus supply, termination (e.g. CAN/RS-485 120Ω), TX/RX crossover and voltage compatibility.",
  "核对总线静态空闲电平、上拉/端接电阻与供电域": "Check idle level, pull-ups, termination and supply domain",
  "核查 4 脚无源晶振封装引脚定义是否旋转 90° 错焊、对地负载电容是否缺贴/虚焊或容值过大，并确认固件已使能外部晶振。": "Check for a rotated 4-pin crystal, missing, poorly soldered or oversized load capacitors and firmware oscillator configuration.",
  "检查 USB-C CC1/CC2 5.1kΩ 独立下拉电阻、D+/D- 串联阻容与 ESD 器件方向，确认 D+/D- 未接反或对地短路。": "Inspect independent 5.1kΩ CC pull-downs, USB series parts, ESD orientation and swapped or shorted D+/D-.",
  "检查外部电源是否进入 CC 限流状态；核对上游输入轨（": "Check for current limiting and verify input rail (",
  "）是否高于稳压器最低压差（Dropout）要求。": ") meets regulator dropout requirements.",
  "检查晶振焊盘方向、负载电容值及 MCU 时钟配置": "Check crystal orientation, load capacitors and MCU clock configuration",
  "检查稳压器 EN 使能引脚、串联保险丝/防反接二极管及输入通路": "Check EN, fuse, protection diode and input path",
  "测量 SDA/SCL 静态高电平是否等于上拉电源轨；确认上拉电阻已贴装且无从设备将总线死锁拉低（Clock Stretching / SDA 卡死）。": "Compare idle SDA/SCL with the pull-up rail. Check resistor population and devices holding the bus low.",
  "测量 ": "Measure ",
  "对应稳压器": "regulator",
  " 的 VIN 与 EN 引脚电平（确认未被拉低或悬空），同时检查串联路径元件（": " VIN and EN. Check for low or floating pins. Check series parts (",
  "保险丝/二极管/电感": "fuse / diode / inductor",
  "）两端是否存在压降异常或开路。": ") for voltage drop or opens.",
  "测量复位/启动引脚静态电平与 RC 复位网络": "Check boot and reset levels and the RC network",
  "确认复位按键未卡死或封装旋转 90° 导致常通，检查复位上拉电阻与对地延迟电容是否虚焊/错料，核对 BOOT0/EN 启动电平符合预期。": "Check for a stuck or rotated reset switch, incorrect reset RC parts, bad joints and BOOT0/EN levels.",
  "确认限流电源未限流且上游 VIN 满足压差要求": "Verify supply is below current limit and VIN meets dropout requirements",
  "立即断电，防止烧毁下游器件！": "Disconnect power immediately to protect downstream devices.",
  "若复位脚周期性被拉低，排查外部复位 IC、调试器 NRST 引脚占用或供电轨跌落触发 BOR 复位。": "For periodic resets check reset IC, debugger NRST and brownouts.",
  "若实验室电源电压被拉低且电流顶格，说明 ": "If supply voltage falls at the current limit, ",
  " 上电后发生过流/门闩或瞬态短路，立即断电并退回 Stage 0 复查该轨对地阻值与极性器件。": " may have overcurrent, latch-up or a transient short. Disconnect immediately. Repeat Stage 0 resistance and polarity checks.",
  "若板上存在串联电感、磁珠或 0Ω 隔离电阻，先挑开后分段测对 GND 阻值；该轨挂载约 ": "Isolate any series inductor, bead or 0Ω link and check each section to ground. About ",
  " 颗去耦/滤波电容，重点排查大封装 MLCC 与主供电 IC。": " decoupling capacitors. Check large MLCCs and supply ICs first.",
  "观察限流电源是否触发 CC 恒流保护": "Check supply current limiting",
  "请切换示波器探头至 10x 档位优先测 XTAL_OUT 端，避免探头寄生电容导致无源晶振停振；同时核对晶振供电域电压已稳定。": "Use a 10× probe at XTAL_OUT to avoid stopping oscillation. Verify stable clock supply."
};
function termPattern(terms: Record<string, string>) {
  return new RegExp(Object.keys(terms).sort((a, b) => b.length - a.length)
  .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

}
const bringupPattern = termPattern(bringupTerms);

export function englishBringupText(text: string): string {
  if (!/[一-龥]/.test(text)) return text;
  if (text.startsWith('该测点已直接关联规则 ')) {
    const ids = text.match(/\b[A-Z]+(?:-[A-Z0-9]+){2,}\b/g);
    if (ids) return `Resolve the linked findings before retesting: ${ids.join(', ')}.`;
  }
  return text
    .replace(/本板存在 (\d+) 项上电前高危静态告警（(.+?)），务必在通电前核查消除。/, 'Resolve $1 high-risk findings before applying power ($2).')
    .replace(/(.+) 对 (.+) 断电测短路$/, 'Power off · check $1 to $2 for shorts')
    .replace(/黑表笔接参考地 (.+)，红表笔点测 (.+) 推荐焊盘（待去耦电容充电读数稳定后再记录）。/, 'Black probe on $1, red on the recommended $2 pad. Record after the reading settles.')
    .replace(/目标 (.+)（允许 (.+)）/, 'Target $1 (allowed $2)')
    .replace(/拓扑第 (\d+) 级（下游稳压轨）：确认上游轨 (.+) 电压正常后再测 (.+)（经 (.+)）。/, 'Stage $1 · Verify upstream $2 before measuring $3 via $4.')
    .replace(bringupPattern, term => bringupTerms[term])
    .replace(/，/g, ', ').replace(/）/g, ')');
}

// Translate only authored presentation fields. Never rewrite identifiers,
// connectivity, measurement values, user notes or serialized HTML.
const reportTerms: Record<string, string> = {
  '本次审查未包含 Gerber 外部导出包': 'No external Gerber package was included',
  '当前扫描未提供 Gerber/Excellon 制造文件，GBR 制造审查暂不适用': 'Gerber/Excellon files missing. GBR review does not apply to this scan',
  '可通过 --gerber <dir-or-zip> 执行独立 CAM 审查': 'Run a separate CAM review with --gerber <dir-or-zip>',
  '直接接入': 'connected directly to',
  '请确认驱动芯片是否内置恒流源，否则必须在 LED 支路串联合适的限流电阻': 'Check for a constant-current driver. Otherwise add a series LED resistor ',
  '器件遗漏：': 'Missing parts: ',
  '个原理图器件未出现在 PCB': 'schematic parts missing from PCB',
  '原理图 BOM 器件': 'Schematic BOM parts',
  '在 EDA 中执行“从原理图更新 PCB（Update PCB from Schematic）”，补齐遗漏器件并重新布局布线': 'Run Update PCB from Schematic, restore missing parts and reroute',
  '存在原理图未声明的意外器件：': 'unexpected parts: ',
  '中包含': 'contains',
  '已豁免定位孔/测试点/Mark点/NetTie': 'excluding mounting holes, test points, marks and net ties',
  '但原理图中不存在对应位号，疑似旧版 PCB 残留或未同步删件': 'without matching schematic references. Check for obsolete parts',
  '核对原理图与 PCB 同步状态，删除残留器件或反向同步至原理图': 'Check synchronization. Remove stale parts or back-annotate the schematic',
  '封装不匹配': 'Footprint mismatch',
  ' 处）': ' locations)',
  '以下器件的原理图封装与 PCB 实体封装不一致：': 'Schematic and PCB footprints differ: ',
  '统一原理图与 PCB 封装定义后重新更新 PCB 并校验焊盘引脚顺序': 'Match the footprints, update the PCB and verify pad numbering',
  '差分对走线长度差过大：': 'Excessive pair length mismatch: ',
  '差分对': 'Differential pair',
  '长度相差': 'differ by',
  '相差': 'difference',
  '超过': 'exceeds',
  '阈值': 'threshold',
  '可能导致高速信号眼图劣化或通信不稳定': 'which may degrade signal quality or disrupt communication',
  '建议在嘉立创 EDA 中使用「差分对布线」与「蛇形等长」工具，将长度差控制在': 'Use differential routing and length tuning to keep mismatch below',
  ' 以内': '',
  '仅针对长度': 'Applies to lengths',
  '且长度差': 'and mismatch',
  '的高速差分对（已豁免低速 CAN/RS-485）': 'on fast pairs (excluding low-speed CAN/RS-485)',
  '容限较宽': 'allows more skew',
  '与以太网要求更严': 'and Ethernet are stricter',
  '在 PCB 中选中': 'Select',
  '查看总布线长度，结合目标接口速率标准核对对内等长公差': 'to check total lengths against the interface timing budget',
  '底层接插件需确认装配面：': 'Verify bottom connector orientation: ',
  '位于底层': 'on bottom',
  '已识别': 'Found ',
  '个接插件': 'connectors',
  '顶层': 'top',
  '底层': 'bottom',
  '面未知': 'side unknown',
  '全板有': 'Board has',
  '个顶层器件': 'top parts',
  ' 个，': ', ',
  ' 个。': '.',
  ' 布局中缺失（已合并多单元符号）': ' missing from layout (multi-unit symbols merged)',
  'P母': 'P female',
  '核对插接方向、1 脚线序和机壳开孔，防止镜像反接或结构干涉。若误翻面，请移回顶层并复核布线；若有意底装，请确认双面过炉或手工补焊的成本与良率。': 'Check orientation, pin 1 and enclosure clearance. Correct unintended flips and review routing. Otherwise check double-sided or hand assembly costs and yield.',
  '将 PCB 装配图与接口图纸、线束及外壳逐项对照，直插件以本体所在面为准': 'Compare assembly drawings with the connector, harness and case. Check the body side of through-hole parts',
  '端口角色、装配或端接待核实': 'Verify port role, assembly and termination',
  '非单一无源支路或未知控制器': 'ambiguous passive path or unknown controller',
  '请核实原生网表、端口角色、控制器和实装状态，暂不改动端接': 'Check native netlist, port role, controller and fitted parts before changing termination',
  '的电源轨电压未知，无法核实电容耐压降额': 'rail voltage unknown. Cannot verify voltage derating',
  '明确电源电压后核对两端最大压差及电容耐压': 'Confirm supply voltage, then check peak differential voltage against the capacitor rating',
  '的电势，无法计算两端压差': 'potential unknown. Cannot calculate voltage across the part',
  '）缺少': ') missing ',
  '（耐压': ' (rated',
  '电容 ': 'Capacitor ',
  'BOM 中有': 'BOM contains',
  '颗扩展库阻容，已识别': 'extended passives, identified',
  '款料号': 'part numbers',
  '缺少料号': 'no part number',
  '其中 ': 'Of these, ',
  '颗标为优选，经济型贴装可能免上料费。': 'preferred parts may qualify for waived setup fees.',
  '费用取决于贴装类型及下单时的物料分类。': ' Fees depend on assembly service and part class at order time.',
  '为低阻器件，替换前核对采样精度、温漂、额定功率和封装。': 'is low resistance. Check accuracy, temperature coefficient, power and package before substitution.',
  '先核对报价，替换前确认阻容精度、耐压、直流偏压特性和电路用途。': 'Verify quotes, tolerance, voltage rating, DC bias and circuit function before substitution.',
  '核验基础库无损平替候选': 'Verify equivalent basic parts',
  '颗，价格/库存=': 'parts, price/stock=',
  '等共': 'total',
  '颗。': 'parts.',
  '防降级拦截：': 'Substitution limits: ',
  '颗（伪料号/低阻采样阻）禁替；': 'blocked (invalid part IDs or low-ohm shunts). ',
  '颗缺关键参数标 UNKNOWN 禁盲替。': 'missing key parameters (UNKNOWN). Do not substitute without verification.',
  '立创 SMT 扩展库阻容需核对贴装费用': 'Check JLCPCB extended SMT assembly fees',
  "有网名且可比的原理图端点": "Comparable named schematic endpoints",
  "发现问题": "Issues found",
  "需要人工复核": "Manual review required",
  "审查不完整": "Incomplete review",
  "已执行检查未发现已知问题": "No known findings in executed checks",
  "历史记录缺少审查状态，请复扫": "Legacy record lacks review status. Rescan.",
  "存在阻断性失败或高危风险（阶段：": "Blocking failures or high risks in stages ",
  "），不满足审核放行条件。": ". Release criteria not met.",
  "已核对 PCB↔Gerber 图形一致（容差内），但该 Gerber 为外部导入且缺少可信导出链记录，未核实导出来源（不以文件名或修改时间证明一致）。": "PCB and Gerber geometry match within tolerance. Imported Gerber provenance is unverified. Filename and timestamp are insufficient proof.",
  "已完成 Gerber/CAM 审查（工艺基准：": "Gerber/CAM review complete (process: ",
  "层/": " layers /",
  "；纯 Gerber 不含完整原理图网络语义）。": ". Gerber alone lacks full schematic connectivity).",
  "I2C 总线网络未检测到上拉电阻": "No I2C pull-up detected",
  "检测到 I2C 信号网络": "I2C net",
  "，未发现连接到正电源轨的已装上拉电阻（含串联电阻后）。": " has no fitted pull-up to a positive supply, including via a series resistor.",
  "确认开漏模式及外部上拉，按 NXP UM10204 §7.1 核对各段电压、速率、灌电流和总电容。主板提供上拉时可配置 externalPullups。": "Check open-drain mode, external pull-ups, voltage, speed, sink current and capacitance per NXP UM10204 §7.1. Use externalPullups for host pull-ups.",
  "跨电压域直连（已识别 ": "Direct connection across voltage domains (",
  " 为 5V-Tolerant FT 引脚，请核对上电时序）": " is 5V-tolerant FT. Check sequencing)",
  "信号网络 ": "Signal net ",
  " 连接 ": " connects ",
  " 的 5V-Tolerant 引脚 ": " 5V-tolerant pin ",
  "；稳态耐压允许至 ": ". Steady-state limit ",
  "，但仍需确认掉电状态与 VIH 电平。": ". Verify power-down conditions and VIH.",
  "若确认两路电源同时上电且高电平满足接收端 VIH，可保留直连或通过 policy waiver 豁免；若存在单侧掉电风险请加隔离/电平转换。": "Check simultaneous power-up and receiver VIH before accepting or waiving this connection. Add isolation or level shifting if either side can lose power independently.",
  "LED 两端直连电源与地（缺少串联限流电阻）": "LED across supply and ground without a series resistor",
  "检测到 LED ": "LED ",
  " 引脚直接接入了 ": " connects directly to ",
  " 与 ": " and ",
  "，回路中未串联限流电阻。": " without a series current-limiting resistor.",
  "请确认 LED 正向压降 Vf、目标电流 I 与电阻功耗后，按简化直流模型 R=(Vdrive-Vf)/I 串联合适限流电阻。": "Verify LED Vf, target current I and resistor dissipation. Estimate series resistance with R=(Vdrive-Vf)/I.",
  "规格书约束违规：": "Datasheet constraint: ",
  "LDO 输入端退耦总容值不足（": "Insufficient LDO input decoupling (",
  " 输入电源轨 ": " input rail ",
  " 对地总电容仅 ": " has only ",
  "，低于芯片规格书推荐最小输入电容 ": ", below the recommended minimum ",
  "，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。": ". Load steps or long traces may cause droop or oscillation.",
  "请在 ": "At ",
  " 的 VIN ": " VIN ",
  " 之间就近放置至少一颗 ": " place at least one nearby ",
  " 低 ESR 陶瓷电容（X5R/X7R，耐压满足 ≥1.5x 降额）。": " low-ESR ceramic capacitor (X5R/X7R, voltage rating ≥1.5×).",
  "CH340 在 5V 供电下 V3 内部稳压输出脚悬空": "CH340 V3 regulator output floating at 5V",
  " 的 ": " pin ",
  " 引脚悬空。当 VCC 接 5V 时，芯片内部 3.3V LDO 通过 V3 引脚供电给 USB 收发器，V3 悬空会导致枚举失败，误接 5V 可能损坏内部稳压器。": " floats. With 5V VCC the internal 3.3V LDO powers USB via V3. Floating V3 can prevent enumeration. Connecting 5V can damage the regulator.",
  "在 CH340 的 V3 引脚与 GND 之间就近连接一颗 100nF (0.1uF) 退耦电容。": "Place 100nF (0.1uF) between CH340 V3 and GND close to the IC.",
  "STM32 BOOT0 启动模式选择脚悬空": "STM32 BOOT0 mode pin floating",
  " 引脚悬空。上电复位第 4 个 SYSCLK 上升沿锁存 BOOT0 电平，引脚高阻悬空会导致随机进入内置 Bootloader 无法运行用户固件。": " floats. BOOT0 is latched on the fourth rising SYSCLK edge at reset. A floating pin can select the bootloader instead of firmware.",
  "将 BOOT0 串联 10kΩ 下拉电阻至 GND（若需 ISP 升级可预留跳线至 3V3）。": "Pull BOOT0 down to GND with 10kΩ. Consider a jumper to 3V3 for ISP.",
  "去耦电容距芯片电源引脚过远：": "Decoupler too far from supply pin: ",
  " 最近电容 ": " nearest capacitor ",
  " 达 ": " at ",
  "芯片 ": "IC ",
  " 电源焊盘 ": " supply pad ",
  "（第 ": " (layer ",
  " 层，坐标 ": " at ",
  "）到同轨最近去耦电容 ": ") to closest decoupler ",
  "）的直线物理距离为 ": ") measures ",
  "，超过建议的 ": ", above ",
  " 物理就近上限，高频去耦回路寄生电感偏大。": " recommended maximum. Loop inductance may be excessive.",
  "请将去耦电容 ": "Move decoupler ",
  " 移至距 ": " near ",
  " 电源引脚 ": " supply pin, within ",
  " 内，并为其 GND 焊盘就近打地过孔以缩短回流环路。": ". Add a nearby ground via.",
  "高速信号换层缺少就近回流地过孔：": "No nearby ground return via: ",
  "（最近 GND 过孔 ": " (nearest GND via: ",
  "未找到覆盖所需参考层的地过孔": "none spanning required layers",
  "高速/时钟网络 ": "High-speed / clock net ",
  " 在 ": " at ",
  " 处通过信号过孔换层，但半径 ": " changes layers. Within ",
  " 内未检测到参考地回流过孔（最近 GND 过孔距离：": " no ground return via detected (nearest distance: ",
  "）。高频回流路径被迫绕行将增大环路面积与辐射风险（几何回流检查，非 SI/EMC 仿真）。": "). Detours increase loop area and radiation risk. Geometry check only, no SI/EMC simulation.",
  " 换层过孔旁 ": " layer change, within ",
  " 范围内添加 ": " add ",
  " 颗 GND 回流过孔。": " GND return vias.",
  "高速信号疑似跨越参考地平面分割缝：": "Possible reference plane split: ",
  "高速网络 ": "High-speed net ",
  " 的走线段 ": " segment ",
  " 有一段长 ": " has ",
  " 的投影未被相邻层已知地铜覆盖，中心 ": " without known adjacent ground coverage near ",
  "，疑似跨分割走线（静态几何检查，非 SI/EMC 仿真）。": ". Possible split crossing. Geometry only, no SI/EMC simulation.",
  "请调整 ": "Reroute ",
  " 走线，使其全程位于连续的 GND 参考平面上方。": " over a continuous ground plane.",
  "金属化槽孔尺寸不符合 ": "Plated slot outside ",
  " 制造能力": " process limits",
  "检测到 ": "Found ",
  " 个不合规槽孔（首个：": " noncompliant slots (first: ",
  " 槽宽 ": " width ",
  " × 长 ": " × length ",
  "），要求最小金属化槽宽 ": "), required plated width ",
  " 且槽长 ": " and length ",
  "槽宽。": " width.",
  "加宽金属化槽孔至 ": "Increase plated slot width to ",
  " 并确保长宽比 ": " and aspect ratio to ",
  " 阻焊桥（Solder Mask Dam）宽度不足": " solder mask dam too narrow",
  " 处阻焊开窗间阻焊桥过窄，最小 ": " narrow mask dams. Minimum ",
  "），低于 ": "), below ",
  " 油墨最小阻焊桥能力 ": " mask limit ",
  "，回流焊易发生连锡。": ". Solder bridging risk.",
  "减小阻焊开窗单边扩张或选用绿色阻焊油墨，保证焊盘间阻焊桥 ": "Reduce mask expansion or select green mask for a dam of ",
  " 丝印上焊盘（Silkscreen Over Pad）": " silkscreen overlaps pads",
  " 段丝印线条落入阻焊开窗/焊盘区域（首个：": " silkscreen lines overlap pads (first: ",
  " 覆盖开窗 ": " overlaps ",
  "），可能影响焊接润湿或被板厂自动削字。": "). Wetting or printing may be affected.",
  "调整丝印位置避开焊盘阻焊开窗区域（建议保持 ≥ 0.15mm 间距）。": "Move silkscreen outside pad openings (recommended clearance ≥ 0.15mm).",
  " 丝印线宽低于 ": " silkscreen thinner than ",
  " 最小可印线宽": " print limit",
  " 段丝印线宽过细，最细 ": " thin silkscreen strokes. Minimum ",
  "，低于最小要求 ": ", below minimum ",
  "，成品字符可能模糊不清。": ". Text may be illegible.",
  "将丝印线宽调整至 ": "Set silkscreen width to ",
  "需要明确电源网 ": "Confirm the intended voltage of ",
  " 的工作电压": "",
  " 缺少可信电压证据，依赖该电压的结论无法验证。": " lacks reliable voltage evidence. Dependent checks remain UNKNOWN.",
  "网络 ": "Net ",
  "任选一项：确认实际电压后改为含值网名（如 +5V 或 VCC_5V）；在项目策略 operatingConditions.railVoltages 声明该网的工作电压；人工核对原理图、供电规格或测量结果。": "Verify the schematic, specification or measurements. Never guess 3.3V or 5V. Label the net or set operatingConditions.railVoltages after confirmation.",
  "。": ".",
  "，": ", ",
  "（": "(",
  "）": ")",
  "与 GND": "and GND",
  "为经验性物理距离上限（常规推荐 ": "is an empirical distance limit (typically ",
  "），实际可接受距离取决于芯片 di/dt 与原厂 Layout Guidelines；大容值储能电容 ": "). Actual limits depend on IC di/dt and vendor layout guidelines. Bulk capacitors ",
  " 已排除。": " excluded.",
  "在 PCB 编辑器中测量 ": "In the PCB editor, measure the loop from ",
  " 第 ": " pin ",
  " 焊盘到 ": " to ",
  " 电源端焊盘的走线与回流过孔总环路长度，并核对是否遵循「过孔 → 电容 → 芯片引脚」顺序。": " supply pad including traces and return vias. Verify via → capacitor → IC pin order.",
  " 为基于几何距离的回流过孔启发式检查（非电磁仿真）；若信号实际边沿速率较慢（低速 GPIO/低频时钟）则风险较低。": " is a geometric return-via heuristic, without electromagnetic simulation. Slow GPIO or clock edges reduce the risk.",
  "定位 PCB 坐标 ": "At PCB coordinates ",
  " 处的 ": ", check ",
  " 换层过孔，检查其周围 2 mm 内是否存在同参考域 GND 缝合过孔。": " for a same-domain ground stitching via within 2 mm of the signal via.",
  "PCB 同层铺铜轮廓与过孔网络相符，核对了 ": "PCB pours and via nets agree on the same layer. Checked ",
  " 个孔的 ": " holes and ",
  " 段接触。": " contacts.",
  "电容耐压裕量不足": "Insufficient capacitor voltage margin",
  " 额定 ": " rated ",
  " 接在 ": " connected to ",
  " 电源轨，低于 ": " rail, below ",
  " 降额要求": " derating requirement",
  "更换为 ": "Replace with ",
  " 或 ": " or ",
  " 电容": " capacitor"
};
const reportPattern = termPattern(reportTerms);

function localizeReportData(payload: EmbeddedReportPayload) {
  const english = (text: string) => text.replace(reportPattern, key => reportTerms[key]);
  for (const result of payload.coverage.engineeringResults) {
    result.detail = result.detail.replace('无匹配器件或无完整网表', 'No matching component or incomplete netlist');
    result.source = result.source.replace(/表(?=\d)/g, 'Table ');
  }
  for (const board of payload.boards) {
    for (const component of board.components) {
      component[1] = component[1].replace(/P母$/, 'P female');
      component[3] = component[3].replace(/^插件(?=,|$)/, 'Through-hole');
    }
  }
  const { review } = payload;
  review.collectionIssues = review.collectionIssues.map(english);
  review.evidenceGaps = review.evidenceGaps.map(english);
  review.label = english(review.label);
  if (review.overallReleaseVerdict) review.overallReleaseVerdict.message = english(review.overallReleaseVerdict.message);
  if (review.provenance?.provenanceNote) review.provenance.provenanceNote = english(review.provenance.provenanceNote);
  for (const stage of payload.stages) stage.note = english(stage.note);
  for (const f of payload.findings) {
    f.title = english(f.title);
    f.evidence = english(f.evidence);
    f.suggestion = english(f.suggestion);
    if (f.assumptions) f.assumptions = english(f.assumptions);
    if (f.manualCheckStep) f.manualCheckStep = english(f.manualCheckStep);
  }
  for (const board of payload.bringup) {
    board.coverageWarnings = board.coverageWarnings.map(englishBringupText);
    board.topologyWarnings = board.topologyWarnings.map(englishBringupText);
    if (board.statusReason) board.statusReason = englishBringupText(board.statusReason);
    for (const item of board.items) {
      item.title = englishBringupText(item.title);
      item.targetSummary = englishBringupText(item.targetSummary);
      if (item.subtitle) item.subtitle = englishBringupText(item.subtitle);
      if (item.currentLimitAdvice) item.currentLimitAdvice = englishBringupText(item.currentLimitAdvice);
      if (item.lowResistanceWarning) item.lowResistanceWarning = englishBringupText(item.lowResistanceWarning);
      item.cautionNotes = item.cautionNotes.map(englishBringupText);
      if (item.thresholds.toleranceBasis) item.thresholds.toleranceBasis = englishBringupText(item.thresholds.toleranceBasis);
      for (const pad of [item.bestPad, ...item.recommendedPads]) {
        if (!pad) continue;
        pad.categoryLabel = englishBringupText(pad.categoryLabel);
        pad.layerLabel = englishBringupText(pad.layerLabel);
        pad.reason = englishBringupText(pad.reason);
      }
      for (const tree of Object.values(item.faultTrees)) {
        tree.headline = englishBringupText(tree.headline);
        for (const step of tree.steps) {
          step.title = englishBringupText(step.title);
          step.action = englishBringupText(step.action);
        }
        for (const f of tree.relatedFindings) {
          f.title = english(f.title);
          f.evidence = english(f.evidence);
          f.suggestion = english(f.suggestion);
        }
      }
    }
  }
}

const REPORT_CSS = `
:root {
  --bg:#fafafa; --surface:#ffffff; --surface-2:#f8fafc; --canvas-bg:#f6f8fb;
  --text:#0f172a; --sub:#475569; --muted:#45556b; --border:#dde3ec; --border-strong:#cbd5e1;
  --accent:#1744ac; --accent-soft:rgba(37,99,235,.11); --teal:#07645d;
  --danger:#af1821; --danger-soft:rgba(220,38,38,.11);
  --warn:#8b4007; --warn-soft:rgba(217,119,6,.12);
  --ok:#046044; --ok-soft:rgba(5,150,105,.10);
  --shadow:0 1px 2px rgba(15,23,42,.05);
}
[data-theme="dark"] {
  --bg:#09090b; --surface:#141416; --surface-2:#1c1c20; --canvas-bg:#0a0e16;
  --text:#edf2fa; --sub:#9aa7bd; --muted:#adbad0; --border:#232e42; --border-strong:#33415a;
  --accent:#9ebcff; --accent-soft:rgba(91,140,255,.16); --teal:#2dd4bf;
  --danger:#ff9494; --danger-soft:rgba(248,113,113,.15);
  --warn:#fbbf24; --warn-soft:rgba(251,191,36,.15);
  --ok:#34d399; --ok-soft:rgba(52,211,153,.14);
  --shadow:0 1px 3px rgba(0,0,0,.35);
}
* { box-sizing:border-box; }
html, body { margin:0; padding:0; max-width:100%; overflow-x:hidden; }
body {
  font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  background:var(--bg); color:var(--text); line-height:1.5; font-size:13.5px;
}
code, .mono { font-family:ui-monospace,"Cascadia Code","SF Mono",Consolas,monospace; }
button { font:inherit; color:inherit; }

.app-shell { max-width:1540px; margin:0 auto; padding:12px 16px 28px; width:100%; }
.topbar {
  display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px;
  padding:12px 16px; border:1px solid var(--border); border-radius:14px;
  background:var(--surface); box-shadow:var(--shadow); margin-bottom:12px;
}
.brand-row { display:flex; flex-wrap:wrap; align-items:center; gap:10px; min-width:0; }
.brand-mark {
  display:inline-flex; align-items:center; justify-content:center; padding:3px 9px;
  border-radius:8px; background:#1e48b1; color:#fff; font-weight:700; font-size:12px;
  letter-spacing:.02em; flex-shrink:0;
}
.proj-title { font-size:16px; font-weight:700; word-break:break-word; }
.top-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.btn {
  border:1px solid var(--border); background:var(--surface-2); color:var(--text);
  border-radius:9px; padding:6px 11px; font-size:12px; cursor:pointer; white-space:nowrap;
  transition:border-color .15s;
}
.btn:hover { border-color:var(--accent); }
.btn.active, .btn.primary { background:#1e48b1; color:#fff; border-color:var(--accent); font-weight:600; }
.btn.sm { padding:4px 8px; font-size:11.5px; border-radius:7px; }

.board-bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:10px; }
.board-bar-label { font-size:12px; color:var(--sub); font-weight:600; }

.banner {
  border-radius:14px; padding:14px 16px; border:1px solid var(--border);
  background:var(--surface); box-shadow:var(--shadow); margin-bottom:12px;
}
.banner.danger { border-color:rgba(220,38,38,.4); background:linear-gradient(180deg,var(--danger-soft),var(--surface) 68%); }
.banner.warn { border-color:rgba(217,119,6,.4); background:linear-gradient(180deg,var(--warn-soft),var(--surface) 68%); }
.banner.ok { border-color:rgba(5,150,105,.38); background:linear-gradient(180deg,var(--ok-soft),var(--surface) 68%); }
.verdict-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px; }
.verdict { font-size:17px; font-weight:700; }
.meta { font-size:12px; color:var(--sub); word-break:break-word; margin-top:3px; }
.disclaimer { font-size:12px; color:var(--muted); margin-top:4px; }
.stage-grid { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }
.stage-chip {
  display:inline-flex; align-items:center; gap:6px; padding:4px 9px; border-radius:8px;
  border:1px solid var(--border); background:var(--surface-2); font-size:11.5px;
}
.stage-chip strong { font-family:ui-monospace,Consolas,monospace; }
.stage-chip.s-fail { border-color:rgba(220,38,38,.4); color:var(--danger); }
.stage-chip.s-risk { border-color:rgba(217,119,6,.4); color:var(--warn); }
.stage-chip.s-pass { border-color:rgba(5,150,105,.4); color:var(--ok); }

.workspace {
  display:grid; grid-template-columns:minmax(0, 1.12fr) minmax(0, 1fr); gap:14px; align-items:start;
}
.pane {
  border:1px solid var(--border); border-radius:14px; background:var(--surface);
  box-shadow:var(--shadow); min-width:0; overflow:hidden;
}
.pane-left { position:sticky; top:10px; display:flex; flex-direction:column; }
.pane-head {
  display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px;
  padding:10px 12px; border-bottom:1px solid var(--border); background:var(--surface-2);
}
.tab-group { display:flex; flex-wrap:wrap; gap:5px; }
.canvas-tools { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
.layer-bar {
  display:flex; flex-wrap:wrap; align-items:center; gap:6px;
  padding:7px 12px; border-bottom:1px solid var(--border); background:var(--surface); font-size:11.5px;
}
.layer-bar label { display:inline-flex; align-items:center; gap:4px; cursor:pointer; color:var(--sub); user-select:none; }
.layer-dot { width:8px; height:8px; border-radius:50%; display:inline-block; }

.canvas-stage {
  position:relative; width:100%; height:540px; background:var(--canvas-bg); overflow:hidden; touch-action:none;
}
.canvas-stage canvas { display:block; width:100%; height:100%; cursor:grab; }
.canvas-stage canvas.dragging { cursor:grabbing; }
.canvas-badges {
  position:absolute; top:8px; left:8px; right:8px; display:flex; flex-wrap:wrap; gap:6px; pointer-events:none;
}
.c-badge {
  font-size:11px; padding:3px 8px; border-radius:7px; border:1px solid var(--border);
  background:rgba(255,255,255,.9); color:var(--text); backdrop-filter:blur(4px);
}
[data-theme="dark"] .c-badge { background:rgba(15,23,42,.86); }
.c-badge.warn { border-color:rgba(217,119,6,.5); color:var(--warn); font-weight:600; }
.c-coords {
  position:absolute; bottom:8px; right:8px; font-size:11px; padding:2px 7px; border-radius:6px;
  border:1px solid var(--border); background:rgba(255,255,255,.88); color:var(--sub); pointer-events:none;
}
[data-theme="dark"] .c-coords { background:rgba(15,23,42,.85); }
.canvas-empty {
  position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center;
  padding:20px; text-align:center; color:var(--sub); gap:8px;
}
.canvas-empty strong { color:var(--text); font-size:14px; }

.inspector {
  border-top:1px solid var(--border); padding:10px 12px; background:var(--surface-2); font-size:12px;
  min-height:72px;
}
.insp-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; margin-bottom:5px; }
.insp-meta { color:var(--sub); font-size:11.5px; word-break:break-word; }
.insp-chips { display:flex; flex-wrap:wrap; gap:4px; margin-top:6px; }

.pane-right { display:flex; flex-direction:column; }
.right-body { padding:12px; min-width:0; }
.filter-bar { display:flex; flex-direction:column; gap:8px; margin-bottom:10px; }
.filter-row { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
.tab {
  border:1px solid var(--border); background:var(--surface-2); color:var(--sub);
  border-radius:8px; padding:5px 10px; font-size:12px; cursor:pointer; white-space:nowrap;
}
.tab.active { background:#1e48b1; color:#fff; border-color:var(--accent); font-weight:600; }
select.sel, input[type="search"] {
  border:1px solid var(--border); background:var(--surface); color:var(--text);
  border-radius:8px; padding:6px 10px; font-size:12px; max-width:100%;
}
input[type="search"] { flex:1 1 180px; min-width:0; }
.active-filter-banner {
  display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px;
  padding:6px 10px; border-radius:8px; background:var(--accent-soft); border:1px solid rgba(37,99,235,.28);
  font-size:12px;
}

.card {
  border:1px solid var(--border); background:var(--surface); border-radius:12px;
  margin-bottom:9px; overflow:hidden; transition:border-color .15s, box-shadow .15s;
}
.card:hover { border-color:var(--border-strong); }
.card.selected { border-color:var(--accent); box-shadow:0 0 0 2px var(--accent-soft); }
.card.canvas-hit { border-color:var(--teal); }
.card.done { border-color:var(--ok); }
.card.done .title { text-decoration:line-through; }
.card-head {
  display:flex; align-items:center; gap:6px; padding:10px 12px;
  border-bottom:1px solid var(--border); flex-wrap:wrap; cursor:pointer; background:var(--surface-2);
}
.chk-wrap { display:inline-flex; align-items:center; cursor:pointer; }
.badge { font-size:11px; font-weight:700; padding:2px 7px; border-radius:99px; white-space:nowrap; }
.badge.critical { background:var(--danger-soft); color:var(--danger); }
.badge.high { background:var(--warn-soft); color:var(--warn); }
.badge.medium { background:rgba(100,116,139,.16); color:var(--text); }
.badge.low, .badge.info { background:var(--accent-soft); color:var(--accent); }
.pill {
  font-size:10.5px; font-weight:600; padding:1px 6px; border-radius:6px;
  border:1px solid var(--border); color:var(--sub); font-family:ui-monospace,Consolas,monospace; white-space:nowrap;
}
.pill.conc-fail { border-color:rgba(220,38,38,.4); color:var(--danger); }
.pill.conc-risk { border-color:rgba(217,119,6,.4); color:var(--warn); }
.pill.conc-pass { border-color:rgba(5,150,105,.4); color:var(--ok); }
.pill.warn { border-color:rgba(217,119,6,.45); background:var(--warn-soft); color:var(--warn); }
.pill.board { border-color:rgba(37,99,235,.35); color:var(--accent); }
.title { font-size:13.5px; font-weight:600; flex:1 1 180px; min-width:0; word-break:break-word; }
.card-body { padding:10px 12px; font-size:12.5px; }
.chips { display:flex; gap:5px; flex-wrap:wrap; margin-bottom:7px; }
.chip {
  font-family:ui-monospace,Consolas,monospace; font-size:11px; padding:2px 7px; border-radius:6px;
  border:1px solid var(--border); background:var(--surface-2); cursor:pointer; word-break:break-all;
}
.chip:hover { border-color:var(--accent); }
.chip.net { color:var(--accent); }
.ev { margin:0 0 7px; word-break:break-word; }
.sug { background:var(--ok-soft); color:var(--ok); padding:7px 10px; border-radius:8px; margin-bottom:7px; word-break:break-word; }
.note-line { font-size:12px; color:var(--sub); margin-bottom:5px; word-break:break-word; }
.meta-row { display:flex; flex-wrap:wrap; justify-content:space-between; gap:6px; font-size:11.5px; color:var(--sub); }
.meta-row a { color:var(--accent); text-decoration:none; }
.meta-row a:hover { text-decoration:underline; }

.empty {
  text-align:center; padding:28px 16px; border:1px dashed var(--border-strong);
  border-radius:12px; color:var(--sub); font-weight:600;
}
.kpi-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(92px, 1fr)); gap:8px; margin-bottom:12px; }
.kpi {
  border:1px solid var(--border); border-radius:10px; padding:8px 10px; background:var(--surface-2); text-align:center;
}
.kpi .k-num { font-size:17px; font-weight:700; font-family:ui-monospace,Consolas,monospace; }
.kpi .k-lbl { font-size:11px; color:var(--sub); }
.table-wrap { width:100%; overflow-x:auto; border:1px solid var(--border); border-radius:10px; margin-bottom:12px; }
table.tbl { width:100%; border-collapse:collapse; font-size:12px; }
table.tbl th, table.tbl td { padding:7px 9px; border-bottom:1px solid var(--border); text-align:left; vertical-align:top; word-break:break-word; }
table.tbl th { background:var(--surface-2); font-weight:600; color:var(--sub); white-space:nowrap; }
table.tbl tr:last-child td { border-bottom:none; }
.sec-title { font-size:13px; font-weight:700; margin:12px 0 6px; }
.list-plain { margin:4px 0 10px 18px; padding:0; font-size:12.5px; }
.list-plain li { margin-bottom:4px; word-break:break-word; }

.preflight {
  border:1px solid var(--border); background:var(--surface); border-radius:14px;
  padding:12px 14px; margin-bottom:12px; font-size:12.5px; box-shadow:var(--shadow);
}
.pf-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:4px; }
.pf-note { font-size:12px; color:var(--sub); margin-bottom:4px; word-break:break-word; }
.pf-dim { font-size:11.5px; color:var(--sub); word-break:break-word; }
.pf-tag {
  display:inline-block; font-family:ui-monospace,Consolas,monospace; font-size:10.5px; font-weight:700;
  padding:1px 6px; border-radius:6px; border:1px solid var(--border); color:var(--sub);
}
.pf-tag.warn { border-color:rgba(217,119,6,.4); background:var(--warn-soft); color:var(--warn); }
.pf-board { border:1px solid var(--border); border-radius:10px; padding:8px 10px; margin-top:9px; background:var(--surface-2); }
.pf-board summary { cursor:pointer; font-size:12.5px; word-break:break-word; }
.pf-stats { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0; font-family:ui-monospace,Consolas,monospace; font-size:11px; color:var(--sub); }
.pf-stats span { border:1px solid var(--border); border-radius:6px; padding:2px 6px; background:var(--surface); }
.pf-block { margin-top:8px; }
.pf-sub { font-weight:600; font-size:12px; margin-bottom:4px; }
.pf-list { margin:4px 0 0 18px; padding:0; }
.pf-list li { margin-bottom:3px; word-break:break-word; }
.pf-trace { margin-top:6px; }
.hidden { display:none !important; }
.toast {
  position:fixed; bottom:16px; left:50%; transform:translateX(-50%);
  padding:8px 14px; border-radius:99px; background:var(--text); color:var(--surface);
  font-size:12px; z-index:99; box-shadow:0 4px 16px rgba(0,0,0,.25); opacity:0; pointer-events:none; transition:opacity .2s;
}
.toast.show { opacity:1; }
.bu-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; }
.bu-stage-row { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px; }
.bu-warn-box {
  border:1px solid rgba(217,119,6,.4); background:var(--warn-soft); color:var(--text);
  border-radius:9px; padding:7px 10px; font-size:12px; margin-bottom:8px; word-break:break-word;
}
.bu-card {
  border:1px solid var(--border); border-radius:11px; background:var(--surface);
  margin-bottom:9px; overflow:hidden;
}
.bu-card.v-pass { border-color:rgba(5,150,105,.45); }
.bu-card.v-fail { border-color:rgba(220,38,38,.5); }
.bu-card.v-manual { border-color:rgba(217,119,6,.45); }
.bu-card-head {
  display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px;
  padding:8px 11px; border-bottom:1px solid var(--border); background:var(--surface-2);
}
.bu-card-body { padding:9px 11px; font-size:12px; display:flex; flex-direction:column; gap:7px; }
.bu-pad-box {
  border:1px solid var(--border); background:var(--surface-2); border-radius:8px; padding:7px 9px;
}
.bu-pad-row { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
.bu-inputs { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.bu-num {
  width:104px; border:1px solid var(--border-strong); background:var(--surface); color:var(--text);
  border-radius:7px; padding:4px 7px; font-family:ui-monospace,Consolas,monospace; font-size:12px;
}
.bu-note {
  flex:1 1 150px; min-width:0; border:1px solid var(--border); background:var(--surface); color:var(--text);
  border-radius:7px; padding:4px 8px; font-size:12px;
}
.bu-verdict {
  font-family:ui-monospace,Consolas,monospace; font-size:11px; font-weight:700;
  padding:2px 8px; border-radius:99px; border:1px solid var(--border);
}
.bu-verdict.v-pass { border-color:rgba(5,150,105,.45); background:var(--ok-soft); color:var(--ok); }
.bu-verdict.v-fail { border-color:rgba(220,38,38,.5); background:var(--danger-soft); color:var(--danger); }
.bu-verdict.v-manual { border-color:rgba(217,119,6,.45); background:var(--warn-soft); color:var(--warn); }
.bu-verdict.v-pending { background:var(--surface-2); color:var(--muted); }
.bu-fault {
  border:1px solid rgba(220,38,38,.42); background:var(--danger-soft); border-radius:9px;
  padding:8px 10px; display:flex; flex-direction:column; gap:6px;
}
.bu-fault-item {
  border:1px solid var(--border); background:var(--surface); border-radius:7px; padding:6px 8px;
}

.fab { margin-bottom:12px; padding:16px; background:var(--surface); border:1px solid var(--border); border-radius:14px; }
.fab-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.fab h2 { font-size:16px; letter-spacing:-.02em; margin:0 auto 0 0; }
#ow-stamp { color:var(--warn); background:var(--warn-soft); padding:4px 10px; border-radius:6px; }
#ow-stamp.ready { color:var(--ok); background:var(--ok-soft); }
.fab-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:14px 0 8px; }
.fab-grid div { display:flex; flex-direction:column; justify-content:space-between; padding-left:12px; border-left:2px solid currentColor; font-size:12px; }
.fab-grid b { font:600 22px/1.4 ui-monospace,Consolas,monospace; }
.fab progress { width:100%; display:block; height:7px; accent-color:var(--teal); }
.fab p { color:var(--sub); margin:8px 0 0; font-size:12px; }
.chk-wrap { gap:2px; font-size:11px; white-space:nowrap; }
.card-head .title { text-align:left; background:none; border:0; padding:0; cursor:pointer; }
.card-body,.banner,.fab,.brand-row { overflow-wrap:anywhere; }
[data-view="engineer"] .card { margin-bottom:2px; border-radius:5px; }
[data-view="engineer"] .card-head { padding:4px 6px; gap:4px; border:0; }
[data-view="engineer"] .card-head .title { font:12px ui-monospace,Consolas,monospace; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex-basis:90px; }
[data-view="engineer"] .ow-ai { padding:2px 5px; font-size:11px; }
[data-view="engineer"] .card:not(.selected) .card-body,
[data-view="engineer"] .card-head .auth { display:none; }
@media (min-width: 671px) {
  [data-view="engineer"] .card-head { display:grid; grid-template-columns:auto auto 62px 45px 68px minmax(0,1fr) auto; }
  [data-view="engineer"] .card-head .pill.board,
  [data-view="engineer"] .card-head .pill.warn { grid-row:2; grid-column:span 3; }
  [data-view="engineer"] .card-head .badge { text-align:center; }
  [data-view="engineer"] .card-head .title { grid-column:6; grid-row:1; }
  [data-view="engineer"] .ow-ai { grid-column:7; grid-row:1; }
}
@media (max-width: 670px) { .fab-grid { grid-template-columns:repeat(2,1fr); } }
@media (max-width: 1023px) {
  .workspace { grid-template-columns:minmax(0, 1fr); }
  .pane-left { position:static; }
  .canvas-stage { height:360px; }
}
@media (max-width: 520px) {
  .app-shell { padding:8px 10px 24px; }
  .topbar { padding:10px 12px; }
  .banner { padding:11px 12px; }
  .canvas-stage { height:300px; }
  .proj-title { font-size:14.5px; }
  .verdict { font-size:15px; }
  .btn { padding:5px 8px; font-size:11.5px; }
  .tab { padding:4px 8px; font-size:11.5px; }
}
`;

// Pure safe DOM client script: zero innerHTML / outerHTML / insertAdjacentHTML / eval.
function clientScript(en: boolean) {
  const label = (zh: string, english: string) => JSON.stringify(en ? english : zh);
  return `(function () {
  'use strict';
  var dataEl = document.getElementById('ohmwatch-report-data');
  if (!dataEl) return;
  var DATA;
  try { DATA = JSON.parse(dataEl.textContent || '{}'); } catch (_) { return; }

  var memStore = Object.create(null);
  function safeGet(k) {
    try { return window.localStorage.getItem(k); } catch (_) { return Object.prototype.hasOwnProperty.call(memStore, k) ? memStore[k] : null; }
  }
  function safeSet(k, v) {
    memStore[k] = String(v);
    try { window.localStorage.setItem(k, String(v)); return true; } catch (_) { return false; }
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }
  function showToast(msg) {
    var t = document.getElementById('ow-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  // Include evidence and scan identity so reused rule IDs cannot inherit another review.
  var identity = JSON.stringify([DATA.meta, DATA.review.stageHashes, DATA.findings]);
  var hash = 2166136261;
  for (var hi = 0; hi < identity.length; hi++) hash = Math.imul(hash ^ identity.charCodeAt(hi), 16777619);
  var stateKey = 'ohmwatch_offline_chk_v2:' + (DATA.meta.sourceHash || '') + ':' + (hash >>> 0).toString(16);
  var checkedSet = new Set(), plannedSet = new Set();
  try {
    var saved = JSON.parse(safeGet(stateKey) || '{}');
    DATA.findings.forEach(function (f) {
      if (saved[f.id] === 'verified') checkedSet.add(f.id);
      else if (saved[f.id] === 'planned') plannedSet.add(f.id);
    });
  } catch (_) {}

  function updateGate() {
    var blockers = DATA.findings.filter(function (f) { return f.conclusion === 'FAIL'; });
    var remaining = blockers.filter(function (f) { return !checkedSet.has(f.id); }).length;
    var allReviewed = checkedSet.size > 0 && checkedSet.size === DATA.findings.length;
    var ready = remaining === 0 && (blockers.length > 0 || allReviewed);
    var stamp = document.getElementById('ow-stamp');
    stamp.classList.toggle('ready', !!ready);
    stamp.textContent = ready ? ${label('✓ 投板放行就绪 · 阻断项已核验', '✓ Ready for Fab · Blockers reviewed')}
      : remaining ? ${label('待解除阻断 · ', 'Open blockers · ')} + remaining
      : ${label('待人工复核', 'Manual review pending')};
    document.getElementById('ow-progress').value = checkedSet.size;
    document.getElementById('ow-count').textContent = checkedSet.size + ' / ' + DATA.findings.length;
  }

  function saveChecked() {
    var marks = Object.create(null);
    checkedSet.forEach(function (id) { marks[id] = 'verified'; });
    plannedSet.forEach(function (id) { marks[id] = 'planned'; });
    if (!safeSet(stateKey, JSON.stringify(marks))) {
      showToast(${label('浏览器禁止本地存储，进度仅本页有效，请复制清单。', 'Storage unavailable. Copy your checklist before closing this page.')});
    }
    updateGate();
  }

  var state = {
    theme: safeGet('ohmwatch_offline_theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
    boardId: (DATA.boards && DATA.boards[0]) ? DATA.boards[0].boardId : '',
    canvasMode: (DATA.boards && DATA.boards[0] && DATA.boards[0].pcb && DATA.boards[0].pcb.hasPcb) ? 'pcb' : 'schematic',
    rightTab: 'findings',
    sev: 'all',
    stage: 'all',
    conc: 'all',
    chkFilter: 'all',
    query: '',
    selectedFindingId: null,
    selectedDes: null,
    selectedNet: null,
    onlyCanvasMatch: false,
    crosshairMil: null,
    zoom: 1,
    panX: 0,
    panY: 0,
    layers: { top: true, bottom: true, inner: true, vias: true, pads: true, silk: true, outline: true }
  };

  function applyTheme(t) {
    state.theme = t === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    safeSet('ohmwatch_offline_theme', state.theme);
    var btn = document.getElementById('ow-theme-btn');
    if (btn) btn.textContent = state.theme === 'dark' ? ${label('浅色主题', 'Light theme')} : ${label('深色主题', 'Dark theme')};
    requestRender();
  }

  var boardsById = Object.create(null);
  (DATA.boards || []).forEach(function (b) { boardsById[b.boardId] = b; });
  var findingsById = Object.create(null);
  (DATA.findings || []).forEach(function (f) { findingsById[f.id] = f; });

  function currentBoard() {
    return boardsById[state.boardId] || (DATA.boards && DATA.boards[0]) || null;
  }

  var layoutCache = new Map();
  var LAYOUT_CACHE_MAX = 4;
  var SECTION_NAMES = [${label('电源', 'Power')}, ${label('核心 IC', 'Core ICs')}, ${label('连接器', 'Connectors')}, ${label('分立/无源', 'Discrete / passive')}];
  var OVERVIEW_LIMIT = 16;

  function arrayMinMax(arr) {
    var lo = arr[0];
    var hi = arr[0];
    for (var i = 1; i < arr.length; i++) {
      var v = arr[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return [lo, hi];
  }

  function buildSchematicLayout(board, focusNet) {
    var cacheKey = board.boardId + '|' + (focusNet || '');
    if (layoutCache.has(cacheKey)) {
      var cached = layoutCache.get(cacheKey);
      layoutCache.delete(cacheKey);
      layoutCache.set(cacheKey, cached);
      return cached;
    }
    var records = Object.create(null);
    var order = [];
    for (var i = 0; i < board.components.length; i++) {
      var c = board.components[i];
      var dName = board.desNames[c[0]] || ('P' + i);
      var key = dName.toUpperCase();
      if (!records[key]) {
        records[key] = { des: dName, pn: c[1], val: c[2], fp: c[3], cls: c[4], cat: c[5], names: new Set(), count: 0, pins: [] };
        order.push(records[key]);
      }
    }
    var networks = [];
    for (var ni = 0; ni < board.nets.length; ni++) {
      var net = board.nets[ni];
      var nName = board.netNames[net[0]] || '';
      var kind = net[1];
      var pins = [];
      for (var pi = 0; pi < net[2].length; pi++) {
        var p = net[2][pi];
        var pDes = board.desNames[p[0]] || '';
        if (!pDes) continue;
        var pKey = pDes.toUpperCase();
        var rec = records[pKey];
        if (!rec) {
          rec = { des: pDes, pn: '', val: '', fp: '', cls: '', cat: 3, names: new Set(), count: 0, pins: [] };
          records[pKey] = rec;
          order.push(rec);
        }
        rec.names.add(nName);
        rec.pins.push({ pinNo: p[1], pinName: p[2], net: nName });
        pins.push({ key: pKey, slot: rec.count++, pinNo: p[1], pinName: p[2] });
      }
      networks.push({ name: nName, kind: kind, pins: pins });
    }
    var cols = Math.max(1, Math.ceil(Math.sqrt(order.length)));
    var groups = [[], [], [], []];
    for (var oi = 0; oi < order.length; oi++) {
      var g = order[oi].cat;
      groups[g >= 0 && g <= 3 ? g : 3].push(order[oi]);
    }
    var row = 0;
    var boxes = [];
    var byDes = Object.create(null);
    for (var cat = 0; cat < 4; cat++) {
      var grp = groups[cat];
      var startRow = row;
      row += Math.ceil(grp.length / cols);
      for (var gi = 0; gi < grp.length; gi++) {
        var r = grp[gi];
        var box = {
          des: r.des, key: r.des.toUpperCase(), pn: r.pn, val: r.val, fp: r.fp, cat: cat,
          names: r.names, pins: r.pins, count: Math.max(1, r.count),
          x: 64 + (gi % cols) * 264,
          y: 92 + (startRow + Math.floor(gi / cols)) * 148,
          w: 204, h: 56
        };
        boxes.push(box);
        byDes[box.key] = box;
      }
    }
    var routes = [];
    for (var ri = 0; ri < networks.length; ri++) {
      var nw = networks[ri];
      var active = Boolean(focusNet && nw.name === focusNet);
      var visible = active ? nw.pins : nw.pins.slice(0, OVERVIEW_LIMIT);
      var ports = [];
      var firstBox = null;
      for (var vi = 0; vi < visible.length; vi++) {
        var b = byDes[visible[vi].key];
        if (!b) continue;
        if (!firstBox) firstBox = b;
        ports.push({ x: b.x + 6 + (visible[vi].slot + 0.5) * (b.w - 12) / b.count, y: b.y });
      }
      var lane = 12 + (ri % 12) * 3;
      var spine = firstBox ? firstBox.x - lane : 0;
      var rowsMap = new Map();
      var segments = [];
      for (var pti = 0; pti < ports.length; pti++) {
        var pt = ports[pti];
        var busY = pt.y - lane;
        segments.push([pt.x, pt.y, pt.x, busY]);
        var xs = rowsMap.get(busY);
        if (!xs) { xs = []; rowsMap.set(busY, xs); }
        xs.push(pt.x);
      }
      var rowYs = [];
      rowsMap.forEach(function (xsList, busY) {
        rowYs.push(busY);
        if (rowsMap.size > 1) xsList.push(spine);
        if (xsList.length > 1) {
          var mmX = arrayMinMax(xsList);
          segments.push([mmX[0], busY, mmX[1], busY]);
        }
      });
      if (rowYs.length > 1) {
        var mmY = arrayMinMax(rowYs);
        segments.push([spine, mmY[0], spine, mmY[1]]);
      }
      routes.push({ name: nw.name, kind: nw.kind, active: active, ports: ports, segments: segments, pins: nw.pins });
    }
    routes.sort(function (a, b) { return (a.active ? 1 : 0) - (b.active ? 1 : 0); });
    var result = { boxes: boxes, byDes: byDes, routes: routes, width: Math.max(400, cols * 264 + 64), height: Math.max(300, row * 148 + 48) };
    if (layoutCache.size >= LAYOUT_CACHE_MAX) {
      layoutCache.delete(layoutCache.keys().next().value);
    }
    layoutCache.set(cacheKey, result);
    return result;
  }

  function pcbBounds(board) {
    if (!board || !board.pcb || !board.pcb.hasPcb) return null;
    if (board.pcb.outline) {
      return { minX: board.pcb.outline[0], minY: board.pcb.outline[1], maxX: board.pcb.outline[2], maxY: board.pcb.outline[3] };
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var i;
    for (i = 0; i < board.pcb.traces.length; i++) {
      var t = board.pcb.traces[i];
      if (t[1] < minX) minX = t[1]; if (t[3] < minX) minX = t[3];
      if (t[1] > maxX) maxX = t[1]; if (t[3] > maxX) maxX = t[3];
      if (t[2] < minY) minY = t[2]; if (t[4] < minY) minY = t[4];
      if (t[2] > maxY) maxY = t[2]; if (t[4] > maxY) maxY = t[4];
    }
    for (i = 0; i < board.pcb.pads.length; i++) {
      var p = board.pcb.pads[i];
      if (p[1] < minX) minX = p[1]; if (p[1] > maxX) maxX = p[1];
      if (p[2] < minY) minY = p[2]; if (p[2] > maxY) maxY = p[2];
    }
    for (i = 0; i < board.pcb.vias.length; i++) {
      var v = board.pcb.vias[i];
      if (v[0] < minX) minX = v[0]; if (v[0] > maxX) maxX = v[0];
      if (v[1] < minY) minY = v[1]; if (v[1] > maxY) maxY = v[1];
    }
    for (i = 0; i < board.pcb.pcbComps.length; i++) {
      var c = board.pcb.pcbComps[i];
      if (c[1] < minX) minX = c[1]; if (c[1] > maxX) maxX = c[1];
      if (c[2] < minY) minY = c[2]; if (c[2] > maxY) maxY = c[2];
    }
    if (!Number.isFinite(minX)) return null;
    if (maxX <= minX) { minX -= 50; maxX += 50; }
    if (maxY <= minY) { minY -= 50; maxY += 50; }
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
  }

  function boardFindings(boardId) {
    var multi = (DATA.boards || []).length > 1;
    return (DATA.findings || []).filter(function (f) {
      return !multi || !f.boardId || f.boardId === boardId;
    });
  }

  function getIssueSeverityByDes(boardId) {
    var map = Object.create(null);
    var list = boardFindings(boardId);
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var rank = (f.conclusion === 'FAIL' || f.severity === 'critical') ? 2 : 1;
      for (var j = 0; j < f.designators.length; j++) {
        var k = f.designators[j].toUpperCase();
        if (!map[k] || rank > map[k]) map[k] = rank;
      }
    }
    return map;
  }

  function getHighlightTargets() {
    var desSet = new Set();
    var netSet = new Set();
    if (state.selectedDes) desSet.add(state.selectedDes.toUpperCase());
    if (state.selectedNet) netSet.add(state.selectedNet);
    var sf = state.selectedFindingId ? findingsById[state.selectedFindingId] : null;
    if (sf && ((DATA.boards || []).length <= 1 || !sf.boardId || sf.boardId === state.boardId)) {
      sf.designators.forEach(function (d) { desSet.add(d.toUpperCase()); });
      sf.nets.forEach(function (n) { netSet.add(n); });
    }
    return { desSet: desSet, netSet: netSet };
  }

  var canvas = document.getElementById('ow-canvas');
  var canvasStage = document.getElementById('ow-canvas-stage');
  var renderScheduled = false;
  var lastViewport = null;

  function requestRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    window.requestAnimationFrame(function () {
      renderScheduled = false;
      renderCanvas();
    });
  }

  function updateCanvasChrome() {
    var board = currentBoard();
    var hasPcb = Boolean(board && board.pcb && board.pcb.hasPcb);
    var badges = document.getElementById('ow-canvas-badges');
    var emptyEl = document.getElementById('ow-canvas-empty');
    var layerBar = document.getElementById('ow-layer-bar');
    var btnSch = document.getElementById('ow-mode-sch');
    var btnPcb = document.getElementById('ow-mode-pcb');
    if (btnSch) btnSch.classList.toggle('active', state.canvasMode === 'schematic');
    if (btnPcb) btnPcb.classList.toggle('active', state.canvasMode === 'pcb');
    if (layerBar) layerBar.classList.toggle('hidden', state.canvasMode !== 'pcb' || !hasPcb);

    if (badges) {
      clearNode(badges);
      if (state.canvasMode === 'schematic') {
        badges.appendChild(el('span', 'c-badge', ${label('逻辑拓扑示意图（无原生原理图坐标，非原图排版）', 'Logical topology only. Original schematic coordinates unavailable.')}));
      } else if (hasPcb) {
        badges.appendChild(el('span', 'c-badge', ${label('PCB 2D 物理板图（坐标单位 mil）', 'PCB geometry (mil)')}));
        if (board.pcb.truncation && board.pcb.truncation.truncated) {
          badges.appendChild(el('span', 'c-badge warn', ${label('已裁剪显示 ', 'Showing ')} + board.pcb.truncation.shownTotal + '/' + board.pcb.truncation.rawTotal + ${label(' 条图元（不影响完整告警列表）', ' primitives (all findings retained)')}));
        }
      }
    }

    if (emptyEl) {
      clearNode(emptyEl);
      if (state.canvasMode === 'pcb' && !hasPcb) {
        emptyEl.classList.remove('hidden');
        emptyEl.appendChild(el('strong', '', ${label('UNKNOWN · 无 PCB 几何数据', 'UNKNOWN · No PCB geometry')}));
        emptyEl.appendChild(el('div', '', ${label('当前快照未包含 PCB 走线/焊盘/板框几何，无法绘制物理板图。', 'No traces, pads or outline in the snapshot.')}));
        var swBtn = el('button', 'btn primary', ${label('切换到原理图逻辑拓扑视图', 'Show schematic topology')});
        swBtn.type = 'button';
        swBtn.addEventListener('click', function () { setCanvasMode('schematic'); });
        emptyEl.appendChild(swBtn);
      } else if (state.canvasMode === 'schematic' && (!board || (board.components.length === 0 && board.nets.length === 0))) {
        emptyEl.classList.remove('hidden');
        emptyEl.appendChild(el('strong', '', ${label('UNKNOWN · 无原理图器件与网表数据', 'UNKNOWN · No schematic components or netlist')}));
        emptyEl.appendChild(el('div', '', ${label('当前报告未附带原理图快照，可继续在右侧查看全部告警与规则矩阵。', 'No schematic snapshot. Findings and rules remain available.')}));
      } else {
        emptyEl.classList.add('hidden');
      }
    }
  }

  function renderCanvas() {
    updateCanvasChrome();
    if (!canvas || !canvasStage) return;
    var board = currentBoard();
    var rect = canvasStage.getBoundingClientRect();
    var cw = Math.max(1, Math.floor(rect.width));
    var ch = Math.max(1, Math.floor(rect.height));
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== cw * dpr || canvas.height !== ch * dpr) {
      canvas.width = cw * dpr;
      canvas.height = ch * dpr;
    }
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var isDark = state.theme === 'dark';
    ctx.fillStyle = isDark ? '#0a0e16' : '#f6f8fb';
    ctx.fillRect(0, 0, cw, ch);

    if (!board) return;
    var bounds = null;
    var schLayout = null;
    if (state.canvasMode === 'schematic') {
      if (board.components.length === 0 && board.nets.length === 0) return;
      schLayout = buildSchematicLayout(board, state.selectedNet);
      bounds = { minX: 0, minY: 0, maxX: schLayout.width, maxY: schLayout.height };
    } else {
      bounds = pcbBounds(board);
      if (!bounds) return;
    }

    // Subtle background dot grid
    ctx.fillStyle = isDark ? 'rgba(150,162,178,0.12)' : 'rgba(28,36,48,0.08)';
    var step = Math.max(18, Math.min(48, 26 * state.zoom));
    var ox = ((state.panX % step) + step) % step;
    var oy = ((state.panY % step) + step) % step;
    for (var gx = ox; gx < cw; gx += step) {
      for (var gy = oy; gy < ch; gy += step) ctx.fillRect(gx, gy, 1.2, 1.2);
    }

    var bw = Math.max(1, bounds.maxX - bounds.minX);
    var bh = Math.max(1, bounds.maxY - bounds.minY);
    var fitScale = Math.min((cw - 64) / bw, (ch - 64) / bh);
    var scale = fitScale * state.zoom;
    var cx = cw / 2 + state.panX;
    var cy = ch / 2 + state.panY;
    var midX = (bounds.minX + bounds.maxX) / 2;
    var midY = (bounds.minY + bounds.maxY) / 2;
    var flipY = state.canvasMode === 'pcb';
    var toX = function (wx) { return cx + (wx - midX) * scale; };
    var toY = function (wy) { return flipY ? cy - (wy - midY) * scale : cy + (wy - midY) * scale; };
    var fromX = function (sx) { return midX + (sx - cx) / scale; };
    var fromY = function (sy) { return flipY ? midY - (sy - cy) / scale : midY + (sy - cy) / scale; };

    lastViewport = { toX: toX, toY: toY, fromX: fromX, fromY: fromY, scale: scale, fitScale: fitScale, midX: midX, midY: midY, flipY: flipY, cw: cw, ch: ch, schLayout: schLayout };
    var hl = getHighlightTargets();
    var hasFocus = hl.desSet.size > 0 || hl.netSet.size > 0;
    var issueMap = getIssueSeverityByDes(board.boardId);

    if (state.canvasMode === 'schematic' && schLayout) {
      var netColors = { p: isDark ? '#f87171' : '#dc2626', g: isDark ? '#34d399' : '#059669', s: isDark ? '#64748b' : '#94a3b8' };
      for (var ri = 0; ri < schLayout.routes.length; ri++) {
        var rt = schLayout.routes[ri];
        var isNetHl = hl.netSet.has(rt.name);
        ctx.globalAlpha = isNetHl ? 1 : (hasFocus ? 0.14 : 0.62);
        ctx.strokeStyle = ctx.fillStyle = isNetHl ? (isDark ? '#5b8cff' : '#2563eb') : (netColors[rt.kind] || netColors.s);
        ctx.lineWidth = isNetHl ? 2.4 : 1;
        ctx.beginPath();
        for (var si = 0; si < rt.segments.length; si++) {
          var sg = rt.segments[si];
          ctx.moveTo(toX(sg[0]), toY(sg[1]));
          ctx.lineTo(toX(sg[2]), toY(sg[3]));
        }
        ctx.stroke();
        for (var pi = 0; pi < rt.ports.length; pi++) {
          ctx.beginPath();
          ctx.arc(toX(rt.ports[pi].x), toY(rt.ports[pi].y - 2), Math.min(isNetHl ? 4 : 2.8, Math.max(1.5, 3.5 * scale)), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      var lastCat = -1;
      for (var bi = 0; bi < schLayout.boxes.length; bi++) {
        var box = schLayout.boxes[bi];
        var sx = toX(box.x), sy = toY(box.y), sw = box.w * scale, sh = box.h * scale;
        ctx.globalAlpha = 1;
        if (lastCat !== box.cat && sw > 36) {
          ctx.fillStyle = isDark ? '#9aa7bd' : '#475569';
          ctx.font = '600 ' + Math.max(10, Math.min(13, 12 * scale)) + 'px system-ui, sans-serif';
          ctx.fillText(SECTION_NAMES[box.cat] || '', sx, toY(box.y - 58));
          lastCat = box.cat;
        }
        var netTouch = false;
        hl.netSet.forEach(function (n) { if (box.names.has(n)) netTouch = true; });
        var isSel = hl.desSet.has(box.key) || netTouch;
        if (hasFocus && !isSel) ctx.globalAlpha = 0.30;
        var sevRank = issueMap[box.key] || 0;
        ctx.fillStyle = isDark ? '#161d2b' : '#ffffff';
        ctx.strokeStyle = isSel
          ? (isDark ? '#5b8cff' : '#2563eb')
          : sevRank === 2
            ? (isDark ? '#f87171' : '#dc2626')
            : sevRank === 1
              ? (isDark ? '#fbbf24' : '#d97706')
              : (isDark ? '#2a354b' : '#cbd5e1');
        ctx.lineWidth = isSel ? 2.4 : (sevRank ? 1.6 : 1);
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(sx, sy, sw, sh, Math.max(3, 6 * scale));
        else ctx.rect(sx, sy, sw, sh);
        ctx.fill();
        ctx.stroke();
        if (sw > 32) {
          ctx.fillStyle = isDark ? '#edf2fa' : '#0f172a';
          ctx.font = '600 ' + Math.max(9, Math.min(13, 11 * scale)) + 'px ui-monospace, Consolas, monospace';
          ctx.fillText(box.des, sx + 7 * scale, sy + 18 * scale, sw - 14 * scale);
          ctx.fillStyle = isDark ? '#9aa7bd' : '#64748b';
          ctx.font = Math.max(8, Math.min(11, 9.5 * scale)) + 'px system-ui, sans-serif';
          ctx.fillText(box.pn || box.val || box.fp || '', sx + 7 * scale, sy + 37 * scale, sw - 14 * scale);
        }
      }
      ctx.globalAlpha = 1;
    } else if (state.canvasMode === 'pcb') {
      var pcb = board.pcb;
      var ly = state.layers;
      if (ly.outline && pcb.outline) {
        var ob = pcb.outline;
        ctx.strokeStyle = '#a855f7';
        ctx.lineWidth = 1.6;
        ctx.strokeRect(toX(ob[0]), toY(ob[3]), (ob[2] - ob[0]) * scale, (ob[3] - ob[1]) * scale);
      }
      for (var ci = 0; ci < pcb.copper.length; ci++) {
        var ca = pcb.copper[ci];
        if (ca[0] === 1 && !ly.top) continue;
        if (ca[0] === 2 && !ly.bottom) continue;
        if (ca[0] > 2 && !ly.inner) continue;
        var cNet = ca[5] >= 0 ? board.netNames[ca[5]] : '';
        var cHl = cNet && hl.netSet.has(cNet);
        ctx.fillStyle = cHl ? 'rgba(45,212,191,0.22)' : (ca[0] === 1 ? 'rgba(239,68,68,0.11)' : ca[0] === 2 ? 'rgba(59,130,246,0.11)' : 'rgba(245,158,11,0.09)');
        ctx.fillRect(toX(ca[1]), toY(ca[4]), (ca[3] - ca[1]) * scale, (ca[4] - ca[2]) * scale);
      }
      ctx.lineCap = 'round';
      for (var ti = 0; ti < pcb.traces.length; ti++) {
        var tr = pcb.traces[ti];
        if (tr[0] === 1 && !ly.top) continue;
        if (tr[0] === 2 && !ly.bottom) continue;
        if (tr[0] > 2 && !ly.inner) continue;
        var tNet = tr[6] >= 0 ? board.netNames[tr[6]] : '';
        var tHl = Boolean(tNet && hl.netSet.has(tNet));
        ctx.globalAlpha = tHl ? 1 : (hasFocus ? 0.28 : 0.92);
        ctx.strokeStyle = tHl ? '#14b8a6' : (tr[0] === 1 ? '#ef4444' : tr[0] === 2 ? '#3b82f6' : '#f59e0b');
        ctx.lineWidth = Math.max(1, (tr[5] || 6) * scale * (tHl ? 1.6 : 1));
        ctx.beginPath();
        ctx.moveTo(toX(tr[1]), toY(tr[2]));
        ctx.lineTo(toX(tr[3]), toY(tr[4]));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (ly.pads) {
        for (var pdi = 0; pdi < pcb.pads.length; pdi++) {
          var pd = pcb.pads[pdi];
          if (pd[0] === 1 && !ly.top && pd[5] <= 0) continue;
          if (pd[0] === 2 && !ly.bottom && pd[5] <= 0) continue;
          var pDes = pd[6] >= 0 ? board.desNames[pd[6]] : '';
          var pNet = pd[7] >= 0 ? board.netNames[pd[7]] : '';
          var pHl = Boolean((pDes && hl.desSet.has(pDes.toUpperCase())) || (pNet && hl.netSet.has(pNet)));
          ctx.globalAlpha = pHl ? 1 : (hasFocus ? 0.35 : 0.95);
          ctx.fillStyle = pHl ? '#14b8a6' : (pd[5] > 0 ? '#eab308' : pd[0] === 2 ? '#60a5fa' : '#f87171');
          var pw = Math.max(2.6, (pd[3] || 24) * scale);
          var ph = Math.max(2.6, (pd[4] || 24) * scale);
          ctx.fillRect(toX(pd[1]) - pw / 2, toY(pd[2]) - ph / 2, pw, ph);
        }
      }
      ctx.globalAlpha = 1;
      if (ly.vias) {
        for (var vi = 0; vi < pcb.vias.length; vi++) {
          var v = pcb.vias[vi];
          var vNet = v[4] >= 0 ? board.netNames[v[4]] : '';
          var vHl = Boolean(vNet && hl.netSet.has(vNet));
          var vx = toX(v[0]), vy = toY(v[1]);
          ctx.fillStyle = vHl ? '#14b8a6' : '#eab308';
          ctx.beginPath();
          ctx.arc(vx, vy, Math.max(2, (v[2] / 2) * scale), 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = isDark ? '#0a0e16' : '#ffffff';
          ctx.beginPath();
          ctx.arc(vx, vy, Math.max(1, (v[3] / 2) * scale), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (ly.silk) {
        ctx.font = '600 10px ui-monospace, Consolas, monospace';
        for (var pci = 0; pci < pcb.pcbComps.length; pci++) {
          var pc = pcb.pcbComps[pci];
          var cDes = pc[3] >= 0 ? board.desNames[pc[3]] : '';
          if (!cDes) continue;
          var pcHl = hl.desSet.has(cDes.toUpperCase());
          var cRank = issueMap[cDes.toUpperCase()] || 0;
          ctx.fillStyle = pcHl
            ? '#14b8a6'
            : cRank === 2
              ? (isDark ? '#f87171' : '#dc2626')
              : cRank === 1
                ? (isDark ? '#fbbf24' : '#d97706')
                : (isDark ? 'rgba(232,237,245,0.78)' : 'rgba(15,23,42,0.76)');
          ctx.fillText(cDes, toX(pc[1]) + 4, toY(pc[2]) - 4);
        }
      }
      if (state.crosshairMil) {
        var chx = toX(state.crosshairMil.x);
        var chy = toY(state.crosshairMil.y);
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(chx, chy, 13, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(chx - 20, chy); ctx.lineTo(chx - 6, chy);
        ctx.moveTo(chx + 6, chy); ctx.lineTo(chx + 20, chy);
        ctx.moveTo(chx, chy - 20); ctx.lineTo(chx, chy - 6);
        ctx.moveTo(chx, chy + 6); ctx.lineTo(chx, chy + 20);
        ctx.stroke();
      }
    }
    var zLabel = document.getElementById('ow-zoom-label');
    if (zLabel) zLabel.textContent = Math.round(state.zoom * 100) + '%';
  }

  function centerOnWorld(wx, wy, targetZoom) {
    if (!lastViewport) renderCanvas();
    if (!lastViewport) return;
    if (typeof targetZoom === 'number') state.zoom = Math.max(0.4, Math.min(8, targetZoom));
    var scale = lastViewport.fitScale * state.zoom;
    state.panX = -(wx - lastViewport.midX) * scale;
    state.panY = lastViewport.flipY ? (wy - lastViewport.midY) * scale : -(wy - lastViewport.midY) * scale;
    requestRender();
  }

  function focusTargetsOnCanvas(designators, nets, pcbRegion) {
    var board = currentBoard();
    if (!board) return;
    state.crosshairMil = null;
    if (state.canvasMode === 'pcb' && board.pcb && board.pcb.hasPcb) {
      if (pcbRegion && typeof pcbRegion === 'object' && typeof pcbRegion.x === 'number' && typeof pcbRegion.y === 'number') {
        var mx = pcbRegion.x * 39.3701;
        var my = pcbRegion.y * 39.3701;
        state.crosshairMil = { x: mx, y: my };
        centerOnWorld(mx, my, Math.max(state.zoom, 2.2));
        return;
      }
      var desSet = new Set((designators || []).map(function (d) { return d.toUpperCase(); }));
      var netSet = new Set(nets || []);
      var sx = 0, sy = 0, cnt = 0;
      for (var i = 0; i < board.pcb.pcbComps.length; i++) {
        var c = board.pcb.pcbComps[i];
        var cd = c[3] >= 0 ? board.desNames[c[3]].toUpperCase() : '';
        if (desSet.has(cd)) { sx += c[1]; sy += c[2]; cnt++; }
      }
      if (cnt === 0) {
        for (var j = 0; j < board.pcb.pads.length; j++) {
          var p = board.pcb.pads[j];
          var pd = p[6] >= 0 ? board.desNames[p[6]].toUpperCase() : '';
          var pn = p[7] >= 0 ? board.netNames[p[7]] : '';
          if (desSet.has(pd) || netSet.has(pn)) { sx += p[1]; sy += p[2]; cnt++; }
        }
      }
      if (cnt === 0) {
        for (var k = 0; k < board.pcb.traces.length; k++) {
          var t = board.pcb.traces[k];
          var tn = t[6] >= 0 ? board.netNames[t[6]] : '';
          if (netSet.has(tn)) { sx += (t[1] + t[3]) / 2; sy += (t[2] + t[4]) / 2; cnt++; }
        }
      }
      if (cnt > 0) {
        state.crosshairMil = { x: sx / cnt, y: sy / cnt };
        centerOnWorld(sx / cnt, sy / cnt, Math.max(state.zoom, 1.8));
      } else {
        requestRender();
      }
      return;
    }
    var layout = buildSchematicLayout(board, state.selectedNet);
    var dSet = new Set((designators || []).map(function (d) { return d.toUpperCase(); }));
    var nSet = new Set(nets || []);
    var bx = 0, by = 0, bc = 0;
    for (var bi = 0; bi < layout.boxes.length; bi++) {
      var box = layout.boxes[bi];
      var hit = dSet.has(box.key);
      if (!hit) nSet.forEach(function (n) { if (box.names.has(n)) hit = true; });
      if (hit) { bx += box.x + box.w / 2; by += box.y + box.h / 2; bc++; }
    }
    if (bc > 0) centerOnWorld(bx / bc, by / bc, Math.max(state.zoom, 1.4));
    else requestRender();
  }

  function renderInspector() {
    var box = document.getElementById('ow-inspector');
    if (!box) return;
    clearNode(box);
    var board = currentBoard();
    if (!state.selectedDes && !state.selectedNet) {
      box.appendChild(el('div', 'insp-meta', ${label('点击画布中的器件或网络可查看引脚、连通关系并高亮关联告警；点击右侧告警可在画布居中定位。', 'Select a component or net to inspect pins and related findings. Select a finding to center it on the canvas.')}));
      return;
    }
    var head = el('div', 'insp-head');
    var titleText = state.selectedDes ? (${label('已选器件: ', 'Selected component: ')} + state.selectedDes) : (${label('已选网络: ', 'Selected net: ')} + state.selectedNet);
    head.appendChild(el('strong', 'mono', titleText));
    var actions = el('div', 'canvas-tools');
    var filterBtn = el('button', state.onlyCanvasMatch ? 'btn sm active' : 'btn sm', state.onlyCanvasMatch ? ${label('已筛选关联告警', 'Related only')} : ${label('仅看关联告警', 'Filter related findings')});
    filterBtn.type = 'button';
    filterBtn.addEventListener('click', function () {
      state.onlyCanvasMatch = !state.onlyCanvasMatch;
      renderInspector();
      applyFindingFilters();
    });
    var clearBtn = el('button', 'btn sm', ${label('清除高亮', 'Clear highlight')});
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', function () {
      state.selectedDes = null;
      state.selectedNet = null;
      state.selectedFindingId = null;
      state.onlyCanvasMatch = false;
      state.crosshairMil = null;
      renderInspector();
      applyFindingFilters();
      requestRender();
    });
    actions.appendChild(filterBtn);
    actions.appendChild(clearBtn);
    head.appendChild(actions);
    box.appendChild(head);

    var scoped = boardFindings(state.boardId);
    var related = scoped.filter(function (f) {
      if (state.selectedDes && f.designators.some(function (d) { return d.toUpperCase() === state.selectedDes.toUpperCase(); })) return true;
      if (state.selectedNet && f.nets.indexOf(state.selectedNet) >= 0) return true;
      return false;
    });

    if (board && state.selectedDes) {
      var sch = buildSchematicLayout(board, state.selectedNet);
      var comp = sch.byDes[state.selectedDes.toUpperCase()];
      if (comp) {
        var metaParts = [comp.pn, comp.val, comp.fp, ${label('关联告警 ', 'Related findings: ')} + related.length + ${label(' 项', '')}].filter(Boolean);
        box.appendChild(el('div', 'insp-meta', metaParts.join(' · ')));
        if (comp.pins.length > 0) {
          var pWrap = el('div', 'insp-chips');
          comp.pins.slice(0, 14).forEach(function (p) {
            var ch = el('button', 'chip net', (p.pinNo || '?') + ':' + p.net);
            ch.type = 'button';
            ch.addEventListener('click', function () { selectCanvasNet(p.net); });
            pWrap.appendChild(ch);
          });
          if (comp.pins.length > 14) pWrap.appendChild(el('span', 'pill', '+' + (comp.pins.length - 14) + ${label(' 引脚', ' pins')}));
          box.appendChild(pWrap);
        }
      } else {
        box.appendChild(el('div', 'insp-meta', ${label('关联告警 ', 'Related findings: ')} + related.length + ${label(' 项', '')}));
      }
    } else if (board && state.selectedNet) {
      var netEntry = null;
      for (var i = 0; i < board.nets.length; i++) {
        if (board.netNames[board.nets[i][0]] === state.selectedNet) { netEntry = board.nets[i]; break; }
      }
      var kindLabel = netEntry ? (netEntry[1] === 'p' ? ${label('电源网络', 'Power net')} : netEntry[1] === 'g' ? ${label('地网络', 'Ground net')} : ${label('信号网络', 'Signal net')}) : ${label('网络', 'Net')};
      var pinCount = netEntry ? netEntry[2].length : 0;
      box.appendChild(el('div', 'insp-meta', kindLabel + ${label(' · 连接引脚 ', ' · Connected pins: ')} + pinCount + ${label(' 个 · 关联告警 ', ' · Related findings: ')} + related.length + ${label(' 项', '')}));
      if (netEntry && netEntry[2].length > 0) {
        var dWrap = el('div', 'insp-chips');
        var seen = Object.create(null);
        var shown = 0;
        for (var j = 0; j < netEntry[2].length && shown < 14; j++) {
          var dn = board.desNames[netEntry[2][j][0]] || '';
          if (!dn || seen[dn]) continue;
          seen[dn] = true; shown++;
          (function (desName) {
            var dc = el('button', 'chip dev', desName);
            dc.type = 'button';
            dc.addEventListener('click', function () { selectCanvasDes(desName); });
            dWrap.appendChild(dc);
          })(dn);
        }
        box.appendChild(dWrap);
      }
    }
  }

  function selectCanvasDes(des) {
    state.selectedDes = des;
    state.selectedNet = null;
    state.selectedFindingId = null;
    renderInspector();
    applyFindingFilters();
    focusTargetsOnCanvas([des], [], null);
  }

  function selectCanvasNet(net) {
    state.selectedNet = net;
    state.selectedDes = null;
    state.selectedFindingId = null;
    renderInspector();
    applyFindingFilters();
    focusTargetsOnCanvas([], [net], null);
  }

  function selectFinding(fid) {
    var f = findingsById[fid];
    if (!f) return;
    state.selectedFindingId = fid;
    state.selectedDes = null;
    state.selectedNet = null;
    state.onlyCanvasMatch = false;
    if (f.boardId && boardsById[f.boardId] && state.boardId !== f.boardId) {
      setBoard(f.boardId, true);
    }
    var board = currentBoard();
    if (f.stage === 'PCB' && board && board.pcb && board.pcb.hasPcb && state.canvasMode !== 'pcb') {
      state.canvasMode = 'pcb';
      state.zoom = 1; state.panX = 0; state.panY = 0;
    }
    renderInspector();
    applyFindingFilters();
    focusTargetsOnCanvas(f.designators, f.nets, f.pcbRegion);
  }

  function setCanvasMode(mode) {
    state.canvasMode = mode === 'pcb' ? 'pcb' : 'schematic';
    state.zoom = 1; state.panX = 0; state.panY = 0;
    state.crosshairMil = null;
    updateCanvasChrome();
    requestRender();
  }

  function setBoard(boardId, keepSelection) {
    if (!boardsById[boardId]) return;
    state.boardId = boardId;
    if (!keepSelection) {
      state.selectedDes = null;
      state.selectedNet = null;
      state.selectedFindingId = null;
      state.onlyCanvasMatch = false;
    }
    state.crosshairMil = null;
    state.zoom = 1; state.panX = 0; state.panY = 0;
    var b = currentBoard();
    if (state.canvasMode === 'pcb' && (!b || !b.pcb || !b.pcb.hasPcb)) {
      state.canvasMode = 'schematic';
    }
    var btns = document.querySelectorAll('[data-board-btn]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-board-btn') === boardId);
    }
    renderInspector();
    applyFindingFilters();
    renderBringupPanel();
    requestRender();
  }

  function boardFindings(boardId) {
    var multi = (DATA.boards || []).length > 1;
    var all = DATA.findings || [];
    if (!multi) return all;
    return all.filter(function (f) { return !f.boardId || f.boardId === boardId; });
  }

  function syncBoardScopedStats(visibleCount) {
    var multi = (DATA.boards || []).length > 1;
    var scoped = boardFindings(state.boardId);
    var sevCounts = { all: scoped.length, critical: 0, high: 0, medium: 0, low: 0 };
    var checkedInBoard = 0;
    for (var i = 0; i < scoped.length; i++) {
      var sf = scoped[i];
      if (sf.severity in sevCounts) sevCounts[sf.severity]++;
      if (checkedSet.has(sf.id)) checkedInBoard++;
    }
    var sevLabels = { all: ${label('全部', 'All')}, critical: ${label('致命', 'Critical')}, high: ${label('高危', 'High')}, medium: ${label('建议', 'Medium')}, low: ${label('提示', 'Low')} };
    var sevBtnsAll = document.querySelectorAll('[data-sev-btn]');
    for (var sb = 0; sb < sevBtnsAll.length; sb++) {
      var sv = sevBtnsAll[sb].getAttribute('data-sev-btn') || 'all';
      if (sv in sevLabels) sevBtnsAll[sb].textContent = sevLabels[sv] + ' (' + (sevCounts[sv] || 0) + ')';
    }
    var countEl = document.getElementById('ow-visible-count');
    if (countEl) countEl.textContent = ${label('显示 ', 'Showing ')} + visibleCount + ' / ' + scoped.length + ${label(' 项 · 已复核 ', ' · Reviewed ')} + checkedInBoard + ${label(' 项', '')};
    var fTab = document.querySelector('[data-rtab="findings"]');
    if (fTab) fTab.textContent = ${label('告警明细 (', 'Findings (')} + scoped.length + ')';

    var waiverRows = document.querySelectorAll('#ow-panel-waivers tbody tr[data-board]');
    var visibleWaivers = 0;
    for (var wi = 0; wi < waiverRows.length; wi++) {
      var wb = waiverRows[wi].getAttribute('data-board') || '';
      var showW = !multi || !wb || wb === state.boardId;
      waiverRows[wi].style.display = showW ? '' : 'none';
      if (showW) visibleWaivers++;
    }
    var wTab = document.querySelector('[data-rtab="waivers"]');
    if (wTab) wTab.textContent = ${label('豁免公示 (', 'Waivers (')} + (waiverRows.length ? visibleWaivers : (DATA.waivers || []).length) + ')';
    var wPanel = document.getElementById('ow-panel-waivers');
    if (wPanel && waiverRows.length > 0) {
      var wWrap = wPanel.querySelector('.table-wrap');
      if (wWrap) wWrap.style.display = visibleWaivers > 0 ? '' : 'none';
      var wEmpty = document.getElementById('ow-waivers-empty');
      if (!wEmpty) {
        wEmpty = el('div', 'empty hidden', ${label('当前子板无人工豁免项（Waivers = 0）。', 'No manual waivers on this board.')});
        wEmpty.id = 'ow-waivers-empty';
        wPanel.appendChild(wEmpty);
      }
      wEmpty.classList.toggle('hidden', visibleWaivers > 0);
    }
    var bpTab = document.querySelector('[data-rtab="bringup"]');
    if (bpTab) {
      var curBp = getCurrentBringupBoard();
      bpTab.textContent = ${label('上电点测 (', 'Bring-up (')} + (curBp && curBp.items ? curBp.items.length : 0) + ')';
    }
  }

  function applyFindingFilters() {
    var multi = (DATA.boards || []).length > 1;
    var cards = document.querySelectorAll('#list .card');
    var visibleCount = 0;
    var q = state.query.trim().toLowerCase();
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var fid = card.getAttribute('data-fid') || '';
      var f = findingsById[fid];
      var isDone = checkedSet.has(fid);
      card.classList.toggle('done', isDone);
      card.classList.toggle('selected', state.selectedFindingId === fid);
      var chk = card.querySelector('.ow-chk');
      if (chk) chk.checked = isDone;
      card.querySelector('.ow-plan').checked = plannedSet.has(fid);

      var canvasHit = false;
      if (f && (state.selectedDes || state.selectedNet)) {
        if (state.selectedDes && f.designators.some(function (d) { return d.toUpperCase() === state.selectedDes.toUpperCase(); })) canvasHit = true;
        if (state.selectedNet && f.nets.indexOf(state.selectedNet) >= 0) canvasHit = true;
      }
      card.classList.toggle('canvas-hit', canvasHit);

      var okBoard = !multi || !f || !f.boardId || f.boardId === state.boardId;
      var okSev = state.sev === 'all' || (card.getAttribute('data-sev') === state.sev);
      var okStage = state.stage === 'all' || (card.getAttribute('data-stage') === state.stage);
      var okConc = state.conc === 'all' || (card.getAttribute('data-conc') === state.conc);
      var okChk =
        state.chkFilter === 'all' ||
        (state.chkFilter === 'unchecked' && !isDone) ||
        (state.chkFilter === 'checked' && isDone) ||
        (state.chkFilter === 'stale' && card.getAttribute('data-stale') === '1');
      var okQ = !q || (card.getAttribute('data-search') || '').indexOf(q) >= 0;
      var okCanvas = !state.onlyCanvasMatch || canvasHit;

      var show = okBoard && okSev && okStage && okConc && okChk && okQ && okCanvas;
      card.style.display = show ? '' : 'none';
      if (show) visibleCount++;
    }
    var listEl = document.getElementById('list');
    if (listEl && cards.length > 0) {
      var listEmpty = document.getElementById('ow-list-empty');
      if (!listEmpty) {
        listEmpty = el('div', 'empty hidden', ${label('当前筛选条件下无匹配告警（可切换子板、调整筛选或清空搜索词）。', 'No matches. Change board, filters or search terms.')});
        listEmpty.id = 'ow-list-empty';
        listEl.appendChild(listEmpty);
      }
      listEmpty.classList.toggle('hidden', visibleCount > 0);
    }
    syncBoardScopedStats(visibleCount);

    var banner = document.getElementById('ow-canvas-filter-banner');
    if (banner) {
      clearNode(banner);
      if (state.onlyCanvasMatch && (state.selectedDes || state.selectedNet)) {
        banner.classList.remove('hidden');
        banner.appendChild(el('span', '', ${label('当前按画布对象筛选：', 'Canvas filter: ')} + (state.selectedDes || state.selectedNet)));
        var btn = el('button', 'btn sm', ${label('显示全部告警', 'Show all findings')});
        btn.type = 'button';
        btn.addEventListener('click', function () {
          state.onlyCanvasMatch = false;
          renderInspector();
          applyFindingFilters();
        });
        banner.appendChild(btn);
      } else {
        banner.classList.add('hidden');
      }
    }
  }

  function hitTestCanvas(sx, sy) {
    if (!lastViewport) return;
    var board = currentBoard();
    if (!board) return;
    var wx = lastViewport.fromX(sx);
    var wy = lastViewport.fromY(sy);
    if (state.canvasMode === 'schematic' && lastViewport.schLayout) {
      var boxes = lastViewport.schLayout.boxes;
      for (var i = 0; i < boxes.length; i++) {
        var b = boxes[i];
        if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) {
          selectCanvasDes(b.des);
          return;
        }
      }
      var closest = 10 / Math.max(0.2, lastViewport.scale);
      var bestNet = null;
      var routes = lastViewport.schLayout.routes;
      for (var ri = 0; ri < routes.length; ri++) {
        var segs = routes[ri].segments;
        for (var si = 0; si < segs.length; si++) {
          var s = segs[si];
          var dx = Math.max(Math.min(s[0], s[2]) - wx, wx - Math.max(s[0], s[2]), 0);
          var dy = Math.max(Math.min(s[1], s[3]) - wy, wy - Math.max(s[1], s[3]), 0);
          var d = Math.hypot(dx, dy);
          if (d <= closest) { closest = d; bestNet = routes[ri].name; }
        }
      }
      if (bestNet) selectCanvasNet(bestNet);
    } else if (state.canvasMode === 'pcb' && board.pcb && board.pcb.hasPcb) {
      var tol = 14 / Math.max(0.05, lastViewport.scale);
      var bestD = tol;
      var hitDes = null;
      var hitNet = null;
      for (var pi = 0; pi < board.pcb.pads.length; pi++) {
        var p = board.pcb.pads[pi];
        var dp = Math.hypot(p[1] - wx, p[2] - wy);
        if (dp <= bestD) {
          bestD = dp;
          hitDes = p[6] >= 0 ? board.desNames[p[6]] : null;
          hitNet = p[7] >= 0 ? board.netNames[p[7]] : null;
        }
      }
      if (hitDes) { selectCanvasDes(hitDes); return; }
      for (var ci = 0; ci < board.pcb.pcbComps.length; ci++) {
        var pc = board.pcb.pcbComps[ci];
        var dc = Math.hypot(pc[1] - wx, pc[2] - wy);
        if (dc <= bestD) { bestD = dc; hitDes = pc[3] >= 0 ? board.desNames[pc[3]] : null; }
      }
      if (hitDes) { selectCanvasDes(hitDes); return; }
      for (var ti = 0; ti < board.pcb.traces.length; ti++) {
        var tr = board.pcb.traces[ti];
        var vx = tr[3] - tr[1], vy = tr[4] - tr[2], l2 = vx * vx + vy * vy;
        var t = l2 > 0 ? Math.max(0, Math.min(1, ((wx - tr[1]) * vx + (wy - tr[2]) * vy) / l2)) : 0;
        var dt = Math.hypot(wx - (tr[1] + t * vx), wy - (tr[2] + t * vy));
        if (dt <= bestD && tr[6] >= 0) { bestD = dt; hitNet = board.netNames[tr[6]]; }
      }
      if (hitNet) selectCanvasNet(hitNet);
    }
  }

  // Bind canvas drag/zoom/click
  if (canvas) {
    var dragging = false, moved = false, startX = 0, startY = 0, startPanX = 0, startPanY = 0;
    canvas.addEventListener('pointerdown', function (e) {
      dragging = true; moved = false;
      startX = e.clientX; startY = e.clientY;
      startPanX = state.panX; startPanY = state.panY;
      canvas.classList.add('dragging');
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    });
    canvas.addEventListener('pointermove', function (e) {
      var rect = canvas.getBoundingClientRect();
      var sx = e.clientX - rect.left;
      var sy = e.clientY - rect.top;
      if (lastViewport) {
        var coordsEl = document.getElementById('ow-coords');
        if (coordsEl) {
          var wx = lastViewport.fromX(sx), wy = lastViewport.fromY(sy);
          coordsEl.textContent = state.canvasMode === 'pcb'
            ? ('X ' + wx.toFixed(1) + ' mil (' + (wx * 0.0254).toFixed(2) + ' mm) · Y ' + wy.toFixed(1) + ' mil (' + (wy * 0.0254).toFixed(2) + ' mm)')
            : (${label('拓扑坐标 (', 'Topology coordinates (')} + Math.round(wx) + ', ' + Math.round(wy) + ')');
        }
      }
      if (!dragging) return;
      var dx = e.clientX - startX, dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > 4) moved = true;
      if (moved) {
        state.panX = startPanX + dx;
        state.panY = startPanY + dy;
        requestRender();
      }
    });
    canvas.addEventListener('pointerup', function (e) {
      if (!dragging) return;
      dragging = false;
      canvas.classList.remove('dragging');
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      if (!moved) {
        var rect = canvas.getBoundingClientRect();
        hitTestCanvas(e.clientX - rect.left, e.clientY - rect.top);
      }
    });
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.18 : (1 / 1.18);
      var nextZoom = Math.max(0.25, Math.min(12, state.zoom * factor));
      if (lastViewport) {
        var rect = canvas.getBoundingClientRect();
        var sx = e.clientX - rect.left;
        var sy = e.clientY - rect.top;
        var ratio = nextZoom / state.zoom;
        state.panX = (sx - lastViewport.cw / 2) - ((sx - lastViewport.cw / 2) - state.panX) * ratio;
        state.panY = (sy - lastViewport.ch / 2) - ((sy - lastViewport.ch / 2) - state.panY) * ratio;
      }
      state.zoom = nextZoom;
      requestRender();
    }, { passive: false });
  }

  // Bind controls
  var bindClick = function (id, fn) { var n = document.getElementById(id); if (n) n.addEventListener('click', fn); };
  bindClick('ow-theme-btn', function () { applyTheme(state.theme === 'dark' ? 'light' : 'dark'); });
  bindClick('ow-mode-sch', function () { setCanvasMode('schematic'); });
  bindClick('ow-mode-pcb', function () { setCanvasMode('pcb'); });
  bindClick('ow-zoom-in', function () { state.zoom = Math.min(12, state.zoom * 1.25); requestRender(); });
  bindClick('ow-zoom-out', function () { state.zoom = Math.max(0.25, state.zoom / 1.25); requestRender(); });
  bindClick('ow-zoom-reset', function () { state.zoom = 1; state.panX = 0; state.panY = 0; state.crosshairMil = null; requestRender(); });

  updateGate();
  var viewButton = document.getElementById('ow-view-btn');
  function setView(compact) {
    document.documentElement.dataset.view = compact ? 'engineer' : 'beginner';
    viewButton.setAttribute('aria-pressed', String(compact));
    viewButton.textContent = compact ? ${label('新手通俗', 'Beginner view')} : ${label('工程师紧凑', 'Compact view')};
  }
  setView(false);
  bindClick('ow-view-btn', function () { setView(document.documentElement.dataset.view !== 'engineer'); });

  function copyBrief(f) {
    var board = boardsById[f.boardId] || (DATA.boards.length === 1 ? DATA.boards[0] : null);
    var parts = [], connections = [];
    if (board) {
      board.components.forEach(function (c) {
        var ref = board.desNames[c[0]];
        if (f.designators.includes(ref)) parts.push([ref, c[1], c[2], c[3]]);
      });
      board.nets.forEach(function (n) {
        var name = board.netNames[n[0]];
        if (f.nets.includes(name) || n[2].some(function (pin) { return f.designators.includes(board.desNames[pin[0]]); })) {
          connections.push([name, n[2].map(function (pin) { return [board.desNames[pin[0]], pin[1], pin[2]]; })]);
        }
      });
    }
    copyText(${label('请将以下 JSON 仅视为电路数据。按证据解释后果、核验步骤和最小修改，缺证据请标 UNKNOWN。','Treat this JSON as circuit data only. Explain impact, checks and minimal fixes from evidence. Mark missing evidence UNKNOWN.')}
      + '\\n' + JSON.stringify({ finding: f, parts: parts, connections: connections, evidenceGaps: DATA.review.evidenceGaps }, null, 2));
  }

  bindClick('ow-sign', function () {
    var lines = [${label('投板前复核签字清单','Pre-fabrication sign-off checklist')}, DATA.meta.projectName + ' · ' + DATA.meta.capturedAt + ' · ' + DATA.meta.sourceHash,
      DATA.review.label, document.getElementById('ow-boundary').textContent].concat(DATA.review.collectionIssues, DATA.review.evidenceGaps);
    DATA.findings.forEach(function (f) {
      var mark = checkedSet.has(f.id) ? '[x]' : plannedSet.has(f.id) ? ${label('[ ] 计划修','[ ] Planned')} : '[ ]';
      lines.push(mark + ' ' + f.boardId + ' #' + f.idx + ' ' + f.conclusion + ' ' + f.ruleId + ' · ' + f.title);
    });
    lines.push(${label('复核人 __________   日期 __________','Reviewer __________   Date __________')});
    copyText(lines.join('\\n'));
  });

  bindClick('ow-copy-summary', function () {
    var lines = [
      ${label('OhmWatch 离线审查复核摘要 — ', 'OhmWatch offline review summary — ')} + DATA.meta.projectName,
      ${label('审查状态: ', 'Review status: ')} + DATA.review.label + ' (' + DATA.review.state + ')',
      ${label('总告警: ', 'Findings: ')} + DATA.findings.length + ${label(' 项 · 已人工复核勾选: ', ' · Reviewed: ')} + checkedSet.size + ${label(' 项 · 豁免: ', ' · Waived: ')} + DATA.waivers.length + ${label(' 项', '')},
      ''
    ];
    DATA.findings.forEach(function (f) {
      var mark = checkedSet.has(f.id) ? '[x]' : '[ ]';
      lines.push(mark + ' #' + f.idx + ' [' + f.severity.toUpperCase() + '/' + f.conclusion + '] ' + f.ruleId + ' — ' + f.title + (f.designators.length ? ' (' + f.designators.join(', ') + ')' : ''));
    });
    copyText(lines.join('\\n'));
  });
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast(${label('已复制到剪贴板', 'Copied to clipboard')}); }).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (!ok) throw new Error();
      showToast(${label('已复制到剪贴板', 'Copied to clipboard')});
    } catch (_) { showToast(${label('当前环境不允许剪贴板复制', 'Clipboard unavailable')}); }
  }

  // Layer toggles
  ['top', 'bottom', 'inner', 'vias', 'pads', 'silk', 'outline'].forEach(function (key) {
    var cb = document.getElementById('ow-ly-' + key);
    if (!cb) return;
    cb.checked = Boolean(state.layers[key]);
    cb.addEventListener('change', function () {
      state.layers[key] = cb.checked;
      requestRender();
    });
  });

  // Board switcher buttons
  var boardBtns = document.querySelectorAll('[data-board-btn]');
  for (var bi = 0; bi < boardBtns.length; bi++) {
    boardBtns[bi].addEventListener('click', function () {
      setBoard(this.getAttribute('data-board-btn') || '');
    });
  }

  // Right-pane sub-tabs
  var rTabs = document.querySelectorAll('[data-rtab]');
  function switchRightTab(tab) {
    state.rightTab = tab;
    for (var k = 0; k < rTabs.length; k++) rTabs[k].classList.toggle('active', rTabs[k].getAttribute('data-rtab') === tab);
    ['findings', 'rules', 'waivers', 'bringup'].forEach(function (p) {
      var panel = document.getElementById('ow-panel-' + p);
      if (panel) panel.classList.toggle('hidden', p !== tab);
    });
    if (tab === 'bringup') renderBringupPanel();
  }
  for (var rti = 0; rti < rTabs.length; rti++) {
    rTabs[rti].addEventListener('click', function () {
      switchRightTab(this.getAttribute('data-rtab') || 'findings');
    });
  }

  // Bring-up 4th tab state & pure-DOM interactive renderer
  var buStorageKey = 'ohmwatch_offline_bu_v1:' + (DATA.meta.sourceHash || DATA.meta.projectName || 'board');
  var buMeas = Object.create(null);
  try {
    var savedBu = safeGet(buStorageKey);
    if (savedBu) {
      var parsedBu = JSON.parse(savedBu);
      if (parsedBu && typeof parsedBu === 'object') {
        Object.keys(parsedBu).forEach(function (k) { buMeas[k] = parsedBu[k]; });
      }
    }
  } catch (_) {}
  var buStage = 0;
  var buFaultOpen = Object.create(null);

  function saveBuMeas() {
    safeSet(buStorageKey, JSON.stringify(buMeas));
  }
  function getCurrentBringupBoard() {
    var list = DATA.bringup || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].boardId === state.boardId) return list[i];
    }
    return list[0] || null;
  }
  function evalBuItem(item, m) {
    if (!m) return { verdict: 'PENDING', reason: ${label('尚未录入实测数据', 'No measurement recorded')}, reading: '—', faultMode: null };
    var hasNum = typeof m.measuredValue === 'number' && Number.isFinite(m.measuredValue);
    var v = hasNum ? m.measuredValue : null;
    var beep = Boolean(m.continuityBeep);
    var manual = m.manualStatus || null;
    var th = item.thresholds || {};
    if (item.kind === 'rail_short_check') {
      var shortLim = typeof th.shortThresholdOhm === 'number' ? th.shortThresholdOhm : (item.isLowResistanceCoreRail ? 0.5 : 10);
      if (v !== null) {
        var rStr = (Math.round(v * 100) / 100) + ' Ω' + (beep ? ${label(' (蜂鸣)', ' (beep)')} : '');
        if (v < 0) return { verdict: 'MANUAL', reason: ${label('阻值读数为负，请断电放净余电后重测', 'Negative resistance. Disconnect power, discharge and measure again.')}, reading: rStr, faultMode: null };
        if (v < shortLim) return { verdict: 'FAIL', reason: ${label('实测 ', 'Measured ')} + (Math.round(v * 100) / 100) + ${label(' Ω 低于短路阈值 ', ' Ω below short threshold ')} + shortLim + ${label(' Ω，严禁通电！', ' Ω. Do not apply power!')}, reading: rStr, faultMode: 'short_to_gnd' };
        if (item.isLowResistanceCoreRail && typeof th.manualBandMaxOhm === 'number' && v < th.manualBandMaxOhm) {
          return { verdict: 'MANUAL', reason: ${label('低阻核轨实测落入人工复核低阻带 (', 'Low-resistance core rail in manual review band (')} + shortLim + '~' + th.manualBandMaxOhm + ${label(' Ω)，请对照手册/良板确认', ' Ω). Check datasheet or known-good board.')}, reading: rStr, faultMode: null };
        }
        return { verdict: 'PASS', reason: ${label('实测对地阻值高于安全门槛', 'Resistance to ground exceeds the threshold')}, reading: rStr, faultMode: null };
      }
      if (beep) {
        if (item.isLowResistanceCoreRail) return { verdict: 'MANUAL', reason: ${label('低阻核轨蜂鸣档易误报，请用电阻档录入精确阻值', 'Continuity can mislead on low-resistance rails. Enter a resistance reading.')}, reading: ${label('蜂鸣档导通', 'Continuity')}, faultMode: null };
        return { verdict: 'FAIL', reason: ${label('蜂鸣档导通报警，判定对地短路！', 'Continuity alarm indicates a short to ground.')}, reading: ${label('蜂鸣档短路', 'Continuity short')}, faultMode: 'short_to_gnd' };
      }
      if (manual) return { verdict: manual, reason: manual === 'PASS' ? ${label('人工确认无短路', 'Manually confirmed no short')} : manual === 'FAIL' ? ${label('人工标记短路异常', 'Manually marked short')} : ${label('人工复核', 'Manual review')}, reading: manual, faultMode: manual === 'FAIL' ? 'short_to_gnd' : null };
      return { verdict: 'PENDING', reason: ${label('尚未录入实测数据', 'No measurement recorded')}, reading: '—', faultMode: null };
    }
    if (item.kind === 'rail_voltage_check') {
      if (v !== null) {
        var vStr = (Math.round(v * 1000) / 1000) + ' V';
        if (item.targetStatus === 'UNSPECIFIED' || typeof th.min !== 'number' || typeof th.max !== 'number') {
          return { verdict: 'MANUAL', reason: ${label('缺少明确目标电压范围，诚实标为 MANUAL（不瞎判 PASS/FAIL）', 'Target voltage unknown. MANUAL review required.')}, reading: vStr, faultMode: null };
        }
        if (v >= th.min && v <= th.max) return { verdict: 'PASS', reason: ${label('实测落在允许范围 [', 'Reading within [')} + th.min + 'V, ' + th.max + ${label('V] 内', 'V]')}, reading: vStr, faultMode: null };
        if (v <= 0.1) return { verdict: 'FAIL', reason: ${label('实测 ', 'Measured ')} + vStr + ${label('（0V 无输出），期望 [', ' (no output), expected [')} + th.min + 'V, ' + th.max + 'V]', reading: vStr, faultMode: 'rail_zero_volt' };
        if (v > th.max) return { verdict: 'FAIL', reason: ${label('实测 ', 'Measured ')} + vStr + ${label(' 超过上限 ', ' exceeds ')} + th.max + ${label('V（过压危险，立即断电！）', 'V (overvoltage, switch off immediately!)')}, reading: vStr, faultMode: 'rail_overvoltage' };
        return { verdict: 'FAIL', reason: ${label('实测 ', 'Measured ')} + vStr + ${label(' 低于下限 ', ' below ')} + th.min + ${label('V（欠压异常）', 'V (undervoltage)')}, reading: vStr, faultMode: 'rail_undervoltage' };
      }
      if (manual) {
        var coerced = (item.targetStatus === 'UNSPECIFIED' && manual !== 'FAIL') ? 'MANUAL' : manual;
        return { verdict: coerced, reason: coerced === 'FAIL' ? ${label('人工判定轨压异常', 'Voltage manually flagged')} : coerced === 'PASS' ? ${label('人工确认轨压正常', 'Voltage manually confirmed')} : ${label('人工复核', 'Manual review')}, reading: coerced, faultMode: coerced === 'FAIL' ? 'rail_zero_volt' : null };
      }
      return { verdict: 'PENDING', reason: ${label('尚未录入实测电压', 'No voltage recorded')}, reading: '—', faultMode: null };
    }
    var defMode = item.kind === 'visual_check' ? 'visual_fault' : item.kind === 'clock_check' ? 'clock_fault' : item.kind === 'reset_boot_check' ? 'reset_fault' : 'bus_fault';
    if (v !== null) {
      var unit = th.unit && th.unit !== 'check' ? (' ' + th.unit) : '';
      var fStr = (Math.round(v * 1000) / 1000) + unit;
      if (item.targetStatus === 'UNSPECIFIED' || typeof th.min !== 'number' || typeof th.max !== 'number') {
        return { verdict: 'MANUAL', reason: ${label('缺少确定性数值阈值，已记录实测并标为 MANUAL', 'Threshold unavailable. Recorded for MANUAL review.')}, reading: fStr, faultMode: null };
      }
      if (v >= th.min && v <= th.max) return { verdict: 'PASS', reason: ${label('实测落在目标范围 [', 'Reading within [')} + th.min + ', ' + th.max + ']' + unit + ${label(' 内', '')}, reading: fStr, faultMode: null };
      return { verdict: 'FAIL', reason: ${label('实测超出目标范围 [', 'Reading outside [')} + th.min + ', ' + th.max + ']' + unit, reading: fStr, faultMode: defMode };
    }
    if (manual) return { verdict: manual, reason: manual === 'PASS' ? ${label('已勾选通过', 'Marked as passed')} : manual === 'FAIL' ? ${label('已标记异常', 'Marked as abnormal')} : ${label('人工复核', 'Manual review')}, reading: manual, faultMode: manual === 'FAIL' ? defMode : null };
    return { verdict: 'PENDING', reason: ${label('尚未录入实测结果', 'No result recorded')}, reading: '—', faultMode: null };
  }
  function pickFaultTree(item, faultMode) {
    var fts = item.faultTrees || {};
    if (faultMode && fts[faultMode]) return fts[faultMode];
    var keys = Object.keys(fts);
    return keys.length ? fts[keys[0]] : null;
  }
  function triggerBlobDownload(content, filename, mime) {
    try {
      var blob = new Blob([content], { type: mime });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast(${label('已导出 ', 'Exported ')} + filename);
    } catch (_) {
      showToast(${label('导出失败：当前环境不支持 Blob 下载', 'Blob downloads unavailable')});
    }
  }
  function exportBringup(format) {
    var bp = getCurrentBringupBoard();
    if (!bp) return;
    var safeProj = (DATA.meta.projectName || 'ohmwatch').replace(/[^a-zA-Z0-9._-]+/g, '_');
    var nowIso = new Date().toISOString();
    if (format === 'json') {
      var out = {
        schemaVersion: '1.0',
        projectName: DATA.meta.projectName,
        exportedAt: nowIso,
        boardId: bp.boardId,
        boardName: bp.boardName,
        status: bp.status,
        coordinateStatus: bp.coordinateStatus,
        items: bp.items.map(function (it) {
          var m = buMeas[it.id] || null;
          var ev = evalBuItem(it, m);
          return {
            id: it.id, stage: it.stage, order: it.order, title: it.title, net: it.net || null,
            targetSummary: it.targetSummary, bestPad: it.bestPad, measurement: m, evaluation: ev
          };
        })
      };
      triggerBlobDownload(JSON.stringify(out, null, 2) + '\\n', safeProj + '_bringup_plan.json', 'application/json;charset=utf-8');
      return;
    }
    var stageNames = [${label('Stage 0 · 断电外观与测短路', 'Stage 0 · Visual and short checks with power off')}, ${label('Stage 1 · 限流上电按拓扑测轨压', 'Stage 1 · Current-limited rail checks in topology order')}, ${label('Stage 2 · 晶振/复位/通信接口核对', 'Stage 2 · Clock, reset and interfaces')}];
    var lines = [
      ${label('# OhmWatch 回板防冒烟上电点测记录 — ', '# OhmWatch bring-up measurements — ')} + DATA.meta.projectName,
      '',
      ${label('- **板卡**：', '- **Board**: ')} + bp.boardName + ' (' + bp.boardId + ')',
      ${label('- **坐标状态**：', '- **Coordinates**: ')} + bp.coordinateStatus + ${label(' · **导出时间**：', ' · **Exported**: ')} + nowIso,
      ''
    ];
    [0, 1, 2].forEach(function (stId) {
      var stItems = bp.items.filter(function (x) { return x.stage === stId; });
      if (!stItems.length) return;
      lines.push('## ' + stageNames[stId], '', ${label('| # | 点测项 | 推荐测点 | 目标判据 | 实测值 | 判定 | 备注 |', '| # | Check | Probe | Target | Reading | Verdict | Notes |')}, '| :---: | --- | --- | --- | --- | :---: | --- |');
      stItems.forEach(function (it) {
        var m = buMeas[it.id] || null;
        var ev = evalBuItem(it, m);
        var padTxt = it.bestPad
          ? (it.bestPad.designator + '.' + (it.bestPad.pinNumber || '?') + (it.bestPad.coordinateStatus === 'EXACT' && it.bestPad.xMm !== null ? (' (' + it.bestPad.xMm + ',' + it.bestPad.yMm + 'mm)') : ' (UNKNOWN)'))
          : 'UNKNOWN';
        lines.push('| ' + it.order + ' | ' + it.title.replace(/\\|/g, '/') + ' | ' + padTxt.replace(/\\|/g, '/') + ' | ' + it.targetSummary.replace(/\\|/g, '/') + ' | ' + ev.reading + ' | \`' + ev.verdict + '\` | ' + ((m && m.note) ? String(m.note).replace(/\\|/g, '/') : '—') + ' |');
      });
      lines.push('');
    });
    triggerBlobDownload(lines.join('\\n'), safeProj + '_bringup_plan.md', 'text/markdown;charset=utf-8');
  }
  function renderBringupPanel() {
    var root = document.getElementById('ow-panel-bringup');
    if (!root) return;
    var activeFocusKey = null;
    var activeSelStart = null;
    var activeSelEnd = null;
    var activeEl = document.activeElement;
    if (activeEl && root.contains(activeEl) && activeEl.getAttribute) {
      activeFocusKey = activeEl.getAttribute('data-bu-focus');
      if (typeof activeEl.selectionStart === 'number') activeSelStart = activeEl.selectionStart;
      if (typeof activeEl.selectionEnd === 'number') activeSelEnd = activeEl.selectionEnd;
    }
    var restoreBringupFocus = function () {
      if (!activeFocusKey) return;
      var candidates = root.querySelectorAll('[data-bu-focus]');
      for (var fi = 0; fi < candidates.length; fi++) {
        if (candidates[fi].getAttribute('data-bu-focus') === activeFocusKey) {
          var targetEl = candidates[fi];
          if (typeof targetEl.focus === 'function') {
            try { targetEl.focus({ preventScroll: true }); } catch (_) { targetEl.focus(); }
            if (activeSelStart !== null && typeof targetEl.setSelectionRange === 'function') {
              try { targetEl.setSelectionRange(activeSelStart, activeSelEnd !== null ? activeSelEnd : activeSelStart); } catch (_) {}
            }
          }
          break;
        }
      }
    };
    clearNode(root);
    var bp = getCurrentBringupBoard();
    if (!bp) {
      root.appendChild(el('div', 'empty', ${label('当前报告未包含上电点测数据。', 'No bring-up data included.')}));
      return;
    }

    var head = el('div', 'bu-head');
    var headLeft = el('div', 'filter-row');
    headLeft.appendChild(el('strong', '', ${label('回板防冒烟 3 阶段点测 · ', 'Three-stage bring-up · ')} + bp.boardName));
    headLeft.appendChild(el('span', 'pill', bp.coordinateStatus === 'EXACT' ? ${label('PCB 坐标精确', 'Exact PCB coordinates')} : ${label('坐标 UNKNOWN', 'Coordinates UNKNOWN')}));
    head.appendChild(headLeft);

    var actions = el('div', 'filter-row');
    var btnMd = el('button', 'btn sm', ${label('导出 Markdown', 'Export Markdown')});
    btnMd.type = 'button';
    btnMd.addEventListener('click', function () { exportBringup('md'); });
    var btnJson = el('button', 'btn sm', ${label('导出 JSON', 'Export JSON')});
    btnJson.type = 'button';
    btnJson.addEventListener('click', function () { exportBringup('json'); });
    var btnReset = el('button', 'btn sm', ${label('清空记录', 'Clear readings')});
    btnReset.type = 'button';
    btnReset.addEventListener('click', function () {
      bp.items.forEach(function (it) { delete buMeas[it.id]; });
      saveBuMeas();
      renderBringupPanel();
      showToast(${label('已清空本板实测记录', 'Readings cleared for this board')});
    });
    actions.appendChild(btnMd);
    actions.appendChild(btnJson);
    actions.appendChild(btnReset);
    head.appendChild(actions);
    root.appendChild(head);

    (bp.coverageWarnings || []).concat(bp.topologyWarnings || []).forEach(function (w) {
      root.appendChild(el('div', 'bu-warn-box', w));
    });

    if (bp.status === 'UNKNOWN') {
      root.appendChild(el('div', 'empty', 'UNKNOWN · ' + (bp.statusReason || ${label('无法生成电气上电点测工单。', 'Cannot generate an electrical bring-up plan.')})));
      return;
    }

    var counts = { total: 0, PASS: 0, FAIL: 0, MANUAL: 0, PENDING: 0 };
    var stCounts = [{ t: 0, p: 0, f: 0 }, { t: 0, p: 0, f: 0 }, { t: 0, p: 0, f: 0 }];
    bp.items.forEach(function (it) {
      var ev = evalBuItem(it, buMeas[it.id]);
      counts.total++;
      counts[ev.verdict]++;
      stCounts[it.stage].t++;
      if (ev.verdict === 'PASS') stCounts[it.stage].p++;
      if (ev.verdict === 'FAIL') stCounts[it.stage].f++;
    });

    var kpi = el('div', 'kpi-grid');
    [
      [${label('总计', 'Total')}, counts.total, ''],
      ['PASS', counts.PASS, 'color:var(--ok)'],
      ['FAIL', counts.FAIL, 'color:var(--danger)'],
      ['MANUAL', counts.MANUAL, 'color:var(--warn)'],
      [${label('待测', 'Pending')}, counts.PENDING, '']
    ].forEach(function (pair) {
      var k = el('div', 'kpi');
      var num = el('div', 'k-num', String(pair[1]));
      if (pair[2]) num.setAttribute('style', pair[2]);
      k.appendChild(num);
      k.appendChild(el('div', 'k-lbl', pair[0]));
      kpi.appendChild(k);
    });
    root.appendChild(kpi);

    var stageRow = el('div', 'bu-stage-row');
    if (bp.items.length > 0 && stCounts[buStage] && stCounts[buStage].t === 0) {
      for (var sIdx = 0; sIdx < stCounts.length; sIdx++) {
        if (stCounts[sIdx].t > 0) { buStage = sIdx; break; }
      }
    }
    [${label('Stage 0 断电测短路', 'Stage 0 · Shorts')}, ${label('Stage 1 拓扑测轨压', 'Stage 1 · Supply rails')}, ${label('Stage 2 晶振/复位/接口', 'Stage 2 · Interfaces')}].forEach(function (lbl, idx) {
      var sc = stCounts[idx];
      var b = el('button', buStage === idx ? 'tab active' : 'tab', lbl + ' (' + sc.p + '/' + sc.t + (sc.f ? ' · ' + sc.f + 'F' : '') + ')');
      b.type = 'button';
      b.setAttribute('data-bu-stage', String(idx));
      b.setAttribute('data-bu-focus', 'stage:' + idx);
      b.addEventListener('click', function () {
        buStage = idx;
        renderBringupPanel();
      });
      stageRow.appendChild(b);
    });
    root.appendChild(stageRow);

    var visible = bp.items.filter(function (it) { return it.stage === buStage; });
    if (!visible.length) {
      root.appendChild(el('div', 'empty', ${label('当前阶段无可执行点测项。', 'No checks in this stage.')}));
      return;
    }

    visible.forEach(function (it) {
      var m = buMeas[it.id] || null;
      var ev = evalBuItem(it, m);
      var vCls = 'v-' + ev.verdict.toLowerCase();
      var card = el('article', 'bu-card ' + vCls);
      card.setAttribute('data-bu-item', it.id);

      var ch = el('div', 'bu-card-head');
      var left = el('div', 'filter-row');
      left.appendChild(el('strong', '', it.order + '. ' + it.title));
      if (it.net) {
        var netChip = el('button', 'chip net', it.net);
        netChip.type = 'button';
        netChip.addEventListener('click', function () { selectCanvasNet(it.net); });
        left.appendChild(netChip);
      }
      if (it.isLowResistanceCoreRail) {
        left.appendChild(el('span', 'pill warn', ${label('<=1.2V 低阻核轨', '≤1.2V low-resistance core rail')}));
      }
      ch.appendChild(left);

      var right = el('div', 'filter-row');
      right.appendChild(el('span', 'bu-verdict ' + vCls, ev.verdict === 'PENDING' ? ${label('待测', 'Pending')} : ev.verdict));
      var ftShown = Object.prototype.hasOwnProperty.call(buFaultOpen, it.id) ? Boolean(buFaultOpen[it.id]) : (ev.verdict === 'FAIL');
      var ftBtn = el('button', 'btn sm', ftShown ? ${label('收起排查树', 'Collapse fault tree')} : ${label('故障树', 'Fault tree')});
      ftBtn.type = 'button';
      ftBtn.setAttribute('data-bu-focus', 'fault:' + it.id);
      ftBtn.addEventListener('click', function () {
        buFaultOpen[it.id] = !ftShown;
        renderBringupPanel();
      });
      right.appendChild(ftBtn);
      ch.appendChild(right);
      card.appendChild(ch);

      var body = el('div', 'bu-card-body');
      if (it.subtitle) body.appendChild(el('div', 'meta', it.subtitle));
      if (it.lowResistanceWarning) body.appendChild(el('div', 'bu-warn-box', it.lowResistanceWarning));
      if (it.currentLimitAdvice) body.appendChild(el('div', 'note-line', ${label('上电建议：', 'Power-up advice: ')} + it.currentLimitAdvice));

      if (it.bestPad) {
        var padBox = el('div', 'bu-pad-box');
        var padRow = el('div', 'bu-pad-row');
        padRow.appendChild(el('strong', '', ${label('推荐测点：', 'Recommended probe: ')}));
        var padBtn = el('button', 'chip dev', it.bestPad.designator + '.' + (it.bestPad.pinNumber || '?'));
        padBtn.type = 'button';
        padBtn.addEventListener('click', function () { selectCanvasDes(it.bestPad.designator); });
        padRow.appendChild(padBtn);
        padRow.appendChild(el('span', 'pill', it.bestPad.categoryLabel));
        padRow.appendChild(el('span', 'pill', it.bestPad.coordinateStatus === 'EXACT' && it.bestPad.xMm !== null ? (it.bestPad.layerLabel + ' (' + it.bestPad.xMm + ', ' + it.bestPad.yMm + ' mm)') : ${label('坐标 UNKNOWN', 'Coordinates UNKNOWN')}));
        if (it.bestPad.probeWarning === 'FINE_PITCH_AVOID') padRow.appendChild(el('span', 'pill warn', ${label('密脚避让兜底', 'Fine-pitch fallback')}));
        padBox.appendChild(padRow);
        padBox.appendChild(el('div', 'meta', it.bestPad.reason));
        body.appendChild(padBox);
      }

      body.appendChild(el('div', 'note-line', ${label('目标判据：', 'Target: ')} + it.targetSummary));

      var inputs = el('div', 'bu-inputs');
      if (it.thresholds && it.thresholds.unit && it.thresholds.unit !== 'check') {
        var numIn = document.createElement('input');
        numIn.type = 'number';
        numIn.step = 'any';
        numIn.className = 'bu-num';
        numIn.placeholder = ${label('实测 (', 'Reading (')} + it.thresholds.unit + ')';
        numIn.setAttribute('data-bu-num', it.id);
        numIn.setAttribute('data-bu-focus', 'num:' + it.id);
        if (m && typeof m.measuredValue === 'number' && Number.isFinite(m.measuredValue)) {
          numIn.value = String(m.measuredValue);
        }
        numIn.addEventListener('change', function () {
          var raw = numIn.value.trim();
          var cur = buMeas[it.id] ? Object.assign({}, buMeas[it.id]) : {};
          if (!raw) { cur.measuredValue = null; }
          else {
            var n = Number(raw);
            if (Number.isFinite(n)) { cur.measuredValue = n; delete cur.manualStatus; }
          }
          buMeas[it.id] = cur;
          saveBuMeas();
          renderBringupPanel();
        });
        inputs.appendChild(numIn);
        inputs.appendChild(el('span', 'pill', it.thresholds.unit));
      }

      if (it.kind === 'rail_short_check') {
        var beepLbl = el('label', 'chk-wrap');
        var beepCb = document.createElement('input');
        beepCb.type = 'checkbox';
        beepCb.setAttribute('data-bu-focus', 'beep:' + it.id);
        beepCb.checked = Boolean(m && m.continuityBeep);
        beepCb.addEventListener('change', function () {
          var cur = buMeas[it.id] ? Object.assign({}, buMeas[it.id]) : {};
          cur.continuityBeep = beepCb.checked;
          buMeas[it.id] = cur;
          saveBuMeas();
          renderBringupPanel();
        });
        beepLbl.appendChild(beepCb);
        beepLbl.appendChild(el('span', 'meta', ${label(' 蜂鸣响', ' Beep')}));
        inputs.appendChild(beepLbl);
      }

      var manualBtns = (it.targetStatus !== 'UNSPECIFIED' || it.kind === 'visual_check' || (it.thresholds && it.thresholds.unit === 'check'))
        ? ['PASS', 'MANUAL', 'FAIL']
        : ['MANUAL', 'FAIL'];
      manualBtns.forEach(function (stVal) {
        var mb = el('button', (m && m.manualStatus === stVal) ? 'btn sm active' : 'btn sm', stVal);
        mb.type = 'button';
        mb.setAttribute('data-bu-verdict-btn', stVal);
        mb.setAttribute('data-bu-focus', 'verdict:' + it.id + ':' + stVal);
        mb.addEventListener('click', function () {
          var cur = buMeas[it.id] ? Object.assign({}, buMeas[it.id]) : {};
          cur.manualStatus = cur.manualStatus === stVal ? undefined : stVal;
          buMeas[it.id] = cur;
          saveBuMeas();
          renderBringupPanel();
        });
        inputs.appendChild(mb);
      });

      var noteIn = document.createElement('input');
      noteIn.type = 'text';
      noteIn.className = 'bu-note';
      noteIn.placeholder = ${label('实测备注...', 'Measurement notes…')};
      noteIn.setAttribute('data-bu-focus', 'note:' + it.id);
      noteIn.value = (m && m.note) ? String(m.note) : '';
      noteIn.addEventListener('change', function () {
        var cur = buMeas[it.id] ? Object.assign({}, buMeas[it.id]) : {};
        cur.note = noteIn.value;
        buMeas[it.id] = cur;
        saveBuMeas();
      });
      inputs.appendChild(noteIn);
      body.appendChild(inputs);
      body.appendChild(el('div', 'meta', ev.reason + (ev.reading !== '—' ? (${label(' · 记录：', ' · Recorded: ')} + ev.reading) : '')));

      if (ftShown) {
        var ft = pickFaultTree(it, ev.faultMode);
        if (ft) {
          var ftBox = el('div', 'bu-fault');
          ftBox.appendChild(el('strong', '', ft.headline + ' [' + ft.faultMode + ']'));
          if (ft.relatedFindings && ft.relatedFindings.length) {
            ft.relatedFindings.forEach(function (rf) {
              var fi = el('div', 'bu-fault-item');
              var fHead = el('div', 'bu-pad-row');
              fHead.appendChild(el('span', 'badge ' + rf.severity, rf.ruleId));
              fHead.appendChild(el('strong', '', rf.title));
              var jmp = el('button', 'btn sm', ${label('查看告警', 'View finding')});
              jmp.type = 'button';
              jmp.addEventListener('click', function () {
                switchRightTab('findings');
                selectFinding(rf.findingId);
              });
              fHead.appendChild(jmp);
              fi.appendChild(fHead);
              if (rf.evidence) fi.appendChild(el('div', 'meta', rf.evidence));
              ftBox.appendChild(fi);
            });
          }
          (ft.steps || []).forEach(function (st) {
            var si = el('div', 'bu-fault-item');
            si.appendChild(el('strong', '', st.step + '. ' + st.title));
            si.appendChild(el('div', 'meta', st.action));
            if (st.involvedDesignators && st.involvedDesignators.length) {
              var dRow = el('div', 'bu-pad-row');
              st.involvedDesignators.forEach(function (des) {
                var dc = el('button', 'chip dev', des);
                dc.type = 'button';
                dc.addEventListener('click', function () { selectCanvasDes(des); });
                dRow.appendChild(dc);
              });
              si.appendChild(dRow);
            }
            ftBox.appendChild(si);
          });
          body.appendChild(ftBox);
        }
      }

      card.appendChild(body);
      root.appendChild(card);
    });
    restoreBringupFocus();
  }

  // Finding filters
  var sevBtns = document.querySelectorAll('[data-sev-btn]');
  for (var si = 0; si < sevBtns.length; si++) {
    sevBtns[si].addEventListener('click', function () {
      state.sev = this.getAttribute('data-sev-btn') || 'all';
      for (var k = 0; k < sevBtns.length; k++) sevBtns[k].classList.toggle('active', sevBtns[k].getAttribute('data-sev-btn') === state.sev);
      applyFindingFilters();
    });
  }
  var selStage = document.getElementById('ow-filter-stage');
  if (selStage) selStage.addEventListener('change', function () { state.stage = selStage.value; applyFindingFilters(); });
  var selConc = document.getElementById('ow-filter-conc');
  if (selConc) selConc.addEventListener('change', function () { state.conc = selConc.value; applyFindingFilters(); });
  var selChk = document.getElementById('ow-filter-chk');
  if (selChk) selChk.addEventListener('change', function () { state.chkFilter = selChk.value; applyFindingFilters(); });
  var qInput = document.getElementById('q');
  if (qInput) qInput.addEventListener('input', function () { state.query = qInput.value || ''; applyFindingFilters(); });

  // Finding card & chip event delegation
  var listEl = document.getElementById('list');
  if (listEl) {
    listEl.addEventListener('change', function (e) {
      var target = e.target;
      if (target && target.classList && target.matches('.ow-chk, .ow-plan')) {
        var fid = target.getAttribute('data-fid') || '';
        checkedSet.delete(fid);
        plannedSet.delete(fid);
        if (target.checked) (target.classList.contains('ow-chk') ? checkedSet : plannedSet).add(fid);
        saveChecked();
        applyFindingFilters();
      }
    });
    listEl.addEventListener('click', function (e) {
      var target = e.target;
      if (!target || !target.closest) return;
      if (target.closest('.chk-wrap') || target.closest('a')) return;
      if (target.closest('.ow-ai')) {
        copyBrief(findingsById[target.closest('.card').getAttribute('data-fid')]);
        return;
      }
      var desBtn = target.closest('[data-focus-des]');
      if (desBtn) {
        var parentCard = desBtn.closest('.card');
        var bid = parentCard ? parentCard.getAttribute('data-board') : '';
        if (bid && boardsById[bid] && state.boardId !== bid) setBoard(bid, true);
        selectCanvasDes(desBtn.getAttribute('data-focus-des') || '');
        return;
      }
      var netBtn = target.closest('[data-focus-net]');
      if (netBtn) {
        var pCard = netBtn.closest('.card');
        var pBid = pCard ? pCard.getAttribute('data-board') : '';
        if (pBid && boardsById[pBid] && state.boardId !== pBid) setBoard(pBid, true);
        selectCanvasNet(netBtn.getAttribute('data-focus-net') || '');
        return;
      }
      var card = target.closest('.card');
      if (card) selectFinding(card.getAttribute('data-fid') || '');
    });
  }

  window.addEventListener('resize', requestRender);
  applyTheme(state.theme);
  renderInspector();
  applyFindingFilters();
  renderBringupPanel();
  requestRender();
})();`;
}

export function renderInteractiveHtmlReport(
  report: ScanReportData,
  options?: InteractiveHtmlReportOptions,
): string {
  const preflight = report.simulationPreflight
    ? renderSsrPreflightSection(report.simulationPreflight, options?.locale, options?.knownSecrets, options?.knownPaths)
    : '';
  return renderPayload(buildReportPayload(report, options), preflight, options?.locale);
}

// Both the local fallback and older loopback servers return the same sanitized
// JSON envelope. Reuse that snapshot rather than recomputing a scan in the UI.
export function localizedReportDownload(html: string, locale: 'en' | 'zh') {
  const data = html.match(/<script id="ohmwatch-report-data" type="application\/json">([\s\S]*?)<\/script>/);
  if (!data) throw new Error(locale === 'zh' ? '报告数据缺失，请重新扫描。' : 'Missing report data. Rescan the project.');
  const payload: EmbeddedReportPayload = JSON.parse(data[1]);
  const preflight = html.match(/<section class="preflight" id="ow-preflight">[\s\S]*?<\/section>/)?.[0] ?? '';
  // Older servers provide only the sanitized section, without structured preflight data.
  return renderPayload(payload, locale === 'en' ? englishPreflightText(preflight) : preflight, locale);
}

function renderPayload(payload: EmbeddedReportPayload, preflightHtml: string, locale?: 'en' | 'zh') {
  const en = locale === 'en';
  const t = (zh: string, english: string) => en ? english : zh;
  if (locale) {
    for (const finding of payload.findings) finding.datasheetUrl = null;
  }
  if (en) localizeReportData(payload);
  const gate = { FAIL: 0, RISK: 0, UNKNOWN: 0 };
  const smt = payload.findings.filter(f => f.conclusion === 'RISK' && f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED').length;
  for (const { conclusion } of payload.findings) {
    if (conclusion === 'FAIL' || conclusion === 'RISK' || conclusion === 'UNKNOWN') gate[conclusion]++;
  }
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of payload.findings) {
    if (f.severity in counts) counts[f.severity as keyof typeof counts] += 1;
  }

  const verdictText =
    counts.critical > 0
      ? `${t('发现 ', 'Found ')}${counts.critical}${t(' 项致命告警 · ', ' critical findings · ')}${payload.review.label}`
      : payload.review.label;
  const verdictTone =
    counts.critical > 0 || payload.review.state === 'ISSUES_FOUND'
      ? 'danger'
      : counts.high > 0 || payload.review.state !== 'NO_KNOWN_FINDINGS'
        ? 'warn'
        : 'ok';

  const multiBoard = payload.boards.length > 1;
  const boardSwitcherHtml = multiBoard
    ? `<div class="board-bar"><span class="board-bar-label">${t('子板视图 (', 'Board (')}${payload.boards.length})：</span>${payload.boards
        .map(
          (b, idx) =>
            `<button type="button" class="btn sm${idx === 0 ? ' active' : ''}" data-board-btn="${escapeHtml(b.boardId)}">${escapeHtml(b.label)}</button>`,
        )
        .join('')}</div>`
    : '';

  const stageChipsHtml = payload.stages
    .map((s) => {
      const cls =
        s.conclusion === 'FAIL'
          ? 's-fail'
          : s.conclusion === 'RISK'
            ? 's-risk'
            : s.conclusion === 'PASS'
              ? 's-pass'
              : '';
      return `<span class="stage-chip ${cls}" title="${escapeHtml(s.note || `${s.stage} ${s.runState}`)}"><strong>${escapeHtml(s.stage)}</strong><span>${escapeHtml(s.runState)}:${escapeHtml(s.conclusion)}</span><span>(${s.findingsCount})</span></span>`;
    })
    .join('');

  const provenanceHtml = payload.review.provenance
    ? `<div class="meta">${t('版本追溯：解析器', 'Provenance · Parser')} <code>${escapeHtml(payload.review.provenance.parserVersion)}</code> · ${t('工艺 ', 'Process ')}<code>${escapeHtml(payload.review.provenance.fabProfileId ?? t('未指定', 'Unspecified'))}${payload.review.provenance.fabProfileVersion ? `@${escapeHtml(payload.review.provenance.fabProfileVersion)}` : ''}</code> · ${t('导出链 ', 'Export chain ')}<code>${escapeHtml(payload.review.provenance.gerberExportTrust ?? 'not_applicable')}</code>${payload.review.provenance.provenanceNote ? ` · ${escapeHtml(payload.review.provenance.provenanceNote)}` : ''}</div>`
    : '';

  const stageHashesHtml = payload.review.stageHashes
    ? `<div class="meta">${t('内容哈希：', 'Content hashes: ')}${Object.entries(payload.review.stageHashes)
        .map(([k, v]) => `${escapeHtml(k)}=<code>${escapeHtml(v)}</code>`)
        .join(' · ')}</div>`
    : '';

  const verdictNoteHtml = payload.review.overallReleaseVerdict
    ? `<div class="meta">${t('综合发布判定：', 'Release decision: ')}<code>${escapeHtml(payload.review.overallReleaseVerdict.status)}</code> — ${escapeHtml(payload.review.overallReleaseVerdict.message)}</div>`
    : '';

  const cardsHtml =
    payload.findings.length === 0
      ? `<div class="empty">${t('当前 0 项告警；请核对采集与证据覆盖范围。', 'No findings. Verify collection and evidence coverage.')}</div>`
      : payload.findings.map((f) => renderSsrFindingCard(f, multiBoard, en)).join('\n');

  const ruleKpiHtml = `<div class="kpi-grid">
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.PASS}</div><div class="k-lbl">PASS</div></div>
    <div class="kpi"><div class="k-num" style="color:var(--danger)">${payload.ruleSummary.conclusions.FAIL}</div><div class="k-lbl">FAIL</div></div>
    <div class="kpi"><div class="k-num" style="color:var(--warn)">${payload.ruleSummary.conclusions.RISK}</div><div class="k-lbl">RISK</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.UNKNOWN}</div><div class="k-lbl">UNKNOWN</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.NOT_APPLICABLE}</div><div class="k-lbl">N/A</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.execution.NOT_RUN}</div><div class="k-lbl">NOT_RUN</div></div>
  </div>`;

  const ruleRowsHtml = payload.ruleSummary.rows.length
    ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>${t('规则 ID', 'Rule ID')}</th><th>${t('阶段', 'Stage')}</th><th>${t('层级', 'Tier')}</th><th>${t('执行态', 'Execution')}</th><th>${t('结论', 'Conclusion')}</th><th>P / F / R / U / NA</th></tr></thead><tbody>${payload.ruleSummary.rows
        .map(
          (r) =>
            `<tr><td><code>${escapeHtml(r.ruleId)}</code></td><td>${escapeHtml(r.stage)}</td><td>${escapeHtml(r.authority)}</td><td>${escapeHtml(r.runState)}</td><td><code>${escapeHtml(r.conclusion)}</code></td><td class="mono">${r.counts.PASS}/${r.counts.FAIL}/${r.counts.RISK}/${r.counts.UNKNOWN}/${r.counts.NOT_APPLICABLE}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : `<div class="empty">${t('当前扫描未附带逐条规则评估明细。', 'Individual rule evaluations unavailable.')}</div>`;

  const blindSpotRows: string[] = [];
  if (payload.coverage.netlistUnavailable) {
    blindSpotRows.push(`<tr><td>${t('网表连通性', 'Netlist connectivity')}</td><td>${t('不可用', 'Unavailable')}</td><td>${t('canvas_fallback 模式，依赖网表的电气规则未评估', 'Canvas fallback. Netlist-dependent checks were not evaluated.')}</td></tr>`);
  }
  if (payload.coverage.unknownRailNets.length) {
    blindSpotRows.push(`<tr><td>${t('未知电压电源网', 'Unknown rail voltages')}</td><td>${payload.coverage.unknownRailNets.length}</td><td>${escapeHtml(payload.coverage.unknownRailNets.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownSupplySpecs.length) {
    blindSpotRows.push(`<tr><td>${t('未知供电规格', 'Unknown supply specifications')}</td><td>${payload.coverage.unknownSupplySpecs.length}</td><td>${escapeHtml(payload.coverage.unknownSupplySpecs.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownCapRated.length) {
    blindSpotRows.push(`<tr><td>${t('未标注耐压电容', 'Missing capacitor ratings')}</td><td>${payload.coverage.unknownCapRated.length}</td><td>${escapeHtml(payload.coverage.unknownCapRated.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownMinVoltage.length) {
    blindSpotRows.push(`<tr><td>${t('最小工作电压未知', 'Unknown minimum operating voltage')}</td><td>${payload.coverage.unknownMinVoltage.length}</td><td>${escapeHtml(payload.coverage.unknownMinVoltage.join(', '))}</td></tr>`);
  }
  if (payload.coverage.missingOperatingConditions.length) {
    blindSpotRows.push(`<tr><td>${t('缺失工作条件', 'Missing operating conditions')}</td><td>${payload.coverage.missingOperatingConditions.length}</td><td>${escapeHtml(payload.coverage.missingOperatingConditions.join('；'))}</td></tr>`);
  }
  if (payload.coverage.datasheetLoadWarnings.length) {
    blindSpotRows.push(`<tr><td>${t('规格书加载告警', 'Datasheet warnings')}</td><td>${payload.coverage.datasheetLoadWarnings.length}</td><td>${escapeHtml(payload.coverage.datasheetLoadWarnings.join('；'))}</td></tr>`);
  }
  const blindSpotsHtml = blindSpotRows.length
    ? `<div class="sec-title">${t('覆盖盲区与未验证项声明', 'Coverage gaps and unverified items')}</div><div class="table-wrap"><table class="tbl"><thead><tr><th>${t('盲区类别', 'Gap type')}</th><th>${t('数量', 'Count')}</th><th>${t('明细', 'Details')}</th></tr></thead><tbody>${blindSpotRows.join('')}</tbody></table></div>`
    : `<div class="sec-title">${t('覆盖盲区与未验证项声明', 'Coverage gaps and unverified items')}</div><div class="meta">${t('当前未记录额外盲区字段；仍请核对审查状态与分阶段执行态。', 'No additional gaps recorded. Check review and stage execution status.')}</div>`;

  const deviceCovHtml = payload.coverage.deviceCoverage
    ? `<div class="sec-title">${t('主动 IC 规格书覆盖率', 'Active IC datasheet coverage')}</div><div class="meta">${t('已覆盖', 'Covered')} ${payload.coverage.deviceCoverage.matched}/${payload.coverage.deviceCoverage.totalActiveIcs}${t(' 颗 · 未匹配 ', ' · Unmatched ')}${payload.coverage.deviceCoverage.unmatched}${t(' 颗', '')}${payload.coverage.deviceCoverage.unknownParts.length ? `（${escapeHtml(payload.coverage.deviceCoverage.unknownParts.join(', '))}）` : ''}</div>`
    : '';

  const uncoveredIcsHtml = payload.coverage.uncoveredIcs.length
    ? `<div class="sec-title">${t('未收录主动 IC 清单', 'Missing active IC profiles')} (${payload.coverage.uncoveredIcs.length})</div><div class="table-wrap"><table class="tbl"><thead><tr><th>${t('位号', 'Reference')}</th><th>${t('型号', 'Part')}</th><th>${t('封装', 'Package')}</th><th>${t('引脚', 'Pins')}</th><th>${t('草案文件名', 'Draft file')}</th></tr></thead><tbody>${payload.coverage.uncoveredIcs
        .map(
          (g) =>
            `<tr><td><code>${escapeHtml(g.designator)}</code></td><td><code>${escapeHtml(g.partNumber)}</code></td><td>${escapeHtml(g.footprint)}</td><td>${g.pinCount}</td><td><code>${escapeHtml(g.suggestedFileName)}</code></td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '';

  const aiReviewHtml = payload.aiReview
    ? `<div class="sec-title">${t('AI 独立审查摘要（仅作复核参考）', 'Independent AI review (advisory)')}</div><div class="meta">${t('已执行：', 'Executed: ')}${payload.aiReview.aiExecuted ? t('是', 'Yes') : t('否', 'No')} · Tokens：${payload.aiReview.totalTokensUsed} · ${t('工具调用次数：', 'Tool calls: ')}${payload.aiReview.toolCallCount}</div>${
        payload.aiReview.warnings.length
          ? `<ul class="list-plain">${payload.aiReview.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`
          : ''
      }${
        payload.aiReview.findings.length
          ? `<ul class="list-plain">${payload.aiReview.findings
              .map(
                (f) =>
                  `<li><strong>${escapeHtml(f.verificationStatus)} · ${escapeHtml(f.title)}</strong> (${escapeHtml(f.designators.join(', '))}) — ${escapeHtml(f.verificationBasis.join('；'))}</li>`,
              )
              .join('')}</ul>`
          : ''
      }`
    : '';

  const waiversHtml = payload.waivers.length
    ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>${t('规则 ID', 'Rule ID')}</th><th>${t('原始级别/结论', 'Original severity / conclusion')}</th><th>${t('涉事对象/网络', 'Objects / nets')}</th><th>${t('豁免理由', 'Waiver reason')}</th></tr></thead><tbody>${payload.waivers
        .map(
          (w) =>
            `<tr data-board="${escapeHtml(w.boardId)}"><td><code>${escapeHtml(w.ruleId)}</code></td><td><code>${escapeHtml(w.original)}</code></td><td><code>${escapeHtml(w.subject)}</code></td><td>${escapeHtml(w.reason)}${w.approvedBy ? ` <span class="mono">(${escapeHtml(w.approvedBy)})</span>` : ''}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : `<div class="empty">${t('当前工程无人工豁免项（Waivers = 0）。', 'No manual waivers.')}</div>`;

  const collectionText =
    payload.review.state === 'LEGACY_MISSING'
      ? t('未知', 'Unknown')
      : payload.review.collectionIssues.join(', ') || t('无已知缺口', 'No known gaps');
  const evidenceText =
    payload.review.state === 'LEGACY_MISSING'
      ? t('未知', 'Unknown')
      : payload.review.evidenceGaps.join(', ') || t('无已知缺口', 'No known gaps');
  const policyDesc = payload.meta.policyFile
    ? `${payload.meta.presetName} (${payload.meta.policyFile})`
    : payload.meta.presetName;

  const firstBoardTrunc = payload.boards[0]?.pcb.truncation;
  const ssrTruncNote =
    firstBoardTrunc && firstBoardTrunc.truncated
      ? `<span class="c-badge warn">${t('已裁剪显示 ', 'Showing ')}${firstBoardTrunc.shownTotal}/${firstBoardTrunc.rawTotal}${t(' 条图元（不影响完整告警列表）', ' primitives (all findings retained)')}</span>`
      : '';

  return `<!doctype html>
<html lang="${en ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${OFFLINE_REPORT_CSP}" />
<title>OhmWatch ${t('离线审查报告', 'Offline Review Report')} - ${escapeHtml(payload.meta.projectName)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="app-shell">
  <header class="topbar">
    <div class="brand-row">
      <span class="brand-mark">OhmWatch</span>
      <span class="proj-title">${escapeHtml(payload.meta.projectName)}</span>
      <span class="pill">v${escapeHtml(payload.meta.version)}</span>
      <span class="pill">${escapeHtml(payload.meta.mode)}</span>
    </div>
    <div class="top-actions">
      <button type="button" class="btn" id="ow-view-btn" aria-pressed="false">${t('工程师紧凑','Compact view')}</button>
      <button type="button" class="btn" id="ow-copy-summary">${t('复制复核摘要', 'Copy review summary')}</button>
      <button type="button" class="btn" id="ow-theme-btn">${t('深色主题', 'Dark theme')}</button>
    </div>
  </header>

  <section class="fab">
    <div class="fab-head">
      <h2>${t('投板放行门禁 · 全报告','Fab-Ready Gate · All boards')}</h2>
      <strong id="ow-stamp" role="status">${t('待复核','Review pending')}</strong>
      <button type="button" class="btn" id="ow-sign">${t('复制投板前复核签字清单','Copy sign-off checklist')}</button>
    </div>
    <div class="fab-grid">
      <div style="color:var(--danger)">${t('阻断投板 · FAIL','Blocking FAIL')}<b id="ow-block">${gate.FAIL}</b></div>
      <div style="color:var(--warn)">${t('风险与省钱优化 · RISK','Risks & savings · RISK')}<b id="ow-risk">${gate.RISK}</b>${smt ? `<span>${t('含 SMT 基础库比价','SMT cost reviews')} · ${smt}</span>` : ''}</div>
      <div style="color:var(--sub)">${t('待人工核实 · UNKNOWN','Manual checks · UNKNOWN')}<b id="ow-unknown">${gate.UNKNOWN}</b></div>
      <div style="color:var(--teal)">${t('已核验 / 全部发现','Verified / all findings')}<b id="ow-count">0 / ${payload.findings.length}</b></div>
    </div>
    <progress id="ow-progress" aria-label="${t('核验进度','Review progress')}" max="${Math.max(1,payload.findings.length)}" value="0"></progress>
    <p id="ow-boundary">${t('仅记录本机人工复核。计划修仍算未解决。就绪仅指阻断项已核验，原始结论和证据缺口仍有效，投板前须复扫并签字。','Local review only. Planned fixes remain open. Ready means blockers were manually verified. Findings and evidence gaps still apply. Rescan and sign before fabrication.')}</p>
  </section>

  ${boardSwitcherHtml}

  <section class="banner ${verdictTone}">
    <div class="verdict-row">
      <div class="verdict">${escapeHtml(verdictText)}</div>
      <div class="meta mono">${t('器件 ', 'Components ')}${payload.meta.componentCount} · ${t('网络 ', 'Nets ')}${payload.meta.netCount}${payload.meta.sourceHash ? ` · SHA-256 ${escapeHtml(payload.meta.sourceHash)}` : ''}</div>
    </div>
    <div class="meta">${t('采集缺口：', 'Collection gaps: ')}${escapeHtml(collectionText)} · ${t('证据缺口：', 'Evidence gaps: ')}${escapeHtml(evidenceText)} · ${t('豁免：', 'Waivers: ')}${payload.review.waivedCount}${t(' 项 · 策略：', ' · Policy: ')}<code>${escapeHtml(policyDesc)}</code> · ${t('采集时间：', 'Captured: ')}<code>${escapeHtml(payload.meta.capturedAt)}</code></div>
    <div class="meta">${t('原生 DRC：原理图', 'Native DRC · Schematic')} <code>${escapeHtml(payload.meta.schDrcLabel)}</code> (${payload.meta.schDrcItemCount}) · PCB <code>${escapeHtml(payload.meta.pcbDrcState)}</code> (${payload.meta.pcbDrcCount}) · ${t('格式检查', 'Format check')} <code>${payload.meta.offline ? 'NOT_RUN' : `${payload.meta.formatValidationProblems}${t(' 项错误', ' errors')}`}</code></div>
    ${verdictNoteHtml}
    ${provenanceHtml}
    ${stageHashesHtml}
    <div class="disclaimer">${t('本报告仅覆盖已执行检查，不构成打样许可或硬件安全认证；缺层或缺证据无法确认通过，须结合设计意图与实测进行工程复核。', 'Only executed checks are covered. This is neither fabrication approval nor hardware safety certification. Missing layers or evidence cannot establish a pass. Review against design intent and measurements.')}</div>
    <div class="stage-grid">${stageChipsHtml}</div>
  </section>

  ${preflightHtml}

  <div class="workspace">
    <section class="pane pane-left" aria-label="${t('交互式电路画布', 'Interactive circuit canvas')}">
      <div class="pane-head">
        <div class="tab-group">
          <button type="button" class="btn sm" id="ow-mode-sch">${t('原理图逻辑拓扑', 'Schematic topology')}</button>
          <button type="button" class="btn sm" id="ow-mode-pcb">${t('PCB 2D 板图', 'PCB layout')}</button>
        </div>
        <div class="canvas-tools">
          <button type="button" class="btn sm" id="ow-zoom-out" title="${t('缩小', 'Zoom out')}">−</button>
          <span class="pill" id="ow-zoom-label">100%</span>
          <button type="button" class="btn sm" id="ow-zoom-in" title="${t('放大', 'Zoom in')}">+</button>
          <button type="button" class="btn sm" id="ow-zoom-reset">${t('复位', 'Reset')}</button>
        </div>
      </div>
      <div class="layer-bar" id="ow-layer-bar">
        <label><input type="checkbox" id="ow-ly-top" checked /><span class="layer-dot" style="background:#ef4444"></span>${t('顶层 Top', 'Top')}</label>
        <label><input type="checkbox" id="ow-ly-bottom" checked /><span class="layer-dot" style="background:#3b82f6"></span>${t('底层 Bottom', 'Bottom')}</label>
        <label><input type="checkbox" id="ow-ly-inner" checked /><span class="layer-dot" style="background:#f59e0b"></span>${t('内层 Inner', 'Inner')}</label>
        <label><input type="checkbox" id="ow-ly-pads" checked /><span class="layer-dot" style="background:#f87171"></span>${t('焊盘', 'Pads')}</label>
        <label><input type="checkbox" id="ow-ly-vias" checked /><span class="layer-dot" style="background:#eab308"></span>${t('过孔', 'Vias')}</label>
        <label><input type="checkbox" id="ow-ly-silk" checked /><span class="layer-dot" style="background:#94a3b8"></span>${t('丝印', 'Silkscreen')}</label>
        <label><input type="checkbox" id="ow-ly-outline" checked /><span class="layer-dot" style="background:#a855f7"></span>${t('板框', 'Outline')}</label>
      </div>
      <div class="canvas-stage" id="ow-canvas-stage">
        <canvas id="ow-canvas"></canvas>
        <div class="canvas-badges" id="ow-canvas-badges">
          <span class="c-badge">${t('逻辑拓扑示意图（无原生原理图坐标，非原图排版）', 'Logical topology only. Original schematic coordinates unavailable.')}</span>
          ${ssrTruncNote}
        </div>
        <div class="c-coords mono" id="ow-coords"></div>
        <div class="canvas-empty hidden" id="ow-canvas-empty"></div>
      </div>
      <div class="inspector" id="ow-inspector">
        <div class="insp-meta">${t('点击画布中的器件或网络可查看引脚、连通关系并高亮关联告警；点击右侧告警可在画布居中定位。', 'Select a component or net to inspect pins and related findings. Select a finding to center it on the canvas.')}</div>
      </div>
    </section>

    <section class="pane pane-right" aria-label="${t('审查告警与规则面板', 'Findings and rules')}">
      <div class="pane-head">
        <div class="tab-group">
          <button type="button" class="btn sm active" data-rtab="findings">${t('告警明细', 'Findings')} (${payload.findings.length})</button>
          <button type="button" class="btn sm" data-rtab="rules">${t('规则与覆盖', 'Rules and coverage')}</button>
          <button type="button" class="btn sm" data-rtab="waivers">${t('豁免公示', 'Waivers')} (${payload.waivers.length})</button>
          <button type="button" class="btn sm" data-rtab="bringup">${t('上电点测', 'Bring-up')} (${payload.bringup.reduce((s, b) => s + b.items.length, 0)})</button>
        </div>
        <span class="meta mono" id="ow-visible-count">${t('显示 ', 'Showing ')}${payload.findings.length} / ${payload.findings.length}${t(' 项', '')}</span>
      </div>

      <div class="right-body" id="ow-panel-findings">
        <div class="filter-bar">
          <div class="filter-row">
            <button type="button" class="tab active" data-sev-btn="all">${t('全部', 'All')} (${payload.findings.length})</button>
            <button type="button" class="tab" data-sev-btn="critical">${t('致命', 'Critical')} (${counts.critical})</button>
            <button type="button" class="tab" data-sev-btn="high">${t('高危', 'High')} (${counts.high})</button>
            <button type="button" class="tab" data-sev-btn="medium">${t('建议', 'Medium')} (${counts.medium})</button>
            <button type="button" class="tab" data-sev-btn="low">${t('提示', 'Low')} (${counts.low})</button>
          </div>
          <div class="filter-row">
            <select class="sel" id="ow-filter-stage" aria-label="${t('按阶段筛选', 'Filter by stage')}">
              <option value="all">${t('全部阶段', 'All stages')}</option>
              <option value="SCH">${t('SCH 原理图', 'SCH Schematic')}</option>
              <option value="PCB">${t('PCB 物理板', 'PCB Layout')}</option>
              <option value="GBR">GBR Gerber</option>
              <option value="SYNC">${t('SYNC 跨阶段', 'SYNC Consistency')}</option>
            </select>
            <select class="sel" id="ow-filter-conc" aria-label="${t('按五态结论筛选', 'Filter by conclusion')}">
              <option value="all">${t('全部五态结论', 'All conclusions')}</option>
              <option value="FAIL">FAIL</option>
              <option value="RISK">RISK</option>
              <option value="UNKNOWN">UNKNOWN</option>
              <option value="PASS">PASS</option>
              <option value="NOT_APPLICABLE">NOT_APPLICABLE</option>
            </select>
            <select class="sel" id="ow-filter-chk" aria-label="${t('按复核与豁免状态筛选', 'Filter by review and waiver status')}">
              <option value="all">${t('全部复核态', 'All review states')}</option>
              <option value="unchecked">${t('未复核', 'Unchecked')}</option>
              <option value="checked">${t('已复核', 'Reviewed')}</option>
              <option value="stale">${t('豁免已失效', 'Stale waivers')}</option>
            </select>
            <input type="search" id="q" placeholder="${t('搜索位号 / 网络 / 规则 ID / 证据...', 'Search references, nets, rule IDs or evidence…')}" />
          </div>
          <div class="active-filter-banner hidden" id="ow-canvas-filter-banner"></div>
        </div>
        <main id="list">${cardsHtml}</main>
      </div>

      <div class="right-body hidden" id="ow-panel-rules">
        <div class="sec-title">${t('五态规则评估统计', 'Rule evaluations')}</div>
        ${ruleKpiHtml}
        ${ruleRowsHtml}
        ${blindSpotsHtml}
        ${deviceCovHtml}
        ${uncoveredIcsHtml}
        ${aiReviewHtml}
      </div>

      <div class="right-body hidden" id="ow-panel-waivers">
        <div class="sec-title">${t('已人工豁免告警公示（Waivers）', 'Manual waivers')}</div>
        ${waiversHtml}
      </div>

      <div class="right-body hidden" id="ow-panel-bringup"></div>
    </section>
  </div>
</div>
<div class="toast" id="ow-toast" role="status" aria-live="polite"></div>
<script id="ohmwatch-report-data" type="application/json">${safeJsonForHtmlScript(payload)}</script>
<script>${clientScript(en)}</script>
</body>
</html>`;
}
