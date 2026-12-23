// SPDX-License-Identifier: AGPL-3.0-only
import { placementLayer } from './lcedaCollector.ts';
import type {
  PcbComponentPlacement,
  PcbCopperAreaSummary,
  PcbPadSummary,
  PcbSilkscreenPath,
  PcbTraceSegment,
  PcbVectorPath,
  PcbViaRecord,
  ProjectComponent,
  ProjectNet,
} from './lcedaCollector.ts';
import {
  NET_MARKER_SYMBOL_DOCTYPES,
  NON_COMPONENT_SYMBOL_DOCTYPES,
  solvePageSchematicNets,
  type SchematicSegment,
} from './schematicNetSolver.ts';

const HEX_UUID_RE = /^[0-9a-f]{16,32}$/i;
const num = (v: unknown, fb = 0): number => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : fb; };
const optNum = (v: unknown): number | undefined => { if (v === null || v === undefined || v === '') return undefined; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : undefined; };
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const isCopperLayer = (l: number) => l === 1 || l === 2 || (l >= 15 && l <= 46);

interface V1SymbolPin {
  id: string;
  partIndex: number;
  x: number;
  y: number;
  number: string;
  name: string;
}

interface V1Symbol {
  symbolType: number | null;
  pins: Map<string, V1SymbolPin>;
}

interface V1FootprintPad {
  id: string;
  num: string;
  layerId: number;
  centerX: number;
  centerY: number;
  padAngle: number;
  widthMil: number;
  heightMil: number;
  shape: PcbPadSummary['shape'];
  estimatedSize?: boolean;
  drillMil?: number;
  slotLengthMil?: number;
}

interface V1Footprint {
  uuid: string;
  name?: string;
  pads: V1FootprintPad[];
  polys: Array<{ layerId: number; widthMil: number; path: unknown }>;
}

export interface Epro1ArchiveResult {
  projectName?: string;
  schematicAvailable: boolean;
  pageCount: number;
  components: ProjectComponent[];
  nets: ProjectNet[];
  totalWireSegments: number;
  warnings: string[];
  uncertainDesignators: string[];
  uncertainPinKeys: string[];
  pcbBoardCount: number;
  traceSegments: PcbTraceSegment[];
  vias: PcbViaRecord[];
  pads: PcbPadSummary[];
  copperAreas: PcbCopperAreaSummary[];
  pcbComponents: PcbComponentPlacement[];
  copperLayerIds: Set<number>;
  outlinePaths: PcbVectorPath[];
  silkscreenPaths: PcbSilkscreenPath[];
}

function parseJsonLines(text: string): unknown[][] {
  const rows: unknown[][] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') rows.push(parsed);
    } catch { /* skip malformed line */ }
  }
  return rows;
}

function parseV1Symbol(text: string): V1Symbol {
  const pins = new Map<string, V1SymbolPin>();
  const attrs: Array<{ parentId: string; key: string; value: string }> = [];
  let symbolType: number | null = null;
  for (const row of parseJsonLines(text)) {
    const tag = str(row[0]).toUpperCase();
    if (tag === 'HEAD' && row[1] && typeof row[1] === 'object') {
      const st = optNum((row[1] as Record<string, unknown>).symbolType);
      if (st !== undefined) symbolType = st;
    } else if (tag === 'PIN') {
      const id = str(row[1]);
      const x = optNum(row[4]), y = optNum(row[5]);
      if (id && x !== undefined && y !== undefined) {
        pins.set(id, { id, partIndex: num(row[2], 1), x, y, number: '', name: '' });
      }
    } else if (tag === 'ATTR') {
      const parentId = str(row[2]), key = str(row[3]).toLowerCase(), value = str(row[4]);
      if (parentId && key && value) attrs.push({ parentId, key, value });
    }
  }
  for (const a of attrs) {
    const pin = pins.get(a.parentId);
    if (!pin) continue;
    if (a.key === 'number' || a.key === 'pin number') pin.number = a.value;
    if (a.key === 'name' || a.key === 'pin name') pin.name = a.value;
  }
  return { symbolType, pins };
}

function parseV1Footprint(uuid: string, text: string): V1Footprint {
  const fp: V1Footprint = { uuid, pads: [], polys: [] };
  for (const row of parseJsonLines(text)) {
    const tag = str(row[0]).toUpperCase();
    if (tag === 'ATTR') {
      const key = str(row[7]), val = str(row[8]);
      if (key === 'Footprint' && val && !fp.name) fp.name = val;
    } else if (tag === 'PAD') {
      const id = str(row[1]), layerId = num(row[4], 1), padNum = str(row[5]);
      const centerX = num(row[6]), centerY = num(row[7]), padAngle = num(row[8]);
      const hole = Array.isArray(row[9]) ? row[9] : null;
      const shapeArr = Array.isArray(row[10]) ? row[10] : null;
      const shapeTag = shapeArr ? str(shapeArr[0]).toUpperCase() : 'RECT';
      const w = shapeArr ? Math.max(4, num(shapeArr[1], 30)) : 30;
      const h = shapeArr ? Math.max(4, num(shapeArr[2], w)) : 30;
      const shape: PcbPadSummary['shape'] =
        shapeTag === 'ELLIPSE' || shapeTag === 'CIRCLE' ? 'ellipse' :
        shapeTag === 'OVAL' || shapeTag === 'OBLONG' ? 'oval' :
        shapeTag === 'POLYGON' ? 'polygon' : 'rect';
      let drillMil: number | undefined;
      let slotLengthMil: number | undefined;
      if (hole && hole.length >= 2) {
        const ht = str(hole[0]).toUpperCase();
        const d1 = optNum(hole[1]), d2 = optNum(hole[2]);
        if (ht === 'SLOT' && d1 && d2) {
          drillMil = Math.min(d1, d2);
          slotLengthMil = Math.max(d1, d2);
        } else if (d1 && d1 > 0) {
          drillMil = d1;
        }
      }
      fp.pads.push({
        id, num: padNum, layerId, centerX, centerY, padAngle, widthMil: w, heightMil: h, shape,
        ...(!shapeArr || num(shapeArr[1]) < 4 || (shapeTag !== 'CIRCLE' && num(shapeArr[2]) < 4) ? { estimatedSize: true } : {}),
        ...(drillMil !== undefined ? { drillMil } : {}),
        ...(slotLengthMil !== undefined ? { slotLengthMil } : {}),
      });
    } else if (tag === 'POLY') {
      const layerId = num(row[4], 3);
      if (layerId === 3 || layerId === 4 || layerId === 13 || layerId === 48 || layerId === 49) {
        fp.polys.push({ layerId, widthMil: Math.max(2, num(row[5], 5)), path: row[6] });
      }
    }
  }
  return fp;
}

function transformV1Pin(
  x0: number,
  y0: number,
  rotationDeg: number,
  isMirror: boolean,
  pin: V1SymbolPin,
  rotSign: number,
): { x: number; y: number } {
  const lx = isMirror ? -pin.x : pin.x;
  const ly = pin.y;
  const rad = (rotSign * rotationDeg * Math.PI) / 180;
  return {
    x: x0 + lx * Math.cos(rad) - ly * Math.sin(rad),
    y: y0 + lx * Math.sin(rad) + ly * Math.cos(rad),
  };
}

export function parseEpro1Archive(
  entries: Array<{ name: string; text: string }>,
  tessellatePath: (rawPath: unknown, widthMil?: number, transform?: (lx: number, ly: number) => { xMil: number; yMil: number }) => PcbVectorPath | null,
): Epro1ArchiveResult {
  let projectName: string | undefined;
  const symbols = new Map<string, V1Symbol>();
  const devices = new Map<string, Map<string, string>>();
  const footprints = new Map<string, V1Footprint>();
  const eschEntries: Array<{ name: string; text: string }> = [];
  const epcbEntries: Array<{ name: string; text: string }> = [];

  for (const ent of entries) {
    const lower = ent.name.toLowerCase();
    if (lower === 'project.json' || lower.endsWith('/project.json')) {
      try {
        const meta = JSON.parse(ent.text) as {
          schematics?: Record<string, { name?: string }>;
          pcbs?: Record<string, string>;
          devices?: Record<string, { title?: string; attributes?: Record<string, unknown> }>;
        };
        const schName = Object.values(meta.schematics ?? {}).find((s) => s?.name)?.name;
        const pcbName = Object.values(meta.pcbs ?? {}).find((p) => typeof p === 'string' && p.trim());
        if (schName || pcbName) projectName = (schName || pcbName || '').trim();
        for (const [devUuid, devObj] of Object.entries(meta.devices ?? {})) {
          if (!devObj || typeof devObj !== 'object') continue;
          const map = new Map<string, string>();
          if (typeof devObj.title === 'string' && devObj.title.trim()) map.set('__title', devObj.title.trim());
          if (devObj.attributes && typeof devObj.attributes === 'object') {
            for (const [k, v] of Object.entries(devObj.attributes)) {
              const txt = str(v);
              if (txt) map.set(k, txt);
            }
          }
          devices.set(devUuid, map);
        }
      } catch { /* ignore */ }
    } else if (lower.endsWith('.esym')) {
      const uuid = ent.name.split('/').pop()!.replace(/\.esym$/i, '');
      if (uuid) symbols.set(uuid, parseV1Symbol(ent.text));
    } else if (lower.endsWith('.efoo')) {
      const uuid = ent.name.split('/').pop()!.replace(/\.efoo$/i, '');
      if (uuid) footprints.set(uuid, parseV1Footprint(uuid, ent.text));
    } else if (lower.endsWith('.esch')) {
      eschEntries.push(ent);
    } else if (lower.endsWith('.epcb')) {
      epcbEntries.push(ent);
    }
  }

  const components: ProjectComponent[] = [];
  const netPinMap = new Map<string, ProjectNet['pins']>();
  const warnings: string[] = [];
  const uncertainDesignators = new Set<string>();
  const uncertainPinKeys = new Set<string>();
  let totalWireSegments = 0;
  let conflictingNetLabelCount = 0;
  let missingSymbolCount = 0;
  let pageCount = 0;

  for (const sheet of eschEntries) {
    pageCount++;
    const pageIndex = pageCount;
    const rows = parseJsonLines(sheet.text);
    const rawComps = new Map<string, {
      id: string; partId: string; x: number; y: number; rot: number; mirror: boolean; attrs: Map<string, string>;
    }>();
    const wires = new Map<string, { segments: SchematicSegment[]; netNames: Set<string> }>();

    for (const row of rows) {
      const tag = str(row[0]).toUpperCase();
      if (tag === 'COMPONENT') {
        const id = str(row[1]), partId = str(row[2]);
        const x = optNum(row[3]), y = optNum(row[4]);
        if (!id || x === undefined || y === undefined) continue;
        const attrsObj = row[7] && typeof row[7] === 'object' ? (row[7] as Record<string, unknown>) : {};
        const attrs = new Map<string, string>();
        for (const [k, v] of Object.entries(attrsObj)) {
          const val = str(v);
          if (val) attrs.set(k, val);
        }
        rawComps.set(id, { id, partId, x, y, rot: num(row[5], 0), mirror: Boolean(row[6]), attrs });
      } else if (tag === 'WIRE') {
        const id = str(row[1]);
        const segGroups = Array.isArray(row[2]) ? row[2] : [];
        const segs: SchematicSegment[] = [];
        for (const g of segGroups) {
          if (!Array.isArray(g) || g.length < 4) continue;
          for (let i = 0; i + 3 < g.length; i += 2) {
            const x1 = optNum(g[i]), y1 = optNum(g[i + 1]), x2 = optNum(g[i + 2]), y2 = optNum(g[i + 3]);
            if (x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined) {
              segs.push({ startX: x1, startY: y1, endX: x2, endY: y2 });
            }
          }
        }
        if (id) wires.set(id, { segments: segs, netNames: new Set() });
      } else if (tag === 'ATTR') {
        const parentId = str(row[2]), key = str(row[3]), val = str(row[4]);
        if (!parentId || !key || !val) continue;
        rawComps.get(parentId)?.attrs.set(key, val);
        const w = wires.get(parentId);
        if (w && key.toUpperCase() === 'NET') w.netNames.add(val);
      }
    }

    // Auto-detect rotation sign on this page by testing 90/270-deg components against wire endpoints
    const wireList = [...wires.values()];
    const allSegs = wireList.flatMap((w) => w.segments);
    const pointHitsAnySeg = (px: number, py: number) =>
      allSegs.some((s) => {
        const dx = s.endX - s.startX, dy = s.endY - s.startY, l2 = dx * dx + dy * dy;
        const t = l2 <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - s.startX) * dx + (py - s.startY) * dy) / l2));
        return Math.hypot(px - (s.startX + t * dx), py - (s.startY + t * dy)) <= 2;
      });
    let hitPos = 0, hitNeg = 0;
    for (const c of rawComps.values()) {
      if (c.rot % 180 === 0) continue;
      const dev = devices.get(c.attrs.get('Device') ?? '');
      const sym = symbols.get(c.attrs.get('Symbol') || dev?.get('Symbol') || '');
      if (!sym) continue;
      for (const pin of sym.pins.values()) {
        const p1 = transformV1Pin(c.x, c.y, c.rot, c.mirror, pin, 1);
        const p2 = transformV1Pin(c.x, c.y, c.rot, c.mirror, pin, -1);
        if (pointHitsAnySeg(p1.x, p1.y)) hitPos++;
        if (pointHitsAnySeg(p2.x, p2.y)) hitNeg++;
      }
    }
    const rotSign = hitNeg > hitPos ? -1 : 1;

    const netMarkers: Array<{ label: string; points: Array<{ x: number; y: number }> }> = [];
    const compEntries: Array<{
      comp: typeof rawComps extends Map<string, infer V> ? V : never;
      designator: string;
      sym: V1Symbol | undefined;
      pinStartIdx: number;
      pins: V1SymbolPin[];
    }> = [];
    const solverPins: Array<{ designator: string; pinNumber: string; pos: { x: number; y: number } | null; missingSymbol: boolean }> = [];

    for (const c of rawComps.values()) {
      const dev = devices.get(c.attrs.get('Device') ?? '');
      const sym = symbols.get(c.attrs.get('Symbol') || dev?.get('Symbol') || '');
      const isNetMarker = Boolean(
        (sym?.symbolType !== null && sym?.symbolType !== undefined && NET_MARKER_SYMBOL_DOCTYPES.has(sym.symbolType)) ||
        c.attrs.has('Global Net Name'),
      );
      if (isNetMarker) {
        const label = c.attrs.get('Global Net Name') || c.attrs.get('Name') || '';
        if (label) {
          const pts = sym && sym.pins.size > 0
            ? [...sym.pins.values()].map((p) => transformV1Pin(c.x, c.y, c.rot, c.mirror, p, rotSign))
            : [{ x: c.x, y: c.y }];
          netMarkers.push({ label, points: pts });
        }
        continue;
      }

      const designator = c.attrs.get('Designator') ?? '';
      if (!designator) continue;
      if (sym?.symbolType !== null && sym?.symbolType !== undefined && NON_COMPONENT_SYMBOL_DOCTYPES.has(sym.symbolType)) continue;
      if (!sym) missingSymbolCount++;

      const partIdxMatch = /\.(\d+)$/.exec(c.partId);
      const partIndex = partIdxMatch ? Number(partIdxMatch[1]) : 1;
      const allPins = [...(sym?.pins.values() ?? [])];
      const matched = allPins.filter((p) => p.partIndex === partIndex);
      const selectedPins = matched.length > 0 ? matched : allPins;
      const pinStartIdx = solverPins.length;
      for (const pin of selectedPins) {
        solverPins.push({
          designator,
          pinNumber: pin.number || pin.name || pin.id,
          pos: transformV1Pin(c.x, c.y, c.rot, c.mirror, pin, rotSign),
          missingSymbol: !sym,
        });
      }
      compEntries.push({ comp: c, designator, sym, pinStartIdx, pins: selectedPins });
    }

    const solved = solvePageSchematicNets(pageIndex, wireList, netMarkers, solverPins);
    totalWireSegments += solved.totalWireSegments;
    conflictingNetLabelCount += solved.conflictingNetLabelCount;
    for (const pIdx of solved.uncertainPinIndices) {
      const sp = solverPins[pIdx]!;
      uncertainDesignators.add(sp.designator.trim().toUpperCase());
      uncertainPinKeys.add(`${sp.designator.trim().toUpperCase()}.${sp.pinNumber.trim().toUpperCase()}`);
    }

    for (const entry of compEntries) {
      const c = entry.comp;
      const des = entry.designator;
      const d = devices.get(c.attrs.get('Device') ?? '') ?? new Map<string, string>();
      if (!entry.sym || c.attrs.get('Reuse Block')) uncertainDesignators.add(des.trim().toUpperCase());
      const uniqueId = c.attrs.get('Unique ID') || c.id;
      const rawPartIdBase = c.partId.replace(/\.\d+$/, '');
      const meaningfulPartId = rawPartIdBase && !/^\d+$/.test(rawPartIdBase) ? rawPartIdBase : '';
      const partNumber =
        d.get('Manufacturer Part') ||
        c.attrs.get('Manufacturer Part') ||
        d.get('Name') ||
        d.get('__title') ||
        meaningfulPartId ||
        c.attrs.get('Name') ||
        des;
      const displayName =
        d.get('LCSC Part Name') ??
        d.get('Name') ??
        d.get('__title') ??
        c.attrs.get('Name') ??
        partNumber;
      const bomTxt = (d.get('Add into BOM') ?? c.attrs.get('Add into BOM') ?? 'yes').toLowerCase();
      const rawFp = c.attrs.get('Footprint') ?? '';
      const fpFromMap = HEX_UUID_RE.test(rawFp) ? footprints.get(rawFp)?.name : undefined;
      const footprint =
        (!HEX_UUID_RE.test(rawFp) && rawFp) ||
        d.get('Supplier Footprint') ||
        c.attrs.get('Supplier Footprint') ||
        d.get('Footprint Name') ||
        d.get('Footprint') ||
        fpFromMap ||
        rawFp;
      const pins = entry.pins.map((pin, idx) => ({
        number: pin.number || pin.name || pin.id,
        name: pin.name || pin.number || pin.id,
        net: solved.pinNets[entry.pinStartIdx + idx] ?? '',
      }));

      const lcsc = d.get('Supplier Part') || c.attrs.get('Supplier Part');
      const ds = d.get('Datasheet') || c.attrs.get('Datasheet');
      const val = c.attrs.get('Value') || d.get('Value') || (c.attrs.get('Name') && c.attrs.get('Name') !== partNumber ? c.attrs.get('Name') : undefined);
      const rv = d.get('Voltage Rating') || c.attrs.get('Voltage Rating') || d.get('Rated Voltage') || c.attrs.get('Rated Voltage') || d.get('Voltage - Rated') || c.attrs.get('Voltage - Rated');
      const mfr = d.get('Manufacturer') || c.attrs.get('Manufacturer');
      const partClass = d.get('JLCPCB Part Class') || c.attrs.get('JLCPCB Part Class');
      components.push({
        uniqueId,
        designator: des,
        partNumber,
        displayName,
        ...(mfr ? { manufacturer: mfr } : {}),
        ...(lcsc && /^C\d+$/i.test(lcsc) ? { lcscId: lcsc } : {}),
        ...(footprint ? { footprint } : {}),
        ...(partClass ? { partClass } : {}),
        ...(ds && /^https?:\/\//i.test(ds) ? { datasheetUrl: ds } : {}),
        ...(val ? { value: val } : {}),
        ...(rv ? { ratedVoltage: rv } : {}),
        addIntoBom: bomTxt !== 'no' && bomTxt !== 'false',
        pins,
      });
      for (const pin of pins) {
        if (!pin.net) continue;
        const arr = netPinMap.get(pin.net) ?? [];
        arr.push({ uniqueId, designator: des, pinNumber: pin.number, pinName: pin.name });
        netPinMap.set(pin.net, arr);
      }
    }
  }

  // Parse .epcb files
  const traceSegments: PcbTraceSegment[] = [];
  const vias: PcbViaRecord[] = [];
  const pads: PcbPadSummary[] = [];
  const copperAreas: PcbCopperAreaSummary[] = [];
  const pcbComponents: PcbComponentPlacement[] = [];
  const copperLayerIds = new Set<number>();
  const outlinePaths: PcbVectorPath[] = [];
  const silkscreenPaths: PcbSilkscreenPath[] = [];

  for (const pcb of epcbEntries) {
    const rawPcbComps = new Map<string, {
      id: string; designator: string; footprint: string; fallbackFpName: string;
      xMil: number; yMil: number; rot: number; layer: number; mirrored: boolean;
    }>();
    const padNetByCompPadId = new Map<string, string>();
    const padNetByCompPinNum = new Map<string, string>();

    for (const row of parseJsonLines(pcb.text)) {
      const tag = str(row[0]).toUpperCase();
      if (tag === 'LINE') {
        const layer = num(row[4], 1);
        if (isCopperLayer(layer)) {
          copperLayerIds.add(layer);
          const x1 = num(row[5]), y1 = num(row[6]), x2 = num(row[7]), y2 = num(row[8]), w = num(row[9]);
          if (x1 !== x2 || y1 !== y2) {
            traceSegments.push({ id: str(row[1]) || undefined, net: str(row[3]), layer, x1Mil: x1, y1Mil: y1, x2Mil: x2, y2Mil: y2, widthMil: w > 0 ? w : 10, ...(w > 0 ? {} : { estimatedSize: true }) });
          }
        }
      } else if (tag === 'VIA') {
        vias.push({
          id: str(row[1]) || undefined, net: str(row[3]), xMil: num(row[5]), yMil: num(row[6]),
          holeDiameterMil: Math.max(4, num(row[7], 12)), diameterMil: Math.max(8, num(row[8], 24)),
          ...(num(row[8]) < 8 ? { estimatedSize: true } : {}),
        });
      } else if (tag === 'POLY') {
        const layerId = num(row[4], 0);
        if (layerId === 11) {
          const vec = tessellatePath(row[6], Math.max(4, num(row[5], 8)));
          if (vec) outlinePaths.push(vec);
        }
      } else if (tag === 'POUR') {
        const layer = num(row[4], 1);
        if (isCopperLayer(layer)) {
          copperLayerIds.add(layer);
          copperAreas.push({ id: str(row[1]) || undefined, net: str(row[3]), layer, pourType: 'pour' });
        }
      } else if (tag === 'COMPONENT') {
        const id = str(row[1]);
        if (!id) continue;
        const layer = placementLayer(row[3]);
        const attrsObj = row[7] && typeof row[7] === 'object' ? (row[7] as Record<string, unknown>) : {};
        rawPcbComps.set(id, {
          id, designator: '', footprint: '', fallbackFpName: str(attrsObj['3D Model Title']),
          xMil: num(row[4]), yMil: num(row[5]), rot: num(row[6], 0), layer, mirrored: layer === 2,
        });
      } else if (tag === 'ATTR') {
        const comp = rawPcbComps.get(str(row[3])), key = str(row[7]), val = str(row[8]);
        if (comp && val) {
          if (key === 'Designator') comp.designator = val;
          if (key === 'Footprint') comp.footprint = val;
        }
      } else if (tag === 'PAD_NET') {
        const compId = str(row[1]), pinNum = str(row[2]), net = str(row[3]), padId = str(row[4]);
        if (net && compId) {
          if (padId) padNetByCompPadId.set(`${compId}:${padId}`, net);
          if (pinNum) padNetByCompPinNum.set(`${compId}#${pinNum}`, net);
        }
      }
    }

    for (const comp of rawPcbComps.values()) {
      if (!comp.designator) continue;
      const fpDef = footprints.get(comp.footprint);
      const rad = (comp.rot * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const xf = (lx: number, ly: number) => {
        const mx = comp.mirrored ? -lx : lx;
        return { xMil: comp.xMil + mx * cos - ly * sin, yMil: comp.yMil + mx * sin + ly * cos };
      };
      if (fpDef) {
        for (const fpPad of fpDef.pads) {
          const pt = xf(fpPad.centerX, fpPad.centerY);
          const mappedLayer = fpPad.layerId === 12 ? 12 : comp.mirrored ? (fpPad.layerId === 1 ? 2 : 1) : fpPad.layerId;
          if (mappedLayer === 1 || mappedLayer === 2) copperLayerIds.add(mappedLayer);
          const net = padNetByCompPadId.get(`${comp.id}:${fpPad.id}`) ?? padNetByCompPinNum.get(`${comp.id}#${fpPad.num}`) ?? '';
          pads.push({
            id: `${comp.id}:${fpPad.id}`, designator: comp.designator, pinNumber: fpPad.num, net, layer: mappedLayer,
            xMil: pt.xMil, yMil: pt.yMil, padWidthMil: fpPad.widthMil, padHeightMil: fpPad.heightMil, shape: fpPad.shape,
            ...(fpPad.estimatedSize ? { estimatedSize: true } : {}),
            rotationDeg: comp.mirrored ? comp.rot - fpPad.padAngle : comp.rot + fpPad.padAngle,
            ...(fpPad.drillMil !== undefined ? { drillMil: fpPad.drillMil } : {}),
            ...(fpPad.slotLengthMil !== undefined ? { slotLengthMil: fpPad.slotLengthMil } : {}),
          });
        }
        if (silkscreenPaths.length < 4000) {
          for (const poly of fpDef.polys.filter((p) => p.layerId === 3 || p.layerId === 4 || p.layerId === 13)) {
            if (silkscreenPaths.length >= 4000) break;
            const vec = tessellatePath(poly.path, poly.widthMil, xf);
            if (vec) silkscreenPaths.push({ layer: poly.layerId, designator: comp.designator, path: vec });
          }
        }
      }
      pcbComponents.push({
        designator: comp.designator,
        footprint: fpDef?.name || (!HEX_UUID_RE.test(comp.footprint) && comp.footprint) || comp.fallbackFpName || comp.footprint,
        xMil: comp.xMil, yMil: comp.yMil, rotationDeg: comp.rot, layer: comp.layer, mirrored: comp.mirrored,
      });
    }
  }

  if (missingSymbolCount > 0) warnings.push('EPRO1_COMPONENT_SYMBOL_MISSING:' + missingSymbolCount);
  if (conflictingNetLabelCount > 0) warnings.push('EPRO1_CONFLICTING_NET_LABELS:' + conflictingNetLabelCount);

  return {
    projectName,
    schematicAvailable: pageCount > 0,
    pageCount,
    components,
    nets: [...netPinMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, pins]) => ({ name, pins })),
    totalWireSegments,
    warnings,
    uncertainDesignators: [...uncertainDesignators],
    uncertainPinKeys: [...uncertainPinKeys],
    pcbBoardCount: epcbEntries.length,
    traceSegments,
    vias,
    pads,
    copperAreas,
    pcbComponents,
    copperLayerIds,
    outlinePaths,
    silkscreenPaths,
  };
}
