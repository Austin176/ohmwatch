// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { computeBucketMetrics } from '../src/bench/metrics.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { importGerberPackage, toGerberDataSummary } from '../src/gerber/gerberImporter.ts';

function gCoord(mm: number): string {
  return String(Math.round(mm * 10000)).padStart(7, '0');
}

function writeCleanGerberSet(dir: string, opts?: { missingSoldermask?: boolean; copperNearEdge?: boolean; extraCopperLayer?: boolean }): void {
  const pads = [
    { x: 9, y: 10 },
    { x: 11, y: 10 },
    { x: 13, y: 10 },
    { x: 15, y: 10 },
    { x: 17, y: 10 },
    { x: 7, y: 10 },
    { x: 5, y: 10 },
  ];
  const padFlashes = pads.map((p) => `X${gCoord(p.x)}Y${gCoord(p.y)}D03*`);
  const edgeLine = opts?.copperNearEdge
    ? ['X0000500Y0050000D02*', 'X0000500Y0150000D01*']
    : ['X0050000Y0140000D02*', 'X0170000Y0140000D01*'];

  writeFileSync(
    join(dir, 'outline.gm1'),
    [
      '%TF.FileFunction,Profile,NP*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.1000*%',
      'D10*',
      'X0000000Y0000000D02*',
      'X0300000Y0000000D01*',
      'X0300000Y0200000D01*',
      'X0000000Y0200000D01*',
      'X0000000Y0000000D01*',
      'M02*',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'top_copper.gtl'),
    [
      '%TF.FileFunction,Copper,L1,Top*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.3000*%',
      '%ADD11C,1.0000*%',
      'D10*',
      ...edgeLine,
      'D11*',
      ...padFlashes,
      'M02*',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'bot_copper.gbl'),
    [
      opts?.extraCopperLayer ? '%TF.FileFunction,Copper,L4,Bot*%' : '%TF.FileFunction,Copper,L2,Bot*%',
      '%FSLAX34Y34*%',
      '%MOMM*%',
      '%ADD10C,0.3000*%',
      'D10*',
      'X0050000Y0050000D02*',
      'X0250000Y0050000D01*',
      'M02*',
    ].join('\n'),
  );
  if (opts?.extraCopperLayer) {
    writeFileSync(
      join(dir, 'inner1.g1'),
      ['%TF.FileFunction,Copper,L2,Inr*%', '%FSLAX34Y34*%', '%MOMM*%', '%ADD10C,0.3000*%', 'D10*', 'X0050000Y0050000D02*', 'X0200000Y0050000D01*', 'M02*'].join('\n'),
    );
    writeFileSync(
      join(dir, 'inner2.g2'),
      ['%TF.FileFunction,Copper,L3,Inr*%', '%FSLAX34Y34*%', '%MOMM*%', '%ADD10C,0.3000*%', 'D10*', 'X0050000Y0080000D02*', 'X0200000Y0080000D01*', 'M02*'].join('\n'),
    );
  }
  if (!opts?.missingSoldermask) {
    writeFileSync(
      join(dir, 'top_mask.gts'),
      ['%TF.FileFunction,Soldermask,Top*%', '%FSLAX34Y34*%', '%MOMM*%', '%ADD11C,1.1000*%', 'D11*', ...padFlashes, 'M02*'].join('\n'),
    );
    writeFileSync(
      join(dir, 'bot_mask.gbs'),
      ['%TF.FileFunction,Soldermask,Bot*%', '%FSLAX34Y34*%', '%MOMM*%', '%ADD11C,1.1000*%', 'D11*', 'X0050000Y0050000D03*', 'M02*'].join('\n'),
    );
  }
  writeFileSync(
    join(dir, 'drill.drl'),
    ['M48', ';TF.FileFunction,Plated,1,2,PTH', 'METRIC,LZ', 'T01C0.400', '%', 'T01', 'X005.000Y005.000', 'M30'].join('\n'),
  );
}

function writeCopperPourConnectivitySet(
  dir: string,
  options?: { foreignNetPad?: boolean; negativePolarity?: boolean },
): void {
  writeCleanGerberSet(dir);
  const lines = [
    '%TF.FileFunction,Copper,L1,Top*%',
    '%FSLAX34Y34*%',
    '%MOMM*%',
    '%ADD10C,0.3000*%',
    '%ADD11C,1.0000*%',
    'D10*',
    '%TO.N,GND*%',
    'X0050000Y0100000D02*',
    'X0100000Y0100000D01*',
    '%TD*%',
    'D11*',
    'X0107500Y0100000D03*',
    '%TD*%',
    ...(options?.foreignNetPad ? ['%TO.N,VCC*%', 'X0119500Y0100000D03*', '%TD*%'] : []),
    ...(options?.negativePolarity ? ['%LPC*%'] : []),
    'G36*',
    'X0045000Y0095000D02*',
    'X0114000Y0095000D01*',
    'X0114000Y0105000D01*',
    'X0045000Y0105000D01*',
    'X0045000Y0095000D01*',
    'G37*',
    'M02*',
  ];
  writeFileSync(join(dir, 'top_copper.gtl'), lines.join('\n'));
}

function createCleanThreeStageSnapshot(gerberDir: string): ProjectSnapshot {
  const pkg = importGerberPackage(gerberDir);
  return {
    projectName: 'stage09-clean-3stage',
    projectUuid: 'stage09-clean-uuid',
    boardName: 'Board1',
    capturedAt: '2026-12-12T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    components: [
      {
        uniqueId: 'c-u1',
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3',
        value: 'AMS1117-3.3',
        footprint: 'SOT-223',
        lcscId: 'C6186',
        addIntoBom: true,
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: '+3V3' },
          { number: '3', name: 'VIN', net: '+5V' },
        ],
      },
      {
        uniqueId: 'c-c1',
        designator: 'C1',
        partNumber: '10uF 16V',
        displayName: '10uF 16V',
        value: '10uF 16V',
        footprint: 'C0805',
        lcscId: 'C15850',
        addIntoBom: true,
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'c-c2',
        designator: 'C2',
        partNumber: '10uF 16V',
        displayName: '10uF 16V',
        value: '10uF 16V',
        footprint: 'C0805',
        lcscId: 'C15850',
        addIntoBom: true,
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '+5V', pins: [{ uniqueId: 'c-u1', designator: 'U1', pinNumber: '3', pinName: 'VIN' }, { uniqueId: 'c-c1', designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: '+3V3', pins: [{ uniqueId: 'c-u1', designator: 'U1', pinNumber: '2', pinName: 'VOUT' }, { uniqueId: 'c-c2', designator: 'C2', pinNumber: '1', pinName: '1' }] },
      {
        name: 'GND',
        pins: [
          { uniqueId: 'c-u1', designator: 'U1', pinNumber: '1', pinName: 'GND' },
          { uniqueId: 'c-c1', designator: 'C1', pinNumber: '2', pinName: '2' },
          { uniqueId: 'c-c2', designator: 'C2', pinNumber: '2', pinName: '2' },
        ],
      },
    ],
    pcbComponents: [
      { designator: 'U1', footprint: 'SOT-223', layer: 1, xMil: 393.7, yMil: 393.7, rotationDeg: 0 },
      { designator: 'C1', footprint: 'C0805', layer: 1, xMil: 590.6, yMil: 393.7, rotationDeg: 0 },
      { designator: 'C2', footprint: 'C0805', layer: 1, xMil: 275.6, yMil: 393.7, rotationDeg: 0 },
    ],
    pcbPads: [
      { designator: 'U1', pinNumber: '1', net: 'GND', xMil: 354.3, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'U1', pinNumber: '2', net: '+3V3', xMil: 433.1, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'U1', pinNumber: '3', net: '+5V', xMil: 511.8, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'C1', pinNumber: '1', net: '+5V', xMil: 590.6, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'C1', pinNumber: '2', net: 'GND', xMil: 669.3, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'C2', pinNumber: '1', net: '+3V3', xMil: 275.6, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
      { designator: 'C2', pinNumber: '2', net: 'GND', xMil: 196.9, yMil: 393.7, padWidthMil: 39.4, padHeightMil: 39.4, layer: 1 },
    ],
    pcbVias: [{ net: 'GND', xMil: 196.9, yMil: 196.9, holeDiameterMil: 15.7, diameterMil: 31.5 }],
    pcbTraceSegments: [
      { net: '+5V', layer: 1, widthMil: 20, x1Mil: 433.1, y1Mil: 393.7, x2Mil: 452.8, y2Mil: 393.7 },
      { net: '+3V3', layer: 1, widthMil: 20, x1Mil: 393.7, y1Mil: 393.7, x2Mil: 334.6, y2Mil: 393.7 },
      { net: 'GND', layer: 1, widthMil: 20, x1Mil: 354.3, y1Mil: 393.7, x2Mil: 295.3, y2Mil: 393.7 },
    ],
    pcbStackup: { layerCount: 2, boardThicknessMm: 1.6, layers: [{ id: 1, name: 'TopLayer', type: 'copper' }, { id: 2, name: 'BottomLayer', type: 'copper' }] },
    pcbRouting: {
      hasRouting: true,
      copperLayerCount: 2,
      totalTraceSegments: 3,
      totalVias: 1,
      unroutedRatlineCount: 0,
      netTraces: [
        { net: '+5V', segmentCount: 1, minWidthMil: 20, totalLengthMil: 19.7, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        { net: '+3V3', segmentCount: 1, minWidthMil: 20, totalLengthMil: 59.1, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        { net: 'GND', segmentCount: 1, minWidthMil: 20, totalLengthMil: 59, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
      ],
      upchargeVias: [],
      extremeVias: [],
      annularRingVias: [],
    },
    gerberData: toGerberDataSummary(pkg, 'jlcpcb-fr4'),
  };
}

describe('Stage 09: 5-Scenario Special Matrix & Honest Benchmark Metrics (Synthetic/Controlled)', () => {
  it('Scenario 5 (All 3 Stages Clean): missing CAM net continuity evidence keeps release incomplete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-clean-'));
    try {
      writeCleanGerberSet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.coverage.stageSummaries?.SCH?.conclusion, 'PASS');
      assert.equal(res.coverage.stageSummaries?.PCB?.conclusion, 'PASS');
      assert.equal(res.coverage.stageSummaries?.GBR?.conclusion, 'UNKNOWN');
      assert.equal(res.coverage.ruleEvaluations?.find(r => r.ruleId === 'GBR-NET-OPEN')?.conclusion, 'UNKNOWN');
      assert.equal(res.coverage.overallReleaseVerdict?.status, 'INCOMPLETE');
      assert.equal(res.coverage.stageSummaries?.SYNC?.conclusion, 'PASS');
      assert.equal(res.coverage.overallReleaseVerdict?.guaranteesFabricationSuccess, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario 1 (SCH Fault on DRC-Pass Board): catches functional overvoltage despite schDrcPassed=true & pcbDrcState=passed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-sch-'));
    try {
      writeCleanGerberSet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      snap.components[0].pins[2].net = '+24V';
      snap.components[1].pins[0].net = '+24V';
      snap.nets[0].name = '+24V';
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(snap.pcbDrcState, 'passed');
      assert.ok(
        res.findings.some((f) => f.stage === 'SCH' && f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE'),
        'should detect AMS1117 24V overvoltage on DRC-pass board',
      );
      assert.equal(res.coverage.stageSummaries?.SCH?.conclusion, 'FAIL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario 2 (PCB Fault with Clean SCH): catches narrow power trace while SCH stays PASS', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-pcb-'));
    try {
      writeCleanGerberSet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      snap.pcbRouting!.netTraces[0] = { net: '+5V', segmentCount: 4, minWidthMil: 5, totalLengthMil: 1772, narrowLengthMil: 1200, sub8MilLengthMil: 1200, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 };
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.coverage.stageSummaries?.SCH?.conclusion, 'PASS');
      assert.ok(
        res.findings.some((f) => f.stage === 'PCB' && f.ruleId === 'PCB-POWER-TRACE-TOO-NARROW'),
        'should flag PCB power trace bottleneck while SCH is PASS',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario 3 (Gerber Fault with Clean SCH & PCB): catches missing soldermask & copper-to-edge violation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-gbr-'));
    try {
      writeCleanGerberSet(dir, { missingSoldermask: true, copperNearEdge: true });
      const snap = createCleanThreeStageSnapshot(dir);
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(res.coverage.stageSummaries?.SCH?.conclusion, 'PASS');
      assert.equal(res.coverage.stageSummaries?.PCB?.conclusion, 'PASS');
      assert.ok(
        res.findings.some((f) => f.stage === 'GBR' && f.ruleId === 'GBR-LAYER-COMPLETENESS'),
        'should flag missing soldermask in GBR stage',
      );
      assert.ok(
        res.findings.some((f) => f.stage === 'GBR' && f.ruleId === 'GBR-COPPER-TO-EDGE'),
        'should flag copper-to-edge violation in GBR stage',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario 4 (Cross-Stage Version Mismatch): catches PCB(2L) vs Gerber(4L) layer mismatch in SYNC stage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-sync-'));
    try {
      writeCleanGerberSet(dir, { extraCopperLayer: true });
      const snap = createCleanThreeStageSnapshot(dir);
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.ok(
        res.findings.some((f) => f.stage === 'SYNC' && f.ruleId === 'SYNC-PCB-GBR-LAYERS'),
        'should catch PCB(2L) vs Gerber(4L) version mismatch',
      );
      assert.equal(res.coverage.stageSummaries?.SYNC?.conclusion, 'FAIL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Honest Benchmark Metrics: separates unconfirmed alerts from TP/FP and returns null precision when ground truth is incomplete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-metrics-'));
    try {
      writeCleanGerberSet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      snap.components[0].pins[2].net = '+24V';
      snap.nets[0].name = '+24V';
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });

      const incompleteMetrics = computeBucketMetrics(
        'holdout',
        [
          {
            sampleId: 'blind-partial-gt',
            bucket: 'holdout',
            expectedDefects: [{ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', designator: 'U1' }],
            groundTruthComplete: false,
            reportedFindings: res.findings,
            coverage: res.coverage,
            durationMs: 12,
          },
        ],
        'Unseen blind holdout subset with partial ground truth',
      );
      assert.equal(incompleteMetrics.tp, 1);
      assert.equal(incompleteMetrics.fp, 0, 'unmatched alerts under incomplete ground truth must NOT be counted as FP');
      assert.equal(incompleteMetrics.precision, null, 'precision must be null when ground truth is incomplete');
      assert.equal(incompleteMetrics.f1, null, 'f1 must be null when ground truth is incomplete');
      assert.equal(incompleteMetrics.recall, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Stage 09 FP Fix: SYNC-SCH-PCB-COMPONENT ignores pad-less/footprint-less silkscreen annotations while catching real extra components', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-fpfix-'));
    try {
      writeCleanGerberSet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      // Add pad-less, footprint-less silkscreen labels (like BLDC ESC board "GND", "+3.3V", "+")
      snap.pcbComponents!.push(
        { designator: 'GND', layer: 1, xMil: 78.7, yMil: 78.7, rotationDeg: 0 },
        { designator: '+3.3V', layer: 1, xMil: 118.1, yMil: 78.7, rotationDeg: 0 },
        { designator: '+', layer: 1, xMil: 157.5, yMil: 78.7, rotationDeg: 0 },
      );
      const resClean = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.ok(
        !resClean.findings.some((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT'),
        'pad-less footprint-less silkscreen annotations must not trigger unexpected extra PCB component FP',
      );

      // Add a real extra PCB component with a footprint -> MUST still be caught
      snap.pcbComponents!.push({ designator: 'R99', footprint: 'R0603', layer: 1, xMil: 551.2, yMil: 551.2, rotationDeg: 0 });
      const resExtra = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      const extraFinding = resExtra.findings.find((f) => f.ruleId === 'SYNC-SCH-PCB-COMPONENT');
      assert.ok(extraFinding, 'real extra PCB component with footprint must still trigger SYNC-SCH-PCB-COMPONENT');
      assert.ok(extraFinding.designators?.includes('R99'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Gerber copper-pour connectivity: same-layer region merges a trace and pad before spacing checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-s09-copper-pour-same-net-'));
    try {
      writeCopperPourConnectivitySet(dir);
      const snap = createCleanThreeStageSnapshot(dir);
      const res = runDeterministicAuditWithCoverage(snap, { fabProfileId: 'jlcpcb-fr4' });
      assert.ok(
        !res.findings.some((finding) => finding.ruleId === 'GBR-COPPER-CLEARANCE'),
        'trace and pad bridged by the same filled copper region must not be reported as an inter-net clearance violation',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Gerber copper-pour connectivity: preserves foreign-net spacing failures and negative-polarity UNKNOWN', () => {
    const foreignNetDir = mkdtempSync(join(tmpdir(), 'ow-s09-copper-pour-foreign-net-'));
    const negativePolarityDir = mkdtempSync(join(tmpdir(), 'ow-s09-copper-pour-negative-'));
    try {
      writeCopperPourConnectivitySet(foreignNetDir, { foreignNetPad: true });
      const foreignSnap = createCleanThreeStageSnapshot(foreignNetDir);
      const foreignRes = runDeterministicAuditWithCoverage(foreignSnap, { fabProfileId: 'jlcpcb-fr4' });
      const clearanceFinding = foreignRes.findings.find((finding) => finding.ruleId === 'GBR-COPPER-CLEARANCE');
      assert.ok(clearanceFinding, 'different-net pad close to a GND copper pour must remain a clearance failure');
      assert.match(clearanceFinding.evidence, /1 处异网间距违规/);
      assert.match(clearanceFinding.evidence, /0 处疑似接触\/短路/);

      writeCopperPourConnectivitySet(negativePolarityDir, { negativePolarity: true });
      const negativeSnap = createCleanThreeStageSnapshot(negativePolarityDir);
      const negativeRes = runDeterministicAuditWithCoverage(negativeSnap, { fabProfileId: 'jlcpcb-fr4' });
      assert.equal(
        negativeRes.coverage.stageSummaries?.GBR?.conclusion,
        'UNKNOWN',
        'negative-polarity copper must remain UNKNOWN rather than being reported as PASS',
      );
    } finally {
      rmSync(foreignNetDir, { recursive: true, force: true });
      rmSync(negativePolarityDir, { recursive: true, force: true });
    }
  });
});
