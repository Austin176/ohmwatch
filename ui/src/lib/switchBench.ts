// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { contactBench } from './contactNetwork.ts';
import { deck } from './spice.ts';

const isolated = 'Isolated tactile fixture',
  slide = 'Selector capacitor transient';
const available = (p: GraphPart) => p.fitted && !p.issues.length;
const pin = (p: GraphPart, k: number, role = String(k)) => {
  const list = p.endpoints.filter((e) => e.number === String(k));
  return list.length === 1 && list[0].name === role ? list[0].node : undefined;
};
function discover(g: UniversalGraph, sw: GraphPart) {
  if (!available(sw)) return;
  const a = pin(sw, 2),
    b = pin(sw, 3);
  const grounded = (id: string) => g.nets.some((n) => n.id === id && n.ground);
  if (!a || !b || a === b || grounded(a) || (pin(sw, 4) !== b && sw.endpoints.length === 4)) return;
  if (
    sw.kind === 'Button' &&
    sw.partNumber === 'TS24CA' &&
    sw.manufacturer?.startsWith('SHOU HAN') &&
    sw.footprint === 'SMD,4.6x1.8mm' &&
    sw.endpoints.length === 4 &&
    grounded(b) &&
    pin(sw, 1) === b &&
    g.nets.some((n) => n.id === a && n.members.length === 1 && n.members[0] === sw.id)
  ) {
    return {
      type: isolated,
      refs: [sw.id],
      nets: [a, b],
      why: 'https://www.lcsc.com/product-detail/Tactile-Switches_SHOU-HAN-TS24CA_C393942.html · 1–2 触点假设，3/4 与 1 同地，信号端无其他器件，外部夹具独测，未建立任何系统联动',
    };
  }
  const ret = pin(sw, 4);
  if (
    sw.partNumber !== '拨动开关_侧' ||
    sw.footprint !== '插件' ||
    sw.endpoints.length !== 5 ||
    pin(sw, 1) !== '' ||
    !ret ||
    !grounded(ret) ||
    pin(sw, 5) !== ret ||
    grounded(b)
  )
    return;
  const fit = g.parts.filter(available);
  const ports = fit.filter(
    (p) =>
      p.kind === 'Polarized port' &&
      p.endpoints.length === 2 &&
      pin(p, 1, '+') === a &&
      pin(p, 2, '-') === ret,
  );
  const pass = fit.filter(
    (p) =>
      p.nodes.length === 2 &&
      p.nodes.every(Boolean) &&
      p.nodes[0] !== p.nodes[1] &&
      Number.isFinite(p.si) &&
      p.si! > 0,
  );
  const caps = pass.filter((p) => p.kind === 'C' && p.nodes.includes(b) && p.nodes.includes(ret));
  if (ports.length !== 1 || !caps.length || caps.length > 60) return;
  const resistors = pass.filter((p) => p.kind === 'R');
  const taps = resistors.flatMap((hi) => {
    if (!hi.nodes.includes(b)) return [];
    const mid = hi.nodes.find((n) => n !== b)!;
    if (grounded(mid) || mid === a) return [];
    return resistors
      .filter((lo) => lo.nodes.includes(mid) && lo.nodes.includes(ret))
      .map((lo) => ({ mid, hi, lo }));
  });
  if (taps.length !== 1) return;
  const { hi, lo, mid } = taps[0];
  return {
    type: slide,
    refs: [sw.id, ports[0].id, hi.id, lo.id, ...caps.map((p) => p.id)],
    nets: [a, ret, b, mid],
    why: '按符号 2–3 假设闭合，1 悬空、4/5 同地。正负端口、并联电容及分压支路，未确认开关内部接线',
  };
}
export function augmentSwitches(g: UniversalGraph) {
  for (const p of g.parts) {
    if (!['TS24CA', '拨动开关_侧'].includes(p.partNumber ?? '')) continue;
    const path = discover(g, p);
    if (!path || g.modules.some((m) => m.type === path.type && m.refs[0] === p.id)) continue;
    const { type, nets, refs, why } = path;
    g.modules.push({
      type,
      nets,
      refs,
      inputs: nets.slice(0, 2),
      outputs: nets.slice(2),
      ground: nets[1],
      id: 'switch' + g.modules.length,
      parameters: {},
      feedback: false,
      shared: [],
      dependencies: [],
      controls: [],
      simulatable: false,
      confidence: 0.5,
      evidence: [why],
      missing: ['仅夹具诊断，触点假设待核实'],
    });
  }
}
export function switchBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== slide && m.type !== isolated) return [];
  const sw = g.parts.find((p) => p.id === m.refs[0]);
  const path = sw && discover(g, sw);
  if (
    !path ||
    path.type !== m.type ||
    path.refs.length !== m.refs.length ||
    path.refs.some((r, i) => r !== m.refs[i]) ||
    path.nets.some((n, i) => n !== m.nets[i])
  )
    throw Error('开关路径已改变');
  if (m.type === isolated) return contactBench(g, { ...m, type: 'Button continuity' }, opts);
  const [a, ret, b, mid] = m.nets;
  const [, port, hi, lo, ...caps] = m.refs.map((r) => g.parts.find((p) => p.id === r)!);
  const devices: Record<string, string> = {
    [m.refs[0]]: 'mcontact',
    [port.id]: 'rport',
    [hi.id]: 'rhi',
    [lo.id]: 'rlo',
  };
  caps.forEach((p, i) => (devices[p.id] = 'c' + i));
  const tau = 100 * caps.reduce((s, p) => s + p.si!, 0);
  return [
    {
      moduleId: m.id,
      mode: 'tran',
      scenario: '接通充电与断开泄放',
      refs: m.refs,
      diagnostic: true,
      devices,
      nodes: { [a]: 'src', [ret]: '0', [b]: 'load', [mid]: 'tap' },
      probe: 'v(load)',
      assumption:
        m.evidence[0] +
        ' · 1 V 夹具串联 10 Ω，附加 100 Ω 泄放负载，NMOS 近似触点。忽略稳压器与 ADC 动态，不代表系统供电',
      netlist: deck(
        [
          'Vtest supply 0 1',
          'Rport supply src 10',
          'Vctrl ctl 0 PULSE(0 5 ' +
            tau / 10 +
            ' ' +
            tau / 1000 +
            ' ' +
            tau / 1000 +
            ' ' +
            tau +
            ' ' +
            tau * 10 +
            ')',
          'Mcontact src ctl load 0 contact',
          '.model contact NMOS(VTO=1 KP=3)',
          'Rfixture load 0 100',
          'Rhi load tap ' + hi.si,
          'Rlo tap 0 ' + lo.si,
          ...caps.map((p, i) => 'C' + i + ' load 0 ' + p.si),
        ].join('\n'),
        'tran',
        tau / 500 + ' ' + tau * 7,
      ),
    },
  ];
}
