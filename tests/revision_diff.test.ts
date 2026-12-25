// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { AuditFinding } from '../src/analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { renderRevisionDiffMarkdown } from '../src/diff/markdown.ts';
import { computeRevisionDiff, diffRevisionTargets } from '../src/diff/revisionDiff.ts';
import type { RevisionArtifact, RevisionDiffReport } from '../src/diff/types.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

function makeSnapshot(
  projectName: string,
  components: ProjectComponent[],
  extra?: Partial<ProjectSnapshot>,
): ProjectSnapshot {
  const netMap = new Map<string, Array<{ uniqueId: string; designator: string; pinNumber: string; pinName: string }>>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      const list = netMap.get(p.net) ?? [];
      list.push({ uniqueId: c.uniqueId, designator: c.designator, pinNumber: p.number, pinName: p.name });
      netMap.set(p.net, list);
    }
  }
  return {
    projectName,
    capturedAt: '2026-12-25T00:00:00.000Z',
    netlistSource: 'epro2_schema',
    schDocumentState: 'available',
    components,
    nets: [...netMap.entries()].map(([name, pins]) => ({ name, pins })),
    nativeDrcExecuted: false,
    schDrcPassed: false,
    schDrcStrictPassed: false,
    schDrcDegraded: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
    ...extra,
  };
}

function makeFinding(overrides: Partial<AuditFinding>): AuditFinding {
  return {
    ruleId: 'ELEC-TEST-RULE',
    category: 'electrical',
    severity: 'medium',
    title: 'Test finding',
    designators: ['U1'],
    nets: ['+3V3'],
    evidence: 'test evidence',
    suggestion: 'test suggestion',
    autoFixable: false,
    findingKey: 'a'.repeat(64),
    evidenceHash: '1'.repeat(64),
    conclusion: 'FAIL',
    ...overrides,
  };
}

test('real STM32F103 MiniDev Rev1 -> Rev2 offline diff reports schematic, PCB, high-risk, and 5-way findings accurately', async () => {
  const report = await diffRevisionTargets({
    basePath: 'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2',
    headPath: 'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2',
    offline: true,
  });

  assert.equal(report.boardAlignment.aligned, true);
  assert.equal(report.boardAlignment.isMultiBoard, false);
  assert.equal(report.summary.componentsAdded, 6);
  assert.equal(report.summary.componentsRemoved, 0);
  assert.equal(report.summary.componentsModified, 3);
  assert.equal(report.summary.pinChanges, 6);
  assert.equal(report.summary.netsAdded, 2);
  assert.equal(report.summary.pcbChanged, true);

  // Only I2C pullup findings have explicit passedFindingKeys in Rev2; all other disappeared findings remain unverified.
  assert.equal(report.findings.fixed.length, 2);
  assert.ok(report.findings.fixed.every((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP'));
  assert.equal(report.findings.unverified.length, 10);
  assert.ok(report.findings.unverified.every((f) => f.reason === 'not_in_passed_finding_keys'));
  assert.equal(report.findings.new.length, 7);

  // High-risk auto-flag catches U2.VCC +5V -> +3V3 power domain rewiring and BOOT0 / NRST interface changes.
  assert.ok(report.highRiskChanges.some((h) => h.category === 'power_rail_broken_or_removed' && h.designators.includes('U2')));
  assert.ok(report.highRiskChanges.some((h) => h.category === 'critical_interface_or_protection_changed' && h.nets.includes('BOOT0')));

  const pcb = report.boards[0]?.pcb;
  assert.ok(pcb?.hasBasePcb && pcb?.hasHeadPcb);
  assert.equal(pcb.metrics.traceSegments.delta, 145);
  assert.equal(pcb.metrics.vias.delta, 6);
  assert.ok(pcb.placementChanges.length > 0);

  const md = renderRevisionDiffMarkdown(report);
  assert.match(md, /OhmWatch 硬件工程结构化改版 Diff 报告/);
  assert.match(md, /高风险变更自动标红/);
  assert.match(md, /严禁冒充 `fixed`/);
});

test('legacy JSON reports without passedFindingKeys strictly mark disappeared findings as unverified, never fixed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-diff-json-'));
  try {
    const f1 = makeFinding({ ruleId: 'ELEC-LED-CURRENT-LIMIT', findingKey: 'a'.repeat(64), evidenceHash: '1'.repeat(64), severity: 'high' });
    const f2 = makeFinding({ ruleId: 'DERATE-CAP-VOLTAGE', findingKey: 'b'.repeat(64), evidenceHash: '2'.repeat(64), severity: 'medium', designators: ['C1'] });
    const f2Regressed = makeFinding({ ruleId: 'DERATE-CAP-VOLTAGE', findingKey: 'b'.repeat(64), evidenceHash: '3'.repeat(64), severity: 'high', designators: ['C1'] });
    const f3Same = makeFinding({ ruleId: 'PROTO-I2C-SIZING', findingKey: 'c'.repeat(64), evidenceHash: '4'.repeat(64), severity: 'low', nets: ['I2C_SDA'] });
    const f3Mutated = makeFinding({ ruleId: 'PROTO-I2C-SIZING', findingKey: 'c'.repeat(64), evidenceHash: '5'.repeat(64), severity: 'low', nets: ['I2C_SDA'] });
    const f4New = makeFinding({ ruleId: 'DFM-OPEN-PASSIVE', findingKey: 'd'.repeat(64), evidenceHash: '6'.repeat(64), severity: 'medium', designators: ['R9'] });

    const baseJsonPath = join(dir, 'base.json');
    const headJsonPath = join(dir, 'head.json');
    writeFileSync(baseJsonPath, JSON.stringify({
      tool: 'OhmWatch', version: '1.1.0', mode: 'offline-readonly',
      project: { name: 'LegacyBoard_R1', capturedAt: '2026-01-01T00:00:00Z' },
      coverage: { unknownRailNets: [], unknownSupplySpecs: [], unknownCapRated: [] }, // NO passedFindingKeys
      findings: [f1, f2, f3Same],
    }), 'utf-8');
    writeFileSync(headJsonPath, JSON.stringify({
      tool: 'OhmWatch', version: '1.1.0', mode: 'offline-readonly',
      project: { name: 'LegacyBoard_R2', capturedAt: '2026-01-02T00:00:00Z' },
      coverage: { unknownRailNets: [], unknownSupplySpecs: [], unknownCapRated: [] }, // NO passedFindingKeys
      findings: [f2Regressed, f3Mutated, f4New],
    }), 'utf-8');

    const stdout = execFileSync(
      process.execPath,
      ['src/index.ts', 'diff', '--base', baseJsonPath, '--head', headJsonPath, '--json'],
      { cwd: process.cwd(), encoding: 'utf-8' },
    );
    const report = JSON.parse(stdout) as RevisionDiffReport;

    assert.equal(report.base.snapshotAvailable, false);
    assert.equal(report.head.snapshotAvailable, false);
    assert.equal(report.findings.fixed.length, 0);
    assert.equal(report.findings.unverified.length, 1);
    assert.equal(report.findings.unverified[0]?.ruleId, 'ELEC-LED-CURRENT-LIMIT');
    assert.equal(report.findings.unverified[0]?.reason, 'missing_passed_finding_keys');
    assert.equal(report.findings.regressed.length, 1);
    assert.equal(report.findings.regressed[0]?.ruleId, 'DERATE-CAP-VOLTAGE');
    assert.match(String(report.findings.regressed[0]?.reason), /severity_escalated:medium->high/);
    assert.equal(report.findings.unchanged.length, 1);
    assert.equal(report.findings.unchanged[0]?.evidenceChanged, true);
    assert.equal(report.findings.new.length, 1);
    assert.equal(report.findings.new[0]?.ruleId, 'DFM-OPEN-PASSIVE');
    assert.ok(report.limitations.some((l) => l.includes('passedFindingKeys')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waiver linkage distinguishes reusable unchanged waivers from invalidated waivers whose evidenceHash changed', () => {
  const rev1 = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
  const initialAudit = runDeterministicAuditWithCoverage(rev1);
  const sclHit = initialAudit.findings.find((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP' && f.nets.includes('I2C1_SCL'))!;
  const bootHit = initialAudit.findings.find((f) => f.ruleId === 'DS-STM32-BOOT0-FLOAT')!;
  assert.ok(sclHit.findingKey && sclHit.evidenceHash && bootHit.findingKey && bootHit.evidenceHash);

  const policy = {
    ...clonePresetPolicy('mcu-mainboard'),
    waivers: [
      {
        ruleId: sclHit.ruleId,
        target: 'I2C1_SCL',
        reason: 'Host board provides external I2C1_SCL pullup',
        findingKey: sclHit.findingKey,
        evidenceHash: sclHit.evidenceHash,
      },
      {
        ruleId: bootHit.ruleId,
        target: 'U1',
        reason: 'Reviewed BOOT0 jumper on prototype',
        findingKey: bootHit.findingKey,
        evidenceHash: bootHit.evidenceHash,
      },
    ],
  };

  // Mutate U1 part metadata / pin wiring slightly on a clone of rev1 so BOOT0 evidenceHash changes while I2C1_SCL stays identical.
  const mutatedRev1: ProjectSnapshot = {
    ...rev1,
    components: rev1.components.map((c) =>
      c.designator === 'U1' ? { ...c, value: 'STM32F103C8T6-REV-B' } : c,
    ),
  };

  const baseAudited = runDeterministicAuditWithCoverage(rev1, { policy });
  const headAudited = runDeterministicAuditWithCoverage(mutatedRev1, { policy });

  const baseArt: RevisionArtifact = {
    label: 'base', sourceKind: 'snapshot', projectName: 'MiniDev_R1', offline: true,
    snapshot: rev1, findings: baseAudited.findings, coverage: baseAudited.coverage, waivers: policy.waivers,
  };
  const headArt: RevisionArtifact = {
    label: 'head', sourceKind: 'snapshot', projectName: 'MiniDev_R1_Edited', offline: true,
    snapshot: mutatedRev1, findings: headAudited.findings, coverage: headAudited.coverage, waivers: policy.waivers,
  };

  const diff = computeRevisionDiff(baseArt, headArt, { policy });

  // Both SCL and BOOT0 touch U1, so mutating U1 changes evidenceHash for both waivers -> both invalidated!
  assert.equal(diff.waivers.invalidated.length, 2);
  assert.ok(diff.waivers.invalidated.every((w) => w.invalidationReason === 'evidence_hash_changed'));
  assert.ok(diff.waivers.invalidated.every((w) => w.waiverEvidenceHash && w.headEvidenceHash && w.waiverEvidenceHash !== w.headEvidenceHash));

  // Now test unchanged board -> both waivers are reusable and zero invalidated!
  const unchangedDiff = computeRevisionDiff(baseArt, baseArt, { policy });
  assert.equal(unchangedDiff.waivers.reusable.length, 2);
  assert.equal(unchangedDiff.waivers.invalidated.length, 0);

  // And if a finding disappears in Rev2 with passedFindingKeys -> waiver moves to resolvedOrNotTriggered with verifiedPass=true!
  const rev2 = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const rev2Audited = runDeterministicAuditWithCoverage(rev2, { policy });
  const rev2Art: RevisionArtifact = {
    label: 'head', sourceKind: 'snapshot', projectName: 'MiniDev_R2', offline: true,
    snapshot: rev2, findings: rev2Audited.findings, coverage: rev2Audited.coverage, waivers: policy.waivers,
  };
  const resolvedDiff = computeRevisionDiff(baseArt, rev2Art, { policy });
  const sclResolved = resolvedDiff.waivers.resolvedOrNotTriggered.find((w) => w.ruleId === 'PROTO-I2C-MISSING-PULLUP');
  assert.ok(sclResolved);
  assert.equal(sclResolved.verifiedPass, true);
});

test('high-risk detector red-flags all 4 required risk categories', () => {
  const baseSnap = makeSnapshot('PowerBoard_R1', [
    {
      uniqueId: 'u1', designator: 'U1', partNumber: 'STM32F103C8T6', displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'FB', net: 'BUCK_FB' },
        { number: '4', name: 'USB_DP', net: 'USB_DP' },
        { number: '5', name: 'IO1', net: 'SIG1' },
      ],
    },
    {
      uniqueId: 'c1', designator: 'C1', partNumber: '10uF', displayName: '10uF 25V', value: '10uF', ratedVoltage: '25V',
      pins: [{ number: '1', name: '1', net: '+3V3' }, { number: '2', name: '2', net: 'GND' }],
    },
    {
      uniqueId: 'c2', designator: 'C2', partNumber: '100nF', displayName: '100nF 25V', value: '100nF', ratedVoltage: '25V',
      pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: 'GND' }],
    },
    {
      uniqueId: 'r1', designator: 'R1', partNumber: '10k', displayName: '10k', value: '10k',
      pins: [{ number: '1', name: '1', net: '+3V3' }, { number: '2', name: '2', net: 'BUCK_FB' }],
    },
    {
      uniqueId: 'd1', designator: 'D1', partNumber: 'USBLC6-2SC6', displayName: 'ESD TVS',
      pins: [{ number: '1', name: 'IO1', net: 'USB_DP' }, { number: '2', name: 'GND', net: 'GND' }],
    },
  ]);

  const headSnap = makeSnapshot('PowerBoard_R2', [
    {
      uniqueId: 'u1', designator: 'U1', partNumber: 'STM32F103C8T6', displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '' }, // disconnected power pin!
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'FB', net: 'BUCK_FB' },
        { number: '4', name: 'USB_DP', net: 'USB_DM' }, // critical interface rewired!
        { number: '5', name: 'IO1', net: 'SIG1' },
      ],
    },
    // C1 removed (decoupling cap removed!)
    {
      uniqueId: 'c2', designator: 'C2', partNumber: '100nF', displayName: '100nF 10V', value: '100nF', ratedVoltage: '10V', // voltage rating downgraded 25V -> 10V!
      pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: 'GND' }],
    },
    {
      uniqueId: 'r1', designator: 'R1', partNumber: '20k', displayName: '20k', value: '20k', // feedback divider changed!
      pins: [{ number: '1', name: '1', net: '+3V3' }, { number: '2', name: '2', net: 'BUCK_FB' }],
    },
    // D1 (TVS ESD protection) removed!
  ]);

  const diff = computeRevisionDiff(
    { label: 'base', sourceKind: 'snapshot', projectName: 'PowerBoard_R1', offline: true, snapshot: baseSnap, findings: [] },
    { label: 'head', sourceKind: 'snapshot', projectName: 'PowerBoard_R2', offline: true, snapshot: headSnap, findings: [] },
  );

  const cats = new Set(diff.highRiskChanges.map((r) => r.category));
  assert.ok(cats.has('power_rail_broken_or_removed'));
  assert.ok(cats.has('decoupling_cap_removed_or_reduced'));
  assert.ok(cats.has('voltage_rating_or_divider_changed'));
  assert.ok(cats.has('critical_interface_or_protection_changed'));
  assert.ok(diff.highRiskChanges.some((r) => r.designators.includes('C2') && r.category === 'voltage_rating_or_divider_changed'));
  assert.ok(diff.highRiskChanges.some((r) => r.designators.includes('R1') && r.category === 'voltage_rating_or_divider_changed'));
  assert.ok(diff.highRiskChanges.some((r) => r.designators.includes('D1') && r.category === 'critical_interface_or_protection_changed'));
});

test('multi-board diff aligns strictly by boardId and explicitly discloses unmatched or missing boardIds', () => {
  const boardA1 = makeSnapshot('Main_R1', [
    { uniqueId: 'r1', designator: 'R1', partNumber: '10k', displayName: '10k', value: '10k', pins: [{ number: '1', name: '1', net: '+3V3' }, { number: '2', name: '2', net: 'GND' }] },
  ], { boardId: 'board-main', boardName: 'MainBoard' });
  const boardA2 = makeSnapshot('Main_R2', [
    { uniqueId: 'r1', designator: 'R1', partNumber: '4.7k', displayName: '4.7k', value: '4.7k', pins: [{ number: '1', name: '1', net: '+3V3' }, { number: '2', name: '2', net: 'GND' }] },
  ], { boardId: 'board-main', boardName: 'MainBoard' });
  const boardB1 = makeSnapshot('SubB_R1', [], { boardId: 'board-sub-b', boardName: 'SubBoardB' });
  const boardC2 = makeSnapshot('SubC_R2', [], { boardId: 'board-sub-c', boardName: 'SubBoardC' });

  const baseMulti: ProjectSnapshot = { ...boardA1, boardId: undefined, boards: [boardA1, boardB1] };
  const headMulti: ProjectSnapshot = { ...boardA2, boardId: undefined, boards: [boardA2, boardC2] };

  const fSubB = makeFinding({ boardId: 'board-sub-b', ruleId: 'ELEC-SUB-B', findingKey: 'e'.repeat(64) });
  const fSubC = makeFinding({ boardId: 'board-sub-c', ruleId: 'ELEC-SUB-C', findingKey: 'f'.repeat(64) });

  const diff = computeRevisionDiff(
    { label: 'base', sourceKind: 'snapshot', projectName: 'Multi_R1', offline: true, snapshot: baseMulti, findings: [fSubB] },
    { label: 'head', sourceKind: 'snapshot', projectName: 'Multi_R2', offline: true, snapshot: headMulti, findings: [fSubC] },
  );

  assert.equal(diff.boardAlignment.isMultiBoard, true);
  assert.equal(diff.boardAlignment.aligned, false);
  assert.deepEqual(diff.boardAlignment.matchedBoards.map((b) => b.boardId), ['board-main']);
  assert.deepEqual(diff.boardAlignment.unmatchedBaseBoards.map((b) => b.boardId), ['board-sub-b']);
  assert.deepEqual(diff.boardAlignment.unmatchedHeadBoards.map((b) => b.boardId), ['board-sub-c']);
  assert.ok(diff.boardAlignment.warnings.length >= 2);

  const mainBoard = diff.boards.find((b) => b.boardId === 'board-main')!;
  assert.equal(mainBoard.alignmentStatus, 'matched');
  assert.equal(mainBoard.components.modified.length, 1);
  assert.equal(mainBoard.components.modified[0]?.designator, 'R1');

  assert.equal(diff.findings.unverified.length, 1);
  assert.equal(diff.findings.unverified[0]?.reason, 'board_unmatched');
  assert.equal(diff.findings.new.length, 1);
  assert.equal(diff.findings.new[0]?.boardId, 'board-sub-c');

  const md = renderRevisionDiffMarkdown(diff);
  assert.match(md, /多板 `boardId` 对齐结果/);
  assert.match(md, /UNALIGNED/);
});

test('CLI diff writes --out-md and validates required flags strictly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-diff-cli-'));
  try {
    const outMd = join(dir, 'report.md');
    const stdout = execFileSync(
      process.execPath,
      [
        'src/index.ts', 'diff',
        '--base', 'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2',
        '--head', 'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2',
        '--offline', '--json', '--out-md', outMd,
      ],
      { cwd: process.cwd(), encoding: 'utf-8' },
    );
    const parsed = JSON.parse(stdout) as RevisionDiffReport;
    assert.equal(parsed.tool, 'OhmWatch');
    assert.equal(parsed.summary.componentsAdded, 6);
    const mdContent = readFileSync(outMd, 'utf-8');
    assert.match(mdContent, /STM32F103_MiniDev_Rev1/);
    assert.match(mdContent, /STM32F103_MiniDev_Rev2/);

    assert.throws(() => {
      execFileSync(process.execPath, ['src/index.ts', 'diff', '--base', 'only-base.epro2'], {
        cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe',
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
