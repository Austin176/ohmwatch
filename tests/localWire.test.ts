// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { solvePageSchematicNets } from '../src/collector/schematicNetSolver.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentLocalWire } from '../ui/src/lib/localWire.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

function solve(split = false, single = false) {
  const pins = [0, 20]
    .slice(0, single ? 1 : 2)
    .map((x, i) => ({ designator: 'R' + i, pinNumber: '1', pos: { x, y: 0 } }));
  const wire = {
    segments: [
      { startX: 0, startY: 0, endX: 10, endY: 0 },
      ...(single ? [] : [{ startX: split ? 14 : 10, startY: 0, endX: 20, endY: 0 }]),
    ],
    netNames: new Set(single ? [] : ['sig', 'other']),
  };
  return solvePageSchematicNets(2, [wire], [], pins);
}
test('keep conflicting labels unresolved but allow strictly connected series fragment in isolation', async () => {
  const r = solve();
  assert.deepEqual(r.pinNets, ['', '']);
  assert.equal(r.conflictingNetLabelCount, 1);
  assert.equal(r.uncertainPinIndices.length, 2);
  assert.equal(solve(true).localWires.size, 0);
  const pair = ['A', 'B'].map((net, i) => ({
    designator: 'R' + i,
    value: i ? '20k' : '10k',
    pins: [
      { number: '1', name: '1', net: '', localWire: r.localWires.get(i) },
      { number: '2', name: '2', net },
    ],
  }));
  const g = buildUniversalGraph(pair);
  augmentLocalWire(g);
  const jobs = planSimulation(g).jobs.filter((j) => j.scenario?.includes('隔离线段'));
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].diagnostic);
  const p = await simulate(jobs[0].netlist);
  assert.ok(Math.abs(p.traces.find((t) => t.name === 'v(mid)')!.y.at(-1)! - 1 / 15) < 1e-8);
  assert.ok(
    !buildUniversalGraph([pair[0], { ...pair[1], fitted: false }]).modules.some(
      (m) => m.type === 'Isolated wire fragment',
    ),
  );
});
test('a single drawn stub alone implies neither a resolved net nor an external probe', () => {
  const result = solve(false, true);
  assert.deepEqual(result.pinNets, ['']);
  assert.equal(result.localWires.size, 1);
  const parts = [
    {
      designator: 'R1',
      value: '1k',
      pins: [
        { number: '1', name: '1', net: '', localWire: result.localWires.get(0) },
        { name: '2', number: '2', net: 'X' },
      ],
    },
  ];
  const g = buildUniversalGraph(parts);
  assert.ok(!g.modules.some((m) => m.type === 'Isolated wire fragment'));
});
