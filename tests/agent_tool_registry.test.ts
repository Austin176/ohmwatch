// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  AGENT_TOOL_DEFINITIONS,
  DEFAULT_TOOL_REGISTRY,
  dispatchMcpTool,
  dispatchWhitelistedTool,
  MCP_TOOL_DEFINITIONS,
  UnifiedToolRegistry,
} from '../src/agent/toolRegistry.ts';
import { assertDescriptorSafe, defaultToolErrorMapper, validateArgsAgainstSchema } from '../src/agent/policy.ts';
import { executeValidatedPlan } from '../src/agent/executor.ts';
import { buildTrustedPlanEnvelope, createExecutionPlan, type ExecutionPlan } from '../src/agent/planner.ts';
import type { ToolDescriptor } from '../src/agent/types.ts';
import { executeApplyFix } from '../src/application/applyFix.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import type { TypedLlmProvider } from '../src/llm/provider.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { recordHumanApproval, WorkflowStore } from '../src/security/approval.ts';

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
      'inspect_project',
      'plan_fix',
      'query_datasheet',
      'scan',
      'validate_findings',
      'verify',
    ]);
    assert.deepEqual(mcpNames, [
      'ohmwatch_compute_math',
      'ohmwatch_datasheet_gaps',
      'ohmwatch_design_brief',
      'ohmwatch_doctor',
      'ohmwatch_explain',
      'ohmwatch_export_visual',
      'ohmwatch_get_plan',
      'ohmwatch_investigation_brief',
      'ohmwatch_locate',
      'ohmwatch_plan_fix',
      'ohmwatch_policy_tool',
      'ohmwatch_query_circuit',
      'ohmwatch_report',
      'ohmwatch_scan',
      'ohmwatch_validate_datasheet_draft',
      'ohmwatch_validate_findings',
      'ohmwatch_verify',
      'ohmwatch_verify_candidates',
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

    // Agent cannot call scan without projectPath or trusted project authorization (P1-1: POLICY_VIOLATION)
    const agentLiveScan = await dispatchWhitelistedTool('scan', {}, { store });
    assert.equal(agentLiveScan.ok, false);
    assert.equal(agentLiveScan.rejected, true);
    assert.equal(agentLiveScan.errorCode, 'POLICY_VIOLATION');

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
      { allowedRoots: [projDir],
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
    assert.equal(DEFAULT_TOOL_REGISTRY.listDescriptors().length, 20);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 Round 2 Audit status classification: unauthorized -> REJECTED, execution exception -> ERROR, success -> OK', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1r2-audit-'));
  try {
    const store = new WorkflowStore(stateDir);

    // 1. Unauthorized tool call -> REJECTED
    const denied = await dispatchWhitelistedTool('shell', {}, { store });
    assert.equal(denied.ok, false);
    assert.equal(denied.rejected, true);

    // 2. Scan execution exception -> ERROR (not REJECTED)
    const projId = basename(projDir);
    const errored = await dispatchWhitelistedTool(
      'scan',
      { projectPath: projDir },
      {
        store,
        allowedRoots: [projDir],
        authorizedProjectId: projId,
        authorizedProjectPath: projDir,
        snapshotProvider: async () => {
          throw new Error('EDA_BACKEND_CRASH');
        },
      },
    );
    assert.equal(errored.ok, false);
    assert.equal(errored.rejected, false);
    assert.equal(errored.errorCode, 'EXECUTION_ERROR');

    // 3. Successful scan execution -> OK
    const succeeded = await dispatchWhitelistedTool(
      'scan',
      { projectPath: projDir },
      {
        store,
        allowedRoots: [projDir],
        authorizedProjectId: projId,
        authorizedProjectPath: projDir,
        snapshotProvider: async () => makeSnapshot(),
      },
    );
    assert.equal(succeeded.ok, true);
    assert.equal(succeeded.rejected, false);

    const events = readFileSync(store.auditLogPath, 'utf-8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string; toolName?: string; status?: string; errorCode?: string })
      .filter((e) => e.event === 'TOOL_INVOCATION');

    assert.equal(events.length, 3);
    assert.equal(events[0].toolName, 'shell');
    assert.equal(events[0].status, 'REJECTED');
    assert.equal(events[1].toolName, 'scan');
    assert.equal(events[1].status, 'ERROR');
    assert.equal(events[1].errorCode, 'EXECUTION_ERROR');
    assert.equal(events[2].toolName, 'scan');
    assert.equal(events[2].status, 'OK');
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 Round 2 Nested Schema validation: enforces array items, nested object fields, maxItems=32, and additionalProperties=false', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1r2-schema-'));
  try {
    const store = new WorkflowStore(stateDir);
    const scan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => makeSnapshot(),
    });

    const validItem = {
      ruleId: 'AI-DECOUPLE',
      category: 'electrical',
      severity: 'high',
      title: 'U1 VDD 缺少去耦电容',
      designators: ['U1'],
      nets: ['3V3'],
      evidence: 'U1.VDD 接 3V3 未见 100nF 电容',
      suggestion: '添加 100nF 去耦电容',
    };

    // 1. findings element is a string -> rejected
    const r1 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: ['not-an-object'] },
      { store },
    );
    assert.equal(r1.ok, false);
    assert.equal(r1.rejected, true);
    assert.equal(r1.error?.code, 'INVALID_ARGUMENTS');

    // 2. designators element is a number -> rejected
    const r2 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...validItem, designators: [123] }] },
      { store },
    );
    assert.equal(r2.ok, false);
    assert.equal(r2.error?.code, 'INVALID_ARGUMENTS');

    // 3. missing required field (evidence) -> rejected
    const { evidence: _omitted, ...missingEvidence } = validItem;
    const r3 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [missingEvidence] },
      { store },
    );
    assert.equal(r3.ok, false);
    assert.equal(r3.error?.code, 'INVALID_ARGUMENTS');

    // 4. extra field present on finding object -> rejected
    const r4 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...validItem, unexpectedField: 'boom' }] },
      { store },
    );
    assert.equal(r4.ok, false);
    assert.equal(r4.error?.code, 'INVALID_ARGUMENTS');

    // 5. exceeding 32 findings -> rejected with explicit maxItems error
    const tooMany = Array.from({ length: 33 }, (_, i) => ({ ...validItem, title: `Item ${i}` }));
    const r5 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: tooMany },
      { store },
    );
    assert.equal(r5.ok, false);
    assert.equal(r5.error?.code, 'INVALID_ARGUMENTS');
    assert.match(r5.error?.message || '', /32/);

    // 6. valid findings -> passes cleanly
    const r6 = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [validItem] },
      { store, allowedRoots: [projDir] },
    );
    assert.equal(r6.ok, true);
    assert.equal(r6.rejected, false);
    assert.equal((r6.output as { validatedCount: number }).validatedCount, 1);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 Round 2 Registry integrity: blocks duplicate/cross-entrypoint names, freezes descriptors, and seals DEFAULT_TOOL_REGISTRY', async () => {
  const makeSafe = (overrides: Partial<ToolDescriptor> = {}): ToolDescriptor => ({
    name: 'alpha',
    agentName: 'alpha',
    mcpName: 'ohmwatch_alpha',
    description: 'Safe test tool',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async () => ({ output: { from: 'original' } }),
    ...overrides,
  });

  const reg = new UnifiedToolRegistry();
  const mutableDesc = makeSafe();
  reg.register(mutableDesc);

  // Duplicate canonical name
  assert.throws(
    () => reg.register(makeSafe({ name: 'alpha', agentName: 'alpha2', mcpName: 'ohmwatch_alpha2' })),
    /DUPLICATE_TOOL_NAME/,
  );

  // Duplicate agentName
  assert.throws(
    () => reg.register(makeSafe({ name: 'beta', agentName: 'alpha', mcpName: 'ohmwatch_beta' })),
    /DUPLICATE_TOOL_NAME/,
  );

  // Duplicate mcpName
  assert.throws(
    () => reg.register(makeSafe({ name: 'gamma', agentName: 'gamma', mcpName: 'ohmwatch_alpha' })),
    /DUPLICATE_TOOL_NAME/,
  );

  // Cross-entrypoint conflict (new tool's agentName collides with existing tool's mcpName)
  assert.throws(
    () => reg.register(makeSafe({ name: 'delta', agentName: 'ohmwatch_alpha', mcpName: 'ohmwatch_delta' })),
    /CROSS_ENTRYPOINT_CONFLICT/,
  );

  // Post-registration mutation of caller's descriptor/permissions/schema/handler must NOT affect registry
  (mutableDesc.permissions as string[]).push('write:project');
  (mutableDesc.inputSchema as { additionalProperties: boolean }).additionalProperties = true;
  mutableDesc.executionHandler = async () => ({ output: { from: 'tampered' } });

  const stored = reg.listDescriptors()[0];
  assert.deepEqual(stored.permissions, ['read:state']);
  assert.equal(stored.inputSchema.additionalProperties, false);
  assert.throws(() => {
    (stored.permissions as string[]).push('write:project');
  }, TypeError);

  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1r2-reg-'));
  try {
    const store = new WorkflowStore(stateDir);
    const res = await reg.dispatch('agent', 'alpha', { id: '1' }, { store });
    assert.equal(res.ok, true);
    assert.deepEqual(res.output, { from: 'original' });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

  // DEFAULT_TOOL_REGISTRY is sealed so dynamic registration cannot desync exported tool definitions
  assert.equal(DEFAULT_TOOL_REGISTRY.isSealed(), true);
  assert.throws(() => DEFAULT_TOOL_REGISTRY.register(makeSafe({ name: 'late_tool', agentName: 'late_tool', mcpName: 'ohmwatch_late_tool' })), /REGISTRY_SEALED/);
});

test('Phase 1 Round 3 Schema Hardening: minItems, strict enum, additionalProperties=false without properties, and Object.hasOwn required', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1r3-schema-'));
  try {
    const store = new WorkflowStore(stateDir);
    const scan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => makeSnapshot(),
    });

    const baseValid = {
      ruleId: 'AI-DECOUPLE',
      category: 'electrical',
      severity: 'high',
      title: 'U1 VDD 缺少去耦电容',
      designators: ['U1'],
      nets: ['3V3'],
      evidence: 'U1.VDD 接 3V3 未见 100nF 电容',
      suggestion: '添加 100nF 去耦电容',
    };

    // Task 1: minItems
    // findings=[] allowed (minItems=0)
    const emptyFindings = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [] },
      { store, allowedRoots: [projDir] },
    );
    assert.equal(emptyFindings.ok, true);
    assert.equal((emptyFindings.output as { validatedCount: number }).validatedCount, 0);

    // designators=[] rejected (minItems=1)
    const emptyDes = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, designators: [] }] },
      { store },
    );
    assert.equal(emptyDes.ok, false);
    assert.equal(emptyDes.error?.code, 'INVALID_ARGUMENTS');
    assert.match(emptyDes.error?.message || '', /at least 1/);

    // designators with blank string rejected
    const blankDes = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, designators: ['   '] }] },
      { store },
    );
    assert.equal(blankDes.ok, false);
    assert.equal(blankDes.error?.code, 'INVALID_ARGUMENTS');

    // nets with blank string rejected
    const blankNet = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, nets: [''] }] },
      { store },
    );
    assert.equal(blankNet.ok, false);
    assert.equal(blankNet.error?.code, 'INVALID_ARGUMENTS');

    // Task 2: Strict enum (exact case match)
    const sevPass = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, severity: 'high' }] },
      { store, allowedRoots: [projDir] },
    );
    assert.equal(sevPass.ok, true);

    const sevUpperFail = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, severity: 'HIGH' }] },
      { store },
    );
    assert.equal(sevUpperFail.ok, false);
    assert.equal(sevUpperFail.error?.code, 'INVALID_ARGUMENTS');

    const catPass = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, category: 'electrical' }] },
      { store, allowedRoots: [projDir] },
    );
    assert.equal(catPass.ok, true);

    const catUpperFail = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [{ ...baseValid, category: 'ELECTRICAL' }] },
      { store },
    );
    assert.equal(catUpperFail.ok, false);
    assert.equal(catUpperFail.error?.code, 'INVALID_ARGUMENTS');

    // Task 3: Nested object hardening
    // 3a. Object schema with additionalProperties=false and NO `properties` rejects any extra key, accepts {}
    const strictEmptyObjSchema = {
      type: 'object' as const,
      properties: {
        meta: {
          type: 'object' as const,
          additionalProperties: false,
        },
      },
      required: ['meta'],
      additionalProperties: false as const,
    };
    assert.equal(validateArgsAgainstSchema({ meta: {} }, strictEmptyObjSchema, 'test_tool').allowed, true);
    const extraOnEmptyObj = validateArgsAgainstSchema({ meta: { sneak: 'bad' } }, strictEmptyObjSchema, 'test_tool');
    assert.equal(extraOnEmptyObj.allowed, false);
    assert.equal(extraOnEmptyObj.code, 'INVALID_ARGUMENTS');

    // 3b. Prototype-inherited properties MUST NOT satisfy `required` (Object.hasOwn)
    const protoFinding = Object.create({ title: 'inherited_title', evidence: 'inherited_evidence', designators: ['U1'] });
    const protoRes = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      { scanId: scan.scanId, findings: [protoFinding] },
      { store },
    );
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.error?.code, 'INVALID_ARGUMENTS');

    // 3c. Valid nested object (`document`) passes cleanly
    const nestedValid = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      {
        scanId: scan.scanId,
        findings: [
          {
            ...baseValid,
            document: { partNumber: 'STM32F103C8T6', section: '§5.3.1' },
          },
        ],
      },
      { store, allowedRoots: [projDir] },
    );
    assert.equal(nestedValid.ok, true);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Phase 1 Final Contract Check: real controlled datasheet ref achieves L4 with anchors.document, fabricated section stays L3, REVIEW_REQUIRED preserved', async () => {
  const projDir = makeTempProjectDir();
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-final-l4-'));
  try {
    const store = new WorkflowStore(stateDir);
    const scan = await executeScan({
      projectPath: projDir,
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => makeSnapshot(),
    });

    const realSectionRef = 'ST AN2586 §4.1 Boot Configuration (BOOT0)';
    const l4Res = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      {
        scanId: scan.scanId,
        findings: [
          {
            ruleId: 'AI-BOOT0-CHECK',
            category: 'electrical',
            severity: 'high',
            title: 'STM32F103 启动配置核查',
            designators: ['U1'],
            nets: ['3V3'],
            evidence: 'U1 为 STM32F103C8T6，需核查上电 BOOT0 锁存配置',
            suggestion: '确认 BOOT0 通过 10kΩ 下拉至 GND',
            document: {
              partNumber: 'STM32F103C8T6',
              revision: 'Rev 10',
              url: 'https://www.st.com/resource/en/application_note/an2586.pdf',
              section: realSectionRef,
              parameter: 'BOOT0',
            },
          },
        ],
      },
      { store, allowedRoots: [projDir] },
    );

    assert.equal(l4Res.ok, true);
    const l4Out = l4Res.output as {
      validatedCount: number;
      findings: Array<{
        validationLevel: string;
        evidenceStatus: string;
        severity: string;
        anchors: Array<{
          componentId: string;
          designator: string;
          document?: { partNumber: string; revision: string; url: string; section: string; parameter: string };
        }>;
      }>;
    };
    assert.equal(l4Out.validatedCount, 1);
    const l4Finding = l4Out.findings[0];
    assert.equal(l4Finding.validationLevel, 'L4');
    assert.equal(l4Finding.evidenceStatus, 'REVIEW_REQUIRED');
    assert.equal(l4Finding.severity, 'medium');
    assert.equal(l4Finding.anchors.length, 1);
    assert.equal(l4Finding.anchors[0].componentId, 'u1');
    assert.equal(l4Finding.anchors[0].designator, 'U1');
    assert.deepEqual(l4Finding.anchors[0].document, {
      partNumber: 'STM32F103C8T6',
      revision: 'Rev 10',
      url: 'https://www.st.com/resource/en/application_note/an2586.pdf',
      section: realSectionRef,
      parameter: 'BOOT0',
    });

    // Fabricated / non-existent section MUST NOT receive L4 and MUST omit anchors.document
    const fabricatedRes = await dispatchMcpTool(
      'ohmwatch_validate_findings',
      {
        scanId: scan.scanId,
        findings: [
          {
            ruleId: 'AI-BOOT0-FAKE-DOC',
            category: 'electrical',
            severity: 'high',
            title: 'STM32F103 虚构手册章节引用',
            designators: ['U1'],
            nets: ['3V3'],
            evidence: '引用不存在的手册章节',
            suggestion: '核查原厂手册',
            document: {
              partNumber: 'STM32F103C8T6',
              section: '§99.9 Fabricated Non-Existent Section',
            },
          },
        ],
      },
      { store, allowedRoots: [projDir] },
    );

    assert.equal(fabricatedRes.ok, true);
    const fabOut = fabricatedRes.output as typeof l4Out;
    assert.equal(fabOut.validatedCount, 1);
    const fabFinding = fabOut.findings[0];
    assert.equal(fabFinding.validationLevel, 'L3');
    assert.equal(fabFinding.evidenceStatus, 'REVIEW_REQUIRED');
    assert.equal(fabFinding.anchors[0].document, undefined);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

function makeC2A0ProjectFixture(baseRoot: string, relDir: string): string {
  const dir = join(baseRoot, relDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.eprj3'), JSON.stringify({ name: basename(dir), relDir }), 'utf-8');
  return dir;
}

function makeC2A0Snapshot(projectName: string, assigned = false): ProjectSnapshot {
  return {
    projectName,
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
      {
        uniqueId: 'u_unann',
        designator: assigned ? 'U2' : 'U?',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: '3V3' },
        ],
      },
    ],
    nets: [
      {
        name: '3V3',
        pins: [
          { uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' },
          { uniqueId: 'u_unann', designator: assigned ? 'U2' : 'U?', pinNumber: '2', pinName: 'VOUT' },
        ],
      },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' },
          { uniqueId: 'u_unann', designator: assigned ? 'U2' : 'U?', pinNumber: '1', pinName: 'GND' },
        ],
      },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}

async function createPersistedProjectArtifacts(params: {
  root: string;
  relDir: string;
  store: WorkflowStore;
}) {
  const projDir = makeC2A0ProjectFixture(params.root, params.relDir);
  const projectId = basename(projDir);
  const scan = await executeScan({
    projectPath: projDir,
    store: params.store,
    allowedRoots: [params.root],
    snapshotProvider: async () => makeC2A0Snapshot(projectId, false),
  });
  assert.ok(scan.findings.length >= 1, 'Fixture scan must produce at least one deterministic finding');
  const plan = await executePlanFix({ scanId: scan.scanId, store: params.store });
  recordHumanApproval(params.store, {
    plan,
    actorId: 'auditor-c2a0',
    sessionId: `sess-${projectId}`,
    decision: 'APPROVED',
  });
  const wsRoot = join(params.root, 'ws-isolated', projectId);
  mkdirSync(wsRoot, { recursive: true });
  const run = await executeApplyFix({
    planId: plan.planId,
    store: params.store,
    allowedRoots: [params.root],
    workspaceRootDir: wsRoot,
    snapshotProvider: async () => makeC2A0Snapshot(projectId, true),
    executor: async () => ({
      appliedIds: plan.operations.map((op) => op.id),
    }),
  });
  return {
    projDir,
    projectId,
    scan,
    findingId: scan.findings[0].findingId,
    plan,
    run,
  };
}

test('C2-A0-01 & C2-A0-02: explain succeeds for authorized same-project scan and rejects cross-project scan with POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-explain-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });
    const projB = await createPersistedProjectArtifacts({ root, relDir: 'proj-b', store });

    // C2-A0-01: same project succeeds
    const okRes = await dispatchWhitelistedTool(
      'explain',
      { scanId: projA.scan.scanId, findingId: projA.findingId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.rejected, false);
    assert.equal((okRes.output as { findingId: string }).findingId, projA.findingId);

    // C2-A0-02: cross project rejected
    const crossRes = await dispatchWhitelistedTool(
      'explain',
      { scanId: projB.scan.scanId, findingId: projB.findingId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.rejected, true);
    assert.equal(crossRes.errorCode, 'POLICY_VIOLATION');

    const auditEvents = readFileSync(store.auditLogPath, 'utf-8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(
      auditEvents.some(
        (e) =>
          e.event === 'TOOL_INVOCATION' &&
          e.channel === 'agent' &&
          e.toolName === 'explain' &&
          e.status === 'REJECTED' &&
          e.errorCode === 'POLICY_VIOLATION',
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-03 & C2-A0-04: get_plan succeeds for authorized same-project plan and rejects cross-project plan with POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-getplan-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });
    const projB = await createPersistedProjectArtifacts({ root, relDir: 'proj-b', store });

    // C2-A0-03: same project succeeds
    const okRes = await dispatchWhitelistedTool(
      'get_plan',
      { planId: projA.plan.planId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.rejected, false);
    assert.equal((okRes.output as { plan: { planId: string } }).plan.planId, projA.plan.planId);

    // C2-A0-04: cross project rejected
    const crossRes = await dispatchWhitelistedTool(
      'get_plan',
      { planId: projB.plan.planId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.rejected, true);
    assert.equal(crossRes.errorCode, 'POLICY_VIOLATION');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-05 & C2-A0-06: verify succeeds for authorized same-project run and rejects cross-project run with POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-verify-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });
    const projB = await createPersistedProjectArtifacts({ root, relDir: 'proj-b', store });

    // C2-A0-05: same project succeeds
    const okRes = await dispatchWhitelistedTool(
      'verify',
      { runId: projA.run.runId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.rejected, false);
    assert.equal((okRes.output as { runId: string }).runId, projA.run.runId);

    // C2-A0-06: cross project rejected
    const crossRes = await dispatchWhitelistedTool(
      'verify',
      { runId: projB.run.runId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.rejected, true);
    assert.equal(crossRes.errorCode, 'POLICY_VIOLATION');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-07 & C2-A0-08: validate_findings succeeds for authorized same-project scan (without mutating persisted findings) and rejects cross-project scan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-valfind-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });
    const projB = await createPersistedProjectArtifacts({ root, relDir: 'proj-b', store });
    const beforeFindingCount = store.getScan(projA.scan.scanId)!.findings.length;

    const candidateFindings = [
      {
        ruleId: 'AI-DECOUPLE',
        category: 'electrical',
        severity: 'high',
        title: 'U1 VDD 缺少去耦电容',
        designators: ['U1'],
        nets: ['3V3'],
        evidence: 'U1.VDD 接 3V3',
        suggestion: '添加 100nF 去耦电容',
      },
    ];

    // C2-A0-07: same project succeeds and never writes candidate findings into persisted ScanRecord.findings
    const okRes = await dispatchWhitelistedTool(
      'validate_findings',
      { scanId: projA.scan.scanId, findings: candidateFindings },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.rejected, false);
    assert.equal((okRes.output as { validatedCount: number }).validatedCount, 1);
    assert.equal(
      store.getScan(projA.scan.scanId)!.findings.length,
      beforeFindingCount,
      'validate_findings must never write AI candidate findings into official ScanRecord findings',
    );

    // C2-A0-08: cross project rejected
    const crossRes = await dispatchWhitelistedTool(
      'validate_findings',
      { scanId: projB.scan.scanId, findings: candidateFindings },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      },
    );
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.rejected, true);
    assert.equal(crossRes.errorCode, 'POLICY_VIOLATION');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-09 & C2-A0-10: missing authorizedProjectId or missing/invalid authorizedProjectPath fails closed BEFORE reading store on all 4 legacy tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-noauth-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });

    let storeReads = 0;
    const origGetScan = store.getScan.bind(store);
    const origGetPlan = store.getPlan.bind(store);
    const origGetRun = store.getRun.bind(store);
    store.getScan = (id: string) => {
      storeReads++;
      return origGetScan(id);
    };
    store.getPlan = (id: string) => {
      storeReads++;
      return origGetPlan(id);
    };
    store.getRun = (id: string) => {
      storeReads++;
      return origGetRun(id);
    };

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'explain', args: { scanId: projA.scan.scanId, findingId: projA.findingId } },
      { name: 'get_plan', args: { planId: projA.plan.planId } },
      { name: 'verify', args: { runId: projA.run.runId } },
      {
        name: 'validate_findings',
        args: {
          scanId: projA.scan.scanId,
          findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
        },
      },
    ];

    // C2-A0-09: missing authorizedProjectId
    for (const c of calls) {
      const res = await dispatchWhitelistedTool(c.name, c.args, {
        store,
        allowedRoots: [root],
        authorizedProjectPath: projA.projDir,
      });
      assert.equal(res.ok, false, `${c.name} must fail when authorizedProjectId is missing`);
      assert.equal(res.rejected, true);
      assert.equal(res.errorCode, 'POLICY_VIOLATION');
    }

    // C2-A0-10: missing or whitespace-only authorizedProjectPath
    for (const c of calls) {
      const resMissing = await dispatchWhitelistedTool(c.name, c.args, {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
      });
      assert.equal(resMissing.ok, false, `${c.name} must fail when authorizedProjectPath is missing`);
      assert.equal(resMissing.rejected, true);
      assert.equal(resMissing.errorCode, 'POLICY_VIOLATION');

      const resBlank = await dispatchWhitelistedTool(c.name, c.args, {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: '   ',
      });
      assert.equal(resBlank.ok, false, `${c.name} must fail when authorizedProjectPath is blank`);
      assert.equal(resBlank.rejected, true);
      assert.equal(resBlank.errorCode, 'POLICY_VIOLATION');
    }

    assert.equal(storeReads, 0, 'Policy Engine must fail closed BEFORE any WorkflowStore data is read');

    // Invalid (non-existent) authorizedProjectPath also fails closed BEFORE any store read
    for (const c of calls) {
      const resInvalid = await dispatchWhitelistedTool(c.name, c.args, {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: join(root, 'does-not-exist-proj'),
      });
      assert.equal(resInvalid.ok, false, `${c.name} must fail when authorizedProjectPath is invalid`);
      assert.equal(resInvalid.rejected, true);
      assert.equal(resInvalid.errorCode, 'POLICY_VIOLATION');
    }
    assert.equal(storeReads, 0, 'Handler pre-check must reject invalid authorizedProjectPath before reading store');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-11: same-basename directory collision (team-a/shared-board vs team-b/shared-board) is rejected on all 4 legacy tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-collision-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const teamA = await createPersistedProjectArtifacts({ root, relDir: join('team-a', 'shared-board'), store });
    const teamB = await createPersistedProjectArtifacts({ root, relDir: join('team-b', 'shared-board'), store });
    assert.equal(teamA.projectId, 'shared-board');
    assert.equal(teamB.projectId, 'shared-board');
    assert.notEqual(teamA.projDir, teamB.projDir);

    const authA = {
      store,
      allowedRoots: [root],
      authorizedProjectId: teamA.projectId,
      authorizedProjectPath: teamA.projDir,
    };

    const crossCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'explain', args: { scanId: teamB.scan.scanId, findingId: teamB.findingId } },
      { name: 'get_plan', args: { planId: teamB.plan.planId } },
      { name: 'verify', args: { runId: teamB.run.runId } },
      {
        name: 'validate_findings',
        args: {
          scanId: teamB.scan.scanId,
          findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
        },
      },
    ];

    for (const c of crossCalls) {
      const res = await dispatchWhitelistedTool(c.name, c.args, authA);
      assert.equal(res.ok, false, `${c.name} must reject same-basename sibling directory collision`);
      assert.equal(res.rejected, true);
      assert.equal(res.errorCode, 'POLICY_VIOLATION');
    }

    // Legitimate same-directory access continues to succeed
    assert.equal(
      (await dispatchWhitelistedTool('explain', { scanId: teamA.scan.scanId, findingId: teamA.findingId }, authA)).ok,
      true,
    );
    assert.equal((await dispatchWhitelistedTool('get_plan', { planId: teamA.plan.planId }, authA)).ok, true);
    assert.equal((await dispatchWhitelistedTool('verify', { runId: teamA.run.runId }, authA)).ok, true);
    assert.equal(
      (
        await dispatchWhitelistedTool(
          'validate_findings',
          {
            scanId: teamA.scan.scanId,
            findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
          },
          authA,
        )
      ).ok,
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-12: Agent channel cannot bypass authorization by injecting extra project/path parameters in tool arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-bypass-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });
    const projB = await createPersistedProjectArtifacts({ root, relDir: 'proj-b', store });

    const spoofedPayloads: Array<{ name: string; args: Record<string, unknown> }> = [
      {
        name: 'explain',
        args: {
          scanId: projB.scan.scanId,
          findingId: projB.findingId,
          authorizedProjectId: projB.projectId,
          authorizedProjectPath: projB.projDir,
        },
      },
      {
        name: 'get_plan',
        args: {
          planId: projB.plan.planId,
          projectPath: projB.projDir,
          expectedProjectId: projB.projectId,
        },
      },
      {
        name: 'verify',
        args: {
          runId: projB.run.runId,
          authorizedProjectPath: projB.projDir,
        },
      },
      {
        name: 'validate_findings',
        args: {
          scanId: projB.scan.scanId,
          findings: [{ title: 'Check', evidence: 'U1 VDD', designators: ['U1'] }],
          authorizedProjectId: projB.projectId,
          authorizedProjectPath: projB.projDir,
        },
      },
    ];

    // 1) Without trusted context -> rejected as POLICY_VIOLATION even if args forge auth fields
    for (const p of spoofedPayloads) {
      const noCtxRes = await dispatchWhitelistedTool(p.name, p.args, { store, allowedRoots: [root] });
      assert.equal(noCtxRes.ok, false);
      assert.equal(noCtxRes.rejected, true);
      assert.equal(noCtxRes.errorCode, 'POLICY_VIOLATION');
    }

    // 2) With Project A trusted context -> extra forged args rejected strictly by schema (additionalProperties: false)
    for (const p of spoofedPayloads) {
      const withACtxRes = await dispatchWhitelistedTool(p.name, p.args, {
        store,
        allowedRoots: [root],
        authorizedProjectId: projA.projectId,
        authorizedProjectPath: projA.projDir,
      });
      assert.equal(withACtxRes.ok, false);
      assert.equal(withACtxRes.rejected, true);
      assert.equal(withACtxRes.errorCode, 'INVALID_ARGUMENTS');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-13: MCP channel preserves existing compatibility for ohmwatch_explain, ohmwatch_get_plan, ohmwatch_verify, and ohmwatch_validate_findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-mcp-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-mcp', store });

    // None of these MCP invocations supply Agent authorizedProjectId / authorizedProjectPath
    const mcpExplain = await dispatchMcpTool(
      'ohmwatch_explain',
      { scanId: projA.scan.scanId, findingId: projA.findingId },
      { store, allowedRoots: [root] },
    );
    assert.equal(mcpExplain.ok, true);
    assert.equal(mcpExplain.rejected, false);

    const mcpGetPlan = await dispatchMcpTool('ohmwatch_get_plan', { planId: projA.plan.planId }, { store, allowedRoots: [root] });
    assert.equal(mcpGetPlan.ok, true);
    assert.equal(mcpGetPlan.rejected, false);

    const mcpVerify = await dispatchMcpTool('ohmwatch_verify', { runId: projA.run.runId }, { store, allowedRoots: [root] });
    assert.equal(mcpVerify.ok, true);
    assert.equal(mcpVerify.rejected, false);

    const mcpValidate = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'ohmwatch_validate_findings',
          arguments: {
            scanId: projA.scan.scanId,
            findings: [
              {
                title: 'U1 VDD check',
                evidence: 'U1 VDD on 3V3',
                designators: ['U1'],
                nets: ['3V3'],
              },
            ],
          },
        },
      },
      '0.6.1',
      store, { allowedRoots: [root] },
    );
    const valRes = mcpValidate?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!valRes.isError);
    assert.equal((JSON.parse(valRes.content[0].text) as { validatedCount: number }).validatedCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-19 & C2-A0-20: optional validate_findings and forged non-baseline llm_analysis remain blocked in preflight with zero tool or provider calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-exec-'));
  try {
    const projDir = makeC2A0ProjectFixture(root, 'proj-exec');
    const store = new WorkflowStore(join(root, 'state'));
    let snapshotCalls = 0;
    let providerCalls = 0;

    const fakeProvider: TypedLlmProvider = {
      id: 'c2a0-never-called',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        providerCalls++;
        throw new Error('LLM provider must never be invoked when plan is rejected');
      },
    };

    // C2-A0-19: Optional validate_findings tool step (non-baseline) is blocked before any tool runs
    const task19 = '检查电路并验证候选问题';
    const env19 = buildTrustedPlanEnvelope({ task: task19, projectPath: projDir, enableAiReview: false });
    const basePlan19 = await createExecutionPlan({ task: task19, projectPath: projDir, enableAiReview: false });
    const reportStep = basePlan19.steps[basePlan19.steps.length - 1];
    const planWithValidate: ExecutionPlan = {
      ...basePlan19,
      steps: [
        ...basePlan19.steps.slice(0, -1),
        {
          stepId: 'opt_validate',
          title: 'Optional validate_findings',
          goal: 'Attempt to schedule optional validate_findings outside locked baseline',
          kind: 'tool',
          toolName: 'validate_findings',
          allowedTools: ['validate_findings'],
          argsTemplate: { scanId: '$context.scanId', findings: [] },
          dependsOn: ['step_inspect'],
          condition: { type: 'has_scan_id' },
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...reportStep,
          dependsOn: [...reportStep.dependsOn, 'opt_validate'],
        },
      ],
    };

    const res19 = await executeValidatedPlan({
      plan: planWithValidate,
      envelope: env19,
      store,
      allowedRoots: [root],
      provider: fakeProvider,
      snapshotProvider: async () => {
        snapshotCalls++;
        return makeC2A0Snapshot('proj-exec', false);
      },
    });
    assert.equal(res19.state, 'REJECTED');
    assert.equal(res19.completeness, 'SECURITY_HALTED');
    assert.equal(res19.errorCode, 'OPTIONAL_TOOL_NOT_ALLOWED');
    assert.equal(snapshotCalls, 0, 'No tool may execute when optional validate_findings is present');
    assert.equal(providerCalls, 0);

    // C2-A0-20: Forged / non-baseline llm_analysis step remains blocked by Planner + Executor dual-layer preflight
    const planWithForgedLlm: ExecutionPlan = {
      ...basePlan19,
      steps: [
        ...basePlan19.steps.slice(0, -1),
        {
          stepId: 'opt_llm_analysis',
          title: 'Forged optional llm_analysis',
          goal: 'Attempt to smuggle non-baseline llm_analysis',
          kind: 'llm_analysis',
          allowedTools: [],
          dependsOn: ['step_inspect'],
          condition: { type: 'has_scan_id' },
          status: 'PENDING',
          retrySafety: 'SAFE',
          idempotent: true,
          locked: false,
          origin: 'llm_optional',
        },
        {
          ...reportStep,
          dependsOn: [...reportStep.dependsOn, 'opt_llm_analysis'],
        },
      ],
    };

    const res20 = await executeValidatedPlan({
      plan: planWithForgedLlm,
      envelope: env19,
      store,
      allowedRoots: [root],
      provider: fakeProvider,
      snapshotProvider: async () => {
        snapshotCalls++;
        return makeC2A0Snapshot('proj-exec', false);
      },
    });
    assert.equal(res20.state, 'REJECTED');
    assert.equal(res20.completeness, 'SECURITY_HALTED');
    assert.equal(snapshotCalls, 0, 'No tool may execute when forged llm_analysis is blocked');
    assert.equal(providerCalls, 0, 'LLM provider must never be called');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-R1-02: non-string authorizedProjectId (number) fails closed with POLICY_VIOLATION, no TypeError, and zero store reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-r1-02-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });

    let storeReads = 0;
    const origGetScan = store.getScan.bind(store);
    const origGetPlan = store.getPlan.bind(store);
    const origGetRun = store.getRun.bind(store);
    store.getScan = (id: string) => {
      storeReads++;
      return origGetScan(id);
    };
    store.getPlan = (id: string) => {
      storeReads++;
      return origGetPlan(id);
    };
    store.getRun = (id: string) => {
      storeReads++;
      return origGetRun(id);
    };

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'explain', args: { scanId: projA.scan.scanId, findingId: projA.findingId } },
      { name: 'get_plan', args: { planId: projA.plan.planId } },
      { name: 'verify', args: { runId: projA.run.runId } },
      {
        name: 'validate_findings',
        args: {
          scanId: projA.scan.scanId,
          findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
        },
      },
      { name: 'scan', args: { projectPath: projA.projDir } },
    ];

    for (const c of calls) {
      const res = await dispatchWhitelistedTool(c.name, c.args, {
        store,
        allowedRoots: [root],
        authorizedProjectId: 12345 as unknown as string,
        authorizedProjectPath: projA.projDir,
      });
      assert.equal(res.ok, false, `${c.name} must reject numeric authorizedProjectId`);
      assert.equal(res.rejected, true);
      assert.equal(res.errorCode, 'POLICY_VIOLATION');
    }

    assert.equal(storeReads, 0, 'Malformed authorizedProjectId must fail closed before reading WorkflowStore');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-R1-03: non-string authorizedProjectPath (object / array) fails closed with POLICY_VIOLATION, no TypeError, and zero store reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-r1-03-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });

    let storeReads = 0;
    const origGetScan = store.getScan.bind(store);
    const origGetPlan = store.getPlan.bind(store);
    const origGetRun = store.getRun.bind(store);
    store.getScan = (id: string) => {
      storeReads++;
      return origGetScan(id);
    };
    store.getPlan = (id: string) => {
      storeReads++;
      return origGetPlan(id);
    };
    store.getRun = (id: string) => {
      storeReads++;
      return origGetRun(id);
    };

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'explain', args: { scanId: projA.scan.scanId, findingId: projA.findingId } },
      { name: 'get_plan', args: { planId: projA.plan.planId } },
      { name: 'verify', args: { runId: projA.run.runId } },
      {
        name: 'validate_findings',
        args: {
          scanId: projA.scan.scanId,
          findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
        },
      },
      { name: 'scan', args: { projectPath: projA.projDir } },
    ];

    const malformedPaths: unknown[] = [{ toString: 'malicious' }, [projA.projDir]];
    for (const badPath of malformedPaths) {
      for (const c of calls) {
        const res = await dispatchWhitelistedTool(c.name, c.args, {
          store,
          allowedRoots: [root],
          authorizedProjectId: projA.projectId,
          authorizedProjectPath: badPath as unknown as string,
        });
        assert.equal(res.ok, false, `${c.name} must reject non-string authorizedProjectPath`);
        assert.equal(res.rejected, true);
        assert.equal(res.errorCode, 'POLICY_VIOLATION');
      }
    }

    assert.equal(storeReads, 0, 'Malformed authorizedProjectPath must fail closed before reading WorkflowStore');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0-R1-04: malformed non-string authorizedProjectId AND authorizedProjectPath fail closed without entering executionHandler or reading WorkflowStore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-r1-04-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    const projA = await createPersistedProjectArtifacts({ root, relDir: 'proj-a', store });

    let storeReads = 0;
    const origGetScan = store.getScan.bind(store);
    const origGetPlan = store.getPlan.bind(store);
    const origGetRun = store.getRun.bind(store);
    store.getScan = (id: string) => {
      storeReads++;
      return origGetScan(id);
    };
    store.getPlan = (id: string) => {
      storeReads++;
      return origGetPlan(id);
    };
    store.getRun = (id: string) => {
      storeReads++;
      return origGetRun(id);
    };

    // 1) Verify executionHandler is NEVER entered via a spy UnifiedToolRegistry descriptor for `explain`
    let handlerCalls = 0;
    const spyRegistry = new UnifiedToolRegistry([
      {
        name: 'explain',
        agentName: 'explain',
        mcpName: 'ohmwatch_explain',
        description: 'Spy explain descriptor',
        inputSchema: {
          type: 'object',
          properties: {
            scanId: { type: 'string' },
            findingId: { type: 'string' },
          },
          required: ['scanId', 'findingId'],
          additionalProperties: false,
        },
        permissions: ['read:state'],
        exposure: 'both',
        readonlyProject: true,
        errorMapping: defaultToolErrorMapper,
        executionHandler: async () => {
          handlerCalls++;
          return { output: { leaked: true } };
        },
      },
    ]);

    const spyRes = await spyRegistry.dispatch(
      'agent',
      'explain',
      { scanId: projA.scan.scanId, findingId: projA.findingId },
      {
        store,
        allowedRoots: [root],
        authorizedProjectId: 999 as unknown as string,
        authorizedProjectPath: { toString: 'malicious' } as unknown as string,
      },
    );
    assert.equal(spyRes.ok, false);
    assert.equal(spyRes.rejected, true);
    assert.equal(spyRes.error?.code, 'POLICY_VIOLATION');
    assert.equal(handlerCalls, 0, 'Policy Engine must block before entering executionHandler');

    // 2) Verify all 4 legacy tools + scan on DEFAULT_TOOL_REGISTRY with paired malformed auth fields
    const malformedPairs: Array<{ id: unknown; path: unknown }> = [
      { id: 42, path: { path: projA.projDir } },
      { id: null, path: [projA.projDir] },
      { id: { toString: 'malicious' }, path: 789 },
    ];
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'explain', args: { scanId: projA.scan.scanId, findingId: projA.findingId } },
      { name: 'get_plan', args: { planId: projA.plan.planId } },
      { name: 'verify', args: { runId: projA.run.runId } },
      {
        name: 'validate_findings',
        args: {
          scanId: projA.scan.scanId,
          findings: [{ title: 'Check U1', evidence: 'U1 VDD', designators: ['U1'] }],
        },
      },
      { name: 'scan', args: { projectPath: projA.projDir } },
    ];

    for (const pair of malformedPairs) {
      for (const c of calls) {
        const res = await dispatchWhitelistedTool(c.name, c.args, {
          store,
          allowedRoots: [root],
          authorizedProjectId: pair.id as unknown as string,
          authorizedProjectPath: pair.path as unknown as string,
        });
        assert.equal(res.ok, false);
        assert.equal(res.rejected, true);
        assert.equal(res.errorCode, 'POLICY_VIOLATION');
      }
    }

    assert.equal(storeReads, 0, 'Malformed auth context must never read WorkflowStore');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
