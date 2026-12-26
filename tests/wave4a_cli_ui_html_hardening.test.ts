// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';
import { scrubLocalPathsForPrompt } from '../src/llm/providerErrors.ts';
import { ALL_MCP_TOOL_DEFINITIONS } from '../src/mcp/ext.ts';
import { sanitizeFeedbackText } from '../src/policy/learnedKnowledge.ts';
import { renderInteractiveHtmlReport, type InteractiveHtmlSnapshotBoard } from '../src/report/interactiveHtml.ts';
import type { ScanReportData } from '../src/report/markdown.ts';
import { redactLocalPaths, sanitizeText } from '../src/report/sanitize.ts';
import {
  getAllowedViewerParentOrigins,
  getBoundedLru,
  resolveViewerParentOrigin,
  setBoundedLru,
} from '../ui/server/requestGuard.ts';
import {
  ByteBoundedLruCache,
  estimateBundleBytes,
  isAllowedViewerMessageOrigin,
  MAX_VIEWER_BUNDLE_CACHE_BYTES,
} from '../ui/src/lib/workbenchMetrics.ts';

interface ExportReleaseModule {
  escapePowerShellSingleQuoted(value: string): string;
  buildCompressArchiveCommand(sourceDir: string, destinationZip: string): string;
  getReleaseCapabilityCounts(): { builtinChipCount: number; mcpToolCount: number };
}

function makeMultiBoardReport(): ScanReportData {
  return {
    tool: 'OhmWatch',
    version: '1.2.0',
    mode: 'offline-readonly',
    project: {
      name: 'C:\\Users\\Zhang San\\My Boards\\ClientA\\MultiBoard.epro2',
      capturedAt: '2026-12-26T12:00:00.000Z',
      netlistSource: 'epro2_schema',
      formatValidationProblems: 0,
      componentCount: 6,
      netCount: 6,
      nativeDrcExecuted: false,
      schDrcPassed: true,
      schDrcStrictPassed: true,
      schDrcItemCount: 0,
      pcbDrcState: 'skipped',
      pcbDrcCount: 0,
      coverage: { boardsTotal: 2, boardsScanned: 2, pagesTotal: 2, pagesScanned: 2 },
    },
    semanticModel: null,
    coverage: {
      unknownRailNets: [],
      unknownSupplySpecs: [],
      unknownCapRated: [],
      unknownMinVoltage: [],
      waivedFindings: [
        {
          ruleId: 'ELEC-I2C-NO-PULLUP',
          title: 'I2C missing pull-up',
          boardId: 'board-A',
          designators: ['U1'],
          nets: ['SDA'],
          waiver: { ruleId: 'ELEC-I2C-NO-PULLUP', target: 'SDA', reason: 'Host pull-up present' },
          originalSeverity: 'high',
          originalConclusion: 'RISK',
        },
        {
          ruleId: 'DFM-SMT-EXTENDED',
          title: 'Extended SMT part',
          boardId: 'board-B',
          designators: ['R9'],
          nets: [],
          waiver: { ruleId: 'DFM-SMT-EXTENDED', target: 'R9', reason: 'Acceptable extended fee' },
          originalSeverity: 'low',
          originalConclusion: 'RISK',
        },
      ],
    },
    summary: {
      total: 3,
      deterministicCount: 3,
      semanticCount: 0,
      critical: 1,
      high: 2,
      medium: 0,
      low: 0,
      autoFixable: 0,
    },
    findings: [
      {
        findingKey: 'DUP-KEY-001',
        boardId: 'board-A',
        ruleId: 'ELEC-CAP-DERATING',
        category: 'derating',
        severity: 'critical',
        stage: 'SCH',
        conclusion: 'FAIL',
        title: 'Board A cap derating issue',
        designators: ['C1'],
        nets: ['VBUS_5V'],
        evidence: 'Path leaked: C:\\Users\\Zhang San\\My Boards\\ClientA\\main.epro2 and /Users/Jane Doe/My Boards/ClientA/sch.esch2',
        suggestion: 'Replace C1',
        autoFixable: false,
      },
      {
        findingKey: 'DUP-KEY-001',
        boardId: 'board-A',
        ruleId: 'ELEC-CAP-DERATING',
        category: 'derating',
        severity: 'high',
        stage: 'SCH',
        conclusion: 'RISK',
        title: 'Board A second duplicate-key finding',
        designators: ['C2'],
        nets: ['3V3'],
        evidence: 'Root dir C:\\Users\\Zhang San\\My Boards has custom file',
        suggestion: 'Replace C2',
        autoFixable: false,
      },
      {
        findingKey: 'BOARD-B-001',
        boardId: 'board-B',
        ruleId: 'ELEC-LDO-CAP',
        category: 'electrical',
        severity: 'high',
        stage: 'SCH',
        conclusion: 'FAIL',
        title: 'Board B LDO output cap missing',
        designators: ['U2'],
        nets: ['3V3_B'],
        evidence: 'Missing output cap on U2',
        suggestion: 'Add 10uF cap',
        autoFixable: false,
      },
    ],
  };
}

function makeMultiBoardSnapshot(): InteractiveHtmlSnapshotBoard {
  return {
    projectName: 'MultiBoard',
    boards: [
      {
        boardId: 'board-A',
        boardName: 'Main Board A',
        components: [
          { designator: 'U1', partNumber: 'AMS1117-3.3', pins: [{ number: '3', name: 'VIN', net: 'VBUS_5V' }, { number: '2', name: 'VOUT', net: '3V3' }] },
          { designator: 'C1', partNumber: '10uF', pins: [{ number: '1', name: '1', net: 'VBUS_5V' }, { number: '2', name: '2', net: 'GND' }] },
        ],
        nets: [
          { name: 'VBUS_5V', pins: [{ designator: 'U1', pinNumber: '3', pinName: 'VIN' }, { designator: 'C1', pinNumber: '1', pinName: '1' }] },
          { name: '3V3', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'VOUT' }] },
          { name: 'GND', pins: [{ designator: 'C1', pinNumber: '2', pinName: '2' }] },
        ],
      },
      {
        boardId: 'board-B',
        boardName: 'Sub Board B',
        components: [
          { designator: 'U2', partNumber: 'AMS1117-3.3', pins: [{ number: '3', name: 'VIN', net: '5V_B' }, { number: '2', name: 'VOUT', net: '3V3_B' }] },
        ],
        nets: [
          { name: '5V_B', pins: [{ designator: 'U2', pinNumber: '3', pinName: 'VIN' }] },
          { name: '3V3_B', pins: [{ designator: 'U2', pinNumber: '2', pinName: 'VOUT' }] },
          { name: 'GND', pins: [] },
        ],
      },
    ],
  };
}

test('[C-P1-05] redactLocalPaths / scrubLocalPathsForPrompt / sanitizeFeedbackText redact space-containing paths and known prefixes', () => {
  const winSpace = 'open C:\\Users\\Zhang San\\My Boards\\ClientA\\main.epro2 failed';
  const rWin = redactLocalPaths(winSpace);
  assert.equal(rWin, 'open [REDACTED_PATH] failed');

  const winProg = 'launch C:\\Program Files (x86)\\JLCEDA Pro\\lceda-pro.exe ok';
  const rProg = redactLocalPaths(winProg);
  assert.equal(rProg, 'launch [REDACTED_PATH] ok');

  const winQuoted = 'dir "C:\\Users\\Zhang San\\My Boards\\Client A" loaded';
  const rQuoted = redactLocalPaths(winQuoted);
  assert.equal(rQuoted, 'dir "[REDACTED_PATH]" loaded');

  const macSpace = 'see /Users/Jane Doe/My Boards/Client A/rev 2.epro2 and /home/bob/work/x.json';
  const rMac = redactLocalPaths(macSpace);
  assert.doesNotMatch(rMac, /Jane|Doe|My Boards|Client A|rev 2\.epro2|bob/);
  assert.match(rMac, /\[REDACTED_PATH\].*and.*\[REDACTED_PATH\]/);

  const uncSpace = 'unc \\\\fileserver\\My Hardware\\Client A\\board.epro2 done';
  const rUnc = redactLocalPaths(uncSpace);
  assert.equal(rUnc, 'unc [REDACTED_PATH] done');

  const fileUriSpace = 'uri file:///C:/Users/Zhang San/My Boards/report.html end';
  const rUri = redactLocalPaths(fileUriSpace);
  assert.equal(rUri, 'uri [REDACTED_PATH] end');

  // Exact prefix replacement for space-containing home/project root without extension
  const knownPrefixText = 'Workspace root is C:\\Users\\Zhang San\\My Boards and subdir C:/Users/Zhang San/My Boards/Sub Dir';
  const rKnown = sanitizeText(knownPrefixText, undefined, ['C:\\Users\\Zhang San\\My Boards']);
  assert.doesNotMatch(rKnown, /Zhang|My Boards|Sub/);

  // Shared helpers in providerErrors & learnedKnowledge
  const promptScrubbed = scrubLocalPathsForPrompt('Failed at C:\\Users\\Zhang San\\My Boards\\ClientA\\main.epro2');
  assert.doesNotMatch(promptScrubbed, /Zhang|My Boards|ClientA|main\.epro2/);
  const fbScrubbed = sanitizeFeedbackText('Bug in C:\\Users\\Zhang San\\My Boards\\ClientA\\main.epro2 and /Users/Jane Doe/My Boards/a.json');
  assert.doesNotMatch(fbScrubbed, /Zhang|My Boards|ClientA|Jane|Doe/);

  // End-to-end HTML export with knownPaths
  const html = renderInteractiveHtmlReport(makeMultiBoardReport(), {
    snapshot: makeMultiBoardSnapshot(),
    knownPaths: ['C:\\Users\\Zhang San', 'C:\\Users\\Zhang San\\My Boards'],
  });
  assert.doesNotMatch(html, /Zhang San|My Boards|Jane Doe|ClientA/);
});

test('[C-P1-08] server project LRU (max 6), viewer bundleCache byte limit (64 MB), and FindingsView 80-item pagination', () => {
  const map = new Map<string, number>();
  for (let i = 1; i <= 6; i++) setBoundedLru(map, `p${i}`, i, 6);
  assert.equal(map.size, 6);
  // Touch p1 so p2 becomes oldest
  assert.equal(getBoundedLru(map, 'p1'), 1);
  const evicted = setBoundedLru(map, 'p7', 7, 6);
  assert.deepEqual(evicted, ['p2']);
  assert.equal(map.size, 6);
  assert.equal(map.has('p1'), true);
  assert.equal(map.has('p2'), false);
  assert.equal(map.has('p7'), true);

  // ByteBoundedLruCache (64 MB default, test with 100-byte cap for speed)
  assert.equal(MAX_VIEWER_BUNDLE_CACHE_BYTES, 64 * 1024 * 1024);
  const cache = new ByteBoundedLruCache<string>(100);
  assert.equal(cache.set('a', 'A', 40), true);
  assert.equal(cache.set('b', 'B', 40), true);
  assert.equal(cache.byteLength, 80);
  assert.equal(cache.get('a'), 'A'); // refresh 'a', making 'b' oldest
  assert.equal(cache.set('c', 'C', 40), true); // evicts 'b'
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 'A');
  assert.equal(cache.get('c'), 'C');
  assert.equal(cache.byteLength, 80);
  // Oversized single entry is not retained
  assert.equal(cache.set('huge', 'HUGE', 120), false);
  assert.equal(cache.get('huge'), undefined);
  assert.equal(estimateBundleBytes([{ name: 'a.json', dataBase64: '1234567890' }]), 16);

  // Server & FindingsView wiring checks
  const serverSrc = readFileSync('ui/server/index.ts', 'utf8');
  assert.match(serverSrc, /MAX_PROJECT_CACHE_ENTRIES\s*=\s*6/);
  const findingsSrc = readFileSync('ui/src/components/FindingsView.tsx', 'utf8');
  assert.match(findingsSrc, /RISK_PAGE_SIZE\s*=\s*80/);
  assert.match(findingsSrc, /displayedRiskFindings\.map/);
  assert.match(findingsSrc, /加载更多/);
  assert.match(findingsSrc, /显示全部/);
});

test('[C-P1-09 & C-P2-06] offline HTML unique findingId, dynamic empty state, multi-board sync, layoutCache LRU, stack-safe min/max, null guard, and focus restore', () => {
  const html = renderInteractiveHtmlReport(makeMultiBoardReport(), {
    snapshot: makeMultiBoardSnapshot(),
  });
  const jsonMatch = html.match(/<script id="ohmwatch-report-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(jsonMatch);
  const payload = JSON.parse(jsonMatch[1]!) as {
    findings: Array<{ id: string; boardId: string }>;
    waivers: Array<{ boardId: string }>;
  };

  // Unique findingIds even when findingKey duplicates
  const ids = payload.findings.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'all findingIds must be unique');
  assert.equal(ids[0], 'DUP-KEY-001');
  assert.equal(ids[1], 'DUP-KEY-001#1');
  assert.ok(html.includes('data-fid="DUP-KEY-001"'));
  assert.ok(html.includes('data-fid="DUP-KEY-001#1"'));
  assert.ok(html.includes('data-board="board-A"'));
  assert.ok(html.includes('data-board="board-B"'));

  // Extract inline script & verify syntax, zero Math.min/max.apply, LRU cap, null guard, empty state, focus restore
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1);
  const clientScript = scriptMatches[0]![1]!;
  assert.doesNotThrow(() => new vm.Script(clientScript), 'client script must parse cleanly');
  assert.doesNotMatch(clientScript, /Math\.(?:min|max)\.apply/, 'must not use Math.min/max.apply');
  assert.match(clientScript, /LAYOUT_CACHE_MAX\s*=\s*4/);
  assert.match(clientScript, /firstBox\s*\?\s*firstBox\.x\s*-\s*lane\s*:\s*0/);
  assert.match(clientScript, /ow-list-empty/);
  assert.match(clientScript, /syncBoardScopedStats/);
  assert.match(clientScript, /data-bu-focus/);
  assert.match(clientScript, /restoreBringupFocus/);

  // Directly test arrayMinMax with 200,000 items (would throw RangeError with Math.min.apply)
  const arrayMinMaxMatch = clientScript.match(/function arrayMinMax\(arr\)\s*\{[\s\S]*?return \[lo, hi\];\s*\}/);
  assert.ok(arrayMinMaxMatch, 'arrayMinMax helper must exist');
  const fn = vm.runInNewContext(`(${arrayMinMaxMatch[0]})`) as (arr: number[]) => [number, number];
  const big = Array.from({ length: 200_000 }, (_, i) => i - 50_000);
  assert.deepEqual(Array.from(fn(big)), [-50_000, 149_999]);
});

test('[C-P1-10] Tauri prod CSP excludes :5173, devCsp keeps :5173, and viewer postMessage enforces origin allowlist without wildcard', () => {
  const tauriConf = JSON.parse(readFileSync('ui/src-tauri/tauri.conf.json', 'utf8')) as {
    app: { security: { csp: string; devCsp?: string } };
  };
  assert.match(tauriConf.app.security.csp, /http:\/\/127\.0\.0\.1:\*/);
  assert.doesNotMatch(tauriConf.app.security.csp, /:5173/, 'production CSP must not allow :5173');
  assert.ok(tauriConf.app.security.devCsp, 'devCsp must be configured for dev mode');
  assert.match(tauriConf.app.security.devCsp, /http:\/\/localhost:5173/);
  assert.match(tauriConf.app.security.devCsp, /ws:\/\/localhost:5173/);

  const allowed = getAllowedViewerParentOrigins(4317);
  assert.ok(allowed.includes('http://127.0.0.1:4317'));
  assert.ok(allowed.includes('http://tauri.localhost'));
  assert.ok(allowed.includes('tauri://localhost'));
  assert.equal(resolveViewerParentOrigin('http://tauri.localhost', 4317), 'http://tauri.localhost');
  assert.equal(resolveViewerParentOrigin('https://evil.example', 4317), 'http://127.0.0.1:4317');
  assert.equal(resolveViewerParentOrigin('', 4317), 'http://127.0.0.1:4317');
  assert.equal(isAllowedViewerMessageOrigin('http://127.0.0.1:4317', 'http://127.0.0.1:4317'), true);
  assert.equal(isAllowedViewerMessageOrigin('https://evil.example', 'http://127.0.0.1:4317'), false);
  assert.equal(isAllowedViewerMessageOrigin('http://127.0.0.1:4317', ''), false);

  // Zero wildcard postMessage in viewer bridge & React wrapper
  const viewerFrameSrc = readFileSync('ui/src/components/workspace/EasyEdaViewerFrame.tsx', 'utf8');
  assert.doesNotMatch(viewerFrameSrc, /postMessage\([\s\S]{0,160}['"]\*['"]\s*\)/);
  assert.match(viewerFrameSrc, /isAllowedViewerMessageOrigin/);
  const serverSrc = readFileSync('ui/server/index.ts', 'utf8');
  // The only literal "*" in server viewer code is the source pattern being replaced; bridge post must use __owParentOrigin
  assert.match(serverSrc, /window\.parent\.postMessage\(\{ source: 'easyeda-viewer', event, \.\.\.extra \}, window\.__owParentOrigin\)/);
  assert.match(serverSrc, /if \(!window\.__owAllowedParentOrigins\?\.has\(ev\.origin\)\) return;/);
});

test('[C-P2-02] CLI --help lists PR #8 LLM flags, removes ui --no-open, and rejects unknown flags on doctor/verify/knowledge/corpus/ui', () => {
  const help = spawnSync(process.execPath, ['src/index.ts', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const flag of [
    '--provider',
    '--vendor',
    '--protocol',
    '--base-url',
    '--model',
    '--api-key-env',
    '--reasoning-effort',
    '--thinking-budget',
    '--include-thoughts',
  ]) {
    assert.ok(help.stdout.includes(flag), `--help must document ${flag}`);
  }
  assert.equal(help.stdout.includes('--no-open'), false, '--help must not advertise unimplemented --no-open');

  const badInvocations: string[][] = [
    ['doctor', '--bogus'],
    ['verify', '--bogus'],
    ['knowledge', 'list', '--bogus'],
    ['knowledge', 'clear', '--bogus'],
    ['corpus', '--bogus'],
    ['ui', '--no-open'],
  ];
  for (const argv of badInvocations) {
    const res = spawnSync(process.execPath, ['src/index.ts', ...argv], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `${argv.join(' ')} must fail on unknown flag`);
    assert.match(res.stderr + res.stdout, /未知选项|参数错误/);
  }
});

test('[C-P2-03] DatasheetCompilerModal preserves AI error before fallback overwrites data', () => {
  const src = readFileSync('ui/src/components/DatasheetCompilerModal.tsx', 'utf8');
  assert.match(src, /const aiErr = data\?\.error;/);
  const aiErrPos = src.indexOf('const aiErr = data?.error;');
  const overwritePos = src.indexOf('data = fallback.data;');
  assert.ok(aiErrPos > 0 && overwritePos > aiErrPos, 'aiErr must be captured before data = fallback.data');
  assert.match(src, /\$\{aiErr \|\| 'Unauthorized'\}/);
});

test('[C-P2-04 & C-P2-05] release-check validates frontend version, export-release-artifacts escapes quotes & avoids hardcoded counts, CI runs npm pack --dry-run', async () => {
  const relCheck = spawnSync(process.execPath, ['scripts/release-check.mjs', '--versions-only'], { encoding: 'utf8' });
  assert.equal(relCheck.status, 0, relCheck.stderr || relCheck.stdout);
  assert.match(relCheck.stdout, /Release metadata verified/);

  const expMod = (await import(
    new URL('../scripts/export-release-artifacts.mjs', import.meta.url).href
  )) as ExportReleaseModule;
  const counts = expMod.getReleaseCapabilityCounts();
  assert.equal(counts.builtinChipCount, BUILTIN_DATASHEET_PROFILES.length);
  assert.equal(counts.mcpToolCount, ALL_MCP_TOOL_DEFINITIONS.length);

  assert.equal(expMod.escapePowerShellSingleQuoted("C:\\Users\\O'Brien\\app"), "C:\\Users\\O''Brien\\app");
  const cmd = expMod.buildCompressArchiveCommand("C:\\Users\\O'Brien\\stage", "C:\\Out\\O'Brien\\OhmWatch-Portable.zip");
  assert.ok(cmd.includes("-Path 'C:\\Users\\O''Brien\\stage\\*'"));
  assert.ok(cmd.includes("-DestinationPath 'C:\\Out\\O''Brien\\OhmWatch-Portable.zip'"));

  const ciYml = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.match(ciYml, /npm pack --dry-run/);
});
