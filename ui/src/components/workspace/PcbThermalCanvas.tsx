import { useCallback, useMemo, useRef, useState } from 'react';
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type {
  PcbVectorPath,
  PowerOnPcbGeometry,
  PowerOnPhaseIndex,
  PowerOnSimulationModel,
} from '../../types/workbench.ts';
import {
  tempToAutoSpanIronbowHex,
  tempToAutoSpanIronbowRgba,
  tempToIronbowHex,
} from './powerOnThermalMath.ts';
import type { PowerOnSelection } from './PowerTreeCanvas.tsx';

interface Props {
  model: PowerOnSimulationModel;
  activePhase: PowerOnPhaseIndex;
  blueprintMode: boolean;
  locale: 'zh' | 'en';
  selection: PowerOnSelection;
  onSelect: (sel: PowerOnSelection) => void;
  onSwitchToTopology?: () => void;
}

const MIL_TO_MM = 0.0254;
type PcbCompItem = PowerOnPcbGeometry['components'][number];
type LayerFilter = 'all' | 'top' | 'bot';

function renderVectorShape(
  p: PcbVectorPath,
  toScreenY: (y: number) => number,
  props: React.SVGProps<SVGElement>,
  key: string,
) {
  if (p.kind === 'rect') {
    const sy = toScreenY(p.yMil + p.heightMil);
    return (
      <rect
        key={key}
        x={p.xMil}
        y={sy}
        width={p.widthMil}
        height={p.heightMil}
        rx={p.cornerRadiusMil ?? 0}
        ry={p.cornerRadiusMil ?? 0}
        {...(props as React.SVGProps<SVGRectElement>)}
      />
    );
  }
  if (p.kind === 'circle') {
    return (
      <circle
        key={key}
        cx={p.cxMil}
        cy={toScreenY(p.cyMil)}
        r={p.radiusMil}
        {...(props as React.SVGProps<SVGCircleElement>)}
      />
    );
  }
  const d = p.points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.xMil.toFixed(1)} ${toScreenY(pt.yMil).toFixed(1)}`)
    .join(' ');
  return (
    <path
      key={key}
      d={p.closed ? `${d} Z` : d}
      {...(props as React.SVGProps<SVGPathElement>)}
    />
  );
}

function renderFallbackPackage(
  c: PcbCompItem,
  isSel: boolean,
  blueprintMode: boolean,
  textMain: string,
) {
  const fp = (c.footprint ?? '').toUpperCase();
  const isFault = c.severity === 'critical' || c.severity === 'high' || c.severity === 'medium';
  const stroke = isSel
    ? '#5B8CFF'
    : c.severity === 'critical'
      ? '#FF4D4F'
      : c.severity === 'high'
        ? '#FA8C16'
        : c.severity === 'medium'
          ? '#EAB308'
          : blueprintMode
            ? '#475569'
            : '#3D506B';
  const bodyFill = blueprintMode ? '#1E293B' : '#131C2B';
  const sw = isSel ? 12 : isFault ? 9 : 4.5;
  const w = /LQFP|QFP/.test(fp) ? 280 : /SOP|SOIC/.test(fp) ? 260 : /SOT[-_]?223/.test(fp) ? 240 : /USB|TYPE/.test(fp) ? 260 : 78;
  const h = /LQFP|QFP/.test(fp) ? 280 : /SOP|SOIC/.test(fp) ? 155 : /SOT[-_]?223/.test(fp) ? 130 : /USB|TYPE/.test(fp) ? 320 : 42;
  return (
    <g>
      <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={8} fill={bodyFill} stroke={stroke} strokeWidth={sw} />
      <text textAnchor="middle" dominantBaseline="central" fontSize={Math.max(24, Math.min(48, Math.min(w, h) * 0.36))} fontFamily="ui-monospace, monospace" fontWeight={700} fill={isFault ? '#FFD6D6' : textMain}>
        {c.designator}
      </text>
    </g>
  );
}

export function PcbThermalCanvas({
  model,
  activePhase,
  blueprintMode,
  locale,
  selection,
  onSelect,
  onSwitchToTopology,
}: Props) {
  const t = (zh: string, en: string) => (locale === 'zh' ? zh : en);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [layerFilter, setLayerFilter] = useState<LayerFilter>('all');
  const [hoverInfo, setHoverInfo] = useState<{
    designator: string;
    partNumber: string;
    footprint?: string;
    xMm: number;
    yMm: number;
    tjC: number | null;
    powerW: number | null;
  } | null>(null);
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const pcb = model.pcbGeometry;
  const isExact = Boolean(pcb && pcb.geometrySource === 'epcb2_exact' && pcb.pads && pcb.pads.length > 0);

  const geometry = useMemo(() => {
    if (!pcb) return null;
    const { minX, minY, maxX, maxY } = pcb.outlineMil;
    const bw = maxX - minX;
    const bh = maxY - minY;
    const padX = Math.max(130, bw * 0.09);
    const padTop = Math.max(260, bh * 0.24);
    const padBottom = Math.max(130, bh * 0.12);
    const padRight = Math.max(250, bw * 0.15);
    return {
      minX,
      minY,
      maxX,
      maxY,
      boardW: bw,
      boardH: bh,
      vbX: minX - padX,
      vbY: minY - padTop,
      vbW: bw + padX + padRight,
      vbH: bh + padTop + padBottom,
    };
  }, [pcb]);

  const hotComponents = useMemo(() => {
    if (!pcb) return [];
    return pcb.components
      .filter((c) => c.tjC !== null && c.tjC >= model.conditions.ambientTempC + 2)
      .sort((a, b) => (b.tjC ?? 0) - (a.tjC ?? 0));
  }, [pcb, model.conditions.ambientTempC]);

  const peakComp = hotComponents[0] ?? null;

  const scaleMinC = Math.round(model.conditions.ambientTempC);
  const scaleMaxC = useMemo(() => {
    const peak = peakComp?.tjC ?? scaleMinC + 30;
    return Math.max(scaleMinC + 35, Math.ceil((peak + 10) / 10) * 10);
  }, [peakComp, scaleMinC]);

  const faultNetsActive = useMemo(() => {
    const s = new Set<string>();
    for (const ev of model.events) {
      if (ev.phase <= activePhase) {
        for (const n of ev.nets) s.add(n.trim());
      }
    }
    return s;
  }, [model.events, activePhase]);

  const selectedDes = useMemo(() => {
    if (!selection) return null;
    if (selection.kind === 'node') return selection.id.replace(/^comp:/, '');
    return null;
  }, [selection]);

  // Compute component pad bounding boxes for accurate silkscreen hitboxes & fault halos
  const compBoundsByDes = useMemo(() => {
    const map = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
    if (!pcb?.pads) return map;
    for (const pad of pcb.pads) {
      if (!pad.designator) continue;
      const hw = pad.widthMil / 2;
      const hh = pad.heightMil / 2;
      const cur = map.get(pad.designator) ?? {
        minX: pad.xMil - hw,
        minY: pad.yMil - hh,
        maxX: pad.xMil + hw,
        maxY: pad.yMil + hh,
      };
      if (pad.xMil - hw < cur.minX) cur.minX = pad.xMil - hw;
      if (pad.xMil + hw > cur.maxX) cur.maxX = pad.xMil + hw;
      if (pad.yMil - hh < cur.minY) cur.minY = pad.yMil - hh;
      if (pad.yMil + hh > cur.maxY) cur.maxY = pad.yMil + hh;
      map.set(pad.designator, cur);
    }
    return map;
  }, [pcb?.pads]);

  const handleReset = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    setZoom((z) => Math.max(0.5, Math.min(4.5, Number((z * factor).toFixed(2)))));
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if ((e.target as HTMLElement).closest('[data-pcb-interactive="true"]')) return;
      dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    },
    [pan.x, pan.y],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragRef.current) return;
    setPan({
      x: dragRef.current.px + (e.clientX - dragRef.current.x),
      y: dragRef.current.py + (e.clientY - dragRef.current.y),
    });
  }, []);

  const handlePointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  if (!pcb || !geometry) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center p-6 text-center"
        style={{ backgroundColor: blueprintMode ? '#F8FAFC' : '#0B0F18' }}
      >
        <div
          className="max-w-sm rounded-lg border p-5"
          style={{
            backgroundColor: blueprintMode ? '#FFFFFF' : '#121926',
            borderColor: blueprintMode ? '#CBD5E1' : '#263349',
          }}
        >
          <p className="font-mono text-[11px] font-semibold uppercase tracking-wide text-[var(--warn)]">
            {t('PCB 热成像视图不可用', 'PCB THERMAL VIEW UNAVAILABLE')}
          </p>
          <p className="mt-2 text-[12px] leading-relaxed" style={{ color: blueprintMode ? '#475569' : '#96A2B2' }}>
            {model.boardSummary.pcbUnavailableReason ??
              t('当前工程未包含 PCB 几何坐标数据，已诚实降级。', 'No PCB geometry is available in this snapshot.')}
          </p>
          {onSwitchToTopology && (
            <button
              type="button"
              onClick={onSwitchToTopology}
              className="mt-3 rounded bg-[var(--accent)] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              {t('切回电源树拓扑图', 'Switch to Power Tree')}
            </button>
          )}
        </div>
      </div>
    );
  }

  const thermalAlpha = activePhase === 3 ? 0.86 : activePhase === 2 ? 0.38 : activePhase === 1 ? 0.16 : 0;
  const bgColor = blueprintMode ? '#F8FAFC' : '#0B0F18';
  const boardFill = blueprintMode ? '#DDE7E0' : '#0A1C18';
  const boardStroke = blueprintMode ? '#334155' : '#2A6252';
  const textMain = blueprintMode ? '#0F172A' : '#EEF2F9';
  const textMuted = blueprintMode ? '#64748B' : '#8B98AE';
  const calloutAccent = blueprintMode ? '#B45309' : '#FBB61A';

  const toScreenY = (y: number) => geometry.minY + geometry.maxY - y;
  const mmW = (geometry.boardW * MIL_TO_MM).toFixed(1);
  const mmH = (geometry.boardH * MIL_TO_MM).toFixed(1);

  const layerMatches = (layer: number) => {
    if (layerFilter === 'all') return true;
    if (layerFilter === 'top') return layer === 1 || layer === 3 || layer === 12 || layer === 13 || layer === 48;
    return layer === 2 || layer === 4 || layer === 12 || layer === 13 || layer === 48;
  };

  const outlineShapes: PcbVectorPath[] =
    pcb.outlinePaths && pcb.outlinePaths.length > 0
      ? pcb.outlinePaths
      : [{ kind: 'rect', xMil: geometry.minX, yMil: geometry.minY, widthMil: geometry.boardW, heightMil: geometry.boardH, cornerRadiusMil: Math.min(geometry.boardW, geometry.boardH) * 0.03 }];

  return (
    <div
      className="relative h-full w-full overflow-hidden select-none"
      style={{ backgroundColor: bgColor }}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onDoubleClick={handleReset}
      onClick={() => onSelect(null)}
    >
      {/* Top-left subtle watermark */}
      <div
        className="pointer-events-none absolute top-2.5 left-3 z-10 flex items-center gap-2 font-mono text-[10px] font-semibold uppercase tracking-wider"
        style={{ color: textMuted, opacity: 0.85 }}
      >
        <span>{isExact ? t('PCB 真几何热成像', 'PCB EXACT THERMAL') : t('PCB 红外热成像', 'PCB THERMAL')}</span>
        <span className="opacity-50">·</span>
        <span>{`${mmW} × ${mmH} mm`}</span>
        {isExact && pcb.pads && (
          <>
            <span className="opacity-50">·</span>
            <span>{`${pcb.pads.length} PADS`}</span>
          </>
        )}
      </div>

      {/* Top-right layer filter pill (for double-sided boards) */}
      {pcb.hasBottomComponents && (
        <div
          data-pcb-interactive="true"
          className="absolute top-2 right-14 z-10 flex items-center gap-0.5 rounded-md border p-0.5 font-mono text-[9.5px]"
          style={{
            background: blueprintMode ? 'rgba(255,255,255,0.9)' : 'rgba(13,18,30,0.88)',
            borderColor: blueprintMode ? '#CBD5E1' : '#263349',
          }}
        >
          {([
            { id: 'all' as LayerFilter, label: t('全层', 'ALL') },
            { id: 'top' as LayerFilter, label: t('顶层', 'TOP') },
            { id: 'bot' as LayerFilter, label: t('底层', 'BOT') },
          ]).map((lf) => (
            <button
              key={lf.id}
              type="button"
              onClick={() => setLayerFilter(lf.id)}
              className={`rounded px-1.5 py-0.5 font-semibold ${
                layerFilter === lf.id
                  ? 'bg-[var(--accent)] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {lf.label}
            </button>
          ))}
        </div>
      )}

      {/* Hover probe HUD */}
      {hoverInfo && (
        <div
          className="pointer-events-none absolute top-8 left-3 z-10 rounded-md border px-2.5 py-1.5 font-mono text-[10px] leading-snug shadow-md"
          style={{
            background: blueprintMode ? 'rgba(255,255,255,0.96)' : 'rgba(13,18,30,0.94)',
            borderColor: blueprintMode ? '#CBD5E1' : '#2A3952',
            color: textMain,
          }}
        >
          <div className="font-bold">
            {hoverInfo.designator}{' '}
            <span className="font-normal opacity-75">{hoverInfo.partNumber}</span>
          </div>
          <div style={{ color: textMuted }}>
            {`${hoverInfo.footprint ? `${hoverInfo.footprint} · ` : ''}X ${hoverInfo.xMm.toFixed(1)} · Y ${hoverInfo.yMm.toFixed(1)} mm`}
          </div>
          {hoverInfo.tjC !== null && (
            <div style={{ color: tempToIronbowHex(Math.max(60, hoverInfo.tjC)) }} className="font-semibold">
              {`Tj ≈ ${hoverInfo.tjC.toFixed(1)}°C · P ≈ ${hoverInfo.powerW?.toFixed(2) ?? '?'}W`}
            </div>
          )}
        </div>
      )}

      {/* Right-edge calibrated AUTO FLIR Ironbow scalebar */}
      <div
        className="pointer-events-none absolute top-8 right-3 bottom-12 z-10 flex flex-col items-center gap-1 rounded-md border px-1.5 py-2"
        style={{
          background: blueprintMode ? 'rgba(255,255,255,0.9)' : 'rgba(11,15,24,0.88)',
          borderColor: blueprintMode ? '#CBD5E1' : '#223044',
        }}
      >
        <span className="font-mono text-[8px] font-bold tracking-wider" style={{ color: textMuted }}>
          AUTO
        </span>
        <span className="font-mono text-[9px] font-bold" style={{ color: calloutAccent }}>
          {`${scaleMaxC}°C`}
        </span>
        <div
          className="w-2.5 flex-1 rounded-sm"
          style={{
            background:
              'linear-gradient(to top, #080B20 0%, #2B1055 18%, #781C6D 36%, #BC3754 55%, #ED6925 72%, #FBB61A 86%, #FCFFA4 100%)',
          }}
        />
        <span className="font-mono text-[9px]" style={{ color: textMuted }}>
          {`${scaleMinC}°C`}
        </span>
      </div>

      {/* Compact bottom-right zoom controls (avoids floating center What-If dock) */}
      <div
        data-pcb-interactive="true"
        className="absolute right-14 bottom-3 z-10 flex items-center gap-0.5 rounded-md border p-0.5"
        style={{
          background: blueprintMode ? 'rgba(255,255,255,0.92)' : 'rgba(18,25,38,0.88)',
          borderColor: blueprintMode ? '#CBD5E1' : '#263349',
        }}
      >
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.5, Number((z * 0.85).toFixed(2))))}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[34px] text-center font-mono text-[9.5px]" style={{ color: textMuted }}>
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(4.5, Number((z * 1.18).toFixed(2))))}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={handleReset}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          {zoom === 1 && pan.x === 0 && pan.y === 0 ? <Maximize2 className="h-3 w-3" /> : <RotateCcw className="h-3 w-3" />}
        </button>
      </div>

      {/* Main SVG: True EasyEDA Pro Geometry + Auto-Span FLIR Heatmap */}
      <svg
        viewBox={`${geometry.vbX} ${geometry.vbY} ${geometry.vbW} ${geometry.vbH}`}
        className="h-full w-full cursor-grab active:cursor-grabbing"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          {hotComponents.map((c) => {
            const tj = c.tjC ?? scaleMinC;
            const id = `flir-${c.designator.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            return (
              <radialGradient key={id} id={id}>
                <stop offset="0%" stopColor={tempToAutoSpanIronbowRgba(tj, scaleMinC, scaleMaxC, thermalAlpha)} />
                <stop offset="32%" stopColor={tempToAutoSpanIronbowRgba(scaleMinC + (tj - scaleMinC) * 0.68, scaleMinC, scaleMaxC, thermalAlpha * 0.72)} />
                <stop offset="68%" stopColor={tempToAutoSpanIronbowRgba(scaleMinC + (tj - scaleMinC) * 0.3, scaleMinC, scaleMaxC, thermalAlpha * 0.28)} />
                <stop offset="100%" stopColor={tempToAutoSpanIronbowRgba(scaleMinC, scaleMinC, scaleMaxC, 0)} />
              </radialGradient>
            );
          })}
          <clipPath id="pcb-exact-outline-clip">
            {outlineShapes.map((sh, i) =>
              renderVectorShape(sh, toScreenY, {}, `clip-${i}`),
            )}
          </clipPath>
        </defs>

        <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
          {/* 1. True Board Outline Substrate (supports rounded rect, circle, arbitrary polygon/arc) */}
          {outlineShapes.map((sh, i) =>
            renderVectorShape(
              sh,
              toScreenY,
              {
                fill: boardFill,
                stroke: boardStroke,
                strokeWidth: Math.max(6, Math.min(12, Math.max(geometry.boardW, geometry.boardH) * 0.004)),
              },
              `outline-${i}`,
            ),
          )}

          {/* 2. Real Copper Traces (layer-tinted) */}
          {pcb.traces
            .filter((tr) => tr.kind === 'signal' && layerMatches(tr.layer))
            .map((tr, i) => (
              <line
                key={`sig-${i}`}
                x1={tr.x1Mil}
                y1={toScreenY(tr.y1Mil)}
                x2={tr.x2Mil}
                y2={toScreenY(tr.y2Mil)}
                stroke={
                  tr.layer === 2
                    ? blueprintMode
                      ? 'rgba(37,99,235,0.28)'
                      : 'rgba(96,165,250,0.22)'
                    : blueprintMode
                      ? 'rgba(15,118,110,0.28)'
                      : 'rgba(52,211,153,0.2)'
                }
                strokeWidth={Math.max(4, Math.min(18, tr.widthMil))}
                strokeLinecap="round"
              />
            ))}
          {pcb.traces
            .filter((tr) => tr.kind === 'power' && layerMatches(tr.layer))
            .map((tr, i) => (
              <line
                key={`pwr-${i}`}
                x1={tr.x1Mil}
                y1={toScreenY(tr.y1Mil)}
                x2={tr.x2Mil}
                y2={toScreenY(tr.y2Mil)}
                stroke={activePhase >= 0 ? (blueprintMode ? '#0F766E' : '#2DD4BF') : 'rgba(100,116,139,0.22)'}
                strokeWidth={Math.max(6, Math.min(22, tr.widthMil * 1.1))}
                strokeOpacity={activePhase >= 1 ? 0.78 : 0.42}
                strokeLinecap="round"
              />
            ))}
          {pcb.traces
            .filter((tr) => tr.kind === 'fault' && layerMatches(tr.layer))
            .map((tr, i) => {
              const hot = faultNetsActive.has(tr.net.trim());
              return (
                <line
                  key={`flt-${i}`}
                  x1={tr.x1Mil}
                  y1={toScreenY(tr.y1Mil)}
                  x2={tr.x2Mil}
                  y2={toScreenY(tr.y2Mil)}
                  stroke={hot ? '#FF4D4F' : 'rgba(148,163,184,0.24)'}
                  strokeWidth={Math.max(hot ? 10 : 6, Math.min(24, tr.widthMil * 1.25))}
                  strokeLinecap="round"
                  className={hot ? 'ohm-fault-pulse' : undefined}
                />
              );
            })}

          {/* 3. Real Vias & Mounting Holes */}
          {pcb.vias.map((v, i) => (
            <g key={`via-${i}`} transform={`translate(${v.xMil}, ${toScreenY(v.yMil)})`}>
              <circle
                r={Math.max(6, v.diameterMil * 0.48)}
                fill={v.kind === 'fault' && faultNetsActive.has(v.net.trim()) ? '#FF4D4F' : '#8FA3B8'}
                opacity={0.78}
              />
              <circle r={Math.max(2.5, v.diameterMil * 0.22)} fill={boardFill} />
            </g>
          ))}
          {pcb.mountingHoles?.map((mh, i) => (
            <g key={`mh-${i}`} transform={`translate(${mh.xMil}, ${toScreenY(mh.yMil)})`}>
              <circle r={mh.radiusMil} fill="#D4AF6A" opacity={0.84} />
              <circle r={mh.radiusMil * 0.59} fill={bgColor} />
            </g>
          ))}

          {/* 4. Auto-Span FLIR Ironbow Infrared Thermal Blooms clipped to EXACT board outline */}
          {thermalAlpha > 0 && (
            <g clipPath="url(#pcb-exact-outline-clip)" style={{ pointerEvents: 'none' }}>
              {hotComponents.map((c) => {
                const tj = c.tjC ?? scaleMinC;
                const radius = Math.max(380, Math.min(geometry.boardW, geometry.boardH) * 0.36) + (tj - scaleMinC) * 4.5;
                const id = `flir-${c.designator.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                return (
                  <circle
                    key={`bloom-${c.designator}`}
                    cx={c.xMil}
                    cy={toScreenY(c.yMil)}
                    r={radius}
                    fill={`url(#${id})`}
                    style={{ mixBlendMode: blueprintMode ? 'multiply' : 'screen' }}
                  />
                );
              })}
            </g>
          )}

          {/* 5. EXACT Embedded Footprint Silkscreen & Real Copper Pads (or fallback if unavailable) */}
          {isExact ? (
            <>
              {pcb.silkscreenPaths
                ?.filter((sp) => layerMatches(sp.layer))
                .map((sp, i) =>
                  renderVectorShape(
                    sp.path,
                    toScreenY,
                    {
                      fill: 'none',
                      stroke: blueprintMode ? 'rgba(51,65,85,0.65)' : 'rgba(226,232,240,0.52)',
                      strokeWidth: Math.max(3.5, Math.min(8, sp.path.kind === 'polyline' ? (sp.path.widthMil ?? 5) : 5)),
                      strokeLinecap: 'round',
                      strokeLinejoin: 'round',
                    },
                    `silk-${i}`,
                  ),
                )}

              {pcb.pads
                ?.filter((pad) => layerMatches(pad.layer))
                .map((pad, i) => {
                  const isHotPad = pad.net && faultNetsActive.has(pad.net.trim());
                  const fill = isHotPad
                    ? '#FF4D4F'
                    : pad.layer === 2
                      ? '#60A5FA'
                      : '#D4AF6A';
                  const sy = toScreenY(pad.yMil);
                  const rot = -(pad.rotationDeg ?? 0);
                  const isRound = pad.shape === 'ellipse';
                  const rx = pad.shape === 'oval' ? Math.min(pad.widthMil, pad.heightMil) / 2 : 2;
                  return (
                    <g key={`pad-${i}`} transform={`translate(${pad.xMil}, ${sy}) rotate(${rot})`}>
                      {isRound ? (
                        <ellipse
                          rx={pad.widthMil / 2}
                          ry={pad.heightMil / 2}
                          fill={fill}
                          opacity={isHotPad ? 0.96 : 0.88}
                        />
                      ) : (
                        <rect
                          x={-pad.widthMil / 2}
                          y={-pad.heightMil / 2}
                          width={pad.widthMil}
                          height={pad.heightMil}
                          rx={rx}
                          fill={fill}
                          opacity={isHotPad ? 0.96 : 0.88}
                        />
                      )}
                      {pad.drillMil !== undefined && pad.drillMil > 0 && (
                        <circle r={pad.drillMil / 2} fill={bgColor} />
                      )}
                    </g>
                  );
                })}

              {/* Interactive component hitboxes, fault halos & clean designator labels */}
              {pcb.components
                .filter((c) => layerMatches(c.layer))
                .map((c) => {
                  const b = compBoundsByDes.get(c.designator);
                  const cx = b ? (b.minX + b.maxX) / 2 : c.xMil;
                  const cy = b ? (b.minY + b.maxY) / 2 : c.yMil;
                  const bw = b ? Math.max(60, b.maxX - b.minX + 18) : 90;
                  const bh = b ? Math.max(46, b.maxY - b.minY + 18) : 60;
                  const isSel = selectedDes === c.designator;
                  const isFault = c.severity === 'critical' || c.severity === 'high' || c.severity === 'medium';
                  const showLabel =
                    isSel ||
                    isFault ||
                    c.category === 'source' ||
                    c.category === 'regulator' ||
                    c.category === 'ic' ||
                    c.category === 'header' ||
                    c.category === 'bridge' ||
                    c.category === 'led';
                  const stroke = isSel
                    ? '#5B8CFF'
                    : c.severity === 'critical'
                      ? '#FF4D4F'
                      : c.severity === 'high'
                        ? '#FA8C16'
                        : '#EAB308';

                  return (
                    <g
                      key={c.designator}
                      data-pcb-interactive="true"
                      className="cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: 'node', id: `comp:${c.designator}` });
                      }}
                      onMouseEnter={() =>
                        setHoverInfo({
                          designator: c.designator,
                          partNumber: c.partNumber,
                          footprint: c.footprint,
                          xMm: (c.xMil - geometry.minX) * MIL_TO_MM,
                          yMm: (c.yMil - geometry.minY) * MIL_TO_MM,
                          tjC: c.tjC,
                          powerW: c.powerW,
                        })
                      }
                      onMouseLeave={() => setHoverInfo(null)}
                    >
                      <rect
                        x={cx - bw / 2}
                        y={toScreenY(cy + bh / 2)}
                        width={bw}
                        height={bh}
                        rx={8}
                        fill="transparent"
                        stroke={isSel || isFault ? stroke : 'transparent'}
                        strokeWidth={isSel ? 10 : 7}
                        strokeDasharray={isFault && !isSel ? '14 8' : undefined}
                      />
                      {showLabel && (
                        <text
                          x={cx}
                          y={toScreenY(cy)}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={Math.max(28, Math.min(54, Math.min(bw, bh) * 0.36))}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                          fontWeight={700}
                          fill={blueprintMode ? '#0F172A' : '#F8FAFC'}
                          stroke={blueprintMode ? 'rgba(255,255,255,0.85)' : 'rgba(9,13,22,0.85)'}
                          strokeWidth={10}
                          paintOrder="stroke"
                        >
                          {c.designator}
                        </text>
                      )}
                    </g>
                  );
                })}
            </>
          ) : (
            pcb.components.map((c) => {
              const sy = toScreenY(c.yMil);
              const isSel = selectedDes === c.designator;
              return (
                <g
                  key={c.designator}
                  data-pcb-interactive="true"
                  transform={`translate(${c.xMil}, ${sy}) rotate(${-(c.rotationDeg ?? 0)})`}
                  className="cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect({ kind: 'node', id: `comp:${c.designator}` });
                  }}
                  onMouseEnter={() =>
                    setHoverInfo({
                      designator: c.designator,
                      partNumber: c.partNumber,
                      footprint: c.footprint,
                      xMm: (c.xMil - geometry.minX) * MIL_TO_MM,
                      yMm: (c.yMil - geometry.minY) * MIL_TO_MM,
                      tjC: c.tjC,
                      powerW: c.powerW,
                    })
                  }
                  onMouseLeave={() => setHoverInfo(null)}
                >
                  {renderFallbackPackage(c, isSel, blueprintMode, textMain)}
                </g>
              );
            })
          )}

          {/* 6. Zero-Overlap External Leader-Line Peak Thermal Callout */}
          {activePhase === 3 && peakComp && peakComp.tjC !== null && (() => {
            const py = toScreenY(peakComp.yMil);
            const badgeX = Math.max(geometry.minX + 260, Math.min(geometry.maxX - 260, peakComp.xMil));
            const badgeY = geometry.minY - 120;
            const accent = tempToAutoSpanIronbowHex(peakComp.tjC, scaleMinC, scaleMaxC);
            return (
              <g style={{ pointerEvents: 'none' }}>
                <circle cx={peakComp.xMil} cy={py} r={42} fill="none" stroke={calloutAccent} strokeWidth={6} strokeDasharray="16 10" />
                <polyline
                  points={`${peakComp.xMil},${py - 42} ${peakComp.xMil},${badgeY + 46} ${badgeX},${badgeY + 46}`}
                  fill="none"
                  stroke={calloutAccent}
                  strokeWidth={6}
                  strokeOpacity={0.9}
                />
                <g transform={`translate(${badgeX}, ${badgeY})`}>
                  <rect
                    x={-230}
                    y={-46}
                    width={460}
                    height={92}
                    rx={14}
                    fill={blueprintMode ? '#FFFFFF' : 'rgba(11,15,24,0.95)'}
                    stroke={calloutAccent}
                    strokeWidth={7}
                  />
                  <circle cx={-190} cy={0} r={14} fill={accent} />
                  <text
                    x={16}
                    y={0}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={48}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    fontWeight={700}
                    fill={blueprintMode ? '#0F172A' : '#FCFFA4'}
                  >
                    {`MAX ${peakComp.tjC.toFixed(1)}°C · ${peakComp.designator}`}
                  </text>
                </g>
              </g>
            );
          })()}
        </g>
      </svg>
    </div>
  );
}
