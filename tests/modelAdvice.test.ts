// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { adviceInput, matchesPart, publicPart, suggestedBinding } from '../ui/src/lib/modelAdvice.ts';
import { parseModels } from '../ui/src/lib/edaCircuit.ts';
import { adviceBatches, advicePrompt, reviewAdvice } from '../ui/src/lib/modelAdvice.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { originalDeck, originalModel } from '../ui/src/lib/originalCircuit.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

const p = {
  designator: 'U17',
  lcscId: 'C49851',
  partNumber: 'INA226AIDGSR',
  pins: [
    { number: '7', name: 'GND', net: 'GND' },
    { number: '6', name: 'VS', net: 'PRIVATE_RAIL' },
    { number: '8', name: 'IN', net: '' },
  ],
};
const lib = parseModels('.subckt LOAD VS GND\nRprivate VS GND 1000\n.ends');

test('catalog lookup excludes conflicting or fuzzy device identities and private payloads', () => {
  const hit = { partNumber: 'ina226aidgsr', lcscId: 'C49851', manufacturer: 'TI' };
  assert.ok(matchesPart(p, hit));
  assert.ok(!matchesPart(p, { ...hit, lcscId: 'C4985' }));
  assert.ok(!matchesPart(p, { ...hit, partNumber: 'INA226' }));
  assert.equal(publicPart({ ...p, lcscId: 'C991234567' }).lcscId, undefined);
  assert.equal(adviceInput(p, lib, { ...hit, partNumber: 'INA226' }).catalog, undefined);
  const input = adviceInput(p, lib, hit);
  assert.equal(input.catalog?.manufacturer, 'TI');
  assert.doesNotMatch(JSON.stringify(input), /PRIVATE_RAIL|U17|Rprivate/);
  assert.deepEqual(input.models, [{ name: 'LOAD', ports: ['VS', 'GND'] }]);
});

test('AI cannot set SI values, create models, or map ambiguous, missing or disconnected pins', () => {
  const suggest = (kind: string, pins: string[]) =>
    suggestedBinding(p, lib, { kind, pins, reason: '', value: '1000' });
  assert.deepEqual(suggest('I', ['6', '7']), { kind: 'I', pins: ['6', '7'] });
  assert.deepEqual(suggest('X:LOAD', ['6', '7']), { kind: 'X:LOAD', pins: ['6', '7'] });
  for (const kind of ['X:UNKNOWN', 'V', '.include', 'X:LOAD\n.end'])
    assert.equal(suggest(kind, ['6', '7']), undefined);
  for (const pins of [['6'], ['7', '7'], ['6', '8'], ['6', '9']]) assert.equal(suggest('X:LOAD', pins), undefined);
});

test('external AI gets only eligible devices, anonymous connectivity and local model headers', () => {
  const parts = [
    p, { ...p, designator: 'B2' }, { ...p, designator: 'U2', value: 'DNP' },
    { ...p, designator: 'U3', addIntoBom: false }, { ...p, designator: 'U4' },
    { ...p, designator: 'U5', pins: p.pins.slice(0, 1) },
    { ...p, designator: 'U6', uniqueId: 'x' }, { ...p, designator: 'U6', uniqueId: 'y' },
    { ...p, designator: 'U7' }, { ...p, designator: 'U8', pins: [p.pins[0], { ...p.pins[1], name: 'NC' }] },
  ];
  const { pages: batches, excluded } = adviceBatches(buildUniversalGraph(parts), new Set(['U4']), ['U7']);
  assert.deepEqual(excluded.identity, ['U6', 'U6', 'U7']);
  assert.deepEqual(excluded.placement, ['U2', 'U3']);
  assert.deepEqual(excluded.connection, ['U5', 'U8']);
  assert.deepEqual(adviceBatches(buildUniversalGraph([p]), new Set(), [], ['U17.6']).pages, []);
  assert.deepEqual(batches.flat().map(x => x.designator), ['U17', 'B2']);
  const text = advicePrompt(batches[0], lib, 'session1', 'zh');
  assert.doesNotMatch(text, /PRIVATE_RAIL|U17|B2|Rprivate|\.subckt|session2/);
  assert.match(text, /INA226AIDGSR/);
  assert.match(text, /"ports":\["VS","GND"\]/);
  assert.equal(text.match(/"node":"N2"/g)?.length, 2);
  const many = Array.from({ length: 35 }, (_, i) => ({ ...p, designator: 'A' + i }));
  const { pages } = adviceBatches(buildUniversalGraph(many), new Set());
  assert.ok(pages.length > 1);
  assert.deepEqual(pages.flat().map(x => x.designator), many.map(x => x.designator));
});

test('external mapping proposals are scoped, data only, and independently checked before simulation', async () => {
  const [batch] = adviceBatches(buildUniversalGraph([p, { ...p, designator: 'U2' }]), new Set()).pages;
  const proposal = { id: 'P1', kind: 'X:LOAD', pins: ['6', '7'], reason: 'VS and return' };
  const read = (rows: unknown[], request = 'session1') =>
    reviewAdvice(JSON.stringify({ request, rows }), batch, lib, 'session1');
  const [load, unknown] = read([proposal, { id: 'P2', kind: '', pins: [], reason: 'Need datasheet' }]);
  assert.equal(unknown.binding, undefined);
  assert.equal(unknown.reason, 'Need datasheet');
  assert.equal(load.ref, 'U17');
  assert.deepEqual(load.binding, { kind: 'X:LOAD', pins: ['6', '7'] });
  assert.throws(() => read([proposal], 'stale'));
  assert.throws(() => read([proposal, proposal]));
  assert.throws(() => read([{ ...proposal, id: '__proto__' }]));
  assert.throws(() => read([{ ...proposal, value: '0.01' }]));
  assert.throws(() => read([{ ...proposal, netlist: '.include bad' }]));
  assert.throws(() => reviewAdvice('x'.repeat(65537), batch, lib, 'session1'));
  for (const invalid of [{ pins: ['6', '8'] }, { pins: ['6', '6'] }, { kind: 'X:missing' }, { kind: 'V' }]) {
    const [rejected, good] = read([{ ...proposal, ...invalid }, { ...proposal, id: 'P2' }]);
    assert.equal(rejected.binding, undefined);
    assert.ok(rejected.rejected);
    assert.ok(good.binding);
  }
  const [sink] = read([{ ...proposal, kind: 'I' }]);
  assert.equal(originalModel(p, lib, { binding: sink.binding }), undefined);
  const model = originalModel(p, lib, { binding: load.binding })!;
  const { input } = originalDeck([model], [{ net: 'PRIVATE_RAIL', value: '3.3' }], 'op', '');
  const plot = await simulate(input);
  assert.ok(Math.abs(plot.traces.find(t => t.name === 'i(vdrive1)')!.y[0] + .0033) < 1e-9);
});
