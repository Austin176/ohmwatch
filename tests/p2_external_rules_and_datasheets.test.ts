import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isPositivePowerRailNet,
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
