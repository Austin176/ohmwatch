// SPDX-License-Identifier: AGPL-3.0-only
import type { k230Rails } from './k230Rails.ts';
import { thinPlot } from './transientPlot.ts';
import type { Plot } from './spice.ts';

export type Rail = ReturnType<typeof k230Rails>[number];
const round = (n: number) => Number(n.toFixed(9));

// The PDN-C reference paths include the return leg. Changing layout requires a new extraction.
export function railDeck(rail: Rail, scenario: string) {
  if (!['nominal', 'stress', 'single', 'staged'].includes(scenario)) throw Error('Unknown load scenario');
  const { net, loadsA, dynamic: d } = rail.conditions(scenario);

  const c = d.controller;
  const full = round(Object.values(loadsA).reduce((a, b) => a + b, 0));
  const delta = (full * d.fraction) / c.steps;
  const low = full * (1 - d.fraction);
  const pwl = ['Iload PIN 0 PWL(0 0 1850u 0 1900u ' + round(low)];
  for (const rise of [true, false]) {
    let time = rise ? 2100 : 2200;
    for (let i = 0; i < c.steps; i++) {
      const from = rise ? low + i * delta : full - i * delta;
      pwl.push('+ ' + round(time) + 'u ' + round(from));
      time += delta / d.slewAUs;
      pwl.push('+ ' + round(time) + 'u ' + round(from + (rise ? delta : -delta)));
      time += c.pauseUs;
    }
  }
  return [
    rail.profile + ' ' + net + ' ' + scenario + ' / equivalent path to ' + rail.endpoint,
    '* TI SLUM932 PSpice, nominal model output, no tolerance offset.',
    '.LIB "TPS62867_TRANS.lib"',
    '.LIB "nom.lib"',
    'Vbus VIN 0 PWL(0 0 10u ' + d.vinMv / 1000 + ')',
    'Ven EN 0 PWL(0 0 15u 0 16u 3.3)',
    'Cin VIN 0 12.596u',
    'Rpg VIN PG 100k',
    'Rmode MODE 0 12.1k',
    'Xbuck 0 EN OUT PG 0 SW VIN OUT MODE TPS62867_TRANS PARAMS:',
    '+ VOUT=' + rail.conditions(scenario).supplyMv/1000 + ' STEADY_STATE=0 HS_CURRENT_LIMIT=' + c.peakA + ' LS_CURRENT_LIMIT=' + c.valleyA,
    'Lout SW LX ' + d.inductorNh + 'n',
    'Rdcr LX OUT ' + c.dcrMohm + 'm',
    'Resr1 OUT CS ' + d.sourceEsrMohm + 'm',
    'Cs CS 0 ' + d.sourceUf + 'u',
    'Rpath OUT P ' + rail.pathMohm + 'm',
    'Lpath P LOAD ' + d.pathNh + 'n',
    'Resr2 LOAD CL ' + d.loadEsrMohm + 'm',
    'Cl CL 0 ' + d.loadUf + 'u',
    'Llocal LOAD PIN ' + d.localNh + 'n',
    pwl.join('\n') + ')',
    '.OPTIONS ADVCONV ABSTOL=1n ITL4=80',
    '.TRAN 0 2300u 0 2n',
    '.PROBE64 V(OUT) V(PIN) V(PG) I(Lout)',
    '.MEAS TRAN PINMIN MIN V(PIN) FROM=2100u TO=2200u',
    '.MEAS TRAN PINMAX MAX V(PIN) FROM=2200u TO=2300u',
    '.END',
    '',
  ].join('\r\n');
}

// Time is in seconds. Analyze the full load window before thinning the trace for display.
export function readRailCsv(text: string) {
  const rows = text.trim().matchAll(/[^\r\n]+/g);
  const cells = (line: string) =>
    line.split(/[,;\t]/).map((s) =>
      s
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .toUpperCase(),
    );
  const header = cells(rows.next().value?.[0] ?? '');
  const time = header.findIndex((s) => /^(?:TIME|TIME \(S\)|TIME\[S\])$/.test(s)),
    pin = header.indexOf('V(PIN)');
  if (time < 0 || pin < 0 || header.lastIndexOf('V(PIN)') !== pin) throw Error('CSV 需要 Time (s) 和 V(PIN) 两列');
  const x: number[] = [],
    y: number[] = [];
  let min = Infinity,
    max = -Infinity;
  for (const [row] of rows) {
    const cols = cells(row);
    const t = Number(cols[time]),
      v = Number(cols[pin]);
    if (
      !cols[time] ||
      !cols[pin] ||
      !Number.isFinite(t) ||
      !Number.isFinite(v) ||
      t < 0 ||
      (x.length && t <= x[x.length - 1])
    )
      throw Error('CSV 时间或电压无效');
    if (t >= 0.002099 && x.length && x[x.length - 1] < 0.0023 - 1e-12 && t - x[x.length - 1] > 1.00001e-8)
      throw Error('阶跃窗口采样间隔超过 10 ns');
    if (t >= 0.0021 && t <= 0.0023) {
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    x.push(t);
    y.push(v);
  }
  if (!(x[0] <= 0.002099 && x[x.length - 1] >= 0.0023 - 1e-12 && min <= max))
    throw Error('CSV 缺少 2099–2300 µs 阶跃窗口');
  const plot: Plot = { x, warnings: [], traces: [{ name: 'V(PIN)', y, unit: 'V' }] };
  return { plot: thinPlot(plot, y), min, max };
}
