// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import {
  BUILTIN_VERIFIED_BASIC_CATALOG,
  isDielectricNonDegrading,
  isPseudoLcscId,
  resolveBasicCatalog,
} from '../src/bom/basicCatalog.ts';
import { auditBomSmtCostdown } from '../src/bom/smtCostAudit.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function makeSnapshot(components: ProjectComponent[]): ProjectSnapshot {
  return {
    projectName: 'smt-basic-audit-test',
    capturedAt: '2026-12-25T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}

test('BOM SMT basic audit: lossless replacement hits for extended resistor & capacitor with UNKNOWN live price/stock', () => {
  const snap = makeSnapshot([
    {
      uniqueId: 'r1',
      designator: 'R1',
      partNumber: 'RC0603FR-0710KL',
      displayName: '10kΩ ±1% 1/10W 75V 0603',
      value: '10kΩ ±1% 100mW',
      ratedVoltage: '75V',
      footprint: 'R0603',
      lcscId: 'C100001',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'SIG1' },
      ],
    },
    {
      uniqueId: 'c1',
      designator: 'C1',
      partNumber: 'EXT_CAP_100N_16V_X5R',
      displayName: '100nF 16V X5R ±10% 0603',
      value: '100nF 16V X5R ±10%',
      ratedVoltage: '16V',
      footprint: 'C0603',
      lcscId: 'C200002',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'c2',
      designator: 'C2',
      partNumber: 'EXT_NP0_22P',
      displayName: '22pF 50V NP0 ±5% 0402',
      value: '22pF 50V NP0 ±5%',
      ratedVoltage: '50V',
      footprint: 'C0402',
      lcscId: 'C200003',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: 'XIN' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);

  const res = auditBomSmtCostdown(snap);
  assert.equal(res.summary.replaceableComponentCount, 3);
  assert.equal(res.summary.eliminatedExtendedPartCount, 3);
  assert.equal(res.summary.priceDataStatus, 'UNKNOWN');
  assert.equal(res.summary.stockDataStatus, 'UNKNOWN');
  assert.equal(res.summary.feeSavingStatus, 'UNKNOWN');
  assert.equal(res.summary.estimatedFeeSavingCny, null);

  const r1 = res.items.find((i) => i.designator === 'R1')!;
  assert.equal(r1.action, 'REPLACEABLE');
  assert.equal(r1.conclusion, 'PASS');
  assert.equal(r1.candidate?.lcscId, 'C25804');
  assert.equal(r1.candidate?.package, '0603');
  assert.equal(r1.candidate?.unitPriceCny, null);
  assert.equal(r1.candidate?.priceStatus, 'UNKNOWN');
  assert.equal(r1.candidate?.stockQty, null);
  assert.equal(r1.candidate?.stockStatus, 'UNKNOWN');

  // X5R 16V upgraded losslessly to X7R 50V basic C14663
  const c1 = res.items.find((i) => i.designator === 'C1')!;
  assert.equal(c1.action, 'REPLACEABLE');
  assert.equal(c1.candidate?.lcscId, 'C14663');
  assert.equal(c1.candidate?.dielectric, 'X7R');
  assert.equal(c1.candidate?.ratedVoltageV, 50);

  // NP0 matched with equivalent C0G basic C1555
  const c2 = res.items.find((i) => i.designator === 'C2')!;
  assert.equal(c2.action, 'REPLACEABLE');
  assert.equal(c2.candidate?.lcscId, 'C1555');
  assert.equal(c2.candidate?.dielectric, 'C0G');
});

test('BOM SMT basic audit: anti-downgrade guards reject package, voltage, power, tolerance, and dielectric downgrades', () => {
  assert.equal(isDielectricNonDegrading('C0G', 'X7R'), true);
  assert.equal(isDielectricNonDegrading('NP0', 'C0G'), true);
  assert.equal(isDielectricNonDegrading('X7R', 'X5R'), true);
  assert.equal(isDielectricNonDegrading('X5R', 'X7R'), false);
  assert.equal(isDielectricNonDegrading('X7R', 'C0G'), false);

  const snap = makeSnapshot([
    // Package mismatch: 1206 10kΩ ±1% 0.25W (built-in has 0402/0603/0805 only)
    {
      uniqueId: 'r_pkg',
      designator: 'R_PKG',
      partNumber: 'CR1206-FX-1002',
      displayName: '10kΩ ±1% 0.25W 1206',
      value: '10kΩ ±1% 0.25W',
      footprint: 'R1206',
      lcscId: 'C300001',
      partClass: 'Extended Part',
      pins: [],
    },
    // Power downgrade: 0603 10kΩ ±1% 0.25W pulse resistor (basic 0603 is 0.1W)
    {
      uniqueId: 'r_pwr',
      designator: 'R_PWR',
      partNumber: 'ERJP03F1002V',
      displayName: '10kΩ ±1% 0.25W 75V 0603',
      value: '10kΩ ±1% 0.25W',
      ratedVoltage: '75V',
      footprint: 'R0603',
      lcscId: 'C300002',
      partClass: 'Extended Part',
      pins: [],
    },
    // Tolerance downgrade: 0603 10kΩ ±0.1% 0.1W precision resistor (basic 0603 is ±1%)
    {
      uniqueId: 'r_tol',
      designator: 'R_TOL',
      partNumber: 'RT0603BRD0710KL',
      displayName: '10kΩ ±0.1% 0.1W 75V 0603',
      value: '10kΩ ±0.1% 0.1W',
      ratedVoltage: '75V',
      footprint: 'R0603',
      lcscId: 'C300003',
      partClass: 'Extended Part',
      pins: [],
    },
    // Voltage downgrade (resistor): 0603 10kΩ ±1% 0.1W 200V HV resistor (basic 0603 is 75V)
    {
      uniqueId: 'r_hv',
      designator: 'R_HV',
      partNumber: 'HVR0603F1002',
      displayName: '10kΩ ±1% 0.1W 200V 0603',
      value: '10kΩ ±1% 0.1W 200V',
      ratedVoltage: '200V',
      footprint: 'R0603',
      lcscId: 'C300004',
      partClass: 'Extended Part',
      pins: [],
    },
    // Voltage downgrade (cap): 0402 100nF 50V X7R ±10% (basic 0402 C1525 is 16V)
    {
      uniqueId: 'c_volt',
      designator: 'C_VOLT',
      partNumber: 'GRM155R71H104KE14D',
      displayName: '100nF 50V X7R ±10% 0402',
      value: '100nF 50V X7R ±10%',
      ratedVoltage: '50V',
      footprint: 'C0402',
      lcscId: 'C300005',
      partClass: 'Extended Part',
      pins: [],
    },
    // Dielectric downgrade: 0603 100nF 50V C0G ±5% (basic 0603 C14663 is X7R)
    {
      uniqueId: 'c_diel_c0g',
      designator: 'C_C0G',
      partNumber: 'EXT_0603_C0G_100N',
      displayName: '100nF 50V C0G ±5% 0603',
      value: '100nF 50V C0G ±5%',
      ratedVoltage: '50V',
      footprint: 'C0603',
      lcscId: 'C300006',
      partClass: 'Extended Part',
      pins: [],
    },
    // Dielectric downgrade: 0603 1uF 25V X7R ±10% (basic 0603 C15849 is X5R)
    {
      uniqueId: 'c_diel_x7r',
      designator: 'C_X7R',
      partNumber: 'EXT_0603_X7R_1U',
      displayName: '1uF 25V X7R ±10% 0603',
      value: '1uF 25V X7R ±10%',
      ratedVoltage: '25V',
      footprint: 'C0603',
      lcscId: 'C300007',
      partClass: 'Extended Part',
      pins: [],
    },
  ]);

  const res = auditBomSmtCostdown(snap);
  assert.equal(res.summary.replaceableComponentCount, 0);
  assert.equal(res.summary.blockedCount, 7);

  const checkReason = (des: string, expectedDeg: string) => {
    const item = res.items.find((i) => i.designator === des)!;
    assert.equal(item.action, 'BLOCKED', `${des} must be BLOCKED`);
    assert.equal(item.rejectReason, 'DEGRADATION_BLOCKED');
    const allDeg = new Set(item.rejectedCandidates?.flatMap((r) => r.reasons) ?? []);
    assert.ok(allDeg.has(expectedDeg as never), `${des} expected ${expectedDeg}, got ${[...allDeg].join(',')}`);
  };

  checkReason('R_PKG', 'PACKAGE_MISMATCH');
  checkReason('R_PWR', 'POWER_DOWNGRADE');
  checkReason('R_TOL', 'TOLERANCE_DOWNGRADE');
  checkReason('R_HV', 'VOLTAGE_DOWNGRADE');
  checkReason('C_VOLT', 'VOLTAGE_DOWNGRADE');
  checkReason('C_C0G', 'DIELECTRIC_DOWNGRADE');
  checkReason('C_X7R', 'DIELECTRIC_DOWNGRADE');
});

test('BOM SMT basic audit: hard-blocks C99* pseudo IDs, <1Ω shunts, ICs, op-amps, comparators, diodes, and transistors', () => {
  assert.equal(isPseudoLcscId('C9900092436'), true);
  assert.equal(isPseudoLcscId('C999999'), true);
  assert.equal(isPseudoLcscId('C25804'), false);

  const snap = makeSnapshot([
    // C99* pseudo LCSC ID even on a valid 10k 0603 resistor -> MUST block
    {
      uniqueId: 'r_c99',
      designator: 'R_C99',
      partNumber: 'CUSTOM_10K',
      displayName: '10kΩ ±1% 0.1W 75V 0603',
      value: '10kΩ ±1% 0.1W',
      footprint: 'R0603',
      lcscId: 'C9900092436',
      partClass: 'Extended Part',
      pins: [],
    },
    // <1Ω low-ohm current-sense shunt resistor -> MUST block
    {
      uniqueId: 'r_shunt',
      designator: 'R_SHUNT',
      partNumber: 'LCSR2512FR020Q9L',
      displayName: '20mΩ ±1% 1W 2512',
      value: '20mΩ ±1% 1W',
      footprint: 'R2512',
      lcscId: 'C520402',
      partClass: 'Extended Part',
      pins: [],
    },
    // Op-amp -> MUST block
    {
      uniqueId: 'u_opamp',
      designator: 'U1',
      partNumber: 'LM358DR',
      displayName: 'LM358 Dual Op-Amp',
      footprint: 'SOP-8',
      lcscId: 'C7950',
      partClass: 'Extended Part',
      pins: [{ number: '1', name: 'OUT1', net: 'N1' }],
    },
    // Comparator -> MUST block
    {
      uniqueId: 'u_cmp',
      designator: 'U2',
      partNumber: 'LM393DR',
      displayName: 'LM393 Dual Comparator',
      footprint: 'SOP-8',
      lcscId: 'C7953',
      partClass: 'Extended Part',
      pins: [{ number: '1', name: 'OUT1', net: 'N2' }],
    },
    // General IC -> MUST block
    {
      uniqueId: 'u_mcu',
      designator: 'U3',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      footprint: 'LQFP-48',
      lcscId: 'C8734',
      partClass: 'Extended Part',
      pins: [{ number: '1', name: 'VDD', net: '+3V3' }],
    },
    // Diode -> MUST block
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'SS34',
      displayName: 'SS34 Schottky Diode',
      footprint: 'SMA',
      lcscId: 'C8678',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: 'A', net: 'N1' },
        { number: '2', name: 'K', net: 'N2' },
      ],
    },
    // Transistor -> MUST block
    {
      uniqueId: 'q1',
      designator: 'Q1',
      partNumber: 'AO3400A',
      displayName: 'AO3400A N-MOSFET',
      footprint: 'SOT-23',
      lcscId: 'C20917',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: 'G', net: 'G1' },
        { number: '2', name: 'S', net: 'GND' },
        { number: '3', name: 'D', net: 'D1' },
      ],
    },
  ]);

  const res = auditBomSmtCostdown(snap);
  assert.equal(res.summary.replaceableComponentCount, 0);
  assert.equal(res.summary.blockedCount, 7);

  const byDes = (d: string) => res.items.find((i) => i.designator === d)!;
  assert.equal(byDes('R_C99').rejectReason, 'PSEUDO_LCSC_ID');
  assert.equal(byDes('R_C99').conclusion, 'FAIL');
  assert.equal(byDes('R_SHUNT').rejectReason, 'LOW_OHM_SHUNT_RESISTOR');
  assert.equal(byDes('R_SHUNT').conclusion, 'RISK');
  assert.equal(byDes('U1').rejectReason, 'NON_PASSIVE_OPAMP_OR_COMPARATOR');
  assert.equal(byDes('U2').rejectReason, 'NON_PASSIVE_OPAMP_OR_COMPARATOR');
  assert.equal(byDes('U3').rejectReason, 'NON_PASSIVE_IC');
  assert.equal(byDes('D1').rejectReason, 'NON_PASSIVE_DIODE_OR_LED');
  assert.equal(byDes('Q1').rejectReason, 'NON_PASSIVE_TRANSISTOR');
});

test('BOM SMT basic audit: missing critical params marked UNKNOWN and never blindly substituted', () => {
  const snap = makeSnapshot([
    // Missing tolerance and ratedPowerW
    {
      uniqueId: 'r_miss',
      designator: 'R_MISS',
      partNumber: 'GENERIC_10K',
      displayName: '10k',
      value: '10k',
      footprint: 'R0603',
      lcscId: 'C400001',
      partClass: 'Extended Part',
      pins: [],
    },
    // Missing dielectric, ratedVoltage, tolerance
    {
      uniqueId: 'c_miss',
      designator: 'C_MISS',
      partNumber: 'GENERIC_100N',
      displayName: '100nF',
      value: '100nF',
      footprint: 'C0603',
      lcscId: 'C400002',
      partClass: 'Extended Part',
      pins: [],
    },
  ]);

  const res = auditBomSmtCostdown(snap);
  assert.equal(res.summary.replaceableComponentCount, 0);
  assert.equal(res.summary.unknownCount, 2);

  const rMiss = res.items.find((i) => i.designator === 'R_MISS')!;
  assert.equal(rMiss.action, 'UNKNOWN');
  assert.equal(rMiss.conclusion, 'UNKNOWN');
  assert.equal(rMiss.rejectReason, 'MISSING_CRITICAL_PARAMS');
  assert.ok(rMiss.missingParams?.includes('tolerancePct'));
  assert.ok(rMiss.missingParams?.includes('ratedPowerW'));

  const cMiss = res.items.find((i) => i.designator === 'C_MISS')!;
  assert.equal(cMiss.action, 'UNKNOWN');
  assert.equal(cMiss.conclusion, 'UNKNOWN');
  assert.ok(cMiss.missingParams?.includes('ratedVoltageV'));
  assert.ok(cMiss.missingParams?.includes('dielectric'));
  assert.ok(cMiss.missingParams?.includes('tolerancePct'));
});

test('BOM SMT basic audit: supports caller-supplied external catalog & pricing, rejects C99* and <1Ω external entries', () => {
  const resolved = resolveBasicCatalog({
    entries: [
      {
        lcscId: 'C9900123',
        category: 'resistor',
        package: '0603',
        partNumber: 'FAKE',
        valueDisplay: '10kΩ',
        nominalOhms: 10_000,
        tolerancePct: 1,
        ratedVoltageV: 75,
        ratedPowerW: 0.1,
        libraryTier: 'basic',
        source: 'external_mapping',
      },
      {
        lcscId: 'C555555',
        category: 'resistor',
        package: '0603',
        partNumber: 'SHUNT_0R1',
        valueDisplay: '0.1Ω',
        nominalOhms: 0.1,
        tolerancePct: 1,
        ratedVoltageV: 75,
        ratedPowerW: 0.1,
        libraryTier: 'basic',
        source: 'external_mapping',
      },
      {
        lcscId: 'C777777',
        category: 'resistor',
        package: '1206',
        partNumber: '1206W4F1002T5E',
        valueDisplay: '10kΩ',
        nominalOhms: 10_000,
        tolerancePct: 1,
        ratedVoltageV: 200,
        ratedPowerW: 0.25,
        libraryTier: 'basic',
        source: 'external_mapping',
      },
    ],
  });
  assert.deepEqual(resolved.rejectedExternalIds, ['C9900123', 'C555555']);
  assert.equal(resolved.entries.length, BUILTIN_VERIFIED_BASIC_CATALOG.length + 1);

  const snap = makeSnapshot([
    {
      uniqueId: 'r1206',
      designator: 'R1',
      partNumber: 'EXT_1206_10K',
      displayName: '10kΩ ±1% 0.25W 200V 1206',
      value: '10kΩ ±1% 0.25W',
      ratedVoltage: '200V',
      footprint: 'R1206',
      lcscId: 'C888888',
      partClass: 'Extended Part',
      pins: [],
    },
  ]);

  const res = auditBomSmtCostdown(snap, {
    externalCatalog: {
      entries: [
        {
          lcscId: 'C777777',
          category: 'resistor',
          package: '1206',
          partNumber: '1206W4F1002T5E',
          valueDisplay: '10kΩ',
          nominalOhms: 10_000,
          tolerancePct: 1,
          ratedVoltageV: 200,
          ratedPowerW: 0.25,
          libraryTier: 'basic',
          source: 'external_mapping',
        },
      ],
      marketByLcscId: {
        C777777: { unitPriceCny: 0.012, stockQty: 45000 },
      },
      extendedFeederFeeCny: 15,
    },
  });

  assert.equal(res.summary.replaceableComponentCount, 1);
  assert.equal(res.summary.eliminatedExtendedPartCount, 1);
  assert.equal(res.summary.priceDataStatus, 'KNOWN');
  assert.equal(res.summary.stockDataStatus, 'KNOWN');
  assert.equal(res.summary.feeSavingStatus, 'KNOWN');
  assert.equal(res.summary.estimatedFeeSavingCny, 15);
  assert.equal(res.items[0]?.candidate?.lcscId, 'C777777');
  assert.equal(res.items[0]?.candidate?.unitPriceCny, 0.012);
  assert.equal(res.items[0]?.candidate?.stockQty, 45000);
});

test('passiveAndDfmRules read-only integration preserves DFM-JLCPCB-SMT-EXTENDED semantics without fabricating ¥ prices', () => {
  const snap = makeSnapshot([
    {
      uniqueId: 'r1',
      designator: 'R1',
      partNumber: 'RC0603FR-0710KL',
      displayName: '10kΩ ±1% 0.1W 75V 0603',
      value: '10kΩ ±1% 0.1W',
      ratedVoltage: '75V',
      footprint: 'R0603',
      lcscId: 'C100001',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'SIG' },
      ],
    },
  ]);

  const { findings } = runDeterministicAuditWithCoverage(snap, { stages: ['SCH'] });
  const ext = findings.find((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED');
  assert.ok(ext);
  assert.deepEqual(ext.designators, ['R1']);
  assert.deepEqual(ext.relatedParts, ['C100001']);
  assert.match(ext.suggestion, /C25804/);
  assert.match(ext.suggestion, /UNKNOWN/);
  assert.doesNotMatch(ext.evidence, /¥/);
  assert.doesNotMatch(ext.suggestion, /¥/);
});
