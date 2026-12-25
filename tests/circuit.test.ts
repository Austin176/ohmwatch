// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisNumbers, deck, passive } from '../ui/src/lib/spice.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { parseCapacitanceUf, parseResistanceOhms } from '../src/analyzer/netParsers.ts';

const rc = 'V1 in 0 AC 1 PULSE(0 5 0 1n 1n 10m 20m)\nR1 in out 1k\nC1 out 0 1u';
const divider = 'V1 in 0 5\nR1 in out 1k\nR2 out 0 1k';

test('ngspice divider voltage, branch current and DC sweep', async () => {
  const op = await simulate(deck(divider, 'op', ''));
  assert.equal(op.traces.find((t) => t.name === 'v(out)')?.y[0], 2.5);
  assert.equal(op.traces.find((t) => t.name === 'i(v1)')?.y[0], -0.0025);
  const dc = await simulate(deck(divider, 'dc', 'V1 0 4 1'));
  assert.deepEqual(dc.traces.find((t) => t.name === 'v(out)')?.y, [0, 0.5, 1, 1.5, 2]);
});

test('RC response at one time constant and cutoff frequency', async () => {
  const r = await simulate(deck(rc, 'tran', '1u 2m'));
  const i = r.x.findIndex((t) => t >= 0.001);
  assert.ok(Math.abs(r.traces.find((t) => t.name === 'v(out)')!.y[i] - 5 * (1 - Math.exp(-1))) < 0.003);
  const ac = await simulate(deck(rc, 'ac', '10 159.154943 1591.54943'));
  assert.ok(Math.abs(ac.traces.find((t) => t.name === 'v(out)')!.y[0] + 3.0103) < 0.001);
  assert.ok(Math.abs(ac.traces.find((t) => t.name === '∠v(out)')!.y[0] + 45) < 0.001);
});

test('local passives are normalized and unsafe lines or invalid sweeps rejected', () => {
  const pins = ['IN', 'GND'].map((net, i) => ({ net, name: '', number: String(i + 1) }));
  assert.equal(passive({ designator: 'R1', value: '2MΩ', pins }), 'R1 IN 0 2Meg');
  assert.equal(passive({ designator: 'C1', value: '10µF', pins }), 'C1 IN 0 10u');
  assert.equal(passive({ designator: 'D1', pins }), undefined);
  assert.throws(() => deck(divider + '\n.control\nshell echo\n.endc', 'op', ''));
  assert.throws(() => deck(divider, 'tran', '1n 1'));
  assert.throws(() => deck(divider, 'dc', 'V1 5 0 1'));
});

test('EDA value fields agree across the audit, graph and SPICE import', () => {
  const pins = ['IN', 'GND'].map((net, i) => ({ net, name: '', number: String(i + 1) }));
  for (const [designator, value, expected] of [
    ['R1', 'R010', .01], ['R2', '60R4Ω', 60.4], ['R3', '4.7 kΩ ±1%', 4700],
    ['R4', '1MΩ', 1e6], ['R5', '50 mOhm', .05], ['R6', '2.2千欧', 2200],
    ['C1', '104', 100e-9], ['C2', '4.7 µF / 16V', 4.7e-6], ['C3', '2μ2F', 2.2e-6],
    ['C4', '4,7nF', 4.7e-9], ['C5', '４７ｐＦ', 47e-12], ['L1', '4u7H', 4.7e-6],
    ['L2', '10 微亨', 10e-6], ['C6', '100NF ±10% 50V', 1e-7], ['C7', '104F', 104],
  ] as const) {
    const p = { designator, uniqueId: designator, value, partNumber: '', displayName: '', pins };
    const near = (n?: number | null) => assert.ok(n != null && Math.abs(n / expected - 1) < 1e-10, value + ' = ' + n);
    near(buildUniversalGraph([p]).parts[0].si);
    const line = passive(p);
    assert.ok(line, value);
    near(analysisNumbers([line.split(' ').at(-1)!])[0]);
    if (designator.startsWith('R')) near(parseResistanceOhms(p));
    if (designator.startsWith('C')) near(parseCapacitanceUf(p)! * 1e-6);
  }
  for (const value of ['10uF/1uF', '1~10uF', '10uF 1uF', '10uF DNP', '10uF\n.end', '10mA', 'C104', '109', '10kΩ', '10', '4k7', '1,000nF']) {
    const p = { designator: 'C1', value, pins };
    assert.equal(passive(p), undefined, value);
    assert.equal(buildUniversalGraph([p]).parts[0].si, undefined, value);
    if (!value.includes('DNP'))
      assert.equal(parseCapacitanceUf({ ...p, uniqueId: 'c', partNumber: '', displayName: '' }), null, value);
  }
  assert.equal(parseResistanceOhms({ designator: 'R1', value: '1k/2k', displayName: '1k', partNumber: '', uniqueId: 'r', pins }), null);
  assert.equal(buildUniversalGraph([{ designator: 'feed', value: '2 kΩ ±1%', pins }]).parts[0].si, 2000);
});

test('an imported 104 capacitor and 10k resistor reach one time constant at 1 ms', async () => {
  const cap = passive({ designator: 'C1', value: '104',
    pins: ['out', 'GND'].map((net, i) => ({ net, name: '', number: String(i + 1) })) });
  const plot = await simulate(deck('V1 in 0 PULSE(0 5 0 1n 1n 10m 20m)\nR1 in out 10k\n' + cap, 'tran', '1u 2m'));
  const i = plot.x.findIndex(t => t >= .001);
  assert.ok(Math.abs(plot.traces.find(t => t.name === 'v(out)')!.y[i] - 5 * (1 - Math.exp(-1))) < .003);
});

test('missing diode model reports the solver error', () => {
  // The Node build of Emscripten sets process.exitCode on solver errors.
  const input = deck('V1 in 0 5\nD1 in 0 Missing', 'op', '');
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { simulate } from './ui/src/lib/spiceEngine.ts';
    await simulate(${JSON.stringify(input)}).catch(e => console.error(e.message));
  `,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /can't find model 'missing'/i);
});
