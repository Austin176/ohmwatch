import { Download, FolderOpen, History, ShieldCheck } from 'lucide-react';
import { useI18n } from '../lib/i18n.tsx';
import type { RunRecordSummary } from '../types/workbench.ts';
import { LiquidGlass } from './LiquidGlass.tsx';
import { handleSpotlightMove } from './LiquidGlassFilters.tsx';

export interface RepairHistoryViewProps {
  runs: RunRecordSummary[];
  onOpenPath: (path: string) => void;
  onDownloadExport?: (sourcePath: string) => void;
}

const STATE_LABEL: Record<string, { zh: string; en: string; cls: string; dot: string }> = {
  SUCCEEDED: {
    zh: '修复并复扫通过',
    en: 'Fixed & Verified',
    cls: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]',
    dot: 'bg-[var(--ok)]',
  },
  APPROVED: {
    zh: '已批准',
    en: 'Approved',
    cls: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]',
    dot: 'bg-[var(--accent)]',
  },
  FAILED: {
    zh: '验证未通过',
    en: 'Verification Failed',
    cls: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
    dot: 'bg-[var(--danger)]',
  },
  ROLLED_BACK: {
    zh: '已安全回滚',
    en: 'Rolled Back',
    cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    dot: 'bg-[var(--warn)]',
  },
  TIMED_OUT: {
    zh: '执行超时',
    en: 'Timed Out',
    cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    dot: 'bg-[var(--warn)]',
  },
  VERIFY_INCOMPLETE: {
    zh: '复扫未完成',
    en: 'Verification Incomplete',
    cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
    dot: 'bg-[var(--warn)]',
  },
  CLEANED: {
    zh: '已清理',
    en: 'Cleaned',
    cls: 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]',
    dot: 'bg-[var(--text-tertiary)]',
  },
};

export function RepairHistoryView({ runs, onOpenPath, onDownloadExport }: RepairHistoryViewProps) {
  const { t } = useI18n();
  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-5">
      <LiquidGlass
        radius={22}
        bezel={20}
        refraction={18}
        chromatic={2.5}
        blur={20}
        variant="floating"
        onMouseMove={handleSpotlightMove}
        className="spotlight-card flex flex-wrap items-center justify-between gap-3 p-4"
      >
        <div>
          <span className="mb-1 inline-flex items-center gap-1.5 rounded-md border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--ok)]">
            <ShieldCheck className="h-3 w-3" />
            {t('审查记录', 'Audit history')} · {runs.length}
          </span>
          <h2 className="hero-metallic-title text-lg font-bold tracking-tight">
            {t('自动修复历史记录', 'Controlled Repair History')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {t(
              '所有自动修复均在隔离副本中完成，源工程始终保持零改动；可直接下载修复后的 .epro2 导回嘉立创。',
              'All controlled fixes execute on an isolated copy so your source project remains untouched. Download the repaired .epro2 to import into EasyEDA Pro.',
            )}
          </p>
        </div>
      </LiquidGlass>

      {runs.length === 0 ? (
        <div
          onMouseMove={handleSpotlightMove}
          className="fluent-card spotlight-card flex flex-col items-center justify-center rounded-3xl p-12 text-center"
        >
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--accent)]">
            <History className="h-5 w-5" />
          </div>
          <p className="text-sm font-semibold text-[var(--text-primary)]">
            {t('暂无受控自动修复记录', 'No Controlled Repair Runs Yet')}
          </p>
          <p className="mt-1 max-w-sm text-xs text-[var(--text-secondary)]">
            {t(
              '在「体检报告」页点击「安全自动修复」并批准方案后，每次隔离执行与复扫产物都会在此永久留痕。',
              'Run Controlled Fix from the Audit Report tab and approve a plan; every isolated run and verified .epro2 export will appear here.',
            )}
          </p>
        </div>
      ) : (
        <div className="fluent-card overflow-hidden rounded-2xl">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] font-mono text-[10px] tracking-wider text-[var(--text-secondary)] uppercase">
              <tr>
                <th className="px-4 py-3">{t('记录编号', 'Run ID')}</th>
                <th className="px-4 py-3">{t('工程', 'Project')}</th>
                <th className="px-4 py-3">{t('状态', 'Status')}</th>
                <th className="px-4 py-3">{t('产物操作', 'Artifacts')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {runs.map((r) => {
                const st = STATE_LABEL[r.state] ?? {
                  zh: r.state,
                  en: r.state,
                  cls: 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]',
                  dot: 'bg-[var(--text-tertiary)]',
                };
                return (
                  <tr key={r.runId} className="transition-colors hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-3 font-mono text-[11px] font-semibold text-[var(--accent)]">
                      {r.runId.slice(0, 14)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs font-medium text-[var(--text-primary)]">
                      {r.projectId}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${st.cls}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                        {t(st.zh, st.en)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(() => {
                          const exportOk = Boolean(
                            r.exportedEpro2Path && r.artifactsAvailable?.exportedEpro2 !== false,
                          );
                          const openTarget =
                            r.openablePath !== undefined
                              ? r.openablePath
                              : r.state === 'SUCCEEDED'
                                ? (r.exportedEpro2Path || r.publishedOutputDir || r.isolatedContainerDir || null)
                                : null;
                          if (!exportOk && !openTarget) {
                            return (
                              <span className="inline-flex items-center rounded-lg bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-tertiary)]">
                                {t('已安全回收', 'Safely Recycled')}
                              </span>
                            );
                          }
                          return (
                            <>
                              {exportOk && r.exportedEpro2Path && (
                                <button
                                  type="button"
                                  onClick={() => onDownloadExport?.(r.exportedEpro2Path!)}
                                  className="liquid-cta-primary fluent-press inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-semibold text-white"
                                >
                                  <Download className="h-3 w-3" />
                                  {t('下载 .epro2', 'Download .epro2')}
                                </button>
                              )}
                              {openTarget && (
                                <button
                                  type="button"
                                  onClick={() => onOpenPath(openTarget)}
                                  className="liquid-glass-pill fluent-press inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                >
                                  <FolderOpen className="h-3 w-3" />
                                  {t('打开目录', 'Open Folder')}
                                </button>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
