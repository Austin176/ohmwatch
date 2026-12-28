import { localizeFindingDisplay, useI18n } from '../../lib/i18n.tsx';
import { useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { ExampleItem, Finding } from '../../types/workbench.ts';

export interface TutorialComparisonState {
  baselineProjectPath: string;
  baselineLabel: string;
  baselineFindings: Finding[];
  mode: 'autofix' | 'reference';
  targetLabel: string;
}

interface Props {
  activeExample: ExampleItem | null;
  pairedFixedExample: ExampleItem | null;
  pairedBuggyExample: ExampleItem | null;
  currentFindings: Finding[];
  stage?: string;
  scanning: boolean;
  planning: boolean;
  comparison: TutorialComparisonState | null;
  onOpenFixPlan: () => void;
  onSwitchToFixed: () => void;
  onSwitchToBuggy: () => void;
  onOpenFindings: () => void;
  onDismissComparison: () => void;
}

export function TutorialFlowBanner({
  activeExample,
  pairedFixedExample,
  pairedBuggyExample,
  currentFindings,
  stage = 'ALL',
  scanning,
  planning,
  comparison,
  onOpenFixPlan,
  onSwitchToFixed,
  onSwitchToBuggy,
  onOpenFindings,
  onDismissComparison,
}: Props) {
  const { locale, t } = useI18n();
  const [showDiffDetails, setShowDiffDetails] = useState(false);

  const isBuggy = activeExample?.role === 'tutorial-buggy';
  const isFixed = activeExample?.role === 'tutorial-fixed';
  if (!isBuggy && !isFixed && !comparison) return null;

  const baselineLabel = comparison?.baselineLabel === '故障版 Rev1'
    ? t('故障版 Rev1', 'Original Rev1')
    : comparison?.baselineLabel === '修改前' ? t('修改前', 'Before') : comparison?.baselineLabel;
  const beforeCount = comparison?.baselineFindings.length ?? 0;
  const afterCount = currentFindings.length;
  const scope = stage === 'ALL' ? t('全工程', 'All stages') : stage;
  const delta = beforeCount - afterCount;

  // Compute resolved rule IDs from real scan comparison when comparison is active
  const afterRuleCounts = new Map<string, number>();
  for (const f of currentFindings) {
    afterRuleCounts.set(f.ruleId, (afterRuleCounts.get(f.ruleId) ?? 0) + 1);
  }
  const resolvedItems: Finding[] = [];
  if (comparison) {
    const remainingPool = new Map(afterRuleCounts);
    for (const bf of comparison.baselineFindings) {
      const rem = remainingPool.get(bf.ruleId) ?? 0;
      if (rem > 0) {
        remainingPool.set(bf.ruleId, rem - 1);
      } else {
        resolvedItems.push(bf);
      }
    }
  }

  return (
    <div className="shrink-0 border-b border-[var(--accent-border)] bg-[var(--accent-soft)]/60 px-3 py-2 text-[11.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
            <Sparkles className="h-3 w-3" />
            {comparison
              ? comparison.mode === 'autofix'
                ? t('隔离自动修复产物', 'Isolated auto-fix')
                : t('Rev2 完整人工修订对照', 'Rev2 manual revision')
              : isFixed
                ? t('教学样板 · 修复成品 Rev2', 'Tutorial · Corrected Rev2')
                : t('教学样板 · 全流程向导', 'Tutorial · Walkthrough')}
          </span>

          {comparison ? (
            <div className="flex flex-wrap items-center gap-2 text-[var(--text-primary)]">
              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--ok)]" />
              <span>
                <strong>{baselineLabel}</strong>{' '}
                <span className="font-mono font-semibold text-[var(--danger)]">{beforeCount}</span>{t(' 项告警', ' findings')}
                {' → '}
                <strong>{t(comparison.targetLabel, comparison.mode === 'autofix' ? 'Auto-fix' : 'Reference Rev2')}</strong>{' '}
                <span className={`font-mono font-semibold ${afterCount === 0 ? 'text-[var(--ok)]' : 'text-[var(--warn)]'}`}>
                  {scanning ? t('复扫中...', 'Rescanning…') : t(`${afterCount} 项`, `${afterCount} findings`)}
                </span>
                {!scanning && delta > 0 && (
                  <span className="ml-1.5 rounded bg-[var(--ok-soft)] px-1.5 py-[1px] font-mono text-[10px] font-semibold text-[var(--ok)]">
                    {t(`已消除 ${delta} 项`, `Resolved: ${delta}`)}
                  </span>
                )}
              </span>
              {resolvedItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowDiffDetails((v) => !v)}
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  {showDiffDetails ? t('收起已修项', 'Hide resolved') : t(`查看已修 ${resolvedItems.length} 项`, `Show resolved (${resolvedItems.length})`)}
                  {showDiffDetails ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                </button>
              )}
            </div>
          ) : isBuggy ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-primary)]">
              <button
                type="button"
                onClick={onOpenFindings}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] hover:border-[var(--accent-border)]"
              >
                <span className="font-mono font-semibold text-[var(--accent)]">1</span>
                {t(`查错与定位（${scanning ? '...' : `${scope} ${afterCount} 项`}）`, `Locate findings (${scope} · ${scanning ? '…' : afterCount})`)}
              </button>
              <span className="text-[var(--text-tertiary)]">→</span>
              <button
                type="button"
                onClick={onOpenFixPlan}
                disabled={planning || scanning}
                className="inline-flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
              >
                <Wrench className="h-3 w-3" />
                <span className="font-mono font-semibold">2</span>
                {planning ? t('生成改法中...', 'Preparing fixes…') : t('看怎么改 / 自动修复', 'Review fixes / Auto-fix')}
              </button>
              <span className="text-[var(--text-tertiary)]">→</span>
              {pairedFixedExample && (
                <button
                  type="button"
                  onClick={onSwitchToFixed}
                  className="inline-flex items-center gap-1 rounded bg-[var(--ok)] px-2.5 py-0.5 text-[11px] font-semibold text-white hover:brightness-110"
                >
                  <Eye className="h-3 w-3" />
                  <span className="font-mono">3</span>
                  {t('切换看改好版 Rev2（前后对比）', 'Compare with Rev2')}
                </button>
              )}
            </div>
          ) : (
            <span className="text-[var(--text-primary)]">
              <strong>{t('Rev2 完整人工修订参考板', 'Rev2 manually revised reference')}</strong> ({scope} · {scanning ? t('扫描中...', 'Scanning…') : t(`${afterCount} 项告警`, `Findings: ${afterCount}`)}) · {t('对照 Rev1 学习如何处理 SCH / PCB / Gerber 问题。', 'Compare with Rev1 to review schematic, PCB and Gerber fixes.')}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {(isFixed || comparison) && pairedBuggyExample && (
            <button
              type="button"
              onClick={onSwitchToBuggy}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <ArrowLeftRight className="h-3 w-3" />
              {t('切回故障版 Rev1', 'Return to Rev1')}
            </button>
          )}
          {comparison && (
            <button
              type="button"
              onClick={onDismissComparison}
              title={t('关闭对比条', 'Dismiss comparison')}
              className="rounded p-0.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {showDiffDetails && resolvedItems.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-1.5 border-t border-[var(--accent-border)]/50 pt-2 sm:grid-cols-2 lg:grid-cols-3">
          {resolvedItems.map((item, idx) => (
            <div
              key={`${item.ruleId}-${idx}`}
              className="flex items-start gap-1.5 rounded border border-[var(--ok-border)] bg-[var(--bg-panel)] px-2 py-1 text-[10.5px]"
            >
              <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-[var(--ok)]" />
              <div className="min-w-0">
                <div className="font-mono font-semibold text-[var(--ok)]">{item.ruleId}</div>
                <div className="truncate text-[var(--text-primary)]">{localizeFindingDisplay(item, locale).title}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
