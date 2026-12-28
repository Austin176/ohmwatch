import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import { apiUrl } from '../../lib/api.ts';
import {
  ByteBoundedLruCache,
  estimateBundleBytes,
  isAllowedViewerMessageOrigin,
  MAX_VIEWER_BUNDLE_CACHE_BYTES,
  shouldClampFocusZoom,
} from '../../lib/workbenchMetrics.ts';

export interface ViewerDocumentItem {
  nodeId: string;
  title: string;
  docType: string;
}

export interface ViewerLayerItem {
  id: string;
  name: string;
  count: number;
  visible: boolean;
  group: string;
}

export interface ViewerMarkerItem {
  designator: string;
  severity: 'fail' | 'risk' | 'unknown';
  count: number;
  title: string;
  ruleId: string;
  reading?: string;
}

export type SchematicPaperTone = 'paper' | 'soft' | 'invert';

interface BundleResponse {
  projectId: string;
  files: Array<{ name: string; dataBase64: string }>;
}

interface Props {
  projectPath: string;
  sourceHash?: string;
  stageMode: 'schematic' | 'pcb';
  theme: 'light' | 'dark';
  locale?: 'zh' | 'en';
  highlightDesignators: string[];
  locateNonce?: number;
  markers?: ViewerMarkerItem[];
  showMarkers?: boolean;
  activeMarkerDesignator?: string | null;
  paperTone?: SchematicPaperTone;
  activeDocNodeId?: string | null;
  zoomCommand?: { kind: 'in' | 'out' | 'fit'; nonce: number } | null;
  layerToggleCmd?: { id: string; visible: boolean; nonce: number } | null;
  onDocumentsChange?: (docs: ViewerDocumentItem[], activeNodeId: string | null) => void;
  onLayersChange?: (layers: ViewerLayerItem[]) => void;
  onViewChange?: (info: { zoomPct: number; docNodeId: string | null; docKind: string | null }) => void;
  onCanvasSelectDesignator?: (designator: string | null, label?: string, programmatic?: boolean) => void;
  onMarkerClick?: (designator: string) => void;
  onFallbackToCanvas?: () => void;
}

const bundleCache = new ByteBoundedLruCache<BundleResponse>(MAX_VIEWER_BUNDLE_CACHE_BYTES);

function isDocForStage(doc: ViewerDocumentItem, stage: 'schematic' | 'pcb'): boolean {
  const dt = String(doc.docType || '').toUpperCase();
  if (stage === 'pcb') return dt === 'PCB' || dt === 'PANEL';
  return (
    dt === 'SCH_PAGE' ||
    dt === 'SCH' ||
    dt === 'SIMULATION_SCH' ||
    (!dt && /^(p\d+|sch|schematic)/i.test(String(doc.title || '').trim()))
  );
}

export function EasyEdaViewerFrame({
  projectPath,
  sourceHash,
  stageMode,
  theme,
  locale = 'zh',
  highlightDesignators,
  locateNonce = 0,
  markers = [],
  showMarkers = true,
  activeMarkerDesignator = null,
  paperTone = 'paper',
  activeDocNodeId = null,
  zoomCommand = null,
  layerToggleCmd = null,
  onDocumentsChange,
  onLayersChange,
  onViewChange,
  onCanvasSelectDesignator,
  onMarkerClick,
  onFallbackToCanvas,
}: Props) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [viewerReady, setViewerReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stageEmpty, setStageEmpty] = useState(false);

  const loadedProjectRef = useRef<string>('');
  const allDocsRef = useRef<ViewerDocumentItem[]>([]);
  const currentDocIdRef = useRef<string | null>(null);
  const stageModeRef = useRef<'schematic' | 'pcb'>(stageMode);
  const highlightDesignatorsRef = useRef<string[]>(highlightDesignators);
  const loadTimerRef = useRef<number | null>(null);
  const layerRetryTimerRef = useRef<number | null>(null);
  const docRetryTimersRef = useRef<number[]>([]);
  const autoFitTimersRef = useRef<number[]>([]);
  const focusClampTimerRef = useRef<number | null>(null);
  const pendingAutoFitRef = useRef(false);
  const awaitingFitMeasureRef = useRef(false);
  const fittedZoomPctRef = useRef(0);
  const pendingFocusClampRef = useRef(false);

  // Keep latest callbacks in refs to avoid re-subscribing message listeners
  const cbRef = useRef({
    onDocumentsChange,
    onLayersChange,
    onViewChange,
    onCanvasSelectDesignator,
    onMarkerClick,
  });
  cbRef.current = {
    onDocumentsChange,
    onLayersChange,
    onViewChange,
    onCanvasSelectDesignator,
    onMarkerClick,
  };
  stageModeRef.current = stageMode;
  highlightDesignatorsRef.current = highlightDesignators;

  const initialSrcRef = useRef(
    apiUrl(
      `/viewer/easyeda-viewer.html?chrome=canvas&theme=${theme}&lang=${locale}&logo=0&open=0&parentOrigin=${encodeURIComponent(window.location.origin)}`,
    ),
  );
  const viewerOriginRef = useRef(
    (() => {
      try {
        return new URL(initialSrcRef.current, window.location.origin).origin;
      } catch {
        return window.location.origin;
      }
    })(),
  );

  const postCmd = useCallback((cmd: string, payload: Record<string, unknown> = {}) => {
    const targetOrigin = viewerOriginRef.current;
    if (!targetOrigin || targetOrigin === 'null') return;
    iframeRef.current?.contentWindow?.postMessage(
      { source: 'easyeda-viewer', cmd, ...payload },
      targetOrigin,
    );
  }, []);

  const clearLoadTimer = () => {
    if (loadTimerRef.current !== null) {
      window.clearTimeout(loadTimerRef.current);
      loadTimerRef.current = null;
    }
  };

  const clearDocRetries = useCallback(() => {
    for (const id of docRetryTimersRef.current) window.clearTimeout(id);
    docRetryTimersRef.current = [];
  }, []);

  const clearAutoFitTimers = useCallback(() => {
    for (const id of autoFitTimersRef.current) window.clearTimeout(id);
    autoFitTimersRef.current = [];
  }, []);

  const clearFocusClampTimer = useCallback(() => {
    if (focusClampTimerRef.current !== null) {
      window.clearTimeout(focusClampTimerRef.current);
      focusClampTimerRef.current = null;
    }
  }, []);

  // One-shot fit after a new board/stage/sheet opens; never overrides subsequent manual zoom/pan.
  const scheduleAutoFit = useCallback(() => {
    clearAutoFitTimers();
    pendingAutoFitRef.current = true;
    awaitingFitMeasureRef.current = true;
    const runFit = () => {
      if (!pendingAutoFitRef.current) return;
      if (highlightDesignatorsRef.current.length > 0) {
        pendingAutoFitRef.current = false;
        return;
      }
      postCmd(stageModeRef.current === 'schematic' ? 'fitReadableSchematic' : 'fit');
    };
    const t1 = window.setTimeout(runFit, 60);
    const t2 = window.setTimeout(() => {
      runFit();
      pendingAutoFitRef.current = false;
    }, 240);
    autoFitTimersRef.current = [t1, t2];
  }, [clearAutoFitTimers, postCmd]);

  const scheduleDocQuery = useCallback(() => {
    clearDocRetries();
    postCmd('documents');
    for (const delay of [260, 650, 1200, 2200]) {
      const id = window.setTimeout(() => {
        if (allDocsRef.current.length === 0) postCmd('documents');
      }, delay);
      docRetryTimersRef.current.push(id);
    }
  }, [clearDocRetries, postCmd]);

  const scheduleLayerQuery = useCallback(() => {
    if (layerRetryTimerRef.current !== null) {
      window.clearTimeout(layerRetryTimerRef.current);
    }
    postCmd('layers');
    layerRetryTimerRef.current = window.setTimeout(() => {
      postCmd('layers');
      layerRetryTimerRef.current = null;
    }, 240);
  }, [postCmd]);

  const syncStageDocs = useCallback(
    (docs: ViewerDocumentItem[], stage: 'schematic' | 'pcb') => {
      const stageDocs = docs.filter((d) => isDocForStage(d, stage));
      if (stageDocs.length === 0) {
        setStageEmpty(true);
        cbRef.current.onDocumentsChange?.([], null);
        if (stage === 'pcb') cbRef.current.onLayersChange?.([]);
        return;
      }
      setStageEmpty(false);
      const current = stageDocs.find((d) => d.nodeId === currentDocIdRef.current);
      const target = current ?? stageDocs[0];
      cbRef.current.onDocumentsChange?.(stageDocs, target.nodeId);
      if (!current) {
        currentDocIdRef.current = target.nodeId;
        pendingAutoFitRef.current = true;
        fittedZoomPctRef.current = 0;
        postCmd('open', { nodeId: target.nodeId });
      } else if (pendingAutoFitRef.current && autoFitTimersRef.current.length === 0) {
        scheduleAutoFit();
      }
      if (stage === 'pcb') {
        scheduleLayerQuery();
      }
    },
    [postCmd, scheduleAutoFit, scheduleLayerQuery],
  );

  // Listen for viewer postMessage events
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      if (!isAllowedViewerMessageOrigin(ev.origin, viewerOriginRef.current)) return;
      const data = ev.data as {
        source?: string;
        event?: string;
        type?: string;
        message?: string;
        documents?: ViewerDocumentItem[];
        layers?: ViewerLayerItem[];
        zoomPct?: number;
        nodeId?: string | null;
        docNodeId?: string | null;
        docKind?: string | null;
        designator?: string | null;
        label?: string;
        programmatic?: boolean;
      } | null;
      if (!data || data.source !== 'easyeda-viewer') return;
      const kind = data.event ?? data.type;
      if (kind === 'ready') {
        setViewerReady(true);
      } else if (kind === 'load-ok') {
        clearLoadTimer();
        setLoading(false);
        setErrorMsg(null);
        setStageEmpty(false);
        scheduleDocQuery();
      } else if (kind === 'documents-result') {
        const docs = Array.isArray(data.documents) ? data.documents : [];
        if (docs.length > 0) {
          clearDocRetries();
          allDocsRef.current = docs;
          syncStageDocs(docs, stageModeRef.current);
        }
      } else if (kind === 'open-result') {
        const openedId = data.docNodeId ?? data.nodeId ?? null;
        if (openedId) currentDocIdRef.current = openedId;
        if (pendingAutoFitRef.current && highlightDesignatorsRef.current.length === 0) {
          scheduleAutoFit();
        }
        if (stageModeRef.current === 'pcb') {
          window.setTimeout(() => postCmd('layers'), 180);
        }
      } else if (kind === 'layers-result' || kind === 'set-layer-result') {
        cbRef.current.onLayersChange?.(Array.isArray(data.layers) ? data.layers : []);
      } else if (kind === 'view-change') {
        if (data.docNodeId) currentDocIdRef.current = data.docNodeId;
        const zoomPct = typeof data.zoomPct === 'number' ? data.zoomPct : 100;
        if (awaitingFitMeasureRef.current) {
          fittedZoomPctRef.current = zoomPct;
          if (!pendingAutoFitRef.current) {
            awaitingFitMeasureRef.current = false;
          }
        } else if (pendingFocusClampRef.current && shouldClampFocusZoom(zoomPct, fittedZoomPctRef.current)) {
          pendingFocusClampRef.current = false;
          clearFocusClampTimer();
          postCmd('fit');
        }
        cbRef.current.onViewChange?.({
          zoomPct,
          docNodeId: data.docNodeId ?? null,
          docKind: data.docKind ?? null,
        });
      } else if (kind === 'canvas-select') {
        cbRef.current.onCanvasSelectDesignator?.(data.designator ?? null, data.label, data.programmatic === true);
      } else if (kind === 'marker-click') {
        if (typeof data.designator === 'string' && data.designator) {
          cbRef.current.onMarkerClick?.(data.designator);
        }
      } else if (kind === 'error') {
        clearLoadTimer();
        setLoading(false);
        setErrorMsg(data.message || (locale === 'en' ? 'Viewer failed to load' : '矢量预览器加载失败'));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [locale, postCmd, syncStageDocs, scheduleDocQuery, clearDocRetries, scheduleAutoFit, clearFocusClampTimer]);

  // Sync theme live
  useEffect(() => {
    if (!viewerReady) return;
    postCmd('theme', { theme });
  }, [theme, viewerReady, postCmd]);

  // Sync language live
  useEffect(() => {
    if (!viewerReady) return;
    postCmd('lang', { lang: locale });
  }, [locale, viewerReady, postCmd]);

  const projectLoadKey = sourceHash ? `${projectPath}#${sourceHash}` : projectPath;

  // Load project bundle ONCE per projectPath + sourceHash (keep-alive across SCH <-> PCB switches)
  useEffect(() => {
    if (!viewerReady || !projectPath.trim()) return;
    if (loadedProjectRef.current === projectLoadKey) return;

    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setStageEmpty(false);
    allDocsRef.current = [];
    currentDocIdRef.current = null;
    fittedZoomPctRef.current = 0;
    pendingAutoFitRef.current = true;
    awaitingFitMeasureRef.current = true;
    pendingFocusClampRef.current = false;
    clearAutoFitTimers();
    clearFocusClampTimer();
    postCmd('select', { designators: [] });

    clearLoadTimer();
    loadTimerRef.current = window.setTimeout(() => {
      if (!cancelled) {
        setLoading(false);
        setErrorMsg(
          locale === 'en'
            ? 'Viewer timed out. You can switch to the fallback topology view.'
            : '预览器响应超时，可临时切换至备用拓扑画布查看',
        );
      }
    }, 10000);

    void (async () => {
      try {
        const cacheKey = projectLoadKey;
        let bundle = bundleCache.get(cacheKey);
        if (!bundle) {
          const resp = await fetch(apiUrl(`/api/project-bundle?path=${encodeURIComponent(projectPath)}`));
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            throw new Error((err as { error?: string }).error || `HTTP ${resp.status}`);
          }
          bundle = (await resp.json()) as BundleResponse;
          bundleCache.set(cacheKey, bundle, estimateBundleBytes(bundle.files ?? []));
        }
        if (cancelled) return;
        if (!bundle.files || bundle.files.length === 0) {
          clearLoadTimer();
          setLoading(false);
          setStageEmpty(true);
          return;
        }
        loadedProjectRef.current = projectLoadKey;
        postCmd('load', {
          files: bundle.files,
          docTypes: ['SCH_PAGE', 'SCH', 'SIMULATION_SCH', 'PCB'],
        });
      } catch (err) {
        if (!cancelled) {
          clearLoadTimer();
          setLoading(false);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      clearLoadTimer();
    };
  }, [projectPath, projectLoadKey, viewerReady, locale, postCmd, clearAutoFitTimers, clearFocusClampTimer]);

  // Instant zero-reload switch between SCH and PCB once project bundle is loaded
  useEffect(() => {
    if (!viewerReady || loading || loadedProjectRef.current !== projectLoadKey) return;
    if (allDocsRef.current.length === 0) return;
    syncStageDocs(allDocsRef.current, stageMode);
  }, [stageMode, viewerReady, loading, projectLoadKey, syncStageDocs]);

  // Open specific sheet tab when requested by parent
  useEffect(() => {
    if (!viewerReady || loading || !activeDocNodeId) return;
    if (activeDocNodeId === currentDocIdRef.current) return;
    currentDocIdRef.current = activeDocNodeId;
    pendingAutoFitRef.current = true;
    fittedZoomPctRef.current = 0;
    postCmd('open', { nodeId: activeDocNodeId });
  }, [activeDocNodeId, viewerReady, loading, postCmd]);

  // Smart Zoom-to-Focus selected finding / designator
  useEffect(() => {
    if (!viewerReady || loading || stageEmpty) return;
    if (highlightDesignators.length > 0) {
      pendingAutoFitRef.current = false;
      clearAutoFitTimers();
      pendingFocusClampRef.current = true;
      clearFocusClampTimer();
      focusClampTimerRef.current = window.setTimeout(() => {
        pendingFocusClampRef.current = false;
        focusClampTimerRef.current = null;
      }, 900);
      postCmd('focus', { designators: highlightDesignators });
    } else {
      pendingFocusClampRef.current = false;
      clearFocusClampTimer();
      postCmd('select', { designators: [] });
    }
  }, [highlightDesignators, locateNonce, viewerReady, loading, stageEmpty, postCmd, clearAutoFitTimers, clearFocusClampTimer]);

  // Push fault markers overlay to viewer bridge
  useEffect(() => {
    if (!viewerReady || loading || stageEmpty) return;
    postCmd('markers', {
      markers,
      visible: showMarkers,
      activeDesignator: activeMarkerDesignator ?? '',
    });
  }, [markers, showMarkers, activeMarkerDesignator, stageMode, viewerReady, loading, stageEmpty, postCmd]);

  // External Zoom / Fit commands from 28px bottom CAD status bar
  useEffect(() => {
    if (!viewerReady || !zoomCommand) return;
    pendingAutoFitRef.current = false;
    pendingFocusClampRef.current = false;
    clearAutoFitTimers();
    clearFocusClampTimer();
    if (zoomCommand.kind === 'in') postCmd('zoomIn');
    else if (zoomCommand.kind === 'out') postCmd('zoomOut');
    else {
      awaitingFitMeasureRef.current = true;
      postCmd('fit');
    }
  }, [zoomCommand, viewerReady, postCmd, clearAutoFitTimers, clearFocusClampTimer]);

  // External PCB layer visibility toggles
  useEffect(() => {
    if (!viewerReady || !layerToggleCmd) return;
    postCmd('setLayer', { id: layerToggleCmd.id, visible: layerToggleCmd.visible });
  }, [layerToggleCmd, viewerReady, postCmd]);

  useEffect(() => {
    return () => {
      clearLoadTimer();
      clearDocRetries();
      clearAutoFitTimers();
      clearFocusClampTimer();
      if (layerRetryTimerRef.current !== null) window.clearTimeout(layerRetryTimerRef.current);
    };
  }, [clearDocRetries, clearAutoFitTimers, clearFocusClampTimer]);

  const iframeFilter =
    stageMode === 'schematic' && theme === 'dark'
      ? paperTone === 'soft'
        ? 'brightness(0.88) contrast(0.95) sepia(0.06)'
        : paperTone === 'invert'
          ? 'invert(0.91) hue-rotate(180deg) brightness(0.96) contrast(0.96)'
          : undefined
      : undefined;

  return (
    <div className="relative h-full w-full overflow-hidden bg-[var(--canvas-bg)]">
      <iframe
        ref={iframeRef}
        src={initialSrcRef.current}
        title={stageMode === 'pcb' ? 'EasyEDA Pro PCB Viewer' : 'EasyEDA Pro Schematic Viewer'}
        onLoad={() => {
          setTimeout(() => setViewerReady(true), 120);
        }}
        style={iframeFilter ? { filter: iframeFilter, transition: 'filter 180ms ease' } : { transition: 'filter 180ms ease' }}
        className="h-full w-full border-0"
      />

      {loading && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--bg-main)]/65">
          <div className="flex items-center gap-2 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] shadow-md">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            <span>{locale === 'en' ? 'Loading vector canvas...' : '正在加载工程矢量画布...'}</span>
          </div>
        </div>
      )}

      {!loading && (errorMsg || stageEmpty) && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[var(--bg-main)]/95 p-6 text-center">
          <AlertCircle className="mb-2.5 h-7 w-7 text-[var(--warn)]" />
          <div className="text-[13px] font-medium text-[var(--text-primary)]">
            {errorMsg
              ? errorMsg
              : stageMode === 'pcb'
                ? locale === 'en'
                  ? 'No previewable PCB document found in this project.'
                  : '当前工程未包含可预览的 PCB 图纸'
                : locale === 'en'
                  ? 'No previewable schematic sheet found in this project.'
                  : '当前工程未包含可预览的原理图图纸'}
          </div>
          {onFallbackToCanvas && (
            <button
              type="button"
              onClick={onFallbackToCanvas}
              className="mt-3 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              {locale === 'en' ? 'Switch to fallback topology view' : '切换至备用拓扑画布'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
