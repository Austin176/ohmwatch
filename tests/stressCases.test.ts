// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stressCases, stressRange } from '../ui/src/lib/stressCases.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { referencePart } from '../ui/server/tiReference.ts';
const job = {
  moduleId: 'm1',
  mode: 'op' as const,
  refs: ['a', 'b'],
  nodes: {},
  devices: { a: 'r1', b: 'r2' },
  probe: 'v(out)',
  assumption: '',
  netlist: 'divider\nV1 in 0 1\nR1 in out 1000\nR2 out 0 1000\n.options filetype=ascii\n.op\n.end\n',
};
test('stress: reproducible divider corners, independent copies and isolated faults', async () => {
  const cases = stressCases(job);
  assert.deepEqual(cases, stressCases(job));
  assert.equal(cases.length, 24);
  assert.equal(stressCases({ ...job, devices: { a: 'r1', b: 'R1' } }).length, 0);
  assert.equal(stressCases({ ...job, netlist: job.netlist + '\n.subckt x' }).length, 0);
  const y = await Promise.all(
    cases.slice(0, 12).map(async (j) => stressRange(j, await simulate(j.netlist))!.max),
  );
  assert.ok(y[2] < 1e-6 && y[3] > 0.99999);
  assert.ok(Math.abs(Math.max(...y.slice(8)) - 0.525) < 1e-8);
  assert.ok(Math.abs(Math.min(...y.slice(8)) - 0.475) < 1e-8);
  assert.equal(stressRange(job, await simulate(job.netlist))?.max, 0.5);
});
test('TI reference rejects mismatched package, manufacturer, pin and order-dependent guesses', () => {
  const j = {
    partNumber: 'LM5050MKX-1/NOPB',
    manufacturer: 'TI',
    footprint: 'TSOT-23-6',
    pins: 'VS GND OFF IN GATE OUT'
      .split(' ')
      .map((name, i) => ({ name, number: String(i + 1) }))
      .reverse(),
  };
  assert.equal(referencePart(j)?.key, j.partNumber);
  assert.equal(referencePart({ ...j, footprint: 'unknown' }), undefined);
  assert.equal(referencePart({ ...j, manufacturer: 'unknown' }), undefined);
  assert.equal(referencePart({ ...j, pins: j.pins.slice(1) }), undefined);
});
test('boost reference requires complete ball mapping, including the feedback ball', () => {
  const j = {
    partNumber: 'TPS61240YFFR',
    manufacturer: 'TI',
    footprint: 'DSBGA-6',
    pins: 'VIN GND L VOUT EN FB'
      .split(' ')
      .map((name, i) => ({ name, number: ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'][i] })),
  };
  assert.equal(referencePart(j)?.key, j.partNumber);
  assert.equal(
    referencePart({ ...j, pins: j.pins.map((p) => (p.name === 'FB' ? { ...p, number: 'B2' } : p)) }),
    undefined,
  );
});
