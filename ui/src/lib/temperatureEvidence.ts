// SPDX-License-Identifier: AGPL-3.0-only
import { driftTemplate } from './drift.ts';
import { rcSeries, yageo } from './ohmicSpecs.ts';

type Status = 'PASS' | 'FAIL' | 'UNKNOWN';
type Reading = { c: number; ohm: number | null; errorOhm: number | null; errorC: number | null };
type Measured = { c: number; ohm: number; errorOhm: number; errorC: number };

export async function temperatureTemplate(...args: Parameters<typeof driftTemplate>) {
  const { board, series, tests } = await driftTemplate(...args);
  const entries = tests.filter(x => x.test === 'life').map(({ ref, part }) => ({
    ref, part, spec: yageo[part].sha256, specimen: '', record: '', confirmed: false,
    readings: [-55, 25, 125].map((c): Reading => ({ c, ohm: null, errorOhm: null, errorC: null })),
  }));
  return { board, series, method: 'MIL-STD-202 Method 304', tests: entries };
}
type Sheet = Awaited<ReturnType<typeof temperatureTemplate>>;

function within(min: number, max: number, limit: number): Status {
  if (![min, max, limit].every(Number.isFinite)) throw Error('数值超界');
  if (min > limit || max < -limit) return 'FAIL';
  if (min >= -limit && max <= limit) return 'PASS';
  return 'UNKNOWN';
}

function measured(v: Reading): Measured {
  const { c, ohm, errorOhm, errorC } = v;
  if (ohm === null || errorOhm === null || errorC === null ||
      ![ohm, errorOhm, errorC, ohm + errorOhm].every(Number.isFinite) ||
      errorOhm <= 0 || errorC <= 0 || ohm <= errorOhm) throw Error('阻值或绝对误差界无效');
  return { c, ohm, errorOhm, errorC };
}

// Ratio and temperature difference are independently bounded. The cold span is negative.
function coefficient(a: Measured, b: Measured, limit: number) {
  const dt = b.c - a.c;
  const e = b.errorC + a.errorC;
  if (Math.abs(dt) <= e) throw Error('温差与误差区间重叠');
  const ratios = [
    (b.ohm - b.errorOhm) / (a.ohm + a.errorOhm),
    (b.ohm + b.errorOhm) / (a.ohm - a.errorOhm),
  ];
  const bounds = ratios.flatMap(r => [dt - e, dt + e].map(d => (r - 1) * 1e6 / d));
  const min = Math.min(...bounds), max = Math.max(...bounds);
  return { c: b.c, ppmPerC: (b.ohm / a.ohm - 1) * 1e6 / dt, min, max, limit, status: within(min, max, limit) };
}

export function compareTemperature(expected: Sheet, raw: string) {
  const sheet: Sheet = JSON.parse(raw);
  if (!sheet || sheet.board !== expected.board || sheet.series !== rcSeries.sha256 ||
      sheet.method !== expected.method || !Array.isArray(sheet.tests) || !sheet.tests.length ||
      sheet.tests.length !== expected.tests.length) throw Error('拓扑、规格、方法或样品数量不匹配');
  const samples = new Set<string>(), refs = new Set<string>();
  const results = expected.tests.map((e, i) => {
    const x = sheet.tests[i];
    const { ref, part } = e;
    if (!x || x.part !== part || x.ref !== ref || refs.has(ref) || x.spec !== yageo[part].sha256 ||
        !Array.isArray(x.readings) || x.readings.length !== 3 ||
        x.readings.some((r, j) => !r || r.c !== [-55, 25, 125][j])) throw Error('位号、型号、温度或顺序错误');
    refs.add(ref);
    if (x.confirmed === false && x.specimen === '' && x.record === '' &&
        x.readings.every(r => r.ohm === null && r.errorOhm === null && r.errorC === null))
      return { ref, part, status: 'UNKNOWN' as const };
    if (x.confirmed !== true || typeof x.specimen !== 'string' || !x.specimen.trim() ||
        samples.has(x.specimen.trim()) || typeof x.record !== 'string' || !x.record.trim())
      throw Error('需同件测量确认、唯一实物编号和试验记录索引');
    samples.add(x.specimen.trim());
    const [cold, room, hot] = x.readings.map(measured);
    const s = yageo[part];
    const deviation = room.ohm - s.ohms;
    const initial = within(deviation - room.errorOhm, deviation + room.errorOhm, s.ohms * s.tol);
    const checks = [cold, hot].map(r => coefficient(room, r, s.ppm));
    const states = [initial, ...checks.map(r => r.status)];
    const status: Status = states.includes('FAIL') ? 'FAIL' : states.includes('UNKNOWN') ? 'UNKNOWN' : 'PASS';
    return { ref, part, specimen: x.specimen, record: x.record, readings: [cold, room, hot], initial, checks, status };
  });
  return { board: expected.board, series: rcSeries.sha256, source: rcSeries.source + '#page=8', results,
    scope: '仅核对所填同件阻值和两端点温漂，未验证数据来源、区间内部温漂、频率特性与实装温升',
    fullSignoff: 'UNKNOWN' as const };
}
