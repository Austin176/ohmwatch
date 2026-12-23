// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { modesBench } from '../ui/src/lib/modesBench.ts';
import { augmentExtra, extraBench } from '../ui/src/lib/extraDevices.ts';
import { buildUniversalGraph, type GraphModule } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const part = (designator: string, partNumber: string, names: string, nets: string) => ({
  designator,
  partNumber,
  pins: names.split(' ').map((name, i) => ({ name, number: String(i + 1), net: nets.split(' ')[i] })),
});
const moduleFor = (type: string) =>
  ({ id: 'fixture', refs: ['U1'], inputs: [], outputs: [], type }) as unknown as GraphModule;
const r = (designator: string, nets: string, value: string) => ({
  ...part(designator, '', '1 2', nets),
  value,
});
test('TPS92512HV accepts valid wiper positions even when full travel reaches clamp', async () => {
  const g = buildUniversalGraph([
    part(
      'U1',
      'TPS92512HVDGQR',
      'BOOT VIN UVLO PDIM RT IADJ ISENSE COMP GND PH EP',
      'b v u p r w s c GND h GND',
    ),
    part('R1', '3296W-1-104', '1 2 3', 't w GND'),
    r('R2', 't vdd', '82k'),
  ]);
  const m = moduleFor('Buck');
  const jobs = modesBench(g, m);
  assert.equal(jobs.length, 3);
  for (const [i, j] of jobs.entries()) {
    const y = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y[0];
    assert.ok(Math.abs(y - (3.3 * [10, 50, 90][i]) / 182 / 6) < 1e-7);
  }
  g.parts.find((q) => q.id === 'R2')!.si = 1e6;
  assert.equal(modesBench(g, m).length, 1);
  g.parts.find((q) => q.id === 'R1')!.fitted = false;
  assert.deepEqual(modesBench(g, m), []);
});
test('TPS631000 rejects out-of-range divider setpoints as functional evidence', async () => {
  const g = buildUniversalGraph([
    part('U1', 'TPS631000DRLR', 'VOUT LX2 LX1 VIN EN MODE GND FB', 'out x y in en mode GND fb'),
    r('R1', 'out fb', '10k'),
    r('R2', 'fb GND', '10k'),
  ]);
  const m = moduleFor('Buck-Boost');
  const low = modesBench(g, m);
  assert.equal(low.length, 3);
  assert.ok(low.every((j) => j.diagnostic));
  g.parts.find((q) => q.id === 'R1')!.si = 56000;
  const ok = modesBench(g, m);
  assert.equal(ok.length, 3);
  assert.ok(ok.every((j) => !j.diagnostic));
  const y = (await simulate(ok[0].netlist)).traces.find((t) => t.name === ok[0].probe)!.y[0];
  assert.ok(Math.abs(y - 3.3) < 0.003);
});
test('LM393 tied collectors release only when both noninverting inputs exceed reference', async () => {
  const g = buildUniversalGraph([
    {
      ...part('U1', 'LM393DR2G', 'OUT/A IN/A/2 IN/A GND IN/B IN/B/2 OUT/B VCC', 'out a b GND c d out v'),
      manufacturer: 'onsemi',
      footprint: 'SOIC-8',
    },
  ]);
  augmentExtra(g);
  const m = g.modules.find((m) => m.type === 'Device characterization')!;
  const [j] = extraBench(g, m);
  const t = await simulate(j.netlist);
  const y = t.traces.find((x) => x.name === j.probe)!.y;
  for (const us of [5, 15, 25, 35]) {
    const value = y[t.x.findIndex((x) => x >= us * 1e-6)];
    assert.ok(us === 35 ? value > 4.5 : value < 0.4);
  }
  g.parts[0].endpoints.find((e) => e.number === '7')!.node = 'separate';
  assert.throws(() => extraBench(g, m), /引脚/);
});
test('PW1515 grounded enable passes normal voltage and disconnects on overvoltage', async () => {
  const g = buildUniversalGraph([
    part('U1', 'PW1515', 'VOUT GND IADJ EN VIN', 'out GND adj GND feed'),
    r('R4', 'adj GND', '560'),
    r('C1', 'feed GND', '1uF'),
    r('C2', 'out GND', '1uF'),
  ]);
  const m = moduleFor('Load switch');
  const jobs = modesBench(g, m).filter((j) => !j.diagnostic);
  assert.equal(jobs.length, 2);
  for (const [i, j] of jobs.entries()) {
    const y = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y;
    assert.ok(Math.abs(y[0] - 4.984) < 0.005);
    assert.ok(i === 0 ? Math.abs(y.at(-1)! - 5.482) < 0.005 : Math.max(...y) > 6 && y.at(-1)! < 0.01);
  }
});
test('GEK100 reset rejects short pulse and retains long-pulse shutdown', async () => {
  const g = buildUniversalGraph([
    part('U1', 'GEK100xx', 'KEY GND RST OUTL OUTH VDD', 'key GND rst out  feed'),
  ]);
  const m = moduleFor('Reset');
  m.inputs = ['rst'];
  const jobs = modesBench(g, m).filter((j) => !j.diagnostic);
  assert.equal(jobs.length, 2);
  for (const [i, j] of jobs.entries()) {
    const t = await simulate(j.netlist);
    const y = t.traces.find((t) => t.name === j.probe)!.y;
    if (i === 0) assert.ok(Math.max(...y) < 0.01);
    else {
      const trip = t.x[y.findIndex((v) => v > 1.65)];
      assert.ok(trip > 0.07 && trip < 0.08 && y.at(-1)! > 3.2);
    }
  }
});
