// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';
export type Pad = {
  pcbDesignator?: string;
  uniqueId?: string;
  designator: string;
  pinNumber: string;
  net: string;
  layer: number;
  xMil: number;
  yMil: number;
  padWidthMil?: number;
  padHeightMil?: number;
  drillMil?: number;
  estimatedSize?: boolean;
};
const kind = 'Ground pad contact';
export function groundContacts(g: UniversalGraph, pads: readonly Pad[]) {
  if (!pads.length) return;
  const byPin = new Map<string, Pad[]>();
  for (const pad of pads) {
    const key = JSON.stringify([pad.designator, pad.pinNumber]);
    const list = byPin.get(key) ?? [];
    list.push(pad);
    byPin.set(key, list);
  }
  const grounds = new Set(g.nets.filter((n) => n.ground).map((n) => n.id));
  const contacts = g.parts.flatMap((part) => {
    if (
      !part.fitted ||
      part.issues.length ||
      part.units.length !== 1 ||
      !['Connector', 'Mounting hardware', 'Test point'].includes(part.kind)
    )
      return [];
    return part.endpoints.flatMap((pin) => {
      if (
        !grounds.has(pin.node) ||
        !pin.number ||
        part.endpoints.filter((e) => e.node === pin.node).length !== 1
      )
        return [];
      const list = byPin.get(JSON.stringify([part.designator, pin.number]));
      if (list?.length !== 1) return [];
      const p = list[0],
        d = Math.min(p.padWidthMil ?? 0, p.padHeightMil ?? 0);
      if (
        p.net !== pin.node ||
        !Number.isFinite(d) ||
        d <= 0 ||
        p.estimatedSize ||
        ![p.xMil, p.yMil].every(Number.isFinite)
      )
        return [];
      if (
        p.layer === 12
          ? !(p.drillMil && p.drillMil > 0 && p.drillMil < d)
          : ![1, 2].includes(p.layer) || part.kind !== 'Test point'
      )
        return [];
      return [{ part, p, d }];
    });
  });
  for (const a of contacts) {
    if (
      a.part.endpoints.length !== 1 ||
      a.part.kind === 'Test point' ||
      g.modules.some((m) => m.type === kind && m.refs[0] === a.part.id)
    )
      continue;
    const candidates = contacts
      .filter(
        (b) =>
          b.p.net === a.p.net &&
          b.part !== a.part &&
          (b.part.kind === 'Test point' || (b.part.kind === 'Connector' && b.part.endpoints.length > 1)),
      )
      .map((b) => ({ ...b, span: Math.hypot(b.p.xMil - a.p.xMil, b.p.yMil - a.p.yMil) }))
      .filter((b) => b.span > (a.d + b.d) / 2)
      .sort(
        (b, c) =>
          Number(c.part.kind === 'Test point') - Number(b.part.kind === 'Test point') || b.span - c.span,
      );
    const b = candidates[0];
    if (!b) continue;
    g.modules.push({
      type: kind,
      id: 'groundContact' + g.modules.length,
      refs: [a.part.id, b.part.id],
      inputs: [],
      outputs: [],
      nets: [a.p.net],
      ground: a.p.net,
      parameters: { spanMil: b.span, drillMil: a.p.drillMil!, diameterMil: a.d },
      controls: [],
      dependencies: [],
      shared: [],
      feedback: false,
      simulatable: false,
      confidence: 0.6,
      missing: ['实际接触电阻、铜面连通与回流阻抗'],
      evidence: [
        a.part.id +
          '.' +
          a.p.pinNumber +
          ' ↔ ' +
          b.part.id +
          '.' +
          b.p.pinNumber +
          ' · PCB ' +
          a.p.net +
          ' · ' +
          b.span.toFixed(2) +
          ' mil',
      ],
    });
  }
}
export function groundBench(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type !== kind || !m.ground || m.refs.length !== 2 || new Set(m.refs).size !== 2) return [];
  if (
    !m.refs.every((id) =>
      g.parts.some((p) => p.id === id && p.fitted && !p.issues.length && p.nodes.includes(m.ground!)),
    )
  )
    return [];
  const [a, b] = m.refs;
  return [0.01, 1].map((r) => ({
    moduleId: m.id,
    mode: 'dc',
    refs: m.refs,
    diagnostic: true,
    scenario: '接地焊盘 · ' + (r === 1 ? '劣化接触' : '低阻接触'),
    nodes: { [m.ground!]: '0' },
    devices: { [a]: 'Rcontact', [b]: 'Rreturn' },
    probe: 'v(tip)',
    netlist: deck(
      ['Iforce back tip 0', 'Rcontact tip 0 ' + r, 'Rreturn back 0 0.01', 'Ediff sense 0 tip back 1'].join(
        '\n',
      ),
      'dc',
      'Iforce -0.01 0.01 0.001',
    ),
    assumption:
      '局部诊断 · ' +
      m.evidence[0] +
      '。假设两实接焊盘同理想地，外接±10mA探针，待测端 ' +
      r +
      ' Ω、返回端10mΩ。只测试焊盘接触敏感性，不推断螺丝导电、地平面连通或实物电阻。',
  }));
}
