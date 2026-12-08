// SPDX-License-Identifier: AGPL-3.0-only
import type { LlmStructuredPayload } from './schemas/llmResponseSchema.ts';

export interface LlmTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface LlmGenerateRequest {
  readonly requestId: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly timeoutMs: number;
  readonly maxOutputTokens: number;
  readonly maxOutputBytes: number;
  readonly abortSignal?: AbortSignal;
  readonly responseSchema: Readonly<Record<string, unknown>>;
}

export interface LlmGenerateResponse {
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
}

export interface LlmProviderCapabilities {
  readonly providerType: 'openai-compatible' | 'mock';
  readonly endpoint: string;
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

/**
 * Unified Phase 4.3.1 read-only LLM Provider interface.
 * Tools / function calling are strictly unavailable (`supportsTools: false`).
 */
export interface LLMProvider {
  readonly providerId: string;
  readonly model: string;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  validateConfig(): LlmConfigValidationResult;
  getCapabilities(): LlmProviderCapabilities;
}

/**
 * Validated, immutable, explicitly UNTRUSTED AI output stored in WorkflowStore.
 * In Phase 4.3.1 this record NEVER enters deterministic findings and NEVER overrides DEGRADED states.
 */
export interface UntrustedAiOutputRecord {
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

export function createUntrustedAiOutputRecord(params: {
  runId: string;
  requestId: string;
  providerId: string;
  model: string;
  promptVersion: string;
  payload: LlmStructuredPayload;
  usage: LlmTokenUsage;
  latencyMs: number;
  requestHash: string;
  responseHash: string;
  untrustedInputInjectionDetected: boolean;
  createdAt?: string;
}): UntrustedAiOutputRecord {
  return Object.freeze({
    runId: params.runId,
    requestId: params.requestId,
    providerId: params.providerId,
    model: params.model,
    schemaVersion: '1.0',
    promptVersion: params.promptVersion,
    source: 'LLM',
    trustLevel: 'UNTRUSTED',
    validationStatus: 'NOT_YET_VALIDATED',
    payload: Object.freeze({ ...params.payload }),
    finishReason: 'stop',
    usage: Object.freeze({ ...params.usage }),
    latencyMs: params.latencyMs,
    requestHash: params.requestHash,
    responseHash: params.responseHash,
    untrustedInputInjectionDetected: params.untrustedInputInjectionDetected,
    createdAt: params.createdAt ?? new Date().toISOString(),
  });
}
