// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { boardPath } from '../src/benchmark/mutationSelfTest.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import type { ProjectSnapshot, ProjectComponent, ProjectNet } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage, inferUsbCRole } from '../src/analyzer/rules.ts';
import { buildPowerOnSimulation } from '../src/analyzer/powerOnSimulator.ts';
import { buildBringupPlan } from '../src/bringup/planner.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeScan } from '../src/application/scan.ts';
import { WorkflowStore } from '../src/security/approval.ts';

const CC = 'PROTO-USBC-CC-PULLDOWN', DATA = 'PROTO-USB-DP-DM-ERROR';
const mini = collectOfflineSnapshotFromProject(boardPath);
const part = (b: ProjectSnapshot, ref: string) => b.components.find(c => c.designator === ref)!;
const pin = (c: ProjectComponent, name: string) => c.pins.find(p => p.name === name)!;
const usb = (b: ProjectSnapshot) => part(b, 'USB1');
const drop = (b: ProjectSnapshot, ...refs: string[]) => { b.components = b.components.filter(c => !refs.includes(c.designator)); };

function board() {
  const b = structuredClone(mini);
  b.components = b.components.filter(c => ['USB1', 'R1', 'R2'].includes(c.designator));
  return b;
}

function audit(b: ProjectSnapshot) {
  const nets = new Map<string, ProjectNet>();
  for (const { designator, uniqueId, pins } of b.components) for (const p of pins) {
    if (!p.net) continue;
    if (!nets.has(p.net)) nets.set(p.net, { name: p.net, pins: [] });
    nets.get(p.net)!.pins.push({ designator, uniqueId, pinNumber: p.number, pinName: p.name });
  }
  b.nets = [...nets.values()];
  return runDeterministicAuditWithCoverage(b, { stages: ['SCH'] });
}
function reverse(b: ProjectSnapshot) {
  const other = structuredClone(b);
  for (const c of other.components.reverse()) c.pins.reverse();
  return other;
}

test('sink needs two independent Rd paths, including a named net without a peer', () => {
  const ok = audit(board());
  assert.equal(ok.coverage.ruleEvaluations?.find(r => r.ruleId === CC)?.conclusion, 'PASS');
  for (const variant of ['named', 'shared', 'bridge', 'wrong']) {
    const b = board();
    usb(b).displayName = 'USB-C Sink';
    if (variant === 'wrong') part(b, 'R1').value = '100kΩ';
    else if (variant === 'bridge') {
      drop(b, 'R2');
      part(b, 'R1').pins.find(p => p.net === 'GND')!.net = 'USB_CC2';
    } else drop(b, 'R1');
    if (variant === 'shared') pin(usb(b), 'CC1').net = 'USB_CC2';
    for (const x of [b, reverse(b)]) {
      const hits = audit(x).findings.filter(f => f.ruleId === CC);
      assert.equal(hits.length, 1, variant);
      const [f] = hits;
      assert.ok(f.conclusion === 'FAIL' || f.conclusion === 'RISK');
      assert.deepEqual(f.designators, ['USB1']);
      assert.ok(f.nets.includes(pin(usb(x), 'CC1').net));
      assert.match(f.evidence, /CC1.*A5/);
      if (variant === 'wrong') assert.match(f.evidence, /R1.*100000/);
      if (variant === 'shared' || variant === 'bridge') assert.match(f.evidence, /CC2.*B5/);
    }
  }
});

test('all Type-C data pins are checked by physical endpoint and retain polarity evidence', () => {
  for (const name of ['DP2', 'DN2', 'swap']) {
    const b = board(), c = usb(b);
    if (name === 'swap') [pin(c, 'DP2').net, pin(c, 'DN2').net] = ['USB_DM', 'USB_DP'];
    else pin(c, name).net = 'GND';
    const evidence = (x: ProjectSnapshot) => audit(x).findings.filter(f => f.ruleId === DATA && f.conclusion === 'FAIL' &&
      f.designators.includes('USB1')).map(f => f.evidence).sort().join(' ');
    const detail = evidence(b);
    if (name !== 'DN2') assert.match(detail, /DP2.*B6/);
    if (name !== 'DP2') assert.match(detail, /DN2.*B7/);
    assert.equal(evidence(reverse(b)), detail);
  }
});

test('conflicting roles, ambiguous CC and unknown assembly never establish PASS or block VBUS', () => {
  for (const mode of ['conflict', 'bom', 'portBom', 'pin', 'peer', 'duplicate', 'onePin', 'noPins', 'unknownValue']) {
    const b = board();
    if (mode === 'conflict') part(b, 'R1').pins.find(p => p.net === 'GND')!.net = '+5V';
    if (mode === 'bom') part(b, 'R1').addIntoBom = false;
    if (mode === 'portBom') usb(b).addIntoBom = false;
    if (mode === 'noPins') usb(b).pins = usb(b).pins.filter(p => !p.name.startsWith('CC'));
    if (mode === 'pin') b.uncertainPinKeys = ['USB1.A5'];
    if (mode === 'peer') b.uncertainPinKeys = ['R1.1'];
    if (mode === 'duplicate') pin(usb(b), 'CC2').number = 'A5';
    if (mode === 'onePin') usb(b).pins = usb(b).pins.filter(p => p.name !== 'CC2');
    if (mode === 'unknownValue') Object.assign(part(b, 'R1'), { value: 'TBD', libraryValue: '5.1k' });
    for (const x of [b, reverse(b)]) {
      const {findings, coverage} = audit(x);
      if (mode === 'conflict') assert.equal(inferUsbCRole(usb(x), x), 'unknown');
      assert.equal(coverage.ruleEvaluations?.find(r => r.ruleId === CC)?.conclusion, 'UNKNOWN', mode);
      assert.equal(findings.find(f => f.ruleId === CC)?.autoFixable, false);
      const sim = buildPowerOnSimulation(x, findings, []);
      assert.equal(sim.boardSummary.vbusBlockedByMissingCc, false, mode);
      assert.ok(!sim.events.some(e => e.ruleId === CC));
      const report = buildBringupPlan({ snapshot: x, findings }).boards[0];
      assert.ok(report.rails.every(r => !r.vbusCcWarning));
      const check = report.items.find(i => i.kind === 'usb_check')!;
      assert.doesNotMatch([check.targetSummary, ...check.cautionNotes].join(' '), /补焊|5\.1k/);
    }
  }
});

test('uncertain DP2 cannot be certified or treated as a confirmed data short', () => {
  const b = board();
  pin(usb(b), 'DP2').net = 'GND';
  b.uncertainPinKeys = ['USB1.B6'];
  const r = audit(b);
  assert.equal(r.coverage.ruleEvaluations?.find(e => e.ruleId === DATA)?.conclusion, 'UNKNOWN');
  assert.ok(!r.findings.some(f => f.ruleId === DATA && f.conclusion === 'FAIL'));
});

test('source, DRP and controller-managed ports require no independent passive Rd', () => {
  for (const role of ['source','drp','controller_managed']) {
    const b = board();
    if (role === 'source') {
      for (const c of b.components.filter(c => c.designator.startsWith('R'))) {
        c.value = '56k';
        c.pins.find(p => p.net === 'GND')!.net = '+5V';
      }
    } else {
      drop(b, 'R1','R2');
      b.components.push({ uniqueId: 'ctl', designator: 'U3', displayName: 'USB Type-C controller',
        partNumber: role === 'drp' ? 'IP5355' : 'FUSB302B',
        pins: ['CC1','CC2'].map((name, i) => ({ name, number: String(i + 1), net: 'USB_' + name })) });
    }
    for (const x of [b, reverse(b)]) {
      assert.equal(inferUsbCRole(usb(x), x), role);
      const {findings} = audit(x);
      assert.ok(!findings.some(f => f.ruleId === CC || f.ruleId === DATA));
      const plan = buildBringupPlan({snapshot:x, findings}).boards[0];
      assert.ok(!plan.items.some(i => i.kind === 'usb_check' && /5\.1k/.test(i.targetSummary)));
    }
  }
});

test('two ports retain separate CC, supply and bring-up evidence even on the same board', () => {
  const b = board();
  for (const c of board().components) {
    c.designator = { USB1: 'USB2', R1: 'R3', R2: 'R4' }[c.designator]!;
    c.uniqueId += 'b';
    for (const p of c.pins) if (p.net && p.net !== 'GND') p.net = 'B_' + p.net;
    b.components.push(c);
  }
  drop(b, 'R1');
  const {findings} = audit(b);
  assert.deepEqual(findings.filter(f => f.ruleId === CC).map(f => f.designators), [['USB1']]);
  const sim = buildPowerOnSimulation(b, findings, []);
  assert.equal(sim.rails.find(r => r.net === 'VBUS_5V')?.status, 'unpowered_cc');
  assert.equal(sim.rails.find(r => r.net === 'B_VBUS_5V')?.status, 'nominal');
  const report = buildBringupPlan({snapshot:b,findings}).boards[0];
  assert.ok(report.rails.find(r => r.net === 'VBUS_5V')?.vbusCcWarning);
  assert.ok(!report.rails.find(r => r.net === 'B_VBUS_5V')?.vbusCcWarning);
  const checks = report.items.filter(i => i.kind === 'usb_check');
  assert.equal(checks.length, 2);
  assert.ok(checks.find(i => i.designators.includes('USB1'))?.relatedRuleIds.includes(CC));
  assert.equal(checks.find(i => i.designators.includes('USB2'))?.relatedRuleIds.includes(CC), false);
  for (const p of part(b, 'USB2').pins) if (p.name === 'VBUS') p.net = 'VBUS_5V';
  assert.equal(buildPowerOnSimulation(b, audit(b).findings, []).boardSummary.vbusBlockedByMissingCc, false);
});

test('planFix only attaches Rd at a verified isolated missing terminal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'a1-cc-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const store = new WorkflowStore(join(root, 'state'));
  for (const variant of ['oneMissing', 'attached', 'unknown', 'conflict', 'shared', 'wrong']) {
    const b = board();
    if (variant === 'wrong') part(b,'R1').value = '100k';
    else drop(b,'R1');
    if (variant === 'unknown') b.uncertainPinKeys = ['USB1.A5'];
    if (variant === 'shared') pin(usb(b),'CC1').net = 'USB_CC2';
    if (variant === 'conflict') usb(b).displayName = 'USB-C Source';
    if (variant === 'attached') b.components.push({ designator:'U9',uniqueId:'u9',partNumber:'Switch',
      displayName:'Unknown IC',pins:[{number:'1',name:'CTRL',net:'USB_CC1'}] });
    audit(b);
    const dir = join(root,variant);
    mkdirSync(dir);
    writeFileSync(join(dir,variant+'.eprj3'), JSON.stringify({name:variant}));
    const scan = await executeScan({projectPath:dir,store,allowedRoots:[root],snapshotProvider:async()=>b});
    const plan = await executePlanFix({scanId:scan.scanId,store,allowedKinds:['attach_pin_passive']});
    const ops = plan.operations.filter(op => op.kind === 'attach_pin_passive' && op.designator === 'USB1');
    assert.equal(ops.length, variant === 'oneMissing' ? 1 : 0, variant);
    if (ops[0]?.kind === 'attach_pin_passive') assert.equal(ops[0].pinNumber, 'A5');
  }
});
