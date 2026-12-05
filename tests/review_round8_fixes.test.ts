import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildSemanticPrompt, verifyAndNormalizeSemanticFindings } from '../src/analyzer/semanticAudit.ts';
import { executeApplyFix } from '../src/application/applyFix.ts';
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
    assert.equal(plan.operations[0].componentId, 'bom_1');
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Timeout safety: executeApplyFix preserves isolated directory on invoke timeout instead of racing cleanup', async () => {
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
        throw new LcedaInvokeError('REQUEST_TIMEOUT', 'cli-timeout');
      },
    });

    assert.equal(run.state, 'ROLLED_BACK');
    assert.equal(run.errorCode, 'EXECUTION_TIMEOUT');
    assert.equal(run.publishedOutputDir, undefined);
    assert.ok(run.isolatedContainerDir && existsSync(run.isolatedContainerDir));
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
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
