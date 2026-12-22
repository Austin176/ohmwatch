// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';
import { tiPeriphery } from '../../lib/tiPeriphery.ts';
import type { UniversalGraph } from '../../lib/universalGraph.ts';
import { apiUrl } from '../../lib/api.ts';
import { useI18n } from '../../lib/i18n.tsx';
import type { summarizeTransient } from '../../lib/transientPlot.ts';
import { Scope, fmt } from './CircuitScope.tsx';

export function TiBench({ graph }: { graph: UniversalGraph }) {
  const { t } = useI18n();
  const [active, setActive] = useState('');
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof summarizeTransient> & { part: string }>();
  useEffect(() => {
    if (!active) return;
    const ctrl = new AbortController();
    const worker = new Worker(new URL('../../lib/spice.worker.ts', import.meta.url), { type: 'module' });
    function fail(message: string) {
      if (!ctrl.signal.aborted) {
        setError(message);
        setActive('');
      }
    }
    const timer = setTimeout(() => fail('TI transient timeout'), 720000);
    worker.onerror = (e) => fail(e.message);
    worker.onmessage = ({ data }) => {
      if (ctrl.signal.aborted) return;
      if (data.error) return fail(data.error);
      setCursor(data.plot.x.length - 1);
      setResult({ ...data, part: active });
      setActive('');
    };
    fetch(apiUrl('/api/circuit/transient'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        part: graph.parts.find((p) => p.id === active)?.partNumber?.toUpperCase(),
        network: tiPeriphery(
          graph,
          graph.parts.find((p) => p.id === active)!,
        ),
      }),
      signal: ctrl.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw Error((await r.json()).error || r.statusText);
        const data = await r.json();
        if (!ctrl.signal.aborted) worker.postMessage(data);
      })
      .catch((e) => fail(String(e)));
    return () => {
      clearTimeout(timer);
      ctrl.abort();
      worker.terminate();
    };
  }, [active, graph]);
  const supported = graph.parts.filter((p) =>
    ['TPS62825DMQR', 'TLV75518PDBVR'].includes(p.partNumber?.toUpperCase() ?? ''),
  );
  if (!supported.length) return null;
  return (
    <div className="space-y-2 border-y py-2">
      <div className="flex flex-wrap items-center gap-2">
        <b>{t('TI 明文模型 · 闭环瞬态测试', 'TI closed-loop transient')}</b>
        {supported.map((p) => (
          <button
            key={p.id}
            className="rounded border px-2 py-1 disabled:opacity-50"
            disabled={!!active}
            onClick={() => {
              setResult(undefined);
              setError('');
              setActive(p.id);
            }}
          >
            {p.id} · {p.partNumber} ·{' '}
            {tiPeriphery(graph, p) ? t('原图外围', 'Board passives') : t('参考外围', 'Reference fixture')}
          </button>
        ))}
        {active && (
          <button className="underline" onClick={() => setActive('')}>
            {t('停止', 'Stop')}
          </button>
        )}
      </div>
      <p>
        {t(
          '独立测试，优先用原图输出电容及 Buck 电感、反馈和前馈，缺失或歧义时整组用参考外围，5 V 输入，50 → 200 → 50 mA。开关与查表语句已转换。仅测试输出端，不含板级压降。',
          'Board Cout and Buck L/feedback, otherwise standalone reference fixture, 5 V, 50 → 200 → 50 mA. Converted switches and tables. No PCB loss.',
        )}
      </p>
      {active && (
        <p role="status">
          {active} ·{' '}
          {t('正在仿真，开关模型可能需要数分钟', 'Running, switching models may take several minutes')}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <p className="font-mono">
            {result.part} · {result.samples} {t('点 · 阶跃前峰值', 'samples · Pre-step peak')}{' '}
            {fmt(result.peak)} V · {t('阶跃后范围', 'After step')} {fmt(result.min)} – {fmt(result.max)} V ·{' '}
            {t('终值', 'Final')} {fmt(result.last)} V
          </p>
          <Scope
            plot={result.plot}
            mode="tran"
            params=""
            channels={['v(out)']}
            cursor={cursor}
            setCursor={setCursor}
          />
        </>
      )}
    </div>
  );
}
