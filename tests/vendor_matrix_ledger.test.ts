// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runVendorMatrix, scoreFindings, validateLedger } from '../src/benchmark/vendorMatrixRunner.ts';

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
