// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { augmentNand, nandBench, verifyNand } from '../ui/src/lib/nandBench.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

function fixture() {
  const flash = {
    designator: 'F',
    manufacturer: 'Winbond',
    partNumber: 'W25N01GVZEIG',
    pins: ['#CS', 'DO/IO1', '#WP/IO2', 'GND', 'DI/IO0', 'CLK', '#HOLD/IO3', 'VCC', 'EP'].map((name, i) => ({
      number: String(i + 1),
      name,
      net: ['cs', 'so', 'rail', 'GND', 'si', 'clk', 'rail', 'rail', 'GND'][i],
    })),
  };
  const host = {
    designator: 'H',
    manufacturer: 'Allwinner',
    partNumber: 'F1C200S',
    pins: [
      ...[5, 20, 50].map((i) => ({ number: String(i), name: 'VCC-IO', net: 'rail' })),
      { number: '89', name: 'GND', net: 'GND' },
      ...['clk', 'cs', 'so', 'si'].map((net, k) => ({ number: String(59 + k), name: 'PC' + k, net })),
    ],
  };
  const g = buildUniversalGraph([host, flash]);
  augmentNand(g);
  const m = g.modules.find((m) => m.type === 'SPI NAND ID')!;
  return { g, m };
}
test('SPI NAND needs all eight dummy clocks and active chip select after 9Fh', async () => {
  const { g, m } = fixture();
  const jobs = nandBench(g, m);
  assert.equal(jobs.length, 4);
  for (const [k, j] of jobs.entries()) {
    const t = await simulate(j.netlist);
    const result = verifyNand(j, t);
    assert.equal(result?.status, 'PASS');
    assert.equal(result?.id, k ? '0' : 'efaa21');
    assert.equal(result?.clocks, k === 3 ? 8 : 40);
    if (k === 0) {
      t.traces.find((q) => q.name === 'v(so)')!.y.fill(0);
      assert.equal(verifyNand(j, t)?.status, 'FAIL');
    }
  }
  const cmd = jobs[1].netlist.split('\n').find((x) => x.startsWith('Vcmd '))!;
  const altered = await simulate(jobs[0].netlist.replace(/^Vcmd .+$/m, cmd));
  assert.equal(verifyNand(jobs[0], altered)?.id, '0');
  assert.equal(verifyNand(jobs[0], altered)?.status, 'FAIL');
});
test('SPI NAND rejects open hold, wrong host routing and unsafe supply', () => {
  const { g, m } = fixture();
  assert.throws(() => nandBench(g, m, { voltage: 5 }));
  for (const [ref, n] of [
    ['F', '7'],
    ['H', '61'],
  ]) {
    const part = g.parts.find((p) => p.id === ref)!;
    const e = part.endpoints.find((e) => e.number === n)!;
    const save = e.node;
    e.node = 'other';
    assert.throws(() => nandBench(g, m));
    e.node = save;
  }
});
