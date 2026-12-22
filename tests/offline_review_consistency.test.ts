// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { dispatchMcpTool } from '../src/agent/toolRegistry.ts';
import { assessReviewStatus } from '../src/analyzer/reviewStatus.ts';
import { runDeterministicAuditWithCoverage as audit } from '../src/analyzer/rules.ts';
import { runCrossStageSyncRules } from '../src/analyzer/crossStageSyncRules.ts';
import { computeStageInvalidation } from '../src/analyzer/stageInvalidation.ts';
import { executeScan } from '../src/application/scan.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { parseGerberFile } from '../src/gerber/gerberParser.ts';
import { runGerberRules } from '../src/analyzer/gerberRules.ts';
import { createStandaloneGerberSnapshot, importGerberPackage, readZipEntriesSafely, toGerberDataSummary } from '../src/gerber/gerberImporter.ts';
import { WorkflowStore } from '../src/security/approval.ts';

const root = resolve('showcase/stm32f103-minidev');
const board = (n: number) => join(root, 'STM32F103_MiniDev_Rev' + n + '.epro2');
const cam = (n: number) => join(root, 'gerber', 'STM32F103_MiniDev_Rev' + n + '_Gerber.zip');
const rev2 = () => collectOfflineSnapshotFromProject(board(2));
const sync = (pkg = importGerberPackage(cam(2))) => runCrossStageSyncRules({ ...rev2(), gerberData: toGerberDataSummary(pkg) });
const drill = 'SYNC-PCB-GBR-DRILLS';
const mask = 'SYNC-PCB-GBR-COPPER-MASK';

test('Rev2 offline SCH has no native result, Rev1 rule failures still block', () => {
  const s = rev2();
  const res = audit(s, { stages: ['SCH'] });
  assert.equal(res.findings.length, 0);
  assert.equal(res.coverage.stageSummaries?.SCH.conclusion, 'UNKNOWN');
  assert.equal(res.coverage.overallReleaseVerdict?.status, 'INCOMPLETE');
  assert.equal(assessReviewStatus(s, [], res.coverage).state, 'INCOMPLETE');
  assert.equal(audit(collectOfflineSnapshotFromProject(board(1)), { stages: ['SCH'] }).coverage.stageSummaries?.SCH.conclusion, 'FAIL');
});

test('skipped PCB DRC cannot supply a passing result or release the board', () => {
  // Isolate missing native DRC from the real board's high-severity plane gaps.
  const { coverage } = audit({ ...rev2(), pcbCopperAreas: undefined }, { stages: ['PCB'] });
  const drc = coverage.ruleEvaluations!.find(r => r.ruleId === 'DFM-PCB-DRC-VIOLATION')!;
  assert.equal(drc.counts.PASS, 0);
  assert.ok(drc.counts.UNKNOWN);
  assert.equal(coverage.overallReleaseVerdict?.status, 'INCOMPLETE');
});

test('absent SCH has zero executed rules and no fabricated passes', () => {
  const s = createStandaloneGerberSnapshot(cam(2)).snapshot;
  const input = { ...s, schDocumentState: 'not_available' as const };
  const { coverage } = audit(input, { stages: ['SCH'] });
  const sch = coverage.stageSummaries!.SCH;
  assert.equal(sch.conclusion, 'NOT_APPLICABLE');
  assert.equal(sch.counts.PASS, 0);
  assert.equal(sch.executedRules, 0);
  assert.equal(coverage.overallReleaseVerdict?.status, 'INCOMPLETE');
  assert.equal(assessReviewStatus(input, [], coverage).state, 'INCOMPLETE');
});

test('severity without a conclusion is not a confirmed defect', () => {
  const p = { ...rev2(), schDrcPassed: true, schDrcStrictPassed: true, schDrcDegraded: false, pcbDrcState: 'clean', nativeDrcExecuted: true };
  const f = { ...audit(p).findings[0], severity: 'critical' as const, conclusion: undefined };
  const coverage = { unknownRailNets: [], unknownCapRated: [], unknownSupplySpecs: [] };
  assert.equal(assessReviewStatus(p, [f], coverage).state, 'INCOMPLETE');
  assert.ok(assessReviewStatus(p, [f], coverage).evidenceGaps.includes('UNKNOWN_FINDING_CONCLUSION'));
  assert.equal(assessReviewStatus(p, [{ ...f, conclusion: 'FAIL' }], coverage).state, 'ISSUES_FOUND');
});

test('archives in one directory and swapped manufacturing attachments have distinct dependency hashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-review-hash-'));
  try {
    const store = new WorkflowStore(dir);
    const scan = (n: number, g: number) => executeScan({
      store, allowedRoots: [root], projectPath: board(n), gerberPath: cam(g),
      snapshotProvider: async () => collectOfflineSnapshotFromProject(board(n)),
    });
    const a = await scan(1, 1), b = await scan(2, 1), c = await scan(2, 2);
    assert.notEqual(a.sourceHash, b.sourceHash);
    assert.notEqual(a.stageHashes!.schHash, b.stageHashes!.schHash);
    assert.notEqual(a.stageHashes!.pcbHash, b.stageHashes!.pcbHash);
    assert.deepEqual(computeStageInvalidation(b.stageHashes!, c.stageHashes!).invalidatedStages, ['GBR', 'SYNC']);
    assert.equal(c.edaExecuted, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('MCP standalone gerberPath routes a ZIP to CAM without an EDA session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-review-mcp-'));
  try {
    const result = await dispatchMcpTool('ohmwatch_scan', { gerberPath: cam(2) }, {
      store: new WorkflowStore(dir), allowedRoots: [root],
    });
    assert.equal(result.ok, true);
    const out = result.output as { stageSummaries: Record<string, {runState: string}> };
    assert.equal(out.stageSummaries.GBR.runState, 'COMPLETED');
    assert.equal(out.stageSummaries.SCH.runState, 'NOT_RUN');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('same-revision G85 slots, drill subfile and polygon openings do not prove a mismatch', () => {
  const result = sync();
  assert.ok(!result.findings.some(f => f.ruleId === drill || f.ruleId === mask));
  assert.ok(!result.unknownRules.has(mask));
  assert.ok(!result.unknownRules.has(drill));
  assert.equal(result.provenance.verifiedGraphicsMatch, true);
  assert.equal(result.provenance.gerberExportTrust, 'external_unverified_import');
  const pkg = importGerberPackage(cam(2));
  const npth = pkg.files.find(f => f.role === 'drill_npth')!.excellon!;
  assert.equal(npth.platedSource, 'type_comment');
  assert.equal(npth.hits.length, 2);
  npth.platedSource = 'filename';
  const unverified = sync(pkg);
  assert.ok(unverified.unknownRules.has(drill));
  assert.equal(unverified.provenance.verifiedGraphicsMatch, null);
});

test('mixed revisions remain blocking for both drill and copper registration', () => {
  const result = sync(importGerberPackage(cam(1)));
  for (const id of [drill, mask]) assert.ok(result.findings.some(f => f.ruleId === id && f.conclusion === 'FAIL'));
  assert.equal(result.provenance.verifiedGraphicsMatch, false);
});

test('a missing, rotated or elongated slot still fails registration', () => {
  for (const mutation of ['remove', 'rotate', 'length']) {
    const pkg = importGerberPackage(cam(2));
    const slots = pkg.files.find(f => f.excellon?.slots.length)!.excellon!.slots;
    if (mutation === 'remove') slots.pop();
    else if (mutation === 'length') slots[0].lengthMm += 0.25;
    else {
      const s = slots[0], x = (s.x1Mm + s.x2Mm) / 2, y = (s.y1Mm + s.y2Mm) / 2;
      const delta = (s.x1Mm - s.x2Mm) / 2;
      s.x1Mm = x; s.x2Mm = x; s.y1Mm = y + delta; s.y2Mm = y - delta;
    }
    assert.ok(sync(pkg).findings.some(f => f.ruleId === drill && f.conclusion === 'FAIL'), mutation);
  }
});

test('a via-only table containing a non-duplicate hit is not discarded', () => {
  const pkg = importGerberPackage(cam(2));
  const file = pkg.files.find(f => /_via\.drl$/i.test(f.relativePath))!;
  file.excellon!.hits[0].diameterMm += 0.25;
  assert.ok(sync(pkg).findings.some(f => f.ruleId === drill && f.conclusion === 'FAIL'));
});

test('polygon openings are checked on the correct side and incomplete masks keep diagnostics', () => {
  const pkg = importGerberPackage(cam(2));
  const top = pkg.files.find(f => f.role === 'soldermask_top')!.gerber!;
  const bottom = pkg.files.find(f => f.role === 'soldermask_bottom')!.gerber!;
  bottom.regions.push(top.regions.pop()!);
  top.unsupportedFeatures.push('Unresolved macro in top mask');
  assert.ok(sync(pkg).findings.some(f => f.ruleId === mask && f.conclusion === 'UNKNOWN'));
  top.unsupportedFeatures = [];
  assert.ok(sync(pkg).findings.some(f => f.ruleId === mask && f.conclusion === 'FAIL'));
});

test('each physical via is counted once without modifying the source drill records', () => {
  const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(cam(2), { fabProfileId: 'jlcpcb-fr4' });
  const count = () => gerberPackage.files.reduce((n, f) => n + (f.excellon?.hits.length ?? 0), 0);
  assert.equal(count(), 66);
  // 0.30505/0.61011 mm vias are within the via limit, not component PTHs.
  const before = audit(snapshot, { stages: ['GBR'] });
  assert.ok(!before.findings.some(f => f.title.includes('Annular Ring')));
  const bottom = gerberPackage.files.find(f => f.role === 'copper_bottom')!.gerber!;
  const viaPads = bottom.flashes.filter(p => Math.abs(p.widthMm - 0.61011) < 1e-6);
  assert.equal(viaPads.length, 23);
  // Damage just the bottom land. The intact top must not hide 23 bad annuli.
  for (const p of viaPads) p.widthMm = p.heightMm = 0.395;
  const res = audit(snapshot, { stages: ['GBR'] });
  const rings = res.findings.find(f => f.ruleId === 'GBR-DRILL-ANNULAR-RING' && f.title.includes('Annular Ring'));
  assert.match(rings!.evidence, /23 个焊盘/);
  assert.equal(rings!.conclusion, 'FAIL');
  assert.equal(count(), 66);
});

test('Rev2 cached pour fills retain the actual board scale, holes, net and layer, and block on high risks', () => {
  const s = rev2();
  const main = s.pcbCopperAreas!.filter((p) => (p.contoursMil?.length ?? 0) > 1);
  assert.deepEqual(main.map((p) => p.layer).sort(), [1, 2]);
  for (const p of main) {
    assert.equal(p.net, 'GND');
    assert.equal(p.bboxMil!.maxX, 2146);
    assert.equal(p.bboxMil!.minX, 19);
  }
  const { coverage, findings } = audit(s, { stages: ['PCB'] });
  const gaps = findings.filter(f => f.ruleId === 'PCB-HIGH-SPEED-RETURN-PATH' && f.severity === 'high');
  assert.deepEqual(gaps.flatMap(f => f.nets).sort(), ['SWCLK', 'SWDIO', 'USB_DP']);
  assert.ok(gaps.every(f => f.conclusion === 'RISK'));
  assert.equal(coverage.overallReleaseVerdict!.status, 'BLOCKED');
  assert.deepEqual(coverage.overallReleaseVerdict!.blockingStages, ['PCB']);
  assert.equal(coverage.ruleEvaluations!.find(r => r.ruleId === 'DFM-PCB-DRC-VIOLATION')!.counts.UNKNOWN, 1);
});

test('placeholder arrays are not successful offline wire or ratline inspections', () => {
  const { coverage } = audit(rev2(), { stages: ['SCH', 'PCB'] });
  const byId = new Map(coverage.ruleEvaluations!.map(r => [r.ruleId, r]));
  for (const id of ['SCH-DETACHED-NET-LABEL', 'SCH-DANGLING-WIRE', 'PCB-UNROUTED-RATLINE']) {
    assert.equal(byId.get(id)!.counts.PASS, 0);
    assert.equal(byId.get(id)!.counts.UNKNOWN, 1);
  }
});

test('only measured rule checks can pass, including when a rule is disabled or shadowed', () => {
  const s = { ...rev2(), components: [], nets: [], nativeDrcExecuted: true, schDrcStrictPassed: true,
    schDrcPassed: true, schDrcDegraded: false, schRouting: undefined };
  const { coverage } = audit(s, { stages: ['SCH'], disabledRuleIds: ['DFM-JLCPCB-SMT-EXTENDED'],
    shadowRuleIds: ['ELEC-ISOLATED-COMPONENT'] });
  const byId = new Map(coverage.ruleEvaluations!.map(r => [r.ruleId, r]));
  for (const id of ['PROTO-I2C-MISSING-PULLUP', 'DS-MOSFET-VDS-EXCEEDED', 'ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED']) {
    assert.equal(byId.get(id)!.counts.PASS, 0, id);
    assert.equal(byId.get(id)!.runState, 'NOT_RUN', id);
  }
  assert.equal(byId.get('ELEC-SCH-DRC-ERROR')!.counts.PASS, 1);
  assert.equal(coverage.stageSummaries!.SCH.executedRules, 1);
});

test('canvas-only netlist fallback records unresolved checks', () => {
  const { coverage } = audit({ ...rev2(), netlistSource: 'canvas_fallback', components: [], nets: [] }, { stages: ['SCH'] });
  const r = coverage.ruleEvaluations!.find(r => r.ruleId === 'ELEC-ISOLATED-COMPONENT')!;
  assert.equal(r.counts.PASS, 0);
  assert.equal(r.counts.NOT_APPLICABLE, 0);
  assert.equal(r.counts.UNKNOWN, 1);
});

test('round-rectangle macros require matching primitives and dimensions, not just a matching name', () => {
  const source = readZipEntriesSafely(readFileSync(cam(2))).entries.find(e => e.relativePath.endsWith('.GTS'))!.content.toString('utf8');
  const top = parseGerberFile('mask.GTS', source);
  assert.deepEqual(top.unsupportedFeatures, []);
  assert.ok(Math.abs(top.apertures[11].widthMm - 1.5116) < 1e-6);
  assert.ok(Math.abs(top.apertures[11].heightMm - 1.45162) < 1e-6);
  assert.ok(Math.abs(top.apertures[13].widthMm - 1.4516) < 1e-6);
  assert.equal(top.flashes.find(f => f.apertureCode === 11)!.cornerRadiusMm, 0.0508);
  const tilted = source.replace('0.1016X-0.705X0.67501X0.705X0.67501', '0.1016X-0.705X0.67501X0.765X0.67501');
  assert.ok(parseGerberFile('mask.GTS', tilted).unsupportedFeatures.length > 0);
  const changed = source.replace('20,1,$1,$2,$3,$4,$5,0', '20,1,$1,$2,$3,$4,$5,90');
  assert.ok(parseGerberFile('mask.GTS', changed).unsupportedFeatures.length > 0);
});

test('obround clearance uses the short axis and a real nearby foreign conductor still fails', () => {
  const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(cam(2), { fabProfileId: 'jlcpcb-fr4' });
  const top = gerberPackage.files.find(f => f.role === 'copper_top')!.gerber!;
  const get = () => runGerberRules(snapshot, { fabProfileId: 'jlcpcb-fr4' }).findings;
  const checks = get();
  assert.ok(!checks.some(f => f.ruleId === 'GBR-COPPER-CLEARANCE'));
  assert.ok(checks.some(f => f.title.includes('阻焊桥') && f.conclusion === 'RISK'));
  assert.ok(checks.some(f => f.title.includes('槽孔') && f.conclusion === 'FAIL'));
  const pad = top.flashes.find(f => f.shape === 'obround' && Math.abs(f.xMm - 17.018) < 0.001)!;
  assert.ok(pad.heightMm > pad.widthMm);
  top.regions = [];
  top.segments = [];
  top.flashes = [{ ...pad, netName: 'A' }, { ...pad, xMm: pad.xMm + pad.widthMm + 0.06, netName: 'B' }];
  assert.ok(get().some(f => f.ruleId === 'GBR-COPPER-CLEARANCE' && f.conclusion === 'FAIL' && f.evidence.includes('0.060mm')));
});

test('same-layer via fanout bends, unlabeled mid-span contacts and conflicting X2 nets stay distinct', () => {
  const { snapshot, gerberPackage } = createStandaloneGerberSnapshot(cam(2), { fabProfileId: 'jlcpcb-fr4' });
  const top = gerberPackage.files.find(f => f.role === 'copper_top')!.gerber!;
  const get = () => runGerberRules(snapshot, { fabProfileId: 'jlcpcb-fr4' }).findings.filter(f => f.ruleId === 'GBR-DRILL-ANNULAR-RING');
  const initial = get();
  assert.ok(initial.some(f => f.conclusion === 'UNKNOWN' && f.evidence.includes('49.127mm')));
  assert.ok(!initial.some(f => f.title.includes('孔边到邻近铜线')));
  assert.ok(initial.some(f => f.evidence.includes('个钻孔') && f.evidence.includes('圆弧')));
  const pad = top.flashes.find(f => Math.abs(f.xMm - 49.12652) < 0.001 && Math.abs(f.yMm - 14.70961) < 0.001)!;
  const trace = top.segments.find(s => Math.abs(s.x1Mm - 47.56112) < 0.001 && Math.abs(s.y1Mm - 16.64988) < 0.001)!;
  pad.netName = 'GND';
  trace.netName = 'GND';
  assert.ok(!get().some(f => f.title.includes('走线中段接触')));
  trace.netName = 'VCC';
  assert.ok(get().some(f => f.title.includes('孔边到邻近铜线') && f.conclusion === 'FAIL'));
  assert.ok(runGerberRules(snapshot, { fabProfileId: 'jlcpcb-fr4' }).findings.some(f =>
    f.ruleId === 'GBR-COPPER-CLEARANCE' && f.severity === 'critical' && f.conclusion === 'FAIL'));
});
