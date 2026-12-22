// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { originalDeck, originalModel, type PortSetting } from '../ui/src/lib/originalCircuit.ts';
import { passive } from '../ui/src/lib/spice.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { parseModels } from '../ui/src/lib/edaCircuit.ts';

function part(designator: string, partNumber: string, nets: string[], names: string[] = [], value?: string) {
  return {
    designator,
    partNumber,
    value,
    pins: nets.map((net, i) => ({ net, number: String(i + 1), name: names[i] ?? String(i + 1) })),
  };
}
const drive = [{ net: 'in', value: '5' }];
test('original nets are numbered safely; same names join, inputs and geometry stay intact', async () => {
  const parts = [part('R1', '', ['in', 'out+'], [], '1kΩ'), part('R2', '', ['out+', 'GND'], [], '1kΩ')];
  const before = structuredClone(parts);
  const models = parts.map((p) => originalModel(p, new Map())!);
  const { input, nodes } = originalDeck(models, drive, 'op', '');
  const r = await simulate(input);
  assert.equal(r.traces.find((t) => t.name === 'v(' + nodes.get('out+') + ')')?.y[0], 2.5);
  assert.deepEqual(parts, before);
  assert.throws(() => originalDeck(models, [...drive, ...drive], 'op', ''));
  assert.throws(() => originalDeck(models, [{ net: 'in', value: '5\n.end' }], 'op', ''));
});

test('models require a physical port and an explicit user load; local models take priority', async () => {
  const cpu = part('U1', 'K230', ['in', 'GND', 'data'], ['VDD0P8_CORE', 'VSS', 'D0']);
  const load = (s: PortSetting) => originalModel(cpu, new Map(), s)!;
  assert.deepEqual(load({}).ports, ['in']);
  assert.throws(() => originalDeck([load({})], drive, 'op', ''));
  const result = await simulate(originalDeck([load({ resistance: '1000' })], drive, 'op', '').input);
  assert.equal(result.traces.find((t) => t.name === 'i(vdrive1)')?.y[0], -0.005);
  const sw = part('SW1', 'TS-KG07U', ['in', 'GND']);
  const custom = parseModels('.SUBCKT TS-KG07U 1 2\nR1 1 2 5\n.ends');
  assert.equal(originalModel(sw, custom)?.category, 'SUBCKT');
  assert.equal(originalModel({ ...sw, partNumber: 'unknown' }, custom), undefined);
  assert.equal(originalModel({ ...sw, pins: sw.pins.slice(1) }, new Map()), undefined);
});

test('DC buck needs a real inductor, correct feedback and enable', async () => {
  const buck = part(
    'U8',
    'TPS6282518DMQR',
    ['en', 'pg', 'out', 'GND', 'sw', 'in'],
    ['EN', 'PG', 'FB', 'GND', 'SW', 'VIN'],
  );
  const m = originalModel(buck, new Map())!;
  const l = originalModel(part('L4', '', ['sw', 'out'], [], '470nH'), new Map())!;
  const sources = [...drive, { net: 'en', value: '1.8' }];
  assert.throws(() => originalDeck([m], sources, 'op', ''));
  assert.throws(() => originalDeck([m, l], drive, 'op', ''));
  assert.throws(() => originalDeck([m, l], sources, 'tran', '1u 1m'));
  for (const val of ['1.8', '0']) {
    sources[1].value = val;
    const { input, nodes } = originalDeck([m, l], sources, 'op', '');
    const r = await simulate(input);
    assert.ok(Math.abs(r.traces.find((t) => t.name === 'v(' + nodes.get('out') + ')')!.y[0] - Number(val)) < 1e-6);
  }
});

test('manual port order supports unrelated MPN, sparse pins, isolated return and safe names', async () => {
  const lib = parseModels('.subckt DIV VIN V_OUT RET\nR1 VIN V_OUT 1k\nR2 V_OUT RET 1k\n.ends');
  const chip = part('IC-7', 'OTHER', ['VSS', '', 'in', '/out 1']);
  const bind = (pins: string[]) => originalModel(chip, lib, { binding: { kind: 'X:DIV', pins } });
  for (const pins of [
    ['3', '4'],
    ['3', '2', '1'],
    ['3', '3', '1'],
    ['3', '8', '1'],
  ])
    assert.equal(bind(pins), undefined);
  const resistor = part('R2', '', ['/out 1', 'VSS'], [], '1R5');
  assert.equal(passive(resistor), undefined);
  assert.deepEqual(originalModel(resistor, lib)?.labels, ['/out 1', 'VSS']);
  const model = bind(['3', '4', '1'])!;
  const sink = (value: string) =>
    originalModel(part('J2', '', ['/out 1', 'VSS']), lib, { binding: { kind: 'I', pins: ['1', '2'], value } });
  assert.equal(sink('1\n.end'), undefined);
  const { input, nodes } = originalDeck([model, sink('1e-3')!], drive, 'op', '', 'VSS');
  const r = await simulate(input);
  assert.equal(r.traces.find((t) => t.name === 'v(' + nodes.get('/out 1') + ')')?.y[0], 2);
  assert.throws(() =>
    originalDeck([model, originalModel(part('R1', '', ['in', 'GND'], [], '4K7')!, lib)!], drive, 'op', '', 'VSS'),
  );
  assert.equal(originalModel(part('R1', '', ['in', 'VSS'], [], '4K7'), lib)?.category, '4.7K');
  assert.equal(originalModel(part('C1', '', ['in', 'VSS'], [], '2u2F'), lib)?.category, '2.2u');
  assert.throws(() => parseModels('.subckt DIV VIN vin\nR1 VIN vin 1k\n.ends'));
});
