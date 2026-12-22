// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { collectOfflineSnapshotFromProject as collect } from '../src/collector/offlineEdaParser.ts';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { clonePresetPolicy, validateBoardPolicy } from '../src/policy/boardPolicy.ts';
import { partitionBoardSources, partitionLegacySources } from '../src/collector/boardScopes.ts';
import { computeScanDiff, withWaiver } from '../ui/src/lib/workbenchStorage.ts';
import type { ScanRecord } from '../ui/src/types/workbench.ts';

const rev = (n: number) => collect(`showcase/stm32f103-minidev/STM32F103_MiniDev_Rev${n}.epro2`);
const preset = () => clonePresetPolicy('mcu-mainboard');
const id = 'PROTO-I2C-MISSING-PULLUP';
const scl = 'I2C1_SCL', sda = 'I2C1_SDA';
const scan = (result: ReturnType<typeof audit>, scanId: string, sourceHash = 'original') =>
  ({ ...result, scanId, sourceHash, createdAt: 'today', projectId: 'demo', projectPath: 'demo' }) as ScanRecord;

test('waiving SCL leaves SDA active and cannot count as a physical fix', () => {
  const s = rev(1), before = scan(audit(s), 'initial');
  const hit = before.findings.find(f => f.ruleId === id && f.nets.includes(scl))!;
  assert.ok(hit.findingKey && hit.evidenceHash);
  const entry = { ruleId: id, target: 'U1', reason: 'externally reviewed', findingKey: hit.findingKey, evidenceHash: hit.evidenceHash };
  const validated = validateBoardPolicy({ ...preset(), waivers: [entry] });
  assert.deepEqual(validated.policy?.waivers, [entry]);
  assert.equal(validateBoardPolicy({ ...preset(), waivers: [{ ...entry, evidenceHash: undefined }] }).ok, false);
  const result = audit(s, {policy: validated.policy});
  assert.deepEqual(result.findings.filter(f => f.ruleId === id).map(f => f.nets[0]), [sda]);
  const diff = computeScanDiff(before, scan(result, 'rescan'))!;
  assert.equal(diff.fixed.length, 0);
  assert.deepEqual(diff.waived.map(f => f.nets[0]), [scl]);
  const skipped = computeScanDiff(before, scan(audit(s, {stages: ['PCB']}), 'pcb', 'modified'))!;
  assert.equal(skipped.fixed.length, 0);
  assert.ok(skipped.unverified.some(f => f.ruleId === id));
  const external = audit(s, {policy: {...preset(), operatingConditions:{externalPullups: [scl]}}});
  const skippedPullup = computeScanDiff(before, scan(external, 'external', 'modified'))!;
  assert.equal(skippedPullup.fixed.length, 0);
  assert.ok(skippedPullup.unverified.some(f => f.findingKey === hit.findingKey));
  const repaired = computeScanDiff(before, scan(audit(rev(2)), 'rev2', 'modified'))!;
  assert.equal(repaired.fixed.filter(f => f.ruleId === id).length, 2);
});

test('engineering waiver binds the actual operating point and expires on changed evidence', () => {
  const s = rev(2), sample = JSON.parse(readFileSync('docs/engineering.example.json', 'utf8'));
  const point = sample.operatingConditions.engineering[0];
  sample.operatingConditions.engineering = [scl, sda].map(net => ({...point, designator:'U1', net, values:{...point.values}}));
  const policy = validateBoardPolicy(sample).policy!;
  const hit = audit(s, {policy}).findings.find(f => f.ruleId === point.ruleId && f.nets.includes(scl))!;
  policy.waivers = [{ruleId: hit.ruleId, target:scl, reason:'reviewed corner', findingKey:hit.findingKey, evidenceHash:hit.evidenceHash}];
  const results = audit(s,{policy}).coverage.engineeringResults!.filter(r => r.ruleId === hit.ruleId);
  assert.deepEqual(results.map(r => r.disposition), ['WAIVED', undefined]);
  policy.operatingConditions!.engineering![0].values.busPf = 120;
  const after = audit(s,{policy});
  assert.equal(after.coverage.waivedFindings?.length ?? 0, 0);
  assert.ok(after.findings.some(f => f.findingKey === hit.findingKey && f.waiverStatus === 'stale'));
});

test('two boards with matching references and nets are audited independently', () => {
  const a = {...rev(1), boardId:'board-A', boardName:'Main'};
  const b = {...rev(2), boardId:'board-B', boardName:'Extension'};
  const project = {...a, boards:[a,b], components:[...a.components,...b.components], nets:[...a.nets,...b.nets]};
  const { findings, coverage } = audit(project);
  assert.equal(findings.filter(f => f.ruleId === id).length, 2);
  assert.ok(findings.filter(f => f.ruleId === id).every(f => f.boardId === 'board-A'));
  assert.deepEqual(findings.filter(f=>f.ruleId==='PCB-DECOUPLING-LOOP-DISTANCE').map(f=>f.boardId).sort(), ['board-A','board-B']);
  assert.equal(coverage.deviceCoverage?.totalActiveIcs, 6);
  assert.equal(coverage.deviceCoverage?.matchedBuiltinVerified, 0);
  assert.equal(coverage.deviceCoverage?.matchedBuiltinCited, 6);
  assert.equal(coverage.ruleEvaluations?.find(r => r.ruleId===id)?.counts.PASS, 2);
  assert.equal(coverage.overallReleaseVerdict?.status, 'BLOCKED');
});
test('an evidence-bound waiver cannot hide the same net on another board or expand a legacy target', () => {
  const s = rev(1);
  const project = { ...s, boards: ['A', 'B'].map(boardId => ({...s, boardName: boardId, boardId})) };
  const before = scan(audit(project), 'initial');
  const hit = before.findings.find(f => f.ruleId === id && f.nets.includes(scl))!;
  const policy = {...preset(), waivers: withWaiver([], hit, 'reviewed on board A')};
  const after = audit(project, {policy});
  assert.deepEqual(after.coverage.waivedFindings?.map(f => f.boardId), ['A']);
  assert.deepEqual(after.findings.filter(f => f.ruleId === id && f.nets.includes(scl)).map(f => f.boardId), ['B']);
  const legacy = audit(project, {policy: {...preset(), waivers: [{ruleId:id, target:scl, reason:'old policy'}]}});
  assert.equal(legacy.findings.filter(f => f.ruleId === id && f.waiverStatus === 'stale').length, 2);
});

test('board ownership follows document metadata, skips deleted pages and separates orphan layouts', () => {
  const rec = (type: string, body: object) => JSON.stringify({type}) + '||' + JSON.stringify(body) + '|';
  const doc = (docType: string, uuid: string, meta: object) => rec('DOCHEAD',{docType,uuid}) + '\n' + rec('META',meta);
  const text = [
    doc('SCH_PAGE','pageA',{schematic:'schA'}), doc('SCH_PAGE','pageB',{schematic:'schB'}),
    doc('SCH_PAGE','oldPage',{schematic:'schA'}), rec('DELETE_DOC',{isDelete:true}),
    doc('PCB','pcbB',{board:'B'}), doc('PCB','pcbA',{board:'A'}), doc('PCB','stencil',{}),
    doc('BOARD','A',{title:'Main'}), doc('BOARD','B',{title:'Power'}),
    doc('SCH','schB',{board:'B'}), doc('SCH','schA',{board:'A'}),
  ].join('\n');
  const groups = partitionBoardSources([{name:'boards.epru',text}]);
  assert.deepEqual(groups.map(g => g.id), ['pcbA','pcbB','stencil']);
  assert.equal(groups[0].name, 'Main');
  assert.match(groups[0].sources[0].text, /pageA/);
  assert.doesNotMatch(groups[0].sources[0].text, /pageB|oldPage|pcbB|stencil/);
  assert.match(groups[1].sources[0].text, /pageB/);
  assert.equal(groups[2].uncertain, true);
  assert.doesNotMatch(groups[2].sources[0].text, /SCH_PAGE/);
});

test('legacy boards match PCB and sheet IDs and refuse ambiguous source documents', () => {
  const boards = {A:{schematic:'sA',pcb:'pA'}, B:{schematic:'sB',pcb:'pB'}};
  const entries = [{name:'project.json', text:JSON.stringify({boards})},
    ...['SHEET/sB/1.esch','PCB/pA.epcb','SHEET/sA/1.esch','PCB/pB.epcb'].map(name=>({name,text:''}))];
  assert.deepEqual(partitionLegacySources(entries)[0].sources.map(f => f.name), ['project.json','PCB/pA.epcb','SHEET/sA/1.esch']);
  assert.throws(() => partitionLegacySources([...entries,{name:'PCB/other.epcb',text:''}]), /BOARD_SCOPE_AMBIGUOUS/);
});
