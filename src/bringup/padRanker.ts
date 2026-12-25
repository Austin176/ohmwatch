// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic probe-pad ranking engine for hardware bring-up.
// Priority: TP (test point) > Header/Connector > Large Passive (0805/0603+) > Small Passive > Coarse IC > Avoid Fine-Pitch IC.
// Zero `node:*` dependencies.

import {
  isCapacitor,
  isConnectorPlacement,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isMechanicalOrMountingPart,
  isPopulated,
  isResistor,
  isTantalumOrElectrolyticCapacitor,
  isTwoPinDiode,
} from '../analyzer/componentClassifiers.ts';
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import type {
  BringupPadCategory,
  BringupSnapshotComponent,
  BringupSnapshotLike,
  BringupSnapshotPad,
  PadRankResult,
  RankedProbePad,
} from './types.ts';

const MIL_TO_MM = 0.0254;
const SPATIAL_CELL_MIL = 25;
const TIGHT_SPACING_MIL = 20;

const TESTPOINT_DESIGNATOR_RE = /^(?:tp|test|tst|probe)[_-]?\d+/i;
const TESTPOINT_TEXT_RE = /\b(?:test[-_ ]?point|test[-_ ]?pad|tp[-_ ]?\d|probe[-_ ]?pad)\b|测试点|测试焊盘/i;
const FINE_PITCH_FP_RE = /\b(?:qfn|dfn|lqfp|tqfp|qfp|tssop|msop|ssop|bga|wlcsp|csp|lga|vqfn|ufqfn|ufbga|vfbga|sot-23-6|sc70|sot-363|dfn-?\d|son-?\d)\b/i;
const COARSE_IC_FP_RE = /\b(?:dip|soic|sop-?\d|esop|to-220|to-252|to-263|dpack|d2pak|sot-223|sot-89|sot-23(?!-6))\b/i;
const LARGE_PASSIVE_FP_RE = /(?:^|[\s_\-/(]|[rcl])(1206|1210|1812|2010|2512|0805|sma|smb|smc|sod-123|case[-_ ]?[abcde]|radial|axial|dip|tht)(?=$|[\s_\-/)]|[a-z])/i;
const MEDIUM_PASSIVE_FP_RE = /(?:^|[\s_\-/(]|[rcl])(0603|sod-323|sot-23|sot-223|melf)(?=$|[\s_\-/)]|[a-z])/i;
const SMALL_0402_FP_RE = /(?:^|[\s_\-/(]|[rcl])(0402|sod-523)(?=$|[\s_\-/)]|[a-z])/i;
const TINY_0201_FP_RE = /(?:^|[\s_\-/(]|[rcl])(0201|01005)(?=$|[\s_\-/)]|[a-z])/i;
const HEX_UUID_RE = /^[0-9a-f]{24,36}$/i;

const CATEGORY_LABELS: Record<BringupPadCategory, string> = {
  testpoint: '测试点 TP',
  header_connector: '排针/连接器',
  large_passive: '大封装阻容/无源',
  medium_passive: '中封装阻容 (0603)',
  small_passive: '小封装阻容 (0402/0201)',
  coarse_ic: '粗脚器件/IC',
  fine_pitch_ic: '密脚 IC (避让兜底)',
};

const LAYER_ORDER: Record<number, number> = { 1: 0, 12: 1, 2: 2 };

export interface PadRankOptions {
  maxCandidates?: number;
  index?: PadRankerIndex;
}

export interface PadRankerIndex {
  compByDes: Map<string, BringupSnapshotComponent>;
  pcbCompByDes: Map<string, { footprint?: string; layer: number; xMil: number; yMil: number }>;
  padsByNet: Map<string, BringupSnapshotPad[]>;
  allValidPads: BringupSnapshotPad[];
  spatialGrid: Map<string, BringupSnapshotPad[]>;
  hasPcbPads: boolean;
}

function toClassifierComponent(c: BringupSnapshotComponent): ProjectComponent {
  return {
    uniqueId: c.uniqueId ?? c.designator,
    designator: c.designator,
    partNumber: c.partNumber ?? '',
    displayName: c.displayName ?? c.partNumber ?? c.designator,
    footprint: c.footprint,
    libraryFootprint: c.libraryFootprint,
    partClass: c.partClass,
    value: c.value,
    libraryValue: c.libraryValue,
    description: c.description,
    addIntoBom: c.addIntoBom,
    pins: (c.pins ?? []).map((p) => ({
      number: p.number,
      name: p.name,
      net: p.net,
      noConnect: p.noConnect,
    })),
  };
}

export function isTestPointComponent(c?: BringupSnapshotComponent): boolean {
  if (!c) return false;
  if (TESTPOINT_DESIGNATOR_RE.test(c.designator.trim())) return true;
  const text = `${c.partNumber ?? ''} ${c.displayName ?? ''} ${c.footprint ?? ''} ${c.libraryFootprint ?? ''} ${c.partClass ?? ''} ${c.description ?? ''}`;
  return TESTPOINT_TEXT_RE.test(text);
}

function readableFootprint(c?: BringupSnapshotComponent, pcbFp?: string): string {
  const candidates = [c?.libraryFootprint, c?.footprint, pcbFp];
  for (const raw of candidates) {
    const t = raw?.trim();
    if (t && !HEX_UUID_RE.test(t)) return t;
  }
  return '';
}

function formatLayerLabel(layer: number | null): string {
  if (layer === 1) return '顶层 Top';
  if (layer === 2) return '背面 Bottom';
  if (layer === 12) return '通孔 Multi-Layer';
  if (layer !== null && layer > 2) return `内层 L${layer}`;
  return 'UNKNOWN';
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function cellKey(cx: number, cy: number): string {
  return `${cx}:${cy}`;
}

export function createPadRankerIndex(snapshot: BringupSnapshotLike): PadRankerIndex {
  const compByDes = new Map<string, BringupSnapshotComponent>();
  for (const c of snapshot.components ?? []) {
    if (!c.designator) continue;
    compByDes.set(c.designator.trim().toUpperCase(), c);
  }

  const pcbCompByDes = new Map<string, { footprint?: string; layer: number; xMil: number; yMil: number }>();
  for (const pc of snapshot.pcbComponents ?? []) {
    if (!pc.designator) continue;
    pcbCompByDes.set(pc.designator.trim().toUpperCase(), pc);
  }

  const padsByNet = new Map<string, BringupSnapshotPad[]>();
  const allValidPads: BringupSnapshotPad[] = [];
  const spatialGrid = new Map<string, BringupSnapshotPad[]>();

  for (const pad of snapshot.pcbPads ?? []) {
    if (pad.isMountingHole) continue;
    if (!Number.isFinite(pad.xMil) || !Number.isFinite(pad.yMil)) continue;
    allValidPads.push(pad);
    const cx = Math.floor(pad.xMil / SPATIAL_CELL_MIL);
    const cy = Math.floor(pad.yMil / SPATIAL_CELL_MIL);
    const key = cellKey(cx, cy);
    let bucket = spatialGrid.get(key);
    if (!bucket) {
      bucket = [];
      spatialGrid.set(key, bucket);
    }
    bucket.push(pad);

    const net = (pad.net ?? '').trim();
    if (!net) continue;
    let netPads = padsByNet.get(net);
    if (!netPads) {
      netPads = [];
      padsByNet.set(net, netPads);
    }
    netPads.push(pad);
  }

  return {
    compByDes,
    pcbCompByDes,
    padsByNet,
    allValidPads,
    spatialGrid,
    hasPcbPads: allValidPads.length > 0,
  };
}

function findNearestOtherNetDistanceMil(
  pad: BringupSnapshotPad,
  spatialGrid: Map<string, BringupSnapshotPad[]>,
): number | null {
  const cx = Math.floor(pad.xMil / SPATIAL_CELL_MIL);
  const cy = Math.floor(pad.yMil / SPATIAL_CELL_MIL);
  let best = Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = spatialGrid.get(cellKey(cx + dx, cy + dy));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const other = bucket[i];
        if (other === pad) continue;
        if ((other.net ?? '').trim() === (pad.net ?? '').trim()) continue;
        // Same physical surface: TH (12) interacts with both Top (1) and Bottom (2).
        const sameSurface =
          pad.layer === other.layer ||
          pad.layer === 12 ||
          other.layer === 12;
        if (!sameSurface) continue;
        const dist = Math.hypot(other.xMil - pad.xMil, other.yMil - pad.yMil);
        if (dist < best) best = dist;
      }
    }
  }
  return Number.isFinite(best) ? round1(best) : null;
}

function classifyComponentForProbing(
  designator: string,
  comp: BringupSnapshotComponent | undefined,
  footprint: string,
  pad?: BringupSnapshotPad,
): { category: BringupPadCategory; baseScore: number; finePitch: boolean } {
  if (isTestPointComponent(comp) || TESTPOINT_DESIGNATOR_RE.test(designator.trim())) {
    return { category: 'testpoint', baseScore: 100, finePitch: false };
  }

  const clsComp = comp ? toClassifierComponent(comp) : undefined;
  const isThroughHolePad = Boolean(pad && (pad.layer === 12 || (pad.drillMil ?? 0) > 0));
  if (
    isConnectorPlacement(designator, footprint, clsComp) ||
    (isThroughHolePad && !(clsComp && isIcOrActive(clsComp)))
  ) {
    return { category: 'header_connector', baseScore: 80, finePitch: false };
  }

  const fpText = `${footprint} ${comp?.partNumber ?? ''} ${comp?.displayName ?? ''} ${comp?.value ?? ''}`;
  const isPassive = clsComp
    ? isResistor(clsComp) ||
      isCapacitor(clsComp) ||
      isInductorOrBead(clsComp) ||
      isFuse(clsComp) ||
      isTwoPinDiode(clsComp)
    : /^(?:r|c|l|fb|f|d)\d/i.test(designator);

  if (isPassive) {
    if (
      (clsComp && (isTantalumOrElectrolyticCapacitor(clsComp) || isFuse(clsComp) || isInductorOrBead(clsComp))) ||
      LARGE_PASSIVE_FP_RE.test(fpText)
    ) {
      return { category: 'large_passive', baseScore: 65, finePitch: false };
    }
    if (MEDIUM_PASSIVE_FP_RE.test(fpText)) {
      return { category: 'medium_passive', baseScore: 50, finePitch: false };
    }
    if (TINY_0201_FP_RE.test(fpText)) {
      return { category: 'small_passive', baseScore: 10, finePitch: false };
    }
    if (SMALL_0402_FP_RE.test(fpText)) {
      return { category: 'small_passive', baseScore: 30, finePitch: false };
    }
    // If footprint is a hex UUID or omitted, infer size from measured pad dimensions when available.
    if (pad && !pad.estimatedSize && pad.padWidthMil && pad.padHeightMil) {
      const minDim = Math.min(pad.padWidthMil, pad.padHeightMil);
      if (minDim >= 35) return { category: 'large_passive', baseScore: 65, finePitch: false };
      if (minDim >= 24) return { category: 'medium_passive', baseScore: 50, finePitch: false };
      return { category: 'small_passive', baseScore: 30, finePitch: false };
    }
    return { category: 'medium_passive', baseScore: 48, finePitch: false };
  }

  const pinCount = comp?.pins?.length ?? 0;
  if (FINE_PITCH_FP_RE.test(fpText) || pinCount >= 24) {
    return { category: 'fine_pitch_ic', baseScore: -80, finePitch: true };
  }
  if (COARSE_IC_FP_RE.test(fpText) || (clsComp && isIcOrActive(clsComp))) {
    if (pinCount >= 16) return { category: 'fine_pitch_ic', baseScore: -50, finePitch: true };
    return { category: 'coarse_ic', baseScore: 15, finePitch: false };
  }
  return { category: 'coarse_ic', baseScore: 15, finePitch: false };
}

function buildProbeReason(
  designator: string,
  pinNumber: string,
  category: BringupPadCategory,
  footprint: string,
  layerLabel: string,
  padWidthMil: number | null,
  padHeightMil: number | null,
  nearestOtherNetMil: number | null,
  hasCoords: boolean,
): string {
  const ref = `${designator}.${pinNumber || '?'}`;
  const fpSuffix = footprint ? ` (${footprint})` : '';
  const dimSuffix =
    padWidthMil !== null && padHeightMil !== null
      ? `，焊盘 ${round2(padWidthMil * MIL_TO_MM)}×${round2(padHeightMil * MIL_TO_MM)}mm`
      : '';
  const layerSuffix = hasCoords ? `，${layerLabel}` : '，无 PCB 坐标（仅原理图位号）';

  if (category === 'testpoint') {
    return `优先测试点 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}`;
  }
  if (category === 'header_connector') {
    return `排针/连接器 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}，便于表笔/鳄鱼夹接触`;
  }
  if (category === 'large_passive') {
    return `大封装无源器件 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}，焊盘宽大易测`;
  }
  if (category === 'medium_passive') {
    return `中封装无源器件 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}，优于直接触碰 IC 引脚`;
  }
  if (category === 'small_passive') {
    return `小封装无源器件 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}，请用尖头表笔轻触`;
  }
  if (category === 'fine_pitch_ic') {
    const spacingNote =
      nearestOtherNetMil !== null && nearestOtherNetMil < TIGHT_SPACING_MIL
        ? `（邻近异网间距仅 ${round2(nearestOtherNetMil * MIL_TO_MM)}mm）`
        : '';
    return `密脚 IC 兜底测点 ${ref}${fpSuffix}${layerSuffix}${spacingNote}——避让优先，严防表笔打滑短接邻脚`;
  }
  return `粗脚器件测点 ${ref}${fpSuffix}${layerSuffix}${dimSuffix}`;
}

export function rankProbePadsForNet(
  netName: string,
  snapshot: BringupSnapshotLike,
  options?: PadRankOptions,
): PadRankResult {
  const cleanNet = netName.trim();
  const maxCandidates = options?.maxCandidates ?? 3;
  const index = options?.index ?? createPadRankerIndex(snapshot);

  const candidates: RankedProbePad[] = [];
  const rawNetPads = index.padsByNet.get(cleanNet) ?? [];

  if (rawNetPads.length > 0) {
    const seenPadKeys = new Set<string>();
    for (const pad of rawNetPads) {
      const des = (pad.designator ?? '').trim();
      if (!des) continue;
      const comp = index.compByDes.get(des.toUpperCase());
      if (comp) {
        const cls = toClassifierComponent(comp);
        if (isMechanicalOrMountingPart(cls) || !isPopulated(cls)) continue;
      }

      const pinNum = (pad.pinNumber ?? '').trim();
      const dedupeKey = `${des.toUpperCase()}|${pinNum}|${round1(pad.xMil)}|${round1(pad.yMil)}`;
      if (seenPadKeys.has(dedupeKey)) continue;
      seenPadKeys.add(dedupeKey);

      const pcbComp = index.pcbCompByDes.get(des.toUpperCase());
      const fp = readableFootprint(comp, pcbComp?.footprint);
      const pinName = comp?.pins?.find((p) => p.number === pinNum)?.name;
      const { category, baseScore, finePitch } = classifyComponentForProbing(des, comp, fp, pad);

      let score = baseScore;
      const padW = !pad.estimatedSize && typeof pad.padWidthMil === 'number' && pad.padWidthMil > 0 ? round1(pad.padWidthMil) : null;
      const padH = !pad.estimatedSize && typeof pad.padHeightMil === 'number' && pad.padHeightMil > 0 ? round1(pad.padHeightMil) : null;
      const drill = typeof pad.drillMil === 'number' && pad.drillMil > 0 ? round1(pad.drillMil) : null;

      if (padW !== null && padH !== null) {
        const minDim = Math.min(padW, padH);
        if (minDim >= 35) score += 15;
        else if (minDim >= 20) score += 8;
        else if (minDim < 14) score -= 20;
      }

      const layer = Number.isFinite(pad.layer) ? pad.layer : 0;
      if (layer === 1 || layer === 12) score += 10;

      const nearestOther = findNearestOtherNetDistanceMil(pad, index.spatialGrid);
      let probeWarning: RankedProbePad['probeWarning'];
      if (finePitch) {
        probeWarning = 'FINE_PITCH_AVOID';
      }
      if (nearestOther !== null && nearestOther < TIGHT_SPACING_MIL) {
        score -= 30;
        if (!probeWarning) probeWarning = 'TIGHT_SPACING';
      }
      if (!probeWarning && layer === 2) {
        probeWarning = 'BOTTOM_SIDE';
      }

      const layerLabel = formatLayerLabel(layer || null);
      candidates.push({
        designator: des,
        pinNumber: pinNum,
        ...(pinName ? { pinName } : {}),
        net: cleanNet,
        ...(fp ? { footprint: fp } : {}),
        category,
        categoryLabel: CATEGORY_LABELS[category],
        score,
        coordinateStatus: 'EXACT',
        layer: layer || null,
        layerLabel,
        xMil: round1(pad.xMil),
        yMil: round1(pad.yMil),
        xMm: round2(pad.xMil * MIL_TO_MM),
        yMm: round2(pad.yMil * MIL_TO_MM),
        padWidthMil: padW,
        padHeightMil: padH,
        drillMil: drill,
        nearestOtherNetMil: nearestOther,
        ...(probeWarning ? { probeWarning } : {}),
        reason: buildProbeReason(des, pinNum, category, fp, layerLabel, padW, padH, nearestOther, true),
      });
    }
  } else {
    // Honest fallback: no PCB pad coordinates for this net. Rank schematic component pins without fabricating coordinates.
    const seenSchKeys = new Set<string>();
    const addSchematicCandidate = (des: string, pinNumber: string, pinName?: string) => {
      const cleanDes = des.trim();
      if (!cleanDes) return;
      const comp = index.compByDes.get(cleanDes.toUpperCase());
      if (comp) {
        const cls = toClassifierComponent(comp);
        if (isMechanicalOrMountingPart(cls) || !isPopulated(cls)) return;
      }
      const key = `${cleanDes.toUpperCase()}|${pinNumber.trim()}`;
      if (seenSchKeys.has(key)) return;
      seenSchKeys.add(key);

      const pcbComp = index.pcbCompByDes.get(cleanDes.toUpperCase());
      const fp = readableFootprint(comp, pcbComp?.footprint);
      const { category, baseScore, finePitch } = classifyComponentForProbing(cleanDes, comp, fp);
      const probeWarning: RankedProbePad['probeWarning'] = finePitch ? 'FINE_PITCH_AVOID' : undefined;

      candidates.push({
        designator: cleanDes,
        pinNumber: pinNumber.trim(),
        ...(pinName ? { pinName } : {}),
        net: cleanNet,
        ...(fp ? { footprint: fp } : {}),
        category,
        categoryLabel: CATEGORY_LABELS[category],
        score: baseScore,
        coordinateStatus: 'UNKNOWN',
        layer: null,
        layerLabel: 'UNKNOWN',
        xMil: null,
        yMil: null,
        xMm: null,
        yMm: null,
        padWidthMil: null,
        padHeightMil: null,
        drillMil: null,
        nearestOtherNetMil: null,
        ...(probeWarning ? { probeWarning } : {}),
        reason: buildProbeReason(cleanDes, pinNumber, category, fp, 'UNKNOWN', null, null, null, false),
      });
    };

    const netObj = (snapshot.nets ?? []).find((n) => n.name.trim() === cleanNet);
    if (netObj?.pins?.length) {
      for (const p of netObj.pins) {
        addSchematicCandidate(p.designator, p.pinNumber, p.pinName);
      }
    }
    if (candidates.length === 0) {
      for (const comp of snapshot.components ?? []) {
        for (const p of comp.pins ?? []) {
          if ((p.net ?? '').trim() === cleanNet) {
            addSchematicCandidate(comp.designator, p.number, p.name);
          }
        }
      }
    }
  }

  // Deterministic tie-breaker: score desc -> layer preference (Top, TH, Bottom, Unknown) -> designator -> pinNumber
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const la = a.layer !== null && a.layer in LAYER_ORDER ? LAYER_ORDER[a.layer] : 9;
    const lb = b.layer !== null && b.layer in LAYER_ORDER ? LAYER_ORDER[b.layer] : 9;
    if (la !== lb) return la - lb;
    const dCmp = a.designator.localeCompare(b.designator, 'en', { numeric: true });
    if (dCmp !== 0) return dCmp;
    return a.pinNumber.localeCompare(b.pinNumber, 'en', { numeric: true });
  });

  const top = candidates.slice(0, maxCandidates);
  const coordinateStatus = top.length > 0 && top[0].coordinateStatus === 'EXACT' ? 'EXACT' : 'UNKNOWN';

  return {
    net: cleanNet,
    coordinateStatus,
    candidates: top,
    bestPad: top[0] ?? null,
    ...(coordinateStatus === 'UNKNOWN'
      ? {
          note:
            top.length > 0
              ? 'UNKNOWN（当前快照缺少该网络的 PCB 焊盘坐标，仅提供原理图推荐位号与引脚）'
              : 'UNKNOWN（未找到该网络的可探测焊盘或元件引脚）',
        }
      : {}),
  };
}
