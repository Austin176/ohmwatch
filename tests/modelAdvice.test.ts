// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { adviceInput, matchesPart, publicPart, suggestedBinding } from '../ui/src/lib/modelAdvice.ts';
import { parseModels } from '../ui/src/lib/edaCircuit.ts';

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
