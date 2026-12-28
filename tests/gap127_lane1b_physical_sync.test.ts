// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { runGerberRules } from '../src/analyzer/gerberRules.ts';
import { pdnInstallCommand, probePdnPython, python, simulatePdn } from '../src/analyzer/pdn/run.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject as collect } from '../src/collector/offlineEdaParser.ts';
import { createStandaloneGerberSnapshot } from '../src/gerber/gerberImporter.ts';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ohm-127-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const rule = (r: ReturnType<typeof audit>, id: string) =>
  r.coverage.ruleEvaluations!.find(e => e.ruleId === id)!.conclusion;
const board = 'showcase/stm32f103-minidev';
const record = (type: string, id: string, body: object) =>
  JSON.stringify({ type, id }) + '||' + JSON.stringify({ netName: 'SIG', ...body }) + '|';
function pcb(t: TestContext, extra = '', gap = 0, padGap = 0) {
  const path = join(temp(t), 'board.epcb2');
  const line = (layerId: number, startX: number, endX: number) =>
    record('TRACK', String(startX), { layerId, startX, endX, startY: 50, endY: 50, width: 8 });
  writeFileSync(path, [record('DOCHEAD', 'pcb', { docType: 'PCB' }),
    ...[1, 2].map(layerId => record('PAD', 'U' + layerId, { designator: 'U' + layerId, num: '1', layerId,
      centerX: (layerId - 1) * 200, centerY: 50, shape: 'CIRCLE', width: 24 })),
    line(1, 0, 40), line(1, 48 + gap, 100), line(2, 100, 184 - padGap),
    record('VIA', 'v', { centerX: 100, centerY: 50, holeDiameter: 10, viaDiameter: 20, viaType: 'NORMAL' }), extra,
  ].join('\n'));
  return collect(path);
}
const open = (s: ProjectSnapshot) => rule(audit(s, { stages: ['PCB'] }), 'PCB-NET-OPEN');

test('H16 only roundoff can merge positive trace and pad gaps', t => {
  assert.equal(open(pcb(t)), 'PASS');
  assert.equal(open(pcb(t, '', 0.00001)), 'UNKNOWN');
  assert.equal(open(pcb(t, '', 0, 0.00001)), 'UNKNOWN');
  for (const gap of [0.01, 0.019, 0.021, 1]) {
    assert.equal(open(pcb(t, '', gap)), 'FAIL');
    assert.equal(open(pcb(t, '', 0, gap)), 'FAIL');
  }
});

test('H04 PCB excludes intersecting NPTHs and unconfirmed all-layer circular fills', t => {
  for (const y of [50, 100]) {
    const drill = record('VIA', 'hole', { netName: '', plated: false, centerX: 65, centerY: y, holeDiameter: 24, viaDiameter: 32 });
    const cutout = record('FILL', 'f', { netName: '', layerId: 12, path: ['CIRCLE', 65, y, 20] });
    for (const x of [drill, cutout]) assert.equal(open(pcb(t, x)), y === 50 ? 'UNKNOWN' : 'PASS');
  }
});

test('H19 malformed PAD_NET payload or key is counted with its source location', t => {
  const key = '["PAD_NET","owner","1","pad"]';
  for (const id of ['["PAD_NET",bad', '{}', '["PAD_NET","owner","1"]', '["PAD_NET","owner","","pad"]', key]) {
    const s = pcb(t, record('PAD_NET', id, id === key ? { netName: null } : { padNet: 'SIG' }));
    assert.equal(s.malformedRecordCount, 1);
    assert.ok(s.offlineCoverageWarnings?.some(w => /PAD_NET_UNKNOWN: .*board\.epcb2:8$/.test(w)));
    assert.equal(open(s), 'UNKNOWN');
  }
  assert.equal(open(pcb(t, record('PAD_NET', key, { padNet: '' }))), 'PASS');
});

const pdn = { net: 'VDD', sources: ['J1.1'], loadsA: { 'U1.1': 1 }, limitsMv: { 'U1.1': [750, 850] },
  supplyMv: 800, accuracyPct: 1, returnMohm: 1, copperC: 20, zMm: [0, 1.5], copperUm: [35, 35], platingUm: 18, meshMm: 0.1 };
function rail(twoLayers: boolean, plated?: boolean): ProjectSnapshot {
  const net = pdn.net;
  const segment = (layer: number, x1Mil: number, x2Mil: number) =>
    ({ net, layer, x1Mil, y1Mil: 150, x2Mil, y2Mil: 150, widthMil: 20 });
  return {
    pcbRouting: { totalTraceSegments: twoLayers ? 2 : 1, totalVias: 1, copperLayerCount: 2 },
    pcbOutlinePaths: [{ kind: 'rect', xMil: 0, yMil: 0, widthMil: 600, heightMil: 300 }],
    pcbVias: [{ net, xMil: 300, yMil: twoLayers ? 150 : 250, diameterMil: 32, holeDiameterMil: 12, plated }],
    pcbPads: ['J1', 'U1'].map((designator, i) => ({ net, designator, pinNumber: '1', xMil: 100 + i * 400, yMil: 150,
      layer: twoLayers ? i + 1 : 1, padWidthMil: 20, padHeightMil: 20, shape: 'rect' })),
    pcbTraceSegments: twoLayers ? [segment(1, 100, 300), segment(2, 300, 500)] : [segment(1, 100, 500)],
    pcbCopperAreas: [],
  } as unknown as ProjectSnapshot;
}
const probe = probePdnPython();
const optional = { skip: probe.ok ? false : probe.reason };
test('H03 PDN requires affirmative plating evidence on the only layer transition', optional, async () => {
  for (const plated of [false, undefined]) assert.equal((await simulatePdn(rail(true, plated), pdn)).status, 'UNKNOWN');
  const r = await simulatePdn(rail(true, true), pdn);
  assert.ok('dc' in r && (r.dc as { status: string }).status === 'SIM_PASS');
});
test('H04 PDN distinguishes intersecting mechanical drills from candidates and hashes cutouts', optional, async () => {
  const s = rail(false, false);
  const clear = await simulatePdn(s, pdn);
  assert.ok('dc' in clear && (clear.dc as { status: string }).status === 'SIM_PASS');
  const cut = await simulatePdn({ ...s, pcbRoundCutouts: [{ xMil: 300, yMil: 150, diameterMil: 80 }] }, pdn);
  assert.ok('evidence' in cut);
  assert.equal(cut.status, 'UNKNOWN');
  assert.match(String(cut.reason), /Candidate cutout/);
  assert.notDeepEqual(clear.evidence, cut.evidence);
  s.pcbVias![0].yMil = 150;
  const drilled = await simulatePdn(s, pdn);
  assert.equal(drilled.status, 'UNKNOWN');
  assert.match(String(drilled.reason), /NPTH/);
});

test('T8 missing packages use the actual interpreter and the file alongside solve.py', { skip: probe.kind === 'interpreter_launch_failed' }, t => {
  const path = resolve('src/analyzer/pdn/requirements.txt');
  assert.ok(existsSync(path));
  assert.equal(pdnInstallCommand('python with spaces'), '"python with spaces" -m pip install -r "' + path + '"');
  // -S disables site packages in this invocation only.
  const out = execFileSync(python, ['-I', '-S', '-B', resolve('src/analyzer/pdn/solve.py')], { cwd: temp(t), encoding: 'utf8' });
  const r = JSON.parse(out);
  assert.equal(r.status, 'UNKNOWN');
  assert.ok(r.reason.includes(pdnInstallCommand(execFileSync(python, ['-I', '-S', '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim())));
});

type CamCase = { conflict?: boolean; span?: string; four?: boolean; npth?: boolean; noHole?: boolean;
  arcY?: number; slot?: string; openOutline?: boolean; innerLands?: boolean };
function cam(t: TestContext, c: CamCase) {
  const dir = temp(t);
  const write = (file: string, body: string) => writeFileSync(join(dir, file), body);
  const header = '%FSLAX34Y34*%\n%MOMM*%\n%LPD*%\n';
  const layer = (file: string, role: string, body: string) => write(file, '%TF.FileFunction,Copper,L' + role + '*%\n' +
    header + '%ADD10C,0.300*%\n%ADD11C,0.950*%\nD11*\nX50000Y100000D03*\n' + body + 'M02*\n');
  const label = '%TO.N,SIG*%\n';
  const face = 'X100000Y50000D03*\n';
  const arc = 'X40000Y50000D03*\nX70000Y' + c.arcY + 'D03*\nD10*\nG75*\nX40000Y50000D02*\nG02X100000Y50000I30000J0D01*\n';
  layer('top.gtl', '1,Top', label + (c.arcY ? arc : face));
  layer('bottom.gbl', c.four ? '4,Bot' : '2,Bot', (c.conflict ? '%TO.N,GND*%\n' : label) + face);
  write('outline.gko', header + '%ADD10C,0.100*%\nD10*\nX0Y0D02*\nG01X200000Y0D01*\nX200000Y150000D01*\n' +
    'X140000Y150000D01*\nX140000Y80000D01*\nX80000Y80000D01*\nX80000Y150000D01*\nX0Y150000D01*\n' +
    (c.openOutline ? '' : 'X0Y0D01*\n') + 'M02*\n');
  const drill = (file: string, body: string) => write(file, 'M48\nMETRIC,LZ\nT01C0.350\n%\nT01\n' + body + 'M30\n');
  const hit = c.innerLands ? 'X10.0000Y6.5000\n' : 'X10.0000Y5.0000\n';
  drill('PTH.drl', 'X5.0000Y10.0000\n' + (c.noHole || c.four || c.npth ? '' : hit) + (c.slot ? c.slot + '\n' : ''));
  if (c.npth) drill('NPTH.drl', hit);
  if (c.four) {
    for (const n of [2, 3]) layer('inner' + n + '.g' + n, n + ',Inr', c.innerLands ? 'X100000Y65000D03*\n' : '');
    drill('plated-s.drl', hit);
    write('board.gbrjob', JSON.stringify({ GeneralSpecs: { LayerNumber: 4 }, FilesAttributes: [
      { Path: 'PTH.drl', FileFunction: 'Plated,1,4,PTH' },
      ...(c.span ? [{ Path: 'plated-s.drl', FileFunction: c.span }] : []),
    ] }));
  }
  return createStandaloneGerberSnapshot(dir, { fabProfileId: 'jlcpcb-fr4' }).snapshot;
}
const camStatus = (s: ProjectSnapshot, id = 'GBR-DRILL-ALIGNMENT') => rule(audit(s, { stages: ['GBR'] }), id);

test('H05 conflicting X2 labels require a conductive span joining the actual layers', t => {
  const status = (c: CamCase) => camStatus(cam(t, { conflict: true, ...c }), 'GBR-COPPER-CLEARANCE');
  assert.equal(status({}), 'FAIL');
  for (const c of [{ conflict: false }, { noHole: true }, { npth: true }, { four: true, span: 'Plated,1,2,Blind' }])
    assert.equal(status(c), 'PASS');
  const s = cam(t, { conflict: true });
  s.components.push({
    uniqueId: 'NT1', designator: 'NT1', partNumber: '', displayName: '',
    pins: [{ number: '1', name: '', net: 'GND' }, { number: '2', name: '', net: 'SIG' }],
  });
  assert.equal(camStatus(s, 'GBR-COPPER-CLEARANCE'), 'RISK');
});

test('H17 arc contact within chord error is unresolved in both directions, wider margins are decisive', t => {
  for (const [arcY, expected] of [[86245, 'UNKNOWN'], [73745, 'UNKNOWN'], [86200, 'PASS'], [73700, 'FAIL']] as const) {
    const r = runGerberRules(cam(t, { arcY, noHole: true }), { requiredEndpoints: [
      { net: 'SIG', pin: 'J1.1', layer: 'top.gtl', xMm: 4, yMm: 5 },
      { net: 'SIG', pin: 'J2.1', layer: 'top.gtl', xMm: 7, yMm: arcY / 10000 },
    ] });
    const id = 'GBR-NET-OPEN';
    assert.equal(r.findings.find(f => f.ruleId === id)?.conclusion ?? (r.unknownRules.has(id) ? 'UNKNOWN' : 'PASS'), expected);
  }
});

test('H18 entire slot envelope must fit inside a verified concave outline', t => {
  for (const slot of ['X10.0Y11.0G85X11.0Y11.0', 'X6.0Y11.0G85X16.0Y11.0', 'X10.0Y7.9G85X11.0Y7.9'])
    assert.equal(camStatus(cam(t, { slot })), 'FAIL');
  const slot = 'X10.0Y6.0G85X11.0Y6.0';
  assert.equal(camStatus(cam(t, { slot })), 'PASS');
  assert.equal(camStatus(cam(t, { slot, openOutline: true })), 'UNKNOWN');
});

test('H22 buried holes align with inner lands only when the span verifies them', t => {
  const status = (span?: string) => camStatus(cam(t, { four: true, innerLands: true, span }));
  assert.equal(status('Plated,2,3,Buried'), 'PASS');
  assert.equal(status('Plated,1,4,PTH'), 'FAIL');
  assert.equal(status(), 'UNKNOWN');
});

function project(t: TestContext, part: 'sch' | 'pcb' | 'manifest', fraction: number | null) {
  const dir = temp(t);
  const files = { pcb: 'pcb/pcb1.epcb2', sch: 'sch/Schematic1/p1.esch2', manifest: 'STM32F103_MiniDev_Rev1.eprj3' };
  for (const [key, file] of Object.entries(files)) {
    if (key === part && fraction === null) continue;
    const data = readFileSync(join(board, 'rev1', file));
    writeFileSync(join(dir, file.split('/').at(-1)!), key === part ? data.subarray(0, data.length * fraction!) : data);
  }
  return collect(dir);
}
test('T2 lost records prevent sync passes and absence claims but preserve direct topology conflicts', t => {
  for (const [part, fraction] of [['pcb', 0.85], ['pcb', 0.99], ['sch', 0.5], ['sch', 0.99], ['manifest', 0.5]] as const) {
    const s = project(t, part, fraction);
    const r = audit(s, { stages: ['SCH', 'PCB', 'SYNC'] });
    for (const id of ['SYNC-SCH-PCB-COMPONENT', 'SYNC-SCH-PCB-NETLIST']) assert.equal(rule(r, id), 'UNKNOWN');
    assert.equal(r.coverage.stageSummaries!.SYNC.conclusion, 'UNKNOWN');
    assert.ok(!r.coverage.ruleEvaluations!.some(e => e.stage === part.toUpperCase() && e.conclusion === 'PASS'));
    if (fraction === 0.85) assert.match(r.coverage.provenance!.provenanceNote, /54\/103/);
  }
  const s = project(t, 'pcb', 0.99);
  s.pcbPads!.find(p => p.net === 'GND' && p.designator === 'U1')!.net = 'BROKEN';
  assert.equal(rule(audit(s, { stages: ['SYNC'] }), 'SYNC-SCH-PCB-NETLIST'), 'FAIL');
});
test('T3 empty and declared missing sides remain unknown while truly absent stages stay N/A', t => {
  for (const part of ['pcb', 'sch'] as const) for (const fraction of [0, null]) {
    const s = project(t, part, fraction);
    const r = audit(s, { stages: ['SCH', 'PCB', 'SYNC'] });
    assert.ok(s.offlineCoverageWarnings?.length);
    assert.equal(r.coverage.stageSummaries![part === 'pcb' ? 'PCB' : 'SCH'].conclusion, 'UNKNOWN');
    assert.equal(r.coverage.stageSummaries!.SYNC.conclusion, 'UNKNOWN');
  }
  const r = audit(pcb(t), { stages: ['SCH', 'PCB', 'SYNC'] });
  assert.equal(r.coverage.stageSummaries!.SCH.conclusion, 'NOT_APPLICABLE');
  assert.equal(r.coverage.stageSummaries!.SYNC.conclusion, 'NOT_APPLICABLE');
});

test('MiniDev originals have no PCB open alerts and all 20 Rev2 signal via removals identify the exact transition', () => {
  for (const rev of [1, 2]) {
    const s = collect(join(board, 'rev' + rev));
    const inspect = (b: ProjectSnapshot) => audit(b, { stages: ['PCB'] }).findings.filter(f => f.ruleId === 'PCB-NET-OPEN');
    assert.deepEqual(inspect(s), []);
    if (rev !== 2) continue;
    const signal = s.pcbVias!.filter(v => !['GND', '+3V3'].includes(v.net));
    assert.equal(signal.length, 20);
    for (const via of signal) {
      const findings = inspect({ ...s, pcbVias: s.pcbVias!.filter(v => v !== via),
        pcbRouting: { ...s.pcbRouting!, totalVias: s.pcbVias!.length - 1 } });
      assert.equal(findings.length, 1);
      assert.equal(findings[0].conclusion, 'FAIL');
      assert.deepEqual(findings[0].nets, [via.net]);
      assert.ok(findings[0].evidence.includes('(' + via.xMil + ', ' + via.yMil + ') mil'));
    }
  }
});
