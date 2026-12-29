// SPDX-License-Identifier: AGPL-3.0-only
import { externalTable, externalTables } from './externalTables.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, relative, resolve } from 'node:path';
import { parseRecordLine, parseEpro2SchematicRecordStream, archivePackages, MAX_EPRO2_ARCHIVE_BYTES, type Epro2SchematicParseResult } from './epro2Schema.ts';
import { BoardNets } from './schematicNetSolver.ts';
import { combineBoardSnapshots, placementLayer, summarizeViaIssues } from './lcedaCollector.ts';
import { enrichMigratedSnapshot } from './migrationEnricher.ts';
import { partitionBoardSources, partitionLegacySources, type ProjectProfile, type BoardSource } from './boardScopes.ts';
import { parseEpro1Archive } from './epro1Parser.ts';
import { selectManifest, collectFilesByExt, scanUnannotatedComponentsFromEsch2, type UnannotatedSourceComponent } from './eprj3Loader.ts';
import type {
  PcbComponentPlacement, PcbCopperAreaSummary, PcbNetTraceSummary, PcbPadSummary,
  PcbSilkscreenPath, PcbTraceSegment, PcbVectorPath, PcbViaRecord,
  ProjectComponent, ProjectSnapshot,
} from './lcedaCollector.ts';

const MAX_SILKSCREEN_PATHS = 4000;
const num = (v: unknown, fallback = 0): number => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : fallback; };
const optNum = (v: unknown): number | undefined => { if (v === null || v === undefined || v === '') return undefined; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : undefined; };
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const isCopperLayer = (l: number) => l === 1 || l === 2 || (l >= 15 && l <= 46);
const normalizePadShape = (raw: unknown): PcbPadSummary['shape'] => {
  const s = str(raw).toUpperCase();
  if (s === 'ELLIPSE' || s === 'CIRCLE') return 'ellipse';
  if (s === 'OVAL' || s === 'OBLONG') return 'oval';
  if (s === 'POLYGON') return 'polygon';
  return 'rect';
};

interface RawFootprintPad {
  plated?: boolean;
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
  slotAngleDeg?: number;
}

interface RawFootprintPoly {
  layerId: number;
  widthMil: number;
  path: unknown;
}

interface FootprintDef {
  uuid: string;
  name?: string;
  roundCutouts: NonNullable<ProjectSnapshot['pcbRoundCutouts']>;
  pads: RawFootprintPad[];
  polys: RawFootprintPoly[];
}

interface RawPcbComponent {
  id: string;
  uniqueId?: string;
  designator: string;
  footprint: string;
  xMil: number;
  yMil: number;
  rotationDeg: number;
  layer: number;
  mirrored: boolean;
  reuseBlock?: string;
}

interface ParsedPcbData {
  malformedRecordCount: number;
  boardCount: number;
  traceSegments: PcbTraceSegment[];
  vias: PcbViaRecord[];
  roundCutouts?: NonNullable<ProjectSnapshot['pcbRoundCutouts']>;
  pads: PcbPadSummary[];
  copperAreas: PcbCopperAreaSummary[];
  components: PcbComponentPlacement[];
  copperLayerIds: Set<number>;
  outlinePaths: PcbVectorPath[];
  silkscreenPaths: PcbSilkscreenPath[];
  boardOutlineMil?: { minX: number; minY: number; maxX: number; maxY: number };
  warnings: string[];
}

type PointTransform = (lx: number, ly: number) => { xMil: number; yMil: number };

const IDENTITY_TRANSFORM: PointTransform = (lx, ly) => ({ xMil: lx, yMil: ly });

function makeComponentTransform(comp: RawPcbComponent): PointTransform {
  const rad = (comp.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return (lx: number, ly: number) => {
    // EasyEDA Pro stores a bottom footprint mirrored about its local X axis.
    const my = comp.mirrored ? -ly : ly;
    return {
      xMil: comp.xMil + lx * cos - my * sin,
      yMil: comp.yMil + lx * sin + my * cos,
    };
  };
}

/**
 * Tessellate EasyEDA Pro POLY path arrays into clean world-space PcbVectorPath primitives.
 * Handles:
 *   - ["R", x, y, w, h, angle, cornerRadius]   (EasyEDA Y-up: y is top edge -> [y-h, y])
 *   - ["CIRCLE", cx, cy, r]
 *   - [x0, y0, "L", x1, y1, "ARC", sweepDeg, x2, y2, ...]
 */
export function tessellateEasyEdaPath(
  rawPath: unknown,
  widthMil = 6,
  transform: PointTransform = IDENTITY_TRANSFORM,
): PcbVectorPath | null {
  if (!Array.isArray(rawPath) || rawPath.length === 0) return null;
  // Unwrap single nested contour if needed
  const path = Array.isArray(rawPath[0]) && typeof rawPath[0][0] === 'string' ? rawPath[0] : rawPath;
  const head = path[0];

  if (typeof head === 'string') {
    const tag = head.toUpperCase();
    if (tag === 'CIRCLE' && path.length >= 4) {
      const c = transform(num(path[1]), num(path[2]));
      const r = Math.abs(num(path[3]));
      return r > 0 ? { kind: 'circle', cxMil: c.xMil, cyMil: c.yMil, radiusMil: r, widthMil } : null;
    }
    if (tag === 'R' && path.length >= 5) {
      const x = num(path[1]), yTop = num(path[2]), w = Math.abs(num(path[3])), h = Math.abs(num(path[4]));
      const angle = num(path[5], 0), rx = Math.max(0, num(path[6], 0));
      if (w <= 0 || h <= 0) return null;
      if (transform === IDENTITY_TRANSFORM && angle === 0) {
        return { kind: 'rect', xMil: x, yMil: yTop - h, widthMil: w, heightMil: h, cornerRadiusMil: rx, widthMilEdge: widthMil };
      }
      const corners = [
        transform(x, yTop),
        transform(x + w, yTop),
        transform(x + w, yTop - h),
        transform(x, yTop - h),
      ];
      return { kind: 'polyline', points: corners, closed: true, widthMil };
    }
    return null;
  }

  // Sequential vertex command stream: [x0, y0, "L", x1, y1, "ARC", deg, x2, y2, ...]
  if (typeof head !== 'number' && Number.isNaN(Number(head))) return null;
  if (path.length < 2) return null;
  const pts: Array<{ xMil: number; yMil: number }> = [];
  let cx = num(path[0]), cy = num(path[1]);
  pts.push(transform(cx, cy));
  let i = 2;
  let closed = false;
  while (i < path.length) {
    const cmd = typeof path[i] === 'string' ? (path[i] as string).toUpperCase() : 'L';
    if (cmd === 'L') {
      if (typeof path[i] === 'string') i++;
      if (i + 1 >= path.length || typeof path[i] !== 'number') return null;
      while (i + 1 < path.length && typeof path[i] === 'number') {
        cx = num(path[i]); cy = num(path[i + 1]);
        pts.push(transform(cx, cy));
        i += 2;
      }
    } else if (cmd === 'ARC' && i + 3 < path.length) {
      const sweepDeg = num(path[i + 1]);
      const ex = num(path[i + 2]), ey = num(path[i + 3]);
      i += 4;
      const dx = ex - cx, dy = ey - cy;
      const chord = Math.hypot(dx, dy);
      if (chord > 1e-4 && Math.abs(sweepDeg) > 1e-2 && Math.abs(sweepDeg) < 359.5) {
        const sweepRad = (sweepDeg * Math.PI) / 180;
        const absHalf = Math.abs(sweepRad) / 2;
        const sinHalf = Math.sin(absHalf);
        if (sinHalf > 1e-5) {
          const r = chord / (2 * sinHalf);
          const d = r * Math.cos(absHalf);
          const mx = (cx + ex) / 2, my = (cy + ey) / 2;
          const nx = -dy / chord, ny = dx / chord;
          const sign = sweepDeg > 0 ? 1 : -1;
          const ox = mx + sign * nx * d;
          const oy = my + sign * ny * d;
          const startAng = Math.atan2(cy - oy, cx - ox);
          const steps = Math.max(4, Math.min(18, Math.ceil(Math.abs(sweepDeg) / 15)));
          for (let s = 1; s < steps; s++) {
            const ang = startAng + (sweepRad * s) / steps;
            pts.push(transform(ox + r * Math.cos(ang), oy + r * Math.sin(ang)));
          }
        }
      }
      cx = ex; cy = ey;
      pts.push(transform(cx, cy));
    } else if (cmd === 'Z') {
      closed = true;
      i++;
    } else {
      i++;
    }
  }
  if (pts.length < 2) return null;
  if (!closed && pts.length >= 3) {
    const first = pts[0], last = pts[pts.length - 1];
    if (Math.hypot(first.xMil - last.xMil, first.yMil - last.yMil) <= 1.5) closed = true;
  }
  return { kind: 'polyline', points: pts, closed, widthMil };
}

function computeOutlineBounds(paths: PcbVectorPath[]): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const exp = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const p of paths) {
    if (p.kind === 'rect') {
      exp(p.xMil, p.yMil); exp(p.xMil + p.widthMil, p.yMil + p.heightMil);
    } else if (p.kind === 'circle') {
      exp(p.cxMil - p.radiusMil, p.cyMil - p.radiusMil);
      exp(p.cxMil + p.radiusMil, p.cyMil + p.radiusMil);
    } else {
      for (const pt of p.points) exp(pt.xMil, pt.yMil);
    }
  }
  return Number.isFinite(minX) && maxX > minX && maxY > minY ? { minX, minY, maxX, maxY } : undefined;
}

type Ring = NonNullable<PcbCopperAreaSummary['contoursMil']>[number];

function regionContours(raw: unknown, scale: number, stroke = 0): Ring[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return;
  const rings: Ring[] = [];
  for (const path of Array.isArray(raw[0]) ? raw : [raw]) {
    if (!Array.isArray(path) || path.some((v) => !Number.isFinite(v) && !['L', 'ARC', 'Z', 'R', 'CIRCLE'].includes(v))) return;
    const vec = tessellateEasyEdaPath(path, 0);
    if (!vec) return;
    const point = (x: number, y: number) => ({ xMil: x * scale, yMil: y * scale });
    if (stroke > 0) {
      // Solid thermal relief spokes in POURED. Preserve their round ends.
      if (vec.kind !== 'polyline' || vec.points.length !== 2) return;
      const [a, b] = vec.points;
      const angle = Math.atan2(b.yMil - a.yMil, b.xMil - a.xMil);
      const ring: Ring = [];
      for (const [end, center] of [b, a].entries()) {
        for (let i = 0; i <= 12; i++) {
          const theta = angle + (end - 0.5 + i / 12) * Math.PI;
          ring.push(point(center.xMil + stroke / 2 * Math.cos(theta), center.yMil + stroke / 2 * Math.sin(theta)));
        }
      }
      rings.push(ring);
    } else if (vec.kind === 'polyline') {
      if (vec.points.length < 3 || !vec.closed) return;
      rings.push(vec.points.map((pt) => point(pt.xMil, pt.yMil)));
    } else if (vec.kind === 'rect') {
      if (path[5] || vec.cornerRadiusMil) return;
      const { xMil: x, yMil: y, widthMil: w, heightMil: h } = vec;
      rings.push([point(x, y), point(x+w, y), point(x+w, y+h), point(x, y+h)]);
    } else {
      rings.push(Array.from({ length: 48 }, (_, i) => {
        const theta = Math.PI * i / 24;
        return point(vec.cxMil + vec.radiusMil * Math.cos(theta), vec.cyMil + vec.radiusMil * Math.sin(theta));
      }));
    }
  }
  return rings.length ? rings : undefined;
}

// POURED stores computed copper in 10 mil units. Only accept the conversion
// when the owner's bounds corroborate it. A design outline alone cannot prove coverage.
function computedPour(area: PcbCopperAreaSummary, fills: unknown): PcbCopperAreaSummary[] {
  const bounds = area.bboxMil;
  if (!bounds || !Array.isArray(fills) || !fills.length) return [area];
  const result: PcbCopperAreaSummary[] = [];
  for (const fill of fills) {
    if (!fill || (!fill.fill && !(fill.strokeWidth > 0))) return [area];
    const rings = regionContours(fill.path, 10, fill.fill ? 0 : fill.strokeWidth);
    if (!rings) return [area];
    const bboxMil = computeOutlineBounds(rings.map((points) => ({ kind: 'polyline', points })));
    if (!bboxMil || bboxMil.minX < bounds.minX - 1 || bboxMil.minY < bounds.minY - 1 ||
        bboxMil.maxX > bounds.maxX + 1 || bboxMil.maxY > bounds.maxY + 1) return [area];
    result.push({ id: area.id, net: area.net, layer: area.layer, pourType: 'poured', bboxMil, contoursMil: rings });
  }
  return result;
}

function plating(body: Record<string, unknown>): boolean | undefined {
  const flag = body.plated ?? body.isPlated;
  if (flag === false || flag === 0 || /^(false|0|NPTH)$/i.test(str(flag)) ||
      [body.viaType, body.padType, body.holeType].some(t => /^NPTH$/i.test(str(t)))) return false;
  if (flag === true || flag === 1 || /^(true|1|PTH)$/i.test(str(flag))) return true;
  return undefined;
}

function parsePadRecord(id: string, body: Record<string, unknown>): RawFootprintPad {
  const defaultPad = body.defaultPad && typeof body.defaultPad === 'object' ? (body.defaultPad as Record<string, unknown>) : undefined;
  const hole = body.hole && typeof body.hole === 'object' ? (body.hole as Record<string, unknown>) : undefined;
  const w = num(defaultPad?.width ?? body.width ?? body.sizeX);
  const padType = str(defaultPad?.padType ?? body.padType ?? body.shape).toUpperCase();
  const h = num(defaultPad?.height ?? body.height ?? body.sizeY, w || 30);
  const holeW = optNum(hole?.width ?? body.holeDiameter ?? body.drill);
  const holeH = optNum(hole?.height);
  const isSlot = str(hole?.holeType).toUpperCase() === 'SLOT' && holeW !== undefined && holeH !== undefined && holeW > 0 && holeH > 0;
  const padAngle = num(body.padAngle ?? body.angle ?? body.rotation, 0);
  return {
    id,
    ...(holeW && holeW > 0 ? { plated: plating(body) } : {}),
    num: str(body.num ?? body.number ?? body.padNumber),
    layerId: num(body.layerId ?? body.layer, 1),
    centerX: num(body.centerX ?? body.x),
    centerY: num(body.centerY ?? body.y),
    padAngle,
    widthMil: w > 0 ? w : 30,
    heightMil: h > 0 ? h : 30,
    shape: normalizePadShape(padType),
    ...([body.centerX ?? body.x, body.centerY ?? body.y, body.layerId ?? body.layer].some(v => optNum(v) === undefined) ||
      !(w > 0 && h > 0) || !/^(RECT|RECTANGLE|ELLIPSE|CIRCLE|OVAL|OBLONG|POLYGON)$/.test(padType) ||
      (padType !== 'CIRCLE' && !num(defaultPad?.height ?? body.height ?? body.sizeY)) ? { estimatedSize: true } : {}),
    ...(holeW !== undefined && holeW > 0 ? { drillMil: isSlot ? Math.min(holeW, holeH!) : holeW } : {}),
    ...(isSlot ? {
      slotLengthMil: Math.max(holeW!, holeH!),
      slotAngleDeg: padAngle + num(body.relativeAngle) + (holeH! > holeW! ? 90 : 0),
    } : {}),
  };
}

function circularCutouts(path: unknown[]) {
  const paths = Array.isArray(path[0]) ? path : [path];
  return paths.flatMap(p => Array.isArray(p) && p[0] === 'CIRCLE' && p.length === 4 &&
    p.slice(1).every(Number.isFinite) && p[3] > 0 ? [{ xMil: p[1], yMil: p[2], diameterMil: 2 * p[3] }] : []);
}

export function parsePcbRecordStream(text: string, source = 'PCB'): ParsedPcbData {
  const traceSegments: PcbTraceSegment[] = [], vias: PcbViaRecord[] = [], pads: PcbPadSummary[] = [];
  const copperAreas: PcbCopperAreaSummary[] = [], copperLayerIds = new Set<number>();
  const pours = new Map<string, PcbCopperAreaSummary>(), computed = new Map<string, unknown>();
  const outlinePaths: PcbVectorPath[] = [], silkscreenPaths: PcbSilkscreenPath[] = [];
  const warnings: string[] = [];

  const roundCutouts: NonNullable<ProjectSnapshot['pcbRoundCutouts']> = [];
  const footprintDefs = new Map<string, FootprintDef>();
  const rawComps = new Map<string, RawPcbComponent>();
  function recordMapping(map: Map<string, string>, key: string, net: string) {
    if (map.has(key) && map.get(key) !== net) {
      if (map.get(key)) warnings.push('PAD_NET_UNKNOWN: ' + key);
      map.set(key, '');
    } else map.set(key, net);
  }
  const padNetByCompAndPadId = new Map<string, string>();
  const padNetByCompAndPinNum = new Map<string, string>();
  let boardCount = 0;
  let curDocType = '';
  let curFp: FootprintDef | null = null;
  let reuseBlockCount = 0;

  let malformedRecordCount = 0;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const record = parseRecordLine(raw);
    if (!record) {
      malformedRecordCount++;
      warnings.push('PCB_RECORD_UNKNOWN: ' + (index + 1));
      if (raw.includes('DOCHEAD')) { curDocType = ''; curFp = null; }
      continue;
    }
    const {body, id} = record, type = record.type.toUpperCase();

    if (type === 'DOCHEAD') {
      curDocType = str(body.docType).toUpperCase();
      curFp = null;
      if (curDocType === 'PCB') boardCount++;
      else if (curDocType === 'FOOTPRINT') {
        const uuid = str(body.uuid);
        if (uuid) {
          curFp = { uuid, pads: [], polys: [], roundCutouts: [] };
          footprintDefs.set(uuid, curFp);
        }
      }
      continue;
    }

    if (curDocType === 'FOOTPRINT' && curFp) {
      if (type === 'ATTR' && (str(body.key) === 'Name' || str(body.key) === 'Footprint') && !curFp.name) {
        const val = str(body.value);
        if (val) curFp.name = val;
      } else if (type === 'PAD') {
        curFp.pads.push(parsePadRecord(id, body));
      } else if (type === 'FILL' && num(body.layerId) === 12 && !body.netName && !body.net && Array.isArray(body.path)) {
        // Unnetted all-layer circular cutouts are candidates, not electrical pads.
        curFp.roundCutouts.push(...circularCutouts(body.path));
      } else if (type === 'POLY') {
        const layerId = num(body.layerId ?? body.layer, 3);
        if (layerId === 3 || layerId === 4 || layerId === 13 || layerId === 48 || layerId === 49) {
          curFp.polys.push({ layerId, widthMil: Math.max(2, num(body.width, 5)), path: body.path });
        }
      }
      continue;
    }

    if (curDocType !== 'PCB') continue;

    if (type === 'ZONE' || type === 'COPPERAREA' ||
        (['ARC', 'POLY', 'REGION'].includes(type) && isCopperLayer(num(body.layerId ?? body.layer, 1)))) {
      warnings.push('PCB_COPPER_UNKNOWN: ' + id);
    }
    if (type === 'LINE' || type === 'TRACK') {
      if ([body.layerId ?? body.layer, body.startX ?? body.x1, body.startY ?? body.y1,
          body.endX ?? body.x2, body.endY ?? body.y2].some(v => optNum(v) === undefined)) warnings.push('PCB_TRACK_UNKNOWN: ' + id);
      const layer = num(body.layerId ?? body.layer, 1);
      if (isCopperLayer(layer)) {
        copperLayerIds.add(layer);
        const w = num(body.width ?? body.lineWidth ?? body.strokeWidth);
        const x1 = num(body.startX ?? body.x1), y1 = num(body.startY ?? body.y1);
        const x2 = num(body.endX ?? body.x2), y2 = num(body.endY ?? body.y2);
        if (x1 !== x2 || y1 !== y2) {
          traceSegments.push({ id: id || undefined, net: str(body.netName ?? body.net), layer, x1Mil: x1, y1Mil: y1, x2Mil: x2, y2Mil: y2, widthMil: w > 0 ? w : 10, ...(w > 0 ? {} : { estimatedSize: true }) });
        }
      }
    } else if (type === 'POLY') {
      const layerId = num(body.layerId ?? body.layer, 0);
      if (layerId === 11) {
        const vec = tessellateEasyEdaPath(body.path, Math.max(4, num(body.width, 8)));
        if (vec) outlinePaths.push(vec);
      }
    } else if (type === 'VIA') {
      const hole = num(body.holeDiameter ?? body.drill ?? (body.holeRadius ? num(body.holeRadius) * 2 : 0));
      const dia = num(body.viaDiameter ?? body.diameter ?? body.outerDiameter ?? (body.radius ? num(body.radius) * 2 : 0));
      const kind = str(body.viaType ?? body.holeType).toUpperCase();
      const span = body.layers ?? body.layerIds ?? [body.startLayerId ?? body.startLayer, body.endLayerId ?? body.endLayer];
      const layers = Array.isArray(span) ? span.map(optNum) : [];
      const explicit = ['layers', 'layerIds', 'startLayerId', 'startLayer', 'endLayerId', 'endLayer']
        .some(key => body[key] != null);
      const knownSpan = explicit && layers.length > 0 && layers.length <= 34 && layers.every((l): l is number => l !== undefined && isCopperLayer(l));
      const normal = ['NORMAL', 'THROUGH', 'PTH'].includes(kind);
      const plated = plating(body) ?? (normal && body.plated == null && body.isPlated == null ? true : undefined);
      if ([body.x ?? body.centerX, body.y ?? body.centerY].some(v => optNum(v) === undefined) ||
          (plated !== false && ((!normal || explicit) && !knownSpan))) warnings.push('PCB_VIA_UNKNOWN: ' + id);
      vias.push({
        plated, ...(knownSpan ? { layers } : {}), id: id || undefined, net: str(body.netName ?? body.net),
        xMil: num(body.x ?? body.centerX), yMil: num(body.y ?? body.centerY),
        holeDiameterMil: hole > 0 ? hole : 12, diameterMil: dia > 0 ? dia : 24,
        ...(dia > 0 && hole > 0 ? {} : { estimatedSize: true }),
      });
    } else if (type === 'PAD') {
      const parsed = parsePadRecord(id, body);
      if (parsed.layerId === 1 || parsed.layerId === 2) copperLayerIds.add(parsed.layerId);
      const des = str(body.designator ?? body.parentDesignator ?? '');
      pads.push({
        id: id || undefined,
        designator: des,
        pinNumber: parsed.num,
        ...(parsed.plated !== undefined ? { plated: parsed.plated } : {}),
        net: str(body.netName ?? body.net),
        layer: parsed.layerId,
        xMil: parsed.centerX,
        yMil: parsed.centerY,
        padWidthMil: parsed.widthMil,
        padHeightMil: parsed.heightMil,
        shape: parsed.shape,
        ...(parsed.estimatedSize ? { estimatedSize: true } : {}),
        rotationDeg: parsed.padAngle,
        ...(parsed.drillMil !== undefined ? { drillMil: parsed.drillMil } : {}),
        ...(parsed.slotLengthMil !== undefined ? { slotLengthMil: parsed.slotLengthMil, slotAngleDeg: parsed.slotAngleDeg } : {}),
        isMountingHole: !des && (parsed.layerId === 12 || (parsed.drillMil ?? 0) >= 60),
      });
    } else if (type === 'PAD_NET') {
      const rawNet = body.padNet ?? body.netName ?? body.net;
      let key: unknown;
      try { key = JSON.parse(id); } catch { key = null; }
      if (!Array.isArray(key) || key[0] !== 'PAD_NET' || !str(key[1]) || !str(key[2]) || !str(key[3]) ||
          (typeof rawNet !== 'string' && typeof rawNet !== 'number')) {
        malformedRecordCount++;
        warnings.push(`PAD_NET_UNKNOWN: ${source}:${index + 1}`);
        continue;
      }
      const net = str(rawNet);
      if (net) {
        recordMapping(padNetByCompAndPadId, `${str(key[1])}:${str(key[3])}`, net);
        recordMapping(padNetByCompAndPinNum, `${str(key[1])}#${str(key[2])}`, net);
      }
    } else if (type === 'POURED' && Array.isArray(body.pourFill)) {
      try {
        const key = JSON.parse(id);
        if (Array.isArray(key) && key[0] === 'POURED') computed.set(boardCount + ':' + key[1], body.pourFill);
      } catch { /* Unlinked cached fills are not independent copper primitives. */ }
    } else if (type === 'POUR' || type === 'FILL' || type === 'POURED') {
      const layer = num(body.layerId ?? body.layer, 1);
      if (type === 'FILL' && layer === 12 && !body.netName && !body.net && Array.isArray(body.path))
        roundCutouts.push(...circularCutouts(body.path));
      if (isCopperLayer(layer)) {
        copperLayerIds.add(layer);
        const paths = Array.isArray(body.path) && Array.isArray(body.path[0]) ? body.path : [body.path];
        const vectors = paths.map((path) => tessellateEasyEdaPath(path, 0)).filter((v): v is PcbVectorPath => !!v);
        const bboxMil = vectors.length === paths.length ? computeOutlineBounds(vectors) : undefined;
        const area: PcbCopperAreaSummary = {
          id: id || undefined, net: str(body.netName ?? body.net), layer, pourType: type.toLowerCase(),
          bboxMil, contoursMil: regionContours(body.path, 1), outlineOnly: type === 'POUR',
        };
        if (type === 'POUR' && id) pours.set(boardCount + ':' + id, area);
        else copperAreas.push(area);
      }
    } else if (type === 'COMPONENT' && id) {
      const layer = placementLayer(body.layerId ?? body.layer ?? body.side);
      const attrs = body.attrs && typeof body.attrs === 'object' ? (body.attrs as Record<string, unknown>) : undefined;
      const reuseBlock = attrs ? str(attrs['Reuse Block']) : '';
      if (reuseBlock) reuseBlockCount++;
      rawComps.set(id, {
        id,
        designator: str(body.designator || body.name || ''),
        uniqueId: str(attrs?.['Unique ID']),
        footprint: str(body.footprint || body.footprintName || ''),
        xMil: num(body.x),
        yMil: num(body.y),
        rotationDeg: num(body.angle ?? body.rotation, 0),
        layer,
        mirrored: layer === 2,
        ...(reuseBlock ? { reuseBlock } : {}),
      });
    } else if (type === 'ATTR') {
      const comp = rawComps.get(str(body.parentId)), key = str(body.key), val = str(body.value);
      if (comp && val) {
        if (key === 'Designator') comp.designator = val;
        if (key === 'Unique ID') comp.uniqueId = val;
        if (key === 'Footprint') comp.footprint = val;
      }
    }
  }

  for (const [key, area] of pours) copperAreas.push(...computedPour(area, computed.get(key)));

  // Transform every embedded component footprint into world PCB coordinates
  const components: PcbComponentPlacement[] = [];
  for (const comp of rawComps.values()) {
    if (!comp.designator) continue;
    const fpDef = footprintDefs.get(comp.footprint);
    const xf = makeComponentTransform(comp);

    if (fpDef) {
      for (const hole of fpDef.roundCutouts) {
        roundCutouts.push({ ...xf(hole.xMil, hole.yMil), diameterMil: hole.diameterMil });
      }
      for (const fpPad of fpDef.pads) {
        const pt = xf(fpPad.centerX, fpPad.centerY);
        const mappedLayer = fpPad.layerId === 12 ? 12 : comp.mirrored ? (fpPad.layerId === 1 ? 2 : 1) : fpPad.layerId;
        if (mappedLayer === 1 || mappedLayer === 2) copperLayerIds.add(mappedLayer);
        const byId = padNetByCompAndPadId.get(`${comp.id}:${fpPad.id}`);
        const byPin = padNetByCompAndPinNum.get(`${comp.id}#${fpPad.num}`);
        const conflict = byId !== undefined && byPin !== undefined && byId !== byPin;
        if (conflict) warnings.push('PAD_NET_UNKNOWN: ' + comp.id + ':' + fpPad.id);
        const net = conflict ? '' : byId ?? byPin ?? '';
        const padRot = comp.mirrored
          ? (comp.rotationDeg - fpPad.padAngle)
          : (comp.rotationDeg + fpPad.padAngle);
        pads.push({
          id: `${comp.id}:${fpPad.id}`,
          ...(comp.uniqueId ? { uniqueId: comp.uniqueId } : {}),
          designator: comp.designator,
          pinNumber: fpPad.num,
          ...(fpPad.plated !== undefined ? { plated: fpPad.plated } : {}),
          net,
          layer: mappedLayer,
          xMil: pt.xMil,
          yMil: pt.yMil,
          padWidthMil: fpPad.widthMil,
          padHeightMil: fpPad.heightMil,
          shape: fpPad.shape,
          ...(fpPad.estimatedSize ? { estimatedSize: true } : {}),
          rotationDeg: padRot,
          ...(fpPad.drillMil !== undefined ? { drillMil: fpPad.drillMil } : {}),
          ...(fpPad.slotLengthMil !== undefined ? {
            slotLengthMil: fpPad.slotLengthMil,
            slotAngleDeg: comp.rotationDeg + (comp.mirrored ? -1 : 1) * fpPad.slotAngleDeg!,
          } : {}),
        });
      }

      if (silkscreenPaths.length < MAX_SILKSCREEN_PATHS) {
        const hasSilk = fpDef.polys.some((p) => p.layerId === 3 || p.layerId === 4);
        const chosen = hasSilk
          ? fpDef.polys.filter((p) => p.layerId === 3 || p.layerId === 4)
          : fpDef.polys.filter((p) => p.layerId === 13 || p.layerId === 48);
        for (const poly of chosen) {
          if (silkscreenPaths.length >= MAX_SILKSCREEN_PATHS) break;
          const vec = tessellateEasyEdaPath(poly.path, poly.widthMil, xf);
          if (!vec) continue;
          const mappedLayer = comp.mirrored ? (poly.layerId === 3 ? 4 : poly.layerId === 4 ? 3 : poly.layerId) : poly.layerId;
          silkscreenPaths.push({ layer: mappedLayer, designator: comp.designator, path: vec });
        }
      }
    }

    components.push({
      designator: comp.designator,
      footprint: fpDef?.name || comp.footprint,
      xMil: comp.xMil,
      yMil: comp.yMil,
      rotationDeg: comp.rotationDeg,
      layer: comp.layer,
      mirrored: comp.mirrored,
    });
  }

  if (reuseBlockCount > 0) {
    warnings.push(`检测到 ${reuseBlockCount} 个层次化复用块 (Reuse Block) 实例，若离线网表存在缺漏请切换本机 lceda-pro 官方引擎复核。`);
  }

  const unnamed = rawComps.size - components.length;
  if (unnamed) warnings.push('PCB_UNNAMED_PLACEMENTS:' + unnamed);
  const boardOutlineMil = computeOutlineBounds(outlinePaths);

  return {
    boardCount, malformedRecordCount,
    roundCutouts,
    traceSegments,
    vias,
    pads,
    copperAreas,
    components,
    copperLayerIds,
    outlinePaths,
    silkscreenPaths,
    ...(boardOutlineMil ? { boardOutlineMil } : {}),
    warnings,
  };
}

function buildPcbRoutingSummary(pcb: ParsedPcbData): ProjectSnapshot['pcbRouting'] {
  const netMap = new Map<string, PcbNetTraceSummary>();
  for (const s of pcb.traceSegments) {
    const net = s.net || '(unassigned)', len = Math.hypot(s.x2Mil - s.x1Mil, s.y2Mil - s.y1Mil);
    const cur = netMap.get(net) ?? { net, segmentCount: 0, totalLengthMil: 0, minWidthMil: Infinity, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 };
    cur.segmentCount++; cur.totalLengthMil += len;
    if (s.widthMil < cur.minWidthMil) cur.minWidthMil = s.widthMil;
    if (s.widthMil < 12) cur.narrowLengthMil += len;
    if (s.widthMil < 8) cur.sub8MilLengthMil = (cur.sub8MilLengthMil ?? 0) + len;
    if (s.widthMil < 5) cur.sub5MilLengthMil += len;
    if (s.widthMil < 3.5) cur.sub3p5MilLengthMil += len;
    netMap.set(net, cur);
  }
  const hasInner = [...pcb.copperLayerIds].some((id) => id >= 15 && id <= 46);
  const r1 = (n: number) => Number(n.toFixed(1));
  return {
    hasRouting: pcb.traceSegments.length > 0 || pcb.vias.length > 0,
    copperLayerCount: hasInner ? Math.max(4, pcb.copperLayerIds.size) : 2,
    totalTraceSegments: pcb.traceSegments.length, totalVias: pcb.vias.length,
    netTraces: [...netMap.values()].map((e) => ({
      ...e, totalLengthMil: r1(e.totalLengthMil), minWidthMil: Number((Number.isFinite(e.minWidthMil) ? e.minWidthMil : 0).toFixed(2)),
      narrowLengthMil: r1(e.narrowLengthMil), sub8MilLengthMil: r1(e.sub8MilLengthMil ?? 0), sub5MilLengthMil: r1(e.sub5MilLengthMil), sub3p5MilLengthMil: r1(e.sub3p5MilLengthMil),
    })),
    ...summarizeViaIssues(pcb.vias),
  };
}

function mergeSchematicResults(results: Epro2SchematicParseResult[]): Epro2SchematicParseResult {
  const components: ProjectComponent[] = [], warnings: string[] = [];
  const uncertainDes = new Set<string>(), uncertainPins = new Set<string>();
  let pageCount = 0, totalWireSegments = 0, malformedRecordCount = 0;
  for (const r of results) {
    pageCount += r.pageCount; totalWireSegments += r.totalWireSegments; malformedRecordCount += r.malformedRecordCount;
    warnings.push(...r.warnings); components.push(...r.components);
    for (const d of r.uncertainDesignators ?? []) uncertainDes.add(d);
    for (const k of r.uncertainPinKeys ?? []) uncertainPins.add(k);
  }
  return {
    archiveRecognized: results.some((r) => r.archiveRecognized), schematicAvailable: pageCount > 0, pageCount, components,
    nets: results.flatMap(r => r.nets),
    totalWireSegments, malformedRecordCount, warnings,
    ...(uncertainDes.size ? { uncertainDesignators: [...uncertainDes] } : {}),
    ...(uncertainPins.size ? { uncertainPinKeys: [...uncertainPins] } : {}),
  };
}

function mergePcbResults(results: ParsedPcbData[]): ParsedPcbData {
  const merged: ParsedPcbData = {
    malformedRecordCount: 0, boardCount: 0, traceSegments: [], vias: [], pads: [], copperAreas: [], components: [],
    copperLayerIds: new Set(), outlinePaths: [], silkscreenPaths: [], warnings: [],
  };
  for (const r of results) {
    merged.malformedRecordCount += r.malformedRecordCount;
    merged.boardCount += r.boardCount;
    merged.traceSegments.push(...r.traceSegments);
    merged.vias.push(...r.vias);
    merged.pads.push(...r.pads);
    if (r.roundCutouts?.length) (merged.roundCutouts ??= []).push(...r.roundCutouts);
    merged.copperAreas.push(...r.copperAreas);
    merged.components.push(...r.components);
    merged.outlinePaths.push(...r.outlinePaths);
    for (const sp of r.silkscreenPaths) {
      if (merged.silkscreenPaths.length >= MAX_SILKSCREEN_PATHS) break;
      merged.silkscreenPaths.push(sp);
    }
    merged.warnings.push(...r.warnings);
    for (const l of r.copperLayerIds) merged.copperLayerIds.add(l);
  }
  merged.boardOutlineMil = computeOutlineBounds(merged.outlinePaths);
  return merged;
}

export function collectOfflineSnapshotFromProject(inputPath: string): ProjectSnapshot {
  const abs = resolve(inputPath.trim());
  if (!existsSync(abs)) throw new Error(`工程路径不存在: ${abs}`);
  const st = statSync(abs);
  const projectName = basename(abs);
  let sourceFormat: 'epro2' | 'eprj3' = 'eprj3';
  const sources: BoardSource[] = [];
  const attachments: string[] = [];
  let remainingBytes = MAX_EPRO2_ARCHIVE_BYTES;
  const loadFile = (name: string) => {
    if (statSync(name).size > remainingBytes) throw new Error('OFFLINE_SOURCE_BYTE_LIMIT');
    const data = readFileSync(name);
    remainingBytes -= data.length;
    if (remainingBytes < 0) throw new Error('OFFLINE_SOURCE_BYTE_LIMIT');
    sources.push({name, text: data.toString('utf8')});
  };
  let packages = [{path: [] as string[], files: sources}];

  const discoveryWarnings: string[] = [];
  if (st.isDirectory() || extname(abs).toLowerCase() === '.eprj3') {
    const {rootDir, eprj3File} = selectManifest(abs, discoveryWarnings);
    if (eprj3File) loadFile(eprj3File);
    for (const f of collectFilesByExt(rootDir, ['.esch2', '.epcb2', '.csv', '.xlsx', '.xls', '.pos'], discoveryWarnings)) {
      if (externalTable.test(f)) attachments.push(relative(rootDir, f));
      else loadFile(f);
    }
  } else {
    const ext = extname(abs).toLowerCase();
    if (ext === '.esch2' || ext === '.epcb2') loadFile(abs);
    else if (ext === '.epro2' || ext === '.epro' || ext === '.zip') {
      sourceFormat = 'epro2';
      if (st.size > MAX_EPRO2_ARCHIVE_BYTES) throw new Error('EPRO2_ARCHIVE_SIZE_INVALID');
      packages = archivePackages(readFileSync(abs), /(?:\.(?:eprj3|epru|esch2?|epcb2?|esym|efoo)|(?:^|\/)project2?\.json)$/i, name => { if (externalTable.test(name)) attachments.push(name); });
      // A wrapper manifest alone is not a board and cannot name an inner project.
      const documents = packages.filter(pkg => pkg.files.some(f => /\.(epru|esch2?|epcb2?)$/i.test(f.name)));
      if (documents.length) packages = documents;
      if (!packages.length) packages.push({path: [], files: []});
    } else throw new Error(`离线解析暂不支持该文件格式: ${basename(abs)}`);
  }

  const malformedLocations = new Map<string[], Set<string>>();
  const groups = packages.flatMap(({path, files}) => {
    let name = path.at(-1) || projectName;
    let profile: ProjectProfile | undefined;
    const failures: string[] = [];
    malformedLocations.set(path, new Set());
    let badSch = false, badPcb = false;
    let declaredPages = 0, declaredBoards = 0, pages = 0, boards = 0;
    const missing: string[] = [];
    const modern: BoardSource[] = [], legacyFiles: BoardSource[] = [];
    for (const file of files) {
      if (/\.eprj3$|(?:^|\/)project2\.json$/i.test(file.name)) {
        try {
          const meta = JSON.parse(file.text);
          if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error();
          name = str(meta.name || meta.title) || name;
          profile = meta.profile;
          // A project profile can retain boards from earlier revisions. Never
          // add their page and PCB counts to the selected board's coverage.
          const multipleOwners = Object.keys(profile?.boards ?? {}).length > 1;
          const sheetCount = Object.keys(meta.profile?.sheets ?? {}).length;
          const pcbCount = Object.keys(meta.profile?.pcbs ?? {}).length;
          declaredPages = Math.max(declaredPages, multipleOwners ? Math.min(1, sheetCount) : sheetCount,
            meta.default_sheet ? 1 : 0);
          declaredBoards = Math.max(declaredBoards, multipleOwners ? Math.min(1, pcbCount) : pcbCount,
            Number.isSafeInteger(meta.pcb_count) ? meta.pcb_count : 0);
        } catch {
          if (sourceFormat === 'eprj3') discoveryWarnings.push('EPRJ3_INVALID_MANIFEST');
          failures.push(file.name + ':1');
          badSch = badPcb = true;
        }
      } else if (/\.(epru|esch2|epcb2)$/i.test(file.name)) {
        // Count before partitioning. Shared library records may be copied to several boards.
        const lines = file.text.split(/\r?\n/);
        if (!file.text.trim()) {
          missing.push('EMPTY_DOCUMENT: ' + file.name);
          badSch ||= !/\.epcb2$/i.test(file.name);
          badPcb ||= !/\.esch2$/i.test(file.name);
        }
        let lostDocument = false;
        for (const [i,line] of lines.entries()) {
          if (!line.trim()) continue;
          const parsed = parseRecordLine(line);
          if (parsed) {
            if (parsed.type === 'DOCHEAD') {
              lostDocument = false;
              const type = str(parsed.body.docType).toUpperCase();
              if (type === 'SCH_PAGE') pages++;
              if (type === 'PCB') boards++;
            }
            if (lostDocument) lines[i] = '';
            continue;
          }
          failures.push(file.name + ':' + (i + 1));
          badSch ||= !/\.epcb2$/i.test(file.name);
          badPcb ||= !/\.esch2$/i.test(file.name);
          lostDocument ||= line.includes('DOCHEAD');
          lines[i] = '';
        }
        modern.push({name: file.name, text: lines.join('\n')});
      } else legacyFiles.push(file);
    }
    // An actual page file counts even without a manifest (including a zero-byte file).
    declaredPages = Math.max(declaredPages, modern.filter(f => /\.esch2$/i.test(f.name)).length);
    declaredBoards = Math.max(declaredBoards, modern.filter(f => /\.epcb2$/i.test(f.name)).length);
    if (pages < declaredPages && !legacyFiles.some(f => /\.esch$/i.test(f.name))) {
      badSch = true;
      missing.push(`MISSING_SCH_PAGE: ${pages}/${declaredPages} in ${name}`);
    }
    if (boards < declaredBoards && !legacyFiles.some(f => /\.epcb$/i.test(f.name))) {
      badPcb = true;
      missing.push(`MISSING_PCB: ${boards}/${declaredBoards} in ${name}`);
    }
    const scopes = modern.length ? partitionBoardSources(modern, profile) : [];
    const hasLegacyDocs = legacyFiles.some(f => /\.(esch|epcb)$/i.test(f.name));
    const active = new Set<string>();
    if (hasLegacyDocs) for (const scope of scopes) for (const source of scope.sources) {
      let doc = '';
      for (const line of source.text.split(/\r?\n/)) {
        const r = parseRecordLine(line);
        if (r?.type === 'DOCHEAD') doc = str(r.body.docType).toUpperCase();
        else if (r && !['META', 'CANVAS', 'DELETE_DOC', 'TOMBSTONE'].includes(r.type)) active.add(doc);
      }
    }
    const legacySources = legacyFiles.filter(f =>
      !(/\.esch$/i.test(f.name) && active.has('SCH_PAGE')) && !(/\.epcb$/i.test(f.name) && active.has('PCB')));
    const useLegacy = !modern.length || legacySources.some(f => /\.(esch|epcb)$/i.test(f.name));
    const older = useLegacy ? partitionLegacySources(legacySources) : [];
    if (older.length && scopes.length && (scopes.length > 1 || older.length > 1))
      throw new Error('BOARD_SCOPE_AMBIGUOUS: mixed archive generations');
    const targets = scopes.length ? scopes : older;
    return targets.map(group => ({group, legacy: scopes.length ? older[0]?.sources : group.sources,
      modern: !!scopes.length, name, path, single: targets.length === 1, failures, missing, declaredPages, declaredBoards, badSch, badPcb}));
  });
  const snapshots = groups.map(({group, legacy, modern, name, path, single, failures, missing, declaredPages, declaredBoards, badSch, badPcb}) => {
    let projectName = name;
    const schResults: Epro2SchematicParseResult[] = [], pcbResults: ParsedPcbData[] = [];
    let unannotatedComponents: UnannotatedSourceComponent[] = [];
    if (legacy) {
      const v1 = parseEpro1Archive(legacy, tessellateEasyEdaPath);
      if (v1.malformedRecordCount) {
        for (const w of v1.warnings.filter(w => w.startsWith('EPRO1_RECORD_UNKNOWN'))) {
          badSch ||= !/\.(epcb|efoo):\d+$/i.test(w);
          badPcb ||= !/\.(esch|esym):\d+$/i.test(w);
        }
      }
      if (v1.projectName && single && !modern) projectName = v1.projectName;
      schResults.push({
        archiveRecognized: true,
        schematicAvailable: v1.schematicAvailable,
        pageCount: v1.pageCount,
        components: v1.components,
        nets: v1.nets,
        totalWireSegments: v1.totalWireSegments,
        malformedRecordCount: v1.malformedRecordCount,
        warnings: v1.warnings,
        uncertainDesignators: v1.uncertainDesignators,
        uncertainPinKeys: v1.uncertainPinKeys,
      });
      if (v1.pcbBoardCount > 0 || v1.pcbComponents.length > 0 || v1.pads.length > 0) {
        pcbResults.push({
          malformedRecordCount: 0, boardCount: Math.max(1, v1.pcbBoardCount),
          traceSegments: v1.traceSegments,
          vias: v1.vias,
          pads: v1.pads,
          copperAreas: v1.copperAreas,
          components: v1.pcbComponents,
          copperLayerIds: v1.copperLayerIds,
          outlinePaths: v1.outlinePaths,
          silkscreenPaths: v1.silkscreenPaths,
          boardOutlineMil: computeOutlineBounds(v1.outlinePaths),
          warnings: [],
        });
      }
    }
    if (modern) {
      const needSch = !legacy?.some(f => /\.esch$/i.test(f.name));
      const needPcb = !legacy?.some(f => /\.epcb$/i.test(f.name));
      const registry = new BoardNets();
      let pageOffset = 0;
      const modernResults: Epro2SchematicParseResult[] = [];
      for (const {name, text} of group.sources) {
        if (needSch && !/\.epcb2$/i.test(name)) {
          const result = parseEpro2SchematicRecordStream(text, pageOffset, registry);
          modernResults.push(result);
          pageOffset += result.pageCount;
        }
        if (needPcb && !/\.esch2$/i.test(name)) pcbResults.push(parsePcbRecordStream(text, name));
      }
      if (modernResults.length) schResults.push({...mergeSchematicResults(modernResults), nets: registry.finish()});
      if (sourceFormat === 'eprj3') {
        const files = group.sources.map(f => f.name).filter(n => /\.esch2$/i.test(n));
        if (files.length) unannotatedComponents = scanUnannotatedComponentsFromEsch2(files);
      }
    }
    const snapshot = offlineSnapshot(projectName, sourceFormat, abs, schResults, pcbResults, unannotatedComponents);
    const warnings = [...discoveryWarnings, ...missing, ...failures.map(location => 'EPRO2_RECORD_UNKNOWN: ' + location)];
    if (failures.length) warnings.push('EPRO2_RECORDS_SKIPPED:' + failures.length);
    if (warnings.length) (snapshot.offlineCoverageWarnings ??= []).push(...warnings);
    snapshot.malformedRecordCount = failures.length + pcbResults.reduce((sum,r) => sum + r.malformedRecordCount, 0) + schResults.reduce((sum,r) => sum + r.malformedRecordCount, 0);
    for (const w of snapshot.offlineCoverageWarnings ?? []) {
      if (/^EPRO[12]_RECORD_UNKNOWN: |^PAD_NET_UNKNOWN: .*:\d+$/.test(w)) malformedLocations.get(path)!.add(w);
    }
    if (badSch || discoveryWarnings.length || snapshot.offlineCoverageWarnings?.some(w => w.startsWith('EPRO2_HIERARCHY_UNKNOWN'))) {
      snapshot.schDocumentState = 'unknown';
      if (single) snapshot.coverage!.pagesTotal = Math.max(snapshot.coverage!.pagesTotal, declaredPages);
      snapshot.coverage!.pagesScanned = 0;
    }
    if (badPcb || discoveryWarnings.length || pcbResults.some(r => r.malformedRecordCount > 0)) {
      if (single) snapshot.coverage!.boardsTotal = Math.max(snapshot.coverage!.boardsTotal, declaredBoards);
      snapshot.pcbDrcState = 'unknown';
      snapshot.coverage!.boardsScanned = 0;
    }
    if (!group.sources.length && !declaredBoards && !declaredPages) {
      snapshot.schDocumentState = 'unknown';
      (snapshot.offlineCoverageWarnings ??= []).push('EPRO2_NO_EPRU_DOCUMENT');
    }
    if (groups.length > 1) {
      snapshot.boardId = packages.length > 1 ? JSON.stringify([path, group.id]) : group.id;
      snapshot.boardName = group.name || projectName;
    }
    if ('uncertain' in group && group.uncertain) {
      (snapshot.offlineCoverageWarnings ??= []).push('BOARD_SCOPE_UNKNOWN: ' + group.name);
      snapshot.schDocumentState = 'unknown';
    }
    if (attachments.length) snapshot.externalTables = externalTables(attachments);
    return snapshot;
  });
  if (snapshots.length === 1) return snapshots[0]!;
  const combined = combineBoardSnapshots(snapshots);
  if (attachments.length) combined.externalTables = externalTables(attachments);
  // A corrupt source may affect every board in a package. Count each original line once.
  combined.malformedRecordCount = [...malformedLocations.values()].reduce((sum, locations) => sum + locations.size, 0);
  return combined;
}

function offlineSnapshot(projectName: string, sourceFormat: 'eprj3' | 'epro2', abs: string,
  schResults: Epro2SchematicParseResult[], pcbResults: ParsedPcbData[], unannotatedComponents: UnannotatedSourceComponent[]): ProjectSnapshot {
  const sch = mergeSchematicResults(schResults), pcb = mergePcbResults(pcbResults), pcbRouting = buildPcbRoutingSummary(pcb);
  const hasPcbLayout = pcb.traceSegments.length > 0 || pcb.vias.length > 0 || pcb.pads.length > 0 || pcb.components.length > 0 || pcb.outlinePaths.length > 0;
  const boards = Math.max(pcb.boardCount, hasPcbLayout ? 1 : 0);
  const offlineCoverageWarnings = [...sch.warnings, ...pcb.warnings];

  return enrichMigratedSnapshot({
    projectName, capturedAt: new Date().toISOString(), netlistSource: 'epro2_schema',
    schDocumentState: sch.schematicAvailable ? 'available' : 'not_available',
    sourceProvenance: { format: sourceFormat, sourcePath: abs, trusted: true },
    components: sch.components, nets: sch.nets,
    nativeDrcExecuted: false, schDrcPassed: false, schDrcStrictPassed: false, schDrcDegraded: true, schDrcItems: [],
    pcbDrcState: hasPcbLayout ? 'skipped' : 'empty', pcbDrcItems: [],
    pcbRouting, pcbStackup: { layerCount: pcbRouting?.copperLayerCount ?? 2 },
    ...(pcb.traceSegments.length ? { pcbTraceSegments: pcb.traceSegments } : {}),
    ...(hasPcbLayout ? { pcbVias: pcb.vias } : {}),
    ...(pcb.roundCutouts?.length ? { pcbRoundCutouts: pcb.roundCutouts } : {}),
    ...(pcb.pads.length ? { pcbPads: pcb.pads } : {}),
    ...(hasPcbLayout ? { pcbCopperAreas: pcb.copperAreas } : {}),
    ...(pcb.components.length ? { pcbComponents: pcb.components } : {}),
    ...(pcb.boardOutlineMil ? { pcbBoardOutlineMil: pcb.boardOutlineMil } : {}),
    ...(pcb.outlinePaths.length ? { pcbOutlinePaths: pcb.outlinePaths } : {}),
    ...(pcb.silkscreenPaths.length ? { pcbSilkscreenPaths: pcb.silkscreenPaths } : {}),
    ...(offlineCoverageWarnings.length ? { offlineCoverageWarnings } : {}),
    ...(sch.uncertainDesignators?.length ? { uncertainDesignators: sch.uncertainDesignators } : {}),
    ...(sch.uncertainPinKeys?.length ? { uncertainPinKeys: sch.uncertainPinKeys } : {}),
    schRouting: { totalWireSegments: sch.totalWireSegments, danglingWireEndpoints: [], detachedNetLabels: [] },
    unannotatedFromSource: unannotatedComponents.map((c) => `${c.designator}[${c.partId}]`),
    unannotatedSourceComponents: unannotatedComponents,
    coverage: { boardsTotal: boards, boardsScanned: boards, pagesTotal: sch.pageCount, pagesScanned: sch.pageCount },
  } as ProjectSnapshot);
}
