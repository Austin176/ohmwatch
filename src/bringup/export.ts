// SPDX-License-Identifier: AGPL-3.0-only
// Browser/Node isomorphic Markdown & JSON exporter for bring-up checklists with measurements.
// Zero `node:*` dependencies; redacts local paths & secrets via `../report/sanitize.ts`.

import { sanitizeText } from '../report/sanitize.ts';
import { lookupBringupFaultTree } from './faultLookup.ts';
import { evaluateBringupMeasurement, summarizeBringupProgress } from './planner.ts';
import type {
  BoardBringupPlan,
  BringupExportOptions,
  BringupMeasurement,
  BringupPlan,
  BringupStageId,
  RankedProbePad,
} from './types.ts';

const STAGE_TITLES: Record<BringupStageId, string> = {
  0: 'Stage 0 · 断电外观检查与蜂鸣档/电阻档测短路',
  1: 'Stage 1 · 限流上电按电源树拓扑序测轨压',
  2: 'Stage 2 · 晶振 / 复位 / 通信接口核对',
};

function formatPadCell(pad: RankedProbePad | null, clean: (v: unknown) => string): string {
  if (!pad) return 'UNKNOWN';
  const ref = `${clean(pad.designator)}.${clean(pad.pinNumber || '?')}`;
  if (pad.coordinateStatus === 'EXACT' && pad.xMm !== null && pad.yMm !== null) {
    return `\`${ref}\` (${clean(pad.categoryLabel)}, ${clean(pad.layerLabel)}, ${pad.xMm},${pad.yMm}mm)`;
  }
  return `\`${ref}\` (${clean(pad.categoryLabel)}, 坐标 UNKNOWN)`;
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
}

function selectBoards(plan: BringupPlan, boardId?: string): BoardBringupPlan[] {
  if (!boardId) return plan.boards;
  const matched = plan.boards.filter((b) => b.boardId === boardId);
  return matched.length > 0 ? matched : plan.boards;
}

export function renderBringupMarkdown(
  plan: BringupPlan,
  measurements: Record<string, BringupMeasurement> = {},
  options?: BringupExportOptions,
): string {
  const clean = (v: unknown) => sanitizeText(v, options?.knownSecrets);
  const boards = selectBoards(plan, options?.boardId);
  const lines: string[] = [
    `# OhmWatch 回板防冒烟 3 阶段上电点测工单 — ${clean(plan.projectName)}`,
    '',
    `- **Schema**：\`bringup-${plan.schemaVersion}\``,
    ...(plan.sourceHash ? [`- **工程哈希**：\`${clean(plan.sourceHash).slice(0, 16)}\``] : []),
    ...(options?.exportedAt ? [`- **导出时间**：\`${clean(options.exportedAt)}\``] : []),
    `- **包含板卡**：${boards.map((b) => `\`${clean(b.boardName)}\``).join(' / ')}`,
    '> 诚实声明：缺少 PCB 焊盘坐标时坐标标为 `UNKNOWN`，缺少明确目标电压或阈值时录入实测仅标为 `MANUAL`（人工复核），不替代实验室限流操作与工程安全规范。',
  ];

  for (const board of boards) {
    const progress = summarizeBringupProgress(board, measurements);
    lines.push(
      '',
      `## 板卡：${clean(board.boardName)} (\`${clean(board.boardId)}\`)`,
      '',
      `- **工单状态**：\`${board.status}\`${board.statusReason ? ` — ${clean(board.statusReason)}` : ''}`,
      `- **PCB 焊盘坐标**：\`${board.coordinateStatus}\` · **电源拓扑来源**：\`${board.topologySource}\``,
      `- **点测进度**：总计 ${progress.total} 项 · PASS ${progress.pass} · FAIL ${progress.fail} · MANUAL ${progress.manual} · 待测 ${progress.pending}`,
    );

    if (board.coverageWarnings.length > 0) {
      for (const w of board.coverageWarnings) {
        lines.push(`> ⚠️ ${clean(w)}`);
      }
    }
    if (board.topologyWarnings.length > 0) {
      for (const w of board.topologyWarnings) {
        lines.push(`> ⚠️ ${clean(w)}`);
      }
    }

    if (board.items.length === 0) {
      lines.push('', '_当前板卡无可执行点测项。_');
      continue;
    }

    for (const stageId of [0, 1, 2] as const) {
      const stageItems = board.items.filter((i) => i.stage === stageId);
      if (stageItems.length === 0) continue;
      lines.push('', `### ${STAGE_TITLES[stageId]}`, '');
      lines.push('| # | 点测项 | 推荐测点与坐标 | 目标判据 | 实测值 | 判定 | 备注 |');
      lines.push('| :---: | --- | --- | --- | --- | :---: | --- |');

      const failedEntries: Array<{ item: (typeof stageItems)[number]; meas?: BringupMeasurement }> = [];

      for (const item of stageItems) {
        const meas = measurements[item.id];
        const ev = evaluateBringupMeasurement(item, meas);
        if (ev.verdict === 'FAIL') failedEntries.push({ item, meas });
        const lowResTag = item.isLowResistanceCoreRail ? ' [<=1.2V低阻核轨]' : '';
        const noteParts = [
          meas?.note ? clean(meas.note) : '',
          item.lowResistanceWarning ? '低阻核轨禁用蜂鸣档直判' : '',
        ].filter(Boolean);
        lines.push(
          `| ${item.order} | ${escapeMdCell(clean(item.title) + lowResTag)} | ${escapeMdCell(formatPadCell(item.bestPad, clean))} | ${escapeMdCell(clean(item.targetSummary))} | ${escapeMdCell(clean(ev.formattedReading))} | \`${ev.verdict}\` | ${escapeMdCell(noteParts.join('；') || '—')} |`,
        );
      }

      if (failedEntries.length > 0) {
        lines.push('', '#### 异常项离线故障树反查', '');
        for (const { item, meas } of failedEntries) {
          const ft = lookupBringupFaultTree(board, item, meas);
          lines.push(`- **${clean(ft.headline)}** (\`${clean(item.id)}\`)`);
          if (ft.relatedFindings.length > 0) {
            lines.push(
              `  - 关联静态告警：${ft.relatedFindings.map((f) => `\`${clean(f.ruleId)}\` ${clean(f.title)}`).join('；')}`,
            );
          }
          for (const st of ft.steps) {
            lines.push(`  - 步骤 ${st.step}（${clean(st.title)}）：${clean(st.action)}`);
          }
        }
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function serializeBringupJson(
  plan: BringupPlan,
  measurements: Record<string, BringupMeasurement> = {},
  options?: BringupExportOptions,
): string {
  const clean = (v: unknown) => sanitizeText(v, options?.knownSecrets);
  const boards = selectBoards(plan, options?.boardId);

  const payload = {
    schemaVersion: '1.0' as const,
    projectName: clean(plan.projectName),
    ...(plan.sourceHash ? { sourceHash: clean(plan.sourceHash) } : {}),
    ...(options?.exportedAt ? { exportedAt: clean(options.exportedAt) } : {}),
    multiBoard: plan.multiBoard,
    boards: boards.map((board) => {
      const progress = summarizeBringupProgress(board, measurements);
      return {
        boardId: clean(board.boardId),
        boardName: clean(board.boardName),
        status: board.status,
        ...(board.statusReason ? { statusReason: clean(board.statusReason) } : {}),
        coordinateStatus: board.coordinateStatus,
        topologySource: board.topologySource,
        topologyWarnings: board.topologyWarnings.map(clean),
        coverageWarnings: board.coverageWarnings.map(clean),
        progress,
        rails: board.rails.map((r) => ({
          ...r,
          net: clean(r.net),
          returnGroundNet: clean(r.returnGroundNet),
          voltageBasis: clean(r.voltageBasis),
          ...(r.vbusCcWarning ? { vbusCcWarning: clean(r.vbusCcWarning) } : {}),
        })),
        topologyEdges: board.topologyEdges.map((e) => ({
          fromRail: clean(e.fromRail),
          toRail: clean(e.toRail),
          viaDesignator: clean(e.viaDesignator),
          viaKind: e.viaKind,
        })),
        items: board.items.map((item) => {
          const meas = measurements[item.id] ?? null;
          const evaluation = evaluateBringupMeasurement(item, meas);
          const faultTree =
            evaluation.verdict === 'FAIL'
              ? lookupBringupFaultTree(board, item, meas)
              : null;
          return {
            id: clean(item.id),
            boardId: clean(item.boardId),
            stage: item.stage,
            order: item.order,
            kind: item.kind,
            title: clean(item.title),
            ...(item.subtitle ? { subtitle: clean(item.subtitle) } : {}),
            ...(item.net ? { net: clean(item.net) } : {}),
            ...(item.referenceNet ? { referenceNet: clean(item.referenceNet) } : {}),
            designators: item.designators.map(clean),
            targetStatus: item.targetStatus,
            targetSummary: clean(item.targetSummary),
            thresholds: item.thresholds,
            ...(item.isLowResistanceCoreRail ? { isLowResistanceCoreRail: true } : {}),
            ...(item.lowResistanceWarning ? { lowResistanceWarning: clean(item.lowResistanceWarning) } : {}),
            ...(item.currentLimitAdvice ? { currentLimitAdvice: clean(item.currentLimitAdvice) } : {}),
            cautionNotes: item.cautionNotes.map(clean),
            coordinateStatus: item.coordinateStatus,
            bestPad: item.bestPad
              ? {
                  ...item.bestPad,
                  designator: clean(item.bestPad.designator),
                  net: clean(item.bestPad.net),
                  reason: clean(item.bestPad.reason),
                }
              : null,
            recommendedPads: item.recommendedPads.map((p) => ({
              ...p,
              designator: clean(p.designator),
              net: clean(p.net),
              reason: clean(p.reason),
            })),
            measurement: meas
              ? {
                  ...(meas.measuredValue !== undefined ? { measuredValue: meas.measuredValue } : {}),
                  ...(meas.continuityBeep !== undefined ? { continuityBeep: meas.continuityBeep } : {}),
                  ...(meas.manualStatus !== undefined ? { manualStatus: meas.manualStatus } : {}),
                  ...(meas.note ? { note: clean(meas.note) } : {}),
                  ...(meas.updatedAt ? { updatedAt: clean(meas.updatedAt) } : {}),
                }
              : null,
            evaluation: {
              ...evaluation,
              reason: clean(evaluation.reason),
              formattedReading: clean(evaluation.formattedReading),
            },
            ...(faultTree
              ? {
                  faultTree: {
                    ...faultTree,
                    headline: clean(faultTree.headline),
                    relatedFindings: faultTree.relatedFindings.map((rf) => ({
                      ...rf,
                      title: clean(rf.title),
                      evidence: clean(rf.evidence),
                      suggestion: clean(rf.suggestion),
                    })),
                    steps: faultTree.steps.map((st) => ({
                      ...st,
                      title: clean(st.title),
                      action: clean(st.action),
                    })),
                  },
                }
              : {}),
          };
        }),
      };
    }),
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}
