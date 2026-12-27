// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';
import { Activity, ChevronDown, ChevronRight, ExternalLink, Play } from 'lucide-react';
import { useI18n } from '../../lib/i18n.tsx';
import {
  classifyPreflightJobBadge,
  EMPTY_PAD_GROUP_LABELS,
  EMPTY_PAD_GROUP_ORDER,
  formatPreflightRatio,
  REGULATOR_STEP_LABELS,
  REGULATOR_STEP_ORDER,
  regulatorStepBadge,
  resolveBoundPreflight,
  SIM_PREFLIGHT_BOUNDARY_NOTE,
  SIM_PREFLIGHT_SCOPE,
  summarizePreflight,
} from '../../lib/simulationPreflightDisplay.ts';
import type { PreflightBoard, ScanRecord } from '../../types/workbench.ts';
import { rigorBadgeClass, rigorStateLabel, type RigorState } from './autoLabDisplay.ts';

function RigorBadge({ state, label }: { state: RigorState; label?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border px-1.5 py-[0.5px] font-mono text-[10px] font-semibold leading-tight tracking-wide ${rigorBadgeClass(state)}`}
    >
      {label ?? rigorStateLabel(state)}
    </span>
  );
}

export interface SimulationPreflightCardProps {
  scan: ScanRecord | null;
  projectPath: string;
  scannedPath?: string;
  scanError?: string;
  scanning: boolean;
  simPreflightEnabled: boolean;
  onToggleSimPreflight?: (enabled: boolean) => void;
  onRunPreflightNow?: () => void;
  onOpenCircuitLab?: () => void;
}

function RatioPill({ label, n, d }: { label: string; n: number; d: number }) {
  const value = formatPreflightRatio({ n, d });
  return (
    <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px]">
      <span className="text-[var(--text-secondary)]">{label}</span>
      {d > 0 ? (
        <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">{value}</span>
      ) : (
        <RigorBadge state="UNKNOWN" />
      )}
    </div>
  );
}

function formatResultValue(value: number, unit: string): string {
  const formatted = Number.isFinite(value) ? String(Number(value.toPrecision(6))) : String(value);
  return unit ? `${formatted} ${unit}` : formatted;
}

function BoardPreflightSection({ board, defaultOpen }: { board: PreflightBoard; defaultOpen: boolean }) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const { counts: c, coverage: v, emptyPads } = board;
  const activeJobs = board.jobs.filter((j) => j.state !== 'outOfScope');
  const outOfScopeJobs = board.jobs.filter((j) => j.state === 'outOfScope');

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)]/70">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          )}
          <span className="font-mono text-[11.5px] font-semibold text-[var(--text-primary)]">
            {board.boardId}
          </span>
          <RigorBadge state="UNKNOWN" label="UNKNOWN" />
          <span className="truncate text-[11px] text-[var(--text-secondary)]">{board.reason}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
          <span>
            {t('成功/尝试', 'Solved/Tried')} {c.succeeded}/{c.attempted}
          </span>
          <span>
            {t('跳过', 'Skip')} {c.skipped}
          </span>
          <span className={c.rejected > 0 ? 'font-semibold text-[var(--warn)]' : ''}>
            {t('拒绝', 'Reject')} {c.rejected}
          </span>
          <span className={c.errors > 0 ? 'font-semibold text-[var(--danger)]' : ''}>
            {t('错误', 'Err')} {c.errors}
          </span>
        </div>
      </button>

      {open && (
        <div className="space-y-3 border-t border-[var(--border-subtle)] px-3 py-2.5 text-[11px]">
          {/* Per-board coverage ratios */}
          <div className="flex flex-wrap items-center gap-1.5">
            <RatioPill label={t('元件分类', 'Classified')} n={v.classified.n} d={v.classified.d} />
            <RatioPill label={t('非 NC 引脚有网', 'Connected Pins')} n={v.connectedPins.n} d={v.connectedPins.d} />
            <RatioPill label={t('求解涉及元件', 'Solved Parts')} n={v.solvedParts.n} d={v.solvedParts.d} />
            <RatioPill label={t('工况收敛', 'Converged')} n={v.converged.n} d={v.converged.d} />
          </div>

          {/* Rejected & Skipped modules */}
          {(board.rejected.length > 0 || board.skipped.length > 0) && (
            <div className="space-y-1">
              <div className="font-semibold text-[var(--text-primary)]">
                {t(
                  `拒绝 (${board.rejected.length}) 与跳过 (${board.skipped.length})`,
                  `Rejected (${board.rejected.length}) & Skipped (${board.skipped.length})`,
                )}
              </div>
              <div className="space-y-1">
                {board.rejected.map((item, idx) => (
                  <div
                    key={`rej-${item.moduleId}-${idx}`}
                    className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)]/50 px-2.5 py-1.5"
                  >
                    <RigorBadge state="FAIL" label={`拒绝${item.code ? ` · ${item.code}` : ''}`} />
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{item.moduleId}</span>
                    <span className="text-[var(--text-secondary)]">{item.reason}</span>
                  </div>
                ))}
                {board.skipped.map((item, idx) => (
                  <div
                    key={`skip-${item.moduleId}-${idx}`}
                    className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5"
                  >
                    <RigorBadge state="UNKNOWN" label={t('跳过', 'SKIP')} />
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{item.moduleId}</span>
                    <span className="text-[var(--text-secondary)]">{item.reason}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active op/dc jobs */}
          {activeJobs.length > 0 && (
            <div className="space-y-1">
              <div className="font-semibold text-[var(--text-primary)]">
                {t(`局部直流工况 (${activeJobs.length})`, `Local DC/OP Jobs (${activeJobs.length})`)}
              </div>
              <div className="space-y-1">
                {activeJobs.map((job, idx) => {
                  const badge = classifyPreflightJobBadge(job);
                  const valText = job.result
                    ? formatResultValue(job.result.value, job.result.unit)
                    : job.reason || '';
                  return (
                    <div
                      key={`${job.moduleId}-${job.mode}-${job.probe}-${idx}`}
                      className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <RigorBadge state={badge.state} label={badge.label} />
                          <span className="font-mono font-semibold text-[var(--text-primary)]">
                            {job.moduleId}
                          </span>
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-[0.5px] font-mono text-[10px] text-[var(--text-secondary)]">
                            {job.mode}
                          </span>
                          <span className="font-mono text-[10.5px] text-[var(--accent)]">
                            {job.probe}
                          </span>
                          {job.refs.length > 0 && (
                            <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                              [{job.refs.join(', ')}]
                            </span>
                          )}
                        </div>
                        {job.assumption && (
                          <div className="text-[10.5px] text-[var(--text-secondary)]">
                            {t('假设：', 'Assumption: ')}
                            {job.assumption}
                          </div>
                        )}
                      </div>
                      {valText && (
                        <div className="shrink-0 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                          {valText}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {outOfScopeJobs.length > 0 && (
            <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5">
              <summary className="cursor-pointer font-medium text-[var(--text-secondary)]">
                {t(
                  `范围外工况 (${outOfScopeJobs.length}，仅支持 op/dc；查看 AC/瞬态请前往电路仿真实验室)`,
                  `Out-of-scope jobs (${outOfScopeJobs.length}, op/dc only; inspect AC/tran in Circuit Lab)`,
                )}
              </summary>
              <div className="mt-1.5 space-y-1">
                {outOfScopeJobs.map((job, idx) => (
                  <div key={`oos-${job.moduleId}-${job.mode}-${idx}`} className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                    <RigorBadge state="NOT_APPLICABLE" label={job.mode} />
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{job.moduleId}</span>
                    <span className="font-mono text-[var(--accent)]">{job.probe}</span>
                    <span className="font-mono text-[10px] text-[var(--text-tertiary)]">[{job.refs.join(', ')}]</span>
                  </div>
                ))}
              </div>
            </details>
          )}

          {/* Switching Regulator 6-Step Traces */}
          {board.regulatorTraces.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-[var(--text-primary)]">
                {t('开关稳压器六步拓扑追踪（拓扑证据，非整板签核）', 'Switching Regulator 6-Step Trace (Topology Evidence)')}
              </div>
              {board.regulatorTraces.map((trace, tIdx) => (
                <div
                  key={`${trace.moduleId}-${tIdx}`}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-2.5"
                >
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                    <span className="font-semibold text-[var(--text-primary)]">{trace.moduleId}</span>
                    <span className="text-[var(--text-tertiary)]">[{trace.refs.join(', ')}]</span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 @md:grid-cols-2 @xl:grid-cols-3">
                    {REGULATOR_STEP_ORDER.map((stepKey) => {
                      const step = trace.steps[stepKey];
                      const meta = REGULATOR_STEP_LABELS[stepKey];
                      const badge = regulatorStepBadge(step.result);
                      return (
                        <div
                          key={stepKey}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-semibold text-[var(--text-primary)]">
                              {locale === 'en' ? meta.en : meta.zh}
                            </span>
                            <RigorBadge state={badge.state} label={badge.label} />
                          </div>
                          {step.reason && (
                            <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">
                              {step.reason}
                            </div>
                          )}
                          {step.candidates.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {step.candidates.map((cand, cIdx) => (
                                <span
                                  key={`${cand.ref}-${cand.pin}-${cIdx}`}
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-1.5 py-[0.5px] font-mono text-[9.5px] text-[var(--text-primary)]"
                                >
                                  {cand.ref}.{cand.pin}={cand.net || cand.node}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Empty Pads 3-Category Attribution */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {t('空网焊盘三类归因', 'Empty Pad Attribution')}
              </span>
              {!emptyPads.available && (
                <RigorBadge state="UNKNOWN" label={t('UNKNOWN · 未采集 PCB 焊盘', 'UNKNOWN · No PCB Pads')} />
              )}
            </div>
            {!emptyPads.available ? (
              <div className="rounded-lg border border-[var(--unknown-border)] bg-[var(--unknown-soft)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-secondary)]">
                {t(
                  '未采集 PCB 焊盘几何与焊盘网络数据，空网归因为 UNKNOWN，不得解读为零异常。',
                  'PCB pad data was not collected; empty pad status is UNKNOWN and must not be read as zero anomalies.',
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 @md:grid-cols-3">
                {EMPTY_PAD_GROUP_ORDER.map((groupKey) => {
                  const meta = EMPTY_PAD_GROUP_LABELS[groupKey];
                  const count = emptyPads.counts[groupKey] ?? 0;
                  const items = emptyPads.items.filter((item) => item.reason === groupKey);
                  return (
                    <div
                      key={groupKey}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-2"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {locale === 'en' ? meta.en : meta.zh}
                        </span>
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-[0.5px] font-mono text-[10px] font-semibold tabular-nums text-[var(--text-primary)]">
                          {count}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[10px] text-[var(--text-tertiary)]">
                        {locale === 'en' ? meta.descEn : meta.descZh}
                      </div>
                      {items.length > 0 && (
                        <div className="mt-1.5 flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                          {items.map((pad, pIdx) => (
                            <span
                              key={`${pad.designator}-${pad.pinNumber}-${pad.padIndex}-${pIdx}`}
                              className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-[0.5px] font-mono text-[9.5px] text-[var(--text-primary)]"
                              title={pad.schematicPin ? `pin=${pad.schematicPin} net=${pad.schematicNet || ''}` : undefined}
                            >
                              {pad.designator}.{pad.pinNumber}
                              {pad.schematicNet ? ` (${pad.schematicNet})` : ''}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function SimulationPreflightCard(props: SimulationPreflightCardProps) {
  const { t } = useI18n();
  const bound = resolveBoundPreflight({
    scan: props.scan,
    projectPath: props.projectPath,
    scannedPath: props.scannedPath,
    scanError: props.scanError,
  });
  const [expanded, setExpanded] = useState(bound.status === 'ready');
  useEffect(() => {
    if (bound.status === 'ready') setExpanded(true);
  }, [bound.status, props.scan?.scanId]);

  const summary = bound.preflight ? summarizePreflight(bound.preflight) : null;
  const scopeText = bound.preflight?.scope || t(SIM_PREFLIGHT_SCOPE, 'Offline local DC/circuit preflight only. Board function and hardware remain unverified.');

  return (
    <section
      data-testid="sim-preflight-card"
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3.5 text-xs shadow-[var(--shadow-card)]"
    >
      {/* Always-visible honest boundary header */}
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex min-w-[240px] flex-1 items-start gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            title={expanded ? t('收起预检详情', 'Collapse preflight') : t('展开预检详情', 'Expand preflight')}
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="font-semibold text-[var(--text-primary)]">{scopeText}</span>
              <RigorBadge
                state={bound.status === 'ready' ? 'UNKNOWN' : 'NOT_APPLICABLE'}
                label={bound.status === 'ready' ? t('功能: UNKNOWN', 'Function: UNKNOWN') : t('未运行', 'NOT_RUN')}
              />
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              {t(SIM_PREFLIGHT_BOUNDARY_NOTE, 'Convergence applies only to the listed conditions. Unverified functions remain UNKNOWN.')}
              {bound.preflight?.reason ? ` · ${bound.preflight.reason}` : ''}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {props.onToggleSimPreflight && (
            <label
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)]"
              title={t('仅跑局部直流/工作点预检，默认关闭，不拖慢普通扫描', 'Run local DC/OP preflight only; off by default')}
            >
              <input
                type="checkbox"
                data-testid="sim-preflight-findings-toggle"
                checked={props.simPreflightEnabled}
                disabled={props.scanning}
                onChange={(e) => props.onToggleSimPreflight!(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>{t('离线局部预检', 'Offline DC Preflight')}</span>
            </label>
          )}
          {bound.status !== 'ready' && props.onRunPreflightNow && props.projectPath.trim() && (
            <button
              type="button"
              disabled={props.scanning}
              onClick={props.onRunPreflightNow}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white disabled:opacity-50"
            >
              <Play className="h-3 w-3" />
              <span>{t('开启并重扫', 'Enable & Rescan')}</span>
            </button>
          )}
          {props.onOpenCircuitLab && (
            <button
              type="button"
              onClick={props.onOpenCircuitLab}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <span>{t('电路仿真实验室查看波形', 'Open Circuit Lab Waveforms')}</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Not-run or cleared state: concise, no zero-filling */}
      {bound.status !== 'ready' && (
        <div className="mt-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
          {bound.status === 'cleared'
            ? bound.clearedReason
            : t(
                '当前扫描未运行离线局部仿真预检（默认关闭，不拖慢普通扫描；历史记录不补零）。勾选「离线局部预检」后重扫即可生成局部直流工况与拓扑追踪证据。',
                'Offline local simulation preflight was not run for this scan (off by default; legacy reports are never zero-filled). Enable the toggle and rescan to collect local DC & topology evidence.',
              )}
        </div>
      )}

      {/* Core summary metrics when preflight has run */}
      {bound.status === 'ready' && bound.preflight && summary && (
        <>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <RatioPill label={t('元件分类', 'Classified')} n={summary.coverage.classified.n} d={summary.coverage.classified.d} />
            <RatioPill label={t('非 NC 引脚有网', 'Connected Pins')} n={summary.coverage.connectedPins.n} d={summary.coverage.connectedPins.d} />
            <RatioPill label={t('求解涉及元件', 'Solved Parts')} n={summary.coverage.solvedParts.n} d={summary.coverage.solvedParts.d} />
            <RatioPill label={t('工况收敛', 'Converged')} n={summary.coverage.converged.n} d={summary.coverage.converged.d} />

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 font-mono text-[11px] tabular-nums">
              <span className="text-[var(--text-secondary)]">{t('成功/尝试', 'Solved/Tried')}</span>
              <span className="font-semibold text-[var(--text-primary)]">
                {summary.counts.succeeded}/{summary.counts.attempted}
              </span>
            </div>
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 font-mono text-[11px] tabular-nums">
              <span className="text-[var(--text-secondary)]">{t('跳过', 'Skipped')}</span>
              <span className="font-semibold text-[var(--text-primary)]">{summary.counts.skipped}</span>
            </div>
            <div
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] tabular-nums ${
                summary.counts.rejected > 0
                  ? 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              <span>{t('拒绝', 'Rejected')}</span>
              <span className="font-semibold">{summary.counts.rejected}</span>
            </div>
            <div
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] tabular-nums ${
                summary.counts.errors > 0
                  ? 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              <span>{t('执行错误', 'Errors')}</span>
              <span className="font-semibold">{summary.counts.errors}</span>
            </div>
            {summary.counts.outOfScope > 0 && (
              <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--na-border)] bg-[var(--na-soft)] px-2 py-1 font-mono text-[10.5px] tabular-nums text-[var(--na)]">
                <span>{t('范围外', 'Out-of-Scope')}</span>
                <span className="font-semibold">{summary.counts.outOfScope}</span>
              </div>
            )}
            {summary.counts.unattempted > 0 && (
              <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--unknown-border)] bg-[var(--unknown-soft)] px-2 py-1 font-mono text-[10.5px] tabular-nums text-[var(--unknown)]">
                <span>{t('未运行', 'Unattempted')}</span>
                <span className="font-semibold">{summary.counts.unattempted}</span>
              </div>
            )}
          </div>

          {expanded && (
            <div className="mt-2.5 max-h-[38vh] space-y-2 overflow-y-auto border-t border-[var(--border-subtle)] pt-2.5 pr-1">
              <div className="text-[11px] text-[var(--text-tertiary)]">
                {t(
                  '首版预检不内嵌直流波形图；如需交互查看直流/瞬态曲线，请前往「电路仿真」页按对应模块参数重新运行。',
                  'Waveforms are not embedded in Findings/reports; open the Circuit Lab tab to inspect DC/transient curves interactively.',
                )}
              </div>
              {bound.boards.length === 0 ? (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                  {t('当前板无预检明细数据。', 'No per-board preflight details available.')}
                </div>
              ) : (
                bound.boards.map((board, idx) => (
                  <BoardPreflightSection
                    key={`${board.boardId}-${idx}`}
                    board={board}
                    defaultOpen={idx === 0}
                  />
                ))
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
