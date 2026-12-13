// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  findUncoveredActiveIcs,
  renderDatasheetExtractionPrompt,
  validateDatasheetDraft,
} from '../src/datasheet/draftValidator.ts';

function makeMixedBoardSnapshot(): ProjectSnapshot {
  return {
    projectName: 'motor-sensor-board',
    capturedAt: '2026-12-08T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_stm32',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        footprint: 'LQFP-48',
        pins: [
          { number: '1', name: 'VDD', net: '+3V3' },
          { number: '2', name: 'VSS', net: 'GND' },
          { number: '44', name: 'BOOT0', net: 'GND' },
          { number: '3', name: 'PA0', net: 'SIG1' },
        ],
      },
      {
        uniqueId: 'u_drv8833',
        designator: 'U4',
        partNumber: 'DRV8833PWPR',
        displayName: 'DRV8833PWPR Dual H-Bridge',
        footprint: 'HTSSOP-16',
        pins: [
          { number: '1', name: 'nSLEEP', net: '' },
          { number: '12', name: 'VM', net: '+5V' },
          { number: '13', name: 'GND', net: 'GND' },
          { number: '17', name: 'EP', net: '' },
        ],
      },
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: '0603WAF1002T5E',
        displayName: '10kΩ',
        footprint: 'R0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'j1',
        designator: 'J1',
        partNumber: 'HDR-1x4',
        displayName: 'Header 4P',
        footprint: 'HDR-2.54-4P',
        pins: [
          { number: '1', name: '1', net: '+5V' },
          { number: '2', name: '2', net: 'GND' },
          { number: '3', name: '3', net: 'SIG1' },
          { number: '4', name: '4', net: '' },
        ],
      },
    ],
    nets: [
      { name: '+3V3', pins: [{ uniqueId: 'u_stm32', designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: '+5V', pins: [{ uniqueId: 'u_drv8833', designator: 'U4', pinNumber: '12', pinName: 'VM' }] },
      { name: 'GND', pins: [{ uniqueId: 'u_drv8833', designator: 'U4', pinNumber: '13', pinName: 'GND' }] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

test('DS-DRAFT-01: findUncoveredActiveIcs ignores covered builtin ICs, passives, and headers; surfaces unknown active IC', () => {
  const snap = makeMixedBoardSnapshot();
  // DRV8833 is now built-in; use an uncovered stepper driver to verify gap detection
  snap.components[1].partNumber = 'TMC2209LA';
  snap.components[1].displayName = 'TMC2209LA Stepper Driver';
  const gaps = findUncoveredActiveIcs(snap);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].designator, 'U4');
  assert.equal(gaps[0].partNumber, 'TMC2209LA');
  assert.equal(gaps[0].suggestedFileName, 'datasheets/tmc2209la.json');

  const prompt = renderDatasheetExtractionPrompt(gaps[0]);
  assert.match(prompt, /TMC2209LA/);
  assert.match(prompt, /sourceQuote/);
  assert.match(prompt, /datasheet validate/);
});

test('DS-DRAFT-02: validateDatasheetDraft catches physics inversion and missing quotes in strict mode', () => {
  const badPhysics = {
    profileId: 'DRV8833-BAD',
    partNumberRegex: 'DRV8833',
    summary: 'DRV8833 motor driver',
    voltageConstraints: {
      operatingRange: { min: 2.7, max: 12.0, source: 'TI SLVSAR1 §6.3' },
      absoluteMaximum: { min: -0.3, max: 11.8, source: 'TI SLVSAR1 §6.1' },
    },
    pinRules: [
      {
        pinNameRegex: '^nSLEEP$',
        mustNotFloat: true,
        severity: 'high',
        ruleCode: 'DS-DRV8833-NSLEEP-FLOAT',
        sectionRef: 'TI SLVSAR1 §7.3.4',
        title: 'DRV8833 nSLEEP floating',
        requirement: 'Drive nSLEEP high to enable device.',
        suggestion: 'Pull nSLEEP to logic high or MCU GPIO.',
      },
    ],
  };

  const res = validateDatasheetDraft({ rawProfile: badPhysics, strictQuotes: true });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('物理边界冲突')));
  assert.ok(res.errors.some((e) => e.includes('sourceQuote')));
});

test('DS-DRAFT-03: validateDatasheetDraft performs real-board pin dry-run preview and flags hallucinated pin names', () => {
  const snap = makeMixedBoardSnapshot();
  const draft = {
    profileId: 'DRV8833-CUSTOM',
    partNumberRegex: 'DRV8833',
    summary: 'TI DRV8833 Dual H-Bridge Motor Driver (2.7V–10.8V)',
    voltageConstraints: {
      operatingRange: { min: 2.7, max: 10.8, source: 'TI SLVSAR1 §6.3' },
      absoluteMaximum: { min: -0.3, max: 11.8, source: 'TI SLVSAR1 §6.1' },
    },
    pinRules: [
      {
        pinNameRegex: '^nSLEEP$',
        mustNotFloat: true,
        severity: 'high',
        ruleCode: 'DS-DRV8833-NSLEEP-FLOAT',
        sectionRef: 'TI SLVSAR1 §7.3.4',
        sourceQuote: 'nSLEEP has an internal pulldown resistor; drive logic high to enable outputs.',
        title: 'DRV8833 nSLEEP 引脚悬空将锁定在休眠态',
        requirement: 'nSLEEP 悬空会被内部下拉拉低导致电机驱动无输出。',
        suggestion: '将 nSLEEP 经上拉接逻辑电源或接至 MCU 控制引脚。',
      },
      {
        pinNameRegex: '^FAKE_HALLUCINATED_PIN$',
        mustNotFloat: true,
        severity: 'medium',
        ruleCode: 'DS-DRV8833-FAKE',
        sectionRef: 'TI SLVSAR1 §9.9',
        sourceQuote: 'hallucinated quote',
        title: 'Fake rule',
        requirement: 'Fake',
        suggestion: 'Fake',
      },
    ],
  };

  const res = validateDatasheetDraft({ rawProfile: draft, snapshot: snap, strictQuotes: true });
  assert.equal(res.ok, true);
  assert.equal(res.matchedComponents.length, 1);
  assert.equal(res.matchedComponents[0].designator, 'U4');
  // Real pin matched and dry-run finding previewed!
  assert.ok(res.dryRunFindings.some((f) => f.ruleId === 'DS-DRV8833-NSLEEP-FLOAT'));
  // Hallucinated pin name caught immediately as 0-match warning!
  assert.deepEqual(res.unmatchedPinRules, ['DS-DRV8833-FAKE']);
  assert.ok(res.warnings.some((w) => w.includes('警惕 AI 编造引脚名')));
});
