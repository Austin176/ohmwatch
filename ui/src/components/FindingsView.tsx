import { dismissOnEscape, focusPreview } from './LazyChunkBoundary.tsx';
import { PlainAdvice } from './PlainAdvice.tsx';
import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Info,
  Loader2,
  MessageSquarePlus,
  PartyPopper,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
  ZoomIn,
} from 'lucide-react';
import { liveLocate } from '../lib/liveLocate.ts';
import { apiMediaUrl, apiUrl, isTauriEnv } from '../lib/api.ts';
import { fetchPdfBlobUrl, openDatasheetPdfExternal, openExternalUrl } from '../lib/desktopActions.ts';
import { stageNote, getSeverityDisplay, localizeFindingDisplay, useI18n } from '../lib/i18n.tsx';
import { HeroWorkbench } from './HeroWorkbench.tsx';
import { LiquidGlass } from './LiquidGlass.tsx';
import { handleSpotlightMove } from './LiquidGlassFilters.tsx';
import { OpticalScanLoader } from './OpticalScanLoader.tsx';
import { buildAiPromptForFinding, buildMcpHandoffPrompt, findingFingerprint, withWaiver } from '../lib/workbenchCore.ts';
import { canonicalFindingConclusion, summarizeRisks, isAiInferredFinding, partitionFindingsByTier } from '../lib/findingTiers.ts';
import { normalizeRigorState, rigorBadgeClass, rigorStateLabel } from './workspace/autoLabDisplay.ts';
import { SimulationPreflightCard } from './workspace/SimulationPreflightCard.tsx';
import {
  DEFAULT_CUSTOM_POLICY,
  type AiToolCallRecordUi,
  type BoardPolicyModel,
  type CrossReviewNoteUi,
  type DatasheetCoverageSummary,
  type ExampleItem,
  type FabProfileItem,
  type Finding,
  type InvestigationPacketUi,
  type LcedaStatus,
  type ReviewStage,
  type ScanDiffSummary,
  type ScanRecord,
} from '../types/workbench.ts';

export interface FindingsViewProps {
  scan: ScanRecord | null;
  scanning: boolean;
  scanCancelled?: boolean;
  scanError: string;
  planning: boolean;
  selectedStage?: 'ALL' | ReviewStage;
  stageFilter?: 'all' | ReviewStage;
  fabProfileId?: string;
  fabProfiles?: FabProfileItem[];
  lcedaStatus: LcedaStatus;
  lcedaSaving: boolean;
  lcedaError: string;
  currentBoardName: string;
  projectPath: string;
  scannedPath?: string;
  simPreflightEnabled?: boolean;
  examples: ExampleItem[];
  recentProjects: string[];
  images: string[];
  counts: { critical: number; high: number; medium: number; low: number; info: number };
  filteredFindings: Finding[];
  severityFilter: string;
  searchQuery: string;
  hideChecked: boolean;
  checkedFingerprints: string[];
  scanDiff: ScanDiffSummary | null;
  expandedKeys: Record<string, boolean>;
  focusedIndex: number;
  hasApiKey: boolean;
  aiReviewing: boolean;
  aiReviewStats: {
    keptCount: number;
    droppedHallucinations: number;
    droppedDuplicates: number;
    crossReviewCount?: number;
    toolCallCount?: number;
    crossReviewModel?: string;
    warnings?: string[];
  } | null;
  crossReviewNotes?: CrossReviewNoteUi[];
  aiToolCalls?: AiToolCallRecordUi[];
  investigationPacket?: InvestigationPacketUi | null;
  activePolicy: BoardPolicyModel | null;
  customPolicy: BoardPolicyModel;
  coverage: DatasheetCoverageSummary | null;
  builtinCount: number;
  resolvingGaps: boolean;
  resolveGapsMsg: string;
  lastScanReusedSnapshot?: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectedStageChange?: (stage: 'ALL' | ReviewStage) => void;
  onStageFilterChange?: (stage: 'all' | ReviewStage) => void;
  onFabProfileChange?: (fabProfileId: string) => void;
  onCancelScan?: () => void;
  onSeverityFilterChange: (sev: string) => void;
  onSearchQueryChange: (q: string) => void;
  onToggleHideChecked: () => void;
  onToggleChecked: (fp: string) => void;
  onClearChecked: () => void;
  onToggleExpand: (key: string) => void;
  onToggleExpandAll: (keys: string[]) => void;
  onNotify: (msg: string) => void;
  onCreatePlan: () => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  onNativeBrowse: (pickDirectory: boolean) => void;
  onOpenManualPath: () => void;
  onTryDemo: () => void;
  onSelectRecentProject: (path: string) => void;
  onAskAi: (prompt: string) => void;
  onWaiveFinding: (nextPolicy: BoardPolicyModel, persist?: boolean) => void;
  onForceRescan?: () => void;
  onOpenLightbox: (src: string) => void;
  onBrowseLcedaBinary: () => void;
  onSaveLcedaPath: (path: string) => void;
  onRefreshLcedaStatus: () => void;
  onAutoResolveGapsViaCli: () => void;
  onRunAiReview: () => void;
  onOpenModelSettings?: () => void;
  onOpenFeedback?: (tab?: 'feedback' | 'export', finding?: Finding) => void;
  onToggleSimPreflight?: (enabled: boolean) => void;
  onRunPreflightNow?: () => void;
  onOpenCircuitLab?: () => void;
}

export function FindingsView(props: FindingsViewProps) {
  const {
    scan,
    scanning,
    scanError,
    planning,
    lcedaStatus,
    lcedaSaving,
    lcedaError,
    currentBoardName,
    examples,
    recentProjects,
    images,
    counts,
    filteredFindings,
    severityFilter,
    searchQuery,
    hideChecked,
    checkedFingerprints,
    scanDiff,
    expandedKeys,
    focusedIndex,
    hasApiKey,
    aiReviewing,
    aiReviewStats,
    activePolicy,
    customPolicy,
    coverage,
    resolvingGaps,
    resolveGapsMsg,
    searchInputRef,
  } = props;

  const { locale, t } = useI18n();
  const describeGap = (code: string) => {
    if (/DRC/.test(code)) return `${code} · ${t('缺少完整的设计规则检查结果，请在 EDA 中复查。', 'Run design rule checks in the editor and review the results.')}`;
    if (/UNKNOWN_RULE_EVALUATIONS/.test(code)) return `${code} · ${t('部分规则缺少依据，请补齐网表、手册或工作条件。', 'Some checks need a netlist, datasheet or operating conditions.')}`;
    return code;
  };
  const [waivingKey, setWaivingKey] = useState<string | null>(null);
  const [waiveReason, setWaiveReason] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showFixedList, setShowFixedList] = useState(false);
  const [showWaiversList, setShowWaiversList] = useState(false);
  const scrollArea = useRef<HTMLDivElement>(null);
  const toolsToggle = useRef<HTMLButtonElement>(null);
  const [toolsOpen, setToolsOpen] = useState<boolean | null>(null);
  const [compact, setCompact] = useState(true);
  useEffect(() => {
    const node = scrollArea.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      const nextCompact = entry.contentRect.width < 1024 || entry.contentRect.height < 600;
      // Move focus before display:none clears the active element in either tools group.
      if (nextCompact && toolsOpen === null && node.contains(document.activeElement)
        && document.activeElement?.closest('[data-review-tools]')) {
        toolsToggle.current?.focus();
      }
      setCompact(nextCompact);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [toolsOpen]);
  const showTools = toolsOpen ?? !compact;
  const [showLowDrawer, setShowLowDrawer] = useState(false);
  const [visibleRiskLimit, setVisibleRiskLimit] = useState(80);
  const [manualLcedaInputOpen, setManualLcedaInputOpen] = useState(false);
  const [manualLcedaPath, setManualLcedaPath] = useState('');
  const [pdfPreview, setPdfPreview] = useState<{ title: string; sha256: string; blobUrl: string } | null>(null);
  const [loadingPdfKey, setLoadingPdfKey] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (pdfPreview?.blobUrl) URL.revokeObjectURL(pdfPreview.blobUrl);
    };
  }, [pdfPreview]);

  const handleOpenFindingPdf = async (key: string, title: string, datasheetUrl: string) => {
    setLoadingPdfKey(key);
    try {
      const resp = await fetch(apiUrl('/api/datasheet/preview-pdf'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pdfUrl: datasheetUrl }),
      });
      const data = await resp.json();
      if (resp.ok && data.sha256) {
        const blobUrl = await fetchPdfBlobUrl(data.sha256);
        setPdfPreview((prev) => {
          if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
          return { title, sha256: data.sha256, blobUrl };
        });
        return;
      }
    } catch {
      // Fallback to opening original URL in default browser
    } finally {
      setLoadingPdfKey(null);
    }
    const res = await openExternalUrl(datasheetUrl);
    if (!res.ok && res.error) props.onNotify(res.error);
  };

  const submitWaiver = (f: Finding, customReason?: string) => {
    const targetToken = f.nets[0] || f.designators[0] || f.ruleId;
    if (!f.findingKey || !f.evidenceHash) return props.onNotify(t('缺少可绑定的审查证据，请重新扫描。', 'Missing evidence. Rescan before waiving.'));
    if (!targetToken) return;
    const raw = (customReason ?? waiveReason).trim();
    const finalReason = raw.length >= 6 ? raw : raw ? `${raw}（工程师确认忽略）` : '工程师手动确认忽略';
    const base = activePolicy ?? customPolicy;
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: withWaiver(base.waivers ?? [], f, finalReason),
    };
    setWaivingKey(null);
    setWaiveReason('');
    props.onWaiveFinding(nextPolicy, true);
    props.onNotify(`已忽略 ${targetToken}（${f.ruleId}），可在顶部「已忽略」随时恢复`);
  };

  const handleRestoreWaiver = (indexToRemove: number) => {
    const base = activePolicy ?? customPolicy;
    const currentWaivers = Array.isArray(base.waivers) ? base.waivers : [];
    const removed = currentWaivers[indexToRemove];
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: currentWaivers.filter((_, idx) => idx !== indexToRemove),
    };
    props.onWaiveFinding(nextPolicy, true);
    if (removed) {
      props.onNotify(`已恢复 ${removed.target}（${removed.ruleId}）并复扫`);
    }
  };

  const handleRestoreAllWaivers = () => {
    const base = activePolicy ?? customPolicy;
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: [],
    };
    setShowWaiversList(false);
    props.onWaiveFinding(nextPolicy, true);
    props.onNotify('已恢复全部忽略项并重新扫描');
  };

  const handleLearnCleanBoard = () => {
    const detFindings = visibleFindings.filter((f) => f.source !== 'ai-semantic');
    if (detFindings.length === 0) return;
    const base = activePolicy ?? customPolicy;
    let existing = base.waivers ?? [];
    let added = 0;
    for (const f of detFindings) {
      const next = withWaiver(existing, f, '已知正常验证板基线学习豁免');
      if (next === existing) continue;
      existing = next;
      added++;
    }
    if (!added) return;
    const nextPolicy: BoardPolicyModel = {
      ...DEFAULT_CUSTOM_POLICY,
      ...base,
      waivers: existing,
    };
    props.onWaiveFinding(nextPolicy, true);
    props.onNotify(`已应用 ${added} 条本板基线豁免（可在顶部「已忽略」随时恢复）`);
  };

  const checkedSet = new Set(checkedFingerprints);
  const totalFindings = scan?.findings.length ?? 0;
  const checkedInCurrentScan = scan
    ? scan.findings.filter((f) => checkedSet.has(findingFingerprint(f))).length
    : 0;

  const visibleFindings = hideChecked
    ? filteredFindings.filter((f) => !checkedSet.has(findingFingerprint(f)))
    : filteredFindings;
  const activeWaivers = Array.isArray((activePolicy ?? customPolicy)?.waivers)
    ? (activePolicy ?? customPolicy)!.waivers
    : [];
  const tiered = partitionFindingsByTier(visibleFindings);
  const { risks, counts: riskCounts } = summarizeRisks(tiered.advisoriesAndNotices);
  const deterministicFindings = [...tiered.hardFails, ...risks];
  const aiIndependentFindings = tiered.aiInferred;
  const aiStrongFindings = aiIndependentFindings.filter(
    (f) => f.verificationStatus === 'VERIFIED' || f.verificationStatus === 'SUPPORTED_RISK' || f.conclusion === 'RISK',
  );
  const aiHypothesisFindings = aiIndependentFindings.filter((f) => !aiStrongFindings.includes(f));
  const riskFindings = [...deterministicFindings, ...aiStrongFindings, ...aiHypothesisFindings];
  const RISK_PAGE_SIZE = 80;
  useEffect(() => {
    setVisibleRiskLimit(RISK_PAGE_SIZE);
  }, [scan?.scanId, severityFilter, searchQuery, hideChecked, props.stageFilter]);
  useEffect(() => {
    if (focusedIndex >= visibleRiskLimit) {
      setVisibleRiskLimit(Math.min(riskFindings.length, focusedIndex + RISK_PAGE_SIZE));
    }
  }, [focusedIndex, visibleRiskLimit, riskFindings.length]);
  const displayedRiskFindings =
    riskFindings.length > visibleRiskLimit ? riskFindings.slice(0, visibleRiskLimit) : riskFindings;
  const lowNotices = tiered.advisoriesAndNotices.filter(f => canonicalFindingConclusion(f) !== 'RISK');
  useEffect(() => {
    if (searchQuery.trim() || severityFilter !== 'all') setShowLowDrawer(true);
  }, [searchQuery, severityFilter]);

  const crossReviewNotes = props.crossReviewNotes ?? [];
  const aiToolCalls = props.aiToolCalls ?? [];
  const matchCrossReviewNote = (f: Finding): CrossReviewNoteUi | undefined => {
    if (isAiInferredFinding(f) || crossReviewNotes.length === 0) return undefined;
    const fDes = new Set(f.designators.map((d) => d.trim().toUpperCase()));
    return crossReviewNotes.find((n) => {
      if (n.ruleId !== f.ruleId) return false;
      if (n.designators.length === 0 || fDes.size === 0) return true;
      return n.designators.some((d) => fDes.has(d.trim().toUpperCase()));
    });
  };
  const crossBadgeMeta = (assessment: CrossReviewNoteUi['assessment']) => {
    switch (assessment) {
      case 'confirmed':
        return { label: t('AI复核: 已确认', 'AI: Confirmed'), cls: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]' };
      case 'possible_false_positive':
        return { label: t('AI复核: 疑似误报', 'AI: Possible FP'), cls: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]' };
      case 'shared_root_cause':
        return { label: t('AI复核: 同源根因', 'AI: Shared Cause'), cls: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]' };
      default:
        return { label: t('AI复核: 需补充条件', 'AI: Needs Info'), cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]' };
    }
  };

  const handleCopyForExternalAi = async (key: string, f: Finding) => {
    const promptText = buildAiPromptForFinding(f, currentBoardName);
    try {
      await navigator.clipboard.writeText(promptText);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } catch {
      // Fallback for restricted clipboard
      const ta = document.createElement('textarea');
      ta.value = promptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    }
    props.onNotify(
      t(
        '已复制完整问题描述，去贴给强 AI / DeepSeek / ChatGPT 即可',
        'Copied full issue context — paste into your AI assistant',
      ),
    );
  };

  const handleCopyGuidedPrompt = async () => {
    if (!props.investigationPacket) return;
    const promptText = locale === 'en' ? props.investigationPacket.guidedPromptEn : props.investigationPacket.guidedPrompt;
    try {
      await navigator.clipboard.writeText(promptText);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = promptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    props.onNotify(
      t(
        '已复制板级审图引导提示词（含分压/未收录IC/异常连接线索），可贴给任意外部强模型审查',
        'Copied board-level Guided Prompt (with divider, uncovered IC & anomaly leads) for any external AI',
      ),
    );
  };

  const handleCopyMcpHandoff = async () => {
    if (!scan) return;
    const uncoveredIcs = (coverage?.gaps ?? [])
      .filter((g) => !(/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2))
      .map((g) => ({ designator: g.designator, partNumber: g.partNumber || '' }));
    const promptText = buildMcpHandoffPrompt({
      scan,
      projectPath: props.projectPath,
      presetName: activePolicy?.preset || 'default',
      lang: locale === 'en' ? 'en' : 'zh',
      uncoveredIcs,
    });
    try {
      await navigator.clipboard.writeText(promptText);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = promptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    props.onNotify(
      t(
        '已复制 MCP 深度审查指令（含 scanId 与工程路径），直接发给 Antigravity / Claude Code / Codex 即可',
        'Copied MCP handoff prompt (with scanId & project path) — paste into Antigravity / Claude Code / Codex',
      ),
    );
  };

  const handleCopyToken = async (token: string, kind: 'designator' | 'net', finding: Finding) => {
    props.onNotify(await liveLocate(apiUrl('/api/locate'), locale, props.projectPath ?? '', token, kind, scan, finding));
  };

  // Determine Tapeout Verdict Banner
  const verdict = (() => {
    if (!scan) return null;
    if (counts.critical > 0) {
      return {
        tone: 'danger' as const,
        icon: ShieldAlert,
        title: t(
          `暂不建议直接打样 · 发现 ${counts.critical} 处上电可能烧板的致命问题`,
          `Hold Fabrication · ${counts.critical} Critical Power-On / Damage Issue(s) Found`,
        ),
        subtitle:
          counts.high > 0
            ? t(
                `另有 ${counts.high} 处高危隐患与 ${counts.medium + counts.low} 项建议整改，请先回嘉立创修改后再复扫。`,
                `Plus ${counts.high} high-risk and ${counts.medium + counts.low} medium/low finding(s). Fix in EasyEDA Pro and rescan before fabrication.`,
              )
            : t(
                '请优先处理标红的致命烧板项，修改后重新导出 .epro2 拖进来复扫确认。',
                'Resolve the red critical finding(s) first, then re-export .epro2 and rescan to verify.',
              ),
        cardClass: 'border-[var(--danger-border)] bg-[var(--danger-soft)]',
        titleClass: 'text-[var(--danger)]',
      };
    }
    if (counts.high > 0) {
      return {
        tone: 'warn' as const,
        icon: AlertTriangle,
        title: t(
          `建议先核对改板 · 发现 ${counts.high} 处高危隐患（0 项致命烧板）`,
          `Review Recommended · ${counts.high} High-Risk Finding(s) (0 Critical)`,
        ),
        subtitle: t(
          '这些问题容易导致功能异常、通信失败或长期可靠性风险，建议逐条核对勾选后再打样。',
          'These issues may cause functional failure, communication faults, or reliability risks. Review before fabrication.',
        ),
        cardClass: 'border-[var(--warn-border)] bg-[var(--warn-soft)]',
        titleClass: 'text-[var(--warn)]',
      };
    }
    if (scan.reviewStatus?.state === 'ISSUES_FOUND') {
      return {
        tone: 'warn' as const, icon: AlertTriangle,
        title: t('发现检查失败或确认问题 · 需要核对', 'Confirmed Issues Found · Review Required'),
        subtitle: t('请检查原生 ERC / DRC 与确定性规则结果，修正后复扫。', 'Inspect native ERC/DRC and deterministic rule findings, then rescan after fixing.'),
        cardClass: 'border-[var(--warn-border)] bg-[var(--warn-soft)]', titleClass: 'text-[var(--warn)]',
      };
    }
    if (!scan.reviewStatus || scan.reviewStatus.state === 'INCOMPLETE' || coverage?.gapCount) {
      return {
        tone: 'warn' as const, icon: AlertTriangle,
        title: t('审查不完整 · 存在采集或证据缺口', 'Incomplete Review · Collection or Evidence Gaps'),
        subtitle: t('请补全网表、规格书与工作条件，或重新完整扫描。未发现问题不等于安全。', 'Complete netlist, datasheet, or operating condition evidence and rescan. No findings does not prove safety.'),
        cardClass: 'border-[var(--warn-border)] bg-[var(--warn-soft)]', titleClass: 'text-[var(--warn)]',
      };
    }
    if (totalFindings > 0 || scan.reviewStatus.state === 'REVIEW_REQUIRED') {
      return {
        tone: 'info' as const,
        icon: Info,
        title: t(
          `需要人工复核 · ${totalFindings} 项提示及 ${scan.reviewStatus.waivedCount} 项豁免`,
          `Manual Review Required · ${totalFindings} Notice(s) & ${scan.reviewStatus.waivedCount} Waiver(s)`,
        ),
        subtitle: t(
          '请核对提示、豁免和实际工作条件后，由工程人员决定是否打样。',
          'Verify notices, waivers, and actual operating conditions before signing off for fabrication.',
        ),
        cardClass: 'border-[var(--accent-border)] bg-[var(--accent-soft)]',
        titleClass: 'text-[var(--accent)]',
      };
    }
    return {
      tone: 'ok' as const,
      icon: ShieldCheck,
      title: t('已执行检查未发现已知问题', 'No Known Issues Found in Executed Checks'),
      subtitle: t(
        '此结果仅限已执行的检查，不构成打样许可或硬件安全认证。',
        'Applies only to executed checks; does not constitute fabrication sign-off or safety certification.',
      ),
      cardClass: 'border-[var(--ok-border)] bg-[var(--ok-soft)]',
      titleClass: 'text-[var(--ok)]',
    };
  })();

  const progressPct = totalFindings > 0 ? Math.round((checkedInCurrentScan / totalFindings) * 100) : 100;

  return (
    <div className="@container min-h-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]" data-findings-scroll ref={scrollArea}>
      {scan && verdict && (
        <div className="animate-view-enter space-y-2.5 px-4 pt-4 pb-3 @lg:px-5">
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
            <strong className={verdict.titleClass}>{showTools ? t('审查结果', 'Review results') : verdict.title}</strong>
            <button type="button" className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-primary)] focus:outline-2 focus:-outline-offset-2 focus:outline-[var(--accent)]"
              ref={toolsToggle} aria-expanded={showTools} onClick={() => setToolsOpen(!showTools)}>
              {t('审查详情与工具', 'Review details and tools')}
            </button>
          </div>
          <div data-review-tools className={showTools ? 'space-y-2' : 'hidden'}>
          {/* Tapeout Red/Yellow/Green Verdict HUD */}
          <LiquidGlass
            radius={22}
            bezel={20}
            refraction={18}
            chromatic={2.5}
            blur={20}
            variant="floating"
            onMouseMove={handleSpotlightMove}
            className={`spotlight-card relative p-3.5 @lg:p-4 transition-colors ${verdict.cardClass}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-[250px] flex-1 items-center gap-3.5">
                {/* Precision Radial Integrity Ring */}
                <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
                  <svg viewBox="0 0 44 44" className="h-12 w-12 -rotate-90">
                    <circle
                      cx="22"
                      cy="22"
                      r="18"
                      fill="none"
                      stroke="var(--border-strong)"
                      strokeWidth="3"
                    />
                    <circle
                      cx="22"
                      cy="22"
                      r="18"
                      fill="none"
                      stroke={
                        verdict.tone === 'danger'
                          ? 'var(--danger)'
                          : verdict.tone === 'warn'
                            ? 'var(--warn)'
                            : verdict.tone === 'ok'
                              ? 'var(--ok)'
                              : 'var(--accent)'
                      }
                      strokeWidth="3"
                      strokeLinecap="round"
                      strokeDasharray={113.1}
                      strokeDashoffset={113.1 * (1 - Math.max(0.08, progressPct / 100))}
                      className="transition-all duration-500"
                    />
                  </svg>
                  <div className={`absolute inset-0 flex items-center justify-center ${verdict.titleClass}`}>
                    <verdict.icon className="h-4 w-4" />
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className={`text-sm font-bold leading-snug tracking-tight ${verdict.titleClass}`}>
                    {verdict.title}
                  </div>
                  <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {verdict.subtitle}
                  </p>
                </div>
              </div>

              {/* Compact Board Stats + Checklist Progress */}
              <div className="flex shrink-0 flex-wrap items-center gap-2 text-[11px]">
                <div className="whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-mono tabular-nums">
                  <span className="text-[var(--text-tertiary)]">{t('器件', 'Parts')} </span>
                  <span className="font-semibold text-[var(--text-primary)]">
                    {scan.snapshot?.components?.length ?? '—'}
                  </span>
                  <span className="mx-1.5 text-[var(--text-secondary)]">·</span>
                  <span className="text-[var(--text-tertiary)]">{t('网络', 'Nets')} </span>
                  <span className="font-semibold text-[var(--text-primary)]">
                    {scan.snapshot?.nets?.length ?? '—'}
                  </span>
                </div>

                {totalFindings > 0 && (
                  <div className="flex items-center gap-2 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 tabular-nums">
                    <span className="text-[var(--text-secondary)]">{t('改板进度', 'Progress')}</span>
                    <div className="h-1.5 w-14 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                      <div
                        className="h-full rounded-full bg-[var(--ok)] transition-all duration-300"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      {checkedInCurrentScan}/{totalFindings}
                    </span>
                    {checkedInCurrentScan > 0 && (
                      <button
                        onClick={props.onClearChecked}
                        title={t('清空本板勾选进度', 'Reset board checklist progress')}
                        className="text-[10px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                      >
                        {t('重置', 'Reset')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 4-Stage Full-Flow Pipeline & Unified 5-State Conclusion Strip */}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-[var(--text-tertiary)]">{t('审查阶段', 'Stages')}:</span>
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => props.onSelectedStageChange?.('ALL')}
                  className={`fluent-press rounded-lg border px-2 py-0.5 font-mono text-[10.5px] font-semibold transition-colors disabled:opacity-50 ${
                    (props.selectedStage ?? 'ALL') === 'ALL'
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-card-solid)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('全部阶段', 'ALL')}
                </button>
                {(['SCH', 'PCB', 'GBR', 'SYNC'] as const).map((st) => {
                  const summary = scan.stageSummaries?.[st];
                  const runState = summary?.runState ?? 'NOT_RUN';
                  const conclusion = summary?.conclusion ?? 'UNKNOWN';
                  const toneClass =
                    runState === 'NOT_RUN' || runState === 'CANCELLED'
                      ? 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-tertiary)]'
                      : conclusion === 'FAIL'
                        ? rigorBadgeClass('FAIL')
                        : conclusion === 'RISK' || runState === 'STALE'
                          ? rigorBadgeClass('RISK')
                          : conclusion === 'UNKNOWN'
                            ? rigorBadgeClass('UNKNOWN')
                            : conclusion === 'PASS'
                              ? rigorBadgeClass('PASS')
                              : rigorBadgeClass('NOT_APPLICABLE');
                  const isActiveStage = props.selectedStage === st;
                  const stateTag =
                    runState === 'COMPLETED'
                      ? conclusion
                      : `${runState}`;
                  return (
                    <button
                      key={st}
                      type="button"
                      disabled={scanning}
                      onClick={() => props.onSelectedStageChange?.(st)}
                      title={stageNote(summary?.errorMessage || summary?.staleReason || summary?.coverageNote || summary?.reason || `${st}: ${runState} / ${conclusion}`, locale)}
                      className={`fluent-press inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 font-mono text-[10.5px] transition-colors disabled:opacity-50 ${toneClass} ${
                        isActiveStage ? 'ring-1 ring-[var(--accent)]' : ''
                      }`}
                    >
                      <span className="font-bold">{st}</span>
                      <span className="opacity-85">{stateTag}</span>
                      {summary && (summary.findingsCount ?? summary.findingCount ?? 0) > 0 && (
                        <span className="rounded bg-[var(--bg-panel)] px-1 text-[9.5px] text-[var(--text-primary)]">
                          {summary.findingsCount ?? summary.findingCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {props.fabProfiles && props.fabProfiles.length > 0 && (
                  <label className="inline-flex items-center gap-1.5 text-[10.5px] text-[var(--text-tertiary)]">
                    <span>{t('工艺标准(可选)', 'Fab (Opt.)')}:</span>
                    <select
                      value={props.fabProfileId ?? ''}
                      disabled={scanning}
                      onChange={(e) => props.onFabProfileChange?.(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] disabled:opacity-50"
                    >
                      <option value="">{t('不指定工艺', 'None')}</option>
                      {props.fabProfiles.map((fp) => (
                        <option key={fp.id} value={fp.id}>
                          {fp.id} ({fp.version})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {scanning && props.onCancelScan && (
                  <button
                    type="button"
                    onClick={props.onCancelScan}
                    className="fluent-press inline-flex items-center gap-1 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger)] hover:brightness-105"
                  >
                    <X className="h-3 w-3" />
                    {t('取消扫描', 'Cancel Scan')}
                  </button>
                )}
              </div>
            </div>

            {!!scan.coverage?.engineeringResults?.length && (
              <details className="mt-2 rounded-xl border border-[var(--border)] px-3 py-1.5 text-[11px]">
                <summary className="cursor-pointer font-semibold">
                  {t('工况与拓扑核验', 'Operating points and topology')} · {t('未执行', 'Not run')} {scan.coverage.engineeringResults.filter(r => r.conclusion === 'NOT_RUN').length}
                </summary>
                {scan.coverage.engineeringResults.map((r, i) => (
                  <div className="mt-2 break-words" key={r.ruleId + i}>
                    {r.boardName && '[' + r.boardName + '] '}
                    <span className={`inline-flex items-center rounded border px-1 py-[0.5px] font-mono text-[9.5px] font-semibold ${rigorBadgeClass(normalizeRigorState(r.conclusion))}`}>
                      {r.conclusion}
                    </span>{' '}
                    {r.disposition} · {r.ruleId}@{r.ruleVersion} · {[...r.designators, ...r.nets].join(' / ')}
                    <div>{stageNote(r.detail, locale)}</div>
                    {r.conclusion !== 'NOT_RUN' && <div className="opacity-75">{stageNote(r.source, locale)} {r.inputs && JSON.stringify(r.inputs)}</div>}
                  </div>
                ))}
              </details>
            )}
            {scan.missingOperatingConditions && scan.missingOperatingConditions.length > 0 && (
              <div className="mt-2 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)]/50 px-3 py-1.5 text-[11px] text-[var(--warn)]">
                <span className="font-semibold">{t('缺失工况影响提示：', 'Missing operating conditions: ')}</span>
                {scan.missingOperatingConditions.join('；')}
              </div>
            )}
            {((scan.snapshot?.uncertainDesignators?.length ?? 0) > 0 || (scan.snapshot?.offlineCoverageWarnings?.length ?? 0) > 0) && (
              <div className="mt-2 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)]/50 px-3 py-1.5 text-[11px] text-[var(--warn)]">
                <span className="font-semibold">{t('解析证据不足，已主动避免猜测：', 'Evidence gaps detected, so guessing was disabled: ')}</span>
                {scan.snapshot?.uncertainDesignators?.length ? (
                  <span>{t('以下器件的部分规则未执行：', 'Some rules were withheld for: ')}{scan.snapshot.uncertainDesignators.join('、')}。</span>
                ) : null}
                {scan.snapshot?.offlineCoverageWarnings?.length ? (
                  <span className="ml-1">{scan.snapshot.offlineCoverageWarnings.slice(0, 3).join('；')}</span>
                ) : null}
              </div>
            )}
          </LiquidGlass>

          {/* Collapsible Offline Local Simulation Preflight Card */}
          <SimulationPreflightCard
            scan={scan}
            projectPath={props.projectPath}
            scannedPath={props.scannedPath}
            scanError={scanError}
            scanning={scanning}
            simPreflightEnabled={Boolean(props.simPreflightEnabled)}
            onToggleSimPreflight={props.onToggleSimPreflight}
            onRunPreflightNow={props.onRunPreflightNow}
            onOpenCircuitLab={props.onOpenCircuitLab}
          />

          {/* Rescan Diff Achievement Banner */}
          {scanDiff && (
            <div className="fluent-card rounded-2xl border border-[var(--ok-border)] bg-[var(--ok-soft)]/50 px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <PartyPopper className="h-4 w-4 text-[var(--ok)]" />
                  <span className="font-semibold text-[var(--text-primary)]">{t('复扫对比', 'Rescan changes')}</span>
                  <span className="rounded-full bg-[var(--ok-soft)] px-2 py-0.5 font-semibold text-[var(--ok)]">
                    {t('已修复', 'Fixed')} {scanDiff.fixed.length}
                  </span>
                  <span className="rounded-full bg-[var(--surface-card-solid)] px-2 py-0.5 text-[var(--text-secondary)]">
                    {t('剩余', 'Remaining')} {scanDiff.remaining.length}
                  </span>
                  {scanDiff.waived.length > 0 && <span>{t('已豁免', 'Waived')} {scanDiff.waived.length}</span>}
                  {scanDiff.changed.length > 0 && <span>{t('证据变化', 'Changed')} {scanDiff.changed.length}</span>}
                  {scanDiff.unverified.length > 0 && <span>{t('未证实修复', 'Unverified')} {scanDiff.unverified.length}</span>}
                  {scanDiff.added.length > 0 && (
                    <span className="rounded-full bg-[var(--warn-soft)] px-2 py-0.5 font-semibold text-[var(--warn)]">
                      {t('新增', 'New')} {scanDiff.added.length}
                    </span>
                  )}
                </div>

                {scanDiff.fixed.length > 0 && (
                  <button
                    onClick={() => setShowFixedList((v) => !v)}
                    className="text-[11px] font-medium text-[var(--ok)] hover:underline"
                  >
                    {showFixedList ? t('收起已修复项', 'Hide fixes') : t('查看刚刚修掉的问题', 'Show fixes')}
                  </button>
                )}
              </div>

              {showFixedList && scanDiff.fixed.length > 0 && (
                <div className="mt-2 space-y-1 border-t border-[var(--ok-border)] pt-2">
                  {scanDiff.fixed.map((f, i) => (
                    <div
                      key={`${f.ruleId}-${i}`}
                      className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--ok)]" />
                      <span className="line-through">{localizeFindingDisplay(f, locale).title}</span>
                      {f.designators.length > 0 && (
                        <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                          ({f.designators.join(', ')})
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Uncovered IC CLI Auto-Resolve Banner (Zero API Key, Pure lceda-pro CLI) */}
          {(() => {
            const isCapGap = (g: { designator: string; pinCount: number; status?: string }) =>
              g.status === 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE' ||
              g.status === 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE' ||
              (/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2);
            const icGaps = (coverage?.gaps ?? []).filter((g) => !isCapGap(g));
            const capUnratedCount = (coverage?.gaps?.length ?? 0) - icGaps.length;
            if (icGaps.length === 0) return null;
            return (
              <div className="fluent-card flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/50 px-4 py-2.5 text-xs">
                <div className="min-w-0 flex-1">
                  <span className="font-semibold text-[var(--text-primary)]">
                    {t(`发现 ${icGaps.length} 颗未收录芯片`, `${icGaps.length} missing IC profiles`)} ·
                  </span>
                  <span className="font-mono text-[11px] text-[var(--accent)]">
                    {icGaps
                      .slice(0, 4)
                      .map((g) => g.partNumber || g.designator)
                      .join('、')}
                    {icGaps.length > 4 ? t(' 等', ' and more') : ''}
                  </span>
                  {capUnratedCount > 0 && (
                    <span className="ml-1.5 text-[11px] text-[var(--text-tertiary)]">
                      {t(`另有 ${capUnratedCount} 颗电容未标耐压，可在「芯片手册库」查看`, `See Datasheets for ${capUnratedCount} capacitors without voltage ratings.`)}
                    </span>
                  )}
                  {resolveGapsMsg && (
                    <div className="mt-1 text-[11px] text-[var(--text-secondary)]">{resolveGapsMsg}</div>
                  )}
                </div>
                <button
                  onClick={props.onAutoResolveGapsViaCli}
                  disabled={resolvingGaps}
                  className="fluent-press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white shadow-xs hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {resolvingGaps ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <BookOpen className="h-3.5 w-3.5" />
                  )}
                  {resolvingGaps ? t('正在通过 lceda-pro CLI 查询...', 'Checking lceda-pro…') : t('通过 lceda-pro CLI 一键补全并复扫', 'Find profiles with lceda-pro and rescan')}
                </button>
              </div>
            );
          })()}

          {/* AI Semantic Review Result Notice */}
          {aiReviewStats && (
            <div className="space-y-1.5 rounded-xl border border-indigo-500/25 bg-indigo-500/8 px-3.5 py-2 text-[11px] text-indigo-700 dark:text-indigo-300">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {aiReviewStats.warnings?.length ? t('AI 复核存在未完成范围', 'Partial AI review') : t('AI 复核已返回', 'AI review returned')} · <strong>{aiReviewStats.keptCount}</strong> {t('条独立建议', 'suggestions')} ({t('已验证/拓扑支持', 'Supported')} {aiStrongFindings.length} · {t('假设', 'Hypotheses')} {aiHypothesisFindings.length})
                  {aiReviewStats.droppedHallucinations > 0
                    ? t(`（${aiReviewStats.droppedHallucinations} 条未通过证据核验）`, ` (${aiReviewStats.droppedHallucinations} rejected by evidence checks)`)
                    : ''}
                  {typeof aiReviewStats.crossReviewCount === 'number' && aiReviewStats.crossReviewCount > 0
                    ? t(` · 确定性旁注 ${aiReviewStats.crossReviewCount} 条`, ` · ${aiReviewStats.crossReviewCount} annotations`)
                    : ''}
                  {aiReviewStats.crossReviewModel ? t(`（复核模型: ${aiReviewStats.crossReviewModel}）`, ` (${aiReviewStats.crossReviewModel})`) : ''}
                </span>
                <span className="font-mono text-[10px] opacity-80">{t('确定性告警不自动删除 · AI 结论绝不进入自动改图', 'Deterministic findings retained. AI findings cannot trigger automatic edits.')}</span>
              </div>
              {!!aiReviewStats.warnings?.length && <div className="w-full">{aiReviewStats.warnings.join('；')}</div>}
              {aiToolCalls.length > 0 && (
                <details className="rounded-lg border border-indigo-500/20 bg-[var(--surface-card-solid)]/60 px-2.5 py-1.5 text-[10.5px] text-[var(--text-secondary)]">
                  <summary className="cursor-pointer font-medium text-indigo-700 dark:text-indigo-300">
                    {t(`查看 AI 证据链与只读工具调用记录（${aiToolCalls.length} 次）`, `View AI Evidence Chain & Tool Calls (${aiToolCalls.length})`)}
                  </summary>
                  <div className="mt-1.5 space-y-1 font-mono text-[10px]">
                    {aiToolCalls.map((tc, i) => (
                      <div key={`${tc.tool}-${i}`} className="flex flex-wrap items-center gap-1.5">
                        <span className={tc.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'}>{tc.ok ? 'OK' : 'ERR'}</span>
                        <span className="font-semibold text-[var(--text-primary)]">{tc.tool}</span>
                        <span className="text-[var(--text-tertiary)]">{JSON.stringify(tc.args)}</span>
                        <span className="ml-auto text-[var(--text-tertiary)]">{tc.cached ? 'cached' : `${tc.latencyMs}ms`}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          </div>
          {scan.reviewStatus && (scan.reviewStatus.collectionIssues.length > 0 || scan.reviewStatus.evidenceGaps.length > 0 || scan.reviewStatus.waivedCount > 0) && (
            <details className="mt-2 text-xs text-[var(--text-secondary)]">
              <summary className="cursor-pointer">{t(`查看采集与证据缺口 · 豁免 ${scan.reviewStatus.waivedCount} 项`, `Collection and evidence gaps · Waived: ${scan.reviewStatus.waivedCount}`)}</summary>
              <p className="mt-1 break-all">{t('采集', 'Collection')} · {scan.reviewStatus.collectionIssues.map(describeGap).join(' · ') || t('无已知缺口', 'No known gaps')}</p>
              <p className="mt-1 break-all">{t('证据', 'Evidence')} · {scan.reviewStatus.evidenceGaps.map(describeGap).join(' · ') || t('无已知缺口', 'No known gaps')}</p>
            </details>
          )}
          {/* Filter + Search + Auto-Fix + Export Bar (clean 2-row layout) */}
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-1">
                {(
                  [
                    { id: 'all', label: `${t('全部', 'All')} (${totalFindings})` },
                    { id: 'critical', label: `${t('致命', 'Critical')} (${counts.critical})` },
                    { id: 'high', label: `${t('高危', 'High')} (${counts.high})` },
                    { id: 'medium', label: `${t('建议', 'Medium')} (${counts.medium})` },
                    { id: 'low', label: `${t('提示', 'Low')} (${counts.low})` },
                  ] as const
                ).map((sev) => (
                  <button
                    key={sev.id}
                    onClick={() => props.onSeverityFilterChange(sev.id)}
                    className={`fluent-press rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                      severityFilter === sev.id
                        ? 'bg-[var(--surface-card-solid)] font-semibold text-[var(--text-primary)] shadow-xs'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {sev.label}
                  </button>
                ))}
              </div>

              {props.onStageFilterChange && (
                <div className="inline-flex flex-wrap items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-1">
                  {(
                    [
                      { id: 'all', label: t('全阶段', 'All Stages') },
                      { id: 'SCH', label: 'SCH' },
                      { id: 'PCB', label: 'PCB' },
                      { id: 'GBR', label: 'GBR' },
                      { id: 'SYNC', label: 'SYNC' },
                    ] as const
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => props.onStageFilterChange?.(st.id)}
                      className={`fluent-press rounded-lg px-2 py-1 font-mono text-[10.5px] font-medium ${
                        (props.stageFilter ?? 'all') === st.id
                          ? 'bg-[var(--surface-card-solid)] font-semibold text-[var(--accent)] shadow-xs'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>
              )}

              {checkedInCurrentScan > 0 && (
                <button
                  onClick={props.onToggleHideChecked}
                  className={`fluent-press rounded-xl border px-2.5 py-1 text-[11px] font-medium ${
                    hideChecked
                      ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {hideChecked ? t('已隐藏改好项', 'Show fixed') : t('隐藏已改好', 'Hide fixed')}
                </button>
              )}

              {activeWaivers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowWaiversList((v) => !v)}
                  className={`fluent-press rounded-xl border px-2.5 py-1 text-[11px] font-medium ${
                    showWaiversList
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('已忽略', 'Waived')} ({activeWaivers.length})
                </button>
              )}
            </div>

            <div className="flex flex-1 flex-wrap items-center justify-end gap-1.5">
              <div className="flex min-w-[160px] max-w-[240px] flex-1 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 transition-colors focus-within:border-[var(--accent)]">
                <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => props.onSearchQueryChange(e.target.value)}
                  placeholder={t('搜索位号、网络或规则', 'Search ref/net or rule')}
                  className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
                />
                {searchQuery && (
                  <button
                    onClick={() => props.onSearchQueryChange('')}
                    className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              <button
                onClick={() =>
                  props.onToggleExpandAll(riskFindings.map((f, idx) => `${f.ruleId}-${idx}`))
                }
                title={t('全部展开或收起告警详情', 'Expand or collapse all findings')}
                className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <ChevronsDownUp className="h-3.5 w-3.5" />
                {t('展开/收起', 'Expand/Collapse')}
              </button>
            </div>
            </div>

            <div data-review-tools className={showTools ? 'flex flex-wrap items-center justify-between gap-2' : 'hidden'}>
              <div className="flex flex-wrap items-center gap-1.5">

              <button
                type="button"
                onClick={handleCopyMcpHandoff}
                title={t(
                  '复制含 scanId、工程路径与 MCP 审查指令的提示词，直接发给 Antigravity / Claude Code / Codex 等强 AI 深度排查',
                  'Copy structured MCP handoff prompt with scanId & project path for Antigravity / Claude Code / Codex',
                )}
                className="fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-800 hover:text-white dark:text-emerald-300"
              >
                <Copy className="h-3.5 w-3.5" />
                {t('发给强 AI (MCP)', 'Hand off to AI (MCP)')}
              </button>

              {props.investigationPacket && (
                <button
                  type="button"
                  onClick={() => void handleCopyGuidedPrompt()}
                  title={t(
                    `复制板级引导提示词（分压 ${props.investigationPacket.summaryCounts.dividerAndThermalLeads} / 未收录IC ${props.investigationPacket.summaryCounts.uncoveredIcLeads} / 异常 ${props.investigationPacket.summaryCounts.connectionAnomalies}）`,
                    'Copy board-level Guided Prompt with concrete leads for any external AI',
                  )}
                  className="fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--accent-border)] bg-[var(--surface-card)] px-3 py-1.5 text-[11px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {t('复制板级引导提示词', 'Copy Guided Prompt')}
                </button>
              )}

              <button
                onClick={props.onRunAiReview}
                disabled={aiReviewing}
                title={
                  hasApiKey
                    ? t('使用已配置大模型结合真实网表与手册摘要做二次拓扑复核（建议项需人工核对）', 'Run optional AI topology review with real netlist and datasheet evidence')
                    : t('需先配置模型 Key 或本地 Ollama（点击打开设置）', 'Configure model API Key or local Ollama first')
                }
                className="fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 text-[11px] font-semibold text-indigo-600 hover:bg-indigo-600 hover:text-white disabled:opacity-50 dark:text-indigo-300"
              >
                {aiReviewing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {aiReviewing ? t('AI 复核中...', 'AI Reviewing...') : t('AI 拓扑复核', 'AI Topology Review')}
              </button>

              <button
                onClick={props.onCreatePlan}
                disabled={planning}
                className="fluent-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[11px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white disabled:opacity-50"
              >
                {planning ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wrench className="h-3.5 w-3.5" />
                )}
                {t('安全自动修复', 'Controlled Fix')}
              </button>

                {visibleFindings.some((f) => f.source !== 'ai-semantic') && (
                  <button
                    type="button"
                    onClick={handleLearnCleanBoard}
                    title={t('将该正常验证板当前剩余确定性告警一键学习为工程基线豁免并写入 ohmwatch.policy.json（可随时恢复）', 'Waive remaining deterministic findings as verified board baseline (reversible)')}
                    className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--ok)] hover:brightness-105"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t('本板正常 · 记住豁免', 'Mark Board Waived')}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">

              {props.onForceRescan && (
                <button
                  type="button"
                  onClick={props.onForceRescan}
                  title={
                    props.lastScanReusedSnapshot
                      ? t('当前为毫秒级热复算结果；点此强制重新调用 lceda-pro 完整采集原理图与 PCB DRC', 'Cached warm rescan; click to force full lceda-pro collection')
                      : t('强制重新调用 lceda-pro 完整采集原理图与 PCB DRC', 'Force full lceda-pro schematic & PCB DRC collection')
                  }
                  className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <RefreshCw className={`h-3 w-3 ${scanning ? 'animate-spin' : ''}`} />
                  {props.lastScanReusedSnapshot ? t('完整重扫 (已热缓存)', 'Full Rescan (Cached)') : t('强制重扫', 'Force Rescan')}
                </button>
              )}

              {props.onOpenFeedback && (
                <button
                  type="button"
                  onClick={() => props.onOpenFeedback!('feedback')}
                  title={t('板子实际出错的地方和工具说的不一样？或有漏报/误报？点此记录并脱敏提交改进', 'Report false positive, missed defect, or evidence correction')}
                  className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  {t('错漏反馈', 'Feedback')}
                </button>
              )}

              <button
                onClick={props.onExportMarkdown}
                title={t('导出 Markdown 审查报告', 'Export Markdown report')}
                className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <Download className="h-3.5 w-3.5" />
                .md
              </button>

              <button
                onClick={props.onExportHtml}
                title={t('导出单文件离线交互式网页报告（可直接发群或浏览器查看）', 'Export standalone interactive HTML report')}
                className="fluent-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <Download className="h-3.5 w-3.5" />
                {t('网页 .html', 'HTML Report')}
              </button>
              </div>
            </div>
          </div>
          {showWaiversList && activeWaivers.length > 0 && (
            <div className="animate-view-enter space-y-1.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--text-primary)]">
                  {t('当前工程已忽略告警', 'Waived findings in this project')} ({activeWaivers.length})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleRestoreAllWaivers}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:border-[var(--accent-border)]"
                  >
                    {t('全部恢复', 'Restore all')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowWaiversList(false)}
                    className="text-[11px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                  >
                    {t('收起', 'Collapse')}
                  </button>
                </div>
              </div>
              <div className="space-y-1">
                {activeWaivers.map((w, idx) => (
                  <div
                    key={`${w.ruleId}-${w.target}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono font-semibold text-[var(--accent)]">{w.target}</code>
                      <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {w.ruleId}
                      </code>
                      <span className="text-[var(--text-secondary)]">{w.reason}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRestoreWaiver(idx)}
                      className="fluent-press rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                    >
                      {t('恢复并复扫', 'Restore and rescan')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main Findings Scrollable Body */}
      <div data-findings-list role="region" tabIndex={0} aria-label={t('问题列表', 'Findings list')} className={`space-y-2.5 px-4 pb-5 ${!scan ? 'pt-5' : ''}`}>
        {/* Friendly lceda-pro Detection & One-Click Locate Banner */}
        {lcedaStatus.detected === false && (
          <div className="animate-view-enter space-y-2.5 rounded-2xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3.5 text-xs text-[var(--warn)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <div className="font-semibold">{t('未自动找到本机嘉立创 EDA 专业版（lceda-pro）', 'EasyEDA Pro (lceda-pro) was not detected')}</div>
                  <p className="mt-0.5 text-[11px] opacity-90">
                    {t('体检真实工程需要本机安装嘉立创 EDA 专业版 V4.1.70+。若你已安装在自定义目录，请定位 ', 'Live audits require EasyEDA Pro V4.1.70+. For a custom installation, locate ')}
                    <code className="font-mono font-semibold">lceda-pro.exe</code>
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {isTauriEnv() ? (
                  <button
                    onClick={props.onBrowseLcedaBinary}
                    disabled={lcedaSaving}
                    className="fluent-press inline-flex items-center gap-1 rounded-xl bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px] font-semibold text-[var(--accent)] shadow-2xs hover:brightness-105 disabled:opacity-50"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t('定位 lceda-pro.exe', 'Locate lceda-pro.exe')}
                  </button>
                ) : (
                  <button
                    onClick={() => setManualLcedaInputOpen((v) => !v)}
                    className="fluent-press inline-flex items-center gap-1 rounded-xl bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px] font-semibold text-[var(--accent)] shadow-2xs"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t('手动填写路径', 'Enter path manually')}
                  </button>
                )}
                <button
                  onClick={props.onRefreshLcedaStatus}
                  title={t('重新探测本机嘉立创 EDA', 'Detect EasyEDA Pro again')}
                  className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--warn-border)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)]"
                >
                  <RefreshCw className="h-3 w-3" />
                  {t('重测', 'Retry')}
                </button>
              </div>
            </div>

            {manualLcedaInputOpen && (
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={manualLcedaPath}
                  onChange={(e) => setManualLcedaPath(e.target.value)}
                  placeholder={t('例如：D:\\JLCEDA-Pro\\lceda-pro.exe 或安装目录', 'Path to lceda-pro.exe or its installation folder')}
                  className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  onClick={() => {
                    if (manualLcedaPath.trim()) {
                      props.onSaveLcedaPath(manualLcedaPath.trim());
                    }
                  }}
                  disabled={lcedaSaving || !manualLcedaPath.trim()}
                  className="fluent-press rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
                >
                  {t('保存路径', 'Save path')}
                </button>
              </div>
            )}

            {lcedaError && <div className="text-[11px] font-medium text-[var(--danger)]">{lcedaError}</div>}
          </div>
        )}

        {scanning && !scan && (
          <div className="space-y-2.5">
            <OpticalScanLoader boardName={currentBoardName} />
            {props.onCancelScan && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={props.onCancelScan}
                  className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-1.5 text-xs font-semibold text-[var(--danger)] hover:brightness-105"
                >
                  <X className="h-3.5 w-3.5" />
                  {t('取消本次扫描', 'Cancel Scan')}
                </button>
              </div>
            )}
          </div>
        )}

        {!scan && !scanning && !scanError && !props.scanCancelled && (
          <HeroWorkbench
            examples={examples}
            recentProjects={recentProjects}
            onNativeBrowse={props.onNativeBrowse}
            onOpenManualPath={props.onOpenManualPath}
            onTryDemo={props.onTryDemo}
            onSelectProjectPath={props.onSelectRecentProject}
            onNotify={props.onNotify}
          />
        )}

        {scan && !visibleFindings.length && (
          <p role="status" className="py-8 text-center text-sm text-[var(--text-secondary)]">
            {hideChecked && filteredFindings.length > 0
              ? t('匹配项均已标记核对，仍需复扫确认', 'All matches are marked for review. Rescan to confirm.')
              : t('当前筛选没有匹配项', 'No matching findings')}
          </p>
        )}
        {risks.length > 0 && (
          <p role="status" className="text-xs font-semibold text-[var(--text-primary)]">
            RISK ({risks.length}) · {(['critical', 'high', 'medium', 'low', 'info'] as const)
              .filter(severity => riskCounts[severity])
              .map(severity => `${getSeverityDisplay(severity, locale).label} ${riskCounts[severity]}`).join(' · ')}
          </p>
        )}

        {displayedRiskFindings.map((f, idx) => {
          const fp = findingFingerprint(f);
          const key = `${f.ruleId}-${idx}`;
          const expanded = Boolean(expandedKeys[key]);
          const isChecked = checkedSet.has(fp);
          const isFocused = focusedIndex === idx;
          const sevMeta = getSeverityDisplay(f.severity, locale);
          const localized = localizeFindingDisplay(f, locale);
          const crossNote = matchCrossReviewNote(f);
          const crossMeta = crossNote ? crossBadgeMeta(crossNote.assessment) : null;
          const isStrongAiStart = aiStrongFindings.length > 0 && f === aiStrongFindings[0];
          const isHypoAiStart = aiHypothesisFindings.length > 0 && f === aiHypothesisFindings[0];
          const leftAccentClass =
            f.severity === 'critical'
              ? 'fluent-card-danger'
              : f.severity === 'high'
                ? 'fluent-card-warn'
                : '';

          return (
            <div key={key} className="space-y-2">
              {isStrongAiStart && (
                <div className="flex items-center justify-between px-1 pt-2 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300">
                  <span>{t(`AI 独立发现 · 拓扑/客观核验支持 (${aiStrongFindings.length})`, `AI Independent · Evidence-Supported Risks (${aiStrongFindings.length})`)}</span>
                  <span className="font-mono text-[10px] font-normal opacity-80">{t('仅作参考 · 绝不自动改图', 'Advisory only · autoFixable=false')}</span>
                </div>
              )}
              {isHypoAiStart && (
                <div className="flex items-center justify-between px-1 pt-2 text-[11px] font-semibold text-[var(--text-secondary)]">
                  <span>{t(`AI 独立发现 · 待人工实测假设 (${aiHypothesisFindings.length})`, `AI Independent · Unverified Hypotheses (${aiHypothesisFindings.length})`)}</span>
                  <span className="font-mono text-[10px] font-normal opacity-80">{t('仅作参考 · 绝不自动改图', 'Advisory only · autoFixable=false')}</span>
                </div>
              )}
            <div
              onMouseMove={handleSpotlightMove}
              className={`fluent-card fluent-card-lift spotlight-card overflow-hidden rounded-2xl transition-all ${leftAccentClass} ${
                isChecked ? 'opacity-65' : ''
              } ${isFocused ? 'ring-2 ring-[var(--accent)]/60' : ''}`}
            >
              <div className="flex items-center gap-2 px-3.5 py-3">
                {/* Repair Checklist Checkbox */}
                <button
                  type="button"
                  onClick={() => props.onToggleChecked(fp)}
                  title={isChecked ? t('取消「已改好」标记', 'Unmark as fixed') : t('标记为已在嘉立创改好', 'Mark as fixed in EasyEDA Pro')}
                  className={`fluent-press flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors ${
                    isChecked
                      ? 'border-[var(--ok)] bg-[var(--ok)] text-white'
                      : 'border-[var(--border-strong)] bg-[var(--surface-card-solid)] text-transparent hover:border-[var(--accent)]'
                  }`}
                >
                  <Check className="h-3 w-3" />
                </button>

                <button
                  data-finding-toggle
                  aria-expanded={expanded}
                  aria-label={`${sevMeta.label} · ${f.stage ?? ''} ${f.conclusion ?? 'UNKNOWN'} · ${localized.title}`}
                  onClick={() => props.onToggleExpand(key)}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
                >
                  <ChevronRight
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                      expanded ? 'rotate-90 text-[var(--accent)]' : ''
                    }`}
                  />

                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      isAiInferredFinding(f)
                        ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300'
                        : sevMeta.badgeClass
                    }`}
                  >
                    {isAiInferredFinding(f) ? (
                      <Sparkles className="h-2.5 w-2.5" />
                    ) : f.severity === 'critical' ? (
                      <AlertOctagon className="h-2.5 w-2.5" />
                    ) : f.severity === 'high' ? (
                      <AlertTriangle className="h-2.5 w-2.5" />
                    ) : (
                      <Info className="h-2.5 w-2.5" />
                    )}
                    {isAiInferredFinding(f)
                      ? f.verificationStatus === 'VERIFIED' || f.verificationStatus === 'SUPPORTED_RISK'
                        ? t('AI 核验支持 · 仅参考', 'AI Supported · Review')
                        : t('AI 假设 · 需验证', 'AI Hypothesis')
                      : sevMeta.label}
                  </span>

                  {crossMeta && (
                    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${crossMeta.cls}`}>
                      {crossMeta.label}
                    </span>
                  )}

                  {f.stage && (
                    <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--text-secondary)]">
                      {f.stage}
                    </span>
                  )}

                  {f.conclusion && (() => {
                    const norm = normalizeRigorState(f.conclusion);
                    return (
                      <span
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${rigorBadgeClass(norm)}`}
                      >
                        {rigorStateLabel(norm)}
                      </span>
                    );
                  })()}

                  <span
                    title={localized.title}
                    className={`line-clamp-2 min-w-0 flex-1 basis-48 text-[13px] font-semibold text-[var(--text-primary)] ${
                      isChecked ? 'line-through' : ''
                    }`}
                  >
                    {f.waiverStatus === 'stale' && t('【豁免失效】', '[Stale waiver] ')}{localized.title}
                  </span>

                  <div className="hidden shrink-0 items-center gap-1 @2xl:flex">
                    {f.designators.slice(0, 3).map((d) => (
                      <span
                        key={d}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]"
                      >
                        {d}
                      </span>
                    ))}
                    {f.nets.slice(0, 2).map((n) => (
                      <span
                        key={n}
                        className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]"
                      >
                        {n}
                      </span>
                    ))}
                  </div>
                </button>
              </div>

              {/* Smooth Accordion Detail */}
              <div className="accordion-grid" data-open={expanded ? 'true' : 'false'}>
                <div className="accordion-inner">
                  <div className="space-y-3 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-3.5 text-xs">
                    {expanded && <PlainAdvice finding={f} locale={locale} />}
                    {localized.evidence && (
                      <div className="evidence-readout rounded-xl px-3.5 py-2.5">
                        <div className="mb-1 flex items-center justify-between font-mono text-[9.5px] font-semibold tracking-wider text-[var(--accent)] uppercase">
                          <span>{t('硬件检测证据 · EVIDENCE', 'HARDWARE EVIDENCE')}</span>
                          <span className="text-[var(--text-tertiary)]">{f.ruleId}</span>
                        </div>
                        <p className="leading-relaxed text-[var(--text-primary)]">{localized.evidence}</p>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5">
                      {f.designators.map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => void handleCopyToken(d, 'designator', f)}
                          title={t(`点击定位或复制位号 ${d}`, `Click to locate in EasyEDA Pro or copy designator ${d}`)}
                          className="hw-keycap fluent-press rounded-lg px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                        >
                          <span className="mr-1 text-[9.5px] font-normal text-[var(--text-tertiary)]">{t('位号', 'REF')}</span>
                          {d}
                        </button>
                      ))}
                      {f.nets.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => void handleCopyToken(n, 'net', f)}
                          title={t(`点击复制网络 ${n}，回嘉立创 Ctrl+F 搜索`, `Click to copy net ${n} for Ctrl+F in EasyEDA Pro`)}
                          className="fluent-press rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--accent)] hover:brightness-110"
                        >
                          <span className="mr-1 text-[9.5px] opacity-70">{t('网络', 'NET')}</span>
                          {n}
                        </button>
                      ))}
                      <code className="ml-auto rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-tertiary)]">
                        {f.ruleId}
                      </code>
                    </div>

                    {localized.suggestion && (
                      <div className="rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3 py-2 text-[var(--ok)]">
                        <span className="font-semibold">{t('怎么改：', 'How to fix: ')}</span>
                        {localized.suggestion}
                      </div>
                    )}

                    {crossNote && (
                      <div className="space-y-1.5 rounded-xl border border-indigo-500/25 bg-indigo-500/8 px-3 py-2 text-[11px] text-[var(--text-primary)]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                            {crossMeta?.label} — {t('确定性告警保留显示，仅作旁注参考', 'Deterministic finding preserved; advisory annotation')}
                          </span>
                          {crossNote.assessment === 'possible_false_positive' && (
                            <button
                              type="button"
                              onClick={() => submitWaiver(f, `AI 交叉复核提示疑似误报，工程师手动确认豁免：${crossNote.rationale.slice(0, 60)}`)}
                              className="fluent-press rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--ok)] hover:brightness-105"
                            >
                              {t('按 AI 建议手动忽略', 'Manually Waive per AI')}
                            </button>
                          )}
                        </div>
                        <p className="text-[var(--text-secondary)]">{crossNote.rationale}</p>
                        {crossNote.legalAlternativeNote && (
                          <p className="text-[10.5px] text-[var(--text-secondary)]">{t('合法替代说明：', 'Legal alternative: ')}{crossNote.legalAlternativeNote}</p>
                        )}
                        {crossNote.additionalEvidenceNeeded && crossNote.additionalEvidenceNeeded.length > 0 && (
                          <p className="text-[10.5px] text-[var(--warn)]">{t('需补充确认：', 'Evidence needed: ')}{crossNote.additionalEvidenceNeeded.join('；')}</p>
                        )}
                      </div>
                    )}

                    {isAiInferredFinding(f) && (f.knownFacts?.length || f.missingFacts?.length || f.legalAlternatives?.length || f.toolEvidenceUsed?.length) && (
                      <div className="space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                        {f.knownFacts && f.knownFacts.length > 0 && <div><strong>{t('已知事实：', 'Known: ')}</strong>{f.knownFacts.join('；')}</div>}
                        {f.missingFacts && f.missingFacts.length > 0 && <div><strong>{t('待补证条件：', 'Missing: ')}</strong>{f.missingFacts.join('；')}</div>}
                        {f.legalAlternatives && f.legalAlternatives.length > 0 && <div><strong>{t('合法替代解释：', 'Legal alternatives: ')}</strong>{f.legalAlternatives.join('；')}</div>}
                        {f.toolEvidenceUsed && f.toolEvidenceUsed.length > 0 && (
                          <div className="font-mono text-[10px] text-[var(--text-tertiary)]">
                            {t('调用核验工具：', 'Tools used: ')}{f.toolEvidenceUsed.join(', ')}
                          </div>
                        )}
                      </div>
                    )}

                    <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                      <summary className="cursor-pointer font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                        {t('专业证据与来源详情（阶段 / 结论 / 来源 / 坐标）', 'Technical Evidence & Provenance (Stage / Conclusion / Source / Coordinates)')}
                      </summary>
                      <div className="mt-2 grid grid-cols-1 gap-1.5 font-mono text-[10.5px] sm:grid-cols-2">
                        <div>
                          <span className="text-[var(--text-tertiary)]">{t('阶段: ', 'Stage: ')}</span>
                          <span className="text-[var(--text-primary)]">{f.stage ?? 'SCH'}</span>
                        </div>
                        <div>
                          <span className="text-[var(--text-tertiary)]">{t('五态结论: ', 'Conclusion: ')}</span>
                          <span
                            className={`inline-flex items-center rounded border px-1.5 py-[0.5px] font-mono text-[10px] font-semibold ${rigorBadgeClass(normalizeRigorState(f.conclusion))}`}
                          >
                            {rigorStateLabel(normalizeRigorState(f.conclusion))}
                          </span>
                        </div>
                        <div>
                          <span className="text-[var(--text-tertiary)]">{t('权威度/来源: ', 'Authority/Source: ')}</span>
                          <span className="text-[var(--text-primary)]">{f.authority ?? f.source ?? 'deterministic'}</span>
                        </div>
                        <div>
                          <span className="text-[var(--text-tertiary)]">{t('自动修复支持: ', 'Auto-Fixable: ')}</span>
                          <span className="text-[var(--text-primary)]">{f.autoFixable ? t('支持（需审批）', 'Yes (Approval Required)') : t('人工修改', 'Manual Fix')}</span>
                        </div>
                        {f.factSources && f.factSources.length > 0 && (
                          <div className="sm:col-span-2">
                            <span className="text-[var(--text-tertiary)]">{t('证据来源: ', 'Fact Sources: ')}</span>
                            <span className="text-[var(--text-primary)]">{f.factSources.join(', ')}</span>
                          </div>
                        )}
                        {f.pcbRegion && (
                          <div className="sm:col-span-2">
                            <span className="text-[var(--text-tertiary)]">{t('PCB 坐标/区域: ', 'PCB Region/Coords: ')}</span>
                            <span className="text-[var(--text-primary)]">
                              {typeof f.pcbRegion === 'string'
                                ? f.pcbRegion
                                : `(${f.pcbRegion.x.toFixed(2)}, ${f.pcbRegion.y.toFixed(2)}) mm${f.pcbRegion.layer ? ` · ${f.pcbRegion.layer}` : ''}`}
                            </span>
                          </div>
                        )}
                        {f.gerberLayers && f.gerberLayers.length > 0 && (
                          <div className="sm:col-span-2">
                            <span className="text-[var(--text-tertiary)]">{t('涉及 Gerber 层: ', 'Gerber Layers: ')}</span>
                            <span className="text-[var(--text-primary)]">{f.gerberLayers.join(', ')}</span>
                          </div>
                        )}
                      </div>
                    </details>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      {f.datasheetUrl ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handleOpenFindingPdf(
                              key,
                              `${f.designators[0] || f.ruleId} ${t('原厂芯片手册', 'Datasheet')}`,
                              f.datasheetUrl!,
                            )
                          }
                          disabled={loadingPdfKey === key}
                          className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline disabled:opacity-60"
                        >
                          {loadingPdfKey === key ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <BookOpen className="h-3.5 w-3.5" />
                          )}
                          {loadingPdfKey === key ? t('正在加载 PDF...', 'Loading PDF...') : t('查看原厂芯片手册 PDF', 'View Datasheet PDF')}
                        </button>
                      ) : (
                        <span />
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <div className="inline-flex items-center overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)]">
                          <button
                            type="button"
                            onClick={() => submitWaiver(f, t('工程师手动确认忽略', 'Manually waived by engineer'))}
                            title={t('直接忽略此告警并自动复扫（无需输入理由，可随时恢复）', 'Waive this finding and rescan (reversible)')}
                            className="fluent-press px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                          >
                            {t('一键忽略', 'Waive')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setWaivingKey((prev) => (prev === key ? null : key));
                              setWaiveReason('');
                            }}
                            title={t('填写或选择忽略理由', 'Add waiver reason')}
                            className="fluent-press border-l border-[var(--border-subtle)] px-2 py-1.5 text-[10px] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--accent)]"
                          >
                            {t('理由', 'Reason')}
                          </button>
                        </div>

                        {props.onOpenFeedback && (
                          <button
                            type="button"
                            onClick={() => props.onOpenFeedback!('feedback', f)}
                            title={t('如果这条是误报，或板子真实原因和告警说的不一样，点此记录脱敏纠偏反馈', 'Report false positive or evidence mismatch')}
                            className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                          >
                            <MessageSquarePlus className="h-3 w-3" />
                            {t('纠偏', 'Report')}
                          </button>
                        )}

                        <button
                          onClick={() => void handleCopyForExternalAi(key, f)}
                          title={t('复制完整位号、网络与手册证据，可直接粘贴给网页版 DeepSeek / 豆包 / ChatGPT', 'Copy designators, nets & evidence for external AI tools')}
                          className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          {copiedKey === key ? (
                            <>
                              <Check className="h-3 w-3 text-[var(--ok)]" />
                              <span className="text-[var(--ok)]">{t('已复制，去贴给 DeepSeek / 豆包', 'Copied for external AI')}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              {t('复制给外部 AI', 'Copy for AI')}
                            </>
                          )}
                        </button>

                        <button
                          onClick={() => {
                            if (!hasApiKey && props.onOpenModelSettings) {
                              props.onOpenModelSettings();
                              props.onNotify(t('请先配置模型 API Key 或本地 Ollama，再使用内置 AI 改板导师', 'Configure an API Key or local Ollama first to use built-in AI Mentor'));
                              return;
                            }
                            props.onAskAi(
                              `请作为「嘉立创改板导师」深入分析告警 [${f.ruleId}]「${f.title}」（涉事器件：${f.designators.join(', ') || '无'}；网络：${f.nets.join(', ') || '无'}）。请说明失效机理，并给出在嘉立创 EDA 原理图里一步步修改的操作（如需要加电阻/电容/二极管，请推荐具体参数、常用封装与立创基础库选型建议）。`,
                            );
                          }}
                          title={hasApiKey ? t('调用内置 AI 改板导师给出具体料号与连线改法', 'Ask built-in AI Mentor for step-by-step fix guidance') : t('点此可配置本地/云端 AI 模型，或使用左侧「复制给外部 AI」免配 Key', 'Configure a cloud/local model or use Copy for AI')}
                          className="liquid-cta-primary fluent-press inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold text-white"
                        >
                          <Sparkles className="h-3 w-3" />
                          {hasApiKey ? t('AI 改板导师', 'AI Mentor') : t('内置 AI 导师', 'AI Mentor')}
                        </button>
                      </div>
                    </div>

                    {waivingKey === key && (
                      <div className="mt-2 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] text-[var(--text-tertiary)]">{t('快捷理由（可选）：', 'Quick reasons (optional)')}</span>
                          {[t('已确认电路无误', 'Circuit verified'), t('引脚支持耐压容忍', 'Pin tolerates this voltage'),
                            t('外部已接上拉', 'External pull-up fitted'), t('刻意悬空无需处理', 'Intentionally floating'),
                            t('可接受工艺费用', 'Process cost accepted')].map(
                            (preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => submitWaiver(f, preset)}
                                className="fluent-press rounded-full border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                              >
                                {preset}
                              </button>
                            ),
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={waiveReason}
                            onChange={(e) => setWaiveReason(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                submitWaiver(f);
                              }
                            }}
                            placeholder={t('忽略理由可留空直接点右侧忽略，或按回车提交...', 'Optional reason. Press Enter to waive and rescan.')}
                            className="flex-1 rounded-lg bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => submitWaiver(f)}
                            className="fluent-press rounded-lg bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
                          >
                            {t('一键忽略并复扫', 'Waive and rescan')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
            </div>
          );
        })}

        {riskFindings.length > displayedRiskFindings.length && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-4 py-2.5 text-xs">
            <span className="text-[var(--text-secondary)]">
              {t(
                `已显示 ${displayedRiskFindings.length} / ${riskFindings.length} 条告警（超过 80 条默认分页以保持流畅）`,
                `Showing ${displayedRiskFindings.length} of ${riskFindings.length} findings (paginated above 80 for responsiveness)`,
              )}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setVisibleRiskLimit((prev) => Math.min(riskFindings.length, prev + RISK_PAGE_SIZE))}
                className="fluent-press rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1 font-medium text-[var(--accent)] hover:brightness-105"
              >
                {t(
                  `加载更多 (+${Math.min(RISK_PAGE_SIZE, riskFindings.length - displayedRiskFindings.length)})`,
                  `Load More (+${Math.min(RISK_PAGE_SIZE, riskFindings.length - displayedRiskFindings.length)})`,
                )}
              </button>
              <button
                type="button"
                onClick={() => setVisibleRiskLimit(riskFindings.length)}
                className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {t(`显示全部 (${riskFindings.length})`, `Show All (${riskFindings.length})`)}
              </button>
            </div>
          </div>
        )}

        {lowNotices.length > 0 && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 text-xs">
            <button
              type="button"
              onClick={() => setShowLowDrawer((v) => !v)}
              className="flex w-full items-center justify-between text-left font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <span className="flex items-center gap-2">
                <Info className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>{t(`工程建议与覆盖盲区（${lowNotices.length} 项：几何/工艺建议与未知电压覆盖声明）`, `Engineering Advisories & Coverage Notices (${lowNotices.length})`)}</span>
              </span>
              <span className="text-[11px] text-[var(--accent)]">
                {showLowDrawer ? t('收起', 'Collapse') : t('展开查看', 'Show details')}
              </span>
            </button>
            {showLowDrawer && (
              <div className="mt-2.5 space-y-2">
                {lowNotices.map((f, idx) => {
                  const localized = localizeFindingDisplay(f, locale);
                  const crossNote = matchCrossReviewNote(f);
                  const crossMeta = crossNote ? crossBadgeMeta(crossNote.assessment) : null;
                  return (
                  <div
                    key={`low-${f.ruleId}-${idx}`}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">{localized.title}</span>
                      <div className="flex items-center gap-1.5">
                        {crossMeta && (
                          <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${crossMeta.cls}`}>
                            {crossMeta.label}
                          </span>
                        )}
                        <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-tertiary)]">
                          {f.ruleId}
                        </code>
                        <button
                          type="button"
                          onClick={() => submitWaiver(f, '已了解提示，忽略显示')}
                          className="rounded-lg border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          {t('一键忽略', 'Waive')}
                        </button>
                      </div>
                    </div>
                    <PlainAdvice finding={f} locale={locale} />
                    {localized.evidence && (
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {localized.evidence}
                      </p>
                    )}
                    {localized.suggestion && (
                      <p className="mt-1 text-[11px] text-[var(--ok)]">{t('建议：', 'Suggestion: ')}{localized.suggestion}</p>
                    )}
                    {crossNote && (
                      <div className="mt-2 space-y-1 rounded-xl border border-indigo-500/25 bg-indigo-500/8 px-3 py-2 text-[11px] text-[var(--text-primary)]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                            {crossMeta?.label} — {t('确定性告警保留显示，仅作旁注参考', 'Deterministic finding preserved; advisory annotation')}
                          </span>
                          {crossNote.assessment === 'possible_false_positive' && (
                            <button
                              type="button"
                              onClick={() => submitWaiver(f, `AI 交叉复核提示疑似误报，工程师手动确认豁免：${crossNote.rationale.slice(0, 60)}`)}
                              className="fluent-press rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--ok)] hover:brightness-105"
                            >
                              {t('按 AI 建议手动忽略', 'Manually Waive per AI')}
                            </button>
                          )}
                        </div>
                        <p className="text-[var(--text-secondary)]">{crossNote.rationale}</p>
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {images.length > 0 && (
          <div className="pt-2">
            <div className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
              {t(`工程图纸预览（${images.length}）`, `Schematic & Board Preview (${images.length})`)}
            </div>
            <div className="grid grid-cols-2 gap-3">
              {images.map((imgPath) => {
                const src = apiMediaUrl(`/api/image?path=${encodeURIComponent(imgPath)}`);
                return (
                  <button
                    key={imgPath}
                    onClick={() => props.onOpenLightbox(src)}
                    className="fluent-card fluent-card-lift group relative overflow-hidden rounded-2xl p-2"
                  >
                    <img
                      src={src}
                      alt={imgPath}
                      crossOrigin="anonymous"
                      className="h-36 w-full rounded-xl bg-[var(--surface-subtle)] object-contain transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-[1.02]"
                    />
                    <div className="absolute right-3 bottom-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)]/90 p-1.5 text-[var(--text-secondary)] opacity-0 shadow-xs transition group-hover:opacity-100">
                      <ZoomIn className="h-3.5 w-3.5" />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {pdfPreview && (
          <div ref={focusPreview} onKeyDownCapture={event => dismissOnEscape(event, () => setPdfPreview(null))} className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-md">
            <div
              className="animate-modal-enter flex h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-card-solid)]"
              style={{ boxShadow: 'var(--shadow-modal)' }}
            >
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <FileText className="h-4 w-4 text-[var(--accent)]" />
                  <span className="truncate">{pdfPreview.title}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      void openDatasheetPdfExternal(pdfPreview.sha256).then((res) => {
                        if (!res.ok && res.error) props.onNotify(res.error);
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--accent)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t('在系统 PDF 应用打开', 'Open in system PDF viewer')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPdfPreview(null)}
                    className="fluent-press rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <iframe src={pdfPreview.blobUrl} className="w-full flex-1 bg-white" title={pdfPreview.title} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
