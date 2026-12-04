import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeDirectoryHash, createIsolatedProjectCopy } from '../src/security/workspace.ts';
import { runAutoFixClosedLoop } from '../src/fixer/autoFixer.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

function makeTempFixtureProject(base: string, name = 'demo-proj'): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

test('workspace: creates unique isolated copy without touching source or existing sentinel dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-sec-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-a');
    const tmpRoot = join(root, 'tmp-ws');
    const sentinelDir = join(tmpRoot, 'fixed-proj-a');
    mkdirSync(sentinelDir, { recursive: true });
    const sentinelFile = join(sentinelDir, 'SENTINEL.txt');
    writeFileSync(sentinelFile, 'DO_NOT_DELETE', 'utf-8');

    const hashBefore = computeDirectoryHash(srcDir);
    const copy1 = createIsolatedProjectCopy(srcDir, tmpRoot);
    const copy2 = createIsolatedProjectCopy(srcDir, tmpRoot);

    assert.notEqual(copy1.rootDir, copy2.rootDir, 'each run must allocate a unique isolated directory');
    assert.equal(readFileSync(sentinelFile, 'utf-8'), 'DO_NOT_DELETE', 'existing directory must never be deleted');
    assert.equal(computeDirectoryHash(srcDir), hashBefore, 'source directory must remain byte-for-byte unchanged');
    assert.ok(existsSync(copy1.eprj3File));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace: rejects overlapping workspace root and symlink/junction inside project', () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-sec-'));
  try {
    const srcDir = makeTempFixtureProject(root, 'proj-b');
    assert.throws(
      () => createIsolatedProjectCopy(srcDir, join(srcDir, 'nested-tmp')),
      /overlap/i,
    );
    assert.throws(
      () => createIsolatedProjectCopy(srcDir, root),
      /overlap/i,
    );

    const targetDir = join(root, 'outside-dir');
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, join(srcDir, 'evil-link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => computeDirectoryHash(srcDir),
      /symbolic link|junction/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('autoFixer and MCP reject dangerous inPlace and outProjectDir arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-sec-'));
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
      () => runAutoFixClosedLoop({ projectPath: srcDir, outProjectDir: sentinelDir }),
      /outProjectDir/i,
    );
    assert.equal(readFileSync(join(sentinelDir, 'important.txt'), 'utf-8'), 'KEEP_ME');

    const mcpResp1 = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'ohmwatch_fix', arguments: { projectPath: srcDir, outProjectDir: sentinelDir } },
      },
      '0.5.0',
    );
    assert.equal((mcpResp1?.result as { isError?: boolean }).isError, true);

    const mcpResp2 = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'ohmwatch_fix', arguments: { projectPath: srcDir, inPlace: true } },
      },
      '0.5.0',
    );
    assert.equal((mcpResp2?.result as { isError?: boolean }).isError, true);
    assert.equal(readFileSync(join(sentinelDir, 'important.txt'), 'utf-8'), 'KEEP_ME');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
