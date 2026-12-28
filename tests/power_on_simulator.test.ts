// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPowerOnSimulation } from '../src/analyzer/powerOnSimulator.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';

function makeSnapshot(partial: Partial<ProjectSnapshot>): ProjectSnapshot {
  return {
    projectName: partial.projectName ?? 'test-board',
    capturedAt: '2026-12-14T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: partial.components ?? [],
    nets: partial.nets ?? [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'pass',
    pcbDrcItems: [],
    ...partial,
  };
}

test('USB-C missing CC blocks VBUS by default and unblocks with forceVbusSupply', () => {
  const snapshot = makeSnapshot({
    projectName: 'usbc-test',
    components: [
      {
        uniqueId: 'j1',
        designator: 'J1',
        partNumber: 'TYPE-C-16P',
        displayName: 'USB Type-C sink',
        pins: [
          { number: 'A4', name: 'VBUS', net: 'VBUS_5V' },
          { number: 'A5', name: 'CC1', net: '' },
          { number: 'B5', name: 'CC2', net: '' },
          { number: 'A1', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'NE555P',
        displayName: 'NE555P',
        pins: [
          { number: '8', name: 'VCC', net: '3V3' },
          { number: '4', name: 'RESET', net: '' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: 'VBUS_5V', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: 'A4', pinName: 'VBUS' }] },
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '8', pinName: 'VCC' }] },
      { name: 'GND', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: 'A1', pinName: 'GND' }] },
    ],
  });
  const audit = runDeterministicAuditWithCoverage(snapshot, {});
  const blocked = buildPowerOnSimulation(snapshot, audit.findings, BUILTIN_DATASHEET_PROFILES);
  assert.equal(blocked.boardSummary.vbusBlockedByMissingCc, true);
  assert.equal(blocked.rails.find((r) => r.net === 'VBUS_5V')?.status, 'unpowered_cc');

  const forced = buildPowerOnSimulation(snapshot, audit.findings, BUILTIN_DATASHEET_PROFILES, undefined, {
    forceVbusSupply: true,
  });
  assert.equal(forced.boardSummary.vbusBlockedByMissingCc, false);
  assert.notEqual(forced.rails.find((r) => r.net === 'VBUS_5V')?.status, 'unpowered_cc');
});

test('STM32 VDDA 5V AbsMax and CH340 cross-voltage ESD back-powering arc map to correct phases', () => {
  const snapshot = makeSnapshot({
    projectName: 'mcu-faults',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '9', name: 'VDDA', net: '5V' },
          { number: '24', name: 'VDD', net: '3V3' },
          { number: '30', name: 'PA9', net: 'UART_TX' },
          { number: '44', name: 'BOOT0', net: '' },
          { number: '23', name: 'VSS', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u2',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: [
          { number: '16', name: 'VCC', net: '5V' },
          { number: '3', name: 'RXD', net: 'UART_TX' },
          { number: '4', name: 'V3', net: '' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '5V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '9', pinName: 'VDDA' }, { uniqueId: 'u2', designator: 'U2', pinNumber: '16', pinName: 'VCC' }] },
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '24', pinName: 'VDD' }] },
      { name: 'UART_TX', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '30', pinName: 'PA9' }, { uniqueId: 'u2', designator: 'U2', pinNumber: '3', pinName: 'RXD' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '23', pinName: 'VSS' }, { uniqueId: 'u2', designator: 'U2', pinNumber: '1', pinName: 'GND' }] },
    ],
  });
  const audit = runDeterministicAuditWithCoverage(snapshot, {});
  const sim = buildPowerOnSimulation(snapshot, audit.findings, BUILTIN_DATASHEET_PROFILES);

  assert.equal(sim.boardSummary.overallVerdict, 'DAMAGE_RISK');
  assert.ok(sim.events.some((e) => e.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && e.phase === 1));
  assert.ok(sim.events.some((e) => e.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && e.phase === 2));
  assert.ok(sim.edges.some((e) => e.kind === 'fault_backpower_esd' && e.phase === 2));
  assert.equal(sim.boardSummary.hasPcbGeometry, false);
  assert.ok(sim.boardSummary.pcbUnavailableReason);
});

test('AMS1117 thermal dissipation scales accurately with ambientTempC and loadScale', () => {
  const snapshot = makeSnapshot({
    projectName: 'ldo-thermal',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3',
        footprint: 'SOT-223',
        pins: [
          { number: '3', name: 'VIN', net: '12V' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: 'R0603',
        displayName: '1.5mΩ',
        value: '1.5mΩ',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: 'C0805',
        displayName: '10uF 10V',
        value: '10uF',
        ratedVoltage: '10V',
        pins: [
          { number: '1', name: '1', net: '12V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: '12V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '3', pinName: 'VIN' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '2', pinName: 'VOUT' }, { uniqueId: 'r1', designator: 'R1', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'GND' }, { uniqueId: 'r1', designator: 'R1', pinNumber: '2', pinName: '2' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '2', pinName: '2' }] },
    ],
  });
  const audit = runDeterministicAuditWithCoverage(snapshot, {});
  const simBase = buildPowerOnSimulation(snapshot, audit.findings, BUILTIN_DATASHEET_PROFILES, undefined, {
    ambientTempC: 25,
    loadScale: 1,
  });
  const simHot = buildPowerOnSimulation(snapshot, audit.findings, BUILTIN_DATASHEET_PROFILES, undefined, {
    ambientTempC: 55,
    loadScale: 2,
  });
  const ldoBase = simBase.nodes.find((n) => n.designator === 'U1')?.thermal;
  const ldoHot = simHot.nodes.find((n) => n.designator === 'U1')?.thermal;
  assert.ok(ldoBase && ldoBase.tjC !== null && ldoBase.powerW !== null);
  assert.ok(ldoHot && ldoHot.tjC !== null && ldoHot.powerW !== null);
  assert.ok(ldoHot.powerW > ldoBase.powerW * 1.9);
  assert.ok(ldoHot.tjC > ldoBase.tjC + 30);
  assert.ok(simBase.events.some((e) => e.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR' && e.phase === 0));
  assert.ok(simBase.events.some((e) => e.ruleId === 'DERATE-CAP-VOLTAGE' && e.phase === 0));
});

test('Large board folds healthy passives into rail summary pill', () => {
  const caps = Array.from({ length: 42 }, (_, i) => ({
    uniqueId: `c${i}`,
    designator: `C${i + 1}`,
    partNumber: 'C0402',
    displayName: '100nF',
    value: '100nF',
    ratedVoltage: '16V',
    pins: [
      { number: '1', name: '1', net: '3V3' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }));
  const snapshot = makeSnapshot({
    projectName: 'large-board',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '24', name: 'VDD', net: '3V3' },
          { number: '23', name: 'VSS', net: 'GND' },
        ],
      },
      ...caps,
    ],
    nets: [
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '24', pinName: 'VDD' }, ...caps.map((c) => ({ uniqueId: c.uniqueId, designator: c.designator, pinNumber: '1', pinName: '1' }))] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '23', pinName: 'VSS' }] },
    ],
  });
  const sim = buildPowerOnSimulation(snapshot, [], BUILTIN_DATASHEET_PROFILES);
  assert.equal(sim.boardSummary.overallVerdict, 'NOMINAL');
  assert.equal(sim.rails.find((r) => r.net === '3V3')?.healthyPassiveGroup?.count, 42);
  assert.equal(sim.nodes.length, 1); // Only U1 remains as first-class node
});

test('Manual railVoltageOverrides resolves unknown rail', () => {
  const snapshot = makeSnapshot({
    projectName: 'unknown-rail',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: [
          { number: '24', name: 'VDD', net: 'VDD_EXT' },
          { number: '23', name: 'VSS', net: 'GND' },
        ],
      },
    ],
    nets: [
      { name: 'VDD_EXT', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '24', pinName: 'VDD' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '23', pinName: 'VSS' }] },
    ],
  });
  const simUnknown = buildPowerOnSimulation(snapshot, [], BUILTIN_DATASHEET_PROFILES);
  assert.equal(simUnknown.rails.find((r) => r.net === 'VDD_EXT')?.voltageV, null);

  const simInjected = buildPowerOnSimulation(snapshot, [], BUILTIN_DATASHEET_PROFILES, undefined, {
    railVoltageOverrides: { VDD_EXT: 3.3 },
  });
  const r = simInjected.rails.find((x) => x.net === 'VDD_EXT');
  assert.equal(r?.voltageV, 3.3);
  assert.equal(r?.source, 'user_override');
});

test('Real STM32F103 MiniDev Rev1/Rev2 topology, bridge, headers, and human footprints', () => {
  const rev1Snap = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/rev1');
  const rev1Audit = runDeterministicAuditWithCoverage(rev1Snap, {});
  const rev1Sim = buildPowerOnSimulation(rev1Snap, rev1Audit.findings, BUILTIN_DATASHEET_PROFILES);

  assert.equal(rev1Sim.nodes.find((n) => n.designator === 'USB1')?.category, 'source');
  assert.equal(rev1Sim.nodes.find((n) => n.designator === 'D1')?.category, 'bridge');
  assert.equal(rev1Sim.nodes.find((n) => n.designator === 'U3')?.category, 'regulator');
  for (const h of ['J1', 'J2', 'J3']) {
    assert.equal(rev1Sim.nodes.find((n) => n.designator === h)?.category, 'header');
  }
  assert.ok(rev1Sim.edges.some((e) => e.fromId === 'rail:VBUS_5V' && e.toId === 'comp:D1'));
  assert.ok(rev1Sim.edges.some((e) => e.fromId === 'comp:D1' && e.toId === 'rail:+5V'));
  assert.ok(rev1Sim.edges.some((e) => e.kind === 'fault_backpower_esd'));
  assert.match(rev1Sim.pcbGeometry?.components.find((c) => c.designator === 'U1')?.footprint ?? '', /LQFP-48/);
  assert.match(rev1Sim.pcbGeometry?.components.find((c) => c.designator === 'U3')?.footprint ?? '', /SOT-223/);
  assert.match(rev1Sim.pcbGeometry?.components.find((c) => c.designator === 'U2')?.footprint ?? '', /SOP-16/);
  assert.ok(rev1Sim.pcbGeometry);
  for (const c of rev1Sim.pcbGeometry.components) {
    assert.ok(c.xMil >= rev1Sim.pcbGeometry.outlineMil.minX && c.xMil <= rev1Sim.pcbGeometry.outlineMil.maxX);
    assert.ok(c.yMil >= rev1Sim.pcbGeometry.outlineMil.minY && c.yMil <= rev1Sim.pcbGeometry.outlineMil.maxY);
  }

  const rev2Snap = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/rev2');
  const rev2Audit = runDeterministicAuditWithCoverage(rev2Snap, {});
  const rev2Sim = buildPowerOnSimulation(rev2Snap, rev2Audit.findings, BUILTIN_DATASHEET_PROFILES);
  assert.equal(rev2Sim.events.length, 0);
  assert.equal(rev2Sim.boardSummary.overallVerdict, 'NOMINAL');
});
