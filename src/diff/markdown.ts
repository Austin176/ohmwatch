// SPDX-License-Identifier: AGPL-3.0-only
import type {
  BoardRevisionDiff,
  FindingDiffEntry,
  HighRiskChange,
  HighRiskChangeCategory,
  RevisionDiffReport,
  WaiverDiffEntry,
} from './types.ts';

const HIGH_RISK_CATEGORY_LABELS: Record<HighRiskChangeCategory, string> = {
  power_rail_broken_or_removed: '电源轨断裂/移除',
  decoupling_cap_removed_or_reduced: '去耦电容删减',
  voltage_rating_or_divider_changed: '耐压/分压改变',
  critical_interface_or_protection_changed: '关键接口/防护变动',
};

const shortHash = (h?: string) => (h ? `\`${h.slice(0, 12)}\`` : '—');
const esc = (s?: string) => (s ?? '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ');

function renderFindingTable(title: string, items: FindingDiffEntry[], showReason = false): string[] {
  if (!items.length) return [];
  const lines = [
    `### ${title}（${items.length}）`,
    '',
    showReason
      ? '| 级别 | 规则 ID | 涉事对象 / 网络 | 标题 | 说明 |'
      : '| 级别 | 规则 ID | 涉事对象 / 网络 | 标题 | 证据哈希 |',
    showReason
      ? '| :---: | --- | --- | --- | --- |'
      : '| :---: | --- | --- | --- | :---: |',
  ];
  for (const f of items) {
    const target = [f.boardId, ...f.designators, ...f.nets].filter(Boolean).join(', ') || '—';
    const sev = f.beforeSeverity && f.beforeSeverity !== f.severity
      ? `${f.beforeSeverity.toUpperCase()}→${f.severity.toUpperCase()}`
      : f.severity.toUpperCase();
    if (showReason) {
      lines.push(`| \`${sev}\` | \`${f.ruleId}\` | ${esc(target)} | ${esc(f.title)} | ${esc(f.reason)} |`);
    } else {
      const hashCol = f.evidenceChanged
        ? `${shortHash(f.baseEvidenceHash)}→${shortHash(f.headEvidenceHash)}`
        : shortHash(f.headEvidenceHash ?? f.baseEvidenceHash);
      lines.push(`| \`${sev}\` | \`${f.ruleId}\` | ${esc(target)} | ${esc(f.title)} | ${hashCol} |`);
    }
  }
  lines.push('');
  return lines;
}

function renderWaiverSection(entries: WaiverDiffEntry[], heading: string, isInvalidated: boolean): string[] {
  if (!entries.length) return [];
  const lines = [
    `### ${heading}（${entries.length}）`,
    '',
    isInvalidated
      ? '| 规则 ID | 对象 | 失效原因 | 原豁免哈希 → 新证据哈希 | 原豁免理由 |'
      : '| 规则 ID | 对象 | 证据哈希 | 豁免理由 |',
    isInvalidated
      ? '| --- | --- | --- | :---: | --- |'
      : '| --- | --- | :---: | --- |',
  ];
  for (const w of entries) {
    const subj = [w.boardId, w.target].filter(Boolean).join(' / ');
    if (isInvalidated) {
      lines.push(
        `| \`${w.ruleId}\` | ${esc(subj)} | \`${w.invalidationReason ?? 'stale_waiver'}\` | ${shortHash(w.waiverEvidenceHash)} → ${shortHash(w.headEvidenceHash)} | ${esc(w.reason)} |`,
      );
    } else {
      lines.push(`| \`${w.ruleId}\` | ${esc(subj)} | ${shortHash(w.headEvidenceHash ?? w.waiverEvidenceHash)} | ${esc(w.reason)} |`);
    }
  }
  lines.push('');
  return lines;
}

function renderBoardDetails(board: BoardRevisionDiff, multiBoard: boolean): string[] {
  const lines: string[] = [];
  if (multiBoard) {
    lines.push(`## 分板详情：${board.boardName || board.boardId}（\`boardId=${board.boardId}\` · \`${board.alignmentStatus}\`）`, '');
  }
  if (!board.snapshotAvailable) {
    lines.push('> 本板未提供双侧电路快照（如 Snapshot-less JSON 报告或单侧缺板），跳过器件/引脚/网络/PCB 几何对比。', '');
    return lines;
  }

  // Components
  const { added, removed, modified } = board.components;
  if (added.length || removed.length || modified.length) {
    lines.push(`### 器件变更（新增 ${added.length} · 删除 ${removed.length} · 修改 ${modified.length}）`, '');
    if (added.length) {
      lines.push('**新增器件**', '', '| 位号 | 型号 | 值 | 封装 | 耐压 | 引脚数 |', '| --- | --- | --- | --- | --- | :---: |');
      for (const c of added) {
        lines.push(`| \`${c.designator}\` | ${esc(c.partNumber)} | ${esc(c.value)} | ${esc(c.footprint)} | ${esc(c.ratedVoltage)} | ${c.pinCount} |`);
      }
      lines.push('');
    }
    if (removed.length) {
      lines.push('**删除器件**', '', '| 位号 | 型号 | 值 | 封装 | 耐压 | 引脚数 |', '| --- | --- | --- | --- | --- | :---: |');
      for (const c of removed) {
        lines.push(`| \`${c.designator}\` | ${esc(c.partNumber)} | ${esc(c.value)} | ${esc(c.footprint)} | ${esc(c.ratedVoltage)} | ${c.pinCount} |`);
      }
      lines.push('');
    }
    if (modified.length) {
      lines.push('**修改器件**', '', '| 位号 | 变更明细 |', '| --- | --- |');
      for (const m of modified) {
        const desc = m.changes.map((ch) => `\`${ch.field}\`: ${esc(String(ch.before ?? '—'))} → ${esc(String(ch.after ?? '—'))}`).join('；');
        lines.push(`| \`${m.designator}\` | ${desc} |`);
      }
      lines.push('');
    }
  }

  // Pin rewiring
  if (board.pinChanges.length) {
    lines.push(`### 引脚改接（${board.pinChanges.length} 处）`, '', '| 器件 | 引脚 | 类型 | 原网络 | 新网络 |', '| --- | --- | :---: | --- | --- |');
    for (const pc of board.pinChanges.slice(0, 80)) {
      lines.push(`| \`${pc.designator}\` | \`#${pc.pinNumber}\` (${esc(pc.pinName)}) | \`${pc.kind}\` | ${esc(pc.beforeNet || 'OPEN')} | ${esc(pc.afterNet || 'OPEN')} |`);
    }
    if (board.pinChanges.length > 80) {
      lines.push(`| ... | 另有 ${board.pinChanges.length - 80} 处引脚改接见 JSON 报告 | — | — | — |`);
    }
    lines.push('');
  }

  // Nets
  if (board.nets.added.length || board.nets.removed.length || board.nets.modified.length) {
    lines.push(`### 网络变化（新增 ${board.nets.added.length} · 删除 ${board.nets.removed.length} · 改接 ${board.nets.modified.length}）`, '');
    if (board.nets.added.length) {
      lines.push(`- **新增网络**：${board.nets.added.map((n) => `\`${n.name}\`(${n.pinCount}脚)`).join('、')}`);
    }
    if (board.nets.removed.length) {
      lines.push(`- **删除网络**：${board.nets.removed.map((n) => `\`${n.name}\`(${n.pinCount}脚)`).join('、')}`);
    }
    if (board.nets.modified.length) {
      lines.push('', '| 网络名 | 原脚数 → 新脚数 | 新增连接 | 断开连接 |', '| --- | :---: | --- | --- |');
      for (const n of board.nets.modified.slice(0, 60)) {
        lines.push(`| \`${esc(n.name)}\` | ${n.beforePinCount} → ${n.afterPinCount} | ${esc(n.addedPins.slice(0, 6).join(', '))} | ${esc(n.removedPins.slice(0, 6).join(', '))} |`);
      }
    }
    lines.push('');
  }

  // PCB
  if (board.pcb) {
    const p = board.pcb;
    const fmtDelta = (m: { before: number; after: number; delta: number }) =>
      `${m.before} → ${m.after} (${m.delta >= 0 ? '+' : ''}${m.delta})`;
    lines.push('### PCB 物理变更', '');
    lines.push(`- **层数**：${p.beforeLayerCount ?? '—'} → ${p.afterLayerCount ?? '—'}${p.stackupChanged ? '（⚠️ 叠层变化）' : ''}`);
    if (p.beforeOutlineMm || p.afterOutlineMm) {
      const bOut = p.beforeOutlineMm ? `${p.beforeOutlineMm.widthMm}×${p.beforeOutlineMm.heightMm}mm` : '—';
      const aOut = p.afterOutlineMm ? `${p.afterOutlineMm.widthMm}×${p.afterOutlineMm.heightMm}mm` : '—';
      lines.push(`- **板框尺寸**：${bOut} → ${aOut}${p.outlineChanged ? '（⚠️ 外形变化）' : ''}`);
    }
    lines.push(
      `- **布线与过孔**：走线段 ${fmtDelta(p.metrics.traceSegments)} · 过孔 ${fmtDelta(p.metrics.vias)} · 焊盘 ${fmtDelta(p.metrics.pads)} · 覆铜区 ${fmtDelta(p.metrics.copperAreas)} · 封装放置 ${fmtDelta(p.metrics.pcbComponents)}`,
    );
    if (p.placementChanges.length) {
      lines.push(`- **器件布局变动（${p.placementChanges.length} 处）**：${p.placementChanges.slice(0, 15).map((c) => `\`${c.designator}\`(${c.kind}${c.deltaMil ? ` ${c.deltaMil}mil` : ''})`).join('、')}${p.placementChanges.length > 15 ? ' 等' : ''}`);
    }
    if (p.netTraceChanges.length) {
      lines.push(`- **网络走线显著变动（${p.netTraceChanges.length} 条）**：${p.netTraceChanges.slice(0, 12).map((t) => `\`${t.net}\`(${t.kind})`).join('、')}${p.netTraceChanges.length > 12 ? ' 等' : ''}`);
    }
    lines.push('');
  }

  return lines;
}

export function renderRevisionDiffMarkdown(report: RevisionDiffReport): string {
  const { base, head, summary: s, boardAlignment: ba } = report;
  const lines: string[] = [
    `# OhmWatch 硬件工程结构化改版 Diff 报告`,
    '',
    `- **Base**：\`${base.projectName}\` (\`${base.sourceKind}\`${base.offline ? ', offline' : ''}) — 器件 ${base.componentCount} · 网络 ${base.netCount} · 告警 ${base.findingCount}`,
    `- **Head**：\`${head.projectName}\` (\`${head.sourceKind}\`${head.offline ? ', offline' : ''}) — 器件 ${head.componentCount} · 网络 ${head.netCount} · 告警 ${head.findingCount}`,
    `- **生成时间**：\`${report.generatedAt}\` · **工具版本**：\`${report.tool} v${report.version}\``,
    '',
    '## 总览',
    '',
    '| 维度 | 统计 |',
    '| --- | --- |',
    `| 器件变更 | 新增 **${s.componentsAdded}** · 删除 **${s.componentsRemoved}** · 修改 **${s.componentsModified}** |`,
    `| 引脚 / 网络变更 | 引脚改接 **${s.pinChanges}** · 网络新增 **${s.netsAdded}** / 删除 **${s.netsRemoved}** / 改接 **${s.netsModified}** |`,
    `| PCB 变更 | ${s.pcbChanged ? '检测到物理布局/布线变更' : '无显著 PCB 变更或未含 PCB 数据'} |`,
    `| 🔴 高风险变更 | **${s.highRiskChanges}** 项 |`,
    `| 缺陷五分类 | 新增 \`new\` **${s.findings.new}** · 退化 \`regressed\` **${s.findings.regressed}** · 确认修复 \`fixed\` **${s.findings.fixed}** · 未证实 \`unverified\` **${s.findings.unverified}** · 未变 \`unchanged\` **${s.findings.unchanged}** |`,
    `| 豁免联动 | 失效须重审 **${s.waivers.invalidated}** · 可沿用 **${s.waivers.reusable}** · 已消除/未触发 **${s.waivers.resolvedOrNotTriggered}** |`,
    '',
  ];

  if (report.limitations.length) {
    lines.push('> **能力边界与诚实披露**');
    for (const lim of report.limitations) lines.push(`> - ${lim}`);
    lines.push('');
  }

  // Board alignment
  if (ba.isMultiBoard || !ba.aligned || ba.warnings.length > 0) {
    lines.push('## 多板 `boardId` 对齐结果', '');
    lines.push(`- **对齐状态**：\`${ba.aligned ? 'ALIGNED' : 'UNALIGNED'}\`（已匹配 ${ba.matchedBoards.length} · 仅 Base ${ba.unmatchedBaseBoards.length} · 仅 Head ${ba.unmatchedHeadBoards.length}）`);
    for (const w of ba.warnings) lines.push(`- ⚠️ ${w}`);
    lines.push('');
  }

  // High-risk changes
  lines.push(`## 🔴 高风险变更自动标红（${report.highRiskChanges.length} 项）`, '');
  if (!report.highRiskChanges.length) {
    lines.push('未检测到电源轨断裂/移除、去耦电容删减、耐压/分压改变或关键接口/防护高风险变动。', '');
  } else {
    lines.push('| 级别 | 类别 | 标题 | 涉事对象 / 网络 | 详情 |', '| :---: | --- | --- | --- | --- |');
    for (const hr of report.highRiskChanges as HighRiskChange[]) {
      const target = [hr.boardId, ...hr.designators, ...hr.nets].filter(Boolean).join(', ') || '—';
      lines.push(`| 🔴 \`${hr.severity.toUpperCase()}\` | ${HIGH_RISK_CATEGORY_LABELS[hr.category]} | ${esc(hr.title)} | ${esc(target)} | ${esc(hr.detail)} |`);
    }
    lines.push('');
  }

  // Waiver linkage
  const totalWaivers =
    report.waivers.invalidated.length +
    report.waivers.reusable.length +
    report.waivers.resolvedOrNotTriggered.length;
  if (totalWaivers > 0) {
    lines.push('## 豁免校验联动（`findingKey` + `evidenceHash`）', '');
    lines.push(...renderWaiverSection(report.waivers.invalidated, '⚠️ 失效豁免（必须重新审查）', true));
    lines.push(...renderWaiverSection(report.waivers.reusable, '✅ 可沿用豁免（证据哈希未变）', false));
    if (report.waivers.resolvedOrNotTriggered.length) {
      lines.push(`### 已消除或未触发的旧豁免（${report.waivers.resolvedOrNotTriggered.length}）`, '');
      for (const w of report.waivers.resolvedOrNotTriggered) {
        lines.push(`- \`${w.ruleId}\` (\`${w.target}\`): ${w.verifiedPass ? '已在 Head 规则中验证 PASS' : 'Head 未触发（建议核对是否清理旧豁免）'}`);
      }
      lines.push('');
    }
  }

  // Findings 5-way classification
  lines.push('## 缺陷五分类对比', '');
  lines.push(
    ...renderFindingTable('🆕 新增缺陷 (`new`)', report.findings.new),
    ...renderFindingTable('🔴 退化缺陷 (`regressed`)', report.findings.regressed, true),
    ...renderFindingTable('✅ 已证实修复 (`fixed`)', report.findings.fixed, true),
    ...renderFindingTable('❓ 消失但未证实 (`unverified` — 严禁冒充 `fixed`)', report.findings.unverified, true),
    ...renderFindingTable('➖ 持续存在 (`unchanged`)', report.findings.unchanged),
  );
  if (
    !report.findings.new.length &&
    !report.findings.regressed.length &&
    !report.findings.fixed.length &&
    !report.findings.unverified.length &&
    !report.findings.unchanged.length
  ) {
    lines.push('Base 与 Head 均无确定性缺陷告警。', '');
  }

  // Per-board technical diff
  for (const board of report.boards) {
    lines.push(...renderBoardDetails(board, ba.isMultiBoard));
  }

  return lines.join('\n').trimEnd() + '\n';
}
