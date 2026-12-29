// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

test('sandbox CORS and private network consent are confined to focus', { timeout: 30000 }, async t => {
  const token = randomUUID();
  const server = spawn(process.execPath, ['ui/server/index.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, OHMWATCH_UI_PORT: '0', OHMWATCH_TAURI_MODE: '0', OHMWATCH_SESSION_TOKEN: token },
  });
  t.after(() => { server.kill(); });
  const [line] = await once(createInterface({ input: server.stdout }), 'line');
  const base = line.slice(line.indexOf('http://'));
  const focus = base + '/api/handoff/focus';
  const headers = { origin: 'null', 'content-type': 'application/json', 'x-ohmwatch-token': token };
  for (const origin of ['null', 'https://pro.lceda.cn', 'https://a.b.easyeda.com', 'http://127.0.0.1:41234']) {
    const pre = await fetch(focus, { method: 'OPTIONS', headers: {
      origin, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true',
      'access-control-request-headers': 'content-type,x-ohmwatch-token',
    } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), origin);
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
    assert.equal(pre.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
    assert.equal(pre.headers.get('access-control-allow-headers'), 'Content-Type, X-OhmWatch-Token');
    assert.ok(!pre.headers.has('access-control-allow-credentials'));
    const post = await fetch(focus, { method: 'POST', headers: { ...headers, origin }, body: '{"ref":"U1"}' });
    assert.equal(post.status, 200);
    assert.equal(post.headers.get('access-control-allow-origin'), origin);
    assert.ok(!post.headers.has('access-control-allow-credentials'));
  }
  const pre = await fetch(focus, { method: 'OPTIONS', headers: { origin: 'null' } });
  assert.ok(!pre.headers.has('access-control-allow-private-network'));
  for (const origin of ['https://pro.lceda.cn.attacker.com', 'https://evil-exampleeasyeda.com', 'http://pro.easyeda.com', 'https://user@pro.lceda.cn']) {
    const denied = await fetch(focus, { method: 'POST', headers: { ...headers, origin }, body: '{"ref":"U1"}' });
    assert.equal(denied.status, 403);
    assert.ok(!denied.headers.has('access-control-allow-origin'));
  }
  for (const path of ['/api/handoff/pending', '/api/handoff/consume', '/api/health', '/api/handoff/focus/']) {
    assert.equal((await fetch(base + path, { method: 'OPTIONS', headers })).status, 403);
  }
  for (const extra of [{} as Record<string, string>, { 'x-ohmwatch-token': 'bad' }]) {
    const denied = await fetch(focus, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/json', ...extra } });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('access-control-allow-origin'), 'null');
  }
  assert.equal((await fetch(focus, { method: 'POST', headers, body: '{"ref":"U1","path":"x"}' })).status, 400);
});
