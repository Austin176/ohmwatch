import { useContext } from 'react';
import { PlainMode } from '../PlainAdvice.tsx';
import { plainTerm, plainStatus } from '../../lib/plainLanguage.ts';
import { exampleTitle } from '../../lib/exampleDisplay.ts';
import { TutorialPreview } from '../TutorialPreview.tsx';
import {
  AlertOctagon,
  ArrowRight,
  Clock,
  Cpu,
  FileCode2,
  FolderOpen,
  GitBranch,
  History,
  Layers,
  Play,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { localizeFindingDisplay, useI18n } from '../../lib/i18n.tsx';
import type { ExampleItem, Finding, NavTab, RunRecordSummary, ScanRecord } from '../../types/workbench.ts';
import { ConclusionBadge, StageStatePill } from './StatusBadge.tsx';
import { rigorBadgeClass, summarizeDashboardConclusions } from './autoLabDisplay.ts';

interface Props {
  mode: 'dashboard' | 'projects';
  scan: ScanRecord | null;
  scanning: boolean;
  projectPath: string;
  simPreflightEnabled?: boolean;
  onToggleSimPreflight?: (enabled: boolean) => void;
  recentProjects: string[];
  examples: ExampleItem[];
  runs: RunRecordSummary[];
  onNavigate: (tab: NavTab) => void;
  onSelectProject: (path: string) => void;
  onImportProject: () => void;
  onImportGerber: () => void;
  onTryDemo: () => void;
  onStartScan: () => void;
  onSelectFinding: (finding: Finding) => void;
}

export function DashboardView({
  scan,
  scanning,
  projectPath,
  simPreflightEnabled = false,
  onToggleSimPreflight,
  recentProjects,
  examples,
  runs,
  onNavigate,
  onSelectProject,
  onImportProject,
  onImportGerber,
  onTryDemo,
  onStartScan,
  onSelectFinding,
}: Props) {
  const plain = useContext(PlainMode);
  const { locale, t } = useI18n();
  const boardName =
    scan?.snapshot?.projectName ||
    projectPath.split(/[/\\]/).filter(Boolean).pop() ||
    t('工程总览', 'Project Overview');
  const findings = scan?.findings ?? [];
  const criticalCount = findings.filter((f) => f.severity === 'critical').length;
  const highCount = findings.filter((f) => f.severity === 'high').length;
  const mediumCount = findings.filter((f) => f.severity === 'medium').length;
  const conclusionSummary = summarizeDashboardConclusions(findings, scan?.stageSummaries);

  const schSummary = scan?.stageSummaries?.SCH;
  const pcbSummary = scan?.stageSummaries?.PCB;
  const gbrSummary = scan?.stageSummaries?.GBR;
  const syncSummary = scan?.stageSummaries?.SYNC;

  const description = (ex: ExampleItem) => t(ex.description ?? '', ex.role === 'tutorial-buggy'
    ? 'Scan the schematic, PCB and Gerber files to locate faults and compare repairs with Rev2.'
    : 'Use this repaired two-layer board to verify the changes from Rev1.');
  const tutorialExamples = examples.filter((ex) => ex.group === 'tutorial');

  const stageCards = [
    { id: 'schematic' as NavTab, code: 'SCH', title: t('原理图电气审查', 'Schematic Audit'), icon: <Cpu className="h-4 w-4" />, sum: schSummary },
    { id: 'pcb' as NavTab, code: 'PCB', title: t('PCB 布局布线', 'PCB Audit'), icon: <Layers className="h-4 w-4" />, sum: pcbSummary },
    { id: 'gerber' as NavTab, code: 'GBR', title: t('Gerber 制造几何', 'Gerber CAM'), icon: <FileCode2 className="h-4 w-4" />, sum: gbrSummary },
    { id: 'fullflow' as NavTab, code: 'SYNC', title: t('跨阶段一致性', 'Cross-Stage Consistency'), icon: <GitBranch className="h-4 w-4" />, sum: syncSummary },
  ];

  // Cold-start empty state: elevate Built-in Tutorial Boards & Offline Quick Import as primary visual focus
  if (!scan) {
    return (
      <div className="h-full overflow-y-auto bg-[var(--bg-main)]">
        <div className="mx-auto max-w-[1180px] space-y-5 p-5">
          {plain && !scanning && (
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-4 text-xs">
              <div className="space-y-2">
                <h2 className="font-semibold">{t('不用安装嘉立创 EDA，工程文件夹、.epro2 或 Gerber ZIP 都能离线检查。', 'Check a project folder, .epro2 or Gerber ZIP offline without installing EasyEDA Pro.')}</h2>
                <ol className="flex flex-wrap gap-x-4 gap-y-1 text-[var(--text-secondary)]">
                  <li>{t('1 选工程或试玩样板', '1 Choose a project or try a sample')}</li>
                  <li>{t('2 红色先改，黄色核对，灰色补资料', '2 Fix red, review yellow, fill gaps in grey')}</li>
                  <li>{t('3 按提示回图修改，再扫描', '3 Edit the design and rescan')}</li>
                </ol>
                <details>
                  <summary className="cursor-pointer text-[var(--accent)]">{t('看不懂缩写？展开术语表', 'What do these terms mean?')}</summary>
                  <dl className="mt-2 grid max-w-2xl grid-cols-[auto_1fr] gap-x-3 gap-y-1 leading-relaxed">
                    {(['SCH', 'PCB', 'CAM', 'Gerber', 'PDN', 'SPICE', 'Via', 'Net', 'Designator', 'Decoupling'] as const).map(term => (
                      <div key={term} className="contents">
                        <dt className="font-medium">{term}</dt>
                        <dd className="text-[var(--text-secondary)]">{plainTerm(term, locale)}</dd>
                      </div>
                    ))}
                  </dl>
                </details>
              </div>
              <button type="button" disabled={!examples.length} onClick={onTryDemo}
                className="rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-white disabled:opacity-50">
                {t('一键试玩内置样板', 'Try a sample board')}
              </button>
            </section>
          )}
          {/* Compact Top Header */}
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[length:var(--type-page)] font-semibold tracking-tight text-[var(--text-primary)]">
                  {boardName}
                </h1>
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--ok)]">
                  <ShieldCheck className="h-3 w-3" />
                  {t('100% 离线免密钥', '100% Offline · No API Key')}
                </span>
              </div>
              <p className="mt-1 text-[length:var(--type-body)] text-[var(--text-secondary)]">
                {t(
                  '选择内置教学样板秒级体验，或直接导入本地工程进行原理图 → PCB → Gerber → 一致性只读审查。',
                  'Try a built-in tutorial board in one click, or import a local project for read-only SCH → PCB → Gerber → Consistency audit.',
                )}
              </p>
            </div>
            {onToggleSimPreflight && (
              <label
                className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-border)]"
                title={plain ? plainTerm('preflight', locale) : t('仅跑局部直流/工作点预检，默认关闭，不拖慢普通扫描', 'Run local DC/OP preflight only; off by default')}
              >
                <input
                  type="checkbox"
                  data-testid="sim-preflight-dashboard-toggle"
                  checked={simPreflightEnabled}
                  disabled={scanning}
                  onChange={(e) => onToggleSimPreflight(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                <span className="font-medium text-[var(--text-primary)]">{t('离线局部预检', 'Offline DC Preflight')}</span>
                <span className="text-[10.5px] text-[var(--text-tertiary)]">
                  {t('仅跑局部直流/工作点预检，不拖慢普通扫描', 'Local DC/OP only, off by default')}
                </span>
              </label>
            )}
          </div>

          {/* Primary Quick-Start Hero Row: Quick Import + Built-in Tutorial Boards */}
          <div className="grid grid-cols-1 gap-4 min-[780px]:grid-cols-12">
            {/* Built-in Tutorial & Benchmark Boards (Top Primary Card) */}
            <section className="glass-chrome start-card flex flex-col justify-between rounded-lg border border-[var(--accent-border)] bg-[var(--bg-panel)] p-4 shadow-2xs min-[780px]:col-span-7">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
                      <Sparkles className="h-4 w-4" />
                    </span>
                    <div>
                      <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                        {t('教学示范样板', 'Built-in Tutorial Boards')}
                      </h2>
                      <p className="text-[11px] text-[var(--text-secondary)]">
                        {t('含 SCH + PCB + Gerber 完整工程，免配置一键离线开扫', 'Complete SCH + PCB + Gerber boards ready for 1-click offline scan')}
                      </p>
                    </div>
                  </div>
                </div>

                {examples.length === 0 ? (
                  <p className="mt-4 text-[12px] text-[var(--text-secondary)]">
                    {t('引擎连接后自动列出内置教学样板与示例工程。', 'Demo boards appear once local engine is ready.')}
                  </p>
                ) : (
                  <div className="mt-4 space-y-3">
                    {tutorialExamples.length > 0 && (
                      <div className="space-y-2">
                        <TutorialPreview examples={tutorialExamples} />
                        {tutorialExamples.map((ex) => (
                          <button
                            key={ex.path}
                            type="button"
                            onClick={() => onSelectProject(ex.path)}
                            className={`group flex w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors ${
                              ex.recommended
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)]/70 hover:bg-[var(--accent-soft)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)]/40'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[length:var(--type-section)] font-semibold text-[var(--text-primary)]">
                                  {exampleTitle(ex, t)}
                                </span>
                                {ex.recommended && (
                                  <span className="shrink-0 rounded bg-[var(--accent)] px-1.5 py-[1px] text-[10px] font-semibold text-white">
                                    {t('推荐首测', 'Recommended')}
                                  </span>
                                )}
                              </div>
                              {ex.description && (
                                <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                                  {description(ex)}
                                </div>
                              )}
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1.5 text-[11px] font-medium text-white group-hover:bg-[var(--accent-hover)]">
                              <Play className="h-3 w-3" />
                              {t('一键扫描', 'Scan')}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                  </div>
                )}
              </div>
            </section>

            {/* Quick Local Import Card (100% Offline, No Key) */}
            <section className="glass-chrome start-card flex flex-col justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 shadow-2xs min-[780px]:col-span-5">
              <div>
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-md bg-[var(--ok-soft)] text-[var(--ok)]">
                    <FolderOpen className="h-4 w-4" />
                  </span>
                  <div>
                    <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                      {t('快速导入本地工程', 'Quick Local Import')}
                    </h2>
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      {t('100% 离线确定性规则 · 无需配置大模型密钥', '100% offline deterministic rules · No LLM key required')}
                    </p>
                  </div>
                </div>

                <div className="mt-4 rounded-md border border-dashed border-[var(--border-strong)] bg-[var(--bg-panel-subtle)] p-4">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[var(--text-primary)]">.epro2</span>
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[var(--text-primary)]">.eprj3</span>
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[var(--text-primary)]">Gerber.zip</span>
                  </div>
                  <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {t(
                      '支持嘉立创 EDA 专业版归档/工程目录与 Gerber 制造包。审查全程只读，绝不修改原始工程文件。',
                      'Supports EasyEDA Pro archives/folders and Gerber CAM packages. Read-only inspection never modifies source files.',
                    )}
                  </p>
                  <div className="mt-3.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={onImportProject}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {t('打开工程', 'Open Project')}
                    </button>
                    <button
                      type="button"
                      onClick={onImportGerber}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3.5 py-2 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {t('导入 Gerber', 'Import Gerber')}
                    </button>
                  </div>
                </div>

                {recentProjects.length > 0 && (
                  <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                      <Clock className="h-3 w-3" />
                      <span>{t('继续最近打开的工程', 'Resume Recent Projects')}</span>
                    </div>
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {recentProjects.slice(0, 4).map((p) => {
                        const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
                        return (
                          <button
                            key={p}
                            type="button"
                            onClick={() => onSelectProject(p)}
                            className="flex w-full items-center justify-between gap-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                          >
                            <div className="min-w-0">
                              <div className="truncate text-[11.5px] font-medium text-[var(--text-primary)]">{name}</div>
                              <div className="truncate font-mono text-[9.5px] text-[var(--text-tertiary)]">{p}</div>
                            </div>
                            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* 4-Stage Audit Pipeline Strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {stageCards.map((stage) => (
              <button
                key={stage.id}
                type="button"
                onClick={() => onNavigate(stage.id)}
                className="group flex items-center justify-between gap-3 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-3 text-left transition-colors hover:border-[var(--accent-border)]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[10px] font-semibold text-[var(--text-tertiary)]">{stage.code}</span>
                    <StageStatePill runState={stage.sum?.runState} conclusion={stage.sum?.conclusion} isRunning={scanning} locale={locale} compact />
                  </div>
                  <div className="mt-1 truncate text-[12.5px] font-semibold text-[var(--text-primary)]">{stage.title}</div>
                </div>
                <span className="shrink-0 text-[var(--text-tertiary)] transition-colors group-hover:text-[var(--accent)]">
                  {stage.icon}
                </span>
              </button>
            ))}
          </div>

          {/* Show repair history only when records actually exist */}
          {runs.length > 0 && (
            <section className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {t('最近受控修复记录', 'Recent Repair Runs')}
                  </h2>
                </div>
                <button type="button" onClick={() => onNavigate('history')} className="text-[11px] text-[var(--accent)] hover:underline">
                  {t('查看历史', 'History')} →
                </button>
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {runs.slice(0, 4).map((r) => (
                  <div key={r.runId} className="flex items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[11px]">
                    <span className="truncate font-mono text-[var(--text-primary)]">{r.projectId}</span>
                    <ConclusionBadge conclusion={r.state === 'SUCCEEDED' ? 'PASS' : r.state === 'FAILED' ? 'FAIL' : 'UNKNOWN'} />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-main)]">
      <div className="mx-auto max-w-[1180px] space-y-5 p-5">
        {/* Header + Primary Actions */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
          <div>
            <h1 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
              {boardName}
            </h1>
            <p className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {scan
                ? `${scan.sourceHash.slice(0, 12)} · ${scan.snapshot?.components?.length ?? 0} ${t('器件', 'parts')} · ${scan.snapshot?.nets?.length ?? 0} ${t('网络', 'nets')} · ${new Date(scan.createdAt).toLocaleString()}`
                : t('打开本地工程或选择内置验证板，直接进入原理图 → PCB → Gerber 审查工作台。', 'Open a local project or built-in verification board to start auditing.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onToggleSimPreflight && (
              <label
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-border)]"
                title={plain ? plainTerm('preflight', locale) : t('仅跑局部直流/工作点预检，默认关闭，不拖慢普通扫描', 'Run local DC/OP preflight only; off by default')}
              >
                <input
                  type="checkbox"
                  data-testid="sim-preflight-dashboard-toggle"
                  checked={simPreflightEnabled}
                  disabled={scanning}
                  onChange={(e) => onToggleSimPreflight(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                <span>{t('离线局部预检', 'Offline DC Preflight')}</span>
              </label>
            )}
            <button
              type="button"
              onClick={onImportProject}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              {t('打开工程', 'Open Project')}
            </button>
            <button
              type="button"
              onClick={onImportGerber}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
            >
              <Upload className="h-3.5 w-3.5" />
              {t('导入 Gerber', 'Import Gerber')}
            </button>
            {projectPath && (
              <>
                <button
                  type="button"
                  onClick={() => onNavigate('schematic')}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                >
                  {t('进入工作台', 'Open Workbench')}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onStartScan}
                  disabled={scanning}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {scanning ? t('审查中...', 'Scanning...') : t('重新全流程审查', 'Re-run Audit')}
                </button>
              </>
            )}
          </div>
        </div>

        {/* 4 Stage Summary Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {stageCards.map((stage) => (
            <button
              key={stage.id}
              type="button"
              onClick={() => onNavigate(stage.id)}
              className="group flex flex-col justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3.5 text-left transition-colors hover:border-[var(--accent-border)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10.5px] font-semibold text-[var(--text-tertiary)]">{stage.code}</span>
                <StageStatePill runState={stage.sum?.runState} conclusion={stage.sum?.conclusion} isRunning={scanning} locale={locale} compact />
              </div>
              <div className="mt-2.5 flex items-center justify-between">
                <div>
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">{stage.title}</div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    {stage.sum?.runState === 'COMPLETED'
                      ? `${stage.sum.findingsCount ?? stage.sum.findingCount ?? 0} ${t('条阶段记录', 'records')}`
                      : t('点击进入', 'Open')}
                  </div>
                </div>
                <span className="text-[var(--text-tertiary)] transition-colors group-hover:text-[var(--accent)]">
                  {stage.icon}
                </span>
              </div>
            </button>
          ))}
        </div>

        {plain && scan.reviewStatus?.state === 'INCOMPLETE' && (
          <p className="rounded-md border border-[var(--border-subtle)] p-3 text-xs">
            <strong>INCOMPLETE</strong> · {plainStatus('INCOMPLETE', locale).why} {plainStatus('INCOMPLETE', locale).next}
          </p>
        )}
        {/* Finding counts exclude unverified stages */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(136px,1fr))] gap-2">
          {([
            {
              key: 'PASS' as const,
              label: t('PASS 通过', 'PASS'),
              count: conclusionSummary.pass,
              sub: t('已证实通过项', 'Verified pass'),
            },
            {
              key: 'RISK' as const,
              label: t('RISK 风险', 'RISK'),
              count: conclusionSummary.risk,
              sub: t('需工程复核风险', 'Review risk'),
            },
            {
              key: 'FAIL' as const,
              label: t('FAIL 失败', 'FAIL'),
              count: conclusionSummary.fail,
              sub: t('确定性阻断违例', 'Confirmed fail'),
            },
            {
              key: 'UNKNOWN' as const,
              label: t('UNKNOWN 未核实', 'UNKNOWN'),
              count: conclusionSummary.unknown,
              sub:
                conclusionSummary.stageUnknown > 0
                  ? t(`另有 ${conclusionSummary.stageUnknown} 阶段未核实`, `+${conclusionSummary.stageUnknown} stage unverified`)
                  : t('缺证据/盲区待补', 'Unverified / gap'),
            },
            {
              key: 'NOT_APPLICABLE' as const,
              label: t('N/A 不适用', 'N/A'),
              count: conclusionSummary.na,
              sub: t('不计入通过项', 'Excluded from passes'),
            },
          ]).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => onNavigate('findings')}
              className={`relative flex items-start rounded-md border px-2 py-2 text-left transition-colors hover:brightness-105 ${rigorBadgeClass(item.key)}`}
            >
              <div className="min-w-0">
                <div className="pr-7 font-mono text-[10.5px] font-semibold">{item.label}</div>
                <div className="mt-1 text-[10px] opacity-80">{item.sub}</div>
                {plain && item.key !== 'NOT_APPLICABLE' && (item.count > 0 || (item.key === 'UNKNOWN' && conclusionSummary.stageUnknown > 0)) && <div className="mt-1 text-left text-[11px] leading-relaxed">{plainStatus(item.key, locale).why} {plainStatus(item.key, locale).next}</div>}
              </div>
              <span className="absolute right-2 top-2 font-mono text-[16px] font-bold tabular-nums leading-none">
                {item.count}
              </span>
            </button>
          ))}
        </div>

        {/* Main 2-Column Overview Grid (Open Issues + Runs | Recent + Built-in Boards) */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-7">
            <section className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertOctagon className="h-4 w-4 text-[var(--text-secondary)]" />
                  <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {t('待处理问题（点击直达图面定位）', 'Open Issues (Click to locate on canvas)')}
                  </h2>
                </div>
                {scan && (
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px]">
                    <span className="text-[var(--danger)]">{t('致命', 'Crit')} {criticalCount}</span>
                    <span className="text-[var(--warn)]">{t('高危', 'High')} {highCount}</span>
                    <span className="text-[var(--text-secondary)]">{t('中危', 'Med')} {mediumCount}</span>
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-[0.5px] text-[10px] font-semibold ${rigorBadgeClass('UNKNOWN')}`}
                    >
                      UNKNOWN {conclusionSummary.unknown}
                    </span>
                    <button type="button" onClick={() => onNavigate('findings')} className="ml-1 text-[var(--accent)] hover:underline">
                      {t(`全部 ${findings.length}`, `All ${findings.length}`)} →
                    </button>
                  </div>
                )}
              </div>

              {!scan ? (
                <div className="mt-3 rounded border border-dashed border-[var(--border-subtle)] py-10 text-center">
                  <p className="text-[12px] text-[var(--text-secondary)]">
                    {t('尚未运行工程审查，暂无检测结果。', 'No scan run yet.')}
                  </p>
                  {recentProjects[0] && (
                    <button
                      type="button"
                      onClick={() => onSelectProject(recentProjects[0])}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent)]"
                    >
                      <Clock className="h-3.5 w-3.5" />
                      {t('继续上次工程：', 'Resume: ')}
                      {recentProjects[0].split(/[/\\]/).pop()}
                    </button>
                  )}
                </div>
              ) : findings.length === 0 ? (
                <div className="mt-3 rounded border border-[var(--ok-border)] bg-[var(--ok-soft)] p-5 text-center text-[12px] text-[var(--ok)]">
                  {t('当前规则覆盖范围内未检出告警（请同步核对 UNKNOWN 与未覆盖阶段）。', 'No findings detected within covered rules. Check UNKNOWN and unverified stages.')}
                </div>
              ) : (
                <div className="mt-2.5 divide-y divide-[var(--border-subtle)]">
                  {findings.slice(0, 8).map((f, i) => (
                    <button
                      key={`${f.ruleId}-${i}`}
                      type="button"
                      onClick={() => onSelectFinding(f)}
                      className="flex w-full items-center justify-between gap-3 py-2 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10.5px] font-semibold text-[var(--accent)]">{f.ruleId}</span>
                          <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">{localizeFindingDisplay(f, locale).title}</span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">
                          {f.designators.slice(0, 4).join(', ') || t('板级', 'Board')} {f.nets.length ? `· ${f.nets.slice(0, 3).join(', ')}` : ''}
                        </div>
                      </div>
                      <ConclusionBadge conclusion={f.conclusion} />
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {t('最近受控修复记录', 'Recent Repair Runs')}
                  </h2>
                </div>
                <button type="button" onClick={() => onNavigate('history')} className="text-[11px] text-[var(--accent)] hover:underline">
                  {t('查看历史', 'History')} →
                </button>
              </div>
              {runs.length === 0 ? (
                <p className="mt-2.5 text-[11.5px] text-[var(--text-secondary)]">
                  {t('暂无隔离修复执行记录。', 'No isolated repair runs yet.')}
                </p>
              ) : (
                <div className="mt-2.5 space-y-1.5">
                  {runs.slice(0, 4).map((r) => (
                    <div key={r.runId} className="flex items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[11px]">
                      <span className="truncate font-mono text-[var(--text-primary)]">{r.projectId}</span>
                      <ConclusionBadge conclusion={r.state === 'SUCCEEDED' ? 'PASS' : r.state === 'FAILED' ? 'FAIL' : 'UNKNOWN'} />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <div className="space-y-4 lg:col-span-5">
            <section className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
              <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {t('最近打开的工程', 'Recent Projects')}
              </h2>
              {recentProjects.length === 0 ? (
                <p className="mt-2.5 text-[11.5px] text-[var(--text-secondary)]">
                  {t('暂无最近工程记录。', 'No recent projects.')}
                </p>
              ) : (
                <div className="mt-2.5 divide-y divide-[var(--border-subtle)]">
                  {recentProjects.slice(0, 6).map((p) => {
                    const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
                    const isCurrent = p === projectPath;
                    return (
                      <button
                        key={p}
                        type="button"
                        onClick={() => onSelectProject(p)}
                        className="flex w-full items-center justify-between gap-2 py-2 text-left hover:bg-[var(--surface-hover)]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">{name}</span>
                            {isCurrent && (
                              <span className="rounded bg-[var(--accent-soft)] px-1 py-[0.5px] text-[9.5px] font-medium text-[var(--accent)]">
                                {t('当前', 'Active')}
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10px] text-[var(--text-tertiary)]">{p}</div>
                        </div>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
              <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {t('内置可复现验证工程', 'Built-in Verification Boards')}
              </h2>
              {examples.length === 0 ? (
                <p className="mt-2.5 text-[11.5px] text-[var(--text-secondary)]">
                  {t('引擎连接后自动列出内置示例工程。', 'Demo boards appear once local engine is ready.')}
                </p>
              ) : (
                <div className="mt-2.5 space-y-3">
                  {tutorialExamples.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold text-[var(--accent)]">
                        <span>{t('教学示范样板（SCH + PCB + Gerber）', 'Full-Flow Tutorial Boards (SCH + PCB + Gerber)')}</span>
                      </div>
                      <TutorialPreview examples={tutorialExamples} />
                      <div className="space-y-1.5">
                        {tutorialExamples.map((ex) => (
                            <button
                              key={ex.path}
                              type="button"
                              onClick={() => onSelectProject(ex.path)}
                              className="flex w-full items-center justify-between gap-2 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)]/50 px-2.5 py-2 text-left hover:bg-[var(--accent-soft)]"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                                    {exampleTitle(ex, t)}
                                  </span>
                                  {ex.recommended && (
                                    <span className="shrink-0 rounded bg-[var(--accent)] px-1 py-[0.5px] text-[9.5px] font-semibold text-white">
                                      {t('推荐', 'Best')}
                                    </span>
                                  )}
                                </div>
                                {ex.description && (
                                  <div className="mt-0.5 line-clamp-2 text-[10.5px] text-[var(--text-secondary)]">
                                    {description(ex)}
                                  </div>
                                )}
                              </div>
                              <Play className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            </button>
                          ))}
                      </div>
                    </div>
                  )}

                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
