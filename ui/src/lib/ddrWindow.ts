// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import { boardPowerBench } from './boardPower.ts';
import type { Plot } from './spice.ts';
import type { SimulationJob } from './universalSimulation.ts';
const names = Array.from({ length: 40 }, (_, i) =>
  i < 32 ? 'DQ' + i : 'DQS' + Math.floor((i - 32) / 2) + (i % 2 ? '_c' : '_t'),
);
export function ddrPath(g: UniversalGraph, board: GraphModule, host: GraphPart) {
  const ram = g.parts.filter(
    (p) =>
      p.fitted &&
      !p.issues.length &&
      p.footprint === 'FBGA-178' &&
      board.refs.includes(p.id) &&
      g.modules.some((m) => m.type === 'DDR' && m.refs[0] === p.id),
  );
  if (ram.length !== 1) return;
  const part = ram[0];
  const net = (name: string) => {
    const pins = part.endpoints.filter((e) => e.name === name);
    return pins.length === 1 ? pins[0].node : '';
  };
  const supply = part.endpoints.filter((e) => e.name === 'VDDQ').map((e) => e.node);
  const vdd = supply[0],
    ref = net('VREFDQ');
  if (
    !vdd ||
    !ref ||
    new Set(supply).size !== 1 ||
    !board.outputs.includes(vdd) ||
    !board.biasNodes?.includes(ref) ||
    !host.endpoints.some((e) => e.name === 'VDD1P1_DDR_IO' && e.node === vdd)
  )
    return;
  const io = names.map(net);
  if (
    new Set(io).size !== 40 ||
    io.some((n, i) => {
      const label = 'DDR_' + names[i].replace('_t', 'P').replace('_c', 'N') + '_';
      return (
        !n ||
        board.nets.includes(n) ||
        host.endpoints.filter((e) => e.node === n && e.name?.startsWith(label)).length !== 1 ||
        g.parts.some((p) => p.fitted && p !== host && p !== part && p.nodes.includes(n))
      );
    })
  )
    return;
  return { vdd, ref, io };
}
type Link = NonNullable<ReturnType<typeof ddrPath>>;
export function ddrStimulus(link: Link, nodes: Record<string, string>) {
  const v = nodes[link.vdd];
  const lines = [
    'Vpattern pattern 0 PULSE(0 1 2180u 100n 100n 9.9u 20u)',
    'Vstrobe strobe 0 PULSE(0 1 2185u 100n 100n 9.9u 20u)',
    'Sdrive pattern drive active 0 digital',
    'Rdrive drive 0 100k',
    'Sstrobe strobe st active 0 digital',
    'Rst st 0 100k',
  ];
  link.io.forEach((n, i) => {
    const alias = 'lane' + i;
    nodes[n] = alias;
    const signal = i < 32 ? 'drive' : 'st';
    const up = i % 2 ? 'active ' + signal : signal + ' 0';
    lines.push(
      'Sdd' + i + ' ' + v + ' ' + alias + ' ' + up + ' digital',
      'Rdd' + i + ' ' + alias + ' 0 100k',
      'Cdd' + i + ' ' + alias + ' 0 5p',
    );
  });
  return lines;
}
export function checkDdr(m: GraphModule, j: SimulationJob, p: Plot) {
  if (m.type !== 'Powered SPI identification' || m.outputs.length !== 41 || m.id !== j.moduleId) return;
  const read = (n: string) => p.traces.find((t) => t.name === 'v(' + j.nodes[n] + ')')?.y;
  const [vdd, ref, ...bits] = [...m.inputs.slice(5), ...m.outputs.slice(1)].map(read);
  if (!vdd || !ref || bits.length !== 40 || p.warnings.length || bits.some((b) => !b))
    return { state: 'UNKNOWN' };
  let low = Infinity,
    high = Infinity,
    ratio = 0,
    count = 0;
  const held = j.scenario === '供电联动 · 复位保持';
  for (let k = 0; k < 22; k++) {
    const t = 2185 + k * 10;
    const pick = (us: number) => p.x.findIndex((x) => x >= us * 1e-6 && x < (us + 0.85) * 1e-6);
    const i = pick(t + 1),
      prev = pick(t - 1);
    if (
      i < 0 ||
      prev < 0 ||
      !(vdd[i] > 0) ||
      !Number.isFinite(ref[i]) ||
      bits.some((b) => !Number.isFinite(b![i]) || !Number.isFinite(b![prev]))
    )
      return { state: 'UNKNOWN' };
    ratio += ref[i] / vdd[i];
    if (held) {
      if (bits.some((b) => b![i] > 0.3 * vdd[i])) return { state: 'FAIL' };
      continue;
    }
    for (let lane = 32; lane < 40; lane += 2) {
      const swing = (x: number) => (bits[lane]![x] - bits[lane + 1]![x]) * (k % 2 ? -1 : 1);
      if (swing(i) < 0.5 * vdd[i] || swing(prev) > -0.5 * vdd[i]) return { state: 'FAIL' };
    }
    for (let n = 0; n < 32; n++) {
      if (n % 2 === k % 2) high = Math.min(high, bits[n]![i] - ref[i]);
      else low = Math.min(low, ref[i] - bits[n]![i]);
      count++;
    }
  }
  const fraction = ratio / 22;
  return {
    state: held
      ? '静默'
      : Math.min(high, low) <= 0
        ? 'FAIL'
        : Math.abs(fraction - 0.5) > 0.01
          ? '复核偏置'
          : '电平一致',
    count,
    fraction,
    low: held ? undefined : low,
    high: held ? undefined : high,
  };
}

const bursts = [
  'DDR 写入窗口 · 标称',
  'DDR 写入窗口 · 选通提前',
  'DDR 写入窗口 · 参考下拉',
  'DDR 写入窗口 · 电源负载',
];

// Replay one eight-beat electrical write window. The transaction starts after
// the common 1 ms rail ramp; no DRAM commands or training are synthesized.
export function burstBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: Parameters<typeof boardPowerBench>[2] = {},
): SimulationJob[] {
  if (m.type !== 'DDR' || m.refs.length !== 1) return [];
  const part = g.parts.find((p) => p.id === m.refs[0]);
  if (!part || !part.description?.includes('LPDDR3') || !/:800MHz;/.test(part.description)) return [];
  const boards = g.modules.filter((b) => b.type === 'Board power network' && b.refs.includes(part.id));
  if (boards.length !== 1) return [];
  const board = boards[0];
  const hosts = g.parts.filter(
    (p) =>
      p !== part &&
      p.fitted &&
      !p.issues.length &&
      board.refs.includes(p.id) &&
      p.endpoints.some((e) => e.name === 'VDD1P1_DDR_IO'),
  );
  if (hosts.length !== 1) return [];
  const host = hosts[0],
    link = ddrPath(g, board, host);
  if (!link) return [];
  const { vdd, ref, io } = link;
  const lines = ['CK_t', 'CK_c', 'CKE', 'CS_n', 'VREFCA'].map(
    (name) => part.endpoints.find((e) => e.name === name)?.node ?? '',
  );
  const reset = host.endpoints.find((e) => e.name === 'RSTN')?.node;
  if (
    !reset ||
    new Set([...lines, reset, vdd, ref, ...io]).size !== 48 ||
    [...lines, reset].some((n) => !n || !board.biasNodes?.includes(n)) ||
    ['DDR_CKP_', 'DDR_CKN_', 'DDR_CKE0_', 'DDR_CS0_'].some(
      (label, i) => !host.endpoints.some((e) => e.name?.startsWith(label) && e.node === lines[i]),
    )
  )
    return [];
  const [, base] = boardPowerBench(g, board, opts);
  const nodes = { ...base.nodes };
  const [cp, cn, cke, cs, ca] = lines.map((n) => nodes[n]),
    rail = nodes[vdd],
    vr = nodes[ref];
  if (![cp, cn, cke, cs, ca, rail, vr, nodes[reset]].every(Boolean)) return [];
  return bursts.map((scenario, k) => {
    const extra = [
      '.model ddrv SW(Ron=30 Roff=1e12 Vt=0.5 Vh=0.01)',
      '.model drelease SW(Ron=1 Roff=1e12 Vt=1.26 Vh=0.01)',
      'Varmed armed 0 PULSE(0 1 2400u 1n 1n 100u 1m)',
      'Sreset armed run ' + nodes[reset] + ' 0 drelease',
      'Roff run 0 100k',
      'Vio ' + rail + ' driver 0',
      'Evdd vv 0 ' + rail + ' 0 1',
      'Eref vr 0 ' + vr + ' 0 1',
      'Eca ca 0 ' + ca + ' 0 1',
      'Ecke cke 0 ' + cke + ' 0 1',
      'Ecs cs 0 ' + cs + ' 0 1',
      'Eck ck 0 ' + cp + ' ' + cn + ' 1',
      'Vdata data 0 PULSE(0 1 2410u 40p 40p 585p 1250p)',
      'Vcksrc cksrc 0 PULSE(0 1 2410000312p 40p 40p 585p 1250p)',
      'Scks cksrc cks run 0 ddrv',
      'Rcks cks 0 100k',
      'Vstrobe strobe 0 PULSE(0 1 ' + (k === 1 ? '2409999900' : '2410000312') + 'p 40p 40p 585p 1250p)',
      'Vgrid grid 0 PULSE(0 1 2409999000p 5p 5p 5p 20p)',
      'Rgrid grid 0 1meg',
      'Scke driver ' + cke + ' run 0 ddrv',
      'Scs ' + cs + ' 0 run 0 ddrv',
      'Sdata data d run 0 ddrv',
      'Rd d 0 100k',
      'Sst strobe s run 0 ddrv',
      'Rs s 0 100k',
    ];
    if (k === 2) extra.push('Rshort ' + vr + ' 0 10');
    if (k === 3)
      extra.push('Vextra ' + rail + ' burstload 0', 'Iextra burstload 0 PULSE(0 0.3 2405u 50n 50n 10u 1m)');
    [...io, ...lines.slice(0, 2)].forEach((n, i) => {
      const wire = i < 40 ? 'bit' + i : nodes[n];
      nodes[n] = wire;
      const signal = i < 32 ? 'd' : i < 40 ? 's' : 'cks',
        high = signal + ' 0',
        low = 'run ' + signal;
      extra.push(
        'Sup' + i + ' driver ' + wire + ' ' + (i % 2 ? low : high) + ' ddrv',
        'Sdown' + i + ' ' + wire + ' 0 ' + (i % 2 ? high : low) + ' ddrv',
        'Cpin' + i + ' ' + wire + ' 0 2p',
        'Rpin' + i + ' ' + wire + ' 0 1meg',
      );
    });
    const save = ['vv', 'vr', 'ca', 'cke', 'cs', 'ck', ...io.map((n) => nodes[n])]
      .map((n) => 'v(' + n + ')')
      .join(' ');
    const netlist = base.netlist
      .replace('Vfault ctl 0 PULSE(0 1 1.3m 1u 1u 200u 3m)', 'Vfault ctl 0 PULSE(0 1 2.3m 1u 1u 200u 3m)')
      .replace(
        /^\.save .*$/m,
        extra.join('\n') + '\n.save i(vbus) i(vio) ' + save + (k === 3 ? ' i(vextra)' : ''),
      )
      .replace('.tran 4u 2m', '.tran 10p 2410006000p 2409999100p 1u');
    return {
      ...base,
      moduleId: m.id,
      scenario,
      netlist,
      nodes,
      probe: 'v(bit0)',
      assumption:
        base.assumption.replace('瞬态 1.3 ms', '瞬态 2.3 ms') +
        ' · 800MHz取原理图，32位8拍交替写入电平；CK、CKE、CS、DQS、DQ实接，假设每线30Ω、2pF，±100ps采样窗及±150mV同类器件参考 https://assets.ebee.com/datasheet/2108132230_Micron-Tech-MT52L256M32D1PF-107-WT-B_C2838450.pdf#page=111 · 不含命令、训练、存储及布线寄生。' +
        ['', '选通提前412ps', 'VREFDQ对地10Ω', 'VDDQ在2.405ms增加0.3A'][k],
    };
  });
}

export function verifyBurst(j: SimulationJob, p: Plot) {
  const k = bursts.indexOf(j.scenario ?? '');
  if (k < 0) return;
  const unknown = { status: 'UNKNOWN' as const };
  if (
    p.warnings.length ||
    !p.x.length ||
    p.x.some((x, i) => !Number.isFinite(x) || (i > 0 && p.x[i - 1] >= x))
  )
    return unknown;
  const ids = [
    'v(vv)',
    'v(vr)',
    'v(ca)',
    'v(cke)',
    'v(cs)',
    'v(ck)',
    'i(vio)',
    'i(vbus)',
    ...names.map((_, i) => 'v(bit' + i + ')'),
  ];
  const traces = ids.map((name) => p.traces.find((t) => t.name === name)?.y ?? []);
  if (traces.some((a) => a.length !== p.x.length || !a.every(Number.isFinite))) return unknown;
  const [v, r, ca, cke, cs, ck, driver, bus, ...io] = traces;
  let flashA: number | undefined;
  if (j.netlist?.includes('v(flashcs)')) {
    const [selected, decoded, current] = ['v(flashcs)', 'v(d8)', 'i(vmon)'].map(
      (n) => p.traces.find((t) => t.name === n)?.y ?? [],
    );
    if ([selected, decoded, current].some((y) => y.length !== v.length || !y.every(Number.isFinite)))
      return unknown;
    if (
      selected.some((y) => y > 0.4) ||
      decoded.some((y) => y < 0.8) ||
      current.some((y) => y < 0.004 || y > 0.006)
    )
      return { status: 'FAIL', reason: '并行读取无效' };
    flashA = Math.min(...current);
  }
  const time = p.x.map((x) => (x - 0.00241) * 1e12);
  if (time[0] > -400 || time.at(-1)! < 4900) return unknown;
  const cross = (y: number[], z?: number[]) => {
    const result: number[] = [];
    for (let i = 1; i < time.length; i++) {
      const a = y[i - 1] - (z?.[i - 1] ?? 0),
        b = y[i] - (z?.[i] ?? 0);
      if (a < 0 !== b < 0) result.push(time[i - 1] + ((time[i] - time[i - 1]) * a) / (a - b));
    }
    return result;
  };
  if (k === 3) {
    const load = p.traces.find((t) => t.name === 'i(vextra)')?.y;
    if (!load || load.length !== time.length) return unknown;
    if (!load.every((v) => Math.abs(v - 0.3) < 1e-5)) return { status: 'FAIL', reason: '负载异常' };
  }
  const clocks = cross(ck);
  if (clocks.length >= 8 && (clocks[0] < time[0] + 100 || clocks[7] > time.at(-1)! - 100)) return unknown;
  let worst = Infinity,
    count = 0,
    bad = 0,
    skew = 0;
  for (let lane = 0; lane < 4; lane++) {
    const a = io[32 + 2 * lane],
      b = io[33 + 2 * lane],
      edges = cross(a, b);
    if (clocks.length < 8 || edges.length < 8) return { status: 'FAIL', reason: '选通或时钟缺失' };
    for (let beat = 0; beat < 8; beat++) {
      const edge = edges[beat],
        sign = beat % 2 ? -1 : 1;
      if (
        Math.abs(edge - 312 - beat * 625) > 500 ||
        Math.abs(clocks[beat] - 312 - beat * 625) > 150 ||
        (beat > 0 &&
          (Math.abs(edge - edges[beat - 1] - 625) > 30 ||
            Math.abs(clocks[beat] - clocks[beat - 1] - 625) > 30))
      )
        return { status: 'FAIL', reason: '选通或时钟偏移' };
      skew = Math.max(skew, Math.abs(clocks[beat] - edge));
      const first = time.findIndex((t) => t >= edge - 100),
        last = time.findIndex((t) => t >= edge + 100);
      if (first < 1 || last <= first) return unknown;
      for (let i = first; i <= last; i++) {
        if (time[i] - time[i - 1] > 25) return unknown;
        if (cke[i] < ca[i] + 0.15 || cs[i] > ca[i] - 0.15 || v[i] < 1.14 || v[i] > 1.3)
          return { status: 'FAIL', reason: '供电或命令控制无效' };
      }
      if (
        sign * (a[first] - b[first]) > -0.3 ||
        sign * (a[last] - b[last]) < 0.3 ||
        sign * ck[time.findIndex((t) => t >= clocks[beat] + 100)] < 0.3 ||
        sign * ck[time.findIndex((t) => t >= clocks[beat] - 100)] > -0.3
      )
        return { status: 'FAIL', reason: '选通或时钟摆幅不足' };
      for (let n = 8 * lane; n < 8 * lane + 8; n++) {
        let margin = Infinity;
        for (let i = first; i <= last; i++)
          margin = Math.min(margin, sign * (n % 2 ? -1 : 1) * (io[n][i] - r[i]));
        if (margin < 0.15) bad++;
        worst = Math.min(worst, margin);
        count++;
      }
    }
  }
  const fraction = r[0] / v[0],
    minV = Math.min(...v),
    peak = Math.max(...driver),
    inputA = -bus[0];
  const expected =
    k === 1 ? bad === 256 && skew > 350 : k === 2 ? bad === 128 && fraction < 0.1 : !bad && skew < 60;
  return {
    status: expected && peak > 0.1 ? 'PASS' : 'FAIL',
    count,
    bad,
    margin: worst,
    skewPs: skew,
    fraction,
    minV,
    peak,
    inputA,
    flashA,
    biasReview: Math.abs(fraction - 0.5) > 0.01,
  };
}
