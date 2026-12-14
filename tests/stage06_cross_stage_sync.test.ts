// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { computeProjectStageHashes, computeStageInvalidation } from '../src/analyzer/stageInvalidation.ts';
import { importGerberPackage, toGerberDataSummary } from '../src/gerber/gerberImporter.ts';

const MM_TO_MIL = 1 / 0.0254;

function makeConsistentGerberDir(
  dir: string,
  opts?: {
    offsetXMm?: number;
    offsetYMm?: number;
    rotate90?: boolean;
    jitterMm?: number;
    layerCount?: number;
    dropSecondPad?: boolean;
    dropMaskOpening?: boolean;
    wrongDrillDiam?: boolean;
  },
): void {
  const ox = opts?.offsetXMm ?? 0;
  const oy = opts?.offsetYMm ?? 0;
  const jit = opts?.jitterMm ?? 0;
  const xf = (x: number, y: number): { x: number; y: number } => {
    const rx = opts?.rotate90 ? -y : x;
    const ry = opts?.rotate90 ? x : y;
    return { x: rx + ox + jit, y: ry + oy - jit };
  };
  const gCoord = (mm: number) => Math.round(mm * 10000);

  // Pads at (5,5), (10,5), (15,5), (12,10) and drill vias at (5,5), (15,5)
  const p1 = xf(5, 5);
  const p2 = xf(10, 5);
  const p3 = xf(15, 5);
  const p4 = xf(12, 10);

  // Board outline (covering transformed coords cleanly)
  const c0 = xf(0, 0);
  const c1 = xf(20, 0);
  const c2 = xf(20, 15);
  const c3 = xf(0, 15);
  writeFileSync(
    join(dir, 'outline.gbr'),
    [
      '%TF.FileFunction,Profile,NP*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.1000*%',
      'D10*',
      `X${gCoord(c0.x)}Y${gCoord(c0.y)}D02*`,
      `G01X${gCoord(c1.x)}Y${gCoord(c1.y)}D01*`,
      `X${gCoord(c2.x)}Y${gCoord(c2.y)}D01*`,
      `X${gCoord(c3.x)}Y${gCoord(c3.y)}D01*`,
      `X${gCoord(c0.x)}Y${gCoord(c0.y)}D01*`,
      'M02*',
    ].join('\n'),
  );

  const topFlashes = [
    `X${gCoord(p1.x)}Y${gCoord(p1.y)}D03*`,
    ...(opts?.dropSecondPad ? [] : [`X${gCoord(p2.x)}Y${gCoord(p2.y)}D03*`]),
    `X${gCoord(p3.x)}Y${gCoord(p3.y)}D03*`,
    `X${gCoord(p4.x)}Y${gCoord(p4.y)}D03*`,
  ];
  writeFileSync(
    join(dir, 'top.gbr'),
    [
      '%TF.FileFunction,Copper,L1,Top*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD11C,1.0000*%',
      '%LPD*%',
      'D11*',
      ...topFlashes,
      'M02*',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'bot.gbr'),
    [
      '%TF.FileFunction,Copper,L2,Bot*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD11C,1.0000*%',
      '%LPD*%',
      'D11*',
      `X${gCoord(p1.x)}Y${gCoord(p1.y)}D03*`,
      `X${gCoord(p3.x)}Y${gCoord(p3.y)}D03*`,
      'M02*',
    ].join('\n'),
  );
  if ((opts?.layerCount ?? 2) === 4) {
    writeFileSync(
      join(dir, 'in1.g2'),
      '%TF.FileFunction,Copper,L2,Inr*%\n%FSLAX34Y34*%\n%MOMM*%\n%ADD11C,1.0000*%\nD11*\nM02*\n',
    );
    writeFileSync(
      join(dir, 'in2.g3'),
      '%TF.FileFunction,Copper,L3,Inr*%\n%FSLAX34Y34*%\n%MOMM*%\n%ADD11C,1.0000*%\nD11*\nM02*\n',
    );
  }
  const maskFlashes = opts?.dropMaskOpening
    ? [`X${gCoord(p1.x)}Y${gCoord(p1.y)}D03*`]
    : [
        `X${gCoord(p1.x)}Y${gCoord(p1.y)}D03*`,
        `X${gCoord(p2.x)}Y${gCoord(p2.y)}D03*`,
        `X${gCoord(p3.x)}Y${gCoord(p3.y)}D03*`,
        `X${gCoord(p4.x)}Y${gCoord(p4.y)}D03*`,
      ];
  writeFileSync(
    join(dir, 'top_mask.gbr'),
    ['%TF.FileFunction,Soldermask,Top*%', '%FSLAX34Y34*%', '%MOMM*%', '%ADD11C,1.1000*%', 'D11*', ...maskFlashes, 'M02*'].join('\n'),
  );
  writeFileSync(
    join(dir, 'bot_mask.gbr'),
    [
      '%TF.FileFunction,Soldermask,Bot*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD11C,1.1000*%',
      'D11*',
      `X${gCoord(p1.x)}Y${gCoord(p1.y)}D03*`,
      `X${gCoord(p3.x)}Y${gCoord(p3.y)}D03*`,
      'M02*',
    ].join('\n'),
  );
  const drillDiam = opts?.wrongDrillDiam ? '0.600' : '0.300';
  writeFileSync(
    join(dir, 'drill.drl'),
    [
      'M48',
      ';TF.FileFunction,Plated,1,2,PTH',
      'METRIC,LZ',
      `T01C${drillDiam}`,
      '%',
      'T01',
      `X${p1.x.toFixed(3)}Y${p1.y.toFixed(3)}`,
      `X${p3.x.toFixed(3)}Y${p3.y.toFixed(3)}`,
      'M30',
    ].join('\n'),
  );
}

function makeBaseConsistentSnapshot(gerberDir?: string): ProjectSnapshot {
  const pkg = gerberDir ? importGerberPackage(gerberDir) : undefined;
  return {
    projectName: 'sync-demo-board',
    capturedAt: '2026-12-12T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      // Multi-unit IC U1A + U1B merged to U1
      {
        uniqueId: 'u1a',
        designator: 'U1A',
        partNumber: 'TEST_OPAMP',
        displayName: 'TEST_OPAMP',
        footprint: 'SOIC-8',
        pins: [{ number: '1', name: 'OUT', net: 'SIG_A' }],
      },
      {
        uniqueId: 'u1b',
        designator: 'U1B',
        partNumber: 'TEST_OPAMP',
        displayName: 'TEST_OPAMP',
        footprint: 'SOIC-8',
        pins: [{ number: '2', name: 'GND', net: 'GND' }],
      },
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: '10k',
        displayName: '10k',
        value: '10k',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: 'SIG_A' },
          { number: '2', name: '2', net: 'AGND' },
        ],
      },
      // Legitimate Net Tie bridging GND <-> AGND
      {
        uniqueId: 'nt1',
        designator: 'NT1',
        partNumber: 'NET_TIE_2P',
        displayName: 'NET_TIE',
        value: 'NET_TIE',
        footprint: 'NET_TIE_0402',
        pins: [
          { number: '1', name: '1', net: 'GND' },
          { number: '2', name: '2', net: 'AGND' },
        ],
      },
      // Legitimate DNP component whose bare-board footprint IS retained on PCB
      {
        uniqueId: 'r_dnp',
        designator: 'R2',
        partNumber: '0R',
        displayName: '0R DNP',
        value: '0R DNP',
        footprint: 'R0603',
        addIntoBom: false,
        pins: [
          { number: '1', name: '1', net: 'SIG_A' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      {
        name: 'SIG_A',
        pins: [
          { uniqueId: 'u1a', designator: 'U1A', pinNumber: '1', pinName: 'OUT' },
          { uniqueId: 'r1', designator: 'R1', pinNumber: '1', pinName: '1' },
          { uniqueId: 'r_dnp', designator: 'R2', pinNumber: '1', pinName: '1' },
        ],
      },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'u1b', designator: 'U1B', pinNumber: '2', pinName: 'GND' },
          { uniqueId: 'nt1', designator: 'NT1', pinNumber: '1', pinName: '1' },
          { uniqueId: 'r_dnp', designator: 'R2', pinNumber: '2', pinName: '2' },
        ],
      },
      {
        name: 'AGND',
        pins: [
          { uniqueId: 'r1', designator: 'R1', pinNumber: '2', pinName: '2' },
          { uniqueId: 'nt1', designator: 'NT1', pinNumber: '2', pinName: '2' },
        ],
      },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    pcbStackup: { layerCount: 2, boardThicknessMm: 1.6, copperWeightOz: 1 },
    pcbRouting: {
      hasRouting: true,
      totalTraceSegments: 4,
      totalVias: 0,
      unroutedRatlineCount: 0,
      netTraces: [],
      upchargeVias: [],
      extremeVias: [],
    },
    pcbComponents: [
      { designator: 'U1', footprint: 'SOIC-8', layer: 1, xMil: 5 * MM_TO_MIL, yMil: 5 * MM_TO_MIL },
      { designator: 'R1', footprint: 'R0603', layer: 1, xMil: 10 * MM_TO_MIL, yMil: 5 * MM_TO_MIL },
      { designator: 'NT1', footprint: 'NET_TIE_0402', layer: 1, xMil: 15 * MM_TO_MIL, yMil: 5 * MM_TO_MIL },
      { designator: 'R2', footprint: 'R0603', layer: 1, xMil: 12 * MM_TO_MIL, yMil: 8 * MM_TO_MIL },
      // Mechanical / testpoint exemptions on PCB
      { designator: 'MH1', footprint: 'M3_HOLE', layer: 1, xMil: 2 * MM_TO_MIL, yMil: 2 * MM_TO_MIL },
      { designator: 'TP1', footprint: 'TP_1MM', layer: 1, xMil: 8 * MM_TO_MIL, yMil: 8 * MM_TO_MIL },
    ],
    pcbPads: [
      { designator: 'U1', pinNumber: '1', net: 'SIG_A', layer: 1, xMil: 5 * MM_TO_MIL, yMil: 5 * MM_TO_MIL, drillMil: 0.3 * MM_TO_MIL },
      { designator: 'R1', pinNumber: '1', net: 'SIG_A', layer: 1, xMil: 10 * MM_TO_MIL, yMil: 5 * MM_TO_MIL },
      { designator: 'U1', pinNumber: '2', net: 'GND', layer: 1, xMil: 15 * MM_TO_MIL, yMil: 5 * MM_TO_MIL, drillMil: 0.3 * MM_TO_MIL },
      // Net Tie bridges GND and AGND legitimately on PCB net 'GND'
      { designator: 'R1', pinNumber: '2', net: 'GND', layer: 1, xMil: 12 * MM_TO_MIL, yMil: 10 * MM_TO_MIL },
    ],
    pcbVias: [],
    ...(pkg ? { gerberData: toGerberDataSummary(pkg, 'jlcpcb-fr4') } : {}),
  };
}

describe('Stage 06: Cross-Stage Consistency & Provenance', () => {
  it('passes when SCH, PCB, and Gerber are all consistent (including multi-unit, DNP, mechanical, Net Tie, and honest provenance)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-sync-clean-'));
    try {
      makeConsistentGerberDir(tmp);
      const snap = makeBaseConsistentSnapshot(tmp);
      const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'], fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.findings.length, 0, `Unexpected sync findings: ${JSON.stringify(res.findings)}`);
      assert.equal(res.coverage.stageSummaries?.SYNC.conclusion, 'PASS');
      assert.equal(res.coverage.overallReleaseVerdict?.status, 'MEETS_CURRENT_REVIEW_CRITERIA');
      assert.equal(res.coverage.overallReleaseVerdict?.guaranteesFabricationSuccess, false);
      assert.ok(res.coverage.overallReleaseVerdict?.message.includes('不保证打板成功'));

      // External import without verified export chain MUST disclose external_unverified_import
      assert.equal(res.coverage.provenance?.gerberExportTrust, 'external_unverified_import');
      assert.equal(res.coverage.provenance?.verifiedGraphicsMatch, true);

      // With verified export chain hash matching pcbHash -> verified_export_chain
      const hashes = computeProjectStageHashes({ snapshot: snap });
      const resTrusted = runDeterministicAuditWithCoverage(snap, {
        stages: ['SYNC'],
        fabProfileId: 'jlcpcb-fr4',
        verifiedExportChainPcbHash: hashes.pcbHash,
      });
      assert.equal(resTrusted.coverage.provenance?.gerberExportTrust, 'verified_export_chain');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('catches SCH-clean but PCB-defective mismatches (missing/extra component, footprint mismatch, DNP removed, split net, illegal short, ratlines)', () => {
    const snap = makeBaseConsistentSnapshot();
    // Remove R1 (missing BOM) & R2 (wired DNP removed), add unexpected C99, change U1 footprint to QFN-16
    snap.pcbComponents = [
      { designator: 'U1', footprint: 'QFN-16', layer: 1, xMil: 200, yMil: 200 },
      { designator: 'NT1', footprint: 'NET_TIE_0402', layer: 1, xMil: 400, yMil: 200 },
      { designator: 'C99', footprint: 'C0603', layer: 1, xMil: 500, yMil: 200 },
    ];
    // Split SIG_A (U1.1 on NET_1, R1.1 on NET_2) AND illegally short SIG_A with GND (U1.2 on NET_1)
    snap.pcbPads = [
      { designator: 'U1', pinNumber: '1', net: 'NET_1', layer: 1, xMil: 200, yMil: 200 },
      { designator: 'R1', pinNumber: '1', net: 'NET_2', layer: 1, xMil: 300, yMil: 200 },
      { designator: 'U1', pinNumber: '2', net: 'NET_1', layer: 1, xMil: 220, yMil: 200 },
    ];
    snap.pcbRouting!.unroutedRatlineCount = 2;

    const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] });
    const titles = res.findings.map((f) => f.title).join(' | ');
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT' && f.title.includes('遗漏')));
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT' && f.title.includes('DNP')));
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT' && f.title.includes('意外器件')));
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT' && f.title.includes('封装不匹配')));
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-NETLIST' && f.title.includes('拓扑断裂')), titles);
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-NETLIST' && f.title.includes('意外短路')), titles);
    assert.ok(res.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-NETLIST' && f.title.includes('未布通飞线')), titles);
    assert.equal(res.coverage.overallReleaseVerdict?.status, 'BLOCKED');
  });

  it('is invariant to pure net renaming between SCH and PCB when endpoint partitions match', () => {
    const snap = makeBaseConsistentSnapshot();
    // Rename PCB nets completely while keeping exact endpoint topology
    for (const pad of snap.pcbPads!) {
      if (pad.net === 'SIG_A') pad.net = 'RENAMED_SIGNAL_999';
      if (pad.net === 'GND') pad.net = 'RENAMED_GROUND_000';
    }
    const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] });
    assert.equal(res.findings.filter((f) => f.ruleId === 'SYNC-SCH-PCB-NETLIST').length, 0);
  });

  it('catches PCB-clean but Gerber-defective / version-mixed mismatches (layer count, drill diam, missing pad & mask opening)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-sync-stale-gbr-'));
    try {
      makeConsistentGerberDir(tmp, {
        dropSecondPad: true,
        dropMaskOpening: true,
        wrongDrillDiam: true,
      });
      const snap = makeBaseConsistentSnapshot(tmp);
      snap.pcbStackup!.layerCount = 4; // PCB is 4-layer, Gerber is 2-layer -> version mix!
      const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'], fabProfileId: 'jlcpcb-fr4' });
      const ids = new Set(res.findings.map((f) => f.ruleId));
      assert.ok(ids.has('SYNC-PCB-GBR-LAYERS'), 'Expected 4L vs 2L layer mismatch');
      assert.ok(ids.has('SYNC-PCB-GBR-DRILLS'), 'Expected drill diameter mismatch');
      assert.ok(ids.has('SYNC-PCB-GBR-COPPER-MASK'), 'Expected missing pad & soldermask opening');
      assert.equal(res.coverage.overallReleaseVerdict?.status, 'BLOCKED');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tolerates legitimate Gerber origin offset, 90° rotation, and ±0.02mm manufacturing rounding precision', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-sync-xform-'));
    try {
      makeConsistentGerberDir(tmp, {
        offsetXMm: 50.0,
        offsetYMm: -30.0,
        rotate90: true,
        jitterMm: 0.02,
      });
      const snap = makeBaseConsistentSnapshot(tmp);
      const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'], fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.findings.length, 0, `Expected transform/tolerance invariance, got: ${JSON.stringify(res.findings)}`);
      assert.equal(res.coverage.stageSummaries?.SYNC.conclusion, 'PASS');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honestly marks UNKNOWN on missing mappings and invalidates stages strictly by dependency graph on file changes', () => {
    // 1. Missing pcbComponents/pcbPads mapping -> UNKNOWN & INCOMPLETE (never PASS)
    const snapMissing = makeBaseConsistentSnapshot();
    snapMissing.pcbComponents = [];
    snapMissing.pcbPads = [];
    const resMissing = runDeterministicAuditWithCoverage(snapMissing, { stages: ['SYNC'] });
    assert.equal(resMissing.coverage.stageSummaries?.SYNC.conclusion, 'UNKNOWN');
    assert.equal(resMissing.coverage.overallReleaseVerdict?.status, 'INCOMPLETE');

    // 2. Dependency invalidation when PCB changes vs when fab profile changes
    const snapA = makeBaseConsistentSnapshot();
    const hA = computeProjectStageHashes({ snapshot: snapA });

    const snapPcbEdited = makeBaseConsistentSnapshot();
    snapPcbEdited.pcbPads![0].xMil += 100;
    const hPcb = computeProjectStageHashes({ snapshot: snapPcbEdited });
    const invPcb = computeStageInvalidation(hA, hPcb);
    assert.deepEqual(invPcb.invalidatedStages, ['PCB', 'SYNC']);
    assert.deepEqual(invPcb.validStages, ['SCH', 'GBR']);

    const snapFabChanged = makeBaseConsistentSnapshot();
    snapFabChanged.gerberData = { files: [], parsed: false, fabProfileId: 'custom-fab' };
    const hFab = computeProjectStageHashes({ snapshot: snapFabChanged });
    const invFab = computeStageInvalidation(hA, hFab);
    assert.equal(invFab.isAnyStale, true);
    assert.ok(invFab.reasons.GBR.includes('PROCESS_SPEC_CHANGED'));
  });

  it('tolerates compatible footprint aliases (UUID, metric/imperial, SOT-25/TSOT-23-5) and non-polarized 2-pin pad swaps', () => {
    const snap = makeBaseConsistentSnapshot();
    snap.components.push(
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: '100nF',
        displayName: '100nF',
        footprint: '0603',
        pins: [
          { number: '1', name: '1', net: 'SIG_A' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u2',
        designator: 'U2',
        partNumber: 'TEST_REG',
        displayName: 'TEST_REG',
        footprint: 'SOT-25',
        pins: [{ number: '1', name: 'GND', net: 'GND' }],
      },
    );
    snap.pcbComponents!.push(
      { designator: 'C1', footprint: 'CAP-SMD_L1.6-W0.8', layer: 1, xMil: 220, yMil: 220 },
      { designator: 'U2', footprint: 'TSOT-23-5_L2.9-W1.6-P0.95', layer: 1, xMil: 260, yMil: 260 },
    );
    // Swap C1 pins 1 <-> 2 on PCB (electrically identical for MLCC)
    snap.pcbPads!.push(
      { designator: 'C1', pinNumber: '1', net: 'GND', layer: 1, xMil: 215, yMil: 220 },
      { designator: 'C1', pinNumber: '2', net: 'SIG_A', layer: 1, xMil: 225, yMil: 220 },
      { designator: 'U2', pinNumber: '1', net: 'GND', layer: 1, xMil: 260, yMil: 260 },
    );
    const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] });
    assert.equal(res.findings.length, 0, `Unexpected SYNC false positives: ${JSON.stringify(res.findings)}`);
  });
});
