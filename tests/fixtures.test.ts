// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { inspectEprj3OnDisk } from '../src/collector/eprj3Loader.ts';
import { loadBenchmarkCases } from '../src/bench/runner.ts';

test('repository ships >= 3 runnable .eprj3 benchmark cases with valid manifests and ground-truth', async () => {
  const cases = loadBenchmarkCases('examples');
  assert.equal(cases.length, 3, 'must ship all 3 .eprj3 cases');

  for (const c of cases) {
    assert.ok(existsSync(c.projectDir), `missing case dir: ${c.projectDir}`);
    const info = await inspectEprj3OnDisk(c.projectDir, false);
    assert.ok(info.schematicFiles.length >= 1, `${c.caseId} must contain >= 1 .esch2 schematic`);
    assert.ok(info.pcbFiles.length >= 1, `${c.caseId} must contain >= 1 .epcb2 pcb`);
    assert.ok(c.expectedDeterministicRules.length >= 3, `${c.caseId} must define deterministic expectations`);
    assert.ok(c.expectedSemanticChecks.length >= 1, `${c.caseId} must define semantic expectations`);
  }

  // Case 2 specifically preserves an unannotated component directly inside .esch2 on disk
  const case2Info = await inspectEprj3OnDisk('examples/case2-mcu-board', false);
  assert.equal(case2Info.unannotatedParts.length, 1);
  assert.match(case2Info.unannotatedParts[0], /CL05B104KO5NNNC/);
});
