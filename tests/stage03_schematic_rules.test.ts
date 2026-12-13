// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';

import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildCircuitContext } from '../src/analyzer/circuitContext.ts';
import { runCrossDatasheetChecks } from '../src/datasheet/specs.ts';
import type { DatasheetConstraintProfile } from '../src/datasheet/types.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

function makeSnapshot(components: ProjectComponent[]): ProjectSnapshot {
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
    projectName: 'stage03-sch-test',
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
  };
}

test('Stage 03 P0: N-MOSFET body diode rail-to-GND short flags FAIL and clears on fix-rescan', () => {
  const badQ: ProjectComponent = {
    uniqueId: 'q1',
    designator: 'Q1',
    displayName: 'AO3400A',
    partNumber: 'AO3400A',
    pins: [
      { number: '1', name: 'G', net: 'PWM_CTRL' },
      { number: '2', name: 'S', net: '+5V' },
      { number: '3', name: 'D', net: 'GND' },
    ],
  };
  const badRes = runDeterministicAuditWithCoverage(makeSnapshot([badQ]), { stages: ['SCH'] });
  const f = badRes.findings.find((x) => x.ruleId === 'DS-MOSFET-BODY-DIODE-REVERSED');
  assert.ok(f, 'Expected DS-MOSFET-BODY-DIODE-REVERSED finding');
  assert.equal(f.conclusion, 'FAIL');
  assert.equal(f.severity, 'critical');
  assert.ok(f.structuredEvidence?.target.includes('Q1'));

  // Fix-rescan: S -> GND, D -> +5V
  const fixedQ: ProjectComponent = {
    ...badQ,
    pins: [
      { number: '1', name: 'G', net: 'PWM_CTRL' },
      { number: '2', name: 'S', net: 'GND' },
      { number: '3', name: 'D', net: '+5V' },
    ],
  };
  const fixedRes = runDeterministicAuditWithCoverage(makeSnapshot([fixedQ]), { stages: ['SCH'] });
  assert.equal(fixedRes.findings.some((x) => x.ruleId === 'DS-MOSFET-BODY-DIODE-REVERSED'), false);
});

test('Stage 03 P0: P-MOSFET cross-rail body diode back-feed & insufficient |Vgs|, without FP on reverse-polarity protection', () => {
  const pmosProfile: DatasheetConstraintProfile = {
    profileId: 'test-pmos-4v5',
    partNumberRegex: '^PMOS_TEST45$',
    summary: 'Test P-MOSFET requiring |Vgs|=4.5V',
    mosfetModel: {
      channel: 'P',
      vdsMaxV: 20,
      vgsMaxV: 12,
      vgsTestV: 4.5,
      rdsOnMaxOhm: 0.05,
      sectionRef: 'Test Datasheet Table 2',
    },
  };

  const badPmos: ProjectComponent = {
    uniqueId: 'q2',
    designator: 'Q2',
    displayName: 'PMOS_TEST45',
    partNumber: 'PMOS_TEST45',
    pins: [
      { number: '1', name: 'G', net: '+1V8' },
      { number: '2', name: 'S', net: '+3V3' },
      { number: '3', name: 'D', net: '+5V' },
    ],
  };
  const snapBad = makeSnapshot([badPmos]);
  const ctxBad = buildCircuitContext(snapBad, [pmosProfile]);
  const badFindings = runCrossDatasheetChecks(snapBad, [pmosProfile], { circuitContext: ctxBad });
  assert.ok(badFindings.some((x) => x.ruleId === 'DS-MOSFET-BODY-DIODE-REVERSED'));
  assert.ok(badFindings.some((x) => x.ruleId === 'DS-MOSFET-INSUFFICIENT-VGS'));

  // Reverse-polarity protection P-MOSFET (D=+12V, S=V_PROT_LOAD unknown rail, G=GND) must NOT false-positive
  const rppPmos: ProjectComponent = {
    uniqueId: 'q3',
    designator: 'Q3',
    displayName: 'PMOS_TEST45',
    partNumber: 'PMOS_TEST45',
    pins: [
      { number: '1', name: 'G', net: 'GND' },
      { number: '2', name: 'S', net: 'V_PROT_LOAD' },
      { number: '3', name: 'D', net: '+12V' },
    ],
  };
  const snapRpp = makeSnapshot([rppPmos]);
  const ctxRpp = buildCircuitContext(snapRpp, [pmosProfile]);
  const rppFindings = runCrossDatasheetChecks(snapRpp, [pmosProfile], { circuitContext: ctxRpp });
  assert.equal(rppFindings.some((x) => x.ruleId === 'DS-MOSFET-BODY-DIODE-REVERSED'), false);
});

test('Stage 03 P0: Back-feeding detection via diode & cross-domain pull-up resistor, with exceptions and fix-rescan', () => {
  const badDiode: ProjectComponent = {
    uniqueId: 'd1',
    designator: 'D1',
    displayName: 'SS14',
    partNumber: 'SS14',
    pins: [
      { number: '1', name: 'A', net: '+5V' },
      { number: '2', name: 'K', net: '+3V3' },
    ],
  };
  const okDiode: ProjectComponent = {
    uniqueId: 'd2',
    designator: 'D2',
    displayName: 'SS14',
    partNumber: 'SS14',
    pins: [
      { number: '1', name: 'A', net: '+3V3' },
      { number: '2', name: 'K', net: '+5V' },
    ],
  };
  const tvs: ProjectComponent = {
    uniqueId: 'd3',
    designator: 'D3',
    displayName: 'SMBJ5.0CA Bidirectional TVS',
    partNumber: 'SMBJ5.0CA',
    pins: [
      { number: '1', name: 'A', net: '+5V' },
      { number: '2', name: 'K', net: '+3V3' },
    ],
  };
  const res = runDeterministicAuditWithCoverage(makeSnapshot([badDiode, okDiode, tvs]), { stages: ['SCH'] });
  const bf = res.findings.filter((x) => x.ruleId === 'ELEC-BACKFEED-PATH');
  assert.equal(bf.length, 1);
  assert.ok(bf[0].designators.includes('D1'));
  assert.equal(bf[0].conclusion, 'FAIL');

  const mcu: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    displayName: 'ESP32-S3',
    partNumber: 'ESP32-S3-WROOM-1',
    supplyVoltage: '3.0V~3.6V',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'IO4', net: 'SIG_ALERT' },
    ],
  };
  const rPu: ProjectComponent = {
    uniqueId: 'r1',
    designator: 'R1',
    displayName: '10k 0603',
    partNumber: 'RC0603FR-0710KL',
    value: '10k',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'SIG_ALERT' },
    ],
  };
  const puRes = runDeterministicAuditWithCoverage(makeSnapshot([mcu, rPu]), { stages: ['SCH'] });
  assert.ok(puRes.findings.some((x) => x.ruleId === 'ELEC-BACKFEED-PATH' && x.designators.includes('R1')));

  // Fix: move pull-up to +3V3
  const rFixed: ProjectComponent = {
    ...rPu,
    pins: [
      { number: '1', name: '1', net: '+3V3' },
      { number: '2', name: '2', net: 'SIG_ALERT' },
    ],
  };
  const fixedRes = runDeterministicAuditWithCoverage(makeSnapshot([mcu, rFixed]), { stages: ['SCH'] });
  assert.equal(fixedRes.findings.some((x) => x.ruleId === 'ELEC-BACKFEED-PATH'), false);
});

test('Stage 03 P0: DC-DC missing inductor & FB divider worst-case tolerance envelope', () => {
  const buck: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    displayName: 'MP1584EN',
    partNumber: 'MP1584EN',
    pins: [
      { number: '1', name: 'VIN', net: '+12V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'SW', net: '+5V' },
    ],
  };
  const badRes = runDeterministicAuditWithCoverage(makeSnapshot([buck]), { stages: ['SCH'] });
  assert.ok(badRes.findings.some((x) => x.ruleId === 'ELEC-DCDC-INDUCTOR-MISSING'));

  const buckFixed: ProjectComponent = {
    ...buck,
    pins: [
      { number: '1', name: 'VIN', net: '+12V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'SW', net: 'SW_NODE' },
    ],
  };
  const inductor: ProjectComponent = {
    uniqueId: 'l1',
    designator: 'L1',
    displayName: '10uH',
    partNumber: 'SWPA5040S100MT',
    value: '10uH',
    pins: [
      { number: '1', name: '1', net: 'SW_NODE' },
      { number: '2', name: '2', net: '+5V' },
    ],
  };
  const goodRes = runDeterministicAuditWithCoverage(makeSnapshot([buckFixed, inductor]), { stages: ['SCH'] });
  assert.equal(goodRes.findings.some((x) => x.ruleId === 'ELEC-DCDC-INDUCTOR-MISSING'), false);

  const buckProfile: DatasheetConstraintProfile = {
    profileId: 'test-buck-08',
    partNumberRegex: '^TESTBUCK08$',
    fbVrefV: 0.8,
    fbVrefTolPct: 0.015,
    summary: 'Test buck Vref=0.8V ±1.5%',
  };
  const buckFb: ProjectComponent = {
    uniqueId: 'u2',
    designator: 'U2',
    displayName: 'TESTBUCK08',
    partNumber: 'TESTBUCK08',
    pins: [
      { number: '1', name: 'VIN', net: '+12V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'FB', net: 'FB_NET' },
    ],
  };
  const rTop: ProjectComponent = {
    uniqueId: 'r1',
    designator: 'R1',
    displayName: '31.6k 1%',
    partNumber: 'R0603',
    value: '31.6k 1%',
    pins: [
      { number: '1', name: '1', net: 'NET_CUSTOM_OUT' },
      { number: '2', name: '2', net: 'FB_NET' },
    ],
  };
  const rBot: ProjectComponent = {
    uniqueId: 'r2',
    designator: 'R2',
    displayName: '10k 1%',
    partNumber: 'R0603',
    value: '10k 1%',
    pins: [
      { number: '1', name: '1', net: 'FB_NET' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };
  const ctx = buildCircuitContext(makeSnapshot([buckFb, rTop, rBot]), [buckProfile]);
  const spec = ctx.resolveNetVoltageSpec('NET_CUSTOM_OUT');
  assert.ok(spec, 'Expected derived rail voltage for NET_CUSTOM_OUT');
  assert.ok(Math.abs(spec.nomV - 3.328) < 0.01);
  assert.ok(spec.minV < spec.nomV);
  assert.ok(spec.maxV > spec.nomV);
  assert.ok(spec.basis.includes('±1.5%'));
});

test('Stage 03 P0: Resistor power rating constraint covers FAIL, RISK, PASS, UNKNOWN, and DNP exception', () => {
  const rFail: ProjectComponent = {
    uniqueId: 'r1',
    designator: 'R1',
    displayName: '100R 0603',
    partNumber: 'RC0603FR-07100RL',
    value: '100R',
    footprint: 'R0603',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }; // P = 0.25W > 0.1W -> FAIL

  const rRisk: ProjectComponent = {
    uniqueId: 'r2',
    designator: 'R2',
    displayName: '120R 1206',
    partNumber: 'RC1206FR-07120RL',
    value: '120R',
    footprint: 'R1206',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }; // P = 0.208W > 0.175W (70% of 0.25W) -> RISK

  const rSafe: ProjectComponent = {
    uniqueId: 'r3',
    designator: 'R3',
    displayName: '1k 0603',
    partNumber: 'RC0603FR-071KL',
    value: '1k',
    footprint: 'R0603',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }; // P = 0.025W -> safe

  const rUnknown: ProjectComponent = {
    uniqueId: 'r4',
    designator: 'R4',
    displayName: '100R',
    partNumber: 'RES_GENERIC',
    value: '100R',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }; // P = 0.25W, unknown rating -> UNKNOWN

  const rDnp: ProjectComponent = {
    uniqueId: 'r5',
    designator: 'R5',
    displayName: '100R 0402',
    partNumber: 'RC0402',
    value: '100R',
    addIntoBom: false,
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };

  const res = runDeterministicAuditWithCoverage(
    makeSnapshot([rFail, rRisk, rSafe, rUnknown, rDnp]),
    { stages: ['SCH'] },
  );
  const pwr = res.findings.filter((x) => x.ruleId === 'DERATE-RESISTOR-POWER');
  assert.equal(pwr.find((x) => x.designators.includes('R1'))?.conclusion, 'FAIL');
  assert.equal(pwr.find((x) => x.designators.includes('R2'))?.conclusion, 'RISK');
  assert.equal(pwr.find((x) => x.designators.includes('R3')), undefined);
  assert.equal(pwr.find((x) => x.designators.includes('R4'))?.conclusion, 'UNKNOWN');
  assert.equal(pwr.find((x) => x.designators.includes('R5')), undefined);
});

test('Stage 03 Gate: Net-rename invariance preserves proven electrical findings with zero FP on renamed rail', () => {
  const buildCircuit = (rail3v3: string, rail5v: string): ProjectSnapshot =>
    makeSnapshot([
      {
        uniqueId: 'u_ldo',
        designator: 'U1',
        displayName: 'AMS1117-3.3',
        partNumber: 'AMS1117-3.3',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: rail3v3 },
          { number: '3', name: 'VIN', net: rail5v },
        ],
      },
      {
        uniqueId: 'u_3v3',
        designator: 'U2',
        displayName: 'ESP32-S3',
        partNumber: 'ESP32-S3-WROOM-1',
        supplyVoltage: '3.0V~3.6V',
        pins: [
          { number: '1', name: 'VDD', net: rail3v3 },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'IO5', net: 'SIG_LINK' },
        ],
      },
      {
        uniqueId: 'u_5v',
        designator: 'U3',
        displayName: 'ATMEGA328P',
        partNumber: 'ATMEGA328P',
        supplyVoltage: '4.5V~5.5V',
        pins: [
          { number: '1', name: 'VCC', net: rail5v },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'PD2', net: 'SIG_LINK' },
        ],
      },
      {
        uniqueId: 'r_hot',
        designator: 'R1',
        displayName: '100R 0603',
        partNumber: 'RC0603',
        value: '100R',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: rail5v },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'q_rev',
        designator: 'Q1',
        displayName: 'AO3400A',
        partNumber: 'AO3400A',
        pins: [
          { number: '1', name: 'G', net: 'PWM1' },
          { number: '2', name: 'S', net: rail3v3 },
          { number: '3', name: 'D', net: 'GND' },
        ],
      },
    ]);

  const standardRes = runDeterministicAuditWithCoverage(buildCircuit('+3V3', '+5V'), {
    stages: ['SCH'],
  });

  const renamedPolicy = clonePresetPolicy('mcu-mainboard');
  renamedPolicy.operatingConditions = {
    railVoltages: {
      NET_BETA_IN: { nom: 5.0 },
    },
  };
  // NET_ALPHA_OUT is NOT in policy — derived purely from AMS1117-3.3 VOUT topology!
  const renamedRes = runDeterministicAuditWithCoverage(buildCircuit('NET_ALPHA_OUT', 'NET_BETA_IN'), {
    stages: ['SCH'],
    policy: renamedPolicy,
  });

  for (const ruleId of ['ELEC-CROSS-VOLTAGE-DOMAIN', 'DERATE-RESISTOR-POWER', 'DS-MOSFET-BODY-DIODE-REVERSED']) {
    const stdCount = standardRes.findings.filter((f) => f.ruleId === ruleId).length;
    const renCount = renamedRes.findings.filter((f) => f.ruleId === ruleId).length;
    assert.ok(stdCount > 0, `Expected ${ruleId} in standard circuit`);
    assert.equal(renCount, stdCount, `Expected identical ${ruleId} count after net rename`);
  }
  // Renamed power rail NET_ALPHA_OUT must NOT trigger a false cross-voltage-domain finding on itself
  assert.equal(
    renamedRes.findings.some(
      (f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && f.nets.includes('NET_ALPHA_OUT'),
    ),
    false,
  );
});

test('Stage 03 Gate: Swapping compatible MOSFET parts adopts new datasheet limits automatically', () => {
  const lowVdsProfile: DatasheetConstraintProfile = {
    profileId: 'mos-20v',
    partNumberRegex: '^MOS_20V$',
    summary: '20V N-MOSFET',
    mosfetModel: { channel: 'N', vdsMaxV: 20, vgsMaxV: 12, sectionRef: 'MOS_20V AbsMax' },
  };
  const highVdsProfile: DatasheetConstraintProfile = {
    profileId: 'mos-60v',
    partNumberRegex: '^MOS_60V$',
    summary: '60V N-MOSFET',
    mosfetModel: { channel: 'N', vdsMaxV: 60, vgsMaxV: 20, sectionRef: 'MOS_60V AbsMax' },
  };

  const makeMos = (part: string): ProjectComponent => ({
    uniqueId: 'q1',
    designator: 'Q1',
    displayName: part,
    partNumber: part,
    pins: [
      { number: '1', name: 'G', net: '+5V' },
      { number: '2', name: 'S', net: 'GND' },
      { number: '3', name: 'D', net: '+24V' },
    ],
  });

  const snap20 = makeSnapshot([makeMos('MOS_20V')]);
  const res20 = runCrossDatasheetChecks(snap20, [lowVdsProfile, highVdsProfile], {
    circuitContext: buildCircuitContext(snap20, [lowVdsProfile, highVdsProfile]),
  });
  assert.ok(res20.some((f) => f.ruleId === 'DS-MOSFET-VDS-EXCEEDED'));

  const snap60 = makeSnapshot([makeMos('MOS_60V')]);
  const res60 = runCrossDatasheetChecks(snap60, [lowVdsProfile, highVdsProfile], {
    circuitContext: buildCircuitContext(snap60, [lowVdsProfile, highVdsProfile]),
  });
  assert.equal(res60.some((f) => f.ruleId === 'DS-MOSFET-VDS-EXCEEDED'), false);
});

test('Stage 03 P1: CAN/RS-485 transceiver missing termination flags RISK and clears when 120R is present', () => {
  const xcvr: ProjectComponent = {
    uniqueId: 'u_can',
    designator: 'U1',
    displayName: 'TJA1050T',
    partNumber: 'TJA1050T',
    pins: [
      { number: '3', name: 'VCC', net: '+5V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '7', name: 'CANH', net: 'CAN_H' },
      { number: '6', name: 'CANL', net: 'CAN_L' },
    ],
  };
  const noTerm = runDeterministicAuditWithCoverage(makeSnapshot([xcvr]), { stages: ['SCH'] });
  const f = noTerm.findings.find((x) => x.ruleId === 'PROTO-CAN-RS485-TERMINATION');
  assert.ok(f);
  assert.equal(f.conclusion, 'RISK');

  const rTerm: ProjectComponent = {
    uniqueId: 'r_term',
    designator: 'R1',
    displayName: '120R 0603',
    partNumber: 'RC0603',
    value: '120R',
    pins: [
      { number: '1', name: '1', net: 'CAN_H' },
      { number: '2', name: '2', net: 'CAN_L' },
    ],
  };
  const withTerm = runDeterministicAuditWithCoverage(makeSnapshot([xcvr, rTerm]), { stages: ['SCH'] });
  assert.equal(withTerm.findings.some((x) => x.ruleId === 'PROTO-CAN-RS485-TERMINATION'), false);
});
