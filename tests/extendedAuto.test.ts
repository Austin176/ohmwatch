// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph as graph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { measureStep } from '../ui/src/lib/stepMetrics.ts';
const part = (designator: string, n: Record<string, string>, value?: string): GraphSource => ({
  designator,
  value,
  pins: Object.entries(n).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
});
const pair = (ref: string, v: string, a: string, b: string) => part(ref, { 1: a, 2: b }, v);

test('differential RC follows Kelvin connections and symmetric shunt, excluding ADC', async () => {
  const b = [
    part('adc', { 'IN+': 'p', 'IN-': 'n', GND: 'r' }),
    pair('legp', '20Ω', 'p', 'x'),
    pair('legn', '30Ω', 'y', 'n'),
    pair('shunt', '50mΩ', 'y', 'x'),
    pair('filter', '1uF', 'p', 'n'),
  ];
  const g = graph(b);
  const plan = planSimulation(g, { currentA: 2 });
  const m = g.modules.find((m) => m.type === 'Current sense')!;
  assert.equal(m.parameters.shuntOhm, 0.05);
  const jobs = plan.jobs.filter((j) => j.moduleId === m.id);
  assert.equal(jobs.length, 2);
  for (const j of jobs) {
    assert.equal(j.refs.length, 4);
    assert.ok(!j.refs.includes('adc'));
    const p = await simulate(j.netlist);
    const y = p.traces.find((t) => t.name === j.probe)!.y;
    if (j.mode === 'dc') assert.ok(Math.abs(y.at(-1)! - 0.1) < 1e-8);
    else
      assert.ok(
        p.x.every((f, i) => Math.abs(10 ** (y[i] / 20) - 0.1 / Math.hypot(1, f / m.parameters.fcHz)) < 1e-6),
      );
  }
  assert.ok(!planSimulation(graph(b.slice(0, 3))).jobs.some((j) => j.probe === 'v(diff)'));
});
test('bead DCR is separate from impedance, zero-ohm boundaries remain unresolved', async () => {
  const bead = { ...pair('bridge', '100Ω', 'a', 'b'), description: '磁珠 100Ω@100MHz 直流电阻(DCR):25mΩ;' };
  const g = graph([bead, pair('jumper', '0Ω', 'b', 'c')]);
  const p = planSimulation(g, { currentA: 3 });
  assert.equal(p.jobs.length, 1);
  const y = (await simulate(p.jobs[0].netlist)).traces.find((t) => t.name === p.jobs[0].probe)!.y;
  assert.ok(Math.abs(y.at(-1)! - 0.075) < 1e-8);
  assert.equal(g.nets.length, 3);
  assert.equal(planSimulation(graph([{ ...bead, description: '磁珠 100Ω@100MHz' }])).jobs.length, 0);
});
test('same series diode needs independent AC or DC port evidence to infer intent', async () => {
  const series = [part('junction', { A: 'anon', K: 'rail' }), pair('load', '1k', 'rail', 'GND')];
  assert.equal(graph(series).modules[0].type, 'Diode');
  for (const [role, expect] of [
    ['ACIN', 'Rectifier'],
    ['DCIN', 'Reverse protection'],
  ]) {
    const g = graph([
      ...series,
      part('connector', { [role]: 'anon' }),
      part('sink', { VDD: 'rail', GND: 'GND' }),
    ]);
    const m = g.modules.find((m) => m.type === expect)!;
    const jobs = planSimulation(g).jobs.filter((j) => j.moduleId === m.id);
    assert.equal(jobs.length, 2);
    for (const j of jobs) assert.ok((await simulate(j.netlist)).traces.some((t) => t.name === j.probe));
  }
});
test('fixed LDO cannot use requested load beyond known limit or run with grounded EN', () => {
  const ic = {
    ...part('reg', { IN: 's', GND: 'g', EN: 'en', NC: '', OUT: 'o' }),
    partNumber: 'TPS7A2033PDBVR',
    description: '输出电压:3.3V;输出类型:固定;',
  };
  const g = graph([ic]);
  assert.equal(g.modules[0].parameters.Vout, 3.3);
  assert.match(planSimulation(g, { loadOhms: 5 }).skipped[0].reason, /额定/);
  assert.match(planSimulation(g, { voltage: 2 }).skipped[0].reason, /压差/);
  assert.match(
    planSimulation(graph([{ ...ic, pins: ic.pins!.map((q) => (q.name === 'EN' ? { ...q, net: 'g' } : q)) }]))
      .skipped[0].reason,
    /使能/,
  );
});
test('step figures exclude pre-trigger samples and require a sustained return', () => {
  const job = {
    moduleId: 'test',
    mode: 'tran' as const,
    step: { start: 2, release: 5 },
    nodes: {},
    devices: {},
    netlist: '',
    refs: [],
    probe: 'v(out)',
    assumption: '',
  };
  const measure = (y: number[]) =>
    measureStep({ x: y.map((_, i) => i), traces: [{ name: job.probe, y, unit: 'V' }], warnings: [] }, job);
  const data = [5, 1, 0.8, 0.9, 0.9, 1.1, 1, 1, 1];
  assert.equal(measure(data)?.recovery, 1);
  assert.ok(Math.abs(measure(data)!.overshoot - 0.1) < 1e-9);
  assert.equal(measure([...data, 1.1])?.recovery, undefined);
});
test('resistor selected fixed output needs unambiguous VSET and tolerance evidence', async () => {
  const chip = {
    ...part('partX', {
      AGND: 'ref',
      PGND: 'ref',
      VIN: 'v',
      EN: 'enable',
      PG: 'pg',
      'VSET/MODE': 'code',
      SW: 'sw',
      VOS: 'y',
      FB: 'y',
    }),
    partNumber: 'TPS62867RQYR',
  };
  const passives = [
    pair('coil', '1uH', 'sw', 'y'),
    pair('bulk', '10uF', 'y', 'ref'),
    pair('input', '10uF', 'v', 'ref'),
  ];
  const coded = (value: string, desc = '±1%', more: GraphSource[] = []) =>
    graph([chip, ...passives, { ...pair('selector', value, 'code', 'ref'), description: desc }, ...more]);
  for (const [value, expected] of [
    ['12.1kΩ', 0.8],
    ['56.2kΩ', 1.2],
    ['205kΩ', 3.3],
  ] as const) {
    const g = coded(value);
    const m = g.modules.find((t) => t.type === 'Buck')!;
    assert.equal(m.parameters.Vout, expected);
    const j = planSimulation(g).jobs.find((t) => t.moduleId === m.id && t.mode === 'op')!;
    const p = await simulate(j.netlist);
    assert.ok(Math.abs(p.traces.find((t) => t.name === j.probe)!.y[0] - expected) < 1e-6);
  }
  for (const g of [
    coded('86.6kΩ'),
    coded('12.1kΩ', '±5%'),
    coded('12.1kΩ', '±1%', [pair('extra', '1nF', 'code', 'ref')]),
  ])
    assert.equal(g.modules.find((t) => t.type === 'Buck')!.parameters.Vout, undefined);
});
test('single alert clamp measures low sink requirement without invented capacitance', async () => {
  const g = graph([part('chip', { VDD: 's', GND: 'r', ALERT: 'signal' }), pair('bias', '2k', 's', 'signal')]);
  const [j] = planSimulation(g, { voltage: 3 }).jobs;
  assert.equal(j.mode, 'dc');
  const p = await simulate(j.netlist);
  assert.ok(Math.abs(p.traces.find((t) => t.name === j.probe)!.y[0] - 0.0015) < 1e-9);
});
