// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { chatTokenLimit } from '../modelPolicy.ts';
import { assertResolvedEndpointNotPrivate, nativeBase, DEFAULT_LLM_REQUEST_BUDGET,
  type NativeProtocol, type OpenAiCompatibleProviderConfig } from '../providerConfig.ts';
import { LlmGatewayError, createHttpStatusLlmError, parseRetryAfterSeconds } from '../providerErrors.ts';
import { readBoundedResponseText, ProviderError } from '../provider.ts';
import type { LLMProvider, LlmGenerateRequest, LlmGenerateResponse } from '../providerResponse.ts';
import type { OpenAiCompatibleProviderDeps } from './openaiCompatibleProvider.ts';

function invalid(): never {
  throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Invalid native response or unexpected tool call.');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function tokens(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function decode(protocol: NativeProtocol, text: string) {
  if (text.includes('\uFFFD')) invalid();
  let wire;
  try { wire = object(JSON.parse(text)); } catch { invalid(); }
  if (wire.error) invalid();
  const gemini = protocol === 'gemini';
  const usage = object((gemini ? wire.usageMetadata : wire.usage) ?? {});
  let content: string;
  let reason: unknown;
  if (protocol === 'azure') {
    if (!Array.isArray(wire.choices) || wire.choices.length !== 1) invalid();
    const choice = object(wire.choices[0]);
    const message = object(choice.message);
    if (message.tool_calls || message.function_call || typeof message.content !== 'string') invalid();
    content = message.content;
    reason = choice.finish_reason;
  } else {
    let parts = wire.content;
    reason = wire.stop_reason;
    if (gemini) {
      if (!Array.isArray(wire.candidates) || wire.candidates.length !== 1) invalid();
      const candidate = object(wire.candidates[0]);
      reason = candidate.finishReason;
      parts = object(candidate.content).parts;
    }
    if (!Array.isArray(parts)) invalid();
    content = parts.map(value => {
      const part = object(value);
      if (gemini) {
        if (part.functionCall || part.functionResponse || part.executableCode) invalid();
        if (part.thought === true) return '';
      } else {
        if (part.type === 'thinking' || part.type === 'redacted_thinking') return '';
        if (part.type !== 'text') invalid();
      }
      if (typeof part.text !== 'string') invalid();
      return part.text;
    }).join('');
  }
  const [stop, length] = protocol === 'azure' ? ['stop', 'length'] : gemini ? ['STOP', 'MAX_TOKENS'] : ['end_turn', 'max_tokens'];
  const finishReason: LlmGenerateResponse['finishReason'] = reason === stop ? 'stop' : reason === length ? 'length' : 'unknown';
  if (!content.trim() && finishReason !== 'length') invalid();
  const reasoningTokens = gemini ? tokens(usage.thoughtsTokenCount) : undefined;
  const visibleTokens = gemini ? tokens(usage.candidatesTokenCount) : undefined;
  return { content, finishReason, usage: {
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    inputTokens: tokens(gemini ? usage.promptTokenCount : protocol === 'azure' ? usage.prompt_tokens : usage.input_tokens),
    outputTokens: gemini ? (visibleTokens === undefined ? undefined : visibleTokens + (reasoningTokens ?? 0))
      : tokens(protocol === 'azure' ? usage.completion_tokens : usage.output_tokens),
  } };
}

function payload(protocol: NativeProtocol, model: string, request: LlmGenerateRequest, limit: number) {
  const { systemPrompt, userPrompt } = request;
  if (protocol === 'anthropic') return { model, system: systemPrompt, max_tokens: limit,
    messages: [{ role: 'user', content: userPrompt }] };
  if (protocol === 'gemini') return { systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: { maxOutputTokens: limit, responseMimeType: 'application/json' } };
  return { ...chatTokenLimit(model, limit), response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }] };
}

export function nativeTransport(config: OpenAiCompatibleProviderConfig, protocol: NativeProtocol, deps?: OpenAiCompatibleProviderDeps) {
  const { model, apiVersion, apiKey } = config;
  const base = nativeBase(protocol, config.endpoint);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model) ||
      (protocol === 'azure' && !/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(apiVersion ?? ''))) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Invalid native model, deployment or API version.');
  }
  if (!apiKey.trim()) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Missing API key.');
  const url = protocol === 'azure' ? base + '/openai/deployments/' + model + '/chat/completions?api-version=' + apiVersion
    : protocol === 'gemini' ? base + '/models/' + model + ':generateContent' : base + '/messages';
  if (/[\r\n\0]/.test(apiKey)) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Invalid native API key.');
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.set(protocol === 'azure' ? 'api-key' : protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key', apiKey);
  if (protocol === 'anthropic') headers.set('anthropic-version', '2023-06-01');

  return async (body: BodyInit, signal?: AbortSignal | null, stream = false) => {
    const target = stream && protocol === 'gemini' ? url.replace(':generateContent', ':streamGenerateContent?alt=sse') : url;
    nativeBase(protocol, base);
    await assertResolvedEndpointNotPrivate(new URL(target), deps?.dnsLookupFn);
    signal?.throwIfAborted();
    const fetchFn = deps?.fetchFn ?? globalThis.fetch;
    const response = await fetchFn(target, {
      method: 'POST', headers, body, signal, redirect: 'manual', credentials: 'omit',
    });
    if (response.ok && !response.redirected) return response;
    void response.body?.cancel().catch(() => {});
    const status = response.status;
    if (response.redirected || response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [REDIRECT_REJECTED]: Native request redirected (HTTP ${status}); redirects are strictly forbidden.`,
        { retryable: false, statusCode: status, providerId: config.providerId, knownSecrets: [apiKey] },
      );
    }
    throw createHttpStatusLlmError(status, {
      retryAfterSec: parseRetryAfterSeconds(response.headers),
      providerId: config.providerId,
      knownSecrets: [apiKey],
      contextLabel: 'Native',
    });
  };
}

export function createNativeProvider(config: OpenAiCompatibleProviderConfig, protocol: NativeProtocol, deps?: OpenAiCompatibleProviderDeps): LLMProvider {
  const { providerId, model, endpoint } = config;
  const send = nativeTransport(config, protocol, deps);
  const { timeoutMs, maxOutputTokens, maxOutputBytes } = { ...DEFAULT_LLM_REQUEST_BUDGET, ...config };
  return {
    providerId, model,
    validateConfig: () => ({ valid: true, errors: [] }),
    getCapabilities: () => ({ providerType: protocol, endpoint, model, apiProtocolVersion: config.apiVersion ?? (protocol === 'gemini' ? 'v1beta' : '2023-06-01'),
      structuredOutputMode: 'json_object', supportsTools: false, timeoutMs, maxOutputTokens }),
    async generate(request) {
      const start = Date.now();
      const deadline = new AbortController();
      const timer = deadline.signal;
      const timeout = setTimeout(() => deadline.abort(), Math.min(timeoutMs, request.timeoutMs));
      const signal = request.abortSignal ? AbortSignal.any([timer, request.abortSignal]) : timer;
      const perform = async () => {
        const response = await send(JSON.stringify(payload(protocol, model, request, Math.min(request.maxOutputTokens, maxOutputTokens))), signal);
        const limit = Math.min(maxOutputBytes, request.maxOutputBytes);
        const raw = await readBoundedResponseText(response, Math.min(limit + 16384, 262144));
        const result = decode(protocol, raw);
        if (config.apiKey.length >= 4 && result.content.includes(config.apiKey)) invalid();
        if (Buffer.byteLength(result.content) > limit) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Native output exceeds byte budget.');
        return { ...result, providerId, model, requestId: request.requestId, latencyMs: Date.now() - start,
          responseHash: createHash('sha256').update(result.content).digest('hex') };
      };
      try {
        signal.throwIfAborted();
        return await Promise.race([perform(), new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
      } catch (err) {
        if (signal.aborted) throw new LlmGatewayError(timer.aborted ? 'LLM_TIMEOUT' : 'LLM_ABORTED', 'Native request interrupted.');
        if (err instanceof ProviderError) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Native envelope exceeds byte budget.');
        if (err instanceof LlmGatewayError) throw new LlmGatewayError(err.code, err.message, {
          retryable: err.retryable,
          statusCode: err.statusCode,
          providerId: err.providerId ?? providerId,
          circuitBreakerTripped: err.circuitBreakerTripped,
          retryAfterSec: err.retryAfterSec,
          guidance: err.guidance,
          knownSecrets: [config.apiKey],
        });
        throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', 'Native network request failed.');
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

export interface NativeModelsFetchParams {
  readonly protocol: Exclude<NativeProtocol, 'azure'>;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly url: URL;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: OpenAiCompatibleProviderDeps['dnsLookupFn'];
}

/**
 * Authorized native GET /models transport for Anthropic and Gemini (single egress boundary).
 * Uses header-based auth only (x-api-key / x-goog-api-key), never URL query keys.
 */
export async function fetchNativeModelsBody(
  params: NativeModelsFetchParams,
): Promise<{ readonly status: number; readonly rawText: string }> {
  const errBase = { providerId: params.providerId, knownSecrets: [params.apiKey] };
  nativeBase(params.protocol, params.baseUrl);
  const usesDefaultFetch = params.fetchFn === undefined;
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  if (params.abortSignal?.aborted) {
    throw new LlmGatewayError('LLM_ABORTED', '模型列表发现请求已取消。', { retryable: false, ...errBase });
  }

  const headers = new Headers({ Accept: 'application/json' });
  if (params.protocol === 'anthropic') {
    headers.set('x-api-key', params.apiKey);
    headers.set('anthropic-version', '2023-06-01');
  } else {
    headers.set('x-goog-api-key', params.apiKey);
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
    if (usesDefaultFetch || params.dnsLookupFn !== undefined) {
      await assertResolvedEndpointNotPrivate(params.url, params.dnsLookupFn, controller.signal);
      controller.signal.throwIfAborted();
    }
    const response = await fetchFn(params.url.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers,
      signal: controller.signal,
    });
    if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [REDIRECT_REJECTED]: model discovery endpoint returned HTTP redirect (${response.status}); redirects are strictly forbidden.`,
        { retryable: false, statusCode: response.status, ...errBase },
      );
    }
    if (!response.ok) {
      let body = '';
      try {
        body = await readBoundedResponseText(response, 4096);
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
    const rawText = await readBoundedResponseText(response, params.maxResponseBytes);
    return { status: response.status, rawText };
  } catch (err) {
    if (err instanceof LlmGatewayError) throw err;
    if (err instanceof ProviderError) {
      throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Model discovery response exceeded byte budget.', {
        retryable: false,
        ...errBase,
      });
    }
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
