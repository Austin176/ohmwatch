// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { registerDefaultBatch2ReadonlyAdapters } from '../src/mcp/batch2Adapters.ts';
import { ALL_MCP_TOOL_DEFINITIONS, PERMANENTLY_EXCLUDED_MCP_TOKENS } from '../src/mcp/ext.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { computeFileHash } from '../src/security/integrity.ts';

function parseMcpJsonText(resp: Record<string, unknown> | null): Record<string, unknown> {
  const result = resp?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
  assert.ok(result, 'Expected JSON-RPC result object');
  assert.notEqual(result.isError, true, `Expected non-error MCP result, got: ${result.content?.[0]?.text}`);
  const text = result.content?.[0]?.text ?? '';
  return JSON.parse(text) as Record<string, unknown>;
}

const REV1_PATH = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
const REV2_PATH = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
const SHOWCASE_ROOT = resolve('showcase');

test('Batch 2 E2E MCP: all 22 read-only tools work out of the box on real STM32F103 Rev1/Rev2 without mutating source files', async () => {
  const rev1HashBefore = computeFileHash(REV1_PATH);
  const rev2HashBefore = computeFileHash(REV2_PATH);
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-b2-e2e-'));

  try {
    // Ensure default adapters are active (also verified out-of-the-box at module import)
    const store = new WorkflowStore(stateDir);

    // 1. Verify 22 read-only tools & permanent security redline
    const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '1.3.0', store);
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(ALL_MCP_TOOL_DEFINITIONS.length, 22);
    assert.equal(tools.length, 22);
    for (const tool of tools) {
      const lower = tool.name.toLowerCase();
      for (const token of PERMANENTLY_EXCLUDED_MCP_TOKENS) {
        if (token === 'fix' && lower === 'ohmwatch_plan_fix') continue;
        assert.equal(
          new RegExp(`(?:^|_)${token}(?:$|_)`).test(lower),
          false,
          `MCP tool "${tool.name}" must never expose excluded token "${token}"`,
        );
      }
    }

    // 2. ohmwatch_diff_revisions (1A)
    const diffOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_diff_revisions',
            arguments: {
              basePath: REV1_PATH,
              headPath: REV2_PATH,
              offline: true,
              includeMarkdown: true,
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    assert.equal(diffOut.status, 'OK');
    assert.equal(diffOut.tool, 'ohmwatch_diff_revisions');
    assert.equal(diffOut.readonly, true);
    const diffReport = diffOut.report as {
      summary: { componentsAdded: number; componentsModified: number; pinChanges: number; pcbChanged: boolean };
    };
    assert.equal(diffReport.summary.componentsAdded, 6);
    assert.equal(diffReport.summary.componentsModified, 3);
    assert.equal(diffReport.summary.pinChanges, 6);
    assert.equal(diffReport.summary.pcbChanged, true);
    assert.match(String(diffOut.markdown), /OhmWatch 硬件工程结构化改版 Diff 报告/);

    // 3. ohmwatch_bom_costdown (2A)
    const bomOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_bom_costdown',
            arguments: {
              projectPath: REV2_PATH,
              preferBasicParts: true,
              preferLocalStock: true,
              targetUnitPriceCny: 50,
              maxAlternativesPerPart: 3,
              offline: true,
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    assert.equal(bomOut.status, 'OK');
    assert.equal(bomOut.tool, 'ohmwatch_bom_costdown');
    assert.equal(bomOut.readonly, true);
    const bomResult = bomOut.result as {
      sourceHash: string;
      offline: boolean;
      items: Array<{ designator: string; action: string }>;
      summary: {
        totalComponents: number;
        populatedComponents: number;
        priceDataStatus: string;
        stockDataStatus: string;
      };
      preferences: {
        budgetEvaluationStatus: string;
        stockFilterStatus: string;
      };
    };
    assert.equal(bomResult.sourceHash, rev2HashBefore);
    assert.equal(bomResult.offline, true);
    assert.equal(bomResult.summary.totalComponents, 33);
    assert.ok(bomResult.summary.populatedComponents > 0);
    assert.equal(bomResult.items.length, 33);
    // Honest offline boundary: live price/stock/budget are NEVER fabricated
    assert.equal(bomResult.summary.priceDataStatus, 'UNKNOWN');
    assert.equal(bomResult.summary.stockDataStatus, 'UNKNOWN');
    assert.equal(bomResult.preferences.budgetEvaluationStatus, 'UNKNOWN');
    assert.equal(bomResult.preferences.stockFilterStatus, 'UNKNOWN');

    // 4. ohmwatch_whatif_preview (2A) - real passive value + DNP mutation
    const whatIfOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_whatif_preview',
            arguments: {
              projectPath: REV2_PATH,
              offline: true,
              changes: [
                { designator: 'R3', field: 'value', before: '1kΩ', after: '330Ω' },
                { designator: 'C2', field: 'dnp', after: 'true' },
              ],
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    assert.equal(whatIfOut.status, 'OK');
    assert.equal(whatIfOut.tool, 'ohmwatch_whatif_preview');
    assert.equal(whatIfOut.readonly, true);
    const whatIfResult = whatIfOut.result as {
      appliedMutations: Array<{ designator: string; applied: boolean; status: string }>;
      operatingPoints: Array<{ kind: string; label: string }>;
      auditDiff: { executed: boolean };
      invariants: {
        readOnly: boolean;
        originalSnapshotUnchanged: boolean;
        originalSourceHashBefore: string | null;
        originalSourceHashAfter: string | null;
        sourceHashUnchanged: boolean;
      };
    };
    assert.equal(whatIfResult.appliedMutations.length, 2);
    assert.equal(whatIfResult.appliedMutations.every((m) => m.applied), true);
    assert.equal(whatIfResult.auditDiff.executed, true);
    assert.ok(whatIfResult.operatingPoints.length >= 1, 'Expected real operating point evaluations on R3/C2');
    assert.equal(whatIfResult.invariants.readOnly, true);
    assert.equal(whatIfResult.invariants.originalSnapshotUnchanged, true);
    assert.equal(whatIfResult.invariants.originalSourceHashBefore, rev2HashBefore);
    assert.equal(whatIfResult.invariants.originalSourceHashAfter, rev2HashBefore);
    assert.equal(whatIfResult.invariants.sourceHashUnchanged, true);

    // 4b. ohmwatch_whatif_preview honest UNKNOWN boundary for unsupported field ("net")
    const whatIfUnsupported = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_whatif_preview',
            arguments: {
              projectPath: REV2_PATH,
              offline: true,
              changes: [{ designator: 'R3', field: 'net', pin: '1', after: 'GND' }],
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    const unsupportedRes = whatIfUnsupported.result as {
      riskSummary: { overallRiskDelta: string; afterConclusion: string; unknownItems: string[] };
      unsupportedChanges: Array<{ status: string }>;
      invariants: { readOnly: boolean; sourceHashUnchanged: boolean };
    };
    assert.equal(unsupportedRes.unsupportedChanges.length, 1);
    assert.equal(unsupportedRes.unsupportedChanges[0]?.status, 'UNKNOWN');
    assert.equal(unsupportedRes.riskSummary.overallRiskDelta, 'UNKNOWN');
    assert.equal(unsupportedRes.riskSummary.afterConclusion, 'UNKNOWN');
    assert.equal(unsupportedRes.invariants.readOnly, true);
    assert.equal(unsupportedRes.invariants.sourceHashUnchanged, true);

    // 5. ohmwatch_bringup_plan (2B)
    const bringupOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_bringup_plan',
            arguments: {
              projectPath: REV2_PATH,
              includeVoltageChecks: true,
              includeCurrentLimits: true,
              includeProtocolProbes: true,
              includeMarkdown: true,
              offline: true,
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    assert.equal(bringupOut.status, 'OK');
    assert.equal(bringupOut.tool, 'ohmwatch_bringup_plan');
    assert.equal(bringupOut.readonly, true);
    const bringupResult = bringupOut.result as {
      sourceHash: string;
      summary: { boardCount: number; totalRails: number; totalItems: number; stage0: number; stage1: number; stage2: number };
      plan: { schemaVersion: string; boards: Array<{ items: Array<{ kind: string; currentLimitAdvice?: string }> }> };
      markdown?: string;
    };
    assert.equal(bringupResult.sourceHash, rev2HashBefore);
    assert.equal(bringupResult.plan.schemaVersion, '1.0');
    assert.equal(bringupResult.summary.boardCount, 1);
    assert.ok(bringupResult.summary.totalRails >= 1, 'Expected at least 1 power rail on STM32F103 Rev2');
    assert.ok(bringupResult.summary.stage0 >= 1, 'Expected Stage 0 anti-smoke checks');
    assert.ok(bringupResult.summary.stage1 >= 1, 'Expected Stage 1 power-on rail checks');
    assert.ok(bringupResult.summary.totalItems >= bringupResult.summary.stage0 + bringupResult.summary.stage1);
    assert.equal(typeof bringupResult.markdown, 'string');
    assert.match(String(bringupResult.markdown), /OhmWatch 回板防冒烟 3 阶段上电点测工单/);

    // 5b. Filter flags on ohmwatch_bringup_plan
    const filteredBringup = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 51,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_bringup_plan',
            arguments: {
              projectPath: REV2_PATH,
              includeVoltageChecks: false,
              includeCurrentLimits: false,
              includeProtocolProbes: false,
              offline: true,
            },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    const filteredItems = (
      filteredBringup.result as {
        plan: { boards: Array<{ items: Array<{ kind: string; currentLimitAdvice?: string }> }> };
      }
    ).plan.boards[0]!.items;
    assert.equal(filteredItems.some((i) => i.kind === 'rail_voltage_check'), false);
    assert.equal(filteredItems.some((i) => ['i2c_check', 'usb_check', 'uart_check', 'spi_check', 'can_rs485_check'].includes(i.kind)), false);
    assert.equal(filteredItems.some((i) => i.currentLimitAdvice !== undefined), false);

    // 6. Verify source files on disk are bit-for-bit untouched
    assert.equal(computeFileHash(REV1_PATH), rev1HashBefore);
    assert.equal(computeFileHash(REV2_PATH), rev2HashBefore);
  } finally {
    registerDefaultBatch2ReadonlyAdapters();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Batch 2 E2E MCP: scanId-driven invocation and explicit undefined override returning NOT_AVAILABLE', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-mcp-b2-scanid-'));
  try {
    registerDefaultBatch2ReadonlyAdapters();
    const store = new WorkflowStore(stateDir);

    // Run offline ohmwatch_scan first to create a persisted scanId
    const scanOut = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_scan',
            arguments: { projectPath: REV2_PATH, offline: true },
          },
        },
        '1.3.0',
        store,
        { allowedRoots: [SHOWCASE_ROOT] },
      ),
    );
    const scanId = String(scanOut.scanId || '');
    assert.ok(scanId.startsWith('scan_'), `Expected valid scanId, got "${scanId}"`);

    // Invoke all 3 scanId-capable Batch 2 tools via scanId only
    const bomByScan = parseMcpJsonText(
      await handleMcpRequest(
        { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'ohmwatch_bom_costdown', arguments: { scanId } } },
        '1.3.0',
        store,
      ),
    );
    assert.equal(bomByScan.status, 'OK');
    assert.equal((bomByScan.result as { summary: { totalComponents: number } }).summary.totalComponents, 33);

    const whatIfByScan = parseMcpJsonText(
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: {
            name: 'ohmwatch_whatif_preview',
            arguments: { scanId, changes: [{ designator: 'R3', field: 'value', after: '2.2kΩ' }] },
          },
        },
        '1.3.0',
        store,
      ),
    );
    assert.equal(whatIfByScan.status, 'OK');
    assert.equal((whatIfByScan.result as { invariants: { sourceHashUnchanged: boolean } }).invariants.sourceHashUnchanged, true);

    const bringupByScan = parseMcpJsonText(
      await handleMcpRequest(
        { jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'ohmwatch_bringup_plan', arguments: { scanId } } },
        '1.3.0',
        store,
      ),
    );
    assert.equal(bringupByScan.status, 'OK');
    assert.ok((bringupByScan.result as { summary: { totalItems: number } }).summary.totalItems > 0);

    // Explicit undefined overrides honestly return NOT_AVAILABLE without clearing global defaults
    const emptyOverrides = {
      batch2Adapters: {
        bomCostdown: undefined,
        whatIfPreview: undefined,
        bringupPlan: undefined,
      },
    };
    for (const [idx, call] of [
      { name: 'ohmwatch_bom_costdown', arguments: { scanId } },
      { name: 'ohmwatch_whatif_preview', arguments: { scanId, changes: [{ designator: 'R3', field: 'value', after: '2.2kΩ' }] } },
      { name: 'ohmwatch_bringup_plan', arguments: { scanId } },
    ].entries()) {
      const resp = parseMcpJsonText(
        await handleMcpRequest(
          { jsonrpc: '2.0', id: 200 + idx, method: 'tools/call', params: call },
          '1.3.0',
          store,
          emptyOverrides,
        ),
      );
      assert.equal(resp.status, 'NOT_AVAILABLE');
      assert.equal(resp.tool, call.name);
      assert.equal(resp.readonly, true);
    }

    // Default global bindings remain intact after scoped empty override
    const stillBound = parseMcpJsonText(
      await handleMcpRequest(
        { jsonrpc: '2.0', id: 210, method: 'tools/call', params: { name: 'ohmwatch_bom_costdown', arguments: { scanId } } },
        '1.3.0',
        store,
      ),
    );
    assert.equal(stillBound.status, 'OK');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
