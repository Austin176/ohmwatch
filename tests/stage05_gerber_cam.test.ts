// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import {
  createStandaloneGerberSnapshot,
  readZipEntriesSafely,
} from '../src/gerber/gerberImporter.ts';
import { JLCPCB_FR4_STANDARD_PROFILE, resolveEffectiveFabLimits } from '../src/gerber/processProfile.ts';

/** Minimal pure-Node ZIP builder for deterministic in-memory/on-disk Gerber archive tests. */
function buildTestZip(
  entries: Array<{ name: string; data: Buffer | string; deflate?: boolean; unixMode?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data, 'utf8');
    const comp = ent.deflate ? deflateRawSync(raw) : raw;
    const method = ent.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc omitted in test builder
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(ent.unixMode ? (3 << 8) | 20 : 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(ent.unixMode ? (ent.unixMode << 16) >>> 0 : 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeClean2LayerFiles(): Record<string, string> {
  // 20mm x 15mm clean 2-layer board with arcs (G02/G03), region (G36/G37), simple macro (%AM), G85 slot, X2 attrs
  return {
    'board.gbrjob': JSON.stringify({
      GeneralSpecs: { LayerNumber: 2, BoardThickness: 1.6, Size: { X: 20.0, Y: 15.0 } },
      FilesAttributes: [
        { Path: 'board-F_Cu.gbr', FileFunction: 'Copper,L1,Top', FilePolarity: 'Positive' },
        { Path: 'board-B_Cu.gbr', FileFunction: 'Copper,L2,Bot', FilePolarity: 'Positive' },
        { Path: 'board-F_Mask.gbr', FileFunction: 'Soldermask,Top', FilePolarity: 'Negative' },
        { Path: 'board-B_Mask.gbr', FileFunction: 'Soldermask,Bot', FilePolarity: 'Negative' },
        { Path: 'board-F_Silk.gbr', FileFunction: 'Legend,Top', FilePolarity: 'Positive' },
        { Path: 'board-Edge_Cuts.gbr', FileFunction: 'Profile,NP', FilePolarity: 'Positive' },
      ],
    }),
    'board-Edge_Cuts.gbr': [
      '%TF.FileFunction,Profile,NP*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.1000*%',
      'D10*',
      'X0Y0D02*',
      'G01X200000Y0D01*',
      'X200000Y150000D01*',
      'X0Y150000D01*',
      'X0Y0D01*',
      'M02*',
    ].join('\n'),
    'board-F_Cu.gbr': [
      '%TF.FileFunction,Copper,L1,Top*%',
      '%TF.FilePolarity,Positive*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%AMROUNDPAD*1,1,$1,0,0*%',
      '%ADD10C,0.2500*%',
      '%ADD11ROUNDPAD,1.0000*%',
      '%LPD*%',
      'D11*',
      'X50000Y50000D03*',
      'X150000Y50000D03*',
      'D10*',
      'X50000Y50000D02*',
      'G01X100000Y50000D01*',
      'G75*',
      'G03X120000Y70000I0J20000D01*',
      'G01X150000Y50000D01*',
      'G36*',
      'X20000Y100000D02*',
      'G01X60000Y100000D01*',
      'X60000Y130000D01*',
      'X20000Y130000D01*',
      'X20000Y100000D01*',
      'G37*',
      'M02*',
    ].join('\n'),
    'board-B_Cu.gbr': [
      '%TF.FileFunction,Copper,L2,Bot*%',
      '%TF.FilePolarity,Positive*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.2500*%',
      '%ADD11C,1.0000*%',
      '%LPD*%',
      'D11*',
      'X50000Y50000D03*',
      'X150000Y50000D03*',
      'M02*',
    ].join('\n'),
    'board-F_Mask.gbr': [
      '%TF.FileFunction,Soldermask,Top*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD11C,1.1000*%',
      'D11*',
      'X50000Y50000D03*',
      'X150000Y50000D03*',
      'M02*',
    ].join('\n'),
    'board-B_Mask.gbr': [
      '%TF.FileFunction,Soldermask,Bot*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD11C,1.1000*%',
      'D11*',
      'X50000Y50000D03*',
      'X150000Y50000D03*',
      'M02*',
    ].join('\n'),
    'board-F_Silk.gbr': [
      '%TF.FileFunction,Legend,Top*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.2000*%',
      'D10*',
      'X80000Y110000D02*',
      'G01X120000Y110000D01*',
      'M02*',
    ].join('\n'),
    'board-PTH.drl': [
      'M48',
      ';TF.FileFunction,Plated,1,2,PTH',
      'METRIC,LZ',
      'T01C0.300',
      'T02C0.600',
      '%',
      'T01',
      'X5.000Y5.000',
      'X15.000Y5.000',
      'T02',
      'X10.000Y12.000G85X12.000Y12.000',
      'M30',
    ].join('\n'),
  };
}

describe('Stage 05: Gerber & CAM Manufacturing Review', () => {
  it('verifies JLCPCB FR-4 versioned process profile metadata and layer-tier thresholds', () => {
    assert.equal(JLCPCB_FR4_STANDARD_PROFILE.sourceUrl, 'https://jlcpcb.com/capabilities/pcb-capabilities');
    const lim2L = resolveEffectiveFabLimits(JLCPCB_FR4_STANDARD_PROFILE, { layerCount: 2, copperOz: 1 });
    const lim4L = resolveEffectiveFabLimits(JLCPCB_FR4_STANDARD_PROFILE, { layerCount: 4, copperOz: 1 });
    assert.equal(lim2L.minTraceWidthMm, 0.10);
    assert.equal(lim4L.minTraceWidthMm, 0.09);
    assert.equal(lim2L.minPlatedSlotWidthMm, 0.50);
    assert.equal(lim4L.minPlatedSlotWidthMm, 0.35);
    assert.equal(lim2L.minCopperToEdgeMm, 0.20);
  });

  it('passes a clean 2-layer Gerber X2 + Excellon + .gbrjob ZIP archive with arcs, regions, macro, and G85 slot', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-clean-'));
    try {
      const files = makeClean2LayerFiles();
      const zipPath = join(tmp, 'clean-2layer.zip');
      writeFileSync(
        zipPath,
        buildTestZip(Object.entries(files).map(([name, data]) => ({ name, data, deflate: true }))),
      );

      const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(zipPath, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(gerberPackage.parsed, true);
      assert.equal(gerberPackage.copperLayerCount, 2);
      const topCu = gerberPackage.files.find((f) => f.role === 'copper_top');
      assert.ok(topCu?.gerber);
      assert.equal(topCu.roleSource, 'x2_attribute');
      assert.ok(topCu.gerber.arcCount >= 1, 'Expected G03 arc to be parsed');
      assert.equal(topCu.gerber.regions.length, 1, 'Expected G36/G37 region to be parsed');
      assert.deepEqual(topCu.gerber.macroNames, ['ROUNDPAD']);

      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.findings.length, 0, `Unexpected findings: ${JSON.stringify(res.findings)}`);
      assert.equal(res.coverage.stageSummaries?.GBR.runState, 'COMPLETED');
      assert.equal(res.coverage.stageSummaries?.GBR.conclusion, 'PASS');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports 4-layer imperial (%MOIN*% / INCH) Gerber + Excellon packages', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-4l-in-'));
    try {
      // 1.0 in x 1.0 in (25.4mm x 25.4mm), 4-layer, 4 mil (0.1016mm >= 0.09mm ML limit) trace
      const write = (name: string, content: string) => writeFileSync(join(tmp, name), content, 'utf8');
      write(
        'board.gbrjob',
        JSON.stringify({ GeneralSpecs: { LayerNumber: 4, Size: { X: 25.4, Y: 25.4 } } }),
      );
      write(
        'outline.gko',
        '%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.0050*%\nD10*\nX0Y0D02*\nG01X10000Y0D01*\nX10000Y10000D01*\nX0Y10000D01*\nX0Y0D01*\nM02*\n',
      );
      const cuBase = (fn: string) =>
        `%TF.FileFunction,${fn}*%\n%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.0040*%\n%ADD11C,0.0400*%\n%LPD*%\nD11*\nX5000Y5000D03*\nD10*\nX2000Y2000D02*\nG01X8000Y2000D01*\nM02*\n`;
      write('L1.gtl', cuBase('Copper,L1,Top'));
      write('L2.g2', cuBase('Copper,L2,Inr'));
      write('L3.g3', cuBase('Copper,L3,Inr'));
      write('L4.gbl', cuBase('Copper,L4,Bot'));
      write('top.gts', '%FSLAX24Y24*%\n%MOIN*%\n%ADD11C,0.0440*%\nD11*\nX5000Y5000D03*\nM02*\n');
      write('bot.gbs', '%FSLAX24Y24*%\n%MOIN*%\n%ADD11C,0.0440*%\nD11*\nX5000Y5000D03*\nM02*\n');
      write('drill.drl', 'M48\nINCH,LZ\nT01C0.012\n%\nT01\nX0.5000Y0.5000\nM30\n');

      const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(gerberPackage.copperLayerCount, 4);
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.findings.length, 0, `Unexpected findings: ${JSON.stringify(res.findings)}`);
      assert.equal(res.coverage.stageSummaries?.GBR.conclusion, 'PASS');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honestly emits UNKNOWN (never PASS) for negative polarity (%LPC*%) and complex %AM macro expressions', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-lpc-'));
    try {
      const files = makeClean2LayerFiles();
      // Inject %LPC*% negative polarity + complex macro with variable assignment $2=$1/2
      files['board-F_Cu.gbr'] = [
        '%TF.FileFunction,Copper,L1,Top*%',
        '%FSLAX34Y34*%',
        '%MOMM*%',
        '%AMCOMPLEX*$2=$1/2*1,1,$2,0,0*%',
        '%ADD10C,0.2500*%',
        '%ADD11COMPLEX,1.0000*%',
        '%LPD*%',
        'D11*',
        'X50000Y50000D03*',
        '%LPC*%',
        'D10*',
        'X50000Y50000D02*',
        'G01X100000Y50000D01*',
        'M02*',
      ].join('\n');
      for (const [k, v] of Object.entries(files)) writeFileSync(join(tmp, k), v, 'utf8');

      const { snapshot } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'jlcpcb-fr4' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      const clr = res.findings.find((f) => f.ruleId === 'GBR-COPPER-CLEARANCE');
      const parse = res.findings.find((f) => f.ruleId === 'GBR-PARSE-INTEGRITY');
      assert.ok(clr && clr.conclusion === 'UNKNOWN', 'Expected LPC layer clearance to be UNKNOWN, never PASS');
      assert.ok(parse && parse.conclusion === 'UNKNOWN', 'Expected complex %AM macro to emit UNKNOWN');
      assert.notEqual(res.coverage.stageSummaries?.GBR.conclusion, 'PASS');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not claim fab compliance when fabProfileId is "none"', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-nofab-'));
    try {
      const files = makeClean2LayerFiles();
      for (const [k, v] of Object.entries(files)) writeFileSync(join(tmp, k), v, 'utf8');

      const { snapshot } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'none' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'none' });
      const twEval = res.coverage.ruleEvaluations?.find((r) => r.ruleId === 'GBR-COPPER-TRACE-WIDTH');
      assert.ok(twEval && twEval.counts.NOT_APPLICABLE > 0 && twEval.counts.PASS === 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects synthetic manufacturing defects: narrow trace, copper short, undersized drill/slot/ring, copper-to-edge, silkscreen-over-pad, open outline, drill offset', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-defects-'));
    try {
      // Synthetic defect fixture (explicitly labeled)
      writeFileSync(
        join(tmp, 'board.gbrjob'),
        JSON.stringify({ GeneralSpecs: { LayerNumber: 4 } }), // Mismatch vs 2 actual copper layers
      );
      // Unclosed outline (missing closing edge)
      writeFileSync(
        join(tmp, 'outline.gko'),
        '%FSLAX34Y34*%\n%MOMM*%\n%ADD10C,0.1000*%\nD10*\nX0Y0D02*\nG01X200000Y0D01*\nX200000Y150000D01*\nX0Y150000D01*\nM02*\n',
      );
      // Top copper with: 0.06mm trace (<0.10mm), two parallel traces 0.05mm apart (spacing fail) + touching (short),
      // pad at (5,5) diam 0.40mm (ring 0.05mm for 0.30mm drill), trace near edge at X=0.05mm
      writeFileSync(
        join(tmp, 'top.gtl'),
        [
          '%TF.FileFunction,Copper,L1,Top*%',
          '%FSLAX34Y34*%',
          '%MOMM*%',
          '%ADD10C,0.0600*%',
          '%ADD11C,0.2000*%',
          '%ADD12C,0.4000*%',
          '%LPD*%',
          'D12*',
          'X50000Y50000D03*',
          'D10*',
          'X20000Y80000D02*',
          'G01X80000Y80000D01*',
          'D11*',
          // X2 object attributes establish two distinct electrical nets. Without these
          // labels a pure-Gerber contact is not sufficient evidence to call a physical short.
          '%TO.N,NET_A*%',
          'X100000Y100000D02*',
          'G01X140000Y100000D01*',
          '%TD.N*%',
          '%TO.N,NET_B*%',
          'X100000Y101500D02*',
          'G01X140000Y101500D01*', // centers 0.15mm apart with 0.20mm width -> confirmed foreign-net overlap
          '%TD.N*%',
          'M02*',
        ].join('\n'),
      );
      writeFileSync(
        join(tmp, 'bot.gbl'),
        '%TF.FileFunction,Copper,L2,Bot*%\n%FSLAX34Y34*%\n%MOMM*%\n%ADD12C,0.4000*%\nD12*\nX50000Y50000D03*\nM02*\n',
      );
      // Soldermask with 2 pads having 0.05mm bridge (< 0.10mm green dam) + silkscreen crossing pad (5,5)
      writeFileSync(
        join(tmp, 'top.gts'),
        '%TF.FileFunction,Soldermask,Top*%\n%FSLAX34Y34*%\n%MOMM*%\n%ADD11C,1.0000*%\nD11*\nX50000Y50000D03*\nX60500Y50000D03*\nM02*\n',
      );
      writeFileSync(
        join(tmp, 'top.gto'),
        '%TF.FileFunction,Legend,Top*%\n%FSLAX34Y34*%\n%MOMM*%\n%ADD10C,0.1000*%\nD10*\nX40000Y50000D02*\nG01X60000Y50000D01*\nM02*\n',
      );
      // Drill: T01=0.30mm at (5,5) (small ring), T02=0.10mm (<0.15mm) at (30,30) (out of bounds!), T03=0.30mm slot (<0.50mm 2L)
      writeFileSync(
        join(tmp, 'drill.drl'),
        'M48\nMETRIC,LZ\nT01C0.300\nT02C0.100\nT03C0.300\n%\nT01\nX5.000Y5.000\nT02\nX30.000Y30.000\nT03\nX8.000Y12.000G85X9.000Y12.000\nM30\n',
      );

      const { snapshot } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'jlcpcb-fr4' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      const ruleIds = new Set(res.findings.map((f) => f.ruleId));

      assert.ok(ruleIds.has('GBR-LAYER-COMPLETENESS'), 'Expected layer count mismatch / missing bot mask');
      assert.ok(ruleIds.has('GBR-BOARD-OUTLINE-INVALID'), 'Expected unclosed outline FAIL');
      assert.ok(ruleIds.has('GBR-DRILL-ALIGNMENT'), 'Expected out-of-bounds drill offset FAIL');
      assert.ok(ruleIds.has('GBR-COPPER-TRACE-WIDTH'), 'Expected narrow trace width FAIL');
      assert.ok(ruleIds.has('GBR-COPPER-CLEARANCE'), 'Expected copper short/clearance FAIL');
      assert.ok(ruleIds.has('GBR-DRILL-ANNULAR-RING'), 'Expected undersized drill/slot/ring FAIL');
      assert.ok(ruleIds.has('GBR-SOLDERMASK-SILKSCREEN'), 'Expected solder mask bridge & silkscreen-over-pad RISK');
      assert.equal(res.coverage.stageSummaries?.GBR.conclusion, 'FAIL');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects copper-to-edge violation on a valid closed outline', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-edge-'));
    try {
      const files = makeClean2LayerFiles();
      // Place a copper trace at X=0.08mm (width 0.12mm -> 0.02mm from X=0 edge, < 0.20mm limit)
      files['board-F_Cu.gbr'] = files['board-F_Cu.gbr'].replace(
        'M02*',
        'D10*\nX1000Y30000D02*\nG01X1000Y70000D01*\nM02*',
      );
      for (const [k, v] of Object.entries(files)) writeFileSync(join(tmp, k), v, 'utf8');

      const { snapshot } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'jlcpcb-fr4' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      assert.ok(res.findings.some((f) => f.ruleId === 'GBR-COPPER-TO-EDGE' && f.conclusion === 'FAIL'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects truncated/corrupt Gerber files and never auto-passes', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-trunc-'));
    try {
      // Truncated file: missing M02*
      writeFileSync(join(tmp, 'top.gtl'), '%FSLAX34Y34*%\n%MOMM*%\n%ADD10C,0.2500*%\nD10*\nX10000Y10000D02*\n');
      const { snapshot } = createStandaloneGerberSnapshot(tmp, { fabProfileId: 'jlcpcb-fr4' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      assert.ok(res.findings.some((f) => f.ruleId === 'GBR-PARSE-INTEGRITY' && f.conclusion === 'FAIL'));
      const clrEval = res.coverage.ruleEvaluations?.find((r) => r.ruleId === 'GBR-COPPER-CLEARANCE');
      assert.ok(clrEval && clrEval.counts.PASS === 0, 'Corrupt copper file must not auto-PASS clearance');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hardens ZIP import against path traversal, symlinks, duplicate paths, and zip bombs (never auto-passes)', () => {
    // 1. Path traversal + symlink + duplicate path
    const maliciousZip = buildTestZip([
      { name: '../escape.gtl', data: 'evil' },
      { name: 'C:/Windows/evil.gtl', data: 'evil' },
      { name: 'link.gtl', data: '/etc/passwd', unixMode: 0o120777 },
      { name: 'top.gtl', data: 'M02*' },
      { name: 'TOP.GTL', data: 'M02*' },
    ]);
    const secRes = readZipEntriesSafely(maliciousZip);
    const codes = new Set(secRes.securityIssues.map((i) => i.code));
    assert.ok(codes.has('PATH_TRAVERSAL'), 'Must reject path traversal');
    assert.ok(codes.has('SYMLINK_REJECTED'), 'Must reject symlink');
    assert.ok(codes.has('DUPLICATE_PATH'), 'Must reject duplicate normalized paths');

    // 2. Zip bomb (highly compressible 200KB zeros deflated to < 500 bytes -> ratio > 100x)
    const bombBuf = buildTestZip([{ name: 'bomb.gtl', data: Buffer.alloc(200 * 1024, 0), deflate: true }]);
    const bombRes = readZipEntriesSafely(bombBuf);
    assert.ok(
      bombRes.securityIssues.some((i) => i.code === 'ZIP_BOMB_RATIO' || i.code === 'ZIP_BOMB_SIZE'),
      `Expected zip bomb rejection, got: ${JSON.stringify(bombRes.securityIssues)}`,
    );

    // 3. End-to-end audit on malicious ZIP must emit FAIL + UNKNOWN, never PASS
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-gbr-malzip-'));
    try {
      const zipPath = join(tmp, 'malicious.zip');
      writeFileSync(zipPath, maliciousZip);
      const { snapshot } = createStandaloneGerberSnapshot(zipPath, { fabProfileId: 'jlcpcb-fr4' });
      const res = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'], fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.coverage.stageSummaries?.GBR.conclusion, 'FAIL');
      assert.ok(res.findings.some((f) => f.ruleId === 'GBR-PARSE-INTEGRITY' && f.severity === 'critical'));
      const twEval = res.coverage.ruleEvaluations?.find((r) => r.ruleId === 'GBR-COPPER-TRACE-WIDTH');
      assert.ok(twEval && twEval.counts.UNKNOWN > 0 && twEval.counts.PASS === 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
