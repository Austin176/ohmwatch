// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { interfaceBench } from '../ui/src/lib/interfaceBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const chip = (designator: string, pins: Record<string, string>): GraphSource => ({
  designator,
  pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i) })),
});
const two = (ref: string, value: string, a: string, b: string) => ({
  ...chip(ref, { '1': a, '2': b }),
  value,
});
const run = (parts: GraphSource[], type: string) => {
  const g = buildUniversalGraph(parts);
  const m = g.modules.find((m) => m.type === type)!;
  assert.ok(m);
  return interfaceBench(g, m, {});
};
test('shared I2C bus uses both actual pull-ups once, without chip participation', async () => {
  const pins = { SDA: 'a', SCL: 'b', VDD: 's', GND: 'ret' };
  const input = [
    chip('master', pins),
    chip('slave', pins),
    two('a', '2k', 'a', 's'),
    two('b', '1k', 's', 'b'),
  ];
  const g = buildUniversalGraph(input);
  assert.equal(g.modules.filter((m) => m.type === 'I2C').length, 1);
  const [j] = run(input, 'I2C');
  assert.deepEqual(j.refs, ['a', 'b']);
  const p = await simulate(j.netlist);
  const y = p.traces.find((t) => t.name === j.probe)!.y;
  assert.ok(Math.abs(y[0] + 0.0015) < 1e-9);
  assert.ok(Math.abs(y.at(-1)!) < 1e-9);
  assert.equal(run(input.slice(0, -1), 'I2C').length, 0);
  assert.equal(run([...input, two('amb', '1k', 'a', 'other')], 'I2C').length, 0);
});
test('reset time constant from pull-up plus fitted load capacitors', async () => {
  const raw = [
    chip('chip', { VDD: 's', GND: 'g', NRST: 'n' }),
    two('pull', '10k', 's', 'n'),
    two('cap', '100nF', 'n', 'g'),
  ];
  const [j] = run(raw, 'Reset');
  const p = await simulate(j.netlist);
  const i = p.x.findIndex((x) => x >= 0.001);
  assert.ok(Math.abs(p.traces.find((t) => t.name === j.probe)!.y[i] - (1 - Math.exp(-1))) < 0.01);
  assert.equal(run([...raw, two('x', '1nF', 'n', 'AGND')], 'Reset').length, 0);
  assert.equal(run(raw.slice(0, -1), 'Reset').length, 0);
});
test('differential termination is measured at 1 V differential, no protocol inferred', async () => {
  const parts = [chip('port', { CANH: 'a', CANL: 'b', GND: 'g' }), two('term', '120Ω', 'a', 'b')];
  const [j] = run(parts, 'CAN');
  const p = await simulate(j.netlist);
  assert.ok(
    p.traces.find((t) => t.name === j.probe)!.y.every((v) => Math.abs(10 ** (v / 20) - 1 / 120) < 1e-10),
  );
  assert.equal(run(parts.slice(0, -1), 'CAN').length, 0);
});
test('numbered pair grouping, DDR evidence and independent power domains', () => {
  const g = buildUniversalGraph([
    chip('soc', {
      USB0_DP: 'p',
      USB0_DM: 'm',
      USB1_DP: 'x',
      USB2_DM: 'y',
      ETH_TXP: 't',
      ETH_TXN: 'u',
      DQ0: 'd0',
      DQ1: 'd1',
      DQS0: 'strobe',
      VDDQ: 'rail',
      GND: 'g',
    }),
    chip('translator', { VCCA: 'v1', VCCB: 'v2', A1: 'd1', B1: 'b', GND: 'g' }),
  ]);
  assert.deepEqual(
    g.modules.filter((m) => m.type === 'USB').map((m) => m.inputs),
    [['p', 'm']],
  );
  assert.ok(g.modules.some((m) => m.type === 'DDR' && m.controls.includes('rail')));
  assert.ok(g.modules.some((m) => m.type === 'Level shifter'));
  assert.ok(g.modules.some((m) => m.type === 'Ethernet'));
});
test('DDR external VTT termination uses the actual resistor without counting the controller', async () => {
  const parts = [
    chip('ram', { DQ0: 'a', DQ1: 'b', DQS0: 'strobe', VDDQ: 's', VTT: 'bias', GND: 'ret' }),
    two('term', '50Ω', 'a', 'bias'),
  ];
  const [j] = run(parts, 'DDR termination');
  assert.deepEqual(j.refs, ['term']);
  const p = await simulate(j.netlist);
  const y = p.traces.find((t) => t.name === j.probe)!.y;
  assert.ok(Math.abs(y[0] + 0.02) < 1e-10 && Math.abs(y.at(-1)! - 0.02) < 1e-10);
});
