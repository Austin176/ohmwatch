import { AlertTriangle, ArrowRight, CheckCircle2, Cpu, FileCode2, GitBranch, Layers, Play, ShieldCheck } from 'lucide-react';
import { stageNote, useI18n } from '../../lib/i18n.tsx';
import type { NavTab, ScanRecord } from '../../types/workbench.ts';
import { ConclusionBadge, StageStatePill } from './StatusBadge.tsx';

interface Props {
  scan: ScanRecord | null;
  scanning: boolean;
  projectPath: string;
  onNavigate: (tab: NavTab) => void;
  onStartFullScan: () => void;
}

export function FullFlowAuditView({ scan, scanning, projectPath, onNavigate, onStartFullScan }: Props) {
  const { locale, t } = useI18n();
  const sch = scan?.stageSummaries?.SCH;
  const pcb = scan?.stageSummaries?.PCB;
  const gbr = scan?.stageSummaries?.GBR;
  const sync = scan?.stageSummaries?.SYNC;

  const hasStale = [sch, pcb, gbr, sync].some((s) => s?.runState === 'STALE');
  const verdict = scan?.overallReleaseVerdict;

  const decision = verdict && t(verdict.message, verdict.status === 'BLOCKED'
    ? 'Blocking findings or high risks prevent release under the current criteria.'
    : verdict.status === 'MEETS_CURRENT_REVIEW_CRITERIA'
      ? 'Current review criteria met. This does not constitute manufacturing approval.'
      : 'Release remains unverified. Complete the missing reviews.');
  const steps = [
    {
      idx: '01',
      title: t('原理图设计输入', 'Schematic input'),
      target: 'schematic' as NavTab,
      icon: <Cpu className="h-4 w-4" />,
      status: scan?.snapshot?.components?.length ? 'PASS' : 'UNKNOWN',
      meta: scan ? t(`${scan.snapshot?.components?.length ?? 0} 器件 · ${scan.snapshot?.nets?.length ?? 0} 网络 (${scan.snapshot?.netlistSource ?? 'unknown'})`, `${scan.snapshot?.components?.length ?? 0} parts · ${scan.snapshot?.nets?.length ?? 0} nets (${scan.snapshot?.netlistSource ?? 'unknown'})`) : t('未导入原理图', 'No schematic loaded'),
      summary: sch,
    },
    {
      idx: '02',
      title: t('原理图电气审核 (SCH)', 'Schematic electrical review (SCH)'),
      target: 'schematic' as NavTab,
      icon: <Cpu className="h-4 w-4" />,
      status: sch?.conclusion ?? 'UNKNOWN',
      meta: (sch?.coverageNote && stageNote(sch.coverageNote, locale)) || (sch ? t(`阶段告警 ${sch.findingsCount ?? sch.findingCount ?? 0} 项`, `Findings: ${sch.findingsCount ?? sch.findingCount ?? 0}`) : t('尚未执行', 'Not run')),
      summary: sch,
    },
    {
      idx: '03',
      title: t('PCB 布局布线数据', 'PCB layout and routing'),
      target: 'pcb' as NavTab,
      icon: <Layers className="h-4 w-4" />,
      status: scan?.snapshot?.pcbRouting?.hasRouting ? 'PASS' : 'UNKNOWN',
      meta: scan?.snapshot?.pcbRouting
        ? t(`${scan.snapshot.pcbRouting.copperLayerCount ?? '?'} 层 · ${scan.snapshot.pcbRouting.totalTraceSegments ?? 0} 走线 · ${scan.snapshot.pcbRouting.totalVias ?? 0} 过孔`, `${scan.snapshot.pcbRouting.copperLayerCount ?? '?'} layers · ${scan.snapshot.pcbRouting.totalTraceSegments ?? 0} traces · ${scan.snapshot.pcbRouting.totalVias ?? 0} vias`)
        : t('未检测到 PCB 布线数据', 'No PCB routing data'),
      summary: pcb,
    },
    {
      idx: '04',
      title: t('PCB 物理与功能审核 (PCB)', 'PCB physical and functional review'),
      target: 'pcb' as NavTab,
      icon: <Layers className="h-4 w-4" />,
      status: pcb?.conclusion ?? 'UNKNOWN',
      meta: (pcb?.coverageNote && stageNote(pcb.coverageNote, locale)) || (pcb ? t(`阶段告警 ${pcb.findingsCount ?? pcb.findingCount ?? 0} 项`, `Findings: ${pcb.findingsCount ?? pcb.findingCount ?? 0}`) : t('尚未执行', 'Not run')),
      summary: pcb,
    },
    {
      idx: '05',
      title: t('Gerber / Excellon 导出包', 'Gerber / Excellon archive'),
      target: 'gerber' as NavTab,
      icon: <FileCode2 className="h-4 w-4" />,
      status: scan?.snapshot?.gerberData?.parsed ? 'PASS' : 'UNKNOWN',
      meta: scan?.snapshot?.gerberData?.parsed
        ? t(`${scan.snapshot.gerberData.files?.length ?? 0} 个 CAM 文件 · 制程 ${scan.fabProfileId ?? 'jlcpcb-fr4'}`, `${scan.snapshot.gerberData.files?.length ?? 0} CAM files · ${scan.fabProfileId ?? "jlcpcb-fr4"}`)
        : t('未导入 Gerber 压缩包或目录', 'No Gerber files loaded'),
      summary: gbr,
    },
    {
      idx: '06',
      title: t('Gerber 制造几何审核 (GBR)', 'Gerber manufacturing geometry (GBR)'),
      target: 'gerber' as NavTab,
      icon: <FileCode2 className="h-4 w-4" />,
      status: gbr?.conclusion ?? 'UNKNOWN',
      meta: (gbr?.coverageNote && stageNote(gbr.coverageNote, locale)) || (gbr ? t(`阶段告警 ${gbr.findingsCount ?? gbr.findingCount ?? 0} 项`, `Findings: ${gbr.findingsCount ?? gbr.findingCount ?? 0}`) : t('尚未执行', 'Not run')),
      summary: gbr,
    },
    {
      idx: '07',
      title: t('跨阶段同步与最终制造放行 (SYNC)', 'Cross-stage consistency and release decision (SYNC)'),
      target: 'findings' as NavTab,
      icon: <ShieldCheck className="h-4 w-4" />,
      status: verdict?.status === 'MEETS_CURRENT_REVIEW_CRITERIA' ? 'PASS' : verdict?.status === 'BLOCKED' ? 'FAIL' : 'UNKNOWN',
      meta: decision || t('需完成 SCH / PCB / GBR 及其跨阶段 SYNC 一致性校验', 'Complete SCH, PCB, GBR and SYNC checks'),
      summary: sync,
    },
  ];

  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-main)]">
    <div className="mx-auto max-w-[1160px] space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-[var(--accent)]" />
            <h1 className="text-[18px] font-semibold text-[var(--text-primary)]">{t('全流程工程链路审查', 'Full-Flow Engineering Audit')}</h1>
          </div>
          <p className="mt-1 font-mono text-[11px] text-[var(--text-secondary)]">
            {scan
              ? `${t('工程', 'Project')}: ${projectPath} · Hash: ${scan.sourceHash.slice(0, 14)} · ${t('解析器', 'Parser')} ${scan.provenance?.parserVersion ?? '1.0.0'}`
              : t('未加载工程。请先打开工程或导入 Gerber 文件。', 'No project loaded. Open a project or import Gerber files first.')}
          </p>
        </div>
        <button
          type="button"
          onClick={onStartFullScan}
          disabled={!projectPath || scanning}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-[12px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
        >
          <Play className="h-3.5 w-3.5" />
          {scanning ? t('全流程审查执行中...', 'Running full audit…') : t('运行全流程审查', 'Run full audit')}
        </button>
      </div>

      {hasStale && (
        <div className="flex items-start gap-2.5 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3.5 text-[12px] text-[var(--warn)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="font-semibold">{t('检测到上游工程变更，下游审查结果已自动失效 (STALE)', 'Source changed. Downstream results are stale.')}</div>
            <p className="mt-0.5 opacity-90">{t('为防止旧版通过结果误导投板决策，请重新执行受影响的下游阶段审查。', 'Run affected stages again before using these results.')}</p>
          </div>
        </div>
      )}

      <div className="space-y-2.5">
        {steps.map((step) => (
          <button
            key={step.idx}
            type="button"
            onClick={() => onNavigate(step.target)}
            className="group flex w-full items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-3.5 text-left transition-all hover:border-[var(--accent-border)]"
          >
            <div className="flex min-w-0 items-center gap-3.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] font-mono text-[11px] font-semibold text-[var(--accent)]">
                {step.idx}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">{step.title}</span>
                  <StageStatePill runState={step.summary?.runState} conclusion={step.summary?.conclusion} isRunning={scanning} locale={locale} compact />
                </div>
                <div className="mt-0.5 break-words text-[12px] text-[var(--text-secondary)]">{step.meta}</div>
                {step.summary?.staleReason && (
                  <div className="mt-0.5 text-[11px] text-[var(--warn)]">{t('失效原因', 'Stale result')} · {stageNote(step.summary.staleReason, locale)}</div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <ConclusionBadge conclusion={step.status} />
              <ArrowRight className="h-4 w-4 text-[var(--text-tertiary)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--accent)]" />
            </div>
          </button>
        ))}
      </div>

      {verdict && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 text-[12px]">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <CheckCircle2 className="h-4 w-4 text-[var(--accent)]" />
            {t('最终放行判定说明', 'Release decision')}
          </div>
          <p className="mt-1.5 text-[var(--text-secondary)]">{decision}</p>
          {(verdict.blockingStages.length > 0 || verdict.unverifiedStages.length > 0) && (
            <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px]">
              {verdict.blockingStages.length > 0 && (
                <span className="text-[var(--danger)]">{t('阻断阶段', 'Blocking stages')} · {verdict.blockingStages.join(', ')}</span>
              )}
              {verdict.unverifiedStages.length > 0 && (
                <span className="text-[var(--unknown)]">{t('未验证阶段', 'Unverified stages')} · {verdict.unverifiedStages.join(', ')}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
    </div>
  );
}
