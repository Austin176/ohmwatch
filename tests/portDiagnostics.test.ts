// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph as graph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation as plan, type SimulationJob } from '../ui/src/lib/universalSimulation.ts';
import { normalizeLocalModel, parseModels } from '../ui/src/lib/edaCircuit.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { capNgspiceMemory } from '../ui/src/lib/spiceMemory.ts';
import { deck } from '../ui/src/lib/spice.ts';

function chip(designator: string, ports: Record<string, string>, partNumber?: string): GraphSource {
  return {
    designator,
    partNumber,
    pins: Object.entries(ports).map(([name, net], i) => ({ number: String(i + 1), name, net })),
  };
}
const pair = (id: string, value: string, a: string, b: string) => ({ ...chip(id, { 1: a, 2: b }), value });
async function trace(j: SimulationJob) {
  const p = await simulate(j.netlist);
  assert.deepEqual(p.warnings, []);
  return p.traces.find((t) => t.name === j.probe)!.y;
}
test('WASM memory declared maximum is enforced by the runtime and changed layouts fail closed', async () => {
  const fixture = Uint8Array.of(
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    5,
    7,
    1,
    1,
    128,
    32,
    128,
    128,
    2,
    7,
    5,
    1,
    1,
    109,
    2,
    0,
  );
  capNgspiceMemory(fixture);
  const mod = await WebAssembly.instantiate(fixture);
  const memory = mod.instance.exports.m as WebAssembly.Memory;
  assert.throws(() => memory.grow(4097), RangeError);
  assert.throws(() => capNgspiceMemory(fixture));
  await assert.rejects(simulate('x'.repeat(8000001)), /网表/);
  const p = await simulate(deck('Vtest t 0 1\nRa t 0 10', 'op', ''));
  assert.ok(p.traces.some((t) => t.name === 'v(t)' && t.y[0] === 1));
});
test('bare primitive cards require numeric parameters and preserve electrical role order', async () => {
  const lib = normalizeLocalModel('transistor.mod', '.model abc PNP (BF=120\n+ IS=1e-15)');
  assert.deepEqual(parseModels(lib).get('ABC')?.pins, ['C', 'B', 'E']);
  const p = await simulate(
    deck(lib + '\nX1 out b rail abc\nV1 rail 0 3.3\nR1 b 0 10k\nR2 out 0 1k', 'op', ''),
  );
  assert.ok(p.traces.find((t) => t.name === 'v(out)')!.y[0] > 3);
  for (const input of [
    '.model test D IS=1e-10\n.include a',
    '.model test D IS={x}',
    '.model x PMOS (VTO=1)\n.end',
  ])
    assert.throws(() => normalizeLocalModel('test.lib', input));
  for (const file of ['t.s2p', 'test.ibs']) assert.throws(() => normalizeLocalModel(file, ''), /外部/);
});
test('three pad inductor with a genuine NC is retained, a third connected functional pad is not ignored', () => {
  const p = { ...chip('part', { NC: '', A: 'a', B: 'b' }), value: '33uH' };
  const g = graph([p]);
  assert.equal(g.parts[0].endpoints.length, 3);
  assert.deepEqual(g.parts[0].nodes, ['a', 'b']);
  assert.equal(g.parts[0].kind, 'L');
  assert.notEqual(
    graph([{ ...chip('part', { sense: 'c', A: 'a', B: 'b' }), value: '33uH' }]).parts[0].kind,
    'L',
  );
});
test('a zero-ohm link has a local current probe and never merges board nets', async () => {
  const g = graph([{ ...pair('x', '0Ω', 'a', 'b'), partNumber: 'part', footprint: '0402' }]);
  const [j, drop] = plan(g, { currentA: 0.2 }).jobs;
  assert.equal(drop.scenario, '跳线压降');
  const values = await trace(drop);
  assert.equal(values.length, 50);
  assert.ok(Math.abs(values.at(-1)! - 0.01) < 1e-9);
  assert.equal(g.nets.length, 2);
  assert.ok(j.diagnostic);
  assert.ok(Math.abs((await trace(j)).at(-1)! - 0.2) < 1e-9);
});
test('isolated differential stimulus does not instantiate any link to the primary reference', async () => {
  const g = graph([
    { ...chip('x', { VIN: 's', GND: 'pri', VOUT: 'o', GNDiso: 'sec' }), displayName: 'Isolated DC-DC' },
    pair('bulk', '1uF', 'o', 'sec'),
  ]);
  const j = plan(g).jobs.find((j) => j.refs.includes('x'))!;
  assert.equal(j.nodes.pri, undefined);
  assert.equal(j.nodes.sec, '0');
  assert.ok(j.diagnostic);
  assert.ok(Math.abs(10 ** ((await trace(j))[0] / 20) - 1000 / 1001) < 1e-7);
});
test('two-terminal +/- does not pull the entire ground net into a comparator', () => {
  const g = graph([
    chip('x', { '+': 'a', '-': 'GND' }),
    pair('series', '1k', 'a', 'in'),
    pair('other', '1k', 'b', 'GND'),
  ]);
  assert.deepEqual(g.modules.find((m) => m.type === 'Polarized port')?.refs, ['x', 'series']);
});
test('CAN logic is distinct from a UART and split grounds are not shorted', async () => {
  const g = graph([chip('x', { TXD: 'a', RXD: 'b', CANH: 'c', CANL: 'd', GND1: 'r', GND2: 't' }, 'can')]);
  assert.ok(!g.modules.some((m) => m.type === 'UART'));
  const jobs = plan(g).jobs;
  assert.equal(jobs.length, 2);
  for (const j of jobs) {
    assert.ok(j.diagnostic);
    assert.match(j.assumption, /分裂/);
    assert.equal(j.nodes.r, undefined);
    assert.equal(j.nodes.t, undefined);
    await trace(j);
  }
});
test('load envelope uses the specified full scale and refuses duplicate loads', async () => {
  const g = graph([{ ...chip('s', { VIN: 'v', GND: 'g', OUT: 'out' }), displayName: 'LDO' }]);
  const jobs = plan(g, { sweepA: 0.012 }).jobs.filter((j) => j.scenario);
  assert.equal(jobs.length, 2);
  assert.match(jobs[0].netlist, /\.dc Iload 0 0.012 /i);
  for (const j of jobs) await trace(j);
  assert.equal(plan(g, { sweepA: 0.012, loadOhms: 100 }).jobs.length, 0);
});
test('numbered phases retain their own enable, coil, output and feedback', async () => {
  const reg = chip('pmic', {
    VIN1: 'in',
    VIN2: 'in',
    EN1: 'a',
    EN2: 'b',
    LX1: 's1',
    LX2: 's2',
    FB1: 'f1',
    FB2: 'f2',
    GND: 'ret',
  });
  const g = graph([
    reg,
    pair('bypass', '10uF', 'in', 'ret'),
    ...['1', '2'].flatMap((n) => [
      pair('coil' + n, '1uH', 's' + n, 'o' + n),
      pair('out' + n, '10uF', 'ret', 'o' + n),
      pair('hi' + n, '10k', 'o' + n, 'f' + n),
      pair('lo' + n, '5k', 'f' + n, 'ret'),
    ]),
  ]);
  const rails = g.modules.filter((m) => m.type === 'Buck');
  assert.equal(rails.length, 2);
  const p = plan(g);
  for (const m of rails) {
    const n = m.parameters.channel;
    assert.deepEqual(m.outputs, ['o' + n]);
    assert.ok(m.controls.includes('f' + n));
    const jobs = p.jobs.filter((j) => j.moduleId === m.id);
    assert.equal(jobs.length, 3);
    assert.ok(jobs.every((j) => j.refs.includes('coil' + n) && !j.refs.includes('coil' + (3 - n))));
    await trace(jobs[0]);
  }
});
test('port-only charge injection uses actual bypass and does not count the charger as instantiated', async () => {
  const g = graph([
    chip('ic', { BAT: 'b', GND: 'r', PROG: 'x', VCC: 'v' }, 'charger'),
    pair('cap', '10uF', 'b', 'r'),
  ]);
  const m = g.modules.find((m) => m.type === 'Charger')!;
  const j = plan(g).jobs.find((j) => j.moduleId === m.id)!;
  assert.deepEqual(j.refs, ['cap']);
  const peak = Math.max(...(await trace(j)));
  assert.ok(peak > 0.009 && peak < 0.011);
});
test('unloaded channel without LX link is not a buck-boost', () => {
  const ic = chip('x', { VIN: 'a', VOUT: 'b', GND: 'r', LX1: 'x', LX2: 'y', FB: 'fb' });
  assert.ok(!graph([ic]).modules.some((m) => m.type === 'Buck-Boost'));
  const g = graph([ic, pair('coil', '1uH', 'x', 'y')]);
  assert.ok(g.modules.some((m) => m.type === 'Buck-Boost'));
});

test('MCP differential load requires matching package and both physical pins', async () => {
  const part = {
    ...chip(
      'U',
      { TXD: 'tx', VSS: 'GND', VDD: '5V', RXD: 'rx', VIO: '3V3', CANL: 'l', CANH: 'h', STBY: 's' },
      'MCP2562FD-E/SN',
    ),
    footprint: 'SOIC-8',
  };
  const find = () => plan(graph([part])).jobs.find((j) => j.probe === 'v(diff)')!;
  const j = find();
  assert.match(j.netlist, /Cdiff p0 p1 10p/);
  assert.doesNotMatch(j.netlist, /Cpin/);
  assert.ok(Math.abs((await trace(j)).at(-1)! - 0.375) < 1e-6);
  part.pins![5].number = '9';
  assert.doesNotMatch(find().netlist, /Cdiff/);
});
