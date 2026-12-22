// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { schematicDrcLabel } from '../src/analyzer/reviewStatus.ts';

test('offline CLI and JSON distinguish missing evidence from Markdown and UI execution state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-channels-'));
  const json = join(dir, 'report.json'), md = join(dir, 'report.md');
  const cli = execFileSync(process.execPath, [
    'src/index.ts', 'scan', '--offline', '--project',
    'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2', '--out', json, '--out-md', md,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const { project, coverage, summary } = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(summary.signedOff, false);
  assert.equal(summary.nativeDrc, 'NOT_RUN');
  const markdown = readFileSync(md, 'utf8');
  assert.match(markdown, /离线.*缺层.*未签核/);
  for (const key of ['PASS', 'FAIL', 'RISK', 'UNKNOWN', 'NOT_APPLICABLE', 'NOT_RUN']) {
    const count = coverage.ruleEvaluations.filter((r: { conclusion: string }) => r.conclusion === key).length;
    assert.equal((key === 'NOT_RUN' ? summary.rules.execution : summary.rules.conclusions)[key], count);
    assert.ok(markdown.includes((key === 'NOT_APPLICABLE' ? 'N/A' : key) + '=' + count));
  }
  assert.equal(project.nativeDrcExecuted, false);
  assert.equal(project.pcbDrcState, 'skipped');
  assert.equal(schematicDrcLabel(project), 'UNKNOWN');
  assert.match(cli, /Native DRC: SCH=UNKNOWN .*PCB=NOT_RUN .*FormatProblems=NOT_RUN/);
  assert.match(readFileSync(md, 'utf8'), /原生 DRC.*原理图 `NOT_RUN`.*PCB `NOT_RUN`/);

  // Node strips TS but cannot import TSX. Compile the actual status helper in memory.
  const fileName = 'ui/src/components/workspace/StatusBadge.tsx';
  const source = readFileSync(fileName, 'utf8');
  const helper = source.match(/^export function deriveStageDisplayStatus\([\s\S]*?^}/m);
  assert.ok(helper);
  const outputText = stripTypeScriptTypes(helper[0]);
  const { deriveStageDisplayStatus: display } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
  const pcb = coverage.stageSummaries.PCB;
  assert.equal(display(pcb.runState, pcb.conclusion).label, 'UNKNOWN');
  assert.equal(display('NOT_RUN', 'UNKNOWN', false, 'en').label, 'Not Imported');
});

function runArchive(path: string) {
  return spawnSync(process.execPath, [resolve('src/index.ts'), 'scan', '--offline', '--project', path, '--json'],
    { cwd: dirname(path), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

test('offline CLI rejects damaged, empty and over-limit archives with JSON diagnostics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-inputs-'));
  const empty = Buffer.alloc(22);
  empty.writeUInt32LE(0x06054b50);
  for (const [name, data, code] of [
    ['damaged', Buffer.alloc(32), 'EPRO2_ZIP_DIRECTORY_MISSING'],
    ['empty', empty, 'OFFLINE_NO_EVIDENCE'],
    ['large', empty, 'ARCHIVE_TOO_LARGE'],
  ] as const) {
    const path = join(dir, name + '.epro2');
    writeFileSync(path, data);
    if (name === 'large') truncateSync(path, 128 * 1024 * 1024 + 1);
    const result = runArchive(path);
    assert.equal(result.status, 1, name);
    assert.equal(JSON.parse(result.stdout).error.code, code, name);
  }
});

test('offline archive reader never extracts a parent-relative document', t => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-path-'));
  const child = mkdtempSync(join(dir, 'child-'));
  const archive = readFileSync('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
  const name = 'STM32F103_MiniDev_Rev1.epru';
  const relative = '../' + name.slice(3);
  // Equal-length filename in both ZIP headers preserves offsets and document bytes.
  const first = archive.indexOf(name), last = archive.lastIndexOf(name);
  assert.ok(first >= 0 && last > first);
  archive.write(relative, first);
  archive.write(relative, last);
  const path = join(child, 'board.epro2');
  writeFileSync(path, archive);
  const result = runArchive(path);
  assert.equal(existsSync(join(child, relative)), false);
  assert.ok(result.status === 0 || result.status === 1);
  const report = JSON.parse(result.stdout);
  if (result.status === 0) {
    assert.equal(report.mode, 'offline-readonly');
    t.diagnostic('Parent-relative entry accepted in memory, no file extracted');
  } else assert.match(report.error.code, /PATH|TRAVERSAL/);
});
