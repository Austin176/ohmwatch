// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import type { AuditFinding } from '../src/analyzer/types.ts';
import type { ScanRecord } from '../src/security/approval.ts';
import { computeBucketMetrics, type EvaluatedSampleResult } from '../src/bench/metrics.ts';
import { canReuseScanSnapshot, SNAPSHOT_CACHE_SCHEMA_VERSION } from '../src/application/scan.ts';
import { checkLocalRequest, readBoundedJson } from '../ui/server/requestGuard.ts';

const finding = (net: string, des = 'U1'): AuditFinding => ({ ruleId: 'R', category: 'electrical', severity: 'high', title: 'test', designators: [des], nets: [net], evidence: 'unverified text', suggestion: 'test', autoFixable: false });
const sample = (overrides: Partial<EvaluatedSampleResult> = {}): EvaluatedSampleResult => ({sampleId: 'case', bucket: 'holdout', groundTruthComplete: true, expectedDefects: [], reportedFindings: [], coverage: { unknownRailNets: [], unknownSupplySpecs: [], unknownCapRated: [] }, durationMs: 1, ...overrides});
const metrics = (s: EvaluatedSampleResult) => computeBucketMetrics('holdout', [s], 'test');

test('benchmark: exact net identity prevents 15V being matched as 5V; zero F1 is a real result', () => {
  const m = metrics(sample({expectedDefects: [{ruleId:'R',net:'5V'}],reportedFindings:[finding('15V')]}));
  assert.deepEqual([m.tp,m.fp,m.fn,m.f1],[0,1,1,0]);
});
test('benchmark: ambiguous expected defects use one-to-one maximum matching', () => {
  const m = metrics(sample({expectedDefects: [{ruleId:'R'}, {ruleId:'R', designator:'U1'}],reportedFindings:[finding('5V'),finding('5V','U2')]}));
  assert.deepEqual([m.tp,m.fp,m.fn],[2,0,0]);
});
test('benchmark: unaudited evidence remains null, validates evidence count and bucket', () => {
  assert.equal(metrics(sample({reportedFindings:[finding('5V')]})).evidenceAccuracy,null);
  assert.equal(metrics(sample({reportedFindings:[finding('5V')],evidenceValidCount:0})).evidenceAccuracy,0);
  assert.throws(()=>metrics(sample({reportedFindings:[finding('5V')],evidenceValidCount:2})),/Invalid evidence/);
  assert.throws(()=>metrics(sample({bucket:'synthetic'})),/bucket mismatch/);
});
test('scan cache: never reuse changed sources, different projects or degraded snapshots', () => {
  const fingerprint = 'eda-binary-fingerprint-v1';
  const cached = {projectPath:'/board',sourceHash:'hash',edaExecuted:true,snapshotCacheSchemaVersion:SNAPSHOT_CACHE_SCHEMA_VERSION,edaBinaryFingerprint:fingerprint,snapshot:{netlistSource:'jlceda_netlist_v2',schDrcStrictPassed:true,pcbDrcState:'passed',coverage:{boardsTotal:1,boardsScanned:1,pagesTotal:1,pagesScanned:1}}} as ScanRecord;
  assert.equal(canReuseScanSnapshot(cached,'/board','hash',fingerprint),true);
  assert.equal(canReuseScanSnapshot(cached,'/board','hash','different-eda-binary'),false);
  assert.equal(canReuseScanSnapshot(cached,'/board','hash'),false);
  assert.equal(canReuseScanSnapshot({...cached,snapshotCacheSchemaVersion:SNAPSHOT_CACHE_SCHEMA_VERSION - 1},'/board','hash',fingerprint),false);
  assert.equal(canReuseScanSnapshot(cached,'/board','different',fingerprint),false);
  assert.equal(canReuseScanSnapshot(cached,'/other','hash',fingerprint),false);
  for (const incomplete of [{coverage:undefined}, {coverage:{boardsTotal:0,boardsScanned:0,pagesTotal:0,pagesScanned:0}}, {schDrcStrictPassed:undefined}, {pcbDrcState:'empty'}, {pcbDrcApiFailures:['failed']}]) {
    assert.equal(canReuseScanSnapshot({...cached,snapshot:{...cached.snapshot,...incomplete} as ScanRecord['snapshot']},'/board','hash',fingerprint),false);
  }
  assert.equal(canReuseScanSnapshot({...cached,snapshot:{...cached.snapshot,netlistSource:'canvas_fallback'}},'/board','hash',fingerprint),false);
  assert.equal(canReuseScanSnapshot({...cached,snapshot:{...cached.snapshot,coverage:{boardsTotal:1,boardsScanned:1,pagesTotal:2,pagesScanned:1}}},'/board','hash',fingerprint),false);
});
test('local API: reject foreign Origin, DNS rebinding Host and form POST', () => {
  const h = {host:'127.0.0.1:4317','content-type':'application/json'};
  assert.equal(checkLocalRequest({...h,origin:'http://localhost:5173'},4317,'POST'),null);
  assert.equal(checkLocalRequest({...h,origin:'http://tauri.localhost'},4317,'POST'),null);
  assert.equal(checkLocalRequest({...h,origin:'https://evil.example'},4317,'POST'),'Untrusted Origin');
  assert.equal(checkLocalRequest({...h,host:'evil.example:4317'},4317,'GET'),'Untrusted Host');
  assert.equal(checkLocalRequest({...h,'content-type':'text/plain'},4317,'POST'),'Expected application/json');
  assert.equal(checkLocalRequest({...h,'sec-fetch-site':'cross-site'},4317,'GET'),'Cross-site request blocked');
});
function req(chunks: string[], headers = {}): IncomingMessage {
  return Object.assign(Readable.from(chunks.map(c=>Buffer.from(c))), {headers}) as unknown as IncomingMessage;
}
test('local API: reject malformed/array JSON and actual or declared oversized body', async () => {
  assert.deepEqual(await readBoundedJson(req(['{"ok":true}']),30),{ok:true});
  await assert.rejects(readBoundedJson(req(['[]']),30),{status:400});
  await assert.rejects(readBoundedJson(req(['{']),30),{status:400});
  await assert.rejects(readBoundedJson(req(['123','456']),5),{status:413});
  await assert.rejects(readBoundedJson(req(['{}'],{'content-length':'100'}),5),{status:413});
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existingPathWithin, registeredFilePath, githubOpenCommand } from '../ui/server/requestGuard.ts';
test('local asset reads require exact registration and real containment', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ow-assets-'));
  try {
    const root = join(tmp, 'board'); mkdirSync(root);
    const image = join(root, 'preview.png'), privateFile = join(tmp, 'private.png');
    writeFileSync(image, 'image'); writeFileSync(privateFile, 'private');
    const registry = new Map([[image, realpathSync(image)]]);
    assert.equal(registeredFilePath(image, registry), realpathSync(image));
    assert.equal(registeredFilePath(privateFile, registry), null);
    assert.equal(existingPathWithin(privateFile, root), false);
    if (process.platform !== 'win32') {
      rmSync(image); symlinkSync(privateFile, image);
      assert.equal(existingPathWithin(image, root), false);
      assert.equal(registeredFilePath(image, registry), null);
    }
  } finally { rmSync(tmp, { recursive:true, force:true }); }
});
test('external URL opening uses structured arguments, not a shell', () => {
  const command = githubOpenCommand('https://github.com/Austin176/ohmwatch/issues/new?title=a&body=b', 'win32');
  assert.deepEqual(command, {executable:'explorer.exe',args:['https://github.com/Austin176/ohmwatch/issues/new?title=a&body=b']});
  for (const raw of ['http://github.com/a','https://github.com.evil.test','https://user@github.com/a','https://github.com:444/a','file:///tmp/a']) assert.equal(githubOpenCommand(raw), null);
});

test('benchmark: unmatched findings on partially annotated boards remain unconfirmed', () => {
  const m = metrics(sample({groundTruthComplete:false, expectedDefects:[{ruleId:'R',net:'5V'}], reportedFindings:[finding('5V'),finding('15V')]}));
  assert.deepEqual([m.tp,m.fp,m.fn,m.unconfirmedFindingCount,m.precision,m.recall,m.f1],[1,0,0,1,null,1,null]);
});

import { checkSessionToken } from '../ui/server/requestGuard.ts';
test('local API: session token required on /api/* except /api/health and OPTIONS', () => {
  const secret = 'test-session-token-0123456789abcdef';
  const healthUrl = new URL('http://127.0.0.1:4317/api/health');
  const apiUrl = new URL('http://127.0.0.1:4317/api/scan');
  const staticUrl = new URL('http://127.0.0.1:4317/index.html');
  const imageUrl = new URL(`http://127.0.0.1:4317/api/image?path=a.png&token=${secret}`);
  const pdfUrl = new URL(`http://127.0.0.1:4317/api/datasheet/pdf/${'a'.repeat(64)}?token=${secret}`);

  assert.equal(checkSessionToken({}, healthUrl, 'GET', secret), null);
  assert.equal(checkSessionToken({}, apiUrl, 'OPTIONS', secret), null);
  assert.equal(checkSessionToken({}, staticUrl, 'GET', secret), null);

  assert.equal(checkSessionToken({}, apiUrl, 'POST', secret), 'Missing or invalid session token');
  assert.equal(checkSessionToken({ 'x-ohmwatch-token': 'wrong' }, apiUrl, 'POST', secret), 'Missing or invalid session token');
  assert.equal(checkSessionToken({ 'x-ohmwatch-token': secret }, apiUrl, 'POST', secret), null);

  assert.equal(checkSessionToken({}, new URL(`http://127.0.0.1:4317/api/examples?token=${secret}`), 'GET', secret), 'Missing or invalid session token');
  assert.equal(checkSessionToken({}, imageUrl, 'GET', secret), null);
  assert.equal(checkSessionToken({}, pdfUrl, 'GET', secret), null);
  assert.equal(checkSessionToken({}, imageUrl, 'POST', secret), 'Missing or invalid session token');
});
