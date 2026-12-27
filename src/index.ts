#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { getVendorPreset } from './llm/vendorRegistry.ts';
import { closeHeadlessSessions } from './cli/lceda.ts';
import { cleanupActiveStages } from './security/workspace.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { runPlannedAgent } from './agent/executor.ts';
import { runDualEngineHardwareReview } from './ai/dualEngineReview.ts';
import { buildInvestigationPacket } from './ai/investigationPacket.ts';
import { buildCircuitContext } from './analyzer/circuitContext.ts';
import { runDeterministicAuditWithCoverage, type AuditFinding, type Severity } from './analyzer/rules.ts';
import { schematicDrcLabel } from './analyzer/reviewStatus.ts';
import { executeApplyFix, executeCleanupOrphanedRuns } from './application/applyFix.ts';
import { executePlanFix } from './application/planFix.ts';
import { executeScan } from './application/scan.ts';
import { renderCorpusReportMarkdown, runCorpusCalibration } from './bench/corpusCalibrator.ts';
import { assertKnownFlags, getArgValue, getBoundedIntegerArg } from './cli/args.ts';
import { listSessions, selectInteractiveSession } from './cli/lceda.ts';
import { executeDoctor } from './application/doctor.ts';
import { collectSnapshotFromProject, isEproArchivePath, isSupportedArchivePath } from './collector/eproImporter.ts';
import { collectProjectSnapshot, type ProjectSnapshot } from './collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from './datasheet/builtinProfiles.ts';
import { findUncoveredActiveIcs, renderDatasheetExtractionPrompt, validateDatasheetDraft } from './datasheet/draftValidator.ts';
import type { ScanMode } from './datasheet/dynamicPipeline.ts';
import {
  auditBuiltinProfileEvidence, clearDynamicKnowledgeCache, listDynamicKnowledgeEntries,
  markDynamicKnowledgeForRevalidation, runAdaptiveAudit, validateProjectDatasheetProfile,
} from './datasheet/specs.ts';
import { renderRevisionDiffMarkdown } from './diff/markdown.ts';
import { diffRevisionTargets } from './diff/revisionDiff.ts';
import { ALL_FIX_OPERATION_KINDS, formatOperationSummary, isFixOperationKind, type FixOperationKind } from './fixer/operations.ts';
import { isSupportedPassivePackage, type PassivePackage } from './fixer/passiveCatalog.ts';
import { createStandaloneGerberSnapshot, importGerberPackage, toGerberDataSummary } from './gerber/gerberImporter.ts';
import { reasoningBudgetFor } from './llm/modelPolicy.ts';
import { ControlledLLMGateway, createLlmProviderFromEnv, runControlledSemanticReview } from './llm/provider.ts';
import { startMcpStdioServer } from './mcp/server.ts';
import {
  ALL_BOARD_PRESETS, BUILTIN_BOARD_PRESETS, clonePresetPolicy, isBoardPresetName,
  loadEffectiveBoardPolicy, profileBoardFromSnapshot, validateBoardPolicy, type BoardPresetName,
} from './policy/boardPolicy.ts';
import { ALL_DESIGN_BRIEF_INTERFACES, buildDesignBrief, renderDesignBriefMarkdown } from './policy/designBrief.ts';
import { renderInteractiveHtmlReport } from './report/interactiveHtml.ts';
import { renderScanMarkdown, renderSimulationPreflight, summarizeRules } from './report/markdown.ts';
import { assertValidPlanIntegrity, executeInteractiveDatasheetApproval, recordHumanApproval, WorkflowStore } from './security/approval.ts';
import { resolveTrustedProjectPath } from './security/pathGuard.ts';

export const TOOL_VERSION = '1.3.0';
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const printJson = (data: unknown): void => console.log(JSON.stringify(data, null, 2));
const writeFileEnsuringDir = (filePath: string, content: string): void => {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
};
const parsePresetFlag = (raw?: string): BoardPresetName | undefined => {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!isBoardPresetName(trimmed)) throw new Error(`参数错误：未知 --preset "${raw}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
  return trimmed;
};
const requireArg = (args: string[], flag: string, msg: string): string => {
  const val = getArgValue(args, flag);
  if (!val?.trim()) throw new Error(msg);
  return val;
};
const printFindingList = (items: Array<Pick<AuditFinding, 'severity' | 'ruleId' | 'title' | 'designators' | 'nets' | 'evidence' | 'suggestion'> & { headerTag: string }>): void => {
  for (const f of items) {
    console.log(`\n  ${f.headerTag} - ${f.title}`);
    if (f.designators.length) console.log(`    Devices: ${f.designators.join(', ')}`);
    if (f.nets.length) console.log(`    Nets/Pins: ${f.nets.join(', ')}`);
    console.log(`    Evidence: ${f.evidence}\n    Suggestion: ${f.suggestion}`);
  }
};

async function cmdDoctor(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage:\n  node src/index.ts doctor [--json]');
    return;
  }
  assertKnownFlags(args, [], ['--json']);
  const report = await executeDoctor();
  if (args.includes('--json')) return printJson(report);
  const { bin, bridge, activeSessions: sessions } = report;
  console.log(`[OhmWatch] Version: v${TOOL_VERSION}\n[OhmWatch] LCEDA binary: ${bin}`);
  if (bridge) console.log(`[OhmWatch] LCEDA bridge: connected=${Boolean(bridge.connected)}${bridge.bridgeVersion ? ` | version=${bridge.bridgeVersion}` : ''}${bridge.endpoint ? ` | endpoint=${bridge.endpoint}` : ''}`);
  console.log(`[OhmWatch] Alive sessions (including headless): ${report.sessionsKnown ? sessions.length : 'UNKNOWN'}`);
  for (const s of sessions) console.log(`  - ${s.sessionId} | ${s.title} | status=${s.status} | headless=${s.headless}`);
  for (const check of report.checks) console.log(`[${check.status}] ${check.id} · ${check.reason}${check.fix ? '\n  修复建议：' + check.fix : ''}`);
}

async function cmdBrief(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'Usage:',
      '  node src/index.ts brief [--chips <STM32F103,CH340C,AMS1117-3.3>] [--project <dir_or_epro2>] [--preset <name>] [--interfaces <list>] [--layers <2|4|6>] [--copper-oz <1|2>] [--out <file.md>] [--json]',
      '',
      `Built-in Presets: ${ALL_BOARD_PRESETS.join(', ')}`,
      `Supported Interfaces: ${ALL_DESIGN_BRIEF_INTERFACES.join(', ')}`,
      'Security: 100% read-only; compiles constraints strictly from verified datasheet profiles and deterministic board policies (zero hallucinated specs).',
    ].join('\n'));
    return;
  }
  assertKnownFlags(args, ['--chips', '--project', '--preset', '--policy', '--interfaces', '--layers', '--copper-oz', '--out'], ['--json']);
  const chipsRaw = getArgValue(args, '--chips');
  const projectPath = getArgValue(args, '--project');
  const presetName = parsePresetFlag(getArgValue(args, '--preset'));
  const policyPath = getArgValue(args, '--policy');
  const interfacesRaw = getArgValue(args, '--interfaces');
  const layersRaw = getArgValue(args, '--layers');
  const copperOzRaw = getArgValue(args, '--copper-oz');
  const outPath = getArgValue(args, '--out');

  const chips = chipsRaw ? chipsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const interfaces = interfacesRaw ? interfacesRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  let layers: number | undefined;
  if (layersRaw !== undefined) {
    const n = Number(layersRaw);
    if (!Number.isInteger(n) || n < 2 || n > 32) throw new Error(`参数错误：--layers 必须是 2–32 范围内的整数（收到 "${layersRaw}"）。`);
    layers = n;
  }
  let copperOz: number | undefined;
  if (copperOzRaw !== undefined) {
    const n = Number(copperOzRaw);
    if (!Number.isFinite(n) || n < 0.5 || n > 6) throw new Error(`参数错误：--copper-oz 必须在 0.5–6 范围内（收到 "${copperOzRaw}"）。`);
    copperOz = n;
  }

  let projectSnapshot: ProjectSnapshot | undefined;
  let projectRootDir: string | undefined;
  if (projectPath) {
    const loaded = await collectSnapshotFromProject(projectPath);
    projectSnapshot = loaded.snapshot;
    projectRootDir = loaded.projectRootDir;
  }
  const resolvedPolicy = policyPath || presetName
    ? loadEffectiveBoardPolicy({ projectPath: projectPath ?? projectRootDir, explicitPolicyPath: policyPath, presetName })
    : undefined;

  const brief = buildDesignBrief({
    chips,
    projectSnapshot,
    projectRootDir,
    preset: presetName ?? resolvedPolicy?.presetName,
    policy: resolvedPolicy?.policy,
    interfaces,
    layers,
    copperOz,
  });

  const md = renderDesignBriefMarkdown(brief);
  if (outPath) writeFileEnsuringDir(outPath, args.includes('--json') ? JSON.stringify(brief, null, 2) + '\n' : md);
  if (args.includes('--json')) printJson(brief);
  else console.log(md);
}

async function cmdScan(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { printUsage(); return; }
  assertKnownFlags(
    args,
    ['--project', '--gerber', '--fab', '--out', '--out-md', '--out-html', '--dump-snapshot', '--policy', '--preset', '--mode', '--external-budget-ms', '--external-request-timeout-ms', '--external-max-concurrency', '--stage', '--local-pdf', '--provider', '--vendor', '--protocol', '--base-url', '--model', '--api-key-env', '--reasoning-effort', '--thinking-budget', '--include-thoughts', '--cross-review-model'],
    ['--json', '--ai', '--ai-brief', '--enable-web-search', '--verbose', '--allow-external-upload', '--force-rescan', '--offline', '--sim-preflight'],
  );

  const projectPath = getArgValue(args, '--project'), gerberPath = getArgValue(args, '--gerber');
  const fabProfileId = getArgValue(args, '--fab') ?? (gerberPath ? 'jlcpcb-fr4' : undefined);
  const outPath = getArgValue(args, '--out'), outMdPath = getArgValue(args, '--out-md'), outHtmlPath = getArgValue(args, '--out-html');
  const dumpSnapshotPath = getArgValue(args, '--dump-snapshot'), policyPath = getArgValue(args, '--policy');
  const presetName = parsePresetFlag(getArgValue(args, '--preset'));
  const stageRaw = getArgValue(args, '--stage');

  let stages: Array<'SCH' | 'PCB' | 'GBR' | 'SYNC'> | undefined;
  if (stageRaw) {
    const tokens = stageRaw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (!tokens.includes('ALL')) {
      for (const tok of tokens) if (!['SCH', 'PCB', 'GBR', 'SYNC'].includes(tok)) throw new Error(`参数错误：未知 --stage "${tok}"（可选：SCH, PCB, GBR, SYNC, ALL）。`);
      stages = [...new Set(tokens)] as Array<'SCH' | 'PCB' | 'GBR' | 'SYNC'>;
    }
  }
  const modeRaw = (getArgValue(args, '--mode') ?? 'quick').trim().toLowerCase();
  if (!['quick', 'dynamic', 'deep', 'debug'].includes(modeRaw)) throw new Error(`参数错误：未知 --mode "${modeRaw}"（可选：quick, dynamic, deep, debug）。`);
  const scanMode: ScanMode = modeRaw === 'debug' ? 'dynamic' : (modeRaw as ScanMode);
  const preflight = args.includes('--sim-preflight');
  if (preflight && scanMode !== 'quick') throw Error('--sim-preflight 仅支持 quick 模式');
  const externalLookupBudgetMs = getBoundedIntegerArg(args, '--external-budget-ms', 'OHMWATCH_EXTERNAL_LOOKUP_BUDGET_MS', 40_000, 50, 120_000);
  const externalRequestTimeoutMs = getBoundedIntegerArg(args, '--external-request-timeout-ms', 'OHMWATCH_EXTERNAL_REQUEST_TIMEOUT_MS', 10_000, 10, 60_000);
  const maxConcurrentExternalRequests = getBoundedIntegerArg(args, '--external-max-concurrency', 'OHMWATCH_MAX_CONCURRENT_EXTERNAL_REQUESTS', 1, 1, 4);
  const localPdfRaw = getArgValue(args, '--local-pdf');
  const localDatasheets: Record<string, string> | undefined = localPdfRaw
    ? (localPdfRaw.indexOf('=') > 0 ? { [localPdfRaw.slice(0, localPdfRaw.indexOf('=')).trim()]: localPdfRaw.slice(localPdfRaw.indexOf('=') + 1).trim() } : { '*': localPdfRaw.trim() })
    : undefined;
  const asJson = args.includes('--json'), verbose = args.includes('--verbose'), enableAi = args.includes('--ai');
  const offline = args.includes('--offline');
  if (offline && (!projectPath || scanMode !== 'quick' || enableAi)) throw new Error('--offline requires --project and quick mode, without --ai.');
  const includeAiBrief = args.includes('--ai-brief');
  const enableWebSearch = args.includes('--enable-web-search') || process.env.OHMWATCH_LLM_ENABLE_WEB_SEARCH === '1' || process.env.OHMWATCH_LLM_ENABLE_WEB_SEARCH === 'true';
  const crossReviewModel = (getArgValue(args, '--cross-review-model') ?? process.env.OHMWATCH_CROSS_REVIEW_MODEL ?? '').trim() || undefined;

  if (enableAi && modeRaw !== 'deep' && modeRaw !== 'debug') {
    throw new Error('安全限制 [LEGACY_LLM_PATH_DISABLED]：旧版 scan --ai 直接真实模型网络出口已停用，防止绕过 ControlledLLMGateway 策略、预算与审计。请运行不带 --ai 的确定性 scan，或显式使用 scan --mode deep --ai 进入受控 AI 审查。');
  }

  let snapshot: ProjectSnapshot, formatValidationProblems = 0, formatValidationWarnings = 0, modeLabel = 'live-session';
  let projectRootDir: string | undefined, quickScanRecord: Awaited<ReturnType<typeof executeScan>> | undefined;
  let quickScanReused = false, quickResolvedPolicy: ReturnType<typeof loadEffectiveBoardPolicy> | undefined;

  if (projectPath) {
    const isArchive = isEproArchivePath(projectPath);
    modeLabel = isArchive ? 'epro-readonly-stage' : 'eprj3-readonly-stage';
    if (offline) modeLabel = 'offline-readonly';
    if (!asJson && !offline) console.log(isArchive ? `[OhmWatch] Loading .epro/.epro2 archive (read-only isolated headless import): ${resolve(projectPath)}` : `[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ${resolve(projectPath)}`);
    let hasDirect = projectPath.toLowerCase().endsWith('.eprj3') || isSupportedArchivePath(projectPath);
    if (!hasDirect) {
      try { hasDirect = readdirSync(resolve(projectPath), { withFileTypes: true }).some((e) => e.isFile() && e.name.toLowerCase().endsWith('.eprj3')); }
      catch { hasDirect = false; }
    }
    if (scanMode === 'quick' && (offline || hasDirect)) {
      quickResolvedPolicy = loadEffectiveBoardPolicy({ projectPath, explicitPolicyPath: policyPath, presetName });
      quickScanRecord = await executeScan({
        projectPath, offline, ...(gerberPath ? { gerberPath } : {}), policy: quickResolvedPolicy.policy, scanMode: 'quick',
        ...(stages ? { stages } : {}), ...(fabProfileId ? { fabProfileId } : {}),
        forceRescan: args.includes('--force-rescan'), onSnapshotReuse: (r) => { quickScanReused = r; },
      });
      snapshot = quickScanRecord.snapshot;
      projectRootDir = isSupportedArchivePath(projectPath) ? dirname(resolve(projectPath)) : quickScanRecord.projectPath;
      formatValidationProblems = quickScanRecord.formatValidationProblems ?? 0;
      formatValidationWarnings = quickScanRecord.formatValidationWarnings ?? 0;
      if (quickScanReused && !asJson) console.log('[OhmWatch] Reusing content-, collector- and LCEDA-binary-verified snapshot cache. Use --force-rescan to recollect.');
    } else {
      const loaded = await collectSnapshotFromProject(projectPath);
      snapshot = loaded.snapshot; projectRootDir = loaded.projectRootDir;
      formatValidationProblems = loaded.manifest.formatChecks.reduce((a, c) => a + c.problemCount, 0);
      formatValidationWarnings = loaded.manifest.formatChecks.reduce((a, c) => a + (c.warningCount ?? 0), 0);
    }
    if (gerberPath && !quickScanRecord) {
      if (!asJson) console.log(`[OhmWatch] Attaching Gerber/CAM package (read-only): ${resolve(gerberPath)} (fab=${fabProfileId ?? 'none'})`);
      snapshot.gerberData = toGerberDataSummary(importGerberPackage(gerberPath), fabProfileId);
    }
  } else if (gerberPath) {
    modeLabel = 'gerber-standalone-readonly';
    if (!asJson) console.log(`[OhmWatch] Running standalone Gerber/CAM review (read-only): ${resolve(gerberPath)} (fab=${fabProfileId ?? 'none'})`);
    snapshot = createStandaloneGerberSnapshot(gerberPath, { fabProfileId }).snapshot;
    if (!stages) stages = ['GBR'];
  } else {
    const session = selectInteractiveSession(await listSessions(true));
    if (!session) throw new Error('未检测到可交互的嘉立创EDA编辑器会话。后台 headless 会话不会被自动选中；请打开编辑器，或使用 --project <path.eprj3> / --gerber <dir-or-zip> 无头只读模式扫描。');
    if (!asJson) {
      console.warn('[OhmWatch] WARNING: 正在使用 live-session 模式直连活跃编辑窗口（getNetlist 可能触发编辑器自动编号并切换当前文档标签）；如需 100% 零副作用请使用 --project <dir>。');
      console.log(`[OhmWatch] Connecting to live session ${session.sessionId} (${session.title})...`);
    }
    snapshot = await collectProjectSnapshot(session.sessionId);
  }

  if (dumpSnapshotPath) writeFileEnsuringDir(dumpSnapshotPath, JSON.stringify(snapshot, null, 2));
  const resolvedPolicy = quickResolvedPolicy ?? loadEffectiveBoardPolicy({ projectPath: projectPath ?? projectRootDir, explicitPolicyPath: policyPath, presetName });
  const scanOptions = {
    stageSourcePath: projectPath && isSupportedArchivePath(projectPath) ? projectPath : projectRootDir,
    projectRootDir, policy: resolvedPolicy.policy, scanMode, externalLookupBudgetMs, externalRequestTimeoutMs,
    maxConcurrentExternalRequests, localDatasheets, ...(stages ? { stages } : {}), ...(fabProfileId ? { fabProfileId } : {}),
  };
  const allowExternalUpload = args.includes('--allow-external-upload') || process.env.OHMWATCH_ALLOW_EXTERNAL_UPLOAD === '1' || process.env.OHMWATCH_ALLOW_EXTERNAL_UPLOAD === 'true';
  const aiEnv = { ...process.env };
  const protocol = getArgValue(args, '--protocol');
  if (protocol && !['openai-compatible', 'anthropic', 'gemini', 'openai-responses', 'azure'].includes(protocol))
    throw new Error('Unsupported review protocol.');
  const providerId = getArgValue(args, '--provider') ?? getArgValue(args, '--vendor');
  if (protocol || providerId) aiEnv.OHMWATCH_LLM_PROVIDER = protocol && protocol !== 'openai-compatible'
    ? protocol : providerId ?? 'custom';
  for (const [flag, name] of [['--base-url', 'ENDPOINT'], ['--model', 'MODEL'], ['--reasoning-effort', 'REASONING_EFFORT'],
    ['--thinking-budget', 'THINKING_BUDGET'], ['--include-thoughts', 'INCLUDE_THOUGHTS']]) {
    const value = getArgValue(args, flag);
    if (value !== undefined) aiEnv['OHMWATCH_LLM_' + name] = value;
  }
  const keyEnv = getArgValue(args, '--api-key-env');
  if (keyEnv) {
    if (!/^[A-Z][A-Z0-9_]*_API_KEY$/.test(keyEnv) || !process.env[keyEnv]) throw new Error('Invalid or missing API key variable.');
    aiEnv.OHMWATCH_LLM_API_KEY = process.env[keyEnv];
  }
  const effectiveModel = aiEnv.OHMWATCH_LLM_MODEL?.trim() || getVendorPreset(providerId ?? aiEnv.OHMWATCH_LLM_PROVIDER)?.defaultModel;
  const cliAiBudget = reasoningBudgetFor(effectiveModel) ?? reasoningBudgetFor(crossReviewModel)
    ?? { timeoutMs: 120_000, totalReviewMs: 360_000, maxOutputTokens: 8192 };
  const multiBoard = Boolean(snapshot.boards?.length);
  const aiScopeWarning = multiBoard && (enableAi || includeAiBrief) ? 'AI 拓扑复核和线索包需要单板网表。本次仅执行分板规则审查。' : null;
  if (aiScopeWarning && !asJson) console.warn(aiScopeWarning);
  const deepReview = enableAi && !multiBoard ? await runDualEngineHardwareReview(snapshot, {
    ...scanOptions, mode: modeRaw === 'debug' ? 'debug' : 'deep', enableAiReview: true, allowExternalTransmission: allowExternalUpload,
    enableWebSearch, aiBudget: cliAiBudget,
    provider: () => createLlmProviderFromEnv(aiEnv, undefined, { timeoutMs: cliAiBudget.timeoutMs, maxOutputTokens: cliAiBudget.maxOutputTokens, enableWebSearch }),
    ...(crossReviewModel ? {
      crossReviewModelIdForCache: crossReviewModel,
      crossReviewProvider: () => createLlmProviderFromEnv({ ...aiEnv,
        OHMWATCH_LLM_REASONING_EFFORT: undefined, OHMWATCH_LLM_THINKING_BUDGET: undefined,
        OHMWATCH_LLM_INCLUDE_THOUGHTS: undefined, OHMWATCH_LLM_DEPLOYMENT_MODEL: undefined,
      }, undefined, { model: crossReviewModel, timeoutMs: cliAiBudget.timeoutMs, maxOutputTokens: cliAiBudget.maxOutputTokens, enableWebSearch }),
    } : {}),
  }) : undefined;
  const adaptiveRes = deepReview || quickScanRecord ? undefined : await runAdaptiveAudit(snapshot, scanOptions);
  const detFindings = deepReview?.deterministicFindings ?? quickScanRecord?.findings ?? adaptiveRes!.findings;
  const coverage = deepReview?.coverage ?? quickScanRecord?.coverage ?? adaptiveRes!.coverage;
  const uncoveredIcs = findUncoveredActiveIcs(snapshot, { projectRootDir });
  const investigationPacket = deepReview?.investigationPacket ?? (!multiBoard && (includeAiBrief || modeRaw === 'deep' || modeRaw === 'debug')
    ? buildInvestigationPacket({
        snapshot,
        circuitContext: buildCircuitContext(snapshot, BUILTIN_DATASHEET_PROFILES, resolvedPolicy.policy),
        deterministicFindings: detFindings,
        coverage,
        uncoveredIcs,
        trustedProfiles: BUILTIN_DATASHEET_PROFILES,
        projectPath: projectRootDir,
      })
    : undefined);
  const allFindings: AuditFinding[] = [...detFindings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const countSev = (s: Severity) => allFindings.filter((f) => f.severity === s).length;

  const simulationPreflight = preflight
    ? await (await import('./application/simulationPreflight.ts')).runSimulationPreflight(snapshot)
    : undefined;
  const report = {
    ...(simulationPreflight ? { simulationPreflight } : {}),
    tool: 'OhmWatch', version: TOOL_VERSION, mode: modeLabel,
    project: {
      name: snapshot.projectName, uuid: snapshot.projectUuid, boardName: snapshot.boardName, capturedAt: snapshot.capturedAt,
      netlistSource: snapshot.netlistSource, schDocumentState: snapshot.schDocumentState, formatValidationProblems, formatValidationWarnings,
      componentCount: snapshot.components.length, netCount: snapshot.nets.length,
      nativeDrcExecuted: snapshot.nativeDrcExecuted, schDrcPassed: snapshot.schDrcPassed, schDrcStrictPassed: snapshot.schDrcStrictPassed, schDrcDegraded: snapshot.schDrcDegraded,
      schDrcItemCount: snapshot.schDrcItems.length, pcbDrcState: snapshot.pcbDrcState, pcbDrcApiFailures: snapshot.pcbDrcApiFailures,
      pcbDrcCount: snapshot.pcbDrcItems.length, coverage: snapshot.coverage,
    },
    semanticModel: null,
    semanticError: deepReview && !deepReview.telemetry.aiExecuted && !deepReview.telemetry.aiCacheHit ? 'Controlled AI review did not execute; see warnings.' : aiScopeWarning,
    ...(deepReview ? { aiReview: { findings: deepReview.aiFindings, warnings: deepReview.warnings, crossReviewNotes: deepReview.crossReviewNotes, toolCalls: deepReview.toolCalls, telemetry: deepReview.telemetry } } : {}),
    ...(investigationPacket ? { investigationPacket } : {}),
    coverage, uncoveredIcs, activePolicy: resolvedPolicy,
    summary: {
      rules: summarizeRules(coverage),
      ...(offline ? { offline: true, nativeDrc: 'NOT_RUN', formatCheck: 'NOT_RUN', signedOff: false } : {}),
      total: allFindings.length, deterministicCount: detFindings.length, semanticCount: 0,
      critical: countSev('critical'), high: countSev('high'), medium: countSev('medium'), low: countSev('low'),
      autoFixable: allFindings.filter((f) => f.autoFixable).length,
    },
    findings: allFindings,
  };

  if (outPath) writeFileEnsuringDir(outPath, JSON.stringify(report, null, 2));
  if (outMdPath) writeFileEnsuringDir(outMdPath, renderScanMarkdown(report, { verbose }));
  if (outHtmlPath) {
    writeFileEnsuringDir(
      outHtmlPath,
      renderInteractiveHtmlReport(report, {
        snapshot,
        presetName: resolvedPolicy.presetName ?? resolvedPolicy.policy.preset,
        sourceHash: quickScanRecord?.sourceHash,
        knownPaths: [homedir(), projectRootDir, projectPath ? resolve(projectPath) : undefined],
        verbose,
      }),
    );
  }
  if (asJson) { printJson(report); return; }

  console.log(`\n[OhmWatch] Project: ${report.project.name} | Mode: ${modeLabel} | Source: ${report.project.netlistSource} | Components: ${report.project.componentCount} | Nets: ${report.project.netCount}`);
  console.log(`[OhmWatch] Native DRC: SCH=${schematicDrcLabel(report.project)} (items=${report.project.schDrcItemCount}) | PCB=${snapshot.nativeDrcExecuted === false || report.project.pcbDrcState === 'skipped' ? 'NOT_RUN' : report.project.pcbDrcState} (violations=${report.project.pcbDrcCount}) | FormatProblems=${offline ? 'NOT_RUN' : formatValidationProblems}`);
  if (simulationPreflight) console.log(renderSimulationPreflight(simulationPreflight));
  if (coverage.stageSummaries) {
    const ss = coverage.stageSummaries;
    console.log(`[OhmWatch] Stages: ${(['SCH', 'PCB', 'GBR', 'SYNC'] as const).map((k) => `${k}=${ss[k].runState}:${ss[k].conclusion}`).join(' | ')}`);
  }
  for (const r of coverage.engineeringResults ?? []) {
    if (verbose || (r.conclusion !== 'NOT_RUN' && r.conclusion !== 'NOT_APPLICABLE'))
      console.log('[' + r.conclusion + '] ' + (r.disposition ? r.disposition + ' ' : '') + r.ruleId + ' ' + [r.boardName || r.boardId, ...r.designators, ...r.nets].filter(Boolean).join('/') + ' ' + r.detail);
  }
  if (resolvedPolicy.source !== 'default' || (coverage.waivedFindings?.length ?? 0) > 0) {
    const p = resolvedPolicy.policy;
    const srcInfo = resolvedPolicy.policyPath ? ` (${resolvedPolicy.policyPath})` : ` (${resolvedPolicy.presetName ?? p.preset ?? 'custom'})`;
    console.log(`[OhmWatch] Active Policy: source=${resolvedPolicy.source}${srcInfo} | derate=${p.rules.capDeratingFactor}x | i2c=${p.rules.i2cPullupPolicy} | smtExt=${p.rules.smtExtendedCheck} | waived=${coverage.waivedFindings?.length ?? 0}`);
    for (const w of coverage.waivedFindings ?? []) console.log(`  [WAIVED] ${w.ruleId} (${[w.boardId, w.waiver.target].filter(Boolean).join('/')}) — 理由: ${w.waiver.reason}`);
  }
  if (deepReview) {
    console.log(`[OhmWatch] AI review (advisory): ${deepReview.aiSupportedRisks.length} supported risks, ${deepReview.aiHypotheses.length} hypotheses, ${deepReview.aiRejectedFindings.length} rejected.`);
    for (const w of deepReview.warnings) console.warn(w);
    for (const f of deepReview.aiFindings.filter((x) => x.verificationStatus !== 'REJECTED')) console.log(`  [${f.verificationStatus}] ${f.title} — ${f.verificationBasis.join('; ')}`);
  }
  console.log(`[OhmWatch] Summary: total=${report.summary.total} (det=${report.summary.deterministicCount}, ai=${report.summary.semanticCount} | critical=${report.summary.critical}, high=${report.summary.high}, medium=${report.summary.medium}, low=${report.summary.low})`);
  printFindingList(allFindings.map((f) => ({ ...f, headerTag: `[${f.severity.toUpperCase()}] ${f.ruleId} (${f.category})${f.waiverStatus === 'stale' ? ' [豁免已失效]' : ''}` })));
  if (uncoveredIcs.length) {
    console.log(`\n[OhmWatch] Uncovered Active ICs (${uncoveredIcs.length}, not in builtin or approved datasheets):`);
    for (const g of uncoveredIcs) console.log(`  - ${g.designator} (${g.partNumber}, ${g.pinCount} pins) -> ${g.suggestedFileName}`);
    console.log('  Tip: 运行 `node src/index.ts datasheet gaps --project <path>` 生成 AI 读原厂 PDF 建库提示词。');
  }
  if (includeAiBrief && investigationPacket) {
    console.log(`\n${investigationPacket.guidedPrompt}`);
  }
}

async function cmdFix(args: string[]): Promise<void> {
  const outProjectDir = getArgValue(args, '--out-project');
  if (args.includes('--in-place')) throw new Error('安全限制 [IN_PLACE_DISABLED]：已禁用 --in-place 原地修改，OhmWatch 严禁原地改写工程。');
  if (outProjectDir) throw new Error('安全限制 [OUT_PROJECT_DISABLED]：已禁用 --out-project 自定义输出目录，以防覆盖或误删现有目录。');
  throw new Error('MIGRATION_REQUIRED：旧版无审批 `ohmwatch fix` 写入入口已在 V0.6.1 阶段 A 安全封堵。请使用只读 `ohmwatch scan`，或待阶段 B 审批闭环就绪后使用 `plan -> approve -> apply -> verify` 流程。');
}

async function cmdPlan(args: string[]): Promise<void> {
  assertKnownFlags(args, ['--project', '--scan', '--kinds', '--exclude', '--pkg', '--policy', '--preset'], ['--json']);
  const projectPath = getArgValue(args, '--project'), scanId = getArgValue(args, '--scan');
  if (!projectPath && !scanId) throw new Error('请通过 --project <dir_or_eprj3> 或 --scan <SCAN_ID> 生成修复计划。');
  const presetName = parsePresetFlag(getArgValue(args, '--preset'));
  const kindsRaw = getArgValue(args, '--kinds'), excludeRaw = getArgValue(args, '--exclude'), pkgRaw = getArgValue(args, '--pkg');
  let allowedKinds: FixOperationKind[] | undefined;
  if (kindsRaw) {
    const parsed = kindsRaw.split(',').map((s) => s.trim()).filter(Boolean);
    for (const k of parsed) if (!isFixOperationKind(k)) throw new Error(`参数错误：未知 --kinds 值 "${k}"。合法值：${ALL_FIX_OPERATION_KINDS.join(', ')}`);
    allowedKinds = parsed as FixOperationKind[];
  }
  const excludeOperationIds = excludeRaw ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  let preferredPackage: PassivePackage | undefined;
  if (pkgRaw) {
    if (!isSupportedPassivePackage(pkgRaw.trim())) throw new Error(`参数错误：--pkg 仅支持 0402 / 0603 / 0805（收到 "${pkgRaw}"）。`);
    preferredPackage = pkgRaw.trim() as PassivePackage;
  }
  const trusted = projectPath ? resolveTrustedProjectPath(projectPath.trim()).realPath : undefined;
  const plan = await executePlanFix({
    projectPath: trusted ?? projectPath, scanId, store: new WorkflowStore(undefined, trusted ? { projectPath: trusted } : undefined),
    allowedKinds, excludeOperationIds, preferredPackage, policyPath: getArgValue(args, '--policy'), presetName,
  });
  if (args.includes('--json')) { printJson(plan); return; }
  console.log(`[OhmWatch] Plan Created: ${plan.planId} (policy=${plan.policyVersion})\n[OhmWatch] Project: ${plan.projectId} | Source SHA-256: ${plan.sourceHash.slice(0, 16)}...`);
  if (plan.packageInfo) {
    const { package: pkg, source, counts } = plan.packageInfo;
    console.log(`[OhmWatch] Passive Package: ${pkg} (source=${source}, 0402=${counts['0402']}, 0603=${counts['0603']}, 0805=${counts['0805']})`);
  }
  console.log(`[OhmWatch] Plan Hash: ${plan.planHash.slice(0, 16)}... | Expires: ${plan.expiresAt}\n[OhmWatch] Safe Operations (${plan.operations.length}):`);
  for (const op of plan.operations) console.log(`  - ${formatOperationSummary(op)}`);
  if (!plan.operations.length) console.log('  (NO_SAFE_OPERATION: 无可安全自动执行的一档修复项)');
  console.log(`[OhmWatch] Manual Suggestions (${plan.manualSuggestions.length}):`);
  for (const s of plan.manualSuggestions) console.log(`  * ${s}`);
  console.log(`\n下一步（独立人工审批）：node src/index.ts approve --plan ${plan.planId}`);
}

async function cmdApprove(args: string[]): Promise<void> {
  if (args.includes('--yes') || args.includes('-y')) throw new Error('安全限制 [NON_INTERACTIVE_APPROVAL_FORBIDDEN]：禁止使用 --yes/-y 跳过人工审批确认。');
  const planId = requireArg(args, '--plan', '请通过 --plan <PLAN_ID> 指定待审批的计划。');
  if (!process.stdin.isTTY) throw new Error('安全限制 [TTY_REQUIRED]：人工审批必须在交互式终端中由操作者手动确认。');
  const store = new WorkflowStore(), plan = store.getPlan(planId);
  if (!plan) throw new Error(`未找到计划：${planId}`);
  assertValidPlanIntegrity(plan);
  console.log(`\n=== OhmWatch 独立人工审批 ===\nPlan ID     : ${plan.planId}\nProject     : ${plan.projectId} (${plan.projectPath})\nSource Hash : ${plan.sourceHash}\nPlan Hash   : ${plan.planHash}\nOutput Mode : 唯一隔离副本 (.ohmwatch-tmp/ohmwatch-fix-*)，绝不修改原工程\nOperations  : ${plan.operations.length}`);
  for (const op of plan.operations) console.log(`  + ${formatOperationSummary(op)}`);

  const confirmPhrase = `APPROVE ${plan.planId.slice(0, 8)}`, rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const decision = (await rl.question(`\n请输入 "${confirmPhrase}" 批准，或输入 "REJECT" 拒绝：`)).trim() === confirmPhrase ? 'APPROVED' : 'REJECTED';
    const rec = recordHumanApproval(store, { plan, actorId: userInfo().username || 'local-operator', sessionId: `tty-${process.pid}`, decision });
    console.log(decision === 'APPROVED'
      ? `[OhmWatch] 已批准：approvalId=${rec.approvalId}，有效期至 ${rec.expiresAt}\n下一步执行：node src/index.ts apply --plan ${plan.planId}`
      : `[OhmWatch] 已拒绝：approvalId=${rec.approvalId}`);
  } finally { rl.close(); }
}

async function cmdApply(args: string[]): Promise<void> {
  assertKnownFlags(args, ['--plan'], ['--json', '--export-epro2', '--export-png']);
  const run = await executeApplyFix({
    planId: requireArg(args, '--plan', '请通过 --plan <PLAN_ID> 指定已批准的计划。'), store: new WorkflowStore(),
    exportEpro2: args.includes('--export-epro2'), exportPng: args.includes('--export-png'),
  });
  if (args.includes('--json')) { printJson(run); return; }
  console.log(`[OhmWatch] Run ${run.runId} finished: state=${run.state}`);
  if (run.publishedOutputDir) console.log(`[OhmWatch] Verified Isolated Output: ${run.publishedOutputDir}`);
  if (run.exportedEpro2Path) console.log(`[OhmWatch] Exported .epro2 Archive : ${run.exportedEpro2Path}`);
  if (run.exportedPngPaths?.length) console.log(`[OhmWatch] Exported Schematic PNGs : ${run.exportedPngPaths.join(', ')}`);
  if (run.verifyResult) {
    const v = run.verifyResult;
    console.log(`[OhmWatch] Verify: status=${v.status} | sourceUnchanged=${v.sourceUnchanged} | resolved=${v.resolved.length} | new=${v.newFindings.length} | regressions=${v.regressions.length}`);
    if (v.pcbSyncNote) console.log(`[OhmWatch] PCB Sync Notice: ${v.pcbSyncNote}`);
  }
  if (run.state !== 'SUCCEEDED') process.exitCode = 1;
}

async function cmdVerify(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage:\n  node src/index.ts verify --run <RUN_ID> [--json]');
    return;
  }
  assertKnownFlags(args, ['--run'], ['--json']);
  const runId = requireArg(args, '--run', '请通过 --run <RUN_ID> 查看复验结果。');
  const run = new WorkflowStore().getRun(runId);
  if (!run) throw new Error(`未找到执行记录：${runId}`);
  if (args.includes('--json')) { printJson(run); return; }
  console.log(`[OhmWatch] Run: ${run.runId} | State: ${run.state} | Plan: ${run.planId}`);
  if (run.verifyResult) printJson(run.verifyResult);
}

async function cmdCleanup(args: string[]): Promise<void> {
  assertKnownFlags(args, [], ['--json']);
  const res = await executeCleanupOrphanedRuns({ store: new WorkflowStore() });
  if (args.includes('--json')) { printJson(res); return; }
  console.log(`[OhmWatch] Reclaimed ${res.cleanedRunIds.length} timed-out run(s): ${res.cleanedRunIds.join(', ') || 'none'}`);
}

async function cmdDatasheet(args: string[]): Promise<void> {
  const [subcmd, ...rest] = args;
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log('Usage:\n  node src/index.ts datasheet gaps     --project <dir_or_epro2> [--json]\n  node src/index.ts datasheet validate --file <datasheets/chip.json> [--project <dir_or_epro2>] [--strict-quotes] [--json]\n  node src/index.ts datasheet approve  --project <dir_or_eprj3> --profile <profileId> --document <pdf_path> [--source <docSource>] [--revision <docRevision>]\n  node src/index.ts datasheet revoke   --project <dir_or_eprj3> --profile <profileId> --document <pdf_path> [--source <docSource>] [--revision <docRevision>]\n\nSecurity:\n  - `gaps` and `validate` are 100% read-only and never modify the project.\n  - `approve` / `revoke` require interactive TTY; --yes / -y is strictly forbidden.\n  - Real datasheet file SHA-256 is computed from disk and bound to HMAC-SHA256-protected approval records.');
    return;
  }
  if (subcmd === 'gaps') {
    assertKnownFlags(rest, ['--project'], ['--json']);
    const loaded = await collectSnapshotFromProject(requireArg(rest, '--project', '参数错误：请通过 --project <dir_or_epro2> 指定待检查的工程。'));
    const gaps = findUncoveredActiveIcs(loaded.snapshot, { projectRootDir: loaded.projectRootDir });
    if (rest.includes('--json')) { printJson({ project: loaded.snapshot.projectName, uncoveredCount: gaps.length, gaps }); return; }
    console.log(`[OhmWatch] Project: ${loaded.snapshot.projectName} | Uncovered Active ICs: ${gaps.length}`);
    if (!gaps.length) { console.log(`  所有主动 IC 均已被内置 ${BUILTIN_DATASHEET_PROFILES.length} 款或已审批规格书覆盖。`); return; }
    for (const g of gaps) console.log(`\n- ${g.designator} | ${g.partNumber} (${g.footprint ?? '-'}, ${g.pinCount} pins)\n  Suggested File: ${g.suggestedFileName}\n  --- 复制给 AI 客户端（附带原厂 PDF 手册）---\n${renderDatasheetExtractionPrompt(g)}`);
    return;
  }
  if (subcmd === 'validate') {
    assertKnownFlags(rest, ['--file', '--project'], ['--strict-quotes', '--json']);
    const absFile = resolve(requireArg(rest, '--file', '参数错误：请通过 --file <datasheets/chip.json> 指定待校验的规格书草案文件。'));
    if (!existsSync(absFile)) throw new Error(`未找到规格书草案文件：${absFile}`);
    const parsed = JSON.parse(readFileSync(absFile, 'utf-8'));
    const projectPath = getArgValue(rest, '--project');
    const snapshot = projectPath ? (await collectSnapshotFromProject(projectPath)).snapshot : undefined;
    const results = (Array.isArray(parsed) ? parsed : [parsed]).map((rawProfile) => validateDatasheetDraft({ rawProfile, snapshot, strictQuotes: rest.includes('--strict-quotes') }));
    const allOk = results.every((r) => r.ok);
    if (rest.includes('--json')) printJson({ ok: allOk, file: absFile, results });
    else {
      console.log(`[OhmWatch] Datasheet Draft Validation: ${allOk ? 'PASS' : 'FAIL'} (${absFile})`);
      for (const r of results) {
        console.log(`\n  Profile: ${r.profileId ?? '(invalid)'} | Status: ${r.ok ? 'PASS' : 'FAIL'}`);
        for (const e of r.errors) console.log(`    [ERROR] ${e}`);
        for (const w of r.warnings) console.log(`    [WARN]  ${w}`);
        if (r.matchedComponents.length) console.log(`    Matched Board Components: ${r.matchedComponents.map((c) => `${c.designator}(${c.partNumber}, ${c.pinCount}p)`).join(', ')}`);
        for (const pm of r.pinRuleMatches) {
          console.log(`    PinRule ${pm.ruleCode} (/${pm.pinNameRegex}/): ${pm.matchedPins.length ? pm.matchedPins.map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})=${p.net}`).join(', ') : '0 pins matched (CHECK REGEX!)'}`);
        }
        if (r.dryRunFindings.length) {
          console.log(`    Dry-Run Preview Findings (${r.dryRunFindings.length}):`);
          for (const f of r.dryRunFindings) console.log(`      * [${f.severity.toUpperCase()}] ${f.ruleId}: ${f.title}`);
        }
      }
    }
    if (!allOk) process.exitCode = 1;
    return;
  }
  if (subcmd !== 'approve' && subcmd !== 'revoke') throw new Error(`参数错误：未知 datasheet 子命令 "${subcmd}"（仅支持 gaps、validate、approve 或 revoke）。`);
  if (rest.includes('--yes') || rest.includes('-y')) throw new Error('安全限制 [NON_INTERACTIVE_APPROVAL_FORBIDDEN]：禁止使用 --yes/-y 跳过 Datasheet 人工审批确认。');
  assertKnownFlags(rest, ['--project', '--profile', '--document', '--source', '--revision'], []);

  const rawProject = requireArg(rest, '--project', '参数错误：必须提供 --project <项目路径>。');
  const targetProfileId = requireArg(rest, '--profile', '参数错误：必须提供 --profile <profileId>。').trim();
  const rawDocument = requireArg(rest, '--document', '参数错误：必须提供 --document <规格书PDF路径>。');
  if (process.stdin.isTTY !== true) throw new Error('安全限制 [TTY_REQUIRED]：stdin 非交互式终端（禁止管道或重定向输入），Datasheet 人工审批必须在真实交互终端中执行。');
  if (process.stdout.isTTY !== true) throw new Error('安全限制 [TTY_REQUIRED]：stdout 非交互式终端（禁止重定向输出），审批摘要必须真实展示在交互终端中。');

  const { realPath: trustedProjectPath } = resolveTrustedProjectPath(rawProject.trim());
  const store = new WorkflowStore(undefined, { projectPath: trustedProjectPath });
  const dsDir = join(trustedProjectPath, 'datasheets');
  if (!existsSync(dsDir)) throw new Error(`项目中未找到 datasheets 目录：${dsDir}`);

  let matchedProfile: Record<string, unknown> | null = null;
  for (const fn of readdirSync(dsDir).sort()) {
    if (!fn.toLowerCase().endsWith('.json')) continue;
    const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).profileId === targetProfileId) {
        const checked = validateProjectDatasheetProfile(item);
        if (!checked.ok) throw new Error(`安全拒绝 [INVALID_DATASHEET_PROFILE]：Profile "${targetProfileId}" 未通过安全校验（${checked.reason}）。`);
        matchedProfile = item as Record<string, unknown>; break;
      }
    }
    if (matchedProfile) break;
  }
  if (!matchedProfile) throw new Error(`未在 ${dsDir} 中找到 profileId="${targetProfileId}"。`);

  const res = await executeInteractiveDatasheetApproval({
    store, projectPath: trustedProjectPath, profile: matchedProfile, documentPath: rawDocument.trim(),
    documentSource: getArgValue(rest, '--source')?.trim(), documentRevision: getArgValue(rest, '--revision')?.trim(),
    decision: subcmd === 'revoke' ? 'REVOKED' : 'APPROVED', nonInteractiveYes: false,
  });
  if (res.record) console.log(`[OhmWatch] 已记录 Datasheet ${res.decision}：approvalId=${res.record.approvalId} | keyProtection=${res.record.keyProtection}`);
  else { console.log(`[OhmWatch] 已取消/拒绝 Datasheet 审批（decision=${res.decision}，未生成 APPROVED 记录）。`); process.exitCode = 1; }
}

async function cmdAgent(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage:\n  node src/index.ts agent --project <dir_or_eprj3> --task "<review task>" [--json]\n\nOptions:\n  --project <path>   Trusted .eprj3 file or project directory (validated by PathGuard)\n  --task <text>      Circuit review task description\n  --json             Output raw PlannedAgentResult as JSON\n  --help, -h         Show this help message\n\nSecurity:\n  Read-only deterministic Planned Agent Workflow only (explicitFixPlanRequested=false, enableAiReview=false).');
    return;
  }
  assertKnownFlags(args, ['--project', '--task'], ['--json']);
  const counts: Record<string, number> = { '--project': 0, '--task': 0, '--json': 0 };
  for (let i = 0; i < args.length; i++) { const tok = args[i]!; if (tok in counts) { counts[tok]!++; if (tok !== '--json') i++; } }
  for (const flag of ['--project', '--task', '--json'] as const) if (counts[flag]! > 1) throw new Error(`参数错误：${flag} 选项重复指定。`);
  const rawProject = requireArg(args, '--project', '参数错误：agent 命令必须提供 --project <项目路径>。');
  const rawTask = requireArg(args, '--task', '参数错误：agent 命令必须提供 --task "<审查任务>"。');
  const { realPath: trusted } = resolveTrustedProjectPath(rawProject.trim());
  const result = await runPlannedAgent({
    projectPath: trusted, task: rawTask.trim(), store: new WorkflowStore(undefined, { projectPath: trusted }),
    explicitFixPlanRequested: false, enableAiReview: false,
  });
  if (args.includes('--json')) printJson(result);
  else {
    console.log(`[OhmWatch] Agent State: ${result.state} | Completeness: ${result.completeness} | Duration: ${result.durationMs}ms`);
    console.log(`[OhmWatch] Task: ${result.taskId} | Plan: ${result.planId}${result.authorizedProjectId ? ` | Project: ${result.authorizedProjectId}` : ''}${result.scanId ? ` | Scan: ${result.scanId}` : ''}\n[OhmWatch] Deterministic Findings: ${result.deterministicFindingCount}`);
    if (result.topologicalOrder.length) console.log(`[OhmWatch] Steps: ${result.topologicalOrder.map((id) => `${id}=${result.stepResults[id]?.status ?? 'UNKNOWN'}`).join(' -> ')}`);
    if (result.degradedReasons.length) console.log(`[OhmWatch] Degraded Reasons: ${result.degradedReasons.join('; ')}`);
    if (result.errorCode || result.errorMessage) console.log(`[OhmWatch] Error: [${result.errorCode ?? 'ERROR'}] ${result.errorMessage ?? 'Execution did not succeed.'}`);
    console.log(`[OhmWatch] Summary: ${result.summaryText}`);
  }
  if (result.state !== 'SUCCEEDED') process.exitCode = 1;
}

async function cmdLlm(args: string[]): Promise<void> {
  const [subcmd, ...rest] = args;
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log('Usage:\n  node src/index.ts llm smoke --enable-ai-review [--json]\n  node src/index.ts llm review --project <dir_or_eprj3> --enable-ai-review [--json] [--out <file.json>]\n\nSecurity:\n  - Disabled by default; --enable-ai-review must be passed explicitly.\n  - Strictly read-only (zero tools, zero FixPlan, zero project modifications); every candidate passes Evidence Validator.\n  - API key & trusted custom endpoint are read strictly from runtime env vars (never CLI args or project files).');
    return;
  }
  if (subcmd === 'smoke') {
    assertKnownFlags(rest, [], ['--enable-ai-review', '--json']);
    const budget = reasoningBudgetFor(process.env.OHMWATCH_LLM_MODEL?.trim() || getVendorPreset(process.env.OHMWATCH_LLM_PROVIDER)?.defaultModel);
    const result = await new ControlledLLMGateway({ enableAiReview: rest.includes('--enable-ai-review'),
      provider: () => createLlmProviderFromEnv(process.env, undefined, budget), store: new WorkflowStore(), budget }).invoke({
      runId: `llmsmoke_${Date.now().toString(36)}`, taskLabel: 'Phase 4.3.1 Controlled LLM Provider Smoke Test',
      untrustedData: { probe: 'ohmwatch-phase4.3.1-smoke', instruction: 'Return minimal JSON confirming connectivity.' },
    });
    if (rest.includes('--json')) printJson(result);
    else if (!result.executed) console.log('[OhmWatch] LLM Gateway disabled by default (pass --enable-ai-review to run real provider smoke test).');
    else if (result.output) console.log(`[OhmWatch] LLM Smoke OK | provider=${result.output.providerId} | model=${result.output.model} | trustLevel=${result.output.trustLevel} | validationStatus=${result.output.validationStatus} | latency=${result.output.latencyMs}ms | responseHash=${result.output.responseHash}`);
    return;
  }
  if (subcmd === 'review') {
    assertKnownFlags(rest, ['--project', '--out'], ['--enable-ai-review', '--json']);
    const outPath = getArgValue(rest, '--out');
    const { realPath: trusted } = resolveTrustedProjectPath(requireArg(rest, '--project', '参数错误：llm review 必须提供 --project <dir_or_eprj3>。').trim());
    const store = new WorkflowStore(undefined, { projectPath: trusted }), loaded = await collectSnapshotFromProject(trusted);
    const { findings: deterministicFindings } = runDeterministicAuditWithCoverage(loaded.snapshot, { projectRootDir: loaded.projectRootDir });
    const review = await runControlledSemanticReview({ enableAiReview: rest.includes('--enable-ai-review'),
      snapshot: loaded.snapshot, deterministicFindings, store, budget: reasoningBudgetFor(process.env.OHMWATCH_LLM_MODEL?.trim() || getVendorPreset(process.env.OHMWATCH_LLM_PROVIDER)?.defaultModel) });
    if (outPath) writeFileEnsuringDir(outPath, JSON.stringify(review, null, 2));
    if (rest.includes('--json')) { printJson(review); return; }
    const pr = review.projection;
    console.log(`[OhmWatch] Controlled Review | project=${review.project.name} | det=${review.deterministic.count} | payload=${pr.payloadBytes}B (comps=${pr.includedComponents}/${pr.totalComponents}, nets=${pr.includedNets}/${pr.totalNets}, truncated=${pr.truncated})`);
    if (!review.executed) { console.log('[OhmWatch] AI Semantic Review disabled by default (pass --enable-ai-review to run via ControlledLLMGateway).'); return; }
    console.log(`[OhmWatch] LLM Gateway | provider=${review.gateway?.providerId} | model=${review.gateway?.model} | latency=${review.gateway?.latencyMs}ms | tokens=${review.gateway?.usage.inputTokens ?? '?'}/${review.gateway?.usage.outputTokens ?? '?'}`);
    const s = review.semantic;
    console.log(`[OhmWatch] Evidence Validator | raw=${s.rawCandidateCount} | accepted=${s.acceptedCount} | droppedHallucination=${s.hallucinationDroppedCount} | droppedUnrelatedNet=${s.unrelatedNetDroppedCount} | droppedDuplicate=${s.duplicateDroppedCount}${s.parseError ? ` | parseError=${s.parseError}` : ''}`);
    printFindingList(s.verifiedFindings.map((f) => ({ ...f, headerTag: `[${f.severity.toUpperCase()} | ${f.validationLevel}/${f.evidenceStatus}] ${f.ruleId}` })));
    return;
  }
  throw new Error(`参数错误：未知 llm 子命令 "${subcmd}"（仅支持 smoke 或 review）。`);
}

async function cmdPolicy(args: string[]): Promise<void> {
  const [subcmd, ...rest] = args;
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log(`Usage:\n  node src/index.ts policy presets [--json]\n  node src/index.ts policy init --project <dir_or_epro2> [--preset <name>] [--out <ohmwatch.policy.json>] [--json]\n  node src/index.ts policy validate --file <ohmwatch.policy.json> [--json]\n\nBuilt-in Presets: ${ALL_BOARD_PRESETS.join(', ')}\nSafety: Fatal hardware safety floor rules cannot be globally disabled; scoped per-device/per-net waivers require an explicit reason.`);
    return;
  }
  if (subcmd === 'presets') {
    assertKnownFlags(rest, [], ['--json']);
    if (rest.includes('--json')) { printJson(BUILTIN_BOARD_PRESETS); return; }
    console.log('[OhmWatch] Built-in Board Policy Presets:');
    for (const name of ALL_BOARD_PRESETS) {
      const p = BUILTIN_BOARD_PRESETS[name];
      console.log(`  - ${name}: ${p.description}\n      rules: derate=${p.rules.capDeratingFactor}x, i2c=${p.rules.i2cPullupPolicy}, smtExt=${p.rules.smtExtendedCheck} | autofix: pkg=${p.autofix.preferredPackage}, i2c=${p.autofix.i2cPullupValue}, mode=${p.autofix.placementMode}`);
    }
    return;
  }
  if (subcmd === 'init') {
    assertKnownFlags(rest, ['--project', '--preset', '--out'], ['--json']);
    const projectPath = getArgValue(rest, '--project'), outPath = getArgValue(rest, '--out'), presetName = parsePresetFlag(getArgValue(rest, '--preset'));
    const rec = projectPath ? profileBoardFromSnapshot((await collectSnapshotFromProject(projectPath)).snapshot) : undefined;
    const finalPolicy = presetName ? clonePresetPolicy(presetName) : rec?.suggestedPolicy ?? clonePresetPolicy('mcu-mainboard');
    if (outPath) writeFileEnsuringDir(outPath, JSON.stringify(finalPolicy, null, 2) + '\n');
    if (rest.includes('--json')) { printJson({ recommendedPreset: rec?.recommendedPreset ?? finalPolicy.preset, reasons: rec?.reasons ?? [], signals: rec?.signals ?? null, writtenPath: outPath ? resolve(outPath) : null, policy: finalPolicy }); return; }
    if (rec) {
      console.log(`[OhmWatch] Board Profile Recommendation: ${rec.recommendedPreset} (maxV=${rec.signals.maxVoltage ?? 'unknown'}, ICs=${rec.signals.activeIcCount}, pkg=${rec.signals.dominantPackage})`);
      for (const r of rec.reasons) console.log(`  * ${r}`);
    }
    if (outPath) console.log(`[OhmWatch] Policy written to: ${resolve(outPath)}`); else printJson(finalPolicy);
    return;
  }
  if (subcmd === 'validate') {
    assertKnownFlags(rest, ['--file'], ['--json']);
    const abs = resolve(requireArg(rest, '--file', '参数错误：请通过 --file <ohmwatch.policy.json> 指定待校验的策略文件。'));
    if (!existsSync(abs)) throw new Error(`未找到策略文件：${abs}`);
    const res = validateBoardPolicy(JSON.parse(readFileSync(abs, 'utf-8')));
    if (rest.includes('--json')) printJson({ file: abs, ...res });
    else {
      console.log(`[OhmWatch] Policy Validation: ${res.ok ? 'PASS' : 'FAIL'} (${abs})`);
      for (const e of res.errors) console.log(`  [ERROR] ${e}`);
      if (res.ok && res.policy) {
        const p = res.policy;
        console.log(`  Summary: preset=${p.preset ?? 'custom'} | derate=${p.rules.capDeratingFactor}x | i2c=${p.rules.i2cPullupPolicy} | smtExt=${p.rules.smtExtendedCheck} | autofix=(${p.autofix.allowedKinds.join(',')}; pkg=${p.autofix.preferredPackage}; i2c=${p.autofix.i2cPullupValue}; mode=${p.autofix.placementMode}) | waivers=${p.waivers?.length ?? 0}`);
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  throw new Error(`参数错误：未知 policy 子命令 "${subcmd}"（仅支持 presets、init 或 validate）。`);
}

function cmdKnowledge(args: string[]): void {
  const sub = args[0] ?? 'list';
  if (sub === '--help' || sub === '-h') {
    console.log('Usage:\n  node src/index.ts knowledge list [--json]\n  node src/index.ts knowledge clear [--mpn <mpn>] [--json]\n  node src/index.ts knowledge revalidate [--mpn <mpn>] [--json]\n  node src/index.ts knowledge audit-builtin [--json]');
    return;
  }
  const rest = args.slice(1);
  if (sub === 'list') {
    assertKnownFlags(rest, [], ['--json']);
    const entries = listDynamicKnowledgeEntries();
    if (rest.includes('--json')) printJson(entries);
    else if (!entries.length) console.log('本地动态器件知识缓存为空。');
    else for (const e of entries) console.log(`- ${e.fullMpn} [${e.trustTier}] mfr=${e.manufacturer ?? 'unknown'} pkg=${e.packageName ?? 'any'} sha256=${e.documentSha256.slice(0, 12)} facts=${e.verifiedFacts.length}`);
  } else if (sub === 'clear') {
    assertKnownFlags(rest, ['--mpn'], ['--json']);
    const res = clearDynamicKnowledgeCache({ mpnFilter: getArgValue(rest, '--mpn') });
    console.log(rest.includes('--json') ? JSON.stringify(res) : `已清除 ${res.removedCount} 条本地动态器件知识缓存。`);
  } else if (sub === 'revalidate') {
    assertKnownFlags(rest, ['--mpn'], ['--json']);
    const res = markDynamicKnowledgeForRevalidation({ mpnFilter: getArgValue(rest, '--mpn') });
    console.log(rest.includes('--json') ? JSON.stringify(res) : `已标记 ${res.markedCount} 条缓存为待重新验证。`);
  } else if (sub === 'audit-builtin') {
    assertKnownFlags(rest, [], ['--json']);
    const a = auditBuiltinProfileEvidence();
    if (rest.includes('--json')) printJson(a);
    else console.log(`Builtin Profiles Audit: total=${a.totalProfiles}, verifiedWithProvenance=${a.verifiedWithProvenanceCount}, citedPendingHash=${a.citedPendingHashCount}, missingCitation=${a.missingCitationCount}, physicsConflict=${a.physicsConflictCount}`);
  } else throw new Error(`未知 knowledge 子命令："${sub}"（可选：list, clear, revalidate, audit-builtin）。`);
}

async function cmdCorpus(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage:\n  node src/index.ts corpus --dir <folder> [--limit <n>] [--out <report.md>] [--json]');
    return;
  }
  assertKnownFlags(args, ['--dir', '--limit', '--out'], ['--json']);
  const dirPath = requireArg(args, '--dir', '请通过 --dir <folder> 指定要批量校准的工程目录。');
  const limitVal = Number(getArgValue(args, '--limit') ?? '30'), outMd = getArgValue(args, '--out');
  const report = await runCorpusCalibration({ dirPath, limit: Number.isFinite(limitVal) && limitVal > 0 ? limitVal : 30, onProgress: (m) => process.stderr.write(`${m}\n`) });
  const md = renderCorpusReportMarkdown(report);
  if (outMd) writeFileSync(resolve(outMd), md, 'utf-8');
  if (args.includes('--json')) printJson(report); else console.log(md);
}

async function cmdUi(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage:\n  node src/index.ts ui [--desktop]');
    return;
  }
  assertKnownFlags(args, [], ['--desktop']);
  const { spawn } = await import('node:child_process');
  const uiDir = fileURLToPath(new URL('../ui/', import.meta.url)), isWin = process.platform === 'win32';
  if (!existsSync(join(uiDir, 'server', 'index.ts'))) throw new Error('UI unavailable in CLI package. Use the desktop release or run npm ci --prefix ui in a source checkout.');
  const child = args.includes('--desktop')
    ? spawn(isWin ? 'npm.cmd' : 'npm', ['run', 'desktop:dev'], { cwd: uiDir, stdio: 'inherit', shell: isWin })
    : spawn(process.execPath, ['server/index.ts'], { cwd: uiDir, stdio: 'inherit' });
  await new Promise<void>((ok, fail) => {
    child.once('error', fail);
    child.once('exit', code => code === 0 ? ok() : fail(new Error(`UI exited with status ${code}`)));
  });
}

async function cmdMcp(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'Usage:',
      '  node src/index.ts mcp                 Start standard stdio MCP server (17 read-only/plan-only tools)',
      '  node src/index.ts mcp --print-config  Print ready-to-paste mcpServers JSON snippet for AI clients',
      '',
      'Security:',
      '  Exposes read-only inspection, math, datasheet validation, policy, evidence verification, locate, visual export,',
      '  and plan-only tools. Never exposes approve, apply, fix, or shell tools.',
    ].join('\n'));
    return;
  }
  if (args.includes('--print-config')) {
    const entryPath = resolve(process.argv[1] || join(process.cwd(), 'src/index.ts'));
    printJson({
      mcpServers: {
        ohmwatch: {
          command: 'node',
          args: [entryPath, 'mcp'],
        },
      },
    });
    return;
  }
  await startMcpStdioServer(TOOL_VERSION);
}

async function cmdDiff(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'Usage:',
      '  node src/index.ts diff --base <path> --head <path> [--offline] [--policy <file>] [--preset <name>] [--stage <SCH,PCB,GBR,SYNC|ALL>] [--json] [--out <file.json>] [--out-md <file.md>]',
      '',
      'Inputs:',
      '  --base <path>    Base revision (.epro2/.epro/.eprj3/dir or existing scan JSON report)',
      '  --head <path>    Head revision (.epro2/.epro/.eprj3/dir or existing scan JSON report)',
      '  --offline        Parse EasyEDA projects offline without invoking lceda-pro CLI',
      '  --policy <file>  Optional board policy JSON (used to evaluate waiver validity)',
      '  --preset <name>  Optional built-in board policy preset',
      '  --json           Print structured RevisionDiffReport JSON to stdout',
      '  --out <file>     Write structured RevisionDiffReport JSON to file',
      '  --out-md <file>  Write Markdown revision diff report to file',
    ].join('\n'));
    return;
  }
  assertKnownFlags(args, ['--base', '--head', '--policy', '--preset', '--stage', '--out', '--out-md'], ['--offline', '--json']);
  const basePath = requireArg(args, '--base', '参数错误：diff 命令必须提供 --base <path>。');
  const headPath = requireArg(args, '--head', '参数错误：diff 命令必须提供 --head <path>。');
  const policyPath = getArgValue(args, '--policy');
  const presetName = parsePresetFlag(getArgValue(args, '--preset'));
  const stageRaw = getArgValue(args, '--stage');
  const outPath = getArgValue(args, '--out');
  const outMdPath = getArgValue(args, '--out-md');
  const offline = args.includes('--offline');
  const asJson = args.includes('--json');

  let stages: Array<'SCH' | 'PCB' | 'GBR' | 'SYNC'> | undefined;
  if (stageRaw) {
    const tokens = stageRaw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (!tokens.includes('ALL')) {
      for (const tok of tokens) {
        if (!['SCH', 'PCB', 'GBR', 'SYNC'].includes(tok)) {
          throw new Error(`参数错误：未知 --stage "${tok}"（可选：SCH, PCB, GBR, SYNC, ALL）。`);
        }
      }
      stages = [...new Set(tokens)] as Array<'SCH' | 'PCB' | 'GBR' | 'SYNC'>;
    }
  }

  const resolvedPolicy = policyPath || presetName
    ? loadEffectiveBoardPolicy({ explicitPolicyPath: policyPath, presetName }).policy
    : undefined;

  const report = await diffRevisionTargets({
    basePath,
    headPath,
    offline,
    policyPath,
    policy: resolvedPolicy,
    stages,
    toolVersion: TOOL_VERSION,
  });

  if (outPath) writeFileEnsuringDir(outPath, JSON.stringify(report, null, 2) + '\n');
  if (outMdPath) writeFileEnsuringDir(outMdPath, renderRevisionDiffMarkdown(report));
  if (asJson) printJson(report);
  else console.log(renderRevisionDiffMarkdown(report));
}

function printUsage(): void {
  console.log([
    'Usage:',
    '  node src/index.ts doctor [--json]',
    '  node src/index.ts brief [--chips <list>] [--project <path>] [--preset <name>] [--interfaces <list>] [--layers <2|4|6>] [--out <file.md>] [--json]',
    '  node src/index.ts policy presets | init --project <path> [--preset <name>] [--out <file>] | validate --file <file>',
    '  --sim-preflight (quick only) 离线局部直流/电路预检（非整板功能/实板硬件签核）',
    '  node src/index.ts scan [--project <dir|.eprj3|.epro|.epro2>] [--gerber <dir|zip>] [--fab <profileId>] [--stage <SCH,PCB,GBR,SYNC|ALL>] [--mode quick|dynamic|deep] [--force-rescan] [--offline] [--sim-preflight] [--local-pdf <mpn=file.pdf>] [--policy <file>] [--preset <name>] [--dump-snapshot <file.json>] [--verbose] [--json] [--out <file.json>] [--out-md <file.md>] [--out-html <file.html>]',
    '    AI / LLM options (deep mode only): [--ai] [--ai-brief] [--allow-external-upload] [--enable-web-search] [--provider <id>] [--vendor <id>] [--protocol <openai-compatible|openai-responses|anthropic|gemini|azure>] [--base-url <url>] [--model <id>] [--api-key-env <ENV_VAR>] [--reasoning-effort <low|medium|high|xhigh>] [--thinking-budget <tokens>] [--include-thoughts <true|false>] [--cross-review-model <id>] [--external-budget-ms <ms>] [--external-request-timeout-ms <ms>] [--external-max-concurrency <1-4>]',
    '  node src/index.ts diff --base <path> --head <path> [--offline] [--policy <file>] [--preset <name>] [--json] [--out <file.json>] [--out-md <file.md>]',
    '  node src/index.ts knowledge list | clear [--mpn <mpn>] | revalidate [--mpn <mpn>] | audit-builtin [--json]',
    '  node src/index.ts datasheet gaps --project <path> | validate --file <json> [--project <path>] [--strict-quotes] | approve/revoke ...',
    '  node src/index.ts plan --project <dir_or_eprj3> [--policy <file>] [--preset <name>] [--kinds <list>] [--exclude <list>] [--pkg <0402|0603|0805>] [--json]',
    '  node src/index.ts approve --plan <PLAN_ID>',
    '  node src/index.ts apply --plan <PLAN_ID> [--export-epro2] [--export-png] [--json]',
    '  node src/index.ts verify --run <RUN_ID> [--json]',
    '  node src/index.ts cleanup [--json]',
    '  node src/index.ts agent --project <dir_or_eprj3> --task "<review task>" [--json]',
    '  node src/index.ts mcp [--print-config]',
    '  node src/index.ts corpus --dir <folder> [--limit 20] [--out <report.md>] [--json]',
    '  node src/index.ts ui [--desktop]',
    '  node src/index.ts --help | --version',
  ].join('\n'));
}

async function main(): Promise<void> {
  const [cmd = '--help', ...rest] = process.argv.slice(2);
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { printUsage(); return; }
  if (cmd === '--version' || cmd === '-v') { console.log(`ohmwatch v${TOOL_VERSION}`); return; }
  const handlers: Record<string, (a: string[]) => Promise<void> | void> = {
    doctor: cmdDoctor, brief: cmdBrief, policy: cmdPolicy, agent: cmdAgent, llm: cmdLlm, scan: cmdScan, diff: cmdDiff,
    plan: cmdPlan, approve: cmdApprove, datasheet: cmdDatasheet, knowledge: cmdKnowledge,
    apply: cmdApply, verify: cmdVerify, cleanup: cmdCleanup, fix: cmdFix,
    bench: () => { throw new Error('安全限制 [LEGACY_LLM_PATH_DISABLED]：旧版 bench CLI 直接真实模型网络出口已停用，防止绕过 ControlledLLMGateway 策略、预算与审计。'); },
    corpus: cmdCorpus, mcp: cmdMcp, ui: cmdUi,
  };
  const handler = handlers[cmd];
  if (!handler) { if (!rest.includes('--json')) printUsage(); throw new Error(`未知命令："${cmd}"。请使用 --help 查看可用命令。`); }
  await handler(rest);
}

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await closeHeadlessSessions();
    cleanupActiveStages();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    const code = message.match(/^(EPRO2_[A-Z_0-9]+|OFFLINE_NO_EVIDENCE)\b|\[(ARCHIVE_TOO_LARGE|PATH_OUTSIDE_ALLOWED_ROOT)\]/);
    printJson({ tool: 'OhmWatch', error: { code: code?.[1] ?? code?.[2] ?? 'CLI_ERROR', message } });
  } else console.error('[OhmWatch] Error:', message);
  process.exitCode = 1;
});
