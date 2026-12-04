import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listSessions, resolveLcedaBinary } from './cli/lceda.ts';
import { collectProjectSnapshot } from './collector/lcedaCollector.ts';
import { collectSnapshotFromEprj3 } from './collector/eprj3Loader.ts';
import { runDeterministicAudit, type AuditFinding, type Severity } from './analyzer/rules.ts';
import { runSemanticAudit, type SemanticAuditResult } from './analyzer/semanticAudit.ts';
import { BUILTIN_VENDOR_PRESETS, type LlmModelConfig, type LlmProtocol } from './llm/provider.ts';
import {
  loadBenchmarkCases,
  renderBenchmarkMarkdown,
  runBenchmarkSuite,
  saveBenchmarkArtifacts,
} from './bench/runner.ts';
import { runAutoFixClosedLoop } from './fixer/autoFixer.ts';
import { startMcpStdioServer } from './mcp/server.ts';
import { renderFixMarkdown, renderScanMarkdown } from './report/markdown.ts';

export const TOOL_VERSION = '0.6.0';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function resolveSingleModelConfig(args: string[]): LlmModelConfig {
  const presetKey = (getArgValue(args, '--provider') || process.env.OHMWATCH_PROVIDER || 'deepseek').toLowerCase();
  const preset = BUILTIN_VENDOR_PRESETS[presetKey];

  const vendor = getArgValue(args, '--vendor') || preset?.vendor || presetKey;
  const protocol = (getArgValue(args, '--protocol') || preset?.protocol || 'openai-compatible') as LlmProtocol;
  const baseUrl = getArgValue(args, '--base-url') || process.env.OHMWATCH_BASE_URL || preset?.baseUrl || '';
  const model = getArgValue(args, '--model') || process.env.OHMWATCH_MODEL || preset?.defaultModel || '';
  const apiKeyEnv = getArgValue(args, '--api-key-env') ?? preset?.apiKeyEnv ?? 'OHMWATCH_API_KEY';

  if (!baseUrl || !model) {
    throw new Error('Missing LLM --base-url or --model configuration.');
  }

  return {
    id: `${vendor}-${model}`,
    vendor,
    protocol,
    model,
    baseUrl,
    apiKeyEnv,
  };
}

async function cmdDoctor(): Promise<void> {
  const bin = resolveLcedaBinary();
  console.log(`[OhmWatch] Version: v${TOOL_VERSION}`);
  console.log(`[OhmWatch] LCEDA binary: ${bin}`);
  const sessions = await listSessions();
  console.log(`[OhmWatch] Active sessions: ${sessions.length}`);
  for (const s of sessions) {
    console.log(`  - ${s.sessionId} | ${s.title} | status=${s.status} | headless=${s.headless}`);
  }
}

async function cmdScan(args: string[]): Promise<void> {
  const projectPath = getArgValue(args, '--project');
  const outPath = getArgValue(args, '--out');
  const outMdPath = getArgValue(args, '--out-md');
  const asJson = args.includes('--json');
  const enableAi = args.includes('--ai');

  let snapshot;
  let formatValidationProblems = 0;
  let modeLabel = 'live-session';

  if (projectPath) {
    modeLabel = 'eprj3-readonly-stage';
    if (!asJson) {
      console.log(`[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ${resolve(projectPath)}`);
    }
    const loaded = await collectSnapshotFromEprj3(projectPath);
    snapshot = loaded.snapshot;
    formatValidationProblems = loaded.manifest.formatChecks.reduce((acc, c) => acc + c.problemCount, 0);
  } else {
    const sessions = await listSessions(true);
    if (sessions.length === 0) {
      throw new Error('未检测到运行中的嘉立创EDA会话。请打开客户端，或使用 --project <path.eprj3> 无头只读模式扫描。');
    }
    const session = sessions[0];
    if (!asJson) {
      console.log(`[OhmWatch] Connecting to live session ${session.sessionId} (${session.title})...`);
    }
    snapshot = await collectProjectSnapshot(session.sessionId);
  }

  const deterministicFindings = runDeterministicAudit(snapshot);
  let semanticResult: SemanticAuditResult | undefined;

  if (enableAi) {
    const modelCfg = resolveSingleModelConfig(args);
    if (!asJson) {
      console.log(`[OhmWatch] Running Layer-2 Semantic Audit via ${modelCfg.vendor} (${modelCfg.model})...`);
    }
    semanticResult = await runSemanticAudit(snapshot, deterministicFindings, modelCfg);
  }

  const allFindings: AuditFinding[] = [
    ...deterministicFindings,
    ...(semanticResult?.findings ?? []),
  ].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const report = {
    tool: 'OhmWatch',
    version: TOOL_VERSION,
    mode: modeLabel,
    project: {
      name: snapshot.projectName,
      uuid: snapshot.projectUuid,
      boardName: snapshot.boardName,
      capturedAt: snapshot.capturedAt,
      netlistSource: snapshot.netlistSource,
      formatValidationProblems,
      componentCount: snapshot.components.length,
      netCount: snapshot.nets.length,
      schDrcPassed: snapshot.schDrcPassed,
      schDrcStrictPassed: snapshot.schDrcStrictPassed,
      schDrcItemCount: snapshot.schDrcItems.length,
      pcbDrcState: snapshot.pcbDrcState,
      pcbDrcCount: snapshot.pcbDrcItems.length,
    },
    semanticModel: semanticResult
      ? {
          vendor: semanticResult.vendor,
          model: semanticResult.model,
          durationMs: semanticResult.durationMs,
          acceptedCount: semanticResult.findings.length,
          hallucinationDroppedCount: semanticResult.hallucinationDroppedCount,
        }
      : null,
    summary: {
      total: allFindings.length,
      deterministicCount: deterministicFindings.length,
      semanticCount: semanticResult?.findings.length ?? 0,
      critical: allFindings.filter((f) => f.severity === 'critical').length,
      high: allFindings.filter((f) => f.severity === 'high').length,
      medium: allFindings.filter((f) => f.severity === 'medium').length,
      low: allFindings.filter((f) => f.severity === 'low').length,
      autoFixable: allFindings.filter((f) => f.autoFixable).length,
    },
    findings: allFindings,
  };

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf-8');
  }
  if (outMdPath) {
    writeFileSync(outMdPath, renderScanMarkdown(report), 'utf-8');
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `\n[OhmWatch] Project: ${report.project.name} | Mode: ${modeLabel} | Source: ${report.project.netlistSource} | Components: ${report.project.componentCount} | Nets: ${report.project.netCount}`,
  );
  console.log(
    `[OhmWatch] Native DRC: SCH=${report.project.schDrcPassed ? 'PASS' : 'FAIL'} (items=${report.project.schDrcItemCount}) | PCB=${report.project.pcbDrcState} (violations=${report.project.pcbDrcCount}) | FormatProblems=${formatValidationProblems}`,
  );
  if (semanticResult) {
    console.log(
      `[OhmWatch] AI Semantic: vendor=${semanticResult.vendor} | model=${semanticResult.model} | accepted=${semanticResult.findings.length} | droppedHallucinations=${semanticResult.hallucinationDroppedCount} | ${semanticResult.durationMs}ms`,
    );
  }
  console.log(
    `[OhmWatch] Summary: total=${report.summary.total} (det=${report.summary.deterministicCount}, ai=${report.summary.semanticCount} | critical=${report.summary.critical}, high=${report.summary.high}, medium=${report.summary.medium}, low=${report.summary.low})`,
  );

  for (const f of allFindings) {
    console.log(`\n  [${f.severity.toUpperCase()}] ${f.ruleId} (${f.category}) - ${f.title}`);
    if (f.designators.length > 0) console.log(`    Devices: ${f.designators.join(', ')}`);
    if (f.nets.length > 0) console.log(`    Nets/Pins: ${f.nets.join(', ')}`);
    console.log(`    Evidence: ${f.evidence}`);
    console.log(`    Suggestion: ${f.suggestion}`);
  }
}

async function cmdBench(args: string[]): Promise<void> {
  const configPath = resolve(getArgValue(args, '--config') || '.ohmwatch.models.json');
  const examplesDir = resolve(getArgValue(args, '--examples') || 'examples');
  const outDir = resolve(getArgValue(args, '--out-dir') || 'reports');

  if (!existsSync(configPath)) {
    throw new Error(
      `未找到模型配置文件 ${configPath}。请参考 models.example.json 创建 .ohmwatch.models.json 或通过 --config 指定。`,
    );
  }

  const rawCfg = JSON.parse(readFileSync(configPath, 'utf-8')) as { models?: LlmModelConfig[] };
  if (!Array.isArray(rawCfg.models) || rawCfg.models.length === 0) {
    throw new Error(`配置文件 ${configPath} 中未定义任何 models。`);
  }

  const cases = loadBenchmarkCases(examplesDir);
  if (cases.length === 0) {
    throw new Error(`在 ${examplesDir} 下未找到任何包含 ground-truth.json 的测试工程案例。`);
  }

  console.log(`[OhmWatch] Running multi-model benchmark: ${rawCfg.models.length} model(s) x ${cases.length} .eprj3 case(s)...`);
  const report = await runBenchmarkSuite({
    toolVersion: TOOL_VERSION,
    cases,
    models: rawCfg.models,
  });

  const jsonPath = join(outDir, 'bench-latest.json');
  const mdPath = join(outDir, 'bench-latest.md');
  saveBenchmarkArtifacts(report, jsonPath, mdPath);

  console.log('\n' + renderBenchmarkMarkdown(report));
  console.log(`[OhmWatch] Saved benchmark artifacts:\n  - ${jsonPath}\n  - ${mdPath}`);
}

async function cmdFix(args: string[]): Promise<void> {
  const projectPath = getArgValue(args, '--project');
  if (!projectPath) {
    throw new Error('请通过 --project <dir_or_eprj3> 指定待自动修复并复验的 .eprj3 工程。');
  }
  const outProjectDir = getArgValue(args, '--out-project');
  const outJsonPath = getArgValue(args, '--out');
  const outMdPath = getArgValue(args, '--out-md');
  const inPlace = args.includes('--in-place');
  const asJson = args.includes('--json');

  if (inPlace) {
    throw new Error('安全限制：已禁用 --in-place 原地修改，OhmWatch 始终输出到独立隔离副本目录。');
  }
  if (outProjectDir) {
    throw new Error('安全限制：已禁用 --out-project 自定义覆盖目录，以防误删现有文件；输出目录将由程序自动在 .ohmwatch-tmp/ohmwatch-fix-* 下唯一创建。');
  }

  if (!asJson) {
    console.log(`[OhmWatch] Starting CLI auto-fix & closed-loop re-verification on: ${resolve(projectPath)}`);
  }

  const res = await runAutoFixClosedLoop({
    projectPath,
  });

  if (outJsonPath) {
    writeFileSync(outJsonPath, JSON.stringify(res, null, 2), 'utf-8');
  }
  if (outMdPath) {
    writeFileSync(outMdPath, renderFixMarkdown(res), 'utf-8');
  }

  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`\n[OhmWatch] Fixed Project Output (isolated copy): ${res.outputProjectDir}`);
  console.log(`[OhmWatch] Source Integrity: SHA-256 ${res.sourceHashBefore.slice(0, 12)}... unchanged=${res.sourceUnchanged}`);
  console.log(`[OhmWatch] Applied Patch Actions: ${res.appliedActions.length}`);
  for (const act of res.appliedActions) {
    console.log(`  + [${act.ruleId}] ${act.action}: ${act.details}`);
  }
  console.log(
    `[OhmWatch] Re-Verification Summary: findings ${res.beforeCount} -> ${res.afterCount} | pcbViolations ${res.beforePcbViolations} -> ${res.afterPcbViolations} | resolvedRules=[${res.resolvedRuleIds.join(', ') || 'none'}]`,
  );
  if (res.afterFindings.length > 0) {
    console.log(`[OhmWatch] Remaining Findings Requiring Engineer Decision (${res.afterFindings.length}):`);
    for (const f of res.afterFindings) {
      console.log(`  - [${f.severity.toUpperCase()}] ${f.ruleId}: ${f.title} (${f.designators.join(', ')})`);
    }
  }
}

async function main(): Promise<void> {
  const [cmd = 'doctor', ...rest] = process.argv.slice(2);
  if (cmd === 'doctor') {
    await cmdDoctor();
  } else if (cmd === 'scan') {
    await cmdScan(rest);
  } else if (cmd === 'fix') {
    await cmdFix(rest);
  } else if (cmd === 'bench') {
    await cmdBench(rest);
  } else if (cmd === 'mcp') {
    await startMcpStdioServer(TOOL_VERSION);
  } else {
    console.log(
      'Usage:\n' +
        '  node src/index.ts doctor\n' +
        '  node src/index.ts scan [--project <dir_or_eprj3>] [--ai] [--provider <qwen|deepseek|openai|gemini|anthropic|ollama>] [--model <name>] [--json] [--out <file.json>] [--out-md <file.md>]\n' +
        '  node src/index.ts fix --project <dir_or_eprj3> [--json] [--out <file.json>] [--out-md <file.md>]\n' +
        '  node src/index.ts bench [--config <.ohmwatch.models.json>] [--examples <examples>] [--out-dir <reports>]\n' +
        '  node src/index.ts mcp',
    );
  }
}

main().catch((err) => {
  console.error('[OhmWatch] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
