// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { schematicDrcLabel } from '../src/analyzer/reviewStatus.ts';

test('offline CLI and JSON distinguish missing evidence from Markdown and UI execution state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-channels-'));
  const json = join(dir, 'report.json'), md = join(dir, 'report.md');
  const cli = execFileSync(process.execPath, [
    'src/index.ts', 'scan', '--offline', '--project',
    'showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2', '--out', json, '--out-md', md,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const { project, coverage } = JSON.parse(readFileSync(json, 'utf8'));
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
