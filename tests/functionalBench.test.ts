// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph as graph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { augmentLogic, functionalBench } from '../ui/src/lib/functionalBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function part(designator: string, pins: Record<string, string>, partNumber?: string): GraphSource {
  return {
    designator,
    partNumber,
    pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
  };
}
const gate = {
  ...part('misc', { OE: 'x', A: 'a', GND: 'GND', Y: 'y', VCC: 'power' }, 'SN74LVC1G126DBVR'),
  manufacturer: 'TI',
  footprint: 'SOT-23-5',
};
function logic(p: GraphSource) {
  const g = graph([p]);
  augmentLogic(g);
  return g.modules.filter((m) => m.type === 'Logic gate').flatMap((m) => functionalBench(g, m, {}));
}
test('enabled output drives both states, disabled output follows pull in both directions', async () => {
  const jobs = logic({ ...gate, pins: [...gate.pins!].reverse() });
  assert.equal(jobs.length, 8);
  for (const [i, j] of jobs.entries()) {
    const plot = await simulate(j.netlist);
    assert.deepEqual(plot.warnings, []);
    const y = plot.traces.find((t) => t.name === j.probe)!.y[0];
    assert.ok(Math.abs(y - 3.3 * [0, 1, 0, 0, 0, 1, 1, 1][i]) < 0.01);
  }
});
test('refuse unsupported gate variants and ambiguous or shorted pins', () => {
  for (const change of [
    { partNumber: 'SN74LVC1G126DBVR-OTHER' },
    { manufacturer: 'Other' },
    { footprint: 'QFN' },
    { fitted: false },
    { pins: gate.pins!.map((e) => (e.name === 'Y' ? { ...e, net: 'GND' } : e)) },
    { pins: gate.pins!.map((e) => (e.name === 'OE' ? { ...e, number: '2' } : e)) },
  ])
    assert.equal(logic({ ...gate, ...change }).length, 0);
});
function matrix() {
  const parts = [part('host', { IO1: 'a', IO2: 'b', IO3: 'c', IO4: 'd', GND: 'GND' })];
  for (const row of ['a', 'b'])
    for (const col of ['c', 'd']) {
      const net = row + col;
      parts.push(
        part(
          net,
          { DIN: 'input' + net, DOUT: 'output' + net, GND: 'GND', '1VCC': 'power', IN: net, OUT: row },
          'KAILH key switch',
        ),
        {
          ...part('pair' + net, { A: col, K: net }, '1N4148W'),
          manufacturer: 'R+O',
          footprint: 'SOD-123',
          lcscId: 'C7420318',
        },
      );
    }
  return parts;
}
function keys(parts: GraphSource[]) {
  const g = graph(parts);
  return functionalBench(
    g,
    g.modules.find((m) => m.type === 'Digital chain' && m.refs[0] === 'ac')!,
    {},
  ).filter((j) => !j.diagnostic);
}
test('keyboard network solves all real switches and isolation diodes; reverse fault blocks assertion', async () => {
  const jobs = keys(matrix().reverse());
  assert.equal(jobs.length, 4);
  for (const [i, j] of jobs.entries()) {
    assert.equal(new Set(j.refs).size, 8);
    const p = await simulate(j.netlist);
    const y = p.traces.find((t) => t.name === j.probe)!.y[0];
    assert.ok(i % 2 ? y < 0.825 : y > 2.475);
  }
  const selected = jobs[1];
  const wrong = selected.netlist.replace('dkey0 col0 tap0', 'dkey0 tap0 col0');
  const p = await simulate(wrong);
  assert.ok(p.traces.find((t) => t.name === selected.probe)!.y[0] > 2.475);
});
test('keyboard matrix refuses partial branches, unmatched packages and other loads', () => {
  const ps = matrix();
  assert.equal(keys(ps.slice(0, -1)).length, 0);
  assert.equal(
    keys(ps.map((p) => (p.designator === 'pairbd' ? { ...p, manufacturer: 'Other' } : p))).length,
    0,
  );
  assert.equal(keys([...ps, part('other', { A: 'a', K: 'c' })]).length, 0);
});

