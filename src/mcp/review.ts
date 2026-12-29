// SPDX-License-Identifier: AGPL-3.0-only
import { runDeterministicAuditWithCoverage, type AuditFinding } from '../analyzer/rules.ts';
import { INCOMPLETE_PIN_WARNING } from '../analyzer/circuitContext.ts';
import { findingFingerprint, findingIdFromFingerprint } from '../application/scan.ts';
import { auditBomSmtCostdown } from '../bom/smtCostAudit.ts';
import { buildBringupPlan } from '../bringup/index.ts';
import { resolveReadonlyTarget } from './batch2Adapters.ts';
import type { McpReadonlyAdapterContext } from './contracts.ts';

function consequence(f: AuditFinding) {
  switch (f.ruleId) {
    case 'ELEC-LED-CURRENT-LIMIT': return '电流可能过大，导致 LED 损坏。';
    case 'DS-LDO-INPUT-CAP-INSUFFICIENT': return '负载突变时输入电压可能下跌，稳压输出可能不稳定。';
    case 'DS-CH340-V3-DECOUPLE': return '内部稳压电源可能不稳定，导致 USB 通信异常。';
    case 'DS-STM32-BOOT0-FLOAT': return '芯片可能进入意外启动模式，无法运行用户程序。';
    case 'PCB-HIGH-SPEED-RETURN-PATH': return '回流绕路可能增加干扰，导致高速信号不稳定。';
    default: return f.category === 'dfm' ? '可能影响制板或装配，需向板厂确认。'
      : f.category === 'protocol' ? '可能影响设备间通信。' : '实际影响需要结合器件规格和工作条件核实。';
  }
}

function projectFinding(f: AuditFinding, index: number) {
  const { boardId, ruleId, severity, conclusion, title, designators, nets, evidence, suggestion, manualCheckStep } = f;
  const findingId = findingIdFromFingerprint(findingFingerprint(f), index);
  return { findingId, boardId, ruleId, severity, conclusion: conclusion ?? 'UNKNOWN', title, designators, nets,
    evidence, consequence: consequence(f), suggestion, manualCheckStep };
}

function redact(_key: string, value: unknown) {
  if (typeof value !== 'string') return value;
  if (/[\\]|[a-z]:\/|(?:^|[\s("'=：])\/[^\s]|file:|(?:api[_-]?key|password|secret|token)\s*[:=]|bearer\s+|sk-[\w-]{10,}|\$\{|%[\w]+%/i.test(value))
    return '[redacted]';
  return value;
}

export async function reviewTarget(
  target: { scanId?: string; projectPath?: string },
  ctx: McpReadonlyAdapterContext,
  selector?: Record<string, unknown>,
) {
  const { snapshot, projectPath, projectRootDir, policy, sourceHash } = await resolveReadonlyTarget(target, ctx);
  const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot, {
    stageSourcePath: projectPath, projectRootDir, policy, store: ctx.store, allowedRoots: ctx.allowedRoots?.slice(),
  });
  const issues = findings.map(projectFinding);
  const { boards } = buildBringupPlan({ snapshot, findings, derivedRails: coverage.derivedRails,
    policy, projectName: snapshot.projectName, sourceHash: sourceHash ?? undefined });

  if (selector) {
    const [id, ref, net] = ['findingId', 'ref', 'net'].map(k => String(selector[k] ?? '').trim());
    if ([id, ref, net].filter(Boolean).length !== 1) throw new Error('Invalid argument: select one findingId, ref or net');
    const related = issues.filter(f => id ? f.findingId === id : ref ? f.designators.includes(ref) : f.nets.includes(net));
    const hit = id ? related[0] : undefined;
    const refs = new Set(hit?.designators ?? [ref].filter(Boolean));
    const nets = new Set(hit?.nets ?? [net].filter(Boolean));
    const components = (snapshot.boards?.length ? snapshot.boards : [snapshot])
      .filter(b => !hit?.boardId || hit.boardId === b.boardId)
      .flatMap(b => b.components.filter(c => refs.has(c.designator) || (net && c.pins.some(p => p.net === net)))
        .map(c => ({ boardId: b.boardId, ref: c.designator, partNumber: c.partNumber,
          pins: c.pins.filter(p => !net || p.net === net).map(({ number, name, net, noConnect }) => ({ number, name, net, noConnect })) })));
    for (const c of components) for (const pin of c.pins) if (pin.net) nets.add(pin.net);
    const rails = boards.filter(b => !hit?.boardId || hit.boardId === b.boardId).flatMap(b =>
      b.rails.filter(r => nets.has(r.net)).map(({ net, nominalV, minV, maxV, targetStatus, voltageBasis }) =>
        ({ boardId: b.boardId, net, nominalV, minV, maxV, targetStatus, voltageBasis })));
    const first = related[0];
    const brief = {
      status: first || components.length || rails.length ? 'EVIDENCE_FOUND' : 'UNKNOWN',
      components, rails, derivedRails: coverage.derivedRails?.filter(r => nets.has(r.net)) ?? [],
      findings: related,
      explanation: { problem: first?.title ?? '未找到关联规则命中，无法据此判定正常。',
        basis: first?.evidence ?? 'UNKNOWN', nextStep: first?.suggestion ?? '核对原理图和实物位号、引脚与网络。' },
      checks: related.map(f => ({ findingId: f.findingId, question: f.manualCheckStep || f.suggestion })),
    };
    return JSON.parse(JSON.stringify(brief, redact));
  }

  const gate = coverage.overallReleaseVerdict;
  const blocks = (f: typeof issues[number]) => f.conclusion === 'FAIL' ||
    (f.conclusion === 'RISK' && ['critical', 'high'].includes(f.severity));
  const counts = {
    blocking: issues.filter(blocks).length,
    risk: issues.filter(f => f.conclusion === 'RISK' && !blocks(f)).length,
    unknown: issues.filter(f => f.conclusion === 'UNKNOWN').length,
  };
  const verdict = gate?.status === 'BLOCKED' || counts.blocking ? 'BLOCKED_BY_ERRORS'
    : gate?.status === 'MEETS_CURRENT_REVIEW_CRITERIA' && !counts.unknown && !counts.risk &&
      Object.values(coverage.stageSummaries ?? {}).some(s => s.counts.PASS > 0)
      ? 'READY_FOR_FAB' : 'NEEDS_VERIFICATION';
  const rank = ['critical', 'high', 'medium', 'low'];
  const topIssues = issues.filter(blocks).sort((a, b) => rank.indexOf(a.severity) - rank.indexOf(b.severity)).slice(0, 8);
  const audit = auditBomSmtCostdown(snapshot);
  const replacements = audit.items.filter(i => i.action === 'REPLACEABLE' && i.candidate?.source === 'builtin_verified')
    .map(({ designator, currentLcscId, candidate, reason }) => ({ designator, currentLcscId, candidate, reason }));
  const bringup = boards.map(b => ({ boardId: b.boardId, status: b.status,
    stages: [0, 1, 2].map(stage => ({ stage, probes: b.items.filter(i => i.stage === stage).slice(0, 3)
      .map(({ title, net, referenceNet, targetSummary, bestPad, currentLimitAdvice, cautionNotes }) =>
        ({ title, net, referenceNet, targetSummary, bestPad, currentLimitAdvice, cautionNotes })) })) }));
  const markdownSummary = ['**' + verdict + '**', '阻断 ' + counts.blocking + ' · 其他风险 ' + counts.risk + ' · 待核实 ' + counts.unknown,
    ...topIssues.slice(0, 3).map(f => '- ' + f.designators.join(', ') + ' ' + f.title + ' → ' + f.suggestion),
    '基础库候选 ' + replacements.length + ' 项 · 上电计划 ' + bringup.length + ' 块板'].join('\n');
  const sch = coverage.stageSummaries?.SCH;
  return { verdict, counts, gate, topIssues, smt: { summary: audit.summary, replacements }, bringup, markdownSummary,
    ...(sch?.coverageNote?.includes(INCOMPLETE_PIN_WARNING) ? { coverage: { stageSummaries: { SCH: sch } } } : {}) };
}
