// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { computeSnapshotDigest, previewWhatIf } from '../src/whatif/simulator.ts';

function makePowerAndSignalBoard(): ProjectSnapshot {
  return {
    projectName: 'whatif-demo-board',
    capturedAt: '2026-12-25T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    sourceProvenance: {
      format: 'eprj3',
      sourcePath: 'demo.eprj3',
      sourceHash: 'sha256-original-immutable-hash-9999',
      trusted: true,
    },
    components: [
      {
        uniqueId: 'j1',
        designator: 'J1',
        partNumber: 'USB-C-16P',
        displayName: 'USB-C Power Input',
        footprint: 'USB-C-SMD',
        pins: [
          { number: '1', name: 'VBUS', net: 'VBUS_5V' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'f1',
        designator: 'F1',
        partNumber: 'SMD1206P050TF',
        displayName: '500mA PTC Fuse',
        value: '500mA',
        footprint: '1206',
        pins: [
          { number: '1', name: '1', net: 'VBUS_5V' },
          { number: '2', name: '2', net: '5V_PROT' },
        ],
      },
      {
        uniqueId: 'r_pre',
        designator: 'R0',
        partNumber: '0805W8F100JT5E',
        displayName: '1Ω Series Feed',
        value: '1Ω',
        footprint: 'R0805',
        pins: [
          { number: '1', name: '1', net: '5V_PROT' },
          { number: '2', name: '2', net: '5V_SYS' },
        ],
      },
      {
        uniqueId: 'u_ldo',
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3 LDO',
        footprint: 'SOT-223',
        lcscId: 'C6186',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: '+3V3' },
          { number: '3', name: 'VIN', net: '5V_SYS' },
        ],
      },
      {
        uniqueId: 'u_mcu',
        designator: 'U2',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        footprint: 'LQFP-48',
        lcscId: 'C8734',
        pins: [
          { number: '1', name: 'VDD', net: '+3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
          { number: '3', name: 'NRST', net: 'MCU_NRST' },
          { number: '4', name: 'PA0', net: 'ADC_SENSE' },
        ],
      },
      {
        uniqueId: 'c_dec',
        designator: 'C1',
        partNumber: 'CC0603KRX7R9BB104',
        displayName: '100nF 50V X7R',
        value: '100nF',
        ratedVoltage: '50V',
        footprint: 'C0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      // Voltage divider: 5V_SYS -> R1(20k) -> ADC_SENSE -> R2(20k) -> GND (2.5V nominal)
      {
        uniqueId: 'r_div_top',
        designator: 'R1',
        partNumber: '0603WAF2002T5E',
        displayName: '20kΩ ±1%',
        value: '20kΩ ±1%',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '5V_SYS' },
          { number: '2', name: '2', net: 'ADC_SENSE' },
        ],
      },
      {
        uniqueId: 'r_div_bot',
        designator: 'R2',
        partNumber: '0603WAF2002T5E',
        displayName: '20kΩ ±1%',
        value: '20kΩ ±1%',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: 'ADC_SENSE' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      // LED branch: +3V3 -> R3(330Ω) -> LED1_A -> LED1 -> GND
      {
        uniqueId: 'r_led',
        designator: 'R3',
        partNumber: '0603WAF3300T5E',
        displayName: '330Ω ±1% 0.1W',
        value: '330Ω ±1% 0.1W',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'LED1_A' },
        ],
      },
      {
        uniqueId: 'led1',
        designator: 'LED1',
        partNumber: 'LED-0603-GREEN',
        displayName: 'Green Indicator LED Vf=2.0V',
        value: 'LED Vf=2.0V',
        footprint: 'LED0603',
        pins: [
          { number: '1', name: 'A', net: 'LED1_A' },
          { number: '2', name: 'K', net: 'GND' },
        ],
      },
      // RC Reset: +3V3 -> R4(10k) -> MCU_NRST -> C2(100nF) -> GND (tau = 1ms)
      {
        uniqueId: 'r_rst',
        designator: 'R4',
        partNumber: '0603WAF1002T5E',
        displayName: '10kΩ',
        value: '10kΩ',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'MCU_NRST' },
        ],
      },
      {
        uniqueId: 'c_rst',
        designator: 'C2',
        partNumber: 'CC0603KRX7R9BB104',
        displayName: '100nF',
        value: '100nF',
        ratedVoltage: '50V',
        footprint: 'C0603',
        pins: [
          { number: '1', name: '1', net: 'MCU_NRST' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      // Spare debug header J2
      {
        uniqueId: 'j2',
        designator: 'J2',
        partNumber: 'HDR-1X4',
        displayName: 'Spare UART Header',
        footprint: 'HDR-1X4-2.54',
        pins: [
          { number: '1', name: 'VCC', net: '+3V3' },
          { number: '2', name: 'TX', net: 'DBG_TX' },
          { number: '3', name: 'RX', net: 'DBG_RX' },
          { number: '4', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}

function assertReadOnlyInvariants(
  snap: ProjectSnapshot,
  beforeDigest: string,
  res: ReturnType<typeof previewWhatIf>,
): void {
  assert.equal(res.invariants.readOnly, true);
  assert.equal(res.invariants.originalSnapshotUnchanged, true);
  assert.equal(res.invariants.sourceHashUnchanged, true);
  assert.equal(res.invariants.originalSourceHashBefore, 'sha256-original-immutable-hash-9999');
  assert.equal(res.invariants.originalSourceHashAfter, 'sha256-original-immutable-hash-9999');
  assert.equal(computeSnapshotDigest(snap), beforeDigest);
  assert.equal(snap.sourceProvenance?.sourceHash, 'sha256-original-immutable-hash-9999');
}

test('What-if value change: voltage divider ratio shifts, triggers overvoltage DEGRADED, and preserves sourceHash', () => {
  const snap = makePowerAndSignalBoard();
  const digestBefore = computeSnapshotDigest(snap);

  // Lower R1 from 20k -> 2k: Vmid moves from 2.5V to 5 * (20/22) = 4.545V > 3.3V MCU rail!
  const res = previewWhatIf(snap, {
    scenarioLabel: 'Lower top divider R1 to 2k',
    mutations: [{ kind: 'change_value', designator: 'R1', newValue: '2kΩ' }],
  });

  assertReadOnlyInvariants(snap, digestBefore, res);
  assert.equal(snap.components.find((c) => c.designator === 'R1')?.value, '20kΩ ±1%');

  const divOp = res.operatingPoints.find((op) => op.kind === 'voltage_divider');
  assert.ok(divOp);
  assert.equal(divOp.before.value, 2.5);
  assert.equal(divOp.before.status, 'PASS');
  assert.ok(divOp.after.value !== null && divOp.after.value > 4.5);
  assert.equal(divOp.after.status, 'FAIL');
  assert.equal(divOp.riskDelta, 'DEGRADED');
  assert.equal(res.riskSummary.overallRiskDelta, 'DEGRADED');
});

test('What-if value change: LED resistor decrease raises overcurrent risk; increase from overcurrent improves risk', () => {
  const snap = makePowerAndSignalBoard();
  const digestBefore = computeSnapshotDigest(snap);

  // R3: 330Ω (~3.94mA PASS) -> 22Ω (~59.09mA FAIL)
  const degraded = previewWhatIf(snap, {
    mutations: [{ kind: 'change_value', designator: 'R3', newValue: '22Ω' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, degraded);

  const ledOp = degraded.operatingPoints.find((op) => op.kind === 'led_current');
  assert.ok(ledOp);
  assert.equal(ledOp.before.status, 'PASS');
  assert.equal(ledOp.after.status, 'FAIL');
  assert.ok((ledOp.after.value ?? 0) > 50);
  assert.equal(ledOp.riskDelta, 'DEGRADED');
  assert.equal(degraded.riskSummary.overallRiskDelta, 'DEGRADED');

  // Now start from an overcurrent 22Ω board and increase R3 to 330Ω -> IMPROVED!
  const hotBoard = structuredClone(snap);
  hotBoard.components.find((c) => c.designator === 'R3')!.value = '22Ω ±1% 0.1W';
  const hotDigest = computeSnapshotDigest(hotBoard);
  const improved = previewWhatIf(hotBoard, {
    mutations: [{ kind: 'change_value', designator: 'R3', newValue: '330Ω' }],
  });
  assertReadOnlyInvariants(hotBoard, hotDigest, improved);
  const impLedOp = improved.operatingPoints.find((op) => op.kind === 'led_current');
  assert.ok(impLedOp);
  assert.equal(impLedOp.before.status, 'FAIL');
  assert.equal(impLedOp.after.status, 'PASS');
  assert.equal(impLedOp.riskDelta, 'IMPROVED');
  assert.equal(improved.riskSummary.overallRiskDelta, 'IMPROVED');
});

test('What-if value change: LDO pre-drop resistor shifts LDO power dissipation and dropout risk', () => {
  const snap = makePowerAndSignalBoard();
  const digestBefore = computeSnapshotDigest(snap);

  // Increase R0 from 1Ω to 3Ω at Iload=0.5A: preDrop increases from 0.5V to 1.5V -> Vin drops from 4.5V to 3.5V (< 3.3+1.2V dropout!)
  const res = previewWhatIf(
    snap,
    { mutations: [{ kind: 'change_value', designator: 'R0', newValue: '3Ω' }] },
    { ldoLoadCurrentByDesignatorA: { U1: 0.5 }, ldoRThetaJaByDesignator: { U1: 60 } },
  );
  assertReadOnlyInvariants(snap, digestBefore, res);

  const ldoOp = res.operatingPoints.find((op) => op.kind === 'ldo_thermal');
  assert.ok(ldoOp);
  assert.equal(ldoOp.before.status, 'PASS');
  assert.equal(ldoOp.before.value, 0.6); // (4.5 - 3.3) * 0.5 = 0.6W
  assert.equal(ldoOp.after.status, 'FAIL'); // Vin=3.5V, Vdrop=0.2V < AMS1117 minDropoutV
  assert.equal(ldoOp.riskDelta, 'DEGRADED');
});

test('What-if value change: RC reset time constant updates accurately (R4 / C2)', () => {
  const snap = makePowerAndSignalBoard();
  const digestBefore = computeSnapshotDigest(snap);

  // C2: 100nF (tau = 1ms PASS) -> 1nF (tau = 0.01ms RISK)
  const res = previewWhatIf(snap, {
    mutations: [{ kind: 'change_value', designator: 'C2', newValue: '1nF' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, res);

  const rcOp = res.operatingPoints.find((op) => op.kind === 'rc_reset');
  assert.ok(rcOp);
  assert.equal(rcOp.before.value, 1);
  assert.equal(rcOp.before.status, 'PASS');
  assert.equal(rcOp.after.value, 0.01);
  assert.equal(rcOp.after.status, 'RISK');
  assert.equal(rcOp.delta.percentDelta, -99);
  assert.equal(rcOp.riskDelta, 'DEGRADED');
});

test('What-if 5 DNP scenarios: fuse, series resistor, LED indicator, decoupling cap, and spare connector', () => {
  const snap = makePowerAndSignalBoard();
  const digestBefore = computeSnapshotDigest(snap);

  // 1. DNP Fuse F1 -> breaks power tree (5V_PROT, 5V_SYS, +3V3 all unpowered!)
  const dnpFuse = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'F1' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, dnpFuse);
  assert.equal(dnpFuse.appliedMutations[0]?.dnpRole, 'fuse');
  const pwrOp = dnpFuse.operatingPoints.find((op) => op.kind === 'power_tree_continuity');
  assert.ok(pwrOp);
  assert.equal(pwrOp.after.status, 'FAIL');
  assert.equal(pwrOp.riskDelta, 'DEGRADED');
  assert.ok(dnpFuse.affectedNets.includes('+3V3'));
  assert.ok(dnpFuse.affectedComponents.includes('U2'));
  assert.equal(dnpFuse.riskSummary.overallRiskDelta, 'DEGRADED');

  // 2. DNP Series Resistor R0 -> cuts 5V_SYS and +3V3 downstream
  const dnpSeries = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'R0' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, dnpSeries);
  assert.equal(dnpSeries.appliedMutations[0]?.dnpRole, 'series_resistor');
  assert.ok(dnpSeries.operatingPoints.some((op) => op.kind === 'power_tree_continuity' && op.after.status === 'FAIL'));
  assert.equal(dnpSeries.riskSummary.overallRiskDelta, 'DEGRADED');

  // 3. DNP Indicator LED1 -> indicator current drops to 0mA, main circuit unaffected (PASS / UNCHANGED)
  const dnpLed = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'LED1' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, dnpLed);
  assert.equal(dnpLed.appliedMutations[0]?.dnpRole, 'led');
  const ledOp = dnpLed.operatingPoints.find((op) => op.kind === 'led_current');
  assert.ok(ledOp);
  assert.equal(ledOp.after.value, 0);
  assert.equal(ledOp.after.status, 'PASS');
  assert.equal(ledOp.riskDelta, 'UNCHANGED');
  assert.equal(dnpLed.riskSummary.overallRiskDelta, 'UNCHANGED');

  // 4. DNP Decoupling Capacitor C1 -> sole +3V3 decoupling cap removed, active IC U2 loses bypass -> FAIL / DEGRADED
  const dnpCap = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'C1' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, dnpCap);
  assert.equal(dnpCap.appliedMutations[0]?.dnpRole, 'decoupling_capacitor');
  const decOp = dnpCap.operatingPoints.find((op) => op.kind === 'decoupling_budget');
  assert.ok(decOp);
  assert.equal(decOp.before.value, 0.1);
  assert.equal(decOp.after.value, 0);
  assert.equal(decOp.after.status, 'FAIL');
  assert.equal(decOp.riskDelta, 'DEGRADED');
  assert.equal(dnpCap.riskSummary.overallRiskDelta, 'DEGRADED');

  // 5. DNP Spare Connector J2 -> non-power-source spare header safely omitted -> PASS / UNCHANGED
  const dnpSpare = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'J2' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, dnpSpare);
  assert.equal(dnpSpare.appliedMutations[0]?.dnpRole, 'spare_connector');
  const spareOp = dnpSpare.operatingPoints.find((op) => op.kind === 'spare_interface_dnp');
  assert.ok(spareOp);
  assert.equal(spareOp.after.status, 'PASS');
  assert.equal(spareOp.riskDelta, 'UNCHANGED');
  assert.equal(dnpSpare.riskSummary.overallRiskDelta, 'UNCHANGED');
});

test('What-if honesty: missing parameters or unmodeled target yields UNKNOWN rather than fabricated PASS', () => {
  const snap = makePowerAndSignalBoard();
  // Add an LED on an unnamed/unknown voltage rail
  snap.components.push(
    {
      uniqueId: 'r_unk',
      designator: 'R99',
      partNumber: '0603WAF1001T5E',
      displayName: '1kΩ',
      value: '1kΩ',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'VIN_CUSTOM' },
        { number: '2', name: '2', net: 'LED99_A' },
      ],
    },
    {
      uniqueId: 'led_unk',
      designator: 'LED99',
      partNumber: 'LED-RED',
      displayName: 'Red LED',
      value: 'LED',
      footprint: 'LED0603',
      pins: [
        { number: '1', name: 'A', net: 'LED99_A' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
  );
  const digestBefore = computeSnapshotDigest(snap);

  const resUnknownVoltage = previewWhatIf(snap, {
    mutations: [{ kind: 'change_value', designator: 'R99', newValue: '470Ω' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, resUnknownVoltage);
  const unkOp = resUnknownVoltage.operatingPoints.find((op) => op.kind === 'led_current');
  assert.ok(unkOp);
  assert.equal(unkOp.before.status, 'UNKNOWN');
  assert.equal(unkOp.after.status, 'UNKNOWN');
  assert.equal(unkOp.riskDelta, 'UNKNOWN');
  assert.equal(resUnknownVoltage.riskSummary.overallRiskDelta, 'UNKNOWN');

  // Non-existent target designator -> applied=false, status=UNKNOWN
  const resMissing = previewWhatIf(snap, {
    mutations: [{ kind: 'set_dnp', designator: 'R404' }],
  });
  assertReadOnlyInvariants(snap, digestBefore, resMissing);
  assert.equal(resMissing.appliedMutations[0]?.applied, false);
  assert.equal(resMissing.appliedMutations[0]?.status, 'UNKNOWN');
  assert.equal(resMissing.riskSummary.overallRiskDelta, 'UNKNOWN');
});
