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
      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide ${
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
): { label: string; tone: 'ok' | 'danger' | 'warn' | 'unknown' | 'accent' } {
  if (isRunning || runState === 'RUNNING') return { label: 'Running', tone: 'accent' };
  if (!runState || runState === 'NOT_RUN' || runState === 'UNSUPPORTED') {
    return { label: 'Not Imported', tone: 'unknown' };
  }
  if (runState === 'STALE') return { label: 'Stale', tone: 'warn' };
  if (runState === 'CANCELLED') return { label: 'Incomplete', tone: 'warn' };
  if (conclusion === 'FAIL') return { label: 'Failed', tone: 'danger' };
  if (conclusion === 'RISK') return { label: 'Risk', tone: 'warn' };
  if (conclusion === 'PASS') return { label: 'Passed', tone: 'ok' };
  return { label: 'Incomplete', tone: 'unknown' };
}

export function StageStatePill({
  runState,
  conclusion,
  isRunning,
}: {
  runState?: StageRunState;
  conclusion?: UnifiedConclusion;
  isRunning?: boolean;
}) {
  const { label, tone } = deriveStageDisplayStatus(runState, conclusion, isRunning);
  const cls: Record<string, string> = {
    ok: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]',
    danger: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
    warn: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    unknown: 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]',
    accent: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]',
  };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${cls[tone]}`}>
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          tone === 'accent' ? 'animate-pulse bg-[var(--accent)]' : 'bg-current'
        }`}
      />
      {label}
    </span>
  );
}
