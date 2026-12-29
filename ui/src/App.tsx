import { RecentBoards } from './components/RecentBoards.tsx';
import { clearRecentProjects, rememberStats, type Revision, captureRevision, isGerber } from './lib/revisions.ts';
import { scanRequest, scanConflict } from './lib/scanRequest.ts';
import type { ScanRequest } from './types/scanRequest.ts';
import { getVendorPreset } from '../../src/llm/vendorRegistry.ts';
import { DeferredView } from './components/DeferredView.tsx';
import { requestHtmlReport, requestReport } from './lib/reportRequest.ts';
import { preservePreviousReview } from './aiReviewState';
import { Handoff } from './components/Handoff.tsx';
import type { Probe } from './lib/fabGate.ts';
import { Companion } from './components/Consultation.tsx';
import { LiveWatch, useDock } from './components/CompanionControls.tsx';
import { canonicalFindingConclusion } from './lib/findingTiers.ts';
import { exampleCategory, exampleTitle } from './lib/exampleDisplay.ts';
import { plainTerm, readPlainMode, savePlainMode } from './lib/plainLanguage.ts';
import { PlainMode } from './components/PlainAdvice.tsx';
import { retryableLazy } from './components/LazyChunkBoundary.tsx';
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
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
  PanelRightClose,
  PanelRightOpen,
  Play,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Upload,
  X,
  Activity,
  Zap,
} from 'lucide-react';
import { CommandPalette } from './components/workspace/CommandPalette.tsx';
import { DashboardView } from './components/workspace/DashboardView.tsx';
import { FullFlowAuditView } from './components/workspace/FullFlowAuditView.tsx';
import type { RightRailTab } from './components/workspace/StageWorkbenchView.tsx';
import { StageStatePill } from './components/workspace/StatusBadge.tsx';
import { TutorialFlowBanner, type TutorialComparisonState } from './components/workspace/TutorialFlowBanner.tsx';
import type { FeedbackPrefill } from './components/ContributionFeedbackModal.tsx';
import type { CompilerTarget } from './components/DatasheetCompilerModal.tsx';
import type { FixPlanData } from './components/FixPlanModal.tsx';
import type { ModelConfig } from './components/ModelSettingsModal.tsx';

// Lazy-load secondary views, AI Copilot (880 kB agent-sdk), and modals for instant cold startup
const FabGate = retryableLazy(() => import('./components/FabGate.tsx').then(m => ({ default: m.FabGate })));
const CircuitLab = retryableLazy(() => import('./components/workspace/CircuitLab.tsx').then(m => ({ default: m.CircuitLab })));
const StageWorkbenchView = retryableLazy(() => import('./components/workspace/StageWorkbenchView.tsx').then(m => ({ default: m.StageWorkbenchView })));
const RevisionPanel = retryableLazy(() => import('./components/RevisionPanel.tsx').then(m => ({ default: m.RevisionPanel })));
const BringupPlanView = retryableLazy(() =>
  import('./components/workspace/BringupPlanView.tsx').then((m) => ({ default: m.BringupPlanView })),
);
const PowerOnLabView = retryableLazy(() =>
  import('./components/workspace/PowerOnLabView.tsx').then((m) => ({ default: m.PowerOnLabView })),
);
const FindingsView = retryableLazy(() =>
  import('./components/FindingsView.tsx').then((m) => ({ default: m.FindingsView })),
);
const AssistantPanel = retryableLazy(() =>
  import('./components/AssistantPanel.tsx').then((m) => ({ default: m.AssistantPanel })),
);
const DatasheetLibraryView = retryableLazy(() =>
  import('./components/DatasheetLibraryView.tsx').then((m) => ({ default: m.DatasheetLibraryView })),
);
const PolicySettingsView = retryableLazy(() =>
  import('./components/PolicySettingsView.tsx').then((m) => ({ default: m.PolicySettingsView })),
);
const RepairHistoryView = retryableLazy(() =>
  import('./components/RepairHistoryView.tsx').then((m) => ({ default: m.RepairHistoryView })),
);
const FixPlanModal = retryableLazy(() =>
  import('./components/FixPlanModal.tsx').then((m) => ({ default: m.FixPlanModal })),
);
const ModelSettingsModal = retryableLazy(() =>
  import('./components/ModelSettingsModal.tsx').then((m) => ({ default: m.ModelSettingsModal })),
);
const DatasheetCompilerModal = retryableLazy(() =>
  import('./components/DatasheetCompilerModal.tsx').then((m) => ({ default: m.DatasheetCompilerModal })),
);
const ContributionFeedbackModal = retryableLazy(() =>
  import('./components/ContributionFeedbackModal.tsx').then((m) => ({
    default: m.ContributionFeedbackModal,
  })),
);
const UpdateModal = retryableLazy(() =>
  import('./components/UpdateModal.tsx').then((m) => ({ default: m.UpdateModal })),
);
import type { UpdateCheckInfo } from './components/UpdateModal.tsx';
import { apiUrl, isTauriEnv } from './lib/api.ts';
import { openPathInFolder, saveExportedEpro2, saveTextDocument } from './lib/desktopActions.ts';
import { liveLocate } from './lib/liveLocate.ts';
import { createUpdateChecks, messageCode, scanMessageCode, statusMessage, type MessageCode } from './lib/updateState.ts';
import { localizeFindingDisplay, useI18n } from './lib/i18n.tsx';
import { getStageTabLabel, summarizeWorkbenchCounts } from './lib/workbenchMetrics.ts';
import { resolveBoundPreflight } from './lib/simulationPreflightDisplay.ts';
import {
  buildMarkdownReport,
  computeScanDiff,
  WORKBENCH_APP_VERSION,
  withWaiver,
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
} from './lib/workbenchCore.ts';
import {
  DEFAULT_CUSTOM_POLICY,
  SEVERITY_META,
  type AiToolCallRecordUi,
  type BoardPolicyModel,
  type BoardProfileData,
  type CrossReviewNoteUi,
  type DatasheetCoverageSummary,
  type ExampleItem,
  type ExemptPartEntry,
  type FabProfileItem,
  type Finding,
  type InvestigationPacketUi,
  type LcedaStatus,
  type NavTab,
  type PowerOnSimulationModel,
  type PresetItem,
  type ReviewStage,
  type RunRecordSummary,
  type ScanDiffSummary,
  type ScanRecord,
  type UserFeedbackEntry,
  type UserLibraryEntry,
} from './types/workbench.ts';

function tabForFinding(finding: Finding): NavTab {
  if (finding.stage === 'GBR') return 'gerber';
  if (finding.stage === 'PCB' || finding.stage === 'SYNC') return 'pcb';
  return 'schematic';
}

export function App() {
  const { locale, toggleLocale, t } = useI18n();
  const [plain, setPlain] = useState(readPlainMode);
  const hints: Partial<Record<NavTab, string>> = plain ? {
    schematic: plainTerm('SCH', locale),
    pcb: plainTerm('PCB', locale),
    gerber: plainTerm('Gerber', locale) + ' ' + plainTerm('CAM', locale),
    poweron: plainTerm('poweron', locale),
    circuit: plainTerm('SPICE', locale),
  } : {};
  const [themePref, setThemePref] = useState<ThemePreference>(loadSavedTheme);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => resolveEffectiveTheme(loadSavedTheme()));
  const [commandOpen, setCommandOpen] = useState(false);
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null);
  const [rightRailOpen, setRightRailOpen] = useState(true);
  const [rightRailTab, setRightRailTab] = useState<RightRailTab>('issues');
  const [lastWorkbenchStage, setLastWorkbenchStage] = useState<'schematic' | 'pcb' | 'gerber' | 'fullflow' | 'poweron' | 'bringup'>('schematic');
  const dock = useDock();
  const [watchable, setWatchable] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [locateRequest, setLocateRequest] = useState<{
    designator?: string;
    pin?: string;
    split?: boolean;
    boardId?: string;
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

  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [comparing, setComparing] = useState(false);
  const [circuitMounted, setCircuitMounted] = useState(false);
  const clearRecent = () => {
    clearRecentProjects();
    setRecentProjects([]);
  };
  const [recentProjects, setRecentProjects] = useState<string[]>(loadRecentProjects);
  const [openMenu, setOpenMenu] = useState(false);
  const projectMenuTrigger = useRef<HTMLButtonElement>(null);
  const projectMenuContent = useRef<HTMLDivElement>(null);
  const auditTrigger = useRef<HTMLButtonElement>(null);
  const [manualPathInput, setManualPathInput] = useState(false);
  const [manualPathDraft, setManualPathDraft] = useState('');
  const manualPathField = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (openMenu && manualPathInput) manualPathField.current?.focus();
  }, [openMenu, manualPathInput]);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [assistantHost, setAssistantHost] = useState<HTMLDivElement | null>(null);
  const [copilotEverOpened, setCopilotEverOpened] = useState(false);
  useEffect(() => {
    if ((copilotOpen || rightRailTab === 'ai') && !copilotEverOpened) setCopilotEverOpened(true);
  }, [copilotOpen, rightRailTab, copilotEverOpened]);
  const [activeTab, commitActiveTab] = useState<NavTab>('dashboard');
  const setActiveTab = useCallback((tab: NavTab) => {
    if (tab === activeTab) return;
    setSelectedFinding(null);
    setLocateRequest(null);
    if (tab === 'circuit') setCircuitMounted(true);
    commitActiveTab(tab);
  }, [activeTab]);
  useEffect(() => {
    if (activeTab === 'schematic' || activeTab === 'pcb' || activeTab === 'gerber' || activeTab === 'fullflow' || activeTab === 'poweron' || activeTab === 'bringup') {
      setLastWorkbenchStage(activeTab);
    }
  }, [activeTab]);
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
  const [simPreflightEnabled, setSimPreflightEnabled] = useState(false);
  const planTrigger = useRef<HTMLElement | null>(null);
  const [planning, setPlanning] = useState(false);
  const [scannedPath,setScannedPath]=useState('');
  const [scanFailure, setScanFailure] = useState<{ code: MessageCode; status?: number } | null>(null);
  const scanError = scanFailure ? statusMessage(locale, scanFailure.code) : '';
  const scanEpochRef = useRef(0);
  const scanAbortRef = useRef<AbortController | null>(null);
  const retryScanRef = useRef<(() => void) | null>(null);
  const [scan, setScan] = useState<ScanRecord | null>(null);
  const [powerOnModel, setPowerOnModel] = useState<PowerOnSimulationModel | null>(null);
  const [scanDiff, setScanDiff] = useState<ScanDiffSummary | null>(null);
  const [checkedFingerprints, setCheckedFingerprints] = useState<string[]>([]);
  const [hideChecked, setHideChecked] = useState(false);
  const [activePlan, setActivePlan] = useState<FixPlanData | null>(null);
  const [tutorialComparison, setTutorialComparison] = useState<TutorialComparisonState | null>(null);
  const [images, setImages] = useState<string[]>([]);
  const [coverage, setCoverage] = useState<DatasheetCoverageSummary | null>(null);
  const [gapsSubTab, setGapsSubTab] = useState<'gaps' | 'covered' | 'library'>('gaps');
  const [userLibrary, setUserLibrary] = useState<UserLibraryEntry[]>([]);
  const [builtinCount, setBuiltinCount] = useState<number>(0);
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
  const [crossReviewNotes, setCrossReviewNotes] = useState<CrossReviewNoteUi[]>([]);
  const [aiToolCalls, setAiToolCalls] = useState<AiToolCallRecordUi[]>([]);
  const [investigationPacket, setInvestigationPacket] = useState<InvestigationPacketUi | null>(null);
  const [aiReviewStats, setAiReviewStats] = useState<{
    keptCount: number;
    droppedHallucinations: number;
    droppedDuplicates: number;
    crossReviewCount?: number;
    toolCallCount?: number;
    crossReviewModel?: string;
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
  const [toastAction, setToastAction] = useState<{ label: string; onClick: () => void } | null>(null);
  const [toastTone, setToastTone] = useState<'ok' | 'error'>('ok');
  const [appVersion, setAppVersion] = useState<string>(WORKBENCH_APP_VERSION);
  const [runtimeMode, setRuntimeMode] = useState<'installed' | 'portable' | 'dev'>('dev');
  const [dismissedUpdateVer, setDismissedUpdateVer] = useState<string>(() => {
    try {
      return localStorage.getItem('ohmwatch_dismissed_update_version') || '';
    } catch {
      return '';
    }
  });
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [beginUpdateCheck] = useState(createUpdateChecks);
  const updateStatusMsg = updateInfo ? statusMessage(locale, messageCode(updateInfo.status, 'network_error')) +
    (updateInfo.hasUpdate ? ' v' + updateInfo.latestVersion : updateInfo.status === 'up_to_date' ? ' v' + updateInfo.currentVersion : '') : '';
  const updateTrigger = useRef<HTMLElement | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [lightboxImg, setLightboxImg] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [modelConfig, setModelConfig] = useState<ModelConfig>(loadSavedModelConfig);
  const [pendingPrompt, setPendingPrompt] = useState<{ id: number; text: string } | null>(null);
  const aiReviewEpoch = useRef(0);
  const reviewController = useRef<AbortController | null>(null);
  useEffect(() => {
    setAiReviewing(false);
    return () => {
      aiReviewEpoch.current++;
      reviewController.current?.abort();
    };
  }, [projectPath]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (msg: string, action?: { label: string; onClick: () => void }, tone: 'ok' | 'error' = 'ok') => {
      setToastMsg(msg);
      setToastAction(action ?? null);
      setToastTone(tone);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setToastMsg(null);
        setToastAction(null);
        setToastTone('ok');
      }, tone === 'error' ? 5000 : action ? 5500 : 2600);
    },
    [],
  );

  const hasApiKey = Boolean(
    modelConfig.apiKey.trim() ||
    getVendorPreset(modelConfig.provider)?.apiKeyEnv ||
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
      document.documentElement.style.backgroundColor = isDark ? '#0E1116' : '#F3F5F8';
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
        if (document.querySelector('dialog[open]:not([data-command-palette])')) return;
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
        if (typeof data.builtinCount === 'number') setBuiltinCount(data.builtinCount);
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
      if (typeof healthData.version === 'string' && healthData.version.trim()) {
        setAppVersion(healthData.version.trim());
      }
      if (typeof healthData.builtinChipCount === 'number' && healthData.builtinChipCount >= 0) {
        setBuiltinCount(healthData.builtinChipCount);
      }
      if (healthData.runtimeMode === 'installed' || healthData.runtimeMode === 'portable' || healthData.runtimeMode === 'dev') {
        setRuntimeMode(healthData.runtimeMode);
      }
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
  }, []);

  const clearBoardTransientSelection = useCallback(() => {
    setSelectedFinding(null);
    setLocateRequest(null);
    setExpandedKeys({});
    setFocusedIndex(-1);
  }, []);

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
        simPreflight?: boolean;
        previous?: ScanRecord;
      },
    ): Promise<void> => {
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
      const effectiveStage = opts?.stageOverride ?? (cleanPath === scannedPath ? selectedStage : 'ALL');
      setSelectedStage(effectiveStage);
      if (cleanPath !== projectPath) setPendingPrompt(null);
      const effectiveFab = opts?.fabProfileOverride !== undefined ? opts.fabProfileOverride : fabProfileId;
      const effectiveSimPreflight = opts?.simPreflight ?? simPreflightEnabled;
      retryScanRef.current = () => void runScan(cleanPath, effectiveMode, effectiveCustom, {
        engine: opts?.engine,
        stageOverride: effectiveStage,
        fabProfileOverride: effectiveFab,
        simPreflight: effectiveSimPreflight,
        forceFullRescan: true,
      });
      aiReviewEpoch.current++;
      reviewController.current?.abort();
      setAiReviewing(false);
      setComparing(false);
      setProjectPath(cleanPath);
      if (cleanPath !== scannedPath) {
        setScannedPath('');
        setScan(null);
        setScanDiff(null);
        setImages([]);
        setCoverage(null);
        setPowerOnModel(null);
        setBoardProfile(null);
        setActivePolicy(null);
        setAppliedPolicySource('auto-profiled');
        setInvestigationPacket(null);
        setCheckedFingerprints([]);
        setAiFindings([]);
        setCrossReviewNotes([]);
        setAiToolCalls([]);
        setAiReviewStats(null);
        setLastScanReusedSnapshot(false);
      }
      setAutomatic(Boolean(opts?.previous));
      if (!opts?.previous) clearBoardTransientSelection();
      setScanning(true);
      setScanCancelled(false);
      setScanFailure(null);
      setActivePlan(null);
      setPlanning(false);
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
            simPreflight: effectiveSimPreflight,
          } satisfies ScanRequest),
        });
        if (myEpoch !== scanEpochRef.current) return;
        const data = await resp.json();
        if (myEpoch !== scanEpochRef.current) return;
        if (resp.status === 499 || data.cancelled) {
          setScanCancelled(true);
          return;
        }
        if (!resp.ok) {
          setScanFailure({ code: scanMessageCode(data.errorCode, data.error, resp.status), status: resp.status });
          setScan((prev) => (prev?.simulationPreflight ? { ...prev, simulationPreflight: undefined } : prev));
          return;
        }
        setLastScanReusedSnapshot(Boolean(data.reusedSnapshot));
        const nextScan: ScanRecord = data.scan;
        const boardKey = normalizeBoardKey(nextScan.projectId, cleanPath);
        const prevSnapshot = loadPreviousScanSnapshot(boardKey);
        const diff = computeScanDiff(opts?.previous ?? prevSnapshot, nextScan);
        setWatchable(data.watchable === true);
        saveScanSnapshotForDiff(boardKey, nextScan);

        clearBoardTransientSelection();
        setScannedPath(cleanPath);
        setScan(nextScan);
        if (data.standaloneGerber && !opts?.previous) commitActiveTab('gerber');
        setPowerOnModel(data.powerOnModel ?? null);
        setInvestigationPacket(data.investigationPacket ?? null);
        setAiFindings([]);
        setCrossReviewNotes([]);
        setAiToolCalls([]);
        setAiReviewStats(null);
        setScanDiff(diff);
        if (!opts?.previous) setStageFilter('all');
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
        const paths = saveRecentProject(cleanPath);
        rememberStats(paths, nextScan);
        setRecentProjects(paths);
        const revision = captureRevision(nextScan);
        setRevisions(prev => [revision, ...prev.filter(r => r.scanId !== revision.scanId)].slice(0, 6));
      } catch (err) {
        if (myEpoch !== scanEpochRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') {
          setScanCancelled(true);
          return;
        }
        setScanFailure({ code: 'scan_connection' });
        setScan((prev) => (prev?.simulationPreflight ? { ...prev, simulationPreflight: undefined } : prev));
      } finally {
        if (myEpoch === scanEpochRef.current) {
          setScanning(false);
          if (scanAbortRef.current === controller) scanAbortRef.current = null;
        }
      }
    },
    [clearBoardTransientSelection, policyMode, customPolicy, selectedStage, fabProfileId, simPreflightEnabled, scannedPath, projectPath],
  );

  const refreshSaved = useCallback(() => {
    if (scan && !scanAbortRef.current && scannedPath === projectPath) {
      void runScan(scannedPath, undefined, undefined, { previous: scan, engine: 'offline' });
    }
  }, [scan, scannedPath, projectPath, runScan]);

  const primaryAuditStage = activeTab === 'schematic' ? 'SCH'
    : activeTab === 'pcb' ? 'PCB'
      : activeTab === 'gerber' ? 'GBR' : 'ALL';
  const runPrimaryAudit = useCallback(() => {
    setSelectedStage(primaryAuditStage);
    void runScan(projectPath, undefined, undefined, { stageOverride: primaryAuditStage });
  }, [primaryAuditStage, projectPath, runScan]);

  const retryScan = () => {
    auditTrigger.current?.focus({ preventScroll: true });
    retryScanRef.current?.();
  };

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
        setLcedaError(t(data.error || '保存路径失败', 'Could not save the path. Check the lceda-pro executable.'));
        return;
      }
      setLcedaStatus({
        detected: Boolean(data.detected),
        binaryPath: data.binaryPath ?? null,
        source: data.source ?? null,
      });
    } catch (err) {
      setLcedaError(t(err instanceof Error ? err.message : '保存路径失败', 'Could not save the path. Check the local service.'));
    } finally {
      setLcedaSaving(false);
    }
  }, [t]);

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

  const checkForUpdates = useCallback(async () => {
    const request = beginUpdateCheck(false, false);
    if (!request) return;
    if (document.activeElement instanceof HTMLElement) updateTrigger.current = document.activeElement;
    setCheckingUpdate(true);
    let data: UpdateCheckInfo;
    try {
      const resp = await fetch(apiUrl('/api/update/check'));
      const result = await resp.json();
      data = resp.ok && result?.status ? result : {
        ok: false, currentVersion: appVersion, status: messageCode(result?.errorCode, 'network_error', resp.status),
      };
    } catch {
      data = { ok: false, currentVersion: appVersion, status: 'network_error' };
    }
    const accepted = request.finish(data.ok && data.hasUpdate === true);
    if (!accepted) return;
    setCheckingUpdate(false);
    setUpdateInfo(data);
    if (!data.hasUpdate || accepted.openModal) setUpdateModalOpen(accepted.openModal);
    if (data.status === 'up_to_date') showToast(statusMessage(locale, 'up_to_date') + ' v' + data.currentVersion);
  }, [appVersion, beginUpdateCheck, locale, showToast]);

  const handleDismissUpdateVersion = useCallback((ver: string) => {
    setDismissedUpdateVer(ver);
    try {
      localStorage.setItem('ohmwatch_dismissed_update_version', ver);
    } catch {
      // ignore
    }
  }, []);

  const handleOpenPath = useCallback(
    async (targetPath: string) => {
      const res = await openPathInFolder(targetPath);
      if (!res.ok) {
        showToast(res.error || '无法在文件夹中打开该路径', undefined, 'error');
      }
    },
    [showToast],
  );

  const handleDownloadExport = useCallback(
    async (sourcePath: string) => {
      const res = await saveExportedEpro2(sourcePath);
      if (res.cancelled) return;
      if (!res.ok) {
        showToast(res.error || '导出 .epro2 失败', undefined, 'error');
        return;
      }
      const saved = res.savedPath;
      showToast(
        saved ? `已保存修好的 .epro2：${saved.split(/[/\\]/).pop()}` : '已开始下载修好的 .epro2',
        saved ? { label: '在文件夹中查看', onClick: () => void handleOpenPath(saved) } : undefined,
      );
    },
    [handleOpenPath, showToast],
  );

  const handleAutoResolveGapsViaCli = useCallback(async () => {
    if (!projectPath.trim() || !scan || projectPath !== scannedPath) return;
    const parentEpoch = scanEpochRef.current;
    setResolvingGaps(true);
    setResolveGapsMsg('');
    try {
      const resp = await fetch(apiUrl('/api/datasheet/auto-resolve-cli'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scanRequest(projectPath, scan)),
      });
      const data = await resp.json();
      if (parentEpoch !== scanEpochRef.current) return;
      if (!resp.ok) {
        setResolveGapsMsg(scanConflict(locale, resp.status, data.errorCode) || t(data.error || 'CLI 补全失败', 'CLI lookup failed. Check lceda-pro or add a PDF.'));
        return;
      }
      const okCount = Array.isArray(data.resolved) ? data.resolved.length : 0;
      const failCount = Array.isArray(data.unresolved) ? data.unresolved.length : 0;
      if (okCount > 0) {
        setResolveGapsMsg(
          t(`已通过 lceda-pro CLI 自动补全 ${okCount} 颗芯片并写入全局库${failCount > 0 ? `（另有 ${failCount} 颗可在芯片手册库上传 PDF 补全）` : ''}，正在自动复扫...`, `Added ${okCount} profiles. ${failCount} still need datasheets. Rescanning…`),
        );
        await loadUserLibrary();
        if (parentEpoch !== scanEpochRef.current) return;
        const rescan = runScan(projectPath, undefined, undefined, { reuseSnapshot: true });
        const rescanEpoch = scanEpochRef.current;
        await rescan;
        if (rescanEpoch !== scanEpochRef.current) return;
        setResolveGapsMsg(
          t(`已通过 lceda-pro CLI 自动补全 ${okCount} 颗芯片并写入全局库${failCount > 0 ? `（另有 ${failCount} 颗可在芯片手册库上传 PDF 补全）` : ''}，已自动完成复扫。`, `Added ${okCount} profiles. ${failCount} still need datasheets. Check rescan status.`),
        );
      } else {
        setResolveGapsMsg(
          t(`lceda-pro 官方库暂未直接标明这 ${failCount} 颗芯片的电压范围，可在左侧「芯片手册库」上传原厂 PDF 补全。`, `Voltage ranges unavailable for ${failCount} parts. Upload manufacturer PDFs in Datasheets.`),
        );
      }
    } catch (err) {
      if (parentEpoch !== scanEpochRef.current) return;
      setResolveGapsMsg(t(err instanceof Error ? err.message : 'CLI 补全失败', 'CLI lookup failed. Check lceda-pro or add a PDF.'));
    } finally {
      setResolvingGaps(false);
    }
  }, [locale, loadUserLibrary, projectPath, runScan, scan, scannedPath, t]);

  const handleRunAiReview = useCallback(async () => {
    if (!projectPath.trim() || !scan || projectPath !== scannedPath) return;
    if (!hasApiKey && !modelConfig.envKey) {
      setSettingsOpen(true);
      showToast(t('请先配置模型 Key 或本地 Ollama 再开启 AI 拓扑复核', 'Configure a model key or local Ollama before starting AI review.'));
      return;
    }
    const reviewEpoch = ++aiReviewEpoch.current;
    reviewController.current?.abort();
    const controller = reviewController.current = new AbortController();
    setAiReviewing(true);
    try {
      const resp = await fetch(apiUrl('/api/ai-review'), {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...scanRequest(projectPath, scan), modelConfig }),
      });
      const data = await resp.json();
      if (reviewEpoch !== aiReviewEpoch.current) return;
      if (!resp.ok) {
        showToast(scanConflict(locale, resp.status, data.errorCode) || data.error || 'AI 拓扑复核失败');
        return;
      }
      const nextAi: Finding[] = Array.isArray(data.findings) ? data.findings : [];
      const warnings: string[] = Array.isArray(data.warnings) ? [...data.warnings] : [];
      if (data.aiComplete === false) warnings.unshift('本次 AI 复核未完成，不能视为检查通过。');
      if (preservePreviousReview(data.aiComplete, warnings.length, nextAi.length) && aiReviewStats) {
        warnings.unshift('本次未返回新建议，以下仍显示上次复核结果。');
        setAiReviewStats({ ...aiReviewStats, warnings });
        showToast(warnings.join('；'));
        return;
      }
      setAiFindings(nextAi);
      setCrossReviewNotes(Array.isArray(data.crossReviewNotes) ? data.crossReviewNotes : []);
      setAiToolCalls(Array.isArray(data.toolCalls) ? data.toolCalls : []);
      if (data.investigationPacket) setInvestigationPacket(data.investigationPacket);
      setAiReviewStats(
        data.stats
          ? {
              ...data.stats,
              crossReviewModel: typeof data.crossReviewModel === 'string' ? data.crossReviewModel : undefined,
              warnings,
            }
          : null,
      );
      if (warnings.length) {
        showToast(warnings.join('；'));
        return;
      }
      showToast(
        nextAi.length > 0
          ? `AI 拓扑复核新增 ${nextAi.length} 条建议核对项`
          : 'AI 拓扑复核完成，未发现额外可疑隐患',
      );
    } catch (err) {
      if (reviewEpoch !== aiReviewEpoch.current) return;
      showToast(err instanceof Error ? err.message : 'AI 拓扑复核失败');
    } finally {
      if (reviewEpoch === aiReviewEpoch.current) setAiReviewing(false);
    }
  }, [locale, hasApiKey, modelConfig, projectPath, showToast, aiReviewStats, scan, scannedPath]);

  const handleCreatePlan = async () => {
    if (!projectPath.trim()) return;
    const scanEpoch = scanEpochRef.current;
    // Planning disables the opener before the lazy modal mounts.
    planTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPlanning(true);
    try {
      const resp = await fetch(apiUrl('/api/plan'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...scanRequest(projectPath, scan),
          policyMode,
          customPolicy: policyMode === 'custom' ? customPolicy : undefined,
        }),
      });
      const data = await resp.json();
      if (scanEpoch !== scanEpochRef.current) return;
      if (!resp.ok) {
        showToast(scanConflict(locale, resp.status, data.errorCode) || data.error || t('生成修复计划失败', 'Could not build the repair plan'), undefined, 'error');
        return;
      }
      setActivePlan(data.plan);
    } catch (err) {
      if (scanEpoch === scanEpochRef.current) {
        showToast(err instanceof Error ? err.message : String(err), undefined, 'error');
      }
    } finally {
      if (scanEpoch === scanEpochRef.current) setPlanning(false);
    }
  };

  const handleExportMarkdown = async () => {
    if (!scan) return;
    const bound = resolveBoundPreflight({ scan, projectPath, scannedPath, scanError });
    const exportScan: ScanRecord = bound.status === 'ready' && bound.preflight
      ? { ...scan, simulationPreflight: bound.preflight }
      : { ...scan, simulationPreflight: undefined };
    const label = policyMode === 'auto' ? `auto (${boardProfile?.recommendedPreset ?? 'adaptive'})` : 'custom';
    let md = '';
    let filename = `${exportScan.projectId || 'ohmwatch'}-report.md`;
    try {
      const report = await requestReport(apiUrl('/api/report'), {
          projectPath: scannedPath || exportScan.projectPath || projectPath,
          scanId: exportScan.scanId,
          sourceHash: exportScan.sourceHash,
          verbose: true,
        }, 'markdown');
      md = report?.text ?? buildMarkdownReport(exportScan, label);
      filename = report?.filename || filename;
    } catch (error) {
      showToast(error instanceof Error ? error.message : '报告导出失败，请重新扫描。', undefined, 'error');
      return;
    }
    const res = await saveTextDocument(md, filename, 'md', 'text/markdown;charset=utf-8');
    if (res.cancelled) return;
    if (!res.ok) {
      showToast(res.error || '导出 Markdown 报告失败', undefined, 'error');
      return;
    }
    const saved = res.savedPath;
    showToast(
      `已导出全流程 Markdown 报告：${filename}`,
      saved ? { label: '在文件夹中查看', onClick: () => void handleOpenPath(saved) } : undefined,
    );
  };

  const handleExportHtml = async () => {
    if (!scan) return;
    const bound = resolveBoundPreflight({ scan, projectPath, scannedPath, scanError });
    const exportScan: ScanRecord = bound.status === 'ready' && bound.preflight
      ? { ...scan, simulationPreflight: bound.preflight }
      : { ...scan, simulationPreflight: undefined };
    const label = policyMode === 'auto' ? `auto (${boardProfile?.recommendedPreset ?? 'adaptive'})` : 'custom';
    let html = '';
    let filename = `${exportScan.projectId || 'ohmwatch'}-report.html`;
    try {
      const report = await requestHtmlReport(apiUrl('/api/report'), {
          projectPath: scannedPath || exportScan.projectPath || projectPath,
          scanId: exportScan.scanId,
          sourceHash: exportScan.sourceHash,
          verbose: true,
          format: 'html', locale,
        }, exportScan, label);
      const { localizedReportDownload } = await import('../../src/report/interactiveHtml.ts');
      html = localizedReportDownload(report.text, locale);
      filename = report.filename || filename;
    } catch (error) {
      showToast(error instanceof Error ? error.message : '报告导出失败，请重新扫描。', undefined, 'error');
      return;
    }
    const res = await saveTextDocument(html, filename, 'html', 'text/html;charset=utf-8');
    if (res.cancelled) return;
    if (!res.ok) {
      showToast(res.error || t('导出交互式离线 HTML 报告失败', 'Could not export the offline HTML report'), undefined, 'error');
      return;
    }
    const saved = res.savedPath;
    showToast(
      t(`已导出交互式离线 HTML 报告：${filename}`, `Offline HTML report exported · ${filename}`),
      saved ? { label: '在文件夹中查看', onClick: () => void handleOpenPath(saved) } : undefined,
    );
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
        (locale === 'en' && localizeFindingDisplay(f, locale).title.toLowerCase().includes(q)) ||
        (f.evidence ?? '').toLowerCase().includes(q) ||
        f.designators.some((d) => d.toLowerCase().includes(q)) ||
        f.nets.some((n) => n.toLowerCase().includes(q)),
    );
  }, [scan, aiFindings, stageFilter, severityFilter, searchQuery, locale]);

  // Keyboard shortcuts: Ctrl+K commands, Ctrl+Enter rescan, J/K navigate, Enter expand
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (document.querySelector('dialog[open]')) return;
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key !== 'Escape' && target?.closest('button,a,summary,input,textarea,select,[contenteditable],[role=button],[role=link]')) return;

      if (e.key === 'Escape') {
        setShortcutsOpen(false);
        if (openMenu) {
          if (projectMenuContent.current?.contains(document.activeElement)) {
            projectMenuTrigger.current?.focus({ preventScroll: true });
          }
          setOpenMenu(false);
          setManualPathInput(false);
        }
        setLightboxImg(null);
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !scanning && projectPath.trim()) {
        e.preventDefault();
        runPrimaryAudit();
      } else if (activeTab === 'findings' && target?.matches('[data-findings-list]') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const cards = target.querySelectorAll<HTMLButtonElement>('[data-finding-toggle]');
        if (!cards.length) return;
        if (e.key === 'Enter' && cards[focusedIndex]) {
          e.preventDefault();
          cards[focusedIndex].click();
        } else if (['j', 'k', 'arrowdown', 'arrowup'].includes(e.key.toLowerCase())) {
          e.preventDefault();
          const step = ['j', 'arrowdown'].includes(e.key.toLowerCase()) ? 1 : -1;
          const next = Math.min(cards.length - 1, Math.max(0, focusedIndex + step));
          setFocusedIndex(next);
          cards[next].scrollIntoView({ block: 'nearest' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, filteredFindings, focusedIndex, openMenu, projectPath, runPrimaryAudit, scanning]);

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

  const handleExportProfileJson = async (entry: UserLibraryEntry) => {
    const filename = entry.fileName || `${entry.profile.profileId}.json`;
    const res = await saveTextDocument(
      JSON.stringify(entry.rawProfile, null, 2),
      filename,
      'json',
      'application/json;charset=utf-8',
    );
    if (res.cancelled) return;
    if (!res.ok) {
      showToast(res.error || '导出芯片档案 JSON 失败', undefined, 'error');
      return;
    }
    const saved = res.savedPath;
    showToast(
      `已导出芯片档案：${filename}`,
      saved ? { label: '在文件夹中查看', onClick: () => void handleOpenPath(saved) } : undefined,
    );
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

  const openRecent = useCallback((path: string) => {
    setTutorialComparison(null);
    setOpenMenu(false);
    const gerber = isGerber(path);
    setActiveTab(gerber ? 'gerber' : 'schematic');
    void runScan(path, undefined, undefined, { engine: 'offline', stageOverride: gerber ? 'GBR' : 'ALL' });
  }, [runScan, setActiveTab]);

  // Native Tauri drag-and-drop listener
  useEffect(() => {
    if (!isTauriEnv()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        unlisten = await getCurrentWebview().onDragDropEvent((event) => {
          if (disposed) return;
          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setDragging(true);
          } else if (event.payload.type === 'leave') {
            setDragging(false);
          } else if (event.payload.type === 'drop') {
            setDragging(false);
            const dropped = event.payload.paths?.[0];
            if (dropped) {
              openRecent(dropped);
            }
          }
        });
        if (disposed) unlisten();
      } catch {
        // ignore outside Tauri
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openRecent]);

  const handleNativeBrowse = async (pickDirectory = false, forSimulation = false, gerber = false) => {
    if (!isTauriEnv()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        directory: pickDirectory,
        ...(pickDirectory
          ? {}
          : gerber ? { filters: [{ name: 'Gerber ZIP', extensions: ['zip'] }] }
          : { filters: [{ name: 'EasyEDA Pro Project', extensions: ['epro2', 'epro', 'zip', 'eprj3', 'esch2'] }] }),
      });
      if (typeof selected === 'string' && selected) {
        setTutorialComparison(null);
        if (forSimulation) {
          void runScan(selected, undefined, undefined, {engine:'offline',forceFullRescan:true,stageOverride:'ALL'});
          return;
        }
        if (gerber) {
          setActiveTab('gerber');
          void runScan(selected, undefined, undefined, { engine: 'offline', stageOverride: 'GBR' });
          return;
        }
        setActiveTab(pickDirectory ? 'schematic' : /\.(zip|rar|7z)$/i.test(selected) && /gerber|cam/i.test(selected) ? 'gerber' : 'schematic');
        void runScan(selected);
      }
    } catch (error) {
      showToast(String(error), undefined, 'error');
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
    setCopilotEverOpened(true);
    if (activeTab === 'schematic' || activeTab === 'pcb' || activeTab === 'gerber') {
      setRightRailOpen(true);
      setRightRailTab('ai');
    } else {
      setCopilotOpen(true);
    }
    if (!hasApiKey && !modelConfig.envKey) {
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

  const currentBoardName = useMemo(() => {
    if (scan?.projectId) return scan.projectId;
    if (!projectPath.trim()) return '';
    return projectPath.split(/[/\\]/).filter(Boolean).pop() || projectPath;
  }, [scan, projectPath]);
  const scanResultContext = scan
    ? t('当前显示该工程上次完成的审查结果。', 'Showing the last completed audit for this project.')
    : t('当前工程暂无审查结果。', 'This project has no audit results yet.');

  const handleTryDemo = () => {
    const preferred =
      examples.find((e) => e.recommended) ??
      examples.find((e) => e.label.includes('STM32F103-MiniDev-Rev1')) ??
      examples[0];
    if (!preferred) return;
    setTutorialComparison(null);
    setOpenMenu(false);
    setActiveTab('schematic');
    void runScan(preferred.path);
  };

  const activeExample = useMemo(() => {
    const clean = projectPath.trim().replace(/[\\/]+$/, '').toLowerCase();
    if (!clean) return null;
    return examples.find((e) => e.path.replace(/[\\/]+$/, '').toLowerCase() === clean) ?? null;
  }, [examples, projectPath]);

  const pairedFixedExample = useMemo(() => {
    if (activeExample?.pairedFixedPath) {
      return examples.find((e) => e.path === activeExample.pairedFixedPath) ?? null;
    }
    if (tutorialComparison) {
      const baseEx = examples.find((e) => e.path === tutorialComparison.baselineProjectPath);
      if (baseEx?.pairedFixedPath) {
        return examples.find((e) => e.path === baseEx.pairedFixedPath) ?? null;
      }
    }
    return null;
  }, [activeExample, examples, tutorialComparison]);

  const pairedBuggyExample = useMemo(() => {
    if (activeExample?.pairedBuggyPath) {
      return examples.find((e) => e.path === activeExample.pairedBuggyPath) ?? null;
    }
    if (tutorialComparison) {
      return (
        examples.find((e) => e.path === tutorialComparison.baselineProjectPath) ??
        examples.find((e) => e.role === 'tutorial-buggy') ??
        null
      );
    }
    return null;
  }, [activeExample, examples, tutorialComparison]);

  const handleInspectRepairedBoard = useCallback(
    (repairedPath: string, meta: { kind: 'autofix' | 'reference'; label: string }) => {
      if (scan) {
        setTutorialComparison({
          baselineProjectPath: projectPath || scan.projectPath,
          baselineLabel: activeExample?.role === 'tutorial-buggy' ? '故障版 Rev1' : currentBoardName || '修改前',
          baselineFindings: scan.findings ?? [],
          mode: meta.kind,
          targetLabel: meta.label,
        });
      }
      setSelectedFinding(null);
      if (activeTab !== 'schematic' && activeTab !== 'pcb' && activeTab !== 'gerber' && activeTab !== 'findings') {
        setActiveTab('schematic');
      }
      void runScan(repairedPath, undefined, undefined, { stageOverride: 'ALL' });
    },
    [activeExample, activeTab, currentBoardName, projectPath, runScan, scan],
  );

  const openManualPath = () => {
    setManualPathDraft(projectPath);
    setOpenMenu(true);
    setManualPathInput(true);
  };

  const submitManualPath = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!manualPathDraft.trim()) return;
    projectMenuTrigger.current?.focus({ preventScroll: true });
    setTutorialComparison(null);
    setOpenMenu(false);
    setManualPathInput(false);
    setActiveTab('schematic');
    void runScan(manualPathDraft);
  };

  const handleImportProject = () => {
    if (isTauriEnv()) {
      void handleNativeBrowse(false);
    } else {
      openManualPath();
    }
  };

  const gerberPicker = useRef<HTMLDialogElement>(null);
  const handleImportGerber = () => {
    if (isTauriEnv()) {
      gerberPicker.current?.showModal();
    } else {
      openManualPath();
    }
  };

  const handleSelectFinding = (f: Finding | null) => {
    if (f && activeTab !== 'schematic' && activeTab !== 'pcb' && activeTab !== 'gerber') {
      setActiveTab(tabForFinding(f));
    }
    setSelectedFinding(f);
    if (!f) return;
    setRightRailOpen(true);
    setRightRailTab('issues');
    if (f.designators[0] || f.nets[0]) {
      setLocateRequest({
        designator: f.designators[0],
        net: f.nets[0],
        nonce: Date.now(),
      });
    }
  };

  const handleLocateInEda = useCallback(async (designator: string, finding?: Finding) => {
    const clean = designator.trim();
    if (!clean) return;
    showToast(await liveLocate(apiUrl('/api/locate'), locale, projectPath, clean, 'designator', scan, finding));
  }, [locale, projectPath, scan, showToast]);

  const applyPolicyWaivers = useCallback((nextPolicy: BoardPolicyModel, persist = true) => {
    setCustomPolicy(nextPolicy);
    setPolicyMode('custom');
    if (persist && projectPath.trim()) {
      void fetch(apiUrl('/api/policy/save'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath, policy: nextPolicy }),
      }).then(resp => {
        if (!resp.ok) showToast('豁免变更仅在本次扫描生效，策略保存失败。');
      }).catch(() => showToast('豁免变更仅在本次扫描生效，策略保存失败。'));
    }
    void runScan(projectPath, 'custom', nextPolicy, { reuseSnapshot: true });
  }, [projectPath, runScan, showToast]);

  const handleWaiveSingleFinding = useCallback((f: Finding, reason: string, alsoRecordFeedback = false) => {
    const base = activePolicy ?? customPolicy;
    const prevWaivers = Array.isArray(base.waivers) ? [...base.waivers] : [];
    const targetToken = f.nets[0] || f.designators[0] || f.ruleId;
    const rawReason = reason.trim() || '手动忽略，经人工复核确认';
    const normalizedReason = rawReason.length >= 6 ? rawReason : `${rawReason}（人工复核）`;
    const nextWaivers = withWaiver(prevWaivers, f, normalizedReason);
    if (nextWaivers === prevWaivers) {
      showToast('缺少可绑定的审查证据，请重新扫描后再豁免。');
      return;
    }
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: nextWaivers,
    };
    const prevPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: prevWaivers,
    };
    setSelectedFinding(null);
    applyPolicyWaivers(nextPolicy, true);

    if (alsoRecordFeedback) {
      const comps = (scan?.snapshot?.components ?? []) as Array<{ designator: string; partNumber?: string }>;
      const pns = Array.from(
        new Set(
          f.designators
            .map((d) => comps.find((c) => c.designator === d)?.partNumber?.trim())
            .filter((x): x is string => Boolean(x)),
        ),
      );
      void fetch(apiUrl('/api/learned/feedback'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'false_positive',
          boardHint: currentBoardName,
          ruleId: f.ruleId,
          partNumbers: pns,
          toolClaimed: `[${f.severity}] ${f.title}`,
          actualIssue: reason.trim() || '规则误判',
        }),
      }).catch(() => {});
    }

    showToast(`已忽略 ${targetToken}（${normalizedReason}）`, {
      label: '撤销',
      onClick: () => {
        applyPolicyWaivers(prevPolicy, true);
        showToast(`已恢复 ${targetToken}`);
      },
    });
  }, [activePolicy, customPolicy, scan, currentBoardName, applyPolicyWaivers, showToast]);

  const handleRestoreWaiver = useCallback((indexToRemove: number) => {
    const base = activePolicy ?? customPolicy;
    const currentWaivers = Array.isArray(base.waivers) ? base.waivers : [];
    const removed = currentWaivers[indexToRemove];
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: currentWaivers.filter((_, idx) => idx !== indexToRemove),
    };
    applyPolicyWaivers(nextPolicy, true);
    if (removed) showToast(`已恢复 ${removed.target}（${removed.ruleId}）`);
  }, [activePolicy, customPolicy, applyPolicyWaivers, showToast]);

  const handleRestoreAllWaivers = useCallback(() => {
    const base = activePolicy ?? customPolicy;
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: [],
    };
    applyPolicyWaivers(nextPolicy, true);
    showToast('已恢复全部忽略项并重新扫描');
  }, [activePolicy, customPolicy, applyPolicyWaivers, showToast]);

  const activeWaivers = Array.isArray((activePolicy ?? customPolicy)?.waivers)
    ? (activePolicy ?? customPolicy)!.waivers
    : [];
  const isWorkbenchTab = activeTab === 'schematic' || activeTab === 'pcb' || activeTab === 'gerber';
  const isStageOrFlowTab = isWorkbenchTab || activeTab === 'fullflow' || activeTab === 'poweron' || activeTab === 'bringup' || activeTab === 'circuit';
  const cycleTheme = () => {
    setThemePref((prev) => (prev === 'light' ? 'dark' : prev === 'dark' ? 'system' : 'light'));
  };
  const ThemeIcon = themePref === 'light' ? Sun : themePref === 'dark' ? Moon : Monitor;
  const themeTooltip =
    themePref === 'light'
      ? t('当前浅色（点击切深色）', 'Light theme (click for Dark)')
      : themePref === 'dark'
        ? t('当前深色（点击跟随系统）', 'Dark theme (click for System)')
        : t('跟随系统（点击切浅色）', 'System theme (click for Light)');

  const handleLocateTarget = (target: { designator?: string; net?: string; coord?: { x: number; y: number } }) => {
    if (activeTab !== 'schematic' && activeTab !== 'pcb' && activeTab !== 'gerber') {
      setActiveTab(selectedFinding ? tabForFinding(selectedFinding) : 'schematic');
    }
    setLocateRequest({ ...target, nonce: Date.now() });
  };

  const probe = (target: Probe) => {
    setCopilotOpen(false);
    setRightRailTab('issues');
    setActiveTab('schematic');
    setLocateRequest({ ...target, split: true, nonce: Date.now() });
  };
  const currentScan = !scanning && !scanCancelled && !scanError && scannedPath === projectPath ? scan : null;

  return (
    <Companion.Provider value={{ scan, selected: selectedFinding, locate: target =>
      probe({ ...target, boardId: selectedFinding?.boardId }) }}>
    <PlainMode.Provider value={plain}>
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-main)] text-[var(--text-primary)]">
      {/* Drag-Drop Overlay */}
      {dragging && (
        <div className="drop-guide pointer-events-none fixed inset-0 flex items-center justify-center">
          <div className="flex flex-col items-center rounded-xl border-2 border-dashed border-[var(--accent)] bg-[var(--bg-panel)] px-10 py-8 shadow-xl">
            <Upload className="mb-3 h-9 w-9 text-[var(--accent)]" />
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              {t('松开鼠标立即只读体检', 'Drop to start read-only audit')}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {t('工程 .eprj3 · .epro2 · .epro 或 Gerber .zip', 'Board .eprj3 · .epro2 · .epro or Gerber .zip')}
            </p>
          </div>
        </div>
      )}

      {/* SINGLE 44px DOCKED TOP BAR */}
      <header
        data-tauri-drag-region
        onDoubleClick={() => void handleWindowAction('maximize')}
        className="app-header glass-chrome relative z-30 flex min-h-11 flex-wrap py-1 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-secondary)] px-2.5 select-none"
      >
        {/* Left: Logo + Board Switcher Dropdown */}
        <div className="relative flex min-w-0 items-center gap-2" data-tauri-drag-region>
          <img src="/logo.svg" alt="OhmWatch" className="h-5 w-5 shrink-0 rounded" draggable={false} />
          <span className="hidden text-[12.5px] font-semibold tracking-tight text-[var(--text-primary)] sm:inline">
            OhmWatch
          </span>
          <span className="hidden text-[var(--text-tertiary)] sm:inline">/</span>
          <button
            ref={projectMenuTrigger}
            type="button"
            onClick={() => {
              if (openMenu) setManualPathInput(false);
              setOpenMenu(!openMenu);
            }}
            className="inline-flex min-w-0 max-w-[160px] shrink items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] xl:max-w-[200px]"
            aria-expanded={openMenu}
            title={projectPath || t('打开或切换工程', 'Open or switch project')}
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">{currentBoardName || t('打开工程', 'Open Board')}</span>
            <ChevronRight className={`h-3 w-3 shrink-0 text-[var(--text-tertiary)] transition-transform ${openMenu ? 'rotate-90' : ''}`} />
          </button>

          {openMenu && (
            <>
              <div
                className="fixed inset-0 z-30"
                onClick={() => {
                  setOpenMenu(false);
                  setManualPathInput(false);
                }}
              />
              <div ref={projectMenuContent} className="absolute top-9 left-0 z-40 max-h-[75vh] overflow-y-auto w-80 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-panel)] p-1.5 text-xs shadow-xl">
                {isTauriEnv() && (
                  <div className="space-y-0.5 border-b border-[var(--border-subtle)] pb-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(false);
                        void handleNativeBrowse(false);
                      }}
                      className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <Upload className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <div>
                        <div className="font-medium text-[var(--text-primary)]">{t('选择电路板文件（推荐）', 'Select Board File')}</div>
                        <div className="text-[10px] text-[var(--text-tertiary)]">.epro2 / .epro / .eprj3</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(false);
                        void handleNativeBrowse(true);
                      }}
                      className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                      <div>
                        <div className="font-medium text-[var(--text-primary)]">{t('选择工程文件夹', 'Select Project Folder')}</div>
                        <div className="text-[10px] text-[var(--text-tertiary)]">{t('含 .eprj3 / .esch2 的目录', 'Folder with .eprj3 / .esch2')}</div>
                      </div>
                    </button>
                  </div>
                )}

                <div className="py-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (manualPathInput) setManualPathInput(false);
                      else openManualPath();
                    }}
                    className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span>{t('手动粘贴工程路径...', 'Paste project path...')}</span>
                    <ChevronRight className={`h-3.5 w-3.5 transition-transform ${manualPathInput ? 'rotate-90' : ''}`} />
                  </button>
                  {manualPathInput && (
                    <form onSubmit={submitManualPath} className="mt-1 flex gap-1.5 px-1.5">
                      <input
                        ref={manualPathField}
                        type="text"
                        value={manualPathDraft}
                        onChange={(e) => setManualPathDraft(e.target.value)}
                        aria-label={t('本地工程或 Gerber 路径', 'Local board or Gerber path')}
                        placeholder={t('粘贴 .epro2 或工程目录路径', 'Paste .epro2 or folder path')}
                        className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="submit"
                        disabled={!manualPathDraft.trim()}
                        className="disabled:cursor-not-allowed disabled:opacity-50 rounded bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white"
                      >
                        {t('打开', 'Open')}
                      </button>
                    </form>
                  )}
                </div>

                <RecentBoards paths={recentProjects} open={openRecent} clear={clearRecent} />

                {examples.length > 0 && (
                  <div className="border-t border-[var(--border-subtle)] pt-1">
                    <div className="px-2.5 py-1 text-[10px] font-medium text-[var(--text-tertiary)]">
                      {t('内置验证示例板', 'Built-in Demo Boards')}
                    </div>
                    {examples.map((ex) => (
                      <button
                        key={ex.path}
                        type="button"
                        onClick={() => {
                          setTutorialComparison(null);
                          setOpenMenu(false);
                          setActiveTab('schematic');
                          void runScan(ex.path, undefined, undefined, { stageOverride: 'ALL' });
                        }}
                        className="flex w-full items-center justify-between rounded px-2.5 py-1 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span>{exampleTitle(ex, t)}
                          <small className="block text-[var(--text-tertiary)]">{exampleCategory(ex, t)}</small>
                        </span>
                        <Play className="h-3 w-3 shrink-0 opacity-60" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Center: Stage Segmented Bar (when on Workbench/FullFlow) or Section Title */}
        <div className={isStageOrFlowTab ? "stage-nav flex min-w-0 justify-center" : "flex items-center gap-1"}>
          {isStageOrFlowTab ? (
            <div className="flex flex-wrap justify-center items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-main)] p-0.5">
              {([
                { id: 'schematic' as NavTab, label: getStageTabLabel('SCH', locale), sum: scan?.stageSummaries?.SCH, icon: Cpu },
                { id: 'pcb' as NavTab, label: getStageTabLabel('PCB', locale), sum: scan?.stageSummaries?.PCB, icon: Layers },
                { id: 'gerber' as NavTab, label: getStageTabLabel('GBR', locale), sum: scan?.stageSummaries?.GBR, icon: FileCode2 },
                { id: 'fullflow' as NavTab, label: getStageTabLabel('SYNC', locale), sum: scan?.stageSummaries?.SYNC, icon: GitBranch },
                { id: 'poweron' as NavTab, label: t('虚拟上电', 'Power-On'), sum: undefined, icon: Zap },
                { id: 'bringup' as NavTab, label: t('回板点测', 'Bring-up'), sum: undefined, icon: ClipboardCheck },
                { id: 'circuit' as NavTab, label: t('电路仿真', 'Circuit'), sum: undefined, icon: Activity },
              ]).map((s) => {
                const Icon = s.icon;
                const active = activeTab === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={active}
                    title={hints[s.id]}
                    onClick={() => setActiveTab(s.id)}
                    className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-[11px] font-medium transition-colors xl:gap-1.5 xl:px-2 ${
                      active
                        ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className={`h-3 w-3 ${active ? 'text-[var(--accent)]' : 'text-[var(--text-tertiary)]'}`} />
                    <span>{s.label}</span>
                    {scan && s.id !== 'poweron' && s.id !== 'bringup' && s.id !== 'circuit' && (
                      <StageStatePill
                        runState={s.sum?.runState}
                        conclusion={s.sum?.conclusion}
                        isRunning={scanning}
                        locale={locale}
                        compact
                      />
                    )}
                    {s.id === 'poweron' && powerOnModel && (
                      <span
                        className={`h-2 w-2 rounded-full ${
                          powerOnModel.boardSummary.overallVerdict === 'DAMAGE_RISK'
                            ? 'bg-[#FF4D4F]'
                            : powerOnModel.boardSummary.overallVerdict === 'INSTABILITY_RISK'
                              ? 'bg-[#FA8C16]'
                              : powerOnModel.boardSummary.overallVerdict === 'NOMINAL'
                                ? 'bg-[#10B981]'
                                : 'bg-slate-400'
                        }`}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-[12px]">
              <span className="font-medium text-[var(--text-secondary)]">
                {activeTab === 'dashboard' || activeTab === 'projects'
                  ? t('工程总览', 'Overview')
                  : activeTab === 'findings'
                    ? t('全部问题报告', 'All Findings Report')
                    : activeTab === 'gaps'
                      ? t('芯片手册库', 'Datasheet Library')
                      : activeTab === 'history'
                        ? t('历史与修复记录', 'History & Repairs')
                        : t('策略与规则设置', 'Policy & Settings')}
              </span>
              {projectPath.trim() && (
                <button
                  type="button"
                  onClick={() => setActiveTab(lastWorkbenchStage)}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:border-[var(--accent-border)]"
                >
                  {t('返回工作台', 'Back to Workbench')}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex gap-1">
          <button className="dock-action" aria-pressed={dock.compact} onClick={() => {
            if (!dock.compact) {
              setRightRailOpen(true);
              setRightRailTab('issues');
            }
            dock.toggle();
          }}>
            {t('陪跑紧凑态', 'Compact Dock')}
          </button>
          {currentScan && <button className="dock-action revision-trigger" onClick={() => setComparing(true)}
            title={t('改板前后对比', 'Compare Revisions')}>{t('改板对比', 'Compare')}</button>}
          {currentScan && <Suspense fallback={null}><FabGate key={currentScan.scanId} scan={currentScan} checked={checkedFingerprints}
            locate={probe} model={powerOnModel} policy={activePolicy} /></Suspense>}
          {watchable && scan && scannedPath === projectPath &&
            <LiveWatch key={scannedPath} scanId={scan.scanId} refresh={refreshSaved}
              busy={scanning || scanCancelled || dragging || comparing || Boolean(scanError)} />}
        </div>
        {/* Right: Primary Scan Action + Compact Utility Controls */}
        <div className="relative flex shrink-0 items-center gap-1">
          {projectPath.trim() && (
            <label
              className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
              title={plain ? plainTerm('preflight', locale) : t('仅跑局部直流/工作点预检，默认关闭，不拖慢普通扫描', 'Run local DC/OP preflight only; off by default')}
            >
              <input
                type="checkbox"
                data-testid="sim-preflight-topbar-toggle"
                checked={simPreflightEnabled}
                disabled={scanning}
                onChange={(e) => setSimPreflightEnabled(e.target.checked)}
                className="h-3 w-3 accent-[var(--accent)]"
              />
              <span>{t('离线局部预检', 'DC Preflight')}</span>
            </label>
          )}
          {projectPath.trim() && (activeTab === 'schematic' || activeTab === 'pcb') && (
            <button
              type="button"
              onClick={() => void runScan(projectPath, undefined, undefined, { forceFullRescan: true, engine: 'lceda' })}
              disabled={scanning}
              aria-label={t('调用本机嘉立创 EDA 专业版执行官方 DRC 复核', 'Run native EasyEDA Pro DRC')}
              title={t('调用本机嘉立创 EDA 专业版执行官方 DRC 复核', 'Run native EasyEDA Pro DRC')}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>{t('官方 DRC', 'DRC')}</span>
            </button>
          )}

          {projectPath.trim() && (
            scanning ? (
              <button
                ref={auditTrigger}
                type="button"
                onClick={cancelScan}
                className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--danger)]"
              >
                <Square className="h-3 w-3" />
                <span>{t('停止', 'Stop')}</span>
              </button>
            ) : (
              <button
                ref={auditTrigger}
                type="button"
                onClick={runPrimaryAudit}
                aria-label={t('重新执行审查 (Ctrl+Enter)', 'Run audit (Ctrl+Enter)')}
                title={t('重新执行审查 (Ctrl+Enter)', 'Run audit (Ctrl+Enter)')}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                <Play className="h-3 w-3" />
                <span>
                  {activeTab === 'schematic'
                    ? t('审查 SCH', 'Audit SCH')
                    : activeTab === 'pcb'
                      ? t('审查 PCB', 'Audit PCB')
                      : activeTab === 'gerber'
                        ? t('审查 GBR', 'Audit GBR')
                        : t('全流程审查', 'Full Audit')}
                </span>
              </button>
            )
          )}

          <div className="ml-0.5 flex items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1.5">
            {updateInfo?.hasUpdate &&
              updateInfo.latestVersion &&
              updateInfo.latestVersion !== dismissedUpdateVer && (
                <button
                  type="button"
                  onClick={() => {
                    updateTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    setUpdateModalOpen(true);
                  }}
                  className="mr-1 inline-flex h-7 items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 text-[10.5px] font-semibold text-[var(--accent)] hover:brightness-105"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>{t('新版本', 'Update')} v{updateInfo.latestVersion}</span>
                </button>
              )}
            <button
              type="button"
              onClick={() => setCommandOpen(true)}
              aria-label={t('命令面板 (Ctrl+K)', 'Command Palette (Ctrl+K)')}
              title={t('命令面板 (Ctrl+K)', 'Command Palette (Ctrl+K)')}
              className="flex h-7 items-center gap-1 rounded px-1.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <Search className="h-3.5 w-3.5" />
              <kbd className="hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-1 font-mono text-[9.5px] 2xl:inline">
                Ctrl+K
              </kbd>
            </button>

            <button
              type="button"
              aria-label={t('通俗说明', 'Plain language')}
              aria-pressed={plain}
              title={plain ? t('切到专业模式', 'Switch to compact mode') : t('开启通俗说明', 'Show plain explanations')}
              onClick={() => {
                setPlain(!plain);
                savePlainMode(!plain);
              }}
              className="h-7 rounded px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]"
            >
              {plain ? t('通俗说明', 'Plain') : t('专业', 'Pro')}
            </button>
            <button
              type="button"
              data-testid="locale-toggle"
              onClick={toggleLocale}
              aria-label={t('Switch UI to English', 'Switch language to Simplified Chinese')}
              title={t('Switch UI to English', 'Switch language to Simplified Chinese')}
              className="flex h-7 items-center justify-center rounded px-1.5 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--accent)]"
            >
              {locale === 'zh' ? 'EN' : 'ZH'}
            </button>

            <button
              type="button"
              onClick={cycleTheme}
              title={themeTooltip}
              aria-label={themeTooltip}
              className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <ThemeIcon className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              aria-label={t('键盘快捷键速查', 'Keyboard Shortcuts')}
              title={t('键盘快捷键速查', 'Keyboard Shortcuts')}
              className={`flex h-7 w-7 items-center justify-center rounded ${
                shortcutsOpen
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Keyboard className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => {
                if (isWorkbenchTab) setRightRailOpen((v) => !v);
                else setCopilotOpen((v) => !v);
              }}
              aria-label={isWorkbenchTab ? t('问题与证据栏', 'Issues and evidence') : t('AI 助手', 'AI copilot')}
              aria-expanded={isWorkbenchTab ? rightRailOpen : copilotOpen}
              title={
                isWorkbenchTab
                  ? (rightRailOpen ? t('收起右侧工作栏', 'Collapse right panel') : t('展开右侧工作栏', 'Expand right panel'))
                  : (copilotOpen ? t('收起 AI 助手', 'Collapse AI Copilot') : t('展开 AI 助手', 'Expand AI Copilot'))
              }
              className={`flex h-7 w-7 items-center justify-center rounded ${
                (isWorkbenchTab ? rightRailOpen : copilotOpen)
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {(isWorkbenchTab ? rightRailOpen : copilotOpen) ? (
                <PanelRightClose className="h-3.5 w-3.5" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {shortcutsOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setShortcutsOpen(false)} />
              <div className="absolute top-9 right-0 z-40 w-64 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-panel)] p-3 text-[11px] shadow-xl">
                <div className="mb-2 font-semibold text-[var(--text-primary)]">
                  {t('快捷键速查', 'Keyboard Shortcuts')}
                </div>
                <div className="space-y-1.5 text-[var(--text-secondary)]">
                  <div className="flex justify-between">
                    <span>{t('命令面板 / 搜索器件', 'Command Palette')}</span>
                    <kbd className="rounded bg-[var(--bg-panel-subtle)] px-1.5 py-0.5 font-mono text-[10px]">Ctrl+K</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('重新执行审查', 'Re-run audit')}</span>
                    <kbd className="rounded bg-[var(--bg-panel-subtle)] px-1.5 py-0.5 font-mono text-[10px]">Ctrl+Enter</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('上下切题并自动放大', 'Step & zoom finding')}</span>
                    <kbd className="rounded bg-[var(--bg-panel-subtle)] px-1.5 py-0.5 font-mono text-[10px]">J / K</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('当前问题一键忽略', 'Quick ignore finding')}</span>
                    <kbd className="rounded bg-[var(--bg-panel-subtle)] px-1.5 py-0.5 font-mono text-[10px]">I</kbd>
                  </div>
                  <div className="flex justify-between">
                    <span>{t('双击空白画布', 'Double-click canvas')}</span>
                    <kbd className="rounded bg-[var(--bg-panel-subtle)] px-1.5 py-0.5 font-mono text-[10px]">{t('适应窗口', 'Fit')}</kbd>
                  </div>
                </div>
              </div>
            </>
          )}

          {isTauriEnv() && (
            <div className="ml-1 flex items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1">
              <button
                type="button"
                aria-label="最小化"
                title="最小化"
                onClick={() => void handleWindowAction('minimize')}
                className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="最大化"
                title="最大化"
                onClick={() => void handleWindowAction('maximize')}
                className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              >
                <Square className="h-3 w-3" />
              </button>
              <button
                type="button"
                aria-label="关闭"
                title="关闭"
                onClick={() => void handleWindowAction('close')}
                className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[#E81123] hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </header>
      {comparing && currentScan && <Suspense fallback={null}>
        <RevisionPanel onChunkClose={() => setComparing(false)} scan={currentScan} previous={revisions.slice(1)} close={() => setComparing(false)} locate={probe} />
      </Suspense>}
      <Handoff recent={recentProjects} scan={currentScan} locate={probe} />

      {/* EDGE-TO-EDGE DOCKED BODY: 44px Left Activity Rail + Main Content */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="app-rail glass-chrome flex w-11 shrink-0 flex-col items-center justify-between border-r border-[var(--border-subtle)] bg-[var(--bg-secondary)] py-2">
          <nav className="flex w-full flex-col items-center gap-1">
            {([
              { id: 'workbench', active: isStageOrFlowTab && activeTab !== 'circuit', label: t('审图工作台', 'Workbench'), icon: Cpu, onClick: () => setActiveTab(lastWorkbenchStage) },
              { id: 'circuit', active: activeTab === 'circuit', label: t('电路仿真', 'Circuit'), icon: Activity, onClick: () => setActiveTab('circuit') },
              { id: 'overview', active: activeTab === 'dashboard' || activeTab === 'projects', label: t('工程总览', 'Overview'), icon: LayoutDashboard, onClick: () => setActiveTab('dashboard') },
              {
                id: 'findings',
                active: activeTab === 'findings',
                label: (() => {
                  if (!scan) return t('全部问题报告', 'All Findings');
                  const c = summarizeWorkbenchCounts(scan.findings, scan.findings);
                  return t(
                    `全部问题报告 · 全工程 ${c.projectTotal} 项（FAIL ${c.projectFail} / RISK ${c.projectRisk}）`,
                    `All Findings · Project ${c.projectTotal} (FAIL ${c.projectFail} / RISK ${c.projectRisk})`,
                  );
                })(),
                icon: AlertOctagon,
                badge: scan?.findings.length,
                onClick: () => setActiveTab('findings'),
              },
              {
                id: 'gaps',
                active: activeTab === 'gaps',
                label: t('芯片手册库', 'Datasheets'),
                icon: FileCode2,
                badge: coverage?.gaps.filter(
                  (g) =>
                    g.status !== 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE' &&
                    g.status !== 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE' &&
                    !(/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2),
                ).length,
                onClick: () => setActiveTab('gaps'),
              },
            ]).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onClick}
                  aria-label={item.label}
                  title={item.label}
                  className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
                    item.active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {item.active && (
                    <span className="absolute top-1.5 bottom-1.5 -left-1 w-[2px] rounded-r bg-[var(--accent)]" />
                  )}
                  <Icon className="h-[18px] w-[18px]" />
                  {typeof item.badge === 'number' && item.badge > 0 && (
                    <span
                      className={`absolute -top-0.5 -right-0.5 min-w-[15px] rounded-full px-1 text-center font-mono text-[9px] font-bold leading-[15px] ${
                        item.id === 'findings'
                          ? 'bg-[var(--danger)] text-white'
                          : 'bg-[var(--warn)] text-white'
                      }`}
                    >
                      {item.badge > 99 ? '99+' : item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex w-full flex-col items-center gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              aria-label={t('历史与修复记录', 'History & Repairs')}
              title={t('历史与修复记录', 'History & Repairs')}
              className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
                activeTab === 'history'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <History className="h-[18px] w-[18px]" />
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('policy')}
              aria-label={t('策略与规则设置', 'Policy & Settings')}
              title={t('策略与规则设置', 'Policy & Settings')}
              className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
                activeTab === 'policy'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <SlidersHorizontal className="h-[18px] w-[18px]" />
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-label={t('AI 模型设置（可选）', 'AI Model Settings (Optional)')}
              title={t('AI 模型设置（可选）', 'AI Model Settings (Optional)')}
              className="flex h-9 w-9 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <Settings className="h-[18px] w-[18px]" />
            </button>
            <span
              className={`mt-1 h-2 w-2 rounded-full ${
                engineStatus === 'online'
                  ? 'bg-[var(--ok)]'
                  : engineStatus === 'connecting'
                    ? 'bg-[var(--warn)]'
                    : 'bg-[var(--danger)]'
              }`}
              title={
                engineStatus === 'online'
                  ? t('离线引擎就绪', 'Offline engine online')
                  : engineStatus === 'connecting'
                    ? t('正在连接引擎...', 'Connecting engine...')
                    : t('引擎未连接', 'Engine offline')
              }
            />
          </div>
        </aside>

        {/* Main Content Viewport */}
        <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-main)]">
          <div
            role="status"
            data-scan-feedback="status"
            className={scanCancelled && !scanning
              ? 'mx-2 my-1 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--text-primary)]'
              : 'sr-only'}
          >
            {scanning
              ? t('正在审查工程。', 'Reviewing the project.')
              : scanCancelled
                ? <>
                  <div><strong>{t('本次扫描已取消。', 'Scan cancelled.')}</strong> {scanResultContext}</div>
                  <button type="button" className="rounded-md border border-[var(--warn-border)] bg-[var(--bg-panel)] px-3 py-1"
                    onClick={retryScan}>
                    {t('重新扫描', 'Run again')}
                  </button>
                </>
                : scan && !scanError
                  ? t('扫描完成。可查看各阶段结果。', 'Scan complete. Stage results are available.')
                  : null}
          </div>
          {!scanning && scanError && (
            <div role="alert" data-scan-feedback="error" className="glass-chrome review-error flex max-h-32 shrink-0 flex-wrap items-center gap-2 overflow-auto rounded-lg border bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
              <div className="min-w-0 flex-1">
                <strong>{t('本次扫描失败。', 'Scan failed.')}</strong> {scanResultContext}
                <div className="break-words [overflow-wrap:anywhere]">{scanError}</div>
                {scanFailure && <details><summary>{t('诊断信息', 'Diagnostics')}</summary>
                  {scanFailure.status && `HTTP ${scanFailure.status} · `}{scanFailure.code}
                </details>}
              </div>
              <button type="button" className="shrink-0 rounded-md border border-[var(--danger-border)] bg-[var(--bg-panel)] px-3 py-2"
                onClick={retryScan}>
                {t('重试扫描', 'Retry scan')}
              </button>
            </div>
          )}
          {automatic && scan && !scanning && !scanError && !scanCancelled &&
            <div role="status" className="dock-sync">
              {t('✓ 已同步保存', '✓ Save synced')} · {t('已修', 'Fixed')} {scanDiff?.fixed.length ?? 0}
              {' · '}{t('新增', 'New')} {scanDiff?.added.length ?? 0}
              {' · '}{t('阻断', 'Blockers')} {scan.findings.filter(f => canonicalFindingConclusion(f) === 'FAIL').length}
              {scan.overallReleaseVerdict?.status === 'MEETS_CURRENT_REVIEW_CRITERIA' &&
                !scanDiff?.unverified.length && !scan.findings.some(f => ['FAIL', 'UNKNOWN'].includes(canonicalFindingConclusion(f))) &&
                <strong> · {t('投板阻断已清零（本轮检查范围内）', 'Ready for Fab · reviewed scope only')}</strong>}
            </div>}
          {!(dock.compact && isWorkbenchTab) && (isWorkbenchTab || activeTab === 'findings' || activeTab === 'fullflow' || activeTab === 'poweron') && (
            <TutorialFlowBanner
              activeExample={activeExample}
              pairedFixedExample={pairedFixedExample}
              pairedBuggyExample={pairedBuggyExample}
              currentFindings={scan?.findings ?? []}
              stage={selectedStage}
              scanning={scanning}
              planning={planning}
              comparison={tutorialComparison}
              onOpenFixPlan={() => void handleCreatePlan()}
              onSwitchToFixed={() => {
                if (pairedFixedExample) {
                  handleInspectRepairedBoard(pairedFixedExample.path, {
                    kind: 'reference',
                    label: 'Rev2 完整人工修订对照版',
                  });
                }
              }}
              onSwitchToBuggy={() => {
                if (pairedBuggyExample) {
                  setTutorialComparison(null);
                  setSelectedFinding(null);
                  void runScan(pairedBuggyExample.path, undefined, undefined, { stageOverride: 'ALL' });
                }
              }}
              onOpenFindings={() => setActiveTab('findings')}
              onDismissComparison={() => setTutorialComparison(null)}
            />
          )}
          {(activeTab === 'dashboard' || activeTab === 'projects') && (
            <DashboardView
              onTryDemo={handleTryDemo}
              mode={activeTab}
              scan={scan}
              scanning={scanning}
              projectPath={projectPath}
              simPreflightEnabled={simPreflightEnabled}
              onToggleSimPreflight={setSimPreflightEnabled}
              recentProjects={recentProjects}
              onClearRecent={clearRecent}
              examples={examples}
              runs={runs}
              onNavigate={setActiveTab}
              onSelectProject={openRecent}
              onImportProject={handleImportProject}
              onImportGerber={handleImportGerber}
              onStartScan={() => {
                if (projectPath.trim()) void runScan(projectPath);
                else handleImportProject();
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

          <div className={activeTab === 'circuit' ? 'flex min-h-0 flex-1' : 'hidden'}>
            {circuitMounted && <DeferredView zh={locale === 'zh'} name={t('电路实验室', 'Circuit Lab')}><CircuitLab onChunkClose={() => {
              // A hidden failed boundary would keep its stale card on the next visit.
              setCircuitMounted(false);
              setActiveTab(lastWorkbenchStage);
            }} modelConfig={modelConfig} scan={scan && scannedPath===projectPath&&!scanError?{...scan,projectPath:scannedPath}:null} theme={theme} scanning={scanning} scanError={scanError} browse={isTauriEnv()?()=>void handleNativeBrowse(false,true):undefined} onImport={path=>{
              void runScan(path,undefined,undefined,{engine:'offline',forceFullRescan:true,stageOverride:'ALL'});
            }}/></DeferredView>}
          </div>

          {activeTab === 'bringup' && (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin text-[var(--accent)]" />
                  Loading Bring-up Plan...
                </div>
              }
            >
              <BringupPlanView onChunkClose={() => setActiveTab('schematic')}
                locale={locale}
                projectPath={projectPath}
                scan={scan}
                scanning={scanning}
                powerOnModel={powerOnModel}
                activePolicy={activePolicy}
                onLocateInEda={handleLocateInEda}
                onJumpToFinding={(f) => {
                  setActiveTab(tabForFinding(f));
                  setSelectedFinding(f);
                }}
                onStartScan={() => {
                  if (projectPath.trim()) void runScan(projectPath);
                }}
                onImportProject={handleImportProject}
                onNotify={(msg) => showToast(msg)}
              />
            </Suspense>
          )}

          {activeTab === 'poweron' && (
            <DeferredView key="PowerOnLabView" zh={locale === 'zh'} name={locale === 'zh' ? '上电实验室' : 'Power-on Lab'}>
              <PowerOnLabView onChunkClose={() => setActiveTab('schematic')}
                locale={locale}
                projectPath={projectPath}
                scan={scan}
                scanning={scanning}
                powerOnModel={powerOnModel}
                onUpdatePowerOnModel={setPowerOnModel}
                onLocateInEda={handleLocateInEda}
                onJumpToFinding={(f) => {
                  setActiveTab(tabForFinding(f));
                  setSelectedFinding(f);
                }}
                onAskAi={(prompt) => askAi(prompt)}
                onStartScan={() => {
                  if (projectPath.trim()) void runScan(projectPath);
                }}
                onImportProject={handleImportProject}
              />
            </DeferredView>
          )}

          {isWorkbenchTab && (
            <DeferredView zh={locale === 'zh'} name={t('工作台', 'Workbench')}>
            <StageWorkbenchView onChunkClose={() => setActiveTab('dashboard')}
              fixedCount={scanDiff?.fixed.filter(f => tabForFinding(f) === activeTab).length}
              compact={dock.compact && Boolean(scan) && rightRailOpen && rightRailTab === 'issues'}
              stageMode={activeTab}
              theme={theme}
              locale={locale}
              projectPath={projectPath}
              scan={scan}
              scanning={scanning && !automatic}
              planning={planning}
              selectedFinding={selectedFinding}
              locateRequest={locateRequest}
              checkedFingerprints={checkedFingerprints}
              hideChecked={hideChecked}
              activeWaivers={activeWaivers}
              rightRailOpen={rightRailOpen}
              rightRailTab={rightRailTab}
              onRightRailTabChange={setRightRailTab}
              onToggleRightRail={() => setRightRailOpen((v) => !v)}
              onSelectFinding={finding => {
                setLocateRequest(null);
                setSelectedFinding(finding);
              }}
              onToggleChecked={handleToggleChecked}
              onToggleHideChecked={() => setHideChecked((v) => !v)}
              onLocateTarget={handleLocateTarget}
              onLocateInEda={handleLocateInEda}
              onAskAi={(f) =>
                askAi(
                  `请结合以下确定性审查证据解释问题并给出可执行修改步骤：\n规则：${f.ruleId}（${f.title}）\n位号：${f.designators.join(', ') || '无'}\n网络：${f.nets.join(', ') || '无'}\n证据：${f.evidence}`,
                )
              }
              onWaiveFinding={handleWaiveSingleFinding}
              onRestoreWaiver={handleRestoreWaiver}
              onRestoreAllWaivers={handleRestoreAllWaivers}
              onCreatePlan={() => void handleCreatePlan()}
              onCopyEvidence={(text) => {
                void navigator.clipboard?.writeText(text);
                showToast('已复制结构化证据到剪贴板');
              }}
              onFeedback={(f) => {
                setFeedbackInitialTab('feedback');
                const comps = (scan?.snapshot?.components ?? []) as Array<{ designator: string; partNumber?: string }>;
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
              onImportProject={handleImportProject}
              onImportGerber={handleImportGerber}
              aiSlot={<div className="h-full" ref={setAssistantHost} />}
            />
            </DeferredView>
          )}

          {activeTab === 'findings' && (
            <DeferredView key="FindingsView" zh={locale === 'zh'} name={locale === 'zh' ? '问题列表' : 'Findings'}>
              <FindingsView onChunkClose={() => setActiveTab(lastWorkbenchStage)}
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
                scannedPath={scannedPath}
                simPreflightEnabled={simPreflightEnabled}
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
                crossReviewNotes={crossReviewNotes}
                aiToolCalls={aiToolCalls}
                investigationPacket={investigationPacket}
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
                onExportHtml={() => void handleExportHtml()}
                onNativeBrowse={(dir) => void handleNativeBrowse(dir)}
                onOpenManualPath={openManualPath}
                onTryDemo={handleTryDemo}
                onSelectRecentProject={openRecent}
                onAskAi={askAi}
                onWaiveFinding={applyPolicyWaivers}
                onForceRescan={() => void runScan(projectPath, undefined, undefined, { forceFullRescan: true })}
                onOpenLightbox={setLightboxImg}
                onBrowseLcedaBinary={() => void handleBrowseLcedaBinary()}
                onSaveLcedaPath={(p) => void handleSaveLcedaPath(p)}
                onRefreshLcedaStatus={() => void refreshHealth()}
                onAutoResolveGapsViaCli={() => void handleAutoResolveGapsViaCli()}
                onRunAiReview={() => void handleRunAiReview()}
                onOpenModelSettings={() => setSettingsOpen(true)}
                onToggleSimPreflight={setSimPreflightEnabled}
                onRunPreflightNow={() => {
                  setSimPreflightEnabled(true);
                  if (projectPath.trim()) {
                    void runScan(projectPath, undefined, undefined, { simPreflight: true });
                  }
                }}
                onOpenCircuitLab={() => setActiveTab('circuit')}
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
            </DeferredView>
          )}

          {activeTab === 'gaps' && (
            <Suspense fallback={null}>
              <DatasheetLibraryView onChunkClose={() => setActiveTab(lastWorkbenchStage)}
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
                onExportProfileJson={(entry) => void handleExportProfileJson(entry)}
                onDeleteUserChip={(id) => void handleDeleteUserChip(id)}
                onOpenPath={(p) => void handleOpenPath(p)}
                onNotify={(msg, tone) => showToast(msg, undefined, tone)}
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
              <PolicySettingsView onChunkClose={() => setActiveTab(lastWorkbenchStage)}
                projectPath={projectPath}
                findings={scan?.findings ?? []}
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
                appVersion={appVersion}
                runtimeMode={runtimeMode}
                checkingUpdate={checkingUpdate}
                updateInfo={updateInfo}
                updateStatusMsg={updateStatusMsg}
                onCheckForUpdates={() => void checkForUpdates()}
                onOpenUpdateModal={() => {
                    updateTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    setUpdateModalOpen(true);
                  }}
              />
            </Suspense>
          )}

          {activeTab === 'history' && (
            <Suspense fallback={null}>
              <RepairHistoryView onChunkClose={() => setActiveTab(lastWorkbenchStage)}
                runs={runs}
                onOpenPath={(p) => void handleOpenPath(p)}
                onDownloadExport={(p) => void handleDownloadExport(p)}
              />
            </Suspense>
          )}
        </section>

        {/* Standalone Docked AI Drawer (non-workbench views only) */}
        {!isWorkbenchTab && copilotOpen && (
          <aside className="w-[360px] max-w-[44vw] shrink-0 overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <div className="h-full" ref={setAssistantHost} />
          </aside>
        )}
      </div>

      {/* The project owns one lazy runtime across drawer and workbench mounts. */}
      {copilotEverOpened && (
        <Suspense fallback={null}>
          <AssistantPanel
            onChunkClose={() => { setCopilotOpen(false); setRightRailTab('issues'); setCopilotEverOpened(false); }}
            key={projectPath}
            host={assistantHost}
            embedded
            projectPath={projectPath}
            presetName={policyMode === 'auto' ? (boardProfile?.recommendedPreset ?? 'mcu-mainboard') : 'custom'}
            modelConfig={modelConfig}
            pendingPrompt={pendingPrompt}
            onOpenModelSettings={() => setSettingsOpen(true)}
          />
        </Suspense>
      )}

      <dialog ref={gerberPicker} aria-label={t('导入 Gerber', 'Import Gerber')}
        className="m-auto rounded-xl bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-primary)] backdrop:bg-black/50">
        <h3 className="mb-4 font-semibold">{t('导入 Gerber', 'Import Gerber')}</h3>
        <div className="flex gap-4">
          {[false, true].map(folder => (
            <button key={String(folder)} className="rounded bg-[var(--accent)] px-3 py-2 text-white"
              onClick={() => { gerberPicker.current?.close(); void handleNativeBrowse(folder, false, true); }}>
              {folder ? t('选择目录', 'Choose folder') : t('选择 ZIP', 'Choose ZIP')}
            </button>
          ))}
          <button onClick={() => gerberPicker.current?.close()}>{t('取消', 'Cancel')}</button>
        </div>
      </dialog>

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
            crossOrigin="anonymous"
            onClick={(e) => e.stopPropagation()}
            className="animate-modal-enter max-h-[90vh] max-w-[92vw] rounded-2xl border border-white/20 bg-white object-contain shadow-2xl"
          />
        </div>
      )}

      {activePlan && (
        <Suspense fallback={null}>
          <FixPlanModal
            customOverlay
            chunkTrigger={planTrigger.current}
            onChunkClose={() => setActivePlan(null)}
            plan={activePlan}
            findings={scan?.findings}
            pairedFixedExample={pairedFixedExample}
            onClose={() => setActivePlan(null)}
            onOpenPath={(p) => void handleOpenPath(p)}
            onDownloadExport={(p) => void handleDownloadExport(p)}
            onInspectRepairedBoard={handleInspectRepairedBoard}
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
            onChunkClose={() => setSettingsOpen(false)}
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
            customOverlay
            onChunkClose={() => setCompilerOpen(false)}
            open={compilerOpen}
            target={compilerTarget}
            scan={scan}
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
            customOverlay
            onChunkClose={() => setFeedbackModalOpen(false)}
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
            onOpenPath={(p) => void handleOpenPath(p)}
          />
        </Suspense>
      )}

      {updateModalOpen && (
        <Suspense fallback={null}>
          <UpdateModal
            onChunkClose={() => setUpdateModalOpen(false)}
            open={updateModalOpen}
            trigger={updateTrigger.current}
            info={updateInfo}
            onClose={() => setUpdateModalOpen(false)}
            onDismissVersion={handleDismissUpdateVersion}
            onOpenPath={(p) => void handleOpenPath(p)}
            onNotify={(msg, tone) => showToast(msg, undefined, tone)}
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
          if (projectPath.trim()) void runScan(projectPath, undefined, undefined, { stageOverride: 'ALL' });
          else handleImportProject();
        }}
        onStopScan={cancelScan}
        onImportProject={handleImportProject}
        onImportGerber={handleImportGerber}
        onSelectProject={openRecent}
        onLocateComponent={(designator) => {
          setActiveTab('schematic');
          setLocateRequest({ designator, nonce: Date.now() });
        }}
        onSetTheme={setThemePref}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Global Floating Toast with optional Undo / Open Folder action */}
      {toastMsg && (
        <div
          className={`fixed right-4 bottom-10 z-50 flex items-center gap-2.5 rounded-lg border px-3.5 py-2 text-xs font-medium shadow-lg ${
            toastTone === 'error'
              ? 'border-[var(--danger-border)] bg-[var(--bg-panel)] text-[var(--danger)]'
              : 'border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)]'
          }`}
        >
          {toastTone === 'error' ? (
            <AlertOctagon className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--ok)]" />
          )}
          <span>{toastMsg}</span>
          {toastAction && (
            <button
              type="button"
              onClick={() => {
                const fn = toastAction.onClick;
                setToastMsg(null);
                setToastAction(null);
                fn();
              }}
              className="ml-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)] hover:brightness-110"
            >
              {toastAction.label}
            </button>
          )}
        </div>
      )}
    </div>
    </PlainMode.Provider>
    </Companion.Provider>
  );
}
