// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { renderInteractiveHtmlReport } from '../src/report/interactiveHtml.ts';
import type { ScanReportData } from '../src/report/markdown.ts';

function sample(locale: 'zh' | 'en') {
  const report: ScanReportData = {
    tool: 'OhmWatch', version: '1.3.0', mode: 'offline-readonly', semanticModel: null,
    project: { name: 'Lab', capturedAt: '2026-12-29', netlistSource: 'epro2_schema',
      formatValidationProblems: 0, componentCount: 1, netCount: 1, nativeDrcExecuted: false,
      schDrcPassed: false, schDrcStrictPassed: false, schDrcItemCount: 0, pcbDrcState: 'skipped', pcbDrcCount: 0,
      coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 } },
    summary: { total: 4, deterministicCount: 4, semanticCount: 0, critical: 0, high: 0, medium: 0, low: 4, autoFixable: 0 },
    findings: (['FAIL','RISK','UNKNOWN','UNKNOWN'] as const).map((conclusion, i) => ({
      ruleId: i === 1 ? 'DFM-JLCPCB-SMT-EXTENDED' : 'CHECK-' + i, conclusion,
      stage: 'SCH', category: 'electrical', severity: 'low', designators: ['C1'], nets: ['VBUS'],
      title: i === 1 ? '立创 SMT 扩展库阻容需核对贴装费用' : 'Review C1',
      evidence: i === 1 ? 'BOM 中有 1 颗扩展库阻容，已识别 1 款料号（C123）。' : 'C1 < 5V', suggestion: 'Measure VBUS', autoFixable: false, datasheetUrl: 'https://example.com/spec',
    })),
  };
  return renderInteractiveHtmlReport(report, { locale, snapshot: { boardId: 'B',
    components: [{ designator: 'C1', partNumber: 'MLCC', pins: [{ number: '1', name: 'A', net: 'VBUS' }] }],
    nets: [{ name: 'VBUS', pins: [{ designator: 'C1', pinNumber: '1', pinName: 'A' }] }],
  } });
}

test('gate counts conclusions independently of severity and separates plans from verification', () => {
  const html = sample('zh');
  assert.match(html, /id="ow-block">1</);
  assert.match(html, /id="ow-risk">1</);
  assert.match(html, /id="ow-unknown">2</);
  assert.match(html, /基础库报价/);
  assert.match(html, /含 SMT 基础库比价 · 1/);
  assert.equal(html.match(/class="ow-plan"/g)?.length, 4);
  assert.match(html, /投板前复核签字清单/);
  const stamp = { classList: { toggle() {} }, textContent: '' };
  const context = { document: { getElementById: (id: string) => id === 'ow-stamp' ? stamp : {} },
    DATA: { findings: [{ id: 'a', conclusion: 'FAIL' }, { id: 'b', conclusion: 'UNKNOWN' }] },
    checkedSet: new Set<string>(), plannedSet: new Set(['a']) };
  const gate = html.slice(html.indexOf('function updateGate()'), html.indexOf('function saveChecked()'));
  const update = () => runInNewContext(gate + 'updateGate()', context);
  update();
  assert.match(stamp.textContent, /待解除阻断/);
  context.checkedSet.add('a');
  update();
  assert.match(stamp.textContent, /投板放行就绪/);
  context.DATA.findings = [];
  context.checkedSet.clear();
  update();
  assert.doesNotMatch(stamp.textContent, /就绪/);
});

test('English offline report switches density and embeds no Han or remote resources', () => {
  const html = sample('en');
  assert.doesNotMatch(html, /\p{Script=Han}|https?:\/\/|\bfetch\(|XMLHttpRequest/iu);
  assert.match(html, /id="ow-view-btn"/);
  assert.match(html, /\[data-view="engineer"\] .card:not\(.selected\) .card-body/);
  assert.match(html, /Beginner view/);
  assert.match(html, /#09090b/);
  assert.match(html, /#fafafa/);
});

test('AI brief copies sanitized evidence, parts and connected pins without a key', () => {
  const html = sample('en');
  assert.equal(html.match(/class="btn ow-ai"/g)?.length, 4);
  const DATA = JSON.parse(html.match(/application\/json">([\s\S]*?)<\/script>/)![1]);
  const client = html.slice(html.indexOf('function copyBrief('), html.indexOf("bindClick('ow-sign'"));
  let text = '';
  runInNewContext(client + 'copyBrief(DATA.findings[0])', {
    DATA, boardsById: { B: DATA.boards[0] }, copyText: (s: string) => { text = s; },
  });
  const brief = JSON.parse(text.slice(text.indexOf('{')));
  assert.equal(brief.finding.evidence, 'C1 < 5V');
  assert.deepEqual(brief.connections, [['VBUS', [['C1', '1', 'A']]]]);
  assert.equal(brief.parts[0][1], 'MLCC');
  assert.doesNotMatch(text, /example\.com/);
});
