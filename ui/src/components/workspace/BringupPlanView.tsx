import { englishBringupText } from '../../../../src/report/interactiveHtml.ts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Crosshair,
  ExternalLink,
  FileJson,
  FileText,
  HelpCircle,
  Info,
  MapPin,
  RotateCcw,
  ShieldAlert,
  Wrench,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  buildBringupPlan,
  evaluateBringupMeasurement,
  lookupBringupFaultTree,
  renderBringupMarkdown,
  serializeBringupJson,
  summarizeBringupProgress,
  type BoardBringupPlan,
  type BringupCheckItem,
  type BringupMeasurement,
  type BringupStageId,
  type BringupVerdict,
  type RankedProbePad,
} from '../../../../src/bringup/index.ts';
import { saveTextDocument } from '../../lib/desktopActions.ts';
import type { UiLocale } from '../../lib/i18n.tsx';
import { normalizeBoardKey } from '../../lib/workbenchCore.ts';
import type {
  BoardPolicyModel,
  Finding,
  PowerOnSimulationModel,
  ScanRecord,
} from '../../types/workbench.ts';

interface Props {
  locale: UiLocale;
  projectPath: string;
  scan: ScanRecord | null;
  scanning: boolean;
  powerOnModel: PowerOnSimulationModel | null;
  activePolicy: BoardPolicyModel | null;
  onLocateInEda: (designator: string) => void;
  onJumpToFinding: (finding: Finding) => void;
  onStartScan: () => void;
  onImportProject: () => void;
  onNotify?: (msg: string) => void;
}

const STAGE_META: Record<
  BringupStageId,
  { code: string; labelZh: string; labelEn: string; descZh: string; descEn: string }
> = {
  0: {
    code: 'Stage 0',
    labelZh: '断电外观与测短路',
    labelEn: 'Power-Off & Shorts',
    descZh: '断电目检极性/焊接，核对各电源轨对地阻值，低阻核轨禁用蜂鸣档直判',
    descEn: 'Visual polarity check & rail-to-GND resistance before applying power',
  },
  1: {
    code: 'Stage 1',
    labelZh: '限流上电测轨压',
    labelEn: 'Current-Limited Rails',
    descZh: '按电源树上游到下游拓扑序逐级核对电压，缺目标电压诚实标 MANUAL',
    descEn: 'Power-tree topological voltage verification with current-limited PSU',
  },
  2: {
    code: 'Stage 2',
    labelZh: '晶振 / 复位 / 接口',
    labelEn: 'Clock / Reset / Bus',
    descZh: '核对晶振起振、复位/启动电平与 I2C / USB / UART / SPI / CAN 总线',
    descEn: 'Verify oscillators, reset/boot pins, and key communication buses',
  },
};

function verdictBadgeStyle(verdict: BringupVerdict): { cls: string; labelZh: string; labelEn: string } {
  if (verdict === 'PASS') {
    return {
      cls: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]',
      labelZh: 'PASS',
      labelEn: 'PASS',
    };
  }
  if (verdict === 'FAIL') {
    return {
      cls: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
      labelZh: 'FAIL',
      labelEn: 'FAIL',
    };
  }
  if (verdict === 'MANUAL') {
    return {
      cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]',
      labelZh: 'MANUAL',
      labelEn: 'MANUAL',
    };
  }
  return {
    cls: 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-tertiary)]',
    labelZh: '待测',
    labelEn: 'PENDING',
  };
}

function loadStoredMeasurements(storageKey: string): Record<string, BringupMeasurement> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, BringupMeasurement>) : {};
  } catch {
    return {};
  }
}

function saveStoredMeasurements(storageKey: string, value: Record<string, BringupMeasurement>): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Graceful degradation when localStorage is unavailable
  }
}

function formatPadCoords(pad: RankedProbePad): string {
  if (pad.coordinateStatus !== 'EXACT' || pad.xMm === null || pad.yMm === null) {
    return '坐标 UNKNOWN';
  }
  return `${pad.layerLabel} · (${pad.xMm}, ${pad.yMm} mm)`;
}

export function BringupPlanView({
  locale,
  projectPath,
  scan,
  scanning,
  powerOnModel,
  activePolicy,
  onLocateInEda,
  onJumpToFinding,
  onStartScan,
  onImportProject,
  onNotify,
}: Props) {
  const display = (value?: string) => locale === 'en' && value ? englishBringupText(value) : value;
  const t = useCallback((zh: string, en: string) => (locale === 'zh' ? zh : en), [locale]);

  const plan = useMemo(() => {
    if (!scan?.snapshot) return null;
    const projectName =
      scan.snapshot.projectName ||
      scan.snapshot.boardName ||
      projectPath.split(/[/\\]/).filter(Boolean).pop() ||
      'OhmWatch-Project';
    return buildBringupPlan({
      snapshot: scan.snapshot,
      findings: scan.findings,
      derivedRails: scan.coverage?.derivedRails,
      powerOnModel,
      policy: activePolicy,
      projectName,
      sourceHash: scan.sourceHash,
    });
  }, [scan, projectPath, powerOnModel, activePolicy]);

  const storageKey = useMemo(() => {
    const boardKey = normalizeBoardKey(scan?.projectId || plan?.projectName || 'board', projectPath || '');
    const hashPart = (scan?.sourceHash || 'nohash').slice(0, 12);
    return `ohmwatch_bringup_v1:${boardKey}:${hashPart}`;
  }, [scan?.projectId, projectPath, plan?.projectName, scan?.sourceHash]);

  const [selectedBoardId, setSelectedBoardId] = useState<string>('');
  const [activeStage, setActiveStage] = useState<BringupStageId>(0);
  const [measurements, setMeasurements] = useState<Record<string, BringupMeasurement>>({});
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({});
  const [expandedAltPads, setExpandedAltPads] = useState<Record<string, boolean>>({});
  const [expandedFaults, setExpandedFaults] = useState<Record<string, boolean>>({});
  const [exportMsg, setExportMsg] = useState<string>('');

  // Load saved measurements whenever project/scan changes
  useEffect(() => {
    const loaded = loadStoredMeasurements(storageKey);
    setMeasurements(loaded);
    const drafts: Record<string, string> = {};
    for (const [id, m] of Object.entries(loaded)) {
      if (typeof m.measuredValue === 'number' && Number.isFinite(m.measuredValue)) {
        drafts[id] = String(m.measuredValue);
      }
    }
    setNumericDrafts(drafts);
    setExpandedAltPads({});
    setExpandedFaults({});
    setExportMsg('');
  }, [storageKey]);

  // Sync selectedBoardId with current plan
  useEffect(() => {
    if (!plan || plan.boards.length === 0) {
      setSelectedBoardId('');
      return;
    }
    setSelectedBoardId((prev) =>
      plan.boards.some((b) => b.boardId === prev) ? prev : plan.boards[0].boardId,
    );
  }, [plan]);

  const activeBoard: BoardBringupPlan | null = useMemo(() => {
    if (!plan || plan.boards.length === 0) return null;
    return plan.boards.find((b) => b.boardId === selectedBoardId) ?? plan.boards[0];
  }, [plan, selectedBoardId]);

  const updateMeasurement = useCallback(
    (itemId: string, updater: (prev: BringupMeasurement) => BringupMeasurement) => {
      setMeasurements((prev) => {
        const nextItem = updater(prev[itemId] ?? {});
        const next: Record<string, BringupMeasurement> = {
          ...prev,
          [itemId]: { ...nextItem, updatedAt: new Date().toISOString() },
        };
        saveStoredMeasurements(storageKey, next);
        return next;
      });
    },
    [storageKey],
  );

  const handleNumericChange = useCallback(
    (itemId: string, raw: string) => {
      setNumericDrafts((prev) => ({ ...prev, [itemId]: raw }));
      const trimmed = raw.trim();
      if (!trimmed) {
        updateMeasurement(itemId, (prev) => ({ ...prev, measuredValue: null }));
        return;
      }
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        updateMeasurement(itemId, (prev) => ({
          ...prev,
          measuredValue: parsed,
          manualStatus: undefined,
        }));
      }
    },
    [updateMeasurement],
  );

  const handleClearMeasurements = useCallback(() => {
    setMeasurements({});
    setNumericDrafts({});
    setExpandedFaults({});
    saveStoredMeasurements(storageKey, {});
    const msg = t('已清空本工程点测实测记录', 'Cleared bring-up measurements');
    setExportMsg(msg);
    onNotify?.(msg);
  }, [storageKey, t, onNotify]);

  const handleExport = useCallback(
    async (format: 'md' | 'json') => {
      if (!plan || !activeBoard) return;
      const safeName = (plan.projectName || 'ohmwatch-board')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'ohmwatch-board';
      const boardSuffix = plan.multiBoard ? `_${activeBoard.boardId.replace(/[^a-zA-Z0-9._-]+/g, '_')}` : '';
      const opts = {
        boardId: plan.multiBoard ? activeBoard.boardId : undefined,
        exportedAt: new Date().toISOString(),
      };
      const content =
        format === 'md'
          ? renderBringupMarkdown(plan, measurements, opts)
          : serializeBringupJson(plan, measurements, opts);
      const suggestedName = `${safeName}${boardSuffix}_bringup_plan.${format}`;
      const mimeType =
        format === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8';
      const res = await saveTextDocument(content, suggestedName, format, mimeType);
      if (res.cancelled) return;
      const msg = res.ok
        ? t(`已导出点测工单 (${suggestedName})`, `Exported bring-up plan (${suggestedName})`)
        : res.error || t('导出失败', 'Export failed');
      setExportMsg(msg);
      onNotify?.(msg);
    },
    [plan, activeBoard, measurements, t, onNotify],
  );

  const findScanFinding = useCallback(
    (findingKey: string, ruleId: string, designators: string[], boardId?: string): Finding | null => {
      if (!scan) return null;
      return (
        scan.findings.find((f) => f.findingKey && f.findingKey === findingKey) ??
        scan.findings.find(
          (f) =>
            f.ruleId === ruleId &&
            (!boardId || !f.boardId || f.boardId === boardId) &&
            (designators.length === 0 || f.designators.some((d) => designators.includes(d))),
        ) ??
        scan.findings.find((f) => f.ruleId === ruleId) ??
        null
      );
    },
    [scan],
  );

  const progress = useMemo(
    () => (activeBoard ? summarizeBringupProgress(activeBoard, measurements) : null),
    [activeBoard, measurements],
  );

  const stageItems = useMemo(
    () => (activeBoard ? activeBoard.items.filter((i) => i.stage === activeStage) : []),
    [activeBoard, activeStage],
  );

  // Empty / not-yet-scanned view
  if (!scan || !plan || !activeBoard) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center bg-[var(--bg-main)] p-8 text-center">
        <div className="max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-sm">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent)]">
            <ClipboardCheck className="h-5 w-5" />
          </div>
          <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
            {t('回板防冒烟 3 阶段上电点测工单', '3-Stage Anti-Smoke Bring-up Plan')}
          </h2>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            {t(
              '先完成工程静态扫描，即可按「断电测短路 → 限流拓扑测轨压 → 晶振/复位/接口核对」自动生成离线点测清单，推荐测试点焊盘并支持原地录入判态与 FAIL 故障树反查。',
              'Scan a board first to generate the deterministic 3-stage bring-up checklist with pad recommendations, in-place PASS/FAIL/MANUAL evaluation, and offline fault-tree lookup.',
            )}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            {projectPath.trim() ? (
              <button
                type="button"
                disabled={scanning}
                onClick={onStartScan}
                className="rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-60"
              >
                {scanning ? t('正在扫描...', 'Scanning...') : t('开始扫描并生成工单', 'Scan & Build Plan')}
              </button>
            ) : (
              <button
                type="button"
                onClick={onImportProject}
                className="rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                {t('打开工程文件', 'Open Project')}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-main)]">
      {/* Top Header Bar */}
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <ClipboardCheck className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                {t('回板防冒烟 3 阶段上电点测工单', '3-Stage Anti-Smoke Bring-up Checklist')}
              </h2>
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                {activeBoard.boardName}
              </span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] font-medium ${
                  activeBoard.coordinateStatus === 'EXACT'
                    ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]'
                    : 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]'
                }`}
              >
                {activeBoard.coordinateStatus === 'EXACT'
                  ? t('PCB 焊盘坐标精确', 'Exact PCB Pads')
                  : t('焊盘坐标 UNKNOWN', 'Pad Coords UNKNOWN')}
              </span>
              {activeBoard.topologySource !== 'none' && (
                <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {activeBoard.topologySource === 'power_on_model'
                    ? t('电源树拓扑序', 'Power-Tree Order')
                    : t('离线重建拓扑序', 'Offline Topology Order')}
                </span>
              )}
            </div>
            {exportMsg && (
              <div className="mt-1 text-[11px] text-[var(--accent)]">{exportMsg}</div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleExport('md')}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--surface-hover)]"
            >
              <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
              {t('导出 Markdown', 'Export MD')}
            </button>
            <button
              type="button"
              onClick={() => void handleExport('json')}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--surface-hover)]"
            >
              <FileJson className="h-3.5 w-3.5 text-[var(--accent)]" />
              {t('导出 JSON', 'Export JSON')}
            </button>
            <button
              type="button"
              onClick={handleClearMeasurements}
              title={t('清空当前工程实测记录', 'Clear recorded measurements')}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--danger-border)] hover:text-[var(--danger)]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('清空', 'Reset')}
            </button>
          </div>
        </div>

        {/* Multi-board strict isolation switcher (hidden on single-board) */}
        {plan.multiBoard && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t(`多板隔离切换 (${plan.boards.length} 块子板)：`, `Isolated Boards (${plan.boards.length}):`)}
            </span>
            {plan.boards.map((b) => {
              const active = b.boardId === activeBoard.boardId;
              return (
                <button
                  key={b.boardId}
                  type="button"
                  onClick={() => setSelectedBoardId(b.boardId)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {b.boardName} ({b.rails.length} {t('轨', 'rails')})
                </button>
              );
            })}
          </div>
        )}

        {/* Progress Overview + Stage Tabs */}
        {progress && activeBoard.status !== 'UNKNOWN' && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {([0, 1, 2] as const).map((sid) => {
                const meta = STAGE_META[sid];
                const st = progress.byStage[sid];
                const isActive = activeStage === sid;
                return (
                  <button
                    key={sid}
                    type="button"
                    onClick={() => setActiveStage(sid)}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-left transition-colors ${
                      isActive
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="font-mono text-[11px] font-bold text-[var(--accent)]">
                      {meta.code}
                    </span>
                    <span className="text-[12px] font-medium">
                      {locale === 'zh' ? meta.labelZh : meta.labelEn}
                    </span>
                    <span className="rounded bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {st.pass}/{st.total}
                    </span>
                    {st.fail > 0 && (
                      <span className="rounded bg-[var(--danger)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                        {st.fail} FAIL
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[11.5px] font-mono">
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-1 text-[var(--text-secondary)]">
                {t('总计', 'Total')} <strong className="text-[var(--text-primary)]">{progress.total}</strong>
              </span>
              <span className="rounded border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2 py-1 text-[var(--ok)]">
                PASS <strong>{progress.pass}</strong>
              </span>
              <span className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1 text-[var(--danger)]">
                FAIL <strong>{progress.fail}</strong>
              </span>
              <span className="rounded border border-[var(--warn-border)] bg-[var(--warn-soft)] px-2 py-1 text-[var(--warn)]">
                MANUAL <strong>{progress.manual}</strong>
              </span>
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-1 text-[var(--text-tertiary)]">
                {t('未测', 'Pending')} <strong>{progress.pending}</strong>
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Scrollable Main Content */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto max-w-5xl space-y-3">
          {/* Coverage / Topology Warnings */}
          {(activeBoard.coverageWarnings.length > 0 || activeBoard.topologyWarnings.length > 0) && (
            <div className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3.5 py-2.5 text-[12px] text-[var(--text-primary)]">
              <div className="flex items-start gap-2">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warn)]" />
                <div className="space-y-1">
                  {activeBoard.coverageWarnings.map((w, idx) => (
                    <div key={`cw-${idx}`}>{display(w)}</div>
                  ))}
                  {activeBoard.topologyWarnings.map((w, idx) => (
                    <div key={`tw-${idx}`}>{display(w)}</div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* UNKNOWN Board State (e.g. Gerber-only) */}
          {activeBoard.status === 'UNKNOWN' ? (
            <div className="rounded-xl border border-[var(--unknown-border)] bg-[var(--bg-panel)] p-6 text-center">
              <HelpCircle className="mx-auto mb-2 h-8 w-8 text-[var(--unknown)]" />
              <div className="font-mono text-[13px] font-semibold text-[var(--unknown)]">
                UNKNOWN · {t('无法生成电气点测工单', 'Electrical Bring-up Unavailable')}
              </div>
              <p className="mt-1.5 text-[12px] text-[var(--text-secondary)]">
                {display(activeBoard.statusReason)}
              </p>
            </div>
          ) : (
            <>
              {/* Stage Context Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                  <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  <strong className="text-[var(--text-primary)]">
                    {STAGE_META[activeStage].code} ·{' '}
                    {locale === 'zh' ? STAGE_META[activeStage].labelZh : STAGE_META[activeStage].labelEn}
                  </strong>
                  <span>—</span>
                  <span>{locale === 'zh' ? STAGE_META[activeStage].descZh : STAGE_META[activeStage].descEn}</span>
                </div>
                <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                  {stageItems.length} {t('项测点', 'checks')}
                </span>
              </div>

              {stageItems.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-panel)] p-8 text-center text-[12.5px] text-[var(--text-secondary)]">
                  {activeStage === 2
                    ? t(
                        '当前板卡未检出独立的晶振、复位或标准通信总线（I2C/USB/UART/SPI/CAN）网络。',
                        'No crystal, reset, or standard bus nets detected on this board.',
                      )
                    : t('当前阶段无可执行点测项。', 'No check items in this stage.')}
                </div>
              ) : (
                stageItems.map((item) => (
                  <BringupItemCard
                    key={item.id}
                    item={item}
                    board={activeBoard}
                    locale={locale}
                    measurement={measurements[item.id]}
                    numericDraft={numericDrafts[item.id] ?? ''}
                    altPadsExpanded={Boolean(expandedAltPads[item.id])}
                    faultForceExpanded={expandedFaults[item.id]}
                    onToggleAltPads={() =>
                      setExpandedAltPads((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                    }
                    onToggleFault={(nextOpen) =>
                      setExpandedFaults((prev) => ({ ...prev, [item.id]: nextOpen }))
                    }
                    onNumericChange={(raw) => handleNumericChange(item.id, raw)}
                    onToggleBeep={(beep) =>
                      updateMeasurement(item.id, (prev) => ({ ...prev, continuityBeep: beep }))
                    }
                    onSelectManual={(verdict) =>
                      updateMeasurement(item.id, (prev) => ({
                        ...prev,
                        manualStatus: prev.manualStatus === verdict ? undefined : verdict,
                      }))
                    }
                    onNoteChange={(note) =>
                      updateMeasurement(item.id, (prev) => ({ ...prev, note }))
                    }
                    onLocateInEda={onLocateInEda}
                    onJumpFindingRef={(findingKey, ruleId, designators) => {
                      const matched = findScanFinding(findingKey, ruleId, designators, activeBoard.boardId);
                      if (matched) onJumpToFinding(matched);
                    }}
                  />
                ))
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

interface CardProps {
  item: BringupCheckItem;
  board: BoardBringupPlan;
  locale: UiLocale;
  measurement?: BringupMeasurement;
  numericDraft: string;
  altPadsExpanded: boolean;
  faultForceExpanded?: boolean;
  onToggleAltPads: () => void;
  onToggleFault: (open: boolean) => void;
  onNumericChange: (raw: string) => void;
  onToggleBeep: (beep: boolean) => void;
  onSelectManual: (verdict: 'PASS' | 'FAIL' | 'MANUAL') => void;
  onNoteChange: (note: string) => void;
  onLocateInEda: (designator: string) => void;
  onJumpFindingRef: (findingKey: string, ruleId: string, designators: string[]) => void;
}

function BringupItemCard({
  item,
  board,
  locale,
  measurement,
  numericDraft,
  altPadsExpanded,
  faultForceExpanded,
  onToggleAltPads,
  onToggleFault,
  onNumericChange,
  onToggleBeep,
  onSelectManual,
  onNoteChange,
  onLocateInEda,
  onJumpFindingRef,
}: CardProps) {
  const display = (value: string) => locale === 'en' ? englishBringupText(value) : value;
  const t = (zh: string, en: string) => (locale === 'zh' ? zh : en);
  const evaluation = useMemo(
    () => evaluateBringupMeasurement(item, measurement),
    [item, measurement],
  );
  const isFail = evaluation.verdict === 'FAIL';
  const showFaultPanel = faultForceExpanded !== undefined ? faultForceExpanded : isFail;

  const faultTree = useMemo(
    () => (showFaultPanel ? lookupBringupFaultTree(board, item, measurement) : null),
    [showFaultPanel, board, item, measurement],
  );

  const badge = verdictBadgeStyle(evaluation.verdict);
  const supportsNumericInput = item.thresholds.unit !== 'check';

  return (
    <article
      className={`rounded-xl border bg-[var(--bg-panel)] transition-colors ${
        isFail
          ? 'border-[var(--danger-border)]'
          : evaluation.verdict === 'PASS'
            ? 'border-[var(--ok-border)]'
            : evaluation.verdict === 'MANUAL'
              ? 'border-[var(--warn-border)]'
              : 'border-[var(--border-subtle)]'
      }`}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded bg-[var(--bg-panel)] px-1 font-mono text-[11px] font-bold text-[var(--text-secondary)]">
            {item.order}
          </span>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{display(item.title)}</h3>
          {item.net && (
            <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent)]">
              {item.net}
            </span>
          )}
          {item.isLowResistanceCoreRail && (
            <span className="inline-flex items-center gap-1 rounded border border-[var(--warn-border)] bg-[var(--warn-soft)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--warn)]">
              <AlertTriangle className="h-3 w-3" />
              {t('<=1.2V 低阻核轨', '<=1.2V Low-R Core')}
            </span>
          )}
          {item.relatedRuleIds.length > 0 && (
            <span className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--danger)]">
              {item.relatedRuleIds.length} {t('项关联告警', 'alerts')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-bold ${badge.cls}`}>
            {locale === 'zh' ? badge.labelZh : badge.labelEn}
          </span>
          <button
            type="button"
            onClick={() => onToggleFault(!showFaultPanel)}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
          >
            <Wrench className="h-3 w-3" />
            {showFaultPanel ? t('收起排查树', 'Hide Fault Tree') : t('故障树', 'Fault Tree')}
          </button>
        </div>
      </div>

      <div className="space-y-2.5 px-3.5 py-3 text-[12px]">
        {item.subtitle && <div className="text-[var(--text-secondary)]">{display(item.subtitle)}</div>}

        {/* Low-resistance core rail anti-false-positive warning banner */}
        {item.lowResistanceWarning && (
          <div className="flex items-start gap-2 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-[11.5px] text-[var(--text-primary)]">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warn)]" />
            <div>{display(item.lowResistanceWarning)}</div>
          </div>
        )}

        {/* Current-limit advice & cautions */}
        {item.currentLimitAdvice && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <strong className="text-[var(--text-primary)]">{t('上电建议：', 'Bring-up Advice: ')}</strong>
            {display(item.currentLimitAdvice)}
          </div>
        )}
        {item.cautionNotes.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-[var(--text-secondary)]">
            {item.cautionNotes.map((c, idx) => (
              <li key={idx}>{display(c)}</li>
            ))}
          </ul>
        )}

        {/* Recommended Probe Pad Box */}
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <MapPin className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="font-medium text-[var(--text-primary)]">{t('推荐测点：', 'Probe Pad: ')}</span>
              {item.bestPad ? (
                <>
                  <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                    {item.bestPad.designator}.{item.bestPad.pinNumber || '?'}
                  </span>
                  <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                    {display(item.bestPad.categoryLabel)}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] ${
                      item.bestPad.coordinateStatus === 'EXACT'
                        ? 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)]'
                        : 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]'
                    }`}
                  >
                    {display(formatPadCoords(item.bestPad))}
                  </span>
                  {item.bestPad.probeWarning === 'FINE_PITCH_AVOID' && (
                    <span className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger)]">
                      {t('密脚避让兜底', 'Fine-Pitch Caution')}
                    </span>
                  )}
                  {item.bestPad.probeWarning === 'TIGHT_SPACING' && (
                    <span className="rounded border border-[var(--warn-border)] bg-[var(--warn-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warn)]">
                      {t('焊盘间距紧凑', 'Tight Spacing')}
                    </span>
                  )}
                </>
              ) : (
                <span className="font-mono text-[11px] text-[var(--unknown)]">
                  {item.kind === 'visual_check'
                    ? t('整板目检（无单一测点）', 'Board-level visual check')
                    : 'UNKNOWN'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {item.bestPad && (
                <button
                  type="button"
                  onClick={() => onLocateInEda(item.bestPad!.designator)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] text-[var(--accent)] hover:border-[var(--accent-border)]"
                >
                  <Crosshair className="h-3 w-3" />
                  {t('EDA 定位', 'Locate')}
                </button>
              )}
              {item.recommendedPads.length > 1 && (
                <button
                  type="button"
                  onClick={onToggleAltPads}
                  className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {altPadsExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  {t(`备选 (${item.recommendedPads.length - 1})`, `Alt (${item.recommendedPads.length - 1})`)}
                </button>
              )}
            </div>
          </div>

          {item.bestPad && (
            <div className="mt-1 text-[11px] text-[var(--text-secondary)]">{display(item.bestPad.reason)}</div>
          )}

          {altPadsExpanded && item.recommendedPads.length > 1 && (
            <div className="mt-2 space-y-1 border-t border-[var(--border-subtle)] pt-2">
              {item.recommendedPads.slice(1).map((pad, idx) => (
                <div
                  key={`${pad.designator}-${pad.pinNumber}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      {pad.designator}.{pad.pinNumber || '?'}
                    </span>
                    <span className="rounded bg-[var(--bg-panel)] px-1 py-0.5 text-[10px]">
                      {display(pad.categoryLabel)}
                    </span>
                    <span className="font-mono">{display(formatPadCoords(pad))}</span>
                    <span>— {display(pad.reason)}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onLocateInEda(pad.designator)}
                    className="text-[10.5px] text-[var(--accent)] hover:underline"
                  >
                    {t('定位', 'Locate')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Target Criteria & In-Place Measurement Input */}
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
            <div>
              <span className="font-medium text-[var(--text-secondary)]">{t('目标判据：', 'Criteria: ')}</span>
              <span className="text-[var(--text-primary)]">{display(item.targetSummary)}</span>
            </div>
            {item.thresholds.toleranceBasis && (
              <span className="text-[10.5px] text-[var(--text-tertiary)]">
                {display(item.thresholds.toleranceBasis)}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {supportsNumericInput && (
              <div className="inline-flex items-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-main)] px-2 py-1">
                <input
                  type="number"
                  step="any"
                  value={numericDraft}
                  onChange={(e) => onNumericChange(e.target.value)}
                  aria-label={`${display(item.title)} ${t('实测值', 'reading')} (${item.thresholds.unit})`}
                  placeholder={
                    item.thresholds.unit === 'Ω'
                      ? t('实测阻值 (Ω)', 'Measured Ω')
                      : item.thresholds.unit === 'V'
                        ? t('实测电压 (V)', 'Measured V')
                        : t('实测频率 (MHz)', 'Measured MHz')
                  }
                  className="w-28 bg-transparent font-mono text-[12px] text-[var(--text-primary)] outline-none"
                />
                <span className="ml-1 font-mono text-[11px] text-[var(--text-tertiary)]">
                  {item.thresholds.unit}
                </span>
              </div>
            )}

            {item.kind === 'rail_short_check' && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] select-none">
                <input
                  type="checkbox"
                  checked={Boolean(measurement?.continuityBeep)}
                  onChange={(e) => onToggleBeep(e.target.checked)}
                />
                <span>{t('蜂鸣档导通响', 'Beeper Short')}</span>
              </label>
            )}

            <div className="inline-flex items-center gap-1">
              {item.targetStatus !== 'UNSPECIFIED' || item.kind === 'visual_check' || item.thresholds.unit === 'check' ? (
                <button
                  type="button"
                  onClick={() => onSelectManual('PASS')}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                    measurement?.manualStatus === 'PASS'
                      ? 'border-[var(--ok)] bg-[var(--ok)] text-white'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--ok-border)] hover:text-[var(--ok)]'
                  }`}
                >
                  <CheckCircle2 className="h-3 w-3" />
                  PASS
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => onSelectManual('MANUAL')}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                  measurement?.manualStatus === 'MANUAL'
                    ? 'border-[var(--warn)] bg-[var(--warn)] text-white'
                    : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--warn-border)] hover:text-[var(--warn)]'
                }`}
              >
                <HelpCircle className="h-3 w-3" />
                MANUAL
              </button>
              <button
                type="button"
                onClick={() => onSelectManual('FAIL')}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                  measurement?.manualStatus === 'FAIL'
                    ? 'border-[var(--danger)] bg-[var(--danger)] text-white'
                    : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--danger-border)] hover:text-[var(--danger)]'
                }`}
              >
                <XCircle className="h-3 w-3" />
                FAIL
              </button>
            </div>

            <input
              type="text"
              value={measurement?.note ?? ''}
              onChange={(e) => onNoteChange(e.target.value)}
              placeholder={t('实测备注（如电流读数、温升、波形现象）...', 'Observation note...')}
              className="min-w-[180px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-main)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span
              className={
                evaluation.verdict === 'FAIL'
                  ? 'font-medium text-[var(--danger)]'
                  : evaluation.verdict === 'PASS'
                    ? 'text-[var(--ok)]'
                    : evaluation.verdict === 'MANUAL'
                      ? 'text-[var(--warn)]'
                      : 'text-[var(--text-tertiary)]'
              }
            >
              {display(evaluation.reason)}
            </span>
            {evaluation.formattedReading !== '—' && (
              <span className="font-mono text-[var(--text-secondary)]">
                {t('记录值：', 'Recorded: ')}
                {evaluation.formattedReading}
              </span>
            )}
          </div>
        </div>

        {/* Offline Fault Tree Reverse-Lookup Card */}
        {showFaultPanel && faultTree && (
          <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--danger)]">
                <Wrench className="h-3.5 w-3.5" />
                <span>{display(faultTree.headline)}</span>
              </div>
              <span className="rounded border border-[var(--danger-border)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--danger)]">
                {faultTree.faultMode}
              </span>
            </div>

            {/* Linked Deterministic Findings */}
            {faultTree.relatedFindings.length > 0 && (
              <div className="mt-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                  {t(
                    `关联静态审查告警 (${faultTree.relatedFindings.length})：`,
                    `Linked Static Findings (${faultTree.relatedFindings.length}):`,
                  )}
                </div>
                {faultTree.relatedFindings.map((rf) => (
                  <div
                    key={rf.findingKey}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-[var(--danger-soft)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--danger)]">
                          {rf.ruleId}
                        </span>
                        <span className="font-medium text-[var(--text-primary)]">{rf.title}</span>
                      </div>
                      {rf.evidence && (
                        <div className="text-[11px] text-[var(--text-secondary)]">{rf.evidence}</div>
                      )}
                      {rf.suggestion && (
                        <div className="text-[11px] text-[var(--ok)]">
                          {t('建议：', 'Fix: ')}
                          {rf.suggestion}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onJumpFindingRef(rf.findingKey, rf.ruleId, rf.designators)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {t('跳转告警', 'Open Finding')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Ranked Offline Troubleshooting Steps */}
            <div className="mt-2.5 space-y-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                {t('分步骤离线排查清单：', 'Offline Troubleshooting Steps:')}
              </div>
              {faultTree.steps.map((st) => (
                <div
                  key={st.step}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-2"
                >
                  <div className="font-medium text-[var(--text-primary)]">
                    {st.step}. {display(st.title)}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{display(st.action)}</div>
                  {st.involvedDesignators.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      {st.involvedDesignators.map((des) => (
                        <button
                          key={des}
                          type="button"
                          onClick={() => onLocateInEda(des)}
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          <Crosshair className="h-2.5 w-2.5" />
                          {des}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
