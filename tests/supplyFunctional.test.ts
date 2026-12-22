// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph as graph } from '../ui/src/lib/universalGraph.ts';
import { supplyFunctional } from '../ui/src/lib/supplyFunctional.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import type { SimulationJob } from '../ui/src/lib/universalSimulation.ts';
const part = (designator: string, names: string, nets: string, value?: string) => ({
  designator,
  value,
  pins: names.split(' ').map((name, i) => ({ name, number: String(i + 1), net: nets.split(' ')[i] })),
});
const values = async (j: SimulationJob) => {
  const p = await simulate(j.netlist);
  assert.equal(p.warnings.length, 0);
  return p.traces.find((t) => t.name === j.probe)!.y;
};
test('UMW charge states track the physical program resistor; mismatched CE and package fail closed', async () => {
  const chip = {
    ...part(
      'charger',
      'TEMP PROG GND VCC BAT STDBY# CHRG# CE EP',
      'GND prog GND feed battery ready busy feed GND',
    ),
    partNumber: 'TP4056',
    manufacturer: 'UMW',
    footprint: 'ESOP-8',
  };
  const r = part('set', '1 2', 'prog GND', '2kΩ');
  const plan = () => {
    const g = graph([chip, r]);
    return g.modules.flatMap((m) => supplyFunctional(g, m));
  };
  const jobs = plan();
  assert.equal(jobs.length, 3);
  for (const [i, j] of jobs.entries())
    assert.ok((await values(j)).every((y) => Math.abs(y - [0.06, 0.6, 4.2][i]) < 1e-7));
  r.value = '3kΩ';
  assert.ok(Math.abs((await values(plan()[1]))[0] - 0.4) < 1e-7);
  chip.pins[7].net = 'GND';
  assert.equal(plan().length, 0);
  chip.pins[7].net = 'feed';
  chip.footprint = 'SOP';
  assert.equal(plan().length, 0);
});
test('signed shunt scale uses actual measured nets, rejects swapped inputs by name and out-of-range stimulus', async () => {
  const chip = {
    ...part('sensor', 'A1 A0 ALERT SDA SCL VS GND VBUS IN- IN+', 'GND GND irq d c rail GND hi lo hi'),
    partNumber: 'INA228AIDGSR',
    manufacturer: 'TI',
    footprint: 'VSSOP-10-0.5mm',
  };
  const g = graph([chip, part('shunt', '1 2', 'hi lo', '10mΩ')]);
  const m = g.modules.find((m) => m.type === 'Current sense')!;
  const j = supplyFunctional(g, m).at(-1)!;
  const y = await values(j);
  assert.ok(Math.abs(y[0] + 32000) < 1e-7 && Math.abs(y.at(-1)! - 32000) < 1e-7);
  assert.throws(() => supplyFunctional(g, m, { currentA: 17 }));
  g.parts.find((p) => p.id === 'sensor')!.endpoints.find((e) => e.number === '9')!.name = 'IN+';
  assert.equal(supplyFunctional(g, m).length, 0);
});
test('two cascaded 3.3 V LDOs retain shared decoupling and report dropout at 100 mA', async () => {
  const me = {
    ...part('pre', 'VIN VSS CE NC VOUT', 'source GND source  mid'),
    partNumber: 'ME6217C33M5G',
    manufacturer: 'MICRONE',
    footprint: 'SOT-23-5',
  };
  const xc = {
    ...part('post', 'VSS VOUT VIN', 'GND panel mid'),
    partNumber: 'XC6206P332MR-MS',
    manufacturer: 'MSKSEMI',
    footprint: 'SOT-23',
  };
  const g = graph([
    me,
    xc,
    ...['source', 'mid', 'panel'].map((n, i) => part('cap' + i, '1 2', n + ' GND', '1uF')),
  ]);
  const m = g.modules.find((m) => m.type === 'LDO' && m.refs[0] === 'post')!;
  const jobs = supplyFunctional(g, m).filter((j) => !j.diagnostic);
  assert.equal(jobs.length, 2);
  for (const [i, j] of jobs.entries()) {
    assert.equal(j.refs.length, 5);
    assert.ok(Math.abs((await values(j))[0] - [3.11, 2.95][i]) < 1e-7);
  }
});
