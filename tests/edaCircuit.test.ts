// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSymbols,
  matchPart,
  parseModels,
  extract,
  restoreSheet,
  type Part,
} from '../ui/src/lib/edaCircuit.ts';
import { compile, device, networks } from '../ui/src/lib/schematic.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { deck } from '../ui/src/lib/spice.ts';
import { railDeck, readRailCsv } from '../ui/src/lib/pspiceRail.ts';
import { k230Rails } from '../ui/src/lib/k230Rails.ts';

const pins = (...names: string[]) => names.map((net, i) => ({ net, name: '', number: String(i + 1) }));
const lib = '.SUBCKT IC100 3 1 2\nR1 3 1 1k\nR2 1 2 1k\n.ends IC100';
const chip = { designator: 'U1', partNumber: 'IC100', pins: pins('OUT', 'GND', 'VIN') };

test('EDA: merge units, enforce exact physical pin map, reject embedded control and file directives', () => {
  const units = mergeSymbols([
    { ...chip, pins: chip.pins.slice(0, 2) },
    { ...chip, pins: chip.pins.slice(2) },
  ]);
  assert.deepEqual(units, [chip]);
  const models = parseModels(lib);
  assert.equal(matchPart({ ...chip, partNumber: 'IC101' }, models), undefined);
  assert.equal(matchPart({ ...chip, pins: pins('A', 'B') }, models), undefined);
  assert.equal(matchPart({ ...chip, pins: pins('A', 'B', '') }, models), undefined);
  for (const line of ['.control', '.include abc', '.lib file', 'shell abc', '$CDNENCSTART_ADV2'])
    assert.throws(() => parseModels(lib.replace('R1 3 1 1k', line)));
  assert.throws(() => parseModels(lib + '\n' + lib));
  assert.throws(() => parseModels(lib.replace('3 1 2', '3 1 1')));
});

test('EDA: extracted subcircuit survives JSON restore, ngspice verifies pin order and loading', async () => {
  const models = parseModels(lib);
  const ic = matchPart(chip, models)!;
  const r = matchPart({ designator: 'R1', value: '1kΩ', pins: pins('OUT', 'GND') }, models)!;
  const source = { ...device('V', 'V1', 0, 0), labels: ['VIN', '0'] };
  const sheet = extract([ic, source, r], 'example');
  assert.deepEqual(ic.labels, ['VIN', 'OUT', 'GND']);
  const restored = restoreSheet(JSON.parse(JSON.stringify(sheet)));
  assert.deepEqual(compile(restored), compile(sheet));
  assert.throws(() => restoreSheet({ ...sheet, wires: [['X.1', 'R1.1']] }));
  const op = await simulate(deck(compile(restored), 'op', ''));
  const node = networks(restored).get('R1.1');
  assert.ok(Math.abs(op.traces.find((t) => t.name === 'v(' + node + ')')!.y[0] - 5 / 3) < 1e-8);
});

test('K230: load preset requires matching feedback, output network and decoupling', () => {
  const parts: Part[] = [
    {
      designator: 'U1',
      partNumber: 'K230',
      pins: 'G12 H12 J12 H8 J8 H9 J9 H10 J10'.split(' ').map((number) => ({ number, name: '', net: 'ACC_0V8' })),
    },
    {
      designator: 'U6',
      partNumber: 'TPS62867RQYR',
      pins: pins('GND', 'GND', 'SYS_5V', 'PMU_EN', 'CORE_PG', 'VSET6', 'SW6', 'ACC_0V8', 'ACC_0V8'),
    },
    { designator: 'L2', partNumber: 'XAL4020-221MEC', value: '220nH', pins: pins('SW6', 'ACC_0V8') },
    { designator: 'R48', value: '12.1kΩ', pins: pins('GND', 'VSET6') },
    ...Array.from({ length: 19 }, (_, i) => ({
      designator: 'C' + i,
      value: i < 10 ? '100nF' : i < 15 ? '10uF' : i < 17 ? '1uF' : i === 17 ? '47uF' : '22uF',
      pins: pins('GND', 'ACC_0V8'),
    })),
  ];
  const [rail] = k230Rails(parts);
  assert.equal(rail.net, 'ACC_0V8');
  assert.match(railDeck(rail, 'staged'), /\+ 2124\.32u 4/);
  assert.match(railDeck(rail, 'nominal'), /\+ 2100\.2u 4/);
  assert.match(railDeck(rail, 'stress'), /\+ 2100\.4u 4/);
  assert.throws(() => railDeck(rail, 'unknown'));
  const step = rail.conditions('single'),
    staged = rail.conditions('staged');
  assert.equal(
    Object.values(step.loadsA).reduce((a, b) => a + b),
    4,
  );
  step.dynamic.controller.steps = 4;
  assert.deepEqual(step, staged);
  assert.deepEqual(k230Rails(parts.slice(0, -1)), []);
  parts[1].pins![8].net = 'SW6';
  assert.deepEqual(k230Rails(parts), []);
});

test('external rail CSV preserves extrema and rejects gaps, reversed time or incorrect probe', () => {
  const rows = Array.from({ length: 20101 }, (_, i) => [(209900 + i) / 1e8, i === 1000 ? 0.733 : 0.8].join(','));
  const csv = 'Time (s),V(PIN)\n' + rows.join('\n');
  const r = readRailCsv(csv);
  assert.equal(r.min, 0.733);
  assert.ok(r.plot.traces[0].y.includes(r.min));
  assert.throws(() => readRailCsv(csv.replace('V(PIN)', 'V(OUT)')));
  assert.throws(() => readRailCsv(csv.replace(rows[500] + '\n', '')));
  assert.throws(() => readRailCsv(csv + '\n0,0.1'));
  assert.throws(() => readRailCsv(csv.slice(0, -1000)));
});
