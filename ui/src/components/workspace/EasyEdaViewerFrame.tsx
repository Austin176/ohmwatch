import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Maximize2 } from 'lucide-react';
import { apiUrl } from '../../lib/api.ts';

interface BundleResponse {
  projectId: string;
  files: Array<{ name: string; dataBase64: string }>;
}

interface Props {
  projectPath: string;
  stageMode: 'schematic' | 'pcb';
  theme: 'light' | 'dark';
  locale?: 'zh' | 'en';
  highlightDesignators: string[];
  locateNonce?: number;
  onFallbackToCanvas?: () => void;
}

// Lightweight in-memory cache so switching between Schematic and PCB tabs doesn't re-fetch project bytes
const bundleCache = new Map<string, BundleResponse>();

export function EasyEdaViewerFrame({
  projectPath,
  stageMode,
  theme,
  locale = 'zh',
  highlightDesignators,
  locateNonce = 0,
  onFallbackToCanvas,
}: Props) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [viewerReady, setViewerReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [docCount, setDocCount] = useState<number | null>(null);
  const loadedKeyRef = useRef<string>('');
  const loadTimerRef = useRef<number | null>(null);

  const clearLoadTimer = () => {
    if (loadTimerRef.current !== null) {
      window.clearTimeout(loadTimerRef.current);
      loadTimerRef.current = null;
    }
  };

  const initialSrcRef = useRef(
    apiUrl(`/viewer/easyeda-viewer.html?theme=${theme}&lang=${locale}&logo=0&open=0`),
  );

  // Listen for viewer postMessage events
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const data = ev.data as { source?: string; event?: string; type?: string; count?: number; message?: string } | null;
      if (!data || data.source !== 'easyeda-viewer') return;
      const kind = data.event ?? data.type;
      if (kind === 'ready') {
        setViewerReady(true);
      } else if (kind === 'load-ok') {
        clearLoadTimer();
        setLoading(false);
        setErrorMsg(null);
        setDocCount(typeof data.count === 'number' ? data.count : 1);
      } else if (kind === 'error') {
        clearLoadTimer();
        setLoading(false);
        setErrorMsg(data.message || '官方预览器加载失败');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Sync theme live
  useEffect(() => {
    if (!viewerReady) return;
    iframeRef.current?.contentWindow?.postMessage(
      { source: 'easyeda-viewer', cmd: 'theme', theme },
      '*',
    );
  }, [theme, viewerReady]);

  // Sync language live
  useEffect(() => {
    if (!viewerReady) return;
    iframeRef.current?.contentWindow?.postMessage(
      { source: 'easyeda-viewer', cmd: 'lang', lang: locale },
      '*',
    );
  }, [locale, viewerReady]);

  // Load project bundle into viewer when projectPath or stageMode changes
  useEffect(() => {
    if (!viewerReady || !projectPath.trim()) return;
    const loadKey = `${projectPath}::${stageMode}`;
    if (loadedKeyRef.current === loadKey) return;

    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setDocCount(null);

    clearLoadTimer();
    loadTimerRef.current = window.setTimeout(() => {
      if (!cancelled) {
        setLoading(false);
        setErrorMsg('官方预览器响应超时，可点击右侧切换至本地拓扑画布查看');
      }
    }, 8000);

    void (async () => {
      try {
        let bundle = bundleCache.get(projectPath);
        if (!bundle) {
          const resp = await fetch(apiUrl(`/api/project-bundle?path=${encodeURIComponent(projectPath)}`));
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            throw new Error((err as { error?: string }).error || `HTTP ${resp.status}`);
          }
          bundle = (await resp.json()) as BundleResponse;
          if (bundleCache.size > 6) {
            const firstKey = bundleCache.keys().next().value;
            if (firstKey) bundleCache.delete(firstKey);
          }
          bundleCache.set(projectPath, bundle);
        }
        if (cancelled) return;
        if (!bundle.files || bundle.files.length === 0) {
          setLoading(false);
          setDocCount(0);
          return;
        }
        loadedKeyRef.current = loadKey;
        const docTypes =
          stageMode === 'pcb'
            ? ['PCB']
            : ['SCH_PAGE', 'SCH', 'SIMULATION_SCH'];

        iframeRef.current?.contentWindow?.postMessage(
          {
            source: 'easyeda-viewer',
            cmd: 'load',
            files: bundle.files,
            docTypes,
          },
          '*',
        );
      } catch (err) {
        if (!cancelled) {
          setLoading(false);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      clearLoadTimer();
    };
  }, [projectPath, stageMode, viewerReady]);

  // Highlight selected finding / located component designators inside viewer
  useEffect(() => {
    if (!viewerReady || loading) return;
    iframeRef.current?.contentWindow?.postMessage(
      {
        source: 'easyeda-viewer',
        cmd: 'select',
        designators: highlightDesignators,
      },
      '*',
    );
  }, [highlightDesignators, locateNonce, viewerReady, loading]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[var(--canvas-bg)]">
      <iframe
        ref={iframeRef}
        src={initialSrcRef.current}
        title={stageMode === 'pcb' ? 'EasyEDA Pro PCB Viewer' : 'EasyEDA Pro Schematic Viewer'}
        onLoad={() => {
          // Fallback in case ready postMessage fired before listener attached
          setTimeout(() => setViewerReady(true), 120);
        }}
        className="h-full w-full border-0"
      />

      {/* Quick Fit button floating bottom-left */}
      {viewerReady && !loading && !errorMsg && (
        <button
          type="button"
          onClick={() =>
            iframeRef.current?.contentWindow?.postMessage({ source: 'easyeda-viewer', cmd: 'fit' }, '*')
          }
          title="适应窗口"
          className="liquid-glass-pill absolute bottom-3 left-3 z-20 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)]"
        >
          <Maximize2 className="h-3.5 w-3.5 text-[var(--accent)]" />
          <span>适应窗口</span>
        </button>
      )}

      {/* Loading overlay */}
      {loading && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--bg-main)]/55 backdrop-blur-xs">
          <div className="liquid-glass-floating flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-medium text-[var(--text-primary)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            <span>正在加载官方离线预览器...</span>
          </div>
        </div>
      )}

      {/* Empty PCB / Error fallback banner */}
      {!loading && (errorMsg || docCount === 0) && (
        <div className="absolute inset-x-4 bottom-4 z-20 flex items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-panel)]/95 px-4 py-2.5 text-xs shadow-lg">
          <div className="flex items-center gap-2 text-[var(--text-secondary)]">
            <AlertCircle className="h-4 w-4 shrink-0 text-[var(--warn)]" />
            <span>
              {errorMsg
                ? `官方预览器提示：${errorMsg}`
                : stageMode === 'pcb'
                  ? '当前工程未包含可预览的 PCB 图纸。'
                  : '当前工程未包含可预览的原理图图纸。'}
            </span>
          </div>
          {onFallbackToCanvas && (
            <button
              type="button"
              onClick={onFallbackToCanvas}
              className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              切换至拓扑画布
            </button>
          )}
        </div>
      )}
    </div>
  );
}
