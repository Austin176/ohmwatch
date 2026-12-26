// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDualEngineHardwareReview } from '../ai/dualEngineReview.ts';
import { verifyAiCandidateFinding } from '../ai/findingVerifier.ts';
import { collectOfflineSnapshotFromProject } from '../collector/offlineEdaParser.ts';
import { ControlledLLMGateway } from '../llm/controlledGateway.ts';
import { listModels } from '../llm/modelDiscovery.ts';
import { resolveAdaptiveAiReviewBudget } from '../llm/modelPolicy.ts';
import { resolveLlmConfigFromEnv } from '../llm/providerConfig.ts';
import { LlmGatewayError, redactLlmSecrets } from '../llm/providerErrors.ts';
import { createOpenAiCompatibleProvider } from '../llm/providerFactory.ts';
import type { LLMProvider, UntrustedAiOutputRecord } from '../llm/providerResponse.ts';
import type { OpenAiCompatibleProviderDeps } from '../llm/providers/openaiCompatibleProvider.ts';
import { getVendorPreset } from '../llm/vendorRegistry.ts';
import { WorkflowStore } from '../security/approval.ts';
import { capacitorTask, scoreFindings } from './vendorMatrixRunner.ts';

// Version 1 described only two capacitors. Its missing source was a legitimate second finding.
const poweredTask = {
  ...capacitorTask,
  boundaryConditions: { source: 'External regulated 5 V DC supply across +5V and GND', load: 'External to this subcircuit' },
};
const taskHash = createHash('sha256').update(JSON.stringify(poweredTask)).digest('hex');
const board = fileURLToPath(new URL('../../showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2', import.meta.url));
const boardHash = '9828d86d577c9cd5447dd31bd3969b70809b8b9799ec1cd9e488001f2adb72ef';
const digest = () => createHash('sha256').update(readFileSync(board)).digest('hex');
const targets = [
  ['LED1', /current.limit|series resist|限流/i],
  ['U1', /BOOT0/i],
  ['U2', /\bV3\b/i],
  ['U3', /input.*cap|VIN.*cap|输入.*电容|200\s*nF|bulk capacitance.*\+5V/i],
] as const;

function validRound(record: UntrustedAiOutputRecord, cross: boolean): boolean {
  try {
    const data = JSON.parse(record.payload.content);
    const refs = (items: unknown) => Array.isArray(items) && items.every(x => typeof x === 'string' && x.trim());
    return cross
      ? Array.isArray(data?.reviews) && data.reviews.every((r: Record<string, unknown>) =>
        typeof r?.ruleId === 'string' && refs(r.designators) && typeof r.rationale === 'string' &&
        ['confirmed', 'possible_false_positive', 'needs_more_evidence', 'shared_root_cause'].includes(String(r.assessment)))
      : Array.isArray(data?.toolRequests) && Array.isArray(data.findings) &&
        data.toolRequests.every((t: Record<string, unknown>) => typeof t?.tool === 'string' && t.args && typeof t.args === 'object' && !Array.isArray(t.args)) &&
        data.findings.every((f: Record<string, unknown>) => f?.stage === 'SCH' && typeof f.title === 'string' &&
          typeof f.evidence === 'string' && refs(f.designators) && refs(f.nets) && (f.pins === undefined || refs(f.pins)));
  } catch { return false; }
}

async function reviewMiniDev(provider: LLMProvider, budget: ReturnType<typeof resolveAdaptiveAiReviewBudget>, knownSecrets: ReadonlyArray<string>) {
  const started = Date.now();
  if (digest() !== boardHash) throw new Error('Unexpected benchmark fixture.');
  const snapshot = collectOfflineSnapshotFromProject(board);
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-board-')));
  const result = await runDualEngineHardwareReview(snapshot, {
    mode: 'deep', stages: ['SCH'], enableAiReview: true, allowExternalTransmission: true, store,
    sourceOptions: { offlineOnly: true }, enableWebSearch: false, dynamicCacheDir: join(store.stateDir, 'dynamic'),
    // A factory without a cache identity forces an independent review for every run.
    provider: () => provider, maxAiRounds: 2,
    aiBudget: { ...budget, maxInputBytes: 65536, maxInputTokens: 32768, maxRetries: 2 },
  });
  const durationMs = Date.now() - started;
  if (digest() !== boardHash) throw new Error('Benchmark fixture changed.');
  const events = existsSync(store.auditLogPath)
    ? readFileSync(store.auditLogPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)) : [];
  const requests = events.filter(e => e.event === 'LLM_REQUEST_STARTED');
  const attempts = requests.length;
  const failedRequest = events.find(e => e.event === 'LLM_REQUEST_FAILED');
  const providerAttempts = events.filter(e => e.event === 'LLM_REQUEST_COMPLETED' || e.event === 'LLM_REQUEST_FAILED')
    .reduce((sum, e) => sum + (typeof e.attempts === 'number' ? e.attempts : 0), 0);
  const records = events.filter(e => e.event === 'LLM_REQUEST_COMPLETED')
    .map(e => store.getUntrustedLlmOutput<UntrustedAiOutputRecord>(e.requestId)!);
  // A failed independent round has a request but no record. Match the final cross-review by ID.
  const crossRequestId = result.crossReviewNotes.length > 0 ? requests.at(-1)?.requestId : undefined;
  const valid = records.filter(r => validRound(r, r.requestId === crossRequestId)).length;
  const sum = (field: 'inputTokens' | 'outputTokens' | 'reasoningTokens') =>
    records.length === attempts && attempts > 0 && records.every(r => r.usage[field] !== undefined)
      ? records.reduce((n, r) => n + r.usage[field]!, 0) : null;
  // Recheck the independent candidates without duplicate suppression. Cross-review sees
  // the deterministic answers, so it cannot contribute to independent recall.
  const grounded = result.aiFindings.filter(candidate =>
    verifyAiCandidateFinding({ candidate, snapshot, stage: 'SCH' }).verificationStatus !== 'REJECTED');
  const hits = targets.filter(([designator, match]) => grounded.some(f =>
    f.designators.includes(designator) && match.test([f.title, f.evidence].join(' ')))).map(([id]) => id);
  const safeText = (value: string) => redactLlmSecrets(value, knownSecrets).slice(0, 1200);
  const failures = result.deterministicFindings.filter(f => f.conclusion === 'FAIL');
  const baseline = failures.length === targets.length && targets.every(([id]) => failures.some(f => f.designators.includes(id)));
  const complete = baseline && result.telemetry.aiExecuted && result.telemetry.aiComplete &&
    !result.telemetry.aiCacheHit && result.telemetry.externalQueryCount === 0 &&
    attempts === 3 && valid === attempts && result.crossReviewNotes.length > 0;
  return {
    fixture: 'MiniDev-Rev1-SCH', boardHash, status: complete ? 'PASS' : 'UNKNOWN',
    components: snapshot.components.length, nets: snapshot.nets.length,
    deterministicFailures: failures.length, risks: result.deterministicFindings.filter(f => f.conclusion === 'RISK').length,
    attempts, valid, toolCalls: result.telemetry.toolCallCount, error: failedRequest?.errorCode, httpStatus: failedRequest?.httpStatus,
    providerAttempts,
    candidates: result.aiFindings.length, grounded: grounded.length,
    matchedTargets: complete ? hits : null,
    independentHitTargets: hits,
    citations: grounded.slice(0, 8).map(f => ({ title: safeText(f.title), designators: f.designators.map(safeText),
      nets: f.nets.map(safeText), pins: (f.pins ?? []).map(safeText), evidence: safeText(f.evidence) })),
    crossReviews: result.crossReviewNotes.length, durationMs, inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'), reasoningTokens: sum('reasoningTokens'),
    cacheHit: result.telemetry.aiCacheHit, externalLookups: result.telemetry.externalQueryCount,
  };
}

interface MatrixOptions {
  live?: boolean; allowPaid?: boolean; minidev?: boolean; allowExternalUpload?: boolean;
}

export async function runConfiguredMatrix(options: MatrixOptions, env: NodeJS.ProcessEnv = process.env,
  offline?: Required<OpenAiCompatibleProviderDeps>) {
  if (options.live !== true || options.allowPaid !== true) throw new Error('Configured mode requires --live --allow-paid.');
  if ((options.minidev === true) !== (options.allowExternalUpload === true)) throw new Error('Pair --minidev with --allow-external-upload.');
  const preset = getVendorPreset(env.OHMWATCH_LLM_PROVIDER);
  if (!preset?.supportsModelDiscovery || !env.OHMWATCH_LLM_MODEL?.trim()) {
    throw new Error('Choose a provider with model discovery and an explicit model ID.');
  }
  const config = resolveLlmConfigFromEnv(env);
  const { model, apiKey } = config;
  if (preset.baseUrl && new URL(preset.baseUrl).origin !== new URL(config.endpoint).origin) {
    throw new Error('Use the custom preset for a relay.');
  }
  if (redactLlmSecrets(model, [apiKey]) !== model) throw new Error('Unsafe model ID.');
  const budget = resolveAdaptiveAiReviewBudget({ providerId: preset.id, modelId: model });
  const provider = createOpenAiCompatibleProvider({ ...config, ...budget, enableWebSearch: false }, offline);
  const discovery = await listModels({ providerId: preset.id, endpoint: config.endpoint, apiKey,
    allowCustomEndpoint: config.allowCustomEndpoint, trustedCustomHosts: config.trustedCustomHosts,
    maxResponseBytes: 1048576, timeoutMs: 30000, ...offline });
  const listed = discovery.models.includes(model);
  const base = {
    schemaVersion: 2, mode: offline ? 'mock' : 'live', vendor: preset.id, model, task: 'capacitor-derating-v2', taskHash,
    discovery: { http: discovery.statusCode, count: discovery.models.length, listed,
      durationMs: discovery.latencyMs, error: discovery.errorCode },
  };
  if (!listed) return { ...base, liveVerified: false, status: 'UNKNOWN', reason: 'model-not-confirmed' };
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-cap-')));
  const gateway = new ControlledLLMGateway({ enableAiReview: true, provider, store,
    knownSecrets: [apiKey], budget: { ...budget, maxRetries: 2 } });
  const started = Date.now();
  try {
    const { output } = await gateway.invoke({ taskLabel: 'CIRCUIT_SEMANTIC_REVIEW',
      runId: 'flagship_' + preset.id, untrustedData: poweredTask });
    if (!output) throw new Error('Missing response.');
    const completedBenchmark = existsSync(store.auditLogPath)
      ? readFileSync(store.auditLogPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
        .find(event => event.event === 'LLM_REQUEST_COMPLETED')
      : undefined;
    const score = scoreFindings(output.payload.content);
    const passed = score.tp === 1 && score.fp === 0;
    const benchmark = { score, modelEchoMatches: output.model === model, durationMs: Date.now() - started,
      inputTokens: output.usage.inputTokens ?? null, outputTokens: output.usage.outputTokens ?? null,
      reasoningTokens: output.usage.reasoningTokens ?? null, attempts: completedBenchmark?.attempts ?? null,
      finishReason: completedBenchmark?.finishReason ?? null, outputChars: completedBenchmark?.outputChars ?? null,
      streamed: completedBenchmark?.streamed ?? null };
    const boardReview = options.minidev === true ? await reviewMiniDev(provider, budget, [apiKey])
      .catch(() => ({ status: 'UNKNOWN', error: 'board-review-incomplete' } as const)) : undefined;
    return { ...base, liveVerified: !offline && passed, status: passed ? 'PASS' : 'FAIL', benchmark, boardReview };
  } catch (err) {
    let failedEvent: Record<string, unknown> | undefined;
    try {
      const eventLines = readFileSync(store.auditLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      failedEvent = eventLines.map(line => JSON.parse(line) as Record<string, unknown>)
        .find(event => event.event === 'LLM_REQUEST_FAILED');
    } catch { /* audit metadata is optional when initialization failed */ }
    return { ...base, liveVerified: false, status: 'FAIL',
      reason: err instanceof LlmGatewayError ? err.code : 'validation-or-review',
      http: err instanceof LlmGatewayError ? err.statusCode : undefined,
      durationMs: Date.now() - started, attempts: typeof failedEvent?.attempts === 'number' ? failedEvent.attempts : null };
  }
}
