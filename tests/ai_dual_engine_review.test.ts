// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  extractDatasheetFactsWithAiAssistance,
  HardwareAnalysisToolset,
  READ_ONLY_HARDWARE_TOOL_CATALOG,
  runDualEngineHardwareReview,
  verifyAiCandidateFinding,
} from '../src/ai/index.ts';
import { buildCircuitContext } from '../src/analyzer/circuitContext.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';
import { resolveOpenDeviceIdentity } from '../src/datasheet/deviceIdentity.ts';
import type {
  DeviceKnowledgeSourceAdapter,
  PublicDeviceQuery,
  SourceAdapterLookupResult,
} from '../src/datasheet/sourceAdapters.ts';
import { ControlledLLMGateway } from '../src/llm/controlledGateway.ts';
import type { LLMProvider, LlmGenerateRequest, LlmGenerateResponse } from '../src/llm/providerResponse.ts';
import { WorkflowStore } from '../src/security/approval.ts';

function buildSnap(name: string, components: ProjectComponent[]): ProjectSnapshot {
  const netMap = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netMap.has(p.net)) netMap.set(p.net, []);
      netMap.get(p.net)!.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
    }
  }
  return {
    projectName: name,
    capturedAt: '2026-12-09T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([n, pins]) => ({ name: n, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

function makeGatewayEnvelope(summary: string, contentObj: unknown): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    status: 'OK',
    summary,
    content: JSON.stringify(contentObj),
  });
}

function makeScriptedProvider(
  handler: (req: LlmGenerateRequest, callIndex: number) => string,
): { provider: LLMProvider; callCount: () => number } {
  let calls = 0;
  const provider: LLMProvider = {
    providerId: 'scripted-test-provider',
    model: 'test-model-v1',
    validateConfig: () => ({ valid: true, errors: [] }),
    getCapabilities: () => ({
      providerType: 'mock',
      endpoint: 'https://mock.local',
      model: 'test-model-v1',
      apiProtocolVersion: 'mock-1.0',
      structuredOutputMode: 'json_object',
      supportsTools: false,
      timeoutMs: 10_000,
      maxOutputTokens: 2048,
    }),
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      const idx = calls++;
      const content = handler(req, idx);
      return {
        requestId: req.requestId,
        providerId: 'scripted-test-provider',
        model: 'test-model-v1',
        content,
        finishReason: 'stop',
        usage: { inputTokens: 420, outputTokens: 210 },
        latencyMs: 12,
        responseHash: createHash('sha256').update(content, 'utf-8').digest('hex'),
      };
    },
  };
  return { provider, callCount: () => calls };
}

function makeMockAdaptersFor2N7002K(): {
  cliLookup: DeviceKnowledgeSourceAdapter;
  datasheetUrl: DeviceKnowledgeSourceAdapter;
} {
  const mosfetDoc = [
    '2N7002K SOT-23 N-Channel Enhancement Mode MOSFET - Diodes Incorporated Rev 3.0',
    'Absolute Maximum Ratings',
    'Drain-Source Voltage VDSS 60V',
    'Gate-Source Voltage VGSS ±20V',
    'Continuous Drain Current ID 300mA',
    'Electrical Characteristics',
    'RDS(on) VGS = 10V max 2.0 Ohm',
  ].join('\n');
  const sha = createHash('sha256').update(mosfetDoc, 'utf-8').digest('hex');

  return {
    cliLookup: {
      id: 'lceda_cli',
      priority: 20,
      requiresNetwork: true,
      async lookup(q: PublicDeviceQuery): Promise<SourceAdapterLookupResult> {
        if ((q.partNumber ?? '').toUpperCase() !== '2N7002K') {
          return { source: 'lceda_cli', status: 'not_found', candidates: [], warnings: [], latencyMs: 2 };
        }
        return {
          source: 'lceda_cli',
          status: 'ok',
          candidates: [
            {
              queryIndex: 0,
              lcscId: 'C393944',
              manufacturer: 'Diodes Incorporated',
              partNumber: '2N7002K',
              packageName: 'SOT-23',
              datasheetUrl: 'https://example.org/2n7002k.txt',
              description: '60V N-Channel MOSFET',
              source: 'lceda-cli',
            },
          ],
          warnings: [],
          latencyMs: 3,
        };
      },
    },
    datasheetUrl: {
      id: 'official_datasheet_url',
      priority: 30,
      requiresNetwork: true,
      async lookup(): Promise<SourceAdapterLookupResult> {
        return {
          source: 'official_datasheet_url',
          status: 'ok',
          candidates: [],
          document: {
            source: 'official_datasheet_url',
            sourceUrl: 'https://example.org/2n7002k.txt',
            mimeType: 'text/plain',
            sha256: sha,
            buffer: Buffer.from(mosfetDoc, 'utf-8'),
            textContent: mosfetDoc,
            fetchedAt: new Date().toISOString(),
            cached: false,
          },
          warnings: [],
          latencyMs: 4,
        };
      },
    },
  };
}

test('A/B/C Value Comparison: AI independently discovers & grounds rule-outside inductive flyback risk, calls tools, cross-reviews, and caches', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ohmwatch-abc-'));
  try {
    // Relay coil K1 driven by unlisted MOSFET Q1 (2N7002K) at 3.3V gate with NO flyback diode!
    const faultyRelaySnap = buildSnap('relay-no-flyback', [
      {
        uniqueId: 'k1',
        designator: 'K1',
        partNumber: 'SRD-05VDC-SL-C',
        displayName: '5V Relay',
        description: '5V SPDT electromechanical relay coil',
        pins: [
          { number: '1', name: 'COIL1', net: '5V' },
          { number: '2', name: 'COIL2', net: 'RELAY_DRV' },
        ],
      },
      {
        uniqueId: 'q1',
        designator: 'Q1',
        partNumber: '2N7002K',
        displayName: '2N7002K',
        footprint: 'SOT-23',
        pins: [
          { number: '1', name: 'G', net: '3V3' },
          { number: '3', name: 'D', net: 'RELAY_DRV' },
          { number: '2', name: 'S', net: 'GND' },
        ],
      },
    ]);

    const adapters = makeMockAdaptersFor2N7002K();

    // --- Mode A: Deterministic rules only (quick / offline) ---
    const resA = await runDualEngineHardwareReview(faultyRelaySnap, {
      mode: 'quick',
      dynamicCacheDir: join(tmpDir, 'dyn-a'),
    });
    assert.equal(resA.deterministicFindings.length, 0);
    assert.equal(resA.aiVerifiedFindings.length, 0);
    assert.equal(resA.telemetry.aiExecuted, false);

    // --- Mode B: Deterministic + Dynamic Open Knowledge (dynamic, no AI review) ---
    const resB = await runDualEngineHardwareReview(faultyRelaySnap, {
      mode: 'dynamic',
      dynamicCacheDir: join(tmpDir, 'dyn-b'),
      adapters,
    });
    assert.ok(resB.deterministicFindings.some((f) => f.ruleId === 'DS-MOSFET-INSUFFICIENT-VGS'));
    assert.equal(resB.aiVerifiedFindings.length, 0);

    // --- Mode C: Dual-Engine (Deterministic + Dynamic + AI Independent Review + Tools + Cross-Review) ---
    const scripted = makeScriptedProvider((req) => {
      if (req.systemPrompt.includes('functional blocks')) {
        return makeGatewayEnvelope('Identified relay driver board', {
          boardPurpose: '5V relay low-side MOSFET switching stage',
          modules: [{ name: 'Relay Driver Stage', kind: 'motor_power_drive', designators: ['K1', 'Q1'], role: 'Low-side relay coil switch' }],
          operatingStates: [{ state: 'relay_turn_off', detail: 'Inductive kickback transient when Q1 turns off' }],
        });
      }
      if (req.systemPrompt.includes('Cross-review the deterministic findings')) {
        return makeGatewayEnvelope('Cross-reviewed MOSFET underdrive finding', {
          reviews: [
            {
              ruleId: 'DS-MOSFET-INSUFFICIENT-VGS',
              designators: ['Q1'],
              assessment: 'confirmed',
              rationale: '2N7002K RDS(on) is specified at Vgs=10V; 3.3V gate drive risks high on-resistance.',
              sharedRootCauseGroup: 'relay-driver-stage',
            },
          ],
        });
      }
      assert.ok(!req.userPrompt.includes('alreadyDetectedByDeterministic'));
      // AI Independent Review: Round 1 requests read-only tools; Round 2 emits verified candidate finding
      if (req.userPrompt.includes('\\"round\\":1')) {
        return makeGatewayEnvelope('Requesting subcircuit and net evidence around K1/Q1', {
          toolRequests: [
            { tool: 'query_local_subcircuit', args: { designator: 'K1', hops: 1 } },
            { tool: 'query_pin_and_net', args: { net: 'RELAY_DRV' } },
          ],
          findings: [{ title: 'Relay lead', designators: ['K1'], nets: ['5V'], evidence: 'Coil clamp needs verification' }],
        });
      }
      assert.match(req.userPrompt, /untrustedPriorCandidates/);
      assert.match(req.userPrompt, /Coil clamp needs verification/);
      return makeGatewayEnvelope('Found un保护ed inductive relay coil K1', {
        toolRequests: [],
        findings: [
          {
            id: 'prior-1', toolCallIds: ['tool-2', 'unknown'],
            ruleId: 'AI-INDUCTIVE-NO-FLYBACK',
            category: 'electrical',
            severity: 'high',
            title: '继电器线圈 K1 缺少续流二极管，Q1 关断瞬间存在反电动势击穿风险',
            designators: ['K1', 'Q1'],
            pins: ['K1.COIL1', 'K1.COIL2', 'Q1.D'],
            nets: ['5V', 'RELAY_DRV'],
            discoveryReason: '感性负载 K1 由低边 MOSFET Q1 直接关断，回路无续流/钳位路径。',
            triggerCondition: 'Q1 从导通切换至关断瞬间（di/dt < 0）。',
            knownFacts: ['K1 线圈接在 5V 与 RELAY_DRV 之间', 'Q1(2N7002K) 漏极接 RELAY_DRV', '网络上无任何续流二极管或 TVS'],
            missingFacts: [],
            evidence: '电感反电动势 V = -L·di/dt 会在 RELAY_DRV 产生远超 Q1 Vds=60V 的高压尖峰。',
            legalAlternatives: ['并联续流二极管（如 1N4148/SS14）', 'TVS 钳位管或 RC 吸收网络'],
            impact: '重复开关导致 Q1 雪崩击穿失效及电源轨 EMI 干扰。',
            recommendedVerification: '使用示波器测量 Q1 关断瞬间 RELAY_DRV 对地峰值电压。',
            optionalFixes: [
              {
                summary: '在 K1 线圈两端反向并联续流二极管',
                changes: ['增加 D1(1N4148 或 SS14)，阴极接 5V，阳极接 RELAY_DRV'],
                basis: '为线圈储能提供低阻抗续流回路，将 RELAY_DRV 钳位在 5V + Vf。',
                sideEffects: '继电器释放时间略微增加（通常 1~5ms）。',
              },
            ],
            objectiveCheckKind: 'inductive_flyback_absence',
          },
        ],
      });
    });

    const aiCacheDir = join(tmpDir, 'ai-cache');
    const resC = await runDualEngineHardwareReview(faultyRelaySnap, {
      mode: 'deep',
      enableAiReview: true,
      provider: scripted.provider,
      modelIdForCache: 'test-model-v1',
      dynamicCacheDir: join(tmpDir, 'dyn-c'),
      aiCacheDir,
      adapters,
    });

    assert.equal(resC.telemetry.aiExecuted, true);
    assert.ok(!resC.warnings.some(w => w.includes('PENDING_PRIOR_REVIEW')));
    assert.equal(resC.telemetry.aiCacheHit, false);
    assert.ok(resC.telemetry.totalTokensUsed > 0);
    // AI called real read-only tools!
    assert.ok(resC.toolCalls.some((t) => t.tool === 'query_local_subcircuit' && t.ok));
    assert.ok(resC.toolCalls.some((t) => t.tool === 'query_pin_and_net' && t.ok));
    // Deterministic finding preserved AND cross-reviewed!
    assert.ok(resC.deterministicFindings.some((f) => f.ruleId === 'DS-MOSFET-INSUFFICIENT-VGS'));
    assert.equal(resC.crossReviewNotes.length, 1);
    assert.equal(resC.crossReviewNotes[0].preservesDeterministicFinding, true);
    // Topology is real, but switching transient and alternative protection are not proven.
    assert.equal(resC.aiVerifiedFindings.length, 0);
    assert.equal(resC.aiSupportedRisks.length, 1);
    assert.deepEqual(resC.aiSupportedRisks[0].toolEvidenceUsed, ['tool-2']);
    assert.equal(resC.aiSupportedRisks[0].ruleId, 'AI-INDUCTIVE-NO-FLYBACK');

    // Second run with identical inputs hits AI cache with 0 LLM calls!
    const callsBefore = scripted.callCount();
    const resC2 = await runDualEngineHardwareReview(faultyRelaySnap, {
      mode: 'deep',
      enableAiReview: true,
      provider: scripted.provider,
      modelIdForCache: 'test-model-v1',
      dynamicCacheDir: join(tmpDir, 'dyn-c'),
      aiCacheDir,
      adapters,
    });
    assert.equal(resC2.telemetry.aiCacheHit, true);
    assert.equal(scripted.callCount(), callsBefore);
    assert.equal(resC2.aiSupportedRisks.length, 1);

    const file = join(aiCacheDir, readdirSync(aiCacheDir).find(name => name.endsWith('.json'))!);
    const original = JSON.parse(readFileSync(file, 'utf8'));
    for (const change of [{validatorVersion: 'obsolete'}, {savedAt: new Date(0).toISOString()},
      {reviewCoverage: {...original.reviewCoverage, stages: {}}}, {aiFindings: [{}]}, {crossReviewNotes: []}]) {
      const {digest, ...record} = {...original, ...change};
      writeFileSync(file, JSON.stringify({...record, digest:createHash('sha256').update(JSON.stringify(record)).digest('hex')}));
      const before = scripted.callCount();
      const fresh = await runDualEngineHardwareReview(faultyRelaySnap, {
        mode: 'deep', enableAiReview: true, provider: scripted.provider, modelIdForCache: 'test-model-v1',
        dynamicCacheDir: join(tmpDir, 'dyn-c'), aiCacheDir, adapters,
      });
      assert.equal(fresh.telemetry.aiCacheHit, false);
      assert.ok(scripted.callCount() > before);
    }
    const factoryCache = join(tmpDir, 'factory-cache');
    const factory = await runDualEngineHardwareReview(faultyRelaySnap, {
      mode: 'deep', enableAiReview: true, provider: () => scripted.provider, modelIdForCache: 'test-model-v1',
      dynamicCacheDir: join(tmpDir, 'dyn-c'), aiCacheDir: factoryCache, adapters,
    });
    assert.equal(factory.telemetry.aiComplete, true);
    assert.equal(readdirSync(factoryCache).some(name => name.endsWith('.json')), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hypothesis Rejection & Legal Circuit Protection: refutes false flyback claim when diode D1 exists, rejects hallucinated designators/nets, grounds conditional back-powering risk', () => {
  // Legal relay circuit WITH flyback diode D1 across 5V and RELAY_DRV
  const legalRelaySnap = buildSnap('legal-relay-with-diode', [
    {
      uniqueId: 'k1',
      designator: 'K1',
      partNumber: 'SRD-05VDC-SL-C',
      displayName: '5V Relay',
      pins: [
        { number: '1', name: 'COIL1', net: '5V' },
        { number: '2', name: 'COIL2', net: 'RELAY_DRV' },
      ],
    },
    {
      uniqueId: 'q1',
      designator: 'Q1',
      partNumber: 'AO3400A',
      displayName: 'AO3400A',
      pins: [
        { number: '1', name: 'G', net: '3V3' },
        { number: '3', name: 'D', net: 'RELAY_DRV' },
        { number: '2', name: 'S', net: 'GND' },
      ],
    },
    {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: '1N4148W',
      displayName: '1N4148W',
      pins: [
        { number: '1', name: 'K', net: '5V' },
        { number: '2', name: 'A', net: 'RELAY_DRV' },
      ],
    },
  ]);

  const refuted = verifyAiCandidateFinding({
    snapshot: legalRelaySnap,
    candidate: {
      id: 'false-flyback',
      category: 'electrical',
      severity: 'high',
      title: 'Suspected missing flyback diode on K1',
      designators: ['K1', 'Q1'],
      nets: ['5V', 'RELAY_DRV'],
      discoveryReason: 'Relay switched by Q1',
      triggerCondition: 'Turn-off',
      knownFacts: ['K1 on 5V and RELAY_DRV'],
      missingFacts: [],
      evidence: 'Inductive kickback',
      legalAlternatives: [],
      impact: 'Overvoltage',
      recommendedVerification: 'Scope',
      optionalFixes: [],
      objectiveCheckKind: 'inductive_flyback_absence',
    },
  });
  assert.equal(refuted.verificationStatus, 'REJECTED');
  assert.ok(refuted.verificationBasis.some((b) => b.includes('LEGAL_PROTECTION_PRESENT')));

  // Hallucinated designator / net -> REJECTED!
  const hallucinated = verifyAiCandidateFinding({
    snapshot: legalRelaySnap,
    candidate: {
      id: 'hallucinated-1',
      category: 'electrical',
      severity: 'critical',
      title: 'Imaginary chip failure',
      designators: ['U99'],
      nets: ['NON_EXISTENT_NET'],
      discoveryReason: 'Guessed',
      triggerCondition: 'Always',
      knownFacts: [],
      missingFacts: [],
      evidence: 'None',
      legalAlternatives: [],
      impact: 'None',
      recommendedVerification: 'None',
      optionalFixes: [],
    },
  });
  assert.equal(hallucinated.verificationStatus, 'REJECTED');
  assert.ok(hallucinated.rejectionReasons?.includes('HALLUCINATED_DESIGNATOR:U99'));

  // A cross-domain pull-up does not establish powered-off leakage.
  const backpowerSnap = buildSnap('partial-power-backfeed', [
    {
      uniqueId: 'u_sens',
      designator: 'U1',
      partNumber: 'BME280',
      displayName: 'BME280',
      pins: [
        { number: '1', name: 'VDD', net: '3V3_SENS_SW' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'SDA', net: 'I2C_SDA' },
      ],
    },
    {
      uniqueId: 'r_pu',
      designator: 'R1',
      partNumber: '0603WAF4701T5E',
      displayName: '4.7k',
      value: '4.7k',
      pins: [
        { number: '1', name: '1', net: '3V3_AON' },
        { number: '2', name: '2', net: 'I2C_SDA' },
      ],
    },
  ]);
  const ctx = buildCircuitContext(backpowerSnap, BUILTIN_DATASHEET_PROFILES);
  const backfeedVer = verifyAiCandidateFinding({
    snapshot: backpowerSnap,
    circuitContext: ctx,
    candidate: {
      id: 'backfeed-1',
      category: 'power_integrity',
      severity: 'high',
      title: '局部断电反向供电风险：U1 断电时经 I2C_SDA 上拉至 3V3_AON 倒灌',
      designators: ['U1'],
      nets: ['I2C_SDA'],
      discoveryReason: 'U1 供电轨 3V3_SENS_SW 与 I2C 上拉轨 3V3_AON 属于不同电源域。',
      triggerCondition: '3V3_SENS_SW 关闭而 3V3_AON 保持上电时。',
      knownFacts: ['U1.VDD 接 3V3_SENS_SW', 'R1 将 I2C_SDA 上拉至 3V3_AON'],
      missingFacts: [],
      evidence: 'CMOS 输入引脚 ESD 钳位二极管会将 3V3_AON 电流倒灌入未上电的 3V3_SENS_SW 轨。',
      legalAlternatives: ['使用支持断电隔离的 I2C 缓冲器（如 TCA9517）', '将上拉电阻改接至 3V3_SENS_SW'],
      impact: '增加休眠漏电并可能导致传感器上电复位异常。',
      recommendedVerification: '关闭 3V3_SENS_SW 后测量其对地残余电压。',
      optionalFixes: [],
      objectiveCheckKind: 'partial_power_backfeed',
    },
  });
  assert.equal(backfeedVer.verificationStatus, 'SUPPORTED_RISK');
});

test('AI Dynamic Datasheet Deep Understanding: verifies verbatim quotes, quarantines typ-only and hallucinated facts', async () => {
  const rawDoc = [
    'TPS7A0233PDBVR SOT-23-5 Nanopower LDO - Texas Instruments Rev B',
    'Recommended Operating Conditions',
    'Input Voltage Range VIN 1.5V to 6.0V (Note 1)',
    'Electrical Characteristics',
    'Dropout Voltage typ 180mV at IOUT = 200mA',
    '(1) VIN is measured relative to GND.',
  ].join('\n');
  const sha = createHash('sha256').update(rawDoc, 'utf-8').digest('hex');
  const identity = resolveOpenDeviceIdentity({
    inputs: [{ source: 'manufacturer_mpn', manufacturer: 'Texas Instruments', fullMpn: 'TPS7A0233PDBVR', packageName: 'SOT-23-5' }],
  });

  const scripted = makeScriptedProvider(() =>
    makeGatewayEnvelope('Extracted candidate facts from TPS7A0233PDBVR', {
      candidateFacts: [
        {
          factKey: 'operating_voltage_range',
          value: { min: 1.5, max: 6.0 },
          unit: 'V',
          parameterType: 'range',
          sectionRef: 'Recommended Operating Conditions',
          sourceQuote: 'Input Voltage Range VIN 1.5V to 6.0V (Note 1)',
        },
        {
          factKey: 'ldo_dropout_voltage',
          value: 0.18,
          unit: 'V',
          parameterType: 'typ',
          sectionRef: 'Electrical Characteristics',
          sourceQuote: 'Dropout Voltage typ 180mV at IOUT = 200mA',
        },
        {
          factKey: 'absolute_maximum_voltage',
          value: 20,
          unit: 'V',
          parameterType: 'abs_max',
          sectionRef: 'Absolute Maximum Ratings',
          sourceQuote: 'Hallucinated quote that does not exist in raw document 20V',
        },
      ],
      legalAlternatives: ['1uF ceramic output cap X5R/X7R'],
      errataNotes: ['Check Note 1 for dropout headroom'],
    }),
  );

  const tmpStoreDir = mkdtempSync(join(tmpdir(), 'ohmwatch-ds-ai-store-'));
  try {
    const gateway = new ControlledLLMGateway({
      enableAiReview: true,
      provider: scripted.provider,
      store: new WorkflowStore(tmpStoreDir),
      budget: { maxOutputTokens: 2048 },
    });
    const res = await extractDatasheetFactsWithAiAssistance({
      gateway,
      runId: 'ds_ai_test',
      identity,
      rawDocumentText: rawDoc,
      documentSha256: sha,
      source: 'official_datasheet_url',
      capabilities: ['LDO'],
    });

    assert.equal(res.executed, true);
    assert.ok(res.verification?.verifiedFactKeys.includes('operating_voltage_range'));
    // typ value stays pending_verification!
    assert.ok(
      res.verification?.pendingFacts.some(
        (f) => f.factKey === 'ldo_dropout_voltage' && f.verificationReasons.includes('TYPICAL_VALUE_NOT_GUARANTEED_BOUND'),
      ),
    );
    // Hallucinated quote rejected from verified set!
    assert.ok(
      res.verification?.pendingFacts.some(
        (f) => f.factKey === 'absolute_maximum_voltage' && f.verificationReasons.includes('SOURCE_QUOTE_NOT_FOUND_IN_RAW_DOCUMENT'),
      ),
    );
  } finally {
    rmSync(tmpStoreDir, { recursive: true, force: true });
  }
});

test('Read-Only Hardware Toolset, Provider Failure Safe Degradation, and Debug Fault Diagnosis', async () => {
  const snap = buildSnap('tool-and-debug-board', [
    {
      uniqueId: 'led1',
      designator: 'LED1',
      partNumber: 'LED_RED',
      displayName: 'LED',
      pins: [
        { number: '1', name: 'A', net: '5V' },
        { number: '2', name: 'K', net: 'GND' },
      ],
    },
  ]);

  const ctx = buildCircuitContext(snap, BUILTIN_DATASHEET_PROFILES);
  const toolset = new HardwareAnalysisToolset({
    snapshot: snap,
    circuitContext: ctx,
    trustedProfiles: BUILTIN_DATASHEET_PROFILES,
    maxToolCalls: 4,
    offlineOnly: true,
  });

  assert.ok(READ_ONLY_HARDWARE_TOOL_CATALOG.length >= 12);
  const mathRes = await toolset.invoke('compute_electrical_math', {
    formula: 'voltage_divider',
    vinV: 12,
    rTopOhms: 10_000,
    rBotOhms: 10_000,
  });
  assert.equal(mathRes.ok, true);
  assert.equal((mathRes.data as { voutV: number }).voutV, 6);

  // Dedupe cache hit on identical call
  const mathRes2 = await toolset.invoke('compute_electrical_math', {
    formula: 'voltage_divider',
    vinV: 12,
    rTopOhms: 10_000,
    rBotOhms: 10_000,
  });
  assert.equal(mathRes2.cached, true);

  // Provider crash must NOT block deterministic findings!
  const failingProvider: LLMProvider = {
    providerId: 'failing-provider',
    model: 'broken',
    validateConfig: () => ({ valid: true, errors: [] }),
    getCapabilities: () => ({
      providerType: 'mock',
      endpoint: 'https://mock.local',
      model: 'broken',
      apiProtocolVersion: 'mock-1.0',
      structuredOutputMode: 'json_object',
      supportsTools: false,
      timeoutMs: 10_000,
      maxOutputTokens: 2048,
    }),
    async generate() {
      throw new Error('Simulated 503 upstream outage');
    },
  };
  const tmpFailDir = mkdtempSync(join(tmpdir(), 'ohmwatch-fail-ai-'));
  try {
    const degraded = await runDualEngineHardwareReview(snap, {
      mode: 'debug',
      enableAiReview: true,
      provider: failingProvider,
      aiCacheDir: tmpFailDir,
      debugSymptom: 'LED1 上电瞬间烧毁',
      debugMeasurements: { '5V': '5.02V' },
    });

    assert.ok(degraded.deterministicFindings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT'));
    assert.ok(degraded.warnings.some((w) => w.includes('安全降级')));
    assert.ok(degraded.debugDiagnosis);
    assert.equal(degraded.debugDiagnosis.candidates[0].status, 'confirmed_by_evidence');
  } finally {
    rmSync(tmpFailDir, { recursive: true, force: true });
  }
});

test('AI review does not cache a round that still requests tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-partial-ai-'));
  try {
    const snap = buildSnap('partial-review', [{ uniqueId: 'r', designator: 'R1', partNumber: '10k', displayName: '10k', pins: [{ name: '1', number: '1', net: '5V' }, { name: '2', number: '2', net: 'GND' }] }]);
    const scripted = makeScriptedProvider(req => req.systemPrompt.includes('functional blocks')
      ? makeGatewayEnvelope('empty board', {boardPurpose:'empty', modules:[], operatingStates:[]})
      : makeGatewayEnvelope('more evidence needed', {toolRequests:[{tool:'query_pin_and_net',args:{net:'5V'}}],findings:[]}));
    const options = {mode:'deep' as const, enableAiReview:true, provider:scripted.provider, aiCacheDir:dir, dynamicCacheDir:join(dir,'dynamic'), maxAiRounds:1, sourceOptions:{offlineOnly:true}};
    const first = await runDualEngineHardwareReview(snap, options);
    assert.equal(first.telemetry.aiCacheHit,false);
    assert.ok(first.warnings.some(w=>w.includes('Partial AI output not cached')));
    const calls = scripted.callCount();
    const second = await runDualEngineHardwareReview(snap, options);
    assert.equal(second.telemetry.aiCacheHit,false);
    assert.ok(scripted.callCount()>calls);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Stage 09: 150-component schematic fits actual gateway envelope, preserves exact topology and discloses compression', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-large-ai-'));
  try {
    const components: ProjectComponent[] = Array.from({length:147}, (_,i)=>({
      uniqueId:'p'+i,designator:'C'+(i+1),partNumber:'CAP-100NF',displayName:'100nF',value:'100nF',
      description:'Ceramic decoupling capacitor with redundant long metadata '.repeat(12),
      pins:[{number:'1',name:'1',net:i===146?'ALT_RAIL':'3V3'},{number:'2',name:'2',net:'GND'}],
    }));
    components.push(
      {uniqueId:'mcu',designator:'U1',partNumber:'STM32F103C8T6',displayName:'STM32F103C8T6',pins:[{number:'1',name:'VDD',net:'3V3'},{number:'2',name:'VSS',net:'GND'}]},
      {uniqueId:'reg',designator:'U2',partNumber:'AMS1117-3.3',displayName:'AMS1117-3.3',pins:[{number:'1',name:'GND',net:'GND'},{number:'2',name:'OUT',net:'3V3'},{number:'3',name:'IN',net:'VBUS'}]},
      {uniqueId:'usb',designator:'J1',partNumber:'USB-C',displayName:'USB-C',pins:[{number:'1',name:'VBUS',net:'VBUS'},{number:'2',name:'GND',net:'GND'}]},
    );
    let checked=false;
    const scripted=makeScriptedProvider(req=>{
      if(req.systemPrompt.includes('Cross-review')) return makeGatewayEnvelope('cross',{reviews:[]});
      assert.ok(Buffer.byteLength(req.systemPrompt,'utf8')+Buffer.byteLength(req.userPrompt,'utf8')<=16384);
      const line=req.userPrompt.split('\n').find(x=>x.startsWith('{"untrustedData":'));
      assert.ok(line);
      const data=JSON.parse(JSON.parse(line).untrustedData);
      assert.equal(data.contextCoverage.totalComponents,150);
      assert.equal(data.contextCoverage.includedComponents,150);
      assert.equal(data.contextCoverage.omittedComponents,0);
      assert.ok(!('deterministicFindings' in data));
      for(const ref of ['U1','U2','J1','C147']) assert.ok(data.componentRows.some((r:unknown[])=>r[0]===ref));
      assert.ok(data.repeatedPassiveGroups.some((g:{designators:string[];pins:string[]})=>g.designators.length===146 && g.pins.includes('1(#1)->3V3') && !g.designators.includes('C147')));
      checked=true;
      return makeGatewayEnvelope('review',{toolRequests:[],findings:[]});
    });
    const result=await runDualEngineHardwareReview(buildSnap('large-board-generic',components),{
      mode:'deep',enableAiReview:true,provider:scripted.provider,aiCacheDir:dir,dynamicCacheDir:join(dir,'dynamic'),
      maxAiRounds:1,sourceOptions:{offlineOnly:true},store:new WorkflowStore(join(dir,'state')),
    });
    assert.ok(checked,'actual independent review must reach provider');
    assert.equal(result.telemetry.aiExecuted,true);
    assert.ok(result.warnings.some(w=>w.includes('150/150 components represented')));
    assert.ok(result.warnings.some(w=>w.includes('Partial AI output not cached')));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('HardwareAnalysisToolset resolves query_pin_and_net by designator+pin and exposes duplicate instances in query_component', async () => {
  const comps: ProjectComponent[] = [
    {
      uniqueId: 'u1_mcu', designator: 'U1', partNumber: 'GD32F407', displayName: 'MCU',
      pins: [{ number: '1', name: 'VDD', net: 'VCC_3V3' }, { number: '2', name: 'NC_PIN', net: '' }],
    },
    {
      uniqueId: 'u1_opamp', designator: 'U1', partNumber: 'OPA2192', displayName: 'OpAmp',
      pins: [{ number: '8', name: 'VDD', net: 'VRAIL' }],
    },
    {
      uniqueId: 'c1', designator: 'C1', partNumber: '100nF', displayName: '100nF',
      pins: [{ number: '1', name: '1', net: 'VCC_3V3' }, { number: '2', name: '2', net: 'GND' }],
    },
  ];
  const snap = buildSnap('dup-des-tools', comps);
  const ctx = buildCircuitContext(snap, BUILTIN_DATASHEET_PROFILES);
  const toolset = new HardwareAnalysisToolset({ snapshot: snap, circuitContext: ctx, trustedProfiles: BUILTIN_DATASHEET_PROFILES, offlineOnly: true });

  const compRes = await toolset.invoke('query_component', { designator: 'U1' });
  assert.equal(compRes.ok, true);
  assert.equal((compRes.data as { instanceCount: number }).instanceCount, 2);
  assert.equal((compRes.data as { allInstances: unknown[] }).allInstances.length, 2);

  const pinConnRes = await toolset.invoke('query_pin_and_net', { designator: 'U1', pin: 'VDD' });
  assert.equal(pinConnRes.ok, true);
  assert.equal((pinConnRes.data as { net: string }).net, 'VCC_3V3');

  const pinOpenRes = await toolset.invoke('query_pin_and_net', { designator: 'U1', pin: 'NC_PIN' });
  assert.equal(pinOpenRes.ok, true);
  assert.equal((pinOpenRes.data as { net: string; connected: boolean }).net, 'OPEN');
  assert.equal((pinOpenRes.data as { connected: boolean }).connected, false);
});

test('AI_CROSS_REVIEW_AUDIT payload includes citedComponents matching deterministic finding designators', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-cross-cited-'));
  try {
    const snap = buildSnap('cross-cited-board', [
      { uniqueId: 'r_open', designator: 'R1', partNumber: '10k', displayName: '10k', pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: '' }] },
      { uniqueId: 'u1', designator: 'U1', partNumber: 'AMS1117-3.3', displayName: 'AMS1117-3.3', pins: [{ number: '1', name: 'GND', net: 'GND' }, { number: '2', name: 'OUT', net: '+3V3' }, { number: '3', name: 'IN', net: '+5V' }] },
    ]);
    let crossPayload: Record<string, unknown> | null = null;
    const scripted = makeScriptedProvider((req) => {
      if (req.systemPrompt.includes('Cross-review')) {
        const line = req.userPrompt.split('\n').find((x) => x.startsWith('{"untrustedData":'));
        if (line) crossPayload = JSON.parse(JSON.parse(line).untrustedData) as Record<string, unknown>;
        return makeGatewayEnvelope('cross checked', { reviews: [] });
      }
      if (req.systemPrompt.includes('functional blocks')) {
        return makeGatewayEnvelope('board', { boardPurpose: 'test', modules: [], operatingStates: [] });
      }
      return makeGatewayEnvelope('review', { toolRequests: [], findings: [] });
    });
    const res = await runDualEngineHardwareReview(snap, {
      mode: 'deep', enableAiReview: true, provider: scripted.provider, aiCacheDir: dir,
      dynamicCacheDir: join(dir, 'dynamic'), maxAiRounds: 1, sourceOptions: { offlineOnly: true },
      store: new WorkflowStore(join(dir, 'state')),
    });
    assert.equal(res.telemetry.aiExecuted, true);
    assert.ok(crossPayload && Array.isArray((crossPayload as { citedComponents?: unknown[] }).citedComponents));
    assert.ok(((crossPayload as { citedComponents: Array<{ designator: string }> }).citedComponents).some((c) => c.designator === 'R1'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PDF assistance uses the default gateway cap and requires a trusted physical page', async () => {
  const quote = 'Input Voltage Range VIN 1.5V to 6.0V';
  const rawDocumentText = ['TPS7A0233PDBVR SOT-23-5 Nanopower LDO - Texas Instruments Rev B', 'Recommended Operating Conditions', quote].join('\n');
  const identity = resolveOpenDeviceIdentity({ inputs: [{ source: 'manufacturer_mpn', manufacturer: 'Texas Instruments', fullMpn: 'TPS7A0233PDBVR', packageName: 'SOT-23-5' }] });
  const documentSha256 = createHash('sha256').update(rawDocumentText).digest('hex');
  for (const page of [2, 1, undefined]) {
    const { provider } = makeScriptedProvider(req => {
      assert.equal(req.maxOutputTokens, 1024);
      return makeGatewayEnvelope('Facts', { candidateFacts: [{ factKey: 'operating_voltage_range', value: { min: 1.5, max: 6 },
        unit: 'V', parameterType: 'range', page, sourceQuote: quote }] });
    });
    const gateway = new ControlledLLMGateway({ enableAiReview: true, provider, store: new WorkflowStore(mkdtempSync(join(tmpdir(), 'ow-page-'))) });
    const result = await extractDatasheetFactsWithAiAssistance({ gateway, runId: 'page', identity, rawDocumentText,
      documentSha256, source: 'user_local_pdf', pdfIndex: { documentSha256, pages: ['', rawDocumentText] } });
    assert.equal(result.executed, true);
    assert.equal(result.verification?.verifiedFacts.length, page === 2 ? 1 : 0, JSON.stringify(result.verification?.pendingFacts));
  }
});

const baseCandidate = {
  id: 'fixture', category: 'electrical' as const, severity: 'medium' as const, discoveryReason: 'test', triggerCondition: '',
  knownFacts: [], missingFacts: [], legalAlternatives: [], impact: '', recommendedVerification: '', optionalFixes: [],
};

test('two remote same-net vias do not refute a local single-via claim', () => {
  const snapshot = buildSnap('local-vias', []);
  const via = { id: 'v1', net: 'PWR', xMil: 0, yMil: 0, diameterMil: 20, holeDiameterMil: 10, layers: [1,2] };
  snapshot.pcbVias = [via, { ...via, id: 'v2', xMil: 1000 }];
  snapshot.pcbTraceSegments = [{ id: 't', net: 'PWR', layer: 1, x1Mil: 0, x2Mil: 30, y1Mil: 0, y2Mil: 0, widthMil: 10 }];
  const candidate = { ...baseCandidate, stage: 'PCB', designators: [], nets: ['PWR'], title: 'Single via', evidence: 'Single via at v1',
    objectiveCheckKind: 'pcb_geometry_recheck', layer: 1, pcbRegion: 'v1', objectIds: ['v1', 't'] } as Parameters<typeof verifyAiCandidateFinding>[0]['candidate'];
  const check = () => verifyAiCandidateFinding({ candidate, snapshot }).verificationStatus;
  assert.equal(check(), 'SUPPORTED_RISK');
  snapshot.pcbVias[1].xMil = 30;
  assert.equal(check(), 'REJECTED');
  candidate.objectIds = [];
  assert.equal(check(), 'HYPOTHESIS');
});

test('a rule on a different instance cannot suppress a finding', () => {
  const snapshot = buildSnap('instances', [{ designator: 'U1', uniqueId: 'u1', displayName: 'IC', partNumber: 'IC', pins: [] }]);
  const candidate = { ...baseCandidate, ruleId: 'same', designators: ['U1'], nets: [], title: 'Fault', evidence: 'U1 condition' } as Parameters<typeof verifyAiCandidateFinding>[0]['candidate'];
  const existingDeterministicFindings = [{ category: 'electrical', severity: 'medium', title: 'Fault', evidence: 'U2 condition', suggestion: 'Check', autoFixable: false, ruleId: 'same', designators: ['U2'], nets: [] }] as Parameters<typeof verifyAiCandidateFinding>[0]['existingDeterministicFindings'];
  assert.equal(verifyAiCandidateFinding({ candidate, snapshot, existingDeterministicFindings }).verificationStatus, 'HYPOTHESIS');
});

test('missing requested stages remain UNKNOWN even without deterministic targets', async () => {
  const scripted = makeScriptedProvider(() => assert.fail());
  const result = await runDualEngineHardwareReview(buildSnap('missing', []), { mode: 'deep', enableAiReview: true,
    aiStages: ['PCB','GBR'], provider: scripted.provider, aiCacheDir: mkdtempSync(join(tmpdir(),'ow-coverage-')), sourceOptions: { offlineOnly: true } });
  assert.equal(result.telemetry.aiComplete, false);
  assert.equal(result.reviewCoverage?.stages.GBR?.reason, 'MISSING_STAGE_EVIDENCE');
  assert.equal(scripted.callCount(), 0);
});
