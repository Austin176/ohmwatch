// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { temperatureTemplate, compareTemperature } from '../ui/src/lib/temperatureEvidence.ts';
import { rcSeries } from '../ui/src/lib/ohmicSpecs.ts';

async function fixture() {
  const part = 'RC0201FR-07100RL';
  const rows = ['R1', 'R2'].map(ref => ({
    ref, part, source: rcSeries.source + '#page=8', cycles: 500, energyJ: [], status: 'PASS' as const,
    detail: '', missing: [], fullSignoff: 'UNKNOWN' as const,
  }));
  const graph = { parts: rows.map(({ref}) => ({id: ref, partNumber: part, fitted: true, nodes: ['A','0']})) } as unknown as Parameters<typeof temperatureTemplate>[0];
  const template = await temperatureTemplate(graph, rows);
  const doc = structuredClone(template);
  const run = () => compareTemperature(template, JSON.stringify(doc));
  const x = doc.tests[0];
  Object.assign(x, { specimen:'a', record:'synthetic test', confirmed:true });
  x.readings.forEach((r, i) => Object.assign(r, {ohm:[99.2,100,101][i],errorOhm:0.001,errorC:0.1}));
  return { doc, template, run, x };
}

test('temperature evidence distinguishes cold sign, uncertainty and missing samples', async () => {
  const { x, run } = await fixture();
  const out = run();
  assert.deepEqual(out.results.map(r => r.status), ['PASS','UNKNOWN']);
  for (const c of out.results[0].checks!) {
    assert.ok(Math.abs(c.ppmPerC - 100) < 1e-9);
    assert.ok(c.min < 100 && c.max > 100);
  }
  assert.equal(out.fullSignoff,'UNKNOWN');
  x.readings[0].ohm = 101.6;
  assert.equal(run().results[0].status,'UNKNOWN');
  x.readings[0].ohm = 101.8;
  assert.equal(run().results[0].status,'FAIL');
  x.readings[0].ohm = 99.2;
  x.readings[2].ohm = 97;
  assert.equal(run().results[0].status,'FAIL');
  x.readings[1].ohm = 102;
  assert.equal(run().results[0].initial,'FAIL');
});

test('temperature evidence rejects swapped identities, missing bounds and overlapping temperatures', async () => {
  const { doc, template, run, x } = await fixture();
  assert.ok(compareTemperature(template, JSON.stringify(template)).results.every(r => r.status === 'UNKNOWN'));
  const read = (v: unknown) => compareTemperature(template, JSON.stringify(v));
  for (const key of ['series','board','method']) assert.throws(() => read({...doc,[key]:'wrong'}));
  for (const key of ['spec','part','ref','record','specimen']) assert.throws(() => read({...doc,tests:[{...x,[key]:''},doc.tests[1]]}));
  doc.tests[1] = { ...x, ref:'R2' };
  assert.throws(run);
  doc.tests[1] = template.tests[1];
  x.readings[0].errorC = 80;
  assert.throws(run);
  x.readings[0].errorC = 0.01;
  x.readings[2].errorOhm = null;
  assert.throws(run);
  x.readings[2].errorOhm = -1;
  assert.throws(run);
  x.readings[2].errorOhm = 1;
  x.readings.reverse();
  assert.throws(run);
});

