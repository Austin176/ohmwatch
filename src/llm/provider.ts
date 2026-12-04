export type LlmProtocol = 'openai-compatible' | 'anthropic' | 'gemini';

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
}

export interface LlmChatRequest {
  systemPrompt: string;
  userPrompt: string;
}

export interface LlmChatResponse {
  content: string;
  resolvedModel: string;
  durationMs: number;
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

export function resolveApiKey(config: LlmModelConfig): string {
  if (config.apiKey) return config.apiKey;
  if (!config.apiKeyEnv) return '';
  return process.env[config.apiKeyEnv] || '';
}

export const defaultHttpTransport: LlmTransport = async (
  config: LlmModelConfig,
  req: LlmChatRequest,
): Promise<LlmChatResponse> => {
  const apiKey = resolveApiKey(config);
  if (config.apiKeyEnv && !apiKey) {
    throw new Error(`Missing API key in environment variable: ${config.apiKeyEnv}`);
  }

  const timeoutMs = config.timeoutMs ?? 90_000;
  const temperature = config.temperature ?? 0.1;
  const maxTokens = config.maxTokens ?? 2048;
  const base = config.baseUrl.replace(/\/+$/, '');
  const t0 = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (config.protocol === 'openai-compatible') {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: config.model,
          temperature,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${config.vendor}: ${text.slice(0, 300)}`);
      }
      const data = JSON.parse(text) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        content: data.choices?.[0]?.message?.content ?? '',
        resolvedModel: data.model || config.model,
        durationMs: Date.now() - t0,
        usage: {
          inputTokens: data.usage?.prompt_tokens,
          outputTokens: data.usage?.completion_tokens,
        },
      };
    }

    if (config.protocol === 'anthropic') {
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
          system: req.systemPrompt,
          messages: [{ role: 'user', content: req.userPrompt }],
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${config.vendor}: ${text.slice(0, 300)}`);
      }
      const data = JSON.parse(text) as {
        model?: string;
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const content = (data.content ?? [])
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n');
      return {
        content,
        resolvedModel: data.model || config.model,
        durationMs: Date.now() - t0,
        usage: {
          inputTokens: data.usage?.input_tokens,
          outputTokens: data.usage?.output_tokens,
        },
      };
    }

    // Gemini generateContent
    const url = `${base}/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${config.vendor}: ${text.slice(0, 300)}`);
    }
    const data = JSON.parse(text) as {
      modelVersion?: string;
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const content =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? '';
    return {
      content,
      resolvedModel: data.modelVersion || config.model,
      durationMs: Date.now() - t0,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount,
        outputTokens: data.usageMetadata?.candidatesTokenCount,
      },
    };
  } finally {
    clearTimeout(timer);
  }
};
