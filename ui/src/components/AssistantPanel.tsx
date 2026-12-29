import { createPortal } from 'react-dom';
import { useI18n } from '../lib/i18n.tsx';
import { describeRepairRun } from '../lib/fixPlanDisplay.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  makeAssistantToolUI,
  type TextMessagePartComponent,
} from '@assistant-ui/react';
import { AssistantChatTransport, useChatRuntime } from '@assistant-ui/react-ai-sdk';
import {
  Bot,
  CheckCircle2,
  Loader2,
  SendHorizontal,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ModelConfig } from './ModelSettingsModal.tsx';
import { Consultation } from './Consultation.tsx';
import { MarkdownText } from './MarkdownText.tsx';
import { apiUrl } from '../lib/api.ts';

interface PlanOperation {
  kind: string;
  targetDesignator?: string;
  netName?: string;
  summary?: string;
  [key: string]: unknown;
}

interface PlanFixResult {
  planId: string;
  projectId: string;
  operationCount: number;
  operations: PlanOperation[];
  expiresAt: string;
}

const PlanFixApprovalToolUI = makeAssistantToolUI<Record<string, unknown>, PlanFixResult>({
  toolName: 'plan_fix',
  render: ({ status, result }) => {
    const { t } = useI18n();
    const [decisionState, setDecisionState] = useState<
      'idle' | 'submitting' | 'approved' | 'rejected' | 'error'
    >('idle');
    const [feedback, setFeedback] = useState<string>('');

    if (status.type === 'running') {
      return (
        <div className="my-2 flex items-center gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-xs text-[var(--accent)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{t('正在生成受控一档原理图修复计划...', 'Preparing a Tier 1 schematic repair plan…')}</span>
        </div>
      );
    }

    if (!result || !result.planId) return null;

    const handleDecision = async (decision: 'APPROVED' | 'REJECTED') => {
      setDecisionState('submitting');
      setFeedback('');
      try {
        const resp = await fetch(apiUrl('/api/approve-and-apply'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId: result.planId, decision }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          setDecisionState('error');
          setFeedback(data.error || t('审批执行失败', 'Approval failed'));
          return;
        }
        if (decision === 'REJECTED') {
          setDecisionState('rejected');
          setFeedback(t('已拒绝该修复计划，源工程保持零改动。', 'Plan rejected. The original project is unchanged.'));
        } else {
          const result = describeRepairRun(data.run);
          setDecisionState(result.success ? 'approved' : 'error');
          setFeedback(`${result.message}（Run ID: ${data.run?.runId ?? 'UNKNOWN'}）`);
        }
      } catch (err) {
        setDecisionState('error');
        setFeedback(err instanceof Error ? err.message : String(err));
      }
    };

    return (
      <div className="fluent-card my-3 rounded-2xl p-3.5 text-xs">
        <div className="mb-2.5 flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--warn)]">
            <ShieldAlert className="h-4 w-4" />
            <span>{t('人工审批门禁', 'Review and approve')} · {result.planId.slice(0, 12)}</span>
          </div>
          <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {result.operationCount} OPS
          </span>
        </div>

        <div className="mb-3 space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5 text-[var(--text-primary)]">
          {result.operations.length === 0 ? (
            <div className="text-[var(--text-tertiary)]">{t('当前工程没有需要自动修复的 Tier-1 缺陷。', 'No Tier 1 repairs are needed.')}</div>
          ) : (
            result.operations.map((op, i) => (
              <div key={i} className="flex items-start gap-2">
                <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span>
                  <code className="font-mono font-semibold text-[var(--accent)]">{op.kind}</code>
                  {op.targetDesignator ? ` · ${op.targetDesignator}` : ''}
                  {op.netName ? ` (${op.netName})` : ''}
                  {op.summary ? ` — ${op.summary}` : ''}
                </span>
              </div>
            ))
          )}
        </div>

        {result.operations.length > 0 && decisionState === 'idle' && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleDecision('APPROVED')}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--ok)] px-3 py-2 font-semibold text-white shadow-xs transition hover:brightness-110"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {t('批准并隔离执行修复', 'Approve repair on an isolated copy')}
            </button>
            <button
              onClick={() => void handleDecision('REJECTED')}
              className="inline-flex items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3.5 py-2 font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)]"
            >
              <XCircle className="h-3.5 w-3.5" />
              {t('拒绝', 'Reject')}
            </button>
          </div>
        )}

        {decisionState === 'submitting' && (
          <div className="flex items-center gap-2 text-[var(--accent)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t('正在隔离副本中执行修复并复扫...', 'Repairing and rescanning an isolated copy…')}</span>
          </div>
        )}

        {decisionState === 'approved' && (
          <div className="flex items-center gap-1.5 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3 py-2 text-[var(--ok)]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{feedback}</span>
          </div>
        )}

        {decisionState === 'rejected' && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-[var(--text-secondary)]">
            {feedback}
          </div>
        )}

        {decisionState === 'error' && (
          <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-[var(--danger)]">
            {feedback}
          </div>
        )}
      </div>
    );
  },
});

const ScanProjectToolUI = makeAssistantToolUI<
  Record<string, unknown>,
  { scanId?: string; findingsCount?: number }
>({
  toolName: 'scan_project',
  render: ({ status, result }) => {
    const { t } = useI18n();
    if (status.type === 'running') {
      return (
        <div className="my-2 flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          <span>{t('正在调用确定性引擎扫描工程...', 'Running deterministic checks…')}</span>
        </div>
      );
    }
    if (!result) return null;
    return (
      <div className="my-2 flex items-center justify-between rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3 py-2 text-xs text-[var(--ok)]">
        <span className="font-mono">SCAN {result.scanId?.slice(0, 12)}</span>
        <span className="font-semibold">{result.findingsCount ?? 0} {t('条告警', 'findings')}</span>
      </div>
    );
  },
});

const AssistantMarkdownPart: TextMessagePartComponent = ({ text }) => {
  return <MarkdownText text={text} />;
};

function AssistantMessage({ onOpenModelSettings }: { onOpenModelSettings: () => void }) {
  const { t } = useI18n();
  return (
    <MessagePrimitive.Root className="group flex gap-3 px-4 py-3">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] text-[var(--accent)] shadow-xs">
        <Bot className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <MessagePrimitive.Parts components={{ Text: AssistantMarkdownPart }} />
        <MessagePrimitive.Error>
          <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-xs text-[var(--danger)]">
            <div className="font-semibold">{t('AI 对话请求失败（可能是未配置有效 API Key 或网络受限）', 'Chat failed. Check your API key and network access.')}</div>
            <div className="mt-1 text-[11px] opacity-90">
              {t('可点击下方按钮检查模型与 Key 设置，或在左侧告警卡片点「复制给外部 AI」粘贴到网页端模型继续分析。', 'Review model settings or copy a finding to your own AI tool.')}
            </div>
            <button
              type="button"
              onClick={onOpenModelSettings}
              className="mt-2 rounded-lg border border-[var(--danger-border)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] font-semibold text-[var(--danger)] hover:brightness-105"
            >
              {t('打开模型设置', 'Open model settings')}
            </button>
            <ActionBarPrimitive.Reload className="ml-2 rounded-lg border px-2 py-1">{t('重试', 'Retry')}</ActionBarPrimitive.Reload>
          </div>
        </MessagePrimitive.Error>
      </div>
    </MessagePrimitive.Root>
  );
}

function UserMessage() {
  const { t } = useI18n();
  return (
    <MessagePrimitive.Root className="flex justify-end px-4 py-2">
      <div className="liquid-cta-primary max-w-[85%] rounded-2xl rounded-br-sm px-3.5 py-2 text-[13px] text-white">
        <MessagePrimitive.Parts />
        <ActionBarPrimitive.Copy className="mt-1 block text-xs underline">{t('复制问题', 'Copy question')}</ActionBarPrimitive.Copy>
      </div>
    </MessagePrimitive.Root>
  );
}

export function AssistantPanel({
  host,
  projectPath,
  presetName,
  modelConfig,
  pendingPrompt,
  onOpenModelSettings,
  embedded = false,
}: {
  host: HTMLDivElement | null;
  projectPath: string;
  presetName: string;
  modelConfig: ModelConfig;
  pendingPrompt: { id: number; text: string } | null;
  onOpenModelSettings: () => void;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const transport = useMemo(
    () =>
      new AssistantChatTransport({
        api: apiUrl('/api/chat'),
        body: () => ({
          projectPath,
          presetName,
          modelConfig,
        }),
      }),
    [projectPath, presetName, modelConfig],
  );

  const runtime = useChatRuntime({ transport });
  const lastHandledId = useRef<number>(0);

  useEffect(() => {
    if (pendingPrompt && pendingPrompt.id !== lastHandledId.current) {
      lastHandledId.current = pendingPrompt.id;
      runtime.thread.append({
        role: 'user',
        content: [{ type: 'text', text: pendingPrompt.text }],
      });
    }
  }, [pendingPrompt, runtime]);

  // Changing a portal target remounts the provider and discards failed runs.
  // Move one persistent subtree between the two hosts, detaching it on close.
  const [container] = useState(() => {
    const node = document.createElement('div');
    node.className = 'h-full';
    return node;
  });
  useLayoutEffect(() => {
    if (!host) return;
    host.append(container);
    return () => container.remove();
  }, [container, host]);
  return createPortal(
    <AssistantRuntimeProvider
      runtime={runtime as unknown as Parameters<typeof AssistantRuntimeProvider>[0]['runtime']}
    >
      <PlanFixApprovalToolUI />
      <ScanProjectToolUI />

      <div className={embedded ? 'flex h-full flex-col bg-[var(--bg-panel)]' : 'acrylic-panel flex h-full flex-col'}>
        <div className={`flex items-center justify-between border-b border-[var(--border-subtle)] ${embedded ? 'px-3 py-2' : 'px-4 py-3'}`}>
          <div className="flex items-center gap-2">
            <div className="flex h-5 w-5 items-center justify-center rounded bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-3 w-3" />
            </div>
            <span className="text-[11.5px] font-semibold text-[var(--text-primary)]">
              {embedded ? t('AI 研判助手', 'AI review assistant') : t('AI 硬件审查副驾驶', 'AI hardware copilot')}
            </span>
          </div>
          <button
            onClick={onOpenModelSettings}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
          >
            {modelConfig.provider} / {modelConfig.model}
          </button>
        </div>

        {!modelConfig.apiKey.trim() &&
          !modelConfig.provider.toLowerCase().includes('ollama') &&
          !(modelConfig.baseUrl ?? '').includes('127.0.0.1') &&
          !(modelConfig.baseUrl ?? '').includes('localhost') && (
            <div className="space-y-1 border-b border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-[11px] text-[var(--text-primary)]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {t('核心体检可离线运行；内置对话支持环境变量 Key、手动 Key 或本地 Ollama', 'Board checks work offline. Chat supports an environment key, a manual key or local Ollama.')}
                </span>
                <button
                  onClick={onOpenModelSettings}
                  className="fluent-press shrink-0 rounded-lg bg-[var(--accent)] px-2.5 py-1 font-semibold text-white shadow-2xs"
                >
                  {t('配置模型', 'Set up model')}
                </button>
              </div>
              <div className="text-[10px] text-[var(--text-secondary)]">
                {t('不想配 Key？在左侧告警卡片点「复制给外部 AI」即可一键粘贴给网页版 DeepSeek / 豆包 / ChatGPT。', 'No key? Use Copy for external AI on a finding.')}
              </div>
            </div>
          )}

        <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
          <div className="max-h-44 overflow-auto px-3"><Consultation /></div>
          <ThreadPrimitive.Viewport className="flex-1 overflow-y-auto py-3">
            <ThreadPrimitive.Empty>
              <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                <div className="fluent-card mb-3 flex h-12 w-12 items-center justify-center rounded-2xl text-[var(--accent)]">
                  <Bot className="h-6 w-6" />
                </div>
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  {t('证据锚定式 AI 副驾驶', 'Ask about your evidence')}
                </p>
                <p className="mt-1 max-w-xs text-xs text-[var(--text-secondary)]">
                  {t('点击左侧告警「让 AI 深入分析」或直接提问；涉及电路修改将在对话中弹出审批卡片。', 'Select a finding or ask a question. Circuit edits require your approval.')}
                </p>
                <div className="mt-4 flex w-full max-w-sm flex-col gap-2">
                  {[
                    t('解读当前扫描出的 Critical 与 High 告警及原厂手册依据', 'Explain critical and high findings with datasheet evidence'),
                    t('针对当前工程生成一档安全修复计划 (plan_fix)', 'Prepare a Tier 1 repair plan (plan_fix)'),
                    t('检查当前工程有哪些未收录芯片需要补充 Datasheet 规则', 'Which chips need additional datasheet rules?'),
                  ].map((prompt) => (
                    <ThreadPrimitive.Suggestion
                      key={prompt}
                      prompt={prompt}
                      autoSend
                      className="fluent-card rounded-xl px-3.5 py-2.5 text-left text-xs text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                    >
                      {prompt}
                    </ThreadPrimitive.Suggestion>
                  ))}
                </div>
              </div>
            </ThreadPrimitive.Empty>

            <ThreadPrimitive.Messages
              components={{
                UserMessage,
                AssistantMessage: () => <AssistantMessage onOpenModelSettings={onOpenModelSettings} />,
              }}
            />
          </ThreadPrimitive.Viewport>

          <div className="border-t border-[var(--border-subtle)] p-3">
            <ComposerPrimitive.Root className="fluent-card flex items-end gap-2 rounded-2xl p-2 focus-within:border-[var(--accent)]">
              <ComposerPrimitive.Input
                placeholder={t('输入硬件审查问题，或要求生成修复计划...', 'Ask about the board or request a repair plan…')}
                rows={1}
                className="max-h-32 min-h-[34px] flex-1 resize-none bg-transparent px-2 py-1 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
              />
              <ComposerPrimitive.Send aria-label={t('发送', 'Send')} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-white shadow-xs transition hover:bg-[var(--accent-hover)] disabled:opacity-35">
                <SendHorizontal className="h-4 w-4" />
              </ComposerPrimitive.Send>
            </ComposerPrimitive.Root>
          </div>
        </ThreadPrimitive.Root>
      </div>
    </AssistantRuntimeProvider>, container,
  );
}
