// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeInteractiveDatasheetApproval,
  verifyDatasheetDocumentFile,
  WorkflowStore,
  type InteractiveDatasheetApprovalSummary,
} from '../src/security/approval.ts';
import {
  REPO_ROOT,
  runNodeInRealPty,
  runProductionApprovalInRealPty,
} from './support/approval-test-harness.ts';
import {
  createWindowsPermissionFaultEnv,
  runIsolatedPermissionProbe,
} from './support/permission-test-harness.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeValidPdf(
  dir: string,
  filename = 'AT24C256C.pdf',
  body = 'Microchip AT24C256C Official Datasheet',
): { path: string; sha256: string } {
  const content = `%PDF-1.7\n${body}\n%%EOF\n`;
  const p = join(dir, filename);
  writeFileSync(p, content, 'utf-8');
  return { path: p, sha256: createHash('sha256').update(content, 'utf-8').digest('hex') };
}

function makeAt24Profile(docSha256?: string): Record<string, unknown> {
  return {
    profileId: 'AT24C256C-P4231',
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

// ============================================================================
// PART 1: Production Approval Programmatic Bypass & Real TTY Enforcement
// ============================================================================

test('P4.2.3.1-01 & 02: production executeInteractiveDatasheetApproval rejects forged isTTY, askConfirmation, print, and permissionOps overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-bypass-'));
  try {
    const proj = makeTempProject(root, 'proj-bypass');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);

    // 1. Forged isTTY=true passed to production API must fail closed
    await assert.rejects(
      () =>
        executeInteractiveDatasheetApproval({
          store,
          projectPath: proj,
          allowedRoots: [root],
          profile,
          documentPath: doc.path,
          isTTY: true,
        } as unknown as Parameters<typeof executeInteractiveDatasheetApproval>[0]),
      /PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN/,
    );

    // 2. Auto-confirming askConfirmation callback passed to production API must fail closed
    await assert.rejects(
      () =>
        executeInteractiveDatasheetApproval({
          store,
          projectPath: proj,
          allowedRoots: [root],
          profile,
          documentPath: doc.path,
          askConfirmation: async (_p: string, s: InteractiveDatasheetApprovalSummary) => s.confirmationPhrase,
        } as unknown as Parameters<typeof executeInteractiveDatasheetApproval>[0]),
      /PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN/,
    );

    // 3. Forged print / stdinIsTTY / stdoutIsTTY / permissionOps passed to production API must fail closed
    for (const extra of [
      { print: () => {} },
      { stdinIsTTY: true },
      { stdoutIsTTY: true },
      { readConfirmation: async () => 'x' },
      { writeOutput: () => {} },
      { permissionOps: {} },
    ]) {
      await assert.rejects(
        () =>
          executeInteractiveDatasheetApproval({
            store,
            projectPath: proj,
            allowedRoots: [root],
            profile,
            documentPath: doc.path,
            ...extra,
          } as unknown as Parameters<typeof executeInteractiveDatasheetApproval>[0]),
        /PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN/,
      );
    }

    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-03 & 04: real non-TTY stdin OR real non-TTY stdout is strictly rejected with zero approval records written', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-tty-'));
  try {
    const proj = makeTempProject(root, 'proj-tty');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    // Inside a REAL OS PTY (both stdin & stdout are real TTYs), spawn CLI grandchild with:
    // (a) stdout redirected ('pipe') while stdin inherits the real TTY -> stdin.isTTY=true, stdout.isTTY=undefined
    // (b) stdin piped ('pipe') while stdout inherits the real TTY -> stdin.isTTY=undefined, stdout.isTTY=true
    const probeScriptPath = join(root, 'split-tty-probe.mjs');
    const probeResultPath = join(root, 'split-tty-result.json');
    writeFileSync(
      probeScriptPath,
      `
        import { spawnSync } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        const args = ['src/index.ts', 'datasheet', 'approve', '--project', ${JSON.stringify(proj)}, '--profile', 'AT24C256C-P4231', '--document', ${JSON.stringify(doc.path)}];
        const env = { ...process.env, OHMWATCH_ALLOWED_ROOTS: ${JSON.stringify(root)}, OHMWATCH_STATE_DIR: ${JSON.stringify(store.stateDir)} };
        const stdoutRedirected = spawnSync(process.execPath, args, { cwd: ${JSON.stringify(REPO_ROOT)}, env, stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf-8' });
        const stdinPiped = spawnSync(process.execPath, args, { cwd: ${JSON.stringify(REPO_ROOT)}, env, stdio: ['pipe', 'inherit', 'pipe'], input: 'APPROVE\\n', encoding: 'utf-8' });
        writeFileSync(${JSON.stringify(probeResultPath)}, JSON.stringify({
          parentInTTY: process.stdin.isTTY === true,
          parentOutTTY: process.stdout.isTTY === true,
          stdoutRedirectedStatus: stdoutRedirected.status,
          stdoutRedirectedStderr: stdoutRedirected.stderr,
          stdinPipedStatus: stdinPiped.status,
          stdinPipedStderr: stdinPiped.stderr,
        }));
      `,
      'utf-8',
    );
    const ptyRun = runNodeInRealPty({ args: [probeScriptPath], answerMode: 'none' });
    assert.equal(ptyRun.exitCode, 0, ptyRun.terminalOutput);

    const split = JSON.parse(
      (await import('node:fs')).readFileSync(probeResultPath, 'utf-8'),
    ) as {
      parentInTTY: boolean;
      parentOutTTY: boolean;
      stdoutRedirectedStatus: number;
      stdoutRedirectedStderr: string;
      stdinPipedStatus: number;
      stdinPipedStderr: string;
    };
    assert.equal(split.parentInTTY, true);
    assert.equal(split.parentOutTTY, true);
    assert.notEqual(split.stdoutRedirectedStatus, 0);
    assert.match(split.stdoutRedirectedStderr, /TTY_REQUIRED/);
    assert.notEqual(split.stdinPipedStatus, 0);
    assert.match(split.stdinPipedStderr, /TTY_REQUIRED/);

    // Production API in non-TTY test process rejects real non-TTY stdin/stdout directly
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

    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-05: approval summary is genuinely emitted to real interactive terminal output before prompting', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-summary-'));
  try {
    const proj = makeTempProject(root, 'proj-summary');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);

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
    const fullOutput = outcome.terminalOutput;
    const summaryIdx = fullOutput.indexOf('Project Path');
    const promptIdx = fullOutput.indexOf('请输入完整确认短语');
    assert.ok(summaryIdx >= 0 && promptIdx > summaryIdx, 'full approval summary must be displayed BEFORE confirmation prompt');
    assert.match(fullOutput, new RegExp(outcome.result!.summary.profileId));
    assert.match(fullOutput, new RegExp(outcome.result!.summary.profileSha256));
    assert.match(fullOutput, new RegExp(outcome.result!.summary.documentSha256));
    assert.match(fullOutput, /Microchip AT24C256C Datasheet/);
    assert.match(fullOutput, /DS20006270A/);
    assert.match(fullOutput, /Trust Scope/);
    assert.match(fullOutput, new RegExp(outcome.result!.summary.confirmationPhrase));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-05b: production approval module exports ZERO test-only hooks even when process.execArgv and NODE_TEST_CONTEXT are forged', () => {
  const probeScript =
    "process.execArgv.push('--test');" +
    "const mod = await import('./src/security/approval.ts');" +
    'console.log(JSON.stringify({' +
    "  hasTestApproval: '__testOnlyExecuteInteractiveDatasheetApproval' in mod," +
    "  hasTestPerm: '__testOnlySetPermissionOps' in mod," +
    "  testOnlyExports: Object.keys(mod).filter((k) => k.toLowerCase().includes('testonly'))," +
    '}));';

  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const parsed = JSON.parse(proc.stdout.trim()) as {
    hasTestApproval: boolean;
    hasTestPerm: boolean;
    testOnlyExports: string[];
  };
  assert.equal(parsed.hasTestApproval, false);
  assert.equal(parsed.hasTestPerm, false);
  assert.deepEqual(parsed.testOnlyExports, []);
});

// ============================================================================
// PART 2: OS-Level Windows ACL & Custom StateDir Permission Fail-Closed Tests
// ============================================================================

test('P4.2.3.1-06: OS-level Windows SID retrieval failure fails closed for both WorkflowStore creation and approval creation', () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-sid-'));
  try {
    const proj = makeTempProject(root, 'proj-sid');
    const existingStore = new WorkflowStore(join(root, 'existing-state'));
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);

    // 1. New WorkflowStore fails closed when OS whoami fails
    const storeProbe = runIsolatedPermissionProbe({
      mode: 'whoami_fail',
      esmCode: `
        import { WorkflowStore } from './src/security/approval.ts';
        try {
          new WorkflowStore(${JSON.stringify(join(root, 'new-state-sid-fail'))});
          console.log('UNEXPECTED_SUCCESS');
        } catch (err) {
          console.log(err.message);
        }
      `,
    });
    assert.equal(storeProbe.status, 0, storeProbe.stderr);
    assert.match(storeProbe.stdout, /WINDOWS_SID_UNAVAILABLE/);

    // 2. Real PTY approval on an existing store fails closed when OS whoami fails (zero approval records created)
    const fault = createWindowsPermissionFaultEnv('whoami_fail');
    try {
      const outcome = runProductionApprovalInRealPty({
        stateDir: existingStore.stateDir,
        projectPath: proj,
        allowedRoots: [root],
        profile,
        documentPath: doc.path,
        answerMode: 'confirm',
        env: fault.env,
      });
      assert.equal(outcome.ok, false);
      assert.match(outcome.errorMessage ?? '', /WINDOWS_SID_UNAVAILABLE/);
      assert.equal(readdirSync(existingStore.datasheetApprovalsDir).length, 0);
    } finally {
      fault.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-07: OS-level Windows icacls failure and ACL post-verification failure fail closed across stateDir, keyFile, and approvalFile', () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-icacls-'));
  try {
    const proj = makeTempProject(root, 'proj-icacls');
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);

    // 7a. OS icacls apply fails on stateDir -> WorkflowStore refuses to continue
    const applyFail = runIsolatedPermissionProbe({
      mode: 'icacls_fail_all',
      esmCode: `
        import { WorkflowStore } from './src/security/approval.ts';
        try {
          new WorkflowStore(${JSON.stringify(join(root, 'state-apply-fail'))});
          console.log('UNEXPECTED_SUCCESS');
        } catch (err) {
          console.log(err.message);
        }
      `,
    });
    assert.equal(applyFail.status, 0, applyFail.stderr);
    assert.match(applyFail.stdout, /WINDOWS_ACL_HARDEN_FAILED/);

    // 7b. OS icacls apply returns 0, BUT actual read-back ACL still contains BUILTIN\Users -> fail closed
    const verifyFail = runIsolatedPermissionProbe({
      mode: 'icacls_bad_verify',
      esmCode: `
        import { WorkflowStore } from './src/security/approval.ts';
        try {
          new WorkflowStore(${JSON.stringify(join(root, 'state-verify-fail'))});
          console.log('UNEXPECTED_SUCCESS');
        } catch (err) {
          console.log(err.message);
        }
      `,
    });
    assert.equal(verifyFail.status, 0, verifyFail.stderr);
    assert.match(verifyFail.stdout, /WINDOWS_ACL_HARDEN_FAILED/);

    // 7c. Key file ACL hardening failure -> refuses approval AND removes unhardened key file
    const keyFailStore = new WorkflowStore(join(root, 'state-key-fail'));
    const keyFault = createWindowsPermissionFaultEnv('icacls_fail_key_file');
    try {
      const outcome = runProductionApprovalInRealPty({
        stateDir: keyFailStore.stateDir,
        projectPath: proj,
        allowedRoots: [root],
        profile,
        documentPath: doc.path,
        answerMode: 'confirm',
        env: keyFault.env,
      });
      assert.equal(outcome.ok, false);
      assert.match(outcome.errorMessage ?? '', /WINDOWS_ACL_HARDEN_FAILED/);
      assert.equal(existsSync(join(keyFailStore.keysDir, 'approval-hmac.key')), false, 'unhardened key file must be removed');
      assert.equal(readdirSync(keyFailStore.datasheetApprovalsDir).length, 0);
    } finally {
      keyFault.cleanup();
    }

    // 7d. Approval record file ACL hardening failure -> refuses approval AND removes unhardened approval file
    const recFailStore = new WorkflowStore(join(root, 'state-rec-fail'));
    const recFault = createWindowsPermissionFaultEnv('icacls_fail_approval_file');
    try {
      const outcome = runProductionApprovalInRealPty({
        stateDir: recFailStore.stateDir,
        projectPath: proj,
        allowedRoots: [root],
        profile,
        documentPath: doc.path,
        answerMode: 'confirm',
        env: recFault.env,
      });
      assert.equal(outcome.ok, false);
      assert.match(outcome.errorMessage ?? '', /WINDOWS_ACL_HARDEN_FAILED/);
      assert.equal(readdirSync(recFailStore.datasheetApprovalsDir).length, 0, 'unhardened approval record must be removed');
    } finally {
      recFault.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-08: custom OHMWATCH_STATE_DIR permission failure fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-custom-acl-'));
  try {
    const customState = join(root, 'custom-env-state');
    if (process.platform === 'win32') {
      const res = runIsolatedPermissionProbe({
        mode: 'icacls_fail_all',
        extraEnv: { OHMWATCH_STATE_DIR: customState },
        esmCode: `
          import { WorkflowStore } from './src/security/approval.ts';
          try {
            new WorkflowStore();
            console.log('UNEXPECTED_SUCCESS');
          } catch (err) {
            console.log(err.message);
          }
        `,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /WINDOWS_ACL_HARDEN_FAILED/);
    } else {
      // On POSIX, verify real 0700 enforcement on custom OHMWATCH_STATE_DIR
      const origStateEnv = process.env.OHMWATCH_STATE_DIR;
      try {
        process.env.OHMWATCH_STATE_DIR = customState;
        const s = new WorkflowStore();
        assert.equal(s.hardenApprovalStorePermissions().stateDir, 'posix-chmod-0700');
      } finally {
        if (origStateEnv !== undefined) process.env.OHMWATCH_STATE_DIR = origStateEnv;
        else delete process.env.OHMWATCH_STATE_DIR;
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART 3: Datasheet PDF Format Gate & TOCTOU Document Change Protection
// ============================================================================

test('P4.2.3.1-09, 10 & 11: TXT rejected, missing %PDF- header rejected, empty PDF rejected, valid .pdf/.PDF accepted', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-pdf-'));
  try {
    const proj = makeTempProject(root, 'proj-pdf');
    const store = new WorkflowStore(join(root, 'state'));

    // 9. TXT file rejected (even if its bytes start with %PDF-)
    const txtPath = join(root, 'datasheet.txt');
    writeFileSync(txtPath, '%PDF-1.4\npretend pdf in txt\n', 'utf-8');
    assert.throws(() => verifyDatasheetDocumentFile(txtPath), /INVALID_DOCUMENT_FORMAT/);

    // 10. .pdf file without %PDF- magic header rejected
    const fakePdfPath = join(root, 'not-a-real-pdf.pdf');
    writeFileSync(fakePdfPath, 'Plain text pretending to be a datasheet PDF\n', 'utf-8');
    assert.throws(() => verifyDatasheetDocumentFile(fakePdfPath), /INVALID_PDF_HEADER/);

    // Empty .pdf rejected
    const emptyPdfPath = join(root, 'empty.pdf');
    writeFileSync(emptyPdfPath, '', 'utf-8');
    assert.throws(() => verifyDatasheetDocumentFile(emptyPdfPath), /EMPTY_DOCUMENT_FILE/);

    // 11. Valid .pdf and uppercase .PDF pass format gate and compute real SHA-256
    const goodPdf = makeValidPdf(root, 'AT24C256C.pdf');
    const verifiedLower = verifyDatasheetDocumentFile(goodPdf.path);
    assert.equal(verifiedLower.sha256, goodPdf.sha256);

    const goodUpperPdf = makeValidPdf(root, 'AT24C256C_UPPER.PDF');
    const verifiedUpper = verifyDatasheetDocumentFile(goodUpperPdf.path);
    assert.equal(verifiedUpper.sha256, goodUpperPdf.sha256);

    // Invalid PDF cannot generate an APPROVED record via real production approval flow
    const outcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeAt24Profile(),
      documentPath: fakePdfPath,
      answerMode: 'confirm',
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.errorMessage ?? '', /INVALID_PDF_HEADER/);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-12: document hash mismatch AND TOCTOU modification between confirmation and recording are strictly rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-toctou-'));
  try {
    const proj = makeTempProject(root, 'proj-toctou');
    const store = new WorkflowStore(join(root, 'state'));
    const doc = makeValidPdf(root, 'AT24C256C.pdf', 'Original verified datasheet revision A');
    const profile = makeAt24Profile(doc.sha256);

    // Profile declared hash mismatch rejected upfront
    const mismatchOutcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile: makeAt24Profile('b'.repeat(64)),
      documentPath: doc.path,
      answerMode: 'confirm',
    });
    assert.equal(mismatchOutcome.ok, false);
    assert.match(mismatchOutcome.errorMessage ?? '', /DOCUMENT_HASH_MISMATCH/);

    // TOCTOU: file changes on disk DURING the real human confirmation prompt (before recordDatasheetProfileApproval runs)
    const toctouOutcome = runProductionApprovalInRealPty({
      stateDir: store.stateDir,
      projectPath: proj,
      allowedRoots: [root],
      profile,
      documentPath: doc.path,
      answerMode: 'confirm',
      tamperFileBeforeAnswer: {
        path: doc.path,
        content: '%PDF-1.7\nTampered swapped PDF content\n%%EOF\n',
      },
    });
    assert.equal(toctouOutcome.ok, false);
    assert.match(toctouOutcome.errorMessage ?? '', /DOCUMENT_HASH_MISMATCH/);
    assert.equal(readdirSync(store.datasheetApprovalsDir).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.3.1-13: cross-platform CLI datasheet approve enforces dynamic repo root, rejects -y/--yes, and rejects non-TTY', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4231-cli-'));
  try {
    const proj = makeTempProject(root, 'proj-cli-xplat');
    const doc = makeValidPdf(root);
    const profile = makeAt24Profile(doc.sha256);
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    const env = {
      ...process.env,
      OHMWATCH_ALLOWED_ROOTS: root,
      OHMWATCH_STATE_DIR: join(root, 'cli-state'),
    };

    // -y shorthand rejected
    const resShortY = spawnSync(
      process.execPath,
      ['src/index.ts', 'datasheet', 'approve', '--project', proj, '--profile', 'AT24C256C-P4231', '--document', doc.path, '-y'],
      { cwd: REPO_ROOT, encoding: 'utf-8', env },
    );
    assert.notEqual(resShortY.status, 0);
    assert.match(resShortY.stderr, /NON_INTERACTIVE_APPROVAL_FORBIDDEN/);

    // Piped stdin / captured stdout rejected with TTY_REQUIRED
    const resPiped = spawnSync(
      process.execPath,
      ['src/index.ts', 'datasheet', 'approve', '--project', proj, '--profile', 'AT24C256C-P4231', '--document', doc.path],
      { cwd: REPO_ROOT, encoding: 'utf-8', env, input: 'APPROVE AT24C256C-P4231 000000000000\n' },
    );
    assert.notEqual(resPiped.status, 0);
    assert.match(resPiped.stderr, /TTY_REQUIRED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
