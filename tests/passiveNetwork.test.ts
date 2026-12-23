// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const part = (designator: string, value: string, ...nets: string[]): GraphSource => ({
  designator,
  value,
  pins: nets.map((net, i) => ({ net, name: '', number: String(i + 1) })),
});
const testPort = part('pad', '', 'a', 'b', 'c');

test('differential test fixture does not ground either board net or drive an open terminal', async () => {
  const r = part('strange', '2kΩ', 'a', 'b');
  const g = buildUniversalGraph([r, testPort]);
  const [job] = planSimulation(g).jobs;
  assert.equal(job.scenario, '差分端口阻抗');
  assert.equal(job.diagnostic, true);
  assert.ok(g.nets.every((n) => !n.ground));
  const trace = (await simulate(job.netlist)).traces.find((t) => t.name === job.probe)!;
  assert.ok(Math.abs(trace.y.at(-1)! + 1 / 2001) < 1e-9);
  for (const p of [part('x', '2kΩ', 'a', ''), part('x', '2kΩ', 'a', 'a'), { ...r, fitted: false }])
    assert.equal(planSimulation(buildUniversalGraph([p, testPort])).jobs.length, 0);
});

test('jumper and bead carry downstream current and reflect upstream loading', async () => {
  for (const dcr of [0, 0.1]) {
    const jumper = dcr
      ? { ...part('bead', '', 'a', 'b'), description: '磁珠 DCR:100mΩ' }
      : part('jumper', '0Ω', 'a', 'b');
    const g = buildUniversalGraph([jumper, part('load', '10Ω', 'b', 'GND')]);
    const j = planSimulation(g).jobs.find((job) => job.scenario === '串联与并联负载联解')!;
    assert.deepEqual(j.refs, [jumper.designator, 'load']);
    const plot = await simulate(j.netlist);
    const final = (name: string) => plot.traces.find((t) => t.name === name)!.y.at(-1)!;
    assert.ok(Math.abs(final(j.probe) - 10 / (11 + dcr)) < 1e-6);
    assert.ok(Math.abs(final('i(vdrive)') + 1 / (11 + dcr)) < 1e-6);
    const split = buildUniversalGraph([...g.parts.flatMap((p) => p.units), part('u', '20Ω', 'a', 'AGND')]);
    assert.ok(!split.modules.some((m) => m.type === 'Loaded link'));
  }
});
test('module identifiers remain unique after merging buses and adding differential ports', () => {
  const device = (designator: string): GraphSource => ({
    designator,
    pins: ['SDA', 'SCL', 'GND', 'IO', 'AUX'].map((name, i) => ({ name, net: name, number: String(i + 1) })),
  });
  const input = [device('x'), device('y'), part('z', '4kΩ', 'IO', 'AUX')];
  for (const list of [input, [...input].reverse()]) {
    const g = buildUniversalGraph(list);
    assert.equal(g.modules.filter((m) => m.type === 'I2C').length, 1);
    assert.ok(g.modules.some((m) => m.type === 'Passive port'));
    assert.equal(new Set(g.modules.map((m) => m.id)).size, g.modules.length);
  }
});
test('fixed output and rejection evidence require a regulator port configuration', () => {
  const reg = {
    designator: 'x',
    pins: ['VIN', 'OUT', 'GND'].map((name, i) => ({ name, net: name, number: String(i + 1) })),
  };
  const isLdo = (p: GraphSource) => buildUniversalGraph([p]).modules.some((m) => m.type === 'LDO');
  assert.equal(isLdo(reg), false);
  assert.equal(isLdo({ ...reg, description: 'PSRR:50dB' }), false);
  assert.equal(isLdo({ ...reg, description: '输出类型:固定;输出电压:3.3V;PSRR:50dB' }), true);
});
