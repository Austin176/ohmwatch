// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { augmentContactLoops, contactLoopBench } from '../ui/src/lib/contactBench.ts';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const part = (designator: string, displayName: string, ...nodes: string[]): GraphSource => ({
  designator,
  displayName,
  pins: nodes.map((net, i) => ({ name: String(i + 1), number: String(i + 1), net })),
});
const jobs = (...parts: GraphSource[]) => {
  const g = buildUniversalGraph(parts);
  augmentContactLoops(g);
  const n = g.modules.length;
  augmentContactLoops(g);
  assert.equal(g.modules.length, n);
  return g.modules.flatMap((m) => contactLoopBench(g, m));
};
test('floating breakout needs both real test pins and both contacts at a physical port', async () => {
  const x = part('A', 'connector', 'wire_a'),
    y = part('B', 'connector', 'wire_b'),
    q = part('Q', 'connector', 'wire_b', 'wire_a');
  for (const invalid of [
    [x, y],
    [x, q],
    [x, { ...y, fitted: false }, q],
    [x, y, part('Q', 'connector', 'wire_b', 'GND')],
  ])
    assert.equal(jobs(...invalid).length, 0);
  const [j] = jobs(x, y, q);
  assert.ok(j.diagnostic);
  assert.deepEqual(j.refs, ['A', 'B', 'Q']);
  assert.ok(!Object.values(j.nodes).includes('0'));
  const t = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!;
  assert.ok(Math.abs(t.y.at(-1)! + 0.1 / 1000.2) < 1e-11);
});
test('known tactile contact hypothesis is limited to the mapped two wires', async () => {
  const p = {
    ...part('KEY', 'push button', '', 'io', '', 'GND'),
    partNumber: 'TS665CJ',
    manufacturer: 'SHOU HAN',
  };
  const q = part('Q', 'connector', 'GND', 'io');
  assert.equal(jobs(p).length, 0);
  assert.equal(jobs({ ...p, manufacturer: 'other' }, q).length, 0);
  assert.equal(jobs({ ...p, ...part('KEY', 'push button', 'aux', 'io', '', 'GND') }, q).length, 0);
  const states = jobs(p, q);
  assert.equal(states.length, 2);
  const [a, b] = await Promise.all(
    states.map(async (j) => (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y.at(-1)!),
  );
  assert.ok(a > 0.99 && b < 1e-5);
});
