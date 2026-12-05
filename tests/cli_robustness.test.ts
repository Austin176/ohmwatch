import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectEprj3OnDisk, resolveEprj3Target } from '../src/collector/eprj3Loader.ts';

function runCli(args: string[]): { ok: boolean; status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, ['src/index.ts', ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    return { ok: true, status: 0, output: stdout };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      ok: false,
      status: e.status ?? 1,
      output: `${e.stdout ?? ''}\n${e.stderr ?? ''}`,
    };
  }
}

test('Review Round 4 P1-37, P1-38, P1-40: CLI shebang, --help/--version, unknown cmd non-zero exit, and strict flag validation', () => {
  // P1-37: shebang on line 1 of src/index.ts
  const firstLine = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf-8').split(/\r?\n/)[0];
  assert.equal(firstLine, '#!/usr/bin/env node');

  // P1-40: --help and --version succeed; unknown command exits non-zero
  const helpRes = runCli(['--help']);
  assert.equal(helpRes.ok, true);
  assert.match(helpRes.output, /Usage:/);

  const verRes = runCli(['--version']);
  assert.equal(verRes.ok, true);
  assert.match(verRes.output, /ohmwatch v/);

  const unknownCmd = runCli(['nonexistent-cmd']);
  assert.equal(unknownCmd.ok, false);
  assert.notEqual(unknownCmd.status, 0);

  // P1-38: misspelled --projcet or missing value for --project MUST fail (never degrade to live-session)
  const typoRes = runCli(['scan', '--projcet', 'examples/case1-555-charger']);
  assert.equal(typoRes.ok, false);
  assert.match(typoRes.output, /未知选项|参数错误/);

  const missingValRes = runCli(['scan', '--project', '--json']);
  assert.equal(missingValRes.ok, false);
  assert.match(missingValRes.output, /缺少/);
});

test('Review Round 4 P2-44 & P2-45: rejects ambiguous multiple .eprj3 files and discovers non-standard .esch2/.epcb2 layouts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-r4-'));
  try {
    // P2-44: directory with 2 .eprj3 files must throw
    const ambDir = join(root, 'ambiguous');
    mkdirSync(ambDir, { recursive: true });
    writeFileSync(join(ambDir, 'a.eprj3'), '{"name":"a"}', 'utf-8');
    writeFileSync(join(ambDir, 'b.eprj3'), '{"name":"b"}', 'utf-8');
    assert.throws(
      () => resolveEprj3Target(ambDir, { allowedRoots: [root] }),
      /Ambiguous|multiple \.eprj3/i,
    );

    // P2-45: non-standard subfolder names (e.g. schematics/ & layout/) still discovered
    const customDir = join(root, 'custom-layout');
    mkdirSync(join(customDir, 'schematics'), { recursive: true });
    mkdirSync(join(customDir, 'layout'), { recursive: true });
    writeFileSync(join(customDir, 'custom-layout.eprj3'), '{"name":"custom-layout"}', 'utf-8');
    writeFileSync(join(customDir, 'schematics', 'main.esch2'), 'DOCHEAD||{"docType":"SCH_PAGE"}\n', 'utf-8');
    writeFileSync(join(customDir, 'layout', 'board.epcb2'), 'DOCHEAD||{}\n', 'utf-8');

    const info = await inspectEprj3OnDisk(customDir, false, { allowedRoots: [root] });
    assert.equal(info.schematicFiles.length, 1);
    assert.equal(info.pcbFiles.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
