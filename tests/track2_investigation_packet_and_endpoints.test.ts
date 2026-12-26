// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchMcpTool } from '../src/agent/toolRegistry.ts';
import { runDualEngineHardwareReview } from '../src/ai/dualEngineReview.ts';
import { HardwareAnalysisToolset } from '../src/ai/hardwareTools.ts';
import { buildInvestigationPacket } from '../src/ai/investigationPacket.ts';
import { buildCircuitContext } from '../src/analyzer/circuitContext.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { OpenAiCompatibleLlmProvider } from '../src/llm/providers/openaiCompatibleProvider.ts';
import type { LLMProvider } from '../src/llm/providerResponse.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { mapDualEngineFindingsForUi, resolveAdaptiveAiReviewBudget } from '../ui/server/aiReviewAdapter.ts';

function makeTrack2Snapshot(): ProjectSnapshot {
  return {
    capturedAt: '2026-12-16T00:00:00.000Z',
    projectName: 'Track2InvestigationFixture',
    projectUuid: 'proj-track2',
    boardName: 'MainBoard',
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: 'passed',
    pcbDrcItems: [],
    components: [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'TPS5430DDAR',
        displayName: 'TPS5430DDAR',
        lcscId: 'C9863',
        footprint: 'SOIC-8',
        pins: [
          { number: '7', name: 'VIN', net: '+12V' },
          { number: '6', name: 'GND', net: 'GND' },
          { number: '4', name: 'VSENSE', net: 'FB_5V' },
          { number: '8', name: 'PH', net: 'SW_5V' },
          { number: '1', name: 'BOOT', net: 'BOOT_5V' },
        ],
      },
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: '0603WAF1002T5E',
        displayName: '10kΩ',
        value: '10kΩ',
        pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: 'FB_5V' }],
      },
      {
        uniqueId: 'r4',
        designator: 'R4',
        partNumber: '={Value}',
        displayName: '={Value}',
        value: '10K',
        pins: [{ number: '1', name: '1', net: 'FB_5V' }, { number: '2', name: '2', net: 'GND' }],
      },
      {
        uniqueId: 'l1',
        designator: 'L1',
        partNumber: '10uH',
        displayName: '10uH',
        pins: [{ number: '1', name: '1', net: 'SW_5V' }, { number: '2', name: '2', net: '+5V' }],
      },
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: '100nF',
        displayName: '100nF 25V',
        value: '100nF',
        pins: [{ number: '1', name: '1', net: 'BOOT_5V' }, { number: '2', name: '2', net: 'SW_5V' }],
      },
      {
        uniqueId: 'u10',
        designator: 'U10',
        partNumber: 'H485EIDQ/TR',
        displayName: 'RS-485 Transceiver',
        lcscId: 'C2899999',
        footprint: 'DFN-8',
        pins: [
          { number: '8', name: 'VCC', net: 'VCC_UNK' },
          { number: '5', name: 'GND', net: 'GND' },
          { number: '6', name: 'A', net: 'BUS_A' },
          { number: '7', name: 'B', net: 'BUS_B' },
          { number: '9', name: 'EP', net: '' },
        ],
      },
    ],
    nets: [
      { name: '+12V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '7', pinName: 'VIN' }] },
      { name: '+5V', pins: [{ uniqueId: 'r1', designator: 'R1', pinNumber: '1', pinName: '1' }, { uniqueId: 'l1', designator: 'L1', pinNumber: '2', pinName: '2' }] },
      { name: 'FB_5V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '4', pinName: 'VSENSE' }, { uniqueId: 'r1', designator: 'R1', pinNumber: '2', pinName: '2' }, { uniqueId: 'r4', designator: 'R4', pinNumber: '1', pinName: '1' }] },
      { name: 'SW_5V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '8', pinName: 'PH' }, { uniqueId: 'l1', designator: 'L1', pinNumber: '1', pinName: '1' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '2', pinName: '2' }] },
      { name: 'BOOT_5V', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '1', pinName: 'BOOT' }, { uniqueId: 'c1', designator: 'C1', pinNumber: '1', pinName: '1' }] },
      { name: 'VCC_UNK', pins: [{ uniqueId: 'u10', designator: 'U10', pinNumber: '8', pinName: 'VCC' }] },
      { name: 'BUS_A', pins: [{ uniqueId: 'u10', designator: 'U10', pinNumber: '6', pinName: 'A' }] },
      { name: 'BUS_B', pins: [{ uniqueId: 'u10', designator: 'U10', pinNumber: '7', pinName: 'B' }] },
      { name: 'GND', pins: [{ uniqueId: 'u1', designator: 'U1', pinNumber: '6', pinName: 'GND' }, { uniqueId: 'r4', designator: 'R4', pinNumber: '2', pinName: '2' }, { uniqueId: 'u10', designator: 'U10', pinNumber: '5', pinName: 'GND' }] },
    ],
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
  };
}

test('Track 2: buildInvestigationPacket extracts feedback dividers, uncovered ICs, anomalies, and dual-language guided prompts', () => {
  const snap = makeTrack2Snapshot();
  const audit = runDeterministicAuditWithCoverage(snap, { stages: ['SCH'] });
  const cc = buildCircuitContext(snap, []);
  const packet = buildInvestigationPacket({
    snapshot: snap,
    circuitContext: cc,
    deterministicFindings: audit.findings,
    coverage: audit.coverage,
    scanId: 'scan_t2_01',
    projectPath: 'D:/boards/demo.epro2',
  });

  assert.equal(packet.schemaVersion, '1.0');
  assert.ok(packet.dividerAndThermalLeads.some((l) => l.designator === 'U1' && l.rTop?.ohms === 10000 && l.rBot?.ohms === 10000));
  assert.ok(packet.uncoveredIcLeads.some((ic) => ic.designator === 'U10' && ic.floatingCriticalPins.includes('EP(#9)')));
  assert.ok(packet.connectionAnomalies.some((a) => a.kind === 'template_part_number'));
  assert.ok(packet.unknownRailNets.includes('VCC_UNK'));
  assert.ok(packet.deterministicCrossReviewTargets.length > 0);
  assert.ok(packet.citedComponents.some((c) => c.designator === 'U10'));
  assert.ok(packet.recommendedToolCalls.some((t) => t.mcpTool === 'ohmwatch_verify_candidates'));
  assert.match(packet.guidedPrompt, /TPS5430DDAR/);
  assert.match(packet.guidedPrompt, /H485EIDQ\/TR/);
  assert.match(packet.guidedPromptEn, /TPS5430DDAR/);
});

test('Track 2: runDualEngineHardwareReview routes cross-review to optional crossReviewProvider, injects neutral leads without leaking det findings, and maps full UI fields', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-t2-dual-'));
  try {
    let primaryCalls = 0;
    let crossCalls = 0;
    let round1SawDetFindings = false;

    const primaryProvider: LLMProvider = {
      providerId: 'mock-primary',
      model: 'deepseek-v4.1-flash',
      validateConfig: () => ({ valid: true, errors: [] }),
      getCapabilities: () => ({
        providerType: 'mock',
        endpoint: 'https://mock.local/v1',
        model: 'deepseek-v4.1-flash',
        apiProtocolVersion: 'mock-1.0',
        structuredOutputMode: 'json_object',
        supportsTools: false,
        timeoutMs: 60_000,
        maxOutputTokens: 8192,
      }),
      async generate(req) {
        primaryCalls++;
        if (/alreadyDetectedByLayer1|deterministicFindings/.test(req.userPrompt)) {
          round1SawDetFindings = true;
        }
        return {
          requestId: req.requestId,
          providerId: 'mock-primary',
          model: 'deepseek-v4.1-flash',
          finishReason: 'stop',
          latencyMs: 12,
          responseHash: 'h1',
          usage: { inputTokens: 100, outputTokens: 80 },
          content: JSON.stringify({
            schemaVersion: '1.0',
            status: 'OK',
            summary: 'Found TPS5430 divider error.',
            content: JSON.stringify({
              toolRequests: [],
              findings: [
                {
                  id: 'AI-FB-1',
                  stage: 'SCH',
                  category: 'electrical',
                  severity: 'critical',
                  title: 'TPS5430 divider calculates 2.44V on +5V rail',
                  designators: ['U1', 'R1', 'R4'],
                  pins: ['U1:VSENSE', 'R1.1'],
                  nets: ['FB_5V', '+5V'],
                  discoveryReason: 'Computed Vref*(1+10k/10k)=2.44V',
                  triggerCondition: 'Power on',
                  knownFacts: ['R1=10k to +5V', 'R4=10k to GND'],
                  missingFacts: [],
                  evidence: 'U1:VSENSE divider produces 2.44V instead of 5.0V',
                  legalAlternatives: [],
                  impact: 'Undervoltage on +5V rail',
                  recommendedVerification: 'Adjust R1 to 30.9k for 5V output',
                },
              ],
            }),
          }),
        };
      },
    };

    const crossProvider: LLMProvider = {
      providerId: 'mock-cross',
      model: 'qwen3.8-max',
      validateConfig: () => ({ valid: true, errors: [] }),
      getCapabilities: () => ({
        providerType: 'mock',
        endpoint: 'https://mock.local/v1',
        model: 'qwen3.8-max',
        apiProtocolVersion: 'mock-1.0',
        structuredOutputMode: 'json_object',
        supportsTools: false,
        timeoutMs: 120_000,
        maxOutputTokens: 8192,
      }),
      async generate(req) {
        crossCalls++;
        return {
          requestId: req.requestId,
          providerId: 'mock-cross',
          model: 'qwen3.8-max',
          finishReason: 'stop',
          latencyMs: 15,
          responseHash: 'h2',
          usage: { inputTokens: 90, outputTokens: 60 },
          content: JSON.stringify({
            schemaVersion: '1.0',
            status: 'OK',
            summary: 'Cross reviewed deterministic findings.',
            content: JSON.stringify({
              reviews: [
                {
                  ruleId: 'ELEC-EP-CONNECTION-REVIEW',
                  designators: ['U10'],
                  assessment: 'needs_more_evidence',
                  rationale: 'Verify H485EIDQ/TR thermal pad recommendation in official datasheet.',
                  additionalEvidenceNeeded: ['Official H485EIDQ datasheet pinout'],
                },
              ],
            }),
          }),
        };
      },
    };

    const review = await runDualEngineHardwareReview(makeTrack2Snapshot(), {
      mode: 'deep',
      enableAiReview: true,
      maxAiRounds: 1,
      aiStages: ['SCH'],
      provider: primaryProvider,
      crossReviewProvider: crossProvider,
      crossReviewModelIdForCache: 'qwen3.8-max',
      aiCacheDir: cacheDir,
      sourceOptions: { offlineOnly: true },
    });

    assert.equal(primaryCalls, 1);
    assert.equal(crossCalls, 1);
    assert.equal(round1SawDetFindings, false, 'Round 1 independent review must NOT see deterministic findings');
    assert.equal(review.telemetry.crossReviewModel, 'qwen3.8-max');
    assert.equal(review.telemetry.webSearchEnabled, false);
    assert.equal(review.crossReviewNotes.length, 1);
    assert.equal(review.aiFindings.filter((f) => f.verificationStatus !== 'REJECTED').length, 1);
    assert.ok(review.investigationPacket.dividerAndThermalLeads.length >= 1);

    const uiPayload = mapDualEngineFindingsForUi(review, {
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      crossReviewModel: 'qwen3.8-max',
    });
    assert.equal(uiPayload.crossReviewModel, 'qwen3.8-max');
    assert.equal(uiPayload.crossReviewNotes.length, 1);
    assert.ok(uiPayload.investigationPacket);
    assert.equal(uiPayload.findings[0]?.autoFixable, false);
    assert.equal(uiPayload.findings[0]?.verificationStatus, 'HYPOTHESIS');

    const budgetStd = resolveAdaptiveAiReviewBudget({ providerId: 'openai', modelId: 'gpt-4o-mini' });
    const budgetFlagship = resolveAdaptiveAiReviewBudget({ providerId: 'alibaba', modelId: 'qwen3.8-max' });
    assert.ok(budgetStd.timeoutMs >= 60_000);
    assert.ok(budgetFlagship.timeoutMs >= 120_000);
    assert.ok(budgetFlagship.maxOutputTokens >= 8192);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('Track 2: controlled web search defaults to false and only attaches enable_search on DashScope when explicitly enabled', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(JSON.stringify({
      model: 'qwen3.8-flash',
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ schemaVersion: '1.0', status: 'OK', summary: 'ok', content: '{}' }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const baseReq = {
    requestId: 'r1',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    timeoutMs: 5000,
    maxOutputTokens: 256,
    maxOutputBytes: 8192,
    responseSchema: {},
  };

  const dashDefault = new OpenAiCompatibleLlmProvider({
    providerId: 'openai-compatible:qwen',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3.8-flash',
    apiKey: 'sk-test-123',
  }, { fetchFn: mockFetch });
  await dashDefault.generate(baseReq);
  assert.equal('enable_search' in capturedBodies[0]!, false);

  const dashEnabled = new OpenAiCompatibleLlmProvider({
    providerId: 'openai-compatible:qwen',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3.8-flash',
    apiKey: 'sk-test-123',
    enableWebSearch: true,
  }, { fetchFn: mockFetch });
  await dashEnabled.generate(baseReq);
  assert.equal(capturedBodies[1]?.enable_search, true);

  const openaiEnabled = new OpenAiCompatibleLlmProvider({
    providerId: 'openai-compatible:openai',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-123',
    enableWebSearch: true,
  }, { fetchFn: mockFetch });
  await openaiEnabled.generate(baseReq);
  assert.equal('enable_search' in capturedBodies[2]!, false, 'Must never attach DashScope-specific enable_search to OpenAI');
});

test('Track 2: MCP ohmwatch_investigation_brief and ohmwatch_scan investigationSummary work with zero rescan', async () => {
  const projDir = mkdtempSync(join(tmpdir(), 'ohmwatch-t2-mcp-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-t2-mcp-state-'));
  writeFileSync(join(projDir, 'board.eprj3'), JSON.stringify({ name: 't2-mcp' }), 'utf-8');
  try {
    const store = new WorkflowStore(stateDir);
    let snapshotReads = 0;
    const scanOut = await dispatchMcpTool('ohmwatch_scan', { projectPath: projDir, forceRescan: true }, {
      store,
      allowedRoots: [projDir],
      snapshotProvider: async () => {
        snapshotReads++;
        return makeTrack2Snapshot();
      },
    });
    assert.equal(scanOut.ok, true);
    const outObj = scanOut.output as { scanId: string; investigationSummary: { dividerAndThermalLeads: number; uncoveredIcLeads: number } };
    assert.ok(outObj.investigationSummary.dividerAndThermalLeads >= 1);
    assert.ok(outObj.investigationSummary.uncoveredIcLeads >= 1);

    const briefResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'ohmwatch_investigation_brief', arguments: { scanId: outObj.scanId, format: 'both', lang: 'zh' } },
    }, '1.1.0', store, { allowedRoots: [projDir],
      snapshotProvider: async () => {
        throw new Error('ohmwatch_investigation_brief must NEVER rescan');
      },
    });
    const text = (briefResp?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const parsed = JSON.parse(text) as { scanId: string; packet: { summaryCounts: { dividerAndThermalLeads: number } }; guidedPrompt: string };
    assert.equal(parsed.scanId, outObj.scanId);
    assert.ok(parsed.packet.summaryCounts.dividerAndThermalLeads >= 1);
    assert.match(parsed.guidedPrompt, /TPS5430DDAR/);
    assert.equal(snapshotReads, 1);

    const promptResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 100,
      method: 'prompts/get',
      params: { name: 'ohmwatch_audit_board', arguments: { projectPath: projDir } },
    }, '1.1.0', store);
    const promptText = (promptResp?.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text;
    assert.match(promptText, /ohmwatch_investigation_brief/);
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Track 2: built-in HardwareAnalysisToolset supports buck_fb_vout and buildInvestigationPacket emits it when knownVrefV exists', async () => {
  const snap = makeTrack2Snapshot();
  const cc = buildCircuitContext(snap, []);
  const toolbox = new HardwareAnalysisToolset({ snapshot: snap, circuitContext: cc, trustedProfiles: [] });
  const mathRes = await toolbox.invoke('compute_electrical_math', {
    formula: 'buck_fb_vout',
    vrefV: 1.221,
    rTopOhms: 10000,
    rBotOhms: 10000,
  });
  assert.equal(mathRes.ok, true);
  assert.equal((mathRes.data as { voutV: number }).voutV, 2.442);

  const packet = buildInvestigationPacket({
    snapshot: snap,
    circuitContext: cc,
    deterministicFindings: [],
    coverage: { unknownRailNets: [], unknownSupplySpecs: [], unknownCapRated: [] },
    trustedProfiles: [{
      profileId: 'TPS5430-TEST',
      partNumberRegex: '^TPS5430',
      summary: 'TPS5430',
      documentSource: 'TI TPS5430',
      fbVrefV: 1.221,
    }],
  });
  const fbLeadCall = packet.recommendedToolCalls.find((c) => c.tool === 'compute_electrical_math');
  assert.ok(fbLeadCall, 'expected recommended compute_electrical_math call for knownVrefV');
  assert.equal(fbLeadCall.args.formula, 'buck_fb_vout');
  assert.equal(fbLeadCall.args.vrefV, 1.221);
});
