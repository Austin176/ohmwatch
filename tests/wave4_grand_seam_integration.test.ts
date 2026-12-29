// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { buildBringupPlan } from '../src/bringup/index.ts';

test('real MCP focus authenticates, delivers U1.1 and consumes the desktop prompt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wave4-'));
  const token = randomUUID();
  const child = spawn(process.execPath, [resolve('ui/server/index.ts')], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, OHMWATCH_STATE_DIR: root, OHMWATCH_UI_PORT: '0',
      OHMWATCH_TAURI_MODE: '1', OHMWATCH_SESSION_TOKEN: token },
  });
  t.after(() => { child.kill(); });
  const [line] = await once(createInterface({ input: child.stdout }), 'line', { signal: AbortSignal.timeout(30000) });
  assert.match(line, /^OHMWATCH_UI_PORT=[0-9]+$/);
  const port = Number(line.split('=')[1]);
  const store = new WorkflowStore(root);
  async function focus(extra: Record<string, string>) {
    const rpc = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'ohmwatch_focus_desktop_target', arguments: { port, ref: 'U1', pin: '1', ...extra } } },
      '1.4', store, { allowedRoots: [root] });
    const result = rpc?.result as { isError?: boolean; content: { text: string }[] };
    assert.ok(!result.isError);
    assert.ok(!JSON.stringify(result).includes(token));
    return JSON.parse(result.content[0].text);
  }
  async function api(route: string, id?: string) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/handoff/' + route, {
      headers: { 'X-OhmWatch-Token': token, 'Content-Type': 'application/json' },
      method: id ? 'POST' : 'GET', body: id ? JSON.stringify({ id }) : undefined,
    });
    assert.equal(res.status, 200);
    return await res.json() as { pending: { id: string } | null };
  }
  const previous = process.env.OHMWATCH_DESKTOP_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.OHMWATCH_DESKTOP_TOKEN;
    else process.env.OHMWATCH_DESKTOP_TOKEN = previous;
  });
  delete process.env.OHMWATCH_DESKTOP_TOKEN;
  assert.match((await focus({})).fallbackHint, /OHMWATCH_DESKTOP_TOKEN/);
  for (const explicit of [true, false]) {
    if (!explicit) process.env.OHMWATCH_DESKTOP_TOKEN = token;
    assert.equal((await focus(explicit ? { token, projectHint: 'MiniDev' } : { project: 'MiniDev' })).delivered, true);
    const { pending } = await api('pending');
    assert.ok(pending?.id);
    assert.deepEqual(pending, { id: pending.id, ref: 'U1', pin: '1', project: 'MiniDev' });
    assert.deepEqual(await api('consume', pending.id), { consumed: true });
    assert.equal((await api('pending')).pending, null);
  }
});

test('MCU speed cannot select LED, button or GPIO as a clock probe', () => {
  function probes(name: string, net: string) {
    return buildBringupPlan({ snapshot: { projectName: 'MiniDev', nets: [], components: [
      { designator: 'U1', partNumber: 'STM32F103 72MHz', pins: [
        { number: '1', name: 'PA0', net: 'LED' }, { number: '2', name: 'PB1', net: 'BUTTON' },
        { number: '3', name, net },
      ] },
    ] } }).boards[0].items.filter(i => i.kind === 'clock_check').map(i => {
      assert.equal(i.thresholds.nominal, null);
      assert.doesNotMatch(i.title, /72 MHz/);
      return i.net;
    });
  }
  assert.deepEqual(probes('PC2', 'GPIO'), []);
  assert.deepEqual(probes('PA8/MCO', 'USER_LED'), []);
  assert.deepEqual(probes('OSC_IN', 'N001'), ['N001']);
  for (const net of ['HSE', 'LSE', 'MCO1', 'XTAL2', 'SPI1_SCK', 'I2C_SCL', 'BCLK', 'CLK_OUT'])
    assert.deepEqual(probes('PA8', net), [net]);
});

test('MiniDev Rev1 uses the 8 MHz crystal on HSE rather than the 72 MHz MCU rating', () => {
  const snapshot = collectOfflineSnapshotFromProject(resolve('showcase/stm32f103-minidev/rev1'));
  const clocks = buildBringupPlan({ snapshot }).boards[0].items.filter(i => i.kind === 'clock_check');
  assert.deepEqual(clocks.map(i => [i.designators[0], i.net, i.thresholds.nominal]), [['Y1', 'HSE_IN', 8]]);
});
