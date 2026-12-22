// SPDX-License-Identifier: AGPL-3.0-only
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import type { TrainingResult } from './ddrTraining.ts';
import { vector } from './proofWave.ts';

export type ReadResult = {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  detail: string;
  words: number[];
  centersPs: number[];
  bad?: number;
  eyes: { taps: number[]; firstPs: number; lastPs: number }[];
  minV?: number;
};
// Complement pairs force every lane to toggle. Rotating masks distinguish
// wires within a byte, and the last two beats distinguish byte positions.
const pattern = [
  0x55555555, 0xaaaaaaaa, 0x33333333, 0xcccccccc, 0x0f0f0f0f, 0xf0f0f0f0, 0x5555aaaa, 0x00ffff00,
];
const ps0 = 2410000000;
export function makeBurst(base: SimulationJob, data: number[], direction: 'write' | 'read' | 'load', phase: number) {
  const read = direction !== 'write';
  const delay = read ? 0 : phase;
  const extra: string[] = [];
  const supply = base.netlist.match(/^Vio (\S+) driver 0$/m)?.[1];
  if (!supply || !base.netlist.includes('v(flashcs)') || !base.netlist.includes('2410000312p'))
    throw Error('缺少共用供电与 SPI 台架');
  let deck = base.netlist.replace(
    /^Vstrobe .*$/m,
    'Vstrobe strobe 0 PULSE(0 1 ' + (ps0 + (read ? 0 : 312) + delay) + 'p 40p 40p 585p 1250p)',
  );
  for (let i = 0; i < (read ? 40 : 32); i++) {
    const pin = 'bit' + i,
      tx = read ? 'dram' + i : pin,
      ctl = i < 32 ? 'dql' + i : 's';
    if (i < 32) {
      const points = ['0 0'];
      let prev = 0;
      data.forEach((word, k) => {
        const value = (word >>> i) & 1;
        if (value !== prev) {
          const start = ps0 + 625 * k;
          points.push(start + 'p ' + prev, start + 40 + 'p ' + value);
          prev = value;
        }
      });
      extra.push(
        'Vtx' + i + ' src' + i + ' 0 PWL(' + points.join(' ') + ')',
        'Stx' + i + ' src' + i + ' ' + ctl + ' run 0 ddrv',
        'Rtx' + i + ' ' + ctl + ' 0 100k',
      );
    }
    if (read) extra.push('Rline' + i + ' ' + tx + ' ' + pin + ' 5', 'Cdram' + i + ' ' + tx + ' 0 1p');
    const reverse = i >= 32 && i % 2 === 1,
      hi = ctl + ' 0',
      lo = 'run ' + ctl;
    const up = 'Sup' + i + ' driver ' + tx + ' ' + (reverse ? lo : hi) + ' ddrv';
    const down = 'Sdown' + i + ' ' + tx + ' 0 ' + (reverse ? hi : lo) + ' ddrv';
    const re = new RegExp('^Sup' + i + ' driver ' + pin + ' .*\\r?\\nSdown' + i + ' ' + pin + ' .*$', 'm');
    if (!re.test(deck)) throw Error('驱动拓扑不符');
    deck = deck.replace(re, up + '\n' + down);
  }
  if (direction === 'load')
    extra.push('Vreadload ' + supply + ' loadrx 0', 'Ireadload loadrx 0 PULSE(0 0.3 2405u 50n 50n 10u 1m)');
  deck = deck.replace(
    '.save i(vbus)',
    extra.join('\n') + '\n.save i(vbus)' + (direction === 'load' ? ' i(vreadload)' : ''),
  );
  const scenario =
    direction === 'write' ? 'DDR 数据写采样' : direction === 'read' ? 'DDR 反向读取' : 'DDR 读中心带载回放';
  return {
    ...base,
    scenario,
    netlist: deck,
    assumption:
      scenario +
      ' · 8拍行为存储。写端按实测DQS锁存，读端由存储器侧驱动，单线假设串联5Ω、额外1pF，DQS边沿对齐，主机取样±80ps、±150mV。各次独立积分，无命令译码、阵列、物理PHY。',
  };
}
function measure(p: Plot, load = false) {
  const t = p.x.map((x) => (x - 0.00241) * 1e12);
  if (!t.length || !t.every((x, k) => !k || x > t[k - 1])) throw Error('时间轴异常');
  const y = (n: string) => vector(p, 'v(' + n + ')');
  const dq = Array.from({ length: 40 }, (_, i) => y('bit' + i)),
    v = y('vv'),
    ref = y('vr'),
    cke = y('cke'),
    cs = y('cs'),
    ca = y('ca'),
    ck = y('ck');
  if (v.some((x, k) => x < 1.14 || x > 1.3 || cke[k] < ca[k] + 0.15 || cs[k] > ca[k] - 0.15))
    throw Error('电源或控制异常');
  if (
    vector(p, 'i(vmon)').some((x) => x < 0.004 || x > 0.006) ||
    y('flashcs').some((x) => x > 0.4) ||
    y('d8').some((x) => x < 0.8)
  )
    throw Error('SPI未同步工作');
  if (load && vector(p, 'i(vreadload)').some((x) => Math.abs(x - 0.3) > 1e-5)) throw Error('负载不符');
  function crossings(a: number[], b?: number[]) {
    const times: number[] = [];
    for (let k = 1; k < t.length; k++) {
      const u = a[k - 1] - (b?.[k - 1] ?? 0),
        w = a[k] - (b?.[k] ?? 0);
      if (u < 0 !== w < 0 && t[k] > -200 && times.length < 8) {
        const edge = t[k - 1] - (u * (t[k] - t[k - 1])) / (w - u),
          sign = times.length % 2 ? -1 : 1;
        const x = t.findIndex((v) => v >= edge - 120),
          z = t.findIndex((v) => v >= edge + 120);
        if (
          x < 0 ||
          z < 0 ||
          sign * (a[x] - (b?.[x] ?? 0)) > -0.25 ||
          sign * (a[z] - (b?.[z] ?? 0)) < 0.25 ||
          (times.length && Math.abs(edge - times.at(-1)! - 625) > 35)
        )
          throw Error('时钟或选通异常');
        times.push(edge);
      }
    }
    if (times.length !== 8) throw Error('缺选通');
    return times;
  }
  const clocks = crossings(ck);
  if (Math.abs(clocks[0] - 312) > 130) throw Error('参考时钟偏移');
  const strobes = Array.from({ length: 4 }, (_, lane) => crossings(dq[32 + 2 * lane], dq[33 + 2 * lane]));
  function capture(lane: number, offset: number) {
    let bad = 0;
    const bytes = strobes[lane].map((edge, beat) => {
      const start = t.findIndex((x) => x >= edge + offset - 80),
        end = t.findIndex((x) => x >= edge + offset + 80);
      if (start < 1 || end <= start) throw Error('采样窗缺失');
      let byte = 0;
      for (let i = 0; i < 8; i++) {
        const y = dq[lane * 8 + i],
          high = y[start] > ref[start];
        let valid = true;
        for (let k = start; k <= end; k++) {
          if (t[k] - t[k - 1] > 25) throw Error('采样过疏');
          if ((high ? 1 : -1) * (y[k] - ref[k]) < 0.15) valid = false;
        }
        if (high) byte |= 1 << i;
        if (!valid || Number(high) !== ((pattern[beat] >>> (lane * 8 + i)) & 1)) bad++;
      }
      return byte;
    });
    return { bad, bytes };
  }
  return { capture, strobes, clocks, minV: Math.min(...v) };
}
export async function trainRead(
  job: SimulationJob,
  write: TrainingResult,
  solve: (j: SimulationJob) => Promise<Plot>,
  signal?: AbortSignal,
): Promise<ReadResult> {
  const out: ReadResult = { status: 'UNKNOWN', detail: '写训练未通过', words: [], centersPs: [], eyes: [] };
  if (
    write.status !== 'PASS' ||
    write.selectedPs === undefined ||
    !Number.isFinite(write.selectedPs) ||
    Math.abs(write.selectedPs) > 300 ||
    job.scenario !== 'DDR 写入窗口 · 标称'
  )
    return out;
  const run = async (j: SimulationJob, load = false) => {
    signal?.throwIfAborted();
    const p = await solve(j);
    signal?.throwIfAborted();
    return measure(p, load);
  };
  try {
    const tx = await run(makeBurst(job, pattern, 'write', write.selectedPs));
    if (tx.strobes.some((strobe) => Math.abs(strobe[0] - 312 - write.selectedPs!) > 130))
      throw Error('写入选通不符合选窗');
    const stored = Array.from({ length: 4 }, (_, lane) => tx.capture(lane, 0));
    out.words = pattern.map((_, beat) =>
      stored.reduce((word, lane, i) => word + lane.bytes[beat] * 2 ** (i * 8), 0),
    );
    if (stored.some((x) => x.bad)) return { ...out, status: 'FAIL', detail: '写锁存违例' };
    const rx = await run(makeBurst(job, out.words, 'read', 0));
    for (let l = 0; l < 4; l++) {
      if (Math.abs(rx.strobes[l][0] - rx.clocks[0] + 312) > 120) throw Error('读选通相位异常');
      const taps = Array.from({ length: 16 }, (_, i) => rx.capture(l, (i - 1) * 50).bad);
      const first = taps.indexOf(0),
        last = taps.lastIndexOf(0);
      if (first <= 0 || last === 15 || last - first < 2 || taps.slice(first, last + 1).some(Boolean))
        return { ...out, status: 'FAIL', detail: '字节' + l + '无连续有界读窗口' };
      out.eyes.push({ taps, firstPs: (first - 1) * 50, lastPs: (last - 1) * 50 });
      out.centersPs.push((first + last - 2) * 25);
    }
    const replay = await run(makeBurst(job, out.words, 'load', 0), true);
    if (replay.strobes.some((strobe) => Math.abs(strobe[0] - replay.clocks[0] + 312) > 120))
      throw Error('读复测选通相位异常');
    out.minV = replay.minV;
    out.bad = out.centersPs.reduce((a, v, l) => a + replay.capture(l, v).bad, 0);
    return {
      ...out,
      status: out.bad ? 'FAIL' : 'PASS',
      detail:
        '行为存储读回 · 四字节中心 ' +
        out.centersPs.join('/') +
        ' ps · +300mA 复测 ' +
        out.bad +
        '/256 位违例',
    };
  } catch (e) {
    return { ...out, detail: String(e) };
  }
}
