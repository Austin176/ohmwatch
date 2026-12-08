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
}

/**
 * Records LLM request lifecycle events into WorkflowStore's SHA-256 hash-chained Audit Logger.
 * Never logs API keys, Authorization headers, raw prompts, or full model responses.
 */
export function auditLlmRequestStarted(store: WorkflowStore, event: LlmAuditStartEvent): void {
  store.appendAudit({
    event: 'LLM_REQUEST_STARTED',
    runId: event.runId,
    requestId: event.requestId,
    providerId: event.providerId,
    model: event.model,
    promptVersion: event.promptVersion,
    schemaVersion: event.schemaVersion,
    startTime: event.startTime,
    requestHash: event.requestHash,
    inputBytes: event.inputBytes,
    maxOutputTokens: event.maxOutputTokens,
    untrustedInputInjectionDetected: event.untrustedInputInjectionDetected,
  });
}

export function auditLlmRequestCompleted(
  store: WorkflowStore,
  event: LlmAuditCompleteEvent,
  knownSecrets?: ReadonlyArray<string | undefined>,
): void {
  store.appendAudit({
    event: event.resultStatus === 'OK' ? 'LLM_REQUEST_COMPLETED' : 'LLM_REQUEST_FAILED',
    runId: event.runId,
    requestId: event.requestId,
    providerId: event.providerId,
    model: event.model,
    promptVersion: event.promptVersion,
    schemaVersion: event.schemaVersion,
    startTime: event.startTime,
    endTime: event.endTime,
    latencyMs: event.latencyMs,
    inputTokenCount: event.inputTokenCount ?? null,
    outputTokenCount: event.outputTokenCount ?? null,
    requestHash: event.requestHash,
    responseHash: event.responseHash ?? null,
    resultStatus: event.resultStatus,
    ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    ...(event.errorSummary
      ? { errorSummary: redactLlmSecrets(event.errorSummary, knownSecrets).slice(0, 240) }
      : {}),
  });
}

export function persistUntrustedAiOutput(store: WorkflowStore, record: UntrustedAiOutputRecord): void {
  store.saveUntrustedLlmOutput(record);
}
