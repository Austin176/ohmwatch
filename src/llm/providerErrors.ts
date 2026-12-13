// SPDX-License-Identifier: AGPL-3.0-only
export type LlmGatewayErrorCode =
  | 'LLM_CONFIG_INVALID' | 'LLM_AUTH_FAILED' | 'LLM_RATE_LIMITED' | 'LLM_TIMEOUT'
  | 'LLM_ABORTED' | 'LLM_PROVIDER_UNAVAILABLE' | 'LLM_RESPONSE_INVALID'
  | 'LLM_OUTPUT_TOO_LARGE' | 'LLM_SCHEMA_INVALID' | 'LLM_BUDGET_EXCEEDED';

const GENERIC_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:Authorization|x-api-key|x-goog-api-key|api-key)\s*[:=]\s*[^\s,;'"}\]]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{16,}\b/g,
  /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{6,}['"]?/gi,
];

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redactLlmSecrets(input: string, knownSecrets?: ReadonlyArray<string | undefined>): string {
  if (!input) return '';
  let out = input;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string') continue;
      const trimmed = secret.trim();
      if (trimmed.length >= 4) out = out.replace(new RegExp(escapeRegExp(trimmed), 'g'), '[REDACTED_SECRET]');
    }
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED_SECRET]');
  return out;
}

export function scrubLocalPathsForPrompt(input: string): string {
  if (!input) return '';
  const redact = (m: string, p1: string) => m.replace(p1, '[REDACTED_PATH]');
  return input
    .replace(/file:\/\/\/[^\s"'<>]+/gi, '[REDACTED_PATH]')
    .replace(/(?:^|[\s"'(=:,\[{])([A-Za-z]:[\\/][^\s"'<>|,\]{}]+)/g, redact)
    .replace(/(?:^|[\s"'(=:,\[{])(\\\\[A-Za-z0-9._-]+\\[^\s"'<>|,\]{}]+)/g, redact)
    .replace(/(?:^|[\s"'(=:,\[{])(\/(?:Users|home|root|etc|var|tmp|opt|mnt|srv|app|private|workspace|workspaces|project|projects|data)\/[^\s"'<>|,\]{}]+)/g, redact);
}

export interface LlmGatewayErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;
  readonly knownSecrets?: ReadonlyArray<string | undefined>;
}

export class LlmGatewayError extends Error {
  readonly code: LlmGatewayErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;

  constructor(code: LlmGatewayErrorCode, message: string, options?: LlmGatewayErrorOptions) {
    super(redactLlmSecrets(message, options?.knownSecrets));
    this.name = 'LlmGatewayError';
    this.code = code;
    this.retryable = options?.retryable ?? (code === 'LLM_RATE_LIMITED' || code === 'LLM_PROVIDER_UNAVAILABLE');
    this.statusCode = options?.statusCode;
    this.providerId = options?.providerId;
    this.requestId = options?.requestId;
  }
}
