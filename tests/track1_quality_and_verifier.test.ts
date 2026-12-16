// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAiCandidateFinding } from '../src/ai/findingVerifier.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function makeSnapshot(
  components: ProjectComponent[],
  explicitNets?: ProjectNet[],
): ProjectSnapshot {
  const nets: ProjectNet[] = explicitNets ?? (() => {
    const netMap = new Map<string, ProjectNet['pins']>();
    for (const c of components) {
      for (const p of c.pins) {
        if (!p.net) continue;
        const arr = netMap.get(p.net) ?? [];
        arr.push({ uniqueId: c.uniqueId, designator: c.designator, pinNumber: p.number, pinName: p.name });
        netMap.set(p.net, arr);
      }
    }
    return Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins }));
  })();

  return {
    capturedAt: '2026-12-16T00:00:00.000Z',
    projectName: 'Track1UnitFixture',
    projectUuid: 'proj-track1-unit',
    boardName: 'Board1',
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    components,
    nets,
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
  };
}

test('Track 1: ELEC-CROSS-VOLTAGE-DOMAIN isolates duplicate designators by (uniqueId, designator), aggregates multi-unit symbols, and exempts open-collector 3V3 pullups', () => {
  // Multi-unit 3.3V MCU U1(gge1) + separate sub-board 12V op-amp U1(gge425) + 5V open-collector LM393 pulled up to 3.3V
  const mcuUnitUnused: ProjectComponent = {
    uniqueId: 'gge1',
    designator: 'U1',
    partNumber: 'GD32F407VET6',
    displayName: 'GD32F407VET6',
    supplyVoltage: '2.6V~3.6V',
    pins: [{ number: '36', name: 'PB1', net: '' }, { number: '47', name: 'PB10', net: '' }],
  };
  const mcuUnitPower: ProjectComponent = {
    uniqueId: 'gge1',
    designator: 'U1',
    partNumber: 'GD32F407VET6',
    displayName: 'GD32F407VET6',
    supplyVoltage: '2.6V~3.6V',
    pins: [
      { number: '11', name: 'VDD', net: 'VCC_3V3' },
      { number: '10', name: 'VSS', net: 'GND' },
      { number: '17', name: 'PC2', net: '$N_P2_122' },
      { number: '2', name: 'PE3', net: 'nFAULT' },
    ],
  };
  const opampDupU1: ProjectComponent = {
    uniqueId: 'gge425',
    designator: 'U1',
    partNumber: 'OPA2192IDR',
    displayName: 'OPA2192IDR',
    pins: [
      { number: '8', name: 'VDD', net: 'VCC_12V' },
      { number: '4', name: 'VSS', net: 'GND' },
      { number: '1', name: 'VOUTA', net: 'AMP_OUT' },
    ],
  };
  // Cross-board gge425 resistor collision: must NOT inherit OPA2192 12V domain onto $N_P2_122
  const rSeries: ProjectComponent = {
    uniqueId: 'gge425',
    designator: 'R62',
    partNumber: 'RC0603',
    displayName: '1kΩ',
    value: '1kΩ',
    pins: [{ number: '1', name: '1', net: '$N_P2_122' }, { number: '2', name: '2', net: 'ISENSE_J' }],
  };
  // 5V open-collector comparator sharing nFAULT pulled up to 3.3V via R64
  const compLm393: ProjectComponent = {
    uniqueId: 'gge427',
    designator: 'U5',
    partNumber: 'LM393DR2G',
    displayName: 'Dual Comparator',
    pins: [
      { number: '8', name: 'VCC', net: 'VCC_5V' },
      { number: '4', name: 'GND', net: 'GND' },
      { number: '1', name: 'OUT/A', net: 'nFAULT' },
      { number: '6', name: 'IN/B/2', net: 'ISENSE_J' },
    ],
  };
  const rPullup: ProjectComponent = {
    uniqueId: 'r64',
    designator: 'R64',
    partNumber: 'RC0603',
    displayName: '10kΩ',
    value: '10kΩ',
    pins: [{ number: '1', name: '1', net: 'VCC_3V3' }, { number: '2', name: '2', net: 'nFAULT' }],
  };

  const res = runDeterministicAuditWithCoverage(
    makeSnapshot([mcuUnitUnused, mcuUnitPower, opampDupU1, rSeries, compLm393, rPullup]),
    { stages: ['SCH'] },
  );
  assert.equal(res.findings.filter((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN').length, 0);
  assert.equal(res.findings.filter((f) => f.ruleId === 'ELEC-ISOLATED-COMPONENT').length, 0);
  const dup = res.findings.filter((f) => f.ruleId === 'DFM-DUPLICATE-DESIGNATOR');
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0]?.designators, ['U1']);

  // True 5V push-pull <-> 3.3V conflict still triggers ELEC-CROSS-VOLTAGE-DOMAIN
  const logic5v: ProjectComponent = {
    uniqueId: 'u9',
    designator: 'U9',
    partNumber: 'SN74HC04',
    displayName: 'Inverter',
    pins: [
      { number: '14', name: 'VCC', net: 'VCC_5V' },
      { number: '7', name: 'GND', net: 'GND' },
      { number: '2', name: '1Y', net: 'nFAULT' },
    ],
  };
  const conflictRes = runDeterministicAuditWithCoverage(
    makeSnapshot([mcuUnitPower, logic5v]),
    { stages: ['SCH'] },
  );
  assert.equal(conflictRes.findings.filter((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN').length, 1);
});

test('Track 1: ELEC-ISOLATION-GROUND-SHORT exempts non-isolated Buck with GND1/GND2 while catching true isolators', () => {
  const lt8641: ProjectComponent = {
    uniqueId: 'u4',
    designator: 'U4',
    partNumber: 'LT8641EUDC#TRPBF',
    displayName: 'LT8641EUDC#TRPBF',
    description: '功能类型:降压型;工作电压:3V~65V;输出电流:3.5A;',
    supplyVoltage: '3V~65V',
    pins: [
      { number: '4', name: 'VIN1', net: 'VCC_12V' },
      { number: '6', name: 'GND1', net: 'GND' },
      { number: '10', name: 'GND2', net: 'GND' },
      { number: '8', name: 'SW', net: 'SW_NODE' },
      { number: '3', name: 'BST', net: 'BST_NODE' },
    ],
  };
  const ind: ProjectComponent = {
    uniqueId: 'l1', designator: 'L1', partNumber: '4.7uH', displayName: '4.7uH',
    pins: [{ number: '1', name: '1', net: 'SW_NODE' }, { number: '2', name: '2', net: 'VCC_5V' }],
  };
  const bootCap: ProjectComponent = {
    uniqueId: 'c1', designator: 'C1', partNumber: '100nF', displayName: '100nF 25V', value: '100nF',
    pins: [{ number: '1', name: '1', net: 'BST_NODE' }, { number: '2', name: '2', net: 'SW_NODE' }],
  };
  const buckRes = runDeterministicAuditWithCoverage(makeSnapshot([lt8641, ind, bootCap]), { stages: ['SCH'] });
  assert.equal(buckRes.findings.filter((f) => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT').length, 0);

  const adm3053Shorted: ProjectComponent = {
    uniqueId: 'u12',
    designator: 'U12',
    partNumber: 'ADM3053BRWZ-REEL7',
    displayName: 'Isolated CAN Transceiver',
    pins: [
      { number: '8', name: 'VCC', net: 'VCC_5V' },
      { number: '6', name: 'VIO', net: 'VCC_3V3' },
      { number: '1', name: 'GND1', net: 'GND' },
      { number: '11', name: 'GND2', net: 'GND' },
    ],
  };
  const isoRes = runDeterministicAuditWithCoverage(makeSnapshot([adm3053Shorted]), { stages: ['SCH'] });
  assert.equal(isoRes.findings.filter((f) => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT').length, 1);
});

test('Track 1: ELEC-POWER-VOLTAGE-RANGE allows 3.3V VIO on 4.5V~5.5V dual-supply ICs while still catching core undervoltage and VIO overvoltage', () => {
  const mcp2562Ok: ProjectComponent = {
    uniqueId: 'u14',
    designator: 'U14',
    partNumber: 'MCP2562FD-E/SN',
    displayName: 'CAN-FD Transceiver',
    supplyVoltage: '4.5V~5.5V',
    pins: [
      { number: '3', name: 'VDD', net: 'VCC_5V' },
      { number: '5', name: 'VIO', net: 'VCC_3V3' },
      { number: '2', name: 'VSS', net: 'GND' },
    ],
  };
  const okRes = runDeterministicAuditWithCoverage(makeSnapshot([mcp2562Ok]), { stages: ['SCH'] });
  assert.equal(okRes.findings.filter((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE').length, 0);

  const mcp2562BadCore: ProjectComponent = {
    ...mcp2562Ok,
    pins: [
      { number: '3', name: 'VDD', net: 'VCC_3V3' },
      { number: '5', name: 'VIO', net: 'VCC_12V' },
      { number: '2', name: 'VSS', net: 'GND' },
    ],
  };
  const badRes = runDeterministicAuditWithCoverage(makeSnapshot([mcp2562BadCore]), { stages: ['SCH'] });
  const rangeFindings = badRes.findings.filter((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
  assert.equal(rangeFindings.length, 2, 'Should flag both core VDD=3.3V undervoltage and VIO=12V overvoltage');
});

test('Track 1: detects open BJT emitter (ELEC-BJT-OPEN-EMITTER) and wrong/template RS-485 termination (PROTO-CAN-RS485-TERMINATION)', () => {
  const openBjt: ProjectComponent = {
    uniqueId: 'q3',
    designator: 'Q3',
    partNumber: 'S8050',
    displayName: 'NPN BJT',
    pins: [
      { number: '1', name: 'B', net: 'DRIVE_B' },
      { number: '3', name: 'C', net: 'LOAD_C' },
      { number: '2', name: 'E', net: '' },
    ],
  };
  const goodBjt: ProjectComponent = {
    uniqueId: 'q4',
    designator: 'Q4',
    partNumber: 'S8050',
    displayName: 'NPN BJT',
    pins: [
      { number: '1', name: 'B', net: 'DRIVE_B' },
      { number: '3', name: 'C', net: 'LOAD_C' },
      { number: '2', name: 'E', net: 'GND' },
    ],
  };
  const xcvr: ProjectComponent = {
    uniqueId: 'u10',
    designator: 'U10',
    partNumber: 'H485EIDQ/TR',
    displayName: '高速RS-485通信收发器',
    pins: [
      { number: '8', name: 'VCC', net: 'VCC_5V' },
      { number: '5', name: 'GND', net: 'GND' },
      { number: '6', name: 'A', net: 'RS485_A' },
      { number: '7', name: 'B', net: 'RS485_B' },
    ],
  };
  const wrongTerm: ProjectComponent = {
    uniqueId: 'r6',
    designator: 'R6',
    partNumber: '={Value}',
    displayName: '={Value}',
    value: '10K',
    pins: [
      { number: '1', name: '1', net: 'RS485_A' },
      { number: '2', name: '2', net: 'RS485_B' },
    ],
  };

  const res = runDeterministicAuditWithCoverage(makeSnapshot([openBjt, goodBjt, xcvr, wrongTerm]), { stages: ['SCH'] });
  const bjtFindings = res.findings.filter((f) => f.ruleId === 'ELEC-BJT-OPEN-EMITTER');
  assert.equal(bjtFindings.length, 1);
  assert.deepEqual(bjtFindings[0]?.designators, ['Q3']);

  const termFindings = res.findings.filter((f) => f.ruleId === 'PROTO-CAN-RS485-TERMINATION');
  assert.equal(termFindings.length, 1);
  assert.equal(termFindings[0]?.conclusion, 'FAIL');
  assert.match(termFindings[0]?.evidence ?? '', /10000Ω/);
  assert.match(termFindings[0]?.evidence ?? '', /=\{Value\}/);
});

test('Track 1: verifyAiCandidateFinding accepts both dot (U1.VSENSE) and colon (U1:VSENSE) pin references', () => {
  const tps: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    partNumber: 'TPS5430DDAR',
    displayName: 'Buck',
    pins: [
      { number: '7', name: 'VIN', net: '+12V' },
      { number: '6', name: 'GND', net: 'GND' },
      { number: '4', name: 'VSENSE', net: 'FB_NODE' },
      { number: '8', name: 'PH', net: 'PH_NODE' },
    ],
  };
  const snap = makeSnapshot([tps]);

  const colonRes = verifyAiCandidateFinding({
    candidate: {
      id: 'c_colon',
      category: 'electrical',
      severity: 'critical',
      title: 'TPS5430 divider calculates 2.44V on +5V rail',
      designators: ['U1'],
      pins: ['U1:VSENSE', 'U1:PH(#8)'],
      nets: ['FB_NODE', 'U1:VSENSE'],
      discoveryReason: 'Divider math check',
      triggerCondition: 'Power on',
      knownFacts: ['VSENSE connects to FB_NODE'],
      missingFacts: [],
      evidence: 'U1:VSENSE divider gives 2.44V instead of 5.0V',
      legalAlternatives: [],
      impact: 'Undervoltage',
      recommendedVerification: 'Check R1/R4 values',
      optionalFixes: [],
    },
    snapshot: snap,
  });
  assert.notEqual(colonRes.verificationStatus, 'REJECTED');

  const dotRes = verifyAiCandidateFinding({
    candidate: {
      id: 'c_dot',
      category: 'electrical',
      severity: 'critical',
      title: 'TPS5430 divider calculates 2.44V',
      designators: ['U1'],
      pins: ['U1.VSENSE'],
      nets: ['FB_NODE'],
      discoveryReason: 'Divider math check',
      triggerCondition: 'Power on',
      knownFacts: [],
      missingFacts: [],
      evidence: 'U1.VSENSE divider gives 2.44V',
      legalAlternatives: [],
      impact: 'Undervoltage',
      recommendedVerification: 'Check R1/R4',
      optionalFixes: [],
    },
    snapshot: snap,
  });
  assert.notEqual(dotRes.verificationStatus, 'REJECTED');

  const badPin = verifyAiCandidateFinding({
    candidate: {
      id: 'c_bad',
      category: 'electrical',
      severity: 'high',
      title: 'Nonexistent pin',
      designators: ['U1'],
      pins: ['U1:DOES_NOT_EXIST'],
      nets: ['FB_NODE'],
      discoveryReason: 'Test',
      triggerCondition: 'Test',
      knownFacts: [],
      missingFacts: [],
      evidence: 'Bad pin',
      legalAlternatives: [],
      impact: 'None',
      recommendedVerification: 'N/A',
      optionalFixes: [],
    },
    snapshot: snap,
  });
  assert.equal(badPin.verificationStatus, 'REJECTED');
  assert.ok(badPin.rejectionReasons?.includes('HALLUCINATED_OR_AMBIGUOUS_PIN:U1:DOES_NOT_EXIST'));
});
