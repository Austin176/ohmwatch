// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStandaloneGerberSnapshot } from '../src/gerber/gerberImporter.ts';
import { parseGerberFile, parseExcellonFile } from '../src/gerber/gerberParser.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { SpatialGrid2D, GeometryBudgetError } from '../src/analyzer/geometry2d.ts';

const header = '%FSLAX34Y34*%%MOMM*%';
const draw = (body: string, aperture = 'C,0.25') => header + '%ADD10' + aperture + '*%D10*' + body + 'M02*';
const box = (lo: number, hi: number) => {
  const a = lo * 10000, b = hi * 10000;
  return 'X'+a+'Y'+a+'D02*X'+b+'Y'+a+'D01*X'+b+'Y'+b+'D01*X'+a+'Y'+b+'D01*X'+a+'Y'+a+'D01*';
};
const outline = draw(box(0, 20) + box(8, 12));
const trace = draw('X20000Y30000D02*X60000Y30000D01*');
const drill = 'METRIC,TZ\nT01C0.5\n%\nT01\nX2.0Y3.0\nM30\n';
function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cam-w3-'));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(dir, { fabProfileId: 'jlcpcb-fr4' });
    const result = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
    assert.equal(result.coverage.stageSummaries?.GBR.runState, 'COMPLETED');
    const counts = (id: string) => result.coverage.ruleEvaluations!.find(r => r.ruleId === 'GBR-' + id)!.counts;
    return { counts, files: gerberPackage.files };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('B02 copper may neither cross the edge, enclose a slot nor lie outside the board', () => {
  for (const body of ['G36*'+box(-1, 2)+'G37*', 'G36*'+box(6, 14)+'G37*', 'X300000Y300000D03*', 'X90000Y90000D03*']) {
    const c = audit({ 'a.gtl': draw(body), 'a.gko': outline }).counts('COPPER-TO-EDGE');
    assert.equal(c.FAIL, 1, body);
    assert.equal(c.PASS, 0);
  }
  assert.equal(audit({ 'a.gtl': draw('G36*'+box(2, 5)+'G37*'), 'a.gko': outline }).counts('COPPER-TO-EDGE').PASS, 1);
});

test('B03 job-only negative copper and contradictory X2 declarations block dependent rules', () => {
  for (const x2 of ['', '%TF.FilePolarity,Positive*%']) {
    const job = JSON.stringify({ FilesAttributes: [{ Path: 'a.gtl', FileFunction: 'Copper,L1,Top', FilePolarity: 'Negative' }] });
    const { counts, files } = audit({ 'a.gtl': x2+trace, 'a.gko': outline, 'a.gbrjob': job, 'a.drl': drill });
    assert.equal(files.find(f => f.role === 'copper_top')!.gerber!.hasNegativePolarity, true);
    for (const id of ['COPPER-TO-EDGE', 'COPPER-CLEARANCE', 'COPPER-TRACE-WIDTH', 'DRILL-ALIGNMENT', 'DRILL-ANNULAR-RING']) {
      assert.ok(counts(id).UNKNOWN > 0, id);
      assert.equal(counts(id).PASS, 0);
    }
    if (x2) assert.ok(counts('PARSE-INTEGRITY').UNKNOWN);
  }
});

test('B04 empty package, empty files, header-only programs and flash-only copper lack samples', () => {
  assert.equal(audit({}).counts('PARSE-INTEGRITY').FAIL, 1);
  for (const body of ['', header+'M02*', draw('X50000Y50000D03*')]) {
    const { counts } = audit({ 'a.gtl': body, 'a.gko': outline, 'a.drl': 'M48\nMETRIC,TZ\n%\nM30\n' });
    for (const id of ['COPPER-TRACE-WIDTH', 'COPPER-CLEARANCE', 'DRILL-ALIGNMENT', 'DRILL-ANNULAR-RING']) {
      assert.ok(counts(id).UNKNOWN, id);
      assert.equal(counts(id).PASS, 0);
    }
  }
});

test('B05 large boxes visit stored ids once and unsafe bounds fail closed', { timeout: 2000 }, () => {
  const grid = new SpatialGrid2D(1, 2);
  grid.insert(0, -1e10, 0, 1e10, 1);
  grid.insert(1, 1, 1, 20, 20);
  const seen: number[] = [];
  grid.query(-1e10, -1e10, 1e10, 1e10, id => { seen.push(id); });
  assert.deepEqual(seen, [0, 1]);
  assert.throws(() => grid.insert(0, Infinity, 0, Infinity, 0), GeometryBudgetError);
  assert.throws(() => grid.query(0, 0, 1e30, 0, () => {}), GeometryBudgetError);
  const large = draw('X0Y0D02*X99999999Y99999999D01*').replace('34Y34', '62Y62');
  assert.equal(audit({ 'a.gtl': large, 'a.gko': outline }).counts('COPPER-TO-EDGE').FAIL, 1);
  const overBudget = draw('G75*X0Y0D02*G03X0Y0I99999999J0D01*').replace('34Y34', '62Y62');
  assert.ok(audit({ 'a.gtl': overBudget }).counts('COPPER-TRACE-WIDTH').UNKNOWN);
});

test('B14 non-circular and hollow sweeps cannot certify trace widths', () => {
  for (const ap of ['R,2X0.2', 'O,2X0.2', 'C,2X1', 'CUSTOM,2']) {
    const copper = '%AMCUSTOM*1,1,$1,0,0*%' + draw('X0Y0D02*X20000Y20000D01*', ap);
    assert.equal(audit({ 'a.gtl': copper }).counts('COPPER-TRACE-WIDTH').UNKNOWN, 1);
    assert.equal(parseGerberFile('a', copper).segments.length, 0);
  }
});

test('B15 G74 direction, radius, quadrant and adaptive sagitta', () => {
  const arc = (command: string) => parseGerberFile('a', draw('G74*X0Y0D02*'+command+'*'));
  const valid = arc('G03X1000000Y1000000I0J1000000D01');
  assert.deepEqual(valid.unsupportedFeatures, []);
  assert.ok(valid.segments.length > 170);
  for (const cmd of ['G02X1000000Y1000000I0J1000000D01', 'G03X10000Y0I0J0D01', 'G03X50000Y0I10000J0D01'])
    assert.ok(arc(cmd).unsupportedFeatures.length);
});

test('B16 stop is not EOF, trailing instructions are diagnosed at their offset', () => {
  const layer = parseGerberFile('a', draw('M00*X10000Y10000D03*')+'X0Y0D03*');
  assert.equal(layer.flashes.length, 1);
  const exc = parseExcellonFile('d', drill.replace('X2', 'M00\nX2')+'X1.0Y1.0\n');
  assert.equal(exc.hits.length, 1);
  for (const parsed of [layer, exc]) {
    assert.match(parsed.unsupportedFeatures.join(' '), /M00 at offset \d+/);
    assert.match(parsed.unsupportedFeatures.join(' '), /after M(?:02|30) at offset \d+/);
  }
});

test('B17 Eagle, KiCad, mechanical candidates, headerless drills and mixed exports', () => {
  for (const [top, bot] of [['a.cmp', 'a.sol'], ['a-F.Cu.gbr', 'a-B.Cu.gbr'], ['a.gtl', 'a.gbl'], ['Gerber_TopLayer.GBR', 'Gerber_BottomLayer.GBR']]) {
    const { files } = audit({ [top]: trace, [bot]: trace, 'nc.txt': drill });
    assert.deepEqual(files.map(f => f.role).sort(), ['copper_bottom', 'copper_top', 'drill_pth']);
  }
  const mechanical = audit({ 'a.gm1': outline, 'a.gtl': trace });
  assert.ok(mechanical.counts('BOARD-OUTLINE-INVALID').UNKNOWN);
  assert.ok(mechanical.counts('DRILL-ALIGNMENT').UNKNOWN);
  assert.ok(mechanical.counts('DRILL-ANNULAR-RING').UNKNOWN);
  assert.ok(audit({ 'v1.gtl': trace, 'v2.gbl': trace }).counts('COPPER-TRACE-WIDTH').UNKNOWN);
});
