// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { collectSnapshotFromEprj3 } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { runSemanticAudit, SYSTEM_PROMPT } from '../analyzer/semanticAudit.ts';
import {
  assertNoEmbeddedApiKey,
  defaultHttpTransport,
  type LlmModelConfig,
  type LlmTransport,
} from '../llm/provider.ts';

export interface GroundTruthExpectation {
  id: string;
  description: string;
  designator: string;
  keywords: string[];
  /** Optional pin names/refs that must be cited in finding nets or text (prevents generic boilerplate hits). */
  requiredPins?: string[];
  /** Optional AND-of-OR keyword groups (every group must match at least one term). */
  requiredKeywordGroups?: string[][];
}

export interface BenchmarkCaseSpec {
  caseId: string;
  title: string;
  projectDir: string;
  expectedDeterministicRules: string[];
  expectedSemanticChecks: GroundTruthExpectation[];
}

export interface LayeredCaseMetrics {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  duplicate: number;
  invalidEvidence: number;
  unadjudicated: number;
}

export interface ModelCaseEval {
  caseId: string;
  status: 'PASS' | 'FAIL' | 'FAILED_CALL' | 'NOT_RUN';
  passed: boolean;
  durationMs: number;
  deterministicMatched: string[];
  datasheetMatched: string[];
  semanticMatched: string[];
  semanticRecall: number | null;
  hallucinationDroppedCount: number;
  duplicateDroppedCount: number;
  metrics: LayeredCaseMetrics;
  usage?: { inputTokens?: number; outputTokens?: number };
  error?: string;
}

export interface VendorBenchmarkRecord {
  configId: string;
  vendor: string;
  configuredModel: string;
  responseModel: string;
  model: string;
  endpointHost: string;
  passed: boolean;
  avgSemanticRecall: number | null;
  totalDurationMs: number;
  cases: ModelCaseEval[];
}

export interface BenchmarkSuiteReport {
  runId: string;
  gitSha: string;
  promptHash: string;
  toolVersion: string;
  executedAt: string;
  transportMode: 'real' | 'custom';
  caseCount: number;
  passedVendorCount: number;
  passedVendors: string[];
  records: VendorBenchmarkRecord[];
}

function getGitShaSafe(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

function safeEndpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || 'unknown';
  } catch {
    return 'invalid-url';
  }
}

function findingMatchesExpectation(
  exp: GroundTruthExpectation,
  f: AuditFinding,
): boolean {
  const desMatch = f.designators.some((d) => d === exp.designator || d.startsWith(`${exp.designator}[`));
  if (!desMatch) return false;
  const text = `${f.ruleId} ${f.title} ${f.evidence} ${f.suggestion} ${f.nets.join(' ')}`.toLowerCase();

  if (exp.requiredPins && exp.requiredPins.length > 0) {
    const pinHit = exp.requiredPins.some((pin) => {
      const pLower = pin.toLowerCase();
      return (
        f.nets.some((n) => n.toLowerCase().includes(pLower)) ||
        text.includes(pLower)
      );
    });
    if (!pinHit) return false;
  }

  if (exp.requiredKeywordGroups && exp.requiredKeywordGroups.length > 0) {
    return exp.requiredKeywordGroups.every((group) =>
      group.some((kw) => text.includes(kw.toLowerCase())),
    );
  }

  return exp.keywords.some((kw) => text.includes(kw.toLowerCase()));
}

/**
 * Maximum bipartite matching (Kuhn's augmenting-path algorithm with deterministic index order)
 * between ground-truth expectations (left) and validated semantic findings (right).
 * Guarantees strict 1-to-1 matching with maximum cardinality.
 */
export function matchSemanticExpectationsMaxBipartite(
  expectations: GroundTruthExpectation[],
  semanticFindings: AuditFinding[],
): { matchedExpectationIds: string[]; matchedFindingIndices: Set<number> } {
  const adj: number[][] = expectations.map((exp) => {
    const edges: number[] = [];
    for (let j = 0; j < semanticFindings.length; j++) {
      if (findingMatchesExpectation(exp, semanticFindings[j])) {
        edges.push(j);
      }
    }
    return edges;
  });

  const matchRightToLeft = new Array<number>(semanticFindings.length).fill(-1);

  const dfs = (u: number, visited: boolean[]): boolean => {
    for (const v of adj[u]) {
      if (visited[v]) continue;
      visited[v] = true;
      if (matchRightToLeft[v] === -1 || dfs(matchRightToLeft[v], visited)) {
        matchRightToLeft[v] = u;
        return true;
      }
    }
    return false;
  };

  for (let u = 0; u < expectations.length; u++) {
    const visited = new Array<boolean>(semanticFindings.length).fill(false);
    dfs(u, visited);
  }

  const matchedLeftSet = new Set<number>();
  const matchedFindingIndices = new Set<number>();
  for (let v = 0; v < matchRightToLeft.length; v++) {
    if (matchRightToLeft[v] !== -1) {
      matchedLeftSet.add(matchRightToLeft[v]);
      matchedFindingIndices.add(v);
    }
  }

  const matchedExpectationIds = expectations
    .filter((_, idx) => matchedLeftSet.has(idx))
    .map((e) => e.id);

  return { matchedExpectationIds, matchedFindingIndices };
}

export async function runBenchmarkSuite(options: {
  toolVersion: string;
  cases: BenchmarkCaseSpec[];
  models: LlmModelConfig[];
  snapshotProvider?: (projectDir: string) => Promise<ProjectSnapshot>;
  transport?: LlmTransport;
}): Promise<BenchmarkSuiteReport> {
  for (const m of options.models) {
    assertNoEmbeddedApiKey(m, `models.json entry (${m?.id ?? 'unknown'})`);
  }
  if (!options.transport || options.transport === defaultHttpTransport) {
    throw new Error(
      'Security error [LEGACY_LLM_PATH_DISABLED]: runBenchmarkSuite real LLM network egress via legacy defaultHttpTransport is disabled.',
    );
  }
  const transport = options.transport;
  const transportMode: 'real' | 'custom' = 'custom';
  const snapshotsByCase = new Map<string, { snapshot: ProjectSnapshot; det: AuditFinding[] }>();

  for (const c of options.cases) {
    const snapshot = options.snapshotProvider
      ? await options.snapshotProvider(c.projectDir)
      : (await collectSnapshotFromEprj3(c.projectDir)).snapshot;
    const det = runDeterministicAudit(snapshot);
    snapshotsByCase.set(c.caseId, { snapshot, det });
  }

  const records: VendorBenchmarkRecord[] = [];
  for (const modelCfg of options.models) {
    const caseResults: ModelCaseEval[] = [];
    let totalDurationMs = 0;
    let lastResponseModel = modelCfg.model;

    for (const c of options.cases) {
      const cached = snapshotsByCase.get(c.caseId)!;
      try {
        const sem = await runSemanticAudit(cached.snapshot, cached.det, modelCfg, transport);
        totalDurationMs += sem.durationMs;
        lastResponseModel = sem.model || modelCfg.model;

        const detIds = new Set(cached.det.map((f) => f.ruleId));
        const deterministicMatched = c.expectedDeterministicRules.filter((r) => detIds.has(r));
        const datasheetMatched = deterministicMatched.filter((r) => r.startsWith('DS-'));

        const { matchedExpectationIds, matchedFindingIndices } = matchSemanticExpectationsMaxBipartite(
          c.expectedSemanticChecks,
          sem.findings,
        );

        const tp = matchedExpectationIds.length;
        const fn = Math.max(0, c.expectedSemanticChecks.length - tp);
        // Extra validated findings outside labeled ground-truth are marked unadjudicated, never blindly FP
        const unadjudicated = Math.max(0, sem.findings.length - matchedFindingIndices.size);
        const fp = 0;
        const recall = c.expectedSemanticChecks.length === 0 ? null : tp / c.expectedSemanticChecks.length;
        const precision = tp + fp === 0 ? null : tp / (tp + fp);
        const f1 =
          precision !== null && recall !== null && precision + recall > 0
            ? (2 * precision * recall) / (precision + recall)
            : null;

        const detAllOk = deterministicMatched.length === c.expectedDeterministicRules.length;
        const passed = detAllOk && recall !== null && recall >= 0.5;

        caseResults.push({
          caseId: c.caseId,
          status: passed ? 'PASS' : 'FAIL',
          passed,
          durationMs: sem.durationMs,
          deterministicMatched,
          datasheetMatched,
          semanticMatched: matchedExpectationIds,
          semanticRecall: recall,
          hallucinationDroppedCount: sem.hallucinationDroppedCount,
          duplicateDroppedCount: sem.duplicateDroppedCount,
          metrics: {
            tp,
            fp,
            fn,
            precision,
            recall,
            f1,
            duplicate: sem.duplicateDroppedCount,
            invalidEvidence: sem.hallucinationDroppedCount,
            unadjudicated,
          },
          usage: sem.usage,
        });
      } catch (err) {
        caseResults.push({
          caseId: c.caseId,
          status: 'FAILED_CALL',
          passed: false,
          durationMs: 0,
          deterministicMatched: [],
          datasheetMatched: [],
          semanticMatched: [],
          semanticRecall: c.expectedSemanticChecks.length === 0 ? null : 0,
          hallucinationDroppedCount: 0,
          duplicateDroppedCount: 0,
          metrics: {
            tp: 0,
            fp: 0,
            fn: c.expectedSemanticChecks.length,
            precision: null,
            recall: c.expectedSemanticChecks.length === 0 ? null : 0,
            f1: null,
            duplicate: 0,
            invalidEvidence: 0,
            unadjudicated: 0,
          },
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const allPassed = options.cases.length > 0 && caseResults.length > 0 && caseResults.every((r) => r.passed);
    const validRecalls = caseResults
      .map((r) => r.semanticRecall)
      .filter((v): v is number => v !== null);
    const avgSemanticRecall =
      validRecalls.length === 0
        ? null
        : validRecalls.reduce((acc, r) => acc + r, 0) / validRecalls.length;

    records.push({
      configId: modelCfg.id,
      vendor: modelCfg.vendor,
      configuredModel: modelCfg.model,
      responseModel: lastResponseModel,
      model: lastResponseModel,
      endpointHost: safeEndpointHost(modelCfg.baseUrl),
      passed: allPassed,
      avgSemanticRecall,
      totalDurationMs,
      cases: caseResults,
    });
  }

  // Deduplicate by vendor, strictly exclude mock/synthetic vendors
  const passedVendorSet = new Set<string>();
  for (const r of records) {
    if (r.passed && r.vendor.toLowerCase() !== 'mock') {
      passedVendorSet.add(r.vendor);
    }
  }

  return {
    runId: `bench_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
    gitSha: getGitShaSafe(),
    promptHash: createHash('sha256').update(SYSTEM_PROMPT, 'utf-8').digest('hex').slice(0, 16),
    toolVersion: options.toolVersion,
    executedAt: new Date().toISOString(),
    transportMode,
    caseCount: options.cases.length,
    passedVendorCount: passedVendorSet.size,
    passedVendors: Array.from(passedVendorSet),
    records,
  };
}

export function loadBenchmarkCases(examplesRootDir: string): BenchmarkCaseSpec[] {
  const absRoot = resolve(examplesRootDir);
  if (!existsSync(absRoot)) return [];
  const specs: BenchmarkCaseSpec[] = [];
  const entries = readdirSync(absRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const dirName of entries) {
    const gtFile = join(absRoot, dirName, 'ground-truth.json');
    if (existsSync(gtFile)) {
      const raw = JSON.parse(readFileSync(gtFile, 'utf-8')) as Omit<BenchmarkCaseSpec, 'projectDir'>;
      specs.push({
        ...raw,
        projectDir: join(absRoot, dirName),
      });
    }
  }
  return specs;
}

export function renderBenchmarkMarkdown(report: BenchmarkSuiteReport): string {
  const lines: string[] = [
    `# OhmWatch 多模型兼容性实测报告`,
    ``,
    `- **Run ID**：\`${report.runId}\``,
    `- **Git SHA**：\`${report.gitSha}\``,
    `- **Prompt Hash**：\`${report.promptHash}\``,
    `- **作品版本**：\`v${report.toolVersion}\``,
    `- **执行时间**：\`${report.executedAt}\``,
    `- **执行模式**：\`${report.transportMode}\``,
    `- **测试案例数**：${report.caseCount}`,
    `- **实测通过厂商数（去重，不含 mock）**：${report.passedVendorCount} (${report.passedVendors.join(', ') || '暂无'})`,
    ``,
    `| 厂商 | 配置/响应模型 | Endpoint | 状态 | 平均语义召回率 | 总耗时 (ms) | 明细 / 错误 |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
  ];

  const esc = (s: string): string => s.replace(/\|/g, '\\|');
  for (const r of report.records) {
    const detail = r.cases
      .map((c) =>
        c.error
          ? `${c.caseId}: ERR(${c.error.slice(0, 60)})`
          : `${c.caseId}: det=${c.deterministicMatched.length}, ds=${c.datasheetMatched.length}, tp=${c.metrics.tp}, fn=${c.metrics.fn}, dup=${c.metrics.duplicate}, inv=${c.metrics.invalidEvidence}, unadj=${c.metrics.unadjudicated}`,
      )
      .join('; ');
    const recallStr = r.avgSemanticRecall === null ? 'N/A' : `${(r.avgSemanticRecall * 100).toFixed(0)}%`;
    lines.push(
      `| ${esc(r.vendor)} | \`${esc(r.configuredModel)}\` / \`${esc(r.responseModel)}\` | \`${esc(r.endpointHost)}\` | ${r.passed ? 'PASS' : 'FAIL'} | ${recallStr} | ${r.totalDurationMs} | ${esc(detail)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function saveBenchmarkArtifacts(
  report: BenchmarkSuiteReport,
  jsonPath: string,
  mdPath: string,
): void {
  mkdirSync(dirname(jsonPath), { recursive: true });
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(mdPath, renderBenchmarkMarkdown(report), 'utf-8');
}
