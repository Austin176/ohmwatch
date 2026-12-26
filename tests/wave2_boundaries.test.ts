import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import { readFrames, MAX_FRAME, validFields, writeFrame, ToolPages } from '../src/mcp/frames.ts';
import { pinnedOptions } from '../src/llm/providers/transport.ts';
import { assertResolvedEndpointNotPrivate } from '../src/llm/providerConfig.ts';
import { LLM_VENDOR_PRESETS } from '../src/llm/vendorRegistry.ts';
import { FALLBACK_CATALOG } from '../ui/server/languageModel.ts';
import { createReviewProvider, resolveReviewProviderMeta } from '../ui/server/aiReviewAdapter.ts';

test('MCP oversized frame discarded before the next request, fields counted as UTF-8', async () => {
  const frames = [];
  for await (const frame of readFrames((async function* () {
    yield Buffer.alloc(MAX_FRAME, 97);
    yield Buffer.from('a\n{}\n');
  })())) frames.push(frame);
  assert.deepEqual(frames, [null, '{}']);
  assert.equal(validFields({ field: '测'.repeat(50000) }), false);
});

test('MCP per-tool continuation and drain preserve exact JSON', async () => {
  const pages = new ToolPages();
  const value = { findings: ['测'.repeat(200000), 'tail'] };
  let page = JSON.parse(pages.start('review', value));
  const parts: Buffer[] = [];
  assert.equal(page.total, Buffer.byteLength(JSON.stringify(value)));
  assert.throws(() => pages.next('other', page.next));
  for (;;) {
    parts.push(Buffer.from(page.data, 'base64'));
    if (!page.truncated) break;
    page = JSON.parse(pages.next('review', page.next));
  }
  assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), value);
  let flushed = false;
  const output = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) {
    setImmediate(() => { flushed = true; done(); });
  } });
  await writeFrame(output, page);
  assert.equal(flushed, true);
});

test('verified address is pinned while TLS verification remains enabled', async () => {
  let calls = 0;
  const address = await assertResolvedEndpointNotPrivate(new URL('https://example.org'), async () => [
    { address: calls++ ? '127.0.0.1' : '93.184.216.34' },
  ]);
  const options = pinnedOptions(address);
  options.lookup('example.org', {}, (_, ip, family) => {
    assert.equal(ip, '93.184.216.34');
    assert.equal(family, 4);
  });
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(calls, 1);
});

test('desktop offline catalog matches registry and cross provider clears primary reasoning settings', () => {
  assert.deepEqual(FALLBACK_CATALOG.map(p => [p.id,p.protocol,p.baseUrl,p.envKey]),
    LLM_VENDOR_PRESETS.map(p => [p.id,p.protocol,p.baseUrl,p.apiKeyEnv]));
  assert.equal(resolveReviewProviderMeta({ provider: 'alibaba' }, FALLBACK_CATALOG).providerId, 'qwen');
  assert.equal(resolveReviewProviderMeta({ provider: 'google' }, FALLBACK_CATALOG).providerId, 'gemini');
  const cfg = { provider: 'openai', model: 'gpt-4o-mini', reasoningEffort: 'xhigh', apiKey: 'fixture' };
  const meta = resolveReviewProviderMeta(cfg, FALLBACK_CATALOG);
  assert.doesNotThrow(() => createReviewProvider(cfg, meta, { timeoutMs: 1000, maxOutputTokens: 1024 },
    { OHMWATCH_LLM_REASONING_EFFORT: 'xhigh' }, true));
});
