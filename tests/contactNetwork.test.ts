// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { augmentContacts, contactBench } from '../ui/src/lib/contactNetwork.ts';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const part = (designator: string, displayName: string, ...nets: string[]): GraphSource => ({
  designator,
  displayName,
  pins: nets.map((net, i) => ({ number: String(i + 1), name: String(i + 1), net })),
});
const jobs = (parts: GraphSource[]) => {
  const g = buildUniversalGraph(parts);
  augmentContacts(g);
  const n = g.modules.length;
  augmentContacts(g);
  assert.equal(g.modules.length, n);
  return g.modules.flatMap((m) => contactBench(g, m));
};
const source = part('P', 'connector', 'X', 'GND'),
  peer = part('Q', 'connector', 'GND', 'Y');
const r = { ...part('arbitrary', 'resistor', 'X', 'Y'), value: '100Ω' };
test('wired connector pair solves both physical returns and series resistance with stable renamed ports', async () => {
  for (const p of [
    [source, r, peer],
    [peer, r, source],
  ]) {
    const queue = jobs(p);
    assert.equal(queue.length, 1);
    const j = queue[0];
    assert.equal(j.diagnostic, true);
    assert.deepEqual(new Set(j.refs), new Set(['P', 'Q', 'arbitrary']));
    const result = await simulate(j.netlist);
    assert.deepEqual(result.warnings, []);
    const current = result.traces.find((t) => t.name === j.probe)!.y.at(-1)!;
    assert.ok(Math.abs(current + 1 / 1100.2) < 1e-10);
  }
});
test('button release and press change voltage without shorting the supply', async () => {
  const key = part('S', 'push button', 'X', 'GND');
  const states = jobs([key, source]).filter((j) => j.refs.includes('S'));
  assert.equal(states.length, 2);
  const [released, pressed] = await Promise.all(
    states.map(async (j) => (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y.at(-1)!),
  );
  assert.ok(released > 0.9999 && pressed > 0 && pressed < 0.00001);
});
test('connector isolation and ambiguous contact maps suppress invented paths', () => {
  for (const bad of [
    part('S', 'push button', 'X', '', 'GND', ''),
    part('S', 'push button', 'X', 'GND', 'GND', 'GND'),
    part('S', 'push button', 'X', 'X'),
    { ...part('S', 'push button', 'X', 'GND'), fitted: false },
  ])
    assert.equal(jobs([bad, source]).length, 0);
  assert.equal(jobs([source, part('B', 'connector', 'X', 'AGND')]).length, 0);
  assert.equal(jobs([source, { ...peer, fitted: false }, r]).length, 0);
  assert.equal(jobs([source]).length, 0);
});
test('connector AC probe follows the actual capacitor impedance', async () => {
  const [j] = jobs([source, { ...part('filter', 'capacitor', 'X', 'GND'), value: '1uF' }]);
  assert.equal(j.mode, 'ac');
  const p = await simulate(j.netlist);
  const db = p.traces.find((t) => t.name === j.probe)!.y.at(-1)!;
  assert.ok(Math.abs(db + 20 * Math.log10(Math.hypot(0.1, 1 / (2 * Math.PI)))) < 1e-5);
});
