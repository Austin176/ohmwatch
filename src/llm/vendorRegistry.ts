// SPDX-License-Identifier: AGPL-3.0-only

export type VendorRegion = 'cn' | 'global' | 'local' | 'custom';
export type VendorProtocol = 'openai-compatible' | 'anthropic' | 'gemini' | 'azure' | 'openai-responses';

export interface LlmVendorPreset {
  readonly id: string;
  readonly vendor: string;
  readonly label: string;
  readonly region: VendorRegion;
  readonly protocol: VendorProtocol;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly apiKeyEnv: string;
  readonly requiresKey: boolean;
  readonly supportsModelDiscovery: boolean;
  readonly localPort?: number;
  readonly aliases?: readonly string[];
  readonly note: string;
}

/**
 * Single-source multi-vendor LLM preset registry aligned across OhmWatch core,
 * CLI/UI direct connections, and EasyEDA Pro extension v1.3.0.
 */
export const LLM_VENDOR_PRESETS: readonly LlmVendorPreset[] = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    vendor: 'DeepSeek',
    label: 'DeepSeek 官方',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    note: '国内直连，支持 OpenAI 兼容 /models 与 /chat/completions',
  }),
  Object.freeze({
    id: 'qwen',
    vendor: 'Alibaba-Qwen',
    label: '通义千问 (DashScope)',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    aliases: Object.freeze(['dashscope', 'alibaba']),
    note: '阿里云百炼 OpenAI 兼容端点',
  }),
  Object.freeze({
    id: 'zhipu',
    vendor: 'Zhipu-GLM',
    label: '智谱 GLM',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    apiKeyEnv: 'ZHIPU_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    aliases: Object.freeze(['glm', 'bigmodel']),
    note: '智谱开放平台 OpenAI 兼容端点',
  }),
  Object.freeze({
    id: 'moonshot',
    vendor: 'Moonshot-Kimi',
    label: 'Moonshot Kimi',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    aliases: Object.freeze(['kimi']),
    note: '月之暗面开放平台',
  }),
  Object.freeze({
    id: 'siliconflow',
    vendor: 'SiliconFlow',
    label: '硅基流动 (SiliconFlow)',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    note: '聚合多款开源模型，支持 OpenAI 兼容 /models 与直连',
  }),
  Object.freeze({
    id: 'openai',
    vendor: 'OpenAI',
    label: 'OpenAI',
    region: 'global',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    note: 'OpenAI 官方接口',
  }),
  Object.freeze({
    id: 'openrouter',
    vendor: 'OpenRouter',
    label: 'OpenRouter',
    region: 'global',
    protocol: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    note: '多厂商聚合网关，支持标准 /models 与直连',
  }),
  Object.freeze({
    id: 'teleai',
    vendor: 'TeleAI',
    label: '天翼 AI 星辰 (TeleAI)',
    region: 'cn',
    protocol: 'openai-compatible',
    baseUrl: 'https://api-maas.teleai.com.cn/v1',
    defaultModel: 'Xing4.1-Preview',
    apiKeyEnv: 'TELEAI_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    note: '天翼 AI 星辰 OpenAI 兼容端点',
  }),
  Object.freeze({
    id: 'openai-responses',
    vendor: 'OpenAI', label: 'OpenAI Responses', region: 'global',
    protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5', apiKeyEnv: 'OPENAI_API_KEY',
    requiresKey: true, supportsModelDiscovery: true, note: 'Responses SSE',
  }),
  Object.freeze({
    id: 'anthropic',
    vendor: 'Anthropic',
    label: 'Anthropic Claude',
    region: 'global',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    aliases: Object.freeze(['claude']),
    note: 'Anthropic 原生协议（x-api-key + anthropic-version）',
  }),
  Object.freeze({
    id: 'gemini',
    vendor: 'Google-Gemini',
    label: 'Google Gemini',
    region: 'global',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    apiKeyEnv: 'GEMINI_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: true,
    aliases: Object.freeze(['google']),
    note: 'Google Gemini 原生协议（x-goog-api-key）',
  }),
  Object.freeze({
    id: 'azure',
    vendor: 'Azure-OpenAI',
    label: 'Azure OpenAI',
    region: 'global',
    protocol: 'azure',
    baseUrl: '',
    defaultModel: '',
    apiKeyEnv: 'AZURE_OPENAI_API_KEY',
    requiresKey: true,
    supportsModelDiscovery: false,
    aliases: Object.freeze(['azure-openai', 'azure_openai']),
    note: 'Azure OpenAI 需显式指定官方 *.openai.azure.com 端点与部署名',
  }),
  Object.freeze({
    id: 'ollama',
    vendor: 'Ollama-Local',
    label: '本地 Ollama',
    region: 'local',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    apiKeyEnv: '',
    requiresKey: false,
    supportsModelDiscovery: true,
    localPort: 11434,
    note: '本机 Ollama 固定回环端点（127.0.0.1:11434）',
  }),
  Object.freeze({
    id: 'lmstudio',
    vendor: 'LMStudio-Local',
    label: '本地 LM Studio',
    region: 'local',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    apiKeyEnv: '',
    requiresKey: false,
    supportsModelDiscovery: true,
    localPort: 1234,
    note: '本机 LM Studio 固定回环端点（127.0.0.1:1234）',
  }),
  Object.freeze({
    id: 'vllm',
    vendor: 'vLLM-Local',
    label: '本地 vLLM',
    region: 'local',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: 'local-model',
    apiKeyEnv: '',
    requiresKey: false,
    supportsModelDiscovery: true,
    localPort: 8000,
    note: '本机 vLLM 固定回环端点（127.0.0.1:8000）',
  }),
  Object.freeze({
    id: 'custom',
    vendor: 'Custom-OpenAI-Compatible',
    label: '自定义 OpenAI 兼容端点',
    region: 'custom',
    protocol: 'openai-compatible',
    baseUrl: '',
    defaultModel: '',
    apiKeyEnv: 'OHMWATCH_LLM_API_KEY',
    requiresKey: false,
    supportsModelDiscovery: true,
    note: '任意兼容 /models 与 /chat/completions 的公网 HTTPS 端点（须配置 OHMWATCH_LLM_TRUSTED_HOSTS）',
  }),
]);

const PRESET_LOOKUP = new Map<string, LlmVendorPreset>();
for (const preset of LLM_VENDOR_PRESETS) {
  PRESET_LOOKUP.set(preset.id.toLowerCase(), preset);
  for (const alias of preset.aliases ?? []) {
    PRESET_LOOKUP.set(alias.toLowerCase(), preset);
  }
}

export function getVendorPreset(idOrAlias?: string): LlmVendorPreset | undefined {
  const key = idOrAlias?.trim().toLowerCase();
  if (!key) return undefined;
  return PRESET_LOOKUP.get(key);
}

export function listVendorPresets(filter?: {
  readonly region?: VendorRegion;
  readonly protocol?: VendorProtocol;
}): readonly LlmVendorPreset[] {
  if (!filter?.region && !filter?.protocol) return LLM_VENDOR_PRESETS;
  return Object.freeze(
    LLM_VENDOR_PRESETS.filter(
      (p) =>
        (filter.region === undefined || p.region === filter.region) &&
        (filter.protocol === undefined || p.protocol === filter.protocol),
    ),
  );
}

export const OPENAI_COMPATIBLE_VENDOR_PRESET_MAP: Readonly<
  Record<string, { readonly vendor: string; readonly baseUrl: string; readonly defaultModel: string; readonly apiKeyEnv: string }>
> = Object.freeze(
  Object.fromEntries(
    LLM_VENDOR_PRESETS.filter(
      (p) => p.protocol === 'openai-compatible' && p.region !== 'local' && p.region !== 'custom' && p.baseUrl.startsWith('https://'),
    ).map((p) => [
      p.id,
      Object.freeze({
        vendor: p.vendor,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        apiKeyEnv: p.apiKeyEnv,
      }),
    ]),
  ),
);

export const BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS: ReadonlySet<string> = new Set(
  Object.values(OPENAI_COMPATIBLE_VENDOR_PRESET_MAP).map((p) => new URL(p.baseUrl).hostname.toLowerCase()),
);

export const LOCAL_VENDOR_PORTS: ReadonlyMap<string, number> = new Map(
  LLM_VENDOR_PRESETS.filter((p) => p.region === 'local' && typeof p.localPort === 'number').map((p) => [p.id, p.localPort!]),
);
