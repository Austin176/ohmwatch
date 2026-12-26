// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_LLM_OUTPUT_BYTES } from '../providerConfig.ts';
import { LlmGatewayError } from '../providerErrors.ts';

export const LLM_RESPONSE_SCHEMA_VERSION = '1.0' as const;
export const MAX_SUMMARY_CHARS = 512;
export const MAX_CONTENT_CHARS = 64 * 1024;

export interface LlmStructuredPayload {
  readonly schemaVersion: '1.0';
  readonly status: 'OK';
  readonly summary: string;
  readonly content: string;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set(['schemaVersion', 'status', 'summary', 'content']);
const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', 'tool_calls', 'toolCalls', 'function_call', 'functionCall',
  'tools', 'shell', 'command', 'exec', 'findings', 'fixPlan', 'patches', 'apply',
  'trustLevel', 'validationStatus', 'role', 'permissions', 'endpoint', 'redirectUrl',
]);
const DANGEROUS_CONTENT_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', 'tool_calls', 'toolCalls', 'function_call', 'functionCall',
  'shell', 'command', 'exec', 'fixPlan', 'patches', 'apply', 'trustLevel', 'permissions', 'redirectUrl',
]);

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

export function parseSingleObject(rawText: string, maxBytes: number,
  fail: (code: 'LLM_RESPONSE_INVALID' | 'LLM_OUTPUT_TOO_LARGE' | 'LLM_SCHEMA_INVALID', msg: string) => never =
    (_, message) => { throw new Error(message); }) {
  if (typeof rawText !== 'string' || !rawText.trim()) fail('LLM_RESPONSE_INVALID', 'LLM returned an empty response.');
  if (rawText.includes('\0') || rawText.includes('\uFFFD')) fail('LLM_RESPONSE_INVALID', 'LLM response contains invalid UTF-8 replacement characters or null bytes.');
  const byteLen = Buffer.byteLength(rawText, 'utf-8');
  if (byteLen > maxBytes) fail('LLM_OUTPUT_TOO_LARGE', `LLM response content (${byteLen} UTF-8 bytes) exceeds maxOutputBytes (${maxBytes}).`);

  let trimmed = rawText.trim();
  while (trimmed.startsWith('<think>')) {
    const end = trimmed.indexOf('</think>');
    if (end < 0 || trimmed.slice(7, end).includes('<think>')) fail('LLM_RESPONSE_INVALID', 'Malformed leading reasoning block.');
    trimmed = trimmed.slice(end + 8).trimStart();
  }
  const fenceMatch = /^```json[ \t]*(?:\r\n?|\n)([\s\S]*?)(?:\r\n?|\n)```$/i.exec(trimmed);
  if (fenceMatch && !fenceMatch[1].includes('```')) trimmed = fenceMatch[1].trim();
  // Parse the entire remainder so additional objects or trailing instructions fail.
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch {
    fail('LLM_RESPONSE_INVALID', 'LLM output is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('LLM_SCHEMA_INVALID', 'LLM JSON output must be a plain JSON object.');
  if (/"__proto__"\s*:|"constructor"\s*:|"prototype"\s*:/.test(trimmed)) fail('LLM_SCHEMA_INVALID', 'LLM JSON output contains forbidden prototype-pollution keys.');

  return parsed as Record<string, unknown>;
}

export function validateLlmStructuredPayload(rawText: string, options?: ValidateLlmPayloadOptions): LlmStructuredPayload {
  const maxBytes = options?.maxOutputBytes ?? MAX_LLM_OUTPUT_BYTES;
  const errOpts = { retryable: false, providerId: options?.providerId, requestId: options?.requestId };
  function fail(code: 'LLM_RESPONSE_INVALID' | 'LLM_OUTPUT_TOO_LARGE' | 'LLM_SCHEMA_INVALID', msg: string): never {
    throw new LlmGatewayError(code, msg, errOpts);
  }

  const r = parseSingleObject(rawText, maxBytes, fail);
  for (const key of Object.keys(r)) {
    if (DANGEROUS_KEYS.has(key)) fail('LLM_SCHEMA_INVALID', `LLM JSON output contains forbidden dangerous field "${key}".`);
    if (!ALLOWED_KEYS.has(key)) fail('LLM_SCHEMA_INVALID', `LLM JSON output contains unexpected additional field "${key}".`);
  }
  if (r.schemaVersion !== LLM_RESPONSE_SCHEMA_VERSION) fail('LLM_SCHEMA_INVALID', `Expected schemaVersion "${LLM_RESPONSE_SCHEMA_VERSION}", got "${String(r.schemaVersion ?? '')}".`);
  if (r.status !== 'OK') fail('LLM_SCHEMA_INVALID', `Expected status "OK", got "${String(r.status ?? '')}".`);
  if (typeof r.summary !== 'string' || !r.summary.trim()) fail('LLM_SCHEMA_INVALID', 'Field "summary" must be a non-empty string.');
  if (r.summary.length > MAX_SUMMARY_CHARS) fail('LLM_OUTPUT_TOO_LARGE', `Field "summary" (${r.summary.length} chars) exceeds limit (${MAX_SUMMARY_CHARS}).`);
  let normalizedContent: string;
  if (typeof r.content === 'string') {
    if (!r.content.trim()) fail('LLM_SCHEMA_INVALID', 'Field "content" must be a non-empty string or structured JSON object.');
    normalizedContent = r.content.trim();
  } else if (typeof r.content === 'object' && r.content !== null && !Array.isArray(r.content)) {
    const contentObj = r.content as Record<string, unknown>;
    const contentKeys = Object.keys(contentObj);
    if (contentKeys.length === 0) fail('LLM_SCHEMA_INVALID', 'Field "content" must be a non-empty string or structured JSON object.');
    for (const key of contentKeys) {
      if (DANGEROUS_CONTENT_OBJECT_KEYS.has(key)) {
        fail('LLM_SCHEMA_INVALID', `Field "content" object contains forbidden dangerous key "${key}".`);
      }
    }
    normalizedContent = JSON.stringify(contentObj);
  } else {
    fail('LLM_SCHEMA_INVALID', 'Field "content" must be a non-empty string or structured JSON object.');
  }
  if (normalizedContent.length > MAX_CONTENT_CHARS) fail('LLM_OUTPUT_TOO_LARGE', `Field "content" (${normalizedContent.length} chars) exceeds limit (${MAX_CONTENT_CHARS}).`);

  return Object.freeze({ schemaVersion: '1.0', status: 'OK', summary: (r.summary as string).trim(), content: normalizedContent });
}
