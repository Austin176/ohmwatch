// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalFindingConclusion, classifyFindingTier, partitionFindingsByTier } from '../ui/src/lib/findingTiers.ts';
import type { Finding } from '../ui/src/types/workbench.ts';

function baseFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
    severity: 'high',
    title: 'Test finding',
    designators: ['U1'],
    nets: ['3V3'],
    conclusion: 'FAIL',
    authority: 'L0',
    evidence: 'VCC connected to 3V3 (below 4.5V min).',
    factSources: ['eda_direct'],
    ...overrides,
  };
}

describe('findingTiers', () => {
  it('classifies AI inferred findings separately even when conclusion is FAIL', () => {
    assert.equal(classifyFindingTier(baseFinding({ source: 'ai-semantic' })), 'ai_inferred');
    assert.equal(classifyFindingTier(baseFinding({ ruleId: 'AI-POWER-CHECK' })), 'ai_inferred');
  });

  it('requires closed evidence and hard authority/stage for hard_fail', () => {
    assert.equal(classifyFindingTier(baseFinding({ authority: 'L0' })), 'hard_fail');
    assert.equal(classifyFindingTier(baseFinding({ authority: 'L1' })), 'hard_fail');
    assert.equal(classifyFindingTier(baseFinding({ authority: 'L2', stage: 'SYNC' })), 'hard_fail');
    assert.equal(classifyFindingTier(baseFinding({ authority: 'L2', stage: 'GBR' })), 'hard_fail');

    assert.equal(classifyFindingTier(baseFinding({ evidence: '   ' })), 'advisory_notice');
    assert.equal(classifyFindingTier(baseFinding({ factSources: [] })), 'advisory_notice');
    assert.equal(classifyFindingTier(baseFinding({ authority: 'L2', stage: 'SCH' })), 'advisory_notice');
    assert.equal(classifyFindingTier(baseFinding({ conclusion: 'RISK' })), 'advisory_notice');
    assert.equal(classifyFindingTier(baseFinding({ conclusion: 'UNKNOWN' })), 'advisory_notice');
  });

  it('keeps findings without a conclusion under UNKNOWN regardless of severity', () => {
    for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
      const finding = baseFinding({ severity, conclusion: undefined });
      assert.equal(canonicalFindingConclusion(finding), 'UNKNOWN');
      assert.equal(classifyFindingTier(finding), 'advisory_notice');
    }
  });

  it('partitions findings into the 3 display tiers', () => {
    const result = partitionFindingsByTier([
      baseFinding({ ruleId: 'HARD-1' }),
      baseFinding({ ruleId: 'AI-1' }),
      baseFinding({ ruleId: 'ADV-1', authority: 'L3', stage: 'PCB' }),
      baseFinding({ ruleId: 'NO-EV-1', evidence: '' }),
    ]);

    assert.deepEqual(result.hardFails.map((f) => f.ruleId), ['HARD-1']);
    assert.deepEqual(result.aiInferred.map((f) => f.ruleId), ['AI-1']);
    assert.deepEqual(result.advisoriesAndNotices.map((f) => f.ruleId), ['ADV-1', 'NO-EV-1']);
  });
});
