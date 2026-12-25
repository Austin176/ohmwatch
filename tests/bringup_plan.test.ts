// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  buildBringupPlan,
  evaluateBringupMeasurement,
  lookupBringupFaultTree,
  rankProbePadsForNet,
  renderBringupMarkdown,
  serializeBringupJson,
  summarizeBringupProgress,
  type BringupFindingLike,
  type BringupMeasurement,
  type BringupSnapshotLike,
} from '../src/bringup/index.ts';

test('all src/bringup modules have zero node:* imports (browser/Node isomorphic)', () => {
  const files = [
    'src/bringup/types.ts',
    'src/bringup/padRanker.ts',
    'src/bringup/faultLookup.ts',
    'src/bringup/planner.ts',
    'src/bringup/export.ts',
    'src/bringup/index.ts',
  ];
  for (const rel of files) {
    const src = readFileSync(rel, 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:* modules`);
  }
});

test('padRanker enforces strict TP > Header > Large Passive > Medium > Small > Fine-Pitch IC priority with exact coordinates', () => {
  const snap: BringupSnapshotLike = {
    projectName: 'PadRankTest',
    components: [
      {
        designator: 'U1',
        partNumber: 'STM32F405RGT6',
        footprint: 'LQFP-64',
        pins: Array.from({ length: 64 }, (_, i) => ({
          number: String(i + 1),
          name: i === 0 ? 'VDD' : `P${i + 1}`,
          net: i === 0 ? '3V3' : `SIG_${i}`,
        })),
      },
      {
        designator: 'C1',
        partNumber: '0402 100nF',
        footprint: 'C0402',
        value: '100nF',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        designator: 'C2',
        partNumber: '0603 1uF',
        footprint: 'C0603',
        value: '1uF',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        designator: 'C3',
        partNumber: '0805 10uF',
        footprint: 'C0805',
        value: '10uF',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        designator: 'J1',
        partNumber: 'PinHeader 2.54mm 1x4',
        footprint: 'HDR-TH_4P-P2.54',
        pins: [
          { number: '1', name: '3V3', net: '3V3' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
      {
        designator: 'TP1',
        partNumber: 'TestPoint',
        footprint: 'TP_1.0mm',
        pins: [{ number: '1', name: '1', net: '3V3' }],
      },
    ],
    nets: [
      {
        name: '3V3',
        pins: [
          { designator: 'U1', pinNumber: '1', pinName: 'VDD' },
          { designator: 'C1', pinNumber: '1', pinName: '1' },
          { designator: 'C2', pinNumber: '1', pinName: '1' },
          { designator: 'C3', pinNumber: '1', pinName: '1' },
          { designator: 'J1', pinNumber: '1', pinName: '3V3' },
          { designator: 'TP1', pinNumber: '1', pinName: '1' },
        ],
      },
    ],
    pcbPads: [
      { designator: 'U1', pinNumber: '1', net: '3V3', layer: 1, xMil: 100, yMil: 100, padWidthMil: 10, padHeightMil: 30 },
      { designator: 'U1', pinNumber: '2', net: 'SIG_1', layer: 1, xMil: 115, yMil: 100, padWidthMil: 10, padHeightMil: 30 },
      { designator: 'C1', pinNumber: '1', net: '3V3', layer: 1, xMil: 200, yMil: 200, padWidthMil: 20, padHeightMil: 20 },
      { designator: 'C2', pinNumber: '1', net: '3V3', layer: 1, xMil: 300, yMil: 200, padWidthMil: 30, padHeightMil: 30 },
      { designator: 'C3', pinNumber: '1', net: '3V3', layer: 1, xMil: 400, yMil: 200, padWidthMil: 42, padHeightMil: 50 },
      { designator: 'J1', pinNumber: '1', net: '3V3', layer: 12, xMil: 500, yMil: 200, padWidthMil: 60, padHeightMil: 60, drillMil: 35 },
      { designator: 'TP1', pinNumber: '1', net: '3V3', layer: 1, xMil: 600, yMil: 200, padWidthMil: 45, padHeightMil: 45 },
    ],
  };

  const ranked = rankProbePadsForNet('3V3', snap, { maxCandidates: 10 });
  assert.equal(ranked.coordinateStatus, 'EXACT');
  assert.deepEqual(
    ranked.candidates.map((c) => c.designator),
    ['TP1', 'J1', 'C3', 'C2', 'C1', 'U1'],
  );
  assert.equal(ranked.bestPad?.designator, 'TP1');
  assert.equal(ranked.bestPad?.xMil, 600);
  assert.equal(ranked.bestPad?.xMm, 15.24);
  assert.equal(ranked.candidates[5].probeWarning, 'FINE_PITCH_AVOID');

  // Byte-for-byte determinism check
  const ranked2 = rankProbePadsForNet('3V3', snap, { maxCandidates: 10 });
  assert.equal(JSON.stringify(ranked), JSON.stringify(ranked2));
});

test('missing PCB coordinates degrade honestly to UNKNOWN without fabricating (0, 0)', () => {
  const schOnlySnap: BringupSnapshotLike = {
    projectName: 'SchematicOnly',
    components: [
      {
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        footprint: 'LQFP-48',
        pins: Array.from({ length: 48 }, (_, i) => ({
          number: String(i + 1),
          name: i === 0 ? 'VDD' : `P${i + 1}`,
          net: i === 0 ? '3V3' : 'GND',
        })),
      },
      {
        designator: 'C1',
        partNumber: '10uF 0805',
        footprint: 'C0805',
        value: '10uF',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VDD' }, { designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [{ designator: 'C1', pinNumber: '2', pinName: '2' }] },
    ],
  };

  const plan = buildBringupPlan({ snapshot: schOnlySnap });
  const board = plan.boards[0];
  assert.equal(board.coordinateStatus, 'UNKNOWN');
  const s1Item = board.items.find((i) => i.stage === 1 && i.net === '3V3');
  assert.ok(s1Item);
  assert.equal(s1Item.coordinateStatus, 'UNKNOWN');
  assert.equal(s1Item.bestPad?.designator, 'C1');
  assert.equal(s1Item.bestPad?.coordinateStatus, 'UNKNOWN');
  assert.equal(s1Item.bestPad?.xMil, null);
  assert.equal(s1Item.bestPad?.yMil, null);
  assert.equal(s1Item.bestPad?.xMm, null);
  assert.equal(s1Item.bestPad?.yMm, null);
});

test('standalone Gerber snapshot returns UNKNOWN status with zero fabricated rails', () => {
  const gerberSnap: BringupSnapshotLike = {
    projectName: 'GerberPack',
    sourceProvenance: { format: 'gerber' },
    gerberData: { parsed: true, files: [{ path: 'top.gtl' }] },
    components: [],
    nets: [],
  };

  const plan = buildBringupPlan({ snapshot: gerberSnap });
  assert.equal(plan.boards.length, 1);
  assert.equal(plan.boards[0].status, 'UNKNOWN');
  assert.equal(plan.boards[0].rails.length, 0);
  assert.equal(plan.boards[0].items.length, 0);
  assert.match(plan.boards[0].statusReason ?? '', /Gerber/);
});

test('power-tree offline topological sort, <=1.2V low-resistance core rail warning, and honest MANUAL verdict for unspecified rails', () => {
  const snap: BringupSnapshotLike = {
    projectName: 'MultiRailPowerBoard',
    components: [
      {
        designator: 'J1',
        partNumber: 'USB-C Receptacle',
        footprint: 'USB-C-16P',
        pins: [
          { number: 'A4', name: 'VBUS', net: 'USB_VBUS' },
          { number: 'A5', name: 'CC1', net: 'USB_CC1' },
          { number: 'A1', name: 'GND', net: 'GND' },
        ],
      },
      {
        designator: 'D1',
        partNumber: 'SS34 Schottky Diode',
        footprint: 'SMA',
        pins: [
          { number: '1', name: 'A', net: 'USB_VBUS' },
          { number: '2', name: 'K', net: '+5V' },
        ],
      },
      {
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        footprint: 'SOT-223',
        pins: [
          { number: '3', name: 'VIN', net: '+5V' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
      {
        designator: 'U2',
        partNumber: 'SY8089 Buck Regulator',
        footprint: 'SOT-23-5',
        pins: [
          { number: '4', name: 'IN', net: '3V3' },
          { number: '3', name: 'SW', net: 'SW_CORE' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
      {
        designator: 'L1',
        partNumber: '2.2uH Inductor',
        footprint: 'IND-0805',
        value: '2.2uH',
        pins: [
          { number: '1', name: '1', net: 'SW_CORE' },
          { number: '2', name: '2', net: 'VDD_CORE_1V0' },
        ],
      },
      {
        designator: 'U3',
        partNumber: 'CustomSensorIC',
        footprint: 'SOIC-8',
        pins: [
          { number: '1', name: 'VDD', net: 'VCC_AUX' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
      {
        designator: 'C10',
        partNumber: '10uF 0805',
        footprint: 'C0805',
        value: '10uF',
        pins: [
          { number: '1', name: '1', net: 'VDD_CORE_1V0' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: 'USB_VBUS', pins: [{ designator: 'J1', pinNumber: 'A4', pinName: 'VBUS' }, { designator: 'D1', pinNumber: '1', pinName: 'A' }] },
      { name: '+5V', pins: [{ designator: 'D1', pinNumber: '2', pinName: 'K' }, { designator: 'U1', pinNumber: '3', pinName: 'VIN' }] },
      { name: '3V3', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'VOUT' }, { designator: 'U2', pinNumber: '4', pinName: 'IN' }] },
      { name: 'SW_CORE', pins: [{ designator: 'U2', pinNumber: '3', pinName: 'SW' }, { designator: 'L1', pinNumber: '1', pinName: '1' }] },
      { name: 'VDD_CORE_1V0', pins: [{ designator: 'L1', pinNumber: '2', pinName: '2' }, { designator: 'C10', pinNumber: '1', pinName: '1' }] },
      { name: 'VCC_AUX', pins: [{ designator: 'U3', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'GND', pins: [{ designator: 'J1', pinNumber: 'A1', pinName: 'GND' }, { designator: 'U1', pinNumber: '1', pinName: 'GND' }, { designator: 'U2', pinNumber: '2', pinName: 'GND' }, { designator: 'U3', pinNumber: '2', pinName: 'GND' }, { designator: 'C10', pinNumber: '2', pinName: '2' }] },
    ],
  };

  const findings: BringupFindingLike[] = [
    {
      findingKey: 'f-usbc-cc',
      ruleId: 'PROTO-USBC-CC-PULLDOWN',
      severity: 'high',
      stage: 'SCH',
      conclusion: 'FAIL',
      title: 'USB-C CC 引脚缺少 5.1kΩ 下拉电阻',
      designators: ['J1'],
      nets: ['USB_VBUS', 'USB_CC1'],
      evidence: 'CC1 未检测到 5.1kΩ 对地电阻',
      suggestion: '在 CC1/CC2 分别增加 5.1kΩ 对地电阻',
    },
  ];

  const plan = buildBringupPlan({
    snapshot: snap,
    findings,
    powerOnModel: null, // Force offline topology reconstruction
    policy: {
      operatingConditions: {
        railVoltages: {
          '3V3': { nom: 3.3, min: 3.2, max: 3.4 },
        },
      },
    },
  });

  const board = plan.boards[0];
  assert.equal(board.topologySource, 'offline_reconstructed');

  // Strict upstream -> downstream topological ordering in Stage 1
  const s1Rails = board.items.filter((i) => i.stage === 1).map((i) => i.net);
  assert.ok(s1Rails.indexOf('USB_VBUS') < s1Rails.indexOf('+5V'));
  assert.ok(s1Rails.indexOf('+5V') < s1Rails.indexOf('3V3'));
  assert.ok(s1Rails.indexOf('3V3') < s1Rails.indexOf('VDD_CORE_1V0'));

  // Policy operatingConditions railVoltages overrides default ±5%
  const item3v3 = board.items.find((i) => i.stage === 1 && i.net === '3V3')!;
  assert.equal(item3v3.thresholds.min, 3.2);
  assert.equal(item3v3.thresholds.max, 3.4);
  assert.equal(evaluateBringupMeasurement(item3v3, { measuredValue: 3.31 }).verdict, 'PASS');
  assert.equal(evaluateBringupMeasurement(item3v3, { measuredValue: 3.15 }).verdict, 'FAIL');
  assert.equal(evaluateBringupMeasurement(item3v3, { measuredValue: 3.15 }).faultMode, 'rail_undervoltage');
  assert.equal(evaluateBringupMeasurement(item3v3, { measuredValue: 0 }).faultMode, 'rail_zero_volt');
  assert.equal(evaluateBringupMeasurement(item3v3, { measuredValue: 4.5 }).faultMode, 'rail_overvoltage');

  // <=1.2V low-resistance core rail automatic anti-false-positive warning & evaluation
  const s0Core = board.items.find((i) => i.stage === 0 && i.net === 'VDD_CORE_1V0')!;
  assert.equal(s0Core.isLowResistanceCoreRail, true);
  assert.match(s0Core.lowResistanceWarning ?? '', /<=1\.2V|蜂鸣档/);
  assert.equal(evaluateBringupMeasurement(s0Core, { continuityBeep: true }).verdict, 'MANUAL');
  assert.equal(evaluateBringupMeasurement(s0Core, { measuredValue: 5 }).verdict, 'MANUAL');
  assert.equal(evaluateBringupMeasurement(s0Core, { measuredValue: 0.2 }).verdict, 'FAIL');
  assert.equal(evaluateBringupMeasurement(s0Core, { measuredValue: 30 }).verdict, 'PASS');

  // Normal rail Stage 0: beep -> FAIL, <10Ω -> FAIL, >=10Ω -> PASS
  const s0Normal = board.items.find((i) => i.stage === 0 && i.net === '3V3')!;
  assert.equal(s0Normal.isLowResistanceCoreRail, false);
  assert.equal(evaluateBringupMeasurement(s0Normal, { continuityBeep: true }).verdict, 'FAIL');
  assert.equal(evaluateBringupMeasurement(s0Normal, { measuredValue: 2 }).verdict, 'FAIL');
  assert.equal(evaluateBringupMeasurement(s0Normal, { measuredValue: 120 }).verdict, 'PASS');

  // Unspecified rail VCC_AUX MUST return MANUAL (never PASS/FAIL) when numeric value is entered
  const itemAux = board.items.find((i) => i.stage === 1 && i.net === 'VCC_AUX')!;
  assert.equal(itemAux.targetStatus, 'UNSPECIFIED');
  assert.equal(evaluateBringupMeasurement(itemAux, { measuredValue: 2.5 }).verdict, 'MANUAL');
  assert.equal(evaluateBringupMeasurement(itemAux, { measuredValue: 0 }).verdict, 'MANUAL');

  // Upstream fault lookup: failing 3V3 at 0V pulls upstream USB-C CC finding!
  const ft3v3 = lookupBringupFaultTree(board, item3v3, { measuredValue: 0 });
  assert.equal(ft3v3.faultMode, 'rail_zero_volt');
  assert.ok(ft3v3.relatedFindings.some((f) => f.ruleId === 'PROTO-USBC-CC-PULLDOWN'));
  assert.ok(ft3v3.steps.length >= 2);

  // Zero-width point estimate from powerOnModel (minV === maxV) falls back to ±5% reference band
  const planWithPointPom = buildBringupPlan({
    snapshot: snap,
    powerOnModel: {
      rails: [{ id: 'r1', net: 'USB_VBUS', voltageV: 5, minV: 5, maxV: 5, basis: 'point estimate' }],
    },
  });
  const vbusS1 = planWithPointPom.boards[0].items.find((i) => i.stage === 1 && i.net === 'USB_VBUS')!;
  assert.equal(vbusS1.thresholds.min, 4.75);
  assert.equal(vbusS1.thresholds.max, 5.25);
});

test('multi-board project reconstructs power topology offline per board with strict boardId isolation', () => {
  const multiSnap: BringupSnapshotLike = {
    projectName: 'DualBoardRig',
    boards: [
      {
        boardId: 'board-power',
        boardName: 'Power Board',
        components: [
          {
            designator: 'U1',
            partNumber: 'LM2596-5.0',
            footprint: 'TO-263',
            pins: [
              { number: '1', name: 'VIN', net: 'VIN_12V' },
              { number: '2', name: 'VOUT', net: '+5V' },
              { number: '3', name: 'GND', net: 'GND' },
            ],
          },
        ],
        nets: [
          { name: 'VIN_12V', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VIN' }] },
          { name: '+5V', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'VOUT' }] },
          { name: 'GND', pins: [{ designator: 'U1', pinNumber: '3', pinName: 'GND' }] },
        ],
      },
      {
        boardId: 'board-mcu',
        boardName: 'MCU Board',
        components: [
          {
            designator: 'U1',
            partNumber: 'AMS1117-3.3',
            footprint: 'SOT-223',
            pins: [
              { number: '3', name: 'VIN', net: '+5V' },
              { number: '2', name: 'VOUT', net: '3V3_MCU' },
              { number: '1', name: 'GND', net: 'GND' },
            ],
          },
        ],
        nets: [
          { name: '+5V', pins: [{ designator: 'U1', pinNumber: '3', pinName: 'VIN' }] },
          { name: '3V3_MCU', pins: [{ designator: 'U1', pinNumber: '2', pinName: 'VOUT' }] },
          { name: 'GND', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'GND' }] },
        ],
      },
    ],
  };

  const findings: BringupFindingLike[] = [
    {
      boardId: 'board-power',
      findingKey: 'pwr-f1',
      ruleId: 'ELEC-POWER-RAIL-SHORT-RESISTOR',
      severity: 'critical',
      title: 'Power board short',
      designators: ['U1'],
      nets: ['+5V'],
    },
    {
      boardId: 'board-mcu',
      findingKey: 'mcu-f1',
      ruleId: 'ELEC-CAP-DERATING',
      severity: 'high',
      title: 'MCU board cap',
      designators: ['U1'],
      nets: ['3V3_MCU'],
    },
  ];

  const plan = buildBringupPlan({ snapshot: multiSnap, findings });
  assert.equal(plan.multiBoard, true);
  assert.equal(plan.boards.length, 2);

  const bPwr = plan.boards[0];
  const bMcu = plan.boards[1];
  assert.equal(bPwr.boardId, 'board-power');
  assert.equal(bMcu.boardId, 'board-mcu');
  assert.equal(bPwr.topologySource, 'offline_reconstructed');
  assert.equal(bMcu.topologySource, 'offline_reconstructed');

  // Rails strictly isolated per board
  assert.deepEqual(bPwr.rails.map((r) => r.net), ['VIN_12V', '+5V']);
  assert.deepEqual(bMcu.rails.map((r) => r.net), ['+5V', '3V3_MCU']);

  // Findings strictly isolated per board even though both have U1 and +5V
  assert.deepEqual(bPwr.findings.map((f) => f.findingKey), ['pwr-f1']);
  assert.deepEqual(bMcu.findings.map((f) => f.findingKey), ['mcu-f1']);

  // Item IDs do not collide across boards
  const pwrIds = new Set(bPwr.items.map((i) => i.id));
  for (const item of bMcu.items) {
    assert.equal(pwrIds.has(item.id), false, `item ID collision across boards: ${item.id}`);
  }
});

test('Stage 2 covers crystals, reset/boot, I2C, USB, UART, SPI, and CAN/RS-485', () => {
  const snap: BringupSnapshotLike = {
    projectName: 'FullInterfaceMcu',
    components: [
      {
        designator: 'Y1',
        partNumber: '8MHz Crystal',
        value: '8MHz',
        footprint: 'HC49',
        pins: [
          { number: '1', name: 'X1', net: 'OSC_IN' },
          { number: '2', name: 'X2', net: 'OSC_OUT' },
        ],
      },
      {
        designator: 'C1',
        partNumber: '20pF',
        value: '20pF',
        footprint: 'C0603',
        pins: [
          { number: '1', name: '1', net: 'OSC_IN' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        designator: 'R_RST',
        partNumber: '10k',
        value: '10k',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'NRST' },
        ],
      },
      {
        designator: 'R_I2C',
        partNumber: '4.7k',
        value: '4.7k',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'I2C1_SDA' },
        ],
      },
      {
        designator: 'U_CAN',
        partNumber: 'TJA1050',
        footprint: 'SOIC-8',
        pins: [
          { number: '6', name: 'CANL', net: 'CAN_L' },
          { number: '7', name: 'CANH', net: 'CAN_H' },
        ],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ designator: 'R_RST', pinNumber: '1', pinName: '1' }, { designator: 'R_I2C', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [{ designator: 'C1', pinNumber: '2', pinName: '2' }] },
      { name: 'OSC_IN', pins: [{ designator: 'Y1', pinNumber: '1', pinName: 'X1' }, { designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: 'OSC_OUT', pins: [{ designator: 'Y1', pinNumber: '2', pinName: 'X2' }] },
      { name: 'NRST', pins: [{ designator: 'R_RST', pinNumber: '2', pinName: '2' }] },
      { name: 'I2C1_SDA', pins: [{ designator: 'R_I2C', pinNumber: '2', pinName: '2' }] },
      { name: 'I2C1_SCL', pins: [] },
      { name: 'USB_DP', pins: [] },
      { name: 'UART1_TX', pins: [] },
      { name: 'SPI1_SCK', pins: [] },
      { name: 'CAN_H', pins: [{ designator: 'U_CAN', pinNumber: '7', pinName: 'CANH' }] },
      { name: 'CAN_L', pins: [{ designator: 'U_CAN', pinNumber: '6', pinName: 'CANL' }] },
    ],
  };

  const plan = buildBringupPlan({ snapshot: snap });
  const s2 = plan.boards[0].items.filter((i) => i.stage === 2);
  const kinds = new Set(s2.map((i) => i.kind));
  assert.ok(kinds.has('clock_check'));
  assert.ok(kinds.has('reset_boot_check'));
  assert.ok(kinds.has('i2c_check'));
  assert.ok(kinds.has('usb_check'));
  assert.ok(kinds.has('uart_check'));
  assert.ok(kinds.has('spi_check'));
  assert.ok(kinds.has('can_rs485_check'));

  const xtal = s2.find((i) => i.kind === 'clock_check')!;
  assert.equal(evaluateBringupMeasurement(xtal, { measuredValue: 8.0 }).verdict, 'PASS');
  assert.equal(evaluateBringupMeasurement(xtal, { measuredValue: 0 }).verdict, 'FAIL');

  const sda = s2.find((i) => i.net === 'I2C1_SDA')!;
  assert.equal(sda.targetStatus, 'SPECIFIED');
  assert.equal(evaluateBringupMeasurement(sda, { measuredValue: 3.28 }).verdict, 'PASS');

  const scl = s2.find((i) => i.net === 'I2C1_SCL')!;
  assert.equal(scl.targetStatus, 'UNSPECIFIED');
  assert.equal(evaluateBringupMeasurement(scl, { measuredValue: 3.28 }).verdict, 'MANUAL');
});

test('Markdown & JSON export round-trips mixed verdicts and redacts local paths & secrets', () => {
  const snap: BringupSnapshotLike = {
    projectName: 'C:\\Users\\Alice\\SecretBoard\\Rev3',
    components: [
      {
        designator: 'TP1',
        partNumber: 'TestPoint',
        pins: [{ number: '1', name: '1', net: '3V3' }],
      },
      {
        designator: 'U1',
        partNumber: 'MCU',
        pins: [{ number: '1', name: 'VDD', net: 'VCC_AUX' }],
      },
    ],
    nets: [
      { name: '3V3', pins: [{ designator: 'TP1', pinNumber: '1', pinName: '1' }] },
      { name: 'VCC_AUX', pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'GND', pins: [] },
    ],
    pcbPads: [
      { designator: 'TP1', pinNumber: '1', net: '3V3', layer: 1, xMil: 200, yMil: 300, padWidthMil: 40, padHeightMil: 40 },
    ],
  };

  const plan = buildBringupPlan({ snapshot: snap, sourceHash: 'abcdef1234567890' });
  const board = plan.boards[0];
  const s0_3v3 = board.items.find((i) => i.stage === 0 && i.net === '3V3')!;
  const s1_3v3 = board.items.find((i) => i.stage === 1 && i.net === '3V3')!;
  const s1_aux = board.items.find((i) => i.stage === 1 && i.net === 'VCC_AUX')!;

  const measurements: Record<string, BringupMeasurement> = {
    [s0_3v3.id]: { measuredValue: 250, note: 'normal cold resistance' },
    [s1_3v3.id]: { measuredValue: 0, note: 'failed with sk-secret1234567890 at C:\\Users\\Alice\\log.txt' },
    [s1_aux.id]: { measuredValue: 1.85, note: 'manual check' },
  };

  const progress = summarizeBringupProgress(board, measurements);
  assert.equal(progress.pass, 1);
  assert.equal(progress.fail, 1);
  assert.equal(progress.manual, 1);
  assert.ok(progress.pending >= 1);

  const md = renderBringupMarkdown(plan, measurements, { exportedAt: '2026-12-25T12:00:00.000Z' });
  assert.ok(md.includes('Stage 0'));
  assert.ok(md.includes('Stage 1'));
  assert.ok(md.includes('`PASS`'));
  assert.ok(md.includes('`FAIL`'));
  assert.ok(md.includes('`MANUAL`'));
  assert.ok(md.includes('异常项离线故障树反查'));
  assert.doesNotMatch(md, /sk-secret1234567890|Users\\Alice/);

  const jsonStr = serializeBringupJson(plan, measurements, { exportedAt: '2026-12-25T12:00:00.000Z' });
  assert.doesNotMatch(jsonStr, /sk-secret1234567890|Users\\Alice/);
  const parsed = JSON.parse(jsonStr) as {
    schemaVersion: string;
    boards: Array<{ items: Array<{ id: string; evaluation: { verdict: string }; faultTree?: { faultMode: string } }> }>;
  };
  assert.equal(parsed.schemaVersion, '1.0');
  const failedItem = parsed.boards[0].items.find((x) => x.id === s1_3v3.id)!;
  assert.equal(failedItem.evaluation.verdict, 'FAIL');
  assert.equal(failedItem.faultTree?.faultMode, 'rail_zero_volt');
});

test('real repository fixture (examples/case2-mcu-board/snapshot.json) builds 3-stage plan cleanly', () => {
  const raw = JSON.parse(readFileSync(resolve('examples/case2-mcu-board/snapshot.json'), 'utf8')) as BringupSnapshotLike;
  const plan = buildBringupPlan({ snapshot: raw });
  assert.equal(plan.boards.length, 1);
  const board = plan.boards[0];
  assert.equal(board.status, 'READY');
  assert.ok(board.rails.length >= 1, 'real MCU board should detect power rails');
  assert.ok(board.items.some((i) => i.stage === 0), 'should contain Stage 0 items');
  assert.ok(board.items.some((i) => i.stage === 1), 'should contain Stage 1 items');
});
