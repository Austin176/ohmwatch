// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ControlledLLMGateway } from '../src/llm/controlledGateway.ts';
import { resolveAdaptiveAiReviewBudget } from '../src/llm/modelPolicy.ts';
import { MAX_CONTENT_CHARS, LLM_RESPONSE_JSON_SCHEMA, validateLlmStructuredPayload } from '../src/llm/schemas/llmResponseSchema.ts';
import { createLlmProviderFromEnv } from '../src/llm/providerFactory.ts';
import { DEFAULT_LLM_REQUEST_BUDGET } from '../src/llm/providerConfig.ts';
import { redactLlmSecrets } from '../src/llm/providerErrors.ts';
import { WorkflowStore } from '../src/security/approval.ts';

const key = randomUUID();
const envelope = JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'ok', content: '{"findings":[]}' });
const env = { OHMWATCH_LLM_PROVIDER: 'openai', OHMWATCH_LLM_MODEL: 'gpt-6.3-astra', OHMWATCH_LLM_API_KEY: key };
const deps = { dnsLookupFn: async () => [{ address: '93.184.216.34' }] };
const request = { requestId: 'test', systemPrompt: 'JSON', userPrompt: 'Review', timeoutMs: 1000,
  maxOutputTokens: 4096, maxOutputBytes: 131072, responseSchema: LLM_RESPONSE_JSON_SCHEMA };

function sseResponse(events: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { for (const event of events) controller.enqueue(encoder.encode(event)); controller.close(); },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

test('reasoning budgets permit one bounded output expansion and wider structured content', () => {
  assert.deepEqual(resolveAdaptiveAiReviewBudget({ providerId: 'relay', modelId: 'deepseek-v4.1-flash-1214' }), {
    timeoutMs: 180000, totalReviewMs: 540000, maxOutputTokens: 12288, maxRetryOutputTokens: 16384, maxOutputBytes: 262144,
  });
  assert.equal(MAX_CONTENT_CHARS, 65536);
  assert.equal(DEFAULT_LLM_REQUEST_BUDGET.maxRetries, 2);
});

test('structured output accepts detailed content above the former 16 KiB ceiling', async () => {
  const content = 'x'.repeat(24 * 1024);
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async () => Response.json({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'large', content }),
    } }] }),
  }, { maxOutputTokens: 16384, maxOutputBytes: 131072 });
  const result = await provider.generate(request);
  assert.equal(result.finishReason, 'stop');
  assert.match(result.content, new RegExp(`x{${content.length}}`));
});

test('transient gateway statuses are retryable while auth and payment statuses are not', async () => {
  const { createHttpStatusLlmError } = await import('../src/llm/providerErrors.ts');
  for (const status of [502, 503, 504, 524]) assert.equal(createHttpStatusLlmError(status).retryable, true);
  for (const status of [401, 402, 403]) assert.equal(createHttpStatusLlmError(status).retryable, false);
});

test('OpenAI-compatible SSE aggregates split content, reasoning, finish and usage safely', async () => {
  let sent: Record<string, unknown> = {};
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async (_input, init) => {
      sent = JSON.parse(String(init?.body));
      return sseResponse([
        'data: {"model":"gpt-6.3-astra","choices":[{"delta":{"reasoning_content":"private "}}]}\n\n',
        `data: {"choices":[{"delta":{"content":${JSON.stringify(envelope.slice(0, 18))}}}]}\n\n`,
        `data: {"choices":[{"delta":{"content":${JSON.stringify(envelope.slice(18))}},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":7}}}\n\n`,
        'data: [DONE]\n\n',
      ]);
    },
  }, { maxOutputTokens: 16384 });
  const result = await provider.generate(request);
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.stream_options, { include_usage: true });
  assert.equal(result.content, envelope);
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.reasoningTokens, 7);
  assert.equal(result.streamed, true);
  assert.equal(result.attempts, 1);
});

test('long reasoning deltas do not consume the structured content budget before the bounded SSE ceiling', async () => {
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async () => sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'r'.repeat(1200 * 1024) } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: envelope }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 12 } })}\n\n`,
      'data: [DONE]\n\n',
    ]),
  }, { maxOutputTokens: 16384, maxOutputBytes: 256 * 1024 });
  const result = await provider.generate({ ...request, maxOutputBytes: 256 * 1024 });
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.content, envelope);
  assert.equal(result.streamed, true);
});

test('trailing empty SSE finish_reason chunks do not overwrite a completed stop reason', async () => {
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async () => sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: envelope }, finish_reason: '' }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: '' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]),
  }, { maxOutputTokens: 16384 });
  const result = await provider.generate(request);
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.content, envelope);
});

test('structured payload validation accepts a single exact json fence and rejects prose or extra fences', () => {
  assert.equal(validateLlmStructuredPayload('```json\n' + envelope + '\n```').status, 'OK');
  for (const bad of [
    'Here is JSON:\n```json\n' + envelope + '\n```',
    '```json\n' + envelope + '\n```\nDone.',
    '```\n' + envelope + '\n```',
    '```json\n' + envelope + '\n```\n```json\n' + envelope + '\n```',
  ]) {
    assert.throws(() => validateLlmStructuredPayload(bad), { code: 'LLM_RESPONSE_INVALID' });
  }
});

test('unsupported stream_options retries without that option and accepts JSON fallback', async () => {
  let calls = 0;
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async (_input, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      if (calls === 1) {
        assert.equal(body.stream, true);
        assert.ok('stream_options' in body);
        return Response.json({ error: { message: 'unknown stream_options parameter' } }, { status: 400 });
      }
      assert.equal(body.stream, true);
      assert.ok(!('stream_options' in body));
      return Response.json({ model: 'gpt-6.3-astra', choices: [{ finish_reason: 'stop', message: { content: envelope } }] });
    },
  }, { maxOutputTokens: 16384 });
  const result = await provider.generate(request);
  assert.equal(calls, 2);
  assert.equal(result.streamed, false);
  assert.equal(result.attempts, 2);
  assert.equal(result.content, envelope);
});

test('common compatible end-of-turn finish reasons normalize to stop while truncation remains length', async () => {
  for (const [providerReason, expected] of [['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length']]) {
    const provider = createLlmProviderFromEnv(env, {
      ...deps,
      fetchFn: async () => Response.json({ choices: [{ finish_reason: providerReason, message: { content: envelope } }] }),
    }, { maxOutputTokens: 16384 });
    assert.equal((await provider.generate(request)).finishReason, expected);
  }
});

test('gateway retries finish_reason length once at a larger token ceiling and audits final stream metadata', async () => {
  const requests: number[] = [];
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(Number(body.max_completion_tokens));
      return Response.json({ choices: [{ finish_reason: requests.length === 1 ? 'length' : 'stop', message: { content: envelope } }],
        usage: { completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 64 } } });
    },
  }, { maxOutputTokens: 16384 });
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ow-stream-retry-')));
  const budget = { ...DEFAULT_LLM_REQUEST_BUDGET, maxInputTokens: 32768, maxInputBytes: 65536,
    maxOutputTokens: 12288, maxRetryOutputTokens: 16384, maxOutputBytes: 131072,
    timeoutMs: 10000, totalReviewMs: 30000, maxRetries: 2 };
  const gateway = new ControlledLLMGateway({ enableAiReview: true, provider, store, knownSecrets: [key], budget });
  const result = await gateway.invoke({ runId: 'stream-expansion', taskLabel: 'SMOKE_TEST', untrustedData: { purpose: 'test' } });
  assert.equal(result.output?.usage.outputTokens, 100);
  assert.deepEqual(requests, [12288, 16384]);
  const audit = readFileSync(store.auditLogPath, 'utf8');
  assert.match(audit, /"finishReason":"stop"/);
  assert.match(audit, /"outputChars":/);
  assert.match(audit, /"attempts":2/);
  assert.ok(!audit.includes(key));
  assert.ok(!audit.includes('https://'));
});

test('401 is not retried and failure audit keeps safe HTTP and attempt metadata', async () => {
  let calls = 0;
  const provider = createLlmProviderFromEnv(env, {
    ...deps,
    fetchFn: async () => {
      calls++;
      return Response.json({ error: { message: `credential rejected for key=${key}` } }, { status: 401 });
    },
  }, { maxOutputTokens: 16384 });
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ow-stream-auth-')));
  const gateway = new ControlledLLMGateway({ enableAiReview: true, provider, store, knownSecrets: [key],
    budget: { ...DEFAULT_LLM_REQUEST_BUDGET, maxOutputTokens: 16384, maxOutputBytes: 131072, maxRetries: 2 } });
  await assert.rejects(gateway.invoke({ runId: 'auth', taskLabel: 'SMOKE_TEST', untrustedData: { purpose: 'test' } }), { code: 'LLM_AUTH_FAILED' });
  assert.equal(calls, 1);
  const audit = readFileSync(store.auditLogPath, 'utf8');
  assert.match(audit, /"httpStatus":401/);
  assert.match(audit, /"attempts":1/);
  assert.ok(!audit.includes(key));
  assert.ok(!redactLlmSecrets('credential token=abc123456789').includes('abc123456789'));
});
