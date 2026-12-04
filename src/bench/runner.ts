import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { collectSnapshotFromEprj3 } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { runSemanticAudit } from '../analyzer/semanticAudit.ts';
import {
  defaultHttpTransport,
  type LlmModelConfig,
  type LlmTransport,
} from '../llm/provider.ts';

export interface GroundTruthExpectation {
  id: string;
  description: string;
  designator: string;
  keywords: string[];
}

export interface BenchmarkCaseSpec {
  caseId: string;
  title: string;
  projectDir: string;
  expectedDeterministicRules: string[];
  expectedSemanticChecks: GroundTruthExpectation[];
}

export interface ModelCaseEval {
  caseId: string;
  passed: boolean;
  durationMs: number;
  deterministicMatched: string[];
  semanticMatched: string[];
  semanticRecall: number | null;
  hallucinationDroppedCount: number;
  duplicateDroppedCount: number;
  error?: string;
}

export interface VendorBenchmarkRecord {
  configId: string;
  vendor: string;
  model: string;
  passed: boolean;
  avgSemanticRecall: number | null;
  totalDurationMs: number;
  cases: ModelCaseEval[];
}

export interface BenchmarkSuiteReport {
  toolVersion: string;
  executedAt: string;
  transportMode: 'real' | 'custom';
  caseCount: number;
  passedVendorCount: number;
  passedVendors: string[];
  records: VendorBenchmarkRecord[];
}

function findingMatchesExpectation(
  exp: GroundTruthExpectation,
  f: AuditFinding,
): boolean {
  const desMatch = f.designators.some((d) => d === exp.designator || d.startsWith(`${exp.designator}[`));
  if (!desMatch) return false;
  const text = `${f.ruleId} ${f.title} ${f.evidence} ${f.suggestion} ${f.nets.join(' ')}`.toLowerCase();
  return exp.keywords.some((kw) => text.includes(kw.toLowerCase()));
}

/**
 * Strictly matches semantic expectations against independent Layer-2 semantic findings only
 * (never deterministic Layer-1/1.5 findings) using 1-to-1 assignment so one finding cannot
 * satisfy multiple expectations.
 */
function matchSemanticExpectationsOneToOne(
  expectations: GroundTruthExpectation[],
  semanticFindings: AuditFinding[],
): string[] {
  const used = new Set<number>();
  const matched: string[] = [];

  for (const exp of expectations) {
    const idx = semanticFindings.findIndex((f, i) => !used.has(i) && findingMatchesExpectation(exp, f));
    if (idx !== -1) {
      used.add(idx);
      matched.push(exp.id);
    }
  }
  return matched;
}

export async function runBenchmarkSuite(options: {
  toolVersion: string;
  cases: BenchmarkCaseSpec[];
  models: LlmModelConfig[];
  snapshotProvider?: (projectDir: string) => Promise<ProjectSnapshot>;
  transport?: LlmTransport;
}): Promise<BenchmarkSuiteReport> {
  const transport = options.transport ?? defaultHttpTransport;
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

    for (const c of options.cases) {
      const cached = snapshotsByCase.get(c.caseId)!;
      try {
        const sem = await runSemanticAudit(cached.snapshot, cached.det, modelCfg, transport);
        totalDurationMs += sem.durationMs;

        const detIds = new Set(cached.det.map((f) => f.ruleId));
        const deterministicMatched = c.expectedDeterministicRules.filter((r) => detIds.has(r));

        // Strictly evaluate semantic recall on independent, deduplicated Layer-2 findings only
        const semanticMatched = matchSemanticExpectationsOneToOne(
          c.expectedSemanticChecks,
          sem.findings,
        );

        const semanticRecall =
          c.expectedSemanticChecks.length === 0
            ? null
            : semanticMatched.length / c.expectedSemanticChecks.length;

        const detAllOk = deterministicMatched.length === c.expectedDeterministicRules.length;
        const passed = detAllOk && semanticRecall !== null && semanticRecall >= 0.5;

        caseResults.push({
          caseId: c.caseId,
          passed,
          durationMs: sem.durationMs,
          deterministicMatched,
          semanticMatched,
          semanticRecall,
          hallucinationDroppedCount: sem.hallucinationDroppedCount,
          duplicateDroppedCount: sem.duplicateDroppedCount,
        });
      } catch (err) {
        caseResults.push({
          caseId: c.caseId,
          passed: false,
          durationMs: 0,
          deterministicMatched: [],
          semanticMatched: [],
          semanticRecall: c.expectedSemanticChecks.length === 0 ? null : 0,
          hallucinationDroppedCount: 0,
          duplicateDroppedCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const allPassed = caseResults.length > 0 && caseResults.every((r) => r.passed);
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
      model: modelCfg.model,
      passed: allPassed,
      avgSemanticRecall,
      totalDurationMs,
      cases: caseResults,
    });
  }

  // Competition rule: deduplicate by vendor, exclude synthetic/mock vendors
  const passedVendorSet = new Set<string>();
  for (const r of records) {
    if (r.passed && r.vendor.toLowerCase() !== 'mock') {
      passedVendorSet.add(r.vendor);
    }
  }

  return {
    toolVersion: options.toolVersion,
    executedAt: new Date().toISOString(),
    transportMode: options.transport ? 'custom' : 'real',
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
  const entries = ['case1-555-charger', 'case2-mcu-board', 'case3-buck-power'];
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
    `- **作品版本**：\`v${report.toolVersion}\``,
    `- **执行时间**：\`${report.executedAt}\``,
    `- **执行模式**：\`${report.transportMode}\``,
    `- **测试案例数**：${report.caseCount}`,
    `- **实测通过厂商数（去重）**：${report.passedVendorCount} (${report.passedVendors.join(', ') || '暂无'})`,
    ``,
    `| 厂商 | 模型名称及版本 | 状态 | 平均语义召回率 | 总耗时 (ms) | 明细 / 错误 |`,
    `| --- | --- | --- | --- | --- | --- |`,
  ];

  for (const r of report.records) {
    const detail = r.cases
      .map((c) =>
        c.error
          ? `${c.caseId}: ERR(${c.error.slice(0, 60)})`
          : `${c.caseId}: det=${c.deterministicMatched.length}, sem=${c.semanticMatched.join('/') || '-'}, drop=${c.hallucinationDroppedCount}`,
      )
      .join('; ');
    const recallStr = r.avgSemanticRecall === null ? 'N/A' : `${(r.avgSemanticRecall * 100).toFixed(0)}%`;
    lines.push(
      `| ${r.vendor} | \`${r.model}\` | ${r.passed ? 'PASS' : 'FAIL'} | ${recallStr} | ${r.totalDurationMs} | ${detail} |`,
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
