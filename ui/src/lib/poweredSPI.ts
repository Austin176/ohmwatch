// SPDX-License-Identifier: AGPL-3.0-only
import { burstBench, ddrPath, ddrStimulus } from './ddrWindow.ts';
import type { GraphModule, UniversalGraph, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { boardPowerBench } from './boardPower.ts';

const kind = 'Powered SPI identification';
const source = 'https://robu-prod-media.s3.ap-south-1.amazonaws.com/uploads/2025/02/C5441275-1.pdf';
const start = 2100;
const cases = ['供电联动 · 9Fh', '供电联动 · 非匹配指令', '供电联动 · 复位保持'] as const;
const pin = (p: GraphPart, n: string, name: string) =>
  p.endpoints.find((e) => e.number === n && e.name === name)?.node ?? '';
function path(g: UniversalGraph, board: GraphModule, flash: GraphPart) {
  if (
    !flash.fitted ||
    flash.issues.length ||
    flash.partNumber !== 'W25Q128JWSIM' ||
    !/^Winbond\b/i.test(flash.manufacturer ?? '') ||
    flash.footprint !== 'SOIC-8-208mil' ||
    flash.endpoints.length !== 8 ||
    !board.refs.includes(flash.id)
  )
    return;
  const [cs, so, wp, ground, si, clk, hold, vcc] = [
    '/CS',
    'DO(IO1)',
    '/WP(IO2)',
    'GND',
    'DI(IO0)',
    'CLK',
    '/HOLD/RESET/IO3',
    'VCC',
  ].map((name, i) => pin(flash, String(i + 1), name));
  const io = [cs, clk, si, so, wp, hold];
  if (
    ground !== board.ground ||
    !board.outputs.includes(vcc) ||
    !io.every((n) => n && !board.nets.includes(n)) ||
    new Set(io).size !== 6
  )
    return;
  const hosts = g.parts.filter(
    (p) =>
      p.fitted &&
      !p.issues.length &&
      p.partNumber === 'K230' &&
      /^Canaan\b/.test(p.manufacturer ?? '') &&
      p.footprint === 'BGA-390(13x13)' &&
      board.refs.includes(p.id) &&
      ['J5', 'K1', 'K2', 'K4', 'K5', 'L1'].every((ball, i) => pin(p, ball, 'GPIO' + (14 + i)) === io[i]),
  );
  if (hosts.length !== 1) return;
  const reset = pin(hosts[0], 'B9', 'RSTN');
  if (
    !reset ||
    !board.biasNodes?.includes(reset) ||
    !hosts[0].endpoints.some((e) => e.node === vcc && /^VDDIO/.test(e.name ?? ''))
  )
    return;
  const pulls = [cs, wp, hold].map((net) =>
    g.parts.filter(
      (p) =>
        p.fitted &&
        !p.issues.length &&
        p.kind === 'R' &&
        p.nodes.length === 2 &&
        p.nodes.includes(net) &&
        p.nodes.includes(vcc) &&
        Number.isFinite(p.si) &&
        p.si! > 0,
    ),
  );
  if (pulls.some((a) => a.length !== 1 || board.refs.includes(a[0].id))) return;
  return { cs, so, wp, ground, si, clk, hold, vcc, io, reset, pulls: pulls.flat(), host: hosts[0] };
}

export function augmentPoweredSPI(g: UniversalGraph) {
  for (const b of g.modules.filter((m) => m.type === 'Board power network')) {
    for (const f of g.parts.filter((p) => p.partNumber === 'W25Q128JWSIM')) {
      const t = path(g, b, f);
      if (!t) continue;
      const link = ddrPath(g, b, t.host);
      g.modules.push({
        id: 'spiPower' + g.modules.length,
        type: kind,
        refs: [...b.refs, ...t.pulls.map((r) => r.id)],
        nets: [...b.nets, ...t.io, ...(link?.io ?? [])],
        ground: b.ground,
        inputs: [t.vcc, t.reset, t.cs, t.clk, t.si, ...(link ? [link.vdd, link.ref] : [])],
        outputs: [t.so, ...(link?.io ?? [])],
        dependencies: [b.id],
        shared: b.refs,
        controls: [t.wp, t.hold],
        parameters: {},
        feedback: false,
        evidence: [source, 'https://www.kendryte.com/k230_canmv/en/v1.2/example/peripheral/spi.html'],
        missing: ['只含 9Fh 识别，未验证真实启动固件、读写存储及高速时序'],
        simulatable: false,
        confidence: 0.7,
      });
    }
  }
}
const bits = (v: number, n: number) => Array.from({ length: n }, (_, k) => (v >> (n - k - 1)) & 1);
function wave(b: number[]) {
  const points = ['0 0'];
  let prev = 0;
  for (const [k, x] of [...b, 0].entries()) {
    if (x === prev) continue;
    const us = start + 10 * k;
    points.push(us + 'u ' + prev, us + 0.1 + 'u ' + x);
    prev = x;
  }
  return 'PWL(' + points.join(' ') + ')';
}
export function poweredSPI(
  g: UniversalGraph,
  target: GraphModule,
  opts: Parameters<typeof boardPowerBench>[2] = {},
): SimulationJob[] {
  const bursts = target.type === 'DDR' ? burstBench(g, target, opts) : [];
  let m = target;
  if (target.type === 'DDR') {
    if (!bursts.length) return [];
    const sources = g.modules.filter(
      (q) =>
        q.type === kind &&
        q.outputs.length === 41 &&
        q.refs.includes(target.refs[0]) &&
        bursts[0].refs.every((id) => q.refs.includes(id)),
    );
    if (sources.length !== 1) return bursts;
    m = sources[0];
  }
  if (m.type !== kind) return [];
  const board = g.modules.find((b) => b.type === 'Board power network' && b.id === m.dependencies[0]);
  const f = g.parts.find((p) => m.refs.includes(p.id) && p.partNumber === 'W25Q128JWSIM');
  const t = board && f && path(g, board, f);
  if (!board || !f || !t) throw Error('缺少供电、复位、闪存或主机连线');
  const [, base] = boardPowerBench(g, board, opts);
  const rail = base.nodes[t.vcc],
    rst = base.nodes[t.reset];
  if (!rail || !rst || !base.netlist.includes('.tran 4u 2m') || !base.netlist.includes('.save i(vbus)'))
    throw Error('供电网表不适配');
  const nodes = {
    ...base.nodes,
    [t.cs]: 'cs',
    [t.si]: 'si',
    [t.so]: 'so',
    [t.clk]: 'clk',
    [t.hold]: 'hold',
    [t.wp]: 'wp',
  };
  const devices = { ...base.devices };
  const common = [
    '.model digital SW(Ron=30 Roff=1e12 Vt=0.5 Vh=0.01)',
    '.model ready SW(Ron=1 Roff=1e12 Vt=1.64 Vh=0.005)',
    '.model logic SW(Ron=1 Roff=1e12 Vt=0.9 Vh=0.02)',
    '.model release SW(Ron=1 Roff=1e12 Vt=1.26 Vh=0.01)',
    'Vone one 0 1',
    'Vframe frame 0 PULSE(0 1 2097u 100n 100n 326u 4m)',
    'Vclock edge 0 PULSE(0 1 2104u 100n 100n 4u 10u)',
    'Svoltage one good ' + rail + ' 0 ready',
    'Rgood good 0 100k',
    'Sreset good enabled ' + rst + ' 0 release',
    'Rreset enabled 0 100k',
    'Sframe enabled active frame 0 digital',
    'Ractive active 0 100k',
    'Scs cs 0 active 0 digital',
    'Sclock active sel edge 0 digital',
    'Rsel sel 0 100k',
    'Sckp ' + rail + ' clk sel 0 digital',
    'Sckn clk 0 one sel digital',
    'Sdip ' + rail + ' si mosi 0 digital',
    'Sdin si 0 one mosi digital',
    'Cclk clk 0 10p',
    'Csi si 0 10p',
    'Cso so 0 10p',
    'Ccs cs 0 10p',
    'Ridle so 0 100k',
    'Sbusy ' + rail + ' access ' + rail + ' cs logic',
    'Vmon access flashload 0',
    'Rread flashload 0 330',
    'Ssample si sample clk 0 logic',
    'Rsample sample 0 1e10',
    'Vread read 0 PULSE(0 1 2180.5u 50n 50n 239u 4m)',
    'Saccess read d0 ' + rail + ' cs logic',
    'R0decode d0 0 1meg',
  ];
  for (const [k, p] of t.pulls.entries()) {
    devices[p.id] = 'rspi' + k;
    common.push('Rspi' + k + ' ' + p.nodes.map((n) => nodes[n]).join(' ') + ' ' + p.si);
  }
  // Decode the physical MOSI voltage in the high phase of each command clock.
  bits(0x9f, 8).forEach((high, k) => {
    common.push(
      'Vwindow' + k + ' w' + k + ' 0 PULSE(0 1 ' + (start + k * 10 + 5) + 'u 20n 20n 1u 4m)',
      'Smem' + k + ' sample bit' + k + ' w' + k + ' 0 digital',
      'Cmem' + k + ' bit' + k + ' 0 1p',
      'Rmem' + k + ' bit' + k + ' 0 1e12',
      'Sdecode' +
        k +
        ' d' +
        k +
        ' d' +
        (k + 1) +
        ' ' +
        (high ? 'bit' + k + ' 0' : rail + ' bit' + k) +
        ' logic',
      'Rdecode' + k + ' d' + (k + 1) + ' 0 1meg',
    );
  });
  common.push(
    'Vrom rom 0 ' + wave([...Array(8).fill(0), ...bits(0xef8018, 24)]),
    'Shigh ' + rail + ' dout rom 0 digital',
    'Slow dout 0 one rom digital',
    'Sout dout so d8 0 digital',
  );
  const link = ddrPath(g, board, t.host);
  if (bursts.length) {
    if (!link || !link.io.every((n) => bursts[0].nodes[n])) return bursts;
    // Decode the actual SPI command while DDR draws from the same board.
    // Namespace the decoder latches and chip select separately from DDR.
    const flash = [
      ...common,
      'Vcommand requested 0 ' + wave(bits(0x9f, 8)),
      'Scommand requested mosi active 0 digital',
      'Rmosi mosi 0 100k',
    ]
      .join('\n')
      .replace(/\bbit(\d+)\b/g, 'latch$1')
      .replace(/\bcs\b/g, 'flashcs')
      .replace(/^Sreset /m, 'Sflashreset ')
      .replace(/^Scs /m, 'Sflashcs ');
    return bursts.map((b) => ({
      ...b,
      refs: m.refs,
      devices,
      nodes: { ...nodes, ...b.nodes, [t.cs]: 'flashcs' },
      netlist: b.netlist.replace('.save i(vbus)', flash + '\n.save i(vbus) i(vmon) v(flashcs) v(d8) v(so)'),
      assumption:
        b.assumption + ' · 同时解算 SPI 9Fh 译码、选通和读取负载，窗口内不作完整 ID 采样。' + source,
    }));
  }
  if (link) common.push(...ddrStimulus(link, nodes));
  const saveLanes = link ? link.io.map((n) => ' v(' + nodes[n] + ')').join('') : '';
  return cases.map((scenario, k) => {
    const lines = [
      ...common,
      'Vcommand requested 0 ' + wave(bits(k === 1 ? 0x9e : 0x9f, 8)),
      'Scommand requested mosi active 0 digital',
      'Rmosi mosi 0 100k',
    ];
    if (k === 2) lines.push('Rstuck ' + rst + ' 0 10');
    // The board-only pulse ends before the bus starts. Place the same fault across the data window.
    const netlist = base.netlist
      .replace('Vfault ctl 0 PULSE(0 1 1.3m 1u 1u 200u 3m)', 'Vfault ctl 0 PULSE(0 1 2.12m 1u 1u 300u 3m)')
      .replace(
        '.save i(vbus)',
        lines.join('\n') + '\n.save i(vbus) i(vmon) v(cs) v(clk) v(si) v(so) v(wp) v(hold) v(d8)' + saveLanes,
      )
      .replace('.tran 4u 2m', '.tran 0.5u 2.45m 2.05m 0.5u');
    return {
      ...base,
      moduleId: m.id,
      scenario,
      nodes,
      devices,
      refs: m.refs,
      probe: 'v(so)',
      netlist,
      assumption:
        base.assumption.replace('瞬态 1.3 ms 接入 200 µs', '瞬态 2.12 ms 接入 300 µs') +
        ' · 含从零启动，记录 2.05–2.45 ms 总线窗口' +
        (link
          ? ' · 同步32位交替电平及4对选通，5pF、100kΩ泄放，慢速激励。仅用同类器件0.49–0.51作参考，不验证DDR时序或训练 https://assets.ebee.com/datasheet/2108132230_Micron-Tech-MT52L256M32D1PF-107-WT-B_C2838450.pdf#page=111 '
          : '') +
        ' · ' +
        source +
        ' · ' +
        t.host.id +
        ' 与 ' +
        f.id +
        ' 共享供电与复位，100 kHz 模式 0 固定采样窗，IM 后缀预置 EF 80 18。仅解码 9Fh，9Eh 为模型负例。假设主机复位释放 1.26 V、访问支路 330 Ω、信号端 10 pF、输出阻抗 30 Ω、SO 下拉 100 kΩ。' +
        (k === 2 ? '复位持续对地 10 Ω。' : '') +
        '不含固件或实际芯片电流。',
    };
  });
}
export function verifyPoweredSPI(m: GraphModule, j: SimulationJob, p: Plot) {
  if (m.type !== kind || m.id !== j.moduleId) return;
  const k = cases.findIndex((c) => c === j.scenario);
  const at = (us: number) => p.x.findIndex((t) => t >= us * 1e-6 && t <= (us + 0.85) * 1e-6);
  const y = (n: string) => p.traces.find((t) => t.name === n)?.y;
  const supply = y('v(' + j.nodes[m.inputs[0]] + ')'),
    reset = y('v(' + j.nodes[m.inputs[1]] + ')'),
    access = y('i(vmon)'),
    bus = y('i(vbus)');
  const [cs, clk, si, so, enable, wp, hold] = ['cs', 'clk', 'si', 'so', 'd8', 'wp', 'hold'].map((n) =>
    y('v(' + n + ')'),
  );
  if (
    k < 0 ||
    p.warnings.length ||
    !supply ||
    !reset ||
    !access ||
    !bus ||
    !cs ||
    !clk ||
    !si ||
    !so ||
    !enable ||
    !wp ||
    !hold ||
    !p.x.every((x, i) => Number.isFinite(x) && (!i || x > p.x[i - 1])) ||
    ![supply, reset, access, bus, cs, clk, si, so, enable, wp, hold].every(
      (v) => v.length === p.x.length && v.every(Number.isFinite),
    )
  )
    return { status: 'UNKNOWN' };
  let command = 0,
    id = 0,
    clocks = 0;
  const pos = at(start - 5),
    before = at(start - 26);
  if (pos < 0 || before < 0) return { status: 'UNKNOWN' };
  const selected = reset[pos] > 1.26 && supply[pos] >= 1.65;
  let ok = selected === (k !== 2) && supply.slice(before, pos + 1).every((v) => v >= 1.65 && v <= 1.95);
  let minV = Infinity,
    maxA = 0;
  for (let i = 0; i < 32; i++) {
    const idx = at(start + 10 * i + 6),
      low = at(start + 10 * i + 2);
    if (idx < 0 || low < 0) return { status: 'UNKNOWN' };
    const v = supply[idx];
    minV = Math.min(minV, v);
    maxA = Math.max(maxA, access[idx]);
    if (clk[idx] > 0.7 * v) clocks++;
    if (i < 8) command = command * 2 + Number(si[idx] > 0.7 * v);
    else id = id * 2 + Number(so[idx] > 0.7 * v);
    ok =
      ok &&
      v >= 1.65 &&
      v <= 1.95 &&
      wp[idx] > 0.7 * v &&
      hold[idx] > 0.7 * v &&
      (selected ? reset[idx] > 1.26 : reset[idx] < 0.3 * v) &&
      [si[idx], so[idx]].every((x) => x < 0.3 * v || x > 0.7 * v) &&
      (selected ? access[idx] > 0.003 : Math.abs(access[idx]) < 1e-6) &&
      clk[low] < 0.3 * v &&
      (selected ? cs[idx] < 0.3 * v && clk[idx] > 0.7 * v : cs[idx] > 0.7 * v && clk[idx] < 0.3 * v);
    if (i >= 8) ok = ok && (k === 0 ? enable[idx] > 0.7 : enable[idx] < 0.3);
  }
  ok =
    ok &&
    (!selected || bus[before] > bus[at(start + 156)]) &&
    command === [0x9f, 0x9e, 0][k] &&
    id === (k === 0 ? 0xef8018 : 0) &&
    (selected ? maxA > 0.003 : maxA < 1e-6);
  return {
    status: ok ? 'PASS' : 'FAIL',
    clocks,
    command: command.toString(16),
    id: id.toString(16),
    minV,
    maxA,
    deltaA: bus[before] - bus[at(start + 156)],
  };
}
