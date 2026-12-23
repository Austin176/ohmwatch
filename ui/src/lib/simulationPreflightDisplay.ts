// SPDX-License-Identifier: AGPL-3.0-only
import type { PreflightBoard, ScanRecord, SimulationPreflight } from '../types/workbench.ts';
import { classifyRunError, type RigorState } from '../components/workspace/autoLabDisplay.ts';

export const SIM_PREFLIGHT_SCOPE = '离线局部直流/电路预检（非整板功能/实板硬件签核）';
export const SIM_PREFLIGHT_BOUNDARY_NOTE = '求解收敛仅代表所列工况，未验证功能为 UNKNOWN';

export type RegulatorStepKey = keyof PreflightBoard['regulatorTraces'][number]['steps'];
export const REGULATOR_STEP_ORDER: readonly RegulatorStepKey[] = [
  'sw',
  'inductor',
  'feedback',
  'inputCap',
  'outputCap',
  'output',
] as const;

export const REGULATOR_STEP_LABELS: Record<RegulatorStepKey, { zh: string; en: string }> = {
  sw: { zh: 'SW', en: 'SW' },
  inductor: { zh: '电感', en: 'Inductor' },
  feedback: { zh: '反馈', en: 'Feedback' },
  inputCap: { zh: '输入电容', en: 'Input Cap' },
  outputCap: { zh: '输出电容', en: 'Output Cap' },
  output: { zh: '输出', en: 'Output' },
};

export type EmptyPadCategory = keyof PreflightBoard['emptyPads']['counts'];
export const EMPTY_PAD_GROUP_ORDER: readonly EmptyPadCategory[] = [
  'SCHEMATIC_NC',
  'PCB_EMPTY',
  'MAPPING_MISSING_OR_AMBIGUOUS',
] as const;

export const EMPTY_PAD_GROUP_LABELS: Record<EmptyPadCategory, { zh: string; en: string; descZh: string; descEn: string }> = {
  SCHEMATIC_NC: {
    zh: '显式 NC',
    en: 'Explicit NC',
    descZh: '原理图已显式标记无连接（NC）且无网络',
    descEn: 'Marked explicit No-Connect in schematic with no net',
  },
  PCB_EMPTY: {
    zh: '仅 PCB 空网',
    en: 'PCB-Only Empty Net',
    descZh: '焊盘映射到原理图引脚，但 PCB 侧无网络名',
    descEn: 'Mapped to schematic pin but PCB pad has empty net',
  },
  MAPPING_MISSING_OR_AMBIGUOUS: {
    zh: '映射缺失',
    en: 'Missing / Ambiguous Mapping',
    descZh: '焊盘与原理图引脚无法唯一对应',
    descEn: 'Could not uniquely map PCB pad to a schematic pin',
  },
};

export interface RatioValue {
  n: number;
  d: number;
}

export function formatPreflightRatio(ratio: RatioValue): string {
  return ratio.d > 0 ? `${ratio.n}/${ratio.d}` : 'UNKNOWN';
}

export interface PreflightSummaryMetrics {
  coverage: {
    classified: RatioValue;
    connectedPins: RatioValue;
    solvedParts: RatioValue;
    converged: RatioValue;
  };
  counts: {
    planned: number;
    attempted: number;
    succeeded: number;
    errors: number;
    unattempted: number;
    outOfScope: number;
    skipped: number;
    rejected: number;
  };
}

export function summarizePreflight(report: SimulationPreflight): PreflightSummaryMetrics {
  const sum: PreflightSummaryMetrics = {
    coverage: {
      classified: { n: 0, d: 0 },
      connectedPins: { n: 0, d: 0 },
      solvedParts: { n: 0, d: 0 },
      converged: { n: 0, d: 0 },
    },
    counts: {
      planned: 0,
      attempted: 0,
      succeeded: 0,
      errors: 0,
      unattempted: 0,
      outOfScope: 0,
      skipped: 0,
      rejected: 0,
    },
  };
  for (const b of report.boards) {
    sum.coverage.classified.n += b.coverage.classified.n;
    sum.coverage.classified.d += b.coverage.classified.d;
    sum.coverage.connectedPins.n += b.coverage.connectedPins.n;
    sum.coverage.connectedPins.d += b.coverage.connectedPins.d;
    sum.coverage.solvedParts.n += b.coverage.solvedParts.n;
    sum.coverage.solvedParts.d += b.coverage.solvedParts.d;
    sum.coverage.converged.n += b.coverage.converged.n;
    sum.coverage.converged.d += b.coverage.converged.d;

    sum.counts.planned += b.counts.planned;
    sum.counts.attempted += b.counts.attempted;
    sum.counts.succeeded += b.counts.succeeded;
    sum.counts.errors += b.counts.errors;
    sum.counts.unattempted += b.counts.unattempted;
    sum.counts.outOfScope += b.counts.outOfScope;
    sum.counts.skipped += b.counts.skipped;
    sum.counts.rejected += b.counts.rejected;
  }
  return sum;
}

export interface BoundPreflightState {
  status: 'ready' | 'not_run' | 'cleared';
  preflight: SimulationPreflight | null;
  boards: PreflightBoard[];
  clearedReason?: string;
}

/**
 * Strictly binds simulationPreflight to the active scanId, sourceHash, projectPath,
 * and boardId set so stale results from failed rescans or previous boards never leak.
 */
export function resolveBoundPreflight(params: {
  scan: ScanRecord | null;
  projectPath?: string;
  scannedPath?: string;
  scanError?: string;
  boardId?: string;
}): BoundPreflightState {
  const { scan, projectPath = '', scannedPath = '', scanError = '', boardId } = params;
  if (!scan || !scan.scanId || !scan.sourceHash) {
    return { status: 'not_run', preflight: null, boards: [] };
  }
  if (scanError.trim()) {
    return { status: 'cleared', preflight: null, boards: [], clearedReason: '最近扫描失败，已清除旧预检结果' };
  }
  const cleanProject = projectPath.trim();
  const cleanScanned = scannedPath.trim();
  if (cleanProject && cleanScanned && cleanProject !== cleanScanned) {
    return { status: 'cleared', preflight: null, boards: [], clearedReason: '工程或板卡已切换，已清除旧预检结果' };
  }
  const preflight = scan.simulationPreflight;
  if (!preflight) {
    return { status: 'not_run', preflight: null, boards: [] };
  }

  let boards = Array.isArray(preflight.boards) ? preflight.boards : [];
  const snapshotBoards = scan.snapshot?.boards;
  if (snapshotBoards?.length) {
    const validIds = new Set(snapshotBoards.map((b, idx) => b.boardId || b.boardName || String(idx + 1)));
    boards = boards.filter((b) => validIds.has(b.boardId));
    if (boards.length === 0 && preflight.boards.length > 0) {
      return { status: 'cleared', preflight: null, boards: [], clearedReason: '预检板标识与当前快照不一致，已清除旧展示' };
    }
  }
  if (boardId) {
    boards = boards.filter((b) => b.boardId === boardId);
  }
  return {
    status: 'ready',
    preflight: { ...preflight, boards },
    boards,
  };
}

export function classifyPreflightJobBadge(job: PreflightBoard['jobs'][number]): { state: RigorState; label: string } {
  if (job.state === 'succeeded') {
    return job.diagnostic
      ? { state: 'UNKNOWN', label: '局部诊断 · UNKNOWN' }
      : { state: 'RISK', label: '已收敛 · 限本工况' };
  }
  if (job.state === 'error') {
    const cls = classifyRunError(job.reason);
    return { state: cls.state, label: `${cls.state} · ${cls.reasonLabel}` };
  }
  if (job.state === 'outOfScope') {
    return { state: 'NOT_APPLICABLE', label: '范围外 (非 op/dc)' };
  }
  return { state: 'UNKNOWN', label: '未运行 · UNKNOWN' };
}

export function regulatorStepBadge(result: PreflightBoard['regulatorTraces'][number]['steps']['sw']['result']): {
  state: RigorState;
  label: string;
} {
  switch (result) {
    case 'MATCHED':
      return { state: 'NOT_APPLICABLE', label: 'MATCHED · 拓扑匹配' };
    case 'SHORT_TO_GROUND':
      return { state: 'FAIL', label: 'SHORT_TO_GROUND' };
    case 'OPEN':
      return { state: 'RISK', label: 'OPEN' };
    default:
      return { state: 'UNKNOWN', label: 'UNKNOWN' };
  }
}
