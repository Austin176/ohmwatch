// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBalanceTriColumns,
  classifyModuleRunStatus,
  classifyRunError,
  formatEnergyJoules,
  normalizeRigorState,
  rigorBadgeClass,
  rigorStateLabel,
  summarizeAutoLabHeader,
  summarizeDashboardConclusions,
  summarizeSignoffTrack,
} from '../ui/src/components/workspace/autoLabDisplay.ts';
import type { DeviceDomain } from '../ui/src/lib/deviceDomain.ts';
import type { Evidence } from '../ui/src/lib/modelProof.ts';
import type { Signoff } from '../ui/src/lib/signoff.ts';
import type { Finding, ReviewStage, StageExecutionSummary } from '../ui/src/types/workbench.ts';

describe('ui rigor display helpers', () => {
  it('isolates UNKNOWN with slate-blue --unknown tokens and never mixes --warn or --danger', () => {
    assert.equal(normalizeRigorState('PASS'), 'PASS');
    assert.equal(normalizeRigorState('FAIL'), 'FAIL');
    assert.equal(normalizeRigorState('RISK'), 'RISK');
    assert.equal(normalizeRigorState('warn'), 'RISK');
    assert.equal(normalizeRigorState('UNKNOWN'), 'UNKNOWN');
    assert.equal(normalizeRigorState('NOT_RUN'), 'UNKNOWN');
    assert.equal(normalizeRigorState(undefined), 'UNKNOWN');
    assert.equal(normalizeRigorState('NOT_APPLICABLE'), 'NOT_APPLICABLE');
    assert.equal(normalizeRigorState('N/A'), 'NOT_APPLICABLE');

    const unknownCls = rigorBadgeClass('UNKNOWN');
    assert.match(unknownCls, /--unknown/);
    assert.doesNotMatch(unknownCls, /--warn/);
    assert.doesNotMatch(unknownCls, /--danger/);

    assert.match(rigorBadgeClass('RISK'), /--warn/);
    assert.match(rigorBadgeClass('FAIL'), /--danger/);
    assert.match(rigorBadgeClass('PASS'), /--ok/);
    assert.match(rigorBadgeClass('NOT_APPLICABLE'), /--na/);
    assert.equal(rigorStateLabel('NOT_APPLICABLE'), 'N/A');
  });

  it('classifies solver timeouts and unverified endpoints as UNKNOWN rather than FAIL', () => {
    const timeout = classifyRunError('mod1 · ngspice 超时');
    assert.equal(timeout.state, 'UNKNOWN');
    assert.equal(timeout.reasonLabel, '求解超时');

    const endpoint = classifyRunError('mod2 · 瞬态波形不完整或终点无法核实 · 假设 5 V');
    assert.equal(endpoint.state, 'UNKNOWN');
    assert.equal(endpoint.reasonLabel, '终点未核实');

    const incompleteCycles = classifyRunError('Error: 未完整采样500次平台和关断');
    assert.equal(incompleteCycles.state, 'UNKNOWN');

    const missingProbe = classifyRunError('mod3 · 测点缺失');
    assert.equal(missingProbe.state, 'UNKNOWN');

    const provenOverRating = classifyRunError('Error: 原图工况超出额定电压或功率');
    assert.equal(provenOverRating.state, 'FAIL');

    const provenDcViolation = classifyRunError('直流模型越界 · U1 输出电流 3.2 A 超过 2 A');
    assert.equal(provenDcViolation.state, 'FAIL');

    const modTimeout = classifyModuleRunStatus({
      errors: ['m1 · ngspice 超时'],
      skipped: false,
      solved: false,
      diagnostic: false,
    });
    assert.equal(modTimeout.state, 'UNKNOWN');
    assert.equal(modTimeout.overlaySeverity, 'unknown');

    const modFail = classifyModuleRunStatus({
      errors: ['Error: 台架超额定'],
      skipped: false,
      solved: false,
      diagnostic: false,
    });
    assert.equal(modFail.state, 'FAIL');
    assert.equal(modFail.overlaySeverity, 'fail');

    const modDiag = classifyModuleRunStatus({
      errors: [],
      skipped: false,
      solved: true,
      diagnostic: true,
    });
    assert.equal(modDiag.state, 'UNKNOWN');
    assert.match(modDiag.label, /UNKNOWN/);
  });

  it('builds AutoLab ternary denominator and 4 core coverage capsules with extrapolation flags', () => {
    const summary = summarizeAutoLabHeader({
      converged: 6,
      attempted: 8,
      planned: 10,
      skipped: 2,
      diagnostic: 1,
      runErrors: ['m7 · ngspice 超时', 'Error: 台架超额定'],
      metrics: {
        实际求解涉及元件: { n: 18, d: 24 },
        '额定直流域实接（不含温漂外推）': { n: 4, d: 24 },
        '额定直流域实接（含高温外推的型号）': { n: 2, d: 24 },
        无标称校验证据: { n: 12, d: 24 },
      },
    });

    assert.equal(summary.denominator.label, '收敛 6 / 尝试 8 / 计划 10');
    assert.equal(summary.capsules.length, 4);
    assert.equal(summary.stateCounts.FAIL, 1);
    assert.equal(summary.stateCounts.RISK, 5);
    assert.equal(summary.stateCounts.UNKNOWN, 6);

    const [statesCap, partsCap, extrapCap, gapsCap] = summary.capsules;
    assert.equal(statesCap.id, 'states');
    assert.equal(statesCap.tone, 'FAIL');
    assert.equal(partsCap.value, '18/24');
    assert.equal(extrapCap.tone, 'RISK');
    assert.match(extrapCap.value, /外推 2/);
    assert.equal(gapsCap.tone, 'UNKNOWN');
    assert.match(gapsCap.value, /缺证 12\/24/);
    assert.match(gapsCap.value, /跳过 2/);

    const verifiedRows: Evidence[] = [
      {
        ref: 'R1',
        part: 'RC0201FR-0710KL',
        scope: 'dc',
        source: 'https://example.invalid',
        status: 'PASS',
        reason: 'ok',
        checks: 100,
        cases: ['m1 op'],
      },
      {
        ref: 'R2',
        part: 'RC0201FR-071KL',
        scope: 'dc',
        source: 'https://example.invalid',
        status: 'UNKNOWN',
        reason: 'gap',
        checks: 0,
        cases: [],
      },
    ];
    const qualified = summarizeAutoLabHeader({
      converged: 10,
      attempted: 10,
      planned: 10,
      skipped: 0,
      diagnostic: 0,
      runErrors: [],
      verified: verifiedRows,
      metrics: {
        实际求解涉及元件: { n: 2, d: 2 },
        '额定直流域实接（不含温漂外推）': { n: 1, d: 2 },
        '额定直流域实接（含高温外推的型号）': { n: 0, d: 2 },
        无标称校验证据: { n: 0, d: 2 },
      },
    });
    assert.equal(qualified.stateCounts.PASS, 1);
    assert.equal(qualified.stateCounts.UNKNOWN, 1);
    assert.equal(qualified.capsules[2].tone, 'PASS');
    assert.match(qualified.capsules[2].value, /无外推 1\/2/);
  });

  it('summarizes 1000 h endurance dual-track signoff with energy, voltage and missing-gap chips', () => {
    const life: Signoff[] = [
      {
        ref: 'R12',
        part: 'RC0201FR-0710KL',
        source: 'https://example.invalid#page=8',
        detail: '1000 h 电激励通过，非全域签核',
        status: 'PASS',
        fullSignoff: 'UNKNOWN',
        cycles: 500,
        energyJ: [134800, 135200, 134900, 135100],
        missing: ['应力前后同件阻值', '湿热与热冲击试验', '实装温升与热阻抗'],
      },
      {
        ref: 'R15',
        part: 'RC0201FR-0710KL',
        source: 'https://example.invalid#page=8',
        detail: '1000 h 电激励通过，非全域签核',
        status: 'PASS',
        fullSignoff: 'UNKNOWN',
        cycles: 500,
        energyJ: [134800, 135200],
        missing: ['湿热与热冲击试验', '实测高频寄生及适用带宽'],
      },
    ];
    const stress: DeviceDomain[] = [
      {
        ref: 'R12',
        part: 'RC0201FR-0710KL',
        status: 'PASS',
        detail: '5s pulse ok',
        fullSignoff: 'UNKNOWN',
        points: 1560,
        volts: 50,
        joules: 1.25,
        source: 'https://example.invalid#page=9',
        seriesHash: 'abc',
      },
    ];

    const summary = summarizeSignoffTrack(life, stress);
    assert.equal(summary.bannerLabel, '仅 1000 h 电激励 · 非全域签核 (UNKNOWN)');
    assert.equal(summary.electricalStatus, 'PASS');
    assert.equal(summary.electricalPass, 2);
    assert.equal(summary.fullSignoffStatus, 'UNKNOWN');
    assert.equal(summary.fullSignoffPass, 0);
    assert.match(summary.energyChip, /134\.8–135\.2 kJ/);
    assert.match(summary.voltageChip, /50 V/);
    assert.deepEqual(summary.missingChips, [
      '应力前后同件阻值',
      '湿热与热冲击试验',
      '实装温升与热阻抗',
      '实测高频寄生及适用带宽',
    ]);
    assert.equal(summary.items[0].stressVoltageText, '50 V');
    assert.equal(summary.items[0].stressEnergyText, '1.25 J');
    assert.equal(summary.items[1].stressVoltageText, '—');
    assert.equal(formatEnergyJoules([]), 'UNKNOWN');
  });

  it('separates stimulus (V/A), power (W/J), and assumptions (Ohm/%) into distinct columns', () => {
    const tri = buildBalanceTriColumns({
      watts: 1.25,
      current: 0.25,
      errorW: 0.0001,
      beadLoss: 0.012,
      portLoss: 0.42,
      faultW: 0,
      domainOhms: 1000,
      loadOhms: 500,
      ports: [{ ref: 'U1', net: 'VDD_3V3', volts: 3.3, watts: 0.01089 }],
      bias: [
        {
          net: 'VREFDQ',
          rail: 'VDDQ',
          volts: 0.6,
          ratio: 0.5,
          pins: ['U2.VREFDQ'],
          refs: ['R1', 'R2'],
          watts: 0.00072,
        },
        {
          net: 'BIAS_UNREF',
          rail: 'VDD_AUX',
          volts: 0,
          ratio: undefined,
          pins: [],
          refs: ['R3'],
          watts: 0,
        },
      ],
      rails: [{ net: 'VDD_3V3', volts: 3.3, loadW: 0.02178 }],
    });

    assert.match(tri.summary.stimulus, /A/);
    assert.doesNotMatch(tri.summary.stimulus, /[WΩ%]/);
    assert.match(tri.summary.power, /W/);
    assert.doesNotMatch(tri.summary.power, /[Ω%]/);
    assert.match(tri.summary.assumption, /Ω/);
    assert.doesNotMatch(tri.summary.assumption, /[VW]/);

    assert.match(tri.ports[0].stimulus, /3\.3 V \/ 0\.0033 A/);
    assert.match(tri.ports[0].power, /W/);
    assert.match(tri.ports[0].assumption, /1000 Ω/);

    assert.match(tri.bias[0].stimulus, /0\.6 V/);
    assert.match(tri.bias[0].power, /W/);
    assert.match(tri.bias[0].assumption, /50%/);
    assert.match(tri.bias[1].assumption, /UNKNOWN/);
  });

  it('computes honest DashboardView conclusion counts including isolated UNKNOWN and unverified stages', () => {
    const findings: Finding[] = [
      { ruleId: 'R-FAIL', severity: 'critical', conclusion: 'FAIL', title: 'Short', designators: ['U1'], nets: ['GND'] },
      { ruleId: 'R-RISK', severity: 'high', conclusion: 'RISK', title: 'Derating', designators: ['C1'], nets: ['5V'] },
      { ruleId: 'R-UNK1', severity: 'medium', conclusion: 'UNKNOWN', title: 'Missing rail', designators: ['U2'], nets: ['VIN'] },
      { ruleId: 'R-UNK2', severity: 'info', title: 'Implicit unknown', designators: [], nets: [] },
      { ruleId: 'R-PASS', severity: 'info', conclusion: 'PASS', title: 'Verified', designators: ['R1'], nets: ['3V3'] },
      { ruleId: 'R-NA', severity: 'info', conclusion: 'NOT_APPLICABLE', title: 'Skipped', designators: [], nets: [] },
    ];
    const stageSummaries: Partial<Record<ReviewStage, StageExecutionSummary>> = {
      SCH: { stage: 'SCH', runState: 'COMPLETED', conclusion: 'FAIL', findingsCount: 2 },
      PCB: { stage: 'PCB', runState: 'COMPLETED', conclusion: 'UNKNOWN', findingsCount: 1 },
      GBR: { stage: 'GBR', runState: 'NOT_RUN', conclusion: 'UNKNOWN', findingsCount: 0 },
      SYNC: { stage: 'SYNC', runState: 'COMPLETED', conclusion: 'PASS', findingsCount: 0 },
    };

    const summary = summarizeDashboardConclusions(findings, stageSummaries);
    assert.equal(summary.fail, 1);
    assert.equal(summary.risk, 1);
    assert.equal(summary.unknown, 2);
    assert.equal(summary.pass, 1);
    assert.equal(summary.na, 1);
    assert.equal(summary.stageUnknown, 2);
    assert.equal(summary.totalFindings, 6);

    const empty = summarizeDashboardConclusions([]);
    assert.equal(empty.pass, 0);
    assert.equal(empty.unknown, 0);
  });
});
