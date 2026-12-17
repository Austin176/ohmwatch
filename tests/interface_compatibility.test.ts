// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { computeI2cToolBounds, parseCapacitanceUf, parseResistanceOhms } from '../src/analyzer/netParsers.ts';
import { I2C_MISSING, I2C_SIZING } from '../src/analyzer/i2cPullups.ts';
import { LOGIC_MARGIN } from '../src/analyzer/logicMargin.ts';
import { clonePresetPolicy, validateBoardPolicy } from '../src/policy/boardPolicy.ts';
import { validateProjectDatasheetProfile } from '../src/datasheet/profileValidation.ts';

const part = (designator: string, partNumber: string, pins: Record<string, string>, value?: string): ProjectComponent => ({
  uniqueId: designator, designator, partNumber, displayName: partNumber, value,
  pins: Object.entries(pins).map(([name, net], i) => ({ number: String(i + 1), name, net })),
});
const r = (id: string, value: string, a = 'SDA', b = '3V3') => part(id, 'RES', { '1': a, '2': b }, value);
function board(...components: ProjectComponent[]): ProjectSnapshot {
  const byNet = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const { uniqueId, designator, pins } of components) for (const { name, number, net } of pins) {
    const onNet = byNet.get(net) ?? [];
    onNet.push({ uniqueId, designator, pinNumber: number, pinName: name });
    byNet.set(net, onNet);
  }
  return { projectName: 'interfaces', capturedAt: '2026-12-16T00:00:00Z', netlistSource: 'jlceda_netlist_v2',
    components, nets: Array.from(byNet, ([name, pins]) => ({ name, pins })), schDrcPassed: true,
    schDrcStrictPassed: true, schDrcDegraded: false, schDrcItems: [], pcbDrcState: 'empty', pcbDrcItems: [] };
}
const check = (res: ReturnType<typeof audit>, rule: string) => res.coverage.ruleEvaluations!.find((rec) => rec.ruleId === rule)!;
const line = (net = 'SDA', speed = 400, pf = 100) => ({
  ...clonePresetPolicy('mcu-mainboard'), operatingConditions: { i2cBusSpeedKhz: { [net]: speed }, i2cBusCapPf: { [net]: pf } },
});
const size = (b: ProjectSnapshot, policy = line()) => audit(b, { policy, stages: ['SCH'] }).findings.find((f) => f.ruleId === I2C_SIZING);
const missing = (b: ProjectSnapshot) => audit(b, { stages: ['SCH'] }).findings.filter((f) => f.ruleId === I2C_MISSING);

test('Interface: RKM, SI, Unicode resistance and capacitance keep m and M distinct', () => {
  for (const [value, expected] of [['4k7Ω', 4700], ['4.7kOhms', 4700], ['60R4Ω', 60.4], ['2M2Ω', 2.2e6], ['50mOhm', 0.05]] as const) {
    assert.equal(parseResistanceOhms(r('R1', value)), expected, value);
  }
  assert.equal(parseResistanceOhms({ ...r('R3', '?'), displayName: 'R3' }), null);
  for (const [value, expected] of [['4n7', 0.0047], ['2u2F', 2.2], ['1μ5', 1.5], ['100n', 0.1], ['47p', 0.000047], ['104', 0.1], ['10mA', null]] as const) {
    assert.equal(parseCapacitanceUf(part('C1', 'MLCC', {}, value)), expected, value);
  }
});

test('Interface: 4.7k at 100 pF is mode-dependent and never inferred from a default Cb', () => {
  const b = board(r('R1', '4k7Ω'));
  assert.equal(check(audit(b), I2C_SIZING).runState, 'NOT_RUN');
  const fast = size(b)!;
  assert.equal(fast.conclusion, 'RISK');
  assert.match(fast.evidence, /398.231 ns/);
  assert.match(fast.evidence, /Rp_min=966.667Ω/);
  assert.equal(check(audit(b, { policy: line('SDA', 100) }), I2C_SIZING).counts.PASS, 1);
  assert.equal(size(b, line('SDA', 3400))?.conclusion, 'UNKNOWN');
  assert.equal(size(b, line('SCL'))?.conclusion, 'UNKNOWN');
});

test('Interface: parallel pull-ups, resistor tolerance and DNP are evaluated per net', () => {
  const a = r('R1', '4.7k'), b = r('R2', '4.7k');
  assert.equal(size(board(a, b)), undefined);
  assert.equal(size(board(b, a)), undefined);
  assert.equal(size(board(a, { ...b, addIntoBom: false }))?.conclusion, 'RISK');
  assert.match(size(board(r('R1', '1k'), r('R2', '1k')))!.evidence, /Rp=500–500Ω/);
  assert.match(size(board(r('R1', '1k ±5%')))!.title, /灌电流/);
  assert.match(size(board(r('R1', '0R')))!.title, /灌电流/);
  assert.equal(size(board(r('R1', '2k2'), r('R2', '?')))?.conclusion, 'UNKNOWN');
  assert.equal(size(board(r('R1', '2k2'), r('R2', '4k7', 'SDA', '5V')))?.conclusion, 'UNKNOWN');
});

test('Interface: opt-in naming, measured rail bounds, custom drive limits and validation', () => {
  const raw = { schemaVersion: 1, operatingConditions: { ...line('AUX').operatingConditions,
    railVoltages: { VDD: { min: 3.1, nom: 3.3, max: 3.6 } }, i2cSinkLimits: { AUX: { volMaxV: 0.4, iolMa: 1 } } } };
  const validated = validateBoardPolicy(raw);
  assert.ok(validated.ok);
  const b = board(r('R1', '2k2', 'AUX', 'VDD'));
  const report = audit(b, { policy: validated.policy });
  assert.match(report.findings.find((f) => f.ruleId === I2C_SIZING)!.evidence, /Rp_min=3200Ω/);
  assert.equal(size(b, line('AUX'))?.conclusion, 'UNKNOWN');
  for (const oc of [{ i2cBusCapPf: { SDA: 0 } }, { i2cSinkLimits: { SCL: { iolMa: 2 } } }, { i2cBusCapPf: { SDA: '100pF' } }]) {
    assert.equal(validateBoardPolicy({ schemaVersion: 1, operatingConditions: oc }).ok, false);
  }
});

test('Interface: low voltage test point, calculator compatibility and Fast-mode Plus', () => {
  assert.equal(computeI2cToolBounds({ speedKhz: 400, vddV: 1.8 }).rpMinOhm, 720);
  assert.equal(computeI2cToolBounds({ speedKhz: 100, vddV: 1.8 }).status, 'INCOMPLETE_PARAMS');
  assert.deepEqual(computeI2cToolBounds({ fastMode: true }), computeI2cToolBounds({ speedKhz: 400 }));
  assert.ok(Math.abs(computeI2cToolBounds({ speedKhz: 1000 }).rpMinOhm! - 145) < 1e-6);
  assert.equal(computeI2cToolBounds({ speedKhz: 1001 }).status, 'INCOMPLETE_PARAMS');
  assert.match(size(board(r('R1', '1k', 'SDA', '5V')), line('SDA', 400, 450))!.title, /无共同解/);
  assert.match(size(board(r('R1', '180R')), line('SDA', 1000, 560))!.title, /电容/);
});

test('Interface: isolated buses, active edges, incomplete data and external pull-ups do not create numeric passes', () => {
  const b = board(r('R1', '2k2'));
  const base = line();
  for (const policy of [clonePresetPolicy('sensor-breakout'), { ...base, operatingConditions: { externalPullups: ['sda'] } }]) {
    policy.operatingConditions = { ...policy.operatingConditions, ...base.operatingConditions };
    const res = audit(b, { policy });
    assert.equal(check(res, I2C_SIZING).counts.UNKNOWN, 1);
    assert.equal(check(res, I2C_MISSING).counts.PASS, 0);
  }
  assert.equal(size({ ...b, netlistSource: 'canvas_fallback' })?.conclusion, 'UNKNOWN');
  assert.equal(size(board(r('R1', '22R', 'SDA', 'BUS'), r('R2', '2k2', 'BUS')))?.conclusion, 'UNKNOWN');
  assert.equal(size(board(part('U1', 'LTC4311', { BUS1: 'SDA' }), r('R1', '2k2')))?.conclusion, 'UNKNOWN');
  assert.equal(check(audit(b, { policy: base, stages: ['PCB'] }), I2C_SIZING).runState, 'NOT_RUN');
  assert.equal(check(audit(b, { policy: base, shadowRuleIds: [I2C_SIZING] }), I2C_SIZING).counts.PASS, 0);
});

test('Interface: steady pull-ups differ from a pass FET, accelerator, repeater or isolator', () => {
  for (const id of ['TCA9517', 'PCA9306DCTR', 'ISO1541', 'LTC4311']) {
    const ic = part('U1', id, { SDA1: 'I2C1_SDA/PB7', SCL1: 'I2C1-SCL', EN: 'SDA_EN', CLK: 'SCLK' });
    assert.deepEqual(missing(board(ic)).map((f) => f.nets[0]), ['I2C1_SDA/PB7', 'I2C1-SCL']);
  }
  assert.equal(missing(board(part('U1', 'TXS0108EPWR', { A1: 'SDA' }))).length, 0);
  assert.equal(missing(board(r('R1', 'DNP 4k7'))).length, 1);
  assert.equal(missing(board(r('R1', '22R DNP', 'SDA', 'LINK'), r('R2', '4k7', 'LINK'))).length, 1);
});

const tx = part('U1', 'SN74LS04N', { VCC: '5V', GND: 'GND', '1Y': 'BUS' });
const rx = part('U2', 'CD4001BE', { VDD: '5V', VSS: 'GND', A: 'BUS' });
const hct = part('U3', 'SN74HCT04DR', { VCC: '5V', GND: 'GND', '1A': 'BUS' });
test('Interface: same supply, different input thresholds, evidence per load and per physical pin', () => {
  const result = audit(board(tx, rx, hct));
  const f = result.findings.filter((x) => x.ruleId === LOGIC_MARGIN);
  assert.equal(f.length, 1);
  assert.equal(f[0]!.conclusion, 'RISK');
  assert.deepEqual(f[0]!.designators, ['U1', 'U2']);
  assert.match(f[0]!.evidence, /NMH = .* = -0.8 V/);
  assert.match(f[0]!.evidence, /NML = .* = 1 V/);
  assert.match(f[0]!.evidence, /SDLS029C.*SCHS015C/);
  assert.equal(check(result, LOGIC_MARGIN).counts.PASS, 1);
  assert.equal(check(audit(board(tx, hct)), LOGIC_MARGIN).counts.PASS, 1);
});

test('Interface: unsupported part, wrong supply, incomplete signal or multiple drivers never pass', () => {
  const weak = part('U4', 'SN74LS04', { VCC: '3V3', '2Y': 'BUS' });
  for (const b of [board(weak, rx), board(tx, weak, rx)]) {
    assert.equal(check(audit(b), LOGIC_MARGIN).counts.UNKNOWN, 1);
  }
  for (const b of [board({ ...tx, partNumber: 'SN74LS04XYZ' }, rx), board({ ...tx, addIntoBom: false }, rx), board(tx)]) {
    assert.equal(check(audit(b), LOGIC_MARGIN).runState, 'NOT_RUN');
  }
  const p = { profileId: 'MYDRIVER', partNumberRegex: '^MYDRIVER$', summary: 'fixture', digitalPinSpecs: [
    { pinNameRegex: '^Y$', direction: 'output' as const, vohMinV: 4, volMaxV: 1.6 },
  ] };
  const custom = part('U5', 'MYDRIVER', { VCC: '5V', Y: 'BUS' });
  const res = audit(board(custom, rx), { extraTrustedProfiles: [p] });
  assert.match(res.findings.find((f) => f.ruleId === LOGIC_MARGIN)!.evidence, /NML = .* = -0.1 V/);
  assert.equal(validateProjectDatasheetProfile({ ...p, digitalPinSpecs: [{ ...p.digitalPinSpecs[0], volMaxV: 4.1 }] }).ok, false);
});

const xcvr = part('U5', 'TJA1050T', { VCC: '5V', GND: 'GND', CANH: 'H', CANL: 'L' });
const term = (...parts: ProjectComponent[]) => audit(board(xcvr, ...parts)).findings.find((f) => f.ruleId === 'PROTO-CAN-RS485-TERMINATION');
test('Interface: parallel and split terminations combine, including unknown and zero-ohm branches', () => {
  const a = r('R1', '60R4', 'H', 'MID'), b = r('R2', '60R4', 'L', 'MID');
  const c = part('C1', 'MLCC', { '1': 'MID', '2': 'GND' }, '4n7');
  const direct = r('R3', '120R', 'H', 'L');
  assert.equal(term(a, b, c), undefined);
  assert.equal(term(a, b, c, { ...direct, addIntoBom: false }), undefined);
  assert.equal(term(a, b, c, direct)?.conclusion, 'RISK');
  assert.match(term(a, b, c, direct)!.evidence, /60.1993Ω/);
  assert.equal(term(direct, r('R4', '?', 'H', 'L'))?.conclusion, 'UNKNOWN');
  assert.equal(term(direct, r('R4', '0Ω', 'H', 'L'))?.conclusion, 'FAIL');
  assert.equal(term(r('R1', '60R', 'H', 'VCC'), r('R2', '60R', 'L', 'VCC'))?.conclusion, 'RISK');
});

test('Interface: STM32F103 Rev2 read-only example changes only with the explicit scenario', async () => {
  const { collectOfflineSnapshotFromProject } = await import('../src/collector/offlineEdaParser.ts');
  const { loadEffectiveBoardPolicy } = await import('../src/policy/boardPolicy.ts');
  const b = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const { policy } = loadEffectiveBoardPolicy({ explicitPolicyPath: 'docs/ohmwatch.i2c.example.json' });
  const fast = audit(b, { stages: ['SCH'], policy });
  const hits = fast.findings.filter((f) => f.ruleId === I2C_SIZING);
  assert.deepEqual(hits.flatMap((f) => f.designators).sort(), ['R7', 'R8']);
  assert.ok(hits.every((f) => f.conclusion === 'RISK' && f.evidence.includes('402.213 ns')));
  assert.equal(check(fast, 'PROTO-CAN-RS485-TERMINATION').runState, 'NOT_RUN');
  policy.operatingConditions!.i2cBusSpeedKhz = { I2C1_SDA: 100, I2C1_SCL: 100 };
  const slow = audit(b, { stages: ['SCH'], policy });
  assert.equal(check(slow, I2C_SIZING).counts.PASS, 2);
  assert.equal(check(audit(b, { stages: ['SCH'] }), I2C_SIZING).runState, 'NOT_RUN');
});

test('Interface: conflicting DC references and non-push-pull drivers do not produce margins', () => {
  const isolated = part('U3', 'SN74HCT04', { VCC: '5V', GND: 'GND_ISO', A: 'BUS' });
  assert.equal(check(audit(board(tx, isolated)), LOGIC_MARGIN).counts.UNKNOWN, 1);
  for (const direction of ['open_drain', 'bidirectional'] as const) {
    const profile = { profileId: 'CUSTOM', partNumberRegex: '^CUSTOM$', summary: 'fixture',
      digitalPinSpecs: [{ pinNameRegex: '^Y$', direction, vohMinV: 2, volMaxV: 0.4 }] };
    const b = board(part('U7', 'CUSTOM', { VCC: '5V', Y: 'BUS' }), rx);
    assert.equal(check(audit(b, { extraTrustedProfiles: [profile] }), LOGIC_MARGIN).runState, 'NOT_RUN');
  }
});

test('Interface: unknown resistor terminal prevents a false missing-pullup decision, unrelated pins do not', () => {
  const b = board(r('R1', '4k7', 'SDA', ''), part('U2', 'sensor', { SDA: 'SDA', AUX: 'OTHER' }));
  assert.equal(missing({ ...b, uncertainDesignators: ['R1'], uncertainPinKeys: ['R1.2'] })[0]?.conclusion, 'UNKNOWN');
  assert.equal(missing({ ...b, uncertainDesignators: ['U2'], uncertainPinKeys: ['U2.2'] })[0]?.conclusion, 'RISK');
});
