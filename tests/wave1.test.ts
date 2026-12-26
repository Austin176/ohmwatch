import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { WorkflowStore, type ScanRecord } from '../src/security/approval.ts';
import { loadLearnedKnowledge } from '../src/policy/learnedKnowledge.ts';
import { dispatchMcpTool } from '../src/agent/toolRegistry.ts';
import { dispatchBatch2McpTool } from '../src/mcp/ext.ts';
import { buildLanguageModel } from '../ui/server/languageModel.ts';
import { clientSignal, configureTimeouts } from '../ui/server/httpLifecycle.ts';
import { describeRepairRun } from '../ui/src/lib/fixPlanDisplay.ts';
import { requestReport } from '../ui/src/lib/reportRequest.ts';
import { ownerLaunchOptions } from '../src/cli/lceda.ts';
import { runSimulationPreflight } from '../src/application/simulationPreflight.ts';

function scratch(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wave1 check '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('four offline CLI processes share ACLs, aggregate JSON and a durable audit chain', async t => {
  const dir = scratch(t);
  const state = join(dir, 'state');
  const fixture = resolve('examples/case1-555-charger');
  const storeUrl = new URL('../src/security/approval.ts', import.meta.url);
  const knowledgeUrl = new URL('../src/policy/learnedKnowledge.ts', import.meta.url);
  const init = join(dir, 'audit.mjs');
  writeFileSync(init, `
    import { WorkflowStore } from '${storeUrl}';
    import { addExemptPart } from '${knowledgeUrl}';
    const store = new WorkflowStore();
    for (let i = 0; i < 10; i++) {
      store.appendAudit({event:'offline-test', pid:process.pid, i});
      addExemptPart({partNumber:process.pid+'-'+i}, store.stateDir);
    }
  `);
  const results = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(
    process.execPath, ['--import', pathToFileURL(init).href, 'src/index.ts',
      'scan', '--offline', '--project', fixture, '--json'],
    { env: { ...process.env, OHMWATCH_STATE_DIR: state, OHMWATCH_ALLOWED_ROOTS: fixture },
      timeout: 90_000, maxBuffer: 20_000_000 },
  )));
  for (const result of results) {
    assert.doesNotMatch(result.stderr, /WINDOWS_ACL_HARDEN_FAILED/);
    assert.ok(JSON.parse(result.stdout));
  }
  const integrity = new WorkflowStore(state).verifyAuditLogIntegrity();
  assert.equal(integrity.ok, true, integrity.error);
  assert.ok(integrity.entryCount >= 40);
  assert.equal(loadLearnedKnowledge(state).exemptParts.length, 40);
});

test('MCP checks default root, historical ownership, path conflicts and both diff policies', async t => {
  const dir = scratch(t);
  const a = join(dir, 'a'), b = join(dir, 'b'), outside = join(dir, 'outside');
  for (const folder of [a,b,outside]) mkdirSync(folder);
  const store = new WorkflowStore(join(dir, 'state'));
  store.saveScan({ scanId: 'scan_a', projectId: 'a', projectPath: a } as ScanRecord);
  const args = { scanId: 'scan_a', queryType: 'overview' };
  const query = (allowedRoots?: string[]) => dispatchMcpTool('ohmwatch_query_circuit', args, { store, allowedRoots });
  const original = process.env.OHMWATCH_ALLOWED_ROOTS;
  try {
    delete process.env.OHMWATCH_ALLOWED_ROOTS;
    assert.match((await query()).error?.message ?? '', /PATH_OUTSIDE_ALLOWED_ROOT/);
    process.env.OHMWATCH_ALLOWED_ROOTS = b;
    assert.match((await query()).error?.message ?? '', /PATH_OUTSIDE_ALLOWED_ROOT/);
  } finally {
    if (original === undefined) delete process.env.OHMWATCH_ALLOWED_ROOTS;
    else process.env.OHMWATCH_ALLOWED_ROOTS = original;
  }
  assert.match((await query([b])).error?.message ?? '', /PATH_OUTSIDE_ALLOWED_ROOT/);
  const ctx = { store, toolVersion: 'test', allowedRoots: [a,b] };
  const conflict = await dispatchBatch2McpTool('ohmwatch_bom_costdown', { scanId: 'scan_a', projectPath: b }, ctx);
  assert.match(conflict.error?.message ?? '', /CROSS_PROJECT_DENIED/);
  const diff = (basePath: string, headPath: string, policyPath?: string) =>
    dispatchBatch2McpTool('ohmwatch_diff_revisions', { basePath, headPath, ...(policyPath && { policyPath }) }, ctx);
  const policy = join(outside, 'policy.json');
  writeFileSync(policy, '{}');
  symlinkSync(outside, join(a, 'alias'), 'junction');
  for (const result of [await diff(outside,b), await diff(a,outside), await diff(a,b,policy), await diff(join(a,'alias'),b)]) {
    assert.match(result.error?.message ?? '', /PATH_OUTSIDE_ALLOWED_ROOT|symbolic link|SYMLINK/i);
  }
});

test('model construction rejects arbitrary selectors and unsafe remote endpoints before fetch', () => {
  const cfg = { provider: 'openai', model: 'example', apiKey: 'fixture' };
  assert.throws(() => buildLanguageModel({ ...cfg, envKey: 'UNRELATED' }, {}), /credential selector/);
  for (const baseUrl of ['https://untrusted.invalid/v1','http://127.0.0.1/v1','https://10.0.0.1/v1']) {
    assert.throws(() => buildLanguageModel({ ...cfg, baseUrl }, {}));
  }
  assert.ok(buildLanguageModel({ ...cfg, apiKey: ' ' }, { OHMWATCH_LLM_API_KEY: 'fixture' }));
});

test('HTTP long review survives completed upload and aborts on client disconnect', async t => {
  const server = createServer();
  configureTimeouts(server);
  assert.equal(server.requestTimeout, 660_000);
  assert.equal(server.headersTimeout, 60_000);
  assert.equal(server.keepAliveTimeout, 65_000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const pending = once(server, 'request');
  const client = request({ host: '127.0.0.1', port: address.port, method: 'POST', path: '/api/ai-review' });
  client.on('error', () => {});
  client.end('{}');
  const [req,res] = await pending;
  const signal = clientSignal(req,res);
  req.resume();
  await once(req, 'close');
  assert.equal(signal.aborted, false);
  const aborted = once(signal,'abort', { signal: AbortSignal.timeout(3000) });
  client.destroy();
  await aborted;
  assert.ok(signal.aborted);
});

test('only a successful run permits green feedback and HTTP errors never fall back', async t => {
  for (const state of ['FAILED','ROLLED_BACK','VERIFY_INCOMPLETE','TIMED_OUT']) {
    assert.equal(describeRepairRun({ state, verifyResult: { passed: true } }).success, false);
  }
  assert.ok(describeRepairRun({state:'SUCCEEDED'}).success);
  for (const status of [409,403,500]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status }));
    await assert.rejects(requestReport('/api/report', {}, 'html'), new RegExp(String(status)));
    mock.mock.restore();
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
  assert.equal(await requestReport('/api/report', {}, 'markdown'), null);
});

test('CLI handles a spaced executable path, structured errors and cancelled preflight', async t => {
  const dir = scratch(t);
  const executable = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
  const { copyFileSync } = await import('node:fs');
  copyFileSync(process.execPath, executable);
  const run = spawnSync(executable, ['--version'], ownerLaunchOptions());
  assert.equal(run.status, 0);
  const bad = spawnSync(process.execPath, ['src/index.ts', 'no-such-command', '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).error.code, 'CLI_ERROR');
  const controller = new AbortController();
  const pending = runSimulationPreflight({ components: [{}] } as ScanRecord['snapshot'], { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('managed sidecar announces an OS-assigned port and exits on parent EOF', async t => {
  const dir = scratch(t);
  const child = spawn(process.execPath, ['ui/server/index.ts'], {
    env: { ...process.env, OHMWATCH_STATE_DIR: dir, OHMWATCH_UI_PORT: '0', OHMWATCH_TAURI_MODE: '1' },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const output = createInterface({ input: child.stdout });
  const timeout = AbortSignal.timeout(30_000);
  const exit = once(child, 'exit', { signal: timeout });
  const first = await Promise.race([once(output, 'line', { signal: timeout }), exit]);
  assert.match(String(first[0]), /^OHMWATCH_UI_PORT=[1-9][0-9]{0,4}$/);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
});
