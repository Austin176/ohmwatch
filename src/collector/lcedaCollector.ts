// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invokeCode, LCEDA_BARRIER_GUARD_SOURCE } from '../cli/lceda.ts';

export interface ComponentPin { number: string; name: string; net: string }
export interface ProjectComponent {
  uniqueId: string; designator: string; partNumber: string; displayName: string;
  manufacturer?: string; lcscId?: string; footprint?: string; partClass?: string; datasheetUrl?: string;
  supplyVoltage?: string; value?: string; ratedVoltage?: string; description?: string; addIntoBom?: boolean;
  pins: ComponentPin[];
}
export interface ProjectNet {
  name: string;
  pins: Array<{ uniqueId: string; designator: string; pinNumber: string; pinName: string }>;
}
export interface SchDrcItem { type: 'fatalError' | 'error' | 'warn' | string; rule: string; net?: string; primitiveCount: number }
export interface PcbDrcItem {
  ruleName: string; errorType: string; explanation: string;
  obj1?: string; obj1Type?: string; obj2?: string; obj2Type?: string; position?: { x: number; y: number };
}
export interface PcbNetTraceSummary {
  net: string; segmentCount: number; totalLengthMil: number; minWidthMil: number;
  narrowLengthMil: number; sub8MilLengthMil?: number; sub5MilLengthMil: number; sub3p5MilLengthMil: number;
}
export interface PcbViaIssueSummary { net: string; holeDiameterMil: number; diameterMil: number; x?: number; y?: number }
export interface PcbRoutingSummary {
  hasRouting: boolean; copperLayerCount?: number; totalTraceSegments: number; totalVias: number;
  unroutedRatlineCount?: number; netTraces: PcbNetTraceSummary[];
  upchargeVias: PcbViaIssueSummary[]; extremeVias: PcbViaIssueSummary[]; annularRingVias?: PcbViaIssueSummary[];
}
export interface SchDanglingWirePoint { pageIndex: number; net?: string; x: number; y: number }
export interface SchDetachedNetItem { pageIndex: number; net: string; designator?: string }
export interface SchRoutingSummary {
  totalWireSegments: number; danglingWireEndpoints: SchDanglingWirePoint[]; detachedNetLabels: SchDetachedNetItem[];
}
export interface PcbStackupLayer {
  id: number; name: string; type: 'copper' | 'dielectric' | 'soldermask' | 'silkscreen' | 'mechanical' | 'other';
  thicknessUm?: number; copperOz?: number;
}
export interface PcbStackupInfo {
  layerCount: number;
  enabledCopperLayerCount?: number;
  enabledCopperLayers?: Array<{ id: number; name: string }>;
  physicalCopperLayerCount?: number;
  boardThicknessMm?: number;
  copperWeightOz?: number;
  layers?: PcbStackupLayer[];
}
export interface PcbCopperAreaSummary {
  id?: string; net: string; layer: number; areaMm2?: number; pourType?: string;
  // Even-odd contours within one filled region. Different regions are additive.
  contoursMil?: Array<Array<{ xMil: number; yMil: number }>>;
  outlineOnly?: boolean;
  bboxMil?: { minX: number; minY: number; maxX: number; maxY: number };
}
export interface PcbTraceSegment {
  estimatedSize?: boolean;
  id?: string; net: string; layer: number; x1Mil: number; y1Mil: number; x2Mil: number; y2Mil: number; widthMil: number;
}
export interface PcbViaRecord { estimatedSize?: boolean; id?: string; net: string; xMil: number; yMil: number; holeDiameterMil: number; diameterMil: number; layers?: number[] }
export interface PcbComponentPlacement {
  designator: string; footprint?: string; layer: number; xMil: number; yMil: number; rotationDeg?: number; mirrored?: boolean;
}
export interface PcbPadSummary {
  estimatedSize?: boolean;
  id?: string; designator: string; pinNumber: string; net: string; layer: number;
  xMil: number; yMil: number; drillMil?: number; padWidthMil?: number; padHeightMil?: number;
  shape?: 'rect' | 'ellipse' | 'oval' | 'polygon';
  rotationDeg?: number;
  slotLengthMil?: number; slotAngleDeg?: number;
  isMountingHole?: boolean;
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
export interface GerberFileEntry { path: string; layerRole: string; sha256: string; format: 'rs274x' | 'excellon' | 'unknown' }
export interface GerberDataSummary {
  sourceDir?: string; files: GerberFileEntry[]; parsed: boolean; unsupportedReason?: string; packageData?: unknown; fabProfileId?: string;
}
export interface SnapshotSourceProvenance {
  format: 'eprj3' | 'epro' | 'epro2' | 'live' | 'gerber'; sourcePath?: string; sourceHash?: string; trusted: boolean;
}
export interface ProjectSnapshot {
  projectName: string; projectUuid?: string; boardName?: string; capturedAt: string;
  netlistSource: 'jlceda_netlist_v2' | 'epro2_schema' | 'canvas_fallback';
  schDocumentState?: 'available' | 'not_available' | 'unknown';
  components: ProjectComponent[]; nets: ProjectNet[];
  /** False when no native schematic DRC result was obtained. Ignore legacy booleans in that case. */
  nativeDrcExecuted?: boolean;
  schDrcPassed: boolean; schDrcStrictPassed: boolean; schDrcDegraded?: boolean; schDrcItems: SchDrcItem[];
  pcbDrcState: string; pcbDrcApiFailures?: string[]; pcbDrcItems: PcbDrcItem[];
  pcbRouting?: PcbRoutingSummary; pcbStackup?: PcbStackupInfo; pcbCopperAreas?: PcbCopperAreaSummary[];
  pcbRoundCutouts?: Array<{ xMil: number; yMil: number; diameterMil: number }>;
  pcbPads?: PcbPadSummary[]; pcbTraceSegments?: PcbTraceSegment[]; pcbVias?: PcbViaRecord[];
  pcbComponents?: PcbComponentPlacement[]; pcbBoardOutlineMil?: { minX: number; minY: number; maxX: number; maxY: number };
  pcbOutlinePaths?: PcbVectorPath[]; pcbSilkscreenPaths?: PcbSilkscreenPath[];
  offlineCoverageWarnings?: string[];
  uncertainDesignators?: string[];
  uncertainPinKeys?: string[];
  schRouting?: SchRoutingSummary; gerberData?: GerberDataSummary; sourceProvenance?: SnapshotSourceProvenance;
  coverage?: { boardsTotal: number; boardsScanned: number; pagesTotal: number; pagesScanned: number };
  unannotatedFromSource?: string[];
}

export const LCEDA_COLLECTOR_GUARD_SOURCE = `${LCEDA_BARRIER_GUARD_SOURCE}
const normalizeRatlineResult = (result) => {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray(result.items)) {
    const total = result.total;
    if (result.hasMore === true || (typeof total === 'number' && Number.isFinite(total) && total > result.items.length)) {
      throw new Error('ratline result is paginated; refusing to treat a partial page as complete');
    }
    return result.items;
  }
  throw new Error('ratline result is neither an array nor a complete { items, hasMore, total } page');
};
`;

const COLLECT_SCRIPT = `
const openDocReady = async (uuid, noTabErr, kind, tag) => {
  const tabId = await eda.dmt_EditorControl.openDocument(uuid);
  if (!tabId) throw new Error(noTabErr + uuid);
  if (typeof eda.dmt_EditorControl.waitForDocumentReady !== 'function') {
    throw new Error('editor.waitForDocumentReady is unavailable for ' + kind + ' ' + uuid);
  }
  assertBarrierOk(await eda.dmt_EditorControl.waitForDocumentReady(tabId), 'editor.waitForDocumentReady(' + tag + ' ' + uuid + ')');
};
const proj = await eda.dmt_Project.getCurrentProjectInfo();
const boards = assertArrayResult(await eda.dmt_Board.getAllBoardsInfo(), 'board.getAllBoardsInfo');

const rawDesignatorByUid = new Map(), schPageUuids = [], schFirstPageBySchUuid = new Map();
for (const b of boards) {
  const schUuid = b?.schematic?.uuid;
  if (!schUuid) continue;
  const schInfo = await eda.dmt_Schematic.getSchematicInfo(schUuid);
  if (!schInfo || !Array.isArray(schInfo.page)) throw new Error('schematic.getSchematicInfo returned an invalid page list for ' + schUuid);
  for (const pg of schInfo.page) {
    if (pg?.uuid && !schPageUuids.includes(pg.uuid)) {
      schPageUuids.push(pg.uuid);
      if (!schFirstPageBySchUuid.has(schUuid)) schFirstPageBySchUuid.set(schUuid, pg.uuid);
    }
  }
}

const coverage = { boardsTotal: boards.length, boardsScanned: 0, pagesTotal: schPageUuids.length, pagesScanned: 0 };
let compsRaw = [];
const schRouting = { totalWireSegments: 0, danglingWireEndpoints: [], detachedNetLabels: [] };
const snapCoord = (v) => Math.round(Number(v) || 0);
const ptKey = (x, y) => snapCoord(x) + ',' + snapCoord(y);

const analyzePageWires = async (pageComps, wires, pageIndex) => {
  try {
    const anchorSet = new Set(), wireEndpointCounts = new Map(), wireSegments = [], wirePointSet = new Set();
    for (const c of pageComps) {
      const cx = c.getState_X?.(), cy = c.getState_Y?.();
      if (typeof cx === 'number' && typeof cy === 'number') anchorSet.add(ptKey(cx, cy));
    }
    for (const w of wires) {
      const line = w.getState_Line?.(), net = String(w.getState_Net?.() || '').trim(), pts = [];
      if (Array.isArray(line)) {
        const chunks = line.length > 0 && Array.isArray(line[0]) ? line : [line];
        for (const seg of chunks) for (let i = 0; i + 1 < seg.length; i += 2) pts.push([Number(seg[i]), Number(seg[i + 1])]);
      }
      if (pts.length >= 2) {
        schRouting.totalWireSegments += pts.length - 1;
        for (let i = 0; i + 1 < pts.length; i++) wireSegments.push({ x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1], net });
        for (const [px, py] of pts) wirePointSet.add(ptKey(px, py));
        for (const [ex, ey] of [pts[0], pts[pts.length - 1]]) { const k = ptKey(ex, ey); wireEndpointCounts.set(k, (wireEndpointCounts.get(k) || 0) + 1); }
      }
    }
    const isOnAnotherWireSegment = (px, py, selfNet) => {
      let touches = 0;
      for (const seg of wireSegments) {
        if (selfNet && seg.net && seg.net !== selfNet) continue;
        const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1, len2 = dx * dx + dy * dy;
        if (len2 === 0) continue;
        const t = Math.max(0, Math.min(1, ((px - seg.x1) * dx + (py - seg.y1) * dy) / len2));
        if (Math.hypot(px - (seg.x1 + t * dx), py - (seg.y1 + t * dy)) <= 2.5 && ++touches >= 2) return true;
      }
      return false;
    };
    const isNearSet = (set, x, y) => {
      for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) if (set.has((x + dx) + ',' + (y + dy))) return true;
      return false;
    };
    for (const seg of wireSegments) {
      const end1 = (wireEndpointCounts.get(ptKey(seg.x1, seg.y1)) || 0) > 1 || isNearSet(anchorSet, snapCoord(seg.x1), snapCoord(seg.y1)) || isOnAnotherWireSegment(seg.x1, seg.y1, seg.net);
      const end2 = (wireEndpointCounts.get(ptKey(seg.x2, seg.y2)) || 0) > 1 || isNearSet(anchorSet, snapCoord(seg.x2), snapCoord(seg.y2)) || isOnAnotherWireSegment(seg.x2, seg.y2, seg.net);
      if (!end1 && !end2 && schRouting.danglingWireEndpoints.length < 30) {
        schRouting.danglingWireEndpoints.push({ pageIndex, net: seg.net || undefined, x: snapCoord(seg.x1), y: snapCoord(seg.y1) });
      }
    }
    for (const c of pageComps) {
      const cType = String(c.getState_ComponentType?.() || '').toLowerCase();
      if (!cType.includes('netport') && !cType.includes('netflag')) continue;
      const net = String(c.getState_Net?.() || c.getState_Name?.() || '').trim(), cx = c.getState_X?.(), cy = c.getState_Y?.();
      if (net && typeof cx === 'number' && typeof cy === 'number' && wires.length > 0 && !isNearSet(wirePointSet, snapCoord(cx), snapCoord(cy)) && !isOnAnotherWireSegment(snapCoord(cx), snapCoord(cy), undefined)) {
        if (schRouting.detachedNetLabels.length < 20) schRouting.detachedNetLabels.push({ pageIndex, net, designator: String(c.getState_Designator?.() || '').trim() || undefined });
      }
    }
  } catch {}
};

const recordRawDes = (list) => {
  for (const c of list) {
    const uid = String(c.getState_UniqueId?.() || '').trim(), des = String(c.getState_Designator?.() || '').trim();
    if (uid && des) rawDesignatorByUid.set(uid, des);
  }
};
if (schPageUuids.length > 0) {
  for (let pIdx = 0; pIdx < schPageUuids.length; pIdx++) {
    const pageUuid = schPageUuids[pIdx];
    await openDocReady(pageUuid, 'editor.openDocument returned no tab id for schematic page ', 'schematic page', 'SCH');
    const [pageCompsRaw, pageWiresRaw] = await Promise.all([eda.sch_PrimitiveComponent.getAll(), eda.sch_PrimitiveWire.getAll()]);
    const pageComps = assertArrayResult(pageCompsRaw, 'schematic.getAll components (' + pageUuid + ')');
    const pageWires = assertArrayResult(pageWiresRaw, 'schematic.getAll wires (' + pageUuid + ')');
    compsRaw.push(...pageComps); coverage.pagesScanned++;
    await analyzePageWires(pageComps, pageWires, pIdx + 1);
    recordRawDes(pageComps);
  }
} else {
  compsRaw = assertArrayResult(await eda.sch_PrimitiveComponent.getAll(), 'schematic.getAll components (fallback page)');
  if (compsRaw.length > 0) { coverage.pagesTotal = 1; coverage.pagesScanned = 1; }
  recordRawDes(compsRaw);
}

const components = [], netMap = new Map();
let netlistSource = 'jlceda_netlist_v2';
const mergedNetlistComponents = {}, schEntries = Array.from(schFirstPageBySchUuid.entries());
if (schEntries.length > 1) {
  let netlistBoardFailures = 0;
  for (const [, firstPageUuid] of schEntries) {
    try {
      await openDocReady(firstPageUuid, 'editor.openDocument returned no tab id for netlist page ', 'netlist page', 'netlist');
      const netlistStr = await eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO);
      if (!netlistStr || !netlistStr.trim().startsWith('{')) throw new Error('schematic netlist is empty or malformed for page ' + firstPageUuid);
      const parsed = JSON.parse(netlistStr);
      if (!parsed?.components || typeof parsed.components !== 'object' || Array.isArray(parsed.components)) throw new Error('schematic netlist has no valid components object for page ' + firstPageUuid);
      Object.assign(mergedNetlistComponents, parsed.components);
    } catch { netlistBoardFailures++; }
  }
  // Never use a partial multi-board netlist as if it were a complete source of truth.
  if (netlistBoardFailures > 0) for (const uid of Object.keys(mergedNetlistComponents)) delete mergedNetlistComponents[uid];
} else {
  try {
    const netlistStr = await eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO);
    if (netlistStr && netlistStr.trim().startsWith('{')) {
      const parsed = JSON.parse(netlistStr);
      if (parsed?.components && typeof parsed.components === 'object') Object.assign(mergedNetlistComponents, parsed.components);
    }
  } catch {}
}

const pickVal = (o) => String(o['Value'] || o['Resistance'] || o['Capacitance'] || o['Inductance'] || '').trim() || undefined;
const pickRv = (v0, o) => String(v0 || o['Voltage Rated'] || o['Voltage - Rated'] || o['Rated Voltage'] || '').trim() || undefined;
if (Object.keys(mergedNetlistComponents).length > 0) {
  for (const [uid, entry] of Object.entries(mergedNetlistComponents)) {
    const props = entry?.props || {}, pinInfoMap = entry?.pinInfoMap || {};
    const rawDes = rawDesignatorByUid.get(uid), netDes = String(props['Designator'] || '').trim();
    const designator = rawDes?.includes('?') ? rawDes : (netDes || rawDes || '?');
    const rawName = String(props['Name'] || '').trim(), lcscName = String(props['LCSC Part Name'] || '').trim();
    const partNumber = String(props['Manufacturer Part'] || '').trim() || String(props['DeviceName'] || '').trim() || (rawName.startsWith('={') ? '' : rawName) || 'UNKNOWN';
    const pins = Object.values(pinInfoMap).map((p) => {
      const number = String(p?.number || '').trim(), name = String(p?.name || '').trim(), net = String(p?.net || '').trim();
      if (net) { if (!netMap.has(net)) netMap.set(net, []); netMap.get(net).push({ uniqueId: uid, designator, pinNumber: number, pinName: name }); }
      return { number, name, net };
    });
    components.push({
      uniqueId: uid, designator, partNumber, displayName: lcscName ? partNumber + ' (' + lcscName + ')' : partNumber,
      manufacturer: String(props['Manufacturer'] || '').trim() || undefined,
      lcscId: String(props['Supplier Part'] || '').trim() || undefined,
      footprint: String(props['Supplier Footprint'] || props['FootprintName'] || '').trim() || undefined,
      partClass: String(props['JLCPCB Part Class'] || '').trim() || undefined,
      datasheetUrl: String(props['Datasheet'] || '').trim() || undefined,
      supplyVoltage: String(props['Voltage - Supply'] || '').trim() || undefined,
      value: pickVal(props), ratedVoltage: pickRv(props['Voltage Rating'], props),
      description: String(props['Description'] || '').trim() || undefined,
      addIntoBom: props['Add into BOM'] ? props['Add into BOM'] === 'yes' : undefined, pins,
    });
  }
} else {
  netlistSource = 'canvas_fallback';
  let idx = 0;
  for (const c of compsRaw) {
    const compRefName = String((c.getState_Component?.() || {}).name || ''), designator = String(c.getState_Designator?.() || '').trim(), other = c.getState_OtherProperty?.() || {};
    if (!designator && (/drawing-symbol|frame|title/i.test(compRefName) || other['Page Size'])) continue;
    const partNumber = String(c.getState_ManufacturerId?.() || '').trim() || compRefName || 'UNKNOWN';
    const lcscName = String(other['LCSC Part Name'] || '').trim();
    const pinsRaw = typeof c.getAllPins === 'function' ? ((await c.getAllPins().catch(() => [])) || []) : [];
    components.push({
      uniqueId: String(c.getState_UniqueId?.() || ('canvas_' + (++idx))), designator: designator || '?',
      partNumber, displayName: lcscName ? partNumber + ' (' + lcscName + ')' : partNumber,
      lcscId: String(c.getState_SupplierId?.() || '').trim() || undefined, value: pickVal(other), ratedVoltage: pickRv(other['Voltage Rating'], other),
      pins: pinsRaw.map((p) => ({ number: String(p.getState_PinNumber?.() || '').trim(), name: String(p.getState_PinName?.() || '').trim(), net: '' })),
    });
  }
}
const nets = Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins }));

let schDrcItems = [], schDrcStrictPassed = true, schDrcPassed = true, schDrcDegraded = false;
try {
  const verbose = await eda.sch_Drc.check(true, false, true);
  if (!Array.isArray(verbose)) throw new Error('No detailed schematic DRC result');
  schDrcItems = verbose.map((v) => ({ type: String(v?.type || 'warn'), rule: String(v?.rule || 'SCH_DRC'), net: v?.net ? String(v.net) : undefined, primitiveCount: Array.isArray(v?.primitives) ? v.primitives.length : 0 }));
  schDrcStrictPassed = schDrcItems.length === 0;
  schDrcPassed = !schDrcItems.some((i) => i.type === 'fatalError' || i.type === 'error');
} catch {
  schDrcDegraded = true;
  const fallback = await eda.sch_Drc.check(false, false, false).catch(() => undefined);
  if (typeof fallback === 'boolean') schDrcPassed = schDrcStrictPassed = fallback;
  else schDrcPassed = schDrcStrictPassed = undefined;
}

let pcbDrcState = 'notChecked', pcbTotalTraceSegments = 0, pcbTotalVias = 0, pcbUnroutedRatlineCount = 0;
const pcbDrcItems = [], pcbDrcApiFailures = [], pcbNetTraceMap = new Map();
const pcbUpchargeVias = [], pcbExtremeVias = [], pcbAnnularRingVias = [];
const pcbTraceSegments = [], pcbViaRecords = [], pcbPadRecords = [], pcbCopperAreaRecords = [], pcbComponentRecords = [], usedCopperLayers = new Set();
const enabledCopperLayerMap = new Map();
let physicalCopperLayerCount = 0, physicalBoardThicknessMm = 0;
const isCopperLayer = (l) => { const n = Number(l); return Number.isFinite(n) && (n === 1 || n === 2 || (n >= 15 && n <= 46)); };
const r2 = (n) => Number(n.toFixed(2));
const recordCopperSegment = (id, net, layer, sx, sy, ex, ey, w) => {
  if (isCopperLayer(layer)) usedCopperLayers.add(Number(layer));
  if (!net || !isCopperLayer(layer) || !Number.isFinite(w) || w <= 0) return;
  const len = Math.hypot(ex - sx, ey - sy);
  if (!Number.isFinite(len) || len <= 0) return;
  pcbTotalTraceSegments++;
  if (pcbTraceSegments.length < 4000) pcbTraceSegments.push({ id: id || undefined, net, layer: Number(layer), x1Mil: r2(sx), y1Mil: r2(sy), x2Mil: r2(ex), y2Mil: r2(ey), widthMil: r2(w) });
  let entry = pcbNetTraceMap.get(net);
  if (!entry) { entry = { net, segmentCount: 0, totalLengthMil: 0, minWidthMil: w, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 }; pcbNetTraceMap.set(net, entry); }
  entry.segmentCount++; entry.totalLengthMil += len;
  if (w < entry.minWidthMil) entry.minWidthMil = w;
  if (w < 12) entry.narrowLengthMil += len;
  if (w < 8 && len >= 78) entry.sub8MilLengthMil += len;
  if (w < 5 && len >= 30) entry.sub5MilLengthMil += len;
  if (w < 3.5 && len >= 20) entry.sub3p5MilLengthMil += len;
};
const readPcbSafe = async (label, fn, allowEmpty = false) => {
  try {
    const res = await fn();
    if (res === undefined || res === null) { if (allowEmpty) return []; throw new Error('returned null/undefined instead of an array'); }
    return assertArrayResult(res, label);
  } catch (e) { pcbDrcApiFailures.push(label + ': ' + String(e?.message ?? e)); return []; }
};
const readPcbOptional = (label, method, fn, allowEmpty = false) =>
  typeof method !== 'function' ? (pcbDrcApiFailures.push(label + ': API unavailable'), Promise.resolve([])) : readPcbSafe(label, fn, allowEmpty);

try {
  for (const pcbUuid of boards.map((b) => b?.pcb?.uuid).filter(Boolean)) {
    await openDocReady(pcbUuid, 'editor.openDocument returned no tab id for PCB ', 'PCB', 'PCB');
    const failCountBefore = pcbDrcApiFailures.length;
    const [pcbLines, pcbPolys, pcbArcs, pcbComps, pcbVias, pcbPadsRaw, pcbPoursRaw, pcbRatlines] = await Promise.all([
      readPcbSafe('pcb_PrimitiveLine.getAll', () => eda.pcb_PrimitiveLine.getAll()),
      readPcbSafe('pcb_PrimitivePolyline.getAll', () => eda.pcb_PrimitivePolyline.getAll()),
      readPcbOptional('pcb_PrimitiveArc.getAll', eda.pcb_PrimitiveArc?.getAll, () => eda.pcb_PrimitiveArc.getAll()),
      readPcbOptional('pcb_PrimitiveComponent.getAll', eda.pcb_PrimitiveComponent?.getAll, () => eda.pcb_PrimitiveComponent.getAll()),
      readPcbOptional('pcb_PrimitiveVia.getAll', eda.pcb_PrimitiveVia?.getAll, () => eda.pcb_PrimitiveVia.getAll()),
      readPcbOptional('pcb_PrimitivePad.getAll', eda.pcb_PrimitivePad?.getAll, () => eda.pcb_PrimitivePad.getAll()),
      readPcbOptional('pcb_PrimitivePour.getAll', eda.pcb_PrimitivePour?.getAll, () => eda.pcb_PrimitivePour.getAll()),
      readPcbOptional('pcb_Document.getRatlines', eda.pcb_Document?.getRatlines, async () => normalizeRatlineResult(await eda.pcb_Document.getRatlines())),
    ]);
    if (Array.isArray(pcbRatlines)) pcbUnroutedRatlineCount += pcbRatlines.length;
    const newFails = pcbDrcApiFailures.length - failCountBefore;

    try {
      if (typeof eda.pcb_Layer?.getAllLayers === 'function') {
        const allLayers = await eda.pcb_Layer.getAllLayers();
        if (Array.isArray(allLayers)) {
          for (const ly of allLayers) {
            const lyId = Number(ly?.id ?? 0);
            if (ly?.type === 'SIGNAL' && Number(ly?.layerStatus) === 1 && Number.isFinite(lyId) && lyId > 0) {
              enabledCopperLayerMap.set(lyId, String(ly?.name || ('L' + lyId)));
            }
          }
        }
      }
    } catch {}
    try {
      if (typeof eda.pcb_Layer?.getStackup === 'function') {
        const st = await eda.pcb_Layer.getStackup();
        if (st && Array.isArray(st.layers)) {
          const cuCount = st.layers.filter((l) => l?.kind === 'copper' || l?.type === 'copper').length;
          if (cuCount > physicalCopperLayerCount) physicalCopperLayerCount = cuCount;
        }
        const rawThick = Number(st?.totalThickness ?? 0);
        if (Number.isFinite(rawThick) && rawThick > 0) {
          const unit = String(st?.unit || 'mm').toLowerCase();
          const mm = unit === 'mil' ? rawThick * 0.0254 : unit === 'um' || unit === 'µm' ? rawThick / 1000 : rawThick;
          if (mm > physicalBoardThicknessMm) physicalBoardThicknessMm = r2(mm);
        }
      }
    } catch {}

    for (const ln of [...pcbLines, ...pcbArcs]) {
      try { recordCopperSegment(String(ln.getState_PrimitiveId?.() || '').trim(), String(ln.getState_Net?.() || '').trim(), ln.getState_Layer?.(), Number(ln.getState_StartX?.() ?? 0), Number(ln.getState_StartY?.() ?? 0), Number(ln.getState_EndX?.() ?? 0), Number(ln.getState_EndY?.() ?? 0), Number(ln.getState_LineWidth?.() ?? 0)); } catch {}
    }
    for (const pl of pcbPolys) {
      try {
        const id = String(pl.getState_PrimitiveId?.() || '').trim(), net = String(pl.getState_Net?.() || '').trim(), layer = pl.getState_Layer?.(), w = Number(pl.getState_LineWidth?.() ?? 0);
        const poly = pl.getState_Polygon?.(), pts = Array.isArray(poly) ? poly : (Array.isArray(poly?.points) ? poly.points : []);
        for (let i = 0; i + 3 < pts.length; i += 2) recordCopperSegment(id, net, layer, Number(pts[i]), Number(pts[i + 1]), Number(pts[i + 2]), Number(pts[i + 3]), w);
      } catch {}
    }
    for (const pc of pcbComps) {
      try {
        const designator = String(pc.getState_Designator?.() || '').trim();
        if (!designator || pcbComponentRecords.length >= 2000) continue;
        const layer = Number(pc.getState_Layer?.() ?? 1), rot = Number(pc.getState_Rotation?.() ?? 0);
        pcbComponentRecords.push({ designator, layer: Number.isFinite(layer) ? layer : 1, xMil: r2(Number(pc.getState_X?.() ?? 0)), yMil: r2(Number(pc.getState_Y?.() ?? 0)), rotationDeg: Number.isFinite(rot) ? rot : 0, mirrored: layer === 2 });
      } catch {}
    }
    for (const pad of pcbPadsRaw) {
      try {
        const designator = String(pad.getState_ComponentDesignator?.() || pad.getState_Designator?.() || '').trim();
        const pinNumber = String(pad.getState_PadNumber?.() || pad.getState_Number?.() || '').trim();
        if (!designator || !pinNumber || pcbPadRecords.length >= 5000) continue;
        const layer = Number(pad.getState_Layer?.() ?? 1), drill = Number(pad.getState_HoleDiameter?.() ?? 0), pw = Number(pad.getState_Width?.() ?? 0), ph = Number(pad.getState_Height?.() ?? 0);
        pcbPadRecords.push({
          id: String(pad.getState_PrimitiveId?.() || '').trim() || undefined, designator, pinNumber, net: String(pad.getState_Net?.() || '').trim(),
          layer: Number.isFinite(layer) ? layer : 1, xMil: r2(Number(pad.getState_X?.() ?? 0)), yMil: r2(Number(pad.getState_Y?.() ?? 0)),
          ...(Number.isFinite(drill) && drill > 0 ? { drillMil: r2(drill) } : {}),
          ...(Number.isFinite(pw) && pw > 0 ? { padWidthMil: r2(pw) } : {}),
          ...(Number.isFinite(ph) && ph > 0 ? { padHeightMil: r2(ph) } : {}),
        });
      } catch {}
    }
    for (const pour of pcbPoursRaw) {
      try {
        const net = String(pour.getState_Net?.() || '').trim(), layer = Number(pour.getState_Layer?.() ?? 0);
        if (isCopperLayer(layer)) usedCopperLayers.add(layer);
        if (!net || !isCopperLayer(layer) || pcbCopperAreaRecords.length >= 500) continue;
        const poly = pour.getState_Polygon?.(), pts = Array.isArray(poly) ? poly : (Array.isArray(poly?.points) ? poly.points : []);
        const area = { id: String(pour.getState_PrimitiveId?.() || '').trim() || undefined, net, layer, outlineOnly: true };
        if (pts.length >= 6 && pts.length % 2 === 0 && pts.every(Number.isFinite)) {
          const ring = [];
          for (let i = 0; i < pts.length; i += 2) ring.push({ xMil: pts[i], yMil: pts[i+1] });
          area.contoursMil = [ring];
        }
        pcbCopperAreaRecords.push(area);
      } catch {}
    }
    for (const v of pcbVias) {
      try {
        const hole = Number(v.getState_HoleDiameter?.() ?? 0), dia = Number(v.getState_Diameter?.() ?? 0);
        if (!Number.isFinite(hole) || hole <= 0) continue;
        pcbTotalVias++;
        const net = String(v.getState_Net?.() || '').trim(), x = Number(v.getState_X?.() ?? 0), y = Number(v.getState_Y?.() ?? 0);
        if (pcbViaRecords.length < 4000) pcbViaRecords.push({ id: String(v.getState_PrimitiveId?.() || '').trim() || undefined, net, xMil: r2(x), yMil: r2(y), holeDiameterMil: r2(hole), diameterMil: r2(dia) });
        const viaInfo = { net, holeDiameterMil: r2(hole), diameterMil: r2(dia), x, y };
        if (dia > 0 && (dia > hole ? (dia - hole) / 2 : 0) < 3.85 && pcbAnnularRingVias.length < 20) pcbAnnularRingVias.push(viaInfo);
        if ((hole < 5.9 || (dia > 0 && dia < 9.8)) && pcbExtremeVias.length < 20) pcbExtremeVias.push(viaInfo);
        else if (!(hole < 5.9 || (dia > 0 && dia < 9.8)) && (hole < 11.7 || (dia > 0 && dia < 17.5)) && pcbUpchargeVias.length < 20) pcbUpchargeVias.push(viaInfo);
      } catch {}
    }
    if (newFails >= 3) { pcbDrcState = 'apiFailed'; continue; }
    coverage.boardsScanned++;
    if (pcbLines.length + pcbPolys.length + pcbComps.length > 0) {
      let pcbRes = null;
      try { pcbRes = await eda.pcb_Drc.checkDetailed({ includeGroups: false }); }
      catch (e) { pcbDrcApiFailures.push('pcb_Drc.checkDetailed: ' + String(e?.message ?? e)); pcbRes = await eda.pcb_Drc.getDrcResult?.().catch(() => null); }
      if (pcbRes && typeof pcbRes === 'object') {
        const curState = String(pcbRes.state || 'unknown');
        if (pcbDrcState === 'notChecked' || pcbDrcState === 'empty' || curState === 'fail' || curState === 'error') pcbDrcState = curState;
        if (curState !== 'passed' && Array.isArray(pcbRes.violations)) {
          for (const v of pcbRes.violations) {
            pcbDrcItems.push({
              ruleName: String(v?.ruleName || 'PCB_DRC'), errorType: String(v?.errorType || 'violation'), explanation: String(v?.explanation || ''),
              obj1: v?.obj1 ? String(v.obj1) : undefined, obj1Type: v?.obj1Type ? String(v.obj1Type) : undefined,
              obj2: v?.obj2 ? String(v.obj2) : undefined, obj2Type: v?.obj2Type ? String(v.obj2Type) : undefined, position: v?.position,
            });
          }
        }
      } else if (pcbDrcState === 'notChecked') pcbDrcState = 'apiFailed';
    } else if (pcbDrcState === 'notChecked') pcbDrcState = 'empty';
  }
} catch (e) {
  pcbDrcApiFailures.push('pcb_collect: ' + String(e?.message ?? e));
  if (pcbDrcState === 'notChecked') pcbDrcState = 'apiFailed';
}

const enabledCopperLayers = Array.from(enabledCopperLayerMap.entries()).sort((a, b) => a[0] - b[0]).map(([id, name]) => ({ id, name }));
const inferredCopperLayerCount = Array.from(usedCopperLayers).some((id) => id >= 15 && id <= 46) ? Math.max(4, usedCopperLayers.size) : 2;
const copperLayerCount = Math.max(enabledCopperLayers.length || 0, inferredCopperLayerCount);
const r1 = (n) => Number(n.toFixed(1));
return {
  projectName: proj?.friendlyName || 'Untitled', projectUuid: proj?.uuid, boardName: boards[0]?.name,
  capturedAt: new Date().toISOString(), netlistSource, components, nets,
  ...(schDrcPassed === undefined ? { nativeDrcExecuted: false } : {}),
  schDrcPassed: schDrcPassed ?? false, schDrcStrictPassed: schDrcStrictPassed ?? false, schDrcDegraded, schDrcItems,
  pcbDrcState, pcbDrcApiFailures: pcbDrcApiFailures.length > 0 ? pcbDrcApiFailures : undefined, pcbDrcItems,
  pcbRouting: {
    hasRouting: pcbTotalTraceSegments > 0 || pcbTotalVias > 0, copperLayerCount, totalTraceSegments: pcbTotalTraceSegments,
    totalVias: pcbTotalVias, unroutedRatlineCount: pcbUnroutedRatlineCount,
    netTraces: Array.from(pcbNetTraceMap.values()).map((e) => ({
      net: e.net, segmentCount: e.segmentCount, totalLengthMil: r1(e.totalLengthMil), minWidthMil: r2(e.minWidthMil),
      narrowLengthMil: r1(e.narrowLengthMil), sub8MilLengthMil: r1(e.sub8MilLengthMil), sub5MilLengthMil: r1(e.sub5MilLengthMil), sub3p5MilLengthMil: r1(e.sub3p5MilLengthMil),
    })),
    upchargeVias: pcbUpchargeVias, extremeVias: pcbExtremeVias, annularRingVias: pcbAnnularRingVias,
  },
  pcbStackup: {
    layerCount: copperLayerCount,
    ...(enabledCopperLayers.length > 0 ? { enabledCopperLayerCount: enabledCopperLayers.length, enabledCopperLayers } : {}),
    ...(physicalCopperLayerCount > 0 ? { physicalCopperLayerCount } : {}),
    ...(physicalBoardThicknessMm > 0 ? { boardThicknessMm: physicalBoardThicknessMm } : {}),
  },
  ...(pcbTraceSegments.length ? { pcbTraceSegments } : {}),
  ...(pcbViaRecords.length ? { pcbVias: pcbViaRecords } : {}),
  ...(pcbPadRecords.length ? { pcbPads: pcbPadRecords } : {}),
  ...(pcbCopperAreaRecords.length ? { pcbCopperAreas: pcbCopperAreaRecords } : {}),
  ...(pcbComponentRecords.length ? { pcbComponents: pcbComponentRecords } : {}),
  schRouting, coverage,
};
`;

const WAIT_FOR_PROJECT_READY_PRELUDE = `
const __owSleep = (ms) => new Promise(r => eda.sys_Timer.setTimeoutTimer('ow-' + Math.random(), ms, r));
let __owProj = null;
for (let i = 0; i < 200; i++) {
  __owProj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
  if (__owProj?.uuid) break;
  await __owSleep(50);
}
if (!__owProj?.uuid) throw new Error('Timed out waiting for headless .eprj3 project load');
assertBarrierOk(await eda.dmt_Project.waitForReady(), 'project.waitForReady');
`;

export function buildLcedaCollectorScript(waitForReady = false): string {
  return [LCEDA_COLLECTOR_GUARD_SOURCE, ...(waitForReady ? [WAIT_FOR_PROJECT_READY_PRELUDE] : []), COLLECT_SCRIPT].join('\n');
}

export async function collectProjectSnapshot(sessionId: string, options?: { waitForReady?: boolean }): Promise<ProjectSnapshot> {
  const scriptDir = mkdtempSync(join(tmpdir(), 'ohmwatch-collect-'));
  try {
    const scriptFile = join(scriptDir, 'collect.js');
    writeFileSync(scriptFile, buildLcedaCollectorScript(options?.waitForReady ?? false), 'utf-8');
    return await invokeCode<ProjectSnapshot>(sessionId, '', 150_000, { codeFile: scriptFile });
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
}
