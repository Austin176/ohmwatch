// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  PcbCopperAreaSummary,
  PcbPadSummary,
  PcbTraceSegment,
  PcbViaRecord,
  ProjectComponent,
  ProjectSnapshot,
} from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { parsePcbRecordStream } from '../src/collector/offlineEdaParser.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

const MM = 39.3701; // 1 mm in mil

function makePcbSnapshot(
  components: ProjectComponent[],
  extras: Partial<ProjectSnapshot> = {},
): ProjectSnapshot {
  const netMap = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      const list = netMap.get(p.net) ?? [];
      list.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
      netMap.set(p.net, list);
    }
  }
  return {
    projectName: 'stage04-pcb-test',
    capturedAt: '2026-12-12T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    pcbRouting: {
      hasRouting: true,
      copperLayerCount: 4,
      totalTraceSegments: extras.pcbTraceSegments?.length ?? 1,
      totalVias: extras.pcbVias?.length ?? 0,
      unroutedRatlineCount: 0,
      netTraces: [],
      upchargeVias: [],
      extremeVias: [],
      annularRingVias: [],
    },
    ...extras,
  };
}

test('Stage 04: DRC-pass board with power bottleneck (via & neck-down) vs clean parallel vias, respecting missing load honesty', () => {
  const u1: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    displayName: 'MOTOR_DRV',
    partNumber: 'MOTOR_DRV',
    pins: [
      { number: '1', name: 'VIN', net: '+12V' },
      { number: '2', name: 'GND', net: 'GND' },
    ],
  };

  const segs: PcbTraceSegment[] = [
    { id: 't1', net: '+12V', layer: 1, x1Mil: 0, y1Mil: 0, x2Mil: 10 * MM, y2Mil: 0, widthMil: 30 },
    { id: 't2', net: '+12V', layer: 2, x1Mil: 10 * MM, y1Mil: 0, x2Mil: 20 * MM, y2Mil: 0, widthMil: 6 }, // abrupt neck-down
  ];
  const singleVia: PcbViaRecord[] = [
    { id: 'v1', net: '+12V', xMil: 10 * MM, yMil: 0, holeDiameterMil: 0.25 * MM, diameterMil: 0.55 * MM },
  ];

  // With declared 2.5A load -> FAIL on single via bottleneck + RISK on neck-down
  const policyWithLoad = clonePresetPolicy('power-industrial');
  policyWithLoad.operatingConditions = {
    pcbLayers: 4,
    pcbCopperOz: 1,
    componentLoads: { U1: { currentA: 2.5 } },
  };
  const failRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([u1], { pcbTraceSegments: segs, pcbVias: singleVia }),
    { stages: ['PCB'], policy: policyWithLoad },
  );
  const bottlenecks = failRes.findings.filter((f) => f.ruleId === 'PCB-POWER-BOTTLENECK');
  assert.ok(bottlenecks.some((f) => f.conclusion === 'FAIL' && f.evidence.includes('2.50A')));
  assert.ok(bottlenecks.some((f) => f.conclusion === 'RISK' && f.evidence.includes('缩窄')));

  // Without declared load -> honest RISK (never fake FAIL)
  const noLoadRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([u1], { pcbTraceSegments: [segs[0], { ...segs[1], widthMil: 25 }], pcbVias: singleVia }),
    { stages: ['PCB'] },
  );
  const noLoadBottleneck = noLoadRes.findings.find((f) => f.ruleId === 'PCB-POWER-BOTTLENECK');
  assert.ok(noLoadBottleneck);
  assert.equal(noLoadBottleneck.conclusion, 'RISK');
  assert.ok(noLoadBottleneck.evidence.includes('负载电流'));

  // Clean design: 4 parallel vias + uniform 30 mil width -> 0 bottleneck findings
  const fourVias: PcbViaRecord[] = [0, 1, 2, 3].map((i) => ({
    id: `v${i}`,
    net: '+12V',
    xMil: 10 * MM + i * 20,
    yMil: 0,
    holeDiameterMil: 0.3 * MM,
    diameterMil: 0.6 * MM,
  }));
  const cleanRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([u1], {
      pcbTraceSegments: [segs[0], { ...segs[1], widthMil: 30 }],
      pcbVias: fourVias,
    }),
    { stages: ['PCB'], policy: policyWithLoad },
  );
  assert.equal(cleanRes.findings.some((f) => f.ruleId === 'PCB-POWER-BOTTLENECK'), false);
});

test('Stage 04: Decoupling cap physical distance is rotation/mirror invariant and contrasts bad vs clean layout', () => {
  const mcu: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    displayName: 'STM32F103C8T6',
    partNumber: 'STM32F103C8T6',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'VSS', net: 'GND' },
    ],
  };
  const c1: ProjectComponent = {
    uniqueId: 'c1',
    designator: 'C1',
    displayName: '100nF 0603',
    partNumber: 'CL10B104KB8NNNC',
    value: '100nF',
    pins: [
      { number: '1', name: '1', net: '+3V3' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };

  // Far placement: 18 mm away -> RISK
  const farPads: PcbPadSummary[] = [
    { designator: 'U1', pinNumber: '1', net: '+3V3', layer: 1, xMil: 0, yMil: 0 },
    { designator: 'U1', pinNumber: '2', net: 'GND', layer: 1, xMil: 2 * MM, yMil: 0 },
    { designator: 'C1', pinNumber: '1', net: '+3V3', layer: 1, xMil: 18 * MM, yMil: 0 },
    { designator: 'C1', pinNumber: '2', net: 'GND', layer: 1, xMil: 19 * MM, yMil: 0 },
  ];
  const farRes = runDeterministicAuditWithCoverage(makePcbSnapshot([mcu, c1], { pcbPads: farPads }), {
    stages: ['PCB'],
  });
  assert.ok(farRes.findings.some((f) => f.ruleId === 'PCB-DECOUPLING-LOOP-DISTANCE'));

  // Rotate 90° & mirror to bottom layer (layer 2): (x, y) -> (-y, x) — must produce identical finding!
  const rotMirrorPads: PcbPadSummary[] = farPads.map((p) => ({
    ...p,
    layer: 2,
    xMil: -p.yMil,
    yMil: p.xMil,
  }));
  const rotRes = runDeterministicAuditWithCoverage(makePcbSnapshot([mcu, c1], { pcbPads: rotMirrorPads }), {
    stages: ['PCB'],
  });
  assert.ok(rotRes.findings.some((f) => f.ruleId === 'PCB-DECOUPLING-LOOP-DISTANCE'));

  // Clean placement: 3 mm away -> 0 findings
  const nearPads: PcbPadSummary[] = [
    { designator: 'U1', pinNumber: '1', net: '+3V3', layer: 1, xMil: 0, yMil: 0 },
    { designator: 'U1', pinNumber: '2', net: 'GND', layer: 1, xMil: 2 * MM, yMil: 0 },
    { designator: 'C1', pinNumber: '1', net: '+3V3', layer: 1, xMil: 3 * MM, yMil: 0 },
    { designator: 'C1', pinNumber: '2', net: 'GND', layer: 1, xMil: 4 * MM, yMil: 0 },
  ];
  const nearRes = runDeterministicAuditWithCoverage(makePcbSnapshot([mcu, c1], { pcbPads: nearPads }), {
    stages: ['PCB'],
  });
  assert.equal(nearRes.findings.some((f) => f.ruleId === 'PCB-DECOUPLING-LOOP-DISTANCE'), false);
});

test('Stage 04: High-speed return path checks layer-transition stitching via & reference plane split', () => {
  const segs: PcbTraceSegment[] = [
    { id: 's1', net: 'USB_DP', layer: 1, x1Mil: 0, y1Mil: 0, x2Mil: 10 * MM, y2Mil: 0, widthMil: 5 },
    { id: 's2', net: 'USB_DP', layer: 2, x1Mil: 10 * MM, y1Mil: 0, x2Mil: 20 * MM, y2Mil: 0, widthMil: 5 },
  ];
  const sigVia: PcbViaRecord = {
    id: 'sv1',
    net: 'USB_DP',
    xMil: 10 * MM,
    yMil: 0,
    holeDiameterMil: 0.2 * MM,
    diameterMil: 0.45 * MM,
  };
  const farGndVia: PcbViaRecord = {
    id: 'gv1',
    net: 'GND',
    xMil: 20 * MM,
    yMil: 10 * MM,
    holeDiameterMil: 0.3 * MM,
    diameterMil: 0.6 * MM,
  };

  // No nearby GND stitching via -> RISK
  const badViaRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([], { pcbTraceSegments: segs, pcbVias: [sigVia, farGndVia] }),
    { stages: ['PCB'] },
  );
  assert.ok(badViaRes.findings.some((f) => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH'));

  // Legal layer transition WITH GND stitching via 1.5 mm away -> 0 findings
  const nearGndVia: PcbViaRecord = { ...farGndVia, xMil: 11.5 * MM, yMil: 0 };
  const okViaRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([], { pcbTraceSegments: segs, pcbVias: [sigVia, nearGndVia] }),
    { stages: ['PCB'] },
  );
  assert.equal(okViaRes.findings.some((f) => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH'), false);

  // Blind or wrong-domain return vias cannot bridge the two reference layers.
  const fill = [{ xMil: -100, yMil: -100 }, { xMil: 1000, yMil: -100 },
    { xMil: 1000, yMil: 100 }, { xMil: -100, yMil: 100 }];
  const returnCheck = (layers: number[], second = 'GND') => runDeterministicAuditWithCoverage(
    makePcbSnapshot([], { pcbTraceSegments: segs, pcbVias: [sigVia, { ...nearGndVia, layers }],
      pcbCopperAreas: [{ layer: 15, net: 'GND', contoursMil: [fill] }, { layer: 16, net: second, contoursMil: [fill] }] }),
    { stages: ['PCB'] }).findings.some(f => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH');
  assert.equal(returnCheck([15, 16]), false);
  assert.equal(returnCheck([1, 15]), true);
  assert.equal(returnCheck([15, 16], 'AGND'), true);

  // Reference plane split crossing on L1 over two disjoint L15 GND pours -> RISK
  const splitSegs: PcbTraceSegment[] = [
    { id: 's3', net: 'SPI_CLK', layer: 1, x1Mil: 0, y1Mil: 5 * MM, x2Mil: 12 * MM, y2Mil: 5 * MM, widthMil: 5 },
  ];
  const splitPours: PcbCopperAreaSummary[] = [
    { id: 'g1', net: 'GND', layer: 15, bboxMil: { minX: -2 * MM, minY: 0, maxX: 4 * MM, maxY: 10 * MM } },
    { id: 'g2', net: 'GND', layer: 15, bboxMil: { minX: 8 * MM, minY: 0, maxX: 14 * MM, maxY: 10 * MM } },
  ];
  const splitRes = runDeterministicAuditWithCoverage(
    makePcbSnapshot([], { pcbTraceSegments: splitSegs, pcbCopperAreas: splitPours }),
    { stages: ['PCB'] },
  );
  assert.ok(splitRes.findings.some((f) => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH' && f.evidence.includes('跨分割')));
});

test('Stage 04: Switching noise proximity, isolation clearance (with UNKNOWN on undeclared HV), thermal vias, and footprint pin mismatch', () => {
  const buck: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    displayName: 'MP1584EN',
    partNumber: 'MP1584EN',
    pins: [
      { number: '1', name: 'VIN', net: '+24V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'SW', net: 'SW_NODE' },
      { number: '9', name: 'EP', net: 'GND' },
    ],
  };

  const segs: PcbTraceSegment[] = [
    { id: 'sw1', net: 'SW_NODE', layer: 1, x1Mil: 0, y1Mil: 0, x2Mil: 10 * MM, y2Mil: 0, widthMil: 20 },
    { id: 'fb1', net: 'FB_SENSE', layer: 1, x1Mil: 0, y1Mil: 0.7 * MM, x2Mil: 10 * MM, y2Mil: 0.7 * MM, widthMil: 6 },
    // 220V AC trace only 0.5mm from GND -> FAIL
    { id: 'hv1', net: 'AC_220V', layer: 1, x1Mil: 30 * MM, y1Mil: 0, x2Mil: 40 * MM, y2Mil: 0, widthMil: 20 },
    { id: 'lv1', net: 'GND', layer: 1, x1Mil: 30 * MM, y1Mil: 0.8 * MM, x2Mil: 40 * MM, y2Mil: 0.8 * MM, widthMil: 10 },
    // Undeclared HV_BUS voltage -> UNKNOWN
    { id: 'hv2', net: 'HV_BUS', layer: 1, x1Mil: 50 * MM, y1Mil: 0, x2Mil: 55 * MM, y2Mil: 0, widthMil: 20 },
  ];

  // Missing pin #3 on PCB pads -> PCB-FOOTPRINT-PIN-MISMATCH; EP #9 has 0 thermal vias -> PCB-THERMAL-VIA-INSUFFICIENT
  const pads: PcbPadSummary[] = [
    { designator: 'U1', pinNumber: '1', net: '+24V', layer: 1, xMil: 0, yMil: 0 },
    { designator: 'U1', pinNumber: '2', net: 'GND', layer: 1, xMil: 1 * MM, yMil: 0 },
    { designator: 'U1', pinNumber: '9', net: 'GND', layer: 1, xMil: 0.5 * MM, yMil: 0.5 * MM, padWidthMil: 100, padHeightMil: 100 },
  ];
  const vias: PcbViaRecord[] = [
    { id: 'v_far', net: 'GND', xMil: 20 * MM, yMil: 20 * MM, holeDiameterMil: 0.3 * MM, diameterMil: 0.6 * MM },
  ];

  const policy = clonePresetPolicy('power-industrial');
  policy.operatingConditions = {
    railVoltages: { AC_220V: { nom: 220 } },
  };

  const res = runDeterministicAuditWithCoverage(
    makePcbSnapshot([buck], { pcbTraceSegments: segs, pcbPads: pads, pcbVias: vias }),
    { stages: ['PCB'], policy },
  );

  assert.ok(res.findings.some((f) => f.ruleId === 'PCB-SWITCHING-NOISE-PROXIMITY'));
  assert.ok(res.findings.some((f) => f.ruleId === 'PCB-ISOLATION-CLEARANCE' && f.conclusion === 'FAIL'));
  assert.ok(res.findings.some((f) => f.ruleId === 'PCB-ISOLATION-CLEARANCE' && f.conclusion === 'UNKNOWN'));
  assert.ok(res.findings.some((f) => f.ruleId === 'PCB-THERMAL-VIA-INSUFFICIENT'));
  assert.ok(res.findings.some((f) => f.ruleId === 'PCB-FOOTPRINT-PIN-MISMATCH' && f.conclusion === 'FAIL'));
});

const track: PcbTraceSegment = { net: 'GND', layer: 1, x1Mil: 0, y1Mil: 0, x2Mil: 500, y2Mil: 0, widthMil: 10 };
const hvPad: PcbPadSummary = { net: '+400V', designator: 'J1', pinNumber: '1', layer: 1, xMil: 250,
  yMil: 125, padWidthMil: 70, padHeightMil: 10, shape: 'rect' };
function isolation(extras: Partial<ProjectSnapshot>) {
  const res = runDeterministicAuditWithCoverage(makePcbSnapshot([], { pcbTraceSegments: [track], ...extras }), { stages: ['PCB'] });
  return res.coverage.ruleEvaluations!.find(r => r.ruleId === 'PCB-ISOLATION-CLEARANCE')!.counts;
}

test('isolation checks rotated pads and oblongs by edge, not by bounding circle', () => {
  for (const shape of ['rect', 'oval'] as const) {
    assert.equal(isolation({ pcbPads: [{ ...hvPad, shape }] }).PASS, 1);
    assert.equal(isolation({ pcbPads: [{ ...hvPad, shape, rotationDeg: 90 }] }).FAIL, 1);
    assert.equal(isolation({ pcbPads: [{ ...hvPad, shape, rotationDeg: 90, layer: 2 }] }).FAIL, 0);
  }
  assert.equal(isolation({ pcbPads: [{ ...hvPad, net: 'GND', rotationDeg: 90 }], pcbTraceSegments: [{ ...track, net: 'NEG_400V' }] }).FAIL, 1);
});

test('isolation checks pad-to-pad containment and through-layer pads even on an unrouted board', () => {
  const a = { ...hvPad, layer: 12, padHeightMil: 400, padWidthMil: 400 };
  const b = { ...hvPad, net: 'GND', layer: 2, designator: 'J2', shape: 'ellipse' as const, padWidthMil: 10 };
  assert.equal(isolation({ pcbPads: [a, b], pcbTraceSegments: [], pcbRouting: undefined }).FAIL, 1);
  assert.equal(isolation({ pcbPads: [{ ...a, layer: 1 }, b], pcbTraceSegments: [] }).FAIL, 0);
});

test('restricted via layers do not short across a different layer and missing pad geometry cannot PASS', () => {
  const via: PcbViaRecord = { net: '+400V', xMil: 250, yMil: 110, diameterMil: 24, holeDiameterMil: 12 };
  assert.equal(isolation({ pcbVias: [{ ...via, layers: [2, 16] }] }).FAIL, 0);
  assert.equal(isolation({ pcbVias: [{ ...via, layers: [1, 15] }] }).FAIL, 1);
  assert.equal(isolation({ pcbVias: [via], pcbTraceSegments: [{ ...track, layer: 15 }] }).FAIL, 1);
  const unknown = isolation({ pcbPads: [{ ...hvPad, shape: undefined }] });
  assert.equal(unknown.UNKNOWN, 1);
  assert.equal(unknown.PASS, 0);
  assert.equal(unknown.FAIL, 0);
});

function plane(areas: PcbCopperAreaSummary[], reverse = false) {
  const line = { ...track, net: 'USB_DP', x1Mil: reverse ? 500 : 0, x2Mil: reverse ? 0 : 500 };
  const res = runDeterministicAuditWithCoverage(makePcbSnapshot([], { pcbTraceSegments: [line], pcbCopperAreas: areas }), { stages: ['PCB'] });
  return res.coverage.ruleEvaluations!.find(r => r.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH')!.counts;
}
const boxRing = (lo: number, hi: number) => [[lo,-80], [hi,-80], [hi,80], [lo,80]].map(([xMil, yMil]) => ({ xMil, yMil }));

test('sub-sample voids survive even-odd contour clipping in both directions and a second copper island can cover the gap', () => {
  const outer = boxRing(-10, 510), hole = boxRing(21, 21.25);
  const region = { layer: 15, net: 'GND', contoursMil: [outer, hole] };
  for (const reverse of [true, false]) {
    assert.equal(plane([region], reverse).RISK, 1);
    assert.equal(plane([region, { ...region, contoursMil: [hole] }], reverse).PASS, 1);
    assert.equal(plane([{ ...region, contoursMil: [outer], outlineOnly: true }], reverse).UNKNOWN, 1);
    assert.equal(plane([region, { ...region, layer: 2, contoursMil: [outer] }], reverse).RISK, 1);
  }
});

test('lack of adjacent ground contours is not a passing measurement on a four-layer board', () => {
  assert.equal(plane([]).UNKNOWN, 1);
  assert.equal(plane([{ layer: 2, net: 'GND', contoursMil: [boxRing(0, 500)] }]).UNKNOWN, 1);
  assert.equal(plane([{ layer: 15, net: 'GND', bboxMil: { minX: -10, maxX: 500, minY: -100, maxY: 100 } }]).UNKNOWN, 1);
});

test('one physical layer and one reference net must cover the entire high-speed trace', () => {
  const left = { layer: 15, net: 'GND', contoursMil: [boxRing(-10, 260)] };
  const right = { ...left, contoursMil: [boxRing(250, 510)] };
  assert.equal(plane([left, right]).PASS, 1);
  assert.equal(plane([left, { ...right, net: 'AGND' }]).UNKNOWN, 1);
  const line = { ...track, net: 'USB_DP', layer: 15, x1Mil: 0, x2Mil: 500 };
  const res = runDeterministicAuditWithCoverage(makePcbSnapshot([], {
    pcbTraceSegments: [line], pcbCopperAreas: [{ ...left, layer: 1 }, { ...right, layer: 16 }],
  }), { stages: ['PCB'] });
  assert.equal(res.coverage.ruleEvaluations!.find(r => r.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH')!.counts.UNKNOWN, 1);
});

test('a local via antipad is still reviewed and cannot hide other splits, incorrect layers or unrelated GND vias', () => {
  const via = { net: 'QSPI_CLK', xMil: 0, yMil: 0, diameterMil: 10, holeDiameterMil: 6 };
  const gnd = { ...via, net: 'GND', yMil: 30 };
  const circle = Array.from({ length: 24 }, (_, i) => ({ xMil: 13 * Math.cos(i * Math.PI / 12), yMil: 13 * Math.sin(i * Math.PI / 12) }));
  circle.push(circle[0]); // Explicitly closed contours repeat the endpoint on the trace.
  const line = { net: via.net, layer: 2, x1Mil: 0, y1Mil: 0, x2Mil: 250, y2Mil: 0, widthMil: 5 };
  function review(vias: PcbViaRecord[], extra: PcbTraceSegment[] = [], contoursMil = [boxRing(-50, 600), circle], reverse = false) {
    const res = runDeterministicAuditWithCoverage(makePcbSnapshot([], {
      pcbVias: vias, pcbTraceSegments: [reverse ? { ...line, x1Mil: 250, x2Mil: 0 } : line, ...extra],
      pcbCopperAreas: [{ layer: 16, net: 'GND', contoursMil }],
    }), { stages: ['PCB'] });
    return res.findings.filter(f => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH');
  }
  for (const reverse of [true, false]) {
    const [local] = review([via, gnd], [], undefined, reverse);
    assert.equal(local.severity, 'medium');
    assert.equal(local.conclusion, 'RISK');
    assert.match(local.evidence, /避空.*0\.33 mm.*0\.76 mm/);
    assert.match(local.title, /L4/);
    const split = review([via, gnd], [], [boxRing(-50, 600), circle, boxRing(120, 121)], reverse);
    assert.ok(split.some(f => f.severity === 'high' && f.evidence.includes('跨分割')));
  }
  const next = { ...line, x1Mil: 250, x2Mil: 570 };
  assert.ok(review([via, gnd], [next], [boxRing(-50, 600), circle, boxRing(330, 335)]).some(f => f.severity === 'high'));
  for (const vias of [[via], [via, { ...gnd, net: 'AGND' }], [via, { ...gnd, layers: [1, 15] }],
    [{ ...via, net: 'OTHER' }, gnd], [{ ...via, estimatedSize: true }, gnd]]) {
    assert.ok(review(vias).some(f => f.severity === 'high'));
  }
  assert.ok(review([via, gnd], [], [boxRing(-50, 600), boxRing(-13, 13)]).some(f => f.severity === 'high'));
});

test('incomplete vias cannot prove an absent return via or passing isolation check', () => {
  const via = { net: 'SPI_CLK', xMil: 10, yMil: 10, diameterMil: 15, holeDiameterMil: 6 };
  const line = { net: via.net, layer: 1, x1Mil: 0, y1Mil: 10, x2Mil: 10, y2Mil: 10, widthMil: 5 };
  const s = makePcbSnapshot([], {
    pcbTraceSegments: [line, { ...line, layer: 2 }], pcbVias: [via], pcbDrillIssues: ['VIA_LIMIT_4000'],
  });
  const res = runDeterministicAuditWithCoverage(s, { stages: ['PCB'] });
  assert.ok(!res.findings.some(f => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH'));
  for (const id of ['PCB-HIGH-SPEED-RETURN-PATH', 'PCB-ISOLATION-CLEARANCE', 'PCB-THERMAL-VIA-INSUFFICIENT'])
    assert.equal(res.coverage.ruleEvaluations!.find(e => e.ruleId === id)!.conclusion, 'UNKNOWN');
});

test('fallback drawing sizes do not certify or reject clearance for an unmeasured via or pad', () => {
  const pcb = parsePcbRecordStream([
    ['DOCHEAD', { docType: 'PCB' }],
    ['VIA', { netName: '+400V', x: 20, y: 10, holeDiameter: 12 }],
    ['PAD', { netName: '+400V', centerX: 30, centerY: 10, layerId: 1, padType: 'RECT' }],
  ].map(([type, data]) => JSON.stringify({ type }) + '||' + JSON.stringify(data) + '|').join('\n'));
  for (const extras of [{ pcbPads: pcb.pads }, { pcbVias: pcb.vias }]) {
    const counts = isolation(extras);
    assert.equal(counts.UNKNOWN, 1);
    assert.equal(counts.PASS + counts.FAIL, 0);
  }
});

test('a local antipad needs copper to the same stitch on both reference layers', () => {
  const via = { net: 'QSPI_CLK', xMil: 0, yMil: 0, diameterMil: 10, holeDiameterMil: 6 };
  const gnd = { ...via, net: 'GND', xMil: -35 };
  const circle = Array.from({ length: 24 }, (_, i) => ({ xMil: 13 * Math.cos(i * Math.PI / 12), yMil: 13 * Math.sin(i * Math.PI / 12) }));
  const review = (other: PcbViaRecord, slit = false) => runDeterministicAuditWithCoverage(makePcbSnapshot([], {
    pcbVias: [via, other], pcbPads: [{ net: via.net, designator: 'U1', pinNumber: '1', layer: 1,
      xMil: 0, yMil: 0, padWidthMil: 10, padHeightMil: 10, shape: 'ellipse' }],
    pcbTraceSegments: [{ net: via.net, layer: 2, x1Mil: 0, y1Mil: 0, x2Mil: 250, y2Mil: 0, widthMil: 5 }],
    pcbCopperAreas: [15,16].map(layer => ({ layer, net: 'GND', contoursMil: [
      boxRing(-60, 300), circle, ...(slit && layer === 15 ? [boxRing(-25,-23)] : []),
    ] })),
  }), { stages: ['PCB'] }).findings.filter(f => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH');
  assert.equal(review(gnd).length, 0);
  assert.ok(review(gnd, true).length);
  assert.ok(review({ ...gnd, layers: [16] }).length);
});

test('a fixed buck feedback stub stops at loads, vias and branches', () => {
  const net = 'VDD_1V8';
  const components = [
    { uniqueId: 'u', designator: 'U1', displayName: 'buck', partNumber: 'TPS6282518DMQR',
      pins: [{ number: '3', name: 'FB', net }, { number: '5', name: 'SW', net: 'SW1' }] },
    { uniqueId: 'l', designator: 'L1', displayName: '1uH', partNumber: 'inductor',
      pins: [{ number: '2', name: '2', net }, { number: '1', name: '1', net: 'SW1' }] },
  ];
  const line = { net, layer: 1, x1Mil: 0, y1Mil: 0, x2Mil: 130, y2Mil: 0, widthMil: 6 };
  const pad = { net, layer: 1, id: 'fb', designator: 'U1', pinNumber: '3', xMil: 0, yMil: 0,
    padWidthMil: 10, padHeightMil: 10, shape: 'rect' as const };
  const review = (extra: Partial<ProjectSnapshot>) => runDeterministicAuditWithCoverage(makePcbSnapshot(components, {
    pcbTraceSegments: [line, { ...line, x1Mil: 130, x2Mil: 250, widthMil: 25 }],
    pcbPads: [pad], pcbCopperAreas: [], ...extra,
  }), { stages: ['PCB'] }).findings.filter(f => f.ruleId === 'PCB-POWER-BOTTLENECK');
  assert.equal(review({}).length, 0);
  assert.ok(review({ pcbVias: [{ net, xMil: 60, yMil: 0, diameterMil: 10, holeDiameterMil: 6 }] }).length);
  assert.ok(review({ pcbPads: [pad, { ...pad, id: 'load', designator: 'U2', xMil: 60 }] }).length);
  assert.ok(review({ pcbCopperAreas: undefined }).length);
});

const connectorRule = 'PCB-BOTTOM-CONNECTOR';
function placement(designator: string, layer: number, footprint = '') {
  return { designator, layer, footprint, xMil: 0, yMil: 0 };
}
function connectorAudit(pcbComponents: ProjectSnapshot['pcbComponents'], components: ProjectComponent[] = []) {
  const result = runDeterministicAuditWithCoverage(makePcbSnapshot(components, { pcbComponents, pcbRouting: undefined }));
  return {
    findings: result.findings.filter(f => f.ruleId === connectorRule),
    counts: result.coverage.ruleEvaluations!.find(r => r.ruleId === connectorRule)!.counts,
  };
}

test('epcb2 THT headers share Multi-Layer pads but only the BottomLayer body is flagged', () => {
  const pcb = parsePcbRecordStream([
    ['DOCHEAD', { docType: 'FOOTPRINT', uuid: 'fp' }],
    ['ATTR', { key: 'Name', value: 'HDR-TH_2P' }],
    ['PAD', { num: '1', layerId: 12, centerX: 50, centerY: 0, defaultPad: { padType: 'RECT', width: 70, height: 70 } }],
    ['DOCHEAD', { docType: 'PCB' }],
    ['COMPONENT', { designator: 'P1', footprint: 'fp', layerId: 1 }],
    ['COMPONENT', { designator: 'P2', footprint: 'fp', layer: 'BottomLayer' }],
    ['COMPONENT', { designator: 'R1', side: 'TOP' }],
    ['COMPONENT', { designator: 'C1', layerId: 2 }],
    ['COMPONENT', { designator: 'R2', layer: 'TopLayer' }],
    ['COMPONENT', { designator: 'C2', side: 'BOTTOM' }],
  ].map(([type, body], i) => JSON.stringify({ type, id: String(i) }) + '||' + JSON.stringify(body) + '|').join('\n'));
  assert.deepEqual(pcb.components.map(c => [c.layer, c.mirrored]), [[1,false],[2,true],[1,false],[2,true],[1,false],[2,true]]);
  assert.deepEqual(pcb.pads.map(p => p.layer), [12,12]);
  const { findings } = connectorAudit(pcb.components);
  assert.deepEqual(findings.map(f => f.designators), [['P2']]);
  assert.match(findings[0].evidence, /P2 HDR-TH_2P.*BottomLayer.*2 个接插件，顶层 1 个，底层 1 个/);
});

for (const footprint of ['PinHeader', 'FemaleHeader', 'HDR-TH', 'KF301-2P', 'XH2.54', 'PH2.0', 'VH3.96',
  'TerminalBlock', 'Screw Terminal', 'USB-C_SMD', 'JST-SMD', 'FPC-12P', 'FFC', 'MicroSD Card', 'RJ45', 'DC-JACK']) {
  test(`PCB bottom connector by footprint alone: ${footprint}`, () => {
    const { findings } = connectorAudit([placement('R1', 1), placement('C1', 1), placement('X3', 2, footprint)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].conclusion, 'RISK');
    assert.deepEqual(findings[0].designators, ['X3']);
    assert.ok(findings[0].evidence.includes(footprint));
    assert.match(findings[0].evidence, /BottomLayer/);
  });
}

test('Top connectors, bottom passives, oscillator and USB controller are not bottom connectors', () => {
  const { findings, counts } = connectorAudit([placement('J1', 1), placement('CN2', 1), placement('C1', 2, 'C0603'),
    placement('R1', 2, 'R0402'), placement('X1', 2, 'Crystal'), placement('U1', 2, 'USB-C Controller')]);
  assert.equal(findings.length, 0);
  assert.equal(counts.PASS, 1);
});

test('Bottom-only boards and DNP connectors do not trigger placement review', () => {
  assert.equal(connectorAudit([placement('J1', 2), placement('P1', 2), placement('U1', 2)]).findings.length, 0);
  const dnp = { uniqueId: 'j', designator: 'J1', displayName: 'JST', partNumber: '', pins: [], addIntoBom: false };
  assert.equal(connectorAudit([placement('J1', 2), placement('U1', 1)], [dnp]).findings.length, 0);
});

test('Missing or invalid component side cannot establish TopLayer or a placement PASS', () => {
  for (const layer of [undefined, 'InnerLayer']) {
    const pcb = parsePcbRecordStream('{"type":"DOCHEAD"}||{"docType":"PCB"}|\n{"type":"COMPONENT","id":"c"}||'
      + JSON.stringify({ designator: 'J1', layer }) + '|');
    assert.equal(pcb.components[0].layer, 0);
    assert.equal(connectorAudit([...pcb.components, placement('U1', 1)]).counts.UNKNOWN, 1);
    assert.equal(connectorAudit([...pcb.components, placement('CN1', 2)]).counts.UNKNOWN, 1);
  }
});
