// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePotentialFromNetName, parseSupplyRange, parseSupplySpec, runDeterministicAudit } from '../src/analyzer/rules.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

test('parseSupplySpec distinguishes operatingRange, discreteRails, absoluteMaximum, and unknown', () => {
  assert.deepEqual(parseSupplySpec('2V~3.6V'), {
    kind: 'operatingRange',
    min: 2,
    max: 3.6,
    source: 'component_attribute',
  });
  assert.deepEqual(parseSupplySpec('3.3V；5V'), {
    kind: 'discreteRails',
    values: [3.3, 5],
    source: 'component_attribute',
  });
  // D-02: Single raw voltage without semantic qualifier must be unknown (never infer 0..max)
  assert.deepEqual(parseSupplySpec('15V'), { kind: 'unknown', raw: '15V' });
  // D-03: Explicit Abs Max qualifier parses as absoluteMaximum, distinct from operatingRange
  assert.deepEqual(parseSupplySpec('Abs Max 18V'), {
    kind: 'absoluteMaximum',
    max: 18,
    source: 'component_attribute',
  });
  assert.deepEqual(parseSupplySpec('TBD'), { kind: 'unknown', raw: 'TBD' });
  assert.deepEqual(parseSupplyRange('2V~3.6V'), { min: 2, max: 3.6 });
  assert.equal(parseSupplyRange('15V'), null);
  assert.equal(parseSupplyRange('3.3V；5V'), null);

  // Negative rails & GND potential parsing
  assert.equal(parsePotentialFromNetName('GND'), 0);
  assert.equal(parsePotentialFromNetName('-12V'), -12);
});

test('rules: discrete rail rejects intermediate voltage and capacitor derating uses differential voltage', () => {
  const snap: ProjectSnapshot = {
    projectName: 'Electrical_Edge_Cases',
    capturedAt: '2026-12-05T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_disc',
        designator: 'U1',
        partNumber: 'DUAL_RAIL_IC',
        displayName: 'DUAL_RAIL_IC',
        supplyVoltage: '3.3V；5V',
        pins: [
          { number: '1', name: 'VCC', net: '4V2' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'c_diff_ok',
        designator: 'C1',
        partNumber: 'CL10A106KP8NNNC',
        displayName: '10uF 16V',
        ratedVoltage: '16V',
        pins: [
          { number: '1', name: '1', net: '12V' },
          { number: '2', name: '2', net: '5V' }, // 12 - 5 = 7V -> 16V >= 10.5V (PASS)
        ],
      },
      {
        uniqueId: 'c_diff_fail',
        designator: 'C2',
        partNumber: 'CL10A106KP8NNNC',
        displayName: '10uF 25V',
        ratedVoltage: '25V',
        pins: [
          { number: '1', name: '1', net: '12V' },
          { number: '2', name: '2', net: '-12V' }, // 12 - (-12) = 24V -> 25V < 36V (FAIL)
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };

  const findings = runDeterministicAudit(snap);
  assert.ok(
    findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.designators.includes('U1')),
    '4.2V must be rejected for discrete 3.3V/5V rail spec',
  );
  assert.ok(
    !findings.some((f) => f.ruleId === 'DERATE-CAP-VOLTAGE' && f.designators.includes('C1')),
    '16V cap across 12V and 5V (7V diff) should pass 1.5x derating',
  );
  assert.ok(
    findings.some((f) => f.ruleId === 'DERATE-CAP-VOLTAGE' && f.designators.includes('C2')),
    '25V cap across 12V and -12V (24V diff) must fail 1.5x derating',
  );
});

test('cross-datasheet engine flags TP4056 PROG, CH340C V3, STM32 BOOT0, and AMS1117 high-dropout thermal risk', () => {
  const snap: ProjectSnapshot = {
    projectName: 'Datasheet_Check_Board',
    capturedAt: '2026-12-04T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_tp',
        designator: 'U1',
        partNumber: 'TP4056-42-ESOP8',
        displayName: 'TP4056',
        lcscId: 'C16581',
        datasheetUrl: 'https://item.szlcsc.com/datasheet/TP4056-42-ESOP8/17264.html',
        pins: [
          { number: '2', name: 'PROG', net: '' },
          { number: '3', name: 'GND', net: 'GND' },
          { number: '4', name: 'VCC', net: 'VBUS' },
        ],
      },
      {
        uniqueId: 'u_ch',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        lcscId: 'C84681',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '4', name: 'V3', net: '' },
          { number: '16', name: 'VCC', net: '5V' },
        ],
      },
      {
        uniqueId: 'u_stm',
        designator: 'U3',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103',
        lcscId: 'C8734',
        pins: [
          { number: '23', name: 'VSS', net: 'GND' },
          { number: '24', name: 'VDD', net: '3V3' },
          { number: '44', name: 'BOOT0', net: '' },
        ],
      },
      {
        uniqueId: 'u_ldo',
        designator: 'U4',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3',
        lcscId: 'C6186',
        supplyVoltage: '15V',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '3', name: 'VIN', net: '12V' },
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };

  const findings = runDeterministicAudit(snap);
  const ids = findings.map((f) => f.ruleId);
  assert.ok(ids.includes('DS-TP4056-PROG-OPEN'));
  assert.ok(ids.includes('DS-CH340-V3-DECOUPLE'));
  assert.ok(ids.includes('DS-STM32-BOOT0-FLOAT'));
  assert.ok(ids.includes('DS-LDO-THERMAL-DISSIPATION'));

  const md = renderScanMarkdown({
    tool: 'OhmWatch',
    version: '0.5.0',
    mode: 'eprj3-readonly-stage',
    project: {
      name: snap.projectName,
      capturedAt: snap.capturedAt,
      netlistSource: snap.netlistSource,
      formatValidationProblems: 0,
      componentCount: 4,
      netCount: 0,
      schDrcPassed: true,
      schDrcItemCount: 0,
      pcbDrcState: 'empty',
      pcbDrcCount: 0,
    },
    semanticModel: null,
    summary: {
      total: findings.length,
      deterministicCount: findings.length,
      semanticCount: 0,
      critical: 0,
      high: 3,
      medium: 1,
      low: 0,
      autoFixable: 0,
    },
    findings,
  });
  assert.match(md, /查看立创\/官方 Datasheet/);
  assert.match(md, /DS-LDO-THERMAL-DISSIPATION/);
});

test('MCP server handles initialize, tools/list, notifications, and unknown method cleanly', async () => {
  const initResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, '0.5.0');
  assert.equal((initResp?.result as { serverInfo: { name: string } }).serverInfo.name, 'ohmwatch');

  const notifResp = await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, '0.5.0');
  assert.equal(notifResp, null);

  const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, '0.5.0');
  const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      'ohmwatch_doctor',
      'ohmwatch_scan',
      'ohmwatch_explain',
      'ohmwatch_plan_fix',
      'ohmwatch_get_plan',
      'ohmwatch_verify',
      'ohmwatch_validate_findings',
      'ohmwatch_design_brief',
      'ohmwatch_report',
      'ohmwatch_query_circuit',
      'ohmwatch_compute_math',
      'ohmwatch_datasheet_gaps',
      'ohmwatch_validate_datasheet_draft',
      'ohmwatch_policy_tool',
      'ohmwatch_verify_candidates',
      'ohmwatch_locate',
      'ohmwatch_investigation_brief',
      'ohmwatch_export_visual',
      'ohmwatch_diff_revisions',
      'ohmwatch_bom_costdown',
      'ohmwatch_whatif_preview',
      'ohmwatch_bringup_plan',
      'ohmwatch_fab_readiness_summary',
      'ohmwatch_build_diagnostic_brief',
      'ohmwatch_focus_desktop_target',
    ],
  );

  const unknownResp = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'nonexistent' }, '0.5.0');
  assert.equal((unknownResp?.error as { code: number }).code, -32601);
});

test('Review Round 3 probes P1-27, P1-28, P1-29, P3-34: wrong-net pin checks, EP tied to 5V, multi-power pin max rail, and module exclusion', () => {
  const snap: ProjectSnapshot = {
    projectName: 'Datasheet_WrongNet_Probes',
    capturedAt: '2026-12-05T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      // TP4056 with PROG tied to 5V and EP shorted to 5V
      {
        uniqueId: 'tp_bad',
        designator: 'U1',
        partNumber: 'TP4056-42-ESOP8',
        displayName: 'TP4056',
        pins: [
          { number: '2', name: 'PROG', net: '5V' },
          { number: '3', name: 'GND', net: 'GND' },
          { number: '4', name: 'VCC', net: 'VBUS' },
          { number: '9', name: 'EP', net: '5V' },
        ],
      },
      // NE555 with RESET permanently tied to GND
      {
        uniqueId: 'ne_bad',
        designator: 'U2',
        partNumber: 'NE555P',
        displayName: 'NE555P',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '4', name: 'RESET', net: 'GND' },
          { number: '8', name: 'VCC', net: '5V' },
        ],
      },
      // CH340 with VDD(3V3) BEFORE VCC(5V) and V3 wrongly tied to 5V (tests both P1-27 & P1-29)
      {
        uniqueId: 'ch_bad',
        designator: 'U3',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VDD', net: '3V3' },
          { number: '4', name: 'V3', net: '5V' },
          { number: '16', name: 'VCC', net: '5V' },
        ],
      },
      // P3-34: Assembled breakout module should NOT trigger bare-IC PROG floating rule
      {
        uniqueId: 'tp_mod',
        designator: 'M1',
        partNumber: 'TP4056-MODULE',
        displayName: 'TP4056 Charger Module',
        pins: [
          { number: '1', name: 'PROG', net: '' },
          { number: '2', name: 'VCC', net: '5V' },
          { number: '3', name: 'GND', net: 'GND' },
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };

  const findings = runDeterministicAudit(snap);
  const ids = findings.map((f) => f.ruleId);
  assert.ok(ids.includes('DS-TP4056-PROG-WRONG-NET'), 'P1-27: PROG tied to 5V must be caught');
  assert.ok(ids.includes('DS-EP-WRONG-NET'), 'P1-28: TP4056 EP tied to 5V must be caught');
  assert.ok(ids.includes('DS-NE555-RESET-TIED-GND'), 'P1-27: NE555 RESET tied to GND must be caught');
  assert.ok(ids.includes('DS-CH340-V3-WRONG-NET'), 'P1-27 & P1-29: CH340 V3 tied to 5V with VDD(3V3) before VCC(5V) must be caught');
  assert.ok(
    !findings.some((f) => f.ruleId === 'DS-TP4056-PROG-OPEN' && f.designators.includes('M1')),
    'P3-34: TP4056-MODULE must not match bare TP4056 IC profile',
  );
});
