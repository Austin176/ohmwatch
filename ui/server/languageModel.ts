import { chatBaseUrl } from '../../src/llm/providers/openaiCompatibleProvider.ts';
import type { VendorProtocol } from '../../src/llm/vendorRegistry.ts';
import { checkedFetch } from '../../src/llm/providers/transport.ts';
import { LLM_VENDOR_PRESETS, getVendorPreset } from '../../src/llm/vendorRegistry.ts';
import { nativeTransport } from '../../src/llm/providers/native.ts';
import { validateStrictLlmEndpoint, localModelEndpoint, nativeProtocol, resolveLlmConfigFromEnv } from '../../src/llm/providerConfig.ts';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAnthropic } from '@ai-sdk/anthropic';
import { resolveReviewProviderMeta } from './aiReviewAdapter.ts';

export interface ModelConfigInput {
  provider: string;
  protocol?: VendorProtocol;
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
  crossReviewProtocol?: VendorProtocol;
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
  protocol: VendorProtocol;
  baseUrl: string;
  envKey: string;
  models: CatalogModel[];
}

export const FALLBACK_CATALOG: CatalogProvider[] = LLM_VENDOR_PRESETS.map(preset => ({
  id: preset.id, name: preset.label, protocol: preset.protocol, baseUrl: preset.baseUrl, envKey: preset.apiKeyEnv,
  models: preset.defaultModel ? [{ id: preset.defaultModel, name: preset.defaultModel, toolCall: false, reasoning: false }] : [],
}));

export function inferProtocol(providerId: string, npmPkg?: string): VendorProtocol {
  const id = providerId.toLowerCase();
  const preset = getVendorPreset(id);
  if (preset) return preset.protocol;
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
    baseURL: chatBaseUrl(providerBaseUrl),
    apiKey,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (target.origin !== endpoint.origin) throw new Error('Unexpected model origin.');
        const send = async (body: BodyInit | null | undefined) => {
        const response = await checkedFetch(target.href, { ...init, body, redirect: 'manual' });
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          throw new Error('Redirect rejected');
        }
        return response;
      };
        if (!needsCompatFetchPatch || typeof init?.body !== 'string') return send(init?.body);
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const patched: Record<string, unknown> = {
          ...body,
          ...(isDeepSeekFlash ? { thinking: { type: 'disabled' } } : {}),
          ...(isDashScopeDeepSeek ? { enable_thinking: false } : {}),
          ...(isDashScopeQwenThinking ? { thinking_budget: 2048 } : {}),
          ...(enableDashScopeSearch ? { enable_search: true } : {}),
        };
        return send(JSON.stringify(patched));
    },
  });
  return compat(config.model);
}
