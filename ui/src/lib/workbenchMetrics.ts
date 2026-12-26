import type { Finding, ReviewStage } from '../types/workbench.ts';
import { canonicalFindingConclusion } from './findingTiers.ts';
import { findingFingerprint } from './workbenchStorage.ts';

export type WorkbenchLocale = 'zh' | 'en';

export interface WorkbenchCountSummary {
  projectTotal: number;
  projectFail: number;
  projectRisk: number;
  projectUnknown: number;
  stageTotal: number;
  stageFail: number;
  stageRisk: number;
  stageUnknown: number;
  stagePass: number;
  stageNa: number;
  markerPartCount: number;
}

const STAGE_TAB_LABELS: Record<ReviewStage, { zh: string; en: string }> = {
  SCH: { zh: '原理图', en: 'Schematic' },
  PCB: { zh: 'PCB', en: 'PCB' },
  GBR: { zh: 'Gerber', en: 'Gerber' },
  SYNC: { zh: '一致性', en: 'Consistency' },
};

export function getStageTabLabel(stage: ReviewStage, locale: WorkbenchLocale = 'zh'): string {
  return STAGE_TAB_LABELS[stage][locale];
}

export function resolveScopedFinding(
  selected: Finding | null,
  currentFindings: readonly Finding[],
  activeBoardId?: string,
): Finding | null {
  if (!selected || currentFindings.length === 0) return null;
  if (activeBoardId && selected.boardId && selected.boardId !== activeBoardId) return null;
  const targetFp = findingFingerprint(selected);
  return (
    currentFindings.find((f) => {
      if (activeBoardId && f.boardId && f.boardId !== activeBoardId) return false;
      if (selected.boardId && f.boardId && selected.boardId !== f.boardId) return false;
      return findingFingerprint(f) === targetFp;
    }) ?? null
  );
}

export function buildHighlightDesignators(
  selectedDesignator: string | null,
  scopedFinding: Finding | null,
): string[] {
  const out = new Set<string>();
  if (selectedDesignator?.trim()) out.add(selectedDesignator.trim().toUpperCase());
  if (scopedFinding) {
    for (const d of scopedFinding.designators ?? []) {
      const clean = d.trim().toUpperCase();
      if (clean) out.add(clean);
    }
  }
  return [...out];
}

export function summarizeWorkbenchCounts(
  projectFindings: readonly Finding[],
  stageFindings: readonly Finding[],
  markerPartCount = 0,
): WorkbenchCountSummary {
  const summary: WorkbenchCountSummary = {
    projectTotal: projectFindings.length,
    projectFail: 0,
    projectRisk: 0,
    projectUnknown: 0,
    stageTotal: stageFindings.length,
    stageFail: 0,
    stageRisk: 0,
    stageUnknown: 0,
    stagePass: 0,
    stageNa: 0,
    markerPartCount: Math.max(0, markerPartCount),
  };

  for (const f of projectFindings) {
    const c = canonicalFindingConclusion(f);
    if (c === 'FAIL') summary.projectFail += 1;
    else if (c === 'RISK') summary.projectRisk += 1;
    else if (c === 'UNKNOWN') summary.projectUnknown += 1;
  }

  for (const f of stageFindings) {
    const c = canonicalFindingConclusion(f);
    if (c === 'FAIL') summary.stageFail += 1;
    else if (c === 'RISK') summary.stageRisk += 1;
    else if (c === 'UNKNOWN') summary.stageUnknown += 1;
    else if (c === 'PASS') summary.stagePass += 1;
    else summary.stageNa += 1;
  }

  return summary;
}

export function formatStageCountSummary(
  stageCode: ReviewStage,
  counts: WorkbenchCountSummary,
  locale: WorkbenchLocale = 'zh',
): string {
  const breakdown: string[] = [];
  if (counts.stageFail > 0) breakdown.push(`FAIL ${counts.stageFail}`);
  if (counts.stageRisk > 0) breakdown.push(`RISK ${counts.stageRisk}`);
  if (counts.stageUnknown > 0) breakdown.push(`UNKNOWN ${counts.stageUnknown}`);
  const detail = breakdown.length > 0 ? `（${breakdown.join(' / ')}）` : '';
  const detailEn = breakdown.length > 0 ? ` (${breakdown.join(' / ')})` : '';

  if (locale === 'en') {
    return `${stageCode} ${counts.stageTotal}${detailEn} · Project ${counts.projectTotal}`;
  }
  return `当前阶段 ${stageCode} ${counts.stageTotal} 项${detail} · 全工程 ${counts.projectTotal} 项`;
}

export function shouldClampFocusZoom(currentZoomPct: number, fittedZoomPct: number): boolean {
  return fittedZoomPct > 0 && currentZoomPct > 0 && currentZoomPct < fittedZoomPct;
}

export const MAX_VIEWER_BUNDLE_CACHE_BYTES = 64 * 1024 * 1024;
export const FINDINGS_PAGE_SIZE = 80;

export function estimateBundleBytes(files: ReadonlyArray<{ name: string; dataBase64: string }>): number {
  let total = 0;
  for (const f of files) {
    total += (f.name?.length ?? 0) + (f.dataBase64?.length ?? 0);
  }
  return total;
}

export class ByteBoundedLruCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private totalBytes = 0;
  readonly maxBytes: number;

  constructor(maxBytes = MAX_VIEWER_BUNDLE_CACHE_BYTES) {
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  get size(): number {
    return this.entries.size;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T, bytes: number): boolean {
    const size = Math.max(0, Math.floor(bytes));
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    if (size > this.maxBytes) return false;
    while (this.totalBytes + size > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }
    this.entries.set(key, { value, bytes: size });
    this.totalBytes += size;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export function isAllowedViewerMessageOrigin(
  eventOrigin: string,
  expectedOrigin: string,
): boolean {
  return Boolean(expectedOrigin) && eventOrigin === expectedOrigin;
}
