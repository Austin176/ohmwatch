// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation, coverage, solveJob, type SimulationJob } from '../ui/src/lib/universalSimulation.ts';
import { qualifyModels } from '../ui/src/lib/modelProof.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

function resistor(designator: string, a: string, b: string): GraphSource {
  return {
    designator,
    value: '100Ω',
    partNumber: 'RC0201FR-07100RL',
    manufacturer: 'YAGEO',
    footprint: '0201',
    pins: [a, b].map((net, k) => ({ net, name: String(k + 1), number: String(k + 1) })),
  };
}
const solve = (job: SimulationJob) => simulate(job.netlist);
async function fixture(parts: GraphSource[], voltage = 2) {
  const g = buildUniversalGraph(parts);
  const plan = planSimulation(g, { voltage });
  const runs = [];
  for (const job of plan.jobs) runs.push({ job, plot: await solve(job) });
  return { g, plan, runs };
}
const divider = () => [resistor('R1', 'vin', 'mid'), resistor('R2', 'mid', 'GND')];

test('matched resistor pair shares temperature sweeps but needs two measured branches', async () => {
  const { g, plan, runs } = await fixture(divider());
  const trials: string[] = [];
  const proof = await qualifyModels(g, plan, runs, (job) => {
    trials.push(job.netlist.match(/\.temp (\S+)/)![1]);
    return solve(job);
  });
  assert.deepEqual(trials.sort(), ['-40', '25', '70']);
  assert.deepEqual(
    proof.map((p) => p.status),
    ['PASS', 'PASS'],
  );
  assert.ok(proof.every((p) => p.checks >= 315 && p.hash?.length === 64));
  assert.equal(coverage(g, plan, plan.jobs, runs.length, proof).完整功能模型.n, 2);
  assert.equal(coverage(g, plan, [], 0, proof).完整功能模型.n, 0);
  assert.deepEqual(await qualifyModels(g, plan, runs, solve, AbortSignal.abort()), []);
  assert.equal(coverage(g, plan, plan.jobs, runs.length, structuredClone(proof)).完整功能模型.n, 0);
  assert.equal(coverage(structuredClone(g), plan, plan.jobs, runs.length, proof).完整功能模型.n, 0);
  assert.equal(coverage(g, plan, plan.jobs.slice(1), runs.length, proof).完整功能模型.n, 0);
  const original = plan.jobs[0].netlist;
  plan.jobs[0].netlist = original.replace(' 100', ' 101');
  assert.equal(coverage(g, plan, plan.jobs, runs.length, proof).完整功能模型.n, 0);
  plan.jobs[0].netlist = original;
  const dc = runs.find((r) => r.job.mode === 'dc')!;
  dc.plot.traces.find((t) => t.name === 'i(@r1[i])')!.y[10] *= -1;
  assert.deepEqual(
    (await qualifyModels(g, plan, runs, solve)).map((p) => p.status),
    ['FAIL', 'PASS'],
  );
});

test('library package with opaque EDA id and independent conductance substitution', async () => {
  const parts = divider();
  parts[0].footprint = 'a'.repeat(32);
  parts[0].libraryFootprint = 'R0201';
  const { g, plan, runs } = await fixture(parts);
  assert.equal((await qualifyModels(g, plan, runs, solve))[0].status, 'PASS');
  const alt = await qualifyModels(g, plan, runs, async (j) => {
    const plot = await solve(j);
    plot.traces.find((t) => t.name === 'i(valt3)')!.y[2] *= 0.99;
    return plot;
  });
  assert.equal(alt[0].status, 'FAIL');
});

test('reject nameplate mismatch, over-power and a single corrupt temperature corner', async () => {
  const parts = divider();
  parts[1].manufacturer = 'Other';
  const { g, plan, runs } = await fixture(parts);
  const results = await qualifyModels(g, plan, runs, async (job) => {
    const plot = await solve(job);
    if (job.netlist.includes('.temp -40')) plot.traces.find((t) => t.name === 'i(vs4)')!.y[20] *= 1.001;
    return plot;
  });
  assert.deepEqual(
    results.map((p) => p.status),
    ['FAIL', 'UNKNOWN'],
  );
  const hot = await fixture(divider(), 5);
  assert.deepEqual(
    (await qualifyModels(hot.g, hot.plan, hot.runs, solve)).map((p) => p.status),
    ['FAIL', 'FAIL'],
  );
});

for (const and of [true, false]) {
  const partNumber = and ? 'SN74LVC1G08DBVR' : 'SN74LVC1G126DBVR';
  test(partNumber + ' requires every static vector and both edges under load', async () => {
    const { g, plan, runs } = await fixture(
      [
        {
          designator: 'U1',
          partNumber,
          manufacturer: 'TI',
          footprint: 'SOT-23-5',
          pins: (and ? ['A', 'B', 'GND', 'Y', 'VCC'] : ['OE', 'A', 'GND', 'Y', 'VCC']).map((name, i) => ({
            name,
            number: String(i + 1),
            net: name,
          })),
        },
        { ...resistor('R1', 'A', 'GND'), value: '10kΩ', partNumber: undefined },
      ],
      3.3,
    );
    const gate = (await qualifyModels(g, plan, runs, solve)).find((p) => p.ref === 'U1');
    assert.equal(gate?.status, 'PASS', JSON.stringify(gate));
    assert.equal(gate.cases.length, 6);
    const timeout = await qualifyModels(g, plan, runs, async () => { throw Error('timeout'); });
    assert.equal(timeout.find(p => p.ref === 'U1')?.status, 'UNKNOWN');
    const incomplete = runs.filter((r) => r.job !== runs.find((x) => x.job.refs.includes('U1'))!.job);
    assert.equal((await qualifyModels(g, plan, incomplete, solve))[0].status, 'UNKNOWN');
    const fault = await qualifyModels(g, plan, runs, async (job) => {
      const plot = await solve(job);
      const y = plot.traces.find((t) => t.name === 'v(out0)')!.y;
      // Delay only the falling transition while preserving settled outputs.
      plot.x.forEach((t, i) => {
        if (t >= 120e-9 && t <= 126e-9) y[i] = 3;
      });
      return plot;
    });
    assert.equal(fault[0].status, 'FAIL');
    assert.match(fault[0].reason, /传播延迟/);
  });
}

test('solver rejection, missing thresholds and design budgets stay distinct from rating violations', async () => {
  const { g, plan, runs } = await fixture(divider());
  const rejected = await qualifyModels(g, plan, runs, async () => { throw Error('timeout'); });
  assert.ok(rejected.length && rejected.every(r => r.status === 'UNKNOWN'));
  const failed = await qualifyModels(g, plan, runs.map(r => ({ job: r.job, error: 'worker crashed' })), solve);
  assert.equal(failed[0].status, 'UNKNOWN');
  const budget = (R1: number) => qualifyModels(g, plan, runs.map(r => ({ ...r, powerBudgetW: { R1 } })), solve);
  assert.equal((await budget(NaN))[0].status, 'UNKNOWN');
  assert.deepEqual((await budget(0.001)).map(r => r.status), ['RISK', 'PASS']);
});

test('only complete transient probes count as converged attempts', async () => {
  const { g, plan } = await fixture(divider());
  const job: SimulationJob = { ...plan.jobs[0], mode: 'tran', netlist: '.tran 1n 2u 1u', assumption: 'RC test' };
  plan.jobs = [job];
  let end = 1.9e-6;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  class WorkerStub {
    onmessage!: (e: unknown) => void;
    terminate() {}
    postMessage() {
      this.onmessage({ data: { plot: { x: [1e-6, end], traces: [{ name: job.probe, y: [1, 2] }] } } });
    }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerStub });
  try {
    await assert.rejects(solveJob(job), /瞬态波形不完整.*RC test/);
    end = 2e-6;
    const successful = [await solveJob(job).then(() => job)];
    assert.deepEqual(coverage(g, plan, successful, 2).工况收敛, { n: 1, d: 2 });
    job.netlist = '.tran 1e-9 2e-6';
    await solveJob(job);
    end = NaN;
    await assert.rejects(solveJob(job), /瞬态波形不完整/);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});
