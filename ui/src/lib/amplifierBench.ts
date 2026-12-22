// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphModule, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const family = 'Dual amplifier';
function circuit(g: UniversalGraph, p: GraphPart) {
  const tlv = p.partNumber === 'TLV8542RUGR';
  if (
    !p.fitted ||
    p.issues.length ||
    !/^TI\b|^Texas Instruments\b/i.test(p.manufacturer ?? '') ||
    (!tlv && p.partNumber !== 'OPA2192IDR') ||
    p.endpoints.length !== 8 ||
    p.footprint !== (tlv ? 'X2-QFN-8(1.5x1.5)' : 'SOIC-8')
  )
    return;
  const names = (
    tlv ? 'OUTA INA- INA+ V- INB+ INB- OUTB V+' : 'VOUTA VINA- VINA+ VSS VINB+ VINB- VOUTB VDD'
  ).split(' ');
  const pins = names.map(
    (name, i) =>
      p.endpoints.find((e) => e.name?.toUpperCase() === name && e.number === String(i + 1))?.node ?? '',
  );
  const [a, am, ap, ground, bp, bm, b, rail] = pins;
  if (
    pins.some((n) => !n) ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && n.id !== ground && pins.includes(n.id))
  )
    return;
  if (tlv ? a !== am || new Set(pins).size !== 7 : b !== bm || bp !== ground || new Set(pins).size !== 6)
    return;
  const parts = g.parts.filter(
    (t) =>
      t.fitted &&
      !t.issues.length &&
      t.nodes.length === 2 &&
      t.nodes[0] !== t.nodes[1] &&
      t.nodes.every(Boolean) &&
      t.si! > 0 &&
      Number.isFinite(t.si) &&
      ['R', 'C'].includes(t.kind),
  );
  const edge = (x: string, y: string, k = 'R') =>
    parts.filter((t) => t.kind === k && t.nodes.includes(x) && t.nodes.includes(y));
  const branches = (x: string, k = 'R') =>
    parts.filter(
      (t) => t.kind === k && t.nodes.includes(x) && t.nodes.every((n) => n === x || !pins.includes(n)),
    );
  const other = (q: GraphPart, n: string) => q.nodes.find((x) => x !== n)!;
  const paths = tlv
    ? [
        edge(rail, bp),
        edge(bp, ground),
        edge(bp, ground, 'C'),
        edge(rail, ap),
        edge(ap, ground),
        edge(ap, ground, 'C'),
        edge(b, bm),
        edge(b, bm, 'C'),
        branches(ap),
        branches(bm),
      ]
    : [branches(ap), edge(ap, ground, 'C'), branches(am), branches(am, 'C')];
  if (paths.some((x) => x.length !== 1)) return;
  const selected = paths.map((x) => x[0]);
  const src = other(selected[tlv ? 8 : 0], ap),
    sense = other(selected[tlv ? 9 : 2], tlv ? bm : am);
  const nets = [...new Set(pins), src, sense];
  if (!tlv) {
    const mid = other(selected[3], am),
      fb = edge(mid, a);
    if (fb.length !== 1) return;
    selected.push(fb[0]);
    nets.push(mid);
  }
  if (
    new Set(nets).size !== nets.length ||
    g.nets.some((n) => n.ground && n.id !== ground && nets.includes(n.id)) ||
    new Set(selected).size !== selected.length
  )
    return;
  return { tlv, pins, selected, src, sense, rail, ground, nets, a, b };
}
export function augmentAmplifiers(g: UniversalGraph) {
  for (const p of g.parts) {
    const c = circuit(g, p);
    if (!c) continue;
    if (p.kind === 'Unknown') p.kind = 'Dual op amp';
    g.modules.push({
      type: family,
      id: 'dual' + g.modules.length,
      refs: [p.id, ...c.selected.map((x) => x.id)],
      nets: c.nets,
      inputs: [c.rail, c.src, c.sense],
      outputs: [c.a, c.b],
      ground: c.ground,
      dependencies: [],
      controls: [],
      shared: [],
      feedback: true,
      simulatable: false,
      evidence: ['https://www.ti.com/product/' + (c.tlv ? 'TLV8542' : 'OPA2192')],
      confidence: 0.8,
      parameters: {},
      missing: ['外部激励，需验证供电、动态范围、负载与真实闭环'],
    });
  }
}
export function amplifierBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number } = {},
): SimulationJob[] {
  if (m.type !== family) return [];
  const p = g.parts.find((q) => q.id === m.refs[0]),
    c = p && circuit(g, p);
  if (!p || !c || opts.voltage !== undefined) return [];
  const { tlv, pins, selected, src, sense, rail, ground, a, b } = c;
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  nodes[ground] = '0';
  nodes[rail] = 'vdd';
  nodes[a] = 'oa';
  nodes[b] = 'ob';
  nodes[src] = 'in';
  nodes[sense] = 'sense';
  for (const n of c.nets) nodes[n] ??= 'n' + Object.keys(nodes).length;
  const nets = pins.map((n) => nodes[n]);
  const lines = [
    'Vrail vdd 0 ' + (tlv ? '1.8' : '5'),
    'Vin in 0 0.9',
    'Vsense sense 0 0.9',
    'RtestA oa 0 1meg',
    'RtestB ob 0 1meg',
  ];
  selected.forEach((q, i) => {
    devices[q.id] = q.kind.toLowerCase() + i;
    lines.push([devices[q.id], ...q.nodes.map((n) => nodes[n]), q.si].join(' '));
  });
  devices[p.id] = 'xdual';
  lines.push('Xdual ' + nets.join(' ') + ' dual');
  const body = [
    '.subckt dual oa am ap g bp bm ob vdd',
    'Ea oa g ap am 100000',
    'Eb ob g bp bm 100000',
    '.ends',
  ];
  const job = {
    moduleId: m.id,
    refs: m.refs,
    devices,
    nodes,
    probe: 'v(oa)',
    assumption:
      m.evidence[0] +
      ' · 实接双通道外围，理想增益 1e5、每路外载 1 MΩ，供电假设 ' +
      (tlv ? '1.8' : '5') +
      ' V，非厂家宏模型。',
  };
  if (tlv)
    return [0.8, 0.9, 1].map((v) => ({
      ...job,
      mode: 'dc',
      scenario: '双通道 · 跨阻输入 ' + v + ' V',
      netlist: deck(
        [...lines.map((l) => (l.startsWith('Vsense ') ? 'Vsense sense 0 ' + v : l)), ...body].join('\n'),
        'dc',
        'Vin 0.2 1.6 0.1',
      ),
    }));
  // The capacitor in the feedback path makes a linear DC sweep invalid.
  // Use only differential AC transfer with a defined DC return in the fixture.
  lines[1] = 'Vin in 0 DC 2.5 AC 1';
  lines[2] = 'Vsense sense 0 2.5';
  lines.push('Rleak oa ' + nets[1] + ' 100meg');
  return [
    {
      ...job,
      diagnostic: true,
      mode: 'ac',
      scenario: '双通道 · 补偿网络响应',
      assumption:
        job.assumption + ' 假设输入与检测端均偏置 2.5 V，反馈并联 100 MΩ，仅小信号传递，不含功率管与电流环。',
      netlist: deck([...lines, ...body].join('\n'), 'ac', '10 1 1meg'),
    },
  ];
}

