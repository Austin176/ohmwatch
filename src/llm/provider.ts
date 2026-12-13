// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from 'node:net';
import { isBlockedIpv4, isBlockedIpv6 } from './providerConfig.ts';

export type LlmProtocol = 'openai-compatible' | 'anthropic' | 'gemini';
export const MAX_PROVIDER_HTTP_BODY_BYTES = 256 * 1024;
export type ProviderErrorCode = 'AUTH' | 'RATE_LIMIT' | 'TIMEOUT' | 'NETWORK' | 'INVALID_RESPONSE' | 'UNSUPPORTED';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(code: ProviderErrorCode, message: string, options?: { retryable?: boolean; statusCode?: number }) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options?.retryable ?? (code === 'RATE_LIMIT' || code === 'TIMEOUT' || code === 'NETWORK');
    this.statusCode = options?.statusCode;
  }
}

export interface ProviderCapabilities { toolCalling: boolean; jsonSchema: boolean; streaming: boolean; }
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
}
export interface ToolDefinition { name: string; description: string; parameters: Record<string, unknown>; }
export interface ToolCall { id: string; name: string; arguments: Record<string, unknown>; }
export interface TypedLlmRequest {
  messages: ChatMessage[]; tools?: ToolDefinition[]; signal?: AbortSignal;
  timeoutMs?: number; temperature?: number; maxTokens?: number;
}
export interface TypedLlmResponse {
  text: string;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error' | 'unknown';
  usage?: { inputTokens?: number; outputTokens?: number };
  modelIdentity: { configuredModel: string; responseModel: string; endpointHost: string };
  durationMs: number;
}
export interface TypedLlmProvider {
  readonly id: string;
  readonly vendor: string;
  readonly capabilities: ProviderCapabilities;
  chat(req: TypedLlmRequest): Promise<TypedLlmResponse>;
}
export interface LlmModelConfig {
  id: string; vendor: string; protocol: LlmProtocol; model: string; baseUrl: string;
  apiKeyEnv?: string; temperature?: number; maxTokens?: number; timeoutMs?: number; allowLocalhost?: boolean;
}
export interface LlmChatRequest { systemPrompt: string; userPrompt: string; }
export interface LlmChatResponse {
  content: string; resolvedModel: string; durationMs: number;
  finishReason?: 'stop' | 'length' | 'unknown';
  usage?: { inputTokens?: number; outputTokens?: number };
}
export type LlmTransport = (config: LlmModelConfig, req: LlmChatRequest) => Promise<LlmChatResponse>;

export const BUILTIN_VENDOR_PRESETS: Record<
  string,
  { vendor: string; protocol: LlmProtocol; baseUrl: string; defaultModel: string; apiKeyEnv: string }
> = {
  deepseek: { vendor: 'DeepSeek', protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  qwen: { vendor: 'Alibaba-Qwen', protocol: 'openai-compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModel: 'qwen-plus', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  openai: { vendor: 'OpenAI', protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY' },
  anthropic: { vendor: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-3-5-sonnet-latest', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  gemini: { vendor: 'Google-Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-2.5-flash', apiKeyEnv: 'GEMINI_API_KEY' },
  moonshot: { vendor: 'Moonshot-Kimi', protocol: 'openai-compatible', baseUrl: 'https://api.moonshot.cn/v1', defaultModel: 'kimi-k2-0711-preview', apiKeyEnv: 'MOONSHOT_API_KEY' },
  zhipu: { vendor: 'Zhipu-GLM', protocol: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: 'glm-4-plus', apiKeyEnv: 'ZHIPU_API_KEY' },
  ollama: { vendor: 'Ollama-Local', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:7b', apiKeyEnv: '' },
};

const TRUSTED_BUILTIN_PROVIDER_HTTPS_HOSTS: ReadonlySet<string> = new Set(
  Object.values(BUILTIN_VENDOR_PRESETS).filter((p) => p.baseUrl.startsWith('https://')).map((p) => new URL(p.baseUrl).hostname.toLowerCase()),
);

export function assertNoEmbeddedApiKey(config: unknown, sourceLabel = 'LlmModelConfig'): void {
  if (!config || typeof config !== 'object') return;
  const rec = config as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(rec, 'apiKey') && rec.apiKey !== undefined) {
    throw new ProviderError('AUTH', `Security error [EMBEDDED_API_KEY_FORBIDDEN]: ${sourceLabel} must not contain an embedded "apiKey" field; specify "apiKeyEnv" referencing a runtime environment variable instead.`, { retryable: false });
  }
}

export function validateProviderEndpoint(baseUrl: string, options?: { allowLocalhost?: boolean }): URL {
  function unsupported(msg: string): never { throw new ProviderError('UNSUPPORTED', msg, { retryable: false }); }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') unsupported('Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is prohibited.');
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { unsupported(`Invalid provider endpoint URL: ${baseUrl}`); }
  if (parsed!.username || parsed!.password) unsupported('Security error [ENDPOINT_CREDENTIALS_FORBIDDEN]: embedded credentials in provider URL are prohibited.');

  const host = parsed!.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const localHttpAllowed = parsed!.protocol === 'http:' && isLocal && Boolean(options?.allowLocalhost);
  if (parsed!.protocol !== 'https:' && !localHttpAllowed) unsupported(`Security error [SSRF_SCHEME_BLOCKED]: provider endpoint must use https:// (got ${parsed!.protocol} for ${host}).`);
  if (isLocal && !localHttpAllowed) unsupported(`Security error [SSRF_LOOPBACK_BLOCKED]: loopback endpoint host ${host} is prohibited.`);
  if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal' || host === 'metadata' || host === '0.0.0.0' || host.endsWith('.localhost') || host.endsWith('.internal') || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    unsupported(`Security error [SSRF_METADATA_BLOCKED]: endpoint host ${host} is prohibited.`);
  }
  const ipVer = isIP(host);
  if (!isLocal && ipVer === 4 && isBlockedIpv4(host)) unsupported(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/reserved IPv4 endpoint host ${host} is prohibited.`);
  if (!isLocal && ipVer === 6 && isBlockedIpv6(host)) unsupported(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/link-local IPv6 endpoint host ${host} is prohibited.`);
  if (!isLocal && !TRUSTED_BUILTIN_PROVIDER_HTTPS_HOSTS.has(host)) {
    unsupported(`Security error [CUSTOM_ENDPOINT_DISABLED]: arbitrary custom endpoint host "${host}" is prohibited; only built-in official HTTPS vendor endpoints are permitted.`);
  }
  return parsed!;
}

export function resolveApiKey(config: LlmModelConfig): string {
  assertNoEmbeddedApiKey(config);
  return config.apiKeyEnv ? process.env[config.apiKeyEnv] || '' : '';
}

export function sleepWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  const abortErr = () => new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
  if (signal?.aborted) return Promise.reject(abortErr());
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortErr());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(abortErr());
      else resolve();
    }, Math.max(0, delayMs));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function invokeWithRetry<T>(
  fn: () => Promise<T>,
  options?: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 2;
  const baseDelayMs = options?.baseDelayMs ?? 300;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options?.signal?.aborted) throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (options?.signal?.aborted) {
        if (err instanceof ProviderError && err.code === 'TIMEOUT' && !err.retryable) throw err;
        throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
      }
      if (!(err instanceof ProviderError && err.retryable) || attempt >= maxRetries) throw err;
      const delay = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * Math.max(1, baseDelayMs / 2));
      await sleepWithSignal(delay, options?.signal);
      if (options?.signal?.aborted) throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
    }
  }
  throw lastErr;
}

export async function readBoundedResponseText(response: Response, maxBytes: number = MAX_PROVIDER_HTTP_BODY_BYTES): Promise<string> {
  const cl = response.headers?.get?.('content-length')?.trim();
  if (cl && /^\d+$/.test(cl)) {
    const declared = Number(cl);
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      if (response.body) {
        let r: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try { r = response.body.getReader(); await r.cancel('MAX_PROVIDER_HTTP_BODY_BYTES_EXCEEDED'); } catch { /* ignore */ }
        finally { try { r?.releaseLock(); } catch { /* ignore */ } }
      }
      throw new ProviderError('INVALID_RESPONSE', `HTTP response Content-Length (${declared} bytes) exceeds maximum allowed size (${maxBytes} bytes).`, { retryable: false, statusCode: response.status });
    }
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel('MAX_PROVIDER_HTTP_BODY_BYTES_EXCEEDED'); } catch { /* ignore */ }
        throw new ProviderError('INVALID_RESPONSE', `HTTP response body exceeded maximum allowed size of ${maxBytes} UTF-8 bytes.`, { retryable: false, statusCode: response.status });
      }
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

export function createHttpProvider(_config: LlmModelConfig): TypedLlmProvider {
  throw new ProviderError('UNSUPPORTED', 'Security error [LEGACY_LLM_PATH_DISABLED]: legacy createHttpProvider() has been retired from production; all real LLM requests must route through ControlledLLMGateway.', { retryable: false });
}

export const defaultHttpTransport: LlmTransport = async (): Promise<LlmChatResponse> => {
  throw new ProviderError('UNSUPPORTED', 'Security error [LEGACY_LLM_PATH_DISABLED]: defaultHttpTransport direct LLM egress is disabled; all production LLM requests must route through ControlledLLMGateway.', { retryable: false });
};

export * from './providerErrors.ts';
export * from './providerConfig.ts';
export * from './providerResponse.ts';
export * from './schemas/llmResponseSchema.ts';
export * from './providers/openaiCompatibleProvider.ts';
export * from './providerFactory.ts';
export * from './providerAudit.ts';
export * from './controlledGateway.ts';
export * from './controlledSemanticReview.ts';
