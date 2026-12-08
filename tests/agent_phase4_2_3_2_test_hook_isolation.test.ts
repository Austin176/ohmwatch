// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  computeDatasheetProfileHash,
  verifyDatasheetProfileApproval,
  WorkflowStore,
} from '../src/security/approval.ts';
import { runPlannedAgent } from '../src/agent/executor.ts';
import {
  REPO_ROOT,
  runNodeInRealPty,
  runProductionCliDatasheetInRealPty,
} from './support/approval-test-harness.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makePdf(dir: string, filename = 'AT24C256C.pdf', body = 'Microchip AT24C256C Datasheet Rev A'): { path: string; sha256: string } {
  const content = `%PDF-1.7\n${body}\n%%EOF\n`;
  const p = join(dir, filename);
  writeFileSync(p, content, 'utf-8');
  return { path: p, sha256: createHash('sha256').update(content, 'utf-8').digest('hex') };
}

function makeAt24Profile(docSha256?: string): Record<string, unknown> {
  return {
    profileId: 'AT24C256C-P4232',
    partNumberRegex: '^AT24C256C-SSHL-T$',
    summary: 'AT24C256C 256-Kbit I2C EEPROM',
    documentSource: 'Microchip AT24C256C Datasheet',
    documentRevision: 'DS20006270A',
    ...(docSha256 ? { documentSha256: docSha256 } : {}),
    voltageConstraints: {
      operatingRange: { min: 1.7, max: 5.5, source: 'AT24C256C §6.1' },
      absoluteMaximum: { min: -0.3, max: 6.25, source: 'AT24C256C §6.2' },
    },
    pinRules: [
      {
        pinNameRegex: '^WP$',
        mustNotFloat: true,
        severity: 'medium',
        ruleCode: 'DS-AT24-WP-FLOAT',
        sectionRef: 'AT24C256C §3.1',
        title: 'AT24C256C WP pin floating',
        requirement: 'Tie WP to GND or VCC.',
        suggestion: 'Tie WP to GND.',
      },
    ],
  };
}

function makeAt24Snapshot(name: string): ProjectSnapshot {
  const comp: ProjectComponent = {
    uniqueId: 'u_at24',
    designator: 'U3',
    partNumber: 'AT24C256C-SSHL-T',
    displayName: 'AT24C256C-SSHL-T',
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
  return {
    projectName: name,
    capturedAt: '2026-12-07T12:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [comp],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };
}

// ============================================================================
// P1-01: process.execArgv.push('--test') attack regression
// ============================================================================

test('P4.2.3.2-P1-01: ordinary Node.js process pushing "--test" into process.execArgv cannot access any test approval hook or forge APPROVED record', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4232-p101-'));
  try {
    const proj = makeTempProject(root, 'proj-p101');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = makePdf(root);
    const profile = makeAt24Profile(doc.sha256);

    // Reproduce exact reported P1 exploit inside a plain Node.js child process (no node --test, no NODE_TEST_CONTEXT)
    const attackScript = `
      process.execArgv.push('--test');
      const approvalMod = await import('./src/security/approval.ts');
      const fn = approvalMod['__testOnlyExecuteInteractiveDatasheetApproval'];
      let callError = null;
      if (typeof fn === 'function') {
        try {
          await fn({}, { stdinIsTTY: true, stdoutIsTTY: true, writeLine: () => {}, askLine: async (_p, s) => s.confirmationPhrase });
        } catch (e) {
          callError = e.message;
        }
      }
      // Also attempt calling production executeInteractiveDatasheetApproval with forged TTY/callbacks
      let prodError = null;
      try {
        const s = new approvalMod.WorkflowStore(${JSON.stringify(store.stateDir)});
        await approvalMod.executeInteractiveDatasheetApproval({
          store: s,
          projectPath: ${JSON.stringify(proj)},
          allowedRoots: [${JSON.stringify(root)}],
          profile: ${JSON.stringify(profile)},
          documentPath: ${JSON.stringify(doc.path)},
          isTTY: true,
          askConfirmation: async (_p, summary) => summary.confirmationPhrase,
        });
      } catch (e) {
        prodError = e.message;
      }
      console.log(JSON.stringify({
        typeofOldHook: typeof fn,
        exportedKeysWithTest: Object.keys(approvalMod).filter((k) => /test|mock|stub|override/i.test(k)),
        callError,
        prodError,
      }));
    `;

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', attackScript], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: cleanEnv,
    });
    assert.equal(proc.status, 0, proc.stderr);
    const out = JSON.parse(proc.stdout.trim()) as {
      typeofOldHook: string;
      exportedKeysWithTest: string[];
      callError: string | null;
      prodError: string | null;
    };

    assert.equal(out.typeofOldHook, 'undefined', '__testOnlyExecuteInteractiveDatasheetApproval must not exist in production module');
    assert.deepEqual(out.exportedKeysWithTest, []);
    assert.match(out.prodError ?? '', /PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN/);

    // Verify zero approvals were forged
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);
    const verify = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: 'AT24C256C-P4232',
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(verify.approved, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-02: Permission hook forgery attack regression
// ============================================================================

test('P4.2.3.2-P1-02: ordinary Node.js process mutating process.execArgv cannot inject fake chmod/icacls permission hooks', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4232-p102-'));
  try {
    const attackScript = `
      process.execArgv.push('--test');
      const approvalMod = await import('./src/security/approval.ts');
      const permHook = approvalMod['__testOnlySetPermissionOps'];
      const targetDir = ${JSON.stringify(join(root, 'perm-check-dir'))};
      const fs = await import('node:fs');
      fs.mkdirSync(targetDir, { recursive: true });
      // Calling real hardenPathPermissions must use genuine OS behavior (no override hook exists)
      const realRes = approvalMod.hardenPathPermissions(targetDir, true);
      const missingRes = approvalMod.hardenPathPermissions(${JSON.stringify(join(root, 'does-not-exist'))}, true);
      console.log(JSON.stringify({
        typeofPermHook: typeof permHook,
        realApplied: realRes.applied,
        realMechanism: realRes.mechanism,
        missingApplied: missingRes.applied,
        missingMechanism: missingRes.mechanism,
      }));
    `;

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', attackScript], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: cleanEnv,
    });
    assert.equal(proc.status, 0, proc.stderr);
    const out = JSON.parse(proc.stdout.trim()) as {
      typeofPermHook: string;
      realApplied: boolean;
      realMechanism: string;
      missingApplied: boolean;
      missingMechanism: string;
    };

    assert.equal(out.typeofPermHook, 'undefined', '__testOnlySetPermissionOps must not exist in production module');
    assert.equal(out.realApplied, true);
    if (process.platform === 'win32') {
      assert.equal(out.realMechanism, 'windows-icacls-user-system-only');
    } else {
      assert.equal(out.realMechanism, 'posix-chmod-0700');
    }
    assert.equal(out.missingApplied, false);
    assert.equal(out.missingMechanism, 'not_found');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-03: npm pack --dry-run --json release package inspection
// ============================================================================

test('P4.2.3.2-P1-03: npm pack --dry-run --json excludes tests/support and production approval.ts has zero test hooks or forgeable TTY parameters', () => {
  const packProc =
    process.platform === 'win32'
      ? spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json'], {
          cwd: REPO_ROOT,
          encoding: 'utf-8',
          timeout: 30_000,
        })
      : spawnSync('npm', ['pack', '--dry-run', '--json'], {
          cwd: REPO_ROOT,
          encoding: 'utf-8',
          timeout: 30_000,
        });
  assert.equal(packProc.status, 0, packProc.stderr);

  const packInfo = JSON.parse(packProc.stdout) as Array<{ files: Array<{ path: string }> }>;
  assert.ok(Array.isArray(packInfo) && packInfo.length === 1);
  const packedPaths = packInfo[0].files.map((f) => f.path);

  // Must NOT include any test files, tests/support, or permission mock modules
  assert.equal(packedPaths.some((p) => p.startsWith('tests/')), false, 'npm package must not contain tests/');
  assert.equal(packedPaths.some((p) => p.includes('support/')), false, 'npm package must not contain tests/support/');
  assert.equal(packedPaths.some((p) => /permission-test|approval-test|harness/i.test(p)), false);
  assert.ok(packedPaths.includes('src/security/approval.ts'));

  // Inspect actual packaged src/security/approval.ts source
  const approvalSrc = readFileSync(join(REPO_ROOT, 'src', 'security', 'approval.ts'), 'utf-8');
  assert.equal(approvalSrc.includes('__testOnly'), false, 'src/security/approval.ts must contain zero __testOnly symbols');
  assert.equal(approvalSrc.includes('assertNodeTestRuntime'), false, 'src/security/approval.ts must not contain assertNodeTestRuntime');
  assert.equal(approvalSrc.includes('testPermissionOpsOverride'), false, 'src/security/approval.ts must not contain testPermissionOpsOverride');
  assert.equal(approvalSrc.includes('NODE_TEST_CONTEXT'), false, 'src/security/approval.ts must not read NODE_TEST_CONTEXT');
  assert.equal(approvalSrc.includes('process.execArgv'), false, 'src/security/approval.ts must not inspect process.execArgv');
  assert.equal(/export\s+interface\s+TestOnly/.test(approvalSrc), false);
});

// ============================================================================
// P1-04: End-to-end REAL production CLI approval & revocation in real OS PTY
// ============================================================================

test('P4.2.3.2-P1-04: full 10-point real production CLI approval workflow (non-TTY, --yes/-y, real TTY summary, phrase check, cancel, hash mismatch, HMAC verify, revoke -> DEGRADED)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4232-p104-'));
  try {
    const proj = makeTempProject(root, 'proj-p104-real-cli');
    const stateDir = join(root, 'user-state');
    const store = new WorkflowStore(stateDir);
    const doc = makePdf(root);
    const profile = makeAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    const baseEnv = {
      ...process.env,
      OHMWATCH_STATE_DIR: stateDir,
      OHMWATCH_ALLOWED_ROOTS: root,
    };

    // 1 & 2. Non-TTY stdin AND non-TTY stdout rejected via real split-stdio probe inside real PTY
    const splitScript = join(root, 'p104-split-tty.mjs');
    const splitOut = join(root, 'p104-split-tty.json');
    writeFileSync(
      splitScript,
      `
        import { spawnSync } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        const args = ['src/index.ts', 'datasheet', 'approve', '--project', ${JSON.stringify(proj)}, '--profile', 'AT24C256C-P4232', '--document', ${JSON.stringify(doc.path)}];
        const env = ${JSON.stringify(baseEnv)};
        const badIn = spawnSync(process.execPath, args, { cwd: ${JSON.stringify(REPO_ROOT)}, env, stdio: ['pipe', 'inherit', 'pipe'], input: 'x\\n', encoding: 'utf-8' });
        const badOut = spawnSync(process.execPath, args, { cwd: ${JSON.stringify(REPO_ROOT)}, env, stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf-8' });
        writeFileSync(${JSON.stringify(splitOut)}, JSON.stringify({
          badInStatus: badIn.status, badInStderr: badIn.stderr,
          badOutStatus: badOut.status, badOutStderr: badOut.stderr,
        }));
      `,
      'utf-8',
    );
    const splitRun = runNodeInRealPty({ args: [splitScript], answerMode: 'none' });
    assert.equal(splitRun.exitCode, 0, splitRun.terminalOutput);
    const splitRes = JSON.parse(readFileSync(splitOut, 'utf-8')) as {
      badInStatus: number;
      badInStderr: string;
      badOutStatus: number;
      badOutStderr: string;
    };
    assert.notEqual(splitRes.badInStatus, 0);
    assert.match(splitRes.badInStderr, /TTY_REQUIRED/);
    assert.notEqual(splitRes.badOutStatus, 0);
    assert.match(splitRes.badOutStderr, /TTY_REQUIRED/);

    // 3 & 4. --yes and -y rejected even inside a REAL TTY!
    const yesRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      extraArgs: ['--yes'],
      stateDir,
      allowedRoots: [root],
      answerMode: 'none',
    });
    assert.notEqual(yesRes.exitCode, 0);
    assert.match(yesRes.terminalOutput, /NON_INTERACTIVE_APPROVAL_FORBIDDEN/);

    const shortYRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      extraArgs: ['-y'],
      stateDir,
      allowedRoots: [root],
      answerMode: 'none',
    });
    assert.notEqual(shortYRes.exitCode, 0);
    assert.match(shortYRes.terminalOutput, /NON_INTERACTIVE_APPROVAL_FORBIDDEN/);

    // 6. Partial/wrong confirmation phrase does NOT generate APPROVED
    const wrongPhraseRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      stateDir,
      allowedRoots: [root],
      answerMode: 'custom',
      customAnswer: 'APPROVE AT24C256C-P4232',
    });
    assert.notEqual(wrongPhraseRes.exitCode, 0);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);

    // 7. User REJECT does NOT generate APPROVED
    const rejectRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      stateDir,
      allowedRoots: [root],
      answerMode: 'reject',
    });
    assert.notEqual(rejectRes.exitCode, 0);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);

    // 8. Document hash mismatch rejected
    const wrongPdf = makePdf(root, 'OTHER.pdf', 'Different datasheet content');
    const mismatchRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: wrongPdf.path,
      stateDir,
      allowedRoots: [root],
      answerMode: 'confirm',
    });
    assert.notEqual(mismatchRes.exitCode, 0);
    assert.match(mismatchRes.terminalOutput, /DOCUMENT_HASH_MISMATCH/);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);

    // 5 & 9. Real CLI approval in real TTY displays full summary, accepts exact phrase, passes HMAC verification -> SUCCEEDED
    const approveRes = runProductionCliDatasheetInRealPty({
      subcommand: 'approve',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      stateDir,
      allowedRoots: [root],
      answerMode: 'confirm',
    });
    assert.equal(approveRes.exitCode, 0, approveRes.terminalOutput);
    assert.match(approveRes.terminalOutput, /Project Path/);
    assert.match(approveRes.terminalOutput, /AT24C256C-P4232/);
    assert.match(approveRes.terminalOutput, new RegExp(doc.sha256));
    assert.match(approveRes.terminalOutput, /Trust Scope/);

    const verifyAfterApprove = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: 'AT24C256C-P4232',
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(verifyAfterApprove.approved, true);
    assert.equal(verifyAfterApprove.reason, 'APPROVED');

    const agentApproved = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAt24Snapshot('proj-p104-real-cli'),
    });
    assert.equal(agentApproved.state, 'SUCCEEDED');
    assert.equal(agentApproved.completeness, 'COMPLETE');

    // 10. Real CLI revoke in real TTY immediately restores DEGRADED
    const revokeRes = runProductionCliDatasheetInRealPty({
      subcommand: 'revoke',
      projectPath: proj,
      profileId: 'AT24C256C-P4232',
      documentPath: doc.path,
      stateDir,
      allowedRoots: [root],
      answerMode: 'confirm',
    });
    assert.equal(revokeRes.exitCode, 0, revokeRes.terminalOutput);

    const agentRevoked = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAt24Snapshot('proj-p104-real-cli'),
    });
    assert.equal(agentRevoked.state, 'DEGRADED');
    assert.equal(agentRevoked.completeness, 'PARTIAL_DEGRADED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
