// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { createStandaloneGerberSnapshot } from '../src/gerber/gerberImporter.ts';
import { parseExcellonFile, parseGerberFile } from '../src/gerber/gerberParser.ts';

const drill = (header: string, body: string, diameter = '0.30') =>
  ['M48', header, 'T01C' + diameter, '%', 'T01', body, 'M30'].join('\n');
const layer = (body: string, header = '%FSLAX34Y34*%%MOMM*%') =>
  header + '%ADD10C,1.0*%D10*' + body + 'M02*';
const near = (value: number, expected: number, resolution: number) =>
  assert.ok(Math.abs(value - expected) <= resolution / 2, [value, expected, resolution].join(' / '));

// Same physical hole (0.15, 0.25 inches). Excellon LZ/TZ specify the zeros
// retained, whereas Gerber FS L/T specify the zeros omitted.
for (const [source, header, xy, digits, step] of [
  ['METRIC', 'METRIC,LZ,000.000', 'X00381Y00635', [3, 3], 0.001],
  ['METRIC', ';FILE_FORMAT=3:4\nMETRIC,TZ', 'X38100Y63500', [3, 4], 0.0001],
  ['INCH', 'INCH,LZ,00.0000', 'X0015Y0025', [2, 4], 0.00254],
  ['INCH', ';FILE_FORMAT=2:5\nINCH,TZ', 'X15000Y25000', [2, 5], 0.000254],
  ['M71', ';FILE_FORMAT=3:3\nM71', 'X003810Y006350', [3, 3], 0.001],
  ['M72', ';FILE_FORMAT=2:5\nM72', 'X0015000Y0025000', [2, 5], 0.000254],
  ['M71', 'M71', 'X3.810Y6.350', undefined, 0.001],
  ['M72', 'M72', 'X.15000Y.25000', undefined, 0.000254],
] as const) {
  test('Excellon restores mm coordinates and diameter from ' + header.replace('\n', ' ') + ' ' + xy, () => {
    const metric = source === 'METRIC' || source === 'M71';
    const d = parseExcellonFile('board-PTH.drl', drill(header, xy, metric ? '0.254' : '0.010'));
    assert.deepEqual([...d.errors, ...d.unsupportedFeatures], []);
    assert.equal(d.hits.length, 1);
    near(d.hits[0].xMm, 3.81, step);
    near(d.hits[0].yMm, 6.35, step);
    near(d.hits[0].diameterMm, 0.254, 0.0001);
    assert.equal(d.unitSource, source);
    if (digits) assert.deepEqual([d.coordinateFormat?.intDigits, d.coordinateFormat?.decDigits], digits);
    if (header.includes('Z')) assert.equal(d.zeroSuppression, header.includes('LZ') ? 'LZ' : 'TZ');
  });
}

test('FILE_FORMAT=3:4 overrides the former metric 3.3 assumption without scaling the tool', () => {
  const d = parseExcellonFile('PTH.drl', drill(';FILE_FORMAT=3:4\nMETRIC,LZ', 'X0012345Y0023456\nX-0012345'));
  assert.deepEqual(d.hits.map(h => [h.xMm, h.yMm, h.diameterMm]), [[1.2345, 2.3456, 0.3], [-1.2345, 2.3456, 0.3]]);
  assert.equal(d.coordinateFormat?.source, 'FILE_FORMAT');
  assert.deepEqual([...d.errors, ...d.unsupportedFeatures], []);
});

test('a single G00/M15/G01/M16 cut matches G85, including its swept bounds and active tool', () => {
  const parse = (body: string) => parseExcellonFile('NPTH.xln', drill('METRIC\nT02C0.6', 'T02\n' + body));
  const slot = parse('X1.0Y2.0G85X2.0Y2.0');
  const route = parse('G00X1.0Y2.0\nM15\nG01X2.0Y2.0\nM16');
  assert.deepEqual(slot.slots, [{ x1Mm: 1, y1Mm: 2, x2Mm: 2, y2Mm: 2, widthMm: 0.6, lengthMm: 1.6, toolCode: 'T2', plated: false }]);
  assert.deepEqual(route.slots, slot.slots);
  assert.deepEqual(route.bbox, { minX: 0.7, maxX: 2.3, minY: 1.7, maxY: 2.3 });
  assert.deepEqual([...route.hits, ...route.errors, ...route.unsupportedFeatures], []);
});

test('R repeats the last drill hit using offsets, moving the modal position and bounding box', () => {
  const d = parseExcellonFile('PTH.drl', drill('METRIC', 'X1.0Y2.0\nR2X1.0Y0.0'));
  assert.deepEqual(d.hits.map(h => [h.xMm, h.yMm, h.toolCode, h.diameterMm]), [[1, 2, 'T1', 0.3], [2, 2, 'T1', 0.3], [3, 2, 'T1', 0.3]]);
  assert.equal(d.bbox?.maxX, 3.15);
  assert.deepEqual([...d.slots, ...d.errors, ...d.unsupportedFeatures], []);
  const next = parseExcellonFile('PTH.drl', drill('METRIC,TZ,000.0000', 'X10000Y20000\nR2X-1000\nY10000'));
  near(next.hits[3].xMm, 0.8, 0.0001);
  assert.equal(next.hits[3].yMm, 1);
});

test('Gerber handles FS L/T separately from Excellon and retains the unit command', () => {
  for (const [header, source, xy] of [
    ['%FSLAX34Y34*%G71*', 'G71', 'X38100Y63500'],
    ['%FSTAX24Y24*%G70*', 'G70', 'X0015Y0025'],
    ['%FSLAX25Y25*%%MOIN*%', 'MOIN', 'X15000Y25000'],
    ['%FSTAX33Y33*%%MOMM*%', 'MOMM', 'X00381Y00635'],
  ]) {
    const g = parseGerberFile('top.gtl', layer(xy + 'D03*', header));
    assert.deepEqual([...g.errors, ...g.unsupportedFeatures], []);
    near(g.flashes[0].xMm, 3.81, 0.0001);
    near(g.flashes[0].yMm, 6.35, 0.0001);
    assert.equal(g.unitSource, source);
  }
});

test('malformed FS fields never become partial integer flashes or arcs', () => {
  for (const cmd of ['X1.2345Y2.3456D03', 'X1234Y.56D03', 'X123Y456I.5J0D01', 'X1X2Y3D03', 'X12345678Y0D03']) {
    const g = parseGerberFile('top.gtl', layer(cmd + '*'));
    assert.deepEqual([...g.flashes, ...g.segments], [], cmd);
    assert.match([...g.errors, ...g.unsupportedFeatures].join(), /coordinate/i);
  }
});

const pad = layer('X50000Y50000D03*');
const outline = layer('X0Y0D02*X200000Y0D01*X200000Y200000D01*X0Y200000D01*X0Y0D01*');
const validDrill = drill('METRIC', 'X5.0Y5.0');
const job = (...attrs: [string, string][]) => JSON.stringify({
  FilesAttributes: attrs.map(([Path, FileFunction]) => ({ Path, FileFunction })),
});
const integrity = 'GBR-PARSE-INTEGRITY', sync = 'SYNC-PCB-GBR-DRILLS', mask = 'SYNC-PCB-GBR-COPPER-MASK';

function review(files: Record<string, string>, layers = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'ow-cam-'));
  try {
    const pack = { 'top.gtl': pad, 'bottom.gbl': pad, 'top.gts': pad, 'bottom.gbs': pad, 'board.gko': outline, ...files };
    for (const [name, text] of Object.entries(pack)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(dir, { fabProfileId: 'jlcpcb-fr4' });
    snapshot.pcbDrcState = 'clean';
    snapshot.pcbStackup = { layerCount: layers, boardThicknessMm: 1.6, copperWeightOz: 1 };
    snapshot.pcbPads = [{ designator: 'J1', pinNumber: '1', net: 'GND', layer: 1, xMil: 5 / 0.0254, yMil: 5 / 0.0254, drillMil: 0.3 / 0.0254 }];
    const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR', 'SYNC'], fabProfileId: 'jlcpcb-fr4' });
    return {
      files: gerberPackage.files, findings: res.findings,
      status: (id: string) => res.coverage.ruleEvaluations!.find(e => e.ruleId === id)?.conclusion,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [issue, header, body] of [
  ['missing units', '', 'X500.0Y500.0'],
  ['conflicting units', 'METRIC\nM72', 'X5.0Y5.0'],
  ['conflicting plating', 'METRIC\n;TYPE=NON_PLATED', 'X5.0Y5.0'],
  ['conflicting file formats', ';FILE_FORMAT=3:4\nMETRIC,LZ,000.000', 'X005000Y005000'],
  ['missing fixed format', 'METRIC,LZ', 'X0050000Y0050000'],
  ['ambiguous zero mode', ';FILE_FORMAT=3:4\nMETRIC', 'X005Y005'],
  ['malformed drill coordinate', 'METRIC', 'X5.0.1Y5.0'],
  ['unsupported milling arc', 'METRIC', 'G00X1.0Y2.0\nM15\nG02X2.0Y2.0I1.0\nM16'],
  ['incomplete linear route', 'METRIC', 'G00X1.0Y2.0\nM15\nG01X2.0Y2.0'],
  ['tool change mid-route', 'METRIC\nT02C0.6', 'G00X1.0Y2.0\nM15\nT02\nG01X2.0Y2.0\nM16'],
  ['repeat with no anchor', 'METRIC', 'R2X1.0Y0.0'],
  ['oversized repeat', 'METRIC', 'X5.0Y5.0\nR999999999X1.0Y0.0'],
  ['unknown instruction', 'METRIC', 'G91\nX5.0Y5.0'],
]) {
  test(issue + ' blocks drill comparisons without hiding a confirmed layer mismatch', () => {
    const r = review({ 'board-PTH.drl': drill(header, body) }, 4);
    const d = r.files.find(f => f.excellon)!.excellon!;
    assert.ok(d.unsupportedFeatures.length + d.errors.length > 0, issue);
    assert.ok(d.hits.length <= 1 && !d.slots.length, issue);
    assert.equal(r.status(integrity), 'UNKNOWN');
    assert.equal(r.status(sync), 'UNKNOWN');
    assert.equal(r.status('GBR-DRILL-ALIGNMENT'), 'UNKNOWN');
    assert.equal(r.status('GBR-DRILL-ANNULAR-RING'), 'UNKNOWN');
    assert.ok(!r.findings.some(f => f.ruleId === sync && f.conclusion === 'FAIL'));
    assert.equal(r.status('SYNC-PCB-GBR-LAYERS'), 'FAIL');
  });
}

test('job and late X2 plating evidence apply to the file, hits and slots together', () => {
  const both = drill('METRIC', 'X1.0Y2.0\nX1.0Y2.0G85X3.0Y2.0');
  const r = review({
    'drill.drl': both, 'other.drl': both.replace('M30', '; #@! TF.FileFunction,NonPlated,1,2,NPTH\nM30'),
    'board.gbrjob': job(['drill.drl', 'NonPlated,1,2,NPTH']),
  });
  for (const f of r.files.filter(f => f.excellon)) {
    const d = f.excellon!;
    assert.equal(f.role, 'drill_npth');
    assert.equal(f.roleSource, f.relativePath === 'drill.drl' ? 'gbrjob' : 'x2_attribute');
    assert.equal(d.platedSource, f.roleSource);
    assert.deepEqual([d.plated, d.hits[0].plated, d.slots[0].plated], [false, false, false]);
  }
  assert.equal(r.status(integrity), 'PASS');
});

test('ambiguous basename or contradictory job attributes cannot bind a default drill', () => {
  const cases: Record<string, string>[] = [
    { 'a/h.drl': validDrill, 'b/h.drl': validDrill, 'p.gbrjob': job(['h.drl', 'Plated']) },
    { 'h.drl': validDrill, 'p.gbrjob': job(['a/h.drl', 'Plated'], ['b/h.drl', 'NonPlated']) },
    { 'h.drl': validDrill, 'p.gbrjob': job(['h.drl', 'Plated'], ['h.drl', 'NonPlated']) },
    { 'h.drl': validDrill, 'p.gbrjob': job(['h.drl', 'Plated']), 'q.gbrjob': job(['h.drl', 'NonPlated']) },
    { 'h.drl': drill('METRIC\n;TYPE=PLATED', 'X5.0Y5.0'), 'p.gbrjob': job(['h.drl', 'NonPlated']) },
  ];
  for (const input of cases) {
    const r = review(input);
    assert.equal(r.status(integrity), 'UNKNOWN');
    assert.equal(r.status(sync), 'UNKNOWN');
    assert.ok(r.findings.some(f => f.ruleId === integrity && /job|plat/i.test(f.evidence)));
  }
});

test('distinct job paths resolve equal basenames without swapping plating', () => {
  const r = review({ 'a/h.drl': validDrill, 'b/h.drl': validDrill, 'p.gbrjob': job(['a/h.drl', 'Plated'], ['b/h.drl', 'NonPlated']) });
  assert.equal(r.status(integrity), 'PASS');
  assert.equal(r.files.find(f => f.relativePath === 'a/h.drl')!.excellon!.hits[0].plated, true);
  assert.equal(r.files.find(f => f.relativePath === 'b/h.drl')!.excellon!.hits[0].plated, false);
});

test('a job with a non-unique Gerber basename cannot create a duplicate layer or certify the layer count', () => {
  const r = review({
    'a/plain.gbr': pad, 'b/plain.gbr': pad, 'p.gbrjob': job(['plain.gbr', 'Copper,L2,Inr']), 'PTH.drl': validDrill,
  });
  assert.equal(r.status(integrity), 'UNKNOWN');
  assert.equal(r.status('GBR-LAYER-COMPLETENESS'), 'UNKNOWN');
  assert.equal(r.status('SYNC-PCB-GBR-LAYERS'), 'UNKNOWN');
  assert.equal(r.status(sync), 'PASS');
});

test('an unmarked routed slot cannot prove a plated-slot defect', () => {
  const data = drill('METRIC', 'G00X5.0Y5.0\nM15\nG01X5.1Y5.0\nM16');
  assert.equal(review({ 'holes.drl': data }).status('GBR-DRILL-ANNULAR-RING'), 'UNKNOWN');
  assert.equal(review({ 'PTH.drl': data }).status('GBR-DRILL-ANNULAR-RING'), 'FAIL');
  assert.equal(review({ 'NPTH.drl': data }).status('GBR-DRILL-ANNULAR-RING'), 'PASS');
});

test('a macro cannot hide a measured, independently defined narrow trace on the same layer', () => {
  const top = layer('%AMDUO*1,1,1,0,0*1,1,1,1,1*%%ADD11DUO*%D11*X1Y1D03*%ADD12C,0.01*%D12*X10000Y10000D02*X90000Y10000D01*');
  const r = review({ 'top.gtl': top, 'PTH.drl': validDrill });
  assert.equal(r.status(integrity), 'UNKNOWN');
  assert.equal(r.status('GBR-COPPER-TRACE-WIDTH'), 'FAIL');
  assert.equal(r.status('GBR-COPPER-TO-EDGE'), 'UNKNOWN');
});

test('unreliable outer copper cannot establish pad registration or a spurious copper violation', () => {
  for (const g of [
    layer('X1.2345Y2.3456D03*'),
    layer('X50000Y50000D03*', '%FSLAX34Y34*%'),
    layer('X50000Y50000D03*', '%FSLAX34Y34*%%MOMM*%G70*'),
    layer('X50000Y50000D03*%LMX*%'),
    layer('%AMDUO*1,1,1,0,0*1,1,1,1,1*%%ADD11DUO*%D11*X1Y1D03*'),
  ]) {
    const r = review({ 'top.gtl': g, 'PTH.drl': validDrill });
    for (const id of [integrity, mask, 'GBR-COPPER-CLEARANCE', 'GBR-COPPER-TO-EDGE']) assert.equal(r.status(id), 'UNKNOWN', id + ' ' + g);
    assert.equal(r.status(sync), 'PASS', 'independent drill evidence');
  }
});

test('a broken profile does not fabricate an open outline or out-of-board holes', () => {
  const r = review({ 'board.gko': outline.replace('X200000', 'X2.0'), 'PTH.drl': validDrill });
  assert.equal(r.status('GBR-BOARD-OUTLINE-INVALID'), 'UNKNOWN');
  assert.equal(r.status('GBR-DRILL-ALIGNMENT'), 'UNKNOWN');
  assert.equal(r.status('GBR-COPPER-TO-EDGE'), 'UNKNOWN');
});

test('a valid file still proves undersized and out-of-board drilling beside an unsupported file', () => {
  const r = review({ 'bad.drl': drill('METRIC', 'R2X1.0'), 'PTH.drl': drill('METRIC', 'X50.0Y50.0', '0.05') });
  assert.equal(r.status(integrity), 'UNKNOWN');
  assert.equal(r.status(sync), 'UNKNOWN');
  assert.equal(r.status('GBR-DRILL-ALIGNMENT'), 'FAIL');
  assert.equal(r.status('GBR-DRILL-ANNULAR-RING'), 'FAIL');
  assert.equal(review({}).status(sync), 'FAIL', 'a genuinely absent drill file is still a mismatch');
  assert.equal(review({ 'PTH.drl': validDrill.replace('0.30', '0.80') }).status(sync), 'FAIL');
});
