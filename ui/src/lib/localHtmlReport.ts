import { WORKBENCH_APP_VERSION } from './workbenchCore.ts';
import type { ScanReportData } from '../../../src/report/markdown.ts';
import type { ScanRecord } from '../types/workbench.ts';
import { renderInteractiveHtmlReport } from '../../../src/report/interactiveHtml.ts';
import type { AuditCoverage, AuditFinding, StageExecutionSummary } from '../../../src/analyzer/types.ts';
import type { ReviewStage } from '../../../src/analyzer/ruleContract.ts';

/**
 * Thin adapter delegating offline single-file interactive HTML report generation
 * to the shared pure-TS renderer in `src/report/interactiveHtml.ts`.
 */
export function buildInteractiveHtmlReport(scan: ScanRecord, presetName: string): string {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  const mappedFindings: AuditFinding[] = scan.findings.map((f) => {
    const sev: AuditFinding['severity'] =
      f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium' || f.severity === 'low'
        ? f.severity
        : 'low';
    counts[sev] += 1;
    const cat: AuditFinding['category'] =
      f.category === 'electrical' || f.category === 'protocol' || f.category === 'derating' || f.category === 'dfm'
        ? f.category
        : 'electrical';
    return {
      boardId: f.boardId,
      findingKey: f.findingKey,
      evidenceHash: f.evidenceHash,
      waiverStatus: f.waiverStatus,
      ruleId: f.ruleId,
      category: cat,
      severity: sev,
      title: f.title,
      designators: f.designators ?? [],
      nets: f.nets ?? [],
      evidence: f.evidence ?? '',
      suggestion: f.suggestion ?? '',
      datasheetUrl: f.datasheetUrl,
      autoFixable: Boolean(f.autoFixable),
      stage: f.stage,
      authority: f.authority as AuditFinding['authority'],
      conclusion: f.conclusion,
      pcbRegion: f.pcbRegion,
      gerberLayers: f.gerberLayers,
    };
  });

  const stageSummaries = scan.stageSummaries
    ? (Object.fromEntries(
        (['SCH', 'PCB', 'GBR', 'SYNC'] as const)
          .filter((st) => Boolean(scan.stageSummaries?.[st]))
          .map((st) => {
            const s = scan.stageSummaries![st];
            const mapped: StageExecutionSummary = {
              stage: st,
              runState: (s.runState === 'RUNNING' ? 'NOT_RUN' : s.runState) as StageExecutionSummary['runState'],
              conclusion: s.conclusion,
              executedRules: 0,
              counts: { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 },
              findingsCount: s.findingsCount ?? s.findingCount ?? 0,
              coverageNote: s.coverageNote ?? s.reason,
              releaseImpact: s.conclusion === 'FAIL' ? 'BLOCKING' : 'NONE',
              staleReason: s.staleReason,
              errorMessage: s.errorMessage,
            };
            return [st, mapped];
          }),
      ) as Record<ReviewStage, StageExecutionSummary>)
    : undefined;

  const coverage: AuditCoverage | undefined =
    scan.coverage || stageSummaries || scan.provenance || scan.overallReleaseVerdict || scan.missingOperatingConditions
      ? {
          unknownRailNets: [],
          unknownSupplySpecs: [],
          unknownCapRated: [],
          passedFindingKeys: scan.coverage?.passedFindingKeys,
          engineeringResults: scan.coverage?.engineeringResults as AuditCoverage['engineeringResults'],
          waivedFindings: (scan.coverage?.waivedFindings ?? []).map(w => ({
          ...w, ruleId: w.ruleId ?? 'UNKNOWN', title: w.title ?? 'UNKNOWN',
          designators: w.designators ?? [], nets: w.nets ?? [],
          waiver: w.waiver ?? { ruleId: w.ruleId ?? 'UNKNOWN', target: 'UNKNOWN', reason: 'UNKNOWN' },
        })),
        missingOperatingConditions: scan.missingOperatingConditions,
          stageSummaries,
          provenance: scan.provenance
            ? {
                parserVersion: scan.provenance.parserVersion,
                fabProfileId: scan.provenance.fabProfileId,
                fabProfileVersion: scan.provenance.fabProfileVersion,
                gerberExportTrust: scan.provenance.gerberExportTrust ?? 'not_applicable',
                verifiedGraphicsMatch: scan.provenance.verifiedGraphicsMatch ?? null,
                provenanceNote: scan.provenance.provenanceNote ?? '',
              }
            : undefined,
          overallReleaseVerdict: scan.overallReleaseVerdict,
        }
      : undefined;

  const reportData: ScanReportData = {
    tool: 'OhmWatch',
    version: WORKBENCH_APP_VERSION,
    mode: 'offline-readonly',
    ...(scan.simulationPreflight ? { simulationPreflight: scan.simulationPreflight } : {}),
    project: {
      name: scan.snapshot?.projectName || scan.projectId || 'OhmWatch-Project',
      boardName: scan.snapshot?.boardName,
      capturedAt: scan.createdAt,
      netlistSource: scan.snapshot?.netlistSource || 'unknown',
      schDocumentState: scan.snapshot?.schDocumentState,
      formatValidationProblems: 0,
      componentCount: scan.snapshot?.components?.length ?? 0,
      netCount: scan.snapshot?.nets?.length ?? 0,
      nativeDrcExecuted: scan.snapshot?.nativeDrcExecuted ?? false,
      schDrcPassed: scan.snapshot?.schDrcPassed ?? false,
      schDrcStrictPassed: scan.snapshot?.schDrcStrictPassed,
      schDrcDegraded: scan.snapshot?.schDrcDegraded,
      schDrcItemCount: scan.snapshot?.schDrcItems?.length ?? 0,
      pcbDrcState: scan.snapshot?.pcbDrcState || 'NOT_RUN',
      pcbDrcCount: scan.snapshot?.pcbDrcItems?.length ?? 0,
    },
    semanticModel: null,
    coverage,
    summary: {
      total: mappedFindings.length,
      deterministicCount: mappedFindings.length,
      semanticCount: 0,
      critical: counts.critical,
      high: counts.high,
      medium: counts.medium,
      low: counts.low,
      autoFixable: mappedFindings.filter((f) => f.autoFixable).length,
    },
    findings: mappedFindings,
  };

  return renderInteractiveHtmlReport(reportData, {
    snapshot: scan.snapshot ?? null,
    presetName,
    sourceHash: scan.sourceHash,
    reviewStatus: scan.reviewStatus ?? null,
    legacyReviewStatusMissing: !scan.reviewStatus,
  });
}
