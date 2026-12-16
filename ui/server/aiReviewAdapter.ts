// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { generateText } from 'ai';
import type { DualEngineReviewResult } from '../../src/ai/dualEngineReview.ts';
import type { LLMProvider, LlmGenerateRequest, LlmGenerateResponse } from '../../src/llm/providerResponse.ts';

export type AiSdkLanguageModel = Parameters<typeof generateText>[0]['model'];

export interface AiSdkProviderParams {
  providerId: string;
  modelId: string;
  endpoint: string;
  model: AiSdkLanguageModel;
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
        timeoutMs: 30_000,
        maxOutputTokens: 4096,
      };
    },
    async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      const started = Date.now();
      const timeoutSignal = AbortSignal.timeout(request.timeoutMs);
      const abortSignal = request.abortSignal
        ? AbortSignal.any([timeoutSignal, request.abortSignal])
        : timeoutSignal;

      const resp = await runGenerateText({
        model: params.model,
        system: request.systemPrompt,
        prompt: request.userPrompt,
        maxOutputTokens: request.maxOutputTokens,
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
  cfg: { provider?: string; model?: string; baseUrl?: string },
  fallbackCatalog: ReadonlyArray<{ id: string; baseUrl: string }>,
): { providerId: string; modelId: string; endpoint: string } {
  const providerId = (cfg.provider || 'deepseek').trim().toLowerCase() || 'deepseek';
  const modelId = (cfg.model || 'deepseek-flash').trim() || 'deepseek-flash';
  const defaultBase =
    providerId === 'ollama'
      ? 'http://127.0.0.1:11434/v1'
      : providerId === 'gemini'
        ? 'https://generativelanguage.googleapis.com'
        : providerId === 'anthropic'
          ? 'https://api.anthropic.com'
          : fallbackCatalog.find((p) => p.id === providerId)?.baseUrl || 'https://api.deepseek.com/v1';
  const endpoint = cfg.baseUrl?.trim() || defaultBase;
  return { providerId, modelId, endpoint };
}

export function mapDualEngineFindingsForUi(
  review: DualEngineReviewResult,
  meta: { provider: string; model: string },
) {
  const findings = review.aiFindings
    .filter((f) => f.verificationStatus !== 'REJECTED')
    .map((f) => ({
      ruleId: f.ruleId || f.id,
      severity: f.verificationStatus === 'SUPPORTED_RISK' ? ('medium' as const) : ('info' as const),
      conclusion: f.verificationStatus === 'SUPPORTED_RISK' ? ('RISK' as const) : ('UNKNOWN' as const),
      category: f.category,
      title: `[${f.verificationStatus}] ${f.title}`,
      evidence: f.verificationBasis.join('；'),
      suggestion: f.recommendedVerification,
      designators: f.designators,
      nets: f.nets,
      source: 'ai-semantic' as const,
    }));

  return {
    findings,
    warnings: review.warnings,
    durationMs: review.telemetry.durationMs,
    model: meta.model,
    provider: meta.provider,
    stats: {
      rawCount: review.aiFindings.length,
      droppedHallucinations: review.aiRejectedFindings.length,
      droppedDuplicates: 0,
      keptCount: findings.length,
    },
  };
}
