// SPDX-License-Identifier: AGPL-3.0-only
import type { WorkflowStore } from '../security/approval.ts';
import { redactLlmSecrets, type LlmGatewayErrorCode } from './providerErrors.ts';
import type { UntrustedAiOutputRecord } from './providerResponse.ts';

export interface LlmAuditStartEvent {
  readonly runId: string;
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly startTime: string;
  readonly requestHash: string;
  readonly inputBytes: number;
  readonly maxOutputTokens: number;
  readonly untrustedInputInjectionDetected: boolean;
}

export interface LlmAuditCompleteEvent {
  readonly stage?: string;
  readonly attemptDetails?: readonly Record<string, unknown>[];
  readonly maxOutputTokens?: number;
  readonly expanded?: boolean;
  readonly firstAttemptReason?: string;
  readonly reasoningChars?: number;
  readonly runId: string;
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly latencyMs: number;
  readonly inputTokenCount?: number;
  readonly outputTokenCount?: number;
  readonly requestHash: string;
  readonly responseHash?: string;
  readonly resultStatus: 'OK' | 'ERROR';
  readonly errorCode?: LlmGatewayErrorCode;
  readonly errorSummary?: string;
  readonly httpStatus?: number;
  readonly finishReason?: string;
  readonly outputChars?: number;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
  readonly streamed?: boolean;
  readonly attempts?: number;
}

export function auditLlmRequestStarted(store: WorkflowStore, event: LlmAuditStartEvent): void {
  store.appendAudit({ event: 'LLM_REQUEST_STARTED', ...event });
}

export function auditLlmRequestCompleted(
  store: WorkflowStore,
  event: LlmAuditCompleteEvent,
  knownSecrets?: ReadonlyArray<string | undefined>,
): void {
  store.appendAudit({
    event: event.resultStatus === 'OK' ? 'LLM_REQUEST_COMPLETED' : 'LLM_REQUEST_FAILED',
    runId: event.runId, requestId: event.requestId, providerId: event.providerId, model: event.model,
    promptVersion: event.promptVersion, schemaVersion: event.schemaVersion, startTime: event.startTime,
    endTime: event.endTime, latencyMs: event.latencyMs,
    inputTokenCount: event.inputTokenCount ?? null, outputTokenCount: event.outputTokenCount ?? null,
    requestHash: event.requestHash, responseHash: event.responseHash ?? null, resultStatus: event.resultStatus,
    ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    ...(event.errorCode === 'LLM_TIMEOUT' && {
      timeoutStage: event.errorSummary?.match(/LLM_TIMEOUT_(HEADERS|IDLE|TOTAL)/)?.[1] ?? 'UNKNOWN',
    }),
    ...(event.errorSummary ? { errorSummary: redactLlmSecrets(event.errorSummary, knownSecrets).slice(0, 240) } : {}),
    ...([504, 524].includes(event.httpStatus ?? 0) && { timeoutStage: 'UPSTREAM' }),
    httpStatus: event.httpStatus ?? null,
    finishReason: event.finishReason ?? null,
    outputChars: event.outputChars ?? null,
    completionTokens: event.completionTokens ?? null,
    reasoningTokens: event.reasoningTokens ?? null,
    streamed: event.streamed ?? null,
    attempts: event.attempts ?? null,
    attemptDetails: event.attemptDetails ?? [],
    stage: event.stage ?? null, maxOutputTokens: event.maxOutputTokens ?? null,
    expanded: event.expanded ?? false, firstAttemptReason: event.firstAttemptReason ?? null,
    reasoningChars: event.reasoningChars ?? null,
  });
}

export function persistUntrustedAiOutput(store: WorkflowStore, record: UntrustedAiOutputRecord): void {
  store.saveUntrustedLlmOutput(record);
}
