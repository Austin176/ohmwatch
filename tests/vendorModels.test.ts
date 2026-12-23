// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { discreteCard, vendorUrl } from '../ui/server/boardModels.ts';
import { tiTransient } from '../ui/server/tiTransient.ts';
import { summarizeTransient } from '../ui/src/lib/transientPlot.ts';
import { parseModels } from '../ui/src/lib/edaCircuit.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

test('model cards require exact MPN, numeric parameters, explicit pin roles and conducting sweep', async () => {
  const dev = {
    partNumber: 'Z17',
    pins: [
      { number: '1', name: 'K' },
      { number: '2', name: 'A' },
    ],
  };
  const card = '.model Z17 D IS=1e-12\n+ RS=0.05';
  const sub = await discreteCard(dev, card);
  assert.deepEqual(parseModels(sub!).get('Z17')?.pins, ['2', '1']);
  assert.equal(await discreteCard(dev, card.replace('Z17', 'Z170')), undefined);
  assert.equal(await discreteCard(dev, card + ' bad=foo'), undefined);
  assert.equal(await discreteCard({ ...dev, pins: dev.pins.map((p) => ({ ...p, name: 'X' })) }, card), undefined);
  const bjt = { partNumber: 'B1', pins: ['E', 'B', 'C'].map((name, i) => ({ number: String(i + 1), name })) };
  const model = await discreteCard(bjt, '.MODEL QB1 NPN\n+ BF=160 IS=1e-14');
  assert.deepEqual(parseModels(model!).get('B1')?.pins, ['3', '2', '1']);
});
test('download allowlist and pinned revision reject non-model addresses or changed libraries', () => {
  for (const url of [
    'https://www.st.com/other/data.zip',
    'https://www.onsemi.com/download/models/lib/x.html',
    'https://www.st.com.evil.test/resource/en/spice_model/file.zip',
  ])
    assert.throws(() => vendorUrl(url));
  assert.throws(() => tiTransient('TPS62825DMQR', Buffer.from('.subckt example')), /revision/);
});
test('PSpice compatibility mode evaluates conditional E sources in the WASM engine', async () => {
  const p = await simulate(
    'test\nV1 in 0 1\nE1 out 0 VALUE {if(V(in)>0.5,1,0)}\nR1 out 0 1k\n.options filetype=ascii\n.op\n.end\n',
    true,
  );
  assert.equal(p.traces.find((t) => t.name === 'v(out)')?.y[0], 1);
});
test('transient summary scans raw extrema, rejects missing tail and flagged runs', () => {
  const x = Array.from({ length: 12001 }, (_, i) => i * 5e-8);
  const y: number[] = x.map((t) => (t > 0.0001 ? 1.8 : 0));
  y[8810] = 1.65;
  const p = { x, traces: [{ name: 'v(out)', unit: 'V', y }], warnings: [] };
  const spec = { stepUs: 350, endUs: 600, input: '', nominal: 1.8 };
  const r = summarizeTransient(p, spec);
  assert.equal(r.min, 1.65);
  assert.ok(r.plot.traces[0].y.includes(1.65));
  assert.throws(() => summarizeTransient(p, { ...spec, endUs: 800 }));
  assert.throws(() => summarizeTransient({ ...p, warnings: ['incomplete'] }, spec));
});
