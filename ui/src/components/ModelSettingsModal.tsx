import { showPanel } from './LazyChunkBoundary.tsx';
import { getVendorPreset, type VendorProtocol } from '../../../src/llm/vendorRegistry.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Globe, KeyRound, Loader2, RefreshCw, Search, Wrench, X, Zap } from 'lucide-react';
import { apiUrl, copyHandoffCredentials } from '../lib/api.ts';
import { useI18n } from '../lib/i18n.tsx';

import type { ModelConfig } from '../types/workbench.ts';
export type { ModelConfig } from '../types/workbench.ts';

import { FALLBACK_CATALOG, type CatalogProvider } from '../../../src/llm/modelCatalog.ts';

export function ModelSettingsModal({
  open,
  config,
  onClose,
  onSave,
}: {
  open: boolean;
  config: ModelConfig;
  onClose: () => void;
  onSave: (next: ModelConfig) => void;
}) {
  const { t } = useI18n();
  const providerName = (name: string, id: string) => t(name, /[一-龥]/.test(name) ? id : name);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 3000);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const [draft, setDraft] = useState<ModelConfig>(config);
  const [providers, setProviders] = useState<CatalogProvider[]>(FALLBACK_CATALOG);
  const [source, setSource] = useState<'models.dev' | 'fallback'>('fallback');
  const [providerQuery, setProviderQuery] = useState('');
  const [modelQuery, setModelQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs?: number;
    reply?: string;
    error?: string;
  } | null>(null);

  const requestEpoch = useRef(0);
  const requestController = useRef<AbortController | null>(null);
  useEffect(() => {
    setTestingConn(false);
    return () => {
      requestEpoch.current++;
      requestController.current?.abort();
    };
  }, [open, draft]);

  const handleTestConnection = async () => {
    const epoch = ++requestEpoch.current;
    requestController.current?.abort();
    const controller = requestController.current = new AbortController();
    setTestingConn(true);
    setTestResult(null);
    try {
      const resp = await fetch(apiUrl('/api/model/test'), {
        signal: controller.signal, method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelConfig: draft }),
      });
      const data = await resp.json();
      if (epoch === requestEpoch.current) setTestResult(data);
    } catch (err) {
      if (epoch !== requestEpoch.current) return;
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (epoch === requestEpoch.current) setTestingConn(false);
    }
  };

  const loadCatalog = async () => {
    setRefreshing(true);
    try {
      const resp = await fetch(apiUrl('/api/models-catalog?refresh=1'));
      const data = await resp.json();
      setProviders(data.providers ?? FALLBACK_CATALOG);
      setSource(data.source ?? 'fallback');
    } catch {
      setProviders(FALLBACK_CATALOG);
      setSource('fallback');
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (open) {
      setDraft({ ...config, provider: getVendorPreset(config.provider)?.id ?? config.provider,
        crossReviewProvider: getVendorPreset(config.crossReviewProvider)?.id ?? config.crossReviewProvider });
      setTestResult(null);
    }
  }, [open, config]);

  const filteredProviders = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter(
      (p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
    );
  }, [providers, providerQuery]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === draft.provider),
    [providers, draft.provider],
  );

  const filteredModels = useMemo(() => {
    const list = activeProvider?.models ?? [];
    const q = modelQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [activeProvider, modelQuery]);

  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const trigger = document.activeElement;
    showPanel(element);
    return () => {
      element.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  const selectProvider = (p: CatalogProvider) => {
    setDraft((prev) => ({
      ...prev,
      provider: p.id, apiKey: p.id === prev.provider ? prev.apiKey : '',
      protocol: p.protocol, reasoningEffort: undefined, thinkingBudget: undefined, includeThoughts: undefined,
      baseUrl: p.baseUrl,
      envKey: p.envKey,
      model: p.models[0]?.id ?? prev.model,
    }));
    setModelQuery('');
  };

  return (
    <dialog ref={dialog} aria-label={t('模型接入', 'Model settings')} onCancel={onClose}
      className="glass-chrome settings-sheet m-auto w-full max-w-3xl p-0 text-[var(--text-primary)] backdrop:bg-black/30">
      <div
        className="animate-modal-enter flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-[20px]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <KeyRound className="h-4 w-4" />
            </div>
            <h2 tabIndex={-1} className="panel-focus-title text-sm font-semibold text-[var(--text-primary)]">
              {t('模型接入与 models.dev 目录', 'Model Settings & models.dev Catalog')}
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              <Globe className="h-3 w-3 text-[var(--accent)]" />
              {source === 'models.dev'
                ? t(`models.dev · ${providers.length} 厂商`, `models.dev · ${providers.length} providers`)
                  : t(`离线内置 · ${providers.length} 厂商`, `Offline · ${providers.length} providers`)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void loadCatalog()}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              {t('同步 models.dev', 'Sync models.dev')}
            </button>
            <button
              aria-label={t('关闭设置', 'Close settings')}
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-tertiary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <button type="button" aria-live="polite"
          className="mx-4 my-2 self-start rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          onClick={() => void copyHandoffCredentials().then(() => setCopyState('copied'), () => setCopyState('failed'))}>
          {copyState === 'copied' ? t('已复制，请勿分享会话凭证', 'Copied. Keep these credentials private.')
            : copyState === 'failed' ? t('复制失败，请检查会话和剪贴板权限', 'Check the session and clipboard permissions')
            : t('复制本地接力凭证（端口 + 会话 Token）', 'Copy local handoff credentials (port + session token)')}
        </button>

        {/* Body */}
        <div className="grid min-h-0 flex-1 grid-cols-12 divide-x divide-[var(--border-subtle)]">
          {/* Providers */}
          <div className="col-span-4 flex min-h-0 flex-col bg-[var(--surface-subtle)]">
            <div className="border-b border-[var(--border-subtle)] p-2.5">
              <div className="flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 focus-within:border-[var(--accent)]">
                <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                <input
                  type="text"
                  value={providerQuery}
                  onChange={(e) => setProviderQuery(e.target.value)}
                  placeholder={t('搜索厂商...', 'Search providers…')}
                  className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
                />
              </div>
            </div>
            <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
              {filteredProviders.map((p) => {
                const active = p.id === draft.provider;
                return (
                  <button
                    key={p.id}
                    onClick={() => selectProvider(p)}
                    className={`relative flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition ${
                      active
                        ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    {active && (
                      <span className="absolute top-2 bottom-2 left-1 w-[3px] rounded-full bg-[var(--accent)]" />
                    )}
                    <span className="truncate pl-1">{providerName(p.name, p.id)}</span>
                    <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                      {p.models.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Models + Credentials */}
          <div className="col-span-8 flex min-h-0 flex-col overflow-y-auto p-4">
            <div className="mb-3 grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  {t('API Key（仅本次会话，留空读 ', 'API key (this session only, blank uses ')}<code className="text-[var(--accent)]">{draft.envKey || 'ENV'}</code>{t('）', ')')}
                </label>
                <input
                  type="password"
                  value={draft.apiKey}
                  placeholder="sk-... / AIza..."
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--surface-card-solid)]"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Base URL（{draft.protocol}）
                </label>
                <input
                  type="text"
                  value={draft.baseUrl}
                  placeholder={t('默认官方端点', 'Default provider endpoint')}
                  onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--surface-card-solid)]"
                />
              </div>
              <div className="col-span-2 flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
                <label>{t('协议', 'Protocol')} <select className="rounded-lg border bg-[var(--surface-card-solid)] p-1" value={draft.protocol}
                  onChange={e => {
                    const protocol = e.target.value as VendorProtocol;
                    const preset = providers.find(p => p.protocol === protocol);
                    if (draft.provider !== 'custom' && preset) selectProvider(preset);
                    else setDraft({ ...draft, protocol, reasoningEffort: undefined, thinkingBudget: undefined, includeThoughts: undefined });
                  }}>
                  {['openai-compatible','openai-responses','anthropic','gemini','azure'].map(p => <option key={p}>{p}</option>)}
                </select></label>
                {draft.protocol === 'anthropic' ?
                  <label>{t('思考预算', 'Thinking budget')} <input type="number" min={1024} max={64000} className="w-24 rounded-lg border bg-[var(--surface-card-solid)] p-1"
                    value={draft.thinkingBudget ?? ''} placeholder={t('默认','Default')}
                    onChange={e => setDraft({ ...draft, thinkingBudget: e.target.value ? Number(e.target.value) : undefined })} /></label> :
                  <label>{t('推理力度', 'Reasoning effort')} <select className="rounded-lg border bg-[var(--surface-card-solid)] p-1"
                    value={draft.reasoningEffort ?? ''} onChange={e => setDraft({ ...draft, reasoningEffort: e.target.value || undefined, includeThoughts: undefined })}>
                    <option value="">{t('默认','Default')}</option>
                    {['minimal','low','medium','high','xhigh'].filter(v => draft.protocol !== 'gemini' || v !== 'minimal').map(v => <option key={v}>{v}</option>)}
                  </select></label>}
                {draft.protocol === 'gemini' && draft.reasoningEffort && <label><input type="checkbox" checked={draft.includeThoughts ?? false}
                  onChange={e => setDraft({ ...draft, includeThoughts: e.target.checked })} /> {t('请求思考摘要','Include thoughts')}</label>}
              </div>
              <div className="col-span-2 mt-1 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.enableWebSearch)}
                      onChange={(e) => setDraft({ ...draft, enableWebSearch: e.target.checked })}
                      className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                    />
                    <span>{t('启用受控联网检索（默认关闭，用于查证未收录芯片）', 'Enable controlled web search (default off, for uncovered ICs)')}</span>
                  </label>
                  <span className="font-mono text-[10px] text-[var(--text-tertiary)]">EvidenceVerifier</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('交叉复核模型覆盖（可选，留空复用主模型）', 'Cross-Review Model Override (optional)')}
                    </label>
                    <input
                      type="text"
                      value={draft.crossReviewModel ?? ''}
                      placeholder={t('如 qwen3.8-max 或留空', 'e.g. qwen3.8-max or blank')}
                      onChange={(e) => setDraft({ ...draft, crossReviewModel: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('交叉复核厂商（可选）', 'Cross-Review Provider (optional)')}
                    </label>
                    <select
                      value={draft.crossReviewProvider ?? ''}
                      onChange={(e) => {
                        const pid = e.target.value;
                        const matched = providers.find((p) => p.id === pid);
                        setDraft({
                          ...draft,
                          crossReviewProvider: pid,
                          crossReviewProtocol: matched?.protocol,
                          crossReviewBaseUrl: matched?.baseUrl ?? '',
                        });
                      }}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    >
                      <option value="">{t('复用主模型厂商', 'Same as primary')}</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {providerName(p.name, p.id)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {Boolean(draft.crossReviewProvider && draft.crossReviewProvider !== draft.provider) && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={draft.crossReviewApiKey ?? ''}
                      placeholder={t('交叉复核 API Key（仅本次会话）', 'Cross-Review API Key (session only)')}
                      onChange={(e) => setDraft({ ...draft, crossReviewApiKey: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <input
                      type="text"
                      value={draft.crossReviewBaseUrl ?? ''}
                      placeholder={t('交叉复核 Base URL', 'Cross-Review Base URL')}
                      onChange={(e) => setDraft({ ...draft, crossReviewBaseUrl: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="mb-2.5 flex items-center gap-2">
              <div className="flex flex-1 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 focus-within:border-[var(--accent)] focus-within:bg-[var(--surface-card-solid)]">
                <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                <input
                  type="text"
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                  placeholder={t('搜索模型，或在右侧自定义 Model ID...', 'Search models or enter a custom model ID…')}
                  className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
                />
              </div>
              <input
                type="text"
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                className="w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="min-h-28 flex-1 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2">
              {filteredModels.map((m) => {
                const selected = m.id === draft.model;
                return (
                  <button
                    key={m.id}
                    onClick={() => setDraft({ ...draft, model: m.id })}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition ${
                      selected
                        ? 'border border-[var(--accent-border)] bg-[var(--surface-card-solid)] font-semibold text-[var(--accent)] shadow-xs'
                        : 'border border-transparent text-[var(--text-primary)] hover:bg-[var(--surface-card-solid)]/70'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate">{m.name}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-tertiary)]">
                        {m.id}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {m.toolCall && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ok)]">
                          <Wrench className="h-2.5 w-2.5" />
                          Tools
                        </span>
                      )}
                      {m.contextLimit && (
                        <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {Math.round(m.contextLimit / 1000)}k
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3">
          {testResult && (
            <div
              className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                testResult.ok
                  ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
              }`}
            >
              {testResult.ok ? (
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <span className="break-all">
                {testResult.ok
                  ? t(`连接成功（${testResult.latencyMs ?? 0}ms）· 模型响应：${testResult.reply || 'OK'}`, `Connected in ${testResult.latencyMs ?? 0} ms · ${testResult.reply || 'OK'}`)
                  : t(`连接失败：${testResult.error || '未知错误'}`, `Connection failed. ${testResult.error || 'Unknown error'}`)}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between">
            <div className="font-mono text-[11px] text-[var(--text-secondary)]">
              {t('已选：', 'Selected: ')}<span className="font-semibold text-[var(--text-primary)]">{draft.provider} / {draft.model}</span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testingConn}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-1.5 text-xs font-semibold text-[var(--accent)] transition hover:brightness-105 disabled:opacity-50"
              >
                {testingConn ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Zap className="h-3.5 w-3.5" />
                )}
                {testingConn ? t('测试中...', 'Testing…') : t('测试连接', 'Test connection')}
              </button>
              <button
                onClick={onClose}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)]"
              >
                {t('取消', 'Cancel')}
              </button>
              <button
                onClick={() => {
                  onSave(draft);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-[var(--accent-hover)]"
              >
                <Check className="h-3.5 w-3.5" />
                {t('保存并应用', 'Save and apply')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
