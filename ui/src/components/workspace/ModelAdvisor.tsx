// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { apiUrl } from '../../lib/api.ts';
import { useI18n } from '../../lib/i18n.tsx';
import type { ModelConfig } from '../../types/workbench.ts';
import type { Part, parseModels } from '../../lib/edaCircuit.ts';
import type { Binding } from '../../lib/originalCircuit.ts';
import {
  publicPart,
  matchesPart,
  adviceInput,
  suggestedBinding,
  type Advice,
  type CatalogHit,
} from '../../lib/modelAdvice.ts';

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
