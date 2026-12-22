// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
const kind = 'I2S microphone';
const sources = [
  'https://cdn.sparkfun.com/assets/a/9/c/9/1/DS-000069-ICS-43434-v1.2.pdf#page=12',
  'https://www.espressif.com/sites/default/files/documentation/esp32-s3-mini-1_mini-1u_datasheet_en.pdf#page=11',
];
const pin = (p: GraphPart, i: number, name: string) => {
  const a = p.endpoints.filter((e) => e.number === String(i));
  return a.length === 1 && a[0].name === name ? a[0].node : '';
};
function path(g: UniversalGraph, p: GraphPart) {
  if (
    !p.fitted ||
    p.issues.length ||
    p.partNumber !== 'ICS-43434' ||
    !p.manufacturer?.startsWith('TDK InvenSense') ||
    p.endpoints.length !== 6
  )
    return;
  const nets = ['WS', 'LR', 'GND', 'SCK', 'VDD', 'SD'].map((name, i) => pin(p, i + 1, name));
  const [ws, lr, ground, clk, rail, sd] = nets;
  if (
    nets.some((n) => !n) ||
    new Set(nets).size !== 6 ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && n.id !== ground && nets.includes(n.id))
  )
    return;
  const hosts = g.parts.filter(
    (q) =>
      q.fitted &&
      !q.issues.length &&
      q.partNumber === 'ESP32-S3-MINI-1-N8' &&
      q.manufacturer?.startsWith('ESPRESSIF') &&
      pin(q, 3, '3V3') === rail &&
      pin(q, 2, 'GND') === ground &&
      pin(q, 15, 'IO11') === clk &&
      pin(q, 21, 'IO17') === ws &&
      pin(q, 22, 'IO18') === sd,
  );
  const connected = g.parts.filter(
    (q) => q.fitted && q !== p && q !== hosts[0] && q.nodes.some((n) => [ws, lr, clk, sd].includes(n)),
  );
  const r = (n: string, v: number) =>
    connected.find(
      (q) =>
        !q.issues.length &&
        q.kind === 'R' &&
        q.nodes.length === 2 &&
        q.nodes.includes(n) &&
        q.nodes.includes(ground) &&
        q.si === v,
    );
  const strap = r(lr, 0),
    pull = r(sd, 100000);
  if (hosts.length !== 1 || connected.length !== 2 || !strap || !pull) return;
  return {
    nets,
    refs: [p.id, hosts[0].id, strap.id, pull.id],
    ground,
    inputs: [rail, ws, lr, clk],
    outputs: [sd],
  };
}
export function augmentMic(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = path(g, p);
    if (!t || g.modules.some((m) => m.type === kind && m.refs.includes(p.id))) continue;
    p.kind = 'I2S microphone';
    g.modules.push({
      id: 'mic' + g.modules.length,
      type: kind,
      ...t,
      evidence: sources,
      parameters: {},
      dependencies: [],
      controls: [],
      shared: [],
      confidence: 0.8,
      feedback: false,
      simulatable: false,
      missing: ['仅数字接口，未验证声学采样、滤波或固件'],
    });
  }
}
const cases = ['I²S 左声道', 'I²S 跳线开路加测试上拉', 'I²S 末时钟缺失', 'I²S SD短路'];
const sample = 0xa596c3;
export function micBench(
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
    m.refs.length !== 4 ||
    t.refs.some((n, i) => n !== m.refs[i]) ||
    m.nets.length !== 6 ||
    t.nets.some((n, i) => n !== m.nets[i])
  )
    throw Error('麦克风接线已改变');
  if (opts.voltage !== undefined || opts.currentA !== undefined || opts.loadOhms !== undefined)
    throw Error('I²S 工况仅支持固定3.3V');
  const wave = (value: (k: number) => number) => {
    const points = ['0 0'];
    let prev = 0;
    for (let k = 0; k <= 64; k++) {
      const bit = value(k);
      if (bit !== prev) {
        points.push(1000 + k * 400 + 'n ' + prev, 1002 + k * 400 + 'n ' + bit);
        prev = bit;
      }
    }
    return 'PWL(' + points.join(' ') + ')';
  };
  const lines = [
    'ICS-43434 I2S',
    '.model digital SW(Ron=30 Roff=1e12 Vt=0.5 Vh=0.01)',
    '.model logic SW(Ron=30 Roff=1e12 Vt=1.65 Vh=0.01)',
    'Vdd vdd 0 3.3',
    'Vone one 0 1',
    'Vws src 0 PULSE(3.3 0 1u 2n 2n 12798n 25600n)',
    'Rws src ws 30',
    'Cws ws 0 5p',
    'Vclk edge 0 PULSE(0 1 1200n 2n 2n 198n 400n)',
    'Sclk edge ck run 0 digital',
    'Rck ck 0 100k',
    'Epulse pulse 0 ck 0 3.3',
    'Rdriver pulse clk 30',
    'Cclk clk 0 5p',
    'Rtest vdd lr 1meg',
    'Rpull sd 0 100k',
    'Cload sd 0 10p',
    'Vword word 0 ' + wave((k) => (k % 32 >= 1 && k % 32 <= 24 ? (sample >> (24 - (k % 32))) & 1 : 0)),
    'Vvalid valid 0 ' + wave((k) => Number(k % 32 >= 1 && k % 32 <= 24)),
    'Sleft valid left vdd ws logic',
    'Sright valid right ws 0 logic',
    'Rl left 0 1meg',
    'Rr right 0 1meg',
    'Slow left oe vdd lr logic',
    'Shigh right oe lr 0 logic',
    'Roe oe 0 1meg',
    'Sp vdd data word 0 digital',
    'Sn data 0 one word digital',
    'Sout data sd oe 0 digital',
  ];
  return cases.map((scenario, k) => ({
    moduleId: m.id,
    mode: 'tran',
    scenario,
    refs: m.refs,
    nodes: Object.fromEntries(t.nets.map((n, i) => [n, ['ws', 'lr', '0', 'clk', 'vdd', 'sd'][i]])),
    devices: Object.fromEntries(t.refs.map((n, i) => [n, ['sout', 'rdriver', 'rstrap', 'rpull'][i]])),
    probe: 'v(sd)',
    netlist: [
      ...lines,
      'Rstrap lr 0 ' + (k === 1 ? '1e12' : '0.05'),
      'Vrun run 0 ' + wave((i) => Number(i < (k === 2 ? 63 : 64))),
      ...(k === 3 ? ['Rfault sd 0 1'] : []),
      '.options filetype=ascii',
      '.save v(ws) v(lr) v(clk) v(sd) v(oe)',
      '.tran 8n 26.65u',
      '.end',
      '',
    ].join('\n'),
    assumption:
      '3.3V已上电、GPIO已配置，2.5MHz时钟，每帧64周期，预置24位补码A596C3延迟一拍。按实接100kΩ下拉，假设50mΩ跳线、1MΩ测试上拉、10pF负载。固定时窗数字接口，未模拟声学或固件。' +
      sources.join(' '),
  }));
}
export function verifyMic(j: SimulationJob, t: Plot) {
  const k = cases.indexOf(j.scenario ?? '');
  if (k < 0) return;
  const [ws, lr, clk, sd, oe] = ['ws', 'lr', 'clk', 'sd', 'oe'].map(
    (n) => t.traces.find((q) => q.name === 'v(' + n + ')')?.y,
  );
  if (
    !ws ||
    !lr ||
    !clk ||
    !sd ||
    !oe ||
    t.warnings.length ||
    t.x.length === 0 ||
    [ws, lr, clk, sd, oe, t.x].some((a) => a.length !== t.x.length || !a.every(Number.isFinite)) ||
    t.x[t.x.length - 1] < 26.6e-6
  )
    return { status: 'UNKNOWN' };
  let clocks = 0,
    driven = 0,
    word = 0,
    ok = true;
  for (let i = 1; i < clk.length; i++) {
    if (clk[i - 1] >= 1.65 || clk[i] < 1.65) continue;
    const b = clocks++;
    const active = b >= 32 === (k === 1) && b % 32 >= 1 && b % 32 <= 24;
    ok &&=
      (b < 32 ? ws[i] < 0.7 : ws[i] > 2.6) &&
      (k === 1 ? lr[i] > 2.6 : lr[i] < 0.7) &&
      (active ? oe[i] > 0.8 : oe[i] < 0.2);
    if (active) {
      driven++;
      word = word * 2 + Number(sd[i] > 2.6);
      ok &&= sd[i] < 0.7 || sd[i] > 2.6;
    }
  }
  return {
    status:
      ok && driven === 24 && clocks === (k === 2 ? 63 : 64) && word === (k === 3 ? 0 : sample)
        ? 'PASS'
        : 'FAIL',
    clocks,
    driven,
    word: word.toString(16),
    frameValid: ok && clocks === 64 && word === sample && driven === 24,
  };
}
