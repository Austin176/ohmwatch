// SPDX-License-Identifier: AGPL-3.0-only
import {
  localModelEndpoint,
  nativeBase,
  nativeProtocol,
  validateStrictLlmEndpoint,
  type DnsLookupFn,
  type NativeProtocol,
} from './providerConfig.ts';
import {
  CIRCUIT_BREAKER_HTTP_STATUSES,
  LlmCircuitBreaker,
  LlmGatewayError,
  redactLlmSecrets,
  type LlmGatewayErrorCode,
} from './providerErrors.ts';
import { fetchNativeModelsBody } from './providers/native.ts';
import { fetchOpenAiCompatibleModelsBody } from './providers/openaiCompatibleProvider.ts';
import { getVendorPreset } from './vendorRegistry.ts';

export const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 15_000;
export const MAX_MODEL_DISCOVERY_TIMEOUT_MS = 60_000;
export const DEFAULT_MODEL_DISCOVERY_MAX_BYTES = 512 * 1024;
export const MAX_MODEL_DISCOVERY_MAX_BYTES = 1024 * 1024;
const MAX_DISCOVERED_MODELS = 500;

export interface ListModelsOptions {
  readonly providerId?: string;
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly allowCustomEndpoint?: boolean;
  readonly trustedCustomHosts?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly abortSignal?: AbortSignal;
  readonly circuitBreaker?: LlmCircuitBreaker;
  readonly fetchFn?: typeof fetch;
  readonly dnsLookupFn?: DnsLookupFn;
}

export interface DiscoveredModelInfo {
  readonly id: string;
  readonly ownedBy?: string;
  readonly displayName?: string;
}

export interface ListModelsResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly endpoint: string;
  readonly models: readonly string[];
  readonly details: readonly DiscoveredModelInfo[];
  readonly latencyMs: number;
  readonly statusCode?: number;
  readonly errorCode?: LlmGatewayErrorCode;
  readonly error?: string;
  readonly guidance?: string;
  readonly circuitBreakerTripped?: boolean;
}

interface ResolvedDiscoveryTarget {
  readonly providerId: string;
  readonly protocol: 'openai-compatible' | Exclude<NativeProtocol, 'azure'>;
  readonly baseUrl: string;
  readonly url: URL;
  readonly local: boolean;
  readonly requiresKey: boolean;
}

function buildModelsUrl(baseHref: string): URL {
  const clean = baseHref.replace(/\/+$/, '');
  if (clean.endsWith('/models')) return new URL(clean);
  if (clean.endsWith('/chat/completions')) {
    return new URL(`${clean.slice(0, -'/chat/completions'.length)}/models`);
  }
  return new URL(`${clean}/models`);
}

export function resolveModelDiscoveryTarget(options: ListModelsOptions): ResolvedDiscoveryTarget {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new LlmGatewayError(
      'LLM_CONFIG_INVALID',
      'Security error [TLS_VERIFICATION_DISABLED]: NODE_TLS_REJECT_UNAUTHORIZED=0 is strictly forbidden for model discovery.',
      { retryable: false },
    );
  }

  const rawProvider = (options.providerId ?? '').trim().toLowerCase();
  const preset = getVendorPreset(rawProvider);
  const canonicalId = preset?.id ?? (rawProvider || 'custom');
  const explicitEndpoint = options.endpoint?.trim() || undefined;

  // Local loopback models (fixed port allowlist only)
  const localBase = localModelEndpoint(canonicalId, explicitEndpoint);
  if (localBase) {
    return {
      providerId: canonicalId,
      protocol: 'openai-compatible',
      baseUrl: localBase,
      url: buildModelsUrl(localBase),
      local: true,
      requiresKey: false,
    };
  }

  // Native cloud protocols
  const native = nativeProtocol(canonicalId);
  if (native) {
    if (native === 'azure') {
      throw new LlmGatewayError(
        'LLM_CONFIG_INVALID',
        'Azure OpenAI uses deployment names (AZURE_OPENAI_DEPLOYMENT) instead of a standard /models discovery endpoint.',
        { retryable: false, providerId: canonicalId },
      );
    }
    const base = nativeBase(native, explicitEndpoint || preset?.baseUrl || '', options);
    return {
      providerId: canonicalId,
      protocol: native,
      baseUrl: base,
      url: buildModelsUrl(base),
      local: false,
      requiresKey: true,
    };
  }

  // OpenAI-compatible HTTPS endpoints (built-in official hosts or explicit trustedCustomHosts)
  const rawBase = explicitEndpoint || preset?.baseUrl || '';
  const validated = validateStrictLlmEndpoint(rawBase, {
    allowCustomEndpoint: options.allowCustomEndpoint,
    trustedCustomHosts: options.trustedCustomHosts,
  });

  return {
    providerId: canonicalId,
    protocol: 'openai-compatible',
    baseUrl: validated.href,
    url: buildModelsUrl(validated.href),
    local: false,
    requiresKey: preset ? preset.requiresKey : Boolean(options.apiKey?.trim()),
  };
}

function extractDiscoveredModels(
  parsed: unknown,
  protocol: 'openai-compatible' | Exclude<NativeProtocol, 'azure'>,
  apiKey: string,
): DiscoveredModelInfo[] {
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
  const rawList = Array.isArray(obj?.data)
    ? obj.data
    : Array.isArray(obj?.models)
      ? obj.models
      : Array.isArray(parsed)
        ? parsed
        : null;

  if (!rawList) {
    throw new LlmGatewayError(
      'LLM_RESPONSE_INVALID',
      'Model discovery JSON payload is missing a valid "data" or "models" array.',
      { retryable: false, knownSecrets: [apiKey] },
    );
  }

  const secretNeedle = apiKey.trim();
  const seen = new Map<string, DiscoveredModelInfo>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === 'string'
      ? rec.id.trim()
      : typeof rec.name === 'string'
        ? rec.name.trim()
        : '';
    if (!rawId) continue;
    const normalizedId = protocol === 'gemini' && rawId.startsWith('models/')
      ? rawId.slice('models/'.length).trim()
      : rawId;
    if (!normalizedId || normalizedId.length > 160) continue;
    // Never echo API keys back inside discovered model lists
    if (secretNeedle.length >= 4 && normalizedId.includes(secretNeedle)) continue;
    if (/\bsk-[A-Za-z0-9_-]{8,}\b/.test(normalizedId) || /\bAIza[A-Za-z0-9_-]{16,}\b/.test(normalizedId)) continue;
    if (seen.has(normalizedId)) continue;

    const ownedBy = typeof rec.owned_by === 'string'
      ? redactLlmSecrets(rec.owned_by.trim(), [apiKey])
      : undefined;
    const displayNameRaw = typeof rec.display_name === 'string'
      ? rec.display_name.trim()
      : typeof rec.displayName === 'string'
        ? rec.displayName.trim()
        : undefined;
    const displayName = displayNameRaw ? redactLlmSecrets(displayNameRaw, [apiKey]) : undefined;

    seen.set(normalizedId, {
      id: normalizedId,
      ...(ownedBy ? { ownedBy } : {}),
      ...(displayName ? { displayName } : {}),
    });
    if (seen.size >= MAX_DISCOVERED_MODELS) break;
  }

  return Array.from(seen.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Zero-dependency model discovery routed exclusively through the authorized
 * LLM provider egress modules (openaiCompatibleProvider.ts / native.ts).
 * Enforces HTTPS/SSRF/redirect protection, 401/402/403/429 Chinese circuit-breaker
 * diagnostics, zero retries, and strict API key redaction.
 */
export async function listModels(options: ListModelsOptions): Promise<ListModelsResult> {
  const startedAt = Date.now();
  const apiKey = (options.apiKey ?? '').trim();
  const knownSecrets: ReadonlyArray<string | undefined> = [apiKey, ...(options.trustedCustomHosts ?? [])];
  const fallbackProviderId = (options.providerId ?? 'custom').trim().toLowerCase() || 'custom';

  const makeFailure = (
    providerId: string,
    endpoint: string,
    err: LlmGatewayError,
  ): ListModelsResult => ({
    ok: false,
    providerId,
    endpoint: redactLlmSecrets(endpoint, knownSecrets),
    models: [],
    details: [],
    latencyMs: Date.now() - startedAt,
    ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
    errorCode: err.code,
    error: redactLlmSecrets(err.message, knownSecrets),
    ...(err.guidance ? { guidance: redactLlmSecrets(err.guidance, knownSecrets) } : {}),
    ...(err.circuitBreakerTripped ? { circuitBreakerTripped: true } : {}),
  });

  if (options.circuitBreaker) {
    const blocked = options.circuitBreaker.checkBlocked();
    if (blocked.blocked) {
      return {
        ok: false,
        providerId: fallbackProviderId,
        endpoint: redactLlmSecrets(options.endpoint ?? '', knownSecrets),
        models: [],
        details: [],
        latencyMs: Date.now() - startedAt,
        statusCode: blocked.snapshot.statusCode,
        errorCode: blocked.snapshot.code ?? 'LLM_PROVIDER_UNAVAILABLE',
        error: redactLlmSecrets(blocked.snapshot.reason ?? 'AI 请求已触发熔断保护。', knownSecrets),
        guidance: blocked.snapshot.guidance ?? '请处理上述账户/权限/限流问题后重置熔断器再试。',
        circuitBreakerTripped: true,
      };
    }
  }

  let target: ResolvedDiscoveryTarget;
  try {
    target = resolveModelDiscoveryTarget(options);
  } catch (err) {
    const gwErr = err instanceof LlmGatewayError
      ? err
      : new LlmGatewayError('LLM_CONFIG_INVALID', err instanceof Error ? err.message : String(err), { retryable: false, knownSecrets });
    return makeFailure(fallbackProviderId, options.endpoint ?? '', gwErr);
  }

  if (target.requiresKey && !apiKey) {
    return makeFailure(
      target.providerId,
      target.url.href,
      new LlmGatewayError('LLM_AUTH_FAILED', `缺少 ${target.providerId} 的 API Key，无法拉取模型列表。`, {
        retryable: false,
        providerId: target.providerId,
        knownSecrets,
      }),
    );
  }
  if (/[\r\n\0]/.test(apiKey)) {
    return makeFailure(
      target.providerId,
      target.url.href,
      new LlmGatewayError('LLM_AUTH_FAILED', 'API Key 包含非法控制字符。', {
        retryable: false,
        providerId: target.providerId,
        knownSecrets,
      }),
    );
  }

  const timeoutMs = Math.min(
    MAX_MODEL_DISCOVERY_TIMEOUT_MS,
    Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS)),
  );
  const maxResponseBytes = Math.min(
    MAX_MODEL_DISCOVERY_MAX_BYTES,
    Math.max(1024, Math.floor(options.maxResponseBytes ?? DEFAULT_MODEL_DISCOVERY_MAX_BYTES)),
  );

  try {
    const fetched = target.protocol === 'openai-compatible'
      ? await fetchOpenAiCompatibleModelsBody({
          providerId: target.providerId,
          url: target.url,
          local: target.local,
          apiKey,
          timeoutMs,
          maxResponseBytes,
          abortSignal: options.abortSignal,
          fetchFn: options.fetchFn,
          dnsLookupFn: options.dnsLookupFn,
        })
      : await fetchNativeModelsBody({
          allowCustomEndpoint: options.allowCustomEndpoint, trustedCustomHosts: options.trustedCustomHosts,
          protocol: target.protocol,
          providerId: target.providerId,
          baseUrl: target.baseUrl,
          url: target.url,
          apiKey,
          timeoutMs,
          maxResponseBytes,
          abortSignal: options.abortSignal,
          fetchFn: options.fetchFn,
          dnsLookupFn: options.dnsLookupFn,
        });

    let parsed: unknown;
    try {
      parsed = JSON.parse(fetched.rawText);
    } catch {
      return makeFailure(
        target.providerId,
        target.url.href,
        new LlmGatewayError('LLM_RESPONSE_INVALID', '模型发现接口返回的不是有效 JSON，请核对 Base URL 是否包含版本路径（如 /v1）。', {
          retryable: false,
          statusCode: fetched.status,
          providerId: target.providerId,
          knownSecrets,
        }),
      );
    }

    const details = extractDiscoveredModels(parsed, target.protocol, apiKey);
    return {
      ok: true,
      providerId: target.providerId,
      endpoint: redactLlmSecrets(target.url.href, knownSecrets),
      models: details.map((d) => d.id),
      details,
      latencyMs: Date.now() - startedAt,
      statusCode: fetched.status,
    };
  } catch (err) {
    const gwErr = err instanceof LlmGatewayError
      ? err
      : new LlmGatewayError('LLM_PROVIDER_UNAVAILABLE', `模型发现失败：${err instanceof Error ? err.message : String(err)}`, {
          retryable: true,
          providerId: target.providerId,
          knownSecrets,
        });
    if (gwErr.statusCode !== undefined && CIRCUIT_BREAKER_HTTP_STATUSES.has(gwErr.statusCode)) {
      options.circuitBreaker?.trip(gwErr.statusCode, gwErr.retryAfterSec);
    }
    return makeFailure(target.providerId, target.url.href, gwErr);
  }
}
