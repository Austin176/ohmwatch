// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBoardPolicy } from '../src/policy/boardPolicy.ts';

test('Engineering report labels allow multilingual text and reject directional formatting controls', () => {
  const point = {
    ruleId: 'PCB-ESD-BEND',
    designator: 'J1',
    net: '温度 / بيانات',
    peer: 'D1',
    source: '原理图 A1 / إشارة',
    values: {},
  };
  const parse = (p: typeof point) =>
    validateBoardPolicy({ schemaVersion: 1, operatingConditions: { engineering: [p] } });
  assert.equal(parse(point).ok, true);
  for (const field of ['designator', 'net', 'peer', 'rail', 'source', 'partNumber', 'footprint']) {
    for (const ch of ['\u202a', '\u202e', '\u2066', '\u2069']) {
      const result = parse({ ...point, [field]: 'x' + ch + 'y' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((msg) => msg.includes('[0].' + field)));
    }
  }
});
