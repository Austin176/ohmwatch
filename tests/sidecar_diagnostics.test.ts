// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { scanDiagnostics } from '../ui/server/diagnostics.ts';

const secret = 'sk-test-secret-9999';
const sensitive = /sk-test|Bearer|private-session|SecretOwner|PrivateBoard|NET_PRIVATE|apiKey|authorization|x-ohmwatch-token|secret|prompt|[a-z]:[\\/]|\/Users\//i;

test('scan logs rotate as three bounded JSONL files and discard arbitrary strings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-rotation-'));
  const start = scanDiagnostics(dir, secret, 'Bearer private-session', 700);
  for (let i = 0; i < 50; i++) start().finish('failed', secret);
  const files = readdirSync(dir);
  assert.deepEqual(files.sort(), ['scan.jsonl', 'scan.jsonl.1', 'scan.jsonl.2']);
  let total = 0;
  for (const name of files) {
    const path = join(dir, name);
    const size = statSync(path).size;
    assert.ok(size > 0 && size <= 700);
    total += size;
    const raw = readFileSync(path, 'utf8');
    assert.doesNotMatch(raw, sensitive);
    for (const line of raw.trim().split('\n')) assert.equal(JSON.parse(line).event, 'scan');
  }
  assert.ok(total <= 2100);
});

test('HTTP scan diagnostics correlate commit, reuse, failure and client disconnect', { timeout: 60000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'scan-http-'));
  const dir = join(root, 'diagnostics');
  // Pause only the second preflight until the real HTTP disconnect reaches its AbortSignal.
  const preload = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (!context.parentURL?.endsWith('/ui/server/index.ts') || !specifier.endsWith('/simulationPreflight.ts'))
        return next(specifier, context);
      const wrapper = "import {runSimulationPreflight as real} from '" + new URL(specifier, context.parentURL).href + "';" +
        "let first = true; export function runSimulationPreflight(snapshot, options) {" +
        "if (first) { first = false; return real(snapshot, options); }" +
        "process.send('paused'); return new Promise(done => options.signal.addEventListener('abort', done, {once:true})); }";
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(wrapper) };
    }});
  `;
  const token = 'private-session-token-1234567890';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'ui/server/index.ts'], {
    env: { ...process.env, OHMWATCH_STATE_DIR: join(root, 'state'), OHMWATCH_DIAGNOSTICS_DIR: dir,
      OHMWATCH_SESSION_TOKEN: token, OHMWATCH_TAURI_MODE: '1', OHMWATCH_UI_PORT: '0' },
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'], windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  assert.ok(child.stdout);
  const output = createInterface({ input: child.stdout });
  const [line] = await once(output, 'line', { signal: AbortSignal.timeout(30000) });
  assert.match(line, /^OHMWATCH_UI_PORT=\d+$/);
  const url = 'http://127.0.0.1:' + line.split('=')[1] + '/api/scan';
  const project = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const scan = (projectPath: string, signal?: AbortSignal) => fetch(url, {
    method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-ohmwatch-token': token,
      authorization: 'Bearer ' + secret, 'x-request-id': secret },
    body: JSON.stringify({ projectPath, apiKey: secret, prompt: 'NET_PRIVATE', engine: 'offline', simPreflight: true }),
  });
  const ok = await scan(project);
  assert.equal(ok.status, 200);
  await ok.arrayBuffer();
  const failed = await scan(String.raw`C:\Users\SecretOwner\PrivateBoard\demo.eprj3`);
  assert.equal(failed.status, 400);
  assert.match(await failed.text(), /SecretOwner/);
  const badArchive = join(mkdtempSync(join(tmpdir(), 'bad-input-')), secret + '.epro2');
  writeFileSync(badArchive, 'NET_PRIVATE U1.1 U2.2');
  const broken = await scan(badArchive);
  assert.equal(broken.status, 422);
  assert.equal((await broken.json()).errorCode, 'invalid_archive');
  const controller = new AbortController();
  const paused = once(child, 'message', { signal: AbortSignal.timeout(15000) });
  const pending = scan(project, controller.signal);
  assert.equal((await paused)[0], 'paused');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const read = () => readFileSync(join(dir, 'scan.jsonl'), 'utf8');
  for (let i = 0; i < 200 && !read().includes('"cancelled"'); i++) await delay(20);
  const raw = read();
  assert.doesNotMatch(raw, sensitive);
  const events = raw.trim().split('\n').map(row => JSON.parse(row));
  const results = events.filter(e => e.result !== 'running');
  assert.deepEqual(results.map(e => e.result), ['committed', 'failed', 'failed', 'cancelled']);
  assert.deepEqual(results.map(e => e.errorCode), [null, 'project_missing', 'invalid_archive', 'scan_cancelled']);
  assert.equal(new Set(results.map(e => e.requestId)).size, 4);
  for (const e of results) {
    assert.ok(events.some(row => row.requestId === e.requestId && row.result === 'running'));
    assert.match(e.version, /^\d+\.\d+\.\d+$/);
    assert.ok(['installed', 'portable', 'dev'].includes(e.mode));
  }
  assert.equal(results[0].requestId, ok.headers.get('x-request-id'));
  assert.equal(results[1].requestId, failed.headers.get('x-request-id'));
  assert.equal(results[0].engine, 'offline');
  assert.equal(results[0].fallback, 'cold');
  assert.equal(results[2].stage, 'collect');
  assert.equal(results[2].engine, 'offline');
  assert.equal(results[2].cache, 'miss');
  assert.ok(results[2].durationsMs.collect >= 0);
  assert.equal(results[3].cache, 'hit');
  assert.equal(results[3].stage, 'preflight');
  for (const key of ['queue', 'collect', 'audit', 'preflight', 'commit'])
    assert.ok(results[0].durationsMs[key] >= 0, key);
});
