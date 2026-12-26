// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { chatModelOptions, chatStructuredOutputMode } from '../modelPolicy.ts';
import {
  assertResolvedEndpointNotPrivate, LLM_API_PROTOCOL_VERSION, MAX_LLM_OUTPUT_BYTES, MAX_LLM_OUTPUT_TOKENS,
  MAX_LLM_TIMEOUT_MS, localModelEndpoint, validateModelId, validateStrictLlmEndpoint, type DnsLookupFn, type OpenAiCompatibleProviderConfig,
} from '../providerConfig.ts';
import {
  LlmGatewayError,
  createHttpStatusLlmError,
  parseRetryAfterSeconds,
  type LlmGatewayErrorCode,
} from '../providerErrors.ts';
import type { LLMProvider, LlmConfigValidationResult, LlmGenerateRequest, LlmGenerateResponse, LlmProviderCapabilities } from '../providerResponse.ts';

export class UnsupportedResponseFormatError extends LlmGatewayError {}

function rejectsResponseFormat(body: string): boolean {
  let message = body.trim();
  try {
    const parsed = JSON.parse(body);
    const error = parsed?.error ?? parsed;
    if (error?.param === 'response_format' && ['unsupported_parameter', 'unknown_parameter', 'unsupported_value'].includes(error.code)) return true;
    message = typeof error === 'string' ? error : error?.message;
    if (typeof message !== 'string') return false;
  } catch {
    if (/^[{\[]/.test(message)) return false;
  }
  const normalized = message.toLowerCase().replace(/['"\x60]/g, '');
  return /\bresponse_format\b\s*(?::\s*)?(?:(?:parameter|field|option|type) )?(?:is )?(?:not supported|unsupported|not allowed|not permitted|unrecognized)\b/.test(normalized)
    || /\b(?:unsupported|unknown|unrecognized|unexpected|does not support)(?: request)?(?: parameter| argument| field| option)?\s*:?\s+\bresponse_format\b/.test(normalized);
}

function authorizationValue(key: string): string {
  return ['Bearer', key.trim()].join(' ');
}

const MAX_ERROR_BODY_BYTES = 4 * 1024;
const VALID_FINISH_REASONS = new Set<LlmGenerateResponse['finishReason']>([
  'stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'error',
]);

async function readStrictUtf8BoundedBody(
  response: Response,
  maxBytes: number,
  errOpts: { providerId: string; requestId: string; knownSecrets: ReadonlyArray<string> },
): Promise<string> {
  const mkErr = (code: LlmGatewayErrorCode, msg: string) => new LlmGatewayError(code, msg, { retryable: false, statusCode: response.status, ...errOpts });
  const cl = response.headers?.get?.('content-length')?.trim();
  if (cl && /^\d+$/.test(cl)) {
    const declared = Number(cl);
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      try { await response.body?.cancel('LLM_OUTPUT_TOO_LARGE'); } catch { /* ignore */ }
      throw mkErr('LLM_OUTPUT_TOO_LARGE', `HTTP Content-Length (${declared} bytes) exceeds maximum allowed response bytes (${maxBytes}).`);
    }
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
      if ((totalBytes += chunk.byteLength) > maxBytes) {
        try { await reader.cancel('LLM_OUTPUT_TOO_LARGE'); } catch { /* ignore */ }
        throw mkErr('LLM_OUTPUT_TOO_LARGE', `HTTP response body exceeded maximum allowed size of ${maxBytes} UTF-8 bytes.`);
      }
      try { text += decoder.decode(chunk, { stream: true }); } catch {
        try { await reader.cancel('INVALID_UTF8'); } catch { /* ignore */ }
        throw mkErr('LLM_RESPONSE_INVALID', 'HTTP response body contains invalid UTF-8 byte sequences.');
      }
    }
    try { return text + decoder.decode(); } catch {
      throw mkErr('LLM_RESPONSE_INVALID', 'HTTP response body terminated with incomplete UTF-8 sequence.');
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

export interface OpenAiCompatibleProviderDeps {
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn;
}

export class OpenAiCompatibleLlmProvider implements LLMProvider {
  readonly providerId: string;
  readonly model: string;
  private readonly config: OpenAiCompatibleProviderConfig;
  private readonly fetchFn: typeof fetch;
  private readonly usesDefaultFetch: boolean;
  private readonly dnsLookupFn?: DnsLookupFn;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputTokens: number;
  private readonly defaultMaxOutputBytes: number;

  constructor(config: OpenAiCompatibleProviderConfig, deps?: OpenAiCompatibleProviderDeps) {
    this.config = { ...config };
    this.providerId = config.providerId.trim() || 'openai-compatible';
    this.model = (config.model ?? '').trim();
    this.usesDefaultFetch = deps?.fetchFn === undefined;
    this.fetchFn = deps?.fetchFn ?? globalThis.fetch;
    this.dnsLookupFn = deps?.dnsLookupFn;
    this.defaultTimeoutMs = config.timeoutMs ?? MAX_LLM_TIMEOUT_MS;
    this.defaultMaxOutputTokens = config.maxOutputTokens ?? MAX_LLM_OUTPUT_TOKENS;
    this.defaultMaxOutputBytes = config.maxOutputBytes ?? MAX_LLM_OUTPUT_BYTES;
  }

  private checkedEndpoint(): URL {
    const local = localModelEndpoint(this.providerId.replace(/^openai-compatible:/, ''), this.config.endpoint);
    return local ? new URL(local) : validateStrictLlmEndpoint(this.config.endpoint, {
      allowCustomEndpoint: this.config.allowCustomEndpoint, trustedCustomHosts: this.config.trustedCustomHosts,
    });
  }

  validateConfig(): LlmConfigValidationResult {
    const errors: string[] = [];
    for (const check of [
      () => {
        if (this.checkedEndpoint().protocol === 'https:' && !this.config.apiKey?.trim()) {
          errors.push('Missing API key in runtime configuration.');
        }
      },
      () => validateModelId(this.config.model),
    ]) {
      try { check(); } catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
    }
    return { valid: errors.length === 0, errors };
  }

  getCapabilities(): LlmProviderCapabilities {
    return Object.freeze({
      providerType: 'openai-compatible',
      endpoint: this.config.endpoint,
      model: this.model,
      apiProtocolVersion: LLM_API_PROTOCOL_VERSION,
      structuredOutputMode: chatStructuredOutputMode(this.model),
      supportsTools: false,
      timeoutMs: this.defaultTimeoutMs,
      maxOutputTokens: this.defaultMaxOutputTokens,
    });
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const errBase = { providerId: this.providerId, requestId: request.requestId, knownSecrets: [this.config.apiKey] };
    function fail(code: LlmGatewayErrorCode, msg: string, opts?: { retryable?: boolean; statusCode?: number }): never {
      throw new LlmGatewayError(code, msg, { retryable: false, ...errBase, ...opts });
    }

    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') fail('LLM_CONFIG_INVALID', 'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden.');
    const parsedEndpoint = this.checkedEndpoint();
    validateModelId(this.config.model);
    const local = parsedEndpoint.protocol === 'http:';
    if (!local && !this.config.apiKey?.trim()) fail('LLM_AUTH_FAILED', 'Missing LLM API key.');
    if (request.abortSignal?.aborted) fail('LLM_ABORTED', 'LLM request was cancelled before dispatch.');

    const timeoutMs = Math.min(request.timeoutMs, this.defaultTimeoutMs);
    const maxOutputTokens = Math.min(request.maxOutputTokens, this.defaultMaxOutputTokens);
    const maxOutputBytes = Math.min(request.maxOutputBytes, this.defaultMaxOutputBytes);
    const base = (local ? parsedEndpoint.href : this.config.endpoint).replace(/\/+$/, '');
    const completionsUrl = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const requestBody = {
      model: this.model,
      ...chatModelOptions(parsedEndpoint.hostname, this.model, maxOutputTokens, this.config.enableWebSearch === true),
      ...(!request.omitResponseFormat && { response_format: chatStructuredOutputMode(this.model) === 'json_schema'
        ? { type: 'json_schema', json_schema: { name: 'ohmwatch_response', strict: true, schema: request.responseSchema } }
        : { type: 'json_object' } }),
      messages: [{ role: 'system', content: request.systemPrompt }, { role: 'user', content: request.userPrompt }],
    };

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => controller.abort('EXTERNAL_ABORT');
    request.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort('REQUEST_TIMEOUT'); }, timeoutMs);
    const t0 = Date.now();

    try {
      if (!local && (this.usesDefaultFetch || this.dnsLookupFn !== undefined)) {
        await assertResolvedEndpointNotPrivate(parsedEndpoint, this.dnsLookupFn, controller.signal);
        controller.signal.throwIfAborted();
      }
      const response = await this.fetchFn(completionsUrl, {
        method: 'POST', redirect: 'manual', credentials: 'omit', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(!local && { Authorization: authorizationValue(this.config.apiKey) }) },
        body: JSON.stringify(requestBody),
      });

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        try { await response.body?.cancel('REDIRECT_REJECTED'); } catch { /* ignore */ }
        fail('LLM_CONFIG_INVALID', `Security error [REDIRECT_REJECTED]: provider endpoint returned HTTP redirect (${response.status}); redirects are strictly forbidden.`, { statusCode: response.status });
      }
      if (!response.ok) {
        let body = '[ERROR_BODY_UNAVAILABLE]';
        try { body = await readStrictUtf8BoundedBody(response, MAX_ERROR_BODY_BYTES, errBase); } catch {
          controller.signal.throwIfAborted();
        }
        if (!request.omitResponseFormat && (response.status === 400 || response.status === 422) && rejectsResponseFormat(body)) {
          throw new UnsupportedResponseFormatError('LLM_RESPONSE_INVALID', 'Provider rejected response_format.', { ...errBase, statusCode: response.status });
        }
        throw createHttpStatusLlmError(response.status, {
          bodySnippet: body,
          retryAfterSec: parseRetryAfterSeconds(response.headers),
          ...errBase,
        });
      }

      const rawWireText = await readStrictUtf8BoundedBody(response, Math.min(maxOutputBytes + 16 * 1024, 256 * 1024), errBase);
      let wireObj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawWireText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('response envelope is not a JSON object');
        wireObj = parsed as Record<string, unknown>;
      } catch (err) {
        fail('LLM_RESPONSE_INVALID', `Provider returned malformed JSON envelope: ${err instanceof Error ? err.message : 'parse failed'}`, { statusCode: response.status });
      }

      const firstChoice = (Array.isArray(wireObj!.choices) ? wireObj!.choices[0] : undefined) as Record<string, unknown> | undefined;
      if (!firstChoice || typeof firstChoice !== 'object') fail('LLM_RESPONSE_INVALID', 'Provider response missing choices[0].', { statusCode: response.status });

      const message = firstChoice!.message as Record<string, unknown> | undefined;
      const rawFinish = firstChoice!.finish_reason as LlmGenerateResponse['finishReason'];
      const finishReason: LlmGenerateResponse['finishReason'] = VALID_FINISH_REASONS.has(rawFinish) ? rawFinish : 'unknown';
      const toolCallsPresent = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
      const functionCallPresent = Boolean(message?.function_call);

      if (toolCallsPresent || finishReason === 'tool_calls') fail('LLM_RESPONSE_INVALID', 'Security error [TOOL_CALLS_FORBIDDEN]: provider returned tool_calls in read-only Phase 4.3.1 mode.', { statusCode: response.status });
      if (functionCallPresent || finishReason === 'function_call') fail('LLM_RESPONSE_INVALID', 'Security error [FUNCTION_CALL_FORBIDDEN]: provider returned function_call in read-only Phase 4.3.1 mode.', { statusCode: response.status });

      if (message?.refusal) fail('LLM_RESPONSE_INVALID', 'Provider declined the request.');
      // Never promote a reasoning trace to the answer. Relays can split final text into parts.
      const rawContent = message?.content;
      const content = typeof rawContent === 'string' ? rawContent : Array.isArray(rawContent)
        ? rawContent.map(part => {
            if (part?.type !== 'text' || typeof part.text !== 'string' || part.tool_calls || part.function_call) {
              fail('LLM_RESPONSE_INVALID', 'Unexpected content part.');
            }
            return part.text as string;
          }).join('') : '';
      if (finishReason === 'stop' && !content.trim()) fail('LLM_RESPONSE_INVALID', 'Provider returned no final text.');
      if (this.config.apiKey.length >= 4 && (content.includes(this.config.apiKey) ||
          (typeof wireObj!.model === 'string' && wireObj!.model.includes(this.config.apiKey)))) {
        fail('LLM_RESPONSE_INVALID', 'Unsafe provider response.');
      }
      const u = wireObj!.usage as Record<string, unknown> | undefined;
      const finiteNum = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
      const details = u?.completion_tokens_details as Record<string, unknown> | undefined;
      const reasoningTokens = finiteNum(details?.reasoning_tokens);

      return {
        requestId: request.requestId,
        providerId: this.providerId,
        model: typeof wireObj!.model === 'string' && wireObj!.model.trim() ? wireObj!.model.trim() : this.model,
        content,
        finishReason,
        usage: { inputTokens: finiteNum(u?.prompt_tokens), outputTokens: finiteNum(u?.completion_tokens),
          ...(reasoningTokens !== undefined && { reasoningTokens }) },
        latencyMs: Date.now() - t0,
        responseHash: createHash('sha256').update(content, 'utf-8').digest('hex'),
        toolCallsPresent,
        functionCallPresent,
      };
    } catch (err) {
      if (err instanceof LlmGatewayError) throw err;
      if (request.abortSignal?.aborted) fail('LLM_ABORTED', 'LLM request was cancelled by caller AbortSignal.');
      if (timedOut || (err as { name?: string })?.name === 'AbortError') fail('LLM_TIMEOUT', `LLM request timed out after ${timeoutMs}ms.`);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const causeMsg = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
      throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `Network/TLS failure calling provider ${this.providerId}: ${rawMsg}${causeMsg}`, { retryable: true, ...errBase });
    } finally {
      clearTimeout(timer);
      request.abortSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

export interface OpenAiCompatibleModelsFetchParams {
  readonly providerId: string;
  readonly url: URL;
  readonly local: boolean;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn;
}

/**
 * Authorized OpenAI-compatible GET /models transport (single egress boundary).
 * Enforces DNS SSRF checks, redirect: 'manual', bounded UTF-8 reading,
 * and unified 401/402/403/429 Chinese circuit-breaker diagnostics.
 */
export async function fetchOpenAiCompatibleModelsBody(
  params: OpenAiCompatibleModelsFetchParams,
): Promise<{ readonly status: number; readonly rawText: string }> {
  const errBase = { providerId: params.providerId, requestId: 'model_discovery', knownSecrets: [params.apiKey] };
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden.',
      { retryable: false, ...errBase },
    );
  }
  const usesDefaultFetch = params.fetchFn === undefined;
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  if (params.abortSignal?.aborted) {
    throw new LlmGatewayError('LLM_ABORTED', '模型列表发现请求已取消。', { retryable: false, ...errBase });
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => controller.abort('EXTERNAL_ABORT');
  params.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort('REQUEST_TIMEOUT');
  }, params.timeoutMs);

  try {
    if (!params.local && (usesDefaultFetch || params.dnsLookupFn !== undefined)) {
      await assertResolvedEndpointNotPrivate(params.url, params.dnsLookupFn, controller.signal);
      controller.signal.throwIfAborted();
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (params.apiKey) headers['Authorization'] = authorizationValue(params.apiKey);
    const response = await fetchFn(params.url.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers,
      signal: controller.signal,
    });
    if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      try { await response.body?.cancel('REDIRECT_REJECTED'); } catch { /* ignore */ }
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [REDIRECT_REJECTED]: model discovery endpoint returned HTTP redirect (${response.status}); redirects are strictly forbidden.`,
        { retryable: false, statusCode: response.status, ...errBase },
      );
    }
    if (!response.ok) {
      let body = '';
      try {
        body = await readStrictUtf8BoundedBody(response, MAX_ERROR_BODY_BYTES, errBase);
      } catch {
        controller.signal.throwIfAborted();
      }
      throw createHttpStatusLlmError(response.status, {
        bodySnippet: body,
        retryAfterSec: parseRetryAfterSeconds(response.headers),
        contextLabel: 'Model discovery',
        ...errBase,
      });
    }
    const rawText = await readStrictUtf8BoundedBody(response, params.maxResponseBytes, errBase);
    return { status: response.status, rawText };
  } catch (err) {
    if (err instanceof LlmGatewayError) throw err;
    if (params.abortSignal?.aborted) {
      throw new LlmGatewayError('LLM_ABORTED', '模型列表发现请求已取消。', { retryable: false, ...errBase });
    }
    if (timedOut || (err as { name?: string })?.name === 'AbortError') {
      throw new LlmGatewayError('LLM_TIMEOUT', `模型列表发现请求超时（>${params.timeoutMs}ms）。`, { retryable: false, ...errBase });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `模型发现网络/TLS 失败（${params.providerId}）：${rawMsg}`, {
      retryable: true,
      ...errBase,
    });
  } finally {
    clearTimeout(timer);
    params.abortSignal?.removeEventListener('abort', onExternalAbort);
  }
}
