#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { userInfo } from 'node:os';
import { listSessions, resolveLcedaBinary } from './cli/lceda.ts';
import { collectProjectSnapshot } from './collector/lcedaCollector.ts';
import { collectSnapshotFromEprj3 } from './collector/eprj3Loader.ts';
import {
  runDeterministicAuditWithCoverage,
  type AuditFinding,
  type Severity,
} from './analyzer/rules.ts';
import { runSemanticAudit, type SemanticAuditResult } from './analyzer/semanticAudit.ts';
import { BUILTIN_VENDOR_PRESETS, type LlmModelConfig, type LlmProtocol } from './llm/provider.ts';
import {
  loadBenchmarkCases,
  renderBenchmarkMarkdown,
  runBenchmarkSuite,
  saveBenchmarkArtifacts,
} from './bench/runner.ts';
import { executePlanFix } from './application/planFix.ts';
import { executeApplyFix, executeCleanupOrphanedRuns } from './application/applyFix.ts';
import { assertValidPlanIntegrity, recordHumanApproval, WorkflowStore } from './security/approval.ts';
import { startMcpStdioServer } from './mcp/server.ts';
import { renderScanMarkdown } from './report/markdown.ts';

export const TOOL_VERSION = '0.6.1';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith('-')) {
    throw new Error(`参数错误：${flag} 缺少有效参数值（收到 "${next ?? ''}"）。`);
  }
  return next;
}

function assertKnownFlags(args: string[], valueFlags: string[], boolFlags: string[]): void {
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!tok.startsWith('-')) {
      throw new Error(`参数错误：未识别的位置参数 "${tok}"。请使用 --help 查看用法。`);
    }
    if (valSet.has(tok)) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`参数错误：${tok} 缺少参数值。`);
      }
      i++;
      continue;
    }
    if (boolSet.has(tok)) {
      continue;
    }
    throw new Error(`参数错误：未知选项 "${tok}"（为防止误触发有副作用的 live-session 模式，已拒绝执行）。`);
  }
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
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
  assertKnownFlags(
    args,
    [
      '--project',
      '--out',
      '--out-md',
      '--dump-snapshot',
      '--provider',
      '--vendor',
      '--protocol',
      '--base-url',
      '--model',
      '--api-key-env',
    ],
    ['--json', '--ai'],
  );
  const projectPath = getArgValue(args, '--project');
  const outPath = getArgValue(args, '--out');
  const outMdPath = getArgValue(args, '--out-md');
  const dumpSnapshotPath = getArgValue(args, '--dump-snapshot');
  const asJson = args.includes('--json');
  const enableAi = args.includes('--ai');

  let snapshot;
  let formatValidationProblems = 0;
  let formatValidationWarnings = 0;
  let modeLabel = 'live-session';
  let projectRootDir: string | undefined;

  if (projectPath) {
    modeLabel = 'eprj3-readonly-stage';
    if (!asJson) {
      console.log(`[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ${resolve(projectPath)}`);
    }
    const loaded = await collectSnapshotFromEprj3(projectPath);
    snapshot = loaded.snapshot;
    projectRootDir = loaded.manifest.rootDir;
    formatValidationProblems = loaded.manifest.formatChecks.reduce((acc, c) => acc + c.problemCount, 0);
    formatValidationWarnings = loaded.manifest.formatChecks.reduce((acc, c) => acc + (c.warningCount ?? 0), 0);
  } else {
    const sessions = await listSessions(true);
    if (sessions.length === 0) {
      throw new Error('未检测到运行中的嘉立创EDA会话。请打开客户端，或使用 --project <path.eprj3> 无头只读模式扫描。');
    }
    const session = sessions[0];
    if (!asJson) {
      console.warn(
        '[OhmWatch] WARNING: 正在使用 live-session 模式直连活跃编辑窗口（getNetlist 可能触发编辑器自动编号并切换当前文档标签）；如需 100% 零副作用请使用 --project <dir>。',
      );
      console.log(`[OhmWatch] Connecting to live session ${session.sessionId} (${session.title})...`);
    }
    snapshot = await collectProjectSnapshot(session.sessionId);
  }

  if (dumpSnapshotPath) {
    writeFileEnsuringDir(dumpSnapshotPath, JSON.stringify(snapshot, null, 2));
  }

  const { findings: deterministicFindings, coverage } = runDeterministicAuditWithCoverage(snapshot, { projectRootDir });
  let semanticResult: SemanticAuditResult | undefined;
  let semanticError: string | null = null;

  if (enableAi) {
    try {
      const modelCfg = resolveSingleModelConfig(args);
      if (!asJson) {
        console.log(`[OhmWatch] Running Layer-2 Semantic Audit via ${modelCfg.vendor} (${modelCfg.model})...`);
      }
      semanticResult = await runSemanticAudit(snapshot, deterministicFindings, modelCfg);
    } catch (err) {
      // P1-41: AI failure degrades gracefully — deterministic Layer 1/1.5 findings and report are preserved!
      semanticError = err instanceof Error ? err.message : String(err);
      if (!asJson) {
        console.warn(`[OhmWatch] WARNING: Layer-2 AI Semantic Audit failed (${semanticError}); degrading to deterministic results.`);
      }
    }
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
      formatValidationWarnings,
      componentCount: snapshot.components.length,
      netCount: snapshot.nets.length,
      schDrcPassed: snapshot.schDrcPassed,
      schDrcStrictPassed: snapshot.schDrcStrictPassed,
      schDrcDegraded: snapshot.schDrcDegraded,
      schDrcItemCount: snapshot.schDrcItems.length,
      pcbDrcState: snapshot.pcbDrcState,
      pcbDrcApiFailures: snapshot.pcbDrcApiFailures,
      pcbDrcCount: snapshot.pcbDrcItems.length,
      coverage: snapshot.coverage,
    },
    semanticModel: semanticResult
      ? {
          vendor: semanticResult.vendor,
          model: semanticResult.model,
          durationMs: semanticResult.durationMs,
          acceptedCount: semanticResult.findings.length,
          hallucinationDroppedCount: semanticResult.hallucinationDroppedCount,
          unrelatedNetDroppedCount: semanticResult.unrelatedNetDroppedCount,
        }
      : null,
    semanticError,
    coverage,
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
    writeFileEnsuringDir(outPath, JSON.stringify(report, null, 2));
  }
  if (outMdPath) {
    writeFileEnsuringDir(outMdPath, renderScanMarkdown(report));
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
  const outProjectDir = getArgValue(args, '--out-project');
  const inPlace = args.includes('--in-place');

  if (inPlace) {
    throw new Error('安全限制 [IN_PLACE_DISABLED]：已禁用 --in-place 原地修改，OhmWatch 严禁原地改写工程。');
  }
  if (outProjectDir) {
    throw new Error('安全限制 [OUT_PROJECT_DISABLED]：已禁用 --out-project 自定义输出目录，以防覆盖或误删现有目录。');
  }

  throw new Error(
    'MIGRATION_REQUIRED：旧版无审批 `ohmwatch fix` 写入入口已在 V0.6.1 阶段 A 安全封堵。请使用只读 `ohmwatch scan`，或待阶段 B 审批闭环就绪后使用 `plan -> approve -> apply -> verify` 流程。',
  );
}

async function cmdPlan(args: string[]): Promise<void> {
  const projectPath = getArgValue(args, '--project');
  const scanId = getArgValue(args, '--scan');
  const asJson = args.includes('--json');
  if (!projectPath && !scanId) {
    throw new Error('请通过 --project <dir_or_eprj3> 或 --scan <SCAN_ID> 生成修复计划。');
  }
  const store = new WorkflowStore();
  const plan = await executePlanFix({ projectPath, scanId, store });
  if (asJson) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  console.log(`[OhmWatch] Plan Created: ${plan.planId}`);
  console.log(`[OhmWatch] Project: ${plan.projectId} | Source SHA-256: ${plan.sourceHash.slice(0, 16)}...`);
  console.log(`[OhmWatch] Plan Hash: ${plan.planHash.slice(0, 16)}... | Expires: ${plan.expiresAt}`);
  console.log(`[OhmWatch] Safe Operations (${plan.operations.length}, assign_designator only):`);
  for (const op of plan.operations) {
    console.log(`  - ${op.id}: ${op.componentId} (${op.expectedBefore} -> ${op.after})`);
  }
  if (plan.operations.length === 0) {
    console.log('  (NO_SAFE_OPERATION: 无可安全自动执行的位号分配项)');
  }
  console.log(`[OhmWatch] Manual Suggestions (${plan.manualSuggestions.length}):`);
  for (const s of plan.manualSuggestions) {
    console.log(`  * ${s}`);
  }
  console.log(`\n下一步（独立人工审批）：node src/index.ts approve --plan ${plan.planId}`);
}

async function cmdApprove(args: string[]): Promise<void> {
  if (args.includes('--yes') || args.includes('-y')) {
    throw new Error('安全限制 [NON_INTERACTIVE_APPROVAL_FORBIDDEN]：禁止使用 --yes/-y 跳过人工审批确认。');
  }
  const planId = getArgValue(args, '--plan');
  if (!planId) {
    throw new Error('请通过 --plan <PLAN_ID> 指定待审批的计划。');
  }
  if (!process.stdin.isTTY) {
    throw new Error('安全限制 [TTY_REQUIRED]：人工审批必须在交互式终端中由操作者手动确认。');
  }

  const store = new WorkflowStore();
  const plan = store.getPlan(planId);
  if (!plan) {
    throw new Error(`未找到计划：${planId}`);
  }
  assertValidPlanIntegrity(plan);

  console.log('\n=== OhmWatch 独立人工审批 ===');
  console.log(`Plan ID     : ${plan.planId}`);
  console.log(`Project     : ${plan.projectId} (${plan.projectPath})`);
  console.log(`Source Hash : ${plan.sourceHash}`);
  console.log(`Plan Hash   : ${plan.planHash}`);
  console.log(`Output Mode : 唯一隔离副本 (.ohmwatch-tmp/ohmwatch-fix-*)，绝不修改原工程`);
  console.log(`Operations  : ${plan.operations.length}`);
  for (const op of plan.operations) {
    console.log(`  + [${op.kind}] ${op.componentId}: ${op.expectedBefore} -> ${op.after}`);
  }

  const confirmPhrase = `APPROVE ${plan.planId.slice(0, 8)}`;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`\n请输入 "${confirmPhrase}" 批准，或输入 "REJECT" 拒绝：`)).trim();
    const actorId = userInfo().username || 'local-operator';
    if (answer === confirmPhrase) {
      const rec = recordHumanApproval(store, {
        plan,
        actorId,
        sessionId: `tty-${process.pid}`,
        decision: 'APPROVED',
      });
      console.log(`[OhmWatch] 已批准：approvalId=${rec.approvalId}，有效期至 ${rec.expiresAt}`);
      console.log(`下一步执行：node src/index.ts apply --plan ${plan.planId}`);
    } else {
      const rec = recordHumanApproval(store, {
        plan,
        actorId,
        sessionId: `tty-${process.pid}`,
        decision: 'REJECTED',
      });
      console.log(`[OhmWatch] 已拒绝：approvalId=${rec.approvalId}`);
    }
  } finally {
    rl.close();
  }
}

async function cmdApply(args: string[]): Promise<void> {
  const planId = getArgValue(args, '--plan');
  const asJson = args.includes('--json');
  if (!planId) {
    throw new Error('请通过 --plan <PLAN_ID> 指定已批准的计划。');
  }
  const store = new WorkflowStore();
  const run = await executeApplyFix({ planId, store });
  if (asJson) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  console.log(`[OhmWatch] Run ${run.runId} finished: state=${run.state}`);
  if (run.publishedOutputDir) {
    console.log(`[OhmWatch] Verified Isolated Output: ${run.publishedOutputDir}`);
  }
  if (run.verifyResult) {
    console.log(
      `[OhmWatch] Verify: status=${run.verifyResult.status} | sourceUnchanged=${run.verifyResult.sourceUnchanged} | resolved=${run.verifyResult.resolved.length} | new=${run.verifyResult.newFindings.length} | regressions=${run.verifyResult.regressions.length}`,
    );
  }
  if (run.state !== 'SUCCEEDED') {
    process.exitCode = 1;
  }
}

async function cmdVerify(args: string[]): Promise<void> {
  const runId = getArgValue(args, '--run');
  const asJson = args.includes('--json');
  if (!runId) {
    throw new Error('请通过 --run <RUN_ID> 查看复验结果。');
  }
  const store = new WorkflowStore();
  const run = store.getRun(runId);
  if (!run) {
    throw new Error(`未找到执行记录：${runId}`);
  }
  if (asJson) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  console.log(`[OhmWatch] Run: ${run.runId} | State: ${run.state} | Plan: ${run.planId}`);
  if (run.verifyResult) {
    console.log(JSON.stringify(run.verifyResult, null, 2));
  }
}

async function cmdCleanup(args: string[]): Promise<void> {
  assertKnownFlags(args, [], ['--json']);
  const asJson = args.includes('--json');
  const store = new WorkflowStore();
  const res = await executeCleanupOrphanedRuns({ store });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`[OhmWatch] Reclaimed ${res.cleanedRunIds.length} timed-out run(s): ${res.cleanedRunIds.join(', ') || 'none'}`);
}

function printUsage(): void {
  console.log(
    'Usage:\n' +
      '  node src/index.ts doctor\n' +
      '  node src/index.ts scan [--project <dir_or_eprj3>] [--ai] [--provider <qwen|deepseek|openai|gemini|anthropic|ollama>] [--model <name>] [--json] [--out <file.json>] [--out-md <file.md>]\n' +
      '  node src/index.ts plan --project <dir_or_eprj3> [--json]\n' +
      '  node src/index.ts approve --plan <PLAN_ID>\n' +
      '  node src/index.ts apply --plan <PLAN_ID> [--json]\n' +
      '  node src/index.ts verify --run <RUN_ID> [--json]\n' +
      '  node src/index.ts cleanup [--json]\n' +
      '  node src/index.ts bench [--config <.ohmwatch.models.json>] [--examples <examples>] [--out-dir <reports>]\n' +
      '  node src/index.ts mcp\n' +
      '  node src/index.ts --help | --version',
  );
}

async function main(): Promise<void> {
  const [cmd = '--help', ...rest] = process.argv.slice(2);
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    return;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(`ohmwatch v${TOOL_VERSION}`);
    return;
  }
  if (cmd === 'doctor') {
    await cmdDoctor();
  } else if (cmd === 'scan') {
    await cmdScan(rest);
  } else if (cmd === 'plan') {
    await cmdPlan(rest);
  } else if (cmd === 'approve') {
    await cmdApprove(rest);
  } else if (cmd === 'apply') {
    await cmdApply(rest);
  } else if (cmd === 'verify') {
    await cmdVerify(rest);
  } else if (cmd === 'cleanup') {
    await cmdCleanup(rest);
  } else if (cmd === 'fix') {
    await cmdFix(rest);
  } else if (cmd === 'bench') {
    await cmdBench(rest);
  } else if (cmd === 'mcp') {
    await startMcpStdioServer(TOOL_VERSION);
  } else {
    printUsage();
    throw new Error(`未知命令："${cmd}"。请使用 --help 查看可用命令。`);
  }
}

main().catch((err) => {
  console.error('[OhmWatch] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
