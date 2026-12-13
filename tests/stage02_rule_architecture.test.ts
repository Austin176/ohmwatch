// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  ALL_REVIEW_STAGES,
  RULE_CONTRACTS,
  getRulesByStage,
  inferRuleStage,
} from '../src/analyzer/ruleContract.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { assessReviewStatus } from '../src/analyzer/reviewStatus.ts';
import {
  computeProjectStageHashes,
  computeStageInvalidation,
  evaluateCacheStageStaleness,
} from '../src/analyzer/stageInvalidation.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';
import { executeScan } from '../src/application/scan.ts';
import { WorkflowStore } from '../src/security/approval.ts';

function makeMixedSnapshot(
  components: ProjectComponent[],
  overrides: Partial<ProjectSnapshot> = {},
): ProjectSnapshot {
  const netMap = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netMap.has(p.net)) netMap.set(p.net, []);
      netMap.get(p.net)!.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
    }
  }
  return {
    projectName: 'stage02-mixed',
    capturedAt: '2026-12-12T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'fail',
    pcbDrcItems: [
      {
        ruleName: 'Clearance',
        errorType: 'Clearance Error',
        explanation: 'Track too close to pad',
        obj1: '+5V',
        obj1Type: 'Track',
        obj2: 'GND',
        obj2Type: 'Pad',
      },
    ],
    pcbRouting: {
      hasRouting: true,
      copperLayerCount: 2,
      totalTraceSegments: 40,
      totalVias: 4,
      netTraces: [
        {
          net: '+5V',
          segmentCount: 8,
          minWidthMil: 6,
          totalLengthMil: 1200,
          narrowLengthMil: 500,
          sub8MilLengthMil: 500,
          sub5MilLengthMil: 0,
          sub3p5MilLengthMil: 0,
        },
      ],
      upchargeVias: [],
      extremeVias: [],
      annularRingVias: [],
    },
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
    ...overrides,
  };
}

test('Stage 02: unified RULE_CONTRACTS assigns stage & enabledByDefault to every contract', () => {
  assert.ok(RULE_CONTRACTS.size >= 35);
  for (const contract of RULE_CONTRACTS.values()) {
    assert.ok(contract.stage && ALL_REVIEW_STAGES.includes(contract.stage), `Missing stage on ${contract.ruleId}`);
    assert.equal(contract.stage, inferRuleStage(contract.ruleId));
    assert.equal(typeof contract.enabledByDefault, 'boolean');
  }
  const schRules = getRulesByStage('SCH');
  const pcbRules = getRulesByStage('PCB');
  assert.ok(schRules.length > 20);
  assert.ok(pcbRules.length >= 6);
  assert.equal(
    schRules.some((r) => pcbRules.some((p) => p.ruleId === r.ruleId)),
    false,
    'SCH and PCB rule sets must be disjoint',
  );
});

test('Stage 02: independent SCH / PCB / GBR scheduling isolates findings and never fakes PASS', () => {
  const snap = makeMixedSnapshot([
    {
      uniqueId: 'r0',
      designator: 'R1',
      partNumber: '0R',
      value: '0R',
      displayName: '0R',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: '+5V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);

  // 1. SCH-only run
  const schOnly = runDeterministicAuditWithCoverage(snap, { stages: ['SCH'] });
  assert.ok(schOnly.findings.some((f) => f.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR'));
  assert.equal(schOnly.findings.some((f) => f.stage === 'PCB'), false);
  assert.equal(schOnly.coverage.stageSummaries?.SCH.runState, 'COMPLETED');
  assert.equal(schOnly.coverage.stageSummaries?.SCH.conclusion, 'FAIL');
  assert.equal(schOnly.coverage.stageSummaries?.PCB.runState, 'NOT_RUN');
  assert.equal(schOnly.coverage.stageSummaries?.PCB.conclusion, 'UNKNOWN');
  assert.equal(schOnly.coverage.stageSummaries?.PCB.releaseImpact, 'UNVERIFIED_STAGE');
  const pcbEvalInSchRun = schOnly.coverage.ruleEvaluations?.find((r) => r.ruleId === 'DFM-PCB-DRC-VIOLATION');
  assert.equal(pcbEvalInSchRun?.runState, 'NOT_RUN');
  assert.equal(pcbEvalInSchRun?.counts.PASS, 0);

  // 2. PCB-only run
  const pcbOnly = runDeterministicAuditWithCoverage(snap, { stages: ['PCB'] });
  assert.ok(pcbOnly.findings.some((f) => f.ruleId === 'DFM-PCB-DRC-VIOLATION'));
  assert.ok(pcbOnly.findings.some((f) => f.ruleId === 'PCB-POWER-TRACE-TOO-NARROW'));
  assert.equal(pcbOnly.findings.some((f) => f.stage === 'SCH'), false);
  assert.equal(pcbOnly.coverage.stageSummaries?.PCB.runState, 'COMPLETED');
  assert.equal(pcbOnly.coverage.stageSummaries?.SCH.runState, 'NOT_RUN');
  assert.equal(pcbOnly.coverage.stageSummaries?.SCH.releaseImpact, 'UNVERIFIED_STAGE');

  // 3. GBR-only run without Gerber files: MUST honestly be NOT_APPLICABLE, never PASS
  const gbrOnly = runDeterministicAuditWithCoverage(snap, { stages: ['GBR'] });
  assert.equal(gbrOnly.findings.length, 0);
  assert.equal(gbrOnly.coverage.stageSummaries?.GBR.runState, 'COMPLETED');
  assert.equal(gbrOnly.coverage.stageSummaries?.GBR.conclusion, 'NOT_APPLICABLE');
  assert.ok(gbrOnly.coverage.stageSummaries?.GBR.coverageNote?.includes('暂不适用'));

  // 4. Reproducibility: two full runs on identical input produce identical findings and hashes
  const runA = runDeterministicAuditWithCoverage(snap);
  const runB = runDeterministicAuditWithCoverage(snap);
  assert.deepEqual(runA.findings, runB.findings);
  assert.deepEqual(runA.coverage.stageHashes, runB.coverage.stageHashes);
});

test('Stage 02: cooperative AbortSignal cancellation and hard safety floor protection', () => {
  const snap = makeMixedSnapshot([
    {
      uniqueId: 'r0',
      designator: 'R1',
      partNumber: '0R',
      value: '0R',
      displayName: '0R',
      footprint: 'R0603',
      partClass: 'Extended',
      pins: [
        { number: '1', name: '1', net: '+5V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);

  // Pre-aborted signal must mark stages CANCELLED and surface STAGE_CANCELLED in reviewStatus
  const ac = new AbortController();
  ac.abort();
  const cancelled = runDeterministicAuditWithCoverage(snap, { stages: ['SCH', 'PCB'], signal: ac.signal });
  assert.equal(cancelled.coverage.stageSummaries?.SCH.runState, 'CANCELLED');
  assert.equal(cancelled.coverage.stageSummaries?.PCB.runState, 'CANCELLED');
  assert.equal(cancelled.coverage.stageSummaries?.SCH.conclusion, 'UNKNOWN');
  const status = assessReviewStatus({ ...snap, pcbDrcState: 'clean' }, cancelled.findings, cancelled.coverage);
  assert.ok(status.collectionIssues.includes('STAGE_CANCELLED'));
  assert.notEqual(status.state, 'NO_KNOWN_FINDINGS');

  // Hard safety floor rule cannot be disabled; non-floor rule can be disabled
  const disabledRun = runDeterministicAuditWithCoverage(snap, {
    stages: ['SCH'],
    disabledRuleIds: ['ELEC-POWER-RAIL-SHORT-RESISTOR', 'DFM-JLCPCB-SMT-EXTENDED'],
  });
  assert.ok(
    disabledRun.findings.some((f) => f.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR'),
    'Hard safety floor rule must remain active even if passed in disabledRuleIds',
  );
  assert.equal(
    disabledRun.findings.some((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED'),
    false,
    'Non-floor rule should be skipped when disabled',
  );
});

test('Stage 02: dependency-driven stage invalidation and cross-project isolation', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'ohmwatch-s02-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'ohmwatch-s02-b-'));
  try {
    mkdirSync(join(dirA, 'gerber'), { recursive: true });
    writeFileSync(join(dirA, 'board.eprj3'), '{"v":1}');
    writeFileSync(join(dirA, 'sheet1.esch2'), 'SCH_V1');
    writeFileSync(join(dirA, 'layout.epcb2'), 'PCB_V1');
    writeFileSync(join(dirA, 'gerber', 'top.gtl'), 'GBR_V1');

    const policy1 = clonePresetPolicy('mcu-mainboard');
    const hBase = computeProjectStageHashes({ projectPath: dirA, policy: policy1 });

    // 1. SCH file changes -> SCH + SYNC invalidated; PCB + GBR stay valid
    writeFileSync(join(dirA, 'sheet1.esch2'), 'SCH_V2');
    const hSchChanged = computeProjectStageHashes({ projectPath: dirA, policy: policy1 });
    const invSch = computeStageInvalidation(hBase, hSchChanged);
    assert.deepEqual(invSch.invalidatedStages, ['SCH', 'SYNC']);
    assert.deepEqual(invSch.validStages, ['PCB', 'GBR']);

    // 2. PCB file changes -> PCB + SYNC invalidated; SCH + GBR stay valid
    writeFileSync(join(dirA, 'layout.epcb2'), 'PCB_V2');
    const hPcbChanged = computeProjectStageHashes({ projectPath: dirA, policy: policy1 });
    const invPcb = computeStageInvalidation(hSchChanged, hPcbChanged);
    assert.deepEqual(invPcb.invalidatedStages, ['PCB', 'SYNC']);
    assert.deepEqual(invPcb.validStages, ['SCH', 'GBR']);

    // 3. Gerber file changes -> GBR + SYNC invalidated; SCH + PCB stay valid
    writeFileSync(join(dirA, 'gerber', 'top.gtl'), 'GBR_V2');
    const hGbrChanged = computeProjectStageHashes({ projectPath: dirA, policy: policy1 });
    const invGbr = computeStageInvalidation(hPcbChanged, hGbrChanged);
    assert.deepEqual(invGbr.invalidatedStages, ['GBR', 'SYNC']);
    assert.deepEqual(invGbr.validStages, ['SCH', 'PCB']);

    // 4. Operating condition / policy change -> ALL 4 stages invalidated
    const policy2 = clonePresetPolicy('mcu-mainboard');
    policy2.operatingConditions = { pcbLayers: 4, pcbCopperOz: 2 };
    const hPolicyChanged = computeProjectStageHashes({ projectPath: dirA, policy: policy2 });
    const invPol = computeStageInvalidation(hGbrChanged, hPolicyChanged);
    assert.deepEqual(invPol.invalidatedStages, ['SCH', 'PCB', 'GBR', 'SYNC']);

    // 5. Cross-project isolation -> never reuse cached hashes across different project paths
    const crossProj = evaluateCacheStageStaleness({
      cachedProjectPath: dirA,
      currentProjectPath: dirB,
      cachedHashes: hBase,
      currentHashes: hBase,
    });
    assert.equal(crossProj.isAnyStale, true);
    assert.deepEqual(crossProj.invalidatedStages, ['SCH', 'PCB', 'GBR', 'SYNC']);
    assert.ok(crossProj.reasons.SCH.includes('PROJECT_PATH_MISMATCH'));
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('Stage 02: executeScan persists stageHashes/stageSummaries and invalidates cache on file edit', async () => {
  const projDir = mkdtempSync(join(tmpdir(), 'ohmwatch-s02-proj-'));
  const storeDir = mkdtempSync(join(tmpdir(), 'ohmwatch-s02-store-'));
  try {
    writeFileSync(join(projDir, 'demo.eprj3'), '{"project":"demo"}');
    writeFileSync(join(projDir, 'main.esch2'), 'SCH_REV_1');
    const store = new WorkflowStore(storeDir, { enforceAllowedRoots: false });
    const snap = makeMixedSnapshot([], { pcbDrcState: 'clean', pcbDrcItems: [] });

    let providerCalls = 0;
    const scan1 = await executeScan({
      projectPath: projDir,
      store,
      enforceAllowedRoots: false,
      stages: ['SCH'],
      snapshotProvider: async () => {
        providerCalls += 1;
        return snap;
      },
    });
    assert.equal(providerCalls, 1);
    assert.deepEqual(scan1.stages, ['SCH']);
    assert.equal(scan1.stageSummaries?.SCH.runState, 'COMPLETED');
    assert.equal(scan1.stageSummaries?.PCB.runState, 'NOT_RUN');
    assert.ok(scan1.stageHashes?.schHash && scan1.stageHashes.schHash !== 'NONE');

    // Modify schematic file: cachedScan MUST NOT be reused
    writeFileSync(join(projDir, 'main.esch2'), 'SCH_REV_2');
    let reusedFlag = true;
    const scan2 = await executeScan({
      projectPath: projDir,
      store,
      enforceAllowedRoots: false,
      stages: ['SCH'],
      cachedScan: scan1,
      onSnapshotReuse: (r) => {
        reusedFlag = r;
      },
      snapshotProvider: async () => {
        providerCalls += 1;
        return snap;
      },
    });
    assert.equal(reusedFlag, false);
    assert.equal(providerCalls, 2);
    assert.notEqual(scan2.sourceHash, scan1.sourceHash);
    assert.notEqual(scan2.stageHashes?.schHash, scan1.stageHashes?.schHash);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});
