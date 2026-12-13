// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
  runCrossDatasheetChecks,
  validateProjectDatasheetProfile,
} from '../datasheet/specs.ts';
import { applyPolicyWaivers, HARD_SAFETY_FLOOR_RULES } from '../policy/boardPolicy.ts';
import { buildCircuitContext } from './circuitContext.ts';
import { isIcOrActive } from './componentClassifiers.ts';
import { ALL_SYNC_RULE_IDS, runCrossStageSyncRules, type SyncRuleExecutionResult } from './crossStageSyncRules.ts';
import { ALL_GERBER_RULE_IDS, runGerberRules, type GerberRuleExecutionResult } from './gerberRules.ts';
import { runPassiveAndDfmRules } from './passiveAndDfmRules.ts';
import { runPowerAndProtocolRules } from './powerAndProtocolRules.ts';
import {
  ALL_REVIEW_STAGES,
  RULE_CONTRACTS,
  getRuleContract,
  inferRuleStage,
  partitionFindingsByLifecycle,
  type CheckConclusion,
  type ReviewStage,
  type RuleEvaluationRecord,
  type StageRunState,
} from './ruleContract.ts';
import { runRoutingRules } from './routingRules.ts';
import { computeProjectStageHashes } from './stageInvalidation.ts';
import type { AuditCoverage, AuditFinding, DeterministicAuditOptions, DeviceCoverageSummary, StageExecutionSummary } from './types.ts';

export type { AuditCoverage, AuditFinding, DeterministicAuditOptions, Severity } from './types.ts';
export { isCapacitor, isTantalumOrElectrolyticCapacitor } from './componentClassifiers.ts';
export {
  computeI2cPullupBounds,
  computeLedSeriesResistor,
  extractCapacitorRatedVoltage,
  inferUsbCRole,
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parsePotentialFromNetName,
  parseResistanceOhms,
  parseSupplyRange,
  parseSupplySpec,
  parseVoltageFromNetName,
  type SupplyVoltageSpec,
  type UsbCRole,
} from './netParsers.ts';

const CANVAS_FALLBACK_SKIPPED_RULES = [
  'ELEC-ISOLATED-COMPONENT', 'ELEC-PASSIVE-SINGLE-ENDED-OPEN', 'ELEC-POWER-RAIL-SHORT-RESISTOR',
  'ELEC-DIODE-POLARITY-REVERSED', 'ELEC-POWER-VOLTAGE-RANGE', 'ELEC-CROSS-VOLTAGE-DOMAIN',
  'DERATE-CAP-VOLTAGE', 'ELEC-LED-CURRENT-LIMIT', 'PROTO-I2C-MISSING-PULLUP', 'ELEC-IC-UNCONNECTED-POWER',
];
const PCB_ROUTING_RULES = ['PCB-POWER-TRACE-TOO-NARROW', 'PCB-UNROUTED-RATLINE', 'PCB-VIA-ANNULAR-RING-SMALL', 'PCB-DIFF-PAIR-LENGTH-MISMATCH', 'PCB-JLCPCB-PROCESS-UPCHARGE'] as const;
const PCB_TRACE_GEOM_RULES = ['PCB-POWER-BOTTLENECK', 'PCB-HIGH-SPEED-RETURN-PATH', 'PCB-SWITCHING-NOISE-PROXIMITY', 'PCB-ISOLATION-CLEARANCE'] as const;
const PCB_PAD_GEOM_RULES = ['PCB-FOOTPRINT-PIN-MISMATCH', 'PCB-DECOUPLING-LOOP-DISTANCE', 'PCB-THERMAL-VIA-INSUFFICIENT', 'PCB-USB-ESD-PLACEMENT'] as const;
const NON_IC_DES_RE = /^(J|P|CN|CON|H|SW|KEY|BTN|LED|D|Q|Y|X|L|FB|F|TP|MH)\d*/i;

export function runDeterministicAuditWithCoverage(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): { findings: AuditFinding[]; coverage: AuditCoverage } {
  const findings: AuditFinding[] = [];
  const unknownVoltagePowerNets = new Set<string>();
  const unknownVoltageDevices = new Set<string>();
  const unknownSupplySpecsSet = new Set<string>();
  const unknownCapRatedSet = new Set<string>();
  const unknownMinVoltageSet = new Set<string>();
  const skippedByRule: Record<string, number> = {};
  const bumpSkipped = (ruleId: string): void => { skippedByRule[ruleId] = (skippedByRule[ruleId] ?? 0) + 1; };

  const { evaluatedProfiles, profiles: baseProfiles, trustedProfiles: baseTrustedProfiles, warnings: datasheetLoadWarnings } =
    loadProjectDatasheetProfilesWithTrust({ projectRootDir: options?.projectRootDir, store: options?.store, allowedRoots: options?.allowedRoots });

  const existingIds = new Set(baseProfiles.map((p) => p.profileId));
  const validatedExtras = (options?.extraTrustedProfiles ?? [])
    .map((raw) => validateProjectDatasheetProfile(raw))
    .filter((res): res is { ok: true; profile: typeof baseProfiles[number] } => res.ok)
    .map((res) => res.profile)
    .filter((p) => !existingIds.has(p.profileId));

  const trustedProfiles = validatedExtras.length ? [...baseTrustedProfiles, ...validatedExtras] : baseTrustedProfiles;
  const profiles = validatedExtras.length ? [...baseProfiles, ...validatedExtras] : baseProfiles;
  const netlistAvailable = snapshot.netlistSource !== 'canvas_fallback';
  const circuitContext = buildCircuitContext(snapshot, trustedProfiles, options?.policy);
  const netToComponents = circuitContext.netToComponents;

  const requestedStages = new Set<ReviewStage>(options?.stages?.length ? options.stages : ALL_REVIEW_STAGES);
  const disabledSet = new Set((options?.disabledRuleIds ?? []).filter((rid) => !HARD_SAFETY_FLOOR_RULES.has(rid)));
  const stageStates: Record<ReviewStage, StageRunState> = {
    SCH: requestedStages.has('SCH') ? 'COMPLETED' : 'NOT_RUN',
    PCB: requestedStages.has('PCB') ? 'COMPLETED' : 'NOT_RUN',
    GBR: requestedStages.has('GBR') ? 'UNSUPPORTED' : 'NOT_RUN',
    SYNC: requestedStages.has('SYNC') ? 'UNSUPPORTED' : 'NOT_RUN',
  };
  const stageErrors: Partial<Record<ReviewStage, string>> = {};
  const stageNotes: Partial<Record<ReviewStage, string>> = {};

  // Stage 1: SCH
  if (requestedStages.has('SCH') && snapshot.schDocumentState === 'not_available') {
    stageNotes.SCH = '源工程归档已解析，未包含原理图页面；SCH 阶段按 NOT_APPLICABLE 处理，不伪造 PASS。';
  } else if (requestedStages.has('SCH')) {
    if (options?.signal?.aborted) {
      stageStates.SCH = 'CANCELLED';
      stageNotes.SCH = '原理图审查在执行前被取消。';
    } else {
      try {
        runPowerAndProtocolRules({
          snapshot, trustedProfiles, netToComponents, findings,
          unknownVoltagePowerNets, unknownVoltageDevices, unknownSupplySpecsSet,
          unknownCapRatedSet, unknownMinVoltageSet, bumpSkipped, policy: options?.policy, circuitContext,
        });
        runPassiveAndDfmRules({ snapshot, netlistAvailable, netToComponents, findings, policy: options?.policy, circuitContext, bumpSkipped, includeSch: true, includePcb: false });
        runRoutingRules(snapshot, findings, { policy: options?.policy, trustedProfiles, circuitContext, includePcb: false, includeSch: true });
        if (unknownVoltagePowerNets.size > 0) {
          const netsList = Array.from(unknownVoltagePowerNets).sort();
          findings.push({
            ruleId: 'ELEC-POWER-COVERAGE-NOTICE', category: 'electrical', severity: 'low', authority: 'L2', conclusion: 'UNKNOWN',
            title: `电压推断覆盖率提示：${netsList.length} 个电源网络电压未知，相关过压/欠压与跨电压域规则未评估`,
            designators: Array.from(unknownVoltageDevices).sort(), nets: netsList,
            evidence: `检测到正电源引脚连接至未包含电压数值的网络（${netsList.join(', ')}），静态命名解析无法确定其电压，因此 ELEC-POWER-VOLTAGE-RANGE 与 ELEC-CROSS-VOLTAGE-DOMAIN 未覆盖这些网络（请勿将未告警视为已验证安全）。`,
            suggestion: '建议采用显式含电压值的电源网络命名（如 +3V3、VCC_5V、VIN_12V），或人工核对上述电源轨电压范围与跨电压域电平兼容。',
            autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          });
        }
        findings.push(...runCrossDatasheetChecks(snapshot, profiles, { circuitContext, policy: options?.policy }));
      } catch (err) {
        stageStates.SCH = 'ERROR';
        stageErrors.SCH = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Stage 2: PCB
  if (requestedStages.has('PCB')) {
    if (options?.signal?.aborted) {
      stageStates.PCB = 'CANCELLED';
      stageNotes.PCB = 'PCB 物理审查在执行前被取消。';
    } else {
      try {
        runPassiveAndDfmRules({ snapshot, netlistAvailable, netToComponents, findings, policy: options?.policy, circuitContext, bumpSkipped, includeSch: false, includePcb: true });
        runRoutingRules(snapshot, findings, { policy: options?.policy, trustedProfiles, circuitContext, includePcb: true, includeSch: false });
      } catch (err) {
        stageStates.PCB = 'ERROR';
        stageErrors.PCB = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Stage 3: GBR
  let gerberResult: GerberRuleExecutionResult | undefined;
  if (requestedStages.has('GBR')) {
    if (options?.signal?.aborted) {
      stageStates.GBR = 'CANCELLED';
      stageNotes.GBR = 'Gerber/CAM 审查在执行前被取消。';
    } else if (snapshot.gerberData?.packageData) {
      try {
        gerberResult = runGerberRules(snapshot, { fabProfileId: options?.fabProfileId ?? snapshot.gerberData.fabProfileId });
        findings.push(...gerberResult.findings);
        stageStates.GBR = 'COMPLETED';
        const lim = gerberResult.effectiveLimits;
        stageNotes.GBR = gerberResult.blockedReason
          ? `Gerber/CAM 审查受限：${gerberResult.blockedReason}`
          : lim
            ? `已完成 Gerber/CAM 审查（工艺基准：${lim.profileName} v${lim.version}，${lim.conditions.layerCount}层/${lim.conditions.copperOz}oz；纯 Gerber 不含完整原理图网络语义）。`
            : '已完成 Gerber 格式与完整性审查（未指定板厂工艺配置，未声明满足任何板厂制程能力）。';
      } catch (err) {
        stageStates.GBR = 'ERROR';
        stageErrors.GBR = err instanceof Error ? err.message : String(err);
      }
    } else if (snapshot.gerberData) {
      stageStates.GBR = 'UNSUPPORTED';
      stageNotes.GBR = snapshot.gerberData.unsupportedReason ?? 'Gerber 数据未包含已解析的制造包结构，当前未验证制造文件，禁止视为 PASS。';
    } else {
      stageStates.GBR = 'COMPLETED';
      stageNotes.GBR = '当前扫描未提供 Gerber/Excellon 制造文件，GBR 制造审查暂不适用（N/A）；可通过 --gerber <dir-or-zip> 执行独立 CAM 审查。';
    }
  }

  // Stage 4: SYNC
  let syncResult: SyncRuleExecutionResult | undefined;
  const stageHashes = computeProjectStageHashes({ projectPath: options?.projectRootDir, snapshot, policy: options?.policy, disabledRuleIds: options?.disabledRuleIds });
  if (requestedStages.has('SYNC')) {
    if (options?.signal?.aborted) {
      stageStates.SYNC = 'CANCELLED';
      stageNotes.SYNC = '跨阶段一致性校验在执行前被取消。';
    } else {
      try {
        syncResult = runCrossStageSyncRules(snapshot, { expectedPcbHash: stageHashes.pcbHash, verifiedExportChainPcbHash: options?.verifiedExportChainPcbHash });
        findings.push(...syncResult.findings);
        stageStates.SYNC = 'COMPLETED';
        const hasAnySync = syncResult.findings.length > 0 || syncResult.unknownRules.size > 0 || syncResult.naRules.size < ALL_SYNC_RULE_IDS.length;
        stageNotes.SYNC = hasAnySync ? syncResult.provenance.provenanceNote : '当前工程缺少多阶段比对对象（无 PCB 或无 Gerber），跨阶段同步校验暂不适用（N/A）。';
      } catch (err) {
        stageStates.SYNC = 'ERROR';
        stageErrors.SYNC = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const filteredFindings = findings.filter((f) => {
    if (disabledSet.has(f.ruleId)) { bumpSkipped(f.ruleId); return false; }
    return true;
  });
  const shadowRuleIds = new Set(options?.shadowRuleIds ?? []);
  const { activeFindings: lifecycleActive, shadowFindings } = partitionFindingsByLifecycle(filteredFindings, { shadowRuleIds });
  const { activeFindings, waivedFindings } = applyPolicyWaivers(lifecycleActive, options?.policy);
  if (!netlistAvailable && requestedStages.has('SCH') && stageStates.SCH === 'COMPLETED') {
    for (const rid of CANVAS_FALLBACK_SKIPPED_RULES) bumpSkipped(rid);
  }

  // Device coverage telemetry
  const evalTrustByProfileId = new Map(evaluatedProfiles.map((e) => [e.profile.profileId, e.trustLevel]));
  const extraIds = new Set(validatedExtras.map((p) => p.profileId));
  let matchedBuiltinVerified = 0, matchedProjectApproved = 0, matchedUserLibrary = 0, unmatched = 0, totalActiveIcs = 0;
  const unknownPartsSet = new Set<string>();
  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false || !isIcOrActive(comp) || comp.pins.length < 4 || NON_IC_DES_RE.test(comp.designator.trim())) continue;
    totalActiveIcs += 1;
    const matched = matchDatasheetProfile(comp, trustedProfiles);
    if (!matched) { unmatched += 1; if (comp.partNumber) unknownPartsSet.add(comp.partNumber); }
    else if (extraIds.has(matched.profileId)) matchedUserLibrary += 1;
    else if (evalTrustByProfileId.get(matched.profileId) === 'PROJECT_APPROVED') matchedProjectApproved += 1;
    else matchedBuiltinVerified += 1;
  }
  const deviceCoverage: DeviceCoverageSummary = {
    totalActiveIcs, matchedBuiltinVerified, matchedProjectApproved, matchedUserLibrary, unmatched,
    unknownParts: Array.from(unknownPartsSet).sort(),
  };

  // Rule evaluation accounting
  const evalMap = new Map<string, RuleEvaluationRecord>();
  const ensureEval = (ruleId: string): RuleEvaluationRecord => {
    let rec = evalMap.get(ruleId);
    if (!rec) {
      const contract = getRuleContract(ruleId);
      const stage = contract.stage ?? inferRuleStage(ruleId);
      rec = {
        ruleId, ruleVersion: contract.ruleVersion, stage, authority: contract.authority,
        lifecycle: shadowRuleIds.has(ruleId) ? 'SHADOW' : contract.lifecycle, runState: stageStates[stage],
        ...(stageErrors[stage] ? { errorMessage: stageErrors[stage] } : {}),
        counts: { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 },
      };
      evalMap.set(ruleId, rec);
    }
    return rec;
  };
  for (const rid of RULE_CONTRACTS.keys()) ensureEval(rid);
  for (const f of activeFindings) {
    const rec = ensureEval(f.ruleId);
    const concl = f.conclusion ?? 'FAIL';
    rec.counts[concl] = (rec.counts[concl] ?? 0) + 1;
  }
  for (const [rid, count] of Object.entries(skippedByRule)) ensureEval(rid).counts.NOT_APPLICABLE += count;
  for (const rid of disabledSet) ensureEval(rid).counts.NOT_APPLICABLE += 1;

  if (stageStates.SCH === 'COMPLETED') {
    if (unknownVoltagePowerNets.size > 0) ensureEval('ELEC-POWER-COVERAGE-NOTICE').counts.UNKNOWN += unknownVoltagePowerNets.size;
    if (unknownCapRatedSet.size > 0) ensureEval('DERATE-CAP-VOLTAGE').counts.UNKNOWN += unknownCapRatedSet.size;
    if (unknownSupplySpecsSet.size > 0) ensureEval('ELEC-POWER-VOLTAGE-RANGE').counts.UNKNOWN += unknownSupplySpecsSet.size;
    if (snapshot.schDrcDegraded) ensureEval('ELEC-SCH-DRC-ERROR').counts.UNKNOWN += 1;
    if (!snapshot.schRouting) {
      ensureEval('SCH-DETACHED-NET-LABEL').counts.NOT_APPLICABLE += 1;
      ensureEval('SCH-DANGLING-WIRE').counts.NOT_APPLICABLE += 1;
    }
  }

  const pcbCollectionFailed = snapshot.pcbDrcState === 'apiFailed' || snapshot.pcbDrcState === 'error' || (snapshot.pcbDrcApiFailures?.length ?? 0) > 0;
  if (stageStates.PCB === 'COMPLETED') {
    const hasRouting = Boolean(snapshot.pcbRouting?.hasRouting);
    const missingBucket = pcbCollectionFailed ? 'UNKNOWN' : 'NOT_APPLICABLE';
    if (!hasRouting) {
      for (const rid of [...PCB_ROUTING_RULES, ...PCB_TRACE_GEOM_RULES, ...PCB_PAD_GEOM_RULES]) ensureEval(rid).counts[missingBucket] += 1;
    } else {
      const markAbsent = (rids: readonly string[]) => {
        for (const rid of rids) {
          const rec = ensureEval(rid);
          if (rec.counts.FAIL + rec.counts.RISK + rec.counts.UNKNOWN + rec.counts.NOT_APPLICABLE === 0) rec.counts[missingBucket] += 1;
        }
      };
      if (!(snapshot.pcbTraceSegments?.length ?? 0)) markAbsent(PCB_TRACE_GEOM_RULES);
      if (!(snapshot.pcbPads?.length ?? 0)) markAbsent(PCB_PAD_GEOM_RULES);
    }
    if (pcbCollectionFailed) ensureEval('DFM-PCB-DRC-VIOLATION').counts.UNKNOWN += 1;
    else if (snapshot.pcbDrcState === 'empty' || snapshot.pcbDrcState === 'notChecked') ensureEval('DFM-PCB-DRC-VIOLATION').counts.NOT_APPLICABLE += 1;
    if (
      typeof snapshot.pcbStackup?.enabledCopperLayerCount !== 'number' ||
      typeof snapshot.pcbStackup?.physicalCopperLayerCount !== 'number'
    ) {
      const rec = ensureEval('PCB-STACKUP-LAYER-MISMATCH');
      if (rec.counts.FAIL + rec.counts.RISK + rec.counts.UNKNOWN + rec.counts.NOT_APPLICABLE === 0) {
        rec.counts.NOT_APPLICABLE += 1;
      }
    }
  }

  if (stageStates.GBR === 'COMPLETED') {
    if (!snapshot.gerberData?.packageData) {
      for (const rid of ALL_GERBER_RULE_IDS) ensureEval(rid).counts.NOT_APPLICABLE += 1;
    } else if (gerberResult) {
      for (const rid of gerberResult.unknownRules) ensureEval(rid).counts.UNKNOWN += 1;
      for (const rid of gerberResult.naRules) ensureEval(rid).counts.NOT_APPLICABLE += 1;
    }
  }
  if (stageStates.SYNC === 'COMPLETED' && syncResult) {
    for (const rid of syncResult.unknownRules) ensureEval(rid).counts.UNKNOWN += 1;
    for (const rid of syncResult.naRules) ensureEval(rid).counts.NOT_APPLICABLE += 1;
  }

  // Single-pass stage bucketing for evals and findings
  const stageEvals: Record<ReviewStage, RuleEvaluationRecord[]> = { SCH: [], PCB: [], GBR: [], SYNC: [] };
  const stageFindingCounts: Record<ReviewStage, number> = { SCH: 0, PCB: 0, GBR: 0, SYNC: 0 };
  for (const rec of evalMap.values()) {
    const stage = rec.stage ?? inferRuleStage(rec.ruleId);
    const st = stageStates[stage];
    rec.runState = st;
    if (st === 'CANCELLED' || st === 'ERROR') rec.counts.UNKNOWN += 1;
    else if (st === 'COMPLETED' && rec.counts.FAIL + rec.counts.RISK + rec.counts.UNKNOWN + rec.counts.NOT_APPLICABLE === 0) rec.counts.PASS = 1;
    stageEvals[stage].push(rec);
  }
  for (const f of activeFindings) stageFindingCounts[f.stage ?? inferRuleStage(f.ruleId)] += 1;

  const depHashes: Record<ReviewStage, string> = { SCH: stageHashes.schHash, PCB: stageHashes.pcbHash, GBR: stageHashes.gbrHash, SYNC: stageHashes.combinedHash };
  const buildStageSummary = (stage: ReviewStage): StageExecutionSummary => {
    const runState = stageStates[stage];
    const evals = stageEvals[stage];
    const counts: Record<CheckConclusion, number> = { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
    for (const r of evals) {
      counts.PASS += r.counts.PASS; counts.FAIL += r.counts.FAIL; counts.RISK += r.counts.RISK;
      counts.UNKNOWN += r.counts.UNKNOWN; counts.NOT_APPLICABLE += r.counts.NOT_APPLICABLE;
    }
    let conclusion: CheckConclusion;
    let releaseImpact: StageExecutionSummary['releaseImpact'] = 'NONE';
    if (runState === 'NOT_RUN' || runState === 'CANCELLED' || runState === 'ERROR' || runState === 'UNSUPPORTED') {
      conclusion = 'UNKNOWN'; releaseImpact = 'UNVERIFIED_STAGE';
    } else if (runState === 'STALE') {
      conclusion = 'UNKNOWN'; releaseImpact = 'STALE_RESULTS';
    } else if (counts.FAIL > 0 || (stage === 'SCH' && snapshot.schDocumentState !== 'not_available' && snapshot.schDrcStrictPassed === false)) {
      conclusion = 'FAIL'; releaseImpact = 'BLOCKING';
    } else if (stage === 'SCH' && snapshot.schDocumentState !== 'not_available' && (snapshot.schDrcDegraded || snapshot.schDrcStrictPassed === undefined)) {
      conclusion = 'UNKNOWN'; releaseImpact = 'UNVERIFIED_STAGE';
    } else if (counts.UNKNOWN > 0) {
      conclusion = 'UNKNOWN'; releaseImpact = 'UNVERIFIED_STAGE';
    } else if (counts.RISK > 0) {
      conclusion = 'RISK';
    } else if (counts.PASS > 0) {
      conclusion = 'PASS';
    } else {
      conclusion = 'NOT_APPLICABLE';
    }
    return {
      stage, runState, conclusion, executedRules: runState === 'COMPLETED' ? evals.length : 0, counts,
      findingsCount: stageFindingCounts[stage],
      ...(stageNotes[stage] ? { coverageNote: stageNotes[stage] } : {}),
      releaseImpact,
      ...(stageErrors[stage] ? { errorMessage: stageErrors[stage] } : {}),
      dependencyHash: depHashes[stage],
    };
  };

  const stageSummaries: Record<ReviewStage, StageExecutionSummary> = {
    SCH: buildStageSummary('SCH'), PCB: buildStageSummary('PCB'), GBR: buildStageSummary('GBR'), SYNC: buildStageSummary('SYNC'),
  };
  const missingOperatingConditions: string[] = [];
  if (unknownVoltagePowerNets.size > 0) missingOperatingConditions.push(`railVoltages: ${Array.from(unknownVoltagePowerNets).sort().join(', ')}`);
  if (unknownCapRatedSet.size > 0) missingOperatingConditions.push(`capacitorRatedVoltage: ${Array.from(unknownCapRatedSet).sort().join(', ')}`);
  const derivedRails = circuitContext.getDerivedRailTelemetry();

  const blockingStages: ReviewStage[] = [];
  const unverifiedStages: ReviewStage[] = [];
  for (const st of ALL_REVIEW_STAGES) {
    if (!requestedStages.has(st)) continue;
    const sum = stageSummaries[st];
    if (sum.releaseImpact === 'BLOCKING' || sum.conclusion === 'FAIL') blockingStages.push(st);
    else if (sum.runState !== 'COMPLETED' || sum.conclusion === 'UNKNOWN' || sum.releaseImpact === 'UNVERIFIED_STAGE' || sum.releaseImpact === 'STALE_RESULTS') unverifiedStages.push(st);
  }
  const hasBlockingRisk = activeFindings.some((f) => f.conclusion === 'RISK' && (f.severity === 'critical' || f.severity === 'high'));
  const overallReleaseVerdict: AuditCoverage['overallReleaseVerdict'] =
    blockingStages.length > 0 || hasBlockingRisk
      ? { status: 'BLOCKED', message: `存在阻断性失败或高危风险（阶段：${blockingStages.join(', ') || 'RISK'}），不满足审核放行条件。`, blockingStages, unverifiedStages, guaranteesFabricationSuccess: false }
      : unverifiedStages.length > 0
        ? { status: 'INCOMPLETE', message: `存在未完成、已过期或含关键 UNKNOWN 的审查阶段（${unverifiedStages.join(', ')}），暂未满足完整审核条件。`, blockingStages, unverifiedStages, guaranteesFabricationSuccess: false }
        : { status: 'MEETS_CURRENT_REVIEW_CRITERIA', message: '已请求阶段与关键确定性规则满足当前审核条件（不保证打板成功，仍需核对未覆盖工艺与实测验证）。', blockingStages, unverifiedStages, guaranteesFabricationSuccess: false };

  const fabMeta = gerberResult?.effectiveLimits
    ? { fabProfileId: gerberResult.effectiveLimits.profileId, fabProfileVersion: gerberResult.effectiveLimits.version }
    : options?.fabProfileId ? { fabProfileId: options.fabProfileId } : {};

  const coverage: AuditCoverage = {
    unknownRailNets: Array.from(unknownVoltagePowerNets).sort(),
    unknownSupplySpecs: Array.from(unknownSupplySpecsSet).sort(),
    unknownCapRated: Array.from(unknownCapRatedSet).sort(),
    ...(unknownMinVoltageSet.size > 0 ? { unknownMinVoltage: Array.from(unknownMinVoltageSet).sort() } : {}),
    ...(netlistAvailable || snapshot.schDocumentState === 'not_available' ? {} : { netlistUnavailable: true, skippedRules: [...CANVAS_FALLBACK_SKIPPED_RULES] }),
    ...(Object.keys(skippedByRule).length > 0 ? { skippedByRule } : {}),
    ...(datasheetLoadWarnings.length > 0 ? { datasheetLoadWarnings } : {}),
    ...(waivedFindings.length > 0 ? { waivedFindings } : {}),
    ruleEvaluations: Array.from(evalMap.values()),
    ...(shadowFindings.length > 0 ? { shadowFindings } : {}),
    deviceCoverage,
    ...(missingOperatingConditions.length > 0 ? { missingOperatingConditions } : {}),
    ...(derivedRails.length > 0 ? { derivedRails } : {}),
    stageSummaries,
    stageHashes,
    provenance: syncResult
      ? { ...syncResult.provenance, ...(gerberResult?.effectiveLimits ? fabMeta : {}) }
      : {
          parserVersion: '1.0.0', ...fabMeta,
          gerberExportTrust: snapshot.gerberData ? 'external_unverified_import' : 'not_applicable',
          verifiedGraphicsMatch: null,
          provenanceNote: snapshot.gerberData ? '独立导入的 Gerber/CAM 文件（未执行 PCB-Gerber 导出链比对）。' : '本次扫描仅包含原理图/PCB 阶段，未附带 Gerber 制造文件。',
        },
    overallReleaseVerdict,
  };

  return { findings: activeFindings, coverage };
}

export function runDeterministicAudit(snapshot: ProjectSnapshot, options?: DeterministicAuditOptions): AuditFinding[] {
  return runDeterministicAuditWithCoverage(snapshot, options).findings;
}
