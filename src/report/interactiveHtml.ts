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

function renderSsrPreflightSection(
  preflight: SimulationPreflight,
  knownSecrets?: ReadonlyArray<string | undefined>,
  knownPaths?: ReadonlyArray<string | undefined>,
): string {
  const clean = (v: unknown) => sanitizeText(v, knownSecrets, knownPaths);
  const boardsHtml = preflight.boards
    .map((board) => {
      const { counts: c, coverage: v, emptyPads: pads } = board;
      const jobsHtml = board.jobs.length
        ? `<div class="pf-block"><div class="pf-sub">局部工况 (${board.jobs.length})</div><ul class="pf-list">${board.jobs
            .map((j) => {
              const val = j.result ? `${j.result.value} ${j.result.unit}` : j.reason || '';
              return `<li><code>${escapeHtml(clean(j.moduleId))}</code> · <code>${escapeHtml(clean(j.mode))}</code> · <code>${escapeHtml(clean(j.probe))}</code> · <strong>${escapeHtml(clean(j.state))}</strong>${val ? ` · ${escapeHtml(clean(val))}` : ''}${j.assumption ? ` <span class="pf-dim">(${escapeHtml(clean(j.assumption))})</span>` : ''}</li>`;
            })
            .join('')}</ul></div>`
        : '';

      const rejSkipItems = [
        ...board.rejected.map(
          (item) =>
            `<li><span class="pf-tag warn">拒绝 ${escapeHtml(clean(item.code || ''))}</span> <code>${escapeHtml(clean(item.moduleId))}</code> · ${escapeHtml(clean(item.reason))}</li>`,
        ),
        ...board.skipped.map(
          (item) =>
            `<li><span class="pf-tag">跳过</span> <code>${escapeHtml(clean(item.moduleId))}</code> · ${escapeHtml(clean(item.reason))}</li>`,
        ),
      ];
      const rejSkipHtml = rejSkipItems.length
        ? `<div class="pf-block"><div class="pf-sub">拒绝 (${board.rejected.length}) 与跳过 (${board.skipped.length})</div><ul class="pf-list">${rejSkipItems.join('')}</ul></div>`
        : '';

      const tracesHtml = board.regulatorTraces.length
        ? `<div class="pf-block"><div class="pf-sub">开关稳压器六步追踪（拓扑证据）</div>${board.regulatorTraces
            .map((trace) => {
              const stepsHtml = REGULATOR_STEP_ORDER.map((key) => {
                const step = trace.steps[key];
                const pins = step.candidates
                  .map((p) => `${clean(p.ref)}.${clean(p.pin)}=${clean(p.net || p.node)}`)
                  .join(', ');
                return `<li><strong>${escapeHtml(REGULATOR_STEP_LABELS[key])}</strong>: <code>${escapeHtml(clean(step.result))}</code>${step.reason ? ` · ${escapeHtml(clean(step.reason))}` : ''}${pins ? ` · <code>${escapeHtml(pins)}</code>` : ''}</li>`;
              }).join('');
              return `<div class="pf-trace"><code>${escapeHtml(clean(trace.moduleId))}</code> [${escapeHtml(trace.refs.map(clean).join(', '))}]<ul class="pf-list">${stepsHtml}</ul></div>`;
            })
            .join('')}</div>`
        : '';

      const padsHtml = !pads.available
        ? `<div class="pf-block"><div class="pf-sub">空网焊盘</div><div class="pf-dim">UNKNOWN · 未采集 PCB 焊盘（不得解读为零异常）</div></div>`
        : `<div class="pf-block"><div class="pf-sub">空网焊盘三类归因</div><ul class="pf-list">${EMPTY_PAD_GROUP_ORDER.map((groupKey) => {
            const label = EMPTY_PAD_GROUP_LABELS[groupKey];
            const count = pads.counts[groupKey] ?? 0;
            const groupItems = pads.items
              .filter((p) => p.reason === groupKey)
              .map((p) => `${clean(p.designator)}.${clean(p.pinNumber)}${p.schematicNet ? `(${clean(p.schematicNet)})` : ''}`)
              .join(', ');
            return `<li><strong>${escapeHtml(label)} (${escapeHtml(groupKey)})</strong>: ${count}${groupItems ? ` · <code>${escapeHtml(groupItems)}</code>` : ''}</li>`;
          }).join('')}</ul></div>`;

      return `<details class="pf-board" open>
  <summary><strong>${escapeHtml(clean(board.boardId))}</strong> · ${escapeHtml(clean(board.reason))}</summary>
  <div class="pf-stats">
    <span>元件分类 ${escapeHtml(formatRatio(v.classified))}</span>
    <span>非 NC 引脚有网 ${escapeHtml(formatRatio(v.connectedPins))}</span>
    <span>实际求解涉及元件 ${escapeHtml(formatRatio(v.solvedParts))}</span>
    <span>工况收敛 ${escapeHtml(formatRatio(v.converged))}</span>
    <span>成功/尝试 ${c.succeeded}/${c.attempted}</span>
    <span>跳过 ${c.skipped}</span>
    <span>拒绝 ${c.rejected}</span>
    <span>执行错误 ${c.errors}</span>
    <span>范围外 ${c.outOfScope}</span>
    <span>未运行 ${c.unattempted}</span>
  </div>
  ${jobsHtml}${rejSkipHtml}${tracesHtml}${padsHtml}
</details>`;
    })
    .join('\n');

  return `<section class="preflight" id="ow-preflight">
  <div class="pf-head">
    <strong>${escapeHtml(clean(preflight.scope))}</strong>
    <span class="pf-tag">功能: ${escapeHtml(clean(preflight.status))}</span>
  </div>
  <div class="pf-note">${escapeHtml(SIM_PREFLIGHT_BOUNDARY_NOTE)} · ${escapeHtml(clean(preflight.reason))}</div>
  <div class="pf-dim">首版报告不内嵌直流波形图；如需交互查看直流/瞬态曲线，请在桌面端前往「电路仿真」实验室重新运行。</div>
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
      version: clean(report.version || '1.2.0'),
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

function renderSsrFindingCard(f: SanitizedFindingPayload, showBoard: boolean): string {
  const sevLabel = SEVERITY_LABELS[f.severity] ?? f.severity;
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
    <label class="chk-wrap" title="标记已人工复核"><input type="checkbox" class="ow-chk" data-fid="${escapeHtml(f.id)}" /></label>
    <span class="badge ${escapeHtml(f.severity)}">${escapeHtml(sevLabel)}</span>
    <span class="pill stage">${escapeHtml(f.stage)}</span>
    <span class="pill conc-${escapeHtml(f.conclusion.toLowerCase())}">${escapeHtml(f.conclusion)}</span>
    ${f.authority ? `<span class="pill auth">${escapeHtml(f.authority)}</span>` : ''}
    ${showBoard && f.boardId ? `<span class="pill board">${escapeHtml(f.boardId)}</span>` : ''}
    ${f.waiverStatus === 'stale' ? `<span class="pill warn">豁免失效</span>` : ''}
    <span class="title">${f.idx}. ${escapeHtml(f.title)}</span>
  </header>
  <div class="card-body">
    ${chips ? `<div class="chips">${chips}</div>` : ''}
    ${f.evidence ? `<p class="ev">${escapeHtml(f.evidence)}</p>` : ''}
    ${f.suggestion ? `<div class="sug"><strong>整改建议：</strong>${escapeHtml(f.suggestion)}</div>` : ''}
    ${f.assumptions ? `<div class="note-line"><strong>适用前提：</strong>${escapeHtml(f.assumptions)}</div>` : ''}
    ${f.manualCheckStep ? `<div class="note-line"><strong>人工复核：</strong>${escapeHtml(f.manualCheckStep)}</div>` : ''}
    <div class="meta-row">
      <code>${escapeHtml(f.ruleId)}</code>
      ${f.datasheetUrl ? `<a href="${escapeHtml(f.datasheetUrl)}" target="_blank" rel="noopener noreferrer">查看原厂 Datasheet →</a>` : ''}
    </div>
  </div>
</article>`;
}

const REPORT_CSS = `
:root {
  --bg:#f4f6fa; --surface:#ffffff; --surface-2:#f8fafc; --canvas-bg:#f6f8fb;
  --text:#0f172a; --sub:#475569; --muted:#64748b; --border:#dde3ec; --border-strong:#cbd5e1;
  --accent:#2563eb; --accent-soft:rgba(37,99,235,.11); --teal:#0d9488;
  --danger:#dc2626; --danger-soft:rgba(220,38,38,.11);
  --warn:#c2610c; --warn-soft:rgba(217,119,6,.12);
  --ok:#059669; --ok-soft:rgba(5,150,105,.10);
  --shadow:0 1px 2px rgba(15,23,42,.05);
}
[data-theme="dark"] {
  --bg:#0b1019; --surface:#121826; --surface-2:#171f30; --canvas-bg:#0a0e16;
  --text:#edf2fa; --sub:#9aa7bd; --muted:#7b8aa2; --border:#232e42; --border-strong:#33415a;
  --accent:#5b8cff; --accent-soft:rgba(91,140,255,.16); --teal:#2dd4bf;
  --danger:#f87171; --danger-soft:rgba(248,113,113,.15);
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
  border-radius:8px; background:var(--accent); color:#fff; font-weight:700; font-size:12px;
  letter-spacing:.02em; flex-shrink:0;
}
.proj-title { font-size:16px; font-weight:700; word-break:break-word; }
.top-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.btn {
  border:1px solid var(--border); background:var(--surface-2); color:var(--text);
  border-radius:9px; padding:6px 11px; font-size:12px; cursor:pointer; white-space:nowrap;
  transition:border-color .15s, background .15s;
}
.btn:hover { border-color:var(--accent); }
.btn.active, .btn.primary { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; }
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
.tab.active { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; }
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
.card.done { opacity:.58; }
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
const CLIENT_SCRIPT = `(function () {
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
    try { window.localStorage.setItem(k, String(v)); } catch (_) {}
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

  var stateKey = 'ohmwatch_offline_chk_v1:' + (DATA.meta.sourceHash || DATA.meta.projectName || 'board');
  var checkedSet = new Set();
  try {
    var saved = safeGet(stateKey);
    if (saved) {
      var arr = JSON.parse(saved);
      if (Array.isArray(arr)) arr.forEach(function (x) { if (typeof x === 'string') checkedSet.add(x); });
    }
  } catch (_) {}

  function saveChecked() {
    safeSet(stateKey, JSON.stringify(Array.from(checkedSet)));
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
    if (btn) btn.textContent = state.theme === 'dark' ? '浅色主题' : '深色主题';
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
  var SECTION_NAMES = ['电源', '核心 IC', '连接器', '分立/无源'];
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
        badges.appendChild(el('span', 'c-badge', '逻辑拓扑示意图（无原生原理图坐标，非原图排版）'));
      } else if (hasPcb) {
        badges.appendChild(el('span', 'c-badge', 'PCB 2D 物理板图（坐标单位 mil）'));
        if (board.pcb.truncation && board.pcb.truncation.truncated) {
          badges.appendChild(el('span', 'c-badge warn', '已裁剪显示 ' + board.pcb.truncation.shownTotal + '/' + board.pcb.truncation.rawTotal + ' 条图元（不影响完整告警列表）'));
        }
      }
    }

    if (emptyEl) {
      clearNode(emptyEl);
      if (state.canvasMode === 'pcb' && !hasPcb) {
        emptyEl.classList.remove('hidden');
        emptyEl.appendChild(el('strong', '', 'UNKNOWN · 无 PCB 几何数据'));
        emptyEl.appendChild(el('div', '', '当前快照未包含 PCB 走线/焊盘/板框几何，无法绘制物理板图。'));
        var swBtn = el('button', 'btn primary', '切换到原理图逻辑拓扑视图');
        swBtn.type = 'button';
        swBtn.addEventListener('click', function () { setCanvasMode('schematic'); });
        emptyEl.appendChild(swBtn);
      } else if (state.canvasMode === 'schematic' && (!board || (board.components.length === 0 && board.nets.length === 0))) {
        emptyEl.classList.remove('hidden');
        emptyEl.appendChild(el('strong', '', 'UNKNOWN · 无原理图器件与网表数据'));
        emptyEl.appendChild(el('div', '', '当前报告未附带原理图快照，可继续在右侧查看全部告警与规则矩阵。'));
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
      box.appendChild(el('div', 'insp-meta', '点击画布中的器件或网络可查看引脚、连通关系并高亮关联告警；点击右侧告警可在画布居中定位。'));
      return;
    }
    var head = el('div', 'insp-head');
    var titleText = state.selectedDes ? ('已选器件: ' + state.selectedDes) : ('已选网络: ' + state.selectedNet);
    head.appendChild(el('strong', 'mono', titleText));
    var actions = el('div', 'canvas-tools');
    var filterBtn = el('button', state.onlyCanvasMatch ? 'btn sm active' : 'btn sm', state.onlyCanvasMatch ? '已筛选关联告警' : '仅看关联告警');
    filterBtn.type = 'button';
    filterBtn.addEventListener('click', function () {
      state.onlyCanvasMatch = !state.onlyCanvasMatch;
      renderInspector();
      applyFindingFilters();
    });
    var clearBtn = el('button', 'btn sm', '清除高亮');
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
        var metaParts = [comp.pn, comp.val, comp.fp, '关联告警 ' + related.length + ' 项'].filter(Boolean);
        box.appendChild(el('div', 'insp-meta', metaParts.join(' · ')));
        if (comp.pins.length > 0) {
          var pWrap = el('div', 'insp-chips');
          comp.pins.slice(0, 14).forEach(function (p) {
            var ch = el('button', 'chip net', (p.pinNo || '?') + ':' + p.net);
            ch.type = 'button';
            ch.addEventListener('click', function () { selectCanvasNet(p.net); });
            pWrap.appendChild(ch);
          });
          if (comp.pins.length > 14) pWrap.appendChild(el('span', 'pill', '+' + (comp.pins.length - 14) + ' 引脚'));
          box.appendChild(pWrap);
        }
      } else {
        box.appendChild(el('div', 'insp-meta', '关联告警 ' + related.length + ' 项'));
      }
    } else if (board && state.selectedNet) {
      var netEntry = null;
      for (var i = 0; i < board.nets.length; i++) {
        if (board.netNames[board.nets[i][0]] === state.selectedNet) { netEntry = board.nets[i]; break; }
      }
      var kindLabel = netEntry ? (netEntry[1] === 'p' ? '电源网络' : netEntry[1] === 'g' ? '地网络' : '信号网络') : '网络';
      var pinCount = netEntry ? netEntry[2].length : 0;
      box.appendChild(el('div', 'insp-meta', kindLabel + ' · 连接引脚 ' + pinCount + ' 个 · 关联告警 ' + related.length + ' 项'));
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
    var sevLabels = { all: '全部', critical: '致命', high: '高危', medium: '建议', low: '提示' };
    var sevBtnsAll = document.querySelectorAll('[data-sev-btn]');
    for (var sb = 0; sb < sevBtnsAll.length; sb++) {
      var sv = sevBtnsAll[sb].getAttribute('data-sev-btn') || 'all';
      if (sv in sevLabels) sevBtnsAll[sb].textContent = sevLabels[sv] + ' (' + (sevCounts[sv] || 0) + ')';
    }
    var countEl = document.getElementById('ow-visible-count');
    if (countEl) countEl.textContent = '显示 ' + visibleCount + ' / ' + scoped.length + ' 项 · 已复核 ' + checkedInBoard + ' 项';
    var fTab = document.querySelector('[data-rtab="findings"]');
    if (fTab) fTab.textContent = '告警明细 (' + scoped.length + ')';

    var waiverRows = document.querySelectorAll('#ow-panel-waivers tbody tr[data-board]');
    var visibleWaivers = 0;
    for (var wi = 0; wi < waiverRows.length; wi++) {
      var wb = waiverRows[wi].getAttribute('data-board') || '';
      var showW = !multi || !wb || wb === state.boardId;
      waiverRows[wi].style.display = showW ? '' : 'none';
      if (showW) visibleWaivers++;
    }
    var wTab = document.querySelector('[data-rtab="waivers"]');
    if (wTab) wTab.textContent = '豁免公示 (' + (waiverRows.length ? visibleWaivers : (DATA.waivers || []).length) + ')';
    var wPanel = document.getElementById('ow-panel-waivers');
    if (wPanel && waiverRows.length > 0) {
      var wWrap = wPanel.querySelector('.table-wrap');
      if (wWrap) wWrap.style.display = visibleWaivers > 0 ? '' : 'none';
      var wEmpty = document.getElementById('ow-waivers-empty');
      if (!wEmpty) {
        wEmpty = el('div', 'empty hidden', '当前子板无人工豁免项（Waivers = 0）。');
        wEmpty.id = 'ow-waivers-empty';
        wPanel.appendChild(wEmpty);
      }
      wEmpty.classList.toggle('hidden', visibleWaivers > 0);
    }
    var bpTab = document.querySelector('[data-rtab="bringup"]');
    if (bpTab) {
      var curBp = getCurrentBringupBoard();
      bpTab.textContent = '上电点测 (' + (curBp && curBp.items ? curBp.items.length : 0) + ')';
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
        listEmpty = el('div', 'empty hidden', '当前筛选条件下无匹配告警（可切换子板、调整筛选或清空搜索词）。');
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
        banner.appendChild(el('span', '', '当前按画布对象筛选：' + (state.selectedDes || state.selectedNet)));
        var btn = el('button', 'btn sm', '显示全部告警');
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
            : ('拓扑坐标 (' + Math.round(wx) + ', ' + Math.round(wy) + ')');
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

  bindClick('ow-copy-summary', function () {
    var lines = [
      'OhmWatch 离线审查复核摘要 — ' + DATA.meta.projectName,
      '审查状态: ' + DATA.review.label + ' (' + DATA.review.state + ')',
      '总告警: ' + DATA.findings.length + ' 项 · 已人工复核勾选: ' + checkedSet.size + ' 项 · 豁免: ' + DATA.waivers.length + ' 项',
      ''
    ];
    DATA.findings.forEach(function (f) {
      var mark = checkedSet.has(f.id) ? '[x]' : '[ ]';
      lines.push(mark + ' #' + f.idx + ' [' + f.severity.toUpperCase() + '/' + f.conclusion + '] ' + f.ruleId + ' — ' + f.title + (f.designators.length ? ' (' + f.designators.join(', ') + ')' : ''));
    });
    var text = lines.join('\\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast('已复制复核摘要到剪贴板'); }).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  });
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast('已复制复核摘要');
    } catch (_) { showToast('当前环境不允许剪贴板复制'); }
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
    if (!m) return { verdict: 'PENDING', reason: '尚未录入实测数据', reading: '—', faultMode: null };
    var hasNum = typeof m.measuredValue === 'number' && Number.isFinite(m.measuredValue);
    var v = hasNum ? m.measuredValue : null;
    var beep = Boolean(m.continuityBeep);
    var manual = m.manualStatus || null;
    var th = item.thresholds || {};
    if (item.kind === 'rail_short_check') {
      var shortLim = typeof th.shortThresholdOhm === 'number' ? th.shortThresholdOhm : (item.isLowResistanceCoreRail ? 0.5 : 10);
      if (v !== null) {
        var rStr = (Math.round(v * 100) / 100) + ' Ω' + (beep ? ' (蜂鸣)' : '');
        if (v < 0) return { verdict: 'MANUAL', reason: '阻值读数为负，请断电放净余电后重测', reading: rStr, faultMode: null };
        if (v < shortLim) return { verdict: 'FAIL', reason: '实测 ' + (Math.round(v * 100) / 100) + ' Ω 低于短路阈值 ' + shortLim + ' Ω，严禁通电！', reading: rStr, faultMode: 'short_to_gnd' };
        if (item.isLowResistanceCoreRail && typeof th.manualBandMaxOhm === 'number' && v < th.manualBandMaxOhm) {
          return { verdict: 'MANUAL', reason: '低阻核轨实测落入人工复核低阻带 (' + shortLim + '~' + th.manualBandMaxOhm + ' Ω)，请对照手册/良板确认', reading: rStr, faultMode: null };
        }
        return { verdict: 'PASS', reason: '实测对地阻值高于安全门槛', reading: rStr, faultMode: null };
      }
      if (beep) {
        if (item.isLowResistanceCoreRail) return { verdict: 'MANUAL', reason: '低阻核轨蜂鸣档易误报，请用电阻档录入精确阻值', reading: '蜂鸣档导通', faultMode: null };
        return { verdict: 'FAIL', reason: '蜂鸣档导通报警，判定对地短路！', reading: '蜂鸣档短路', faultMode: 'short_to_gnd' };
      }
      if (manual) return { verdict: manual, reason: manual === 'PASS' ? '人工确认无短路' : manual === 'FAIL' ? '人工标记短路异常' : '人工复核', reading: manual, faultMode: manual === 'FAIL' ? 'short_to_gnd' : null };
      return { verdict: 'PENDING', reason: '尚未录入实测数据', reading: '—', faultMode: null };
    }
    if (item.kind === 'rail_voltage_check') {
      if (v !== null) {
        var vStr = (Math.round(v * 1000) / 1000) + ' V';
        if (item.targetStatus === 'UNSPECIFIED' || typeof th.min !== 'number' || typeof th.max !== 'number') {
          return { verdict: 'MANUAL', reason: '缺少明确目标电压范围，诚实标为 MANUAL（不瞎判 PASS/FAIL）', reading: vStr, faultMode: null };
        }
        if (v >= th.min && v <= th.max) return { verdict: 'PASS', reason: '实测落在允许范围 [' + th.min + 'V, ' + th.max + 'V] 内', reading: vStr, faultMode: null };
        if (v <= 0.1) return { verdict: 'FAIL', reason: '实测 ' + vStr + '（0V 无输出），期望 [' + th.min + 'V, ' + th.max + 'V]', reading: vStr, faultMode: 'rail_zero_volt' };
        if (v > th.max) return { verdict: 'FAIL', reason: '实测 ' + vStr + ' 超过上限 ' + th.max + 'V（过压危险，立即断电！）', reading: vStr, faultMode: 'rail_overvoltage' };
        return { verdict: 'FAIL', reason: '实测 ' + vStr + ' 低于下限 ' + th.min + 'V（欠压异常）', reading: vStr, faultMode: 'rail_undervoltage' };
      }
      if (manual) {
        var coerced = (item.targetStatus === 'UNSPECIFIED' && manual !== 'FAIL') ? 'MANUAL' : manual;
        return { verdict: coerced, reason: coerced === 'FAIL' ? '人工判定轨压异常' : coerced === 'PASS' ? '人工确认轨压正常' : '人工复核', reading: coerced, faultMode: coerced === 'FAIL' ? 'rail_zero_volt' : null };
      }
      return { verdict: 'PENDING', reason: '尚未录入实测电压', reading: '—', faultMode: null };
    }
    var defMode = item.kind === 'visual_check' ? 'visual_fault' : item.kind === 'clock_check' ? 'clock_fault' : item.kind === 'reset_boot_check' ? 'reset_fault' : 'bus_fault';
    if (v !== null) {
      var unit = th.unit && th.unit !== 'check' ? (' ' + th.unit) : '';
      var fStr = (Math.round(v * 1000) / 1000) + unit;
      if (item.targetStatus === 'UNSPECIFIED' || typeof th.min !== 'number' || typeof th.max !== 'number') {
        return { verdict: 'MANUAL', reason: '缺少确定性数值阈值，已记录实测并标为 MANUAL', reading: fStr, faultMode: null };
      }
      if (v >= th.min && v <= th.max) return { verdict: 'PASS', reason: '实测落在目标范围 [' + th.min + ', ' + th.max + ']' + unit + ' 内', reading: fStr, faultMode: null };
      return { verdict: 'FAIL', reason: '实测超出目标范围 [' + th.min + ', ' + th.max + ']' + unit, reading: fStr, faultMode: defMode };
    }
    if (manual) return { verdict: manual, reason: manual === 'PASS' ? '已勾选通过' : manual === 'FAIL' ? '已标记异常' : '人工复核', reading: manual, faultMode: manual === 'FAIL' ? defMode : null };
    return { verdict: 'PENDING', reason: '尚未录入实测结果', reading: '—', faultMode: null };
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
      showToast('已导出 ' + filename);
    } catch (_) {
      showToast('导出失败：当前环境不支持 Blob 下载');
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
    var stageNames = ['Stage 0 · 断电外观与测短路', 'Stage 1 · 限流上电按拓扑测轨压', 'Stage 2 · 晶振/复位/通信接口核对'];
    var lines = [
      '# OhmWatch 回板防冒烟上电点测记录 — ' + DATA.meta.projectName,
      '',
      '- **板卡**：' + bp.boardName + ' (' + bp.boardId + ')',
      '- **坐标状态**：' + bp.coordinateStatus + ' · **导出时间**：' + nowIso,
      ''
    ];
    [0, 1, 2].forEach(function (stId) {
      var stItems = bp.items.filter(function (x) { return x.stage === stId; });
      if (!stItems.length) return;
      lines.push('## ' + stageNames[stId], '', '| # | 点测项 | 推荐测点 | 目标判据 | 实测值 | 判定 | 备注 |', '| :---: | --- | --- | --- | --- | :---: | --- |');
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
      root.appendChild(el('div', 'empty', '当前报告未包含上电点测数据。'));
      return;
    }

    var head = el('div', 'bu-head');
    var headLeft = el('div', 'filter-row');
    headLeft.appendChild(el('strong', '', '回板防冒烟 3 阶段点测 · ' + bp.boardName));
    headLeft.appendChild(el('span', 'pill', bp.coordinateStatus === 'EXACT' ? 'PCB 坐标精确' : '坐标 UNKNOWN'));
    head.appendChild(headLeft);

    var actions = el('div', 'filter-row');
    var btnMd = el('button', 'btn sm', '导出 Markdown');
    btnMd.type = 'button';
    btnMd.addEventListener('click', function () { exportBringup('md'); });
    var btnJson = el('button', 'btn sm', '导出 JSON');
    btnJson.type = 'button';
    btnJson.addEventListener('click', function () { exportBringup('json'); });
    var btnReset = el('button', 'btn sm', '清空记录');
    btnReset.type = 'button';
    btnReset.addEventListener('click', function () {
      bp.items.forEach(function (it) { delete buMeas[it.id]; });
      saveBuMeas();
      renderBringupPanel();
      showToast('已清空本板实测记录');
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
      root.appendChild(el('div', 'empty', 'UNKNOWN · ' + (bp.statusReason || '无法生成电气上电点测工单。')));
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
      ['总计', counts.total, ''],
      ['PASS', counts.PASS, 'color:var(--ok)'],
      ['FAIL', counts.FAIL, 'color:var(--danger)'],
      ['MANUAL', counts.MANUAL, 'color:var(--warn)'],
      ['待测', counts.PENDING, '']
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
    ['Stage 0 断电测短路', 'Stage 1 拓扑测轨压', 'Stage 2 晶振/复位/接口'].forEach(function (lbl, idx) {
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
      root.appendChild(el('div', 'empty', '当前阶段无可执行点测项。'));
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
        left.appendChild(el('span', 'pill warn', '<=1.2V 低阻核轨'));
      }
      ch.appendChild(left);

      var right = el('div', 'filter-row');
      right.appendChild(el('span', 'bu-verdict ' + vCls, ev.verdict === 'PENDING' ? '待测' : ev.verdict));
      var ftShown = Object.prototype.hasOwnProperty.call(buFaultOpen, it.id) ? Boolean(buFaultOpen[it.id]) : (ev.verdict === 'FAIL');
      var ftBtn = el('button', 'btn sm', ftShown ? '收起排查树' : '故障树');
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
      if (it.currentLimitAdvice) body.appendChild(el('div', 'note-line', '上电建议：' + it.currentLimitAdvice));

      if (it.bestPad) {
        var padBox = el('div', 'bu-pad-box');
        var padRow = el('div', 'bu-pad-row');
        padRow.appendChild(el('strong', '', '推荐测点：'));
        var padBtn = el('button', 'chip dev', it.bestPad.designator + '.' + (it.bestPad.pinNumber || '?'));
        padBtn.type = 'button';
        padBtn.addEventListener('click', function () { selectCanvasDes(it.bestPad.designator); });
        padRow.appendChild(padBtn);
        padRow.appendChild(el('span', 'pill', it.bestPad.categoryLabel));
        padRow.appendChild(el('span', 'pill', it.bestPad.coordinateStatus === 'EXACT' && it.bestPad.xMm !== null ? (it.bestPad.layerLabel + ' (' + it.bestPad.xMm + ', ' + it.bestPad.yMm + ' mm)') : '坐标 UNKNOWN'));
        if (it.bestPad.probeWarning === 'FINE_PITCH_AVOID') padRow.appendChild(el('span', 'pill warn', '密脚避让兜底'));
        padBox.appendChild(padRow);
        padBox.appendChild(el('div', 'meta', it.bestPad.reason));
        body.appendChild(padBox);
      }

      body.appendChild(el('div', 'note-line', '目标判据：' + it.targetSummary));

      var inputs = el('div', 'bu-inputs');
      if (it.thresholds && it.thresholds.unit && it.thresholds.unit !== 'check') {
        var numIn = document.createElement('input');
        numIn.type = 'number';
        numIn.step = 'any';
        numIn.className = 'bu-num';
        numIn.placeholder = '实测 (' + it.thresholds.unit + ')';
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
        beepLbl.appendChild(el('span', 'meta', ' 蜂鸣响'));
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
      noteIn.placeholder = '实测备注...';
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
      body.appendChild(el('div', 'meta', ev.reason + (ev.reading !== '—' ? (' · 记录：' + ev.reading) : '')));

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
              var jmp = el('button', 'btn sm', '查看告警');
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
      if (target && target.classList && target.classList.contains('ow-chk')) {
        var fid = target.getAttribute('data-fid') || '';
        if (target.checked) checkedSet.add(fid); else checkedSet.delete(fid);
        saveChecked();
        applyFindingFilters();
      }
    });
    listEl.addEventListener('click', function (e) {
      var target = e.target;
      if (!target || !target.closest) return;
      if (target.closest('.chk-wrap') || target.closest('a')) return;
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

export function renderInteractiveHtmlReport(
  report: ScanReportData,
  options?: InteractiveHtmlReportOptions,
): string {
  const payload = buildReportPayload(report, options);
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of payload.findings) {
    if (f.severity in counts) counts[f.severity as keyof typeof counts] += 1;
  }

  const verdictText =
    counts.critical > 0
      ? `发现 ${counts.critical} 项致命告警 · ${payload.review.label}`
      : payload.review.label;
  const verdictTone =
    counts.critical > 0 || payload.review.state === 'ISSUES_FOUND'
      ? 'danger'
      : counts.high > 0 || payload.review.state !== 'NO_KNOWN_FINDINGS'
        ? 'warn'
        : 'ok';

  const multiBoard = payload.boards.length > 1;
  const boardSwitcherHtml = multiBoard
    ? `<div class="board-bar"><span class="board-bar-label">子板视图 (${payload.boards.length})：</span>${payload.boards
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
    ? `<div class="meta">版本追溯：解析器 <code>${escapeHtml(payload.review.provenance.parserVersion)}</code> · 工艺 <code>${escapeHtml(payload.review.provenance.fabProfileId ?? '未指定')}${payload.review.provenance.fabProfileVersion ? `@${escapeHtml(payload.review.provenance.fabProfileVersion)}` : ''}</code> · 导出链 <code>${escapeHtml(payload.review.provenance.gerberExportTrust ?? 'not_applicable')}</code>${payload.review.provenance.provenanceNote ? ` · ${escapeHtml(payload.review.provenance.provenanceNote)}` : ''}</div>`
    : '';

  const stageHashesHtml = payload.review.stageHashes
    ? `<div class="meta">内容哈希：${Object.entries(payload.review.stageHashes)
        .map(([k, v]) => `${escapeHtml(k)}=<code>${escapeHtml(v)}</code>`)
        .join(' · ')}</div>`
    : '';

  const verdictNoteHtml = payload.review.overallReleaseVerdict
    ? `<div class="meta">综合发布判定：<code>${escapeHtml(payload.review.overallReleaseVerdict.status)}</code> — ${escapeHtml(payload.review.overallReleaseVerdict.message)}</div>`
    : '';

  const preflightHtml = report.simulationPreflight
    ? renderSsrPreflightSection(report.simulationPreflight, options?.knownSecrets, options?.knownPaths)
    : '';

  const cardsHtml =
    payload.findings.length === 0
      ? '<div class="empty">当前 0 项告警；请核对采集与证据覆盖范围。</div>'
      : payload.findings.map((f) => renderSsrFindingCard(f, multiBoard)).join('\n');

  const ruleKpiHtml = `<div class="kpi-grid">
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.PASS}</div><div class="k-lbl">PASS</div></div>
    <div class="kpi"><div class="k-num" style="color:var(--danger)">${payload.ruleSummary.conclusions.FAIL}</div><div class="k-lbl">FAIL</div></div>
    <div class="kpi"><div class="k-num" style="color:var(--warn)">${payload.ruleSummary.conclusions.RISK}</div><div class="k-lbl">RISK</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.UNKNOWN}</div><div class="k-lbl">UNKNOWN</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.conclusions.NOT_APPLICABLE}</div><div class="k-lbl">N/A</div></div>
    <div class="kpi"><div class="k-num">${payload.ruleSummary.execution.NOT_RUN}</div><div class="k-lbl">NOT_RUN</div></div>
  </div>`;

  const ruleRowsHtml = payload.ruleSummary.rows.length
    ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>规则 ID</th><th>阶段</th><th>层级</th><th>执行态</th><th>结论</th><th>P / F / R / U / NA</th></tr></thead><tbody>${payload.ruleSummary.rows
        .map(
          (r) =>
            `<tr><td><code>${escapeHtml(r.ruleId)}</code></td><td>${escapeHtml(r.stage)}</td><td>${escapeHtml(r.authority)}</td><td>${escapeHtml(r.runState)}</td><td><code>${escapeHtml(r.conclusion)}</code></td><td class="mono">${r.counts.PASS}/${r.counts.FAIL}/${r.counts.RISK}/${r.counts.UNKNOWN}/${r.counts.NOT_APPLICABLE}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<div class="empty">当前扫描未附带逐条规则评估明细。</div>';

  const blindSpotRows: string[] = [];
  if (payload.coverage.netlistUnavailable) {
    blindSpotRows.push('<tr><td>网表连通性</td><td>不可用</td><td>canvas_fallback 模式，依赖网表的电气规则未评估</td></tr>');
  }
  if (payload.coverage.unknownRailNets.length) {
    blindSpotRows.push(`<tr><td>未知电压电源网</td><td>${payload.coverage.unknownRailNets.length}</td><td>${escapeHtml(payload.coverage.unknownRailNets.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownSupplySpecs.length) {
    blindSpotRows.push(`<tr><td>未知供电规格</td><td>${payload.coverage.unknownSupplySpecs.length}</td><td>${escapeHtml(payload.coverage.unknownSupplySpecs.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownCapRated.length) {
    blindSpotRows.push(`<tr><td>未标注耐压电容</td><td>${payload.coverage.unknownCapRated.length}</td><td>${escapeHtml(payload.coverage.unknownCapRated.join(', '))}</td></tr>`);
  }
  if (payload.coverage.unknownMinVoltage.length) {
    blindSpotRows.push(`<tr><td>最小工作电压未知</td><td>${payload.coverage.unknownMinVoltage.length}</td><td>${escapeHtml(payload.coverage.unknownMinVoltage.join(', '))}</td></tr>`);
  }
  if (payload.coverage.missingOperatingConditions.length) {
    blindSpotRows.push(`<tr><td>缺失工作条件</td><td>${payload.coverage.missingOperatingConditions.length}</td><td>${escapeHtml(payload.coverage.missingOperatingConditions.join('；'))}</td></tr>`);
  }
  if (payload.coverage.datasheetLoadWarnings.length) {
    blindSpotRows.push(`<tr><td>规格书加载告警</td><td>${payload.coverage.datasheetLoadWarnings.length}</td><td>${escapeHtml(payload.coverage.datasheetLoadWarnings.join('；'))}</td></tr>`);
  }
  const blindSpotsHtml = blindSpotRows.length
    ? `<div class="sec-title">覆盖盲区与未验证项声明</div><div class="table-wrap"><table class="tbl"><thead><tr><th>盲区类别</th><th>数量</th><th>明细</th></tr></thead><tbody>${blindSpotRows.join('')}</tbody></table></div>`
    : '<div class="sec-title">覆盖盲区与未验证项声明</div><div class="meta">当前未记录额外盲区字段；仍请核对审查状态与分阶段执行态。</div>';

  const deviceCovHtml = payload.coverage.deviceCoverage
    ? `<div class="sec-title">主动 IC 规格书覆盖率</div><div class="meta">已覆盖 ${payload.coverage.deviceCoverage.matched}/${payload.coverage.deviceCoverage.totalActiveIcs} 颗 · 未匹配 ${payload.coverage.deviceCoverage.unmatched} 颗${payload.coverage.deviceCoverage.unknownParts.length ? `（${escapeHtml(payload.coverage.deviceCoverage.unknownParts.join(', '))}）` : ''}</div>`
    : '';

  const uncoveredIcsHtml = payload.coverage.uncoveredIcs.length
    ? `<div class="sec-title">未收录主动 IC 清单 (${payload.coverage.uncoveredIcs.length})</div><div class="table-wrap"><table class="tbl"><thead><tr><th>位号</th><th>型号</th><th>封装</th><th>引脚</th><th>草案文件名</th></tr></thead><tbody>${payload.coverage.uncoveredIcs
        .map(
          (g) =>
            `<tr><td><code>${escapeHtml(g.designator)}</code></td><td><code>${escapeHtml(g.partNumber)}</code></td><td>${escapeHtml(g.footprint)}</td><td>${g.pinCount}</td><td><code>${escapeHtml(g.suggestedFileName)}</code></td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '';

  const aiReviewHtml = payload.aiReview
    ? `<div class="sec-title">AI 独立审查摘要（仅作复核参考）</div><div class="meta">已执行：${payload.aiReview.aiExecuted ? '是' : '否'} · Tokens：${payload.aiReview.totalTokensUsed} · 工具调用次数：${payload.aiReview.toolCallCount}</div>${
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
    ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>规则 ID</th><th>原始级别/结论</th><th>涉事对象/网络</th><th>豁免理由</th></tr></thead><tbody>${payload.waivers
        .map(
          (w) =>
            `<tr data-board="${escapeHtml(w.boardId)}"><td><code>${escapeHtml(w.ruleId)}</code></td><td><code>${escapeHtml(w.original)}</code></td><td><code>${escapeHtml(w.subject)}</code></td><td>${escapeHtml(w.reason)}${w.approvedBy ? ` <span class="mono">(${escapeHtml(w.approvedBy)})</span>` : ''}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<div class="empty">当前工程无人工豁免项（Waivers = 0）。</div>';

  const collectionText =
    payload.review.state === 'LEGACY_MISSING'
      ? '未知'
      : payload.review.collectionIssues.join(', ') || '无已知缺口';
  const evidenceText =
    payload.review.state === 'LEGACY_MISSING'
      ? '未知'
      : payload.review.evidenceGaps.join(', ') || '无已知缺口';
  const policyDesc = payload.meta.policyFile
    ? `${payload.meta.presetName} (${payload.meta.policyFile})`
    : payload.meta.presetName;

  const firstBoardTrunc = payload.boards[0]?.pcb.truncation;
  const ssrTruncNote =
    firstBoardTrunc && firstBoardTrunc.truncated
      ? `<span class="c-badge warn">已裁剪显示 ${firstBoardTrunc.shownTotal}/${firstBoardTrunc.rawTotal} 条图元（不影响完整告警列表）</span>`
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${OFFLINE_REPORT_CSP}" />
<title>OhmWatch 离线审查报告 - ${escapeHtml(payload.meta.projectName)}</title>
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
      <button type="button" class="btn" id="ow-copy-summary">复制复核摘要</button>
      <button type="button" class="btn" id="ow-theme-btn">深色主题</button>
    </div>
  </header>

  ${boardSwitcherHtml}

  <section class="banner ${verdictTone}">
    <div class="verdict-row">
      <div class="verdict">${escapeHtml(verdictText)}</div>
      <div class="meta mono">器件 ${payload.meta.componentCount} · 网络 ${payload.meta.netCount}${payload.meta.sourceHash ? ` · SHA-256 ${escapeHtml(payload.meta.sourceHash)}` : ''}</div>
    </div>
    <div class="meta">采集缺口：${escapeHtml(collectionText)} · 证据缺口：${escapeHtml(evidenceText)} · 豁免：${payload.review.waivedCount} 项 · 策略：<code>${escapeHtml(policyDesc)}</code> · 采集时间：<code>${escapeHtml(payload.meta.capturedAt)}</code></div>
    <div class="meta">原生 DRC：原理图 <code>${escapeHtml(payload.meta.schDrcLabel)}</code> (${payload.meta.schDrcItemCount}) · PCB <code>${escapeHtml(payload.meta.pcbDrcState)}</code> (${payload.meta.pcbDrcCount}) · 格式检查 <code>${payload.meta.offline ? 'NOT_RUN' : `${payload.meta.formatValidationProblems} 项错误`}</code></div>
    ${verdictNoteHtml}
    ${provenanceHtml}
    ${stageHashesHtml}
    <div class="disclaimer">本报告仅覆盖已执行检查，不构成打样许可或硬件安全认证；缺层或缺证据无法确认通过，须结合设计意图与实测进行工程复核。</div>
    <div class="stage-grid">${stageChipsHtml}</div>
  </section>

  ${preflightHtml}

  <div class="workspace">
    <section class="pane pane-left" aria-label="交互式电路画布">
      <div class="pane-head">
        <div class="tab-group">
          <button type="button" class="btn sm" id="ow-mode-sch">原理图逻辑拓扑</button>
          <button type="button" class="btn sm" id="ow-mode-pcb">PCB 2D 板图</button>
        </div>
        <div class="canvas-tools">
          <button type="button" class="btn sm" id="ow-zoom-out" title="缩小">−</button>
          <span class="pill" id="ow-zoom-label">100%</span>
          <button type="button" class="btn sm" id="ow-zoom-in" title="放大">+</button>
          <button type="button" class="btn sm" id="ow-zoom-reset">复位</button>
        </div>
      </div>
      <div class="layer-bar" id="ow-layer-bar">
        <label><input type="checkbox" id="ow-ly-top" checked /><span class="layer-dot" style="background:#ef4444"></span>顶层 Top</label>
        <label><input type="checkbox" id="ow-ly-bottom" checked /><span class="layer-dot" style="background:#3b82f6"></span>底层 Bottom</label>
        <label><input type="checkbox" id="ow-ly-inner" checked /><span class="layer-dot" style="background:#f59e0b"></span>内层 Inner</label>
        <label><input type="checkbox" id="ow-ly-pads" checked /><span class="layer-dot" style="background:#f87171"></span>焊盘</label>
        <label><input type="checkbox" id="ow-ly-vias" checked /><span class="layer-dot" style="background:#eab308"></span>过孔</label>
        <label><input type="checkbox" id="ow-ly-silk" checked /><span class="layer-dot" style="background:#94a3b8"></span>丝印</label>
        <label><input type="checkbox" id="ow-ly-outline" checked /><span class="layer-dot" style="background:#a855f7"></span>板框</label>
      </div>
      <div class="canvas-stage" id="ow-canvas-stage">
        <canvas id="ow-canvas"></canvas>
        <div class="canvas-badges" id="ow-canvas-badges">
          <span class="c-badge">逻辑拓扑示意图（无原生原理图坐标，非原图排版）</span>
          ${ssrTruncNote}
        </div>
        <div class="c-coords mono" id="ow-coords"></div>
        <div class="canvas-empty hidden" id="ow-canvas-empty"></div>
      </div>
      <div class="inspector" id="ow-inspector">
        <div class="insp-meta">点击画布中的器件或网络可查看引脚、连通关系并高亮关联告警；点击右侧告警可在画布居中定位。</div>
      </div>
    </section>

    <section class="pane pane-right" aria-label="审查告警与规则面板">
      <div class="pane-head">
        <div class="tab-group">
          <button type="button" class="btn sm active" data-rtab="findings">告警明细 (${payload.findings.length})</button>
          <button type="button" class="btn sm" data-rtab="rules">规则与覆盖</button>
          <button type="button" class="btn sm" data-rtab="waivers">豁免公示 (${payload.waivers.length})</button>
          <button type="button" class="btn sm" data-rtab="bringup">上电点测 (${payload.bringup.reduce((s, b) => s + b.items.length, 0)})</button>
        </div>
        <span class="meta mono" id="ow-visible-count">显示 ${payload.findings.length} / ${payload.findings.length} 项</span>
      </div>

      <div class="right-body" id="ow-panel-findings">
        <div class="filter-bar">
          <div class="filter-row">
            <button type="button" class="tab active" data-sev-btn="all">全部 (${payload.findings.length})</button>
            <button type="button" class="tab" data-sev-btn="critical">致命 (${counts.critical})</button>
            <button type="button" class="tab" data-sev-btn="high">高危 (${counts.high})</button>
            <button type="button" class="tab" data-sev-btn="medium">建议 (${counts.medium})</button>
            <button type="button" class="tab" data-sev-btn="low">提示 (${counts.low})</button>
          </div>
          <div class="filter-row">
            <select class="sel" id="ow-filter-stage" aria-label="按阶段筛选">
              <option value="all">全部阶段</option>
              <option value="SCH">SCH 原理图</option>
              <option value="PCB">PCB 物理板</option>
              <option value="GBR">GBR Gerber</option>
              <option value="SYNC">SYNC 跨阶段</option>
            </select>
            <select class="sel" id="ow-filter-conc" aria-label="按五态结论筛选">
              <option value="all">全部五态结论</option>
              <option value="FAIL">FAIL</option>
              <option value="RISK">RISK</option>
              <option value="UNKNOWN">UNKNOWN</option>
              <option value="PASS">PASS</option>
              <option value="NOT_APPLICABLE">NOT_APPLICABLE</option>
            </select>
            <select class="sel" id="ow-filter-chk" aria-label="按复核与豁免状态筛选">
              <option value="all">全部复核态</option>
              <option value="unchecked">未复核</option>
              <option value="checked">已复核</option>
              <option value="stale">豁免已失效</option>
            </select>
            <input type="search" id="q" placeholder="搜索位号 / 网络 / 规则 ID / 证据..." />
          </div>
          <div class="active-filter-banner hidden" id="ow-canvas-filter-banner"></div>
        </div>
        <main id="list">${cardsHtml}</main>
      </div>

      <div class="right-body hidden" id="ow-panel-rules">
        <div class="sec-title">五态规则评估统计</div>
        ${ruleKpiHtml}
        ${ruleRowsHtml}
        ${blindSpotsHtml}
        ${deviceCovHtml}
        ${uncoveredIcsHtml}
        ${aiReviewHtml}
      </div>

      <div class="right-body hidden" id="ow-panel-waivers">
        <div class="sec-title">已人工豁免告警公示（Waivers）</div>
        ${waiversHtml}
      </div>

      <div class="right-body hidden" id="ow-panel-bringup"></div>
    </section>
  </div>
</div>
<div class="toast" id="ow-toast" role="status" aria-live="polite"></div>
<script id="ohmwatch-report-data" type="application/json">${safeJsonForHtmlScript(payload)}</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>`;
}
