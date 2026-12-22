// SPDX-License-Identifier: AGPL-3.0-only
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { verifyBurst } from './ddrWindow.ts';

type Tap = { ps: number; bad: number; margin: number; minV: number; flashA?: number };
export type TrainingResult = {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  detail: string;
  taps: Tap[];
  selectedPs?: number;
  windowPs?: number;
  biasReview?: boolean;
  replay?: Tap;
};
const pulse = 'Vstrobe strobe 0 PULSE(0 1 2410000312p 40p 40p 585p 1250p)';
const supply = /^Vio (\S+) driver 0$/m;
// Measure actual crossing displacement, independent of the requested delay.
function edges(plot: Plot) {
  const trace = (i: number) => plot.traces.find((t) => t.name === 'v(bit' + i + ')')!.y;
  return Array.from({ length: 4 }, (_, lane) => {
    const a = trace(32 + 2 * lane),
      b = trace(33 + 2 * lane);
    const i = a.findIndex((v, k) => k > 0 && v > b[k] && a[k - 1] <= b[k - 1]);
    if (i < 1) return NaN;
    const lo = b[i - 1] - a[i - 1],
      hi = a[i] - b[i];
    return 1e12 * (plot.x[i - 1] + ((plot.x[i] - plot.x[i - 1]) * lo) / (lo + hi) - 0.00241);
  });
}

// One common strobe delay, constrained by the worst bit across all four lanes.
// This is an electrical write eye, not PHY register programming or DRAM readback.
export async function trainDDR(
  job: SimulationJob,
  solve: (j: SimulationJob) => Promise<Plot>,
  signal?: AbortSignal,
): Promise<TrainingResult> {
  const taps: Tap[] = [];
  const rail = job.netlist.match(supply)?.[1];
  const result: TrainingResult = { status: 'UNKNOWN', detail: '缺少标称 DDR 写入台架', taps };
  if (
    !rail ||
    job.mode !== 'tran' ||
    job.scenario !== 'DDR 写入窗口 · 标称' ||
    job.netlist.split(pulse).length !== 2
  )
    return result;
  let origin: number[] | undefined;
  async function run(ps: number, replay = false): Promise<Tap> {
    if (signal?.aborted) throw Error('训练取消');
    let netlist = job.netlist.replace(pulse, pulse.replace('2410000312', String(2410000312 + ps)));
    if (replay)
      netlist = netlist.replace(
        '.save i(vbus)',
        'Vextra ' +
          rail +
          ' burstload 0\nIextra burstload 0 PULSE(0 0.3 2405u 50n 50n 10u 1m)\n.save i(vbus) i(vextra)',
      );
    const scenario = 'DQS ' + (replay ? '负载复测' : '扫描') + ' ' + ps + ' ps';
    const p = await solve({
      ...job,
      scenario,
      netlist,
      assumption: job.assumption + ' · ' + scenario + (replay ? '，增加300mA' : ''),
    });
    if (signal?.aborted) throw Error('训练取消');
    // Off-center taps intentionally violate the nominal skew criterion.
    // Reuse raw burst measurements, not the nominal case's pass flag.
    const r = verifyBurst(
      { ...job, netlist, scenario: replay ? 'DDR 写入窗口 · 电源负载' : job.scenario },
      p,
    );
    if (!r || !('count' in r) || r.count !== 256 || !(r.peak! > 0.1) || !Number.isFinite(r.margin))
      throw Error(r && 'reason' in r ? r.reason : '无有效写窗口');
    const cross = edges(p);
    if (!origin) origin = cross.map((t) => t - ps);
    if (cross.some((t, i) => !Number.isFinite(t) || Math.abs(t - origin![i] - ps) > 15))
      throw Error('DQS 实测移相不符');
    result.biasReview = !!(result.biasReview || r.biasReview);
    return { ps, bad: r.bad!, margin: r.margin!, minV: r.minV!, flashA: r.flashA };
  }
  try {
    for (let ps = -300; ps <= 300; ps += 50) taps.push(await run(ps));
    const groups: Tap[][] = [];
    for (const tap of taps) {
      if (tap.bad) continue;
      if (groups.at(-1)?.at(-1)?.ps !== tap.ps - 50) groups.push([]);
      groups.at(-1)!.push(tap);
    }
    const window = groups.sort((a, b) => b.length - a.length)[0];
    if (!window || window.length < 3) return { ...result, status: 'FAIL', detail: '无连续三个有效相位' };
    const first = window[0].ps,
      last = window.at(-1)!.ps;
    if (first === -300 || last === 300) return { ...result, detail: '扫描未包围窗口两侧' };
    result.windowPs = last - first;
    result.selectedPs = (first + last) / 2;
    const replay = await run(result.selectedPs, true);
    result.replay = replay;
    if (replay.bad)
      return { ...result, status: 'FAIL', detail: '选定中心增加300mA后违例 ' + replay.bad + '/256' };
    return {
      ...result,
      status: 'PASS',
      detail:
        'DQS ' +
        first +
        ' … ' +
        last +
        ' ps，中心 ' +
        result.selectedPs +
        ' ps，+300mA 复测 0/256 位违例' +
        (result.biasReview ? '，参考偏置待复核' : '') +
        '，仅电气写窗口',
    };
  } catch (e) {
    return { ...result, detail: String(e) };
  }
}
