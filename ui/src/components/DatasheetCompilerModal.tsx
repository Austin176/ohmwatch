import { dismissOnEscape, focusPanelTitle } from './LazyChunkBoundary.tsx';
import { useI18n } from '../lib/i18n.tsx';
import { scanRequest, scanConflict } from '../lib/scanRequest.ts';
import { useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { apiUrl, isTauriEnv } from '../lib/api.ts';
import { fetchPdfBlobUrl, openDatasheetPdfExternal } from '../lib/desktopActions.ts';
import type { ModelConfig } from './ModelSettingsModal.tsx';

export interface CompilerTarget {
  designator?: string;
  partNumber: string;
  lcscId?: string;
  datasheetUrl?: string;
  footprint?: string;
  pinNames?: string[];
}

interface LookupCandidate {
  lcscId?: string;
  partNumber: string;
  manufacturer?: string;
  packageName?: string;
  description?: string;
  datasheetUrl?: string;
  viewerUrl?: string;
  supplyVoltageText?: string;
  source: 'schematic' | 'lceda-cli';
}

interface PinRuleMatch {
  ruleCode: string;
  pinNameRegex: string;
  matchedPins: Array<{ designator: string; pinNumber: string; pinName: string; net: string }>;
}

interface ValidationResult {
  ok: boolean;
  profileId?: string;
  errors: string[];
  warnings: string[];
  matchedComponents: Array<{ designator: string; partNumber: string; pinCount: number }>;
  pinRuleMatches: PinRuleMatch[];
  unmatchedPinRules: string[];
  dryRunFindings: Array<{ ruleId: string; severity: string; title: string }>;
}

interface QuoteCheck {
  ruleCode: string;
  sectionRef: string;
  sourceQuote: string;
  pdfHash: string;
  page?: number;
  candidatePages?: number[];
  quoteHash: string;
  verified: boolean;
}

interface PdfMeta {
  sha256: string;
  totalPages: number;
  selectedPages: number[];
  isScannedPdf: boolean;
  fileName: string;
}

export function DatasheetCompilerModal({
  open,
  target,
  projectPath,
  scan,
  modelConfig,
  onClose,
  onSaved,
  onOpenModelSettings,
}: {
  open: boolean;
  target: CompilerTarget | null;
  projectPath: string;
  scan: Parameters<typeof scanRequest>[1];
  modelConfig: ModelConfig;
  onClose: () => void;
  onSaved: () => void;
  onOpenModelSettings: () => void;
}) {
  const { locale, t } = useI18n();
  const [partNumber, setPartNumber] = useState('');
  const [lcscId, setLcscId] = useState('');
  const [pdfUrl, setPdfUrl] = useState('');
  const [localPdfBase64, setLocalPdfBase64] = useState('');
  const [localPdfName, setLocalPdfName] = useState('');
  const [sourceType, setSourceType] = useState<'lcsc' | 'url' | 'local-pdf' | 'manual'>('lcsc');

  const [lookingUp, setLookingUp] = useState(false);
  const [candidates, setCandidates] = useState<LookupCandidate[]>([]);
  const [lookupWarnings, setLookupWarnings] = useState<string[]>([]);

  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState('');
  const [compileNotice, setCompileNotice] = useState('');
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  const [draftText, setDraftText] = useState('');
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [quoteChecks, setQuoteChecks] = useState<QuoteCheck[]>([]);
  const [pdfMeta, setPdfMeta] = useState<PdfMeta | null>(null);
  const [repairedOnce, setRepairedOnce] = useState(false);

  const [reviewTab, setReviewTab] = useState<'visual' | 'json'>('visual');
  const [revalidating, setRevalidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveToGlobal, setSaveToGlobal] = useState(true);
  const [exportToProject, setExportToProject] = useState(false);
  const [exportDir, setExportDir] = useState('');
  const [savedPaths, setSavedPaths] = useState<string[]>([]);
  const fileProject = /\.(?:eprj3|epro2?|zip|esch2|epcb2|epan2|ecfg)$/i.test(projectPath);
  const generation = useRef(0);
  const [dirty, setDirty] = useState(false);
  const invalidateChecks = () => {
    generation.current++;
    setQuoteChecks([]);
    setCompiling(false);
    setRevalidating(false);
    setDirty(true);
  };

  const [previewingPdf, setPreviewingPdf] = useState(false);
  const [previewSha256, setPreviewSha256] = useState('');
  const [previewBlobUrl, setPreviewBlobUrl] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState('');

  useEffect(() => {
    if (!previewOpen || !previewSha256) {
      setPreviewBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return '';
      });
      return;
    }
    let active = true;
    void fetchPdfBlobUrl(previewSha256)
      .then((blobUrl) => {
        if (!active) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        setPreviewBlobUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return blobUrl;
        });
      })
      .catch((err) => {
        if (active) setPreviewError(err instanceof Error ? err.message : t('PDF 加载失败', 'PDF loading failed'));
      });
    return () => {
      active = false;
    };
  }, [previewOpen, previewSha256]);

  const changePdfUrl = (url: string) => {
    invalidateChecks();
    setPdfMeta(null);
    setPreviewSha256('');
    setPreviewOpen(false);
    setPdfUrl(url);
    setLocalPdfBase64('');
    setLocalPdfName('');
  };

  const runLookup = async (pn: string, lcsc: string, existing?: string) => {
    if (!pn.trim() && !lcsc.trim() && !existing?.trim()) return;
    const lookupGeneration = generation.current;
    setLookingUp(true);
    setLookupWarnings([]);
    try {
      const resp = await fetch(apiUrl('/api/datasheet/lookup'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partNumber: pn.trim() || undefined,
          lcscId: lcsc.trim() || undefined,
          existingUrl: existing?.trim() || undefined,
        }),
      });
      const data = await resp.json();
      if (lookupGeneration !== generation.current) return;
      const list: LookupCandidate[] = data.candidates ?? [];
      setCandidates(list);
      setLookupWarnings(data.warnings ?? []);
      const firstWithPdf = list.find((c) => c.datasheetUrl);
      if (firstWithPdf?.datasheetUrl) {
        changePdfUrl(firstWithPdf.datasheetUrl);
        setSourceType(firstWithPdf.source === 'lceda-cli' ? 'lcsc' : 'url');
      }
    } catch {
      setLookupWarnings([t('自动查料请求失败，请直接贴入 PDF 链接或上传本地 PDF。', 'Lookup failed. Paste a PDF link or upload a local PDF.')]);
    } finally {
      setLookingUp(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    invalidateChecks();
    setSavedPaths([]);
    setExportDir('');
    setExportToProject(false);
    const pn = target?.partNumber ?? '';
    const lcsc = target?.lcscId ?? '';
    const existing = target?.datasheetUrl ?? '';
    setPartNumber(pn);
    setLcscId(lcsc);
    setPdfUrl(existing);
    setLocalPdfBase64('');
    setLocalPdfName('');
    setSourceType(existing ? 'url' : lcsc ? 'lcsc' : 'local-pdf');
    setCandidates([]);
    setLookupWarnings([]);
    setCompileError('');
    setDraft(null);
    setDraftText('');
    setValidation(null);
    setQuoteChecks([]);
    setPdfMeta(null);
    setRepairedOnce(false);
    setReviewTab('visual');
    setPreviewingPdf(false);
    setPreviewSha256('');
    setPreviewOpen(false);
    setPreviewError('');

    if (pn || lcsc || existing) {
      void runLookup(pn, lcsc, existing);
    }
  }, [open, target]);

  if (!open) return null;

  const handleLocalFile = (file: File | undefined) => {
    if (!file) return;
    invalidateChecks();
    setPdfMeta(null);
    const fileGeneration = generation.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (generation.current === fileGeneration && typeof reader.result === 'string') {
        setLocalPdfBase64(reader.result);
        setLocalPdfName(file.name);
        setSourceType('local-pdf');
        setCompileError('');
        setPreviewSha256('');
        setPreviewOpen(false);
        setPreviewError('');
      }
    };
    reader.readAsDataURL(file);
  };

  const handlePreviewPdf = async (overrideUrl?: string) => {
    const targetUrl = overrideUrl ?? (localPdfBase64 ? '' : pdfUrl.trim());
    if (!overrideUrl && previewSha256 && !previewOpen) {
      setPreviewOpen(true);
      return;
    }
    if (!overrideUrl && pdfMeta?.sha256 && !previewOpen) {
      setPreviewSha256(pdfMeta.sha256);
      setPreviewOpen(true);
      return;
    }
    if (!targetUrl && !localPdfBase64) return;
    const previewGeneration = generation.current;
    setPreviewingPdf(true);
    setPreviewError('');
    try {
      const resp = await fetch(apiUrl('/api/datasheet/preview-pdf'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pdfUrl: targetUrl || undefined,
          pdfBase64: targetUrl ? undefined : localPdfBase64 || undefined,
          pdfFileName: localPdfName || (partNumber.trim() ? `${partNumber.trim()}.pdf` : undefined),
        }),
      });
      const data = await resp.json();
      if (previewGeneration !== generation.current) return;
      if (!resp.ok) {
        setPreviewError(data.error || t('PDF 加载失败', 'PDF loading failed'));
        return;
      }
      setPreviewSha256(data.sha256);
      setPreviewOpen(true);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : t('PDF 加载失败', 'PDF loading failed'));
    } finally {
      setPreviewingPdf(false);
    }
  };

  const handleCompile = async (mode: 'ai' | 'deterministic' = 'ai') => {
    invalidateChecks();
    const request = generation.current;
    setCompiling(true);
    setCompileError('');
    setCompileNotice('');
    try {
      const invokeCompile = async (compileMode: 'ai' | 'deterministic') => {
        const resp = await fetch(apiUrl('/api/datasheet/compile'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...scanRequest(projectPath, scan),
            designator: target?.designator,
            partNumber: partNumber.trim() || 'CUSTOM-IC',
            lcscId: lcscId.trim() || undefined,
            pdfUrl: localPdfBase64 ? undefined : pdfUrl.trim() || undefined,
            pdfBase64: localPdfBase64 || undefined,
            pdfFileName: localPdfName || undefined,
            mode: compileMode,
            modelConfig,
          }),
        });
        const data = await resp.json();
        return { resp, data };
      };

      let activeMode = mode;
      let { resp, data } = await invokeCompile(activeMode);
      if (request !== generation.current) return;

      if (
        !resp.ok &&
        activeMode === 'ai' &&
        /unauthorized|401|api key|鉴权/i.test(String(data?.error || ''))
      ) {
        const aiErr = data?.error;
        const fallback = await invokeCompile('deterministic');
        if (request !== generation.current) return;
        if (fallback.resp.ok) {
          resp = fallback.resp;
          data = fallback.data;
          setCompileNotice(
            t(`AI 模型鉴权未配置或失效（${aiErr || 'Unauthorized'}），已自动切换「免 AI 本地 PDF 提取」生成规则草案，请核对下方电压与引脚约束后保存。`, `AI authentication failed (${aiErr || 'Unauthorized'}). Local PDF extraction generated a draft. Review voltage and pin constraints before saving.`),
          );
        } else {
          setCompileError(scanConflict(locale, fallback.resp.status, fallback.data.errorCode) || aiErr || fallback.data?.error || t('编译失败', 'Compilation failed'));
          return;
        }
      }

      if (!resp.ok) {
        setCompileError(scanConflict(locale, resp.status, data.errorCode) || data.error || t('编译失败', 'Compilation failed'));
        return;
      }
      setDirty(false);
      setDraft(data.draft);
      setDraftText(JSON.stringify(data.draft, null, 2));
      setValidation(data.validation);
      setQuoteChecks(data.quoteChecks ?? []);
      setPdfMeta(data.pdfMeta);
      setRepairedOnce(Boolean(data.repairedOnce));
    } catch (err) {
      if (request === generation.current) setCompileError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === generation.current) setCompiling(false);
    }
  };

  const handleRevalidateJson = async () => {
    invalidateChecks();
    if (!pdfMeta) {
      setCompileError(t('已切换 PDF，请重新编译以绑定新文档。', 'PDF changed. Recompile to link the new document.'));
      return;
    }
    const request = generation.current;
    setRevalidating(true);
    setCompileError('');
    try {
      const parsed = JSON.parse(draftText) as Record<string, unknown>;
      const resp = await fetch(apiUrl('/api/datasheet/validate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...scanRequest(projectPath, scan), rawProfile: parsed, pdfSha256: pdfMeta.sha256 }),
      });
      const data = await resp.json();
      if (request !== generation.current) return;
      if (!resp.ok) {
        setCompileError(scanConflict(locale, resp.status, data.errorCode) || data.error || t('校验失败', 'Validation failed'));
        return;
      }
      setDirty(false);
      setQuoteChecks(data.quoteChecks ?? []);
      setDraft(parsed);
      setValidation(data.validation);
    } catch (err) {
      if (request === generation.current) setCompileError(err instanceof Error ? err.message : t('JSON 解析失败', 'Invalid JSON'));
    } finally {
      if (request === generation.current) setRevalidating(false);
    }
  };

  const handleSave = async () => {
    if (!draft || dirty) return;
    setSaving(true);
    setCompileError('');
    try {
      const resp = await fetch(apiUrl('/api/datasheet/save'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...scanRequest(projectPath, scan),
          rawProfile: draft,
          pdfSha256: pdfMeta?.sha256,
          pdfBase64: localPdfBase64 || undefined,
          documentName: pdfMeta?.fileName || localPdfName || `${partNumber}.pdf`,
          sourceType,
          lcscId: lcscId.trim() || undefined,
          saveToGlobal,
          exportToProject,
          exportProjectDir: fileProject && exportToProject ? exportDir.trim() : undefined,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setCompileError(scanConflict(locale, resp.status, data.errorCode) || data.error || t('保存失败', 'Save failed'));
        return;
      }
      if (!data.ok || (saveToGlobal && !data.globalPath) || (exportToProject && !data.projectExportPath)) {
        setCompileError(t('未返回完整的保存路径，请检查保存目标。', 'Incomplete save path. Check the destination.'));
        return;
      }
      setSavedPaths([data.globalPath, data.projectExportPath].filter(Boolean));
      onSaved();
    } catch (err) {
      setCompileError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (savedPaths.length) return (
    <div onKeyDownCapture={event => dismissOnEscape(event, onClose)} className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
      <div role="dialog" className="max-w-lg rounded-2xl bg-[var(--surface-card-solid)] p-5 text-sm">
        <strong>{t('规格书规则已保存', 'Datasheet rules saved')}</strong>
        {savedPaths.map(path => <p className="my-3 break-all select-text" key={path}>{path}</p>)}
        <button autoFocus className="rounded-xl bg-[var(--accent)] px-4 py-2 text-white" onClick={onClose}>{t('完成', 'Done')}</button>
      </div>
    </div>
  );

  return (
    <div onKeyDownCapture={event => dismissOnEscape(event, onClose)} className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-md">
      <div
        className="liquid-glass-floating animate-modal-enter flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <BookOpen className="h-4 w-4" />
            </div>
            <div>
              <h2 tabIndex={-1} ref={focusPanelTitle} className="panel-focus-title flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <span>{t('新芯片原厂手册编译与入库', 'Add chip rules from a datasheet')}</span>
                {target?.designator && (
                  <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--accent)]">
                    {target.designator}
                  </code>
                )}
              </h2>
              <div className="text-[11px] text-[var(--text-tertiary)]">
                {t('通过 lceda-pro CLI 查官方元件库 / 上传本地 PDF → 提取安全约束 → 本板真实引脚干跑验证 → 永久生效', 'Find a part with lceda-pro CLI or upload a PDF, extract constraints, test against board pins and save.')}
              </div>
            </div>
          </div>

          <button
            onClick={onClose}
            className="fluent-press rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {/* Chip Info + Lookup Row */}
          <div className="grid grid-cols-12 gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3.5">
            <div className="col-span-5">
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">{t('芯片型号 (MPN)', 'Part number (MPN)')}</label>
              <input
                type="text"
                value={partNumber}
                onChange={(e) => setPartNumber(e.target.value)}
                placeholder={t('如 SY8089AAC / TJA1050T', 'e.g. SY8089AAC / TJA1050T')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-3">
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">{t('立创编号 (LCSC)', 'LCSC part number')}</label>
              <input
                type="text"
                value={lcscId}
                onChange={(e) => setLcscId(e.target.value)}
                placeholder={t('可选，如 C78989', 'Optional, e.g. C78989')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-4 flex items-end gap-2">
              <button
                onClick={() => void runLookup(partNumber, lcscId, target?.datasheetUrl)}
                disabled={lookingUp || (!partNumber.trim() && !lcscId.trim())}
                className="fluent-press inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-45"
              >
                {lookingUp ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Globe className="h-3.5 w-3.5 text-[var(--accent)]" />
                )}
                {lookingUp ? t('搜索立创库...', 'Searching LCSC…') : t('自动查立创 PDF', 'Find PDF on LCSC')}
              </button>
            </div>
          </div>

          {/* Lookup Candidates */}
          {candidates.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-medium text-[var(--text-secondary)]">
                {t('lceda-pro CLI 官方元件库命中候选（点击填入 PDF 链接）：', 'Official library matches from lceda-pro CLI (select to fill the PDF link)')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {candidates.map((c, idx) => {
                  const selected = Boolean(c.datasheetUrl && c.datasheetUrl === pdfUrl && !localPdfBase64);
                  return (
                    <div
                      key={`${c.lcscId || ''}-${c.partNumber}-${idx}`}
                      onClick={() => {
                        if (c.lcscId) setLcscId(c.lcscId);
                        if (c.partNumber) setPartNumber(c.partNumber);
                        if (c.datasheetUrl) {
                          changePdfUrl(c.datasheetUrl);
                          setSourceType(c.source === 'lceda-cli' ? 'lcsc' : 'url');
                        }
                      }}
                      className={`fluent-press cursor-pointer rounded-xl border p-2.5 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                          {c.partNumber}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {c.datasheetUrl && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (c.lcscId) setLcscId(c.lcscId);
                                if (c.partNumber) setPartNumber(c.partNumber);
                                changePdfUrl(c.datasheetUrl!);
                                setSourceType(c.source === 'lceda-cli' ? 'lcsc' : 'url');
                                void handlePreviewPdf(c.datasheetUrl);
                              }}
                              className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--surface-card-solid)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                            >
                              <Eye className="h-2.5 w-2.5" />
                              {t('看 PDF', 'View PDF')}
                            </button>
                          )}
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                              c.datasheetUrl
                                ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                                : 'bg-[var(--surface-card-solid)] text-[var(--text-tertiary)]'
                            }`}
                          >
                            {c.datasheetUrl ? t('有 PDF', 'PDF available') : t('无 PDF', 'No PDF')}
                          </span>
                        </div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--text-tertiary)]">
                        {c.lcscId && <span>{c.lcscId}</span>}
                        {c.packageName && <span>· {c.packageName}</span>}
                        {c.supplyVoltageText && <span className="text-[var(--accent)]">· {c.supplyVoltageText}</span>}
                        {c.manufacturer && <span>· {c.manufacturer}</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {lookupWarnings.length > 0 && (
            <div className="rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-[11px] text-[var(--warn)]">
              {lookupWarnings.join(' ')}
            </div>
          )}

          {/* PDF Source Input: URL or Local Upload */}
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-8">
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                {t('原厂 PDF 直链（自动填入或手动粘贴）', 'Manufacturer PDF link (auto-filled or paste here)')}
              </label>
              <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 focus-within:border-[var(--accent)] focus-within:bg-[var(--surface-card-solid)]">
                <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                <input
                  type="text"
                  value={pdfUrl}
                  onChange={(e) => {
                    changePdfUrl(e.target.value);
                    setSourceType('url');
                  }}
                  placeholder="https://datasheet.lcsc.com/...pdf"
                  className="w-full bg-transparent font-mono text-xs text-[var(--text-primary)] placeholder-[var(--text-tertiary)] outline-none"
                />
              </div>
            </div>

            <div className="col-span-4">
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                {t('或选择本地 PDF 手册（最大 25MB）', 'Or choose a local PDF (up to 25 MB)')}
              </label>
              <label className="fluent-press flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]">
                <Upload className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{localPdfName || t('上传本地 .pdf', 'Upload local PDF')}</span>
                <input
                  type="file"
                  accept=".pdf,application/pdf"
                  onChange={(e) => handleLocalFile(e.target.files?.[0])}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          {/* Compile Action Row */}
          <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
              <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>{t('编译模型：', 'Extraction model')}</span>
              <button
                onClick={onOpenModelSettings}
                className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                {modelConfig.provider} / {modelConfig.model}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (previewOpen) {
                    setPreviewOpen(false);
                  } else {
                    void handlePreviewPdf();
                  }
                }}
                disabled={previewingPdf || (!pdfUrl.trim() && !localPdfBase64 && !pdfMeta?.sha256)}
                className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-45"
              >
                {previewingPdf ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Eye className="h-3.5 w-3.5 text-[var(--accent)]" />
                )}
                {previewingPdf ? t('加载 PDF...', 'Loading PDF…') : previewOpen ? t('收起 PDF', 'Hide PDF') : t('预览 PDF', 'Preview PDF')}
              </button>

              <button
                type="button"
                onClick={() => void handleCompile('deterministic')}
                disabled={compiling || (!pdfUrl.trim() && !localPdfBase64)}
                title={t('无需配置大模型 API Key，直接从 PDF 正文提取工作电压范围并生成可编辑规则', 'Extract operating voltages from the PDF into editable rules without an AI API key')}
                className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-45"
              >
                <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                {t('免 AI 提取模板', 'Extract locally')}
              </button>

              <button
                onClick={() => void handleCompile('ai')}
                disabled={compiling || (!pdfUrl.trim() && !localPdfBase64)}
                className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {compiling ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {compiling ? t('AI 阅读手册并干跑校验中...', 'Reading PDF and testing rules…') : t('AI 提取规则并干跑验证', 'Extract with AI and test rules')}
              </button>
            </div>
          </div>

          {previewError && (
            <div className="flex items-start gap-2 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3 text-[var(--warn)]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{previewError}</span>
            </div>
          )}

          {previewOpen && previewSha256 && (
            <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                  <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{t('原厂 PDF 预览 ·', 'Manufacturer PDF ·')} {localPdfName || partNumber || 'Datasheet'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      void openDatasheetPdfExternal(previewSha256).then((res) => {
                        if (!res.ok && res.error) setPreviewError(res.error);
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    {t('在系统 PDF 应用打开', 'Open in system PDF viewer')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewOpen(false)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {t('收起', 'Collapse')}
                  </button>
                </div>
              </div>
              {previewBlobUrl ? (
                <iframe
                  src={previewBlobUrl}
                  className="h-[420px] w-full rounded-xl border border-[var(--border-subtle)] bg-white"
                  title={t('规格书 PDF 预览', 'Datasheet PDF Preview')}
                />
              ) : (
                <div className="flex h-[200px] items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] text-xs text-[var(--text-tertiary)]">
                  {t('正在加载 PDF 预览...', 'Loading PDF preview…')}
                </div>
              )}
            </div>
          )}

          {compileNotice && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3 text-xs text-[var(--text-primary)]">
              <div className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                <span>{compileNotice}</span>
              </div>
              <button
                type="button"
                onClick={onOpenModelSettings}
                className="shrink-0 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:brightness-110"
              >
                {t('配置 AI 模型', 'Configure AI model')}
              </button>
            </div>
          )}

          {compileError && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-[var(--danger)]">
              <div className="flex items-start gap-2">
                <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {/unauthorized|401/i.test(compileError)
                    ? t(`模型鉴权失败（${compileError}）：请检查「${modelConfig.provider} / ${modelConfig.model}」的 API Key 是否有效或有权限；你也可以先点上方「预览 PDF / 看 PDF」直接阅读原厂手册。`, `Authentication failed (${compileError}). Check the API key and permissions for ${modelConfig.provider} / ${modelConfig.model}, or preview the PDF above.`)
                    : compileError}
                </span>
              </div>
              {(/unauthorized|401|api key/i.test(compileError)) && (
                <button
                  type="button"
                  onClick={onOpenModelSettings}
                  className="shrink-0 rounded-lg border border-[var(--danger-border)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] font-medium text-[var(--danger)] hover:brightness-110"
                >
                  {t('打开模型设置', 'Open model settings')}
                </button>
              )}
            </div>
          )}

          {/* Stage 2: Dry-Run Verification & Review */}
          {draft && validation && (
            <div className="animate-view-enter space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4">
              {/* PDF Meta + Status Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-[var(--accent)]" />
                  <span className="font-semibold text-[var(--text-primary)]">
                    {validation.profileId || partNumber}
                  </span>
                  {pdfMeta && (
                    <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                      {pdfMeta.totalPages} {t('页 · 抽取关键页', 'pages · Selected pages')} [{pdfMeta.selectedPages.join(', ')}] · SHA256{' '}
                      {pdfMeta.sha256.slice(0, 10)}
                    </span>
                  )}
                  {repairedOnce && (
                    <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] text-[var(--accent)]">
                      {t('已自动自修复 1 次', 'Automatically corrected once')}
                    </span>
                  )}
                </div>

                <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-0.5">
                  <button
                    onClick={() => setReviewTab('visual')}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                      reviewTab === 'visual'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    {t('可视化核验', 'Review results')}
                  </button>
                  <button
                    onClick={() => setReviewTab('json')}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                      reviewTab === 'json'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    {t('JSON 编辑', 'Edit JSON')}
                  </button>
                </div>
              </div>

              {reviewTab === 'visual' && dirty ? (
                <p role="status">{pdfMeta ? t('草案已修改，请在 JSON 编辑中重新校验。', 'Draft changed. Validate again in the JSON editor.') : t('请重新编译当前 PDF。', 'Recompile the current PDF.')}</p>
              ) : reviewTab === 'visual' ? (
                <div className="space-y-3">
                  {/* Errors & Warnings */}
                  {validation.errors.length > 0 && (
                    <div className="space-y-1 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-[var(--danger)]">
                      <div className="font-semibold">{t('校验错误（需修正后才能入库）：', 'Fix validation errors before saving')}</div>
                      {validation.errors.map((e, i) => (
                        <div key={i}>• {e}</div>
                      ))}
                    </div>
                  )}

                  {validation.warnings.length > 0 && (
                    <div className="space-y-1 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3 text-[var(--warn)]">
                      <div className="flex items-center gap-1 font-semibold">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        <span>{t('核验提示：', 'Review notes')}</span>
                      </div>
                      {validation.warnings.map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  )}

                  {/* Pin Rule Dry-Run Matches */}
                  {validation.pinRuleMatches.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {t('本板真实引脚干跑命中结果：', 'Dry run against board pins')}
                      </div>
                      {validation.pinRuleMatches.map((pm, index) => {
                        const check = quoteChecks[index];
                        const qc = !dirty && check && check.ruleCode === pm.ruleCode && check.pdfHash === pdfMeta?.sha256
                          ? check : undefined;
                        return (
                          <div
                            key={qc ? [qc.pdfHash, qc.page, qc.ruleCode, qc.quoteHash, index].join('/') : index}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <code className="font-mono font-semibold text-[var(--accent)]">
                                  {pm.ruleCode}
                                </code>
                                <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">
                                  /{pm.pinNameRegex}/
                                </code>
                              </div>
                              {qc && (
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                    qc.verified
                                      ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                                      : 'bg-[var(--warn-soft)] text-[var(--warn)]'
                                  }`}
                                >
                                  {qc.verified ? t('PDF 原文引证命中', 'Quote found in PDF') : t('请人工核对原文', 'Check source manually')}
                                  {!!qc.candidatePages?.length && t(' · 候选页 ', ' · Candidate pages ') + qc.candidatePages.join(', ')}
                                </span>
                              )}
                            </div>

                            <div className="mt-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                              {pm.matchedPins.length > 0
                                ? `${t('命中引脚：', 'Matching pins: ')}${pm.matchedPins
                                    .map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})=${p.net}`)
                                    .join(', ')}`
                                : t('未命中当前板卡任何真实引脚（可能需调整 pinNameRegex）', 'No matching board pins. Check pinNameRegex.')}
                            </div>

                            {qc?.sourceQuote && (
                              <div className="mt-1.5 rounded-lg bg-[var(--surface-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                                <span className="font-semibold">{qc.sectionRef}: </span>“{qc.sourceQuote}”
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Dry-Run Preview Findings */}
                  {validation.dryRunFindings.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {t('入库后预计新抓出的问题预览', 'Potential new findings')} ({validation.dryRunFindings.length})
                      </div>
                      {validation.dryRunFindings.map((f, i) => (
                        <div
                          key={i}
                          className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-2"
                        >
                          <span className="rounded bg-[var(--warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--warn)]">
                            {f.severity}
                          </span>
                          <code className="font-mono text-[11px] text-[var(--accent)]">{f.ruleId}</code>
                          <span className="truncate text-[var(--text-primary)]">{f.title}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <textarea
                    value={draftText}
                    onChange={(e) => { invalidateChecks(); setDraftText(e.target.value); }}
                    rows={14}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-3 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                  <div className="flex justify-end">
                    <button
                      onClick={() => void handleRevalidateJson()}
                      disabled={revalidating}
                      className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${revalidating ? 'animate-spin' : ''}`} />
                      {t('重新干跑校验', 'Run validation again')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={saveToGlobal}
                onChange={(e) => setSaveToGlobal(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>{t('保存到全局「我的芯片库」（所有板子通用）', 'Save to My Chips for all boards')}</span>
            </label>
            {projectPath && (
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={exportToProject}
                  onChange={(e) => setExportToProject(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                <span>{t('导出到工程 datasheets/', 'Export to project datasheets/')}</span>
              </label>
            )}
            {fileProject && exportToProject && (
              <label className="flex flex-wrap items-center gap-2">
                {t('文件型工程，请选择导出目录', 'Choose an export folder for this file project')}
                <input className="rounded border p-1" value={exportDir} placeholder={t('请输入绝对目录路径', 'Enter an absolute directory path')}
                  onChange={e => setExportDir(e.target.value)} />
                {isTauriEnv() && <button type="button" onClick={async () => {
                  try {
                    const dialog = await import('@tauri-apps/plugin-dialog');
                    const selected = await dialog.open({ directory: true, multiple: false });
                    if (selected) setExportDir(selected);
                  } catch { setCompileError(t('无法打开目录选择器，请填写绝对目录路径。', 'Cannot open the folder picker. Enter an absolute directory path.')); }
                }}>{t('浏览…', 'Browse…')}</button>}
              </label>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              {t('取消', 'Cancel')}
            </button>
            <button
              onClick={() => void handleSave()}
              disabled={saving || dirty || (exportToProject && fileProject && !exportDir.trim()) || !draft || !validation?.ok || (!saveToGlobal && !exportToProject)}
              className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--ok)] px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:brightness-110 disabled:opacity-45"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              {saving ? t('入库中...', 'Saving…') : t('确认批准并永久生效', 'Approve and save permanently')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
