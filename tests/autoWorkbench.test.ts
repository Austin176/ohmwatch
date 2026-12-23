// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph as graph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { tiPeriphery } from '../ui/src/lib/tiPeriphery.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';

function component(designator: string, pins: string[][], value?: string): GraphSource {
  return { designator, value, pins: pins.map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
const pair = (ref: string, v: string, a: string, b: string) =>
  component(
    ref,
    [
      ['1', a],
      ['2', b],
    ],
    v,
  );
test('supply decoupling must not turn a digital pull-up into a reverse RC excitation', () => {
  const g = graph([
    component('alpha', [
      ['GND', 'z'],
      ['VS+', 'y'],
      ['SCL', 'a'],
      ['SDA', 'b'],
    ]),
    pair('load', '1uF', 'z', 'y'),
    pair('bias', '2k', 'a', 'y'),
  ]);
  assert.ok(g.modules.some((m) => m.type === 'Pull-up' && m.outputs[0] === 'a'));
  assert.ok(!g.modules.some((m) => m.type === 'RC-low'));
  assert.ok(planSimulation(g).jobs.every((j) => !j.refs.includes('bias')));
});
test('TI peripheral extraction follows the selected device, skips DNP, rejects ambiguous feedback', () => {
  const ic = {
    ...component('ctrl', [
      ['EN', 'ena'],
      ['PG', 'ok'],
      ['FB', 'fb'],
      ['GND', 'z'],
      ['SW', 'sw'],
      ['VIN', 'in'],
    ]),
    partNumber: 'TPS62825DMQR',
  };
  const parts = [
    ic,
    pair('w', '330nH', 'sw', 'o'),
    pair('a', '12k', 'o', 'fb'),
    pair('b', '6k', 'fb', 'z'),
    pair('c', '10uF', 'o', 'z'),
    pair('f', '22pF', 'o', 'fb'),
    { ...pair('d', '20uF', 'o', 'z'), fitted: false },
  ];
  function get(ps: GraphSource[]) {
    const g = graph(ps);
    return tiPeriphery(g, g.parts[0]);
  }
  const n = get(parts)!;
  assert.ok(Math.abs(n.cout - 1e-5) < 1e-15);
  assert.ok(Math.abs(n.buck!.l - 330e-9) < 1e-16);
  assert.equal(n.buck!.top / n.buck!.bottom, 2);
  assert.ok(Math.abs(n.buck!.feed - 22e-12) < 1e-24);
  assert.equal(get([...parts, pair('e', '1k', 'fb', 'z')]), undefined);
  assert.equal(get(parts.filter((p) => p.designator !== 'w')), undefined);
  assert.equal(get([{ ...ic, partNumber: 'UNKNOWN' }, ...parts.slice(1)]), undefined);
});
test('two-terminal and three-terminal active device candidates do not auto-execute', () => {
  const g = graph([
    {
      ...component('switch', [
        ['G', 'cmd'],
        ['D', 'sink'],
        ['S', 'sink'],
      ]),
      displayName: 'NMOS',
    },
    component('dio', [
      ['A', 'x'],
      ['K', 'y'],
    ]),
  ]);
  assert.deepEqual(
    g.modules.map((m) => m.type),
    ['Switch pin conflict', 'Diode'],
  );
  assert.equal(planSimulation(g).jobs.length, 0);
});

test('ideal small-signal feedback needs explicit device class and defined bias', async () => {
  const { simulate } = await import('../ui/src/lib/spiceEngine.ts');
  for (const [type, expected] of [
    ['Inverting', -3],
    ['Non-inverting', 4],
    ['Follower', 1],
  ] as const) {
    const amp = {
      ...component('stage', [
        ['IN+', type === 'Inverting' ? 'GND' : 'in'],
        ['IN-', type === 'Follower' ? 'out' : 'fb'],
        ['OUT', 'out'],
        ['VSS', 'GND'],
        ['VDD', 'v'],
      ]),
      displayName: 'op amp',
    };
    const resistors =
      type === 'Follower'
        ? []
        : [pair('fb', '3k', 'out', 'fb'), pair('input', '1k', type === 'Inverting' ? 'in' : 'GND', 'fb')];
    const g = graph([amp, ...resistors]);
    const mod = g.modules.find((m) => m.type === type)!;
    assert.equal(mod.parameters.gain, expected);
    const j = planSimulation(g).jobs.find((j) => j.moduleId === mod.id)!;
    assert.match(j.assumption, /假设运放/);
    const p = await simulate(j.netlist);
    const t = p.traces.find((t) => t.name === j.probe)!;
    const phase = p.traces.find((t) => t.name === '∠' + j.probe)!;
    assert.ok(
      t.y.every(
        (v, i) => Math.abs(10 ** (v / 20) * Math.cos((phase.y[i] * Math.PI) / 180) - expected) < 0.0001,
      ),
    );
    const unknown = graph([{ ...amp, displayName: '' }, ...resistors]);
    assert.ok(!planSimulation(unknown).jobs.some((j) => j.refs.includes('stage')));
  }
});
