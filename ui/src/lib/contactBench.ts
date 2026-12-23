// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import { augmentContacts, contactBench } from './contactNetwork.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const pair = 'Breakout continuity';
const key = 'Mapped tactile contact';
const cable = 'Socket contact path';
const socket = (p: GraphPart) =>
  p.kind === 'Unknown' &&
  /^(FPC-05F-\d+PH20|TF-01A|TF-115-BCP9|AFC07-S10ECA-00|GT-USB-7010ASV|HDR-[MF]_2\.54_\d+x\d+P?|1\.0WT-2P|MagPogo|NTC_connector)$/i.test(
    p.partNumber ?? '',
  );
function expand(g: UniversalGraph) {
  return {
    ...g,
    modules: [...g.modules],
    parts: g.parts.map((p) => (socket(p) && !p.issues.length ? { ...p, kind: 'Connector' } : p)),
  };
}
export function augmentContactLoops(g: UniversalGraph) {
  const view = expand(g);
  const existing = new Set(
    g.modules
      .filter((m) => [pair, key, cable, 'Connector loop', 'Button continuity'].includes(m.type))
      .map((m) => m.refs[0]),
  );
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  let id = g.modules.reduce((k, m) => (/^m\d+$/.test(m.id) ? Math.max(k, Number(m.id.slice(1)) + 1) : k), 0);
  function add(type: string, refs: string[], inputs: string[], why: string) {
    if (existing.has(refs[0])) return;
    existing.add(refs[0]);
    g.modules.push({
      id: 'm' + id++,
      type,
      refs,
      inputs,
      outputs: [],
      nets: inputs,
      ground: nets.get(inputs[1])?.ground ? inputs[1] : undefined,
      evidence: [why],
      confidence: 0.55,
      missing: ['需验证接触参数与外部接线'],
      dependencies: [],
      controls: [],
      feedback: false,
      shared: [],
      parameters: {},
      simulatable: false,
    });
  }
  const start = view.modules.length;
  augmentContacts(view);
  for (const m of view.modules.slice(start)) {
    if (
      m.type !== 'Connector loop' ||
      existing.has(m.refs[0]) ||
      !g.parts.some((p) => m.refs.includes(p.id) && socket(p))
    )
      continue;
    g.modules.push({ ...m, id: 'm' + id++, type: cable });
    existing.add(m.refs[0]);
  }
  const points = new Map<string, GraphPart>();
  for (const p of view.parts) {
    if (!p.fitted || p.issues.length) continue;
    if (p.kind === 'Connector' && p.nodes.length === 1 && p.nodes[0] && !nets.get(p.nodes[0])?.ground)
      points.set(p.nodes[0], p);
    if (p.kind !== 'Button' || p.nodes.length !== 4 || existing.has(p.id)) continue;
    const pins = new Map(p.endpoints.map((e) => [e.number, e.node]));
    if (pins.size !== 4 || !['1', '2', '3', '4'].every((k) => pins.has(k))) continue;
    const pn = p.partNumber;
    let a = '',
      b = '',
      why = '';
    if (
      pn === 'SKTDLDE010' &&
      /^ALPSALPINE/i.test(p.manufacturer ?? '') &&
      nets.get(pins.get('1')!)?.ground &&
      pins.get('3') === pins.get('1') &&
      pins.get('4') === pins.get('1')
    ) {
      a = pins.get('2')!;
      b = pins.get('1')!;
      why =
        '2–1 假设，另两脚同地，封装与厂家表贴说明需复核 https://tech.alpsalpine.com/e/products/detail/SKTDLDE010/';
    } else if (
      pn === 'TS-1187A-B-A-B' &&
      /^XKB/i.test(p.manufacturer ?? '') &&
      !pins.get('2') &&
      !pins.get('3')
    ) {
      a = pins.get('1')!;
      b = pins.get('4')!;
      why = '1–4 假设 https://www.lcsc.com/product-detail/C318884.html';
    } else if (
      pn === 'TS665CJ' &&
      /^SHOU HAN/i.test(p.manufacturer ?? '') &&
      !pins.get('1') &&
      !pins.get('3')
    ) {
      a = pins.get('2')!;
      b = pins.get('4')!;
      why = '2–4 假设 https://www.lcsc.com/product-detail/C393938.html';
    }
    if (!a || !b || a === b || [a, b].some((n) => !nets.get(n)?.members.some((r) => r !== p.id))) continue;
    if (nets.get(a)?.ground) [a, b] = [b, a];
    if (nets.get(a)?.ground) continue;
    add(key, [p.id], [a, b], pn + ' · 仅实接两网的接触假设，非已核引脚图 · ' + why);
  }
  // Two separate breakout pins feed the two sides of a floating measurement.
  for (const p of view.parts) {
    if (!p.fitted || p.issues.length || p.kind !== 'Connector' || p.nodes.length < 2) continue;
    const connected = [
      ...new Set(
        p.endpoints
          .filter((e) => points.has(e.node) && !/^(NC|SHIELD|SHELL|MP|CASE|TAB|SH)\d*$/.test(e.role))
          .map((e) => e.node),
      ),
    ].sort();
    for (let i = 1; i < connected.length; i += 2) {
      const a = connected[i - 1],
        b = connected[i];
      const l = points.get(a)!,
        r = points.get(b)!;
      add(
        pair,
        [l.id, r.id, p.id],
        [a, b],
        l.id +
          ' / ' +
          r.id +
          ' → ' +
          p.id +
          ' 引脚 ' +
          [a, b].map((n) => p.endpoints.find((e) => e.node === n)?.number).join(' / '),
      );
    }
  }
}
export function contactLoopBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type === key || m.type === cable)
    return contactBench(
      m.type === key ? g : expand(g),
      { ...m, type: m.type === key ? 'Button continuity' : 'Connector loop' },
      opts,
    );
  if (m.type !== pair) return [];
  const [a, b] = m.inputs,
    [l, r, p] = m.refs;
  const [left, right, port] = m.refs.map((id) => g.parts.find((t) => t.id === id));
  const v = opts.voltage ?? 0.1,
    load = opts.loadOhms ?? 1000;
  if (
    !a ||
    !b ||
    a === b ||
    !left?.fitted ||
    !right?.fitted ||
    !port?.fitted ||
    left.nodes[0] !== a ||
    right.nodes[0] !== b ||
    ![a, b].every((n) => port.nodes.includes(n)) ||
    ![v, load].every((t) => Number.isFinite(t) && t > 0)
  )
    throw Error('引出回路无效');
  return [
    {
      moduleId: m.id,
      mode: 'dc',
      scenario: '双引出点通断',
      diagnostic: true,
      refs: m.refs,
      devices: { [l]: 'rleft', [r]: 'rright', [p]: 'rport' },
      nodes: { [a]: 'n1', [b]: 'n2' },
      probe: 'i(vdrive)',
      assumption:
        m.evidence[0] +
        ' · 浮地双线夹具，每触点假设 50 mΩ，外接 ' +
        load +
        ' Ω，隔离其他支路，不验证协议或板上供电',
      netlist: deck(
        [
          'Vdrive src 0 0',
          'Rleft src n1 0.05',
          'Rright n2 0 0.05',
          'Rport n1 hi 0.05',
          'Rload hi lo ' + load,
          'Rreturn lo n2 0.05',
        ].join('\n'),
        'dc',
        'Vdrive 0 ' + v + ' ' + v / 100,
      ),
    },
  ];
}
