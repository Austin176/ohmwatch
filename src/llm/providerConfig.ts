// SPDX-License-Identifier: AGPL-3.0-only
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { LlmGatewayError } from './providerErrors.ts';

export const OPENAI_COMPATIBLE_VENDOR_PRESETS: Readonly<
  Record<string, { readonly vendor: string; readonly baseUrl: string; readonly defaultModel: string; readonly apiKeyEnv: string }>
> = Object.freeze({
  qwen: {
    vendor: 'Alibaba-Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
  },
  deepseek: {
    vendor: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  openai: {
    vendor: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  moonshot: {
    vendor: 'Moonshot-Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    apiKeyEnv: 'MOONSHOT_API_KEY',
  },
  zhipu: {
    vendor: 'Zhipu-GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    apiKeyEnv: 'ZHIPU_API_KEY',
  },
});

/**
 * Phase 4.3.1 Controlled LLM Gateway budget constants.
 * All byte budgets use actual UTF-8 byte lengths (`Buffer.byteLength(..., 'utf8')`)
 * and stay strictly within OhmWatch's 512 KiB `MAX_CONTEXT_BYTES`.
 */
export const MAX_LLM_INPUT_BYTES = 32 * 1024; // 32 KiB UTF-8
export const MAX_LLM_OUTPUT_BYTES = 64 * 1024; // 64 KiB UTF-8
export const MAX_LLM_INPUT_TOKENS = 8192;
export const MAX_LLM_OUTPUT_TOKENS = 1024;
export const HARD_MAX_LLM_OUTPUT_TOKENS = 4096;
export const MAX_LLM_REQUESTS_PER_RUN = 1;
export const HARD_MAX_LLM_REQUESTS_PER_RUN = 3;
export const MAX_LLM_TIMEOUT_MS = 30_000; // 30s per request
export const HARD_MAX_LLM_TIMEOUT_MS = 90_000;
export const MAX_LLM_TOTAL_REVIEW_MS = 60_000; // 60s total gateway budget
export const MAX_LLM_RETRIES = 1;
export const HARD_MAX_LLM_RETRIES = 2;

export const LLM_API_PROTOCOL_VERSION = 'openai-chat-completions-v1' as const;

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_TRUSTED_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>;

const TRUSTED_BUILTIN_OPENAI_COMPAT_HOSTS: ReadonlySet<string> = new Set(
  Object.values(OPENAI_COMPATIBLE_VENDOR_PRESETS)
    .filter((p) => p.baseUrl.startsWith('https://'))
    .map((p) => new URL(p.baseUrl).hostname.toLowerCase()),
);

export interface LlmRequestBudget {
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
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
  /** Explicitly trust a custom HTTPS endpoint outside built-in vendor hosts (must come from trusted runtime config, NEVER project files). */
  readonly allowCustomEndpoint?: boolean;
  /** Explicit allowlist of trusted custom hostnames. */
  readonly trustedCustomHosts?: ReadonlyArray<string>;
  /** Strictly false by default; plaintext http:// is rejected. */
  readonly allowInsecureHttp?: boolean;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT + Alibaba metadata 100.100.100.200
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7 ULA
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (host.startsWith('ff')) return true; // multicast
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
    return true;
  }
  return false;
}

function looksLikeObfuscatedIp(host: string): boolean {
  // Single integer IP (e.g. 2130706433), hex IP (0x7f000001), or octal dotted quad (0177.0.0.1)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^0\d+\./.test(host) || /\.0\d+/.test(host)) return true;
  return false;
}

const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function isBlockedHostname(bareHost: string): boolean {
  return (
    BLOCKED_HOSTNAMES.has(bareHost) ||
    bareHost.endsWith('.localhost') ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal')
  );
}

/**
 * Parses comma-separated trusted custom hostnames from operator runtime env (`OHMWATCH_LLM_TRUSTED_HOSTS`).
 * Strictly accepts exact public FQDN hostnames only (rejects wildcards, schemes, paths, ports, IP literals, and internal hosts).
 */
export function parseTrustedCustomHosts(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const h = part.trim().toLowerCase();
    if (!h) continue;
    if (
      h.includes('*') ||
      h.includes('/') ||
      h.includes(':') ||
      h.includes('@') ||
      /\s/.test(h) ||
      isIP(h) !== 0 ||
      looksLikeObfuscatedIp(h) ||
      isBlockedHostname(h) ||
      !SAFE_TRUSTED_HOST_RE.test(h)
    ) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [INVALID_TRUSTED_HOST]: "${part.trim()}" is not a valid exact public FQDN for OHMWATCH_LLM_TRUSTED_HOSTS.`,
        { retryable: false },
      );
    }
    if (!seen.has(h)) {
      seen.add(h);
      hosts.push(h);
    }
  }
  return hosts;
}

/**
 * Pre-flight DNS SSRF guard: resolves the endpoint hostname and rejects any private,
 * loopback, CGNAT, link-local, ULA, multicast, or cloud-metadata IPv4/IPv6 address.
 */
export async function assertResolvedEndpointNotPrivate(
  parsedUrl: URL,
  lookupFn?: DnsLookupFn,
): Promise<void> {
  const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost || isBlockedHostname(bareHost) || looksLikeObfuscatedIp(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_HOST_BLOCKED]: endpoint host "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }
  const literalVer = isIP(bareHost);
  if (literalVer === 4 && isBlockedIpv4(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/metadata IPv4 "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }
  if (literalVer === 6 && isBlockedIpv6(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/link-local IPv6 "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }
  if (literalVer !== 0) return;

  let records: ReadonlyArray<{ readonly address: string; readonly family?: number }>;
  try {
    records = lookupFn
      ? await lookupFn(bareHost)
      : await dnsLookup(bareHost, { all: true, verbatim: true });
  } catch (err) {
    throw new LlmGatewayError(
      'LLM_PROVIDER_UNAVAILABLE',
      `DNS lookup failed for provider host "${bareHost}": ${err instanceof Error ? err.message : String(err)}`,
      { retryable: true },
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new LlmGatewayError(
      'LLM_PROVIDER_UNAVAILABLE',
      `DNS lookup returned zero addresses for provider host "${bareHost}".`,
      { retryable: true },
    );
  }

  for (const rec of records) {
    const addr = String(rec?.address ?? '').trim().toLowerCase();
    const ver = isIP(addr);
    if (ver === 4 && isBlockedIpv4(addr)) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host "${bareHost}" resolved to prohibited IPv4 address "${addr}".`,
        { retryable: false },
      );
    }
    if (ver === 6 && isBlockedIpv6(addr)) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host "${bareHost}" resolved to prohibited IPv6 address "${addr}".`,
        { retryable: false },
      );
    }
    if (ver === 0) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [SSRF_DNS_PRIVATE_IP_BLOCKED]: host "${bareHost}" resolved to invalid IP address "${addr}".`,
        { retryable: false },
      );
    }
  }
}

/**
 * Strictly validates an LLM provider API endpoint against:
 * - Non-HTTPS schemes (plaintext HTTP rejected by default)
 * - Embedded credentials (`user:pass@host`)
 * - SSRF targets (loopback, RFC1918 private networks, CGNAT/Alibaba metadata, AWS/GCP link-local metadata, IPv6 ULA/link-local/mapped, obfuscated IPs)
 * - Untrusted arbitrary endpoints unless explicitly trusted in runtime configuration
 * - Disabled TLS certificate verification (`NODE_TLS_REJECT_UNAUTHORIZED=0`)
 */
export function validateStrictLlmEndpoint(
  endpointUrl: string,
  options?: LlmEndpointValidationOptions,
): URL {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is strictly forbidden for LLM requests.',
      { retryable: false },
    );
  }

  if (typeof endpointUrl !== 'string' || !endpointUrl.trim() || endpointUrl.includes('\0')) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Provider endpoint URL must be a non-empty string.', {
      retryable: false,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Malformed provider endpoint URL: ${endpointUrl}`, {
      retryable: false,
    });
  }

  if (parsed.username || parsed.password) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Security error [ENDPOINT_CREDENTIALS_FORBIDDEN]: embedded credentials in provider endpoint URL are forbidden.',
      { retryable: false },
    );
  }

  if (parsed.protocol !== 'https:') {
    if (!(parsed.protocol === 'http:' && options?.allowInsecureHttp === true)) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [HTTPS_REQUIRED]: provider endpoint must use https:// (received ${parsed.protocol}).`,
        { retryable: false },
      );
    }
  }

  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Provider endpoint hostname is empty.', {
      retryable: false,
    });
  }

  if (isBlockedHostname(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_HOST_BLOCKED]: endpoint host "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }

  if (looksLikeObfuscatedIp(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_IP_OBFUSCATION_BLOCKED]: obfuscated IP host "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }

  const ipVer = isIP(bareHost);
  if (ipVer === 4 && isBlockedIpv4(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/metadata IPv4 "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }
  if (ipVer === 6 && isBlockedIpv6(bareHost)) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Security error [SSRF_PRIVATE_IP_BLOCKED]: private/loopback/link-local IPv6 "${bareHost}" is prohibited.`,
      { retryable: false },
    );
  }

  const isBuiltinHost = TRUSTED_BUILTIN_OPENAI_COMPAT_HOSTS.has(bareHost);
  if (!isBuiltinHost) {
    let explicitlyTrusted = false;
    if (
      options?.allowCustomEndpoint === true &&
      Array.isArray(options.trustedCustomHosts) &&
      options.trustedCustomHosts.length > 0 &&
      ipVer === 0 &&
      SAFE_TRUSTED_HOST_RE.test(bareHost)
    ) {
      const normalizedTrusted = new Set(
        options.trustedCustomHosts
          .map((h) => (typeof h === 'string' ? h.trim().toLowerCase() : ''))
          .filter((h) => Boolean(h) && !h.includes('*') && SAFE_TRUSTED_HOST_RE.test(h) && !isBlockedHostname(h)),
      );
      explicitlyTrusted = normalizedTrusted.has(bareHost);
    }
    if (!explicitlyTrusted) {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        `Security error [CUSTOM_ENDPOINT_DISABLED]: custom LLM endpoint host "${bareHost}" is not in built-in official HTTPS hosts or explicit operator OHMWATCH_LLM_TRUSTED_HOSTS allowlist.`,
        { retryable: false },
      );
    }
  }

  return parsed;
}

export function validateModelId(model: string): string {
  if (typeof model !== 'string' || !SAFE_MODEL_ID_RE.test(model.trim())) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Invalid LLM model ID "${String(model ?? '')}". Expected safe alphanumeric identifier.`,
      { retryable: false },
    );
  }
  return model.trim();
}

export function normalizeLlmBudget(partial?: Partial<LlmRequestBudget>): LlmRequestBudget {
  const b: LlmRequestBudget = {
    maxInputBytes: partial?.maxInputBytes ?? DEFAULT_LLM_REQUEST_BUDGET.maxInputBytes,
    maxOutputBytes: partial?.maxOutputBytes ?? DEFAULT_LLM_REQUEST_BUDGET.maxOutputBytes,
    maxInputTokens: partial?.maxInputTokens ?? DEFAULT_LLM_REQUEST_BUDGET.maxInputTokens,
    maxOutputTokens: partial?.maxOutputTokens ?? DEFAULT_LLM_REQUEST_BUDGET.maxOutputTokens,
    maxRequestsPerRun: partial?.maxRequestsPerRun ?? DEFAULT_LLM_REQUEST_BUDGET.maxRequestsPerRun,
    timeoutMs: partial?.timeoutMs ?? DEFAULT_LLM_REQUEST_BUDGET.timeoutMs,
    totalReviewMs: partial?.totalReviewMs ?? DEFAULT_LLM_REQUEST_BUDGET.totalReviewMs,
    maxRetries: partial?.maxRetries ?? DEFAULT_LLM_REQUEST_BUDGET.maxRetries,
  };

  if (!Number.isInteger(b.maxInputBytes) || b.maxInputBytes < 256 || b.maxInputBytes > 64 * 1024) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxInputBytes (${b.maxInputBytes}).`);
  }
  if (!Number.isInteger(b.maxOutputBytes) || b.maxOutputBytes < 128 || b.maxOutputBytes > 256 * 1024) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxOutputBytes (${b.maxOutputBytes}).`);
  }
  if (!Number.isInteger(b.maxInputTokens) || b.maxInputTokens < 64 || b.maxInputTokens > 32768) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxInputTokens (${b.maxInputTokens}).`);
  }
  if (!Number.isInteger(b.maxOutputTokens) || b.maxOutputTokens < 16 || b.maxOutputTokens > HARD_MAX_LLM_OUTPUT_TOKENS) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxOutputTokens (${b.maxOutputTokens}).`);
  }
  if (!Number.isInteger(b.maxRequestsPerRun) || b.maxRequestsPerRun < 1 || b.maxRequestsPerRun > HARD_MAX_LLM_REQUESTS_PER_RUN) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxRequestsPerRun (${b.maxRequestsPerRun}).`);
  }
  if (!Number.isInteger(b.timeoutMs) || b.timeoutMs < 100 || b.timeoutMs > HARD_MAX_LLM_TIMEOUT_MS) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid timeoutMs (${b.timeoutMs}).`);
  }
  if (!Number.isInteger(b.totalReviewMs) || b.totalReviewMs < 100 || b.totalReviewMs > 180_000) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid totalReviewMs (${b.totalReviewMs}).`);
  }
  if (!Number.isInteger(b.maxRetries) || b.maxRetries < 0 || b.maxRetries > HARD_MAX_LLM_RETRIES) {
    throw new LlmGatewayError('LLM_CONFIG_INVALID', `Invalid maxRetries (${b.maxRetries}).`);
  }

  return Object.freeze(b);
}

export interface OpenAiCompatibleProviderConfig {
  readonly providerId: string;
  readonly endpoint: string;
  readonly model: string;
  /** Runtime API key (must come strictly from runtime env or OS secret store, NEVER from project files or CLI args). */
  readonly apiKey: string;
  readonly apiKeySourceEnv?: string;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputBytes?: number;
  readonly allowCustomEndpoint?: boolean;
  readonly trustedCustomHosts?: ReadonlyArray<string>;
}

/**
 * Resolves runtime LLM provider configuration strictly from process environment variables.
 * NEVER reads project files, datasheets, or CLI argument values for credentials or endpoints.
 *
 * Supported env vars:
 * - OHMWATCH_LLM_PROVIDER (e.g. "qwen", "deepseek", "openai", "moonshot", "zhipu", "openai-compatible")
 * - OHMWATCH_LLM_MODEL (model ID override)
 * - OHMWATCH_LLM_ENDPOINT (optional trusted custom HTTPS endpoint)
 * - OHMWATCH_LLM_API_KEY (primary credential; falls back to preset vendor env var like DASHSCOPE_API_KEY)
 */
export function resolveLlmConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OpenAiCompatibleProviderConfig {
  const rawProvider = (env.OHMWATCH_LLM_PROVIDER ?? '').trim().toLowerCase();

  // Pick preset: explicit OHMWATCH_LLM_PROVIDER, or auto-detect single configured OpenAI-compatible preset key
  let presetKey = rawProvider;
  if (!presetKey) {
    if (env.DASHSCOPE_API_KEY?.trim()) presetKey = 'qwen';
    else if (env.DEEPSEEK_API_KEY?.trim()) presetKey = 'deepseek';
    else if (env.OPENAI_API_KEY?.trim()) presetKey = 'openai';
    else if (env.MOONSHOT_API_KEY?.trim()) presetKey = 'moonshot';
    else if (env.ZHIPU_API_KEY?.trim()) presetKey = 'zhipu';
    else presetKey = 'openai-compatible';
  }

  const preset = OPENAI_COMPATIBLE_VENDOR_PRESETS[presetKey];
  if (!preset && (presetKey === 'anthropic' || presetKey === 'gemini' || presetKey === 'ollama')) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      `Phase 4.3.1 currently enables HTTPS OpenAI-compatible providers only (provider "${presetKey}" is not enabled in Phase 4.3.1).`,
      { retryable: false },
    );
  }

  const customEndpoint = (env.OHMWATCH_LLM_ENDPOINT ?? '').trim();
  const trustedHostsRaw = (env.OHMWATCH_LLM_TRUSTED_HOSTS ?? '').trim();
  let endpoint = preset?.baseUrl || '';
  let allowCustomEndpoint = false;
  let trustedCustomHosts: string[] | undefined;

  if (customEndpoint) {
    const parsedTrustedHosts = parseTrustedCustomHosts(trustedHostsRaw);
    if (parsedTrustedHosts.length > 0) {
      validateStrictLlmEndpoint(customEndpoint, {
        allowCustomEndpoint: true,
        trustedCustomHosts: parsedTrustedHosts,
      });
      endpoint = customEndpoint;
      allowCustomEndpoint = true;
      trustedCustomHosts = parsedTrustedHosts;
    } else {
      // Allow built-in official HTTPS endpoint overrides even without OHMWATCH_LLM_TRUSTED_HOSTS,
      // but reject any non-builtin domain fail-closed with CUSTOM_ENDPOINT_DISABLED.
      validateStrictLlmEndpoint(customEndpoint);
      endpoint = customEndpoint;
    }
  } else if (env.OHMWATCH_LLM_ALLOW_CUSTOM_ENDPOINT === 'true') {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Security error [CUSTOM_ENDPOINT_DISABLED]: OHMWATCH_LLM_ALLOW_CUSTOM_ENDPOINT alone is disabled; set both OHMWATCH_LLM_ENDPOINT and exact hostname allowlist OHMWATCH_LLM_TRUSTED_HOSTS.',
      { retryable: false },
    );
  }

  if (!endpoint) {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Missing LLM API endpoint: set OHMWATCH_LLM_PROVIDER to a built-in HTTPS provider (qwen, deepseek, openai, moonshot, zhipu) or configure OHMWATCH_LLM_ENDPOINT with OHMWATCH_LLM_TRUSTED_HOSTS.',
      { retryable: false },
    );
  }

  const model = (env.OHMWATCH_LLM_MODEL ?? '').trim() || preset?.defaultModel || '';
  validateModelId(model);

  let apiKey = (env.OHMWATCH_LLM_API_KEY ?? '').trim();
  let apiKeySourceEnv = apiKey ? 'OHMWATCH_LLM_API_KEY' : '';
  if (!apiKey && preset?.apiKeyEnv) {
    apiKey = (env[preset.apiKeyEnv] ?? '').trim();
    if (apiKey) apiKeySourceEnv = preset.apiKeyEnv;
  }

  if (!apiKey) {
    const expectedEnv = preset?.apiKeyEnv
      ? `OHMWATCH_LLM_API_KEY or ${preset.apiKeyEnv}`
      : 'OHMWATCH_LLM_API_KEY';
    throw new LlmGatewayError(
      'LLM_AUTH_FAILED',
      `Missing LLM API key in runtime environment (${expectedEnv}).`,
      { retryable: false },
    );
  }

  validateStrictLlmEndpoint(endpoint, { allowCustomEndpoint, trustedCustomHosts });

  return {
    providerId: allowCustomEndpoint
      ? `openai-compatible:custom:${new URL(endpoint).hostname.toLowerCase()}`
      : preset
        ? `openai-compatible:${presetKey}`
        : 'openai-compatible:custom',
    endpoint,
    model,
    apiKey,
    apiKeySourceEnv,
    ...(allowCustomEndpoint ? { allowCustomEndpoint: true, trustedCustomHosts } : {}),
  };
}
