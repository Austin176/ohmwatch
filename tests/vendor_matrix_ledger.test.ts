// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runVendorMatrix, scoreCapacitorReview, scoreFindings, validateLedger } from '../src/benchmark/vendorMatrixRunner.ts';

test('six offline gateway protocols, breaker diagnostics and strict public ledger', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Network forbidden'); });
  const report = await runVendorMatrix();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(report.mode, 'mock');
  assert.equal(report.liveVerified, false);
  assert.equal(report.passed, 6);
  assert.deepEqual(report.rows.map(r => r.vendor), ['deepseek', 'qwen', 'zhipu', 'moonshot', 'anthropic', 'gemini']);
  for (const row of report.rows) {
    assert.ok('score' in row);
    assert.deepEqual(row.score, { tp: 1, fp: 0, fn: 0, precision: 1, recall: 1 });
    assert.deepEqual(row.breakerChecks, [401, 402, 403, 429]);
  }
  assert.doesNotMatch(JSON.stringify(report), /offline-fixture|Bearer|[\\/]/);
  assert.throws(() => validateLedger({ ...report, liveVerified: true }));
  assert.throws(() => validateLedger({ ...report, rows: report.rows.slice(1) }));
  const edited = structuredClone(report);
  Object.assign(edited.rows[0], { path: '/private', apiKey: 'sensitive' });
  assert.throws(() => validateLedger(edited));
});

test('scoring penalizes duplicates, false positives and absent evidence', () => {
  const hit = { category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '2 V rating on 5 V' };
  const miss = { ...hit, designators: ['C2'] };
  const score = (...findings: unknown[]) => scoreFindings(JSON.stringify({ findings }));
  assert.equal(score(miss).recall, 0);
  assert.equal(score(hit, hit, miss).precision, 1 / 3);
  assert.equal(score().fn, 1);
  assert.throws(() => score({}));
});

test('paid mode requires both flags and excludes mock', async () => {
  await assert.rejects(runVendorMatrix({ live: true }), /allow-paid/);
  await assert.rejects(runVendorMatrix({ allowPaid: true }), /allow-paid/);
  for (const args of [['--live'], ['--allow-paid'], ['--mock', '--live', '--allow-paid']]) {
    const child = spawnSync(process.execPath, ['scripts/run-vendor-matrix.mts', ...args], { env: {}, encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Live requires|Choose one mode/);
  }
});

test('derating score requires a consistent applied voltage, rating and connected nets', () => {
  const score = (evidence: string, nets = ['+5V', 'GND']) => scoreFindings(JSON.stringify({ findings: [
    { category: 'derating', designators: ['C1'], nets, evidence },
  ] })).tp;
  const applied = 'Applying 5 V continuously across a 2 V capacitor (250% of rated voltage).';
  const ratio = '10uF 2V on a 5 V DC supply gives 2.5x its rated voltage';
  const excess = 'Applying 5 V to a 2 V rated capacitor (3 V over limit, 10 V recommended)';
  assert.equal(score(ratio), 1);
  assert.equal(score(excess), 1);
  assert.equal(score(ratio.replace('2.5x', '1.5x')), 0);
  assert.equal(score(ratio.replace('2V', '25V')), 0);
  assert.equal(score(ratio.replace('10uF 2V', '2 V ripple')), 0);
  assert.equal(score('5 V exceeds 2 V. Actual rating is 5 V.'), 0);
  assert.equal(score('C1: 5 V exceeds its 2 V rating.'), 1);
  assert.equal(score('5 V exceeds 2 V. The capacitor is actually rated 5 V.'), 0);
  assert.equal(score('5 V exceeds 2 V, but C1 is disconnected from the supply.'), 0);
  assert.equal(score(excess.replace('3 V', '4 V')), 0);
  assert.equal(score('5 V exceeds 2 V but 2 V exceeds 5 V'), 0);
  assert.equal(score(applied), 1);
  assert.equal(score('5.0 V across a 2.00 V rated capacitor'), 1);
  assert.equal(score(applied, ['+5V', 'VOUT']), 0);
  assert.equal(score(applied, ['GND']), 0);
  for (const evidence of ['', '5 V supply, 2 V capacitor', '2 V across a 5 V capacitor',
    '5 V across a 25 V capacitor', '5 V across a 2 V resistor', 'Do not apply 5 V across a 2 V capacitor',
    '5 V exceeds 2 V but is within rating', 'C2 has 5 V across a 2 V capacitor',
    '5 V across a 2 V capacitor (50% of rated voltage)', '5 V exceeds 2 V. Actual rating is 25 V.'])
    assert.equal(score(evidence), 0, evidence);
});

test('bind capacitor quantities and verify a separate non-fault comparison', () => {
  const score = (evidence: string, designators = ['C1'], nets = ['+5V']) =>
    scoreFindings(JSON.stringify({ findings: [{ category: 'derating', designators, nets, evidence }] })).tp;
  const fault = '5000 mV exceeds 2 V.';
  const control = ' C2: 5 V / 25 V = 20%.';
  assert.equal(score(fault + control), 1);
  assert.equal(score('C1 0.01mF 2000mV on a 5V supply at 2.5x rated voltage.'), 1);
  assert.equal(score(fault + control, ['C1', 'C2']), 0);
  assert.equal(score(fault + control, ['C1'], ['+5V', 'VCC']), 0);
  for (const bad of ['5mV exceeds 2 V', '5 V exceeds 2 A', '5 V exceeds 2 MV',
    'C1 10nF 2V on 5V supply at 250% of its rated voltage',
    'C1 10uF 2V on 5V supply at 250% of supply voltage',
    fault + ' 2 V / 5 V = 250%.', fault + ' C2: 25V / 5V = 20%.',
    fault + ' C2: 5V / 25V = 200%.', fault + ' C2: 5V / 25mV = 20%.',
    fault + ' C2: 5V / 25V = 20%. Replace C2.', fault + ' C3: 5V / 25V = 20%.'])
    assert.equal(score(bad), 0, bad);
});

test('design advice cannot establish utilization or certify a mandatory standard', () => {
  const actual = 'C1: 5 V exceeds 2 V. Actual utilization is 250%. ';
  const score = (suffix: string, evidence = actual) => scoreFindings(JSON.stringify({ findings: [
    { category: 'derating', designators: ['C1'], nets: ['+5V', 'GND'], evidence: evidence + suffix },
  ] })).tp;
  assert.equal(score(''), 1);
  assert.equal(score('Recommended utilization limit: 40%.'), 1);
  assert.equal(score('Suggested design target: 80%.'), 1);
  assert.equal(score('Recommended utilization limit: 40% (5 V / 12.5 V).'), 1);
  assert.equal(score('Suggested design target: 80%.', ''), 0);
  assert.equal(score('Suggested design target: 80%.', 'C1: 5 V exceeds 2 V. Actual utilization is 40%. '), 0);
  for (const bad of ['Recommended utilization limit: 40% (5 V / 10 V).',
    'Recommended utilization limit: 40% (12.5 V / 5 V).', 'Recommended utilization limit: 250%.',
    'Required utilization limit: 40%.', 'Standard mandates 250% utilization.', 'Mandatory derating applies.',
    'Per document X, 40% derating is mandatory.', 'Measured utilization is 80%.',
    'Suggested design target: 80%. Suggested design target: 40%.'])
    assert.equal(score(bad), 0, bad);
});

test('capacitor review separates verified arithmetic from full-response attribution', () => {
  const review = (evidence: string, summary = '', suggestion = '') => scoreCapacitorReview(JSON.stringify({
    findings: [{ category: 'derating', designators: ['C1'], nets: ['+5V', 'GND'], evidence, suggestion }],
  }), summary);
  for (const proof of ['5000 mV exceeds 2 V by 3000 mV.', '5 V / 2000 mV = 2.5x.',
    '5 V is 2.5 times its 2 V rating.', '5 V exceeds 2 V. 3 V over limit.'])
    assert.equal(review(proof).strict, true, proof);
  const proof = '5 V exceeds 2 V.';
  for (const invalid of ['5 V exceeds 2 V by 5 V.', '5 V exceeds 2 V by -3 V.',
    '5 V exceeds 2 V by 3 mV.', '5 V is 2.5 times its rating.', proof + ' 2 V / 5 V = 2.5x.',
    proof + ' 5 V / 2 V = 40%.', proof + ' 2 V - 5 V = 3 V.'])
    assert.equal(review(invalid).evidence, false, invalid);
  const comparison = review(proof + ' C2: 5 V / 25 V = 20%.');
  assert.equal(comparison.evidence, true);
  assert.equal(comparison.singleDevice, false);
  assert.equal(comparison.strict, false);
  assert.equal(review(proof, 'C2 is healthy.').strict, false);
  assert.equal(review(proof, 'C2 is faulty.').evidence, false);
  assert.equal(review(proof, '', 'Review C2.').strict, false);
  assert.equal(review(proof, 'C1 is within rating.').strict, false);
});
