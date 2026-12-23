// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deck, passive } from '../ui/src/lib/spice.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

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
