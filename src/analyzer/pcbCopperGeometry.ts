// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbCopperAreaSummary, PcbPadSummary, PcbTraceSegment, PcbViaRecord } from '../collector/lcedaCollector.ts';
import { segmentCoordsDist } from './geometry2d.ts';

type Point = { xMil: number; yMil: number };
type Edge = Pick<PcbTraceSegment, 'x1Mil' | 'y1Mil' | 'x2Mil' | 'y2Mil'>;

// Round-ended segments also represent circular vias and oblong pads. For rectangles
// widthMil is the enclosing circle used by the index only, never the measured distance.
export type CopperFeature = PcbTraceSegment & { kind?: 'via' | 'pad'; corners?: Point[]; incomplete?: boolean };

export function* copperFeatures(
  segments: PcbTraceSegment[], pads: PcbPadSummary[], vias: PcbViaRecord[], layerCount: number,
): Generator<CopperFeature> {
  for (const seg of segments) yield seg.estimatedSize || !(seg.widthMil > 0) ? { ...seg, incomplete: true } : seg;
  const layers = [1, 2, ...Array.from({ length: Math.min(layerCount, 34) - 2 }, (_, i) => 15 + i)];
  for (const via of vias) {
    const { net, id, xMil, yMil, diameterMil } = via;
    if (!net) continue;
    for (const layer of via.layers?.length ? via.layers : layers) {
      yield { kind: 'via', net, id, layer, x1Mil: xMil, x2Mil: xMil, y1Mil: yMil, y2Mil: yMil,
        widthMil: diameterMil, incomplete: via.estimatedSize || !(diameterMil > 0) };
    }
  }
  for (const p of pads) {
    if (!p.net) continue;
    const { xMil: x, yMil: y, padWidthMil: w = 0, padHeightMil: h = 0 } = p;
    const angle = (p.rotationDeg ?? 0) * Math.PI / 180;
    const c = Math.cos(angle), s = Math.sin(angle);
    const rotate = (u: number, v: number) => ({ xMil: x + u * c - v * s, yMil: y + u * s + v * c });
    const f: CopperFeature = { kind: 'pad', id: p.id || p.designator + '.' + p.pinNumber, net: p.net,
      layer: p.layer, x1Mil: x, y1Mil: y, x2Mil: x, y2Mil: y, widthMil: Math.hypot(w, h) };
    if (p.estimatedSize || !(w > 0 && h > 0)) f.incomplete = true;
    else if (p.shape === 'rect') {
      f.corners = [rotate(-w/2, -h/2), rotate(w/2, -h/2), rotate(w/2, h/2), rotate(-w/2, h/2)];
    } else if (p.shape === 'oval' || (p.shape === 'ellipse' && w === h)) {
      f.widthMil = Math.min(w, h);
      const u = (w - f.widthMil) / 2, v = (h - f.widthMil) / 2;
      const a = rotate(-u, -v), b = rotate(u, v);
      f.x1Mil = a.xMil; f.y1Mil = a.yMil; f.x2Mil = b.xMil; f.y2Mil = b.yMil;
    } else f.incomplete = true;
    if (p.layer === 12) {
      for (const layer of layers) yield { ...f, layer };
    } else yield f;
  }
}

function edges(f: CopperFeature): Edge[] {
  const pts = f.corners;
  if (!pts) return [f];
  return pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length];
    return { x1Mil: a.xMil, y1Mil: a.yMil, x2Mil: b.xMil, y2Mil: b.yMil };
  });
}

function insideRect(x: number, y: number, sides: Edge[]): boolean {
  return sides.every((e) => (e.x2Mil - e.x1Mil) * (y - e.y1Mil) >= (e.y2Mil - e.y1Mil) * (x - e.x1Mil));
}

export function copperDistanceMil(a: CopperFeature, b: CopperFeature): number {
  const as = edges(a), bs = edges(b);
  if ((a.corners && insideRect(b.x1Mil, b.y1Mil, as)) || (b.corners && insideRect(a.x1Mil, a.y1Mil, bs))) return 0;
  let d = Infinity;
  for (const m of as) for (const n of bs) {
    d = Math.min(d, segmentCoordsDist(m.x1Mil, m.y1Mil, m.x2Mil, m.y2Mil, n.x1Mil, n.y1Mil, n.x2Mil, n.y2Mil));
  }
  return Math.max(0, d - ((a.corners ? 0 : a.widthMil) + (b.corners ? 0 : b.widthMil)) / 2);
}

// Project the trace to [0, 1]. Every crossing of a contour toggles the fill
// state inside its region. Merging the resulting intervals preserves even narrow
// slots and handles traces whose endpoints are both outside the copper.
type Interval = [number, number];
function coverageIntervals(seg: PcbTraceSegment, rings: Point[][]): Interval[] {
  const dx = seg.x2Mil - seg.x1Mil, dy = seg.y2Mil - seg.y1Mil;
  const len2 = dx * dx + dy * dy;
  const crossings: number[] = [], intervals: Interval[] = [];
  for (const ring of rings) {
    if (ring.length < 3) continue;
    let a = ring[ring.length - 1];
    let sideA = (a.yMil - seg.y1Mil) * dx - (a.xMil - seg.x1Mil) * dy;
    for (const b of ring) {
      const sideB = (b.yMil - seg.y1Mil) * dx - (b.xMil - seg.x1Mil) * dy;
      if ((sideA > 0) !== (sideB > 0) || (sideA === 0 && sideB === 0)) {
        const ta = ((a.xMil - seg.x1Mil) * dx + (a.yMil - seg.y1Mil) * dy) / len2;
        const tb = ((b.xMil - seg.x1Mil) * dx + (b.yMil - seg.y1Mil) * dy) / len2;
        if (sideA === sideB) intervals.push([Math.min(ta, tb), Math.max(ta, tb)]);
        else crossings.push(ta + (tb - ta) * sideA / (sideA - sideB));
      }
      a = b; sideA = sideB;
    }
  }
  crossings.sort((a, b) => a - b);
  for (let i = 1; i < crossings.length; i += 2) intervals.push([crossings[i-1], crossings[i]]);
  return intervals;
}

function firstGap(intervals: Interval[]): number | null {
  let end = 0;
  for (const [lo, hi] of intervals.sort((a, b) => a[0] - b[0])) {
    if (lo > end + 1e-9) return (end + Math.min(lo, 1)) / 2;
    end = Math.max(end, hi);
    if (end >= 1 - 1e-9) return null;
  }
  return (end + 1) / 2;
}

export function referencePlaneGap(seg: PcbTraceSegment, areas: PcbCopperAreaSummary[]): Point | 'unknown' | null {
  const known: Interval[] = [], possible: Interval[] = [];
  for (const area of areas) {
    const b = area.bboxMil;
    if (b && (b.maxX < Math.min(seg.x1Mil, seg.x2Mil) || b.minX > Math.max(seg.x1Mil, seg.x2Mil) ||
        b.maxY < Math.min(seg.y1Mil, seg.y2Mil) || b.minY > Math.max(seg.y1Mil, seg.y2Mil))) continue;
    if (area.contoursMil?.length) {
      const intervals = coverageIntervals(seg, area.contoursMil);
      (area.outlineOnly ? possible : known).push(...intervals);
    } else if (b) {
      possible.push(...coverageIntervals(seg, [[
        { xMil: b.minX, yMil: b.minY }, { xMil: b.maxX, yMil: b.minY },
        { xMil: b.maxX, yMil: b.maxY }, { xMil: b.minX, yMil: b.maxY },
      ]]));
    } else possible.push([0, 1]);
  }
  if (firstGap(known) === null) return null;
  const t = firstGap([...known, ...possible]);
  if (t === null || areas.length === 0) return 'unknown';
  return { xMil: seg.x1Mil + t * (seg.x2Mil - seg.x1Mil), yMil: seg.y1Mil + t * (seg.y2Mil - seg.y1Mil) };
}
