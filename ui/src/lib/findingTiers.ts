import type { Finding } from '../types/workbench.ts';

export type FindingDisplayTier = 'hard_fail' | 'ai_inferred' | 'advisory_notice';

export function isAiInferredFinding(f: Finding): boolean {
  return f.source === 'ai-semantic' || f.ruleId.startsWith('AI-');
}

export function canonicalFindingConclusion(f: Finding): 'FAIL' | 'RISK' | 'UNKNOWN' | 'PASS' | 'NA' {
  const c = f.conclusion?.toUpperCase();
  if (c === 'NOT_APPLICABLE' || c === 'N/A') return 'NA';
  if (c === 'PASS' || c === 'FAIL' || c === 'RISK' || c === 'UNKNOWN') return c;
  return 'UNKNOWN';
}

/**
 * Classifies findings into 3 strict display tiers:
 * - hard_fail: Deterministic L0/L1/SYNC/GBR FAIL with closed evidence chain
 * - ai_inferred: AI semantic inference (always tagged "AI 推断 · 需人工确认", isolated from deterministic FAILs)
 * - advisory_notice: Geometric/DFM advisories (RISK) and coverage/blindspot notices (UNKNOWN/PASS/NA)
 */
export function classifyFindingTier(f: Finding): FindingDisplayTier {
  if (isAiInferredFinding(f)) return 'ai_inferred';
  // A red severity alone is not a closed proof. Only deterministic FAILs
  // with a low-level authority or a completed SYNC/GBR evidence chain belong
  // in the hard-failure bucket. Everything else remains review/advisory UI.
  const hasClosedEvidence = Boolean(f.evidence?.trim()) && Boolean(f.factSources?.length);
  const hardAuthority = f.authority === 'L0' || f.authority === 'L1' || f.stage === 'SYNC' || f.stage === 'GBR';
  if (canonicalFindingConclusion(f) === 'FAIL' && hasClosedEvidence && hardAuthority) return 'hard_fail';
  return 'advisory_notice';
}

export function summarizeRisks(findings: Finding[]) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const risks = findings.filter(f => canonicalFindingConclusion(f) === 'RISK');
  for (const risk of risks) counts[risk.severity]++;
  return { risks, counts };
}

export function partitionFindingsByTier(findings: Finding[]): {
  hardFails: Finding[];
  aiInferred: Finding[];
  advisoriesAndNotices: Finding[];
} {
  const hardFails: Finding[] = [];
  const aiInferred: Finding[] = [];
  const advisoriesAndNotices: Finding[] = [];
  for (const f of findings) {
    const tier = classifyFindingTier(f);
    if (tier === 'hard_fail') hardFails.push(f);
    else if (tier === 'ai_inferred') aiInferred.push(f);
    else advisoriesAndNotices.push(f);
  }
  return { hardFails, aiInferred, advisoriesAndNotices };
}
