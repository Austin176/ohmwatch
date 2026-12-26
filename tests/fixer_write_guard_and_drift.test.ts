// SPDX-License-Identifier: AGPL-3.0-only
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { executeApplyFix } from '../src/application/applyFix.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { poseDriftRegressions } from '../src/fixer/poseDriftGate.ts';
import { prepareGuardedWrite } from '../src/fixer/writeGuard.ts';
import { recordHumanApproval, WorkflowStore } from '../src/security/approval.ts';
import { computeDirectoryHash, createIsolatedProjectCopy } from '../src/security/workspace.ts';

function snapshot(designator = 'U?'): ProjectSnapshot {
  return {
    projectName: 'board', capturedAt: new Date().toISOString(), netlistSource: 'jlceda_netlist_v2',
    components: [{ uniqueId: 'u', designator, partNumber: 'AT24C256', displayName: 'EEPROM', pins: [] }],
    nets: [], schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [], pcbDrcState: 'clean', pcbDrcItems: [],
    pcbComponents: [{ designator: 'R1', layer: 1, xMil: 100, yMil: 200, rotationDeg: 90 }],
    pcbPads: [{ designator: 'R1', layer: 1, pinNumber: '1', net: 'GND', xMil: 100, yMil: 200, padWidthMil: 20 }],
    pcbBoardOutlineMil: { minX: 0, minY: 0, maxX: 500, maxY: 400 },
    pcbOutlinePaths: [{ kind: 'circle', cxMil: 20, cyMil: 30, radiusMil: 10 }],
  };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'board');
  mkdirSync(source);
  writeFileSync(join(source, 'board.eprj3'), '{"name":"board"}');
  writeFileSync(join(source, 'reference.bin'), Buffer.from([0, 255, 88, 10]));
  return { root, source, allowedRoots: [root], workspaceRootDir: join(root, 'ws') };
}

async function approved(t: TestContext) {
  const f = fixture(t);
  const store = new WorkflowStore(join(f.root, 'state'));
  const scan = await executeScan({ projectPath: f.source, store, allowedRoots: f.allowedRoots, snapshotProvider: async () => snapshot() });
  const plan = await executePlanFix({ store, scanId: scan.scanId });
  assert.equal(plan.operations[0]?.kind, 'assign_designator');
  recordHumanApproval(store, { plan, actorId: 'reviewer', sessionId: 'terminal', decision: 'APPROVED' });
  return { ...f, store, planId: plan.planId, listSessionsFn: async () => [], hash: computeDirectoryHash(f.source) };
}

test('active unsaved session and unknown session state refuse before approval consumption', async t => {
  const opts = await approved(t);
  let calls = 0;
  const executor = async () => { calls++; return { appliedIds: [] }; };
  await assert.rejects(executeApplyFix({ ...opts, executor, listSessionsFn: async () => [{
    sessionId: 'live', renderId: 1, status: 'alive', headless: false, origin: '', path: null, title: 'untitled',
  }] }), /EDITOR_ACTIVE.*保存/);
  await assert.rejects(executeApplyFix({ ...opts, executor, listSessionsFn: async () => { throw Error(); } }), /SESSION_UNKNOWN/);
  assert.equal(calls, 0);
  assert.equal(computeDirectoryHash(opts.source), opts.hash);
  assert.equal(opts.store.listRuns().length, 0);
});

test('last session probe races with a same-length external edit, preserving the external bytes', async t => {
  const opts = await approved(t);
  let probes = 0, calls = 0;
  const file = join(opts.source, 'reference.bin');
  const run = await executeApplyFix({ ...opts, listSessionsFn: async () => {
    if (++probes === 2) writeFileSync(file, 'abcd');
    return [];
  }, executor: async () => { calls++; return { appliedIds: [] }; } });
  assert.equal(calls, 0);
  assert.match(run.errorMessage!, /SOURCE_CHANGED/);
  assert.equal(readFileSync(file, 'utf8'), 'abcd');
});

test('same-byte external rewrite is caught by the timestamp lock', t => {
  const f = fixture(t);
  const copy = createIsolatedProjectCopy(f.source, { baseTmpDir: f.workspaceRootDir, allowedRoots: f.allowedRoots });
  const guard = prepareGuardedWrite(copy, f.source);
  utimesSync(join(f.source, 'reference.bin'), 1, 1);
  assert.equal(computeDirectoryHash(f.source), copy.sourceHash);
  assert.throws(() => guard.assertReady(), /SOURCE_CHANGED/);
});

test('invalid schematic format detaches the entire transaction and restores every byte', async t => {
  const f = fixture(t);
  const path = join(f.source, 'page.esch2');
  writeFileSync(path, Buffer.from([1, 2, 3]));
  const copy = createIsolatedProjectCopy(f.source, { baseTmpDir: f.workspaceRootDir, allowedRoots: f.allowedRoots });
  const guard = prepareGuardedWrite(copy, f.source);
  guard.assertReady();
  writeFileSync(join(guard.rootDir, 'page.esch2'), Buffer.alloc(0));
  await assert.rejects(guard.reconcile(async file => ({ file, ok: false, problemCount: 1, problems: [] })), /FORMAT_INVALID/);
  assert.equal(guard.rollback(), guard.backupHash);
  assert.equal(existsSync(guard.rootDir), false);
  assert.equal(computeDirectoryHash(copy.rootDir), guard.backupHash);
  assert.deepEqual(readFileSync(join(copy.rootDir, 'page.esch2')), readFileSync(path));
});

for (const mode of ['crash', 'scope', 'pose', 'late'] as const) {
  test(`apply rollback reconciles SHA-256 and withholds output on ${mode}`, async t => {
    const opts = await approved(t);
    const run = await executeApplyFix({ ...opts, executor: async ({ eprj3File, operations }) => {
      if (mode === 'crash' || mode === 'scope') writeFileSync(join(dirname(eprj3File), 'reference.bin'), 'corrupt');
      if (mode === 'crash') throw Error('crash');
      return { appliedIds: operations.map(op => op.id) };
    }, snapshotProvider: async root => {
      if (mode === 'late') writeFileSync(join(root, 'late.bin'), 'late edit');
      const s = snapshot('U1');
      if (mode === 'pose') s.pcbComponents![0].xMil += 0.002;
      return s;
    } });
    if (mode === 'pose') assert.match(run.verifyResult!.regressions.join(), /PCB_COMPONENT_DRIFT/);
    else assert.match(run.errorMessage!, mode === 'scope' ? /WRITE_SCOPE/ : mode === 'late' ? /SOURCE_CHANGED/ : /crash/);
    assert.equal(run.publishedOutputDir, undefined);
    assert.equal(computeDirectoryHash(opts.source), opts.hash);
    const event = JSON.parse(readFileSync(opts.store.auditLogPath, 'utf8').trim().split('\n').at(-1)!);
    assert.match(event.backupHash, /^[a-f0-9]{64}$/);
    assert.equal(event.rollbackHash, event.backupHash);
  });
}

const changes: Record<string, (s: ProjectSnapshot, d: number) => void> = {
  component: (s, d) => { s.pcbComponents![0].xMil += d; },
  rotation: (s, d) => { s.pcbComponents![0].rotationDeg! += d; },
  pad: (s, d) => { s.pcbPads![0].padWidthMil! += d; },
  outline: (s, d) => { s.pcbBoardOutlineMil!.maxX += d; },
  cutout: (s, d) => { const p = s.pcbOutlinePaths![0]; if (p.kind === 'circle') p.radiusMil += d; },
};
for (const [field, change] of Object.entries(changes)) {
  test(`${field} drift accepts 0.001 inclusive and rejects larger or non-finite values`, () => {
    for (const d of [0, 0.0009, 0.001, 0.001001, -0.00101, NaN]) {
      const after = snapshot();
      change(after, d);
      assert.equal(poseDriftRegressions(snapshot(), after).length, Math.abs(d) <= 0.001 ? 0 : 1);
    }
  });
}
