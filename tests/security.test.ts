// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanupOwnedTempDir,
  computeDirectoryHash,
  createIsolatedProjectCopy,
  createIsolatedStageCopy,
} from '../src/security/workspace.ts';
import { resolveTrustedProjectPath } from '../src/security/pathGuard.ts';
import { verifyDirectoryUnchanged } from '../src/security/integrity.ts';
import { runAutoFixClosedLoop } from '../src/fixer/autoFixer.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

function makeTempFixtureProject(base: string, name = 'demo-proj'): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

test('A-01: unapproved legacy fix entrypoints (fixer, MCP, CLI) all refuse to write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a01-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-a01');
    const hashBefore = computeDirectoryHash(srcDir);

    // 1. Direct runAutoFixClosedLoop must refuse even with valid projectPath (no approval gate yet)
    await assert.rejects(
      () => runAutoFixClosedLoop({ projectPath: srcDir }),
      /WRITE_DISABLED_UNTIL_APPROVED|MIGRATION_REQUIRED/i,
    );

    // 2. MCP ohmwatch_fix must return MIGRATION_REQUIRED error without writing
    const mcpResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'ohmwatch_fix', arguments: { projectPath: srcDir } },
      },
      '0.6.1',
    );
    const mcpResult = mcpResp?.result as { isError?: boolean; content?: Array<{ text: string }> };
    assert.equal(mcpResult?.isError, true);
    assert.match(mcpResult?.content?.[0]?.text ?? '', /MIGRATION_REQUIRED/i);

    // 3. CLI `fix` must exit non-zero with MIGRATION_REQUIRED and leave source untouched
    let cliFailed = false;
    let cliOutput = '';
    try {
      execFileSync(process.execPath, ['src/index.ts', 'fix', '--project', srcDir], {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: 'pipe',
      });
    } catch (err: unknown) {
      cliFailed = true;
      const e = err as { stderr?: string; stdout?: string };
      cliOutput = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    }
    assert.equal(cliFailed, true, 'CLI fix must exit non-zero');
    assert.match(cliOutput, /MIGRATION_REQUIRED|安全限制|已禁用/i);
    assert.equal(computeDirectoryHash(srcDir), hashBefore, 'source project must remain untouched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A-01b: autoFixer and MCP strictly validate runtime schema (reject extra keys, string booleans, empty paths)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a01b-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-c');
    const sentinelDir = join(root, 'victim-dir');
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(join(sentinelDir, 'important.txt'), 'KEEP_ME', 'utf-8');

    await assert.rejects(
      () => runAutoFixClosedLoop({ projectPath: srcDir, inPlace: true }),
      /inPlace/i,
    );
    await assert.rejects(
      () => runAutoFixClosedLoop({ projectPath: srcDir, inPlace: 'false' as unknown as boolean }),
      /inPlace|boolean/i,
    );
    await assert.rejects(
      () => runAutoFixClosedLoop({ projectPath: srcDir, outProjectDir: sentinelDir }),
      /outProjectDir/i,
    );
    await assert.rejects(
      () => runAutoFixClosedLoop({ projectPath: '   ' }),
      /projectPath/i,
    );
    assert.equal(readFileSync(join(sentinelDir, 'important.txt'), 'utf-8'), 'KEEP_ME');

    const mcpResp1 = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'ohmwatch_fix', arguments: { projectPath: srcDir, outProjectDir: sentinelDir } },
      },
      '0.6.1',
    );
    assert.equal((mcpResp1?.result as { isError?: boolean }).isError, true);

    const mcpResp2 = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'ohmwatch_fix', arguments: { projectPath: srcDir, inPlace: 'true' } },
      },
      '0.6.1',
    );
    assert.equal((mcpResp2?.result as { isError?: boolean }).isError, true);

    // MCP ohmwatch_scan must reject non-object arguments and extra keys
    const mcpResp3 = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'ohmwatch_scan', arguments: { projectPath: '', extra: 1 } },
      },
      '0.6.1',
    );
    assert.equal((mcpResp3?.result as { isError?: boolean }).isError, true);
    assert.equal(readFileSync(join(sentinelDir, 'important.txt'), 'utf-8'), 'KEEP_ME');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A-02: pathGuard rejects .. traversal, absolute out-of-root paths, and UNC paths while leaving sentinel intact', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a02-'));
  try {
    const allowedRoot = join(root, 'allowed');
    const outsideRoot = join(root, 'outside');
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    const insideProj = makeTempFixtureProject(allowedRoot, 'proj-in');
    const outsideProj = makeTempFixtureProject(outsideRoot, 'proj-out');
    const sentinelFile = join(outsideProj, 'SENTINEL.txt');
    writeFileSync(sentinelFile, 'OUTSIDE_SENTINEL', 'utf-8');

    // Valid path inside allowedRoot succeeds
    const resolved = resolveTrustedProjectPath(insideProj, { allowedRoots: [allowedRoot] });
    assert.equal(resolved.realPath.toLowerCase(), resolve(insideProj).toLowerCase());

    // Relative .. traversal escaping allowedRoot is rejected
    const traversalPath = join(allowedRoot, '..', 'outside', 'proj-out');
    assert.throws(
      () => resolveTrustedProjectPath(traversalPath, { allowedRoots: [allowedRoot] }),
      /PATH_OUTSIDE_ALLOWED_ROOT|outside/i,
    );

    // Absolute out-of-root path is rejected
    assert.throws(
      () => resolveTrustedProjectPath(outsideProj, { allowedRoots: [allowedRoot] }),
      /PATH_OUTSIDE_ALLOWED_ROOT|outside/i,
    );

    // UNC path is rejected
    assert.throws(
      () => resolveTrustedProjectPath('\\\\evil-server\\share\\proj', { allowedRoots: [allowedRoot] }),
      /UNC|outside|exist/i,
    );

    // Extended UNC path and Windows device namespace path are still rejected
    assert.throws(
      () => resolveTrustedProjectPath('\\\\?\\UNC\\evil-server\\share\\proj', { allowedRoots: [allowedRoot] }),
      /UNC_PATH_REJECTED/i,
    );
    assert.throws(
      () => resolveTrustedProjectPath('\\\\.\\PhysicalDrive0', { allowedRoots: [allowedRoot] }),
      /UNC_PATH_REJECTED/i,
    );

    // Windows local-drive verbatim prefix (\\?\C:\...) emitted by Tauri/Rust canonicalize is normalized safely
    if (process.platform === 'win32') {
      const verbatimInside = `\\\\?\\${resolve(insideProj)}`;
      const verbatimResolved = resolveTrustedProjectPath(verbatimInside, { allowedRoots: [allowedRoot] });
      assert.equal(verbatimResolved.realPath.toLowerCase(), resolve(insideProj).toLowerCase());
    }

    assert.equal(readFileSync(sentinelFile, 'utf-8'), 'OUTSIDE_SENTINEL');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A-03 & A-04: rejects symlink/junction, overlapping workspace root, and never overwrites existing dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a03-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-b');
    const hashBefore = computeDirectoryHash(srcDir);

    // Overlapping workspace root (child or ancestor or identical)
    assert.throws(
      () => createIsolatedProjectCopy(srcDir, { baseTmpDir: join(srcDir, 'nested-tmp'), allowedRoots: [root] }),
      /overlap/i,
    );
    assert.throws(
      () => createIsolatedProjectCopy(srcDir, { baseTmpDir: root, allowedRoots: [root] }),
      /overlap/i,
    );
    assert.throws(
      () => createIsolatedProjectCopy(srcDir, { baseTmpDir: srcDir, allowedRoots: [root] }),
      /overlap/i,
    );

    // Symlink / junction pointing to project is rejected
    const linkToSrc = join(root, 'link-to-proj');
    symlinkSync(srcDir, linkToSrc, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => resolveTrustedProjectPath(linkToSrc, { allowedRoots: [root] }),
      /symbolic link|junction/i,
    );

    // Symlink / junction inside project is rejected
    const targetDir = join(root, 'outside-dir');
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, join(srcDir, 'evil-link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => computeDirectoryHash(srcDir),
      /symbolic link|junction/i,
    );

    // Remove evil-link and verify original files untouched
    rmSync(join(srcDir, 'evil-link'), { recursive: true, force: true });
    assert.equal(computeDirectoryHash(srcDir), hashBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A-05: isolated copy preserves source hash and verifies copy digest without touching sentinel dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a05-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-a');
    const tmpRoot = join(root, 'tmp-ws');
    const sentinelDir = join(tmpRoot, 'fixed-proj-a');
    mkdirSync(sentinelDir, { recursive: true });
    const sentinelFile = join(sentinelDir, 'SENTINEL.txt');
    writeFileSync(sentinelFile, 'DO_NOT_DELETE', 'utf-8');

    const hashBefore = computeDirectoryHash(srcDir);
    const copy1 = createIsolatedProjectCopy(srcDir, { baseTmpDir: tmpRoot, allowedRoots: [root] });
    const copy2 = createIsolatedProjectCopy(srcDir, { baseTmpDir: tmpRoot, allowedRoots: [root] });

    assert.notEqual(copy1.rootDir, copy2.rootDir, 'each run must allocate a unique isolated directory');
    assert.equal(copy1.sourceHash, hashBefore);
    assert.equal(copy1.sourceVerifiedAfterCopy, true);
    assert.equal(readFileSync(sentinelFile, 'utf-8'), 'DO_NOT_DELETE', 'existing directory must never be deleted');
    assert.equal(verifyDirectoryUnchanged(srcDir, hashBefore).unchanged, true);
    assert.ok(existsSync(copy1.eprj3File));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A-06: cleanupOwnedTempDir only removes verified program-owned temp directories and protects arbitrary paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-a06-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-clean');
    const tmpRoot = join(root, 'tmp-ws');
    const unownedDir = join(tmpRoot, 'ohmwatch-fix-fake-unowned');
    mkdirSync(unownedDir, { recursive: true });
    const sentinel = join(unownedDir, 'KEEP.txt');
    writeFileSync(sentinel, 'DO_NOT_REMOVE', 'utf-8');

    // Program-owned stage copy CAN be cleaned up
    const stage = createIsolatedStageCopy(srcDir, { baseTmpDir: tmpRoot, allowedRoots: [root] });
    assert.ok(existsSync(stage.containerDir));
    cleanupOwnedTempDir(stage.containerDir, tmpRoot);
    assert.equal(existsSync(stage.containerDir), false);

    // Arbitrary / unowned directory (even with matching prefix!) MUST be rejected
    assert.throws(
      () => cleanupOwnedTempDir(unownedDir, tmpRoot),
      /UNOWNED_CLEANUP_REJECTED|not owned/i,
    );
    assert.equal(readFileSync(sentinel, 'utf-8'), 'DO_NOT_REMOVE');

    // Workspace root itself or source directory MUST be rejected
    assert.throws(
      () => cleanupOwnedTempDir(tmpRoot, tmpRoot),
      /UNOWNED_CLEANUP_REJECTED|outside|cannot/i,
    );
    assert.throws(
      () => cleanupOwnedTempDir(srcDir, tmpRoot),
      /UNOWNED_CLEANUP_REJECTED|outside/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
