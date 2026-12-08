// SPDX-License-Identifier: AGPL-3.0-only
import {
  MAX_PROVIDER_HTTP_BODY_BYTES,
  ProviderError,
  assertNoEmbeddedApiKey,
  invokeWithRetry,
  readBoundedResponseText,
  resolveApiKey,
  validateProviderEndpoint,
  type LlmModelConfig,
  type ToolCall,
  type TypedLlmProvider,
  type TypedLlmRequest,
  type TypedLlmResponse,
} from '../../src/llm/provider.ts';

/**
 * Test-only legacy multi-protocol HTTP provider harness (retired from `src/llm/provider.ts` in Phase 4.3.1.2).
 *
 * Strictly confined under `tests/support/` (excluded from npm release tarballs and NEVER imported by `src/`).
 * Exists solely so historical protocol-conformance unit tests (streaming UTF-8 decoding, 256 KiB cap,
 * AbortSignal cancellation, HTTP status retryability, finishReason whitelisting, and 3xx redirect rejection)
 * remain executable against mocked `globalThis.fetch` without leaving any uncontrolled HTTP LLM egress
 * implementation inside production source files.
 */

const MAX_ERROR_SNIPPET_STREAM_BYTES = 4 * 1024; // 4 KiB bounded error body snippet cap

function sanitizeErrorSnippet(text: string): string {
  return text
    .slice(0, 240)
    .replace(/(Bearer\s+|sk-[A-Za-z0-9_-]+|key=[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)/gi, '[REDACTED]');
}

async function readErrorBodySnippet(response: Response): Promise<string> {
  try {
    return await readBoundedResponseText(
      response,
      Math.min(MAX_ERROR_SNIPPET_STREAM_BYTES, MAX_PROVIDER_HTTP_BODY_BYTES),
    );
  } catch {
    return '[ERROR_BODY_TRUNCATED]';
  }
}

function parseProviderJson<T>(text: string, vendor: string, status: number): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ProviderError(
      'INVALID_RESPONSE',
      `Malformed JSON response from ${vendor}: ${err instanceof Error ? err.message : 'JSON.parse failed'}`,
      { retryable: false, statusCode: status },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProviderError('INVALID_RESPONSE', `Expected JSON object response from ${vendor}`, {
      retryable: false,
      statusCode: status,
    });
  }
  return parsed as T;
}

function mapOpenAiFinishReason(raw: unknown): TypedLlmResponse['finishReason'] {
  if (raw === 'stop') return 'stop';
  if (raw === 'tool_calls') return 'tool_calls';
  if (raw === 'length') return 'length';
  return 'unknown';
}

function mapAnthropicFinishReason(raw: unknown): TypedLlmResponse['finishReason'] {
  if (raw === 'end_turn') return 'stop';
  if (raw === 'max_tokens') return 'length';
  if (raw === 'tool_use') return 'tool_calls';
  return 'unknown';
}

function mapGeminiFinishReason(raw: unknown): TypedLlmResponse['finishReason'] {
  if (raw === 'STOP') return 'stop';
  if (raw === 'MAX_TOKENS') return 'length';
  return 'unknown';
}

function classifyHttpError(status: number, vendor: string, bodyText: string): ProviderError {
  const safe = sanitizeErrorSnippet(bodyText);
  if (status === 401 || status === 403) {
    return new ProviderError('AUTH', `HTTP ${status} from ${vendor}: ${safe}`, {
      retryable: false,
      statusCode: status,
    });
  }
  if (status === 429) {
    return new ProviderError('RATE_LIMIT', `HTTP 429 from ${vendor}: ${safe}`, {
      retryable: true,
      statusCode: status,
    });
  }
  if (status >= 500) {
    return new ProviderError('NETWORK', `HTTP ${status} from ${vendor}: ${safe}`, {
      retryable: true,
      statusCode: status,
    });
  }
  return new ProviderError('INVALID_RESPONSE', `HTTP ${status} from ${vendor}: ${safe}`, {
    retryable: false,
    statusCode: status,
  });
}

function assertNotRedirectResponse(res: Response, vendor: string): void {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [REDIRECT_REJECTED]: ${vendor} returned HTTP redirect (${res.status}); redirects are strictly forbidden.`,
      { retryable: false, statusCode: res.status },
    );
  }
}

export function createLegacyHttpProviderForTest(config: LlmModelConfig): TypedLlmProvider {
  assertNoEmbeddedApiKey(config);
  const allowLocal = config.allowLocalhost ?? config.vendor.toLowerCase().includes('ollama');
  const parsedUrl = validateProviderEndpoint(config.baseUrl, { allowLocalhost: allowLocal });
  const endpointHost = parsedUrl.host;

  return {
    id: config.id,
    vendor: config.vendor,
    capabilities: {
      toolCalling: config.protocol === 'openai-compatible',
      jsonSchema: true,
      streaming: false,
    },
    async chat(req: TypedLlmRequest): Promise<TypedLlmResponse> {
      assertNoEmbeddedApiKey(config);
      const apiKey = resolveApiKey(config);
      if (config.apiKeyEnv && !apiKey) {
        throw new ProviderError('AUTH', `Missing API key in environment variable: ${config.apiKeyEnv}`, {
          retryable: false,
        });
      }

      const timeoutMs = req.timeoutMs ?? config.timeoutMs ?? 90_000;
      const temperature = req.temperature ?? config.temperature ?? 0.1;
      const maxTokens = req.maxTokens ?? config.maxTokens ?? 2048;
      const base = config.baseUrl.replace(/\/+$/, '');

      return invokeWithRetry(
        async () => {
          if (req.signal?.aborted) {
            throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', { retryable: false });
          }
          const t0 = Date.now();
          const controller = new AbortController();
          const onExternalAbort = () => controller.abort();
          req.signal?.addEventListener('abort', onExternalAbort, { once: true });
          const timer = setTimeout(() => controller.abort(), timeoutMs);

          try {
            if (config.protocol === 'openai-compatible') {
              const headers: Record<string, string> = { 'Content-Type': 'application/json' };
              if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

              const wireMessages = req.messages.map((m) => {
                if (m.role === 'tool') {
                  return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
                }
                if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
                  return {
                    role: 'assistant',
                    content: m.content || null,
                    tool_calls: m.toolCalls.map((tc) => ({
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  };
                }
                return { role: m.role, content: m.content };
              });

              const body: Record<string, unknown> = {
                model: config.model,
                temperature,
                max_tokens: maxTokens,
                messages: wireMessages,
              };
              if (req.tools && req.tools.length > 0) {
                body.tools = req.tools.map((t) => ({
                  type: 'function',
                  function: { name: t.name, description: t.description, parameters: t.parameters },
                }));
              }

              const res = await fetch(`${base}/chat/completions`, {
                method: 'POST',
                redirect: 'manual',
                headers,
                signal: controller.signal,
                body: JSON.stringify(body),
              });
              assertNotRedirectResponse(res, config.vendor);
              if (!res.ok) {
                const errText = await readErrorBodySnippet(res);
                throw classifyHttpError(res.status, config.vendor, errText);
              }
              const text = await readBoundedResponseText(res, MAX_PROVIDER_HTTP_BODY_BYTES);

              const data = parseProviderJson<{
                model?: string;
                choices?: Array<{
                  finish_reason?: unknown;
                  message?: {
                    content?: string | null;
                    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
                  };
                }>;
                usage?: { prompt_tokens?: number; completion_tokens?: number };
              }>(text, config.vendor, res.status);
              const choice = data.choices?.[0];
              const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((tc, idx) => {
                let parsedArgs: Record<string, unknown> = {};
                try {
                  parsedArgs = JSON.parse(tc.function?.arguments || '{}') as Record<string, unknown>;
                } catch {
                  throw new ProviderError('INVALID_RESPONSE', 'Malformed JSON in tool_call arguments', {
                    retryable: false,
                  });
                }
                return {
                  id: tc.id || `tc_${idx}`,
                  name: tc.function?.name || '',
                  arguments: parsedArgs,
                };
              });

              const finishReason = mapOpenAiFinishReason(choice?.finish_reason);

              return {
                text: choice?.message?.content ?? '',
                toolCalls,
                finishReason,
                usage: {
                  inputTokens: data.usage?.prompt_tokens,
                  outputTokens: data.usage?.completion_tokens,
                },
                modelIdentity: {
                  configuredModel: config.model,
                  responseModel: data.model || config.model,
                  endpointHost,
                },
                durationMs: Date.now() - t0,
              };
            }

            if (config.protocol === 'anthropic') {
              const systemMsg = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
              const userMsgs = req.messages
                .filter((m) => m.role !== 'system')
                .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));

              const res = await fetch(`${base}/messages`, {
                method: 'POST',
                redirect: 'manual',
                headers: {
                  'Content-Type': 'application/json',
                  'x-api-key': apiKey,
                  'anthropic-version': '2023-06-01',
                },
                signal: controller.signal,
                body: JSON.stringify({
                  model: config.model,
                  max_tokens: maxTokens,
                  temperature,
                  system: systemMsg,
                  messages: userMsgs,
                }),
              });
              assertNotRedirectResponse(res, config.vendor);
              if (!res.ok) {
                const errText = await readErrorBodySnippet(res);
                throw classifyHttpError(res.status, config.vendor, errText);
              }
              const text = await readBoundedResponseText(res, MAX_PROVIDER_HTTP_BODY_BYTES);

              const data = parseProviderJson<{
                model?: string;
                stop_reason?: unknown;
                content?: Array<{ type?: string; text?: string }>;
                usage?: { input_tokens?: number; output_tokens?: number };
              }>(text, config.vendor, res.status);
              const content = (data.content ?? [])
                .filter((b) => b.type === 'text' && b.text)
                .map((b) => b.text)
                .join('\n');
              return {
                text: content,
                toolCalls: [],
                finishReason: mapAnthropicFinishReason(data.stop_reason),
                usage: {
                  inputTokens: data.usage?.input_tokens,
                  outputTokens: data.usage?.output_tokens,
                },
                modelIdentity: {
                  configuredModel: config.model,
                  responseModel: data.model || config.model,
                  endpointHost,
                },
                durationMs: Date.now() - t0,
              };
            }

            // Gemini generateContent — send API key in `x-goog-api-key` header, never in URL query
            const systemText = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
            const userText = req.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
            const url = `${base}/models/${encodeURIComponent(config.model)}:generateContent`;
            const res = await fetch(url, {
              method: 'POST',
              redirect: 'manual',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
              },
              signal: controller.signal,
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemText }] },
                contents: [{ role: 'user', parts: [{ text: userText }] }],
                generationConfig: { temperature, maxOutputTokens: maxTokens },
              }),
            });
            assertNotRedirectResponse(res, config.vendor);
            if (!res.ok) {
              const errText = await readErrorBodySnippet(res);
              throw classifyHttpError(res.status, config.vendor, errText);
            }
            const text = await readBoundedResponseText(res, MAX_PROVIDER_HTTP_BODY_BYTES);

            const data = parseProviderJson<{
              modelVersion?: string;
              candidates?: Array<{
                finishReason?: unknown;
                content?: { parts?: Array<{ text?: string }> };
              }>;
              usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
            }>(text, config.vendor, res.status);
            const cand = data.candidates?.[0];
            const content = cand?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? '';
            return {
              text: content,
              toolCalls: [],
              finishReason: mapGeminiFinishReason(cand?.finishReason),
              usage: {
                inputTokens: data.usageMetadata?.promptTokenCount,
                outputTokens: data.usageMetadata?.candidatesTokenCount,
              },
              modelIdentity: {
                configuredModel: config.model,
                responseModel: data.modelVersion || config.model,
                endpointHost,
              },
              durationMs: Date.now() - t0,
            };
          } catch (err) {
            if (req.signal?.aborted) {
              if (err instanceof ProviderError && err.code === 'TIMEOUT' && !err.retryable) {
                throw err;
              }
              throw new ProviderError('TIMEOUT', 'Request cancelled via AbortSignal', {
                retryable: false,
              });
            }
            if (err instanceof ProviderError) throw err;
            if ((err as { name?: string })?.name === 'AbortError') {
              throw new ProviderError('TIMEOUT', `Request to ${config.vendor} timed out after ${timeoutMs}ms`, {
                retryable: true,
              });
            }
            throw new ProviderError('NETWORK', err instanceof Error ? err.message : String(err), {
              retryable: true,
            });
          } finally {
            clearTimeout(timer);
            req.signal?.removeEventListener('abort', onExternalAbort);
          }
        },
        { maxRetries: 2, signal: req.signal },
      );
    },
  };
}
