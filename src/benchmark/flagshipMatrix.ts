// SPDX-License-Identifier: AGPL-3.0-only
import { modelIdentity } from '../llm/providerResponse.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCircuitContext } from '../analyzer/circuitContext.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/builtinProfiles.ts';
import { parseReviewContent } from '../analyzer/semanticAudit.ts';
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
import { capacitorTask, scoreCapacitorReview } from './vendorMatrixRunner.ts';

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
    const data = parseReviewContent(record.payload.content, cross ? 'cross' : 'SCH');
    // Benchmark evidence must explicitly name its stage, even for legacy providers.
    return cross || (Array.isArray(data.findings) && data.findings.every(f => f.stage === 'SCH'));
  } catch { return false; }
}

// Diagnostic only. The historical targets and hit calculation stay unchanged.
export function assertsFault(text: string, target: RegExp) {
  return target.test(text) &&
    !/\b(?:not|never|false positive|no (?:risk|issue|fault|problem)|properly|adequate|sufficient|correctly|safe|present|populated|connected)\b|不是|并非|没有问题|无风险|已连接|已配置|满足要求/i.test(text) &&
    /\b(?:float(?:s|ing)?|open|missing|absent|without|no|lacks?|insufficient|undersized|unconnected|inadequate|too (?:low|small)|only|needs?)\b|悬空|缺少|未接|不足|缺失|未连接|仅有/i.test(text);
}

export function missingLimiterWording(text: string) {
  return /\b(?:no|without an?) intervening resistor\b/i.test(text) &&
    !/\b(?:series|limiting|ballast) resistor\b|\bresistor (?:is )?present\b|\bvoltage drop\b/i.test(text);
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
  const completed = events.filter(e => e.event === 'LLM_REQUEST_COMPLETED' || e.event === 'LLM_REQUEST_FAILED');
  const crossRequestId = completed.find(e => e.stage === 'cross')?.requestId;
  const attemptDetails = completed.flatMap(e => e.attemptDetails ?? []);
  const usageLowerBound = Object.fromEntries(['inputTokens','outputTokens','reasoningTokens'].map(field =>
    [field, attemptDetails.reduce((n, a) => n + (a.usage?.[field] ?? 0), 0)]));
  const valid = records.filter(r => validRound(r, r.requestId === crossRequestId)).length;
  const sum = (field: 'inputTokens' | 'outputTokens' | 'reasoningTokens') =>
    attemptDetails.length > 0 && attemptDetails.every(a => a.usage?.[field] != null) ? usageLowerBound[field] : null;
  const circuitContext = buildCircuitContext(snapshot, BUILTIN_DATASHEET_PROFILES);
  const checked = result.aiFindings.map(candidate =>
    candidate.verificationStatus === 'REJECTED' && !candidate.rejectionReasons?.every(r => r.startsWith('DUPLICATE_OF_DETERMINISTIC_FINDING:'))
      ? candidate : verifyAiCandidateFinding({ candidate, snapshot, stage: 'SCH', circuitContext, trustedProfiles: BUILTIN_DATASHEET_PROFILES }));
  const pendingGrounded = result.pendingPriorGrounded ?? 0;
  const grounded = checked.filter(f => f.verificationStatus !== 'REJECTED');
  const evidenceRejections = checked.flatMap((f, index) => f.verificationStatus === 'REJECTED'
    ? [{ index, reasons: (f.rejectionReasons ?? []).map(reason => reason.split(':')[0]) }] : []);
  const wordingMisses = grounded.flatMap((f, index) => {
    const text = [f.title, f.evidence].join(' ');
    return missingLimiterWording(text) && !targets[0][1].test(text)
      ? [{ groundedIndex: index, reason: 'possible-missing-limiter' }] : [];
  });
  const hits = targets.filter(([designator, match]) => grounded.some(f =>
    f.designators.includes(designator) && assertsFault([f.title, f.evidence].join(' '), match))).map(([id]) => id);
  const safeText = (value: string) => redactLlmSecrets(value, knownSecrets).slice(0, 1200);
  const failures = result.deterministicFindings.filter(f => f.conclusion === 'FAIL');
  const baseline = failures.length === targets.length && targets.every(([id]) => failures.some(f => f.designators.includes(id)));
  const modelEchoMatches = records.every(record => record.modelEchoMatches === true);
  const processComplete = modelEchoMatches && baseline && result.telemetry.aiExecuted && result.telemetry.aiComplete &&
    !result.telemetry.aiCacheHit && result.telemetry.externalQueryCount === 0 &&
    !failedRequest && attempts > 0 &&
    valid === attempts && result.crossReviewNotes.length > 0;
  const evidenceQualified = grounded.length > 0 && modelEchoMatches && result.reviewCoverage?.stages.SCH?.independent === 'PASS';
  const complete = processComplete && evidenceQualified && hits.length > 0;
  return {
    processComplete, evidenceQualified, targetCount: targets.length, hitCount: hits.length,
    allTargetsMatched: hits.length === targets.length, reviewCoverage: result.reviewCoverage,
    usageLowerBound, usageComplete: attemptDetails.length > 0 && attemptDetails.every(a => a.usage?.inputTokens != null && a.usage?.outputTokens != null),
    attemptDetails,
    fixture: 'MiniDev-Rev1-SCH', boardHash, modelEchoMatches: records.length ? modelEchoMatches : null, status: complete ? 'PASS' : 'UNKNOWN',
    components: snapshot.components.length, nets: snapshot.nets.length,
    deterministicFailures: failures.length, risks: result.deterministicFindings.filter(f => f.conclusion === 'RISK').length,
    attempts, valid, toolCalls: result.telemetry.toolCallCount, error: failedRequest?.errorCode, httpStatus: failedRequest?.httpStatus,
    providerAttempts, evidenceRejections, wordingMisses,
    pendingPriorReviews: result.warnings.filter(w => w.startsWith('PENDING_PRIOR_REVIEW ')),
    candidates: result.aiFindings.length, grounded: grounded.length,
    finalGrounded: grounded.length, pendingGrounded,
    matchedTargets: evidenceQualified && hits.length ? hits : null,
    independentHitTargets: hits,
    citations: grounded.slice(0, 8).map(f => ({ title: safeText(f.title), designators: f.designators.map(safeText),
      nets: f.nets.map(safeText), pins: (f.pins ?? []).map(safeText), evidence: safeText(f.evidence) })),
    crossReviews: result.crossReviewNotes.length, durationMs, inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'), reasoningTokens: sum('reasoningTokens'),
    cacheHit: result.telemetry.aiCacheHit, externalLookups: result.telemetry.externalQueryCount,
  };
}

interface MatrixOptions {
  singleProbe?: boolean; live?: boolean; allowPaid?: boolean; minidev?: boolean; allowExternalUpload?: boolean;
}

export async function runConfiguredMatrix(options: MatrixOptions, env: NodeJS.ProcessEnv = process.env,
  offline?: Required<OpenAiCompatibleProviderDeps>) {
  if (options.live !== true || options.allowPaid !== true) throw new Error('Configured mode requires --live --allow-paid.');
  if ((options.minidev === true) !== (options.allowExternalUpload === true)) throw new Error('Pair --minidev with --allow-external-upload.');
  if (options.singleProbe && options.minidev) throw new Error('Single probe excludes board review.');
  const preset = getVendorPreset(env.OHMWATCH_LLM_PROVIDER);
  if (!preset?.supportsModelDiscovery || !env.OHMWATCH_LLM_MODEL?.trim()) {
    throw new Error('Choose a provider with model discovery and an explicit model ID.');
  }
  const config = resolveLlmConfigFromEnv(env);
  const { model, apiKey } = config;
  if (!(config.native && config.allowCustomEndpoint) && preset.baseUrl && new URL(preset.baseUrl).origin !== new URL(config.endpoint).origin) {
    throw new Error('Use the custom preset for a relay.');
  }
  if (redactLlmSecrets(model, [apiKey]) !== model) throw new Error('Unsafe model ID.');
  const budget = resolveAdaptiveAiReviewBudget({ providerId: preset.id, modelId: model });
  const upstream = createOpenAiCompatibleProvider({ ...config, ...budget, enableWebSearch: false }, offline);
  // Latch before schema/length retries. Even a later cross-review cannot issue another POST.
  let attribution = modelIdentity(preset.id, model);
  let echoFailure: 'model-echo-missing' | 'model-echo-mismatch' | undefined;
  const provider: LLMProvider = {
    providerId: upstream.providerId, model,
    validateConfig: () => upstream.validateConfig(), getCapabilities: () => upstream.getCapabilities(),
    async generate(request) {
      if (!echoFailure) {
        const response = await upstream.generate(request);
        attribution = modelIdentity(preset.id, model, response.echoedModel ?? undefined);
        if (!response.modelEchoed) echoFailure = 'model-echo-missing';
        else if (!attribution.modelEchoMatches) echoFailure = 'model-echo-mismatch';
        else return response;
      }
      throw new LlmGatewayError('LLM_RESPONSE_INVALID', echoFailure, { retryable: false });
    },
  };
  const discovery = await listModels({ providerId: preset.id, endpoint: config.endpoint, apiKey,
    allowCustomEndpoint: config.allowCustomEndpoint, trustedCustomHosts: config.trustedCustomHosts,
    maxResponseBytes: 1048576, timeoutMs: 30000, ...offline });
  const listed = discovery.models.some(id => modelIdentity(preset.id, model, id).modelEchoMatches);
  const base = {
    schemaVersion: 2, capacitorStatus: 'UNKNOWN', boardLiveVerified: false, mode: offline ? 'mock' : 'live', vendor: preset.id, model, protocol: preset.protocol,
    route: config.allowCustomEndpoint ? 'Relay' : 'Direct', reasoning: config.reasoningEffort ?? config.thinkingBudget ?? 'default', task: 'capacitor-derating-v2', taskHash,
    discovery: { http: discovery.statusCode, count: discovery.models.length, listed,
      durationMs: discovery.latencyMs, error: discovery.errorCode },
  };
  if (!listed) return { ...base, ...attribution, liveVerified: false, status: 'UNKNOWN', reason: 'model-not-confirmed' };
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-cap-')));
  const gateway = new ControlledLLMGateway({ enableAiReview: true, provider, store,
    knownSecrets: [apiKey], budget: { ...budget, maxRetries: options.singleProbe ? 0 : 2 } });
  const started = Date.now();
  try {
    const { output } = await gateway.invoke({ taskLabel: 'CIRCUIT_SEMANTIC_REVIEW',
      runId: 'flagship_' + preset.id, untrustedData: poweredTask });
    if (!output) throw new Error('Missing response.');
    const completedBenchmark = existsSync(store.auditLogPath)
      ? readFileSync(store.auditLogPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
        .find(event => event.event === 'LLM_REQUEST_COMPLETED')
      : undefined;
    const { score, strict: passed } = scoreCapacitorReview(output.payload.content, output.payload.summary);
    const benchmark = { status: passed ? 'PASS' : 'FAIL', attemptDetails: completedBenchmark?.attemptDetails, score, ...modelIdentity(preset.id, model, output.echoedModel ?? undefined), durationMs: Date.now() - started,
      inputTokens: output.usage.inputTokens ?? null, outputTokens: output.usage.outputTokens ?? null,
      reasoningTokens: output.usage.reasoningTokens ?? null, attempts: completedBenchmark?.attempts ?? null,
      finishReason: completedBenchmark?.finishReason ?? null, outputChars: completedBenchmark?.outputChars ?? null,
      streamed: completedBenchmark?.streamed ?? null };
    const boardReview = options.minidev === true ? await reviewMiniDev(provider, budget, [apiKey])
      .catch(() => ({ status: 'UNKNOWN', error: 'board-review-incomplete' } as const)) : undefined;
    const mismatch = !benchmark.modelEchoMatches || (boardReview && 'modelEchoMatches' in boardReview && boardReview.modelEchoMatches === false);
    if (echoFailure || mismatch) return { ...base, ...attribution, liveVerified: false, status: 'UNKNOWN', reason: echoFailure ?? 'model-echo-mismatch', benchmark,
      boardReview: boardReview && { ...boardReview, status: 'UNKNOWN', matchedTargets: null } };
    return { ...base, ...attribution, liveVerified: !offline && passed && (!boardReview || boardReview.status === 'PASS'),
      capacitorStatus: benchmark.status, boardLiveVerified: !offline && boardReview?.status === 'PASS',
      status: !passed ? 'FAIL' : boardReview?.status ?? 'PASS', benchmark, boardReview };
  } catch (err) {
    if (echoFailure) return { ...base, ...attribution, liveVerified: false, status: 'UNKNOWN', reason: echoFailure };
    let failedEvent: Record<string, unknown> | undefined;
    try {
      const eventLines = readFileSync(store.auditLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      failedEvent = eventLines.map(line => JSON.parse(line) as Record<string, unknown>)
        .find(event => event.event === 'LLM_REQUEST_FAILED');
    } catch { /* audit metadata is optional when initialization failed */ }
    return { ...base, ...attribution, liveVerified: false, status: 'FAIL',
      reason: err instanceof LlmGatewayError ? err.code : 'validation-or-review',
      http: err instanceof LlmGatewayError ? err.statusCode : undefined,
      attemptDetails: failedEvent?.attemptDetails, firstAttemptReason: failedEvent?.firstAttemptReason,
      durationMs: Date.now() - started, attempts: typeof failedEvent?.attempts === 'number' ? failedEvent.attempts : null };
  }
}
