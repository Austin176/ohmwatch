// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCoverage, AuditFinding } from './types.ts';

export interface ReviewCollection {
  netlistSource: string;
  schDocumentState?: 'available' | 'not_available' | 'unknown';
  schDrcPassed: boolean;
  schDrcStrictPassed?: boolean;
  schDrcDegraded?: boolean;
  pcbDrcState: string;
  pcbDrcApiFailures?: string[];
  coverage?: { boardsTotal: number; boardsScanned: number; pagesTotal: number; pagesScanned: number };
  formatValidationProblems?: number;
}
export interface ReviewStatus {
  state: 'ISSUES_FOUND' | 'INCOMPLETE' | 'REVIEW_REQUIRED' | 'NO_KNOWN_FINDINGS';
  collectionIssues: string[];
  evidenceGaps: string[];
  findingsCount: number;
  waivedCount: number;
}

/** No status grants manufacturing approval. Missing evidence is not a passing check. */
export function assessReviewStatus(project: ReviewCollection, findings: readonly AuditFinding[], coverage?: AuditCoverage): ReviewStatus {
  const collectionIssues: string[] = [];
  const evidenceGaps: string[] = [];
  const schematicNotApplicable = project.schDocumentState === 'not_available';
  if (!schematicNotApplicable &&
      ((project.netlistSource !== 'jlceda_netlist_v2' && project.netlistSource !== 'epro2_schema') || coverage?.netlistUnavailable)) {
    collectionIssues.push('NETLIST_UNAVAILABLE');
  }
  if (!schematicNotApplicable && (project.schDrcDegraded || project.schDrcStrictPassed === undefined)) {
    collectionIssues.push('SCHEMATIC_DRC_DEGRADED');
  }
  if (!['pass', 'passed', 'clean', 'fail', 'failed'].includes(project.pcbDrcState) || project.pcbDrcApiFailures?.length) collectionIssues.push('PCB_DRC_INCOMPLETE');
  const c = project.coverage;
  if (!c || c.boardsTotal <= 0 || c.boardsScanned !== c.boardsTotal ||
      (!schematicNotApplicable && (c.pagesTotal <= 0 || c.pagesScanned !== c.pagesTotal))) {
    collectionIssues.push('COLLECTION_COVERAGE_INCOMPLETE');
  }
  if (!coverage) evidenceGaps.push('AUDIT_COVERAGE_UNAVAILABLE');
  else {
    if (coverage.unknownRailNets.length) evidenceGaps.push('UNKNOWN_RAIL_VOLTAGE');
    if (coverage.unknownSupplySpecs.length || coverage.unknownMinVoltage?.length) evidenceGaps.push('UNKNOWN_SUPPLY_LIMITS');
    if (coverage.unknownCapRated.length) evidenceGaps.push('UNKNOWN_CAPACITOR_RATING');
    if (coverage.deviceCoverage?.unmatched) evidenceGaps.push('UNMATCHED_ACTIVE_ICS');
    if (coverage.datasheetLoadWarnings?.length) evidenceGaps.push('DATASHEET_LOAD_WARNING');
    if (coverage.missingOperatingConditions?.length) evidenceGaps.push('MISSING_OPERATING_CONDITIONS');
    if (coverage.skippedRules?.length || Object.values(coverage.skippedByRule ?? {}).some(n => n > 0)) evidenceGaps.push('RULES_SKIPPED');
    if (coverage.ruleEvaluations?.some(r => r.lifecycle === 'ACTIVE' && r.counts.UNKNOWN > 0)) evidenceGaps.push('UNKNOWN_RULE_EVALUATIONS');
    if (coverage.stageSummaries) {
      const summaries = Object.values(coverage.stageSummaries);
      if (summaries.some((s) => s.runState === 'CANCELLED')) collectionIssues.push('STAGE_CANCELLED');
      if (summaries.some((s) => s.runState === 'ERROR')) collectionIssues.push('STAGE_ERROR');
      if (summaries.some((s) => s.runState === 'STALE')) collectionIssues.push('STAGE_STALE');
    }
  }
  const waivedCount = coverage?.waivedFindings?.length ?? 0;
  const schematicNativeFailure = !schematicNotApplicable && (!project.schDrcPassed || project.schDrcStrictPassed === false);
  const nativeFailures = schematicNativeFailure || ['fail', 'failed'].includes(project.pcbDrcState) || (project.formatValidationProblems ?? 0) > 0;
  const hasUnknownFindingConclusion = findings.some((f) => {
    const c = f.conclusion?.toUpperCase();
    return !c || c === 'UNKNOWN';
  });
  if (hasUnknownFindingConclusion) evidenceGaps.push('UNKNOWN_FINDING_CONCLUSION');
  const hasConfirmedIssue = findings.some((f) => f.conclusion?.toUpperCase() === 'FAIL');
  const state = nativeFailures || hasConfirmedIssue ? 'ISSUES_FOUND' : collectionIssues.length || evidenceGaps.length ? 'INCOMPLETE' : findings.length || waivedCount ? 'REVIEW_REQUIRED' : 'NO_KNOWN_FINDINGS';
  return { state, collectionIssues, evidenceGaps, findingsCount: findings.length, waivedCount };
}
