// SPDX-License-Identifier: AGPL-3.0-only
import type { NativeProtocol } from './providerConfig.ts';
import type { LlmStructuredPayload } from './schemas/llmResponseSchema.ts';

export interface LlmTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Subset of outputTokens when reported separately by the provider. */
  readonly reasoningTokens?: number;
}

export interface LlmGenerateRequest {
  readonly requestId: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly timeoutMs: number;
  readonly remainingReviewMs?: number;
  readonly retryOutputLimit?: number;
  readonly maxOutputTokens: number;
  readonly maxOutputBytes: number;
  readonly abortSignal?: AbortSignal;
  readonly rejectedOptions?: ReadonlySet<string>;
  readonly onCompatibilityRetry?: (status: number, option: string, latencyMs: number) => void;
  readonly maxPhysicalAttempts?: number;
  readonly omitResponseFormat?: boolean;
  readonly responseSchema: Readonly<Record<string, unknown>>;
}

// Only vendor-confirmed, directional mappings may go here. No inferred
// snapshots from dates, namespaces, case changes or deployment names.
const confirmedSnapshots = new Map<string, readonly string[]>();
export function modelIdentity(providerId: string, requestedModel: string, echo?: string) {
  const echoedModel = echo?.trim() || null;
  const confirmed = echoedModel && confirmedSnapshots.get(JSON.stringify([providerId, requestedModel]))?.includes(echoedModel);
  return {
    requestedModel, echoedModel, actualSnapshot: confirmed ? echoedModel : null,
    modelEchoMatches: Boolean(echoedModel && (requestedModel === echoedModel || confirmed)),
  };
}

type ModelIdentity = Partial<ReturnType<typeof modelIdentity>>;

export interface LlmGenerateResponse extends ModelIdentity {
  readonly reasoningChars?: number;
  readonly modelEchoed?: boolean;
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly content: string;
  readonly finishReason: 'stop' | 'length' | 'tool_calls' | 'function_call' | 'content_filter' | 'error' | 'unknown';
  readonly usage: LlmTokenUsage;
  readonly latencyMs: number;
  readonly responseHash: string;
  readonly toolCallsPresent?: boolean;
  readonly functionCallPresent?: boolean;
  readonly streamed?: boolean;
  readonly attempts?: number;
}

export interface LlmProviderCapabilities {
  readonly providerType: 'openai-compatible' | NativeProtocol | 'mock';
  readonly endpoint: string;
  readonly cacheKey?: string;
  readonly model: string;
  readonly apiProtocolVersion: string;
  readonly structuredOutputMode: 'json_object' | 'json_schema';
  readonly supportsTools: false;
  readonly timeoutMs: number;
  readonly maxOutputTokens: number;
}

export interface LlmConfigValidationResult {
  readonly valid: boolean;
  readonly errors: ReadonlyArray<string>;
}

export interface LLMProvider {
  readonly providerId: string;
  readonly model: string;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  validateConfig(): LlmConfigValidationResult;
  getCapabilities(): LlmProviderCapabilities;
}

export interface UntrustedAiOutputRecord extends ModelIdentity {
  readonly modelEchoed?: boolean;
  readonly runId: string;
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly schemaVersion: '1.0';
  readonly promptVersion: string;
  readonly source: 'LLM';
  readonly trustLevel: 'UNTRUSTED';
  readonly validationStatus: 'NOT_YET_VALIDATED';
  readonly payload: LlmStructuredPayload;
  readonly finishReason: 'stop';
  readonly usage: LlmTokenUsage;
  readonly latencyMs: number;
  readonly requestHash: string;
  readonly responseHash: string;
  readonly untrustedInputInjectionDetected: boolean;
  readonly createdAt: string;
}

export function createUntrustedAiOutputRecord(params: ModelIdentity & {
  runId: string; requestId: string; providerId: string; model: string; modelEchoed?: boolean; promptVersion: string;
  payload: LlmStructuredPayload; usage: LlmTokenUsage; latencyMs: number;
  requestHash: string; responseHash: string; untrustedInputInjectionDetected: boolean; createdAt?: string;
}): UntrustedAiOutputRecord {
  return Object.freeze({
    ...params,
    schemaVersion: '1.0',
    source: 'LLM',
    trustLevel: 'UNTRUSTED',
    validationStatus: 'NOT_YET_VALIDATED',
    payload: Object.freeze({ ...params.payload }),
    finishReason: 'stop',
    usage: Object.freeze({ ...params.usage }),
    createdAt: params.createdAt ?? new Date().toISOString(),
  });
}
