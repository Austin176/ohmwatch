// SPDX-License-Identifier: AGPL-3.0-only
import { deck } from './spice.ts';
import type { UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';

export function senseBench(g: UniversalGraph, m: GraphModule, current = 1): SimulationJob[] {
  if (m.type === 'Boundary' && m.parameters.dcrOhm > 0) {
    const [a, b] = m.inputs;
    if (!a || !b || a === b || m.refs.length !== 1 || !Number.isFinite(current) || current <= 0) return [];
    return [
      {
        mode: 'dc',
        moduleId: m.id,
        nodes: { [a]: 'n1', [b]: '0' },
        devices: { [m.refs[0]]: 'r1' },
        refs: m.refs,
        netlist: deck(
          'Itest 0 n1 0\nR1 n1 0 ' + m.parameters.dcrOhm,
          'dc',
          'Itest 0 ' + current + ' ' + current / 100,
        ),
        probe: 'v(n1)',
        assumption:
          (m.parameters.maxDcr ? 'https://www.murata.com/en-eu/api/pdfdownloadapi?cate=cgsubChipFerriBead&partno=BLM21PG221SN1D 厂家 DCR 上限 ' : '独立直流压降测试，原图 DCR ') +
          m.parameters.dcrOhm +
          ' Ω · 扫描至 ' +
          current +
          ' A，第二端为局部参考，未合并板上网络，不含磁珠频变、饱和及温升',
      },
    ];
  }
  if (m.type !== 'Current sense' || !m.parameters.shuntOhm) return [];
  const [hi, lo] = m.inputs,
    [pos, neg] = m.outputs;
  if (!hi || !lo || !pos || !neg || hi === lo || pos === neg || !(current > 0 && Number.isFinite(current)))
    throw Error('差分端口或扫描电流无效');
  const parts = m.refs.slice(1).map((id) => g.parts.find((p) => p.id === id)!);
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  let i = 0;
  const n = (s: string) => (nodes[s] ??= 'n' + ++i);
  const lines = parts.map((p, k) => {
    if (
      !p?.fitted ||
      !p.si ||
      !['R', 'C'].includes(p.kind) ||
      p.nodes.length !== 2 ||
      p.nodes.some((s) => !s || ![hi, lo, pos, neg].includes(s))
    )
      throw Error('差分支路连接不完整');
    const name = (devices[p.id] = p.kind.toLowerCase() + (k + 1));
    return [name, ...p.nodes.map(n), p.si].join(' ');
  });
  if (![hi, lo, pos, neg].every((s) => nodes[s])) throw Error('差分测点断开');
  lines.push('Vref ' + n(lo) + ' 0 0', 'Esense diff 0 ' + n(pos) + ' ' + n(neg) + ' 1');
  const jobs: SimulationJob[] = [];
  function add(mode: 'dc' | 'ac', value: string, params: string) {
    jobs.push({
      moduleId: m.id,
      mode,
      nodes,
      devices,
      probe: 'v(diff)',
      refs: parts.map((p) => p.id),
      assumption:
        '独立差分测试 · ' +
        current +
        ' A ' +
        (mode === 'ac' ? '交流幅值' : '扫描终点') +
        ' · 低端为局部参考，正端减负端，不含芯片内部、共模范围和功率额定校验',
      netlist: deck(['Itest ' + n(lo) + ' ' + n(hi) + ' ' + value, ...lines].join('\n'), mode, params),
    });
  }
  add('dc', '0', 'Itest 0 ' + current + ' ' + current / 100);
  const f = m.parameters.fcHz;
  if (f && Number.isFinite(f)) add('ac', 'DC 0 AC ' + current, '40 ' + f / 100 + ' ' + f * 100);
  return jobs;
}
