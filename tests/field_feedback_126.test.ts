// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { createStandaloneGerberSnapshot } from '../src/gerber/gerberImporter.ts';
import { loadEffectiveBoardPolicy } from '../src/policy/boardPolicy.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { runGerberRules, type GerberNetEndpoint } from '../src/analyzer/gerberRules.ts';

function part(designator: string, partNumber: string, pins: Array<[string, string]>, details: Partial<ProjectComponent> = {}): ProjectComponent {
  return { uniqueId: designator, designator, partNumber, displayName: partNumber, ...details,
    pins: pins.map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}

function sch(components: ProjectComponent[]): ProjectSnapshot {
  const nets = new Map<string, ProjectNet>();
  for (const comp of components) for (const pin of comp.pins) {
    let net = nets.get(pin.net);
    if (!net) nets.set(pin.net, net = { name: pin.net, pins: [] });
    net.pins.push({ uniqueId: comp.uniqueId, designator: comp.designator, pinNumber: pin.number, pinName: pin.name });
  }
  return {
    projectName: 'Field feedback power', capturedAt: '2026-12-28T00:00:00Z', netlistSource: 'jlceda_netlist_v2',
    schDocumentState: 'available', nativeDrcExecuted: false, schDrcPassed: false, schDrcStrictPassed: false,
    schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [], components, nets: [...nets.values()],
  };
}

const led = (rail: string, name = 'D1') => part(name, 'Red LED', [['A', rail], ['K', 'GND']]);
const ldo = (rail: string, out = '+3V3', name = 'U1') =>
  part(name, 'AMS1117-3.3', [['GND', 'GND'], ['OUT', out], ['VIN', rail]], { lcscId: 'C6186', footprint: 'SOT-223' });
const cap = (rail: string, value: string, name = 'C1') =>
  part(name, 'Ceramic capacitor', [['1', rail], ['2', 'GND']], { value, description: value + ' 16V MLCC' });

function reviewPower(components: ProjectComponent[], policy = loadEffectiveBoardPolicy().policy) {
  const result = runDeterministicAuditWithCoverage(sch(components), { stages: ['SCH'], policy });
  return {
    ...result,
    evaluation: (id: string) => result.coverage.ruleEvaluations?.find(r => r.ruleId === id),
    notices: result.findings.filter(f => f.ruleId === 'ELEC-POWER-COVERAGE-NOTICE'),
  };
}

test('a generic supply used only by LEDs keeps the wiring finding and makes current UNKNOWN', () => {
  for (const rail of ['VCC', 'VDD']) {
    const result = reviewPower([part('J1', 'Header', [['1', rail], ['2', 'GND']]), led(rail), led(rail, 'D2')]);
    assert.equal(result.notices.length, 1);
    assert.deepEqual(result.notices[0].nets, [rail]);
    assert.deepEqual(result.notices[0].designators, ['D1', 'D2', 'J1']);
    assert.match(result.notices[0].suggestion, /\+5V.*VCC_5V.*operatingConditions\.railVoltages.*人工/);
    assert.equal(result.evaluation('ELEC-LED-CURRENT-LIMIT')?.conclusion, 'UNKNOWN');
    assert.equal(result.evaluation('ELEC-LED-CURRENT-LIMIT')?.counts.PASS, 0);
    assert.equal(result.findings.filter(f => f.ruleId === 'ELEC-LED-CURRENT-LIMIT' && /未串联限流电阻/.test(f.evidence)).length, 2);
  }
});

test('a confirmed supply pin on a standalone connector gets a concrete voltage notice', () => {
  const result = reviewPower([part('J1', 'Header', [['VCC', 'VCC'], ['GND', 'GND']])]);
  assert.equal(result.notices.length, 1);
  assert.deepEqual(result.notices[0].designators, ['J1']);
});

test('voltage names and project policy resolve VCC for downstream checks', () => {
  const base = loadEffectiveBoardPolicy().policy;
  const declared = { ...base, operatingConditions: { railVoltages: { VCC: { nom: 5 } } } };
  for (const [rail, policy] of [['+5V', base], ['VCC_5V', base], ['VCC', declared]] as const) {
    const result = reviewPower([led(rail), ldo(rail), cap(rail, '2.2uF')], policy);
    assert.equal(result.notices.length, 0);
    assert.equal(result.evaluation('ELEC-LED-CURRENT-LIMIT')?.conclusion, 'FAIL');
    assert.equal(result.evaluation('DS-LDO-DROPOUT-UNDERVOLT')?.conclusion, 'PASS');
    assert.equal(result.evaluation('DS-LDO-INPUT-CAP-INSUFFICIENT')?.conclusion, 'PASS');
  }
  const low = reviewPower([ldo('+3V3'), cap('+3V3', '2.2uF')]);
  assert.equal(low.evaluation('DS-LDO-DROPOUT-UNDERVOLT')?.conclusion, 'FAIL');
});

test('unknown LDO operating voltage stays UNKNOWN even beside a known LDO', () => {
  const mixed = reviewPower([ldo('VCC'), cap('VCC', '2.2uF'), ldo('+5V', 'OUT_KNOWN', 'U2'), cap('+5V', '2.2uF', 'C2')]);
  for (const id of ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'DS-LDO-DROPOUT-UNDERVOLT',
    'DS-LDO-THERMAL-DISSIPATION', 'DS-LDO-INPUT-CAP-INSUFFICIENT', 'DERATE-CAP-VOLTAGE']) {
    assert.equal(mixed.evaluation(id)?.conclusion, 'UNKNOWN', id);
    assert.ok(mixed.findings.some(f => f.ruleId === id && f.conclusion === 'UNKNOWN' && f.nets.includes('VCC')));
  }
  assert.equal(mixed.evaluation('DS-LDO-INPUT-CAP-INSUFFICIENT')?.counts.PASS, 1);
  assert.equal(reviewPower([ldo('VCC'), cap('VCC', '100nF')]).evaluation('DS-LDO-INPUT-CAP-INSUFFICIENT')?.conclusion, 'FAIL');
});

test('a generic rail with a trusted regulator output does not receive an unknown voltage notice', () => {
  const result = reviewPower([ldo('+5V', 'VCC'), led('VCC')]);
  assert.equal(result.notices.length, 0);
  assert.equal(result.evaluation('ELEC-LED-CURRENT-LIMIT')?.conclusion, 'FAIL');
});

function camFixture(dir: string, { hole = 'missing', labels = true, blind = false } = {}) {
  const hdr = '%FSLAX34Y34*%\n%MOMM*%\n%LPD*%\n';
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text, 'utf8');
  const copper = (file: string, layer: string, x: number, routed: boolean) => {
    const end = 'X100000Y50000';
    const pad = `X${x}Y50000`;
    const objects = routed ? `${labels ? '%TO.N,SIG_TEST*%\n' : ''}D11*\n${pad}D03*\n${end}D03*\nD10*\n${pad}D02*\nG01${end}D01*\n%TD*%\n` : '';
    write(file, `%TF.FileFunction,Copper,${layer}*%\n${hdr}%ADD10C,0.300*%\n%ADD11C,0.950*%\n${objects}D11*\nX50000Y100000D03*\nM02*\n`);
  };
  copper('top.gtl', 'L1,Top', 40000, true);
  if (blind) {
    copper('inner2.g2', 'L2,Inr', 40000, false);
    copper('inner3.g3', 'L3,Inr', 40000, false);
  }
  copper('bottom.gbl', blind ? 'L4,Bot' : 'L2,Bot', 160000, true);
  write('outline.gko', hdr + '%ADD10C,0.100*%\nD10*\nX0Y0D02*\nG01X200000Y0D01*\nX200000Y150000D01*\nX0Y150000D01*\nX0Y0D01*\nM02*\n');
  write('top.gts', hdr + '%ADD11C,1.050*%\nD11*\nX40000Y50000D03*\nX100000Y50000D03*\nX50000Y100000D03*\nM02*\n');
  write('bottom.gbs', hdr + '%ADD11C,1.050*%\nD11*\nX160000Y50000D03*\nX100000Y50000D03*\nX50000Y100000D03*\nM02*\n');
  const drill = 'M48\nMETRIC,LZ\nT01C0.350\n%\nT01\n';
  if (hole !== 'no-drills') write('plated.drl', drill + 'X5.0000Y10.0000\n' + (hole === 'plated' && !blind ? 'X10.0000Y5.0000\n' : '') + 'M30\n');
  if (hole === 'npth') write('npth.drl', drill + 'X10.0000Y5.0000\nM30\n');
  if (blind) {
    write('plated-blind.drl', drill + 'X10.0000Y5.0000\nM30\n');
    write('board.gbrjob', JSON.stringify({ GeneralSpecs: { LayerNumber: 4 }, FilesAttributes: [
      { Path: 'plated.drl', FileFunction: 'Plated,1,4,PTH' },
      { Path: 'plated-blind.drl', FileFunction: 'Plated,1,2,Blind' },
    ] }));
  }
}

const requiredEndpoints: GerberNetEndpoint[] = [
  { net: 'SIG_TEST', pin: 'J1.1', layer: 'top.gtl', xMm: 4, yMm: 5 },
  { net: 'SIG_TEST', pin: 'J2.1', layer: 'bottom.gbl', xMm: 16, yMm: 5 },
];

for (const hole of ['missing', 'plated', 'npth', 'no-drills', 'blind']) {
  test(`CAM checks physical continuity with ${hole} drill evidence`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-field-126-'));
    try {
      camFixture(dir, { hole, blind: hole === 'blind' });
      const { snapshot } = createStandaloneGerberSnapshot(dir, { fabProfileId: 'jlcpcb-fr4' });
      const { findings, unknownRules } = runGerberRules(snapshot, { requiredEndpoints });
      const open = findings.find(f => f.ruleId === 'GBR-NET-OPEN');
      if (hole === 'plated' || hole === 'no-drills') {
        assert.equal(open, undefined);
        assert.equal(unknownRules.has('GBR-NET-OPEN'), hole === 'no-drills');
      } else {
        assert.equal(open?.conclusion, 'FAIL');
        assert.deepEqual(open?.nets, ['SIG_TEST']);
        assert.deepEqual(open?.gerberLayers, ['top.gtl', 'bottom.gbl']);
        assert.match(open?.evidence ?? '', /J1\.1 top\.gtl \(4\.000mm, 5\.000mm\).*J2\.1 bottom\.gbl \(16\.000mm, 5\.000mm\).*\(10\.000mm, 5\.000mm\)/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('CAM without trusted endpoints reports only a same-name risk or UNKNOWN when unlabeled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-field-126-'));
  try {
    for (const labels of [false, true]) {
      camFixture(dir, { labels });
      const { snapshot } = createStandaloneGerberSnapshot(dir, { fabProfileId: 'jlcpcb-fr4' });
      const result = runDeterministicAuditWithCoverage(snapshot, { stages: ['GBR'] });
      assert.equal(result.findings.find(f => f.ruleId === 'GBR-NET-OPEN')?.conclusion, labels ? 'RISK' : undefined);
      assert.equal(result.coverage.ruleEvaluations?.find(r => r.ruleId === 'GBR-NET-OPEN')?.conclusion, labels ? 'RISK' : 'UNKNOWN');
      assert.equal(result.coverage.stageSummaries?.GBR.conclusion, 'UNKNOWN');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registered PCB terminals can establish an open, but a mismatched pad coordinate cannot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-field-126-'));
  try {
    camFixture(dir);
    const cam = createStandaloneGerberSnapshot(dir).snapshot;
    const board: ProjectSnapshot = {
      ...sch([part('J1', 'Header', [['1', 'SIG_TEST']]), part('J2', 'Header', [['1', 'SIG_TEST']])]),
      gerberData: cam.gerberData,
      pcbPads: requiredEndpoints.map((endpoint, i) => ({
        designator: `J${i + 1}`, pinNumber: '1', net: endpoint.net, layer: i + 1,
        xMil: endpoint.xMm / 0.0254, yMil: endpoint.yMm / 0.0254,
      })),
    };
    const verdict = () => runGerberRules(board, { registeredPcb: true, fabProfileId: 'none' })
      .findings.find(f => f.ruleId === 'GBR-NET-OPEN')?.conclusion;
    assert.equal(verdict(), 'FAIL');
    board.pcbPads![1].xMil += 20;
    assert.equal(verdict(), 'RISK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { RULE_CONTRACTS } from '../src/analyzer/ruleContract.ts';

test('126 offline epcb2 layer transitions require a conductive barrel and bound endpoints', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-pcb-open-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'board.epcb2');
  const record = (type: string, id: string, body: object) =>
    JSON.stringify({ type, id }) + '||' + JSON.stringify({ netName: 'SIG_TEST', ...body }) + '|';
  const pad = (designator: string, layerId: number, centerX: number, extra = {}) =>
    record('PAD', designator, { designator, num: '1', layerId, centerX, centerY: 50, shape: 'CIRCLE', width: 24, ...extra });
  const track = (layerId: number, startX: number, endX: number, extra = {}) =>
    record('TRACK', layerId + '-' + startX, { layerId, startX, startY: 50, endX, endY: 50, width: 8, ...extra });
  const via = (extra = {}) => record('VIA', 'v', { centerX: 100, centerY: 50, holeDiameter: 10, viaDiameter: 20, viaType: 'NORMAL', ...extra });
  function review(extra = '', bottom = pad('U2', 2, 200), net = 'SIG_TEST') {
    writeFileSync(path, [record('DOCHEAD', 'pcb', { docType: 'PCB' }), pad('U1', 1, 0), bottom,
      track(1, 0, 40), track(1, 40, 100), track(2, 100, 200), extra].join('\n').replaceAll('SIG_TEST', net));
    const s = collectOfflineSnapshotFromProject(path);
    assert.equal(s.nativeDrcExecuted, false);
    assert.equal(s.gerberData, undefined);
    const result = runDeterministicAuditWithCoverage(s, { stages: ['PCB'] });
    return { finding: result.findings.find(f => f.ruleId === 'PCB-NET-OPEN'),
      status: result.coverage.ruleEvaluations?.find(r => r.ruleId === 'PCB-NET-OPEN')?.conclusion };
  }
  const open = review();
  assert.equal(open.status, 'FAIL');
  assert.match(open.finding!.evidence, /SIG_TEST.*U1\.1 Top.*U2\.1 Bottom.*\(100, 50\) mil/);
  assert.match(review(track(2, 96, 100)).finding!.evidence, /Top\/Bottom 换层断点 \(100, 50\)/);
  assert.equal(review(via()).status, 'PASS');
  assert.equal(review(via({ plated: true, layers: [1, 2] })).status, 'PASS');
  assert.equal(review(via({ viaType: 'NPTH' })).status, 'FAIL');
  assert.equal(review(via({ holeDiameter: 0 })).status, 'UNKNOWN');
  assert.equal(review(via({ startLayer: 'invalid', endLayer: 'invalid' })).status, 'UNKNOWN');
  assert.equal(review('', pad('U1', 2, 200)).status, 'UNKNOWN');
  assert.equal(review(via({ plated: false })).status, 'FAIL');
  assert.equal(review(via({ viaType: 'BLIND', plated: true, layers: [1, 15] })).status, 'FAIL');
  assert.equal(review(via({ viaType: 'BLIND', plated: true })).status, 'UNKNOWN');
  assert.equal(review(pad('J1', 12, 100, { drill: 10, plated: true })).status, 'PASS');
  assert.equal(review(pad('J1', 12, 100, { drill: 10, plated: false })).status, 'FAIL');
  assert.equal(review(pad('J1', 12, 100, { drill: 10 })).status, 'UNKNOWN');
  assert.equal(review([track(1, 100, 160), via({ centerX: 160 })].join('\n')).status, 'PASS');
  const pour = record('POUR', 'p', { layerId: 2, path: [['R', 0, 100, 250, 100, 0]] });
  assert.equal(review(pour).status, 'UNKNOWN');
  assert.equal(review(pour, undefined, 'GND').status, 'UNKNOWN');
  assert.equal(review('', '').status, 'UNKNOWN');
  assert.equal(review('', pad('U2', 2, 200, { width: 0 })).status, 'UNKNOWN');
});

test('126 open rules have versioned contracts in their own stages', () => {
  for (const stage of ['PCB', 'GBR']) {
    const rule = RULE_CONTRACTS.get(stage + '-NET-OPEN');
    assert.equal(rule?.stage, stage);
    assert.ok(rule?.ruleVersion);
    assert.equal(rule?.onMissingEvidence, 'UNKNOWN');
  }
});
