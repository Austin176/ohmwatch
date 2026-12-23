// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyBurst } from '../ui/src/lib/ddrWindow.ts';
import type { SimulationJob } from '../ui/src/lib/universalSimulation.ts';
import type { Plot } from '../ui/src/lib/spice.ts';
const job = { scenario: 'DDR 写入窗口 · 标称' } as SimulationJob;
function fixture() {
  const ps = Array.from({ length: 1101 }, (_, i) => i * 5 - 450);
  const t = (name: string, fn: (x: number) => number) => ({ name, y: ps.map(fn) });
  const state = (p: number) => p >= 312 && Math.floor((p - 312) / 625) % 2 === 0;
  const traces = [
    t('v(vv)', () => 1.2),
    t('v(vr)', () => 0.6),
    t('v(ca)', () => 0.6),
    t('v(cke)', () => 1.1),
    t('v(cs)', () => 0.1),
    t('v(ck)', (p) => (state(p) ? 0.7 : -0.7)),
    t('i(vio)', () => 0.2),
    t('i(vbus)', () => -0.1),
    ...Array.from({ length: 40 }, (_, i) =>
      t('v(bit' + i + ')', (p) =>
        (i < 32 ? Math.floor(p / 625) % 2 === 0 : state(p)) === (i % 2 === 0) ? 1.2 : 0,
      ),
    ),
  ];
  return { traces, x: ps.map((t) => 0.00241 + t * 1e-12), warnings: [] } as unknown as Plot;
}
test('DDR window rejects a single bit error and a missing clock pair', () => {
  const p = fixture();
  assert.equal(verifyBurst(job, p)?.status, 'PASS');
  p.traces[8].y.fill(0);
  assert.equal(verifyBurst(job, p)?.status, 'FAIL');
  const missing = fixture();
  missing.traces.pop();
  assert.equal(verifyBurst(job, missing)?.status, 'UNKNOWN');
});
test('DDR window cannot pass missing edges, undervoltage or sparse traces', () => {
  for (const index of [0, 3, 5, 40]) {
    const p = fixture();
    p.traces[index].y.fill(0);
    assert.equal(verifyBurst(job, p)?.status, 'FAIL');
  }
  const p = fixture();
  p.x.reverse();
  assert.equal(verifyBurst(job, p)?.status, 'UNKNOWN');
});

test('concurrent DDR and SPI needs chip select, command decoder and flash current', () => {
  const both = { ...job, netlist: '.save v(flashcs)' };
  const p = fixture();
  assert.equal(verifyBurst(both, p)?.status, 'UNKNOWN');
  for (const [name, value] of [
    ['v(flashcs)', 0],
    ['v(d8)', 1],
    ['i(vmon)', 0.005],
  ] as const)
    p.traces.push({ ...p.traces[0], name, y: p.x.map(() => value) });
  assert.equal(verifyBurst(both, p)?.status, 'PASS');
  for (const t of p.traces.slice(-3)) {
    const prev = t.y[0];
    t.y[0] = prev === 0 ? 1 : 0;
    assert.equal(verifyBurst(both, p)?.status, 'FAIL');
    t.y[0] = prev;
  }
});
