// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { computeBucketMetrics, type EvaluatedSampleResult } from '../src/bench/metrics.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function buildSnap(name: string, components: ProjectComponent[]): ProjectSnapshot {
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
    projectName: name,
    capturedAt: '2026-12-09T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([n, pins]) => ({ name: n, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

test('Cat C & H: Independent holdout generalization suite & physics-derived mutation metrics', () => {
  const holdoutCases: Array<{
    sampleId: string;
    snapshot: ProjectSnapshot;
    expectedDefects: EvaluatedSampleResult['expectedDefects'];
  }> = [
    {
      sampleId: 'holdout-01-clean-tlc555-irlz44n',
      snapshot: buildSnap('holdout-01', [
        {
          uniqueId: 'u1',
          designator: 'U1',
          partNumber: 'TLC555IDR',
          displayName: 'TLC555IDR',
          pins: [
            { number: '8', name: 'VCC', net: '3V3' },
            { number: '1', name: 'GND', net: 'GND' },
            { number: '4', name: 'RESET', net: '3V3' },
          ],
        },
        {
          uniqueId: 'q1',
          designator: 'Q1',
          partNumber: 'IRLZ44N',
          displayName: 'IRLZ44N',
          pins: [
            { number: '1', name: 'G', net: '5V' },
            { number: '2', name: 'D', net: '24V' },
            { number: '3', name: 'S', net: 'GND' },
          ],
        },
      ]),
      expectedDefects: [],
    },
    {
      sampleId: 'holdout-02-sp3485-overvolt',
      snapshot: buildSnap('holdout-02', [
        {
          uniqueId: 'u1',
          designator: 'U1',
          partNumber: 'SP3485EN',
          displayName: 'SP3485EN',
          pins: [
            { number: '8', name: 'VCC', net: '5V' },
            { number: '5', name: 'GND', net: 'GND' },
          ],
        },
      ]),
      expectedDefects: [{ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', designator: 'U1', net: '5V' }],
    },
    {
      sampleId: 'holdout-03-buck-reversed-diode-and-fb',
      snapshot: buildSnap('holdout-03', [
        {
          uniqueId: 'u1',
          designator: 'U1',
          partNumber: 'MP1584EN',
          displayName: 'MP1584EN',
          pins: [
            { number: '7', name: 'VIN', net: '12V' },
            { number: '5', name: 'GND', net: 'GND' },
            { number: '9', name: 'EP', net: 'GND' },
            { number: '2', name: 'EN', net: '12V' },
            { number: '1', name: 'SW', net: 'SW_NODE' },
            { number: '4', name: 'FB', net: 'FB_NET' },
          ],
        },
        {
          uniqueId: 'd1',
          designator: 'D1',
          partNumber: 'SS34',
          displayName: 'SS34',
          pins: [
            { number: '1', name: 'A', net: 'SW_NODE' },
            { number: '2', name: 'K', net: 'GND' },
          ],
        },
        {
          uniqueId: 'r1',
          designator: 'R1',
          partNumber: 'R',
          displayName: 'R',
          value: '10kΩ',
          pins: [
            { number: '1', name: '1', net: '5V' },
            { number: '2', name: '2', net: 'FB_NET' },
          ],
        },
        {
          uniqueId: 'r2',
          designator: 'R2',
          partNumber: 'R',
          displayName: 'R',
          value: '52.5kΩ',
          pins: [
            { number: '1', name: '1', net: 'FB_NET' },
            { number: '2', name: '2', net: 'GND' },
          ],
        },
      ]),
      expectedDefects: [
        { ruleId: 'ELEC-DIODE-POLARITY-REVERSED', designator: 'D1' },
        { ruleId: 'ELEC-BUCK-FB-VOUT-MISMATCH', designator: 'U1' },
      ],
    },
    {
      sampleId: 'holdout-04-single-ended-open-and-led',
      snapshot: buildSnap('holdout-04', [
        {
          uniqueId: 'r1',
          designator: 'R1',
          partNumber: '0603WAF1002T5E',
          displayName: '10kΩ',
          value: '10kΩ',
          pins: [
            { number: '1', name: '1', net: '3V3' },
            { number: '2', name: '2', net: '' },
          ],
        },
        {
          uniqueId: 'led1',
          designator: 'LED1',
          partNumber: 'LED_GREEN',
          displayName: 'LED',
          pins: [
            { number: '1', name: 'A', net: '5V' },
            { number: '2', name: 'K', net: 'GND' },
          ],
        },
      ]),
      expectedDefects: [
        { ruleId: 'ELEC-PASSIVE-SINGLE-ENDED-OPEN', designator: 'R1' },
        { ruleId: 'ELEC-LED-CURRENT-LIMIT', designator: 'LED1' },
      ],
    },
  ];

  const evaluated: EvaluatedSampleResult[] = holdoutCases.map((hc) => {
    const t0 = Date.now();
    const { findings, coverage } = runDeterministicAuditWithCoverage(hc.snapshot);
    return {
      sampleId: hc.sampleId,
      bucket: 'holdout',
      groundTruthComplete: true,
      expectedDefects: hc.expectedDefects,
      reportedFindings: findings,
      coverage,
      durationMs: Date.now() - t0,
    };
  });

  const report = computeBucketMetrics(
    'holdout',
    evaluated,
    '4 independent synthetic holdout mini-circuits covering TLC555, IRLZ44N, SP3485, MP1584, passive/LED faults',
  );

  assert.equal(report.sampleCount, 4);
  assert.equal(report.tp, 5);
  assert.equal(report.fp, 0);
  assert.equal(report.fn, 0);
  assert.equal(report.precision, 1.0);
  assert.equal(report.recall, 1.0);
  assert.equal(report.f1, 1.0);
  assert.equal(report.duplicateAlertCount, 0);
});
