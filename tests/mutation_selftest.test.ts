// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { boardPath, mutationMarkdown, runMutationSelfTest } from '../src/benchmark/mutationSelfTest.ts';

test('MiniDev schematic and power-on baseline, targeted kills and byte preservation', () => {
  const original = readFileSync(boardPath);
  const report = runMutationSelfTest();
  assert.equal(report.sha256, '150834446b1078f2aedce7628d84ff080d8bb40d5c1d6d8a94fe0f5f23859636');
  assert.ok(report.unchanged && report.baseline.executedRules > 0);
  assert.equal(report.baseline.schematicFindings, 0);
  assert.equal(report.baseline.simulation.overallVerdict, 'NOMINAL');
  assert.equal(report.killed, 8);
  assert.equal(new Set(report.results.map(r => r.rule)).size, 8);
  for (const r of report.results) {
    assert.ok(r.killed && r.evidence.some(e => [...e.refs, ...e.nets].includes(r.target) &&
      (e.conclusion === 'FAIL' || e.conclusion === 'RISK')), r.name);
  }
  assert.equal(report.results.find(r => r.target === 'R99')?.simulation, 'DAMAGE_RISK');
  assert.equal(report.namedCcDetected, true);
  assert.deepEqual(report.usbChecks.map(c => c.name), ['namedCc', 'sharedCc', 'wrongRd', 'dp2Ground', 'dataSwap']);
  assert.ok(report.usbChecks.every(c => c.detected));
  assert.ok(report.usbChecks[0].evidence.some(e => e.nets.includes('USB_CC1') && e.detail.includes('USB1.CC1(A5)')));
  for (const target of ['DP2(B6)', 'DN2(B7)']) {
    assert.ok(report.usbChecks.at(-1)!.evidence.some(e => e.detail.includes(target)));
  }
  assert.ok(report.ok);
  assert.deepEqual(runMutationSelfTest(), report);
  assert.deepEqual(readFileSync(boardPath), original);
  const md = mutationMarkdown(report);
  assert.ok(md.includes(report.sha256) && md.includes('8/8') && md.includes('USB_CC1'));
});
