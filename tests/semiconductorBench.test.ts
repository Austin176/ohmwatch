// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { semiconductorBench } from '../ui/src/lib/semiconductorBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { deviceJob, modelKey } from '../ui/src/lib/boardModels.ts';
const part = (
  designator: string,
  displayName: string,
  pins: Record<string, string>,
  value = '',
): GraphSource => ({
  designator,
  displayName,
  value,
  pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
});
const resistor = (a: string, b: string) => part('series', 'resistor', { first: a, second: b }, '330Ω');
test('series LED and ground-referenced diode give asymmetric forward and reverse current', async () => {
  for (const circuit of [
    [part('lamp', 'LED', { K: 'GND', A: 'y' }), resistor('v', 'y')],
    [part('lamp', 'LED', { K: 'y', A: 'v' }), resistor('y', 'GND')],
    [part('junction', 'diode', { A: 'v', K: 'GND' })],
  ]) {
    const g = buildUniversalGraph(circuit);
    const jobs = g.modules.flatMap((m) => semiconductorBench(g, m));
    assert.ok(jobs.length);
    const j = jobs[0];
    assert.match(j.assumption, /假设/);
    if (circuit.length === 2) {
      assert.ok(j.refs.includes('series'));
      assert.match(j.netlist, / 330\n/);
    }
    const result = await simulate(j.netlist);
    const y = result.traces.find((t) => t.name === j.probe)!.y;
    assert.ok(Math.abs(y[0]) < 1e-8 && y.at(-1)! < -1e-5);
    assert.deepEqual(result.warnings, []);
  }
});
test('isolated NPN, NMOS and PMOS transfer and PWM tests exercise both states', async () => {
  for (const kind of ['NPN', 'NMOS', 'PMOS']) {
    const q = part(
      'transistor',
      kind,
      kind === 'NPN' ? { E: 'GND', B: 'b', C: 'o' } : { G: 'b', D: 'o', S: 'GND' },
    );
    const g = buildUniversalGraph([q, resistor('v', 'o')]);
    const jobs = g.modules.flatMap((m) => semiconductorBench(g, m));
    assert.equal(jobs.length, 2);
    for (const j of jobs) {
      const result = await simulate(j.netlist);
      assert.deepEqual(result.warnings, []);
      const y = result.traces.find((t) => t.name === j.probe)!.y.map(Math.abs);
      assert.ok(Math.max(...y) > 4.99 && Math.min(...y) < 1);
    }
  }
});
test('only exact numeric discrete card with role-ordered pins may supersede hypothesis', async () => {
  const diode = { ...part('x', 'diode', { K: 'GND', A: 'v' }), partNumber: 'TEST', footprint: 'SOD' };
  const g = buildUniversalGraph([diode]);
  const key = modelKey(deviceJob(g.parts[0]));
  const lib = (pins: string) => ({
    [key]: {
      tested: 'SPICE' as const,
      note: 'DC',
      archive: 'https://example.invalid',
      archiveHash: 'a'.repeat(64),
      definition: [
        '.subckt TEST ' + pins,
        'D1 ' + pins + ' dev',
        '.model dev D (IS=1e-12 N=1.2)',
        '.ends',
      ].join('\n'),
    },
  });
  assert.throws(() => semiconductorBench(g, g.modules[0], { library: lib('1 2') }), /物理脚序/);
  const [j] = semiconductorBench(g, g.modules[0], { library: lib('2 1') });
  assert.match(j.netlist, /IS=1e-12/);
  assert.deepEqual((await simulate(j.netlist)).warnings, []);
});
test('ambiguous channel type, conflicting source/drain, disconnected diode and controllers are not generic models', () => {
  for (const q of [
    part('q', 'unknown', { G: 'g', D: 'y', S: 'GND' }),
    part('q', 'NMOS', { G: 'g', D: 'GND', S: 'GND' }),
    part('x', 'diode', { A: 'a', K: 'b' }),
    part('ctrl', 'controller', { ANODE: 'a', CATHODE: 'GND', EN: 'x' }),
  ]) {
    const g = buildUniversalGraph([q]);
    assert.deepEqual(
      g.modules.flatMap((m) => semiconductorBench(g, m)),
      [],
    );
  }
});
test('rectifying polarity drives anode and measures the cathode load', async () => {
  const g = buildUniversalGraph([
    part('source', '', { AC: 'ac', GND: 'GND' }),
    part('rect', 'diode', { K: 'out', A: 'ac' }),
    resistor('out', 'GND'),
  ]);
  const m = g.modules.find((t) => t.type === 'Rectifier')!;
  const job = semiconductorBench(g, m).find((j) => j.mode === 'tran')!;
  const y = (await simulate(job.netlist)).traces.find((t) => t.name === job.probe)!.y;
  assert.ok(Math.min(...y) > -1e-5 && Math.max(...y) > 0.1);
});
