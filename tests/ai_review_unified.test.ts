// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDualEngineHardwareReview } from '../src/ai/dualEngineReview.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  createAiSdkControlledProvider,
  mapDualEngineFindingsForUi,
  type AiSdkLanguageModel,
  type AiSdkProviderParams,
} from '../ui/server/aiReviewAdapter.ts';

type MockGenerateTextFn = NonNullable<AiSdkProviderParams['generateTextFn']>;

const SAMPLE_SNAPSHOT: ProjectSnapshot = {
  capturedAt: '2026-12-16T00:00:00.000Z',
  projectName: 'UnifiedAiReviewFixture',
  projectUuid: 'proj-unified-ai-001',
  boardName: 'Board1',
  netlistSource: 'jlceda_netlist_v2',
  schDrcPassed: true,
  schDrcStrictPassed: true,
  schDrcDegraded: false,
  schDrcItems: [],
  pcbDrcState: 'passed',
  pcbDrcItems: [],
  components: [
    {
      uniqueId: 'c-u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'MCU',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '3', name: 'PA0', net: 'SIG_A' },
      ],
    },
    {
      uniqueId: 'c-r1',
      designator: 'R1',
      partNumber: '10k',
      displayName: '10k',
      pins: [
        { number: '1', name: '1', net: '+3V3' },
        { number: '2', name: '2', net: 'SIG_A' },
      ],
    },
  ],
  nets: [
    { name: '+3V3', pins: [{ uniqueId: 'p-u1-1', designator: 'U1', pinNumber: '1', pinName: 'VDD' }, { uniqueId: 'p-r1-1', designator: 'R1', pinNumber: '1', pinName: '1' }] },
    { name: 'GND', pins: [{ uniqueId: 'p-u1-2', designator: 'U1', pinNumber: '2', pinName: 'VSS' }] },
    { name: 'SIG_A', pins: [{ uniqueId: 'p-u1-3', designator: 'U1', pinNumber: '3', pinName: 'PA0' }, { uniqueId: 'p-r1-2', designator: 'R1', pinNumber: '2', pinName: '2' }] },
  ],
  coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
};

test('non-DeepSeek providers run through ControlledLLMGateway + EvidenceVerifier and filter hallucinations', async () => {
  const aiCacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-ai-unified-'));
  try {
    const mockGenerateText = (async () => ({
      text: JSON.stringify({
        schemaVersion: '1.0',
        status: 'OK',
        summary: 'Reviewed schematic topology.',
        content: JSON.stringify({
          toolRequests: [],
          findings: [
            {
              id: 'AI-SCH-GROUNDED-1',
              stage: 'SCH',
              title: 'Check U1.PA0 pull-up behavior on SIG_A',
              category: 'electrical',
              severity: 'medium',
              designators: ['U1', 'R1'],
              pins: ['U1.PA0'],
              nets: ['SIG_A', '+3V3'],
              discoveryReason: 'R1 pulls SIG_A to +3V3',
              triggerCondition: 'Power-on reset before GPIO init',
              knownFacts: ['U1 pin 3 PA0 connects to SIG_A', 'R1 connects +3V3 to SIG_A'],
              missingFacts: ['External load impedance on SIG_A'],
              evidence: 'U1.PA0 connects to SIG_A with R1 10k pull-up to +3V3',
              legalAlternatives: ['Intentional boot strap pull-up'],
              impact: 'Minor static current if driven low',
              recommendedVerification: 'Confirm SIG_A boot state with multimeter',
            },
            {
              id: 'AI-SCH-HALLUCINATED-2',
              stage: 'SCH',
              title: 'Phantom U99 decoupling missing',
              category: 'electrical',
              severity: 'critical',
              designators: ['U99'],
              pins: ['U99.VCC'],
              nets: ['NET_DOES_NOT_EXIST'],
              discoveryReason: 'Fabricated component',
              triggerCondition: 'Always',
              knownFacts: [],
              missingFacts: [],
              evidence: 'U99 on NET_DOES_NOT_EXIST',
              legalAlternatives: [],
              impact: 'None',
              recommendedVerification: 'N/A',
            },
          ],
        }),
      }),
      finishReason: 'stop',
      usage: { inputTokens: 120, outputTokens: 80 },
      toolCalls: [],
    })) as unknown as MockGenerateTextFn;

    const provider = createAiSdkControlledProvider({
      providerId: 'gemini',
      modelId: 'gemini-2.5-flash',
      endpoint: 'https://generativelanguage.googleapis.com',
      model: {} as AiSdkLanguageModel,
      generateTextFn: mockGenerateText,
    });

    const review = await runDualEngineHardwareReview(SAMPLE_SNAPSHOT, {
      mode: 'deep',
      enableAiReview: true,
      aiStages: ['SCH'],
      maxAiRounds: 1,
      provider,
      aiCacheDir,
      modelIdForCache: 'gemini:gemini-2.5-flash',
      sourceOptions: { offlineOnly: true },
    });

    assert.equal(review.telemetry.aiExecuted, true);
    assert.ok(review.aiRejectedFindings.some((f) => f.id === 'AI-SCH-HALLUCINATED-2'));

    const uiResult = mapDualEngineFindingsForUi(review, { provider: 'gemini', model: 'gemini-2.5-flash' });
    assert.equal(uiResult.aiComplete, review.telemetry.aiComplete === true);
    assert.equal(uiResult.provider, 'gemini');
    assert.equal(uiResult.model, 'gemini-2.5-flash');
    assert.ok(uiResult.stats.droppedHallucinations >= 1);
    assert.ok(uiResult.findings.every((f) => f.source === 'ai-semantic'));
    assert.ok(uiResult.findings.every((f) => f.conclusion === 'RISK' || f.conclusion === 'UNKNOWN'));
    assert.ok(!uiResult.findings.some((f) => f.designators.includes('U99')));
  } finally {
    rmSync(aiCacheDir, { recursive: true, force: true });
  }
});

test('createAiSdkControlledProvider blocks responses containing toolCalls via ControlledLLMGateway', async () => {
  const aiCacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-ai-tools-'));
  try {
    const mockGenerateText = (async () => ({
      text: JSON.stringify({
        schemaVersion: '1.0',
        status: 'OK',
        summary: 'Attempted tool call',
        content: '{"findings":[]}',
      }),
      finishReason: 'tool-calls',
      usage: { inputTokens: 50, outputTokens: 20 },
      toolCalls: [{ toolName: 'exec', args: {} }],
    })) as unknown as MockGenerateTextFn;

    const provider = createAiSdkControlledProvider({
      providerId: 'anthropic',
      modelId: 'claude-3-5-sonnet-latest',
      endpoint: 'https://api.anthropic.com',
      model: {} as AiSdkLanguageModel,
      generateTextFn: mockGenerateText,
    });

    const review = await runDualEngineHardwareReview(SAMPLE_SNAPSHOT, {
      mode: 'deep',
      enableAiReview: true,
      aiStages: ['SCH'],
      maxAiRounds: 1,
      provider,
      aiCacheDir,
      modelIdForCache: 'anthropic:claude-3-5-sonnet-latest',
      sourceOptions: { offlineOnly: true },
    });

    assert.equal(review.aiFindings.length, 0);
    assert.ok(review.warnings.some((w) => /tool|gateway|blocked|failed/i.test(w)));
  } finally {
    rmSync(aiCacheDir, { recursive: true, force: true });
  }
});
