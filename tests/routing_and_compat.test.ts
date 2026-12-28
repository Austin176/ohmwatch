// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { isGroundNet, isPositivePowerRailNet, parseVoltageFromNetName } from '../src/analyzer/netParsers.ts';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { isZipArchivePath, MAX_EPRO_ARCHIVE_BYTES } from '../src/collector/eproImporter.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';
import {
  deriveFamilyPartRegex,
  parseVoltageRangeFromDeviceText,
} from '../src/datasheet/cliDeviceLookup.ts';

test('Ground aliases and numbered signals are not positive rails', () => {
  for (const name of ['0V', 'GNDA', 'GND_ISO', 'ISO_GND', ' iso-gnd ']) {
    assert.equal(isGroundNet(name), true, name);
    assert.equal(parseVoltageFromNetName(name), null, name);
    assert.equal(isPositivePowerRailNet(name), false, name);
  }
  for (const name of ['UART1_5V', 'spi12-3v3', 'I2C2_VBUS', 'GPIO7_1V8', 'ISO_GND_SENSE']) {
    assert.equal(isGroundNet(name), false, name);
    assert.equal(parseVoltageFromNetName(name), null, name);
    assert.equal(isPositivePowerRailNet(name), false, name);
  }
  assert.equal(parseVoltageFromNetName('USB1_5V'), 5);
  assert.equal(isPositivePowerRailNet('USB1_5V'), true);
});

function makeBaseSnapshot(overrides?: Partial<ProjectSnapshot>): ProjectSnapshot {
  return {
    projectName: 'routing-test-board',
    capturedAt: '2026-12-09T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: false,
    schDrcStrictPassed: false,
    schDrcItems: [{ type: 'warn', rule: 'Unconnected Wire', primitiveCount: 1 }],
    pcbDrcState: 'pass',
    pcbDrcItems: [],
    ...overrides,
  };
}

test('Compatibility: expanded power/ground net parsers, zip detection, and 128 MiB cap', () => {
  assert.equal(MAX_EPRO_ARCHIVE_BYTES, 128 * 1024 * 1024);
  assert.equal(isZipArchivePath('my_board.ZIP'), true);
  assert.equal(isZipArchivePath('my_board.epro2'), false);

  assert.equal(parseVoltageFromNetName('V3P3'), 3.3);
  assert.equal(parseVoltageFromNetName('3V3_MCU'), 3.3);
  assert.equal(parseVoltageFromNetName('VBUS_IN'), null);
  assert.equal(parseVoltageFromNetName('1P8V'), 1.8);
  assert.equal(parseVoltageFromNetName('12V_BUS'), 12.0);
  assert.equal(parseVoltageFromNetName('ADC_3V3_SENSE'), null);

  assert.equal(isGroundNet('GND_POWER'), true);
  assert.equal(isGroundNet('AGND1'), true);
  assert.equal(isGroundNet('PGND_MOT'), true);
  assert.equal(isGroundNet('3V3'), false);
});

test('Routing rules: catches narrow long power traces, diff mismatch, JLCPCB upcharge, and SCH dangling/detached labels with zero FP on short fanout', () => {
  const snap = makeBaseSnapshot({
    pcbDrcItems: [
      { ruleName: 'Unrouted Net', errorType: 'ratline', explanation: '未布通飞线', obj1: 'SDA' },
    ],
    pcbRouting: {
      hasRouting: true,
      totalTraceSegments: 12,
      totalVias: 2,
      netTraces: [
        // Short fanout on 3V3 (< 5mm = 197mil) -> MUST NOT trigger false positive
        { net: '3V3', segmentCount: 2, totalLengthMil: 120, minWidthMil: 6, narrowLengthMil: 90, sub8MilLengthMil: 90, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        // Normal 10mil logic power rail -> MUST NOT trigger false positive
        { net: 'VCC_LOGIC', segmentCount: 4, totalLengthMil: 600, minWidthMil: 10, narrowLengthMil: 600, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        // Long narrow power rail on 5V (< 8mil for >= 10mm) -> MUST trigger PCB-POWER-TRACE-TOO-NARROW
        { net: '5V', segmentCount: 5, totalLengthMil: 700, minWidthMil: 6, narrowLengthMil: 500, sub8MilLengthMil: 500, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        // USB differential pair with >= 15mm (~590mil) and > 25% length mismatch
        { net: 'USB_DP', segmentCount: 3, totalLengthMil: 1400, minWidthMil: 6, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        { net: 'USB_DM', segmentCount: 3, totalLengthMil: 700, minWidthMil: 6, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        // Sub-5mil trace -> triggers low JLCPCB process upcharge hint
        { net: 'SPI_CLK', segmentCount: 2, totalLengthMil: 300, minWidthMil: 4.2, narrowLengthMil: 300, sub5MilLengthMil: 120, sub3p5MilLengthMil: 0 },
      ],
      upchargeVias: [{ net: '5V', holeDiameterMil: 9.8, diameterMil: 15.7 }],
      extremeVias: [],
    },
    schRouting: {
      totalWireSegments: 15,
      danglingWireEndpoints: [{ pageIndex: 1, net: 'TXD', x: 100, y: 200 }],
      detachedNetLabels: [{ pageIndex: 1, net: 'I2C_SCL', designator: 'NP1' }],
    },
  });

  const findings = runDeterministicAudit(snap);
  const byRule = new Map(findings.map((f) => [f.ruleId, f]));

  // Power trace rule hits 5V, does NOT hit short fanout 3V3
  const narrow = findings.filter((f) => f.ruleId === 'PCB-POWER-TRACE-TOO-NARROW');
  assert.equal(narrow.length, 1);
  assert.deepEqual(narrow[0].nets, ['5V']);

  assert.equal(byRule.get('PCB-UNROUTED-RATLINE')?.severity, 'high');
  assert.equal(byRule.get('PCB-DIFF-PAIR-LENGTH-MISMATCH')?.severity, 'medium');
  assert.equal(byRule.get('PCB-JLCPCB-PROCESS-UPCHARGE')?.severity, 'low');
  assert.equal(byRule.get('SCH-DETACHED-NET-LABEL')?.severity, 'high');
  assert.equal(byRule.get('SCH-DANGLING-WIRE')?.severity, 'medium');
});

test('Chip library & CLI lookup parser: 44+ builtin ICs and deterministic voltage range extraction', () => {
  assert.ok(BUILTIN_DATASHEET_PROFILES.length >= 44, `expected >= 44 builtin chips, got ${BUILTIN_DATASHEET_PROFILES.length}`);
  assert.deepEqual(parseVoltageRangeFromDeviceText('Input Voltage: 2.7V~5.5V, 2A Buck'), { min: 2.7, max: 5.5 });
  assert.deepEqual(parseVoltageRangeFromDeviceText('4.5V to 28V Synchronous'), { min: 4.5, max: 28 });
  assert.equal(parseVoltageRangeFromDeviceText('No voltage info here'), null);
  assert.equal(deriveFamilyPartRegex('SY8089AAC'), '^SY8089A');
});

test('Crystal load capacitor check: flags passive MHz crystal missing GND load caps and passes when caps exist', () => {
  const missingSnap = makeBaseSnapshot({
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '5', name: 'PD0-OSC_IN', net: 'OSC_IN' },
          { number: '6', name: 'PD1-OSC_OUT', net: 'OSC_OUT' },
        ],
      },
      {
        uniqueId: 'y1',
        designator: 'Y1',
        partNumber: '8MHz',
        displayName: '8MHz Crystal',
        value: '8MHz',
        pins: [
          { number: '1', name: 'XTAL1', net: 'OSC_IN' },
          { number: '2', name: 'XTAL2', net: 'OSC_OUT' },
        ],
      },
    ],
  });
  const hit = runDeterministicAudit(missingSnap).filter((f) => f.ruleId === 'ELEC-XTAL-LOAD-CAP-MISSING');
  assert.equal(hit.length, 1);
  assert.deepEqual(hit[0].nets, ['OSC_IN', 'OSC_OUT']);

  const okSnap = makeBaseSnapshot({
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    components: [
      ...missingSnap.components,
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: '22pF',
        displayName: '22pF',
        value: '22pF',
        pins: [
          { number: '1', name: '1', net: 'OSC_IN' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'c2',
        designator: 'C2',
        partNumber: '22pF',
        displayName: '22pF',
        value: '22pF',
        pins: [
          { number: '1', name: '1', net: 'OSC_OUT' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
  });
  const okHit = runDeterministicAudit(okSnap).filter((f) => f.ruleId === 'ELEC-XTAL-LOAD-CAP-MISSING');
  assert.equal(okHit.length, 0);
});
