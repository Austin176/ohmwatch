// SPDX-License-Identifier: AGPL-3.0-only
import type { Plot } from './spice.ts';
import type { SimulationJob } from './universalSimulation.ts';

// Step timing is supplied by the test generator. Never infer a recovery time
// from a trace without a known release edge and sufficient observation time.
export function measureStep(plot: Plot, job: SimulationJob) {
  const window = job.step;
  if (!window || job.mode !== 'tran') return;
  const { x } = plot;
  const y = plot.traces.find((t) => t.name === job.probe && t.unit === 'V')?.y;
  if (!y || y.length !== x.length || x.length < 5) return;
  const first = x.findIndex((t) => t >= window.start);
  const last = x.findIndex((t) => t >= window.release);
  if (first <= 0 || last <= first || last >= x.length - 2) return;
  const base = y[first - 1];
  if (!Number.isFinite(base) || Math.abs(base) < 1e-12) return;
  const band = 0.02 * Math.abs(base);
  let low = base,
    high = base,
    violation = last - 1;
  for (let k = first; k < y.length; k++) {
    low = Math.min(low, y[k]);
    high = Math.max(high, y[k]);
    if (k >= last && Math.abs(y[k] - base) > band) violation = k;
  }
  const settled = violation + 1;
  const recovery =
    settled < x.length - 1 && x.at(-1)! - x[settled] >= (window.release - window.start) * 0.25
      ? settled === last
        ? 0
        : x[settled] - window.release
      : undefined;
  return { base, droop: base - low, overshoot: high - base, recovery };
}
