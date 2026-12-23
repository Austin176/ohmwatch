// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph as graph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { boardBalance, boardPowerBench, boardPeaks } from '../ui/src/lib/boardPower.ts';
import { verifyTruthTable } from '../ui/src/lib/functionalBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const part = (designator: string, names: string[], nets: string[]) => ({
  designator,
  pins: names.map((name, i) => ({ name, number: String(i + 1), net: nets[i] })),
});
const regulator = (designator: string, out: string) => ({
  ...part(designator, ['GND', 'IN', 'OUT', 'NC', 'NC'], ['GND', 'feed', out, '', '']),
  partNumber: 'TLV70433DBVR',
  footprint: 'SOT-23-5',
  manufacturer: 'TI',
});
const cap = { ...part('bulk', ['1', '2'], ['feed', 'GND']), value: '10uF' };
test('two physical LDOs share an input capacitor and reflect simultaneous loads', async () => {
  const g = graph([regulator('A', 'alpha'), cap, regulator('B', 'beta')]);
  const m = g.modules.find((m) => m.type === 'Board power network')!;
  assert.equal(m.refs.filter((x) => x === 'bulk').length, 1);
  const data = [];
  for (const loadOhms of [1000, 100]) {
    const jobs = boardPowerBench(g, m, { voltage: 5, loadOhms });
    const balance = boardBalance(g, m, jobs[0], await simulate(jobs[0].netlist), { loadOhms })!;
    assert.ok(balance.balanced);
    assert.ok(Math.abs(balance.current - (2 * balance.rails[0].volts) / loadOhms) < 1e-9);
    const tran = await simulate(jobs[1].netlist);
    assert.equal(boardPeaks(g, m, jobs[1], tran)?.length, 2);
    assert.ok(tran.traces.find((t) => t.name === 'i(vbus)')!.y.some((v) => v < -balance.current));
    data.push(balance);
  }
  assert.ok(data[0].rails[0].volts > data[1].rails[0].volts);
  assert.throws(() => boardPowerBench(g, m, { voltage: 3 }));
  assert.equal(
    graph([regulator('A', 'out'), regulator('B', 'out')]).modules.some(
      (m) => m.type === 'Board power network',
    ),
    false,
  );
});
test('logic validation requires both pulls on every reachable vector and rejects a flipped output', async () => {
  const p = {
    ...part('A', ['A', 'B', 'GND', 'Y', 'VCC'], ['a', 'b', 'GND', 'y', 'rail']),
    manufacturer: 'TI',
    footprint: 'SOT-23-5',
    partNumber: 'SN74LVC1G08DBVR',
  };
  const g = graph([p]),
    m = g.modules.find((m) => m.type === 'Logic gate')!;
  const jobs = planSimulation(g).jobs.filter((j) => j.moduleId === m.id);
  const runs = await Promise.all(jobs.map(async (job) => ({ job, plot: await simulate(job.netlist) })));
  assert.equal(verifyTruthTable(g, m, jobs, runs.slice(1)).status, 'UNKNOWN');
  assert.equal(verifyTruthTable(g, m, jobs, runs).status, 'PASS');
  runs[0].plot.traces.find((t) => t.name === 'v(out0)')!.y[0] = 3.3;
  assert.equal(verifyTruthTable(g, m, jobs, runs).status, 'FAIL');
});
test('matched ESD lines reproduce datasheet admittance at reference frequency and reject pin swaps', async () => {
  const p = {
    ...part('x', ['GND', 'IO1', 'IO2'], ['GND', 'a', 'b']),
    manufacturer: 'TI',
    partNumber: 'ESD122DMXR',
    footprint: 'X2-SON-3(0.6x1)',
  };
  const g = graph([p]),
    m = g.modules.find((m) => m.type === 'ESD loading')!;
  const jobs = planSimulation(g).jobs.filter((j) => j.moduleId === m.id);
  assert.equal(jobs.length, 2);
  for (const j of jobs) {
    const t = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!;
    assert.ok(Math.abs(t.y[0] - 20 * Math.log10(2 * Math.PI * 1e6 * 0.2e-12)) < 1e-6);
  }
  p.pins[0].name = 'IO2';
  assert.ok(!graph([p]).modules.some((m) => m.type === 'ESD loading'));
});
test('joint load groups supply balls per device and rail and respects return connectivity', async () => {
  const chip = {
    ...part('consumer', ['VDD', 'VDD', 'VCC', 'GND', 'SDA'], ['alpha', 'alpha', 'beta', 'GND', 'data']),
    partNumber: 'Digital',
    footprint: 'QFN-5',
  };
  const g = graph([
    regulator('A', 'alpha'),
    cap,
    regulator('B', 'beta'),
    chip,
    { ...chip, designator: 'socket', footprint: 'SMD' },
    {
      ...chip,
      designator: 'isolated',
      pins: chip.pins.map((p) => (p.name === 'GND' ? { ...p, net: 'return2' } : p)),
    },
  ]);
  const m = g.modules.find((m) => m.type === 'Board power network')!;
  let current = 0;
  for (const domainOhms of [1000, 100]) {
    const [job] = boardPowerBench(g, m, { voltage: 5, domainOhms });
    const b = boardBalance(g, m, job, await simulate(job.netlist), { domainOhms })!;
    assert.ok(b.balanced && b.current > current);
    assert.deepEqual(
      b.ports.map((p) => p.ref),
      ['consumer', 'consumer'],
    );
    current = b.current;
  }

  for (const opts of [
    { voltage: 5, domainOhms: 1 },
    { voltage: 4.3, domainOhms: 1000 },
  ]) {
    const [j] = boardPowerBench(g, m, opts);
    const b = boardBalance(g, m, j, await simulate(j.netlist), opts)!;
    assert.ok(b.balanced);
    assert.equal(b.violations.length, 2);
    assert.ok(b.violations.every((s) => s.includes(opts.domainOhms === 1 ? '输出电流' : '输入')));
  }
});
test('DCR mesh retains cross-links and parallel branches with nonzero current', async () => {
  const bead = (id: string, a: string, b: string) => ({
    ...part(id, ['1', '2'], [a, b]),
    value: '100Ω',
    description: '磁珠 DCR:100mΩ',
  });
  const g = graph([
    regulator('A', 'alpha'),
    regulator('B', 'beta'),
    bead('aa', 'alpha', 'x'),
    bead('ab', 'alpha', 'x'),
    bead('ac', 'alpha', 'y'),
    bead('ad', 'x', 'y'),
    { ...part('R1', ['1', '2'], ['x', 'GND']), value: '100Ω' },
  ]);
  const m = g.modules.find((m) => m.type === 'Board power network')!;
  const [j] = boardPowerBench(g, m, { voltage: 5 });
  const b = boardBalance(g, m, j, await simulate(j.netlist))!;
  assert.ok(b.balanced);
  assert.deepEqual(b.violations, []);
  assert.equal(b.beads.length, 4);
  assert.ok(b.beads.every((t) => Math.abs(t.current) > 1e-3));
});

test('three ground pins require matching SPST package and contact map', () => {
  const sw = {
    ...part('sw', ['4', '3', '1', '2'], ['GND', 'GND', 'GND', 'input']),
    partNumber: 'TS24CA',
    description: '轻触开关',
    value: '轻触开关',
    manufacturer: 'SHOU HAN',
    footprint: 'SMD,4.6x1.8mm',
  };
  sw.pins.forEach((p) => (p.number = p.name));
  const check = () =>
    graph([sw, part('peer', ['IO'], ['input'])]).modules.some((m) => m.type === 'Button continuity');
  assert.equal(check(), true);
  sw.pins[1].number = '2';
  assert.equal(check(), false);
});

test('transient checks accept unambiguous schematic mA fields and reject conflicting values', async () => {
  const g = graph([regulator('A', 'alpha'), cap, regulator('B', 'beta')]);
  const m = g.modules.find((t) => t.type === 'Board power network')!;
  const j = boardPowerBench(g, m, { voltage: 5 })[1];
  const plot = await simulate(j.netlist);
  for (const t of g.modules.filter((t) => m.dependencies.includes(t.id))) delete t.parameters.maxA;
  g.parts.find((p) => p.id === 'A')!.description = '输出电流:1mA;';
  g.parts.find((p) => p.id === 'B')!.description = '输出电流:1mA;输出电流:3A;';
  const peaks = boardPeaks(g, m, j, plot)!;
  assert.equal(peaks.find((p) => p.ref === 'A')?.over, true);
  assert.equal(peaks.find((p) => p.ref === 'B')?.limit, 0);
});
test('TVS loading respects ground and bias including single-line devices', async () => {
  for (const [partNumber, footprint, manufacturer, pF, pin] of [
    ['ESD5B5.0ST1G', 'SOD-523', 'onsemi', 32, 2],
    ['SP1005-01WTG', '0201', 'Littelfuse', 23, 1],
    ['SM24CANB-02HTG', 'SOT-23', 'Littelfuse', 30, 3],
  ] as const) {
    const names = pin === 3 ? ['1', '2', '3'] : ['1', '2'];
    const p = {
      ...part(
        'protect',
        names,
        names.map((n) => (+n === pin ? 'GND' : 'data' + n)),
      ),
      partNumber,
      footprint,
      manufacturer,
    };
    const g = graph([p]),
      m = g.modules.find((m) => m.type === 'ESD loading')!;
    const jobs = planSimulation(g).jobs.filter((j) => j.moduleId === m.id);
    assert.equal(jobs.length, names.length - 1);
    for (const j of jobs) {
      assert.ok(j.netlist.includes('DC ' + (pin === 1 ? 2.5 : 0) + ' AC 1'));
      const t = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!;
      assert.ok(Math.abs(t.y[0] - 20 * Math.log10(2 * Math.PI * 1e6 * pF * 1e-12)) < 1e-6);
    }
    p.pins.reverse().forEach((t, i) => (t.number = String(i + 1)));
    assert.ok(!graph([p]).modules.some((m) => m.type === 'ESD loading'));
  }
});
test('shared rails include real termination and reset RC with injected droop and recovery', async () => {
  const r = (designator: string, a: string, b: string, value: string) => ({
    ...part(designator, ['1', '2'], [a, b]),
    value,
  });
  const g = graph([
    regulator('A', 'alpha'),
    cap,
    regulator('B', 'beta'),
    r('top', 'alpha', 'bias', '100Ω'),
    r('bottom', 'bias', 'GND', '200Ω'),
    r('shunt', 'GND', 'bias', '100nF'),
    r('bad', 'beta', 'dangling', '100Ω'),
  ]);
  const m = g.modules.find((m) => m.type === 'Board power network')!;
  assert.deepEqual(m.biasNodes, ['bias']);
  for (const faultNet of [undefined, 'bias']) {
    const [op, tr] = boardPowerBench(g, m, { voltage: 5, faultNet });
    const b = boardBalance(g, m, op, await simulate(op.netlist))!;
    assert.ok(b.balanced);
    assert.ok(Math.abs(b.bias[0].ratio! - (faultNet ? 2 / 23 : 2 / 3)) < 1e-7);
    assert.equal(b.faultW > 0, !!faultNet);
    const wave = await simulate(tr.netlist);
    const t = wave.traces.find((t) => t.name === 'v(' + tr.nodes.bias + ')')!;
    const at = (x: number) => t.y[wave.x.findIndex((v) => v >= x)];
    assert.ok(at(0.00125) > 2 && at(0.0019) > 2);
    assert.equal(at(0.0014) < 0.4, !!faultNet);
  }
});
