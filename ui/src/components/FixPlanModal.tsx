import { dismissOnEscape, focusPanelTitle } from './LazyChunkBoundary.tsx';
import { useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  Eye,
  FolderOpen,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { apiUrl } from '../lib/api.ts';
import {
  describeFixOperation,
  summarizeVerifyResult,
  type FixPlanOperation,
} from '../lib/fixPlanDisplay.ts';
import { localizeFindingDisplay, useI18n } from '../lib/i18n.tsx';
import type { ExampleItem, Finding } from '../types/workbench.ts';

export type { FixPlanOperation };

export interface FixPlanData {
  planId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  planHash: string;
  expiresAt: string;
  operations: FixPlanOperation[];
  manualSuggestions?: string[];
}

export function FixPlanModal({
  plan,
  findings = [],
  pairedFixedExample = null,
  onClose,
  onApplied,
  onOpenPath,
  onDownloadExport,
  onInspectRepairedBoard,
}: {
  findings?: Finding[];
  plan: FixPlanData | null;
  pairedFixedExample?: ExampleItem | null;
  onClose: () => void;
  onApplied: () => void;
  onOpenPath?: (path: string) => void;
  onDownloadExport?: (sourcePath: string) => void | Promise<void>;
  onInspectRepairedBoard?: (
    repairedPath: string,
    meta: { kind: 'autofix' | 'reference'; label: string },
  ) => void;
}) {
  const { locale, t } = useI18n();
  const [status, setStatus] = useState<'idle' | 'submitting' | 'approved' | 'rejected' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [runInfo, setRunInfo] = useState<{
    runId?: string;
    state?: string;
    isolatedContainerDir?: string;
    publishedOutputDir?: string;
    exportedEpro2Path?: string;
    openablePath?: string | null;
    artifactsAvailable?: {
      exportedEpro2: boolean;
      publishedOutputDir: boolean;
      isolatedContainerDir: boolean;
    };
    errorMessage?: string;
    passed?: boolean;
    resolvedCount?: number;
    newCount?: number;
    regressionCount?: number;
    beforeCount?: number;
    afterCount?: number;
    pcbSyncNote?: string;
    regressions?: string[];
    newFindings?: string[];
    limitations?: string[];
  } | null>(null);

  if (!plan) return null;

  function displaySuggestion(item: string) {
    if (locale !== 'en') return item;
    const match = findings.find(f => f.suggestion && item.includes(`] ${f.ruleId} (`) && item.endsWith(`): ${f.suggestion}`));
    if (!match?.suggestion) return item;
    return item.slice(0, -match.suggestion.length) + (localizeFindingDisplay(match, locale).suggestion || match.suggestion);
  }

  const manualSuggestions = Array.isArray(plan.manualSuggestions) ? plan.manualSuggestions : [];
  const handleDecision = async (decision: 'APPROVED' | 'REJECTED') => {
    setStatus('submitting');
    setMessage('');
    try {
      const resp = await fetch(apiUrl('/api/approve-and-apply'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: plan.planId, decision }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setStatus('error');
        setMessage(data.error || t('审批执行失败', 'Approval failed'));
        return;
      }
      if (decision === 'REJECTED') {
        setStatus('rejected');
        setMessage(t('已拒绝该修复计划，源工程保持 100% 零改动。', 'Plan rejected. Source project unchanged.'));
        return;
      }
      setStatus('approved');
      const runState: string = data.run?.state ?? '';
      const vrSummary = summarizeVerifyResult(data.run?.verifyResult);
      const succeeded = runState === 'SUCCEEDED' && vrSummary.passed;
      setRunInfo({
        runId: data.run?.runId,
        state: runState,
        isolatedContainerDir: data.run?.isolatedContainerDir,
        publishedOutputDir: data.run?.publishedOutputDir,
        exportedEpro2Path: data.run?.exportedEpro2Path,
        openablePath: data.run?.openablePath ?? null,
        artifactsAvailable: data.run?.artifactsAvailable,
        errorMessage: data.run?.errorMessage,
        ...vrSummary,
        passed: succeeded,
      });
      if (succeeded) {
        setMessage(t('已在隔离副本完成修复并通过复扫验证！原工程 100% 零改动。', 'Fix applied to the isolated copy and verified by rescan. Source project unchanged.'));
      } else if (runState === 'VERIFY_INCOMPLETE') {
        setMessage(t('隔离修复已执行，但复扫验证未完整完成；隔离副本已按安全策略回收，源工程 100% 零改动。', 'Rescan incomplete after applying the fix. Isolated copy removed. Source project unchanged.'));
      } else if (runState === 'TIMED_OUT') {
        setMessage(t('隔离修复执行超时，临时隔离目录已保留以便排查；源工程 100% 零改动。', 'Fix timed out. Isolated folder retained for diagnosis. Source project unchanged.'));
      } else if (runState === 'ROLLED_BACK') {
        setMessage(t('隔离修复执行异常并已安全回滚，隔离副本已清理；源工程 100% 零改动。', 'Fix failed and was rolled back. Isolated copy removed. Source project unchanged.'));
      } else {
        setMessage(t('复扫未通过（检测到未预期的回归或新增告警），隔离副本已按安全策略回收；源工程 100% 零改动。', 'Rescan detected regressions or new warnings. Isolated copy removed. Source project unchanged.'));
      }
      onApplied();
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const isRunSucceeded = Boolean(runInfo?.passed && runInfo?.state === 'SUCCEEDED');
  const exportAvailable = Boolean(
    runInfo?.exportedEpro2Path && runInfo?.artifactsAvailable?.exportedEpro2 !== false,
  );
  const publishedAvailable = Boolean(
    runInfo?.publishedOutputDir && runInfo?.artifactsAvailable?.publishedOutputDir !== false,
  );
  const inspectableAutofixPath = publishedAvailable
    ? runInfo?.publishedOutputDir
    : exportAvailable
      ? runInfo?.exportedEpro2Path
      : undefined;
  const openableRunPath =
    runInfo?.openablePath ??
    (exportAvailable
      ? runInfo?.exportedEpro2Path
      : publishedAvailable
        ? runInfo?.publishedOutputDir
        : null);

  return (
    <div onKeyDownCapture={event => dismissOnEscape(event, onClose)} className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-md">
      <div
        className="liquid-glass-floating animate-modal-enter flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--warn-soft)] text-[var(--warn)]">
              <ShieldAlert className="h-4 w-4" />
            </div>
            <div>
              <h2 tabIndex={-1} ref={focusPanelTitle} className="panel-focus-title text-sm font-semibold text-[var(--text-primary)]">
                {t('修复方案与怎么改清单（仅改隔离副本）', 'Fix Plan & Manual Guide (Isolated Copy Only)')}
              </h2>
              <div className="font-mono text-[10px] text-[var(--text-tertiary)]">
                {t(`计划编号 ${plan.planId.slice(0, 14)} · 绝不直接修改原工程`, `Plan ${plan.planId.slice(0, 14)} · Source project untouched`)}
              </div>
            </div>
          </div>
          <button
            onClick={onClose}
            className="fluent-press rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 font-mono text-[11px]">
            <div>
              <span className="text-[var(--text-tertiary)]">{t('目标工程：', 'Project: ')}</span>
              <span className="font-semibold text-[var(--text-primary)]">{plan.projectId}</span>
            </div>
            <div>
              <span className="text-[var(--text-tertiary)]">{t('源 SHA-256：', 'Source SHA-256: ')}</span>
              <span className="text-[var(--text-primary)]">{plan.sourceHash.slice(0, 14)}</span>
            </div>
            <div className="col-span-2 text-[var(--ok)]">
              {t(
                '安全承诺：所有修改仅在隔离副本中执行，并通过嘉立创官方接口自动导出修复后的 .epro2，绝不碰你的原文件。',
                'Safety guarantee: All edits run in an isolated copy and export a repaired .epro2 via EasyEDA Pro CLI. Your source project is never mutated.',
              )}
            </div>
          </div>

          {/* Tier-1 Auto-Fix Operations */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                {t(`可安全自动补齐的修复项（${plan.operations.length}）`, `Safe Tier-1 Auto-Fix Operations (${plan.operations.length})`)}
              </span>
              <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                {t('有效期至', 'Expires')} {new Date(plan.expiresAt).toLocaleTimeString()}
              </span>
            </div>

            {plan.operations.length === 0 ? (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-center text-[var(--text-secondary)]">
                {t('当前未命中白名单内的 Tier-1 自动补阻容/位号/EP 接地项；其余问题已整理在下方「具体改法清单」中。', 'No eligible Tier-1 resistor, capacitor, designator or exposed-pad grounding fixes. See the manual steps below.')}
              </div>
            ) : (
              <div className="space-y-1.5">
                {plan.operations.map((op, i) => {
                  const desc = describeFixOperation(op, locale);
                  return (
                    <div
                      key={op.id ?? i}
                      className="flex items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5"
                    >
                      <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[var(--accent)]">
                            {locale === 'en' ? desc.kindLabelEn : desc.kindLabelZh}
                          </span>
                          {desc.targetBadge && (
                            <span className="rounded bg-[var(--surface-card-solid)] px-1.5 py-0.5 font-mono text-[10px]">
                              {desc.targetBadge}
                            </span>
                          )}
                          {desc.netBadge && (
                            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                              {desc.netBadge}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 leading-relaxed text-[11px] text-[var(--text-secondary)]">
                          {desc.summary}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Manual / Topology / PCB Fix Instructions */}
          {manualSuggestions.length > 0 && (
            <div>
              <div className="mb-2 flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <ClipboardList className="h-3.5 w-3.5 text-[var(--warn)]" />
                <span>
                  {t(
                    `其余需手动/改板修复项（具体改法清单，${manualSuggestions.length} 项）`,
                    `Manual / Topology / PCB Fix Steps (${manualSuggestions.length})`,
                  )}
                </span>
              </div>
              <div className="space-y-1.5">
                {manualSuggestions.map((item, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-[var(--warn-border)]/50 bg-[var(--warn-soft)]/40 px-3.5 py-2 text-[11px] leading-relaxed text-[var(--text-primary)]"
                  >
                    <span className="mr-1.5 font-mono text-[10px] font-semibold text-[var(--warn)]">
                      #{idx + 1}
                    </span>
                    {displaySuggestion(item)}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Reference Rev2 Comparison Callout (works even without local EasyEDA Pro) */}
          {pairedFixedExample && onInspectRepairedBoard && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/60 p-3">
              <div className="min-w-0 flex-1 text-[11px] text-[var(--text-primary)]">
                <div className="font-semibold text-[var(--accent)]">
                  {t('对照查看完整改好版（Rev2 人工修订成品）', 'Compare with the manually revised Rev2 board')}
                </div>
                <div className="mt-0.5 text-[var(--text-secondary)]">
                  {t('即使本机未安装嘉立创 EDA 或存在需要改 PCB/拓扑的问题，也可直接切换查看 Rev2 图纸与四阶段前后复扫对比。', 'View Rev2 drawings and compare all four review stages, even without EasyEDA or when PCB or topology changes are needed.')}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onInspectRepairedBoard(pairedFixedExample.path, {
                    kind: 'reference',
                    label: t('Rev2 完整人工修订对照版', 'Rev2 manual revision'),
                  });
                  onClose();
                }}
                className="fluent-press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
              >
                <Eye className="h-3.5 w-3.5" />
                {t('看改好版 Rev2 对比', 'Compare with Rev2')}
              </button>
            </div>
          )}

          {status === 'approved' && (
            <div
              className={`space-y-2.5 rounded-xl border p-3.5 ${
                isRunSucceeded
                  ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]'
                  : runInfo?.state === 'VERIFY_INCOMPLETE' || runInfo?.state === 'TIMED_OUT'
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
              }`}
            >
              <div className="flex items-center gap-2 font-semibold">
                {isRunSucceeded ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : runInfo?.state === 'VERIFY_INCOMPLETE' || runInfo?.state === 'TIMED_OUT' ? (
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertOctagon className="h-4 w-4 shrink-0" />
                )}
                <span>{message}</span>
              </div>
              {runInfo?.runId && (
                <div className="font-mono text-[11px]">
                  {t('记录编号:', 'Run ID')} {runInfo.runId.slice(0, 14)}
                  {typeof runInfo.resolvedCount === 'number'
                    ? t(` · 已消除 ${runInfo.resolvedCount} 项告警 · 新增 ${runInfo.newCount ?? 0} 项 · 回归 ${runInfo.regressionCount ?? 0} 项`, ` · Resolved ${runInfo.resolvedCount} · New ${runInfo.newCount ?? 0} · Regressions ${runInfo.regressionCount ?? 0}`)
                    : typeof runInfo.beforeCount === 'number' && typeof runInfo.afterCount === 'number'
                      ? t(` · 告警变化: ${runInfo.beforeCount} → ${runInfo.afterCount}`, ` · Warnings: ${runInfo.beforeCount} → ${runInfo.afterCount}`)
                      : ''}
                </div>
              )}
              {runInfo?.errorMessage && (
                <div className="rounded-lg bg-black/10 px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed">
                  {runInfo.errorMessage}
                </div>
              )}
              {runInfo?.pcbSyncNote && (
                <div className="text-[11px] opacity-90">{runInfo.pcbSyncNote}</div>
              )}

              {!isRunSucceeded && (runInfo?.regressions?.length ?? 0) > 0 && (
                <div className="space-y-1 rounded-lg bg-black/10 p-2.5 font-mono text-[10.5px]">
                  <div className="font-sans font-semibold">{t('复扫回归明细：', 'Rescan regressions')}</div>
                  {runInfo!.regressions!.slice(0, 8).map((item, idx) => (
                    <div key={idx} className="break-all">• {item}</div>
                  ))}
                  {runInfo!.regressions!.length > 8 && (
                    <div>... {runInfo!.regressions!.length - 8} {t('项', 'more')}</div>
                  )}
                </div>
              )}

              {!isRunSucceeded && (runInfo?.newFindings?.length ?? 0) > 0 && (
                <div className="space-y-1 rounded-lg bg-black/10 p-2.5 font-mono text-[10.5px]">
                  <div className="font-sans font-semibold">{t('复扫新增告警：', 'New findings')}</div>
                  {runInfo!.newFindings!.slice(0, 8).map((item, idx) => (
                    <div key={idx} className="break-all">• {item}</div>
                  ))}
                  {runInfo!.newFindings!.length > 8 && (
                    <div>... {runInfo!.newFindings!.length - 8} {t('项', 'more')}</div>
                  )}
                </div>
              )}

              {(runInfo?.limitations?.length ?? 0) > 0 && (
                <div className="space-y-1 rounded-lg bg-black/10 p-2.5 text-[10.5px] opacity-90">
                  <div className="font-semibold">{t('验证说明：', 'Verification notes')}</div>
                  {runInfo!.limitations!.slice(0, 6).map((item, idx) => (
                    <div key={idx} className="break-all">• {item}</div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {inspectableAutofixPath && onInspectRepairedBoard && (
                  <button
                    type="button"
                    onClick={() => {
                      onInspectRepairedBoard(inspectableAutofixPath, {
                        kind: 'autofix',
                        label: t('隔离自动修复产物', 'Isolated fix output'),
                      });
                      onClose();
                    }}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {t('立即在工作台查看修好后的图纸与对比', 'Inspect repaired drawings and compare in the workbench')}
                  </button>
                )}

                {exportAvailable && runInfo?.exportedEpro2Path && (
                  <button
                    type="button"
                    onClick={() => {
                      if (onDownloadExport) void onDownloadExport(runInfo.exportedEpro2Path!);
                    }}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--ok)] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {t('下载修好的 .epro2（导入嘉立创）', 'Download repaired .epro2 for EasyEDA')}
                  </button>
                )}

                {onOpenPath && openableRunPath && (
                  <button
                    type="button"
                    onClick={() => onOpenPath(openableRunPath)}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-105"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t('在文件夹中查看', 'Show in folder')}
                  </button>
                )}
              </div>
            </div>
          )}

          {status === 'rejected' && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 text-[var(--text-secondary)]">
              {message}
            </div>
          )}

          {status === 'error' && (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-[var(--danger)]">
              <AlertOctagon className="h-4 w-4 shrink-0" />
              <span>{message}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3">
          {status === 'idle' && plan.operations.length > 0 ? (
            <>
              <button
                onClick={() => void handleDecision('REJECTED')}
                className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <XCircle className="h-3.5 w-3.5" />
                {t('拒绝计划', 'Reject Plan')}
              </button>
              <button
                onClick={() => void handleDecision('APPROVED')}
                className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--ok)] px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {t('批准并隔离执行修复', 'Approve & Apply in Isolation')}
              </button>
            </>
          ) : status === 'submitting' ? (
            <div className="inline-flex items-center gap-2 text-xs text-[var(--accent)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t('正在隔离副本中执行修复、复扫并导出 .epro2...', 'Applying fix in isolation, rescanning, and exporting .epro2...')}</span>
            </div>
          ) : (
            <button
              onClick={onClose}
              className="fluent-press rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)]"
            >
              {t('完成关闭', 'Done')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
