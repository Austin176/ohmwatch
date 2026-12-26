// SPDX-License-Identifier: AGPL-3.0-only
import { lookup as dnsLookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { LlmGatewayError } from './providerErrors.ts';
import {
  BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS,
  LOCAL_VENDOR_PORTS,
  OPENAI_COMPATIBLE_VENDOR_PRESET_MAP,
  getVendorPreset,
} from './vendorRegistry.ts';

export const DEEPSEEK_V4_1_FLASH_OFFICIAL_SPEC = Object.freeze({
  modelId: 'deepseek-flash',
  servedModelVersion: 'DeepSeek-V4.1-Flash-1017',
  openAiBaseUrl: 'https://api.deepseek.com/v1',
  contextWindowTokens: 1_048_576,
  maxOutputTokens: 393_216,
  supportsJsonOutput: true,
  supportsToolCalls: true,
  supportsThinkingMode: true,
  supportsVision: true,
  verifiedDate: '2026-12-12',
  sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/',
  pricingUsdPer1MTokens: {
    inputCacheHitPeak: 0.006, inputCacheHitOffPeak: 0.003,
    inputCacheMissPeak: 0.30, inputCacheMissOffPeak: 0.15,
    outputPeak: 1.20, outputOffPeak: 0.60,
  },
});

export function estimateLlmCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const m = model.trim().toLowerCase();
  if (m !== 'deepseek-flash' && m !== 'deepseek-v4-flash' && !m.startsWith('deepseek-v4.1-flash')) return null;
  const p = DEEPSEEK_V4_1_FLASH_OFFICIAL_SPEC.pricingUsdPer1MTokens;
  return Number(((Math.max(0, inputTokens) / 1e6) * p.inputCacheMissPeak + (Math.max(0, outputTokens) / 1e6) * p.outputPeak).toFixed(6));
}

export const OPENAI_COMPATIBLE_VENDOR_PRESETS: Readonly<
  Record<string, { readonly vendor: string; readonly baseUrl: string; readonly defaultModel: string; readonly apiKeyEnv: string }>
> = OPENAI_COMPATIBLE_VENDOR_PRESET_MAP;

export const MAX_LLM_INPUT_BYTES = 32 * 1024;
export const MAX_LLM_OUTPUT_BYTES = 128 * 1024;
export const MAX_LLM_INPUT_TOKENS = 8192;
export const MAX_LLM_OUTPUT_TOKENS = 1024;
export const HARD_MAX_LLM_OUTPUT_TOKENS = 16384;
export const MAX_LLM_REQUESTS_PER_RUN = 1;
export const HARD_MAX_LLM_REQUESTS_PER_RUN = 3;
export const MAX_LLM_TIMEOUT_MS = 30_000;
export const HARD_MAX_LLM_TIMEOUT_MS = 180_000;
export const MAX_LLM_TOTAL_REVIEW_MS = 60_000;
export const MAX_LLM_RETRIES = 2;
export const HARD_MAX_LLM_RETRIES = 2;
export const LLM_API_PROTOCOL_VERSION = 'openai-chat-completions-v1' as const;

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_TRUSTED_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost', 'localhost.localdomain', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data',
]);
const TRUSTED_BUILTIN_OPENAI_COMPAT_HOSTS: ReadonlySet<string> = BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS;

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>;

export interface LlmRequestBudget {
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxRetryOutputTokens?: number;
  readonly maxRequestsPerRun: number;
  readonly timeoutMs: number;
  readonly totalReviewMs: number;
  readonly maxRetries: number;
}

export const DEFAULT_LLM_REQUEST_BUDGET: LlmRequestBudget = Object.freeze({
  maxInputBytes: MAX_LLM_INPUT_BYTES,
  maxOutputBytes: MAX_LLM_OUTPUT_BYTES,
  maxInputTokens: MAX_LLM_INPUT_TOKENS,
  maxOutputTokens: MAX_LLM_OUTPUT_TOKENS,
  maxRequestsPerRun: MAX_LLM_REQUESTS_PER_RUN,
  timeoutMs: MAX_LLM_TIMEOUT_MS,
  totalReviewMs: MAX_LLM_TOTAL_REVIEW_MS,
  maxRetries: MAX_LLM_RETRIES,
});

export interface LlmEndpointValidationOptions {
  readonly allowCustomEndpoint?: boolean;
  readonly trustedCustomHosts?: ReadonlyArray<string>;
  readonly allowInsecureHttp?: boolean;
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function isBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('ff') || /^fe[89ab]/.test(host)) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    return isIP(mapped) === 4 ? isBlockedIpv4(mapped) : true;
  }
  return false;
}

const looksLikeObfuscatedIp = (h: string): boolean => /^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || /^0\d+\./.test(h) || /\.0\d+/.test(h);
const isBlockedHostname = (h: string): boolean => BLOCKED_HOSTNAMES.has(h) || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
function cfgErr(msg: string): never { throw new LlmGatewayError('LLM_CONFIG_INVALID', msg, { retryable: false }); }

export function parseTrustedCustomHosts(raw?: string): string[] {
  if (!raw?.trim()) return [];
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const h = part.trim().toLowerCase();
    if (!h) continue;
    if (/[*/:@\s]/.test(h) || isIP(h) !== 0 || looksLikeObfuscatedIp(h) || isBlockedHostname(h) || !SAFE_TRUSTED_HOST_RE.test(h)) {
      cfgErr(`Security error [INVALID_TRUSTED_HOST]: OHMWATCH_LLM_TRUSTED_HOSTS requires exact public FQDNs.`);
    }
    if (!seen.has(h)) { seen.add(h); hosts.push(h); }
  }
  return hosts;
}

export async function assertResolvedEndpointNotPrivate(parsedUrl: URL, lookupFn?: DnsLookupFn, signal?: AbortSignal): Promise<string> {
  const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost || isBlockedHostname(bareHost) || looksLikeObfuscatedIp(bareHost)) {
    cfgErr(`Security error [SSRF_HOST_BLOCKED]: endpoint host is prohibited.`);
  }
  const literalVer = isIP(bareHost);
  if (literalVer === 4 && isBlockedIpv4(bareHost)) cfgErr(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/metadata IPv4 is prohibited.`);
  if (literalVer === 6 && isBlockedIpv6(bareHost)) cfgErr(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/link-local IPv6 is prohibited.`);
  if (literalVer !== 0) return bareHost;

  let records: ReadonlyArray<{ readonly address: string; readonly family?: number }>;
  let interrupt: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    const lookup = lookupFn ? lookupFn(bareHost) : dnsLookup(bareHost, { all: true, verbatim: true });
    // OS lookups cannot be cancelled. Stop waiting and never dispatch after the deadline.
    records = signal ? await Promise.race([lookup, new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener('abort', interrupt, { once: true });
      if (signal.aborted) interrupt();
    })]) : await lookup;
    signal?.throwIfAborted();
  } catch (err) {
    signal?.throwIfAborted();
    throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `DNS lookup failed for provider host`, { retryable: true });
  } finally {
    if (interrupt) signal?.removeEventListener('abort', interrupt);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `DNS lookup returned zero addresses for provider host.`, { retryable: true });
  }
  for (const rec of records) {
    const addr = String(rec?.address ?? '').trim().toLowerCase();
    const ver = isIP(addr);
    if (ver === 4 && isBlockedIpv4(addr)) cfgErr(`Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host resolved to prohibited IPv4 address "${addr}".`);
    if (ver === 6 && isBlockedIpv6(addr)) cfgErr(`Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host resolved to prohibited IPv6 address "${addr}".`);
    if (ver === 0) cfgErr(`Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host resolved to invalid IP address "${addr}".`);
  }
  return records[0].address.trim();
}

export function validateStrictLlmEndpoint(endpointUrl: string, options?: LlmEndpointValidationOptions): URL {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    cfgErr('Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is strictly forbidden for LLM requests.');
  }
  if (typeof endpointUrl !== 'string' || !endpointUrl.trim() || endpointUrl.includes('\0')) {
    cfgErr('Provider endpoint URL must be a non-empty string.');
  }
  let parsed: URL;
  try { parsed = new URL(endpointUrl.trim()); } catch { cfgErr(`Malformed provider endpoint URL`); }
  if (/[?#]/.test(endpointUrl)) {
    cfgErr('LLM endpoint must be a base URL without a query or fragment.');
  }
  if (parsed!.username || parsed!.password) {
    cfgErr('Security error [ENDPOINT_CREDENTIALS_FORBIDDEN]: embedded credentials in provider endpoint URL are forbidden.');
  }
  if (parsed!.protocol !== 'https:' && !(parsed!.protocol === 'http:' && options?.allowInsecureHttp === true)) {
    cfgErr(`Security error [HTTPS_REQUIRED]: provider endpoint must use https:// (received ${parsed!.protocol}).`);
  }
  const bareHost = parsed!.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost) cfgErr('Provider endpoint hostname is empty.');
  if (isBlockedHostname(bareHost)) cfgErr(`Security error [SSRF_HOST_BLOCKED]: endpoint host is prohibited.`);
  if (looksLikeObfuscatedIp(bareHost)) cfgErr(`Security error [SSRF_IP_OBFUSCATION_BLOCKED]: obfuscated IP host is prohibited.`);
  const ipVer = isIP(bareHost);
  if (ipVer === 4 && isBlockedIpv4(bareHost)) cfgErr(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/metadata IPv4 is prohibited.`);
  if (ipVer === 6 && isBlockedIpv6(bareHost)) cfgErr(`Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/link-local IPv6 is prohibited.`);

  if (!TRUSTED_BUILTIN_OPENAI_COMPAT_HOSTS.has(bareHost)) {
    const trusted = options?.allowCustomEndpoint === true && Array.isArray(options.trustedCustomHosts) && ipVer === 0 && SAFE_TRUSTED_HOST_RE.test(bareHost)
      ? new Set(options.trustedCustomHosts.map((h) => (typeof h === 'string' ? h.trim().toLowerCase() : '')).filter((h) => Boolean(h) && !h.includes('*') && SAFE_TRUSTED_HOST_RE.test(h) && !isBlockedHostname(h)))
      : null;
    if (!trusted?.has(bareHost)) {
      cfgErr(`Security error [CUSTOM_ENDPOINT_DISABLED]: custom LLM endpoint host is not in built-in official HTTPS hosts or explicit operator OHMWATCH_LLM_TRUSTED_HOSTS allowlist.`);
    }
  }
  return parsed!;
}

export function validateModelId(model: string): string {
  if (typeof model !== 'string' || !SAFE_MODEL_ID_RE.test(model.trim())) {
    cfgErr(`Invalid LLM model ID "${String(model ?? '')}". Expected safe alphanumeric identifier.`);
  }
  return model.trim();
}

const BUDGET_BOUNDS: ReadonlyArray<readonly [keyof LlmRequestBudget, number, number]> = [
  ['maxInputBytes', 256, 64 * 1024],
  ['maxOutputBytes', 128, 256 * 1024],
  ['maxInputTokens', 64, 32768],
  ['maxOutputTokens', 16, HARD_MAX_LLM_OUTPUT_TOKENS],
  ['maxRequestsPerRun', 1, HARD_MAX_LLM_REQUESTS_PER_RUN],
  ['timeoutMs', 100, HARD_MAX_LLM_TIMEOUT_MS],
  ['totalReviewMs', 100, 600_000],
  ['maxRetries', 0, HARD_MAX_LLM_RETRIES],
];

export function normalizeLlmBudget(partial?: Partial<LlmRequestBudget>): LlmRequestBudget {
  const b: LlmRequestBudget = { ...DEFAULT_LLM_REQUEST_BUDGET, ...partial };
  for (const [k, min, max] of BUDGET_BOUNDS) {
    const value = b[k];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid ${k} (${b[k]}).`);
    }
  }
  if (b.maxRetryOutputTokens !== undefined && (!Number.isInteger(b.maxRetryOutputTokens) ||
      b.maxRetryOutputTokens < b.maxOutputTokens || b.maxRetryOutputTokens > HARD_MAX_LLM_OUTPUT_TOKENS)) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxRetryOutputTokens (${b.maxRetryOutputTokens}).`);
  }
  return Object.freeze(b);
}

export type NativeProtocol = 'anthropic' | 'gemini' | 'azure' | 'openai-responses';

export function nativeProtocol(id?: string): NativeProtocol | undefined {
  switch (id?.trim().toLowerCase()) {
    case 'openai-responses': return 'openai-responses';
    case 'anthropic': case 'claude': return 'anthropic';
    case 'google': case 'gemini': return 'gemini';
    case 'azure': case 'azure-openai': case 'azure_openai': return 'azure';
  }
}

export const nativeDefaults = {
  'openai-responses': { endpoint: 'https://api.openai.com/v1', model: 'gpt-5', key: 'OPENAI_API_KEY' },
  anthropic: { endpoint: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514', key: 'ANTHROPIC_API_KEY' },
  gemini: { endpoint: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', key: 'GEMINI_API_KEY' },
  azure: { endpoint: '', model: '', key: 'AZURE_OPENAI_API_KEY' },
} as const;

export function nativeBase(protocol: NativeProtocol, endpoint: string, options?: LlmEndpointValidationOptions): string {
  const base = endpoint.trim().replace(/\/$/, '');
  if (protocol !== 'azure' && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0') {
    const root = base.replace(protocol === 'gemini' ? /\/(?:v1beta|v1)$/ : /\/v1$/, '');
    if (root === new URL(nativeDefaults[protocol].endpoint).origin) return nativeDefaults[protocol].endpoint;
    if (options?.allowCustomEndpoint && options.trustedCustomHosts?.length) {
      const url = validateStrictLlmEndpoint(base, options);
      if (options.trustedCustomHosts.includes(url.hostname) && !url.port && root === url.origin)
        return root + (protocol === 'gemini' ? '/v1beta' : '/v1');
    }
  }
  if (protocol === 'azure' && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
      /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:openai|cognitiveservices)\.azure\.com$/i.test(base)) return base;
  cfgErr('Native LLM requires a trusted HTTPS endpoint and TLS verification.');
}

export interface OpenAiCompatibleProviderConfig {
  readonly deploymentModel?: string;
  readonly native?: NativeProtocol;
  readonly reasoningEffort?: string;
  readonly thinkingBudget?: number;
  readonly includeThoughts?: boolean;
  readonly apiVersion?: string;
  readonly providerId: string;
  readonly endpoint: string;
  readonly model: string;
  readonly apiKey: string;
  readonly apiKeySourceEnv?: string;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputBytes?: number;
  readonly enableWebSearch?: boolean;
  readonly allowCustomEndpoint?: boolean;
  readonly trustedCustomHosts?: ReadonlyArray<string>;
}

// Keep routes and reasoning settings distinct without putting relay addresses into cache metadata.
export function providerCacheKey(config: OpenAiCompatibleProviderConfig) {
  return createHash('sha256').update(JSON.stringify([config.endpoint, config.deploymentModel, config.native, config.reasoningEffort,
    config.thinkingBudget, config.includeThoughts, config.apiVersion, LLM_API_PROTOCOL_VERSION,
    config.providerId, config.model, config.timeoutMs, config.maxOutputTokens, config.maxOutputBytes, config.enableWebSearch])).digest('hex');
}

const localPorts = LOCAL_VENDOR_PORTS;

// Compare before URL parsing so normalization cannot turn alternate hosts or paths into approved ones.
export function localModelEndpoint(provider: string, endpoint?: string): string | undefined {
  const port = localPorts.get(provider);
  if (!port) return undefined;
  const base = `http://127.0.0.1:${port}/v1`;
  if (endpoint !== undefined && endpoint !== base && endpoint !== `http://localhost:${port}/v1`) {
    cfgErr('Local model requires its fixed HTTP loopback endpoint.');
  }
  return base;
}

export function resolveLlmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiCompatibleProviderConfig {
  const include = env.OHMWATCH_LLM_INCLUDE_THOUGHTS;
  if (include !== undefined && !['true', 'false'].includes(include)) cfgErr('Invalid includeThoughts.');
  const reasoning = {
    deploymentModel: env.OHMWATCH_LLM_DEPLOYMENT_MODEL ? validateModelId(env.OHMWATCH_LLM_DEPLOYMENT_MODEL) : undefined,
    reasoningEffort: env.OHMWATCH_LLM_REASONING_EFFORT,
    thinkingBudget: env.OHMWATCH_LLM_THINKING_BUDGET === undefined ? undefined : Number(env.OHMWATCH_LLM_THINKING_BUDGET),
    includeThoughts: include === undefined ? undefined : include === 'true',
  };
  let presetKey = (env.OHMWATCH_LLM_PROVIDER ?? '').trim().toLowerCase();
  if (!presetKey) {
    presetKey = Object.entries(OPENAI_COMPATIBLE_VENDOR_PRESETS).find(([, p]) => env[p.apiKeyEnv]?.trim())?.[0] ?? 'openai-compatible';
  } else {
    const resolved = getVendorPreset(presetKey);
    if (resolved) presetKey = resolved.id;
  }
  const local = localModelEndpoint(presetKey, env.OHMWATCH_LLM_ENDPOINT || undefined);
  if (local) {
    return { ...reasoning, providerId: `openai-compatible:${presetKey}`, endpoint: local,
      model: validateModelId(env.OHMWATCH_LLM_MODEL ?? ''), apiKey: '' };
  }
  const preset = OPENAI_COMPATIBLE_VENDOR_PRESETS[presetKey];
  const native = nativeProtocol(presetKey);
  if (native) {
    const defaults = nativeDefaults[native];
    const azure = native === 'azure';
    const trustedCustomHosts = parseTrustedCustomHosts(env.OHMWATCH_LLM_TRUSTED_HOSTS);
    const endpoint = nativeBase(native, env.OHMWATCH_LLM_ENDPOINT?.trim() || (azure && env.AZURE_OPENAI_ENDPOINT) || defaults.endpoint,
      { allowCustomEndpoint: true, trustedCustomHosts });
    const custom = !azure && endpoint !== defaults.endpoint;
    if (custom && !env.OHMWATCH_LLM_API_KEY?.trim()) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Explicit custom API key required.');
    const model = env.OHMWATCH_LLM_MODEL?.trim() || (azure && env.AZURE_OPENAI_DEPLOYMENT) || defaults.model;
    const apiKeySourceEnv = ['OHMWATCH_LLM_API_KEY', defaults.key, ...(native === 'gemini' ? ['GOOGLE_GENERATIVE_AI_API_KEY'] : [])]
      .find(key => env[key]?.trim());
    if (!apiKeySourceEnv) throw new LlmGatewayError('LLM_AUTH_FAILED', 'Missing native LLM API key.');
    return { ...reasoning, native, ...(custom && { allowCustomEndpoint: true, trustedCustomHosts }),
      providerId: custom ? native + ':custom' : native, endpoint, model, apiKeySourceEnv, apiKey: env[apiKeySourceEnv]!.trim(),
      ...(azure && { apiVersion: env.AZURE_OPENAI_API_VERSION || env.OPENAI_API_VERSION || '2024-10-21' }) };
  }

  const customEndpoint = (env.OHMWATCH_LLM_ENDPOINT ?? '').trim();
  let endpoint = preset?.baseUrl || '';
  let allowCustomEndpoint = false;
  let trustedCustomHosts: string[] | undefined;

  if (customEndpoint) {
    const parsedTrusted = parseTrustedCustomHosts((env.OHMWATCH_LLM_TRUSTED_HOSTS ?? '').trim());
    if (parsedTrusted.length > 0) {
      validateStrictLlmEndpoint(customEndpoint, { allowCustomEndpoint: true, trustedCustomHosts: parsedTrusted });
      allowCustomEndpoint = true;
      trustedCustomHosts = parsedTrusted;
    } else {
      validateStrictLlmEndpoint(customEndpoint);
    }
    endpoint = customEndpoint;
  } else if (env.OHMWATCH_LLM_ALLOW_CUSTOM_ENDPOINT === 'true') {
    cfgErr('Security error [CUSTOM_ENDPOINT_DISABLED]: OHMWATCH_LLM_ALLOW_CUSTOM_ENDPOINT alone is disabled; set both OHMWATCH_LLM_ENDPOINT and exact hostname allowlist OHMWATCH_LLM_TRUSTED_HOSTS.');
  }

  if (!endpoint) {
    cfgErr(`Missing LLM API endpoint: set OHMWATCH_LLM_PROVIDER to a built-in HTTPS provider (${Object.keys(OPENAI_COMPATIBLE_VENDOR_PRESETS).join(', ')}) or configure OHMWATCH_LLM_ENDPOINT with OHMWATCH_LLM_TRUSTED_HOSTS.`);
  }

  const model = validateModelId((env.OHMWATCH_LLM_MODEL ?? '').trim() || preset?.defaultModel || '');
  let apiKey = (env.OHMWATCH_LLM_API_KEY ?? '').trim();
  let apiKeySourceEnv = apiKey ? 'OHMWATCH_LLM_API_KEY' : '';
  // Explicit provider selections (including UI requests) are bound to their origin.
  // Preserve the legacy, provider-less CLI configuration for a single operator-trusted relay.
  const target = new URL(endpoint);
  const trustedRelay = !env.OHMWATCH_LLM_PROVIDER?.trim() && !target.port &&
    trustedCustomHosts?.includes(target.hostname) && !TRUSTED_BUILTIN_OPENAI_COMPAT_HOSTS.has(target.hostname) &&
    Object.values(OPENAI_COMPATIBLE_VENDOR_PRESETS).filter(p => env[p.apiKeyEnv]?.trim()).length === 1;
  if (!apiKey && preset?.apiKeyEnv && (target.origin === new URL(preset.baseUrl).origin || trustedRelay)) {
    apiKey = (env[preset.apiKeyEnv] ?? '').trim();
    if (apiKey) apiKeySourceEnv = preset.apiKeyEnv;
  }
  if (!apiKey) {
    const expectedEnv = preset?.apiKeyEnv ? `OHMWATCH_LLM_API_KEY or ${preset.apiKeyEnv}` : 'OHMWATCH_LLM_API_KEY';
    throw new LlmGatewayError('LLM_AUTH_FAILED', `Missing LLM API key in runtime environment (${expectedEnv}).`, { retryable: false });
  }

  validateStrictLlmEndpoint(endpoint, { allowCustomEndpoint, trustedCustomHosts });
  const enableWebSearch = env.OHMWATCH_LLM_ENABLE_WEB_SEARCH === 'true' || env.OHMWATCH_LLM_ENABLE_WEB_SEARCH === '1';
  return {
    ...reasoning,
    providerId: allowCustomEndpoint ? 'openai-compatible:custom' : preset ? `openai-compatible:${presetKey}` : 'openai-compatible:custom',
    endpoint, model, apiKey, apiKeySourceEnv,
    ...(enableWebSearch ? { enableWebSearch: true } : {}),
    ...(allowCustomEndpoint ? { allowCustomEndpoint: true, trustedCustomHosts } : {}),
  };
}
