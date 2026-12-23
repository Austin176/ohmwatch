// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useMemo, useRef } from 'react';
import { useI18n } from '../../lib/i18n.tsx';
import type { Plot, Analysis } from '../../lib/spice.ts';
const field = 'rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5';
export function useSpice() {
  const { t } = useI18n();
  const [cursor, setCursor] = useState(0);
  const [plot, setPlot] = useState<Plot>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => worker.current?.terminate(), []);
  function clear() {
    setPlot(undefined);
    setError('');
  }
  function run(build: () => string) {
    clear();
    try {
      const input = build();
      const w = new Worker(new URL('../../lib/spice.worker.ts', import.meta.url), { type: 'module' });
      worker.current = w;
      setBusy(true);
      const timer = window.setTimeout(() => finish(t('仿真超时，请缩小范围', 'Simulation timed out')), 15000);
      function finish(message = '', result?: Plot) {
        clearTimeout(timer);
        w.terminate();
        worker.current = null;
        setBusy(false);
        setError(message);
        setCursor(Math.max(0, (result?.x.length ?? 1) - 1));
        setPlot(result);
      }
      w.onmessage = (e) => finish(e.data.error, e.data.plot);
      w.postMessage(input);
      w.onerror = (e) => finish(e.message || 'ngspice worker failed');
    } catch (e) {
      setError(String(e));
    }
  }
  return { run, plot, error, busy, cursor, setCursor, clear };
}
const colors = ['#14b8a6', '#f59e0b', '#818cf8', '#f472b6'];
export const fmt = (n: number) => Number(n.toPrecision(5)).toString();

export function Scope({
  plot,
  mode,
  params,
  channels,
  cursor,
  setCursor,
}: {
  channels: string[];
  cursor: number;
  setCursor: (v: number) => void;
  plot: Plot;
  mode: Analysis;
  params: string;
}) {
  const { t } = useI18n();
  const { x, traces } = plot;
  const [selected, setSelected] = useState(() => {
    if (channels.some(Boolean)) return [...new Set(channels.filter(Boolean))];
    const names = traces.filter((s) => s.name === 'v(out)' || s.name === 'v(in)').map((s) => s.name);
    return names.length ? names : [traces[0].name];
  });

  const visible = traces.filter((s) => selected.includes(s.name));
  const color = (k: number) => {
    const ch = channels.indexOf(visible[k].name);
    return colors[
      ch >= 0
        ? ch
        : channels.length
          ? 2 + (visible.slice(0, k).filter((s) => !channels.includes(s.name)).length % 2)
          : k
    ];
  };
  const axis =
    mode === 'ac'
      ? 'Hz'
      : mode === 'tran'
        ? 's'
        : ({ V: 'V', I: 'A', R: 'Ω' }[params.trim()[0]?.toUpperCase()] ?? '');
  const coords = useMemo(() => {
    const scale = mode === 'ac' ? Math.log10 : (v: number) => v;
    return x.map((v) => (scale(v) - scale(x[0])) / (scale(x[x.length - 1]) - scale(x[0]) || 1));
  }, [x, mode]);
  let low = Infinity,
    high = -Infinity;
  for (const s of visible)
    for (const v of s.y) {
      low = Math.min(low, v);
      high = Math.max(high, v);
    }
  const span = high - low || 1;
  return (
    <div className="space-y-3">
      {plot.warnings.map((w, i) => (
        <p key={i} className="text-amber-500">
          {w}
        </p>
      ))}
      {x.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <strong>
              {t('示波器', 'Scope')} · {x.length} {t('点', 'samples')}
            </strong>
            <span className="font-mono">
              {fmt(x[cursor])} {axis}
            </span>
          </div>
          {visible.length > 0 && (
            <div className="rounded-lg bg-slate-950 p-4 font-mono text-slate-300">
              <div>
                {fmt(high)} {visible[0].unit}
              </div>
              <svg
                className="my-2 h-60 w-full cursor-crosshair"
                viewBox="0 0 800 260"
                preserveAspectRatio="none"
                onPointerMove={(e) => {
                  const box = e.currentTarget.getBoundingClientRect();
                  const f = (e.clientX - box.left) / box.width;
                  let a = 0,
                    b = x.length - 1;
                  while (a < b) {
                    const mid = (a + b) >> 1;
                    if (coords[mid] < f) a = mid + 1;
                    else b = mid;
                  }
                  setCursor(a && f - coords[a - 1] < coords[a] - f ? a - 1 : a);
                }}
              >
                <defs>
                  <pattern id="scopeGrid" width="80" height="52" patternUnits="userSpaceOnUse">
                    <path d="M80 0H0V52" fill="none" stroke="#334155" />
                  </pattern>
                </defs>
                <rect width="800" height="260" fill="url(#scopeGrid)" />
                {visible.map((s, k) => (
                  <polyline
                    key={s.name}
                    fill="none"
                    stroke={color(k)}
                    strokeWidth="2"
                    points={s.y.map((v, i) => 800 * coords[i] + ',' + (5 + (250 * (high - v)) / span)).join(' ')}
                  />
                ))}
                <path d={'M' + 800 * coords[cursor] + ' 0v260'} stroke="white" strokeDasharray="4 4" />
              </svg>
              <div>
                {fmt(low)} {visible[0].unit}
              </div>
              <div className="flex justify-between">
                <span>
                  {fmt(x[0])} {axis}
                </span>
                <span>{mode === 'ac' ? 'log' : ''}</span>
                <span>
                  {fmt(x[x.length - 1])} {axis}
                </span>
              </div>
            </div>
          )}
          <input
            aria-label={t('测量游标', 'Cursor')}
            type="range"
            className="w-full"
            min={0}
            max={x.length - 1}
            value={cursor}
            onChange={(e) => setCursor(+e.target.value)}
          />
          <p>{t('点击信号切换测量，最多叠加四条同单位波形。', 'Select up to four traces with matching units.')}</p>
        </>
      )}
      <div className="grid grid-cols-2 gap-2">
        {traces.map((s) => {
          const k = visible.indexOf(s);
          return (
            <button
              key={s.name}
              type="button"
              disabled={!x.length}
              aria-pressed={k >= 0 && !!x.length}
              style={k >= 0 && x.length ? { borderColor: color(k) } : {}}
              className={field + ' flex flex-wrap justify-between gap-1 font-mono'}
              onClick={() =>
                setSelected(
                  k >= 0
                    ? selected.filter((n) => n !== s.name)
                    : visible[0]?.unit === s.unit
                      ? [...selected.slice(-3), s.name]
                      : [s.name],
                )
              }
            >
              <span>
                {channels.includes(s.name)
                  ? channels
                      .map((name, i) => (name === s.name ? 'CH' + (i + 1) : ''))
                      .filter(Boolean)
                      .join(' / ') + ' · '
                  : ''}
                {s.name}
              </span>
              <b>
                {fmt(s.y[x.length ? cursor : 0])} {s.unit}
              </b>
            </button>
          );
        })}
      </div>
    </div>
  );
}
