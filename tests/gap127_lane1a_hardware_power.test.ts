// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCircuitContext } from '../src/analyzer/circuitContext.ts';
import { isBidirectionalTvsOrSuppressor } from '../src/analyzer/componentClassifiers.ts';
import { extractCapacitorRatedVoltage, inspectUsbCc, parseVoltageFromNetName } from '../src/analyzer/netParsers.ts';
import { buildPowerOnSimulation } from '../src/analyzer/powerOnSimulator.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { AuditFinding } from '../src/analyzer/types.ts';
import { runSimulationPreflight } from '../src/application/simulationPreflight.ts';
import { auditBomSmtCostdown } from '../src/bom/smtCostAudit.ts';
import { parseEpro2SchematicRecordStream } from '../src/collector/epro2Schema.ts';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { BoardNets } from '../src/collector/schematicNetSolver.ts';
import { BUILTIN_DATASHEET_PROFILES as profiles } from '../src/datasheet/builtinProfiles.ts';
import { matchDatasheetProfile } from '../src/datasheet/profileLoader.ts';
import { BUILTIN_BOARD_PRESETS, type BoardPolicy } from '../src/policy/boardPolicy.ts';
import { probeResult } from '../ui/scripts/simulationWorker.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';

function part(designator: string, partNumber: string, nets: Record<string, string>, attrs: Partial<ProjectComponent> = {}): ProjectComponent {
  return { designator, uniqueId: designator, partNumber, displayName: partNumber,
    pins: Object.entries(nets).map(([name, net], i) => ({ name, net, number: String(i + 1) })), ...attrs };
}
const cap = (net: string, ratedVoltage = '10V', value = '1uF', ref = 'C1') =>
  part(ref, 'Capacitor', { 1: net, 2: 'GND' }, { ratedVoltage, value });
const res = (value: string, a: string, b: string, ref = 'R1') => part(ref, 'Resistor', { 1: a, 2: b }, { value });
const led = (net: string) => part('LED1', 'LED', { A: net, K: 'GND' });
const ldo = (net: string, pin = 'VIN', ref = 'U1', vout = '3.3') =>
  part(ref, 'AMS1117-' + vout, { GND: 'GND', VOUT: 'VCC', [pin]: net });
const usb = (net: string, role = '') => part('J1', 'USB Type-C ' + role, { VBUS: net, CC1: 'CC1', CC2: 'CC2', GND: 'GND' });
function board(components: ProjectComponent[]): ProjectSnapshot {
  const nets = new Map<string, ProjectNet>();
  for (const { designator, uniqueId, pins } of components) for (const { net, number, name } of pins) {
    if (!net) continue;
    if (!nets.has(net)) nets.set(net, { name: net, pins: [] });
    nets.get(net)!.pins.push({ designator, uniqueId, pinName: name, pinNumber: number });
  }
  return { components, nets: [...nets.values()], projectName: '127', capturedAt: '', netlistSource: 'jlceda_netlist_v2',
    nativeDrcExecuted: false, schDrcPassed: false, schDrcStrictPassed: false, schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [] };
}
const policy = (operatingConditions: BoardPolicy['operatingConditions']) => ({ ...BUILTIN_BOARD_PRESETS['mcu-mainboard'], operatingConditions });
function check(parts: ProjectComponent[], oc?: BoardPolicy['operatingConditions']) {
  const s = board(parts);
  const result = runDeterministicAuditWithCoverage(s, { stages: ['SCH'], policy: oc && policy(oc) });
  assert.equal(result.coverage.stageSummaries?.SCH.runState, 'COMPLETED');
  return { ...result, state: (id: string) => result.coverage.ruleEvaluations?.find(x => x.ruleId === id)?.conclusion };
}
const range = 'ELEC-POWER-VOLTAGE-RANGE', drop = 'DS-LDO-DROPOUT-UNDERVOLT', heat = 'DS-LDO-THERMAL-DISSIPATION';
const derate = 'DERATE-CAP-VOLTAGE', limit = 'ELEC-LED-CURRENT-LIMIT', prog = 'DS-TP4056-PROG-WRONG-NET';

test('H01 LDO extrema are independent, including the unrounded dropout threshold', () => {
  const run = (min: number, nom = min, max = nom) => {
    const r = check([ldo('VIN')], { railVoltages: { VIN: { min, nom, max } }, componentLoads: { U1: { currentA: 0.2 } } });
    return [range, drop, heat].map(r.state);
  };
  assert.deepEqual(run(4, 5, 16), ['FAIL', 'FAIL', 'FAIL']);
  assert.deepEqual(run(5, 5, 16), ['FAIL', 'PASS', 'FAIL']);
  assert.deepEqual(run(5), ['PASS', 'PASS', 'PASS']);
  assert.equal(run(4.399)[1], 'FAIL');
  assert.equal(run(4.4)[1], 'PASS');
  assert.equal(run(4.401)[1], 'PASS');
});

test('H01 backfeed compares pull-up maximum with receiver minimum', () => {
  const parts = [part('U1', 'MCU', { VDD: 'VDD', SDA: 'SDA' }), res('4k7', 'SDA', 'VPU')];
  const same = [parts[0], res('4k7', 'SDA', 'VDD')];
  assert.equal(check(same, { railVoltages: { VDD: { min: 2.5, nom: 3.3, max: 3.6 } } }).state('ELEC-BACKFEED-PATH'), 'PASS');
  for (const [max, min, expected] of [[12, 3.3, 'RISK'], [3.3, 2.5, 'RISK'], [3.3, 3.3, 'PASS']] as const) {
    assert.equal(check(parts, { railVoltages: { VDD: { min, nom: 3.3 }, VPU: { nom: 3.3, max } } }).state('ELEC-BACKFEED-PATH'), expected);
  }
});

test('H02 only a matched regulator treats IN as VIN, and different input nets are ambiguous in both orders', () => {
  for (const pin of ['IN', 'VIN']) {
    const u = ldo('24V', pin);
    assert.equal(check([u]).state(range), 'FAIL');
    assert.equal(check([u, ldo('5V', 'VIN', 'U2')]).state(range), 'FAIL');
  }
  const u = ldo('5V');
  u.pins.push({ name: 'IN', net: '24V', number: '4' });
  for (const pins of [u.pins, [...u.pins].reverse()]) {
    const r = check([{ ...u, pins }]);
    assert.deepEqual([range, drop, heat].map(r.state), ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  }
  u.pins[3].net = '5V';
  assert.equal(check([u]).state(drop), 'PASS');
  const ic = (pin: string) => part('U1', 'CUSTOM', { VDD: '3V3', [pin]: '12V' }, { supplyVoltage: '2.7V~3.6V' });
  assert.equal(check([ic('IN')]).state(range), 'PASS');
  for (const alias of ['AVCC', 'AVDD', 'VCC_IO', 'VDDIO']) assert.equal(check([ic(alias)]).state(range), 'UNKNOWN');
  assert.equal(check([part('U1', 'TJA1051T/3', { VCC: '5V', VIO: '12V' })]).state(range), 'FAIL');
});

test('H06 startup requires populated topology, known rails and applicable evidence per phase', () => {
  for (const parts of [[], [res('1k', 'OUT', 'GND')], [{ ...cap('5V'), addIntoBom: false }]]) {
    const m = buildPowerOnSimulation(board(parts), [], profiles);
    assert.equal(m.boardSummary.overallVerdict, 'INCOMPLETE_DATA');
    assert.deepEqual(m.phases.map(p => p.status), Array(4).fill('UNKNOWN'));
  }
  const m = buildPowerOnSimulation(board([cap('5V')]), [], profiles);
  assert.deepEqual(m.phases.map(p => p.status), ['PASS', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  assert.equal(buildPowerOnSimulation(board([cap('5V'), cap('VCC', '16V', '1uF', 'C2')]), [], profiles).boardSummary.overallVerdict, 'INCOMPLETE_DATA');
});

test('H07 only definite negative conclusions generate startup faults, regardless of severity', () => {
  const parts = [cap('12V')];
  const f = check(parts).findings.find(f => f.ruleId === derate)!;
  for (const conclusion of ['UNKNOWN', 'PASS', 'NOT_APPLICABLE', 'FAIL', 'RISK'] as const) {
    for (const severity of ['low', 'critical'] as const) {
      const m = buildPowerOnSimulation(board(parts), [{ ...f, severity, conclusion } as AuditFinding], profiles);
      const fault = conclusion === 'FAIL' || conclusion === 'RISK';
      assert.equal(m.events.length, Number(fault));
      assert.equal(m.rails[0].status, fault ? 'overstressed' : 'nominal');
      if (conclusion === 'UNKNOWN') {
        assert.equal(m.boardSummary.overallVerdict, 'INCOMPLETE_DATA');
        assert.equal(m.phases[0].status, 'UNKNOWN');
        assert.ok(m.unknownFindings?.some(x => x.ruleId === derate));
      }
    }
  }
  const cs = [led('VCC')];
  assert.equal(buildPowerOnSimulation(board(cs), check(cs).findings, profiles).events.length, 0);
});

test('H08 generic power candidates need topology, and each unresolved capacitor or LED prevents a mixed PASS', () => {
  for (const n of ['V+', 'PWR', 'VPP']) {
    const cs = [led(n), cap(n), cap('3V3', '10V', '1uF', 'C2'), part('J1', 'Header', { 1: n, 2: 'GND' })];
    const r = check(cs);
    assert.ok(r.coverage.unknownRailNets.includes(n));
    assert.deepEqual([limit, derate].map(r.state), ['UNKNOWN', 'UNKNOWN']);
    assert.equal(check(cs, { railVoltages: { [n]: { nom: 12 } } }).state(derate), 'FAIL');
    assert.equal(buildPowerOnSimulation(board([part('J1', 'Header', { PWR: n, GND: 'GND' })]), [], profiles).rails[0]?.voltageV, null);
  }
  assert.deepEqual(check([part('U1', 'Comparator', { IN: 'V+', VCC: '3V3' })]).coverage.unknownRailNets, []);
});

test('H09 a VBUS name alone establishes neither a fixed voltage nor a port role', () => {
  for (const n of ['VBUS', 'USB_VBUS', 'PD_VBUS', 'VBUS_IN', 'VBUS_5V', '5V']) {
    const j = usb(n);
    assert.equal(inspectUsbCc(j, board([j])).role, 'unknown');
    assert.equal(parseVoltageFromNetName(n), n.endsWith('5V') ? 5 : null);
    if (!n.endsWith('5V')) assert.equal(check([cap(n)]).state(derate), 'UNKNOWN');
    assert.equal(check([cap(n)], { railVoltages: { [n]: { nom: 12 } } }).state(derate), 'FAIL');
  }
  for (const role of ['source', 'sink']) {
    const j = usb('PD_VBUS', role);
    assert.equal(inspectUsbCc(j, board([j])).role, role);
  }
  const bus = [res('4k7', 'SDA', 'PD_VBUS'), ...['U1', 'U2'].map(d => part(d, 'MCU', { VDD: '3V3', SDA: 'SDA' }))];
  assert.equal(check(bus, { i2cBusSpeedKhz: { SDA: 100 }, i2cBusCapPf: { SDA: 100 } }).state('PROTO-I2C-PULLUP-RANGE'), 'UNKNOWN');
});

test('H10 LED current limiting requires an installed series resistor without a bypass', () => {
  const mcu = part('U1', 'MCU', { VDD: '3V3', PA1: 'GPIO1' });
  for (const r of [res('10k', 'GPIO1', 'GND'), res('330 DNP', 'GPIO1', 'N'), res('330', 'GPIO1', '3V3')])
    assert.equal(check([led('GPIO1'), mcu, r]).state(limit), 'RISK');
  const array = part('RN1', 'Resistor array', { 1: 'N', 2: '3V3', 3: 'OUT', 4: 'GND' }, { value: '330R' });
  assert.equal(check([led('N'), array]).state(limit), 'UNKNOWN');
  array.resistorArrayChannels = [{ channel: 'CH1', pinA: '1', pinB: '2', netA: 'N', netB: '3V3' }];
  assert.equal(check([led('N'), array]).state(limit), 'PASS');
  assert.equal(check([led('N'), res('0R', 'N', 'M'), res('330', 'M', '3V3', 'R2')]).state(limit), 'PASS');
  const jump = res('0R', 'N', '3V3');
  assert.equal(check([led('N'), jump, res('330', 'N', '3V3', 'R2')]).state(limit), 'FAIL');
  assert.equal(check([led('N'), res('0R', 'N', 'VCC')]).state(limit), 'UNKNOWN');
  for (const net of ['3V3', 'GPIO1']) assert.equal(check([led('N'), res('330', 'N', net), mcu]).state(limit), 'PASS');
  assert.equal(check([led('N'), res('330', 'N', 'VCC')]).state(limit), 'UNKNOWN');
  assert.equal(check([led('N'), { ...res('330', 'N', '3V3'), addIntoBom: false }]).state(limit), 'UNKNOWN');
  assert.equal(check([led('N'), part('U1', 'Constant current LED driver', { OUT: 'N' })]).state(limit), 'UNKNOWN');
});

const excluded = [{ addIntoBom: false }, ...['DNP', 'DNI', 'NC', 'NM', 'NO FIT'].map(libraryValue => ({ libraryValue }))];
test('H11 excluded LDOs, feedback resistors and polarized capacitors cannot drive conclusions', () => {
  const buck = part('U1', 'MP1584EN', { VIN: '12V', FB: 'FB', SW: 'SW', GND: 'GND' });
  const divider = [buck, res('1k', 'FB', 'GND', 'R2')];
  const top = res('4k7', 'VCC', 'FB');
  const voltage = (cs: ProjectComponent[]) => buildCircuitContext(board(cs), profiles).resolveNetVoltage('VCC');
  assert.equal(voltage([...divider, top]), 4.56);
  for (const flags of excluded) {
    assert.equal(voltage([{ ...ldo('5V'), ...flags }]), null);
    assert.equal(voltage([...divider, { ...top, ...flags }]), null);
    const c = part('C1', 'Tantalum', { '+': 'GND', '-': '5V' }, { ratedVoltage: '2V', ...flags });
    assert.deepEqual([derate, 'ELEC-CAP-POLARITY-REVERSED'].map(check([c]).state), ['NOT_RUN', 'NOT_RUN']);
  }
});

test('H12 source ranges on the same rail must agree independent of order, label or policy', () => {
  const u = ldo('7V'), v = ldo('7V', 'VIN', 'U2', '5.0');
  const conflicts = [ [u, v], [v, u] ].map(cs => {
    const ctx = buildCircuitContext(board(cs), profiles);
    assert.equal(ctx.resolveNetVoltageSpec('VCC'), null);
    assert.equal(ctx.resolveNetPotential('VCC'), null);
    assert.equal(check([...cs, cap('VCC')]).state(derate), 'UNKNOWN');
    assert.equal(ctx.railConflicts.length, 1);
    return ctx.railConflicts;
  });
  assert.deepEqual(conflicts[0], conflicts[1]);
  for (const other of [{ ...v, addIntoBom: false }, ldo('7V', 'VIN', 'U2')])
    assert.equal(buildCircuitContext(board([u, other]), profiles).resolveNetVoltage('VCC'), 3.3);
  const declared = buildCircuitContext(board([u]), profiles, policy({ railVoltages: { VCC: { nom: 5 } } }));
  assert.equal(declared.resolveNetVoltage('VCC'), null);
  u.pins[1].net = '5V';
  const named = buildCircuitContext(board([u]), profiles);
  assert.equal(named.resolveNetPotential('5V'), null);
  assert.equal(named.resolveNetVoltage('5V'), null);
});

test('H13 placement BOM overrides device defaults, conflicting identities cannot select a regulator', () => {
  function parse(bom: string, override: string, mpn = '', id = '') {
    const rec = (type: string, id: string, data: object) => JSON.stringify({ type, id }) + '||' + JSON.stringify(data) + '|';
    const head = (docType: string, uuid: string) => rec('DOCHEAD', uuid, { docType, uuid });
    const attr = (parentId: string, key: string, value: string) => rec('ATTR', parentId + key, { parentId, key, value });
    return parseEpro2SchematicRecordStream([
      head('SYMBOL', 'sym'), rec('PIN', 'p', { x: 0, y: 0 }), attr('p', 'Pin Number', '1'), attr('p', 'Pin Name', 'VIN'),
      head('DEVICE', 'dev'), rec('META', 'm', { attributes: { 'Manufacturer Part': 'AMS1117-3.3', 'Supplier Part': 'C6186', 'Add into BOM': bom } }),
      head('SCH_PAGE', 's'), rec('COMPONENT', 'c', { partId: 'TEST.1', x: 0, y: 0, rotation: 0 }),
      attr('c', 'Designator', 'U1'), attr('c', 'Symbol', 'sym'), attr('c', 'Device', 'dev'),
      attr('c', 'Add into BOM', override), attr('c', 'Manufacturer Part', mpn), attr('c', 'Supplier Part', id),
    ].join('\n'));
  }
  assert.equal(parse('yes', 'no').components[0].addIntoBom, false);
  assert.equal(parse('no', 'yes').components[0].addIntoBom, true);
  assert.equal(parse('no', '').components[0].addIntoBom, false);
  assert.ok(matchDatasheetProfile(parse('yes', 'yes', 'AMS1117-3.3').components[0]));
  for (const r of [parse('yes', 'yes', 'AMS1117-5.0'), parse('yes', 'yes', '', 'C6188')]) {
    assert.match(r.warnings.join(' '), /IDENTITY.*UNKNOWN.*U1/);
    assert.equal(matchDatasheetProfile(r.components[0]), undefined);
    assert.equal(check(r.components).state(range), 'UNKNOWN');
    assert.equal(buildUniversalGraph(r.components).parts[0].fitted, false);
  }
});

test('H14 BOM, graph, planned netlists and actual worker all exclude unfitted divider arms', async () => {
  for (const flags of [...excluded, { value: '1k DNP' }, { value: '1k NC' }]) {
    const s = board([{ ...res('1k', '3V3', 'OUT'), ...flags }, res('1k', 'OUT', 'GND', 'R2')]);
    assert.equal(auditBomSmtCostdown(s).items.find(i => i.designator === 'R1')?.action, 'SKIPPED_DNP');
    const g = buildUniversalGraph(s.components);
    assert.equal(g.parts[0].fitted, false);
    assert.ok(planSimulation(g).jobs.every(j => !/^r1\s/im.test(j.netlist) && !j.refs.includes('R1')));
    const b = (await runSimulationPreflight(s)).boards[0];
    assert.ok(b.jobs.every(j => !j.refs.includes('R1')));
    assert.equal(b.counts.errors, 0);
  }
  const normal = board([res('1k', '3V3', 'OUT'), res('1k', 'OUT', 'GND', 'R2')]);
  assert.ok((await runSimulationPreflight(normal)).boards[0].jobs.some(j => j.state === 'succeeded' && j.result?.value === 0.5));
});

test('H15 unknown VBUS capacitance blocks PASS but never hides an exceeded lower bound', () => {
  const second = { ...usb('B_VBUS', 'sink'), uniqueId: 'J2', designator: 'J2' };
  const ports = [usb('VBUS', 'sink'), second, cap('VBUS'), cap('B_VBUS', '16V', '???', 'C2')];
  assert.equal(check(ports).state('PROTO-USB-VBUS-CAP-EXCEEDED'), 'UNKNOWN');
  for (const [v1, v2, expected] of [['1uF', '???', 'UNKNOWN'], ['22uF', '???', 'RISK'], ['1uF', '22uF NM', 'PASS'], ['1uF', '10uF', 'PASS']]) {
    const cs = [usb('VBUS', 'sink'), cap('VBUS', '16V', v1), cap('VBUS', '16V', v2, 'C2')];
    assert.equal(check(cs).state('PROTO-USB-VBUS-CAP-EXCEEDED'), expected);
  }
});

test('H20 DC current sources need a return path and small KCL residuals at the worker and engine', async () => {
  const deck = (body: string) => 'test\nI1 in 0 1m\n' + body + '\n.options filetype=ascii savecurrents\n.op\n.end\n';
  for (const body of ['', 'C1 in 0 1u', 'R1 a 0 1k', 'R1 in a 1k'])
    await assert.rejects(simulate(deck(body)), /DC|回路|singular/);
  const netlist = deck('R1 in 0 1k');
  const plot = await simulate(netlist);
  const job = { mode: 'op' as const, netlist, probe: 'v(in)' };
  assert.equal(probeResult(job, plot).value, -1);
  assert.throws(() => probeResult({ ...job, netlist: deck('') }, plot), /DC|回路/);
  const unbalanced = structuredClone(plot);
  unbalanced.traces.find(t => t.name === 'v(in)')!.y[0] = -0.5;
  unbalanced.traces.find(t => t.name === 'i(@r1[i])')!.y[0] = -0.0005;
  assert.throws(() => probeResult(job, unbalanced), /KCL.*in/);
  plot.traces.find(t => t.name === 'i(@r1[i])')!.y[0] = -0.0001;
  assert.throws(() => probeResult(job, plot), /KCL/);
});

const charger = (net: string) => part('U1', 'TP4056', { TEMP: 'GND', PROG: net, GND: 'GND', VCC: '5V' }, { footprint: 'SOP8' });
test('H21 TP4056 PROG respects confirmed rails, including shared supplies, and excludes sense or enable signals', () => {
  for (const n of ['SET', 'VCC_SENSE', 'VDD_EN'])
    assert.ok(!check([charger(n), res('1k2', n, 'GND')]).findings.some(f => f.ruleId === prog));
  for (const n of ['24V', '5V', 'MAIN_IN']) {
    const c = charger(n);
    if (n === 'MAIN_IN') c.pins[3].net = n;
    assert.equal(check([c]).state(prog), 'FAIL');
  }
  assert.equal(check([charger('VCC')]).state(prog), 'UNKNOWN');
});

test('H23 scoped local nets retain voltage evidence, explicit @ names and separate boards stay isolated', () => {
  const nets = new BoardNets();
  const parts = [ldo('24V'), ldo('24V', 'VIN', 'U2'), ldo('24V@P1', 'VIN', 'U3')];
  parts.forEach((c, i) => nets.add(c.pins[2], c.uniqueId, c.designator, 'P' + (i + 1)));
  const s = board(parts);
  s.nets = nets.finish();
  const ctx = buildCircuitContext(s, profiles);
  assert.equal(new Set(parts.map(c => c.pins[2].net)).size, 3);
  assert.deepEqual(parts.map(c => ctx.resolveNetVoltage(c.pins[2].net)), [24, 24, null]);
  assert.equal(buildCircuitContext(board([ldo('24V@P2')]), profiles).resolveNetVoltage('24V@P2'), null);
});

test('H24 only bounded bidirectional TVS model tokens exempt reverse checks', () => {
  const conflict = part('D1', 'SMBJ5.0A', { A: '5V', K: 'GND' }, { description: 'bidirectional TVS' });
  assert.equal(check([conflict]).state('ELEC-DIODE-POLARITY-REVERSED'), 'UNKNOWN');
  for (const mpn of ['SMBJ5.0CA', 'SMBJ12CA', 'P6KE6.8CA', 'SMBJ5.0A', 'SMBJ5.0CAX']) {
    const d = part('D1', mpn, { A: '5V', K: 'GND' });
    assert.equal(isBidirectionalTvsOrSuppressor(d), mpn.endsWith('CA'));
    assert.equal(check([d]).state('ELEC-DIODE-POLARITY-REVERSED') === 'FAIL', !mpn.endsWith('CA'));
  }
});

test('H25 voltage extraction rejects multiple distinct ratings in either order and AC ambiguity', () => {
  for (const rating of ['10V/4V', '4V/10V', '10V 16V', '10VAC/10VDC', '']) {
    const c = cap('5V', rating);
    assert.equal(extractCapacitorRatedVoltage(c), null);
    assert.equal(check([c, cap('3V3', '16V', '1uF', 'C2')]).state(derate), 'UNKNOWN');
  }
  assert.equal(extractCapacitorRatedVoltage(cap('5V', '', '1uF 10V 16V')), null);
  assert.equal(extractCapacitorRatedVoltage(cap('5V', '10V', '1uF 4V')), null);
  assert.equal(extractCapacitorRatedVoltage(cap('5V', '10V/10V')), 10);
  assert.equal(extractCapacitorRatedVoltage(cap('5V', '', '1uF ±10% 6.3V')), 6.3);
});

test('H26 pin-number mismatches, missing or duplicate pins are reported separately from forbidden connections', () => {
  for (const number of ['3', '', '2']) {
    const c = charger('24V');
    if (number === '2') c.pins.push({ name: 'OTHER', number, net: '' });
    else c.pins[1].number = number;
    const r = check([c]);
    assert.equal(r.state('DS-PIN-CONFLICT'), 'UNKNOWN');
    assert.ok(!r.findings.some(f => f.ruleId === prog));
    const f = r.findings.find(f => f.ruleId === 'DS-PIN-CONFLICT')!;
    assert.match(f.evidence, /PROG.*#2/);
    if (number === '3') assert.match(f.evidence, /#3/);
  }
  assert.ok(!check([{ ...charger('24V'), footprint: 'QFN32' }]).findings.some(f => f.ruleId === 'DS-PIN-CONFLICT'));
});
