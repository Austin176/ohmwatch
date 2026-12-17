// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dispatchMcpTool } from '../src/agent/toolRegistry.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { executeScan } from '../src/application/scan.ts';
import type { AuditCoverage } from '../src/analyzer/types.ts';

const projectPath = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
test('Offline CLI and MCP carry the same missing-point evidence without native DRC or project writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-eng-'));
  try {
    const policyPath = join(dir, 'policy.json'),
      md = join(dir, 'out.md');
    writeFileSync(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        operatingConditions: {
          engineering: [{ ruleId: 'ELEC-GATE-CHARGE', designator: 'Q_NOT_PRESENT', net: 'DRIVE', values: {} }],
        },
      })
    );
    const bytes = readFileSync(projectPath);
    const cli = JSON.parse(
      execFileSync(
        process.execPath,
        [
          'src/index.ts',
          'scan',
          '--project',
          projectPath,
          '--offline',
          '--policy',
          policyPath,
          '--out-md',
          md,
          '--json',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, OHMWATCH_STATE_DIR: join(dir, 'cli'), OHMWATCH_ALLOWED_ROOTS: process.cwd() },
        }
      )
    );
    assert.equal(cli.mode, 'offline-readonly');
    assert.match(readFileSync(md, 'utf8'), /原理图 .NOT_RUN./);
    const store = new WorkflowStore(join(dir, 'mcp'));
    const resp = await dispatchMcpTool(
      'ohmwatch_scan',
      { projectPath, policyPath, offline: true },
      { store, allowedRoots: [process.cwd(), dir] }
    );
    assert.ok(resp.ok, JSON.stringify(resp).slice(0, 250));
    const mcp = resp.output as { scanId: string; coverage: AuditCoverage };
    assert.deepEqual(mcp.coverage.engineeringResults, cli.coverage.engineeringResults);
    assert.equal(mcp.coverage.engineeringResults!.find((r) => r.ruleId === 'ELEC-GATE-CHARGE')?.conclusion, 'UNKNOWN');
    assert.equal(store.getScan(mcp.scanId)?.edaExecuted, false);
    assert.deepEqual(readFileSync(projectPath), bytes);
    await assert.rejects(executeScan({ projectPath, offline: true, scanMode: 'dynamic', store }), /quick mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
