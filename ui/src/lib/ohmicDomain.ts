// SPDX-License-Identifier: AGPL-3.0-only
import { rcSeries } from './ohmicSpecs.ts';
import { yageo } from './ohmicSpecs.ts';
import { close, vector } from './proofWave.ts';
import type { Plot } from './spice.ts';

const references = {
  RC: {
    source: rcSeries.source + '#page=7',
    sha256: rcSeries.sha256,
  },
  RT: {
    source: 'https://www.yageogroup.com/content/datasheet/asset/file/PYU-RT_1-TO-0-01_ROHS_L#page=6',
    sha256: '00a9148c2958122200e8a93292e389392a795adcfe40562d6ca4f690d1e5d7d1',
  },
};
function rating(part: string) {
  const s = Object.hasOwn(yageo, part) ? yageo[part] : null;
  if (!s || (!part.startsWith('RC' + s.pkg) && !part.startsWith('RT' + s.pkg))) throw Error('缺降额曲线');
  // The part sheet rounds 1/16 W to 0.063 W. Use the stricter series rating.
  return {
    ...references[part.startsWith('RC') ? 'RC' : 'RT'],
    lowC: -55,
    highC: s.pkg === '0201' ? 125 : 155,
    ratedW: s.pkg === '0402' ? 1 / 16 : s.watts,
  };
}
export function dcLimit(part: string, temp: number, tol: number, tc: number) {
  const { lowC, highC, ratedW } = rating(part),
    s = yageo[part];
  if (
    ![temp, tol, tc].every(Number.isFinite) ||
    temp < lowC ||
    temp > highC ||
    Math.abs(tol) > 1 ||
    Math.abs(tc) > 1
  )
    throw Error('温度、容差或温漂超出模型域');
  const watts = ratedW * Math.min(1, (highC - temp) / (highC - 70));
  const nominal = s.ohms * (1 + tol * s.tol),
    alpha = (tc * s.ppm) / 1e6;
  const resistance = nominal * (1 + (temp - 25) * alpha);
  // Enforce both rated nominal voltage and actual corner dissipation.
  const volts = Math.min(s.volts, Math.sqrt(watts * Math.min(s.ohms, resistance)));
  return { resistance, volts, watts, nominal, alpha };
}
export function dcDomain(part: string, scale: number) {
  const info = rating(part);
  if (!(Number.isFinite(scale) && scale > 0)) throw Error('扫描尺度无效');
  const lines: string[] = [];
  const branches: (ReturnType<typeof dcLimit> & {i:number;temp:number})[] = [];
  const temps = [...new Set([-55, -40, 0, 25, 70, (70 + info.highC) / 2, 125, info.highC - 1, info.highC])];
  for (const temp of temps)
    for (const [tol, tc] of [
      [0, 0],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ]) {
      const v = dcLimit(part, temp, tol, tc);
      const i = branches.length;
      lines.push(
        'Edom' + i + ' dom' + i + ' 0 src 0 ' + v.volts / scale,
        'Rdom' + i + ' dom' + i + ' 0 ' + v.nominal + ' temp=' + temp + ' tc1=' + v.alpha,
      );
      branches.push({ i, temp, ...v });
    }
  return {
    lines,
    verify(plot: Plot) {
      if (plot.x.length !== 21) throw Error('降额扫描不完整');
      let checks = 0,
        maxErrorA = 0;
      for (const b of branches) {
        const voltage = vector(plot, 'v(dom' + b.i + ')'),
          current = vector(plot, 'i(edom' + b.i + ')');
        for (const [k, x] of plot.x.entries()) {
          close(x, (scale * (k - 10)) / 10);
          const expected = (b.volts * (k - 10)) / 10;
          close(voltage[k], expected);
          close(-current[k], expected / b.resistance);
          if (Math.abs(voltage[k] * current[k]) > b.watts + 1e-10) throw Error('降额功率越界');
          maxErrorA = Math.max(maxErrorA, Math.abs(current[k] + expected / b.resistance));
          checks++;
        }
      }
      return Object.freeze({
        ...info,
        checks,
        maxErrorA,
        temperatures: Object.freeze(temps),
        tcrExtrapolated: info.highC > 125,
      });
    },
  };
}
export type DcDomain = ReturnType<ReturnType<typeof dcDomain>['verify']>;

