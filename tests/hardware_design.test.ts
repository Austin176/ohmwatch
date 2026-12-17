// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { clonePresetPolicy, validateBoardPolicy } from '../src/policy/boardPolicy.ts';
import { readFileSync } from 'node:fs';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import type { OperatingConditionsPolicy } from '../src/policy/boardPolicy.ts';
import { HARDWARE_RULES } from '../src/analyzer/hardwareDesign.ts';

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
const [AMP, BYPASS, DROOP, DRIVE, EDGE] = HARDWARE_RULES;
const examine = (s: ProjectSnapshot, operatingConditions?: OperatingConditionsPolicy) =>
  audit(s, { stages: ['SCH', 'PCB'], policy: { ...clonePresetPolicy('mcu-mainboard'), operatingConditions } });
const cap = (id = 'C1', a = 'A', b = 'SRC') => part(id, 'MLCC', { '1': a, '2': b }, '10uF');
const amp = part('U1', 'LM358DR', { '1IN+': 'A', '1IN-': 'B', '1OUT': 'OUT', 'V+': 'VP', 'V-': 'VN' });

test('Amplifier: AC input requires a DC path, including after a series resistor', () => {
  for (const b of [board(amp, cap()), board(cap('C2', 'AA'), amp, r('R1', '1k', 'A', 'AA'))]) {
    const result = examine(b);
    assert.equal(check(result, AMP).counts.RISK, 1);
    assert.match(result.findings.find((f) => f.ruleId === AMP)!.title, /1IN\+/);
  }
});
test('Amplifier: feedback, split-rail reference and a bias resistor each provide DC return', () => {
  const b = board(amp, cap(), cap('C2', 'B'), r('R1', '10k', 'B', 'OUT'), r('R2', '1M', 'A', 'MID'), r('R3', '1k', 'MID', 'GND'));
  assert.equal(check(examine(b), AMP).counts.PASS, 2);
  assert.equal(check(examine(board(amp, cap(), r('R1', '10k', 'A', 'BIAS')), { railVoltages: { BIAS: { nom: 1.65 } } }), AMP).counts.PASS, 1);
});
test('Amplifier: a floating differential resistor and DNP pair do not bias an INA333', () => {
  const ina = part('U1', 'INA333AIDGKR', { 'VIN+': 'A', 'VIN−': 'B' });
  const b = board(ina, cap(), cap('C2', 'B', 'SRC2'), r('R1', '1M', 'A', 'B'), r('R2', 'DNP', 'A', 'GND'), { ...r('R3', '1k', 'B', 'GND'), addIntoBom: false });
  assert.equal(check(examine(b), AMP).counts.RISK, 2);
});
test('Amplifier: filter to ground, supply pins and unrelated part numbers do not activate the rule', () => {
  const b = board(amp, cap('C1', 'A', 'GND'), cap('C2', 'VN'), part('U2', 'LM3580', { 'IN+': 'X' }), cap('C3', 'X'));
  assert.equal(check(examine(b), AMP).runState, 'NOT_RUN');
});
test('Amplifier: uncertain sources and external ports result in UNKNOWN', () => {
  for (const peer of [part('J1', 'HDR', { '1': 'A' }), r('R1', '?', 'A', 'GND')]) {
    assert.equal(check(examine(board(amp, cap(), peer)), AMP).counts.UNKNOWN, 1);
  }
});
const supply = part('U3', 'MCU', { VDD: '3V3', VSS: 'GND' });
const iso = cap('C1', '3V3', 'GND_ISO'), local = cap('C2', '3V3', 'GND');
test('Decoupling: match return nets, including assembly variants', () => {
  assert.equal(check(examine(board(supply, iso)), BYPASS).counts.RISK, 1);
  assert.equal(check(examine(board(supply, iso, local)), BYPASS).counts.PASS, 1);
  assert.equal(check(examine(board(supply, iso, { ...local, value: '100nF DNP' })), BYPASS).counts.RISK, 1);
  assert.equal(check(examine(board(supply, iso, r('R1', '0R', 'GND', 'GND_ISO'))), BYPASS).counts.UNKNOWN, 1);
});
test('Decoupling: skip ambiguous supply-to-return mapping and flag uncertain netlists', () => {
  const multi = part('U1', 'ADC', { AVDD: '3V3', AGND: 'AGND', DGND: 'DGND' });
  assert.equal(check(examine(board(multi, iso)), BYPASS).runState, 'NOT_RUN');
  assert.equal(check(examine({ ...board(supply, local), uncertainPinKeys: ['C2.1'] }), BYPASS).counts.UNKNOWN, 1);
});

const transient = { returnNet: 'GND', stepA: 0.2, holdUs: 5, maxDroopMv: 103, esrMohm: 20, effectiveUf: { C2: 10 } };
const droop = (s: ProjectSnapshot, overrides = {}) => examine(s, { railTransients: { '3V3': { ...transient, ...overrides } } });
test('Rail transient: use effective capacitance in parallel, ESR once, budget boundary inclusive', () => {
  const b = board(local, cap('C3', 'GND', '3V3'));
  const finding = droop(b).findings.find((f) => f.ruleId === DROOP)!;
  assert.match(finding.evidence, /100 mV \+ ESR 项 4 mV = 104 mV/);
  assert.equal(check(droop(b, { maxDroopMv: 104 }), DROOP).counts.PASS, 1);
  assert.equal(check(droop(b, { effectiveUf: { C2: 5, C3: 6 } }), DROOP).counts.PASS, 1);
});
test('Rail transient: wrong net, DNP, ambiguous, missing or duplicate parts never count toward storage', () => {
  for (const b of [board(iso), board(cap('C2', '3V3', 'AGND')), board(cap('C2', '1V8', 'GND')), board(local, local),
    board({ ...local, addIntoBom: false }), { ...board(local), uncertainDesignators: ['C2'] }]) {
    assert.equal(check(droop(b), DROOP).counts.UNKNOWN, 1);
  }
});
const q = (id: string) => part(id, 'MOS', { G: 'DRV', S: 'GND', D: 'LOAD' });
const drive = { driveV: 5, switchingKhz: 200, maxAverageMa: 5, gateChargeNc: { Q1: 20, Q2: 10 } };
test('Gate charging: sum charges before comparing average current, separate drive-loop power', () => {
  const b = board(q('Q1'), q('Q2'));
  const report = examine(b, { gateDrives: { DRV: drive } });
  assert.match(report.findings.find((f) => f.ruleId === DRIVE)!.evidence, /6 mA.*30 mW/);
  assert.equal(check(examine(b, { gateDrives: { DRV: { ...drive, maxAverageMa: 6 } } }), DRIVE).counts.PASS, 1);
});
test('Gate charging: omitted parallel gate, wrong pinout, DNP, duplicate or wrong target is UNKNOWN', () => {
  for (const b of [board(q('Q1')), board(q('Q1'), q('Q2'), q('Q3')), board(q('Q1'), part('Q2', 'BJT', { B: 'DRV', E: 'GND' })),
    board(q('Q1'), { ...q('Q2'), addIntoBom: false }), board(q('Q1'), q('Q1'))]) {
    assert.equal(check(examine(b, { gateDrives: { DRV: drive } }), DRIVE).counts.UNKNOWN, 1);
  }
});
const trace = (x1Mil: number, x2Mil: number) => ({ net: 'CLK', layer: 1, x1Mil, x2Mil, y1Mil: 0, y2Mil: 0, widthMil: 6 });
const point = (xMil: number) => ({ net: 'CLK', layer: 1, xMil, yMil: 0, designator: 'J' + xMil, pinNumber: '1' });
const path = (): ProjectSnapshot => ({ ...board(), pcbPads: [point(0), point(1000)], pcbTraceSegments: [trace(1000, 400), trace(0, 400)], pcbVias: [], pcbCopperAreas: [] });
const edges = { signalEdges: { CLK: { riseNs: 1, fallNs: 0.254, delayPsPerMm: 5 } } };
test('PCB: one inch is 25.4 mm and the faster edge is used at equality', () => {
  const result = examine(path(), edges);
  assert.match(result.findings.find((f) => f.ruleId === EDGE)!.evidence, /25.4 mm.*127 ps.*127 ps/);
  assert.equal(check(examine(path(), { signalEdges: { CLK: { ...edges.signalEdges.CLK, fallNs: 0.26 } } }), EDGE).counts.PASS, 1);
});
test('PCB: disconnected, branched, multi-layer, via, pour or missing geometry must not yield a length', () => {
  for (const patch of [{ pcbTraceSegments: [trace(0, 400), trace(600, 1000)] }, { pcbPads: [point(0), point(1000), point(400)] },
    { pcbTraceSegments: [...path().pcbTraceSegments!, trace(400, 900)] }, { pcbTraceSegments: [trace(0, 400), { ...trace(400, 1000), layer: 2 }] },
    { pcbTraceSegments: [trace(0, 1000), trace(0, 1000)] }, { pcbTraceSegments: undefined }, { pcbPads: [point(2), point(1000)] },
    { pcbVias: [{ ...point(1000), diameterMil: 20, holeDiameterMil: 10 }] }, { pcbCopperAreas: [{ layer: 1, net: 'CLK' }] }]) {
    assert.equal(check(examine({ ...path(), ...patch }, edges), EDGE).counts.UNKNOWN, 1);
  }
});
test('Hardware checks: absent configuration, fallback, stage filters and shadow mode cannot manufacture PASS', () => {
  for (const id of HARDWARE_RULES) assert.equal(check(examine(board()), id).runState, 'NOT_RUN');
  const b = board(amp, cap());
  assert.equal(check(audit(b, { stages: ['PCB'] }), AMP).runState, 'NOT_RUN');
  assert.equal(check(audit(b, { shadowRuleIds: [AMP] }), AMP).runState, 'NOT_RUN');
  assert.equal(check(audit(b, { disabledRuleIds: [AMP] }), AMP).runState, 'NOT_RUN');
  assert.equal(check(examine({ ...b, netlistSource: 'canvas_fallback' }), AMP).counts.UNKNOWN, 1);
  assert.equal(check(examine({ ...path(), netlistSource: 'canvas_fallback' }, edges), EDGE).counts.RISK, 1);
});
test('Policy: reject invalid units, unresolvable keys and nonphysical inputs before scanning', () => {
  for (const operatingConditions of [{ signalEdges: { CLK: { ...edges.signalEdges.CLK, riseNs: 0 } } }, { signalEdges: { ' CLK': edges.signalEdges.CLK } },
    { gateDrives: { DRV: { ...drive, gateChargeNc: {} } } }, { gateDrives: { DRV: { ...drive, driveV: '5V' } } },
    { railTransients: { GND: transient } }, { railTransients: { VCC: { ...transient, esrMohm: -1 } } },
    { railTransients: { VCC: { ...transient, effectiveUf: { C1: Infinity } } } }]) {
    assert.equal(validateBoardPolicy({ schemaVersion: 1, operatingConditions }).ok, false);
  }
  assert.ok(validateBoardPolicy({ schemaVersion: 1, operatingConditions: { ...edges, gateDrives: { DRV: drive } } }).ok);
});
test('Rev2 demo: actual offline PCB geometry and netlist, simulated conditions only', () => {
  const b = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const v = validateBoardPolicy(JSON.parse(readFileSync('docs/ohmwatch.hardware.example.json', 'utf8')));
  assert.ok(v.ok && v.policy);
  const result = examine(b, v.policy.operatingConditions);
  assert.equal(check(result, EDGE).counts.RISK, 1);
  assert.equal(check(result, DROOP).counts.RISK, 1);
  assert.equal(check(result, BYPASS).counts.PASS, 2);
  assert.equal(check(result, DRIVE).runState, 'NOT_RUN');
  assert.equal(check(examine(b), EDGE).runState, 'NOT_RUN');
});
test('PCB: a stricter edge fraction is opt-in, and cannot silently relax the default', () => {
  const spec = { ...edges.signalEdges.CLK, fallNs: 0.5 };
  assert.equal(check(examine(path(), { signalEdges: { CLK: spec } }), EDGE).counts.PASS, 1);
  const v = validateBoardPolicy({ schemaVersion: 1, operatingConditions: { signalEdges: { CLK: { ...spec, reviewFraction: 0.2 } } } });
  assert.ok(v.ok && v.policy);
  assert.equal(check(examine(path(), v.policy.operatingConditions), EDGE).counts.RISK, 1);
  assert.equal(validateBoardPolicy({ schemaVersion: 1, operatingConditions: { signalEdges: { CLK: { ...spec, reviewFraction: 0.9 } } } }).ok, false);
});
test('PCB: crossing and backtracking cannot be certified as an open path', () => {
  const cross = [{ ...trace(0, 800), y2Mil: 800 }, { ...trace(800, 200), y1Mil: 800, y2Mil: 800 }, { ...trace(200, 1000), y1Mil: 800 }];
  for (const segments of [cross, [trace(0, 1200), trace(1200, 1000)]]) {
    assert.equal(check(examine({ ...path(), pcbTraceSegments: segments }, edges), EDGE).counts.UNKNOWN, 1);
  }
});
test('PCB: a close capacitor on an isolated ground must not mask a remote local bypass', () => {
  const b = board(supply, { ...iso, value: '100nF' }, { ...local, value: '100nF' });
  b.pcbRouting = { hasRouting: true, totalTraceSegments: 1, totalVias: 0, netTraces: [], upchargeVias: [], extremeVias: [] };
  b.pcbPads = b.components.flatMap((c, i) => c.pins.map((p, k) => ({ ...point([0, 50, 800][i] + k * 20),
    designator: c.designator, pinNumber: p.number, net: p.net })));
  const finding = examine(b).findings.find((f) => f.ruleId === 'PCB-DECOUPLING-LOOP-DISTANCE');
  assert.deepEqual(finding?.designators, ['U3', 'C2']);
});
