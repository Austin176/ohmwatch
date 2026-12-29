// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { RULE_CONTRACTS } from '../src/analyzer/ruleContract.ts';

function part(designator: string, partNumber: string, connections: string[], value?: string): ProjectComponent {
  return { designator, uniqueId: designator, partNumber, displayName: partNumber, value,
    pins: connections.map((s, i) => {
      const [name, net] = s.split(':');
      return { number: String(i + 1), name: net !== undefined ? name : String(i + 1), net: net ?? name };
    }) };
}
function snapshot(components: ProjectComponent[]): ProjectSnapshot {
  const map = new Map<string, ProjectNet['pins']>();
  for (const c of components) for (const p of c.pins) {
    if (!p.net) continue;
    const list = map.get(p.net) ?? [];
    list.push({ designator: c.designator, uniqueId: c.uniqueId, pinNumber: p.number, pinName: p.name });
    map.set(p.net, list);
  }
  return {
    capturedAt: '2026-12-29T00:00:00Z', projectName: 'Wave1', projectUuid: 'w1', boardName: 'A',
    netlistSource: 'jlceda_netlist_v2', schDrcPassed: true, schDrcStrictPassed: true, schDrcDegraded: false,
    schDrcItems: [], pcbDrcState: 'empty', pcbDrcItems: [], components,
    nets: [...map].map(([name, pins]) => ({ name, pins })),
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
  };
}

type Fixture = [string, ProjectComponent[], RegExp?, RegExp?];
const spi = 'PROTO-SPI-CS-CONFLICT';
function cases(id: string, fixtures: Fixture[]) {
  for (const [name, parts, evidence, remedy] of fixtures) test(`${id} / ${name}`, () => {
    const result = runDeterministicAuditWithCoverage(snapshot(parts), { stages: ['SCH'] });
    const active = result.findings.filter(f => f.ruleId === id);
    const shadow = (result.coverage.shadowFindings ?? []).filter(f => f.ruleId === id);
    const hits = active;
    assert.equal(shadow.length, 0);
    assert.equal(hits.length, evidence ? 1 : 0);
    if (id === 'PROTO-UART-UNCROSSED') assert.ok(!result.findings.some(f => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT'));
    if (!evidence) return;
    const hit = hits[0];
    assert.ok(hit.nets.length && hit.designators.length);
    assert.match(hit.evidence, evidence);
    assert.match(hit.suggestion, remedy!);
    assert.equal(hit.conclusion, RULE_CONTRACTS.get(id)?.defaultConclusion);
    assert.equal(hit.autoFixable, false);
  });
}

const mcu = (pin: string, rail = '3V3', model = 'ESP32-S3', extra: string[] = []) =>
  part('U1', model, ['VDD:' + rail, 'GND:GND', pin, ...extra]);
const r = (n: number, a: string, b: string, value = '10k') => part('R' + n, 'R', [a, b], value);
const cap = (n: number, net: string, value: string) => part('C' + n, 'C', [net, 'GND'], value);
cases('ELEC-DOMAIN-OVERVOLTAGE', [
  ['ESP GPIO', [mcu('GPIO2:5V')], /5V.*3.3V/, /电平转换.*3.3V/],
  ['RP ADC', [mcu('ADC0:12V', '3V3', 'RP2040')], /12V.*饱和/, /分压.*3.3V/],
  ['battery explicit', [mcu('IO2:VBAT_4.2V')], /4.2V/, /3.3V/],
  ['unknown source', [mcu('GPIO2:VCC')]],
  ['unknown domain', [mcu('GPIO2:5V', 'VCC')]],
  ['unverified part', [mcu('GPIO2:5V', '3V3', 'Mystery')]],
  ['known FT', [mcu('PA9:5V', '3V3', 'STM32F103C8T6')]],
  ['series protection', [mcu('GPIO2:SIG'), r(1, '5V', 'SIG')]],
]);
const divider = (src: string, top: string, extra: string[] = []) =>
  [mcu('ADC1:SENSE', '3V3', 'RP2040', extra), r(1, src, 'SENSE', top), r(2, 'SENSE', 'GND')];
cases('ELEC-ADC-OVERRANGE', [
  ['12V half', divider('12V', '10k'), /6V.*3.3V/, /上臂.*26364Ω/],
  ['reference below supply', divider('5V', '10k', ['VREF:1V8']), /2.5V.*1.8V/, /17778Ω/],
  ['safe', divider('12V', '39k')], ['unknown', divider('VCC', '10k')],
  ['loaded', [...divider('12V', '10k'), r(3, 'SENSE', 'GND')]],
  ['missing resistance', divider('12V', '?')],
]);
const pull = (pin: string, net: string, partNo = 'ESP32-C3') =>
  [mcu(pin + ':' + pin, '3V3', partNo), r(1, pin, net, '4k7')];
cases('PROTO-I2C-PULLUP-OVERVOLTAGE', [
  ['SDA', pull('SDA', '5V'), /4700Ω.*5V/, /3.3V.*双向/],
  ['SCL', pull('SCL', '5V', 'RP2040'), /SCL.*5V/, /3.3V.*双向/],
  ['safe', pull('SDA', '3V3')], ['unknown', pull('SDA', 'VCC')],
  ['unknown tolerance', pull('SCL', '5V', 'sensor')], ['multiple pulls', [...pull('SCL', '5V'), r(2, 'SCL', '3V3')]],
]);
const uart = (a: string, b: string, ref = 'U2') => [mcu(a + ':LINK'), part(ref, 'CH340G', [b + ':LINK'])];
cases('PROTO-UART-UNCROSSED', [
  ['two outputs', uart('TXD', 'TXD'), /TXD.*争用/, /交叉.*RXD/],
  ['two inputs', uart('RXD', 'RXD'), /RXD.*收不到/, /交叉.*TXD/],
  ['crossed', uart('TXD', 'RXD')], ['header', uart('TXD', 'TXD', 'J1')],
]);
const header = (model: string, nets: string[], ref = 'J1') => part(ref, model, nets);
cases('CONN-DEBUG-NO-GND', [
  ['SWD', [header('Header', ['SWDIO', 'SWCLK', '3V3'])], /SWDIO.*3 针/, /1 根.*GND/],
  ['UART', [header('UART debug', ['TXD', 'RXD'])], /UART.*2 针/, /1 根.*GND/],
  ['ground', [header('Header', ['SWDIO', 'SWCLK', 'DGND'])]],
  ['open return', [header('SWD DEBUG HEADER', ['SWDIO', 'SWCLK', '3V3', 'GND:'])], /SWDIO.*4 针/, /1 根.*GND/],
  ['local return', [header('SWD DEBUG HEADER', ['SWDIO', 'SWCLK', '3V3', 'GND:LOCAL'])]],
  ['partial', [header('Header', ['SWDIO', 'SWCLK', ''])]],
  ['plain IO', [header('Header', ['TX', 'RX'])]],
]);
cases('CONN-FPC-CONTACT-SIDE', [
  ['unknown', [header('FPC-4', ['A', 'B', 'C', 'D'])], /上接.*翻面/, /1 脚.*4 脚/],
  ['same order', [header('FFC top contact', ['A', 'B']), header('FFC bottom contact', ['A', 'B'], 'J2')], /首尾同序/, /1 脚.*2 脚/],
  ['mirrored', [header('FFC top contact', ['A', 'B']), header('FFC bottom contact', ['B', 'A'], 'J2')]],
  ['plain header', [header('Header', ['A', 'B'])]],
]);
const relay = part('K1', 'DC relay', ['A1:12V', 'A2:SW', 'COM:LOAD', 'NO:OUT']);
const mos = part('Q1', 'NMOS', ['D:SW', 'S:GND', 'G:CTRL']);
const diode = (a: string, b: string) => part('D1', 'SS14', ['A:' + a, 'K:' + b]);
cases('PWR-INDUCTIVE-NO-FLYBACK', [
  ['relay', [relay, mos], /SW.*Q1.*击穿/, /阴极接 12V/],
  ['high side motor', [header('DC motor', ['M', 'GND']), part('Q1', 'PNP', ['E:5V', 'C:M', 'B:B1'])], /M.*击穿/, /阴极接 M.*阳极接 GND/],
  ['clamp', [relay, mos, diode('SW', '12V')]], ['RC', [relay, mos, r(1, 'SW', 'RC'), cap(1, 'RC', '100nF')]],
  ['driver array', [relay, part('U1', 'ULN2003', ['OUT:SW'])]],
  ['bridge', [relay, part('U1', 'TB6612', ['OUT:SW'])]],
]);
const battery = (name: string, pin = 'VIN') => [header(name, ['VBAT', 'GND']),
  part('U1', 'IC1', [pin + ':VBAT']), part('U2', 'IC2', ['VCC:VBAT'])];
cases('PWR-BATT-REVERSE-UNPROTECTED', [
  ['lithium', battery('Li-ion'), /VBAT.*2 颗/, /1 只.*PMOS/],
  ['holder', battery('BAT', 'VDD'), /装反/, /肖特基/],
  ['coin', battery('CR2032 battery')], ['backup', battery('BAT', 'VBAT')],
  ['charger', [...battery('BAT'), part('U3', 'TP4056', ['BAT:VBAT'])]],
  ['series PMOS', [...battery('BAT'), part('Q2', 'PMOS', ['D:VBAT', 'S:SYS', 'G:GND'])]],
]);
const ldo = (cin: string, cout: string, name = 'AMS1117-3.3') => [part('U1', name, ['VIN:5V', 'VOUT:3V3', 'GND:GND']),
  cap(1, '5V', cin), cap(2, '3V3', cout)];
cases('PWR-LDO-BACKFEED-CAP', [
  ['threshold ratio', ldo('10uF', '50uF'), /10µF.*50µF/, /阳极接 3V3.*阴极接 5V/],
  ['bank', [...ldo('1uF', '22uF'), cap(3, '3V3', '25uF')], /47µF/, /1 只二极管/],
  ['bypass', [...ldo('1uF', '100uF'), diode('3V3', '5V')]], ['unknown', ldo('?', '100uF')],
  ['protected', ldo('1uF', '100uF', 'LDO reverse current blocking')], ['balanced', ldo('22uF', '100uF')],
]);
const slave = (id: string, name: string, clk = 'SCK', cs = 'SPI_CS') => part(id, name, ['CS:' + cs, 'SCK:' + clk, 'MISO:MISO']);
const flash = slave('U1', 'W25Q128'), imu = slave('U2', 'ICM-42688-P');
cases(spi, [
  ['shared', [flash, imu], /2 颗.*MISO/, /单独.*GPIO/],
  ['three slaves', [flash, imu, slave('U3', 'W25Q64')], /3 颗/, /单独.*GPIO/],
  ['one', [flash]], ['DNP', [flash, { ...imu, value: 'DNP' }]], ['chain', [flash, slave('U2', '74HC595')]],
  ['decoder', [flash, imu, part('U3', '74HC138', ['Y0:SPI_CS'])]],
  ['separate clocks', [flash, slave('U2', 'ICM-42688-P', 'SCK2')]],
  ['separate CS', [flash, slave('U2', 'ICM-42688-P', 'SCK', 'CS2')]],
]);

for (const [name, rail, ground, count] of [
  ['specified push-pull high', '5V', 'GND', 1],
  ['driver outside specified range', '3V3', 'GND', 0],
  ['different reference', '5V', 'ISO_GND', 0],
] as const) test('ELEC-DOMAIN-OVERVOLTAGE / ' + name, () => {
  const driver = part('U2', 'MYDRIVER', ['VCC:' + rail, 'GND:' + ground, 'Y:DATA']);
  const result = runDeterministicAuditWithCoverage(snapshot([driver, mcu('GPIO1:DATA')]), {
    stages: ['SCH'], extraTrustedProfiles: [{
      profileId: 'MYDRIVER', partNumberRegex: '^MYDRIVER$', summary: 'fixture',
      digitalPinSpecs: [{ pinNameRegex: '^Y$', direction: 'output', vohMinV: 4, volMaxV: 0.4,
        supplyRangeV: { min: 4.5, max: 5.5 } }],
    }],
  });
  const hits = result.findings.filter(f => f.ruleId === 'ELEC-DOMAIN-OVERVOLTAGE');
  assert.equal(hits.length, count);
  if (count) {
    assert.match(hits[0].evidence, /U2.Y.*4V.*3.3V/);
    assert.match(hits[0].suggestion, /电平转换.*3.3V/);
  }
});

test('I2C / verified sensor pin limits override voltage-domain assumptions', () => {
  for (const maxInputV of [3.6, 5.5]) {
    const result = runDeterministicAuditWithCoverage(snapshot(pull('SDA', '5V', 'MYSENSOR')), {
      stages: ['SCH'], extraTrustedProfiles: [{
        profileId: 'MYSENSOR', partNumberRegex: '^MYSENSOR$', summary: 'fixture',
        digitalPinSpecs: [{ pinNameRegex: '^SDA$', direction: 'open_drain', maxInputV, fiveVoltTolerant: maxInputV > 5 }],
      }],
    });
    const hits = result.findings.filter(f => f.ruleId === 'PROTO-I2C-PULLUP-OVERVOLTAGE');
    assert.equal(hits.length, maxInputV < 5 ? 1 : 0);
    if (hits.length) assert.match(hits[0].evidence, /3.6V/);
  }
});

test('Incomplete schematic or PCB-only run cannot establish missing clamp', () => {
  const full = snapshot([relay, mos]);
  for (const result of [
    runDeterministicAuditWithCoverage({ ...full, netlistSource: 'canvas_fallback' }),
    runDeterministicAuditWithCoverage({ ...full, offlineCoverageWarnings: ['partial'] }),
    runDeterministicAuditWithCoverage(full, { stages: ['PCB'] }),
  ]) assert.ok(!result.findings.some(f => f.ruleId === 'PWR-INDUCTIVE-NO-FLYBACK'));
});

for (const value of ['0R', '0Ω', '0', '1k', '10k', '0R1', '0R DNP']) {
  test('GPIO jumper screening ' + value, () => {
    const result = runDeterministicAuditWithCoverage(snapshot([mcu('GPIO2:SIG'), r(1, 'SIG', '5V', value)]));
    const hits = result.findings.filter(f => f.ruleId === 'ELEC-DOMAIN-OVERVOLTAGE');
    assert.equal(hits.length, ['0R', '0Ω', '0'].includes(value) ? 1 : 0);
    if (hits.length) assert.match(hits[0].evidence, /5V.*R1.*SIG.*GPIO2/);
  });
}

test('zero-ohm loop terminates and ignores unstuffed branch', () => {
  const parts = [mcu('GPIO2:A'), r(1, 'A', 'B', '0'), r(2, 'B', 'C', '0Ω'), r(3, 'C', 'A', '0R')];
  for (const addIntoBom of [false, true]) {
    const result = runDeterministicAuditWithCoverage(snapshot([...parts, { ...r(4, 'C', '5V', '0R'), addIntoBom }]));
    assert.equal(result.findings.some(f => f.ruleId === 'ELEC-DOMAIN-OVERVOLTAGE'), addIntoBom);
  }
});

for (const net of ['-5V', '-12V', '-3V3', 'VEE_-15V', 'CAN_L', 'USB_D-', 'RS485_B-']) {
  test('signed rail screening ' + net, () => {
    const parts = [mcu('ADC1:' + net), mcu('GPIO2:' + net, '3V3', 'STM32F103C8T6'),
      part('U3', 'TL072', ['VEE:' + net, 'VCC:12V'])];
    parts[1].designator = parts[1].uniqueId = 'U2';
    const hits = runDeterministicAuditWithCoverage(snapshot(parts)).findings.filter(f => f.title.includes('负压超限'));
    assert.deepEqual(hits.flatMap(f => f.designators).sort(), /-\d/.test(net) ? ['U1', 'U2'] : []);
  });
}

for (const vdd of ['3V3', '5V', '20V']) test('CH224K core versus VBUS ' + vdd, () => {
  const ic = part('U1', 'CH224K', ['VDD:' + vdd, 'VBUS:20V', 'GND:GND']);
  const hits = runDeterministicAuditWithCoverage(snapshot([ic])).findings.filter(f => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
  assert.equal(hits.length > 0, vdd !== '3V3');
  for (const hit of hits) assert.match(hit.evidence, /VDD/);
});

// Synthetic inputs outside the snapshot type contract, not imported projects.
for (const pins of [null, [null], [{}], 'bad']) {
  test(`direct audit reports incomplete U1 pins without mutating input: ${JSON.stringify(pins)}`, () => {
    const board = snapshot([mcu('GPIO2:SIG')]);
    Object.assign(board.components[0], { pins });
    const before = structuredClone(board);
    const { coverage } = runDeterministicAuditWithCoverage(board);
    assert.equal(board.components[0].pins, pins);
    assert.deepEqual(board, before);
    assert.match(coverage.stageSummaries?.SCH.coverageNote ?? '', /Incomplete pin data: U1/);
    assert.equal(coverage.stageSummaries?.SCH.conclusion, 'UNKNOWN');
    assert.equal(coverage.overallReleaseVerdict?.status, 'INCOMPLETE');
    assert.ok(coverage.overallReleaseVerdict?.unverifiedStages.includes('SCH'));
  });
}

test('pin uncertainty alone does not imply malformed input', () => {
  const board = snapshot([mcu('GPIO2:SIG')]);
  board.components[0].uncertainPinsOnly = true;
  const { coverage } = runDeterministicAuditWithCoverage(board);
  assert.doesNotMatch(coverage.stageSummaries?.SCH.coverageNote ?? '', /Incomplete pin data/);
});
