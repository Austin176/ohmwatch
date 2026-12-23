// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const fixture = 'Protected contact pair',
  coax = 'Coax continuity';
const tvs = 'https://www.ic-components.nl/files/0f/SP1005-01WTG.pdf#page=2';
const rf = 'https://kinghelm.net/productDetail/12239359';
const pin = (p: GraphPart, num: number, name: string) =>
  p.endpoints.find((e) => e.number === String(num) && e.name === name)?.node;
const contact = (p: GraphPart) => p.endpoints.length === 1 && p.kind === 'Test point';
type Link = { type: string; ids: string[]; nets: string[]; ground: string; url: string };
function links(g: UniversalGraph): Link[] {
  const active = g.parts.filter((p) => p.fitted);
  const ground = (x: string) => g.nets.some((n) => n.id === x && n.ground);
  const at = (x: string) => active.filter((q) => q.nodes.includes(x));
  const found: Link[] = [];
  for (const p of active) {
    if (p.issues.length) continue;
    if (p.partNumber === 'TLV8542RUGR' && /^TI\b/.test(p.manufacturer ?? '')) {
      const a = pin(p, 1, 'OUTA'),
        b = pin(p, 6, 'INB-'),
        ret = pin(p, 4, 'V-');
      if (!a || !b || !ret || !ground(ret) || a !== pin(p, 2, 'INA-') || ground(a) || ground(b) || a === b)
        continue;
      const sides = [a, b].map((n) =>
        at(n).flatMap((r) => {
          if (
            r.kind !== 'R' ||
            r.nodes.length !== 2 ||
            !r.si ||
            r.si <= 0 ||
            !Number.isFinite(r.si) ||
            r.issues.length
          )
            return [];
          const pad = r.nodes.find((x) => x !== n);
          if (!pad || ground(pad) || pad === a || pad === b) return [];
          const members = at(pad);
          const d = members.find(
            (q) =>
              q.partNumber === 'SP1005-01WTG' &&
              /^Littelfuse/i.test(q.manufacturer ?? '') &&
              pin(q, 1, '1') === ret &&
              pin(q, 2, '2') === pad,
          );
          const tip = members.find(contact);
          return d && tip && members.length === 3 && members.every((q) => !q.issues.length)
            ? [{ pad, ids: [r.id, d.id, tip.id] }]
            : [];
        }),
      );
      if (sides.some((s) => s.length !== 1)) continue;
      const [x, y] = sides.map((s) => s[0]);
      if (x.pad === y.pad) continue;
      found.push({
        type: fixture,
        ids: [...x.ids, ...y.ids],
        nets: [a, x.pad, y.pad, b],
        ground: ret,
        url: tvs,
      });
    }
    if (p.partNumber === 'KH-IPEX-K501-29' && /^kinghelm/i.test(p.manufacturer ?? '')) {
      const hub = pin(p, 4, 'SIG'),
        ret = pin(p, 1, 'GND');
      if (!hub || !ret || ground(hub) || !ground(ret) || ![2, 3].every((i) => pin(p, i, 'GND') === ret))
        continue;
      const branch = at(hub).filter((q) => q !== p);
      if (
        branch.length !== 2 ||
        branch.some((q) => q.kind !== 'R' || q.si !== 0 || q.nodes.length !== 2 || q.issues.length)
      )
        continue;
      const ends = branch.map((r) => r.nodes.find((n) => n !== hub));
      if (ends.some((n) => !n || ground(n)) || ends[0] === ends[1]) continue;
      const ports = ends.map((n) => at(n!).filter(contact));
      if (ports.some((s) => s.length !== 1 || s[0].issues.length)) continue;
      const modules = active.filter(
        (q) =>
          q.partNumber === 'ANNA-B402-00B' &&
          pin(q, 4, 'GND') === ret &&
          !q.issues.length &&
          [pin(q, 6, 'ANT'), pin(q, 5, 'ANT_INT')].every((n) => n && ends.includes(n)),
      );
      if (modules.length !== 1 || ends.some((n) => at(n!).length !== 3)) continue;
      const i = ends.indexOf(pin(modules[0], 6, 'ANT'));
      found.push({
        type: coax,
        ids: [p.id, branch[i].id, branch[1 - i].id, ports[i][0].id, ports[1 - i][0].id],
        nets: [ends[i]!, hub, ends[1 - i]!],
        ground: ret,
        url: rf,
      });
    }
  }
  return found;
}
export function augmentTerminal(g: UniversalGraph) {
  for (const t of links(g)) {
    if (g.modules.some((m) => m.type === t.type && m.refs[0] === t.ids[0])) continue;
    if (t.type === coax) g.parts.find((p) => p.id === t.ids[0])!.kind = 'Connector';
    g.modules.push({
      id: 'portac' + g.modules.length,
      type: t.type,
      refs: t.ids,
      inputs: t.nets,
      outputs: [],
      nets: [...t.nets, t.ground],
      ground: t.ground,
      evidence: [t.url],
      parameters: {},
      controls: [],
      shared: [],
      dependencies: [],
      feedback: false,
      confidence: 0.6,
      simulatable: false,
      missing: [
        t.type === fixture
          ? '隔离运放边界，仅测无源假负载，不涉及人体。'
          : '仅低频连通，未模拟天线、板线和射频特性。',
      ],
    });
  }
}
export function terminalBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== coax && m.type !== fixture) return [];
  const t = links(g).find(
    (s) =>
      s.type === m.type &&
      s.ground === m.ground &&
      s.ids.length === m.refs.length &&
      s.ids.every((id, i) => id === m.refs[i]) &&
      s.nets.every((n, i) => m.inputs[i] === n),
  );
  if (!t) return [];
  const radio = t.type === coax;
  const devices = Object.fromEntries(
    t.ids.map((id, i) => [
      id,
      (radio ? ['rjack', 'ra', 'rb', 'rtip1', 'rtip2'] : ['ra', 'ca', 'rtip1', 'rb', 'cb', 'rtip2'])[i],
    ]),
  );
  const nodes: Record<string, string> = { [t.ground]: '0' };
  t.nets.forEach(
    (n, i) => (nodes[n] = (radio ? ['ant', 'hub', 'internal'] : ['feed', 'drive', 'sense', 'sink'])[i]),
  );
  const resistance = (i: number) => g.parts.find((p) => p.id === t.ids[i])!.si;
  const loads = opts.loadOhms === undefined ? (radio ? [50, 1e6] : [1e3, 1e5, 1e6]) : [opts.loadOhms];
  return loads.map((r) => {
    if (!Number.isFinite(r) || r <= 0) throw Error('夹具电阻无效');
    const lines = radio
      ? [
          'Vtest src 0 AC 1',
          'Rs src ext 50',
          'Rtip1 ext ant 0.05',
          'Ra ant hub 0.02',
          'Rb hub internal 0.02',
          'Rjack hub coax 0.05',
          'Rtip2 internal probe 0.05',
          'Rprobe probe 0 1e6',
          'Rload coax 0 ' + r,
        ]
      : [
          'Vtest feed 0 AC 1',
          'Ra feed drive ' + resistance(0),
          'Ca drive 0 30p',
          'Rtip1 drive x 0.05',
          'Rload x y ' + r,
          'Rtip2 y sense 0.05',
          'Cb sense 0 30p',
          'Rb sense sink ' + resistance(3),
          'Rsink sink 0 1',
        ];
    return {
      moduleId: m.id,
      mode: 'ac',
      diagnostic: true,
      scenario: (radio ? '同轴低频' : '电阻夹具') + ' ' + r + ' Ω',
      refs: t.ids,
      devices,
      nodes,
      probe: radio ? 'v(coax)' : 'v(sense)',
      assumption:
        t.url +
        ' · 归一化交流传递函数，接触电阻假设 0.05 Ω，负载 ' +
        r +
        ' Ω。' +
        (radio
          ? '零欧跳线按 20 mΩ，ANT 测点经 50 Ω 源激励，ANT_INT 测点接 1 MΩ；断开无线模块及天线，不验证射频匹配。'
          : '独立电阻夹具，无人体。运放隔离，两端串联原图电阻，接收边界 1 Ω，SP1005 按零偏典型 30 pF，不模拟钳位。'),
      netlist: deck(lines.join('\n'), 'ac', '20 10 1000000'),
    };
  });
}

const route = '天线跳线传输 · ';
export function antennaRoutes(g: UniversalGraph, planned: Set<string>): SimulationJob[] {
  const jobs: SimulationJob[] = [];
  if (!g.modules.some((m) => m.type === coax)) return jobs;
  for (const t of links(g).filter((t) => t.type === coax)) {
    const [jack, a, b] = t.ids;
    const [src, hub, dst] = t.nets;
    for (const target of [a, b]) {
      const mod = g.modules.filter(
        (m) => m.type === 'Boundary' && m.refs.length === 1 && m.refs[0] === target && planned.has(m.id),
      );
      if (mod.length !== 1) continue;
      // Assess each link with its own load path. No coupling to DNP parts.
      const external = target === b;
      for (const open of [false, true]) {
        const lines = [
          'Antenna jumper transfer',
          'Vrf source 0 SIN(0 0.1 2.44G)',
          'Rsource source tx 50',
          'Ra tx hub ' + (open && !external ? '1e9' : '0.02'),
          'Rb hub rx ' + (open && external ? '1e9' : '0.02'),
          'Rint rx 0 50',
          'Rjack hub cable 0.05',
          'Rext cable 0 ' + (external ? '50' : '1e12'),
          '.options filetype=ascii',
          '.tran 2p 5n 1n 2p',
          '.end',
          '',
        ];
        jobs.push({
          moduleId: mod[0].id,
          mode: 'tran',
          scenario: route + (external ? '双端加载' : '内置路径') + (open ? ' · 开路' : ' · 导通'),
          refs: [a, b, jack],
          devices: { [a]: 'ra', [b]: 'rb', [jack]: 'rjack' },
          nodes: { [src]: 'tx', [hub]: 'hub', [dst]: 'rx', [t.ground]: '0' },
          probe: 'v(rx)',
          netlist: lines.join('\n'),
          assumption:
            'https://content.u-blox.com/sites/default/files/ANNA-B402_DataSheet_UBX-20032372.pdf#page=9 · ANT 50Ω。假设2.44GHz 100mV峰值、内部端等效50Ω、插座50mΩ、跳线20mΩ或开路1GΩ。外口' +
            (external ? '接50Ω' : '断开') +
            '。仅比较理想电阻分流，忽略分布参数、寄生和辐射，不能据此评价实际匹配。',
        });
      }
    }
  }
  return jobs;
}
export function verifyRoute(j: SimulationJob, p: import('./spice.ts').Plot) {
  if (!j.scenario?.startsWith(route)) return;
  const ext = j.scenario.includes('双端加载'),
    open = j.scenario.endsWith('开路');
  const a = open && !ext ? 1e9 : 0.02,
    b = open && ext ? 1e9 : 0.02,
    r = ext ? 50 : 1e12;
  const shunt = 1 / (1 / (50 + b) + 1 / (r + 0.05));
  const hub = (0.1 * shunt) / (shunt + 50 + a);
  const expected = [hub, (hub * 50) / (50 + b), (hub * r) / (r + 0.05)];
  if (
    p.warnings.length ||
    p.x.length < 1000 ||
    !p.x.every((t, i) => Number.isFinite(t) && (!i || t > p.x[i - 1]))
  )
    return { status: 'UNKNOWN', detail: '采样无效' };
  const peak = [];
  for (const [k, name] of ['v(hub)', 'v(rx)', 'v(cable)'].entries()) {
    const y = p.traces.find((t) => t.name === name)?.y;
    if (!y || y.length !== p.x.length || !y.every(Number.isFinite))
      return { status: 'UNKNOWN', detail: '缺端口波形' };
    if (y.some((v, i) => Math.abs(v - expected[k] * Math.sin(2 * Math.PI * 2.44e9 * p.x[i])) > 1e-8))
      return { status: 'FAIL', detail: '分流偏差' };
    peak.push(Math.max(...y));
  }
  return {
    status: 'PASS',
    detail:
      '内部端峰值 ' +
      (peak[1] * 1000).toFixed(3) +
      ' mV · 外口 ' +
      (peak[2] * 1000).toFixed(3) +
      ' mV · 仅电阻等效',
  };
}
