// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbPadSummary, PcbTraceSegment, PcbViaRecord, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { copperDistanceMil, copperFeatures, incompletePcbGeometry } from './pcbCopperGeometry.ts';
import { isGroundNet, isPositivePowerRailNet } from './netParsers.ts';
import type { AuditFinding } from './types.ts';

const ruleId = 'PCB-NET-OPEN';
const tolerance = 0.02; // mil
type Net = { tracks: PcbTraceSegment[]; pads: PcbPadSummary[]; vias: PcbViaRecord[] };

export function checkPcbNetOpen(s: ProjectSnapshot, findings: AuditFinding[], evaluated?: Set<string>, uncertain?: Set<string>) {
  if (s.nativeDrcExecuted !== false) return;
  const tracks = s.pcbTraceSegments;
  const partial = incompletePcbGeometry(s);
  if (!tracks || tracks.length !== s.pcbRouting?.totalTraceSegments ||
      !s.pcbVias || !s.pcbCopperAreas || partial.pads || partial.drills || s.offlineCoverageWarnings?.length ||
      s.coverage?.boardsTotal !== 1 || s.pcbRouting.copperLayerCount !== 2 || (s.pcbStackup?.layerCount ?? 2) !== 2 ||
      s.pcbCopperAreas.some(a => !a.net) || tracks.some(t => !t.net) || s.pcbVias.some(v => !v.net && v.plated !== false)) {
    uncertain?.add(ruleId);
    return;
  }
  const pours = new Set(s.pcbCopperAreas.map(a => a.net));
  const nets = new Map<string, Net>();
  for (const t of tracks) {
    if (!nets.has(t.net)) nets.set(t.net, { tracks: [], pads: [], vias: [] });
    nets.get(t.net)!.tracks.push(t);
  }
  for (const p of s.pcbPads ?? []) nets.get(p.net)?.pads.push(p);
  for (const v of s.pcbVias) if (v.plated !== false) nets.get(v.net)?.vias.push(v);

  let budget = 2_000_000;
  for (const [net, group] of nets) {
    const { tracks, pads, vias } = group;
    if (!tracks.some(t => t.layer === 1) || !tracks.some(t => t.layer === 2)) continue;
    const size = tracks.length + pads.length + vias.length;
    const identities = pads.filter(p => p.designator && p.pinNumber).map(p => p.designator + '.' + p.pinNumber);
    if (new Set(identities).size !== identities.length || pours.has(net) || isGroundNet(net) || isPositivePowerRailNet(net) || size * size > budget ||
        pads.some(p => ![1, 2, 12].includes(p.layer) || p.slotLengthMil ||
          (p.layer === 12 && p.plated !== false && (!p.plated || !p.drillMil ||
            p.drillMil >= Math.min(p.padWidthMil ?? 0, p.padHeightMil ?? 0))) || (p.layer !== 12 && p.drillMil)) ||
        vias.some(v => !v.plated || v.diameterMil <= v.holeDiameterMil)) {
      uncertain?.add(ruleId);
      continue;
    }
    budget -= size * size;
    // One vertex per physical conductor. Only plated barrels have faces on both layers.
    const vertices = [
      ...tracks.map(t => [...copperFeatures([t], [], [], 2)]),
      ...pads.map(p => p.layer === 12 && p.plated === false ? [] : [...copperFeatures([], [p], [], 2)]),
      ...vias.map(v => [...copperFeatures([], [], [v], 2)]),
    ];
    if (vertices.some(faces => faces.some(f => f.incomplete ||
        ![f.x1Mil, f.y1Mil, f.x2Mil, f.y2Mil, f.widthMil].every(Number.isFinite)))) {
      uncertain?.add(ruleId);
      continue;
    }
    const parent = vertices.map((_, i) => i);
    function root(i: number): number {
      while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
      return i;
    }
    for (let i = 0; i < vertices.length; i++) {
      for (let j = 0; j < i; j++) {
        if (vertices[i].some(a => vertices[j].some(b => a.layer === b.layer && copperDistanceMil(a, b) <= tolerance))) {
          parent[root(i)] = root(j);
        }
      }
    }
    const pins = new Map<number, PcbPadSummary>();
    const routed = new Set(tracks.map((_, i) => root(i)));
    pads.forEach((p, i) => {
      const island = root(tracks.length + i);
      if (p.designator && p.pinNumber && !p.isMountingHole && routed.has(island)) pins.set(island, p);
    });
    const bound = [...pins.values()];
    if (bound.length < 2) {
      if (pads.length >= 2 && pads.every((p, i) => p.designator && p.pinNumber && root(tracks.length + i) === root(0)) &&
          routed.size === 1) evaluated?.add(ruleId);
      else uncertain?.add(ruleId);
      continue;
    }
    const ends = (t: PcbTraceSegment) => [[t.x1Mil, t.y1Mil], [t.x2Mil, t.y2Mil]];
    let gap = '';
    let closest = Infinity;
    search: for (const [i, a] of tracks.entries()) {
      if (a.layer !== 1 || !pins.has(root(i))) continue;
      for (const [j, b] of tracks.entries()) {
        if (b.layer !== 2 || root(i) === root(j) || !pins.has(root(j))) continue;
        for (const [x, y] of ends(a)) for (const [u, v] of ends(b)) {
          const distance = Math.hypot(x - u, y - v);
          if (distance >= closest || distance > (a.widthMil + b.widthMil) / 2 + tolerance) continue;
          closest = distance;
          gap = `Top/Bottom 换层断点 (${x}, ${y}) mil 缺少可连通这两层的金属化孔。`;
          bound[0] = pins.get(root(i))!;
          bound[1] = pins.get(root(j))!;
          if (distance === 0) break search;
        }
      }
    }
    const [a, b] = bound;
    const pin = (p: PcbPadSummary) => `${p.designator}.${p.pinNumber} ${p.layer === 1 ? 'Top' : p.layer === 2 ? 'Bottom' : 'PTH'} (${p.xMil}, ${p.yMil}) mil`;
    findings.push({
      ruleId, stage: 'PCB', category: 'dfm', authority: 'L1', severity: 'high', conclusion: 'FAIL',
      title: `网络 ${net} 开路`, designators: [a.designator, b.designator], nets: [net], autoFixable: false,
      evidence: `${net} ${pin(a)} 与 ${pin(b)} 位于不同铜岛。${gap}`,
      suggestion: '高亮该网络，核对两端走线和换层过孔，补齐连接后重新检查。',
    });
  }
}
