// SPDX-License-Identifier: AGPL-3.0-only
export type LlmGatewayErrorCode =
  | 'LLM_CONFIG_INVALID'
  | 'LLM_AUTH_FAILED'
  | 'LLM_RATE_LIMITED'
  | 'LLM_TIMEOUT'
  | 'LLM_ABORTED'
  | 'LLM_PROVIDER_UNAVAILABLE'
  | 'LLM_RESPONSE_INVALID'
  | 'LLM_OUTPUT_TOO_LARGE'
  | 'LLM_SCHEMA_INVALID'
  | 'LLM_BUDGET_EXCEEDED';

const GENERIC_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:Authorization|x-api-key|x-goog-api-key|api-key)\s*[:=]\s*[^\s,;'"}\]]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{16,}\b/g,
  /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{6,}['"]?/gi,
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts API keys, Authorization headers, bearer tokens, and any explicitly known secret
 * values from strings before logging, auditing, error construction, or prompt emission.
 */
export function redactLlmSecrets(
  input: string,
  knownSecrets?: ReadonlyArray<string | undefined>,
): string {
  if (!input) return '';
  let out = input;

  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string') continue;
      const trimmed = secret.trim();
      if (trimmed.length < 4) continue;
      out = out.replace(new RegExp(escapeRegExp(trimmed), 'g'), '[REDACTED_SECRET]');
    }
  }

  for (const pattern of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }

  return out;
}

/**
 * Scrubs local Windows (both backslash and forward-slash drive paths, UNC paths) and POSIX
 * filesystem paths (including workspace/project/data directories) and file:// URIs before
 * sending untrusted context snippets to an external LLM provider.
 */
export function scrubLocalPathsForPrompt(input: string): string {
  if (!input) return '';
  return input
    .replace(/file:\/\/\/[^\s"'<>]+/gi, '[REDACTED_PATH]')
    .replace(/(?:^|[\s"'(=:,\[{])([A-Za-z]:[\\/][^\s"'<>|,\]{}]+)/g, (m, p1: string) =>
      m.replace(p1, '[REDACTED_PATH]'),
    )
    .replace(/(?:^|[\s"'(=:,\[{])(\\\\[A-Za-z0-9._-]+\\[^\s"'<>|,\]{}]+)/g, (m, p1: string) =>
      m.replace(p1, '[REDACTED_PATH]'),
    )
    .replace(
      /(?:^|[\s"'(=:,\[{])(\/(?:Users|home|root|etc|var|tmp|opt|mnt|srv|app|private|workspace|workspaces|project|projects|data)\/[^\s"'<>|,\]{}]+)/g,
      (m, p1: string) => m.replace(p1, '[REDACTED_PATH]'),
    );
}

export interface LlmGatewayErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;
  readonly knownSecrets?: ReadonlyArray<string | undefined>;
}

/**
 * Unified, secret-redacted error class for all Phase 4.3.1 LLM Provider & Gateway failures.
 */
export class LlmGatewayError extends Error {
  readonly code: LlmGatewayErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;

  constructor(code: LlmGatewayErrorCode, message: string, options?: LlmGatewayErrorOptions) {
    const safeMessage = redactLlmSecrets(message, options?.knownSecrets);
    super(safeMessage);
    this.name = 'LlmGatewayError';
    this.code = code;
    this.retryable =
      options?.retryable ?? (code === 'LLM_RATE_LIMITED' || code === 'LLM_PROVIDER_UNAVAILABLE');
    this.statusCode = options?.statusCode;
    this.providerId = options?.providerId;
    this.requestId = options?.requestId;
  }
}
