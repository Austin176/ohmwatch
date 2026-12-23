// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { powerBench } from '../ui/src/lib/powerBench.ts';
import { buildUniversalGraph as graph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const chip = (designator: string, pins: Record<string, string>, displayName = '') => ({
  designator,
  displayName,
  pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
});
const two = (id: string, a: string, b: string, value: string) => ({ ...chip(id, { '1': a, '2': b }), value });
const primary = chip('primary', { VIN: 'supply', GND: 'return', SW: 'sw', EN: 'supply' });
const passives = [
  two('coil', 'sw', 'rail', '3uH'),
  two('input', 'supply', 'return', '1uF'),
  two('shared', 'rail', 'return', '10uF'),
];
const secondary = chip('secondary', { IN: 'rail', OUT: 'load', GND: 'return' }, 'Load switch');
test('average buck and switch cascade reflects current and deduplicates shared capacitance', async () => {
  const g = graph([primary, ...passives, secondary]);
  const m = g.modules.find((m) => m.type === 'Load switch')!;
  const jobs = powerBench(g, m, { voltage: 8, loadOhms: 40 });
  assert.deepEqual(
    jobs.map((j) => j.mode),
    ['op', 'ac', 'tran'],
  );
  for (const j of jobs) {
    assert.equal(j.refs.filter((id) => id === 'shared').length, 1);
    assert.match(j.assumption, /UNKNOWN/);
    const plot = await simulate(j.netlist);
    assert.deepEqual(plot.warnings, []);
    const t = plot.traces.find((t) => t.name === j.probe)!;
    if (j.mode === 'op') {
      assert.ok(Math.abs(t.y[0] - 4) < 1e-6);
      assert.ok(Math.abs(plot.traces.find((t) => t.name === 'i(vdrive)')!.y[0] + 0.05) < 1e-7);
    }
    if (j.mode === 'tran') assert.ok(Math.min(...t.y) < 3.99);
  }
});
test('average boost input current agrees with lossless power balance', async () => {
  const g = graph([
    chip('p', { VIN: 'supply', GND: 'return', OUT: 'rail', SW: 'sw' }),
    two('l', 'sw', 'supply', '1uH'),
    ...passives.slice(1),
  ]);
  const m = g.modules.find((m) => m.type === 'Boost')!;
  const job = powerBench(g, m, { voltage: 3, loadOhms: 60 })[0];
  const plot = await simulate(job.netlist);
  assert.ok(Math.abs(plot.traces.find((t) => t.name === job.probe)!.y[0] - 6) < 1e-6);
  assert.ok(Math.abs(plot.traces.find((t) => t.name === 'i(vdrive)')!.y[0] + 0.2) < 1e-7);
});
test('power bench rejects open enable, missing output bypass, and competing sources', () => {
  for (const [parts, pattern] of [
    [[chip('p', { VIN: 'supply', GND: 'return', SW: 'sw', EN: '' }), ...passives, secondary], /使能/],
    [[primary, ...passives.slice(0, -1), secondary], /输出电容/],
    [
      [
        primary,
        ...passives,
        secondary,
        chip('secondDriver', { IN: 'alt', GND: 'return', OUT: 'rail' }, 'LDO'),
      ],
      /多源/,
    ],
  ] as const) {
    const g = graph([...parts]);
    assert.throws(
      () =>
        powerBench(
          g,
          g.modules.find((m) => m.type === 'Load switch')!,
        ),
      pattern,
    );
  }
});
