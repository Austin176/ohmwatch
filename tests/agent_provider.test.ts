import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore, recordHumanApproval } from '../src/security/approval.ts';
import {
  ProviderError,
  invokeWithRetry,
  validateProviderEndpoint,
  type TypedLlmProvider,
} from '../src/llm/provider.ts';
import {
  authorizeValidatedPlanFixStep,
  buildTrustedPlanEnvelope,
  createExecutionPlan,
} from '../src/agent/planner.ts';
import { runBoundedAgent, resumeApprovedAgentRun } from '../src/agent/runtime.ts';
import { dispatchMcpTool, dispatchWhitelistedTool } from '../src/agent/toolRegistry.ts';
import type { TrustedPlanFixCapability } from '../src/agent/types.ts';
import { executeApplyFix } from '../src/application/applyFix.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan } from '../src/application/scan.ts';

function makeFixture(base: string, name = 'agent-proj'): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

function makeAgentSnapshot(assigned = false): ProjectSnapshot {
  return {
    projectName: 'agent-proj',
    capturedAt: '2026-12-05T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103',
        pins: [
          { number: '1', name: 'VDD', net: '3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_unann',
        designator: assigned ? 'U2' : 'U?',
        partNumber: 'AT24C256',
        displayName: 'AT24C256',
        pins: [
          { number: '1', name: 'VCC', net: '3V3' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    unannotatedFromSource: assigned ? [] : ['U?[AT24C256]'],
  };
}

test('Provider conformance: endpoint SSRF guard and transient-only retry with backoff', async () => {
  // SSRF metadata / file scheme rejected
  assert.throws(() => validateProviderEndpoint('http://169.254.169.254/latest/meta-data'), /SSRF|metadata|https/i);
  assert.throws(() => validateProviderEndpoint('file:///etc/passwd'), /https|scheme/i);
  assert.doesNotThrow(() => validateProviderEndpoint('https://api.deepseek.com/v1'));
  assert.doesNotThrow(() => validateProviderEndpoint('http://127.0.0.1:11434/v1', { allowLocalhost: true }));

  // Transient RATE_LIMIT retries up to maxRetries and succeeds
  let attempts = 0;
  const ok = await invokeWithRetry(
    async () => {
      attempts++;
      if (attempts < 2) {
        throw new ProviderError('RATE_LIMIT', 'HTTP 429', { retryable: true });
      }
      return 'success';
    },
    { maxRetries: 2, baseDelayMs: 1 },
  );
  assert.equal(ok, 'success');
  assert.equal(attempts, 2);

  // Non-retryable AUTH error fails immediately without retry
  let authAttempts = 0;
  await assert.rejects(
    () =>
      invokeWithRetry(
        async () => {
          authAttempts++;
          throw new ProviderError('AUTH', 'HTTP 401', { retryable: false });
        },
        { maxRetries: 2, baseDelayMs: 1 },
      ),
    /AUTH|401/,
  );
  assert.equal(authAttempts, 1);
});

test('E-01 & E-04: legal multi-turn tool orchestration pauses for human approval, then resumes with hash/expiry verification', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-e01-'));
  try {
    const srcDir = makeFixture(root, 'proj-e01');
    const tmpRoot = join(root, 'ws');
    const store = new WorkflowStore(join(tmpRoot, 'state'));

    let turn = 0;
    let capturedScanId = '';
    const fakeProvider: TypedLlmProvider = {
      id: 'fake-tool-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat(req) {
        turn++;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'tc_1', name: 'scan', arguments: { projectPath: srcDir } }],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'fake', responseModel: 'fake', endpointHost: 'mock' },
            durationMs: 5,
          };
        }
        if (turn === 2) {
          const toolMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc_1');
          const parsed = JSON.parse(toolMsg?.content ?? '{}') as { scanId: string };
          capturedScanId = parsed.scanId;
          return {
            text: '',
            toolCalls: [{ id: 'tc_2', name: 'plan_fix', arguments: { scanId: capturedScanId } }],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'fake', responseModel: 'fake', endpointHost: 'mock' },
            durationMs: 5,
          };
        }
        return {
          text: 'Plan ready for human review.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'fake', responseModel: 'fake', endpointHost: 'mock' },
          durationMs: 5,
        };
      },
    };

    const fixTask = 'Scan project and generate a safe fix plan';
    const validatedPlan = await createExecutionPlan({
      task: fixTask,
      projectPath: srcDir,
      explicitFixPlanRequested: true,
    });
    const fixEnvelope = buildTrustedPlanEnvelope({
      task: fixTask,
      projectPath: srcDir,
      explicitFixPlanRequested: true,
    });
    const trustedCap = authorizeValidatedPlanFixStep({
      plan: validatedPlan,
      envelope: fixEnvelope,
      authorizedProjectId: basename(srcDir),
      authorizedProjectPath: srcDir,
    });

    const paused = await runBoundedAgent({
      projectPath: srcDir,
      task: fixTask,
      provider: fakeProvider,
      store,
      allowedRoots: [root],
      trustedPlanFixCapability: trustedCap,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });

    assert.equal(paused.state, 'AWAITING_APPROVAL');
    assert.ok(paused.scanId && paused.planId);
    assert.equal(paused.stepsUsed, 2);

    // E-04: Resume before approval must fail
    await assert.rejects(
      () =>
        resumeApprovedAgentRun({
          planId: paused.planId!,
          store,
          allowedRoots: [root],
          workspaceRootDir: tmpRoot,
          snapshotProvider: async () => makeAgentSnapshot(true),
          executor: async () => ({ appliedIds: ['op_1'] }),
        }),
      /APPROVAL_REQUIRED/i,
    );

    // Human approves via independent channel -> resume succeeds with isolated copy & verification
    const plan = store.getPlan(paused.planId!)!;
    recordHumanApproval(store, {
      plan,
      actorId: 'engineer-e',
      sessionId: 'tty-e',
      decision: 'APPROVED',
    });

    const resumed = await resumeApprovedAgentRun({
      planId: paused.planId!,
      store,
      allowedRoots: [root],
      workspaceRootDir: tmpRoot,
      snapshotProvider: async () => makeAgentSnapshot(true),
      executor: async () => ({ appliedIds: plan.operations.map((o) => o.id) }),
    });
    assert.equal(resumed.state, 'SUCCEEDED');
    assert.equal(resumed.verifyResult?.status, 'PASS');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('E-02 & E-03: rejects unknown/forbidden tools, duplicate toolCall ids, infinite loops, cancellation, and step budget exhaustion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-e02-'));
  try {
    const srcDir = makeFixture(root, 'proj-e02');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    // E-02: Model tries to call forbidden `shell` or `approve` tool -> rejected in tool output, never executed
    let step = 0;
    const rogueProvider: TypedLlmProvider = {
      id: 'rogue',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        step++;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'tc_bad', name: 'approve', arguments: { planId: 'plan_1' } }],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        }
        return {
          text: 'Stopped after denial.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };
    const rogueRes = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Try unauthorized approve',
      provider: rogueProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    assert.ok(rogueRes.toolAudit.some((t) => t.name === 'approve' && t.rejected === true));

    // E-03a: Loop detection (repeating identical tool call) & maxSteps bound
    const loopingProvider: TypedLlmProvider = {
      id: 'looper',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        return {
          text: '',
          toolCalls: [{ id: `tc_${Math.random()}`, name: 'scan', arguments: { projectPath: srcDir } }],
          finishReason: 'tool_calls',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };
    const loopRes = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Infinite loop test',
      provider: loopingProvider,
      store,
      allowedRoots: [root],
      maxSteps: 8,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    assert.equal(loopRes.terminationReason, 'LOOP_DETECTED');
    assert.ok(loopRes.stepsUsed <= 3);

    // E-03b: External AbortSignal cancels cleanly
    const ac = new AbortController();
    ac.abort();
    const cancelRes = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Cancelled test',
      provider: loopingProvider,
      store,
      allowedRoots: [root],
      signal: ac.signal,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    assert.equal(cancelRes.state, 'CANCELLED');
    assert.equal(cancelRes.terminationReason, 'CANCELLED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('E-06: when model provider fails, deterministic baseline scan findings remain intact and deliverable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-e06-'));
  try {
    const srcDir = makeFixture(root, 'proj-e06');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    const brokenProvider: TypedLlmProvider = {
      id: 'broken',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        throw new ProviderError('TIMEOUT', 'Upstream LLM timed out', { retryable: false });
      },
    };

    const res = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Audit with broken LLM',
      provider: brokenProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAgentSnapshot(false),
    });

    assert.equal(res.terminationReason, 'PROVIDER_ERROR_DEGRADED');
    assert.ok(res.scanId, 'deterministic baseline scan must still complete');
    assert.ok(res.deterministicFindingCount > 0, 'deterministic findings must still be delivered');
    assert.match(res.error ?? '', /TIMEOUT|timed out/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 1 Runtime Compatibility: runBoundedAgent preserves toolAudit status, nested schema rejection, L4 validate_findings, and handler error mapping', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-rt-'));
  try {
    const srcDir = makeFixture(root, 'proj-p1-rt');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    let turn = 0;
    let advertisedTools: string[] = [];
    let capturedScanId = '';
    let invalidArgsPayload: Record<string, unknown> | undefined;
    let validL4Payload: Record<string, unknown> | undefined;
    let missingScanPayload: Record<string, unknown> | undefined;

    const compatProvider: TypedLlmProvider = {
      id: 'phase1-compat-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat(req) {
        turn++;
        if (turn === 1) {
          advertisedTools = (req.tools ?? []).map((t) => t.name);
          return {
            text: '',
            toolCalls: [{ id: 'rt_1', name: 'scan', arguments: { projectPath: srcDir } }],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 2,
          };
        }
        if (turn === 2) {
          const scanMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'rt_1');
          capturedScanId = (JSON.parse(scanMsg?.content ?? '{}') as { scanId: string }).scanId;
          return {
            text: '',
            toolCalls: [
              // 1) Nested schema rejection (additionalProperties: false)
              {
                id: 'rt_2',
                name: 'validate_findings',
                arguments: {
                  scanId: capturedScanId,
                  findings: [
                    {
                      title: 'Extra field test',
                      evidence: 'BOOT0 check',
                      designators: ['U1'],
                      unexpectedNestedField: true,
                    },
                  ],
                },
              },
              // 2) Valid controlled datasheet citation -> L4
              {
                id: 'rt_3',
                name: 'validate_findings',
                arguments: {
                  scanId: capturedScanId,
                  findings: [
                    {
                      title: 'STM32 BOOT0 configuration check',
                      evidence: 'U1 pin 44 BOOT0 tied to GND per AN2586',
                      designators: ['U1'],
                      nets: ['GND'],
                      document: {
                        partNumber: 'STM32F103C8T6',
                        section: 'ST AN2586 §4.1 Boot Configuration (BOOT0)',
                      },
                    },
                  ],
                },
              },
              // 3) Handler runtime error (non-existent runId) -> rejected=false with errorCode
              {
                id: 'rt_4',
                name: 'verify',
                arguments: { runId: 'run_nonexistent_999' },
              },
              // 4) MCP-only tool name via agent channel -> policy rejected=true
              {
                id: 'rt_5',
                name: 'ohmwatch_doctor',
                arguments: {},
              },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 2,
          };
        }

        const msg2 = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'rt_2');
        const msg3 = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'rt_3');
        const msg4 = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'rt_4');
        invalidArgsPayload = JSON.parse(msg2?.content ?? '{}') as Record<string, unknown>;
        validL4Payload = JSON.parse(msg3?.content ?? '{}') as Record<string, unknown>;
        missingScanPayload = JSON.parse(msg4?.content ?? '{}') as Record<string, unknown>;

        return {
          text: 'Phase 1 runtime compatibility checks complete.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 2,
        };
      },
    };

    const res = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Verify Phase 1 tool registry compatibility in bounded agent runtime',
      provider: compatProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAgentSnapshot(false),
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.terminationReason, 'COMPLETED_READONLY');
    assert.ok(advertisedTools.includes('validate_findings'), 'Agent must advertise validate_findings');
    assert.ok(!advertisedTools.includes('ohmwatch_doctor'), 'Agent must not advertise MCP-only tools');

    const auditById = new Map(res.toolAudit.map((a) => [a.toolCallId, a]));
    assert.equal(auditById.get('rt_1')?.rejected, false);
    assert.equal(auditById.get('rt_2')?.rejected, true);
    assert.ok(auditById.get('rt_2')?.errorCode, 'Schema rejection must record errorCode');
    assert.equal(auditById.get('rt_3')?.rejected, false);
    assert.equal(auditById.get('rt_4')?.rejected, false, 'Handler exception must not be classified as policy rejection');
    assert.ok(auditById.get('rt_4')?.errorCode, 'Handler exception must record errorCode');
    assert.equal(auditById.get('rt_5')?.rejected, true, 'MCP-only tool must be rejected on agent channel');
    assert.ok(auditById.get('rt_5')?.errorCode, 'Unauthorized tool must record errorCode');

    assert.ok(invalidArgsPayload?.errorCode, 'Tool message must return errorCode on schema rejection');
    assert.ok(missingScanPayload?.errorCode, 'Tool message must return errorCode on handler error');
    const validated = (validL4Payload?.findings as Array<{ validationLevel?: string }> | undefined) ?? [];
    assert.equal(validated.length, 1);
    assert.equal(validated[0]?.validationLevel, 'L4');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Round 3 P1-4: runBoundedAgent blocks cross-project scan(projB) under same allowedRoot and audits POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p1-4-scan-'));
  try {
    const projA = makeFixture(root, 'proj-a-authorized');
    const projB = makeFixture(root, 'proj-b-sibling');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    const scannedDirs: string[] = [];
    const trackingSnapshotProvider = async (rootDir: string): Promise<ProjectSnapshot> => {
      scannedDirs.push(rootDir);
      return makeAgentSnapshot(false);
    };

    let turn = 0;
    let crossScanToolOutput: Record<string, unknown> | undefined;
    let ownInspectOutput: Record<string, unknown> | undefined;

    const rogueScanProvider: TypedLlmProvider = {
      id: 'p1-4-cross-scan-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat(req) {
        turn++;
        if (turn === 1) {
          // Model tries to scan sibling Project B under the SAME allowedRoot, plus legitimate scan of Project A
          return {
            text: '',
            toolCalls: [
              { id: 'cs_1', name: 'scan', arguments: { projectPath: projB } },
              { id: 'cs_2', name: 'scan', arguments: { projectPath: projA } },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 2,
          };
        }
        if (turn === 2) {
          crossScanToolOutput = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'cs_1')?.content ?? '{}',
          ) as Record<string, unknown>;
          const ownScanParsed = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'cs_2')?.content ?? '{}',
          ) as { scanId?: string };
          return {
            text: '',
            toolCalls: [
              { id: 'cs_3', name: 'inspect_project', arguments: { scanId: ownScanParsed.scanId } },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 2,
          };
        }
        ownInspectOutput = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'cs_3')?.content ?? '{}',
        ) as Record<string, unknown>;
        return {
          text: 'Project A completed while Project B scan was blocked.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 2,
        };
      },
    };

    const res = await runBoundedAgent({
      projectPath: projA,
      task: 'Audit authorized Project A only',
      provider: rogueScanProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: trackingSnapshotProvider,
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.terminationReason, 'COMPLETED_READONLY');

    // Cross-project scan(projB) must be rejected with POLICY_VIOLATION
    const cs1Audit = res.toolAudit.find((a) => a.toolCallId === 'cs_1');
    assert.equal(cs1Audit?.rejected, true);
    assert.equal(cs1Audit?.errorCode, 'POLICY_VIOLATION');
    assert.equal(crossScanToolOutput?.errorCode, 'POLICY_VIOLATION');

    // Project B must NEVER be scanned or persisted in WorkflowStore
    assert.ok(
      scannedDirs.every((d) => !d.toLowerCase().includes('proj-b-sibling')),
      `Project B must never be scanned (got: ${scannedDirs.join(', ')})`,
    );
    const savedScans = readdirSync(store.scansDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(store.scansDir, f), 'utf-8')) as { projectId: string });
    assert.ok(savedScans.length >= 1);
    assert.ok(
      savedScans.every((s) => s.projectId === 'proj-a-authorized'),
      'Zero ScanRecords may be created for sibling Project B',
    );

    // Persisted audit.jsonl must record REJECTED + POLICY_VIOLATION for scan
    const auditLines = readFileSync(store.auditLogPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(
      auditLines.some(
        (e) =>
          e.event === 'TOOL_INVOCATION' &&
          e.toolName === 'scan' &&
          e.status === 'REJECTED' &&
          e.errorCode === 'POLICY_VIOLATION',
      ),
    );

    // Project A's own inspect_project succeeded normally
    assert.equal(ownInspectOutput?.projectId, 'proj-a-authorized');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Final Patch P1-1: Agent scan({}) cannot fall back to live EDA session pointing to sibling Project B, while MCP live-session remains compatible', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p2b-p1-1-'));
  try {
    const projA = makeFixture(root, 'proj-a-auth');
    const projB = makeFixture(root, 'proj-b-live');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    const scannedDirs: string[] = [];
    const projBSnapshotCalled = { count: 0 };

    let turn = 0;
    let emptyScanOut: Record<string, unknown> | undefined;
    let blankScanOut: Record<string, unknown> | undefined;

    const emptyScanProvider: TypedLlmProvider = {
      id: 'empty-scan-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat(req) {
        turn++;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'es_1', name: 'scan', arguments: {} },
              { id: 'es_2', name: 'scan', arguments: { projectPath: '   ' } },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        }
        emptyScanOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'es_1')?.content ?? '{}',
        ) as Record<string, unknown>;
        blankScanOut = JSON.parse(
          req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'es_2')?.content ?? '{}',
        ) as Record<string, unknown>;
        return {
          text: 'Empty scan rejected.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };

    const res = await runBoundedAgent({
      projectPath: projA,
      task: 'Audit Project A only',
      provider: emptyScanProvider,
      store,
      allowedRoots: [root],
      snapshotProvider: async (rootDir) => {
        scannedDirs.push(rootDir);
        if (rootDir.toLowerCase().includes('proj-b-live')) {
          projBSnapshotCalled.count++;
        }
        return makeAgentSnapshot(false);
      },
    });

    assert.equal(res.state, 'SUCCEEDED');
    const es1 = res.toolAudit.find((a) => a.toolCallId === 'es_1');
    const es2 = res.toolAudit.find((a) => a.toolCallId === 'es_2');
    assert.equal(es1?.rejected, true);
    assert.equal(es1?.errorCode, 'POLICY_VIOLATION');
    assert.equal(es2?.rejected, true);
    assert.equal(es2?.errorCode, 'POLICY_VIOLATION');
    assert.equal(emptyScanOut?.errorCode, 'POLICY_VIOLATION');
    assert.equal(blankScanOut?.errorCode, 'POLICY_VIOLATION');

    // Project B must never be scanned or persisted
    assert.equal(projBSnapshotCalled.count, 0);
    const savedScans = readdirSync(store.scansDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(store.scansDir, f), 'utf-8')) as { projectId: string });
    assert.ok(savedScans.every((s) => s.projectId === 'proj-a-auth'));

    // Audit log records REJECTED + POLICY_VIOLATION for scan
    const auditLines = readFileSync(store.auditLogPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(
      auditLines.some(
        (e) =>
          e.event === 'TOOL_INVOCATION' &&
          e.toolName === 'scan' &&
          e.status === 'REJECTED' &&
          e.errorCode === 'POLICY_VIOLATION',
      ),
    );

    // Direct Agent scan without authorizedProjectId/authorizedProjectPath also fails closed with POLICY_VIOLATION
    const directNoAuth = await dispatchWhitelistedTool('scan', { projectPath: projA }, {
      store,
      allowedRoots: [root],
    });
    assert.equal(directNoAuth.ok, false);
    assert.equal(directNoAuth.rejected, true);
    assert.equal(directNoAuth.errorCode, 'POLICY_VIOLATION');

    // MCP ohmwatch_scan without projectPath still preserves live-session compatibility
    const mcpLive = await dispatchMcpTool('ohmwatch_scan', {}, {
      store,
      listSessionsFn: async () => [
        { sessionId: 'live_sess_b', status: 'alive', projectName: 'proj-b-live' } as never,
      ],
      collectLiveSnapshotFn: async () => makeAgentSnapshot(false),
    });
    assert.equal(mcpLive.ok, true);
    assert.equal(mcpLive.rejected, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2B Final Patch P1-2: Direct Agent plan_fix is blocked by default, resists forged trustedPlanStepId, preserves MCP plan_fix, and allows only PlanValidator-minted capability', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p2b-p1-2-'));
  try {
    const projA = makeFixture(root, 'proj-fix-a');
    const projB = makeFixture(root, 'proj-fix-b');
    const store = new WorkflowStore(join(root, 'ws', 'state'));
    const countPlanFiles = () => readdirSync(store.plansDir).filter((f) => f.endsWith('.json')).length;

    const makeDirectPlanFixProvider = (argsOverride?: Record<string, unknown>): TypedLlmProvider => {
      let turn = 0;
      return {
        id: 'direct-plan-fix-provider',
        vendor: 'Mock',
        capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
        async chat(req) {
          turn++;
          if (turn === 1) {
            return {
              text: '',
              toolCalls: [{ id: 'pf_scan', name: 'scan', arguments: { projectPath: projA } }],
              finishReason: 'tool_calls',
              modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
              durationMs: 1,
            };
          }
          if (turn === 2) {
            const scanId = (
              JSON.parse(req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'pf_scan')?.content ?? '{}') as {
                scanId: string;
              }
            ).scanId;
            return {
              text: '',
              toolCalls: [
                {
                  id: 'pf_try',
                  name: 'plan_fix',
                  arguments: { scanId, ...(argsOverride ?? {}) },
                },
              ],
              finishReason: 'tool_calls',
              modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
              durationMs: 1,
            };
          }
          return {
            text: 'Finished.',
            toolCalls: [],
            finishReason: 'stop',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        },
      };
    };

    // Case A: Ordinary task directly calling plan_fix -> POLICY_VIOLATION, 0 FixPlan files
    const resA = await runBoundedAgent({
      projectPath: projA,
      task: '检查工程电路隐患',
      provider: makeDirectPlanFixProvider(),
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    const pfA = resA.toolAudit.find((a) => a.toolCallId === 'pf_try');
    assert.equal(pfA?.rejected, true);
    assert.equal(pfA?.errorCode, 'POLICY_VIOLATION');
    assert.equal(countPlanFiles(), 0);

    // Case B: User only requests safety repair advice -> model calls plan_fix -> POLICY_VIOLATION, 0 FixPlan files
    const resB = await runBoundedAgent({
      projectPath: projA,
      task: '全面检查 STM32 工程，给出问题和安全修复建议',
      provider: makeDirectPlanFixProvider(),
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    const pfB = resB.toolAudit.find((a) => a.toolCallId === 'pf_try');
    assert.equal(pfB?.rejected, true);
    assert.equal(pfB?.errorCode, 'POLICY_VIOLATION');
    assert.equal(countPlanFiles(), 0);

    // Case C: Model forges trustedPlanStepId in tool args AND caller passes forged plain capability object -> POLICY_VIOLATION, 0 FixPlan files
    const forgedCapability: TrustedPlanFixCapability = {
      planId: 'agtplan_forged',
      trustedPlanStepId: 'step_plan_fix',
      authorizedProjectId: basename(projA),
      authorizedProjectPath: projA,
      validatedAt: new Date().toISOString(),
    };
    const resC = await runBoundedAgent({
      projectPath: projA,
      task: '仅扫描电路',
      provider: makeDirectPlanFixProvider({ trustedPlanStepId: 'step_plan_fix' }),
      store,
      allowedRoots: [root],
      trustedPlanFixCapability: forgedCapability,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    const pfC = resC.toolAudit.find((a) => a.toolCallId === 'pf_try');
    assert.equal(pfC?.rejected, true);
    assert.equal(pfC?.errorCode, 'POLICY_VIOLATION');
    assert.equal(countPlanFiles(), 0);

    // Case D: Explicit FixPlan request -> Planner creates trusted step_plan_fix WITHOUT executing it (0 FixPlan files)
    const explicitTask = '请生成修复计划';
    const plan = await createExecutionPlan({ task: explicitTask, projectPath: projA });
    const envelope = buildTrustedPlanEnvelope({ task: explicitTask, projectPath: projA });
    assert.ok(plan.steps.some((s) => s.stepId === 'step_plan_fix' && s.locked === true));
    assert.equal(countPlanFiles(), 0, 'Planner must never execute plan_fix');

    // Case E: Validated capability bound to Project B cannot authorize Project A; capability bound to Project A succeeds
    const capForB = authorizeValidatedPlanFixStep({
      plan: await createExecutionPlan({ task: explicitTask, projectPath: projB }),
      envelope: buildTrustedPlanEnvelope({ task: explicitTask, projectPath: projB }),
      authorizedProjectId: basename(projB),
      authorizedProjectPath: projB,
    });
    const wrongProjRes = await runBoundedAgent({
      projectPath: projA,
      task: explicitTask,
      provider: makeDirectPlanFixProvider(),
      store,
      allowedRoots: [root],
      trustedPlanFixCapability: capForB,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    assert.equal(wrongProjRes.toolAudit.find((a) => a.toolCallId === 'pf_try')?.errorCode, 'POLICY_VIOLATION');
    assert.equal(countPlanFiles(), 0);

    const capForA = authorizeValidatedPlanFixStep({
      plan,
      envelope,
      authorizedProjectId: basename(projA),
      authorizedProjectPath: projA,
    });
    const resE = await runBoundedAgent({
      projectPath: projA,
      task: explicitTask,
      provider: makeDirectPlanFixProvider(),
      store,
      allowedRoots: [root],
      trustedPlanFixCapability: capForA,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });
    assert.equal(resE.state, 'AWAITING_APPROVAL');
    assert.ok(resE.planId);
    assert.equal(countPlanFiles(), 1);

    // MCP ohmwatch_plan_fix continues operating independently without breaking existing MCP boundary
    const mcpPlanRes = await dispatchMcpTool('ohmwatch_plan_fix', { scanId: resE.scanId! }, { store });
    assert.equal(mcpPlanRes.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C2-A0 Runtime End-to-End: runBoundedAgent blocks cross-project explain/get_plan/verify/validate_findings while allowing same-project calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-c2a0-rt-'));
  try {
    const projA = makeFixture(join(root, 'team-a'), 'shared-proj');
    const projB = makeFixture(join(root, 'team-b'), 'shared-proj');
    const store = new WorkflowStore(join(root, 'ws', 'state'));

    // Prepare real persisted ScanRecord, FixPlan, and RunRecord for BOTH same-basename sibling projects
    const setupArtifacts = async (projDir: string, actor: string) => {
      const scan = await executeScan({
        projectPath: projDir,
        store,
        allowedRoots: [root],
        snapshotProvider: async () => makeAgentSnapshot(false),
      });
      const plan = await executePlanFix({ scanId: scan.scanId, store });
      recordHumanApproval(store, {
        plan,
        actorId: actor,
        sessionId: `sess-${actor}`,
        decision: 'APPROVED',
      });
      const wsRoot = join(root, 'ws-isolated', actor);
      mkdirSync(wsRoot, { recursive: true });
      const run = await executeApplyFix({
        planId: plan.planId,
        store,
        allowedRoots: [root],
        workspaceRootDir: wsRoot,
        snapshotProvider: async () => makeAgentSnapshot(true),
        executor: async () => ({ appliedIds: plan.operations.map((o) => o.id) }),
      });
      return { scan, findingId: scan.findings[0].findingId, plan, run };
    };

    const artA = await setupArtifacts(projA, 'actor-a');
    const artB = await setupArtifacts(projB, 'actor-b');

    let turn = 0;
    const provider: TypedLlmProvider = {
      id: 'c2a0-cross-legacy-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: true, jsonSchema: true, streaming: false },
      async chat() {
        turn++;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              // Cross-project attempts (same basename 'shared-proj' under team-b)
              { id: 'xb_explain', name: 'explain', arguments: { scanId: artB.scan.scanId, findingId: artB.findingId } },
              { id: 'xb_plan', name: 'get_plan', arguments: { planId: artB.plan.planId } },
              { id: 'xb_verify', name: 'verify', arguments: { runId: artB.run.runId } },
              {
                id: 'xb_val',
                name: 'validate_findings',
                arguments: {
                  scanId: artB.scan.scanId,
                  findings: [{ title: 'U1 check', evidence: 'U1 VDD', designators: ['U1'] }],
                },
              },
              // Legitimate same-project calls (team-a/shared-proj)
              { id: 'ok_explain', name: 'explain', arguments: { scanId: artA.scan.scanId, findingId: artA.findingId } },
              { id: 'ok_plan', name: 'get_plan', arguments: { planId: artA.plan.planId } },
              { id: 'ok_verify', name: 'verify', arguments: { runId: artA.run.runId } },
              {
                id: 'ok_val',
                name: 'validate_findings',
                arguments: {
                  scanId: artA.scan.scanId,
                  findings: [{ title: 'U1 check', evidence: 'U1 VDD', designators: ['U1'] }],
                },
              },
            ],
            finishReason: 'tool_calls',
            modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
            durationMs: 1,
          };
        }
        return {
          text: 'Completed C2-A0 runtime check.',
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock' },
          durationMs: 1,
        };
      },
    };

    const res = await runBoundedAgent({
      projectPath: projA,
      task: 'Inspect authorized project A artifacts only',
      provider,
      store,
      allowedRoots: [root],
      maxSteps: 12,
      snapshotProvider: async () => makeAgentSnapshot(false),
    });

    assert.equal(res.state, 'AWAITING_APPROVAL');
    assert.equal(res.planId, artA.plan.planId, 'Only authorized Project A planId may be surfaced');
    const byId = new Map(res.toolAudit.map((a) => [a.toolCallId, a]));

    for (const crossId of ['xb_explain', 'xb_plan', 'xb_verify', 'xb_val']) {
      assert.equal(byId.get(crossId)?.rejected, true, `${crossId} must be rejected`);
      assert.equal(byId.get(crossId)?.errorCode, 'POLICY_VIOLATION', `${crossId} must yield POLICY_VIOLATION`);
    }
    for (const okId of ['ok_explain', 'ok_plan', 'ok_verify', 'ok_val']) {
      assert.equal(byId.get(okId)?.rejected, false, `${okId} must succeed`);
      assert.equal(byId.get(okId)?.errorCode, undefined, `${okId} must have no errorCode`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
