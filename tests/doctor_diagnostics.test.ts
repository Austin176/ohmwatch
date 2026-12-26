// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeDoctor } from '../src/application/doctor.ts';

const session = { sessionId: 'abc', title: 'board', path: null, renderId: 1, headless: false, origin: 'local', status: 'alive' };
const healthy = {
  bin: '/local/lceda-pro', versionFn: async () => '4.1.140', nodeVersion: '22.18.0',
  listSessionsFn: async (alive?: boolean) => { assert.equal(alive, true); return [session]; },
  bridgeFn: async () => ({ connected: true }), pdnFn: async () => true,
  env: { OHMWATCH_LLM_PROVIDER: 'deepseek', OHMWATCH_LLM_API_KEY: 'private-value', OHMWATCH_LLM_MODEL: 'deepseek-chat' },
};

test('doctor keeps legacy fields, reports five offline checks and leaves no probe or secret', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'ohmwatch-diagnostics-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const report = await executeDoctor({ ...healthy, workspace });
  assert.equal(report.bin, healthy.bin);
  assert.deepEqual(report.activeSessions, [session]);
  assert.equal(report.version, '4.1.140');
  assert.deepEqual(report.checks.map(c => c.id), ['node', 'lceda', 'workspace', 'pdn', 'ai_mcp']);
  assert.ok(report.checks.every(c => c.status === 'PASS'));
  assert.deepEqual(readdirSync(workspace), []);
  assert.doesNotMatch(JSON.stringify(report), /private-value/);
});

test('doctor isolates failures and gives one-line Chinese fixes for every warning and failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-diagnostics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'file');
  writeFileSync(workspace, 'occupied');
  const failed = async () => { throw Error('private-detail'); };
  const report = await executeDoctor({ ...healthy, nodeVersion: '22.17.9', workspace, env: {},
    versionFn: failed, bridgeFn: failed, listSessionsFn: failed, pdnFn: failed });
  assert.equal(report.sessionsKnown, false);
  assert.deepEqual(report.activeSessions, []);
  assert.deepEqual(report.checks.map(c => c.status), ['FAIL', 'FAIL', 'FAIL', 'WARN', 'WARN']);
  for (const c of report.checks) {
    assert.match(c.reason, /[一-龥]/);
    assert.match(c.fix!, /^[^\r\n]*[一-龥][^\r\n]*$/);
  }
  assert.doesNotMatch(JSON.stringify(report), /private-detail/);
});

test('doctor distinguishes a disconnected bridge from an absent binary', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'ohmwatch-diagnostics-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const report = await executeDoctor({ ...healthy, workspace, bridgeFn: async () => ({ connected: false }) });
  const check = report.checks.find(c => c.id === 'lceda')!;
  assert.equal(check.status, 'WARN');
  assert.match(check.fix!, /session list/);
  assert.equal(report.sessionsKnown, true);
});
