import test from 'node:test';
import assert from 'node:assert/strict';
import { captureRevision, clearRecentProjects, compareRevisions, displayName, isGerber, readStats, rememberStats } from '../ui/src/lib/revisions.ts';
import { loadRecentProjects, saveRecentProject } from '../ui/src/lib/workbenchCore.ts';
import type { Finding, ScanRecord } from '../ui/src/types/workbench.ts';

function finding(id: string): Finding {
  return { findingKey: id, evidenceHash: '1', ruleId: id, severity: 'high', conclusion: 'RISK',
    title: id, designators: ['U1'], nets: ['VCC'] };
}
function scan(id: string, ...findings: Finding[]): ScanRecord {
  return { scanId: id, sourceHash: id, findings, projectPath: id, projectId: id, createdAt: '2026-12-29T00:00:00Z' };
}

test('revisions require positive evidence for every fixed finding', () => {
  const before = captureRevision(scan('a', finding('1'), finding('2')));
  const after = scan('b');
  after.coverage = { passedFindingKeys: ['2'] };
  const diff = compareRevisions(before, after);
  assert.deepEqual(diff.fixed, [finding('2')]);
  assert.deepEqual(diff.unverified, [finding('1')]);
});

test('a repeat scan still exposes persisting probe targets from the current board', () => {
  const before = captureRevision(scan('a', finding('1')));
  const after = { ...scan('b', finding('1')), sourceHash: 'a' };
  assert.equal(compareRevisions(before, after).remaining[0], after.findings[0]);
});

test('evidence changes, new issues and waivers have independent buckets', () => {
  const a = captureRevision(scan('a', finding('1'), finding('2')));
  const b = scan('b', { ...finding('1'), evidenceHash: 'new' }, finding('3'));
  b.coverage = { waivedFindings: [{ findingKey: '2', evidenceHash: '1' }] };
  const diff = compareRevisions(a, b);
  assert.deepEqual(diff.waived, [finding('2')]);
  assert.deepEqual(diff.changed, [b.findings[0]]);
  assert.deepEqual(diff.added, [b.findings[1]]);
  assert.deepEqual(diff.fixed, []);
});

test('revisions detect value changes and ignore net pin order', () => {
  const pins = ['1', '2'].map(pinNumber => ({ designator: 'U1', pinName: 'P', pinNumber }));
  const board = (value: string) => ({ components: [{ designator: 'R1', value }], nets: [{ name: 'N', pins }] });
  const a = captureRevision({ ...scan('a'), snapshot: board('1k') });
  pins.reverse();
  const diff = compareRevisions(a, { ...scan('b'), snapshot: board('2k') });
  assert.deepEqual(diff.parts, [{ key: 'R1', before: '1k', after: '2k' }]);
  assert.deepEqual(diff.nets, []);
});

test('missing geometry is unknown, not wholesale removal', () => {
  const a = captureRevision({ ...scan('a'), snapshot: { components: [{ designator: 'R1' }], nets: [] } });
  assert.equal(compareRevisions(a, scan('b')).parts, null);
  const diff = compareRevisions(a, { ...scan('b'), snapshot: { nets: [{ name: 'VCC', pins: [] }] } });
  assert.equal(diff.nets?.[0].key, 'VCC');
});

test('Gerber ZIP routing is case insensitive and does not match project directories', () => {
  assert.equal(isGerber('cam.ZIP'), true);
  for (const file of ['rev.zip/main.eprj3', 'main.epro2', 'board.epro']) assert.equal(isGerber(file), false);
});

test('English labels do not expose Han fallback text', () => {
  assert.equal(displayName('项目', true, 'Board 1'), 'Board 1');
  assert.equal(displayName('项目', false, 'Board 1'), '项目');
});

test('recent history bounds and clears paths and counts, without promoting unknowns', () => {
  const data = new Map<string, string>();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k),
  } });
  try {
    for (let i = 0; i < 10; i++) {
      const board = scan(String(i), finding('1'), { ...finding('2'), conclusion: 'UNKNOWN' });
      rememberStats(saveRecentProject(board.projectPath), board);
    }
    assert.equal(readStats().length, 8);
    assert.equal(readStats()[0].fail, 0);
    assert.equal(readStats()[0].risk, 1);
    assert.deepEqual(readStats().map(s => s.path), loadRecentProjects());
    clearRecentProjects();
    assert.deepEqual(loadRecentProjects(), []);
    assert.deepEqual(readStats(), []);
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
