// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { isIcOrActive, isSinglePinBomAccessoryPlaceholder } from '../src/analyzer/componentClassifiers.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { parseEpro1Archive } from '../src/collector/epro1Parser.ts';
import { parseEpro2SchematicRecordStream } from '../src/collector/epro2Schema.ts';

function makeSnapshot(
  components: ProjectComponent[],
  overrides: Partial<ProjectSnapshot> = {},
): ProjectSnapshot {
  const netPinMap = new Map<string, ProjectNet['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      const arr = netPinMap.get(p.net) ?? [];
      arr.push({ uniqueId: c.uniqueId, designator: c.designator, pinNumber: p.number, pinName: p.name });
      netPinMap.set(p.net, arr);
    }
  }
  const nets: ProjectNet[] = [...netPinMap.entries()].map(([name, pins]) => ({ name, pins }));
  return {
    capturedAt: '2026-12-16T00:00:00.000Z',
    projectName: 'Batch2UnitFixture',
    projectUuid: 'proj-batch2-unit',
    boardName: 'Board1',
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    components,
    nets,
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
    ...overrides,
  };
}

test('epro2Schema inherits Symbol and meaningful Device name when COMPONENT omits Symbol attribute', () => {
  const epru = [
    JSON.stringify({ type: 'DOCHEAD', docType: 'SYMBOL', uuid: 'sym-mcu' }),
    JSON.stringify({ type: 'PIN', id: 'pin1', partId: '0.1', x: 100, y: 100 }),
    JSON.stringify({ type: 'ATTR', parentId: 'pin1', key: 'Pin Number', value: '1' }),
    JSON.stringify({ type: 'ATTR', parentId: 'pin1', key: 'Pin Name', value: 'VDD' }),
    JSON.stringify({ type: 'PIN', id: 'pin2', partId: '0.1', x: 100, y: 120 }),
    JSON.stringify({ type: 'ATTR', parentId: 'pin2', key: 'Pin Number', value: '2' }),
    JSON.stringify({ type: 'ATTR', parentId: 'pin2', key: 'Pin Name', value: 'VSS' }),
    JSON.stringify({ type: 'DOCHEAD', docType: 'DEVICE', uuid: 'dev-mcu' }),
    JSON.stringify({ type: 'META', title: 'CH32V203F8U', attributes: { Symbol: 'sym-mcu', Name: 'CH32V203F8U', 'Add into BOM': 'yes' } }),
    JSON.stringify({ type: 'DOCHEAD', docType: 'SCH_PAGE', pageIndex: 1 }),
    JSON.stringify({ type: 'COMPONENT', id: 'comp-u8', partId: '0.1', x: 0, y: 0, rotation: 0 }),
    JSON.stringify({ type: 'ATTR', parentId: 'comp-u8', key: 'Designator', value: 'U8' }),
    JSON.stringify({ type: 'ATTR', parentId: 'comp-u8', key: 'Device', value: 'dev-mcu' }),
    JSON.stringify({ type: 'WIRE', id: 'w1' }),
    JSON.stringify({ type: 'LINE', lineGroup: 'w1', startX: 100, startY: 100, endX: 150, endY: 100 }),
    JSON.stringify({ type: 'ATTR', parentId: 'w1', key: 'NET', value: '+3V3' }),
  ]
    .map((line) => `${line}|`)
    .join('\n');

  // Use exact epru record format: header||body|
  const formatted = [
    '{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","uuid":"sym-mcu"}|',
    '{"type":"PIN","ticket":2,"id":"pin1"}||{"partId":"0.1","x":100,"y":100}|',
    '{"type":"ATTR","ticket":3,"id":"a1"}||{"parentId":"pin1","key":"Pin Number","value":"1"}|',
    '{"type":"ATTR","ticket":4,"id":"a2"}||{"parentId":"pin1","key":"Pin Name","value":"VDD"}|',
    '{"type":"PIN","ticket":5,"id":"pin2"}||{"partId":"0.1","x":100,"y":120}|',
    '{"type":"ATTR","ticket":6,"id":"a3"}||{"parentId":"pin2","key":"Pin Number","value":"2"}|',
    '{"type":"ATTR","ticket":7,"id":"a4"}||{"parentId":"pin2","key":"Pin Name","value":"VSS"}|',
    '{"type":"DOCHEAD","ticket":8}||{"docType":"DEVICE","uuid":"dev-mcu"}|',
    '{"type":"META","ticket":9,"id":"META"}||{"title":"CH32V203F8U","attributes":{"Symbol":"sym-mcu","Name":"CH32V203F8U","Add into BOM":"yes"}}|',
    '{"type":"DOCHEAD","ticket":10}||{"docType":"SCH_PAGE","pageIndex":1}|',
    '{"type":"COMPONENT","ticket":11,"id":"comp-u8"}||{"partId":"0.1","x":0,"y":0,"rotation":0}|',
    '{"type":"ATTR","ticket":12,"id":"a5"}||{"parentId":"comp-u8","key":"Designator","value":"U8"}|',
    '{"type":"ATTR","ticket":13,"id":"a6"}||{"parentId":"comp-u8","key":"Device","value":"dev-mcu"}|',
    '{"type":"WIRE","ticket":14,"id":"w1"}||{}|',
    '{"type":"LINE","ticket":15,"id":"l1"}||{"lineGroup":"w1","startX":100,"startY":100,"endX":150,"endY":100}|',
    '{"type":"ATTR","ticket":16,"id":"a7"}||{"parentId":"w1","key":"NET","value":"+3V3"}|',
  ].join('\n');
  void epru;

  const parsed = parseEpro2SchematicRecordStream(formatted);
  const u8 = parsed.components.find((c) => c.designator === 'U8');
  assert.ok(u8, 'U8 should be extracted');
  assert.equal(u8.partNumber, 'CH32V203F8U');
  assert.equal(u8.pins.length, 2);
  assert.equal(u8.pins.find((p) => p.name === 'VDD')?.net, '+3V3');
});

test('epro1Parser inherits Symbol from project.json devices map when COMPONENT omits Symbol attribute', () => {
  const projectJson = JSON.stringify({
    schematics: { s1: { name: 'SCH1' } },
    devices: {
      dev1: {
        title: 'IP5355_ABCC',
        attributes: { Name: 'IP5355_ABCC', Symbol: 'sym1', 'Supplier Part': 'C9900092436' },
      },
    },
  });
  const esym = [
    '["HEAD",{"symbolType":2}]',
    '["PIN","p1",1,0,100,100]',
    '["ATTR","a1","p1","NUMBER","1"]',
    '["ATTR","a2","p1","NAME","VBUS1"]',
  ].join('\n');
  const esch = [
    '["COMPONENT","c1","IP5355_ABCC.1",0,0,0,0,{}]',
    '["ATTR","a1","c1","Designator","U1"]',
    '["ATTR","a2","c1","Device","dev1"]',
    '["WIRE","w1",[[100,100,140,100]]]',
    '["ATTR","a3","w1","NET","VBUS1"]',
  ].join('\n');

  const res = parseEpro1Archive(
    [
      { name: 'project.json', text: projectJson },
      { name: 'SYMBOL/sym1.esym', text: esym },
      { name: 'SHEET/s1/1.esch', text: esch },
    ],
    () => null,
  );
  const u1 = res.components.find((c) => c.designator === 'U1');
  assert.ok(u1, 'U1 should be extracted');
  assert.equal(u1.partNumber, 'IP5355_ABCC');
  assert.equal(u1.lcscId, 'C9900092436');
  assert.equal(u1.pins.length, 1);
  assert.equal(u1.pins[0]?.net, 'VBUS1');
});

test('classifiers exclude pin headers/tabs/fuses from isIcOrActive and exempt 1-pin mating plugs only', () => {
  const header: ProjectComponent = {
    uniqueId: 'u1', designator: 'U1', partNumber: '2.54-2*20', displayName: '间距:2.54mm 2x20P 直插',
    pins: [{ number: '1', name: '1', net: '3V3' }],
  };
  const ptc: ProjectComponent = {
    uniqueId: 'u3', designator: 'U3', partNumber: '3425L300/48QR', displayName: '48V 3.00A 3425 自恢复',
    pins: [{ number: '1', name: '1', net: 'A' }, { number: '2', name: '2', net: 'B' }],
  };
  const pad: ProjectComponent = {
    uniqueId: 'u12', designator: 'U12', partNumber: '焊盘', displayName: '焊盘',
    pins: [{ number: '1', name: '1', net: 'MOTOR_A' }],
  };
  const buckIc: ProjectComponent = {
    uniqueId: 'u4', designator: 'U4', partNumber: 'SCT2650STER', displayName: '4.5V-60V Buck',
    pins: [{ number: '2', name: 'VIN', net: '+24V' }, { number: '7', name: 'GND', net: 'GND' }],
  };
  const plug: ProjectComponent = {
    uniqueId: 'cn1', designator: 'CN1', partNumber: 'WJ15EDGK-3.81-04P-14-00A', displayName: '1x4P',
    pins: [{ number: '1', name: '1', net: '' }],
  };
  const multiPinIsolated: ProjectComponent = {
    uniqueId: 'u9', designator: 'U9', partNumber: 'LM358', displayName: 'OpAmp',
    pins: [{ number: '1', name: 'OUT', net: '' }, { number: '2', name: 'IN-', net: '' }],
  };

  assert.equal(isIcOrActive(header), false);
  assert.equal(isIcOrActive(ptc), false);
  assert.equal(isIcOrActive(pad), false);
  assert.equal(isIcOrActive(buckIc), true);
  assert.equal(isSinglePinBomAccessoryPlaceholder(plug), true);
  assert.equal(isSinglePinBomAccessoryPlaceholder(multiPinIsolated), false);

  const audit = runDeterministicAuditWithCoverage(makeSnapshot([plug, multiPinIsolated]), { stages: ['SCH'] });
  const iso = audit.findings.filter((f) => f.ruleId === 'ELEC-ISOLATED-COMPONENT');
  assert.equal(iso.length, 1);
  assert.deepEqual(iso[0]?.designators, ['U9']);
});

test('PROTO-USB-VBUS-CAP-EXCEEDED exempts bidirectional IP5355 power-bank ports while catching sink ports', () => {
  const usbSink: ProjectComponent = {
    uniqueId: 'usb-sink', designator: 'USB1', partNumber: 'TYPE-C-16P', displayName: 'Type-C',
    pins: [
      { number: 'A4', name: 'VBUS', net: 'VBUS_SINK' },
      { number: 'A5', name: 'CC1', net: 'CC1_S' },
      { number: 'B5', name: 'CC2', net: 'CC2_S' },
      { number: 'A1', name: 'GND', net: 'GND' },
    ],
  };
  const sinkCap: ProjectComponent = {
    uniqueId: 'c-sink', designator: 'C1', partNumber: '22uF', displayName: '22uF 16V', value: '22uF',
    pins: [{ number: '1', name: '1', net: 'VBUS_SINK' }, { number: '2', name: '2', net: 'GND' }],
  };
  const rCc1: ProjectComponent = {
    uniqueId: 'r1', designator: 'R1', partNumber: '5.1k', displayName: '5.1k', value: '5.1k',
    pins: [{ number: '1', name: '1', net: 'CC1_S' }, { number: '2', name: '2', net: 'GND' }],
  };
  const rCc2: ProjectComponent = {
    uniqueId: 'r2', designator: 'R2', partNumber: '5.1k', displayName: '5.1k', value: '5.1k',
    pins: [{ number: '1', name: '1', net: 'CC2_S' }, { number: '2', name: '2', net: 'GND' }],
  };
  const sinkAudit = runDeterministicAuditWithCoverage(makeSnapshot([usbSink, sinkCap, rCc1, rCc2]), { stages: ['SCH'] });
  assert.ok(sinkAudit.findings.some((f) => f.ruleId === 'PROTO-USB-VBUS-CAP-EXCEEDED'));

  const ip5355: ProjectComponent = {
    uniqueId: 'u1', designator: 'U1', partNumber: 'IP5355_ABCC', displayName: 'IP5355_ABCC',
    pins: [
      { number: '27', name: 'VBUS1', net: 'VBUS1' },
      { number: '22', name: 'CC1', net: 'CC1' },
      { number: '21', name: 'CC2', net: 'CC2' },
      { number: '11', name: 'VSYS', net: 'VSYS' },
      { number: '14', name: 'BAT', net: 'VBAT' },
      { number: '33', name: 'EPAD', net: 'GND' },
      { number: '9', name: 'VIN', net: '' },
    ],
  };
  const usbBank: ProjectComponent = {
    uniqueId: 'usb1', designator: 'USB1', partNumber: 'TYPE-C-16P', displayName: 'Type-C',
    pins: [
      { number: 'A4', name: 'VBUS', net: 'VBUS1' },
      { number: 'A5', name: 'CC1', net: 'CC1' },
      { number: 'B5', name: 'CC2', net: 'CC2' },
      { number: 'A1', name: 'GND', net: 'GND' },
    ],
  };
  const bankCaps: ProjectComponent[] = [
    { uniqueId: 'c4', designator: 'C4', partNumber: '22uF', displayName: '22uF 25V', value: '22uF', pins: [{ number: '1', name: '1', net: 'VBUS1' }, { number: '2', name: '2', net: 'GND' }] },
    { uniqueId: 'c5', designator: 'C5', partNumber: '22uF', displayName: '22uF 25V', value: '22uF', pins: [{ number: '1', name: '1', net: 'VBUS1' }, { number: '2', name: '2', net: 'GND' }] },
  ];
  const bankAudit = runDeterministicAuditWithCoverage(makeSnapshot([ip5355, usbBank, ...bankCaps]), { stages: ['SCH'] });
  assert.equal(bankAudit.findings.filter((f) => f.ruleId === 'PROTO-USB-VBUS-CAP-EXCEEDED').length, 0);
  assert.equal(bankAudit.findings.filter((f) => f.ruleId === 'ELEC-IC-UNCONNECTED-POWER').length, 0);
});

test('ELEC-BOOTSTRAP-CAP-MISSING catches missing/shorted bootstrap caps and passes direct & damped RC bootstraps', () => {
  const buckMissing: ProjectComponent = {
    uniqueId: 'u1', designator: 'U1', partNumber: 'SCT2650STER', displayName: 'Buck',
    pins: [
      { number: '1', name: 'BOOT', net: 'BOOT_NET' },
      { number: '2', name: 'VIN', net: '+24V' },
      { number: '7', name: 'GND', net: 'GND' },
      { number: '8', name: 'SW', net: 'SW_NET' },
      { number: '9', name: 'EP', net: 'GND' },
    ],
  };
  const ind: ProjectComponent = {
    uniqueId: 'l1', designator: 'L1', partNumber: '4.7uH', displayName: '4.7uH',
    pins: [{ number: '1', name: '1', net: 'SW_NET' }, { number: '2', name: '2', net: '+5V' }],
  };
  const r1 = runDeterministicAuditWithCoverage(makeSnapshot([buckMissing, ind]), { stages: ['SCH'] });
  assert.equal(r1.findings.filter((f) => f.ruleId === 'ELEC-BOOTSTRAP-CAP-MISSING').length, 1);

  const bootCap: ProjectComponent = {
    uniqueId: 'c1', designator: 'C1', partNumber: '100nF', displayName: '100nF 25V', value: '100nF',
    pins: [{ number: '1', name: '1', net: 'BOOT_NET' }, { number: '2', name: '2', net: 'SW_NET' }],
  };
  const r2 = runDeterministicAuditWithCoverage(makeSnapshot([buckMissing, ind, bootCap]), { stages: ['SCH'] });
  assert.equal(r2.findings.filter((f) => f.ruleId === 'ELEC-BOOTSTRAP-CAP-MISSING').length, 0);

  // Damped RC bootstrap (BOOT -> 4.7R -> BOOT_RC -> C1 -> SW_NET)
  const rDamp: ProjectComponent = {
    uniqueId: 'rboot', designator: 'R1', partNumber: '4.7R', displayName: '4.7R', value: '4.7ohm',
    pins: [{ number: '1', name: '1', net: 'BOOT_NET' }, { number: '2', name: '2', net: 'BOOT_RC' }],
  };
  const dampCap: ProjectComponent = {
    uniqueId: 'c2', designator: 'C2', partNumber: '100nF', displayName: '100nF 25V', value: '100nF',
    pins: [{ number: '1', name: '1', net: 'BOOT_RC' }, { number: '2', name: '2', net: 'SW_NET' }],
  };
  const r3 = runDeterministicAuditWithCoverage(makeSnapshot([buckMissing, ind, rDamp, dampCap]), { stages: ['SCH'] });
  assert.equal(r3.findings.filter((f) => f.ruleId === 'ELEC-BOOTSTRAP-CAP-MISSING').length, 0);

  // 3-phase gate driver FD6288Q: VB2 missing cap -> FAIL; BOOT shorted to GND -> critical FAIL
  const driver: ProjectComponent = {
    uniqueId: 'u11', designator: 'U11', partNumber: 'FD6288Q', displayName: 'Driver',
    pins: [
      { number: '4', name: 'VCC', net: '+12V' },
      { number: '6', name: 'COM', net: 'GND' },
      { number: '25', name: 'EP', net: 'GND' },
      { number: '20', name: 'VB1', net: 'VB1' },
      { number: '18', name: 'VS1', net: 'MOTOR_A' },
      { number: '17', name: 'VB2', net: 'VB2' },
      { number: '15', name: 'VS2', net: 'MOTOR_B' },
      { number: '14', name: 'VB3', net: 'GND' },
      { number: '12', name: 'VS3', net: 'MOTOR_C' },
    ],
  };
  const capVb1: ProjectComponent = {
    uniqueId: 'c11', designator: 'C11', partNumber: '100nF', displayName: '100nF 25V', value: '100nF',
    pins: [{ number: '1', name: '1', net: 'VB1' }, { number: '2', name: '2', net: 'MOTOR_A' }],
  };
  const r4 = runDeterministicAuditWithCoverage(makeSnapshot([driver, capVb1]), { stages: ['SCH'] });
  const bootFindings = r4.findings.filter((f) => f.ruleId === 'ELEC-BOOTSTRAP-CAP-MISSING');
  assert.equal(bootFindings.length, 2, 'VB2 missing cap + VB3 shorted to GND');
  assert.ok(bootFindings.some((f) => f.severity === 'critical' && f.nets.includes('GND')));

  // Canvas fallback must NOT emit false bootstrap failures
  const r5 = runDeterministicAuditWithCoverage(makeSnapshot([buckMissing], { netlistSource: 'canvas_fallback' }), { stages: ['SCH'] });
  assert.equal(r5.findings.filter((f) => f.ruleId === 'ELEC-BOOTSTRAP-CAP-MISSING').length, 0);

  // 3.3V MCU driving FD6288Q (VCC=+12V) HIN/LIN inputs must NOT false-trigger ELEC-CROSS-VOLTAGE-DOMAIN
  const mcu3v3: ProjectComponent = {
    uniqueId: 'u8', designator: 'U8', partNumber: 'CH32V203F8U6', displayName: 'MCU',
    pins: [
      { number: '1', name: 'VDD', net: '+3.3V' },
      { number: '2', name: 'VSS', net: 'GND' },
      { number: '3', name: 'PA8', net: 'PWM_HA' },
    ],
  };
  const fdDriverClean: ProjectComponent = {
    uniqueId: 'u11', designator: 'U11', partNumber: 'FD6288Q', displayName: 'Driver',
    pins: [
      { number: '4', name: 'VCC', net: '+12V' },
      { number: '6', name: 'COM', net: 'GND' },
      { number: '25', name: 'EP', net: 'GND' },
      { number: '22', name: 'HIN1', net: 'PWM_HA' },
    ],
  };
  const r6 = runDeterministicAuditWithCoverage(makeSnapshot([mcu3v3, fdDriverClean]), { stages: ['SCH'] });
  assert.equal(r6.findings.filter((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN').length, 0);
});

test('ELEC-ISOLATION-GROUND-SHORT catches shorted primary/secondary isolation domains without false-flagging normal dual-VDD MCUs', () => {
  const shortedIso: ProjectComponent = {
    uniqueId: 'u1', designator: 'U1', partNumber: 'ISO1042DWVR', displayName: 'Isolated CAN',
    pins: [
      { number: '1', name: 'VCC1', net: '+3V3' },
      { number: '2', name: 'GND1', net: 'GND' },
      { number: '15', name: 'VCC2', net: '+5V_ISO' },
      { number: '16', name: 'GND2', net: 'GND' },
    ],
  };
  const resBad = runDeterministicAuditWithCoverage(makeSnapshot([shortedIso]), { stages: ['SCH'] });
  const isoFail = resBad.findings.filter((f) => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT');
  assert.equal(isoFail.length, 1);
  assert.equal(isoFail[0]?.severity, 'critical');

  const cleanIso: ProjectComponent = {
    ...shortedIso,
    pins: [
      { number: '1', name: 'VCC1', net: '+3V3' },
      { number: '2', name: 'GND1', net: 'GND' },
      { number: '15', name: 'VCC2', net: '+5V_ISO' },
      { number: '16', name: 'GND2', net: 'GND_ISO' },
    ],
  };
  const resClean = runDeterministicAuditWithCoverage(makeSnapshot([cleanIso]), { stages: ['SCH'] });
  assert.equal(resClean.findings.filter((f) => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT').length, 0);

  const normalDualVddMcu: ProjectComponent = {
    uniqueId: 'u2', designator: 'U2', partNumber: 'STM32F103C8T6', displayName: 'MCU',
    pins: [
      { number: '1', name: 'VDD1', net: '+3V3' },
      { number: '2', name: 'VDD2', net: '+3V3' },
      { number: '3', name: 'VSS', net: 'GND' },
    ],
  };
  const resMcu = runDeterministicAuditWithCoverage(makeSnapshot([normalDualVddMcu]), { stages: ['SCH'] });
  assert.equal(resMcu.findings.filter((f) => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT').length, 0);
});

test('PROTO-SPI-CS-CONFLICT stays in SHADOW lifecycle and exempts MCU masters and daisy-chained 74HC595', () => {
  const mcu: ProjectComponent = {
    uniqueId: 'u1', designator: 'U1', partNumber: 'STM32F103C8T6', displayName: 'MCU',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'VSS', net: 'GND' },
      { number: '3', name: 'PA4', net: 'SPI_CS_SHARED' },
      { number: '4', name: 'CS', net: 'SPI_CS_SINGLE' },
    ],
  };
  const flash: ProjectComponent = {
    uniqueId: 'u2', designator: 'U2', partNumber: 'W25Q128JVSIQ', displayName: 'NOR Flash',
    pins: [
      { number: '8', name: 'VCC', net: '+3V3' },
      { number: '4', name: 'GND', net: 'GND' },
      { number: '1', name: 'CS', net: 'SPI_CS_SHARED' },
    ],
  };
  const imu: ProjectComponent = {
    uniqueId: 'u3', designator: 'U3', partNumber: 'ICM-42688-P', displayName: 'IMU',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'CS', net: 'SPI_CS_SHARED' },
    ],
  };
  const conflictRes = runDeterministicAuditWithCoverage(makeSnapshot([mcu, flash, imu]), { stages: ['SCH'] });
  assert.equal(conflictRes.findings.filter((f) => f.ruleId === 'PROTO-SPI-CS-CONFLICT').length, 0, 'SHADOW findings must not enter active findings');
  const shadowSpi = (conflictRes.coverage.shadowFindings ?? []).filter((f) => f.ruleId === 'PROTO-SPI-CS-CONFLICT');
  assert.equal(shadowSpi.length, 1);
  assert.equal(shadowSpi[0]?.lifecycle, 'SHADOW');

  // Single slave + MCU master on SPI_CS_SINGLE -> no conflict
  const singleSlave: ProjectComponent = {
    ...flash,
    pins: [
      { number: '8', name: 'VCC', net: '+3V3' },
      { number: '4', name: 'GND', net: 'GND' },
      { number: '1', name: 'CS', net: 'SPI_CS_SINGLE' },
    ],
  };
  const singleRes = runDeterministicAuditWithCoverage(makeSnapshot([mcu, singleSlave]), { stages: ['SCH'] });
  assert.equal((singleRes.coverage.shadowFindings ?? []).filter((f) => f.ruleId === 'PROTO-SPI-CS-CONFLICT').length, 0);

  // Daisy-chained 74HC595 -> exempted
  const sr1: ProjectComponent = {
    uniqueId: 'u4', designator: 'U4', partNumber: '74HC595D', displayName: 'Shift Register',
    pins: [{ number: '16', name: 'VCC', net: '+3V3' }, { number: '8', name: 'GND', net: 'GND' }, { number: '12', name: 'CS', net: 'SR_LATCH' }],
  };
  const sr2: ProjectComponent = {
    uniqueId: 'u5', designator: 'U5', partNumber: '74HC595D', displayName: 'Shift Register',
    pins: [{ number: '16', name: 'VCC', net: '+3V3' }, { number: '8', name: 'GND', net: 'GND' }, { number: '12', name: 'CS', net: 'SR_LATCH' }],
  };
  const srRes = runDeterministicAuditWithCoverage(makeSnapshot([sr1, sr2]), { stages: ['SCH'] });
  assert.equal((srRes.coverage.shadowFindings ?? []).filter((f) => f.ruleId === 'PROTO-SPI-CS-CONFLICT').length, 0);
});
