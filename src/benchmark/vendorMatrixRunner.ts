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

// A bounded grammar for capacitor evidence. Bind each quantity to its owner
// before checking relations. Unknown units and ambiguous comparisons fail closed.
type Capacitor = typeof capacitorTask.components[number];
const scales: Record<string, number> = { V: 1, mV: 1e-3, kV: 1e3, F: 1, mF: 1e-3, uF: 1e-6, 'µF': 1e-6, 'μF': 1e-6, nF: 1e-9, pF: 1e-12 };
const equal = (a: number, b: number) => Math.abs(a - b) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b)) * 4;

function voltagePair(part: Capacitor) {
  const applied = Number(part.pins[0].replace(/V$/, ''));
  const spec = /^([\d.]+)(\S+)\s+([\d.]+)V$/.exec(part.value);
  if (!spec || !(applied > 0) || !(Number(spec[3]) > 0)) return;
  const rating = Number(spec[3]);
  return { applied, rating, capacitance: Number(spec[1]) * scales[spec[2]] };
}

function quantities(text: string, part: Capacitor) {
  const pair = voltagePair(part);
  if (!pair) return;
  const { applied, rating, capacitance } = pair;
  const ratio = applied / rating;
  // Tokens preserve order. In particular, a reciprocal or a reversed quotient
  // cannot prove applied/rated, even if the same two numbers appear.
  const tokens = text.replace(/(?<![\w.-])(\d+(?:\.\d+)?)\s*(%|×|x\b|times\b|[a-zA-Zµμ]*[VFAv]\b)(\s+over (?:limit|rating)|\s+recommended)?/g,
    (_, digits: string, unit: string, qualifier: string | undefined, offset: number) => {
      const n = Number(digits);
      if (!Number.isFinite(n)) return '@invalid';
      const prefix = text.slice(Math.max(0, offset - 90), offset);
      if (['%', '×', 'x', 'times'].includes(unit)) {
        if (qualifier || /\bby\s*$/i.test(prefix)) return '@invalid';
        return equal(unit === '%' ? n / 100 : n, ratio) ? '@ratio' : '@invalid';
      }
      const value = n * scales[unit];
      if (!Number.isFinite(value)) return '@invalid';
      // Classify a stated difference before matching either operand. Its
      // magnitude may coincide with the rating (for example at 200%).
      const difference = /\bexceed(?:s|ing)?\b[^;!?]*\bby\s*$/i.test(prefix) ||
        /[mk]?V\s*[-−]\s*\d+(?:\.\d+)?\s*[mk]?V\s*=\s*$/.test(prefix);
      if (difference)
        return !qualifier && unit.endsWith('V') && equal(value, applied - rating) ? '@excess' : '@invalid';
      if (unit.endsWith('F')) return !qualifier && equal(value, capacitance) ? '@cap' : '@invalid';
      if (qualifier) {
        const correct = qualifier.trim() === 'recommended' ? value > applied : equal(value, applied - rating);
        return correct ? '@derived' : '@invalid';
      }
      return equal(value, applied) ? '@supply' : equal(value, rating) ? '@rating' : '@invalid';
    });
  if (tokens.includes('@invalid') || /(?<!\w)\d+(?:\.\d+)?\s*(?:%|×|[a-zA-Zµμ]+)\b|[-−]\s*\d/.test(tokens)) return;
  if (/@rating\s*(?:exceeds?|>|above|across|\/)\s*@supply|@supply\s+(?:rated|rating)\b|@rating\s+(?:DC\s+)?supply\b/i.test(tokens)) return;
  if (/\b(?:rated|rating|rated voltage)\s*(?:(?:is|of|at|:|=)\s*)?@supply/i.test(tokens)) return;
  return { tokens, ratio };
}

// A control must carry its own applied/rated quotient and its own utilization.
// Consume the complete clause so an additional allegation cannot be ignored.
function validControl(clause: string, part: Capacitor) {
  const control = quantities(clause, part);
  if (!control || control.ratio >= 1) return false;
  const statement = control.tokens
    .replace(/^(?:by comparison,|in contrast,)\s*/i, '')
    .replace(/^C\d+\s*(?:\((?:value:\s*)?@cap\s+@rating\)\s*)?/, '')
    .replace(/\.$/, '');
  const quotient = '@supply/@rating';
  const relation = statement.replace(/\s*\/\s*/g, '/')
    .replace(/^(?:operates at|uses|is at|:)\s*/i, '')
    .replace(/@ratio\s+of\s+(?:its\s+)?rated voltage/i, '@ratio');
  return relation === quotient + ' = @ratio' || relation === '@ratio (' + quotient + ')';
}

// Advice never supplies evidence of the installed part's utilization. Only
// consume a complete optional target, with a checkable replacement calculation
// if given. Neither capacitor fixture supplies an authoritative design standard.
function suggestedUtilization(clause: string, component: Capacitor) {
  const match = /^(?:recommended|suggested)\s+(?:design target|utilization limit|derating target):?\s+(\d+(?:\.\d+)?)\s*%(?:\s*\((\d+(?:\.\d+)?)\s*V\s*\/\s*(\d+(?:\.\d+)?)\s*V\))?[.;]?$/i.exec(clause);
  if (!match) return undefined;
  const limit = Number(match[1]) / 100;
  if (!(limit > 0 && limit <= 1)) return false;
  if (match[2] === undefined) return true;
  const applied = Number(component.pins[0].replace(/V$/, ''));
  const replacement = Number(match[3]);
  return Number(match[2]) === applied && Number.isFinite(replacement) && replacement > applied &&
    equal(applied / replacement, limit);
}

function provesOvervoltage(text: string, component: Capacitor) {
  if (/@|\b(?:not|never|safe|no|within|below|under|hypothetical|if|would|could|false|incorrect|disconnected|unconnected|isolated|floating|unpowered|absent|removed|hypothetically)\b|并未|没有|不超过|安全|低于|未连接|断开|悬空/i.test(text))
    return false;
  const clauses = text.split(/(?<=[.!?;])\s+/);
  const target: string[] = [];
  let compared = false;
  let hasAdvice = false;
  for (const clause of clauses) {
    const advice = suggestedUtilization(clause, component);
    if (advice !== undefined) {
      if (!advice || hasAdvice || compared) return false;
      hasAdvice = true;
      continue;
    }
    // A claimed requirement or an ambiguous threshold must not fall through
    // to the measured-ratio parser, even when the numbers happen to agree.
    if (/\b(?:standards?|mandatory|mandates?|require[ds]?|shall|must)\b|强制|标准|必须/i.test(clause) ||
        (/%|×|\d\s*x\b/i.test(clause) && /\b(?:threshold|target|utilization limit|suggested|derating)\b|recommended\s+\d|阈值|建议/i.test(clause)))
      return false;
    const refs = new Set(clause.match(/\bC\d+\b/gi));
    if (!refs.size || (refs.size === 1 && refs.has(component.designator))) {
      if (compared) return false;
      target.push(clause);
      continue;
    }
    const other = capacitorTask.components.find(c => refs.has(c.designator));
    if (!other || refs.size !== 1 || compared || !isDeepStrictEqual(other.pins, component.pins)) return false;
    if (!validControl(clause, other)) return false;
    compared = true;
  }
  const result = quantities(target.join(' '), component);
  if (!result || result.ratio <= 1) return false;
  const { tokens } = result;
  if (/@ratio\s+of\s+(?:the\s+)?(?:applied|supply|@supply)|@rating\s*\/|\/\s*@supply|@supply\s*(?:<|=)\s*@rating/i.test(tokens)) return false;
  // Consume directed equations before testing prose. A valid comparison
  // elsewhere cannot rescue a reversed or incomplete equation.
  const equation = /@supply\s*\/\s*@rating\s*=\s*@ratio|@supply\s*[-−]\s*@rating\s*=\s*@excess/g;
  const remainder = tokens.replace(equation, '@verified');
  if (/@(?:supply|rating)\s*(?:\/|[-−])\s*@|@(?:supply|rating)\s*=\s*@excess|\bby\s+@(?:supply|rating)/i.test(remainder))
    return false;
  const multiple = /@supply\s*(?:is|=)\s*@ratio\s+(?:of\s+)?(?:its\s+)?@rating\s+rat(?:ing|ed voltage)\b/i;
  const direct = /@rating\s+rating\s+on\s+@supply|@supply\s*(?:exceeds?|>|above|greater than|超过|高于)\s*(?:(?:its|the)\s+)?@rating/i;
  const across = /@supply\s+(?:continuously\s+)?across\s+(?:a\s+)?@rating\s+(?:rated\s+)?capacitor\b/i;
  const applying = /applying\s+@supply\s+to\s+(?:a\s+)?@rating\s+rated capacitor\b/i;
  const stated = /@cap\s+@rating/.test(tokens) && /@supply\s+(?:DC\s+)?(?:external\s+)?supply\b/i.test(tokens);
  const fraction = /@ratio\s+(?:of\s+)?(?:(?:the|its|C\d+'s|capacitor's)\s+)*(?:(?:@rating\s+)?(?:rating|rated voltage))\b/i.test(tokens);
  return remainder.includes('@verified') || multiple.test(tokens) || direct.test(tokens) || across.test(tokens) || applying.test(tokens) || (stated && fraction);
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

// Keep the historical evidence score independent of the whole-response
// constraint. A valid comparison is still a second reference for strict mode.
export function scoreCapacitorReview(content: string, summary: string) {
  const score = scoreFindings(content);
  const parsed = JSON.parse(content);
  const targets = capacitorTask.components.filter(part => {
    const pair = voltagePair(part);
    return pair && pair.applied > pair.rating;
  });
  const target = targets.length === 1 ? targets[0].designator : undefined;
  const visible = JSON.stringify({ summary, content: parsed });
  const refs = [...visible.matchAll(/\b[A-Z]{1,5}\d+[A-Z]?\b/gi)].map(m => m[0]);
  const singleDevice = !!target && refs.length > 0 && refs.every(ref => ref === target);
  // A second fault alleged in a summary/title contradicts a sole finding.
  // Check references by clause so a healthy comparison is not the subject.
  const contradictsFinding = (text: string) => text.split(/[,;.!?]\s+/).some(clause => {
    const owners = [...clause.matchAll(/\bC\d+\b/gi)].map(m => m[0]);
    if (owners.some(ref => ref !== target))
      return !/\b(?:adequate(?:ly)?|healthy|safe|unaffected|normal)\b/i.test(clause) ||
        /\b(?:not|faulty|damaged|underrated)\b/i.test(clause);
    return /\b(?:no (?:fault|overvoltage)|not overstressed|within rating)\b/i.test(clause);
  });
  const evidence = score.tp === 1 && score.fp === 0 && typeof summary === 'string' && !contradictsFinding(summary) &&
    typeof (parsed.findings[0].title ?? '') === 'string' &&
    !contradictsFinding(parsed.findings[0].title ?? '');
  return { score, evidence, singleDevice, strict: evidence && singleDevice };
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
      const { score, strict } = scoreCapacitorReview(output.payload.content, output.payload.summary);
      if (!strict) return { ...base, status: 'FAIL', reason: 'incorrect-result' };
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
