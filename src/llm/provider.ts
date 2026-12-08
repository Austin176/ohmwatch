// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from 'node:net';

export type LlmProtocol = 'openai-compatible' | 'anthropic' | 'gemini';

/** Hard streaming UTF-8 byte ceiling for HTTP response bodies across all provider protocols (Rev.2.3 §9). */
export const MAX_PROVIDER_HTTP_BODY_BYTES = 256 * 1024; // 256 KiB

export type ProviderErrorCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INVALID_RESPONSE'
  | 'UNSUPPORTED';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options?: { retryable?: boolean; statusCode?: number },
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options?.retryable ?? (code === 'RATE_LIMIT' || code === 'TIMEOUT' || code === 'NETWORK');
    this.statusCode = options?.statusCode;
  }
}

export interface ProviderCapabilities {
  toolCalling: boolean;
  jsonSchema: boolean;
  streaming: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface TypedLlmRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

export interface TypedLlmResponse {
  text: string;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error' | 'unknown';
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  modelIdentity: {
    configuredModel: string;
    responseModel: string;
    endpointHost: string;
  };
  durationMs: number;
}

export interface TypedLlmProvider {
  readonly id: string;
  readonly vendor: string;
  readonly capabilities: ProviderCapabilities;
  chat(req: TypedLlmRequest): Promise<TypedLlmResponse>;
}

export interface LlmModelConfig {
  id: string;
  vendor: string;
  protocol: LlmProtocol;
  model: string;
  baseUrl: string;
  /** Runtime environment variable name holding the API key (embedded `apiKey` in JSON/config is strictly forbidden). */
  apiKeyEnv?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  allowLocalhost?: boolean;
}

export interface LlmChatRequest {
  systemPrompt: string;
  userPrompt: string;
}

export interface LlmChatResponse {
  content: string;
  resolvedModel: string;
  durationMs: number;
  finishReason?: 'stop' | 'length' | 'unknown';
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export type LlmTransport = (config: LlmModelConfig, req: LlmChatRequest) => Promise<LlmChatResponse>;

export const BUILTIN_VENDOR_PRESETS: Record<
  string,
  { vendor: string; protocol: LlmProtocol; baseUrl: string; defaultModel: string; apiKeyEnv: string }
> = {
  deepseek: {
    vendor: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  qwen: {
    vendor: 'Alibaba-Qwen',
    protocol: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
  },
  openai: {
    vendor: 'OpenAI',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  anthropic: {
    vendor: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-sonnet-latest',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  },
  gemini: {
    vendor: 'Google-Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    apiKeyEnv: 'GEMINI_API_KEY',
  },
  moonshot: {
    vendor: 'Moonshot-Kimi',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    apiKeyEnv: 'MOONSHOT_API_KEY',
  },
  zhipu: {
    vendor: 'Zhipu-GLM',
    protocol: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    apiKeyEnv: 'ZHIPU_API_KEY',
  },
  ollama: {
    vendor: 'Ollama-Local',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    apiKeyEnv: '',
  },
};

const TRUSTED_BUILTIN_PROVIDER_HTTPS_HOSTS: ReadonlySet<string> = new Set(
  Object.values(BUILTIN_VENDOR_PRESETS)
    .filter((p) => p.baseUrl.startsWith('https://'))
    .map((p) => new URL(p.baseUrl).hostname.toLowerCase()),
);

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true;
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true;
  if (host.startsWith('ff')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    return isIP(mapped) === 4 ? isPrivateOrBlockedIpv4(mapped) : true;
  }
  return false;
}

/**
 * Rejects any model config object attempting to embed an inline `apiKey` field (e.g. from JSON).
 * Only runtime environment variable names (`apiKeyEnv`) are permitted.
 */
export function assertNoEmbeddedApiKey(config: unknown, sourceLabel = 'LlmModelConfig'): void {
  if (!config || typeof config !== 'object') return;
  const rec = config as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(rec, 'apiKey') && rec.apiKey !== undefined) {
    throw new ProviderError(
      'AUTH',
      `Security error [EMBEDDED_API_KEY_FORBIDDEN]: ${sourceLabel} must not contain an embedded "apiKey" field; specify "apiKeyEnv" referencing a runtime environment variable instead.`,
      { retryable: false },
    );
  }
}

/**
 * Validates configured provider endpoint against SSRF / private IP / loopback / cloud metadata / unsafe schemes.
 */
export function validateProviderEndpoint(
  baseUrl: string,
  options?: { allowLocalhost?: boolean },
): URL {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new ProviderError(
      'UNSUPPORTED',
      'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is prohibited.',
      { retryable: false },
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ProviderError('UNSUPPORTED', `Invalid provider endpoint URL: ${baseUrl}`, { retryable: false });
  }

  if (parsed.username || parsed.password) {
    throw new ProviderError(
      'UNSUPPORTED',
      'Security error [ENDPOINT_CREDENTIALS_FORBIDDEN]: embedded credentials in provider URL are prohibited.',
      { retryable: false },
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && options?.allowLocalhost)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_SCHEME_BLOCKED]: provider endpoint must use https:// (got ${parsed.protocol} for ${host}).`,
      { retryable: false },
    );
  }

  // Block loopback unless explicitly opted in with allowLocalhost=true on http://
  if (isLocal && !(parsed.protocol === 'http:' && options?.allowLocalhost)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_LOOPBACK_BLOCKED]: loopback endpoint host ${host} is prohibited.`,
      { retryable: false },
    );
  }

  // Block cloud metadata, link-local, private RFC1918, CGNAT, obfuscated IPs, and IPv6 ULA/link-local
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    /^\d+$/.test(host) ||
    /^0x[0-9a-f]+$/i.test(host)
  ) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_METADATA_BLOCKED]: endpoint host ${host} is prohibited.`,
      { retryable: false },
    );
  }

  const ipVer = isIP(host);
  if (!isLocal && ipVer === 4 && isPrivateOrBlockedIpv4(host)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/reserved IPv4 endpoint host ${host} is prohibited.`,
      { retryable: false },
    );
  }
  if (!isLocal && ipVer === 6 && isPrivateOrBlockedIpv6(host)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/link-local IPv6 endpoint host ${host} is prohibited.`,
      { retryable: false },
    );
  }

  // Phase 4.3.1.2: Reject arbitrary non-builtin HTTPS domains to eliminate custom-endpoint SSRF / DNS rebinding TOCTOU.
  if (!isLocal && !TRUSTED_BUILTIN_PROVIDER_HTTPS_HOSTS.has(host)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [CUSTOM_ENDPOINT_DISABLED]: arbitrary custom endpoint host "${host}" is prohibited; only built-in official HTTPS vendor endpoints are permitted.`,
      { retryable: false },
    );
  }

  return parsed;
}

export function resolveApiKey(config: LlmModelConfig): string {
  assertNoEmbeddedApiKey(config);
  if (!config.apiKeyEnv) return '';
  return process.env[config.apiKeyEnv] || '';
}

/**
 * Cancellable sleep helper for retry backoff (Phase 3 P1).
 * Clears its timer and detaches the abort listener in all exit paths (zero timer/listener leaks).
 */
export function sleepWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false }),
    );
  }
  const clampedDelay = Math.max(0, delayMs);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false }));
        return;
      }
      resolve();
    }, clampedDelay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Executes a side-effect-free provider call with bounded, cancellable serial exponential backoff + jitter
 * strictly for retryable `ProviderError` instances (`err instanceof ProviderError && err.retryable === true`).
 * Never silently changes models and never initiates a follow-up request once aborted.
 */
export async function invokeWithRetry<T>(
  fn: () => Promise<T>,
  options?: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 2;
  const baseDelayMs = options?.baseDelayMs ?? 300;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options?.signal?.aborted) {
      throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
    }
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (options?.signal?.aborted) {
        if (err instanceof ProviderError && err.code === 'TIMEOUT' && !err.retryable) {
          throw err;
        }
        throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
      }
      const retryable = err instanceof ProviderError && err.retryable === true;
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * Math.max(1, baseDelayMs / 2));
      const delay = baseDelayMs * 2 ** attempt + jitter;
      await sleepWithSignal(delay, options?.signal);
      if (options?.signal?.aborted) {
        throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
      }
    }
  }
  throw lastErr;
}

/**
 * Streams an HTTP response body via `response.body.getReader()` while strictly enforcing a
 * cumulative UTF-8 byte ceiling (`maxBytes`, default 256 KiB).
 * - Immediately calls `reader.cancel()` upon exceeding `maxBytes` without reading further chunks.
 * - Uses streaming `TextDecoder` so multi-byte UTF-8 sequences split across chunks decode cleanly.
 * - Uses `Content-Length` only as an early-reject optimization (never as a substitute for true
 *   streaming byte counting).
 * - Treats `response.body === null` as empty text so downstream JSON parsing rejects with `INVALID_RESPONSE`.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = MAX_PROVIDER_HTTP_BODY_BYTES,
): Promise<string> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const declaredBytes = Number(trimmed);
      if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
        if (response.body) {
          let preReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          try {
            preReader = response.body.getReader();
            await preReader.cancel('MAX_PROVIDER_HTTP_BODY_BYTES_EXCEEDED');
          } catch {
            // ignore cancellation errors on already-closed or locked streams
          } finally {
            try {
              preReader?.releaseLock();
            } catch {
              // ignore releaseLock errors
            }
          }
        }
        throw new ProviderError(
          'INVALID_RESPONSE',
          `HTTP response Content-Length (${declaredBytes} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
          { retryable: false, statusCode: response.status },
        );
      }
    }
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        const chunk =
          value instanceof Uint8Array
            ? value
            : new Uint8Array(value as ArrayBufferLike);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel('MAX_PROVIDER_HTTP_BODY_BYTES_EXCEEDED');
          } catch {
            // ignore cancel error
          }
          throw new ProviderError(
            'INVALID_RESPONSE',
            `HTTP response body exceeded maximum allowed size of ${maxBytes} UTF-8 bytes.`,
            { retryable: false, statusCode: response.status },
          );
        }
        text += decoder.decode(chunk, { stream: true });
      }
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if lock already released
    }
  }
}

/**
 * Legacy uncontrolled HTTP provider factory — retired from production in Phase 4.3.1.2.
 * All legacy OpenAI-compatible, Anthropic, and Gemini HTTP fetch implementations have been removed
 * from production source so the sole real LLM HTTP egress path is `ControlledLLMGateway`.
 */
export function createHttpProvider(_config: LlmModelConfig): TypedLlmProvider {
  throw new ProviderError(
    'UNSUPPORTED',
    'Security error [LEGACY_LLM_PATH_DISABLED]: legacy createHttpProvider() has been retired from production; all real LLM requests must route through ControlledLLMGateway.',
    { retryable: false },
  );
}

/**
 * Legacy uncontrolled HTTP transport — disabled in Phase 4.3.1.1 so no legacy CLI/analyzer/bench path
 * can bypass ControlledLLMGateway policy, budgets, or mandatory audit logging.
 */
export const defaultHttpTransport: LlmTransport = async (): Promise<LlmChatResponse> => {
  throw new ProviderError(
    'UNSUPPORTED',
    'Security error [LEGACY_LLM_PATH_DISABLED]: defaultHttpTransport direct LLM egress is disabled; all production LLM requests must route through ControlledLLMGateway.',
    { retryable: false },
  );
};

// Phase 4.3.1: Real LLM Provider Abstraction & Controlled AI Gateway exports
export * from './providerErrors.ts';
export * from './providerConfig.ts';
export * from './providerResponse.ts';
export * from './schemas/llmResponseSchema.ts';
export * from './providers/openaiCompatibleProvider.ts';
export * from './providerFactory.ts';
export * from './providerAudit.ts';
export * from './controlledGateway.ts';
export * from './controlledSemanticReview.ts';
