import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_TOOL_DEFINITIONS,
  DEFAULT_TOOL_REGISTRY,
  dispatchMcpTool,
  dispatchWhitelistedTool,
  MCP_TOOL_DEFINITIONS,
  UnifiedToolRegistry,
} from '../src/agent/toolRegistry.ts';
import { assertDescriptorSafe, defaultToolErrorMapper } from '../src/agent/policy.ts';
import type { ToolDescriptor } from '../src/agent/types.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';

function makeTempProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-proj-'));
  writeFileSync(join(dir, 'demo.eprj3'), JSON.stringify({ name: 'demo' }), 'utf-8');
  return dir;
}

function makeSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectName: 'p1-test',
    capturedAt: '2026-12-06T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '1', name: 'VDD', net: '3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' }] },
      { name: 'I2C_SDA', pins: [] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    ...overrides,
  };
}

test('Phase 1 Policy Engine: refuses registering prohibited tools, write:project, or non-readonly descriptors', () => {
  const baseSafe: ToolDescriptor = {
    name: 'custom_reader',
    description: 'Safe reader',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async () => ({ output: {} }),
  };

  assert.doesNotThrow(() => assertDescriptorSafe(baseSafe));

  for (const forbidden of ['shell', 'exec', 'approve', 'apply', 'ohmwatch_fix', 'ohmwatch_approve']) {
    assert.throws(
      () => new UnifiedToolRegistry([{ ...baseSafe, name: forbidden }]),
      /FORBIDDEN_TOOL/,
    );
  }

  assert.throws(
    () =>
      assertDescriptorSafe({
        ...baseSafe,
        readonlyProject: false as unknown as true,
      }),
    /POLICY_VIOLATION/,
  );

  assert.throws(
    () =>
      assertDescriptorSafe({
        ...baseSafe,
        permissions: ['write:project' as unknown as 'read:state'],
      }),
    /POLICY_VIOLATION/,
  );
});

test('Phase 1 Exposure Boundary: Agent vs MCP expose independent tool sets and block unauthorized tools', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-state-'));
  try {
    const store = new WorkflowStore(stateDir);

    const agentNames = AGENT_TOOL_DEFINITIONS.map((t) => t.name).sort();
    const mcpNames = MCP_TOOL_DEFINITIONS.map((t) => t.name).sort();

    assert.deepEqual(agentNames, [
      'explain',
      'get_plan',
      'plan_fix',
      'scan',
      'validate_findings',
      'verify',
    ]);
    assert.deepEqual(mcpNames, [
      'ohmwatch_doctor',
      'ohmwatch_explain',
      'ohmwatch_get_plan',
      'ohmwatch_plan_fix',
      'ohmwatch_report',
      'ohmwatch_scan',
      'ohmwatch_validate_findings',
      'ohmwatch_verify',
    ]);

    // Neither channel may expose shell / exec / approve / apply / fix
    for (const bad of ['shell', 'exec', 'approve', 'apply', 'fix', 'ohmwatch_fix', 'ohmwatch_approve', 'ohmwatch_apply']) {
      assert.ok(!agentNames.includes(bad));
      assert.ok(!mcpNames.includes(bad));
    }

    // Agent cannot invoke MCP-only tools (doctor / report)
    const agentDoctor = await dispatchWhitelistedTool('doctor', {}, { store });
    assert.equal(agentDoctor.ok, false);
    assert.equal(agentDoctor.rejected, true);
    assert.equal(agentDoctor.errorCode, 'EXPOSURE_DENIED');

    const agentReport = await dispatchWhitelistedTool('report', { runId: 'run_1' }, { store });
    assert.equal(agentReport.ok, false);
    assert.equal(agentReport.errorCode, 'EXPOSURE_DENIED');

    // Agent cannot call scan without projectPath (no live-session access for Agent)
    const agentLiveScan = await dispatchWhitelistedTool('scan', {}, { store });
    assert.equal(agentLiveScan.ok, false);
    assert.equal(agentLiveScan.errorCode, 'INVALID_ARGUMENTS');

    // Both channels block shell / exec / approve / apply with FORBIDDEN_TOOL
    for (const forbidden of ['shell', 'exec', 'approve', 'apply']) {
      const aRes = await dispatchWhitelistedTool(forbidden, {}, { store });
      assert.equal(aRes.ok, false);
      assert.equal(aRes.errorCode, 'FORBIDDEN_TOOL');

      const mRes = await dispatchMcpTool(forbidden, {}, { store });
      assert.equal(mRes.ok, false);
      assert.equal(mRes.error?.code, 'FORBIDDEN_TOOL');
    }

    // Legacy ohmwatch_fix returns MIGRATION_REQUIRED
    const legacyFix = await dispatchMcpTool('ohmwatch_fix', { projectPath: 'examples/case1' }, { store });
    assert.equal(legacyFix.ok, false);
    assert.equal(legacyFix.error?.code, 'MIGRATION_REQUIRED');

    // Every invocation (including rejections) is audited
    const auditLines = readFileSync(store.auditLogPath, 'utf-8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string; toolName?: string; status?: string });
    const toolEvents = auditLines.filter((e) => e.event === 'TOOL_INVOCATION');
    assert.ok(toolEvents.length >= 10);
    assert.ok(toolEvents.some((e) => e.toolName === 'doctor' && e.status === 'REJECTED'));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 MCP ohmwatch_validate_findings validates without rescanning and preserves ohmwatch_verify({ runId })', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-state-'));
  try {
    const store = new WorkflowStore(stateDir);
    let snapshotCalls = 0;
    const scan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => {
        snapshotCalls++;
        return makeSnapshot();
      },
    });
    assert.equal(snapshotCalls, 1);

    // Call ohmwatch_validate_findings via MCP handleMcpRequest
    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_validate_findings',
          arguments: {
            scanId: scan.scanId,
            findings: [
              {
                ruleId: 'AI-DECOUPLE',
                category: 'electrical',
                severity: 'high',
                title: 'U1 VDD 缺少 100nF 去耦电容',
                designators: ['U1'],
                nets: ['3V3'],
                evidence: 'U1.VDD 接 3V3 但未见去耦电容',
                suggestion: '添加 100nF 去耦电容',
              },
              {
                ruleId: 'AI-HALLUCINATED',
                category: 'electrical',
                severity: 'critical',
                title: 'Fake net connection',
                designators: ['U1'],
                nets: ['I2C_SDA'],
                evidence: 'U1 connected to I2C_SDA',
                suggestion: 'Check',
              },
            ],
          },
        },
      },
      '0.6.1',
      store,
      {
        snapshotProvider: async () => {
          snapshotCalls++;
          throw new Error('ohmwatch_validate_findings must NEVER trigger a rescan');
        },
      },
    );

    assert.equal(snapshotCalls, 1, 'validate_findings must not trigger rescan');
    const resultObj = (resp?.result as { isError?: boolean; content: Array<{ text: string }> });
    assert.ok(!resultObj.isError);
    const parsed = JSON.parse(resultObj.content[0].text) as {
      validatedCount: number;
      hallucinationDroppedCount: number;
      unrelatedNetDroppedCount: number;
      findings: Array<Record<string, unknown>>;
    };
    assert.equal(parsed.validatedCount, 1);
    assert.equal(parsed.hallucinationDroppedCount, 1);
    assert.equal(parsed.unrelatedNetDroppedCount, 1);
    assert.equal(parsed.findings[0].evidenceStatus, 'REVIEW_REQUIRED');
    assert.equal(parsed.findings[0].validationLevel, 'L3');
    assert.ok(Array.isArray(parsed.findings[0].anchors));
    assert.equal('confidence' in parsed.findings[0], false, 'must not emit uncalibrated numeric confidence');

    // Verify existing ohmwatch_verify({ runId }) contract is intact (unknown runId -> not found)
    const verifyResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'ohmwatch_verify', arguments: { runId: 'run_nonexistent' } },
      },
      '0.6.1',
      store,
    );
    const verifyRes = verifyResp?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(verifyRes.isError, true);
    assert.match(verifyRes.content[0].text, /Run not found/);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 MCP live-session regression: ohmwatch_scan without projectPath preserves live-session branch with coverage', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-live-'));
  try {
    const store = new WorkflowStore(stateDir);
    let collectedSessionId = '';

    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'ohmwatch_scan', arguments: {} },
      },
      '0.6.1',
      store,
      {
        listSessionsFn: async () => [
          {
            sessionId: 'sess_live_01',
            renderId: 1,
            status: 'alive',
            headless: false,
            origin: 'gui',
            path: null,
            title: 'Active Schematic',
          },
        ],
        collectLiveSnapshotFn: async (sid) => {
          collectedSessionId = sid;
          return makeSnapshot({ projectName: 'Live_Board' });
        },
      },
    );

    assert.equal(collectedSessionId, 'sess_live_01');
    const resObj = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!resObj.isError);
    const payload = JSON.parse(resObj.content[0].text) as {
      projectName: string;
      coverage: { unknownRailNets: string[] };
      findings: unknown[];
    };
    assert.equal(payload.projectName, 'Live_Board');
    assert.ok(Array.isArray(payload.coverage.unknownRailNets));
    assert.ok(Array.isArray(payload.findings));

    // Confirm MCP tools/list schema for ohmwatch_validate_findings is present and strict
    const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 21, method: 'tools/list' }, '0.6.1', store);
    const tools = (listResp?.result as { tools: Array<{ name: string; inputSchema: { additionalProperties: boolean } }> }).tools;
    const valTool = tools.find((t) => t.name === 'ohmwatch_validate_findings');
    assert.ok(valTool);
    assert.equal(valTool.inputSchema.additionalProperties, false);
    assert.equal(DEFAULT_TOOL_REGISTRY.listDescriptors().length, 8);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
