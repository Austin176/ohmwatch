import { useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  Download,
  FolderOpen,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { apiUrl } from '../lib/api.ts';
import { useI18n } from '../lib/i18n.tsx';

export interface FixPlanOperation {
  kind: string;
  targetDesignator?: string;
  netName?: string;
  summary?: string;
  [key: string]: unknown;
}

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

const OP_KIND_LABELS: Record<string, { zh: string; en: string }> = {
  assign_designator: { zh: '补齐未编号位号', en: 'Assign Unannotated Designator' },
  ground_exposed_pad: { zh: '散热焊盘接地 (EP→GND)', en: 'Ground Exposed Pad (EP→GND)' },
  attach_pin_passive: { zh: '补齐引脚退耦/上拉/下拉阻容', en: 'Attach Pin Decoupling / Pull Resistor' },
  add_i2c_pullup: { zh: '补齐 I2C 总线上拉电阻', en: 'Add I2C Bus Pull-Up Resistor' },
};

export function FixPlanModal({
  plan,
  onClose,
  onApplied,
  onOpenPath,
}: {
  plan: FixPlanData | null;
  onClose: () => void;
  onApplied: () => void;
  onOpenPath?: (path: string) => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<'idle' | 'submitting' | 'approved' | 'rejected' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [runInfo, setRunInfo] = useState<{
    runId?: string;
    isolatedContainerDir?: string;
    publishedOutputDir?: string;
    exportedEpro2Path?: string;
    passed?: boolean;
    beforeCount?: number;
    afterCount?: number;
  } | null>(null);

  if (!plan) return null;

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
      const vr = data.run?.verifyResult;
      const passed = vr?.status === 'PASS' || vr?.passed === true;
      setRunInfo({
        runId: data.run?.runId,
        isolatedContainerDir: data.run?.isolatedContainerDir,
        publishedOutputDir: data.run?.publishedOutputDir,
        exportedEpro2Path: data.run?.exportedEpro2Path,
        passed,
        beforeCount: vr?.beforeFindingCount,
        afterCount: vr?.afterFindingCount,
      });
      setMessage(
        passed
          ? '已在隔离副本完成修复并通过复扫验证！原工程 100% 零改动。'
          : '已在隔离副本应用修改，请下载产物或查看复扫细节。',
      );
      onApplied();
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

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
                {t('原理图安全自动修复（仅改隔离副本）', 'Controlled Schematic Auto-Fix (Isolated Copy Only)')}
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
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-5 text-center text-[var(--text-secondary)]">
                当前扫描出的问题多涉及核心拓扑或选型变更，为避免误改电路，请按体检报告在嘉立创中手动修改。
              </div>
            ) : (
              <div className="space-y-1.5">
                {plan.operations.map((op, i) => (
                  <div
                    key={i}
                    className="flex items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5"
                  >
                    <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--accent)]">
                          {OP_KIND_LABELS[op.kind] ? t(OP_KIND_LABELS[op.kind].zh, OP_KIND_LABELS[op.kind].en) : op.kind}
                        </span>
                        {op.targetDesignator && (
                          <span className="rounded bg-[var(--surface-card-solid)] px-1.5 py-0.5 font-mono text-[10px]">
                            {op.targetDesignator}
                          </span>
                        )}
                        {op.netName && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                            {op.netName}
                          </span>
                        )}
                      </div>
                      {op.summary && (
                        <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{op.summary}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {status === 'approved' && (
            <div className="space-y-2.5 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3.5 text-[var(--ok)]">
              <div className="flex items-center gap-2 font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                <span>{message}</span>
              </div>
              {runInfo?.runId && (
                <div className="font-mono text-[11px]">
                  记录编号: {runInfo.runId.slice(0, 14)}
                  {typeof runInfo.beforeCount === 'number' && typeof runInfo.afterCount === 'number'
                    ? ` · 告警变化: ${runInfo.beforeCount} → ${runInfo.afterCount}`
                    : ''}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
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
