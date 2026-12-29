// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { isLegacyDisabledFixTool, isProhibitedToolName } from '../src/agent/policy.ts';
import {
  clearBatch2ReadonlyAdapters,
  registerBatch2ReadonlyAdapters,
} from '../src/mcp/contracts.ts';
import {
  ALL_MCP_TOOL_DEFINITIONS,
  MCP_BATCH2_TOOL_DEFINITIONS,
  PERMANENTLY_EXCLUDED_MCP_TOKENS,
} from '../src/mcp/ext.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';

function parseMcpJsonText(resp: Record<string, unknown> | null): Record<string, unknown> {
  const result = resp?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
  assert.ok(result, 'Expected JSON-RPC result object');
  assert.notEqual(result.isError, true, `Expected non-error MCP result, got: ${result.content?.[0]?.text}`);
  const text = result.content?.[0]?.text ?? '';
  return JSON.parse(text) as Record<string, unknown>;
}

test('Batch 2C MCP: tools/list exposes exactly 25 read-only tools and permanently excludes approve/apply/fix/shell/exec', async () => {
  const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '1.3.0');
  const tools = (listResp?.result as { tools: Array<{ name: string; inputSchema: { additionalProperties?: boolean } }> }).tools;

  assert.equal(ALL_MCP_TOOL_DEFINITIONS.length, 25);
  assert.equal(MCP_BATCH2_TOOL_DEFINITIONS.length, 4);
  assert.equal(tools.length, 25);

  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, 25, 'All 25 MCP tool names must be unique');

  // Verify the 4 new Batch 2 read-only tools are present
  for (const expected of [
    'ohmwatch_diff_revisions',
    'ohmwatch_bom_costdown',
    'ohmwatch_whatif_preview',
    'ohmwatch_bringup_plan',
  ]) {
    assert.ok(names.includes(expected), `Expected ${expected} in MCP tools/list`);
  }

  // Every tool must enforce strict additionalProperties: false
  for (const tool of tools) {
    assert.equal(
      tool.inputSchema.additionalProperties,
      false,
      `Tool ${tool.name} must enforce additionalProperties: false`,
    );
  }

  // Permanent security redline: approve / apply / fix / shell / exec must NEVER be exposed
  const forbiddenNames = [
    'approve',
    'ohmwatch_approve',
    'apply',
    'ohmwatch_apply',
    'fix',
    'ohmwatch_fix',
    'shell',
    'ohmwatch_shell',
    'exec',
    'ohmwatch_exec',
  ];
  for (const bad of forbiddenNames) {
    assert.ok(!names.includes(bad), `Forbidden tool "${bad}" must never appear in tools/list`);
  }
  for (const name of names) {
    const lower = name.toLowerCase();
    assert.equal(isProhibitedToolName(lower), false, `Tool "${name}" must not be prohibited`);
    assert.equal(isLegacyDisabledFixTool(lower), false, `Tool "${name}" must not be legacy disabled fix`);
    for (const token of PERMANENTLY_EXCLUDED_MCP_TOKENS) {
      if (token === 'fix' && lower === 'ohmwatch_plan_fix') continue; // plan-only FixPlan generator, never executes fixes
      assert.equal(
        new RegExp(`(?:^|_)${token}(?:$|_)`).test(lower),
        false,
        `MCP tool "${name}" must not contain excluded token "${token}"`,
      );
    }
  }

  // Calling forbidden write/exec tools via tools/call must always fail
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-2c-sec-'));
  try {
    const store = new WorkflowStore(stateDir);
    for (const bad of ['ohmwatch_approve', 'ohmwatch_apply', 'ohmwatch_fix', 'ohmwatch_shell', 'shell', 'exec']) {
      const resp = await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: `forbid_${bad}`,
          method: 'tools/call',
          params: { name: bad, arguments: bad === 'ohmwatch_fix' ? { projectPath: 'examples/case1-555-charger' } : {} },
        },
        '1.3.0',
        store,
      );
      assert.equal((resp?.result as { isError?: boolean }).isError, true, `Calling "${bad}" must be rejected`);
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Batch 2C MCP: ohmwatch_diff_revisions runs real offline Rev1->Rev2 comparison with Markdown and path guard', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-2c-diff-'));
  try {
    const store = new WorkflowStore(stateDir);
    const rev1 = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
    const rev2 = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');

    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_diff_revisions',
          arguments: {
            basePath: rev1,
            headPath: rev2,
            offline: true,
            includeMarkdown: true,
          },
        },
      },
      '1.3.0',
      store,
      { allowedRoots: [resolve('showcase')] },
    );

    const payload = parseMcpJsonText(resp);
    assert.equal(payload.status, 'OK');
    assert.equal(payload.tool, 'ohmwatch_diff_revisions');
    assert.equal(payload.readonly, true);

    const report = payload.report as {
      summary: {
        componentsAdded: number;
        componentsRemoved: number;
        componentsModified: number;
        pinChanges: number;
        pcbChanged: boolean;
        highRiskChanges: number;
      };
      findings: { fixed: unknown[]; unverified: unknown[]; new: unknown[] };
    };
    assert.equal(report.summary.componentsAdded, 6);
    assert.equal(report.summary.componentsRemoved, 0);
    assert.equal(report.summary.componentsModified, 3);
    assert.equal(report.summary.pinChanges, 6);
    assert.equal(report.summary.pcbChanged, true);
    assert.ok(report.summary.highRiskChanges >= 2);
    assert.equal(report.findings.fixed.length, 2);
    assert.equal(report.findings.unverified.length, 10);
    assert.equal(report.findings.new.length, 7);

    assert.equal(typeof payload.markdown, 'string');
    assert.match(String(payload.markdown), /OhmWatch 硬件工程结构化改版 Diff 报告/);

    // Path guard blocks access outside allowedRoots
    const blocked = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_diff_revisions',
          arguments: { basePath: rev1, headPath: rev2 },
        },
      },
      '1.3.0',
      store,
      { allowedRoots: [stateDir] },
    );
    assert.equal((blocked?.result as { isError?: boolean }).isError, true);

    // Schema rejects unknown fields
    const badArgs = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_diff_revisions',
          arguments: { basePath: rev1, headPath: rev2, writeBack: true },
        },
      },
      '1.3.0',
      store,
    );
    assert.equal((badArgs?.result as { isError?: boolean }).isError, true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Batch 2C MCP: unbound 2A/2B tools return honest structured NOT_AVAILABLE and enforce strict schema', async () => {
  clearBatch2ReadonlyAdapters();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-2c-unbnd-'));
  try {
    const store = new WorkflowStore(stateDir);

    const bomResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'ohmwatch_bom_costdown', arguments: { projectPath: 'examples/case1-555-charger', preferBasicParts: true } },
      },
      '1.3.0',
      store,
    );
    const bomOut = parseMcpJsonText(bomResp);
    assert.equal(bomOut.status, 'NOT_AVAILABLE');
    assert.equal(bomOut.tool, 'ohmwatch_bom_costdown');
    assert.equal(bomOut.readonly, true);
    assert.match(String(bomOut.hint), /registerBatch2ReadonlyAdapters/);

    const whatIfResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_whatif_preview',
          arguments: {
            projectPath: 'examples/case1-555-charger',
            changes: [{ designator: 'R1', field: 'value', before: '10k', after: '4.7k' }],
          },
        },
      },
      '1.3.0',
      store,
    );
    const whatIfOut = parseMcpJsonText(whatIfResp);
    assert.equal(whatIfOut.status, 'NOT_AVAILABLE');
    assert.equal(whatIfOut.tool, 'ohmwatch_whatif_preview');
    assert.equal(whatIfOut.readonly, true);

    const bringupResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_bringup_plan',
          arguments: { projectPath: 'examples/case1-555-charger', includeVoltageChecks: true, includeCurrentLimits: true },
        },
      },
      '1.3.0',
      store,
    );
    const bringupOut = parseMcpJsonText(bringupResp);
    assert.equal(bringupOut.status, 'NOT_AVAILABLE');
    assert.equal(bringupOut.tool, 'ohmwatch_bringup_plan');
    assert.equal(bringupOut.readonly, true);

    // Invalid inputs still fail cleanly even when unbound
    const missingTarget = await handleMcpRequest(
      { jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'ohmwatch_bom_costdown', arguments: {} } },
      '1.3.0',
      store,
    );
    assert.equal((missingTarget?.result as { isError?: boolean }).isError, true);

    const emptyChanges = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 25,
        method: 'tools/call',
        params: { name: 'ohmwatch_whatif_preview', arguments: { projectPath: 'examples/case1-555-charger', changes: [] } },
      },
      '1.3.0',
      store,
    );
    assert.equal((emptyChanges?.result as { isError?: boolean }).isError, true);
  } finally {
    clearBatch2ReadonlyAdapters();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Batch 2C MCP: 2A/2B adapters bind cleanly via context override or global registry without modifying server/ext', async () => {
  clearBatch2ReadonlyAdapters();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-2c-bind-'));
  try {
    const store = new WorkflowStore(stateDir);

    // 1. Bind via global registry (merge-time pattern for 2A/2B modules)
    registerBatch2ReadonlyAdapters({
      bomCostdown: async (req) => ({
        estimatedSavingsCny: 12.5,
        preferBasicParts: req.preferBasicParts ?? false,
        evaluatedPath: req.projectPath,
      }),
      whatIfPreview: async (req) => ({
        simulatedChanges: req.changes.length,
        findingsDelta: { new: 0, fixed: 1 },
      }),
      bringupPlan: async (req) => ({
        steps: ['Verify 3V3-to-GND resistance > 100 Ohm', 'Set bench PSU current limit 150 mA'],
        includeVoltageChecks: req.includeVoltageChecks ?? false,
      }),
    });

    const bomOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: 'ohmwatch_bom_costdown', arguments: { projectPath: 'examples/case2-mcu-board', preferBasicParts: true } },
        },
        '1.3.0',
        store,
      ),
    );
    assert.equal(bomOut.status, 'OK');
    assert.equal((bomOut.result as { estimatedSavingsCny: number }).estimatedSavingsCny, 12.5);

    const whatIfOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_whatif_preview',
            arguments: {
              projectPath: 'examples/case2-mcu-board',
              changes: [{ designator: 'C1', field: 'ratedVoltage', before: '6.3V', after: '16V' }],
            },
          },
        },
        '1.3.0',
        store,
      ),
    );
    assert.equal(whatIfOut.status, 'OK');
    assert.equal((whatIfOut.result as { simulatedChanges: number }).simulatedChanges, 1);

    // 2. Per-call ctxOverrides.batch2Adapters overrides global registry
    const overrideBringupOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 33,
          method: 'tools/call',
          params: { name: 'ohmwatch_bringup_plan', arguments: { projectPath: 'examples/case2-mcu-board', includeVoltageChecks: true } },
        },
        '1.3.0',
        store,
        {
          batch2Adapters: {
            bringupPlan: async () => ({ source: 'override', steps: ['Override step 1'] }),
          },
        },
      ),
    );
    assert.equal(overrideBringupOut.status, 'OK');
    assert.equal((overrideBringupOut.result as { source: string }).source, 'override');

    // SKILL.md stays synchronized with 25-tool catalog
    const skillMd = readFileSync(resolve('SKILL.md'), 'utf-8');
    assert.match(skillMd, /25 Read-Only \/ Plan-Only Tools/);
    for (const tool of ALL_MCP_TOOL_DEFINITIONS) assert.ok(skillMd.includes('| `' + tool.name + '` |'), tool.name);
    assert.match(skillMd, /224 built-in profiles/);
    assert.match(skillMd, /ohmwatch_diff_revisions/);
    assert.match(skillMd, /ohmwatch_bom_costdown/);
    assert.match(skillMd, /ohmwatch_whatif_preview/);
    assert.match(skillMd, /ohmwatch_bringup_plan/);
  } finally {
    clearBatch2ReadonlyAdapters();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
