// SPDX-License-Identifier: AGPL-3.0-only
import { makeBurst, type ReadResult } from './ddrRead.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { TestSolver } from './modelProof.ts';
import { vector } from './proofWave.ts';

const epoch = 2410000000;
const simultaneousWords = [0, 0xffffffff, 0, 0xffffffff, 0, 0xffffffff, 0, 0xffffffff];
const oppositeWords = Array.from({ length: 8 }, (_, k) => k % 2 ? 0xaaaaaaaa : 0x55555555);
export function turnDeck(base: SimulationJob, phase: number, words: number[], coupled = false) {
  if (
    words.length !== 8 ||
    words.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffffffff) ||
    !Number.isFinite(phase) ||
    Math.abs(phase) > 300
  )
    throw Error('写参数无效');
  const job = makeBurst(base, words, 'write', phase);
  const rail = job.netlist.match(/^Vio (\S+) driver 0$/m)?.[1];
  if (!job.netlist.includes('.save i(vbus)') || !rail || !job.netlist.includes('2410006000p')) throw Error('缺驱动电源或时窗');
  const lines = [
    '.model gatebuf SW(Ron=1 Roff=1e13 Vt=0.5 Vh=0.01)',
    '.model senseDqs SW(Ron=1 Roff=1e13 Vt=0 Vh=0.01)',
    'VoutEn wen 0 PWL(0 1 2410005150p 1 2410005170p 0)',
    'VinEn ren 0 PWL(0 0 2410005920p 0 2410005940p 1)',
    'Vrx rxgate 0 PULSE(0 1 2410006250p 40p 40p 585p 1250p)',
    'Vturnload ' + rail + ' turnload 0',
    'Iturnload turnload 0 PULSE(0 0.3 2405u 50n 50n 10u 1m)',
  ];
  for (let k = 0; k < 8; k++) {
    const at = epoch + 625 * k;
    lines.push(
      'Vwlatch' + k + ' wlatch' + k + ' 0 PULSE(0 1 ' + (at + 312 + phase - 100) + 'p 5p 5p 220p 1m)',
      'Vpick' + k + ' pick' + k + ' 0 PULSE(0 1 ' + (at + 6250) + 'p 5p 5p 615p 1m)',
    );
    // The aperture selects the beat. The receiving DQS crossing ends tracking.
    for (let lane = 0; lane < 4; lane++) {
      const label = lane + 'x' + k;
      const pos = 32 + lane * 2;
      lines.push(
        'Ssense' + label + ' wlatch' + k + ' sample' + label +
          ' mem' + (pos + 1 - (k % 2)) + ' mem' + (pos + (k % 2)) + ' senseDqs',
        'Rsample' + label + ' sample' + label + ' 0 1k',
      );
    }
  }
  let deck = job.netlist;
  for (let i = 0; i < 40; i++) {
    const pin = 'bit' + i;
    const host = 'host' + i,
      mem = 'mem' + i,
      tx = 'txbuf' + i;
    deck = deck
      .replace('Sup' + i + ' driver ' + pin + ' ', 'Sup' + i + ' driver ' + host + ' ')
      .replace('Sdown' + i + ' ' + pin + ' 0 ', 'Sdown' + i + ' ' + host + ' 0 ');
    lines.push(
      'Swrite' + i + ' ' + host + ' ' + pin + ' wen 0 gatebuf',
      'Rroute' + i + ' ' + pin + ' ' + mem + ' 5',
      'Cmemio' + i + ' ' + mem + ' 0 1p',
      'Sread' + i + ' ' + tx + ' ' + mem + ' ren 0 gatebuf',
      'Rtxbuf' + i + ' ' + tx + ' 0 1meg',
    );
    if (coupled && i > 0 && i < 32) {
      // Electrical stress fixture only. Actual pin adjacency requires extracted routing.
      lines.push('Cadj' + i + ' mem' + (i - 1) + ' ' + mem + ' 0.25p');
    }
    const ctl = i < 32 ? 'cell' + i : 'rxgate';
    if (i < 32) {
      lines.push('Rcell' + i + ' ' + ctl + ' 0 100meg', 'Ccell' + i + ' ' + ctl + ' 0 1f');
      for (let k = 0; k < 8; k++) {
        const label = i + 'x' + k,
          node = 'store' + label;
        lines.push(
          'Swlatch' + label + ' ' + mem + ' ' + node + ' sample' + Math.floor(i / 8) + 'x' + k + ' 0 gatebuf',
          'Chold' + label + ' ' + node + ' 0 50f',
          'Rhold' + label + ' ' + node + ' 0 1e12',
          'Spick' + label + ' ' + node + ' ' + ctl + ' pick' + k + ' 0 gatebuf',
        );
      }
    }
    const high = ctl + ' 0',
      low = 'vv ' + ctl,
      swap = i >= 32 && i % 2;
    lines.push(
      'Sru' + i + ' driver ' + tx + ' ' + (swap ? low : high) + ' ddrv',
      'Srd' + i + ' ' + tx + ' 0 ' + (swap ? high : low) + ' ddrv',
    );
  }
  if (coupled) {
    lines.push('Rpkg driver pkg 0.035', 'Lpkg pkg localio 0.4n', 'Cpkg localio 0 10n');
    deck = deck.replace(/^(Sup\d+) driver /gm, '$1 localio ');
    for (let i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/^(Sru\d+) driver /, '$1 localio ');
  }
  deck = deck
    .replace('.save i(vbus)', lines.join('\n') + '\n.save ' + (coupled ? 'v(localio) ' : '') + Array.from({ length: 40 }, (_, i) => 'v(mem' + i + ')').join(' ') + ' v(wen) v(ren) i(vturnload) i(vbus)')
    .replace('2410006000p', '2410012200p');
  return {
    ...job,
    scenario: coupled ? 'DDR 同步翻转与耦合' : 'DDR 单次积分写转读',
    netlist: deck,
    assumption:
      '同一瞬态内写入、切换和反向读取。256个50fF理想采样保持单元以接收端四路差分DQS控制采样，1Ω隔离开关、5Ω线阻、1pF接收端、附加300mA，非真实阵列或命令模型。' +
      (coupled ? '附加共享35mΩ、0.4nH、10nF及按DQ编号相邻0.25pF假设，未提取实板寄生。' : ''),
  };
}

export async function roundTrip(base: SimulationJob, phase: number, result: ReadResult, solve: TestSolver, stress?: 'simultaneous' | 'opposite') {
  if (
    result.status !== 'PASS' ||
    result.centersPs.length !== 4 ||
    result.centersPs.some((x) => !Number.isFinite(x) || x < 0 || x > 625)
  )
    throw Error('读训练无效');
  const coupled = stress !== undefined;
  const words = stress === 'opposite' ? oppositeWords : coupled ? simultaneousWords : result.words;
  const job = turnDeck(base, phase, words, coupled);
  if (stress === 'opposite') job.scenario = 'DDR 相邻反向翻转与耦合';
  const p = await solve(job);
  const t = p.x.map((x) => x * 1e12 - epoch);
  if (
    !t.every((v, i) => Number.isFinite(v) && (!i || v > t[i - 1])) ||
    !t.length ||
    t[0] > -100 ||
    t[t.length - 1] < 11300
  )
    throw Error('时窗不完整');
  const y = (n: string) => vector(p, 'v(' + n + ')');
  const [we, re, rail, ref, ck, cke, ca, cs, flash, decode] = [
    'wen',
    'ren',
    'vv',
    'vr',
    'ck',
    'cke',
    'ca',
    'cs',
    'flashcs',
    'd8',
  ].map(y);
  const current = vector(p, 'i(vmon)'),
    load = vector(p, 'i(vturnload)');
  const local = coupled ? y('localio') : rail;
  let gap = 0;
  for (let i = 0; i < t.length; i++) {
    if (
      (we[i] > 0.4 && re[i] > 0.4) ||
      local[i] < 1.14 || local[i] > 1.3 ||
      rail[i] < 1.14 ||
      rail[i] > 1.3 ||
      cke[i] < ca[i] + 0.15 ||
      cs[i] > ca[i] - 0.15 ||
      flash[i] > 0.4 ||
      decode[i] < 0.8 ||
      current[i] < 0.004 ||
      current[i] > 0.006 ||
      Math.abs(load[i] - 0.3) > 1e-5
    )
      throw Error('方向互锁、供电或负载异常');
    if (t[i] > 5300 && t[i] < 5800 && we[i] < 0.1 && re[i] < 0.1) gap++;
  }
  if (gap < 10) throw Error('总线未释放');

  const read = Array(8).fill(0);
  let bad = 0,
    margin = Infinity;
  for (const reverse of [false, true]) {
    const bits = Array.from({ length: 40 }, (_, i) => y((reverse ? 'bit' : 'mem') + i));
    for (let lane = 0; lane < 4; lane++) {
      const diff = bits[32 + 2 * lane].map((x, i) => x - bits[33 + 2 * lane][i]);
      for (let k = 0; k < 8; k++) {
        const center = k * 625 + (reverse ? 6250 : 312 + phase);
        const sign = k % 2 ? -1 : 1;
        const idx = t.findIndex(
          (v, i) => i && Math.abs(v - center) < 150 && sign * diff[i - 1] < 0 && sign * diff[i] >= 0,
        );
        if (idx < 1) throw Error('缺少差分选通边沿');
        const edge = t[idx - 1] - (diff[idx - 1] * (t[idx] - t[idx - 1])) / (diff[idx] - diff[idx - 1]);
        const target = edge + (reverse ? result.centersPs[lane] : 0);
        const a = t.findIndex((v) => v >= target - 80),
          b = t.findIndex((v) => v >= target + 80);
        if (a < 1 || b <= a || Math.abs(ck[idx]) > 1.4) throw Error('采样不足');
        for (let bit = 8 * lane; bit < 8 * lane + 8; bit++) {
          let valid = true;
          const expected = (words[k] >>> bit) & 1;
          for (let i = a; i <= b; i++) {
            if (t[i] - t[i - 1] > 25 || (reverse ? re : we)[i] < 0.9) throw Error('无效采样或驱动');
            const m = (bits[bit][i] - ref[i]) * (expected ? 1 : -1);
            margin = Math.min(margin, m);
            if (m < 0.15) valid = false;
          }
          if (!valid) bad++;
          if (reverse && bits[bit][(a + b) >> 1] > ref[(a + b) >> 1]) read[k] += 2 ** bit;
        }
      }
    }
  }
  return {
    status: bad ? ('FAIL' as const) : ('PASS' as const),
    bad,
    read,
    margin,
    minV: Math.min(...rail),
    ...(coupled ? { localMinV: Math.min(...local), localMaxV: Math.max(...local) } : {}),
    points: t.length,
  };
}
