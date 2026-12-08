#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { userInfo } from 'node:os';
import { listSessions, resolveLcedaBinary } from './cli/lceda.ts';
import { collectProjectSnapshot, type ProjectSnapshot } from './collector/lcedaCollector.ts';
import { collectSnapshotFromProject, isEproArchivePath } from './collector/eproImporter.ts';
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
import {
  ALL_FIX_OPERATION_KINDS,
  formatOperationSummary,
  isFixOperationKind,
  type FixOperationKind,
} from './fixer/operations.ts';
import { isSupportedPassivePackage, type PassivePackage } from './fixer/passiveCatalog.ts';
import {
  ALL_BOARD_PRESETS,
  BUILTIN_BOARD_PRESETS,
  clonePresetPolicy,
  isBoardPresetName,
  loadEffectiveBoardPolicy,
  profileBoardFromSnapshot,
  validateBoardPolicy,
  type BoardPresetName,
} from './policy/boardPolicy.ts';
import {
  assertValidPlanIntegrity,
  executeInteractiveDatasheetApproval,
  recordHumanApproval,
  WorkflowStore,
} from './security/approval.ts';
import { validateProjectDatasheetProfile } from './datasheet/specs.ts';
import {
  findUncoveredActiveIcs,
  renderDatasheetExtractionPrompt,
  validateDatasheetDraft,
} from './datasheet/draftValidator.ts';
import { resolveTrustedProjectPath } from './security/pathGuard.ts';
import { runPlannedAgent } from './agent/executor.ts';
import {
  ControlledLLMGateway,
  createLlmProviderFromEnv,
  runControlledSemanticReview,
} from './llm/provider.ts';
import { startMcpStdioServer } from './mcp/server.ts';
import { renderScanMarkdown } from './report/markdown.ts';

export const TOOL_VERSION = '0.7.0';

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
      '--policy',
      '--preset',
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
  const policyPath = getArgValue(args, '--policy');
  const presetRaw = getArgValue(args, '--preset');
  const asJson = args.includes('--json');
  const enableAi = args.includes('--ai');
  let presetName: BoardPresetName | undefined;
  if (presetRaw) {
    if (!isBoardPresetName(presetRaw.trim())) {
      throw new Error(`参数错误：未知 --preset "${presetRaw}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
    }
    presetName = presetRaw.trim() as BoardPresetName;
  }
  if (enableAi) {
    throw new Error(
      '安全限制 [LEGACY_LLM_PATH_DISABLED]：旧版 scan --ai 直接真实模型网络出口已停用，防止绕过 ControlledLLMGateway 策略、预算与审计。请运行不带 --ai 的确定性 scan，或等待 Phase 4.3.3 受控 AI 语义审查。',
    );
  }

  let snapshot;
  let formatValidationProblems = 0;
  let formatValidationWarnings = 0;
  let modeLabel = 'live-session';
  let projectRootDir: string | undefined;

  if (projectPath) {
    const isArchive = isEproArchivePath(projectPath);
    modeLabel = isArchive ? 'epro-readonly-stage' : 'eprj3-readonly-stage';
    if (!asJson) {
      console.log(
        isArchive
          ? `[OhmWatch] Loading .epro/.epro2 archive (read-only isolated headless import): ${resolve(projectPath)}`
          : `[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ${resolve(projectPath)}`,
      );
    }
    const loaded = await collectSnapshotFromProject(projectPath);
    snapshot = loaded.snapshot;
    projectRootDir = loaded.projectRootDir;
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

  const resolvedPolicy = loadEffectiveBoardPolicy({
    projectPath: projectPath ?? projectRootDir,
    explicitPolicyPath: policyPath,
    presetName,
  });
  const { findings: deterministicFindings, coverage } = runDeterministicAuditWithCoverage(snapshot, {
    projectRootDir,
    policy: resolvedPolicy.policy,
  });
  const uncoveredIcs = findUncoveredActiveIcs(snapshot, { projectRootDir });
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
    uncoveredIcs,
    activePolicy: resolvedPolicy,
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
  if (resolvedPolicy.source !== 'default' || (coverage.waivedFindings?.length ?? 0) > 0) {
    const p = resolvedPolicy.policy;
    console.log(
      `[OhmWatch] Active Policy: source=${resolvedPolicy.source}${resolvedPolicy.policyPath ? ` (${resolvedPolicy.policyPath})` : ` (${resolvedPolicy.presetName ?? p.preset ?? 'custom'})`} | derate=${p.rules.capDeratingFactor}x | i2c=${p.rules.i2cPullupPolicy} | smtExt=${p.rules.smtExtendedCheck} | waived=${coverage.waivedFindings?.length ?? 0}`,
    );
    for (const w of coverage.waivedFindings ?? []) {
      console.log(`  [WAIVED] ${w.ruleId} (${w.waiver.target}) — 理由: ${w.waiver.reason}`);
    }
  }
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

  if (uncoveredIcs.length > 0) {
    console.log(
      `\n[OhmWatch] Uncovered Active ICs (${uncoveredIcs.length}, not in 27 builtin or approved datasheets):`,
    );
    for (const g of uncoveredIcs) {
      console.log(`  - ${g.designator} (${g.partNumber}, ${g.pinCount} pins) -> ${g.suggestedFileName}`);
    }
    console.log('  Tip: 运行 `node src/index.ts datasheet gaps --project <path>` 生成 AI 读原厂 PDF 建库提示词。');
  }
}

async function cmdBench(_args: string[]): Promise<void> {
  throw new Error(
    '安全限制 [LEGACY_LLM_PATH_DISABLED]：旧版 bench CLI 直接真实模型网络出口已停用，防止绕过 ControlledLLMGateway 策略、预算与审计。',
  );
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
  assertKnownFlags(args, ['--project', '--scan', '--kinds', '--exclude', '--pkg', '--policy', '--preset'], ['--json']);
  const projectPath = getArgValue(args, '--project');
  const scanId = getArgValue(args, '--scan');
  const kindsRaw = getArgValue(args, '--kinds');
  const excludeRaw = getArgValue(args, '--exclude');
  const pkgRaw = getArgValue(args, '--pkg');
  const policyPath = getArgValue(args, '--policy');
  const presetRaw = getArgValue(args, '--preset');
  const asJson = args.includes('--json');
  if (!projectPath && !scanId) {
    throw new Error('请通过 --project <dir_or_eprj3> 或 --scan <SCAN_ID> 生成修复计划。');
  }
  let presetName: BoardPresetName | undefined;
  if (presetRaw) {
    if (!isBoardPresetName(presetRaw.trim())) {
      throw new Error(`参数错误：未知 --preset "${presetRaw}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
    }
    presetName = presetRaw.trim() as BoardPresetName;
  }

  let allowedKinds: FixOperationKind[] | undefined;
  if (kindsRaw) {
    const parsed = kindsRaw.split(',').map((s) => s.trim()).filter(Boolean);
    for (const k of parsed) {
      if (!isFixOperationKind(k)) {
        throw new Error(
          `参数错误：未知 --kinds 值 "${k}"。合法值：${ALL_FIX_OPERATION_KINDS.join(', ')}`,
        );
      }
    }
    allowedKinds = parsed as FixOperationKind[];
  }

  const excludeOperationIds = excludeRaw
    ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  let preferredPackage: PassivePackage | undefined;
  if (pkgRaw) {
    if (!isSupportedPassivePackage(pkgRaw.trim())) {
      throw new Error(`参数错误：--pkg 仅支持 0402 / 0603 / 0805（收到 "${pkgRaw}"）。`);
    }
    preferredPackage = pkgRaw.trim() as PassivePackage;
  }

  const trustedProjectPath = projectPath ? resolveTrustedProjectPath(projectPath.trim()).realPath : undefined;
  const store = new WorkflowStore(undefined, trustedProjectPath ? { projectPath: trustedProjectPath } : undefined);
  const plan = await executePlanFix({
    projectPath: trustedProjectPath ?? projectPath,
    scanId,
    store,
    allowedKinds,
    excludeOperationIds,
    preferredPackage,
    policyPath,
    presetName,
  });
  if (asJson) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  console.log(`[OhmWatch] Plan Created: ${plan.planId} (policy=${plan.policyVersion})`);
  console.log(`[OhmWatch] Project: ${plan.projectId} | Source SHA-256: ${plan.sourceHash.slice(0, 16)}...`);
  if (plan.packageInfo) {
    console.log(
      `[OhmWatch] Passive Package: ${plan.packageInfo.package} (source=${plan.packageInfo.source}, 0402=${plan.packageInfo.counts['0402']}, 0603=${plan.packageInfo.counts['0603']}, 0805=${plan.packageInfo.counts['0805']})`,
    );
  }
  console.log(`[OhmWatch] Plan Hash: ${plan.planHash.slice(0, 16)}... | Expires: ${plan.expiresAt}`);
  console.log(`[OhmWatch] Safe Operations (${plan.operations.length}):`);
  for (const op of plan.operations) {
    console.log(`  - ${formatOperationSummary(op)}`);
  }
  if (plan.operations.length === 0) {
    console.log('  (NO_SAFE_OPERATION: 无可安全自动执行的一档修复项)');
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
    console.log(`  + ${formatOperationSummary(op)}`);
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
  assertKnownFlags(args, ['--plan'], ['--json', '--export-epro2', '--export-png']);
  const planId = getArgValue(args, '--plan');
  const asJson = args.includes('--json');
  const exportEpro2 = args.includes('--export-epro2');
  const exportPng = args.includes('--export-png');
  if (!planId) {
    throw new Error('请通过 --plan <PLAN_ID> 指定已批准的计划。');
  }
  const store = new WorkflowStore();
  const run = await executeApplyFix({ planId, store, exportEpro2, exportPng });
  if (asJson) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  console.log(`[OhmWatch] Run ${run.runId} finished: state=${run.state}`);
  if (run.publishedOutputDir) {
    console.log(`[OhmWatch] Verified Isolated Output: ${run.publishedOutputDir}`);
  }
  if (run.exportedEpro2Path) {
    console.log(`[OhmWatch] Exported .epro2 Archive : ${run.exportedEpro2Path}`);
  }
  if (run.exportedPngPaths && run.exportedPngPaths.length > 0) {
    console.log(`[OhmWatch] Exported Schematic PNGs : ${run.exportedPngPaths.join(', ')}`);
  }
  if (run.verifyResult) {
    console.log(
      `[OhmWatch] Verify: status=${run.verifyResult.status} | sourceUnchanged=${run.verifyResult.sourceUnchanged} | resolved=${run.verifyResult.resolved.length} | new=${run.verifyResult.newFindings.length} | regressions=${run.verifyResult.regressions.length}`,
    );
    if (run.verifyResult.pcbSyncNote) {
      console.log(`[OhmWatch] PCB Sync Notice: ${run.verifyResult.pcbSyncNote}`);
    }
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

async function cmdDatasheet(args: string[]): Promise<void> {
  const subcmd = args[0];
  const rest = args.slice(1);
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log(
      'Usage:\n' +
        '  node src/index.ts datasheet gaps     --project <dir_or_epro2> [--json]\n' +
        '  node src/index.ts datasheet validate --file <datasheets/chip.json> [--project <dir_or_epro2>] [--strict-quotes] [--json]\n' +
        '  node src/index.ts datasheet approve  --project <dir_or_eprj3> --profile <profileId> --document <pdf_path> [--source <docSource>] [--revision <docRevision>]\n' +
        '  node src/index.ts datasheet revoke   --project <dir_or_eprj3> --profile <profileId> --document <pdf_path> [--source <docSource>] [--revision <docRevision>]\n' +
        '\n' +
        'Security:\n' +
        '  - `gaps` and `validate` are 100% read-only and never modify the project.\n' +
        '  - `approve` / `revoke` require interactive TTY; --yes / -y is strictly forbidden.\n' +
        '  - Real datasheet file SHA-256 is computed from disk and bound to HMAC-SHA256-protected approval records.',
    );
    return;
  }

  if (subcmd === 'gaps') {
    assertKnownFlags(rest, ['--project'], ['--json']);
    const projectPath = getArgValue(rest, '--project');
    const asJson = rest.includes('--json');
    if (!projectPath) {
      throw new Error('参数错误：请通过 --project <dir_or_epro2> 指定待检查的工程。');
    }
    const loaded = await collectSnapshotFromProject(projectPath);
    const gaps = findUncoveredActiveIcs(loaded.snapshot, { projectRootDir: loaded.projectRootDir });
    if (asJson) {
      console.log(JSON.stringify({ project: loaded.snapshot.projectName, uncoveredCount: gaps.length, gaps }, null, 2));
      return;
    }
    console.log(`[OhmWatch] Project: ${loaded.snapshot.projectName} | Uncovered Active ICs: ${gaps.length}`);
    if (gaps.length === 0) {
      console.log('  所有主动 IC 均已被内置 27 款或已审批规格书覆盖。');
      return;
    }
    for (const g of gaps) {
      console.log(`\n- ${g.designator} | ${g.partNumber} (${g.footprint ?? '-'}, ${g.pinCount} pins)`);
      console.log(`  Suggested File: ${g.suggestedFileName}`);
      console.log('  --- 复制给 AI 客户端（附带原厂 PDF 手册）---');
      console.log(renderDatasheetExtractionPrompt(g));
    }
    return;
  }

  if (subcmd === 'validate') {
    assertKnownFlags(rest, ['--file', '--project'], ['--strict-quotes', '--json']);
    const filePath = getArgValue(rest, '--file');
    const projectPath = getArgValue(rest, '--project');
    const strictQuotes = rest.includes('--strict-quotes');
    const asJson = rest.includes('--json');
    if (!filePath) {
      throw new Error('参数错误：请通过 --file <datasheets/chip.json> 指定待校验的规格书草案文件。');
    }
    const absFile = resolve(filePath);
    if (!existsSync(absFile)) {
      throw new Error(`未找到规格书草案文件：${absFile}`);
    }
    const parsed = JSON.parse(readFileSync(absFile, 'utf-8'));
    const items = Array.isArray(parsed) ? parsed : [parsed];

    let snapshot: ProjectSnapshot | undefined;
    if (projectPath) {
      const loaded = await collectSnapshotFromProject(projectPath);
      snapshot = loaded.snapshot;
    }

    const results = items.map((item) =>
      validateDatasheetDraft({ rawProfile: item, snapshot, strictQuotes }),
    );
    const allOk = results.every((r) => r.ok);

    if (asJson) {
      console.log(JSON.stringify({ ok: allOk, file: absFile, results }, null, 2));
      if (!allOk) process.exitCode = 1;
      return;
    }

    console.log(`[OhmWatch] Datasheet Draft Validation: ${allOk ? 'PASS' : 'FAIL'} (${absFile})`);
    for (const r of results) {
      console.log(`\n  Profile: ${r.profileId ?? '(invalid)'} | Status: ${r.ok ? 'PASS' : 'FAIL'}`);
      for (const e of r.errors) console.log(`    [ERROR] ${e}`);
      for (const w of r.warnings) console.log(`    [WARN]  ${w}`);
      if (r.matchedComponents.length > 0) {
        console.log(
          `    Matched Board Components: ${r.matchedComponents.map((c) => `${c.designator}(${c.partNumber}, ${c.pinCount}p)`).join(', ')}`,
        );
      }
      for (const pm of r.pinRuleMatches) {
        const hitStr =
          pm.matchedPins.length > 0
            ? pm.matchedPins.map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})=${p.net}`).join(', ')
            : '0 pins matched (CHECK REGEX!)';
        console.log(`    PinRule ${pm.ruleCode} (/${pm.pinNameRegex}/): ${hitStr}`);
      }
      if (r.dryRunFindings.length > 0) {
        console.log(`    Dry-Run Preview Findings (${r.dryRunFindings.length}):`);
        for (const f of r.dryRunFindings) {
          console.log(`      * [${f.severity.toUpperCase()}] ${f.ruleId}: ${f.title}`);
        }
      }
    }
    if (!allOk) process.exitCode = 1;
    return;
  }

  if (subcmd !== 'approve' && subcmd !== 'revoke') {
    throw new Error(`参数错误：未知 datasheet 子命令 "${subcmd}"（仅支持 gaps、validate、approve 或 revoke）。`);
  }
  if (rest.includes('--yes') || rest.includes('-y')) {
    throw new Error('安全限制 [NON_INTERACTIVE_APPROVAL_FORBIDDEN]：禁止使用 --yes/-y 跳过 Datasheet 人工审批确认。');
  }
  assertKnownFlags(rest, ['--project', '--profile', '--document', '--source', '--revision'], []);

  const rawProject = getArgValue(rest, '--project');
  const rawProfileId = getArgValue(rest, '--profile');
  const rawDocument = getArgValue(rest, '--document');
  const rawSource = getArgValue(rest, '--source');
  const rawRevision = getArgValue(rest, '--revision');

  if (!rawProject || !rawProject.trim()) {
    throw new Error('参数错误：必须提供 --project <项目路径>。');
  }
  if (!rawProfileId || !rawProfileId.trim()) {
    throw new Error('参数错误：必须提供 --profile <profileId>。');
  }
  if (!rawDocument || !rawDocument.trim()) {
    throw new Error('参数错误：必须提供 --document <规格书PDF路径>。');
  }
  if (process.stdin.isTTY !== true) {
    throw new Error('安全限制 [TTY_REQUIRED]：stdin 非交互式终端（禁止管道或重定向输入），Datasheet 人工审批必须在真实交互终端中执行。');
  }
  if (process.stdout.isTTY !== true) {
    throw new Error('安全限制 [TTY_REQUIRED]：stdout 非交互式终端（禁止重定向输出），审批摘要必须真实展示在交互终端中。');
  }

  // Resolve trusted project path FIRST, then construct WorkflowStore enforcing physical stateDir isolation
  const { realPath: trustedProjectPath } = resolveTrustedProjectPath(rawProject.trim());
  const store = new WorkflowStore(undefined, { projectPath: trustedProjectPath });

  const dsDir = join(trustedProjectPath, 'datasheets');
  if (!existsSync(dsDir)) {
    throw new Error(`项目中未找到 datasheets 目录：${dsDir}`);
  }
  const targetProfileId = rawProfileId.trim();
  let matchedProfile: Record<string, unknown> | null = null;
  for (const fn of readdirSync(dsDir).sort()) {
    if (!fn.toLowerCase().endsWith('.json')) continue;
    const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).profileId === targetProfileId) {
        const checked = validateProjectDatasheetProfile(item);
        if (!checked.ok) {
          throw new Error(`安全拒绝 [INVALID_DATASHEET_PROFILE]：Profile "${targetProfileId}" 未通过安全校验（${checked.reason}）。`);
        }
        matchedProfile = item as Record<string, unknown>;
        break;
      }
    }
    if (matchedProfile) break;
  }
  if (!matchedProfile) {
    throw new Error(`未在 ${dsDir} 中找到 profileId="${targetProfileId}"。`);
  }

  const res = await executeInteractiveDatasheetApproval({
    store,
    projectPath: trustedProjectPath,
    profile: matchedProfile,
    documentPath: rawDocument.trim(),
    documentSource: rawSource?.trim(),
    documentRevision: rawRevision?.trim(),
    decision: subcmd === 'revoke' ? 'REVOKED' : 'APPROVED',
    nonInteractiveYes: false,
  });
  if (res.record) {
    console.log(
      `[OhmWatch] 已记录 Datasheet ${res.decision}：approvalId=${res.record.approvalId} | keyProtection=${res.record.keyProtection}`,
    );
  } else {
    console.log(`[OhmWatch] 已取消/拒绝 Datasheet 审批（decision=${res.decision}，未生成 APPROVED 记录）。`);
    process.exitCode = 1;
  }
}

function printAgentUsage(): void {
  console.log(
    'Usage:\n' +
      '  node src/index.ts agent --project <dir_or_eprj3> --task "<review task>" [--json]\n' +
      '\n' +
      'Options:\n' +
      '  --project <path>   Trusted .eprj3 file or project directory (validated by PathGuard)\n' +
      '  --task <text>      Circuit review task description\n' +
      '  --json             Output raw PlannedAgentResult as JSON\n' +
      '  --help, -h         Show this help message\n' +
      '\n' +
      'Security:\n' +
      '  Read-only deterministic Planned Agent Workflow only (explicitFixPlanRequested=false, enableAiReview=false).',
  );
}

async function cmdAgent(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printAgentUsage();
    return;
  }

  assertKnownFlags(args, ['--project', '--task'], ['--json']);

  let projectCount = 0;
  let taskCount = 0;
  let jsonCount = 0;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--project') {
      projectCount++;
      i++;
    } else if (tok === '--task') {
      taskCount++;
      i++;
    } else if (tok === '--json') {
      jsonCount++;
    }
  }
  if (projectCount > 1) {
    throw new Error('参数错误：--project 选项重复指定。');
  }
  if (taskCount > 1) {
    throw new Error('参数错误：--task 选项重复指定。');
  }
  if (jsonCount > 1) {
    throw new Error('参数错误：--json 选项重复指定。');
  }

  const rawProject = getArgValue(args, '--project');
  if (!rawProject || !rawProject.trim()) {
    throw new Error('参数错误：agent 命令必须提供 --project <项目路径>。');
  }
  const rawTask = getArgValue(args, '--task');
  if (!rawTask || !rawTask.trim()) {
    throw new Error('参数错误：agent 命令必须提供 --task "<审查任务>"。');
  }
  const asJson = args.includes('--json');

  // Enforce existing PathGuard & OHMWATCH_ALLOWED_ROOTS / cwd trusted root policy AND physical stateDir isolation BEFORE creating WorkflowStore
  const { realPath: trustedProjectPath } = resolveTrustedProjectPath(rawProject.trim());
  const store = new WorkflowStore(undefined, { projectPath: trustedProjectPath });

  const result = await runPlannedAgent({
    projectPath: trustedProjectPath,
    task: rawTask.trim(),
    store,
    explicitFixPlanRequested: false,
    enableAiReview: false,
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[OhmWatch] Agent State: ${result.state} | Completeness: ${result.completeness} | Duration: ${result.durationMs}ms`,
    );
    console.log(
      `[OhmWatch] Task: ${result.taskId} | Plan: ${result.planId}${result.authorizedProjectId ? ` | Project: ${result.authorizedProjectId}` : ''}${result.scanId ? ` | Scan: ${result.scanId}` : ''}`,
    );
    console.log(`[OhmWatch] Deterministic Findings: ${result.deterministicFindingCount}`);
    if (result.topologicalOrder.length > 0) {
      const stepsSummary = result.topologicalOrder
        .map((id) => `${id}=${result.stepResults[id]?.status ?? 'UNKNOWN'}`)
        .join(' -> ');
      console.log(`[OhmWatch] Steps: ${stepsSummary}`);
    }
    if (result.degradedReasons.length > 0) {
      console.log(`[OhmWatch] Degraded Reasons: ${result.degradedReasons.join('; ')}`);
    }
    if (result.errorCode || result.errorMessage) {
      console.log(
        `[OhmWatch] Error: [${result.errorCode ?? 'ERROR'}] ${result.errorMessage ?? 'Execution did not succeed.'}`,
      );
    }
    console.log(`[OhmWatch] Summary: ${result.summaryText}`);
  }

  if (result.state !== 'SUCCEEDED') {
    process.exitCode = 1;
  }
}

async function cmdLlm(args: string[]): Promise<void> {
  const subcmd = args[0];
  const rest = args.slice(1);
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log(
      'Usage:\n' +
        '  node src/index.ts llm smoke --enable-ai-review [--json]\n' +
        '  node src/index.ts llm review --project <dir_or_eprj3> --enable-ai-review [--json] [--out <file.json>]\n' +
        '\n' +
        'Security:\n' +
        '  - Disabled by default; --enable-ai-review must be passed explicitly.\n' +
        '  - Strictly read-only (zero tools, zero FixPlan, zero project modifications); every candidate passes Evidence Validator.\n' +
        '  - API key & trusted custom endpoint are read strictly from runtime env vars (never CLI args or project files).',
    );
    return;
  }
  if (subcmd === 'smoke') {
    assertKnownFlags(rest, [], ['--enable-ai-review', '--json']);

    const enableAiReview = rest.includes('--enable-ai-review');
    const asJson = rest.includes('--json');

    const store = new WorkflowStore();
    const gateway = new ControlledLLMGateway({
      enableAiReview,
      provider: () => createLlmProviderFromEnv(),
      store,
    });

    const runId = `llmsmoke_${Date.now().toString(36)}`;
    const result = await gateway.invoke({
      runId,
      taskLabel: 'Phase 4.3.1 Controlled LLM Provider Smoke Test',
      untrustedData: {
        probe: 'ohmwatch-phase4.3.1-smoke',
        instruction: 'Return minimal JSON confirming connectivity.',
      },
    });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!result.executed) {
      console.log('[OhmWatch] LLM Gateway disabled by default (pass --enable-ai-review to run real provider smoke test).');
    } else if (result.output) {
      console.log(
        `[OhmWatch] LLM Smoke OK | provider=${result.output.providerId} | model=${result.output.model} | trustLevel=${result.output.trustLevel} | validationStatus=${result.output.validationStatus} | latency=${result.output.latencyMs}ms | responseHash=${result.output.responseHash}`,
      );
    }
    return;
  }

  if (subcmd === 'review') {
    assertKnownFlags(rest, ['--project', '--out'], ['--enable-ai-review', '--json']);
    const rawProject = getArgValue(rest, '--project');
    const outPath = getArgValue(rest, '--out');
    const enableAiReview = rest.includes('--enable-ai-review');
    const asJson = rest.includes('--json');

    if (!rawProject || !rawProject.trim()) {
      throw new Error('参数错误：llm review 必须提供 --project <dir_or_eprj3>。');
    }

    const { realPath: trustedProjectPath } = resolveTrustedProjectPath(rawProject.trim());
    const store = new WorkflowStore(undefined, { projectPath: trustedProjectPath });
    const loaded = await collectSnapshotFromProject(trustedProjectPath);
    const { findings: deterministicFindings } = runDeterministicAuditWithCoverage(loaded.snapshot, {
      projectRootDir: loaded.projectRootDir,
    });

    const reviewResult = await runControlledSemanticReview({
      enableAiReview,
      snapshot: loaded.snapshot,
      deterministicFindings,
      store,
    });

    if (outPath) {
      writeFileEnsuringDir(outPath, JSON.stringify(reviewResult, null, 2));
    }

    if (asJson) {
      console.log(JSON.stringify(reviewResult, null, 2));
      return;
    }

    console.log(
      `[OhmWatch] Controlled Review | project=${reviewResult.project.name} | det=${reviewResult.deterministic.count} | payload=${reviewResult.projection.payloadBytes}B (comps=${reviewResult.projection.includedComponents}/${reviewResult.projection.totalComponents}, nets=${reviewResult.projection.includedNets}/${reviewResult.projection.totalNets}, truncated=${reviewResult.projection.truncated})`,
    );
    if (!reviewResult.executed) {
      console.log('[OhmWatch] AI Semantic Review disabled by default (pass --enable-ai-review to run via ControlledLLMGateway).');
      return;
    }
    console.log(
      `[OhmWatch] LLM Gateway | provider=${reviewResult.gateway?.providerId} | model=${reviewResult.gateway?.model} | latency=${reviewResult.gateway?.latencyMs}ms | tokens=${reviewResult.gateway?.usage.inputTokens ?? '?'}/${reviewResult.gateway?.usage.outputTokens ?? '?'}`,
    );
    console.log(
      `[OhmWatch] Evidence Validator | raw=${reviewResult.semantic.rawCandidateCount} | accepted=${reviewResult.semantic.acceptedCount} | droppedHallucination=${reviewResult.semantic.hallucinationDroppedCount} | droppedUnrelatedNet=${reviewResult.semantic.unrelatedNetDroppedCount} | droppedDuplicate=${reviewResult.semantic.duplicateDroppedCount}${reviewResult.semantic.parseError ? ` | parseError=${reviewResult.semantic.parseError}` : ''}`,
    );
    for (const f of reviewResult.semantic.verifiedFindings) {
      console.log(`\n  [${f.severity.toUpperCase()} | ${f.validationLevel}/${f.evidenceStatus}] ${f.ruleId} - ${f.title}`);
      if (f.designators.length > 0) console.log(`    Devices: ${f.designators.join(', ')}`);
      if (f.nets.length > 0) console.log(`    Nets/Pins: ${f.nets.join(', ')}`);
      console.log(`    Evidence: ${f.evidence}`);
      console.log(`    Suggestion: ${f.suggestion}`);
    }
    return;
  }

  throw new Error(`参数错误：未知 llm 子命令 "${subcmd}"（仅支持 smoke 或 review）。`);
}

async function cmdPolicy(args: string[]): Promise<void> {
  const subcmd = args[0];
  const rest = args.slice(1);
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log(
      'Usage:\n' +
        '  node src/index.ts policy presets [--json]\n' +
        '  node src/index.ts policy init --project <dir_or_epro2> [--preset <name>] [--out <ohmwatch.policy.json>] [--json]\n' +
        '  node src/index.ts policy validate --file <ohmwatch.policy.json> [--json]\n' +
        '\n' +
        `Built-in Presets: ${ALL_BOARD_PRESETS.join(', ')}\n` +
        'Safety: Fatal hardware safety floor rules cannot be globally disabled; scoped per-device/per-net waivers require an explicit reason.',
    );
    return;
  }

  if (subcmd === 'presets') {
    assertKnownFlags(rest, [], ['--json']);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(BUILTIN_BOARD_PRESETS, null, 2));
      return;
    }
    console.log('[OhmWatch] Built-in Board Policy Presets:');
    for (const name of ALL_BOARD_PRESETS) {
      const p = BUILTIN_BOARD_PRESETS[name];
      console.log(`  - ${name}: ${p.description}`);
      console.log(
        `      rules: derate=${p.rules.capDeratingFactor}x, i2c=${p.rules.i2cPullupPolicy}, smtExt=${p.rules.smtExtendedCheck} | autofix: pkg=${p.autofix.preferredPackage}, i2c=${p.autofix.i2cPullupValue}, mode=${p.autofix.placementMode}`,
      );
    }
    return;
  }

  if (subcmd === 'init') {
    assertKnownFlags(rest, ['--project', '--preset', '--out'], ['--json']);
    const projectPath = getArgValue(rest, '--project');
    const presetRaw = getArgValue(rest, '--preset');
    const outPath = getArgValue(rest, '--out');
    const asJson = rest.includes('--json');

    let presetName: BoardPresetName | undefined;
    if (presetRaw) {
      if (!isBoardPresetName(presetRaw.trim())) {
        throw new Error(`参数错误：未知 --preset "${presetRaw}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
      }
      presetName = presetRaw.trim() as BoardPresetName;
    }

    let recommendation;
    if (projectPath) {
      const loaded = await collectSnapshotFromProject(projectPath);
      recommendation = profileBoardFromSnapshot(loaded.snapshot);
    }
    const finalPolicy = presetName
      ? clonePresetPolicy(presetName)
      : recommendation?.suggestedPolicy ?? clonePresetPolicy('mcu-mainboard');

    if (outPath) {
      writeFileEnsuringDir(outPath, JSON.stringify(finalPolicy, null, 2) + '\n');
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            recommendedPreset: recommendation?.recommendedPreset ?? finalPolicy.preset,
            reasons: recommendation?.reasons ?? [],
            signals: recommendation?.signals ?? null,
            writtenPath: outPath ? resolve(outPath) : null,
            policy: finalPolicy,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (recommendation) {
      console.log(
        `[OhmWatch] Board Profile Recommendation: ${recommendation.recommendedPreset} (maxV=${recommendation.signals.maxVoltage ?? 'unknown'}, ICs=${recommendation.signals.activeIcCount}, pkg=${recommendation.signals.dominantPackage})`,
      );
      for (const r of recommendation.reasons) console.log(`  * ${r}`);
    }
    if (outPath) {
      console.log(`[OhmWatch] Policy written to: ${resolve(outPath)}`);
    } else {
      console.log(JSON.stringify(finalPolicy, null, 2));
    }
    return;
  }

  if (subcmd === 'validate') {
    assertKnownFlags(rest, ['--file'], ['--json']);
    const filePath = getArgValue(rest, '--file');
    const asJson = rest.includes('--json');
    if (!filePath) {
      throw new Error('参数错误：请通过 --file <ohmwatch.policy.json> 指定待校验的策略文件。');
    }
    const abs = resolve(filePath);
    if (!existsSync(abs)) {
      throw new Error(`未找到策略文件：${abs}`);
    }
    const parsed = JSON.parse(readFileSync(abs, 'utf-8'));
    const res = validateBoardPolicy(parsed);
    if (asJson) {
      console.log(JSON.stringify({ file: abs, ...res }, null, 2));
    } else {
      console.log(`[OhmWatch] Policy Validation: ${res.ok ? 'PASS' : 'FAIL'} (${abs})`);
      for (const e of res.errors) console.log(`  [ERROR] ${e}`);
      if (res.ok && res.policy) {
        const p = res.policy;
        console.log(
          `  Summary: preset=${p.preset ?? 'custom'} | derate=${p.rules.capDeratingFactor}x | i2c=${p.rules.i2cPullupPolicy} | smtExt=${p.rules.smtExtendedCheck} | autofix=(${p.autofix.allowedKinds.join(',')}; pkg=${p.autofix.preferredPackage}; i2c=${p.autofix.i2cPullupValue}; mode=${p.autofix.placementMode}) | waivers=${p.waivers?.length ?? 0}`,
        );
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`参数错误：未知 policy 子命令 "${subcmd}"（仅支持 presets、init 或 validate）。`);
}

function printUsage(): void {
  console.log(
    'Usage:\n' +
      '  node src/index.ts doctor\n' +
      '  node src/index.ts policy presets | init --project <path> [--preset <name>] [--out <file>] | validate --file <file>\n' +
      '  node src/index.ts scan [--project <dir|.eprj3|.epro|.epro2>] [--policy <file>] [--preset <name>] [--json] [--out <file.json>] [--out-md <file.md>]\n' +
      '  node src/index.ts datasheet gaps --project <path> | validate --file <json> [--project <path>] [--strict-quotes] | approve/revoke ...\n' +
      '  node src/index.ts plan --project <dir_or_eprj3> [--policy <file>] [--preset <name>] [--kinds <list>] [--exclude <list>] [--pkg <0402|0603|0805>] [--json]\n' +
      '  node src/index.ts approve --plan <PLAN_ID>\n' +
      '  node src/index.ts apply --plan <PLAN_ID> [--export-epro2] [--export-png] [--json]\n' +
      '  node src/index.ts verify --run <RUN_ID> [--json]\n' +
      '  node src/index.ts cleanup [--json]\n' +
      '  node src/index.ts agent --project <dir_or_eprj3> --task "<review task>" [--json]\n' +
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
  } else if (cmd === 'policy') {
    await cmdPolicy(rest);
  } else if (cmd === 'agent') {
    await cmdAgent(rest);
  } else if (cmd === 'llm') {
    await cmdLlm(rest);
  } else if (cmd === 'scan') {
    await cmdScan(rest);
  } else if (cmd === 'plan') {
    await cmdPlan(rest);
  } else if (cmd === 'approve') {
    await cmdApprove(rest);
  } else if (cmd === 'datasheet') {
    await cmdDatasheet(rest);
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
