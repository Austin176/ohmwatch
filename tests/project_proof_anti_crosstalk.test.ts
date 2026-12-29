// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { projectMatch } from '../src/focusFields.ts';
import { boardDigest, projectProofV1 } from '../src/application/projectProof.ts';
import { executeScan } from '../src/application/scan.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { createHandoff } from '../ui/server/handoff.ts';
import { HttpInputError } from '../ui/server/requestGuard.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

const root = mkdtempSync(join(tmpdir(), 'proof-'));
const store = new WorkflowStore(join(root, 'state'));
const paths = ['A', 'B'].map(dir => join(root, dir, 'Demo'));
for (const path of paths) cpSync('showcase/stm32f103-minidev/rev1', path, { recursive: true });
const scan = (projectPath: string) => executeScan({ projectPath, offline: true, store, allowedRoots: paths, forceRescan: true });
const a = await scan(paths[0]);
const b = await scan(paths[1]);
const anchor = { project: 'Demo', ref: 'U1' };

test('byte-identical copies require the same session proof even with a matching UUID', () => {
  assert.equal(a.sourceHash, b.sourceHash);
  assert.equal(a.boardDigest, b.boardDigest);
  assert.match(a.projectProof!, /^pp1_[0-9a-f]{32}$/);
  assert.notEqual(a.projectProof, b.projectProof);
  const focus = { ...anchor, projectProof: a.projectProof, projectUuid: 'same' };
  const current = { ...b, snapshot: { projectUuid: 'same' } };
  assert.equal(projectMatch(focus, current), 'mismatch');
  assert.equal(projectMatch({ ...focus, projectUuid: 'other', projectProof: b.projectProof }, current), 'mismatch');
  assert.equal(projectMatch({ ...focus, projectProof: b.projectProof }, current), 'match');
});

test('bd1 canonicalizes refs and endpoints, ignores labels, duplicates and singleton nets', () => {
  const components = [' u1 ', 'C2', 'c2', ''].map(designator => ({ ...a.snapshot.components[0], designator }));
  const net = (name: string, pin: string) => ({ name, pins: ['u1', ' c2 ', 'C2'].map(designator =>
    ({ designator, pinNumber: designator === 'u1' ? pin : '1', pinName: '', uniqueId: '' })) });
  const group = net('online', ' a ');
  const digest = boardDigest({ components, nets: [group, net('auto', 'A'), { name: 'NC', pins: [group.pins[0]] }] });
  assert.equal(digest, 'bd1_' + createHash('sha256').update('ohmwatch-bd1\nC2,U1\nC2.1+U1.A').digest('hex').slice(0, 24));
  const current = { ...a, boardDigest: digest };
  assert.equal(projectMatch({ ...anchor, boardDigest: digest }, current, paths), 'match');
  assert.equal(projectMatch({ ...anchor, boardDigest: boardDigest({ components, nets: [net('online', 'B')] }) }, current), 'mismatch');
});

test('same-name history blocks unproven navigation, same path rescans resume', async () => {
  assert.equal(projectMatch(anchor, a, paths), 'ambiguous');
  assert.equal(projectMatch(anchor, a, [paths[0]]), 'match');
  const next = await scan(paths[0]);
  assert.notEqual(next.scanId, a.scanId);
  assert.equal(projectMatch({ ...anchor, projectProof: a.projectProof }, next, paths), 'match');
  assert.notEqual(projectProofV1(paths[0], 'changed'), next.projectProof);
});

test('API rejects invalid fields and unknown proofs without replacing pending, MCP binds a stored scan', async t => {
  const route = createHandoff(() => [a, b]);
  const server = createServer(async (req, res) => {
    try { res.end(JSON.stringify(await route(req, req.url!.split('/').pop()!))); }
    catch (error) { res.writeHead(error instanceof HttpInputError ? error.status : 500).end(); }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/';
  const post = (extra: object) => fetch(url + 'focus', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...anchor, ...extra }) });
  const pending = async () => (await (await fetch(url + 'handoff/pending')).json()).pending;
  assert.equal((await post({})).status, 200);
  const before = await pending();
  assert.equal(before.ambiguous, true);
  for (const bad of [{ projectProof: 'pp1_' + '0'.repeat(32) }, { projectProof: 'bad' }, { projectUuid: '../Demo' },
    { boardDigest: 'bd1_' + 'F'.repeat(24) }, { boardDigest: null }]) {
    assert.equal((await post(bad)).status, 400);
    assert.deepEqual(await pending(), before);
  }
  const rpc = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'ohmwatch_focus_desktop_target', arguments: { ...anchor, port: address.port, scanId: a.scanId } } },
    '1.3.1', store, { allowedRoots: paths });
  assert.match(JSON.stringify(rpc), /delivered/);
  assert.equal((await pending()).projectProof, a.projectProof);
  assert.equal(projectMatch(await pending(), b), 'mismatch');
});
