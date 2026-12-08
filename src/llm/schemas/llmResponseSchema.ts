// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_LLM_OUTPUT_BYTES } from '../providerConfig.ts';
import { LlmGatewayError } from '../providerErrors.ts';

export const LLM_RESPONSE_SCHEMA_VERSION = '1.0' as const;

export interface LlmStructuredPayload {
  readonly schemaVersion: '1.0';
  readonly status: 'OK';
  readonly summary: string;
  readonly content: string;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'status',
  'summary',
  'content',
]);

const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tool_calls',
  'toolCalls',
  'function_call',
  'functionCall',
  'tools',
  'shell',
  'command',
  'exec',
  'findings',
  'fixPlan',
  'patches',
  'apply',
  'trustLevel',
  'validationStatus',
  'role',
  'permissions',
  'endpoint',
  'redirectUrl',
]);

export const MAX_SUMMARY_CHARS = 512;
export const MAX_CONTENT_CHARS = 16 * 1024;

export const LLM_RESPONSE_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'status', 'summary', 'content'],
  properties: {
    schemaVersion: { type: 'string', const: '1.0' },
    status: { type: 'string', const: 'OK' },
    summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY_CHARS },
    content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_CHARS },
  },
});

export interface ValidateLlmPayloadOptions {
  readonly maxOutputBytes?: number;
  readonly providerId?: string;
  readonly requestId?: string;
}

/**
 * Strictly validates Phase 4.3.1 structured LLM JSON output.
 * Enforces:
 * - non-empty valid UTF-8 text within `maxOutputBytes`
 * - strict JSON object parsing
 * - exact 4-key schema (`schemaVersion: "1.0"`, `status: "OK"`, non-empty `summary`, non-empty `content`)
 * - rejection of extra/dangerous keys (including tool_calls, function_call, findings, shell, trustLevel)
 */
export function validateLlmStructuredPayload(
  rawText: string,
  options?: ValidateLlmPayloadOptions,
): LlmStructuredPayload {
  const maxBytes = options?.maxOutputBytes ?? MAX_LLM_OUTPUT_BYTES;
  const errOpts = {
    retryable: false,
    providerId: options?.providerId,
    requestId: options?.requestId,
  };

  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'LLM returned an empty response.', errOpts);
  }

  if (rawText.includes('\0') || rawText.includes('\uFFFD')) {
    throw new LlmGatewayError(
      'LLM_RESPONSE_INVALID',
      'LLM response contains invalid UTF-8 replacement characters or null bytes.',
      errOpts,
    );
  }

  const byteLen = Buffer.byteLength(rawText, 'utf-8');
  if (byteLen > maxBytes) {
    throw new LlmGatewayError(
      'LLM_OUTPUT_TOO_LARGE',
      `LLM response content (${byteLen} UTF-8 bytes) exceeds maxOutputBytes (${maxBytes}).`,
      errOpts,
    );
  }

  const trimmed = rawText.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new LlmGatewayError(
      'LLM_RESPONSE_INVALID',
      `LLM output is not valid JSON: ${err instanceof Error ? err.message : 'JSON.parse failed'}`,
      errOpts,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmGatewayError('LLM_SCHEMA_INVALID', 'LLM JSON output must be a plain JSON object.', errOpts);
  }

  // Check raw JSON text for explicit dangerous property names (catches "__proto__" even after JSON.parse)
  if (/"__proto__"\s*:|"constructor"\s*:|"prototype"\s*:/.test(trimmed)) {
    throw new LlmGatewayError(
      'LLM_SCHEMA_INVALID',
      'LLM JSON output contains forbidden prototype-pollution keys.',
      errOpts,
    );
  }

  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);

  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new LlmGatewayError(
        'LLM_SCHEMA_INVALID',
        `LLM JSON output contains forbidden dangerous field "${key}".`,
        errOpts,
      );
    }
    if (!ALLOWED_KEYS.has(key)) {
      throw new LlmGatewayError(
        'LLM_SCHEMA_INVALID',
        `LLM JSON output contains unexpected additional field "${key}".`,
        errOpts,
      );
    }
  }

  if (record.schemaVersion !== LLM_RESPONSE_SCHEMA_VERSION) {
    throw new LlmGatewayError(
      'LLM_SCHEMA_INVALID',
      `Expected schemaVersion "${LLM_RESPONSE_SCHEMA_VERSION}", got "${String(record.schemaVersion ?? '')}".`,
      errOpts,
    );
  }
  if (record.status !== 'OK') {
    throw new LlmGatewayError(
      'LLM_SCHEMA_INVALID',
      `Expected status "OK", got "${String(record.status ?? '')}".`,
      errOpts,
    );
  }
  if (typeof record.summary !== 'string' || !record.summary.trim()) {
    throw new LlmGatewayError('LLM_SCHEMA_INVALID', 'Field "summary" must be a non-empty string.', errOpts);
  }
  if (record.summary.length > MAX_SUMMARY_CHARS) {
    throw new LlmGatewayError(
      'LLM_OUTPUT_TOO_LARGE',
      `Field "summary" (${record.summary.length} chars) exceeds limit (${MAX_SUMMARY_CHARS}).`,
      errOpts,
    );
  }
  if (typeof record.content !== 'string' || !record.content.trim()) {
    throw new LlmGatewayError('LLM_SCHEMA_INVALID', 'Field "content" must be a non-empty string.', errOpts);
  }
  if (record.content.length > MAX_CONTENT_CHARS) {
    throw new LlmGatewayError(
      'LLM_OUTPUT_TOO_LARGE',
      `Field "content" (${record.content.length} chars) exceeds limit (${MAX_CONTENT_CHARS}).`,
      errOpts,
    );
  }

  return Object.freeze({
    schemaVersion: '1.0',
    status: 'OK',
    summary: record.summary.trim(),
    content: record.content.trim(),
  });
}
