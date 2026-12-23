// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { supplementStagedGeometry } from '../src/collector/eprj3Loader.ts';
import { buildLcedaCollectorScript } from '../src/collector/lcedaCollector.ts';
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

  it('separates short supply branches without missing connected chains, crossings or via transitions', () => {
    const test = (offset: number, layer = 1, via = false, truncated = false) => {
      const snap = makeBaseConsistentSnapshot();
      const line = { net: '3V3', layer: 1, widthMil: 5, x1Mil: 0, y1Mil: 0, x2Mil: 220, y2Mil: 0 };
      snap.pcbTraceSegments = [line, { ...line, layer, x1Mil: offset, x2Mil: offset, y1Mil: -110, y2Mil: 110 }];
      if (via) snap.pcbVias = [{ net: '3V3', xMil: offset, yMil: 0, diameterMil: 20, holeDiameterMil: 10 }];
      Object.assign(snap.pcbRouting!, { totalVias: Number(via), totalTraceSegments: truncated ? 3 : 2,
        netTraces: [{ net: '3V3', segmentCount: 2, totalLengthMil: 440, minWidthMil: 5, narrowLengthMil: 440,
          sub8MilLengthMil: 440, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 }] });
      return runDeterministicAuditWithCoverage(snap, { stages: ['PCB'] }).findings.find(f => f.ruleId === 'PCB-POWER-TRACE-TOO-NARROW')!;
    };
    assert.equal(test(250).severity, 'medium');
    assert.equal(test(220).severity, 'high');
    assert.equal(test(100).severity, 'high');
    assert.equal(test(100, 2).severity, 'medium');
    assert.equal(test(100, 2, true).severity, 'high');
    assert.equal(test(250, 1, false, true).severity, 'high');
  });

  it('does not lose a narrow supply trace when the editor divides it into short segments', () => {
    const script = buildLcedaCollectorScript();
    const record = script.slice(script.indexOf('const recordCopperSegment ='), script.indexOf('const readPcbSafe ='));
    const segments = new Function(`
      const isCopperLayer = () => true, usedCopperLayers = new Set(), pcbTraceSegments = [], pcbNetTraceMap = new Map(), r2 = n => n;
      let pcbTotalTraceSegments = 0;
      ${record}
      for (let i = 0; i < 50; i++) recordCopperSegment(String(i), '3V3', 1, 10*i, 0, 10*i+10, 0, 4);
      return pcbNetTraceMap.get('3V3');
    `)();
    assert.equal(segments.sub5MilLengthMil, 500);
    assert.equal(segments.sub8MilLengthMil, 500);
    assert.equal(segments.sub3p5MilLengthMil, 0);
  });

  it('reads unnumbered through holes and slots without counting surface pad settings', () => {
    const script = buildLcedaCollectorScript();
    const loop = script.slice(script.indexOf('const padOwners = new Map()'), script.indexOf('for (const pour of pcbPoursRaw)'));
    const collect = new Function('pcbPadsRaw', `
      const r2 = n => Number(n.toFixed(2)), pcbPadRecords = [], pcbPadDrills = [], pcbDrillIssues = new Set();
      const pcbComponentRecords = [], pcbDrcApiFailures = [], pcbComps = [{
        getState_Designator: () => 'J1', getState_Layer: () => 'BottomLayer', getState_PrimitiveId: () => 'c1', getState_Pads: () => [{ primitiveId: 'e3' }]
      }];
      ${loop}
      return { pcbPadDrills, pcbDrillIssues, pcbPadRecords, pcbComponentRecords };
    `);
    const pad = { getState_X: () => 1, getState_Y: () => 2, getState_Layer: () => 12, getState_Hole: () => ['ROUND', 20] };
    const result = collect([pad, { ...pad, getState_Layer: () => 1 },
      { ...pad, getState_Hole: () => ['SLOT', 12, 30], getState_HoleRotation: () => 90 }]);
    const live = collect([{ ...pad, getState_Layer: () => 1, getState_PrimitiveId: () => 'c1e3',
      getState_PadNumber: () => '3', getState_Pad: () => ['RECT', 12, 18, 0] }]);
    assert.equal(live.pcbComponentRecords[0].layer, 2);
    assert.equal(live.pcbComponentRecords[0].mirrored, true);
    assert.equal(live.pcbPadRecords[0].designator, 'J1');
    assert.ok(collect([{ ...pad, getState_PadNumber: () => '2' }]).pcbDrillIssues.has('PAD_OWNER_UNAVAILABLE'));
    assert.equal(live.pcbPadRecords[0].padHeightMil, 18);
    assert.equal(live.pcbPadDrills.length, 0);
    assert.equal(result.pcbPadDrills.length, 2);
    assert.equal(result.pcbPadDrills[0].drillMil, 20);
    assert.equal(result.pcbPadDrills[1].slotAngleDeg, 90);
    assert.equal(result.pcbPadDrills[1].slotLengthMil, 30);
    assert.equal(result.pcbDrillIssues.size, 0);
    assert.ok(collect(Array(5001).fill(pad)).pcbDrillIssues.has('PAD_LIMIT_5000'));
  });

  it('uses staged drill geometry once, only for matching boards and live holes', () => {
    const source = makeBaseConsistentSnapshot();
    source.boardId = 'A';
    source.pcbComponents = source.pcbComponents!.filter(c => ['U1', 'R1'].includes(c.designator));
    source.pcbRoundCutouts = [{ xMil: 4, yMil: 7, diameterMil: 10 }];
    source.pcbPads!.forEach((p, i) => { p.id = 'c:' + i; });
    const board = structuredClone(source);
    board.pcbRoundCutouts = undefined;
    board.pcbPadDrills = board.pcbPads!.filter(p => p.drillMil);
    board.pcbPadDrills.forEach(p => { p.id = p.id!.replace(':', ''); });
    board.pcbDrillIssues = ['FOOTPRINT_DRILLS_UNAVAILABLE', 'VIA_LIMIT_4000'];
    supplementStagedGeometry(board, { ...source, boardId: 'B' });
    assert.equal(board.pcbRoundCutouts, undefined);
    const rotated = structuredClone(source);
    rotated.pcbComponents![0].rotationDeg = 90;
    board.pcbComponents![0].rotationDeg = 0;
    supplementStagedGeometry(board, rotated);
    assert.equal(board.pcbRoundCutouts, undefined);
    const duplicate = structuredClone(board);
    duplicate.pcbComponents![1] = duplicate.pcbComponents![0];
    supplementStagedGeometry(duplicate, source);
    assert.equal(duplicate.pcbRoundCutouts, undefined);
    board.pcbPadDrills[0].xMil += 2;
    supplementStagedGeometry(board, source);
    assert.equal(board.pcbRoundCutouts, undefined);
    board.pcbPadDrills[0].xMil -= 2;
    supplementStagedGeometry(board, source);
    assert.deepEqual(board.pcbRoundCutouts, source.pcbRoundCutouts);
    assert.deepEqual(board.pcbDrillIssues, ['VIA_LIMIT_4000']);
    assert.equal(board.pcbPadDrills.length, 2);
  });

  it('uses measured via dimensions for the whole board, including items after the 20-item live sample', () => {
    const live = makeBaseConsistentSnapshot();
    live.pcbComponents = live.pcbComponents!.slice(0, 2);
    live.pcbDrillIssues = ['FOOTPRINT_DRILLS_UNAVAILABLE'];
    live.pcbRouting!.totalVias = 23;
    live.pcbRouting!.copperLayerCount = 6;
    live.pcbStackup!.layerCount = 6;
    live.pcbVias = Array.from({ length: 23 }, (_, i) => ({
      id: 'v' + i, net: 'GND', xMil: i * 20, yMil: 50, holeDiameterMil: 6, diameterMil: 9.8,
    }));
    const source = structuredClone(live);
    for (const v of source.pcbVias!) { v.holeDiameterMil = 5.9055; v.diameterMil = 9.8425; }
    source.pcbVias![21].xMil++;
    supplementStagedGeometry(live, source);
    assert.equal(live.pcbVias[0].holeDiameterMil, 6);
    source.pcbVias![21].xMil--;
    supplementStagedGeometry(live, source);
    assert.equal(live.pcbVias[0].holeDiameterMil, 5.9055);
    assert.equal(live.pcbRouting!.extremeVias.length, 0);
    assert.equal(live.pcbRouting!.upchargeVias.length, 23);
    const cost = runDeterministicAuditWithCoverage(live, { stages: ['PCB'] }).findings.find(f => f.ruleId === 'PCB-JLCPCB-PROCESS-UPCHARGE')!;
    assert.equal(cost.severity, 'low');
    assert.match(cost.evidence, /6 层.*23 颗/);
    assert.doesNotMatch(cost.suggestion, /4 层/);
    const bad = structuredClone(live);
    bad.pcbVias![22].holeDiameterMil = 5.6;
    source.pcbVias![22].holeDiameterMil = 5.55;
    supplementStagedGeometry(bad, source);
    assert.equal(bad.pcbRouting!.extremeVias.length, 1);
  });

  it('only completes a truncated trace set from the same board with matching geometry and net totals', () => {
    const source = makeBaseConsistentSnapshot();
    const line = { net: '3V3', layer: 1, widthMil: 10, x1Mil: 0, y1Mil: 1, x2Mil: 15, y2Mil: 1 };
    source.pcbTraceSegments = [{ ...line, id: 'a' }, { ...line, id: 'b', y1Mil: 3, y2Mil: 3 }];
    source.pcbRouting!.totalTraceSegments = 2;
    source.pcbRouting!.netTraces = [{ net: line.net, segmentCount: 2, totalLengthMil: 30, minWidthMil: 10, narrowLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 }];
    source.pcbComponents = source.pcbComponents!.slice(0, 2);
    const live = structuredClone(source);
    live.pcbTraceSegments!.pop();
    live.pcbDrillIssues = ['FOOTPRINT_DRILLS_UNAVAILABLE'];
    const rule = () => runDeterministicAuditWithCoverage(live, { stages: ['PCB'] }).coverage.ruleEvaluations!
      .find(e => e.ruleId === 'PCB-ISOLATION-CLEARANCE');
    supplementStagedGeometry(live, { ...source, boardId: 'wrong' });
    assert.equal(live.pcbTraceSegments!.length, 1);
    source.pcbTraceSegments[0].x1Mil += 5;
    supplementStagedGeometry(live, source);
    assert.equal(live.pcbTraceSegments!.length, 1);
    assert.equal(rule()?.conclusion, 'UNKNOWN');
    source.pcbTraceSegments[0].x1Mil -= 5;
    source.pcbTraceSegments[1].x2Mil += 5;
    supplementStagedGeometry(live, source);
    assert.equal(live.pcbTraceSegments!.length, 1);
    source.pcbTraceSegments[1].x2Mil -= 5;
    supplementStagedGeometry(live, source);
    assert.deepEqual(live.pcbTraceSegments, source.pcbTraceSegments);
  });

  it('does not turn a partial pad list into a missing-pin failure or a verified geometry match', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-sync-pad-limit-'));
    try {
      makeConsistentGerberDir(tmp);
      for (const issue of ['PAD_LIMIT_5000', 'PAD_READ_FAILED', 'INVALID_PAD_POSITION', 'PAD_OWNER_UNAVAILABLE']) {
        const snap = makeBaseConsistentSnapshot(tmp);
        snap.pcbDrillIssues = [issue];
        snap.pcbPads!.pop(); // R1.2 is outside the returned sample
        const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC', 'PCB'] });
        const byId = (id: string) => res.coverage.ruleEvaluations!.find(e => e.ruleId === id)!.conclusion;
        for (const id of ['PCB-FOOTPRINT-PIN-MISMATCH', 'SYNC-SCH-PCB-NETLIST', 'SYNC-PCB-GBR-COPPER-MASK'])
          assert.equal(byId(id), 'UNKNOWN', issue + ' / ' + id);
        assert.equal(byId('SYNC-PCB-GBR-LAYERS'), 'PASS');
        assert.equal(byId('SYNC-PCB-GBR-DRILLS'), issue === 'PAD_OWNER_UNAVAILABLE' ? 'PASS' : 'UNKNOWN');
      }
      const snap = makeBaseConsistentSnapshot(tmp);
      snap.pcbDrcApiFailures = ['pcb_PrimitiveComponent.getAll: truncated at 2000'];
      snap.pcbComponents!.splice(1, 1);
      snap.pcbPads![0].net = 'GND';
      const partial = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] });
      assert.ok(partial.findings.some(f => f.ruleId === 'SYNC-SCH-PCB-NETLIST' && f.conclusion === 'FAIL'));
      assert.equal(partial.coverage.ruleEvaluations!.find(e => e.ruleId === 'SYNC-SCH-PCB-COMPONENT')!.conclusion, 'UNKNOWN');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('requires explicit, consistent non-plating and unique registered circular cutouts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ow-npth-'));
    try {
      makeConsistentGerberDir(tmp);
      const hole = { xMil: 8 * MM_TO_MIL, yMil: 9 * MM_TO_MIL, diameterMil: 0.6 * MM_TO_MIL };
      const check = (header: string, holes = [hole], x = 8) => {
        writeFileSync(join(tmp, 'board-NPTH.drl'), [header, 'M48', 'METRIC,LZ', 'T01C0.600', '%', 'T01', 'X' + x.toFixed(3) + 'Y9.000', 'M30'].join('\n'));
        const snap = makeBaseConsistentSnapshot(tmp);
        snap.pcbRoundCutouts = holes;
        return runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] }).coverage.ruleEvaluations!
          .find(e => e.ruleId === 'SYNC-PCB-GBR-DRILLS')!.conclusion;
      };
      const header = ';TYPE=NON_PLATED';
      assert.equal(check(header), 'PASS');
      assert.equal(check(';TF.FileFunction,NonPlated,1,2,NPTH'), 'PASS');
      assert.equal(check(''), 'UNKNOWN');
      assert.equal(check(header + '\n;TYPE=PLATED'), 'UNKNOWN');
      assert.equal(check(header, [hole, hole]), 'UNKNOWN');
      assert.equal(check(header, [hole], 9), 'FAIL');
      assert.equal(check(header, [{ ...hole, diameterMil: 50 }]), 'FAIL');
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it('keeps incomplete drill evidence UNKNOWN without hiding an independent layer mismatch', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ohmwatch-sync-incomplete-'));
    try {
      makeConsistentGerberDir(tmp);
      for (const issue of ['pcb_PrimitiveVia.getAll: timeout', 'pcb_PrimitivePad.getAll: truncated', 'pcb_collect: failed']) {
        const snap = makeBaseConsistentSnapshot(tmp);
        if (issue.endsWith('truncated')) snap.pcbDrillIssues = ['PAD_LIMIT_5000'];
        else snap.pcbDrcApiFailures = [issue];
        snap.pcbStackup!.layerCount = 4;
        for (const pad of snap.pcbPads!) delete pad.drillMil;
        const res = runDeterministicAuditWithCoverage(snap, { stages: ['SYNC'] });
        assert.equal(res.coverage.ruleEvaluations?.find(e => e.ruleId === 'SYNC-PCB-GBR-DRILLS')?.conclusion, 'UNKNOWN');
        assert.ok(!res.findings.some(f => f.ruleId === 'SYNC-PCB-GBR-DRILLS'));
        assert.ok(res.findings.some(f => f.ruleId === 'SYNC-PCB-GBR-LAYERS'));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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
