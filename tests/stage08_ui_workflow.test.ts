// SPDX-License-Identifier: AGPL-3.0-only
import { copyTutorial } from '../ui/scripts/copyTutorial.ts';
import { once } from 'node:events';
import { scanConflict, scanRequest } from '../ui/src/lib/scanRequest.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ExecuteScanResult } from '../src/application/scan.ts';

const REPO_ROOT = resolve('.');
const CASE1_DIR = join(REPO_ROOT, 'examples', 'case1-555-charger');
const CASE2_DIR = join(REPO_ROOT, 'examples', 'case2-mcu-board');
// Reserve a currently unused loopback port so parallel test workers / local dev servers cannot collide.
let PORT = 0;
let BASE_URL = '';
let case1ScanId = '';
const TEST_SESSION_TOKEN = 'stage08-test-session-token-9f8e7d6c';
const authHeaders = (extra: Record<string, string> = {}) => ({
  'X-OhmWatch-Token': TEST_SESSION_TOKEN,
  ...extra,
});

async function reserveAvailablePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    probe.once('error', rejectPromise);
    probe.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = probe.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unable to resolve the OS-assigned loopback test port');
  }
  const port = address.port;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    probe.close((err) => (err ? rejectPromise(err) : resolvePromise()));
  });
  return port;
}

async function waitForHealth(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${BASE_URL}/api/health`);
      if (resp.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`UI server on ${BASE_URL} did not become healthy within ${timeoutMs}ms`);
}

function createSampleGerberDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-stage08-gbr-'));
  // Minimal valid RS-274X Top Copper + Board Outline + Excellon Drill (intentionally missing soldermask)
  writeFileSync(
    join(dir, 'Gerber_TopLayer.GTL'),
    [
      '%FSLAX36Y36*%',
      '%MOMM*%',
      '%ADD10C,0.250000*%',
      'D10*',
      'X001000000Y001000000D02*',
      'X020000000Y001000000D01*',
      'M02*',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'Gerber_BoardOutlineLayer.GKO'),
    [
      '%FSLAX36Y36*%',
      '%MOMM*%',
      '%ADD10C,0.100000*%',
      'D10*',
      'X000000000Y000000000D02*',
      'X030000000Y000000000D01*',
      'X030000000Y020000000D01*',
      'X000000000Y020000000D01*',
      'X000000000Y000000000D01*',
      'M02*',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'Drill_PTH_Through.DRL'),
    ['M48', 'METRIC,TZ', 'T1C0.800', '%', 'T1', 'X005000Y005000', 'M30'].join('\n'),
    'utf8',
  );
  return dir;
}

describe('Stage 08: Real Workbench Server & Three-Stage UI Workflow', () => {
  const desktop = mkdtempSync(join(tmpdir(), 'desktop-'));
  const resources = join(desktop, 'resources');
  const sample = join('showcase', 'stm32f103-minidev');
  let serverProc: ChildProcess | null = null;
  let gerberDir = '';

  before(async () => {
    copyTutorial(join(REPO_ROOT, sample), join(resources, sample));
    gerberDir = createSampleGerberDir();
    const serverEntry = join(REPO_ROOT, 'ui', 'server', 'index.ts');
    PORT = await reserveAvailablePort();
    BASE_URL = `http://127.0.0.1:${PORT}`;
    serverProc = spawn(process.execPath, ['--import', pathToFileURL(join(REPO_ROOT, 'tests/support/chat-scan-fixture.mjs')).href, serverEntry], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        USERPROFILE: desktop, HOME: desktop,
        OHMWATCH_REPO_ROOT: resources,
        OHMWATCH_UI_PORT: String(PORT),
        OHMWATCH_ALLOWED_ROOTS: `${REPO_ROOT};${tmpdir()}`,
        OHMWATCH_SESSION_TOKEN: TEST_SESSION_TOKEN,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    await waitForHealth();
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    rmSync(desktop, { recursive: true, force: true });
    if (gerberDir) {
      rmSync(gerberDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed core requests with structured errors before filesystem or release access', async () => {
    const post = (path: string, body: unknown) => fetch(BASE_URL + '/api/' + path, {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    const cases: [string, unknown][] = [
      ['scan', { engine: 'unknown' }], ['scan', { stages: ['invalid'] }],
      ['scan', { policyMode: 'other' }], ['scan', { simPreflight: 'false' }],
      ['report', { format: 'pdf' }], ['report', { verbose: 'true' }],
      ['updates/check', { channel: 'preview' }], ['updates/download', { kind: 'exe', tag: 'v1.4.0' }],
      ['update/download', { kind: 'msi', tag: 'v1.4.bad' }], ['update/install-msi', { msiPath: 7 }],
    ];
    for (const bad of [7, [], {}, false, null]) {
      cases.push(['scan', { projectPath: CASE1_DIR, gerberPath: bad }],
        ['scan', { projectPath: CASE1_DIR, fabProfileId: bad }],
        ['report', { projectPath: bad }], ['report', { sourceHash: bad }],
        ['locate', { projectPath: CASE1_DIR, designator: bad }],
        ['updates/check', { channel: bad }],
        ['updates/download', { kind: 'msi', tag: 'v1.4.0', fileName: bad }],
        ['updates/install', { msiPath: bad, installId: 'x' }]);
    }
    for (const [path, fields] of cases) {
      const resp = await post(path, path === 'scan' ? { projectPath: CASE1_DIR, ...fields as object } : fields);
      const result = await resp.json();
      assert.equal(resp.status, 400, JSON.stringify({ path, fields, result }));
      assert.ok(result.error && result.errorCode);
    }
    const missing = await post('missing-route', {});
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).errorCode, 'not_found');
  });

  it('serves built UI HTML, /api/health, and enforces session token on /api/examples', async () => {
    const htmlResp = await fetch(`${BASE_URL}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(
      html.includes(`<meta name="ohmwatch-session-token" content="${TEST_SESSION_TOKEN}" />`),
      'built index.html should receive injected session token meta tag',
    );

    const healthResp = await fetch(`${BASE_URL}/api/health`);
    assert.equal(healthResp.status, 200);
    const healthText = await healthResp.text();
    assert.ok(!healthText.includes(TEST_SESSION_TOKEN), '/api/health must never leak session token');

    const unauthResp = await fetch(`${BASE_URL}/api/examples`);
    assert.equal(unauthResp.status, 401, 'unauthenticated /api/examples should return 401');

    const wrongTokResp = await fetch(`${BASE_URL}/api/examples`, {
      headers: { 'X-OhmWatch-Token': 'wrong-token' },
    });
    assert.equal(wrongTokResp.status, 401, 'wrong session token should return 401');

    const exResp = await fetch(`${BASE_URL}/api/examples`, {
      headers: authHeaders(),
    });
    assert.equal(exResp.status, 200);
    const data = (await exResp.json()) as {
      examples: Array<{
        label: string;
        path: string;
        group?: string;
        role?: string;
        pairedFixedPath?: string;
        gerberPath?: string;
        recommended?: boolean;
      }>;
      fabProfiles: Array<{ id: string; version: string }>;
    };
    assert.ok(Array.isArray(data.examples) && data.examples.length > 0, 'should return real demo examples');
    const tutorialRev1 = data.examples.find((ex) => ex.role === 'tutorial-buggy');
    const tutorialRev2 = data.examples.find((ex) => ex.role === 'tutorial-fixed');
    assert.ok(tutorialRev1 && tutorialRev1.recommended, 'should return recommended tutorial Rev1 sample');
    assert.ok(tutorialRev2, 'should return paired tutorial Rev2 reference board');
    assert.ok(tutorialRev1.pairedFixedPath, 'tutorial Rev1 should link to Rev2');
    assert.ok(tutorialRev1.gerberPath, 'tutorial Rev1 should attach a real Gerber ZIP');
    assert.deepEqual(data.examples.map(ex => ex.role), ['tutorial-buggy', 'tutorial-fixed']);
    assert.ok(
      Array.isArray(data.fabProfiles) && data.fabProfiles.some((fp) => fp.id === 'jlcpcb-fr4'),
      'should return built-in fabProfiles including jlcpcb-fr4',
    );

    const bundleResp = await fetch(`${BASE_URL}/api/project-bundle?path=${encodeURIComponent(tutorialRev1.path)}`, {
      headers: authHeaders(),
    });
    assert.equal(bundleResp.status, 200, 'should allow vector viewer to load tutorial showcase Rev1');
  });

  it('serves only registered schematic PNGs before scanning and rejects traversal aliases', async () => {
    const response = await fetch(BASE_URL + '/api/examples', { headers: authHeaders() });
    const { examples } = await response.json() as { examples: Array<{ schematicPath?: string }> };
    const paths = examples.flatMap(ex => ex.schematicPath ? [ex.schematicPath] : []);
    assert.equal(paths.length, 2);
    const origin = 'http://tauri.localhost';
    const image = BASE_URL + '/api/image?path=' + encodeURIComponent(paths[0]);
    assert.equal((await fetch(image, { headers: { origin } })).status, 401);
    assert.equal((await fetch(image + '&token=' + TEST_SESSION_TOKEN, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    const load = (path: string) => fetch(BASE_URL + '/api/image?path=' + encodeURIComponent(path), { headers: authHeaders({ origin }) });
    for (const path of paths) {
      assert.ok(path.startsWith(join(resources, sample, 'images')));
      const result = await load(path);
      assert.equal(result.headers.get('access-control-allow-origin'), origin);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), readFileSync(path));
    }
    for (const path of [
      paths[0].replace(/images(_v2)?([\\/])/, 'images$1$2..$2images$1$2'),
      join(REPO_ROOT, 'docs', 'assets', 'ui-power-on-rev1-en.png'),
      join(resources, sample, 'images', '02_rev1_pcb_placement.png'),
      join(REPO_ROOT, 'README.md'),
    ]) assert.ok([400, 403, 404].includes((await load(path)).status));
  });

  const demo = join(REPO_ROOT, 'showcase', 'stm32f103-minidev');
  const archive = join(demo, 'STM32F103_MiniDev_Rev2.epro2');
  const zip = join(demo, 'gerber', 'STM32F103_MiniDev_Rev2_Gerber.zip');
  async function post<T>(route: string, body: object): Promise<T> {
    const response = await fetch(BASE_URL + route, {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return await response.json() as T;
  }

  it('does not reuse a detached CAM package when reusing the same source snapshot', async () => {
    const input = { projectPath: archive, engine: 'offline', fabProfileId: 'jlcpcb-fr4' };
    const first = await post<{scan: ExecuteScanResult}>('/api/scan', { ...input, gerberPath: zip });
    assert.ok(first.scan.snapshot.gerberData?.parsed);
    const second = await post<{scan: ExecuteScanResult; reusedSnapshot: boolean}>('/api/scan', input);
    assert.equal(second.reusedSnapshot, true);
    assert.equal(Boolean(second.scan.snapshot.gerberData), false);
    assert.equal(second.scan.stageHashes?.gbrHash, 'NONE');
    assert.equal(second.scan.stageSummaries?.GBR.conclusion, 'NOT_APPLICABLE');
    assert.equal(second.scan.edaExecuted, false);
  });

  it('exports the same coverage gaps as the offline SCH scan', async () => {
    const { scan } = await post<{scan: ExecuteScanResult}>('/api/scan', { projectPath: archive, stages: ['SCH'] });
    const { markdown } = await post<{markdown: string}>('/api/report', { projectPath: archive });
    assert.equal(scan.reviewStatus?.state, 'INCOMPLETE');
    assert.ok(scan.reviewStatus?.evidenceGaps.includes('UNKNOWN_RULE_EVALUATIONS'));
    assert.ok(markdown.includes('UNKNOWN_RULE_EVALUATIONS'));
    assert.ok(markdown.includes('SCHEMATIC_DRC_NOT_RUN'));
    assert.ok(!markdown.includes('严格模式 `FAIL`'));
  });

  it('accepts a Gerber ZIP as the sole workbench input without claiming a native pass', async () => {
    const input = { projectPath: zip };
    const data = await post<{standaloneGerber: boolean; scan: ExecuteScanResult}>('/api/scan', input);
    assert.equal(data.standaloneGerber, true);
    assert.equal(data.scan.stageSummaries?.SCH.runState, 'NOT_RUN');
    assert.equal(data.scan.stageSummaries?.GBR.runState, 'COMPLETED');
    const { markdown } = await post<{markdown: string}>('/api/report', input);
    assert.ok(markdown.includes('原理图 `NOT_APPLICABLE`'));
    assert.ok(!markdown.includes('严格模式 `PASS`'));
  });

  it('runs standalone Gerber-only review without requiring EasyEDA schematic/PCB', async () => {
    const resp = await fetch(`${BASE_URL}/api/scan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        projectPath: gerberDir,
        fabProfileId: 'jlcpcb-fr4',
      }),
    });
    assert.equal(resp.status, 200);
    const payload = (await resp.json()) as {
      scan: {
        stageSummaries?: Record<string, { runState: string; conclusion: string; findingsCount: number }>;
        provenance?: { parserVersion: string; fabProfileId?: string; gerberExportTrust: string };
        overallReleaseVerdict?: { status: string; guaranteesFabricationSuccess: boolean };
        findings: Array<{ ruleId: string; stage?: string }>;
      };
    };
    assert.ok(payload.scan.stageSummaries, 'should include stageSummaries');
    assert.equal(payload.scan.stageSummaries?.GBR?.runState, 'COMPLETED');
    assert.equal(payload.scan.stageSummaries?.SCH?.runState, 'NOT_RUN');
    assert.equal(payload.scan.stageSummaries?.PCB?.runState, 'NOT_RUN');
    assert.equal(payload.scan.stageSummaries?.SYNC?.runState, 'NOT_RUN');
    assert.ok(
      payload.scan.findings.some((f) => f.stage === 'GBR'),
      'standalone Gerber scan should emit real GBR findings',
    );
    assert.equal(payload.scan.provenance?.fabProfileId, 'jlcpcb-fr4');
    assert.equal(payload.scan.overallReleaseVerdict?.guaranteesFabricationSuccess, false);
  });

  it('exports full-flow Markdown report via /api/report reusing core renderScanMarkdown', async () => {
    const resp = await fetch(`${BASE_URL}/api/report`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: gerberDir }),
    });
    assert.equal(resp.status, 200);
    const data = (await resp.json()) as { markdown: string };
    assert.ok(data.markdown.includes('## 分阶段审查结论与版本追溯'), 'report should include stage summary section');
    assert.ok(data.markdown.includes('| `GBR` | `COMPLETED` |'), 'report should include GBR stage row');
    assert.ok(data.markdown.includes('版本追溯'), 'report should include provenance');
    assert.ok(data.markdown.includes('输入内容哈希'), 'report should include input content hashes');
    assert.ok(data.markdown.includes('能力边界声明'), 'report should include capability boundary disclaimer');
    assert.ok(!data.markdown.includes('放心打板'), 'report must never claim safe tapeout');
  });

  it('supports standalone SCH stage scan, full-flow ALL scan, error recovery, and project switching isolation', async () => {
    // 1. Error recovery: invalid path -> 400
    const badResp = await fetch(`${BASE_URL}/api/scan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: join(REPO_ROOT, 'nonexistent-board-xyz') }),
    });
    assert.ok(badResp.status >= 400 && badResp.status < 500, 'invalid path should return 4xx');

    // 2. Valid standalone SCH scan on case1
    const schResp = await fetch(`${BASE_URL}/api/scan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        projectPath: CASE1_DIR,
        stages: ['SCH'],
        fabProfileId: 'jlcpcb-fr4',
      }),
    });
    assert.equal(schResp.status, 200);
    const schData = (await schResp.json()) as {
      scan: {
        projectPath: string;
        stageSummaries?: Record<string, { runState: string; conclusion: string }>;
        scanId?: string;
        findings: Array<{ ruleId: string; stage?: string }>;
      };
    };
    case1ScanId = schData.scan.scanId ?? '';
    assert.ok(case1ScanId, 'successful scan should persist a scanId for plan creation');
    assert.equal(schData.scan.stageSummaries?.SCH?.runState, 'COMPLETED');
    assert.equal(schData.scan.stageSummaries?.PCB?.runState, 'NOT_RUN');
    assert.equal(schData.scan.stageSummaries?.GBR?.runState, 'NOT_RUN');
    assert.equal(schData.scan.stageSummaries?.SYNC?.runState, 'NOT_RUN');

    // 3. Switch to case2 full-flow ALL scan and verify zero cross-contamination with gerberDir or case1
    const allResp = await fetch(`${BASE_URL}/api/scan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        projectPath: CASE2_DIR,
        fabProfileId: 'jlcpcb-fr4',
      }),
    });
    assert.equal(allResp.status, 200);
    const allData = (await allResp.json()) as {
      scan: {
        projectPath: string;
        stageSummaries?: Record<string, { runState: string; conclusion: string }>;
        overallReleaseVerdict?: { guaranteesFabricationSuccess: boolean };
      };
    };
    assert.ok(allData.scan.projectPath.includes('case2-mcu-board'));
    assert.equal(allData.scan.stageSummaries?.SCH?.runState, 'COMPLETED');
    assert.equal(allData.scan.overallReleaseVerdict?.guaranteesFabricationSuccess, false);

    // 4. Verify report for case2 does not leak gerberDir data
    const rpt2 = await fetch(`${BASE_URL}/api/report`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: CASE2_DIR }),
    });
    assert.equal(rpt2.status, 200);
    const rpt2Json = (await rpt2.json()) as { markdown: string };
    assert.ok(!rpt2Json.markdown.includes('gerber-standalone-readonly'));
    assert.ok(rpt2Json.markdown.includes('## 分阶段审查结论与版本追溯'));
  });

  it('never mutates original project files during scan or plan creation', async () => {
    const projectFile = join(CASE1_DIR, 'case1-555-charger.eprj3');
    const beforeHash = createHash('sha256').update(readFileSync(projectFile)).digest('hex');

    const planResp = await fetch(`${BASE_URL}/api/plan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: CASE1_DIR, scanId: case1ScanId }),
    });
    assert.ok([200, 400, 404].includes(planResp.status), 'plan endpoint responds cleanly');

    const afterHash = createHash('sha256').update(readFileSync(projectFile)).digest('hex');
    assert.equal(afterHash, beforeHash, 'original case1-555-charger.eprj3 must remain byte-identical');
  });

  it('handles cooperative client cancellation cleanly without crashing the server', async () => {
    const ac = new AbortController();
    const fetchPromise = fetch(`${BASE_URL}/api/scan`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: CASE1_DIR, forceRescan: true }),
      signal: ac.signal,
    }).catch((err: unknown) => err);
    ac.abort();
    const result = await fetchPromise;
    assert.ok(result instanceof Error, 'client abort should reject fetch with AbortError');

    // Server must remain healthy and serve subsequent requests
    const health = await fetch(`${BASE_URL}/api/health`);
    assert.equal(health.status, 200);
  });

  it('keeps a chat tool scan from replacing workbench evidence for the same project', async () => {
    const post = (route: string, body: object) => fetch(BASE_URL + route, {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath: gerberDir, ...body }),
    });
    const original = await post('/api/scan', {});
    assert.equal(original.status, 200);
    const { scan } = await original.json() as { scan: ExecuteScanResult };
    const chat = await post('/api/chat', {
      modelConfig: { provider: 'ollama', model: 'fixture' },
      messages: [{ id: 'fixture-user', role: 'user', parts: [{ type: 'text', text: 'Scan the project' }] }],
    });
    const stream = await chat.text();
    assert.equal(chat.status, 200, stream);
    assert.match(stream, /"type":"tool-output-available"/);
    const report = await post('/api/report', { scanId: scan.scanId, sourceHash: scan.sourceHash });
    assert.equal(report.status, 200, await report.text());
  });

  it('binds offline reuse and dependent operations to the committed scan and live source hash', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'ohmwatch-desktop-scan-'));
    try {
      cpSync(CASE1_DIR, projectPath, { recursive: true });
      const post = (route: string, body: object) => fetch(BASE_URL + route, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectPath, ...body }),
      });
      const scan = async (reuseSnapshot: boolean) => {
        const result = await post('/api/scan', { engine: 'offline', reuseSnapshot });
        assert.equal(result.status, 200);
        return result.json() as Promise<{ scan: ExecuteScanResult; reusedSnapshot: boolean }>;
      };
      const first = await scan(false);
      assert.equal(first.reusedSnapshot, false);
      const reused = await scan(true);
      assert.equal(reused.reusedSnapshot, true);
      assert.equal(reused.scan.sourceHash, first.scan.sourceHash);
      const fresh = await scan(false);
      assert.equal(fresh.reusedSnapshot, false);
      assert.notEqual(fresh.scan.scanId, reused.scan.scanId);

      const failed = await post('/api/scan', { engine: 'offline', gerberPath: join(projectPath, 'missing.zip') });
      assert.equal(failed.status, 400);
      const stale = await post('/api/power-on/simulate', { scanId: reused.scan.scanId, sourceHash: reused.scan.sourceHash });
      assert.equal(stale.status, 409);
      const current = { scanId: fresh.scan.scanId, sourceHash: fresh.scan.sourceHash };
      assert.equal((await post('/api/power-on/simulate', current)).status, 200);
      writeFileSync(join(projectPath, 'source-freshness.txt'), 'changed between requests');
      assert.equal((await post('/api/power-on/simulate', current)).status, 409);
      const afterChange = await scan(true);
      assert.equal(afterChange.reusedSnapshot, false);
      assert.notEqual(afterChange.scan.sourceHash, fresh.scan.sourceHash);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it('sends both committed identity fields from each downstream UI request', () => {
    const identity = { scanId: 'generation', sourceHash: 'hash' };
    assert.deepEqual(scanRequest('board', identity), { projectPath: 'board', ...identity });
    assert.equal(scanConflict('en', 409, 'source_changed'), 'Project changed. Scan again.');
    assert.match(scanConflict('zh', 409, 'stale_scan')!, /扫描已更新/);
    for (const [file, routes] of Object.entries({
      App: ['plan', 'ai-review', 'datasheet/auto-resolve-cli'],
      'components/DatasheetCompilerModal': ['datasheet/compile', 'datasheet/save', 'datasheet/validate'],
      'components/workspace/PowerOnLabView': ['power-on/simulate'],
      'components/workspace/PdnLab': ['power-on/pdn'],
    })) {
      const source = readFileSync(join(REPO_ROOT, 'ui/src', file + '.tsx'), 'utf8');
      for (const route of routes) {
        const request = source.split("fetch(apiUrl('/api/" + route + "')")[1]?.split('});')[0];
        assert.match(request ?? '', /body: JSON\.stringify\([\s\S]*scanRequest\(projectPath, scan\)/, route);
      }
    }
  });

  it('pins downstream HTTP requests and in-flight reviews to committed scans and live sources', async () => {
    const projectPath = join(desktop, 'downstream');
    cpSync(CASE1_DIR, projectPath, { recursive: true });
    const post = (route: string, fields: object) => fetch(BASE_URL + '/api/' + route, {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectPath, ...fields }),
    });
    async function check(response: Response, status: number, code?: string) {
      const data = await response.json() as { error?: string; errorCode?: string; scan?: ExecuteScanResult; plan?: { baselineScanId: string } };
      assert.equal(response.status, status, response.url + ' ' + data.error);
      if (code) {
        assert.ok(data.error);
        assert.equal(data.errorCode, code, response.url);
      }
      return data;
    }
    async function scan() {
      const { scan } = await check(await post('scan', { engine: 'offline' }), 200);
      return { scanId: scan!.scanId, sourceHash: scan!.sourceHash };
    }
    const rawProfile = {
      profileId: 'TEST-BOARD', partNumberRegex: 'TEST-BOARD', summary: 'Fixture',
      voltageConstraints: { operatingRange: { min: 1, max: 3, source: 'fixture' } },
    };
    const modelConfig = { provider: 'ollama', model: 'fixture' };
    const cases: [string, object, object][] = [
      ['power-on/simulate', {}, { loadScale: [] }],
      ['power-on/pdn', { conditions: {} }, { conditions: 1 }],
      ['ai-review', { modelConfig }, { modelConfig: { ...modelConfig, model: {} } }],
      ['datasheet/compile', { mode: 'deterministic', pdfBase64: 'YWJj' }, { pdfUrl: {} }],
      ['datasheet/validate', { rawProfile }, { rawProfile: [] }],
      ['datasheet/save', { rawProfile, saveToGlobal: false }, { saveToGlobal: 1 }],
      ['datasheet/auto-resolve-cli', {}, { projectPath: [] }],
      ['plan', {}, { customPolicy: [] }],
    ];
    const first = await scan();
    for (const [route, payload, invalid] of cases) {
      for (const id of [first, {}]) {
        const data = await check(await post(route, { ...payload, ...id }), 200);
        if (route === 'plan') assert.equal(data.plan?.baselineScanId, first.scanId);
      }
      for (const bad of [{ projectPath: 123 }, { scanId: [] }, { sourceHash: {} }, invalid]) {
        await check(await post(route, { ...payload, ...bad }), 400, 'invalid_field');
      }
      for (const stale of [{ scanId: 'old' }, { sourceHash: 'other' }]) {
        await check(await post(route, { ...payload, ...first, ...stale }), 409, 'stale_scan');
      }
    }
    async function pausedReview(id: object, change: () => Promise<void>, code: string) {
      const started = once(serverProc!, 'message', { signal: AbortSignal.timeout(10000) });
      const pending = post('ai-review', { ...id, modelConfig: { ...modelConfig, model: 'paused' } });
      assert.equal((await started)[0], 'review-started');
      try { await change(); } finally { serverProc!.send('resume'); }
      await check(await pending, 409, code);
    }
    let current = first;
    await pausedReview(first, async () => { current = await scan(); }, 'stale_scan');
    assert.notEqual(current.scanId, first.scanId);
    await pausedReview({}, async () => { writeFileSync(join(projectPath, 'changed.txt'), 'drift'); }, 'source_changed');
    for (const [route, payload] of cases) {
      for (const id of [current, {}]) await check(await post(route, { ...payload, ...id }), 409, 'source_changed');
    }
  });

  it('preserves scan.coverage.unknownRailNets in /api/report Markdown exports', async () => {
    const tmpProj = mkdtempSync(join(tmpdir(), 'ohmwatch-stage08-cov-'));
    try {
      cpSync(CASE2_DIR, tmpProj, { recursive: true });
      const p1Path = join(tmpProj, 'sch', 'Schematic1', 'p1.esch2');
      writeFileSync(p1Path, readFileSync(p1Path, 'utf8').replaceAll('"value":"5V"', '"value":"VCC_MYSTERY"'), 'utf8');

      const scanResp = await fetch(`${BASE_URL}/api/scan`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectPath: tmpProj, stages: ['SCH'] }),
      });
      assert.equal(scanResp.status, 200);
      const scanJson = (await scanResp.json()) as { scan: { coverage?: { unknownRailNets?: string[] } } };
      assert.ok(scanJson.scan.coverage?.unknownRailNets?.includes('VCC_MYSTERY'), 'expected unknown rail VCC_MYSTERY in scan.coverage');

      const rptResp = await fetch(`${BASE_URL}/api/report`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectPath: tmpProj }),
      });
      assert.equal(rptResp.status, 200);
      const rptJson = (await rptResp.json()) as { markdown: string };
      assert.ok(rptJson.markdown.includes('VCC_MYSTERY'), '/api/report must preserve unknownRailNets in exported Markdown');
    } finally {
      rmSync(tmpProj, { recursive: true, force: true });
    }
  });
});
