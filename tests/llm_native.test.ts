// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowStore } from '../src/security/approval.ts';
import { ControlledLLMGateway, createLlmProviderFromEnv, type NativeProtocol, type LlmRequestBudget } from '../src/llm/provider.ts';
import { resolveReviewProviderMeta } from '../ui/server/aiReviewAdapter.ts';

const key = 'offline-private-value';
const publicDns = async () => [{ address: '8.8.8.8' }];
const sample = JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'ok', content: 'checked' });
function wire(protocol: NativeProtocol, text = '<think>internal</think>' + sample) {
  if (protocol === 'gemini') return { candidates: [{ finishReason: 'STOP', content: { parts: [
    { thought: true, text: 'hidden' }, { text },
  ] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 9 } };
  if (protocol === 'anthropic') return { stop_reason: 'end_turn', content: [
    { type: 'thinking', thinking: 'hidden' }, { type: 'text', text },
  ], usage: { input_tokens: 10, output_tokens: 9 } };
  return { choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 9 } };
}

function invoke(protocol: NativeProtocol, fetchFn: typeof fetch, budget: Partial<LlmRequestBudget> = {}, dnsLookupFn = publicDns) {
  const provider = createLlmProviderFromEnv({
    OHMWATCH_LLM_PROVIDER: protocol, OHMWATCH_LLM_MODEL: 'model-1', OHMWATCH_LLM_API_KEY: key,
    AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com', AZURE_OPENAI_API_VERSION: '2024-10-21',
  }, { fetchFn, dnsLookupFn });
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-native-')));
  return new ControlledLLMGateway({ provider, store, enableAiReview: true, budget: { maxRetries: 0, ...budget } })
    .invoke({ runId: 'native_test', untrustedData: 'ping' });
}

for (const [protocol, url, header] of [
  ['anthropic', 'https://api.anthropic.com/v1/messages', 'x-api-key'],
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta/models/model-1:generateContent', 'x-goog-api-key'],
  ['azure', 'https://example.openai.azure.com/openai/deployments/model-1/chat/completions?api-version=2024-10-21', 'api-key'],
] as const) {
  test(protocol + ' exact native request, reasoning removal and token mapping', async () => {
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const result = await invoke(protocol, async (input, init) => {
      requests.push({ input: String(input), init: init ?? {} });
      return Response.json(wire(protocol));
    }, { maxOutputTokens: 256 });
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.input, url);
    assert.equal(request.init.redirect, 'manual');
    assert.equal(request.init.credentials, 'omit');
    const headers = new Headers(request.init.headers);
    assert.equal(headers.get(header), key);
    assert.equal(headers.has('authorization'), false);
    if (protocol === 'anthropic') assert.equal(headers.get('anthropic-version'), '2023-06-01');
    const body = JSON.parse(String(request.init.body));
    assert.equal(body.max_tokens ?? body.generationConfig.maxOutputTokens, 256);
    assert.match(JSON.stringify(body.messages ?? body.contents), /ping/);
    assert.equal(result.output?.payload.content, 'checked');
    assert.deepEqual(result.output?.usage, { inputTokens: 10, outputTokens: 9 });
  });
  test(protocol + ' rejects mixed DNS answers before fetch', async () => {
    let requests = 0;
    await assert.rejects(invoke(protocol, async () => { requests++; return Response.json({}); }, {},
      async () => [...await publicDns(), { address: '10.0.0.1' }]), { code: 'LLM_CONFIG_INVALID' });
    assert.equal(requests, 0);
  });
  test(protocol + ' rejects redirects, malformed envelopes and multiple objects', async () => {
    await assert.rejects(invoke(protocol, async () => Response.redirect('https://example.org')), { code: 'LLM_CONFIG_INVALID' });
    for (const raw of ['{', '{}', JSON.stringify(wire(protocol, sample + sample))]) {
      await assert.rejects(invoke(protocol, async () => new Response(raw)), { code: 'LLM_RESPONSE_INVALID' });
    }
  });
}

test('native hosts cannot be overridden by trusted hosts or path injection', () => {
  for (const endpoint of ['https://foo.openai.azure.com.evil.org', 'http://foo.openai.azure.com',
    'https://user@foo.openai.azure.com', 'https://foo.openai.azure.com/?key=unsafe', 'https://foo.openai.azure.com:444']) {
    assert.throws(() => createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'azure', OHMWATCH_LLM_ENDPOINT: endpoint,
      OHMWATCH_LLM_TRUSTED_HOSTS: 'foo.openai.azure.com.evil.org', AZURE_OPENAI_DEPLOYMENT: 'test', AZURE_OPENAI_API_KEY: key }),
    { code: 'LLM_CONFIG_INVALID' });
  }
  assert.throws(() => createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'google', GEMINI_API_KEY: key },
    {}, { model: '../model' }), { code: 'LLM_CONFIG_INVALID' });
  assert.equal(createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'azure-openai', AZURE_OPENAI_API_KEY: key,
    AZURE_OPENAI_ENDPOINT: 'https://demo.cognitiveservices.azure.com', AZURE_OPENAI_DEPLOYMENT: 'demo' }).model, 'demo');
});

test('native UI metadata never substitutes DeepSeek', () => {
  for (const provider of ['google', 'anthropic', 'azure', 'gemini']) {
    assert.doesNotMatch(JSON.stringify(resolveReviewProviderMeta({ provider }, [])), /deepseek/i);
  }
});

test('HTTP 429 uses exactly one gateway retry and never echoes key', async () => {
  let calls = 0;
  await assert.rejects(invoke('azure', async () => {
    calls++;
    return new Response(key, { status: 429 });
  }, { maxRetries: 1 }), (err: Error & { code: string }) => err.code === 'LLM_RATE_LIMITED' && !err.message.includes(key));
  assert.equal(calls, 2);
  await assert.rejects(invoke('gemini', async () => { throw new Error(key); }),
    (err: Error & { code: string }) => err.code === 'LLM_PROVIDER_UNAVAILABLE' && !err.message.includes(key));
});

test('deadline covers unresponsive transport and DNS', async () => {
  await assert.rejects(invoke('anthropic', () => new Promise(() => {}), { timeoutMs: 100 }), { code: 'LLM_TIMEOUT' });
  await assert.rejects(invoke('azure', async () => Response.json({}), { timeoutMs: 100 }, () => new Promise(() => {})), { code: 'LLM_TIMEOUT' });
});

test('byte ceiling and native tool calls are enforced', async () => {
  await assert.rejects(invoke('azure', async () => Response.json(wire('azure', 'x'.repeat(200))), { maxOutputBytes: 128 }),
    { code: 'LLM_OUTPUT_TOO_LARGE' });
  await assert.rejects(invoke('gemini', async () => Response.json({ candidates: [{ finishReason: 'STOP',
    content: { parts: [{ text: sample }, { functionCall: {} }] } }] })), { code: 'LLM_RESPONSE_INVALID' });
});
