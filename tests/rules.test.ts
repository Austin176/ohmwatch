import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';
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
