// SPDX-License-Identifier: AGPL-3.0-only
import type { SimulationJob } from './universalSimulation.ts';
import { peripheralBurst } from './peripheralBurst.ts';
import { gpioBurst } from './gpioLoad.ts';
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { TestSolver } from './modelProof.ts';
import { roundTrip } from './ddrRoundTrip.ts';
import { trainRead, type ReadResult } from './ddrRead.ts';
import { trainDDR, type TrainingResult } from './ddrTraining.ts';
import { verifyPoweredSPI } from './poweredSPI.ts';
import { vector } from './proofWave.ts';

// Rebuild from firmware/probe/boot.S. Only the simulator mailbox is implemented.
export const probeImage = new Uint8Array([
  147, 2, 16, 0, 35, 32, 80, 16, 3, 35, 64, 16, 99, 158, 98, 0, 131, 35, 128, 16, 35, 32, 112, 32, 3, 46, 0,
  32, 99, 150, 195, 1, 147, 2, 160, 5, 35, 38, 80, 16, 115, 0, 16, 0,
]);
type Job = SimulationJob;
const bits = (b: number) => Array.from({ length: 8 }, (_, i) => (b >> (7 - i)) & 1);
function stream(data: number[]) {
  let last = 0;
  const points = ['0 0'];
  for (const [k, b] of data.entries()) {
    if (last !== b) points.push(2100 + k + 'u ' + last, 2100 + k + '.02u ' + b);
    last = b;
  }
  return 'PWL(' + points.join(' ') + ')';
}
// Separate transaction replayed from power-on. A sampled 03h + 24-bit
// address must close all 32 decoder switches before the flash drives MISO.
export function fetchJob(m: GraphModule, j: Job, image: Uint8Array): Job {
  if (
    j.scenario !== '供电联动 · 9Fh' ||
    m.id !== j.moduleId ||
    m.type !== 'Powered SPI identification' ||
    image.length !== probeImage.length
  )
    throw Error('缺受支持的启动介质');
  const rail = j.nodes[m.inputs[0]],
    head = [3, 0, 0, 0].flatMap(bits);
  const lines = head.flatMap((b, k) => [
    'Vwindow' + k + ' w' + k + ' 0 PULSE(0 1 ' + (2100 + k) + '.5u 5n 5n 100n 4m)',
    'Smem' + k + ' sample bit' + k + ' w' + k + ' 0 digital',
    'Cmem' + k + ' bit' + k + ' 0 1p',
    'Rmem' + k + ' bit' + k + ' 0 1e12',
    'Sdecode' + k + ' d' + k + ' d' + (k + 1) + ' ' + (b ? 'bit' + k + ' 0' : rail + ' bit' + k) + ' logic',
    'Rdecode' + k + ' d' + (k + 1) + ' 0 1meg',
  ]);
  const n = 32 + image.length * 8;
  const deck = j.netlist
    .replace(/^Vframe .*$/m, 'Vframe frame 0 PULSE(0 1 2099u 20n 20n ' + (n + 1) + 'u 4m)')
    .replace(/^Vclock .*$/m, 'Vclock edge 0 PULSE(0 1 2100.4u 20n 20n 400n 1u)')
    .replace(/^Vread .*$/m, 'Vread read 0 PULSE(0 1 2132.05u 20n 20n ' + (n - 32) + 'u 4m)')
    .replace(
      /^Vwindow0 [\s\S]*?^Vrom .*$/m,
      [...lines, 'Vrom rom 0 ' + stream([...Array(32).fill(0), ...Array.from(image).flatMap(bits)])].join(
        '\n',
      ),
    )
    .replace('Sout dout so d8', 'Sout dout so d32')
    .replace(
      /^\.save .*$/m,
      '.save i(vbus) i(vmon) v(cs) v(clk) v(si) v(so) v(wp) v(hold) v(d32) v(' +
        rail +
        ') v(' +
        j.nodes[m.inputs[1]] +
        ')',
    )
    .replace(/^Vcommand .*$/m, 'Vcommand requested 0 ' + stream([...head, 0]))
    .replace(/^\.tran .*$/m, '.tran 50n ' + (2102 + n) + 'u 2098u 100n');
  if (!deck.includes('Sdecode31 ') || !deck.includes('Sout dout so d32')) throw Error('闪存网表版本不兼容');
  return {
    ...j,
    netlist: deck,
    scenario: '03h · 读取诊断程序',
    assumption:
      '从零重放，1 MHz 模式0、24位零地址。44字节来自模拟器诊断镜像。保留原网络、供电、驱动及负载假设。',
  };
}
export async function fetchImage(m: GraphModule, j: Job, solve: TestSolver) {
  const p = await solve(j);
  if (!p.x.length || !p.x.every((v, i) => Number.isFinite(v) && (!i || v > p.x[i - 1])))
    throw Error('时间轴异常');
  const [v, rst, cs, clk, si, so, enable, wp, hold] = [
    j.nodes[m.inputs[0]],
    j.nodes[m.inputs[1]],
    'cs',
    'clk',
    'si',
    'so',
    'd32',
    'wp',
    'hold',
  ].map((n) => vector(p, 'v(' + n + ')'));
  const out = new Uint8Array(probeImage.length);
  let k = 0;
  const at = (us: number) => {
    while (k < p.x.length && p.x[k] < us * 1e-6) k++;
    if (
      k >= p.x.length ||
      p.x[k] > (us + 0.17) * 1e-6 ||
      v[k] < 1.65 ||
      v[k] > 1.95 ||
      rst[k] < 1.26 ||
      Math.min(wp[k], hold[k]) < v[k] * 0.7
    )
      throw Error('读窗口或供电异常 ' + us);
    return k;
  };
  const logic = (y: number[], i: number) => {
    if (y[i] < v[i] * 0.3) return 0;
    if (y[i] > v[i] * 0.7) return 1;
    throw Error('不确定电平');
  };
  if (!logic(cs, at(2098.5))) throw Error('读前片选');
  const head = [3, 0, 0, 0].flatMap(bits);
  for (let t = 0; t < 32 + 8 * out.length; t++) {
    const lo = at(2100 + t + 0.15),
      hi = at(2100 + t + 0.55);
    if (logic(cs, lo) || logic(cs, hi) || logic(clk, lo) || !logic(clk, hi))
      throw Error('片选或时钟异常 ' + t);
    if (t < 32) {
      if (logic(si, hi) !== head[t] || enable[hi] > 0.3) throw Error('指令或地址异常');
      continue;
    }
    if (enable[hi] < 0.7) throw Error('闪存未驱动');
    const i = (t - 32) >> 3;
    out[i] = out[i] * 2 + logic(so, hi);
  }
  if (!logic(cs, at(2133 + 8 * out.length))) throw Error('片选未释放');
  return out;
}
export type BootReport = {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  detail: string;
  id?: string;
  bytes?: number[];
  steps: number[];
  training?: TrainingResult;
  readback?: ReadResult;
  peripheral?: Awaited<ReturnType<typeof peripheralBurst>>;
  gpio?: Awaited<ReturnType<typeof gpioBurst>>;
  opposite?: Awaited<ReturnType<typeof roundTrip>>;
  switching?: Awaited<ReturnType<typeof roundTrip>>;
  continuous?: Awaited<ReturnType<typeof roundTrip>>;
  mailbox?: number;
};
export async function executeProbe(
  image: Uint8Array,
  report: BootReport,
  train: () => Promise<TrainingResult>,
  readTraining?: (write: TrainingResult) => Promise<ReadResult>,
) {
  const code = new DataView(image.buffer, image.byteOffset, image.length),
    x = new Int32Array(32);
  let pc = 0,
    ram: number | undefined,
    read = false;
  for (let step = 0; step < 64; step++) {
    if (pc < 0 || pc % 4 || pc + 4 > image.length) throw Error('取指越界');
    report.steps.push(0x80000000 + pc);
    const w = code.getInt32(pc, true),
      op = w & 127,
      d = (w >>> 7) & 31,
      f = (w >>> 12) & 7,
      a = x[(w >>> 15) & 31],
      b = x[(w >>> 20) & 31];
    const here = pc;
    pc += 4;
    if (w === 0x00100073) {
      if (!read || report.mailbox !== 90 || report.training?.status !== 'PASS')
        throw Error('启动未到达交接点');
      return;
    }
    if (op === 19 && f === 0) x[d] = a + (w >> 20);
    else if (op === 99 && f === 1) {
      if (a !== b)
        pc =
          here + (((w >> 31) << 12) | (((w >>> 7) & 1) << 11) | (((w >>> 25) & 63) << 5) | ((w >>> 7) & 30));
    } else if (op === 35 && f === 2) {
      const addr = a + (((w >> 25) << 5) | d);
      if (addr === 256 && b === 1 && !report.training) {
        report.training = await train();
        if (readTraining && report.training.status === 'PASS')
          report.readback = await readTraining(report.training);
      } else if (addr === 512 && report.training?.status === 'PASS' && b === report.training.selectedPs)
        ram = b;
      else if (addr === 268 && read) report.mailbox = b;
      else throw Error('未实现的写地址或顺序');
    } else if (op === 3 && f === 2) {
      const addr = a + (w >> 20);
      if (addr === 260)
        x[d] = Number(
          report.training?.status === 'PASS' &&
            (!readTraining ||
              (report.readback?.status === 'PASS' &&
                report.readback.bad === 0 &&
                (!report.peripheral || report.peripheral.status === 'PASS') &&
                (!report.gpio || report.gpio.status === 'PASS') &&
                (!report.opposite || report.opposite.status === 'PASS') &&
                (!report.switching || report.switching.status === 'PASS') &&
                (!report.continuous || report.continuous.status === 'PASS') &&
                report.readback.words.length === 8 &&
                report.readback.centersPs.length === 4)),
        );
      else if (addr === 264 && report.training?.selectedPs !== undefined) x[d] = report.training.selectedPs;
      else if (addr === 512 && ram !== undefined) {
        x[d] = ram;
        read = true;
      } else throw Error('未实现的读地址或顺序');
    } else throw Error('不支持的指令');
    x[0] = 0;
  }
  throw Error('指令预算耗尽');
}
export async function bootProbe(
  m: GraphModule,
  idJob: Job,
  ddr: Job,
  solve: TestSolver,
  signal?: AbortSignal,
  image = probeImage,
  graph?: UniversalGraph,
) {
  const report: BootReport = { status: 'UNKNOWN', detail: '缺联算模型', steps: [] };
  try {
    if (
      !ddr.netlist.includes('v(flashcs)') ||
      !m.refs.every((r) => ddr.refs.includes(r)) ||
      ddr.scenario !== 'DDR 写入窗口 · 标称'
    )
      return report;
    const id = verifyPoweredSPI(m, idJob, await solve(idJob));
    if (id?.status !== 'PASS' || id.id !== 'ef8018' || id.command !== '9f') throw Error('复位或识别失败');
    report.id = id.id;
    const bytes = await fetchImage(m, fetchJob(m, idJob, image), solve);
    report.bytes = Array.from(bytes);
    if (!bytes.every((b, i) => b === probeImage[i])) throw Error('闪存读回与编译镜像不一致');
    await executeProbe(
      bytes,
      report,
      () => trainDDR(ddr, solve, signal),
      async (write) => {
        const r = await trainRead(ddr, write, solve, signal);
        if (r.status !== 'PASS' || write.selectedPs === undefined) return r;
        signal?.throwIfAborted();
        report.continuous = await roundTrip(ddr, write.selectedPs, r, solve);
        signal?.throwIfAborted();
        if (report.continuous.status === 'PASS')
          report.switching = await roundTrip(ddr, write.selectedPs, r, solve, 'simultaneous');
        signal?.throwIfAborted();
        if (report.switching?.status === 'PASS')
          report.opposite = await roundTrip(ddr, write.selectedPs, r, solve, 'opposite');
        signal?.throwIfAborted();
        if (graph && report.opposite?.status === 'PASS')
          report.gpio = await gpioBurst(graph, ddr, write.selectedPs, r, solve);
        signal?.throwIfAborted();
        if (graph && report.gpio?.status === 'PASS')
          report.peripheral = await peripheralBurst(graph, ddr, write.selectedPs, r, solve);
        signal?.throwIfAborted();
        return r;
      },
    );
    report.status = 'PASS';
    report.detail = '诊断载荷完成 · 仿真邮箱 0x5A';
  } catch (e) {
    report.status = signal?.aborted ? 'UNKNOWN' : 'FAIL';
    report.detail = String(e);
  }
  return report;
}
