// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeI2cPullupBounds,
  computeLedSeriesResistor,
  inferUsbCRole,
  parseSupplySpec,
  runDeterministicAudit,
} from '../src/analyzer/rules.ts';
import { buildInvokeArgs } from '../src/cli/lceda.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function makeBaseSnapshot(): ProjectSnapshot {
  return {
    projectName: 'Synthetic_Test_Board',
    capturedAt: '2026-12-04T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}

test('Case 1 rules: Type-C CC pull-down, cap voltage derating, LED missing current limiter, SMT extended part', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      uniqueId: 'gge1',
      designator: 'USBC1',
      partNumber: 'TYPE-C-31-M-12',
      displayName: 'TYPE-C-31-M-12',
      pins: [
        { number: 'A5', name: 'CC1', net: '' },
        { number: 'B5', name: 'CC2', net: '' },
        { number: 'A4', name: 'VBUS', net: 'VBUS' },
      ],
    },
    {
      uniqueId: 'gge2',
      designator: 'C1',
      partNumber: 'CL10A106MQ8NNNC',
      displayName: '10uF 6.3V 0603',
      ratedVoltage: '6.3V',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: 'VBUS' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'gge3',
      designator: 'LED1',
      partNumber: 'KT-0805Y',
      displayName: 'LED Yellow 0805',
      pins: [
        { number: '1', name: 'A', net: 'VBUS' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
  ];
  snap.nets = [
    {
      name: 'VBUS',
      pins: [
        { uniqueId: 'gge1', designator: 'USBC1', pinNumber: 'A4', pinName: 'VBUS' },
        { uniqueId: 'gge2', designator: 'C1', pinNumber: '1', pinName: '1' },
        { uniqueId: 'gge3', designator: 'LED1', pinNumber: '1', pinName: 'A' },
      ],
    },
    {
      name: 'GND',
      pins: [
        { uniqueId: 'gge2', designator: 'C1', pinNumber: '2', pinName: '2' },
        { uniqueId: 'gge3', designator: 'LED1', pinNumber: '2', pinName: 'K' },
      ],
    },
  ];

  const ids = runDeterministicAudit(snap).map((f) => f.ruleId);
  assert.ok(ids.includes('PROTO-USBC-CC-PULLDOWN'));
  assert.ok(ids.includes('DERATE-CAP-VOLTAGE'));
  assert.ok(ids.includes('ELEC-LED-CURRENT-LIMIT'));
  assert.ok(ids.includes('DFM-JLCPCB-SMT-EXTENDED'));
});

test('Case 2 regression: multiple unannotated U? ICs do not collide on cross-voltage-domain check', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      uniqueId: 'gge_u_3v3',
      designator: 'U?',
      partNumber: 'ESP32-S3',
      displayName: 'ESP32-S3 MCU',
      supplyVoltage: '3.0V~3.6V',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'GND', net: '' }, // floating GND
        { number: '3', name: 'TXD', net: 'UART_TX' },
        { number: '4', name: 'SDA', net: 'I2C_SDA' },
        { number: '5', name: 'SCL', net: 'I2C_SCL' },
      ],
    },
    {
      uniqueId: 'gge_u_5v',
      designator: 'U?',
      partNumber: 'ATMEGA328P',
      displayName: '5V AVR MCU',
      supplyVoltage: '4.5V~5.5V',
      pins: [
        { number: '1', name: 'VCC', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'RXD', net: 'UART_TX' },
        { number: '4', name: 'SDA', net: 'I2C_SDA' },
        { number: '5', name: 'SCL', net: 'I2C_SCL' },
      ],
    },
    {
      uniqueId: 'gge_u_over',
      designator: 'U3',
      partNumber: 'STM32F103',
      displayName: 'STM32 3.3V MCU',
      supplyVoltage: '2.0V~3.6V',
      pins: [
        { number: '1', name: 'VDD', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'PA0', net: 'ADC_5V_SENSE' },
        { number: '4', name: 'PA1', net: 'SIG2' },
        { number: '5', name: 'PA2', net: 'SIG3' },
      ],
    },
  ];
  snap.nets = [
    { name: '3V3', pins: [{ uniqueId: 'gge_u_3v3', designator: 'U?', pinNumber: '1', pinName: 'VDD' }] },
    {
      name: '5V',
      pins: [
        { uniqueId: 'gge_u_5v', designator: 'U?', pinNumber: '1', pinName: 'VCC' },
        { uniqueId: 'gge_u_over', designator: 'U3', pinNumber: '1', pinName: 'VDD' },
      ],
    },
    {
      name: 'UART_TX',
      pins: [
        { uniqueId: 'gge_u_3v3', designator: 'U?', pinNumber: '3', pinName: 'TXD' },
        { uniqueId: 'gge_u_5v', designator: 'U?', pinNumber: '3', pinName: 'RXD' },
      ],
    },
    {
      name: 'I2C_SDA',
      pins: [
        { uniqueId: 'gge_u_3v3', designator: 'U?', pinNumber: '4', pinName: 'SDA' },
        { uniqueId: 'gge_u_5v', designator: 'U?', pinNumber: '4', pinName: 'SDA' },
      ],
    },
    {
      name: 'I2C_SCL',
      pins: [
        { uniqueId: 'gge_u_3v3', designator: 'U?', pinNumber: '5', pinName: 'SCL' },
        { uniqueId: 'gge_u_5v', designator: 'U?', pinNumber: '5', pinName: 'SCL' },
      ],
    },
  ];

  const findings = runDeterministicAudit(snap);
  const ids = findings.map((f) => f.ruleId);
  assert.ok(ids.includes('ELEC-POWER-VOLTAGE-RANGE'));
  assert.ok(ids.includes('ELEC-CROSS-VOLTAGE-DOMAIN'));
  assert.ok(ids.includes('PROTO-I2C-MISSING-PULLUP'));
  assert.ok(ids.includes('ELEC-IC-UNCONNECTED-POWER'));
});

test('Case 3 regression: sense signal net and encoded cap MPN do not cause false positives; DRC schemas surface', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      uniqueId: 'gge_cap_50v',
      designator: 'C10',
      partNumber: '0603B104K500CT',
      displayName: '100nF X7R 0603',
      // No ratedVoltage field; '500' in MPN must NOT be misparsed as 5V or 500V, and ADC_5V_SENSE must NOT be treated as 5V rail
      pins: [
        { number: '1', name: '1', net: 'ADC_5V_SENSE' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'gge_iso',
      designator: 'R?',
      partNumber: '0805W8F1002T5E',
      displayName: '10k 0805',
      pins: [
        { number: '1', name: '1', net: '' },
        { number: '2', name: '2', net: '' },
      ],
    },
  ];
  snap.nets = [
    { name: 'ADC_5V_SENSE', pins: [{ uniqueId: 'gge_cap_50v', designator: 'C10', pinNumber: '1', pinName: '1' }] },
    { name: 'GND', pins: [{ uniqueId: 'gge_cap_50v', designator: 'C10', pinNumber: '2', pinName: '2' }] },
  ];
  snap.schDrcItems = [{ type: 'error', rule: 'OUT-OUT', net: 'DRV_OUT', primitiveCount: 2 }];
  snap.pcbDrcState = 'failed';
  snap.pcbDrcItems = [
    {
      ruleName: 'BoardOutlineClearance',
      errorType: 'TrackToOutline',
      explanation: 'Track too close to board edge (0.15mm < 0.3mm)',
      obj1: 'Track#12',
    },
  ];

  const ids = runDeterministicAudit(snap).map((f) => f.ruleId);
  assert.ok(!ids.includes('DERATE-CAP-VOLTAGE'), 'must not false-positive on ADC_5V_SENSE or 500CT MPN');
  assert.ok(ids.includes('ELEC-ISOLATED-COMPONENT'));
  assert.ok(ids.includes('DFM-UNANNOTATED-DESIGNATOR'));
  assert.ok(ids.includes('ELEC-SCH-DRC-ERROR'));
  assert.ok(ids.includes('DFM-PCB-DRC-VIOLATION'));
});

test('D-01 ~ D-08: explicit electrical constraints, role/domain checks, cap polarity/diff, EP review, thermal assumptions, and advice-only policy', () => {
  // D-05: NXP UM10204 I2C pull-up bounds & missing-parameter refusal (never fallback to 3.3V)
  const incompleteI2c = computeI2cPullupBounds({ vPullup: undefined, mode: 'fast' });
  assert.equal(incompleteI2c.status, 'INCOMPLETE_PARAMS');

  const validI2c = computeI2cPullupBounds({ vPullup: 3.3, mode: 'fast', cbPf: 100 });
  assert.equal(validI2c.status, 'OK');
  // Rp_min = (3.3 - 0.4) / 0.003 = 966.67 ohm; Rp_max = 300e-9 / (0.8473 * 100e-12) = 3540.66 ohm
  assert.ok(validI2c.rpMinOhm! > 960 && validI2c.rpMinOhm! < 970);
  assert.ok(validI2c.rpMaxOhm! > 3535 && validI2c.rpMaxOhm! < 3545);

  // Heavy bus capacitance causing Rp_min > Rp_max conflict
  const conflictI2c = computeI2cPullupBounds({ vPullup: 5.0, mode: 'fast', cbPf: 450 });
  assert.equal(conflictI2c.status, 'CONFLICT');

  // D-07: LED DC resistor model requires known Vdrive, Vf, I
  assert.equal(computeLedSeriesResistor({ vDrive: 5, vfMin: 2.0, vfMax: 2.2 }).status, 'INCOMPLETE_PARAMS');
  const ledOk = computeLedSeriesResistor({ vDrive: 5, vfMin: 2.0, vfMax: 2.2, targetCurrentMa: 5 });
  assert.equal(ledOk.status, 'OK');
  assert.ok(ledOk.nominalOhm! >= 550 && ledOk.nominalOhm! <= 600);

  // D-04, D-06, D-07, D-08 full snapshot checks
  const snap = makeBaseSnapshot();
  snap.components = [
    // D-04: Type-C with ambiguous/unknown role (no VBUS sink load, CC tied to mysterious net)
    {
      uniqueId: 'usbc_unk',
      designator: 'USB1',
      partNumber: 'TYPE-C-16P',
      displayName: 'TYPE-C-16P',
      pins: [
        { number: 'A5', name: 'CC1', net: '' },
        { number: 'B5', name: 'CC2', net: '' },
        { number: 'A4', name: 'VBUS', net: 'USB_PORT_PWR' },
      ],
    },
    // D-06: Polarized capacitor with reversed polarity (anode at GND=0V, cathode at 5V)
    {
      uniqueId: 'cap_rev',
      designator: 'C_POL1',
      partNumber: 'TAJA106K016RNJ',
      displayName: '10uF 16V Tantalum',
      ratedVoltage: '16V',
      pins: [
        { number: '1', name: '+', net: 'GND' },
        { number: '2', name: '-', net: '5V' },
      ],
    },
    // D-06: Capacitor with one known high rail (24V) and one unknown non-GND net -> REVIEW_REQUIRED, not silently passed
    {
      uniqueId: 'cap_unk',
      designator: 'C_UNK1',
      partNumber: 'CL10B104KB8NNNC',
      displayName: '100nF 16V',
      ratedVoltage: '16V',
      pins: [
        { number: '1', name: '1', net: '24V' },
        { number: '2', name: '2', net: 'SW_BOOT_NODE' },
      ],
    },
    // D-07: Unknown IC with floating EP pad -> must NOT assume EP=GND, must emit REVIEW_REQUIRED
    {
      uniqueId: 'ic_ep_unk',
      designator: 'U_EP1',
      partNumber: 'MYSTERY_BUCK_QFN',
      displayName: 'MYSTERY_BUCK_QFN',
      supplyVoltage: '4.5V~18V',
      pins: [
        { number: '1', name: 'VIN', net: '12V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SW', net: 'SW_NODE' },
        { number: '4', name: 'FB', net: 'FB_NODE' },
        { number: '9', name: 'EP', net: '' },
      ],
    },
    // D-08: LDO high dropout -> thermal finding must explicitly state assumed current, never claim measured overheating
    {
      uniqueId: 'ldo_1',
      designator: 'U_LDO1',
      partNumber: 'AMS1117-3.3',
      displayName: 'AMS1117-3.3',
      lcscId: 'C6186',
      pins: [
        { number: '1', name: 'GND', net: 'GND' },
        { number: '2', name: 'VOUT', net: '3V3' },
        { number: '3', name: 'VIN', net: '12V' },
      ],
    },
  ];
  snap.pcbDrcState = 'failed';
  snap.pcbDrcItems = [
    { ruleName: 'Clearance', errorType: 'Safe Spacing', explanation: 'Track spacing violation', obj1: 'Track#1' },
  ];

  assert.equal(inferUsbCRole(snap.components[0], snap), 'unknown');

  const findings = runDeterministicAudit(snap);
  const byRule = new Map(findings.map((f) => [f.ruleId, f]));

  // D-04: Unknown Type-C role is REVIEW_REQUIRED and autoFixable=false
  const usbcFinding = byRule.get('PROTO-USBC-CC-PULLDOWN');
  assert.ok(usbcFinding);
  assert.equal(usbcFinding.reviewStatus, 'REVIEW_REQUIRED');
  assert.equal(usbcFinding.autoFixable, false);

  // D-06: Polarized cap reverse bias caught & unknown potential flagged for review
  assert.ok(byRule.has('ELEC-CAP-POLARITY-REVERSED'));
  const capUnk = byRule.get('DERATE-CAP-UNKNOWN-POTENTIAL');
  assert.ok(capUnk);
  assert.equal(capUnk.reviewStatus, 'REVIEW_REQUIRED');

  // D-07: Unknown IC floating EP emits ELEC-EP-CONNECTION-REVIEW (never assumes GND)
  const epFinding = byRule.get('ELEC-EP-CONNECTION-REVIEW');
  assert.ok(epFinding);
  assert.equal(epFinding.reviewStatus, 'REVIEW_REQUIRED');
  assert.equal(epFinding.autoFixable, false);

  // D-08: Thermal message states assumed load current explicitly & PCB DRC is advice-only (autoFixable=false)
  const thermal = byRule.get('DS-LDO-THERMAL-DISSIPATION');
  assert.ok(thermal);
  assert.match(thermal.evidence, /假设|assumed/i);
  assert.doesNotMatch(thermal.evidence, /实测/);

  const pcbFinding = byRule.get('DFM-PCB-DRC-VIOLATION');
  assert.ok(pcbFinding);
  assert.equal(pcbFinding.autoFixable, false, 'PCB DRC violations must be advice-only in V0.6.1');

  // Global policy check: ONLY DFM-UNANNOTATED-DESIGNATOR may be autoFixable
  for (const f of findings) {
    if (f.ruleId !== 'DFM-UNANNOTATED-DESIGNATOR') {
      assert.equal(f.autoFixable, false, `${f.ruleId} must have autoFixable=false in V0.6.1`);
    }
  }
});

test('Review fixes P1-1, P1-3, P1-4: unknown power net coverage notice, custom project datasheets/*.json loading, and invoke --timeout passthrough', () => {
  // P1-4 & P1-55 & P2-19: invokeCode passes --timeout (budget < Node timeout) and supports --code-file
  const invokeArgs = buildInvokeArgs('sess-1', 'return 1;', 90_000);
  const tIdx = invokeArgs.indexOf('--timeout');
  assert.notEqual(tIdx, -1, 'lceda-pro invoke must receive --timeout flag');
  assert.equal(invokeArgs[tIdx + 1], '85000');
  const fileArgs = buildInvokeArgs('sess-1', '', 90_000, { codeFile: 'C:\\tmp\\a.js' });
  assert.ok(fileArgs.includes('--code-file') && !fileArgs.includes('--code'));

  // P1-1 & P1-3: Unknown voltage power net (V_SYS) surfaces coverage notice & custom datasheets/*.json loads
  const tmpProj = mkdtempSync(join(tmpdir(), 'ohmwatch-ds-custom-'));
  try {
    mkdirSync(join(tmpProj, 'datasheets'), { recursive: true });
    writeFileSync(
      join(tmpProj, 'datasheets', 'custom-ic.json'),
      JSON.stringify([
        {
          profileId: 'CUSTOM-TEST-IC',
          partNumberRegex: '^CUSTOM_DRV88',
          summary: 'Custom driver test profile',
          pinRules: [
            {
              pinNameRegex: '^NSLEEP$',
              mustNotFloat: true,
              severity: 'high',
              ruleCode: 'DS-CUSTOM-NSLEEP-FLOAT',
              sectionRef: 'Custom Datasheet §Pin Table',
              title: '自定义手册规则：NSLEEP 引脚悬空',
              requirement: 'NSLEEP 悬空将导致驱动处于休眠态。',
              suggestion: '上拉至逻辑电源或接 MCU GPIO。',
            },
          ],
        },
      ]),
      'utf-8',
    );

    const snap = makeBaseSnapshot();
    snap.components = [
      {
        uniqueId: 'u_cust',
        designator: 'U10',
        partNumber: 'CUSTOM_DRV8833',
        displayName: 'CUSTOM_DRV8833',
        supplyVoltage: '2.7V~10.8V',
        pins: [
          { number: '1', name: 'VCC', net: 'V_SYS' }, // No voltage digit -> unknown voltage net
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'NSLEEP', net: '' }, // Should trigger custom datasheet rule
        ],
      },
    ];

    const findings = runDeterministicAudit(snap, { projectRootDir: tmpProj });
    const coverageNotice = findings.find((f) => f.ruleId === 'ELEC-POWER-COVERAGE-NOTICE');
    assert.ok(coverageNotice, 'unknown voltage power net V_SYS must emit coverage notice');
    assert.ok(coverageNotice.nets.includes('V_SYS'));
    assert.equal(coverageNotice.reviewStatus, 'REVIEW_REQUIRED');

    const customDs = findings.find((f) => f.ruleId === 'DS-CUSTOM-NSLEEP-FLOAT');
    assert.ok(customDs, 'custom project datasheets/*.json rule must be loaded and evaluated');
  } finally {
    rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('Review Round 2 probes P0-12 ~ P1-16: connectors, GPIO LED drive, resistor arrays, multi-rail ICs, and supply spec formats', () => {
  // P1-16: space-separated discrete rails & tolerance syntax
  assert.deepEqual(parseSupplySpec('3.3V 5V'), {
    kind: 'discreteRails',
    values: [3.3, 5],
    source: 'component_attribute',
  });
  assert.deepEqual(parseSupplySpec('5V ±5%'), {
    kind: 'operatingRange',
    min: 4.75,
    max: 5.25,
    source: 'component_attribute',
  });

  const snap = makeBaseSnapshot();
  snap.components = [
    // Probe A & F (P0-12): 6-pin JST XH-6A connector with floating VCC & 5V pin sharing signal with 3.3V MCU -> MUST NOT be treated as IC
    {
      uniqueId: 'conn_j1',
      designator: 'J1',
      partNumber: 'XH-6A',
      displayName: 'XH-6A',
      pins: [
        { number: '1', name: 'VCC', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SIG', net: 'SIG_CONN' },
        { number: '4', name: 'VDD', net: '' },
        { number: '5', name: 'D1', net: '' },
        { number: '6', name: 'D2', net: '' },
      ],
    },
    // Probe D (P1-15): Multi-rail USB-UART IC (VBUS 5V + VDD 3V3) talking to 3.3V MCU -> MUST NOT false-positive cross-voltage-domain
    {
      uniqueId: 'ic_uart',
      designator: 'U1',
      partNumber: 'CP2102N',
      displayName: 'CP2102N',
      pins: [
        { number: '1', name: 'VBUS', net: '5V' },
        { number: '2', name: 'VDD', net: '3V3' },
        { number: '3', name: 'GND', net: 'GND' },
        { number: '4', name: 'TX', net: 'UART_TX' },
        { number: '5', name: 'RX', net: 'SIG_CONN' },
      ],
    },
    {
      uniqueId: 'ic_mcu',
      designator: 'U2',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'RX', net: 'UART_TX' },
        { number: '4', name: 'PA5', net: 'PA5_GPIO' },
        { number: '5', name: 'SDA', net: 'I2C_SDA' },
        { number: '44', name: 'BOOT0', net: 'GND' },
      ],
    },
    // Probe B (P0-13): LED driven directly by 3V3 and PA5_GPIO without series resistor -> MUST be caught
    {
      uniqueId: 'led_gpio',
      designator: 'LED1',
      partNumber: 'KT-0603G',
      displayName: 'LED Green 0603',
      pins: [
        { number: '1', name: 'A', net: '3V3' },
        { number: '2', name: 'K', net: 'PA5_GPIO' },
      ],
    },
    // Probe I (P1-14): Resistor array RN1 pulling I2C_SDA up to 3V3 -> MUST be recognized as pull-up
    {
      uniqueId: 'rn_pullup',
      designator: 'RN1',
      partNumber: 'YC164-JR-074K7',
      displayName: '4x4.7k',
      pins: [
        { number: '1', name: '1', net: 'I2C_SDA' },
        { number: '2', name: '2', net: '3V3' },
      ],
    },
  ];
  snap.nets = [
    {
      name: 'SIG_CONN',
      pins: [
        { uniqueId: 'conn_j1', designator: 'J1', pinNumber: '3', pinName: 'SIG' },
        { uniqueId: 'ic_uart', designator: 'U1', pinNumber: '5', pinName: 'RX' },
      ],
    },
    {
      name: 'UART_TX',
      pins: [
        { uniqueId: 'ic_uart', designator: 'U1', pinNumber: '4', pinName: 'TX' },
        { uniqueId: 'ic_mcu', designator: 'U2', pinNumber: '3', pinName: 'RX' },
      ],
    },
    {
      name: 'I2C_SDA',
      pins: [
        { uniqueId: 'ic_mcu', designator: 'U2', pinNumber: '5', pinName: 'SDA' },
        { uniqueId: 'rn_pullup', designator: 'RN1', pinNumber: '1', pinName: '1' },
      ],
    },
    {
      name: 'PA5_GPIO',
      pins: [
        { uniqueId: 'ic_mcu', designator: 'U2', pinNumber: '4', pinName: 'PA5' },
        { uniqueId: 'led_gpio', designator: 'LED1', pinNumber: '2', pinName: 'K' },
      ],
    },
  ];

  const findings = runDeterministicAudit(snap);
  assert.ok(
    !findings.some((f) => f.ruleId === 'ELEC-IC-UNCONNECTED-POWER' && f.designators.includes('J1')),
    'P0-12: connector J1 must not trigger ELEC-IC-UNCONNECTED-POWER',
  );
  assert.ok(
    !findings.some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN'),
    'P0-12 & P1-15: neither connector J1 nor multi-rail IC U1(5V+3V3) talking to U2(3V3) should trigger cross-voltage-domain',
  );
  assert.ok(
    findings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT' && f.designators.includes('LED1')),
    'P0-13: LED directly between 3V3 and MCU GPIO without series resistor must be flagged',
  );
  assert.ok(
    !findings.some((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP'),
    'P1-14: resistor array RN1 must be recognized as valid I2C pull-up',
  );

  // P2-52: Cross-voltage-domain still triggers when net.pins[] omits uniqueId (designator fallback)
  const snapNoUid = makeBaseSnapshot();
  snapNoUid.components = [
    {
      uniqueId: 'u_5v_only',
      designator: 'U1',
      partNumber: 'ATMEGA328P',
      displayName: 'ATMEGA328P',
      pins: [
        { number: '1', name: 'VCC', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'TX', net: 'BUS_TX' },
      ],
    },
    {
      uniqueId: 'u_3v3_only',
      designator: 'U2',
      partNumber: 'STM32F103',
      displayName: 'STM32F103',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'RX', net: 'BUS_TX' },
        { number: '44', name: 'BOOT0', net: 'GND' },
      ],
    },
  ];
  snapNoUid.nets = [
    {
      name: 'BUS_TX',
      pins: [
        { uniqueId: '', designator: 'U1', pinNumber: '3', pinName: 'TX' },
        { uniqueId: '', designator: 'U2', pinNumber: '3', pinName: 'RX' },
      ],
    },
  ];
  assert.ok(
    runDeterministicAudit(snapNoUid).some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN'),
    'P2-52: cross-voltage-domain must fall back to designator when net.pins[].uniqueId is missing',
  );
});
