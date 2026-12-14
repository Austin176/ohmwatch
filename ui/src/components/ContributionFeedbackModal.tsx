import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  MessageSquarePlus,
  PackageCheck,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { apiUrl } from '../lib/api.ts';
import { openExternalUrl, saveTextDocument } from '../lib/desktopActions.ts';
import { useI18n } from '../lib/i18n.tsx';
import type {
  ExemptPartEntry,
  Finding,
  UserFeedbackEntry,
  UserFeedbackKind,
  UserLibraryEntry,
} from '../types/workbench.ts';

export interface FeedbackPrefill {
  kind?: UserFeedbackKind;
  ruleId?: string;
  toolClaimed?: string;
  partNumbers?: string[];
  footprints?: string[];
  pinNames?: string[];
}

export function ContributionFeedbackModal({
  open,
  initialTab = 'feedback',
  prefill,
  boardName,
  scanFindings,
  snapshotComponents,
  userLibrary,
  exemptParts,
  feedbackEntries,
  onClose,
  onSavedFeedback,
  onDeleteFeedback,
  onNotify,
  onOpenPath,
}: {
  open: boolean;
  initialTab?: 'feedback' | 'export';
  prefill?: FeedbackPrefill | null;
  boardName: string;
  scanFindings: Finding[];
  snapshotComponents: Array<{ designator: string; partNumber?: string }>;
  userLibrary: UserLibraryEntry[];
  exemptParts: ExemptPartEntry[];
  feedbackEntries: UserFeedbackEntry[];
  onClose: () => void;
  onSavedFeedback: () => Promise<void> | void;
  onDeleteFeedback: (id: string) => Promise<void> | void;
  onNotify: (msg: string, action?: { label: string; onClick: () => void }, tone?: 'ok' | 'error') => void;
  onOpenPath?: (path: string) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'feedback' | 'export'>(initialTab);

  // Feedback form state
  const [kind, setKind] = useState<UserFeedbackKind>('wrong_diagnosis');
  const [linkedFindingIdx, setLinkedFindingIdx] = useState<string>('');
  const [ruleId, setRuleId] = useState('');
  const [partNumbersText, setPartNumbersText] = useState('');
  const [toolClaimed, setToolClaimed] = useState('');
  const [actualIssue, setActualIssue] = useState('');
  const [resolution, setResolution] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Export bundle state
  const [selectedProfileIds, setSelectedProfileIds] = useState<Set<string>>(new Set());
  const [selectedExempts, setSelectedExempts] = useState<Set<string>>(new Set());
  const [selectedFeedbackIds, setSelectedFeedbackIds] = useState<Set<string>>(new Set());
  const [generating, setGenerating] = useState(false);
  const [bundlePreview, setBundlePreview] = useState<{
    bundle: unknown;
    markdown: string;
    filename: string;
  } | null>(null);
  const [copiedMd, setCopiedMd] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setBundlePreview(null);
    if (prefill) {
      setKind(prefill.kind ?? 'wrong_diagnosis');
      setRuleId(prefill.ruleId ?? '');
      setToolClaimed(prefill.toolClaimed ?? '');
      setPartNumbersText((prefill.partNumbers ?? []).join(', '));
      setLinkedFindingIdx('');
      setActualIssue('');
      setResolution('');
    } else {
      setKind('wrong_diagnosis');
      setRuleId('');
      setToolClaimed('');
      setPartNumbersText('');
      setLinkedFindingIdx('');
      setActualIssue('');
      setResolution('');
    }
    setSelectedProfileIds(new Set(userLibrary.map((u) => u.profile.profileId)));
    setSelectedExempts(new Set(exemptParts.map((e) => e.partNumber)));
    setSelectedFeedbackIds(new Set(feedbackEntries.map((f) => f.id)));
  }, [open, initialTab, prefill, userLibrary, exemptParts, feedbackEntries]);

  if (!open) return null;

  const handleLinkFinding = (idxStr: string) => {
    setLinkedFindingIdx(idxStr);
    if (!idxStr) return;
    const f = scanFindings[Number(idxStr)];
    if (!f) return;
    setRuleId(f.ruleId);
    setToolClaimed(`[${f.severity}] ${f.title}`);
    const pns = Array.from(
      new Set(
        f.designators
          .map((d) => snapshotComponents.find((c) => c.designator === d)?.partNumber?.trim())
          .filter((x): x is string => Boolean(x)),
      ),
    );
    if (pns.length > 0) {
      setPartNumbersText(pns.join(', '));
    }
  };

  const handleSaveFeedback = async (andGoExport: boolean) => {
    if (!actualIssue.trim()) {
      onNotify('请先填写板子实际情况或偏差说明');
      return;
    }
    setSubmitting(true);
    try {
      const partNumbers = partNumbersText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const resp = await fetch(apiUrl('/api/learned/feedback'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          boardHint: boardName || undefined,
          ruleId: ruleId.trim() || undefined,
          partNumbers,
          toolClaimed: toolClaimed.trim() || undefined,
          actualIssue: actualIssue.trim(),
          resolutionOrEvidence: resolution.trim() || undefined,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        onNotify(data.error || '保存反馈失败');
        return;
      }
      await onSavedFeedback();
      setActualIssue('');
      setResolution('');
      onNotify('已记录脱敏纠偏反馈');
      if (andGoExport) {
        setTab('export');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存反馈失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleGenerateBundle = async () => {
    setGenerating(true);
    try {
      const resp = await fetch(apiUrl('/api/learned/contribution-bundle'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileIds: Array.from(selectedProfileIds),
          exemptPartNumbers: Array.from(selectedExempts),
          feedbackIds: Array.from(selectedFeedbackIds),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        onNotify(data.error || '生成贡献包失败');
        return;
      }
      setBundlePreview(data);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '生成贡献包失败');
    } finally {
      setGenerating(false);
    }
  };

  const handleDownloadJson = async () => {
    if (!bundlePreview) return;
    const res = await saveTextDocument(
      JSON.stringify(bundlePreview.bundle, null, 2),
      bundlePreview.filename,
      'json',
      'application/json',
    );
    if (res.cancelled) return;
    if (!res.ok) {
      onNotify(res.error || '保存贡献包失败', undefined, 'error');
      return;
    }
    const saved = res.savedPath;
    onNotify(
      `已保存脱敏贡献包：${bundlePreview.filename}`,
      saved && onOpenPath ? { label: '在文件夹中查看', onClick: () => onOpenPath(saved) } : undefined,
      'ok',
    );
  };

  const handleCopyMarkdown = async () => {
    if (!bundlePreview) return;
    try {
      await navigator.clipboard.writeText(bundlePreview.markdown);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = bundlePreview.markdown;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedMd(true);
    setTimeout(() => setCopiedMd(false), 2000);
    onNotify('已复制脱敏 Markdown 贡献内容');
  };

  const handleOpenGithubIssue = async () => {
    if (!bundlePreview) return;
    await handleCopyMarkdown();
    const title = encodeURIComponent(
      `[Community Contribution] ${userLibrary.length} profiles / ${exemptParts.length} exemptions / ${feedbackEntries.length} feedbacks`,
    );
    const shortBody =
      bundlePreview.markdown.length > 1800
        ? `${bundlePreview.markdown.slice(0, 1600)}\n\n...(完整脱敏贡献包已自动复制到剪贴板，请在此处 Ctrl+V 粘贴完整内容或上传导出的 JSON 文件)...`
        : bundlePreview.markdown;
    const url = `https://github.com/Austin176/ohmwatch/issues/new?title=${title}&body=${encodeURIComponent(shortBody)}`;
    const res = await openExternalUrl(url);
    if (res.ok) {
      onNotify('已在系统浏览器打开 GitHub 提交页，完整内容已复制到剪贴板');
    } else {
      onNotify(res.error || '打开系统浏览器失败', undefined, 'error');
    }
  };

  const toggleInSet = (set: Set<string>, setter: (next: Set<string>) => void, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setter(next);
  };

  return (
    <div className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-md">
      <div
        className="liquid-glass-floating animate-modal-enter flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-3xl"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <MessageSquarePlus className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-[var(--text-primary)]">
                {t('纠偏反馈与社区脱敏贡献包', 'Feedback & Sanitized Contribution Bundle')}
              </h3>
              <p className="text-[11px] text-[var(--text-tertiary)]">
                {t('板子真实问题与工具不符、漏报、误报或新学芯片均可脱敏打包提交改进', 'Report false positives, missed defects, or share learned profiles with paths/keys stripped')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="fluent-press rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-2">
          <button
            type="button"
            onClick={() => setTab('feedback')}
            className={`fluent-press inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${
              tab === 'feedback'
                ? 'bg-[var(--accent)] text-white'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-card-solid)]'
            }`}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            {t('反馈真实错漏 / 纠偏', 'Report Issue / Correction')}
          </button>
          <button
            type="button"
            onClick={() => setTab('export')}
            className={`fluent-press inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${
              tab === 'export'
                ? 'bg-[var(--accent)] text-white'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-card-solid)]'
            }`}
          >
            <PackageCheck className="h-3.5 w-3.5" />
            {t('打包提交', 'Export Bundle')} ({userLibrary.length + exemptParts.length + feedbackEntries.length})
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="flex items-start gap-2 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3 text-[11px] text-[var(--ok)]">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {t(
                '隐私脱敏与公开可见性提示：导出内容会自动脱敏本地路径与密钥，仅包含器件型号、规则 ID、问题指纹及你填写的文字描述；如选择提交至 GitHub Issue，该内容将公开可见，若网络/提交失败仍可直接下载本地 JSON/Markdown 报告。',
                'Privacy & public notice: Exported bundles automatically strip local paths and API keys, keeping only part numbers, rule IDs, finding fingerprints, and your description. GitHub Issues are public; you can always download the local JSON/Markdown file instead.',
              )}
            </span>
          </div>

          {tab === 'feedback' && (
            <div className="space-y-3">
              <div>
                <div className="mb-1.5 font-semibold text-[var(--text-primary)]">1. 选择反馈类型</div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {(
                    [
                      ['false_positive', '误报反馈', '实际电路正常，不该报这条'],
                      ['false_negative', '漏报 / 没查出来', '实际板子有缺陷但未检出'],
                      ['unsupported_component', '未知/不支持器件', '缺少原厂手册或器件识别'],
                      ['unsupported_topology', '不支持电路拓扑', '特殊合法拓扑未被识别'],
                      ['incorrect_evidence', '证据/依据错误', '规则结论或引用参数有误'],
                      ['incorrect_autofix', '自动修复错误', '修复方案不符合电路意图'],
                      ['crash', '运行异常', '扫描或 CLI 执行报错崩溃'],
                      ['feature_request', '新规则 / 功能需求', '补充新检查规则或体验建议'],
                    ] as const
                  ).map(([val, label, hint]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setKind(val)}
                      className={`rounded-xl border p-2.5 text-left transition ${
                        kind === val
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="font-semibold">{label}</div>
                      <div className="mt-0.5 text-[10px] opacity-80">{hint}</div>
                    </button>
                  ))}
                </div>
              </div>

              {scanFindings.length > 0 && (
                <div>
                  <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                    关联本板已有告警（可选，选完自动带出规则与器件型号）
                  </label>
                  <select
                    value={linkedFindingIdx}
                    onChange={(e) => handleLinkFinding(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none"
                  >
                    <option value="">-- 不关联（直接手填漏报或新问题） --</option>
                    {scanFindings.map((f, i) => (
                      <option key={`${f.ruleId}-${i}`} value={String(i)}>
                        [{f.severity}] {f.ruleId} — {f.title} ({f.designators.slice(0, 3).join(',') || '无位号'})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                    涉及器件型号 MPN（可选，逗号分隔）
                  </label>
                  <input
                    type="text"
                    value={partNumbersText}
                    onChange={(e) => setPartNumbersText(e.target.value)}
                    placeholder="如：SY8089AAAC, STM32G431"
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                    相关规则 ID（可选）
                  </label>
                  <input
                    type="text"
                    value={ruleId}
                    onChange={(e) => setRuleId(e.target.value)}
                    placeholder="如：ELEC-CROSS-VOLTAGE-DOMAIN"
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>

              {toolClaimed && (
                <div>
                  <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                    工具原提示内容
                  </label>
                  <input
                    type="text"
                    value={toolClaimed}
                    onChange={(e) => setToolClaimed(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)] outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block font-semibold text-[var(--text-primary)]">
                  板子真实出错的地方 / 为什么误报（必填）
                </label>
                <textarea
                  rows={3}
                  value={actualIssue}
                  onChange={(e) => setActualIssue(e.target.value)}
                  placeholder="例如：1）工具报跨压域，但该芯片引脚实测 5V 容忍；或 2）实际问题出在 FB 下拉电阻虚焊/LDO 压差不够，工具没提示出来。"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  已验证的改法或手册依据（可选）
                </label>
                <input
                  type="text"
                  value={resolution}
                  onChange={(e) => setResolution(e.target.value)}
                  placeholder="如：实测把上拉换回 3.3V 后正常 / 手册 §5.3 说明允许悬空"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleSaveFeedback(false)}
                  className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3.5 py-2 font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] disabled:opacity-50"
                >
                  仅记录到本地待打包
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleSaveFeedback(true)}
                  className="fluent-press rounded-xl bg-[var(--accent)] px-4 py-2 font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  保存并去导出贡献包
                </button>
              </div>
            </div>
          )}

          {tab === 'export' && (
            <div className="space-y-3">
              {/* Selectors */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
                  <div className="mb-2 font-semibold text-[var(--text-primary)]">
                    新增芯片档案 ({selectedProfileIds.size}/{userLibrary.length})
                  </div>
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {userLibrary.length === 0 ? (
                      <div className="text-[11px] text-[var(--text-tertiary)]">暂无新增芯片</div>
                    ) : (
                      userLibrary.map((u) => (
                        <label key={u.profile.profileId} className="flex items-center gap-2 text-[11px]">
                          <input
                            type="checkbox"
                            checked={selectedProfileIds.has(u.profile.profileId)}
                            onChange={() =>
                              toggleInSet(selectedProfileIds, setSelectedProfileIds, u.profile.profileId)
                            }
                          />
                          <span className="truncate font-mono">{u.profile.profileId}</span>
                        </label>
                      ))
                    )}
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
                  <div className="mb-2 font-semibold text-[var(--text-primary)]">
                    非 IC 免手册型号 ({selectedExempts.size}/{exemptParts.length})
                  </div>
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {exemptParts.length === 0 ? (
                      <div className="text-[11px] text-[var(--text-tertiary)]">暂无非 IC 记录</div>
                    ) : (
                      exemptParts.map((e) => (
                        <label key={e.partNumber} className="flex items-center gap-2 text-[11px]">
                          <input
                            type="checkbox"
                            checked={selectedExempts.has(e.partNumber)}
                            onChange={() =>
                              toggleInSet(selectedExempts, setSelectedExempts, e.partNumber)
                            }
                          />
                          <span className="truncate font-mono">{e.partNumber}</span>
                        </label>
                      ))
                    )}
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
                  <div className="mb-2 font-semibold text-[var(--text-primary)]">
                    错漏/误报反馈 ({selectedFeedbackIds.size}/{feedbackEntries.length})
                  </div>
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {feedbackEntries.length === 0 ? (
                      <div className="text-[11px] text-[var(--text-tertiary)]">暂无反馈条目</div>
                    ) : (
                      feedbackEntries.map((fb) => (
                        <div key={fb.id} className="flex items-center justify-between gap-1 text-[11px]">
                          <label className="flex min-w-0 items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={selectedFeedbackIds.has(fb.id)}
                              onChange={() =>
                                toggleInSet(selectedFeedbackIds, setSelectedFeedbackIds, fb.id)
                              }
                            />
                            <span className="truncate">{fb.actualIssue}</span>
                          </label>
                          <button
                            type="button"
                            onClick={() => void onDeleteFeedback(fb.id)}
                            title="删除此反馈"
                            className="shrink-0 text-[var(--text-tertiary)] hover:text-[var(--danger)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={
                    generating ||
                    selectedProfileIds.size + selectedExempts.size + selectedFeedbackIds.size === 0
                  }
                  onClick={() => void handleGenerateBundle()}
                  className="fluent-press rounded-xl bg-[var(--accent)] px-4 py-2 font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-45"
                >
                  {generating ? '打包脱敏数据中...' : '生成脱敏贡献包预览'}
                </button>
                {bundlePreview && (
                  <>
                    <button
                      type="button"
                      onClick={handleDownloadJson}
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-2 font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载 JSON ({bundlePreview.filename})
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyMarkdown()}
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-2 font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                    >
                      {copiedMd ? <Check className="h-3.5 w-3.5 text-[var(--ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                      复制 Markdown
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenGithubIssue()}
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 font-semibold text-[var(--accent)] hover:brightness-105"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      打开 GitHub 提交反馈
                    </button>
                  </>
                )}
              </div>

              {bundlePreview && (
                <pre className="max-h-56 overflow-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {bundlePreview.markdown}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
