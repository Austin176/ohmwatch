// SPDX-License-Identifier: AGPL-3.0-only
import type { DualEngineReviewResult } from '../ai/dualEngineReview.ts';
import { assessReviewStatus, schematicDrcLabel } from '../analyzer/reviewStatus.ts';
import type { AuditCoverage, AuditFinding } from '../analyzer/rules.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/builtinProfiles.ts';
import type { UncoveredIcGap } from '../datasheet/draftValidator.ts';
import type { ResolvedBoardPolicy } from '../policy/boardPolicy.ts';

import type { SimulationPreflight } from '../application/simulationPreflight.ts';

export interface ScanReportData {
  simulationPreflight?: SimulationPreflight;
  tool: string; version: string; mode: string;
  project: {
    name: string; uuid?: string; boardName?: string; capturedAt: string; netlistSource: string;
    schDocumentState?: 'available' | 'not_available' | 'unknown';
    formatValidationProblems: number; formatValidationWarnings?: number;
    componentCount: number; netCount: number;
    nativeDrcExecuted?: boolean; schDrcPassed: boolean; schDrcStrictPassed?: boolean; schDrcDegraded?: boolean; schDrcItemCount: number;
    pcbDrcState: string; pcbDrcApiFailures?: string[]; pcbDrcCount: number;
    coverage?: { boardsTotal: number; boardsScanned: number; pagesTotal: number; pagesScanned: number };
  };
  semanticModel: {
    vendor: string; model: string; durationMs: number;
    acceptedCount: number; hallucinationDroppedCount: number; unrelatedNetDroppedCount?: number;
  } | null;
  semanticError?: string | null;
  aiReview?: {
    findings: DualEngineReviewResult['aiFindings']; warnings: string[];
    crossReviewNotes: DualEngineReviewResult['crossReviewNotes']; telemetry: DualEngineReviewResult['telemetry'];
  };
  coverage?: AuditCoverage;
  uncoveredIcs?: UncoveredIcGap[];
  activePolicy?: Omit<ResolvedBoardPolicy, 'source'> & {
    source: ResolvedBoardPolicy['source'] | 'custom' | 'project-file' | 'auto-profiled';
  };
  summary: {
    total: number; deterministicCount: number; semanticCount: number;
    critical: number; high: number; medium: number; low: number; autoFixable: number;
  };
  findings: AuditFinding[];
}

export function summarizeRules(coverage: AuditCoverage) {
  const conclusions = { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
  const execution = { NOT_RUN: 0, UNSUPPORTED: 0 };
  for (const row of coverage.ruleEvaluations ?? []) {
    if (row.runState === 'UNSUPPORTED') execution.UNSUPPORTED++;
    else if (row.runState === 'NOT_RUN' || row.conclusion === 'NOT_RUN') execution.NOT_RUN++;
    else conclusions[row.conclusion ?? 'UNKNOWN']++;
  }
  const stages = Object.fromEntries((['SCH', 'PCB', 'GBR', 'SYNC'] as const).map(key => {
    const stage = coverage.stageSummaries?.[key];
    return [key, stage?.runState === 'COMPLETED' ? stage.conclusion : stage?.runState ?? 'UNKNOWN'];
  }));
  return { conclusions, execution, stages };
}

const REVIEW_LABELS = {
  ISSUES_FOUND: '发现问题',
  INCOMPLETE: '审查不完整',
  REVIEW_REQUIRED: '需要人工复核',
  NO_KNOWN_FINDINGS: '已执行检查未发现已知问题',
};
const shortHash = (h?: string) => h?.slice(0, 12) ?? 'N/A';

export function renderScanMarkdown(report: ScanReportData, options?: { verbose?: boolean }): string {
  const { project: proj, coverage: cov, summary: sum } = report;
  const offline = report.mode === 'offline-readonly' || proj.nativeDrcExecuted === false || (proj.netlistSource === 'epro2_schema' && proj.schDrcDegraded);
  const schDrcLabel = proj.schDocumentState === 'not_available' ? 'NOT_APPLICABLE' : offline ? 'NOT_RUN' : schematicDrcLabel(proj);
  const hasNativeResult = schDrcLabel === 'PASS' || schDrcLabel === 'FAIL';
  const strictSuffix = hasNativeResult && proj.schDrcStrictPassed !== undefined ? ` · 严格模式 \`${proj.schDrcStrictPassed ? 'PASS' : 'FAIL'}\`` : '';
  const schDegradedSuffix = schDrcLabel === 'UNKNOWN' ? ' · 未执行原生 DRC' : hasNativeResult && proj.schDrcDegraded ? '（⚠️ 详细模式调用失败，已降级为布尔模式）' : '';
  const warnSuffix = proj.formatValidationWarnings !== undefined ? ` / 警告 ${proj.formatValidationWarnings} 项` : '';
  const formatLabel = offline ? '格式检查 NOT_RUN' : '格式错误 ' + proj.formatValidationProblems + ' 项' + warnSuffix;
  const review = assessReviewStatus(proj, report.findings, cov);

  const lines: string[] = [
    `# OhmWatch 硬件工程审查报告 — ${proj.name}`, '',
    `- **工具版本**：\`${report.tool} v${report.version}\` (\`${report.mode}\`)`,
    `- **采集时间**：\`${proj.capturedAt}\``,
    `- **工程规模**：器件 ${proj.componentCount} 个 · 网络 ${proj.netCount} 条（网表源：\`${proj.netlistSource}\`）`,
    `- **嘉立创原生 DRC**：原理图 \`${schDrcLabel}\` (${proj.schDrcItemCount} 项${strictSuffix}${schDegradedSuffix}) · PCB \`${proj.pcbDrcState === 'skipped' ? 'NOT_RUN' : proj.pcbDrcState}\` (${proj.pcbDrcCount} 项违规) · ${formatLabel}`,
    `- **审查状态**：${REVIEW_LABELS[review.state]}（\`${review.state}\`）`,
    `- **采集缺口**：${review.collectionIssues.join(', ') || '无已知缺口'}`,
    `- **证据缺口**：${review.evidenceGaps.join(', ') || '无已知缺口'}；豁免 ${review.waivedCount} 项`,
    `> 审查结果不构成打样许可或硬件安全认证，须结合设计意图、布局、热设计和实测进行工程复核。`,
  ];

  if (cov?.ruleEvaluations) {
    const { conclusions, execution, stages } = summarizeRules(cov);
    const counts = (values: Record<string, string | number>) =>
      Object.entries(values).map(([k, v]) => (k === 'NOT_APPLICABLE' ? 'N/A' : k) + '=' + v).join(' · ');
    lines.push('- 规则结论 ' + counts(conclusions), '- 执行状态 ' + counts(execution), '- 阶段 ' + counts(stages));
  }
  if (offline) lines.push('> 离线审查，原生 DRC 与格式检查未执行。缺层或缺证据无法确认通过，未签核。');

  if (proj.coverage) {
    const c = proj.coverage;
    const pages = proj.schDocumentState === 'not_available' ? 'N/A（源归档无原理图页）' : `${c.pagesScanned}/${c.pagesTotal}`;
    lines.push(`- **采集覆盖范围**：板 ${c.boardsScanned}/${c.boardsTotal} · 原理图页 ${pages}`);
  }
  if (proj.pcbDrcApiFailures?.length) lines.push(`- **PCB 采集接口异常**：${proj.pcbDrcApiFailures.join('；')}`);

  if (cov?.stageSummaries) {
    lines.push('', '## 分阶段审查结论与版本追溯', '', '| 阶段 | 执行状态 | 结论 | 发现问题数 | 说明 |', '| :---: | :---: | :---: | :---: | --- |');
    for (const st of ['SCH', 'PCB', 'GBR', 'SYNC'] as const) {
      const s = cov.stageSummaries[st];
      if (s) lines.push(`| \`${st}\` | \`${s.runState}\` | \`${s.conclusion}\` | ${s.findingsCount} | ${(s.errorMessage || s.staleReason || s.coverageNote || '—').replace(/\|/g, '/')} |`);
    }
    if (cov.overallReleaseVerdict) {
      const ov = cov.overallReleaseVerdict;
      lines.push('', `- **综合发布判定**：\`${ov.status}\`（${ov.message}）`);
      if (ov.blockingStages.length) lines.push(`- **阻断阶段**：${ov.blockingStages.join(', ')}`);
      if (ov.unverifiedStages.length) lines.push(`- **未验证阶段**：${ov.unverifiedStages.join(', ')}`);
      lines.push('> 能力边界声明：本结论仅基于已执行阶段与可用证据，不保证打样成功或覆盖未检出风险。');
    }
    if (cov.provenance) {
      const p = cov.provenance;
      lines.push(`- **版本追溯**：解析器 \`${p.parserVersion}\` · 工艺配置 \`${p.fabProfileId ?? '未指定'}${p.fabProfileVersion ? `@${p.fabProfileVersion}` : ''}\` · 导出链声明 \`${p.gerberExportTrust}\``);
      if (p.provenanceNote) lines.push(`- **来源说明**：${p.provenanceNote}`);
    }
    if (cov.stageHashes) {
      const sh = cov.stageHashes;
      lines.push(`- **输入内容哈希**：SCH=\`${shortHash(sh.schHash)}\` · PCB=\`${shortHash(sh.pcbHash)}\` · GBR=\`${shortHash(sh.gbrHash)}\` · 工艺=\`${shortHash(sh.processHash)}\` · 规则集=\`${shortHash(sh.rulesVersionHash)}\``);
    }
  }

  if (report.semanticModel) {
    const sm = report.semanticModel;
    const unrelatedNote = sm.unrelatedNetDroppedCount ? `，其中无关网络 ${sm.unrelatedNetDroppedCount} 项` : '';
    lines.push(`- **AI 语义引擎**：\`${sm.vendor} / ${sm.model}\`（采纳 ${sm.acceptedCount} 项，拦截无效证据 ${sm.hallucinationDroppedCount} 项${unrelatedNote}，耗时 ${sm.durationMs}ms）`);
  } else if (report.semanticError) {
    lines.push('', `> ⚠️ **AI 语义层未执行（已安全降级）**：${report.semanticError}`, '> 本报告仅包含 Layer 1 / 1.5 确定性审查结果。');
  }

  if (report.aiReview) {
    const ai = report.aiReview;
    lines.push('', '## AI 独立审查（建议复核，不参与自动修复）', '', `模型执行：${ai.telemetry.aiExecuted ? '是' : '否'}；Token：${ai.telemetry.totalTokensUsed}；工具：${ai.telemetry.toolCallCount}`,
      ...ai.warnings.map((w) => `- ${w}`));
    for (const f of ai.findings.filter((x) => x.verificationStatus !== 'REJECTED')) {
      lines.push('', `- **${f.verificationStatus} · ${f.title}** (${f.designators.join(', ')})`, `  - 依据：${f.verificationBasis.join('；')}`, `  - 后续验证：${f.recommendedVerification}`);
    }
    for (const n of ai.crossReviewNotes) lines.push(`- 规则复核（不删除原告警）：${n.ruleId} · ${n.assessment} · ${n.rationale}`);
  }

  const waived = cov?.waivedFindings ?? [];
  if (report.activePolicy && (report.activePolicy.source !== 'default' || waived.length > 0)) {
    const { source, policyPath, presetName, policy: p } = report.activePolicy;
    const srcLabel = policyPath ? `${source} (\`${policyPath}\`)` : `${source} (\`${presetName ?? p.preset ?? 'custom'}\`)`;
    lines.push('', `> 📋 **当前生效板型策略**：${srcLabel} · 电容降额 \`${p.rules.capDeratingFactor}x\` · I2C 上拉 \`${p.rules.i2cPullupPolicy}\` · SMT 降本提示 \`${p.rules.smtExtendedCheck ? '开' : '关'}\` · 自动修复封装 \`${p.autofix.preferredPackage}\` / I2C \`${p.autofix.i2cPullupValue}\` / 落点 \`${p.autofix.placementMode}\``);
    if (waived.length) {
      lines.push('', `### ⚠️ 已人工豁免告警（Waivers：${waived.length} 项，强制公示）`, '', '| 规则 ID | 原始级别/结论 | 涉事对象/网络 | 豁免理由 |', '| --- | --- | --- | --- |');
      for (const w of waived) {
        const subj = [w.boardId, ...w.designators, ...w.nets].filter(Boolean).join(', ') || w.waiver.target;
        const orig = [w.originalSeverity?.toUpperCase(), w.originalAuthority, w.originalConclusion].filter(Boolean).join(' / ') || '-';
        lines.push(`| \`${w.ruleId}\` | \`${orig}\` | \`${subj}\` | ${w.waiver.reason} |`);
      }
    }
  }

  if (cov) {
    const hasTable = cov.unknownRailNets.length > 0 || cov.unknownSupplySpecs.length > 0 || cov.unknownCapRated.length > 0 || Boolean(cov.unknownMinVoltage?.length);
    if (cov.netlistUnavailable || hasTable || cov.missingOperatingConditions?.length || Boolean(cov.datasheetLoadWarnings?.length)) {
      lines.push('', '## 评估覆盖范围与盲区声明', '');
      if (cov.netlistUnavailable) lines.push('> ⚠️ **网表不可用（`canvas_fallback`）**：已跳过孤立器件检测以避免误报，且电源/跨压域/耐压/I2C 等依赖连通性的规则未评估。', '');
      if (hasTable) {
        lines.push('| 项目 | 数量 | 明细 | 影响 |', '| --- | --- | --- | --- |',
          `| 电压未知的电源网络 | ${cov.unknownRailNets.length} | ${cov.unknownRailNets.join(', ') || '-'} | 过压/欠压与跨电压域规则未评估 |`,
          `| 未能解析的供电规格 | ${cov.unknownSupplySpecs.length} | ${cov.unknownSupplySpecs.join(', ') || '-'} | 供电范围规则未评估 |`,
          `| 未标注耐压的电容 | ${cov.unknownCapRated.length} | ${cov.unknownCapRated.join(', ') || '-'} | 电容耐压降额规则未评估 |`);
        if (cov.unknownMinVoltage?.length) lines.push(`| 最小工作电压未知（仅查过压） | ${cov.unknownMinVoltage.length} | ${cov.unknownMinVoltage.join(', ')} | 欠压规则未评估 |`);
      }
      if (cov.datasheetLoadWarnings?.length) lines.push('', `- **自定义规格书加载告警**：${cov.datasheetLoadWarnings.join('；')}`);
      if (cov.deviceCoverage?.totalActiveIcs) {
        const dc = cov.deviceCoverage;
        lines.push('', `- **主动 IC 知识覆盖率**：已覆盖 ${dc.matchedBuiltinVerified + (dc.matchedBuiltinCited ?? 0) + dc.matchedProjectApproved + dc.matchedUserLibrary}/${dc.totalActiveIcs} 颗（内置已验证 ${dc.matchedBuiltinVerified} · 内置待验证 ${dc.matchedBuiltinCited ?? 0} · 项目审批 ${dc.matchedProjectApproved} · 用户库 ${dc.matchedUserLibrary} · 未匹配 ${dc.unmatched}）`);
      }
      if (cov.missingOperatingConditions?.length) lines.push('', `- **关键缺失工作条件（已聚合）**：${cov.missingOperatingConditions.join('；')}`);
    }
  }

  if (report.uncoveredIcs?.length) {
    lines.push('', '## 未收录芯片规格书缺口（可交给 AI 读原厂 PDF 编译为确定性规则）', '',
      `以下主动 IC 尚未被内置 ${BUILTIN_DATASHEET_PROFILES.length} 款或已审批规格书覆盖。你可以把原厂 PDF 数据手册交给支持 \`SKILL.md\` 的 AI 客户端，提取带原文引用的 \`datasheets/*.json\` 草案并经 \`datasheet validate\` / \`approve\` 永久纳入确定性审查：`, '',
      '| 位号 | 型号 | 封装 | 引脚数 | 建议草案路径 |', '| --- | --- | --- | :---: | --- |',
      ...report.uncoveredIcs.map((g) => `| \`${g.designator}\` | \`${g.partNumber}\` | ${g.footprint ?? '-'} | ${g.pinCount} | \`${g.suggestedFileName}\` |`));
  }

  const countBy = (pred: (f: AuditFinding) => boolean) => report.findings.filter(pred).length;
  const confirmedFailCount = countBy((f) => f.conclusion === 'FAIL');
  const hasAnyUnknownOrUncovered = Boolean(cov?.netlistUnavailable || cov?.unknownRailNets.length || cov?.unknownSupplySpecs.length || cov?.unknownCapRated.length || report.uncoveredIcs?.length);

  lines.push('', '## 风险统计汇总', '', '| 总计 | Critical | High | Medium | Low | 支持 CLI 自动修复 |', '| --- | --- | --- | --- | --- | --- |',
    `| **${sum.total}** | ${sum.critical} | ${sum.high} | ${sum.medium} | ${sum.low} | ${sum.autoFixable} |`, '',
    `- **结论分层**：已确认错误 (FAIL) ${confirmedFailCount} 项 · 潜在风险 (RISK) ${countBy((f) => f.conclusion === 'RISK')} 项 · 工程建议 (L3) ${countBy((f) => f.authority === 'L3')} 项 · 采购/制造建议 (L4) ${countBy((f) => f.authority === 'L4')} 项`,
    '', '## 审查问题明细', '');

  if (!report.findings.length) {
    lines.push(hasAnyUnknownOrUncovered ? '在当前证据和已完成的检查范围内，未发现明确电气违规，仍存在未验证的项目。' : '未检出电气安全、规格书约束或 DFM 违规项。');
    if (!options?.verbose) return lines.join('\n') + '\n';
  } else if (confirmedFailCount === 0 && hasAnyUnknownOrUncovered) {
    lines.push('> ℹ️ 在当前证据和已完成的检查范围内，未发现明确电气违规，仍存在未验证的项目。', '');
  }

  report.findings.forEach((f, idx) => {
    lines.push(`### ${idx + 1}. [${[f.severity.toUpperCase(), f.authority, f.conclusion, f.waiverStatus === 'stale' && '豁免已失效'].filter(Boolean).join(' | ')}] \`${f.ruleId}\` — ${f.title}`);
    if (f.designators.length) lines.push(`- **涉事器件**：\`${f.designators.join(', ')}\``);
    if (f.relatedParts?.length) lines.push(`- **关联料号**：\`${f.relatedParts.join(', ')}\``);
    if (f.objectTypes?.length) lines.push(`- **涉事对象类型**：\`${f.objectTypes.join(', ')}\``);
    if (f.nets.length) lines.push(`- **涉事网络/引脚**：\`${f.nets.join(', ')}\``);
    lines.push(`- **判定依据**：${f.evidence}`, `- **修改建议**：${f.suggestion}`);
    if (f.assumptions) lines.push(`- **适用前提/限定**：${f.assumptions}`);
    if (f.manualCheckStep) lines.push(`- **人工复核步骤**：${f.manualCheckStep}`);
    if (f.datasheetUrl) lines.push(`- **器件规格书**：[查看立创/官方 Datasheet](${f.datasheetUrl})`);
    lines.push(`- **受控自动修复**：${f.autoFixable ? '支持 (`plan -> approve -> apply`)' : '需人工设计决策'}`, '');
  });

  if (cov?.engineeringResults?.length) {
    const shown = cov.engineeringResults.filter(r => r.conclusion !== 'NOT_RUN');
    const omitted = cov.engineeringResults.length - shown.length;
    lines.push('## 工况与拓扑核验', '', '未执行 ' + omitted + ' 项 (NOT_RUN)。各项仅对所列工况有效。', '');
    for (const r of shown) {
      lines.push('- `' + r.ruleId + '@' + r.ruleVersion + '` **' + r.conclusion + '** ' + (r.disposition ? r.disposition + ' ' : '') +
        [r.boardName || r.boardId, ...r.designators, ...r.nets].filter(Boolean).join(' / ') + ' — ' + r.detail + ' · ' + r.source +
        (r.inputs ? ' ' + JSON.stringify(r.inputs) : ''));
    }
    lines.push('');
  }
  if (options?.verbose && cov?.ruleEvaluations?.length) {
    lines.push('## 详细规则执行矩阵（Verbose）', '', '| 规则 ID | 权威层 | 生命周期 | 结论 | PASS | FAIL | RISK | UNKNOWN | NOT_APPLICABLE |', '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
      ...cov.ruleEvaluations.map((re) => `| \`${re.ruleId}\` | ${re.authority} | ${re.lifecycle} | ${re.conclusion ?? 'UNKNOWN'} | ${re.counts.PASS} | ${re.counts.FAIL} | ${re.counts.RISK} | ${re.counts.UNKNOWN} | ${re.counts.NOT_APPLICABLE} |`), '');
  }
  if (options?.verbose && cov?.shadowFindings?.length) {
    lines.push('## 影子规则实验输出（Shadow — 不影响正式结论与自动修复）', '',
      ...cov.shadowFindings.map((sf) => `- \`${sf.ruleId}\` [${sf.severity}]: ${sf.title} — ${sf.evidence}`), '');
  }
  if (report.simulationPreflight) lines.push('', renderSimulationPreflight(report.simulationPreflight), '');
  return lines.join('\n');
}

export const SIM_PREFLIGHT_BOUNDARY_NOTE = '求解收敛仅代表所列工况，未验证功能为 UNKNOWN';

export function renderSimulationPreflight(report: SimulationPreflight) {
  // Keep untrusted board labels, net names and solver diagnostics on one line.
  const safe = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]|])/g, '\\$1');
  const ratio = ({ n, d }: { n: number; d: number }) => d ? n + '/' + d : 'UNKNOWN';
  const lines = [
    '## ' + safe(report.scope),
    '',
    '> ' + SIM_PREFLIGHT_BOUNDARY_NOTE,
    '',
    report.status + ' · ' + safe(report.reason),
  ];
  for (const board of report.boards) {
    const { counts: c, coverage: v, emptyPads: pads } = board;
    lines.push('', '### ' + safe(board.boardId) + ' · ' + safe(board.reason), '',
      '- 元件分类 ' + ratio(v.classified) + ' · 非 NC 引脚有网 ' + ratio(v.connectedPins) +
      ' · 实际求解涉及元件 ' + ratio(v.solvedParts) + ' · 工况收敛 ' + ratio(v.converged),
      '- 计划 ' + c.planned + ' · 成功 ' + c.succeeded + ' · 尝试 ' + c.attempted + ' · 错误 ' + c.errors +
      ' · 未运行 ' + c.unattempted + ' · 范围外 ' + c.outOfScope + ' · 跳过 ' + c.skipped + ' · 拒绝 ' + c.rejected);
    for (const s of [...board.skipped, ...board.rejected])
      lines.push('- ' + (s.kind === 'rejected' ? '拒绝 ' + safe(s.code || '') : '跳过') + ' · ' + safe(s.moduleId + ' · ' + s.reason));
    for (const j of board.jobs) {
      const value = j.result ? j.result.value + ' ' + j.result.unit : j.reason;
      lines.push('- ' + safe([j.moduleId, j.mode, j.probe, j.state, value, j.assumption].join(' · ')));
    }
    for (const trace of board.regulatorTraces) {
      lines.push('- 稳压器追踪 ' + safe(trace.moduleId + ' · ' + trace.refs.join(', ')));
      for (const [key, step] of Object.entries(trace.steps)) {
        const pins = step.candidates.map(p => p.ref + '.' + p.pin + '=' + (p.net || p.node)).join(', ');
        lines.push('  - ' + key + ' ' + step.result + ' ' + safe([step.reason, pins].filter(Boolean).join(' · ')));
      }
    }
    lines.push('- 空网焊盘 ' + (pads.available ?
      Object.entries(pads.counts).map(([key, count]) => key + ' ' + count).join(' · ') : 'UNKNOWN · 未采集 PCB 焊盘'));
    for (const pad of pads.items)
      lines.push('  - ' + pad.reason + ' · ' + safe(pad.designator + '.' + pad.pinNumber + ' ' + (pad.schematicNet || '')));
  }
  return lines.join('\n');
}
