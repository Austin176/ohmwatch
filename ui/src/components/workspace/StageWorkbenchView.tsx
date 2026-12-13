import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Cpu,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  GitBranch,
  Layers,
  Maximize2,
  Play,
  Ruler,
  Search,
  ShieldCheck,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { Finding, NavTab, ReviewStage, ScanRecord } from '../../types/workbench.ts';
import { ConclusionBadge, StageStatePill } from './StatusBadge.tsx';
import { EasyEdaViewerFrame } from './EasyEdaViewerFrame.tsx';

export type WorkbenchStageMode = 'schematic' | 'pcb' | 'gerber';

interface Props {
  stageMode: WorkbenchStageMode;
  theme: 'light' | 'dark';
  locale?: 'zh' | 'en';
  projectPath: string;
  scan: ScanRecord | null;
  scanning: boolean;
  selectedFinding: Finding | null;
  locateRequest: { designator?: string; net?: string; coord?: { x: number; y: number }; nonce: number } | null;
  onNavigate: (tab: NavTab) => void;
  onSelectFinding: (finding: Finding) => void;
  onImportProject: () => void;
  onImportGerber: () => void;
  onRunStageScan: (stage: ReviewStage) => void;
  onRunOfficialDrc?: () => void;
}

const GERBER_ROLE_COLORS: Record<string, string> = {
  copper_top: '#EF4444',
  copper_bottom: '#3B82F6',
  copper_inner: '#F59E0B',
  soldermask_top: '#10B981',
  soldermask_bottom: '#14B8A6',
  silkscreen_top: '#E8EDF5',
  silkscreen_bottom: '#CBD5E1',
  profile: '#A855F7',
  drill_pth: '#FACC15',
  drill_npth: '#FB923C',
  paste_top: '#94A3B8',
  paste_bottom: '#64748B',
};

export function StageWorkbenchView({
  stageMode,
  theme,
  locale = 'zh',
  projectPath,
  scan,
  scanning,
  selectedFinding,
  locateRequest,
  onNavigate,
  onSelectFinding,
  onImportProject,
  onImportGerber,
  onRunStageScan,
  onRunOfficialDrc,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const [renderEngine, setRenderEngine] = useState<'official' | 'canvas'>('official');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const [cursorWorld, setCursorWorld] = useState<{ x: number; y: number } | null>(null);

  // Measure tool state (PCB & Gerber)
  const [measureMode, setMeasureMode] = useState(false);
  const [measurePts, setMeasurePts] = useState<Array<{ x: number; y: number }>>([]);

  // Selection & filtering
  const [leftTab, setLeftTab] = useState<'components' | 'nets' | 'power' | 'rules'>('components');
  const [leftQuery, setLeftQuery] = useState('');
  const [selectedDesignator, setSelectedDesignator] = useState<string | null>(null);
  const [selectedNet, setSelectedNet] = useState<string | null>(null);
  const [bottomFilter, setBottomFilter] = useState<'ALL' | 'FAIL' | 'RISK' | 'UNKNOWN' | 'PASS' | 'NA'>('ALL');
  const [bottomHeight, setBottomHeight] = useState(176);

  // PCB Layer visibility
  const [pcbLayers, setPcbLayers] = useState<Record<string, boolean>>({
    topCopper: true,
    bottomCopper: true,
    innerCopper: true,
    solderMask: true,
    silkscreen: true,
    drill: true,
    outline: true,
  });

  // Gerber Layer visibility & opacity
  const [gerberHidden, setGerberHidden] = useState<Record<string, boolean>>({});
  const [gerberOpacity, setGerberOpacity] = useState<Record<string, number>>({});

  const stageKey: ReviewStage = stageMode === 'schematic' ? 'SCH' : stageMode === 'pcb' ? 'PCB' : 'GBR';
  const components = scan?.snapshot?.components ?? [];
  const nets = scan?.snapshot?.nets ?? [];
  const gerberFiles = scan?.snapshot?.gerberData?.packageData?.files ?? [];

  const stageFindings = useMemo(() => {
    const all = scan?.findings ?? [];
    return all.filter((f) => {
      const st = f.stage ?? 'SCH';
      if (stageMode === 'schematic') return st === 'SCH';
      if (stageMode === 'pcb') return st === 'PCB' || st === 'SYNC';
      return st === 'GBR' || st === 'SYNC';
    });
  }, [scan, stageMode]);

  const filteredBottomFindings = useMemo(() => {
    if (bottomFilter === 'ALL') return stageFindings;
    return stageFindings.filter((f) => {
      const c = (f.conclusion ?? (f.severity === 'critical' || f.severity === 'high' ? 'FAIL' : 'RISK')).toUpperCase();
      if (bottomFilter === 'NA') return c === 'NOT_APPLICABLE' || c === 'N/A';
      return c === bottomFilter;
    });
  }, [stageFindings, bottomFilter]);

  const issueDesignators = useMemo(() => {
    const map = new Map<string, 'critical' | 'high' | 'medium' | 'low'>();
    for (const f of stageFindings) {
      for (const d of f.designators) {
        if (!map.has(d) || f.severity === 'critical') {
          map.set(d, f.severity === 'info' ? 'low' : f.severity);
        }
      }
    }
    return map;
  }, [stageFindings]);

  // Respond to external locate requests (from Command Palette or Right Evidence Drawer)
  useEffect(() => {
    if (!locateRequest) return;
    if (locateRequest.designator) {
      setSelectedDesignator(locateRequest.designator);
      setZoom(1.35);
      setPan({ x: 0, y: 0 });
    }
    if (locateRequest.net) {
      setSelectedNet(locateRequest.net);
    }
  }, [locateRequest]);

  // Reset pan/zoom when switching stage mode
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setMeasurePts([]);
  }, [stageMode, scan?.scanId]);

  // Deterministic Schematic layout positions
  const schLayout = useMemo(() => {
    const cols = Math.max(2, Math.ceil(Math.sqrt(Math.max(1, components.length))));
    const cellW = 190;
    const cellH = 120;
    const boxes = components.map((c, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      return {
        comp: c,
        x: col * cellW + 40,
        y: row * cellH + 40,
        w: 136,
        h: Math.max(58, Math.min(92, 42 + Math.ceil((c.pins?.length ?? 2) / 2) * 8)),
      };
    });
    const byDes = new Map(boxes.map((b) => [b.comp.designator, b]));
    return { boxes, byDes, width: cols * cellW + 80, height: Math.ceil(Math.max(1, components.length) / cols) * cellH + 80 };
  }, [components]);

  // Compute PCB / Gerber world bounding box
  const worldBounds = useMemo(() => {
    if (stageMode === 'schematic') {
      return { minX: 0, minY: 0, maxX: Math.max(400, schLayout.width), maxY: Math.max(300, schLayout.height), unit: 'px' };
    }
    if (stageMode === 'pcb') {
      const ob = scan?.snapshot?.pcbBoardOutlineMil;
      if (ob && ob.maxX > ob.minX && ob.maxY > ob.minY) {
        return { minX: ob.minX, minY: ob.minY, maxX: ob.maxX, maxY: ob.maxY, unit: 'mil' };
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const s of scan?.snapshot?.pcbTraceSegments ?? []) {
        minX = Math.min(minX, s.x1Mil, s.x2Mil); maxX = Math.max(maxX, s.x1Mil, s.x2Mil);
        minY = Math.min(minY, s.y1Mil, s.y2Mil); maxY = Math.max(maxY, s.y1Mil, s.y2Mil);
      }
      for (const p of scan?.snapshot?.pcbPads ?? []) {
        minX = Math.min(minX, p.xMil); maxX = Math.max(maxX, p.xMil);
        minY = Math.min(minY, p.yMil); maxY = Math.max(maxY, p.yMil);
      }
      if (Number.isFinite(minX) && maxX > minX) return { minX, minY, maxX, maxY, unit: 'mil' };
      return null;
    }
    // Gerber
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const f of gerberFiles) {
      const bb = f.gerber?.bbox;
      if (bb && Number.isFinite(bb.minX) && bb.maxX > bb.minX) {
        minX = Math.min(minX, bb.minX); maxX = Math.max(maxX, bb.maxX);
        minY = Math.min(minY, bb.minY); maxY = Math.max(maxY, bb.maxY);
      }
      for (const h of f.excellon?.hits ?? []) {
        minX = Math.min(minX, h.x); maxX = Math.max(maxX, h.x);
        minY = Math.min(minY, h.y); maxY = Math.max(maxY, h.y);
      }
    }
    if (Number.isFinite(minX) && maxX > minX) return { minX, minY, maxX, maxY, unit: 'mm' };
    return null;
  }, [stageMode, schLayout, scan, gerberFiles]);

  const hasRenderableData =
    (stageMode === 'schematic' && components.length > 0) ||
    (stageMode === 'pcb' && Boolean(worldBounds)) ||
    (stageMode === 'gerber' && gerberFiles.length > 0 && Boolean(worldBounds));

  const useOfficialViewer =
    stageMode !== 'gerber' &&
    renderEngine === 'official' &&
    Boolean(projectPath.trim()) &&
    Boolean(scan);

  const highlightDesignators = useMemo(() => {
    const out = new Set<string>();
    if (selectedDesignator) out.add(selectedDesignator);
    for (const d of selectedFinding?.designators ?? []) out.add(d);
    return [...out];
  }, [selectedDesignator, selectedFinding]);

  // Main real HTML5 Canvas render loop (only re-renders on state/resize changes — 0 idle GPU cost)
  useEffect(() => {
    if (useOfficialViewer) return;
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !hasRenderableData || !worldBounds) return;

    const render = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, Math.floor(rect.width));
      const ch = Math.max(1, Math.floor(rect.height));
      canvas.width = cw * dpr;
      canvas.height = ch * dpr;
      canvas.style.width = `${cw}px`;
      canvas.style.height = `${ch}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const isDark = theme === 'dark';
      ctx.fillStyle = isDark ? '#0B0F15' : '#F8FAFC';
      ctx.fillRect(0, 0, cw, ch);

      // Subtle engineering dot grid
      ctx.fillStyle = isDark ? 'rgba(150,162,178,0.14)' : 'rgba(28,36,48,0.10)';
      const gridStep = Math.max(18, Math.min(48, 26 * zoom));
      const ox = ((pan.x % gridStep) + gridStep) % gridStep;
      const oy = ((pan.y % gridStep) + gridStep) % gridStep;
      for (let gx = ox; gx < cw; gx += gridStep) {
        for (let gy = oy; gy < ch; gy += gridStep) {
          ctx.fillRect(gx, gy, 1.2, 1.2);
        }
      }

      const bw = Math.max(1, worldBounds.maxX - worldBounds.minX);
      const bh = Math.max(1, worldBounds.maxY - worldBounds.minY);
      const fitScale = Math.min((cw - 72) / bw, (ch - 72) / bh);
      const scale = fitScale * zoom;
      const cx = cw / 2 + pan.x;
      const cy = ch / 2 + pan.y;
      const midX = (worldBounds.minX + worldBounds.maxX) / 2;
      const midY = (worldBounds.minY + worldBounds.maxY) / 2;

      const toX = (wx: number) => cx + (wx - midX) * scale;
      const toY = (wy: number) =>
        stageMode === 'schematic' ? cy + (wy - midY) * scale : cy - (wy - midY) * scale;

      if (stageMode === 'schematic') {
        // Draw real netlist connections first
        for (const net of nets) {
          const pins = net.pins ?? [];
          if (pins.length < 2) continue;
          const isHl = selectedNet === net.name || (selectedFinding?.nets.includes(net.name) ?? false);
          const isPower = /^(vcc|vdd|3v3|5v|12v|vbus|gnd|vss)/i.test(net.name);
          ctx.strokeStyle = isHl
            ? isDark ? '#5B8CFF' : '#386DE8'
            : isPower
              ? isDark ? 'rgba(35,184,165,0.34)' : 'rgba(22,140,125,0.36)'
              : isDark ? 'rgba(150,162,178,0.22)' : 'rgba(104,116,135,0.26)';
          ctx.lineWidth = isHl ? 2.4 : 1;
          const anchor = schLayout.byDes.get(pins[0].designator);
          if (!anchor) continue;
          const ax = toX(anchor.x + anchor.w / 2);
          const ay = toY(anchor.y + anchor.h / 2);
          ctx.beginPath();
          for (let i = 1; i < Math.min(pins.length, 16); i++) {
            const target = schLayout.byDes.get(pins[i].designator);
            if (!target) continue;
            const tx = toX(target.x + target.w / 2);
            const ty = toY(target.y + target.h / 2);
            ctx.moveTo(ax, ay);
            ctx.lineTo((ax + tx) / 2, ay);
            ctx.lineTo((ax + tx) / 2, ty);
            ctx.lineTo(tx, ty);
          }
          ctx.stroke();
        }

        // Draw real schematic component blocks
        for (const b of schLayout.boxes) {
          const sx = toX(b.x);
          const sy = toY(b.y);
          const sw = b.w * scale;
          const sh = b.h * scale;
          const isSel = selectedDesignator === b.comp.designator || (selectedFinding?.designators.includes(b.comp.designator) ?? false);
          const issueSev = issueDesignators.get(b.comp.designator);

          ctx.fillStyle = isDark ? '#171E27' : '#FFFFFF';
          ctx.strokeStyle = isSel
            ? isDark ? '#5B8CFF' : '#386DE8'
            : issueSev === 'critical' || issueSev === 'high'
              ? isDark ? '#F87171' : '#D92D20'
              : issueSev === 'medium'
                ? isDark ? '#FBBF24' : '#C25E00'
                : isDark ? '#283341' : '#CBD5E1';
          ctx.lineWidth = isSel ? 2.2 : issueSev ? 1.6 : 1;
          ctx.beginPath();
          ctx.roundRect(sx, sy, sw, sh, Math.max(4, 6 * scale));
          ctx.fill();
          ctx.stroke();

          if (sw > 36) {
            ctx.fillStyle = isDark ? '#E8EDF5' : '#1C2430';
            ctx.font = `600 ${Math.max(9, Math.min(13, 11 * scale))}px "SF Mono", Consolas, monospace`;
            ctx.fillText(b.comp.designator, sx + 8 * scale, sy + 18 * scale);

            ctx.fillStyle = isDark ? '#96A2B2' : '#687487';
            ctx.font = `${Math.max(8, Math.min(11, 9.5 * scale))}px -apple-system, Segoe UI, sans-serif`;
            const sub = (b.comp.partNumber || b.comp.value || b.comp.displayName || '').slice(0, 16);
            ctx.fillText(sub, sx + 8 * scale, sy + 34 * scale);

            if (issueSev) {
              ctx.fillStyle = issueSev === 'critical' || issueSev === 'high' ? '#EF4444' : '#F59E0B';
              ctx.beginPath();
              ctx.arc(sx + sw - 10 * scale, sy + 12 * scale, Math.max(3, 4.5 * scale), 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      } else if (stageMode === 'pcb') {
        const snap = scan?.snapshot;
        // Board outline
        if (pcbLayers.outline && snap?.pcbBoardOutlineMil) {
          const ob = snap.pcbBoardOutlineMil;
          ctx.strokeStyle = '#A855F7';
          ctx.lineWidth = 1.6;
          ctx.strokeRect(toX(ob.minX), toY(ob.maxY), (ob.maxX - ob.minX) * scale, (ob.maxY - ob.minY) * scale);
        }
        // Copper pours
        for (const area of snap?.pcbCopperAreas ?? []) {
          if (!area.bboxMil) continue;
          if (area.layer === 1 && !pcbLayers.topCopper) continue;
          if (area.layer === 2 && !pcbLayers.bottomCopper) continue;
          if (area.layer > 2 && !pcbLayers.innerCopper) continue;
          ctx.fillStyle = area.layer === 1 ? 'rgba(239,68,68,0.12)' : area.layer === 2 ? 'rgba(59,130,246,0.12)' : 'rgba(245,158,11,0.10)';
          const bb = area.bboxMil;
          ctx.fillRect(toX(bb.minX), toY(bb.maxY), (bb.maxX - bb.minX) * scale, (bb.maxY - bb.minY) * scale);
        }
        // Trace segments
        for (const seg of (snap?.pcbTraceSegments ?? []).slice(0, 15000)) {
          if (seg.layer === 1 && !pcbLayers.topCopper) continue;
          if (seg.layer === 2 && !pcbLayers.bottomCopper) continue;
          if (seg.layer > 2 && !pcbLayers.innerCopper) continue;
          const isHl = selectedNet === seg.net || (selectedFinding?.nets.includes(seg.net) ?? false);
          ctx.strokeStyle = isHl
            ? '#23B8A5'
            : seg.layer === 1 ? '#EF4444' : seg.layer === 2 ? '#3B82F6' : '#F59E0B';
          ctx.lineWidth = Math.max(1, (seg.widthMil || 6) * scale * (isHl ? 1.5 : 1));
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(toX(seg.x1Mil), toY(seg.y1Mil));
          ctx.lineTo(toX(seg.x2Mil), toY(seg.y2Mil));
          ctx.stroke();
        }
        // Pads
        for (const pad of (snap?.pcbPads ?? []).slice(0, 8000)) {
          const isHl = selectedDesignator === pad.designator || selectedNet === pad.net;
          ctx.fillStyle = isHl ? '#23B8A5' : pad.layer === 2 ? '#60A5FA' : '#F87171';
          const pw = Math.max(2.5, (pad.padWidthMil || 24) * scale);
          const ph = Math.max(2.5, (pad.padHeightMil || 24) * scale);
          ctx.fillRect(toX(pad.xMil) - pw / 2, toY(pad.yMil) - ph / 2, pw, ph);
        }
        // Vias / Drill
        if (pcbLayers.drill) {
          for (const via of (snap?.pcbVias ?? []).slice(0, 5000)) {
            const vx = toX(via.xMil);
            const vy = toY(via.yMil);
            ctx.fillStyle = '#EAB308';
            ctx.beginPath();
            ctx.arc(vx, vy, Math.max(2, (via.diameterMil / 2) * scale), 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = isDark ? '#0B0F15' : '#FFFFFF';
            ctx.beginPath();
            ctx.arc(vx, vy, Math.max(1, (via.holeDiameterMil / 2) * scale), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        // Silkscreen component labels
        if (pcbLayers.silkscreen) {
          ctx.fillStyle = isDark ? 'rgba(232,237,245,0.75)' : 'rgba(28,36,48,0.75)';
          ctx.font = '600 10px "SF Mono", Consolas, monospace';
          for (const comp of (snap?.pcbComponents ?? []).slice(0, 400)) {
            ctx.fillText(comp.designator, toX(comp.xMil) + 4, toY(comp.yMil) - 4);
          }
        }
      } else {
        // Real Gerber / Excellon geometry rendering
        for (const f of gerberFiles) {
          if (gerberHidden[f.relativePath]) continue;
          const alpha = (gerberOpacity[f.relativePath] ?? 85) / 100;
          ctx.globalAlpha = alpha;
          const color = GERBER_ROLE_COLORS[f.role] ?? '#5B8CFF';
          ctx.strokeStyle = color;
          ctx.fillStyle = color;

          // Regions
          for (const reg of (f.gerber?.regions ?? []).slice(0, 2000)) {
            if (!reg.points || reg.points.length < 3) continue;
            ctx.beginPath();
            ctx.moveTo(toX(reg.points[0].x), toY(reg.points[0].y));
            for (let i = 1; i < reg.points.length; i++) ctx.lineTo(toX(reg.points[i].x), toY(reg.points[i].y));
            ctx.closePath();
            ctx.fill();
          }
          // Segments
          ctx.lineCap = 'round';
          for (const seg of (f.gerber?.segments ?? []).slice(0, 20000)) {
            ctx.lineWidth = Math.max(0.8, (seg.widthMm || 0.15) * scale);
            ctx.beginPath();
            ctx.moveTo(toX(seg.x1), toY(seg.y1));
            ctx.lineTo(toX(seg.x2), toY(seg.y2));
            ctx.stroke();
          }
          // Flashes (pads)
          for (const fl of (f.gerber?.flashes ?? []).slice(0, 10000)) {
            const rw = Math.max(1.8, (fl.widthMm || 0.4) * scale);
            const rh = Math.max(1.8, (fl.heightMm || fl.widthMm || 0.4) * scale);
            ctx.fillRect(toX(fl.x) - rw / 2, toY(fl.y) - rh / 2, rw, rh);
          }
          // Excellon drill hits
          for (const hit of (f.excellon?.hits ?? []).slice(0, 5000)) {
            ctx.beginPath();
            ctx.arc(toX(hit.x), toY(hit.y), Math.max(1.5, ((hit.diameterMm || 0.3) / 2) * scale), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
      }

      // Draw measure ruler if active
      if (measurePts.length === 2) {
        const [p1, p2] = measurePts;
        ctx.strokeStyle = '#23B8A5';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(toX(p1.x), toY(p1.y));
        ctx.lineTo(toX(p2.x), toY(p2.y));
        ctx.stroke();
        ctx.setLineDash([]);
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const label = worldBounds.unit === 'mil'
          ? `${dist.toFixed(1)} mil (${(dist * 0.0254).toFixed(3)} mm)`
          : `${dist.toFixed(3)} ${worldBounds.unit}`;
        ctx.fillStyle = '#23B8A5';
        ctx.font = '600 11px "SF Mono", Consolas, monospace';
        ctx.fillText(label, (toX(p1.x) + toX(p2.x)) / 2 + 6, (toY(p1.y) + toY(p2.y)) / 2 - 6);
      }
    };

    render();
    const ro = new ResizeObserver(render);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [
    useOfficialViewer,
    theme,
    stageMode,
    hasRenderableData,
    worldBounds,
    zoom,
    pan,
    schLayout,
    nets,
    selectedDesignator,
    selectedNet,
    selectedFinding,
    issueDesignators,
    pcbLayers,
    gerberFiles,
    gerberHidden,
    gerberOpacity,
    measurePts,
    scan,
  ]);

  const screenToWorld = (clientX: number, clientY: number) => {
    const wrap = wrapRef.current;
    if (!wrap || !worldBounds) return null;
    const rect = wrap.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const bw = Math.max(1, worldBounds.maxX - worldBounds.minX);
    const bh = Math.max(1, worldBounds.maxY - worldBounds.minY);
    const scale = Math.min((rect.width - 72) / bw, (rect.height - 72) / bh) * zoom;
    const cx = rect.width / 2 + pan.x;
    const cy = rect.height / 2 + pan.y;
    const midX = (worldBounds.minX + worldBounds.maxX) / 2;
    const midY = (worldBounds.minY + worldBounds.maxY) / 2;
    return {
      x: midX + (sx - cx) / scale,
      y: stageMode === 'schematic' ? midY + (sy - cy) / scale : midY - (sy - cy) / scale,
    };
  };

  const handleCanvasMouseDown = (e: React.MouseEvent) => {
    if (measureMode) {
      const pt = screenToWorld(e.clientX, e.clientY);
      if (pt) setMeasurePts((prev) => (prev.length >= 2 ? [pt] : [...prev, pt]));
      return;
    }
    setDragging(true);
    dragStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
  };

  const handleCanvasMouseMove = (e: React.MouseEvent) => {
    const pt = screenToWorld(e.clientX, e.clientY);
    if (pt) setCursorWorld(pt);
    if (!dragging) return;
    setPan({
      x: dragStartRef.current.panX + (e.clientX - dragStartRef.current.x),
      y: dragStartRef.current.panY + (e.clientY - dragStartRef.current.y),
    });
  };

  const handleCanvasWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setZoom((z) => Math.max(0.25, Math.min(12, z * factor)));
  };

  const filteredComponents = useMemo(() => {
    const q = leftQuery.trim().toLowerCase();
    if (!q) return components;
    return components.filter((c) => `${c.designator} ${c.partNumber ?? ''} ${c.value ?? ''}`.toLowerCase().includes(q));
  }, [components, leftQuery]);

  const filteredNets = useMemo(() => {
    const q = leftQuery.trim().toLowerCase();
    const list = leftTab === 'power'
      ? nets.filter((n) => /^(vcc|vdd|3v3|5v|12v|vbus|gnd|vss|i2c|sda|scl|spi|uart|tx|rx|usb|can)/i.test(n.name))
      : nets;
    if (!q) return list;
    return list.filter((n) => n.name.toLowerCase().includes(q));
  }, [nets, leftTab, leftQuery]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Top 3-Stage Switcher Bar */}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-secondary)] px-4 py-2">
        <div className="flex items-center gap-1.5 overflow-x-auto">
          {[
            { id: 'schematic' as NavTab, num: '01', label: 'Schematic', sum: scan?.stageSummaries?.SCH, icon: <Cpu className="h-3.5 w-3.5" /> },
            { id: 'pcb' as NavTab, num: '02', label: 'PCB', sum: scan?.stageSummaries?.PCB, icon: <Layers className="h-3.5 w-3.5" /> },
            { id: 'gerber' as NavTab, num: '03', label: 'Gerber', sum: scan?.stageSummaries?.GBR, icon: <FileCode2 className="h-3.5 w-3.5" /> },
            { id: 'fullflow' as NavTab, num: 'ALL', label: 'Full Flow', sum: scan?.stageSummaries?.SYNC, icon: <GitBranch className="h-3.5 w-3.5" /> },
          ].map((s) => {
            const active = s.id === stageMode;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onNavigate(s.id)}
                className={`inline-flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{s.num}</span>
                {s.icon}
                <span>{s.label}</span>
                <StageStatePill runState={s.sum?.runState} conclusion={s.sum?.conclusion} isRunning={scanning} />
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {stageMode !== 'gerber' && (
            <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setRenderEngine('official')}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                  renderEngine === 'official'
                    ? 'bg-[var(--bg-panel)] text-[var(--accent)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                官方预览器
              </button>
              <button
                type="button"
                onClick={() => setRenderEngine('canvas')}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                  renderEngine === 'canvas'
                    ? 'bg-[var(--bg-panel)] text-[var(--accent)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                拓扑画布
              </button>
            </div>
          )}
          {stageMode !== 'gerber' && onRunOfficialDrc && (
            <button
              type="button"
              onClick={onRunOfficialDrc}
              disabled={scanning || !scan}
              title="按需调用本机嘉立创 EDA 专业版执行官方 DRC 复核（默认扫描不启动）"
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />官方 DRC
            </button>
          )}
          <button
            type="button"
            onClick={() => onRunStageScan(stageKey)}
            disabled={scanning || !scan}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <Play className="h-3 w-3" />审查 {stageKey}
          </button>
        </div>
      </div>

      {/* Main Split: Left Tree + Center Real Canvas + Bottom Findings */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Navigation Tree / Layer Manager */}
        <aside className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-panel)]">
          {stageMode === 'schematic' && (
            <>
              <div className="grid grid-cols-3 gap-1 border-b border-[var(--border-subtle)] p-2 text-[11px]">
                {([['components', '器件'], ['nets', '网络'], ['power', '电源/总线']] as const).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setLeftTab(k)}
                    className={`rounded-md py-1 font-medium ${leftTab === k ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'}`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="border-b border-[var(--border-subtle)] p-2">
                <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1">
                  <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                  <input value={leftQuery} onChange={(e) => setLeftQuery(e.target.value)} placeholder="筛选位号或网络..." className="w-full bg-transparent text-[11px] text-[var(--text-primary)] focus:outline-none" />
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-1.5 text-[11px]">
                {leftTab === 'components'
                  ? filteredComponents.map((c) => (
                      <button
                        key={c.designator}
                        type="button"
                        onClick={() => setSelectedDesignator(c.designator === selectedDesignator ? null : c.designator)}
                        className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left ${
                          selectedDesignator === c.designator ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <span className="font-mono font-semibold text-[var(--text-primary)]">{c.designator}</span>
                        <span className="truncate pl-2 text-[10px] text-[var(--text-tertiary)]">{c.partNumber || c.value || ''}</span>
                      </button>
                    ))
                  : filteredNets.map((n) => (
                      <button
                        key={n.name}
                        type="button"
                        onClick={() => setSelectedNet(n.name === selectedNet ? null : n.name)}
                        className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left ${
                          selectedNet === n.name ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <span className="truncate font-mono text-[var(--text-primary)]">{n.name}</span>
                        <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{n.pins?.length ?? 0}p</span>
                      </button>
                    ))}
              </div>
            </>
          )}

          {stageMode === 'pcb' && (
            <div className="flex-1 space-y-4 overflow-y-auto p-3 text-[12px]">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">PCB 图层管理</div>
                <div className="mt-2 space-y-1">
                  {[
                    ['topCopper', 'Top Copper', '#EF4444'],
                    ['bottomCopper', 'Bottom Copper', '#3B82F6'],
                    ['innerCopper', 'Inner Layers', '#F59E0B'],
                    ['solderMask', 'Solder Mask', '#10B981'],
                    ['silkscreen', 'Silkscreen', '#94A3B8'],
                    ['drill', 'Drill / Vias', '#EAB308'],
                    ['outline', 'Board Outline', '#A855F7'],
                  ].map(([k, lbl, col]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setPcbLayers((prev) => ({ ...prev, [k]: !prev[k] }))}
                      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <span className="flex items-center gap-2 text-[var(--text-primary)]">
                        <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: col }} />
                        {lbl}
                      </span>
                      {pcbLayers[k] ? <Eye className="h-3.5 w-3.5 text-[var(--text-secondary)]" /> : <EyeOff className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />}
                    </button>
                  ))}
                </div>
              </div>
              {scan?.snapshot?.pcbRouting && (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2.5 font-mono text-[11px]">
                  <div className="text-[10px] font-semibold text-[var(--text-tertiary)]">PCB 实测统计</div>
                  <div className="mt-1.5 flex justify-between"><span>铜层数</span><span>{scan.snapshot.pcbRouting.copperLayerCount ?? '—'}</span></div>
                  <div className="flex justify-between"><span>走线段</span><span>{scan.snapshot.pcbRouting.totalTraceSegments ?? 0}</span></div>
                  <div className="flex justify-between"><span>过孔数</span><span>{scan.snapshot.pcbRouting.totalVias ?? 0}</span></div>
                </div>
              )}
            </div>
          )}

          {stageMode === 'gerber' && (
            <div className="flex-1 space-y-3 overflow-y-auto p-3 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">CAM 图层文件 ({gerberFiles.length})</span>
                <button type="button" onClick={onImportGerber} className="text-[var(--accent)] hover:underline">导入</button>
              </div>
              {gerberFiles.length === 0 ? (
                <p className="text-[var(--text-secondary)]">尚未导入 Gerber 压缩包或目录。</p>
              ) : (
                gerberFiles.map((f) => {
                  const hidden = Boolean(gerberHidden[f.relativePath]);
                  const opacity = gerberOpacity[f.relativePath] ?? 85;
                  return (
                    <div key={f.relativePath} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: GERBER_ROLE_COLORS[f.role] ?? '#5B8CFF' }} />
                          <span className="truncate font-mono text-[var(--text-primary)]" title={f.relativePath}>{f.relativePath.split(/[/\\]/).pop()}</span>
                        </span>
                        <button type="button" onClick={() => setGerberHidden((p) => ({ ...p, [f.relativePath]: !p[f.relativePath] }))}>
                          {hidden ? <EyeOff className="h-3.5 w-3.5 text-[var(--text-tertiary)]" /> : <Eye className="h-3.5 w-3.5 text-[var(--text-secondary)]" />}
                        </button>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-tertiary)]">
                        <span>{f.role}</span>
                        <span>{f.gerber?.polarity === 'negative' ? 'NEGATIVE (UNKNOWN)' : f.format.toUpperCase()}</span>
                      </div>
                      <input
                        type="range"
                        min={15}
                        max={100}
                        value={opacity}
                        onChange={(e) => setGerberOpacity((p) => ({ ...p, [f.relativePath]: Number(e.target.value) }))}
                        className="mt-1.5 h-1 w-full accent-[var(--accent)]"
                        aria-label={`${f.relativePath} opacity`}
                      />
                    </div>
                  );
                })
              )}
            </div>
          )}
        </aside>

        {/* Center Canvas + Bottom Issue Strip */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Interactive Canvas Container */}
          <div ref={wrapRef} className="relative flex-1 overflow-hidden bg-[var(--canvas-bg)]">
            {useOfficialViewer ? (
              <EasyEdaViewerFrame
                projectPath={projectPath}
                stageMode={stageMode === 'pcb' ? 'pcb' : 'schematic'}
                theme={theme}
                locale={locale}
                highlightDesignators={highlightDesignators}
                locateNonce={locateRequest?.nonce ?? 0}
                onFallbackToCanvas={() => setRenderEngine('canvas')}
              />
            ) : hasRenderableData ? (
              <>
                <canvas
                  ref={canvasRef}
                  onMouseDown={handleCanvasMouseDown}
                  onMouseMove={handleCanvasMouseMove}
                  onMouseUp={() => setDragging(false)}
                  onMouseLeave={() => setDragging(false)}
                  onWheel={handleCanvasWheel}
                  className={measureMode ? 'cursor-crosshair' : dragging ? 'cursor-grabbing' : 'cursor-grab'}
                />
                {/* Floating Liquid Glass Canvas Controls */}
                <div className="liquid-glass-floating absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px]">
                  <button type="button" onClick={() => setZoom((z) => Math.min(12, z * 1.25))} className="rounded-full p-1 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]" title="放大"><ZoomIn className="h-3.5 w-3.5" /></button>
                  <span className="min-w-[42px] text-center font-mono text-[var(--text-secondary)]">{Math.round(zoom * 100)}%</span>
                  <button type="button" onClick={() => setZoom((z) => Math.max(0.25, z * 0.8))} className="rounded-full p-1 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]" title="缩小"><ZoomOut className="h-3.5 w-3.5" /></button>
                  <button type="button" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }} className="rounded-full p-1 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]" title="适配视图"><Maximize2 className="h-3.5 w-3.5" /></button>
                  {stageMode !== 'schematic' && (
                    <button
                      type="button"
                      onClick={() => { setMeasureMode((m) => !m); setMeasurePts([]); }}
                      className={`rounded-full p-1 ${measureMode ? 'bg-[var(--accent)] text-white' : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'}`}
                      title="两点测距"
                    >
                      <Ruler className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {cursorWorld && worldBounds && (
                    <span className="border-l border-[var(--border-subtle)] pl-2 font-mono text-[10px] text-[var(--text-secondary)]">
                      X:{cursorWorld.x.toFixed(1)} Y:{cursorWorld.y.toFixed(1)} {worldBounds.unit}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <div className="flex h-full flex-col items-center justify-center p-8 text-center">
                <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                  {stageMode === 'gerber' ? '尚未加载 Gerber / Excellon 制造文件' : stageMode === 'pcb' ? '当前工程暂无可渲染的 PCB 物理布线数据' : '尚未加载原理图工程'}
                </div>
                <p className="mt-1.5 max-w-[380px] text-[12px] text-[var(--text-secondary)]">
                  OhmWatch 仅使用真实解析的工程网表与几何数据渲染画布，绝不使用静态占位图片替代。
                </p>
                <div className="mt-4 flex items-center gap-2">
                  {stageMode === 'gerber' ? (
                    <button type="button" onClick={onImportGerber} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]">
                      <Upload className="h-3.5 w-3.5" />导入 Gerber ZIP / 目录
                    </button>
                  ) : (
                    <button type="button" onClick={onImportProject} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]">
                      <FolderOpen className="h-3.5 w-3.5" />导入 .epro2 / .eprj3 工程
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Resizable Issue Strip (FAIL / RISK / UNKNOWN / PASS / N/A) */}
          <div style={{ height: bottomHeight }} className="flex shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1.5 text-[11px]">
              <div className="flex items-center gap-1">
                {(['ALL', 'FAIL', 'RISK', 'UNKNOWN', 'PASS', 'NA'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setBottomFilter(k)}
                    className={`rounded-md px-2 py-0.5 font-mono font-medium ${
                      bottomFilter === k ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    {k === 'NA' ? 'N/A' : k}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{filteredBottomFindings.length} 条记录</span>
                <button
                  type="button"
                  onClick={() => setBottomHeight((h) => (h > 140 ? 112 : 220))}
                  className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                >
                  {bottomHeight > 140 ? '收窄' : '展开'}
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
              {filteredBottomFindings.length === 0 ? (
                <div className="py-6 text-center text-[12px] text-[var(--text-secondary)]">当前筛选条件下无阶段问题记录</div>
              ) : (
                filteredBottomFindings.map((f, i) => {
                  const active = selectedFinding?.ruleId === f.ruleId && selectedFinding?.title === f.title;
                  return (
                    <button
                      key={`${f.ruleId}-${i}`}
                      type="button"
                      onClick={() => {
                        onSelectFinding(f);
                        if (f.designators[0]) setSelectedDesignator(f.designators[0]);
                        if (f.nets[0]) setSelectedNet(f.nets[0]);
                      }}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-[12px] ${
                        active ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ConclusionBadge conclusion={f.conclusion ?? (f.severity === 'critical' || f.severity === 'high' ? 'FAIL' : 'RISK')} />
                        <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--accent)]">{f.ruleId}</span>
                        <span className="truncate text-[var(--text-primary)]">{f.title}</span>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-[var(--text-tertiary)]">
                        {f.designators.slice(0, 3).join(', ') || f.gerberLayers?.[0] || '板级'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
