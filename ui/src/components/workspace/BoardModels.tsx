// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useRef, useState } from 'react';
import { TiBench } from './TiBench.tsx';
import { apiUrl } from '../../lib/api.ts';
import type { ModelConfig } from '../../types/workbench.ts';
import type { Part } from '../../lib/edaCircuit.ts';
import { matchesPart, type CatalogHit } from '../../lib/modelAdvice.ts';
import { groupParts, type LocalLibrary, type Result } from '../../lib/boardModels.ts';
import { useI18n } from '../../lib/i18n.tsx';

async function post<T>(path: string, data: unknown, signal: AbortSignal): Promise<T> {
  const r = await fetch(apiUrl('/api/circuit/' + path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
  if (!r.ok) throw Error(path + ' HTTP ' + r.status);
  return r.json();
}
export function BoardModels({
  parts,
  config,
  library,
  setLibrary,
  graph,
  useModel,
}: {
  parts: Part[];
  config: ModelConfig;
  graph: import('../../lib/universalGraph.ts').UniversalGraph;
  library: LocalLibrary;
  setLibrary: React.Dispatch<React.SetStateAction<LocalLibrary>>;
  useModel: (ids: string[], result: Result) => void;
}) {
  const { t } = useI18n();
  const groups = useMemo(() => Array.from(groupParts(parts)), [parts]);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    const c = new AbortController();
    async function restore() {
      for (let i = 0; i < groups.length; i += 25) {
        const batch = groups.slice(i, i + 25);
        const records = await post<(Result | null)[]>(
          'library',
          { devices: batch.map(([, row]) => row.job) },
          c.signal,
        );
        if (c.signal.aborted) return;
        const found: LocalLibrary = {};
        records.forEach((record, k) => {
          if (record?.tested || record?.reference) found[batch[k][0]] = record;
        });
        setLibrary((old) => ({ ...found, ...old }));
      }
    }
    restore().catch(() => {
      if (!c.signal.aborted) setError('读取本地模型库失败');
    });
    return () => c.abort();
  }, [groups]);
  const [report, setReport] = useState<LocalLibrary>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ai, setAi] = useState(false);
  const [hits, setHits] = useState(0);
  const [done, setDone] = useState(0);
  const [saved, setSaved] = useState(0);
  async function run() {
    const c = new AbortController();
    controller.current = c;
    setError('');
    setBusy(true);
    setReport({});
    setDone(0);
    setHits(0);
    setSaved(0);
    const { provider, model, baseUrl, apiKey, protocol, envKey } = config;
    try {
      for (let start = 0; start < groups.length; start += 25) {
        const rows = groups.slice(start, start + 25);
        let results: (CatalogHit & { queryIndex: number })[] = [];
        try {
          const answer = await post<{ results: typeof results; status: string }>(
            'catalog',
            { queries: rows.map(([, r]) => ({ lcscId: r.job.lcscId, partNumber: r.job.partNumber })) },
            c.signal,
          );
          results = answer.results;
          if (answer.status === 'error') setError('目录查询失败，继续使用工程资料');
        } catch {
          if (!c.signal.aborted) setError('无法查询目录，继续使用工程资料');
        }
        let index = 0;
        async function next() {
          while (index < rows.length && !c.signal.aborted) {
            const i = index++,
              [key, { job }] = rows[i];
            const hit = results.find(
              (h) =>
                h.queryIndex === i &&
                matchesPart({ designator: '', lcscId: job.lcscId, partNumber: job.partNumber }, h),
            );
            if (hit) setHits((n) => n + 1);
            let result: Result;
            try {
              result = await post<Result>(
                'build',
                {
                  device: { ...job, datasheetUrl: job.datasheetUrl || hit?.datasheetUrl },
                  modelConfig:
                    ai && !job.basic ? { provider, model, baseUrl, apiKey, protocol, envKey } : undefined,
                },
                c.signal,
              );
            } catch (e) {
              result = { note: String(e) };
            }
            if (c.signal.aborted) return;
            setReport((old) => ({ ...old, [key]: result }));
            setDone((n) => n + 1);
            if (result.tested || result.reference) {
              setLibrary((old) => ({ ...old, [key]: result }));
              setSaved((n) => n + 1);
            }
          }
        }
        await Promise.all([next(), next()]);
        if (c.signal.aborted) break;
      }
    } catch (e) {
      c.abort();
      setError('模型库写入失败 · ' + String(e));
    } finally {
      setBusy(false);
    }
  }
  const rows = Object.values(report);
  const count = groups.filter(([key]) => library[key]?.tested).length;
  const btn = 'rounded border px-2 py-1 disabled:opacity-50';
  return (
    <details className="rounded border border-[var(--border-subtle)] p-2 text-xs">
      <summary className="cursor-pointer">
        {t('整板自动建模', 'Board model builder')} · {parts.length} {t('个元件', 'parts')} · {groups.length}{' '}
        {t('组', 'groups')} · {t('本地库命中', 'Local matches')} {count}
      </summary>
      <div className="flex flex-wrap gap-3 py-2 items-center">
        <button className={btn} disabled={busy || !groups.length} onClick={run}>
          {t('批量查询并验证', 'Look up and verify')}
        </button>
        {busy && (
          <button className={btn} onClick={() => controller.current?.abort()}>
            {t('停止', 'Stop')}
          </button>
        )}
        <label>
          <input type="checkbox" disabled={busy} checked={ai} onChange={(e) => setAi(e.target.checked)} />{' '}
          {t('缺少兼容模型时用 AI 提取静态负载或寄生参数', 'AI supply or parasitic model')} · {config.model}
        </label>
      </div>
      <p>
        {t(
          '联网查询编号和资料。AI 可选，发送型号、引脚与手册摘录，可能计费。只保存通过电路测试的模型，静态负载不验证芯片功能。',
          'Online catalog and document lookup. Optional AI sends MPN, pins and excerpts and may incur charges. Tests cover only the specified equivalent.',
        )}
      </p>
      <TiBench graph={graph} />
      <p role="status">
        {done}/{groups.length} · 目录匹配 {hits} · 手册 {rows.filter((r) => r.pages).length} · 官方资料{' '}
        {rows.filter((r) => r.archive).length} · AI {rows.filter((r) => r.tested === 'AI').length} · 已保存{' '}
        {saved}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="max-h-64 overflow-auto">
        {groups.map(([key, { ids, job }]) => {
          const r = report[key] ?? library[key];
          return (
            <div
              key={key}
              className="flex flex-wrap gap-2 border-b border-[var(--border-subtle)] py-1 items-center"
            >
              <span title={ids.join(', ')}>
                {ids[0]} × {ids.length} · {job.partNumber || job.lcscId || job.basic?.value}
              </span>
              {r?.pdf && (
                <a href={r.pdf} target="_blank" rel="noreferrer" className="underline">
                  PDF {r.pages}p
                </a>
              )}
              {r?.archive && (
                <a href={r.archive} target="_blank" rel="noreferrer" className="underline">
                  {r.archive.endsWith('.lib') ? 'LIB' : 'ZIP'}
                </a>
              )}
              <div className={r?.tested ? 'text-teal-600' : 'text-amber-600'}>
                {r?.tested} {r?.note}
                {r?.reference && (
                  <details>
                    <summary>独立台架 · {r.reference.stats.samples} 点</summary>
                    {r.reference.condition}
                    {r.reference.stats.last !== undefined && (
                      <div>末值 {r.reference.stats.last.toFixed(5)} V</div>
                    )}
                    {r.reference.stats.peak !== undefined && r.reference.stats.low !== undefined && (
                      <div>
                        峰值 {r.reference.stats.peak.toFixed(4)} V · 尾段 {r.reference.stats.low?.toFixed(4)}–
                        {r.reference.stats.high?.toFixed(4)} V
                      </div>
                    )}
                    {r.reference.stats.warnings?.map((w, i) => (
                      <div key={i}>{w}</div>
                    ))}
                    {r.reference.stats.vgs && (
                      <div>VGS (V) {r.reference.stats.vgs.map((v) => v.toFixed(4)).join(', ')}</div>
                    )}
                    <div className="break-all">LIB SHA-256 {r.reference.sha256}</div>
                  </details>
                )}
              </div>
              {r?.definition && r.quote && <span>{r.quote}</span>}
              {r?.binding && (
                <span>
                  {r.binding.pins.join(' → ')} · {Number(r.binding.value) * 1e6} μA · {r.quote}
                </span>
              )}
              {r?.tested && (r.binding || r.definition) && (
                <button className={btn} onClick={() => useModel(ids, r)}>
                  {t('应用到本组', 'Apply to group')}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}
