// SPDX-License-Identifier: AGPL-3.0-only
import { placementLayer } from './lcedaCollector.ts';
import { schematicValue } from './epro2Schema.ts';
import {
  extractPassiveValueFallback,
  parseHiddenPinMap,
  recoverHiddenPinName,
  recoverMigratedFootprint,
  resolveMigratedUnitPins,
} from './migrationEnricher.ts';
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
  BoardNets,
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
  partId: string;
  x: number;
  y: number;
  number: string;
  name: string;
}

interface V1Symbol {
  symbolType: number | null;
  pins: Map<string, V1SymbolPin>;
  sections: string[];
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
  artwork: Set<string>;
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
  malformedRecordCount: number;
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

function parseJsonLines(text: string, invalid: (line: number) => void): unknown[][] {
  const rows: unknown[][] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
        rows.push(parsed);
        continue;
      }
    } catch { /* count syntax and structure failures alike */ }
    invalid(index + 1);
  }
  return rows;
}

function parseV1Symbol(rows: unknown[][]): V1Symbol {
  const pins = new Map<string, V1SymbolPin>();
  const attrs: Array<{ parentId: string; key: string; value: string }> = [];
  const sections: string[] = [];
  let symbolType: number | null = null;
  for (const row of rows) {
    const tag = str(row[0]).toUpperCase();
    if (tag === 'HEAD' && row[1] && typeof row[1] === 'object') {
      const st = optNum((row[1] as Record<string, unknown>).symbolType);
      if (st !== undefined) symbolType = st;
    } else if (tag === 'PART') {
      sections.push(str(row[1]));
    } else if (tag === 'PIN') {
      const id = str(row[1]);
      const x = optNum(row[4]), y = optNum(row[5]);
      if (id && x !== undefined && y !== undefined) {
        pins.set(sections.length + ':' + id, { id, partId: sections.at(-1) ?? '', partIndex: num(row[2], 1), x, y, number: '', name: '' });
      }
    } else if (tag === 'ATTR') {
      const parentId = str(row[2]), key = str(row[3]).toLowerCase(), value = str(row[4]);
      if (parentId && key && value) attrs.push({ parentId: sections.length + ':' + parentId, key, value });
    }
  }
  for (const a of attrs) {
    const pin = pins.get(a.parentId);
    if (!pin) continue;
    if (a.key === 'number' || a.key === 'pin number') pin.number = a.value;
    if (a.key === 'name' || a.key === 'pin name') pin.name = a.value;
    if ((a.key === 'pin alias' || a.key === 'alias' || a.key === 'signal' || a.key === 'hidden pin name' || a.key === 'original pin name') &&
        (!pin.name || pin.name === pin.number)) {
      pin.name = a.value;
    }
  }
  return { symbolType, pins, sections };
}

function unitPins(sym: V1Symbol, partId: string, designator = ''): V1SymbolPin[] {
  const pins = [...sym.pins.values()];
  if (sym.sections.length > 1) {
    // PIN[2] can be identical across units. Never expand an unresolved unit.
    if (!partId) return [];
    if (sym.sections.filter(id => id === partId).length === 1) {
      return pins.filter(pin => pin.partId === partId);
    }
    return resolveMigratedUnitPins(pins, partId, designator) ?? [];
  }
  const index = Number(/\.(\d+)$/.exec(partId)?.[1] ?? 1);
  const matched = pins.filter(pin => pin.partIndex === index);
  return matched.length ? matched : pins;
}

function parseV1Footprint(uuid: string, rows: unknown[][]): V1Footprint {
  const fp: V1Footprint = { uuid, pads: [], polys: [], artwork: new Set() };
  const seen = new Set<string>();
  for (const row of rows) {
    const tag = str(row[0]).toUpperCase();
    // Empty PAD_NET rows may also point to artwork. Only unique, known
    // non-pad graphic objects can be excluded from the land mapping.
    const objectId = str(row[1]);
    if (objectId) {
      if (seen.has(objectId)) fp.artwork.delete(objectId);
      else if ((tag === 'POLY' || tag === 'FILL') &&
        ([3, 4, 7, 8, 13, 48, 49, 50, 51].includes(num(row[4])) ||
          (tag === 'FILL' && row[4] === 12 && row[3] === ''))) fp.artwork.add(objectId);
      seen.add(objectId);
    }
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
  const pushbuttons = new Set<string>();
  function pushbuttonTags(value: unknown) {
    if (typeof value !== 'string' || value.length > 512) return false;
    try {
      const tags = JSON.parse(value);
      return Array.isArray(tags) && tags.length === 2 && tags[0] === 'Switches' && tags[1] === 'Pushbutton Switches';
    } catch { return false; }
  }
  const duplicateDevices = new Set<string>(), duplicateFootprints = new Set<string>(), duplicateSymbols = new Set<string>();
  const boardPairs: { schematic?: string; pcb?: string }[] = [];
  const schByUid = new Map<string, { ref: string; device: string; footprint: string; numbers: string[] } | null>();
  const schRefs = new Set<string>(), repeatedRefs = new Set<string>();
  const warnings: string[] = [];
  let malformedRecordCount = 0;
  const invalid = (name: string, line: number) => {
    malformedRecordCount++;
    warnings.push('EPRO1_RECORD_UNKNOWN: ' + name + ':' + line);
  };
  const rowsOf = (file: {name: string; text: string}) => parseJsonLines(file.text, line => invalid(file.name, line));
  const eschEntries: Array<{ name: string; text: string }> = [];
  const epcbEntries: Array<{ name: string; text: string }> = [];

  for (const ent of entries) {
    const lower = ent.name.toLowerCase();
    if (lower === 'project.json' || lower.endsWith('/project.json')) {
      try {
        const meta = JSON.parse(ent.text) as {
          boards?: Record<string, { schematic?: string; pcb?: string }>;
          schematics?: Record<string, { name?: string }>;
          pcbs?: Record<string, string>;
          symbols?: Record<string, { custom_tags?: unknown }>;
          devices?: Record<string, { title?: string; attributes?: Record<string, unknown>; custom_tags?: unknown }>;
        };
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error();
        boardPairs.push(...Object.values(meta.boards ?? {}).filter(b => b && typeof b === 'object'));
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
          if (devices.has(devUuid)) duplicateDevices.add(devUuid);
          const symbol = map.get('Symbol');
          if (symbol && pushbuttonTags(devObj.custom_tags) && pushbuttonTags(meta.symbols?.[symbol]?.custom_tags))
            pushbuttons.add(devUuid);
          devices.set(devUuid, map);
        }
      } catch { invalid(ent.name, 1); }
    } else if (lower.endsWith('.esym')) {
      const uuid = ent.name.split('/').pop()!.replace(/\.esym$/i, '');
      if (symbols.has(uuid)) duplicateSymbols.add(uuid);
      if (uuid) symbols.set(uuid, parseV1Symbol(rowsOf(ent)));
    } else if (lower.endsWith('.efoo')) {
      const uuid = ent.name.split('/').pop()!.replace(/\.efoo$/i, '');
      if (footprints.has(uuid)) duplicateFootprints.add(uuid);
      if (uuid) footprints.set(uuid, parseV1Footprint(uuid, rowsOf(ent)));
    } else if (lower.endsWith('.esch')) {
      eschEntries.push(ent);
    } else if (lower.endsWith('.epcb')) {
      epcbEntries.push(ent);
    }
  }

  const components: ProjectComponent[] = [];
  const registry = new BoardNets();
  const uncertainDesignators = new Set<string>();
  const uncertainPinKeys = new Set<string>();
  const unitPinKeys = new Set<string>();
  let totalWireSegments = 0;
  let conflictingNetLabelCount = 0;
  let missingSymbolCount = 0;
  let pageCount = 0;

  for (const sheet of eschEntries) {
    const rows = rowsOf(sheet);
    if (!rows.length) continue;
    const pageIndex = ++pageCount;
    const disputed = new Set<string>();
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
        if (rawComps.has(id)) disputed.add(id);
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
        if (!id) continue;
        const prior = wires.get(id);
        // Label placements may repeat only a subset of the original wire.
        // Retain the encompassing geometry and all labels for conflict checks.
        // Never bridge unrelated segments just because their IDs collide.
        if (prior) {
          const contains = (outer: SchematicSegment[], inner: SchematicSegment[]) =>
            inner.length > 0 && inner.every(a => outer.some(b =>
              (a.startX === b.startX && a.startY === b.startY && a.endX === b.endX && a.endY === b.endY) ||
              (a.startX === b.endX && a.startY === b.endY && a.endX === b.startX && a.endY === b.startY)));
          if (contains(prior.segments, segs)) continue;
          if (contains(segs, prior.segments)) {
            prior.segments = segs;
            continue;
          }
        }
        wires.set(id, { segments: segs, netNames: new Set() });
      } else if (tag === 'ATTR') {
        const parentId = str(row[2]), key = str(row[3]), val = str(row[4]);
        if (!parentId || !key || !val) continue;
        const attrs = rawComps.get(parentId)?.attrs;
        if (attrs?.has(key) && attrs.get(key) !== val &&
            ['Unique ID','Device','Symbol','Designator','Footprint'].includes(key)) disputed.add(parentId);
        attrs?.set(key, val);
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
      for (const pin of sym.sections.length > 1 ? unitPins(sym, c.partId) : sym.pins.values()) {
        const p1 = transformV1Pin(c.x, c.y, c.rot, c.mirror, pin, 1);
        const p2 = transformV1Pin(c.x, c.y, c.rot, c.mirror, pin, -1);
        if (pointHitsAnySeg(p1.x, p1.y)) hitPos++;
        if (pointHitsAnySeg(p2.x, p2.y)) hitNeg++;
      }
    }
    const rotSign = hitNeg > hitPos ? -1 : 1;

    const netMarkers: Array<{ label: string; global: boolean; points: Array<{ x: number; y: number }> }> = [];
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
          netMarkers.push({ label, global: !!c.attrs.get('Global Net Name'), points: pts });
        }
        continue;
      }

      const designator = c.attrs.get('Designator') ?? '';
      if (!designator) continue;
      if (sym?.symbolType !== null && sym?.symbolType !== undefined && NON_COMPONENT_SYMBOL_DOCTYPES.has(sym.symbolType)) continue;
      if (!sym) missingSymbolCount++;

      const selectedPins = sym ? unitPins(sym, c.partId, designator) : [];
      if (sym && sym.sections.length > 1 && !selectedPins.length)
        uncertainDesignators.add(designator.trim().toUpperCase());
      const pinStartIdx = solverPins.length;
      for (const pin of selectedPins) {
        solverPins.push({
          designator,
          pinNumber: pin.number,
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
      const baseFootprint =
        (!HEX_UUID_RE.test(rawFp) && rawFp) ||
        d.get('Supplier Footprint') ||
        c.attrs.get('Supplier Footprint') ||
        d.get('Footprint Name') ||
        d.get('Footprint') ||
        fpFromMap ||
        rawFp;
      const { footprint, libraryFootprint } = recoverMigratedFootprint(baseFootprint, c.attrs, d, fpFromMap);
      const hiddenPinMap = parseHiddenPinMap(c.attrs, d);
      const pins = entry.pins.map((pin, idx) => {
        const pinNum = pin.number;
        if (!pinNum) uncertainDesignators.add(des.trim().toUpperCase());
        return {
          number: pinNum,
          name: recoverHiddenPinName({ number: pinNum, name: pin.name }, { hiddenPinMap }),
          net: solved.pinNets[entry.pinStartIdx + idx] ?? '',
        };
      });

      if (entry.sym && entry.sym.sections.length > 1) {
        const ref = des.trim().toUpperCase();
        for (const pin of pins) {
          const key = ref + '.' + pin.number.trim().toUpperCase();
          if (unitPinKeys.has(key)) {
            uncertainDesignators.add(ref);
            uncertainPinKeys.add(key);
          }
          unitPinKeys.add(key);
        }
      }
      if (schRefs.has(des)) repeatedRefs.add(des);
      schRefs.add(des);
      const uid = c.attrs.get('Unique ID');
      const symbol = c.attrs.get('Symbol') || d.get('Symbol');
      if (uid) schByUid.set(uid, schByUid.has(uid) || disputed.has(c.id) || !symbol || duplicateSymbols.has(symbol) ||
        symbol !== d.get('Symbol') || !entry.sym ? null : {
          ref: des, device: c.attrs.get('Device') ?? '', footprint: rawFp || d.get('Footprint') || '',
          numbers: entry.pins.map(p => p.number),
        });
      const lcsc = d.get('Supplier Part') || c.attrs.get('Supplier Part');
      const ds = d.get('Datasheet') || c.attrs.get('Datasheet');
      const name = c.attrs.get('Name');
      const rv = d.get('Voltage Rating') || c.attrs.get('Voltage Rating') || d.get('Rated Voltage') || c.attrs.get('Rated Voltage') || d.get('Voltage - Rated') || c.attrs.get('Voltage - Rated') || extractPassiveValueFallback(des, pins.length, c.attrs, d).ratedVoltage;
      const description = c.attrs.get('Description') || d.get('Description');
      const mfr = d.get('Manufacturer') || c.attrs.get('Manufacturer');
      const partClass = d.get('JLCPCB Part Class') || c.attrs.get('JLCPCB Part Class');
      const device = c.attrs.get('Device') ?? '';
      const pushbutton = entry.sym && symbol && symbol === d.get('Symbol') && !disputed.has(c.id) &&
        !duplicateSymbols.has(symbol) && !duplicateDevices.has(device) && pushbuttons.has(device);
      components.push({
        ...(pushbutton ? { connectionHint: 'pushbutton' as const } : {}),
        uniqueId,
        designator: des,
        partNumber,
        displayName,
        // Limit new metadata to four-terminal DC converters. Other legacy
        // descriptions can affect unrelated part classification.
        ...(pins.length === 4 && description && /\bDC[-/ ]?DC\b/i.test(description) &&
          !duplicateDevices.has(device) && !disputed.has(c.id) ? { description } : {}),
        ...(mfr ? { manufacturer: mfr } : {}),
        ...(lcsc && /^C\d+$/i.test(lcsc) ? { lcscId: lcsc } : {}),
        ...(footprint ? { footprint } : {}),
        ...(libraryFootprint ? { libraryFootprint } : {}),
        ...(partClass ? { partClass } : {}),
        ...(ds && /^https?:\/\//i.test(ds) ? { datasheetUrl: ds } : {}),
        ...schematicValue(des, pins.length, c.attrs, d, name !== partNumber ? name : undefined),
        ...(rv ? { ratedVoltage: rv } : {}),
        addIntoBom: bomTxt !== 'no' && bomTxt !== 'false',
        pins,
      });
      pins.forEach((pin, i) => registry.add(pin, uniqueId, des, solved.scopes[entry.pinStartIdx + i]!));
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
    // A UID is only meaningful inside the declared schematic/PCB pair.
    const boardId = pcb.name.split('/').pop()!.replace(/\.epcb$/i, '');
    const owners = boardPairs.filter(b => b.pcb === boardId);
    const local = epcbEntries.length === 1 && owners.length === 1 && !!owners[0].schematic &&
      eschEntries.every(e => /(?:^|\/)SHEET\/([^/]+)\//i.exec(e.name)?.[1] === owners[0].schematic);
    const rawPcbComps = new Map<string, {
      id: string; designator: string; footprint: string; fallbackFpName: string;
      device: string; uid: string; conflict: boolean;
      xMil: number; yMil: number; rot: number; layer: number; mirrored: boolean;
    }>();
    const bindings = new Map<string, { num: string; net: string; pad: string; empty: boolean }[]>();
    const seenIds = new Set<string>(), duplicates = new Set<string>();
    for (const row of rowsOf(pcb)) {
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
          uid: str(attrsObj['Unique ID']), device: str(attrsObj.Device), conflict: rawPcbComps.has(id),
          id, designator: '', footprint: str(attrsObj.Footprint), fallbackFpName: str(attrsObj['3D Model Title']),
          xMil: num(row[4]), yMil: num(row[5]), rot: num(row[6], 0), layer, mirrored: layer === 2,
        });
      } else if (tag === 'ATTR') {
        const comp = rawPcbComps.get(str(row[3])), key = str(row[7]), val = str(row[8]);
        if (comp && val) {
          const field = key === 'Designator' ? 'designator' : key === 'Device' ? 'device' :
            key === 'Footprint' ? 'footprint' : key === 'Unique ID' ? 'uid' : undefined;
          if (field) {
            if (comp[field] && comp[field] !== val) comp.conflict = true;
            comp[field] = val;
          }
        }
      } else if (tag === 'PAD_NET') {
        const id = str(row[1]);
        if (!bindings.has(id)) bindings.set(id, []);
        bindings.get(id)!.push({ num: str(row[2]), net: str(row[3]), pad: str(row[4]), empty: row[2] === '' && row[3] === '' });
      }
    }
    for (const c of rawPcbComps.values()) {
      for (const id of ['uid:' + c.uid, 'ref:' + c.designator]) {
        if (seenIds.has(id)) duplicates.add(id);
        seenIds.add(id);
      }
    }
    for (const comp of rawPcbComps.values()) {
      if (!comp.designator) continue;
      const device = duplicateDevices.has(comp.device) ? undefined : devices.get(comp.device);
      const key = comp.footprint || device?.get('Footprint');
      let fpDef = key && !duplicateFootprints.has(key) && !comp.conflict ? footprints.get(key) : undefined;
      const lands = new Map(fpDef?.pads.map(p => [p.id, p]));
      const byId = new Map<string, string>(), byNumber = new Map<string, string>();
      const numbers = new Set(fpDef?.pads.map(p => p.num));
      let invalid = !lands.size || lands.size !== fpDef?.pads.length || numbers.has('') || lands.has('');
      for (const link of bindings.get(comp.id) ?? []) {
        if (link.empty && fpDef?.artwork.has(link.pad)) continue;
        const pad = lands.get(link.pad);
        if (!pad || !link.num || pad.num !== link.num || byId.has(link.pad) ||
            (byNumber.has(link.num) && byNumber.get(link.num) !== link.net)) invalid = true;
        byId.set(link.pad, link.net);
        byNumber.set(link.num, link.net);
      }
      const verified = !invalid && byId.size === lands.size;
      // A default must explain every land, including repeated pin numbers.
      // An explicit instance footprint is never replaced with a default.
      if (!comp.footprint && !verified) fpDef = undefined;
      if (!fpDef || invalid) warnings.push('EPRO1_PAD_MAPPING_UNKNOWN:' + comp.designator);
      const owner = comp.uid && schByUid.get(comp.uid);
      const rename = local && owner && owner.ref !== comp.designator && verified && fpDef &&
        !duplicates.has('uid:' + comp.uid) && !duplicates.has('ref:' + comp.designator) &&
        !seenIds.has('ref:' + owner.ref) && !schRefs.has(comp.designator) &&
        !repeatedRefs.has(owner.ref) && !uncertainDesignators.has(owner.ref.toUpperCase()) &&
        device && owner.device === comp.device && owner.footprint === key &&
        owner.numbers.length === numbers.size && new Set(owner.numbers).size === numbers.size &&
        owner.numbers.every(n => numbers.has(n));
      const designator = rename && owner ? owner.ref : comp.designator;
      const identity = { designator, ...(comp.uid ? {uniqueId: comp.uid} : {}),
        ...(rename ? {pcbDesignator: comp.designator} : {}) };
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
          const net = invalid ? '' : byId.get(fpPad.id) ?? '';
          pads.push({
            id: `${comp.id}:${fpPad.id}`, ...identity, pinNumber: fpPad.num, net, layer: mappedLayer,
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
            if (vec) silkscreenPaths.push({ layer: poly.layerId, designator, path: vec });
          }
        }
      }
      pcbComponents.push({
        ...identity,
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
    nets: registry.finish(),
    totalWireSegments,
    warnings, malformedRecordCount,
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
