// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../../collector/lcedaCollector.ts';
import type { OperatingPoint } from './catalog.ts';
import { dcPath } from './dcPath.ts';
import { above, checked, fmt, unknown, type Outcome } from './electrical.ts';

interface Point {
  x: number;
  y: number;
}
const key = (p: Point) => p.x + '/' + p.y;

// Do not use netTraces.totalLengthMil as a point-to-point flight length.
// Require an unambiguous, single-layer chain ending at the two named pads.
export function route(s: ProjectSnapshot, p: OperatingPoint): Outcome {
  if (p.ruleId === 'PCB-DC-PATH') return dcPath(s, p);
  const segments = s.pcbTraceSegments?.filter((t) => t.net === p.net);
  const pads = s.pcbPads?.filter((t) => t.net === p.net);
  if (
    !segments?.length ||
    pads?.length !== 2 ||
    (!s.pcbVias && s.pcbRouting?.totalVias !== 0) ||
    s.pcbVias?.some((v) => v.net === p.net) ||
    s.pcbCopperAreas?.some((a) => a.net === p.net)
  )
    return unknown('需完整的两端焊盘、走线及过孔数据，且本段无过孔、覆铜或第三焊盘');
  const start = pads.find((t) => t.designator === p.designator);
  const end = pads.find((t) => t.designator === p.peer);
  if (!start || !end || start === end || start.layer !== end.layer) return unknown('两端焊盘不明确或换层');
  const edges = new Map<string, Point[]>();
  function add(a: Point, b: Point) {
    const neighbors = edges.get(key(a)) ?? [];
    neighbors.push(b);
    edges.set(key(a), neighbors);
  }
  for (const t of segments) {
    if (t.layer !== start.layer || ![t.x1Mil, t.y1Mil, t.x2Mil, t.y2Mil].every(Number.isFinite))
      return unknown('层或坐标无法验证');
    const a = { x: t.x1Mil, y: t.y1Mil },
      b = { x: t.x2Mil, y: t.y2Mil };
    if (key(a) === key(b)) return unknown('零长走线');
    add(a, b);
    add(b, a);
  }
  const points: Point[] = [{ x: start.xMil, y: start.yMil }];
  const finish = key({ x: end.xMil, y: end.yMil });
  let mm = 0,
    maxBend = 0;
  for (let i = 0; i < segments.length; i++) {
    const curr = points[i],
      prev = points[i - 1],
      next = edges.get(key(curr));
    if (next?.length !== (prev ? 2 : 1)) return unknown('存在分支、断线或非中心接入');
    const b = next.find((n) => !prev || key(n) !== key(prev));
    if (!b) return unknown('重复线段');
    const dx = b.x - curr.x,
      dy = b.y - curr.y;
    mm += Math.hypot(dx, dy) * 0.0254;
    if (prev) {
      const ux = curr.x - prev.x,
        uy = curr.y - prev.y;
      maxBend = Math.max(maxBend, (Math.atan2(Math.abs(ux * dy - uy * dx), ux * dx + uy * dy) * 180) / Math.PI);
    }
    points.push(b);
  }
  if (
    key(points[points.length - 1]) !== finish ||
    edges.get(finish)?.length !== 1 ||
    new Set(points.map(key)).size !== points.length
  )
    return unknown('线路未形成单一通路');
  const len = fmt(mm) + ' mm，';
  if (p.ruleId === 'PCB-ESD-BEND') return checked(above(maxBend, 45), len + '最大折角 ' + fmt(maxBend) + '°');
  const v = p.values,
    delay = (mm * v.delayPsPerMm) / 1000;
  if (p.ruleId === 'PCB-FIRST-ARRIVAL') {
    if (v.allowedMinV > v.allowedMaxV || !above(2 * delay, v.riseNs))
      return unknown('电压窗口无效或首个平台与后续反射无法分离');
    const incident = (v.sourceV * v.z0Ohm) / (v.sourceOhm + v.z0Ohm);
    const gamma = (v.loadOhm - v.z0Ohm) / (v.loadOhm + v.z0Ohm);
    const first = incident * (1 + gamma);
    return checked(
      above(v.allowedMinV, first) || above(first, v.allowedMaxV),
      len + 'td=' + fmt(delay) + ' ns，Vi=' + fmt(incident) + ' V，ΓL=' + fmt(gamma) + '，V1=' + fmt(first) + ' V'
    );
  }
  const stub = p.ruleId === 'PCB-RS485-STUB';
  const limit = stub ? v.riseNs / 10 : Math.min(v.riseNs, v.fallNs) / 2;
  return checked(
    stub ? above(delay, limit) : !above(limit, delay),
    len + 'td=' + fmt(delay) + ' ns，复核界限 ' + fmt(limit) + ' ns'
  );
}
