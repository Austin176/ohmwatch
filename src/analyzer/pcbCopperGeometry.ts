// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbCopperAreaSummary, PcbPadSummary, PcbTraceSegment, PcbViaRecord, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { segmentCoordsDist, segmentsIntersect, pointToSegmentDist } from './geometry2d.ts';

// A failed API or a truncated sample can establish a measured violation, but
// cannot establish the absence of a pad, component, via or connection.
export function incompletePcbGeometry(s: ProjectSnapshot) {
  const failed = (pattern: RegExp) => s.pcbDrcApiFailures?.some(f => f.startsWith('pcb_collect:') || pattern.test(f));
  const issues = s.pcbDrillIssues ?? [];
  const components = failed(/^pcb_PrimitiveComponent\.getAll:/);
  const pads = components || failed(/^pcb_PrimitivePad\.getAll:/) ||
    issues.some(i => /^(PAD_LIMIT_|INVALID_PAD_POSITION|PAD_READ_FAILED|PAD_OWNER_UNAVAILABLE)/.test(i));
  const vias = failed(/^pcb_PrimitiveVia\.getAll:/) || issues.some(i => /^(VIA_|INVALID_VIA_)/.test(i)) ||
    (s.pcbVias?.length ?? 0) < (s.pcbRouting?.totalVias ?? 0) ||
    !!s.pcbVias?.some(v => v.estimatedSize || !(v.holeDiameterMil > 0 && v.diameterMil > 0));
  const drills = components || failed(/^pcb_PrimitivePad\.getAll:/) || vias || issues.some(i => i !== 'PAD_OWNER_UNAVAILABLE');
  return { components, pads, vias, drills };
}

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
    // The general-purpose intersection predicate has a layout tolerance.
    // Connectivity must retain positive gaps, including between rectangle edges.
    if (segmentsIntersect(m.x1Mil, m.y1Mil, m.x2Mil, m.y2Mil, n.x1Mil, n.y1Mil, n.x2Mil, n.y2Mil, 0)) return 0;
    d = Math.min(d,
      pointToSegmentDist(m.x1Mil, m.y1Mil, n.x1Mil, n.y1Mil, n.x2Mil, n.y2Mil),
      pointToSegmentDist(m.x2Mil, m.y2Mil, n.x1Mil, n.y1Mil, n.x2Mil, n.y2Mil),
      pointToSegmentDist(n.x1Mil, n.y1Mil, m.x1Mil, m.y1Mil, m.x2Mil, m.y2Mil),
      pointToSegmentDist(n.x2Mil, n.y2Mil, m.x1Mil, m.y1Mil, m.x2Mil, m.y2Mil));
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
      if (a.xMil === b.xMil && a.yMil === b.yMil) continue;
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

export function onReferenceCopper(via: PcbViaRecord, area: PcbCopperAreaSummary): boolean {
  if (via.estimatedSize || via.net !== area.net || area.outlineOnly || !area.contoursMil ||
      (via.layers && !via.layers.includes(area.layer))) return false;
  const { xMil: x, yMil: y } = via;
  const b = area.bboxMil;
  if (b && (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY)) return false;
  let inside = false;
  for (const ring of area.contoursMil) {
    if (ring.length < 3) continue;
    let prev = ring[ring.length - 1];
    for (const p of ring) {
      if ((p.yMil > y) !== (prev.yMil > y) && x < p.xMil + (y - p.yMil) * (prev.xMil - p.xMil) / (prev.yMil - p.yMil))
        inside = !inside;
      prev = p;
    }
  }
  return inside;
}

// A continuous strip is bounded by the nearest contour edge, including
// internal slots. Do not add trace width again where it overlaps the fill.
export function supportedWidthMil(t: PcbTraceSegment, areas: PcbCopperAreaSummary[]) {
  let width = t.widthMil;
  for (const a of areas) {
    if (a.layer !== t.layer || a.net !== t.net || a.outlineOnly || !a.contoursMil?.length ||
        firstGap(coverageIntervals(t, a.contoursMil))) continue;
    let radius = Infinity;
    for (const ring of a.contoursMil) {
      let prev = ring.at(-1);
      if (!prev || ring.length < 3) { radius = 0; break; }
      for (const p of ring) {
        if (p.xMil !== prev.xMil || p.yMil !== prev.yMil)
          radius = Math.min(radius, segmentCoordsDist(t.x1Mil, t.y1Mil, t.x2Mil, t.y2Mil, prev.xMil, prev.yMil, p.xMil, p.yMil));
        prev = p;
      }
    }
    if (Number.isFinite(radius)) width = Math.max(width, 2 * radius);
  }
  return width;
}

function firstGap(intervals: Interval[]): Interval | null {
  let end = 0;
  for (const [lo, hi] of intervals.sort((a, b) => a[0] - b[0])) {
    if (lo > end + 1e-9) return [end, Math.min(lo, 1)];
    end = Math.max(end, hi);
    if (end >= 1 - 1e-9) return null;
  }
  return [end, 1];
}

// Only recognize a small, isolated circular void concentric with a measured
// signal via. A slot, merged void or foreign antipad is still a potential split.
function localAntipad(seg: PcbTraceSegment, area: PcbCopperAreaSummary, fill: Interval[], vias: PcbViaRecord[]) {
  if (!area.contoursMil || area.contoursMil.length < 2) return;
  for (const via of vias) {
    if (via.net !== seg.net || via.estimatedSize || !(via.diameterMil > 0) ||
        (via.layers && (!via.layers.includes(seg.layer) || !via.layers.includes(area.layer)))) continue;
    const distance = (p: Point) => Math.hypot(p.xMil - via.xMil, p.yMil - via.yMil);
    if (Math.min(Math.hypot(seg.x1Mil - via.xMil, seg.y1Mil - via.yMil),
      Math.hypot(seg.x2Mil - via.xMil, seg.y2Mil - via.yMil)) > 2 * via.diameterMil) continue;
    for (const ring of area.contoursMil) {
      if (ring.length < 12) continue;
      const radius = distance(ring[0]);
      // 0.1 mil allows for rounded live coordinates. Restrict the heuristic to
      // a local opening, with no long chords across a partial circle.
      if (radius <= via.diameterMil / 2 || radius > 2 * via.diameterMil ||
          !ring.every((p, i) => {
            const prev = ring[(i + ring.length - 1) % ring.length];
            return Math.abs(distance(p) - radius) <= 0.1 && Math.hypot(p.xMil - prev.xMil, p.yMil - prev.yMil) <= 0.55 * radius;
          })) continue;
      const hole = coverageIntervals(seg, [ring]);
      if (hole.length !== 1) continue;
      const [lo, hi] = hole[0];
      if (!((lo <= 0 && hi > 0 && hi < 1) || (lo > 0 && lo < 1 && hi >= 1))) continue;
      // The same filled polygon must resume on both sides of the opening.
      if (fill.some(([, b]) => Math.abs(b - lo) < 1e-9) && fill.some(([a]) => Math.abs(a - hi) < 1e-9))
        return { via, layer: area.layer, net: area.net, interval: hole[0] };
    }
  }
}

export function referencePlaneGap(seg: PcbTraceSegment, areas: PcbCopperAreaSummary[], vias: PcbViaRecord[] = []) {
  const known = new Map<string, Interval[]>(), possible: Interval[] = [];
  const measured: Array<{ area: PcbCopperAreaSummary; fill: Interval[]; reference: Interval[] }> = [];
  for (const area of areas) {
    const b = area.bboxMil;
    if (b && (b.maxX < Math.min(seg.x1Mil, seg.x2Mil) || b.minX > Math.max(seg.x1Mil, seg.x2Mil) ||
        b.maxY < Math.min(seg.y1Mil, seg.y2Mil) || b.minY > Math.max(seg.y1Mil, seg.y2Mil))) continue;
    if (area.contoursMil?.length) {
      const fill = coverageIntervals(seg, area.contoursMil);
      if (area.outlineOnly) { possible.push(...fill); continue; }
      const key = area.layer + ':' + area.net;
      const reference = known.get(key) ?? [];
      reference.push(...fill);
      known.set(key, reference);
      measured.push({ area, fill, reference });
    } else if (b) {
      possible.push(...coverageIntervals(seg, [[
        { xMil: b.minX, yMil: b.minY }, { xMil: b.maxX, yMil: b.minY },
        { xMil: b.maxX, yMil: b.maxY }, { xMil: b.minX, yMil: b.maxY },
      ]]));
    } else possible.push([0, 1]);
  }
  // A change of reference layer or ground domain needs independent review.
  for (const intervals of known.values()) {
    if (!firstGap(intervals)) return null;
    possible.push(...intervals);
  }
  let gap = firstGap(possible);
  if (!gap || areas.length === 0) return 'unknown' as const;
  let antipad: ReturnType<typeof localAntipad>;
  if (gap[0] === 0 || gap[1] === 1) {
    for (const { area, fill, reference } of measured) {
      const local = localAntipad(seg, area, fill, vias);
      if (!local) continue;
      const other = firstGap([...possible, local.interval]);
      if (other) { gap = other; break; }
      if (!firstGap([...reference, local.interval])) { antipad = local; break; }
    }
  }
  const t = (gap[0] + gap[1]) / 2;
  const dx = seg.x2Mil - seg.x1Mil, dy = seg.y2Mil - seg.y1Mil;
  return { xMil: seg.x1Mil + t * dx, yMil: seg.y1Mil + t * dy, lengthMil: (gap[1] - gap[0]) * Math.hypot(dx, dy), antipad };
}
