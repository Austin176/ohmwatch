// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
const kind = 'SPI NAND ID';
const sources = [
  'https://www.mouser.com/datasheet/2/949/Winbond_Electronics_09072023_W25N01GV_Rev_R_070323-3313374.pdf#page=30',
  'https://download.kamami.pl/p585165-Allwinner_F1C200s_Datasheet_V1.0.pdf#page=14',
];
const pin = (p: GraphPart, i: number, name: string) => {
  const a = p.endpoints.filter((e) => e.number === String(i));
  return a.length === 1 && a[0].name === name ? a[0].node : '';
};
function path(g: UniversalGraph, p: GraphPart) {
  if (
    !p.fitted ||
    p.issues.length ||
    p.partNumber !== 'W25N01GVZEIG' ||
    !p.manufacturer?.startsWith('Winbond') ||
    p.endpoints.length !== 9
  )
    return;
  const [cs, so, wp, ground, si, clk, hold, vcc, ep] = [
    '#CS',
    'DO/IO1',
    '#WP/IO2',
    'GND',
    'DI/IO0',
    'CLK',
    '#HOLD/IO3',
    'VCC',
    'EP',
  ].map((s, i) => pin(p, i + 1, s));
  const nets = [vcc, ground, clk, cs, so, si];
  if (
    nets.some((n) => !n) ||
    new Set(nets).size !== 6 ||
    wp !== vcc ||
    hold !== vcc ||
    ep !== ground ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && nets.includes(n.id) && n.id !== ground)
  )
    return;
  const hosts = g.parts.filter(
    (q) =>
      q.fitted &&
      !q.issues.length &&
      q.partNumber === 'F1C200S' &&
      q.manufacturer?.startsWith('Allwinner') &&
      pin(q, 89, 'GND') === ground &&
      [5, 20, 50].every((i) => pin(q, i, 'VCC-IO') === vcc) &&
      [clk, cs, so, si].every((n, i) => pin(q, 59 + i, 'PC' + i) === n),
  );
  if (hosts.length !== 1) return;
  return { nets, host: hosts[0], ground, inputs: [vcc, clk, cs, si], outputs: [so] };
}
export function augmentNand(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = path(g, p);
    if (!t || g.modules.some((m) => m.type === kind && m.refs.includes(p.id))) continue;
    p.kind = 'SPI NAND';
    g.modules.push({
      id: 'nand' + g.modules.length,
      type: kind,
      refs: [p.id, t.host.id],
      nets: t.nets,
      inputs: t.inputs,
      outputs: t.outputs,
      ground: t.ground,
      evidence: sources,
      parameters: {},
      dependencies: [],
      controls: [],
      shared: [],
      confidence: 0.85,
      feedback: false,
      simulatable: false,
      missing: ['仅JEDEC ID事务，未验证存储及引导'],
    });
  }
}
const bits = (v: number, n: number) => Array.from({ length: n }, (_, i) => (v >> (n - 1 - i)) & 1);
function wave(b: number[]) {
  const points = ['0 0'];
  let prev = 0;
  for (const [k, x] of [...b, 0].entries()) {
    if (x === prev) continue;
    const u = 10 + k * 10;
    points.push(u + 'u ' + prev, u + 0.05 + 'u ' + x);
    prev = x;
  }
  return 'PWL(' + points.join(' ') + ')';
}
const cases = ['9Fh + 8 dummy', '9Eh 非读ID', 'CS未选中', 'dummy期间时钟停止'];
export function nandBench(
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
    m.nets.length !== 6 ||
    t.nets.some((n, i) => n !== m.nets[i])
  )
    throw Error('SPI NAND 接线已改变');
  const v = opts.voltage ?? 3.3;
  if (!Number.isFinite(v) || v < 2.7 || v > 3.6 || opts.currentA !== undefined || opts.loadOhms !== undefined)
    throw Error('SPI NAND 仅支持2.7–3.6V恒压');
  const nodes = Object.fromEntries(t.nets.map((n, i) => [n, ['vdd', '0', 'clk', 'cs', 'so', 'si'][i]]));
  const common = [
    'SPI NAND read ID',
    '.model gate SW(Ron=30 Roff=1e12 Vt=0.5 Vh=0.01)',
    '.model logic SW(Ron=10 Roff=1e12 Vt=1.35 Vh=0.01)',
    'Vdd vdd 0 ' + v,
    'Vone one 0 1',
    'Vtick tick 0 PULSE(0 1 14u 50n 50n 4u 10u)',
    'Srun tick ck run 0 gate',
    'Rck ck 0 100k',
    'Ridle so 0 100k',
    'Cso so 0 10p',
  ];
  for (const [x, ctl] of [
    ['cs', 'sel'],
    ['clk', 'ck'],
    ['si', 'cmd'],
  ])
    common.push(
      'Sp' + x + ' vdd ' + x + ' ' + ctl + ' 0 gate',
      'Sn' + x + ' ' + x + ' 0 one ' + ctl + ' gate',
      'C' + x + ' ' + x + ' 0 10p',
    );
  common.push(
    'Sselect vdd selected vdd cs logic',
    'Rselect selected 0 1meg',
    'Sclk selected high clk 0 logic',
    'Rhigh high 0 1meg',
    'Sone high hi si 0 logic',
    'Rhi hi 0 1meg',
    'Szero high lo vdd si logic',
    'Rlo lo 0 1meg',
    'Vread d0 0 PULSE(0 1 170u 10n 10n 240u 1m)',
  );
  const command = bits(0x9f, 8);
  // Each window stores a match voltage only if selected and clocked. Dummy data is ignored.
  for (let k = 0; k < 16; k++) {
    const sample = k >= 8 ? 'high' : command[k] ? 'hi' : 'lo';
    common.push(
      'Vw' + k + ' w' + k + ' 0 PULSE(0 1 ' + (15 + 10 * k) + 'u 10n 10n 1u 1m)',
      'Slatch' + k + ' ' + sample + ' b' + k + ' w' + k + ' 0 gate',
      'Cb' + k + ' b' + k + ' 0 2p',
      'Rb' + k + ' b' + k + ' 0 1e11',
      'Sbit' + k + ' d' + k + ' d' + (k + 1) + ' b' + k + ' 0 logic',
      'Rd' + k + ' d' + (k + 1) + ' 0 1meg',
    );
  }
  common.push(
    'Vid rom 0 ' + wave([...Array(16).fill(0), ...bits(0xefaa21, 24)]),
    'Sprom vdd data rom 0 gate',
    'Snrom data 0 one rom gate',
    'Sout data so d16 0 gate',
  );
  return cases.map((scenario, k) => ({
    moduleId: m.id,
    mode: 'tran',
    scenario,
    refs: m.refs,
    nodes,
    devices: { [p.id]: 'sout', [t.host.id]: 'spclk' },
    probe: 'v(so)',
    netlist: [
      ...common,
      'Vcmd cmd 0 ' + wave(bits(k === 1 ? 0x9e : 0x9f, 8)),
      'Vsel sel 0 ' + (k === 2 ? '1' : 'PULSE(1 0 5u 50n 50n 407u 1m)'),
      'Vrun run 0 ' + wave([...Array(8).fill(1), ...Array(32).fill(k === 3 ? 0 : 1)]),
      '.options filetype=ascii',
      '.save v(clk) v(cs) v(si) v(so) v(d16) v(vdd)',
      '.tran 0.2u 415u 0 0.2u',
      '.end',
      '',
    ].join('\n'),
    assumption:
      '假设已供电并配置SPI0，100kHz、30Ω驱动、10pF及100kΩ下拉。固定时窗采样9Fh及8个空时钟，预置ID EFAA21；错误帧仅抑制本次响应，不模拟存储、其它指令及启动。' +
      sources.join(' '),
  }));
}
export function verifyNand(j: SimulationJob, t: Plot) {
  const k = cases.indexOf(j.scenario ?? '');
  if (k < 0) return;
  const signal = (s: string) => t.traces.find((x) => x.name === 'v(' + s + ')')?.y;
  const clk = signal('clk'),
    cs = signal('cs'),
    si = signal('si'),
    so = signal('so'),
    en = signal('d16'),
    rail = signal('vdd');
  if (
    !clk ||
    !cs ||
    !si ||
    !so ||
    !en ||
    !rail ||
    t.warnings.length ||
    !t.x.length ||
    [clk, cs, si, so, en, rail].some((a) => a.length !== t.x.length || !a.every(Number.isFinite))
  )
    return { status: 'UNKNOWN' };
  let id = 0,
    command = 0,
    clocks = 0,
    ok = true;
  for (let i = 1; i < clk.length; i++) if (clk[i] > 1.5 && clk[i - 1] <= 1.5) clocks++;
  for (let b = 0; b < 40; b++) {
    const i = t.x.findIndex((x) => x >= (16 + b * 10) * 1e-6);
    if (i < 0) return { status: 'UNKNOWN' };
    const high = rail[i] * 0.7,
      low = rail[i] * 0.3;
    ok &&= (k === 2 ? cs[i] > high : cs[i] < low) && (k === 3 && b >= 8 ? clk[i] < low : clk[i] > high);
    if (b < 8) command = command * 2 + Number(si[i] > high);
    if (b >= 16) id = id * 2 + Number(so[i] > high);
    if (!k && b >= 16) ok &&= en[i] > 0.8 && (so[i] < low || so[i] > high);
    else ok &&= en[i] < 0.2 && so[i] < low;
  }
  return {
    status:
      ok &&
      clocks === (k === 3 ? 8 : 40) &&
      command === (k === 1 ? 0x9e : 0x9f) &&
      id === (k === 0 ? 0xefaa21 : 0)
        ? 'PASS'
        : 'FAIL',
    command: command.toString(16),
    clocks,
    id: id.toString(16),
  };
}
