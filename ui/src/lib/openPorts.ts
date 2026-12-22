// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { SolvedPageNets } from '../../../src/collector/schematicNetSolver.ts';
import { deck } from './spice.ts';

type Fragment = SolvedPageNets['localWires'] extends Map<number, infer T> ? T : never;
const type = 'Floating terminal continuity';

function candidates(g: UniversalGraph) {
  const pairs: { id: string; net: string; evidence: string }[] = [];
  const groups = new Map<string, { p: UniversalGraph['parts'][number]; number: string; wire: Fragment }[]>();
  for (const p of g.parts)
    for (const e of p.endpoints) {
      const wire = (e as { localWire?: Fragment }).localWire;
      if (
        !wire ||
        wire.count !== 2 ||
        !Number.isInteger(wire.page) ||
        !Number.isInteger(wire.wire) ||
        !Array.isArray(wire.labels) ||
        wire.labels.length !== 2 ||
        new Set(wire.labels).size !== 2 ||
        wire.labels.some((n) => !n) ||
        e.node ||
        e.role === 'NC'
      )
        continue;
      const key = JSON.stringify([p.boardId, wire.page, wire.wire]);
      const group = groups.get(key) ?? [];
      group.push({ p, number: e.number, wire });
      groups.set(key, group);
    }
  for (const group of groups.values()) {
    if (group.length !== 2 || group.some((q) => !q.p.fitted || q.p.issues.length || q.p.units.length !== 1))
      continue;
    const jack = group.find((q) => q.p.kind === 'Connector');
    const load = group.find((q) => q.p.kind === 'AC-DC port');
    if (
      !jack ||
      !load ||
      jack.p.endpoints.length !== 2 ||
      !jack.number ||
      JSON.stringify(jack.wire.labels) !== JSON.stringify(load.wire.labels)
    )
      continue;
    const line = load.p.endpoints.find((e) => e.number === load.number);
    const neutral = load.p.endpoints.filter((e) => e.name === 'N' && e.node);
    const ret = jack.p.endpoints.find((e) => e.node && e.number !== jack.number);
    if (
      line?.name !== 'L' ||
      neutral.length !== 1 ||
      !ret ||
      ret.node !== neutral[0].node ||
      jack.wire.labels.includes(ret.node)
    )
      continue;
    const net = g.nets.find((n) => n.id === ret.node);
    if (
      !net ||
      net.ground ||
      net.pins.length !== 2 ||
      net.members.length !== 2 ||
      ![jack, load].every((q) => net.members.includes(q.p.id))
    )
      continue;
    pairs.push({
      id: jack.p.id,
      net: ret.node,
      evidence:
        jack.p.id +
        '.' +
        jack.number +
        ' 至 ' +
        load.p.id +
        '.' +
        load.number +
        ' 物理线段 ' +
        jack.wire.page +
        '/' +
        jack.wire.wire +
        ' 存在冲突标签 ' +
        jack.wire.labels.join(' / ') +
        '。返回脚 ' +
        ret.number +
        ' 接 ' +
        ret.node,
    });
  }
  return pairs;
}

export function augmentOpenPorts(g: UniversalGraph) {
  for (const { id, net, evidence } of candidates(g)) {
    if (g.modules.some((m) => m.type === type && m.refs[0] === id)) continue;
    g.modules.push({
      id: 'continuity' + g.modules.length,
      type,
      refs: [id],
      nets: [net],
      inputs: [net],
      outputs: [],
      evidence: [evidence],
      missing: ['标签冲突、实际接触电阻、全局连接未确认'],
      confidence: 0.5,
      parameters: {},
      dependencies: [],
      controls: [],
      shared: [],
      feedback: false,
      simulatable: false,
    });
  }
}

export function openPorts(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type !== type || m.refs.length !== 1 || m.nets.length !== 1) return [];
  const pair = candidates(g).find((t) => t.id === m.refs[0] && t.net === m.nets[0]);
  if (!pair) return [];
  return [0.01, 1].map((r) => ({
    moduleId: m.id,
    mode: 'dc',
    scenario: '浮置端子 · ' + (r === 1 ? '劣化接触' : '低阻接触'),
    diagnostic: true,
    refs: [pair.id],
    devices: { [pair.id]: 'rpin' },
    nodes: { [pair.net]: 'ret' },
    probe: 'v(drop)',
    assumption:
      '局部诊断 · ' +
      pair.evidence +
      '。脱离有源器件与实际供电，仅仿真假设的浮置 ±10mV 夹具、1Ω 跨端负载和两只 ' +
      r +
      'Ω 触点。未合并标签、未模拟变换器输入或验证安规。',
    netlist: deck(
      [
        'Vstim src 0 0',
        'Rpin src tip ' + r,
        'Rfixture tip ret 1',
        'Rback ret 0 ' + r,
        'Ediff drop 0 tip ret 1',
      ].join('\n'),
      'dc',
      'Vstim -0.01 0.01 0.001',
    ),
  }));
}
