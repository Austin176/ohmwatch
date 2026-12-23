import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';

// Restrict edits to uniquely mapped, numeric, two-terminal primitives.
// Never edit subcircuit internals or substitute ideal opens to force convergence.
export function stressCases(base: SimulationJob, tolerance = 0.05, samples = 12, seed = 42) {
  if (!(tolerance > 0 && tolerance < 1) || !Number.isInteger(samples) || samples < 0 || samples > 1000)
    throw RangeError('容差或采样数量越界');
  const lines = base.netlist.split('\n');
  if (lines.some((l) => /^\s*\.(subckt|control|include|lib)\b/i.test(l))) return [];
  const targets = Object.entries(base.devices).flatMap(([ref, id]) => {
    if (!base.refs.includes(ref) || !/^[rcl]\w+$/i.test(id)) return [];
    const rows = lines
      .map((l, i) => ({ i, t: l.trim().split(/\s+/) }))
      .filter(({ i, t }) => i > 0 && t[0].toLowerCase() === id.toLowerCase());
    if (rows.length !== 1) return [];
    const [{ i, t }] = rows;
    const value = Number(t[3]);
    return t.length === 4 && Number.isFinite(value) && value > 0 ? [{ i, t, value, ref }] : [];
  });
  const jobs: SimulationJob[] = [];
  if (!targets.length || new Set(targets.map((t) => t.i)).size !== targets.length) return jobs;
  const add = (label: string, changes: Map<number, string>) => {
    const netlist = lines.map((l, i) => changes.get(i) ?? l).join('\n');
    jobs.push({
      ...base,
      scenario: label,
      netlist,
      assumption: label + ' · 独立副本 · ' + base.assumption,
    });
  };
  const replace = (t: string[], v: number) => [...t.slice(0, 3), v].join(' ');
  for (const { i, t, value, ref } of targets) {
    const single = (label: string, line: string) => add(ref + ' ' + label, new Map([[i, line]]));
    for (const sign of [-1, 1])
      single(
        (sign > 0 ? '+' : '') + sign * tolerance * 100 + '%',
        replace(t, value * (1 + sign * tolerance)),
      );
    if (/^r/i.test(t[0])) {
      single('近似开路 1TΩ', replace(t, 1e12));
      single('近似短路 1µΩ', replace(t, 1e-6));
    } else if (/^c/i.test(t[0])) single('失容 99%', replace(t, value * 0.01));
    else single('饱和等效 L/10', replace(t, value * 0.1));
  }
  const joint = (name: string, f: (i: number) => number) =>
    add(name, new Map(targets.map(({ i, t, value }, k) => [i, replace(t, value * (1 + tolerance * f(k)))])));
  if (targets.length > 1 && targets.length <= 6)
    for (let mask = 0; mask < 2 ** targets.length; mask++)
      joint('角点 ' + mask, (k) => (mask & (1 << k) ? 1 : -1));
  let state = seed >>> 0;
  for (let i = 0; i < samples; i++)
    joint(
      '均匀抽样 ' + seed + ' #' + (i + 1),
      () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2147483648 - 1,
    );
  return jobs;
}

export function stressRange(job: SimulationJob, plot: Plot) {
  const t = plot.traces.find((t) => t.name === job.probe);
  if (!t?.y.length || plot.warnings.length) return;
  let min = Infinity,
    max = -Infinity;
  for (const v of t.y) {
    if (!Number.isFinite(v)) return;
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min, max, unit: t.unit };
}
