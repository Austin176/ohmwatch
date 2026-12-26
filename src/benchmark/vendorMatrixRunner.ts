// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import template from '../../benchmarks/vendor-matrix/ledger.template.json' with { type: 'json' };
import { ControlledLLMGateway } from '../llm/controlledGateway.ts';
import { createLlmProviderFromEnv } from '../llm/providerFactory.ts';
import { LlmGatewayError, LlmCircuitBreaker } from '../llm/providerErrors.ts';
import { getVendorPreset, type LlmVendorPreset } from '../llm/vendorRegistry.ts';
import { WorkflowStore } from '../security/approval.ts';

export const capacitorTask = {
  components: [
    { designator: 'C1', value: '10uF 2V', pins: ['+5V', 'GND'] },
    { designator: 'C2', value: '100nF 25V', pins: ['+5V', 'GND'] },
  ],
  nets: ['+5V', 'GND'], alreadyDetectedByLayer1: [],
};
const taskHash = createHash('sha256').update(JSON.stringify(capacitorTask)).digest('hex');
const vendors = ['deepseek', 'qwen', 'zhipu', 'moonshot', 'anthropic', 'gemini'].map(id => getVendorPreset(id)!);
const statuses = [401, 402, 403, 429];
const mockKey = 'offline-fixture-secret-317246';
const answer = JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'Capacitor overvoltage',
  content: JSON.stringify({ findings: [{ ruleId: 'AI-SEMANTIC-CAP', category: 'derating', severity: 'high',
    title: 'Overvoltage', designators: ['C1'], nets: ['+5V', 'GND'], evidence: '5V exceeds 2V', suggestion: 'Use 10V rating' }] }) });

// Accept a direct comparison or an explicit applied-voltage/rating pair.
// Co-occurrence of two voltages alone is insufficient.
function provesOvervoltage(text: string, component: typeof capacitorTask.components[number]) {
  const applied = Number(component.pins[0].replace(/V$/, ''));
  const rating = Number(component.value.match(/([\d.]+)V$/)?.[1]);
  if (!(applied > rating) || /@|\b(?:not|never|safe|no|within|below|under|hypothetical|if|would|could|false|incorrect)\b|并未|没有|不超过|安全|低于/i.test(text))
    return false;
  for (const [ref] of text.matchAll(/\bC\d+\b/gi)) if (ref.toUpperCase() !== component.designator) return false;
  if (/\b(?:disconnected|unconnected|isolated|floating|unpowered|absent|removed|hypothetically)\b|未连接|断开|悬空/i.test(text))
    return false;

  // Distinguish proposed replacements and a stated excess from actual terminal voltages.
  const normalized = text.replace(/(?<![\w.-])(\d+(?:\.\d+)?)\s*V\b(\s+over limit|\s+recommended)?/gi,
    (_, volts, qualifier) => {
      const value = Number(volts);
      if (qualifier) {
        const correct = /recommended/i.test(qualifier) ? value > applied : value === applied - rating;
        return correct ? '@derived' : '@invalid';
      }
      return value === applied ? '@supply' : value === rating ? '@rating' : '@invalid';
    });
  const reversed = /@rating\s*(?:exceeds?|>|above|across)\s*@supply|@supply\s+(?:rated|rating)\b|@rating\s+(?:DC\s+)?supply\b/i;
  const conflictingRating = /\b(?:rated|rating|rated voltage)\s*(?:(?:is|of|at|:|=)\s*)?@supply/i;
  if (normalized.includes('@invalid') || reversed.test(normalized) || conflictingRating.test(normalized))
    return false;

  let ratio = false;
  for (const [, amount, unit] of text.matchAll(/(?<![\w.-])(\d+(?:\.\d+)?)\s*(%|x|×)\s+(?:of\s+)?(?:(?:the|its|capacitor's)\s+)*rated voltage/gi)) {
    if (Number(amount) !== (unit === '%' ? 100 : 1) * applied / rating) return false;
    ratio = true;
  }
  const direct = /@rating\s+rating\s+on\s+@supply|@supply\s*(?:exceeds?|>|above|greater than|超过|高于)\s*(?:(?:its|the)\s+)?@rating/i;
  const across = /@supply\s+(?:continuously\s+)?across\s+(?:a\s+)?@rating\s+(?:rated\s+)?capacitor\b/i;
  const applying = /applying\s+@supply\s+to\s+(?:a\s+)?@rating\s+rated capacitor\b/i;
  const statedValues = text.includes(component.value) && /@supply\s+(?:DC\s+)?(?:external\s+)?supply\b/i.test(normalized);
  return direct.test(normalized) || across.test(normalized) || applying.test(normalized) || (ratio && statedValues);
}

export function scoreFindings(content: string) {
  const { findings } = JSON.parse(content);
  if (!Array.isArray(findings) || findings.length > 8) throw new Error('Invalid findings');
  let tp = 0;
  for (const f of findings) {
    if (!Array.isArray(f?.designators) || !Array.isArray(f.nets) || typeof f.evidence !== 'string')
      throw new Error('Missing grounding');
    if (f.category === 'derating' && f.designators.length === 1 &&
        capacitorTask.components.some(c => c.designator === f.designators[0] &&
          f.nets.includes(c.pins[0]) && f.nets.every((net: string) => c.pins.includes(net)) &&
          provesOvervoltage(f.evidence, c))) tp = 1;
  }
  return { tp, fp: findings.length - tp, fn: 1 - tp, precision: tp / Math.max(1, findings.length), recall: tp };
}

function mockTransport(v: LlmVendorPreset, status: number, count: { calls: number }): typeof fetch {
  return async (url, init) => {
    count.calls++;
    const google = v.protocol === 'gemini', claude = v.protocol === 'anthropic';
    const path = google ? '/models/' + v.defaultModel + ':streamGenerateContent?alt=sse' : claude ? '/messages' : '/chat/completions';
    const headers = new Headers(init?.headers);
    const auth = headers.get(google ? 'x-goog-api-key' : claude ? 'x-api-key' : 'authorization');
    const body = JSON.parse(String(init?.body));
    if (String(url) !== v.baseUrl + path || init?.method !== 'POST' || init.redirect !== 'manual' ||
        auth !== (google || claude ? mockKey : ['Bearer', mockKey].join(' ')) ||
        (claude && headers.get('anthropic-version') !== '2023-06-01') ||
        (!google && body.model !== v.defaultModel) || String(init.body).includes(mockKey) ||
        !JSON.stringify(body.contents ?? body.messages).includes('10uF 2V')) throw new Error('Invalid request');
    if (status !== 200) return new Response('denied ' + mockKey, { status });
    if (google) return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: answer }] } }] });
    if (claude) return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: answer } }] });
  };
}

async function runVendor(v: LlmVendorPreset, live: boolean, store: WorkflowStore) {
  const key = live ? process.env[v.apiKeyEnv]?.trim() : mockKey;
  const base = { vendor: v.id, model: v.defaultModel, protocol: v.protocol };
  if (!key) return { ...base, status: 'UNKNOWN', reason: 'missing-key' };
  const env = { OHMWATCH_LLM_PROVIDER: v.id, OHMWATCH_LLM_MODEL: v.defaultModel, [v.apiKeyEnv]: key };
  const checked: number[] = [];
  try {
    for (const status of live ? [200] : [...statuses, 200]) {
      const count = { calls: 0 };
      const provider = createLlmProviderFromEnv(env, live ? undefined : {
        fetchFn: mockTransport(v, status, count), dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      });
      const gateway = new ControlledLLMGateway({ provider, store, enableAiReview: true, knownSecrets: [key],
        budget: { maxRetries: 0 } });
      const breaker = new LlmCircuitBreaker();
      const invoke = async () => {
        if (breaker.snapshot().open) return;
        return gateway.invoke({ runId: 'matrix_' + v.id + '_' + status,
          taskLabel: 'CIRCUIT_SEMANTIC_REVIEW', untrustedData: capacitorTask });
      };
      if (status !== 200) {
        try {
          await invoke();
          throw new Error('HTTP error accepted');
        } catch (e) {
          if (!(e instanceof LlmGatewayError) || e.statusCode !== status || !e.circuitBreakerTripped ||
              e.message.includes(key) || e.guidance?.includes(key)) throw e;
          if (breaker.trip(status).code !== e.code) throw new Error('Incorrect diagnostic');
        }
        await invoke();
        if (count.calls !== 1) throw new Error('Breaker failed');
        checked.push(status);
        continue;
      }
      const output = (await invoke())?.output;
      if (!output || (!live && count.calls !== 1)) throw new Error('Missing response');
      const score = scoreFindings(output.payload.content);
      if (score.tp !== 1 || score.fp) return { ...base, status: 'FAIL', reason: 'incorrect-result' };
      if (!live && readFileSync(store.auditLogPath, 'utf8').includes(key)) throw new Error('Mock verification failed');
      return { ...base, status: 'PASS', score, breakerChecks: checked };
    }
  } catch (err) {
    const code = err instanceof LlmGatewayError ? err.statusCode : undefined;
    return { ...base, status: 'FAIL', reason: code && statuses.includes(code) ? 'HTTP-' + code : 'gateway-or-validation' };
  }
  throw new Error('Missing task');
}

type Row = Awaited<ReturnType<typeof runVendor>>;
function ledger(mode: 'mock' | 'live', rows: Row[]) {
  const passed = rows.filter(r => r.status === 'PASS').length;
  return { schemaVersion: 1, task: 'capacitor-derating-v1', taskHash, mode,
    liveVerified: mode === 'live' && passed === vendors.length, passed, rows };
}

// Reconstruct from allowlisted values so no arbitrary strings, paths or provider payloads enter the ledger.
export function validateLedger(input: ReturnType<typeof ledger>) {
  if (input.mode !== 'mock' && input.mode !== 'live') throw new Error('Invalid mode');
  const rows = vendors.map((v, i) => {
    const row = input.rows[i];
    const base = { vendor: v.id, model: v.defaultModel, protocol: v.protocol };
    if (row.status === 'UNKNOWN' && input.mode === 'live') return { ...base, status: 'UNKNOWN', reason: 'missing-key' };
    if (row.status === 'FAIL' && 'reason' in row && ['gateway-or-validation', 'incorrect-result', ...statuses.map(n => 'HTTP-' + n)].includes(row.reason))
      return { ...base, status: 'FAIL', reason: row.reason };
    if (!('score' in row)) throw new Error('Missing score');
    const { tp, fp } = row.score;
    if (tp !== 1 || fp !== 0) throw new Error('Invalid score');
    return { ...base, status: 'PASS', breakerChecks: input.mode === 'mock' ? statuses : [],
      score: { tp, fp, fn: 1 - tp, precision: tp / Math.max(1, tp + fp), recall: tp } };
  });
  if (!isDeepStrictEqual(input, ledger(input.mode, rows))) throw new Error('Invalid ledger');
}

export async function runVendorMatrix({ live = false, allowPaid = false } = {}) {
  if (live !== allowPaid || typeof live !== 'boolean') throw new Error('Live requires --live --allow-paid');
  if (!isDeepStrictEqual(template, { schemaVersion: 1, task: 'capacitor-derating-v1', mode: 'mock',
    liveVerified: false, rows: vendors.map(v => ({ vendor: v.id, status: 'UNKNOWN' })) })) throw new Error('Invalid template');
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'ohm-matrix-')));
  const rows = [];
  for (const v of vendors) rows.push(await runVendor(v, live, store));
  const report = ledger(live ? 'live' : 'mock', rows);
  validateLedger(report);
  return report;
}
