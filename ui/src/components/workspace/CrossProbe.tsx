import { useEffect, useMemo, useRef, useState } from 'react';
import { registerFlashes } from '../../lib/probeRegistration.ts';
import { schematicLayout } from '../../lib/fallbackSchematicLayout.ts';
import { camBounds, camLayers, drawCamLayer } from '../../lib/gerberCanvas.ts';
import { locateIndex, type Target } from '../../lib/companion.ts';
import { targetLabel } from '../../lib/fabGate.ts';
import type { ScanRecord } from '../../types/workbench.ts';

type Board = NonNullable<ScanRecord['snapshot']>;
type Props = {
  board: Board; cam?: Board['gerberData']; target: Target; choose: (target: Target) => void;
  en: boolean; startCam: boolean; close: () => void;
};

function Topology({ board, target, choose, en }: Pick<Props, 'board' | 'target' | 'choose' | 'en'>) {
  const layout = useMemo(() => schematicLayout(board.components ?? [], board.nets ?? [], target.net ?? null), [board, target.net]);
  const box = layout.byDes.get(target.designator?.toUpperCase() ?? '');
  const active = layout.routes.find(r => r.active);
  const focus = box ?? (active?.ports[0] && layout.byDes.get(active.ports[0].pin.designator.toUpperCase()));
  const x = focus ? focus.x + focus.w / 2 : layout.width / 2;
  const y = focus ? focus.y + focus.h / 2 : layout.height / 2;
  const scale = focus ? 1 : Math.min(1, 780 / layout.width, 620 / layout.height);
  if (!layout.boxes.length) return <p>{en ? 'UNKNOWN · No topology' : '未知 · 缺少拓扑'}</p>;
  return <svg className="probe-topology" viewBox="-390 -310 780 620" aria-label={en ? 'Schematic topology' : '原理图拓扑'}>
    <g style={{ transform: 'scale(' + scale + ') translate(' + -x + 'px,' + -y + 'px)' }}>
      {layout.routes.map((route, i) => <path key={i} data-net={route.name}
        d={route.segments.map(([a, b]) => 'M' + a.x + ' ' + a.y + 'L' + b.x + ' ' + b.y).join(' ')}
        fill="none" stroke={route.active ? 'var(--accent)' : 'var(--border-strong)'} strokeWidth={route.active ? 6 : 3}
        onClick={() => choose({ net: route.name })}><title>{route.name}</title></path>)}
      {layout.boxes.map((b, i) => {
        const selected = box === b || (target.net && b.names.has(target.net));
        return <g key={i} data-ref={b.comp.designator} onClick={() => choose({ designator: b.comp.designator })}>
          <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="9" fill="var(--bg-panel)"
            stroke={selected ? 'var(--accent)' : 'var(--border-strong)'} strokeWidth={selected ? 6 : 2} />
          <text x={b.x + 12} y={b.y + 38} fontSize="30" fontWeight="600" fill="var(--text-primary)">{b.comp.designator.slice(0, 10)}</text>
        </g>;
      })}
      {active?.ports.map(({ x, y, pin }, i) => <circle key={i} cx={x} cy={y} r={pin.pinNumber === target.pin && pin.designator === target.designator ? 12 : 7}
        fill="var(--accent)" onClick={() => choose({ designator: pin.designator, pin: pin.pinNumber, net: active.name })}>
        <title>{pin.designator}.{pin.pinNumber}</title></circle>)}
    </g>
  </svg>;
}

type Shape = { x: number; y: number; endX?: number; endY?: number; w: number; h: number; layer: string; target: Target };
function geometry(board: Board, cam: Props['cam'], gerber: boolean) {
  const shapes: Shape[] = [];
  const layers = gerber ? camLayers(cam?.packageData?.files ?? []) : [];
  if (gerber) {
    for (const file of layers) {
      if (!file.role.startsWith('copper_')) continue;
      const flashes = file.gerber?.flashes ?? [];
      const layer = file.role === 'copper_top' ? 1 : file.role === 'copper_bottom' ? 2 : undefined;
      const registered = layer && !file.ambiguousRole && layers.filter(f => f.role === file.role).length === 1
        ? registerFlashes(board, layer, flashes) : undefined;
      for (const f of flashes) {
        const target = registered?.get(f) ?? (f.netName ? { net: f.netName } : null);
        if (target && f.polarity === 'dark') shapes.push({
          x: f.xMm, y: f.yMm, w: f.widthMm, h: f.heightMm, layer: file.role, target,
        });
      }
      for (const s of file.gerber?.segments ?? []) if (s.netName && s.polarity === 'dark')
        shapes.push({ x: s.x1Mm, y: s.y1Mm, endX: s.x2Mm, endY: s.y2Mm, w: s.widthMm, h: s.widthMm, layer: file.role, target: { net: s.netName } });
    }
  } else {
    for (const s of board.pcbTraceSegments ?? []) shapes.push({
      x: s.x1Mil, y: s.y1Mil, endX: s.x2Mil, endY: s.y2Mil, w: s.widthMil, h: s.widthMil,
      layer: 'L' + s.layer, target: { net: s.net },
    });
    for (const p of board.pcbPads ?? []) shapes.push({
      x: p.xMil, y: p.yMil, w: p.padWidthMil || 1, h: p.padHeightMil || 1, layer: 'L' + p.layer,
      target: { designator: p.designator, pin: p.pinNumber, net: p.net },
    });
  }
  return { layers, shapes };
}

function Physical({ board, cam, target, choose, en, gerber }: Omit<Props, 'close' | 'startCam'> & { gerber: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { layers, shapes } = useMemo(() => geometry(board, cam, gerber), [board, cam, gerber]);
  const hits = useMemo(() => {
    if (target.designator) {
      const pads = shapes.filter(s => s.target.designator === target.designator && (!target.pin || target.pin === s.target.pin));
      if (pads.length || !gerber) return pads;
    }
    return shapes.filter(s => target.net && s.target.net === target.net);
  }, [shapes, target, gerber]);
  const tracks = useMemo(() => {
    const nets = new Set(target.net ? [target.net] : hits.map(s => s.target.net).filter(Boolean));
    return shapes.filter(s => s.endX !== undefined && nets.has(s.target.net));
  }, [shapes, hits, target.net]);
  const selected = useMemo(() => new Set([...(target.net ? tracks : []), ...hits]), [tracks, hits, target.net]);
  const first = hits.find(s => s.target.net === target.net) ?? hits[0];
  const view = useRef<{ x: number; y: number; scale: number } | undefined>(undefined);
  useEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext('2d');
    if (!node || !ctx) return;
    const bounds = gerber ? camBounds(layers) : board.pcbBoardOutlineMil;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of shapes) {
      minX = Math.min(minX, s.x, s.endX ?? s.x);
      minY = Math.min(minY, s.y, s.endY ?? s.y);
      maxX = Math.max(maxX, s.x, s.endX ?? s.x);
      maxY = Math.max(maxY, s.y, s.endY ?? s.y);
    }
    if (!bounds && !shapes.length) return;
    if (bounds) ({ minX, minY, maxX, maxY } = bounds);
    const accent = getComputedStyle(node).getPropertyValue('--accent');
    let frame = 0;
    function resize() {
      if (!node || !ctx) return;
      const width = node.clientWidth, height = node.clientHeight;
      if (!width || !height) return;
      const dpr = Math.min(devicePixelRatio, 2);
      node.width = width * dpr;
      node.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const scale = Math.min(width / Math.max(1, maxX - minX), height / Math.max(1, maxY - minY)) * .88;
      const end = { x: first?.x ?? (minX + maxX) / 2, y: first?.y ?? (minY + maxY) / 2, scale: scale * (first ? 2.4 : 1) };
      const start = view.current ?? end;
      const begin = performance.now();
      const animated = !gerber && shapes.length < 6000 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
      function draw(time: number) {
        if (!ctx) return;
        const t = animated ? 1 - (1 - Math.min(1, Math.max(0, time - begin) / 170)) ** 3 : 1;
        const k = start.scale + (end.scale - start.scale) * t;
        const cx = start.x + (end.x - start.x) * t, cy = start.y + (end.y - start.y) * t;
        view.current = { x: cx, y: cy, scale: k };
        const x = (v: number) => width / 2 + (v - cx) * k;
        const y = (v: number) => height / 2 - (v - cy) * k;
        ctx.clearRect(0, 0, width, height);
        ctx.lineCap = 'round';
        ctx.globalAlpha = .45;
        for (const layer of layers) {
          if (layer.role === 'other') continue;
          ctx.fillStyle = ctx.strokeStyle = layer.role === 'copper_top' ? '#dc7956' : '#588ec8';
          drawCamLayer(ctx, layer, x, y, k);
        }
        function paint(s: Shape, active: boolean) {
          if (!ctx) return;
          ctx.fillStyle = ctx.strokeStyle = active ? accent : s.layer === 'L1' ? '#d87c58' : '#5485bf';
          if (s.endX !== undefined && s.endY !== undefined) {
            ctx.lineWidth = Math.max(active ? 3 : 1, s.w * k);
            ctx.beginPath(); ctx.moveTo(x(s.x), y(s.y)); ctx.lineTo(x(s.endX), y(s.endY)); ctx.stroke();
          } else {
            const w = Math.max(3, s.w * k), h = Math.max(3, s.h * k);
            ctx.fillRect(x(s.x) - w / 2, y(s.y) - h / 2, w, h);
          }
        }
        if (!gerber) for (const s of shapes) paint(s, false);
        ctx.globalAlpha = 1;
        for (const s of selected) paint(s, true);
        if (first) {
          ctx.strokeStyle = accent;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(x(first.x), y(first.y), 12, 0, 2 * Math.PI); ctx.stroke();
        }
        if (t < 1) frame = requestAnimationFrame(draw);
      }
      cancelAnimationFrame(frame);
      draw(begin);
    }
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [board, layers, shapes, first, selected, gerber]);
  const summary = [...new Set([...hits, ...tracks].map(s => s.layer))].join(', ');
  return <>
    <canvas ref={canvas} aria-label={gerber ? 'Gerber' : 'PCB'} onClick={event => {
      const v = view.current;
      if (!v) return;
      const node = event.currentTarget;
      const x = v.x + (event.nativeEvent.offsetX - node.clientWidth / 2) / v.scale;
      const y = v.y - (event.nativeEvent.offsetY - node.clientHeight / 2) / v.scale;
      let nearest: Shape | undefined;
      let distance = 8 / v.scale;
      for (const s of shapes) {
        const dx = (s.endX ?? s.x) - s.x, dy = (s.endY ?? s.y) - s.y;
        const t = Math.max(0, Math.min(1, ((x - s.x) * dx + (y - s.y) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.max(0, Math.hypot(x - s.x - dx * t, y - s.y - dy * t) - s.w / 2);
        if (d <= distance && (s.target.net || s.target.designator)) { nearest = s; distance = d; }
      }
      if (nearest) choose(nearest.target);
    }} />
    <div className="probe-readout">{first
      ? [targetLabel(first.target), first.x.toFixed(2) + ', ' + first.y.toFixed(2) + (gerber ? ' mm' : ' mil'), summary,
        gerber ? (first.target.designator ? (en ? 'Coordinate match only' : '仅坐标匹配') : 'X2')
          : tracks.length + (en ? ' segments' : ' 段走线')].join(' · ')
      : !shapes.length && !layers.length ? (en ? 'UNKNOWN · No geometry' : '未知 · 缺少几何数据')
        : !targetLabel(target) ? (en ? 'Select a part or net' : '选择器件或网络')
          : gerber ? (en ? 'UNKNOWN · No registered pad or X2 net' : '未知 · 无匹配焊盘或 X2 网络')
            : (en ? 'No mapped target' : '暂无目标映射')}</div>
  </>;
}

export function CrossProbe({ board, cam, target, choose, en, startCam, close }: Props) {
  const [gerber, setGerber] = useState(startCam);
  const [physical, setPhysical] = useState(startCam);
  const [stack, setStack] = useState(false);
  const resolved = useMemo(() => {
    const pin = target.pin && target.designator ? locateIndex(board).get(target.designator + '.' + target.pin) : undefined;
    return { ...target, net: target.net || pin?.net };
  }, [board, target]);
  return <div className="cross-probe" data-physical={physical} data-stack={stack}>
    <div className="probe-controls">
      <button onClick={close} aria-pressed="true">{en ? 'Split Cross-Probe' : '同屏对照探针'} ×</button>
      <button onClick={() => choose({})}>{en ? 'Fit' : '全图'}</button>
      <button className="probe-axis" onClick={() => setStack(v => !v)}>{stack ? (en ? 'Columns' : '左右') : (en ? 'Rows' : '上下')}</button>
      <button className="probe-flip" onClick={() => setPhysical(v => !v)}>{physical ? (en ? 'Topology' : '拓扑') : gerber ? 'Gerber' : 'PCB'}</button>
      <button onClick={() => { setPhysical(true); setGerber(v => !v); }}>{gerber ? '→ PCB' : '→ Gerber'}</button>
      <strong>{targetLabel(resolved) || (en ? 'Select a part or net' : '选择器件或网络')}</strong>
    </div>
    <div className="probe-panes">
      <div><b>{en ? 'Schematic topology' : '原理图拓扑'}</b><Topology board={board} target={resolved} choose={choose} en={en} /></div>
      <div><b>{gerber ? 'Gerber' : 'PCB'}</b><Physical key={String(gerber)} board={board} cam={cam} target={resolved} choose={choose} en={en} gerber={gerber} /></div>
    </div>
  </div>;
}
