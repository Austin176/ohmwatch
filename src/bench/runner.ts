// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { runSemanticAudit, SYSTEM_PROMPT } from '../analyzer/semanticAudit.ts';
import { collectSnapshotFromEprj3 } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { assertNoEmbeddedApiKey, defaultHttpTransport, type LlmModelConfig, type LlmTransport } from '../llm/provider.ts';
import { maxBipartiteMatch } from './metrics.ts';

export interface GroundTruthExpectation {
  id: string; description: string; designator: string; keywords: string[];
  requiredPins?: string[]; requiredKeywordGroups?: string[][];
}
export interface BenchmarkCaseSpec {
  caseId: string; title: string; projectDir: string;
  expectedDeterministicRules: string[]; expectedSemanticChecks: GroundTruthExpectation[];
}
export interface LayeredCaseMetrics {
  tp: number; fp: number; fn: number; precision: number | null; recall: number | null; f1: number | null;
  duplicate: number; invalidEvidence: number; unadjudicated: number;
}
export interface ModelCaseEval {
  caseId: string; status: 'PASS' | 'FAIL' | 'FAILED_CALL' | 'NOT_RUN'; passed: boolean; durationMs: number;
  deterministicMatched: string[]; datasheetMatched: string[]; semanticMatched: string[]; semanticRecall: number | null;
  hallucinationDroppedCount: number; duplicateDroppedCount: number; metrics: LayeredCaseMetrics;
  usage?: { inputTokens?: number; outputTokens?: number }; error?: string;
}
export interface VendorBenchmarkRecord {
  configId: string; vendor: string; configuredModel: string; responseModel: string; model: string;
  endpointHost: string; passed: boolean; avgSemanticRecall: number | null; totalDurationMs: number; cases: ModelCaseEval[];
}
export interface BenchmarkSuiteReport {
  runId: string; gitSha: string; promptHash: string; toolVersion: string; executedAt: string;
  transportMode: 'real' | 'custom'; caseCount: number; passedVendorCount: number; passedVendors: string[];
  records: VendorBenchmarkRecord[];
}

const getGitShaSafe = () => {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return 'unknown'; }
};
const safeEndpointHost = (u: string) => { try { return new URL(u).host || 'unknown'; } catch { return 'invalid-url'; } };

function findingMatchesExpectation(exp: GroundTruthExpectation, f: AuditFinding): boolean {
  if (!f.designators.some((d) => d === exp.designator || d.startsWith(`${exp.designator}[`))) return false;
  const text = `${f.ruleId} ${f.title} ${f.evidence} ${f.suggestion} ${f.nets.join(' ')}`.toLowerCase();
  if (exp.requiredPins?.length && !exp.requiredPins.some((p) => { const lp = p.toLowerCase(); return f.nets.some((n) => n.toLowerCase().includes(lp)) || text.includes(lp); })) return false;
  if (exp.requiredKeywordGroups?.length) return exp.requiredKeywordGroups.every((g) => g.some((kw) => text.includes(kw.toLowerCase())));
  return exp.keywords.some((kw) => text.includes(kw.toLowerCase()));
}

export function matchSemanticExpectationsMaxBipartite(
  expectations: GroundTruthExpectation[], semanticFindings: AuditFinding[],
): { matchedExpectationIds: string[]; matchedFindingIndices: Set<number> } {
  const matchedRightToLeft = maxBipartiteMatch(
    expectations.map((exp) => semanticFindings.flatMap((f, j) => findingMatchesExpectation(exp, f) ? [j] : [])),
  );
  const matchedLeftSet = new Set(matchedRightToLeft.values());
  return {
    matchedExpectationIds: expectations.filter((_, i) => matchedLeftSet.has(i)).map((e) => e.id),
    matchedFindingIndices: new Set(matchedRightToLeft.keys()),
  };
}

export async function runBenchmarkSuite(options: {
  toolVersion: string; cases: BenchmarkCaseSpec[]; models: LlmModelConfig[];
  snapshotProvider?: (projectDir: string) => Promise<ProjectSnapshot>; transport?: LlmTransport;
}): Promise<BenchmarkSuiteReport> {
  for (const m of options.models) assertNoEmbeddedApiKey(m, `models.json entry (${m?.id ?? 'unknown'})`);
  if (!options.transport || options.transport === defaultHttpTransport) {
    throw new Error('Security error [LEGACY_LLM_PATH_DISABLED]: runBenchmarkSuite real LLM network egress via legacy defaultHttpTransport is disabled.');
  }
  const snapshotsByCase = new Map<string, { snapshot: ProjectSnapshot; det: AuditFinding[] }>();
  for (const c of options.cases) {
    const snapshot = options.snapshotProvider ? await options.snapshotProvider(c.projectDir) : (await collectSnapshotFromEprj3(c.projectDir)).snapshot;
    snapshotsByCase.set(c.caseId, { snapshot, det: runDeterministicAudit(snapshot) });
  }

  const records: VendorBenchmarkRecord[] = [];
  for (const modelCfg of options.models) {
    const caseResults: ModelCaseEval[] = [];
    let totalDurationMs = 0, lastResponseModel = modelCfg.model;
    for (const c of options.cases) {
      const cached = snapshotsByCase.get(c.caseId)!;
      try {
        const sem = await runSemanticAudit(cached.snapshot, cached.det, modelCfg, options.transport);
        totalDurationMs += sem.durationMs;
        lastResponseModel = sem.model || modelCfg.model;
        const detIds = new Set(cached.det.map((f) => f.ruleId));
        const detMatched = c.expectedDeterministicRules.filter((r) => detIds.has(r));
        const { matchedExpectationIds, matchedFindingIndices } = matchSemanticExpectationsMaxBipartite(c.expectedSemanticChecks, sem.findings);
        const tp = matchedExpectationIds.length, fn = Math.max(0, c.expectedSemanticChecks.length - tp);
        const recall = c.expectedSemanticChecks.length ? tp / c.expectedSemanticChecks.length : null;
        const precision = tp ? 1 : null;
        const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
        const passed = detMatched.length === c.expectedDeterministicRules.length && recall !== null && recall >= 0.5;
        caseResults.push({
          caseId: c.caseId, status: passed ? 'PASS' : 'FAIL', passed, durationMs: sem.durationMs,
          deterministicMatched: detMatched, datasheetMatched: detMatched.filter((r) => r.startsWith('DS-')),
          semanticMatched: matchedExpectationIds, semanticRecall: recall,
          hallucinationDroppedCount: sem.hallucinationDroppedCount, duplicateDroppedCount: sem.duplicateDroppedCount,
          metrics: { tp, fp: 0, fn, precision, recall, f1, duplicate: sem.duplicateDroppedCount, invalidEvidence: sem.hallucinationDroppedCount, unadjudicated: Math.max(0, sem.findings.length - matchedFindingIndices.size) },
          usage: sem.usage,
        });
      } catch (err) {
        const recall = c.expectedSemanticChecks.length ? 0 : null;
        caseResults.push({
          caseId: c.caseId, status: 'FAILED_CALL', passed: false, durationMs: 0,
          deterministicMatched: [], datasheetMatched: [], semanticMatched: [], semanticRecall: recall,
          hallucinationDroppedCount: 0, duplicateDroppedCount: 0,
          metrics: { tp: 0, fp: 0, fn: c.expectedSemanticChecks.length, precision: null, recall, f1: null, duplicate: 0, invalidEvidence: 0, unadjudicated: 0 },
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const validRecalls = caseResults.map((r) => r.semanticRecall).filter((v): v is number => v !== null);
    records.push({
      configId: modelCfg.id, vendor: modelCfg.vendor, configuredModel: modelCfg.model,
      responseModel: lastResponseModel, model: lastResponseModel, endpointHost: safeEndpointHost(modelCfg.baseUrl),
      passed: options.cases.length > 0 && caseResults.length > 0 && caseResults.every((r) => r.passed),
      avgSemanticRecall: validRecalls.length ? validRecalls.reduce((a, b) => a + b, 0) / validRecalls.length : null,
      totalDurationMs, cases: caseResults,
    });
  }

  const passedVendors = [...new Set(records.filter((r) => r.passed && r.vendor.toLowerCase() !== 'mock').map((r) => r.vendor))];
  return {
    runId: `bench_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`, gitSha: getGitShaSafe(),
    promptHash: createHash('sha256').update(SYSTEM_PROMPT, 'utf-8').digest('hex').slice(0, 16),
    toolVersion: options.toolVersion, executedAt: new Date().toISOString(), transportMode: 'custom',
    caseCount: options.cases.length, passedVendorCount: passedVendors.length, passedVendors, records,
  };
}

export function loadBenchmarkCases(examplesRootDir: string): BenchmarkCaseSpec[] {
  const absRoot = resolve(examplesRootDir);
  if (!existsSync(absRoot)) return [];
  return readdirSync(absRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    .flatMap((dirName) => {
      const gtFile = join(absRoot, dirName, 'ground-truth.json');
      return existsSync(gtFile) ? [{ ...(JSON.parse(readFileSync(gtFile, 'utf-8')) as Omit<BenchmarkCaseSpec, 'projectDir'>), projectDir: join(absRoot, dirName) }] : [];
    });
}
