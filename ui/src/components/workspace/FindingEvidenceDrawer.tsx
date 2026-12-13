import { BookOpen, Copy, Crosshair, ExternalLink, MessageSquarePlus, Sparkles, X } from 'lucide-react';
import { safeExternalLink } from '../../lib/workbenchStorage.ts';
import { SEVERITY_META, type Finding } from '../../types/workbench.ts';
import { ConclusionBadge } from './StatusBadge.tsx';

interface Props {
  finding: Finding | null;
  onClose: () => void;
  onLocateTarget: (target: { designator?: string; net?: string; coord?: { x: number; y: number } }) => void;
  onAskAi: (finding: Finding) => void;
  onCopyEvidence: (text: string) => void;
  onFeedback: (finding: Finding) => void;
}

function extractNumericClue(text: string | undefined, kind: 'measured' | 'limit'): string {
  if (!text) return '—';
  if (kind === 'measured') {
    const m = text.match(/(?:实测|最小|当前|测量|检测到[^，。]*?)(\d+(?:\.\d+)?\s*(?:mm|mil|V|mV|A|mA|Ω|kΩ|MΩ|W|mW|%))/i);
    if (m) return m[1];
  } else {
    const m = text.match(/(?:低于|高于|要求|阈值|上限|下限|最小要[求]?|≥|<=|>=|<|>)\s*(\d+(?:\.\d+)?\s*(?:mm|mil|V|mV|A|mA|Ω|kΩ|MΩ|W|mW|%))/i);
    if (m) return m[1];
  }
  return '详见实测证据正文';
}

export function FindingEvidenceDrawer({
  finding,
  onClose,
  onLocateTarget,
  onAskAi,
  onCopyEvidence,
  onFeedback,
}: Props) {
  if (!finding) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-panel)] p-6 text-center">
        <Crosshair className="mb-3 h-7 w-7 text-[var(--text-tertiary)]" />
        <div className="text-[13px] font-medium text-[var(--text-primary)]">问题证据检查器</div>
        <p className="mt-1.5 max-w-[240px] text-[12px] leading-relaxed text-[var(--text-secondary)]">
          在画布或问题列表中选择任意一条告警，即可查看 16 项结构化工程证据、规格书依据与定位操作。
        </p>
      </div>
    );
  }

  const sev = SEVERITY_META[finding.severity];
  const coordObj = finding.pcbRegion && typeof finding.pcbRegion === 'object' ? finding.pcbRegion : undefined;
  const coordText = coordObj
    ? `(${coordObj.x.toFixed(3)}, ${coordObj.y.toFixed(3)})${coordObj.layer ? ` @ ${coordObj.layer}` : ''}`
    : typeof finding.pcbRegion === 'string'
      ? finding.pcbRegion
      : '—';

  const safeDocUrl = finding.datasheetUrl ? safeExternalLink(finding.datasheetUrl) : null;
  const measured = extractNumericClue(finding.evidence, 'measured');
  const limitVal = extractNumericClue(finding.evidence, 'limit');
  const completeness =
    finding.factSources && finding.factSources.length > 0
      ? `已锚定 ${finding.factSources.length} 类工程事实源 (${finding.factSources.join(', ')})`
      : finding.source === 'ai-semantic'
        ? 'AI 补充审查（需结合确定性证据复核）'
        : '确定性规则引擎直接提取';

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-panel)]">
      <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">{finding.ruleId}</span>
            <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">{finding.stage ?? 'SCH'}</span>
            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${sev.badgeClass}`}>{sev.shortLabel}</span>
            <ConclusionBadge conclusion={finding.conclusion ?? (finding.severity === 'critical' || finding.severity === 'high' ? 'FAIL' : 'RISK')} />
          </div>
          <h3 className="mt-1.5 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">{finding.title}</h3>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭详情面板" className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-[12px]">
        <div className="grid grid-cols-1 gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-3">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">相关器件与引脚</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {finding.designators.length > 0 ? (
                finding.designators.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => onLocateTarget({ designator: d })}
                    className="inline-flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--accent)] hover:brightness-110"
                  >
                    <Crosshair className="h-3 w-3" />
                    {d}
                  </button>
                ))
              ) : (
                <span className="text-[var(--text-tertiary)]">—</span>
              )}
            </div>
          </div>

          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">相关网络</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {finding.nets.length > 0 ? (
                finding.nets.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => onLocateTarget({ net: n })}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                  >
                    {n}
                  </button>
                ))
              ) : (
                <span className="text-[var(--text-tertiary)]">—</span>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
            <span className="text-[11px] text-[var(--text-secondary)]">坐标位置</span>
            {coordObj ? (
              <button
                type="button"
                onClick={() => onLocateTarget({ coord: { x: coordObj.x, y: coordObj.y } })}
                className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--accent)] hover:underline"
              >
                <Crosshair className="h-3 w-3" />
                {coordText}
              </button>
            ) : (
              <span className="font-mono text-[11px] text-[var(--text-primary)]">{coordText}</span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2.5">
            <div className="text-[10px] text-[var(--text-tertiary)]">实际测量值</div>
            <div className="mt-0.5 font-mono text-[12px] font-semibold text-[var(--text-primary)]">{measured}</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2.5">
            <div className="text-[10px] text-[var(--text-tertiary)]">工程约束值</div>
            <div className="mt-0.5 font-mono text-[12px] font-semibold text-[var(--text-primary)]">{limitVal}</div>
          </div>
        </div>

        <div>
          <div className="text-[11px] font-semibold text-[var(--text-primary)]">实际检测证据</div>
          <p className="mt-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-3 leading-relaxed text-[var(--text-primary)]">
            {finding.evidence || '暂无附加证据文本'}
          </p>
        </div>

        {finding.suggestion && (
          <div>
            <div className="text-[11px] font-semibold text-[var(--text-primary)]">工程修改建议</div>
            <p className="mt-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3 leading-relaxed text-[var(--text-primary)]">
              {finding.suggestion}
            </p>
          </div>
        )}

        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-3 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--text-secondary)]">规格书依据</span>
            {safeDocUrl ? (
              <a href={safeDocUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline">
                <BookOpen className="h-3 w-3" />打开规格书<ExternalLink className="h-3 w-3" />
              </a>
            ) : (
              <span className="text-[var(--text-tertiary)]">{finding.authority || '通用电气 / DFM 工程规范'}</span>
            )}
          </div>
          <div className="flex items-start justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
            <span className="shrink-0 text-[var(--text-secondary)]">适用条件</span>
            <span className="text-right text-[var(--text-primary)]">{finding.category || '全板级通用规则'} · {finding.stage ?? 'SCH'} 阶段</span>
          </div>
          <div className="flex items-start justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
            <span className="shrink-0 text-[var(--text-secondary)]">合理例外</span>
            <span className="text-right text-[var(--text-secondary)]">DNP 器件、板级策略豁免或经验证的外部主机上拉</span>
          </div>
          <div className="flex items-start justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
            <span className="shrink-0 text-[var(--text-secondary)]">证据完整性</span>
            <span className="text-right text-[var(--text-primary)]">{completeness}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 border-t border-[var(--border-subtle)] px-4 py-2.5">
        <button type="button" onClick={() => onAskAi(finding)} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]">
          <Sparkles className="h-3.5 w-3.5" />AI 深度研判
        </button>
        <button type="button" onClick={() => onCopyEvidence(`[${finding.ruleId}] ${finding.title}\nEvidence: ${finding.evidence ?? ''}\nSuggestion: ${finding.suggestion ?? ''}`)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] hover:border-[var(--border-strong)]" title="复制证据">
          <Copy className="h-3.5 w-3.5" />
        </button>
        <button type="button" onClick={() => onFeedback(finding)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] hover:border-[var(--border-strong)]" title="误报反馈">
          <MessageSquarePlus className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
