import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
      'inspect_project',
      'plan_fix',
      'query_datasheet',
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
    assert.equal(DEFAULT_TOOL_REGISTRY.listDescriptors().length, 10);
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
      { store },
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
      { store },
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
      { store },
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
      { store },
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
      { store },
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
      { store },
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
      { store },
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
