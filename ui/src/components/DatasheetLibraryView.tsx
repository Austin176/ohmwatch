import { dismissOnEscape, focusPreview } from './LazyChunkBoundary.tsx';
import { useI18n } from '../lib/i18n.tsx';
import { useEffect, useState } from 'react';
import { BookOpen, CheckCircle2, Download, ExternalLink, Eye, FileText, FolderOpen, Globe, Loader2, PackageCheck, Plus, Search, Sparkles, Trash2, X } from 'lucide-react';
import { apiUrl } from '../lib/api.ts';
import { fetchPdfBlobUrl, openDatasheetPdfExternal } from '../lib/desktopActions.ts';
import type { CompilerTarget } from './DatasheetCompilerModal.tsx';
import { LiquidGlass } from './LiquidGlass.tsx';
import { handleSpotlightMove } from './LiquidGlassFilters.tsx';
import type { DatasheetCoverageSummary, UserLibraryEntry } from '../types/workbench.ts';

interface QuickLookupHit {
  lcscId?: string;
  partNumber: string;
  manufacturer?: string;
  packageName?: string;
  description?: string;
  datasheetUrl?: string;
  supplyVoltageText?: string;
}

export interface DatasheetLibraryViewProps {
  builtinCount: number;
  coverage: DatasheetCoverageSummary | null;
  gapsSubTab: 'gaps' | 'covered' | 'library';
  userLibrary: UserLibraryEntry[];
  userLibraryDir: string;
  resolvingGaps?: boolean;
  resolveGapsMsg?: string;
  exemptParts?: Array<{ partNumber: string; category: string; note?: string; addedAt: string }>;
  onSubTabChange: (tab: 'gaps' | 'covered' | 'library') => void;
  onOpenCompiler: (target: CompilerTarget) => void;
  onAutoResolveGapsViaCli?: () => void;
  onMarkExemptNonIc?: (partNumber: string) => void;
  onRemoveExemptNonIc?: (partNumber: string) => void;
  onAskAi: (prompt: string) => void;
  onExportProfileJson: (entry: UserLibraryEntry) => void;
  onDeleteUserChip: (profileId: string) => void;
  onOpenContributionExport?: () => void;
  onOpenPath?: (path: string) => void;
  onNotify?: (msg: string, tone?: 'ok' | 'error') => void;
}

export function DatasheetLibraryView(props: DatasheetLibraryViewProps) {
  const { t } = useI18n();
  const { builtinCount, coverage, gapsSubTab, userLibrary, userLibraryDir } = props;
  const [pdfPreview, setPdfPreview] = useState<{ title: string; sha256: string; blobUrl: string } | null>(null);
  const [loadingGapPdf, setLoadingGapPdf] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState('');

  useEffect(() => {
    return () => {
      if (pdfPreview?.blobUrl) URL.revokeObjectURL(pdfPreview.blobUrl);
    };
  }, [pdfPreview]);

  const showLocalPdfPreview = async (title: string, sha256: string) => {
    setPdfError('');
    try {
      const blobUrl = await fetchPdfBlobUrl(sha256);
      setPdfPreview((prev) => {
        if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
        return { title, sha256, blobUrl };
      });
    } catch (err) {
      setPdfError(err instanceof Error ? err.message : t('PDF 加载失败', 'Could not load PDF'));
    }
  };
  const [quickQuery, setQuickQuery] = useState('');
  const [quickSearching, setQuickSearching] = useState(false);
  const [quickHits, setQuickHits] = useState<QuickLookupHit[] | null>(null);
  const [quickMsg, setQuickMsg] = useState('');

  const handleQuickLookup = async () => {
    const q = quickQuery.trim();
    if (!q) return;
    setQuickSearching(true);
    setQuickMsg('');
    setQuickHits(null);
    try {
      const isLcsc = /^C\d+$/i.test(q);
      const resp = await fetch(apiUrl('/api/datasheet/lookup'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isLcsc ? { lcscId: q.toUpperCase() } : { partNumber: q }),
      });
      const data = await resp.json();
      const hits: QuickLookupHit[] = Array.isArray(data.candidates) ? data.candidates : [];
      setQuickHits(hits);
      if (hits.length === 0) {
        setQuickMsg((Array.isArray(data.warnings) && data.warnings.join(' ')) || t('未检索到匹配器件', 'No matching part found'));
      }
    } catch {
      setQuickMsg(t('快速查芯片请求失败', 'Part lookup failed'));
    } finally {
      setQuickSearching(false);
    }
  };

  const handleOpenGapPdf = async (key: string, title: string, datasheetUrl: string) => {
    setLoadingGapPdf(key);
    setPdfError('');
    try {
      const resp = await fetch(apiUrl('/api/datasheet/preview-pdf'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pdfUrl: datasheetUrl }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.sha256) {
        setPdfError(data.error || t('PDF 加载失败', 'Could not load PDF'));
        return;
      }
      await showLocalPdfPreview(title, data.sha256);
    } catch (err) {
      setPdfError(err instanceof Error ? err.message : t('PDF 加载失败', 'Could not load PDF'));
    } finally {
      setLoadingGapPdf(null);
    }
  };

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-5">
      {/* Silicon Component Vault Liquid Glass Header */}
      <LiquidGlass
        radius={22}
        bezel={20}
        refraction={18}
        chromatic={2.5}
        blur={20}
        variant="floating"
        onMouseMove={handleSpotlightMove}
        className="spotlight-card flex flex-wrap items-center justify-between gap-3 p-4"
      >
        <div>
          <div className="mb-1 flex items-center gap-2">
            <span className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
              {t(`内置芯片库 · ${builtinCount} 款`, `Built-in chip library · ${builtinCount}`)}
            </span>
          </div>
          <h2 className="hero-metallic-title text-lg font-bold tracking-tight">{t('芯片手册与全局芯片库', 'Datasheets and chip library')}</h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {t(`遇到内置 ${builtinCount} 款未收录的新芯片，可自动查立创 PDF 或上传原厂手册编译入库，所有板子永久通用。`, `For parts outside the ${builtinCount} built-in profiles, find a PDF on LCSC or add a manufacturer datasheet for use across all projects.`)}
          </p>
        </div>
        <button
          onClick={() => props.onOpenCompiler({ partNumber: '' })}
          className="liquid-cta-primary fluent-press inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('上传 PDF 新增芯片', 'Add chip from PDF')}
        </button>
      </LiquidGlass>

      {/* Quick Chip & PDF Search Bar (works standalone without scanning a board first) */}
      <div
        onMouseMove={handleSpotlightMove}
        className="fluent-card spotlight-card space-y-2.5 rounded-2xl p-3.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="glass-input flex min-w-[220px] flex-1 items-center gap-2 rounded-xl px-3 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
            <input
              type="text"
              value={quickQuery}
              onChange={(e) => setQuickQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleQuickLookup();
                }
              }}
              placeholder={t('随时查任意芯片型号或立创 C 编号（如 SY8089AAC / TP4056 / C78989）直看原厂 PDF...', 'Search by part number or LCSC ID, e.g. SY8089AAC / TP4056 / C78989…')}
              className="w-full bg-transparent font-mono text-xs text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleQuickLookup()}
            disabled={quickSearching || !quickQuery.trim()}
            className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-1.5 font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white disabled:opacity-45"
          >
            {quickSearching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
            {quickSearching ? t('检索立创库...', 'Searching…') : t('查芯片 / 看 PDF', 'Find chip / PDF')}
          </button>
          {quickHits && (
            <button
              type="button"
              onClick={() => {
                setQuickHits(null);
                setQuickMsg('');
              }}
              className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
            >
              {t('收起', 'Collapse')}
            </button>
          )}
        </div>

        {quickMsg && <div className="text-[11px] text-[var(--warn)]">{quickMsg}</div>}

        {quickHits && quickHits.length > 0 && (
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            {quickHits.map((hit, idx) => (
              <div
                key={`${hit.lcscId || ''}-${hit.partNumber}-${idx}`}
                className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono font-semibold text-[var(--text-primary)]">{hit.partNumber}</span>
                    {hit.lcscId && (
                      <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {hit.lcscId}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-tertiary)]">
                    {hit.packageName && <span>{hit.packageName}</span>}
                    {hit.supplyVoltageText && <span className="text-[var(--ok)]">· {hit.supplyVoltageText}</span>}
                    {hit.manufacturer && <span>· {hit.manufacturer}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {hit.datasheetUrl && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleOpenGapPdf(
                          `quick-${idx}`,
                          `${hit.partNumber} (${hit.lcscId || 'Datasheet'})`,
                          hit.datasheetUrl!,
                        )
                      }
                      disabled={loadingGapPdf === `quick-${idx}`}
                      className="fluent-press inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      {loadingGapPdf === `quick-${idx}` ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Eye className="h-3 w-3" />
                      )}
                      {t('看 PDF', 'View PDF')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      props.onOpenCompiler({
                        partNumber: hit.partNumber,
                        lcscId: hit.lcscId,
                        datasheetUrl: hit.datasheetUrl,
                      })
                    }
                    className="fluent-press inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                  >
                    <BookOpen className="h-3 w-3" />
                    {t('编译入库', 'Compile into library')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-1 text-xs">
          <button
            onClick={() => props.onSubTabChange('gaps')}
            className={`fluent-press rounded-lg px-3 py-1 text-[11px] font-medium ${
              gapsSubTab === 'gaps'
                ? 'bg-[var(--surface-card-solid)] font-semibold text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)]'
            }`}
          >
            {t('待补全芯片', 'Missing ICs')} (
            {
              (coverage?.gaps ?? []).filter(
                (g) =>
                  g.status !== 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE' &&
                  g.status !== 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE' &&
                  !(/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2),
              ).length
            }
            )
          </button>
          <button
            onClick={() => props.onSubTabChange('covered')}
            className={`fluent-press rounded-lg px-3 py-1 text-[11px] font-medium ${
              gapsSubTab === 'covered'
                ? 'bg-[var(--surface-card-solid)] font-semibold text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)]'
            }`}
          >
            {t('本板已覆盖', 'Covered on this board')} ({coverage?.coveredCount ?? 0})
          </button>
          <button
            onClick={() => props.onSubTabChange('library')}
            className={`fluent-press rounded-lg px-3 py-1 text-[11px] font-medium ${
              gapsSubTab === 'library'
                ? 'bg-[var(--surface-card-solid)] font-semibold text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)]'
            }`}
          >
            {t('我的芯片库', 'My library')} ({userLibrary.length})
          </button>
        </div>

        <div className="flex items-center gap-2">
          {props.onOpenContributionExport && (
            <button
              type="button"
              onClick={props.onOpenContributionExport}
              title={t('将已学芯片档案、非 IC 型号与错漏反馈脱敏打包提交给社区改进', 'Export a redacted bundle of profiles, non-IC parts and corrections for community review')}
              className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] hover:brightness-105"
            >
              <PackageCheck className="h-3.5 w-3.5" />
              {t('导出脱敏贡献包', 'Export redacted contribution')}
            </button>
          )}
          {userLibraryDir && (
            <div className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-tertiary)]">
              <span className="max-w-[260px] truncate" title={userLibraryDir}>
                {t('全局库：', 'Library path: ')}{userLibraryDir}
              </span>
              {props.onOpenPath && (
                <button
                  type="button"
                  onClick={() => props.onOpenPath!(userLibraryDir)}
                  className="fluent-press inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2 py-0.5 font-sans text-[10px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <FolderOpen className="h-3 w-3" />
                  {t('打开目录', 'Open folder')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {gapsSubTab === 'gaps' && (
        <>
          {(() => {
            const isCapGap = (g: { designator: string; pinCount: number; status?: string }) =>
              g.status === 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE' ||
              g.status === 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE' ||
              (/^c(?:\d+|\?|_[a-z0-9_]+)$/i.test(g.designator) && g.pinCount === 2);
            const icGaps = (coverage?.gaps ?? []).filter((g) => !isCapGap(g));
            const capGaps = (coverage?.gaps ?? []).filter((g) => isCapGap(g));
            if (!coverage) {
              return (
                <div className="fluent-card rounded-2xl p-10 text-center text-xs text-[var(--text-secondary)]">
                  {t('请先扫描一块电路板以分析芯片规格覆盖情况，或直接点右上角「上传 PDF 新增芯片」。', 'Scan a board to check coverage or add a chip from a PDF.')}
                </div>
              );
            }
            if (icGaps.length === 0 && capGaps.length === 0) {
              return (
                <div className="fluent-card flex flex-col items-center justify-center rounded-2xl py-12 text-center">
                  <CheckCircle2 className="mb-2 h-8 w-8 text-[var(--ok)]" />
                  <p className="text-sm font-semibold text-[var(--ok)]">{t('当前工程全部主动 IC 已覆盖！', 'All active ICs in this project are covered.')}</p>
                </div>
              );
            }
            return (
            <div className="space-y-2.5">
              {icGaps.length === 0 && (
                <div className="fluent-card flex items-center gap-2 rounded-2xl border border-[var(--ok-border)] bg-[var(--ok-soft)]/50 px-4 py-3 text-xs text-[var(--ok)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="font-semibold">{t('当前工程全部主动 IC 已覆盖（下方仅有部分无耐压标注的电容提示）。', 'All active ICs are covered. Some capacitors lack voltage ratings.')}</span>
                </div>
              )}
              {icGaps.length > 0 && props.onAutoResolveGapsViaCli && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs">
                  <div className="text-[var(--text-primary)]">
                    <span className="font-semibold">{t(`共 ${icGaps.length} 颗待补全芯片`, `${icGaps.length} ICs need profiles`)}</span>
                    <span className="text-[var(--text-secondary)]">
                      {props.resolveGapsMsg || t('可一键通过 lceda-pro CLI 检索官方库与原厂 PDF 并自动提取工作电压范围', 'Use lceda-pro to find manufacturer PDFs and extract operating voltage ranges.')}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={props.onAutoResolveGapsViaCli}
                    disabled={props.resolvingGaps}
                    className="fluent-press inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white shadow-xs hover:bg-[var(--accent-hover)] disabled:opacity-50"
                  >
                    {props.resolvingGaps ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Globe className="h-3.5 w-3.5" />
                    )}
                    {props.resolvingGaps ? t('正在 CLI 查库并解析 PDF...', 'Reading PDFs…') : t('一键 CLI 查库并补全 PDF', 'Find missing PDFs via CLI')}
                  </button>
                </div>
              )}
              {icGaps.map((g, i) => (
                <div
                  key={`${g.designator}-${i}`}
                  className="fluent-card fluent-card-lift flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono font-bold text-[var(--text-primary)]">
                        {g.designator}
                      </code>
                      <span className="font-mono font-semibold text-[var(--accent)]">
                        {g.partNumber || t('未标注型号', 'Unspecified part')}
                      </span>
                      {g.lcscId && (
                        <span className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                          {g.lcscId}
                        </span>
                      )}
                      <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {g.footprint || `${g.pinCount} pins`}
                      </span>
                    </div>
                    {g.reason && (
                      <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{g.reason}</p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {g.datasheetUrl && (
                      <button
                        onClick={() =>
                          void handleOpenGapPdf(
                            `${g.designator}-${i}`,
                            `${g.designator} (${g.partNumber || 'Datasheet'})`,
                            g.datasheetUrl!,
                          )
                        }
                        disabled={loadingGapPdf === `${g.designator}-${i}`}
                        className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
                      >
                        {loadingGapPdf === `${g.designator}-${i}` ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Eye className="h-3 w-3" />
                        )}
                        {t('看 PDF', 'View PDF')}
                      </button>
                    )}
                    <button
                      onClick={() =>
                        props.onOpenCompiler({
                          designator: g.designator,
                          partNumber: g.partNumber,
                          lcscId: g.lcscId,
                          datasheetUrl: g.datasheetUrl,
                          footprint: g.footprint,
                          pinNames: g.pinNames,
                        })
                      }
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-[11px] font-semibold text-white shadow-xs hover:bg-[var(--accent-hover)]"
                    >
                      <BookOpen className="h-3 w-3" />
                      {t('自动抓手册 / 编译规则', 'Get datasheet / compile rules')}
                    </button>
                    <button
                      onClick={() =>
                        props.onAskAi(
                          t(`请帮我为缺口芯片 ${g.designator}（型号：${g.partNumber}，封装：${g.footprint}）解释其核心电气风险和需要注意的引脚约束。`, `Explain electrical risks and pin constraints for ${g.designator} (${g.partNumber}, ${g.footprint}).`),
                        )
                      }
                      className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Sparkles className="h-3 w-3" />
                      {t('问 AI', 'Ask AI')}
                    </button>
                    {props.onMarkExemptNonIc && g.partNumber && (
                      <button
                        type="button"
                        onClick={() => props.onMarkExemptNonIc!(g.partNumber)}
                        title={t('如果该器件是排针/连接器/机械件/无需手册的分立件，点此全局永久跳过', 'Globally skip connectors, mechanical parts and discrete devices without datasheet requirements')}
                        className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] text-[var(--text-tertiary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        {t('不是 IC（全局跳过）', 'Not an IC (skip globally)')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {capGaps.length > 0 && (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3.5 text-xs">
                  <div className="font-semibold text-[var(--text-primary)]">
                    {t(`未标注耐压值的 2-pin 电容（${capGaps.length} 颗，不属于缺手册芯片）`, `Capacitors without voltage ratings (${capGaps.length}, separate from missing ICs)`)}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                    {t('以下电容未在原理图/BOM 填写额定耐压或标准 MLCC 型号后缀（因此无法自动校核耐压降额）：', 'Voltage derating cannot be checked without voltage ratings or full MLCC part numbers.')}
                    <span className="ml-1 font-mono text-[var(--text-primary)]">
                      {capGaps.slice(0, 12).map((c) => `${c.designator}(${c.value || c.partNumber})`).join('、')}
                      {capGaps.length > 12 ? t(` 等共 ${capGaps.length} 颗`, ` of ${capGaps.length}`) : ''}
                    </span>
                  </div>
                </div>
              )}
            </div>
            );
          })()}

          {props.exemptParts && props.exemptParts.length > 0 && (
            <div className="mt-4 space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-xs">
              <div className="font-semibold text-[var(--text-primary)]">
                {t(`已学习的非 IC / 免手册型号（${props.exemptParts.length}，全局跨板生效）`, `Excluded non-IC parts (${props.exemptParts.length}, all boards)`)}
              </div>
              <div className="flex flex-wrap gap-2">
                {props.exemptParts.map((ep) => (
                  <div
                    key={ep.partNumber}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px]"
                  >
                    <span className="text-[var(--text-primary)]">{ep.partNumber}</span>
                    {props.onRemoveExemptNonIc && (
                      <button
                        type="button"
                        onClick={() => props.onRemoveExemptNonIc!(ep.partNumber)}
                        title={t('撤销全局跳过', 'Undo global exclusion')}
                        className="text-[10px] text-[var(--text-tertiary)] hover:text-[var(--danger)]"
                      >
                        {t('撤销', 'Undo')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {gapsSubTab === 'covered' && (
        <>
          {!coverage || coverage.covered.length === 0 ? (
            <div className="fluent-card rounded-2xl p-10 text-center text-xs text-[var(--text-secondary)]">
              {t('暂无已覆盖芯片记录，请先扫描工程。', 'No covered ICs yet. Scan a project first.')}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {coverage.covered.map((c, i) => (
                <div key={`${c.designator}-${i}`} className="fluent-card fluent-card-lift rounded-2xl p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <code className="font-mono font-bold text-[var(--text-primary)]">{c.designator}</code>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                        c.trustLevel === 'USER_LIBRARY'
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--ok-soft)] text-[var(--ok)]'
                      }`}
                    >
                      {c.trustLevel === 'USER_LIBRARY' ? t('我的芯片库 · ', 'My library · ') : ''}
                      {c.matchedProfileId}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                    {c.partNumber}
                  </div>
                </div>
              ))}
            </div>
          )}

          {props.exemptParts && props.exemptParts.length > 0 && (
            <div className="mt-4 space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-xs">
              <div className="font-semibold text-[var(--text-primary)]">
                {t(`已学习的非 IC / 免手册型号（${props.exemptParts.length}，全局跨板生效）`, `Excluded non-IC parts (${props.exemptParts.length}, all boards)`)}
              </div>
              <div className="flex flex-wrap gap-2">
                {props.exemptParts.map((ep) => (
                  <div
                    key={ep.partNumber}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px]"
                  >
                    <span className="text-[var(--text-primary)]">{ep.partNumber}</span>
                    {props.onRemoveExemptNonIc && (
                      <button
                        type="button"
                        onClick={() => props.onRemoveExemptNonIc!(ep.partNumber)}
                        title={t('撤销全局跳过', 'Undo global exclusion')}
                        className="text-[10px] text-[var(--text-tertiary)] hover:text-[var(--danger)]"
                      >
                        {t('撤销', 'Undo')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {gapsSubTab === 'library' && (
        <>
          {userLibrary.length === 0 ? (
            <div className="fluent-card rounded-2xl p-10 text-center text-xs text-[var(--text-secondary)]">
              {t(`你的全局芯片库目前为空（可使用 ${builtinCount} 份内置芯片档案）。点击右上角「上传 PDF 新增芯片」或在缺口页点「自动抓手册」即可永久扩充。`, `Your library is empty. Use the ${builtinCount} built-in profiles or add a datasheet PDF.`)}
            </div>
          ) : (
            <div className="space-y-2.5">
              {userLibrary.map((entry) => (
                <div
                  key={entry.profile.profileId}
                  className="fluent-card fluent-card-lift flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono font-bold text-[var(--accent)]">
                        {entry.profile.profileId}
                      </code>
                      <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        /{entry.profile.partNumberRegex}/
                      </code>
                      {entry.lcscId && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                          {entry.lcscId}
                        </span>
                      )}
                      {(() => {
                        const raw = entry.rawProfile as {
                          voltageConstraints?: { operatingRange?: { min?: number; max?: number } };
                          epConnection?: string;
                          pinRules?: unknown[];
                        };
                        const op = raw?.voltageConstraints?.operatingRange;
                        const pinCount = Array.isArray(raw?.pinRules) ? raw.pinRules.length : 0;
                        return (
                          <>
                            {op?.min !== undefined && op?.max !== undefined && (
                              <span className="rounded bg-[var(--ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ok)]">
                                {op.min}V~{op.max}V
                              </span>
                            )}
                            {raw?.epConnection && (
                              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                EP→{raw.epConnection}
                              </span>
                            )}
                            {pinCount > 0 && (
                              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                {pinCount}{t(' 条引脚规则', ' pin rules')}
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    {entry.profile.summary && (
                      <p className="mt-1 text-[11px] text-[var(--text-primary)]">{entry.profile.summary}</p>
                    )}
                    <div className="mt-1 font-mono text-[10px] text-[var(--text-tertiary)]">
                      {entry.documentName ? `${entry.documentName} · ` : ''}
                      {entry.documentSha256 ? `PDF SHA256: ${entry.documentSha256.slice(0, 12)}` : ''}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {entry.documentSha256 && (
                      <button
                        onClick={() =>
                          void showLocalPdfPreview(
                            entry.documentName || entry.profile.profileId,
                            entry.documentSha256!,
                          )
                        }
                        className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                      >
                        <Eye className="h-3 w-3" />
                        {t('查看 PDF', 'View PDF')}
                      </button>
                    )}
                    <button
                      onClick={() => props.onExportProfileJson(entry)}
                      className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      {t('导出 JSON', 'Export JSON')}
                    </button>
                    <button
                      onClick={() => props.onDeleteUserChip(entry.profile.profileId)}
                      title={t('从全局芯片库移除', 'Remove from global library')}
                      className="fluent-press inline-flex items-center justify-center rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-1.5 text-[var(--danger)] hover:brightness-110"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {props.exemptParts && props.exemptParts.length > 0 && (
            <div className="mt-4 space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-xs">
              <div className="font-semibold text-[var(--text-primary)]">
                {t(`已学习的非 IC / 免手册型号（${props.exemptParts.length}，全局跨板生效）`, `Excluded non-IC parts (${props.exemptParts.length}, all boards)`)}
              </div>
              <div className="flex flex-wrap gap-2">
                {props.exemptParts.map((ep) => (
                  <div
                    key={ep.partNumber}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 font-mono text-[11px]"
                  >
                    <span className="text-[var(--text-primary)]">{ep.partNumber}</span>
                    {props.onRemoveExemptNonIc && (
                      <button
                        type="button"
                        onClick={() => props.onRemoveExemptNonIc!(ep.partNumber)}
                        title={t('撤销全局跳过', 'Undo global exclusion')}
                        className="text-[10px] text-[var(--text-tertiary)] hover:text-[var(--danger)]"
                      >
                        {t('撤销', 'Undo')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      {pdfError && (
        <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2 text-xs text-[var(--danger)]">
          {pdfError}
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
                      if (!res.ok && res.error) props.onNotify?.(res.error, 'error');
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
            <iframe
              src={pdfPreview.blobUrl}
              className="w-full flex-1 bg-white"
              title={pdfPreview.title}
            />
          </div>
        </div>
      )}
    </div>
  );
}
