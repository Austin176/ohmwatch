// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { createOpenAiCompatibleProvider } from '../../src/llm/providerFactory.ts';
import { nativeDefaults, nativeProtocol, resolveLlmConfigFromEnv } from '../../src/llm/providerConfig.ts';
import { generateText } from 'ai';
import { resolveAdaptiveAiReviewBudget } from '../../src/llm/modelPolicy.ts';
import { getVendorPreset } from '../../src/llm/vendorRegistry.ts';
import type { DualEngineReviewResult } from '../../src/ai/dualEngineReview.ts';
import type { LLMProvider, LlmGenerateRequest, LlmGenerateResponse } from '../../src/llm/providerResponse.ts';

export { resolveAdaptiveAiReviewBudget };

export type AiSdkLanguageModel = Parameters<typeof generateText>[0]['model'];

export interface AiSdkProviderParams {
  providerId: string;
  modelId: string;
  endpoint: string;
  model: AiSdkLanguageModel;
  timeoutMs?: number;
  maxOutputTokens?: number;
  generateTextFn?: typeof generateText;
}

function mapFinishReason(raw: unknown): LlmGenerateResponse['finishReason'] {
  switch (raw) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'content-filter':
      return 'content_filter';
    case 'tool-calls':
      return 'tool_calls';
    case 'error':
      return 'error';
    default:
      return 'unknown';
  }
}

export function createAiSdkControlledProvider(params: AiSdkProviderParams): LLMProvider {
  const providerId = params.providerId.trim() || 'openai-compatible';
  const modelId = params.modelId.trim();
  const endpoint = params.endpoint.trim() || 'https://api.openai.com/v1';
  const runGenerateText = params.generateTextFn ?? generateText;
  const adaptive = resolveAdaptiveAiReviewBudget({ providerId, modelId });
  const capTimeoutMs = params.timeoutMs ?? adaptive.timeoutMs;
  const capMaxOutputTokens = params.maxOutputTokens ?? adaptive.maxOutputTokens;

  return {
    providerId,
    model: modelId,
    validateConfig() {
      const errors: string[] = [];
      if (!providerId) errors.push('Missing providerId');
      if (!modelId) errors.push('Missing modelId');
      return { valid: errors.length === 0, errors };
    },
    getCapabilities() {
      return {
        providerType: 'openai-compatible',
        endpoint,
        model: modelId,
        apiProtocolVersion: 'ai-sdk-v1',
        structuredOutputMode: 'json_object',
        supportsTools: false,
        timeoutMs: capTimeoutMs,
        maxOutputTokens: capMaxOutputTokens,
      };
    },
    async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      const started = Date.now();
      const timeoutSignal = AbortSignal.timeout(Math.min(request.timeoutMs, capTimeoutMs));
      const abortSignal = request.abortSignal
        ? AbortSignal.any([timeoutSignal, request.abortSignal])
        : timeoutSignal;

      const resp = await runGenerateText({
        model: params.model,
        system: request.systemPrompt,
        prompt: request.userPrompt,
        maxOutputTokens: Math.min(request.maxOutputTokens, capMaxOutputTokens),
        maxRetries: 0,
        abortSignal,
      });

      const content = typeof resp.text === 'string' ? resp.text : '';
      const responseHash = createHash('sha256').update(content, 'utf-8').digest('hex');
      const toolCallsPresent = Array.isArray(resp.toolCalls) && resp.toolCalls.length > 0;

      return {
        requestId: request.requestId,
        providerId,
        model: modelId,
        content,
        finishReason: mapFinishReason(resp.finishReason),
        usage: {
          inputTokens: resp.usage?.inputTokens,
          outputTokens: resp.usage?.outputTokens,
        },
        latencyMs: Date.now() - started,
        responseHash,
        toolCallsPresent,
      };
    },
  };
}

export function resolveReviewProviderMeta(
  cfg: { provider?: string; protocol?: string; model?: string; baseUrl?: string },
  fallbackCatalog: ReadonlyArray<{ id: string; baseUrl: string }>,
): { providerId: string; modelId: string; endpoint: string } {
  const native = nativeProtocol(cfg.provider) ?? nativeProtocol(cfg.protocol);
  const providerId = getVendorPreset(cfg.provider)?.id ?? (cfg.provider?.trim().toLowerCase() || native || 'deepseek');
  const defaults = native && nativeDefaults[native];
  const preset = getVendorPreset(providerId);
  const modelId = cfg.model?.trim() || (native === 'azure' && process.env.AZURE_OPENAI_DEPLOYMENT) || (defaults?.model ?? preset?.defaultModel ?? '');
  const defaultBase = native === 'azure' ? process.env.AZURE_OPENAI_ENDPOINT || ''
    : defaults?.endpoint ?? (providerId === 'ollama' ? 'http://127.0.0.1:11434/v1'
      : fallbackCatalog.find(p => p.id === providerId)?.baseUrl || preset?.baseUrl || '');
  const endpoint = cfg.baseUrl?.trim() || defaultBase;
  return { providerId, modelId, endpoint };
}

/** Review and connection checks use identical validation, credentials and wire protocol. */
export function createReviewProvider(
  cfg: { provider: string; protocol?: string; apiKey?: string; reasoningEffort?: string; thinkingBudget?: number; includeThoughts?: boolean; enableWebSearch?: boolean },
  meta: ReturnType<typeof resolveReviewProviderMeta>,
  budget: { timeoutMs: number; maxOutputTokens: number },
  env: NodeJS.ProcessEnv = process.env,
  crossReview = false,
) {
  const provider = nativeProtocol(cfg.provider) ?? nativeProtocol(cfg.protocol) ?? meta.providerId;
  // A client-supplied envKey must never be used to look up arbitrary process secrets.
  const config = resolveLlmConfigFromEnv({
    ...env,
    OHMWATCH_LLM_PROVIDER: provider,
    OHMWATCH_LLM_DEPLOYMENT_MODEL: crossReview ? undefined : env.OHMWATCH_LLM_DEPLOYMENT_MODEL,
    OHMWATCH_LLM_REASONING_EFFORT: crossReview ? undefined : cfg.reasoningEffort ?? env.OHMWATCH_LLM_REASONING_EFFORT,
    OHMWATCH_LLM_THINKING_BUDGET: crossReview ? undefined : cfg.thinkingBudget === undefined ? env.OHMWATCH_LLM_THINKING_BUDGET : String(cfg.thinkingBudget),
    OHMWATCH_LLM_INCLUDE_THOUGHTS: crossReview ? undefined : cfg.includeThoughts === undefined ? env.OHMWATCH_LLM_INCLUDE_THOUGHTS : String(cfg.includeThoughts),
    ...(cfg.apiKey?.trim() && { OHMWATCH_LLM_API_KEY: cfg.apiKey.trim() }),
    OHMWATCH_LLM_MODEL: meta.modelId,
    OHMWATCH_LLM_ENDPOINT: meta.endpoint,
    OHMWATCH_LLM_ENABLE_WEB_SEARCH: cfg.enableWebSearch ? '1' : '0',
  });
  return createOpenAiCompatibleProvider({ ...config, ...budget });
}

export function mapDualEngineFindingsForUi(
  review: DualEngineReviewResult,
  meta: { provider: string; model: string; crossReviewModel?: string },
) {
  const findings = review.aiFindings
    .filter((f) => f.verificationStatus !== 'REJECTED')
    .map((f) => {
      const isStrong = f.verificationStatus === 'VERIFIED' || f.verificationStatus === 'SUPPORTED_RISK';
      const evidenceParts = [f.evidence, ...f.verificationBasis].map((s) => s?.trim()).filter(Boolean);
      return {
        ruleId: f.ruleId || f.id,
        severity: isStrong ? ('medium' as const) : ('info' as const),
        conclusion: isStrong ? ('RISK' as const) : ('UNKNOWN' as const),
        stage: f.stage,
        category: f.category,
        title: `[${f.verificationStatus}] ${f.title}`,
        evidence: Array.from(new Set(evidenceParts)).join('；'),
        suggestion: f.recommendedVerification,
        designators: f.designators,
        nets: f.nets,
        source: 'ai-semantic' as const,
        autoFixable: false as const,
        verificationStatus: f.verificationStatus,
        verificationBasis: f.verificationBasis,
        discoveryReason: f.discoveryReason,
        knownFacts: f.knownFacts,
        missingFacts: f.missingFacts,
        legalAlternatives: f.legalAlternatives,
        toolEvidenceUsed: f.toolEvidenceUsed,
      };
    });

  return {
    findings,
    aiComplete: review.telemetry.aiComplete === true,
    reviewCoverage: review.reviewCoverage,
    warnings: review.warnings,
    durationMs: review.telemetry.durationMs,
    model: meta.model,
    provider: meta.provider,
    crossReviewModel: meta.crossReviewModel || review.telemetry.crossReviewModel || meta.model,
    webSearchEnabled: Boolean(review.telemetry.webSearchEnabled),
    crossReviewNotes: review.crossReviewNotes,
    toolCalls: review.toolCalls,
    investigationPacket: review.investigationPacket,
    stats: {
      rawCount: review.aiFindings.length,
      droppedHallucinations: review.aiRejectedFindings.length,
      droppedDuplicates: 0,
      keptCount: findings.length,
      verifiedCount: review.aiVerifiedFindings.length,
      supportedRiskCount: review.aiSupportedRisks.length,
      hypothesisCount: review.aiHypotheses.length,
      crossReviewCount: review.crossReviewNotes.length,
      toolCallCount: review.toolCalls.length,
    },
  };
}
