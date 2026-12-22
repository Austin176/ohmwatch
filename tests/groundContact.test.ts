// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
test('ground contact requires two separate mapped pads and a drilled land', async () => {
  const parts = ['M2螺丝', 'Test-Point'].map((displayName, k) => ({
    designator: k ? 'TP5' : 'SCREW1',
    partNumber: displayName,
    displayName,
    pins: [{ number: '1', name: '1', net: 'GND' }],
  }));
  const pads = parts.map(({ designator }, i) => ({
    designator,
    pinNumber: '1',
    net: 'GND',
    xMil: i * 300,
    yMil: 0,
    layer: i ? 1 : 12,
    padWidthMil: 90,
    padHeightMil: 90,
    drillMil: i ? undefined : 45,
  }));
  const run = () =>
    planSimulation(buildUniversalGraph(parts, pads)).jobs.filter((j) => j.scenario?.startsWith('接地焊盘'));
  const jobs = run();
  assert.equal(jobs.length, 2);
  for (const [i, j] of jobs.entries()) {
    const p = await simulate(j.netlist);
    const y = p.traces.find((t) => t.name === 'v(sense)')!.y;
    assert.equal(y.length, 21);
    assert.ok(j.diagnostic);
    assert.ok(Math.abs(y[20] - (i ? 0.0101 : 0.0002)) < 1e-10);
  }
  pads[0].net = 'OTHER';
  assert.equal(run().length, 0);
  pads[0].net = 'GND';
  pads[0].drillMil = 90;
  assert.equal(run().length, 0);
  pads[0].drillMil = 45;
  pads.push(pads[0]);
  assert.equal(run().length, 0);
});
