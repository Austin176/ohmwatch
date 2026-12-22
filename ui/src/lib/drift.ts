// SPDX-License-Identifier: AGPL-3.0-only
import { rcSeries, yageo } from './ohmicSpecs.ts';
import type { Signoff } from './signoff.ts';
import type { UniversalGraph } from './universalGraph.ts';

const conditions = {
  life: '70±2°C 静止空气，额定电压，通90分断30分，1000小时',
  humidity: '40°C 95%RH，额定电压，通90分断30分，1000小时',
  storage: '125°C 无电，1000小时',
  shock: '实装空气热冲击 -55/+125°C 各15分钟，转移≤20秒，300次',
  overload: '室温 2.5倍额定电压或50V取小，5秒，外观无损',
};
export async function driftTemplate(graph: UniversalGraph, rows: Signoff[]) {
  const key = graph.parts.map(p => [p.boardId, p.id, p.partNumber, p.fitted, p.nodes]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(key)));
  const board = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
  const tests = rows.filter(r => r.status === 'PASS' && r.cycles === 500 &&
    r.source === rcSeries.source + '#page=8' && /^RC0201FR-.+L$/.test(r.part) &&
    Object.hasOwn(yageo, r.part) && graph.parts.filter(p => p.id === r.ref && p.fitted && p.partNumber === r.part).length === 1)
    .flatMap(({ ref, part }) => Object.entries(conditions).map(([test, condition]) => ({
      ref, part, test, condition, specimen: '', record: '', confirmed: false,
      beforeOhm: null as number | null, afterOhm: null as number | null, uncertaintyOhm: null as number | null,
    })));
  return { board, series: rcSeries.sha256, tests };
}
type Sheet = Awaited<ReturnType<typeof driftTemplate>>;
export function compareDrift(expected: Sheet, raw: string) {
  const sheet: Sheet = JSON.parse(raw);
  if (!sheet || sheet.board !== expected.board || sheet.series !== expected.series ||
      !Array.isArray(sheet.tests) || sheet.tests.length !== expected.tests.length || !sheet.tests.length)
    throw Error('板级拓扑、规格或试验数量不匹配');
  const seen = new Set<string>();
  const results = expected.tests.map((e, i) => {
    const x = sheet.tests[i];
    if (!x || x.ref !== e.ref || x.part !== e.part || x.test !== e.test || x.condition !== e.condition)
      throw Error('位号、型号、顺序或试验条件不匹配');
    const { beforeOhm: a, afterOhm: b, uncertaintyOhm: u } = x;
    if (x.confirmed === false && a === null && b === null && u === null && x.specimen === '' && x.record === '')
      return { ...e, status: 'UNKNOWN' };
    if (x.confirmed !== true || typeof x.specimen !== 'string' || !x.specimen.trim() ||
        typeof x.record !== 'string' || !x.record.trim() || seen.has(x.specimen.trim()) ||
        a === null || b === null || u === null || ![a,b,u].every(Number.isFinite) || a <= 0 || b < 0 || u <= 0)
      throw Error('需独立样品编号、记录索引、条件确认、前后阻值和正的漂移不确定度');
    seen.add(x.specimen.trim());
    const spec = yageo[e.part];
    const limit = (e.test === 'shock' ? 0.005 : 0.01) * a + 0.05;
    const delta = Math.abs(b - a);
    const status = Math.abs(a - spec.ohms) > spec.ohms * spec.tol || delta - u > limit ? 'FAIL'
      : delta + u <= limit ? 'PASS' : 'UNKNOWN';
    return { ...e, specimen: x.specimen, record: x.record, confirmed: true, beforeOhm: a,
      afterOhm: b, uncertaintyOhm: u, delta, limit, status };
  });
  return { board: expected.board, series: expected.series, results,
    scope: '仅核对所填记录的漂移，记录真伪、实装散热与高频参数待独立验证', fullSignoff: 'UNKNOWN' };
}
