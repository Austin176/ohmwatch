// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { SolvedPageNets } from '../../../src/collector/schematicNetSolver.ts';

const type = 'Isolated wire fragment';
type Local = SolvedPageNets['localWires'] extends Map<number, infer T> ? T : never;
function fragments(g: UniversalGraph) {
  const groups = new Map<string, { p: GraphPart; wire: Local; outer: string }[]>();
  for (const p of g.parts) {
    if (
      !p.fitted ||
      p.issues.length ||
      p.kind !== 'R' ||
      !(p.si! > 0) ||
      !Number.isFinite(p.si) ||
      p.endpoints.length !== 2 ||
      p.nodes.filter(Boolean).length !== 1
    )
      continue;
    const end = p.endpoints.find((e) => !e.node && e.role !== 'NC') as { localWire?: Local } | undefined;
    const wire = end?.localWire;
    if (!wire || !Number.isInteger(wire.page) || !Number.isInteger(wire.wire) || !Array.isArray(wire.labels))
      continue;
    const key = JSON.stringify([p.boardId, wire.page, wire.wire]);
    const arr = groups.get(key) ?? [];
    arr.push({ p, wire, outer: p.nodes.find(Boolean)! });
    groups.set(key, arr);
  }
  const found: { refs: string[]; nets: string[]; note: string }[] = [];
  for (const arr of groups.values()) {
    const { p, wire, outer } = arr[0];
    if (arr.length !== wire.count) continue;
    if (
      arr.length === 2 &&
      wire.labels.length === 2 &&
      arr[1].wire.count === 2 &&
      JSON.stringify(wire.labels) === JSON.stringify(arr[1].wire.labels) &&
      outer !== arr[1].outer
    ) {
      found.push({
        refs: [p.id, arr[1].p.id],
        nets: [outer, arr[1].outer],
        note:
          '同一连续导线存在冲突标签 ' +
          wire.labels.join(' / ') +
          '，保留全局不确定；断开其他支路，仅测实接电阻对分压',
      });
    }
    if (arr.length === 1 && !wire.labels.length) {
      const peers = g.parts.filter((q) => q.fitted && !q.issues.length && q !== p && q.nodes.includes(outer));
      if (peers.length !== 2) continue;
      const jack = peers.find((q) => q.kind === 'Connector'),
        r = peers.find(
          (q) =>
            q.kind === 'R' &&
            q.nodes.length === 2 &&
            q.nodes.every(Boolean) &&
            q.si! > 0 &&
            Number.isFinite(q.si),
        );
      const rail = r?.nodes.find((n) => n !== outer);
      if (
        !jack ||
        !r ||
        !rail ||
        !jack.nodes.includes(rail) ||
        !jack.nodes.some((n) => g.nets.some((t) => t.id === n && t.ground))
      )
        continue;
      found.push({
        refs: [r.id, p.id],
        nets: [rail, outer],
        note: '单端线段只有一个引脚，保留开路；连接器未接外设，比较开路近似及假想探头负载，不推断真实终端',
      });
    }
  }
  return found;
}
export function augmentLocalWire(g: UniversalGraph) {
  for (const { refs, nets, note } of fragments(g)) {
    if (g.modules.some((m) => m.type === type && m.refs[0] === refs[0])) continue;
    g.modules.push({
      id: 'fragment' + g.modules.length,
      type,
      refs,
      nets,
      inputs: nets,
      outputs: [],
      evidence: [note],
      missing: ['无可靠全局连接'],
      confidence: 0.6,
      parameters: {},
      dependencies: [],
      simulatable: false,
      controls: [],
      shared: refs,
      feedback: false,
    });
  }
}
export function localWire(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type !== type) return [];
  const match = fragments(g).find(
    (t) =>
      JSON.stringify(t.refs) === JSON.stringify(m.refs) && JSON.stringify(t.nets) === JSON.stringify(m.nets),
  );
  if (!match) return [];
  const [a, b] = m.refs.map((id) => g.parts.find((p) => p.id === id)!);
  const stub = a.nodes.every(Boolean);
  const nodes: Record<string, string> = { [m.nets[0]]: 'src', [m.nets[1]]: stub ? 'mid' : '0' };
  return (stub ? [1e12, 1e6] : [0]).map((load) => ({
    moduleId: m.id,
    mode: 'dc',
    diagnostic: true,
    scenario: '隔离线段 · ' + (load === 0 ? '分压' : load === 1e12 ? '近似开路' : '1 MΩ 探头'),
    refs: m.refs,
    devices: { [a.id]: 'ra', [b.id]: 'rb' },
    nodes,
    probe: 'v(mid)',
    assumption: '局部诊断 · ' + match.note + '。浮置测试源 ±100 mV，不合并原图网络。',
    netlist: [
      'Isolated local resistor path',
      'Vtest src 0 0',
      'Ra src mid ' + a.si,
      'Rb mid ' + (stub ? 'stub' : '0') + ' ' + b.si,
      ...(stub ? ['Rfixture stub 0 ' + load] : []),
      '.options filetype=ascii',
      '.dc Vtest -0.1 0.1 0.01',
      '.end',
      '',
    ].join('\n'),
  }));
}
