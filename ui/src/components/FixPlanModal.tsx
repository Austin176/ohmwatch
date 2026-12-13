import { useState } from 'react';
import {
  AlertOctagon,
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
import { useI18n } from '../lib/i18n.tsx';
import type { ExampleItem } from '../types/workbench.ts';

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
  pairedFixedExample = null,
  onClose,
  onApplied,
  onOpenPath,
  onInspectRepairedBoard,
}: {
  plan: FixPlanData | null;
  pairedFixedExample?: ExampleItem | null;
  onClose: () => void;
  onApplied: () => void;
  onOpenPath?: (path: string) => void;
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
    isolatedContainerDir?: string;
    publishedOutputDir?: string;
    exportedEpro2Path?: string;
    passed?: boolean;
    resolvedCount?: number;
    newCount?: number;
    regressionCount?: number;
    beforeCount?: number;
    afterCount?: number;
    pcbSyncNote?: string;
  } | null>(null);

  if (!plan) return null;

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
        setMessage(data.error || '审批执行失败');
        return;
      }
      if (decision === 'REJECTED') {
        setStatus('rejected');
        setMessage('已拒绝该修复计划，源工程保持 100% 零改动。');
        return;
      }
      setStatus('approved');
      const vrSummary = summarizeVerifyResult(data.run?.verifyResult);
      setRunInfo({
        runId: data.run?.runId,
        isolatedContainerDir: data.run?.isolatedContainerDir,
        publishedOutputDir: data.run?.publishedOutputDir,
        exportedEpro2Path: data.run?.exportedEpro2Path,
        ...vrSummary,
      });
      setMessage(
        vrSummary.passed
          ? '已在隔离副本完成修复并通过复扫验证！原工程 100% 零改动。'
          : '已在隔离副本应用修改，请查看复扫细节或直接打开产物对比。',
      );
      onApplied();
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const inspectableAutofixPath = runInfo?.publishedOutputDir || runInfo?.exportedEpro2Path;

  return (
    <div className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-md">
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
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                {t('修复方案与怎么改清单（仅改隔离副本）', 'Fix Plan & Manual Guide (Isolated Copy Only)')}
              </div>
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
                当前未命中白名单内的 Tier-1 自动补阻容/位号/EP 接地项；其余问题已整理在下方「具体改法清单」中。
              </div>
            ) : (
              <div className="space-y-1.5">
                {plan.operations.map((op, i) => {
                  const desc = describeFixOperation(op);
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
                    {item}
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
                  对照查看完整改好版（Rev2 人工修订成品）
                </div>
                <div className="mt-0.5 text-[var(--text-secondary)]">
                  即使本机未安装嘉立创 EDA 或存在需要改 PCB/拓扑的问题，也可直接切换查看 Rev2 图纸与四阶段前后复扫对比。
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onInspectRepairedBoard(pairedFixedExample.path, {
                    kind: 'reference',
                    label: 'Rev2 完整人工修订对照版',
                  });
                  onClose();
                }}
                className="fluent-press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
              >
                <Eye className="h-3.5 w-3.5" />
                看改好版 Rev2 对比
              </button>
            </div>
          )}

          {status === 'approved' && (
            <div className="space-y-2.5 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3.5 text-[var(--ok)]">
              <div className="flex items-center gap-2 font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                <span>{message}</span>
              </div>
              {runInfo?.runId && (
                <div className="font-mono text-[11px]">
                  记录编号: {runInfo.runId.slice(0, 14)}
                  {typeof runInfo.resolvedCount === 'number'
                    ? ` · 已消除 ${runInfo.resolvedCount} 项告警 · 新增回归 ${runInfo.regressionCount ?? 0} 项`
                    : typeof runInfo.beforeCount === 'number' && typeof runInfo.afterCount === 'number'
                      ? ` · 告警变化: ${runInfo.beforeCount} → ${runInfo.afterCount}`
                      : ''}
                </div>
              )}
              {runInfo?.pcbSyncNote && (
                <div className="text-[11px] opacity-90">{runInfo.pcbSyncNote}</div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {inspectableAutofixPath && onInspectRepairedBoard && (
                  <button
                    type="button"
                    onClick={() => {
                      onInspectRepairedBoard(inspectableAutofixPath, {
                        kind: 'autofix',
                        label: '隔离自动修复产物',
                      });
                      onClose();
                    }}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    立即在工作台查看修好后的图纸与对比
                  </button>
                )}

                {runInfo?.exportedEpro2Path && (
                  <a
                    href={apiUrl(
                      `/api/download-export?path=${encodeURIComponent(runInfo.exportedEpro2Path)}`,
                    )}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--ok)] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载修好的 .epro2（导入嘉立创）
                  </a>
                )}

                {onOpenPath &&
                  (runInfo?.exportedEpro2Path ||
                    runInfo?.publishedOutputDir ||
                    runInfo?.isolatedContainerDir) && (
                    <button
                      onClick={() =>
                        onOpenPath(
                          runInfo.exportedEpro2Path ||
                            runInfo.publishedOutputDir ||
                            runInfo.isolatedContainerDir ||
                            '',
                        )
                      }
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--ok-border)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-105"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      在文件夹中查看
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
