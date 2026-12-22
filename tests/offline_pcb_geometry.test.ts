// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildPowerOnSimulation } from '../src/analyzer/powerOnSimulator.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { collectOfflineSnapshotFromProject, parsePcbRecordStream, tessellateEasyEdaPath } from '../src/collector/offlineEdaParser.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';

test('parsePcbRecordStream extracts exact outline, rotations, pads, PAD_NET, and silkscreen on real Rev1/Rev2', () => {
  const rev2Text = readFileSync('showcase/stm32f103-minidev/rev2/pcb/pcb1.epcb2', 'utf8');
  const pcb = parsePcbRecordStream(rev2Text);

  assert.deepEqual(pcb.boardOutlineMil, { minX: 0, minY: 0, maxX: 2165, maxY: 1420 });
  assert.equal(pcb.outlinePaths.length, 1);
  assert.equal(pcb.outlinePaths[0]?.kind, 'rect');
  if (pcb.outlinePaths[0]?.kind === 'rect') {
    assert.equal(pcb.outlinePaths[0].cornerRadiusMil, 80);
  }

  const j2 = pcb.components.find((c) => c.designator === 'J2');
  const usb1 = pcb.components.find((c) => c.designator === 'USB1');
  assert.equal(j2?.rotationDeg, 90);
  assert.equal(usb1?.rotationDeg, 270);

  assert.equal(pcb.pads.filter((p) => p.designator === 'U1').length, 48);
  assert.equal(pcb.pads.filter((p) => p.designator === 'U2').length, 16);
  assert.equal(pcb.pads.filter((p) => p.isMountingHole).length, 4);
  assert.ok(pcb.silkscreenPaths.length >= 200);

  // Every net-assigned pad in Rev2 should align precisely with a real copper trace endpoint (< 4 mil)
  let matched = 0;
  let total = 0;
  for (const pad of pcb.pads.filter((p) => p.net && !p.isMountingHole)) {
    total++;
    const hit = pcb.traceSegments.some(
      (t) => t.net === pad.net && (Math.hypot(t.x1Mil - pad.xMil, t.y1Mil - pad.yMil) < 4 || Math.hypot(t.x2Mil - pad.xMil, t.y2Mil - pad.yMil) < 4),
    );
    if (hit) matched++;
  }
  assert.equal(matched, total);
  assert.ok(total >= 100);
});

test('tessellateEasyEdaPath handles circular PCB, L-shape polygon, and ARC chords', () => {
  const circle = tessellateEasyEdaPath(['CIRCLE', 1000, 1000, 800], 8);
  assert.deepEqual(circle, { kind: 'circle', cxMil: 1000, cyMil: 1000, radiusMil: 800, widthMil: 8 });

  const polyArc = tessellateEasyEdaPath([0, 0, 'L', 1000, 0, 'ARC', 90, 1000, 1000, 'L', 0, 1000, 'L', 0, 0], 8);
  assert.equal(polyArc?.kind, 'polyline');
  if (polyArc?.kind === 'polyline') {
    assert.equal(polyArc.closed, true);
    assert.ok(polyArc.points.length >= 8);
  }
});

test('Bottom layer mirrors local Y before rotation, matching native asymmetric pad coordinates', () => {
  const synthetic = [
    JSON.stringify({ type: 'DOCHEAD', id: 'd1' }) + '||' + JSON.stringify({ docType: 'FOOTPRINT', uuid: 'fp_asym' }),
    JSON.stringify({ type: 'ATTR', id: 'a1' }) + '||' + JSON.stringify({ key: 'Name', value: 'ASYM-2P' }),
    JSON.stringify({ type: 'PAD', id: 'p1' }) + '||' + JSON.stringify({ num: '1', layerId: 1, centerX: 50, centerY: 0, padAngle: 0, defaultPad: { padType: 'RECT', width: 20, height: 20 } }),
    JSON.stringify({ type: 'PAD', id: 'p2' }) + '||' + JSON.stringify({ num: '2', layerId: 1, centerX: 43.307, centerY: -0.005, padAngle: 90, defaultPad: { padType: 'RECT', width: 23.622, height: 39.37 } }),
    JSON.stringify({ type: 'DOCHEAD', id: 'd2' }) + '||' + JSON.stringify({ docType: 'PCB', uuid: 'pcb1' }),
    JSON.stringify({ type: 'COMPONENT', id: 'c2' }) + '||' + JSON.stringify({ designator: 'U4', footprint: 'fp_asym', layerId: 2, x: 641.7323, y: 1460.6299, angle: 180 }),
    JSON.stringify({ type: 'COMPONENT', id: 'c1' }) + '||' + JSON.stringify({ layerId: 2, x: 500, y: 500, angle: 90 }),
    JSON.stringify({ type: 'ATTR', id: 'a2' }) + '||' + JSON.stringify({ parentId: 'c1', key: 'Designator', value: 'R99' }),
    JSON.stringify({ type: 'ATTR', id: 'a3' }) + '||' + JSON.stringify({ parentId: 'c1', key: 'Footprint', value: 'fp_asym' }),
  ].join('\n');

  const pcb = parsePcbRecordStream(synthetic);
  const pad = pcb.pads.find((p) => p.designator === 'R99');
  assert.ok(pad);
  assert.equal(pad.layer, 2); // Flipped from top layer 1 to bottom layer 2
  // Local (50, 0) rotated +90 deg lands on the positive Y side.
  assert.ok(Math.abs(pad.xMil - 500) < 0.01);
  assert.ok(Math.abs(pad.yMil - 550) < 0.01);
  // Native getAll() returns (598.4, 1460.6) mil for the bottom SOT-23-5 pin 2.
  const pin = pcb.pads.find(p => p.designator === 'U4' && p.pinNumber === '2')!;
  assert.ok(Math.hypot(pin.xMil - 598.4, pin.yMil - 1460.6) < 0.1);
  assert.equal(pin.rotationDeg, 90);
  const second = pcb.pads.find(p => p.designator === 'R99' && p.pinNumber === '2')!;
  assert.ok(Math.abs(second.xMil - 499.995) < 1e-6);
});

test('Power-On simulator supports DC-DC efficiency, MOSFET conduction, manual power override, and large-board header folding', () => {
  const headers = Array.from({ length: 7 }, (_, i) => ({
    uniqueId: `h${i}`,
    designator: `J${i + 1}`,
    partNumber: 'PZ254V-11-04P',
    displayName: 'Header 4P',
    pins: [
      { number: '1', name: '1', net: '3V3' },
      { number: '2', name: '2', net: 'GND' },
    ],
  }));

  const snapshot: ProjectSnapshot = {
    projectName: 'complex-board',
    capturedAt: '2026-12-14T00:00:00.000Z',
    netlistSource: 'epro2_schema',
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        footprint: 'LQFP-48',
        pins: [{ number: '24', name: 'VDD', net: '3V3' }, { number: '23', name: 'VSS', net: 'GND' }],
      },
      {
        uniqueId: 'u2',
        designator: 'U2',
        partNumber: 'TPS5450DDAR',
        displayName: 'TPS5450',
        footprint: 'SOIC-8',
        pins: [
          { number: '7', name: 'VIN', net: '12V' },
          { number: '8', name: 'PH', net: '3V3' },
          { number: '6', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'q1',
        designator: 'Q1',
        partNumber: 'AO3400A',
        displayName: 'AO3400A',
        footprint: 'SOT-23',
        pins: [{ number: '1', name: 'G', net: '3V3' }, { number: '2', name: 'S', net: 'GND' }, { number: '3', name: 'D', net: '12V' }],
      },
      ...headers,
    ],
    nets: [
      { name: '12V', pins: [{ uniqueId: 'u2', designator: 'U2', pinNumber: '7', pinName: 'VIN' }] },
      { name: '3V3', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '24', pinName: 'VDD' }, { uniqueId: 'u2', designator: 'U2', pinNumber: '8', pinName: 'PH' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '23', pinName: 'VSS' }] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'skipped',
    pcbDrcItems: [],
  };

  const sim = buildPowerOnSimulation(snapshot, [], BUILTIN_DATASHEET_PROFILES, undefined, {
    ambientTempC: 25,
    loadScale: 1,
    componentPowerOverridesW: { U1: { powerW: 0.65 } },
  });

  const u1 = sim.nodes.find((n) => n.designator === 'U1');
  const u2 = sim.nodes.find((n) => n.designator === 'U2');
  const q1 = sim.nodes.find((n) => n.designator === 'Q1');
  assert.equal(u1?.thermal?.model, 'manual_override');
  assert.ok((u1?.thermal?.tjC ?? 0) > 55);
  assert.equal(u2?.thermal?.model, 'dcdc_efficiency');
  assert.equal(q1?.thermal?.model, 'mosfet_conduction');
  // 7 healthy headers on 3V3 should be folded into rail.healthyHeaderGroup
  assert.equal(sim.rails.find((r) => r.net === '3V3')?.healthyHeaderGroup?.count, 7);
  assert.equal(sim.nodes.filter((n) => n.category === 'header').length, 0);
});

test('Real Rev1 and Rev2 snapshots expose epcb2_exact geometrySource in PowerOnSimulationModel', () => {
  const rev1 = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/rev1');
  const r1Audit = runDeterministicAuditWithCoverage(rev1, {});
  const r1Sim = buildPowerOnSimulation(rev1, r1Audit.findings, BUILTIN_DATASHEET_PROFILES);
  assert.equal(r1Sim.pcbGeometry?.geometrySource, 'epcb2_exact');
  assert.ok((r1Sim.pcbGeometry?.pads?.length ?? 0) >= 100);
  assert.ok((r1Sim.pcbGeometry?.silkscreenPaths?.length ?? 0) >= 200);

  const rev2 = collectOfflineSnapshotFromProject('showcase/stm32f103-minidev/rev2');
  const r2Audit = runDeterministicAuditWithCoverage(rev2, {});
  const r2Sim = buildPowerOnSimulation(rev2, r2Audit.findings, BUILTIN_DATASHEET_PROFILES);
  assert.equal(r2Sim.pcbGeometry?.geometrySource, 'epcb2_exact');
  assert.equal(r2Sim.events.length, 0);
  assert.equal(r2Sim.boardSummary.overallVerdict, 'NOMINAL');
});
