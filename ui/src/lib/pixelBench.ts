// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { deck } from './spice.ts';
const kind = 'Pixel frame';
const sources = [
  'https://www.blizzcartz.com/files/Data%20Sheets/Optoelectronics/LEDs/SMD%20LEDs/WS2812B-2020.pdf#page=3',
  'https://www.espressif.com/sites/default/files/documentation/esp32-c3-wroom-02_datasheet_en.pdf#page=11',
];
const pin = (p: GraphPart, i: number, name: string) => {
  const a = p.endpoints.filter((e) => e.number === String(i));
  return a.length === 1 && a[0].name === name ? a[0].node : '';
};
function path(g: UniversalGraph, p: GraphPart) {
  if (
    !p.fitted ||
    p.issues.length ||
    p.partNumber !== 'WS2812B-2020' ||
    p.manufacturer?.toLowerCase() !== 'worldsemi' ||
    p.endpoints.length !== 4 ||
    pin(p, 1, 'DO')
  )
    return;
  const data = pin(p, 3, 'DI'),
    ground = pin(p, 2, 'GND'),
    rail = pin(p, 4, 'VDD');
  const nets = [rail, ground, data];
  if (
    nets.some((n) => !n) ||
    new Set(nets).size !== 3 ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && [rail, data].includes(n.id))
  )
    return;
  const hosts = g.parts.filter(
    (q) =>
      q.fitted &&
      !q.issues.length &&
      q.partNumber === 'ESP32-C3-WROOM-02-N4' &&
      q.manufacturer?.startsWith('ESPRESSIF') &&
      pin(q, 1, '3V3') === rail &&
      pin(q, 9, 'GND') === ground &&
      pin(q, 19, 'EP') === ground &&
      pin(q, 18, 'IO0') === data,
  );
  if (
    hosts.length !== 1 ||
    g.parts.some((q) => q.fitted && q !== p && q !== hosts[0] && q.nodes.includes(data))
  )
    return;
  return { nets, host: hosts[0], ground, rail, data };
}
export function augmentPixel(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = path(g, p);
    if (!t || g.modules.some((m) => m.type === kind && m.refs.includes(p.id))) continue;
    p.kind = 'Addressable LED';
    if (t.host.kind === 'Unknown') t.host.kind = 'MCU';
    g.modules.push({
      id: 'pixel' + g.modules.length,
      type: kind,
      refs: [p.id, t.host.id],
      nets: t.nets,
      inputs: [t.rail, t.data],
      outputs: [],
      ground: t.ground,
      evidence: sources,
      parameters: {},
      dependencies: [],
      controls: [],
      shared: [],
      confidence: 0.7,
      feedback: false,
      simulatable: false,
      missing: ['共轨供电无保证工作区间，仅检查DI帧'],
    });
  }
}
const cases = ['GRB 24位', 'GRB 非法脉宽', 'GRB 复位不足', 'GRB 共轨欠压'];
const word = 0x96a53c;
export function pixelBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; currentA?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== kind) return [];
  const p = g.parts.find((p) => p.id === m.refs[0]),
    t = p && path(g, p);
  if (
    !p ||
    !t ||
    m.refs.length !== 2 ||
    t.host.id !== m.refs[1] ||
    m.nets.length !== 3 ||
    t.nets.some((n, i) => n !== m.nets[i])
  )
    throw Error('像素接线已改变');
  if (opts.voltage !== undefined || opts.currentA !== undefined || opts.loadOhms !== undefined)
    throw Error('共轨超出像素供电规格，仅允许诊断向量');
  return cases.map((scenario, k) => {
    const v = k === 3 ? 1 : 3.3;
    const points = ['0 0'];
    if (k !== 3)
      for (let i = 0; i < 24; i++) {
        const start = 5000 + 1280 * i;
        const width = k === 1 && i === 8 ? 480 : (word >> (23 - i)) & 1 ? 660 : 320;
        points.push(start + 'n 0', start + 5 + 'n 1', start + width + 'n 1', start + width + 5 + 'n 0');
      }
    const netlist = deck(
      [
        'Vrail rail 0 ' + v,
        'Vcode code 0 ' + (k === 3 ? '0' : 'PWL(' + points.join(' ') + ')'),
        'Eio drive 0 code 0 ' + v,
        'Rout drive di 40',
        'Cinput di 0 15p',
      ].join('\n'),
      'tran',
      '50n ' + (k === 2 ? 100 : 340) + 'u',
    );
    return {
      moduleId: m.id,
      mode: 'tran',
      scenario,
      refs: m.refs,
      nodes: { [t.rail]: 'rail', [t.data]: 'di', [t.ground]: '0' },
      devices: { [p.id]: 'cinput', [t.host.id]: 'eio' },
      probe: 'v(di)',
      netlist,
      diagnostic: true,
      assumption:
        '仅诊断。按非V6版像素供电下限3.7V高于主机3.6V上限，共轨无保证工作区间。假设3.3V已使能、40Ω驱动、15pF输入，1V故障假设禁发。仅校验DI时序，未验证锁存、发光或固件。' +
        sources.join(' '),
    };
  });
}
export function verifyPixel(j: SimulationJob, t: Plot) {
  const k = cases.indexOf(j.scenario ?? '');
  if (k < 0) return;
  const y = t.traces.find((s) => s.name === 'v(di)')?.y;
  const rail = t.traces.find((s) => s.name === 'v(rail)')?.y;
  const x = t.x;
  if (
    !y ||
    !rail ||
    t.warnings.length ||
    !x.length ||
    [x, y, rail].some((a) => a.length !== x.length || !a.every(Number.isFinite)) ||
    x[x.length - 1] < (k === 2 ? 99 : 339) * 1e-6
  )
    return { status: 'UNKNOWN' };
  const starts: number[] = [],
    ends: number[] = [];
  let high = false;
  for (let i = 0; i < x.length; i++) {
    if (!high && y[i] >= 0.65 * rail[i]) {
      starts.push(x[i]);
      high = true;
    } else if (high && y[i] <= 0.7) {
      ends.push(x[i]);
      high = false;
    }
  }
  let bad = 0,
    grb = 0;
  for (let i = 0; i < starts.length; i++) {
    const h = (ends[i] - starts[i]) * 1e9,
      l = (starts[i + 1] - ends[i]) * 1e9;
    const bit = h >= 580 && h <= 1000;
    if ((!bit && !(h >= 220 && h <= 380)) || (i < starts.length - 1 && (l < 580 || l > 1000 || h + l < 1250)))
      bad++;
    grb = grb * 2 + Number(bit);
  }
  const resetUs = (x[x.length - 1] - (ends[ends.length - 1] ?? 0)) * 1e6;
  const valid = starts.length === 24 && ends.length === 24 && !bad && resetUs > 280;
  const expected =
    k === 3
      ? !starts.length
      : k === 1
        ? starts.length === 24 && bad === 1 && resetUs > 280
        : k === 2
          ? !bad && resetUs < 280 && grb === word
          : valid && grb === word;
  return {
    status: expected && rail.every((v) => Math.abs(v - (k === 3 ? 1 : 3.3)) < 0.01) ? 'PASS' : 'FAIL',
    timing: valid,
    bits: starts.length,
    bad,
    resetUs,
    grb: grb.toString(16),
    supply: 'OUT_OF_RANGE',
    functional: 'UNKNOWN',
  };
}
