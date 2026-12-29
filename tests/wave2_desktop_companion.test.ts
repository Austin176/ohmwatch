import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWatch } from '../ui/server/liveWatch.ts';
import { consultation, locateIndex, locateParts } from '../ui/src/lib/companion.ts';
import { computeScanDiff } from '../ui/src/lib/workbenchCore.ts';
import type { Finding, ScanRecord } from '../ui/src/types/workbench.ts';

function fixture() {
  return mkdtempSync(join(tmpdir(), 'ohmwatch-watch-'));
}

test('Live Watch requires 400 ms after the last distinct write', () => {
  const file = join(fixture(), 'board.epro2');
  writeFileSync(file, 'a');
  const poll = createWatch(file)!;
  assert.equal(poll(0), 'idle');
  writeFileSync(file, 'ab');
  assert.equal(poll(1), 'writing');
  writeFileSync(file, 'abc');
  assert.equal(poll(400), 'writing');
  assert.equal(poll(799), 'writing');
  assert.equal(poll(800), 'changed');
  assert.equal(createWatch(file)!(900), 'idle');
});

test('Live Watch tolerates empty writes and atomic saves, rejects unsupported targets', () => {
  const path = join(fixture(), 'fab.zip');
  assert.equal(createWatch(path), undefined);
  writeFileSync(path, 'old');
  const poll = createWatch(path)!;
  renameSync(path, path + '.bak');
  assert.equal(poll(0), 'missing');
  assert.equal(createWatch(path + '.bak'), undefined);
  writeFileSync(path, '');
  assert.equal(poll(500), 'missing');
  writeFileSync(path, 'new content');
  assert.equal(poll(1000), 'writing');
  assert.equal(poll(1400), 'changed');
});

test('Live Watch observes schematic changes inside a normalized project', () => {
  const dir = fixture();
  writeFileSync(join(dir, 'board.eprj3'), '{}');
  const poll = createWatch(dir)!;
  writeFileSync(join(dir, 'log.txt'), 'ignored');
  assert.equal(poll(0), 'idle');
  writeFileSync(join(dir, 'sheet.esch2'), 'fixture');
  assert.equal(poll(1), 'writing');
  assert.equal(poll(401), 'changed');
});

const issue: Finding = {
  title: 'Check supply', severity: 'high', ruleId: 'VOLT', findingKey: 'original',
  conclusion: 'FAIL', designators: ['U1'], nets: ['+3V3'], evidence: '5V',
};
const scan: ScanRecord = {
  scanId: '1', sourceHash: 'a', createdAt: '', findings: [issue], projectId: 'private',
  projectPath: 'D:/private/project', snapshot: { components: [
    { designator: 'U1', partNumber: 'MCU', pins: [{ number: '14', name: 'VDD', net: '+3V3' }] },
    { designator: 'R18' }, { designator: 'C12' },
  ], nets: [{ name: 'USB_D-' }] },
};

test('Delta counts proven fixes and additions independently', () => {
  const next = { ...scan, scanId: '2', sourceHash: 'b', findings: [{ ...issue, title: 'New', findingKey: 'new' }] };
  const diff = computeScanDiff(scan, { ...next, coverage: { passedFindingKeys: ['original'] } })!;
  assert.equal(diff.fixed.length, 1);
  assert.equal(diff.added.length, 1);
  assert.equal(computeScanDiff(scan, next)!.fixed.length, 0);
});

test('Brief includes pin evidence while dropping local paths and credential lines', () => {
  const text = consultation({ ...issue, evidence: '5V\nC:\\private dir\\board\n/home/private\napiKey=private\nBearer private\nsk-private' }, scan, true);
  assert.doesNotMatch(text, /private|projectPath/);
  for (const expected of ['U1', '14', 'VDD', '+3V3', 'MCU', '5V']) assert.ok(text.includes(expected));
});

test('Locate chips resolve exact pins, references and literal nets without prefix collisions', () => {
  const text = '检查U1.14、R18，C12 (+3V3) USB_D- U10 U1.99 U1.';
  const parts = locateParts(text, locateIndex(scan.snapshot));
  assert.equal(parts.map(p => p.text).join(''), text);
  const hits = parts.filter(p => p.target);
  assert.deepEqual(hits.map(p => p.text), ['U1.14', 'R18', 'C12', '+3V3', 'USB_D-', 'U1']);
  assert.deepEqual(hits[0].target, { designator: 'U1', pin: '14', net: '+3V3' });
  assert.equal(locateIndex({ boards: [{ boardId: 'a', ...scan.snapshot }] }).size, 0);
});

test('Live Watch claims a failed fingerprint only once and detects restoration', () => {
  const file = join(fixture(), 'recover.eprj3');
  writeFileSync(file, '{}');
  const poll = createWatch(file)!;
  writeFileSync(file, '{"bad');
  assert.equal(poll(0), 'writing');
  assert.equal(poll(401), 'changed');
  assert.equal(poll(900), 'idle');
  writeFileSync(file, '{"name":"board"}');
  assert.equal(poll(950), 'writing');
  assert.equal(poll(1350), 'changed');
});

test('English brief carries localized LED evidence', () => {
  const brief = consultation({ ...issue, ruleId: 'ELEC-LED-CURRENT-LIMIT', title: '缺少限流电阻',
    evidence: '检测到 LED LED1 直接接入 GND 与 +3V3，回路中未串联限流电阻。' }, scan, true);
  assert.doesNotMatch(brief, /\p{Script=Han}/u);
  assert.match(brief, /LED1.*GND.*3V3/);
});
