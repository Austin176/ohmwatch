import { auditBomSmtCostdown } from '../../../src/bom/smtCostAudit.ts';
import { buildBringupPlan } from '../../../src/bringup/index.ts';
import type { ProjectSnapshot } from '../../../src/collector/lcedaCollector.ts';
import { englishBringupText } from '../../../src/report/interactiveHtml.ts';
import { canonicalFindingConclusion } from './findingTiers.ts';
import type { BoardPolicyModel, Finding, PowerOnSimulationModel, ScanRecord } from '../types/workbench.ts';
import type { Target } from './companion.ts';

export type Probe = Target & { boardId?: string };
export type GateRow = { label: string; target?: Probe; check?: string; status?: string };
export type GateSection = { title: string; rows: GateRow[]; empty: string };

export function fabGate(scan: ScanRecord, en: boolean, checked: (f: Finding) => boolean,
  title: (f: Finding) => string, powerOnModel?: PowerOnSimulationModel | null, policy?: BoardPolicyModel | null) {
  const t = (zh: string, english: string) => en ? english : zh;
  const display = (value: string, fallback: string) => {
    const text = en ? englishBringupText(value) : value;
    return en && /\p{Script=Han}/u.test(text) ? fallback : text;
  };
  const snapshot = scan.snapshot;
  const verdict = scan.overallReleaseVerdict?.status ?? 'UNKNOWN';
  const blockers: GateRow[] = [];
  for (const f of scan.findings) {
    const state = canonicalFindingConclusion(f);
    if (state !== 'FAIL' && (state === 'PASS' || state === 'NA' || !['high', 'critical'].includes(f.severity))) continue;
    blockers.push({
      label: display(title(f), f.ruleId),
      status: state + ' · ' + (checked(f) ? t('已核对，待复审', 'Checked, recheck needed') : t('待处理', 'Open')),
      target: { boardId: f.boardId, designator: f.designators[0], net: f.nets[0] },
    });
  }
  const replacements: GateRow[] = [];
  for (const board of snapshot?.boards?.length ? snapshot.boards : snapshot ? [snapshot] : []) {
    if (!board.components?.length) continue;
    for (const item of auditBomSmtCostdown(board as ProjectSnapshot).items) {
      if (item.action !== 'REPLACEABLE' || !item.candidate) continue;
      const c = item.candidate;
      replacements.push({ label: [item.currentLcscId || item.currentPartNumber, '→', c.lcscId, c.package, c.valueDisplay].join(' '),
        target: { designator: item.designator, boardId: 'boardId' in board ? String(board.boardId) : undefined } });
    }
  }
  const plan = buildBringupPlan({ snapshot, findings: scan.findings, derivedRails: scan.coverage?.derivedRails,
    sourceHash: scan.sourceHash, powerOnModel, policy });
  const sections: GateSection[] = [
    { title: t('阻断与高危项', 'Blockers and high risks'), rows: blockers,
      empty: t('未列出阻断项，请核对覆盖范围。', 'No listed blockers. Check review coverage.') },
    { title: t('SMT 基础库替换候选', 'SMT Basic alternatives'), rows: replacements,
      empty: t('暂无已核实的替换候选。', 'No verified replacements available.') },
  ];
  const stages = [t('断电测短路', 'Power off · shorts'), t('限流上电测轨压', 'Current-limited power · rails'),
    t('时钟与外设核对', 'Clock and peripherals')];
  stages.forEach((name, stage) => {
    const rows = plan.boards.flatMap(board => board.items.filter(i => i.stage === stage).map(i => {
      const pad = i.bestPad;
      const ref = pad?.designator ?? i.designators[0];
      const label = [display(i.title, i.kind), display(i.targetSummary, i.targetStatus),
        i.currentLimitAdvice && display(i.currentLimitAdvice, 'Check current limit before power-up'),
        i.relatedRuleIds.length && i.relatedRuleIds.join(', '),
        pad?.probeWarning, i.isLowResistanceCoreRail && t('低阻电源轨，需人工确认', 'Low resistance rail, verify manually')].filter(Boolean).join(' · ');
      return { label, check: JSON.stringify([board.boardId, i.id]),
        target: { boardId: board.boardId, designator: ref, pin: pad?.pinNumber, net: pad?.net || i.net } };
    }));
    sections.push({ title: (stage + 1) + ' · ' + name, rows, empty: stage === 2
      ? t('未知 · 请先核对时钟来源和可测引脚', 'UNKNOWN · Verify clock source and test pin first')
      : t('缺少测试点证据', 'UNKNOWN · No test point evidence') });
  });
  return {
    heading: t('投板前终检与回板上电工单', 'Pre-fab review and board bring-up'),
    note: t('勾选仅记录操作，不代表检查通过。阻断项未解决前请勿上电。', 'Ticks record work only. Resolve blockers before applying power.'),
    revision: display(scan.projectId, 'Board') + ' · ' + scan.sourceHash.slice(0, 12),
    verdict, sections, en,
  };
}

export function targetLabel(target?: Probe) {
  return [target?.designator && [target.designator, target.pin].filter(Boolean).join('.'), target?.net].filter(Boolean).join(' · ');
}

export function gateMarkdown(gate: ReturnType<typeof fabGate>, ticks: Set<string>) {
  const safe = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[\\<>\[\]*#_!|]/g, '\\$&');
  const lines = ['# ' + gate.heading, '', safe(gate.revision) + ' · ' + gate.verdict, '', gate.note];
  for (const section of gate.sections) {
    lines.push('', '## ' + section.title, '');
    if (!section.rows.length) lines.push(section.empty);
    for (const row of section.rows) {
      const mark = row.check ? (ticks.has(row.check) ? '[x] ' : '[ ] ') : '';
      lines.push('- ' + mark + safe([row.status, row.target?.boardId, targetLabel(row.target), row.label].filter(Boolean).join(' · ')));
    }
  }
  const text = lines.join('\n') + '\n';
  return gate.en ? text.replace(/\p{Script=Han}+/gu, '[localized ID]') : text;
}
