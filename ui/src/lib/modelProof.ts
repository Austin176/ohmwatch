// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob, SimulationPlan } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { yageo, type OhmicSpec } from './ohmicSpecs.ts';
import { qualifyGate } from './gateProof.ts';

import { dcDomain, type DcDomain } from './ohmicDomain.ts';
export type Evidence = {
  ref: string;
  part: string;
  scope: string;
  source: string;
  status: 'PASS' | 'FAIL' | 'RISK' | 'UNKNOWN';
  reason: string;
  checks: number;
  cases: string[];
  dcDomain?: DcDomain;
  hash?: string;
  shared?: boolean;
};
export type WaveRun = { job: SimulationJob; plot?: Plot; error?: string; powerBudgetW?: Readonly<Record<string, number>> };
export type TestSolver = (job: SimulationJob) => Promise<Plot>;
import { vector, close } from './proofWave.ts';
// Solver errors carry no measurement evidence, even when their message resembles a failed check.
export async function solveForProof(solve: TestSolver, job: SimulationJob) {
  try {
    return await solve(job);
  } catch (error) {
    throw Error('求解异常 · ' + String(error));
  }
}

// The shared waveform and domain validators expose plain Errors.
export function proofStatus(reason: string): 'FAIL' | 'UNKNOWN' {
  return /^Error: (解析值与仿真不符 |支路非标称阻值|原图工况超出额定|台架超额定|降额功率越界|动态真值\/高阻偏差 |传播延迟超窗 )/.test(reason)
    ? 'FAIL' : 'UNKNOWN';
}

function checkBranch(p: GraphPart, s: OhmicSpec, r: WaveRun) {
  const j = r.job,
    id = j.devices[p.id]?.toLowerCase();
  if (!id || !/^r\w+$/.test(id) || j.mode === 'ac') return;
  const lines = j.netlist
    .toLowerCase()
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((l) => l[0] === id);
  const [a, b] = p.nodes.map((n) => j.nodes[n]?.toLowerCase());
  if (!a || !b || a === b || lines.length !== 1) return;
  const [, x, y, v, ...rest] = lines[0];
  if (rest.length || !((x === a && y === b) || (y === a && x === b))) return;
  if (Number(v) !== s.ohms) throw Error('支路非标称阻值');
  if (!r.plot || r.error) return;
  const plot = r.plot,
    cur = 'i(@' + id + '[i])';
  if (!plot.traces.some((t) => t.name === cur)) return;
  const i = vector(plot, cur);
  const volt = (n: string) => (n === '0' ? i.map(() => 0) : vector(plot, 'v(' + n + ')'));
  const u = volt(x),
    w = volt(y);
  let peak = 0, watts = 0;
  for (let k = 0; k < i.length; k++) {
    const dv = u[k] - w[k];
    close(i[k], dv / s.ohms);
    if (Math.abs(dv) > s.volts || Math.abs(dv * i[k]) > (s.pkg === '0402' ? 1 / 16 : s.watts))
      throw Error('原图工况超出额定电压或功率');
    watts = Math.max(watts, Math.abs(dv * i[k]));
    peak = Math.max(peak, Math.abs(dv));
  }
  if (peak > 1e-4) return { checks: i.length, watts };
}
async function qualifyR(p: GraphPart, s: OhmicSpec, solve: TestSolver) {
  let checks = 0;
  const envelope = (1 - s.tol) * (1 - 65 * s.ppm * 1e-6);
  const limit = Math.min(s.volts, Math.sqrt(s.watts * s.ohms * envelope)) * 0.98;
  const domain = dcDomain(p.partNumber!, limit);
  let verified: DcDomain | undefined;
  const corners = [
    [0, 0],
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ];
  for (const t of [25, -40, 70]) {
    const lines = [
      'Resistor transfer verification',
      'Vdrive src 0 0',
      ...corners.flatMap(([tol, tc], i) => [
        'Vs' + i + ' src pin' + i + ' 0',
        'Valt' + i + ' src alt' + i + ' 0',
        'Galt' +
          i +
          ' alt' +
          i +
          ' 0 alt' +
          i +
          ' 0 ' +
          1 / (s.ohms * (1 + tol * s.tol) * (1 + ((t - 25) * tc * s.ppm) / 1e6)),
        'Rtest' + i + ' pin' + i + ' 0 ' + s.ohms * (1 + tol * s.tol) + ' tc1=' + tc * s.ppm * 1e-6,
      ]),
      ...(t === 25 ? domain.lines : []),
      '.temp ' + t,
      '.options filetype=ascii tnom=25',
      '.dc Vdrive ' + -limit + ' ' + limit + ' ' + limit / 10,
      '.end',
      '',
    ];
    const j: SimulationJob = {
      moduleId: 'qualification',
      mode: 'dc',
      scenario: p.partNumber + ' ' + t + ' C',
      refs: [p.id],
      nodes: { [p.nodes[0]]: 'pin0', [p.nodes[1]]: '0' },
      devices: { [p.id]: 'Rtest0' },
      probe: 'i(vs0)',
      assumption: '独立双向伏安扫描、容差及温漂端点，未计自热和寄生',
      netlist: lines.join('\n'),
    };
    const plot = await solveForProof(solve, j);
    if (t === 25) verified = domain.verify(plot);
    if (plot.x.length !== 21) throw Error('双向扫描不完整');
    for (const [i, [tol, tc]] of corners.entries()) {
      const alt = vector(plot, 'i(valt' + i + ')');
      const y = vector(plot, 'i(vs' + i + ')'),
        volts = vector(plot, 'v(pin' + i + ')');
      const resistance = s.ohms * (1 + tol * s.tol) * (1 + ((t - 25) * tc * s.ppm) / 1e6);
      for (const [k, x] of plot.x.entries()) {
        close(x, (limit * (k - 10)) / 10);
        close(volts[k], x);
        close(y[k], x / resistance);
        close(alt[k], y[k]);
        if (Math.abs(x * y[k]) > s.watts || Math.abs(x) > s.volts) throw Error('台架超额定');
        checks++;
      }
    }
  }
  if (!verified) throw Error('缺降额验证');
  return { checks: checks + verified.checks, dcDomain: verified };
}
async function resistor(
  p: GraphPart,
  runs: WaveRun[],
  spec: OhmicSpec,
  bench: () => ReturnType<typeof qualifyR>,
): Promise<Evidence> {
  const part = p.partNumber!;
  const row: Evidence = {
    ref: p.id,
    part,
    scope: '两端电阻直流伏安 · −40/25/70°C，容差与温漂端点，不含高频和寿命',
    source: 'https://www.yageogroup.com/component-documentation/download/specsheet/' + part,
    hash: spec.sha256,
    status: 'UNKNOWN',
    checks: 0,
    reason: '缺可复核原图支路电流和电压',
    cases: [],
  };
  const pkg = /^[0-9a-f]{32}$/i.test(p.footprint ?? '')
    ? p.libraryFootprint?.match(/^R(\d{4})$/)?.[1]
    : p.footprint;
  if (
    !p.fitted ||
    p.issues.length ||
    p.kind !== 'R' ||
    !/^YAGEO\b/i.test(p.manufacturer ?? '') ||
    pkg !== spec.pkg ||
    p.si !== spec.ohms ||
    p.endpoints.length !== 2 ||
    !['1', '2'].every((n) => p.endpoints.some((e) => e.number === n && e.name === n && e.node)) ||
    new Set(p.nodes).size !== 2
  )
    return { ...row, reason: '身份、装配、封装、端子或阻值不匹配' };
  try {
    if (![spec.volts, spec.watts, spec.ohms].every(v => Number.isFinite(v) && v > 0))
      return { ...row, reason: '缺有效额定阈值' };
    let risk = '';
    for (const r of runs) {
      if (r.error || !r.plot) throw Error('关联工况求解失败 · ' + (r.error ?? '缺波形'));
      const n = checkBranch(p, spec, r);
      if (n) {
        if (!r.job.diagnostic && r.job.refs.length > 1) row.shared = true;
        row.checks += n.checks;
        const budget = r.powerBudgetW?.[p.id];
        if (budget !== undefined) {
          if (!Number.isFinite(budget) || budget < 0) throw Error('缺有效功率预算阈值');
          if (n.watts > budget) risk = '支路峰值 ' + n.watts + ' W 超出设计预算 ' + budget + ' W';
        }
        row.cases.push(r.job.moduleId + ' ' + (r.job.scenario ?? r.job.mode));
      }
    }
    if (!row.checks) return row;
    const test = await bench();
    row.checks += test.checks;
    row.dcDomain = test.dcDomain;
    row.scope =
      '两端电阻直流模型，−55 至 ' +
      test.dcDomain.highC +
      '°C 降额边界，双向电压、容差与温漂角点' +
      (test.dcDomain.tcrExtrapolated ? '，125°C 以上温漂外推' : '') +
      '，不含自热、寄生、瞬态和寿命';
    if (risk) return { ...row, status: 'RISK', reason: risk };
    return { ...row, status: 'PASS', reason: '厂家规格、等效跨导替换及支路伏安通过' };
  } catch (e) {
    return { ...row, status: proofStatus(String(e)), reason: String(e) };
  }
}

const proofs = new WeakMap<
  readonly Evidence[],
  {
    graph: UniversalGraph;
    plan: SimulationPlan;
    parts: string;
    jobs: [SimulationJob, string][];
  }
>();
const signature = (j: SimulationJob) =>
  JSON.stringify([j.moduleId, j.scenario, j.refs, j.nodes, j.devices, j.netlist]);
export function boundEvidence(
  graph: UniversalGraph,
  plan: SimulationPlan,
  success: SimulationJob[],
  rows: readonly Evidence[],
) {
  const saved = proofs.get(rows);
  if (!saved || graph !== saved.graph || plan !== saved.plan || saved.parts !== JSON.stringify(graph.parts))
    return [];
  const jobs = new Set(success);
  if (saved.jobs.some(([j, key]) => !jobs.has(j) || !plan.jobs.includes(j) || signature(j) !== key))
    return [];
  return rows;
}

export async function qualifyModels(
  g: UniversalGraph,
  plan: SimulationPlan,
  runs: WaveRun[],
  solve: TestSolver,
  signal?: AbortSignal,
) {
  const valid = new Set(plan.jobs);
  const byRef = new Map<string, WaveRun[]>();
  for (const r of runs)
    if (valid.has(r.job))
      for (const id of r.job.refs) {
        const rows = byRef.get(id) ?? [];
        rows.push(r);
        byRef.set(id, rows);
      }
  const results: Evidence[] = [],
    cache = new Map<string, ReturnType<typeof qualifyR>>();
  for (const p of g.parts) {
    if (signal?.aborted) return [];
    const group = byRef.get(p.id);
    if (!group || !p.partNumber) continue;
    const spec = Object.hasOwn(yageo, p.partNumber) ? yageo[p.partNumber] : undefined;
    if (spec)
      results.push(
        await resistor(p, group, spec, () => {
          const part = p.partNumber!;
          if (!cache.has(part)) cache.set(part, qualifyR(p, spec, solve));
          return cache.get(part)!;
        }),
      );
    else if (/^SN74LVC1G(?:08|126)DBVR$/.test(p.partNumber)) {
      const row = await qualifyGate(g, p, group, job => solveForProof(solve, job));
      if (row && group.some(r => r.error || !r.plot)) {
        row.status = 'UNKNOWN';
        row.reason = '关联工况求解失败或缺波形';
      } else if (row?.status === 'FAIL' && row.reason.startsWith('Error: ')) {
        row.status = proofStatus(row.reason);
      }
      if (row) results.push(row);
    }
  }
  if (signal?.aborted) return [];
  for (const row of results) {
    Object.freeze(row.cases);
    Object.freeze(row);
  }
  Object.freeze(results);
  proofs.set(results, {
    graph: g,
    plan,
    parts: JSON.stringify(g.parts),
    jobs: runs.filter((r) => valid.has(r.job) && r.plot && !r.error).map((r) => [r.job, signature(r.job)]),
  });
  return results;
}
