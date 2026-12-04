import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function makeBaseSnapshot(): ProjectSnapshot {
  return {
    projectName: 'Synthetic_Test_Board',
    capturedAt: '2026-12-04T00:00:00.000Z',
    components: [],
    nets: [],
    schDrcPassed: true,
    pcbDrcItems: [],
  };
}

test('Case 1 rules: Type-C CC pull-down, cap voltage derating, LED missing current limiter, SMT extended part', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      designator: 'USBC1',
      partNumber: 'TYPE-C-31-M-12',
      displayName: 'TYPE-C-31-M-12',
      pins: [
        { number: 'A5', name: 'CC1', net: '' },
        { number: 'B5', name: 'CC2', net: '' },
        { number: 'A4', name: 'VBUS', net: 'VBUS_5V' },
      ],
    },
    {
      designator: 'C1',
      partNumber: 'CL10A106MQ8NNNC',
      displayName: '10uF 6.3V 0603',
      ratedVoltage: '6.3V',
      partClass: 'Extended Part',
      pins: [
        { number: '1', name: '1', net: 'VBUS_5V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      designator: 'LED1',
      partNumber: 'KT-0805Y',
      displayName: 'LED Yellow 0805',
      pins: [
        { number: '1', name: 'A', net: 'VBUS_5V' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
  ];
  snap.nets = [
    { name: 'VBUS_5V', pins: [{ designator: 'USBC1', pinNumber: 'A4', pinName: 'VBUS' }, { designator: 'C1', pinNumber: '1', pinName: '1' }, { designator: 'LED1', pinNumber: '1', pinName: 'A' }] },
    { name: 'GND', pins: [{ designator: 'C1', pinNumber: '2', pinName: '2' }, { designator: 'LED1', pinNumber: '2', pinName: 'K' }] },
  ];

  const ids = runDeterministicAudit(snap).map((f) => f.ruleId);
  assert.ok(ids.includes('PROTO-USBC-CC-PULLDOWN'));
  assert.ok(ids.includes('DERATE-CAP-VOLTAGE'));
  assert.ok(ids.includes('ELEC-LED-CURRENT-LIMIT'));
  assert.ok(ids.includes('DFM-JLCPCB-SMT-EXTENDED'));
});

test('Case 2 rules: supply voltage out-of-range, cross-voltage-domain IO, missing I2C pull-up, floating IC power', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      designator: 'U1',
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
      designator: 'U2',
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
      designator: 'U3',
      partNumber: 'STM32F103',
      displayName: 'STM32 3.3V MCU',
      supplyVoltage: '2.0V~3.6V',
      pins: [
        { number: '1', name: 'VDD', net: '5V' }, // overvoltage!
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'PA0', net: 'SIG1' },
        { number: '4', name: 'PA1', net: 'SIG2' },
        { number: '5', name: 'PA2', net: 'SIG3' },
      ],
    },
  ];
  snap.nets = [
    { name: '3V3', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
    { name: '5V', pins: [{ designator: 'U2', pinNumber: '1', pinName: 'VCC' }, { designator: 'U3', pinNumber: '1', pinName: 'VDD' }] },
    { name: 'UART_TX', pins: [{ designator: 'U1', pinNumber: '3', pinName: 'TXD' }, { designator: 'U2', pinNumber: '3', pinName: 'RXD' }] },
    { name: 'I2C_SDA', pins: [{ designator: 'U1', pinNumber: '4', pinName: 'SDA' }, { designator: 'U2', pinNumber: '4', pinName: 'SDA' }] },
    { name: 'I2C_SCL', pins: [{ designator: 'U1', pinNumber: '5', pinName: 'SCL' }, { designator: 'U2', pinNumber: '5', pinName: 'SCL' }] },
  ];

  const ids = runDeterministicAudit(snap).map((f) => f.ruleId);
  assert.ok(ids.includes('ELEC-POWER-VOLTAGE-RANGE'));
  assert.ok(ids.includes('ELEC-CROSS-VOLTAGE-DOMAIN'));
  assert.ok(ids.includes('PROTO-I2C-MISSING-PULLUP'));
  assert.ok(ids.includes('ELEC-IC-UNCONNECTED-POWER'));
});

test('Case 3 rules: isolated component, unannotated designator, and PCB DRC violations', () => {
  const snap = makeBaseSnapshot();
  snap.components = [
    {
      designator: 'R?',
      partNumber: '0805W8F1002T5E',
      displayName: '10k 0805',
      pins: [
        { number: '1', name: '1', net: '' },
        { number: '2', name: '2', net: '' },
      ],
    },
  ];
  snap.pcbDrcItems = [{ ruleName: 'BoardOutlineClearance', message: 'Track too close to board edge (0.15mm < 0.3mm)' }];

  const ids = runDeterministicAudit(snap).map((f) => f.ruleId);
  assert.ok(ids.includes('ELEC-ISOLATED-COMPONENT'));
  assert.ok(ids.includes('DFM-UNANNOTATED-DESIGNATOR'));
  assert.ok(ids.includes('DFM-PCB-DRC-VIOLATION'));
});
