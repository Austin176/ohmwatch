// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCoverage, AuditFinding } from '../analyzer/types.ts';

export type BenchmarkSampleBucket = 'synthetic' | 'real_board' | 'feedback_regression' | 'holdout';
export interface ExpectedDefectSpec { ruleId: string; designator?: string; net?: string }
export interface EvaluatedSampleResult {
  sampleId: string; bucket: BenchmarkSampleBucket; expectedDefects: ExpectedDefectSpec[]; groundTruthComplete?: boolean;
  reportedFindings: AuditFinding[]; coverage: AuditCoverage; durationMs: number; evidenceValidCount?: number;
  identityStats?: { totalComponents: number; resolvedExactCount: number };
}
export interface BucketMetricsReport {
  bucket: BenchmarkSampleBucket; sampleCount: number; totalExpectedDefects: number; totalActionableFindings: number;
  tp: number; fp: number; unconfirmedFindingCount: number; fn: number;
  precision: number | null; recall: number | null; f1: number | null; evidenceAccuracy: number | null;
  deviceIdentityResolutionRate: number | null; verifiedKnowledgeCoverageRate: number | null;
  unknownRate: number | null; duplicateAlertCount: number; avgDurationMs: number; scopeDisclosure: string;
}

export function maxBipartiteMatch(edges: number[][]): Map<number, number> {
  const matched = new Map<number, number>();
  const augment = (u: number, visited: Set<number>): boolean => {
    for (const v of edges[u] ?? []) {
      if (visited.has(v)) continue;
      visited.add(v);
      const prev = matched.get(v);
      if (prev === undefined || augment(prev, visited)) { matched.set(v, u); return true; }
    }
    return false;
  };
  for (let u = 0; u < edges.length; u++) augment(u, new Set());
  return matched;
}

function matchesExpected(finding: AuditFinding, exp: ExpectedDefectSpec): boolean {
  if (finding.ruleId !== exp.ruleId) return false;
  if (exp.designator) {
    const t = exp.designator.trim().toUpperCase();
    if (!finding.designators.some((d) => d.replace(/\[.*\]$/, '').trim().toUpperCase() === t)) return false;
  }
  if (exp.net && !finding.nets.some((n) => n.trim().toUpperCase() === exp.net!.trim().toUpperCase())) return false;
  return true;
}

const isActionable = (f: AuditFinding) =>
  f.ruleId !== 'ELEC-POWER-COVERAGE-NOTICE' && f.conclusion !== 'UNKNOWN' && f.conclusion !== 'NOT_APPLICABLE';

export function computeBucketMetrics(
  bucket: BenchmarkSampleBucket, samples: EvaluatedSampleResult[], scopeDisclosure: string,
): BucketMetricsReport {
  let totalExpectedDefects = 0, totalActionableFindings = 0, tp = 0, fp = 0, unconfirmedFindingCount = 0, fn = 0;
  let evValid = 0, evAudited = 0, totComps = 0, resComps = 0, totIcs = 0, verIcs = 0, totChecks = 0, unkChecks = 0, dups = 0, totMs = 0;

  for (const s of samples) {
    if (s.bucket !== bucket) throw new Error(`Benchmark bucket mismatch: ${s.sampleId}`);
    totMs += s.durationMs;
    const actionable = s.reportedFindings.filter(isActionable);
    totalActionableFindings += actionable.length;
    totalExpectedDefects += s.expectedDefects.length;

    const seen = new Set<string>();
    for (const f of actionable) {
      const k = `${f.ruleId}|${[...f.designators].sort().join(',')}|${[...f.nets].sort().join(',')}`;
      if (seen.has(k)) dups++; else seen.add(k);
    }
    const matched = maxBipartiteMatch(s.expectedDefects.map((exp) => actionable.flatMap((f, i) => matchesExpected(f, exp) ? [i] : [])));
    tp += matched.size; fn += s.expectedDefects.length - matched.size;
    const unmatched = actionable.length - matched.size;
    if (s.groundTruthComplete ?? s.bucket === 'synthetic') fp += unmatched;
    else unconfirmedFindingCount += unmatched;

    if (s.evidenceValidCount !== undefined) {
      if (!Number.isInteger(s.evidenceValidCount) || s.evidenceValidCount < 0 || s.evidenceValidCount > actionable.length) {
        throw new Error(`Invalid evidenceValidCount for ${s.sampleId}`);
      }
      evValid += s.evidenceValidCount; evAudited += actionable.length;
    }
    if (s.identityStats) { totComps += s.identityStats.totalComponents; resComps += s.identityStats.resolvedExactCount; }
    if (s.coverage.deviceCoverage) {
      totIcs += s.coverage.deviceCoverage.totalActiveIcs;
      verIcs += s.coverage.deviceCoverage.matchedBuiltinVerified + s.coverage.deviceCoverage.matchedProjectApproved;
    }
    for (const re of s.coverage.ruleEvaluations ?? []) {
      totChecks += re.counts.PASS + re.counts.FAIL + re.counts.RISK + re.counts.UNKNOWN;
      unkChecks += re.counts.UNKNOWN;
    }
  }

  const precision = totalActionableFindings > 0 && unconfirmedFindingCount === 0 ? tp / (tp + fp) : null;
  const recall = totalExpectedDefects > 0 ? tp / (tp + fn) : null;
  return {
    bucket, sampleCount: samples.length, totalExpectedDefects, totalActionableFindings, tp, fp, unconfirmedFindingCount, fn,
    precision, recall, f1: precision !== null && recall !== null ? (precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)) : null,
    evidenceAccuracy: totalActionableFindings > 0 && evAudited === totalActionableFindings ? evValid / evAudited : null,
    deviceIdentityResolutionRate: totComps > 0 ? resComps / totComps : null,
    verifiedKnowledgeCoverageRate: totIcs > 0 ? verIcs / totIcs : null,
    unknownRate: totChecks > 0 ? unkChecks / totChecks : null,
    duplicateAlertCount: dups, avgDurationMs: samples.length > 0 ? totMs / samples.length : 0, scopeDisclosure,
  };
}
