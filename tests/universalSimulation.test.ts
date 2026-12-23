// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation, coverage, solveJob } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { deviceJob, modelKey } from '../ui/src/lib/boardModels.ts';

function part(designator: string, value: string, ...nodes: string[]): GraphSource {
  return { designator, value, pins: nodes.map((net, i) => ({ number: String(i + 1), net, name: '' })) };
}
const input = 'in\n.end',
  out = '__proto__',
  gnd = 'AGND';
const upper = part('anything', '2kΩ', input, out);
const lower = part('constructor', '1kΩ', out, gnd);
const cap = part('cap', '1µF', out, gnd);
function close(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) <= Math.abs(expected) * 0.01, actual + ' versus ' + expected);
}
test('automatic isolated divider, DC scan, load sensitivity and unique participation', async () => {
  const graph = buildUniversalGraph([upper, lower, part('unknown', '?', 'a', 'b')]);
  const plan = planSimulation(graph, { voltage: 3 });
  assert.equal(plan.jobs.length, 2);
  assert.equal(plan.models.at(-1)?.scope, 'none');
  for (const j of plan.jobs) {
    assert.ok(!j.netlist.includes(input));
    const plot = await simulate(j.netlist);
    close(plot.traces.find((t) => t.name === j.probe)!.y.at(-1)!, 1);
  }
  const counts = coverage(graph, plan, plan.jobs, 2);
  assert.deepEqual(counts['实际求解涉及元件'], { n: 2, d: 3 });
  assert.deepEqual(counts['完整功能模型'], { n: 0, d: 3 });
  const loaded = planSimulation(graph, { voltage: 3, loadOhms: 1000 }).jobs[0];
  close((await simulate(loaded.netlist)).traces.find((t) => t.name === loaded.probe)!.y[0], 0.6);
  await assert.rejects(solveJob(loaded, AbortSignal.abort()), { name: 'AbortError' });
});
for (const high of [false, true]) {
  test('automatic RC ' + (high ? 'high' : 'low') + ' pass transfer and pulse', async () => {
    const graph = buildUniversalGraph(high ? [part('cap', '1uF', input, out), lower] : [upper, cap]);
    const tau = high ? 0.001 : 0.002;
    const plan = planSimulation(graph);
    for (const mode of ['tran', 'ac']) {
      const job = plan.jobs.find((j) => j.mode === mode && j.refs.length === 2)!;
      const plot = await simulate(job.netlist);
      const y = plot.traces.find((t) => t.name === job.probe)!.y;
      if (mode === 'tran') {
        const i = plot.x.findIndex((t) => t >= tau);
        const decay = Math.exp(-plot.x[i] / tau);
        close(y[i], high ? decay : 1 - decay);
        const k = plot.x.findIndex((t) => t >= 7 * tau);
        close(y[k], (high ? -1 : 1) * Math.exp(6 - plot.x[k] / tau));
      } else {
        plot.x.forEach((f, i) => {
          const w = 2 * Math.PI * f * tau;
          close(10 ** (y[i] / 20), (high ? w : 1) / Math.hypot(1, w));
        });
      }
    }
  });
}
test('AC decoupling current and RLC resonance transfer from physical SI values', async () => {
  const graph = buildUniversalGraph([part('rx', '10Ω', input, 'mid'), part('y', '1mH', 'mid', out), cap]);
  const plan = planSimulation(graph);
  for (const type of ['RLC', 'Decoupling', 'LC']) {
    const id = graph.modules.find((m) => m.type === type)!.id;
    const j = plan.jobs.find((j) => j.moduleId === id)!;
    const plot = await simulate(j.netlist);
    const y = plot.traces.find((t) => t.name === j.probe)!.y;
    plot.x.forEach((f, i) => {
      const w = 2 * Math.PI * f;
      close(
        10 ** (y[i] / 20),
        type === 'Decoupling' ? w * 1e-6 : 1 / Math.hypot(1 - w * w * 1e-9, type === 'RLC' ? w * 1e-5 : 0),
      );
    });
  }
});
test('invalid topology, missing reference, source conflict and floating node are blocked', () => {
  for (const [fault, re] of [
    ['repeat', /重复/],
    ['missing', /参考地/],
    ['short', /短路/],
    ['floating', /浮空/],
    ['wrong', /参考地冲突/],
  ] as const) {
    const graph = buildUniversalGraph([
      upper,
      lower,
      part('extra', '1uF', 'a', 'b'),
      part('other', '10Ω', 'c', 'PGND'),
    ]);
    const m = graph.modules.find((x) => x.type === 'Divider')!;
    if (fault === 'repeat') m.refs.push(m.refs[0]);
    if (fault === 'missing') m.ground = undefined;
    if (fault === 'short') m.inputs = [gnd];
    if (fault === 'floating') m.refs.push('extra');
    if (fault === 'wrong') m.refs.push('other');
    const plan = planSimulation(graph);
    assert.ok(!plan.jobs.some((j) => j.moduleId === m.id));
    assert.match(plan.skipped.find((s) => s.moduleId === m.id)!.reason, re);
  }
});
test('cached definitions are candidates only and require matching package and pins', () => {
  const p = { ...part('X', '?', input, out), partNumber: 'DEMO', footprint: 'A' };
  const library = {
    [modelKey(deviceJob(p))]: {
      tested: 'SPICE' as const,
      note: 'op only',
      definition: '.invalid',
      archive: 'https://example.invalid',
      archiveHash: 'a'.repeat(64),
    },
  };
  for (const q of [
    p,
    { ...p, footprint: 'B' },
    { ...p, partNumber: 'OTHER' },
    { ...p, pins: p.pins!.map((pin) => ({ ...pin, number: '1' })) },
  ]) {
    const plan = planSimulation(buildUniversalGraph([q]), { library });
    assert.equal(plan.models[0].scope, q === p ? 'vendor-candidate' : 'none');
    assert.equal(plan.jobs.length, 0);
  }
});
