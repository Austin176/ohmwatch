// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { transformSync } from 'esbuild';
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

test('Rev2 English offline exports have no Han text or external resources with either preflight setting', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lane3-'));
  const token = randomUUID();
  const child = spawn(process.execPath, [resolve('ui/server/index.ts')], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: root, USERPROFILE: root, OHMWATCH_STATE_DIR: join(root, 'state'),
      OHMWATCH_UI_PORT: '0', OHMWATCH_TAURI_MODE: '1', OHMWATCH_SESSION_TOKEN: token },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const [line] = await once(createInterface({ input: child.stdout }), 'line', { signal: AbortSignal.timeout(30000) });
  assert.match(line, /^OHMWATCH_UI_PORT=\d+$/);
  const projectPath = resolve('showcase/stm32f103-minidev/rev2');
  async function post(route: string, body: object) {
    const res = await fetch(`http://127.0.0.1:${line.split('=')[1]}/api/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ohmwatch-token': token },
      body: JSON.stringify({ projectPath, ...body }), signal: AbortSignal.timeout(100000),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  for (const simPreflight of [false, true]) {
    const { scan } = await post('scan', { engine: 'offline', simPreflight });
    assert.equal(Boolean(scan.simulationPreflight), simPreflight);
    const { html } = await post('report', { scanId: scan.scanId, sourceHash: scan.sourceHash, format: 'html', locale: 'en' });
    assert.ok(html.includes('lang="en"'));
    assert.equal(html.includes('id="ow-preflight"'), simPreflight);
    assert.equal(html.match(/\p{Script=Han}/gu)?.length ?? 0, 0);
    assert.equal(html.match(/\b(?:href|src|srcset|action|poster)\s*=\s*["']?(?:https?:)?\/\//gi)?.length ?? 0, 0);
    assert.ok(html.includes('Comparable named schematic endpoints 117/117'));
    if (simPreflight) assert.ok(html.includes('Function: UNKNOWN'));
  }
});

test('LED evidence retains the actual nets and uncertainty in English', () => {
  const hooks = registerHooks({
    load(url, context, next) {
      if (!url.endsWith('.tsx')) return next(url, context);
      const { code } = transformSync(readFileSync(new URL(url)), { loader: 'tsx', jsx: 'automatic', format: 'esm' });
      return { format: 'module', source: code, shortCircuit: true };
    },
  });
  try {
    const { localizeFindingDisplay } = createRequire(import.meta.url)('../ui/src/lib/i18n.tsx');
    for (const evidence of [
      '检测到 LED D1 直接接入 +3V3 与 GND，回路中未串联限流电阻。',
      '检测到 LED D1 引脚直接接入了 +3V3 与 GND，回路中未串联限流电阻。',
      'LED D1 接入 VCC、GND。两端直连电源与地，回路中未串联限流电阻。VCC 的电压未知。',
      'LED D1 接入 IO、GND。无法确认唯一电流路径或恒流驱动方式。',
    ]) {
      const conclusion = evidence.startsWith('LED') ? 'UNKNOWN' : 'FAIL';
      const finding = { ...pcb, ruleId: 'ELEC-LED-CURRENT-LIMIT', conclusion, evidence };
      const en = localizeFindingDisplay(finding, 'en');
      assert.match(en.evidence, /D1.*GND/);
      assert.equal(en.evidence.match(/\p{Script=Han}/gu)?.length ?? 0, 0);
      if (evidence.includes('VCC')) assert.match(en.evidence, /VCC.*unknown/i);
      assert.equal(localizeFindingDisplay(finding, 'zh').evidence, evidence);
    }
  } finally {
    hooks.deregister();
  }
});
