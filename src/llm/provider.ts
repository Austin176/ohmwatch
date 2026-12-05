export type LlmProtocol = 'openai-compatible' | 'anthropic' | 'gemini';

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
  apiKeyEnv?: string;
  apiKey?: string;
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

function sanitizeErrorSnippet(text: string): string {
  return text
    .slice(0, 240)
    .replace(/(Bearer\s+|sk-[A-Za-z0-9_-]+|key=[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)/gi, '[REDACTED]');
}

/**
 * Validates configured provider endpoint against SSRF / cloud metadata / unsafe schemes.
 */
export function validateProviderEndpoint(
  baseUrl: string,
  options?: { allowLocalhost?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ProviderError('UNSUPPORTED', `Invalid provider endpoint URL: ${baseUrl}`, { retryable: false });
  }

  const host = parsed.hostname.toLowerCase();
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && options?.allowLocalhost)) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_SCHEME_BLOCKED]: provider endpoint must use https:// (got ${parsed.protocol} for ${host}).`,
      { retryable: false },
    );
  }

  // Block cloud metadata & link-local SSRF targets
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === '0.0.0.0'
  ) {
    throw new ProviderError(
      'UNSUPPORTED',
      `Security error [SSRF_METADATA_BLOCKED]: endpoint host ${host} is prohibited.`,
      { retryable: false },
    );
  }

  return parsed;
}

export function resolveApiKey(config: LlmModelConfig): string {
  if (config.apiKey) return config.apiKey;
  if (!config.apiKeyEnv) return '';
  return process.env[config.apiKeyEnv] || '';
}

/**
 * Executes a side-effect-free provider call with bounded exponential backoff + jitter
 * strictly for transient errors (RATE_LIMIT / TIMEOUT / NETWORK). Never silently changes models.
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
      const retryable = err instanceof ProviderError ? err.retryable : false;
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * Math.max(1, baseDelayMs / 2));
      const delay = baseDelayMs * 2 ** attempt + jitter;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function classifyHttpError(status: number, vendor: string, bodyText: string): ProviderError {
  const safe = sanitizeErrorSnippet(bodyText);
  if (status === 401 || status === 403) {
    return new ProviderError('AUTH', `HTTP ${status} from ${vendor}: ${safe}`, { retryable: false, statusCode: status });
  }
  if (status === 429) {
    return new ProviderError('RATE_LIMIT', `HTTP 429 from ${vendor}: ${safe}`, { retryable: true, statusCode: status });
  }
  if (status >= 500) {
    return new ProviderError('NETWORK', `HTTP ${status} from ${vendor}: ${safe}`, { retryable: true, statusCode: status });
  }
  return new ProviderError('INVALID_RESPONSE', `HTTP ${status} from ${vendor}: ${safe}`, { retryable: false, statusCode: status });
}

export function createHttpProvider(config: LlmModelConfig): TypedLlmProvider {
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
                headers,
                signal: controller.signal,
                body: JSON.stringify(body),
              });
              const text = await res.text();
              if (!res.ok) throw classifyHttpError(res.status, config.vendor, text);

              const data = JSON.parse(text) as {
                model?: string;
                choices?: Array<{
                  finish_reason?: string;
                  message?: {
                    content?: string | null;
                    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
                  };
                }>;
                usage?: { prompt_tokens?: number; completion_tokens?: number };
              };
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

              const rawFinish = choice?.finish_reason;
              const finishReason: TypedLlmResponse['finishReason'] =
                rawFinish === 'tool_calls'
                  ? 'tool_calls'
                  : rawFinish === 'length'
                    ? 'length'
                    : rawFinish === 'stop'
                      ? 'stop'
                      : 'unknown';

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
              const text = await res.text();
              if (!res.ok) throw classifyHttpError(res.status, config.vendor, text);

              const data = JSON.parse(text) as {
                model?: string;
                stop_reason?: string;
                content?: Array<{ type?: string; text?: string }>;
                usage?: { input_tokens?: number; output_tokens?: number };
              };
              const content = (data.content ?? [])
                .filter((b) => b.type === 'text' && b.text)
                .map((b) => b.text)
                .join('\n');
              return {
                text: content,
                toolCalls: [],
                finishReason: data.stop_reason === 'max_tokens' ? 'length' : 'stop',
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

            // Gemini generateContent — P2-43: send API key in `x-goog-api-key` header, never in URL query!
            const systemText = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
            const userText = req.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
            const url = `${base}/models/${encodeURIComponent(config.model)}:generateContent`;
            const res = await fetch(url, {
              method: 'POST',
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
            const text = await res.text();
            if (!res.ok) throw classifyHttpError(res.status, config.vendor, text);

            const data = JSON.parse(text) as {
              modelVersion?: string;
              candidates?: Array<{
                finishReason?: string;
                content?: { parts?: Array<{ text?: string }> };
              }>;
              usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
            };
            const cand = data.candidates?.[0];
            const content = cand?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? '';
            return {
              text: content,
              toolCalls: [],
              finishReason: cand?.finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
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
            if (err instanceof ProviderError) throw err;
            if ((err as { name?: string })?.name === 'AbortError') {
              throw new ProviderError('TIMEOUT', `Request to ${config.vendor} timed out after ${timeoutMs}ms`, {
                retryable: !req.signal?.aborted,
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

export const defaultHttpTransport: LlmTransport = async (
  config: LlmModelConfig,
  req: LlmChatRequest,
): Promise<LlmChatResponse> => {
  const provider = createHttpProvider(config);
  const res = await provider.chat({
    messages: [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: req.userPrompt },
    ],
  });
  return {
    content: res.text,
    resolvedModel: res.modelIdentity.responseModel,
    durationMs: res.durationMs,
    finishReason: res.finishReason === 'length' ? 'length' : res.finishReason === 'stop' ? 'stop' : 'unknown',
    usage: res.usage,
  };
};
