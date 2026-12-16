// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { assessReviewStatus, type ReviewCollection } from '../src/analyzer/reviewStatus.ts';
import type { AuditCoverage, AuditFinding } from '../src/analyzer/types.ts';
import { hardenPathPermissions, verifyWindowsAclOutput } from '../src/security/approval.ts';
import { assertPublicDownloadUrl, downloadPublicResource, isPublicIpv4 } from '../src/security/publicDownload.ts';

const complete: ReviewCollection = { netlistSource: 'jlceda_netlist_v2', schDrcPassed: true, schDrcStrictPassed: true, pcbDrcState: 'pass', coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 2, pagesScanned: 2 } };
const clear: AuditCoverage = { unknownRailNets: [], unknownSupplySpecs: [], unknownCapRated: [] };
const finding: AuditFinding = { ruleId: 'TEST', category: 'electrical', severity: 'high', title: 'test', designators: ['U1'], nets: ['VCC'], evidence: 'test', suggestion: 'test', autoFixable: false, conclusion: 'FAIL' };

test('zero findings does not imply complete collection or coverage', () => {
  assert.equal(assessReviewStatus(complete, [], clear).state, 'NO_KNOWN_FINDINGS');
  assert.equal(assessReviewStatus(complete, []).state, 'INCOMPLETE');
  for (const p of [{...complete, coverage: undefined}, {...complete, netlistSource: 'canvas_fallback'}, {...complete, schDrcDegraded: true}, {...complete, pcbDrcState: 'apiFailed'}, {...complete, pcbDrcApiFailures: ['error']}, {...complete, coverage: {...complete.coverage!, pagesScanned: 1}}]) {
    assert.equal(assessReviewStatus(p, [], clear).state, 'INCOMPLETE');
  }
});
test('confirmed and native failures take priority, evidence gaps remain visible', () => {
  const status = assessReviewStatus({...complete, pcbDrcState: 'error'}, [finding], {...clear, unknownRailNets: ['VIN']});
  assert.equal(status.state, 'ISSUES_FOUND'); assert.ok(status.collectionIssues.length); assert.ok(status.evidenceGaps.length);
  assert.equal(assessReviewStatus({...complete, schDrcStrictPassed: false}, [], clear).state, 'ISSUES_FOUND');
  assert.equal(assessReviewStatus({...complete, formatValidationProblems: 1}, [], clear).state, 'ISSUES_FOUND');
});
test('conditional risks and unknown values are not a manufacturing pass', () => {
  assert.equal(assessReviewStatus(complete, [{...finding, conclusion:'RISK'}], clear).state, 'REVIEW_REQUIRED');
  assert.equal(assessReviewStatus(complete, [], {...clear, unknownCapRated:['C1']}).state, 'INCOMPLETE');
  assert.equal(assessReviewStatus(complete, [], {...clear, skippedByRule: { TEST: 1 }}).state, 'INCOMPLETE');
});
test('missing conclusion or UNKNOWN never infers ISSUES_FOUND from severity alone', () => {
  const missingConclusion = assessReviewStatus(complete, [{ ...finding, severity: 'critical', conclusion: undefined }], clear);
  assert.equal(missingConclusion.state, 'INCOMPLETE');
  assert.ok(missingConclusion.evidenceGaps.includes('UNKNOWN_FINDING_CONCLUSION'));

  const explicitUnknown = assessReviewStatus(complete, [{ ...finding, severity: 'high', conclusion: 'UNKNOWN' }], clear);
  assert.equal(explicitUnknown.state, 'INCOMPLETE');
  assert.ok(explicitUnknown.evidenceGaps.includes('UNKNOWN_FINDING_CONCLUSION'));

  const mixedWithFail = assessReviewStatus(complete, [finding, { ...finding, severity: 'critical', conclusion: undefined }], clear);
  assert.equal(mixedWithFail.state, 'ISSUES_FOUND');
  assert.ok(mixedWithFail.evidenceGaps.includes('UNKNOWN_FINDING_CONCLUSION'));
});
test('download rejects private, special-use and non-IPv4 destinations', () => {
  for (const ip of ['0.0.0.0','127.0.0.1','10.2.3.4','172.31.0.1','192.168.1.2','100.64.0.1','169.254.169.254','192.0.2.1','198.18.1.1','198.51.100.3','203.0.113.2','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1']) assert.equal(isPublicIpv4(ip), false, ip);
  assert.equal(isPublicIpv4('8.8.8.8'), true);
  for (const url of ['http://127.1','http://2130706433','http://0x7f000001','http://[::1]','http://localhost.','http://foo.internal','https://user:pass@example.com','http://example.com:8080','file:///etc/passwd']) assert.throws(() => assertPublicDownloadUrl(url));
  assert.equal(assertPublicDownloadUrl('https://example.com/a.pdf#page=1').toString(), 'https://example.com/a.pdf');
});
test('download rejects blocked input before attempting network connection', async () => {
  await assert.rejects(downloadPublicResource('http://169.254.169.254/', {maxBytes: 100, timeoutMs: 1000}), /安全限制/);
  await assert.rejects(downloadPublicResource('https://example.com/', {maxBytes: 0, timeoutMs: 1000}), /Invalid download limits/);
});

import { buildMarkdownReport, buildInteractiveHtmlReport, loadSavedModelConfig, saveModelConfigToStorage } from '../ui/src/lib/workbenchStorage.ts';
import type { ScanRecord as UiScanRecord } from '../ui/src/types/workbench.ts';
test('legacy zero-finding exports do not certify safety or reveal source path', () => {
  const scan: UiScanRecord = { scanId:'s', projectId:'p', projectPath:'C:\\secret\\p.epro2', sourceHash:'abc', createdAt:'2026-12-09', findings:[] };
  const md = buildMarkdownReport(scan,'default');
  const html = buildInteractiveHtmlReport(scan,'default');
  for (const report of [md,html]) { assert.match(report,/请复扫/); assert.match(report,/不构成打样许可/); assert.doesNotMatch(report,/放心|全部审查通过|secret/); }
});
test('HTML report rejects executable datasheet links', () => {
  const scan: UiScanRecord = { scanId:'s', projectId:'p', projectPath:'x', sourceHash:'abc', createdAt:'2026-12-09', findings:[{ruleId:'x', severity:'high', title:'<script>bad</script>', designators:[], nets:[], datasheetUrl:'javascript:alert(1)'}] };
  const report = buildInteractiveHtmlReport(scan,'default');
  assert.doesNotMatch(report,/href="javascript:/); assert.match(report,/&lt;script&gt;bad/);
});
test('model key is session-only and legacy plaintext is removed', () => {
  const values = new Map<string,string>([['ohmwatch_ui_model_config',JSON.stringify({apiKey:'legacy-secret',model:'custom'})]]);
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v)}});
  try {
    const cfg=loadSavedModelConfig(); assert.equal(cfg.apiKey,''); assert.equal(cfg.model,'custom');
    assert.doesNotMatch(values.get('ohmwatch_ui_model_config')!,/legacy-secret/);
    saveModelConfigToStorage({...cfg,apiKey:'new-secret'}); assert.doesNotMatch(values.get('ohmwatch_ui_model_config')!,/new-secret/);
  } finally { if (previous) Object.defineProperty(globalThis,'localStorage',previous); else Reflect.deleteProperty(globalThis,'localStorage'); }
});

test('Windows elevated ACL hardening strips explicit BUILTIN\\Administrators ACE and workflows/Tauri CSP stay valid', () => {
  if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'ow-acl-admin-'));
    try {
      const grantAdmin = spawnSync('icacls', [dir, '/grant:r', '*S-1-5-32-544:(OI)(CI)F'], { encoding: 'utf-8', timeout: 10_000 });
      assert.equal(grantAdmin.status, 0, grantAdmin.stderr || grantAdmin.stdout);
      const hardened = hardenPathPermissions(dir, true);
      assert.equal(hardened.applied, true, hardened.detail);
      const readBack = spawnSync('icacls', [dir], { encoding: 'utf-8', timeout: 10_000 });
      assert.equal(readBack.status, 0);
      assert.doesNotMatch(readBack.stdout, /BUILTIN\\Administrators/i);
      const verified = verifyWindowsAclOutput(dir, readBack.stdout, userInfo().username);
      assert.equal(verified.ok, true, verified.reason);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const wf of ['.github/workflows/release-windows.yml', '.github/workflows/ci.yml']) {
    const lines = readFileSync(wf, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (/^\s*if\s*:/.test(line)) {
        assert.doesNotMatch(line, /\bsecrets\./, `${wf} step/job if: must not reference secrets directly`);
      }
    }
  }

  const tauriConf = JSON.parse(readFileSync('ui/src-tauri/tauri.conf.json', 'utf8')) as { app: { security: { csp: string } } };
  assert.match(tauriConf.app.security.csp, /http:\/\/127\.0\.0\.1:\*/);
});
