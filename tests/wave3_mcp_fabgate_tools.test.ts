// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ALL_MCP_TOOL_DEFINITIONS } from '../src/mcp/ext.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { combineBoardSnapshots, type ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { reviewTarget } from '../src/mcp/review.ts';
import { resolveReadonlyTarget } from '../src/mcp/batch2Adapters.ts';

const store = new WorkflowStore(mkdtempSync(join(tmpdir(), 'wave3-mcp-')));
const projectPath = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
const focus = 'focus_desktop_target';
const brief = 'build_diagnostic_brief';

async function call(name: string, args: Record<string, unknown>, rejected = false) {
  const rpc = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'ohmwatch_' + name, arguments: args } }, '1.4', store, { allowedRoots: [resolve('showcase')] });
  const result = rpc?.result as { isError?: boolean; content: { text: string }[] };
  assert.equal(Boolean(result.isError), rejected, result.content[0].text.slice(0, 150));
  if (rejected) return result.content[0].text;
  return JSON.parse(result.content[0].text);
}

test('25 unique read-only or planning tools publish closed object schemas', () => {
  assert.equal(new Set(ALL_MCP_TOOL_DEFINITIONS.map(t => t.name)).size, 25);
  for (const { name, inputSchema: schema } of ALL_MCP_TOOL_DEFINITIONS) {
    assert.doesNotMatch(name, /_(apply|approve|exec|shell|write|delete)(_|$)/);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(schema.properties, key));
    for (const prop of Object.values(schema.properties)) {
      assert.ok(['string', 'number', 'array', 'object', 'boolean'].includes(prop.type));
      if (prop.type === 'array') assert.ok(prop.items);
    }
  }
});

test('STM32 Rev1 gate and scoped diagnostics are reproducible and evidence-backed', async () => {
  const gate = await call('fab_readiness_summary', { projectPath });
  assert.deepEqual(await call('fab_readiness_summary', { projectPath }), gate);
  assert.equal(gate.verdict, 'BLOCKED_BY_ERRORS');
  assert.deepEqual(gate.counts, { blocking: 6, risk: 6, unknown: 0 });
  assert.match(gate.markdownSummary, /BLOCKED_BY_ERRORS/);
  assert.equal(gate.bringup[0].stages.length, 3);
  assert.ok(gate.smt.summary.totalComponents > 0);
  const probe = await call(brief, { projectPath, ref: 'U1' });
  assert.deepEqual(await call(brief, { projectPath, ref: 'U1' }), probe);
  assert.equal(probe.components[0].pins.length, 48);
  assert.equal(probe.rails[0].nominalV, 3.3);
  assert.ok(probe.rails[0].voltageBasis);
  assert.doesNotMatch(JSON.stringify(probe), /[a-z]:[\\/]|\.epro2|process\.env/i);
  const { findingId } = gate.topIssues[0];
  const issue = await call(brief, { projectPath, findingId });
  assert.equal(issue.findings.length, 1);
  assert.equal(issue.findings[0].findingId, findingId);
});

test('stored scans preserve the gate and original finding identifiers', async () => {
  const scan = await call('scan', { projectPath, offline: true });
  const fromSnapshot = await call('fab_readiness_summary', { scanId: scan.scanId });
  assert.deepEqual(fromSnapshot.counts, (await call('fab_readiness_summary', { projectPath })).counts);
  const diagnostic = await call(brief, { scanId: scan.scanId, findingId: scan.findings[0].findingId });
  assert.equal(diagnostic.findings[0].findingId, scan.findings[0].findingId);
});

for (const [id, pins] of Object.entries({ omitted: undefined, missing: null, member: [null], malformed: [{}], empty: [], multi: [null, { number: '1', name: 'IO', net: 'SIG' }] })) {
  test('scanId gate preserves stored pin evidence: ' + id, async () => {
    const scanId = 'pins_' + id;
    const board: ProjectSnapshot = {
      boardId: 'B', projectName: 'pins', capturedAt: new Date().toISOString(), netlistSource: 'epro2_schema',
      components: [{ uniqueId: 'u', designator: 'U1', partNumber: 'UNKNOWN', displayName: 'U1', pins: [] }],
      nets: [], nativeDrcExecuted: false, schDrcPassed: false, schDrcStrictPassed: false, schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [],
    };
    Object.assign(board.components[0], { pins });
    const snapshot = id === 'multi' || id === 'omitted' ? combineBoardSnapshots([{ ...board, boardId: 'A', components: [] }, board]) : board;
    store.saveScan({ scanId, projectId: 'pins', projectPath, sourceHash: 'fixture', createdAt: board.capturedAt,
      edaExecuted: false, snapshot, findings: [] });
    const path = join(store.scansDir, scanId + '.json');
    const before = readFileSync(path);
    if (id === 'omitted') {
      const saved = JSON.parse(before.toString()).snapshot;
      assert.ok(!('pins' in saved.components[0]) && !('pins' in saved.boards[1].components[0]));
      const direct = runDeterministicAuditWithCoverage(saved);
      assert.match(direct.coverage.stageSummaries!.SCH.coverageNote!, /Incomplete pin data: U1/);
      const review = await reviewTarget({ scanId }, { store, toolVersion: '1.3.1', allowedRoots: [resolve('showcase')] });
      assert.equal('verdict' in review && review.verdict, 'NEEDS_VERIFICATION');
    }
    const gate = await call('fab_readiness_summary', { scanId });
    const { snapshot: resolved } = await resolveReadonlyTarget({ scanId }, { store, toolVersion: '1.4', allowedRoots: [resolve('showcase')] });
    assert.deepEqual(readFileSync(path), before);
    if (id === 'empty') {
      assert.equal(gate.coverage, undefined);
      assert.deepEqual(resolved.components, board.components);
      return;
    }
    const sch = gate.coverage.stageSummaries.SCH;
    assert.match(sch.coverageNote, /Incomplete pin data: U1/);
    assert.equal(sch.conclusion, 'UNKNOWN');
    assert.ok(gate.gate.unverifiedStages.includes('SCH'));
    assert.notEqual(gate.verdict, 'READY_FOR_FAB');
    assert.equal(resolved.components[0].uncertainPinsOnly, true);
    assert.deepEqual(resolved.components[0].pins, id === 'multi' ? [pins![1]] : []);
    if (id === 'omitted') {
      assert.equal(gate.verdict, 'NEEDS_VERIFICATION');
      assert.match(resolved.boards![1].offlineCoverageWarnings!.join(' '), /Incomplete pin data: U1/);
    }
    if (id === 'multi' || id === 'omitted') {
      assert.match(sch.coverageNote, /B .*Incomplete pin data: U1/s);
      assert.deepEqual(resolved.boards![1].components, resolved.components);
      assert.equal(resolved.boards![0].offlineCoverageWarnings, undefined);
    }
  });
}

test('net queries restrict pins to the requested bus', async () => {
  const bus = await call(brief, { projectPath, net: 'I2C1_SCL' });
  assert.ok(bus.components.length >= 2);
  for (const component of bus.components) for (const pin of component.pins) assert.equal(pin.net, 'I2C1_SCL');
});

test('missing or conflicting diagnostic selectors cannot imply clearance', async () => {
  await call(brief, { projectPath }, true);
  assert.equal((await call(brief, { projectPath, ref: 'U99999' })).status, 'UNKNOWN');
  await call(brief, { projectPath, ref: 'U1', net: 'GND' }, true);
});

test('focus rejects alternate hosts, paths, bad ports and oversized UTF-8 before delivery', async () => {
  for (const port of [0, 1023, 65536, 2048.5, '3000', null]) await call(focus, { port, ref: 'U1' }, true);
  for (const extra of [{ host: 'example.com' }, { url: 'http://localhost' }, { path: '/tmp' },
    { projectPath }, { summary: 'C:\\secret' }, { projectHint: '../secret' }, { net: '/etc/passwd' },
    { summary: '中'.repeat(1400) }]) await call(focus, { port: 12345, ref: 'U1', ...extra }, true);
});

test('focus delivers only anchors, refuses redirects and falls back when closed', async () => {
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/handoff/focus');
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    if (received.length === 2) res.writeHead(307, { Location: '/other' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const anchors = { projectHint: '测试板', ref: 'U1', pin: '1', net: '+3V3', ruleId: 'TEST', summary: '定位' };
  const args = { port: addr.port, ...anchors };
  try {
    assert.equal((await call(focus, args)).delivered, true);
    assert.equal((await call(focus, args)).delivered, false);
    const { projectHint: project, ...rest } = anchors;
    assert.deepEqual(received, [{ project, ...rest }, { project, ...rest }]);
  } finally {
    server.close();
    await once(server, 'close');
  }
  const fallback = await call(focus, args);
  assert.equal(fallback.delivered, false);
  assert.equal(fallback.reason, 'desktop_not_running');
  assert.ok(fallback.fallbackHint);
});

test('both audit tools reject a project outside the trusted roots without leaking its path', async () => {
  for (const name of [brief, 'fab_readiness_summary']) {
    const error = await call(name, { projectPath: resolve('package.json'), ...(name === brief ? { ref: 'U1' } : {}) }, true);
    assert.doesNotMatch(error, /package.json/);
    assert.match(error, /PATH_OUTSIDE_ALLOWED_ROOT/);
  }
});

test('a stalled desktop cannot hold the MCP request open', { timeout: 3500 }, async () => {
  const server = createServer(() => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    const fallback = await call(focus, { port: addr.port, net: 'GND' });
    assert.equal(fallback.reason, 'desktop_not_running');
    assert.equal(fallback.delivered, false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('connection pagination supports concurrent readers and distinguishes eviction', async () => {
  const { ToolPages, CursorExpired } = await import('../src/mcp/frames.ts');
  const pages = new ToolPages();
  const tokens = Array.from({ length: 16 }, () => JSON.parse(pages.start('board', 'x'.repeat(550000))).next);
  for (const token of tokens) assert.ok(JSON.parse(pages.next('board', token)).next);
  const first = JSON.parse(pages.start('board', 'y'.repeat(550000))).next;
  for (let i = 0; i < 16; ++i) pages.start('board', 'x'.repeat(550000));
  assert.throws(() => pages.next('board', first), CursorExpired);
  assert.throws(() => pages.next('board', 'bad'), /Invalid/);
  for (const [continuation, code] of [[first, 'CURSOR_EXPIRED'], ['bad', 'INVALID_ARGUMENTS']]) {
    const reply = await handleMcpRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'board', _meta: { continuation } } }, 'test', store, undefined, pages);
    const result = reply?.result as { structuredContent: { error: { code: string; correlationId: string } } };
    assert.equal(result.structuredContent.error.code, code);
    assert.ok(result.structuredContent.error.correlationId);
  }
});
