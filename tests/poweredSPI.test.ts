// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyPoweredSPI } from '../ui/src/lib/poweredSPI.ts';
import { buildUniversalGraph, type GraphModule } from '../ui/src/lib/universalGraph.ts';
import { planSimulation, type SimulationJob } from '../ui/src/lib/universalSimulation.ts';
import type { Plot } from '../ui/src/lib/spice.ts';
function fixture(k = 0) {
  const m = {
    type: 'Powered SPI identification',
    id: 'module',
    inputs: ['s', 'r'],
  } as unknown as GraphModule;
  const j = {
    moduleId: m.id,
    scenario: ['供电联动 · 9Fh', '供电联动 · 非匹配指令', '供电联动 · 复位保持'][k],
    nodes: { s: 'a', r: 'b' },
  } as unknown as SimulationJob;
  const times = [2074, 2095, ...Array.from({ length: 32 }, (_, i) => [2102 + 10 * i, 2106 + 10 * i]).flat()];
  const word = [0x9fef8018, 0x9e000000, 0][k];
  const trace = (name: string, y: (i: number) => number) => ({ name, y: times.map((_, i) => y(i)) });
  const p = {
    x: times.map((t) => (t + 0.1) * 1e-6),
    warnings: [],
    traces: [
      trace('v(a)', () => 1.8),
      trace('v(b)', () => (k === 2 ? 0 : 1.8)),
      trace('v(cs)', () => (k === 2 ? 1.8 : 0)),
      trace('v(clk)', (i) => (k !== 2 && i % 2 ? 1.8 : 0)),
      trace('v(si)', (i) => (i < 18 ? 1.8 * ((word >>> (32 - Math.floor(i / 2))) & 1) : 0)),
      trace('v(so)', (i) => (i >= 18 ? 1.8 * ((word >>> (32 - Math.floor(i / 2))) & 1) : 0)),
      trace('v(wp)', () => 1.8),
      trace('v(hold)', () => 1.8),
      trace('v(d8)', (i) => (!k && i >= 18 ? 1 : 0)),
      trace('i(vmon)', () => (k === 2 ? 0 : 0.005)),
      trace('i(vbus)', (i) => (i ? -0.012 : -0.01)),
    ],
  } as unknown as Plot;
  return { p, run: () => verifyPoweredSPI(m, j, p)?.status };
}
test('SPI validates read ID, rejected opcode and inhibited clock', () => {
  for (const k of [0, 1, 2]) assert.equal(fixture(k).run(), 'PASS');
});
test('SPI rejects marginal, unpowered, invalid and incomplete samples', () => {
  for (const [name, value] of [
    ['v(a)', 1.5],
    ['v(b)', 0],
    ['v(wp)', 0],
    ['v(hold)', 0],
    ['v(so)', 0.8],
    ['v(so)', 0],
    ['i(vbus)', 0],
    ['i(vmon)', 0],
  ] as const) {
    const { p, run } = fixture();
    p.traces.find((t) => t.name === name)!.y[33] = value;
    assert.equal(run(), 'FAIL', name);
  }
  const { p, run } = fixture();
  p.traces.pop();
  assert.equal(run(), 'UNKNOWN');
  const x = fixture();
  x.p.x.reverse();
  assert.equal(x.run(), 'UNKNOWN');
  const w = fixture();
  w.p.warnings.push('truncated');
  assert.equal(w.run(), 'UNKNOWN');
});
test('Unresolved mains cannot be treated as comparator inputs', () => {
  const g = buildUniversalGraph([
    {
      designator: 'U91',
      partNumber: 'WX-DC12003',
      pins: ['L', 'N', '+', '-'].map((name, i) => ({
        name,
        number: String(i + 1),
        net: ['', 'AC2', 'P', 'GND'][i],
      })),
    },
  ]);
  const job = planSimulation(g).jobs[0];
  assert.equal(job?.diagnostic, true);
  assert.match(job.assumption, /交流端缺网/);
  assert.equal(job.nodes.AC2, undefined);
  assert.ok(!g.modules.some((m) => m.type === 'Comparator candidate'));
});
