import { localizeFindingDisplay } from '../../lib/i18n.tsx';
import { useContext } from 'react';
import { PlainMode } from '../PlainAdvice.tsx';
import { plainTerm } from '../../lib/plainLanguage.ts';
import { scanRequest, scanConflict } from '../../lib/scanRequest.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Crosshair,
  ExternalLink,
  Flame,
  Info,
  Layers,
  MapPin,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sun,
  Moon,
  Thermometer,
  Zap,
  SlidersHorizontal,
} from 'lucide-react';
import { apiUrl } from '../../lib/api.ts';
import { openExternalUrl } from '../../lib/desktopActions.ts';
import type { UiLocale } from '../../lib/i18n.tsx';
import type {
  Finding,
  PowerOnPhaseIndex,
  PowerOnSimulationModel,
  ScanRecord,
} from '../../types/workbench.ts';
import { applyLocalThermalWhatIf, tempToIronbowHex } from './powerOnThermalMath.ts';
import { powerEdgeLabel, PowerTreeCanvas, type PowerOnSelection } from './PowerTreeCanvas.tsx';
import { PcbThermalCanvas } from './PcbThermalCanvas.tsx';

import { PdnLab } from './PdnLab.tsx';

const eventNotes: Record<string, string> = {
  '上电瞬间形成低阻死短路路径，电流急剧飙升并可能瞬间烧毁走线或器件。': 'A low-resistance short at startup may damage traces or components.',
  '二极管反接导致上电即正向导通，将电源轨直接钳位对地短路。': 'A reversed diode may conduct at startup and short the supply to ground.',
  '电容额定耐压低于或接近母线电压，上电浪涌下存在介质击穿/漏电风险。': 'The capacitor rating is near or below the rail voltage. Startup surges may cause breakdown or leakage.',
  '稳压或输入轨电压越过芯片工作范围或极限耐压，存在击穿或欠压无法启动风险。': 'The rail exceeds operating limits. Check for breakdown or undervoltage at startup.',
  '该 USB-C 端口 CC 端接异常，按未握手建模': 'USB-C CC termination issue. The model assumes no handshake.',
  '未标注数值且无稳压器推导来源': 'No voltage specified or inferred from a regulator.',
  "启动配置脚、总线或关键无源件悬空/缺上拉，导致上电状态不确定或通信失败。": "Floating pins or missing pull-ups may prevent startup or communication.",
  "高低压芯片 IO 直连，高电平通过低压芯片内部 ESD 钳位二极管产生倒灌电流。": "Direct connections between voltage domains can cause backfeed via input protection diodes. Verify pin tolerance and supply sequencing.",
  "LED 支路缺乏串联限流电阻，导通后电流仅受内阻限制，极易烧毁 LED 或驱动 IO。": "Without series current limiting, the LED or driver may be damaged.",
  "稳压建立阶段退耦不足或工作点越界，易引发电压跌落、自激振荡或异常重启。": "Insufficient decoupling or operation outside limits can cause voltage droop, oscillation or unexpected resets."
};

function powerNote(text: string, locale: UiLocale) {
  if (locale === 'zh') return text;
  return eventNotes[text] ?? text
    .replace('手动注入测试电压', 'Manual test voltage')
    .replace(' 输入供电至 ', ' supplies ')
    .replace(/ 经防反\/隔离器件 (.+) 输入$/, ' feeds protection or isolation device $1')
    .replace(' 导通至下游母线 ', ' conducts to downstream rail ')
    .replace(' 为稳压/电源器件 ', ' supplies regulator or power device ')
    .replace(' 输入供电', '')
    .replace(' 建立受控电源轨 ', ' regulates ')
    .replace(/^(.+) 为 (.+) 供电$/, '$1 powers $2');
}

type ViewMode = 'topology' | 'split' | 'pcb' | 'pdn';

interface Props {
  locale: UiLocale;
  projectPath: string;
  scan: ScanRecord | null;
  scanning: boolean;
  powerOnModel: PowerOnSimulationModel | null;
  onUpdatePowerOnModel: (next: PowerOnSimulationModel) => void;
  onLocateInEda: (designator: string) => void;
  onJumpToFinding: (finding: Finding) => void;
  onAskAi: (prompt: string) => void;
  onStartScan: () => void;
  onImportProject: () => void;
}

export function PowerOnLabView({
  locale,
  projectPath,
  scan,
  scanning,
  powerOnModel,
  onUpdatePowerOnModel,
  onLocateInEda,
  onJumpToFinding,
  onAskAi,
  onStartScan,
  onImportProject,
}: Props) {
  const plain = useContext(PlainMode);
  const t = (zh: string, en: string) => (locale === 'zh' ? zh : en);

  const [activePhase, setActivePhase] = useState<PowerOnPhaseIndex>(3);
  const [playing, setPlaying] = useState(false);
  const [blueprintMode, setBlueprintMode] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>('topology');
  const [selection, setSelection] = useState<PowerOnSelection>(null);
  const [rightTab, setRightTab] = useState<'events' | 'probe'>('events');
  const [ambientTempC, setAmbientTempC] = useState(25);
  const [loadScale, setLoadScale] = useState(1);
  const [simError, setSimError] = useState('');
  const [simLoading, setSimLoading] = useState(false);
  const [unknownPopoverOpen, setUnknownPopoverOpen] = useState(false);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, string>>({});
  const [manualPowerDraft, setManualPowerDraft] = useState('');
  const playTimerRef = useRef<number | null>(null);
  const lastProjectRef = useRef<string>('');

  // Auto-pick best view mode whenever a new board loads
  useEffect(() => {
    if (!powerOnModel) return;
    if (lastProjectRef.current !== projectPath) {
      lastProjectRef.current = projectPath;
      setViewMode(powerOnModel.boardSummary.hasPcbGeometry ? 'split' : 'topology');
      setAmbientTempC(powerOnModel.conditions.ambientTempC);
      setLoadScale(powerOnModel.conditions.loadScale);
      setSelection(null);
      setActivePhase(powerOnModel.events.length > 0 ? 3 : 3);
      setDraftOverrides({});
    }
  }, [powerOnModel, projectPath]);

  // Switch right rail to Probe automatically when selecting a node/rail/edge
  useEffect(() => {
    if (selection && selection.kind !== 'event') {
      setRightTab('probe');
    }
  }, [selection]);

  // Play animation timer (0 -> 1 -> 2 -> 3)
  useEffect(() => {
    if (!playing) {
      if (playTimerRef.current !== null) {
        window.clearInterval(playTimerRef.current);
        playTimerRef.current = null;
      }
      return;
    }
    playTimerRef.current = window.setInterval(() => {
      setActivePhase((prev) => {
        if (prev >= 3) {
          setPlaying(false);
          return 3;
        }
        return (prev + 1) as PowerOnPhaseIndex;
      });
    }, 950);
    return () => {
      if (playTimerRef.current !== null) {
        window.clearInterval(playTimerRef.current);
        playTimerRef.current = null;
      }
    };
  }, [playing]);

  const handleTogglePlay = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    setActivePhase(0);
    setPlaying(true);
  }, [playing]);

  // 60fps local What-If thermal recalculation
  const displayModel = useMemo(() => {
    if (!powerOnModel) return null;
    return applyLocalThermalWhatIf(powerOnModel, ambientTempC, loadScale);
  }, [powerOnModel, ambientTempC, loadScale]);

  const requestEpoch = useRef(0);
  const requestController = useRef<AbortController | null>(null);
  useEffect(() => {
    setSimLoading(false);
    setSimError('');
    return () => {
      requestEpoch.current++;
      requestController.current?.abort();
    };
  }, [projectPath, scan?.scanId]);

  const runServerSimulate = useCallback(
    async (overrides: {
      railVoltageOverrides?: Record<string, number>;
      forceVbusSupply?: boolean;
      ambientTempC?: number;
      loadScale?: number;
      componentPowerOverridesW?: Record<string, { powerW: number; rThetaJaCPerW?: number }>;
    }) => {
      if (!projectPath.trim()) return;
      const epoch = ++requestEpoch.current;
      requestController.current?.abort();
      const controller = requestController.current = new AbortController();
      setSimLoading(true);
      setSimError('');
      try {
        const resp = await fetch(apiUrl('/api/power-on/simulate'), {
          signal: controller.signal, method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...scanRequest(projectPath, scan),
            ambientTempC: overrides.ambientTempC ?? ambientTempC,
            loadScale: overrides.loadScale ?? loadScale,
            railVoltageOverrides:
              overrides.railVoltageOverrides ?? powerOnModel?.conditions.railVoltageOverrides ?? {},
            forceVbusSupply: overrides.forceVbusSupply ?? powerOnModel?.conditions.forceVbusSupply ?? false,
            componentPowerOverridesW:
              overrides.componentPowerOverridesW ?? powerOnModel?.conditions.componentPowerOverridesW ?? {},
          }),
        });
        const data = (await resp.json()) as { powerOnModel?: PowerOnSimulationModel; errorCode?: string; error?: string };
        if (epoch !== requestEpoch.current) return;
        if (!resp.ok) {
          setSimError(scanConflict(locale, resp.status, data.errorCode) || data.error || 'Simulation unavailable');
          return;
        }
        if (data.powerOnModel) {
          onUpdatePowerOnModel(data.powerOnModel);
        }
      } catch (error) {
        if (epoch !== requestEpoch.current) return;
        console.warn('Simulation unavailable', error);
      } finally {
        if (epoch === requestEpoch.current) setSimLoading(false);
      }
    },
    [projectPath, scan, locale, ambientTempC, loadScale, powerOnModel, onUpdatePowerOnModel],
  );

  const handleResetConditions = useCallback(() => {
    setAmbientTempC(25);
    setLoadScale(1);
    setDraftOverrides({});
    setUnknownPopoverOpen(false);
    if (
      powerOnModel &&
      (powerOnModel.conditions.forceVbusSupply ||
        Object.keys(powerOnModel.conditions.railVoltageOverrides).length > 0 ||
        Object.keys(powerOnModel.conditions.componentPowerOverridesW ?? {}).length > 0)
    ) {
      void runServerSimulate({
        ambientTempC: 25,
        loadScale: 1,
        forceVbusSupply: false,
        railVoltageOverrides: {},
        componentPowerOverridesW: {},
      });
    }
  }, [powerOnModel, runServerSimulate]);

  const unknownRails = useMemo(
    () => displayModel?.rails.filter((r) => r.source === 'unknown' || r.source === 'user_override') ?? [],
    [displayModel],
  );

  const selectedEntity = useMemo(() => {
    if (!displayModel || !selection) return null;
    if (selection.kind === 'node') return { kind: 'node' as const, data: displayModel.nodes.find((n) => n.id === selection.id) ?? null };
    if (selection.kind === 'rail') return { kind: 'rail' as const, data: displayModel.rails.find((r) => r.id === selection.id) ?? null };
    if (selection.kind === 'edge') return { kind: 'edge' as const, data: displayModel.edges.find((e) => e.id === selection.id) ?? null };
    if (selection.kind === 'event') return { kind: 'event' as const, data: displayModel.events.find((e) => e.id === selection.id) ?? null };
    return null;
  }, [displayModel, selection]);

  const findMatchingFinding = useCallback(
    (ruleId: string, designators?: string[]): Finding | null => {
      if (!scan) return null;
      return (
        scan.findings.find(
          (f) =>
            f.ruleId === ruleId &&
            (!designators?.length || f.designators.some((d) => designators.includes(d))),
        ) ??
        scan.findings.find((f) => f.ruleId === ruleId) ??
        null
      );
    },
    [scan],
  );

  // Empty / not-yet-scanned state
  if (scan?.snapshot?.boards?.length) {
    return <p className="p-8 text-center text-[var(--text-secondary)]">
      {t('虚拟上电需要单板网表。请单独扫描目标板，以免连接不同板上的同名网络。', 'Open a single board for power-on simulation to keep identical net names on different boards separate.')}
    </p>;
  }

  if (!displayModel) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center bg-[var(--bg-main)] p-8 text-center">
        <div className="max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-sm">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent)]">
            <Zap className="h-5 w-5" />
          </div>
          <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
            {t('虚拟上电与电气病理实验台', 'Virtual Power-On & Thermal Lab')}
          </h2>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            {t(
              '基于真实网表、原厂手册极限参数与 PCB 坐标，分 4 阶段模拟上电耐压、稳压建立、跨域倒灌与 FLIR 稳态红外热成像。',
              'Simulates 4-phase power-on breakdown, regulator ramp, ESD back-powering, and steady-state FLIR thermal blooms from your real netlist and PCB coordinates.',
            )}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            {projectPath.trim() ? (
              <button
                type="button"
                disabled={scanning}
                onClick={onStartScan}
                className="inline-flex items-center gap-1.5 rounded bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                <Zap className="h-3.5 w-3.5" />
                <span>{scanning ? t('正在扫描构建模型...', 'Scanning...') : t('立即扫描并通电预演', 'Scan & Power On')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onImportProject}
                className="inline-flex items-center gap-1.5 rounded bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                <span>{t('打开工程开始预演', 'Open Project')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const verdict = displayModel.boardSummary.overallVerdict;
  const verdictMeta =
    verdict === 'DAMAGE_RISK'
      ? { label: t('高危损毁风险', 'DAMAGE RISK'), cls: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]' }
      : verdict === 'INSTABILITY_RISK'
        ? { label: t('异常/不稳定风险', 'INSTABILITY RISK'), cls: 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]' }
        : verdict === 'INCOMPLETE_DATA'
          ? { label: t('数据不完整', 'INCOMPLETE'), cls: 'border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]' }
          : { label: t('通电基线正常', 'NOMINAL'), cls: 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]' };

  const visibleEvents = displayModel.events.filter((e) => e.phase <= activePhase);
  const isDirtyWhatIf =
    Math.abs(ambientTempC - 25) > 0.01 ||
    Math.abs(loadScale - 1) > 0.001 ||
    displayModel.conditions.forceVbusSupply ||
    Object.keys(displayModel.conditions.railVoltageOverrides).length > 0 ||
    Object.keys(displayModel.conditions.componentPowerOverridesW ?? {}).length > 0;

  return (
    <div className="@container/lab flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--bg-main)]">
      {/* Instrument controls */}
      <div className="flex min-h-9.5 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 py-1 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleTogglePlay}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent)] px-2 py-1 text-[10.5px] font-semibold text-white hover:bg-[var(--accent-hover)]"
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            <span>{playing ? t('暂停', 'Pause') : t('预演', 'Play')}</span>
          </button>

          {/* 4-Phase Timeline Scrubber */}
          <div className="flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-main)] p-0.5">
            {displayModel.phases.map((p) => {
              const active = activePhase === p.index;
              const dotCls =
                p.status === 'FAIL'
                  ? 'bg-[#FF4D4F]'
                  : p.status === 'WARN'
                    ? 'bg-[#FA8C16]'
                    : p.status === 'UNKNOWN'
                      ? 'bg-slate-400'
                      : 'bg-[#10B981]';
              const shortTs = ['0ms', '1ms', '10ms', '10s'][p.index] ?? p.timestampLabel;
              return (
                <button
                  key={p.index}
                  type="button"
                  title={`${p.timestampLabel} · ${locale === 'zh' ? p.labelZh : p.labelEn}`}
                  onClick={() => {
                    setPlaying(false);
                    setActivePhase(p.index);
                  }}
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                    active
                      ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--accent-border)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                  <span className="font-mono text-[10px]">{shortTs}</span>
                  {active && (
                    <span className="hidden xl:inline">{locale === 'zh' ? p.labelZh : p.labelEn}</span>
                  )}
                  {p.eventIds.length > 0 && (
                    <span className="rounded bg-[var(--surface-subtle)] px-1 font-mono text-[9px] font-bold">
                      {p.eventIds.length}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Telemetry badges + View Mode + Blueprint Toggle */}
        <div className="flex flex-wrap items-center gap-1.5 [&>*]:shrink-0">
          {viewMode !== 'pdn' && <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${verdictMeta.cls}`}>
            {verdict === 'NOMINAL' ? <ShieldCheck className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />}
            {verdictMeta.label}
          </span>}

          {viewMode !== 'pdn' && displayModel.boardSummary.worstTjC !== null && (
            <span
              className="hidden items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-1.5 py-0.5 font-mono text-[10px] font-semibold sm:inline-flex"
              style={{ color: 'var(--text-primary)' }}
              title={t('当前工况估算最高结温', 'Estimated peak junction temperature')}
            >
              <Flame className="h-3 w-3" style={{ color: tempToIronbowHex(Math.max(60, displayModel.boardSummary.worstTjC)) }} />
              {`${displayModel.boardSummary.worstThermalDesignator ?? ''} ${displayModel.boardSummary.worstTjC.toFixed(1)}°C`}
            </span>
          )}

          <div className="flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-main)] p-0.5">
            {([
              { id: 'topology' as ViewMode, label: t('树', 'Tree') },
              { id: 'split' as ViewMode, label: t('双联', 'Split') },
              { id: 'pcb' as ViewMode, label: t('热图', 'PCB') },
              { id: 'pdn' as ViewMode, label: t('电源仿真', 'PDN') },
            ]).map((m) => (
              <button
                key={m.id}
                type="button"
                title={plain && m.id === 'pdn' ? plainTerm('PDN', locale) : undefined}
                onClick={() => setViewMode(m.id)}
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  viewMode === m.id
                    ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-2xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setBlueprintMode((v) => !v)}
            title={t('切换仪器暗场 / 报告蓝图模式', 'Toggle Lab Dark / Blueprint Light')}
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {blueprintMode ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {simError && <div role="alert" className="px-4 text-sm text-red-500">{simError}</div>}
      {viewMode === 'pdn' ? (scan && !scanning && <PdnLab key={scan.scanId + projectPath} projectPath={projectPath} scan={scan} rails={displayModel.rails} t={t} />) : (
      <div className="flex min-h-fit @3xl/lab:h-full flex-1 flex-col @3xl/lab:min-h-[280px] @3xl/lab:flex-row">
        <div className="@container/graphs flex min-w-0 flex-1 flex-col">
          <div className="flex h-[300px] flex-none flex-col @[520px]/graphs:flex-row @3xl/lab:h-auto @3xl/lab:min-h-[280px] @3xl/lab:flex-1">
            {(viewMode === 'topology' || viewMode === 'split') && (
              <div className={`min-h-0 min-w-0 ${viewMode === 'split' ? 'flex-1 border-b @[520px]/graphs:w-[44%] @[520px]/graphs:flex-none @[520px]/graphs:border-r border-[var(--border-subtle)]' : 'flex-1'}`}>
                <PowerTreeCanvas
                  model={displayModel}
                  activePhase={activePhase}
                  blueprintMode={blueprintMode}
                  locale={locale}
                  selection={selection}
                  onSelect={setSelection}
                />
              </div>
            )}
            {(viewMode === 'pcb' || viewMode === 'split') && (
              <div className="min-h-0 min-w-0 flex-1">
                <PcbThermalCanvas
                  model={displayModel}
                  activePhase={activePhase}
                  blueprintMode={blueprintMode}
                  locale={locale}
                  selection={selection}
                  onSelect={setSelection}
                  onSwitchToTopology={() => setViewMode('topology')}
                />
              </div>
            )}
          </div>
          <footer
            className="flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 border-t px-2 py-1.5 text-[10.5px]"
            style={{
              background: blueprintMode ? 'rgba(255,255,255,0.92)' : 'rgba(13,18,30,0.88)',
              borderColor: blueprintMode ? '#CBD5E1' : 'rgba(148,163,184,0.22)',
              color: blueprintMode ? '#0F172A' : '#E2E8F0',
            }}
          >
            <label className="flex items-center gap-1.5 whitespace-nowrap">
              <Thermometer className="h-3 w-3 text-[#F59E0B]" />
              <span className="opacity-75">Ta</span>
              <input
                type="range"
                min={-20}
                max={85}
                step={1}
                value={ambientTempC}
                onChange={(e) => setAmbientTempC(Number(e.target.value))}
                className="w-18 accent-[#3B82F6]"
              />
              <span className="w-9 font-mono font-bold">{`${ambientTempC}°C`}</span>
            </label>

            <span className="h-3 w-px bg-current opacity-15" />

            <label className="flex items-center gap-1.5 whitespace-nowrap">
              <SlidersHorizontal className="h-3 w-3 text-[#38BDF8]" />
              <span className="opacity-75">{t('负载', 'Load')}</span>
              <input
                type="range"
                min={0.2}
                max={3.0}
                step={0.1}
                value={loadScale}
                onChange={(e) => setLoadScale(Number(e.target.value))}
                className="w-18 accent-[#3B82F6]"
              />
              <span className="w-8 font-mono font-bold">{`${loadScale.toFixed(1)}×`}</span>
            </label>

            <span className="h-3 w-px bg-current opacity-15" />

            <span className="whitespace-nowrap font-mono">
              <span className="opacity-60">P </span>
              <strong>{`${displayModel.boardSummary.totalEstimatedPowerW.toFixed(2)}W`}</strong>
            </span>

            {displayModel.boardSummary.vbusBlockedByMissingCc && (
              <button
                type="button"
                disabled={simLoading}
                onClick={() => void runServerSimulate({ forceVbusSupply: true })}
                className="whitespace-nowrap rounded-full border border-[#F59E0B]/40 bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/25 disabled:opacity-50"
              >
                {t('强制5V', 'Force 5V')}
              </button>
            )}

            {displayModel.conditions.forceVbusSupply && (
              <button
                type="button"
                disabled={simLoading}
                onClick={() => void runServerSimulate({ forceVbusSupply: false })}
                className="whitespace-nowrap rounded-full border border-[#3B82F6]/40 bg-[#3B82F6]/15 px-2 py-0.5 text-[10px] font-medium text-[#60A5FA]"
              >
                {t('恢复CC', 'Undo 5V')}
              </button>
            )}

            {unknownRails.length > 0 && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setUnknownPopoverOpen((v) => !v)}
                  className="whitespace-nowrap rounded-full border border-current/20 px-2 py-0.5 text-[10px] font-medium hover:bg-white/10"
                >
                  {t(`未知轨(${unknownRails.length})`, `Rails(${unknownRails.length})`)}
                </button>
                {unknownPopoverOpen && (
                  <div className="absolute bottom-8 left-1/2 z-30 w-60 -translate-x-1/2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-panel)] p-3 text-[var(--text-primary)] shadow-xl">
                    <div className="mb-2 text-[11px] font-semibold">
                      {t('注入测试电压重算风险', 'Inject Test Voltage')}
                    </div>
                    <div className="space-y-1.5">
                      {unknownRails.slice(0, 5).map((r) => (
                        <div key={r.net} className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[10.5px] text-[var(--text-secondary)]">{r.net}</span>
                          <input
                            type="number"
                            step="0.1"
                            min="0"
                            max="100"
                            placeholder={r.voltageV !== null ? String(r.voltageV) : 'V'}
                            value={draftOverrides[r.net] ?? (displayModel.conditions.railVoltageOverrides[r.net] ?? '')}
                            onChange={(e) => setDraftOverrides((prev) => ({ ...prev, [r.net]: e.target.value }))}
                            className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-1.5 py-0.5 text-right font-mono text-[10.5px]"
                          />
                        </div>
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={simLoading}
                      onClick={() => {
                        const nextOverrides: Record<string, number> = {
                          ...displayModel.conditions.railVoltageOverrides,
                        };
                        for (const [k, v] of Object.entries(draftOverrides)) {
                          const num = Number(v);
                          if (v.trim() !== '' && Number.isFinite(num) && num >= 0) nextOverrides[k] = num;
                          else delete nextOverrides[k];
                        }
                        setUnknownPopoverOpen(false);
                        void runServerSimulate({ railVoltageOverrides: nextOverrides });
                      }}
                      className="mt-2.5 w-full rounded bg-[var(--accent)] px-2 py-1 text-[10.5px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      {simLoading ? t('正在重算...', 'Simulating...') : t('应用并重算', 'Apply & Re-simulate')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {isDirtyWhatIf && (
              <button
                type="button"
                onClick={handleResetConditions}
                title={t('重置实验工况', 'Reset conditions')}
                className="flex h-5 w-5 items-center justify-center rounded-full border border-current/20 hover:bg-white/10"
              >
                <RotateCcw className="h-2.5 w-2.5" />
              </button>
            )}
          </footer>
        </div>

        {/* RIGHT PRECISION PROBE INSPECTOR (300px docked) */}
        <aside className="flex h-64 w-full @3xl/lab:h-auto shrink-0 flex-col @3xl/lab:min-h-0 @3xl/lab:w-[min(300px,40%)] border-l border-[var(--border-subtle)] bg-[var(--bg-panel)]">
          <div className="flex shrink-0 items-center border-b border-[var(--border-subtle)] px-2 pt-1.5">
            <button
              type="button"
              onClick={() => setRightTab('events')}
              className={`border-b-2 px-2.5 pb-1.5 text-[11px] font-semibold ${
                rightTab === 'events'
                  ? 'border-[var(--accent)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t(`上电事件流 (${visibleEvents.length})`, `Events (${visibleEvents.length})`)}
            </button>
            <button
              type="button"
              onClick={() => setRightTab('probe')}
              className={`border-b-2 px-2.5 pb-1.5 text-[11px] font-semibold ${
                rightTab === 'probe'
                  ? 'border-[var(--accent)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('探针检视', 'Probe')}
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {rightTab === 'events' ? (
              visibleEvents.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] p-6 text-center">
                  <ShieldCheck className="mb-2 h-7 w-7 text-[var(--ok)]" />
                  <p className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {t('当前时序无电气病理事件', 'No Pathology Events in Phase')}
                  </p>
                  <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                    {t(
                      '所有已解析电源轨、器件耐压与当前温升均在基线范围内。可尝试拖动下方 Ta / 负载滑块做极限压测。',
                      'All resolved rails, voltage ratings, and estimated temperatures are nominal. Try dragging Ta / I_load below to stress-test.',
                    )}
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {visibleEvents.map((ev) => {
                    const active = selection?.kind === 'event' && selection.id === ev.id;
                    const sevColor =
                      ev.severity === 'critical'
                        ? 'border-l-[#FF4D4F]'
                        : ev.severity === 'high'
                          ? 'border-l-[#FA8C16]'
                          : 'border-l-[#FACC15]';
                    return (
                      <button
                        key={ev.id}
                        type="button"
                        onClick={() => {
                          setPlaying(false);
                          setActivePhase(ev.phase);
                          setSelection({ kind: 'event', id: ev.id });
                          setRightTab('probe');
                        }}
                        className={`w-full rounded-md border border-l-[3px] p-2 text-left transition-colors ${sevColor} ${
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-main)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className="flex items-center justify-between font-mono text-[9.5px] text-[var(--text-tertiary)]">
                          <span>{ev.timestampLabel}</span>
                          <span>{ev.ruleId}</span>
                        </div>
                        <div className="mt-0.5 text-[11.5px] font-semibold leading-snug text-[var(--text-primary)]">
                          {localizeFindingDisplay(ev, locale).title}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9.5px] text-[var(--text-secondary)]">
                          {ev.designators.slice(0, 3).map((d) => (
                            <span key={d} className="rounded bg-[var(--bg-panel)] px-1 py-0.5">{d}</span>
                          ))}
                          {ev.nets.slice(0, 2).map((n) => (
                            <span key={n} className="rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[var(--accent)]">{n}</span>
                          ))}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )
            ) : !selectedEntity || !selectedEntity.data ? (
              <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] p-6 text-center text-[11.5px] text-[var(--text-secondary)]">
                <Crosshair className="mb-2 h-6 w-6 opacity-50" />
                {t('点击画布任意器件、电源轨或故障红弧查看电热探针读数。', 'Click any component, rail, or fault arc on the canvas to inspect.')}
              </div>
            ) : selectedEntity.kind === 'node' ? (
              <div className="space-y-3">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[15px] font-bold text-[var(--text-primary)]">
                      {selectedEntity.data.designator}
                    </span>
                    <span className="rounded bg-[var(--bg-main)] px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-[var(--text-secondary)]">
                      {selectedEntity.data.category}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-[var(--text-secondary)]">{selectedEntity.data.partNumber}</p>
                  {selectedEntity.data.footprint && (
                    <p className="font-mono text-[10px] text-[var(--text-tertiary)]">{selectedEntity.data.footprint}</p>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-1.5 font-mono text-[10.5px]">
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2">
                    <div className="text-[9px] text-[var(--text-tertiary)]">{t('供电轨压', 'SUPPLY')}</div>
                    <div className="mt-0.5 font-bold text-[var(--text-primary)]">
                      {selectedEntity.data.supplyV !== null ? `${selectedEntity.data.supplyV}V` : 'UNKNOWN'}
                    </div>
                  </div>
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2">
                    <div className="text-[9px] text-[var(--text-tertiary)]">ABS MAX</div>
                    <div className="mt-0.5 font-bold text-[var(--text-primary)]">
                      {selectedEntity.data.absMaxV !== undefined ? `${selectedEntity.data.absMaxV}V` : '—'}
                    </div>
                  </div>
                </div>

                {selectedEntity.data.thermal ? (
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2.5">
                    <div className="flex items-center justify-between text-[10.5px] font-semibold text-[var(--text-primary)]">
                      <span className="inline-flex items-center gap-1">
                        <Thermometer className="h-3.5 w-3.5" />
                        {selectedEntity.data.thermal.model === 'manual_override'
                          ? t('手动注入功耗热估算', 'Manual Thermal Probe')
                          : t('稳态热估算', 'Thermal Estimate')}
                      </span>
                      {selectedEntity.data.thermal.tjC !== null && (
                        <span
                          className="font-mono font-bold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {`Tj ≈ ${selectedEntity.data.thermal.tjC.toFixed(1)}°C`}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 font-mono text-[10px] leading-relaxed text-[var(--text-primary)]">
                      {selectedEntity.data.thermal.formula}
                    </p>
                    <p className="mt-1 text-[10px] leading-relaxed text-[var(--text-tertiary)]">
                      {selectedEntity.data.thermal.assumption}
                    </p>
                    {selectedEntity.data.thermal.model === 'manual_override' && (
                      <button
                        type="button"
                        disabled={simLoading}
                        onClick={() => {
                          const next = { ...(powerOnModel?.conditions.componentPowerOverridesW ?? {}) };
                          delete next[selectedEntity.data!.designator];
                          void runServerSimulate({ componentPowerOverridesW: next });
                        }}
                        className="mt-2 rounded border border-[var(--border-strong)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {t('清除手动功耗', 'Clear Override')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--bg-main)] p-2.5">
                    <div className="text-[10.5px] font-semibold text-[var(--text-primary)]">
                      {t('未建静态热模型', 'No Static Thermal Model')}
                    </div>
                    <p className="mt-0.5 text-[10px] leading-relaxed text-[var(--text-tertiary)]">
                      {t(
                        '该器件功耗取决于固件/外设负载，不自动编造温度；可手动注入估算功耗 (W) 叠加至红外热图。',
                        'Power depends on firmware/load. Inject an estimated wattage (W) to render on the FLIR heatmap.',
                      )}
                    </p>
                    <div className="mt-2 flex items-center gap-1.5">
                      <input
                        type="number"
                        step="0.05"
                        min="0"
                        max="50"
                        placeholder="0.45"
                        value={manualPowerDraft}
                        onChange={(e) => setManualPowerDraft(e.target.value)}
                        className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-primary)]"
                      />
                      <span className="font-mono text-[10px] text-[var(--text-tertiary)]">W</span>
                      <button
                        type="button"
                        disabled={simLoading}
                        onClick={() => {
                          const val = Number(manualPowerDraft);
                          if (!manualPowerDraft.trim() || !Number.isFinite(val) || val <= 0) return;
                          const next = {
                            ...(powerOnModel?.conditions.componentPowerOverridesW ?? {}),
                            [selectedEntity.data!.designator]: { powerW: val },
                          };
                          setManualPowerDraft('');
                          void runServerSimulate({ componentPowerOverridesW: next });
                        }}
                        className="flex-1 rounded bg-[var(--accent)] px-2 py-1 text-[10.5px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                      >
                        {t('注入热图', 'Apply')}
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <button
                    type="button"
                    onClick={() => onLocateInEda(selectedEntity.data!.designator)}
                    className="inline-flex items-center justify-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                  >
                    <MapPin className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>{t('在嘉立创 EDA 中定位', 'Locate in EasyEDA')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onAskAi(
                        `请从物理上电与热可靠性角度分析器件 ${selectedEntity.data!.designator} (${selectedEntity.data!.partNumber})，当前供电 ${selectedEntity.data!.supplyV ?? '未知'}V，估算结温 ${selectedEntity.data!.thermal?.tjC ?? '未知'}°C。`,
                      )
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--accent)]"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>{t('问 AI 深入分析', 'Ask AI Copilot')}</span>
                  </button>
                </div>
              </div>
            ) : selectedEntity.kind === 'rail' ? (
              <div className="space-y-2.5">
                <div className="font-mono text-[15px] font-bold text-[var(--text-primary)]">
                  {selectedEntity.data.net}
                </div>
                <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2.5 font-mono text-[11px]">
                  <div className="text-[var(--text-tertiary)]">{t('当前标称电压', 'Nominal Voltage')}</div>
                  <div className="mt-0.5 text-[14px] font-bold text-[var(--accent)]">
                    {selectedEntity.data.voltageV !== null ? `${selectedEntity.data.voltageV}V` : 'UNKNOWN'}
                  </div>
                  <div className="mt-1.5 text-[10px] text-[var(--text-secondary)]">
                    {powerNote(selectedEntity.data.basis, locale)}
                  </div>
                </div>
                {selectedEntity.data.healthyPassiveGroup && (
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2.5 text-[11px] text-[var(--text-secondary)]">
                    <div className="font-semibold text-[var(--text-primary)]">
                      {t('已折叠健康无源器件', 'Folded Healthy Passives')} ({selectedEntity.data.healthyPassiveGroup.count})
                    </div>
                    <p className="mt-1 font-mono text-[10px] leading-relaxed">
                      {selectedEntity.data.healthyPassiveGroup.designators.join(', ')}
                    </p>
                  </div>
                )}
              </div>
            ) : selectedEntity.kind === 'edge' ? (
              <div className="space-y-2.5">
                <div className="font-mono text-[11px] font-bold text-[var(--text-primary)]">
                  {powerEdgeLabel(selectedEntity.data, locale) || selectedEntity.data.net}
                </div>
                <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {powerNote(selectedEntity.data.mechanism, locale)}
                </p>
                {selectedEntity.data.findingRuleId && (
                  <button
                    type="button"
                    onClick={() => {
                      const matched = findMatchingFinding(selectedEntity.data!.findingRuleId!);
                      if (matched) onJumpToFinding(matched);
                    }}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                  >
                    <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>{t('跳至对应规则证据', 'Open Rule Evidence')}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-tertiary)]">
                  <span>{selectedEntity.data.timestampLabel}</span>
                  <span>{selectedEntity.data.ruleId}</span>
                </div>
                <div className="text-[12.5px] font-bold leading-snug text-[var(--text-primary)]">
                  {localizeFindingDisplay(selectedEntity.data, locale).title}
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t(selectedEntity.data.pathologySummary, eventNotes[selectedEntity.data.pathologySummary] ?? localizeFindingDisplay(selectedEntity.data, locale).evidence ?? selectedEntity.data.pathologySummary)}
                </p>
                {selectedEntity.data.formula && (
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-primary)]">
                    {selectedEntity.data.formula}
                  </div>
                )}
                {selectedEntity.data.assumption && (
                  <p className="inline-flex items-start gap-1 text-[10px] leading-relaxed text-[var(--text-tertiary)]">
                    <Info className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{selectedEntity.data.assumption}</span>
                  </p>
                )}
                <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] p-2 text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                  <div className="mb-0.5 font-semibold text-[var(--text-primary)]">{t('整改建议', 'Remediation')}</div>
                  {localizeFindingDisplay(selectedEntity.data, locale).suggestion}
                </div>
                <div className="flex flex-col gap-1.5">
                  {selectedEntity.data.designators[0] && (
                    <button
                      type="button"
                      onClick={() => onLocateInEda(selectedEntity.data!.designators[0].replace(/\[.*\]$/, ''))}
                      className="inline-flex items-center justify-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                    >
                      <MapPin className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>{t(`定位 ${selectedEntity.data.designators[0]}`, `Locate ${selectedEntity.data.designators[0]}`)}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const matched = findMatchingFinding(selectedEntity.data!.ruleId, selectedEntity.data!.designators);
                      if (matched) onJumpToFinding(matched);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-main)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                  >
                    <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>{t('跳至原理图/告警详情', 'Jump to Finding')}</span>
                  </button>
                  {selectedEntity.data.datasheetUrl && (
                    <a
                      href={selectedEntity.data.datasheetUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => {
                        e.preventDefault();
                        void openExternalUrl(selectedEntity.data!.datasheetUrl!);
                      }}
                      className="inline-flex items-center justify-center gap-1 text-[10.5px] text-[var(--accent)] hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t('查看原厂 Datasheet', 'Open Datasheet')}</span>
                    </a>
                  )}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>)}
    </div>
  );
}
