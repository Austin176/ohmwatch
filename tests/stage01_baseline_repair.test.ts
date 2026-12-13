// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';

import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildCircuitContext } from '../src/analyzer/circuitContext.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

function makeBaseSnapshot(
  components: ProjectComponent[] = [],
  overrides: Partial<ProjectSnapshot> = {},
): ProjectSnapshot {
  const netMap = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netMap.has(p.net)) netMap.set(p.net, []);
      netMap.get(p.net)!.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
    }
  }
  return {
    projectName: 'stage01-test',
    capturedAt: '2026-12-12T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
    ...overrides,
  };
}

test('Stage 01 P0-1: ruleEvaluations never fakes PASS for absent or failed PCB/SCH checks', () => {
  const emptyPcbSnap = makeBaseSnapshot([], {
    pcbDrcState: 'empty',
    pcbRouting: undefined,
    schRouting: undefined,
  });
  const emptyRes = runDeterministicAuditWithCoverage(emptyPcbSnap);
  const byIdEmpty = new Map(emptyRes.coverage.ruleEvaluations?.map((r) => [r.ruleId, r]));

  assert.equal(byIdEmpty.get('PCB-POWER-TRACE-TOO-NARROW')?.counts.PASS, 0);
  assert.ok((byIdEmpty.get('PCB-POWER-TRACE-TOO-NARROW')?.counts.NOT_APPLICABLE ?? 0) >= 1);
  assert.equal(byIdEmpty.get('DFM-PCB-DRC-VIOLATION')?.counts.PASS, 0);
  assert.ok((byIdEmpty.get('DFM-PCB-DRC-VIOLATION')?.counts.NOT_APPLICABLE ?? 0) >= 1);
  assert.equal(byIdEmpty.get('SCH-DETACHED-NET-LABEL')?.counts.PASS, 0);
  assert.ok((byIdEmpty.get('SCH-DETACHED-NET-LABEL')?.counts.NOT_APPLICABLE ?? 0) >= 1);

  const failedSnap = makeBaseSnapshot(
    [
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: '10uF',
        value: '10uF',
        displayName: '10uF',
        footprint: 'C0603',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    {
      pcbDrcState: 'apiFailed',
      pcbDrcApiFailures: ['pcb_PrimitiveVia.getAll: timeout'],
      schDrcDegraded: true,
    },
  );
  const failedRes = runDeterministicAuditWithCoverage(failedSnap);
  const byIdFailed = new Map(failedRes.coverage.ruleEvaluations?.map((r) => [r.ruleId, r]));

  assert.equal(byIdFailed.get('DFM-PCB-DRC-VIOLATION')?.counts.PASS, 0);
  assert.ok((byIdFailed.get('DFM-PCB-DRC-VIOLATION')?.counts.UNKNOWN ?? 0) >= 1);
  assert.equal(byIdFailed.get('PCB-VIA-ANNULAR-RING-SMALL')?.counts.PASS, 0);
  assert.ok((byIdFailed.get('PCB-VIA-ANNULAR-RING-SMALL')?.counts.UNKNOWN ?? 0) >= 1);
  assert.equal(byIdFailed.get('ELEC-SCH-DRC-ERROR')?.counts.PASS, 0);
  assert.ok((byIdFailed.get('ELEC-SCH-DRC-ERROR')?.counts.UNKNOWN ?? 0) >= 1);
  assert.ok((byIdFailed.get('DERATE-CAP-VOLTAGE')?.counts.UNKNOWN ?? 0) >= 1);
});

test('Stage 01 P0-2: fixed LDO VOUT vs net-name conflict emits critical ELEC-POWER-VOLTAGE-RANGE finding', () => {
  const snap = makeBaseSnapshot([
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'AMS1117-3.3',
      displayName: 'AMS1117-3.3',
      footprint: 'SOT-223',
      pins: [
        { number: '1', name: 'GND', net: 'GND' },
        { number: '2', name: 'VOUT', net: '+5V' },
        { number: '3', name: 'VIN', net: '+12V' },
      ],
    },
  ]);

  const res = runDeterministicAuditWithCoverage(snap);
  const conflict = res.findings.find(
    (f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.nets.includes('+5V') && f.title.includes('冲突'),
  );
  assert.ok(conflict, 'Expected rail conflict finding for AMS1117-3.3 VOUT connected to +5V');
  assert.equal(conflict.severity, 'critical');
  assert.equal(conflict.conclusion, 'FAIL');
  assert.equal(conflict.reviewStatus, 'CONFIRMED');
});

test('Stage 01 P1-2: findConnectedPeersThroughSeries enforces cumulative resistance ceiling', () => {
  const snap = makeBaseSnapshot([
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      footprint: 'LQFP-48',
      pins: [{ number: '1', name: 'PA0', net: 'SIG_A' }],
    },
    {
      uniqueId: 'r1',
      designator: 'R1',
      partNumber: 'RES_200R',
      value: '200R',
      displayName: '200R',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'SIG_A' },
        { number: '2', name: '2', net: 'SIG_MID' },
      ],
    },
    {
      uniqueId: 'r2',
      designator: 'R2',
      partNumber: 'RES_200R',
      value: '200R',
      displayName: '200R',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'SIG_MID' },
        { number: '2', name: '2', net: 'SIG_FAR' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'ESP32-S3',
      displayName: 'ESP32-S3',
      footprint: 'QFN-56',
      pins: [{ number: '1', name: 'IO1', net: 'SIG_FAR' }],
    },
  ]);

  const ctx = buildCircuitContext(snap, []);
  const peers330 = ctx.findConnectedPeersThroughSeries('SIG_A', 330);
  assert.equal(
    peers330.some((p) => p.comp.designator === 'U2'),
    false,
    '200R + 200R = 400R exceeds 330R ceiling and must not reach U2',
  );

  const peers500 = ctx.findConnectedPeersThroughSeries('SIG_A', 500);
  const u2Peer = peers500.find((p) => p.comp.designator === 'U2');
  assert.ok(u2Peer, '200R + 200R = 400R is within 500R ceiling and should reach U2');
  assert.equal(u2Peer.viaSeriesOhms, 400);
});

test('Stage 01 P1-1: passiveAndDfmRules uses circuitContext for custom policy rails', () => {
  const policy = clonePresetPolicy('mcu-mainboard');
  policy.operatingConditions = {
    railVoltages: {
      V_SYS: { nom: 5.0 },
    },
  };
  const snap = makeBaseSnapshot([
    {
      uniqueId: 'led1',
      designator: 'LED1',
      partNumber: 'LED-0603-RED',
      displayName: 'LED',
      footprint: 'LED0603',
      pins: [
        { number: '1', name: 'A', net: 'V_SYS' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r0',
      designator: 'R10',
      partNumber: '0R',
      value: '0R',
      displayName: '0R',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'V_SYS' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'SS34',
      displayName: 'SS34',
      footprint: 'SMA',
      pins: [
        { number: '1', name: 'A', net: 'V_SYS' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
  ]);

  const res = runDeterministicAuditWithCoverage(snap, { policy });
  assert.ok(res.findings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT'));
  assert.ok(res.findings.some((f) => f.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR'));
  assert.ok(res.findings.some((f) => f.ruleId === 'ELEC-DIODE-POLARITY-REVERSED'));
});

test('Stage 01 P2-1: routingRules messages reflect actual layer-dependent thresholds', () => {
  const snap = makeBaseSnapshot([], {
    pcbDrcState: 'clean',
    pcbRouting: {
      hasRouting: true,
      copperLayerCount: 6,
      totalTraceSegments: 50,
      totalVias: 10,
      netTraces: [
        {
          net: '+3V3',
          segmentCount: 10,
          minWidthMil: 4.0,
          totalLengthMil: 1200,
          narrowLengthMil: 600,
          sub8MilLengthMil: 600,
          sub5MilLengthMil: 500,
          sub3p5MilLengthMil: 0,
        },
        {
          net: 'USB_DP',
          segmentCount: 5,
          minWidthMil: 6,
          totalLengthMil: 2000,
          narrowLengthMil: 0,
          sub8MilLengthMil: 2000,
          sub5MilLengthMil: 0,
          sub3p5MilLengthMil: 0,
        },
        {
          net: 'USB_DM',
          segmentCount: 5,
          minWidthMil: 6,
          totalLengthMil: 1000,
          narrowLengthMil: 0,
          sub8MilLengthMil: 1000,
          sub5MilLengthMil: 0,
          sub3p5MilLengthMil: 0,
        },
      ],
      upchargeVias: [],
      extremeVias: [],
      annularRingVias: [{ net: '+3V3', holeDiameterMil: 12, diameterMil: 15 }],
    },
  });

  const res = runDeterministicAuditWithCoverage(snap);
  const powerTrace = res.findings.find((f) => f.ruleId === 'PCB-POWER-TRACE-TOO-NARROW');
  assert.ok(powerTrace?.evidence.includes('小于 5 mil'), `Unexpected evidence: ${powerTrace?.evidence}`);

  const annular = res.findings.find((f) => f.ruleId === 'PCB-VIA-ANNULAR-RING-SMALL');
  assert.ok(annular?.title.includes('小于 0.05 mm'), `Unexpected title: ${annular?.title}`);
  assert.ok(annular?.evidence.includes('< 0.05 mm'), `Unexpected evidence: ${annular?.evidence}`);

  const diffPair = res.findings.find((f) => f.ruleId === 'PCB-DIFF-PAIR-LENGTH-MISMATCH');
  assert.ok(diffPair?.evidence.includes('超过 25% 阈值'), `Unexpected evidence: ${diffPair?.evidence}`);
});
