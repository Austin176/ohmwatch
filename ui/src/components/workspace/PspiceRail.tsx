// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { railDeck, readRailCsv, type Rail } from '../../lib/pspiceRail.ts';
import { useI18n } from '../../lib/i18n.tsx';
import { Scope, fmt } from './CircuitScope.tsx';

export function PspiceRail({ rail, scenario }: { rail: Rail; scenario: string }) {
  const { t } = useI18n();
  const name = rail.net + '-' + scenario;
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ReturnType<typeof readRailCsv> & { file: string }>();
  const [error, setError] = useState('');
  const input = railDeck(rail, scenario);
  return (
    <details className="my-2 rounded border border-[var(--border-subtle)] p-2 text-xs">
      <summary className="cursor-pointer">
        {t('TI 加密模型 · 外部 PSpice', 'Encrypted TI model · external PSpice')} · {name}
      </summary>
      <p className="my-2">
        {t(
          '把官方包中的 TPS62867_TRANS.lib 放在电路文件旁，在 PSpice 中求解。使用 PDN-C 参考路径，不含 ±2% 容差偏移。',
          'Place TPS62867_TRANS.lib alongside the circuit and run in PSpice. PDN-C reference path, no ±2% offset.',
        )}
      </p>
      <div className="flex flex-wrap gap-3 text-[var(--accent)]">
        <a download={name + '.cir'} href={'data:text/plain;charset=utf-8,' + encodeURIComponent(input)}>
          {t('导出电路', 'Export circuit')} .cir
        </a>
        <a href="https://www.ti.com/lit/zip/SLUM932" target="_blank" rel="noreferrer">
          TI SLUM932 ↗
        </a>
        <label className="cursor-pointer">
          {t('读回波形', 'Read trace')} CSV
          <input
            type="file"
            className="sr-only"
            disabled={busy}
            accept=".csv,.txt"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              setResult(undefined);
              setError('');
              setBusy(true);
              try {
                if (file.size > 128 * 1024 * 1024) throw Error('CSV > 128 MiB');
                const data = readRailCsv(await file.text());
                setCursor(data.plot.x.length - 1);
                setResult({ ...data, file: file.name });
              } catch (e) {
                setError(String(e));
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
      </div>
      <p className="my-2">
        {t(
          '需 Time（秒）和 V(PIN)（伏），覆盖 2099–2300 µs，步长 ≤10 ns。文件来源和工况需人工核对。',
          'Time in seconds, V(PIN) in volts, 2099–2300 µs at ≤10 ns. Verify source and scenario manually.',
        )}
      </p>
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <p className="break-all">
            {result.file} · 2100–2300 µs · {fmt(result.min)} – {fmt(result.max)} V
          </p>
          <Scope
            plot={result.plot}
            mode="tran"
            params=""
            channels={['V(PIN)']}
            cursor={cursor}
            setCursor={setCursor}
          />
        </>
      )}
    </details>
  );
}
