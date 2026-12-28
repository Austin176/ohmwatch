// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import {
  BUILTIN_DATASHEET_PROFILES,
  classifyComponentDatasheetCoverage,
  matchDatasheetProfile,
} from '../src/datasheet/specs.ts';
import { applyPolicyWaivers, profileBoardFromSnapshot } from '../src/policy/boardPolicy.ts';

function makeCleanSnapshot(name: string, components: ProjectComponent[]): ProjectSnapshot {
  const netMap = new Map<string, Array<{ uniqueId: string; designator: string; pinNumber: string; pinName: string }>>();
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
    projectName: name,
    projectUuid: `uuid-${name}`,
    capturedAt: new Date().toISOString(),
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    pcbDrcState: 'passed',
    schDrcItems: [],
    pcbDrcItems: [],
    components,
    nets: Array.from(netMap.entries()).map(([netName, pins]) => ({ name: netName, pins })),
  };
}

function assertBoardClean(
  name: string,
  snap: ProjectSnapshot,
  policy?: ReturnType<typeof profileBoardFromSnapshot>['suggestedPolicy'],
  expectedUnknownSupply?: { designator: string; net: string },
): void {
  const { findings, coverage } = runDeterministicAuditWithCoverage(snap, {
    policy,
  });
  const expectedUnknownFindings = expectedUnknownSupply ? findings.filter(f =>
    f.conclusion === 'UNKNOWN' &&
    (f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' || f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN') &&
    f.designators.length === 1 && f.designators[0] === expectedUnknownSupply.designator &&
    f.nets.length === 1 && f.nets[0] === expectedUnknownSupply.net) : [];
  if (expectedUnknownSupply) {
    assert.deepEqual(expectedUnknownFindings.map(f => f.ruleId).sort(), ['ELEC-CROSS-VOLTAGE-DOMAIN', 'ELEC-POWER-VOLTAGE-RANGE']);
  }
  const actionable = findings.filter(f => f.ruleId !== 'ELEC-POWER-COVERAGE-NOTICE' && !expectedUnknownFindings.includes(f));
  assert.equal(
    actionable.length,
    0,
    `${name} expected 0 actionable findings, got: ${JSON.stringify(actionable.map((f) => `${f.ruleId}:${f.title}`))}`,
  );
  const gaps: string[] = [];
  for (let i = 0; i < snap.components.length; i++) {
    const comp = snap.components[i];
    const matched = matchDatasheetProfile(comp, BUILTIN_DATASHEET_PROFILES);
    const pol = classifyComponentDatasheetCoverage({
      comp,
      matchedProfile: matched,
      auditCoverage: coverage,
      index: i,
    });
    if ((pol.requirement === 'REQUIRED' || pol.requirement === 'UNKNOWN') && (!pol.matched || pol.blocking)) {
      gaps.push(`${comp.designator}:${comp.partNumber}(${pol.reasonCode})`);
    }
  }
  assert.deepEqual(gaps, [], `${name} expected 0 coverage gaps, got: ${gaps.join(', ')}`);
}

test('Clean Board 1: STM32F1 + USB-C (5.1k CC) + SY8089 + 8MHz XTAL + I2C + LED + TVS + PPTC + Header', () => {
  const snap = makeCleanSnapshot('board1-stm32-usbc', [
    {
      uniqueId: 'j1',
      designator: 'J1',
      partNumber: 'TYPE-C-16P',
      displayName: 'TYPE-C-16P',
      footprint: 'USB-C-SMD',
      pins: [
        { number: '1', name: 'VBUS', net: 'VBUS' },
        { number: '2', name: 'CC1', net: 'CC1' },
        { number: '3', name: 'CC2', net: 'CC2' },
        { number: '4', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r_cc1',
      designator: 'R1',
      partNumber: '0603WAF5101T5E',
      displayName: '5.1kΩ',
      value: '5.1k',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'CC1' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r_cc2',
      designator: 'R2',
      partNumber: '0603WAF5101T5E',
      displayName: '5.1kΩ',
      value: '5.1k',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'CC2' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'f1',
      designator: 'F1',
      partNumber: 'K1206L050/24AR',
      displayName: 'K1206L050/24AR',
      footprint: 'F1206',
      pins: [
        { number: '1', name: '1', net: 'VBUS' },
        { number: '2', name: '2', net: '+5V' },
      ],
    },
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'SMAJ5.0A',
      displayName: 'SMAJ5.0A',
      footprint: 'SMA_DO-214AC',
      pins: [
        { number: '1', name: 'K', net: '+5V' },
        { number: '2', name: 'A', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'SY8089AAC',
      displayName: 'SY8089AAC',
      footprint: 'SOT-23-5',
      pins: [
        { number: '1', name: 'EN', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'LX', net: 'SW_3V3' },
        { number: '4', name: 'IN', net: '+5V' },
        { number: '5', name: 'FB', net: 'FB_3V3' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      footprint: 'LQFP-48',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'OSC_IN', net: 'OSC_IN' },
        { number: '4', name: 'OSC_OUT', net: 'OSC_OUT' },
        { number: '5', name: 'PB6', net: 'I2C_SCL' },
        { number: '6', name: 'PB7', net: 'I2C_SDA' },
        { number: '7', name: 'PA1', net: 'LED_IO' },
      ],
    },
    {
      uniqueId: 'y1',
      designator: 'Y1',
      partNumber: '8MHz',
      displayName: '8MHz',
      value: '8MHz',
      footprint: 'HC-49S',
      pins: [
        { number: '1', name: '1', net: 'OSC_IN' },
        { number: '2', name: '2', net: 'OSC_OUT' },
      ],
    },
    {
      uniqueId: 'c1',
      designator: 'C1',
      partNumber: '0603B200J500NT',
      displayName: '20pF 50V',
      value: '20pF',
      ratedVoltage: '50V',
      footprint: 'C0603',
      pins: [
        { number: '1', name: '1', net: 'OSC_IN' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'c2',
      designator: 'C2',
      partNumber: '0603B200J500NT',
      displayName: '20pF 50V',
      value: '20pF',
      ratedVoltage: '50V',
      footprint: 'C0603',
      pins: [
        { number: '1', name: '1', net: 'OSC_OUT' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r_scl',
      designator: 'R3',
      partNumber: '4.7k',
      displayName: '4.7kΩ',
      value: '4.7k',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'I2C_SCL' },
      ],
    },
    {
      uniqueId: 'r_sda',
      designator: 'R4',
      partNumber: '4.7k',
      displayName: '4.7kΩ',
      value: '4.7k',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'I2C_SDA' },
      ],
    },
    {
      uniqueId: 'r_led',
      designator: 'R5',
      partNumber: '1k',
      displayName: '1kΩ',
      value: '1k',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'LED_A' },
      ],
    },
    {
      uniqueId: 'led1',
      designator: 'LED1',
      partNumber: 'KT-0603G',
      displayName: '绿色LED Vf:2.0V',
      ratedVoltage: '2.0V',
      footprint: 'LED0603',
      pins: [
        { number: '1', name: 'A', net: 'LED_A' },
        { number: '2', name: 'K', net: 'LED_IO' },
      ],
    },
    {
      uniqueId: 'j2',
      designator: 'J2',
      partNumber: 'PZ254V-11-01P',
      displayName: 'PZ254V-11-01P',
      footprint: 'HDR-M-2.54_1x11',
      pins: Array.from({ length: 11 }, (_, i) => ({ number: String(i + 1), name: String(i + 1), net: `HDR_${i + 1}` })),
    },
  ]);
  assertBoardClean('Board1', snap);
});

test('Clean Board 2: STM32F4 + 3-pin Ceramic Resonator + AT7456E (3V3, EP->GND) + Schottkys + SH1.0 Connectors + Screws', () => {
  const snap = makeCleanSnapshot('board2-f4-fc', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F405RGT6',
      displayName: 'STM32F405RGT6',
      footprint: 'LQFP-64',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'VCAP_1', net: 'VCAP1' },
        { number: '4', name: 'PH0-OSC_IN', net: 'OSC_IN' },
        { number: '5', name: 'PH1-OSC_OUT', net: 'OSC_OUT' },
        { number: '6', name: 'PB13', net: 'SPI2_SCK' },
      ],
    },
    {
      uniqueId: 'c_vcap',
      designator: 'C1',
      partNumber: '2.2uF',
      displayName: '2.2uF 16V X7R',
      value: '2.2uF',
      ratedVoltage: '16V',
      footprint: 'C0603',
      pins: [
        { number: '1', name: '1', net: 'VCAP1' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'x2',
      designator: 'X2',
      partNumber: 'CSTNE8M00G520000R0',
      displayName: 'CSTNE8M00G520000R0',
      value: '8MHz',
      description: '频率:8MHz;内置负载电容:10pF;',
      footprint: 'SMD3213-3P',
      pins: [
        { number: '1', name: 'IN', net: 'OSC_IN' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'OUT', net: 'OSC_OUT' },
      ],
    },
    {
      uniqueId: 'osd',
      designator: 'OSD',
      partNumber: 'AT7456E',
      displayName: 'AT7456E',
      footprint: 'TSSOP-28',
      pins: [
        { number: '1', name: 'DVDD', net: '+3V3' },
        { number: '2', name: 'AVDD', net: '+3V3' },
        { number: '3', name: 'DGND', net: 'GND' },
        { number: '4', name: 'EP', net: 'GND' },
        { number: '5', name: 'SCLK', net: 'SPI2_SCK' },
      ],
    },
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'B5819WS',
      displayName: 'B5819WS',
      description: '正向压降(Vf):550mV@1A;',
      footprint: 'SOD-323',
      pins: [
        { number: '1', name: 'A', net: '+5V' },
        { number: '2', name: 'K', net: '+5V_OUT' },
      ],
    },
    {
      uniqueId: 'led_conn',
      designator: 'LED',
      partNumber: 'ZX-SH1.0-3PWT',
      displayName: 'ZX-SH1.0-3PWT',
      footprint: 'SMD,P=1mm,卧贴',
      pins: [
        { number: '1', name: '1', net: '+5V' },
        { number: '2', name: '2', net: 'GND' },
        { number: '3', name: '3', net: 'LED_STRIP' },
      ],
    },
    {
      uniqueId: 'boot',
      designator: 'BOOT',
      partNumber: 'TS24CA',
      displayName: 'TS24CA 轻触开关',
      footprint: 'SMD',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'BOOT0' },
      ],
    },
    {
      uniqueId: 'scr1',
      designator: 'SCREW1',
      partNumber: 'M4螺丝',
      displayName: 'M4螺丝',
      footprint: '插件',
      pins: [{ number: '1', name: '1', net: '' }],
    },
  ]);
  assertBoardClean('Board2', snap);
});

// B06: these two minimal netlists originally omitted every capacitor.
// Keep the omission as a negative control before testing the populated board.
function verifyInputDecoupling(snap: ProjectSnapshot): ProjectSnapshot {
  const result = runDeterministicAuditWithCoverage(snap);
  const counts = result.coverage.ruleEvaluations!.find(r => r.ruleId === 'DS-LDO-INPUT-CAP-INSUFFICIENT')!.counts;
  assert.equal(counts.FAIL, 1);
  assert.equal(counts.PASS, 0);
  return makeCleanSnapshot(snap.projectName, [...snap.components, {
    uniqueId: 'cin', designator: 'C1', partNumber: '10uF', displayName: '10uF 16V', value: '10uF',
    pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: 'GND' }],
  }]);
}

test('Clean Board 3: ESP32-S3 + TP4056 + AMS1117-3.3 + CH340C + USBLC6-2SC6 + JST Battery + Buttons', () => {
  const snap = makeCleanSnapshot('board3-esp32-charger', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'ESP32-S3-WROOM-1',
      displayName: 'ESP32-S3-WROOM-1',
      footprint: 'SMD',
      pins: [
        { number: '1', name: '3V3', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'EN', net: 'ESP_EN' },
        { number: '4', name: 'TXD0', net: 'UART_TX' },
      ],
    },
    {
      uniqueId: 'r_en',
      designator: 'R1',
      partNumber: '10k',
      displayName: '10k',
      value: '10k',
      footprint: 'R0402',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'ESP_EN' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'AMS1117-3.3',
      displayName: 'AMS1117-3.3',
      footprint: 'SOT-223',
      pins: [
        { number: '1', name: 'GND', net: 'GND' },
        { number: '2', name: 'OUT', net: '+3V3' },
        { number: '3', name: 'IN', net: '+5V' },
      ],
    },
    {
      uniqueId: 'u3',
      designator: 'U3',
      partNumber: 'CH340C',
      displayName: 'CH340C',
      footprint: 'SOP-16',
      pins: [
        { number: '1', name: 'VCC', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'V3', net: '+3V3' },
        { number: '4', name: 'RXD', net: 'UART_TX' },
      ],
    },
    {
      uniqueId: 'd2',
      designator: 'D2',
      partNumber: 'USBLC6-2SC6',
      displayName: 'USBLC6-2SC6',
      footprint: 'SOT-23-6',
      pins: [
        { number: '1', name: 'I/O1', net: 'USB_DM' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'I/O2', net: 'USB_DP' },
        { number: '4', name: 'I/O2', net: 'USB_DP' },
        { number: '5', name: 'VBUS', net: '+5V' },
        { number: '6', name: 'I/O1', net: 'USB_DM' },
      ],
    },
    {
      uniqueId: 'j_bat',
      designator: 'J1',
      partNumber: 'S2B-PH-SM4-TB(LF)(SN)',
      displayName: 'S2B-PH-SM4-TB(LF)(SN)',
      footprint: 'CONN-SMD_2P',
      pins: [
        { number: '1', name: '1', net: 'VBAT' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'key1',
      designator: 'KEY1',
      partNumber: 'TS665CJ',
      displayName: 'TS665CJ 按键',
      footprint: '插件',
      pins: [
        { number: '1', name: '1', net: 'ESP_EN' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  assertBoardClean('Board3', verifyInputDecoupling(snap));
});

test('Clean Board 4: ESP-12F Module + AMS1117-3.3 + SG90 Servos + Slide Switch + Testpoint', () => {
  const snap = makeCleanSnapshot('board4-esp12f-robot', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'ESP-12F(ESP8266MOD)',
      displayName: 'ESP-12F Wi-Fi模块',
      footprint: 'SMD,16x24mm',
      pins: [
        { number: '1', name: 'VCC', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'EN', net: '+3V3' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'AMS1117-3.3',
      displayName: 'AMS1117-3.3',
      footprint: 'SOT-223',
      pins: [
        { number: '1', name: 'GND', net: 'GND' },
        { number: '2', name: 'OUT', net: '+3V3' },
        { number: '3', name: 'IN', net: '+5V' },
      ],
    },
    {
      uniqueId: 'm1',
      designator: 'M1',
      partNumber: 'SG90舵机(180度版)',
      displayName: 'SG90舵机(180度版)',
      footprint: '舵机',
      pins: [
        { number: '1', name: 'VCC', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'PWM', net: 'SERVO1' },
      ],
    },
    {
      uniqueId: 'sw1',
      designator: 'SW1',
      partNumber: '拨动开关_侧',
      displayName: '拨动开关_侧',
      footprint: '插件',
      pins: [
        { number: '1', name: '1', net: '+5V' },
        { number: '2', name: '2', net: 'VIN_SW' },
      ],
    },
    {
      uniqueId: 'tp1',
      designator: 'TP1',
      partNumber: 'TESTPOIN-SMD-1.2MM',
      displayName: 'TESTPOIN-SMD-1.2MM',
      footprint: 'TP',
      pins: [{ number: '1', name: '1', net: '+3V3' }],
    },
  ]);
  assertBoardClean('Board4', verifyInputDecoupling(snap));
});

test('Clean Board 5: TI C2000 F280049CPZS + Dual-Supply TJA1051TK/3/1J (VIO=VCC) + Res_0805 + 104 Caps', () => {
  const snap = makeCleanSnapshot('board5-c2000-can', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'F280049CPZS',
      displayName: 'F280049CPZS',
      footprint: 'LQFP-100',
      pins: [
        { number: '1', name: 'VDDIO', net: 'VDD_3V3' },
        { number: '2', name: 'VDD', net: 'VDD_1V2' },
        { number: '3', name: 'VSS', net: 'GND' },
        { number: '4', name: 'GPIO12', net: 'CANB_TX' },
      ],
    },
    {
      uniqueId: 'c_vdd',
      designator: 'C1',
      partNumber: '2.2uF',
      displayName: '2.2uF 16V',
      value: '2.2uF',
      ratedVoltage: '16V',
      footprint: 'C0805',
      pins: [
        { number: '1', name: '1', net: 'VDD_1V2' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u9',
      designator: 'U9',
      partNumber: 'TJA1051TK/3/1J',
      displayName: 'TJA1051TK/3/1J',
      footprint: 'VDFN-8',
      pins: [
        { number: '1', name: 'TXD', net: 'CANB_TX' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'VCC', net: '+5V' },
        { number: '5', name: 'VIO', net: 'VCC' },
        { number: '9', name: 'EP', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r1',
      designator: 'R1',
      partNumber: 'Res_0805',
      displayName: '120Ω',
      value: '120R',
      footprint: 'R0805',
      pins: [
        { number: '1', name: '1', net: 'CANH' },
        { number: '2', name: '2', net: 'CANL' },
      ],
    },
    {
      uniqueId: 'c23',
      designator: 'C23',
      partNumber: '104',
      displayName: '104 50V',
      value: '104',
      ratedVoltage: '50V',
      footprint: 'C0805',
      pins: [
        { number: '1', name: '1', net: 'VDD_3V3' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  assertBoardClean('Board5', snap, undefined, { designator: 'U9', net: 'VCC' });
});

test('Clean Board 6: 24V Industrial Buck (MP1584 -> 5V -> AMS1117-3.3) + 50V Caps + KF301 + BSMD1206 Fuse + SMBJ24CA', () => {
  const snap = makeCleanSnapshot('board6-24v-industrial', [
    {
      uniqueId: 'j1',
      designator: 'J1',
      partNumber: 'KF301-2P',
      displayName: 'KF301-2P',
      footprint: 'KF301',
      pins: [
        { number: '1', name: '1', net: '+24V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'f1',
      designator: 'F1',
      partNumber: 'BSMD1206-150-16V',
      displayName: 'BSMD1206-150-16V',
      footprint: '1206',
      pins: [
        { number: '1', name: '1', net: '+24V' },
        { number: '2', name: '2', net: '+24V_F' },
      ],
    },
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'SMBJ24CA',
      displayName: 'SMBJ24CA 双向TVS',
      footprint: 'SMB',
      pins: [
        { number: '1', name: 'A', net: '+24V' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'MP1584EN',
      displayName: 'MP1584EN',
      footprint: 'SOIC-8',
      pins: [
        { number: '1', name: 'VIN', net: '+24V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SW', net: 'BUCK_SW' },
        { number: '4', name: 'EP', net: 'GND' },
      ],
    },
    {
      uniqueId: 'd2',
      designator: 'D2',
      partNumber: 'SS34',
      displayName: 'SS34',
      footprint: 'SMA',
      pins: [
        { number: '1', name: 'A', net: 'GND' },
        { number: '2', name: 'K', net: 'BUCK_SW' },
      ],
    },
    {
      uniqueId: 'c1',
      designator: 'C1',
      partNumber: '10uF 50V',
      displayName: '10uF 50V',
      value: '10uF',
      ratedVoltage: '50V',
      footprint: 'C1206',
      pins: [
        { number: '1', name: '1', net: '+24V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const { suggestedPolicy } = profileBoardFromSnapshot(snap);
  assertBoardClean('Board6', snap, suggestedPolicy);
});

test('Clean Board 7: I2C Sensor Breakout (BMP280 + INA226, host provides I2C pullups)', () => {
  const snap = makeCleanSnapshot('board7-sensor-breakout', [
    {
      uniqueId: 'j1',
      designator: 'J1',
      partNumber: 'PH2.0-4P',
      displayName: 'PH2.0-4P',
      footprint: 'PH2.0',
      pins: [
        { number: '1', name: 'VCC', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SCL', net: 'I2C_SCL' },
        { number: '4', name: 'SDA', net: 'I2C_SDA' },
      ],
    },
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'BMP280',
      displayName: 'BMP280',
      footprint: 'LGA-8',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SCL', net: 'I2C_SCL' },
        { number: '4', name: 'SDA', net: 'I2C_SDA' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'INA226',
      displayName: 'INA226',
      footprint: 'VSSOP-10',
      pins: [
        { number: '1', name: 'VS', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'A0', net: 'GND' },
        { number: '4', name: 'A1', net: 'GND' },
        { number: '5', name: 'SCL', net: 'I2C_SCL' },
        { number: '6', name: 'SDA', net: 'I2C_SDA' },
      ],
    },
  ]);
  const { recommendedPreset, suggestedPolicy } = profileBoardFromSnapshot(snap);
  assert.equal(recommendedPreset, 'sensor-breakout');
  assertBoardClean('Board7', snap, suggestedPolicy);
});

test('Clean Board 8: SL2.1A USB Hub + RJ-064-1 (no-LED jack) + Board-level waiver support', () => {
  const snap = makeCleanSnapshot('board8-usbhub-waiver', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'SL2.1A',
      displayName: 'SL2.1A',
      footprint: 'SOP-16',
      pins: [
        { number: '1', name: 'VCC', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'XI', net: 'XI' },
        { number: '4', name: 'XO', net: 'XO' },
      ],
    },
    {
      uniqueId: 'y1',
      designator: 'Y1',
      partNumber: '12MHz',
      displayName: '12MHz',
      value: '12MHz',
      footprint: 'SMD3225',
      pins: [
        { number: '1', name: '1', net: 'XI' },
        { number: '2', name: '2', net: 'XO' },
      ],
    },
    {
      uniqueId: 'rj1',
      designator: 'RJ1',
      partNumber: 'RJ-064-1',
      displayName: 'RJ45 不带LED',
      description: '接口类型:RJ45;不带LED',
      footprint: 'SMD',
      pins: [
        { number: '1', name: '1', net: 'ETH_TXP' },
        { number: '2', name: '2', net: 'ETH_TXN' },
      ],
    },
  ]);
  assertBoardClean('Board8', snap);

  const waived = applyPolicyWaivers(
    [
      {
        ruleId: 'DFM-PCB-DRC-VIOLATION',
        severity: 'high',
        category: 'dfm',
        title: 'PCB DRC 检测到 2 项违规',
        designators: [],
        nets: [],
        evidence: 'test',
        suggestion: 'test',
        autoFixable: false,
      },
    ],
    {
      schemaVersion: 1,
      rules: {
        capDeratingFactor: 1.5,
        i2cPullupPolicy: 'required',
        smtExtendedCheck: true,
        usbcRoleOverride: 'auto',
      },
      autofix: {
        allowedKinds: ['assign_designator'],
        preferredPackage: 'auto',
        i2cPullupValue: '4.7k',
        placementMode: 'hybrid',
      },
      waivers: [
        {
          ruleId: 'DFM-PCB-DRC-VIOLATION',
          target: 'DFM-PCB-DRC-VIOLATION',
          reason: '已知正常验证板基线学习豁免',
        },
      ],
    },
  );
  assert.equal(waived.activeFindings.length, 0);
  assert.equal(waived.waivedFindings.length, 1);
});

test('Clean Board 9: 6-layer ESP32-P4 (W25Q256 EP->GND, RCLAMP0854P, TLV75533, AP63201, TUSB320, LCD_3V3 I2C, C121 FB cap, AO3401A, FPCs)', () => {
  const snap = makeCleanSnapshot('board9-esp32-p4-6layer', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'ESP32-P4NRW32X',
      displayName: 'ESP32-P4NRW32X',
      footprint: 'QFN-104(10x10)',
      pins: [
        { number: '1', name: 'VDD3P3', net: '+3V3' },
        { number: '2', name: 'CHIP_PU', net: 'ESP_EN' },
        { number: '3', name: 'GND', net: 'GND' },
        { number: '4', name: 'EP', net: 'GND' },
        { number: '5', name: 'GPIO7', net: 'TP_SDA' },
        { number: '6', name: 'GPIO8', net: 'TP_SCL' },
      ],
    },
    {
      uniqueId: 'r_en',
      designator: 'R1',
      partNumber: '10k',
      displayName: '10k',
      value: '10k',
      footprint: '0603',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'ESP_EN' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'W25Q256JVEIQ',
      displayName: 'W25Q256JVEIQ',
      footprint: 'WSON-8-EP(6x8)',
      pins: [
        { number: '1', name: 'VCC', net: 'FLASH_3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'EP', net: 'GND' },
      ],
    },
    {
      uniqueId: 'd101',
      designator: 'D101',
      partNumber: 'RCLAMP0854P.TCT',
      displayName: 'RCLAMP0854P.TCT',
      footprint: 'SLP1616-6',
      pins: [
        { number: '1', name: 'VBUS', net: 'USB_VBUS' },
        { number: '2', name: 'EP', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u101',
      designator: 'U101',
      partNumber: 'TLV75533PDBVR',
      displayName: 'TLV75533PDBVR',
      footprint: 'SOT-23-5',
      pins: [
        { number: '1', name: 'IN', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'OUT', net: 'CC_3V3' },
      ],
    },
    {
      uniqueId: 'u102',
      designator: 'U102',
      partNumber: 'TUSB320LAIRWBR',
      displayName: 'TUSB320LAIRWBR',
      footprint: 'X2-QFN-12(1.6x1.6)',
      pins: [
        { number: '1', name: 'VDD', net: 'CC_3V3' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u106',
      designator: 'U106',
      partNumber: 'AP63201WU-7',
      displayName: 'AP63201WU-7',
      footprint: 'TSOT-23-6',
      pins: [
        { number: '1', name: 'VIN', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'c121',
      designator: 'C121',
      partNumber: 'CC0603JRNPO9BN101',
      displayName: '100pF 50V',
      value: '100pF',
      ratedVoltage: '50V',
      footprint: '0603',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'BUCK_FB' },
      ],
    },
    {
      uniqueId: 'r202',
      designator: 'R202',
      partNumber: '0603WAF4701T5E',
      displayName: '4.7k',
      value: '4.7k',
      footprint: '0603',
      pins: [
        { number: '1', name: '1', net: 'LCD_3V3' },
        { number: '2', name: '2', net: 'TP_SDA' },
      ],
    },
    {
      uniqueId: 'r203',
      designator: 'R203',
      partNumber: '0603WAF4701T5E',
      displayName: '4.7k',
      value: '4.7k',
      footprint: '0603',
      pins: [
        { number: '1', name: '1', net: 'LCD_3V3' },
        { number: '2', name: '2', net: 'TP_SCL' },
      ],
    },
    {
      uniqueId: 'q101',
      designator: 'Q101',
      partNumber: 'AO3401A_P',
      displayName: 'AO3401A_P',
      footprint: 'SOT-23-3L',
      pins: [
        { number: '1', name: 'G', net: 'CC_HIGH_I_N' },
        { number: '2', name: 'S', net: 'CC_3V3' },
        { number: '3', name: 'D', net: 'USB_PWR_EN' },
      ],
    },
    {
      uniqueId: 'j201',
      designator: 'J201',
      partNumber: 'FH26W-31S-0.3SHW(60)',
      displayName: 'FH26W-31S-0.3SHW(60)',
      footprint: 'SMD,P=0.3mm,卧贴(交错脚)',
      pins: Array.from({ length: 33 }, (_, i) => ({ number: String(i + 1), name: String(i + 1), net: `MIPI_${i + 1}` })),
    },
    {
      uniqueId: 'j202',
      designator: 'J202',
      partNumber: 'AFC01-S06FCC-00',
      displayName: 'AFC01-S06FCC-00',
      footprint: 'SMD,P=0.5mm,卧贴',
      pins: [
        { number: '1', name: '1', net: 'LCD_3V3' },
        { number: '2', name: '2', net: 'GND' },
        { number: '3', name: '3', net: 'TP_SDA' },
        { number: '4', name: '4', net: 'TP_SCL' },
      ],
    },
  ]);
  // The ESD array rating can only be checked against a specified VBUS.
  const { suggestedPolicy } = profileBoardFromSnapshot(snap);
  assertBoardClean('Board9', snap, { ...suggestedPolicy, operatingConditions: { railVoltages: { USB_VBUS: { nom: 5 } } } });
});

test('Clean Board 10: 6-layer H743 FC+ESC (STM32H743, ICM-42688-P, DPS310, IST8310, MP9943, RT9193, FD6288Q, NTMFS5C430, TF socket)', () => {
  const snap = makeCleanSnapshot('board10-h743-fc-esc-6layer', [
    {
      uniqueId: 'u_mcu',
      designator: 'U1',
      partNumber: 'STM32H743VIT6',
      displayName: 'STM32H743VIT6',
      footprint: 'LQFP-100',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'ICM-42688-P',
      displayName: 'ICM-42688-P',
      footprint: 'LGA-14(2.5x3)',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VDDIO', net: '+3V3' },
        { number: '3', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u6',
      designator: 'U6',
      partNumber: 'DPS310',
      displayName: 'DPS310',
      footprint: 'LGA-8(2x2.5)',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u4_mag',
      designator: 'U4',
      partNumber: 'IST8310',
      displayName: 'IST8310',
      footprint: 'LGA-16(3x3)',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u7',
      designator: 'U7',
      partNumber: 'MP9943GQ-Z',
      displayName: 'MP9943GQ-Z',
      footprint: 'QFN-8(3x3)',
      pins: [
        { number: '1', name: 'VIN', net: '+24V' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u23',
      designator: 'U23',
      partNumber: 'RT9193-33GB',
      displayName: 'RT9193-33GB',
      footprint: 'SOT-23-5',
      pins: [
        { number: '1', name: 'VIN', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
      ],
    },
    {
      uniqueId: 'u_drv',
      designator: 'U10',
      partNumber: 'FD6288Q',
      displayName: 'FD6288Q',
      footprint: 'QFN-24-EP(4x4)',
      pins: [
        { number: '1', name: 'VCC', net: '+12V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'EP', net: 'GND' },
      ],
    },
    {
      uniqueId: 'q5',
      designator: 'Q5',
      partNumber: 'NTMFS5C430NLT1G',
      displayName: 'NTMFS5C430NLT1G',
      footprint: 'DFN-5(5x6)',
      pins: [
        { number: '1', name: 'S', net: 'GND' },
        { number: '2', name: 'G', net: 'GATE_L' },
        { number: '3', name: 'D', net: 'PHASE_A' },
      ],
    },
    {
      uniqueId: 'u19',
      designator: 'U19',
      partNumber: 'TF-123-ARP9H17',
      displayName: 'TF-123-ARP9H17',
      footprint: 'SMD',
      pins: Array.from({ length: 13 }, (_, i) => ({ number: String(i + 1), name: String(i + 1), net: `SD_${i + 1}` })),
    },
  ]);
  assertBoardClean('Board10', snap);
});
