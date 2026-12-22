// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { definitions, type OperatingPoint } from '../src/analyzer/engineering/catalog.ts';
import { getRuleContract } from '../src/analyzer/ruleContract.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { clonePresetPolicy, validateBoardPolicy } from '../src/policy/boardPolicy.ts';
import { matchDatasheetProfile } from '../src/datasheet/profileLoader.ts';
import { precisionProfiles } from '../src/datasheet/precisionDevices.ts';
import { validateProjectDatasheetProfile } from '../src/datasheet/profileValidation.ts';

const bus = 'DATA 温度/9',
  rail = 'REG_A';
function part(designator: string, partNumber: string, pins: Record<string, string>, value?: string): ProjectComponent {
  return {
    designator,
    partNumber,
    uniqueId: 'id-' + designator,
    displayName: partNumber,
    value,
    addIntoBom: true,
    pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })),
  };
}
function board(components: ProjectComponent[]): ProjectSnapshot {
  const map = new Map<string, ProjectSnapshot['nets'][number]>();
  for (const c of components)
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!map.has(p.net)) map.set(p.net, { name: p.net, pins: [] });
      map
        .get(p.net)!
        .pins.push({ designator: c.designator, uniqueId: c.uniqueId, pinName: p.name, pinNumber: p.number });
    }
  return {
    components,
    nets: [...map.values()],
    projectName: 'test',
    capturedAt: '2026-12-17',
    netlistSource: 'jlceda_netlist_v2',
    schDrcItems: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    pcbDrcState: 'passed',
    pcbDrcItems: [],
  };
}
function point(
  ruleId: string,
  values: Record<string, number>,
  designator = 'U1',
  opt: Partial<OperatingPoint> = {}
): OperatingPoint {
  return { ruleId, designator, net: bus, source: 'bench A / 25 °C', values, ...opt };
}
function circuit(net = bus, model = 'other IC') {
  return board([
    part('U1', model, { OUT: net }),
    part('U2', 'receiver', { IN: net }),
    part('C1', 'MLCC', { 1: net, 2: rail }, '10uF'),
    part('L1', 'inductor', { 1: net, 2: rail }, '10uH'),
    part('Q1', 'power MOSFET', { G: net, S: 'REF', D: 'LOAD' }),
  ]);
}
function policy(p: OperatingPoint) {
  const b = clonePresetPolicy('mcu-mainboard');
  b.operatingConditions = { engineering: [p], railVoltages: { [rail]: { nom: 3.3 } } };
  const result = validateBoardPolicy(b);
  assert.ok(result.ok, result.errors.join(','));
  return result.policy!;
}
function result(p: OperatingPoint, s = circuit()) {
  const r = audit(s, { policy: policy(p) });
  const out = r.coverage.engineeringResults!.find((x) => x.ruleId === p.ruleId)!;
  const rec = r.coverage.ruleEvaluations!.find((x) => x.ruleId === p.ruleId)!;
  assert.equal(rec.conclusion, out.conclusion);
  if (out.conclusion !== 'NOT_RUN') assert.equal(rec.counts[out.conclusion], 1);
  const f = r.findings.find((x) => x.ruleId === p.ruleId);
  if (out.conclusion === 'FAIL' || out.conclusion === 'RISK') {
    assert.equal(f?.conclusion, out.conclusion);
    assert.equal(f?.autoFixable, false);
    assert.ok(f?.structuredEvidence?.basis);
    assert.ok(f?.evidence.includes('bench A'));
  } else assert.equal(f, undefined);
  return out;
}
const gate = point('ELEC-GATE-CHARGE', { chargeNc: 40, driveV: 10, fsKhz: 100, budgetMa: 4, budgetMw: 40 }, 'Q1');
const miller = point(
  'ELEC-MILLER-TURNON',
  {
    driveV: 10,
    plateauV: 6,
    thresholdV: 2,
    driverOhm: 2,
    gateOhm: 6,
    internalOhm: 2,
    cissPf: 1500,
    crssPf: 100,
    vdsV: 40,
    loadA: 5,
    fsKhz: 100,
    budgetMw: 200,
  },
  'Q1'
);
const noise = point(
  'PROTO-DC-NOISE-MARGIN',
  { vohMinV: 2.5, volMaxV: 0.55, vihMinV: 2, vilMaxV: 0.8, requiredMarginV: 0.25 },
  'U1',
  { peer: 'U2' }
);
const checks: [OperatingPoint, string, number, number, string][] = [
  [gate, 'budgetMw', 41, 39, 'PASS'],
  [miller, 'budgetMw', 201, 199, 'PASS'],
  [noise, 'requiredMarginV', 0.2, 0.26, 'PASS'],
  [
    point('ELEC-STARTUP-INRUSH', { effectiveUf: 100, swingV: 5, rampUs: 1000, budgetA: 0.5 }, 'C1', { rail }),
    'budgetA',
    0.6,
    0.4,
    'PASS',
  ],
  [
    point(
      'ELEC-BUCK-PEAK-CURRENT',
      { vinV: 12, voutV: 6, duty: 0.5, fsKhz: 300, inductanceUh: 10, loadA: 2, isatA: 2.5 },
      'L1',
      { rail }
    ),
    'isatA',
    3,
    2.49,
    'PASS',
  ],
  [
    point('ELEC-BUCK-RIPPLE', { rippleA: 1, fsKhz: 500, effectiveUf: 10, esrMohm: 20, budgetMv: 45 }, 'C1', { rail }),
    'budgetMv',
    46,
    44,
    'PASS',
  ],
  [
    point('ELEC-BUCK-UNLOAD', { stepA: 2, inductanceUh: 10, voutV: 5, allowedMv: 100, effectiveUf: 40 }, 'C1', {
      rail,
    }),
    'effectiveUf',
    41,
    39,
    'PASS',
  ],
  [
    point('ELEC-OPAMP-WINDOW', {
      cmMinV: -2,
      cmMaxV: 2,
      outMinV: -3,
      outMaxV: 3,
      cmLowV: -2,
      cmHighV: 2,
      swingLowV: -3,
      swingHighV: 3,
    }),
    'outMaxV',
    2,
    3.001,
    'PASS',
  ],
  [point('ELEC-OPAMP-SLEW', { vppV: 5, frequencyKhz: 100, slewVPerUs: Math.PI / 2 }), 'slewVPerUs', 1.58, 1.56, 'RISK'],
  [
    point('ELEC-ADC-ACQUISITION', {
      bits: 10,
      sourceOhm: 10000,
      switchOhm: 7000,
      internalOhm: 1000,
      holdPf: 10,
      amplifierUs: 2,
      temperatureUs: 1.25,
      acquisitionUs: 3.25 + 0.18 * Math.log(2047),
    }),
    'acquisitionUs',
    5,
    4.6,
    'PASS',
  ],
];
for (const [p, k, good, bad, edge] of checks) {
  test(p.ruleId + ' | budget, violation and exact limit', () => {
    const change = (n: number) => ({ ...p, values: { ...p.values, [k]: n } });
    assert.equal(result(change(good)).conclusion, 'PASS');
    assert.equal(result(p).conclusion, edge);
    assert.equal(result(change(bad)).conclusion, getRuleContract(p.ruleId).defaultConclusion);
    const alias = 'IO/SDA–B';
    assert.equal(result({ ...change(good), net: alias }, circuit(alias, 'alternate component')).conclusion, 'PASS');
  });
  test(p.ruleId + ' | no assumed values, DNP, off-net and ambiguous', () => {
    for (const key of Object.keys(p.values)) {
      const clone = structuredClone(p);
      delete clone.values[key];
      assert.equal(result(clone).conclusion, 'UNKNOWN', key);
    }
    const s = circuit(),
      main = s.components.find((c) => c.designator === p.designator)!;
    assert.equal(result({ ...p, net: 'absent' }, s).conclusion, 'UNKNOWN');
    main.addIntoBom = false;
    assert.equal(result(p, s).conclusion, 'NOT_APPLICABLE');
    main.addIntoBom = true;
    s.uncertainPinKeys = [p.designator + '.1'];
    assert.equal(result(p, s).conclusion, 'UNKNOWN');
  });
}

const pull = point(
  'PROTO-I2C-PULLUP-WINDOW',
  { modeKhz: 400, busPf: 100, volMaxV: 0.4, iolMa: 3, tolerancePct: 1 },
  'U1',
  { rail }
);
const resistor = (des: string, value: string, ref = rail) => part(des, 'resistor', { 1: bus, 2: ref }, value);
const wired = (...rs: ProjectComponent[]) => board([part('U1', 'sensor', { SDA: bus }), ...rs]);
test('PROTO-I2C-PULLUP-WINDOW | equivalent R, limits, assembly and board policy', () => {
  const s = wired(resistor('R1', '4K7'), resistor('R2', '4.7kΩ'));
  assert.equal(result(pull, s).conclusion, 'PASS');
  s.components[2].addIntoBom = false;
  assert.equal(result(pull, s).conclusion, 'RISK');
  assert.equal(result(pull, wired(resistor('R1', '910R'))).conclusion, 'RISK');
  const edge = { ...pull, values: { ...pull.values, tolerancePct: 0, busPf: 300e3 / (0.8473 * 2000) } };
  assert.equal(result(edge, wired(resistor('R1', '2k'))).conclusion, 'PASS');
  assert.equal(result(edge, wired(resistor('R1', '2001'))).conclusion, 'RISK');
  for (const r of [resistor('R2', 'DNI'), resistor('R2', '1k', 'VIO2'), resistor('R2', '0R')])
    assert.equal(result(pull, wired(r)).conclusion, 'UNKNOWN');
  const b = policy(pull);
  b.rules.i2cPullupPolicy = 'external-on-host';
  assert.equal(
    audit(s, { policy: b }).coverage.engineeringResults?.find((r) => r.ruleId === pull.ruleId)?.conclusion,
    'UNKNOWN'
  );
  assert.equal(result({ ...pull, values: { ...pull.values, modeKhz: 3400 } }, s).conclusion, 'UNKNOWN');
});
test('ELEC-INAMP-BIAS-RETURN | floating, direct return, complex path', () => {
  const p = point('ELEC-INAMP-BIAS-RETURN', {}, 'U1', { rail });
  const ac = part('C1', 'MLCC', { 1: 'mic', 2: bus }, '100nF');
  assert.equal(result(p, wired(ac)).conclusion, 'RISK');
  assert.equal(result(p, wired(ac, resistor('R1', '1M'))).conclusion, 'PASS');
  assert.equal(result(p, wired(ac, resistor('R1', '1M', 'mid'))).conclusion, 'UNKNOWN');
  ac.addIntoBom = false;
  assert.equal(result(p, wired(ac)).conclusion, 'UNKNOWN');
});
test('ELEC-XTAL-LOAD-VALUE | ST example and asymmetric network', () => {
  const p = point('ELEC-XTAL-LOAD-VALUE', { strayPf: 5, targetPf: 15, tolerancePf: 0 }, 'Y1', { rail });
  const s = board([
    part('Y1', 'crystal', { 1: bus, 2: 'OSC_B' }),
    part('C1', 'A', { 1: bus, 2: rail }, '20pF'),
    part('C2', 'B', { 1: 'OSC_B', 2: rail }, '20pF'),
  ]);
  assert.equal(result(p, s).conclusion, 'PASS');
  s.components[1].value = '10pF';
  assert.equal(result(p, s).conclusion, 'RISK');
  s.components[2].addIntoBom = false;
  assert.equal(result(p, s).conclusion, 'UNKNOWN');
  s.components[0].addIntoBom = false;
  assert.equal(result(p, s).conclusion, 'NOT_APPLICABLE');
});

function chain() {
  const s = board([part('J1', 'source', { 1: bus }), part('D1', 'TVS', { 1: bus })]);
  s.pcbVias = [];
  s.pcbPads = ['J1', 'D1'].map((designator, i) => ({
    designator,
    net: bus,
    layer: 1,
    pinNumber: '1',
    xMil: i * 1000,
    yMil: 0,
  }));
  s.pcbTraceSegments = [
    { net: bus, layer: 1, widthMil: 8, x1Mil: 0, y1Mil: 0, x2Mil: 500, y2Mil: 0 },
    { net: bus, layer: 1, widthMil: 8, x1Mil: 1000, y1Mil: 0, x2Mil: 500, y2Mil: 0 },
  ];
  return s;
}
test('PCB-DC-PATH | independent voltage drop, vias, copper slots, overload and incomplete topology', () => {
  const values = { currentA: 1, copperOz: 1, ambientC: 25, maxRiseC: 100, maxDropMv: 90, viaMohm: 0 };
  const p = point('PCB-DC-PATH', values, 'J1', { peer: 'D1' });
  const s = chain();
  const check = (delta = {}) => result({ ...p, values: { ...values, ...delta } }, s);
  // 125 squares × 0.48 mΩ/square × 1.39 at 125 °C
  assert.match(check().detail, /83\.4 mV/);
  assert.equal(check().conclusion, 'PASS');
  assert.equal(check({ maxDropMv: 80 }).conclusion, 'RISK');
  assert.equal(check({ currentA: 4 }).conclusion, 'RISK');
  assert.equal(check({ currentA: -1 }).conclusion, 'UNKNOWN');
  const ring = (lo: number, hi: number) => [[lo,-50],[hi,-50],[hi,50],[lo,50]].map(([xMil,yMil]) => ({ xMil,yMil }));
  s.pcbCopperAreas = [{ layer: 1, net: bus, contoursMil: [ring(-50,1050)] }];
  assert.equal(check({ maxDropMv: 10 }).conclusion, 'PASS');
  s.pcbCopperAreas[0].contoursMil!.push(ring(200,210));
  assert.notEqual(check({ maxDropMv: 10 }).conclusion, 'PASS');
  s.pcbCopperAreas = [];
  s.pcbTraceSegments![1].layer = s.pcbPads![1].layer = 2;
  assert.equal(check().conclusion, 'UNKNOWN');
  s.pcbVias = [{ net: bus, xMil: 500, yMil: 0, holeDiameterMil: 8, diameterMil: 16 }];
  assert.equal(check().conclusion, 'UNKNOWN');
  assert.match(check({ viaMohm: 10 }).detail, /93\.4 mV/);
  assert.equal(check({ viaMohm: 10 }).conclusion, 'RISK');
  s.pcbVias[0].layers = [1,15];
  assert.equal(check({ viaMohm: 10 }).conclusion, 'UNKNOWN');
});

test('PCB-DC-PATH | parallel routes share current and a duplicated edge is not a second branch', () => {
  const s = chain();
  const p = point('PCB-DC-PATH', { currentA: 1, copperOz: 1, ambientC: 25, maxRiseC: 100, maxDropMv: 60, viaMohm: 0 }, 'J1', { peer: 'D1' });
  const lines = s.pcbTraceSegments!;
  lines[0].y2Mil = lines[1].y2Mil = 100;
  lines.push(...lines.map(t => ({ ...t, y2Mil: -100 })));
  assert.equal(result(p, s).conclusion, 'PASS');
  assert.match(result(p, s).detail, /42[.]52/);
  lines.push({ ...lines[0] });
  assert.equal(result(p, s).conclusion, 'UNKNOWN');
});

test('fixed buck | resistor selection, wrong FB rail and adjustable ordering code', () => {
  const s = board([part('U5','TPS62867RQYR',{VIN:'SYS_5V',FB:'CORE_0V8',VOS:'CORE_0V8','VSET/MODE':'MODE'}),
    part('R5','12.1kΩ ±1%',{1:'MODE',2:'GND'},'12.1kΩ')]);
  const check = () => audit(s, { stages: ['SCH'] }).coverage.ruleEvaluations!.find(r => r.ruleId === 'DS-FIXED-BUCK-FEEDBACK')!.conclusion;
  assert.equal(check(), 'PASS');
  s.components[1].value = '133kΩ';
  s.components[1].partNumber = '133kΩ ±1%';
  assert.equal(check(), 'RISK');
  s.components[0].partNumber = 'TPS6282533DMQR';
  assert.equal(check(), 'RISK');
  s.components[0].partNumber = 'TPS62825DMQR';
  assert.notEqual(check(), 'PASS');
  assert.notEqual(check(), 'RISK');
});

test('reference divider | measured tolerance, extra load, open leg, override and IC identity', () => {
  const s = board([part('U2','RS128M32LD3D1LMZ-125BT',{VREFDQ: 'BIAS'}),
    part('R1','100Ω ±1%',{1:'DDR_1V2',2:'BIAS'},'100Ω'),
    part('R2','200Ω ±1%',{1:'BIAS',2:'GND'},'200Ω'),
    part('C1','100nF 6.3V',{1:'DDR_1V2',2:'BIAS'},'100nF')]);
  const policy = clonePresetPolicy('mcu-mainboard');
  const run = () => audit(s,{stages:['SCH'],policy});
  const bias = () => run().coverage.derivedRails?.find(r => r.net === 'BIAS');
  assert.ok(Math.abs(bias()!.voltageV - 0.8) < 1e-9);
  assert.ok(bias()!.minV! < 0.795 && bias()!.maxV! > 0.805);
  s.components[1].addIntoBom = false;
  assert.equal(bias(), undefined);
  s.components[1].addIntoBom = true;
  s.components.push(part('R3','20kΩ ±1%',{1:'BIAS',2:'GND'},'20kΩ'));
  assert.equal(bias(), undefined);
  s.components.pop();
  s.components[0].pins[0].name = 'OUT';
  assert.equal(bias(), undefined);
  s.components[0].pins[0].name = 'VREFDQ';
  policy.operatingConditions = { railVoltages: { BIAS: { nom: 1.1 } } };
  assert.equal(bias()!.voltageV, 1.1);
  s.components[0].pins[0].net = 'GND';
  assert.ok(run().findings.some(f => f.ruleId.includes('RS128M32-VREF')));
  assert.equal(matchDatasheetProfile(part('U1','K230D',{}))?.profileId, undefined);
  assert.equal(matchDatasheetProfile(part('U7','TPS62825DMQR',{}))?.profileId, 'TPS62825-DMQ');
});

const routes = [
  point('PCB-EDGE-DELAY', { riseNs: 0.3048, fallNs: 2, delayPsPerMm: 6 }, 'J1', { peer: 'D1' }),
  point('PCB-RS485-STUB', { riseNs: 1.524, delayPsPerMm: 6 }, 'J1', { peer: 'D1' }),
  point('PCB-ESD-BEND', {}, 'J1', { peer: 'D1' }),
];
for (const p of routes) {
  test(p.ruleId + ' | path order, exact limit and beyond', () => {
    const s = chain();
    if (p.ruleId === 'PCB-ESD-BEND') {
      assert.equal(result(p, s).conclusion, 'PASS');
      s.pcbPads![1].yMil = s.pcbTraceSegments![1].y1Mil = 500;
      assert.equal(result(p, s).conclusion, 'PASS');
      s.pcbPads![1].xMil = s.pcbTraceSegments![1].x1Mil = 500;
      assert.equal(result(p, s).conclusion, 'RISK');
    } else {
      assert.equal(result(p, s).conclusion, p.ruleId === 'PCB-EDGE-DELAY' ? 'RISK' : 'PASS');
      assert.equal(result({ ...p, values: { ...p.values, riseNs: 3 } }, s).conclusion, 'PASS');
      assert.equal(result({ ...p, values: { ...p.values, riseNs: 0.2 } }, s).conclusion, 'RISK');
    }
  });
  test(p.ruleId + ' | branch, gap, via, missing peer, assembly', () => {
    const s = chain();
    assert.equal(result({ ...p, peer: undefined }, s).conclusion, 'UNKNOWN');
    s.pcbTraceSegments!.push({ ...s.pcbTraceSegments![1], y1Mil: 100 });
    assert.equal(result(p, s).conclusion, 'UNKNOWN');
    s.pcbTraceSegments!.pop();
    s.pcbTraceSegments![1].x2Mil = 502;
    assert.equal(result(p, s).conclusion, 'UNKNOWN');
    s.pcbTraceSegments![1].x2Mil = 500;
    s.pcbVias!.push({ net: bus, xMil: 500, yMil: 0, holeDiameterMil: 10, diameterMil: 20 });
    assert.equal(result(p, s).conclusion, 'UNKNOWN');
    s.components[1].addIntoBom = false;
    assert.equal(result(p, s).conclusion, 'NOT_APPLICABLE');
  });
}
const adc = (des: string, addr: string, name = 'ADS1115IDGSR', data = bus) =>
  part(des, name, { VDD: rail, GND: 'COM', ADDR: addr, SDA: data, SCL: 'CLK' });
const monitor = (des: string, a1: string, a0: string, name = 'INA228AIDGSR') =>
  part(des, name, { VS: rail, VBUS: '+24V', GND: 'COM', A1: a1, A0: a0, SDA: bus, SCL: 'CLK' });
const addresses = (...cs: ProjectComponent[]) =>
  audit(board(cs)).coverage.engineeringResults!.filter((r) => r.ruleId === 'PROTO-I2C-STRAP-COLLISION');
test('PROTO-I2C-STRAP-COLLISION | all four and sixteen codes, two families, different nets', () => {
  const refs = ['COM', rail, bus, 'CLK'];
  const group = refs.flatMap((r, i) => refs.map((a, j) => monitor('U' + (i * 4 + j), r, a)));
  const out = addresses(...group)[0];
  assert.equal(out.conclusion, 'PASS');
  for (let i = 0; i < 16; i++) assert.ok(out.detail.includes('U' + i + '=0x' + (64 + i).toString(16)));
  for (const [i, r] of refs.entries()) {
    const pair = addresses(group[8 + i], adc('A', r));
    assert.equal(pair[0].conclusion, 'RISK');
    assert.match(pair[0].detail, /0x4[89ab]/);
  }
  assert.equal(addresses(adc('U1', rail), adc('U2', rail, 'ADS1013', 'DATA2'))[0].conclusion, 'NOT_APPLICABLE');
  assert.equal(addresses(adc('U1', rail), adc('U2', rail, 'ADS1014IRUGR'))[0].conclusion, 'RISK');
  assert.equal(addresses(adc('U1', rail), adc('U2', 'via buffer'))[0].conclusion, 'UNKNOWN');
  const spare = adc('U2', rail);
  spare.addIntoBom = false;
  assert.ok(addresses(adc('U1', rail), spare).every((r) => r.conclusion === 'NOT_APPLICABLE'));
});
test('DS-ADS-ADDR-FLOAT and DS-INA226-ADDR-FLOAT | certain open vs unparsed and DNP', () => {
  for (const [c, id] of [
    [adc('U1', ''), 'DS-ADS-ADDR-FLOAT'],
    [monitor('U1', '', 'COM'), 'DS-INA226-ADDR-FLOAT'],
  ] as const) {
    const s = board([c]);
    assert.ok(audit(s).findings.some((f) => f.ruleId === id && f.conclusion === 'FAIL'));
    s.netlistSource = 'canvas_fallback';
    assert.ok(!audit(s).findings.some((f) => f.ruleId === id));
    s.netlistSource = 'epro2_schema';
    c.addIntoBom = false;
    assert.ok(!audit(s).findings.some((f) => f.ruleId === id));
  }
});
test('Precision devices | citations, supply pins vs sense pin, exact voltage limits', () => {
  for (const profile of precisionProfiles) {
    assert.ok(validateProjectDatasheetProfile(profile).ok, profile.profileId);
    assert.match(profile.documentSha256!, /^[0-9a-f]{64}$/);
  }
  assert.equal(matchDatasheetProfile(adc('U1', rail, 'ADS1115 module')), undefined);
  assert.equal(matchDatasheetProfile(adc('U1', rail, 'ADS11150')), undefined);
  for (const [c, minV] of [
    [adc('U1', rail, 'ads1113'), 2],
    [adc('U1', rail, 'ADS1015IDGST'), 2],
    [monitor('U1', rail, rail, 'INA219AIDCNR'), 3],
    [monitor('U1', rail, rail, 'INA226AIDGSR'), 2.7],
    [monitor('U1', rail, rail), 2.7],
  ] as const) {
    const policy = clonePresetPolicy('mcu-mainboard');
    for (const nom of [minV - 0.01, minV, 5.5, 5.51]) {
      policy.operatingConditions = { railVoltages: { [rail]: { nom } } };
      const errors = audit(board([c]), { policy }).findings.filter((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
      assert.equal(errors.length, nom < minV || nom > 5.5 ? 1 : 0, c.partNumber + ' ' + nom);
      assert.ok(!errors.some((f) => f.nets.includes('+24V')));
    }
  }
});
test('Execution contract | stage isolation, disabled, cancellation and fallback', () => {
  const policy0 = policy(gate),
    s = circuit();
  const get = (options: Parameters<typeof audit>[1]) =>
    audit(s, options).coverage.ruleEvaluations!.find((r) => r.ruleId === gate.ruleId)!;
  for (const r of [
    get({}),
    get({ policy: policy0, stages: ['PCB'] }),
    get({ policy: policy0, disabledRuleIds: [gate.ruleId] }),
  ]) {
    assert.equal(r.conclusion, 'NOT_RUN');
    assert.equal(r.counts.PASS, 0);
    assert.equal(r.counts.NOT_APPLICABLE, 0);
  }
  assert.equal(get({ policy: policy0, signal: AbortSignal.abort() }).conclusion, 'UNKNOWN');
  s.netlistSource = 'canvas_fallback';
  assert.equal(get({ policy: policy0 }).conclusion, 'UNKNOWN');
  s.schDrcStrictPassed = false;
  s.schDrcDegraded = true;
  s.pcbDrcState = 'skipped';
  const r = audit(s);
  assert.notEqual(r.coverage.stageSummaries?.SCH.conclusion, 'PASS');
  assert.equal(r.coverage.stageSummaries?.PCB.conclusion, 'UNKNOWN');
  assert.equal(r.coverage.ruleEvaluations!.find((x) => x.ruleId === 'DS-MOSFET-VGS-EXCEEDED')!.counts.PASS, 0);
});
test('Execution contract | invalid fields, waived and shadow records never become PASS', () => {
  const p = { ...gate, values: { ...gate.values, budgetMw: 2 } };
  const b = policy(p);
  assert.equal(
    validateBoardPolicy({ ...b, operatingConditions: { engineering: [{ ...p, values: { chargeNC: 1 } }] } }).ok,
    false
  );
  assert.equal(
    validateBoardPolicy({ ...b, operatingConditions: { engineering: [{ ...p, values: { chargeNc: null } }] } }).ok,
    false
  );
  const shadow = audit(circuit(), { policy: b, shadowRuleIds: [p.ruleId] });
  assert.ok(shadow.coverage.shadowFindings?.some((f) => f.ruleId === p.ruleId));
  assert.ok(!shadow.findings.some((f) => f.ruleId === p.ruleId));
  b.waivers = [{ ruleId: p.ruleId, target: 'Q1', reason: 'bench review' }];
  const waived = audit(circuit(), { policy: b });
  assert.equal(shadow.coverage.engineeringResults?.find((x) => x.ruleId === p.ruleId)?.disposition, 'SHADOW');
  assert.equal(waived.coverage.engineeringResults?.find((x) => x.ruleId === p.ruleId)?.disposition, 'WAIVED');
  assert.ok(waived.coverage.waivedFindings?.some((f) => f.ruleId === p.ruleId));
  assert.equal(waived.coverage.ruleEvaluations!.find((r) => r.ruleId === p.ruleId)?.counts.PASS, 0);
});
const adjustable = point(
  'ELEC-ADJ-OUTPUT',
  { refMinV: 1.25, refMaxV: 1.25, adjMinUa: 0, adjMaxUa: 100, tolerancePct: 0, allowedMinV: 5, allowedMaxV: 5.075 },
  'U1',
  { rail }
);
function divider() {
  return board([
    part('U1', 'LM317', { OUT: bus, ADJ: '设定', IN: 'VIN' }),
    part('R1', 'R', { 1: bus, 2: '设定' }, '250R'),
    part('R2', 'R', { 1: '设定', 2: rail }, '750R'),
  ]);
}
const thermal = point(
  'ELEC-HEATSINK-JUNCTION',
  { ambientC: 50, powerW: 4.7, jcKPerW: 4, csKPerW: 0.5, saKPerW: 6.1, limitC: 100 },
  'U1',
  { footprint: 'TO-220' }
);
function sink() {
  const s = circuit();
  s.components[0].footprint = 'TO-220';
  return s;
}
const ccm = point(
  'ELEC-BUCK-CCM-BOUNDARY',
  { vinMaxV: 12, voutV: 6, fsMinKhz: 300, inductanceMinUh: 10, loadMinA: 0.51 },
  'L1',
  { rail }
);
const common = point(
  'ELEC-COMMON-IMPEDANCE',
  { frequencyKhz: 100, sharedZMohm: 25, currentMa: 200, budgetMv: 5 },
  'U1',
  { peer: 'U2' }
);
const first = point(
  'PCB-FIRST-ARRIVAL',
  {
    sourceV: 5,
    sourceOhm: 50,
    z0Ohm: 50,
    loadOhm: 50,
    riseNs: 0.1,
    delayPsPerMm: 6,
    allowedMinV: 2.5,
    allowedMaxV: 2.5,
  },
  'J1',
  { peer: 'D1' }
);
const bookCases: [OperatingPoint, () => ProjectSnapshot, string, number][] = [
  [adjustable, divider, 'tolerancePct', 1],
  [thermal, sink, 'saKPerW', 6.2],
  [ccm, circuit, 'loadMinA', 0.5],
  [common, circuit, 'budgetMv', 4.99],
  [first, chain, 'loadOhm', 220],
];
for (const [p, make, key, bad] of bookCases) {
  test(p.ruleId + ' | operating point, limit, wrong package, DNP and missing evidence', () => {
    const s = make();
    assert.equal(result(p, s).conclusion, 'PASS');
    assert.equal(result({ ...p, values: { ...p.values, [key]: bad } }, s).conclusion, 'RISK');
    for (const name of Object.keys(p.values)) {
      const copy = structuredClone(p);
      delete copy.values[name];
      assert.equal(result(copy, s).conclusion, 'UNKNOWN', name);
    }
    for (const alter of [
      { net: 'other' },
      { partNumber: 'other MPN' },
      { footprint: 'SOT-23' },
      { source: undefined },
    ]) {
      assert.equal(result({ ...p, ...alter }, s).conclusion, 'UNKNOWN');
    }
    s.components.find((c) => c.designator === p.designator)!.addIntoBom = false;
    assert.equal(result(p, s).conclusion, 'NOT_APPLICABLE');
  });
}
test('ELEC-ADJ-OUTPUT | injection, unknown resistor, DNP and active programming', () => {
  const s = divider();
  assert.match(result(adjustable, s).detail, /5\.075/);
  s.components[1].value = 'unknown';
  assert.equal(result(adjustable, s).conclusion, 'UNKNOWN');
  const extra = part('R3', 'R', { 1: '设定', 2: 'DAC' }, '100k');
  assert.equal(result(adjustable, board([...divider().components, extra])).conclusion, 'UNKNOWN');
  extra.addIntoBom = false;
  assert.equal(result(adjustable, board([...divider().components, extra])).conclusion, 'PASS');
  s.components[2].addIntoBom = false;
  assert.equal(result(adjustable, s).conclusion, 'UNKNOWN');
});
test('ELEC-HEATSINK-JUNCTION | textbook example and package binding', () => {
  assert.match(result(thermal, sink()).detail, /99\.82/);
  assert.equal(result({ ...thermal, footprint: undefined }, sink()).conclusion, 'UNKNOWN');
  assert.equal(result({ ...thermal, values: { ...thermal.values, ambientC: -10 } }, sink()).conclusion, 'PASS');
});
test('ELEC-BUCK-CCM-BOUNDARY | low load and wrong topology', () => {
  assert.match(result(ccm).detail, /Icrit=0\.5 /);
  assert.equal(result({ ...ccm, values: { ...ccm.values, loadMinA: 0 } }).conclusion, 'RISK');
  assert.equal(result({ ...ccm, rail: 'VIN' }).conclusion, 'UNKNOWN');
});
test('ELEC-COMMON-IMPEDANCE | requires two endpoints on one net', () => {
  assert.equal(result({ ...common, peer: undefined }).conclusion, 'UNKNOWN');
  const s = circuit();
  s.components[1].pins[0].net = 'separate';
  assert.equal(result(common, s).conclusion, 'UNKNOWN');
});
test('PCB-FIRST-ARRIVAL | ADI resistive example, negative reflection, short route and via', () => {
  const s = chain();
  const withLoad = (loadOhm: number) => result({ ...first, values: { ...first.values, loadOhm } }, s);
  assert.match(withLoad(220).detail, /V1=4\.0740741/);
  assert.match(withLoad(25).detail, /ΓL=-0\.33333333/);
  assert.equal(result({ ...first, values: { ...first.values, riseNs: 0.3048 } }, s).conclusion, 'UNKNOWN');
  delete s.pcbVias;
  assert.equal(result(first, s).conclusion, 'UNKNOWN');
});
test('All model definitions have traceable metadata, explicit source and a real test case', () => {
  const ids = new Set([...checks.map((c) => c[0]), ...bookCases.map(([p]) => p), ...routes, pull].map((p) => p.ruleId));
  for (const id of [
    'PCB-DC-PATH',
    'ELEC-INAMP-BIAS-RETURN',
    'ELEC-XTAL-LOAD-VALUE',
    'PROTO-I2C-STRAP-COLLISION',
    'DS-ADC-BYPASS',
    'DS-ADC-AIN-WINDOW',
  ])
    ids.add(id);
  assert.deepEqual(new Set(definitions.keys()), ids);
  for (const d of definitions.values()) {
    assert.ok(d.testCase.endsWith(d.ruleId) && d.name && d.provenance && d.falsePositive && d.remediationHint);
    assert.equal(getRuleContract(d.ruleId).ruleVersion, d.ruleVersion);
  }
  assert.equal(result({ ...noise, source: undefined }).conclusion, 'UNKNOWN');
});

test('DS-ADC-BYPASS and DS-ADC-AIN-WINDOW | named supply, effective guardrails, DNP, unknown', () => {
  const converter = part('U1', 'ADS1115IDGSR', {
    VDD: rail,
    GND: 'GND',
    ADDR: 'GND',
    SDA: bus,
    SCL: 'S',
    AIN0: 'SIGNAL',
  });
  const cap = part('C1', 'MLCC', { 1: rail, 2: 'GND' }, '100nF');
  const policy = clonePresetPolicy('mcu-mainboard');
  const check = () =>
    audit(board([converter, cap]), { policy })
      .coverage.engineeringResults!.filter((r) => r.ruleId.startsWith('DS-ADC-'))
      .sort((a, b) => a.ruleId.localeCompare(b.ruleId))
      .map((r) => r.conclusion);
  assert.deepEqual(check(), ['UNKNOWN', 'PASS']);
  policy.operatingConditions = { railVoltages: { [rail]: { nom: 3.3, min: 3.1 }, SIGNAL: { nom: 3.1 } } };
  assert.deepEqual(check(), ['PASS', 'PASS']);
  policy.operatingConditions.railVoltages!.SIGNAL.max = 3.11;
  cap.value = '99nF';
  assert.deepEqual(check(), ['RISK', 'RISK']);
  converter.partNumber = 'ADS1015';
  cap.value = 'unknown';
  assert.deepEqual(check(), ['RISK', 'UNKNOWN']);
  cap.addIntoBom = false;
  assert.deepEqual(check(), ['RISK', 'RISK']);
  converter.addIntoBom = false;
  assert.deepEqual(check(), ['NOT_APPLICABLE', 'NOT_APPLICABLE']);
});
test('Pin uncertainty is local to one pin when pin-specific diagnostics exist', () => {
  const s = board([adc('U1', '')]);
  s.uncertainDesignators = ['U1'];
  s.uncertainPinKeys = ['U1.4'];
  assert.ok(audit(s).findings.some((f) => f.ruleId === 'DS-ADS-ADDR-FLOAT'));
  s.uncertainPinKeys = ['U1.3'];
  assert.ok(!audit(s).findings.some((f) => f.ruleId === 'DS-ADS-ADDR-FLOAT'));
});

test('LCSC IDs do not classify an AT24C02C EEPROM as an INA226', () => {
  const unknownPart = part('U1', '', {});
  for (const [id, want] of [
    ['C49851', 'INA226-CURRENT'],
    ['C87469', 'INA219-CURRENT'],
    ['C48914', undefined],
  ] as const)
    assert.equal(matchDatasheetProfile({ ...unknownPart, lcscId: id })?.profileId, want);
});
test('Out-of-domain operating points and guarded SI evidence cannot silently pass', () => {
  for (const [p, key, value] of [
    [miller, 'plateauV', 10],
    [gate, 'chargeNc', 0],
    [noise, 'vilMaxV', 2],
    [checks[4][0], 'loadA', 0.3],
    [checks[4][0], 'vinV', 4],
    [checks[9][0], 'bits', 12.5],
  ] as const)
    assert.equal(result({ ...p, values: { ...p.values, [key]: value } }).conclusion, 'UNKNOWN');
  const s = chain();
  delete s.pcbVias;
  assert.equal(result(routes[0], s).conclusion, 'UNKNOWN');
});
test('Explicit operating points rerun on policy changes and separate conditions', () => {
  const b = policy(gate),
    s = circuit();
  const initial = audit(s, { policy: b });
  b.operatingConditions!.engineering!.push({ ...gate, source: 'hot', values: { ...gate.values, budgetMa: 1 } });
  const next = audit(s, { policy: b });
  assert.notEqual(next.coverage.stageHashes?.policyHash, initial.coverage.stageHashes?.policyHash);
  const rec = next.coverage.ruleEvaluations!.find((r) => r.ruleId === gate.ruleId)!;
  assert.equal(rec.counts.PASS, 1);
  assert.equal(rec.counts.RISK, 1);
  assert.equal(rec.conclusion, 'RISK');
});

test('INA measurement inputs have no presumed CMOS clamp and symbol prefixes resolve', () => {
  const c = monitor('U20', 'COM', 'COM', 'INA226AIDGSR');
  c.pins.find((x) => x.name === 'SDA')!.net = 'DATA'; // R46 only touches the shunt input.
  c.pins.find((x) => x.name === 'VS')!.net = '+3V3';
  c.pins.push({ name: 'VIN-', number: '9', net: bus });
  const r = resistor('R46', '10k', '+5V');
  assert.ok(!audit(board([c, r])).findings.some((f) => f.ruleId === 'ELEC-BACKFEED-PATH'));
  c.pins.at(-1)!.name = 'GPIO';
  assert.equal(audit(board([c, r])).findings.find((f) => f.ruleId === 'ELEC-BACKFEED-PATH')?.conclusion, 'RISK');
  assert.equal(
    matchDatasheetProfile(monitor('U1', rail, rail, 'Sensor_Energy_INA219AxDCN'))?.profileId,
    'INA219-CURRENT'
  );
});
test('An optional MPN or package binding prevents reuse after substitution', () => {
  const s = circuit();
  s.components[0].footprint = 'SOIC-8';
  assert.equal(result({ ...noise, footprint: 'soic-8' }, s).conclusion, 'PASS');
  assert.equal(result({ ...noise, partNumber: 'other variant' }, s).conclusion, 'UNKNOWN');
  assert.equal(result({ ...noise, footprint: 'SOT-23' }, s).conclusion, 'UNKNOWN');
});

test('Supply intervals honor datasheet corners and unknown rail data cannot become zero volts', () => {
  const b = clonePresetPolicy('mcu-mainboard');
  for (const nom of [null, false, '', ' ']) {
    assert.equal(validateBoardPolicy({ ...b, operatingConditions: { railVoltages: { REG_A: { nom } } } }).ok, false);
  }
  for (const [min, max, count] of [
    [3, 5.5, 0],
    [2.99, 5.5, 1],
    [3, 5.51, 1],
    [3, 6.01, 1],
  ]) {
    b.operatingConditions = { railVoltages: { [rail]: { nom: 3.3, min, max } } };
    const c = monitor('U9', 'COM', rail, 'INA219AIDCNR');
    const fs = audit(board([c]), { policy: b }).findings.filter((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
    assert.equal(fs.length, count);
    if (count) {
      assert.ok(fs[0].evidence.includes('SBOS448G'));
      assert.equal(fs[0].conclusion, 'FAIL');
      assert.deepEqual(fs[0].nets, [rail]);
    }
  }
});

test('ELEC-XTAL-LOAD-VALUE | grounded case pads, alternate reference and active package', () => {
  const p = point('ELEC-XTAL-LOAD-VALUE', { strayPf: 5, targetPf: 20, tolerancePf: 0 }, 'X1', { rail });
  const x = part('X1', 'X32258MSB4SI', { 1: bus, 3: 'OSC OUT', GND: rail, VSS: rail });
  const s = board([
    x,
    part('C8', 'C', { 1: rail, 2: bus }, '30pF'),
    part('C9', 'C', { 1: rail, 2: 'OSC OUT' }, '30pF'),
  ]);
  assert.equal(result(p, s).conclusion, 'PASS');
  x.pins.at(-1)!.net = 'GND2';
  assert.equal(result(p, s).conclusion, 'UNKNOWN');
  x.pins.at(-1)!.name = 'VCC';
  x.pins.at(-1)!.net = '+3V3';
  assert.equal(result(p, s).conclusion, 'UNKNOWN');
});
