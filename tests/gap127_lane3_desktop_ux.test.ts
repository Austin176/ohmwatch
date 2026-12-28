// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionFindingsByTier, summarizeRisks } from '../ui/src/lib/findingTiers.ts';
import { plainFinding, plainStatus } from '../ui/src/lib/plainLanguage.ts';
import { scanMessageCode, statusMessage } from '../ui/src/lib/updateState.ts';
import type { Finding } from '../ui/src/types/workbench.ts';
import { englishBringupText, localizedReportDownload, renderInteractiveHtmlReport } from '../src/report/interactiveHtml.ts';
import type { ScanReportData } from '../src/report/markdown.ts';

const pcb: Finding = {
  ruleId: 'PCB-HIGH-SPEED-RETURN-PATH', title: 'Return path', designators: [], nets: ['SWDIO'],
  conclusion: 'RISK', severity: 'high', stage: 'PCB', authority: 'L1', evidence: 'L1', factSources: ['eda_direct'],
};

test('PCB review preserves the RISK severities without promoting an unproven FAIL', () => {
  const findings: Finding[] = [pcb, pcb, { ...pcb, severity: 'medium' },
    { ...pcb, severity: 'medium', ruleId: 'PCB-DECOUPLING-LOOP-DISTANCE' }];
  const grouped = partitionFindingsByTier([...findings, { ...pcb, conclusion: 'FAIL', factSources: [] }]);
  assert.equal(grouped.hardFails.length, 0);
  const { risks, counts } = summarizeRisks(grouped.advisoriesAndNotices);
  assert.deepEqual(risks, findings);
  assert.deepEqual([counts.high, counts.medium], [2, 2]);
  assert.equal(summarizeRisks(findings.filter(f => f.ruleId === pcb.ruleId)).risks.length, 3);
});

test('UNKNOWN generic supplies use structured evidence, independent of title or language', () => {
  for (const locale of ['zh', 'en'] as const) {
    const f = { ruleId: 'ELEC-POWER-COVERAGE-NOTICE', title: '需要明确电源网 VCC 的工作电压', nets: ['VCC'] };
    for (const net of ['VCC', 'VDD', 'V+', 'PWR', 'VPP']) {
      const advice = plainFinding({ ...f, title: '', nets: [net] }, 'UNKNOWN', locale);
      assert.match(advice.why, /3\.3V.*5V/);
      assert.match(advice.next, /设计电压|intended voltage/);
    }
    for (const net of ['VCC_5V', 'VDDIO', '+3V3']) {
      assert.deepEqual(plainFinding({ ...f, nets: [net] }, 'UNKNOWN', locale), plainStatus('UNKNOWN', locale));
    }
    assert.deepEqual(plainFinding(f, 'PASS', locale), plainStatus('PASS', locale));
  }
});

test('wrapped archive errors expose safe codes and localized recovery actions only', () => {
  for (const code of ['EPRO2_ARCHIVE_SIZE_INVALID', 'EPRO2_ZIP_DIRECTORY_MISSING', 'CORRUPT_ARCHIVE', 'OFFLINE_NO_EVIDENCE']) {
    const safe = scanMessageCode('request_failed', 'private-path ' + code, 500);
    assert.equal(safe, code);
    assert.match(statusMessage('zh', safe), /导出/);
    assert.match(statusMessage('en', safe), /export/i);
    assert.doesNotMatch(statusMessage('en', safe), /private-path/);
  }
  assert.equal(scanMessageCode(null, 'private-path', 500), 'scan_failed');
});

test('probe guidance preserves ground, net, polarity and measurement limits', () => {
  assert.equal(englishBringupText('VBUS_5V 对 GND 断电测短路'), 'Power off · check VBUS_5V to GND for shorts');
  assert.match(englishBringupText('目标 5V（允许 4.75V ~ 5.25V）'), /5V.*4\.75V.*5\.25V/);
  assert.match(englishBringupText('请核实同域回流路径和地焊盘，确认前禁止接线或上电。'), /before connecting or powering/);
});

test('localized HTML uses the same sanitized snapshot offline, including client-side controls', () => {
  const report: ScanReportData = {
    tool: 'OhmWatch', version: '1.3.0', mode: 'offline-readonly', semanticModel: null,
    project: { name: 'Sample', capturedAt: '2026-12-28T00:00:00Z', netlistSource: 'epro2_schema',
      formatValidationProblems: 0, componentCount: 1, netCount: 1, nativeDrcExecuted: false,
      schDrcPassed: false, schDrcStrictPassed: false, schDrcItemCount: 0, pcbDrcState: 'skipped', pcbDrcCount: 0,
      coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 } },
    summary: { total: 1, deterministicCount: 1, semanticCount: 0, critical: 0, high: 1, medium: 0, low: 0, autoFixable: 0 },
    findings: [{ ruleId: 'ELEC-POWER-COVERAGE-NOTICE', stage: 'SCH', authority: 'L2', conclusion: 'UNKNOWN',
      category: 'electrical', title: '需要明确电源网 VCC 的工作电压', severity: 'high', designators: ['U1'], nets: ['VCC'],
      evidence: '网络 VCC 缺少可信电压证据，依赖该电压的结论无法验证。', suggestion: 'Check <script> for encoding',
      datasheetUrl: 'https://example.com/spec.pdf', autoFixable: false }],
  };
  const server = renderInteractiveHtmlReport(report);
  for (const locale of ['zh', 'en'] as const) {
    const html = renderInteractiveHtmlReport(report, { locale });
    assert.equal(localizedReportDownload(server, locale), html);
    assert.match(html, locale === 'en' ? /lang="en"/ : /lang="zh-CN"/);
    assert.doesNotMatch(html, /(?:href|src)="https?:|Check <script>/);
    assert.ok(html.includes('ELEC-POWER-COVERAGE-NOTICE'));
    const client = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(client);
    assert.doesNotThrow(() => new Function(client));
    if (locale === 'en') {
      assert.match(html, /Confirm the intended voltage of VCC/);
      assert.match(client, /No matching|No matches/);
      assert.doesNotMatch(client, /[一-龥]/);
    }
  }
});
