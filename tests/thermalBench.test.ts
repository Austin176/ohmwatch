// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { checkThermal } from '../ui/src/lib/thermalBench.ts';
test('MAX31855 checks signed hot and cold junctions, OC and corrupted clock', async () => {
  const g = buildUniversalGraph([
    {
      designator: 'U123',
      partNumber: 'MAX31855KASA+T',
      pins: ['GND', 'T-', 'T+', 'VCC', 'SCK', 'CS#', 'SO', 'DNC'].map((name, i) => ({
        name,
        number: String(i + 1),
        net: i === 7 ? '' : name,
      })),
    },
    ...['SCK', 'CS#'].map((net, i) => ({
      designator: 'R' + (i + 1),
      value: '10k',
      pins: [
        { name: '1', number: '1', net },
        { name: '2', number: '2', net: 'VCC' },
      ],
    })),
  ]);
  const jobs = planSimulation(g).jobs.filter((j) => j.refs.includes('U123'));
  assert.equal(jobs.length, 3);
  for (const [i, j] of jobs.entries()) {
    const p = await simulate(j.netlist),
      t = checkThermal(j, p);
    assert.equal(t?.status, 'PASS');
    assert.equal(t?.hot, [100, -10.25, null][i]);
    p.traces.find((a) => a.name === 'v(clk)')!.y.fill(0);
    assert.equal(checkThermal(j, p)?.status, 'FAIL');
  }
});
test('Ferrite impedance at 100 MHz is not its DC resistance', () => {
  const g = buildUniversalGraph([
    {
      designator: 'L71',
      partNumber: 'BLM21PG221SN1D',
      manufacturer: 'muRata',
      value: '220Ω',
      pins: [
        { name: '1', number: '1', net: 'a' },
        { name: '2', number: '2', net: 'b' },
      ],
    },
  ]);
  assert.equal(g.parts[0].kind, 'Boundary');
  assert.equal(g.modules[0].parameters.dcrOhm, 0.045);
});
test('Floating differential capacitor fixture charges through both contacts', async () => {
  const g = buildUniversalGraph(
    ['J1', 'C1'].map((designator, i) => ({
      designator,
      value: i ? '100nF' : '',
      displayName: i ? 'Capacitor' : 'Connector',
      pins: ['a', 'b'].map((net, k) => ({ number: String(k + 1), name: String(k + 1), net })),
    })),
  );
  const job = planSimulation(g).jobs.find((j) => j.scenario === '浮置差分充电');
  assert.ok(job);
  const p = await simulate(job.netlist);
  const t = p.x.findIndex((x) => x >= 101.06e-6);
  const u = p.traces.find((v) => v.name === 'v(sense)')!.y[t];
  assert.ok(Math.abs(u - 0.006321) < 0.00005);
  assert.ok(job.diagnostic);
});
