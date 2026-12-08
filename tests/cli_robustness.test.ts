// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectEprj3OnDisk, resolveEprj3Target } from '../src/collector/eprj3Loader.ts';
import { computeDirectoryHash } from '../src/security/integrity.ts';

function runCli(
  args: string[],
  envOverride?: Record<string, string | undefined>,
): { ok: boolean; status: number; stdout: string; stderr: string; output: string } {
  try {
    const stdout = execFileSync(process.execPath, ['src/index.ts', ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      stdio: 'pipe',
      env: envOverride ? { ...process.env, ...envOverride } : process.env,
    });
    return { ok: true, status: 0, stdout, stderr: '', output: stdout };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    const stdout = e.stdout ?? '';
    const stderr = e.stderr ?? '';
    return {
      ok: false,
      status: e.status ?? 1,
      stdout,
      stderr,
      output: `${stdout}\n${stderr}`,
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

test('P4.1-CLI-01 ~ P4.1-CLI-04: agent CLI help, strict required/unknown flags, read-only bypass refusal, and PathGuard out-of-root denial', () => {
  // 1) Top-level --help lists agent; agent --help succeeds cleanly
  const topHelp = runCli(['--help']);
  assert.equal(topHelp.ok, true);
  assert.match(topHelp.output, /node src\/index\.ts agent --project/);

  const agentHelp = runCli(['agent', '--help']);
  assert.equal(agentHelp.ok, true);
  assert.equal(agentHelp.status, 0);
  assert.match(agentHelp.output, /--project/);
  assert.match(agentHelp.output, /--task/);
  assert.match(agentHelp.output, /explicitFixPlanRequested=false/);
  assert.match(agentHelp.output, /enableAiReview=false/);

  // 2) Missing --project or missing --task -> non-zero exit
  const missingProj = runCli(['agent', '--task', '检查电路']);
  assert.equal(missingProj.ok, false);
  assert.notEqual(missingProj.status, 0);
  assert.match(missingProj.output, /--project/);

  const missingTask = runCli(['agent', '--project', 'examples/case2-mcu-board']);
  assert.equal(missingTask.ok, false);
  assert.notEqual(missingTask.status, 0);
  assert.match(missingTask.output, /--task/);

  // 3) Unknown flags & forbidden bypass flags (cannot enable AI review, FixPlan, apply, approve, shell, exec, or in-place)
  const forbiddenAttempts: string[][] = [
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--unknown-flag'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--ai'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--enable-ai-review'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--fix-plan'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--apply'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--approve'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--in-place'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', '--shell'],
    ['agent', '--project', 'examples/case2-mcu-board', '--task', 't', 'extra-positional'],
    ['agent', '--project', 'examples/case2-mcu-board', '--project', 'examples/case1-555-charger', '--task', 't'],
  ];
  for (const args of forbiddenAttempts) {
    const res = runCli(args);
    assert.equal(res.ok, false, `Expected CLI refusal for args: ${args.join(' ')}`);
    assert.notEqual(res.status, 0);
  }

  // 4) PathGuard rejects out-of-root project path with non-zero exit
  const outsideRoot = mkdtempSync(join(tmpdir(), 'ohmwatch-cli-outside-'));
  try {
    const outProj = join(outsideRoot, 'untrusted-proj');
    mkdirSync(join(outProj, 'sch'), { recursive: true });
    writeFileSync(join(outProj, 'untrusted-proj.eprj3'), '{"name":"untrusted"}', 'utf-8');
    writeFileSync(join(outProj, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');

    const res = runCli(['agent', '--project', outProj, '--task', '尝试越权扫描', '--json']);
    assert.equal(res.ok, false);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /PATH_OUTSIDE_ALLOWED_ROOT|Security error/i);
  } finally {
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('P4.1-CLI-05: agent CLI real JSON execution returns authentic PlannedAgentResult, enforces read-only 4-stage chain, exits non-zero when non-SUCCEEDED, and leaves project untouched', () => {
  const projDir = join(process.cwd(), 'examples', 'case2-mcu-board');
  const hashBefore = computeDirectoryHash(projDir);

  const res = runCli([
    'agent',
    '--project',
    'examples/case2-mcu-board',
    '--task',
    '执行完整的只读电路安全审查',
    '--json',
  ]);

  // Verify original example project is 100% unmodified
  assert.equal(computeDirectoryHash(projDir), hashBefore, 'Original EDA project must remain completely unmodified');

  // stdout must be genuine JSON matching PlannedAgentResult
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  assert.equal(typeof parsed.taskId, 'string');
  assert.equal(typeof parsed.planId, 'string');
  assert.equal(typeof parsed.planDigest, 'string');
  assert.equal(parsed.authorizedProjectId, 'case2-mcu-board');
  assert.equal(typeof parsed.state, 'string');
  assert.equal(typeof parsed.completeness, 'string');
  assert.equal(typeof parsed.deterministicFindingCount, 'number');
  assert.equal(typeof parsed.durationMs, 'number');
  assert.equal(typeof parsed.summaryText, 'string');
  assert.ok(Array.isArray(parsed.topologicalOrder));
  assert.deepEqual(parsed.topologicalOrder, ['step_scan', 'step_inspect', 'step_datasheet', 'step_report']);
  assert.ok(parsed.stepResults && typeof parsed.stepResults === 'object');
  assert.ok(Array.isArray(parsed.degradedReasons));

  // Must NEVER mask non-SUCCEEDED state (e.g. DEGRADED/FAILED/REJECTED) as exit code 0
  if (parsed.state === 'SUCCEEDED') {
    assert.equal(res.status, 0);
  } else {
    assert.notEqual(res.status, 0, `Non-SUCCEEDED state (${String(parsed.state)}) must return non-zero exit code`);
  }
});

test('P4.1.1-CLI-01: agent CLI rejects duplicate --json flag with non-zero exit code', () => {
  const res = runCli([
    'agent',
    '--project',
    'examples/case2-mcu-board',
    '--task',
    '只读电路审查',
    '--json',
    '--json',
  ]);
  assert.equal(res.ok, false);
  assert.notEqual(res.status, 0);
  assert.match(res.output, /--json.*重复|重复.*--json/);
});

test('P4.1.1-CLI-02: agent CLI rejects duplicate --project and duplicate --task while preserving --help / -h', () => {
  const dupProject = runCli([
    'agent',
    '--project',
    'examples/case2-mcu-board',
    '--project',
    'examples/case1-555-charger',
    '--task',
    '审查',
  ]);
  assert.equal(dupProject.ok, false);
  assert.notEqual(dupProject.status, 0);
  assert.match(dupProject.output, /--project.*重复|重复.*--project/);

  const dupTask = runCli([
    'agent',
    '--project',
    'examples/case2-mcu-board',
    '--task',
    '任务一',
    '--task',
    '任务二',
  ]);
  assert.equal(dupTask.ok, false);
  assert.notEqual(dupTask.status, 0);
  assert.match(dupTask.output, /--task.*重复|重复.*--task/);

  const helpShort = runCli(['agent', '-h']);
  assert.equal(helpShort.ok, true);
  assert.equal(helpShort.status, 0);
  assert.match(helpShort.output, /Usage:/);

  const helpLong = runCli(['agent', '--help']);
  assert.equal(helpLong.ok, true);
  assert.equal(helpLong.status, 0);
  assert.match(helpLong.output, /Usage:/);
});
