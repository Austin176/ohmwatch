// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { augmentExtra, extraBench } from '../ui/src/lib/extraDevices.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function jobs(
  partNumber: string,
  manufacturer: string,
  footprint: string,
  nets: string[],
  names = ['1', '2', '3'],
) {
  const g = buildUniversalGraph([
    {
      designator: 'X',
      displayName: partNumber,
      partNumber,
      manufacturer,
      footprint,
      pins: nets.map((net, i) => ({ number: String(i + 1), name: names[i], net })),
    },
  ]);
  augmentExtra(g);
  return g.modules.flatMap((m) => extraBench(g, m));
}
test('forward curves retain polarity and use only connected junctions', async () => {
  for (const [j, expected] of [
    [jobs('BAT54SW,115', 'Nexperia', 'SOT-323', ['GND', '', 'net'])[0], -0.8],
    [jobs('SS54', 'HXY MOSFET', 'SMB', ['K', 'A'])[0], -0.55],
    [jobs('LED_0603-R', '', '0603', ['net', 'GND'], ['A', 'C'])[0], 2],
  ] as const) {
    assert.ok(j.diagnostic);
    assert.equal(Object.keys(j.nodes).length, 2);
    const y = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y;
    assert.ok(Math.abs(y.at(-1)! - expected) < 1e-5);
  }
  for (const nets of [
    ['GND', 'net', ''],
    ['GND', 'net', 'mid'],
    ['GND', '', 'GND'],
  ])
    assert.equal(jobs('BAT54SW,115', 'Nexperia', 'SOT-323', nets).length, 0);
});
test('intact fuse sensitivity obeys the two assumed resistances', async () => {
  const cases = jobs('SBT2410 T7A 250V', 'CHEVRON', 'SMD', ['a', 'b']);
  assert.equal(cases.length, 2);
  for (const [i, j] of cases.entries()) {
    const y = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y;
    assert.ok(Math.abs(y.at(-1)! - [0.07, 0.35][i]) < 1e-6);
  }
  assert.equal(jobs('SBT2410 T7A 250V', 'CHEVRON', 'SMD', ['a', '']).length, 0);
});
test('crossed transistor pair only sinks opposite outputs for unequal controls', async () => {
  const [j] = jobs(
    'UMH3N',
    'CJ',
    'SC-70-6(SOT-363)',
    ['a', 'b', 'y', 'b', 'a', 'x'],
    ['E', 'B', 'C', 'E', 'B', 'C'],
  );
  const p = await simulate(j.netlist);
  const sample = (n: string) =>
    [5, 15, 25, 35].map(
      (t) => p.traces.find((r) => r.name === n)!.y[p.x.findIndex((x) => x >= t * 1e-6)] > 2,
    );
  assert.deepEqual(sample('v(ca)'), [true, true, false, true]);
  assert.deepEqual(sample('v(cb)'), [true, false, true, true]);
});
test('quadrature contacts reverse phase order and independently operate push switch', async () => {
  const cases = jobs(
    'EC1106S',
    '',
    'EC1106S',
    ['x', 'GND', 'y', 'GND', 'z', '', ''],
    ['A', 'C', 'B', 'E', 'D', 'EP', 'EP'],
  );
  assert.equal(cases.length, 2);
  for (const [i, j] of cases.entries()) {
    const p = await simulate(j.netlist);
    const sample = (n: string) =>
      [0.5, 1.5, 2.5, 3.5, 4.25, 5]
        .map((t) => Number(p.traces.find((r) => r.name === n)!.y[p.x.findIndex((x) => x >= t * 1e-3)] > 2))
        .join('');
    assert.equal(sample('v(a)'), i ? '110011' : '100111');
    assert.equal(sample('v(b)'), i ? '100111' : '110011');
    assert.equal(sample('v(key)'), '111110');
  }
});
test('DPDT throws are mutually exclusive and respect unconnected contacts', async () => {
  const pair = jobs(
    'MSS22D18G2 125',
    'SHOU HAN',
    '插件',
    ['x', 'y', '', '', 'a', 'b'],
    ['1', '2', '3', '4', '5', '6'],
  );
  assert.equal(pair.length, 2);
  for (const [i, j] of pair.entries()) {
    const p = await simulate(j.netlist);
    assert.equal(p.traces.find((t) => t.name === 'v(out1)')!.y[0] > 0.9, i === 0);
    assert.equal(p.traces.find((t) => t.name === 'v(out2)')!.y[0] > 0.9, i === 1);
  }
});
