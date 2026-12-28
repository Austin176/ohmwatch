// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { ScanReportData } from '../src/report/markdown.ts';
import {
  INTERACTIVE_HTML_LIMITS,
  renderInteractiveHtmlReport,
  type InteractiveHtmlSnapshotBoard,
} from '../src/report/interactiveHtml.ts';
import {
  extractSafeBasename,
  OFFLINE_REPORT_CSP,
  redactLocalPaths,
  redactReportSecrets,
  safeExternalLink,
  safeJsonForHtmlScript,
  sanitizeRecordRecursive,
} from '../src/report/sanitize.ts';

function makeBaseReport(overrides?: Partial<ScanReportData>): ScanReportData {
  return {
    tool: 'OhmWatch',
    version: '1.2.0',
    mode: 'offline-readonly',
    project: {
      name: 'Demo_PowerBoard',
      capturedAt: '2026-12-25T10:00:00.000Z',
      netlistSource: 'epro2_schema',
      formatValidationProblems: 0,
      componentCount: 3,
      netCount: 3,
      nativeDrcExecuted: false,
      schDrcPassed: true,
      schDrcStrictPassed: true,
      schDrcItemCount: 0,
      pcbDrcState: 'skipped',
      pcbDrcCount: 0,
      coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
    },
    semanticModel: null,
    summary: {
      total: 1,
      deterministicCount: 1,
      semanticCount: 0,
      critical: 1,
      high: 0,
      medium: 0,
      low: 0,
      autoFixable: 0,
    },
    findings: [
      {
        ruleId: 'ELEC-CAP-DERATING',
        category: 'derating',
        severity: 'critical',
        stage: 'SCH',
        authority: 'L1',
        conclusion: 'FAIL',
        title: '电容耐压裕量不足',
        designators: ['C1'],
        nets: ['VBUS_5V'],
        evidence: 'C1 额定 6.3V 接在 5V 电源轨，低于 1.5x 降额要求',
        suggestion: '更换为 10V 或 16V X7R 电容',
        datasheetUrl: 'https://example.com/datasheets/cap.pdf',
        autoFixable: false,
      },
    ],
    ...overrides,
  };
}

function extractEmbeddedJson(html: string): Record<string, unknown> {
  const m = html.match(/<script id="ohmwatch-report-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(m, 'embedded JSON script block must exist');
  return JSON.parse(m[1]) as Record<string, unknown>;
}

test('sanitize.ts and interactiveHtml.ts have zero node:* runtime imports', () => {
  for (const rel of ['src/report/sanitize.ts', 'src/report/interactiveHtml.ts']) {
    const src = readFileSync(rel, 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must be browser-safe with zero node:* imports`);
  }
});

test('sanitization redacts secrets, tokens, Windows/UNC/POSIX paths, and policyPath directories', () => {
  const secretSamples = [
    'Bearer eyJhbGciOiJIUzI1NiJ9.secret_tok',
    'Authorization: Basic dXNlcjpwYXNz',
    'x-api-key=my-super-secret-header',
    'X-OhmWatch-Token: local_session_999999',
    'sk-proj-1234567890abcdef123456',
    'AIzaSyD-1234567890abcdefghij',
    'ghp_1234567890abcdef1234567890abcdef1234',
    'xoxb-1234567890-abcdef123456',
    'https://api.example.com/v1?token=topsecret123&api_key=abc99999',
  ];
  for (const s of secretSamples) {
    const redacted = redactReportSecrets(s);
    assert.ok(redacted.includes('[REDACTED_SECRET]'), `expected secret redaction for: ${s} -> ${redacted}`);
    assert.doesNotMatch(redacted, /eyJhbGci|dXNlcjpwYXNz|my-super-secret|local_session_999999|sk-proj-|AIzaSyD|ghp_1234|xoxb-1234|topsecret123|abc99999/);
  }

  const pathSamples = [
    'open C:\\Users\\Alice\\Desktop\\secret_board.epro2 failed',
    'loaded E:/antigravity/private/project.eprj3',
    'unc \\\\fileserver\\hw-team\\board.epro2',
    'uri file:///C:/Users/Alice/board.html',
    'posix /Users/alice/projects/board.eprj3 and /home/bob/work/x.json',
    'system /etc/passwd /var/log/app.log /tmp/run123 /workspace/secret/a.ts',
  ];
  for (const p of pathSamples) {
    const redacted = redactLocalPaths(p);
    assert.ok(redacted.includes('[REDACTED_PATH]'), `expected path redaction for: ${p}`);
    assert.doesNotMatch(redacted, /Alice|fileserver|antigravity|\/Users\/alice|\/home\/bob|\/etc\/passwd|\/workspace\/secret/);
  }

  assert.equal(extractSafeBasename('C:\\Users\\Alice\\secret\\ohmwatch.policy.json'), 'ohmwatch.policy.json');
  assert.equal(extractSafeBasename('/home/bob/boards/Rev2.epro2'), 'Rev2.epro2');

  const cleanedObj = sanitizeRecordRecursive({
    projectPath: 'C:\\secret\\proj.epro2',
    sourcePath: '/Users/alice/proj.epro2',
    sourceDir: '/tmp/gerber',
    packageData: { huge: true },
    apiKey: 'sk-123456789012',
    crossReviewApiKey: 'sk-987654321098',
    baseUrl: 'https://internal.local/v1',
    envKey: 'OPENAI_API_KEY',
    'X-OhmWatch-Token': 'tok_12345678',
    toolCalls: [{ tool: 'read', args: { path: '/etc/passwd' } }],
    isolatedContainerDir: 'C:\\Users\\Alice\\iso',
    publishedOutputDir: 'C:\\Users\\Alice\\pub',
    exportedEpro2Path: 'C:\\Users\\Alice\\out.epro2',
    openablePath: 'C:\\Users\\Alice\\open.epro2',
    policyPath: 'C:\\Users\\Alice\\secret\\custom.policy.json',
    safeNote: 'ok',
  }) as Record<string, unknown>;
  assert.equal(cleanedObj.policyPath, 'custom.policy.json');
  assert.equal(cleanedObj.safeNote, 'ok');
  for (const forbidden of [
    'projectPath',
    'sourcePath',
    'sourceDir',
    'packageData',
    'apiKey',
    'crossReviewApiKey',
    'baseUrl',
    'envKey',
    'X-OhmWatch-Token',
    'toolCalls',
    'isolatedContainerDir',
    'publishedOutputDir',
    'exportedEpro2Path',
    'openablePath',
  ]) {
    assert.equal(forbidden in cleanedObj, false, `${forbidden} must be stripped`);
  }

  // Full HTML report end-to-end redaction check
  const report = makeBaseReport({
    project: {
      ...makeBaseReport().project,
      name: 'C:\\Users\\Alice\\SecretClient\\MainBoard_Rev2.epro2',
    },
    activePolicy: {
      source: 'explicit-file',
      policyPath: 'C:\\Users\\Alice\\SecretClient\\ohmwatch.policy.json',
      presetName: 'mcu-mainboard',
      policy: {
        schemaVersion: 1,
        preset: 'mcu-mainboard',
        rules: { capDeratingFactor: 1.5, i2cPullupPolicy: 'required', smtExtendedCheck: true, usbcRoleOverride: 'auto' },
        autofix: { allowedKinds: [], preferredPackage: '0603', i2cPullupValue: '4.7k', placementMode: 'hybrid' },
        waivers: [],
      },
    },
    findings: [
      {
        ...makeBaseReport().findings[0],
        evidence: 'Failed reading C:\\Users\\Alice\\secret.json with Bearer secret_token_xyz and sk-test1234567890',
        suggestion: 'See /home/alice/notes.md',
      },
    ],
  });
  const html = renderInteractiveHtmlReport(report, { knownSecrets: ['custom_secret_value'] });
  assert.ok(html.includes('MainBoard_Rev2.epro2'));
  assert.ok(html.includes('ohmwatch.policy.json'));
  assert.doesNotMatch(html, /SecretClient|Users\\Alice|\/home\/alice|secret_token_xyz|sk-test1234567890/);
});

test('XSS, </script> injection, executable links, CSP, zero external assets, and zero innerHTML', () => {
  assert.equal(safeExternalLink('javascript:alert(1)'), null);
  assert.equal(safeExternalLink('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeExternalLink('file:///etc/passwd'), null);
  assert.equal(safeExternalLink('https://user:pass@example.com/a.pdf'), null);
  assert.equal(safeExternalLink('https://example.com/a.pdf'), 'https://example.com/a.pdf');

  const escapedJson = safeJsonForHtmlScript({ evil: '</script><script>alert(1)</script>&\u2028\u2029' });
  assert.doesNotMatch(escapedJson, /<\/script>/i);
  assert.doesNotMatch(escapedJson, /[<>]/);
  assert.ok(escapedJson.includes('\\u003c/script\\u003e'));

  const xssReport = makeBaseReport({
    findings: [
      {
        ruleId: 'XSS-1',
        category: 'electrical',
        severity: 'high',
        stage: 'SCH',
        conclusion: 'FAIL',
        title: '</script><script>alert("xss")</script>',
        designators: ['U1<img src=x onerror=alert(1)>'],
        nets: ['VCC&<script>'],
        evidence: '<svg onload=alert(1)> \u2028\u2029',
        suggestion: 'fix </script> safely',
        datasheetUrl: 'javascript:alert(1)',
        autoFixable: false,
      },
      {
        ruleId: 'LINK-2',
        category: 'dfm',
        severity: 'low',
        stage: 'PCB',
        conclusion: 'RISK',
        title: 'Valid link item',
        designators: ['R1'],
        nets: ['GND'],
        evidence: 'ok',
        suggestion: 'ok',
        datasheetUrl: 'https://example.com/ok.pdf',
        autoFixable: false,
      },
    ],
  });
  const html = renderInteractiveHtmlReport(xssReport);

  // Exact offline CSP meta tag
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${OFFLINE_REPORT_CSP}" />`));
  // Zero external asset references
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.doesNotMatch(html, /<img[^>]+src=["']https?:/i);
  assert.doesNotMatch(html, /url\(\s*['"]?https?:/i);
  // Zero raw XSS payloads or executable links
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /<script>alert\("xss"\)<\/script>/i);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/i);
  assert.doesNotMatch(html, /<svg onload=alert\(1\)>/i);
  assert.ok(html.includes('href="https://example.com/ok.pdf"'));
  // Embedded JSON parses cleanly and preserves escaped text
  const payload = extractEmbeddedJson(html);
  assert.equal((payload.findings as Array<{ title: string }>)[0].title, '</script><script>alert("xss")</script>');

  // Client script uses safe DOM APIs only
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'must have exactly one inline client script block');
  const clientJs = scriptMatches[0][1];
  assert.doesNotMatch(clientJs, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(/);
});

test('multi-board snapshot enforces strict boardId isolation for shared designators', () => {
  const multiSnap: InteractiveHtmlSnapshotBoard = {
    projectName: 'DualBoardSystem',
    boards: [
      {
        boardId: 'board-power',
        boardName: 'Power Board',
        components: [{ designator: 'U1', partNumber: 'LM2596', value: '5V' }],
        nets: [{ name: 'VIN_12V', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VIN' }] }],
      },
      {
        boardId: 'board-mcu',
        boardName: 'MCU Board',
        components: [{ designator: 'U1', partNumber: 'STM32F103C8T6', value: 'MCU' }],
        nets: [{ name: 'VDD_3V3', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VDD' }] }],
      },
    ],
  };
  const report = makeBaseReport({
    findings: [
      {
        boardId: 'board-power',
        ruleId: 'ELEC-PWR-1',
        category: 'electrical',
        severity: 'critical',
        stage: 'SCH',
        conclusion: 'FAIL',
        title: 'Power board U1 issue',
        designators: ['U1'],
        nets: ['VIN_12V'],
        evidence: 'Power board evidence',
        suggestion: 'Fix power board',
        autoFixable: false,
      },
      {
        boardId: 'board-mcu',
        ruleId: 'ELEC-MCU-1',
        category: 'electrical',
        severity: 'high',
        stage: 'SCH',
        conclusion: 'RISK',
        title: 'MCU board U1 issue',
        designators: ['U1'],
        nets: ['VDD_3V3'],
        evidence: 'MCU board evidence',
        suggestion: 'Fix MCU board',
        autoFixable: false,
      },
    ],
  });
  const html = renderInteractiveHtmlReport(report, { snapshot: multiSnap });
  assert.ok(html.includes('data-board-btn="board-power"'));
  assert.ok(html.includes('data-board-btn="board-mcu"'));
  assert.ok(html.includes('data-board="board-power"'));
  assert.ok(html.includes('data-board="board-mcu"'));
  const payload = extractEmbeddedJson(html) as {
    boards: Array<{ boardId: string; components: Array<[number, string]> }>;
    findings: Array<{ boardId: string; title: string }>;
  };
  assert.equal(payload.boards.length, 2);
  assert.equal(payload.boards[0].boardId, 'board-power');
  assert.equal(payload.boards[0].components[0][1], 'LM2596');
  assert.equal(payload.boards[1].boardId, 'board-mcu');
  assert.equal(payload.boards[1].components[0][1], 'STM32F103C8T6');
  assert.equal(payload.findings[0].boardId, 'board-power');
  assert.equal(payload.findings[1].boardId, 'board-mcu');
});

test('large board (>=500 parts, >=20,000 traces) renders <500ms, <3MB, preserves priority targets, and discloses truncation', () => {
  const compCount = 520;
  const traceCount = 22_000;
  const padCount = 9_000;
  const viaCount = 5_600;
  const copperCount = 1_800;

  const components: NonNullable<InteractiveHtmlSnapshotBoard['components']> = [];
  const nets: NonNullable<InteractiveHtmlSnapshotBoard['nets']> = [];
  const pcbComponents: NonNullable<InteractiveHtmlSnapshotBoard['pcbComponents']> = [];
  for (let i = 0; i < compCount; i++) {
    const des = i === compCount - 1 ? 'U519' : `R${i + 1}`;
    components.push({
      designator: des,
      partNumber: i % 10 === 0 ? 'STM32F405RGT6' : 'RC0603FR-0710KL',
      value: '10k',
      footprint: '0603',
    });
    pcbComponents.push({
      designator: des,
      layer: 1,
      xMil: (i % 25) * 120,
      yMil: Math.floor(i / 25) * 120,
    });
  }
  for (let i = 0; i < 120; i++) {
    nets.push({
      name: i === 0 ? 'GND' : i === 1 ? '3V3' : i === 119 ? 'NET_CRITICAL_519' : `SIG_${i}`,
      pins: [
        { designator: `R${(i % 200) + 1}`, pinNumber: '1', pinName: '1' },
        { designator: i === 119 ? 'U519' : `R${((i + 1) % 200) + 1}`, pinNumber: '2', pinName: '2' },
      ],
    });
  }

  const pcbTraceSegments: NonNullable<InteractiveHtmlSnapshotBoard['pcbTraceSegments']> = [];
  for (let i = 0; i < traceCount; i++) {
    const isCritical = i === traceCount - 1;
    pcbTraceSegments.push({
      net: isCritical ? 'NET_CRITICAL_519' : `SIG_${(i % 117) + 2}`,
      layer: (i % 4) + 1,
      x1Mil: (i % 200) * 15.123,
      y1Mil: Math.floor(i / 200) * 12.456,
      x2Mil: ((i % 200) + 1) * 15.123,
      y2Mil: Math.floor(i / 200) * 12.456,
      widthMil: 6,
    });
  }
  const pcbPads: NonNullable<InteractiveHtmlSnapshotBoard['pcbPads']> = [];
  for (let i = 0; i < padCount; i++) {
    const isCritical = i === padCount - 1;
    pcbPads.push({
      designator: isCritical ? 'U519' : `R${(i % 500) + 1}`,
      pinNumber: String((i % 8) + 1),
      net: isCritical ? 'NET_CRITICAL_519' : `SIG_${(i % 117) + 2}`,
      layer: (i % 2) + 1,
      xMil: (i % 150) * 20,
      yMil: Math.floor(i / 150) * 20,
      padWidthMil: 24,
      padHeightMil: 30,
    });
  }
  const pcbVias: NonNullable<InteractiveHtmlSnapshotBoard['pcbVias']> = [];
  for (let i = 0; i < viaCount; i++) {
    pcbVias.push({
      net: i === viaCount - 1 ? 'NET_CRITICAL_519' : `SIG_${(i % 117) + 2}`,
      xMil: (i % 100) * 30,
      yMil: Math.floor(i / 100) * 30,
      diameterMil: 24,
      holeDiameterMil: 12,
    });
  }
  const pcbCopperAreas: NonNullable<InteractiveHtmlSnapshotBoard['pcbCopperAreas']> = [];
  for (let i = 0; i < copperCount; i++) {
    pcbCopperAreas.push({
      net: i % 2 === 0 ? 'GND' : 'SIG_10',
      layer: (i % 2) + 1,
      bboxMil: { minX: i, minY: i, maxX: i + 50, maxY: i + 50 },
    });
  }

  const bigSnap: InteractiveHtmlSnapshotBoard = {
    projectName: 'LargeBoard_520Parts',
    components,
    nets,
    pcbBoardOutlineMil: { minX: 0, minY: 0, maxX: 3200, maxY: 2600 },
    pcbTraceSegments,
    pcbPads,
    pcbVias,
    pcbCopperAreas,
    pcbComponents,
  };
  const bigReport = makeBaseReport({
    project: {
      ...makeBaseReport().project,
      name: 'LargeBoard_520Parts',
      componentCount: compCount,
      netCount: nets.length,
    },
    findings: [
      {
        ruleId: 'PCB-TRACE-WIDTH',
        category: 'dfm',
        severity: 'critical',
        stage: 'PCB',
        conclusion: 'FAIL',
        title: 'U519 关键走线过细',
        designators: ['U519'],
        nets: ['NET_CRITICAL_519'],
        evidence: 'NET_CRITICAL_519 走线宽度不足',
        suggestion: '加粗至 15mil',
        autoFixable: false,
      },
    ],
  });

  const t0 = performance.now();
  const html = renderInteractiveHtmlReport(bigReport, { snapshot: bigSnap });
  const elapsedMs = performance.now() - t0;
  const sizeBytes = Buffer.byteLength(html, 'utf8');

  assert.ok(elapsedMs < 500, `large board render took ${elapsedMs.toFixed(1)}ms, expected <500ms`);
  assert.ok(sizeBytes < 3 * 1024 * 1024, `large board HTML size ${sizeBytes} bytes exceeds 3MB`);
  assert.ok(html.includes('已裁剪显示'), 'must explicitly disclose geometry truncation');

  const payload = extractEmbeddedJson(html) as {
    boards: Array<{
      netNames: string[];
      desNames: string[];
      pcb: {
        traces: Array<[number, number, number, number, number, number, number]>;
        pads: Array<[number, number, number, number, number, number, number, number, string]>;
        vias: Array<[number, number, number, number, number]>;
        copper: Array<[number, number, number, number, number, number]>;
        truncation: { truncated: boolean; traces: [number, number]; pads: [number, number]; vias: [number, number]; copper: [number, number] };
      };
    }>;
  };
  const b0 = payload.boards[0];
  assert.equal(b0.pcb.truncation.truncated, true);
  assert.deepEqual(b0.pcb.truncation.traces, [INTERACTIVE_HTML_LIMITS.maxTraces, traceCount]);
  assert.deepEqual(b0.pcb.truncation.pads, [INTERACTIVE_HTML_LIMITS.maxPads, padCount]);
  assert.deepEqual(b0.pcb.truncation.vias, [INTERACTIVE_HTML_LIMITS.maxVias, viaCount]);
  assert.deepEqual(b0.pcb.truncation.copper, [INTERACTIVE_HTML_LIMITS.maxCopper, copperCount]);

  // Priority finding's trace and pad placed at end of input must be retained
  const critNetIdx = b0.netNames.indexOf('NET_CRITICAL_519');
  const critDesIdx = b0.desNames.indexOf('U519');
  assert.ok(critNetIdx >= 0 && critDesIdx >= 0);
  assert.ok(b0.pcb.traces.some((tr) => tr[6] === critNetIdx), 'priority trace must be retained under cap');
  assert.ok(b0.pcb.pads.some((pd) => pd[6] === critDesIdx), 'priority pad must be retained under cap');
});

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function startTestUiServer(stateDir: string, token: string) {
  const chosenPort = await findFreePort();
  const child = spawn(process.execPath, ['ui/server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      OHMWATCH_UI_PORT: String(chosenPort),
      OHMWATCH_SESSION_TOKEN: token,
      OHMWATCH_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('UI server startup timed out: ' + stderr)), 15_000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      if (buf.includes('127.0.0.1:') || buf.includes('listening') || buf.includes('running')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`UI server exited early (${code}): ${stderr}`));
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${chosenPort}`,
    stop: async () => {
      if (!child.killed) child.kill();
      await new Promise<void>((r) => child.once('exit', () => r()));
    },
  };
}

test('POST /api/report supports format: "html" with tamper checks and preserves markdown default', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'ow-html-report-srv-'));
  const token = 'test-html-report-token-123456';
  const srv = await startTestUiServer(stateDir, token);
  t.after(async () => {
    await srv.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const target = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const headers = {
    'Content-Type': 'application/json',
    'X-OhmWatch-Token': token,
  };

  const scanResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ projectPath: target }),
  });
  assert.equal(scanResp.status, 200);
  const scanJson = (await scanResp.json()) as { scan: { scanId: string; sourceHash: string } };
  assert.ok(scanJson.scan.scanId);

  // 1. Default format stays markdown
  const mdResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectPath: target,
      scanId: scanJson.scan.scanId,
      sourceHash: scanJson.scan.sourceHash,
    }),
  });
  assert.equal(mdResp.status, 200);
  const mdJson = (await mdResp.json()) as { markdown?: string; filename: string; scanId: string };
  assert.ok(typeof mdJson.markdown === 'string' && mdJson.markdown.includes('# OhmWatch'));
  assert.match(mdJson.filename, /\.md$/);

  // 2. format: 'html' returns interactive offline HTML with CSP, embedded JSON, and no local path leak
  const htmlResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectPath: target,
      scanId: scanJson.scan.scanId,
      sourceHash: scanJson.scan.sourceHash,
      format: 'html',
    }),
  });
  assert.equal(htmlResp.status, 200);
  const htmlJson = (await htmlResp.json()) as { html?: string; filename: string; scanId: string };
  assert.equal(htmlJson.scanId, scanJson.scan.scanId);
  assert.match(htmlJson.filename, /\.html$/);
  assert.ok(typeof htmlJson.html === 'string' && htmlJson.html.includes('<!doctype html>'));
  assert.ok(htmlJson.html.includes(OFFLINE_REPORT_CSP));
  assert.ok(!htmlJson.html.includes(target), 'exported HTML must never leak local projectPath');
  assert.ok(!htmlJson.html.includes(token), 'exported HTML must never leak session token');
  const parsed = extractEmbeddedJson(htmlJson.html);
  assert.ok(Array.isArray(parsed.boards) && parsed.boards.length >= 1);

  assert.match(htmlJson.html, /<html lang="zh-CN">/);
  const english = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectPath: target, scanId: scanJson.scan.scanId,
      sourceHash: scanJson.scan.sourceHash, format: 'html', locale: 'en' }),
  });
  assert.equal(english.status, 200);
  const localized = (await english.json() as { html: string }).html;
  assert.match(localized, /<html lang="en">/);
  assert.match(localized, /<title>OhmWatch Offline Review Report/);
  assert.ok(localized.includes(OFFLINE_REPORT_CSP));
  assert.ok(!localized.includes(target) && !localized.includes(token));

  // 3. Stale scanId is still rejected with 409 for format: 'html'
  const staleResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectPath: target,
      scanId: 'stale-scan-id',
      sourceHash: scanJson.scan.sourceHash,
      format: 'html',
    }),
  });
  assert.equal(staleResp.status, 409);
});

test('CLI scan --offline --out-html writes self-contained sanitized interactive HTML with CSP', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-cli-out-html-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const outHtml = join(dir, 'nested', 'minidev-rev2.html');
  const fakeSecret = 'sk-cli-out-html-secret-9876543210';

  const res = spawnSync(
    process.execPath,
    ['src/index.ts', 'scan', '--offline', '--project', target, '--out-html', outHtml],
    {
      cwd: process.cwd(),
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        OHMWATCH_LLM_API_KEY: fakeSecret,
        OPENAI_API_KEY: fakeSecret,
      },
    },
  );

  assert.equal(res.status, 0, `CLI scan --out-html failed: ${res.stderr}`);
  assert.ok(existsSync(outHtml), 'expected --out-html output file to exist');

  const html = readFileSync(outHtml, 'utf-8');
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes(OFFLINE_REPORT_CSP), 'HTML must enforce offline CSP');
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*['"]https?:\/\//i, 'no external CDN scripts/styles');
  assert.ok(!html.includes(target), 'HTML must not leak local absolute project path');
  assert.ok(!html.includes(dir), 'HTML must not leak local output temp path');
  assert.ok(!html.includes(fakeSecret), 'HTML must not leak API secrets');

  const payload = extractEmbeddedJson(html);
  assert.ok(Array.isArray(payload.boards) && payload.boards.length >= 1, 'embedded payload should contain board data');
  assert.ok(Array.isArray(payload.findings), 'embedded payload should contain findings array');
  assert.ok(Array.isArray(payload.bringup) && payload.bringup.length >= 1, 'embedded payload should contain bringup plan');
  assert.ok(html.includes('data-rtab="bringup"'), 'interactive HTML must expose 4th tab 上电点测');
  assert.ok(html.includes('id="ow-panel-bringup"'), 'interactive HTML must include bringup panel container');
});

test('interactive HTML 4th tab bringup enforces multi-board isolation, low-resistance core warning, and safe DOM script', () => {
  const snap: InteractiveHtmlSnapshotBoard = {
    projectName: 'BringupHtmlBoard',
    components: [
      {
        designator: 'TP1',
        partNumber: 'TestPoint',
        pins: [{ number: '1', name: '1', net: 'VDD_CORE_1V0' }],
      },
      {
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        pins: [
          { number: '3', name: 'VIN', net: '5V' },
          { number: '2', name: 'VOUT', net: '3V3' },
        ],
      },
    ],
    nets: [
      { name: '5V', pins: [{ designator: 'U1', pinNumber: '3', pinName: 'VIN' }] },
      { name: '3V3', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'VOUT' }] },
      { name: 'VDD_CORE_1V0', pins: [{ designator: 'TP1', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [] },
    ],
  };
  const html = renderInteractiveHtmlReport(makeBaseReport(), {
    snapshot: snap,
    knownSecrets: ['sk-bringup-secret-999999'],
  });
  assert.ok(html.includes('data-rtab="bringup"'));
  assert.ok(html.includes('id="ow-panel-bringup"'));
  assert.ok(html.includes(OFFLINE_REPORT_CSP));
  const payload = extractEmbeddedJson(html) as {
    bringup: Array<{
      boardId: string;
      items: Array<{ stage: number; net?: string; isLowResistanceCoreRail?: boolean; lowResistanceWarning?: string }>;
    }>;
  };
  assert.equal(payload.bringup.length, 1);
  const coreS0 = payload.bringup[0].items.find((i) => i.stage === 0 && i.net === 'VDD_CORE_1V0');
  assert.ok(coreS0, 'expected Stage 0 item for 1.0V core rail');
  assert.equal(coreS0.isLowResistanceCoreRail, true);
  assert.match(coreS0.lowResistanceWarning ?? '', /<=1\.2V|蜂鸣档/);
  // Still zero innerHTML / outerHTML / eval in client JS
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1);
  assert.doesNotMatch(scriptMatches[0][1], /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(/);
});
