// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { physicalDrillFiles, type ClassifiedGerberFile, type GerberPackageSummary } from '../gerber/gerberImporter.ts';
import { geometryCount, hasGeometryGaps, type ExcellonDrillHit, type GerberBBoxMm, type GerberFlash, type GerberRegion, type GerberSegment, type ParsedGerberLayer } from '../gerber/gerberParser.ts';
import { resolveEffectiveFabLimits, resolveFabProcessProfile, type EffectiveFabLimits, type FabProcessConditions, type FabProcessProfile } from '../gerber/processProfile.ts';
import { GeometryBudgetError, SpatialGrid2D, pointToSegmentDist, segmentCoordsDist, segmentsIntersect } from './geometry2d.ts';
import type { CheckConclusion } from './ruleContract.ts';
import type { AuditFinding, Severity } from './types.ts';

export const ALL_GERBER_RULE_IDS = [
  'GBR-PARSE-INTEGRITY', 'GBR-LAYER-COMPLETENESS', 'GBR-BOARD-OUTLINE-INVALID',
  'GBR-DRILL-ALIGNMENT', 'GBR-COPPER-TRACE-WIDTH', 'GBR-COPPER-CLEARANCE',
  'GBR-DRILL-ANNULAR-RING', 'GBR-COPPER-TO-EDGE', 'GBR-SOLDERMASK-SILKSCREEN',
  'GBR-NET-OPEN',
] as const;

export interface GerberNetEndpoint {
  net: string;
  pin: string;
  layer: string;
  xMm: number;
  yMm: number;
}

export interface GerberRuleExecutionOptions {
  fabProfileId?: string;
  registeredPcb?: boolean;
  customFabProfile?: FabProcessProfile;
  processConditions?: Partial<FabProcessConditions>;
  /** Authoritative, complete set of required endpoints for each supplied net, in CAM coordinates. */
  requiredEndpoints?: readonly GerberNetEndpoint[];
}

export interface GerberRuleExecutionResult {
  findings: AuditFinding[];
  unknownRules: Set<string>;
  naRules: Set<string>;
  effectiveLimits?: EffectiveFabLimits;
  blockedReason?: string;
  contactNote?: string;
}

const EPS = 1e-4;
const TOUCH_EPS = 1e-9;
const MAX_CLEARANCE_PRIMITIVES = 50_000;
interface Edge2D { x1: number; y1: number; x2: number; y2: number; }
interface IndexedRegion { region: Pick<GerberRegion, 'points'>; edges: Edge2D[]; minX: number; minY: number; maxX: number; maxY: number; }
type CopperPrim =
  | { kind: 0; seg: GerberSegment; minX: number; minY: number; maxX: number; maxY: number; netName?: string }
  | { kind: 1; fl: GerberFlash; minX: number; minY: number; maxX: number; maxY: number; netName?: string }
  | { kind: 2; ir: IndexedRegion; minX: number; minY: number; maxX: number; maxY: number; netName?: string };
interface CopperGraph {
  file: ClassifiedGerberFile;
  prims: CopperPrim[];
  grid: SpatialGrid2D;
  root: (index: number) => number;
  offset: number;
}

const OPEN_RULE = 'GBR-NET-OPEN';

const fmtCoord = (x: number, y: number): string => `(${x.toFixed(3)}mm, ${y.toFixed(3)}mm)`;
const segmentToSegmentDist = (a: GerberSegment, b: GerberSegment): number => segmentCoordsDist(a.x1Mm, a.y1Mm, a.x2Mm, a.y2Mm, b.x1Mm, b.y1Mm, b.x2Mm, b.y2Mm);
const flashEffectiveRadius = (f: GerberFlash): number => Math.max(f.widthMm, f.heightMm) / 2;
// Minkowski sum of an axis-aligned core and a disk. A circle has a point
// core, an obround a line, and a sharp rectangle a zero-radius disk.
function flashCore(f: GerberFlash) {
  const radius = f.cornerRadiusMm ?? (f.shape === 'rect' ? 0 : f.shape === 'obround'
    ? Math.min(f.widthMm, f.heightMm) / 2 : flashEffectiveRadius(f));
  return { hw: Math.max(0, f.widthMm / 2 - radius), hh: Math.max(0, f.heightMm / 2 - radius), radius };
}

function flashOutline(f: GerberFlash): IndexedRegion {
  const points = f.outlineMm!.map(p => ({ xMm: f.xMm + p.xMm, yMm: f.yMm + p.yMm }));
  return indexRegion({ points });
}

// Signed clearance to the nearest edge of the pad, minus the drill radius.
function annulus(h: ExcellonDrillHit, f: GerberFlash): number {
  if (f.outlineMm) {
    const ir = flashOutline(f);
    let d = Infinity;
    for (const e of ir.edges) d = Math.min(d, pointToSegmentDist(h.xMm, h.yMm, e.x1, e.y1, e.x2, e.y2));
    return (pointInRegion(h.xMm, h.yMm, ir) ? d : -d) - h.diameterMm / 2;
  }
  const { hw, hh, radius } = flashCore(f);
  const dx = Math.abs(h.xMm - f.xMm) - hw, dy = Math.abs(h.yMm - f.yMm) - hh;
  return radius - Math.hypot(Math.max(0, dx), Math.max(0, dy)) - Math.min(0, Math.max(dx, dy)) - h.diameterMm / 2;
}

function flashToFlashGap(a: GerberFlash, b: GerberFlash): number {
  if (a.outlineMm) return flashToRegionGap(b, flashOutline(a));
  if (b.outlineMm) return flashToRegionGap(a, flashOutline(b));
  const x = flashCore(a), y = flashCore(b);
  return Math.hypot(Math.max(0, Math.abs(a.xMm - b.xMm) - x.hw - y.hw),
    Math.max(0, Math.abs(a.yMm - b.yMm) - x.hh - y.hh)) - x.radius - y.radius;
}

type Line = Pick<GerberSegment, 'x1Mm' | 'x2Mm' | 'y1Mm' | 'y2Mm'>;
function segmentToFlashDist(seg: Line, f: GerberFlash): number {
  if (f.outlineMm) return segmentToRegionGap(seg, flashOutline(f));
  const { hw, hh, radius } = flashCore(f);
  if (!hw && !hh) return pointToSegmentDist(f.xMm, f.yMm, seg.x1Mm, seg.y1Mm, seg.x2Mm, seg.y2Mm) - radius;
  return segmentToRectDist(seg, f.xMm, f.yMm, hw, hh) - radius;
}

function segmentToRectDist(seg: Line, cx: number, cy: number, hw: number, hh: number): number {
  const minX = cx - hw, maxX = cx + hw, minY = cy - hh, maxY = cy + hh;
  if ((seg.x1Mm >= minX && seg.x1Mm <= maxX && seg.y1Mm >= minY && seg.y1Mm <= maxY) ||
      (seg.x2Mm >= minX && seg.x2Mm <= maxX && seg.y2Mm >= minY && seg.y2Mm <= maxY)) return 0;
  let best = Infinity;
  for (const [x1, y1, x2, y2] of [[minX, minY, maxX, minY], [maxX, minY, maxX, maxY], [maxX, maxY, minX, maxY], [minX, maxY, minX, minY]] as const) {
    if (segmentsIntersect(seg.x1Mm, seg.y1Mm, seg.x2Mm, seg.y2Mm, x1, y1, x2, y2)) return 0;
    best = Math.min(best, pointToSegmentDist(seg.x1Mm, seg.y1Mm, x1, y1, x2, y2), pointToSegmentDist(seg.x2Mm, seg.y2Mm, x1, y1, x2, y2), pointToSegmentDist(x1, y1, seg.x1Mm, seg.y1Mm, seg.x2Mm, seg.y2Mm));
  }
  return best;
}

function pointInClosedOutline(x: number, y: number, segs: GerberSegment[], tolMm = 0.1): boolean {
  let inside = false;
  for (const s of segs) {
    if (pointToSegmentDist(x, y, s.x1Mm, s.y1Mm, s.x2Mm, s.y2Mm) <= tolMm) return true;
    if ((s.y1Mm > y) !== (s.y2Mm > y) && x < ((s.x2Mm - s.x1Mm) * (y - s.y1Mm)) / (s.y2Mm - s.y1Mm) + s.x1Mm) inside = !inside;
  }
  return inside;
}

const endpointsTouch = (a: GerberSegment, b: GerberSegment, tol = 0.005): boolean =>
  Math.hypot(a.x1Mm - b.x1Mm, a.y1Mm - b.y1Mm) <= tol || Math.hypot(a.x1Mm - b.x2Mm, a.y1Mm - b.y2Mm) <= tol ||
  Math.hypot(a.x2Mm - b.x1Mm, a.y2Mm - b.y1Mm) <= tol || Math.hypot(a.x2Mm - b.x2Mm, a.y2Mm - b.y2Mm) <= tol;

export function flashContainsPoint(f: GerberFlash, x: number, y: number): boolean {
  const dx = x - f.xMm, dy = y - f.yMm;
  if (f.holeDiameterMm && Math.hypot(dx, dy) < f.holeDiameterMm / 2) return false;
  if (f.clearOutlinesMm?.some(points => pointInRegion(dx, dy, indexRegion({ points })))) return false;
  if (f.outlineMm) return pointInRegion(dx, dy, indexRegion({ points: f.outlineMm }));
  const { hw, hh, radius } = flashCore(f);
  return Math.hypot(Math.max(0, Math.abs(dx) - hw), Math.max(0, Math.abs(dy) - hh)) <= radius + TOUCH_EPS;
}

const segmentEndpointInsideFlash = (s: GerberSegment, f: GerberFlash): boolean =>
  flashContainsPoint(f, s.x1Mm, s.y1Mm) || flashContainsPoint(f, s.x2Mm, s.y2Mm);

export function indexRegion(region: Pick<GerberRegion, 'points'>): IndexedRegion {
  const pts = region.points, edges: Edge2D[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    if (a.xMm < minX) minX = a.xMm; if (a.yMm < minY) minY = a.yMm;
    if (a.xMm > maxX) maxX = a.xMm; if (a.yMm > maxY) maxY = a.yMm;
    if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) > TOUCH_EPS) edges.push({ x1: a.xMm, y1: a.yMm, x2: b.xMm, y2: b.yMm });
  }
  return { region, edges, minX, minY, maxX, maxY };
}

export function pointInRegion(x: number, y: number, ir: IndexedRegion): boolean {
  if (x < ir.minX - EPS || x > ir.maxX + EPS || y < ir.minY - EPS || y > ir.maxY + EPS) return false;
  const pts = ir.region.points;
  if (pts.length < 3) return false;
  let inside = false;
  for (let i = 0, prev = pts.length - 1; i < pts.length; prev = i++) {
    const a = pts[prev], b = pts[i];
    if (y < Math.min(a.yMm, b.yMm) - TOUCH_EPS || y > Math.max(a.yMm, b.yMm) + TOUCH_EPS) continue;
    if (pointToSegmentDist(x, y, a.xMm, a.yMm, b.xMm, b.yMm) <= TOUCH_EPS) return true;
    if ((a.yMm > y) !== (b.yMm > y) && x < ((b.xMm - a.xMm) * (y - a.yMm)) / (b.yMm - a.yMm) + a.xMm) inside = !inside;
  }
  return inside;
}

function segmentToRegionGap(seg: Line, ir: IndexedRegion, radius = 0): number {
  if (ir.region.points.length < 3) return Infinity;
  if (pointInRegion(seg.x1Mm, seg.y1Mm, ir) || pointInRegion(seg.x2Mm, seg.y2Mm, ir)) return 0;
  const minX = Math.min(seg.x1Mm, seg.x2Mm), maxX = Math.max(seg.x1Mm, seg.x2Mm);
  const minY = Math.min(seg.y1Mm, seg.y2Mm), maxY = Math.max(seg.y1Mm, seg.y2Mm);
  let minD = Infinity;
  for (const e of ir.edges) {
    if (Math.max(e.x1, e.x2) < minX - minD || Math.min(e.x1, e.x2) > maxX + minD ||
        Math.max(e.y1, e.y2) < minY - minD || Math.min(e.y1, e.y2) > maxY + minD) continue;
    const d = segmentCoordsDist(seg.x1Mm, seg.y1Mm, seg.x2Mm, seg.y2Mm, e.x1, e.y1, e.x2, e.y2);
    if (d <= radius) return 0;
    if (d < minD) minD = d;
  }
  return minD - radius;
}

function flashToRegionGap(fl: GerberFlash, ir: IndexedRegion): number {
  if (fl.outlineMm) return regionToRegionGap(flashOutline(fl), ir);
  if (ir.region.points.length < 3) return Infinity;
  if (pointInRegion(fl.xMm, fl.yMm, ir)) return 0;
  const { hw, hh, radius } = flashCore(fl);
  let minD = Infinity;
  for (const e of ir.edges) {
    // Reject distant boundary edges before doing a segment-to-box calculation.
    if (Math.max(e.x1, e.x2) < fl.xMm - hw - minD || Math.min(e.x1, e.x2) > fl.xMm + hw + minD ||
        Math.max(e.y1, e.y2) < fl.yMm - hh - minD || Math.min(e.y1, e.y2) > fl.yMm + hh + minD) continue;
    const d = hw || hh ? segmentToRectDist({ x1Mm: e.x1, y1Mm: e.y1, x2Mm: e.x2, y2Mm: e.y2 }, fl.xMm, fl.yMm, hw, hh)
      : pointToSegmentDist(fl.xMm, fl.yMm, e.x1, e.y1, e.x2, e.y2);
    if (d <= radius) return 0;
    minD = Math.min(minD, d);
  }
  return Math.max(0, minD - radius);
}

function regionToRegionGap(a: IndexedRegion, b: IndexedRegion): number {
  if (a.region.points.length < 3 || b.region.points.length < 3) return Infinity;
  // Without a boundary crossing, overlap requires containment.
  const p = a.region.points[0], q = b.region.points[0];
  if (pointInRegion(p.xMm, p.yMm, b) || pointInRegion(q.xMm, q.yMm, a)) return 0;
  let minGap = Infinity;
  for (const ea of a.edges) {
    const minX = Math.min(ea.x1, ea.x2), maxX = Math.max(ea.x1, ea.x2);
    const minY = Math.min(ea.y1, ea.y2), maxY = Math.max(ea.y1, ea.y2);
    for (const eb of b.edges) {
      if (Math.max(eb.x1, eb.x2) < minX - minGap || Math.min(eb.x1, eb.x2) > maxX + minGap ||
          Math.max(eb.y1, eb.y2) < minY - minGap || Math.min(eb.y1, eb.y2) > maxY + minGap) continue;
      const d = segmentCoordsDist(ea.x1, ea.y1, ea.x2, ea.y2, eb.x1, eb.y1, eb.x2, eb.y2);
      if (d === 0) return 0;
      if (d < minGap) minGap = d;
    }
  }
  return minGap;
}

function extractOutlineSegments(profileLayer: ParsedGerberLayer): GerberSegment[] {
  const segs: GerberSegment[] = [...profileLayer.segments];
  for (const reg of profileLayer.regions) {
    for (let i = 0; i + 1 < reg.points.length; i++) {
      segs.push({ x1Mm: reg.points[i].xMm, y1Mm: reg.points[i].yMm, x2Mm: reg.points[i + 1].xMm, y2Mm: reg.points[i + 1].yMm, widthMm: 0, apertureCode: -1, polarity: 'dark', isArc: false });
    }
  }
  return segs;
}

function checkOutlineClosed(segs: GerberSegment[], tolMm = 0.05): { closed: boolean; openEndpointCount: number } {
  if (segs.length < 3) return { closed: false, openEndpointCount: segs.length * 2 };
  const pts: Array<{ x: number; y: number }> = [], deg: number[] = [];
  const grid = new SpatialGrid2D(Math.max(0.25, tolMm * 4), segs.length * 2);
  const findOrAdd = (x: number, y: number): number => {
    let found = -1;
    grid.query(x - tolMm, y - tolMm, x + tolMm, y + tolMm, (idx) => {
      if (Math.hypot(pts[idx].x - x, pts[idx].y - y) <= tolMm) { found = idx; return true; }
    });
    if (found >= 0) return found;
    const idx = pts.length;
    pts.push({ x, y }); deg.push(0); grid.insert(idx, x, y, x, y);
    return idx;
  };
  for (const s of segs) {
    if (Math.hypot(s.x2Mm - s.x1Mm, s.y2Mm - s.y1Mm) < 1e-5) continue;
    const u = findOrAdd(s.x1Mm, s.y1Mm), v = findOrAdd(s.x2Mm, s.y2Mm);
    if (u !== v) { deg[u]++; deg[v]++; }
  }
  let open = 0;
  for (const d of deg) if (d < 2 || d % 2 !== 0) open++;
  return { closed: pts.length >= 3 && open === 0, openEndpointCount: open };
}

function computeSegmentsBBox(segs: GerberSegment[]): GerberBBoxMm | null {
  if (segs.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of segs) {
    if (s.x1Mm < minX) minX = s.x1Mm; if (s.x2Mm < minX) minX = s.x2Mm;
    if (s.y1Mm < minY) minY = s.y1Mm; if (s.y2Mm < minY) minY = s.y2Mm;
    if (s.x1Mm > maxX) maxX = s.x1Mm; if (s.x2Mm > maxX) maxX = s.x2Mm;
    if (s.y1Mm > maxY) maxY = s.y1Mm; if (s.y2Mm > maxY) maxY = s.y2Mm;
  }
  return { minX, minY, maxX, maxY };
}

function copperPrimPairGap(a: CopperPrim, b: CopperPrim): number {
  if (a.kind === 0 && b.kind === 0) return segmentToSegmentDist(a.seg, b.seg) - (a.seg.widthMm + b.seg.widthMm) / 2;
  if (a.kind === 1 && b.kind === 1) return flashToFlashGap(a.fl, b.fl);
  if (a.kind === 0 && b.kind === 1) return segmentToFlashDist(a.seg, b.fl) - a.seg.widthMm / 2;
  if (a.kind === 1 && b.kind === 0) return copperPrimPairGap(b, a);
  if (a.kind === 0 && b.kind === 2) return segmentToRegionGap(a.seg, b.ir, a.seg.widthMm / 2);
  if (a.kind === 2 && b.kind === 0) return segmentToRegionGap(b.seg, a.ir, b.seg.widthMm / 2);
  if (a.kind === 1 && b.kind === 2) return flashToRegionGap(a.fl, b.ir);
  if (a.kind === 2 && b.kind === 1) return flashToRegionGap(b.fl, a.ir);
  return regionToRegionGap((a as Extract<CopperPrim, { kind: 2 }>).ir, (b as Extract<CopperPrim, { kind: 2 }>).ir);
}

// N/C is a separate single-pad net per occurrence (Ucamco §5.6.13).
const sameNet = (a?: string, b?: string) => !!a && a !== 'N/C' && !a.includes(',') && a === b;

const formatCopperPrimPairLoc = (a: CopperPrim, b: CopperPrim): string => {
  const lbl = (p: CopperPrim) => (p.kind === 0 ? `trace ${fmtCoord(p.seg.x1Mm, p.seg.y1Mm)}` : p.kind === 1 ? `pad ${fmtCoord(p.fl.xMm, p.fl.yMm)}` : 'copper region');
  return `${lbl(a)} vs ${lbl(b)}`;
};

// A CAM trace may be the plotted edge of a pour. Require an unambiguous
// source via and a matching source contour along the whole plotted segment.
// With a different origin or layer numbering we keep the standalone UNKNOWN.
function pourContact(s: ProjectSnapshot, cf: ClassifiedGerberFile, h: ExcellonDrillHit, seg: GerberSegment) {
  const inner = cf.innerLayerIndex;
  const layer = cf.role === 'copper_top' ? 1 : cf.role === 'copper_bottom' ? 2 :
    inner && cf.roleSource === 'x2_attribute' ? inner + 13 :
    inner && /\.g\d+$/i.test(cf.relativePath) ? inner + 14 : undefined;
  if (!layer || s.boardId || s.pcbDrillIssues?.length || s.offlineCoverageWarnings?.length) return;
  const via = s.pcbVias?.filter(v => Math.hypot(v.xMil * 0.0254 - h.xMm, v.yMil * 0.0254 - h.yMm) <= 0.005);
  if (via?.length !== 1 || !via[0].net || via[0].estimatedSize ||
      (via[0].layers && !via[0].layers.includes(layer)) || Math.abs(via[0].holeDiameterMil * 0.0254 - h.diameterMm) > 0.005) return;
  const nets = new Set<string>();
  for (const area of s.pcbCopperAreas ?? []) {
    if (area.layer !== layer || area.outlineOnly || !area.net) continue;
    for (const ring of area.contoursMil ?? []) {
      if (ring.length < 3) continue;
      let prev = ring[ring.length - 1];
      let mask = 0;
      for (const p of ring) {
        const x = prev.xMil * 0.0254, y = prev.yMil * 0.0254, u = p.xMil * 0.0254, v = p.yMil * 0.0254;
        prev = p;
        if (Math.max(x,u) < Math.min(seg.x1Mm,seg.x2Mm)-0.006 || Math.min(x,u) > Math.max(seg.x1Mm,seg.x2Mm)+0.006 ||
            Math.max(y,v) < Math.min(seg.y1Mm,seg.y2Mm)-0.006 || Math.min(y,v) > Math.max(seg.y1Mm,seg.y2Mm)+0.006) continue;
        const near = (a: number, b: number) => pointToSegmentDist(a,b,x,y,u,v) <= 0.006;
        if (near(seg.x1Mm, seg.y1Mm) && near(seg.x2Mm, seg.y2Mm)) { mask = 7; break; }
        if (!seg.isArc || Math.hypot(seg.x2Mm-seg.x1Mm, seg.y2Mm-seg.y1Mm) > 0.1) continue;
        if (near(seg.x1Mm, seg.y1Mm)) mask |= 1;
        if (near(seg.x2Mm, seg.y2Mm)) mask |= 2;
        if (near((seg.x1Mm+seg.x2Mm)/2, (seg.y1Mm+seg.y2Mm)/2)) mask |= 4;
      }
      if (mask === 7) nets.add(area.net);
    }
  }
  if (nets.size !== 1) return;
  return { viaNet: via[0].net, pourNet: [...nets][0] };
}

export function runGerberRules(snapshot: ProjectSnapshot, options?: GerberRuleExecutionOptions): GerberRuleExecutionResult {
  try {
    return evaluateGerber(snapshot, options);
  } catch (err) {
    if (!(err instanceof GeometryBudgetError)) throw err;
    return { findings: [], unknownRules: new Set(ALL_GERBER_RULE_IDS), naRules: new Set(), blockedReason: err.message };
  }
}

// A registered board supplies the logical terminal list, but the projected
// pad must still bind uniquely to a CAM flash in the same coordinate system.
function registeredEndpoints(snapshot: ProjectSnapshot, graphs: CopperGraph[]): GerberNetEndpoint[] {
  if (snapshot.netlistSource === 'canvas_fallback' || snapshot.schDocumentState === 'unknown' ||
      snapshot.uncertainPinKeys?.length || snapshot.uncertainDesignators?.length || graphs.length !== 2) return [];
  const files = new Map(graphs.map(({ file }) => [file.role, file.relativePath]));
  const pads = new Map<string, NonNullable<ProjectSnapshot['pcbPads']>>();
  for (const pad of snapshot.pcbPads ?? []) {
    const key = `${pad.designator}.${pad.pinNumber}`;
    let matches = pads.get(key);
    if (!matches) pads.set(key, matches = []);
    matches.push(pad);
  }
  return snapshot.nets.flatMap(net => net.pins.length < 2 ? [] : net.pins.map(pin => {
    const name = `${pin.designator}.${pin.pinNumber}`;
    const matches = pads.get(name);
    const pad = matches?.length === 1 && matches[0].net === net.name ? matches[0] : undefined;
    const layer = pad?.layer === 1 ? files.get('copper_top') : pad?.layer === 2 ? files.get('copper_bottom') : undefined;
    return { net: net.name, pin: name, layer: layer ?? '', xMm: (pad?.xMil ?? 0) * 0.0254, yMm: (pad?.yMil ?? 0) * 0.0254 };
  }));
}

function layerNumber(file: ClassifiedGerberFile, count: number) {
  const explicit = /^Copper,L(\d+),/i.exec(file.gerber?.x2FileFunction ?? '')?.[1];
  if (explicit) return Number(explicit);
  if (file.role === 'copper_top') return 1;
  if (file.role === 'copper_bottom') return count;
  return file.roleSource === 'gbrjob' ? file.innerLayerIndex : undefined;
}

// One interpretation of drill reach for both registration and connectivity.
function drillSpans(pkg: GerberPackageSummary, drills: ClassifiedGerberFile[], count: number) {
  const job = new Map(pkg.jobFile?.filesAttributes.map(a => [a.path.replace(/\\/g, '/').replace(/^\.\//, ''), a.fileFunction]));
  const spans = new Map<ClassifiedGerberFile, [number, number]>();
  for (const file of drills) {
    const drill = file.excellon!;
    if (!drill.plated || drill.platedSource === 'default_pth') continue;
    const declarations = [job.get(file.relativePath), drill.x2FileFunction].filter(Boolean);
    if (!declarations.length && count === 2) spans.set(file, [1, 2]);
    for (const fn of declarations) {
      const match = /^Plated,(\d+),(\d+),(?:PTH|Blind|Buried)(?:,|$)/i.exec(fn!);
      const from = Number(match?.[1]), to = Number(match?.[2]), prior = spans.get(file);
      if (!match || from < 1 || to > count || from >= to || (prior && (prior[0] !== from || prior[1] !== to))) {
        spans.delete(file);
        break;
      }
      spans.set(file, [from, to]);
    }
  }
  return spans;
}

function checkOpenNets(
  spans: Map<ClassifiedGerberFile, [number, number]>, graphs: CopperGraph[], drills: ClassifiedGerberFile[],
  snapshot: ProjectSnapshot, allowOpen: boolean,
  endpoints: readonly GerberNetEndpoint[], charge: (cost: number) => void,
): { findings: AuditFinding[]; incomplete: boolean } {
  const findings: AuditFinding[] = [];
  const limit = graphs.length;
  const byFile = new Map(graphs.map(g => [g.file.relativePath, g]));
  const layers = graphs.map(g => layerNumber(g.file, limit));
  if (new Set(layers).size !== limit || layers.some(n => n === undefined || n < 1 || n > limit))
    return { findings, incomplete: true };

  const parent = new Int32Array(graphs.reduce((n, g) => n + g.prims.length, 0));
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const root = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const index = (g: CopperGraph, i: number) => g.offset + g.root(i);
  const bridges: Array<{ index: number; file: string; hit: ExcellonDrillHit }> = [];
  let npth = false;
  for (const file of drills) {
    const drill = file.excellon!;
    npth ||= drill.hits.some(h => !h.plated) || drill.slots.some(s => !s.plated);
    const plated = drill.hits.filter(h => h.plated);
    if (drill.slots.some(s => s.plated)) allowOpen = false;
    if (!plated.length) continue;
    const span = spans.get(file);
    if (!span) { allowOpen = false; continue; }
    const [from, to] = span;
    for (const h of plated) {
      const radius = h.diameterMm / 2;
      const barrel: GerberFlash = {
        xMm: h.xMm, yMm: h.yMm, widthMm: h.diameterMm, heightMm: h.diameterMm,
        shape: 'circle', apertureCode: 0, polarity: 'dark',
      };
      const contacts: number[] = [];
      let uncertainContact = false;
      for (const [k, graph] of graphs.entries()) {
        charge(1);
        if (layers[k]! < from || layers[k]! > to) continue;
        const layerContacts: number[] = [], possibleContacts: number[] = [];
        graph.grid.query(h.xMm - radius, h.yMm - radius, h.xMm + radius, h.yMm + radius, i => {
          const p = graph.prims[i];
          charge(p.kind === 2 ? p.ir.edges.length : p.kind === 1 ? p.fl.outlineMm?.length ?? 1 : 1);
          if (p.kind === 1 && annulus(h, p.fl) > TOUCH_EPS) {
            layerContacts.push(index(graph, i));
          } else if (p.kind === 2 ? flashToRegionGap(barrel, p.ir) <= TOUCH_EPS :
            p.kind === 1 ? flashToFlashGap(barrel, p.fl) <= TOUCH_EPS :
              segmentToFlashDist(p.seg, barrel) <= p.seg.widthMm / 2 + TOUCH_EPS) {
            possibleContacts.push(index(graph, i));
          }
        });
        const known = new Set(layerContacts);
        if (possibleContacts.some(i => !known.has(i))) uncertainContact = true;
        contacts.push(...layerContacts);
      }
      if (uncertainContact) allowOpen = false;
      if (contacts.length > 1) bridges.push({ index: contacts[0], file: file.relativePath, hit: h });
      for (const i of contacts.slice(1)) parent[root(i)] = root(contacts[0]);
    }
  }

  // Only a verified barrel can make roots on separate layers identical.
  // Labels may be on a trace or pour remote from the annular land.
  const joined = new Map(bridges.map(b => [root(b.index), b]));
  const labels = new Map<number, Map<string, Set<string>>>();
  for (const graph of graphs) for (const [i, p] of graph.prims.entries()) {
    if (!p.netName || !sameNet(p.netName, p.netName)) continue;
    const island = root(index(graph, i));
    if (!joined.has(island)) continue;
    let names = labels.get(island);
    if (!names) labels.set(island, names = new Map());
    let files = names.get(p.netName);
    if (!files) names.set(p.netName, files = new Set());
    files.add(graph.file.relativePath);
  }
  const ties = snapshot.components.filter(c => /^(?:NT|NET_?TIE)\d/i.test(c.designator) ||
    /NET[-_ ]?TIE|SHORT[-_ ]?JUMPER/i.test([c.partNumber, c.value, c.displayName, c.footprint].join(' ')))
    .map(c => new Set(c.pins.map(p => p.net)));
  for (const [island, names] of labels) {
    const files = [...new Set([...names.values()].flatMap(set => [...set]))];
    if (names.size < 2 || files.length < 2) continue;
    const nets = [...names.keys()], { hit, file } = joined.get(island)!;
    const possibleTie = ties.some(tie => nets.every(n => tie.has(n)));
    findings.push({
      ruleId: 'GBR-COPPER-CLEARANCE', stage: 'GBR', category: 'dfm', severity: possibleTie ? 'medium' : 'critical',
      conclusion: possibleTie || npth ? 'RISK' : 'FAIL', title: '跨层金属化孔连接的铜岛存在不同 X2 网络',
      evidence: `${file} @ ${fmtCoord(hit.xMm, hit.yMm)}，连通域涉及 ${files.join(', ')}，X2 网络 ${nets.join(', ')}。`,
      suggestion: '核实金属化孔跨度、异网短接及是否为有意设计的 Net Tie。', nets, designators: [],
      gerberLayers: [file, ...files], pcbRegion: { x: hit.xMm, y: hit.yMm, layer: file }, autoFixable: false,
    });
  }
  if (!allowOpen) return { findings, incomplete: true };

  type Point = { x: number; y: number; graph: CopperGraph; island: number; trace?: boolean };
  const pointsByNet = new Map<string, Point[]>();
  const pinsByNet = new Map<string, GerberNetEndpoint[]>();
  for (const endpoint of endpoints) {
    let pins = pinsByNet.get(endpoint.net);
    if (!pins) pinsByNet.set(endpoint.net, pins = []);
    pins.push(endpoint);
  }
  for (const graph of graphs) for (const [i, p] of graph.prims.entries()) {
    if (!p.netName || !sameNet(p.netName, p.netName) || p.kind === 2) continue;
    let points = pointsByNet.get(p.netName);
    if (!points) pointsByNet.set(p.netName, points = []);
    const island = root(index(graph, i));
    if (p.kind === 1) points.push({ x: p.fl.xMm, y: p.fl.yMm, graph, island });
    else points.push({ x: p.seg.x1Mm, y: p.seg.y1Mm, graph, island, trace: true },
      { x: p.seg.x2Mm, y: p.seg.y2Mm, graph, island, trace: true });
  }

  let incomplete = !pinsByNet.size;
  for (const net of new Set([...pointsByNet.keys(), ...pinsByNet.keys()])) {
    const points = pointsByNet.get(net) ?? [];
    const pins = pinsByNet.get(net) ?? [];
    const terminals: Array<Point & { pin: string }> = [];
    for (const { pin, layer, xMm, yMm } of pins) {
      const graph = byFile.get(layer);
      if (!graph || !Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
      const matches = new Set<number>();
      const tol = 0.005;
      graph.grid.query(xMm - tol, yMm - tol, xMm + tol, yMm + tol, i => {
        charge(1);
        const p = graph.prims[i];
        if (p.kind === 1 && (!p.netName || p.netName === net) && Math.hypot(p.fl.xMm - xMm, p.fl.yMm - yMm) <= tol)
          matches.add(root(index(graph, i)));
      });
      if (matches.size === 1) terminals.push({ pin, x: xMm, y: yMm, graph, island: [...matches][0] });
    }
    const complete = pins.length >= 2 && terminals.length === pins.length && new Set(pins.map(p => p.pin)).size === pins.length;
    if (pins.length && !complete) incomplete = true;
    const evidence = complete ? terminals : points.filter(p => p.trace);
    const first = evidence[0];
    const other = evidence.find(p => p.island !== first.island);
    if (!first || !other) {
      // A non-plated operation may remove copper, but can never close an observed open.
      if (complete && npth) incomplete = true;
      continue;
    }
    const coordinates = new Map<string, Point>();
    let transition: Point | undefined;
    for (const p of points) {
      charge(1);
      const key = `${p.x},${p.y}`;
      const previous = coordinates.get(key);
      if (previous && previous.graph !== p.graph && previous.island !== p.island &&
          ((previous.island === first.island && p.island === other.island) ||
           (previous.island === other.island && p.island === first.island))) { transition = p; break; }
      if (!previous || p.island === first.island || p.island === other.island) coordinates.set(key, p);
    }
    const layers = [...new Set([first.graph.file.relativePath, other.graph.file.relativePath])];
    const location = (p: Point) => `${'pin' in p ? p.pin + ' ' : ''}${p.graph.file.relativePath} ${fmtCoord(p.x, p.y)}`;
    findings.push({
      ruleId: OPEN_RULE, stage: 'GBR', category: 'dfm', severity: complete ? 'high' : 'medium',
      authority: complete ? 'L1' : 'L2', conclusion: complete ? 'FAIL' : 'RISK',
      title: complete ? `网络 ${net} 开路` : `网络 ${net} 的同名铜箔分离，需核实必连端点`,
      designators: [], nets: [net], gerberLayers: layers, autoFixable: false,
      evidence: `${location(first)} 与 ${location(other)} 位于不同铜岛。${transition
        ? `换层断点 ${fmtCoord(transition.x, transition.y)} 缺少可连通这两层的金属化孔。`
        : '制造几何未发现连接这些铜岛的路径。'}`,
      suggestion: complete ? '在 PCB 中补齐断开的走线或换层过孔，重新导出制造文件。' : '提供与制造包配准的必连端点，核对该网络是否应在此处连通。',
      ...(transition ? { pcbRegion: { x: transition.x, y: transition.y, layer: transition.graph.file.relativePath } } : {}),
    });
  }
  return { findings, incomplete };
}

function evaluateGerber(snapshot: ProjectSnapshot, options?: GerberRuleExecutionOptions): GerberRuleExecutionResult {
  let remainingWork = 25_000_000;
  const charge = (cost: number) => {
    if ((remainingWork -= cost) < 0) throw new GeometryBudgetError('CAM geometry budget exceeded');
  };
  const findings: AuditFinding[] = [];
  const unknownRules = new Set<string>();
  const naRules = new Set<string>();
  const confirmedHoles = new Set<ExcellonDrillHit>();
  let confirmedSegments = 0;
  const push = (
    ruleId: string, conclusion: CheckConclusion, severity: Severity, title: string, evidence: string, suggestion: string,
    objectTypes?: string[], meta?: { gerberLayers?: string[]; pcbRegion?: { x: number; y: number; layer?: string } },
  ) => {
    const layers = meta?.gerberLayers ? [...new Set(meta.gerberLayers.filter(Boolean))] : [];
    findings.push({
      ruleId, stage: 'GBR', conclusion, category: 'dfm', severity, title, designators: [], nets: [], evidence, suggestion, autoFixable: false,
      ...(objectTypes ? { objectTypes } : {}),
      ...(layers.length ? { gerberLayers: layers } : {}),
      ...(meta?.pcbRegion ? { pcbRegion: meta.pcbRegion } : {}),
    });
  };

  const pkg = snapshot.gerberData?.packageData as GerberPackageSummary | undefined;
  if (!pkg) {
    for (const rid of ALL_GERBER_RULE_IDS) naRules.add(rid);
    return { findings, unknownRules, naRules, blockedReason: 'No Gerber package attached to snapshot.' };
  }

  // 1. GBR-PARSE-INTEGRITY
  if (pkg.securityIssues.length > 0) {
    for (const sec of pkg.securityIssues) {
      push('GBR-PARSE-INTEGRITY', 'FAIL', 'critical', `Gerber 归档安全校验拦截 [${sec.code}]`,
        `${sec.message}${sec.entryPath ? ` (entry: ${sec.entryPath})` : ''} | source=${pkg.sourcePath}`,
        '拒绝处理存在路径穿越、符号链接、重复路径或 Zip Bomb 风险的归档，请使用可信 EDA 工具重新导出标准 Gerber 压缩包。');
    }
    for (const rid of ALL_GERBER_RULE_IDS) if (rid !== 'GBR-PARSE-INTEGRITY') unknownRules.add(rid);
    return { findings, unknownRules, naRules, blockedReason: 'Gerber archive rejected by security checks.' };
  }

  for (const f of pkg.files) {
    const errs = f.gerber?.errors ?? f.excellon?.errors ?? f.jobFile?.errors ?? [];
    if (errs.length > 0) {
      push('GBR-PARSE-INTEGRITY', 'FAIL', 'high', `Gerber/Excellon 文件解析失败或截断：${f.relativePath}`,
        `文件 ${f.relativePath} (${f.role}) 存在格式错误：${errs.join('；')}`,
        '检查导出的 RS-274X/Excellon 文件是否完整（包含 %FS/%MO/M02* 或 M30 结束符），重新导出完整制造文件。',
        undefined, { gerberLayers: [f.relativePath] });
    }
    const parsed = f.gerber ?? f.excellon;
    if (parsed && !geometryCount(parsed) && f.role !== 'other') {
      unknownRules.add('GBR-PARSE-INTEGRITY');
      unknownRules.add('GBR-LAYER-COMPLETENESS');
    }
    const unsup = parsed?.unsupportedFeatures ?? [];
    if (unsup.length > 0) {
      push('GBR-PARSE-INTEGRITY', 'UNKNOWN', 'medium', `制造文件几何证据不完整（${f.relativePath}）`,
        `${f.relativePath} (${f.role}) — ${unsup.join('；')}`,
        '核对单位、坐标格式、层别和刀具声明，使用独立 CAM 工具复核未解析的指令和图形。',
        undefined, { gerberLayers: [f.relativePath] });
    } else if (parsed && !parsed.unit && !errs.length) {
      push('GBR-PARSE-INTEGRITY', 'UNKNOWN', 'medium', '制造文件缺少单位声明',
        `${f.relativePath} 缺少可核实的坐标单位。`, '请导出包含明确单位声明的制造文件。', undefined, { gerberLayers: [f.relativePath] });
    }
  }

  if (!pkg.files.some((f) => f.format === 'rs274x' || f.format === 'excellon')) {
    push('GBR-PARSE-INTEGRITY', 'FAIL', 'critical', '未在输入路径中发现有效的 Gerber 或 Excellon 制造文件',
      `来源 "${pkg.sourcePath}" 共扫描 ${pkg.files.length} 个文件，但未识别到任何有效 RS-274X 或 Excellon 文件。`,
      '确认导入目录或 ZIP 包含标准 Gerber (.gbr/.gtl/.gbl 等) 与钻孔文件 (.drl/.xln)。');
    for (const rid of ALL_GERBER_RULE_IDS) if (rid !== 'GBR-PARSE-INTEGRITY') unknownRules.add(rid);
    return { findings, unknownRules, naRules, blockedReason: 'No valid Gerber/Excellon files found.' };
  }

  const fabProfile = resolveFabProcessProfile(options?.fabProfileId ?? snapshot.gerberData?.fabProfileId, options?.customFabProfile);
  const effectiveLimits = fabProfile
    ? resolveEffectiveFabLimits(fabProfile, {
        layerCount: Math.max(1, pkg.copperLayerCount || pkg.jobFile?.layerNumber || 2),
        ...(pkg.jobFile?.boardThicknessMm ? { boardThicknessMm: pkg.jobFile.boardThicknessMm } : {}),
        ...(options?.processConditions ?? {}),
      })
    : undefined;

  // 2. GBR-LAYER-COMPLETENESS
  const ambiguousLayers = pkg.files.some(f => f.ambiguousRole || (f.role === 'other' && /\.gm1$/i.test(f.relativePath)));
  const emptyCopper = pkg.files.some(f => f.role.startsWith('copper_') && (!f.gerber ||
    !(f.gerber.segments.some(s => s.widthMm > 0) || f.gerber.flashes.length || f.gerber.regions.length)));
  if (emptyCopper) {
    for (const id of ['GBR-LAYER-COMPLETENESS', 'GBR-COPPER-TRACE-WIDTH', 'GBR-COPPER-CLEARANCE',
      'GBR-COPPER-TO-EDGE', 'GBR-DRILL-ALIGNMENT', 'GBR-DRILL-ANNULAR-RING']) unknownRules.add(id);
  }
  if (ambiguousLayers) unknownRules.add('GBR-LAYER-COMPLETENESS');
  const byRole = new Map<string, ClassifiedGerberFile[]>();
  for (const f of pkg.files) {
    if (f.role === 'other' || f.role === 'job_file' || f.ambiguousRole) continue;
    const key = f.role === 'copper_inner' ? `copper_inner_${f.innerLayerIndex ?? 'x'}` : f.role;
    let arr = byRole.get(key);
    if (!arr) byRole.set(key, (arr = []));
    arr.push(f);
  }
  const copperFiles = pkg.files.filter(f => !f.ambiguousRole && f.role.startsWith('copper_'));
  const incompleteOuterCopper = ambiguousLayers || emptyCopper || copperFiles.some(f => f.role !== 'copper_inner' &&
    (!f.gerber || hasGeometryGaps(f.gerber) || f.gerber.hasNegativePolarity));
  if (copperFiles.length === 0 && !ambiguousLayers) {
    push('GBR-LAYER-COMPLETENESS', 'FAIL', 'critical', '缺少铜箔层（Copper Layer）', '制造包中未识别到任何 Top/Bottom/Inner 铜箔层，无法进行制板加工。', '确认已导出全部铜箔层并包含 Gerber X2 %TF.FileFunction% 属性或标准后缀 (.gtl/.gbl)。');
  }
  for (const [roleKey, list] of byRole.entries()) {
    if (list.length > 1 && roleKey !== 'drill_pth' && roleKey !== 'drill_npth') {
      push('GBR-LAYER-COMPLETENESS', 'FAIL', 'high', `检测到重复/冲突的 Gerber 图层角色：${roleKey}`,
        `图层角色 ${roleKey} 对应多个文件：${list.map((f) => f.relativePath).join(', ')}，板厂 CAM 导入时可能产生误选或叠加风险。`,
        '移除冗余或旧版本 Gerber 文件，确保每个物理图层角色唯一对应一个制造文件。',
        undefined, { gerberLayers: list.map((f) => f.relativePath) });
    }
  }
  if (!ambiguousLayers && pkg.jobFile?.layerNumber && copperFiles.length > 0 && pkg.jobFile.layerNumber !== copperFiles.length) {
    push('GBR-LAYER-COMPLETENESS', 'FAIL', 'high', 'Gerber Job File 层数与实际铜箔层数不一致',
      `.gbrjob 声明 LayerNumber=${pkg.jobFile.layerNumber}，但实际检测到 ${copperFiles.length} 个铜箔层 (${copperFiles.map((f) => f.relativePath).join(', ')})。`,
      '核对内电层/信号层导出列表并重新生成同步的 .gbrjob 文件。');
  }
  if (!ambiguousLayers && byRole.has('copper_top') && !byRole.has('soldermask_top')) {
    push('GBR-LAYER-COMPLETENESS', 'RISK', 'medium', '缺少顶层阻焊层（Top Soldermask）', '存在顶层铜箔但未发现顶层阻焊文件 (.gts / Soldermask,Top)，可能导致板厂默认全裸铜或退单。', '导出顶层阻焊层并在 .gbrjob 或 X2 属性中明确标注。');
  }
  if (!ambiguousLayers && byRole.has('copper_bottom') && !byRole.has('soldermask_bottom')) {
    push('GBR-LAYER-COMPLETENESS', 'RISK', 'medium', '缺少底层阻焊层（Bottom Soldermask）', '存在底层铜箔但未发现底层阻焊文件 (.gbs / Soldermask,Bot)。', '导出底层阻焊层并重新打包。');
  }
  const viaHits = new Set<ExcellonDrillHit>();
  const drillFiles = physicalDrillFiles(pkg, viaHits);
  const trustedDrills = drillFiles.filter(f => !hasGeometryGaps(f.excellon!));
  const incompleteDrills = trustedDrills.length !== drillFiles.length;
  const spans = drillSpans(pkg, trustedDrills, copperFiles.length);
  if (incompleteDrills || !drillFiles.length) unknownRules.add('GBR-LAYER-COMPLETENESS');
  if (copperFiles.length >= 2 && trustedDrills.length === 0) {
    push('GBR-LAYER-COMPLETENESS', 'RISK', 'high', '多层板制造包缺少 Excellon 钻孔文件',
      `检测到 ${copperFiles.length} 层铜箔但未发现任何 Excellon 钻孔文件 (.drl/.xln)，双面/多层互连过孔与插件孔无法加工。`,
      '导出 PTH/NPTH Excellon 钻孔文件并随 Gerber 一同提交。');
  }

  // 3. GBR-BOARD-OUTLINE-INVALID
  const profileFiles = byRole.get('profile') ?? [];
  let outlineSegments: GerberSegment[] = [], outlineBBox: GerberBBoxMm | null = null, outlineValid = false;
  if (profileFiles.length > 1 || (ambiguousLayers && !profileFiles.length) || profileFiles.some(f => !f.gerber || hasGeometryGaps(f.gerber))) {
    unknownRules.add('GBR-BOARD-OUTLINE-INVALID');
  } else if (!profileFiles.length) {
    push('GBR-BOARD-OUTLINE-INVALID', 'FAIL', 'critical', '缺少板框外形层（Board Outline / Profile）', '未检测到 Profile / Edge.Cuts / .gko / .gm1 板框文件，板厂无法确定 CNC 锣边外形。', '导出闭合的板框层（推荐附带 X2 %TF.FileFunction,Profile,NP*% 属性）。');
  } else {
    const pf = profileFiles[0];
    outlineSegments = extractOutlineSegments(pf.gerber!);
    const closedCheck = checkOutlineClosed(outlineSegments);
    outlineBBox = computeSegmentsBBox(outlineSegments);
    if (!closedCheck.closed || !outlineBBox) {
      push('GBR-BOARD-OUTLINE-INVALID', 'FAIL', 'critical', `板框轮廓未闭合或几何无效：${pf.relativePath}`,
        `板框文件 ${pf.relativePath} 共 ${outlineSegments.length} 段轮廓，检测到 ${closedCheck.openEndpointCount} 个未闭合端点（容差 0.05mm）。`,
        '修复板框缺口或重叠断线，确保外形轮廓完全首尾闭合。',
        undefined, { gerberLayers: [pf.relativePath] });
    } else {
      outlineValid = true;
      const sx = outlineBBox.maxX - outlineBBox.minX, sy = outlineBBox.maxY - outlineBBox.minY;
      if (effectiveLimits) {
        if (sx < effectiveLimits.minBoardSizeMm.x - EPS || sy < effectiveLimits.minBoardSizeMm.y - EPS) {
          push('GBR-BOARD-OUTLINE-INVALID', 'FAIL', 'high', `板框尺寸小于 ${effectiveLimits.profileName} 最小制造能力`,
            `实测板框尺寸 ${sx.toFixed(2)}×${sy.toFixed(2)}mm，低于 ${effectiveLimits.profileName} 最小尺寸 ${effectiveLimits.minBoardSizeMm.x}×${effectiveLimits.minBoardSizeMm.y}mm。`,
            '增大单板外形或通过拼板（Panelization）满足最小加工尺寸。',
            undefined, { gerberLayers: [pf.relativePath] });
        }
        if (sx > effectiveLimits.maxBoardSizeMm.x + EPS || sy > effectiveLimits.maxBoardSizeMm.y + EPS) {
          push('GBR-BOARD-OUTLINE-INVALID', 'FAIL', 'high', `板框尺寸超出 ${effectiveLimits.profileName} 最大制造能力`,
            `实测板框尺寸 ${sx.toFixed(2)}×${sy.toFixed(2)}mm，超过最大允许尺寸 ${effectiveLimits.maxBoardSizeMm.x}×${effectiveLimits.maxBoardSizeMm.y}mm。`,
            '缩小单板尺寸或确认板厂超大板特殊工艺。',
            undefined, { gerberLayers: [pf.relativePath] });
        }
      }
      if (pkg.jobFile?.sizeMm && (Math.abs(sx - pkg.jobFile.sizeMm.x) > 0.5 || Math.abs(sy - pkg.jobFile.sizeMm.y) > 0.5)) {
        push('GBR-BOARD-OUTLINE-INVALID', 'RISK', 'medium', '板框实际尺寸与 .gbrjob 声明尺寸偏差超过 0.5mm',
          `实测板框 ${sx.toFixed(2)}×${sy.toFixed(2)}mm，.gbrjob 声明 ${pkg.jobFile.sizeMm.x.toFixed(2)}×${pkg.jobFile.sizeMm.y.toFixed(2)}mm。`,
          '重新导出同步的板框与 .gbrjob，避免单位或坐标原点不一致。',
          undefined, { gerberLayers: [pf.relativePath] });
      }
    }
  }

  // Inner-layer lands are needed for drill-to-track checks, not for outer ring measurements.
  const copperFlashes: GerberFlash[] = [];
  const flashLayer = new Map<GerberFlash, ClassifiedGerberFile>();
  let maxFlashR = 0.5;
  for (const cf of copperFiles) {
    if (cf.gerber && !hasGeometryGaps(cf.gerber) && !cf.gerber.hasNegativePolarity) {
      for (const fl of cf.gerber.flashes) {
        if (fl.polarity === 'dark') { copperFlashes.push(fl); flashLayer.set(fl, cf); const r = flashEffectiveRadius(fl); if (r > maxFlashR) maxFlashR = r; }
      }
    }
  }
  const flashGrid = new SpatialGrid2D(Math.max(1.0, maxFlashR * 2), copperFlashes.length);
  for (let i = 0; i < copperFlashes.length; i++) {
    const fl = copperFlashes[i], r = flashEffectiveRadius(fl) + 0.05;
    flashGrid.insert(i, fl.xMm - r, fl.yMm - r, fl.xMm + r, fl.yMm + r);
  }

  // 4. GBR-DRILL-ALIGNMENT
  if (trustedDrills.some(f => f.excellon!.hits.some(h => h.plated)) && !copperFlashes.length)
    unknownRules.add('GBR-DRILL-ALIGNMENT');
  if (incompleteDrills || (drillFiles.length && incompleteOuterCopper)) unknownRules.add('GBR-DRILL-ALIGNMENT');
  if (drillFiles.length === 0) unknownRules.add('GBR-DRILL-ALIGNMENT');
  else if (!outlineBBox) unknownRules.add('GBR-DRILL-ALIGNMENT');
  else {
    let oobCnt = 0, pthTot = 0, pthMiss = 0;
    const layerIds = copperFiles.map(cf => layerNumber(cf, copperFiles.length));
    const reliableLayers = new Set(layerIds).size === copperFiles.length && !ambiguousLayers &&
      layerIds.every(n => n && n <= copperFiles.length) &&
      copperFiles.every(cf => cf.gerber && !hasGeometryGaps(cf.gerber) && !cf.gerber.hasNegativePolarity);
    const slotOutline = outlineValid && checkOutlineClosed(outlineSegments, TOUCH_EPS).closed;
    if (!outlineValid) unknownRules.add('GBR-DRILL-ALIGNMENT');
    let firstOob: { file: string; x: number; y: number; tool: string } | undefined;
    for (const df of trustedDrills) {
      const exc = df.excellon!;
      for (const h of exc.hits) {
        charge(outlineSegments.length);
        const outBox = h.xMm < outlineBBox.minX - 0.1 || h.xMm > outlineBBox.maxX + 0.1 || h.yMm < outlineBBox.minY - 0.1 || h.yMm > outlineBBox.maxY + 0.1;
        if (outBox || (outlineValid && outlineSegments.length >= 3 && !pointInClosedOutline(h.xMm, h.yMm, outlineSegments, 0.1))) {
          oobCnt++; if (!firstOob) firstOob = { file: df.relativePath, x: h.xMm, y: h.yMm, tool: h.toolCode };
        }
        if (h.plated) {
          const span = spans.get(df);
          if (!span || !reliableLayers || incompleteDrills) {
            unknownRules.add('GBR-DRILL-ALIGNMENT');
            continue;
          }
          pthTot++;
          const aligned = new Set<number>();
          flashGrid.query(h.xMm, h.yMm, h.xMm, h.yMm, (fi) => {
            const fl = copperFlashes[fi];
            const layer = layerNumber(flashLayer.get(fl)!, copperFiles.length)!;
            if (span.includes(layer) && flashContainsPoint(fl, h.xMm, h.yMm)) aligned.add(layer);
          });
          if (aligned.size !== 2) pthMiss++;
        }
      }
      for (const s of exc.slots) {
        if (!slotOutline || !(s.widthMm > 0)) { unknownRules.add('GBR-DRILL-ALIGNMENT'); continue; }
        charge(3 * outlineSegments.length);
        // A swept disk fits iff its centreline is inside and stays at least
        // one tool radius from every boundary, including internal cutouts.
        let outside = false, borderline = false;
        for (const edge of outlineSegments) {
          const gap = segmentCoordsDist(s.x1Mm, s.y1Mm, s.x2Mm, s.y2Mm,
            edge.x1Mm, edge.y1Mm, edge.x2Mm, edge.y2Mm) - s.widthMm / 2;
          const error = edge.chordErrorMm ?? (edge.isArc ? 0.002 : 0);
          if (gap < -error - TOUCH_EPS) { outside = true; break; }
          if (gap <= error + TOUCH_EPS) borderline = true;
        }
        if (borderline && !outside) { unknownRules.add('GBR-DRILL-ALIGNMENT'); continue; }
        if (outside || !pointInClosedOutline(s.x1Mm, s.y1Mm, outlineSegments, TOUCH_EPS) ||
            !pointInClosedOutline(s.x2Mm, s.y2Mm, outlineSegments, TOUCH_EPS)) {
          oobCnt++;
          firstOob ??= { file: df.relativePath, x: s.x1Mm, y: s.y1Mm, tool: s.toolCode };
        }
      }
    }
    if (oobCnt > 0 && firstOob) {
      push('GBR-DRILL-ALIGNMENT', 'FAIL', 'critical', '钻孔坐标超出板框边界（疑似原点偏移或公英制单位错位）',
        `共有 ${oobCnt} 个钻孔/槽孔落在板框外（首个异常：${firstOob.file} ${firstOob.tool} @ ${fmtCoord(firstOob.x, firstOob.y)}，板框范围 X[${outlineBBox.minX.toFixed(2)}, ${outlineBBox.maxX.toFixed(2)}] Y[${outlineBBox.minY.toFixed(2)}, ${outlineBBox.maxY.toFixed(2)}]mm）。`,
        '统一 Gerber 与 Excellon 的坐标原点、前导/后导零抑制设置及公英制单位（推荐全部使用 Metric + 绝对坐标）。', ['Drill↔Outline'],
        { gerberLayers: [firstOob.file, ...(profileFiles[0] ? [profileFiles[0].relativePath] : [])], pcbRegion: { x: firstOob.x, y: firstOob.y, layer: firstOob.file } });
    } else if (pthTot >= 2 && pthMiss / pthTot >= 0.5) {
      push('GBR-DRILL-ALIGNMENT', 'FAIL', 'high', '大量金属化钻孔未与孔跨度两端的铜焊盘对齐（疑似钻孔偏移或镜像）',
        `${pthMiss}/${pthTot} 个金属化钻孔在起止铜层上未找到完整的对应焊盘，存在钻孔偏移或镜像导出风险。`,
        '在 CAM 查看器中叠加钻孔起止层铜箔与钻孔层，检查是否误选了镜像输出或不同原点。', ['Drill↔CopperPad'],
        { gerberLayers: drillFiles.map((f) => f.relativePath) });
    } else if (pthMiss) unknownRules.add('GBR-DRILL-ALIGNMENT');
  }

  // 5. GBR-COPPER-TRACE-WIDTH & 6. GBR-COPPER-CLEARANCE
  if (ambiguousLayers) {
    unknownRules.add('GBR-COPPER-TRACE-WIDTH');
    unknownRules.add('GBR-COPPER-CLEARANCE');
    unknownRules.add('GBR-COPPER-TO-EDGE');
  }
  if (!copperFiles.some(f => f.gerber?.segments.some(s => s.polarity === 'dark' && s.widthMm > 0)))
    unknownRules.add('GBR-COPPER-TRACE-WIDTH');
  if (!copperFiles.some(f => f.gerber && f.gerber.segments.length + f.gerber.flashes.length + f.gerber.regions.length >= 2))
    unknownRules.add('GBR-COPPER-CLEARANCE');
  const islands = new Map<GerberSegment | GerberFlash, number>();
  const copperGraphs: CopperGraph[] = [];
  let graphOffset = 0;
  const copperSegGrids: Array<{ cf: ClassifiedGerberFile; segs: GerberSegment[]; grid: SpatialGrid2D }> = [];
  if (copperFiles.length === 0) {
    unknownRules.add('GBR-COPPER-TRACE-WIDTH'); unknownRules.add('GBR-COPPER-CLEARANCE');
  } else {
    for (const cf of copperFiles) {
      const layer = cf.gerber;
      if (drillFiles.length && (!layer || layer.errors.length || layer.hasNegativePolarity || layer.unsupportedFeatures.length))
        unknownRules.add('GBR-DRILL-ANNULAR-RING');
      if (!layer || !layer.unit || layer.errors.length > 0 || layer.untrustedCoordinates) {
        unknownRules.add('GBR-COPPER-TRACE-WIDTH');
        unknownRules.add('GBR-COPPER-CLEARANCE');
        continue;
      }
      if (layer.hasNegativePolarity || layer.unsupportedFeatures.length > 0) {
        unknownRules.add('GBR-COPPER-TRACE-WIDTH');
        const reason = layer.hasNegativePolarity
          ? `铜层 ${cf.relativePath} 使用了负片极性（%LPC*% 或 FilePolarity=Negative，共 ${layer.clearObjectCount} 个反白对象）`
          : `铜层 ${cf.relativePath} 包含未展开的高级 Gerber 语法`;
        if (effectiveLimits) push('GBR-COPPER-CLEARANCE', 'UNKNOWN', 'medium', `负片极性/复杂语法阻断精确铜间距验证：${cf.relativePath}`,
          `${reason}。反白/减法图形会改变真实铜间距与残铜宽度，当前确定性矢量间距引擎不自动放行为 PASS，需 CAM 布尔运算复核。`,
          '建议使用正片极性（%LPD*%）重新导出 Gerber，或在板厂 CAM 工具中复核负片清除区域的真实线宽与间距。', ['Copper(LPC)'],
          { gerberLayers: [cf.relativePath] });
        if (layer.hasNegativePolarity) continue;
      }

      const darkSegs = layer.segments.filter((s) => s.polarity === 'dark');
      let minW = Infinity, worstSeg: GerberSegment | undefined, narrowCnt = 0;
      if (effectiveLimits) for (const s of darkSegs) {
        if (s.widthMm > 0 && s.widthMm < effectiveLimits.minTraceWidthMm - EPS) { narrowCnt++; if (s.widthMm < minW) { minW = s.widthMm; worstSeg = s; } }
      }
      if (effectiveLimits && narrowCnt > 0 && worstSeg) {
        push('GBR-COPPER-TRACE-WIDTH', 'FAIL', 'high', `铜线宽低于 ${effectiveLimits.profileName} 最小制程能力：${cf.relativePath}`,
          `${cf.relativePath} (${cf.role}) 检测到 ${narrowCnt} 段走线宽度不足，最窄 ${minW.toFixed(3)}mm @ ${fmtCoord(worstSeg.x1Mm, worstSeg.y1Mm)}→${fmtCoord(worstSeg.x2Mm, worstSeg.y2Mm)}，低于 ${effectiveLimits.profileName} (${effectiveLimits.conditions.layerCount}层/${effectiveLimits.conditions.copperOz}oz) 最小线宽 ${effectiveLimits.minTraceWidthMm.toFixed(3)}mm。`,
          `将细走线加宽至 ≥ ${effectiveLimits.minTraceWidthMm.toFixed(3)}mm（建议留余量），避免蚀刻断线。`, ['CopperTrack'],
          { gerberLayers: [cf.relativePath], pcbRegion: { x: (worstSeg.x1Mm + worstSeg.x2Mm) / 2, y: (worstSeg.y1Mm + worstSeg.y2Mm) / 2, layer: cf.relativePath } });
      }

      if (effectiveLimits && !layer.hasNegativePolarity && !layer.unsupportedFeatures.length) {
        const segGrid = new SpatialGrid2D(Math.max(1.0, effectiveLimits.minHoleToCopperMm * 4), darkSegs.length);
        for (let i = 0; i < darkSegs.length; i++) {
          const s = darkSegs[i], hw = s.widthMm / 2;
          segGrid.insert(i, Math.min(s.x1Mm, s.x2Mm) - hw, Math.min(s.y1Mm, s.y2Mm) - hw, Math.max(s.x1Mm, s.x2Mm) + hw, Math.max(s.y1Mm, s.y2Mm) + hw);
        }
        copperSegGrids.push({ cf, segs: darkSegs, grid: segGrid });
      }

      if (!layer.hasNegativePolarity && layer.unsupportedFeatures.length === 0) {
        const widthSegs = darkSegs.filter((s) => s.widthMm > 0);
        const darkFlashes = layer.flashes.filter((fl) => fl.polarity === 'dark');
        const darkRegions = layer.regions.filter((r) => r.polarity === 'dark' && r.points.length >= 3);
        const prims: CopperPrim[] = [];
        for (const s of widthSegs) {
          if (prims.length >= MAX_CLEARANCE_PRIMITIVES) break;
          const hw = s.widthMm / 2;
          prims.push({ kind: 0, seg: s, netName: s.netName, minX: Math.min(s.x1Mm, s.x2Mm) - hw, minY: Math.min(s.y1Mm, s.y2Mm) - hw, maxX: Math.max(s.x1Mm, s.x2Mm) + hw, maxY: Math.max(s.y1Mm, s.y2Mm) + hw });
        }
        for (const fl of darkFlashes) {
          if (prims.length >= MAX_CLEARANCE_PRIMITIVES) break;
          const r = flashEffectiveRadius(fl);
          prims.push({ kind: 1, fl, netName: fl.netName, minX: fl.xMm - r, minY: fl.yMm - r, maxX: fl.xMm + r, maxY: fl.yMm + r });
        }
        let regionCount = 0;
        for (const reg of darkRegions) {
          if (prims.length >= MAX_CLEARANCE_PRIMITIVES) break;
          const ir = indexRegion(reg); regionCount++;
          prims.push({ kind: 2, ir, netName: reg.netName, minX: ir.minX, minY: ir.minY, maxX: ir.maxX, maxY: ir.maxY });
        }
        const complete = prims.length === widthSegs.length + darkFlashes.length + darkRegions.length;
        if (!complete) {
          unknownRules.add('GBR-COPPER-CLEARANCE');
          if (drillFiles.length) unknownRules.add('GBR-DRILL-ANNULAR-RING');
        }

        const spacingLimit = effectiveLimits?.minTraceSpacingMm ?? 0;
        const n = prims.length, padMargin = Math.max(0.02, spacingLimit + 0.02);
        const grid = new SpatialGrid2D(Math.max(0.8, padMargin * 4), n);
        const parent = new Int32Array(n);
        for (let i = 0; i < n; i++) { parent[i] = i; const p = prims[i]; grid.insert(i, p.minX, p.minY, p.maxX, p.maxY); }
        const findRoot = (x: number): number => { let r = x; while (parent[r] !== r) r = parent[r]; while (parent[x] !== r) { const nxt = parent[x]; parent[x] = r; x = nxt; } return r; };

        const nearPairs: Array<[number, number, number]> = [];
        const uncertainPairs: Array<[number, number]> = [];
        const chordError = (p: CopperPrim) => p.kind === 0 && p.seg.isArc ? p.seg.chordErrorMm ?? 0.002 : 0;
        for (let i = 0; i < n; i++) {
          const a = prims[i];
          grid.query(a.minX - padMargin, a.minY - padMargin, a.maxX + padMargin, a.maxY + padMargin, (j) => {
            if (j <= i) return;
            const b = prims[j];
            if (a.maxX + padMargin < b.minX || b.maxX + padMargin < a.minX || a.maxY + padMargin < b.minY || b.maxY + padMargin < a.minY) return;
            const ra = findRoot(i), rb = findRoot(j);
            if (ra === rb) return;
            charge((a.kind === 2 ? a.ir.edges.length : 1) * (b.kind === 2 ? b.ir.edges.length : 1));
            const gap = copperPrimPairGap(a, b);
            // The true gap lies within the sum of the two chord error bounds.
            // Resolve uncertain contacts only if another proven path joins them.
            const error = chordError(a) + chordError(b);
            if (error && Math.abs(gap) <= error + TOUCH_EPS) {
              if (uncertainPairs.length >= 250_000) throw new GeometryBudgetError('CAM arc pair budget exceeded');
              uncertainPairs.push([i, j]);
              return;
            }
            // A small positive gap is still an etched gap, never a connection.
            if (gap <= TOUCH_EPS) {
              parent[ra] = rb;
            } else if (gap < spacingLimit - EPS) {
              if (nearPairs.length >= 250_000) throw new GeometryBudgetError('CAM pair budget exceeded');
              nearPairs.push([i, j, gap]);
            }
          });
        }

        let minClear = Infinity, worstLoc = '', shortCnt = 0, violCnt = 0;
        let worstClearPt: { x: number; y: number } | undefined;
        const netsByRoot = new Map<number, Set<string>>();
        for (let i = 0; i < n; i++) {
          const netName = prims[i].netName;
          if (!netName) continue;
          const root = findRoot(i);
          let set = netsByRoot.get(root);
          if (!set) netsByRoot.set(root, (set = new Set()));
          set.add(netName);
        }
        if (complete && drillFiles.length) {
          for (let i = 0; i < n; i++) {
            const p = prims[i], root = findRoot(i);
            if (p.kind === 2 || (netsByRoot.get(root)?.size ?? 0) > 1) continue;
            islands.set(p.kind === 0 ? p.seg : p.fl, root);
          }
        }
        const uncertainContact = uncertainPairs.some(([i, j]) => findRoot(i) !== findRoot(j));
        if (uncertainContact) unknownRules.add('GBR-COPPER-CLEARANCE');
        if (complete && !uncertainContact && !hasGeometryGaps(layer) && !layer.clearObjectCount &&
            darkFlashes.every(f => !f.holeDiameterMm && !f.clearOutlinesMm?.length)) {
          copperGraphs.push({ file: cf, prims, grid, root: findRoot, offset: graphOffset });
          graphOffset += prims.length;
        }
        for (const names of netsByRoot.values()) {
          if (names.size > 1) { shortCnt++; minClear = 0; worstLoc = `${cf.relativePath}: physically connected copper has conflicting X2 nets (${[...names].join(', ')})`; }
        }
        for (const [i, j, gap] of nearPairs) {
          const a = prims[i], b = prims[j];
          if (sameNet(a.netName, b.netName) || findRoot(i) === findRoot(j)) continue;
          violCnt++;
          if (gap < minClear) {
            minClear = gap; worstLoc = formatCopperPrimPairLoc(a, b);
            worstClearPt = { x: (a.minX + a.maxX + b.minX + b.maxX) / 4, y: (a.minY + a.maxY + b.minY + b.maxY) / 4 };
          }
        }
        if (effectiveLimits && (shortCnt > 0 || violCnt > 0)) {
          push('GBR-COPPER-CLEARANCE', 'FAIL', shortCnt > 0 ? 'critical' : 'high',
            shortCnt > 0 ? `铜层疑似短路或间距归零：${cf.relativePath}` : `铜间距低于 ${effectiveLimits.profileName} 最小制程能力：${cf.relativePath}`,
            `${cf.relativePath} (${cf.role}) 在合并同层走线、焊盘及 ${regionCount} 个铺铜区域的物理连通域后，检测到 ${shortCnt} 处疑似接触/短路、${violCnt} 处异网间距违规，最小间距 ${Math.max(0, minClear).toFixed(3)}mm（位置：${worstLoc}），低于 ${effectiveLimits.profileName} 最小间距 ${effectiveLimits.minTraceSpacingMm.toFixed(3)}mm。`,
            `将异网铜皮、焊盘和走线的间距拉开至 ≥ ${effectiveLimits.minTraceSpacingMm.toFixed(3)}mm；同网物理接触/重叠已先合并连通域。`, ['Copper↔Copper'],
            { gerberLayers: [cf.relativePath], ...(worstClearPt ? { pcbRegion: { ...worstClearPt, layer: cf.relativePath } } : {}) });
        }
      }
    }
  }

  const openBlocked = incompleteDrills || !trustedDrills.length ||
      (copperFiles.length > 1 && !trustedDrills.some(f => f.role === 'drill_pth')) ||
      pkg.jobFile?.filesAttributes.some(a => /^(?:Non)?Plated,/i.test(a.fileFunction ?? '') &&
        !pkg.files.some(f => f.relativePath === a.path.replace(/\\/g, '/').replace(/^\.\//, '') && f.excellon)) ||
      ambiguousLayers || emptyCopper || !outlineValid ||
      copperGraphs.length !== copperFiles.length || !byRole.has('copper_top') ||
      (copperFiles.length > 1 && !byRole.has('copper_bottom')) ||
      [...byRole].some(([role, files]) => role.startsWith('copper_') && files.length !== 1) ||
      (pkg.jobFile?.layerNumber !== undefined && pkg.jobFile.layerNumber !== copperGraphs.length) ||
      (snapshot.pcbStackup?.layerCount !== undefined && snapshot.pcbStackup.layerCount !== copperGraphs.length);
  if (!trustedDrills.length || ambiguousLayers || copperGraphs.length !== copperFiles.length) {
    unknownRules.add(OPEN_RULE);
  } else {
    const endpoints = options?.requiredEndpoints ??
      (options?.registeredPcb ? registeredEndpoints(snapshot, copperGraphs) : []);
    const openNets = checkOpenNets(spans, copperGraphs, trustedDrills, snapshot, !openBlocked, endpoints, charge);
    findings.push(...openNets.findings);
    if (openNets.incomplete) unknownRules.add(OPEN_RULE);
  }

  if (!effectiveLimits) {
    for (const r of ['GBR-COPPER-TRACE-WIDTH', 'GBR-COPPER-CLEARANCE', 'GBR-DRILL-ANNULAR-RING', 'GBR-COPPER-TO-EDGE', 'GBR-SOLDERMASK-SILKSCREEN']) {
      if (findings.some(f => f.ruleId === r)) continue;
      unknownRules.delete(r);
      naRules.add(r);
    }
    return { findings, unknownRules, naRules, blockedReason: 'No fab process profile selected; fab-threshold checks marked NOT_APPLICABLE.' };
  }

  // 7. GBR-DRILL-ANNULAR-RING
  if (drillFiles.length === 0) unknownRules.add('GBR-DRILL-ANNULAR-RING');
  else {
    let smallHoleCnt = 0, minHoleMm = Infinity, smallHoleLoc = '';
    let smallHoleMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    let badSlotCnt = 0, worstSlot = '';
    let worstSlotMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    let smallRingCnt = 0, minRingMm = Infinity, worstRing = '', worstRingLimit = 0;
    let worstRingMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    let worstHoleCuLimit = 0, conflictingFunctions = 0;
    if (!copperFiles.length || incompleteDrills || incompleteOuterCopper) unknownRules.add('GBR-DRILL-ANNULAR-RING');
    let holeCuCnt = 0, minHoleCu = Infinity, worstHoleCu = '';
    let worstHoleCuMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    let ambiguousContacts = 0, arcContacts = 0, firstContact = '', missingViaFaces = 0;
    let firstContactMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    const contactHoles = new Set<ExcellonDrillHit>();
    for (const df of trustedDrills) {
      const exc = df.excellon!;
      for (const h of exc.hits) {
        if (h.diameterMm < effectiveLimits.minDrillHoleMm - EPS) {
          smallHoleCnt++; if (h.diameterMm < minHoleMm) { minHoleMm = h.diameterMm; smallHoleLoc = `${df.relativePath} ${h.toolCode} @ ${fmtCoord(h.xMm, h.yMm)}`; smallHoleMeta = { gerberLayers: [df.relativePath], pcbRegion: { x: h.xMm, y: h.yMm, layer: df.relativePath } }; }
        }
        const padsByLayer = new Map<ClassifiedGerberFile, GerberFlash>();
        let via = viaHits.has(h), component = false;
        if (h.plated) {
          flashGrid.query(h.xMm, h.yMm, h.xMm, h.yMm, (fi) => {
            const fl = copperFlashes[fi], cf = flashLayer.get(fl)!;
            const d = Math.hypot(fl.xMm - h.xMm, fl.yMm - h.yMm);
            if (d > 0.02 && annulus(h, fl) < -h.diameterMm / 2) return;
            if (d <= 0.02) {
              via ||= fl.aperFunction?.split(',')[0] === 'ViaPad';
              component ||= fl.aperFunction?.split(',')[0] === 'ComponentPad';
            }
            const prior = padsByLayer.get(cf);
            if (!prior || annulus(h, fl) > annulus(h, prior)) padsByLayer.set(cf, fl);
          });
          if (via && component) { conflictingFunctions++; via = false; }
          const viaLimit = effectiveLimits.minViaAnnularRingMm;
          const required = via && viaLimit !== undefined
            ? Math.max(viaLimit, (effectiveLimits.minViaDiameterMm - h.diameterMm) / 2)
            : effectiveLimits.minAnnularRingMm;
          if (via && (!copperFiles.some(cf => cf.role === 'copper_top' && padsByLayer.has(cf)) ||
              !copperFiles.some(cf => cf.role === 'copper_bottom' && padsByLayer.has(cf)))) missingViaFaces++;
          let ring = Infinity, worstFace = '';
          for (const [cf, pad] of padsByLayer) {
            if (cf.role === 'copper_inner') continue;
            const width = annulus(h, pad);
            if (width < ring) { ring = width; worstFace = cf.relativePath; }
          }
          if (!Number.isFinite(ring) && (via || component || !copperFlashes.length)) unknownRules.add('GBR-DRILL-ANNULAR-RING');
          if (ring < required - EPS) {
            smallRingCnt++;
            if (ring < minRingMm) {
              minRingMm = ring; worstRingLimit = required;
              worstRing = `${via ? 'Via' : 'PTH'} ${df.relativePath} ${h.toolCode}, ${worstFace}, 孔径 ${h.diameterMm.toFixed(3)}mm @ ${fmtCoord(h.xMm, h.yMm)}`;
              worstRingMeta = { gerberLayers: [df.relativePath, worstFace], pcbRegion: { x: h.xMm, y: h.yMm, layer: worstFace || df.relativePath } };
            }
          }
        }
        for (const { cf, segs, grid } of copperSegGrids) {
          const pthLimit = cf.role === 'copper_inner' ? effectiveLimits.minInnerPthToCopperMm : effectiveLimits.minPthToTrackMm;
          const limit = h.plated && !via ? pthLimit ?? effectiveLimits.minHoleToCopperMm : effectiveLimits.minHoleToCopperMm;
          const searchR = h.diameterMm / 2 + limit + 0.01;
          const pad = padsByLayer.get(cf);
          const nearby: Array<{ seg: GerberSegment; gap: number }> = [];
          const attached: GerberSegment[] = [];
          grid.query(h.xMm - searchR, h.yMm - searchR, h.xMm + searchR, h.yMm + searchR, (si) => {
            const seg = segs[si];
            const gap = pointToSegmentDist(h.xMm, h.yMm, seg.x1Mm, seg.y1Mm, seg.x2Mm, seg.y2Mm) - h.diameterMm / 2 - seg.widthMm / 2;
            if (gap >= limit - EPS) return;
            // Some layers draw a plated connection directly to the drill center
            // without a separate flash. This does not apply to NPTH or pass-by traces.
            if (h.plated && !pad && Math.min(Math.hypot(seg.x1Mm - h.xMm, seg.y1Mm - h.yMm),
              Math.hypot(seg.x2Mm - h.xMm, seg.y2Mm - h.yMm)) <= 0.005) return;
            if (pad && !(pad.netName && seg.netName && pad.netName !== seg.netName)) {
              if (sameNet(pad.netName, seg.netName)) return;
              // A plated hole's own trace can bend just outside its pad. Compare
              // actual endpoints on this layer rather than waiving a fixed radius.
              if (segmentEndpointInsideFlash(seg, pad)) { attached.push(seg); return; }
            }
            nearby.push({ seg, gap });
          });
          for (const { seg, gap } of nearby) {
            if (pad && !(pad.netName && seg.netName && pad.netName !== seg.netName)) {
              if (attached.some((s) => endpointsTouch(s, seg) && !(s.netName && seg.netName && s.netName !== seg.netName))) continue;
              if (segmentToFlashDist(seg, pad) <= seg.widthMm / 2) {
                // A mid-span contact without net identity can be a tap or a short.
                const proof = options?.registeredPcb && islands.has(pad) && islands.get(pad) === islands.get(seg)
                  ? pourContact(snapshot, cf, h, seg) : undefined;
                if (proof && (!pad.netName || pad.netName === proof.viaNet) && (!seg.netName || seg.netName === proof.pourNet)) {
                  if (proof.viaNet !== proof.pourNet) {
                    push('GBR-DRILL-ANNULAR-RING', 'FAIL', 'critical', '过孔接触异网铺铜边界',
                      `${cf.relativePath} ${fmtCoord(h.xMm, h.yMm)} 过孔 ${proof.viaNet} 接触 ${proof.pourNet} 铺铜边界。`,
                      '请核对网络、避空和导出版本。', ['Drill↔CopperTrack'],
                      { gerberLayers: [df.relativePath, cf.relativePath], pcbRegion: { x: h.xMm, y: h.yMm, layer: cf.relativePath } });
                  } else {
                    confirmedHoles.add(h);
                    confirmedSegments++;
                  }
                  continue;
                }
                ambiguousContacts++;
                if (seg.isArc) arcContacts++;
                contactHoles.add(h);
                if (!firstContact) {
                  firstContact = `${df.relativePath} ${h.toolCode} @ ${fmtCoord(h.xMm, h.yMm)} vs ${cf.relativePath}`;
                  firstContactMeta = { gerberLayers: [df.relativePath, cf.relativePath], pcbRegion: { x: h.xMm, y: h.yMm, layer: cf.relativePath } };
                }
                continue;
              }
              // Only a verified same-layer path can explain a nearby non-contacting
              // segment. Direct unlabeled mid-span contacts above stay ambiguous.
              if (islands.has(pad) && islands.get(pad) === islands.get(seg)) continue;
            }
            holeCuCnt++;
            if (gap < minHoleCu) {
              minHoleCu = gap; worstHoleCuLimit = limit;
              worstHoleCu = `${df.relativePath} ${h.toolCode} @ ${fmtCoord(h.xMm, h.yMm)} vs ${cf.relativePath}`;
              worstHoleCuMeta = { gerberLayers: [df.relativePath, cf.relativePath], pcbRegion: { x: h.xMm, y: h.yMm, layer: cf.relativePath } };
            }
          }
        }
      }
      if (exc.slots.length && exc.platedSource === 'default_pth') {
        push('GBR-DRILL-ANNULAR-RING', 'UNKNOWN', 'medium', '槽孔镀层未声明',
          `${df.relativePath} 中 ${exc.slots.length} 个槽孔缺少金属化证据，无法套用 PTH 槽宽与长宽比限制。`,
          '请核对 PTH/NPTH 钻孔分表或 .gbrjob FileFunction。', ['Slot'], { gerberLayers: [df.relativePath] });
        continue;
      }
      for (const s of exc.slots) {
        if (s.plated && (s.widthMm < effectiveLimits.minPlatedSlotWidthMm - EPS || s.lengthMm < s.widthMm * 2 - EPS)) {
          badSlotCnt++;
          if (!worstSlot) {
            worstSlot = `${df.relativePath} ${s.toolCode} 槽宽 ${s.widthMm.toFixed(3)}mm × 长 ${s.lengthMm.toFixed(3)}mm @ ${fmtCoord(s.x1Mm, s.y1Mm)}`;
            worstSlotMeta = { gerberLayers: [df.relativePath], pcbRegion: { x: (s.x1Mm + s.x2Mm) / 2, y: (s.y1Mm + s.y2Mm) / 2, layer: df.relativePath } };
          }
        }
      }
    }
    if (smallHoleCnt > 0) push('GBR-DRILL-ANNULAR-RING', 'FAIL', 'high', `钻孔孔径低于 ${effectiveLimits.profileName} 最小钻孔能力`, `检测到 ${smallHoleCnt} 个过小钻孔，最小孔径 ${minHoleMm.toFixed(3)}mm（${smallHoleLoc}），低于最小要求 ${effectiveLimits.minDrillHoleMm.toFixed(3)}mm。`, `增大钻孔直径至 ≥ ${effectiveLimits.minDrillHoleMm.toFixed(3)}mm。`, ['Drill'], smallHoleMeta);
    if (badSlotCnt > 0) push('GBR-DRILL-ANNULAR-RING', 'FAIL', 'high', `金属化槽孔尺寸不符合 ${effectiveLimits.profileName} 制造能力`, `检测到 ${badSlotCnt} 个不合规槽孔（首个：${worstSlot}），要求最小金属化槽宽 ≥ ${effectiveLimits.minPlatedSlotWidthMm.toFixed(2)}mm 且槽长 ≥ 2×槽宽。`, `加宽金属化槽孔至 ≥ ${effectiveLimits.minPlatedSlotWidthMm.toFixed(2)}mm 并确保长宽比 ≥ 2:1。`, ['PlatedSlot'], worstSlotMeta);
    if (missingViaFaces) push('GBR-DRILL-ANNULAR-RING', 'UNKNOWN', 'high', '过孔两面孔环未完整核实',
      `${missingViaFaces} 个过孔未在两面铜层同时找到可测量的焊盘，无法确认最小孔环。`,
      '请核对钻孔层对和两面铜层图形，确认是否为盲埋孔或由填充图形构成焊环。', ['Drill↔Pad'], { gerberLayers: drillFiles.map((f) => f.relativePath) });
    if (conflictingFunctions) push('GBR-DRILL-ANNULAR-RING', 'UNKNOWN', 'high', '金属化孔的用途标注冲突',
      `${conflictingFunctions} 个孔同时存在 Via 与 ComponentPad 证据，已保留较严格的插件孔要求。`,
      '请核对 X2 焊盘属性和钻孔分表。', ['Drill↔Pad'], { gerberLayers: drillFiles.map((f) => f.relativePath) });
    if (smallRingCnt > 0) push('GBR-DRILL-ANNULAR-RING', 'FAIL', 'high', '金属化孔环（Annular Ring）宽度不足',
      `检测到 ${smallRingCnt} 个焊盘孔环过小，最小单边孔环 ${Math.max(0, minRingMm).toFixed(3)}mm（${worstRing}），低于 ${effectiveLimits.profileName} 对该孔的最小要求 ${worstRingLimit.toFixed(3)}mm。`,
      '核对过孔与插件孔分类，检查两面焊盘，增大焊盘外径或减小钻孔直径。', ['Drill↔Pad'], worstRingMeta);
    if (ambiguousContacts > 0) push('GBR-DRILL-ANNULAR-RING', 'UNKNOWN', 'high', '金属化孔焊盘与走线中段接触，网络关系待核实',
      `涉及 ${contactHoles.size} 个钻孔，共 ${ambiguousContacts} 段铜线中段接触同层孔焊盘，其中 ${arcContacts} 段来自圆弧离散。缺少可确认的网络标识（首处 ${firstContact}）。`,
      '请对照 PCB 网表复核接触位置是否属于同一网络。', ['Drill↔CopperTrack'], firstContactMeta);
    if (holeCuCnt > 0) push('GBR-DRILL-ANNULAR-RING', 'FAIL', 'high', '钻孔边到邻近铜线间距不足', `检测到 ${holeCuCnt} 处孔边到铜线间距违规，最小 ${Math.max(0, minHoleCu).toFixed(3)}mm（${worstHoleCu}），低于 ${worstHoleCuLimit.toFixed(3)}mm。`, `将邻近铜线避让钻孔边缘 ≥ ${worstHoleCuLimit.toFixed(2)}mm，防止钻孔偏位导致破孔短路。`, ['Drill↔CopperTrack'], worstHoleCuMeta);
  }

  // 8. GBR-COPPER-TO-EDGE
  if (!outlineValid || outlineSegments.length === 0 || copperFiles.length === 0) unknownRules.add('GBR-COPPER-TO-EDGE');
  else {
    const edgeMargin = effectiveLimits.minCopperToEdgeMm + 0.01;
    const outlineGrid = new SpatialGrid2D(Math.max(1.0, edgeMargin * 4), outlineSegments.length);
    for (let i = 0; i < outlineSegments.length; i++) {
      const o = outlineSegments[i];
      outlineGrid.insert(i, Math.min(o.x1Mm, o.x2Mm), Math.min(o.y1Mm, o.y2Mm), Math.max(o.x1Mm, o.x2Mm), Math.max(o.y1Mm, o.y2Mm));
    }
    let edgeCnt = 0, minEdge = Infinity, worstEdge = '';
    let worstEdgeMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
    for (const cf of copperFiles) {
      const layer = cf.gerber;
      if (!layer || hasGeometryGaps(layer) || layer.hasNegativePolarity) unknownRules.add('GBR-COPPER-TO-EDGE');
      if (!layer || hasGeometryGaps(layer) || layer.hasNegativePolarity || layer.untrustedCoordinates) continue;
      const checkInside = (x: number, y: number) => {
        charge(outlineSegments.length);
        if (!pointInClosedOutline(x, y, outlineSegments, 0)) {
          edgeCnt++; minEdge = 0;
          worstEdge = cf.relativePath + ' outside profile @ ' + fmtCoord(x, y);
          worstEdgeMeta = { gerberLayers: [cf.relativePath], pcbRegion: { x, y, layer: cf.relativePath } };
        }
      };
      for (const region of layer.regions) {
        if (region.polarity !== 'dark') continue;
        if (region.points.length < 3) { unknownRules.add('GBR-COPPER-TO-EDGE'); continue; }
        const ir = indexRegion(region);
        checkInside(region.points[0].xMm, region.points[0].yMm);
        // A slot fully surrounded by copper has no boundary crossing.
        outlineGrid.query(ir.minX - edgeMargin, ir.minY - edgeMargin, ir.maxX + edgeMargin, ir.maxY + edgeMargin, oi => {
          charge(ir.edges.length * 3);
          const os = outlineSegments[oi];
          const gap = segmentToRegionGap(os, ir);
          if (gap >= effectiveLimits.minCopperToEdgeMm - EPS) return;
          edgeCnt++;
          if (gap < minEdge) {
            minEdge = gap;
            worstEdge = cf.relativePath + ' region @ ' + fmtCoord(os.x1Mm, os.y1Mm);
            worstEdgeMeta = { gerberLayers: [cf.relativePath], pcbRegion: { x: os.x1Mm, y: os.y1Mm, layer: cf.relativePath } };
          }
        });
      }
      for (const s of layer.segments) {
        if (s.polarity !== 'dark') continue;
        checkInside(s.x1Mm, s.y1Mm);
        const pad = s.widthMm / 2 + edgeMargin;
        outlineGrid.query(Math.min(s.x1Mm, s.x2Mm) - pad, Math.min(s.y1Mm, s.y2Mm) - pad, Math.max(s.x1Mm, s.x2Mm) + pad, Math.max(s.y1Mm, s.y2Mm) + pad, (oi) => {
          const gap = segmentToSegmentDist(s, outlineSegments[oi]) - s.widthMm / 2;
          if (gap < effectiveLimits.minCopperToEdgeMm - EPS) { edgeCnt++; if (gap < minEdge) { minEdge = gap; worstEdge = `${cf.relativePath} trace @ ${fmtCoord(s.x1Mm, s.y1Mm)}`; worstEdgeMeta = { gerberLayers: [cf.relativePath, ...(profileFiles[0] ? [profileFiles[0].relativePath] : [])], pcbRegion: { x: (s.x1Mm + s.x2Mm) / 2, y: (s.y1Mm + s.y2Mm) / 2, layer: cf.relativePath } }; } }
        });
      }
      for (const fl of layer.flashes) {
        if (fl.polarity !== 'dark') continue;
        checkInside(fl.xMm, fl.yMm);
        const r = flashEffectiveRadius(fl), pad = r + edgeMargin;
        outlineGrid.query(fl.xMm - pad, fl.yMm - pad, fl.xMm + pad, fl.yMm + pad, (oi) => {
          const os = outlineSegments[oi];
          const gap = segmentToFlashDist(os, fl);
          if (gap < effectiveLimits.minCopperToEdgeMm - EPS) { edgeCnt++; if (gap < minEdge) { minEdge = gap; worstEdge = `${cf.relativePath} pad @ ${fmtCoord(fl.xMm, fl.yMm)}`; worstEdgeMeta = { gerberLayers: [cf.relativePath, ...(profileFiles[0] ? [profileFiles[0].relativePath] : [])], pcbRegion: { x: fl.xMm, y: fl.yMm, layer: cf.relativePath } }; } }
        });
      }
    }
    if (edgeCnt > 0) {
      push('GBR-COPPER-TO-EDGE', 'FAIL', 'high', `铜箔距板边距离小于 ${effectiveLimits.profileName} 最小安全距离`,
        `检测到 ${edgeCnt} 处铜箔距板框过近，最小净距 ${Math.max(0, minEdge).toFixed(3)}mm（${worstEdge}），低于 CNC 锣边最小要求 ${effectiveLimits.minCopperToEdgeMm.toFixed(2)}mm。`,
        `将走线/焊盘/铺铜内缩至距板框 ≥ ${effectiveLimits.minCopperToEdgeMm.toFixed(2)}mm（V-cut 拼板建议 ≥ 0.40mm）。`, ['Copper↔Outline'], worstEdgeMeta);
    }
  }

  // 9. GBR-SOLDERMASK-SILKSCREEN
  const smPairs = [
    { side: 'Top', mask: byRole.get('soldermask_top')?.[0], silk: byRole.get('silkscreen_top')?.[0] },
    { side: 'Bottom', mask: byRole.get('soldermask_bottom')?.[0], silk: byRole.get('silkscreen_bottom')?.[0] },
  ];
  if (ambiguousLayers) unknownRules.add('GBR-SOLDERMASK-SILKSCREEN');
  else if (!smPairs.some((p) => p.mask?.gerber || p.silk?.gerber)) naRules.add('GBR-SOLDERMASK-SILKSCREEN');
  else {
    for (const pair of smPairs) {
      const maskLayer = pair.mask?.gerber, silkLayer = pair.silk?.gerber;
      if ((maskLayer && hasGeometryGaps(maskLayer)) || (silkLayer && hasGeometryGaps(silkLayer)))
        unknownRules.add('GBR-SOLDERMASK-SILKSCREEN');
      const openings = maskLayer && !maskLayer.untrustedCoordinates && maskLayer.unit && !maskLayer.errors.length
        ? maskLayer.flashes.filter((f) => f.polarity === 'dark') : [];
      let openingGrid: SpatialGrid2D | undefined;
      if (openings.length > 0) {
        const lim = effectiveLimits.minSolderMaskBridgeMm;
        openingGrid = new SpatialGrid2D(Math.max(0.8, lim * 4), openings.length);
        for (let i = 0; i < openings.length; i++) { const o = openings[i], r = flashEffectiveRadius(o); openingGrid.insert(i, o.xMm - r, o.yMm - r, o.xMm + r, o.yMm + r); }
        let thinCnt = 0, minBr = Infinity, brLoc = '';
        let brMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
        for (let i = 0; i < openings.length; i++) {
          const a = openings[i], pad = flashEffectiveRadius(a) + lim + 0.01;
          openingGrid.query(a.xMm - pad, a.yMm - pad, a.xMm + pad, a.yMm + pad, (j) => {
            if (j <= i) return;
            const b = openings[j], gap = flashToFlashGap(a, b);
            if (gap > 0.005 && gap < lim - EPS) {
              thinCnt++;
              if (gap < minBr) {
                minBr = gap;
                brLoc = `${pair.mask!.relativePath} @ ${fmtCoord(a.xMm, a.yMm)} & ${fmtCoord(b.xMm, b.yMm)}`;
                brMeta = { gerberLayers: [pair.mask!.relativePath], pcbRegion: { x: (a.xMm + b.xMm) / 2, y: (a.yMm + b.yMm) / 2, layer: pair.mask!.relativePath } };
              }
            }
          });
        }
        if (thinCnt > 0) {
          push('GBR-SOLDERMASK-SILKSCREEN', 'RISK', 'medium', `${pair.side} 阻焊桥（Solder Mask Dam）宽度不足`,
            `检测到 ${thinCnt} 处阻焊开窗间阻焊桥过窄，最小 ${minBr.toFixed(3)}mm（${brLoc}），低于 ${effectiveLimits.conditions.solderMaskColor} 油墨最小阻焊桥能力 ${lim.toFixed(2)}mm，回流焊易发生连锡。`,
            `减小阻焊开窗单边扩张或选用绿色阻焊油墨，保证焊盘间阻焊桥 ≥ ${lim.toFixed(2)}mm。`, ['SoldermaskDam'], brMeta);
        }
      }
      if (silkLayer && !silkLayer.untrustedCoordinates && silkLayer.unit && !silkLayer.errors.length) {
        let thinSilk = 0, minSilk = Infinity, onPad = 0, firstOnPad = '';
        let thinSilkMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
        let onPadMeta: { gerberLayers: string[]; pcbRegion: { x: number; y: number; layer: string } } | undefined;
        for (const s of silkLayer.segments) {
          if (s.polarity !== 'dark') continue;
          if (s.widthMm > 0 && s.widthMm < effectiveLimits.minSilkscreenWidthMm - EPS) {
            thinSilk++;
            if (s.widthMm < minSilk) {
              minSilk = s.widthMm;
              thinSilkMeta = { gerberLayers: [pair.silk!.relativePath], pcbRegion: { x: (s.x1Mm + s.x2Mm) / 2, y: (s.y1Mm + s.y2Mm) / 2, layer: pair.silk!.relativePath } };
            }
          }
          if (openingGrid) {
            const hw = s.widthMm / 2;
            openingGrid.query(Math.min(s.x1Mm, s.x2Mm) - hw, Math.min(s.y1Mm, s.y2Mm) - hw, Math.max(s.x1Mm, s.x2Mm) + hw, Math.max(s.y1Mm, s.y2Mm) + hw, (oi) => {
              const op = openings[oi];
              if (segmentToFlashDist(s, op) < hw - 0.01) {
                onPad++;
                if (!firstOnPad) {
                  firstOnPad = `${pair.silk!.relativePath} @ ${fmtCoord(s.x1Mm, s.y1Mm)} 覆盖开窗 ${fmtCoord(op.xMm, op.yMm)}`;
                  onPadMeta = { gerberLayers: [pair.silk!.relativePath, pair.mask!.relativePath], pcbRegion: { x: (s.x1Mm + s.x2Mm) / 2, y: (s.y1Mm + s.y2Mm) / 2, layer: pair.silk!.relativePath } };
                }
                return true;
              }
            });
          }
        }
        if (onPad > 0) push('GBR-SOLDERMASK-SILKSCREEN', 'RISK', 'medium', `${pair.side} 丝印上焊盘（Silkscreen Over Pad）`, `检测到 ${onPad} 段丝印线条落入阻焊开窗/焊盘区域（首个：${firstOnPad}），可能影响焊接润湿或被板厂自动削字。`, '调整丝印位置避开焊盘阻焊开窗区域（建议保持 ≥ 0.15mm 间距）。', ['Silkscreen↔Pad'], onPadMeta);
        if (thinSilk > 0) push('GBR-SOLDERMASK-SILKSCREEN', 'RISK', 'low', `${pair.side} 丝印线宽低于 ${effectiveLimits.profileName} 最小可印线宽`, `检测到 ${thinSilk} 段丝印线宽过细，最细 ${minSilk.toFixed(3)}mm，低于最小要求 ${effectiveLimits.minSilkscreenWidthMm.toFixed(2)}mm，成品字符可能模糊不清。`, `将丝印线宽调整至 ≥ ${effectiveLimits.minSilkscreenWidthMm.toFixed(2)}mm（6mil）。`, ['Silkscreen'], thinSilkMeta);
      }
    }
  }

  const contactNote = confirmedSegments
    ? `PCB 同层铺铜轮廓与过孔网络相符，核对了 ${confirmedHoles.size} 个孔的 ${confirmedSegments} 段接触。` : undefined;
  return { findings, unknownRules, naRules, effectiveLimits, contactNote };
}
