// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLlmProviderFromEnv } from '../src/llm/providerFactory.ts';
import { resolveLlmConfigFromEnv, validateStrictLlmEndpoint } from '../src/llm/providerConfig.ts';
import { listModels } from '../src/llm/modelDiscovery.ts';
import { reasoningBudgetFor } from '../src/llm/modelPolicy.ts';
import { missingLimiterWording, runConfiguredMatrix } from '../src/benchmark/flagshipMatrix.ts';
import { scoreFindings, runVendorMatrix, validateLedger } from '../src/benchmark/vendorMatrixRunner.ts';
import { createReviewProvider, resolveReviewProviderMeta, resolveAdaptiveAiReviewBudget } from '../ui/server/aiReviewAdapter.ts';
import { LLM_RESPONSE_JSON_SCHEMA, validateLlmStructuredPayload } from '../src/llm/schemas/llmResponseSchema.ts';

const envelope = JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'ok', content: '{"findings":[]}' });
const request = { requestId: 'check', systemPrompt: 'JSON', userPrompt: 'inspect',
  timeoutMs: 500, maxOutputTokens: 4096, maxOutputBytes: 65536, responseSchema: LLM_RESPONSE_JSON_SCHEMA };

async function capture(provider: string, model: string, message: object = { content: envelope }) {
  let body: Record<string, unknown> = {};
  const adapter = createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: provider,
    OHMWATCH_LLM_MODEL: model, OHMWATCH_LLM_API_KEY: randomUUID() }, {
    fetchFn: async (_, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ finish_reason: 'stop', message }] });
    },
  }, { maxOutputTokens: 4096 });
  return { response: await adapter.generate(request), body, mode: adapter.getCapabilities().structuredOutputMode };
}

test('configured endpoints cannot receive a different vendor credential or carry URL parameters', () => {
  for (const suffix of ['?q=x', '#anchor']) {
    assert.throws(() => validateStrictLlmEndpoint('https://api.openai.com/v1' + suffix), /base URL/);
  }
  assert.throws(() => resolveLlmConfigFromEnv({ OHMWATCH_LLM_PROVIDER: 'qwen',
    DASHSCOPE_API_KEY: randomUUID(), OHMWATCH_LLM_ENDPOINT: 'https://api.openai.com/v1' }),
  { code: 'LLM_AUTH_FAILED' });
  assert.throws(() => resolveLlmConfigFromEnv({ OHMWATCH_LLM_PROVIDER: 'qwen',
    DASHSCOPE_API_KEY: randomUUID(), OHMWATCH_LLM_ENDPOINT: 'https://relay.example.com/v1',
    OHMWATCH_LLM_TRUSTED_HOSTS: 'relay.example.com' }), { code: 'LLM_AUTH_FAILED' });
});

test('reasoning Chat uses the combined completion budget without sampling options', async () => {
  for (const id of ['gpt-5', 'gpt-6.3-astra', 'o3', 'o4-mini', 'openai/gpt-5.2']) {
    const { body } = await capture('openai', id);
    assert.equal(body.max_completion_tokens, 4096);
    for (const key of ['max_tokens', 'temperature', 'top_p']) assert.ok(!(key in body));
  }
  assert.equal((await capture('openai', 'gpt-4o-mini')).body.max_tokens, 4096);
});

test('Kimi, Qwen and mixed reasoning avoid contradictory sampling or thinking defaults', async () => {
  for (const [vendor, id] of [['moonshot', 'kimi-k2.5'], ['moonshot', 'kimi-k3.1-pro'],
    ['qwen', 'qwen3.8-max'], ['deepseek', 'deepseek-reasoner'], ['zhipu', 'glm-5.4']]) {
    const { body } = await capture(vendor, id);
    assert.ok(!('temperature' in body));
    assert.equal(body.max_tokens, 4096);
    assert.equal(resolveAdaptiveAiReviewBudget({ providerId: vendor, modelId: id }).timeoutMs, 180000);
  }
  assert.equal((await capture('deepseek', 'deepseek-v4-pro')).body.thinking, undefined);
});

test('Kimi K3.1 Pro constrains the four-field envelope without changing other Chat formats', async () => {
  const { body, mode } = await capture('moonshot', 'kimi-k3.1-pro');
  assert.equal(mode, 'json_schema');
  assert.deepEqual(body.response_format, {
    type: 'json_schema', json_schema: { name: 'ohmwatch_response', strict: true, schema: LLM_RESPONSE_JSON_SCHEMA },
  });
  for (const [vendor, model] of [['moonshot', 'kimi-k2.5'], ['openai', 'gpt-6.3-astra'], ['qwen', 'qwen4-max']]) {
    assert.deepEqual((await capture(vendor, model)).body.response_format, { type: 'json_object' });
  }
});

test('only final text parts reach validation, no refusals, tool parts or reasoning-only replies', async () => {
  const { response } = await capture('openai', 'gpt-5', { reasoning_content: 'hidden',
    content: [{ type: 'text', text: envelope.slice(0, 5) }, { type: 'text', text: envelope.slice(5) }] });
  assert.equal(response.content, envelope);
  assert.equal(validateLlmStructuredPayload('<think>hidden</think>' + response.content).status, 'OK');
  for (const message of [{ reasoning_content: envelope }, { refusal: 'blocked', content: envelope },
    { content: [{ type: 'tool_call', text: envelope }] }]) {
    await assert.rejects(capture('openai', 'gpt-5', message), { code: 'LLM_RESPONSE_INVALID' });
  }
});

test('the client may select a model but may not change credential origins or read other environment entries', () => {
  const cfg = { provider: 'alibaba', envKey: 'OTHER' };
  const meta = resolveReviewProviderMeta(cfg, []);
  assert.equal(meta.modelId, 'qwen-plus');
  const budget = resolveAdaptiveAiReviewBudget(meta);
  assert.throws(() => createReviewProvider(cfg, meta, budget, { OTHER: randomUUID() }), { code: 'LLM_AUTH_FAILED' });
  assert.throws(() => createReviewProvider(cfg, { ...meta, endpoint: 'https://127.0.0.1/v1' },
    budget, { DASHSCOPE_API_KEY: randomUUID() }), { code: 'LLM_CONFIG_INVALID' });
  const adapter = createReviewProvider(cfg, meta, budget, { DASHSCOPE_API_KEY: randomUUID() });
  assert.equal(adapter.getCapabilities().endpoint, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
});

test('a slow DNS response consumes the generation deadline before transport', async () => {
  let called = false;
  const provider = createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'qwen', DASHSCOPE_API_KEY: randomUUID() }, {
    dnsLookupFn: () => new Promise(() => {}),
    fetchFn: async () => { called = true; throw new Error('network disabled'); },
  });
  await assert.rejects(provider.generate({ ...request, timeoutMs: 100 }), { code: 'LLM_TIMEOUT' });
  assert.equal(called, false);
});

test('discovery deadlines cover stalled DNS for Chat and native APIs without sending a request', { timeout: 5000 }, async () => {
  for (const providerId of ['qwen', 'anthropic', 'gemini']) {
    let calls = 0;
    const options = {
      providerId, apiKey: randomUUID(), timeoutMs: 100,
      dnsLookupFn: () => new Promise<never>(() => {}),
      fetchFn: async () => { calls++; return Response.json({ data: [] }); },
    };
    assert.equal((await listModels(options)).errorCode, 'LLM_TIMEOUT');
    const abort = new AbortController();
    const pending = listModels({ ...options, abortSignal: abort.signal });
    abort.abort();
    assert.equal((await pending).errorCode, 'LLM_ABORTED');
    assert.equal(calls, 0);
  }
});

test('Gemini thought usage counts against the output ceiling and thought text is excluded', async () => {
  const provider = createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'gemini', GEMINI_API_KEY: randomUUID() }, {
    dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    fetchFn: async () => Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'hidden' }, { text: envelope }] } }],
      usageMetadata: { promptTokenCount: 16, candidatesTokenCount: 62, thoughtsTokenCount: 40 },
    }),
  });
  const result = await provider.generate(request);
  assert.equal(result.content, envelope);
  assert.deepEqual(result.usage, { inputTokens: 16, outputTokens: 102, reasoningTokens: 40 });
});

test('legacy and configured ledgers cannot accept a wrong voltage or a zero-hit live score', async () => {
  const invalid = { category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '12V versus 25V' };
  assert.equal(scoreFindings(JSON.stringify({ findings: [invalid] })).tp, 0);
  const ledger = await runVendorMatrix();
  ledger.mode = 'live';
  ledger.liveVerified = true;
  for (const row of ledger.rows) Object.assign(row, { breakerChecks: [] });
  Object.assign(ledger.rows[0], { score: scoreFindings('{"findings":[]}') });
  assert.throws(() => validateLedger(ledger), /Invalid score/);
});

const configured = { live: true, allowPaid: true };
const qwen = { OHMWATCH_LLM_MODEL: 'qwen4-max', OHMWATCH_LLM_PROVIDER: 'qwen', DASHSCOPE_API_KEY: randomUUID() };
const dnsLookupFn = async () => [{ address: '93.184.216.34' }];

test('no paid request before both consents and model discovery, no upload without a separate opt-in', async () => {
  let requests = 0;
  const offline = { dnsLookupFn, fetchFn: async () => { requests++; return Response.json({ data: [] }); } };
  for (const flags of [{}, { live: true }, { allowPaid: true }, { ...configured, minidev: true },
    { ...configured, allowExternalUpload: true }]) {
    await assert.rejects(runConfiguredMatrix(flags, qwen, offline));
  }
  assert.equal(requests, 0);
  const result = await runConfiguredMatrix(configured, qwen, offline);
  assert.equal(requests, 1);
  assert.equal(result.liveVerified, false);
  assert.equal(result.status, 'UNKNOWN');
});

test('configured matrix runs the public board, scores independent evidence and never promotes a mock to live', async () => {
  let requests = 0;
  const response = (data: object) => Response.json({ model: qwen.OHMWATCH_LLM_MODEL, choices: [{ finish_reason: 'stop', message: {
    content: JSON.stringify({ ...JSON.parse(envelope), content: JSON.stringify(data) }),
  } }], usage: { prompt_tokens: 12, completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 2 } } });
  const result = await runConfiguredMatrix({ ...configured, minidev: true, allowExternalUpload: true }, qwen, {
    dnsLookupFn, fetchFn: async (_, init) => {
      requests++;
      if (init?.method === 'GET') return Response.json({ data: [{ id: 'qwen4-max' }] });
      const body = JSON.parse(String(init?.body));
      assert.equal(body.thinking_budget, 2048);
      assert.equal(body.max_tokens, 12288);
      assert.ok(!('enable_search' in body));
      if (requests === 2) {
        assert.match(body.messages[1].content, /External regulated 5 V DC supply/);
        return response({ findings: [
          { category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '5.0V exceeds 2.0V' },
        ] });
      }
      const line = body.messages[1].content.split('\n').find((s: string) => s.startsWith('{"untrustedData":'));
      const data = JSON.parse(JSON.parse(line).untrustedData);
      if (requests === 3) {
        assert.ok(data.availableReadOnlyTools.length > 0);
        return response({ toolRequests: [{ tool: 'query_component', args: { designator: 'U1' } }], findings: [] });
      }
      if (requests === 4) {
        assert.deepEqual(data.availableReadOnlyTools, []);
        assert.equal(data.toolResultsFromPreviousRound.length, 1);
        return response({ toolRequests: [], findings: [
          { stage: 'SCH', title: 'BOOT0 floats', evidence: 'BOOT0 (#44) open', designators: ['U1'], pins: ['U1.44'], nets: [] },
          { stage: 'SCH', title: 'Floating V3', evidence: 'V3 open', designators: ['U2'], pins: ['U2.999'], nets: [] },
        ] });
      }
      return response({ reviews: completeReviews(data.deterministicFindings) });
    },
  });
  assert.equal(requests, 5);
  assert.equal(result.mode, 'mock');
  assert.equal(result.liveVerified, false);
  assert.equal(result.status, 'PASS');
  assert.ok('boardReview' in result && result.boardReview && 'attempts' in result.boardReview);
  assert.equal(result.boardReview.status, 'PASS');
  assert.deepEqual(result.boardReview.matchedTargets, ['U1']);
  assert.equal(result.boardReview.grounded, 1);
  assert.deepEqual(result.boardReview.evidenceRejections[0].reasons, ['HALLUCINATED_OR_AMBIGUOUS_PIN']);
  assert.equal(result.boardReview.attempts, 3);
  assert.equal(result.boardReview.inputTokens, 36);
  assert.equal(result.boardReview.reasoningTokens, 6);
  assert.ok(!JSON.stringify(result).includes(qwen.DASHSCOPE_API_KEY));
});

function completeReviews(targets: Array<{ ref: string; ruleId: string; designators: string[] }>) {
  return targets.map(({ ref, ruleId, designators }) => ({ ref, ruleId, designators, assessment: 'confirmed', rationale: 'Fixture evidence reviewed' }));
}

async function boardSequence(rounds: Array<object | string | null>, cross?: (targets: ReturnType<typeof completeReviews>) => Response | object[]) {
  let posts = 0;
  const responses = [
    { findings: [{ category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '5V exceeds 2V' }] },
    ...rounds,
  ];
  const result = await runConfiguredMatrix({ ...configured, minidev: true, allowExternalUpload: true }, qwen, {
    dnsLookupFn, fetchFn: async (_, init) => {
      if (init?.method === 'GET') return Response.json({ data: [{ id: 'qwen4-max' }] });
      const body = JSON.parse(String(init?.body));
      posts++;
      const prompt = JSON.stringify(body.messages ?? []);
      if (/cross-review of deterministic findings|cross-review the deterministic findings/i.test(prompt)) {
        const line = body.messages[1].content.split('\n').find((s: string) => s.startsWith('{"untrustedData":'));
        const targets = completeReviews(JSON.parse(JSON.parse(line).untrustedData).deterministicFindings);
        const reviews = cross ? cross(targets) : targets;
        if (reviews instanceof Response) return reviews;
        return Response.json({ model: qwen.OHMWATCH_LLM_MODEL, choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify({ ...JSON.parse(envelope), content: JSON.stringify({
            reviews,
          }) }),
        } }] });
      }
      const data = responses[posts - 1];
      if (typeof data === 'string') return Response.json({ model: qwen.OHMWATCH_LLM_MODEL, choices: [{ finish_reason: 'stop',
        message: { content: data === 'outer' ? '{' : JSON.stringify({ ...JSON.parse(envelope), content: data }) } }] });
      if (!data) return new Response(null, { status: 502 });
      return Response.json({ model: qwen.OHMWATCH_LLM_MODEL, choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ ...JSON.parse(envelope), content: JSON.stringify(data) }),
      } }] });
    },
  });
  assert.ok(posts >= responses.length + 1 && posts <= responses.length + 5);
  assert.ok('boardReview' in result && result.boardReview && 'attempts' in result.boardReview);
  assert.equal(result.liveVerified, false);
  return result.boardReview;
}

test('a failed tool follow-up cannot displace a valid cross-review or promote partial findings', async () => {
  const board = await boardSequence([
    { toolRequests: [{ tool: 'query_component', args: { designator: 'U1' } }], findings: [
      { stage: 'SCH', title: 'BOOT0 floats', evidence: 'BOOT0 (#44) open', designators: ['U1'], pins: ['U1.44'], nets: [] },
    ] },
    null,
  ]);
  assert.equal(board.error, 'LLM_PROVIDER_UNAVAILABLE');
  assert.equal(board.candidates, 0);
  assert.equal(board.pendingPriorReviews.length, 1);
  assert.equal(board.pendingGrounded, 1);
  assert.equal(board.finalGrounded, 0);
  assert.deepEqual(board.independentHitTargets, []);
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.attempts, 3);
  assert.equal(board.providerAttempts, board.attempts + 2);
  assert.equal(board.crossReviews, board.reviewCoverage?.cross.total);
  assert.ok(board.crossReviews >= 4);
  assert.equal(board.valid, 2);
  assert.equal(board.matchedTargets, null);
  assert.equal(board.inputTokens, null);
});

test('an empty independent answer provides no grounded evidence for a two-call pass', async () => {
  const board = await boardSequence([{ toolRequests: [], findings: [] }]);
  assert.equal(board.valid, 2);
  assert.equal(board.attempts, 2);
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.matchedTargets, null);
});

test('reasoning budgets include latest families and leave ordinary CLI budgets intact', () => {
  for (const id of ['qwen4-max', 'gpt-6.3-astra', 'claude-opus-5-6', 'gemini-4-carbon', 'deepseek-v4-pro']) {
    assert.deepEqual(reasoningBudgetFor(id), { timeoutMs: 180000, totalReviewMs: 540000, maxOutputTokens: 12288,
      maxRetryOutputTokens: 16384, maxOutputBytes: 262144 });
  }
  assert.equal(reasoningBudgetFor(undefined), undefined);
  assert.equal(reasoningBudgetFor('gpt-4o-mini'), undefined);
});

test('configured discovery cannot label a custom route as a direct vendor', async () => {
  await assert.rejects(runConfiguredMatrix(configured, {
    ...qwen, OHMWATCH_LLM_API_KEY: randomUUID(), OHMWATCH_LLM_TRUSTED_HOSTS: 'relay.example.com',
    OHMWATCH_LLM_ENDPOINT: 'https://relay.example.com/v1',
  }, { dnsLookupFn, fetchFn: async () => { throw new Error('network disabled'); } }), /custom preset/);
});

test('reflected credentials and truncated completions never qualify for a verified run', async () => {
  for (const finish of ['stop', 'length']) {
    let requests = 0;
    const result = await runConfiguredMatrix(configured, qwen, {
      dnsLookupFn, fetchFn: async (_, init) => {
        requests++;
        if (init?.method === 'GET') return Response.json({ data: [{ id: 'qwen4-max' }] });
        if (finish === 'length') assert.equal(JSON.parse(String(init?.body)).max_tokens, requests === 2 ? 12288 : 16384);
        return Response.json({ model: qwen.OHMWATCH_LLM_MODEL, choices: [{ finish_reason: finish, message: {
          content: finish === 'stop' ? envelope.replace('"ok"', JSON.stringify(qwen.DASHSCOPE_API_KEY)) : envelope,
        } }] });
      },
    });
    assert.equal(requests, finish === 'length' ? 3 : 2);
    assert.equal(result.status, 'FAIL');
    assert.ok('reason' in result);
    assert.equal(result.reason, finish === 'stop' ? 'LLM_RESPONSE_INVALID' : 'LLM_OUTPUT_TOO_LARGE');
    assert.equal(result.liveVerified, false);
    assert.ok(!JSON.stringify(result).includes(qwen.DASHSCOPE_API_KEY));
  }
});

test('Azure deployment IDs that identify GPT reasoning use the combined token field', async () => {
  let captured: Record<string, unknown> = {};
  const provider = createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'azure',
    AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com', AZURE_OPENAI_DEPLOYMENT: 'gpt-5',
    AZURE_OPENAI_API_KEY: randomUUID() }, {
    dnsLookupFn, fetchFn: async (_, init) => {
      captured = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: envelope } }] });
    },
  });
  await provider.generate(request);
  assert.equal(captured.max_completion_tokens, 1024);
  assert.ok(!('max_tokens' in captured));
});

const groundedAnswer = { toolRequests: [], findings: [
  { stage: 'SCH', title: 'BOOT0 floats', evidence: 'BOOT0 (#44) open', designators: ['U1'], pins: ['U1.44'], nets: [] },
] };

test('grounded no-tool answer plus cross-review completes in two logical requests', async () => {
  const board = await boardSequence([groundedAnswer]);
  assert.equal(board.status, 'PASS');
  assert.equal(board.attempts, 2);
  assert.deepEqual(board.matchedTargets, ['U1']);
});

test('one correction covers bad envelope, malformed inner JSON and missing fields', async () => {
  for (const malformed of ['outer', '{"findings":[]]}', '{"findings":[]}']) {
    const board = await boardSequence([malformed, groundedAnswer]);
    assert.equal(board.status, 'PASS');
    assert.equal(board.providerAttempts, 3);
    assert.equal(board.valid, 2);
  }
});

test('failed initial schema correction still permits independent deterministic cross-review', async () => {
  const board = await boardSequence(['outer', 'outer']);
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.providerAttempts, 3);
  assert.equal(board.crossReviews, board.reviewCoverage?.cross.total);
  assert.ok(board.crossReviews >= 4);
  assert.equal(board.valid, 1);
});

test('a second malformed follow-up preserves prior grounding and cross-review without passing', async () => {
  const board = await boardSequence([{ ...groundedAnswer, toolRequests: [
    { tool: 'query_component', args: { designator: 'U1' } },
  ] }, '{"findings":[]]}', '{"findings":[]]}']);
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.providerAttempts, 4);
  assert.equal(board.crossReviews, board.reviewCoverage?.cross.total);
  assert.ok(board.crossReviews >= 4);
  assert.equal(board.grounded, 0);
  assert.equal(board.pendingGrounded, 1);
  assert.equal(board.error, 'LLM_SCHEMA_INVALID');
});

test('empty incomplete desktop refresh preserves the previous view', async () => {
  const { preservePreviousReview } = await import('../ui/src/aiReviewState.ts');
  assert.equal(preservePreviousReview(false, 0, 0), true);
  assert.equal(preservePreviousReview(undefined, 1, 0), true);
  assert.equal(preservePreviousReview(true, 0, 0), false);
  assert.equal(preservePreviousReview(false, 1, 2), false);
});

test('custom origin is absent from provider identity, audit and persisted output', async () => {
  const { mkdtempSync, readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { WorkflowStore } = await import('../src/security/approval.ts');
  const { ControlledLLMGateway } = await import('../src/llm/controlledGateway.ts');
  const host = 'private-relay.example.com';
  const provider = createLlmProviderFromEnv({ OHMWATCH_LLM_PROVIDER: 'custom', OHMWATCH_LLM_MODEL: 'demo',
    OHMWATCH_LLM_API_KEY: randomUUID(), OHMWATCH_LLM_TRUSTED_HOSTS: host, OHMWATCH_LLM_ENDPOINT: 'https://' + host + '/v1' },
  { dnsLookupFn, fetchFn: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: envelope } }] }) });
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'audit-origin-')));
  const result = await new ControlledLLMGateway({ enableAiReview: true, provider, store }).invoke({
    runId: 'host_test', taskLabel: 'CONNECTIVITY_CHECK', untrustedData: 'ping',
  });
  assert.equal(provider.providerId, 'openai-compatible:custom');
  assert.ok(result.output);
  assert.ok(!JSON.stringify(result).includes(host));
  assert.ok(!readFileSync(store.auditLogPath, 'utf8').includes(host));
  const dir = join(store.stateDir, 'llm-outputs');
  for (const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir, file), 'utf8').includes(host));
});

test('SSE reasoning renews idle only, keepalives do not, total remains bounded', async () => {
  async function run(active: boolean, total: number) {
    const provider = createLlmProviderFromEnv(qwen, { dnsLookupFn, fetchFn: async (_, init) => {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        let ticks = 0;
        const timer = setInterval(() => {
          const done = ++ticks === 6;
          const choice = done ? { finish_reason: 'stop', delta: { content: envelope } }
            : { delta: active ? { reasoning_content: 'thinking' } : {} };
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n'));
          if (done) { clearInterval(timer); controller.close(); }
        }, 55);
        init?.signal?.addEventListener('abort', () => { clearInterval(timer); controller.error(init.signal?.reason); });
      } });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    } });
    return provider.generate({ ...request, timeoutMs: 200, remainingReviewMs: total });
  }
  assert.equal((await run(true, 1500)).content, envelope);
  await assert.rejects(run(false, 1500), /LLM_TIMEOUT_IDLE/);
  await assert.rejects(run(true, 260), /LLM_TIMEOUT_TOTAL/);
});

test('matrix with a different echoed model never attributes a score to the requested identity', async () => {
  let requests = 0;
  const result = await runConfiguredMatrix({ ...configured, minidev: true, allowExternalUpload: true }, qwen,
    { dnsLookupFn, fetchFn: async (_, init) =>
    { requests++; return init?.method === 'GET' ? Response.json({ data: [{ id: 'qwen4-max' }] })
      : Response.json({ model: 'another-model', choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ ...JSON.parse(envelope), content: JSON.stringify({ findings: [
          { category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '5.0V exceeds 2.0V' },
        ] }) }),
      } }] }); } });
  assert.equal(result.liveVerified, false);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(requests, 2);
  assert.ok('reason' in result && result.reason === 'model-echo-mismatch');
});

test('tool follow-up tracks untrusted omissions, rebuttals and rejected revisions separately', async () => {
  const lead = groundedAnswer.findings[0];
  const board = await boardSequence([
    { toolRequests: [{ tool: 'query_component', args: { designator: 'U1' } }],
      findings: [lead, { ...lead, pins: ['U1.999'] }, { ...lead, title: 'Other hypothesis' }] },
    { toolRequests: [], findings: [{ ...lead, id: 'prior-2', pins: ['U1.999'] }],
      rebuttals: [{ ref: 'prior-3', evidence: 'Tool shows the pin is open.' }] },
  ]);
  assert.equal(board.candidates, 1);
  assert.equal(board.grounded, 0);
  assert.deepEqual(board.independentHitTargets, []);
  assert.deepEqual(board.pendingPriorReviews, ['PENDING_PRIOR_REVIEW SCH round 1: prior-1,prior-2,prior-3 overflow=0']);
});

test('wording diagnostics across loads exclude resistor and voltage-drop controls', () => {
  for (const load of ['Panel lamp D7', 'Optocoupler input U15']) {
    assert.ok(missingLimiterWording(load + ' has no intervening resistor'));
    assert.ok(!missingLimiterWording(load + ' has a series limiting resistor'));
    assert.ok(!missingLimiterWording(load + ' voltage drop with no intervening resistor'));
    assert.ok(!missingLimiterWording(load + ' has no intervening resistor but a series resistor on return'));
  }
});

for (const outcome of ['match', 'mismatch', 'missing', 'timeout']) {
  test('Opus single capacitor probe stops after one generation: ' + outcome, async () => {
    const model = 'claude-opus-5-6';
    const env = { OHMWATCH_LLM_PROVIDER: 'anthropic', OHMWATCH_LLM_MODEL: model, OHMWATCH_LLM_API_KEY: randomUUID() };
    const methods: string[] = [];
    const result = await runConfiguredMatrix({ ...configured, singleProbe: true }, env, {
      dnsLookupFn, fetchFn: async (_, init) => {
        methods.push(String(init?.method));
        if (init?.method === 'GET') return Response.json({ data: [{ id: model }] });
        if (outcome === 'timeout') return new Response(null, { status: 504 });
        const content = JSON.stringify({ findings: [
          { category: 'derating', designators: ['C1'], nets: ['+5V'], evidence: '5V exceeds 2V' },
        ] });
        return Response.json({ model: outcome === 'missing' ? undefined : outcome === 'match' ? model : 'other',
          stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...JSON.parse(envelope), content }) }] });
      },
    });
    assert.deepEqual(methods, ['GET', 'POST']);
    assert.equal(result.liveVerified, false);
    assert.equal(result.status, outcome === 'match' ? 'PASS' : outcome === 'timeout' ? 'FAIL' : 'UNKNOWN');
    if (outcome === 'missing' || outcome === 'mismatch') assert.ok('reason' in result && result.reason === 'model-echo-' + outcome);
    assert.ok(!('boardReview' in result && result.boardReview));
  });
}

test('cross-review rejects empty, foreign and duplicate targets while retaining accepted notes', async () => {
  for (const cross of [() => [], (rows: object[]) => [...rows, rows[0]], (rows: object[]) => [...rows.slice(1), { ...rows[0], designators: ['FOREIGN'] }]]) {
    const board = await boardSequence([groundedAnswer], cross);
    assert.equal(board.status, 'UNKNOWN');
    assert.equal(board.reviewCoverage?.cross.status, 'UNKNOWN');
    assert.deepEqual(board.matchedTargets, ['U1']);
    assert.equal(board.cacheHit, false);
  }
});

test('a three-request zero-hit or negated result cannot qualify', async () => {
  const board = await boardSequence([{ findings: [], toolRequests: [{ tool: 'query_component', args: { designator: 'U1' } }] },
    { toolRequests: [], findings: [{ ...groundedAnswer.findings[0], title: 'BOOT0 is not floating', evidence: 'No issue with BOOT0' }] }]);
  assert.equal(board.attempts, 3);
  assert.equal(board.processComplete, true);
  assert.equal(board.status, 'UNKNOWN');
  assert.deepEqual(board.independentHitTargets, []);
});

for (const failure of ['524', 'HEADERS']) test('independent 4/4 remains visible after cross ' + failure, async () => {
  const findings = [
    groundedAnswer.findings[0],
    { stage: 'SCH', designators: ['LED1'], nets: [], title: 'Missing current limiter', evidence: 'LED1 lacks series resistance' },
    { stage: 'SCH', designators: ['U2'], nets: [], title: 'V3 open', evidence: 'V3 floats' },
    { stage: 'SCH', designators: ['U3'], nets: [], title: 'Insufficient input capacitance', evidence: 'Only 200 nF' },
  ];
  const board = await boardSequence([{ toolRequests: [], findings }], () => {
    if (failure === '524') return new Response(null, { status: 524 });
    throw new DOMException('headers', 'AbortError');
  });
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.reviewCoverage?.stages.SCH?.independent, 'PASS');
  assert.equal(board.reviewCoverage?.cross.status, 'UNKNOWN');
  assert.equal(board.finalGrounded, 4);
  assert.deepEqual(board.matchedTargets, ['LED1', 'U1', 'U2', 'U3']);
  assert.equal(board.cacheHit, false);
});

test('a contradicted datasheet claim stays rejected during benchmark rescoring', async () => {
  const board = await boardSequence([{ toolRequests: [], findings: [{ ...groundedAnswer.findings[0],
    claimedSpecValue: { designator: 'U1', parameter: 'operating_v_max', valueV: 99 } }] }]);
  assert.equal(board.status, 'UNKNOWN');
  assert.equal(board.finalGrounded, 0);
  assert.deepEqual(board.independentHitTargets, []);
  assert.ok(board.evidenceRejections.some(r => r.reasons.some(reason => reason.includes('SPEC'))));
});
