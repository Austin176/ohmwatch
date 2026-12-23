// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph as graph } from '../ui/src/lib/universalGraph.ts';
import { crystalBench } from '../ui/src/lib/crystalBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const host = {
  designator: 'CPU',
  partNumber: 'ATMEGA328P_PDIP',
  pins: [
    ['7', 'VCC', 'P'],
    ['20', 'AVCC', 'P'],
    ['8', 'GND', 'GND'],
    ['22', 'GND', 'GND'],
    ['9', 'PB6(XTAL1)', 'in'],
    ['10', 'PB7(XTAL2)', 'out'],
  ].map(([number, name, net]) => ({ number, name, net })),
};
const ceramic = (nets: string[]) => ({
  designator: 'CER',
  partNumber: 'CSTCE16M0V53-R0',
  pins: nets.map((net, i) => ({ number: String(i + 1), name: String(i + 1), net })),
});
test('AVR loop sweep tracks ceramic frequency tolerance and rejects missing ground or shunted resonators', async () => {
  const device = ceramic(['in', 'GND', 'out']);
  const g = graph([host, device]);
  const m = g.modules.find((m) => m.type === 'Ceramic oscillator loop')!;
  assert.deepEqual(m.refs, ['CER', 'CPU']);
  const peaks = [];
  for (const job of crystalBench(g, m)) {
    assert.ok(job.diagnostic);
    const plot = await simulate(job.netlist);
    const y = plot.traces.find((t) => t.name === 'v(xi)')!.y;
    peaks.push(plot.x[y.indexOf(Math.max(...y))]);
  }
  assert.equal(peaks.length, 3);
  assert.ok(Math.abs(peaks[1] - 16e6) < 80000);
  for (let i = 1; i < 3; i++) assert.ok(Math.abs(peaks[i] - peaks[i - 1] - 80000) < 3000);
  for (const parts of [
    [host, ceramic(['in', 'P', 'out'])],
    [host, ceramic(['in', 'GND', 'in'])],
    [host, device, { ...device, designator: 'second' }],
  ]) {
    assert.ok(!graph(parts).modules.some((m) => m.type === 'Ceramic oscillator loop'));
  }
});
