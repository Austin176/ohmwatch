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
  Upload,
} from 'lucide-react';
import type { ExampleItem, Finding, NavTab, RunRecordSummary, ScanRecord } from '../../types/workbench.ts';
import { ConclusionBadge, StageStatePill } from './StatusBadge.tsx';

interface Props {
  mode: 'dashboard' | 'projects';
  scan: ScanRecord | null;
  scanning: boolean;
  projectPath: string;
  recentProjects: string[];
  examples: ExampleItem[];
  runs: RunRecordSummary[];
  onNavigate: (tab: NavTab) => void;
  onSelectProject: (path: string) => void;
  onImportProject: () => void;
  onImportGerber: () => void;
  onStartScan: () => void;
  onSelectFinding: (finding: Finding) => void;
}

export function DashboardView({
  mode,
  scan,
  scanning,
  projectPath,
  recentProjects,
  examples,
  runs,
  onNavigate,
  onSelectProject,
  onImportProject,
  onImportGerber,
  onStartScan,
  onSelectFinding,
}: Props) {
  const boardName =
    scan?.snapshot?.projectName ||
    projectPath.split(/[/\\]/).filter(Boolean).pop() ||
    '未加载工程';
  const findings = scan?.findings ?? [];
  const criticalCount = findings.filter((f) => f.severity === 'critical').length;
  const highCount = findings.filter((f) => f.severity === 'high').length;
  const mediumCount = findings.filter((f) => f.severity === 'medium').length;

  if (mode === 'projects') {
    return (
      <div className="mx-auto max-w-[1180px] space-y-6 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">工程库 (Projects)</h1>
            <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">打开本地 `.epro2` / `.eprj3` 工程、独立 Gerber 压缩包或内置验证夹具</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onImportProject} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]">
              <FolderOpen className="h-3.5 w-3.5" />导入工程
            </button>
            <button type="button" onClick={onImportGerber} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]">
              <Upload className="h-3.5 w-3.5" />导入 Gerber
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
            <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">最近打开的工程</h2>
            {recentProjects.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-[var(--border-subtle)] py-10 text-center text-[12px] text-[var(--text-secondary)]">
                暂无最近工程记录。点击上方「导入工程」开始审查。
              </div>
            ) : (
              <div className="mt-3 divide-y divide-[var(--border-subtle)]">
                {recentProjects.map((p) => {
                  const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
                  const isCurrent = p === projectPath;
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => onSelectProject(p)}
                      className="flex w-full items-center justify-between gap-3 py-2.5 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">{name}</span>
                          {isCurrent && (
                            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">当前</span>
                          )}
                        </div>
                        <div className="truncate font-mono text-[11px] text-[var(--text-tertiary)]">{p}</div>
                      </div>
                      <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
            <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">内置可复现验证工程</h2>
            {examples.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-[var(--border-subtle)] py-10 text-center text-[12px] text-[var(--text-secondary)]">
                后端服务连接后将自动列出内置示例工程。
              </div>
            ) : (
              <div className="mt-3 divide-y divide-[var(--border-subtle)]">
                {examples.map((ex) => (
                  <button
                    key={ex.path}
                    type="button"
                    onClick={() => onSelectProject(ex.path)}
                    className="flex w-full items-center justify-between gap-3 py-2.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">{ex.label}</div>
                      <div className="truncate font-mono text-[11px] text-[var(--text-tertiary)]">{ex.group} · {ex.path}</div>
                    </div>
                    <Play className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }

  // Dashboard Bento Grid (zero fabricated numbers, honest empty states)
  const schSummary = scan?.stageSummaries?.SCH;
  const pcbSummary = scan?.stageSummaries?.PCB;
  const gbrSummary = scan?.stageSummaries?.GBR;
  const syncSummary = scan?.stageSummaries?.SYNC;

  return (
    <div className="mx-auto max-w-[1220px] space-y-5 p-6">
      {/* Header + Quick Actions */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
            OhmWatch Hardware Engineering Workspace
          </div>
          <h1 className="mt-1 text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            {scan ? boardName : '工程总览 Dashboard'}
          </h1>
          <p className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
            {scan
              ? `SHA-256 ${scan.sourceHash.slice(0, 12)} · ${scan.snapshot?.components?.length ?? 0} 器件 · ${scan.snapshot?.nets?.length ?? 0} 网络 · ${new Date(scan.createdAt).toLocaleString()}`
              : '导入本地工程或继续最近会话，执行原理图 → PCB → Gerber 三阶段审查'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onImportProject} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)]">
            <FolderOpen className="h-3.5 w-3.5" />打开工程
          </button>
          <button type="button" onClick={onImportGerber} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]">
            <Upload className="h-3.5 w-3.5" />导入 Gerber
          </button>
          {projectPath && (
            <button type="button" onClick={onStartScan} disabled={scanning} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2 text-[12px] font-medium text-[var(--accent)] hover:brightness-110 disabled:opacity-50">
              <Play className="h-3.5 w-3.5" />{scanning ? '审查中...' : '重新执行全流程审查'}
            </button>
          )}
        </div>
      </div>

      {/* Bento Row 1: Three-Stage Audit Status Cards */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { id: 'schematic' as NavTab, num: '01', name: 'Schematic', title: '原理图电气审查', icon: <Cpu className="h-4 w-4" />, sum: schSummary },
          { id: 'pcb' as NavTab, num: '02', name: 'PCB', title: '物理实现与布线', icon: <Layers className="h-4 w-4" />, sum: pcbSummary },
          { id: 'gerber' as NavTab, num: '03', name: 'Gerber', title: 'CAM 制造几何审查', icon: <FileCode2 className="h-4 w-4" />, sum: gbrSummary },
          { id: 'fullflow' as NavTab, num: '04', name: 'Cross-Stage SYNC', title: '跨阶段一致性校验', icon: <GitBranch className="h-4 w-4" />, sum: syncSummary },
        ].map((stage) => (
          <button
            key={stage.id}
            type="button"
            onClick={() => onNavigate(stage.id)}
            className="group flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 text-left transition-all hover:border-[var(--accent-border)] hover:shadow-[var(--shadow-card-hover)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[var(--text-tertiary)]">
                {stage.num} · {stage.name}
              </span>
              <StageStatePill runState={stage.sum?.runState} conclusion={stage.sum?.conclusion} isRunning={scanning} />
            </div>
            <div className="mt-3 flex items-center justify-between">
              <div>
                <div className="text-[14px] font-semibold text-[var(--text-primary)]">{stage.title}</div>
                <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  {stage.sum?.runState === 'COMPLETED'
                    ? `${stage.sum.findingsCount ?? stage.sum.findingCount ?? 0} 条阶段记录`
                    : '点击进入工作区'}
                </div>
              </div>
              <span className="text-[var(--text-tertiary)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--accent)]">
                {stage.icon}
              </span>
            </div>
          </button>
        ))}
      </div>

      {/* Bento Row 2: Open Issues + Recent Projects / Repair Runs */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Open Issues */}
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-7">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <AlertOctagon className="h-4 w-4 text-[var(--text-secondary)]" />
              <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">当前工程待处理问题</h2>
            </div>
            {scan && (
              <div className="flex items-center gap-2 font-mono text-[11px]">
                <span className="text-[var(--danger)]">致命 {criticalCount}</span>
                <span className="text-[var(--warn)]">高危 {highCount}</span>
                <span className="text-[var(--text-secondary)]">中危 {mediumCount}</span>
                <button type="button" onClick={() => onNavigate('findings')} className="ml-2 text-[var(--accent)] hover:underline">
                  全部 {findings.length} →
                </button>
              </div>
            )}
          </div>

          {!scan ? (
            <div className="mt-4 rounded-lg border border-dashed border-[var(--border-subtle)] py-12 text-center">
              <p className="text-[12px] text-[var(--text-secondary)]">尚未运行工程审查，暂无真实检测问题。</p>
              {recentProjects[0] && (
                <button
                  type="button"
                  onClick={() => onSelectProject(recentProjects[0])}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent)]"
                >
                  <Clock className="h-3.5 w-3.5" />继续上次工程：{recentProjects[0].split(/[/\\]/).pop()}
                </button>
              )}
            </div>
          ) : findings.length === 0 ? (
            <div className="mt-4 rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] p-6 text-center text-[12px] text-[var(--ok)]">
              本次扫描在当前规则覆盖范围内未检出告警（请同步核对 UNKNOWN 与未覆盖阶段）。
            </div>
          ) : (
            <div className="mt-3 divide-y divide-[var(--border-subtle)]">
              {findings.slice(0, 6).map((f, i) => (
                <button
                  key={`${f.ruleId}-${i}`}
                  type="button"
                  onClick={() => onSelectFinding(f)}
                  className="flex w-full items-center justify-between gap-3 py-2.5 text-left hover:bg-[var(--surface-hover)]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">{f.ruleId}</span>
                      <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">{f.title}</span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-tertiary)]">
                      {f.designators.slice(0, 4).join(', ') || '板级'} {f.nets.length ? `· ${f.nets.slice(0, 3).join(', ')}` : ''}
                    </div>
                  </div>
                  <ConclusionBadge conclusion={f.conclusion ?? (f.severity === 'critical' || f.severity === 'high' ? 'FAIL' : 'RISK')} />
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Recent Projects & Repair Runs */}
        <div className="space-y-4 lg:col-span-5">
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">最近工程</h2>
              <button type="button" onClick={() => onNavigate('projects')} className="text-[11px] text-[var(--accent)] hover:underline">
                管理全部 →
              </button>
            </div>
            {recentProjects.length === 0 ? (
              <p className="mt-3 text-[12px] text-[var(--text-secondary)]">暂无最近打开的本地工程。</p>
            ) : (
              <div className="mt-2.5 space-y-1">
                {recentProjects.slice(0, 4).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => onSelectProject(p)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">{p.split(/[/\\]/).pop()}</span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-tertiary)]">打开</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <History className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">最近受控修复记录</h2>
              </div>
              <button type="button" onClick={() => onNavigate('history')} className="text-[11px] text-[var(--accent)] hover:underline">
                查看历史 →
              </button>
            </div>
            {runs.length === 0 ? (
              <p className="mt-3 text-[12px] text-[var(--text-secondary)]">暂无隔离修复执行记录。</p>
            ) : (
              <div className="mt-2.5 space-y-1.5">
                {runs.slice(0, 4).map((r) => (
                  <div key={r.runId} className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2.5 py-1.5 text-[11px]">
                    <span className="truncate font-mono text-[var(--text-primary)]">{r.projectId}</span>
                    <ConclusionBadge conclusion={r.state === 'SUCCEEDED' ? 'PASS' : r.state === 'FAILED' ? 'FAIL' : 'UNKNOWN'} />
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
