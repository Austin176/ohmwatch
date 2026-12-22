// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupParts, modelKey, deviceJob } from '../ui/src/lib/boardModels.ts';
import {
  parasiticModel,
  buildDevice,
  checkCurrent,
  jobSchema,
  tiLinks,
  vendorUrl,
} from '../ui/server/boardModels.ts';
const pins = [
  { number: '6', name: 'VS+', net: '3V3' },
  { number: '7', name: 'GND', net: 'GND' },
];
const part = { designator: 'U1', partNumber: 'INA226AIDGSR', pins };

test('board library groups equivalent parts across reference and net changes, isolates pinout, package and value', () => {
  const list = groupParts([
    part,
    { ...part, designator: 'U2', pins: [...pins].reverse().map((p) => ({ ...p, net: 'different' })) },
  ]);
  assert.equal(list.size, 1);
  assert.deepEqual([...list.values()][0].ids, ['U1', 'U2']);
  const key = modelKey(deviceJob(part));
  assert.ok(!key.includes('3V3'));
  assert.notEqual(key, modelKey(deviceJob({ ...part, footprint: 'another' })));
  assert.notEqual(key, modelKey(deviceJob({ ...part, pins: pins.slice(1) })));
  assert.notEqual(
    modelKey(deviceJob({ ...part, designator: 'R1', value: '1k' })),
    modelKey(deviceJob({ ...part, designator: 'R1', value: '2k' })),
  );
});
test('model download restricts scheme, host, path and exact product title', () => {
  for (const url of [
    'http://www.ti.com/product/INA226',
    'https://www.ti.com.example.com/product/INA226',
    'https://www.ti.com:9000/product/INA226',
    'https://www.ti.com/unknown',
    'https://127.0.0.1/lit/zip/SLUM932',
  ])
    assert.throws(() => vendorUrl(url));
  const url = 'https://www.ti.com/lit/zip/SLUM932';
  const html = '<a href="' + url + '" data-navtitle="TPS62867 PSpice Transient Model">';
  assert.equal(vendorUrl(url).href, url);
  assert.deepEqual(tiLinks(html, 'TPS62867'), [url]);
  assert.deepEqual(tiLinks(html, 'TPS628671'), []);
  assert.deepEqual(tiLinks(html.replace('PSpice', 'IBIS'), 'TPS62867'), []);
});
test('AI load requires evidence for units, normal operating conditions, current and pin polarity', () => {
  const j = jobSchema.parse(deviceJob(part));
  const text = 'quiescent current 330 420 μa';
  const run = (quote = text, microamps = 330, positive = '6') =>
    checkCurrent(text, j, JSON.stringify({ quote, microamps, positive, negative: '7' }));
  assert.equal(run().binding.value, '0.00033');
  assert.throws(() => run(text, 420));
  assert.throws(() => run(text, 330, '7'));
  assert.throws(() => run('supply current 330 μa'));
  assert.throws(() => run(text, 0.33));
  assert.throws(() => jobSchema.parse({ ...j, basic: { kind: 'R', value: '1\n.end' } }));
});
test('real ngspice checks R, C and L, unsupported part stays unresolved offline', async () => {
  for (const [kind, value] of [
    ['R', '20m'],
    ['C', '100n'],
    ['L', '220n'],
  ]) {
    const result = await buildDevice(jobSchema.parse({ pins, basic: { kind, value } }));
    assert.equal(result.tested, 'RLC');
  }
  assert.equal((await buildDevice(jobSchema.parse(deviceJob(part)))).tested, undefined);
});

test('AI two-channel capacitance needs both values and passes independent common and grounded tests', async () => {
  const device = {
    partNumber: 'TEST1',
    pins: ['GND', 'IO1', 'IO2'].map((name, i) => ({ name, number: String(i + 1) })),
  };
  const text = 'test1 0.1 pf (typical) between ios – 0.2 pf (typical) io to gnd';
  const r = await parasiticModel(device, text, async () => '{"values":[0.2,0.1]}');
  assert.equal(r?.tested, 'AI');
  assert.match(r?.definition ?? '', /C3 2 3 0.1p/);
  await assert.rejects(parasiticModel(device, text, async () => '{"values":[0.1,0.2]}'));
});

test('ferrite DCR model uses the exact row and rejects impedance as resistance', async () => {
  const device = {
    partNumber: 'BEAD123',
    pins: [
      { number: '1', name: '1' },
      { number: '2', name: '2' },
    ],
  };
  const text = '阻抗 直流电阻 额定电流 产品厚度 型号 公差 max. 100 ±25% 0.030 3.0 0.6 bead123';
  const r = await parasiticModel(device, text, async () => '{"values":[0.03]}');
  assert.match(r?.definition ?? '', /R1 1 2 0.03/);
  await assert.rejects(parasiticModel(device, text, async () => '{"values":[100]}'));
});
