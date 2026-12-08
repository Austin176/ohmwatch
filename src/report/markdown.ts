// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCoverage, AuditFinding } from '../analyzer/rules.ts';
import type { UncoveredIcGap } from '../datasheet/draftValidator.ts';
import type { AutoFixClosedLoopReport } from '../fixer/autoFixer.ts';
import type { ResolvedBoardPolicy } from '../policy/boardPolicy.ts';

export interface ScanReportData {
  tool: string;
  version: string;
  mode: string;
  project: {
    name: string;
    uuid?: string;
    boardName?: string;
    capturedAt: string;
    netlistSource: string;
    formatValidationProblems: number;
    formatValidationWarnings?: number;
    componentCount: number;
    netCount: number;
    schDrcPassed: boolean;
    schDrcStrictPassed?: boolean;
    schDrcDegraded?: boolean;
    schDrcItemCount: number;
    pcbDrcState: string;
    pcbDrcApiFailures?: string[];
    pcbDrcCount: number;
    coverage?: {
      boardsTotal: number;
      boardsScanned: number;
      pagesTotal: number;
      pagesScanned: number;
    };
  };
  semanticModel: {
    vendor: string;
    model: string;
    durationMs: number;
    acceptedCount: number;
    hallucinationDroppedCount: number;
    unrelatedNetDroppedCount?: number;
  } | null;
  semanticError?: string | null;
  coverage?: AuditCoverage;
  uncoveredIcs?: UncoveredIcGap[];
  activePolicy?: ResolvedBoardPolicy;
  summary: {
    total: number;
    deterministicCount: number;
    semanticCount: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    autoFixable: number;
  };
  findings: AuditFinding[];
}

export function renderScanMarkdown(report: ScanReportData): string {
  const strictSuffix =
    report.project.schDrcStrictPassed !== undefined
      ? ` · 严格模式 \`${report.project.schDrcStrictPassed ? 'PASS' : 'FAIL'}\``
      : '';
  const schDegradedSuffix = report.project.schDrcDegraded
    ? '（⚠️ 详细模式调用失败，已降级为布尔模式）'
    : '';
  const warnSuffix =
    report.project.formatValidationWarnings !== undefined
      ? ` / 警告 ${report.project.formatValidationWarnings} 项`
      : '';

  const lines: string[] = [
    `# OhmWatch 硬件工程审查报告 — ${report.project.name}`,
    ``,
    `- **工具版本**：\`${report.tool} v${report.version}\` (\`${report.mode}\`)`,
    `- **采集时间**：\`${report.project.capturedAt}\``,
    `- **工程规模**：器件 ${report.project.componentCount} 个 · 网络 ${report.project.netCount} 条（网表源：\`${report.project.netlistSource}\`）`,
    `- **嘉立创原生 DRC**：原理图 \`${report.project.schDrcPassed ? 'PASS' : 'FAIL'}\` (${report.project.schDrcItemCount} 项${strictSuffix}${schDegradedSuffix}) · PCB \`${report.project.pcbDrcState}\` (${report.project.pcbDrcCount} 项违规) · 格式错误 ${report.project.formatValidationProblems} 项${warnSuffix}`,
  ];

  if (report.project.coverage) {
    const c = report.project.coverage;
    lines.push(
      `- **采集覆盖范围**：板 ${c.boardsScanned}/${c.boardsTotal} · 原理图页 ${c.pagesScanned}/${c.pagesTotal}`,
    );
  }

  if (report.project.pcbDrcApiFailures && report.project.pcbDrcApiFailures.length > 0) {
    lines.push(
      `- **PCB 采集接口异常**：${report.project.pcbDrcApiFailures.join('；')}`,
    );
  }

  if (report.semanticModel) {
    const unrelatedNote =
      report.semanticModel.unrelatedNetDroppedCount && report.semanticModel.unrelatedNetDroppedCount > 0
        ? `，其中无关网络 ${report.semanticModel.unrelatedNetDroppedCount} 项`
        : '';
    lines.push(
      `- **AI 语义引擎**：\`${report.semanticModel.vendor} / ${report.semanticModel.model}\`（采纳 ${report.semanticModel.acceptedCount} 项，拦截无效证据 ${report.semanticModel.hallucinationDroppedCount} 项${unrelatedNote}，耗时 ${report.semanticModel.durationMs}ms）`,
    );
  } else if (report.semanticError) {
    lines.push(
      ``,
      `> ⚠️ **AI 语义层未执行（已安全降级）**：${report.semanticError}`,
      `> 本报告仅包含 Layer 1 / 1.5 确定性审查结果。`,
    );
  }

  if (report.activePolicy && (report.activePolicy.source !== 'default' || (report.coverage?.waivedFindings?.length ?? 0) > 0)) {
    const ap = report.activePolicy;
    const p = ap.policy;
    const srcLabel =
      ap.policyPath
        ? `${ap.source} (\`${ap.policyPath}\`)`
        : `${ap.source} (\`${ap.presetName ?? p.preset ?? 'custom'}\`)`;
    lines.push(
      ``,
      `> 📋 **当前生效板型策略**：${srcLabel} · 电容降额 \`${p.rules.capDeratingFactor}x\` · I2C 上拉 \`${p.rules.i2cPullupPolicy}\` · SMT 降本提示 \`${p.rules.smtExtendedCheck ? '开' : '关'}\` · 自动修复封装 \`${p.autofix.preferredPackage}\` / I2C \`${p.autofix.i2cPullupValue}\` / 落点 \`${p.autofix.placementMode}\``,
    );
    const waived = report.coverage?.waivedFindings ?? [];
    if (waived.length > 0) {
      lines.push(
        ``,
        `### ⚠️ 已人工豁免告警（Waivers：${waived.length} 项，强制公示）`,
        ``,
        `| 规则 ID | 涉事对象/网络 | 豁免理由 |`,
        `| --- | --- | --- |`,
      );
      for (const w of waived) {
        const subj = [...w.designators, ...w.nets].join(', ') || w.waiver.target;
        lines.push(`| \`${w.ruleId}\` | \`${subj}\` | ${w.waiver.reason} |`);
      }
    }
  }

  if (report.coverage) {
    const cov = report.coverage;
    const hasBlindSpots =
      cov.netlistUnavailable ||
      cov.unknownRailNets.length > 0 ||
      cov.unknownSupplySpecs.length > 0 ||
      cov.unknownCapRated.length > 0 ||
      (cov.unknownMinVoltage && cov.unknownMinVoltage.length > 0) ||
      (cov.datasheetLoadWarnings && cov.datasheetLoadWarnings.length > 0);
    if (hasBlindSpots) {
      lines.push(``, `## 评估覆盖范围与盲区声明`, ``);
      if (cov.netlistUnavailable) {
        lines.push(
          `> ⚠️ **网表不可用（\`canvas_fallback\`）**：已跳过孤立器件检测以避免误报，且电源/跨压域/耐压/I2C 等依赖连通性的规则未评估。`,
          ``,
        );
      }
      if (
        cov.unknownRailNets.length > 0 ||
        cov.unknownSupplySpecs.length > 0 ||
        cov.unknownCapRated.length > 0 ||
        (cov.unknownMinVoltage && cov.unknownMinVoltage.length > 0)
      ) {
        lines.push(
          `| 项目 | 数量 | 明细 | 影响 |`,
          `| --- | --- | --- | --- |`,
          `| 电压未知的电源网络 | ${cov.unknownRailNets.length} | ${cov.unknownRailNets.join(', ') || '-'} | 过压/欠压与跨电压域规则未评估 |`,
          `| 未能解析的供电规格 | ${cov.unknownSupplySpecs.length} | ${cov.unknownSupplySpecs.join(', ') || '-'} | 供电范围规则未评估 |`,
          `| 未标注耐压的电容 | ${cov.unknownCapRated.length} | ${cov.unknownCapRated.join(', ') || '-'} | 电容耐压降额规则未评估 |`,
        );
        if (cov.unknownMinVoltage && cov.unknownMinVoltage.length > 0) {
          lines.push(
            `| 最小工作电压未知（仅查过压） | ${cov.unknownMinVoltage.length} | ${cov.unknownMinVoltage.join(', ')} | 欠压规则未评估 |`,
          );
        }
      }
      if (cov.datasheetLoadWarnings && cov.datasheetLoadWarnings.length > 0) {
        lines.push(
          ``,
          `- **自定义规格书加载告警**：${cov.datasheetLoadWarnings.join('；')}`,
        );
      }
    }
  }

  if (report.uncoveredIcs && report.uncoveredIcs.length > 0) {
    lines.push(
      ``,
      `## 未收录芯片规格书缺口（可交给 AI 读原厂 PDF 编译为确定性规则）`,
      ``,
      `以下主动 IC 尚未被内置 27 款或已审批规格书覆盖。你可以把原厂 PDF 数据手册交给支持 \`SKILL.md\` 的 AI 客户端，提取带原文引用的 \`datasheets/*.json\` 草案并经 \`datasheet validate\` / \`approve\` 永久纳入确定性审查：`,
      ``,
      `| 位号 | 型号 | 封装 | 引脚数 | 建议草案路径 |`,
      `| --- | --- | --- | :---: | --- |`,
    );
    for (const g of report.uncoveredIcs) {
      lines.push(
        `| \`${g.designator}\` | \`${g.partNumber}\` | ${g.footprint ?? '-'} | ${g.pinCount} | \`${g.suggestedFileName}\` |`,
      );
    }
  }

  lines.push(
    ``,
    `## 风险统计汇总`,
    ``,
    `| 总计 | Critical | High | Medium | Low | 支持 CLI 自动修复 |`,
    `| --- | --- | --- | --- | --- | --- |`,
    `| **${report.summary.total}** | ${report.summary.critical} | ${report.summary.high} | ${report.summary.medium} | ${report.summary.low} | ${report.summary.autoFixable} |`,
    ``,
    `## 审查问题明细`,
    ``,
  );

  if (report.findings.length === 0) {
    lines.push(`未检出电气安全、规格书约束或 DFM 违规项。`);
    return lines.join('\n') + '\n';
  }

  report.findings.forEach((f, idx) => {
    lines.push(`### ${idx + 1}. [${f.severity.toUpperCase()}] \`${f.ruleId}\` — ${f.title}`);
    if (f.designators.length > 0) lines.push(`- **涉事器件**：\`${f.designators.join(', ')}\``);
    if (f.relatedParts && f.relatedParts.length > 0) {
      lines.push(`- **关联料号**：\`${f.relatedParts.join(', ')}\``);
    }
    if (f.objectTypes && f.objectTypes.length > 0) {
      lines.push(`- **涉事对象类型**：\`${f.objectTypes.join(', ')}\``);
    }
    if (f.nets.length > 0) lines.push(`- **涉事网络/引脚**：\`${f.nets.join(', ')}\``);
    lines.push(`- **判定依据**：${f.evidence}`);
    lines.push(`- **修改建议**：${f.suggestion}`);
    if (f.datasheetUrl) {
      lines.push(`- **器件规格书**：[查看立创/官方 Datasheet](${f.datasheetUrl})`);
    }
    lines.push(`- **受控自动修复**：${f.autoFixable ? '支持 (`plan -> approve -> apply`)' : '需人工设计决策'}`);
    lines.push(``);
  });

  return lines.join('\n');
}

export function renderFixMarkdown(res: AutoFixClosedLoopReport): string {
  const lines: string[] = [
    `# OhmWatch CLI 自动修复与闭环复验报告`,
    ``,
    `- **输入工程**：\`${res.sourceProjectDir}\`（SHA-256: \`${res.sourceHashBefore.slice(0, 16)}...\`，原件零改动：\`${res.sourceUnchanged}\`）`,
    `- **修复输出工程（隔离副本）**：\`${res.outputProjectDir}\``,
    `- **执行补丁数**：${res.appliedActions.length}`,
    `- **二次扫描复验**：问题总数 **${res.beforeCount} → ${res.afterCount}**（已消除规则：\`${res.resolvedRuleIds.join(', ') || '无'}\`）`,
    ``,
    `## 已执行的原子修复动作`,
    ``,
  ];

  if (res.appliedActions.length === 0) {
    lines.push(`无可自动修复项（或目标工程已完成修复，满足幂等性）。`, ``);
  } else {
    for (const act of res.appliedActions) {
      lines.push(`- **[\`${act.ruleId}\`] \`${act.action}\`**：${act.details}`);
    }
    lines.push(``);
  }

  lines.push(`## 复验后剩余待人工决策项（${res.afterFindings.length} 项）`, ``);
  for (const f of res.afterFindings) {
    lines.push(`- **[${f.severity.toUpperCase()}] \`${f.ruleId}\`**：${f.title}（\`${f.designators.join(', ')}\`）`);
  }
  lines.push(``);
  return lines.join('\n');
}
