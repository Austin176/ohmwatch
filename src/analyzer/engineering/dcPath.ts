// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../../collector/lcedaCollector.ts';
import { incompletePcbGeometry, supportedWidthMil } from '../pcbCopperGeometry.ts';
import { segmentCoordsDist } from '../geometry2d.ts';
import type { OperatingPoint } from './catalog.ts';
import { above, checked, fmt, unknown, type Outcome } from './electrical.ts';

type Branch = { a: number; b: number; mohm: number; width?: number; inner?: boolean };

// Ground the load node, inject current at the source, and solve G·V=I.
// All resistances are in mΩ, hence the node potentials are in mV.
function solve(n: number, edges: Branch[], current: number) {
  const g = Array.from({ length: n }, () => new Float64Array(n + 1));
  g[1][n] = current;
  for (const { a, b, mohm } of edges) {
    const y = 1 / mohm;
    g[a][a] += y; g[b][b] += y;
    g[a][b] -= y; g[b][a] -= y;
  }
  for (let k = 1; k < n; k++) {
    if (!(g[k][k] > 1e-12)) return;
    for (let i = k + 1; i < n; i++) {
      const scale = g[i][k] / g[k][k];
      if (scale) for (let j = k + 1; j <= n; j++) g[i][j] -= scale * g[k][j];
    }
  }
  const volts = new Float64Array(n);
  for (let i = n - 1; i > 0; i--) {
    let sum = g[i][n];
    for (let j = i + 1; j < n; j++) sum -= g[i][j] * volts[j];
    volts[i] = sum / g[i][i];
  }
  return volts;
}

export function dcPath(s: ProjectSnapshot, p: OperatingPoint): Outcome {
  const v = p.values, partial = incompletePcbGeometry(s);
  const pads = s.pcbPads?.filter(t => t.net === p.net);
  const traces = s.pcbTraceSegments?.filter(t => t.net === p.net);
  const from = pads?.find(t => t.designator === p.designator), to = pads?.find(t => t.designator === p.peer);
  if (!from || !to || from === to || pads?.length !== 2 || partial.pads || partial.vias ||
      !traces?.length || !s.pcbVias && s.pcbRouting?.totalVias !== 0 ||
      (s.pcbRouting && s.pcbRouting.totalTraceSegments !== s.pcbTraceSegments?.length))
    return unknown('需要完整几何、唯一源和负载焊盘及过孔清单');
  if (v.copperOz > 6 || v.copperOz < 0.5 || v.ambientC < -55 || v.ambientC + v.maxRiseC > 200 ||
      traces.length > 256 || traces.some(t => t.estimatedSize || !(t.widthMil > 0)))
    return unknown('温度、铜厚、线宽或网络规模超出模型范围');
  const areas = (s.pcbCopperAreas ?? []).filter(a => a.net === p.net);
  if (areas.some(a => a.outlineOnly || !a.contoursMil?.length)) return unknown('仅有铺铜外框，缺少实际填充');
  const nodes = new Map<string, number>(), layers = new Map<string, Map<number, number>>();
  function node(layer: number, x: number, y: number) {
    const xy = x + '/' + y, key = layer + '/' + xy;
    if (!nodes.has(key)) {
      const byLayer = layers.get(xy) ?? new Map<number, number>();
      byLayer.set(layer, nodes.size);
      layers.set(xy, byLayer);
      nodes.set(key, nodes.size);
    }
    return nodes.get(key)!;
  }
  node(to.layer, to.xMil, to.yMil);
  if (node(from.layer, from.xMil, from.yMil) !== 1) return unknown('源和负载重合');
  const edges: Branch[] = [];
  const sheet = 0.48 / v.copperOz * (1 + 0.0039 * (v.ambientC + v.maxRiseC - 25));
  let widened = 0;
  for (const [i, t] of traces.entries()) {
    const a = node(t.layer, t.x1Mil, t.y1Mil), b = node(t.layer, t.x2Mil, t.y2Mil);
    const length = Math.hypot(t.x2Mil - t.x1Mil, t.y2Mil - t.y1Mil);
    if (!Number.isFinite(length) || !length) return unknown('非法走线长度');
    let width = supportedWidthMil(t, areas);
    for (let j = 0; j < i; j++) {
      const u = traces[j], e = edges[j];
      if (u.layer !== t.layer) continue;
      const dist = segmentCoordsDist(t.x1Mil,t.y1Mil,t.x2Mil,t.y2Mil,u.x1Mil,u.y1Mil,u.x2Mil,u.y2Mil);
      const shared = a === e.a || a === e.b || b === e.a || b === e.b;
      if (!shared && dist <= (t.widthMil + u.widthMil) / 2) return unknown('交叉或中途接入需先拆分为端点');
      if (!shared && dist < (width + e.width!) / 2) return unknown('并联铜带重叠，不能重复计算分流');
      if (shared) {
        const dot = ((t.x2Mil-t.x1Mil)*(u.x2Mil-u.x1Mil) + (t.y2Mil-t.y1Mil)*(u.y2Mil-u.y1Mil)) *
          (a === e.a || b === e.b ? 1 : -1);
        if (dot >= length * Math.hypot(u.x2Mil-u.x1Mil, u.y2Mil-u.y1Mil) * (1 - 1e-10)) return unknown('重复或重叠走线');
        if (width > t.widthMil && dot > 0) width = t.widthMil;
      }
    }
    if (width > t.widthMil) widened++;
    edges.push({ a, b, mohm: sheet * length / width, width, inner: t.layer >= 15 });
  }
  const seen = new Set<string>();
  for (const via of s.pcbVias ?? []) {
    if (via.net !== p.net) continue;
    const xy = via.xMil + '/' + via.yMil;
    const ends = [...(layers.get(xy) ?? [])].filter(([layer]) => !via.layers || via.layers.includes(layer));
    if (ends.length !== 2 || seen.has(xy) || !(v.viaMohm > 0)) return unknown('需明确每颗过孔的两个连接层、端点与电阻');
    seen.add(xy);
    edges.push({ a: ends[0][1], b: ends[1][1], mohm: v.viaMohm });
  }
  const volts = solve(nodes.size, edges, v.currentA);
  if (!volts || !(volts[1] > 0)) return unknown('供电路径断开或电导矩阵不可解');
  let rise = 0, viaPeak = 0;
  const balance = new Float64Array(nodes.size);
  for (const e of edges) {
    const amps = (volts[e.a] - volts[e.b]) / e.mohm;
    balance[e.a] += amps; balance[e.b] -= amps;
    if (!e.width) viaPeak = Math.max(viaPeak, Math.abs(amps));
    else {
      const area = e.width * v.copperOz * 35 / 25.4;
      rise = Math.max(rise, (Math.abs(amps) / ((e.inner ? 0.024 : 0.048) * area ** 0.725)) ** (1 / 0.44));
    }
  }
  balance[0] += v.currentA; balance[1] -= v.currentA;
  if (balance.some(x => !Number.isFinite(x) || Math.abs(x) > v.currentA * 1e-6)) return unknown('节点电流未守恒');
  return checked(above(volts[1], v.maxDropMv) || above(rise, v.maxRiseC),
    `正向压降 ${fmt(volts[1])} mV，最大走线温升估计 ${fmt(rise)} °C，${widened} 段连续铺铜，${seen.size} 个过孔，单孔最大 ${fmt(viaPeak)} A。未计回路、过孔热阻和焊点。`);
}
