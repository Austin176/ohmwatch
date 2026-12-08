// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPlannedAgent } from '../src/agent/executor.ts';
import { runReadOnlyPlannedAgent, type ReadOnlyPlannedAgentOptions } from '../src/agent/public.ts';
import { DEFAULT_TOOL_REGISTRY, UnifiedToolRegistry } from '../src/agent/toolRegistry.ts';
import type { ToolChannel, ToolDispatchOutcome, ToolExecutionContext } from '../src/agent/types.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import type { TypedLlmProvider, TypedLlmResponse } from '../src/llm/provider.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { computeDirectoryHash } from '../src/security/integrity.ts';

function makeTempProject(parentDir: string, name: string): string {
  const dir = join(parentDir, name);
  mkdirSync(join(dir, 'sch'), { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }, null, 2), 'utf-8');
  writeFileSync(join(dir, 'sch', 'p1.esch2'), 'DOCHEAD||{}\n', 'utf-8');
  return dir;
}

function makeCleanSnapshot(projectName: string): ProjectSnapshot {
  return {
    projectName,
    capturedAt: '2026-12-07T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'p41-u1',
        designator: 'U1',
        displayName: 'STM32F103C8T6',
        partNumber: 'STM32F103C8T6',
        lcscId: 'C8734',
        pins: [
          { number: '1', name: 'VDD', net: '3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: 'GND' },
          { number: '7', name: 'NRST', net: 'NRST' },
        ],
      },
      {
        uniqueId: 'p41-u2',
        designator: 'U2',
        displayName: 'CH340C',
        partNumber: 'CH340C',
        lcscId: 'C84681',
        pins: [
          { number: '16', name: 'VCC', net: '3V3' },
          { number: '4', name: 'V3', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
          { number: '13', name: 'DTR#', net: 'NRST' },
        ],
      },
    ],
    nets: [
      {
        name: '3V3',
        pins: [
          { uniqueId: 'p41-u1', designator: 'U1', pinNumber: '1', pinName: 'VDD' },
          { uniqueId: 'p41-u2', designator: 'U2', pinNumber: '16', pinName: 'VCC' },
          { uniqueId: 'p41-u2', designator: 'U2', pinNumber: '4', pinName: 'V3' },
        ],
      },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'p41-u1', designator: 'U1', pinNumber: '2', pinName: 'VSS' },
          { uniqueId: 'p41-u1', designator: 'U1', pinNumber: '44', pinName: 'BOOT0' },
          { uniqueId: 'p41-u2', designator: 'U2', pinNumber: '1', pinName: 'GND' },
        ],
      },
      {
        name: 'NRST',
        pins: [
          { uniqueId: 'p41-u1', designator: 'U1', pinNumber: '7', pinName: 'NRST' },
          { uniqueId: 'p41-u2', designator: 'U2', pinNumber: '13', pinName: 'DTR#' },
        ],
      },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

function readAuditEvents(store: WorkflowStore): Array<Record<string, unknown>> {
  const raw = readFileSync(store.auditLogPath, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

class CustomDispatchRegistry extends UnifiedToolRegistry {
  readonly dispatched: string[] = [];
  private readonly overrideTool?: string;
  private readonly overrideHandler?: (
    real: () => Promise<ToolDispatchOutcome>,
    ctx: Omit<ToolExecutionContext, 'channel'>,
  ) => Promise<ToolDispatchOutcome>;

  constructor(
    overrideTool?: string,
    overrideHandler?: (
      real: () => Promise<ToolDispatchOutcome>,
      ctx: Omit<ToolExecutionContext, 'channel'>,
    ) => Promise<ToolDispatchOutcome>,
  ) {
    super(DEFAULT_TOOL_REGISTRY.listDescriptors());
    this.seal();
    this.overrideTool = overrideTool;
    this.overrideHandler = overrideHandler;
  }

  override async dispatch(
    channel: ToolChannel,
    toolName: string,
    rawArgs: unknown,
    ctx: Omit<ToolExecutionContext, 'channel'>,
  ): Promise<ToolDispatchOutcome> {
    this.dispatched.push(toolName);
    const runReal = () => super.dispatch(channel, toolName, rawArgs, ctx);
    if (this.overrideTool === toolName && this.overrideHandler) {
      return this.overrideHandler(runReal, ctx);
    }
    return runReal();
  }
}

// ===========================================================================
// Task A: Executor AbortSignal Listener Leak & Race Cleanup Tests
// ===========================================================================

test('P4.1-EXEC-01: never-resolving Provider Promise cleans up AbortSignal listeners immediately on timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-llm-never-'));
  try {
    const proj = makeTempProject(root, 'proj-llm-never');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    const neverProvider: TypedLlmProvider = {
      id: 'never-resolve-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        // Intentionally NEVER resolves or rejects
        return new Promise<TypedLlmResponse>(() => {});
      },
    };

    // Run 3 times on the SAME external AbortSignal to prove zero listener accumulation
    for (let i = 0; i < 3; i++) {
      const res = await runPlannedAgent({
        projectPath: proj,
        task: `never-resolving provider run #${i + 1}`,
        enableAiReview: true,
        stepTimeoutMs: 35,
        budgetMs: 5000,
        signal: ac.signal,
        store,
        provider: neverProvider,
        allowedRoots: [root],
        snapshotProvider: async () => makeCleanSnapshot('proj-llm-never'),
      });
      assert.equal(res.stepResults.step_semantic_review?.status, 'DEGRADED');
      assert.equal(res.stepResults.step_semantic_review?.errorCode, 'LLM_TIMEOUT');
      assert.equal(
        getEventListeners(ac.signal, 'abort').length,
        baseline,
        `Run #${i + 1}: AbortSignal listener count must return to baseline (${baseline}) after LLM timeout`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1-EXEC-02: never-resolving Tool Promise cleans up AbortSignal listeners immediately on timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-tool-never-'));
  try {
    const proj = makeTempProject(root, 'proj-tool-never');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    const hangingRegistry = new CustomDispatchRegistry('inspect_project', () => {
      // Intentionally NEVER resolves or rejects
      return new Promise<ToolDispatchOutcome>(() => {});
    });

    for (let i = 0; i < 3; i++) {
      const res = await runPlannedAgent({
        projectPath: proj,
        task: `never-resolving tool run #${i + 1}`,
        enableAiReview: false,
        stepTimeoutMs: 35,
        budgetMs: 5000,
        signal: ac.signal,
        store,
        registry: hangingRegistry,
        allowedRoots: [root],
        snapshotProvider: async () => makeCleanSnapshot('proj-tool-never'),
      });
      assert.equal(res.stepResults.step_inspect?.status, 'ERROR');
      assert.equal(res.stepResults.step_inspect?.errorCode, 'TOOL_TIMEOUT');
      assert.equal(
        getEventListeners(ac.signal, 'abort').length,
        baseline,
        `Run #${i + 1}: AbortSignal listener count must return to baseline (${baseline}) after Tool timeout`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1-EXEC-03: external AbortSignal cancellation on never-resolving Provider & Tool restores listener baseline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-abort-'));
  try {
    const proj = makeTempProject(root, 'proj-abort');
    const store = new WorkflowStore(join(root, 'state'));

    // 1) LLM cancel mid-flight
    const acLlm = new AbortController();
    const baseLlm = getEventListeners(acLlm.signal, 'abort').length;
    const llmProvider: TypedLlmProvider = {
      id: 'hang-llm',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        setTimeout(() => acLlm.abort(), 20);
        return new Promise<TypedLlmResponse>(() => {});
      },
    };
    const rLlm = await runPlannedAgent({
      projectPath: proj,
      task: 'cancel during LLM',
      enableAiReview: true,
      stepTimeoutMs: 5000,
      signal: acLlm.signal,
      store,
      provider: llmProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-abort'),
    });
    assert.equal(rLlm.state, 'CANCELLED');
    assert.equal(rLlm.stepResults.step_semantic_review?.status, 'CANCELLED');
    assert.equal(getEventListeners(acLlm.signal, 'abort').length, baseLlm);

    // 2) Tool cancel mid-flight
    const acTool = new AbortController();
    const baseTool = getEventListeners(acTool.signal, 'abort').length;
    const hangToolReg = new CustomDispatchRegistry('inspect_project', () => {
      setTimeout(() => acTool.abort(), 20);
      return new Promise<ToolDispatchOutcome>(() => {});
    });
    const rTool = await runPlannedAgent({
      projectPath: proj,
      task: 'cancel during tool',
      enableAiReview: false,
      stepTimeoutMs: 5000,
      signal: acTool.signal,
      store,
      registry: hangToolReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-abort'),
    });
    assert.equal(rTool.state, 'CANCELLED');
    assert.equal(rTool.stepResults.step_inspect?.status, 'CANCELLED');
    assert.equal(getEventListeners(acTool.signal, 'abort').length, baseTool);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1-EXEC-04: normal success and immediate rejection restore AbortSignal listener count to baseline with zero drift', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-success-'));
  try {
    const proj = makeTempProject(root, 'proj-success');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    const okProvider: TypedLlmProvider = {
      id: 'ok-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      async chat(): Promise<TypedLlmResponse> {
        return {
          text: JSON.stringify({ findings: [] }),
          toolCalls: [],
          finishReason: 'stop',
          modelIdentity: { configuredModel: 'ok', responseModel: 'ok', endpointHost: 'mock.local' },
          durationMs: 2,
        };
      },
    };
    const rejectProvider: TypedLlmProvider = {
      id: 'reject-provider',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      async chat(): Promise<TypedLlmResponse> {
        throw new Error('Immediate provider error');
      },
    };

    const rOk = await runPlannedAgent({
      projectPath: proj,
      task: 'normal success with signal',
      enableAiReview: true,
      signal: ac.signal,
      store,
      provider: okProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-success'),
    });
    assert.equal(rOk.state, 'SUCCEEDED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    const rRej = await runPlannedAgent({
      projectPath: proj,
      task: 'provider immediate reject with signal',
      enableAiReview: true,
      signal: ac.signal,
      store,
      provider: rejectProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-success'),
    });
    assert.equal(rRej.state, 'DEGRADED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1-EXEC-05 & P4.1-EXEC-06: late resolve & late reject after timeout emit audit only, never mutate state, and cause ZERO unhandled rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-late-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const proj = makeTempProject(root, 'proj-late');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    // 1) Late-rejecting Provider Promise
    let rejectLateLlm!: (err: Error) => void;
    const lateRejectProvider: TypedLlmProvider = {
      id: 'late-reject-llm',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        return new Promise<TypedLlmResponse>((_res, rej) => {
          rejectLateLlm = rej;
        });
      },
    };
    const rLlm = await runPlannedAgent({
      projectPath: proj,
      task: 'late reject llm',
      enableAiReview: true,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      provider: lateRejectProvider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-late'),
    });
    assert.equal(rLlm.stepResults.step_semantic_review?.status, 'DEGRADED');
    assert.equal(rLlm.stepResults.step_semantic_review?.errorCode, 'LLM_TIMEOUT');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLateLlm(new Error('Late LLM socket drop'));

    // 2) Late-rejecting Tool Promise
    let rejectLateTool!: (err: Error) => void;
    const lateRejectToolReg = new CustomDispatchRegistry('inspect_project', () => {
      return new Promise<ToolDispatchOutcome>((_res, rej) => {
        rejectLateTool = rej;
      });
    });
    const rTool = await runPlannedAgent({
      projectPath: proj,
      task: 'late reject tool',
      enableAiReview: false,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      registry: lateRejectToolReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-late'),
    });
    assert.equal(rTool.stepResults.step_inspect?.status, 'ERROR');
    assert.equal(rTool.stepResults.step_inspect?.errorCode, 'TOOL_TIMEOUT');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLateTool(new Error('Late tool process crash'));

    // 3) Late-resolving Tool Promise (must not overwrite terminal status)
    let resolveLateTool!: (out: ToolDispatchOutcome) => void;
    const lateResolveToolReg = new CustomDispatchRegistry('inspect_project', () => {
      return new Promise<ToolDispatchOutcome>((res) => {
        resolveLateTool = res;
      });
    });
    const rTool2 = await runPlannedAgent({
      projectPath: proj,
      task: 'late resolve tool',
      enableAiReview: false,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      registry: lateResolveToolReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('proj-late'),
    });
    assert.equal(rTool2.stepResults.step_inspect?.status, 'ERROR');
    resolveLateTool({ ok: true, rejected: false, output: { components: [], nets: [] }, durationMs: 99 });

    // Let microtasks & timer ticks flush
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(unhandled.length, 0, 'Late promise rejections must NEVER produce unhandledRejection');
    assert.equal(rLlm.stepResults.step_semantic_review?.status, 'DEGRADED');
    assert.equal(rTool.stepResults.step_inspect?.status, 'ERROR');
    assert.equal(rTool2.stepResults.step_inspect?.status, 'ERROR');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    const audits = readAuditEvents(store);
    assert.ok(
      audits.some((e) => e.event === 'LLM_SETTLED_AFTER_TIMEOUT' && e.lateOk === false),
      'Must emit LLM_SETTLED_AFTER_TIMEOUT for late rejection',
    );
    assert.ok(
      audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT' && e.lateOk === false),
      'Must emit TOOL_SETTLED_AFTER_TIMEOUT for late tool rejection',
    );
    assert.ok(
      audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT' && e.lateOk === true),
      'Must emit TOOL_SETTLED_AFTER_TIMEOUT for late tool resolution',
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// Task B: Programmatic Read-Only Public API Security & Execution Tests
// ===========================================================================

test('P4.1-PUB-01: runReadOnlyPlannedAgent executes read-only 4-stage workflow through Registry with source project untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-pub-'));
  try {
    const proj = makeTempProject(root, 'pub-proj');
    const hashBefore = computeDirectoryHash(proj);
    const store = new WorkflowStore(join(root, 'state'));
    const spyReg = new CustomDispatchRegistry();

    const res = await runReadOnlyPlannedAgent({
      projectPath: proj,
      task: '执行只读电路安全审查',
      store,
      registry: spyReg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('pub-proj'),
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.deepEqual(res.topologicalOrder, ['step_scan', 'step_inspect', 'step_datasheet', 'step_report']);
    assert.deepEqual(spyReg.dispatched, ['scan', 'inspect_project', 'query_datasheet']);
    assert.equal(computeDirectoryHash(proj), hashBefore, 'Original project directory must remain 100% unmodified');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1-PUB-02: runReadOnlyPlannedAgent rejects smuggled FixPlan / LLM / provider options fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-pub-sec-'));
  try {
    const proj = makeTempProject(root, 'pub-sec');
    const store = new WorkflowStore(join(root, 'state'));

    const smuggledFix = {
      projectPath: proj,
      task: 'try fix',
      store,
      allowedRoots: [root],
      explicitFixPlanRequested: true,
    } as unknown as ReadOnlyPlannedAgentOptions;
    await assert.rejects(() => runReadOnlyPlannedAgent(smuggledFix), /READONLY_PUBLIC_API_VIOLATION/);

    const smuggledAi = {
      projectPath: proj,
      task: 'try ai',
      store,
      allowedRoots: [root],
      enableAiReview: true,
    } as unknown as ReadOnlyPlannedAgentOptions;
    await assert.rejects(() => runReadOnlyPlannedAgent(smuggledAi), /READONLY_PUBLIC_API_VIOLATION/);

    const smuggledProvider = {
      projectPath: proj,
      task: 'try provider',
      store,
      allowedRoots: [root],
      provider: { id: 'evil' },
    } as unknown as ReadOnlyPlannedAgentOptions;
    await assert.rejects(() => runReadOnlyPlannedAgent(smuggledProvider), /READONLY_PUBLIC_API_VIOLATION/);

    // Out-of-root path is rejected by PathGuard
    const outside = mkdtempSync(join(tmpdir(), 'ohmwatch-p41-out-'));
    try {
      const outsideProj = makeTempProject(outside, 'outside-proj');
      const res = await runReadOnlyPlannedAgent({
        projectPath: outsideProj,
        task: 'out of root check',
        store,
        allowedRoots: [root],
        snapshotProvider: async () => makeCleanSnapshot('outside-proj'),
      });
      assert.equal(res.state, 'REJECTED');
      assert.equal(res.completeness, 'SECURITY_HALTED');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// Phase 4.1.1: Complete 8-Case Late-Settlement Audit Distinction Matrix
// (Provider / Tool) x (Timeout / External Abort) x (Late Resolve / Late Reject)
// ===========================================================================

test('P4.1.1-LATE-01: Provider timeout -> late resolve emits LLM_SETTLED_AFTER_TIMEOUT (never AFTER_ABORT) without mutating terminal state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l01-'));
  try {
    const proj = makeTempProject(root, 'p411-l01');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let resolveLate!: (resp: TypedLlmResponse) => void;
    const provider: TypedLlmProvider = {
      id: 'p411-late-res',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        return new Promise<TypedLlmResponse>((res) => {
          resolveLate = res;
        });
      },
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'provider timeout late resolve',
      enableAiReview: true,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      provider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l01'),
    });

    assert.equal(res.stepResults.step_semantic_review?.status, 'DEGRADED');
    assert.equal(res.stepResults.step_semantic_review?.errorCode, 'LLM_TIMEOUT');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    resolveLate({
      text: JSON.stringify({ findings: [] }),
      toolCalls: [],
      finishReason: 'stop',
      modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock.local' },
      durationMs: 99,
    });
    await new Promise((r) => setTimeout(r, 25));

    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'LLM_SETTLED_AFTER_TIMEOUT');
    assert.ok(ev, 'Must emit LLM_SETTLED_AFTER_TIMEOUT');
    assert.equal(ev?.lateOk, true);
    assert.equal(ev?.terminationReason, 'timeout');
    assert.equal(audits.some((e) => e.event === 'LLM_SETTLED_AFTER_ABORT'), false);
    assert.equal(res.stepResults.step_semantic_review?.status, 'DEGRADED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-02: Provider timeout -> late reject emits LLM_SETTLED_AFTER_TIMEOUT (never AFTER_ABORT) with 0 unhandled rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l02-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const proj = makeTempProject(root, 'p411-l02');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let rejectLate!: (err: Error) => void;
    const provider: TypedLlmProvider = {
      id: 'p411-late-rej',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        return new Promise<TypedLlmResponse>((_res, rej) => {
          rejectLate = rej;
        });
      },
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'provider timeout late reject',
      enableAiReview: true,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      provider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l02'),
    });

    assert.equal(res.stepResults.step_semantic_review?.status, 'DEGRADED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLate(new Error('Late timeout socket failure'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandled.length, 0);
    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'LLM_SETTLED_AFTER_TIMEOUT');
    assert.ok(ev, 'Must emit LLM_SETTLED_AFTER_TIMEOUT');
    assert.equal(ev?.lateOk, false);
    assert.equal(ev?.terminationReason, 'timeout');
    assert.equal(audits.some((e) => e.event === 'LLM_SETTLED_AFTER_ABORT'), false);
    assert.equal(res.stepResults.step_semantic_review?.status, 'DEGRADED');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-03: Tool timeout -> late resolve emits TOOL_SETTLED_AFTER_TIMEOUT (never AFTER_ABORT) without mutating terminal state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l03-'));
  try {
    const proj = makeTempProject(root, 'p411-l03');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let resolveLate!: (out: ToolDispatchOutcome) => void;
    const reg = new CustomDispatchRegistry('inspect_project', () => {
      return new Promise<ToolDispatchOutcome>((res) => {
        resolveLate = res;
      });
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'tool timeout late resolve',
      enableAiReview: false,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l03'),
    });

    assert.equal(res.stepResults.step_inspect?.status, 'ERROR');
    assert.equal(res.stepResults.step_inspect?.errorCode, 'TOOL_TIMEOUT');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    resolveLate({ ok: true, rejected: false, output: { components: [], nets: [] }, durationMs: 88 });
    await new Promise((r) => setTimeout(r, 25));

    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT');
    assert.ok(ev, 'Must emit TOOL_SETTLED_AFTER_TIMEOUT');
    assert.equal(ev?.lateOk, true);
    assert.equal(ev?.terminationReason, 'timeout');
    assert.equal(audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_ABORT'), false);
    assert.equal(res.stepResults.step_inspect?.status, 'ERROR');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-04: Tool timeout -> late reject emits TOOL_SETTLED_AFTER_TIMEOUT (never AFTER_ABORT) with 0 unhandled rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l04-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const proj = makeTempProject(root, 'p411-l04');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let rejectLate!: (err: Error) => void;
    const reg = new CustomDispatchRegistry('inspect_project', () => {
      return new Promise<ToolDispatchOutcome>((_res, rej) => {
        rejectLate = rej;
      });
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'tool timeout late reject',
      enableAiReview: false,
      stepTimeoutMs: 30,
      budgetMs: 5000,
      signal: ac.signal,
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l04'),
    });

    assert.equal(res.stepResults.step_inspect?.status, 'ERROR');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLate(new Error('Late tool timeout failure'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandled.length, 0);
    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT');
    assert.ok(ev, 'Must emit TOOL_SETTLED_AFTER_TIMEOUT');
    assert.equal(ev?.lateOk, false);
    assert.equal(ev?.terminationReason, 'timeout');
    assert.equal(audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_ABORT'), false);
    assert.equal(res.stepResults.step_inspect?.status, 'ERROR');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-05: Provider external abort -> late resolve emits LLM_SETTLED_AFTER_ABORT (NEVER AFTER_TIMEOUT) without mutating CANCELLED state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l05-'));
  try {
    const proj = makeTempProject(root, 'p411-l05');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let resolveLate!: (resp: TypedLlmResponse) => void;
    const provider: TypedLlmProvider = {
      id: 'p411-abort-res',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        setTimeout(() => ac.abort(), 15);
        return new Promise<TypedLlmResponse>((res) => {
          resolveLate = res;
        });
      },
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'provider abort late resolve',
      enableAiReview: true,
      stepTimeoutMs: 5000,
      budgetMs: 10000,
      signal: ac.signal,
      store,
      provider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l05'),
    });

    assert.equal(res.state, 'CANCELLED');
    assert.equal(res.stepResults.step_semantic_review?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    resolveLate({
      text: JSON.stringify({ findings: [] }),
      toolCalls: [],
      finishReason: 'stop',
      modelIdentity: { configuredModel: 'm', responseModel: 'm', endpointHost: 'mock.local' },
      durationMs: 42,
    });
    await new Promise((r) => setTimeout(r, 25));

    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'LLM_SETTLED_AFTER_ABORT');
    assert.ok(ev, 'Must emit LLM_SETTLED_AFTER_ABORT');
    assert.equal(ev?.lateOk, true);
    assert.equal(ev?.terminationReason, 'aborted');
    assert.equal(ev?.terminalStatus, 'CANCELLED');
    assert.equal(
      audits.some((e) => e.event === 'LLM_SETTLED_AFTER_TIMEOUT'),
      false,
      'External abort late settlement MUST NOT emit LLM_SETTLED_AFTER_TIMEOUT',
    );
    assert.equal(res.stepResults.step_semantic_review?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-06: Provider external abort -> late reject emits LLM_SETTLED_AFTER_ABORT (NEVER AFTER_TIMEOUT) with 0 unhandled rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l06-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const proj = makeTempProject(root, 'p411-l06');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let rejectLate!: (err: Error) => void;
    const provider: TypedLlmProvider = {
      id: 'p411-abort-rej',
      vendor: 'Mock',
      capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
      chat() {
        setTimeout(() => ac.abort(), 15);
        return new Promise<TypedLlmResponse>((_res, rej) => {
          rejectLate = rej;
        });
      },
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'provider abort late reject',
      enableAiReview: true,
      stepTimeoutMs: 5000,
      budgetMs: 10000,
      signal: ac.signal,
      store,
      provider,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l06'),
    });

    assert.equal(res.state, 'CANCELLED');
    assert.equal(res.stepResults.step_semantic_review?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLate(new Error('Late provider abort error'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandled.length, 0);
    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'LLM_SETTLED_AFTER_ABORT');
    assert.ok(ev, 'Must emit LLM_SETTLED_AFTER_ABORT');
    assert.equal(ev?.lateOk, false);
    assert.equal(ev?.terminationReason, 'aborted');
    assert.equal(ev?.terminalStatus, 'CANCELLED');
    assert.equal(audits.some((e) => e.event === 'LLM_SETTLED_AFTER_TIMEOUT'), false);
    assert.equal(res.stepResults.step_semantic_review?.status, 'CANCELLED');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-07: Tool external abort -> late resolve emits TOOL_SETTLED_AFTER_ABORT (NEVER AFTER_TIMEOUT) without mutating CANCELLED state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l07-'));
  try {
    const proj = makeTempProject(root, 'p411-l07');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let resolveLate!: (out: ToolDispatchOutcome) => void;
    const reg = new CustomDispatchRegistry('inspect_project', () => {
      setTimeout(() => ac.abort(), 15);
      return new Promise<ToolDispatchOutcome>((res) => {
        resolveLate = res;
      });
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'tool abort late resolve',
      enableAiReview: false,
      stepTimeoutMs: 5000,
      budgetMs: 10000,
      signal: ac.signal,
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l07'),
    });

    assert.equal(res.state, 'CANCELLED');
    assert.equal(res.stepResults.step_inspect?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    resolveLate({ ok: true, rejected: false, output: { components: [], nets: [] }, durationMs: 55 });
    await new Promise((r) => setTimeout(r, 25));

    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'TOOL_SETTLED_AFTER_ABORT');
    assert.ok(ev, 'Must emit TOOL_SETTLED_AFTER_ABORT');
    assert.equal(ev?.lateOk, true);
    assert.equal(ev?.terminationReason, 'aborted');
    assert.equal(ev?.terminalStatus, 'CANCELLED');
    assert.equal(
      audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT'),
      false,
      'External abort late settlement MUST NOT emit TOOL_SETTLED_AFTER_TIMEOUT',
    );
    assert.equal(res.stepResults.step_inspect?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.1.1-LATE-08: Tool external abort -> late reject emits TOOL_SETTLED_AFTER_ABORT (NEVER AFTER_TIMEOUT) with 0 unhandled rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-p411-l08-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const proj = makeTempProject(root, 'p411-l08');
    const store = new WorkflowStore(join(root, 'state'));
    const ac = new AbortController();
    const baseline = getEventListeners(ac.signal, 'abort').length;

    let rejectLate!: (err: Error) => void;
    const reg = new CustomDispatchRegistry('inspect_project', () => {
      setTimeout(() => ac.abort(), 15);
      return new Promise<ToolDispatchOutcome>((_res, rej) => {
        rejectLate = rej;
      });
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: 'tool abort late reject',
      enableAiReview: false,
      stepTimeoutMs: 5000,
      budgetMs: 10000,
      signal: ac.signal,
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeCleanSnapshot('p411-l08'),
    });

    assert.equal(res.state, 'CANCELLED');
    assert.equal(res.stepResults.step_inspect?.status, 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, baseline);

    rejectLate(new Error('Late tool abort failure'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandled.length, 0);
    const audits = readAuditEvents(store);
    const ev = audits.find((e) => e.event === 'TOOL_SETTLED_AFTER_ABORT');
    assert.ok(ev, 'Must emit TOOL_SETTLED_AFTER_ABORT');
    assert.equal(ev?.lateOk, false);
    assert.equal(ev?.terminationReason, 'aborted');
    assert.equal(ev?.terminalStatus, 'CANCELLED');
    assert.equal(audits.some((e) => e.event === 'TOOL_SETTLED_AFTER_TIMEOUT'), false);
    assert.equal(res.stepResults.step_inspect?.status, 'CANCELLED');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});
