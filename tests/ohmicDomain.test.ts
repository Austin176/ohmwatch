// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { dcDomain, dcLimit } from '../ui/src/lib/ohmicDomain.ts';
import { yageo } from '../ui/src/lib/ohmicSpecs.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

test('Yageo branch domain enforces catalog power, nominal voltage, TCR and invalid points', () => {
  const p = 'RC0201FR-07100RL';
  assert.equal(dcLimit(p, -55, 0, 0).watts, 0.05);
  assert.equal(dcLimit(p, 70, 0, 0).watts, 0.05);
  assert.equal(dcLimit(p, 97.5, 0, 0).watts, 0.025);
  assert.equal(dcLimit(p, 125, 0, 0).volts, 0);
  assert.equal(dcLimit('RC0201FR-071ML', 25, 0, 0).volts, 25);
  assert.equal(dcLimit('RT0402BRD0710KL', 70, 0, 0).watts, 0.0625);
  assert.equal(dcLimit('RC0402FR-0710KL', 112.5, 0, 0).watts, 0.03125);
  assert.equal(dcLimit(p, 25, 1, -1).resistance, 101);
  assert.equal(dcLimit(p, -55, 0, 1).resistance, 98.4);
  for (const t of [-56, 125.1, Infinity, NaN]) assert.throws(() => dcLimit(p, t, 0, 0));
  assert.throws(() => dcLimit('unknown', 25, 0, 0));
  assert.throws(() => dcLimit(p, 25, 1.1, 0));
  assert.throws(() => dcLimit(p, 25, 0, NaN));
});

test('every supported resistor at derating vertices and both voltage extremes; reject tampered high-temperature results', async () => {
  for (const part of Object.keys(yageo)) {
    const dom = dcDomain(part, 1);
    const plot = await simulate(
      [
        'Thermal corners',
        'Vdrive src 0 0',
        ...dom.lines,
        '.temp 25',
        '.options filetype=ascii tnom=25',
        '.dc Vdrive -1 1 0.1',
        '.end',
        '',
      ].join('\n'),
    );
    const r = dom.verify(plot);
    assert.equal(r.checks, r.temperatures.length * 105);
    assert.ok(r.maxErrorA < 1e-10);
    assert.equal(r.tcrExtrapolated, !part.startsWith('RC0201'));
    plot.traces.find((t) => t.name === 'i(edom' + (r.checks / 21 - 1) + ')')!.y[20] = 1e-6;
    assert.throws(() => dom.verify(plot));
  }
});
