import { useEffect, useState } from 'react';
import { apiUrl } from '../lib/api.ts';
import { useI18n } from '../lib/i18n.tsx';

const key = 'ohmwatch.compactDock';
export function useDock() {
  const [explicit, setExplicit] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? null : saved === 'true';
    } catch { return null; }
  });
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 920);
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth <= 920);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const compact = explicit ?? narrow;
  function toggle() {
    setExplicit(!compact);
    try { localStorage.setItem(key, String(!compact)); } catch { /* Session only */ }
  }
  return { compact, toggle };
}

export function LiveWatch({ scanId, busy, refresh }: {
  scanId: string; busy: boolean; refresh: () => void;
}) {
  const { t } = useI18n();
  const [enabled, enable] = useState(false);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!enabled || busy) return;
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const response = await fetch(apiUrl('/api/live-watch'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scanId }), signal: controller.signal,
        });
        const { state } = await response.json();
        if (controller.signal.aborted) return;
        setMissing(!response.ok || state === 'missing');
        if (response.ok && state === 'changed') {
          refresh();
        }
      } catch {
        if (!controller.signal.aborted) setMissing(true);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 450);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [scanId, busy, enabled, refresh]);
  return <button className="dock-action" aria-pressed={enabled} onClick={() => enable(!enabled)}>
    {enabled && missing ? t('等候文件', 'Waiting for file') : t('保存自动复审', 'Live Watch')}
  </button>;
}
