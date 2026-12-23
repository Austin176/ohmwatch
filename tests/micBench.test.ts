// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { augmentMic, micBench, verifyMic } from '../ui/src/lib/micBench.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function fixture() {
  const mic = {
    designator: 'M',
    manufacturer: 'TDK InvenSense',
    partNumber: 'ICS-43434',
    pins: ['WS', 'LR', 'GND', 'SCK', 'VDD', 'SD'].map((name, i) => ({
      number: String(i + 1),
      name,
      net: ['ws', 'lr', 'GND', 'clk', 'rail', 'sd'][i],
    })),
  };
  const host = {
    designator: 'H',
    manufacturer: 'ESPRESSIF',
    partNumber: 'ESP32-S3-MINI-1-N8',
    pins: ['3V3', 'GND', 'IO11', 'IO17', 'IO18'].map((name, i) => ({
      number: ['3', '2', '15', '21', '22'][i],
      name,
      net: ['rail', 'GND', 'clk', 'ws', 'sd'][i],
    })),
  };
  const r = (designator: string, value: string, net: string) => ({
    designator,
    value,
    pins: [
      { name: '1', number: '1', net },
      { name: '2', number: '2', net: 'GND' },
    ],
  });
  const g = buildUniversalGraph([mic, host, r('R1', '0R', 'lr'), r('R2', '100k', 'sd')]);
  augmentMic(g);
  return { g, m: g.modules.find((m) => m.type === 'I2S microphone')! };
}
test('I2S microphone switches slots with strap, rejects missing clock and grounded SD', async () => {
  const { g, m } = fixture();
  const jobs = micBench(g, m);
  assert.equal(jobs.length, 4);
  for (const [i, j] of jobs.entries()) {
    const t = await simulate(j.netlist);
    const v = verifyMic(j, t);
    assert.equal(v?.status, 'PASS');
    assert.equal(v?.frameValid, i < 2);
    assert.equal(v?.clocks, i === 2 ? 63 : 64);
    assert.equal(v?.word, i === 3 ? '0' : 'a596c3');
    if (i === 1) assert.equal(verifyMic(jobs[0], t)?.status, 'FAIL');
  }
});
test('I2S microphone rejects stale routing or missing physical pulldown', () => {
  const { g, m } = fixture();
  const pull = g.parts.find((p) => p.id === 'R2')!;
  pull.fitted = false;
  assert.throws(() => micBench(g, m));
  pull.fitted = true;
  g.parts.find((p) => p.id === 'H')!.endpoints.find((e) => e.number === '22')!.node = 'unwired';
  assert.throws(() => micBench(g, m));
});
