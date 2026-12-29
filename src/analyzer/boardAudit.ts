// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { ALL_REVIEW_STAGES, type CheckConclusion, type RuleEvaluationRecord } from './ruleContract.ts';
import { computeProjectStageHashes } from './stageInvalidation.ts';
import { INCOMPLETE_PIN_WARNING } from './circuitContext.ts';
import type { AuditCoverage, AuditFinding, DeterministicAuditOptions } from './types.ts';

type Result = { findings: AuditFinding[]; coverage: AuditCoverage };
const priority = ['FAIL', 'UNKNOWN', 'RISK', 'PASS', 'NOT_APPLICABLE'] as const;
function sumCounts(into: Record<CheckConclusion, number>, from: Record<CheckConclusion, number>) {
  for (const k of priority) into[k] += from[k];
}

// Keep the same project report contract. Each rule runs on just one board at a time.
export function auditBoards(project: ProjectSnapshot, options: DeterministicAuditOptions | undefined,
  audit: (snapshot: ProjectSnapshot, options?: DeterministicAuditOptions) => Result): Result {
  const boards = project.boards!;
  if (boards.some(b => !b.boardId) || new Set(boards.map(b => b.boardId)).size !== boards.length)
    throw new Error('BOARD_SCOPE_AMBIGUOUS');
  const results = boards.map((board, i) =>
    audit(i === 0 && project.gerberData ? {...board, gerberData: project.gerberData} : board, options));
  const all = results.map(r => r.coverage);
  const combined = all[0];
  const hashes = computeProjectStageHashes({ projectPath: options?.stageSourcePath ?? options?.projectRootDir,
    snapshot: project, policy: options?.policy, disabledRuleIds: options?.disabledRuleIds });
  combined.stageHashes = hashes;
  const rules = new Map<string, RuleEvaluationRecord>();
  for (const [index, c] of all.entries()) {
    for (const rule of c.ruleEvaluations!) {
      if (index && rule.stage === 'GBR') continue;
      const prior = rules.get(rule.ruleId);
      if (!prior || prior.runState === 'NOT_RUN') { rules.set(rule.ruleId, rule); continue; }
      if (rule.runState === 'NOT_RUN') continue;
      sumCounts(prior.counts, rule.counts);
      if (rule.missingFacts) (prior.missingFacts ??= []).push(...rule.missingFacts);
      if (rule.runState !== 'COMPLETED') prior.runState = rule.runState;
      prior.conclusion = prior.counts.FAIL ? 'FAIL' : prior.counts.RISK ? 'RISK' :
        prior.counts.UNKNOWN ? 'UNKNOWN' : prior.counts.PASS ? 'PASS' : prior.counts.NOT_APPLICABLE ? 'NOT_APPLICABLE' : 'UNKNOWN';
    }
    if (!index) continue;
    for (const k of ['unknownRailNets','unknownSupplySpecs','unknownCapRated','unknownMinVoltage','datasheetLoadWarnings',
      'skippedRules','missingOperatingConditions','passedFindingKeys'] as const) {
      if (c[k]) combined[k] = [...new Set([...(combined[k] ?? []), ...c[k]!])];
    }
    if (c.netlistUnavailable) combined.netlistUnavailable = true;
    for (const [id, value] of Object.entries(c.skippedByRule ?? {})) {
      const skipped = combined.skippedByRule ??= {};
      skipped[id] = (skipped[id] ?? 0) + value;
    }
    if (c.waivedFindings) (combined.waivedFindings ??= []).push(...c.waivedFindings);
    if (c.shadowFindings) (combined.shadowFindings ??= []).push(...c.shadowFindings);
    if (c.derivedRails) (combined.derivedRails ??= []).push(...c.derivedRails);
    combined.engineeringResults!.push(...c.engineeringResults!);
    const devices = combined.deviceCoverage!;
    for (const k of ['totalActiveIcs','matchedBuiltinVerified','matchedBuiltinCited','matchedProjectApproved','matchedUserLibrary','unmatched'] as const)
      devices[k] += c.deviceCoverage![k];
    devices.unknownParts = [...new Set([...devices.unknownParts, ...c.deviceCoverage!.unknownParts])].sort();
  }
  combined.ruleEvaluations = [...rules.values()];
  const verdict = combined.overallReleaseVerdict!;
  verdict.blockingStages = [...new Set(all.flatMap(c => c.overallReleaseVerdict!.blockingStages))];
  verdict.unverifiedStages = [...new Set(all.flatMap(c => c.overallReleaseVerdict!.unverifiedStages))];
  for (const stage of ALL_REVIEW_STAGES) {
    const dst = combined.stageSummaries![stage];
    dst.dependencyHash = {SCH:hashes.schHash, PCB:hashes.pcbHash, SYNC:hashes.combinedHash, GBR:hashes.gbrHash}[stage];
    if (stage === 'GBR' || dst.runState === 'NOT_RUN') continue;
    const summaries = all.map(c => c.stageSummaries![stage]);
    for (const s of summaries.slice(1)) {
      sumCounts(dst.counts, s.counts);
      dst.executedRules += s.executedRules;
      dst.findingsCount += s.findingsCount;
      if (s.errorMessage) dst.errorMessage = [dst.errorMessage,s.errorMessage].filter(Boolean).join(' / ');
    }
    dst.runState = summaries.find(s => s.runState !== 'COMPLETED')?.runState ?? 'COMPLETED';
    dst.coverageNote = boards.map((b, i) => {
      const { conclusion, coverageNote } = summaries[i];
      const warnings = stage === 'SCH' ? coverageNote?.split('\n').filter(line => line.startsWith(INCOMPLETE_PIN_WARNING)) : [];
      return [(b.boardName || b.boardId) + ' ' + conclusion, ...(warnings ?? [])].join('\n');
    }).join(' / ');
    dst.conclusion = priority.find(k => summaries.some(s => s.conclusion === k))!;
    dst.releaseImpact = verdict.blockingStages.includes(stage) ? 'BLOCKING' :
      verdict.unverifiedStages.includes(stage) ? 'UNVERIFIED_STAGE' : 'NONE';
  }
  verdict.status = verdict.blockingStages.length ? 'BLOCKED' : verdict.unverifiedStages.length ? 'INCOMPLETE' : 'MEETS_CURRENT_REVIEW_CRITERIA';
  verdict.message = '分板独立审查 ' + all.length + ' 块，综合结论 ' + verdict.status + '。不保证打板成功。';
  return { findings: results.flatMap(r => r.findings), coverage: combined };
}
