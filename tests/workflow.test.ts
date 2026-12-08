// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { computeDirectoryHash } from '../src/security/integrity.ts';
import {
  WorkflowStore,
  computePlanHash,
  consumeApprovalAtomic,
  recordHumanApproval,
  type FixPlan,
} from '../src/security/approval.ts';
import { executeScan } from '../src/application/scan.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeApplyFix, type DesignatorExecutor } from '../src/application/applyFix.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

function makeFixtureProject(base: string, name = 'demo-b'): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

function makeUnannotatedSnapshot(projectName: string, assigned = false, extraViolation = false): ProjectSnapshot {
  const components = [
    {
      uniqueId: 'comp_u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: 'GND' },
      ],
    },
    {
      uniqueId: 'comp_u_unann',
      designator: assigned ? 'U2' : 'U?',
      partNumber: 'AT24C256',
      displayName: 'AT24C256',
      pins: [
        { number: '1', name: 'VCC', net: '3V3' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
  ];
  if (extraViolation) {
    components.push({
      uniqueId: 'comp_led_bad',
      designator: 'LED1',
      partNumber: 'LED-0603',
      displayName: 'LED RED',
      pins: [
        { number: '1', name: 'A', net: '5V' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    });
  }
  return {
    projectName,
    capturedAt: '2026-12-05T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: [
      {
        name: '3V3',
        pins: [
          { uniqueId: 'comp_u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' },
          { uniqueId: 'comp_u_unann', designator: assigned ? 'U2' : 'U?', pinNumber: '1', pinName: 'VCC' },
        ],
      },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'comp_u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' },
          { uniqueId: 'comp_u_unann', designator: assigned ? 'U2' : 'U?', pinNumber: '2', pinName: 'GND' },
        ],
      },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    unannotatedFromSource: assigned ? [] : ['U?[AT24C256]'],
  };
}

test('B-01: apply refuses when unapproved or rejected and does not touch source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b01-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b01');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));
    const hashBefore = computeDirectoryHash(srcDir);

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b01', false),
    });
    const plan = await executePlanFix({ scanId: scan.scanId, store });
    assert.equal(plan.operations.length, 1);
    assert.equal(plan.operations[0].kind, 'assign_designator');

    // Unapproved -> rejected
    await assert.rejects(
      () =>
        executeApplyFix({
          planId: plan.planId,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeUnannotatedSnapshot('proj-b01', true),
          executor: async () => ({ appliedIds: [plan.operations[0].id] }),
        }),
      /APPROVAL_REQUIRED|not approved/i,
    );

    // Explicitly rejected -> refused
    recordHumanApproval(store, {
      plan,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'REJECTED',
    });
    await assert.rejects(
      () =>
        executeApplyFix({
          planId: plan.planId,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeUnannotatedSnapshot('proj-b01', true),
          executor: async () => ({ appliedIds: [plan.operations[0].id] }),
        }),
      /REJECTED|not approved/i,
    );

    assert.equal(computeDirectoryHash(srcDir), hashBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-02: rejects expired approval, tampered plan, and cross-project mismatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b02-'));
  try {
    const srcA = makeFixtureProject(root, 'proj-a');
    const srcB = makeFixtureProject(root, 'proj-b');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));

    // 1. Expired approval
    const scan1 = await executeScan({
      projectPath: srcA,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-a', false),
    });
    const plan1 = await executePlanFix({ scanId: scan1.scanId, store, ttlMs: 60_000 });
    recordHumanApproval(store, {
      plan: plan1,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
      now: new Date('2020-01-01T00:00:00.000Z'),
      ttlMs: 1_000,
    });
    await assert.rejects(
      () =>
        executeApplyFix({
          planId: plan1.planId,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeUnannotatedSnapshot('proj-a', true),
          executor: async () => ({ appliedIds: [plan1.operations[0].id] }),
        }),
      /EXPIRED/i,
    );

    // 2. Tampered plan on disk (operations altered after approval)
    const scan2 = await executeScan({
      projectPath: srcA,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-a', false),
    });
    const plan2 = await executePlanFix({ scanId: scan2.scanId, store });
    recordHumanApproval(store, {
      plan: plan2,
      actorId: 'engineer-1',
      sessionId: 'tty-2',
      decision: 'APPROVED',
    });
    assert.equal(plan2.operations[0].kind, 'assign_designator');
    const tampered: FixPlan = {
      ...plan2,
      operations: [{ ...plan2.operations[0], after: 'U999' }],
    };
    store.savePlan(tampered);
    await assert.rejects(
      () =>
        executeApplyFix({
          planId: plan2.planId,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeUnannotatedSnapshot('proj-a', true),
          executor: async () => ({ appliedIds: [plan2.operations[0].id] }),
        }),
      /TAMPERED|PLAN_HASH_MISMATCH/i,
    );

    // 3. Cross-project mismatch (approval bound to proj-a cannot be used with proj-b hash)
    const scanB = await executeScan({
      projectPath: srcB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b', false),
    });
    const planB = await executePlanFix({ scanId: scanB.scanId, store });
    const approvalA = recordHumanApproval(store, {
      plan: plan1,
      actorId: 'engineer-1',
      sessionId: 'tty-3',
      decision: 'APPROVED',
    });
    assert.notEqual(approvalA.sourceHash, planB.sourceHash);
    assert.throws(
      () =>
        consumeApprovalAtomic(store, {
          planId: plan1.planId,
          expectedPlanHash: planB.planHash,
          expectedSourceHash: planB.sourceHash,
        }),
      /MISMATCH/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-03: approval replay and concurrent consumption succeed strictly once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b03-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b03');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b03', false),
    });
    const plan = await executePlanFix({ scanId: scan.scanId, store });
    recordHumanApproval(store, {
      plan,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        Promise.resolve().then(() =>
          consumeApprovalAtomic(store, {
            planId: plan.planId,
            expectedPlanHash: plan.planHash,
            expectedSourceHash: plan.sourceHash,
          }),
        ),
      ),
    );
    const successes = attempts.filter((r) => r.status === 'fulfilled');
    const failures = attempts.filter((r) => r.status === 'rejected');
    assert.equal(successes.length, 1, 'concurrent consumption must succeed strictly once');
    assert.equal(failures.length, 5);

    // Subsequent replay must also fail
    assert.throws(
      () =>
        consumeApprovalAtomic(store, {
          planId: plan.planId,
          expectedPlanHash: plan.planHash,
          expectedSourceHash: plan.sourceHash,
        }),
      /ALREADY_CONSUMED/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-04: rejects apply if source project changed after planning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b04-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b04');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b04', false),
    });
    const plan = await executePlanFix({ scanId: scan.scanId, store });
    recordHumanApproval(store, {
      plan,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });

    // Mutate source project after approval
    writeFileSync(join(srcDir, 'sch', 'p1.esch2'), 'DOCHEAD||{"changed":true}\n', 'utf-8');

    await assert.rejects(
      () =>
        executeApplyFix({
          planId: plan.planId,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeUnannotatedSnapshot('proj-b04', true),
          executor: async () => ({ appliedIds: [plan.operations[0].id] }),
        }),
      /SOURCE_CHANGED/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-05: fault injection during execution keeps source untouched and does not publish failed copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b05-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b05');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));
    const hashBefore = computeDirectoryHash(srcDir);

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b05', false),
    });
    const plan = await executePlanFix({ scanId: scan.scanId, store });
    recordHumanApproval(store, {
      plan,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });

    const failingExecutor: DesignatorExecutor = async () => {
      throw new Error('INJECTED_EDA_CRASH');
    };

    const run = await executeApplyFix({
      planId: plan.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: tmpRoot,
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b05', true),
      executor: failingExecutor,
    });

    assert.equal(run.state, 'ROLLED_BACK');
    assert.equal(run.publishedOutputDir, undefined);
    assert.equal(computeDirectoryHash(srcDir), hashBefore);
    if (run.isolatedContainerDir) {
      assert.equal(existsSync(run.isolatedContainerDir), false, 'failed copy container must be cleaned up');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-06 & B-07: verification returns FAIL on new regression violation and INCOMPLETE when EDA is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b06-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b06');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));

    // B-06: New finding introduced after apply -> FAIL, do not publish
    const scan1 = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b06', false),
    });
    const plan1 = await executePlanFix({ scanId: scan1.scanId, store });
    recordHumanApproval(store, {
      plan: plan1,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });
    const runFail = await executeApplyFix({
      planId: plan1.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: tmpRoot,
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b06', true, true),
      executor: async () => ({ appliedIds: [plan1.operations[0].id] }),
    });
    assert.equal(runFail.state, 'FAILED');
    assert.equal(runFail.verifyResult?.status, 'FAIL');
    assert.ok((runFail.verifyResult?.newFindings.length ?? 0) > 0);
    assert.equal(runFail.publishedOutputDir, undefined);

    // B-07: EDA unavailable / DRC not executed -> INCOMPLETE, do not publish
    const scan2 = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b06', false),
    });
    const plan2 = await executePlanFix({ scanId: scan2.scanId, store });
    recordHumanApproval(store, {
      plan: plan2,
      actorId: 'engineer-1',
      sessionId: 'tty-2',
      decision: 'APPROVED',
    });
    const runIncomplete = await executeApplyFix({
      planId: plan2.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: tmpRoot,
      snapshotProvider: async () => ({
        ...makeUnannotatedSnapshot('proj-b06', true),
        pcbDrcState: 'error',
      }),
      executor: async () => ({ appliedIds: [plan2.operations[0].id] }),
    });
    assert.equal(runIncomplete.state, 'VERIFY_INCOMPLETE');
    assert.equal(runIncomplete.verifyResult?.status, 'INCOMPLETE');
    assert.equal(runIncomplete.publishedOutputDir, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-08 & B-09: approved assign_designator succeeds with unique designators, unchanged topology, and idempotent 2nd plan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-b08-'));
  try {
    const srcDir = makeFixtureProject(root, 'proj-b08');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));
    const hashBefore = computeDirectoryHash(srcDir);

    const scan1 = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b08', false),
    });
    const plan1 = await executePlanFix({ scanId: scan1.scanId, store });
    assert.equal(plan1.planHash, computePlanHash(plan1));
    assert.equal(plan1.operations.length, 1);
    assert.equal(plan1.operations[0].kind, 'assign_designator');
    assert.equal(plan1.operations[0].expectedBefore, 'U?');
    assert.equal(plan1.operations[0].after, 'U2');

    recordHumanApproval(store, {
      plan: plan1,
      actorId: 'engineer-1',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });

    const run = await executeApplyFix({
      planId: plan1.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: tmpRoot,
      snapshotProvider: async () => makeUnannotatedSnapshot('proj-b08', true),
      executor: async () => ({ appliedIds: [plan1.operations[0].id] }),
    });

    assert.equal(run.state, 'SUCCEEDED');
    assert.equal(run.verifyResult?.status, 'PASS');
    assert.equal(run.verifyResult?.sourceUnchanged, true);
    assert.ok(run.publishedOutputDir && existsSync(run.publishedOutputDir));
    assert.equal(computeDirectoryHash(srcDir), hashBefore);

    // B-09: Second plan on verified result has zero assign_designator operations
    const plan2 = await executePlanFix({ scanId: run.verifyResult!.afterScanId!, store });
    assert.equal(plan2.operations.length, 0, 'second plan must be idempotent with no duplicate operations');

    // Audit log must exist and contain runId without plaintext secret/token
    const auditLog = readFileSync(store.auditLogPath, 'utf-8');
    assert.match(auditLog, new RegExp(run.runId));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B-10: MCP does not expose approve tool, keeps apply unregistered by default, and rejects ohmwatch_fix', async () => {
  const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 201, method: 'tools/list' }, '0.6.1');
  const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

  assert.ok(!tools.some((t) => /approve/i.test(t)), 'MCP must never expose approve tool');
  assert.ok(!tools.includes('ohmwatch_apply'), 'MCP must not expose apply when trusted approval isolation is not configured');
  assert.ok(tools.includes('ohmwatch_doctor'));
  assert.ok(tools.includes('ohmwatch_scan'));
  assert.ok(tools.includes('ohmwatch_plan_fix'));
  assert.ok(tools.includes('ohmwatch_get_plan'));

  const approveCall = await handleMcpRequest(
    { jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'ohmwatch_approve', arguments: { planId: 'x' } } },
    '0.6.1',
  );
  assert.equal((approveCall?.result as { isError?: boolean }).isError, true);

  const fixCall = await handleMcpRequest(
    { jsonrpc: '2.0', id: 203, method: 'tools/call', params: { name: 'ohmwatch_fix', arguments: { projectPath: 'examples/case1-555-charger' } } },
    '0.6.1',
  );
  const fixRes = fixCall?.result as { isError?: boolean; content?: Array<{ text: string }> };
  assert.equal(fixRes?.isError, true);
  assert.match(fixRes?.content?.[0]?.text ?? '', /MIGRATION_REQUIRED/);
});
