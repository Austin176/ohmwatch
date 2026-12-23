// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { isGroundNet } from '../src/analyzer/netParsers.ts';
import { buildUniversalGraph as analyze, type GraphSource } from '../ui/src/lib/universalGraph.ts';

const part = (designator: string, pins: Record<string, string>, displayName = ''): GraphSource => ({
  designator,
  displayName,
  pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
});
const two = (ref: string, value: string, a: string, b: string) => ({
  ...part(ref, { '1': a, '2': b }),
  value,
});
const types = (parts: GraphSource[]) => analyze(parts).modules.map((m) => m.type);
test('Graph and analyzer agree on local references without merging nets or assigning pin roles by name', () => {
  const names = ['0V', 'GNDA', 'GND_ISO', 'ISO_GND', ' iso-gnd ', 'UART1_5V', 'spi12-3v3', 'I2C2_VBUS', 'GPIO7_1V8', 'ISO_GND_SENSE', 'USB1_5V'];
  const { nets } = analyze([part('J1', Object.fromEntries(names.map((name, i) => [i + 1, name])))]);
  assert.equal(nets.length, names.length);
  for (const name of names) {
    const net = nets.find((n) => n.id === name)!;
    assert.equal(net.ground, isGroundNet(name), name);
    assert.deepEqual([net.sources, net.loads], [[], []], name);
  }
  const signal = analyze([part('U1', { VIN: 'UART1_5V' }), part('U2', { OUT: 'UART1_5V' })]).nets[0];
  assert.equal(signal.loads.length, 1);
  assert.equal(signal.sources.length, 1);
});

test('Identical 0V names stay separate by board, scope and net ID', () => {
  const nets = analyze(['A', 'B'].map((boardId) => ({
    designator: 'J1',
    boardId,
    pins: [['x', '1'], ['y', '1'], ['y', '2']].map(([scope, netId], i) => ({
      number: String(i + 1), name: 'REF', net: '0V', scope, netId,
    })),
  }))).nets;
  assert.equal(nets.length, 6);
  assert.ok(nets.every((n) => n.ground && n.pins.length === 1));
});

test('Isolated supply keeps separate returns and has no common ground', () => {
  const graph = analyze([part('U1', { VIN: 'a', VOUT: 'b', GND: '0V', ISO_GND: 'ISO_GND' }, 'isolated')]);
  const m = graph.modules.find((m) => m.type === 'Isolated supply');
  assert.ok(m);
  assert.deepEqual(m.inputs, ['a', '0V']);
  assert.deepEqual(m.outputs, ['b', 'ISO_GND']);
  assert.equal(m.ground, undefined);
});

test('separate data and contact pairs do not imply a regulator', () => {
  const ports = { '1VCC': 's', '2DOUT': 'b', '3GND': 'GND', '4DIN': 'a', IN: 'x', OUT: 'y' };
  const result = types([part('X', ports)]);
  assert.ok(result.includes('Digital chain'));
  const end = analyze([part('X', { ...ports, '2DOUT': '' })]);
  assert.deepEqual(end.modules.find((m) => m.type === 'Digital chain')?.outputs, []);
  assert.ok(!result.includes('VIN-OUT'));
});
test('L pin requires an input inductor, output and feedback for boost inference', () => {
  const ic = part('X', { VIN: 'a', VOUT: 'b', FB: 'b', L: 'c', GND: 'GND' });
  assert.ok(types([ic, two('L3', '1uH', 'a', 'c')]).includes('Boost'));
  assert.ok(!types([ic, two('L3', '1uH', 'b', 'c')]).includes('Boost'));
});
test('a charger and buck can coexist on a single PMIC', () => {
  const ic = { ...part('X', { IN: 'in', BAT: 'bat', SW: 'sw', ILIM: 'GND', ISET: 'GND', GND: 'GND' }), partNumber: 'BQ25120AYFPR' };
  const found = types([ic, two('L4','1uH','sw','rail')]);
  assert.ok(found.includes('Charger') && found.includes('Buck'));
});
const buck = [
  part('chip', { VIN: 'supply', GND: 'return', SW: 'switching', FB: 'sense', EN: 'control', PG: 'good' }),
  two('choke', '1uH', 'switching', 'rail'),
  two('bulk', '22uF', 'rail', 'return'),
  two('bypass', '100 nF', 'supply', 'return'),
  two('top', '3k', 'rail', 'sense'),
  two('low', '1k', 'sense', 'return'),
];
test('Buck, divider, RLC values survive scrambling and respond to physical changes', () => {
  const before = JSON.stringify(buck);
  const model = (ps: GraphSource[]) => analyze(ps).modules.find((m) => m.type === 'Buck')!;
  const original = model(buck);
  assert.equal(original.parameters.ratio, 0.25);
  assert.equal(original.parameters.L, 1e-6);
  assert.ok(Math.abs(original.parameters.Cin - 1e-7) < 1e-18);
  for (let seed = 1; seed <= 16; seed++) {
    const changed = buck
      .map((p, i) => ({
        ...p,
        partNumber: 'vendor' + seed + i,
        designator: 'X' + (i * 17 + seed),
        page: String(i % 2),
        pins: p.pins?.map((e) => ({ ...e, net: seed.toString(36) + e.net.split('').reverse().join('') })),
      }))
      .reverse();
    assert.deepEqual(model(changed).parameters, original.parameters);
  }
  assert.equal(model([...buck.slice(0, -1), two('low', '3k', 'sense', 'return')]).parameters.ratio, 0.5);
  assert.ok(
    Math.abs(model([...buck, two('extra', '22uF', 'rail', 'return')]).parameters.Cout - 44e-6) < 1e-15,
  );
  assert.equal(JSON.stringify(buck), before);
});
test('Buck breaks and shorts are localized', () => {
  assert.ok(!types(buck.filter((p) => p.designator !== 'choke')).includes('Buck'));
  const damaged = [
    part('chip', { VIN: 'return', GND: 'return', SW: 'switching', EN: '' }),
    ...buck.slice(1).filter((p) => p.designator !== 'bulk'),
  ];
  const m = analyze(damaged).modules.find((m) => m.type === 'Buck')!;
  assert.match(m.missing.join(','), /悬空/);
  assert.match(m.missing.join(','), /输出电容/);
  assert.match(m.missing.join(','), /同网/);
  assert.equal(m.simulatable, false);
});
test('RC-low, RC-high, RLC, divider, missing ground, DNP and zero ohm', () => {
  const r = two('first', '1k', 'input', 'out'),
    c = two('second', '1uF', 'out', 'GND');
  assert.ok(
    Math.abs(analyze([r, c]).modules.find((m) => m.type === 'RC-low')!.parameters.fc - 159.154943) < 1e-5,
  );
  assert.ok(
    types([
      { ...r, value: '10nF' },
      { ...c, value: '5k' },
    ]).includes('RC-high'),
  );
  assert.ok(types([two('r', '1k', 'in', 'input'), { ...r, value: '10mH' }, c]).includes('RLC'));
  assert.ok(types([r, { ...c, value: '5k' }]).includes('Divider'));
  assert.deepEqual(types([r, { ...c, fitted: false }]), []);
  assert.deepEqual(types([r, two('second', '1uF', 'out', 'floating')]), []);
  assert.deepEqual(types([{ ...r, value: '0Ω' }]), ['Boundary']);
});
test('board and sheet scope, NC, conflicting units and duplicate physical pins', () => {
  const a = two('a', '1uF', 'V', 'AGND'),
    b = two('b', '2uF', 'V', 'DGND');
  assert.equal(analyze([a, b]).nets.length, 3);
  assert.equal(
    analyze([a, b].flatMap((p) => ['left', 'right'].map((boardId) => ({ ...p, boardId })))).nets.length,
    6,
  );
  assert.equal(
    analyze([a, b].map((p) => ({ ...p, pins: p.pins?.map((e) => ({ ...e, scope: p.designator })) }))).nets
      .length,
    4,
  );
  const unit = part('u', { VDD: 'power', NC: '', GND: 'reference' });
  unit.pins![1].noConnect = true;
  const split = analyze(unit.pins!.map((pin, i) => ({ ...unit, page: String(i), pins: [pin] })));
  assert.equal(split.parts.length, 1);
  assert.equal(split.nets.length, 2);
  assert.ok(!analyze([a, a]).parts[0].fitted);
  assert.ok(!analyze([a, { ...a, value: '4uF' }]).parts[0].fitted);
  assert.deepEqual(types([part('u', {}), part('mystery', { X: 'foo', Y: 'bar' })]), []);
});
test('Boost, LDO, multiple power stages, PG/enable dependency and cross-module feedback', () => {
  const boost = [
    part('boost', { VIN: 'raw', SW: 'switch', GND: 'GND', OUT: 'rail', PG: 'enable', EN: 'loop' }),
    two('coil', '100uH', 'raw', 'switch'),
  ];
  const tree = analyze([
    ...boost,
    part('middle', { VIN: 'rail', EN: 'enable', OUT: 'intermediate', GND: 'GND' }, 'LDO'),
    part('last', { VIN: 'intermediate', OUT: 'loop', GND: 'GND' }, 'LDO'),
  ]);
  assert.deepEqual(
    tree.modules.map((m) => m.type),
    ['Boost', 'LDO', 'LDO'],
  );
  assert.ok(tree.modules.every((m) => m.feedback));
  assert.ok(tree.modules.every((m) => !m.simulatable));
});
test('analog and drive candidates remain separate from executable models', () => {
  const amplifier = part('op', { 'IN+': 'v', 'IN-': 'fb', OUT: 'out', VSS: 'GND' });
  const rf = two('fb', '1k', 'out', 'fb');
  assert.ok(types([amplifier, rf, two('r', '1k', 'in', 'fb')]).includes('Inverting'));
  assert.ok(types([amplifier, rf, two('r', '1k', 'GND', 'fb')]).includes('Non-inverting'));
  assert.ok(types([part('op', { 'IN+': 'v', 'IN-': 'out', OUT: 'out' })]).includes('Follower'));
  assert.ok(types([amplifier, two('shunt', '10mΩ', 'v', 'fb')]).includes('Current sense'));
  const devices = [
    part('q', { G: 'gate', S: 'GND', D: 'out' }, 'NMOS'),
    part('q2', { B: 'b', E: 'GND', C: 'c' }, 'NPN'),
    part('led', { A: 'mid', K: 'GND' }, 'LED'),
    two('limit', '330Ω', 'out', 'mid'),
    part('rectifier', { A: 'in', K: 'supply' }),
  ];
  assert.deepEqual(types(devices), ['NMOS', 'BJT', 'LED limiter', 'Diode']);
  assert.ok(!analyze(devices).modules.some((m) => m.simulatable));
});
test('feedback estimate requires unambiguous profile evidence and correct arm orientation', () => {
  const chip = { ...buck[0], partNumber: 'MP1584EN' };
  const get = (p: GraphSource, arms: GraphSource[]) =>
    analyze([p, ...buck.slice(1, 4), ...arms]).modules.find((m) => m.type === 'Buck')!.parameters;
  const arms = buck.slice(-2);
  assert.equal(get(chip, arms).Vout, undefined);
  const identified = { ...chip, lcscId: 'C14259' };
  assert.equal(get(identified, arms).Vout, 3.2);
  assert.ok(
    Math.abs(
      get(identified, [
        { ...arms[0], value: '1k' },
        { ...arms[1], value: '3k' },
      ]).Vout -
        0.8 / 0.75,
    ) < 1e-9,
  );
  assert.equal(get(identified, [...arms, two('extra', '3k', 'sense', 'rail')]).Vout, undefined);
});
test('LDO evidence requires an identified family and supply connections', () => {
  const pins = { IN: 'a', GND: 'GND', OUT: 'b' };
  for (const partNumber of ['TLV70433DBVR', 'XC6206P182MR', 'ME6217C33M5G']) {
    const ic = { ...part('X', pins), partNumber };
    assert.ok(types([ic]).includes('LDO'));
    assert.ok(!types([{ ...ic, partNumber: partNumber + 'X' }]).includes('LDO'));
    assert.ok(!types([{ ...part('X', { IN: 'a', OUT: 'b' }), partNumber }]).includes('LDO'));
  }
});

test('numbered returns preserve roles and isolation on arbitrary real nets', () => {
  const g = analyze([part('U', {VIN:'in', OUT:'out', GND1:'A', GND2:'B'}, 'isolated'),
    part('X', {AGND:'C', DGND:'D', ISO_GND:'E'})]);
  assert.deepEqual(g.nets.filter(n => n.ground).map(n => n.id), ['A','B','C','D','E']);
  assert.deepEqual(g.modules.find(m => m.type === 'Isolated supply')?.outputs, ['out','B']);
  assert.deepEqual(g.parts[1].endpoints.map(e => e.role), ['AGND','DGND','ISOGND']);
});

test('regulator inputs require one producer on exactly the same return', () => {
  const stage = (ref:string, VIN:string, OUT:string, GND:string) => part(ref, {VIN,OUT,GND}, 'LDO');
  const first = stage('A','raw','mid','AGND'), last = stage('B','mid','low','AGND');
  const valid = analyze([first,last]);
  assert.deepEqual(valid.modules[1].dependencies, [valid.modules[0].id]);
  for (const parts of [[stage('C','raw','mid','DGND'), last], [first,last,stage('D','raw','mid','AGND')]]) {
    const m = analyze(parts).modules.find(m => m.refs[0] === 'B')!;
    assert.deepEqual(m.dependencies, []);
    assert.ok(m.missing.some(s => s.includes('UNKNOWN')));
  }
});

test('multi-unit package and pin conflicts retain evidence without active connectivity', () => {
  const a = {...part('U',{A:'n'}), footprint:'SO8'};
  const b = {...part('U',{A:'m'}), footprint:'QFN'};
  const g = analyze([a,b]);
  assert.equal(g.parts[0].fitted, false);
  assert.equal(g.parts[0].endpoints.length, 2);
  assert.ok(g.nets.every(n => !n.members.length));
  assert.ok(g.parts[0].issues.some(i => i.includes('封装')));
  const pad = {designator:'U', pinNumber:'1', net:'m', xMil:0,yMil:0,layer:1};
  assert.equal(analyze([a],[pad]).parts[0].fitted,false);
});

test('unknown islands use actual signal adjacency only and stay unclassified', () => {
  const stages = ['a','b'].map(x => part(x,{VIN:'raw', OUT:x, GND:'GND'},'LDO'));
  const island = [part('X',{X:'a',Y:'link'}), part('Y',{X:'link',Y:'GND'})];
  const g = analyze([...stages,...island,part('Z',{X:'GND'})]);
  assert.equal(g.parts[3].adjacentModule,g.modules[0].id);
  assert.equal(g.parts[4].adjacentModule,'UNKNOWN');
  assert.ok(g.unclassified.includes('X'));
  const ambiguous = analyze([...stages,...island,part('W',{X:'link',Y:'b'})]);
  assert.equal(ambiguous.parts[2].adjacentModule,'UNKNOWN');
  assert.equal(ambiguous.modules.length,2);
});

test('an isolated secondary can supply only a regulator with its own return', () => {
  const supply = part('A', {VIN:'raw', GND1:'pri', OUT:'mid', GND2:'sec'}, 'isolated');
  for (const GND of ['pri','sec']) {
    const g = analyze([supply,part('B',{VIN:'mid',OUT:'low',GND},'LDO')]);
    assert.deepEqual(g.modules[1].dependencies, GND === 'sec' ? [g.modules[0].id] : []);
  }
});
