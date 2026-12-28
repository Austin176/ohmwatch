import { modelIdentity } from '../providerResponse.ts';
import { checkedFetch } from './transport.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readEvents, streamDeadline } from './stream.ts';
import { chatTokenLimit, validateReasoning } from '../modelPolicy.ts';
import { nativeBase, providerCacheKey, DEFAULT_LLM_REQUEST_BUDGET,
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

function responsesReason(result: Record<string, unknown>, event?: string) {
  const status = result.status ?? event?.slice('response.'.length);
  if (result.error || result.refusal || (event && event !== 'response.' + status)) invalid();
  if (status === 'completed' && !result.incomplete_details) return 'completed';
  if (status === 'incomplete' && object(result.incomplete_details).reason === 'max_output_tokens') return 'max_output_tokens';
  invalid();
}

function responseText(result: Record<string, unknown>) {
  if (!Array.isArray(result.output)) invalid();
  return result.output.map(raw => {
    const item = object(raw);
    if (item.type === 'reasoning') return '';
    if (item.type !== 'message' || (item.role && item.role !== 'assistant') || !Array.isArray(item.content)) invalid();
    return item.content.map(rawPart => {
      const part = object(rawPart);
      if (part.type !== 'output_text' || typeof part.text !== 'string') invalid();
      return part.text;
    }).join('');
  }).join('');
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
  if (protocol === 'openai-responses') {
    const terminal = responsesReason(wire);
    reason = terminal === 'completed' ? 'end_turn' : 'max_tokens';
    content = terminal === 'max_output_tokens' && wire.output === undefined ? '' : responseText(wire);
  } else if (protocol === 'azure') {
    if (!Array.isArray(wire.choices) || wire.choices.length !== 1) invalid();
    const choice = object(wire.choices[0]);
    const message = object(choice.message);
    if (message.refusal || message.tool_calls || message.function_call || typeof message.content !== 'string') invalid();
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
  const finishReason: LlmGenerateResponse['finishReason'] = reason === stop || (protocol === 'anthropic' && reason === 'stop_sequence') ? 'stop' : reason === length ? 'length' : 'unknown';
  if (!content.trim() && finishReason !== 'length') invalid();
  const reasoningTokens = gemini ? tokens(usage.thoughtsTokenCount) :
    protocol === 'openai-responses' ? tokens(object(usage.output_tokens_details ?? {}).reasoning_tokens) : undefined;
  const visibleTokens = gemini ? tokens(usage.candidatesTokenCount) : undefined;
  const echoed = gemini ? wire.modelVersion : wire.model;
  return { content, finishReason, model: typeof echoed === 'string' ? echoed : undefined, usage: {
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    inputTokens: tokens(gemini ? usage.promptTokenCount : protocol === 'azure' ? usage.prompt_tokens : usage.input_tokens),
    outputTokens: gemini ? (visibleTokens === undefined ? undefined : visibleTokens + (reasoningTokens ?? 0))
      : tokens(protocol === 'azure' ? usage.completion_tokens : usage.output_tokens),
  } };
}

function payload(config: OpenAiCompatibleProviderConfig, request: LlmGenerateRequest, limit: number) {
  const { native: protocol, model, reasoningEffort: effort, thinkingBudget, includeThoughts } = config;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 65536 || (thinkingBudget !== undefined && thinkingBudget + 16 > limit))
    throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Invalid native output or thinking budget.');
  if (protocol === 'openai-responses') return { model, instructions: request.systemPrompt, input: request.userPrompt,
    max_output_tokens: limit, store: false, stream: true, ...(effort && { reasoning: { effort } }),
    text: { format: { type: 'json_object' } } };
  const { systemPrompt, userPrompt } = request;
  if (protocol === 'anthropic') return { model, system: systemPrompt, max_tokens: limit, stream: true,
    ...(thinkingBudget && { thinking: { type: 'enabled', budget_tokens: thinkingBudget } }),
    messages: [{ role: 'user', content: userPrompt }] };
  if (protocol === 'gemini') return { systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: { maxOutputTokens: limit, responseMimeType: 'application/json',
      ...(effort && { thinkingConfig: { thinkingLevel: effort, includeThoughts: includeThoughts ?? false } }) } };
  return { ...chatTokenLimit(config.deploymentModel ?? model, limit), ...(effort && { reasoning_effort: effort }), response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }] };
}

class OptionalFormatRejected extends Error {
  status: number;
  constructor(status: number) { super('Optional output format unsupported'); this.status = status; }
}

export function nativeTransport(config: OpenAiCompatibleProviderConfig, protocol: NativeProtocol, deps?: OpenAiCompatibleProviderDeps) {
  const { model, apiVersion, apiKey } = config;
  const base = nativeBase(protocol, config.endpoint, config);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model) ||
      (protocol === 'azure' && !/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(apiVersion ?? ''))) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Invalid native model, deployment or API version.');
  }
  if (!apiKey.trim()) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Missing API key.');
  const url = protocol === 'azure' ? base + '/openai/deployments/' + model + '/chat/completions?api-version=' + apiVersion
    : protocol === 'gemini' ? base + '/models/' + model + ':generateContent' : base + (protocol === 'openai-responses' ? '/responses' : '/messages');
  if (/[\r\n\0]/.test(apiKey)) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Invalid native API key.');
  const headers = new Headers({ 'content-type': 'application/json' });
  if (protocol === 'openai-responses') headers.set('Authorization', 'Bearer ' + apiKey);
  else headers.set(protocol === 'azure' ? 'api-key' : protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key', apiKey);
  if (protocol === 'anthropic') headers.set('anthropic-version', '2023-06-01');

  return async (body: BodyInit, signal?: AbortSignal | null, stream = false, allowFormatFallback = false) => {
    const target = stream && protocol === 'gemini' ? url.replace(':generateContent', ':streamGenerateContent?alt=sse') : url;
    nativeBase(protocol, base, config);

    signal?.throwIfAborted();
    const response = await checkedFetch(target, {
      method: 'POST', headers: stream ? new Headers([...headers, ['Accept', 'text/event-stream']]) : headers, body, signal, redirect: 'manual', credentials: 'omit',
    }, deps?.dnsLookupFn, deps?.fetchFn);
    if (response.ok && !response.redirected) return response;
    const status = response.status;
    if (allowFormatFallback && !response.redirected && (status === 400 || status === 422)) {
      const text = await readBoundedResponseText(response, 8192);
      const option = protocol === 'azure' ? /\bresponse_format\b/i : /\btext\.format\b/i;
      if (option.test(text) && /unsupported|unknown parameter|not supported/i.test(text) && !/store|reasoning|refusal|safety/i.test(text)) {
        throw new OptionalFormatRejected(status);
      }
    }
    void response.body?.cancel().catch(() => {});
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

async function decodeStream(protocol: NativeProtocol, response: Response, limit: number, progress: () => void) {
  let content = '';
  let reason: unknown;
  let terminal = false;
  let reasoningChars = 0;
  let usage: Record<string, unknown> = {};
  let model: unknown;
  function piece(value: unknown, thought = false) {
    if (typeof value !== 'string') invalid();
    if (value.trim()) progress();
    if (!thought) content += value;
    else reasoningChars += value.length;
    if (content.length > limit) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Native stream exceeds budget.');
  }
  await readEvents(response, 4 * 1024 * 1024, { providerId: protocol, requestId: '', knownSecrets: [] }, data => {
    if (data === '[DONE]') return true;
    let event;
    try { event = object(JSON.parse(data)); } catch { invalid(); }
    const type = event.type;
    if (event.error || type === 'error' || type === 'response.failed') invalid();
    if (protocol === 'gemini') {
      if (event.usageMetadata) usage = { ...usage, ...object(event.usageMetadata) };
      model = event.modelVersion ?? model;
      if (event.candidates) {
        if (!Array.isArray(event.candidates) || event.candidates.length > 1) invalid();
        if (!event.candidates.length) return false;
        if (terminal) invalid();
        const candidate = object(event.candidates[0]);
        const parts = object(candidate.content ?? {}).parts ?? [];
        if (!Array.isArray(parts)) invalid();
        for (const raw of parts) {
          const part = object(raw);
          if (part.functionCall || part.functionResponse || part.executableCode || part.inlineData) invalid();
          if (part.text !== undefined) piece(part.text, part.thought === true);
          else if (!part.thoughtSignature) invalid();
        }
        if (candidate.finishReason) {
          reason = candidate.finishReason;
          terminal = true;
        }
      }
    } else if (protocol === 'anthropic') {
      if (type === 'message_start') {
        const message = object(event.message);
        usage = object(message.usage ?? {});
        model = message.model;
      } else if (type === 'content_block_start') {
        const block = object(event.content_block);
        if (block.type === 'text') piece(block.text ?? '');
        else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') invalid();
      } else if (type === 'content_block_delta') {
        const delta = object(event.delta);
        if (delta.type === 'text_delta') piece(delta.text);
        else if (delta.type === 'thinking_delta') piece(delta.thinking, true);
        else if (delta.type !== 'signature_delta') invalid();
      } else if (type === 'message_delta') {
        reason = object(event.delta).stop_reason ?? reason;
        usage = { ...usage, ...object(event.usage ?? {}) };
      } else if (type === 'message_stop') terminal = true;
    } else {
      if (type === 'response.output_text.delta') piece(event.delta);
      if (typeof type === 'string' && /^response\.reasoning.*\.delta$/.test(type)) piece(event.delta, true);
      if (type === 'response.refusal.delta' || type === 'response.function_call_arguments.delta') invalid();
      if (type === 'response.output_item.added' || type === 'response.output_item.done') {
        const item = object(event.item);
        if (item.type !== 'message' && item.type !== 'reasoning') invalid();
      }
      if (type === 'response.completed' || type === 'response.incomplete') {
        const result = object(event.response);
        reason = responsesReason(result, type);
        if (result.output !== undefined) {
          const full = responseText(result);
          if (content && full && full !== content) invalid();
          if (!content) piece(full);
        }
        model = result.model;
        usage = object(result.usage ?? {});
        terminal = true;
      }
    }
    return terminal && protocol !== 'gemini';
  }, () => content.length, () => terminal && protocol === 'gemini');
  if (!terminal) invalid();
  const gemini = protocol === 'gemini';
  const reasoningTokens = tokens(gemini ? usage.thoughtsTokenCount : object(usage.output_tokens_details ?? {}).reasoning_tokens);
  const visible = tokens(gemini ? usage.candidatesTokenCount : usage.output_tokens);
  const finishReason: LlmGenerateResponse['finishReason'] =
    reason === 'STOP' || reason === 'completed' || reason === 'end_turn' || (protocol === 'anthropic' && reason === 'stop_sequence') ? 'stop'
      : reason === 'MAX_TOKENS' || reason === 'max_output_tokens' || reason === 'max_tokens' ? 'length' : 'unknown';
  if (finishReason === 'unknown' || (!content.trim() && finishReason !== 'length')) invalid();
  return { content, reasoningChars, finishReason, model: typeof model === 'string' ? model : undefined, usage: {
    inputTokens: tokens(gemini ? usage.promptTokenCount : usage.input_tokens),
    outputTokens: gemini && visible !== undefined ? visible + (reasoningTokens ?? 0) : visible,
    ...(reasoningTokens !== undefined && { reasoningTokens }),
  } };
}

export function createNativeProvider(config: OpenAiCompatibleProviderConfig, protocol: NativeProtocol, deps?: OpenAiCompatibleProviderDeps): LLMProvider {
  const { providerId, model, endpoint } = config;
  if (config.native !== protocol) throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Native protocol mismatch.');
  validateReasoning(config);
  const hostname = new URL(nativeBase(protocol, endpoint, config)).hostname;
  const send = nativeTransport(config, protocol, deps);
  const { timeoutMs, maxOutputTokens, maxOutputBytes } = { ...DEFAULT_LLM_REQUEST_BUDGET, ...config };
  return {
    providerId, model,
    validateConfig: () => ({ valid: true, errors: [] }),
    getCapabilities: () => ({ providerType: protocol, cacheKey: providerCacheKey(config), endpoint: config.allowCustomEndpoint ? '[custom]' : endpoint, model, apiProtocolVersion: config.apiVersion ?? (protocol === 'gemini' ? 'v1beta' : protocol === 'openai-responses' ? 'v1' : '2023-06-01'),
      structuredOutputMode: 'json_object', supportsTools: false, timeoutMs, maxOutputTokens }),
    async generate(request) {
      const start = Date.now();
      const deadline = streamDeadline(Math.min(timeoutMs, request.timeoutMs), request.remainingReviewMs, request.abortSignal);
      const signal = deadline.controller.signal;
      let streamed = false;
      let attempts = 1;
      const perform = async () => {
        const cap = Math.min(request.maxOutputTokens, request.retryOutputLimit ?? maxOutputTokens);
        const body: Record<string, unknown> = payload(config, request, cap);
        const optionalFormat = protocol === 'azure' ? 'response_format' : 'text';
        if (request.rejectedOptions?.has(optionalFormat)) delete body[optionalFormat];
        const canFallback = optionalFormat in body && (protocol === 'azure' || protocol === 'openai-responses') && (request.maxPhysicalAttempts ?? 2) > 1;
        let response: Response;
        try {
          response = await send(JSON.stringify(body), signal, protocol !== 'azure', canFallback);
        } catch (error) {
          if (!(error instanceof OptionalFormatRejected)) throw error;
          request.onCompatibilityRetry?.(error.status, optionalFormat, Date.now() - start);
          delete body[optionalFormat];
          attempts++;
          response = await send(JSON.stringify(body), signal, protocol !== 'azure');
        }
        const limit = Math.min(maxOutputBytes, request.maxOutputBytes);
        streamed = /text\/event-stream/i.test(response.headers.get('content-type') ?? '');
        if (streamed) deadline.progress();

        const result = streamed ? await decodeStream(protocol, response, limit, deadline.progress)
          : decode(protocol, await readBoundedResponseText(response, Math.min(limit + 16384, 262144)));
        const echo = result.model?.trim() || model;
        if ([result.content, echo].some(v => v.includes(hostname) || (config.apiKey.length >= 4 && v.includes(config.apiKey)))) invalid();
        if (Buffer.byteLength(result.content) > limit) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Native output exceeds byte budget.');
        return { ...result, ...modelIdentity(providerId, model, result.model), providerId, model: echo, modelEchoed: Boolean(result.model?.trim()), streamed, attempts, requestId: request.requestId, latencyMs: Date.now() - start,
          responseHash: createHash('sha256').update(result.content).digest('hex') };
      };
      try {
        signal.throwIfAborted();
        return await Promise.race([perform(), new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
      } catch (err) {
        if (signal.aborted) throw new LlmGatewayError(deadline.timedOut ? 'LLM_TIMEOUT' : 'LLM_ABORTED',
          deadline.timedOut ? 'LLM_TIMEOUT_' + deadline.phase : 'Native request interrupted.', { streamed, attempts });
        if (err instanceof ProviderError) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Native envelope exceeds byte budget.');
        if (err instanceof LlmGatewayError) throw new LlmGatewayError(err.code, err.message, {
          retryable: err.retryable,
          statusCode: err.statusCode,
          providerId: err.providerId ?? providerId,
          circuitBreakerTripped: err.circuitBreakerTripped,
          retryAfterSec: err.retryAfterSec,
          guidance: err.guidance,
          knownSecrets: [config.apiKey, hostname], streamed, attempts,
        });
        throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', 'Native network request failed.', { attempts, retryable: true });
      } finally {
        deadline.close();
      }
    },
  };
}

export interface NativeModelsFetchParams {
  readonly allowCustomEndpoint?: boolean;
  readonly trustedCustomHosts?: readonly string[];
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
  const errBase = { providerId: params.providerId, knownSecrets: [params.apiKey, params.url.hostname] };
  const base = nativeBase(params.protocol, params.baseUrl, params);
  if (params.url.href !== base + '/models') invalid();
  if (params.abortSignal?.aborted) {
    throw new LlmGatewayError('LLM_ABORTED', '模型列表发现请求已取消。', { retryable: false, ...errBase });
  }

  const headers = new Headers({ Accept: 'application/json' });
  if (params.protocol === 'openai-responses') headers.set('Authorization', 'Bearer ' + params.apiKey);
  else if (params.protocol === 'anthropic') {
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
    const response = await checkedFetch(params.url.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers,
      signal: controller.signal,
    }, params.dnsLookupFn, params.fetchFn);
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
