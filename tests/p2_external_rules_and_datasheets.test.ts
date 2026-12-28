// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parseResistanceOhms,
  parseVoltageFromNetName,
  runDeterministicAuditWithCoverage,
} from '../src/analyzer/rules.ts';
import { scanUnannotatedComponentsFromEsch2 } from '../src/collector/eprj3Loader.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  BUILTIN_DATASHEET_PROFILES,
  classifyComponentDatasheetCoverage,
  matchDatasheetProfile,
  validateProjectDatasheetProfile,
} from '../src/datasheet/specs.ts';

function makeBaseSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectName: 'P2_Rule_Test',
    capturedAt: '2026-12-08T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    ...overrides,
  };
}

test('P2-FP-01: scanUnannotatedComponentsFromEsch2 excludes drawing frames, net flags, net ports, and short symbols while keeping real unannotated parts', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ohmwatch-p2-esch2-'));
  try {
    const esch2Path = join(tmpDir, 'sheet.esch2');
    const lines = [
      // Symbol definitions with EasyEDA Pro META.docType
      `{"type":"DOCHEAD","id":"sym_frame"}||{"docType":"SYMBOL","uuid":"sym_frame"}`,
      `{"type":"META"}||{"title":"A_A4","docType":20}`,
      `{"type":"DOCHEAD","id":"sym_netflag"}||{"docType":"SYMBOL","uuid":"sym_netflag"}`,
      `{"type":"META"}||{"title":"VDD","docType":18}`,
      `{"type":"DOCHEAD","id":"sym_netport"}||{"docType":"SYMBOL","uuid":"sym_netport"}`,
      `{"type":"META"}||{"title":"VFB","docType":19}`,
      `{"type":"DOCHEAD","id":"sym_short"}||{"docType":"SYMBOL","uuid":"sym_short"}`,
      `{"type":"META"}||{"title":"Short-Symbol","docType":22}`,
      `{"type":"DOCHEAD","id":"sym_real_cap"}||{"docType":"SYMBOL","uuid":"sym_real_cap"}`,
      `{"type":"META"}||{"title":"CL05B104KO5NNNC","docType":2}`,
      // Schematic page
      `{"type":"DOCHEAD","id":"page1"}||{"docType":"SCH_PAGE"}`,
      // Drawing frame even with Add into BOM = yes -> MUST be excluded
      `{"type":"COMPONENT","id":"e_frame"}||{"partId":"A_A4.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_frame","key":"Symbol","value":"sym_frame"}`,
      `{"type":"ATTR"}||{"parentId":"e_frame","key":"Add into BOM","value":"yes"}`,
      `{"type":"ATTR"}||{"parentId":"e_frame","key":"@Page No","value":"1"}`,
      // Drawing frame without SYMBOL META (attribute fallback) -> MUST be excluded
      `{"type":"COMPONENT","id":"e_frame2"}||{"partId":"NO_A4.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_frame2","key":"Page Size","value":"A4"}`,
      `{"type":"ATTR"}||{"parentId":"e_frame2","key":"Add into BOM","value":"yes"}`,
      // Net flag (docType 18) -> MUST be excluded
      `{"type":"COMPONENT","id":"e_vdd"}||{"partId":"VDD.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_vdd","key":"Symbol","value":"sym_netflag"}`,
      `{"type":"ATTR"}||{"parentId":"e_vdd","key":"Global Net Name","value":"VDD"}`,
      // Net port (docType 19) -> MUST be excluded
      `{"type":"COMPONENT","id":"e_vfb"}||{"partId":"VFB.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_vfb","key":"Symbol","value":"sym_netport"}`,
      // Short symbol (docType 22) even with Designator U? -> MUST be excluded
      `{"type":"COMPONENT","id":"e_short"}||{"partId":"SHORT_SYM.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_short","key":"Symbol","value":"sym_short"}`,
      `{"type":"ATTR"}||{"parentId":"e_short","key":"Designator","value":"U?"}`,
      // Real unannotated capacitor (docType 2) -> MUST be kept
      `{"type":"COMPONENT","id":"e_cap"}||{"partId":"CL05B104KO5NNNC.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_cap","key":"Symbol","value":"sym_real_cap"}`,
      `{"type":"ATTR"}||{"parentId":"e_cap","key":"Add into BOM","value":"yes"}`,
      `{"type":"ATTR"}||{"parentId":"e_cap","key":"Designator","value":null}`,
      // Real unannotated resistor with R? -> MUST be kept
      `{"type":"COMPONENT","id":"e_res"}||{"partId":"0603WAF1002T5E.1"}`,
      `{"type":"ATTR"}||{"parentId":"e_res","key":"Designator","value":"R?"}`,
    ];
    writeFileSync(esch2Path, lines.join('\n'), 'utf-8');

    const unannotated = scanUnannotatedComponentsFromEsch2([esch2Path]);
    assert.deepEqual(
      unannotated.map((u) => `${u.designator}[${u.partId}]`),
      ['?[CL05B104KO5NNNC]', 'R?[0603WAF1002T5E]'],
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-FP-02 & P2-FP-03: parseVoltageFromNetName handles VCC+5V/A3V3/D3V3 and I2C recognizes VDD/VCC pull-up rails', () => {
  assert.equal(parseVoltageFromNetName('VCC+5V'), 5.0);
  assert.equal(parseVoltageFromNetName('A3V3'), 3.3);
  assert.equal(parseVoltageFromNetName('D3V3'), 3.3);
  assert.equal(parseVoltageFromNetName('P3V3'), 3.3);
  assert.equal(parseVoltageFromNetName('+3V3A'), 3.3);
  assert.equal(parseVoltageFromNetName('3V3_D'), 3.3);
  assert.equal(parseVoltageFromNetName('1V65'), 1.65);
  assert.equal(parseVoltageFromNetName('VDD_3.3V'), 3.3);
  assert.equal(parseVoltageFromNetName('DVDD_1V8'), 1.8);
  assert.equal(parseVoltageFromNetName('0V5'), 0.5);

  // Non-rail signals & ground must remain null
  assert.equal(parseVoltageFromNetName('GND'), null);
  assert.equal(parseVoltageFromNetName('AGND'), null);
  assert.equal(parseVoltageFromNetName('0V'), null);
  assert.equal(parseVoltageFromNetName('VDD'), null);
  assert.equal(parseVoltageFromNetName('UART_5V_TX'), null);
  assert.equal(parseVoltageFromNetName('ADC_5V_SENSE'), null);
  assert.equal(parseVoltageFromNetName('5V_SW'), null);
  assert.equal(parseVoltageFromNetName('D3V3_EN'), null);
  assert.equal(parseVoltageFromNetName('A5'), null);

  assert.equal(isPositivePowerRailNet('VDD'), true);
  assert.equal(isPositivePowerRailNet('VCC'), true);
  assert.equal(isPositivePowerRailNet('VDDIO'), true);
  assert.equal(isPositivePowerRailNet('VCC+5V'), true);
  assert.equal(isPositivePowerRailNet('D3V3'), true);
  assert.equal(isPositivePowerRailNet('GND'), false);
  assert.equal(isPositivePowerRailNet('AGND'), false);
  assert.equal(isPositivePowerRailNet('-12V'), false);
  assert.equal(isPositivePowerRailNet('GPIO1'), false);

  // I2C pull-up resistors tied to VDD must NOT false-positive, while pull-down to GND still flags
  const snap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_mcu',
        designator: 'U1',
        partNumber: 'ATTINY1616-MNR',
        displayName: 'ATTINY1616-MNR',
        pins: [
          { number: '3', name: 'GND', net: 'AGND' },
          { number: '4', name: 'VDD', net: 'VDD' },
          { number: '13', name: 'SDA', net: 'SDA' },
          { number: '14', name: 'SCL', net: 'SCL' },
          { number: '21', name: 'EP', net: 'AGND' },
        ],
      },
      {
        uniqueId: 'r_scl',
        designator: 'R13',
        partNumber: '0402WGF1002TCE',
        displayName: '10kΩ',
        value: '10kΩ',
        pins: [
          { number: '1', name: '1', net: 'SCL' },
          { number: '2', name: '2', net: 'VDD' },
        ],
      },
      {
        uniqueId: 'r_sda_gnd',
        designator: 'R14',
        partNumber: '0402WGF1002TCE',
        displayName: '10kΩ',
        value: '10kΩ',
        pins: [
          { number: '1', name: '1', net: 'SDA' },
          { number: '2', name: '2', net: 'AGND' }, // mistakenly pulled to GND, not VDD
        ],
      },
    ],
    nets: [
      {
        name: 'SCL',
        pins: [
          { uniqueId: 'u_mcu', designator: 'U1', pinNumber: '14', pinName: 'SCL' },
          { uniqueId: 'r_scl', designator: 'R13', pinNumber: '1', pinName: '1' },
        ],
      },
      {
        name: 'SDA',
        pins: [
          { uniqueId: 'u_mcu', designator: 'U1', pinNumber: '13', pinName: 'SDA' },
          { uniqueId: 'r_sda_gnd', designator: 'R14', pinNumber: '1', pinName: '1' },
        ],
      },
    ],
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);
  const i2cFindings = findings.filter((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP');
  assert.equal(i2cFindings.length, 1);
  assert.deepEqual(i2cFindings[0].nets, ['SDA']);
});

test('P2-FP-04 & P2-FP-05: crystals are excluded from capacitor/SMT-extended rules and voltage references do not trigger cross-voltage-domain', () => {
  const xtal: ProjectComponent = {
    uniqueId: 'x1',
    designator: 'X1',
    partNumber: 'XC322520MOB4SA-18',
    displayName: 'XC322520MOB4SA-18 (20MHz ±10ppm 18pF SMD3225-4P)',
    value: '20MHz',
    partClass: 'Extended Part',
    pins: [
      { number: '1', name: '1', net: 'X1' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: '3', net: 'X2' },
      { number: '4', name: 'GND', net: 'GND' },
    ],
  };

  const snap = makeBaseSnapshot({
    components: [
      xtal,
      {
        uniqueId: 'r35',
        designator: 'R35',
        partNumber: 'FRC0603F1002TS',
        displayName: '10kΩ 0603',
        value: '10kΩ',
        partClass: 'Extended Part',
        pins: [
          { number: '1', name: '1', net: 'RST' },
          { number: '2', name: '2', net: 'D3V3' },
        ],
      },
      {
        uniqueId: 'u_dsp',
        designator: 'U1',
        partNumber: 'F280039CSPMR',
        displayName: 'F280039CSPMR',
        lcscId: 'C20345419',
        pins: [
          { number: '16', name: 'VREFHI', net: 'VREF' },
          { number: '22', name: 'VDDA', net: 'A3V3' },
          { number: '28', name: 'VDDIO', net: 'D3V3' },
          { number: '5', name: 'VSS', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_ref',
        designator: 'U5',
        partNumber: 'REF2033AIDDCR',
        displayName: 'REF2033AIDDCR',
        lcscId: 'C440747',
        pins: [
          { number: '1', name: 'VBIAS', net: '1V65' },
          { number: '2', name: 'GND', net: 'AGND' },
          { number: '3', name: 'EN', net: '+5V' },
          { number: '4', name: 'VIN', net: '+5V' },
          { number: '5', name: 'VREF', net: 'VREF' },
        ],
      },
    ],
    nets: [
      {
        name: 'VREF',
        pins: [
          { uniqueId: 'u_dsp', designator: 'U1', pinNumber: '16', pinName: 'VREFHI' },
          { uniqueId: 'u_ref', designator: 'U5', pinNumber: '5', pinName: 'VREF' },
        ],
      },
    ],
  });

  const { findings, coverage } = runDeterministicAuditWithCoverage(snap);
  assert.ok(!coverage.unknownCapRated.includes('X1'), 'crystal X1 must not appear in unknownCapRated');
  assert.ok(!coverage.unknownRailNets.includes('A3V3') && !coverage.unknownRailNets.includes('D3V3'));
  const extFinding = findings.find((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED');
  assert.ok(extFinding);
  assert.deepEqual(extFinding.designators, ['R35']);
  assert.ok(
    !findings.some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN'),
    '5V-powered 3.3V voltage reference U5 driving VREF into 3.3V DSP U1.VREFHI must not trigger cross-voltage-domain',
  );

  // Datasheet coverage policy also classifies 2-pin crystal with 20pF in displayName as OPTIONAL crystal, not unrated cap
  const xtal2Pin: ProjectComponent = {
    uniqueId: 'x2p',
    designator: 'X1',
    partNumber: 'G5312000202090',
    displayName: 'G5312000202090 (12MHz 20pF SMD5032)',
    value: '12MHz',
    pins: [
      { number: '1', name: '1', net: 'XIN' },
      { number: '2', name: '2', net: 'XOUT' },
    ],
  };
  const xtalPolicy = classifyComponentDatasheetCoverage({ comp: xtal2Pin });
  assert.equal(xtalPolicy.requirement, 'OPTIONAL');
  assert.equal(xtalPolicy.blocking, false);
  assert.equal(xtalPolicy.reasonCode, 'PASSIVE_CRYSTAL_OPTIONAL_PROFILE');
});

test('P2-RULE-01: ELEC-PASSIVE-SINGLE-ENDED-OPEN flags 2-pin passives with 1 open pin and skips connectors, DNP, isolated, and canvas_fallback', () => {
  const snap = makeBaseSnapshot({
    components: [
      // Real single-ended open bypass cap (like ext-01 C1) -> MUST flag
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: 'CL05A105KA5NQNC',
        displayName: '1uF 16V 0402',
        value: '1uF',
        ratedVoltage: '16V',
        pins: [
          { number: '1', name: '1', net: 'AGND' },
          { number: '2', name: '2', net: '' },
        ],
      },
      // DNP passive (addIntoBom=false) -> MUST NOT flag
      {
        uniqueId: 'r_dnp',
        designator: 'R99',
        partNumber: '0402WGF1002TCE',
        displayName: '10k',
        value: '10k',
        addIntoBom: false,
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: '' },
        ],
      },
      // 2-pin header connector with 1 unused pin -> MUST NOT flag
      {
        uniqueId: 'h1',
        designator: 'H1',
        partNumber: 'SIP2-2.54mm双排针',
        displayName: 'SIP2-2.54mm',
        pins: [
          { number: '1', name: '1', net: '' },
          { number: '2', name: '2', net: 'AGND' },
        ],
      },
      // Completely isolated resistor (both pins open) -> handled by ELEC-ISOLATED-COMPONENT only
      {
        uniqueId: 'r_iso',
        designator: 'R2',
        partNumber: '0402WGF1002TCE',
        displayName: '10k',
        value: '10k',
        pins: [
          { number: '1', name: '1', net: '' },
          { number: '2', name: '2', net: '' },
        ],
      },
    ],
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);
  const singleOpen = findings.filter((f) => f.ruleId === 'ELEC-PASSIVE-SINGLE-ENDED-OPEN');
  assert.equal(singleOpen.length, 1);
  assert.deepEqual(singleOpen[0].designators, ['C1']);
  assert.equal(singleOpen[0].severity, 'high');
  assert.equal(singleOpen[0].autoFixable, false);

  // Under canvas_fallback, single-ended open check must be skipped and recorded in coverage.skippedRules
  const fallbackRes = runDeterministicAuditWithCoverage({ ...snap, netlistSource: 'canvas_fallback' });
  assert.ok(!fallbackRes.findings.some((f) => f.ruleId === 'ELEC-PASSIVE-SINGLE-ENDED-OPEN'));
  assert.ok(fallbackRes.coverage.skippedRules?.includes('ELEC-PASSIVE-SINGLE-ENDED-OPEN'));
});

test('P2-RULE-02: ELEC-POWER-RAIL-SHORT-RESISTOR catches ultra-low resistance power shorts without flagging AGND-GND 0R or megaohm resistors', () => {
  // Unit-level resistance parsing verification
  const makeRes = (value: string, displayName = ''): ProjectComponent => ({
    uniqueId: 'r_test',
    designator: 'R1',
    partNumber: 'RES',
    displayName,
    value,
    pins: [],
  });
  assert.equal(parseResistanceOhms(makeRes('1.5mΩ')), 0.0015);
  assert.equal(parseResistanceOhms(makeRes('50mR')), 0.05);
  assert.equal(parseResistanceOhms(makeRes('0')), 0);
  assert.equal(parseResistanceOhms(makeRes('0R')), 0);
  assert.equal(parseResistanceOhms(makeRes('R010')), 0.01);
  assert.equal(parseResistanceOhms(makeRes('0R05')), 0.05);
  assert.equal(parseResistanceOhms(makeRes('4R7')), 4.7);
  assert.equal(parseResistanceOhms(makeRes('10kΩ')), 10_000);
  assert.equal(parseResistanceOhms(makeRes('1MΩ')), 1_000_000);
  assert.equal(parseResistanceOhms(makeRes('1M')), 1_000_000);

  const snap = makeBaseSnapshot({
    components: [
      // 1.5mΩ shunt directly across 3V3 <-> GND -> CRITICAL
      {
        uniqueId: 'r_short_gnd',
        designator: 'R1',
        partNumber: 'RLT10FTIR0015',
        displayName: '1.5mΩ',
        value: '1.5mΩ',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      // 0Ω jumper bridging 5V <-> 3V3 -> CRITICAL inter-rail short
      {
        uniqueId: 'r_short_rail',
        designator: 'R2',
        partNumber: '0603WAF0000T5E',
        displayName: '0Ω',
        value: '0R',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'D3V3' },
        ],
      },
      // 0Ω single-point ground bridge AGND <-> GND (like ext-03 R7) -> MUST NOT flag
      {
        uniqueId: 'r_star_gnd',
        designator: 'R7',
        partNumber: 'Res_0603',
        displayName: '0',
        value: '0',
        pins: [
          { number: '1', name: '1', net: 'AGND' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      // 0Ω jumper connecting two same-voltage 3.3V rails (D3V3 <-> A3V3) -> MUST NOT flag
      {
        uniqueId: 'r_same_rail',
        designator: 'R8',
        partNumber: 'Res_0603',
        displayName: '0R',
        value: '0R',
        pins: [
          { number: '1', name: '1', net: 'D3V3' },
          { number: '2', name: '2', net: 'A3V3' },
        ],
      },
      // 1MΩ bleeder across 5V <-> GND -> MUST NOT be confused with milliohm
      {
        uniqueId: 'r_meg',
        designator: 'R9',
        partNumber: '0603WAF1004T5E',
        displayName: '1MΩ',
        value: '1MΩ',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);
  const shortFindings = findings.filter((f) => f.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR');
  assert.equal(shortFindings.length, 2);
  assert.deepEqual(
    shortFindings.map((f) => f.designators[0]).sort(),
    ['R1', 'R2'],
  );
  assert.ok(shortFindings.every((f) => f.severity === 'critical' && f.autoFixable === false));
});

test('P2-DS-01: expanded BUILTIN_DATASHEET_PROFILES validate cleanly and catch BQ25622 ILIM, TLV75733 EN, SL2.1A VDD33, ESP32-S3 EN, and RP2040 RUN violations', () => {
  assert.ok(BUILTIN_DATASHEET_PROFILES.length >= 17);
  for (const profile of BUILTIN_DATASHEET_PROFILES) {
    const res = validateProjectDatasheetProfile(profile);
    assert.equal(res.ok, true, `builtin profile ${profile.profileId} failed validation`);
  }

  // AT24C256C-SSHL-T must remain intentionally unmatched by builtins (used as canonical unmatched IC in trust-boundary tests)
  const at24Match = matchDatasheetProfile({
    uniqueId: 'at24',
    designator: 'U99',
    partNumber: 'AT24C256C-SSHL-T',
    displayName: 'AT24C256C-SSHL-T',
    pins: [],
  });
  assert.equal(at24Match, undefined);

  const snap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_bq',
        designator: 'U1',
        partNumber: 'BQ25622ERYKR',
        displayName: 'BQ25622ERYKR',
        lcscId: 'C17702457',
        pins: [
          { number: '4', name: 'ILIM', net: '' },
          { number: '6', name: 'TS', net: 'TS_NET' },
          { number: '15', name: 'GND', net: 'GND' },
          { number: '18', name: 'VBUS', net: 'VBUS' },
        ],
      },
      {
        uniqueId: 'u_tlv',
        designator: 'U2',
        partNumber: 'TLV75733PDBVR',
        displayName: 'TLV75733PDBVR',
        pins: [
          { number: '1', name: 'IN', net: '+5V' },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'EN', net: '' },
          { number: '5', name: 'OUT', net: 'D3V3' },
        ],
      },
      {
        uniqueId: 'u_sl',
        designator: 'U3',
        partNumber: 'SL2.1A',
        displayName: 'SL2.1A',
        pins: [
          { number: '11', name: 'VDD5', net: '+5V' },
          { number: '12', name: 'GND', net: 'GND' },
          { number: '13', name: 'VDD33', net: '+5V' }, // forbidden 5V on internal 3.3V LDO pin
          { number: '14', name: 'VDD18', net: 'CAP_1V8' },
        ],
      },
      {
        uniqueId: 'u_esp',
        designator: 'U4',
        partNumber: 'ESP32-S3-WROOM-1',
        displayName: 'ESP32-S3-WROOM-1',
        pins: [
          { number: '2', name: 'VDD', net: '3V3' },
          { number: '3', name: 'EN', net: '' },
          { number: '1', name: 'GND', net: 'GND' },
          { number: '41', name: 'EP', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_rp',
        designator: 'U5',
        partNumber: 'RP2040',
        displayName: 'RP2040',
        pins: [
          { number: '1', name: 'IOVDD', net: '3V3' },
          { number: '26', name: 'RUN', net: 'GND' },
          { number: '57', name: 'EP', net: 'GND' },
        ],
      },
    ],
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);
  const ruleIds = new Set(findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('DS-BQ25622-ILIM-OPEN'));
  assert.ok(ruleIds.has('DS-TLV757P-EN-FLOAT'));
  assert.ok(ruleIds.has('DS-SL21A-LDO-PIN-WRONG-NET'));
  assert.ok(ruleIds.has('DS-ESP32S3-EN-FLOAT'));
  assert.ok(ruleIds.has('DS-RP2040-RUN-TIED-GND'));
});

test('P2.2-FP-01 ~ P2.2-FP-03: screws excluded from isolated components, RJ45 "不带LED" excluded from LED rule, and subsystem power rails parsed', () => {
  // Subsystem & V-prefixed power rails
  assert.equal(parseVoltageFromNetName('+3V3_MCU'), 3.3);
  assert.equal(parseVoltageFromNetName('+3V3_IMU'), 3.3);
  assert.equal(parseVoltageFromNetName('+3V3_BARO/OSD'), 3.3);
  assert.equal(parseVoltageFromNetName('FT_3V3'), 3.3);
  assert.equal(parseVoltageFromNetName('V3V3'), 3.3);
  assert.equal(parseVoltageFromNetName('V3V3_OUT'), 3.3);
  assert.equal(parseVoltageFromNetName('V12_OUT'), 12.0);
  assert.equal(parseVoltageFromNetName('VUSB'), null);

  // Non-rail labels must remain null
  assert.equal(parseVoltageFromNetName('UART_5V_TX'), null);
  assert.equal(parseVoltageFromNetName('ADC_5V_SENSE'), null);
  assert.equal(parseVoltageFromNetName('V3'), null);
  assert.equal(parseVoltageFromNetName('LED_5V'), null);

  const snap = makeBaseSnapshot({
    components: [
      // Mechanical mounting screws (like ext-04/ext-05 SCREW1..4) -> MUST NOT trigger ELEC-ISOLATED-COMPONENT
      {
        uniqueId: 'screw_1',
        designator: 'SCREW1',
        partNumber: 'M4螺丝',
        displayName: 'M4螺丝',
        footprint: '插件',
        pins: [{ number: '1', name: '1', net: '' }],
      },
      {
        uniqueId: 'mh_1',
        designator: 'MH1',
        partNumber: 'MountingHole_3.2mm',
        displayName: 'Mounting Hole M3',
        pins: [{ number: '1', name: '1', net: '' }],
      },
      // Real unwired speaker -> MUST still trigger ELEC-ISOLATED-COMPONENT
      {
        uniqueId: 'spk_1',
        designator: 'SPK1',
        partNumber: 'GSPK2307P-8R1W',
        displayName: 'Speaker 8R',
        pins: [
          { number: '1', name: '+', net: '' },
          { number: '2', name: '-', net: '' },
        ],
      },
      // 12-pin RJ45 connector with "不带LED" in displayName (like ext-06 RJ1) -> MUST NOT trigger ELEC-LED-CURRENT-LIMIT
      {
        uniqueId: 'rj1',
        designator: 'RJ1',
        partNumber: 'RJ-064-1',
        displayName: 'RJ-064-1 (卧贴 不带LED)',
        pins: [
          { number: '1', name: '1', net: 'GND' },
          { number: '3', name: '3', net: 'RS232_TX' },
          { number: '6', name: '6', net: 'V3V3_OUT' },
          { number: '7', name: '7', net: 'V12_OUT' },
          { number: '9', name: 'EH', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_rs',
        designator: 'U2',
        partNumber: 'MAX3232CSE+T',
        displayName: 'MAX3232',
        pins: [
          { number: '14', name: 'T1OUT', net: 'RS232_TX' },
          { number: '15', name: 'GND', net: 'GND' },
          { number: '16', name: 'VCC', net: 'V3V3' },
        ],
      },
    ],
    nets: [
      {
        name: 'RS232_TX',
        pins: [
          { uniqueId: 'rj1', designator: 'RJ1', pinNumber: '3', pinName: '3' },
          { uniqueId: 'u_rs', designator: 'U2', pinNumber: '14', pinName: 'T1OUT' },
        ],
      },
    ],
  });

  const { findings, coverage } = runDeterministicAuditWithCoverage(snap);
  const iso = findings.find((f) => f.ruleId === 'ELEC-ISOLATED-COMPONENT');
  assert.ok(iso);
  assert.deepEqual(iso.designators, ['SPK1']);
  assert.ok(!findings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT'), 'RJ1 ("不带LED") must not trigger LED rule');
  assert.ok(!coverage.unknownRailNets.includes('V3V3'));
});

test('P2.2-RULE-01: ELEC-DIODE-POLARITY-REVERSED catches reversed buck catch diode and power shunt diode without false-positiving on valid boost/buck/bidirectional TVS diodes', () => {
  const snap = makeBaseSnapshot({
    components: [
      // Buck IC TPS5450 with reversed catch diode D2 (A->PH, K->GND, like ext-05) -> MUST flag CRITICAL
      {
        uniqueId: 'u_buck',
        designator: 'U1',
        partNumber: 'TPS5450DDAR',
        displayName: 'TPS5450',
        pins: [
          { number: '1', name: 'BOOT', net: 'BOOT_NET' },
          { number: '6', name: 'GND', net: 'GND' },
          { number: '7', name: 'VIN', net: '12V' },
          { number: '8', name: 'PH', net: 'SW_BUCK' },
          { number: '9', name: 'EP', net: 'GND' },
        ],
      },
      {
        uniqueId: 'd_rev_buck',
        designator: 'D2',
        partNumber: 'SS56 SMA',
        displayName: 'SS56 60V 5A Schottky',
        pins: [
          { number: '1', name: 'A', net: 'SW_BUCK' },
          { number: '2', name: 'K', net: 'GND' },
        ],
      },
      // Reversed shunt diode directly A->+5V, K->GND -> MUST flag CRITICAL
      {
        uniqueId: 'd_rev_rail',
        designator: 'D3',
        partNumber: 'SMAJ5.0A',
        displayName: 'Unidirectional TVS 5V',
        pins: [
          { number: '1', name: 'A', net: '+5V' },
          { number: '2', name: 'K', net: 'GND' },
        ],
      },
      // Correct buck diode A->GND, K->SW_BUCK -> MUST NOT flag
      {
        uniqueId: 'd_ok_buck',
        designator: 'D4',
        partNumber: 'SS56 SMA',
        displayName: 'SS56',
        pins: [
          { number: '1', name: 'A', net: 'GND' },
          { number: '2', name: 'K', net: 'SW_BUCK' },
        ],
      },
      // Correct boost rectifier A->SW_BOOST, K->V12_OUT (like ext-06 D1) -> MUST NOT flag
      {
        uniqueId: 'd_ok_boost',
        designator: 'D1',
        partNumber: 'B5819W',
        displayName: 'Schottky',
        pins: [
          { number: '1', name: '-', net: 'V12_OUT' },
          { number: '2', name: '+', net: 'SW_BUCK' },
        ],
      },
      // Bidirectional TVS across +5V <-> GND -> MUST NOT flag
      {
        uniqueId: 'd_bidir',
        designator: 'D5',
        partNumber: 'SMBJ5.0CA',
        displayName: 'Bidirectional TVS 5V',
        pins: [
          { number: '1', name: 'A', net: '+5V' },
          { number: '2', name: 'K', net: 'GND' },
        ],
      },
    ],
  });

  const { findings } = runDeterministicAuditWithCoverage(snap);
  const revDiodes = findings.filter((f) => f.ruleId === 'ELEC-DIODE-POLARITY-REVERSED');
  assert.equal(revDiodes.length, 2);
  assert.deepEqual(
    revDiodes.map((f) => f.designators[0]).sort(),
    ['D2', 'D3'],
  );
  assert.ok(revDiodes.every((f) => f.severity === 'critical' && f.autoFixable === false));

  // Skipped under canvas_fallback
  const fb = runDeterministicAuditWithCoverage({ ...snap, netlistSource: 'canvas_fallback' });
  assert.ok(!fb.findings.some((f) => f.ruleId === 'ELEC-DIODE-POLARITY-REVERSED'));
  assert.ok(fb.coverage.skippedRules?.includes('ELEC-DIODE-POLARITY-REVERSED'));
});

test('P2.2-RULE-02 & P2.2-DS-02: DS-LDO-INPUT-CAP-INSUFFICIENT catches undersized TLV75733 input cap (200nF < 1uF) and all 27 builtin profiles validate cleanly', () => {
  assert.ok(BUILTIN_DATASHEET_PROFILES.length >= 27);
  for (const profile of BUILTIN_DATASHEET_PROFILES) {
    assert.equal(validateProjectDatasheetProfile(profile).ok, true, `invalid builtin profile ${profile.profileId}`);
  }

  // Capacitance parser unit verification (including EIA 104 -> 0.1uF)
  const capEia: ProjectComponent = {
    uniqueId: 'c_eia',
    designator: 'C7',
    partNumber: '104',
    displayName: '104',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };
  const capNf: ProjectComponent = {
    uniqueId: 'c_nf',
    designator: 'C6',
    partNumber: 'CAP_0603',
    displayName: 'CAP_0603',
    value: '100nF',
    pins: [
      { number: '1', name: '1', net: '+5V' },
      { number: '2', name: '2', net: 'AGND' },
    ],
  };
  assert.equal(parseCapacitanceUf(capEia), 0.1);
  assert.equal(parseCapacitanceUf(capNf), 0.1);

  // Under-decoupled TLV75733 (200nF < 1uF, reproducing ext-03 EXT03-ERR-01) -> MUST flag
  const underSnap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_tlv',
        designator: 'U6',
        partNumber: 'TLV75733PDBVR',
        displayName: 'TLV75733PDBVR',
        lcscId: 'C485517',
        pins: [
          { number: '1', name: 'IN', net: '+5V' },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'EN', net: '+5V' },
          { number: '5', name: 'OUT', net: 'D3V3' },
        ],
      },
      capEia,
      capNf,
    ],
  });
  const underFindings = runDeterministicAuditWithCoverage(underSnap).findings;
  const capIssue = underFindings.find((f) => f.ruleId === 'DS-LDO-INPUT-CAP-INSUFFICIENT');
  assert.ok(capIssue, '200nF total input capacitance on TLV75733 must trigger DS-LDO-INPUT-CAP-INSUFFICIENT');
  assert.equal(capIssue.severity, 'high');
  assert.ok(capIssue.designators.includes('U6'));

  // Adding a 1uF ceramic cap on +5V <-> GND clears the issue
  const okSnap = makeBaseSnapshot({
    components: [
      ...underSnap.components,
      {
        uniqueId: 'c_1u',
        designator: 'C10',
        partNumber: 'CL05A105KA5NQNC',
        displayName: '1uF 16V',
        value: '1uF',
        ratedVoltage: '16V',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  assert.ok(
    !runDeterministicAuditWithCoverage(okSnap).findings.some((f) => f.ruleId === 'DS-LDO-INPUT-CAP-INSUFFICIENT'),
    '1.2uF total input capacitance must satisfy TLV75733 >=1uF requirement',
  );

  // Unknown-value capacitor on rail must fail-safe (no false positive)
  const unkCapSnap = makeBaseSnapshot({
    components: [
      ...underSnap.components,
      {
        uniqueId: 'c_unk',
        designator: 'C11',
        partNumber: 'CAP_0805',
        displayName: 'CAP_0805',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  assert.ok(
    !runDeterministicAuditWithCoverage(unkCapSnap).findings.some((f) => f.ruleId === 'DS-LDO-INPUT-CAP-INSUFFICIENT'),
    'unparsed capacitor value on input rail must suppress insufficient-cap finding to avoid false positives',
  );

  // New builtin IC pin checks: STM32F4 BOOT0, MPU-6500 REGOUT, MT3608 EN
  const icSnap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_f4',
        designator: 'U1',
        partNumber: 'STM32F405RGT6',
        displayName: 'STM32F405RGT6',
        pins: [
          { number: '19', name: 'VDD', net: '+3V3_MCU' },
          { number: '18', name: 'VSS', net: 'GND' },
          { number: '60', name: 'BOOT0', net: '' },
        ],
      },
      {
        uniqueId: 'u_imu',
        designator: 'U2',
        partNumber: 'MPU-6500',
        displayName: 'MPU-6500',
        pins: [
          { number: '8', name: 'VDDIO', net: '+3V3_IMU' },
          { number: '13', name: 'VDD', net: '+3V3_IMU' },
          { number: '10', name: 'REGOUT', net: '' },
          { number: '18', name: 'GND', net: 'GND' },
          { number: '25', name: 'EP', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_bst',
        designator: 'U3',
        partNumber: 'MT3608',
        displayName: 'MT3608',
        pins: [
          { number: '2', name: 'GND', net: 'GND' },
          { number: '4', name: 'EN', net: '' },
          { number: '5', name: 'IN', net: 'VUSB' },
        ],
      },
    ],
  });
  const icRuleIds = new Set(runDeterministicAuditWithCoverage(icSnap).findings.map((f) => f.ruleId));
  assert.ok(icRuleIds.has('DS-STM32F4-BOOT0-FLOAT'));
  assert.ok(icRuleIds.has('DS-MPU6500-REGOUT-OPEN'));
  assert.ok(icRuleIds.has('DS-MT3608-EN-FLOAT'));
});

test('P2-3: DS-INTERNAL-LDO-EXTERNAL-LOAD catches BQ25622.REGN/CH340(5V).V3/STM32F4.VCAP feeding external ICs without FP in 3.3V mode', () => {
  // 1. BQ25622.REGN feeding external XC6206.Vin (EXT01-ERR-03) -> MUST trigger
  const regnSnap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_chg',
        designator: 'U6',
        partNumber: 'BQ25622ERYKR',
        displayName: 'BQ25622ERYKR',
        lcscId: 'C17702457',
        pins: [
          { number: '2', name: 'REGN', net: 'REGN' },
          { number: '4', name: 'ILIM', net: 'ILIM_R' },
          { number: '6', name: 'TS', net: 'TS_DIV' },
          { number: '9', name: 'SYS', net: 'SYS' },
          { number: '15', name: 'GND', net: 'GND' },
          { number: '18', name: 'VBUS', net: 'VBUS' },
        ],
      },
      {
        uniqueId: 'u_ldo',
        designator: 'U2',
        partNumber: 'XC6206P332MR-G',
        displayName: 'XC6206P332MR-G',
        lcscId: 'C5446',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'Vout', net: 'VDD' },
          { number: '3', name: 'Vin', net: 'REGN' },
        ],
      },
    ],
  });
  const regnFindings = runDeterministicAuditWithCoverage(regnSnap).findings;
  const regnHit = regnFindings.find((f) => f.ruleId === 'DS-INTERNAL-LDO-EXTERNAL-LOAD');
  assert.ok(regnHit, 'BQ25622.REGN supplying XC6206.Vin must trigger DS-INTERNAL-LDO-EXTERNAL-LOAD');
  assert.equal(regnHit.severity, 'high');
  assert.deepEqual(regnHit.designators, ['U6', 'U2']);

  // 2. Clean BQ25622.REGN driving only decoupling cap + XC6206 fed from SYS -> ZERO FP
  const cleanRegnSnap = makeBaseSnapshot({
    components: [
      regnSnap.components[0],
      {
        uniqueId: 'u_ldo_ok',
        designator: 'U2',
        partNumber: 'XC6206P332MR-G',
        displayName: 'XC6206P332MR-G',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'Vout', net: '+3V3' },
          { number: '3', name: 'Vin', net: 'SYS' },
        ],
      },
      {
        uniqueId: 'c_regn',
        designator: 'C4',
        partNumber: 'CL10A475KP8NNNC',
        displayName: '4.7uF 10V',
        value: '4.7uF',
        ratedVoltage: '10V',
        pins: [
          { number: '1', name: '1', net: 'REGN' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  assert.ok(
    !runDeterministicAuditWithCoverage(cleanRegnSnap).findings.some((f) => f.ruleId === 'DS-INTERNAL-LDO-EXTERNAL-LOAD'),
    'REGN with only decoupling cap must not trigger DS-INTERNAL-LDO-EXTERNAL-LOAD',
  );

  // 3. CH340C in native 3.3V mode (VCC=+3V3, V3=+3V3 shared with STM32 VDD=+3V3) -> ZERO FP!
  const ch340_3v3Snap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_ch',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '4', name: 'V3', net: '+3V3' },
          { number: '16', name: 'VCC', net: '+3V3' },
        ],
      },
      {
        uniqueId: 'u_mcu',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '24', name: 'VDD', net: '+3V3' },
          { number: '23', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: 'BOOT0' },
        ],
      },
    ],
  });
  assert.ok(
    !runDeterministicAuditWithCoverage(ch340_3v3Snap).findings.some((f) => f.ruleId === 'DS-INTERNAL-LDO-EXTERNAL-LOAD'),
    'CH340C powered by 3.3V sharing +3V3 rail with MCU must not trigger DS-INTERNAL-LDO-EXTERNAL-LOAD',
  );

  // 4. CH340C in 5V mode feeding STM32 VDD directly from V3 -> MUST trigger!
  const ch340_5vBadSnap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_ch_5v',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '4', name: 'V3', net: 'CH_V3' },
          { number: '16', name: 'VCC', net: '+5V' },
        ],
      },
      {
        uniqueId: 'u_mcu_bad',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '24', name: 'VDD', net: 'CH_V3' },
          { number: '23', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: 'BOOT0' },
        ],
      },
    ],
  });
  assert.ok(
    runDeterministicAuditWithCoverage(ch340_5vBadSnap).findings.some((f) => f.ruleId === 'DS-INTERNAL-LDO-EXTERNAL-LOAD'),
    'CH340C in 5V mode powering STM32 VDD from internal V3 pin must trigger DS-INTERNAL-LDO-EXTERNAL-LOAD',
  );
});

test('P2-3: DS-PIN-CAP-LOAD-EXCEEDED & DS-VREG-CAP-DIELECTRIC-ESR catch F280039C DAC overload and tantalum VREG cap without MLCC FP', () => {
  const dspSnap = makeBaseSnapshot({
    components: [
      {
        uniqueId: 'u_dsp',
        designator: 'U1',
        partNumber: 'F280039CSPMR',
        displayName: 'F280039CSPMR',
        lcscId: 'C20345419',
        pins: [
          { number: '4', name: 'VDD', net: 'VDD' },
          { number: '27', name: 'VDD', net: 'VDD' },
          { number: '44', name: 'VDD', net: 'VDD' },
          { number: '59', name: 'VDD', net: 'VDD' },
          { number: '28', name: 'VDDIO', net: 'D3V3' },
          { number: '15', name: 'A0-B15-C15-DACA_OUT', net: 'A0-B15-C15-DACA_OUT' },
          { number: '14', name: 'A1-B7-DACB_OUT', net: 'A1-B7-DACB_OUT' },
        ],
      },
      {
        uniqueId: 'c_dac_a',
        designator: 'C29',
        partNumber: 'CAP_0603',
        displayName: 'CAP_0603',
        value: '1nF',
        pins: [
          { number: '1', name: '1', net: 'AGND' },
          { number: '2', name: '2', net: 'A0-B15-C15-DACA_OUT' },
        ],
      },
      {
        uniqueId: 'c_dac_b_ok',
        designator: 'C30',
        partNumber: 'CAP_0603',
        displayName: 'CAP_0603',
        value: '47pF',
        pins: [
          { number: '1', name: '1', net: 'AGND' },
          { number: '2', name: '2', net: 'A1-B7-DACB_OUT' },
        ],
      },
      {
        uniqueId: 'c_tant',
        designator: 'C16',
        partNumber: 'TAJA106K016RNJ',
        displayName: 'TAJA106K016RNJ (10uF ±10% 16V)',
        value: '10uF',
        footprint: 'CASE-A-3216-18(mm)',
        description: '容值:10uF;精度:±10%;额定电压:16V;等效串联电阻(ESR):3Ω@100kHz;',
        pins: [
          { number: '1', name: '1', net: 'VDD' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  const findings = runDeterministicAuditWithCoverage(dspSnap).findings;
  const dacFindings = findings.filter((f) => f.ruleId === 'DS-PIN-CAP-LOAD-EXCEEDED');
  assert.equal(dacFindings.length, 1, '1nF on DACA_OUT must flag while 47pF on DACB_OUT must pass');
  assert.deepEqual(dacFindings[0].designators, ['U1', 'C29']);

  const esrFindings = findings.filter((f) => f.ruleId === 'DS-VREG-CAP-DIELECTRIC-ESR');
  assert.equal(esrFindings.length, 1, '4 VDD pins sharing VDD rail with C16 tantalum must emit exactly 1 deduplicated finding');
  assert.deepEqual(esrFindings[0].designators, ['U1', 'C16']);

  // Replacing C16 with an X7R MLCC ceramic cap must yield zero DS-VREG-CAP-DIELECTRIC-ESR findings
  const mlccSnap = makeBaseSnapshot({
    components: [
      dspSnap.components[0],
      {
        uniqueId: 'c_mlcc',
        designator: 'C16',
        partNumber: 'CL21A106KAYNNNE',
        displayName: 'CL21A106KAYNNNE (10uF ±10% 25V X5R MLCC)',
        value: '10uF',
        footprint: '0805',
        pins: [
          { number: '1', name: '1', net: 'VDD' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  assert.ok(
    !runDeterministicAuditWithCoverage(mlccSnap).findings.some((f) => f.ruleId === 'DS-VREG-CAP-DIELECTRIC-ESR'),
    'low-ESR MLCC ceramic capacitor on VDD must not trigger DS-VREG-CAP-DIELECTRIC-ESR',
  );
});

test('P2-3: collector reads LCEDA Pro Voltage Rating attribute and project datasheet validator enforces new pinRule types', async () => {
  const { readFileSync } = await import('node:fs');
  const { validateProjectDatasheetProfile } = await import('../src/datasheet/specs.ts');
  const collectorSrc = readFileSync(new URL('../src/collector/lcedaCollector.ts', import.meta.url), 'utf8');
  assert.match(collectorSrc, /props\['Voltage Rating'\]/, 'lcedaCollector netlist path must read props["Voltage Rating"]');
  assert.match(collectorSrc, /other\['Voltage Rating'\]/, 'lcedaCollector fallback path must read other["Voltage Rating"]');

  const badCapLoad = validateProjectDatasheetProfile({
    profileId: 'TEST-BAD-CAP',
    partNumberRegex: '^TESTIC',
    summary: 'test',
    pinRules: [
      {
        pinNameRegex: '^DAC_OUT$',
        maxCapacitiveLoadPf: -10,
        severity: 'medium',
        ruleCode: 'DS-TEST-DAC',
        sectionRef: 'Test §1',
        title: 't',
        requirement: 'r',
        suggestion: 's',
      },
    ],
  });
  assert.equal(badCapLoad.ok, false);

  const badBool = validateProjectDatasheetProfile({
    profileId: 'TEST-BAD-BOOL',
    partNumberRegex: '^TESTIC',
    summary: 'test',
    pinRules: [
      {
        pinNameRegex: '^REGN$',
        forbidExternalIcSupply: 'yes',
        severity: 'high',
        ruleCode: 'DS-TEST-REGN',
        sectionRef: 'Test §1',
        title: 't',
        requirement: 'r',
        suggestion: 's',
      },
    ],
  });
  assert.equal(badBool.ok, false);
});
