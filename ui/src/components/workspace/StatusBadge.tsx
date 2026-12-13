import type { StageRunState, UnifiedConclusion } from '../../types/workbench.ts';

export function ConclusionBadge({ conclusion }: { conclusion?: UnifiedConclusion | string }) {
  const norm = (conclusion || 'UNKNOWN').toUpperCase();
  const styles: Record<string, string> = {
    PASS: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]',
    FAIL: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
    RISK: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    UNKNOWN: 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]',
    NOT_APPLICABLE: 'border-[var(--na-border)] bg-[var(--na-soft)] text-[var(--na)]',
    'N/A': 'border-[var(--na-border)] bg-[var(--na-soft)] text-[var(--na)]',
  };
  const label = norm === 'NOT_APPLICABLE' ? 'N/A' : norm;
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border px-1.5 py-[1px] font-mono text-[10px] font-semibold leading-tight tracking-wide ${
        styles[norm] ?? styles.UNKNOWN
      }`}
    >
      {label}
    </span>
  );
}

export function deriveStageDisplayStatus(
  runState?: StageRunState,
  conclusion?: UnifiedConclusion,
  isRunning?: boolean,
  locale: 'zh' | 'en' = 'zh',
  compact = false,
): { label: string; tone: 'ok' | 'danger' | 'warn' | 'unknown' | 'accent' } {
  const en = locale === 'en';
  if (isRunning || runState === 'RUNNING') {
    return { label: en ? 'Running' : '审查中', tone: 'accent' };
  }
  if (!runState || runState === 'NOT_RUN' || runState === 'UNSUPPORTED') {
    return { label: compact ? (en ? 'None' : '未导入') : (en ? 'Not Imported' : '未导入'), tone: 'unknown' };
  }
  if (runState === 'STALE') return { label: en ? 'Stale' : '已失效', tone: 'warn' };
  if (runState === 'CANCELLED') return { label: en ? 'Incomplete' : '未完成', tone: 'warn' };
  if (conclusion === 'FAIL') return { label: 'FAIL', tone: 'danger' };
  if (conclusion === 'RISK') return { label: 'RISK', tone: 'warn' };
  if (conclusion === 'PASS') return { label: 'PASS', tone: 'ok' };
  return { label: 'UNKNOWN', tone: 'unknown' };
}

export function StageStatePill({
  runState,
  conclusion,
  isRunning,
  locale = 'zh',
  compact = false,
}: {
  runState?: StageRunState;
  conclusion?: UnifiedConclusion;
  isRunning?: boolean;
  locale?: 'zh' | 'en';
  compact?: boolean;
}) {
  const { label, tone } = deriveStageDisplayStatus(runState, conclusion, isRunning, locale, compact);
  const cls: Record<string, string> = {
    ok: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]',
    danger: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
    warn: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    unknown: 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]',
    accent: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]',
  };
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded border font-mono font-semibold ${
        compact ? 'px-1 py-[1px] text-[9px] leading-tight' : 'px-1.5 py-0.5 text-[10px]'
      } ${cls[tone]}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          tone === 'accent' ? 'animate-pulse bg-[var(--accent)]' : 'bg-current'
        }`}
      />
      {label}
    </span>
  );
}
