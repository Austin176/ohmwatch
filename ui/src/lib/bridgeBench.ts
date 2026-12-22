// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphPart, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';

const kind = 'Three phase bridge';
const evidence = [
  'https://uploadcdn.oneyac.com/attachments/files/brand_pdf/fortior/DE/4E/FD6288Q.pdf',
  'https://atta.szlcsc.com/upload/public/pdf/source/20210813/C5CB7DC3536D10310F1C24584D22DB85.pdf',
];
const sectors = [
  [0, 1],
  [0, 2],
  [1, 2],
  [1, 0],
  [2, 0],
  [2, 1],
];
const pin = (p: GraphPart, n: number, label: string) =>
  p.endpoints.find((e) => e.number === String(n) && e.name === label)?.node ?? '';
function topology(g: UniversalGraph, p: GraphPart) {
  if (
    !p.fitted ||
    p.issues.length ||
    p.partNumber !== 'FD6288Q' ||
    !/^Fortior Tech\b/i.test(p.manufacturer ?? '') ||
    p.footprint !== 'QFN-24-EP(4x4)' ||
    p.endpoints.length !== 25
  )
    return;
  const ground = pin(p, 6, 'COM');
  if (!ground || ground !== pin(p, 25, 'EP') || !g.nets.some((n) => n.id === ground && n.ground)) return;
  const phases = [18, 15, 12].map((n, i) => pin(p, n, 'VS' + (i + 1)));
  const good = g.parts.filter((t) => t.fitted && !t.issues.length);
  const mos = good
    .filter(
      (t) =>
        t.partNumber === 'HYG015N04LS1C2' &&
        /^HUAYI\b/i.test(t.manufacturer ?? '') &&
        t.footprint === 'DFN-8(5.2x5.9)' &&
        t.endpoints.length === 9,
    )
    .map((q) => ({ q, d: pin(q, 5, 'D'), s: pin(q, 1, 'S'), gate: pin(q, 4, 'G') }))
    .filter(
      ({ q, d, s, gate }) =>
        d &&
        s &&
        gate &&
        [2, 3].every((i) => pin(q, i, 'S') === s) &&
        [6, 7, 8, 9].every((i) => pin(q, i, 'D') === d),
    );
  const resistors = good.filter(
    (t) => t.kind === 'R' && t.nodes.length === 2 && t.si! > 0 && Number.isFinite(t.si),
  );
  const arms = [];
  for (let i = 0; i < 3; i++)
    for (const high of [true, false]) {
      const input = pin(p, (high ? 22 : 1) + i, (high ? 'HIN' : 'LIN') + (i + 1));
      const driver = pin(p, high ? 19 - 3 * i : 11 - i, (high ? 'HO' : 'LO') + (i + 1));
      const options = mos
        .filter((t) => (high ? t.s === phases[i] : t.d === phases[i] && t.s === ground))
        .flatMap((t) =>
          resistors
            .filter((r) => r.nodes.includes(t.gate) && r.nodes.includes(driver))
            .map((r) => ({ ...t, r, i, high, input, driver })),
        );
      if (options.length !== 1) return;
      arms.push(options[0]);
    }
  const rail = arms[0].d;
  if (arms.some((a) => a.high && a.d !== rail)) return;
  const nets = [ground, rail, ...phases, ...arms.flatMap((a) => [a.input, a.driver, a.gate])];
  if (
    nets.some((n) => !n) ||
    new Set(nets).size !== nets.length ||
    g.nets.some((n) => n.ground && nets.includes(n.id) && n.id !== ground)
  )
    return;
  const pads = good.filter(
    (t) => t.kind === 'Contact pad' && t.nodes.length === 1 && [rail, ground, ...phases].includes(t.nodes[0]),
  );
  if (![rail, ground, ...phases].every((n) => pads.some((t) => t.nodes[0] === n))) return;
  const refs = [p, ...arms.flatMap((a) => [a.q, a.r]), ...pads].map((t) => t.id);
  if (new Set(refs).size !== refs.length) return;
  return { arms, pads, ground, rail, phases, refs, nets };
}
export function augmentBridges(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = topology(g, p);
    if (!t) continue;
    if (p.kind === 'Unknown') p.kind = 'Gate driver';
    g.modules.push({
      id: 'bridge' + g.modules.length,
      type: kind,
      refs: t.refs,
      inputs: [t.rail],
      outputs: t.phases,
      ground: t.ground,
      controls: t.arms.map((a) => a.input),
      nets: t.nets,
      evidence,
      dependencies: [],
      shared: [],
      feedback: false,
      simulatable: false,
      confidence: 0.7,
      parameters: {},
      missing: ['外接电机参数与绕组反电势未知，仅星形阻性台架'],
    });
  }
}
export function bridgeBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== kind) return [];
  const p = g.parts.find((t) => t.id === m.refs[0]),
    t = p && topology(g, p);
  const v = opts.voltage ?? 12,
    r = opts.loadOhms ?? 10;
  if (!p || !t || v <= 0 || v > 24 || r < 1 || !Number.isFinite(v + r))
    throw Error('三相夹具需有效接线，0–24 V，负载至少 1 Ω');
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  nodes[t.ground] = '0';
  nodes[t.rail] = 'bus';
  const lines = [
    'Six step loaded bridge',
    'Vlink pos neg ' + v,
    '.model channel SW(Ron=0.0014 Roff=1e9 Vt=5 Vh=0.1)',
  ];
  t.phases.forEach((n, i) => {
    nodes[n] = 'phase' + i;
    lines.push('Rload' + i + ' ext' + i + ' star ' + r);
  });
  const ports = [],
    body = [];
  for (const [k, a] of t.arms.entries()) {
    const x = 'in' + k,
      y = 'drive' + k,
      z = 'gate' + k,
      src = nodes[a.s];
    nodes[a.input] = x;
    nodes[a.driver] = y;
    nodes[a.gate] = z;
    const wave = ['0 0'];
    sectors.forEach((pair, i) => {
      if (pair[a.high ? 0 : 1] === a.i)
        wave.push(
          i * 100 +
            2 +
            'u 0 ' +
            (i * 100 + 3) +
            'u 3.3 ' +
            (i * 100 + 97) +
            'u 3.3 ' +
            (i * 100 + 98) +
            'u 0',
        );
    });
    devices[a.q.id] = 'sarm' + k;
    devices[a.r.id] = 'rg' + k;
    lines.push(
      'Vcmd' + k + ' ' + x + ' 0 PWL(' + wave.join(' ') + ')',
      'Rg' + k + ' ' + y + ' ' + z + ' ' + a.r.si,
      'Cgate' + k + ' ' + z + ' ' + src + ' 1n',
      'Sarm' + k + ' ' + nodes[a.d] + ' ' + src + ' ' + z + ' ' + src + ' channel',
    );
    ports.push(x, y, src);
    body.push('Egate' + k + ' o' + k + ' s' + k + ' i' + k + ' 0 ' + 10 / 3.3);
  }
  devices[p.id] = 'xdriver';
  lines.push(
    'Xdriver ' + ports.join(' ') + ' driver',
    '.subckt driver ' + t.arms.flatMap((_, k) => ['i' + k, 'o' + k, 's' + k]).join(' '),
    ...body,
    '.ends',
  );
  for (const [k, pad] of t.pads.entries()) {
    const n = pad.nodes[0],
      other = n === t.ground ? 'neg' : n === t.rail ? 'pos' : 'ext' + t.phases.indexOf(n);
    devices[pad.id] = 'rpad' + k;
    lines.push('Rpad' + k + ' ' + nodes[n] + ' ' + other + ' 0.05');
  }
  lines.push(
    '.options filetype=ascii',
    '.save v(bus) v(star) v(phase0) v(phase1) v(phase2) i(vlink)',
    '.tran 0.25u 600u',
    '.end',
    '',
  );
  return [
    {
      moduleId: m.id,
      refs: t.refs,
      devices,
      nodes,
      probe: 'i(vlink)',
      netlist: lines.join('\n'),
      mode: 'tran',
      scenario: '三相六步 · 阻性星形负载',
      assumption:
        evidence.join(' · ') +
        ' · 假设母线 ' +
        v +
        ' V，各相 ' +
        r +
        ' Ω 同相焊盘并联，每接点 50 mΩ。输入 3.3 V、理想隔离驱动 10 V、栅电容 1 nF、导通 1.4 mΩ，外部换相留间隔。未建模自举、欠压、死区保护、体二极管及电机。',
    },
  ];
}
export function verifyBridge(plot: Plot) {
  if (plot.warnings.length) return 'UNKNOWN';
  for (const [i, [hi, lo]] of sectors.entries()) {
    const k = plot.x.findIndex((x) => x >= (i * 100 + 45) * 1e-6 && x <= (i * 100 + 55) * 1e-6);
    const get = (name: string) => plot.traces.find((t) => t.name === name)?.y[k] ?? NaN;
    const v = get('v(bus)'),
      amps = -get('i(vlink)'),
      star = get('v(star)'),
      a = [0, 1, 2].map((j) => get('v(phase' + j + ')'));
    if (k < 0 || ![v, amps, star, ...a].every(Number.isFinite)) return 'UNKNOWN';
    if (!(
      v > 0 &&
      amps > 0 &&
      a[hi] > 0.95 * v &&
      a[lo] < 0.05 * v &&
      Math.abs(a[3 - hi - lo] - star) < 0.01 * v &&
      Math.abs(star - 0.5 * v) < 0.05 * v
    ))
      return 'FAIL';
  }
  return 'PASS';
}

