import { PlainAdvice } from '../PlainAdvice.tsx';
import { useState } from 'react';
import {
  Ban,
  BookOpen,
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  Loader2,
  MessageSquarePlus,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { getSeverityDisplay, localizeFindingDisplay, type UiLocale } from '../../lib/i18n.tsx';
import { openExternalUrl } from '../../lib/desktopActions.ts';
import { safeExternalLink } from '../../lib/workbenchCore.ts';
import type { Finding } from '../../types/workbench.ts';
import { ConclusionBadge } from './StatusBadge.tsx';

interface Props {
  finding: Finding | null;
  locale?: UiLocale;
  checked?: boolean;
  planning?: boolean;
  onClose: () => void;
  onLocateTarget: (target: { designator?: string; net?: string; coord?: { x: number; y: number } }) => void;
  onLocateInEda?: (designator: string) => void;
  onAskAi: (finding: Finding) => void;
  onCopyEvidence: (text: string) => void;
  onFeedback: (finding: Finding) => void;
  onToggleChecked?: () => void;
  onWaive?: (reason: string, alsoRecordFeedback?: boolean) => void;
  onCreatePlan?: () => void;
}

const IGNORE_PRESETS_ZH = [
  { label: '规则误判', reason: '规则误判，经人工复核无需修改', isFalsePositive: true },
  { label: '预期设计', reason: '预期设计，已人工复核确认', isFalsePositive: false },
  { label: '外部已处理', reason: '外部主机或前级已处理', isFalsePositive: false },
] as const;

const IGNORE_PRESETS_EN = [
  { label: 'False Positive', reason: 'False positive', isFalsePositive: true },
  { label: 'Intentional', reason: 'Intentional design verified', isFalsePositive: false },
  { label: 'Handled Externally', reason: 'Handled externally on host', isFalsePositive: false },
] as const;

function extractNumericClue(text: string | undefined, kind: 'measured' | 'limit', en: boolean): string {
  if (!text) return '—';
  if (kind === 'measured') {
    const m = text.match(/(?:实测|最小|当前|测量|检测到[^，。]*?)(\d+(?:\.\d+)?\s*(?:mm|mil|V|mV|A|mA|Ω|kΩ|MΩ|W|mW|%))/i);
    if (m) return m[1];
  } else {
    const m = text.match(/(?:低于|高于|要求|阈值|上限|下限|最小要[求]?|≥|<=|>=|<|>)\s*(\d+(?:\.\d+)?\s*(?:mm|mil|V|mV|A|mA|Ω|kΩ|MΩ|W|mW|%))/i);
    if (m) return m[1];
  }
  return en ? 'See evidence' : '详见证据正文';
}

export function FindingEvidenceDrawer({
  finding,
  locale = 'zh',
  checked = false,
  planning = false,
  onClose,
  onLocateTarget,
  onLocateInEda,
  onAskAi,
  onCopyEvidence,
  onFeedback,
  onToggleChecked,
  onWaive,
  onCreatePlan,
}: Props) {
  const en = locale === 'en';
  const [ignoreOpen, setIgnoreOpen] = useState(false);
  const [customReason, setCustomReason] = useState('');
  const [recordFp, setRecordFp] = useState(true);

  if (!finding) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-panel)] p-6 text-center">
        <Crosshair className="mb-2.5 h-6 w-6 text-[var(--text-tertiary)]" />
        <div className="text-[12px] font-medium text-[var(--text-primary)]">
          {en ? 'Evidence & Fix Inspector' : '证据与修复检查器'}
        </div>
        <p className="mt-1 max-w-[240px] text-[11px] leading-relaxed text-[var(--text-secondary)]">
          {en
            ? 'Select a finding or click a marker on the canvas to zoom in, see how to fix it, or ignore a false positive.'
            : '选择任意一条问题或点击图纸红标，即可自动放大定位、查看修改方法或一键忽略误判。'}
        </p>
      </div>
    );
  }

  const sev = getSeverityDisplay(finding.severity, locale);
  const loc = localizeFindingDisplay(finding, locale);
  const coordObj = finding.pcbRegion && typeof finding.pcbRegion === 'object' ? finding.pcbRegion : undefined;
  const coordText = coordObj
    ? `(${coordObj.x.toFixed(3)}, ${coordObj.y.toFixed(3)})${coordObj.layer ? ` @ ${coordObj.layer}` : ''}`
    : typeof finding.pcbRegion === 'string'
      ? finding.pcbRegion
      : null;

  const safeDocUrl = finding.datasheetUrl ? safeExternalLink(finding.datasheetUrl) : null;
  const measured = extractNumericClue(finding.evidence, 'measured', en);
  const limitVal = extractNumericClue(finding.evidence, 'limit', en);
  const showMeasuredGrid = measured !== (en ? 'See evidence' : '详见证据正文') || limitVal !== (en ? 'See evidence' : '详见证据正文');
  const presets = en ? IGNORE_PRESETS_EN : IGNORE_PRESETS_ZH;

  const submitWaive = (reason: string, isFp: boolean) => {
    if (!onWaive) return;
    const finalReason = reason.trim() || (en ? 'Manually ignored' : '手动忽略');
    setIgnoreOpen(false);
    setCustomReason('');
    onWaive(finalReason, isFp && recordFp);
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto [overflow-wrap:anywhere] bg-[var(--bg-panel)]">
      {/* Compact Header */}
      <div className="glass-chrome evidence-head flex shrink-0 items-start justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1">
            <ConclusionBadge conclusion={finding.conclusion} />
            <span className="font-mono text-[10.5px] font-semibold text-[var(--accent)]">{finding.ruleId}</span>
            <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1 font-mono text-[9.5px] text-[var(--text-secondary)]">
              {finding.stage ?? 'SCH'}
            </span>
            <span className={`rounded border px-1 text-[9.5px] font-medium ${sev.badgeClass}`}>{sev.shortLabel}</span>
          </div>
          <h3 className="mt-1 text-[12px] font-semibold leading-snug text-[var(--text-primary)]">{loc.title}</h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={en ? 'Close detail (Esc)' : '关闭详情 (Esc)'}
          title={en ? 'Close detail (Esc)' : '关闭详情 (Esc)'}
          className="shrink-0 rounded p-0.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scrollable Body: Fix First, then Anchors & Evidence */}
      <div className="min-h-24 flex-1 space-y-2 overflow-y-auto px-3 py-2 text-[length:var(--type-body)]">
        <PlainAdvice finding={finding} locale={locale} />
        {/* Prominent HOW TO FIX Card */}
        <div className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-[var(--accent)]">
              <Wrench className="h-3 w-3" />
              {en ? 'How to Fix' : '怎么修'}
            </span>
            {finding.autoFixable && (
              <span className="rounded bg-[var(--accent)]/15 px-1.5 py-[1px] font-mono text-[9.5px] font-semibold text-[var(--accent)]">
                {en ? 'Auto-fixable' : '支持一键自动修复'}
              </span>
            )}
          </div>
          <p className="mt-1 leading-relaxed text-[var(--text-primary)]">
            {loc.suggestion || (en ? 'Open the target component in EasyEDA Pro and inspect the net connections against the evidence below.' : '点击下方「去嘉立创定位改图」，对照检测证据检查器件引脚与连接网络。')}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {finding.autoFixable && onCreatePlan && (
              <button
                type="button"
                onClick={onCreatePlan}
                disabled={planning}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {planning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wrench className="h-3 w-3" />}
                {en ? 'Generate Fix Plan' : '一键生成修复方案'}
              </button>
            )}
            {finding.designators[0] && onLocateInEda && (
              <button
                type="button"
                onClick={() => onLocateInEda(finding.designators[0])}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <ExternalLink className="h-3 w-3 text-[var(--accent)]" />
                {en ? 'Locate in EasyEDA' : '去嘉立创定位改图'}
              </button>
            )}
            <button
              type="button"
              onClick={() => onAskAi(finding)}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <Sparkles className="h-3 w-3 text-[var(--accent)]" />
              {en ? 'Ask AI' : 'AI 教我改'}
            </button>
          </div>
        </div>

        {/* Target Designators / Nets / Coords */}
        <div className="space-y-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[10px] font-medium text-[var(--text-tertiary)]">{en ? 'Parts' : '位号'}</span>
            {finding.designators.length > 0 ? (
              finding.designators.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => onLocateTarget({ designator: d })}
                  aria-label={en ? `Zoom to ${d}` : `在图纸放大定位 ${d}`}
                  title={en ? `Zoom to ${d}` : `在图纸放大定位 ${d}`}
                  className="inline-flex items-center gap-0.5 rounded border border-[var(--accent-border)] bg-[var(--bg-panel)] px-1.5 py-[1px] font-mono text-[10.5px] font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <Crosshair className="h-2.5 w-2.5" />
                  {d}
                </button>
              ))
            ) : (
              <span className="text-[10.5px] text-[var(--text-tertiary)]">—</span>
            )}
          </div>
          {finding.nets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-1.5">
              <span className="mr-1 text-[10px] font-medium text-[var(--text-tertiary)]">{en ? 'Nets' : '网络'}</span>
              {finding.nets.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => onLocateTarget({ net: n })}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-[1px] font-mono text-[10.5px] text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                >
                  {n}
                </button>
              ))}
            </div>
          )}
          {coordText && (
            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5 text-[10.5px]">
              <span className="text-[var(--text-tertiary)]">{en ? 'Coord' : '坐标'}</span>
              {coordObj ? (
                <button
                  type="button"
                  onClick={() => onLocateTarget({ coord: { x: coordObj.x, y: coordObj.y } })}
                  className="inline-flex items-center gap-1 font-mono text-[var(--accent)] hover:underline"
                >
                  <Crosshair className="h-2.5 w-2.5" />
                  {coordText}
                </button>
              ) : (
                <span className="font-mono text-[var(--text-primary)]">{coordText}</span>
              )}
            </div>
          )}
        </div>

        {/* Measured vs Limit (shown only when real numeric values extracted) */}
        {showMeasuredGrid && (
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1.5">
              <div className="text-[9.5px] text-[var(--text-tertiary)]">{en ? 'Measured' : '实际测量值'}</div>
              <div className="mt-0.5 font-mono text-[11.5px] font-semibold text-[var(--text-primary)]">{measured}</div>
            </div>
            <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1.5">
              <div className="text-[9.5px] text-[var(--text-tertiary)]">{en ? 'Constraint' : '工程约束值'}</div>
              <div className="mt-0.5 font-mono text-[11.5px] font-semibold text-[var(--text-primary)]">{limitVal}</div>
            </div>
          </div>
        )}

        {/* Evidence */}
        <div>
          <div className="text-[10.5px] font-semibold text-[var(--text-secondary)]">
            {en ? 'Detection Evidence' : '实际检测证据'}
          </div>
          <p className="mt-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2 leading-relaxed text-[var(--text-primary)]">
            {loc.evidence || (en ? 'No additional evidence text.' : '暂无附加证据文本')}
          </p>
        </div>

        {/* Compact Provenance / Datasheet */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[10.5px]">
          <span className="text-[var(--text-secondary)]">
            {safeDocUrl
              ? (en ? 'Datasheet' : '规格书依据')
              : (finding.authority || (en ? 'Electrical / DFM rule' : '通用电气 / DFM 规范'))}
          </span>
          {safeDocUrl && (
            <a
              href={safeDocUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(safeDocUrl);
              }}
              className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
            >
              <BookOpen className="h-3 w-3" />
              {en ? 'Open PDF' : '打开规格书'}
              <ExternalLink className="h-2.5 w-2.5" />
            </a>
          )}
        </div>
      </div>

      {/* Zero-Typing 1-Click Ignore / False-Positive Bar */}
      {ignoreOpen && onWaive && (
        <div className="shrink-0 space-y-2 border-t border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[var(--warn)]">
              {en ? '1-Click Ignore (No typing needed)' : '点一下直接忽略（免填理由）'}
            </span>
            <button
              type="button"
              onClick={() => setIgnoreOpen(false)}
              className="text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {en ? 'Cancel' : '取消'}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {presets.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => submitWaive(p.reason, p.isFalsePositive)}
                className="rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--warn-border)] hover:text-[var(--warn)]"
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={customReason}
              onChange={(e) => setCustomReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitWaive(customReason, false);
                if (e.key === 'Escape') setIgnoreOpen(false);
              }}
              placeholder={en ? 'Or type a custom reason + Enter...' : '或输入自定义理由按回车...'}
              className="flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              onClick={() => submitWaive(customReason, false)}
              className="rounded bg-[var(--warn)] px-2 py-1 text-[11px] font-medium text-white hover:brightness-110"
            >
              {en ? 'OK' : '确定'}
            </button>
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={recordFp}
              onChange={(e) => setRecordFp(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span>
              {en ? 'Also log false-positive feedback locally' : '点「规则误判」时同时记入本地误报反馈库'}
            </span>
          </label>
        </div>
      )}

      {/* Sticky Action Footer */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-secondary)] px-3 py-2">
        <div className="flex items-center gap-1.5">
          {onToggleChecked && (
            <button
              type="button"
              onClick={onToggleChecked}
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                checked
                  ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)] hover:border-[var(--ok-border)] hover:text-[var(--ok)]'
              }`}
            >
              <Check className="h-3 w-3" />
              {checked ? (en ? 'Fixed' : '已改好') : (en ? 'Mark Fixed' : '标记已改')}
            </button>
          )}
          {onWaive && (
            <button
              type="button"
              onClick={() => setIgnoreOpen((v) => !v)}
              aria-label={en ? 'Ignore or mark false positive (I)' : '忽略或标记误判 (I)'}
              title={en ? 'Ignore or mark false positive (I)' : '忽略或标记误判 (I)'}
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                ignoreOpen
                  ? 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:border-[var(--warn-border)] hover:text-[var(--warn)]'
              }`}
            >
              <Ban className="h-3 w-3" />
              {en ? 'Ignore' : '忽略 / 误判'}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() =>
              onCopyEvidence(`[${finding.ruleId}] ${finding.title}\nEvidence: ${finding.evidence ?? ''}\nSuggestion: ${finding.suggestion ?? ''}`)
            }
            aria-label={en ? 'Copy evidence' : '复制证据'}
            title={en ? 'Copy evidence' : '复制证据'}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Copy className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => onFeedback(finding)}
            aria-label={en ? 'Detailed feedback' : '提交详细误报反馈'}
            title={en ? 'Detailed feedback' : '提交详细误报反馈'}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <MessageSquarePlus className="h-3 w-3" />
          </button>
        </div>
      </div>
    </div>
  );
}
