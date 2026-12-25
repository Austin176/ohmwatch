// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState } from 'react';
import { apiUrl } from '../../lib/api.ts';
import { useI18n } from '../../lib/i18n.tsx';
import type { ModelConfig } from '../../types/workbench.ts';
import type { Part, parseModels } from '../../lib/edaCircuit.ts';
import { originalModel, type Binding } from '../../lib/originalCircuit.ts';
import {
  publicPart,
  matchesPart,
  adviceInput,
  suggestedBinding,
  type adviceBatches,
  advicePrompt,
  reviewAdvice,
  type ReviewedAdvice,
  type Advice,
  type CatalogHit,
} from '../../lib/modelAdvice.ts';

type BatchProps = {
  batch: Part[];
  lib: ReturnType<typeof parseModels>;
  apply: (items: { ref: string; binding: Binding }[]) => void;
};
const button = 'rounded border border-[var(--border-subtle)] px-2 py-1 hover:bg-[var(--surface-hover)] disabled:opacity-50';

export function ExternalModelAdvice({ pages, excluded, lib, apply }: Omit<BatchProps, 'batch'> & ReturnType<typeof adviceBatches>) {
  const { t } = useI18n();
  const [page, setPage] = useState(0);
  const index = Math.min(page, pages.length - 1);
  const omitted = Object.values(excluded).flat().length;
  if (index < 0 && !omitted) return null;
  const batch = pages[index];
  const reasons = {
    identity: t('核对位号和采集歧义', 'Check references and ambiguous collection'),
    placement: t('核对装配状态或引脚冲突', 'Check population or pin conflicts'),
    connection: t('需两个不同网络和明确的物理脚号，分域网络请手动核对', 'Need distinct nets and unambiguous pins. Check scoped nets manually'),
    limit: t('超过单器件 1200 个引脚或脚号 96 个字符限制', 'Over 1200 pins or a pin ID longer than 96 characters'),
  };
  return (
    <details className="rounded border border-[var(--border-subtle)] p-2 text-xs">
      <summary className="cursor-pointer font-medium text-[var(--accent)]">
        {t('用自己的 AI 匹配模型', 'Map models with your AI')} · {pages.flat().length}{' '}
        {t('个原图器件可补充映射 · 免 API Key', 'eligible schematic parts · no API key')}
      </summary>
      {omitted > 0 && <details className="mt-2 text-[var(--text-secondary)]">
        <summary className="cursor-pointer">{t('未纳入 AI 请求', 'Excluded from request')} · {omitted}</summary>
        {(Object.keys(reasons) as (keyof typeof reasons)[]).map(key => excluded[key].length > 0 &&
          <p key={key} className="break-words">{reasons[key]} · {excluded[key].join(', ')}</p>)}
      </details>}
      {batch && <div className="mt-2 flex flex-wrap items-center gap-2">
        {pages.length > 1 && (
          <select className={button} aria-label={t('器件批次', 'Part batch')} value={index}
            onChange={e => setPage(Number(e.target.value))}>
            {pages.map((parts, i) => <option key={i} value={i}>{i + 1}/{pages.length} · {parts[0].designator}</option>)}
          </select>
        )}
        <span className="font-mono break-all">{batch.map((p, i) => 'P' + (i + 1) + ' → ' + p.designator).join(' · ')}</span>
      </div>}
      {batch && <AdviceExchange key={JSON.stringify(batch.map(p => p.designator))} batch={batch} lib={lib} apply={apply} />}
    </details>
  );
}

function AdviceExchange({ batch, lib, apply }: BatchProps) {
  const { t, locale } = useI18n();
  const [request] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(8)),
    n => n.toString(16).padStart(2, '0')).join(''));
  const prompt = useMemo(() => advicePrompt(batch, lib, request, locale), [batch, lib, request, locale]);
  const [copied, setCopied] = useState('');
  const [reply, setReply] = useState('');
  const [rows, setRows] = useState<ReviewedAdvice[]>([]);
  const [error, setError] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const accepted = rows.flatMap(row => {
    if (!row.binding || !chosen.includes(row.ref)) return [];
    const part = batch.find(p => p.designator === row.ref)!;
    const binding = row.binding.kind.startsWith('X:') ? row.binding : { ...row.binding, value: values[row.ref] };
    return originalModel(part, lib, { binding }) ? [{ ref: row.ref, binding }] : [];
  });
  function check() {
    setChosen([]);
    setValues({});
    try {
      setRows(reviewAdvice(reply, batch, lib, request));
      setError('');
    } catch (e) {
      setRows([]);
      setError(e instanceof Error && e.message === 'STALE'
        ? t('回复不属于当前批次，请重新复制。', 'Reply belongs to a different batch. Copy again.')
        : t('请检查 JSON 格式、编号、重复项和多余字段，最多 65536 字符。', 'Check JSON format, IDs, duplicates and extra fields. Maximum 65536 characters.'));
    }
  }
  return (
    <div className="mt-2 space-y-2">
      <p className="text-[var(--text-secondary)]">
        {t('预览后复制到自己的 AI。含料号、封装、标称值、引脚、匿名连线和本地模型端口。请检查自定义字段中的敏感信息。此处不会自动上传。',
          'Preview before sharing. Includes part IDs, packages, values, pins, aliased connections and local model ports. Check custom fields for sensitive data. No automatic upload.')}
      </p>
      <div className="grid gap-2 lg:grid-cols-2">
        <div className="space-y-1">
          <textarea readOnly rows={4} aria-label={t('给 AI 的资料', 'AI request')} value={prompt}
            className="block w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2 font-mono" />
          <button type="button" className={button} onClick={async () => {
            try { await navigator.clipboard.writeText(prompt); setCopied(t('已复制', 'Copied')); }
            catch { setCopied(t('请手动选择并复制上方文本', 'Select and copy the text above manually')); }
          }}>{t('复制给自己的 AI', 'Copy for your AI')}</button>{' '}
          <span role="status">{copied}</span>
        </div>
        <div className="space-y-1">
          <textarea rows={4} aria-label={t('AI 回复', 'AI reply')} placeholder={t('粘贴 AI 返回的 JSON', 'Paste JSON from your AI')}
            className="block w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2 font-mono"
            value={reply} onChange={e => { setReply(e.target.value); setRows([]); setError(''); }} />
          <button type="button" className={button} disabled={!reply.trim()} onClick={check}>{t('本地校验', 'Check locally')}</button>
          {error && <p className="text-[var(--danger)]" role="alert">{error}</p>}
        </div>
      </div>
      {!!rows.length && <>
        {rows.length < batch.length && <p>{t('未返回建议，保持 UNKNOWN', 'No reply, still UNKNOWN')} ·{' '}
          {batch.filter(p => !rows.some(row => row.ref === p.designator)).map(p => p.designator).join(', ')}</p>}
        <p>{t('仅核对模型和引脚连接。请对照手册核实功能和脚序，端口等效参数由你填写。未确认项保持 UNKNOWN。',
          'Only model availability and pin connectivity are checked. Verify function and pin order against the datasheet. Supply equivalent values yourself. Unconfirmed items remain UNKNOWN.')}</p>
        {rows.map(({ ref, binding, reason, rejected }) => {
          const ports = binding && lib.get(binding.kind.slice(2))?.pins;
          const part = batch.find(p => p.designator === ref)!;
          return (
            <div key={ref} className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2">
              <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" disabled={!binding} checked={chosen.includes(ref)}
                  onChange={e => setChosen(e.target.checked ? [...chosen, ref] : chosen.filter(id => id !== ref))} />
                {ref} · {binding?.kind ?? (rejected ? t('映射已拒绝，请检查模型名、脚号与连接', 'Rejected. Check model name, pins and nets') : 'UNKNOWN')}
              </label>
              {binding && <span className="font-mono break-all">{binding.pins.map((n, i) => {
                const pin = part.pins!.find(q => q.number === n)!;
                return (ports ?? ['+', '−'])[i] + ' → ' + n + ' ' + pin.name + ' (' + pin.net + ')';
              }).join(' / ')}</span>}
              {binding && !ports && <label>{({ R: 'Ω', I: 'A', C: 'F', L: 'H' } as Record<string, string>)[binding.kind]}{' '}
                <input aria-label={ref + ' SI'} className={button + ' w-32 bg-[var(--bg-panel)]'}
                  placeholder={t('正数，基本单位', 'Positive SI value')} value={values[ref] ?? ''}
                  onChange={e => setValues({ ...values, [ref]: e.target.value })} /></label>}
              <span className="min-w-0 break-words text-[var(--text-secondary)]">AI · {reason}</span>
            </div>
          );
        })}
        <button type="button" className={button + ' text-[var(--accent)]'} disabled={!chosen.length || accepted.length !== chosen.length}
          onClick={() => apply(accepted)}>{t('确认并加入本次原图仿真', 'Confirm for this schematic simulation')} ({accepted.length})</button>
        {chosen.length > accepted.length && <span role="alert"> {t('请补齐有效的正数参数', 'Enter valid positive values')}</span>}
      </>}
    </div>
  );
}

export function ModelAdvisor({
  part,
  lib,
  config,
  apply,
}: {
  part: Part;
  lib: ReturnType<typeof parseModels>;
  config: ModelConfig;
  apply: (b: Binding) => void;
}) {
  const { t } = useI18n();
  const [hits, setHits] = useState<CatalogHit[]>([]);
  const [advice, setAdvice] = useState<Advice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const query = publicPart(part);
  const exact = hits.find((h) => matchesPart(part, h));
  const proposed = advice && suggestedBinding(part, lib, advice);
  const code = query.lcscId || publicPart({ lcscId: exact?.lcscId }).lcscId;
  async function request(ai: boolean) {
    setBusy(true);
    setError('');
    setAdvice(undefined);
    if (!ai) setHits([]);
    try {
      const resp = await fetch(apiUrl(ai ? '/api/circuit/advise' : '/api/datasheet/lookup'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          ai
            ? {
                device: adviceInput(part, lib, exact),
                modelConfig: {
                  provider: config.provider,
                  model: config.model,
                  protocol: config.protocol,
                  baseUrl: config.baseUrl,
                  envKey: config.envKey,
                  apiKey: config.apiKey,
                },
              }
            : query,
        ),
      });
      const data = await resp.json();
      if (!resp.ok) throw Error(data.error || 'HTTP ' + resp.status);
      if (ai) setAdvice(data);
      else {
        setHits(data.candidates);
        if (!data.candidates.length) setError(data.warnings?.[0] || t('未找到候选', 'No results'));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-1 py-1 font-sans break-words">
      <div className="flex flex-wrap gap-2 text-[var(--accent)]">
        <button
          disabled={busy || !(query.lcscId || query.partNumber)}
          className="disabled:opacity-40"
          onClick={() => request(false)}
        >
          {t('查立创器件', 'Look up LCSC')}
        </button>
        {code && (
          <a href={'https://www.lcsc.com/product-detail/' + code + '.html'} target="_blank" rel="noreferrer">
            {code} ↗
          </a>
        )}
        <button disabled={busy} onClick={() => request(true)}>
          {t('AI 建模建议', 'AI model advice')}
        </button>
      </div>
      <p className="opacity-75">
        {t(
          '查询仅用料号 / C 编号。AI 将接收器件参数、引脚名和模型端口，不发送网络名或模型正文。',
          'Lookup uses MPN / LCSC ID. AI receives part data, pins and model ports, excluding nets and model bodies.',
        )}
      </p>
      {busy && <p role="status">{t('正在查询…', 'Working…')}</p>}
      {error && <p role="alert">{error}</p>}
      {hits.slice(0, 5).map((h, i) => (
        <p key={i} className={matchesPart(part, h) ? 'text-teal-600' : 'text-amber-600'}>
          {matchesPart(part, h)
            ? t('编号/型号相符，需核封装', 'ID/MPN match, verify package')
            : t('近似或冲突，不采纳', 'Unconfirmed, excluded')}{' '}
          · {h.lcscId} {h.partNumber} {h.manufacturer} {h.packageName} {h.description}
          {h.datasheetUrl && /^https:\/\//i.test(h.datasheetUrl) && (
            <a className="underline" target="_blank" rel="noreferrer" href={h.datasheetUrl}>
              {t('手册', 'Datasheet')} ↗
            </a>
          )}
        </p>
      ))}
      {advice && (
        <div>
          {advice.reason}
          {proposed ? (
            <div>
              {proposed.kind} ·{' '}
              {(lib.get(proposed.kind.slice(2))?.pins ?? ['+', '−'])
                .map((s, i) => s + ' → ' + proposed.pins[i])
                .join(' / ')}
              <button className="block text-[var(--accent)]" onClick={() => apply(proposed)}>
                {t('确认映射并替换当前设置', 'Confirm and replace mapping')}
              </button>
            </div>
          ) : (
            advice.kind && <p>{t('模型或脚号无法验证，未应用', 'Model or pins not verified')}</p>
          )}
        </div>
      )}
    </div>
  );
}
