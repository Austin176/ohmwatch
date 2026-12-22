// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import type { UniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentCell, cellBench } from '../ui/src/lib/cellBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function fixture() {
  function item(id: string, kind: string, names: string[], nodes: string[], si?: number) {
    return {
      id,
      kind,
      nodes,
      si,
      fitted: true,
      issues: [],
      endpoints: names.map((name, i) => ({ name, number: String(i + 1), node: nodes[i] ?? '' })),
    };
  }
  const g = {
    nets: [
      { id: 'GND', ground: true },
      { id: 'BAT-', ground: true },
    ],
    modules: [],
    parts: [
      {
        ...item(
          'A',
          'Charger',
          Array.from({ length: 33 }, (_, i) => (i === 13 ? 'BAT' : i === 32 ? 'EPAD' : 'other')),
          Array.from({ length: 33 }, (_, i) => (i === 13 ? 'plus' : i === 32 ? 'GND' : '')),
        ),
        partNumber: 'IP5355_ABCC',
      },
      {
        ...item(
          'B',
          'Unknown',
          'VM VM VM VM GND VDD GND GND EP'.split(' '),
          'GND GND GND GND BAT- tap BAT- BAT- BAT-'.split(' '),
        ),
        partNumber: 'XB8886A',
        manufacturer: 'xysemi',
        footprint: 'SOIC-8-EP',
      },
      item('X', 'Polarized port', ['+', '-'], ['plus', 'BAT-']),
      item('Y', 'R', [], ['plus', 'tap'], 1000),
      item('Z', 'C', [], ['tap', 'BAT-'], 1e-7),
      item('T', 'C', [], ['plus', 'GND'], 110e-6),
    ],
  } as unknown as UniversalGraph;
  return g;
}
test('cell-side RC settles relative to the moving negative terminal, in both directions', async () => {
  const g = fixture();
  augmentCell(g);
  augmentCell(g);
  assert.equal(g.modules.length, 1);
  const js = cellBench(g, g.modules[0]);
  assert.equal(js.length, 2);
  for (const [i, j] of js.entries()) {
    const p = await simulate(j.netlist);
    const read = (name: string, t: number) =>
      p.traces.find((r) => r.name === name)!.y[p.x.findIndex((x) => x >= t * 1e-6)];
    const sign = i ? 1 : -1;
    assert.ok(Math.abs(read('v(neg)', 850) - sign * 0.00425) < 1e-6);
    assert.ok(Math.abs(read('v(filtered)', 850) - 3.7 - sign * 0.025) < 3e-5);
    assert.ok(Math.abs(read('v(filtered)', 200) - 3.7 - sign * 0.015) < 0.001);
    assert.ok(Math.abs(read('v(filtered)', 1750) - 3.7) < 1e-5);
  }
  g.parts[2].fitted = false;
  assert.throws(() => cellBench(g, g.modules[0]));
});
test('do not bridge pack return or take the wrong reference for the filter', () => {
  for (const i of [1, 2, 4]) {
    const g = fixture();
    if (i === 4) g.parts[i].nodes[1] = 'GND';
    else g.parts[i].endpoints.at(-1)!.node = 'GND';
    augmentCell(g);
    assert.equal(g.modules.length, 0);
  }
});
