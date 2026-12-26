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
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta/models/model-1:streamGenerateContent?alt=sse', 'x-goog-api-key'],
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

const relay = 'native.example.org';
const envFor = (provider: string, model: string) => ({
  OHMWATCH_LLM_PROVIDER: provider, OHMWATCH_LLM_MODEL: model, OHMWATCH_LLM_API_KEY: key,
  OHMWATCH_LLM_TRUSTED_HOSTS: relay, OHMWATCH_LLM_ENDPOINT: 'https://' + relay + '/v1',
});
const req = { requestId: 'offline', systemPrompt: 'JSON', userPrompt: 'test', maxOutputBytes: 4096,
  responseSchema: {}, maxOutputTokens: 4096, timeoutMs: 2000 };
const sse = (...events: object[]) => new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } });
for (const [protocol, model, path] of [
  ['gemini', 'gemini-4-neon', '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'],
  ['anthropic', 'claude-opus-5-5', '/v1/messages'],
  ['openai-responses', 'gpt-6.3-astra', '/v1/responses'],
] as const) {
  test(protocol + ' trusted relay SSE wire, private reasoning, terminal usage and identity', async () => {
    const env = { ...envFor(protocol, model), ...(protocol === 'anthropic' ?
      { OHMWATCH_LLM_THINKING_BUDGET: '1024' } : { OHMWATCH_LLM_REASONING_EFFORT: 'medium' }) };
    const provider = createLlmProviderFromEnv(env, { dnsLookupFn: publicDns, fetchFn: async (url, init) => {
      assert.equal(String(url), 'https://' + relay + path);
      assert.equal(init?.redirect, 'manual');
      const h = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      if (protocol === 'gemini') {
        assert.equal(h.get('x-goog-api-key'), key);
        assert.deepEqual(body.generationConfig, { responseMimeType: 'application/json', maxOutputTokens: 4096,
          thinkingConfig: { thinkingLevel: 'medium', includeThoughts: false } });
        return sse({ candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }] } }] },
          { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: sample }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 7, thoughtsTokenCount: 2 } });
      }
      assert.equal(body.stream, true);
      if (protocol === 'anthropic') {
        assert.equal(h.get('x-api-key'), key);
        assert.equal(h.get('anthropic-version'), '2023-06-01');
        assert.equal(body.max_tokens, 4096);
        assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 1024 });
        return sse({ type: 'message_start', message: { usage: { input_tokens: 10 } } },
          { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hidden' } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: sample } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } }, { type: 'message_stop' });
      }
      assert.equal(h.get('authorization'), ['Bearer', key].join(' '));
      assert.deepEqual(body, { model, instructions: 'JSON', input: 'test', max_output_tokens: 4096, store: false,
        stream: true, reasoning: { effort: 'medium' }, text: { format: { type: 'json_object' } } });
      return sse({ type: 'response.reasoning_summary_text.delta', delta: 'hidden' },
        { type: 'response.output_text.delta', delta: sample },
        { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 9, output_tokens_details: { reasoning_tokens: 2 } } } });
    } }, { maxOutputTokens: 4096 });
    const result = await provider.generate(req);
    assert.equal(result.streamed, true);
    assert.equal(result.content, sample);
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.usage.inputTokens, 10);
    assert.equal(result.usage.outputTokens, 9);
    assert.equal(result.usage.reasoningTokens, protocol === 'anthropic' ? undefined : 2);
    assert.ok(!JSON.stringify([result, provider.getCapabilities()]).includes(relay));
  });
  test(protocol + ' rejects untrusted hosts, DNS rebinding, redirects, incomplete and failed events', async () => {
    const env = envFor(protocol, model);
    assert.throws(() => createLlmProviderFromEnv({ ...env, OHMWATCH_LLM_TRUSTED_HOSTS: '' }), { code: 'LLM_CONFIG_INVALID' });
    let sent = 0;
    const blocked = createLlmProviderFromEnv(env, { dnsLookupFn: async () => [...await publicDns(), { address: '127.0.0.1' }],
      fetchFn: async () => { sent++; return sse({}); } });
    await assert.rejects(blocked.generate(req), (err: Error) => !err.message.includes(relay));
    assert.equal(sent, 0);
    for (const response of [Response.redirect('https://example.org'), sse({ type: 'error' }), sse({ type: 'response.failed' }), sse({})]) {
      await assert.rejects(createLlmProviderFromEnv(env, { dnsLookupFn: publicDns, fetchFn: async () => response }).generate(req),
        { code: response.status === 302 ? 'LLM_CONFIG_INVALID' : 'LLM_RESPONSE_INVALID' });
    }
  });
}

test('reasoning limits fail closed and Grok never receives incompatible fields', async () => {
  for (const [provider, model, effort] of [['gemini','gemini-4-carbon','xhigh'], ['gemini','gemini-4-neon','minimal'], ['custom','grok-4.6','low'],
    ['openai-responses','gpt-6.2-sol','max'], ['custom','unknown','medium']]) {
    assert.throws(() => createLlmProviderFromEnv({ ...envFor(provider, model), OHMWATCH_LLM_REASONING_EFFORT: effort }), { code: 'LLM_CONFIG_INVALID' });
  }
  for (const n of ['1023','64001','1.5','4096']) {
    await assert.rejects(async () => createLlmProviderFromEnv({ ...envFor('anthropic','claude-opus-5-5'),
      OHMWATCH_LLM_THINKING_BUDGET: n }, { dnsLookupFn: publicDns, fetchFn: async () => assert.fail() },
      { maxOutputTokens: 4096 }).generate(req), { code: 'LLM_CONFIG_INVALID' });
  }
  await createLlmProviderFromEnv(envFor('custom','grok-4.6'), { dnsLookupFn: publicDns, fetchFn: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    for (const field of ['reasoning_effort','frequency_penalty','presence_penalty','stop']) assert.ok(!(field in body));
    return sse({ choices: [{ delta: { content: sample }, finish_reason: 'stop' }] });
  } }).generate(req);
});

test('native length expands once and auth failures never retry', async () => {
  const caps: number[] = [];
  const result = await invoke('openai-responses', async (_, init) => {
    caps.push(JSON.parse(String(init?.body)).max_output_tokens);
    return caps.length === 1 ? sse({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } })
      : sse({ type: 'response.output_text.delta', delta: sample }, { type: 'response.completed', response: { status: 'completed' } });
  }, { maxOutputTokens: 256, maxRetryOutputTokens: 512, maxRetries: 1 });
  assert.deepEqual(caps, [256, 512]);
  assert.equal(result.output?.payload.content, 'checked');
  for (const status of [401,402,403]) {
    let calls = 0;
    await assert.rejects(invoke('anthropic', async () => {
      calls++;
      return new Response('', { status });
    }, { maxRetries: 2 }));
    assert.equal(calls, 1);
  }
});

test('native relay cache key separates reasoning and origins without exposing them', () => {
  const config = envFor('gemini', 'gemini-4-helium');
  const caps = (effort: string, host = relay) => createLlmProviderFromEnv({ ...config,
    OHMWATCH_LLM_ENDPOINT: 'https://' + host, OHMWATCH_LLM_TRUSTED_HOSTS: host,
    OHMWATCH_LLM_REASONING_EFFORT: effort }).getCapabilities();
  assert.notEqual(caps('medium').cacheKey, caps('xhigh').cacheKey);
  assert.notEqual(caps('medium').cacheKey, caps('medium','other.example.org').cacheKey);
  assert.ok(!JSON.stringify(caps('medium')).includes(relay));
});

test('Responses complete-only SSE and JSON validate final message without duplicating deltas', async () => {
  const response = { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample }] }] };
  const done = { type: 'response.completed', response };
  for (const wire of [Response.json(response), sse(done), sse({ type: 'response.output_text.delta', delta: sample }, done)]) {
    const provider = createLlmProviderFromEnv(envFor('openai-responses','gpt-6.3-astra'), { dnsLookupFn: publicDns, fetchFn: async () => wire });
    assert.equal((await provider.generate(req)).content, sample);
  }
});

test('Claude stop_sequence still requires message_stop', async () => {
  const events = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: sample } },
    { type: 'message_delta', delta: { stop_reason: 'stop_sequence' } }];
  const provider = createLlmProviderFromEnv(envFor('anthropic','claude-opus-5-5'), { dnsLookupFn: publicDns, fetchFn: async () => sse(...events) });
  await assert.rejects(provider.generate(req), { code: 'LLM_RESPONSE_INVALID' });
  assert.equal((await createLlmProviderFromEnv(envFor('anthropic','claude-opus-5-5'), { dnsLookupFn: publicDns,
    fetchFn: async () => sse(...events, { type: 'message_stop' }) }).generate(req)).finishReason, 'stop');
});

test('Gemini bounded usage tail cancels a hanging connection', async () => {
  let cancelled = false;
  const wire = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ candidates: [
      { content: { parts: [{ text: sample }] }, finishReason: 'STOP' }] }) + '\n\n')); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const provider = createLlmProviderFromEnv(envFor('gemini','gemini-4-neon'), { dnsLookupFn: publicDns, fetchFn: async () => wire });
  assert.equal((await provider.generate(req)).finishReason, 'stop');
  assert.equal(cancelled, true);
});

test('Responses optional format fallback keeps privacy, effort and checks redirect', async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = createLlmProviderFromEnv({ ...envFor('openai-responses','gpt-6.3-astra'), OHMWATCH_LLM_REASONING_EFFORT: 'high' },
    { dnsLookupFn: publicDns, fetchFn: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? new Response('unsupported text.format', { status: 400 }) : new Response(null, { status: 302 });
    } });
  await assert.rejects(provider.generate(req), { statusCode: 302, attempts: 2 });
  assert.equal(bodies.length, 2);
  const { text, ...preserved } = bodies[0];
  assert.ok(text);
  assert.deepEqual(bodies[1], preserved);
  assert.equal(preserved.store, false);
  assert.deepEqual(preserved.reasoning, { effort: 'high' });
});

test('Gemini SSE counts thought tokens against the same hard limit at medium and low effort', async () => {
  for (const [effort, thoughts] of [['medium', 1477], ['low', 1477], ['low', 1192]] as const) {
    let requests = 0;
    let observed;
    const provider = createLlmProviderFromEnv({
      OHMWATCH_LLM_PROVIDER: 'gemini', OHMWATCH_LLM_MODEL: 'gemini-4-helium',
      OHMWATCH_LLM_API_KEY: key, OHMWATCH_LLM_REASONING_EFFORT: effort,
    }, { dnsLookupFn: publicDns, fetchFn: async (url, init) => {
      requests++;
      const config = JSON.parse(String(init?.body)).generationConfig;
      observed = { stream: String(url).endsWith(':streamGenerateContent?alt=sse'), config };
      const frame = { ...wire('gemini', sample), modelVersion: 'gemini-4-helium',
        usageMetadata: { promptTokenCount: 1051, candidatesTokenCount: 344, thoughtsTokenCount: thoughts } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } }, { maxOutputTokens: 1536 });
    const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-native-')));
    const call = new ControlledLLMGateway({ provider, store, enableAiReview: true,
      budget: { maxRetries: 0, maxOutputTokens: 1536, maxRetryOutputTokens: 1536 } })
      .invoke({ runId: 'native_limit', untrustedData: 'ping' });
    if (thoughts === 1477) await assert.rejects(call, { code: 'LLM_OUTPUT_TOO_LARGE', completionTokens: 1821 });
    else assert.equal((await call).output?.usage.outputTokens, 1536);
    assert.deepEqual(observed, { stream: true, config: { maxOutputTokens: 1536, responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: effort, includeThoughts: false } } });
    assert.equal(requests, 1);
  }
});
