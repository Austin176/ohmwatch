import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  ChevronRight,
  Cpu,
  FileCode2,
  FolderOpen,
  GitBranch,
  History,
  Keyboard,
  Layers,
  LayoutDashboard,
  Loader2,
  Minus,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import { AmbientShaderBackdrop } from './components/AmbientShaderBackdrop.tsx';
import { LiquidGlass } from './components/LiquidGlass.tsx';
import { LiquidGlassFilters } from './components/LiquidGlassFilters.tsx';
import { CommandPalette } from './components/workspace/CommandPalette.tsx';
import { DashboardView } from './components/workspace/DashboardView.tsx';
import { FindingEvidenceDrawer } from './components/workspace/FindingEvidenceDrawer.tsx';
import { FullFlowAuditView } from './components/workspace/FullFlowAuditView.tsx';
import { StageWorkbenchView } from './components/workspace/StageWorkbenchView.tsx';
import type { FeedbackPrefill } from './components/ContributionFeedbackModal.tsx';
import type { CompilerTarget } from './components/DatasheetCompilerModal.tsx';
import { FindingsView } from './components/FindingsView.tsx';
import type { FixPlanData } from './components/FixPlanModal.tsx';
import type { ModelConfig } from './components/ModelSettingsModal.tsx';

// Lazy-load secondary views, AI Copilot (880 kB agent-sdk), and modals for instant cold startup
const AssistantPanel = lazy(() =>
  import('./components/AssistantPanel.tsx').then((m) => ({ default: m.AssistantPanel })),
);
const DatasheetLibraryView = lazy(() =>
  import('./components/DatasheetLibraryView.tsx').then((m) => ({ default: m.DatasheetLibraryView })),
);
const PolicySettingsView = lazy(() =>
  import('./components/PolicySettingsView.tsx').then((m) => ({ default: m.PolicySettingsView })),
);
const RepairHistoryView = lazy(() =>
  import('./components/RepairHistoryView.tsx').then((m) => ({ default: m.RepairHistoryView })),
);
const FixPlanModal = lazy(() =>
  import('./components/FixPlanModal.tsx').then((m) => ({ default: m.FixPlanModal })),
);
const ModelSettingsModal = lazy(() =>
  import('./components/ModelSettingsModal.tsx').then((m) => ({ default: m.ModelSettingsModal })),
);
const DatasheetCompilerModal = lazy(() =>
  import('./components/DatasheetCompilerModal.tsx').then((m) => ({ default: m.DatasheetCompilerModal })),
);
const ContributionFeedbackModal = lazy(() =>
  import('./components/ContributionFeedbackModal.tsx').then((m) => ({
    default: m.ContributionFeedbackModal,
  })),
);
import { apiUrl, isTauriEnv } from './lib/api.ts';
import { useI18n } from './lib/i18n.tsx';
import {
  buildInteractiveHtmlReport,
  buildMarkdownReport,
  computeScanDiff,
  loadCheckedFindings,
  loadPreviousScanSnapshot,
  loadRecentProjects,
  loadSavedModelConfig,
  loadSavedTheme,
  normalizeBoardKey,
  resolveEffectiveTheme,
  saveCheckedFindings,
  saveModelConfigToStorage,
  saveRecentProject,
  saveScanSnapshotForDiff,
  type ThemePreference,
} from './lib/workbenchStorage.ts';
import {
  DEFAULT_CUSTOM_POLICY,
  SEVERITY_META,
  type BoardPolicyModel,
  type BoardProfileData,
  type DatasheetCoverageSummary,
  type ExampleItem,
  type ExemptPartEntry,
  type FabProfileItem,
  type Finding,
  type LcedaStatus,
  type NavTab,
  type PresetItem,
  type ReviewStage,
  type RunRecordSummary,
  type ScanDiffSummary,
  type ScanRecord,
  type UserFeedbackEntry,
  type UserLibraryEntry,
} from './types/workbench.ts';

export function App() {
  const { locale, toggleLocale, t } = useI18n();
  const [themePref, setThemePref] = useState<ThemePreference>(loadSavedTheme);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => resolveEffectiveTheme(loadSavedTheme()));
  const [commandOpen, setCommandOpen] = useState(false);
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [locateRequest, setLocateRequest] = useState<{
    designator?: string;
    net?: string;
    coord?: { x: number; y: number };
    nonce: number;
  } | null>(null);
  const [engineStatus, setEngineStatus] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [lcedaStatus, setLcedaStatus] = useState<LcedaStatus>({
    detected: null,
    binaryPath: null,
    source: null,
  });
  const [lcedaSaving, setLcedaSaving] = useState(false);
  const [lcedaError, setLcedaError] = useState('');

  const [recentProjects, setRecentProjects] = useState<string[]>(loadRecentProjects);
  const [openMenu, setOpenMenu] = useState(false);
  const [manualPathInput, setManualPathInput] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [copilotEverOpened, setCopilotEverOpened] = useState(false);
  useEffect(() => {
    if (copilotOpen && !copilotEverOpened) setCopilotEverOpened(true);
  }, [copilotOpen, copilotEverOpened]);
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [examples, setExamples] = useState<ExampleItem[]>([]);
  const [presets, setPresets] = useState<PresetItem[]>([]);
  const [fabProfiles, setFabProfiles] = useState<FabProfileItem[]>([]);
  const [fabProfileId, setFabProfileId] = useState<string>('jlcpcb-fr4');
  const [selectedStage, setSelectedStage] = useState<'ALL' | ReviewStage>('ALL');
  const [stageFilter, setStageFilter] = useState<'all' | ReviewStage>('all');
  const [projectPath, setProjectPath] = useState('');
  const [policyMode, setPolicyMode] = useState<'auto' | 'custom'>('auto');
  const [customPolicy, setCustomPolicy] = useState<BoardPolicyModel>(DEFAULT_CUSTOM_POLICY);
  const [boardProfile, setBoardProfile] = useState<BoardProfileData | null>(null);
  const [appliedPolicySource, setAppliedPolicySource] = useState<string>('auto-profiled');
  const [activePolicy, setActivePolicy] = useState<BoardPolicyModel | null>(null);
  const [policySaveMsg, setPolicySaveMsg] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanCancelled, setScanCancelled] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const scanEpochRef = useRef(0);
  const scanAbortRef = useRef<AbortController | null>(null);
  const [scan, setScan] = useState<ScanRecord | null>(null);
  const [scanDiff, setScanDiff] = useState<ScanDiffSummary | null>(null);
  const [checkedFingerprints, setCheckedFingerprints] = useState<string[]>([]);
  const [hideChecked, setHideChecked] = useState(false);
  const [activePlan, setActivePlan] = useState<FixPlanData | null>(null);
  const [images, setImages] = useState<string[]>([]);
  const [coverage, setCoverage] = useState<DatasheetCoverageSummary | null>(null);
  const [gapsSubTab, setGapsSubTab] = useState<'gaps' | 'covered' | 'library'>('gaps');
  const [userLibrary, setUserLibrary] = useState<UserLibraryEntry[]>([]);
  const [builtinCount, setBuiltinCount] = useState<number>(44);
  const [userLibraryDir, setUserLibraryDir] = useState<string>('');
  const [resolvingGaps, setResolvingGaps] = useState(false);
  const [resolveGapsMsg, setResolveGapsMsg] = useState('');
  const [lastScanReusedSnapshot, setLastScanReusedSnapshot] = useState(false);
  const [exemptParts, setExemptParts] = useState<ExemptPartEntry[]>([]);
  const [feedbackEntries, setFeedbackEntries] = useState<UserFeedbackEntry[]>([]);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [feedbackInitialTab, setFeedbackInitialTab] = useState<'feedback' | 'export'>('feedback');
  const [feedbackPrefill, setFeedbackPrefill] = useState<FeedbackPrefill | null>(null);
  const [aiReviewing, setAiReviewing] = useState(false);
  const [aiFindings, setAiFindings] = useState<Finding[]>([]);
  const [aiReviewStats, setAiReviewStats] = useState<{
    keptCount: number;
    droppedHallucinations: number;
    droppedDuplicates: number;
    warnings?: string[];
  } | null>(null);
  const [compilerOpen, setCompilerOpen] = useState(false);
  const [compilerTarget, setCompilerTarget] = useState<CompilerTarget | null>(null);
  const [runs, setRuns] = useState<RunRecordSummary[]>([]);
  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [lightboxImg, setLightboxImg] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [modelConfig, setModelConfig] = useState<ModelConfig>(loadSavedModelConfig);
  const [pendingPrompt, setPendingPrompt] = useState<{ id: number; text: string } | null>(null);
  const aiReviewEpoch = useRef(0);
  useEffect(() => { aiReviewEpoch.current++; }, [projectPath]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const hasApiKey = Boolean(
    modelConfig.apiKey.trim() ||
      modelConfig.provider.toLowerCase().includes('ollama') ||
      (modelConfig.baseUrl ?? '').includes('127.0.0.1') ||
      (modelConfig.baseUrl ?? '').includes('localhost'),
  );

  useEffect(() => {
    const apply = () => {
      const effective = resolveEffectiveTheme(themePref);
      setTheme(effective);
      const isDark = effective === 'dark';
      document.documentElement.classList.toggle('dark', isDark);
      document.documentElement.style.backgroundColor = isDark ? '#0D1117' : '#F5F7FA';
      document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    };
    apply();
    try {
      localStorage.setItem('ohmwatch_ui_theme', themePref);
    } catch {
      // ignore
    }
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (themePref === 'system' && mq) {
      mq.addEventListener?.('change', apply);
      return () => mq.removeEventListener?.('change', apply);
    }
  }, [themePref]);

  // Global Command Palette shortcut (Ctrl/Cmd + K)
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, []);

  const loadUserLibrary = useCallback(async () => {
    try {
      const [libResp, learnedResp] = await Promise.all([
        fetch(apiUrl('/api/datasheet/library')),
        fetch(apiUrl('/api/learned')),
      ]);
      if (libResp.ok) {
        const data = await libResp.json();
        setBuiltinCount(data.builtinCount ?? 27);
        setUserLibraryDir(data.userDir ?? '');
        setUserLibrary(data.entries ?? []);
      }
      if (learnedResp.ok) {
        const lData = await learnedResp.json();
        setExemptParts(Array.isArray(lData.exemptParts) ? lData.exemptParts : []);
        setFeedbackEntries(Array.isArray(lData.feedbackEntries) ? lData.feedbackEntries : []);
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshHealth = useCallback(async (): Promise<boolean> => {
    try {
      const healthResp = await fetch(apiUrl('/api/health'));
      if (!healthResp.ok) return false;
      const healthData = await healthResp.json();
      setEngineStatus('online');
      setLcedaStatus({
        detected: typeof healthData.lcedaCliDetected === 'boolean' ? healthData.lcedaCliDetected : null,
        binaryPath: healthData.lcedaBinaryPath ?? null,
        source: healthData.lcedaBinarySource ?? null,
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  // Engine startup readiness heartbeat (tight initial backoff for instant local sidecar handshake)
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      for (let attempt = 0; attempt < 35; attempt++) {
        if (cancelled) return;
        const ok = await refreshHealth();
        if (ok) {
          try {
            const exResp = await fetch(apiUrl('/api/examples'));
            const data = await exResp.json();
            if (cancelled) return;
            setExamples(data.examples ?? []);
            setPresets(data.presets ?? []);
            if (Array.isArray(data.fabProfiles)) setFabProfiles(data.fabProfiles);
            void loadUserLibrary();
          } catch {
            // ignore
          }
          return;
        }
        const delayMs = attempt < 10 ? 60 : attempt < 20 ? 120 : 250;
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (!cancelled) setEngineStatus('offline');
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadUserLibrary, refreshHealth]);

  const currentBoardKey = useMemo(
    () => normalizeBoardKey(scan?.projectId ?? '', projectPath),
    [scan?.projectId, projectPath],
  );

  const cancelScan = useCallback(() => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
    scanEpochRef.current++;
    setScanning(false);
    setScanCancelled(true);
    showToast(t('已取消当前扫描', 'Scan cancelled'));
  }, [showToast, t]);

  const runScan = useCallback(
    async (
      targetPath: string,
      modeOverride?: 'auto' | 'custom',
      policyOverride?: BoardPolicyModel,
      opts?: {
        reuseSnapshot?: boolean;
        forceFullRescan?: boolean;
        stageOverride?: 'ALL' | ReviewStage;
        fabProfileOverride?: string;
        engine?: 'offline' | 'lceda';
      },
    ) => {
      const cleanPath = targetPath.trim();
      if (!cleanPath) return;
      // Abort any previous in-flight scan so stale async results can never bleed into the new project
      if (scanAbortRef.current) {
        scanAbortRef.current.abort();
      }
      const controller = new AbortController();
      scanAbortRef.current = controller;
      const myEpoch = ++scanEpochRef.current;

      const effectiveMode = modeOverride ?? policyMode;
      const effectiveCustom = policyOverride ?? customPolicy;
      const effectiveStage = opts?.stageOverride ?? selectedStage;
      const effectiveFab = opts?.fabProfileOverride !== undefined ? opts.fabProfileOverride : fabProfileId;
      aiReviewEpoch.current++;
      setScanning(true);
      setScanCancelled(false);
      setScanError('');
      setActivePlan(null);
      try {
        const resp = await fetch(apiUrl('/api/scan'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            projectPath: cleanPath,
            policyMode: effectiveMode,
            customPolicy: effectiveMode === 'custom' ? effectiveCustom : undefined,
            stages: effectiveStage === 'ALL' ? undefined : [effectiveStage],
            fabProfileId: effectiveFab || undefined,
            reuseSnapshot: opts?.reuseSnapshot,
            forceFullRescan: opts?.forceFullRescan,
            engine: opts?.engine,
          }),
        });
        if (myEpoch !== scanEpochRef.current) return;
        const data = await resp.json();
        if (myEpoch !== scanEpochRef.current) return;
        if (resp.status === 499 || data.cancelled) {
          setScanCancelled(true);
          return;
        }
        if (!resp.ok) {
          setScanError(data.error || '扫描失败');
          return;
        }
        setLastScanReusedSnapshot(Boolean(data.reusedSnapshot));
        const nextScan: ScanRecord = data.scan;
        const boardKey = normalizeBoardKey(nextScan.projectId, cleanPath);
        const prevSnapshot = loadPreviousScanSnapshot(boardKey);
        const diff = computeScanDiff(prevSnapshot, nextScan);
        saveScanSnapshotForDiff(boardKey, nextScan);

        setScan(nextScan);
        setAiFindings([]);
        setAiReviewStats(null);
        setScanDiff(diff);
        setStageFilter('all');
        setCheckedFingerprints(loadCheckedFindings(boardKey));
        setImages(data.images ?? []);
        setCoverage(data.datasheetCoverage ?? null);
        setBoardProfile(data.boardProfile ?? null);
        setAppliedPolicySource(data.appliedPolicySource ?? 'auto-profiled');
        if (data.activePolicy) setActivePolicy(data.activePolicy);

        // Auto-expand the first Critical/High finding so users immediately see actionable details
        const sortedFindings = [...nextScan.findings].sort(
          (a, b) => (SEVERITY_META[a.severity]?.order ?? 9) - (SEVERITY_META[b.severity]?.order ?? 9),
        );
        const firstUrgentIdx = sortedFindings.findIndex(
          (f) => f.severity === 'critical' || f.severity === 'high',
        );
        setExpandedKeys({});
        setFocusedIndex(0);
        if (firstUrgentIdx >= 0) {
          const first = sortedFindings[firstUrgentIdx];
          setExpandedKeys({ [`${first.ruleId}-${firstUrgentIdx}`]: true });
          setFocusedIndex(firstUrgentIdx);
        }

        setEngineStatus('online');
        setRecentProjects(saveRecentProject(cleanPath));
      } catch (err) {
        if (myEpoch !== scanEpochRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') {
          setScanCancelled(true);
          return;
        }
        setScanError(err instanceof Error ? err.message : String(err));
      } finally {
        if (myEpoch === scanEpochRef.current) {
          setScanning(false);
          if (scanAbortRef.current === controller) scanAbortRef.current = null;
        }
      }
    },
    [policyMode, customPolicy, selectedStage, fabProfileId],
  );

  const handleSaveLcedaPath = useCallback(async (binPath: string) => {
    setLcedaSaving(true);
    setLcedaError('');
    try {
      const resp = await fetch(apiUrl('/api/settings/lceda-path'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: binPath }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setLcedaError(data.error || '保存路径失败');
        return;
      }
      setLcedaStatus({
        detected: Boolean(data.detected),
        binaryPath: data.binaryPath ?? null,
        source: data.source ?? null,
      });
    } catch (err) {
      setLcedaError(err instanceof Error ? err.message : '保存路径失败');
    } finally {
      setLcedaSaving(false);
    }
  }, []);

  const handleBrowseLcedaBinary = useCallback(async () => {
    if (!isTauriEnv()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        directory: false,
        title: '选择嘉立创 EDA 专业版可执行文件 (lceda-pro.exe)',
        filters: [{ name: 'EasyEDA Pro CLI', extensions: ['exe', 'app'] }],
      });
      if (typeof selected === 'string' && selected) {
        await handleSaveLcedaPath(selected);
      }
    } catch {
      // ignore
    }
  }, [handleSaveLcedaPath]);

  const handleOpenPath = useCallback(async (targetPath: string) => {
    if (!targetPath) return;
    try {
      await fetch(apiUrl('/api/open-path'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
    } catch {
      // ignore
    }
  }, []);

  const handleAutoResolveGapsViaCli = useCallback(async () => {
    if (!projectPath.trim()) return;
    setResolvingGaps(true);
    setResolveGapsMsg('');
    try {
      const resp = await fetch(apiUrl('/api/datasheet/auto-resolve-cli'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setResolveGapsMsg(data.error || 'CLI 补全失败');
        return;
      }
      const okCount = Array.isArray(data.resolved) ? data.resolved.length : 0;
      const failCount = Array.isArray(data.unresolved) ? data.unresolved.length : 0;
      if (okCount > 0) {
        setResolveGapsMsg(
          `已通过 lceda-pro CLI 自动补全 ${okCount} 颗芯片并写入全局库${failCount > 0 ? `（另有 ${failCount} 颗可在芯片手册库上传 PDF 补全）` : ''}，正在自动复扫...`,
        );
        await loadUserLibrary();
        await runScan(projectPath, undefined, undefined, { reuseSnapshot: true });
        setResolveGapsMsg(
          `已通过 lceda-pro CLI 自动补全 ${okCount} 颗芯片并写入全局库${failCount > 0 ? `（另有 ${failCount} 颗可在芯片手册库上传 PDF 补全）` : ''}，已自动完成复扫。`,
        );
      } else {
        setResolveGapsMsg(
          `lceda-pro 官方库暂未直接标明这 ${failCount} 颗芯片的电压范围，可在左侧「芯片手册库」上传原厂 PDF 补全。`,
        );
      }
    } catch (err) {
      setResolveGapsMsg(err instanceof Error ? err.message : 'CLI 补全失败');
    } finally {
      setResolvingGaps(false);
    }
  }, [loadUserLibrary, projectPath, runScan]);

  const handleRunAiReview = useCallback(async () => {
    if (!projectPath.trim()) return;
    if (!hasApiKey && !modelConfig.envKey) {
      setSettingsOpen(true);
      showToast('请先配置模型 Key 或本地 Ollama 再开启 AI 拓扑复核');
      return;
    }
    const reviewEpoch = ++aiReviewEpoch.current;
    setAiReviewing(true);
    try {
      const resp = await fetch(apiUrl('/api/ai-review'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath, modelConfig }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        showToast(data.error || 'AI 拓扑复核失败');
        return;
      }
      if (reviewEpoch !== aiReviewEpoch.current) return;
      const nextAi: Finding[] = Array.isArray(data.findings) ? data.findings : [];
      setAiFindings(nextAi);
      setAiReviewStats(data.stats ? { ...data.stats, warnings: Array.isArray(data.warnings) ? data.warnings : [] } : null);
      if (Array.isArray(data.warnings) && data.warnings.length) {
        showToast(data.warnings.join('；'));
        return;
      }
      showToast(
        nextAi.length > 0
          ? `AI 拓扑复核新增 ${nextAi.length} 条建议核对项`
          : 'AI 拓扑复核完成，未发现额外可疑隐患',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'AI 拓扑复核失败');
    } finally {
      setAiReviewing(false);
    }
  }, [hasApiKey, modelConfig, projectPath, showToast]);

  const handleCreatePlan = async () => {
    if (!projectPath.trim()) return;
    setPlanning(true);
    setScanError('');
    try {
      const resp = await fetch(apiUrl('/api/plan'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectPath,
          scanId: scan?.scanId,
          policyMode,
          customPolicy: policyMode === 'custom' ? customPolicy : undefined,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setScanError(data.error || '生成修复计划失败');
        return;
      }
      setActivePlan(data.plan);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlanning(false);
    }
  };

  const handleExportMarkdown = async () => {
    if (!scan) return;
    const label = policyMode === 'auto' ? `auto (${boardProfile?.recommendedPreset ?? 'adaptive'})` : 'custom';
    let md = '';
    let filename = `${scan.projectId || 'ohmwatch'}-report.md`;
    try {
      const resp = await fetch(apiUrl('/api/report'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath: projectPath || scan.projectPath, verbose: true }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (typeof data.markdown === 'string' && data.markdown.trim()) {
          md = data.markdown;
          if (typeof data.filename === 'string' && data.filename.trim()) filename = data.filename;
        }
      }
    } catch {
      // Fallback to local report builder if server is unreachable
    }
    if (!md) md = buildMarkdownReport(scan, label);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出全流程 Markdown 报告：${a.download}`);
  };

  const handleExportHtml = () => {
    if (!scan) return;
    const label = policyMode === 'auto' ? `auto (${boardProfile?.recommendedPreset ?? 'adaptive'})` : 'custom';
    const html = buildInteractiveHtmlReport(scan, label);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${scan.projectId || 'ohmwatch'}-report.html`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出网页报告：${a.download}`);
  };

  const handleApplyTemplateToCustom = async (presetId: string) => {
    try {
      const resp = await fetch(apiUrl(`/api/policy?preset=${encodeURIComponent(presetId)}`));
      const data = await resp.json();
      if (data.policy) {
        setCustomPolicy({
          ...DEFAULT_CUSTOM_POLICY,
          ...data.policy,
          waivers: Array.isArray(data.policy.waivers) ? data.policy.waivers : [],
        });
        setPolicyMode('custom');
        setPolicySaveMsg(`已将「${presetId}」模板参数填入自定义编辑器，你可以继续任意微调。`);
      }
    } catch {
      // ignore
    }
  };

  const handleSavePolicyToProject = async () => {
    setPolicySaveMsg('');
    const toSave = policyMode === 'custom' ? customPolicy : activePolicy ?? customPolicy;
    try {
      const resp = await fetch(apiUrl('/api/policy/save'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath, policy: toSave }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setPolicySaveMsg(data.error || '写入失败');
        return;
      }
      setPolicySaveMsg(`已写入 ${data.policyPath}（CLI 与桌面端共享生效）`);
    } catch (err) {
      setPolicySaveMsg(err instanceof Error ? err.message : '写入失败');
    }
  };

  const filteredFindings = useMemo(() => {
    const det = [...(scan?.findings ?? [])].sort(
      (a, b) => (SEVERITY_META[a.severity]?.order ?? 9) - (SEVERITY_META[b.severity]?.order ?? 9),
    );
    const all = [...det, ...aiFindings];
    const byStage =
      stageFilter === 'all' ? all : all.filter((f) => (f.stage ?? 'SCH') === stageFilter);
    const bySev = severityFilter === 'all' ? byStage : byStage.filter((f) => f.severity === severityFilter);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return bySev;
    return bySev.filter(
      (f) =>
        f.ruleId.toLowerCase().includes(q) ||
        f.title.toLowerCase().includes(q) ||
        (f.evidence ?? '').toLowerCase().includes(q) ||
        f.designators.some((d) => d.toLowerCase().includes(q)) ||
        f.nets.some((n) => n.toLowerCase().includes(q)),
    );
  }, [scan, aiFindings, stageFilter, severityFilter, searchQuery]);

  // Keyboard shortcuts: Ctrl+K search, Ctrl+Enter rescan, J/K navigate, Enter expand
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (e.key === 'Escape') {
        setShortcutsOpen(false);
        setOpenMenu(false);
        setLightboxImg(null);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setActiveTab('findings');
        setTimeout(() => searchInputRef.current?.focus(), 30);
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !scanning && projectPath.trim()) {
        e.preventDefault();
        void runScan(projectPath);
      } else if (!isTyping && activeTab === 'findings' && filteredFindings.length > 0) {
        if (e.key.toLowerCase() === 'j' || e.key === 'ArrowDown') {
          e.preventDefault();
          setFocusedIndex((i) => Math.min(filteredFindings.length - 1, Math.max(0, i + 1)));
        } else if (e.key.toLowerCase() === 'k' || e.key === 'ArrowUp') {
          e.preventDefault();
          setFocusedIndex((i) => Math.max(0, i - 1));
        } else if (e.key === 'Enter' && focusedIndex >= 0 && focusedIndex < filteredFindings.length) {
          e.preventDefault();
          const f = filteredFindings[focusedIndex];
          const k = `${f.ruleId}-${focusedIndex}`;
          setExpandedKeys((prev) => ({ ...prev, [k]: !prev[k] }));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, filteredFindings, focusedIndex, projectPath, runScan, scanning]);

  const handleDeleteUserChip = async (profileId: string) => {
    try {
      const resp = await fetch(apiUrl(`/api/datasheet/library/${encodeURIComponent(profileId)}`), {
        method: 'DELETE',
      });
      if (resp.ok) {
        await loadUserLibrary();
        if (scan && projectPath) void runScan(projectPath);
      }
    } catch {
      // ignore
    }
  };

  const handleExportProfileJson = (entry: UserLibraryEntry) => {
    const blob = new Blob([JSON.stringify(entry.rawProfile, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = entry.fileName || `${entry.profile.profileId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    if (activeTab === 'gaps') void loadUserLibrary();
    if (activeTab === 'history') {
      fetch(apiUrl('/api/runs'))
        .then((r) => r.json())
        .then((d) => setRuns(d.runs ?? []))
        .catch(() => {});
    }
  }, [activeTab, loadUserLibrary]);

  // Native Tauri drag-and-drop listener
  useEffect(() => {
    if (!isTauriEnv()) return;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        unlisten = await getCurrentWebview().onDragDropEvent((event) => {
          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setDragging(true);
          } else if (event.payload.type === 'leave') {
            setDragging(false);
          } else if (event.payload.type === 'drop') {
            setDragging(false);
            const dropped = event.payload.paths?.[0];
            if (dropped) {
              setProjectPath(dropped);
              setActiveTab('findings');
              void runScan(dropped);
            }
          }
        });
      } catch {
        // ignore outside Tauri
      }
    })();
    return () => {
      if (unlisten) unlisten();
    };
  }, [runScan]);

  const handleNativeBrowse = async (pickDirectory = false) => {
    if (!isTauriEnv()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        directory: pickDirectory,
        ...(pickDirectory
          ? {}
          : { filters: [{ name: 'EasyEDA Pro Project', extensions: ['epro2', 'epro', 'zip', 'eprj3', 'esch2'] }] }),
      });
      if (typeof selected === 'string' && selected) {
        setProjectPath(selected);
        setActiveTab('findings');
        void runScan(selected);
      }
    } catch {
      // ignore
    }
  };

  const handleWindowAction = async (action: 'minimize' | 'maximize' | 'close') => {
    if (!isTauriEnv()) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      if (action === 'minimize') await win.minimize();
      if (action === 'maximize') await win.toggleMaximize();
      if (action === 'close') await win.close();
    } catch {
      // ignore
    }
  };

  const handleSaveModelConfig = (next: ModelConfig) => {
    setModelConfig(next);
    saveModelConfigToStorage(next);
  };

  const askAi = (text: string) => {
    setCopilotOpen(true);
    if (window.innerWidth < 1180) setSidebarOpen(false);
    if (!hasApiKey) {
      setSettingsOpen(true);
      return;
    }
    setPendingPrompt({ id: Date.now(), text });
  };

  const handleToggleChecked = (fp: string) => {
    setCheckedFingerprints((prev) => {
      const removing = prev.includes(fp);
      const next = removing ? prev.filter((x) => x !== fp) : [...prev, fp];
      saveCheckedFindings(currentBoardKey, next);
      showToast(removing ? '已取消「已改好」标记' : '已标记为改好，继续加油！');
      return next;
    });
  };

  const handleClearChecked = () => {
    setCheckedFingerprints([]);
    saveCheckedFindings(currentBoardKey, []);
    showToast('已重置本板改板勾选进度');
  };

  const handleToggleExpandAll = (keys: string[]) => {
    const allOpen = keys.length > 0 && keys.every((k) => expandedKeys[k]);
    if (allOpen) {
      setExpandedKeys({});
    } else {
      const next: Record<string, boolean> = {};
      for (const k of keys) next[k] = true;
      setExpandedKeys(next);
    }
  };

  const counts = useMemo(() => {
    const c = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const f of scan?.findings ?? []) {
      c[f.severity] = (c[f.severity] ?? 0) + 1;
    }
    return c;
  }, [scan]);

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: typeof AlertOctagon;
    badge?: number;
  }> = [
    { id: 'dashboard', label: t('总览 Dashboard', 'Dashboard'), icon: LayoutDashboard },
    { id: 'projects', label: t('工程库 Projects', 'Projects'), icon: FolderOpen },
    { id: 'schematic', label: t('01 原理图审查', '01 Schematic'), icon: Cpu, badge: scan?.findings.filter((f) => (f.stage ?? 'SCH') === 'SCH').length },
    { id: 'pcb', label: t('02 PCB 审查', '02 PCB Audit'), icon: Layers, badge: scan?.findings.filter((f) => f.stage === 'PCB').length },
    { id: 'gerber', label: t('03 Gerber 审查', '03 Gerber'), icon: FileCode2, badge: scan?.findings.filter((f) => f.stage === 'GBR').length },
    { id: 'fullflow', label: t('全流程链路', 'Full Flow'), icon: GitBranch },
    { id: 'findings', label: t('全部问题清单', 'All Findings'), icon: AlertOctagon, badge: scan?.findings.length },
    {
      id: 'gaps',
      label: t('芯片手册库', 'Datasheets'),
      icon: FileCode2,
      badge: coverage?.gaps.filter(
        (g) =>
          g.status !== 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE' &&
          g.status !== 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE' &&
          !(/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2),
      ).length,
    },
    { id: 'history', label: t('历史与修复', 'History'), icon: History },
    { id: 'policy', label: t('策略与设置', 'Settings'), icon: SlidersHorizontal },
  ];

  const currentBoardName = useMemo(() => {
    if (scan?.projectId) return scan.projectId;
    if (!projectPath.trim()) return '';
    return projectPath.split(/[/\\]/).filter(Boolean).pop() || projectPath;
  }, [scan, projectPath]);

  const handleTryDemo = () => {
    const preferred = examples.find((e) => e.label.includes('case2-mcu-board')) ?? examples[0];
    if (!preferred) return;
    setProjectPath(preferred.path);
    setOpenMenu(false);
    setActiveTab('schematic');
    void runScan(preferred.path);
  };

  const handleImportProject = () => {
    if (isTauriEnv()) {
      void handleNativeBrowse(false);
    } else {
      setOpenMenu(true);
      setManualPathInput(true);
    }
  };

  const handleImportGerber = () => {
    if (isTauriEnv()) {
      void handleNativeBrowse(true);
    } else {
      setOpenMenu(true);
      setManualPathInput(true);
    }
  };

  const handleSelectFinding = (f: Finding) => {
    setSelectedFinding(f);
    setInspectorOpen(true);
    setCopilotOpen(false);
  };

  const handleLocateTarget = (target: { designator?: string; net?: string; coord?: { x: number; y: number } }) => {
    setLocateRequest({ ...target, nonce: Date.now() });
    if (activeTab !== 'schematic' && activeTab !== 'pcb' && activeTab !== 'gerber') {
      const stage = selectedFinding?.stage;
      setActiveTab(stage === 'PCB' ? 'pcb' : stage === 'GBR' ? 'gerber' : 'schematic');
    }
  };

  return (
    <div className="mica-canvas relative flex h-screen w-screen flex-col overflow-hidden text-[var(--text-primary)] transition-colors duration-200">
      {/* Single-context GPU Paper Shader (welcome/dashboard only; unmounted on EDA canvases) */}
      <AmbientShaderBackdrop
        theme={theme}
        scanning={scanning}
        active={!scan || activeTab === 'dashboard' || activeTab === 'projects'}
      />
      <LiquidGlassFilters />

      {/* Drag-Drop Overlay */}
      {dragging && (
        <div className="animate-backdrop-enter pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--accent)]/12 backdrop-blur-md">
          <LiquidGlass
            radius={28}
            bezel={26}
            refraction={28}
            chromatic={4.5}
            variant="floating"
            className="animate-modal-enter flex flex-col items-center border-2 border-dashed border-[var(--accent)] px-12 py-9"
          >
            <Upload className="mb-3 h-10 w-10 text-[var(--accent)]" />
            <p className="text-base font-semibold text-[var(--text-primary)]">
              {t('松开鼠标立即只读体检', 'Drop to start read-only audit')}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {t('支持 .epro2 / .epro 归档或 .eprj3 工程目录', 'Supports .epro2 / .epro archives or .eprj3 project folders')}
            </p>
          </LiquidGlass>
        </div>
      )}

      {/* Floating Liquid Glass Command Island Titlebar */}
      <div className="relative z-30 shrink-0 px-3 pt-2.5 pb-1.5">
        <LiquidGlass
          radius={18}
          bezel={18}
          refraction={20}
          chromatic={3}
          blur={20}
          variant="bar"
          className="px-3"
        >
          <header
            data-tauri-drag-region
            onDoubleClick={() => void handleWindowAction('maximize')}
            className="flex h-11 items-center justify-between gap-3 select-none"
          >
        <div className="flex min-w-0 items-center gap-2" data-tauri-drag-region>
          <button
            onClick={() => setSidebarOpen((v) => !v)}
            title={sidebarOpen ? t('收起侧边栏', 'Collapse sidebar') : t('展开侧边栏', 'Expand sidebar')}
            className="fluent-press flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {sidebarOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
          </button>

          <div className="flex min-w-0 items-center gap-2" data-tauri-drag-region>
            <img src="/logo.svg" alt="OhmWatch" className="h-7 w-7 shrink-0 rounded-lg shadow-xs" draggable={false} />
            <span className="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">OhmWatch</span>
            {currentBoardName && (
              <>
                <span className="hidden text-[var(--text-tertiary)] sm:inline">/</span>
                <span
                  title={projectPath}
                  className="hidden max-w-[140px] truncate rounded-lg bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)] sm:inline-block md:max-w-[220px]"
                >
                  {currentBoardName}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Center Board Switcher */}
        <div className="relative flex shrink-0 items-center gap-2">
          {(currentBoardName || openMenu) && (
            <button
              onClick={() => setOpenMenu((v) => !v)}
              className="liquid-glass-pill fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:text-[var(--accent)]"
            >
              <FolderOpen className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>{currentBoardName ? t('切换电路板', 'Switch Board') : t('打开电路板', 'Open Board')}</span>
            </button>
          )}

          {projectPath.trim() && (
            <button
              onClick={() => void runScan(projectPath)}
              disabled={scanning}
              title={t('重新执行硬件体检 (Ctrl+Enter)', 'Re-run hardware audit (Ctrl+Enter)')}
              className="liquid-cta-primary fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-45"
            >
              {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              <span>{scanning ? t('体检中...', 'Scanning...') : t('重新体检', 'Rescan')}</span>
            </button>
          )}

          {openMenu && (
            <>
              <div
                className="fixed inset-0 z-30"
                onClick={() => {
                  setOpenMenu(false);
                  setManualPathInput(false);
                }}
              />
              <div
                className="liquid-glass-floating animate-modal-enter absolute top-10 left-1/2 z-40 w-80 -translate-x-1/2 rounded-2xl p-2 text-xs"
              >
                {isTauriEnv() && (
                  <div className="space-y-1 border-b border-[var(--border-subtle)] pb-2">
                    <button
                      onClick={() => {
                        setOpenMenu(false);
                        void handleNativeBrowse(false);
                      }}
                      className="fluent-press flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <Upload className="h-4 w-4 text-[var(--accent)]" />
                      <div>
                        <div className="font-medium text-[var(--text-primary)]">{t('选择电路板文件（推荐）', 'Select Board File (Recommended)')}</div>
                        <div className="text-[10px] text-[var(--text-tertiary)]">{t('支持嘉立创导出的 .epro2 / .epro / .eprj3', 'Supports EasyEDA Pro .epro2 / .epro / .eprj3')}</div>
                      </div>
                    </button>
                    <button
                      onClick={() => {
                        setOpenMenu(false);
                        void handleNativeBrowse(true);
                      }}
                      className="fluent-press flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <FolderOpen className="h-4 w-4 text-[var(--text-secondary)]" />
                      <div>
                        <div className="font-medium text-[var(--text-primary)]">{t('选择本地工程文件夹', 'Select Project Folder')}</div>
                        <div className="text-[10px] text-[var(--text-tertiary)]">{t('包含 .eprj3 / .esch2 的工程目录', 'Folder containing .eprj3 / .esch2 files')}</div>
                      </div>
                    </button>
                  </div>
                )}

                <div className="py-1.5">
                  <button
                    onClick={() => setManualPathInput((v) => !v)}
                    className="fluent-press flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span>{t('手动粘贴工程路径...', 'Paste project path manually...')}</span>
                    <ChevronRight className={`h-3.5 w-3.5 transition-transform ${manualPathInput ? 'rotate-90' : ''}`} />
                  </button>
                  {manualPathInput && (
                    <div className="mt-1.5 flex gap-1.5 px-2">
                      <input
                        type="text"
                        value={projectPath}
                        onChange={(e) => setProjectPath(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && projectPath.trim()) {
                            setOpenMenu(false);
                            setManualPathInput(false);
                            void runScan(projectPath);
                          }
                        }}
                        placeholder={t('粘贴 .epro2 或工程目录路径', 'Paste .epro2 or project folder path')}
                        className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        onClick={() => {
                          if (!projectPath.trim()) return;
                          setOpenMenu(false);
                          setManualPathInput(false);
                          void runScan(projectPath);
                        }}
                        className="rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-[11px] font-semibold text-white"
                      >
                        {t('体检', 'Scan')}
                      </button>
                    </div>
                  )}
                </div>

                {examples.length > 0 && (
                  <div className="border-t border-[var(--border-subtle)] pt-1.5">
                    <div className="px-3 py-1 text-[10px] font-medium text-[var(--text-tertiary)]">
                      {t('体验演示示例板', 'Built-in Demo Boards')}
                    </div>
                    {examples.map((ex) => (
                      <button
                        key={ex.path}
                        onClick={() => {
                          setProjectPath(ex.path);
                          setOpenMenu(false);
                          setActiveTab('findings');
                          void runScan(ex.path);
                        }}
                        className="fluent-press flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="truncate font-mono">{ex.label}</span>
                        <Play className="h-3 w-3 shrink-0 opacity-60" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Right Controls */}
        <div className="relative flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCommandOpen(true)}
            title="打开全局命令面板 (Ctrl+K)"
            className="liquid-glass-pill fluent-press hidden h-8 items-center gap-2 rounded-xl px-2.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] md:inline-flex"
          >
            <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
            <span>搜索 / 命令</span>
            <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1 font-mono text-[10px]">
              Ctrl+K
            </kbd>
          </button>

          <button
            type="button"
            data-testid="locale-toggle"
            onClick={toggleLocale}
            title={t('Switch UI to English', '切换界面为简体中文')}
            className="liquid-glass-pill fluent-press flex h-8 items-center justify-center rounded-xl px-2.5 font-mono text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--accent)]"
          >
            {locale === 'zh' ? 'EN' : '中文'}
          </button>

          <button
            onClick={() => setShortcutsOpen((v) => !v)}
            title={t('键盘快捷键速查', 'Keyboard Shortcuts')}
            className={`fluent-press flex h-8 w-8 items-center justify-center rounded-xl ${
              shortcutsOpen
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Keyboard className="h-4 w-4" />
          </button>

          {shortcutsOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setShortcutsOpen(false)} />
              <div
                className="liquid-glass-floating animate-modal-enter absolute top-10 right-0 z-40 w-64 rounded-2xl p-3 text-[11px]"
              >
                <div className="mb-2 font-semibold text-[var(--text-primary)]">
                  {t('快捷键速查', 'Keyboard Shortcuts')}
                </div>
                <div className="space-y-1.5 text-[var(--text-secondary)]">
                  <div className="flex justify-between">
                    <span>{t('搜索位号 / 网络', 'Search designator / net')}</span>
                    <kbd className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">Ctrl + K</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('重新执行体检', 'Re-run audit')}</span>
                    <kbd className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">Ctrl + Enter</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('上下切换告警', 'Navigate findings')}</span>
                    <kbd className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">J / K / ↑ / ↓</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('展开当前告警', 'Expand focused finding')}</span>
                    <kbd className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">Enter</kbd>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* 3-Mode Theme Switcher: Light / Dark / System */}
          <div className="flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-0.5">
            {([
              ['light', Sun, '浅色 Light'],
              ['dark', Moon, '深色 Dark'],
              ['system', Monitor, '跟随系统 System'],
            ] as const).map(([mode, Icon, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setThemePref(mode)}
                title={label}
                aria-label={label}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  themePref === mode
                    ? 'bg-[var(--bg-panel)] text-[var(--accent)] shadow-xs'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          <button
            onClick={() => {
              setCopilotOpen((v) => {
                const next = !v;
                if (next && window.innerWidth < 1180) setSidebarOpen(false);
                return next;
              });
            }}
            title={copilotOpen ? t('收起 AI 副驾驶', 'Collapse AI Copilot') : t('展开 AI 副驾驶（可选进阶）', 'Expand AI Copilot (Optional)')}
            className={`fluent-press flex h-8 w-8 items-center justify-center rounded-xl ${
              copilotOpen
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            {copilotOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </button>

          {isTauriEnv() && (
            <div className="ml-1 flex items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1.5">
              <button
                onClick={() => void handleWindowAction('minimize')}
                className="fluent-press flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => void handleWindowAction('maximize')}
                className="fluent-press flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <Square className="h-3 w-3" />
              </button>
              <button
                onClick={() => void handleWindowAction('close')}
                className="fluent-press flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[#E81123] hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
          </header>
        </LiquidGlass>
      </div>

      {/* Main 3-Zone Floating Studio Layout */}
      <div className="relative z-10 flex min-h-0 flex-1 gap-2.5 px-3 pb-3 pt-1">
        <aside
          className={`acrylic-panel flex shrink-0 flex-col justify-between rounded-2xl border border-[var(--border-strong)] p-2 shadow-sm transition-[width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            sidebarOpen ? 'w-52' : 'w-[58px]'
          }`}
        >
          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setActiveTab(item.id)}
                  title={!sidebarOpen ? item.label : undefined}
                  className={`fluent-press relative flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs ${
                    active
                      ? 'liquid-glass-pill font-semibold text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span
                    className={`absolute top-2 bottom-2 left-0.5 w-[3px] rounded-full bg-[var(--accent)] transition-all duration-200 ${
                      active ? 'scale-y-100 opacity-100' : 'scale-y-0 opacity-0'
                    }`}
                  />
                  <Icon
                    className={`h-4 w-4 shrink-0 transition-colors ${
                      active ? 'text-[var(--accent)]' : 'text-[var(--text-tertiary)]'
                    }`}
                  />
                  {sidebarOpen && (
                    <>
                      <span className="flex-1 truncate text-left">{item.label}</span>
                      {typeof item.badge === 'number' && item.badge > 0 && (
                        <span
                          className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            item.id === 'findings'
                              ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                              : 'bg-[var(--warn-soft)] text-[var(--warn)]'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Bottom Engine Readiness + Optional AI Model Entry */}
          <div className="space-y-2">
            <div
              className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-[11px]"
              title={engineStatus === 'online' ? t('本地离线体检引擎在线', 'Local offline audit engine online') : t('正在连接本地引擎', 'Connecting to local engine')}
            >
              <span className="relative flex h-2 w-2 shrink-0">
                {engineStatus === 'online' && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--ok)] opacity-50" />
                )}
                <span
                  className={`relative inline-flex h-2 w-2 rounded-full ${
                    engineStatus === 'online'
                      ? 'bg-[var(--ok)]'
                      : engineStatus === 'connecting'
                        ? 'bg-[var(--warn)]'
                        : 'bg-[var(--danger)]'
                  }`}
                />
              </span>
              {sidebarOpen && (
                <span className="truncate text-[var(--text-secondary)]">
                  {engineStatus === 'online'
                    ? t('离线引擎就绪 · v1.0.0', 'Offline Engine · v1.0.0')
                    : engineStatus === 'connecting'
                      ? t('正在启动引擎...', 'Starting engine...')
                      : t('引擎未连接', 'Engine offline')}
                </span>
              )}
            </div>

            <button
              onClick={() => setSettingsOpen(true)}
              title={t('配置可选 AI 副驾驶模型（支持云端 Key 或本地 Ollama）', 'Configure optional AI Copilot model (Cloud Key or local Ollama)')}
              className="fluent-card fluent-card-lift fluent-press flex w-full items-center gap-2.5 rounded-2xl p-2.5 text-left"
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
                <Settings className="h-3.5 w-3.5" />
              </div>
              {sidebarOpen && (
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                    {hasApiKey ? modelConfig.provider : t('AI 副驾驶（可选）', 'AI Copilot (Optional)')}
                  </div>
                  <div className="truncate font-mono text-[10px] text-[var(--text-tertiary)]">
                    {hasApiKey ? modelConfig.model : t('离线体检免配置', 'No key needed offline')}
                  </div>
                </div>
              )}
            </button>
          </div>
        </aside>

        {/* Center Main Canvas */}
        <section key={activeTab} className="animate-view-enter flex min-w-0 flex-1 flex-col overflow-hidden">
          {(activeTab === 'dashboard' || activeTab === 'projects') && (
            <DashboardView
              mode={activeTab}
              scan={scan}
              scanning={scanning}
              projectPath={projectPath}
              recentProjects={recentProjects}
              examples={examples}
              runs={runs}
              onNavigate={setActiveTab}
              onSelectProject={(rp) => {
                setProjectPath(rp);
                setActiveTab('schematic');
                void runScan(rp);
              }}
              onImportProject={handleImportProject}
              onImportGerber={handleImportGerber}
              onStartScan={() => {
                if (projectPath.trim()) {
                  void runScan(projectPath);
                } else {
                  handleImportProject();
                }
              }}
              onSelectFinding={handleSelectFinding}
            />
          )}

          {activeTab === 'fullflow' && (
            <FullFlowAuditView
              scan={scan}
              scanning={scanning}
              projectPath={projectPath}
              onNavigate={setActiveTab}
              onStartFullScan={() => {
                if (projectPath.trim()) {
                  setSelectedStage('ALL');
                  void runScan(projectPath, undefined, undefined, { stageOverride: 'ALL' });
                } else {
                  handleImportProject();
                }
              }}
            />
          )}

          {(activeTab === 'schematic' || activeTab === 'pcb' || activeTab === 'gerber') && (
            <StageWorkbenchView
              stageMode={activeTab}
              theme={theme}
              locale={locale}
              projectPath={projectPath}
              scan={scan}
              scanning={scanning}
              selectedFinding={selectedFinding}
              locateRequest={locateRequest}
              onNavigate={setActiveTab}
              onSelectFinding={handleSelectFinding}
              onImportProject={handleImportProject}
              onImportGerber={handleImportGerber}
              onRunStageScan={(stage) => {
                if (projectPath.trim()) {
                  setSelectedStage(stage);
                  void runScan(projectPath, undefined, undefined, { stageOverride: stage });
                } else {
                  handleImportProject();
                }
              }}
              onRunOfficialDrc={() => {
                if (projectPath.trim()) {
                  void runScan(projectPath, undefined, undefined, { forceFullRescan: true, engine: 'lceda' });
                }
              }}
            />
          )}

          {activeTab === 'findings' && (
            <FindingsView
              scan={scan}
              scanning={scanning}
              scanCancelled={scanCancelled}
              scanError={scanError}
              planning={planning}
              selectedStage={selectedStage}
              stageFilter={stageFilter}
              fabProfileId={fabProfileId}
              fabProfiles={fabProfiles}
              lcedaStatus={lcedaStatus}
              lcedaSaving={lcedaSaving}
              lcedaError={lcedaError}
              currentBoardName={currentBoardName}
              projectPath={projectPath}
              examples={examples}
              recentProjects={recentProjects}
              images={images}
              counts={counts}
              filteredFindings={filteredFindings}
              severityFilter={severityFilter}
              searchQuery={searchQuery}
              hideChecked={hideChecked}
              checkedFingerprints={checkedFingerprints}
              scanDiff={scanDiff}
              expandedKeys={expandedKeys}
              focusedIndex={focusedIndex}
              hasApiKey={hasApiKey}
              aiReviewing={aiReviewing}
              aiReviewStats={aiReviewStats}
              activePolicy={activePolicy}
              customPolicy={customPolicy}
              coverage={coverage}
              builtinCount={builtinCount}
              resolvingGaps={resolvingGaps}
              resolveGapsMsg={resolveGapsMsg}
              lastScanReusedSnapshot={lastScanReusedSnapshot}
              searchInputRef={searchInputRef}
              onSelectedStageChange={(st) => {
                setSelectedStage(st);
                if (projectPath.trim()) {
                  void runScan(projectPath, undefined, undefined, { stageOverride: st });
                }
              }}
              onStageFilterChange={setStageFilter}
              onFabProfileChange={(fp) => {
                setFabProfileId(fp);
                if (projectPath.trim()) {
                  void runScan(projectPath, undefined, undefined, { fabProfileOverride: fp });
                }
              }}
              onCancelScan={cancelScan}
              onSeverityFilterChange={setSeverityFilter}
              onSearchQueryChange={setSearchQuery}
              onToggleHideChecked={() => setHideChecked((v) => !v)}
              onToggleChecked={handleToggleChecked}
              onClearChecked={handleClearChecked}
              onToggleExpand={(k) => setExpandedKeys((prev) => ({ ...prev, [k]: !prev[k] }))}
              onToggleExpandAll={handleToggleExpandAll}
              onNotify={showToast}
              onCreatePlan={() => void handleCreatePlan()}
              onExportMarkdown={() => void handleExportMarkdown()}
              onExportHtml={handleExportHtml}
              onNativeBrowse={(dir) => void handleNativeBrowse(dir)}
              onOpenManualPath={() => {
                setOpenMenu(true);
                setManualPathInput(true);
              }}
              onTryDemo={handleTryDemo}
              onSelectRecentProject={(rp) => {
                setProjectPath(rp);
                void runScan(rp);
              }}
              onAskAi={askAi}
              onWaiveFinding={(nextPolicy, persist) => {
                setCustomPolicy(nextPolicy);
                setPolicyMode('custom');
                if (persist && projectPath.trim()) {
                  void fetch(apiUrl('/api/policy/save'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ projectPath, policy: nextPolicy }),
                  }).catch(() => {});
                }
                void runScan(projectPath, 'custom', nextPolicy, { reuseSnapshot: true });
              }}
              onForceRescan={() => void runScan(projectPath, undefined, undefined, { forceFullRescan: true })}
              onOpenLightbox={setLightboxImg}
              onBrowseLcedaBinary={() => void handleBrowseLcedaBinary()}
              onSaveLcedaPath={(p) => void handleSaveLcedaPath(p)}
              onRefreshLcedaStatus={() => void refreshHealth()}
              onAutoResolveGapsViaCli={() => void handleAutoResolveGapsViaCli()}
              onRunAiReview={() => void handleRunAiReview()}
              onOpenModelSettings={() => setSettingsOpen(true)}
              onOpenFeedback={(tab = 'feedback', f) => {
                setFeedbackInitialTab(tab);
                if (f) {
                  const comps = (scan?.snapshot?.components ?? []) as Array<{
                    designator: string;
                    partNumber?: string;
                  }>;
                  const pns = Array.from(
                    new Set(
                      f.designators
                        .map((d) => comps.find((c) => c.designator === d)?.partNumber?.trim())
                        .filter((x): x is string => Boolean(x)),
                    ),
                  );
                  setFeedbackPrefill({
                    kind: 'wrong_diagnosis',
                    ruleId: f.ruleId,
                    toolClaimed: `[${f.severity}] ${f.title}`,
                    partNumbers: pns,
                  });
                } else {
                  setFeedbackPrefill(null);
                }
                setFeedbackModalOpen(true);
              }}
            />
          )}

          {activeTab === 'gaps' && (
            <Suspense fallback={null}>
              <DatasheetLibraryView
                builtinCount={builtinCount}
                coverage={coverage}
                gapsSubTab={gapsSubTab}
                userLibrary={userLibrary}
                userLibraryDir={userLibraryDir}
                resolvingGaps={resolvingGaps}
                resolveGapsMsg={resolveGapsMsg}
                exemptParts={exemptParts}
                onSubTabChange={setGapsSubTab}
                onOpenCompiler={(target) => {
                  setCompilerTarget(target);
                  setCompilerOpen(true);
                }}
                onAutoResolveGapsViaCli={() => void handleAutoResolveGapsViaCli()}
                onMarkExemptNonIc={async (partNumber) => {
                  if (!partNumber.trim()) return;
                  const resp = await fetch(apiUrl('/api/learned/exempt-part'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ partNumber: partNumber.trim(), category: 'connector' }),
                  });
                  if (resp.ok) {
                    await loadUserLibrary();
                    if (scan && projectPath) {
                      await runScan(projectPath, undefined, undefined, { reuseSnapshot: true });
                    }
                    showToast(`已将 ${partNumber.trim()} 永久标记为非 IC（跨板生效）`);
                  }
                }}
                onRemoveExemptNonIc={async (partNumber) => {
                  const resp = await fetch(
                    apiUrl(`/api/learned/exempt-part/${encodeURIComponent(partNumber)}`),
                    { method: 'DELETE' },
                  );
                  if (resp.ok) {
                    await loadUserLibrary();
                    if (scan && projectPath) {
                      await runScan(projectPath, undefined, undefined, { reuseSnapshot: true });
                    }
                    showToast(`已撤销对 ${partNumber} 的非 IC 豁免`);
                  }
                }}
                onAskAi={askAi}
                onExportProfileJson={handleExportProfileJson}
                onDeleteUserChip={(id) => void handleDeleteUserChip(id)}
                onOpenContributionExport={() => {
                  setFeedbackInitialTab('export');
                  setFeedbackPrefill(null);
                  setFeedbackModalOpen(true);
                }}
              />
            </Suspense>
          )}

          {activeTab === 'policy' && (
            <Suspense fallback={null}>
              <PolicySettingsView
                projectPath={projectPath}
                scanning={scanning}
                policyMode={policyMode}
                customPolicy={customPolicy}
                activePolicy={activePolicy}
                boardProfile={boardProfile}
                appliedPolicySource={appliedPolicySource}
                presets={presets}
                policySaveMsg={policySaveMsg}
                lcedaStatus={lcedaStatus}
                lcedaSaving={lcedaSaving}
                lcedaError={lcedaError}
                onPolicyModeChange={setPolicyMode}
                onCustomPolicyChange={(updater) => setCustomPolicy(updater)}
                onApplyTemplateToCustom={(id) => void handleApplyTemplateToCustom(id)}
                onSavePolicyToProject={() => void handleSavePolicyToProject()}
                onApplyAndRescan={() => {
                  setActiveTab('findings');
                  void runScan(projectPath, policyMode, customPolicy, { reuseSnapshot: true });
                }}
                onBrowseLcedaBinary={() => void handleBrowseLcedaBinary()}
                onSaveLcedaPath={(p) => void handleSaveLcedaPath(p)}
                onRefreshLcedaStatus={() => void refreshHealth()}
              />
            </Suspense>
          )}

          {activeTab === 'history' && (
            <Suspense fallback={null}>
              <RepairHistoryView runs={runs} onOpenPath={(p) => void handleOpenPath(p)} />
            </Suspense>
          )}
        </section>

        {/* Collapsible Right Unified Evidence Inspector Drawer */}
        {inspectorOpen && selectedFinding && !copilotOpen && (
          <aside className="w-[360px] max-w-[44vw] shrink-0 overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-panel)] shadow-lg">
            <FindingEvidenceDrawer
              finding={selectedFinding}
              onClose={() => setInspectorOpen(false)}
              onLocateTarget={handleLocateTarget}
              onAskAi={(f) =>
                askAi(
                  `请结合以下确定性审查证据解释问题并给出可执行修改步骤：\n规则：${f.ruleId}（${f.title}）\n位号：${f.designators.join(', ') || '无'}\n网络：${f.nets.join(', ') || '无'}\n证据：${f.evidence}`,
                )
              }
              onCopyEvidence={(text) => {
                void navigator.clipboard?.writeText(text);
                showToast('已复制结构化证据到剪贴板');
              }}
              onFeedback={(f) => {
                setFeedbackInitialTab('feedback');
                const comps = (scan?.snapshot?.components ?? []) as Array<{
                  designator: string;
                  partNumber?: string;
                }>;
                const pns = Array.from(
                  new Set(
                    f.designators
                      .map((d) => comps.find((c) => c.designator === d)?.partNumber?.trim())
                      .filter((x): x is string => Boolean(x)),
                  ),
                );
                setFeedbackPrefill({
                  kind: 'wrong_diagnosis',
                  ruleId: f.ruleId,
                  toolClaimed: `[${f.severity}] ${f.title}`,
                  partNumbers: pns,
                });
                setFeedbackModalOpen(true);
              }}
            />
          </aside>
        )}

        {/* Collapsible Right Floating Glass Assistant-UI Dock (Default Collapsed, Lazy Loaded) */}
        <aside
          className={`overflow-hidden rounded-2xl transition-[width,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            copilotOpen
              ? 'w-[360px] max-w-[44vw] shrink-0 border border-[var(--border-strong)] opacity-100 shadow-lg'
              : 'w-0 min-w-0 border-0 opacity-0'
          }`}
        >
          <div className="h-full w-full min-w-[300px]">
            {copilotEverOpened && (
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin text-[var(--accent)]" />
                    Loading Copilot...
                  </div>
                }
              >
                <AssistantPanel
                  projectPath={projectPath}
                  presetName={policyMode === 'auto' ? (boardProfile?.recommendedPreset ?? 'mcu-mainboard') : 'custom'}
                  modelConfig={modelConfig}
                  pendingPrompt={pendingPrompt}
                  onOpenModelSettings={() => setSettingsOpen(true)}
                />
              </Suspense>
            )}
          </div>
        </aside>
      </div>

      {/* Schematic Lightbox */}
      {lightboxImg && (
        <div
          onClick={() => setLightboxImg(null)}
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-md"
        >
          <button
            onClick={() => setLightboxImg(null)}
            className="fluent-press absolute top-4 right-4 rounded-full bg-white/90 p-2 text-slate-900 shadow-lg hover:bg-white"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxImg}
            alt="Schematic Zoom"
            onClick={(e) => e.stopPropagation()}
            className="animate-modal-enter max-h-[90vh] max-w-[92vw] rounded-2xl border border-white/20 bg-white object-contain shadow-2xl"
          />
        </div>
      )}

      {activePlan && (
        <Suspense fallback={null}>
          <FixPlanModal
            plan={activePlan}
            onClose={() => setActivePlan(null)}
            onOpenPath={(p) => void handleOpenPath(p)}
            onApplied={() => {
              if (activeTab === 'history') {
                fetch(apiUrl('/api/runs'))
                  .then((r) => r.json())
                  .then((d) => setRuns(d.runs ?? []))
                  .catch(() => {});
              }
            }}
          />
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={null}>
          <ModelSettingsModal
            open={settingsOpen}
            config={modelConfig}
            onClose={() => setSettingsOpen(false)}
            onSave={handleSaveModelConfig}
          />
        </Suspense>
      )}

      {compilerOpen && (
        <Suspense fallback={null}>
          <DatasheetCompilerModal
            open={compilerOpen}
            target={compilerTarget}
            projectPath={projectPath}
            modelConfig={modelConfig}
            onClose={() => setCompilerOpen(false)}
            onOpenModelSettings={() => setSettingsOpen(true)}
            onSaved={() => {
              void loadUserLibrary();
              if (scan && projectPath) void runScan(projectPath, undefined, undefined, { reuseSnapshot: true });
            }}
          />
        </Suspense>
      )}

      {feedbackModalOpen && (
        <Suspense fallback={null}>
          <ContributionFeedbackModal
            open={feedbackModalOpen}
            initialTab={feedbackInitialTab}
            prefill={feedbackPrefill}
            boardName={currentBoardName}
            scanFindings={scan?.findings ?? []}
            snapshotComponents={(scan?.snapshot?.components ?? []) as Array<{ designator: string; partNumber?: string }>}
            userLibrary={userLibrary}
            exemptParts={exemptParts}
            feedbackEntries={feedbackEntries}
            onClose={() => setFeedbackModalOpen(false)}
            onSavedFeedback={() => loadUserLibrary()}
            onDeleteFeedback={async (id) => {
              const resp = await fetch(apiUrl(`/api/learned/feedback/${encodeURIComponent(id)}`), {
                method: 'DELETE',
              });
              if (resp.ok) {
                await loadUserLibrary();
                showToast('已删除该条反馈');
              }
            }}
            onNotify={showToast}
          />
        </Suspense>
      )}

      {/* Global Liquid Glass Command Palette (Ctrl+K) */}
      <CommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        scanning={scanning}
        recentProjects={recentProjects}
        components={(scan?.snapshot?.components ?? []).map((c) => ({
          designator: c.designator,
          partNumber: c.partNumber,
          value: c.value,
        }))}
        onNavigate={setActiveTab}
        onStartScan={() => {
          if (projectPath.trim()) void runScan(projectPath);
          else handleImportProject();
        }}
        onStopScan={cancelScan}
        onImportProject={handleImportProject}
        onImportGerber={handleImportGerber}
        onSelectProject={(rp) => {
          setProjectPath(rp);
          setActiveTab('schematic');
          void runScan(rp);
        }}
        onLocateComponent={(designator) => {
          setActiveTab('schematic');
          setLocateRequest({ designator, nonce: Date.now() });
        }}
        onSetTheme={setThemePref}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Global Raycast/Linear-style Liquid Glass Floating Toast */}
      {toastMsg && (
        <div className="liquid-glass-floating animate-toast-enter pointer-events-none fixed right-5 bottom-5 z-50 flex items-center gap-2.5 rounded-2xl px-4 py-2.5 text-xs font-medium text-[var(--text-primary)]">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--ok)]" />
          <span>{toastMsg}</span>
        </div>
      )}
    </div>
  );
}
