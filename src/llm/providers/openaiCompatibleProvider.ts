import { modelIdentity } from '../providerResponse.ts';
import { checkedFetch } from './transport.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import { readEvents, streamDeadline } from './stream.ts';
import { validateReasoning } from '../modelPolicy.ts';
import { createHash } from 'node:crypto';
import { chatModelOptions, chatStructuredOutputMode } from '../modelPolicy.ts';
import {
  providerCacheKey, LLM_API_PROTOCOL_VERSION, MAX_LLM_OUTPUT_BYTES, MAX_LLM_OUTPUT_TOKENS,
  HARD_MAX_LLM_OUTPUT_TOKENS, MAX_LLM_TIMEOUT_MS, localModelEndpoint, validateModelId, validateStrictLlmEndpoint, type DnsLookupFn, type OpenAiCompatibleProviderConfig,
} from '../providerConfig.ts';
import {
  LlmGatewayError,
  createHttpStatusLlmError,
  parseRetryAfterSeconds,
  type LlmGatewayErrorCode,
} from '../providerErrors.ts';
import type { LLMProvider, LlmConfigValidationResult, LlmGenerateRequest, LlmGenerateResponse, LlmProviderCapabilities } from '../providerResponse.ts';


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
const MAX_STREAM_WIRE_BYTES = 4 * 1024 * 1024;
function normalizeFinishReason(raw: unknown): LlmGenerateResponse['finishReason'] {
  if (typeof raw !== 'string') return 'unknown';
  const reason = raw.toLowerCase();
  if (['stop', 'end_turn', 'stop_sequence', 'completed'].includes(reason)) return 'stop';
  if (['length', 'max_tokens', 'max_output_tokens'].includes(reason)) return 'length';
  if (['tool_calls', 'function_call', 'content_filter', 'error'].includes(reason)) return reason as LlmGenerateResponse['finishReason'];
  return 'unknown';
}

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

function unsupportedStreamOptions(body: string): boolean {
  return /stream_options/i.test(body) && /unsupported|unknown|unrecognized|not allowed|not supported|unexpected/i.test(body);
}

function unsupportedStreaming(body: string): boolean {
  return /\bstream\b/i.test(body) && /unsupported|unknown|unrecognized|not allowed|not supported|unexpected/i.test(body);
}

function finalText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (!Array.isArray(value) || value.some(p => p?.type !== 'text' || typeof p.text !== 'string' || p.tool_calls || p.function_call || p.thought)) {
    throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Unexpected content part.');
  }
  return value.map(p => p.text).join('');
}

async function readSseResponse(
  counts: { reasoningChars: number },
  progress: () => void,
  response: Response,
  maxBytes: number,
  errOpts: { providerId: string; requestId: string; knownSecrets: ReadonlyArray<string> },
): Promise<Record<string, unknown>> {
  if (!response.body) throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', 'Provider returned an empty SSE body.', { retryable: true, ...errOpts });
  let content = '';
  let reasoningChars = 0;
  let finishReason: unknown;
  let functionCall = false;
  let refusal = false;
  let usage: unknown;
  let model: unknown;
  let toolCalls = false;
  const appendDelta = (delta: Record<string, unknown>): void => {
    const before = content.length + reasoningChars;
    const piece = delta.content;
    const text = finalText(piece);
    if (finishReason && text) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Content after finish.');
    content += text;
    const thought = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
    if (typeof thought === 'string') counts.reasoningChars = reasoningChars += thought.length;
    if (content.length + reasoningChars > before &&
        ((typeof piece === 'string' && piece.trim()) || Array.isArray(piece) || (typeof thought === 'string' && thought.trim()))) progress();
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) toolCalls = true;
    if (delta.function_call) functionCall = true;
    if (delta.refusal) refusal = true;
    if (content.length + reasoningChars > maxBytes) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Streamed provider output exceeded the configured character budget.', {
      providerId: errOpts.providerId, requestId: errOpts.requestId, knownSecrets: errOpts.knownSecrets,
      outputChars: content.length, streamed: true,
    });
  };
  const consumeData = (data: string): boolean => {
    if (data.trim() === '[DONE]') return true;
    let event: Record<string, unknown>;
    try { event = JSON.parse(data) as Record<string, unknown>; }
    catch { throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Provider returned malformed SSE JSON.', { statusCode: response.status, ...errOpts, streamed: true }); }
    if (!event || event.error || event.type === 'error' || (event.model && model && event.model !== model) ||
        (Array.isArray(event.choices) && event.choices.length > 1)) {
      throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Invalid or inconsistent SSE frame.', errOpts);
    }
    if (typeof event.model === 'string') model = event.model;
    if (event.usage && typeof event.usage === 'object') usage = event.usage;
    const choice = Array.isArray(event.choices) ? event.choices[0] as Record<string, unknown> | undefined : undefined;
    if (choice) {
      if (choice.index !== undefined && choice.index !== 0) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Unexpected choice index.');
      if (choice.delta && choice.message) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Ambiguous SSE content.');
      if (choice.delta && typeof choice.delta === 'object') appendDelta(choice.delta as Record<string, unknown>);
      if (choice.message && typeof choice.message === 'object') appendDelta(choice.message as Record<string, unknown>);
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
        if (finishReason && choice.finish_reason !== finishReason) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Conflicting finish reasons.');
        finishReason = choice.finish_reason;
        progress();
      }
      if (Array.isArray(choice.tool_calls) && choice.tool_calls.length) toolCalls = true;
    }
    return false;
  };
  await readEvents(response, maxBytes, errOpts, consumeData, () => content.length);
  if (!finishReason) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Missing stream finish reason.', errOpts);
  return { reasoningChars, model, choices: [{ finish_reason: finishReason, message: { content, ...(toolCalls ? { tool_calls: [{}] } : {}),
    ...(functionCall ? { function_call: {} } : {}), ...(refusal ? { refusal: true } : {}) } }], usage };
}

export interface OpenAiCompatibleProviderDeps {
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn;
}

export class OpenAiCompatibleLlmProvider implements LLMProvider {
  readonly providerId: string;
  readonly model: string;
  private readonly config: OpenAiCompatibleProviderConfig;
  private readonly fetchFn?: typeof fetch;
  private readonly dnsLookupFn?: DnsLookupFn;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputTokens: number;
  private readonly defaultMaxOutputBytes: number;

  constructor(config: OpenAiCompatibleProviderConfig, deps?: OpenAiCompatibleProviderDeps) {
    validateReasoning(config);
    this.config = { ...config };
    this.providerId = config.providerId.trim() || 'openai-compatible';
    this.model = (config.model ?? '').trim();
    this.fetchFn = deps?.fetchFn;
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
      endpoint: this.config.allowCustomEndpoint ? '[custom]' : this.config.endpoint,
      cacheKey: providerCacheKey(this.config),
      model: this.model,
      apiProtocolVersion: LLM_API_PROTOCOL_VERSION,
      structuredOutputMode: chatStructuredOutputMode(this.config.deploymentModel ?? this.model),
      supportsTools: false,
      timeoutMs: this.defaultTimeoutMs,
      maxOutputTokens: this.defaultMaxOutputTokens,
    });
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const parsedEndpoint = this.checkedEndpoint();
    const errBase = { providerId: this.providerId, requestId: request.requestId,
      knownSecrets: [this.config.apiKey, parsedEndpoint.host, parsedEndpoint.hostname] };
    function fail(code: LlmGatewayErrorCode, msg: string, opts?: { retryable?: boolean; statusCode?: number }): never {
      throw new LlmGatewayError(code, msg, { retryable: false, ...errBase, ...opts });
    }

    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') fail('LLM_CONFIG_INVALID', 'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden.');
    validateModelId(this.config.model);
    const local = parsedEndpoint.protocol === 'http:';
    if (!local && !this.config.apiKey?.trim()) fail('LLM_AUTH_FAILED', 'Missing LLM API key.');
    if (request.abortSignal?.aborted) fail('LLM_ABORTED', 'LLM request was cancelled before dispatch.');

    const timeoutMs = Math.min(request.timeoutMs, this.defaultTimeoutMs);
    const maxOutputTokens = Math.min(request.maxOutputTokens, HARD_MAX_LLM_OUTPUT_TOKENS,
      request.retryOutputLimit ?? this.defaultMaxOutputTokens);
    const maxOutputBytes = Math.min(request.maxOutputBytes, this.defaultMaxOutputBytes);
    const completionsUrl = chatBaseUrl(local ? parsedEndpoint.href : this.config.endpoint) + '/chat/completions';
    const requestBody = {
      model: this.model,
      ...(this.config.reasoningEffort && { reasoning_effort: this.config.reasoningEffort }),
      ...chatModelOptions(parsedEndpoint.hostname, this.config.deploymentModel ?? this.model, maxOutputTokens, this.config.enableWebSearch === true),
      ...(!request.omitResponseFormat && { response_format: chatStructuredOutputMode(this.config.deploymentModel ?? this.model) === 'json_schema'
        ? { type: 'json_schema', json_schema: { name: 'ohmwatch_response', strict: true, schema: request.responseSchema } }
        : { type: 'json_object' } }),
      messages: [{ role: 'system', content: request.systemPrompt }, { role: 'user', content: request.userPrompt }],
      stream: true,
      stream_options: { include_usage: true },
    };

    const deadline = streamDeadline(timeoutMs, request.remainingReviewMs, request.abortSignal);
    const { controller, progress } = deadline;
    const t0 = Date.now();
    const counts = { reasoningChars: 0 };
    let providerAttempts = 0;
    let streamed = false;

    try {
      const send = async (body: Record<string, unknown>): Promise<Response> => {
        providerAttempts++;
        return checkedFetch(completionsUrl, {
          method: 'POST', redirect: 'manual', credentials: 'omit', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', ...(!local && { Authorization: authorizationValue(this.config.apiKey) }) },
          body: JSON.stringify(body),
        }, this.dnsLookupFn, this.fetchFn);
      };
      const body: Record<string, unknown> = { ...requestBody };
      for (const option of request.rejectedOptions ?? []) {
        if (option === 'stream') { delete body.stream_options; body.stream = false; }
        else if (['temperature', 'stream_options', 'response_format'].includes(option)) delete body[option];
      }
      let response: Response;
      for (;;) {
        const sentAt = Date.now();
        response = await send(body);
        const statusCode = response.status;
        if (response.redirected || response.type === 'opaqueredirect' || (statusCode >= 300 && statusCode < 400)) {
          void response.body?.cancel().catch(() => {});
          throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Security error [REDIRECT_REJECTED]: redirects are strictly forbidden.', { ...errBase, statusCode, attempts: providerAttempts });
        }
        if (response.ok) break;
        let detail = '';
        try { detail = await readStrictUtf8BoundedBody(response, MAX_ERROR_BODY_BYTES, errBase); }
        catch { controller.signal.throwIfAborted(); }
        if ((statusCode === 400 || statusCode === 422) && !/refusal|safety|content_filter|reasoning_effort/i.test(detail) && providerAttempts < (request.maxPhysicalAttempts ?? 4)) {
          let option: string;
          if (body.stream_options && unsupportedStreamOptions(detail)) option = 'stream_options';
          else if (body.response_format && rejectsResponseFormat(detail)) option = 'response_format';
          else if (body.stream && unsupportedStreaming(detail)) {
            option = 'stream';
            delete body.stream_options;
            body.stream = false;
          } else if ('temperature' in body && /temperature/i.test(detail) && /unsupported|unknown|not supported/i.test(detail)) option = 'temperature';
          else throw createHttpStatusLlmError(statusCode, { bodySnippet: detail, attempts: providerAttempts, ...errBase });
          if (option !== 'stream') delete body[option];
          request.onCompatibilityRetry?.(statusCode, option, Date.now() - sentAt);
          continue;
        }
        throw createHttpStatusLlmError(statusCode, { bodySnippet: detail, retryAfterSec: parseRetryAfterSeconds(response.headers), attempts: providerAttempts, ...errBase });
      }
      let wireObj: Record<string, unknown>;
      if (/text\/event-stream/i.test(response.headers.get('content-type') ?? '')) {
        streamed = true;
        // Reasoning can be much larger than the final structured JSON. Bound the
        // whole SSE envelope separately, then validate final content against the
        // structured response budgets in ControlledLLMGateway.
        progress();
        wireObj = await readSseResponse(counts, progress, response, MAX_STREAM_WIRE_BYTES, errBase);
      } else {
        const rawWireText = await readStrictUtf8BoundedBody(response, Math.min(maxOutputBytes + 16 * 1024, 256 * 1024), errBase);
        try {
          const parsed = JSON.parse(rawWireText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('response envelope is not a JSON object');
          wireObj = parsed as Record<string, unknown>;
        } catch (err) {
          fail('LLM_RESPONSE_INVALID', `Provider returned malformed JSON envelope: ${err instanceof Error ? err.message : 'parse failed'}`, { statusCode: response.status });
        }
      }

      const firstChoice = (Array.isArray(wireObj!.choices) ? wireObj!.choices[0] : undefined) as Record<string, unknown> | undefined;
      if (!firstChoice || typeof firstChoice !== 'object') fail('LLM_RESPONSE_INVALID', 'Provider response missing choices[0].', { statusCode: response.status });

      const message = firstChoice!.message as Record<string, unknown> | undefined;
      const finishReason = normalizeFinishReason(firstChoice!.finish_reason);
      const toolCallsPresent = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
      const functionCallPresent = Boolean(message?.function_call);

      if (toolCallsPresent || finishReason === 'tool_calls') fail('LLM_RESPONSE_INVALID', 'Security error [TOOL_CALLS_FORBIDDEN]: provider returned tool_calls in read-only Phase 4.3.1 mode.', { statusCode: response.status });
      if (functionCallPresent || finishReason === 'function_call') fail('LLM_RESPONSE_INVALID', 'Security error [FUNCTION_CALL_FORBIDDEN]: provider returned function_call in read-only Phase 4.3.1 mode.', { statusCode: response.status });

      if (message?.refusal) fail('LLM_RESPONSE_INVALID', 'Provider declined the request.');
      // Never promote a reasoning trace to the answer. Relays can split final text into parts.
      if (wireObj.error || !Array.isArray(wireObj.choices) || wireObj.choices.length !== 1) fail('LLM_RESPONSE_INVALID', 'Invalid response envelope.');
      const content = finalText(message?.content);
      const reasoningChars = typeof wireObj.reasoningChars === 'number' && streamed ? wireObj.reasoningChars :
        typeof message?.reasoning_content === 'string' ? message.reasoning_content.length : 0;
      const reasoningOnly = finishReason === 'stop' && !content.trim() && reasoningChars > 0 && request.maxPhysicalAttempts !== undefined;
      if (finishReason === 'stop' && !content.trim() && !reasoningOnly) fail('LLM_RESPONSE_INVALID', 'Provider returned no final text.');
      const reflectedKey = this.config.apiKey.length >= 4 && (content.includes(this.config.apiKey) ||
        (typeof wireObj!.model === 'string' && wireObj!.model.includes(this.config.apiKey)));
      const reflectedEndpoint = content.includes(parsedEndpoint.hostname) ||
        (typeof wireObj!.model === 'string' && wireObj!.model.includes(parsedEndpoint.hostname));
      if (reflectedKey || reflectedEndpoint) {
        fail('LLM_RESPONSE_INVALID', 'Unsafe provider response.');
      }
      const u = wireObj!.usage as Record<string, unknown> | undefined;
      const finiteNum = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
      const details = u?.completion_tokens_details as Record<string, unknown> | undefined;
      const reasoningTokens = finiteNum(details?.reasoning_tokens);

      return {
        requestId: request.requestId,
        providerId: this.providerId,
        ...modelIdentity(this.providerId, this.model, typeof wireObj!.model === 'string' ? wireObj!.model : undefined),
        modelEchoed: typeof wireObj!.model === 'string' && Boolean(wireObj!.model.trim()),
        model: typeof wireObj!.model === 'string' && wireObj!.model.trim() ? wireObj!.model.trim() : this.model,
        content, reasoningChars,
        finishReason: reasoningOnly ? 'length' : finishReason,
        usage: { inputTokens: finiteNum(u?.prompt_tokens), outputTokens: finiteNum(u?.completion_tokens),
          ...(reasoningTokens !== undefined && { reasoningTokens }) },
        latencyMs: Date.now() - t0,
        responseHash: createHash('sha256').update(content, 'utf-8').digest('hex'),
        toolCallsPresent,
        functionCallPresent,
        streamed,
        attempts: providerAttempts,
      };
    } catch (err) {
      if (!deadline.timedOut && err instanceof LlmGatewayError) {
        if (err.attempts === providerAttempts) throw err;
        throw new LlmGatewayError(err.code, err.message, {
          retryable: err.retryable, statusCode: err.statusCode, providerId: this.providerId, requestId: request.requestId,
          knownSecrets: errBase.knownSecrets, circuitBreakerTripped: err.circuitBreakerTripped,
          retryAfterSec: err.retryAfterSec, guidance: err.guidance, finishReason: err.finishReason,
          outputChars: err.outputChars, completionTokens: err.completionTokens, reasoningTokens: err.reasoningTokens,
          streamed, attempts: providerAttempts, reasoningChars: streamed ? counts.reasoningChars : undefined,
        });
      }
      if (request.abortSignal?.aborted) fail('LLM_ABORTED', 'LLM request was cancelled by caller AbortSignal.');
      if (deadline.timedOut || (err as { name?: string })?.name === 'AbortError') {
        throw new LlmGatewayError('LLM_TIMEOUT', `LLM_TIMEOUT_${deadline.phase}: request timed out.`, {
          retryable: false, ...errBase, streamed, attempts: providerAttempts, reasoningChars: streamed ? counts.reasoningChars : undefined,
        });
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const causeMsg = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
      throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `Network/TLS failure calling provider ${this.providerId}: ${rawMsg}${causeMsg}`, {
        retryable: true, ...errBase, streamed, attempts: providerAttempts, reasoningChars: streamed ? counts.reasoningChars : undefined,
      });
    } finally {
      deadline.close();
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
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (params.apiKey) headers['Authorization'] = authorizationValue(params.apiKey);
    const response = await checkedFetch(params.url.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers,
      signal: controller.signal,
    }, params.dnsLookupFn, params.fetchFn);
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

/** Only call after validating the supplied endpoint, including the original route. */
export function chatBaseUrl(endpoint: string): string {
  return endpoint.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}
