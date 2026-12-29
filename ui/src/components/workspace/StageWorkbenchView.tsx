import { PlainAdvice } from '../PlainAdvice.tsx';
import { CrossProbe } from './CrossProbe.tsx';
import type { Target } from '../../lib/companion.ts';
import { camBounds, camLayers, drawCamLayer } from '../../lib/gerberCanvas.ts';
import { netKind, overviewLimit, schematicLayout, topologyHit } from '../../lib/fallbackSchematicLayout.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Crosshair,
  Check,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  Layers,
  MapPin,
  Maximize2,
  PanelRightClose,
  RotateCcw,
  Ruler,
  Search,
  Sparkles,
  Upload,
  Wrench,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { localizeFindingDisplay, type UiLocale } from '../../lib/i18n.tsx';
import { canonicalFindingConclusion, isAiInferredFinding, partitionFindingsByTier } from '../../lib/findingTiers.ts';
import {
  buildHighlightDesignators,
  formatStageCountSummary,
  resolveScopedFinding,
  summarizeWorkbenchCounts,
} from '../../lib/workbenchMetrics.ts';
import { findingFingerprint } from '../../lib/workbenchCore.ts';
import { SEVERITY_META, type BoardPolicyModel, type Finding, type ReviewStage, type ScanRecord } from '../../types/workbench.ts';
import {
  EasyEdaViewerFrame,
  type SchematicPaperTone,
  type ViewerDocumentItem,
  type ViewerLayerItem,
  type ViewerMarkerItem,
} from './EasyEdaViewerFrame.tsx';
import { FindingEvidenceDrawer } from './FindingEvidenceDrawer.tsx';
import { ConclusionBadge } from './StatusBadge.tsx';
import { rigorBadgeClass } from './autoLabDisplay.ts';

export type WorkbenchStageMode = 'schematic' | 'pcb' | 'gerber';
export type RightRailTab = 'issues' | 'objects' | 'layers' | 'ai';

interface Props {
  compact?: boolean;
  fixedCount?: number;
  stageMode: WorkbenchStageMode;
  theme: 'light' | 'dark';
  locale?: UiLocale;
  projectPath: string;
  scan: ScanRecord | null;
  scanning: boolean;
  planning?: boolean;
  selectedFinding: Finding | null;
  locateRequest: { split?: boolean; boardId?: string; pin?: string; designator?: string; net?: string; coord?: { x: number; y: number }; nonce: number } | null;
  checkedFingerprints: string[];
  hideChecked: boolean;
  activeWaivers: BoardPolicyModel['waivers'];
  rightRailOpen: boolean;
  rightRailTab: RightRailTab;
  onRightRailTabChange: (tab: RightRailTab) => void;
  onToggleRightRail: () => void;
  onSelectFinding: (finding: Finding | null) => void;
  onToggleChecked: (fp: string) => void;
  onToggleHideChecked: () => void;
  onLocateTarget: (target: { designator?: string; net?: string; coord?: { x: number; y: number } }) => void;
  onLocateInEda: (designator: string, finding?: Finding) => void;
  onAskAi: (finding: Finding) => void;
  onWaiveFinding: (finding: Finding, reason: string, alsoRecordFeedback?: boolean) => void;
  onRestoreWaiver: (index: number) => void;
  onRestoreAllWaivers: () => void;
  onCreatePlan: () => void;
  onCopyEvidence: (text: string) => void;
  onFeedback: (finding: Finding) => void;
  onImportProject: () => void;
  onImportGerber: () => void;
  aiSlot?: React.ReactNode;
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

const ROW_IGNORE_PRESETS_ZH = [
  { label: '规则误判', reason: '规则误判，经人工复核无需修改', isFp: true },
  { label: '预期设计', reason: '预期设计，已人工复核确认', isFp: false },
  { label: '外部已处理', reason: '外部主机或前级已处理', isFp: false },
] as const;

const ROW_IGNORE_PRESETS_EN = [
  { label: 'False Positive', reason: 'False positive', isFp: true },
  { label: 'Intentional', reason: 'Intentional design verified', isFp: false },
  { label: 'External', reason: 'Handled externally on host', isFp: false },
] as const;

export function StageWorkbenchView({
  compact = false,
  fixedCount = 0,
  stageMode,
  theme,
  locale = 'zh',
  projectPath,
  scan: projectScan,
  scanning,
  planning = false,
  selectedFinding,
  locateRequest,
  checkedFingerprints,
  hideChecked,
  activeWaivers,
  rightRailOpen,
  rightRailTab,
  onRightRailTabChange,
  onToggleRightRail,
  onSelectFinding,
  onToggleChecked,
  onToggleHideChecked,
  onLocateTarget,
  onLocateInEda,
  onAskAi,
  onWaiveFinding,
  onRestoreWaiver,
  onRestoreAllWaivers,
  onCreatePlan,
  onCopyEvidence,
  onFeedback,
  onImportProject,
  onImportGerber,
  aiSlot,
}: Props) {
  const en = locale === 'en';
  const dockList = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);
  const [anchor, setAnchor] = useState<Target>({});
  const [preview, setPreview] = useState(false);
  const [boardId, setBoardId] = useState<string>();
  const boards = stageMode === 'gerber' ? undefined : projectScan?.snapshot?.boards;
  const board = boards?.find(b => b.boardId === (locateRequest?.boardId ?? selectedFinding?.boardId ?? boardId)) ?? boards?.[0];
  const scan = useMemo(() => projectScan && board
    ? { ...projectScan, snapshot: board, findings: projectScan.findings.filter(f => f.boardId === board.boardId) }
    : projectScan, [projectScan, board]);
  useEffect(() => {
    if (board) setBoardId(board.boardId);
  }, [board]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const issuesTabRef = useRef<HTMLButtonElement>(null);
  const evidenceRef = useRef<HTMLDivElement>(null);
  const evidenceSplitterRef = useRef<HTMLDivElement>(null);

  // Fallback canvas state (Gerber or viewer error fallback)
  const [viewerFallback, setViewerFallback] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const [cursorWorld, setCursorWorld] = useState<{ x: number; y: number } | null>(null);
  const [measureMode, setMeasureMode] = useState(false);
  const [measurePts, setMeasurePts] = useState<Array<{ x: number; y: number }>>([]);

  // Official viewer bridge states
  const [viewerDocs, setViewerDocs] = useState<ViewerDocumentItem[]>([]);
  const [activeDocNodeId, setActiveDocNodeId] = useState<string | null>(null);
  const [viewerLayers, setViewerLayers] = useState<ViewerLayerItem[]>([]);
  const [layerToggleCmd, setLayerToggleCmd] = useState<{ id: string; visible: boolean; nonce: number } | null>(null);
  const [viewerZoomPct, setViewerZoomPct] = useState<number>(100);
  const [zoomCommand, setZoomCommand] = useState<{ kind: 'in' | 'out' | 'fit'; nonce: number } | null>(null);
  const [paperTone, setPaperTone] = useState<SchematicPaperTone>('paper');
  const [showMarkers, setShowMarkers] = useState(true);
  const [canvasSelected, setCanvasSelected] = useState<{ designator: string; label?: string } | null>(null);
  const [internalLocateNonce, setInternalLocateNonce] = useState(0);

  // Resizable right rail & master-detail vertical split
  const [railWidth, setRailWidth] = useState(410);
  const [draggingRail, setDraggingRail] = useState(false);
  const [splitPct, setSplitPct] = useState(38);
  const [draggingSplit, setDraggingSplit] = useState(false);

  // Right rail filters & inline quick-ignore state
  const [objTab, setObjTab] = useState<'components' | 'nets' | 'power'>('components');
  const [objQuery, setObjQuery] = useState('');
  const [selectedDesignator, setSelectedDesignator] = useState<string | null>(null);
  const [selectedNet, setSelectedNet] = useState<string | null>(null);
  const [issueFilter, setIssueFilter] = useState<'ALL' | 'FAIL' | 'RISK' | 'UNKNOWN' | 'PASS' | 'NA'>('ALL');
  const [showAdvisoriesDrawer, setShowAdvisoriesDrawer] = useState(false);
  const [rowIgnoreFp, setRowIgnoreFp] = useState<string | null>(null);
  const [rowIgnoreReason, setRowIgnoreReason] = useState('');
  const [waiversOpen, setWaiversOpen] = useState(false);

  // Fallback PCB Layer visibility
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

  // Reset fallback flag & transient canvas states when switching project
  useEffect(() => {
    setViewerFallback(false);
    setActiveDocNodeId(null);
    setViewerDocs([]);
    setViewerLayers([]);
    setCanvasSelected(null);
    setSelectedDesignator(null);
    setSelectedNet(null);
    setRowIgnoreFp(null);
    setRowIgnoreReason('');
    setWaiversOpen(false);
  }, [projectPath]);

  // Auto-fallback 'layers' tab -> 'issues' on schematic stage
  useEffect(() => {
    if (stageMode === 'schematic' && rightRailTab === 'layers') {
      onRightRailTabChange('issues');
    }
    if (stageMode === 'gerber' && rightRailTab === 'objects') {
      onRightRailTabChange('issues');
    }
  }, [stageMode, rightRailTab, onRightRailTabChange]);

  const components = scan?.snapshot?.components ?? [];
  const nets = scan?.snapshot?.nets ?? [];
  const packageFiles = scan?.snapshot?.gerberData?.packageData?.files;
  const gerberFiles = useMemo(() => camLayers(packageFiles ?? []), [packageFiles]);
  const hideAuxiliary = gerberFiles.some(f => f.role !== 'other');
  useEffect(() => {
    setGerberHidden({});
    setGerberOpacity({});
  }, [projectScan?.scanId]);
  const checkedSet = useMemo(() => new Set(checkedFingerprints), [checkedFingerprints]);

  const stageFindings = useMemo(() => {
    const all = scan?.findings ?? [];
    return all
      .filter((f) => {
        const st = f.stage ?? 'SCH';
        if (stageMode === 'schematic') return st === 'SCH';
        if (stageMode === 'pcb') return st === 'PCB' || st === 'SYNC';
        return st === 'GBR' || st === 'SYNC';
      })
      .sort((a, b) => (SEVERITY_META[a.severity]?.order ?? 9) - (SEVERITY_META[b.severity]?.order ?? 9));
  }, [scan, stageMode]);

  const statusCounts = useMemo(() => {
    const c = { ALL: stageFindings.length, FAIL: 0, RISK: 0, UNKNOWN: 0, PASS: 0, NA: 0 };
    for (const f of stageFindings) c[canonicalFindingConclusion(f)] += 1;
    return c;
  }, [stageFindings]);

  const stageCode: ReviewStage = stageMode === 'pcb' ? 'PCB' : stageMode === 'gerber' ? 'GBR' : 'SCH';

  const checkedInStage = useMemo(
    () => stageFindings.filter((f) => checkedSet.has(findingFingerprint(f))).length,
    [stageFindings, checkedSet],
  );
  const autoFixableCount = useMemo(
    () => stageFindings.filter((f) => f.autoFixable).length,
    [stageFindings],
  );

  const uncheckedStageFindings = useMemo(
    () => stageFindings.filter((f) => !(hideChecked && checkedSet.has(findingFingerprint(f)))),
    [stageFindings, hideChecked, checkedSet],
  );

  const tieredStageFindings = useMemo(
    () => partitionFindingsByTier(uncheckedStageFindings),
    [uncheckedStageFindings],
  );

  const visibleFindings = useMemo(() => {
    if (compact) return uncheckedStageFindings.filter(f => !['NA', 'PASS'].includes(canonicalFindingConclusion(f)));
    if (issueFilter === 'ALL') {
      return [...tieredStageFindings.hardFails, ...tieredStageFindings.aiInferred];
    }
    return uncheckedStageFindings.filter((f) => canonicalFindingConclusion(f) === issueFilter);
  }, [compact, issueFilter, tieredStageFindings, uncheckedStageFindings]);

  const advisoryDrawerFindings = useMemo(
    () => (issueFilter === 'ALL' ? tieredStageFindings.advisoriesAndNotices : []),
    [issueFilter, tieredStageFindings.advisoriesAndNotices],
  );

  const issueDesignators = useMemo(() => {
    const map = new Map<string, { severity: 'fail' | 'risk' | 'unknown'; count: number; title: string; ruleId: string }>();
    const markerSource =
      issueFilter === 'ALL' && !showAdvisoriesDrawer
        ? [...tieredStageFindings.hardFails, ...tieredStageFindings.aiInferred]
        : uncheckedStageFindings;
    for (const f of markerSource) {
      const { title } = localizeFindingDisplay(f, locale);
      const c = canonicalFindingConclusion(f);
      const sev: 'fail' | 'risk' | 'unknown' = c === 'FAIL' ? 'fail' : c === 'RISK' ? 'risk' : 'unknown';
      for (const raw of f.designators) {
        const d = raw.trim().toUpperCase();
        if (!d) continue;
        const prev = map.get(d);
        if (!prev) {
          map.set(d, { severity: sev, count: 1, title, ruleId: f.ruleId });
        } else {
          prev.count += 1;
          if (sev === 'fail' || (sev === 'risk' && prev.severity === 'unknown')) {
            prev.severity = sev;
            prev.title = title;
            prev.ruleId = f.ruleId;
          }
        }
      }
    }
    return map;
  }, [issueFilter, showAdvisoriesDrawer, tieredStageFindings, uncheckedStageFindings, locale]);

  const viewerMarkers = useMemo<ViewerMarkerItem[]>(
    () => [...issueDesignators.entries()].map(([designator, v]) => ({ designator, ...v })),
    [issueDesignators],
  );

  const workbenchCounts = useMemo(
    () => summarizeWorkbenchCounts(projectScan?.findings ?? [], stageFindings, viewerMarkers.length),
    [projectScan?.findings, stageFindings, viewerMarkers.length],
  );
  const stageCountSummaryText = useMemo(
    () => formatStageCountSummary(stageCode, workbenchCounts, locale),
    [stageCode, workbenchCounts, locale],
  );

  const worldBoundsRef = useRef<{ minX: number; minY: number; maxX: number; maxY: number; unit: string } | null>(null);

  const findingCoord = (f: Finding | null | undefined): { x: number; y: number } | null => {
    const r = f?.pcbRegion;
    if (r && typeof r === 'object' && Number.isFinite(r.x) && Number.isFinite(r.y)) return { x: r.x, y: r.y };
    return null;
  };

  const centerOnWorldCoord = useCallback(
    (coord: { x: number; y: number }, targetZoom = 2.5) => {
      const wrap = wrapRef.current;
      const wb = worldBoundsRef.current;
      if (!wrap || !wb) return;
      const rect = wrap.getBoundingClientRect();
      const bw = Math.max(1, wb.maxX - wb.minX);
      const bh = Math.max(1, wb.maxY - wb.minY);
      const nextZoom = Math.max(0.25, Math.min(12, targetZoom));
      const scale = Math.min((rect.width - 72) / bw, (rect.height - 72) / bh) * nextZoom;
      const midX = (wb.minX + wb.maxX) / 2;
      const midY = (wb.minY + wb.maxY) / 2;
      setZoom(nextZoom);
      setPan({
        x: -(coord.x - midX) * scale,
        y: stageMode === 'schematic' ? -(coord.y - midY) * scale : (coord.y - midY) * scale,
      });
    },
    [stageMode],
  );

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setMeasurePts([]);
    setAnchor({});
    setSelectedNet(null);
    setSelectedDesignator(null);
    setCanvasSelected(null);
    setRowIgnoreFp(null);
    setRowIgnoreReason('');
    setWaiversOpen(false);
  }, [stageMode, projectScan?.scanId, board?.boardId]);

  useEffect(() => {
    if (!locateRequest) return;
    const { designator, net, pin, coord } = locateRequest;
    if (locateRequest.split) setSplit(true);
    setAnchor({ designator, net, pin });
    setPreview(true);
    setSelectedDesignator(designator?.toUpperCase() ?? null);
    setSelectedNet(net || null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    const pad = pin && scan?.snapshot?.pcbPads?.find(p => p.designator === designator && p.pinNumber === pin);
    const point = pad ? { x: pad.xMil, y: pad.yMil } : coord;
    if (!point) return;
    const frame = requestAnimationFrame(() => centerOnWorldCoord(point, 3));
    return () => cancelAnimationFrame(frame);
  }, [locateRequest, centerOnWorldCoord, scan]);

  // Only inspect evidence belonging to this stage and board.
  const scopedSelectedFinding = useMemo(
    () => resolveScopedFinding(selectedFinding, stageFindings, board?.boardId),
    [selectedFinding, stageFindings, board?.boardId],
  );

  // The embedded viewer locates by designator only. Use the scoped canvas when references repeat.
  const useOfficialViewer =
    !board &&
    stageMode !== 'gerber' &&
    !viewerFallback && !locateRequest?.net && !locateRequest?.pin &&
    Boolean(projectPath.trim()) &&
    Boolean(scan);

  const highlightDesignators = useMemo(
    () => buildHighlightDesignators(selectedDesignator, scopedSelectedFinding),
    [selectedDesignator, scopedSelectedFinding],
  );

  const selectedFp = scopedSelectedFinding ? findingFingerprint(scopedSelectedFinding) : '';
  const effectiveLocateNonce = (locateRequest?.nonce ?? 0) + internalLocateNonce;

  const closeEvidence = useCallback(() => {
    const focused = document.activeElement;
    if (evidenceRef.current?.contains(focused) || evidenceSplitterRef.current === focused) {
      (rowRefs.current.get(selectedFp) ?? issuesTabRef.current)?.focus();
    }
    onSelectFinding(null);
  }, [onSelectFinding, selectedFp]);

  const focusFinding = useCallback(
    (f: Finding) => {
      onSelectFinding(f);
      setRowIgnoreFp(null);
      if (compact) setPreview(true);
      setAnchor({ designator: f.designators[0], net: f.nets[0] });
      setSelectedDesignator(f.designators[0]?.toUpperCase() ?? null);
      setSelectedNet(f.nets[0] ?? null);
      const coord = findingCoord(f);
      if (coord && stageMode === 'gerber') requestAnimationFrame(() => centerOnWorldCoord(coord, 2.5));
      setInternalLocateNonce((n) => n + 1);
    },
    [compact, onSelectFinding, stageMode, centerOnWorldCoord],
  );

  useEffect(() => {
    if (compact && selectedFp) {
      dockList.current?.querySelector('[aria-expanded=true]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [compact, selectedFp]);

  // Keyboard triage: J/K/ArrowDown/ArrowUp step findings & auto-zoom, I opens quick-ignore, Esc closes
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (scanning || document.querySelector('dialog[open]') || !rightRailOpen || rightRailTab !== 'issues') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === 'Escape') {
        if (rowIgnoreFp) {
          setRowIgnoreFp(null);
        } else if (scopedSelectedFinding) {
          closeEvidence();
        }
        return;
      }
      if ((e.key === 'i' || e.key === 'I') && scopedSelectedFinding) {
        e.preventDefault();
        const fp = findingFingerprint(scopedSelectedFinding);
        setRowIgnoreFp((prev) => (prev === fp ? null : fp));
        setRowIgnoreReason('');
        return;
      }
      if (visibleFindings.length === 0) return;
      if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
        e.preventDefault();
        const idx = scopedSelectedFinding
          ? visibleFindings.findIndex((f) => findingFingerprint(f) === selectedFp)
          : -1;
        const nextIdx = Math.min(visibleFindings.length - 1, idx + 1);
        const next = visibleFindings[nextIdx];
        if (next) {
          focusFinding(next);
          rowRefs.current.get(findingFingerprint(next))?.scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
        e.preventDefault();
        const idx = scopedSelectedFinding
          ? visibleFindings.findIndex((f) => findingFingerprint(f) === selectedFp)
          : visibleFindings.length;
        const prevIdx = Math.max(0, idx - 1);
        const prev = visibleFindings[prevIdx];
        if (prev) {
          focusFinding(prev);
          rowRefs.current.get(findingFingerprint(prev))?.scrollIntoView({ block: 'nearest' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [scanning, rightRailOpen, rightRailTab, visibleFindings, scopedSelectedFinding, selectedFp, rowIgnoreFp, closeEvidence, focusFinding]);

  // Drag-resize right rail width
  useEffect(() => {
    if (!draggingRail) return;
    const onMove = (e: MouseEvent) => {
      const next = Math.max(320, Math.min(580, window.innerWidth - e.clientX));
      setRailWidth(next);
    };
    const onUp = () => setDraggingRail(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingRail]);

  // Drag-resize Master-Detail vertical split
  useEffect(() => {
    if (!draggingSplit) return;
    const onMove = (e: MouseEvent) => {
      const rect = railRef.current?.getBoundingClientRect();
      if (!rect) return;
      const bodyTop = rect.top + 100;
      const bodyH = Math.max(200, rect.bottom - bodyTop);
      const pct = ((e.clientY - bodyTop) / bodyH) * 100;
      setSplitPct(Math.max(22, Math.min(72, pct)));
    };
    const onUp = () => setDraggingSplit(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingSplit]);

  const topology = !useOfficialViewer && stageMode === 'schematic';
  const schLayout = useMemo(
    () => topology ? schematicLayout(components, nets, selectedNet) : schematicLayout([], [], null),
    [topology, components, nets, selectedNet],
  );
  const focused = schLayout.routes.find(r => r.active);
  const selectedBox = schLayout.byDes.get(selectedDesignator ?? '');
  const sectionNames = en ? ['Power', 'Core', 'Connectors', 'Discrete / passive'] : ['电源 / 稳压', '核心芯片', '接口 / 连接器', '分立 / 无源'];
  const netColors = { power: '#D97706', ground: '#0D9488', signal: '#8696AD' };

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
    return camBounds(gerberFiles);
  }, [stageMode, schLayout, scan, gerberFiles]);
  worldBoundsRef.current = worldBounds;

  const hasRenderableData =
    (stageMode === 'schematic' && (components.length > 0 || schLayout.boxes.length > 0)) ||
    (stageMode === 'pcb' && Boolean(worldBounds)) ||
    (stageMode === 'gerber' && gerberFiles.length > 0 && Boolean(worldBounds));

  // Pan is in screen pixels. Keep the same board point centered when the pane resizes.
  const camFit = useRef<number | null>(null);
  // Fallback HTML5 Canvas renderer (Gerber CAM or viewer fallback)
  useEffect(() => {
    if (stageMode !== 'gerber' || scanning || !hasRenderableData) camFit.current = null;
    if (useOfficialViewer) return;
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !hasRenderableData || !worldBounds) return;

    const render = () => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width <= 72 || rect.height <= 72) return;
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
      ctx.fillStyle = isDark ? '#0A0D12' : '#F6F8FB';
      ctx.fillRect(0, 0, cw, ch);

      ctx.fillStyle = isDark ? 'rgba(150,162,178,0.12)' : 'rgba(28,36,48,0.08)';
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
      const margin = topology && compact ? 12 : 72;
      const fitScale = Math.min((cw - margin) / bw, (ch - margin) / bh);
      if (stageMode === 'gerber' && fitScale > 0) {
        const previous = camFit.current;
        camFit.current = fitScale;
        if (previous && previous !== fitScale && (pan.x || pan.y)) {
          const ratio = fitScale / previous;
          setPan({ x: pan.x * ratio, y: pan.y * ratio });
          return;
        }
      }
      const scale = fitScale * zoom;
      const cx = cw / 2 + pan.x;
      const cy = ch / 2 + pan.y;
      const midX = (worldBounds.minX + worldBounds.maxX) / 2;
      const midY = (worldBounds.minY + worldBounds.maxY) / 2;
      const toX = (wx: number) => cx + (wx - midX) * scale;
      const toY = (wy: number) =>
        stageMode === 'schematic' ? cy + (wy - midY) * scale : cy - (wy - midY) * scale;

      if (stageMode === 'schematic') {
        for (const route of schLayout.routes) {
          const highlight = route.active || (!focused && scopedSelectedFinding?.nets.includes(route.name));
          ctx.globalAlpha = highlight ? 1 : focused ? 0.12 : 0.6;
          ctx.strokeStyle = ctx.fillStyle = highlight ? (isDark ? '#5B8CFF' : '#386DE8') : netColors[route.kind];
          ctx.lineWidth = highlight ? 2.4 : 1;
          ctx.beginPath();
          for (const [a, b] of route.segments) {
            ctx.moveTo(toX(a.x), toY(a.y));
            ctx.lineTo(toX(b.x), toY(b.y));
          }
          ctx.stroke();
          for (const port of route.ports) {
            ctx.beginPath();
            ctx.arc(toX(port.x), toY(port.y - 2), Math.min(highlight ? 4 : 3, 4 * scale), 0, 2 * Math.PI);
            ctx.fill();
            if (locateRequest?.pin && port.pin.designator === locateRequest.designator && port.pin.pinNumber === locateRequest.pin) {
              ctx.beginPath();
              ctx.arc(toX(port.x), toY(port.y), 6, 0, 2 * Math.PI);
              ctx.stroke();
            }
          }
        }
        let lastSection = -1;
        for (const b of schLayout.boxes) {
          const sx = toX(b.x);
          const sy = toY(b.y);
          const sw = b.w * scale;
          const sh = b.h * scale;
          ctx.globalAlpha = 1;
          if (lastSection !== b.category && sw > 38 && scale > 0.75) {
            ctx.fillStyle = isDark ? '#96A2B2' : '#687487';
            ctx.font = `${Math.min(14, 13 * scale)}px sans-serif`;
            ctx.fillText(sectionNames[b.category], sx, toY(b.y - 62));
            lastSection = b.category;
          }
          const related = focused && b.names.has(focused.name);
          if (focused && !related) ctx.globalAlpha = 0.32;
          const isSel = related || selectedDesignator === b.comp.designator.toUpperCase() || (scopedSelectedFinding?.designators.includes(b.comp.designator) ?? false);
          const issue = issueDesignators.get(b.comp.designator.toUpperCase());
          ctx.fillStyle = isDark ? '#161B24' : '#FFFFFF';
          ctx.strokeStyle = isSel
            ? isDark ? '#5B8CFF' : '#386DE8'
            : issue?.severity === 'fail'
              ? isDark ? '#F87171' : '#D92D20'
              : issue?.severity === 'risk'
                ? isDark ? '#FBBF24' : '#C25E00'
                : isDark ? '#242B37' : '#CBD5E1';
          ctx.lineWidth = isSel ? 2.2 : issue ? 1.6 : 1;
          ctx.beginPath();
          ctx.roundRect(sx, sy, sw, sh, Math.max(4, 6 * scale));
          ctx.fill();
          ctx.stroke();
          if (sw > 36 && sh >= 13) {
            ctx.fillStyle = isDark ? '#E8EDF5' : '#1C2430';
            ctx.font = `600 ${Math.max(9, Math.min(13, 11 * scale))}px "SF Mono", Consolas, monospace`;
            ctx.fillText(b.comp.designator, sx + 8 * scale, sy + Math.max(11, 18 * scale), sw - 16 * scale);
            if (sh < 30) continue;
            ctx.fillStyle = isDark ? '#96A2B2' : '#687487';
            ctx.font = `${Math.max(8, Math.min(11, 9.5 * scale))}px -apple-system, Segoe UI, sans-serif`;
            ctx.fillText(b.comp.partNumber || b.comp.value || b.comp.displayName || '', sx + 8 * scale, sy + 38 * scale, sw - 16 * scale);
          }
        }
        ctx.globalAlpha = 1;
      } else if (stageMode === 'pcb') {
        const snap = scan?.snapshot;
        if (pcbLayers.outline && snap?.pcbBoardOutlineMil) {
          const ob = snap.pcbBoardOutlineMil;
          ctx.strokeStyle = '#A855F7';
          ctx.lineWidth = 1.6;
          ctx.strokeRect(toX(ob.minX), toY(ob.maxY), (ob.maxX - ob.minX) * scale, (ob.maxY - ob.minY) * scale);
        }
        for (const area of snap?.pcbCopperAreas ?? []) {
          if (!area.bboxMil) continue;
          if (area.layer === 1 && !pcbLayers.topCopper) continue;
          if (area.layer === 2 && !pcbLayers.bottomCopper) continue;
          if (area.layer > 2 && !pcbLayers.innerCopper) continue;
          ctx.fillStyle = area.layer === 1 ? 'rgba(239,68,68,0.12)' : area.layer === 2 ? 'rgba(59,130,246,0.12)' : 'rgba(245,158,11,0.10)';
          const bb = area.bboxMil;
          ctx.fillRect(toX(bb.minX), toY(bb.maxY), (bb.maxX - bb.minX) * scale, (bb.maxY - bb.minY) * scale);
        }
        for (const seg of (snap?.pcbTraceSegments ?? []).slice(0, 15000)) {
          if (seg.layer === 1 && !pcbLayers.topCopper) continue;
          if (seg.layer === 2 && !pcbLayers.bottomCopper) continue;
          if (seg.layer > 2 && !pcbLayers.innerCopper) continue;
          const isHl = selectedNet === seg.net || (scopedSelectedFinding?.nets.includes(seg.net) ?? false);
          ctx.strokeStyle = isHl ? '#23B8A5' : seg.layer === 1 ? '#EF4444' : seg.layer === 2 ? '#3B82F6' : '#F59E0B';
          ctx.lineWidth = Math.max(1, (seg.widthMil || 6) * scale * (isHl ? 1.5 : 1));
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(toX(seg.x1Mil), toY(seg.y1Mil));
          ctx.lineTo(toX(seg.x2Mil), toY(seg.y2Mil));
          ctx.stroke();
        }
        for (const pad of (snap?.pcbPads ?? []).slice(0, 8000)) {
          const samePart = selectedDesignator === pad.designator.toUpperCase();
          const isHl = locateRequest?.pin ? samePart && locateRequest.pin === pad.pinNumber : samePart || selectedNet === pad.net;
          ctx.fillStyle = isHl ? '#23B8A5' : pad.layer === 2 ? '#60A5FA' : '#F87171';
          const pw = Math.max(2.5, (pad.padWidthMil || 24) * scale);
          const ph = Math.max(2.5, (pad.padHeightMil || 24) * scale);
          ctx.fillRect(toX(pad.xMil) - pw / 2, toY(pad.yMil) - ph / 2, pw, ph);
        }
        if (pcbLayers.drill) {
          for (const via of (snap?.pcbVias ?? []).slice(0, 5000)) {
            const vx = toX(via.xMil);
            const vy = toY(via.yMil);
            ctx.fillStyle = '#EAB308';
            ctx.beginPath();
            ctx.arc(vx, vy, Math.max(2, (via.diameterMil / 2) * scale), 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = isDark ? '#0A0D12' : '#FFFFFF';
            ctx.beginPath();
            ctx.arc(vx, vy, Math.max(1, (via.holeDiameterMil / 2) * scale), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        if (pcbLayers.silkscreen) {
          ctx.fillStyle = isDark ? 'rgba(232,237,245,0.75)' : 'rgba(28,36,48,0.75)';
          ctx.font = '600 10px "SF Mono", Consolas, monospace';
          for (const comp of (snap?.pcbComponents ?? []).slice(0, 400)) {
            ctx.fillText(comp.designator, toX(comp.xMil) + 4, toY(comp.yMil) - 4);
          }
        }
      } else {
        const hlLayers = new Set(scopedSelectedFinding?.stage === 'GBR' ? (scopedSelectedFinding.gerberLayers ?? []) : []);
        for (const f of gerberFiles) {
          const isHlLayer = hlLayers.has(f.relativePath);
          if (!isHlLayer && (gerberHidden[f.relativePath] ?? (hideAuxiliary && f.role === 'other'))) continue;
          const baseAlpha = (gerberOpacity[f.relativePath] ?? (f.role.startsWith('copper_') ? 55 : 85)) / 100;
          ctx.globalAlpha = hlLayers.size > 0 ? (isHlLayer ? Math.max(baseAlpha, 0.95) : baseAlpha * 0.32) : baseAlpha;
          const color = GERBER_ROLE_COLORS[f.role] ?? '#5B8CFF';
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          drawCamLayer(ctx, f, toX, toY, scale);
        }
        ctx.globalAlpha = 1;
        const coord = scopedSelectedFinding?.stage === 'GBR' ? findingCoord(scopedSelectedFinding) : null;
        if (coord) {
          const tx = toX(coord.x);
          const ty = toY(coord.y);
          const accent = scopedSelectedFinding?.conclusion === 'FAIL' ? '#EF4444' : '#F59E0B';
          ctx.strokeStyle = accent;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(tx, ty, 12, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(tx - 18, ty);
          ctx.lineTo(tx - 6, ty);
          ctx.moveTo(tx + 6, ty);
          ctx.lineTo(tx + 18, ty);
          ctx.moveTo(tx, ty - 18);
          ctx.lineTo(tx, ty - 6);
          ctx.moveTo(tx, ty + 6);
          ctx.lineTo(tx, ty + 18);
          ctx.stroke();
          ctx.fillStyle = accent;
          ctx.font = '600 11px "SF Mono", Consolas, monospace';
          ctx.fillText(`(${coord.x.toFixed(2)}, ${coord.y.toFixed(2)}) mm`, tx + 16, ty - 10);
        }
      }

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
    scanning,
    compact,
    locateRequest,
    useOfficialViewer,
    theme,
    stageMode,
    hasRenderableData,
    worldBounds,
    zoom,
    pan,
    schLayout,
    en,
    selectedDesignator,
    selectedNet,
    scopedSelectedFinding,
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
      scale,
      x: midX + (sx - cx) / scale,
      y: stageMode === 'schematic' ? midY + (sy - cy) / scale : midY - (sy - cy) / scale,
    };
  };

  const handleCanvasMouseDown = (e: React.MouseEvent) => {
    if (measureMode && !topology) {
      const pt = screenToWorld(e.clientX, e.clientY);
      if (pt) setMeasurePts((prev) => (prev.length >= 2 ? [pt] : [...prev, pt]));
      return;
    }
    setDragging(true);
    dragStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pt = screenToWorld(e.clientX, e.clientY);
    if (pt) setCursorWorld(pt);
    if (topology && pt && !dragging) {
      const box = boxAt(pt);
      e.currentTarget.title = box ? [box.comp.designator, box.comp.partNumber, box.comp.value, box.comp.displayName, ...box.names].filter(Boolean).join(' · ')
        : topologyHit(schLayout, pt, Math.min(6, 5 / pt.scale)) ?? '';
    }
    if (!dragging) return;
    setPan({
      x: dragStartRef.current.panX + (e.clientX - dragStartRef.current.x),
      y: dragStartRef.current.panY + (e.clientY - dragStartRef.current.y),
    });
  };

  const boxAt = (p: { x: number; y: number }) => schLayout.boxes.find(
    b => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h,
  );

  const openObjects = (tab: 'components' | 'nets') => {
    if (!rightRailOpen) onToggleRightRail();
    onRightRailTabChange('objects');
    setObjTab(tab);
    setObjQuery('');
  };

  const selectTopology = (e: React.MouseEvent) => {
    const start = dragStartRef.current;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
    const pt = screenToWorld(e.clientX, e.clientY);
    if (!pt) return;
    const box = boxAt(pt);
    const name = topologyHit(schLayout, pt, Math.min(6, 5 / pt.scale));
    if (name !== undefined) {
      setSelectedNet(name);
      openObjects('nets');
    } else if (box) {
      setSelectedDesignator(box.comp.designator.toUpperCase());
      openObjects('components');
    }
  };

  const handleCanvasWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setZoom((z) => Math.max(0.25, Math.min(12, z * factor)));
  };

  const filteredComponents = useMemo(() => {
    const q = objQuery.trim().toLowerCase();
    if (!q) return components;
    return components.filter((c) => `${c.designator} ${c.partNumber ?? ''} ${c.value ?? ''}`.toLowerCase().includes(q));
  }, [components, objQuery]);

  const filteredNets = useMemo(() => {
    const q = objQuery.trim().toLowerCase();
    const list = objTab === 'power'
      ? nets.filter((n) => netKind(n.name) !== 'signal' || /^(i2c|sda|scl|spi|uart|tx|rx|usb|can)/i.test(n.name))
      : nets;
    if (!q) return list;
    return list.filter((n) => n.name.toLowerCase().includes(q));
  }, [nets, objTab, objQuery]);

  const handleZoomAction = (kind: 'in' | 'out' | 'fit') => {
    if (useOfficialViewer) {
      setZoomCommand({ kind, nonce: Date.now() });
    } else if (kind === 'in') {
      setZoom((z) => Math.min(12, z * 1.25));
    } else if (kind === 'out') {
      setZoom((z) => Math.max(0.25, z * 0.8));
    } else {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    }
  };

  const handleMarkerClick = useCallback(
    (designator: string) => {
      const upper = designator.toUpperCase();
      setSelectedDesignator(upper);
      const match = stageFindings.find((f) => f.designators.some((d) => d.toUpperCase() === upper));
      if (match) {
        onSelectFinding(match);
        if (!rightRailOpen) onToggleRightRail();
        onRightRailTabChange('issues');
        rowRefs.current.get(findingFingerprint(match))?.scrollIntoView({ block: 'nearest' });
      }
    },
    [stageFindings, onSelectFinding, rightRailOpen, onToggleRightRail, onRightRailTabChange],
  );

  const handleCanvasSelect = useCallback(
    (designator: string | null, label?: string, programmatic?: boolean) => {
      if (!designator) {
        setCanvasSelected(null);
        return;
      }
      const upper = designator.toUpperCase();
      setCanvasSelected({ designator: upper, label });
      if (programmatic) return;
      setSelectedDesignator(upper);
      const match = stageFindings.find((f) => f.designators.some((d) => d.toUpperCase() === upper));
      if (match && rightRailTab === 'issues') {
        onSelectFinding(match);
      }
    },
    [stageFindings, rightRailTab, onSelectFinding],
  );

  const rowPresets = en ? ROW_IGNORE_PRESETS_EN : ROW_IGNORE_PRESETS_ZH;
  const selectedCompIssues = canvasSelected
    ? stageFindings.filter((f) => f.designators.some((d) => d.toUpperCase() === canvasSelected.designator)).length
    : 0;

  if (scanning) {
    return (
      <section aria-busy="true" className="glass-chrome scan-card m-auto w-full max-w-lg p-8">
        <h2 className="text-base font-semibold">{en ? 'Reviewing the board…' : '正在审查工程…'}</h2>
        <p className="mt-2 text-sm text-[var(--text-secondary)]">{en ? 'Findings will appear when the scan finishes.' : '扫描完成后，这里将显示问题和定位证据。'}</p>
        <div aria-hidden="true" className="mt-6 space-y-3 motion-safe:animate-pulse">
          <div className="h-32 rounded-lg bg-[var(--border-subtle)]" />
          <div className="h-3 w-4/5 rounded bg-[var(--border-subtle)]" />
          <div className="h-3 w-3/5 rounded bg-[var(--border-subtle)]" />
        </div>
      </section>
    );
  }

  return (
    <div data-compact={compact} data-preview={preview} className="review-stage flex h-full min-h-0 w-full overflow-hidden bg-[var(--bg-main)]">
      {compact && <div className="dock-meter">
        <strong>{en ? 'Blockers' : '阻断'} {statusCounts.FAIL}</strong>
        <span>{en ? 'Risk' : '风险'} {statusCounts.RISK}</span>
        <span>{en ? 'Unknown' : '未知'} {statusCounts.UNKNOWN}</span>
        {fixedCount > 0 && <span>{en ? 'Fixed' : '已修复'} {fixedCount}</span>}
        <span>{en ? 'Checked' : '已核对'} {checkedInStage}/{stageFindings.length}</span>
        <button aria-pressed={hideChecked} onClick={onToggleHideChecked}>{en ? 'Open only' : '仅看未修'}</button>
        <button onClick={() => onRightRailTabChange('ai')}>AI</button>
        <button aria-pressed={preview} onClick={() => setPreview(v => !v)}>{en ? 'Preview' : '预览'}</button>
      </div>}
      {split && scan?.snapshot && <CrossProbe
        board={scan.snapshot.boards?.length === 1 ? scan.snapshot.boards[0] : scan.snapshot}
        cam={projectScan?.snapshot?.gerberData ?? scan.snapshot.gerberData} en={en} startCam={stageMode === 'gerber'}
        target={anchor} choose={target => {
          setAnchor(target);
          setSelectedDesignator(target.designator?.toUpperCase() ?? null);
          setSelectedNet(target.net ?? null);
        }} close={() => setSplit(false)} />}
      {/* Board preview */}
      <div hidden={split && Boolean(scan?.snapshot)} className="board-pane flex min-w-0 flex-1 flex-col overflow-hidden" data-cam={stageMode === 'gerber' && hasRenderableData}>
        {topology && hasRenderableData && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
            <strong>{en ? 'Simplified topology (not the original schematic)' : '简化拓扑视图（非原版图纸）'}</strong>
            <span>{en ? `${nets.length} nets · ${components.length} parts · ${schLayout.omitted} pin connections omitted`
              : `${nets.length} 个网络 · ${components.length} 个器件 · 省略 ${schLayout.omitted} 个引脚连接`}</span>
            {(['power', 'ground', 'signal'] as const).map((kind, i) => (
              <span key={kind}><span style={{ color: netColors[kind] }}>●</span> {en ? kind : ['电源', '地', '信号'][i]}</span>
            ))}
            <button type="button" className="break-all text-[var(--accent)]" onClick={() => openObjects('nets')}>
              {focused ? `${focused.name} · ${focused.ports.length} ${en ? 'pins' : '个引脚'}` : en ? 'Focus by net' : '按网聚焦'}
            </button>
            {focused && <button type="button" onClick={() => { setSelectedNet(null); handleZoomAction('fit'); }}>{en ? 'Clear focus' : '清除聚焦'}</button>}
          </div>
        )}
        <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden bg-[var(--canvas-bg)]">
          {/* Keep EasyEdaViewerFrame mounted across schematic <-> pcb switches for instant zero-reload swap */}
          {useOfficialViewer ? (
            <EasyEdaViewerFrame
              projectPath={projectPath}
              sourceHash={projectScan?.sourceHash}
              stageMode={stageMode === 'pcb' ? 'pcb' : 'schematic'}
              theme={theme}
              locale={locale}
              highlightDesignators={highlightDesignators}
              locateNonce={effectiveLocateNonce}
              markers={viewerMarkers}
              showMarkers={showMarkers}
              activeMarkerDesignator={selectedDesignator}
              paperTone={paperTone}
              activeDocNodeId={activeDocNodeId}
              zoomCommand={zoomCommand}
              layerToggleCmd={layerToggleCmd}
              onDocumentsChange={(docs, activeId) => {
                setViewerDocs(docs);
                setActiveDocNodeId(activeId);
              }}
              onLayersChange={setViewerLayers}
              onViewChange={(info) => {
                setViewerZoomPct(info.zoomPct);
                if (info.docNodeId) setActiveDocNodeId(info.docNodeId);
              }}
              onCanvasSelectDesignator={handleCanvasSelect}
              onMarkerClick={handleMarkerClick}
              onFallbackToCanvas={() => setViewerFallback(true)}
            />
          ) : hasRenderableData ? (
            <canvas
              ref={canvasRef}
              tabIndex={0}
              aria-label={en ? 'Board preview. Use arrow keys to pan.' : '板卡预览，可用方向键平移'}
              onKeyDown={(event) => {
                const dx = event.key === 'ArrowLeft' ? 24 : event.key === 'ArrowRight' ? -24 : 0;
                const dy = event.key === 'ArrowUp' ? 24 : event.key === 'ArrowDown' ? -24 : 0;
                if (!dx && !dy) return;
                event.preventDefault();
                event.stopPropagation();
                setPan(p => ({ x: p.x + dx, y: p.y + dy }));
              }}
              onClick={topology ? selectTopology : undefined}
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleCanvasMouseMove}
              onMouseUp={() => setDragging(false)}
              onMouseLeave={() => setDragging(false)}
              onWheel={handleCanvasWheel}
              onDoubleClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className={measureMode && !topology ? 'cursor-crosshair' : dragging ? 'cursor-grabbing' : 'cursor-grab'}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center p-8 text-center">
              <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                {stageMode === 'gerber'
                  ? scan?.snapshot?.gerberData
                    ? scan.snapshot.gerberData.unsupportedReason || (en ? 'No drawable CAM geometry. Check parse findings.' : '未解析出可绘制的 CAM 几何，请查看解析问题。')
                    : (en ? 'No Gerber / Excellon files loaded' : '尚未加载 Gerber / Excellon 制造文件')
                  : stageMode === 'pcb'
                    ? (en ? 'No renderable PCB data found' : '当前工程暂无可预览的 PCB 图纸')
                    : (en ? 'No schematic project loaded' : '尚未加载原理图工程')}
              </div>
              <p className="mt-1.5 max-w-[380px] text-[12px] text-[var(--text-secondary)]">
                {en
                  ? 'OhmWatch renders real parsed project geometry and netlists only — never static placeholders.'
                  : '仅使用真实解析的工程矢量图纸、网表与 CAM 几何数据进行渲染与审查。'}
              </p>
              <div className="mt-4 flex items-center gap-2">
                {stageMode === 'gerber' ? (
                  <button
                    type="button"
                    onClick={onImportGerber}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {en ? 'Import Gerber ZIP / Folder' : '导入 Gerber ZIP / 目录'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onImportProject}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {en ? 'Open .epro2 / .eprj3 Project' : '打开 .epro2 / .eprj3 工程'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Preview controls */}
        <div className="preview-tools order-first flex flex-wrap shrink-0 items-center justify-between gap-2 text-[11px] select-none">
          <div className="glass-chrome tool-pill flex min-w-0 items-center gap-1">
            {scan?.snapshot && <button className="split-trigger" onClick={() => {
              setAnchor(current => current.designator || current.net ? current : {
                designator: selectedDesignator ?? scopedSelectedFinding?.designators[0],
                net: selectedNet ?? scopedSelectedFinding?.nets[0],
              });
              setSplit(true);
            }}>{en ? 'Split Cross-Probe' : '同屏对照探针'}</button>}
            {boards && board && (
              <select
                aria-label={en ? 'Board' : '选择板卡'}
                value={board.boardId}
                onChange={e => { onSelectFinding(null); setBoardId(e.target.value); }}
                className="max-w-48 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1 text-[var(--text-primary)]"
              >
                {boards.map(b => <option key={b.boardId} value={b.boardId}>{b.boardName || b.boardId}</option>)}
              </select>
            )}
            {/* Multi-sheet schematic tabs */}
            {useOfficialViewer && stageMode === 'schematic' && viewerDocs.length > 0 && (
              <div className="mr-1.5 flex items-center gap-0.5 border-r border-[var(--border-subtle)] pr-1.5">
                {viewerDocs.map((doc) => {
                  const active = doc.nodeId === activeDocNodeId;
                  return (
                    <button
                      key={doc.nodeId}
                      type="button"
                      onClick={() => setActiveDocNodeId(doc.nodeId)}
                      className={`max-w-[110px] truncate rounded px-1.5 py-[1px] text-[10.5px] font-medium transition-colors ${
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                      aria-label={doc.title}
                      title={doc.title}
                    >
                      {doc.title}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Zoom Controls */}
            {(useOfficialViewer || hasRenderableData) && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => handleZoomAction('out')}
                  aria-label={en ? 'Zoom out' : '缩小'}
                  title={en ? 'Zoom out' : '缩小'}
                  className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <ZoomOut className="h-3 w-3" />
                </button>
                <span className="min-w-[38px] text-center font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                  {useOfficialViewer ? `${viewerZoomPct}%` : `${Math.round(zoom * 100)}%`}
                </span>
                <button
                  type="button"
                  onClick={() => handleZoomAction('in')}
                  aria-label={en ? 'Zoom in' : '放大'}
                  title={en ? 'Zoom in' : '放大'}
                  className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <ZoomIn className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => handleZoomAction('fit')}
                  aria-label={en ? 'Fit to window (or double-click canvas)' : '适应窗口（也可双击空白画布）'}
                  title={en ? 'Fit to window (or double-click canvas)' : '适应窗口（也可双击空白画布）'}
                  className="ml-0.5 inline-flex items-center gap-1 rounded px-1.5 py-[1px] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <Maximize2 className="h-3 w-3" />
                  <span>{en ? 'Fit' : '适应窗口'}</span>
                </button>
                <button type="button" disabled={!scopedSelectedFinding}
                  aria-label={en ? 'Locate selected issue' : '定位选中问题'}
                  title={en ? 'Locate selected issue' : '定位选中问题'}
                  className="rounded p-1 text-[var(--accent)] hover:bg-[var(--surface-hover)]"
                  onClick={() => scopedSelectedFinding && focusFinding(scopedSelectedFinding)}>
                  <Crosshair className="h-4 w-4" />
                </button>
              </div>
            )}

            {stageMode === 'gerber' && hasRenderableData && (
              <span className="pan-hint text-[var(--text-secondary)]">{en ? 'Drag to pan' : '拖动平移'}</span>
            )}
            {/* Ruler toggle (Gerber / fallback canvas) */}
            {!useOfficialViewer && hasRenderableData && stageMode !== 'schematic' && (
              <button
                type="button"
                onClick={() => {
                  setMeasureMode((m) => !m);
                  setMeasurePts([]);
                }}
                className={`ml-1 inline-flex items-center gap-1 rounded px-1.5 py-[1px] text-[10.5px] ${
                  measureMode
                    ? 'bg-[var(--accent)] text-white'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                }`}
                aria-label={en ? 'Measure distance' : '两点测距'}
                title={en ? 'Measure distance' : '两点测距'}
              >
                <Ruler className="h-3 w-3" />
                <span>{en ? 'Ruler' : '测距'}</span>
              </button>
            )}

            {viewerFallback && stageMode !== 'gerber' && (
              <button
                type="button"
                onClick={() => setViewerFallback(false)}
                className="ml-1.5 rounded border border-[var(--border-subtle)] px-1.5 py-[1px] text-[10px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              >
                {en ? 'Retry vector viewer' : '重试矢量预览器'}
              </button>
            )}
          </div>

          <div className="glass-chrome tool-pill flex shrink-0 items-center gap-2">
            {/* Reverse-selected component readout */}
            {canvasSelected && (
              <button
                type="button"
                onClick={() => handleMarkerClick(canvasSelected.designator)}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-[1px] font-mono text-[10px] text-[var(--accent)] hover:brightness-110"
                aria-label={canvasSelected.label || canvasSelected.designator}
                title={canvasSelected.label || canvasSelected.designator}
              >
                <span>{canvasSelected.designator}</span>
                {selectedCompIssues > 0 && (
                  <span className="rounded bg-[var(--danger)] px-1 text-[9px] font-bold text-white">
                    {selectedCompIssues}
                  </span>
                )}
              </button>
            )}

            {/* Fault Pins Toggle */}
            {useOfficialViewer && viewerMarkers.length > 0 && (
              <button
                type="button"
                onClick={() => setShowMarkers((v) => !v)}
                title={
                  en
                    ? `Toggle fault pins on canvas (${viewerMarkers.length} affected parts in ${stageCode})`
                    : `显示/隐藏图纸故障标钉（当前阶段 ${stageCode} 涉及 ${viewerMarkers.length} 个去重器件）`
                }
                className={`inline-flex items-center gap-1 rounded px-1.5 py-[1px] text-[10.5px] transition-colors ${
                  showMarkers
                    ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                    : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <MapPin className="h-3 w-3" />
                <span>{en ? `Pins ${viewerMarkers.length} parts` : `故障钉 ${viewerMarkers.length} 器件`}</span>
              </button>
            )}

            {/* Dark Schematic Paper Tone Switcher */}
            {useOfficialViewer && stageMode === 'schematic' && theme === 'dark' && (
              <div className="flex items-center rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-[1px] text-[10px]">
                {([
                  ['paper', en ? 'Paper' : '原色'],
                  ['soft', en ? 'Soft' : '护眼'],
                  ['invert', en ? 'Invert' : '反色'],
                ] as const).map(([tone, lbl]) => (
                  <button
                    key={tone}
                    type="button"
                    onClick={() => setPaperTone(tone)}
                    className={`rounded px-1.5 py-[0.5px] transition-colors ${
                      paperTone === tone
                        ? 'bg-[var(--bg-panel)] font-medium text-[var(--accent)]'
                        : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            )}

            {/* Coords / Stats readout */}
            <span className="font-mono text-[10px] tabular-nums text-[var(--text-tertiary)]">
              {!useOfficialViewer && cursorWorld && worldBounds
                ? `X:${cursorWorld.x.toFixed(1)} Y:${cursorWorld.y.toFixed(1)} ${worldBounds.unit}`
                : stageMode === 'gerber'
                  ? `${gerberFiles.length} ${en ? 'CAM files' : '个 CAM 文件'}`
                  : scan
                    ? `${components.length} ${en ? 'parts' : '器件'} · ${nets.length} ${en ? 'nets' : '网络'}`
                    : '—'}
            </span>
          </div>
        </div>
      </div>

      {compact && <div className="dock-issues" ref={dockList}>
        {!visibleFindings.length && <p>{en ? 'No visible issues in this stage. Check coverage before proceeding.' : '本阶段无可见问题，请确认检查覆盖范围。'}</p>}
        {visibleFindings.map((f, i) => {
          const fp = findingFingerprint(f);
          const expanded = scopedSelectedFinding === f;
          const loc = localizeFindingDisplay(f, locale);
          const ref = [f.designators[0], f.nets[0]].filter(Boolean).join(' · ') || f.stage || stageCode;
          return <article key={fp + i}>
            <div className="dock-row" data-state={canonicalFindingConclusion(f)}>
              <button aria-expanded={expanded} onClick={() => expanded ? closeEvidence() : focusFinding(f)}>
                <b title={ref}>{ref}</b><span>{loc.title}</span>
              </button>
              <button aria-label={(en ? 'Locate ' : '定位 ') + ref} onClick={() => focusFinding(f)}><Crosshair size={16} /></button>
            </div>
            {expanded && <div className="dock-detail">
              <PlainAdvice finding={f} locale={locale} compact />
              <button onClick={() => onToggleChecked(fp)}>{checkedSet.has(fp)
                ? (en ? 'Reopen' : '重新核对') : (en ? 'Mark checked' : '标为已核对')}</button>
            </div>}
          </article>;
        })}
      </div>}
      {/* Draggable Vertical Splitter + Unified Right Workbench Rail */}
      {!compact && rightRailOpen && (
        <>
          <div
            className="dock-splitter-x"
            role="separator" tabIndex={0} aria-orientation="vertical"
            aria-label={en ? 'Issues panel width' : '问题栏宽度'}
            aria-valuemin={320} aria-valuemax={580} aria-valuenow={railWidth}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                setRailWidth(w => Math.max(320, Math.min(580, w + (e.key === 'ArrowLeft' ? 16 : -16))));
              }
            }}
            data-dragging={draggingRail}
            onMouseDown={(e) => {
              e.preventDefault();
              setDraggingRail(true);
            }}
          />
          <aside
            ref={railRef}
            style={{ width: railWidth }}
            className="flex min-h-0 shrink-0 flex-col overflow-hidden bg-[var(--bg-panel)]"
          >
            {/* 36px Unified Right Rail Tab Header */}
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-secondary)] px-1.5">
              <div className="flex items-center gap-0.5 text-[11px]">
                <button
                  ref={issuesTabRef}
                  type="button"
                  onClick={() => onRightRailTabChange('issues')}
                  aria-label={stageCountSummaryText}
                  title={stageCountSummaryText}
                  className={`inline-flex items-center gap-1.5 rounded px-2 py-1 font-medium transition-colors ${
                    rightRailTab === 'issues'
                      ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{en ? 'Issues' : '问题'}</span>
                  <span
                    className={`rounded px-1 font-mono text-[9.5px] font-semibold ${
                      statusCounts.FAIL > 0
                        ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                        : statusCounts.RISK > 0
                          ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
                          : statusCounts.UNKNOWN > 0
                            ? 'bg-[var(--unknown-soft)] text-[var(--unknown)]'
                            : 'bg-[var(--surface-subtle)] text-[var(--text-tertiary)]'
                    }`}
                  >
                    {workbenchCounts.stageTotal}
                  </span>
                </button>

                {stageMode !== 'gerber' && (
                  <button
                    type="button"
                    onClick={() => onRightRailTabChange('objects')}
                    className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
                      rightRailTab === 'objects'
                        ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Cpu className="h-3 w-3" />
                    <span>{en ? 'Objects' : '器件·网络'}</span>
                  </button>
                )}

                {stageMode !== 'schematic' && (
                  <button
                    type="button"
                    onClick={() => onRightRailTabChange('layers')}
                    className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
                      rightRailTab === 'layers'
                        ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Layers className="h-3 w-3" />
                    <span>{en ? 'Layers' : '图层'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onRightRailTabChange('ai')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
                    rightRailTab === 'ai'
                      ? 'bg-[var(--bg-panel)] text-[var(--accent)] shadow-2xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Sparkles className="h-3 w-3" />
                  <span>AI</span>
                </button>
              </div>

              <button
                type="button"
                onClick={onToggleRightRail}
                aria-label={en ? 'Collapse panel' : '收起右侧工作栏'}
                title={en ? 'Collapse panel' : '收起右侧工作栏'}
                className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <PanelRightClose className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* TAB 1: Issues & Master-Detail Triage */}
            {rightRailTab === 'issues' && (
              <div className="issue-panel flex min-h-0 flex-1 flex-col overflow-hidden">
                {/* Compact Filter + Progress + Auto-Fix + Waivers Strip */}
                <div className="glass-chrome review-filters shrink-0 space-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-2 text-[10.5px]">
                  {projectScan && (
                    <div className="font-semibold text-[13px] text-[var(--text-primary)]" title={stageCountSummaryText}>
                      {stageCountSummaryText}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1">
                    {([
                      ['ALL', en ? 'All' : '全部', statusCounts.ALL],
                      ['FAIL', 'FAIL', statusCounts.FAIL],
                      ['RISK', 'RISK', statusCounts.RISK],
                      ['UNKNOWN', 'UNKNOWN', statusCounts.UNKNOWN],
                      ['PASS', 'PASS', statusCounts.PASS],
                      ['NA', 'N/A', statusCounts.NA],
                    ] as const).map(([k, lbl, cnt]) => {
                      const active = issueFilter === k;
                      const stateCls =
                        k === 'ALL'
                          ? active
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                          : active
                            ? `${rigorBadgeClass(k === 'NA' ? 'NOT_APPLICABLE' : k)} ring-1 ring-current font-semibold`
                            : cnt > 0
                              ? `${rigorBadgeClass(k === 'NA' ? 'NOT_APPLICABLE' : k)} opacity-90 hover:opacity-100`
                              : 'border-transparent text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]';
                      return (
                        <button
                          key={k}
                          aria-pressed={active}
                          type="button"
                          onClick={() => setIssueFilter(k)}
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-[2px] font-mono font-medium transition-colors ${stateCls}`}
                        >
                          <span>{lbl}</span>
                          {cnt > 0 && <span className={active ? 'opacity-95' : 'opacity-75'}>{cnt}</span>}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[var(--text-secondary)]">
                      <span className="font-mono tabular-nums">
                        {en ? `Fixed ${checkedInStage}/${stageFindings.length}` : `已改 ${checkedInStage}/${stageFindings.length}`}
                      </span>
                      <button
                        type="button"
                        onClick={onToggleHideChecked}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-[1px] transition-colors ${
                          hideChecked
                            ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                            : 'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {hideChecked ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                        <span>{hideChecked ? (en ? 'Hidden fixed' : '已隐藏已改') : (en ? 'Hide fixed' : '隐藏已改')}</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-1">
                      {autoFixableCount > 0 && (
                        <button
                          type="button"
                          onClick={onCreatePlan}
                          disabled={planning}
                          className="inline-flex items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-[2px] font-medium text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                        >
                          <Wrench className="h-2.5 w-2.5" />
                          <span>{en ? `Fix (${autoFixableCount})` : `自动修复 (${autoFixableCount})`}</span>
                        </button>
                      )}
                      {activeWaivers.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setWaiversOpen((v) => !v)}
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-[1px] font-medium ${
                            waiversOpen
                              ? 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          <span>{en ? `Ignored (${activeWaivers.length})` : `已忽略 (${activeWaivers.length})`}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Collapsible Ignored / Waivers Recovery Drawer */}
                  {waiversOpen && activeWaivers.length > 0 && (
                    <div className="mt-1.5 max-h-36 space-y-1 overflow-y-auto rounded border border-[var(--warn-border)] bg-[var(--bg-panel)] p-2">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="font-semibold text-[var(--text-secondary)]">
                          {en ? 'Ignored rules (this board)' : '本板已忽略项'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setWaiversOpen(false);
                            onRestoreAllWaivers();
                          }}
                          className="text-[var(--accent)] hover:underline"
                        >
                          {en ? 'Restore all' : '全部恢复'}
                        </button>
                      </div>
                      {activeWaivers.map((w, idx) => (
                        <div
                          key={`${w.ruleId}-${w.target}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded bg-[var(--bg-panel-subtle)] px-2 py-1 text-[10.5px]"
                        >
                          <div className="min-w-0 truncate">
                            <span className="font-mono font-semibold text-[var(--accent)]">{w.target}</span>
                            <span className="ml-1.5 text-[var(--text-tertiary)]">{w.reason}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => onRestoreWaiver(idx)}
                            className="shrink-0 text-[var(--accent)] hover:underline"
                          >
                            {en ? 'Restore' : '恢复'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Master List (Top Half) */}
                <div
                  style={scopedSelectedFinding ? { height: `${splitPct}%`, maxHeight: 'max(60px, 100% - 256px)' } : undefined}
                  className={scopedSelectedFinding ? 'shrink-0 overflow-y-auto divide-y divide-[var(--border-subtle)]' : 'min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]'}
                >
                  {visibleFindings.length === 0 && advisoryDrawerFindings.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center p-6 text-center text-[11.5px] text-[var(--text-secondary)]">
                      <span>{en ? 'No findings match the current filter.' : '当前筛选条件下无阶段问题记录'}</span>
                      <span className="mt-1 text-[10px] text-[var(--text-tertiary)]">
                        {en ? 'Use J / K keys to navigate, I to ignore.' : '提示：选中后可用 J / K 切换并自动放大，按 I 一键忽略'}
                      </span>
                    </div>
                  ) : (
                    <>
                    {visibleFindings.length === 0 && (
                      <div className="px-3 py-4 text-center text-[11px] text-[var(--ok)]">
                        {en
                          ? `0 hard failures (${advisoryDrawerFindings.length} advisories/notices collapsed below)`
                          : `0 项确定性硬错误（下方已折叠 ${advisoryDrawerFindings.length} 条工程建议/盲区提示）`}
                      </div>
                    )}
                    {visibleFindings.map((f) => {
                      const fp = findingFingerprint(f);
                      const isChecked = checkedSet.has(fp);
                      const isActive = selectedFp === fp;
                      const isIgnoreOpen = rowIgnoreFp === fp;
                      const loc = localizeFindingDisplay(f, locale);
                      const aiInferred = isAiInferredFinding(f);
                      return (
                        <div
                          key={fp}
                          className="issue-row group"
                        >
                          <div className="flex items-start gap-2 px-2.5 py-2">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onToggleChecked(fp);
                              }}
                              aria-pressed={isChecked}
                              aria-label={isChecked ? (en ? 'Unmark fixed' : '取消已改好') : (en ? 'Mark fixed' : '标记已改好')}
                              title={isChecked ? (en ? 'Unmark fixed' : '取消已改好') : (en ? 'Mark fixed' : '标记已改好')}
                              className={`issue-check shrink-0 ${
                                isChecked
                                  ? 'bg-[var(--ok)] text-white'
                                  : 'bg-[var(--bg-panel)] text-transparent'
                              }`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </button>

                            <button
                              ref={(el) => {
                                if (el) rowRefs.current.set(fp, el);
                                else rowRefs.current.delete(fp);
                              }}
                              type="button"
                              onClick={() => focusFinding(f)}
                              aria-pressed={isActive}
                              aria-label={`${en ? 'Inspect' : '查看证据'} · ${loc.title} · ${f.ruleId} · ${f.designators.join(', ')}`}
                              title={loc.title}
                              className="issue-link min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {aiInferred ? (
                                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-indigo-500/35 bg-indigo-500/12 px-1.5 py-[0.5px] font-mono text-[9px] font-semibold text-indigo-400">
                                    {en ? 'AI · Review' : 'AI 推断·确认'}
                                  </span>
                                ) : (
                                  <ConclusionBadge conclusion={f.conclusion} />
                                )}
                                <span
                                  className={`truncate text-[11.5px] font-medium ${
                                    isChecked ? 'text-[var(--text-tertiary)] line-through' : 'text-[var(--text-primary)]'
                                  }`}
                                >
                                  {f.waiverStatus === 'stale' && (en ? '[Stale waiver] ' : '【豁免失效】')}{loc.title}
                                </span>
                              </div>
                              <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-tertiary)]">
                                <span className="truncate" title={f.ruleId}>{f.ruleId}</span>
                                <span className="ml-auto max-w-[45%] truncate font-semibold text-[var(--text-primary)]" title={f.designators.join(', ') || f.gerberLayers?.join(', ')}>
                                  {f.designators.slice(0, 3).join(', ') || f.gerberLayers?.[0] || (en ? 'Board' : '板级')}
                                </span>
                                <MapPin aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                              </div>
                            </button>

                            {/* Direct 1-click Ignore button right on row */}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRowIgnoreFp((prev) => (prev === fp ? null : fp));
                                setRowIgnoreReason('');
                              }}
                              aria-label={en ? 'Ignore / False positive' : '一键忽略 / 误判'}
                              title={en ? 'Ignore / False positive' : '一键忽略 / 误判'}
                              className={`mt-0.5 shrink-0 rounded p-1 transition-colors ${
                                isIgnoreOpen
                                  ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
                                  : 'text-[var(--text-tertiary)] opacity-70 hover:bg-[var(--warn-soft)] hover:text-[var(--warn)] hover:opacity-100'
                              }`}
                            >
                              <Ban className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          {/* Inline Zero-Typing Ignore Preset Strip */}
                          {isIgnoreOpen && (
                            <div className="space-y-1.5 border-t border-[var(--warn-border)] bg-[var(--warn-soft)] px-2.5 py-1.5 text-[10.5px]">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="mr-0.5 font-medium text-[var(--warn)]">
                                  {en ? 'Ignore:' : '忽略:'}
                                </span>
                                {rowPresets.map((p) => (
                                  <button
                                    key={p.label}
                                    type="button"
                                    onClick={() => {
                                      setRowIgnoreFp(null);
                                      onWaiveFinding(f, p.reason, p.isFp);
                                    }}
                                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-1.5 py-[1px] font-medium text-[var(--text-primary)] hover:border-[var(--warn-border)] hover:text-[var(--warn)]"
                                  >
                                    {p.label}
                                  </button>
                                ))}
                                <button
                                  type="button"
                                  onClick={() => setRowIgnoreFp(null)}
                                  className="ml-auto text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                                >
                                  {en ? 'Cancel' : '取消'}
                                </button>
                              </div>
                              <div className="flex gap-1">
                                <input
                                  type="text"
                                  value={rowIgnoreReason}
                                  onChange={(e) => setRowIgnoreReason(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      setRowIgnoreFp(null);
                                      onWaiveFinding(f, rowIgnoreReason.trim() || (en ? 'Manually ignored' : '手动忽略'), false);
                                    }
                                    if (e.key === 'Escape') setRowIgnoreFp(null);
                                  }}
                                  placeholder={en ? 'Custom reason + Enter...' : '或输入自定义理由按回车...'}
                                  className="flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {advisoryDrawerFindings.length > 0 && (
                      <div className="bg-[var(--bg-panel-subtle)]">
                        <button
                          type="button"
                          aria-expanded={showAdvisoriesDrawer}
                          onClick={() => setShowAdvisoriesDrawer((v) => !v)}
                          className="flex w-full items-center justify-between px-2.5 py-2 text-left text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          <span>
                            {en
                              ? `Advisories & Coverage Notices (${advisoryDrawerFindings.length})`
                              : `工程建议与覆盖盲区 (${advisoryDrawerFindings.length})`}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--accent)]">
                            {showAdvisoriesDrawer ? (en ? 'Hide' : '收起') : (en ? 'Expand' : '展开')}
                          </span>
                        </button>
                        {showAdvisoriesDrawer && (
                          <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
                            {advisoryDrawerFindings.map((f) => {
                              const fp = findingFingerprint(f);
                              const isActive = selectedFp === fp;
                              const loc = localizeFindingDisplay(f, locale);
                              return (
                                <button
                                  key={`adv-${fp}`}
                                  ref={(el) => {
                                    if (el) rowRefs.current.set(fp, el);
                                    else rowRefs.current.delete(fp);
                                  }}
                                  type="button"
                                  onClick={() => focusFinding(f)}
                                  aria-pressed={isActive}
                                  className={`flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors ${
                                    isActive ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--surface-hover)]'
                                  }`}
                                >
                                  <ConclusionBadge conclusion={canonicalFindingConclusion(f)} />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-[11px] font-medium text-[var(--text-primary)]">{f.waiverStatus === 'stale' && (en ? '[Stale waiver] ' : '【豁免失效】')}{loc.title}</div>
                                    <div className="truncate font-mono text-[9.5px] text-[var(--text-tertiary)]">
                                      {f.ruleId}{f.designators.length > 0 ? ` · ${f.designators.slice(0, 3).join(', ')}` : ''}
                                    </div>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                    </>
                  )}
                </div>

                {/* Draggable Horizontal Splitter + Detail Inspector (Bottom Half) */}
                {scopedSelectedFinding && (
                  <>
                    <div
                      ref={evidenceSplitterRef}
                      className="dock-splitter-y"
                      role="separator" tabIndex={0} aria-orientation="horizontal"
                      aria-label={en ? 'List height' : '列表高度'}
                      aria-valuemin={22} aria-valuemax={72} aria-valuenow={splitPct}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                          e.stopPropagation();
                          e.preventDefault();
                          setSplitPct(v => Math.max(22, Math.min(72, v + (e.key === 'ArrowUp' ? -4 : 4))));
                        }
                      }}
                      data-dragging={draggingSplit}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setDraggingSplit(true);
                      }}
                    />
                    <div ref={evidenceRef} className="min-h-0 flex-1 overflow-hidden">
                      <FindingEvidenceDrawer
                        key={selectedFp}
                        finding={scopedSelectedFinding}
                        locale={locale}
                        checked={checkedSet.has(selectedFp)}
                        planning={planning}
                        onClose={closeEvidence}
                        onLocateTarget={(target) => {
                          onLocateTarget(target);
                          if (target.designator) setSelectedDesignator(target.designator.toUpperCase());
                          if (target.net) setSelectedNet(target.net);
                          if (target.coord) centerOnWorldCoord(target.coord, 2.5);
                          setInternalLocateNonce((n) => n + 1);
                        }}
                        onLocateInEda={des => onLocateInEda(des, scopedSelectedFinding)}
                        onAskAi={onAskAi}
                        onCopyEvidence={onCopyEvidence}
                        onFeedback={onFeedback}
                        onToggleChecked={() => onToggleChecked(selectedFp)}
                        onWaive={(reason, isFp) => onWaiveFinding(scopedSelectedFinding, reason, isFp)}
                        onCreatePlan={onCreatePlan}
                      />
                    </div>
                  </>
                )}
              </div>
            )}

            {/* TAB 2: Objects (Components / Nets / Power & Bus) */}
            {rightRailTab === 'objects' && stageMode !== 'gerber' && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="grid shrink-0 grid-cols-3 gap-1 border-b border-[var(--border-subtle)] p-1.5 text-[11px]">
                  {([
                    ['components', en ? 'Parts' : '器件'],
                    ['nets', en ? 'Nets' : '网络'],
                    ['power', en ? 'Power/Bus' : '电源/总线'],
                  ] as const).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setObjTab(k)}
                      className={`rounded py-1 font-medium transition-colors ${
                        objTab === k
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="shrink-0 border-b border-[var(--border-subtle)] p-1.5">
                  <div className="flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1">
                    <Search className="h-3 w-3 text-[var(--text-tertiary)]" />
                    <input
                      value={objQuery}
                      onChange={(e) => setObjQuery(e.target.value)}
                      placeholder={en ? 'Filter designator or net...' : '筛选位号、型号或网络...'}
                      className="w-full bg-transparent text-[11px] text-[var(--text-primary)] outline-none"
                    />
                  </div>
                </div>
                <div className="max-h-[45%] shrink-0 overflow-y-auto text-[11px]">
                  {topology && focused && (
                    <div className="mb-1 break-all rounded bg-[var(--accent-soft)] p-2 text-[var(--accent)]">
                      <strong>{focused.name} · {focused.ports.length} {en ? 'pins' : '个引脚'}</strong>
                      <div className="mt-1 grid max-h-20 grid-cols-2 gap-x-2 overflow-y-auto">
                        {focused.ports.map(({ pin }, i) => (
                          <div key={i}>{pin.designator}.{pin.pinNumber} {pin.pinName}</div>
                        ))}
                      </div>
                    </div>
                  )}
                  {selectedBox && (
                    <div className="break-all p-2 text-[var(--text-primary)]">
                      <strong>{selectedBox.comp.designator}</strong>
                      <div>{[selectedBox.comp.partNumber, selectedBox.comp.value, selectedBox.comp.displayName].filter(Boolean).join(' · ')}</div>
                      {selectedBox.missing && (en ? 'Missing component record' : '缺少器件记录')}
                      {[...selectedBox.names].map(name => (
                        <button type="button" key={name} className="mr-2 text-[var(--accent)]" onClick={() => setSelectedNet(name)}>{name}</button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto p-1 text-[11px]">
                  {objTab === 'components'
                    ? filteredComponents.map((c) => {
                        const upper = c.designator.toUpperCase();
                        const issue = issueDesignators.get(upper);
                        const active = selectedDesignator === upper;
                        return (
                          <button
                            key={c.designator}
                            aria-label={[c.designator, c.partNumber, c.value, c.displayName].filter(Boolean).join(' · ')}
                            title={[c.designator, c.partNumber, c.value, c.displayName].filter(Boolean).join(' · ')}
                            type="button"
                            onClick={() => {
                              setSelectedDesignator(upper);
                              setInternalLocateNonce((n) => n + 1);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left ${
                              active ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--surface-hover)]'
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              {issue && (
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    issue.severity === 'fail'
                                      ? 'bg-[var(--danger)]'
                                      : issue.severity === 'risk'
                                        ? 'bg-[var(--warn)]'
                                        : 'bg-[var(--unknown)]'
                                  }`}
                                />
                              )}
                              <span className="font-mono font-semibold text-[var(--text-primary)]">{c.designator}</span>
                              {issue && issue.count > 1 && (
                                <span
                                  className={`rounded border px-1 font-mono text-[9px] font-semibold ${rigorBadgeClass(
                                    issue.severity === 'fail' ? 'FAIL' : issue.severity === 'risk' ? 'RISK' : 'UNKNOWN',
                                  )}`}
                                >
                                  {issue.count}
                                </span>
                              )}
                            </div>
                            <span className="truncate text-[10px] text-[var(--text-tertiary)]">
                              {c.partNumber || c.value || ''}
                            </span>
                          </button>
                        );
                      })
                    : filteredNets.map((n) => (
                        <button
                          key={n.name}
                          type="button"
                          onClick={() => setSelectedNet(n.name === selectedNet ? null : n.name)}
                          className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                            selectedNet === n.name ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--surface-hover)]'
                          }`}
                        >
                          <span className={`${topology ? 'min-w-0 break-all' : 'truncate'} font-mono text-[var(--text-primary)]`}>
                            {topology && <span style={{ color: netColors[netKind(n.name)] }}>● </span>}{n.name}
                            {topology && selectedNet !== n.name && (n.pins?.length ?? 0) > overviewLimit && (
                              <small className="block text-[var(--accent)]">{en ? `Click to see all ${n.pins?.length} connections` : `点击该网络查看全部 ${n.pins?.length} 个连接`}</small>
                            )}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{n.pins?.length ?? 0}p</span>
                        </button>
                      ))}
                </div>
              </div>
            )}

            {/* TAB 3: Real PCB Layers / Gerber CAM Layers */}
            {rightRailTab === 'layers' && stageMode === 'pcb' && (
              <div className="flex-1 space-y-3 overflow-y-auto p-3 text-[11.5px]">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                  {en ? 'PCB Layers' : 'PCB 图层开关'}
                </div>
                {useOfficialViewer && viewerLayers.length > 0 ? (
                  <div className="space-y-0.5">
                    {viewerLayers.map((layer) => (
                      <button
                        key={layer.id}
                        type="button"
                        onClick={() =>
                          setLayerToggleCmd({ id: layer.id, visible: !layer.visible, nonce: Date.now() })
                        }
                        className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={`truncate ${layer.visible ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)] line-through'}`}>
                            {en ? ({
                              '顶层焊盘编号': 'Top pad numbers', '底层焊盘编号': 'Bottom pad numbers',
                              '顶层网络名': 'Top net names', '底层网络名': 'Bottom net names',
                              '顶层铺铜': 'Top copper pour', '底层铺铜': 'Bottom copper pour',
                              '原点轴线': 'Origin axes',
                            } as Record<string, string>)[layer.name] ?? layer.name : layer.name}
                          </span>
                          <span className="font-mono text-[9.5px] text-[var(--text-tertiary)]">{layer.count}</span>
                        </div>
                        {layer.visible ? (
                          <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                        ) : (
                          <EyeOff className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                        )}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="space-y-0.5">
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
                        className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                      >
                        <span className="flex items-center gap-2 text-[var(--text-primary)]">
                          <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: col }} />
                          {lbl}
                        </span>
                        {pcbLayers[k] ? (
                          <Eye className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                        ) : (
                          <EyeOff className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                        )}
                      </button>
                    ))}
                  </div>
                )}

                {scan?.snapshot?.pcbRouting && (
                  <div className="space-y-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2.5 font-mono text-[11px]">
                    <div className="text-[10px] font-semibold text-[var(--text-tertiary)]">
                      {en ? 'PCB Metrics' : 'PCB 实测统计'}
                    </div>
                    <div className="flex justify-between"><span>{en ? 'Copper Layers' : '铜层数'}</span><span>{scan.snapshot.pcbRouting.copperLayerCount ?? '—'}</span></div>
                    <div className="flex justify-between"><span>{en ? 'Trace Segments' : '走线段'}</span><span>{scan.snapshot.pcbRouting.totalTraceSegments ?? 0}</span></div>
                    <div className="flex justify-between"><span>{en ? 'Vias' : '过孔数'}</span><span>{scan.snapshot.pcbRouting.totalVias ?? 0}</span></div>
                  </div>
                )}
              </div>
            )}

            {rightRailTab === 'layers' && stageMode === 'gerber' && (
              <div className="flex-1 space-y-2.5 overflow-y-auto p-3 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                    {en ? `CAM Layers (${gerberFiles.length})` : `CAM 图层 (${gerberFiles.length})`}
                  </span>
                  <button type="button" onClick={onImportGerber} className="text-[var(--accent)] hover:underline">
                    {en ? 'Import' : '导入'}
                  </button>
                </div>
                {gerberFiles.length === 0 ? (
                  <p className="text-[var(--text-secondary)]">
                    {en ? 'No Gerber archive loaded yet.' : '尚未导入 Gerber 压缩包或目录。'}
                  </p>
                ) : (
                  gerberFiles.map((f) => {
                    const hidden = gerberHidden[f.relativePath] ?? (hideAuxiliary && f.role === 'other');
                    const opacity = gerberOpacity[f.relativePath] ?? (f.role.startsWith('copper_') ? 55 : 85);
                    return (
                      <div key={f.relativePath} className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] p-2">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: GERBER_ROLE_COLORS[f.role] ?? '#5B8CFF' }} />
                            <span className="truncate font-mono text-[var(--text-primary)]" title={f.relativePath}>
                              {f.relativePath.split(/[/\\]/).pop()}
                            </span>
                          </span>
                          <button type="button" aria-label={f.relativePath} aria-pressed={!hidden} onClick={() => setGerberHidden((p) => ({ ...p, [f.relativePath]: !hidden }))}>
                            {hidden ? <EyeOff className="h-3.5 w-3.5 text-[var(--text-tertiary)]" /> : <Eye className="h-3.5 w-3.5 text-[var(--text-secondary)]" />}
                          </button>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-tertiary)]">
                          <span>{f.role}</span>
                          {f.gerber?.hasNegativePolarity || f.gerber?.x2FilePolarity === 'Negative' ? (
                            <span
                              className={`rounded border px-1 py-[0.5px] font-mono text-[9px] font-semibold ${rigorBadgeClass('UNKNOWN')}`}
                            >
                              {en ? 'Negative · approximate' : '负片 · 近似预览'}
                            </span>
                          ) : (
                            <span>{f.format.toUpperCase()}</span>
                          )}
                        </div>
                        <input
                          type="range"
                          min={15}
                          max={100}
                          value={opacity}
                          onChange={(e) => setGerberOpacity((p) => ({ ...p, [f.relativePath]: Number(e.target.value) }))}
                          className="mt-1.5 h-1 w-full accent-[var(--accent)]"
                        />
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* TAB 4: Embedded AI Copilot (kept mounted once rendered via CSS hidden) */}
            <div className={rightRailTab === 'ai' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}>
              {aiSlot}
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
