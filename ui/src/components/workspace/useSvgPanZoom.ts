import { useCallback, useRef, useState } from 'react';
import type React from 'react';

interface UseSvgPanZoomOptions {
  baseX: number;
  baseY: number;
  baseW: number;
  baseH: number;
  minZoom?: number;
  maxZoom?: number;
  interactiveSelector: string;
}

export function useSvgPanZoom({
  baseX,
  baseY,
  baseW,
  baseH,
  minZoom = 0.25,
  maxZoom = 12,
  interactiveSelector,
}: UseSvgPanZoomOptions) {
  const safeW = Math.max(1, baseW);
  const safeH = Math.max(1, baseH);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; px: number; py: number; pxPerUnit: number } | null>(null);

  const vw = safeW / zoom;
  const vh = safeH / zoom;
  const vx = baseX + (safeW - vw) / 2 - pan.x;
  const vy = baseY + (safeH - vh) / 2 - pan.y;

  const getPxPerUnit = useCallback(
    (curVw: number, curVh: number) => {
      const rect = svgRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const pxPerUnit = Math.min(rect.width / curVw, rect.height / curVh);
      if (!Number.isFinite(pxPerUnit) || pxPerUnit <= 0) return null;
      return { rect, pxPerUnit };
    },
    [],
  );

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback(
    (factor: number) => {
      setZoom((z) => Math.max(minZoom, Math.min(maxZoom, Number((z * factor).toFixed(2)))));
    },
    [minZoom, maxZoom],
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      const nextZoom = Math.max(minZoom, Math.min(maxZoom, Number((zoom * factor).toFixed(2))));
      if (nextZoom === zoom) return;

      const metrics = getPxPerUnit(vw, vh);
      if (metrics) {
        const { rect, pxPerUnit } = metrics;
        const offsetX = (rect.width - vw * pxPerUnit) / 2;
        const offsetY = (rect.height - vh * pxPerUnit) / 2;
        const cx = vx + (e.clientX - rect.left - offsetX) / pxPerUnit;
        const cy = vy + (e.clientY - rect.top - offsetY) / pxPerUnit;
        const nextVw = safeW / nextZoom;
        const nextVh = safeH / nextZoom;
        const ratio = zoom / nextZoom;
        const nextVx = cx - (cx - vx) * ratio;
        const nextVy = cy - (cy - vy) * ratio;
        setPan({
          x: baseX + (safeW - nextVw) / 2 - nextVx,
          y: baseY + (safeH - nextVh) / 2 - nextVy,
        });
      }
      setZoom(nextZoom);
    },
    [baseX, baseY, getPxPerUnit, maxZoom, minZoom, safeH, safeW, vh, vw, vx, vy, zoom],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if ((e.target as HTMLElement).closest(interactiveSelector)) return;
      const metrics = getPxPerUnit(vw, vh);
      dragRef.current = {
        x: e.clientX,
        y: e.clientY,
        px: pan.x,
        py: pan.y,
        pxPerUnit: metrics?.pxPerUnit ?? 1,
      };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    },
    [getPxPerUnit, interactiveSelector, pan.x, pan.y, vh, vw],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    setPan({
      x: drag.px + (e.clientX - drag.x) / drag.pxPerUnit,
      y: drag.py + (e.clientY - drag.y) / drag.pxPerUnit,
    });
  }, []);

  const handlePointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  return {
    svgRef,
    zoom,
    isDefault: zoom === 1 && pan.x === 0 && pan.y === 0,
    viewBox: `${vx} ${vy} ${vw} ${vh}`,
    handlers: {
      onWheel: handleWheel,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onDoubleClick: resetView,
    },
    zoomIn: () => zoomBy(1.22),
    zoomOut: () => zoomBy(0.82),
    resetView,
  };
}
