// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { solvePageSchematicNets } from '../src/collector/schematicNetSolver.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentOpenPorts, openPorts } from '../ui/src/lib/openPorts.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

function graph(gap = 0) {
  const result = solvePageSchematicNets(
    3,
    [
      {
        segments: [
          { startX: 0, startY: 0, endX: 10, endY: 0 },
          { startX: 10 + gap, startY: 0, endX: 20, endY: 0 },
        ],
        netNames: new Set(),
      },
    ],
    [
      { label: 'A', points: [{ x: 0, y: 0 }] },
      { label: 'B', points: [{ x: 20, y: 0 }] },
    ],
    ['J8', 'U9'].map((designator, i) => ({ designator, pinNumber: '1', pos: { x: i * 20, y: 0 } })),
  );
  const g = buildUniversalGraph(
    ['J8', 'U9'].map((designator, i) => ({
      designator,
      pins: [
        { number: '1', name: i ? 'L' : '1', net: '', localWire: result.localWires.get(i) },
        { number: '2', name: i ? 'N' : '2', net: 'return' },
      ],
    })),
  );
  g.parts[0].kind = 'Connector';
  g.parts[1].kind = 'AC-DC port';
  augmentOpenPorts(g);
  augmentOpenPorts(g);
  return g;
}
test('conflicting markers preserve a floating two-contact diagnostic without aliasing either net', async () => {
  const g = graph();
  const jobs = g.modules.flatMap((m) => openPorts(g, m));
  assert.equal(jobs.length, 2);
  assert.equal(g.parts[0].endpoints[0].node, '');
  assert.equal(g.parts[1].endpoints[0].node, '');
  for (const [i, j] of jobs.entries()) {
    assert.ok(j.diagnostic);
    assert.deepEqual(j.refs, ['J8']);
    const p = await simulate(j.netlist);
    const y = p.traces.find((t) => t.name === j.probe)!.y;
    assert.equal(y.length, 21);
    assert.ok(y.every((v, k) => Math.abs(v - p.x[k] / (i ? 3 : 1.02)) < 1e-10));
  }
});
test('disconnected segments, unpopulated load, different pages or extra return pins block diagnostic', () => {
  const g = graph(5);
  assert.equal(g.modules.flatMap((m) => openPorts(g, m)).length, 0);
  for (const change of ['fitted', 'return', 'page']) {
    const h = graph();
    if (change === 'fitted') h.parts[1].fitted = false;
    if (change === 'return') h.nets.find((n) => n.id === 'return')!.members.push('J9');
    if (change === 'page')
      Object.assign(h.parts[1].endpoints[0], {
        localWire: { page: 4, wire: 0, count: 2, labels: ['A', 'B'] },
      });
    assert.equal(h.modules.flatMap((m) => openPorts(h, m)).length, 0);
  }
});
