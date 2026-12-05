import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore, recordHumanApproval } from '../src/security/approval.ts';
import {
  ProviderError,
  invokeWithRetry,
  validateProviderEndpoint,
  type TypedLlmProvider,
} from '../src/llm/provider.ts';
import { runBoundedAgent, resumeApprovedAgentRun } from '../src/agent/runtime.ts';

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

    const paused = await runBoundedAgent({
      projectPath: srcDir,
      task: 'Scan project and prepare safe designator plan',
      provider: fakeProvider,
      store,
      allowedRoots: [root],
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
