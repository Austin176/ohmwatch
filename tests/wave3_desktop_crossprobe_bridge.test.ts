import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { createHandoff } from '../ui/server/handoff.ts';
import { registerFlashes } from '../ui/src/lib/probeRegistration.ts';
import { fabGate, gateMarkdown } from '../ui/src/lib/fabGate.ts';
import type { ScanRecord } from '../ui/src/types/workbench.ts';

function request(payload?: unknown, remoteAddress = '127.0.0.1', length?: string) {
  const json = JSON.stringify(payload ?? {});
  return Object.assign(Readable.from([Buffer.from(json)]), {
    method: payload ? 'POST' : 'GET', socket: { remoteAddress }, headers: { 'content-length': length },
  }) as unknown as IncomingMessage;
}

test('handoff accepts only exact loopback IPs', async () => {
  const route = createHandoff();
  for (const ip of ['127.0.0.2', '::ffff:127.0.0.1', 'localhost', '192.168.1.1', '']) {
    await assert.rejects(route(request({ ref: 'R18' }, ip), 'focus'), { status: 403 });
  }
  assert.deepEqual(await route(request(undefined, '::1'), 'pending'), { pending: null });
});

test('handoff rejects paths, extra properties, addresses and malformed focus targets', async () => {
  const route = createHandoff();
  for (const body of [
    { pin: '2' }, { projectPath: 'C:\\private', ref: 'U1' }, { ref: 'U1', project: '../folder' },
    { net: '/tmp/board' }, { net: 'file:///local' }, { ref: 'U1', summary: 'C:\\test' },
    { ref: 'U1', summary: 'https://localhost' }, { ref: 'U1', summary: 'board.epro2' },
    { net: '%2fetc%2fpasswd' }, { net: 'x\u0000a' }, { ref: 'U1', pin: {} },
    { ref: 'R'.repeat(41) }, { net: 'VCC', ruleId: '../../config' },
  ]) await assert.rejects(route(request(body), 'focus'), { status: 400 });
  assert.deepEqual(await route(request(), 'pending'), { pending: null });
});

test('handoff enforces the 16 KiB limit for both headers and streamed UTF-8 bytes', async () => {
  const route = createHandoff();
  await assert.rejects(route(request({ ref: 'U1' }, '::1', '16385'), 'focus'), { status: 413 });
  await assert.rejects(route(request({ summary: '板'.repeat(5600), ref: 'U1' }), 'focus'), { status: 413 });
});

test('handoff is read-only until consumed and stale actions cannot clear a newer request', async () => {
  const route = createHandoff();
  const payload = { project: 'Board 1', ref: 'U1', pin: '14', net: 'UART_5V_TX', ruleId: 'TEST-1', summary: '检查引脚' };
  const { id } = await route(request(payload), 'focus');
  for (let i = 0; i < 2; i++) assert.deepEqual(await route(request(), 'pending'), { pending: { ...payload, id } });
  const next = await route(request({ net: '+3V3' }), 'focus');
  await assert.rejects(route(request({ id }), 'consume'), { status: 409 });
  assert.deepEqual(await route(request({ id: next.id }), 'consume'), { consumed: true });
  assert.deepEqual(await route(request(), 'pending'), { pending: null });
});

const scan: ScanRecord = {
  createdAt: '', projectId: '样板', projectPath: 'D:/secret/board', sourceHash: 'revision', scanId: '1',
  findings: [{ ruleId: 'TEST-POWER', title: '过压', conclusion: 'FAIL', severity: 'high', designators: ['U1'], nets: ['5V'] }],
  snapshot: { components: [], nets: [{ name: '5V', pins: [] }, { name: 'GND', pins: [] }] },
};

test('fab worksheet covers review, SMT and all three bring-up phases without English Han leakage', () => {
  const gate = fabGate(scan, true, () => true, f => f.title);
  const text = gateMarkdown(gate, new Set());
  assert.doesNotMatch(text, /\p{Script=Han}|secret/u);
  for (const expected of ['UNKNOWN', 'FAIL', 'TEST-POWER', 'U1', 'Checked, recheck needed', 'SMT Basic', 'Power off', 'Current-limited', 'Clock']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.equal(gate.sections.length, 5);
  const task = gate.sections.flatMap(section => section.rows).find(r => r.check);
  assert.ok(task?.check);
  assert.match(gateMarkdown(gate, new Set([task.check])), /- \[x\]/);
});

test('gate keeps high risks visible and never converts checked items to a release pass', () => {
  const gate = fabGate({ ...scan, findings: [{ ...scan.findings[0], conclusion: 'RISK' }] }, false, () => true, f => f.title);
  const text = gateMarkdown(gate, new Set());
  assert.match(text, /投板前终检与回板上电工单/);
  assert.match(text, /RISK · 已核对，待复审/);
  assert.doesNotMatch(text, /PASS/);
});

test('a frequency in an MCU description does not turn an LED signal into a clock probe', () => {
  const board = { ...scan, snapshot: { components: [
    { designator: 'U1', partNumber: 'STM32F103', displayName: 'MCU 72MHz', pins: [{ number: '2', name: 'PC13', net: 'USER_LED_PC13' }] },
  ], nets: [{ name: 'USER_LED_PC13', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'PC13' }] }] } };
  const gate = fabGate(board, true, () => false, f => f.title);
  const text = gateMarkdown(gate, new Set());
  assert.match(text, /UNKNOWN · Verify clock source/);
  assert.doesNotMatch(text, /72 MHz/);
});

test('Gerber focus requires unique same-layer coordinates and rejects conflicting X2 or shifted frames', () => {
  const pcbPads = [1, 2, 3].map(n => ({ layer: 1, xMil: 100 * n, yMil: 100, designator: 'U1', pinNumber: String(n), net: 'VDD' }));
  const flashes = pcbPads.map(p => ({ xMm: p.xMil * .0254, yMm: 2.54, polarity: 'dark' as const,
    widthMm: 1, heightMm: 1, shape: 'circle' as const, apertureCode: 10 }));
  assert.equal(registerFlashes({ pcbPads }, 1, flashes).get(flashes[0])?.pin, '1');
  assert.equal(registerFlashes({ pcbPads }, 2, flashes).size, 0);
  assert.equal(registerFlashes({ pcbPads }, 1, [...flashes, flashes[0]]).size, 0);
  assert.equal(registerFlashes({ pcbPads }, 1, flashes.map(f => ({ ...f, netName: 'GND' }))).size, 0);
  assert.equal(registerFlashes({ pcbPads }, 1, flashes.map(f => ({ ...f, xMm: f.xMm + 1 }))).size, 0);
});

test('handoff preserves exact signal names and readable summaries', async () => {
  const route = createHandoff();
  for (const pin of ['A+', 'D-', 'P.1', '$1', 'A/B', 'A@B', '~RST']) {
    const body = { project: 'Demo', ref: 'U1', pin, net: 'NET_A/B', summary: 'I2C: check SDA / SCL' };
    const response = await route(request(body), 'focus');
    assert.deepEqual(await route(request(), 'pending'), { pending: { ...body, ...response } });
  }
});
