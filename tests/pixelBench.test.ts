// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { augmentPixel, pixelBench, verifyPixel } from '../ui/src/lib/pixelBench.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function fixture() {
  const led = {
    designator: 'D',
    manufacturer: 'worldsemi',
    partNumber: 'WS2812B-2020',
    pins: ['DO', 'GND', 'DI', 'VDD'].map((name, i) => ({
      number: String(i + 1),
      name,
      net: ['', 'GND', 'signal', 'rail'][i],
    })),
  };
  const host = {
    designator: 'H',
    manufacturer: 'ESPRESSIF',
    partNumber: 'ESP32-C3-WROOM-02-N4',
    pins: ['3V3', 'GND', 'IO0', 'EP'].map((name, i) => ({
      number: ['1', '9', '18', '19'][i],
      name,
      net: ['rail', 'GND', 'signal', 'GND'][i],
    })),
  };
  const g = buildUniversalGraph([led, host]);
  augmentPixel(g);
  return { g, m: g.modules.find((m) => m.type === 'Pixel frame')! };
}
test('Shared pixel supply cannot establish functional acceptance, even with valid GRB timing', async () => {
  const { g, m } = fixture();
  const jobs = pixelBench(g, m);
  assert.equal(jobs.length, 4);
  for (const [i, j] of jobs.entries()) {
    assert.equal(j.diagnostic, true);
    const t = await simulate(j.netlist);
    const v = verifyPixel(j, t);
    assert.equal(v?.status, 'PASS');
    assert.equal(v?.supply, 'OUT_OF_RANGE');
    assert.equal(v?.functional, 'UNKNOWN');
    assert.equal(v?.timing, i === 0);
    assert.equal(v?.bits, i === 3 ? 0 : 24);
    if (i === 0) {
      assert.equal(v?.grb, '96a53c');
      t.traces.find((q) => q.name === 'v(di)')!.y.fill(0);
      assert.equal(verifyPixel(j, t)?.status, 'FAIL');
    }
  }
});
test('Pixel model rejects pin substitution, mixed supplies and user overvoltage', () => {
  const { g, m } = fixture();
  assert.throws(() => pixelBench(g, m, { voltage: 5 }));
  for (const n of ['18', '1']) {
    const pin = g.parts.find((p) => p.id === 'H')!.endpoints.find((e) => e.number === n)!;
    const old = pin.node;
    pin.node = 'other';
    assert.throws(() => pixelBench(g, m));
    pin.node = old;
  }
});
