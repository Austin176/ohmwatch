import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSupplyRange, runDeterministicAudit } from '../src/analyzer/rules.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';

test('parseSupplyRange handles range, multi-rail discrete list, and single max rating', () => {
  assert.deepEqual(parseSupplyRange('2V~3.6V'), { min: 2, max: 3.6 });
  assert.deepEqual(parseSupplyRange('3.3V；5V'), { min: 2.97, max: 5.5 });
  assert.deepEqual(parseSupplyRange('15V'), { min: 0, max: 15 });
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
    ['ohmwatch_doctor', 'ohmwatch_scan', 'ohmwatch_fix'],
  );

  const unknownResp = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'nonexistent' }, '0.5.0');
  assert.equal((unknownResp?.error as { code: number }).code, -32601);
});
