// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { advancedModes, verifyAdvanced } from '../ui/src/lib/advancedModes.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const fixture = (tab = 'vout') =>
  buildUniversalGraph([
    {
      designator: 'U17',
      partNumber: 'WX-DC12003',
      pins: ['L', 'N', '+', '-'].map((name, i) => ({
        name,
        number: String(i + 1),
        net: ['', 'mains', 'local', 'GND'][i],
      })),
    },
    {
      designator: 'U84',
      partNumber: 'LT1117IST-3.3#PBF',
      footprint: 'SOT-223-3',
      pins: ['GND', 'OUT', 'IN', 'TAB'].map((name, i) => ({
        name,
        number: String(i + 1),
        net: ['GND', 'vout', 'local', tab][i],
      })),
    },
    {
      designator: 'C91',
      value: '10uF',
      pins: ['vout', 'GND'].map((net, i) => ({ net, name: String(i + 1), number: String(i + 1) })),
    },
  ]);
test('WX secondary-only load detection and common downstream dropout', async () => {
  const g = fixture(),
    m = g.modules.find((m) => m.type === 'AC-DC port')!;
  const jobs = advancedModes(g, m).filter((j) => j.scenario?.startsWith('次级联动'));
  assert.equal(jobs.length, 3);
  for (const [idx, j] of jobs.entries()) {
    assert.equal(j.nodes.mains, undefined);
    assert.deepEqual(j.refs, ['U17', 'U84', 'C91']);
    const p = await simulate(j.netlist);
    const r = verifyAdvanced(j, p);
    assert.equal(r?.status, 'PASS');
    assert.match(r && 'detail' in r ? r.detail : '', [/505.0/, /超700mA/, /失去稳压/][idx]);
    p.traces.find((t) => t.name === 'i(vrail)')!.y.fill(0);
    assert.equal(verifyAdvanced(j, p)?.status, 'FAIL');
  }
  assert.deepEqual(advancedModes(g, m, { voltage: 4 }), []);
  const broken = fixture('extra');
  assert.deepEqual(
    advancedModes(
      broken,
      broken.modules.find((m) => m.type === 'AC-DC port')!,
    ),
    [],
  );
});
