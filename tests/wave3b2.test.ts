// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { findingKey, bindFindingEvidence } from '../src/analyzer/findingEvidence.ts';
import { runSimulationPreflight } from '../src/application/simulationPreflight.ts';
import { auditBomSmtCostdown } from '../src/bom/smtCostAudit.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { extractStructuredFactsFromText } from '../src/datasheet/datasheetExtractor.ts';
import { resolveOpenDeviceIdentity } from '../src/datasheet/deviceIdentity.ts';
import { verifyExtractedDeviceFacts } from '../src/datasheet/factVerifier.ts';
import { matchDatasheetProfile } from '../src/datasheet/profileLoader.ts';
import { runCrossDatasheetChecks } from '../src/datasheet/ruleExecutor.ts';
import { computeRevisionDiff } from '../src/diff/revisionDiff.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';

const pin = (number: string, name: string, net = '') => ({ number, name, net });
const charger = { designator: 'U1', uniqueId: 'charger', partNumber: 'TP4056', displayName: '', pins: [pin('2', 'PROG')] };
function board(...components: ProjectComponent[]): ProjectSnapshot {
  return { projectName: 'regression', capturedAt: '', components, nets: [], netlistSource: 'epro2_schema',
    schDrcPassed: false, schDrcStrictPassed: false, schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [] };
}

test('B18 identity, profile revision and numbered PROG must agree', () => {
  const profile = matchDatasheetProfile(charger)!;
  assert.ok(profile);
  assert.equal(matchDatasheetProfile({ ...charger, lcscId: 'C46749' }), undefined);
  assert.equal(matchDatasheetProfile({ ...charger, partNumber: 'TP40560' }), undefined);
  assert.equal(matchDatasheetProfile({ ...charger, footprint: 'QFN-32' }), undefined);
  const profiles = [{ ...profile }];
  assert.ok(matchDatasheetProfile(charger, profiles));
  profiles[0].partNumberRegex = '^OTHER$';
  assert.equal(matchDatasheetProfile(charger, profiles), undefined);
  const mismatch = runCrossDatasheetChecks(board({ ...charger, pins: [pin('7', 'PROG')] }));
  assert.deepEqual(mismatch.map(f => [f.ruleId, f.conclusion]), [['DS-PIN-CONFLICT', 'UNKNOWN']]);
  assert.match(mismatch[0].evidence, /PROG #2.*PROG #7/);
});

test('B18 MOS terminals cannot select the first conflicting net and V3 depends on VCC', () => {
  const mos = { ...charger, partNumber: 'AO3400A', pins: [pin('1', 'G', '5V'), pin('2', 'S', 'GND'), pin('3', 'D', '48V')] };
  assert.ok(runCrossDatasheetChecks(board(mos)).some(f => f.ruleId === 'DS-MOSFET-VDS-EXCEEDED'));
  for (const role of ['G', 'D', 'S']) {
    const hits = runCrossDatasheetChecks(board({ ...mos, pins: [...mos.pins, pin('4', role, '12V')] }));
    assert.deepEqual(hits.map(f => [f.ruleId, f.conclusion]), [['DS-MOSFET-PIN-CONFLICT', 'UNKNOWN']]);
  }
  assert.deepEqual(runCrossDatasheetChecks(board({ ...charger, partNumber: 'CH340C',
    pins: [pin('1', 'VCC', '3V3'), pin('2', 'VBUS', '5V'), pin('3', 'V3')] })), []);
});

function manual(line: string, pkg = 'SOT-23-5', mimeType: 'text/plain' | 'text/html' = 'text/plain') {
  const target = { fullMpn: 'RT9013-33GB', manufacturer: 'Richtek', packageName: 'SOT-23-5' };
  const identity = resolveOpenDeviceIdentity({ inputs: [{ ...target, source: 'manufacturer_mpn' }] });
  const text = ['RT9013-33GB ' + pkg + ' LDO Regulator - Richtek Rev 05', 'Electrical Characteristics',
    'Output Voltage VOUT 3.3V', 'Dropout voltage max 250mV', 'RθJA 150 C/W', line].join('\n');
  const extraction = extractStructuredFactsFromText({ text, mimeType, source: 'official_datasheet_url',
    documentSha256: createHash('sha256').update(text).digest('hex'), targetMpn: target.fullMpn, targetManufacturer: target.manufacturer });
  return { extraction, identity };
}

test('B19 minimum is directional, unit-bound and unconditional', () => {
  const verify = (line: string) => verifyExtractedDeviceFacts(manual(line));
  assert.equal(verify('Input capacitor minimum 1000 nF').compiledProfile?.linearRegulator?.minInputCapUf, 1);
  for (const phrase of ['maximum 10 uF', 'typical 10 uF', 'recommended 10 uF', '10 uF', 'minimum 10 uF when cold']) {
    const v = verify('Input capacitor ' + phrase);
    assert.ok(v.pendingFacts.some(f => f.factKey === 'ldo_min_input_cap_uf'));
    assert.equal(v.compiledProfile?.linearRegulator?.minInputCapUf, undefined);
  }
});

test('B19 text and HTML reject wrong package, missing package, truncated quotes and unit substitution', () => {
  for (const mime of ['text/plain', 'text/html'] as const) {
    for (const pkg of ['QFN-32', '']) {
      const res = verifyExtractedDeviceFacts(manual('Input capacitor minimum 10 uF', pkg, mime));
      assert.ok(res.pendingFacts.some(f => f.verificationReasons.some(r => /PACKAGE/.test(r))));
    }
    const data = manual('Input capacitor minimum 10 nF', undefined, mime);
    const fact = data.extraction.facts.find(f => f.factKey === 'ldo_min_input_cap_uf')!;
    fact.value = 10;
    assert.ok(verifyExtractedDeviceFacts(data).pendingFacts.some(f => f.factKey === fact.factKey));
    fact.value = 0.01;
    fact.sourceQuote = 'minimum 10 nF';
    assert.ok(verifyExtractedDeviceFacts(data).pendingFacts.some(f => f.factKey === fact.factKey));
  }
});

const resistor = { uniqueId: 'a', designator: 'R1', partNumber: 'EXT', displayName: '', value: '10k',
  pins: [pin('1', '', '3V3'), pin('2', '', 'OUT')] };
test('B20 preflight refuses untrusted subgraphs across the worker boundary', async () => {
  const bottom = { ...resistor, uniqueId: 'b', designator: 'R2', pins: [pin('1', '', 'OUT'), pin('2', '', 'GND')] };
  const sample = board(resistor, bottom);
  for (const input of [{ ...sample, schDocumentState: 'unknown' as const }, { ...sample, uncertainPinKeys: ['R1.2'] },
    board({ ...resistor, description: '二极管' }, bottom)]) {
    const result = (await runSimulationPreflight(input)).boards[0];
    assert.ok(result.rejected.some(r => r.code === 'UNTRUSTED_INPUT'));
    assert.ok(result.jobs.every(j => !j.refs.includes('R1')));
  }
});

test('B20 explicit NC differs from a connected pin named NC', () => {
  const graph = (noConnect: boolean) => buildUniversalGraph([{ ...charger, pins: [{ ...pin('1', 'NC', 'GND'), noConnect }] }]).parts[0];
  assert.match(graph(true).issues.join(), /显式 NC/);
  assert.match(graph(false).pinReviews!.join(), /核对手册/);
  assert.equal(graph(false).endpoints[0].node, 'GND');
});

test('B21 legacy tags and physical targets share identity without hashing unrelated nets', () => {
  for (const net of ['', '5V']) {
    const sample = board({ ...charger, pins: [pin('2', 'PROG', net)] });
    const [f] = runCrossDatasheetChecks(sample);
    assert.deepEqual(f.nets, net ? [net] : []);
    assert.equal(f.pinTarget?.number, '2');
    assert.equal(f.pinTarget?.observed, net || 'OPEN');
    bindFindingEvidence(sample, [f]);
    const tag = 'U1.PROG(#2)';
    assert.equal(findingKey(undefined, { ...f, pinTarget: undefined, nets: [...f.nets, tag] }), f.findingKey);
    const legacy = { ...f, pinTarget: undefined, nets: [...f.nets, tag] };
    bindFindingEvidence(sample, [legacy]);
    assert.deepEqual(legacy.nets, f.nets);
    assert.equal(legacy.findingKey, f.findingKey);
    const hash = f.evidenceHash;
    sample.components.push({ ...resistor, pins: [pin('1', '', tag)] });
    bindFindingEvidence(sample, [f]);
    assert.equal(f.evidenceHash, hash);
  }
});

test('B22 lossless requires exact nominal and documented voltage', () => {
  const audit = (value: string, ratedVoltage?: string) => auditBomSmtCostdown(board({ ...resistor,
    footprint: 'R0603', lcscId: 'C100001', partClass: 'Extended Part', value: value + ' ±1% 100mW', ratedVoltage })).items[0];
  assert.equal(audit('10kΩ', '75V').action, 'REPLACEABLE');
  assert.equal(audit('10005Ω', '75V').action, 'NO_MATCH');
  assert.equal(audit('10kΩ').conclusion, 'UNKNOWN');
});

const artifact = (snapshot: ProjectSnapshot) => ({ label: 'revision', sourceKind: 'snapshot' as const,
  projectName: snapshot.projectName, offline: true, snapshot, findings: [] });
test('B23 duplicate references retain movement, rewiring and unmatched instances', () => {
  const base = board(resistor, { ...resistor, uniqueId: 'b' });
  base.pcbComponents = base.components.map(c => ({ designator: 'R1', uniqueId: c.uniqueId, xMil: 1, yMil: 2, layer: 1 }));
  const head = structuredClone(base);
  head.pcbComponents![0].xMil += 10;
  head.components[0].pins[0].net = 'SIGNAL';
  const compare = () => computeRevisionDiff(artifact(base), artifact(head)).boards[0];
  assert.equal(compare().pcb?.placementChanges[0].uniqueId, 'a');
  assert.equal(compare().pinChanges[0].uniqueId, 'a');
  head.pcbComponents![0].uniqueId = 'b';
  assert.equal(compare().pcb?.placementChanges.filter(c => c.kind === 'added').length, 2);
});

test('B23 copper compares multiplicity, fill and canonical rings', () => {
  const ring = [[0,0],[2,0],[2,2]].map(([xMil,yMil]) => ({ xMil, yMil }));
  const area = { net: 'GND', layer: 1, contoursMil: [ring] };
  const compare = (a: typeof area & { outlineOnly?: boolean }) => computeRevisionDiff(
    artifact({ ...board(), pcbCopperAreas: [area, area] }), artifact({ ...board(), pcbCopperAreas: [a] })).boards[0].pcb!;
  assert.equal(compare({ ...area, contoursMil: [[ring[1], ring[0], ring[2], ring[1]]] }).removedCopperPours.length, 1);
  assert.equal(compare({ ...area, outlineOnly: true }).removedCopperPours.length, 2);
  assert.equal(compare({ ...area, contoursMil: [[...ring, { xMil: 0, yMil: 2 }]] }).addedCopperPours.length, 1);
});
