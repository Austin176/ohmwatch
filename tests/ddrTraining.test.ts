// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { trainDDR } from '../ui/src/lib/ddrTraining.ts';
import type { SimulationJob } from '../ui/src/lib/universalSimulation.ts';
const job = {
  scenario: 'DDR 写入窗口 · 标称',
  mode: 'tran',
  netlist: 'Vio power driver 0\nVstrobe strobe 0 PULSE(0 1 2410000312p 40p 40p 585p 1250p)\n.save i(vbus)',
} as SimulationJob;
function fixture(j: SimulationJob, delay = 0, stuck = false) {
  const phi = Number(j.netlist.match(/Vstrobe strobe 0 PULSE\(0 1 (\d+)p/)![1]) - 2410000000;
  const time = Array.from({ length: 1201 }, (_, i) => i * 5 - 500);
  const trace = (name: string, f: (t: number) => number) => ({ name, y: time.map(f), unit: 'V' });
  const square = (t: number) => t >= 0 && Math.floor(t / 625) % 2 === 0;
  return {
    x: time.map((t) => 0.00241 + t * 1e-12),
    warnings: [],
    traces: [
      trace('v(vv)', () => 1.2),
      trace('v(vr)', () => 0.6),
      trace('v(ca)', () => 0.6),
      trace('v(cke)', () => 1.2),
      trace('v(cs)', () => 0),
      trace('v(ck)', (t) => (square(t - 312) ? 0.8 : -0.8)),
      trace('i(vio)', () => 0.2),
      trace('i(vbus)', () => -0.1),
      trace('i(vextra)', () => 0.3),
      ...Array.from({ length: 40 }, (_, i) =>
        trace('v(bit' + i + ')', (t) => {
          if (stuck && i === 1) return 0;
          const high = i < 32 ? Math.floor((t - delay) / 625) % 2 === 0 : square(t - phi);
          return high === (i % 2 === 0) ? 1.2 : 0;
        }),
      ),
    ],
  };
}
test('DQS sweep centers on feedback and re-drives selected phase with load', async () => {
  const jobs: SimulationJob[] = [];
  const r = await trainDDR(job, async (j) => {
    jobs.push(j);
    return fixture(j, 50);
  });
  assert.equal(r.status, 'PASS');
  assert.equal(r.selectedPs, 50);
  assert.equal(jobs.length, 14);
  assert.match(jobs.at(-1)!.netlist, /2410000362p/);
  assert.match(jobs.at(-1)!.netlist, /Iextra/);
  assert.equal(r.replay?.bad, 0);
});
test('DQS sweep rejects stale data, dead bit, load failure and cancellation', async () => {
  assert.equal((await trainDDR(job, async () => fixture(job))).status, 'UNKNOWN');
  assert.equal((await trainDDR(job, async (j) => fixture(j, 0, true))).status, 'FAIL');
  const replay = await trainDDR(job, async (j) => fixture(j, 0, j.netlist.includes('Iextra')));
  assert.equal(replay.status, 'FAIL');
  assert.ok(replay.replay?.bad);
  const ctrl = new AbortController();
  const r = await trainDDR(
    job,
    async (j) => {
      ctrl.abort();
      return fixture(j);
    },
    ctrl.signal,
  );
  assert.equal(r.status, 'UNKNOWN');
  assert.equal(r.taps.length, 0);
});
