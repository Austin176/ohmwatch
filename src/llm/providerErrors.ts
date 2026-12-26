// SPDX-License-Identifier: AGPL-3.0-only
export type LlmGatewayErrorCode =
  | 'LLM_CONFIG_INVALID' | 'LLM_AUTH_FAILED' | 'LLM_PAYMENT_REQUIRED' | 'LLM_RATE_LIMITED' | 'LLM_TIMEOUT'
  | 'LLM_ABORTED' | 'LLM_PROVIDER_UNAVAILABLE' | 'LLM_RESPONSE_INVALID'
  | 'LLM_OUTPUT_TOO_LARGE' | 'LLM_SCHEMA_INVALID' | 'LLM_BUDGET_EXCEEDED';

export const CIRCUIT_BREAKER_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 429]);

const GENERIC_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:Authorization|x-api-key|x-goog-api-key|api-key)\s*[:=]\s*[^\s,;'"}\]]+/gi,
  /([?&](?:api[_-]?key|key|access_token|token)=)[^&\s'"#]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{16,}\b/g,
  /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{6,}['"]?/gi,
  /https?:\/\/[^\s'"<>]+/gi,
];

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redactLlmSecrets(input: string, knownSecrets?: ReadonlyArray<string | undefined>): string {
  if (!input) return '';
  let out = input;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string') continue;
      const trimmed = secret.trim();
      if (trimmed.length >= 4) {
        out = out.replace(new RegExp(escapeRegExp(trimmed), 'g'), '[REDACTED_SECRET]');
        try {
          const encoded = encodeURIComponent(trimmed);
          if (encoded !== trimmed && encoded.length >= 4) {
            out = out.replace(new RegExp(escapeRegExp(encoded), 'g'), '[REDACTED_SECRET]');
          }
        } catch {
          // ignore malformed URI components
        }
      }
    }
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, p1?: string) => (typeof p1 === 'string' && (p1.startsWith('?') || p1.startsWith('&')) ? `${p1}[REDACTED_SECRET]` : '[REDACTED_SECRET]'));
  }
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

export function parseRetryAfterSeconds(headers?: { get?(name: string): string | null }): number | undefined {
  const raw = headers?.get?.('retry-after') ?? headers?.get?.('Retry-After');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) return sec;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    if (delta > 0) return delta;
  }
  return undefined;
}

export interface HttpCircuitBreakerDiagnosis {
  readonly code: LlmGatewayErrorCode;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly circuitBreakerTripped: boolean;
  readonly retryAfterSec?: number;
  readonly messageZh: string;
  readonly guidanceZh: string;
}

/**
 * Unified Chinese circuit-breaker diagnostics for HTTP 401 / 402 / 403 / 429,
 * aligned with EasyEDA Pro extension v1.3.0.
 * - 401 / 403: auth / permission failure, ZERO retries, breaker tripped.
 * - 402: insufficient balance / quota exhausted, ZERO retries, breaker tripped.
 * - 429: rate limited, bounded retry / cooldown guidance, breaker tripped.
 */
export function diagnoseHttpCircuitBreakerStatus(
  statusCode: number,
  opts?: {
    readonly retryAfterSec?: number;
    readonly bodySnippet?: string;
    readonly knownSecrets?: ReadonlyArray<string | undefined>;
  },
): HttpCircuitBreakerDiagnosis | null {
  const cleanSnippet = opts?.bodySnippet
    ? redactLlmSecrets(opts.bodySnippet, opts.knownSecrets).trim().slice(0, 200)
    : '';
  const suffix = cleanSnippet ? `（服务端返回：${cleanSnippet}）` : '';

  if (statusCode === 401) {
    return Object.freeze({
      code: 'LLM_AUTH_FAILED',
      statusCode: 401,
      retryable: false,
      circuitBreakerTripped: true,
      messageZh: `鉴权失败（HTTP 401）：API Key 无效或已过期，已自动熔断暂停 AI 请求（零重试）。请更换有效 Key 后重试。${suffix}`,
      guidanceZh: '请检查环境变量或配置中的 API Key 是否有效、未过期，更换后重试。',
    });
  }
  if (statusCode === 402) {
    return Object.freeze({
      code: 'LLM_PAYMENT_REQUIRED',
      statusCode: 402,
      retryable: false,
      circuitBreakerTripped: true,
      messageZh: `账户余额不足（HTTP 402）：服务商返回欠费或额度耗尽，已自动熔断暂停 AI 请求（零重试）。请充值或切换其他供应商。${suffix}`,
      guidanceZh: '402 余额不足禁止自动重试；请先充值或切换至其他可用供应商/本地模型。',
    });
  }
  if (statusCode === 403) {
    return Object.freeze({
      code: 'LLM_AUTH_FAILED',
      statusCode: 403,
      retryable: false,
      circuitBreakerTripped: true,
      messageZh: `无访问权限（HTTP 403）：当前 Key 无权访问该模型或被策略拦截，已自动熔断暂停 AI 请求（零重试）。请检查权限或更换模型。${suffix}`,
      guidanceZh: '请核对账户权限、地域策略或所选模型是否对当前 Key 开放。',
    });
  }
  if (statusCode === 429) {
    const waitSec = Number.isFinite(opts?.retryAfterSec) ? Math.max(0, Math.ceil(Number(opts?.retryAfterSec))) : 30;
    return Object.freeze({
      code: 'LLM_RATE_LIMITED',
      statusCode: 429,
      retryable: true,
      circuitBreakerTripped: true,
      retryAfterSec: waitSec,
      messageZh: `触发限流或配额上限（HTTP 429）：请求过于频繁，已触发限流熔断保护（建议冷却 ${waitSec} 秒）。请稍后重试或切换其他模型端点。${suffix}`,
      guidanceZh: `请等待约 ${waitSec} 秒后重试，或切换其他供应商/模型端点。`,
    });
  }
  return null;
}

export interface LlmGatewayErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;
  readonly knownSecrets?: ReadonlyArray<string | undefined>;
  readonly circuitBreakerTripped?: boolean;
  readonly retryAfterSec?: number;
  readonly guidance?: string;
  readonly finishReason?: string;
  readonly outputChars?: number;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
  readonly reasoningChars?: number;
  readonly streamed?: boolean;
  readonly attempts?: number;
}

export class LlmGatewayError extends Error {
  readonly code: LlmGatewayErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly providerId?: string;
  readonly requestId?: string;
  readonly circuitBreakerTripped?: boolean;
  readonly retryAfterSec?: number;
  readonly guidance?: string;
  readonly finishReason?: string;
  readonly outputChars?: number;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
  readonly reasoningChars?: number;
  readonly streamed?: boolean;
  readonly attempts?: number;

  constructor(code: LlmGatewayErrorCode, message: string, options?: LlmGatewayErrorOptions) {
    super(redactLlmSecrets(message, options?.knownSecrets));
    this.name = 'LlmGatewayError';
    this.code = code;
    this.retryable = options?.retryable ?? (code === 'LLM_RATE_LIMITED' || code === 'LLM_PROVIDER_UNAVAILABLE');
    this.statusCode = options?.statusCode;
    this.providerId = options?.providerId;
    this.requestId = options?.requestId;
    this.circuitBreakerTripped = options?.circuitBreakerTripped;
    this.retryAfterSec = options?.retryAfterSec;
    this.guidance = options?.guidance ? redactLlmSecrets(options.guidance, options?.knownSecrets) : undefined;
    this.finishReason = options?.finishReason;
    this.outputChars = options?.outputChars;
    this.completionTokens = options?.completionTokens;
    this.reasoningTokens = options?.reasoningTokens;
    this.streamed = options?.streamed;
    this.attempts = options?.attempts;
    this.reasoningChars = options?.reasoningChars;
  }
}

export function createHttpStatusLlmError(
  statusCode: number,
  opts?: {
    readonly bodySnippet?: string;
    readonly retryAfterSec?: number;
    readonly providerId?: string;
    readonly requestId?: string;
    readonly knownSecrets?: ReadonlyArray<string | undefined>;
    readonly contextLabel?: string;
    readonly attempts?: number;
  },
): LlmGatewayError {
  const diag = diagnoseHttpCircuitBreakerStatus(statusCode, {
    retryAfterSec: opts?.retryAfterSec,
    bodySnippet: opts?.bodySnippet,
    knownSecrets: opts?.knownSecrets,
  });
  if (diag) {
    return new LlmGatewayError(diag.code, diag.messageZh, {
      retryable: diag.retryable,
      statusCode: diag.statusCode,
      providerId: opts?.providerId,
      requestId: opts?.requestId,
      knownSecrets: opts?.knownSecrets,
      circuitBreakerTripped: diag.circuitBreakerTripped,
      retryAfterSec: statusCode === 429 ? opts?.retryAfterSec : diag.retryAfterSec, attempts: opts?.attempts,
      guidance: diag.guidanceZh,
    });
  }
  const snippet = opts?.bodySnippet ? redactLlmSecrets(opts.bodySnippet, opts.knownSecrets).slice(0, 240) : '';
  const prefix = opts?.contextLabel ? `${opts.contextLabel} ` : 'Provider ';
  if (statusCode >= 500) {
    return new LlmGatewayError(
      'LLM_PROVIDER_UNAVAILABLE',
      `${prefix}unavailable (HTTP ${statusCode})${snippet ? `: ${snippet}` : '.'}`,
      { retryable: true, statusCode, providerId: opts?.providerId, requestId: opts?.requestId, knownSecrets: opts?.knownSecrets, attempts: opts?.attempts },
    );
  }
  return new LlmGatewayError(
    'LLM_RESPONSE_INVALID',
    `${prefix}rejected request (HTTP ${statusCode})${snippet ? `: ${snippet}` : '.'}`,
    { retryable: false, statusCode, providerId: opts?.providerId, requestId: opts?.requestId, knownSecrets: opts?.knownSecrets, attempts: opts?.attempts },
  );
}

export interface LlmBreakerSnapshot {
  readonly open: boolean;
  readonly statusCode?: number;
  readonly code?: LlmGatewayErrorCode;
  readonly reason?: string;
  readonly guidance?: string;
  readonly openedAt?: number;
  readonly cooldownUntil?: number;
}

export class LlmCircuitBreaker {
  private state: LlmBreakerSnapshot = { open: false };

  snapshot(nowMs = Date.now()): LlmBreakerSnapshot {
    if (
      this.state.open &&
      this.state.statusCode === 429 &&
      this.state.cooldownUntil !== undefined &&
      nowMs >= this.state.cooldownUntil
    ) {
      this.state = { open: false };
    }
    return { ...this.state };
  }

  reset(): void {
    this.state = { open: false };
  }

  trip(statusCode: number, retryAfterSec?: number, nowMs = Date.now()): LlmBreakerSnapshot {
    const diag = diagnoseHttpCircuitBreakerStatus(statusCode, { retryAfterSec });
    const cooldownUntil =
      statusCode === 429
        ? nowMs + (diag?.retryAfterSec ?? 30) * 1000
        : undefined;
    this.state = {
      open: true,
      statusCode,
      code: diag?.code ?? 'LLM_PROVIDER_UNAVAILABLE',
      reason: diag?.messageZh ?? `HTTP ${statusCode} 触发熔断暂停`,
      guidance: diag?.guidanceZh,
      openedAt: nowMs,
      cooldownUntil,
    };
    return this.snapshot(nowMs);
  }

  checkBlocked(nowMs = Date.now()): { readonly blocked: boolean; readonly snapshot: LlmBreakerSnapshot } {
    const snap = this.snapshot(nowMs);
    return { blocked: snap.open, snapshot: snap };
  }
}
