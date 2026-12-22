// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildSemanticPrompt, verifyAndNormalizeSemanticFindings } from '../src/analyzer/semanticAudit.ts';
import { ApplyTimeoutError, executeApplyFix, executeCleanupOrphanedRuns } from '../src/application/applyFix.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan } from '../src/application/scan.ts';
import { executeVerify } from '../src/application/verify.ts';
import { LcedaInvokeError } from '../src/cli/lceda.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';
import { recordHumanApproval, WorkflowStore } from '../src/security/approval.ts';

function makeSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectName: 'round8-test',
    capturedAt: '2026-12-05T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    ...overrides,
  };
}

function makeTempProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-proj-'));
  writeFileSync(join(dir, 'demo.eprj3'), JSON.stringify({ name: 'demo' }), 'utf-8');
  return dir;
}

test('P2-62 & P2-68: canvas_fallback suppresses ELEC-ISOLATED-COMPONENT false positives and records coverage blind spot', () => {
  const snap = makeSnapshot({
    netlistSource: 'canvas_fallback',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '1', name: 'VDD', net: '' },
          { number: '2', name: 'VSS', net: '' },
        ],
      },
    ],
    nets: [],
  });

  const { findings, coverage } = runDeterministicAuditWithCoverage(snap);
  assert.ok(!findings.some((f) => f.ruleId === 'ELEC-ISOLATED-COMPONENT'));
  assert.equal(coverage.netlistUnavailable, true);
  assert.ok(coverage.skippedRules?.includes('ELEC-ISOLATED-COMPONENT'));
});

test('P1-66, P3-69 & P3-70: pure designators, relatedParts/objectTypes separation, truncation notice, and AUTOREFDES branch', () => {
  const snap = makeSnapshot({
    components: [
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: 'CL10A106KP8NNNC',
        displayName: '10uF 0603',
        lcscId: 'C19702',
        partClass: 'Extended Part',
        ratedVoltage: '10V',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ uniqueId: 'c1', designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [{ uniqueId: 'c1', designator: 'C1', pinNumber: '2', pinName: '2' }] },
    ],
    schDrcItems: [{ type: 'warn', rule: 'AUTOREFDES', primitiveCount: 2 }],
    pcbDrcState: 'failed',
    pcbDrcItems: Array.from({ length: 6 }, (_, i) => ({
      ruleName: 'SafeSpacing',
      errorType: 'Safe Spacing',
      explanation: `Violation ${i + 1}`,
      obj1: `t${i}`,
      obj1Type: 'Track',
      obj2: `t${i + 10}`,
      obj2Type: 'Track',
    })),
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);

  const ext = findings.find((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED');
  assert.ok(ext);
  assert.deepEqual(ext.designators, ['C1']);
  assert.deepEqual(ext.relatedParts, ['C19702']);

  const pcb = findings.find((f) => f.ruleId === 'DFM-PCB-DRC-VIOLATION');
  assert.ok(pcb);
  assert.deepEqual(pcb.designators, []);
  assert.deepEqual(pcb.objectTypes, ['Track↔Track']);
  assert.deepEqual(pcb.truncated, { shown: 5, total: 6 });
  assert.match(pcb.evidence, /共 6 项/);

  const unann = findings.find((f) => f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR');
  assert.ok(unann);
  assert.deepEqual(unann.designators, []);
  assert.equal(unann.autoFixable, false);
  assert.equal(unann.aggregate?.total, 1);
  assert.match(unann.evidence, /AUTOREFDES/);
});

test('P1-3: malformed project datasheets/*.json surfaces warning in coverage instead of silent swallow', () => {
  const projDir = makeTempProjectDir();
  try {
    mkdirSync(join(projDir, 'datasheets'), { recursive: true });
    writeFileSync(join(projDir, 'datasheets', 'broken.json'), '{not-valid-json', 'utf-8');
    const { coverage } = runDeterministicAuditWithCoverage(makeSnapshot(), { projectRootDir: projDir });
    assert.equal(coverage.datasheetLoadWarnings?.length, 1);
    assert.match(coverage.datasheetLoadWarnings![0], /broken\.json/);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
  }
});

test('P1-57: executePlanFix skips unannotated components with addIntoBom=false', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    const snap = makeSnapshot({
      components: [
        {
          uniqueId: 'non_bom_1',
          designator: 'H?',
          partNumber: 'MOUNTING_HOLE',
          displayName: 'Mounting Hole',
          addIntoBom: false,
          pins: [],
        },
        {
          uniqueId: 'bom_1',
          designator: 'R?',
          partNumber: '0603WAF1002T5E',
          displayName: '10k 0603',
          addIntoBom: true,
          pins: [{ number: '1', name: '1', net: '3V3' }],
        },
      ],
      nets: [{ name: '3V3', pins: [{ uniqueId: 'bom_1', designator: 'R?', pinNumber: '1', pinName: '1' }] }],
    });

    const plan = await executePlanFix({
      projectPath: projDir,
      store,
      scanOptions: {
        allowedRoots: [projDir],
        snapshotProvider: async () => snap,
      },
    });

    assert.equal(plan.operations.length, 1);
    assert.equal(plan.operations[0].kind, 'assign_designator');
    assert.equal(plan.operations[0].componentId, 'bom_1');
    assert.deepEqual(plan.excluded, [{ componentId: 'non_bom_1', reason: 'Add into BOM = no' }]);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('N1 timeout safety & cleanup: ApplyTimeoutError transitions to TIMED_OUT, preserves container, and cleanup reclaims both', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-state-'));
  const workDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-work-'));
  try {
    const store = new WorkflowStore(stateDir);
    const snap = makeSnapshot({
      components: [
        {
          uniqueId: 'r_unann',
          designator: 'R?',
          partNumber: '0603WAF1002T5E',
          displayName: '10k',
          addIntoBom: true,
          pins: [{ number: '1', name: '1', net: '3V3' }],
        },
      ],
      nets: [{ name: '3V3', pins: [{ uniqueId: 'r_unann', designator: 'R?', pinNumber: '1', pinName: '1' }] }],
    });

    const plan = await executePlanFix({
      projectPath: projDir,
      store,
      scanOptions: {
        allowedRoots: [projDir],
        snapshotProvider: async () => snap,
      },
    });
    recordHumanApproval(store, {
      plan,
      actorId: 'tester',
      sessionId: 'tty-test',
      decision: 'APPROVED',
    });

    const run = await executeApplyFix({
      planId: plan.planId,
      store,
      allowedRoots: [projDir],
      workspaceRootDir: workDir,
      executor: async () => {
        throw new ApplyTimeoutError('sess_orphan_123', new LcedaInvokeError('REQUEST_TIMEOUT', 'cli-timeout'));
      },
    });

    assert.equal(run.state, 'TIMED_OUT');
    assert.equal(run.errorCode, 'APPLY_TIMEOUT');
    assert.equal(run.publishedOutputDir, undefined);
    assert.equal(run.orphanedSessionId, 'sess_orphan_123');
    assert.ok(run.orphanedContainerDir && existsSync(run.orphanedContainerDir));

    const closedSessions: string[] = [];
    const cleaned = await executeCleanupOrphanedRuns({
      store,
      workspaceRootDir: workDir,
      closeSessionFn: async (sid) => {
        closedSessions.push(sid);
      },
    });

    assert.deepEqual(cleaned.cleanedRunIds, [run.runId]);
    assert.deepEqual(closedSessions, ['sess_orphan_123']);
    assert.equal(existsSync(run.orphanedContainerDir!), false);
    assert.equal(store.getRun(run.runId)?.state, 'CLEANED');
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('N4 & 9.7: VERIFY_INCOMPLETE cleans up orphaned isolated directory, and planFix uses objectTypes in manualSuggestions', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-state-'));
  const workDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-work-'));
  try {
    const store = new WorkflowStore(stateDir);
    const beforeSnap = makeSnapshot({
      components: [
        {
          uniqueId: 'r_unann',
          designator: 'R?',
          partNumber: '0603WAF1002T5E',
          displayName: '10k',
          addIntoBom: true,
          pins: [{ number: '1', name: '1', net: '3V3' }],
        },
      ],
      nets: [{ name: '3V3', pins: [{ uniqueId: 'r_unann', designator: 'R?', pinNumber: '1', pinName: '1' }] }],
      pcbDrcState: 'failed',
      pcbDrcItems: [
        {
          ruleName: 'SafeSpacing',
          errorType: 'Safe Spacing',
          explanation: 'Track too close',
          obj1: 't1',
          obj1Type: 'Track',
          obj2: 't2',
          obj2Type: 'Track',
        },
      ],
    });

    const plan = await executePlanFix({
      projectPath: projDir,
      store,
      scanOptions: {
        allowedRoots: [projDir],
        snapshotProvider: async () => beforeSnap,
      },
    });
    assert.ok(plan.manualSuggestions.some((s) => s.includes('Track↔Track')));

    recordHumanApproval(store, {
      plan,
      actorId: 'tester',
      sessionId: 'tty-test',
      decision: 'APPROVED',
    });

    const run = await executeApplyFix({
      planId: plan.planId,
      store,
      allowedRoots: [projDir],
      workspaceRootDir: workDir,
      executor: async ({ operations }) => ({ appliedIds: operations.map((o) => o.id) }),
      snapshotProvider: async () => makeSnapshot({ pcbDrcState: 'apiFailed' }),
    });

    assert.equal(run.state, 'VERIFY_INCOMPLETE');
    assert.equal(run.publishedOutputDir, undefined);
    assert.ok(run.isolatedContainerDir);
    assert.equal(existsSync(run.isolatedContainerDir!), false);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('P3-71: max-only absoluteMaximum supply spec records unknownMinVoltage in coverage', () => {
  const snap = makeSnapshot({
    components: [
      {
        uniqueId: 'u_abs',
        designator: 'U5',
        partNumber: 'CUSTOM_REG',
        displayName: 'Custom Reg',
        supplyVoltage: 'Abs Max 18V',
        pins: [{ number: '1', name: 'VIN', net: '12V' }],
      },
    ],
    nets: [{ name: '12V', pins: [{ uniqueId: 'u_abs', designator: 'U5', pinNumber: '1', pinName: 'VIN' }] }],
  });
  const { coverage } = runDeterministicAuditWithCoverage(snap);
  assert.ok(coverage.unknownMinVoltage?.some((s) => s.includes('U5:Abs Max 18V')));
});

test('P2-61: pcbDrcState=apiFailed marks executeVerify as INCOMPLETE', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r8-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    const beforeSnap = makeSnapshot();
    const beforeScan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => beforeSnap,
    });
    const plan = await executePlanFix({ scanId: beforeScan.scanId, store });
    const verify = await executeVerify({
      plan,
      beforeScan,
      repairedProjectDir: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => makeSnapshot({ pcbDrcState: 'apiFailed', pcbDrcApiFailures: ['pcb_PrimitiveLine.getAll: boom'] }),
    });
    assert.equal(verify.status, 'INCOMPLETE');
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P1-59, P3-64 & Markdown: unrelatedNetDroppedCount, manufacturer prompt projection, and updated report fields', () => {
  const snap = makeSnapshot({
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        manufacturer: 'STMicroelectronics',
        pins: [{ number: '1', name: 'VDD', net: '3V3' }],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'I2C_SDA', pins: [] },
    ],
  });

  const prompt = buildSemanticPrompt(snap, []);
  assert.match(prompt, /STMicroelectronics/);

  const verified = verifyAndNormalizeSemanticFindings(
    {
      findings: [
        {
          ruleId: 'AI-TEST',
          category: 'electrical',
          severity: 'high',
          title: 'Unrelated net claim',
          designators: ['U1'],
          nets: ['I2C_SDA'],
          evidence: 'U1 touches I2C_SDA',
          suggestion: 'Check',
        },
      ],
    },
    snap,
    [],
  );
  assert.equal(verified.hallucinationDroppedCount, 1);
  assert.equal(verified.unrelatedNetDroppedCount, 1);

  const md = renderScanMarkdown({
    tool: 'OhmWatch',
    version: '0.6.0',
    mode: 'eprj3-readonly-stage',
    project: {
      name: 'demo',
      capturedAt: '2026-12-05T00:00:00Z',
      netlistSource: 'canvas_fallback',
      formatValidationProblems: 0,
      formatValidationWarnings: 2,
      componentCount: 1,
      netCount: 0,
      schDrcPassed: false,
      schDrcStrictPassed: false,
      schDrcDegraded: true,
      schDrcItemCount: 0,
      pcbDrcState: 'apiFailed',
      pcbDrcApiFailures: ['pcb_PrimitiveLine.getAll: timeout'],
      pcbDrcCount: 0,
      coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 2, pagesScanned: 2 },
    },
    semanticModel: {
      vendor: 'DeepSeek',
      model: 'deepseek-chat',
      durationMs: 120,
      acceptedCount: 0,
      hallucinationDroppedCount: 1,
      unrelatedNetDroppedCount: 1,
    },
    coverage: {
      unknownRailNets: [],
      unknownSupplySpecs: [],
      unknownCapRated: [],
      netlistUnavailable: true,
      datasheetLoadWarnings: ['broken.json: syntax error'],
    },
    summary: { total: 1, deterministicCount: 1, semanticCount: 0, critical: 0, high: 0, medium: 1, low: 0, autoFixable: 1 },
    findings: [
      {
        ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
        category: 'dfm',
        severity: 'medium',
        title: 'Unannotated',
        designators: ['R?'],
        relatedParts: ['C19702'],
        objectTypes: ['Track↔Track'],
        nets: [],
        evidence: '1 unannotated',
        suggestion: 'plan -> approve -> apply',
        autoFixable: true,
      },
    ],
  });

  assert.match(md, /严格模式 `FAIL`/);
  assert.match(md, /已降级为布尔模式/);
  assert.match(md, /警告 2 项/);
  assert.match(md, /板 1\/1 · 原理图页 2\/2/);
  assert.match(md, /其中无关网络 1 项/);
  assert.match(md, /网表不可用/);
  assert.match(md, /broken\.json/);
  assert.match(md, /关联料号.*C19702/);
  assert.match(md, /涉事对象类型.*Track↔Track/);
  assert.match(md, /plan -> approve -> apply/);
  assert.doesNotMatch(md, /`ohmwatch fix`/);
});

test('extended shunts count a shared part once and exclude unpopulated positions', () => {
  const components = ['R1','R2','R3','R4'].map((designator, i) => ({
    designator, uniqueId: designator, value: i === 2 ? 'DNP' : '20mΩ', addIntoBom: i !== 3,
    displayName: '20mΩ', partNumber: 'LCSR2512FR020Q9L', lcscId: 'C520402', partClass: 'Extended Part', pins: [],
  }));
  const f = runDeterministicAuditWithCoverage(makeSnapshot({ components })).findings.find(f => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED');
  assert.deepEqual(f?.designators, ['R1','R2']);
  assert.deepEqual(f?.relatedParts, ['C520402']);
  assert.match(f!.suggestion, /采样精度/);
  assert.doesNotMatch(f!.evidence, /¥/);
});
