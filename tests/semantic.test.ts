import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJsonObject, runSemanticAudit, verifyAndNormalizeSemanticFindings } from '../src/analyzer/semanticAudit.ts';
import { runBenchmarkSuite } from '../src/bench/runner.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import type { LlmModelConfig, LlmTransport } from '../src/llm/provider.ts';

function sampleSnapshot(): ProjectSnapshot {
  return {
    projectName: 'Case1_555',
    capturedAt: '2026-12-04T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'gge1',
        designator: 'U1',
        partNumber: 'NE555P',
        displayName: 'NE555P',
        supplyVoltage: '4.5V~16V',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '4', name: 'RESET', net: '' },
          { number: '8', name: 'VCC', net: '3V3' },
        ],
      },
      {
        uniqueId: 'gge2',
        designator: 'U2',
        partNumber: 'TP4056-42-ESOP8',
        displayName: 'TP4056-42-ESOP8',
        supplyVoltage: '4V~8V',
        pins: [
          { number: '2', name: 'PROG', net: '' },
          { number: '3', name: 'GND', net: 'GND' },
          { number: '4', name: 'VCC', net: 'VBUS' },
          { number: '9', name: 'EP', net: '' },
        ],
      },
    ],
    nets: [
      { name: 'GND', pins: [{ uniqueId: 'gge1', designator: 'U1', pinNumber: '1', pinName: 'GND' }, { uniqueId: 'gge2', designator: 'U2', pinNumber: '3', pinName: 'GND' }] },
      { name: '3V3', pins: [{ uniqueId: 'gge1', designator: 'U1', pinNumber: '8', pinName: 'VCC' }] },
      { name: 'VBUS', pins: [{ uniqueId: 'gge2', designator: 'U2', pinNumber: '4', pinName: 'VCC' }] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: false,
    schDrcItems: [],
    pcbDrcState: 'notChecked',
    pcbDrcItems: [],
  };
}

test('semanticAudit: strips markdown fences and drops hallucinated component designators', async () => {
  const snap = sampleSnapshot();
  const fakeTransport: LlmTransport = async () => ({
    resolvedModel: 'test-model-v1',
    durationMs: 42,
    content: '```json\n' + JSON.stringify({
      findings: [
        {
          ruleId: 'AI-SEMANTIC-TP4056-PROG',
          category: 'electrical',
          severity: 'high',
          title: 'TP4056 PROG 引脚悬空未接设定电阻',
          designators: ['U2'],
          nets: ['U2.PROG'],
          evidence: 'U2 的 PROG(#2) 引脚悬空，未接 Rprog 电阻到 GND。',
          suggestion: '在 PROG 与 GND 之间连接 1.2kΩ~10kΩ 设定电阻。',
        },
        {
          ruleId: 'AI-HALLUCINATION',
          category: 'electrical',
          severity: 'critical',
          title: '虚构芯片 U99 过热',
          designators: ['U99'],
          nets: ['FAKE_NET'],
          evidence: '编造的不存在位号',
          suggestion: '应当被反幻觉过滤器丢弃',
        },
      ],
    }) + '\n```',
  });

  const cfg: LlmModelConfig = {
    id: 'mock-1',
    vendor: 'Mock',
    protocol: 'openai-compatible',
    model: 'mock-model',
    baseUrl: 'http://localhost',
  };

  const parsed = extractJsonObject('```json\n{"findings":[]}\n```') as { findings: unknown[] };
  assert.equal(parsed.findings.length, 0);

  const res = await runSemanticAudit(snap, [], cfg, fakeTransport);
  assert.equal(res.rawItemCount, 2);
  assert.equal(res.hallucinationDroppedCount, 1);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].designators[0], 'U2');

  const emptyCheck = verifyAndNormalizeSemanticFindings({ findings: [{ designators: ['U1'], title: '', evidence: '' }] }, snap);
  assert.equal(emptyCheck.hallucinationDroppedCount, 1);
});

test('benchmark runner: deduplicates same vendor and excludes mock vendors from official count', async () => {
  const snap = sampleSnapshot();
  const transport: LlmTransport = async (cfg) => ({
    resolvedModel: cfg.model,
    durationMs: 25,
    content: JSON.stringify({
      findings: [
        {
          ruleId: 'AI-SEMANTIC-PROG',
          category: 'electrical',
          severity: 'high',
          title: 'TP4056 PROG 悬空',
          designators: ['U2'],
          nets: ['U2.PROG'],
          evidence: 'PROG 悬空未接充电电流设定电阻',
          suggestion: '接 2kΩ 电阻到 GND',
        },
      ],
    }),
  });

  const report = await runBenchmarkSuite({
    toolVersion: '0.3.0',
    cases: [
      {
        caseId: 'case1',
        title: 'Synthetic Case',
        projectDir: 'synthetic',
        expectedDeterministicRules: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-IC-UNCONNECTED-POWER'],
        expectedSemanticChecks: [
          { id: 'SEM-TP4056-PROG', description: 'PROG check', designator: 'U2', keywords: ['prog'] },
        ],
      },
    ],
    models: [
      { id: 'ds-chat', vendor: 'DeepSeek', protocol: 'openai-compatible', model: 'deepseek-chat', baseUrl: 'http://x' },
      { id: 'ds-r1', vendor: 'DeepSeek', protocol: 'openai-compatible', model: 'deepseek-reasoner', baseUrl: 'http://x' },
      { id: 'mock-m', vendor: 'mock', protocol: 'openai-compatible', model: 'm1', baseUrl: 'http://x' },
    ],
    snapshotProvider: async () => snap,
    transport,
  });

  assert.equal(report.records.length, 3);
  assert.ok(report.records.every((r) => r.passed));
  // Two DeepSeek models count as 1 vendor; 'mock' is excluded
  assert.equal(report.passedVendorCount, 1);
  assert.deepEqual(report.passedVendors, ['DeepSeek']);
});
