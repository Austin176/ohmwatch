// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlledLLMGateway } from '../src/llm/controlledGateway.ts';
import { listModels } from '../src/llm/modelDiscovery.ts';
import {
  OPENAI_COMPATIBLE_VENDOR_PRESETS,
  resolveLlmConfigFromEnv,
  type NativeProtocol,
} from '../src/llm/providerConfig.ts';
import {
  LlmCircuitBreaker,
  LlmGatewayError,
  diagnoseHttpCircuitBreakerStatus,
  redactLlmSecrets,
} from '../src/llm/providerErrors.ts';
import { createLlmProviderFromEnv } from '../src/llm/providerFactory.ts';
import { OpenAiCompatibleLlmProvider } from '../src/llm/providers/openaiCompatibleProvider.ts';
import {
  BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS,
  LLM_VENDOR_PRESETS,
  getVendorPreset,
  listVendorPresets,
} from '../src/llm/vendorRegistry.ts';
import { WorkflowStore } from '../src/security/approval.ts';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34' }];

test('Vendor registry: aligns CN/global/local/custom presets with extension v1.3.0 and core env resolution', () => {
  const ids = LLM_VENDOR_PRESETS.map((p) => p.id);
  for (const required of [
    'deepseek',
    'qwen',
    'zhipu',
    'moonshot',
    'siliconflow',
    'openai',
    'openrouter',
    'anthropic',
    'gemini',
    'azure',
    'ollama',
    'lmstudio',
    'vllm',
    'custom',
  ]) {
    assert.ok(ids.includes(required), `Missing vendor preset "${required}"`);
  }

  assert.equal(getVendorPreset('kimi')?.id, 'moonshot');
  assert.equal(getVendorPreset('glm')?.id, 'zhipu');
  assert.equal(getVendorPreset('claude')?.id, 'anthropic');
  assert.equal(getVendorPreset('google')?.id, 'gemini');
  assert.equal(getVendorPreset('azure-openai')?.id, 'azure');
  assert.equal(listVendorPresets({ region: 'local' }).length, 3);
  assert.ok(BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS.has('api.siliconflow.cn'));
  assert.ok(BUILTIN_TRUSTED_OPENAI_COMPAT_HOSTS.has('openrouter.ai'));
  assert.equal(OPENAI_COMPATIBLE_VENDOR_PRESETS.deepseek.defaultModel, 'deepseek-flash');

  // SiliconFlow & OpenRouter resolve seamlessly via env
  const sf = resolveLlmConfigFromEnv({
    OHMWATCH_LLM_PROVIDER: 'siliconflow',
    SILICONFLOW_API_KEY: 'sk-sf-mock-secret-9999',
  });
  assert.equal(sf.providerId, 'openai-compatible:siliconflow');
  assert.equal(sf.endpoint, 'https://api.siliconflow.cn/v1');

  const or = resolveLlmConfigFromEnv({
    OHMWATCH_LLM_PROVIDER: 'openrouter',
    OPENROUTER_API_KEY: 'sk-or-mock-secret-9999',
  });
  assert.equal(or.providerId, 'openai-compatible:openrouter');
  assert.equal(or.endpoint, 'https://openrouter.ai/api/v1');
});

test('listModels: discovers models across OpenAI-compatible, local loopback, Anthropic, and Gemini with strict fetch flags', async () => {
  const secretKey = 'sk-discovery-secret-token-abcdef123456';

  // 1. OpenAI-compatible (DeepSeek) + secret-scrubbed model list
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const dsRes = await listModels({
    providerId: 'deepseek',
    apiKey: secretKey,
    dnsLookupFn: PUBLIC_DNS,
    fetchFn: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return Response.json({
        data: [
          { id: 'deepseek-reasoner', owned_by: 'deepseek' },
          { id: 'deepseek-chat', owned_by: `owner-${secretKey}` },
          { id: `leaked-${secretKey}` }, // must be stripped
          { id: 'deepseek-chat' }, // duplicate must be deduplicated
        ],
      });
    },
  });
  assert.equal(dsRes.ok, true);
  assert.deepEqual(dsRes.models, ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/models');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(JSON.stringify(dsRes).includes(secretKey), false, 'API key must NEVER appear in listModels result');

  // 2. Local Ollama (no key required, fixed 127.0.0.1:11434)
  const localRes = await listModels({
    providerId: 'ollama',
    fetchFn: async (input) => {
      assert.equal(String(input), 'http://127.0.0.1:11434/v1/models');
      return Response.json({ data: [{ id: 'qwen2.5:14b' }] });
    },
  });
  assert.equal(localRes.ok, true);
  assert.deepEqual(localRes.models, ['qwen2.5:14b']);

  // 3. Anthropic native discovery uses x-api-key + anthropic-version
  const anthRes = await listModels({
    providerId: 'claude',
    apiKey: 'sk-ant-secret-key-0001',
    dnsLookupFn: PUBLIC_DNS,
    fetchFn: async (input, init) => {
      assert.equal(String(input), 'https://api.anthropic.com/v1/models');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-api-key'), 'sk-ant-secret-key-0001');
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
      assert.equal(headers.has('authorization'), false);
      return Response.json({ data: [{ id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' }] });
    },
  });
  assert.equal(anthRes.ok, true);
  assert.deepEqual(anthRes.models, ['claude-sonnet-4-20250514']);

  // 4. Gemini native discovery uses x-goog-api-key header (never query param) and strips models/ prefix
  const gemKey = 'AIzaSyFakeKeyValue1234567890ABCDEF';
  const gemRes = await listModels({
    providerId: 'gemini',
    apiKey: gemKey,
    dnsLookupFn: PUBLIC_DNS,
    fetchFn: async (input, init) => {
      assert.equal(String(input), 'https://generativelanguage.googleapis.com/v1beta/models');
      assert.equal(String(input).includes(gemKey), false, 'Gemini key must NEVER be placed in URL query string');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-goog-api-key'), gemKey);
      return Response.json({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
        ],
      });
    },
  });
  assert.equal(gemRes.ok, true);
  assert.deepEqual(gemRes.models, ['gemini-2.5-flash', 'gemini-2.5-pro']);

  // 5. Azure explicitly explains deployment-based config
  const azRes = await listModels({ providerId: 'azure', apiKey: 'az-key-123456' });
  assert.equal(azRes.ok, false);
  assert.equal(azRes.errorCode, 'LLM_CONFIG_INVALID');
});

test('listModels security: blocks SSRF, private IPs, DNS rebinding, untrusted custom hosts, and 3xx redirects', async () => {
  let fetchCalled = 0;
  const neverFetch: typeof fetch = async () => {
    fetchCalled++;
    return Response.json({ data: [] });
  };

  // Private / metadata / loopback / obfuscated / HTTP / embedded-cred / untrusted URLs must be rejected BEFORE fetch
  const blockedEndpoints = [
    'http://api.deepseek.com/v1',
    'https://127.0.0.1/v1',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/v1',
    'https://192.168.1.10/v1',
    'https://[::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://2130706433/v1',
    'https://0x7f000001/v1',
    'https://localhost/v1',
    'https://metadata.google.internal/v1',
    'https://user:pass@api.deepseek.com/v1',
    'https://evil.example.com/v1',
  ];
  for (const endpoint of blockedEndpoints) {
    const res = await listModels({
      providerId: 'custom',
      endpoint,
      apiKey: 'sk-ssrf-test-secret-0001',
      fetchFn: neverFetch,
      dnsLookupFn: PUBLIC_DNS,
    });
    assert.equal(res.ok, false, `Expected endpoint "${endpoint}" to be blocked`);
    assert.equal(res.errorCode, 'LLM_CONFIG_INVALID', `Expected LLM_CONFIG_INVALID for "${endpoint}"`);
  }

  // Local provider port tampering must be blocked BEFORE fetch
  const badLocal = await listModels({
    providerId: 'ollama',
    endpoint: 'http://127.0.0.1:9999/v1',
    fetchFn: neverFetch,
  });
  assert.equal(badLocal.ok, false);
  assert.equal(badLocal.errorCode, 'LLM_CONFIG_INVALID');

  // DNS rebinding / mixed private+public answer must be blocked BEFORE fetch
  const dnsRebind = await listModels({
    providerId: 'custom',
    endpoint: 'https://llm.corp.example.com/v1',
    allowCustomEndpoint: true,
    trustedCustomHosts: ['llm.corp.example.com'],
    apiKey: 'sk-dns-rebind-key-123456',
    fetchFn: neverFetch,
    dnsLookupFn: async () => [{ address: '93.184.216.34' }, { address: '10.1.2.3' }],
  });
  assert.equal(dnsRebind.ok, false);
  assert.equal(dnsRebind.errorCode, 'LLM_CONFIG_INVALID');
  assert.match(dnsRebind.error ?? '', /SSRF_DNS_PRIVATE_IP_BLOCKED/);
  assert.equal(fetchCalled, 0, 'SSRF and DNS-rebinding checks must block BEFORE fetch is invoked');

  // 3xx redirect hijacking (301/302/307/308) must be rejected without following
  for (const status of [301, 302, 307, 308]) {
    const redirRes = await listModels({
      providerId: 'deepseek',
      apiKey: 'sk-redir-secret-123456',
      dnsLookupFn: PUBLIC_DNS,
      fetchFn: async () =>
        new Response(null, { status, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    });
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.errorCode, 'LLM_CONFIG_INVALID');
    assert.match(redirRes.error ?? '', /REDIRECT_REJECTED/);
  }
});

test('Unified 401/402/403/429 Chinese circuit-breaker diagnostics, zero retries on 401/402/403, and secret redaction', async () => {
  const secretKey = 'sk-super-sensitive-billing-key-987654321';

  // 1. listModels trips shared circuit breaker on 401 / 402 / 403 / 429 and never leaks key
  for (const [status, expectedCode, expectedZh] of [
    [401, 'LLM_AUTH_FAILED', /鉴权失败（HTTP 401）/],
    [402, 'LLM_PAYMENT_REQUIRED', /账户余额不足（HTTP 402）/],
    [403, 'LLM_AUTH_FAILED', /无访问权限（HTTP 403）/],
    [429, 'LLM_RATE_LIMITED', /触发限流或配额上限（HTTP 429）/],
  ] as const) {
    const breaker = new LlmCircuitBreaker();
    let fetchCount = 0;
    const res = await listModels({
      providerId: 'deepseek',
      apiKey: secretKey,
      circuitBreaker: breaker,
      dnsLookupFn: PUBLIC_DNS,
      fetchFn: async () => {
        fetchCount++;
        return new Response(
          `Rejected key=${secretKey} Bearer ${secretKey} ?key=${encodeURIComponent(secretKey)}`,
          { status, headers: status === 429 ? { 'Retry-After': '45' } : undefined },
        );
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, status);
    assert.equal(res.errorCode, expectedCode);
    assert.equal(res.circuitBreakerTripped, true);
    assert.match(res.error ?? '', expectedZh);
    assert.equal(fetchCount, 1, `listModels must execute zero retries on HTTP ${status}`);
    assert.equal(JSON.stringify(res).includes(secretKey), false, `Key must be redacted on HTTP ${status}`);
    assert.equal(JSON.stringify(res).includes(encodeURIComponent(secretKey)), false);

    // Subsequent call while breaker is open must short-circuit with 0 fetch calls
    const blockedRes = await listModels({
      providerId: 'deepseek',
      apiKey: secretKey,
      circuitBreaker: breaker,
      dnsLookupFn: PUBLIC_DNS,
      fetchFn: async () => {
        fetchCount++;
        return Response.json({ data: [{ id: 'should-not-run' }] });
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.circuitBreakerTripped, true);
    assert.equal(fetchCount, 1, 'Open circuit breaker must prevent subsequent fetch calls');
  }

  // 429 cooldown expires automatically; 402 stays open until explicit reset
  const b429 = new LlmCircuitBreaker();
  b429.trip(429, 20, 1_000);
  assert.equal(b429.snapshot(10_000).open, true);
  assert.equal(b429.snapshot(25_000).open, false);

  const b402 = new LlmCircuitBreaker();
  b402.trip(402, undefined, 1_000);
  assert.equal(b402.snapshot(9_999_999).open, true);
  b402.reset();
  assert.equal(b402.snapshot(9_999_999).open, false);

  // 2. OpenAI-compatible provider inside ControlledLLMGateway (maxRetries=2):
  //    402 MUST execute ZERO retries (1 total attempt), 401/403 ZERO retries (1 total attempt), 429 Retry-After consumes the whole review budget
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-llm-cb-'));
  try {
    const store = new WorkflowStore(stateDir);

    for (const [status, expectedCode, expectedAttempts, expectedZh] of [
      [402, 'LLM_PAYMENT_REQUIRED', 1, /账户余额不足（HTTP 402）/],
      [401, 'LLM_AUTH_FAILED', 1, /鉴权失败（HTTP 401）/],
      [403, 'LLM_AUTH_FAILED', 1, /无访问权限（HTTP 403）/],
      [429, 'LLM_RATE_LIMITED', 1, /触发限流或配额上限（HTTP 429）/],
    ] as const) {
      let attempts = 0;
      const provider = new OpenAiCompatibleLlmProvider(
        {
          providerId: 'openai-compatible:deepseek',
          endpoint: 'https://api.deepseek.com/v1',
          model: 'deepseek-flash',
          apiKey: secretKey,
        },
        {
          dnsLookupFn: PUBLIC_DNS,
          fetchFn: async () => {
            attempts++;
            return new Response(`error with key ${secretKey}`, {
              status,
              headers: status === 429 ? { 'Retry-After': '60' } : undefined,
            });
          },
        },
      );
      const gw = new ControlledLLMGateway({
        enableAiReview: true,
        provider,
        store,
        budget: { maxRetries: 2 },
        knownSecrets: [secretKey],
      });

      await assert.rejects(
        () => gw.invoke({ runId: `run_oai_${status}`, untrustedData: 'check-board' }),
        (err: unknown) => {
          assert.ok(err instanceof LlmGatewayError);
          assert.equal(err.code, expectedCode);
          assert.equal(err.statusCode, status);
          assert.equal(err.circuitBreakerTripped, true);
          assert.equal(err.retryable, status === 429);
          assert.match(err.message, expectedZh);
          assert.equal(err.message.includes(secretKey), false, 'API key must NEVER leak in LlmGatewayError.message');
          assert.equal((err.guidance ?? '').includes(secretKey), false);
          return true;
        },
      );
      assert.equal(
        attempts,
        expectedAttempts,
        `OpenAI-compatible HTTP ${status} must make exactly ${expectedAttempts} attempt(s)`,
      );
    }

    // 3. Native providers (anthropic / gemini / azure) inside ControlledLLMGateway (maxRetries=2):
    //    HTTP 402 MUST execute ZERO retries (1 attempt), throw LLM_PAYMENT_REQUIRED with Chinese diagnostic & zero key leakage
    for (const protocol of ['anthropic', 'gemini', 'azure'] as readonly NativeProtocol[]) {
      let attempts = 0;
      const provider = createLlmProviderFromEnv(
        {
          OHMWATCH_LLM_PROVIDER: protocol,
          OHMWATCH_LLM_MODEL: 'model-1',
          OHMWATCH_LLM_API_KEY: secretKey,
          AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com',
          AZURE_OPENAI_API_VERSION: '2024-10-21',
        },
        {
          dnsLookupFn: PUBLIC_DNS,
          fetchFn: async () => {
            attempts++;
            return new Response(`balance exhausted for ${secretKey}`, { status: 402 });
          },
        },
      );
      const gw = new ControlledLLMGateway({
        enableAiReview: true,
        provider,
        store,
        budget: { maxRetries: 2 },
        knownSecrets: [secretKey],
      });

      await assert.rejects(
        () => gw.invoke({ runId: `run_native_402_${protocol}`, untrustedData: 'check-board' }),
        (err: unknown) => {
          assert.ok(err instanceof LlmGatewayError);
          assert.equal(err.code, 'LLM_PAYMENT_REQUIRED');
          assert.equal(err.statusCode, 402);
          assert.equal(err.retryable, false);
          assert.equal(err.circuitBreakerTripped, true);
          assert.match(err.message, /账户余额不足（HTTP 402）/);
          assert.equal(err.message.includes(secretKey), false);
          return true;
        },
      );
      assert.equal(attempts, 1, `Native ${protocol} HTTP 402 must have ZERO retries`);
    }

    // Verify audit log integrity & that it never persisted raw API key
    assert.equal(store.verifyAuditLogIntegrity().ok, true);
    const auditText = readFileSync(store.auditLogPath, 'utf-8');
    assert.equal(auditText.includes(secretKey), false, 'WorkflowStore audit log must NEVER contain API keys');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

  // 4. Direct helper sanity check for URL query redaction & status diagnosis
  const scrubbed = redactLlmSecrets(
    `GET https://example.com/models?key=AIzaSySecret1234567890abcdef&api_key=my_secret_tok Authorization: Bearer ${secretKey}`,
    [secretKey],
  );
  assert.equal(scrubbed.includes(secretKey), false);
  assert.equal(scrubbed.includes('AIzaSySecret1234567890abcdef'), false);
  assert.equal(scrubbed.includes('my_secret_tok'), false);
  assert.equal(diagnoseHttpCircuitBreakerStatus(500), null);
});
