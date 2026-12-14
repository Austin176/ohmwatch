// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { parseEpro2SchematicRecordStream, readZipEntry, zipEntries, type Epro2SchematicParseResult } from './epro2Schema.ts';
import { parseEpro1Archive } from './epro1Parser.ts';
import { scanUnannotatedComponentsFromEsch2, type UnannotatedSourceComponent } from './eprj3Loader.ts';
import type {
  PcbComponentPlacement, PcbCopperAreaSummary, PcbNetTraceSummary, PcbPadSummary,
  PcbSilkscreenPath, PcbTraceSegment, PcbVectorPath, PcbViaIssueSummary, PcbViaRecord,
  ProjectComponent, ProjectNet, ProjectSnapshot,
} from './lcedaCollector.ts';

const EXCLUDED_DIRS = new Set(['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak', '__macosx']);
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

function collectFilesRecursive(dir: string, exts: string[], depth = 0): string[] {
  if (!existsSync(dir) || depth > 8) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!EXCLUDED_DIRS.has(ent.name.toLowerCase())) out.push(...collectFilesRecursive(full, exts, depth + 1));
    } else if (exts.some((ext) => ent.name.toLowerCase().endsWith(ext))) out.push(full);
  }
  return out;
}

interface RawFootprintPad {
  id: string;
  num: string;
  layerId: number;
  centerX: number;
  centerY: number;
  padAngle: number;
  widthMil: number;
  heightMil: number;
  shape: PcbPadSummary['shape'];
  drillMil?: number;
  slotLengthMil?: number;
}

interface RawFootprintPoly {
  layerId: number;
  widthMil: number;
  path: unknown;
}

interface FootprintDef {
  uuid: string;
  name?: string;
  pads: RawFootprintPad[];
  polys: RawFootprintPoly[];
}

interface RawPcbComponent {
  id: string;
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
  boardCount: number;
  traceSegments: PcbTraceSegment[];
  vias: PcbViaRecord[];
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
    const mx = comp.mirrored ? -lx : lx;
    return {
      xMil: comp.xMil + mx * cos - ly * sin,
      yMil: comp.yMil + mx * sin + ly * cos,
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
      i++;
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

function parsePadRecord(id: string, body: Record<string, unknown>): RawFootprintPad {
  const defaultPad = body.defaultPad && typeof body.defaultPad === 'object' ? (body.defaultPad as Record<string, unknown>) : undefined;
  const hole = body.hole && typeof body.hole === 'object' ? (body.hole as Record<string, unknown>) : undefined;
  const w = num(defaultPad?.width ?? body.width ?? body.sizeX, 30);
  const h = num(defaultPad?.height ?? body.height ?? body.sizeY, w);
  const holeW = optNum(hole?.width ?? body.holeDiameter ?? body.drill);
  const holeH = optNum(hole?.height);
  const isSlot = str(hole?.holeType).toUpperCase() === 'SLOT' && holeW !== undefined && holeH !== undefined && holeW > 0 && holeH > 0;
  return {
    id,
    num: str(body.num ?? body.number ?? body.padNumber),
    layerId: num(body.layerId ?? body.layer, 1),
    centerX: num(body.centerX ?? body.x),
    centerY: num(body.centerY ?? body.y),
    padAngle: num(body.padAngle ?? body.angle ?? body.rotation, 0),
    widthMil: w > 0 ? w : 30,
    heightMil: h > 0 ? h : 30,
    shape: normalizePadShape(defaultPad?.padType ?? body.padType ?? body.shape),
    ...(holeW !== undefined && holeW > 0 ? { drillMil: isSlot ? Math.min(holeW, holeH!) : holeW } : {}),
    ...(isSlot ? { slotLengthMil: Math.max(holeW!, holeH!) } : {}),
  };
}

export function parsePcbRecordStream(text: string): ParsedPcbData {
  const traceSegments: PcbTraceSegment[] = [], vias: PcbViaRecord[] = [], pads: PcbPadSummary[] = [];
  const copperAreas: PcbCopperAreaSummary[] = [], copperLayerIds = new Set<number>();
  const outlinePaths: PcbVectorPath[] = [], silkscreenPaths: PcbSilkscreenPath[] = [];
  const warnings: string[] = [];

  const footprintDefs = new Map<string, FootprintDef>();
  const rawComps = new Map<string, RawPcbComponent>();
  const padNetByCompAndPadId = new Map<string, string>();
  const padNetByCompAndPinNum = new Map<string, string>();
  let boardCount = 0;
  let curDocType = '';
  let curFp: FootprintDef | null = null;
  let reuseBlockCount = 0;

  for (const raw of text.split(/\r?\n/)) {
    const sep = raw.indexOf('||');
    if (sep === -1) continue;
    let bodyStr = raw.slice(sep + 2).trim();
    if (bodyStr.endsWith('|')) bodyStr = bodyStr.slice(0, -1);
    let head: { type?: string; id?: string }, body: Record<string, unknown>;
    try { head = JSON.parse(raw.slice(0, sep)); body = JSON.parse(bodyStr); } catch { continue; }
    const type = str(head.type).toUpperCase(), id = str(head.id);

    if (type === 'DOCHEAD') {
      curDocType = str(body.docType).toUpperCase();
      curFp = null;
      if (curDocType === 'PCB') boardCount++;
      else if (curDocType === 'FOOTPRINT') {
        const uuid = str(body.uuid);
        if (uuid) {
          curFp = { uuid, pads: [], polys: [] };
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
      } else if (type === 'POLY') {
        const layerId = num(body.layerId ?? body.layer, 3);
        if (layerId === 3 || layerId === 4 || layerId === 13 || layerId === 48 || layerId === 49) {
          curFp.polys.push({ layerId, widthMil: Math.max(2, num(body.width, 5)), path: body.path });
        }
      }
      continue;
    }

    if (curDocType !== 'PCB') continue;

    if (type === 'LINE' || type === 'TRACK') {
      const layer = num(body.layerId ?? body.layer, 1);
      if (isCopperLayer(layer)) {
        copperLayerIds.add(layer);
        const w = num(body.width ?? body.lineWidth ?? body.strokeWidth, 10);
        const x1 = num(body.startX ?? body.x1), y1 = num(body.startY ?? body.y1);
        const x2 = num(body.endX ?? body.x2), y2 = num(body.endY ?? body.y2);
        if (x1 !== x2 || y1 !== y2) {
          traceSegments.push({ id: id || undefined, net: str(body.netName ?? body.net), layer, x1Mil: x1, y1Mil: y1, x2Mil: x2, y2Mil: y2, widthMil: w > 0 ? w : 10 });
        }
      }
    } else if (type === 'POLY') {
      const layerId = num(body.layerId ?? body.layer, 0);
      if (layerId === 11) {
        const vec = tessellateEasyEdaPath(body.path, Math.max(4, num(body.width, 8)));
        if (vec) outlinePaths.push(vec);
      }
    } else if (type === 'VIA') {
      const hole = num(body.holeDiameter ?? body.drill ?? (body.holeRadius ? num(body.holeRadius) * 2 : 12), 12);
      const dia = num(body.diameter ?? body.outerDiameter ?? (body.radius ? num(body.radius) * 2 : 24), 24);
      vias.push({ id: id || undefined, net: str(body.netName ?? body.net), xMil: num(body.x ?? body.centerX), yMil: num(body.y ?? body.centerY), holeDiameterMil: hole > 0 ? hole : 12, diameterMil: dia > 0 ? dia : 24 });
    } else if (type === 'PAD') {
      const parsed = parsePadRecord(id, body);
      if (parsed.layerId === 1 || parsed.layerId === 2) copperLayerIds.add(parsed.layerId);
      const des = str(body.designator ?? body.parentDesignator ?? '');
      pads.push({
        id: id || undefined,
        designator: des,
        pinNumber: parsed.num,
        net: str(body.netName ?? body.net),
        layer: parsed.layerId,
        xMil: parsed.centerX,
        yMil: parsed.centerY,
        padWidthMil: parsed.widthMil,
        padHeightMil: parsed.heightMil,
        shape: parsed.shape,
        rotationDeg: parsed.padAngle,
        ...(parsed.drillMil !== undefined ? { drillMil: parsed.drillMil } : {}),
        ...(parsed.slotLengthMil !== undefined ? { slotLengthMil: parsed.slotLengthMil } : {}),
        isMountingHole: !des && (parsed.layerId === 12 || (parsed.drillMil ?? 0) >= 60),
      });
    } else if (type === 'PAD_NET') {
      const net = str(body.padNet ?? body.netName ?? body.net);
      if (net && id.startsWith('[')) {
        try {
          const key = JSON.parse(id) as unknown[];
          if (Array.isArray(key) && key.length >= 4) {
            const compId = str(key[1]), pinNum = str(key[2]), padId = str(key[3]);
            if (compId && padId) padNetByCompAndPadId.set(`${compId}:${padId}`, net);
            if (compId && pinNum) padNetByCompAndPinNum.set(`${compId}#${pinNum}`, net);
          }
        } catch { /* skip malformed PAD_NET key */ }
      }
    } else if (type === 'POUR' || type === 'POURED' || type === 'FILL') {
      const layer = num(body.layerId ?? body.layer, 1);
      if (isCopperLayer(layer)) {
        copperLayerIds.add(layer);
        copperAreas.push({ id: id || undefined, net: str(body.netName ?? body.net), layer, pourType: type.toLowerCase() });
      }
    } else if (type === 'COMPONENT' && id) {
      const layer = num(body.layerId ?? body.layer, 1);
      const attrs = body.attrs && typeof body.attrs === 'object' ? (body.attrs as Record<string, unknown>) : undefined;
      const reuseBlock = attrs ? str(attrs['Reuse Block']) : '';
      if (reuseBlock) reuseBlockCount++;
      rawComps.set(id, {
        id,
        designator: str(body.designator || body.name || ''),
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
        if (key === 'Footprint') comp.footprint = val;
      }
    }
  }

  // Transform every embedded component footprint into world PCB coordinates
  const components: PcbComponentPlacement[] = [];
  for (const comp of rawComps.values()) {
    if (!comp.designator) continue;
    const fpDef = footprintDefs.get(comp.footprint);
    const xf = makeComponentTransform(comp);

    if (fpDef) {
      for (const fpPad of fpDef.pads) {
        const pt = xf(fpPad.centerX, fpPad.centerY);
        const mappedLayer = fpPad.layerId === 12 ? 12 : comp.mirrored ? (fpPad.layerId === 1 ? 2 : 1) : fpPad.layerId;
        if (mappedLayer === 1 || mappedLayer === 2) copperLayerIds.add(mappedLayer);
        const net =
          padNetByCompAndPadId.get(`${comp.id}:${fpPad.id}`) ??
          padNetByCompAndPinNum.get(`${comp.id}#${fpPad.num}`) ??
          '';
        const padRot = comp.mirrored
          ? (comp.rotationDeg - fpPad.padAngle)
          : (comp.rotationDeg + fpPad.padAngle);
        pads.push({
          id: `${comp.id}:${fpPad.id}`,
          designator: comp.designator,
          pinNumber: fpPad.num,
          net,
          layer: mappedLayer,
          xMil: pt.xMil,
          yMil: pt.yMil,
          padWidthMil: fpPad.widthMil,
          padHeightMil: fpPad.heightMil,
          shape: fpPad.shape,
          rotationDeg: padRot,
          ...(fpPad.drillMil !== undefined ? { drillMil: fpPad.drillMil } : {}),
          ...(fpPad.slotLengthMil !== undefined ? { slotLengthMil: fpPad.slotLengthMil } : {}),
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

  const boardOutlineMil = computeOutlineBounds(outlinePaths);

  return {
    boardCount,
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
    if (s.widthMil < 10) cur.narrowLengthMil += len;
    if (s.widthMil < 8) cur.sub8MilLengthMil = (cur.sub8MilLengthMil ?? 0) + len;
    if (s.widthMil < 5) cur.sub5MilLengthMil += len;
    if (s.widthMil < 3.5) cur.sub3p5MilLengthMil += len;
    netMap.set(net, cur);
  }
  const upchargeVias: PcbViaIssueSummary[] = [], extremeVias: PcbViaIssueSummary[] = [], annularRingVias: PcbViaIssueSummary[] = [];
  for (const v of pcb.vias) {
    const item = { net: v.net, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil, x: v.xMil, y: v.yMil };
    if (v.holeDiameterMil < 6) extremeVias.push(item);
    else if (v.holeDiameterMil < 12) upchargeVias.push(item);
    if ((v.diameterMil - v.holeDiameterMil) / 2 < 4) annularRingVias.push(item);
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
    upchargeVias, extremeVias, annularRingVias,
  };
}

function mergeSchematicResults(results: Epro2SchematicParseResult[]): Epro2SchematicParseResult {
  const components: ProjectComponent[] = [], netMap = new Map<string, ProjectNet['pins']>(), warnings: string[] = [];
  const uncertainDes = new Set<string>(), uncertainPins = new Set<string>();
  let pageCount = 0, totalWireSegments = 0, malformedRecordCount = 0;
  for (const r of results) {
    pageCount += r.pageCount; totalWireSegments += r.totalWireSegments; malformedRecordCount += r.malformedRecordCount;
    warnings.push(...r.warnings); components.push(...r.components);
    for (const d of r.uncertainDesignators ?? []) uncertainDes.add(d);
    for (const k of r.uncertainPinKeys ?? []) uncertainPins.add(k);
    for (const n of r.nets) { const cur = netMap.get(n.name) ?? []; cur.push(...n.pins); netMap.set(n.name, cur); }
  }
  return {
    archiveRecognized: results.some((r) => r.archiveRecognized), schematicAvailable: pageCount > 0, pageCount, components,
    nets: [...netMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, pins]) => ({ name, pins })),
    totalWireSegments, malformedRecordCount, warnings,
    ...(uncertainDes.size ? { uncertainDesignators: [...uncertainDes] } : {}),
    ...(uncertainPins.size ? { uncertainPinKeys: [...uncertainPins] } : {}),
  };
}

function mergePcbResults(results: ParsedPcbData[]): ParsedPcbData {
  const merged: ParsedPcbData = {
    boardCount: 0, traceSegments: [], vias: [], pads: [], copperAreas: [], components: [],
    copperLayerIds: new Set(), outlinePaths: [], silkscreenPaths: [], warnings: [],
  };
  for (const r of results) {
    merged.boardCount += r.boardCount;
    merged.traceSegments.push(...r.traceSegments);
    merged.vias.push(...r.vias);
    merged.pads.push(...r.pads);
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
  let projectName = basename(abs), sourceFormat: 'epro2' | 'eprj3' = 'eprj3';
  const schResults: Epro2SchematicParseResult[] = [], pcbResults: ParsedPcbData[] = [];
  let unannotatedComponents: UnannotatedSourceComponent[] = [];

  if (st.isDirectory()) {
    const eprj3Files = collectFilesRecursive(abs, ['.eprj3'], 0);
    const rootDir = eprj3Files.length ? resolve(eprj3Files[0]!, '..') : abs;
    if (eprj3Files.length) { try { const m = JSON.parse(readFileSync(eprj3Files[0]!, 'utf-8')) as { name?: string }; if (m.name) projectName = m.name; } catch { /* keep basename */ } }
    const eschFiles = collectFilesRecursive(rootDir, ['.esch2']);
    for (const f of eschFiles) schResults.push(parseEpro2SchematicRecordStream(readFileSync(f, 'utf-8')));
    for (const f of collectFilesRecursive(rootDir, ['.epcb2'])) pcbResults.push(parsePcbRecordStream(readFileSync(f, 'utf-8')));
    if (eschFiles.length) unannotatedComponents = scanUnannotatedComponentsFromEsch2(eschFiles);
  } else {
    const ext = extname(abs).toLowerCase();
    if (ext === '.eprj3') return collectOfflineSnapshotFromProject(resolve(abs, '..'));
    if (ext === '.esch2') { schResults.push(parseEpro2SchematicRecordStream(readFileSync(abs, 'utf-8'))); unannotatedComponents = scanUnannotatedComponentsFromEsch2([abs]); }
    else if (ext === '.epcb2') pcbResults.push(parsePcbRecordStream(readFileSync(abs, 'utf-8')));
    else if (ext === '.epro2' || ext === '.epro' || ext === '.zip') {
      sourceFormat = 'epro2';
      const buf = readFileSync(abs);
      const v1Entries: Array<{ name: string; text: string }> = [];
      for (const ent of zipEntries(buf)) {
        const lower = ent.name.toLowerCase();
        if (lower.endsWith('.eprj3') || lower.endsWith('project2.json')) {
          try { const m = JSON.parse(readZipEntry(buf, ent).toString('utf8')) as { name?: string; title?: string }; if (m.name || m.title) projectName = String(m.name || m.title); } catch { /* ignore */ }
        } else if (lower.endsWith('.epru')) {
          const text = readZipEntry(buf, ent).toString('utf8');
          schResults.push(parseEpro2SchematicRecordStream(text)); pcbResults.push(parsePcbRecordStream(text));
        } else if (lower.endsWith('.esch2')) schResults.push(parseEpro2SchematicRecordStream(readZipEntry(buf, ent).toString('utf8')));
        else if (lower.endsWith('.epcb2')) pcbResults.push(parsePcbRecordStream(readZipEntry(buf, ent).toString('utf8')));
        else if (lower === 'project.json' || lower.endsWith('/project.json') || lower.endsWith('.esym') || lower.endsWith('.efoo') || lower.endsWith('.esch') || lower.endsWith('.epcb')) {
          v1Entries.push({ name: ent.name, text: readZipEntry(buf, ent).toString('utf8') });
        } else if (lower.endsWith('.epro2') || lower.endsWith('.epro')) {
          const innerBuf = readZipEntry(buf, ent);
          for (const ie of zipEntries(innerBuf)) {
            if (ie.name.toLowerCase().endsWith('.epru')) {
              const text = readZipEntry(innerBuf, ie).toString('utf8');
              schResults.push(parseEpro2SchematicRecordStream(text)); pcbResults.push(parsePcbRecordStream(text));
            }
          }
        }
      }
      if (schResults.length === 0 && pcbResults.length === 0 && v1Entries.length > 0) {
        const v1 = parseEpro1Archive(v1Entries, tessellateEasyEdaPath);
        if (v1.projectName) projectName = v1.projectName;
        schResults.push({
          archiveRecognized: true,
          schematicAvailable: v1.schematicAvailable,
          pageCount: v1.pageCount,
          components: v1.components,
          nets: v1.nets,
          totalWireSegments: v1.totalWireSegments,
          malformedRecordCount: 0,
          warnings: v1.warnings,
          uncertainDesignators: v1.uncertainDesignators,
          uncertainPinKeys: v1.uncertainPinKeys,
        });
        if (v1.pcbBoardCount > 0 || v1.pcbComponents.length > 0 || v1.pads.length > 0) {
          pcbResults.push({
            boardCount: Math.max(1, v1.pcbBoardCount),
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
    } else throw new Error(`离线解析暂不支持该文件格式: ${basename(abs)}`);
  }

  const sch = mergeSchematicResults(schResults), pcb = mergePcbResults(pcbResults), pcbRouting = buildPcbRoutingSummary(pcb);
  const hasPcbLayout = pcb.traceSegments.length > 0 || pcb.vias.length > 0 || pcb.pads.length > 0 || pcb.components.length > 0 || pcb.outlinePaths.length > 0;
  const boards = Math.max(pcb.boardCount, hasPcbLayout ? 1 : 0);
  const offlineCoverageWarnings = [...sch.warnings, ...pcb.warnings];

  return {
    projectName, capturedAt: new Date().toISOString(), netlistSource: 'epro2_schema',
    schDocumentState: sch.schematicAvailable ? 'available' : 'not_available',
    sourceProvenance: { format: sourceFormat, sourcePath: abs, trusted: true },
    components: sch.components, nets: sch.nets,
    schDrcPassed: false, schDrcStrictPassed: false, schDrcDegraded: true, schDrcItems: [],
    pcbDrcState: hasPcbLayout ? 'skipped' : 'empty', pcbDrcItems: [],
    pcbRouting, pcbStackup: { layerCount: pcbRouting?.copperLayerCount ?? 2 },
    ...(pcb.traceSegments.length ? { pcbTraceSegments: pcb.traceSegments } : {}),
    ...(pcb.vias.length ? { pcbVias: pcb.vias } : {}),
    ...(pcb.pads.length ? { pcbPads: pcb.pads } : {}),
    ...(pcb.copperAreas.length ? { pcbCopperAreas: pcb.copperAreas } : {}),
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
  } as ProjectSnapshot;
}
