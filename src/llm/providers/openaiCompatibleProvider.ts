// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import {
  assertResolvedEndpointNotPrivate,
  LLM_API_PROTOCOL_VERSION,
  MAX_LLM_OUTPUT_BYTES,
  MAX_LLM_OUTPUT_TOKENS,
  MAX_LLM_TIMEOUT_MS,
  validateModelId,
  validateStrictLlmEndpoint,
  type DnsLookupFn,
  type OpenAiCompatibleProviderConfig,
} from '../providerConfig.ts';
import { LlmGatewayError, redactLlmSecrets } from '../providerErrors.ts';
import type {
  LLMProvider,
  LlmConfigValidationResult,
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderCapabilities,
} from '../providerResponse.ts';

const MAX_ERROR_BODY_BYTES = 4 * 1024;

async function readStrictUtf8BoundedBody(
  response: Response,
  maxBytes: number,
  providerId: string,
  requestId: string,
  knownSecrets: ReadonlyArray<string>,
): Promise<string> {
  const cl = response.headers?.get?.('content-length');
  if (cl !== null && cl !== undefined) {
    const trimmed = cl.trim();
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed);
      if (Number.isSafeInteger(declared) && declared > maxBytes) {
        try {
          await response.body?.cancel('LLM_OUTPUT_TOO_LARGE');
        } catch {
          // ignore
        }
        throw new LlmGatewayError(
          'LLM_OUTPUT_TOO_LARGE',
          `HTTP Content-Length (${declared} bytes) exceeds maximum allowed response bytes (${maxBytes}).`,
          { retryable: false, statusCode: response.status, providerId, requestId, knownSecrets },
        );
      }
    }
  }

  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalBytes = 0;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel('LLM_OUTPUT_TOO_LARGE');
        } catch {
          // ignore
        }
        throw new LlmGatewayError(
          'LLM_OUTPUT_TOO_LARGE',
          `HTTP response body exceeded maximum allowed size of ${maxBytes} UTF-8 bytes.`,
          { retryable: false, statusCode: response.status, providerId, requestId, knownSecrets },
        );
      }
      try {
        text += decoder.decode(chunk, { stream: true });
      } catch {
        try {
          await reader.cancel('INVALID_UTF8');
        } catch {
          // ignore
        }
        throw new LlmGatewayError(
          'LLM_RESPONSE_INVALID',
          'HTTP response body contains invalid UTF-8 byte sequences.',
          { retryable: false, statusCode: response.status, providerId, requestId, knownSecrets },
        );
      }
    }
    try {
      text += decoder.decode();
    } catch {
      throw new LlmGatewayError(
        'LLM_RESPONSE_INVALID',
        'HTTP response body terminated with incomplete UTF-8 sequence.',
        { retryable: false, statusCode: response.status, providerId, requestId, knownSecrets },
      );
    }
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

async function readSafeErrorSnippet(
  response: Response,
  providerId: string,
  requestId: string,
  knownSecrets: ReadonlyArray<string>,
): Promise<string> {
  try {
    const raw = await readStrictUtf8BoundedBody(response, MAX_ERROR_BODY_BYTES, providerId, requestId, knownSecrets);
    return redactLlmSecrets(raw.slice(0, 240), knownSecrets);
  } catch {
    return '[ERROR_BODY_UNAVAILABLE]';
  }
}

function mapFinishReason(raw: unknown): LlmGenerateResponse['finishReason'] {
  if (raw === 'stop') return 'stop';
  if (raw === 'length') return 'length';
  if (raw === 'tool_calls') return 'tool_calls';
  if (raw === 'function_call') return 'function_call';
  if (raw === 'content_filter') return 'content_filter';
  if (raw === 'error') return 'error';
  return 'unknown';
}

export interface OpenAiCompatibleProviderDeps {
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn;
}

/**
 * First Phase 4.3.1 real LLM Provider: OpenAI-compatible HTTP Chat Completions API.
 * Strictly read-only:
 * - Never sends `tools`, `tool_choice`, `functions`, or `function_call`.
 * - Rejects plaintext HTTP, SSRF targets (including DNS pre-flight private/loopback/metadata IP blocking), disabled TLS verification, and HTTP 3xx redirects.
 * - Enforces streaming UTF-8 byte limits, fatal UTF-8 decoding, AbortSignal cancellation, and secret redaction.
 */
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

  validateConfig(): LlmConfigValidationResult {
    const errors: string[] = [];
    try {
      validateStrictLlmEndpoint(this.config.endpoint, {
        allowCustomEndpoint: this.config.allowCustomEndpoint,
        trustedCustomHosts: this.config.trustedCustomHosts,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    try {
      validateModelId(this.config.model);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    if (typeof this.config.apiKey !== 'string' || !this.config.apiKey.trim()) {
      errors.push('Missing API key in runtime configuration.');
    }
    return { valid: errors.length === 0, errors };
  }

  getCapabilities(): LlmProviderCapabilities {
    return Object.freeze({
      providerType: 'openai-compatible',
      endpoint: this.config.endpoint,
      model: this.model,
      apiProtocolVersion: LLM_API_PROTOCOL_VERSION,
      structuredOutputMode: 'json_object',
      supportsTools: false,
      timeoutMs: this.defaultTimeoutMs,
      maxOutputTokens: this.defaultMaxOutputTokens,
    });
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const knownSecrets = [this.config.apiKey];
    const requestId = request.requestId;

    // Validate TLS & endpoint & model & API key before every call
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden.',
        { retryable: false, providerId: this.providerId, requestId, knownSecrets },
      );
    }
    const parsedEndpoint = validateStrictLlmEndpoint(this.config.endpoint, {
      allowCustomEndpoint: this.config.allowCustomEndpoint,
      trustedCustomHosts: this.config.trustedCustomHosts,
    });
    validateModelId(this.config.model);
    if (!this.config.apiKey?.trim()) {
      throw new LlmGatewayError('LLM_AUTH_FAILED', 'Missing LLM API key.', {
        retryable: false,
        providerId: this.providerId,
        requestId,
        knownSecrets,
      });
    }

    // Pre-flight DNS SSRF check for real network requests (or when a test injects dnsLookupFn)
    if (this.usesDefaultFetch || this.dnsLookupFn !== undefined) {
      await assertResolvedEndpointNotPrivate(parsedEndpoint, this.dnsLookupFn);
    }

    if (request.abortSignal?.aborted) {
      throw new LlmGatewayError('LLM_ABORTED', 'LLM request was cancelled before dispatch.', {
        retryable: false,
        providerId: this.providerId,
        requestId,
        knownSecrets,
      });
    }

    const timeoutMs = Math.min(request.timeoutMs, this.defaultTimeoutMs);
    const maxOutputTokens = Math.min(request.maxOutputTokens, this.defaultMaxOutputTokens);
    const maxOutputBytes = Math.min(request.maxOutputBytes, this.defaultMaxOutputBytes);
    const base = this.config.endpoint.replace(/\/+$/, '');
    const completionsUrl = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

    // Strictly read-only request body: NO tools, NO tool_choice, NO functions, NO function_call
    const requestBody = {
      model: this.model,
      temperature: 0,
      max_tokens: maxOutputTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: request.userPrompt },
      ],
    };

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => {
      controller.abort('EXTERNAL_ABORT');
    };
    request.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort('REQUEST_TIMEOUT');
    }, timeoutMs);

    const t0 = Date.now();
    try {
      const response = await this.fetchFn(completionsUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${this.config.apiKey.trim()}`,
        },
        signal: controller.signal,
        body: JSON.stringify(requestBody),
      });

      // Strictly reject ALL HTTP redirects (3xx) to prevent SSRF bypass or Authorization header leakage
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        try {
          await response.body?.cancel('REDIRECT_REJECTED');
        } catch {
          // ignore
        }
        throw new LlmGatewayError(
          'LLM_CONFIG_INVALID',
          `Security error [REDIRECT_REJECTED]: provider endpoint returned HTTP redirect (${response.status}); redirects are strictly forbidden.`,
          { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
        );
      }

      if (!response.ok) {
        const snippet = await readSafeErrorSnippet(response, this.providerId, requestId, knownSecrets);
        if (response.status === 401 || response.status === 403) {
          throw new LlmGatewayError(
            'LLM_AUTH_FAILED',
            `Provider authentication failed (HTTP ${response.status}): ${snippet}`,
            { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
          );
        }
        if (response.status === 429) {
          throw new LlmGatewayError(
            'LLM_RATE_LIMITED',
            `Provider rate limited request (HTTP 429): ${snippet}`,
            { retryable: true, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
          );
        }
        if (response.status >= 500) {
          throw new LlmGatewayError(
            'LLM_PROVIDER_UNAVAILABLE',
            `Provider unavailable (HTTP ${response.status}): ${snippet}`,
            { retryable: true, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
          );
        }
        throw new LlmGatewayError(
          'LLM_RESPONSE_INVALID',
          `Provider rejected request (HTTP ${response.status}): ${snippet}`,
          { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
        );
      }

      // Allow small JSON envelope overhead on top of content maxOutputBytes (still bounded)
      const wireMaxBytes = Math.min(maxOutputBytes + 16 * 1024, 256 * 1024);
      const rawWireText = await readStrictUtf8BoundedBody(
        response,
        wireMaxBytes,
        this.providerId,
        requestId,
        knownSecrets,
      );

      let wireObj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawWireText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('response envelope is not a JSON object');
        }
        wireObj = parsed as Record<string, unknown>;
      } catch (err) {
        throw new LlmGatewayError(
          'LLM_RESPONSE_INVALID',
          `Provider returned malformed JSON envelope: ${err instanceof Error ? err.message : 'parse failed'}`,
          { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
        );
      }

      const choices = Array.isArray(wireObj.choices) ? wireObj.choices : [];
      const firstChoice = choices[0] as Record<string, unknown> | undefined;
      if (!firstChoice || typeof firstChoice !== 'object') {
        throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Provider response missing choices[0].', {
          retryable: false,
          statusCode: response.status,
          providerId: this.providerId,
          requestId,
          knownSecrets,
        });
      }

      const message = firstChoice.message as Record<string, unknown> | undefined;
      const finishReason = mapFinishReason(firstChoice.finish_reason);
      const toolCallsPresent = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
      const functionCallPresent = Boolean(message?.function_call);

      if (toolCallsPresent || finishReason === 'tool_calls') {
        throw new LlmGatewayError(
          'LLM_RESPONSE_INVALID',
          'Security error [TOOL_CALLS_FORBIDDEN]: provider returned tool_calls in read-only Phase 4.3.1 mode.',
          { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
        );
      }
      if (functionCallPresent || finishReason === 'function_call') {
        throw new LlmGatewayError(
          'LLM_RESPONSE_INVALID',
          'Security error [FUNCTION_CALL_FORBIDDEN]: provider returned function_call in read-only Phase 4.3.1 mode.',
          { retryable: false, statusCode: response.status, providerId: this.providerId, requestId, knownSecrets },
        );
      }

      const content = typeof message?.content === 'string' ? message.content : '';
      const usageRaw = wireObj.usage as Record<string, unknown> | undefined;
      const inputTokens =
        typeof usageRaw?.prompt_tokens === 'number' && Number.isFinite(usageRaw.prompt_tokens)
          ? usageRaw.prompt_tokens
          : undefined;
      const outputTokens =
        typeof usageRaw?.completion_tokens === 'number' && Number.isFinite(usageRaw.completion_tokens)
          ? usageRaw.completion_tokens
          : undefined;

      const responseModel =
        typeof wireObj.model === 'string' && wireObj.model.trim() ? wireObj.model.trim() : this.model;
      const latencyMs = Date.now() - t0;
      const responseHash = createHash('sha256').update(content, 'utf-8').digest('hex');

      return {
        requestId,
        providerId: this.providerId,
        model: responseModel,
        content,
        finishReason,
        usage: { inputTokens, outputTokens },
        latencyMs,
        responseHash,
        toolCallsPresent,
        functionCallPresent,
      };
    } catch (err) {
      if (err instanceof LlmGatewayError) throw err;
      if (request.abortSignal?.aborted) {
        throw new LlmGatewayError('LLM_ABORTED', 'LLM request was cancelled by caller AbortSignal.', {
          retryable: false,
          providerId: this.providerId,
          requestId,
          knownSecrets,
        });
      }
      if (timedOut || (err as { name?: string })?.name === 'AbortError') {
        throw new LlmGatewayError(
          'LLM_TIMEOUT',
          `LLM request timed out after ${timeoutMs}ms.`,
          { retryable: false, providerId: this.providerId, requestId, knownSecrets },
        );
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const causeMsg =
        err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
      throw new LlmGatewayError(
        'LLM_PROVIDER_UNAVAILABLE',
        `Network/TLS failure calling provider ${this.providerId}: ${rawMsg}${causeMsg}`,
        { retryable: true, providerId: this.providerId, requestId, knownSecrets },
      );
    } finally {
      clearTimeout(timer);
      request.abortSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
