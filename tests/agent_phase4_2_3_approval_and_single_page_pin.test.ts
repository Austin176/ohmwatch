// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  assertStateDirIsolatedFromProject,
  computeDatasheetProfileHash,
  executeInteractiveDatasheetApproval,
  recordDatasheetProfileApproval,
  resolveDefaultUserStateDir,
  resolveTrustedLocalOperator,
  verifyDatasheetProfileApproval,
  WorkflowStore,
  type DatasheetHumanConfirmationToken,
} from '../src/security/approval.ts';
import { isSameOrInside } from '../src/security/pathGuard.ts';
import { runPlannedAgent } from '../src/agent/executor.ts';
import { DEFAULT_TOOL_REGISTRY, UnifiedToolRegistry } from '../src/agent/toolRegistry.ts';
import { REPO_ROOT, runProductionApprovalInRealPty } from './support/approval-test-harness.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeBaseSnapshot(name: string, components: ProjectComponent[], nets: ProjectSnapshot['nets'] = []): ProjectSnapshot {
  return {
    projectName: name,
    capturedAt: '2026-12-07T10:30:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets,
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };
}

function makeAt24Component(): ProjectComponent {
  return {
    uniqueId: 'u_at24',
    designator: 'U3',
    partNumber: 'AT24C256C-SSHL-T',
    displayName: 'AT24C256C-SSHL-T (I2C EEPROM)',
    footprint: 'SOIC-8',
    supplyVoltage: '1.7V~5.5V',
    pins: [
      { number: '1', name: 'A0', net: 'GND' },
      { number: '2', name: 'A1', net: 'GND' },
      { number: '3', name: 'A2', net: 'GND' },
      { number: '4', name: 'GND', net: 'GND' },
      { number: '5', name: 'SDA', net: 'I2C_SDA' },
      { number: '6', name: 'SCL', net: 'I2C_SCL' },
      { number: '7', name: 'WP', net: 'GND' },
      { number: '8', name: 'VCC', net: '3V3' },
    ],
  };
}

function makeValidAt24Profile(docSha256?: string): Record<string, unknown> {
  return {
    profileId: 'AT24C256C-VERIFIED',
    partNumberRegex: '^AT24C256C-SSHL-T$',
    summary: 'AT24C256C 256-Kbit I2C EEPROM',
    documentSource: 'Microchip AT24C256C Datasheet',
    documentRevision: 'DS20006270A',
    ...(docSha256 ? { documentSha256: docSha256 } : {}),
    voltageConstraints: {
      operatingRange: { min: 1.7, max: 5.5, source: 'AT24C256C §6.1 DC Characteristics' },
      absoluteMaximum: { min: -0.3, max: 6.25, source: 'AT24C256C §6.2 Absolute Maximum Ratings' },
    },
    pinRules: [
      {
        pinNameRegex: '^WP$',
        mustNotFloat: true,
        severity: 'medium',
        ruleCode: 'DS-AT24-WP-FLOAT',
        sectionRef: 'AT24C256C §3.1 Pin Descriptions',
        title: 'AT24C256C WP pin floating',
        requirement: 'WP must be tied to GND or VCC.',
        suggestion: 'Tie WP to GND.',
      },
    ],
  };
}

function make16PinCh340(opts?: { v3FloatingOn5V?: boolean }): ProjectComponent {
  return {
    uniqueId: 'u_ch340',
    designator: 'U2',
    partNumber: 'CH340C',
    displayName: 'CH340C',
    lcscId: 'C84681',
    footprint: 'SOP-16',
    pins: Array.from({ length: 16 }, (_, idx) => {
      const num = idx + 1;
      if (num === 1) return { number: '1', name: 'GND', net: 'GND' };
      if (num === 4) return { number: '4', name: 'V3', net: opts?.v3FloatingOn5V ? '' : '3V3' };
      if (num === 16) return { number: '16', name: 'VCC', net: opts?.v3FloatingOn5V ? '5V' : '3V3' };
      return { number: String(num), name: `P${num}`, net: '' };
    }),
  };
}

function make48PinStm32(): ProjectComponent {
  const specialByNum: Record<number, { name: string; net: string }> = {
    1: { name: 'VBAT', net: '3V3' },
    7: { name: 'NRST', net: 'NRST_NET' },
    8: { name: 'VSSA', net: 'GND' },
    9: { name: 'VDDA', net: '3V3' },
    23: { name: 'VSS_1', net: 'GND' },
    24: { name: 'VDD_1', net: '3V3' },
    35: { name: 'VSS_2', net: 'GND' },
    36: { name: 'VDD_2', net: '3V3' },
    44: { name: 'BOOT0', net: 'GND' },
    47: { name: 'VSS_3', net: 'GND' },
    48: { name: 'VDD_3', net: '3V3' },
  };
  return {
    uniqueId: 'u_stm32',
    designator: 'U1',
    partNumber: 'STM32F103C8T6',
    displayName: 'STM32F103C8T6',
    lcscId: 'C8734',
    footprint: 'LQFP-48(7x7)',
    supplyVoltage: '2V~3.6V',
    pins: Array.from({ length: 48 }, (_, idx) => {
      const num = idx + 1;
      const sp = specialByNum[num];
      return { number: String(num), name: sp ? sp.name : `IO_${num}`, net: sp ? sp.net : '' };
    }),
  };
}

function makeInterceptedInspectRegistry(
  modifier: (args: Record<string, unknown>, out: Record<string, unknown>) => Record<string, unknown>,
): UnifiedToolRegistry {
  const reg = Object.create(DEFAULT_TOOL_REGISTRY) as UnifiedToolRegistry;
  reg.dispatch = async (channel, toolName, rawArgs, ctx) => {
    const base = await DEFAULT_TOOL_REGISTRY.dispatch(channel, toolName, rawArgs, ctx);
    if (toolName === 'inspect_project' && base.ok && base.output && typeof base.output === 'object') {
      const argsObj = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
      return { ...base, output: modifier(argsObj, structuredClone(base.output) as Record<string, unknown>) };
    }
    return base;
  };
  return reg;
}

function readAuditEvents(store: WorkflowStore): Array<Record<string, unknown>> {
  if (!existsSync(store.auditLogPath)) return [];
  const raw = readFileSync(store.auditLogPath, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function writeRealDoc(dir: string, content = '%PDF-1.4\nMicrochip AT24C256C Official Datasheet Content\n'): { path: string; sha256: string } {
  const p = join(dir, 'AT24C256C.pdf');
  writeFileSync(p, content, 'utf-8');
  return { path: p, sha256: createHash('sha256').update(content, 'utf-8').digest('hex') };
}

// ============================================================================
// PART 1: Approval Storage Isolation (Tests 1 ~ 7)
// ============================================================================

test('P4.2.3-ISO-01 & 02: launching WorkflowStore from inside a project root still resolves default stateDir to user-level app data (never cwd)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso01-'));
  const origCwd = process.cwd();
  const origStateEnv = process.env.OHMWATCH_STATE_DIR;
  const origTmpEnv = process.env.OHMWATCH_TMP_DIR;
  try {
    const proj = makeTempProject(root, 'target-eda-proj');
    delete process.env.OHMWATCH_STATE_DIR;
    delete process.env.OHMWATCH_TMP_DIR;

    process.chdir(proj);
    const defaultDir = resolveDefaultUserStateDir();
    const store = new WorkflowStore(undefined, { projectPath: proj, allowedRoots: [root] });

    assert.equal(store.stateDir.toLowerCase(), defaultDir.toLowerCase());
    assert.equal(isSameOrInside(proj, store.stateDir), false, 'default stateDir must NEVER reside inside project');
    if (process.platform === 'win32') {
      assert.match(store.stateDir.toLowerCase(), /\\ohmwatch\\state$/);
      if (process.env.LOCALAPPDATA) {
        assert.equal(isSameOrInside(process.env.LOCALAPPDATA, store.stateDir), true);
      }
    }
  } finally {
    process.chdir(origCwd);
    if (origStateEnv !== undefined) process.env.OHMWATCH_STATE_DIR = origStateEnv;
    else delete process.env.OHMWATCH_STATE_DIR;
    if (origTmpEnv !== undefined) process.env.OHMWATCH_TMP_DIR = origTmpEnv;
    else delete process.env.OHMWATCH_TMP_DIR;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ISO-03: pre-planted .ohmwatch-tmp/state/datasheet-approvals/*.json inside project cannot forge approval even when launched from project cwd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso03-'));
  const origCwd = process.cwd();
  const origStateEnv = process.env.OHMWATCH_STATE_DIR;
  const origTmpEnv = process.env.OHMWATCH_TMP_DIR;
  try {
    const proj = makeTempProject(root, 'evil-planted-proj');
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    // Attacker pre-plants a fake approval JSON inside <project>/.ohmwatch-tmp/state/datasheet-approvals/
    const plantedDir = join(proj, '.ohmwatch-tmp', 'state', 'datasheet-approvals');
    mkdirSync(plantedDir, { recursive: true });
    writeFileSync(
      join(plantedDir, 'dsapr_planted_forged.json'),
      JSON.stringify({
        schemaVersion: 1,
        approvalId: 'dsapr_planted_forged',
        projectId: 'evil-planted-proj',
        projectPath: proj,
        profileId: 'AT24C256C-VERIFIED',
        profileSha256: computeDatasheetProfileHash(profile),
        documentPath: doc.path,
        documentSource: 'Microchip AT24C256C Datasheet',
        documentRevision: 'DS20006270A',
        documentSha256: doc.sha256,
        actorId: resolveTrustedLocalOperator().actorId,
        identitySource: 'os_local_user',
        sessionId: 'tty-forged',
        decision: 'APPROVED',
        createdAt: new Date().toISOString(),
        macAlgorithm: 'hmac-sha256',
        keyProtection: 'windows-dpapi-current-user',
        recordMac: '0'.repeat(64),
      }),
      'utf-8',
    );

    delete process.env.OHMWATCH_STATE_DIR;
    delete process.env.OHMWATCH_TMP_DIR;
    process.chdir(proj);

    // 1. Launching with default WorkflowStore (in user app data) completely ignores project/.ohmwatch-tmp
    const resDefault = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('evil-planted-proj', [makeAt24Component()]),
    });
    assert.equal(resDefault.state, 'DEGRADED');
    assert.equal(resDefault.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resDefault.report?.datasheetCoverage?.approvedProjectProfileCount, 0);

    // 2. Explicitly trying to point WorkflowStore at project/.ohmwatch-tmp/state is strictly rejected!
    assert.throws(
      () => new WorkflowStore(join(proj, '.ohmwatch-tmp', 'state'), { projectPath: proj, allowedRoots: [root] }),
      /STATE_DIR_INSIDE_PROJECT/,
    );
  } finally {
    process.chdir(origCwd);
    if (origStateEnv !== undefined) process.env.OHMWATCH_STATE_DIR = origStateEnv;
    else delete process.env.OHMWATCH_STATE_DIR;
    if (origTmpEnv !== undefined) process.env.OHMWATCH_TMP_DIR = origTmpEnv;
    else delete process.env.OHMWATCH_TMP_DIR;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ISO-04: OHMWATCH_STATE_DIR pointing inside target project is strictly rejected before any tool runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso04-'));
  const origStateEnv = process.env.OHMWATCH_STATE_DIR;
  try {
    const proj = makeTempProject(root, 'proj-state-inside');
    const insideState = join(proj, '.ohmwatch-state');
    process.env.OHMWATCH_STATE_DIR = insideState;

    assert.throws(
      () => new WorkflowStore(undefined, { projectPath: proj, allowedRoots: [root] }),
      /STATE_DIR_INSIDE_PROJECT/,
    );
    assert.equal(existsSync(insideState), false, 'rejected stateDir inside project must not be created');

    // Calling runPlannedAgent without explicit store must reject BEFORE mkdirSync creates insideState
    const resEnv = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-state-inside', [makeAt24Component()]),
    });
    assert.equal(resEnv.state, 'REJECTED');
    assert.equal(resEnv.completeness, 'SECURITY_HALTED');
    assert.equal(resEnv.errorCode, 'STATE_DIR_ISOLATION_VIOLATION');
    assert.equal(existsSync(insideState), false, 'runPlannedAgent must not create stateDir inside project');

    // Even if a store was constructed beforehand without projectPath, runPlannedAgent rejects fail-closed in preflight!
    const prebuiltStore = new WorkflowStore(insideState);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: prebuiltStore,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-state-inside', [makeAt24Component()]),
    });
    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.equal(res.errorCode, 'STATE_DIR_ISOLATION_VIOLATION');
  } finally {
    if (origStateEnv !== undefined) process.env.OHMWATCH_STATE_DIR = origStateEnv;
    else delete process.env.OHMWATCH_STATE_DIR;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ISO-05: OHMWATCH_TMP_DIR pointing inside target project is strictly rejected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso05-'));
  const origTmpEnv = process.env.OHMWATCH_TMP_DIR;
  try {
    const proj = makeTempProject(root, 'proj-tmp-inside');
    const externalState = join(root, 'external-state');
    process.env.OHMWATCH_TMP_DIR = join(proj, 'nested-tmp');

    assert.throws(
      () => assertStateDirIsolatedFromProject(externalState, proj, { allowedRoots: [root] }),
      /TMP_DIR_OVERLAPS_PROJECT/,
    );

    const store = new WorkflowStore(externalState);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-tmp-inside', [makeAt24Component()]),
    });
    assert.equal(res.state, 'REJECTED');
    assert.equal(res.completeness, 'SECURITY_HALTED');
    assert.equal(res.errorCode, 'STATE_DIR_ISOLATION_VIOLATION');
  } finally {
    if (origTmpEnv !== undefined) process.env.OHMWATCH_TMP_DIR = origTmpEnv;
    else delete process.env.OHMWATCH_TMP_DIR;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ISO-06: symlink / NTFS junction attempting to redirect stateDir into project (or inside stateDir) is rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso06-'));
  try {
    const proj = makeTempProject(root, 'proj-symlink');
    const insideTarget = join(proj, 'hidden-state');
    mkdirSync(insideTarget, { recursive: true });
    const symlinkState = join(root, 'state-junction');
    symlinkSync(insideTarget, symlinkState, process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(
      () => new WorkflowStore(symlinkState, { projectPath: proj, allowedRoots: [root] }),
      /SYMLINK_REJECTED|STATE_DIR_INSIDE_PROJECT/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ISO-07: shared user state store isolates approvals between two distinct projects without interfering with normal reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-iso07-'));
  try {
    const projA = makeTempProject(root, 'proj-alpha');
    const projB = makeTempProject(root, 'proj-beta');
    const sharedStore = new WorkflowStore(join(root, 'user-state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    for (const p of [projA, projB]) {
      mkdirSync(join(p, 'datasheets'), { recursive: true });
      writeFileSync(join(p, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');
    }

    // Approve ONLY for projA via real production approval inside OS pseudo-terminal
    const aprAOutcome = runProductionApprovalInRealPty({
      stateDir: sharedStore.stateDir,
      projectPath: projA,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      answerMode: 'confirm',
    });
    assert.equal(aprAOutcome.ok, true, aprAOutcome.errorMessage);
    assert.equal(aprAOutcome.result?.approved, true);

    const resA = await runPlannedAgent({
      projectPath: projA,
      task: '执行完整的只读电路安全审查',
      store: sharedStore,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-alpha', [makeAt24Component()]),
    });
    assert.equal(resA.state, 'SUCCEEDED');
    assert.equal(resA.completeness, 'COMPLETE');

    const resB = await runPlannedAgent({
      projectPath: projB,
      task: '执行完整的只读电路安全审查',
      store: sharedStore,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-beta', [makeAt24Component()]),
    });
    assert.equal(resB.state, 'DEGRADED');
    assert.equal(resB.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resB.report?.datasheetCoverage?.approvedProjectProfileCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART 2: Approval Identity & Real Document Verification (Tests 8 ~ 16)
// ============================================================================

test('P4.2.3-ID-08 & 09: forged actorId and forged sessionId are strictly rejected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-id08-'));
  try {
    const proj = makeTempProject(root, 'proj-id08');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    const forgedActorRes = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      actorId: 'forged-admin-user-xyz',
      answerMode: 'confirm',
    });
    assert.equal(forgedActorRes.ok, false);
    assert.match(forgedActorRes.errorMessage ?? '', /FORGED_ACTOR_IDENTITY/);

    const forgedSessionRes = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      sessionId: 'tty-forged-session',
      answerMode: 'confirm',
    });
    assert.equal(forgedSessionRes.ok, false);
    assert.match(forgedSessionRes.errorMessage ?? '', /FORGED_SESSION_IDENTITY/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ID-10 & 11: non-TTY approval and --yes bypass are strictly rejected (programmatic AND CLI)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-id10-'));
  try {
    const proj = makeTempProject(root, 'proj-id10');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    // Production API rejects non-TTY directly (and rejects --yes bypass)
    await assert.rejects(
      () =>
        executeInteractiveDatasheetApproval({
          store,
          projectPath: proj,
          allowedRoots: [root],
          profile,
          documentPath: doc.path,
        }),
      /TTY_REQUIRED/,
    );

    // Programmatic --yes rejected
    await assert.rejects(
      () =>
        executeInteractiveDatasheetApproval({
          store,
          projectPath: proj,
          allowedRoots: [root],
          profile,
          documentPath: doc.path,
          nonInteractiveYes: true,
        }),
      /NON_INTERACTIVE_APPROVAL_FORBIDDEN/,
    );

    // CLI non-TTY rejected (cross-platform dynamic repository root)
    const cliNonTty = spawnSync(
      process.execPath,
      ['src/index.ts', 'datasheet', 'approve', '--project', proj, '--profile', 'AT24C256C-VERIFIED', '--document', doc.path],
      {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
        env: { ...process.env, OHMWATCH_ALLOWED_ROOTS: root, OHMWATCH_STATE_DIR: join(root, 'cli-state') },
      },
    );
    assert.notEqual(cliNonTty.status, 0);
    assert.match(cliNonTty.stderr, /TTY_REQUIRED/);

    // CLI --yes rejected (cross-platform dynamic repository root)
    const cliYes = spawnSync(
      process.execPath,
      ['src/index.ts', 'datasheet', 'approve', '--project', proj, '--profile', 'AT24C256C-VERIFIED', '--document', doc.path, '--yes'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
        env: { ...process.env, OHMWATCH_ALLOWED_ROOTS: root, OHMWATCH_STATE_DIR: join(root, 'cli-state') },
      },
    );
    assert.notEqual(cliYes.status, 0);
    assert.match(cliYes.stderr, /NON_INTERACTIVE_APPROVAL_FORBIDDEN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ID-12: operator cancellation / REJECT never creates an APPROVED record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-id12-'));
  try {
    const proj = makeTempProject(root, 'proj-id12');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    const cancelOutcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      answerMode: 'reject',
    });
    assert.equal(cancelOutcome.ok, true, cancelOutcome.errorMessage);
    assert.equal(cancelOutcome.result?.approved, false);
    assert.equal(cancelOutcome.result?.decision, 'REJECTED');
    assert.equal(cancelOutcome.result?.record, undefined);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);

    const verify = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: 'AT24C256C-VERIFIED',
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(verify.approved, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ID-13, 14 & 15: forged documentSource, forged documentSha256, and profile/file hash mismatch are strictly rejected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-id13-'));
  try {
    const proj = makeTempProject(root, 'proj-id13');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const fakeHash = 'a'.repeat(64);

    // 13. Placeholder/forged documentSource rejected
    const r13 = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeValidAt24Profile(doc.sha256),
      documentPath: doc.path,
      documentSource: 'fake',
      answerMode: 'confirm',
    });
    assert.equal(r13.ok, false);
    assert.match(r13.errorMessage ?? '', /INVALID_DOCUMENT_SOURCE/);

    // 14. Forged expectedDocumentSha256 != actual file hash rejected
    const r14 = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeValidAt24Profile(),
      documentPath: doc.path,
      expectedDocumentSha256: fakeHash,
      answerMode: 'confirm',
    });
    assert.equal(r14.ok, false);
    assert.match(r14.errorMessage ?? '', /DOCUMENT_HASH_MISMATCH/);

    // 15. Profile declares documentSha256 that does not match actual PDF bytes -> rejected
    const r15 = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeValidAt24Profile(fakeHash),
      documentPath: doc.path,
      answerMode: 'confirm',
    });
    assert.equal(r15.ok, false);
    assert.match(r15.errorMessage ?? '', /DOCUMENT_HASH_MISMATCH/);

    // Missing document file -> rejected
    const rMissing = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeValidAt24Profile(),
      documentPath: join(root, 'nonexistent-datasheet.pdf'),
      answerMode: 'confirm',
    });
    assert.equal(rMissing.ok, false);
    assert.match(rMissing.errorMessage ?? '', /DOCUMENT_NOT_FOUND/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-ID-16: direct call to recordDatasheetProfileApproval without interactive human confirmation token is rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-id16-'));
  try {
    const proj = makeTempProject(root, 'proj-id16');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    const forgedToken = { __brand: 'DatasheetHumanConfirmationToken', sessionId: 'tty-fake' } as DatasheetHumanConfirmationToken;
    assert.throws(
      () =>
        recordDatasheetProfileApproval(store, {
          projectPath: proj,
          allowedRoots: [root],
          profile,
          documentPath: doc.path,
          documentSource: 'Microchip AT24C256C Datasheet',
          documentRevision: 'DS20006270A',
          documentSha256: doc.sha256,
          decision: 'APPROVED',
          confirmationToken: forgedToken,
        }),
      /HUMAN_CONFIRMATION_REQUIRED/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART 3: Approval Record Tamper Protection (Tests 17 ~ 23)
// ============================================================================

test('P4.2.3-TAMPER-17: manually pre-planted approval JSON in stateDir is rejected fail-closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-t17-'));
  try {
    const proj = makeTempProject(root, 'proj-t17');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    // Manually drop a file in datasheet-approvals/ without HMAC key or signature
    writeFileSync(
      join(store.datasheetApprovalsDir, 'dsapr_manual_fake.json'),
      JSON.stringify({
        schemaVersion: 1,
        approvalId: 'dsapr_manual_fake',
        projectId: 'proj-t17',
        projectPath: proj,
        profileId: 'AT24C256C-VERIFIED',
        profileSha256: computeDatasheetProfileHash(profile),
        documentPath: doc.path,
        documentSource: 'Microchip AT24C256C',
        documentRevision: 'DS20006270A',
        documentSha256: doc.sha256,
        actorId: resolveTrustedLocalOperator().actorId,
        identitySource: 'os_local_user',
        sessionId: 'tty-manual',
        decision: 'APPROVED',
        createdAt: new Date().toISOString(),
        macAlgorithm: 'hmac-sha256',
        keyProtection: 'windows-dpapi-current-user',
        recordMac: 'f'.repeat(64),
      }),
      'utf-8',
    );

    const verify = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: 'AT24C256C-VERIFIED',
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(verify.approved, false);
    assert.match(verify.reason, /APPROVAL_KEY_MISSING|APPROVAL_MAC_INVALID/);
    assert.ok(readAuditEvents(store).some((e) => e.event === 'DATASHEET_APPROVAL_TAMPER_DETECTED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-TAMPER-18, 19, 20 & 22: tampering with approval content, actorId, decision, or HMAC fails closed immediately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-t18-'));
  try {
    const proj = makeTempProject(root, 'proj-t18');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    const outcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      answerMode: 'confirm',
    });
    assert.equal(outcome.ok, true, outcome.errorMessage);
    assert.equal(outcome.result?.approved, true);
    const origRecord = outcome.result!.record!;
    const recPath = join(store.datasheetApprovalsDir, `${origRecord.approvalId}.json`);
    const pHash = computeDatasheetProfileHash(profile);

    // Verify clean record passes
    assert.equal(
      verifyDatasheetProfileApproval(store, { projectPath: proj, allowedRoots: [root], profileId: origRecord.profileId, profileSha256: pHash }).approved,
      true,
    );

    // 18. Modify documentRevision content -> MAC fails
    writeFileSync(recPath, JSON.stringify({ ...origRecord, documentRevision: 'TAMPERED-REV' }, null, 2), 'utf-8');
    const v18 = verifyDatasheetProfileApproval(store, { projectPath: proj, allowedRoots: [root], profileId: origRecord.profileId, profileSha256: pHash });
    assert.equal(v18.approved, false);
    assert.equal(v18.reason, 'APPROVAL_MAC_INVALID');

    // 19. Modify actorId -> MAC fails
    writeFileSync(recPath, JSON.stringify({ ...origRecord, actorId: 'spoofed-actor' }, null, 2), 'utf-8');
    const v19 = verifyDatasheetProfileApproval(store, { projectPath: proj, allowedRoots: [root], profileId: origRecord.profileId, profileSha256: pHash });
    assert.equal(v19.approved, false);
    assert.equal(v19.reason, 'APPROVAL_MAC_INVALID');

    // 20. Modify decision (e.g., REVOKED -> APPROVED or vice versa) -> MAC fails
    writeFileSync(recPath, JSON.stringify({ ...origRecord, decision: 'REVOKED' }, null, 2), 'utf-8');
    const v20 = verifyDatasheetProfileApproval(store, { projectPath: proj, allowedRoots: [root], profileId: origRecord.profileId, profileSha256: pHash });
    assert.equal(v20.approved, false);
    assert.equal(v20.reason, 'APPROVAL_MAC_INVALID');

    // 22. Wrong HMAC -> MAC fails
    writeFileSync(recPath, JSON.stringify({ ...origRecord, recordMac: '0'.repeat(64) }, null, 2), 'utf-8');
    const v22 = verifyDatasheetProfileApproval(store, { projectPath: proj, allowedRoots: [root], profileId: origRecord.profileId, profileSha256: pHash });
    assert.equal(v22.approved, false);
    assert.equal(v22.reason, 'APPROVAL_MAC_INVALID');

    // Also verify audit log hash chain integrity
    assert.equal(store.verifyAuditLogIntegrity().ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-TAMPER-21: duplicate approvalId overwrite is forbidden and filename mismatch fails closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-t21-'));
  try {
    const proj = makeTempProject(root, 'proj-t21');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);

    const outcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      answerMode: 'confirm',
    });
    assert.equal(outcome.ok, true, outcome.errorMessage);
    const rec = outcome.result!.record!;

    // Attempting to save again with the same approvalId MUST throw APPROVAL_ID_COLLISION
    assert.throws(() => store.saveDatasheetApproval(rec), /APPROVAL_ID_COLLISION/);

    // Copy file under a different filename -> filename != approvalId MUST fail closed
    writeFileSync(join(store.datasheetApprovalsDir, 'dsapr_renamed_copy.json'), JSON.stringify(rec, null, 2), 'utf-8');
    const vMismatch = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: rec.profileId,
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(vMismatch.approved, false);
    assert.equal(vMismatch.reason, 'APPROVAL_FILENAME_MISMATCH');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-TAMPER-23: REVOKED decision immediately restores DEGRADED state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-t23-'));
  try {
    const proj = makeTempProject(root, 'proj-t23');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = writeRealDoc(root);
    const profile = makeValidAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    const aprOutcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      decision: 'APPROVED',
      answerMode: 'confirm',
    });
    assert.equal(aprOutcome.ok, true, aprOutcome.errorMessage);
    const resApproved = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-t23', [makeAt24Component()]),
    });
    assert.equal(resApproved.state, 'SUCCEEDED');

    const revOutcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      decision: 'REVOKED',
      answerMode: 'confirm',
    });
    assert.equal(revOutcome.ok, true, revOutcome.errorMessage);
    const resRevoked = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('proj-t23', [makeAt24Component()]),
    });
    assert.equal(resRevoked.state, 'DEGRADED');
    assert.equal(resRevoked.completeness, 'PARTIAL_DEGRADED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART 4: Single-Page Pin Integrity & Multi-Page Non-Regression (Tests 24 ~ 31)
// ============================================================================

test('P4.2.3-SPIN-24: clean 16-pin single-page component passes as SUCCEEDED/COMPLETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin24-'));
  try {
    const proj = makeTempProject(root, 'spin24-16p');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin24-16p', [make16PinCh340()]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.coverageGaps.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-25: 16-pin single page containing a duplicate pin number degrades with INSPECT_TRUNCATED and audit event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin25-'));
  try {
    const proj = makeTempProject(root, 'spin25-dup');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      const pins = [...(comp.pins as string[]), 'GND(#1)->GND']; // 17 raw rows with duplicate #1
      comp.pins = pins;
      comp.returnedPinCount = pins.length;
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin25-dup', [make16PinCh340({ v3FloatingOn5V: true })]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(res.report?.findings.some((f) => f.ruleId === 'DS-CH340-V3-DECOUPLE'), 'deterministic finding preserved');
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-26: 16 raw pin rows with duplicate #1 masking missing #16 (only 15 unique pin numbers) degrades fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin26-'));
  try {
    const proj = makeTempProject(root, 'spin26-mask');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      const pins = [...(comp.pins as string[])];
      pins[15] = 'GND(#1)->GND'; // replaces pin #16 with identical duplicate of pin #1 -> 16 raw rows, 15 unique!
      comp.pins = pins;
      comp.returnedPinCount = 16;
      comp.totalPinCount = 16;
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin26-mask', [make16PinCh340()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-27: single-page same pin number with DIFFERENT net degrades with INSPECT_PIN_CONFLICT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin27-'));
  try {
    const proj = makeTempProject(root, 'spin27-net');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      const pins = [...(comp.pins as string[])];
      pins[15] = 'GND(#1)->5V'; // same pin #1, conflicting net 5V vs GND
      comp.pins = pins;
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin27-net', [make16PinCh340({ v3FloatingOn5V: true })]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(res.report?.findings.some((f) => f.ruleId === 'DS-CH340-V3-DECOUPLE'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PIN_CONFLICT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-28: single-page same pin number with DIFFERENT name degrades with INSPECT_PIN_CONFLICT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin28-'));
  try {
    const proj = makeTempProject(root, 'spin28-name');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      const pins = [...(comp.pins as string[])];
      pins[15] = 'VSS_ALT(#1)->GND'; // same pin #1, conflicting name VSS_ALT vs GND
      comp.pins = pins;
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin28-name', [make16PinCh340()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PIN_CONFLICT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-29: single-page returnedPinCount mismatch vs pins.length degrades fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin29-'));
  try {
    const proj = makeTempProject(root, 'spin29-ret');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      comp.returnedPinCount = 15; // pins.length is 16!
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin29-ret', [make16PinCh340()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-30: single-page totalPinCount mismatch vs uniquePinCount degrades fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin30-'));
  try {
    const proj = makeTempProject(root, 'spin30-tot');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((_args, out) => {
      const comp = (out.components as Array<Record<string, unknown>>)[0];
      comp.totalPinCount = 18; // only 16 unique pins returned while hasMorePins=false!
      comp.pinCount = 18;
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin30-tot', [make16PinCh340()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3-SPIN-31: normal 48-pin multi-page MCU run completes without regression', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p423-spin31-'));
  try {
    const proj = makeTempProject(root, 'spin31-48p');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('spin31-48p', [make48PinStm32()]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.coverageGaps.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
