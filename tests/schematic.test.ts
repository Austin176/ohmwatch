// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compile,
  device,
  networks,
  removeDevice,
  sample,
  terminals,
  type Sheet,
} from '../ui/src/lib/schematic.ts';
import { deck } from '../ui/src/lib/spice.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

test('schematic: wires follow pins through rotation and movement', () => {
  const moved = { ...sample, parts: sample.parts.map((d) => ({ ...d, x: 100, y: 200, turn: (d.turn + 1) % 4 })) };
  assert.deepEqual(
    terminals(moved.parts[1]).map((p) => [p.x, p.y]),
    [
      [100, 140],
      [100, 260],
    ],
  );
  assert.equal(compile(moved), compile(sample));
  assert.equal(networks(moved).get('C1.2'), '0');
  assert.equal(networks(moved).get('R1.1'), 'n1');
  assert.equal(networks(moved).get('C1.1'), 'n2');
  assert.throws(() => compile({ ...sample, wires: [...sample.wires, ['V1.1', 'C1.2']] }), /V1/);
  assert.throws(() => compile({ ...sample, wires: sample.wires.slice(0, 2) }), /V1/);
  const removed = removeDevice(sample, 'C1');
  assert.deepEqual(removed.probes, ['V1.1', '']);
  assert.equal(removed.wires.length, 2);
  assert.throws(() => compile(removed), /R1.2/);
});

test('schematic: ngspice sees the edited divider and both probes', async () => {
  const divider: Sheet = {
    parts: [
      device('V', 'V1', 0, 0),
      device('R', 'R1', 0, 0),
      { ...device('R', 'R2', 0, 0), value: '3k' },
      device('GND', 'GND1', 0, 0),
    ],
    wires: [
      ['R1.2', 'R2.1'],
      ['R1.1', 'V1.1'],
      ['V1.2', 'R2.2'],
      ['R2.2', 'GND1.1'],
    ],
    probes: ['V1.1', 'R1.2'],
  };
  const r = await simulate(deck(compile(divider), 'op', ''));
  const nets = networks(divider);
  assert.deepEqual(
    divider.probes.map((id) => r.traces.find((t) => t.name === 'v(' + nets.get(id) + ')')!.y[0]),
    [5, 3.75],
  );
});

test('schematic: transistor terminals, body and op-amp reference follow SPICE order', () => {
  for (const kind of ['M', 'Q', 'E'] as const) {
    const d = device(kind, kind + '1', 0, 0);
    const s: Sheet = {
      ...sample,
      parts: [...sample.parts, d],
      wires: [...sample.wires, [d.id + '.1', 'R1.2'], [d.id + '.2', 'V1.1'], [d.id + '.3', 'V1.2']],
    };
    assert.ok(compile(s).includes({ M: 'M1 n2 n1 0 0 FET', Q: 'Q1 n2 n1 0 BJT', E: 'E1 n2 0 n1 0 100000' }[kind]));
  }
});
