import { useEffect, useRef, useState } from 'react';
import { apiUrl } from '../lib/api.ts';
import { exampleTitle } from '../lib/exampleDisplay.ts';
import { useI18n } from '../lib/i18n.tsx';
import type { ExampleItem } from '../types/workbench.ts';

function Schematic({ path, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { path: string }) {
  const { t } = useI18n();
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let url = '';
    // Cross-site <img> requests can omit Origin and cannot send the session header.
    void fetch(apiUrl('/api/image?path=' + encodeURIComponent(path)), { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error(String(response.status));
        return response.blob();
      })
      .then(blob => {
        if (!controller.signal.aborted) {
          url = URL.createObjectURL(blob);
          setSrc(url);
        }
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  if (failed) return <span role="alert">{t('原理图加载失败', 'Schematic unavailable')}</span>;
  return src ? <img {...props} src={src} onError={() => setFailed(true)} /> : <span aria-busy="true">…</span>;
}

export function TutorialPreview({ examples }: { examples: ExampleItem[] }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState('');
  const [zoom, setZoom] = useState(false);
  const drawings = examples
    .filter(ex => ex.schematicPath)
    .map(ex => ({
      path: ex.path,
      title: exampleTitle(ex, t),
      image: ex.schematicPath!,
    }));
  if (!drawings.length) return null;
  const active = drawings.find(item => item.path === selected);
  const heading = t('高清原理图 · 点击放大对照', 'Schematics · Click to enlarge and compare');
  return (
    <section className="space-y-2 text-xs text-[var(--text-secondary)]">
      <h3 className="font-semibold">{heading}</h3>
      <div className="grid grid-cols-2 gap-2">
        {drawings.map(item => (
          <button key={item.path} type="button" className="cursor-zoom-in space-y-1 rounded-lg border border-[var(--border-subtle)] p-2 hover:border-[var(--accent)]"
            onClick={() => { setSelected(item.path); setZoom(false); dialog.current?.showModal(); }}>
            <Schematic key={item.image} className="h-28 w-full object-contain" path={item.image} alt="" />
            {item.title}
          </button>
        ))}
      </div>
      <dialog ref={dialog} aria-label={heading} onClose={() => setSelected('')} className="m-auto w-[94vw] rounded-xl bg-[var(--bg-panel)] p-3 text-[var(--text-primary)] backdrop:bg-black/60">
        <div className="mb-2 flex flex-wrap items-center gap-3">
          {drawings.map(item => (
            <button key={item.path} type="button" aria-pressed={selected === item.path}
              className="rounded px-2 py-1 aria-pressed:bg-[var(--accent)] aria-pressed:text-white"
              onClick={() => setSelected(item.path)}>{item.title}</button>
          ))}
          <button type="button" className="ml-auto" onClick={() => setZoom(!zoom)}>
            {zoom ? t('适应窗口', 'Fit') : t('原始尺寸', 'Actual size')}
          </button>
          <button type="button" onClick={() => { dialog.current?.close(); setSelected(''); }}>{t('关闭', 'Close')}</button>
        </div>
        <div className="max-h-[78vh] overflow-auto">
          {active && <Schematic key={active.image} path={active.image} alt={active.title}
            className={zoom ? 'max-w-none cursor-zoom-out' : 'h-[78vh] w-full cursor-zoom-in object-contain'}
            onClick={() => setZoom(!zoom)} />}
        </div>
      </dialog>
    </section>
  );
}
