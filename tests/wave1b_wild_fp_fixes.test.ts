// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { BoardNets } from '../src/collector/schematicNetSolver.ts';
import { matchDatasheetProfile } from '../src/datasheet/profileLoader.ts';

function part(designator: string, partNumber: string, pins: Record<string, string> = {}): ProjectComponent {
  return { designator, uniqueId: designator, partNumber, displayName: partNumber, value: partNumber,
    pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
function board(...components: ProjectComponent[]): ProjectSnapshot {
  const nets = new BoardNets();
  for (const c of components) for (const pin of c.pins) nets.add(pin, c.uniqueId, c.designator, 'global');
  return { projectName: 'wild', capturedAt: '2026-12-29', netlistSource: 'jlceda_netlist_v2', components, nets: nets.finish(),
    schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [], pcbDrcState: 'passed', pcbDrcItems: [] };
}
const pad = (designator: string, pinNumber: string, net: string) => ({ designator, pinNumber, net, layer: 1, xMil: 0, yMil: 0 });
const hits = (s: ProjectSnapshot, rule: string) => runDeterministicAudit(s).filter(f => f.ruleId === rule);
const mcu = (rail: string) => part('U1', 'STM32F103C8T6', { VDD: rail, GND: 'GND', PA1: 'ADC_POW' });

test('numeric part boundaries preserve package suffixes and bind the correct feedback reference', () => {
  const profile = (mpn: string) => matchDatasheetProfile(part('U1', mpn));
  assert.equal(profile('TPS54302DDCR')?.fbVrefV, 0.596);
  for (const mpn of ['TPS5430DDA', 'TPS5450DDA', 'TPS5450-Q1']) assert.equal(profile(mpn)?.fbVrefV, 1.221);
  for (const mpn of ['TPS54502', 'STM32F1030', 'FAKETPS5450']) assert.equal(profile(mpn), undefined);
  assert.equal(profile('STM32F103C8T6')?.profileId, 'STM32F1-MCU');
});

test('feedback comparison requires a ground-referenced converter', () => {
  const check = (GND: string) => hits(board(part('U1', 'TPS54302DDCR', { GND, VIN: '12V', FB: 'FB' }),
    part('R1', '10k', { 1: '5V', 2: 'FB' }), part('R2', '10k', { 1: 'FB', 2: 'GND' })), 'ELEC-BUCK-FB-VOUT-MISMATCH');
  assert.equal(check('GND')[0]?.conclusion, 'FAIL');
  assert.equal(check('VEE_5V').length, 0);
});

test('only solver-qualified scopes joined on their original PCB label are equivalent', () => {
  function shorts(a: string, b: string, pcb: string) {
    const s = board(part('U1', 'A', { IO: a }), part('U2', 'B', { IO: b }));
    const scoped = new BoardNets();
    s.components.forEach((c, i) => scoped.add(c.pins[0], c.uniqueId, c.designator, 'P' + (i + 1)));
    s.nets = scoped.finish();
    s.pcbPads = [pad('U1', '1', pcb), pad('U2', '1', pcb)];
    return hits(s, 'SYNC-SCH-PCB-NETLIST').filter(f => f.conclusion === 'FAIL');
  }
  assert.equal(shorts('CHIP_EN', 'CHIP_EN', 'CHIP_EN').length, 0);
  assert.equal(shorts('VIN_ADC', 'VIN_ADC', 'OTHER').length, 1);
  assert.equal(shorts('VIN_ADC@P1', 'VIN_ADC@P2', 'VIN_ADC').length, 1);
  assert.equal(shorts('3V3', '5V', '3V3').length, 1);
});

test('PCB pad evidence downgrades only the matching open pin and never proves continuity', () => {
  const s = board(part('U1', 'STM32F103C8T6', { VDD: '', GND: '', PA1: 'ADC' }), part('R1', '10k', { 1: 'ADC', 2: '' }));
  const ic = 'ELEC-IC-UNCONNECTED-POWER', passive = 'ELEC-PASSIVE-SINGLE-ENDED-OPEN';
  assert.equal(hits(s, ic)[0]?.conclusion, 'FAIL');
  assert.equal(hits(s, passive)[0]?.conclusion, 'FAIL');
  s.pcbPads = [pad('U1', '1', '3V3'), pad('R1', '2', 'GND')];
  assert.deepEqual(hits(s, ic).map(f => f.conclusion).sort(), ['FAIL', 'RISK']);
  assert.equal(hits(s, passive)[0]?.conclusion, 'RISK');
  s.pcbPads.push(pad('U1', '2', 'GND'), pad('R1', '2', 'OTHER'));
  assert.deepEqual(hits(s, ic).map(f => f.conclusion), ['RISK']);
  assert.equal(hits(s, passive)[0]?.conclusion, 'FAIL');
});

test('ADC divider screens safe bias but retains a high divider, DNP and lone pull-up', () => {
  const check = (...extra: ProjectComponent[]) => hits(board(mcu('3V3'), part('R4', '100k', { 1: 'ADC_POW', 2: '12V' }), ...extra), 'ELEC-BACKFEED-PATH');
  const bottom = (value: string) => part('R2', value, { 1: 'GND', 2: 'ADC_POW' });
  assert.equal(check(bottom('24k')).length, 0);
  assert.match(check(bottom('100k'))[0].title, /6V/);
  assert.equal(check({ ...bottom('24k'), addIntoBom: false }).length, 1);
  assert.equal(check().length, 1);
});

test('LED series resistor remains visible past an enable input but a GPIO can drive directly', () => {
  const check = (pin: string) => hits(board(part('LED5', 'LED', { A: 'NODE', K: 'GND' }),
    part('R38', '10k', { 1: '5V', 2: 'NODE' }), part('U19', 'LGS5148', { [pin]: 'NODE', VIN: '5V', GND: 'GND' })), 'ELEC-LED-CURRENT-LIMIT');
  assert.equal(check('EN').length, 0);
  assert.equal(check('GPIO')[0]?.conclusion, 'RISK');
});

test('one generic supply warning per unresolved rated rail, with fixed LDO and attribute controls', () => {
  const generic = (...parts: ProjectComponent[]) => hits(board(...parts), 'PWR-GENERIC-RAIL-UNSPECIFIED');
  const warnings = generic(mcu('VCC'), part('U2', 'STM32F103C8T6', { VDD: 'VCC' }));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].conclusion, 'RISK');
  assert.deepEqual(warnings[0].designators.sort(), ['U1', 'U2']);
  assert.equal(generic(mcu('VDD')).length, 1);
  assert.equal(generic(mcu('3V3')).length, 0);
  assert.equal(generic(part('U9', 'unknown', { VDD: 'VCC' })).length, 0);
  assert.equal(generic({ ...mcu('VCC'), supplyVoltage: '3.3V' }).length, 0);
  assert.equal(generic(mcu('VCC'), part('U2', 'AMS1117-3.3', { IN: '5V', OUT: 'VCC', GND: 'GND' })).length, 0);
});

test('generic rail respects a fixed-output catalog attribute and a DC filter, but not a capacitor', () => {
  const check = (source: ProjectComponent) => hits(board(mcu('VCC'), source), 'PWR-GENERIC-RAIL-UNSPECIFIED');
  const regulator = part('U8', 'UNKNOWN', { IN: '5V', OUT: 'VCC', GND: 'GND' });
  assert.equal(check({ ...regulator, description: 'Output Type:Fixed Output Voltage:3.3V' }).length, 0);
  assert.equal(check({ ...regulator, description: 'Output Type:Adjustable Output Voltage:3.3V' }).length, 1);
  assert.equal(check(part('L5', 'Ferrite bead', { 1: '3V3', 2: 'VCC' })).length, 0);
  assert.equal(check(part('C1', '100nF', { 1: '3V3', 2: 'VCC' })).length, 1);
});
