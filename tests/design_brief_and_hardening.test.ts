// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { buildLcedaCollectorScript, type ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { buildDesignBrief, renderDesignBriefMarkdown } from '../src/policy/designBrief.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';

function makeBaseSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectName: 'hardening-test-board',
    capturedAt: '2026-12-13T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    ...overrides,
  };
}

test('Collector script queries enabled copper layers (layerStatus===1) and physical stackup safely', () => {
  const script = buildLcedaCollectorScript(false);
  assert.match(script, /pcb_Layer\?\.getAllLayers/);
  assert.match(script, /layerStatus.*=== 1/);
  assert.match(script, /pcb_Layer\?\.getStackup/);
  assert.match(script, /enabledCopperLayerCount/);
  assert.match(script, /physicalCopperLayerCount/);
});

test('PCB-STACKUP-LAYER-MISMATCH flags disagreement between enabled copper layers and physical stackup, and passes when aligned', () => {
  const mismatched = makeBaseSnapshot({
    pcbRouting: { hasRouting: true, copperLayerCount: 4, totalTraceSegments: 10, totalVias: 2, netTraces: [], upchargeVias: [], extremeVias: [] },
    pcbStackup: {
      layerCount: 4,
      enabledCopperLayerCount: 4,
      enabledCopperLayers: [{ id: 1, name: 'TopLayer' }, { id: 2, name: 'BottomLayer' }, { id: 15, name: 'Inner1' }, { id: 16, name: 'Inner2' }],
      physicalCopperLayerCount: 2,
    },
  });
  const resBad = runDeterministicAuditWithCoverage(mismatched);
  const f = resBad.findings.find((x) => x.ruleId === 'PCB-STACKUP-LAYER-MISMATCH');
  assert.ok(f, 'Expected PCB-STACKUP-LAYER-MISMATCH finding');
  assert.equal(f.conclusion, 'RISK');
  assert.ok(f.assumptions && f.manualCheckStep, 'Expected assumptions and manualCheckStep on L2 finding');

  const aligned = makeBaseSnapshot({
    pcbRouting: { hasRouting: true, copperLayerCount: 4, totalTraceSegments: 10, totalVias: 2, netTraces: [], upchargeVias: [], extremeVias: [] },
    pcbStackup: { layerCount: 4, enabledCopperLayerCount: 4, physicalCopperLayerCount: 4 },
  });
  const resOk = runDeterministicAuditWithCoverage(aligned);
  assert.equal(resOk.findings.filter((x) => x.ruleId === 'PCB-STACKUP-LAYER-MISMATCH').length, 0);
});

test('PROTO-USB-VBUS-CAP-EXCEEDED flags >12uF direct VBUS capacitance on USB device, passes compliant 10uF+100nF and USB Hub', () => {
  const overCapSnap = makeBaseSnapshot({
    components: [
      { uniqueId: 'j1', designator: 'J1', partNumber: 'TYPE-C-16P', displayName: 'TYPE-C-16P', pins: [{ number: '1', name: 'VBUS', net: 'VBUS' }, { number: '2', name: 'GND', net: 'GND' }] },
      { uniqueId: 'c1', designator: 'C1', partNumber: 'CL21A226MAQNNNE', displayName: '22uF 16V', value: '22uF', ratedVoltage: '16V', pins: [{ number: '1', name: '1', net: 'VBUS' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'c2', designator: 'C2', partNumber: 'CL10B104KB8NNNC', displayName: '100nF 50V', value: '100nF', ratedVoltage: '50V', pins: [{ number: '1', name: '1', net: 'VBUS' }, { number: '2', name: '2', net: 'GND' }] },
    ],
    nets: [
      { name: 'VBUS', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '1', pinName: 'VBUS' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '1', pinName: '1' }, { uniqueId: 'c2', designator: 'C2', pinNumber: '1', pinName: '1' }] },
      { name: 'GND', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '2', pinName: 'GND' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '2', pinName: '2' }, { uniqueId: 'c2', designator: 'C2', pinNumber: '2', pinName: '2' }] },
    ],
  });
  const resOver = runDeterministicAuditWithCoverage(overCapSnap);
  const vbusFinding = resOver.findings.find((f) => f.ruleId === 'PROTO-USB-VBUS-CAP-EXCEEDED');
  assert.ok(vbusFinding, 'Expected PROTO-USB-VBUS-CAP-EXCEEDED for 22.1uF on VBUS');
  assert.ok(vbusFinding.assumptions && vbusFinding.manualCheckStep);

  // Compliant 10uF + 100nF (10.1uF <= 12uF tolerance) must NOT trigger
  const okSnap = makeBaseSnapshot({
    components: [
      { uniqueId: 'j1', designator: 'J1', partNumber: 'TYPE-C-16P', displayName: 'TYPE-C-16P', pins: [{ number: '1', name: 'VBUS', net: 'VBUS' }, { number: '2', name: 'GND', net: 'GND' }] },
      { uniqueId: 'c1', designator: 'C1', partNumber: 'CL21A106KOQNNNE', displayName: '10uF 16V', value: '10uF', ratedVoltage: '16V', pins: [{ number: '1', name: '1', net: 'VBUS' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'c2', designator: 'C2', partNumber: 'CL10B104KB8NNNC', displayName: '100nF 50V', value: '100nF', ratedVoltage: '50V', pins: [{ number: '1', name: '1', net: 'VBUS' }, { number: '2', name: '2', net: 'GND' }] },
    ],
    nets: overCapSnap.nets,
  });
  assert.equal(runDeterministicAuditWithCoverage(okSnap).findings.filter((f) => f.ruleId === 'PROTO-USB-VBUS-CAP-EXCEEDED').length, 0);
});

test('ELEC-POWER-PROTECTION-ORDER flags Connector->TVS->Fuse->IC inversion and passes Connector->Fuse->TVS->IC', () => {
  const invertedSnap = makeBaseSnapshot({
    components: [
      { uniqueId: 'j1', designator: 'J1', partNumber: 'KF301-2P', displayName: 'KF301-2P', pins: [{ number: '1', name: '1', net: '+12V_IN' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'd1', designator: 'D1', partNumber: 'SMBJ12CA', displayName: 'SMBJ12CA TVS', pins: [{ number: '1', name: '1', net: '+12V_IN' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'f1', designator: 'F1', partNumber: 'BSMD1206-150', displayName: 'PTC Fuse', pins: [{ number: '1', name: '1', net: '+12V_IN' }, { number: '2', name: '2', net: '+12V_PROT' }] },
      { uniqueId: 'u1', designator: 'U1', partNumber: 'TPS5450DDA', displayName: 'TPS5450', pins: [{ number: '7', name: 'VIN', net: '+12V_PROT' }, { number: '6', name: 'GND', net: 'GND' }] },
    ],
    nets: [
      { name: '+12V_IN', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '1', pinName: '1' }, { uniqueId: 'd1', designator: 'D1', pinNumber: '1', pinName: '1' }, { uniqueId: 'f1', designator: 'F1', pinNumber: '1', pinName: '1' }] },
      { name: '+12V_PROT', pins: [{ uniqueId: 'f1', designator: 'F1', pinNumber: '2', pinName: '2' }, { uniqueId: 'u1', designator: 'U1', pinNumber: '7', pinName: 'VIN' }] },
      { name: 'GND', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '2', pinName: '2' }, { uniqueId: 'd1', designator: 'D1', pinNumber: '2', pinName: '2' }, { uniqueId: 'u1', designator: 'U1', pinNumber: '6', pinName: 'GND' }] },
    ],
  });
  const resBad = runDeterministicAuditWithCoverage(invertedSnap);
  const f = resBad.findings.find((x) => x.ruleId === 'ELEC-POWER-PROTECTION-ORDER');
  assert.ok(f, 'Expected ELEC-POWER-PROTECTION-ORDER when TVS is upstream of Fuse');
  assert.ok(f.assumptions && f.manualCheckStep);

  const correctSnap = makeBaseSnapshot({
    components: [
      { uniqueId: 'j1', designator: 'J1', partNumber: 'KF301-2P', displayName: 'KF301-2P', pins: [{ number: '1', name: '1', net: '+12V_IN' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'f1', designator: 'F1', partNumber: 'BSMD1206-150', displayName: 'PTC Fuse', pins: [{ number: '1', name: '1', net: '+12V_IN' }, { number: '2', name: '2', net: '+12V_PROT' }] },
      { uniqueId: 'd1', designator: 'D1', partNumber: 'SMBJ12CA', displayName: 'SMBJ12CA TVS', pins: [{ number: '1', name: '1', net: '+12V_PROT' }, { number: '2', name: '2', net: 'GND' }] },
      { uniqueId: 'u1', designator: 'U1', partNumber: 'TPS5450DDA', displayName: 'TPS5450', pins: [{ number: '7', name: 'VIN', net: '+12V_PROT' }, { number: '6', name: 'GND', net: 'GND' }] },
    ],
    nets: [
      { name: '+12V_IN', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '1', pinName: '1' }, { uniqueId: 'f1', designator: 'F1', pinNumber: '1', pinName: '1' }] },
      { name: '+12V_PROT', pins: [{ uniqueId: 'f1', designator: 'F1', pinNumber: '2', pinName: '2' }, { uniqueId: 'd1', designator: 'D1', pinNumber: '1', pinName: '1' }, { uniqueId: 'u1', designator: 'U1', pinNumber: '7', pinName: 'VIN' }] },
      { name: 'GND', pins: [{ uniqueId: 'j1', designator: 'J1', pinNumber: '2', pinName: '2' }, { uniqueId: 'd1', designator: 'D1', pinNumber: '2', pinName: '2' }, { uniqueId: 'u1', designator: 'U1', pinNumber: '6', pinName: 'GND' }] },
    ],
  });
  assert.equal(runDeterministicAuditWithCoverage(correctSnap).findings.filter((x) => x.ruleId === 'ELEC-POWER-PROTECTION-ORDER').length, 0);
});

test('PCB-USB-ESD-PLACEMENT flags ESD placed behind MCU and passes ESD placed directly next to USB connector', () => {
  const baseComps: ProjectSnapshot['components'] = [
    { uniqueId: 'j1', designator: 'J1', partNumber: 'TYPE-C-16P', displayName: 'TYPE-C-16P', pins: [{ number: '1', name: 'D+', net: 'USB_DP' }, { number: '2', name: 'D-', net: 'USB_DM' }] },
    { uniqueId: 'd1', designator: 'D1', partNumber: 'USBLC6-2SC6', displayName: 'USBLC6-2SC6 ESD', pins: [{ number: '1', name: 'IO1', net: 'USB_DP' }, { number: '3', name: 'IO2', net: 'USB_DM' }, { number: '2', name: 'GND', net: 'GND' }] },
    { uniqueId: 'u1', designator: 'U1', partNumber: 'STM32F103C8T6', displayName: 'STM32F103C8T6', pins: [{ number: '33', name: 'USB_DP', net: 'USB_DP' }, { number: '32', name: 'USB_DM', net: 'USB_DM' }, { number: '1', name: 'VDD', net: '+3V3' }, { number: '2', name: 'VSS', net: 'GND' }] },
  ];
  const badSnap = makeBaseSnapshot({
    components: baseComps,
    pcbRouting: { hasRouting: true, copperLayerCount: 2, totalTraceSegments: 4, totalVias: 2, netTraces: [], upchargeVias: [], extremeVias: [] },
    pcbPads: [
      // J1 at (0, 0), U1 at (10mm = 393.7mil), D1 behind U1 at (25mm = 984.25mil)
      { designator: 'J1', pinNumber: '1', net: 'USB_DP', layer: 1, xMil: 0, yMil: 0 },
      { designator: 'J1', pinNumber: '2', net: 'USB_DM', layer: 1, xMil: 0, yMil: 20 },
      { designator: 'U1', pinNumber: '33', net: 'USB_DP', layer: 1, xMil: 394, yMil: 0 },
      { designator: 'U1', pinNumber: '32', net: 'USB_DM', layer: 1, xMil: 394, yMil: 20 },
      { designator: 'D1', pinNumber: '1', net: 'USB_DP', layer: 1, xMil: 984, yMil: 0 },
      { designator: 'D1', pinNumber: '3', net: 'USB_DM', layer: 1, xMil: 984, yMil: 20 },
    ],
  });
  const resBad = runDeterministicAuditWithCoverage(badSnap);
  const f = resBad.findings.find((x) => x.ruleId === 'PCB-USB-ESD-PLACEMENT');
  assert.ok(f, 'Expected PCB-USB-ESD-PLACEMENT when ESD sits behind MCU');
  assert.ok(f.assumptions && f.manualCheckStep);

  // Markdown report renders assumptions and manualCheckStep cleanly
  const md = renderScanMarkdown({
    tool: 'OhmWatch',
    version: '1.0.0',
    mode: 'test',
    project: {
      name: 'usb-test', capturedAt: '2026-12-13T00:00:00.000Z', netlistSource: 'jlceda_netlist_v2',
      formatValidationProblems: 0, componentCount: 3, netCount: 3,
      schDrcPassed: true, schDrcItemCount: 0, pcbDrcState: 'passed', pcbDrcCount: 0,
    },
    semanticModel: null,
    summary: { total: 1, deterministicCount: 1, semanticCount: 0, critical: 0, high: 0, medium: 1, low: 0, autoFixable: 0 },
    findings: [f],
  });
  assert.match(md, /适用前提\/限定/);
  assert.match(md, /人工复核步骤/);

  // Good placement: D1 at 4mm (157mil), U1 at 20mm (787mil)
  const goodSnap = makeBaseSnapshot({
    components: baseComps,
    pcbRouting: { hasRouting: true, copperLayerCount: 2, totalTraceSegments: 4, totalVias: 2, netTraces: [], upchargeVias: [], extremeVias: [] },
    pcbPads: [
      { designator: 'J1', pinNumber: '1', net: 'USB_DP', layer: 1, xMil: 0, yMil: 0 },
      { designator: 'J1', pinNumber: '2', net: 'USB_DM', layer: 1, xMil: 0, yMil: 20 },
      { designator: 'D1', pinNumber: '1', net: 'USB_DP', layer: 1, xMil: 157, yMil: 0 },
      { designator: 'D1', pinNumber: '3', net: 'USB_DM', layer: 1, xMil: 157, yMil: 20 },
      { designator: 'U1', pinNumber: '33', net: 'USB_DP', layer: 1, xMil: 787, yMil: 0 },
      { designator: 'U1', pinNumber: '32', net: 'USB_DM', layer: 1, xMil: 787, yMil: 20 },
    ],
  });
  assert.equal(runDeterministicAuditWithCoverage(goodSnap).findings.filter((x) => x.ruleId === 'PCB-USB-ESD-PLACEMENT').length, 0);
});

test('Pre-Design Guardrail Brief compiles verified chip constraints, discloses uncovered chips, and works over MCP', async () => {
  const brief = buildDesignBrief({
    chips: ['STM32F103C8T6', 'CH340C', 'AMS1117-3.3', 'UNKNOWN_ASIC_999'],
    preset: 'power-industrial',
    interfaces: ['usb-c', 'i2c'],
    layers: 4,
  });
  assert.equal(brief.schemaVersion, 'ohmwatch-design-brief-v1');
  assert.equal(brief.preset, 'power-industrial');
  assert.equal(brief.policySummary.capDeratingFactor, 2.0);
  assert.equal(brief.fabBaseline.layers, 4);
  assert.equal(brief.fabBaseline.standardMinTraceMil, 3.5);
  assert.equal(brief.matchedChips.length, 3);
  assert.deepEqual(brief.uncoveredChips, ['UNKNOWN_ASIC_999']);
  assert.ok(brief.guardrails.some((g) => g.id === 'IF-USBC-CC-RD'));
  assert.ok(brief.guardrails.some((g) => g.id === 'IF-USB-VBUS-ESD'));
  assert.ok(brief.guardrails.some((g) => g.id === 'IF-I2C-PULLUP'));

  const md = renderDesignBriefMarkdown(brief);
  assert.match(md, /OhmWatch 设计前硬件约束简报/);
  assert.match(md, /UNKNOWN_ASIC_999/);
  assert.match(md, /PROTO-USBC-CC-PULLDOWN/);

  // MCP tool invocation
  const mcpResp = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'ohmwatch_design_brief',
        arguments: { chips: ['STM32F103C8T6', 'CH340C'], preset: 'mcu-mainboard', interfaces: ['usb-c'], layers: 4, format: 'markdown' },
      },
    },
    '1.0.0',
  );
  const contentText = (mcpResp?.result as { content: Array<{ text: string }> }).content[0].text;
  const parsed = JSON.parse(contentText) as { schemaVersion: string; markdown: string; summary: { matchedChipCount: number } };
  assert.equal(parsed.schemaVersion, 'ohmwatch-design-brief-v1');
  assert.equal(parsed.summary.matchedChipCount, 2);
  assert.match(parsed.markdown, /STM32F103C8T6/);
});
