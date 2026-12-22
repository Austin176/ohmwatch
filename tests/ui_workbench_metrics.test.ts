// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildHighlightDesignators,
  formatStageCountSummary,
  getStageTabLabel,
  resolveScopedFinding,
  shouldClampFocusZoom,
  summarizeWorkbenchCounts,
} from '../ui/src/lib/workbenchMetrics.ts';
import type { Finding } from '../ui/src/types/workbench.ts';

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    ruleId: 'DS-LDO-INPUT-CAP-INSUFFICIENT',
    severity: 'high',
    stage: 'SCH',
    conclusion: 'FAIL',
    title: 'LDO input cap insufficient',
    designators: ['U3', 'C2', 'C7'],
    nets: ['+5V'],
    evidence: 'AMS1117 input rail +5V capacitance is 200nF < 1uF.',
    factSources: ['eda_direct'],
    authority: 'L1',
    ...overrides,
  };
}

describe('ui workbenchMetrics', () => {
  it('drops stale selectedFinding and highlight designators when switching boards or rescanning', () => {
    const rev1Finding = makeFinding({
      ruleId: 'DS-LDO-INPUT-CAP-INSUFFICIENT',
      designators: ['U3', 'C2', 'C7'],
      boardId: 'rev1-board',
    });
    const case2Findings: Finding[] = [
      makeFinding({
        ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
        designators: ['U1'],
        nets: ['VCC'],
        title: 'Voltage range exceeded',
        boardId: 'Board1',
      }),
      makeFinding({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        designators: ['U1', 'U2'],
        nets: ['UART_TX'],
        title: 'Cross voltage domain',
        boardId: 'Board1',
      }),
    ];

    const scopedAfterSwitch = resolveScopedFinding(rev1Finding, case2Findings, 'Board1');
    assert.equal(scopedAfterSwitch, null);
    assert.deepEqual(buildHighlightDesignators(null, scopedAfterSwitch), []);

    // Same board still resolves the active finding and highlights its designators
    const scopedSameBoard = resolveScopedFinding(case2Findings[1], case2Findings, 'Board1');
    assert.equal(scopedSameBoard?.ruleId, 'ELEC-CROSS-VOLTAGE-DOMAIN');
    assert.deepEqual(buildHighlightDesignators(null, scopedSameBoard), ['U1', 'U2']);
  });

  it('maps SYNC stage label to 一致性 / Consistency instead of 全流程', () => {
    assert.equal(getStageTabLabel('SYNC', 'zh'), '一致性');
    assert.equal(getStageTabLabel('SYNC', 'en'), 'Consistency');
    assert.notEqual(getStageTabLabel('SYNC', 'zh'), '全流程');
    assert.equal(getStageTabLabel('SCH', 'zh'), '原理图');
  });

  it('computes unified stage vs project counts and clear scope text', () => {
    const schFindings: Finding[] = [
      makeFinding({ ruleId: 'R1', conclusion: 'FAIL', stage: 'SCH' }),
      makeFinding({ ruleId: 'R2', conclusion: 'FAIL', stage: 'SCH' }),
      makeFinding({ ruleId: 'R3', conclusion: 'FAIL', stage: 'SCH' }),
      makeFinding({ ruleId: 'R4', conclusion: 'FAIL', stage: 'SCH' }),
      makeFinding({ ruleId: 'R5', conclusion: 'RISK', stage: 'SCH' }),
      makeFinding({ ruleId: 'R6', conclusion: 'RISK', stage: 'SCH' }),
      makeFinding({ ruleId: 'R7', conclusion: 'RISK', stage: 'SCH' }),
      makeFinding({ ruleId: 'R8', conclusion: 'RISK', stage: 'SCH' }),
    ];
    const gbrFindings: Finding[] = Array.from({ length: 8 }, (_, i) =>
      makeFinding({ ruleId: `GBR-${i + 1}`, conclusion: i < 6 ? 'FAIL' : 'RISK', stage: 'GBR' }),
    );
    const allFindings = [...schFindings, ...gbrFindings];

    const counts = summarizeWorkbenchCounts(allFindings, schFindings, 6);
    assert.equal(counts.projectTotal, 16);
    assert.equal(counts.stageTotal, 8);
    assert.equal(counts.stageFail, 4);
    assert.equal(counts.stageRisk, 4);
    assert.equal(counts.markerPartCount, 6);

    assert.equal(
      formatStageCountSummary('SCH', counts, 'zh'),
      '当前阶段 SCH 8 项（FAIL 4 / RISK 4） · 全工程 16 项',
    );
    assert.equal(
      formatStageCountSummary('SCH', counts, 'en'),
      'SCH 8 (FAIL 4 / RISK 4) · Project 16',
    );
  });

  it('clamps focus zoom only when multi-part focus zooms out smaller than fit-to-window', () => {
    assert.equal(shouldClampFocusZoom(20, 48), true);
    assert.equal(shouldClampFocusZoom(48, 48), false);
    assert.equal(shouldClampFocusZoom(120, 48), false);
    assert.equal(shouldClampFocusZoom(20, 0), false);
  });
});
