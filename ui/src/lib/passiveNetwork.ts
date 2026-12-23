// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

export function passiveNetwork(
  graph: UniversalGraph,
  m: GraphModule,
  options: { voltage?: number; loadOhms?: number },
): SimulationJob[] {
  const link = m.type === 'Loaded link';
  if (!link && m.type !== 'Passive port') return [];
  const [input, ret] = m.inputs;
  const ground = link ? m.ground : ret;
  if (!ground || !input || input === ground) throw Error('端口不完整');
  const index = new Map(graph.parts.map((p) => [p.id, p]));
  const nodes: Record<string, string> = Object.create(null);
  const devices: Record<string, string> = Object.create(null);
  nodes[ground] = '0';
  const lines: string[] = [];
  let serial = 0;
  const node = (n: string) => (nodes[n] ??= 'n' + ++serial);
  let reactive = false;
  for (const [i, id] of m.refs.entries()) {
    const p = index.get(id);
    if (!p?.fitted || p.nodes.length !== 2 || !p.nodes.every(Boolean) || p.nodes[0] === p.nodes[1])
      throw Error('无效支路');
    const bridge = link && i === 0;
    const value = bridge ? m.parameters.dcrOhm : p.si;
    if (value === undefined || !Number.isFinite(value) || value < 0 || (!bridge && !value))
      throw Error('支路参数无效');
    const kind = bridge ? (value ? 'R' : 'V') : p.kind;
    if (!bridge && !['R', 'C', 'L'].includes(kind)) throw Error('不支持的支路');
    if (kind === 'C' || kind === 'L') reactive = true;
    devices[id] = kind.toLowerCase() + (i + 1);
    lines.push([devices[id], ...p.nodes.map(node), value].join(' '));
  }
  const voltage = options.voltage ?? 1;
  const out = nodes[link ? m.outputs[0] : input];
  const drive = reactive ? 'DC 0 AC ' + voltage : '0';
  lines.push('Vdrive src 0 ' + drive, 'Rsource src ' + nodes[input] + ' 1');
  if (options.loadOhms !== undefined) lines.push('Rload ' + out + ' 0 ' + options.loadOhms);
  const mode = reactive ? 'ac' : 'dc';
  return [
    {
      moduleId: m.id,
      refs: m.refs,
      devices,
      nodes,
      mode,
      diagnostic: true,
      scenario: link ? '串联与并联负载联解' : '差分端口阻抗',
      assumption: [
        link
          ? '局部联解，仅含串联支路及两侧对地 RC，零欧为理想电流探针，磁珠仅计 DCR，测试方向为假设'
          : '局部端口测量，仅标称支路，负端为测试参考，不推断板上地或工作电压',
        '测试源内阻假设 1 Ω',
        (options.voltage === undefined ? '假设 ' : '设置 ') + voltage + ' V',
        reactive ? '小信号 1 Hz–1 MHz' : '直流扫描',
        options.loadOhms === undefined ? '无附加负载' : '附加负载 ' + options.loadOhms + ' Ω',
      ].join(' · '),
      probe: link ? 'v(' + out + ')' : 'i(vdrive)',
      netlist: deck(
        lines.join('\n'),
        mode,
        reactive ? '10 1 1e6' : 'Vdrive 0 ' + voltage + ' ' + voltage / 100,
      ),
    },
  ];
}
