// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';
import { BoardNets, solvePageSchematicNets } from '../src/collector/schematicNetSolver.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

function part(designator: string, pins: Record<string, string>, partNumber = 'IC'): ProjectComponent {
  return { designator, uniqueId: designator, partNumber, displayName: partNumber,
    pins: Object.entries(pins).map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
function board(...components: ProjectComponent[]): ProjectSnapshot {
  const registry = new BoardNets();
  for (const c of components) for (const p of c.pins) registry.add(p, c.uniqueId, c.designator, 'P1');
  return { projectName: 'fixture', capturedAt: '2026-12-29', netlistSource: 'epro2_schema',
    components, nets: registry.finish(), schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [],
    pcbDrcState: 'passed', pcbDrcItems: [] };
}
const pad = (designator: string, pinNumber: string, net: string) => ({ designator, pinNumber, net, layer: 1, xMil: 0, yMil: 0 });
const placement = (designator: string, footprint = 'SOP-8') => ({ designator, footprint, layer: 1, xMil: 0, yMil: 0, rotationDeg: 0 });
const findings = (s: ProjectSnapshot, id: string) => runDeterministicAudit(s).filter(f => f.ruleId === id);
const component = 'SYNC-SCH-PCB-COMPONENT';

test('missing identities and a single sparse placement differ from one real missing part', () => {
  const s = board(...Array.from({ length: 12 }, (_, i) => part('U' + i, { IN: 'DATA' })));
  s.pcbComponents = [placement('U0')];
  assert.equal(findings(s, component)[0]?.conclusion, 'RISK');
  s.pcbComponents = s.components.slice(1).map(c => placement(c.designator));
  assert.equal(findings(s, component)[0]?.conclusion, 'FAIL');
  s.offlineCoverageWarnings = ['PCB_UNNAMED_PLACEMENTS:1'];
  assert.equal(findings(s, component)[0]?.conclusion, 'RISK');
});

test('matching pin numbers qualify generic names but never conflicting known packages', () => {
  const s = board(part('U1', { IN: 'VIN', OUT: 'OUT' }));
  s.components[0].footprint = 'SIP,11x6mm';
  s.pcbComponents = [placement('U1', 'PWRM-TH')];
  s.pcbPads = [pad('U1', '1', 'VIN'), pad('U1', '2', 'OUT')];
  assert.equal(findings(s, component)[0]?.conclusion, 'RISK');
  s.pcbPads[1].pinNumber = '3';
  assert.equal(findings(s, component)[0]?.conclusion, 'FAIL');
  s.pcbPads[1].pinNumber = '2';
  s.components[0].footprint = 'R0402';
  s.pcbComponents[0].footprint = 'R0603';
  assert.equal(findings(s, component)[0]?.conclusion, 'FAIL');
});

test('bridge must touch both fragments and cannot excuse an unrelated rail on that PCB net', () => {
  const s = board(part('U1', { A: 'SNA' }), part('U2', { B: 'PGND' }), part('U3', { C: '3V3' }));
  s.pcbPads = s.components.map(c => pad(c.designator, '1', 'PGND'));
  function check(x: number) {
    const registry = new BoardNets();
    const wires = ['SNA', 'PGND'].map((name, i) => ({ netNames: new Set([name]),
      segments: [{ startX: i * 30, startY: 0, endX: i * 30 + 10, endY: 0 }] }));
    solvePageSchematicNets(1, wires, [], [], { bridges: [[{ x: 10, y: 0 }, { x, y: 0 }]], hints: registry.mergeHints });
    for (const c of s.components) registry.add(c.pins[0], c.uniqueId, c.designator, 'P1');
    s.nets = registry.finish();
    return findings(s, 'SYNC-SCH-PCB-NETLIST');
  }
  const mixed = check(30);
  assert.match(mixed.find(f => f.conclusion === 'FAIL')!.evidence, /3V3/);
  assert.match(mixed.find(f => f.conclusion === 'RISK')!.evidence, /SNA/);
  s.pcbPads.pop();
  assert.deepEqual(check(30).map(f => f.conclusion), ['RISK']);
  assert.deepEqual(check(20).map(f => f.conclusion), ['FAIL']);
});

test('isolated excluded resistor does not hide a populated isolated part', () => {
  const s = board(part('R1', { A: '', B: '' }, '10k'), part('U2', { IN: '', OUT: '' }), part('J1', { A: 'GND' }));
  s.components[0].addIntoBom = false;
  const rows = findings(s, 'ELEC-ISOLATED-COMPONENT');
  assert.deepEqual(rows.find(f => f.conclusion === 'FAIL')?.designators, ['U2']);
  assert.deepEqual(rows.find(f => f.conclusion === 'RISK')?.designators, ['R1']);
});

test('unknown 5V UART levels require review without weakening higher voltage faults', () => {
  for (const rail of ['5V', '12V']) {
    const s = board(part('U3', { VDD: '3V3', VSS: 'GND', PA3: 'UART1_RX' }, 'GD32F303CCT6'),
      part('U2', { VCC: rail, GND: 'GND', TXD: 'UART1_RX' }, 'CH340N'));
    assert.equal(findings(s, 'ELEC-CROSS-VOLTAGE-DOMAIN').find(f => f.nets.includes('UART1_RX'))?.conclusion,
      rail === '5V' ? 'RISK' : 'FAIL');
  }
});

test('thin positive annulus differs from no annulus and from a compliant ring', () => {
  const s = board(part('U1', { A: 'GND' }));
  for (const diameterMil of [12, 19.685, 21]) {
    s.pcbRouting = { hasRouting: true, totalTraceSegments: 0, totalVias: 1, netTraces: [], upchargeVias: [],
      extremeVias: [], annularRingVias: [{ net: 'GND', holeDiameterMil: 12.0078, diameterMil }] };
    assert.equal(findings(s, 'PCB-VIA-ANNULAR-RING-SMALL')[0]?.conclusion,
      diameterMil === 12 ? 'FAIL' : diameterMil === 21 ? undefined : 'RISK');
  }
});
