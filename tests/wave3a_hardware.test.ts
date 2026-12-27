// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LCEDA_PREFLIGHT_SOURCE, LCEDA_RESULT_ASSERTION_SOURCE } from '../src/fixer/lcedaSchematicExecutor.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildBringupPlan } from '../src/bringup/planner.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

test('B01 validate every operation before the first source mutation', async () => {
  const run = new Function('eda', 'pages', 'operations', 'ESYS_NetlistType',
    'return (async () => { const sleep = async () => {}; ' + LCEDA_RESULT_ASSERTION_SOURCE +
    LCEDA_PREFLIGHT_SOURCE + 'await eda.sch_SourcePrimitiveComponent.update(); })()');
  const target = { kind: 'ground_exposed_pad', componentId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'GND', targetNet: 'GND' };
  const first = { kind: 'assign_designator', componentId: 'new', expectedBefore: 'R?', after: 'R2' };
  const pin = { number: '1', name: 'GND', net: '', x: 2, y: 5 };
  for (const mode of ['duplicate name', 'duplicate number', 'cross page', 'stale id', 'wrong net', 'wrong name', 'ok']) {
    let writes = 0, current = '';
    const pages = (mode === 'cross page' ? ['1', '2'] : ['1']).map(pageUuid => ({ pageUuid, pageName: pageUuid }));
    const pins = [{ ...pin, net: mode === 'wrong net' ? 'VIN' : '' }];
    if (mode === 'duplicate name') pins.push({ ...pin, number: '2' });
    if (mode === 'duplicate number') pins.push({ ...pin, name: 'EP' });
    const comp = (id: string, des: string) => ({
      getState_PrimitiveId: () => 'p'+id, getState_UniqueId: () => id, getState_Designator: () => des,
    });
    const mutate = () => { writes++; };
    const eda = {
      dmt_EditorControl: { openDocument: (id: string) => current = id, waitForDocumentReady: () => true },
      sch_PrimitiveComponent: { getAll: () => current === '1' ? [comp('u1', 'U1'), comp('new', 'R?')] : [comp('u2', 'U1')],
        getAllPinsByPrimitiveId: () => pins },
      sch_PrimitiveWire: { getAll: () => [] },
      sch_Netlist: { getNetlist: () => JSON.stringify({ components: { u1: { pinInfoMap: pins } } }) },
      sch_SourcePin: { getGeometry: () => ({ ok: true, value: pins }) },
      sch_SourcePrimitiveWire: { add: mutate }, sch_SourcePrimitiveComponent: { update: mutate, add: mutate, addNetFlag: mutate },
    };
    const op = { ...target, componentId: mode === 'stale id' ? 'gone' : 'u1', pinName: mode === 'wrong name' ? 'EP' : 'GND' };
    const result = run(eda, pages, [first, op], {});
    if (mode === 'ok') await result;
    else await assert.rejects(result, /ambiguous|mismatch/i);
    assert.equal(writes, mode === 'ok' ? 1 : 0, mode);
  }
});

const pin = (number: string, net: string, name = number) => ({ number, name, net });
const cap = (n: number, rail: string, gnd: string, value = '10uF') => ({
  designator: 'C'+n, uniqueId: 'c'+n, partNumber: 'CAP', displayName: 'CAP', value, pins: [pin('1', rail), pin('2', gnd)],
});
const ldo = (n: number, rail: string) => ({
  designator: 'U'+n, uniqueId: 'u'+n, partNumber: 'TLV75733PDBVR', displayName: 'TLV75733PDBVR',
  pins: [pin('1', rail, 'IN'), pin('2', 'GND', 'GND'), pin('5', 'OUT'+n, 'OUT')],
});

test('B06 DNP and absent input capacitance, incomplete netlist and independent LDO counts', () => {
  function counts(components: ProjectSnapshot['components'], fallback = false) {
    const snapshot: ProjectSnapshot = {
      components, nets: [], projectName: 'ldo', capturedAt: '', netlistSource: fallback ? 'canvas_fallback' : 'jlceda_netlist_v2',
      schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [], pcbDrcState: 'clean', pcbDrcItems: [],
    };
    const result = runDeterministicAuditWithCoverage(snapshot, { stages: ['SCH'] });
    return result.coverage.ruleEvaluations!.find(r => r.ruleId === 'DS-LDO-INPUT-CAP-INSUFFICIENT')!.counts;
  }
  const a = ldo(1, 'VIN');
  for (const parts of [[a], [a, cap(1, 'VIN', 'GND', '10uF DNP')]]) {
    assert.equal(counts(parts).FAIL, 1);
    assert.equal(counts(parts).PASS, 0);
  }
  assert.ok(counts([a], true).UNKNOWN);
  const both = counts([ldo(1, '+5V'), cap(1, '+5V', 'GND'), ldo(2, 'VCC'), cap(2, 'VCC', 'GND', '?')]);
  assert.equal(both.PASS, 1);
  assert.equal(both.UNKNOWN, 1);
  assert.equal(both.FAIL, 0);
});

test('B07 floating rail, isolated returns, duplicate domains and undirected diode', () => {
  const board = (grounds: string[]) => buildBringupPlan({ snapshot: {
    projectName: 'isolated',
    components: [
      ...grounds.map((g, i) => cap(i+1, i ? '+5V' : '3V3', g)),
      { designator: 'D1', partNumber: '1N4148', pins: [pin('1', '+5V'), pin('2', '3V3')] },
    ],
    nets: ['3V3', '+5V', ...grounds].map(name => ({ name })),
    pcbPads: grounds.map((net, i) => ({ net, designator: 'C'+(i+1), pinNumber: '2', layer: 1, xMil: 25, yMil: i+1 })),
  } }).boards[0];
  for (const b of [board([]), board(['GND', 'GND'])]) {
    const orders = b.items.filter(i => i.net === '3V3');
    assert.ok(orders.length >= 2);
    for (const order of orders) {
      assert.equal(order.referenceNet, undefined);
      assert.equal(order.currentLimitAdvice, undefined);
      assert.match(order.title, /待确认/);
      assert.doesNotMatch(order.cautionNotes.join(' '), /黑表笔|红表笔/);
    }
  }
  const b = board(['GND1', 'GND2']);
  assert.equal(b.rails.find(r => r.net === '3V3')?.returnGroundNet, 'GND1');
  assert.equal(b.rails.find(r => r.net === '+5V')?.returnGroundNet, 'GND2');
  assert.ok(!b.topologyEdges.some(e => e.viaDesignator === 'D1'));
  assert.ok(b.topologyWarnings.some(w => w.includes('D1') && w.includes('↔')));
});
