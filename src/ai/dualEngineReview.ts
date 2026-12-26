// SPDX-License-Identifier: AGPL-3.0-only
import { atomicWriteJson } from '../security/stateFiles.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCircuitContext } from '../analyzer/circuitContext.ts';
import { checkCrossCoverage, parseReviewContent } from '../analyzer/semanticAudit.ts';
import type { AuditCoverage, AuditFinding } from '../analyzer/types.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/builtinProfiles.ts';
import { runAdaptiveAudit, type DynamicDeviceResolutionRecord, type DynamicScanOptions, type ScanMode } from '../datasheet/dynamicPipeline.ts';
import { getVerifiedDynamicProfiles } from '../datasheet/dynamicCache.ts';
import { CONTROLLED_LLM_PROMPT_VERSION, ControlledLLMGateway, type AllowedGatewayTaskLabel } from '../llm/controlledGateway.ts';
import { estimateLlmCostUsd, type LlmRequestBudget } from '../llm/providerConfig.ts';
import { LlmGatewayError, redactLlmSecrets } from '../llm/providerErrors.ts';
import type { LLMProvider } from '../llm/providerResponse.ts';
import { WorkflowStore } from '../security/approval.ts';
import { buildDeterministicBoardUnderstanding, type BoardFunctionalUnderstanding, type UserIntentOverride } from './boardIntent.ts';
import { gerberSegments, verifyAiCandidateFinding } from './findingVerifier.ts';
import { HardwareAnalysisToolset, READ_ONLY_HARDWARE_TOOL_CATALOG } from './hardwareTools.ts';
import { buildCompactInvestigationHints, buildInvestigationPacket, type InvestigationPacket } from './investigationPacket.ts';
import type {
  AiCandidateFinding, AiReviewStage, AiToolCallRecord, DeterministicCrossReviewNote,
  HardwareDebugDiagnosisResult, HardwareFaultTreeCandidate, MissingConditionPromptItem, VerifiedAiFinding,
} from './reviewTypes.ts';

export type DualEngineScanMode = ScanMode | 'debug';

export interface DualEngineReviewOptions extends DynamicScanOptions {
  mode?: DualEngineScanMode;
  enableAiReview?: boolean;
  propagateGatewayErrors?: boolean;
  allowExternalTransmission?: boolean;
  enableWebSearch?: boolean;
  aiStages?: AiReviewStage[];
  provider?: LLMProvider | (() => LLMProvider);
  modelIdForCache?: string;
  crossReviewProvider?: LLMProvider | (() => LLMProvider);
  crossReviewModelIdForCache?: string;
  aiCacheDir?: string;
  aiBudget?: Partial<LlmRequestBudget>;
  maxToolCalls?: number;
  maxAiRounds?: number;
  store?: WorkflowStore;
  userIntentOverride?: UserIntentOverride;
  debugSymptom?: string;
  debugMeasurements?: Record<string, string>;
}

type PhaseStatus = 'PASS' | 'UNKNOWN' | 'N/A';
interface ReviewCoverage {
  stages: Partial<Record<AiReviewStage, { independent: PhaseStatus; followUp: PhaseStatus; limited: boolean; reason?: string }>>;
  cross: { status: PhaseStatus; total: number; missing: string[]; invalid: number; reason?: string };
}
interface PriorReview { ref: string; stage: AiReviewStage; candidate: AiCandidateFinding; status: 'PENDING' | 'REVISED' | 'REFUTED' }

export interface DualEngineReviewResult {
  reviewCoverage?: ReviewCoverage;
  priorReviews?: PriorReview[];
  mode: DualEngineScanMode;
  deterministicFindings: AuditFinding[];
  coverage: AuditCoverage;
  dynamicResolutions: DynamicDeviceResolutionRecord[];
  boardIntent: BoardFunctionalUnderstanding;
  investigationPacket: InvestigationPacket;
  aiFindings: VerifiedAiFinding[];
  /** Diagnostic only. Never included in final findings or cross-review. */
  pendingPriorGrounded?: number;
  aiVerifiedFindings: VerifiedAiFinding[];
  aiSupportedRisks: VerifiedAiFinding[];
  aiHypotheses: VerifiedAiFinding[];
  aiRejectedFindings: VerifiedAiFinding[];
  crossReviewNotes: DeterministicCrossReviewNote[];
  missingConditionPrompts: MissingConditionPromptItem[];
  toolCalls: AiToolCallRecord[];
  debugDiagnosis?: HardwareDebugDiagnosisResult;
  telemetry: {
    aiExecuted: boolean; aiCacheHit: boolean; aiComplete?: boolean; totalTokensUsed: number; estimatedCostUsd: number | null;
    stageReviewsExecuted: AiReviewStage[]; toolCallCount: number; durationMs: number;
    dynamicCacheHitCount: number; externalQueryCount: number;
    crossReviewModel?: string; webSearchEnabled?: boolean;
  };
  warnings: string[];
}

const validatorVersion = 'target-coverage-v5';
const cacheLifetimeMs = 24 * 60 * 60 * 1000;

interface CachedAiReviewRecord {
  validatorVersion: string;
  reviewCoverage: ReviewCoverage;
  priorReviews: PriorReview[];
  cacheKey: string; savedAt: string; aiFindings: VerifiedAiFinding[];
  crossReviewNotes: DeterministicCrossReviewNote[];
}

const getAiCacheFile = (cacheDir: string | undefined, key: string) =>
  join(cacheDir ?? join(homedir(), '.ohmwatch', 'ai-review-cache'), `${key}.json`);

function computeAiCacheKey(params: { snapshot: ProjectSnapshot; policy?: unknown; evidenceFingerprint: string; modelId: string; mode: string }): string {
  const { capturedAt: _, ...stableSnapshot } = params.snapshot;
  return createHash('sha256').update(JSON.stringify({
    validatorVersion, cacheLifetimeMs, promptVersion: CONTROLLED_LLM_PROMPT_VERSION,
    snapshot: stableSnapshot, policy: params.policy ?? null,
    evidenceFingerprint: params.evidenceFingerprint, modelId: params.modelId, mode: params.mode,
  }), 'utf-8').digest('hex').slice(0, 24);
}

function loadAiCache(cacheDir: string | undefined, key: string, stages: AiReviewStage[],
  targets: Parameters<typeof checkCrossCoverage>[0], verify: (finding: VerifiedAiFinding) => boolean): CachedAiReviewRecord | null {
  const path = getAiCacheFile(cacheDir, key);
  if (!existsSync(path)) return null;
  try {
    if (statSync(path).size > 8 * 1024 * 1024) return null;
    const { digest, ...parsed } = JSON.parse(readFileSync(path, 'utf-8')) as CachedAiReviewRecord & {digest: string};
    if (digest !== createHash('sha256').update(JSON.stringify(parsed)).digest('hex')) return null;
    const age = Date.now() - Date.parse(parsed.savedAt);
    if (parsed.cacheKey !== key || parsed.validatorVersion !== validatorVersion ||
        !Number.isFinite(age) || age < 0 || age > cacheLifetimeMs) return null;
    const { stages: coverage, cross } = parsed.reviewCoverage;
    if (Object.keys(coverage).length !== stages.length || stages.some(stage => {
      const state = coverage[stage];
      return !state || state.independent !== 'PASS' || state.limited !== false || !['PASS','N/A'].includes(state.followUp);
    })) return null;
    if (cross.total !== targets.length || cross.invalid !== 0 || !Array.isArray(cross.missing) || cross.missing.length ||
        cross.status !== (targets.length ? 'PASS' : 'N/A') || !Array.isArray(parsed.crossReviewNotes) ||
        !checkCrossCoverage(targets, parsed.crossReviewNotes).complete ||
        parsed.crossReviewNotes.some(note => !note.preservesDeterministicFinding || !note.ref)) return null;
    parseReviewContent(JSON.stringify({ reviews: parsed.crossReviewNotes }), 'cross');
    if (!Array.isArray(parsed.priorReviews) || parsed.priorReviews.some(r =>
      !stages.includes(r.stage) || !r.ref || !['REVISED','REFUTED'].includes(r.status) ||
      !parseAiCandidateFindings([r.candidate]).length)) return null;
    if (!Array.isArray(parsed.aiFindings) || parsed.aiFindings.some(f =>
      !stages.includes(f.stage) || f.sourceEngine !== 'ai_independent_review' || f.autoFixable !== false ||
      !Array.isArray(f.toolEvidenceUsed) || !Array.isArray(f.verificationBasis) ||
      !parseAiCandidateFindings([f]).length || !verify(f))) return null;
    return parsed;
  } catch { return null; }
}

function saveAiCache(cacheDir: string | undefined, rec: CachedAiReviewRecord): void {
  try {
    const path = getAiCacheFile(cacheDir, rec.cacheKey);
    mkdirSync(join(path, '..'), { recursive: true });
    const digest = createHash('sha256').update(JSON.stringify(rec)).digest('hex');
    atomicWriteJson(path, { ...rec, digest });
  } catch { /* non-fatal */ }
}

export function aggregateMissingOperatingConditions(coverage: AuditCoverage, aiFindings: VerifiedAiFinding[]): MissingConditionPromptItem[] {
  const map = new Map<string, MissingConditionPromptItem>();
  const add = (item: MissingConditionPromptItem): void => {
    const prev = map.get(item.parameterKey);
    if (prev) prev.affectedChecks = Array.from(new Set([...prev.affectedChecks, ...item.affectedChecks]));
    else map.set(item.parameterKey, { ...item });
  };

  for (const rail of coverage.unknownRailNets ?? []) {
    add({
      parameterKey: `rail_voltage:${rail}`, description: `电源网络 ${rail} 电压值未知`,
      affectedChecks: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'DERATE-CAP-VOLTAGE'],
      canAcquireAutomatically: false, priority: 'high',
      suggestedMeasurementOrInput: `在 BoardPolicy.railVoltages 中声明 "${rail}" 的标称电压，或使用含电压数值的网络命名（如 +3V3）。`,
    });
  }
  for (const cap of coverage.unknownCapRated ?? []) {
    add({
      parameterKey: `cap_rated_voltage:${cap}`, description: `电容 ${cap} 缺少额定耐压参数`,
      affectedChecks: ['DERATE-CAP-VOLTAGE'], canAcquireAutomatically: true, priority: 'medium',
      suggestedMeasurementOrInput: `可通过 --mode dynamic 查询立创编号，或在器件属性中补充耐压（如 16V / 25V）。`,
    });
  }
  for (const f of aiFindings) {
    if (f.verificationStatus === 'REJECTED') continue;
    for (const mf of f.missingFacts) {
      add({
        parameterKey: `ai_missing:${mf.trim().toLowerCase().slice(0, 60)}`, description: mf.trim(),
        affectedChecks: [f.ruleId ?? f.id], canAcquireAutomatically: false,
        priority: f.severity === 'critical' || f.severity === 'high' ? 'high' : 'medium',
        suggestedMeasurementOrInput: f.recommendedVerification || '请补充对应工况或实测数据。',
      });
    }
  }
  return Array.from(map.values());
}

export function diagnoseHardwareSymptom(params: {
  symptom: string; measurements?: Record<string, string>; snapshot: ProjectSnapshot;
  boardIntent: BoardFunctionalUnderstanding; deterministicFindings: AuditFinding[]; aiVerifiedFindings: VerifiedAiFinding[];
}): HardwareDebugDiagnosisResult {
  const candidates: HardwareFaultTreeCandidate[] = [];
  const sym = params.symptom.trim();
  let rank = 1;

  for (const f of params.deterministicFindings.filter((x) => x.severity === 'critical' || x.severity === 'high')) {
    candidates.push({
      rank: rank++, hypothesis: `[已确认电气缺陷] ${f.title} (${f.ruleId})`, status: 'confirmed_by_evidence',
      involvedDesignators: f.designators, involvedNets: f.nets, supportingFacts: [f.evidence],
      nextBestMeasurement: `优先排查并修复 ${f.designators.join('/')}，上电前用万用表通断档测量 ${f.nets.join('/')} 对地阻抗。`,
      expectedIfTrue: '修复或隔离该违规器件后，异常供电/过热/通信故障立即消失。',
    });
  }
  for (const af of params.aiVerifiedFindings) {
    candidates.push({
      rank: rank++, hypothesis: `[AI 独立发现并验证] ${af.title}`, status: 'confirmed_by_evidence',
      involvedDesignators: af.designators, involvedNets: af.nets, supportingFacts: af.knownFacts,
      nextBestMeasurement: af.recommendedVerification, expectedIfTrue: af.impact,
    });
  }

  const powerMod = params.boardIntent.modules.find((m) => m.kind === 'power_conversion' || m.kind === 'power_input');
  const mcuMod = params.boardIntent.modules.find((m) => m.kind === 'mcu_controller');
  const clockMod = params.boardIntent.modules.find((m) => m.kind === 'clock_boot_reset');
  if (/上电|power|发热|过热|重启|reset|voltage|电压/i.test(sym) && powerMod) {
    candidates.push({
      rank: rank++, hypothesis: `电源转换模块 (${powerMod.designators.join(', ')}) 输出欠压、过流保护或启动时序异常`, status: 'candidate_hypothesis',
      involvedDesignators: powerMod.designators, involvedNets: powerMod.nets.slice(0, 6),
      supportingFacts: [`已识别电源模块器件：${powerMod.designators.join(', ')}`],
      nextBestMeasurement: `使用示波器测量 ${powerMod.nets.slice(0, 3).join(' / ') || '主电源轨'} 上电瞬态波形与带载纹波。`,
      expectedIfTrue: '观察到电源轨跌落、周期性打嗝（hiccup）或 EN 引脚电压低于开启阈值。',
    });
  }
  if (/启动|烧录|boot|mcu|不工作|flash|swd|jtag/i.test(sym) && (mcuMod || clockMod)) {
    const desList = [...(mcuMod?.designators ?? []), ...(clockMod?.designators ?? [])];
    candidates.push({
      rank: rank++, hypothesis: `主控启动/复位/时钟链路 (${desList.join(', ')}) 电平或起振异常`, status: 'candidate_hypothesis',
      involvedDesignators: desList, involvedNets: [...(mcuMod?.nets ?? []), ...(clockMod?.nets ?? [])].slice(0, 6),
      supportingFacts: [`已识别主控/时钟模块：${desList.join(', ')}`],
      nextBestMeasurement: '测量 NRST/BOOT0 引脚静态电平及外部晶振两端起振波形。',
      expectedIfTrue: 'NRST 被拉低、BOOT 引脚处于错误启动模式或晶振未起振。',
    });
  }
  return {
    symptom: sym, providedMeasurements: params.measurements ?? {}, candidates,
    warnings: candidates.length === 0 ? ['当前故障现象未命中已确认缺陷或特定模块，建议补充关键电源轨实测电压与电流。'] : [],
  };
}

const VALID_SEVS = new Set(['critical', 'high', 'medium', 'low']);
const VALID_CATS = new Set(['electrical', 'protocol', 'derating', 'dfm', 'topology', 'power_integrity']);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);

function parseAiCandidateFindings(raw: unknown): AiCandidateFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: AiCandidateFinding[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawStage = typeof obj.stage === 'string' ? obj.stage.trim().toUpperCase() : '';
    const stage: AiReviewStage | undefined = rawStage === 'SCH' || rawStage === 'PCB' || rawStage === 'GBR' ? rawStage : undefined;
    const rawClaim = obj.claimedSpecValue && typeof obj.claimedSpecValue === 'object' && !Array.isArray(obj.claimedSpecValue)
      ? (obj.claimedSpecValue as Record<string, unknown>) : null;
    const claimedSpecValue = rawClaim && typeof rawClaim.designator === 'string' &&
      (rawClaim.parameter === 'abs_max_v' || rawClaim.parameter === 'operating_v_max' || rawClaim.parameter === 'operating_v_min') &&
      typeof rawClaim.valueV === 'number' && Number.isFinite(rawClaim.valueV)
      ? { designator: rawClaim.designator.trim(), parameter: rawClaim.parameter as 'abs_max_v' | 'operating_v_max' | 'operating_v_min', valueV: rawClaim.valueV }
      : undefined;

    out.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `ai_fnd_${i + 1}`,
      ...(typeof obj.ruleId === 'string' && obj.ruleId.trim() ? { ruleId: obj.ruleId.trim() } : {}),
      ...(stage ? { stage } : {}),
      ...(Array.isArray(obj.endpointsMm) && obj.endpointsMm.every(Number.isFinite) && { endpointsMm: obj.endpointsMm }),
      ...(typeof obj.widthMm === 'number' && { widthMm: obj.widthMm }),
      toolCallIds: strArr(obj.toolCallIds), objectIds: strArr(obj.objectIds),
      ...(typeof obj.layer === 'number' && { layer: obj.layer }),
      ...(typeof obj.boardId === 'string' && { boardId: obj.boardId }),
      category: (VALID_CATS.has(String(obj.category)) ? obj.category : 'electrical') as AiCandidateFinding['category'],
      severity: (VALID_SEVS.has(String(obj.severity)) ? obj.severity : 'medium') as AiCandidateFinding['severity'],
      title: String(obj.title ?? '').trim(),
      designators: strArr(obj.designators),
      ...(Array.isArray(obj.pins) ? { pins: strArr(obj.pins) } : {}),
      nets: strArr(obj.nets),
      ...(typeof obj.pcbRegion === 'string' && obj.pcbRegion.trim() ? { pcbRegion: obj.pcbRegion.trim() } : {}),
      ...(Array.isArray(obj.gerberLayers) ? { gerberLayers: strArr(obj.gerberLayers) } : {}),
      ...(claimedSpecValue ? { claimedSpecValue } : {}),
      ...((obj.claimedSpecValue !== undefined && (!claimedSpecValue || (rawClaim?.unit !== undefined && rawClaim.unit !== 'V'))) && { invalidSpecClaim: true }),
      discoveryReason: String(obj.discoveryReason ?? '').trim(),
      triggerCondition: String(obj.triggerCondition ?? '').trim(),
      knownFacts: strArr(obj.knownFacts),
      missingFacts: strArr(obj.missingFacts),
      evidence: String(obj.evidence ?? '').trim(),
      legalAlternatives: strArr(obj.legalAlternatives),
      impact: String(obj.impact ?? '').trim(),
      recommendedVerification: String(obj.recommendedVerification ?? '').trim(),
      optionalFixes: Array.isArray(obj.optionalFixes)
        ? obj.optionalFixes.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')).map((x) => ({
            summary: String(x.summary ?? '').trim(), changes: strArr(x.changes), basis: String(x.basis ?? '').trim(),
            ...(typeof x.sideEffects === 'string' ? { sideEffects: x.sideEffects } : {}),
          }))
        : [],
      ...(typeof obj.objectiveCheckKind === 'string' ? { objectiveCheckKind: obj.objectiveCheckKind as AiCandidateFinding['objectiveCheckKind'] } : {}),
    });
  }
  return out;
}

function fitPhysicalPayload(gateway: ControlledLLMGateway, label: AllowedGatewayTaskLabel, data: Record<string, unknown>, priority: Set<string>) {
  const summary = data.gerberSummary as Record<string, unknown> | undefined;
  const source = summary ?? data;
  const keys = summary ? ['files', 'segments'] : ['pcbComponentsSample', 'pcbTracesSample', 'pcbViasSample', 'pcbPadsSample'];
  const rows = keys.flatMap(key => (source[key] as Record<string, unknown>[]).map((item, index) => ({
    key, item, ref: key + ':' + (item.id ?? item.path ?? item.designator ?? index),
    rank: Number(priority.has(String(item.designator)) || priority.has(String(item.net))),
  }))).sort((a, b) => b.rank - a.rank);
  const make = (n: number) => {
    const selected = rows.slice(0, n);
    const fields = Object.fromEntries(keys.map(key => [key, selected.filter(r => r.key === key).map(r => r.item)]));
    return { ...data, ...(summary ? { gerberSummary: { ...summary, ...fields } } : fields),
      contextCoverage: { total: rows.length, selected: selected.map(r => r.ref), omitted: rows.length - n,
        omissionReason: n < rows.length ? 'input budget' : null } };
  };
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (gateway.fitsInputBudget(make(mid), label)) lo = mid;
    else hi = mid - 1;
  }
  const segmentLimit = rows.some(r => r.key === 'segments' && Number(r.item.totalSegments) > 64);
  const result = make(lo);
  if (segmentLimit) result.contextCoverage.omissionReason = 'segment sample limit';
  return { data: result, limited: segmentLimit || lo < rows.length || !lo };
}

function fitSchematicReviewPayload(
  gateway: ControlledLLMGateway,
  data: Record<string, unknown>,
  snapshot: ProjectSnapshot, priority: Set<string>,
): { data: Record<string, unknown>; limited: boolean } {
  const fits = (candidate: Record<string, unknown>) => gateway.fitsInputBudget(candidate, 'AI_HARDWARE_INDEPENDENT_REVIEW');
  data.contextCoverage = { totalComponents: snapshot.components.length, includedComponents: snapshot.components.length,
    selected: snapshot.components.map(c => c.designator), omittedComponents: 0, omittedToolResults: 0 };
  if (fits(data)) return { data, limited: false };

  type Row = [string, string, string, string[]];
  type Group = { designators: string[]; partNumber: string; value: string; pins: string[] };
  const powerRe = /(?:^|[_+])(?:GND|VSS|VDD|VCC|VIN|VOUT|VBUS|VBAT|VSYS|[0-9]+V[0-9]*)(?:$|[_-])/i;
  const signalRe = /(?:USB|I2C|SPI|UART|CAN|SWD|JTAG|CLK|SCL|SDA|RESET|BOOT|VBUS)/i;
  const isPassive = (c: ProjectSnapshot['components'][number]) => /^[RC](?:[0-9]|_)/i.test(c.designator) && c.pins.length === 2;
  const score = (c: ProjectSnapshot['components'][number]) =>
    /^(?:U|IC|Q|J|CN|P|SW|F|L|D|VR)(?:[0-9]|_)/i.test(c.designator) || c.pins.length > 2 ? 0
      : c.pins.some((p) => signalRe.test(p.net ?? '') || !p.net) ? 1
      : c.pins.some((p) => powerRe.test(p.net ?? '')) ? 2
      : isPassive(c) ? 4 : 3;

  const ordered = snapshot.components.map((c, i) => ({ c, i, score: priority.has(c.designator) ? -2 : c.pins.some(p => priority.has(p.net)) ? -1 : score(c) })).sort((a, b) => a.score - b.score || a.i - b.i);
  const rows: Row[] = [];
  const byKey = new Map<string, Group>();
  for (const { c } of ordered) {
    const pins = c.pins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`);
    const partNumber = c.partNumber ?? '';
    const value = c.value ?? '';
    if (isPassive(c) && partNumber && c.pins.every((p) => Boolean(p.net))) {
      const key = JSON.stringify([c.designator[0].toUpperCase(), partNumber, value, pins]);
      const g = byKey.get(key);
      if (g) g.designators.push(c.designator);
      else byKey.set(key, { designators: [c.designator], partNumber, value, pins });
    } else rows.push([c.designator, partNumber, value, pins]);
  }
  const groups: Group[] = [];
  for (const g of byKey.values()) {
    if (g.designators.length > 1) groups.push(g);
    else rows.push([g.designators[0], g.partNumber, g.value, g.pins]);
  }
  const ranks = new Map(ordered.map((e, i) => [e.c.designator, i]));
  rows.sort((a, b) => (ranks.get(a[0]) ?? 0) - (ranks.get(b[0]) ?? 0));
  groups.sort((a, b) => (ranks.get(a.designators[0]) ?? 0) - (ranks.get(b.designators[0]) ?? 0));

  const { components: _, boardSummary, investigationLeads, toolResultsFromPreviousRound, ...rest } = data;
  const toolResults = Array.isArray(toolResultsFromPreviousRound) ? toolResultsFromPreviousRound : [];
  const summary = boardSummary as { projectName?: unknown; purpose?: unknown; verifiedPowerRails?: unknown; modules?: Array<{ name?: unknown; kind?: unknown; nets?: unknown }> } | undefined;
  const baseSummary = { projectName: summary?.projectName, purpose: summary?.purpose, verifiedPowerRails: summary?.verifiedPowerRails };
  const compactSummary = summary ? { ...baseSummary, modules: Array.isArray(summary.modules) ? summary.modules.map((m) => ({ name: m.name, kind: m.kind, nets: m.nets })) : [] } : undefined;

  const make = (rowCount: number, groupCount: number, toolCount: number, includeModules: boolean, includeLeads: boolean) => {
    const selectedGroups = groups.slice(0, groupCount);
    const included = rowCount + selectedGroups.reduce((n, g) => n + g.designators.length, 0);
    return {
      ...rest,
      boardSummary: includeModules ? compactSummary : baseSummary,
      ...(includeLeads && investigationLeads !== undefined ? { investigationLeads } : {}),
      componentRowFields: ['designator', 'partNumber', 'value', 'pins'],
      componentRows: rows.slice(0, rowCount),
      repeatedPassiveGroups: selectedGroups,
      toolResultsFromPreviousRound: toolResults.slice(0, toolCount),
      contextCoverage: {
        totalComponents: snapshot.components.length, includedComponents: included, omittedComponents: snapshot.components.length - included,
        omittedToolResults: toolResults.length - toolCount,        selected: [...rows.slice(0, rowCount).map(r => r[0]), ...selectedGroups.flatMap(g => g.designators)],
        omissionReason: 'input budget', descriptionsOmitted: true, moduleMembershipsOmitted: true, moduleSummariesOmitted: !includeModules,
        note: 'Rows and group pin strings are exact. Every designator in a group has that identical pin mapping. Omitted data is unknown; do not infer missing connectivity or claim full coverage. Query component, pin/net or local subcircuit when more evidence is needed.',
      },
    };
  };

  let toolCount = toolResults.length;
  let includeModules = true;
  let includeLeads = investigationLeads !== undefined;
  let candidate = make(rows.length, groups.length, toolCount, includeModules, includeLeads);
  if (fits(candidate)) return { data: candidate, limited: true };
  includeModules = false;
  candidate = make(rows.length, groups.length, toolCount, includeModules, includeLeads);
  while (!fits(candidate) && toolCount > 0) candidate = make(rows.length, groups.length, --toolCount, includeModules, includeLeads);
  if (fits(candidate)) return { data: candidate, limited: true };

  const bsearch = (max: number, pred: (n: number) => boolean) => {
    let lo = 0, hi = max, best = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (pred(mid)) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best;
  };
  if (includeLeads && !fits(make(0, 0, toolCount, includeModules, includeLeads))) includeLeads = false;
  const bestRows = bsearch(rows.length, (m) => fits(make(m, 0, toolCount, includeModules, includeLeads)));
  const bestGroups = bsearch(groups.length, (m) => fits(make(bestRows, m, toolCount, includeModules, includeLeads)));
  return { data: make(bestRows, bestGroups, toolCount, includeModules, includeLeads), limited: true };
}

export async function runDualEngineHardwareReview(
  snapshot: ProjectSnapshot,
  options?: DualEngineReviewOptions,
): Promise<DualEngineReviewResult> {
  const t0 = Date.now();
  const mode: DualEngineScanMode = options?.mode ?? options?.scanMode ?? 'quick';
  const warnings: string[] = [];

  if (options?.propagateGatewayErrors) options.signal?.throwIfAborted();
  const adaptive = await runAdaptiveAudit(snapshot, { ...options, scanMode: mode === 'debug' ? 'dynamic' : mode });
  warnings.push(...adaptive.warnings);

  const trustedProfiles = [...BUILTIN_DATASHEET_PROFILES, ...(options?.extraTrustedProfiles ?? []), ...getVerifiedDynamicProfiles({ cacheDir: options?.dynamicCacheDir })];
  const circuitContext = buildCircuitContext(snapshot, trustedProfiles, options?.policy);
  const boardIntent = buildDeterministicBoardUnderstanding(snapshot, circuitContext, options?.userIntentOverride);
  const investigationPacket = buildInvestigationPacket({
    snapshot,
    circuitContext,
    deterministicFindings: adaptive.findings,
    coverage: adaptive.coverage,
    trustedProfiles,
    projectPath: options?.projectRootDir,
  });

  const webSearchEnabled = options?.enableWebSearch === true && !options?.sourceOptions?.offlineOnly && mode !== 'quick';
  const toolset = new HardwareAnalysisToolset({
    snapshot, circuitContext, trustedProfiles, policy: options?.policy, dynamicCacheDir: options?.dynamicCacheDir,
    maxToolCalls: options?.maxToolCalls ?? 12,
    offlineOnly: mode === 'quick' || options?.sourceOptions?.offlineOnly || !webSearchEnabled,
    cliAdapter: options?.adapters?.cliLookup,
    sourceOptions: { ...options?.sourceOptions, offlineOnly: mode === 'quick' || options?.sourceOptions?.offlineOnly || !webSearchEnabled },
  });

  let aiFindings: VerifiedAiFinding[] = [];
  let pendingPriorGrounded = 0;
  let crossReviewNotes: DeterministicCrossReviewNote[] = [];
  let aiExecuted = false;
  let aiCacheHit = false;
  let aiComplete = false;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const stageReviewsExecuted: AiReviewStage[] = [];

  const externalDenied = options?.allowExternalTransmission === false;
  const shouldRunAi = (mode === 'deep' || mode === 'debug') && options?.enableAiReview === true && !externalDenied && Boolean(options?.provider);
  if ((mode === 'deep' || mode === 'debug') && externalDenied) {
    warnings.push('EXTERNAL_TRANSMISSION_UNAUTHORIZED: AI review skipped because external project data transmission is not authorized; deterministic results preserved.');
  } else if ((mode === 'deep' || mode === 'debug') && !shouldRunAi) {
    warnings.push('AI review not executed: explicit authorization and a configured provider are required.');
  }

  const requestedAiStages: AiReviewStage[] = options?.aiStages?.length
    ? Array.from(new Set(options.aiStages))
    : options?.stages?.some((s) => s === 'SCH' || s === 'PCB' || s === 'GBR')
      ? Array.from(new Set(options.stages.filter((s): s is AiReviewStage => s === 'SCH' || s === 'PCB' || s === 'GBR')))
      : snapshot.components.length === 0 && snapshot.gerberData ? ['GBR'] : ['SCH'];

  const occurrences = new Map<string, number>();
  const targets = investigationPacket.deterministicCrossReviewTargets.map(item => {
    const hash = createHash('sha256').update(JSON.stringify([snapshot.boardId ?? snapshot.projectName, item])).digest('hex').slice(0, 16);
    const ordinal = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, ordinal);
    return { ...item, ref: `det-${hash}-${ordinal}` };
  });
  const priorReviews: PriorReview[] = [];
  const reviewCoverage: ReviewCoverage = {
    stages: Object.fromEntries(requestedAiStages.map(stage => [stage, { independent: 'UNKNOWN', followUp: 'N/A', limited: false }])),
    cross: { status: targets.length ? 'UNKNOWN' : 'N/A', total: targets.length, missing: targets.map(t => t.ref), invalid: 0 },
  };
  let resolvedModelName = options?.modelIdForCache ?? '';
  let resolvedCrossModelName = options?.crossReviewModelIdForCache ?? '';
  if (shouldRunAi) {
    const provider = typeof options!.provider === 'object' ? options!.provider : undefined;
    const crossProviderObj = typeof options!.crossReviewProvider === 'object' ? options!.crossReviewProvider : undefined;
    resolvedModelName = provider?.model ?? options!.modelIdForCache ?? '';
    resolvedCrossModelName = crossProviderObj?.model ?? options!.crossReviewModelIdForCache ?? resolvedModelName;
    const identity = (p?: LLMProvider) => {
      const capabilities = p?.getCapabilities();
      if (!p?.providerId.trim() || !p.model.trim() || !capabilities?.apiProtocolVersion?.trim() || capabilities.model !== p.model ||
          !(capabilities.cacheKey?.trim() || (capabilities.endpoint?.trim() && capabilities.endpoint !== '[custom]'))) return;
      return { providerId: p.providerId, capabilities };
    };
    const primary = identity(provider);
    const secondary = options!.crossReviewProvider ? identity(crossProviderObj) : primary;
    const modelId = JSON.stringify([primary, secondary, options!.modelIdForCache, options!.crossReviewModelIdForCache, webSearchEnabled]);
    let cacheAllowed = Boolean(primary && secondary);
    const evidenceFingerprint = createHash('sha256').update(JSON.stringify({
      reviewVersion: 2, trustedProfiles, findings: adaptive.findings, coverage: adaptive.coverage, intent: options!.userIntentOverride,
      budget: options!.aiBudget, maxRounds: options!.maxAiRounds, maxTools: options!.maxToolCalls,
      offline: options!.sourceOptions?.offlineOnly, webSearchEnabled, aiStages: requestedAiStages,
    })).digest('hex');
    const cacheKey = computeAiCacheKey({ snapshot, policy: options?.policy, evidenceFingerprint, modelId, mode });

    const cached = cacheAllowed ? loadAiCache(options?.aiCacheDir, cacheKey, requestedAiStages, targets, candidate => {
      const checked = verifyAiCandidateFinding({ candidate, snapshot, circuitContext, trustedProfiles, stage: candidate.stage,
        toolEvidenceUsed: candidate.toolEvidenceUsed, existingDeterministicFindings: adaptive.findings });
      return checked.verificationStatus === candidate.verificationStatus;
    }) : null;
    if (cached) {
      Object.assign(reviewCoverage, cached.reviewCoverage);
      priorReviews.push(...cached.priorReviews);
      aiCacheHit = true;
      aiComplete = true;
      aiFindings = cached.aiFindings;
      crossReviewNotes = cached.crossReviewNotes;
    } else {
      const auditStore = options!.store ?? new WorkflowStore(options!.aiCacheDir ? join(options!.aiCacheDir, 'audit-store') : undefined);
      const effectiveMaxOutputTokens = options?.aiBudget?.maxOutputTokens ?? 4096;
      const maxRounds = Math.min(Math.max(1, options!.maxAiRounds ?? (requestedAiStages.length > 1 ? 1 : 2)), 3);
      const plannedRequests = requestedAiStages.length * maxRounds + Math.ceil(targets.length / 20);
      const gateway = new ControlledLLMGateway({
        enableAiReview: true, provider: options!.provider, store: auditStore,
        budget: { maxInputBytes: 65536, maxInputTokens: 32768, maxRequestsPerRun: Math.min(3, plannedRequests), maxOutputTokens: effectiveMaxOutputTokens, ...options!.aiBudget },
      });
      const runId = `dual_${cacheKey.slice(0, 10)}`;
      const deadlineMs = t0 + gateway.getBudget().totalReviewMs;
      const requestLimit = gateway.getBudget().maxRequestsPerRun;
      const independentDeadline = deadlineMs - (targets.length && requestLimit > requestedAiStages.length ? Math.floor(gateway.getBudget().totalReviewMs / requestLimit) : 0);
      const buildStagePayload = (stage: AiReviewStage, roundIdx: number, toolResults: Array<{ callId?: string; tool: string; args: Record<string, unknown>; result: unknown }>): { taskLabel: AllowedGatewayTaskLabel; untrustedData: Record<string, unknown> } => {
        const roundTools = roundIdx + 1 < maxRounds && toolset.getRemainingBudget() > 0
          ? READ_ONLY_HARDWARE_TOOL_CATALOG.filter(t => roundIdx > 0 || t.allowedInRound1 !== false)
            .map(t => ({ name: t.name, args: t.argsHint, description: t.description }))
          : [];
        if (stage === 'PCB') {
          return {
            taskLabel: 'AI_PCB_INDEPENDENT_REVIEW',
            untrustedData: {
              stage: 'PCB', round: roundIdx + 1, availableReadOnlyTools: roundTools, projectName: snapshot.projectName,
              pcbStackup: snapshot.pcbStackup ?? null,
              pcbRoutingSummary: snapshot.pcbRouting ? { hasRouting: snapshot.pcbRouting.hasRouting, totalTraceSegments: snapshot.pcbRouting.totalTraceSegments, totalVias: snapshot.pcbRouting.totalVias, unroutedRatlineCount: snapshot.pcbRouting.unroutedRatlineCount ?? null } : null,
              pcbComponentsSample: snapshot.pcbComponents ?? [],
              pcbTracesSample: snapshot.pcbTraceSegments ?? [], pcbViasSample: snapshot.pcbVias ?? [],
              pcbPadsSample: snapshot.pcbPads ?? [], copperAreaCount: snapshot.pcbCopperAreas?.length ?? 0, toolResultsFromPreviousRound: toolResults,
            },
          };
        }
        if (stage === 'GBR') {
          const g = snapshot.gerberData;
          return {
            taskLabel: 'AI_GBR_INDEPENDENT_REVIEW',
            untrustedData: {
              stage: 'GBR', round: roundIdx + 1, availableReadOnlyTools: roundTools, projectName: snapshot.projectName,
              gerberSummary: g ? { parsed: g.parsed, fabProfileId: g.fabProfileId ?? 'none', fileCount: g.files.length, segments: gerberSegments(snapshot), files: g.files.map((f) => ({ path: f.path, layerRole: f.layerRole, format: f.format, sha256: f.sha256 })) } : null,
              toolResultsFromPreviousRound: toolResults,
            },
          };
        }
        const neutralLeads = buildCompactInvestigationHints(investigationPacket);
        return {
          taskLabel: 'AI_HARDWARE_INDEPENDENT_REVIEW',
          untrustedData: {
            stage: 'SCH', round: roundIdx + 1, availableReadOnlyTools: roundTools,
            boardSummary: {
              projectName: snapshot.projectName, purpose: boardIntent.boardPurpose, verifiedPowerRails: boardIntent.powerRails,
              modules: boardIntent.modules.map((m) => ({ name: m.name, kind: m.kind, designators: m.designators, nets: m.nets.slice(0, 10) })),
            },
            investigationLeads: neutralLeads,
            components: snapshot.components.map((c) => ({
              designator: c.designator, partNumber: c.partNumber, value: c.value, description: c.description,
              pins: c.pins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
            })),
            componentCount: snapshot.components.length, toolResultsFromPreviousRound: toolResults,
          },
        };
      };

      try {
        const collectedVerified = aiFindings;
        const seenAiKeys = new Set<string>();
        let independentComplete = true;
        let crossComplete = adaptive.findings.length === 0;
        let inputLimited = false;

        for (const activeStage of requestedAiStages) {
          const state = reviewCoverage.stages[activeStage]!;
          if ((activeStage === 'SCH' && !snapshot.components.length) ||
              (activeStage === 'PCB' && !snapshot.pcbTraceSegments?.length && !snapshot.pcbPads?.length && !snapshot.pcbComponents?.length && !snapshot.pcbVias?.length) ||
              (activeStage === 'GBR' && !snapshot.gerberData?.parsed)) {
            state.reason = 'MISSING_STAGE_EVIDENCE';
            independentComplete = false;
            warnings.push(activeStage + ' UNKNOWN: ' + state.reason);
            continue;
          }

          const toolResultsCollected: Array<{ callId?: string; tool: string; args: Record<string, unknown>; result: unknown }> = [];
          let stageCandidates: AiCandidateFinding[] = [];
          let stageComplete = false;
          let awaitingTools = false;
          const invalidRevisions = new Set<AiCandidateFinding>();

          for (let round = 0; round < maxRounds; round++) {
            // With three stages and three slots, collect independent evidence first.
            // The shared cross phase then reports its missing budget explicitly.
            const reserve = Number(targets.length > 0 && requestLimit > requestedAiStages.length) + (round ? requestedAiStages.length - requestedAiStages.indexOf(activeStage) - 1 : 0);
            if (gateway.getRequestCount() >= requestLimit - reserve || Date.now() >= independentDeadline) {
              state.reason = 'INSUFFICIENT_BUDGET_RESERVED_FOR_CROSS_REVIEW';
              warnings.push(activeStage + ' UNKNOWN: ' + state.reason);
              break;
            }
            toolset.setAllowDeterministicCheck(round > 0);
            const { taskLabel, untrustedData } = buildStagePayload(activeStage, round, toolResultsCollected);
            const prior = stageCandidates.map((f, i) => ({
              ref: 'prior-' + (i + 1) + (round > 1 ? '-r' + round : ''), nets: f.nets, title: f.title.slice(0, 100), evidence: f.evidence.slice(0, 160),
              designators: f.designators.slice(0, 4).map(d => d.slice(0, 32)),
            }));
            if (round) state.followUp = 'UNKNOWN';
            if (prior.length) untrustedData.untrustedPriorCandidates = prior;
            const projected = activeStage === 'SCH' ? fitSchematicReviewPayload(gateway, untrustedData, snapshot, new Set(targets.flatMap(t => [...t.designators, ...t.nets]))) : fitPhysicalPayload(gateway, taskLabel, untrustedData, new Set(targets.flatMap(t => [...t.designators, ...t.nets])));
            if (projected.limited) {
              inputLimited = state.limited = true;
              const cov = projected.data.contextCoverage as { includedComponents: number; totalComponents: number; omittedToolResults: number };
              if (activeStage !== 'SCH') warnings.push(activeStage + ' UNKNOWN: incomplete input coverage');
              else warnings.push(`AI schematic context compacted to fit the configured byte/token budget: ${cov.includedComponents}/${cov.totalComponents} components represented, ${cov.omittedToolResults} tool results omitted; full coverage not established.`);
            }
            let inv: Awaited<ReturnType<typeof gateway.invoke>>;
            let parsed: Record<string, unknown> | undefined;
            try {
              if (!gateway.fitsInputBudget(projected.data, taskLabel)) throw new LlmGatewayError('LLM_BUDGET_EXCEEDED', 'Stage evidence cannot fit input budget.');
              inv = await gateway.invoke({ runId, taskLabel, deadlineMs: independentDeadline, stage: activeStage + (round ? ':followUp' : ':independent'),
                validateContent: content => { parsed = parseReviewContent(content, activeStage); },
                untrustedData: projected.data, maxOutputTokens: effectiveMaxOutputTokens, abortSignal: options?.signal });
            } catch (roundErr) {
              options?.signal?.throwIfAborted();
              if (stageCandidates.length) {
                warnings.push('PENDING_PRIOR_REVIEW ' + activeStage + ' failed follow-up count=' + stageCandidates.length);
                pendingPriorGrounded += stageCandidates.filter(candidate => verifyAiCandidateFinding({ candidate, snapshot, stage: activeStage, circuitContext, trustedProfiles }).verificationStatus !== 'REJECTED').length;
                stageCandidates.forEach((candidate, i) => priorReviews.push({ candidate, ref: prior[i].ref, stage: activeStage, status: 'PENDING' }));
                stageCandidates = [];
              }
              state.reason = roundErr instanceof LlmGatewayError ? roundErr.code : 'STAGE_FAILED';
              const invalidTask = roundErr instanceof LlmGatewayError && roundErr.code === 'LLM_SCHEMA_INVALID';
              if (round === 0 && !invalidTask) throw roundErr;
              stageComplete = false;
              warnings.push(`AI 审查第 ${round + 1} 轮异常：${redactLlmSecrets(roundErr instanceof Error ? roundErr.message : String(roundErr))}`);
              break;
            }
            if (!inv.executed || !inv.output) break;
            aiExecuted = true;
            if (!stageReviewsExecuted.includes(activeStage)) stageReviewsExecuted.push(activeStage);
            if (primary?.capabilities.providerType !== 'mock' && !inv.output.modelEchoMatches) cacheAllowed = false;
            if (!resolvedModelName) resolvedModelName = inv.output.model;
            totalInputTokens += inv.output.usage?.inputTokens ?? 0;
            totalOutputTokens += inv.output.usage?.outputTokens ?? 0;

            if (!parsed || !Array.isArray(parsed.toolRequests) || !Array.isArray(parsed.findings)) break;
            if (!state.limited) {
              if (round) state.followUp = 'PASS';
              else state.independent = 'PASS';
            }
            const requestedTools = parsed.toolRequests;
            awaitingTools = requestedTools.length > 0;
            if (awaitingTools) state.followUp = 'UNKNOWN';
            if (requestedTools.length === 0) stageComplete = true;
            if (requestedTools.length > 0 && round + 1 < maxRounds && toolset.getRemainingBudget() > 0) {
              for (const req of requestedTools.slice(0, 4)) {
                if (!req || typeof req !== 'object') continue;
                const rObj = req as Record<string, unknown>;
                const toolName = String(rObj.tool ?? '').trim();
                const toolArgs = rObj.args && typeof rObj.args === 'object' && !Array.isArray(rObj.args) ? (rObj.args as Record<string, unknown>) : {};
                const result = await toolset.invoke(toolName, toolArgs);
                toolResultsCollected.push({ tool: toolName, args: toolArgs, result, callId: toolset.getCallRecords().at(-1)?.callId });
              }
            }
            const next = parseAiCandidateFindings(parsed.findings);
            if (prior.length) {
              const rebuttals = Array.isArray(parsed.rebuttals) ? parsed.rebuttals : [];
              const pending = prior.filter(({ ref }, i) => {
                const candidate = stageCandidates[i];
                const sameTarget = (f: AiCandidateFinding) => candidate.designators.every(d => f.designators.includes(d)) &&
                  candidate.nets.every(n => f.nets.includes(n)) && (!candidate.ruleId || f.ruleId === candidate.ruleId);
                const revisions = next.filter(f => f.id === ref);
                const revised = revisions.length === 1 && sameTarget(revisions[0]) &&
                  verifyAiCandidateFinding({ candidate: revisions[0], snapshot, circuitContext, trustedProfiles, stage: activeStage }).verificationStatus !== 'REJECTED';
                if (!revised) revisions.forEach(f => invalidRevisions.add(f));
                const checked = verifyAiCandidateFinding({ candidate, snapshot, circuitContext, trustedProfiles, stage: activeStage });
                const refuted = checked.rejectionReasons?.some(r => /REFUTED|CONTRADICTS/.test(r)) &&
                  rebuttals.some(r => r?.ref === ref && Array.isArray(r.designators) && Array.isArray(r.nets) && sameTarget(r) &&
                    typeof r.evidence === 'string' && [...checked.verificationBasis, ...(checked.rejectionReasons ?? [])].some(b =>
                    /REFUTED:|REFUTED_BY_PCB_GEOMETRY:|SPEC_PARAMETER_CONTRADICTS_VERIFIED_DATASHEET:|LEGAL_PROTECTION_PRESENT:/.test(b) && r.evidence.includes(b)));
                priorReviews.push({ ref, candidate, stage: activeStage, status: revised ? 'REVISED' : refuted ? 'REFUTED' : 'PENDING' });
                if (!revised && !refuted && checked.verificationStatus !== 'REJECTED') pendingPriorGrounded++;
                return !revised && !refuted;
              });
              if (pending.length) { state.followUp = 'UNKNOWN'; stageComplete = false; }
              if (pending.length) warnings.push(
                'PENDING_PRIOR_REVIEW ' + activeStage + ' round ' + round + ': ' +
                pending.map(p => p.ref).join(',') + ' overflow=0');
            }
            stageCandidates = next;
            if (requestedTools.length === 0) break;
          }

          if (!stageComplete) {
            independentComplete = false;
            if (awaitingTools) {
              stageCandidates.forEach((candidate, i) => priorReviews.push({ candidate, ref: 'unresolved-' + i, stage: activeStage, status: 'PENDING' }));
              stageCandidates = [];
            }
          }

          for (const candidate of stageCandidates) {
            const toolEvidenceUsed = toolResultsCollected.flatMap(({ callId }) => callId && candidate.toolCallIds?.includes(callId) &&
              toolset.getCallRecords().some(r => r.callId === callId && r.ok) ? [callId] : []);
            const verified = verifyAiCandidateFinding({ candidate, snapshot, circuitContext, toolEvidenceUsed, stage: activeStage, trustedProfiles, existingDeterministicFindings: adaptive.findings });
            const dedupeKey = `${verified.boardId ?? snapshot.projectName}|${verified.ruleId ?? ""}|${verified.triggerCondition}|${verified.stage}|${verified.designators.slice().sort().join(',')}|${verified.nets.slice().sort().join(',')}|${verified.title.trim().toLowerCase()}`;
            if (invalidRevisions.has(candidate) && verified.verificationStatus !== 'REJECTED') {
              collectedVerified.push({ ...verified, verificationStatus: 'REJECTED', rejectionReasons: ['INVALID_PRIOR_REVISION'] });
            } else if (verified.verificationStatus !== 'REJECTED' && seenAiKeys.has(dedupeKey)) {
              collectedVerified.push({ ...verified, verificationStatus: 'REJECTED', rejectionReasons: ['DUPLICATE_AI_CANDIDATE'] });
            } else {
              if (verified.verificationStatus !== 'REJECTED') seenAiKeys.add(dedupeKey);
              collectedVerified.push(verified);
            }
          }
        }
        toolset.setAllowDeterministicCheck(true);

        if (targets.length) {
          const crossGateway = options?.crossReviewProvider
            ? new ControlledLLMGateway({
                enableAiReview: true, provider: options.crossReviewProvider, store: auditStore,
                budget: { maxInputBytes: 65536, maxInputTokens: 32768, maxRequestsPerRun: requestLimit, maxOutputTokens: effectiveMaxOutputTokens, ...options.aiBudget },
              })
            : gateway;
          const cross = reviewCoverage.cross;
          let offset = 0;
          let slots = requestLimit - gateway.getRequestCount();
          while (offset < targets.length && slots-- > 0 && Date.now() < deadlineMs) {
            const makeBatch = (size: number) => {
              const deterministicFindings = targets.slice(offset, offset + size);
              const ids = new Set(deterministicFindings.flatMap(f => f.designators));
              const citedComponents = investigationPacket.citedComponents.filter(c => ids.has(c.designator));
              return { projectName: snapshot.projectName, verifiedPowerRails: boardIntent.powerRails,
                deterministicFindings, citedComponents, contextCoverage: {
                  total: targets.length, selected: deterministicFindings.map(f => f.ref),
                  omissionReason: size < targets.length ? 'separate batch or request limit' : null,
                } };
            };
            let size = Math.min(targets.length - offset, 20);
            while (size && !crossGateway.fitsInputBudget(makeBatch(size), 'AI_CROSS_REVIEW_AUDIT')) size--;
            if (!size) { cross.reason = 'TARGET_EVIDENCE_EXCEEDS_INPUT_BUDGET'; break; }
            const crossData = makeBatch(size);
            offset += size;
            let parsedCross: Record<string, unknown> | undefined;
            const crossInv = await crossGateway.invoke({
              validateContent: content => { parsedCross = parseReviewContent(content, 'cross'); },
              runId, deadlineMs, stage: 'cross', taskLabel: 'AI_CROSS_REVIEW_AUDIT', maxOutputTokens: effectiveMaxOutputTokens, abortSignal: options?.signal,
              untrustedData: crossData,
            });
            if (crossInv.executed && crossInv.output) {
              if (secondary?.capabilities.providerType !== 'mock' && !crossInv.output.modelEchoMatches) cacheAllowed = false;
              if (!resolvedCrossModelName) resolvedCrossModelName = crossInv.output.model;
              totalInputTokens += crossInv.output.usage?.inputTokens ?? 0;
              totalOutputTokens += crossInv.output.usage?.outputTokens ?? 0;
              if (parsedCross && Array.isArray(parsedCross.reviews)) {
                const coverage = checkCrossCoverage(crossData.deterministicFindings, parsedCross.reviews);
                cross.invalid += coverage.invalid;
                cross.missing = cross.missing.filter(ref => !coverage.reviews.some(r => r.ref === ref));
                const validAssessments = new Set(['confirmed', 'possible_false_positive', 'needs_more_evidence', 'shared_root_cause']);
                for (const rv of coverage.reviews) {
                  if (!rv || typeof rv !== 'object') continue;
                  const obj = rv as Record<string, unknown>;
                  crossReviewNotes.push({
                    ref: String(obj.ref), ruleId: String(obj.ruleId ?? '').trim(), designators: strArr(obj.designators),
                    assessment: (validAssessments.has(String(obj.assessment)) ? obj.assessment : 'needs_more_evidence') as DeterministicCrossReviewNote['assessment'],
                    rationale: String(obj.rationale ?? '').trim(),
                    ...(typeof obj.legalAlternativeNote === 'string' && obj.legalAlternativeNote.trim() ? { legalAlternativeNote: obj.legalAlternativeNote.trim() } : {}),
                    ...(Array.isArray(obj.additionalEvidenceNeeded) ? { additionalEvidenceNeeded: strArr(obj.additionalEvidenceNeeded) } : {}),
                    ...(typeof obj.sharedRootCauseGroup === 'string' && obj.sharedRootCauseGroup.trim() ? { sharedRootCauseGroup: obj.sharedRootCauseGroup.trim() } : {}),
                    preservesDeterministicFinding: true,
                  });
                }
              }
            }
          }

          crossComplete = cross.invalid === 0 && cross.missing.length === 0;
          if (crossComplete) cross.status = 'PASS';
          else cross.reason ??= offset < targets.length ? 'INSUFFICIENT_CROSS_REVIEW_BUDGET' : 'INVALID_TARGET_COVERAGE';
        }
        const complete = independentComplete && crossComplete && !inputLimited && !priorReviews.some(r => r.status === 'PENDING') && toolset.getCallRecords().every((r) => r.ok);
        aiComplete = complete;
        if (!complete) warnings.push('AI review incomplete or limited; deterministic results preserved. Partial AI output not cached.');
        if (complete && cacheAllowed && !warnings.some(w => w.startsWith('PENDING_PRIOR_REVIEW '))) saveAiCache(options?.aiCacheDir, { validatorVersion, cacheKey, savedAt: new Date().toISOString(), aiFindings, crossReviewNotes, reviewCoverage, priorReviews });
      } catch (err) {
        if (reviewCoverage.cross.status === 'UNKNOWN') reviewCoverage.cross.reason ??= err instanceof LlmGatewayError ? err.code : 'REVIEW_INTERRUPTED';
        if (options?.propagateGatewayErrors) options.signal?.throwIfAborted();
        if (options?.propagateGatewayErrors && err instanceof LlmGatewayError) throw err;
        warnings.push(`AI 审查通道异常已安全降级，确定性检查结果完整保留：${redactLlmSecrets(err instanceof Error ? err.message : String(err))}`);
      }
    }
  }

  const byStatus = (s: VerifiedAiFinding['verificationStatus']) => aiFindings.filter((f) => f.verificationStatus === s);
  const aiVerifiedFindings = byStatus('VERIFIED');
  const totalTokensUsed = totalInputTokens + totalOutputTokens;
  const debugDiagnosis = mode === 'debug' && options?.debugSymptom
    ? diagnoseHardwareSymptom({ symptom: options.debugSymptom, measurements: options.debugMeasurements, snapshot, boardIntent, deterministicFindings: adaptive.findings, aiVerifiedFindings })
    : undefined;

  return {
    mode, reviewCoverage, priorReviews, deterministicFindings: adaptive.findings, coverage: adaptive.coverage, dynamicResolutions: adaptive.resolutions,
    ...(pendingPriorGrounded > 0 && { pendingPriorGrounded }),
    boardIntent, investigationPacket, aiFindings, aiVerifiedFindings, aiSupportedRisks: byStatus('SUPPORTED_RISK'),
    aiHypotheses: byStatus('HYPOTHESIS'), aiRejectedFindings: byStatus('REJECTED'),
    crossReviewNotes, missingConditionPrompts: aggregateMissingOperatingConditions(adaptive.coverage, aiFindings),
    toolCalls: [...toolset.getCallRecords()], ...(debugDiagnosis ? { debugDiagnosis } : {}),
    telemetry: {
      aiExecuted, aiCacheHit, aiComplete, totalTokensUsed,
      estimatedCostUsd: aiExecuted ? estimateLlmCostUsd(resolvedModelName, totalInputTokens, totalOutputTokens) : null,
      stageReviewsExecuted, toolCallCount: toolset.getCallRecords().length, durationMs: Date.now() - t0,
      dynamicCacheHitCount: adaptive.cacheHitCount, externalQueryCount: adaptive.externalQueryCount,
      ...(resolvedCrossModelName ? { crossReviewModel: resolvedCrossModelName } : {}),
      webSearchEnabled,
    },
    warnings: Array.from(new Set(warnings)),
  };
}
