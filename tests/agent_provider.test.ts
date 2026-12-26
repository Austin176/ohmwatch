// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore, recordHumanApproval } from '../src/security/approval.ts';
import {
  MAX_PROVIDER_HTTP_BODY_BYTES,
  ProviderError,
  invokeWithRetry,
  readBoundedResponseText,
  sleepWithSignal,
  validateProviderEndpoint,
  type LlmModelConfig,
  type LlmProtocol,
  type TypedLlmProvider,
} from '../src/llm/provider.ts';
import { createLegacyHttpProviderForTest } from './support/legacy-http-provider-harness.ts';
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
    makeFixture(root, 'proj-b-live');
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
    const mcpPlanRes = await dispatchMcpTool('ohmwatch_plan_fix', { scanId: resE.scanId! }, { store, allowedRoots: [root] });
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

// ============================================================================
// C2-B-LLM Phase 3: Provider Reliability & Protocol Hardening Tests (PROV-01 ~ PROV-06)
// ============================================================================

function makeMockProviderConfig(protocol: LlmProtocol): LlmModelConfig {
  if (protocol === 'anthropic') {
    return {
      id: 'mock-anthropic',
      vendor: 'MockAnthropic',
      protocol: 'anthropic',
      model: 'claude-mock',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'OHMWATCH_TEST_MOCK_API_KEY',
      timeoutMs: 5000,
    };
  }
  if (protocol === 'gemini') {
    return {
      id: 'mock-gemini',
      vendor: 'MockGemini',
      protocol: 'gemini',
      model: 'gemini-mock',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKeyEnv: 'OHMWATCH_TEST_MOCK_API_KEY',
      timeoutMs: 5000,
    };
  }
  return {
    id: 'mock-openai',
    vendor: 'MockOpenAI',
    protocol: 'openai-compatible',
    model: 'gpt-mock',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OHMWATCH_TEST_MOCK_API_KEY',
    timeoutMs: 5000,
  };
}

function makeTrackingChunkedStream(chunks: readonly Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  getChunksPulled: () => number;
  wasCancelled: () => boolean;
  getCancelReason: () => unknown;
} {
  let index = 0;
  let pulled = 0;
  let cancelled = false;
  let cancelReason: unknown;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(chunks[index++]);
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    getChunksPulled: () => pulled,
    wasCancelled: () => cancelled,
    getCancelReason: () => cancelReason,
  };
}

async function withMockFetch<T>(
  mockFn: typeof globalThis.fetch,
  run: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const origTestKey = process.env.OHMWATCH_TEST_MOCK_API_KEY;
  globalThis.fetch = mockFn;
  process.env.OHMWATCH_TEST_MOCK_API_KEY = 'mock-test-key';
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (origTestKey !== undefined) process.env.OHMWATCH_TEST_MOCK_API_KEY = origTestKey;
    else delete process.env.OHMWATCH_TEST_MOCK_API_KEY;
  }
}

test('C2-B-LLM-PROV-01: AbortSignal immediately interrupts 5000ms retry backoff after 50ms, clears backoff timer, and throws non-retryable TIMEOUT', async () => {
  // Track backoff timers scheduled during invokeWithRetry (delay >= 4000ms)
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const activeLongTimers = new Set<ReturnType<typeof setTimeout>>();

  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const id = originalSetTimeout(...args);
    const delay = typeof args[1] === 'number' ? args[1] : 0;
    if (delay >= 4000) {
      activeLongTimers.add(id);
    }
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    activeLongTimers.delete(id);
    return originalClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    const ac = new AbortController();
    let attempts = 0;
    const t0 = Date.now();
    const abortTrigger = originalSetTimeout(() => ac.abort(), 50);

    try {
      await assert.rejects(
        () =>
          invokeWithRetry(
            async () => {
              attempts++;
              throw new ProviderError('NETWORK', 'HTTP 503 from Mock: Service Unavailable', {
                retryable: true,
                statusCode: 503,
              });
            },
            { maxRetries: 2, baseDelayMs: 5000, signal: ac.signal },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.code, 'TIMEOUT');
          assert.equal(err.retryable, false);
          assert.equal(err.message, 'Request cancelled via AbortSignal');
          return true;
        },
      );
    } finally {
      originalClearTimeout(abortTrigger);
    }

    const elapsedMs = Date.now() - t0;
    assert.equal(attempts, 1, 'Must fail immediately during backoff after attempt 1');
    assert.ok(elapsedMs < 1500, `Expected immediate abort well under 5000ms (got ${elapsedMs}ms)`);
    assert.equal(activeLongTimers.size, 0, 'All backoff timers MUST be cleared upon abort');

    // Already-aborted signal entering sleepWithSignal / invokeWithRetry rejects immediately with zero timers
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => sleepWithSignal(5000, preAborted.signal),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.code, 'TIMEOUT');
        assert.equal(err.retryable, false);
        return true;
      },
    );
    assert.equal(activeLongTimers.size, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('C2-B-LLM-PROV-02: cancelling during real createHttpProvider retry backoff prevents any 2nd fetch call and runs strictly serially', async () => {
  let fetchCalls = 0;
  let inFlight = 0;
  let maxConcurrent = 0;
  const ac = new AbortController();

  await withMockFetch(
    (async () => {
      fetchCalls++;
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        // Trigger abort 25ms after 503 response while provider is waiting in retry backoff (300ms+)
        setTimeout(() => ac.abort(), 25);
        return new Response('Service Unavailable', { status: 503 });
      } finally {
        inFlight--;
      }
    }) as typeof globalThis.fetch,
    async () => {
      const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible'));
      const t0 = Date.now();
      await assert.rejects(
        () =>
          provider.chat({
            messages: [{ role: 'user', content: 'test cancel' }],
            signal: ac.signal,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.code, 'TIMEOUT');
          assert.equal(err.retryable, false);
          return true;
        },
      );
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 250, `Expected cancellation before 300ms backoff completes (got ${elapsedMs}ms)`);
      // Brief settle window to prove no delayed 2nd request fires
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCalls, 1, 'fetch must be called strictly once after cancellation');
      assert.equal(maxConcurrent, 1, 'Requests must execute strictly serially without concurrency');
    },
  );
});

test('C2-B-LLM-PROV-03: enforces 256 KiB streaming response hard cap across all 3 protocols, invokes reader.cancel(), stops reading further chunks, and never retries', async () => {
  assert.equal(MAX_PROVIDER_HTTP_BODY_BYTES, 256 * 1024);

  const protocols: readonly LlmProtocol[] = ['openai-compatible', 'anthropic', 'gemini'];
  for (const protocol of protocols) {
    // 10 chunks x 64 KiB = 640 KiB (> 256 KiB cap)
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(64 * 1024).fill(0x61));
    const tracker = makeTrackingChunkedStream(chunks);
    let fetchCalls = 0;

    await withMockFetch(
      (async () => {
        fetchCalls++;
        // No Content-Length header — forces true streaming UTF-8 byte counting
        return new Response(tracker.stream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch,
      async () => {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig(protocol));
        await assert.rejects(
          () => provider.chat({ messages: [{ role: 'user', content: 'oversized body test' }] }),
          (err: unknown) => {
            assert.ok(err instanceof ProviderError, `[${protocol}] must throw ProviderError`);
            assert.equal(err.code, 'INVALID_RESPONSE', `[${protocol}] must map oversized body to INVALID_RESPONSE`);
            assert.equal(err.retryable, false, `[${protocol}] oversized body must NOT be retryable`);
            return true;
          },
        );
      },
    );

    assert.equal(fetchCalls, 1, `[${protocol}] oversized response must never trigger retry`);
    assert.equal(tracker.wasCancelled(), true, `[${protocol}] reader.cancel() must be invoked when > 256 KiB`);
    assert.ok(
      tracker.getChunksPulled() <= 5,
      `[${protocol}] must stop reading immediately on overflow (pulled ${tracker.getChunksPulled()} of 10 chunks)`,
    );
  }

  // Lying small Content-Length header CANNOT bypass true streaming byte counting
  const lyingChunks = Array.from({ length: 6 }, () => new Uint8Array(64 * 1024).fill(0x62));
  const lyingTracker = makeTrackingChunkedStream(lyingChunks);
  const lyingResp = new Response(lyingTracker.stream, {
    status: 200,
    headers: { 'Content-Length': '100' },
  });
  await assert.rejects(
    () => readBoundedResponseText(lyingResp, MAX_PROVIDER_HTTP_BODY_BYTES),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'INVALID_RESPONSE');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(lyingTracker.wasCancelled(), true);

  // Oversized Content-Length header early-rejects without pulling any chunks
  const earlyChunks = [new Uint8Array(64 * 1024).fill(0x63)];
  const earlyTracker = makeTrackingChunkedStream(earlyChunks);
  const earlyResp = new Response(earlyTracker.stream, {
    status: 200,
    headers: { 'Content-Length': String(MAX_PROVIDER_HTTP_BODY_BYTES + 1) },
  });
  await assert.rejects(
    () => readBoundedResponseText(earlyResp, MAX_PROVIDER_HTTP_BODY_BYTES),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'INVALID_RESPONSE');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(earlyTracker.wasCancelled(), true);

  // response.body === null yields empty string -> downstream JSON validation throws INVALID_RESPONSE (non-retryable)
  let nullBodyFetches = 0;
  await withMockFetch(
    (async () => {
      nullBodyFetches++;
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch,
    async () => {
      const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible'));
      await assert.rejects(
        () => provider.chat({ messages: [{ role: 'user', content: 'null body' }] }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.code, 'INVALID_RESPONSE');
          assert.equal(err.retryable, false);
          return true;
        },
      );
      assert.equal(nullBodyFetches, 1);
    },
  );
});

test('C2-B-LLM-PROV-04: normal responses across all 3 protocols decode split multi-byte UTF-8 chunks cleanly, return finishReason=stop, never cancel reader, and issue 1 fetch', async () => {
  const sampleText = '电路语义审查正常响应🔋：U1 去耦电容完整';
  const cases: Array<{ protocol: LlmProtocol; payload: Record<string, unknown> }> = [
    {
      protocol: 'openai-compatible',
      payload: {
        model: 'gpt-mock-v1',
        choices: [{ finish_reason: 'stop', message: { content: sampleText } }],
        usage: { prompt_tokens: 100, completion_tokens: 40 },
      },
    },
    {
      protocol: 'anthropic',
      payload: {
        model: 'claude-mock-v1',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: sampleText }],
        usage: { input_tokens: 110, output_tokens: 45 },
      },
    },
    {
      protocol: 'gemini',
      payload: {
        modelVersion: 'gemini-mock-v1',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: sampleText }] } }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 50 },
      },
    },
  ];

  for (const { protocol, payload } of cases) {
    const rawBytes = new TextEncoder().encode(JSON.stringify(payload));
    // Split at an odd byte boundary inside multi-byte UTF-8 Chinese/Emoji characters to test TextDecoder streaming
    const splitPoint = Math.floor(rawBytes.byteLength / 2) + 1;
    const chunks = [rawBytes.subarray(0, splitPoint), rawBytes.subarray(splitPoint)];
    const tracker = makeTrackingChunkedStream(chunks);
    let fetchCalls = 0;

    const result = await withMockFetch(
      (async () => {
        fetchCalls++;
        return new Response(tracker.stream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch,
      async () => {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig(protocol));
        return provider.chat({
          messages: [
            { role: 'system', content: 'You are a circuit reviewer.' },
            { role: 'user', content: 'Review U1.' },
          ],
        });
      },
    );

    assert.equal(result.text, sampleText, `[${protocol}] multi-byte UTF-8 across chunks must decode losslessly`);
    assert.equal(result.finishReason, 'stop', `[${protocol}] normal finishReason must map to stop`);
    assert.equal(fetchCalls, 1, `[${protocol}] must make strictly 1 fetch`);
    assert.equal(tracker.wasCancelled(), false, `[${protocol}] normal stream must NOT trigger reader.cancel()`);
  }
});

test('C2-B-LLM-PROV-05: maps HTTP status codes and retryable flags per Rev.2.3 §9.1, rejects malformed JSON without retry, and preserves status classification on non-JSON errors', async () => {
  // 1. Non-retryable HTTP statuses (must fail on attempt 1 with exact code & retryable=false, even with non-JSON body)
  const nonRetryableCases: Array<{ status: number; expectedCode: 'AUTH' | 'INVALID_RESPONSE'; body: string }> = [
    { status: 401, expectedCode: 'AUTH', body: 'Unauthorized plain text' },
    { status: 403, expectedCode: 'AUTH', body: '<html>403 Forbidden</html>' },
    { status: 400, expectedCode: 'INVALID_RESPONSE', body: 'Bad Request plain text' },
    { status: 404, expectedCode: 'INVALID_RESPONSE', body: 'Not Found' },
    { status: 413, expectedCode: 'INVALID_RESPONSE', body: 'Payload Too Large' },
    { status: 422, expectedCode: 'INVALID_RESPONSE', body: 'Unprocessable Entity' },
  ];

  for (const { status, expectedCode, body } of nonRetryableCases) {
    let fetchCalls = 0;
    await withMockFetch(
      (async () => {
        fetchCalls++;
        return new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
      }) as typeof globalThis.fetch,
      async () => {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible'));
        await assert.rejects(
          () => provider.chat({ messages: [{ role: 'user', content: 'status check' }] }),
          (err: unknown) => {
            assert.ok(err instanceof ProviderError);
            assert.equal(err.code, expectedCode, `HTTP ${status} must map to ${expectedCode}`);
            assert.equal(err.retryable, false, `HTTP ${status} must have retryable=false`);
            assert.equal(err.statusCode, status);
            return true;
          },
        );
      },
    );
    assert.equal(fetchCalls, 1, `HTTP ${status} (retryable=false) must NEVER retry`);
  }

  // 2. Retryable HTTP statuses (429 -> RATE_LIMIT/true, 500 & 503 -> NETWORK/true) with non-JSON error bodies
  const retryableCases: Array<{ status: number; expectedCode: 'RATE_LIMIT' | 'NETWORK'; body: string }> = [
    { status: 429, expectedCode: 'RATE_LIMIT', body: 'Rate limit exceeded (plain text)' },
    { status: 500, expectedCode: 'NETWORK', body: '<html>Internal Server Error</html>' },
    { status: 503, expectedCode: 'NETWORK', body: 'Service Unavailable' },
  ];

  for (const { status, expectedCode, body } of retryableCases) {
    let fetchCalls = 0;
    const ac = new AbortController();
    // Verify status classification + retry attempt: attempt 1 returns error -> enters retry -> attempt 2 succeeds
    const res = await withMockFetch(
      (async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          return new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
        }
        return new Response(
          JSON.stringify({ model: 'gpt-mock', choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof globalThis.fetch,
      async () => {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible'));
        return provider.chat({ messages: [{ role: 'user', content: 'retryable status' }], signal: ac.signal });
      },
    );
    assert.equal(fetchCalls, 2, `HTTP ${status} (${expectedCode}) must retry on transient failure`);
    assert.equal(res.text, 'recovered');

    // Also verify exact ProviderError code & retryable=true when all retries exhaust (using fast invokeWithRetry check)
    let observedErr: ProviderError | undefined;
    await withMockFetch(
      (async () => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } })) as typeof globalThis.fetch,
      async () => {
        // Trigger single attempt by passing a signal aborted right after 1st failure? Better: test via 0-delay check
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('anthropic'));
        const origSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
          return origSetTimeout(fn, typeof delay === 'number' && delay >= 100 && delay < 4000 ? 1 : delay, ...rest);
        }) as typeof setTimeout;
        try {
          await provider.chat({ messages: [{ role: 'user', content: 'exhaust retry' }] });
        } catch (err) {
          if (err instanceof ProviderError) observedErr = err;
        } finally {
          globalThis.setTimeout = origSetTimeout;
        }
      },
    );
    assert.ok(observedErr instanceof ProviderError);
    assert.equal(observedErr?.code, expectedCode);
    assert.equal(observedErr?.retryable, true);
    assert.equal(observedErr?.statusCode, status);
  }

  // 3. HTTP 200 with malformed JSON across ALL 3 protocols -> INVALID_RESPONSE / retryable=false / ZERO retries!
  for (const protocol of ['openai-compatible', 'anthropic', 'gemini'] as const) {
    let fetchCalls = 0;
    await withMockFetch(
      (async () => {
        fetchCalls++;
        return new Response('{malformed json body', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch,
      async () => {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig(protocol));
        await assert.rejects(
          () => provider.chat({ messages: [{ role: 'user', content: 'bad json' }] }),
          (err: unknown) => {
            assert.ok(err instanceof ProviderError);
            assert.equal(err.code, 'INVALID_RESPONSE', `[${protocol}] malformed JSON must map to INVALID_RESPONSE (never NETWORK)`);
            assert.equal(err.retryable, false, `[${protocol}] malformed JSON must NOT be retryable`);
            return true;
          },
        );
      },
    );
    assert.equal(fetchCalls, 1, `[${protocol}] malformed JSON must NEVER trigger retry`);
  }

  // 4. Plain non-ProviderError SyntaxError in invokeWithRetry is never retried
  let rawErrAttempts = 0;
  await assert.rejects(
    () =>
      invokeWithRetry(
        async () => {
          rawErrAttempts++;
          throw new SyntaxError('Unexpected token');
        },
        { maxRetries: 2, baseDelayMs: 1 },
      ),
    SyntaxError,
  );
  assert.equal(rawErrAttempts, 1);

  // 5. Provider internal timeoutMs (external signal NOT aborted) maps AbortError -> TIMEOUT / retryable=true
  let timeoutFetches = 0;
  const origSetTimeout2 = globalThis.setTimeout;
  await withMockFetch(
    (async (_url: unknown, init?: RequestInit) => {
      timeoutFetches++;
      if (timeoutFetches === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }
      return new Response(
        JSON.stringify({ model: 'gpt-mock', choices: [{ finish_reason: 'stop', message: { content: 'after-timeout' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof globalThis.fetch,
    async () => {
      globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
        return origSetTimeout2(fn, typeof delay === 'number' && delay >= 100 && delay < 4000 ? 1 : delay, ...rest);
      }) as typeof setTimeout;
      try {
        const provider = createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible'));
        const res = await provider.chat({
          messages: [{ role: 'user', content: 'timeout retry' }],
          timeoutMs: 15,
        });
        assert.equal(timeoutFetches, 2, 'Internal timeoutMs AbortError (no external cancel) must be retryable');
        assert.equal(res.text, 'after-timeout');
      } finally {
        globalThis.setTimeout = origSetTimeout2;
      }
    },
  );
});

test('C2-B-LLM-PROV-06: strictly whitelists finishReason across OpenAI-compatible, Anthropic, and Gemini so no abnormal/unknown finish state ever defaults to stop', async () => {
  // A. OpenAI-compatible
  const openAiCases: Array<{ raw: unknown; expected: 'stop' | 'tool_calls' | 'length' | 'unknown' }> = [
    { raw: 'stop', expected: 'stop' },
    { raw: 'tool_calls', expected: 'tool_calls' },
    { raw: 'length', expected: 'length' },
    { raw: 'content_filter', expected: 'unknown' },
    { raw: null, expected: 'unknown' },
    { raw: undefined, expected: 'unknown' },
    { raw: 'function_call', expected: 'unknown' },
    { raw: 'custom_weird_reason', expected: 'unknown' },
  ];
  for (const { raw, expected } of openAiCases) {
    const res = await withMockFetch(
      (async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-mock',
            choices: [
              {
                ...(raw !== undefined ? { finish_reason: raw } : {}),
                message: { content: '{"findings":[]}' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof globalThis.fetch,
      async () => createLegacyHttpProviderForTest(makeMockProviderConfig('openai-compatible')).chat({ messages: [{ role: 'user', content: 'x' }] }),
    );
    assert.equal(res.finishReason, expected, `OpenAI finish_reason=${String(raw)} must map to ${expected}`);
    if (raw !== 'stop') {
      assert.notEqual(res.finishReason, 'stop', `OpenAI non-stop raw=${String(raw)} must NEVER map to stop`);
    }
  }

  // B. Anthropic
  const anthropicCases: Array<{ raw: unknown; expected: 'stop' | 'tool_calls' | 'length' | 'unknown' }> = [
    { raw: 'end_turn', expected: 'stop' },
    { raw: 'max_tokens', expected: 'length' },
    { raw: 'tool_use', expected: 'tool_calls' },
    { raw: 'stop_sequence', expected: 'unknown' },
    { raw: null, expected: 'unknown' },
    { raw: undefined, expected: 'unknown' },
    { raw: 'unknown_anthropic_reason', expected: 'unknown' },
  ];
  for (const { raw, expected } of anthropicCases) {
    const res = await withMockFetch(
      (async () =>
        new Response(
          JSON.stringify({
            model: 'claude-mock',
            ...(raw !== undefined ? { stop_reason: raw } : {}),
            content: [{ type: 'text', text: '{"findings":[]}' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof globalThis.fetch,
      async () => createLegacyHttpProviderForTest(makeMockProviderConfig('anthropic')).chat({ messages: [{ role: 'user', content: 'x' }] }),
    );
    assert.equal(res.finishReason, expected, `Anthropic stop_reason=${String(raw)} must map to ${expected}`);
    if (raw !== 'end_turn') {
      assert.notEqual(res.finishReason, 'stop', `Anthropic non-end_turn raw=${String(raw)} must NEVER map to stop`);
    }
  }

  // C. Gemini
  const geminiCases: Array<{ raw: unknown; expected: 'stop' | 'length' | 'unknown' }> = [
    { raw: 'STOP', expected: 'stop' },
    { raw: 'MAX_TOKENS', expected: 'length' },
    { raw: 'SAFETY', expected: 'unknown' },
    { raw: 'RECITATION', expected: 'unknown' },
    { raw: 'OTHER', expected: 'unknown' },
    { raw: null, expected: 'unknown' },
    { raw: undefined, expected: 'unknown' },
    { raw: 'PROHIBITED_CONTENT', expected: 'unknown' },
  ];
  for (const { raw, expected } of geminiCases) {
    const res = await withMockFetch(
      (async () =>
        new Response(
          JSON.stringify({
            modelVersion: 'gemini-mock',
            candidates: [
              {
                ...(raw !== undefined ? { finishReason: raw } : {}),
                content: { parts: [{ text: '{"findings":[]}' }] },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof globalThis.fetch,
      async () => createLegacyHttpProviderForTest(makeMockProviderConfig('gemini')).chat({ messages: [{ role: 'user', content: 'x' }] }),
    );
    assert.equal(res.finishReason, expected, `Gemini finishReason=${String(raw)} must map to ${expected}`);
    if (raw !== 'STOP') {
      assert.notEqual(res.finishReason, 'stop', `Gemini non-STOP raw=${String(raw)} must NEVER map to stop`);
    }
  }
});
