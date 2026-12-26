import { getVendorPreset } from '../../src/llm/vendorRegistry.ts';
import { nativeTransport } from '../../src/llm/providers/native.ts';
import { validateStrictLlmEndpoint, assertResolvedEndpointNotPrivate, localModelEndpoint, nativeProtocol, resolveLlmConfigFromEnv } from '../../src/llm/providerConfig.ts';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAnthropic } from '@ai-sdk/anthropic';
import { resolveReviewProviderMeta } from './aiReviewAdapter.ts';

export interface ModelConfigInput {
  provider: string;
  protocol?: 'openai-compatible' | 'gemini' | 'anthropic' | 'openai-responses';
  reasoningEffort?: string;
  thinkingBudget?: number;
  includeThoughts?: boolean;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  envKey?: string;
  enableWebSearch?: boolean;
  crossReviewModel?: string;
  crossReviewProvider?: string;
  crossReviewProtocol?: 'openai-compatible' | 'gemini' | 'anthropic';
  crossReviewBaseUrl?: string;
  crossReviewApiKey?: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  toolCall: boolean;
  reasoning: boolean;
  contextLimit?: number;
}

export interface CatalogProvider {
  id: string;
  name: string;
  protocol: 'openai-compatible' | 'gemini' | 'anthropic';
  baseUrl: string;
  envKey: string;
  models: CatalogModel[];
}

export const FALLBACK_CATALOG: CatalogProvider[] = [
  {
    id: 'teleai',
    name: '天翼 AI 星辰 (TeleAI)',
    protocol: 'openai-compatible',
    baseUrl: 'https://api-maas.teleai.com.cn/v1',
    envKey: 'TELEAI_API_KEY',
    models: [
      { id: 'Xing4.1-Preview', name: '星辰 Xing4.1-Preview', toolCall: true, reasoning: true, contextLimit: 1000000 },
      { id: 'Xing4.0-29B-A4B', name: '星辰 Xing4.0-29B-A4B', toolCall: true, reasoning: false, contextLimit: 262144 },
      { id: 'TeleChat3-438B-A24B', name: 'TeleChat3-438B-A24B', toolCall: true, reasoning: false, contextLimit: 262144 },
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama (本地免费模型)',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    envKey: '',
    models: [
      { id: 'qwen2.5:7b', name: 'Qwen 2.5 7B (本地)', toolCall: true, reasoning: false, contextLimit: 32768 },
      { id: 'deepseek-r1:8b', name: 'DeepSeek R1 8B (本地)', toolCall: false, reasoning: true, contextLimit: 32768 },
    ],
  },
  ...['lmstudio', 'vllm'].map(id => ({
    id, name: id === 'lmstudio' ? 'LM Studio' : 'vLLM',
    protocol: 'openai-compatible' as const, baseUrl: localModelEndpoint(id)!, envKey: '', models: [],
  })),
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', toolCall: true, reasoning: false, contextLimit: 65536 },
    ],
  },
  {
    id: 'alibaba',
    name: 'Alibaba Cloud (Qwen)',
    protocol: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKey: 'DASHSCOPE_API_KEY',
    models: [
      { id: 'qwen-plus', name: 'Qwen Plus', toolCall: true, reasoning: false, contextLimit: 131072 },
      { id: 'qwen-max', name: 'Qwen Max', toolCall: true, reasoning: false, contextLimit: 131072 },
      { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus', toolCall: true, reasoning: false, contextLimit: 131072 },
    ],
  },
  {
    id: 'google',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: '',
    envKey: 'GEMINI_API_KEY',
    models: [
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', toolCall: true, reasoning: true, contextLimit: 1048576 },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', toolCall: true, reasoning: true, contextLimit: 1048576 },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: '',
    envKey: 'ANTHROPIC_API_KEY',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', toolCall: true, reasoning: true, contextLimit: 200000 },
      { id: 'claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet', toolCall: true, reasoning: false, contextLimit: 200000 },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', toolCall: true, reasoning: false, contextLimit: 128000 },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', toolCall: true, reasoning: false, contextLimit: 128000 },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    models: [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', toolCall: true, reasoning: true, contextLimit: 200000 },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', toolCall: true, reasoning: false, contextLimit: 65536 },
    ],
  },
];

export function inferProtocol(providerId: string, npmPkg?: string): 'openai-compatible' | 'gemini' | 'anthropic' {
  const id = providerId.toLowerCase();
  const npm = (npmPkg ?? '').toLowerCase();
  if (id === 'google' || id === 'gemini' || npm.includes('@ai-sdk/google')) return 'gemini';
  if (id === 'anthropic' || npm.includes('@ai-sdk/anthropic')) return 'anthropic';
  return 'openai-compatible';
}

function nativeModelConfig(cfg: ModelConfigInput, env: NodeJS.ProcessEnv) {
  const native = nativeProtocol(cfg.provider) ?? nativeProtocol(cfg.protocol);

  const meta = resolveReviewProviderMeta(cfg, FALLBACK_CATALOG);
  return resolveLlmConfigFromEnv({
    ...env,
    OHMWATCH_LLM_PROVIDER: native ?? meta.providerId,
    OHMWATCH_LLM_MODEL: meta.modelId,
    OHMWATCH_LLM_ENDPOINT: meta.endpoint,
    ...(cfg.apiKey?.trim() && { OHMWATCH_LLM_API_KEY: cfg.apiKey.trim() }),
  });
}

export function buildLanguageModel(cfg: ModelConfigInput, env: NodeJS.ProcessEnv = process.env) {
  const expectedKey = getVendorPreset(cfg.provider)?.apiKeyEnv ?? FALLBACK_CATALOG.find(p => p.id === cfg.provider)?.envKey;
  if (cfg.envKey?.trim() && cfg.envKey.trim() !== expectedKey) {
    throw new Error('Unsupported provider credential selector.');
  }
  const config = nativeModelConfig(cfg, env);
  const protocol = cfg.protocol ?? inferProtocol(cfg.provider);
  const providerId = (cfg.provider || '').trim().toLowerCase();
  const local = localModelEndpoint(providerId, cfg.baseUrl || undefined);
  if (local) {
    if (protocol !== 'openai-compatible' || !cfg.model?.trim()) throw new Error('Local model ID and OpenAI-compatible protocol required.');
    const compat = createOpenAICompatible({
      name: providerId, baseURL: local,
      fetch: (_input, init) => fetch(local + '/chat/completions', {
        method: 'POST', body: init?.body, signal: init?.signal,
        headers: { 'Content-Type': 'application/json' }, redirect: 'error', credentials: 'omit',
      }),
    });
    return compat(cfg.model);
  }
  if (config?.native) {
    if (config.native === 'openai-responses') throw new Error('Responses is available for AI review only.');
    const send = nativeTransport(config, config.native);
    const options = {
      apiKey: config.apiKey,
      baseURL: config.endpoint,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.body) throw new Error('Missing native request body.');
        return send(init.body, init.signal, String(input).includes(':streamGenerateContent'));
      },
    };
    if (config.native === 'gemini') return createGoogleGenerativeAI(options)(config.model);
    if (config.native === 'anthropic') return createAnthropic(options)(config.model);
    return createOpenAICompatible({ ...options, name: 'azure' })(config.model);
  }

  const { endpoint: providerBaseUrl, apiKey } = config;
  const endpoint = validateStrictLlmEndpoint(providerBaseUrl, config);
  const isDeepSeekFlash = endpoint.hostname === 'api.deepseek.com' && ((cfg.model || 'deepseek-flash') === 'deepseek-flash' || (cfg.model || '').startsWith('deepseek-v4'));
  const isDashScope = endpoint.hostname === 'dashscope.aliyuncs.com' || endpoint.hostname.endsWith('.aliyuncs.com');
  const isDashScopeDeepSeek = isDashScope && /^deepseek-r1/i.test(cfg.model || '');
  const isDashScopeQwenThinking = isDashScope && /^qwen3\.[5-9]/i.test(cfg.model || '');
  const enableDashScopeSearch = isDashScope && cfg.enableWebSearch === true;
  const needsCompatFetchPatch = isDeepSeekFlash || isDashScopeDeepSeek || isDashScopeQwenThinking || enableDashScopeSearch;

  const compat = createOpenAICompatible({
    name: cfg.provider || 'openai-compatible',
    baseURL: providerBaseUrl,
    apiKey,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (target.origin !== endpoint.origin) throw new Error('Unexpected model origin.');
        await assertResolvedEndpointNotPrivate(endpoint, undefined, init?.signal ?? undefined);
        if (!needsCompatFetchPatch || typeof init?.body !== 'string') return fetch(input, { ...init, redirect: 'error' });
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const patched: Record<string, unknown> = {
          ...body,
          ...(isDeepSeekFlash ? { thinking: { type: 'disabled' } } : {}),
          ...(isDashScopeDeepSeek ? { enable_thinking: false } : {}),
          ...(isDashScopeQwenThinking ? { thinking_budget: 2048 } : {}),
          ...(enableDashScopeSearch ? { enable_search: true } : {}),
        };
        return fetch(input, { ...init, redirect: 'error', body: JSON.stringify(patched) });
    },
  });
  return compat(config.model);
}
