// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot, ProjectNet } from '../src/collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES as profiles } from '../src/datasheet/builtinProfiles.ts';
import { matchDatasheetProfile } from '../src/datasheet/profileLoader.ts';
import { validateProjectDatasheetProfile } from '../src/datasheet/profileValidation.ts';
import { runCrossDatasheetChecks } from '../src/datasheet/ruleExecutor.ts';
import type { NamedSupplyProfile } from '../src/datasheet/wave1_hot_profiles.ts';

function part(partNumber: string, pins: Record<string, string> = {}, designator = 'U1'): ProjectComponent {
  return { partNumber, designator, uniqueId: designator, displayName: partNumber,
    pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
const passive = (ref: string, value: string, a: string, b: string) => ({ ...part(value, { 1: a, 2: b }, ref), value });
function board(...components: ProjectComponent[]): ProjectSnapshot {
  const nets = new Map<string, ProjectNet['pins']>();
  for (const c of components) for (const p of c.pins) {
    if (!p.net) continue;
    const pins = nets.get(p.net) ?? [];
    pins.push({ uniqueId: c.uniqueId, designator: c.designator, pinName: p.name, pinNumber: p.number });
    nets.set(p.net, pins);
  }
  return { components, nets: Array.from(nets, ([name, pins]) => ({ name, pins })),
    capturedAt: '', projectName: 'pin checks', netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: false, schDrcStrictPassed: false, schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [] };
}
const check = (...parts: ProjectComponent[]) => runCrossDatasheetChecks(board(...parts)).map(f => f.ruleId);
const audit = (...parts: ProjectComponent[]) => runDeterministicAuditWithCoverage(board(...parts), { stages: ['SCH'] }).findings;
const match = (mpn: string) => matchDatasheetProfile(part(mpn))?.profileId;
const added = profiles.filter((p): p is NamedSupplyProfile => 'rails' in p);

test('Wave 1: every ordering code matches exactly one profile with cited, named-pin limits', () => {
  assert.equal(profiles.length, 224);
  assert.equal(new Set(profiles.map(p => p.profileId)).size, profiles.length);
  assert.equal(added.length, 129);
  for (const p of added) {
    assert.equal(validateProjectDatasheetProfile(p).ok, true, p.profileId);
    assert.match(p.documentSource!, /^https:\/\//);
    assert.ok(p.pinRules!.length >= 2 && p.pinRules!.every(r => !r.pinNumber && r.sectionRef));
    assert.ok(p.rails.every(([names, low, high]) => names && low < high));
    for (const mpn of p.exactPartNumbers!) {
      assert.deepEqual(profiles.filter(x => new RegExp(x.partNumberRegex, 'i').test(mpn)).map(x => x.profileId), [p.profileId], mpn);
      assert.equal(match(mpn.toLowerCase()), p.profileId, mpn);
    }
    const mpn = p.exactPartNumbers![0];
    assert.equal(match(mpn + '-FAKE999'), undefined, mpn);
    assert.equal(matchDatasheetProfile({ ...part(mpn), manufacturer: 'UnknownVendorXYZ' }), undefined);
    assert.equal(matchDatasheetProfile({ ...part(mpn), manufacturer: p.manufacturer }), p, mpn);
    for (const lcscId of p.lcscIds ?? []) {
      assert.equal(matchDatasheetProfile({ ...part(mpn), lcscId }), p);
      assert.equal(matchDatasheetProfile({ ...part('OTHER99'), lcscId }), undefined);
    }
    const ground = p.pinRules![1].pinNameRegex.slice(4, -2).split('|')[0];
    assert.ok(check(part(mpn, { [ground]: '' })).includes('DS-RETURN-OPEN'), mpn);
    for (const [names] of p.rails) {
      const pin = names.split('|')[0].replace('[+]', '+');
      const overvoltage = part(mpn, { [pin]: '60V', [ground]: 'GND' });
      assert.ok(check(overvoltage).includes('DS-PIN-SUPPLY-RANGE'), mpn + ':' + pin);
    }
  }
});

test('Wave 1: adjacent models, modules, unknown revisions and low-voltage flashes stay separate', () => {
  assert.equal(match('STM32F103C8T6'), 'STM32F1-MCU');
  assert.equal(match('STM32F405RGT6'), 'STM32F4-MCU');
  assert.equal(match('TJA1050T'), 'TJA1050-CAN');
  assert.equal(match('SN65HVD230DR'), 'SN65HVD230-CAN');
  for (const mpn of ['CH340XYZ', 'W25Q128JW', 'W25Q64FW', 'ESP32-S3-WROOM-12', 'TXS0108EX', 'LM3930', 'MAX4850']) {
    assert.equal(match(mpn), undefined, mpn);
  }
  assert.equal(matchDatasheetProfile({ ...part('BME280'), displayName: 'BME280 module' }), undefined);
  assert.equal(match('ESP32-S3-WROOM-1-N8R8'), 'ESP32-S3-WROOM-1-MOD');
  assert.equal(matchDatasheetProfile({ ...part('ESP32-S3-WROOM-1-N16R8'), lcscId: 'C2913202', manufacturer: 'Espressif' })?.profileId,
    'ESP32-S3-WROOM-1-MOD');
});

test('Wave 1: VCAP supply shorts, correct 2.2 µF returns and missing or wrong values', () => {
  for (const mpn of ['STM32F405RGT6', 'STM32F407VET6']) {
    const bad = part(mpn, { VDD: 'VCORE_BOARD', VCAP_1: 'VCORE_BOARD', VCAP_2: '3V3' });
    assert.equal(check(bad).filter(r => r === 'DS-VCAP-RAIL').length, 2);
    const good = part(mpn, { VCAP_1: 'CAP1', VCAP_2: 'CAP2' });
    const c = passive('C1', '2.2uF', 'CAP1', 'GND');
    assert.deepEqual(check(good, c, passive('C2', '2200nF', 'GND', 'CAP2')), []);
    assert.ok(check(good, c, passive('C2', '100nF', 'CAP2', 'GND')).includes('DS-EXTERNAL-CAP'));
    assert.ok(check(good, c).includes('DS-EXTERNAL-CAP'));
    assert.deepEqual(runCrossDatasheetChecks({ ...board(bad), netlistSource: 'canvas_fallback' }), []);
  }
});

test('Wave 1: CH340 V3 follows the VCC mode, including DNP and zero-ohm straps', () => {
  for (const suffix of ['C', 'N', 'E', 'K']) {
    const uart = (VCC: string, V3: string) => part('CH340' + suffix, { VCC, V3 });
    assert.ok(check(uart('5V', '5V')).includes('DS-CH340-V3-WRONG-NET'));
    assert.deepEqual(check(uart('5V', 'LDO'), passive('C1', '100nF', 'LDO', 'GND')), []);
    assert.ok(check(uart('5V', 'LDO')).includes('DS-EXTERNAL-CAP'));
    assert.deepEqual(check(uart('3V3', '3V3')), []);
    assert.ok(check(uart('3V3', '')).includes('DS-CH340-V3-LINK'));
    const link = passive('R1', '0R', '3V3', 'LDO');
    assert.deepEqual(check(uart('3V3', 'LDO'), link), []);
    assert.ok(check(uart('3V3', 'LDO'), { ...link, addIntoBom: false }).includes('DS-CH340-V3-LINK'));
  }
});

test('Wave 1: motor sleep and charge-pump capacitors use the correct return', () => {
  assert.ok(check(part('DRV8833', { nSLEEP: '' })).includes('DS-DRV8833-NSLEEP-INVALID'));
  const drv = part('DRV8833', { nSLEEP: 'RUN', VINT: 'INT', VM: '5V', VCP: 'CP' });
  const bypass = passive('C1', '2.2uF', 'INT', 'GND');
  assert.deepEqual(check(drv, bypass, passive('C2', '10nF', 'CP', '5V')), []);
  assert.ok(check(drv, bypass, passive('C2', '10nF', 'CP', 'GND')).includes('DS-EXTERNAL-CAP'));
  for (const [mpn, value] of [['TPS5430', '10nF'], ['TPS5450', '10nF'], ['TPS54331', '100nF']]) {
    const buck = part(mpn, { BOOT: 'BST', PH: 'SW' });
    assert.ok(check(buck).includes('DS-EXTERNAL-CAP'));
    assert.deepEqual(check(buck, passive('C1', value, 'BST', 'SW')), []);
  }
});

test('Wave 1: LM393 collector pull-up can use a lower rail than VCC', () => {
  const cmp = part('LM393DR', { VCC: '12V', GND: 'GND', '1OUT': 'ALERT', '2OUT': '' });
  assert.deepEqual(check(cmp), ['DS-OPEN-COLLECTOR-PULLUP']);
  assert.deepEqual(check(cmp, passive('R1', '10k', 'ALERT', '3V3')), []);
  assert.ok(check(cmp, passive('R1', '10k', 'ALERT', 'GND')).includes('DS-OPEN-COLLECTOR-PULLUP'));
  assert.deepEqual(check(part('LM358', { '1OUT': 'ALERT', 'V+': '12V', 'V-': '-12V' })), []);
});

test('Wave 1: VDDIO, VBUS and high-side sense pins have independent limits', () => {
  assert.ok(check(part('BME280', { VDD: '5V' })).includes('DS-PIN-SUPPLY-RANGE'));
  assert.deepEqual(check(part('BME280', { VDD: '3V3', VDDIO: '1V2' })), []);
  assert.deepEqual(check(part('FUSB302B', { VDD: '3V3', VBUS: '20V' })), []);
  for (const [mpn, bad, good] of [['W25Q128JVSIQ', '5V', '3V3'], ['TJA1050', '3V3', '5V'], ['SN65HVD230', '5V', '3V3']]) {
    const hits = (VCC: string) => audit(part(mpn, { VCC, GND: 'GND' })).filter(f => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
    assert.ok(hits(bad).length, mpn);
    assert.equal(hits(good).length, 0, mpn);
  }
  const sense = (VS: string) => audit(part('INA226', { VS, GND: 'GND', 'IN+': '24V', 'IN-': '24V', VBUS: '24V' }))
    .filter(f => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
  assert.equal(sense('3V3').length, 0);
  assert.ok(sense('12V').length);
});

test('Wave 1: translator order is model-specific and isolation requires two separate domains', () => {
  const reversed = { VCCA: '3V3', VCCB: '2V5' };
  assert.ok(check(part('TXS0108EPWR', reversed)).includes('DS-TRANSLATOR-RAIL-ORDER'));
  assert.deepEqual(check(part('TXS0108E', { VCCA: '1V8', VCCB: '3V3' })), []);
  assert.deepEqual(check(part('74LVC1T45', reversed)), []);
  const short = (GND2: string, VCC2: string) => audit(part('ISO7741DWR', { VCC1: '3V3', GND1: 'GND', VCC2, GND2 }))
    .filter(f => f.ruleId === 'ELEC-ISOLATION-GROUND-SHORT');
  assert.equal(short('GND', '5V').length, 1);
  assert.equal(short('GND_ISO', '3V3').length, 1);
  assert.equal(short('GND_ISO', '5V_ISO').length, 0);
});

test('Wave 1: bootstrap networks accept damping, require a charging path and reject DNP bypasses', () => {
  const driver = part('IR2104S', { VB: 'BOOT', VS: 'SW', VCC: '12V', COM: 'GND' });
  const c = passive('C1', '100nF', 'BOOT', 'SW');
  const d = passive('D1', 'UF4007', '12V', 'BOOT');
  assert.deepEqual(check(driver, c, d), []);
  assert.deepEqual(check(driver, c), ['DS-BOOTSTRAP-DIODE']);
  assert.deepEqual(check(driver, { ...c, addIntoBom: false }, d), ['DS-EXTERNAL-CAP']);
  const buck = part('TPS54331DR', { BOOT: 'BST', PH: 'SW' });
  assert.deepEqual(check(buck, c, passive('R1', '4.7R', 'BST', 'BOOT')), []);
  assert.ok(check(buck, c, passive('R1', '1k', 'BST', 'BOOT')).includes('DS-EXTERNAL-CAP'));
});

test('Wave 1: C3 boot, RP2040 USB series termination and MPU6050 charge pump', () => {
  assert.deepEqual(check(part('ESP32-C3', { GPIO9: '3V3', GPIO8: 'GND' })), []);
  assert.deepEqual(check(part('ESP32-C3', { GPIO9: 'GND', GPIO8: 'GND' })), ['DS-C3-BOOT']);
  const pico = part('RP2040', { VREG_VIN: '3V3', VREG_VOUT: '1V1', USB_DP: 'DP', USB_DM: 'DM' });
  const caps = [passive('C1', '1uF', '3V3', 'GND'), passive('C2', '1uF', '1V1', 'GND')];
  assert.equal(check(pico, ...caps).filter(code => code === 'DS-RP2040-USB-SERIES').length, 2);
  assert.deepEqual(check(pico, ...caps, passive('R1', '27R', 'DP', 'DP_USB'), passive('R2', '27R', 'DM', 'DM_USB')), []);
  const imu = part('MPU-6050', { VDD: '3V3', VLOGIC: '1V8', REGOUT: 'REG', CPOUT: 'PUMP' });
  const reg = passive('C3', '100nF', 'REG', 'GND');
  assert.deepEqual(check(imu, reg), ['DS-EXTERNAL-CAP']);
  assert.deepEqual(check(imu, reg, passive('C4', '2.2nF', 'PUMP', 'GND')), []);
});

test('Wave 1: unknown values and incomplete observations do not become confirmed electrical failures', () => {
  const buck = part('TPS5430', { BOOT: 'BST', PH: 'SW' });
  const result = runCrossDatasheetChecks(board(buck, passive('C1', '?', 'BST', 'SW')));
  assert.equal(result[0]?.conclusion, 'UNKNOWN');
  assert.deepEqual(runCrossDatasheetChecks({ ...board(buck), uncertainPinKeys: ['U1.1'] }), []);
  assert.deepEqual(check(part('TXS0108E', { VCCA: 'RAIL_A', VCCB: 'RAIL_B' })), []);
});
