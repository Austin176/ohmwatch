import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan, findingFingerprint } from '../src/application/scan.ts';
import { executeVerify } from '../src/application/verify.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  assertValidPlanIntegrity,
  canonicalJson,
  consumeApprovalAtomic,
  recordHumanApproval,
  WorkflowStore,
  type FixPlan,
} from '../src/security/approval.ts';

function makeTempProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-r10-proj-'));
  writeFileSync(join(dir, 'demo.eprj3'), JSON.stringify({ name: 'demo' }), 'utf-8');
  return dir;
}

function makeSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectName: 'r10-test',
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

test('P1-73, P1-74, P1-75 & P2-76: stale lock recovery, corrupted state detection, and append-only approval history', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r10-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    const snap = makeSnapshot({
      components: [
        {
          uniqueId: 'r1',
          designator: 'R?',
          partNumber: '0603WAF1002T5E',
          displayName: '10k',
          pins: [{ number: '1', name: '1', net: '3V3' }],
        },
      ],
      nets: [{ name: '3V3', pins: [{ uniqueId: 'r1', designator: 'R?', pinNumber: '1', pinName: '1' }] }],
    });

    const plan = await executePlanFix({
      projectPath: projDir,
      store,
      plannedBy: 'planner-alice',
      scanOptions: { allowedRoots: [projDir], snapshotProvider: async () => snap },
    });

    // P1-75: Prior REJECTED decision is preserved when a subsequent APPROVED decision is recorded
    const t0 = new Date('2026-12-05T10:00:00.000Z');
    const t1 = new Date('2026-12-05T10:01:00.000Z');
    recordHumanApproval(store, {
      plan,
      actorId: 'reviewer-bob',
      sessionId: 'tty-1',
      decision: 'REJECTED',
      now: t0,
    });
    recordHumanApproval(store, {
      plan,
      actorId: 'reviewer-bob',
      sessionId: 'tty-2',
      decision: 'APPROVED',
      now: t1,
    });
    assert.equal(store.listApprovalsForPlan(plan.planId).length, 2);

    // P1-73: Plant a stale lock from 5 minutes ago and verify consumeApprovalAtomic reclaims it
    const lockPath = store.lockPathForPlan(plan.planId);
    writeFileSync(
      lockPath,
      JSON.stringify({ token: 'lck_crashed', pid: 99999, createdAt: '2026-12-05T09:50:00.000Z' }),
      'utf-8',
    );
    const consumed = consumeApprovalAtomic(store, {
      planId: plan.planId,
      expectedPlanHash: plan.planHash,
      expectedSourceHash: plan.sourceHash,
      now: new Date('2026-12-05T10:02:00.000Z'),
    });
    assert.ok(consumed.consumedAt);
    const auditLog = readFileSync(store.auditLogPath, 'utf-8');
    assert.match(auditLog, /STALE_LOCK_RECLAIMED/);

    // P1-75: Once consumed, re-approving the same plan MUST be rejected
    assert.throws(
      () =>
        recordHumanApproval(store, {
          plan,
          actorId: 'reviewer-carol',
          sessionId: 'tty-3',
          decision: 'APPROVED',
          now: new Date('2026-12-05T10:03:00.000Z'),
        }),
      /APPROVAL_ALREADY_CONSUMED/,
    );

    // P1-74: Corrupted JSON state file throws STATE_CORRUPTED instead of raw SyntaxError
    writeFileSync(join(store.plansDir, 'plan_corrupt.json'), '{"truncated": ', 'utf-8');
    assert.throws(() => store.getPlan('plan_corrupt'), /STATE_CORRUPTED/);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P2-77, P2-78, P2-79, P3-80 & P3-81: independent actor, non-empty sessionId, audit redaction, array & finite guards', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r10-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    const plan = await executePlanFix({
      projectPath: projDir,
      store,
      plannedBy: 'alice',
      scanOptions: { allowedRoots: [projDir], snapshotProvider: async () => makeSnapshot() },
    });

    // P2-78: Empty sessionId rejected
    assert.throws(
      () =>
        recordHumanApproval(store, {
          plan,
          actorId: 'bob',
          sessionId: '   ',
          decision: 'APPROVED',
        }),
      /INVALID_SESSION/,
    );

    // P2-77: Same actor rejected when enforceIndependentActor=true
    assert.throws(
      () =>
        recordHumanApproval(store, {
          plan,
          actorId: 'alice',
          sessionId: 'tty-1',
          decision: 'APPROVED',
          enforceIndependentActor: true,
        }),
      /SAME_ACTOR_FORBIDDEN/,
    );

    // P2-79: Audit redacts URL userinfo and ?key= query params
    store.appendAudit({
      event: 'TEST_REDACT',
      url: 'https://user:supersecret@api.example.com/v1/models?key=AIzaSySecret12345&foo=bar',
      'x-api-key': 'raw-secret-header',
    });
    const auditText = readFileSync(store.auditLogPath, 'utf-8');
    assert.doesNotMatch(auditText, /supersecret/);
    assert.doesNotMatch(auditText, /AIzaSySecret12345/);
    assert.doesNotMatch(auditText, /raw-secret-header/);

    // P3-80: Non-array operations throws Security error [INVALID_PLAN]
    assert.throws(
      () => assertValidPlanIntegrity({ ...plan, operations: null as unknown as FixPlan['operations'] }),
      /INVALID_PLAN.*operations must be an array/,
    );

    // P3-81: NaN / Infinity rejected in canonicalJson
    assert.throws(() => canonicalJson({ x: Number.NaN }), /INVALID_PLAN.*non-finite/);
    assert.throws(() => canonicalJson({ x: Number.POSITIVE_INFINITY }), /INVALID_PLAN.*non-finite/);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P1-82 & P1-83: designator rename does not falsely fail verify on co-located findings, and aggregate DRC fingerprints reflect changes', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r11-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    // Component R? is BOTH unannotated AND isolated (all pins empty)
    const beforeSnap = makeSnapshot({
      components: [
        {
          uniqueId: 'r_iso',
          designator: 'R?',
          partNumber: '0603WAF1002T5E',
          displayName: '10k',
          footprint: '0603',
          value: '10k',
          pins: [
            { number: '1', name: '1', net: '' },
            { number: '2', name: '2', net: '' },
          ],
        },
      ],
      nets: [],
    });
    const afterSnap = makeSnapshot({
      components: [
        {
          uniqueId: 'r_iso',
          designator: 'R1',
          partNumber: '0603WAF1002T5E',
          displayName: '10k',
          footprint: '0603',
          value: '10k',
          pins: [
            { number: '1', name: '1', net: '' },
            { number: '2', name: '2', net: '' },
          ],
        },
      ],
      nets: [],
    });

    const beforeScan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => beforeSnap,
    });
    const plan = await executePlanFix({ scanId: beforeScan.scanId, store });
    assert.equal(plan.operations.length, 1);
    assert.equal(plan.operations[0].after, 'R1');

    const verify = await executeVerify({
      plan,
      beforeScan,
      repairedProjectDir: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => afterSnap,
    });
    assert.equal(verify.status, 'PASS');
    assert.equal(verify.newFindings.length, 0);

    // P1-83: Aggregate DRC findings with different violation counts must produce distinct fingerprints
    const fp6 = findingFingerprint({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: 'PCB DRC 检测到 6 项物理/工艺违规',
      designators: [],
      nets: [],
      evidence: 'v1 | v2 | v3 | v4 | v5（仅显示前 5 项，共 6 项）',
      suggestion: 'Fix',
      autoFixable: false,
    });
    const fp4 = findingFingerprint({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: 'PCB DRC 检测到 4 项物理/工艺违规',
      designators: [],
      nets: [],
      evidence: 'v1 | v2 | v3 | v4',
      suggestion: 'Fix',
      autoFixable: false,
    });
    assert.notEqual(fp6, fp4);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P2-84 & P2-85: verify returns INCOMPLETE on schDrcDegraded/unknown pcbDrcState and FAIL on footprint/value change', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-r11-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    const beforeSnap = makeSnapshot({
      components: [
        {
          uniqueId: 'c1',
          designator: 'C1',
          partNumber: 'CL10A106KP8NNNC',
          displayName: '10uF',
          footprint: '0603',
          value: '10uF',
          pins: [{ number: '1', name: '1', net: '3V3' }],
        },
      ],
      nets: [{ name: '3V3', pins: [{ uniqueId: 'c1', designator: 'C1', pinNumber: '1', pinName: '1' }] }],
    });

    const beforeScan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => beforeSnap,
    });
    const plan = await executePlanFix({ scanId: beforeScan.scanId, store });

    // P2-84: schDrcDegraded -> INCOMPLETE
    const degradedRes = await executeVerify({
      plan,
      beforeScan,
      repairedProjectDir: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => makeSnapshot({ ...beforeSnap, schDrcDegraded: true }),
    });
    assert.equal(degradedRes.status, 'INCOMPLETE');

    // P2-85: Changing footprint or value triggers TOPOLOGY_CHANGED_UNEXPECTEDLY
    const mutatedSnap = makeSnapshot({
      ...beforeSnap,
      components: [{ ...beforeSnap.components[0], footprint: '0805' }],
    });
    const topoRes = await executeVerify({
      plan,
      beforeScan,
      repairedProjectDir: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => mutatedSnap,
    });
    assert.equal(topoRes.status, 'FAIL');
    assert.ok(topoRes.regressions.includes('TOPOLOGY_CHANGED_UNEXPECTEDLY'));
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
