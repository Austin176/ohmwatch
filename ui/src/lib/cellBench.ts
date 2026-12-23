// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const family = 'Cell sense transient';
const sources = [
  'https://www.injoinic.com/api/static/uploads/20250528/20250528153342_6836bc564df3d.pdf#page=28',
  'https://xonstorage.blob.core.windows.net/pdf/xysemi_xb8886a_xonjuly20_20_link.pdf#page=3',
];
function paths(g: UniversalGraph) {
  const fits = g.parts.filter((p) => p.fitted && !p.issues.length);
  const pin = (p: GraphPart, num: number, role: string) => {
    const es = p.endpoints.filter((e) => e.number === String(num));
    return es.length === 1 && es[0].name === role ? es[0].node : '';
  };
  const branch = (p: GraphPart, kind: string, a: string, b: string) =>
    p.kind === kind &&
    p.nodes.length === 2 &&
    p.nodes.includes(a) &&
    p.nodes.includes(b) &&
    Number.isFinite(p.si) &&
    p.si! > 0;
  const paths = [];
  for (const chip of fits.filter((p) => p.partNumber === 'IP5355_ABCC' && p.endpoints.length === 33)) {
    const pos = pin(chip, 14, 'BAT'),
      ret = pin(chip, 33, 'EPAD');
    if (!pos || !ret || !g.nets.some((n) => n.id === ret && n.ground)) continue;
    for (const protect of fits.filter(
      (p) =>
        p.partNumber === 'XB8886A' &&
        p.manufacturer?.startsWith('xysemi') &&
        p.footprint === 'SOIC-8-EP' &&
        p.endpoints.length === 9,
    )) {
      const neg = pin(protect, 5, 'GND'),
        sense = pin(protect, 6, 'VDD');
      const nets = [pos, ret, neg, sense];
      if (
        !nets.every(Boolean) ||
        new Set(nets).size !== 4 ||
        ![1, 2, 3, 4].every((k) => pin(protect, k, 'VM') === ret) ||
        pin(protect, 7, 'GND') !== neg ||
        pin(protect, 8, 'GND') !== neg ||
        pin(protect, 9, 'EP') !== neg
      )
        continue;
      const ports = fits.filter(
        (p) =>
          p.kind === 'Polarized port' &&
          p.endpoints.length === 2 &&
          pin(p, 1, '+') === pos &&
          pin(p, 2, '-') === neg,
      );
      const r = fits.filter((p) => branch(p, 'R', pos, sense)),
        c = fits.filter((p) => branch(p, 'C', sense, neg)),
        bypass = fits.filter((p) => branch(p, 'C', pos, ret));
      if (ports.length !== 1 || r.length !== 1 || c.length !== 1 || !bypass.length || bypass.length > 100)
        continue;
      paths.push({ nets, parts: [chip, protect, ports[0], r[0], c[0], ...bypass] });
    }
  }
  return paths;
}
export function augmentCell(g: UniversalGraph) {
  for (const { nets, parts } of paths(g)) {
    const refs = parts.map((p) => p.id);
    if (g.modules.some((m) => m.type === family && m.refs[0] === refs[0] && m.refs[1] === refs[1])) continue;
    g.modules.push({
      id: 'cell' + g.modules.length,
      type: family,
      refs,
      nets,
      inputs: [nets[0], nets[2]],
      outputs: [nets[3]],
      ground: nets[1],
      parameters: { tau: parts[3].si! * parts[4].si! },
      evidence: sources,
      confidence: 0.65,
      simulatable: false,
      missing: ['缺电芯实测、开关控制与保护状态模型'],
      feedback: false,
      shared: [],
      controls: [],
      dependencies: [],
    });
  }
}
export function cellBench(g: UniversalGraph, m: GraphModule, _opts?: unknown): SimulationJob[] {
  if (m.type !== family) return [];
  const path = paths(g).find(
    (x) =>
      x.parts.length === m.refs.length &&
      x.parts.every((p, i) => p.id === m.refs[i]) &&
      x.nets.every((n, i) => n === m.nets[i]),
  );
  if (!path) throw Error('采样回路或引脚变化，请重建网络');
  const [pos, ret, neg, sense] = path.nets;
  const [chip, protect, port, r, c, ...caps] = path.parts;
  const devices: Record<string, string> = {
    [chip.id]: 'ibat',
    [protect.id]: 'rpath',
    [port.id]: 'rterminal',
    [r.id]: 'rsense',
    [c.id]: 'csense',
  };
  caps.forEach((p, i) => (devices[p.id] = 'cb' + i));
  return [0.5, -0.5].map((current) => ({
    moduleId: m.id,
    diagnostic: true,
    mode: 'tran',
    scenario: current > 0 ? 'BAT 端汲取脉冲' : 'BAT 端注入脉冲',
    refs: m.refs,
    devices: { ...devices },
    nodes: { [pos]: 'pos', [ret]: '0', [neg]: 'neg', [sense]: 'sense' },
    probe: 'v(filtered)',
    assumption:
      sources.join(' · ') +
      ' · IP5355 的 BAT 至 EPAD 端按假设 ±0.5 A 净脉冲等效，独立 3.7 V 测试源及端子等效 50 mΩ；XB8886A 取典型导通 8.5 mΩ，忽略静耗。filtered = VDD 相对电芯负端。无实际电芯、保护动作、充放电控制或安全验证',
    netlist: deck(
      [
        'Vsource src neg 3.7',
        'Rterminal src pos 0.05',
        'Rpath neg 0 0.0085',
        'Rsense pos sense ' + r.si,
        'Csense sense neg ' + c.si,
        'Eread filtered 0 sense neg 1',
        'Ibat pos 0 PULSE(0 ' + current + ' 100u 1u 1u 800u 2m)',
        ...caps.map((p, i) => 'Cb' + i + ' pos 0 ' + p.si),
      ].join('\n'),
      'tran',
      '1u 1800u',
    ),
  }));
}
