// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphModule, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

// An isolated two-wire instrument can charge a floating capacitor without a global ground.
const kind = 'Differential capacitor access';
export function augmentDifferentialPorts(g: UniversalGraph) {
  const pairs = g.parts.filter(
    (p) =>
      p.fitted &&
      !p.issues.length &&
      p.nodes.length === 2 &&
      p.nodes.every(Boolean) &&
      p.nodes[0] !== p.nodes[1],
  );
  const caps = pairs.filter((p) => p.kind === 'C' && p.si && Number.isFinite(p.si) && p.si > 0);
  const beads = pairs.filter(
    (p) =>
      p.kind === 'Boundary' &&
      g.modules.some((m) => m.type === 'Boundary' && m.refs[0] === p.id && m.parameters.dcrOhm > 0),
  );
  const bead = (n: string) => beads.filter((p) => p.nodes.includes(n));
  const far = (p: GraphPart, n: string) => p.nodes.find((x) => x !== n)!;
  for (const port of pairs.filter((p) => p.kind === 'Connector')) {
    const [a, b] = port.nodes;
    if (
      g.nets.some((n) => n.ground && port.nodes.includes(n.id)) ||
      port.endpoints.some((e) => /^(?:NC|SHIELD|CASE|TAB|MP)/.test(e.role))
    )
      continue;
    let branches = caps.filter((c) => c.nodes.includes(a) && c.nodes.includes(b));
    const links: GraphPart[] = [];
    if (!branches.length) {
      const x = bead(a),
        y = bead(b);
      if (x.length !== 1 || y.length !== 1 || x[0] === y[0]) continue;
      links.push(x[0], y[0]);
      const u = far(x[0], a),
        v = far(y[0], b);
      if (new Set([a, b, u, v]).size !== 4 || g.nets.some((n) => n.ground && (n.id === u || n.id === v)))
        continue;
      branches = caps.filter((c) => c.nodes.includes(u) && c.nodes.includes(v));
    }
    if (!branches.length) continue;
    const out = links.length ? [far(links[0], a), far(links[1], b)] : [a, b];
    const refs = [port, ...links, ...branches].map((p) => p.id);
    const ohms = links.map(
      (p) => g.modules.find((m) => m.type === 'Boundary' && m.refs[0] === p.id)!.parameters.dcrOhm,
    );
    g.modules.push({
      type: kind,
      id: 'diffCap' + g.modules.length,
      refs,
      nets: [...new Set([a, b, ...out])],
      inputs: [a, b],
      outputs: out,
      shared: [],
      controls: [],
      dependencies: [],
      feedback: false,
      parameters: { links: links.length, first: ohms[0] ?? 0, second: ohms[1] ?? 0 },
      evidence: ['双端浮置插座实接电容，磁珠按直流参数'],
      confidence: 0.6,
      missing: ['未验证外部负载、其他并联支路与接触阻值'],
      simulatable: false,
    });
  }
}
export function differentialPorts(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type !== kind) return [];
  const [a, b] = m.inputs,
    [u, v] = m.outputs;
  const nodes: Record<string, string> = { [a]: 'a', [b]: 'b' };
  const devices: Record<string, string> = { [m.refs[0]]: 'Rpin' };
  const lines = [
    'Vstep src 0 PULSE(0 0.01 1u 100n 100n 1 2)',
    'Rsrc src tip 1000',
    'Rpin tip a 0.05',
    'Rret b 0 0.05',
  ];
  if (m.parameters.links) {
    nodes[u] = 'p';
    nodes[v] = 'n';
    devices[m.refs[1]] = 'Rpos';
    devices[m.refs[2]] = 'Rneg';
    lines.push('Rpos a p ' + m.parameters.first, 'Rneg b n ' + m.parameters.second);
  }
  let total = 0;
  for (const [i, id] of m.refs.slice(1 + m.parameters.links).entries()) {
    const c = g.parts.find((p) => p.id === id)?.si;
    if (!c || !Number.isFinite(c) || c < 0) return [];
    devices[id] = 'Cbranch' + i;
    lines.push(devices[id] + ' ' + nodes[u] + ' ' + nodes[v] + ' ' + c);
    total += c;
  }
  lines.push('Ediff sense 0 ' + nodes[u] + ' ' + nodes[v] + ' 1');
  const tau = total * (1000.1 + m.parameters.first + m.parameters.second);
  if (tau < 1e-7 || tau > 0.1) return [];
  const stop = 1.1e-6 + 8 * tau;
  return [
    {
      moduleId: m.id,
      refs: m.refs,
      scenario: '浮置差分充电',
      mode: 'tran',
      nodes,
      devices,
      diagnostic: true,
      probe: 'v(sense)',
      netlist: deck(lines.join('\n'), 'tran', stop / 2000 + ' ' + stop),
      assumption:
        '隔离小信号 10 mV，1 kΩ 仪器，单触点 50 mΩ 假设。忽略其他支路、ESR 和磁珠频变，预期时间常数 ' +
        tau +
        ' s',
    },
  ];
}
