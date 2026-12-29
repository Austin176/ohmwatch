// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
  runCrossDatasheetChecks,
  validateProjectDatasheetProfile,
} from '../datasheet/specs.ts';
import { applyPolicyWaivers, HARD_SAFETY_FLOOR_RULES } from '../policy/boardPolicy.ts';
import { auditBuiltinProfileEvidence } from '../datasheet/evidenceAudit.ts';
import { incompletePcbGeometry } from './pcbCopperGeometry.ts';
import { auditBoards } from './boardAudit.ts';
import { bindFindingEvidence, findingKey } from './findingEvidence.ts';
import { automatic, definitions } from './engineering/catalog.ts';
import { runEngineering, type EngineeringResult } from './engineering/run.ts';
import { buildCircuitContext, INCOMPLETE_PIN_WARNING, normalizeComponentPins } from './circuitContext.ts';
import { formatCompLabel, isIcOrActive, isPopulated } from './componentClassifiers.ts';
import { isPositivePowerRailNet } from './netParsers.ts';
import { ALL_SYNC_RULE_IDS, runCrossStageSyncRules, type SyncRuleExecutionResult } from './crossStageSyncRules.ts';
import { ALL_GERBER_RULE_IDS, runGerberRules, type GerberRuleExecutionResult } from './gerberRules.ts';
import { auditI2cPullups, I2C_MISSING, I2C_SIZING } from './i2cPullups.ts';
import { auditLogicMargins, LOGIC_MARGIN } from './logicMargin.ts';
import { auditHardwareSchematic, auditSignalEdges, HARDWARE_RULES } from './hardwareDesign.ts';
import { runPassiveAndDfmRules } from './passiveAndDfmRules.ts';
import { runPowerAndProtocolRules } from './powerAndProtocolRules.ts';
import { runElectricalTraps } from './wave1_electrical_traps.ts';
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
const PCB_ROUTING_RULES = ['PCB-NET-OPEN', 'PCB-POWER-TRACE-TOO-NARROW', 'PCB-UNROUTED-RATLINE', 'PCB-VIA-ANNULAR-RING-SMALL', 'PCB-DIFF-PAIR-LENGTH-MISMATCH', 'PCB-JLCPCB-PROCESS-UPCHARGE'] as const;
const PCB_TRACE_GEOM_RULES = ['PCB-POWER-BOTTLENECK', 'PCB-HIGH-SPEED-RETURN-PATH', 'PCB-SWITCHING-NOISE-PROXIMITY', 'PCB-ISOLATION-CLEARANCE'] as const;
const PCB_PAD_GEOM_RULES = ['PCB-FOOTPRINT-PIN-MISMATCH', 'PCB-DECOUPLING-LOOP-DISTANCE', 'PCB-THERMAL-VIA-INSUFFICIENT', 'PCB-USB-ESD-PLACEMENT'] as const;
const verifiedBuiltinIds = new Set(auditBuiltinProfileEvidence().records
  .filter(r => r.status === 'VERIFIED_WITH_PROVENANCE').map(r => r.profileId));
const NON_IC_DES_RE = /^(J|P|CN|CON|H|SW|KEY|BTN|LED|D|Q|Y|X|L|FB|F|TP|MH)\d*/i;

export function runDeterministicAuditWithCoverage(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): { findings: AuditFinding[]; coverage: AuditCoverage } {
  if (snapshot.boards?.length) return auditBoards(snapshot, options, runDeterministicAuditWithCoverage);
  const findings: AuditFinding[] = [];
  snapshot = normalizeComponentPins(snapshot);
  const unknownRails = new Map<string, Set<ProjectSnapshot['components'][number]>>();
  const onUnknownRail = (net: string, comp: ProjectSnapshot['components'][number]) => {
    const name = net.trim();
    let users = unknownRails.get(name);
    if (!users) unknownRails.set(name, users = new Set());
    users.add(comp);
  };
  const unknownSupplySpecsSet = new Set<string>();
  const unknownCapRatedSet = new Set<string>();
  const unknownMinVoltageSet = new Set<string>();
  // A clean stage is not evidence for every rule registered in the catalog.
  const evaluated = new Set<string>(), uncertain = new Set<string>();
  const termination = 'PROTO-CAN-RS485-TERMINATION';
  const inputCapRule = 'DS-LDO-INPUT-CAP-INSUFFICIENT';
  let unknownInputCaps = 0;
  const measuredPasses = new Map<string, number>([[I2C_MISSING, 0], [I2C_SIZING, 0], [LOGIC_MARGIN, 0], [termination, 0]]);
  for (const id of HARDWARE_RULES) measuredPasses.set(id, 0);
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

  const engineeringResults: EngineeringResult[] = [];
  const shadowRuleIds = new Set(options?.shadowRuleIds ?? []);
  const passedFindingKeys: string[] = [];
  const evaluateEngineering = (stage: 'SCH' | 'PCB') => {
    const result = runEngineering(stage, snapshot, circuitContext, trustedProfiles, disabledSet, options);
    engineeringResults.push(...result.records);
    findings.push(...result.findings);
  };

  // Stage 1: SCH
  if (requestedStages.has('SCH') && snapshot.schDocumentState === 'not_available') {
    stageNotes.SCH = '源工程归档已解析，未包含原理图页面；SCH 阶段按 NOT_APPLICABLE 处理，不伪造 PASS。';
  } else if (requestedStages.has('SCH')) {
    if (options?.signal?.aborted) {
      stageStates.SCH = 'CANCELLED';
      stageNotes.SCH = '原理图审查在执行前被取消。';
    } else {
      try {
        if (netlistAvailable) auditHardwareSchematic(snapshot, circuitContext, options?.policy?.operatingConditions, findings, measuredPasses);
        const passes = auditI2cPullups(snapshot, circuitContext, options?.policy, findings, bumpSkipped, (ruleId, net) => {
          if (!disabledSet.has(ruleId) && !shadowRuleIds.has(ruleId) && netlistAvailable)
            passedFindingKeys.push(findingKey(snapshot.boardId, {ruleId, designators: [], nets: [net]}));
        });
        measuredPasses.set(I2C_MISSING, passes[I2C_MISSING]);
        measuredPasses.set(I2C_SIZING, passes[I2C_SIZING]);
        if (netlistAvailable) measuredPasses.set(LOGIC_MARGIN, auditLogicMargins(snapshot, trustedProfiles, circuitContext, findings));
        runPowerAndProtocolRules({
          onTerminationPass: () => measuredPasses.set(termination, measuredPasses.get(termination)! + 1),
          snapshot, trustedProfiles, netToComponents, findings,
          onUnknownRail, unknownSupplySpecsSet,
          unknownCapRatedSet, unknownMinVoltageSet, bumpSkipped, policy: options?.policy, circuitContext, evaluated,
        });
        if (netlistAvailable) runElectricalTraps({ snapshot, trustedProfiles, circuitContext, findings, uncertain });
        runPassiveAndDfmRules({ snapshot, netlistAvailable, netToComponents, findings, policy: options?.policy, circuitContext, bumpSkipped, evaluated, onUnknownRail, includeSch: true, includePcb: false });
        runRoutingRules(snapshot, findings, { policy: options?.policy, trustedProfiles, circuitContext, evaluated, uncertain, includePcb: false, includeSch: true });
        const ldosWithoutVin = new Map<ProjectSnapshot['components'][number], { net: string; needsCin: boolean }>();
        for (const comp of snapshot.components) {
          if (!isPopulated(comp)) continue;
          const ldo = matchDatasheetProfile(comp, profiles)?.linearRegulator;
          if (!ldo) continue;
          const vin = new RegExp(ldo.vinPinRegex, 'i');
          const inputs = new Set(comp.pins.filter(p => vin.test(p.name.trim())).map(p => p.net.trim()).filter(Boolean));
          for (const n of inputs) if (circuitContext.resolveNetVoltage(n) === null) onUnknownRail(n, comp);
          if (inputs.size !== 1) continue;
          const [net] = inputs;
          if (circuitContext.resolveNetVoltage(net) !== null) continue;
          ldosWithoutVin.set(comp, { net, needsCin: Boolean(ldo.minInputCapUf) });
        }
        const datasheetOptions = { circuitContext, policy: options?.policy, evaluated };
        const datasheetFindings = runCrossDatasheetChecks(snapshot, profiles, {
          ...datasheetOptions,
          onInputCap(status) {
            if (status === 'UNKNOWN') unknownInputCaps++;
            else measuredPasses.set(inputCapRule, (measuredPasses.get(inputCapRule) ?? 0) + 1);
          },
        });
        findings.push(...datasheetFindings);
        if (ldosWithoutVin.size) {
          // The executor exposes nominal Cin telemetry without a component ID.
          // Reuse that check to remove only the counts for unresolved VINs.
          // Keep findings from the full snapshot so peer-dependent rules see every part.
          runCrossDatasheetChecks({ ...snapshot, components: [...ldosWithoutVin.keys()] }, profiles, {
            circuitContext, policy: options?.policy,
            onInputCap(status) {
              if (status === 'UNKNOWN') unknownInputCaps--;
              else measuredPasses.set(inputCapRule, (measuredPasses.get(inputCapRule) ?? 0) - 1);
            },
          });
          for (const [comp, { net, needsCin }] of ldosWithoutVin) {
            const label = formatCompLabel(comp);
            const cinFailed = datasheetFindings.some(f => f.ruleId === inputCapRule &&
              (comp.uniqueId ? f.componentIds?.includes(comp.uniqueId) : f.designators[0] === label && f.nets.includes(net)));
            const checks = [
              ['DS-LDO-DROPOUT-UNDERVOLT', '稳压压差'],
              ['DS-LDO-THERMAL-DISSIPATION', '输入压差引起的热耗散'],
            ];
            if (needsCin && !cinFailed) checks.push([inputCapRule, '输入电容有效容值与耐压']);
            for (const [ruleId, check] of checks) findings.push({
              ruleId, category: 'electrical', severity: 'low', conclusion: 'UNKNOWN',
              title: `${label} 的 VIN 电压未知，无法核实${check}`,
              evidence: `${label} 的 VIN 接 ${net}，缺少电压证据。`,
              suggestion: '明确输入电压后核对该项规格书要求。',
              designators: [label], componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
              nets: [net], autoFixable: false,
            });
          }
        }
        for (const comp of snapshot.components) {
          if (!isPopulated(comp)) continue;
          for (const p of comp.pins) {
            const net = p.net.trim();
            const candidate = isPositivePowerRailNet(net)
              ? /^(?:VCC|VDD|VIN|VOUT|VBUS|VUSB|VBAT|VSYS|PWR|VPP)(?:$|[_+\-])/i.test(p.name.trim())
              : circuitContext.isRailCandidate(net);
            if (candidate && circuitContext.resolveNetVoltage(net) === null) onUnknownRail(net, comp);
          }
        }
        for (const [net, components] of [...unknownRails].sort(([a], [b]) => a.localeCompare(b))) {
          const peers = netToComponents.get(net) ?? [];
          const users = [...new Set([...components, ...peers.filter(isPopulated)])];
          findings.push({
            ruleId: 'ELEC-POWER-COVERAGE-NOTICE', category: 'electrical', severity: 'low', authority: 'L2', conclusion: 'UNKNOWN',
            title: `需要明确电源网 ${net} 的工作电压`,
            designators: [...new Set(users.map(formatCompLabel))].sort(), nets: [net],
            evidence: `网络 ${net} 缺少可信电压证据，依赖该电压的结论无法验证。`,
            suggestion: '任选一项：确认实际电压后改为含值网名（如 +5V 或 VCC_5V）；在项目策略 operatingConditions.railVoltages 声明该网的工作电压；人工核对原理图、供电规格或测量结果。',
            autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          });
        }
        evaluateEngineering('SCH');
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
        auditSignalEdges(snapshot, options?.policy?.operatingConditions, findings, measuredPasses);
        runPassiveAndDfmRules({ snapshot, netlistAvailable, netToComponents, findings, policy: options?.policy, circuitContext, bumpSkipped, evaluated, includeSch: false, includePcb: true });
        runRoutingRules(snapshot, findings, { policy: options?.policy, trustedProfiles, circuitContext, evaluated, uncertain, includePcb: true, includeSch: false });
        evaluateEngineering('PCB');
      } catch (err) {
        stageStates.PCB = 'ERROR';
        stageErrors.PCB = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Validate registration before using PCB nets to resolve CAM contacts
  let syncResult: SyncRuleExecutionResult | undefined;
  const stageHashes = computeProjectStageHashes({ projectPath: options?.stageSourcePath ?? options?.projectRootDir, snapshot, policy: options?.policy, disabledRuleIds: options?.disabledRuleIds });
  if (requestedStages.has('SYNC')) {
    if (options?.signal?.aborted) {
      stageStates.SYNC = 'CANCELLED';
      stageNotes.SYNC = '跨阶段一致性校验在执行前被取消。';
    } else {
      try {
        const unboundCam = snapshot.boardId && snapshot.gerberData;
        syncResult = runCrossStageSyncRules(unboundCam ? { ...snapshot, gerberData: undefined } : snapshot, { expectedPcbHash: stageHashes.pcbHash, verifiedExportChainPcbHash: options?.verifiedExportChainPcbHash });
        if (unboundCam) {
          for (const id of ALL_SYNC_RULE_IDS.filter(id => id.startsWith('SYNC-PCB-GBR-'))) {
            syncResult.naRules.delete(id);
            syncResult.unknownRules.add(id);
          }
          syncResult.provenance.gerberExportTrust = 'external_unverified_import';
          syncResult.provenance.provenanceNote = '多板工程未指定 Gerber 所属 PCB，未进行 PCB 与 Gerber 比对。';
        }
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

  // Stage 3: GBR
  let gerberResult: GerberRuleExecutionResult | undefined;
  if (requestedStages.has('GBR')) {
    if (options?.signal?.aborted) {
      stageStates.GBR = 'CANCELLED';
      stageNotes.GBR = 'Gerber/CAM 审查在执行前被取消。';
    } else if (snapshot.gerberData?.packageData) {
      try {
        gerberResult = runGerberRules(snapshot, {
          registeredPcb: syncResult?.provenance.verifiedGraphicsMatch === true,
          fabProfileId: options?.fabProfileId ?? snapshot.gerberData.fabProfileId });
        findings.push(...gerberResult.findings);
        stageStates.GBR = 'COMPLETED';
        const lim = gerberResult.effectiveLimits;
        stageNotes.GBR = gerberResult.blockedReason
          ? `Gerber/CAM 审查受限：${gerberResult.blockedReason}`
          : lim
            ? `已完成 Gerber/CAM 审查（工艺基准：${lim.profileName} v${lim.version}，${lim.conditions.layerCount}层/${lim.conditions.copperOz}oz；纯 Gerber 不含完整原理图网络语义）。`
            : '已完成 Gerber 格式与完整性审查（未指定板厂工艺配置，未声明满足任何板厂制程能力）。';
        if (gerberResult.contactNote) stageNotes.GBR += ' ' + gerberResult.contactNote;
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

  const filteredFindings = findings.filter((f) => {
    if (disabledSet.has(f.ruleId)) { bumpSkipped(f.ruleId); return false; }
    return true;
  });
  const { activeFindings: lifecycleActive, shadowFindings } = partitionFindingsByLifecycle(filteredFindings, { shadowRuleIds });
  bindFindingEvidence(snapshot, lifecycleActive);
  bindFindingEvidence(snapshot, shadowFindings);
  const { activeFindings, waivedFindings } = applyPolicyWaivers(lifecycleActive, options?.policy);
  if (!netlistAvailable && snapshot.schDocumentState !== 'not_available' && requestedStages.has('SCH') && stageStates.SCH === 'COMPLETED') {
    for (const rid of CANVAS_FALLBACK_SKIPPED_RULES) {
      bumpSkipped(rid);
      uncertain.add(rid);
    }
  }

  // Device coverage telemetry
  const evalTrustByProfileId = new Map(evaluatedProfiles.map((e) => [e.profile.profileId, e.trustLevel]));
  const extraIds = new Set(validatedExtras.map((p) => p.profileId));
  let matchedBuiltinVerified = 0, matchedBuiltinCited = 0, matchedProjectApproved = 0, matchedUserLibrary = 0, unmatched = 0, totalActiveIcs = 0;
  const unknownPartsSet = new Set<string>();
  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false || !isIcOrActive(comp) || comp.pins.length < 4 || NON_IC_DES_RE.test(comp.designator.trim())) continue;
    totalActiveIcs += 1;
    const matched = matchDatasheetProfile(comp, trustedProfiles);
    if (!matched) { unmatched += 1; if (comp.partNumber) unknownPartsSet.add(comp.partNumber); }
    else if (extraIds.has(matched.profileId)) matchedUserLibrary += 1;
    else if (evalTrustByProfileId.get(matched.profileId) === 'PROJECT_APPROVED') matchedProjectApproved += 1;
    else if (verifiedBuiltinIds.has(matched.profileId)) matchedBuiltinVerified += 1;
    else matchedBuiltinCited += 1;
  }
  const deviceCoverage: DeviceCoverageSummary = {
    totalActiveIcs, matchedBuiltinVerified, matchedBuiltinCited, matchedProjectApproved, matchedUserLibrary, unmatched,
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
  if (unknownInputCaps && !disabledSet.has(inputCapRule)) ensureEval(inputCapRule).counts.UNKNOWN += unknownInputCaps;
  for (const f of activeFindings) {
    const rec = ensureEval(f.ruleId);
    const concl = f.conclusion ?? 'UNKNOWN';
    rec.counts[concl] = (rec.counts[concl] ?? 0) + 1;
  }
  if (stageStates.SCH !== 'COMPLETED') passedFindingKeys.length = 0;
  const automaticPasses = new Map<string, boolean>();
  for (const r of engineeringResults) {
    const rec = ensureEval(r.ruleId);
    if (rec.lifecycle === 'SHADOW') r.disposition = 'SHADOW';
    // Each emitted engineering result and its finding share the same target arrays.
    else if (waivedFindings.some(f => f.ruleId === r.ruleId && f.designators === r.designators && f.nets === r.nets)) r.disposition = 'WAIVED';
    if (snapshot.boardId) { r.boardId = snapshot.boardId; r.boardName = snapshot.boardName; }
    // Manual operating-point changes alone cannot prove a design was repaired.
    if (automatic.has(r.ruleId) && rec.runState === 'COMPLETED' && !r.disposition && netlistAvailable) {
      const key = findingKey(snapshot.boardId, r);
      automaticPasses.set(key, r.conclusion === 'PASS' && automaticPasses.get(key) !== false);
    }
    if (r.conclusion === 'NOT_RUN') rec.runState = 'NOT_RUN';
    else if (r.conclusion === 'UNKNOWN') {
      rec.counts.UNKNOWN++;
      (rec.missingFacts ??= []).push(r.detail);
    } else if (r.conclusion !== 'RISK' && r.conclusion !== 'FAIL') rec.counts[r.conclusion]++;
  }
  for (const [key, passed] of automaticPasses) if (passed) passedFindingKeys.push(key);
  const waived = new Set(waivedFindings.map((f) => f.ruleId));
  for (const [rid, count] of Object.entries(skippedByRule)) {
    if (!disabledSet.has(rid) && !uncertain.has(rid)) ensureEval(rid).counts.NOT_APPLICABLE += count;
  }

  const pinWarnings = snapshot.offlineCoverageWarnings?.filter(w => w.startsWith(INCOMPLETE_PIN_WARNING));
  if (pinWarnings?.length) {
    stageNotes.SCH = [stageNotes.SCH, ...pinWarnings].filter(Boolean).join('\n');
  }
  const incompleteSch = snapshot.schDocumentState === 'unknown' ||
    !!snapshot.coverage && snapshot.coverage.pagesScanned < snapshot.coverage.pagesTotal;
  const incompletePcb = snapshot.pcbDrcState === 'unknown' ||
    !!snapshot.coverage && snapshot.coverage.boardsScanned < snapshot.coverage.boardsTotal;
  if (incompleteSch) passedFindingKeys.length = 0;
  const noSchematic = !incompleteSch && snapshot.schDocumentState === 'not_available';
  if (stageStates.SCH === 'COMPLETED' && noSchematic) {
    for (const rec of evalMap.values()) {
      if (rec.stage === 'SCH') rec.counts.NOT_APPLICABLE = 1;
    }
  } else if (stageStates.SCH === 'COMPLETED') {
    if (unknownCapRatedSet.size > 0) ensureEval('DERATE-CAP-VOLTAGE').counts.UNKNOWN += unknownCapRatedSet.size;
    if (unknownSupplySpecsSet.size > 0) ensureEval('ELEC-POWER-VOLTAGE-RANGE').counts.UNKNOWN += unknownSupplySpecsSet.size;
    const drc = ensureEval('ELEC-SCH-DRC-ERROR').counts;
    if (snapshot.nativeDrcExecuted === false || snapshot.schDrcDegraded || snapshot.schDrcStrictPassed === undefined) drc.UNKNOWN += 1;
    else if (!snapshot.schDrcPassed || !snapshot.schDrcStrictPassed) drc.FAIL ||= 1;
    else evaluated.add('ELEC-SCH-DRC-ERROR');
    if (snapshot.nativeDrcExecuted === false && snapshot.schRouting) {
      // Offline parsers only count wires. Their two empty arrays are placeholders.
      uncertain.add('SCH-DETACHED-NET-LABEL');
      uncertain.add('SCH-DANGLING-WIRE');
    } else if (snapshot.schRouting) {
      evaluated.add('SCH-DETACHED-NET-LABEL');
      evaluated.add('SCH-DANGLING-WIRE');
    }
    if (!snapshot.schRouting) {
      ensureEval('SCH-DETACHED-NET-LABEL').counts.NOT_APPLICABLE += 1;
      ensureEval('SCH-DANGLING-WIRE').counts.NOT_APPLICABLE += 1;
    }
  }

  const pcbCollectionFailed = snapshot.pcbDrcState === 'apiFailed' || snapshot.pcbDrcState === 'error' || (snapshot.pcbDrcApiFailures?.length ?? 0) > 0;
  if (stageStates.PCB === 'COMPLETED') {
    const hasRouting = Boolean(snapshot.pcbRouting?.hasRouting);
    const noBoard = snapshot.pcbDrcState === 'empty' && !hasRouting && !snapshot.pcbPadDrills?.length && !snapshot.pcbDrillIssues?.length && !snapshot.pcbPads?.length && !snapshot.pcbTraceSegments?.length && !snapshot.pcbVias?.length;
    const missing = (ids: readonly string[]) => {
      for (const id of ids) {
        if (evaluated.has(id) || uncertain.has(id)) continue;
        const rec = ensureEval(id);
        if (Object.values(rec.counts).some(Boolean)) continue;
        if (pcbCollectionFailed) rec.counts.UNKNOWN++;
        else if (noBoard) rec.counts.NOT_APPLICABLE++;
      }
    };
    if (!hasRouting) missing(PCB_ROUTING_RULES);
    if (!snapshot.pcbTraceSegments?.length) missing(PCB_TRACE_GEOM_RULES);
    else if (snapshot.pcbRouting && snapshot.pcbTraceSegments.length < snapshot.pcbRouting.totalTraceSegments) {
      for (const id of PCB_TRACE_GEOM_RULES) uncertain.add(id);
      stageNotes.PCB = `走线几何仅采集 ${snapshot.pcbTraceSegments.length}/${snapshot.pcbRouting.totalTraceSegments} 段，未完整核实间距和回流路径。`;
    }
    const partial = incompletePcbGeometry(snapshot);
    if (partial.pads) {
      for (const id of [...PCB_PAD_GEOM_RULES, 'PCB-ISOLATION-CLEARANCE', 'PCB-SWITCHING-NOISE-PROXIMITY']) uncertain.add(id);
    } else if (!snapshot.pcbPads?.length) missing(PCB_PAD_GEOM_RULES);
    if (partial.vias) {
      for (const id of ['PCB-HIGH-SPEED-RETURN-PATH', 'PCB-ISOLATION-CLEARANCE', 'PCB-THERMAL-VIA-INSUFFICIENT',
        'PCB-VIA-ANNULAR-RING-SMALL', 'PCB-JLCPCB-PROCESS-UPCHARGE']) uncertain.add(id);
    }
    if (partial.pads || partial.vias) {
      const affected = [partial.pads && '焊盘', partial.vias && '过孔'].filter(Boolean).join('与');
      stageNotes.PCB = (stageNotes.PCB ?? '') + affected + '采集不完整，依赖缺失数据的检查需重新核实。';
    }
    if (hasRouting && snapshot.pcbRouting?.unroutedRatlineCount == null && snapshot.nativeDrcExecuted === false) {
      uncertain.add('PCB-UNROUTED-RATLINE');
    }
    const drc = ensureEval('DFM-PCB-DRC-VIOLATION').counts;
    if (pcbCollectionFailed || snapshot.pcbDrcState === 'skipped') drc.UNKNOWN += 1;
    else if (noBoard) drc.NOT_APPLICABLE += 1;
    else if (['fail', 'failed'].includes(snapshot.pcbDrcState)) {
      if (drc.FAIL === 0 && !snapshot.pcbDrcItems.length) drc.FAIL = 1;
    } else if (!['clean', 'pass', 'passed'].includes(snapshot.pcbDrcState)) drc.UNKNOWN += 1;
    else evaluated.add('DFM-PCB-DRC-VIOLATION');
    if ((snapshot.pcbStackup?.enabledCopperLayerCount ?? 0) > 0 && (snapshot.pcbStackup?.physicalCopperLayerCount ?? 0) > 0) {
      evaluated.add('PCB-STACKUP-LAYER-MISMATCH');
    } else if (noBoard) ensureEval('PCB-STACKUP-LAYER-MISMATCH').counts.NOT_APPLICABLE++;
  }

  if (stageStates.GBR === 'COMPLETED') {
    if (!snapshot.gerberData?.packageData) {
      for (const rid of ALL_GERBER_RULE_IDS) ensureEval(rid).counts.NOT_APPLICABLE += 1;
    } else if (gerberResult) {
      // Both engines return exhaustive partitions of their own rule IDs.
      for (const rid of ALL_GERBER_RULE_IDS) evaluated.add(rid);
      for (const rid of gerberResult.unknownRules) ensureEval(rid).counts.UNKNOWN += 1;
      for (const rid of gerberResult.naRules) ensureEval(rid).counts.NOT_APPLICABLE += 1;
    }
  }
  if (stageStates.SYNC === 'COMPLETED' && syncResult) {
    for (const rid of ALL_SYNC_RULE_IDS) evaluated.add(rid);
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
    else if (st === 'COMPLETED' && measuredPasses.has(rec.ruleId)) {
      // Unconfigured or unmatched rules must never be promoted to PASS.
      if (rec.lifecycle === 'SHADOW' || disabledSet.has(rec.ruleId)) {
        rec.runState = 'NOT_RUN';
        rec.counts = { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
      } else if (stage === 'SCH' && !netlistAvailable && snapshot.schDocumentState !== 'not_available' && rec.ruleId !== I2C_SIZING) {
        rec.counts.NOT_APPLICABLE = 0;
        rec.counts.UNKNOWN = 1;
      } else {
        rec.counts.PASS = measuredPasses.get(rec.ruleId)!;
        if (!Object.values(rec.counts).some(Boolean)) rec.runState = 'NOT_RUN';
      }
    } else if (st === 'COMPLETED') {
      if (disabledSet.has(rec.ruleId) || rec.lifecycle === 'SHADOW' || rec.lifecycle === 'DEPRECATED') {
        rec.runState = 'NOT_RUN';
        rec.counts = { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
      } else if (!Object.values(rec.counts).some(Boolean)) {
        if (uncertain.has(rec.ruleId)) rec.counts.UNKNOWN = 1;
        else if (evaluated.has(rec.ruleId) && !waived.has(rec.ruleId)) rec.counts.PASS = 1;
        else rec.runState = 'NOT_RUN';
      }
    }
    if (rec.runState === 'COMPLETED' && ((stage === 'SCH' && incompleteSch) || (stage === 'PCB' && incompletePcb))) {
      rec.counts.PASS = rec.counts.NOT_APPLICABLE = 0;
      rec.counts.UNKNOWN ||= 1;
    }
    if (rec.runState === 'NOT_RUN') {
      rec.conclusion = 'NOT_RUN';
    } else {
      const c = rec.counts;
      rec.conclusion = c.FAIL ? 'FAIL' : c.RISK ? 'RISK' : c.UNKNOWN ? 'UNKNOWN' : c.PASS ? 'PASS' : c.NOT_APPLICABLE ? 'NOT_APPLICABLE' : 'UNKNOWN';
    }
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
    } else if (counts.FAIL > 0 || (stage === 'SCH' && !noSchematic && snapshot.nativeDrcExecuted !== false && !snapshot.schDrcDegraded && (!snapshot.schDrcPassed || snapshot.schDrcStrictPassed === false))) {
      conclusion = 'FAIL'; releaseImpact = 'BLOCKING';
    } else if (stage === 'SCH' && !noSchematic && (snapshot.schDrcDegraded || snapshot.schDrcStrictPassed === undefined)) {
      conclusion = 'UNKNOWN'; releaseImpact = 'UNVERIFIED_STAGE';
    } else if (counts.UNKNOWN > 0 || (stage === 'SCH' && pinWarnings?.length)) {
      conclusion = 'UNKNOWN'; releaseImpact = 'UNVERIFIED_STAGE';
    } else if (counts.RISK > 0) {
      conclusion = 'RISK';
    } else if (counts.PASS > 0) {
      conclusion = 'PASS';
    } else {
      conclusion = 'NOT_APPLICABLE';
    }
    const executedRules = evals.filter((r) => r.runState === 'COMPLETED' && (r.counts.PASS + r.counts.UNKNOWN + r.counts.RISK + r.counts.FAIL > 0)).length;
    return {
      stage, runState, conclusion, executedRules, counts,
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
  if (unknownRails.size > 0) missingOperatingConditions.push(`railVoltages: ${[...unknownRails.keys()].sort().join(', ')}`);
  if (unknownCapRatedSet.size > 0) missingOperatingConditions.push(`capacitorRatedVoltage: ${Array.from(unknownCapRatedSet).sort().join(', ')}`);
  for (const r of engineeringResults) {
    if (r.conclusion === 'UNKNOWN' && ensureEval(r.ruleId).lifecycle !== 'SHADOW')
      missingOperatingConditions.push([r.ruleId, ...r.designators, r.detail].join(' '));
  }
  for (const d of definitions.values()) {
    const rec = ensureEval(d.ruleId);
    if (!engineeringResults.some(r => r.ruleId === d.ruleId)) {
      engineeringResults.push({ ruleId: d.ruleId, ruleVersion: d.ruleVersion, designators: [], nets: [],
        conclusion: rec.conclusion ?? 'NOT_RUN', source: d.provenance, detail: stageNotes[d.stage!] ?? rec.runState ?? 'NOT_RUN' });
    }
  }
  const derivedRails = circuitContext.getDerivedRailTelemetry();

  const blockingStages: ReviewStage[] = [];
  const unverifiedStages: ReviewStage[] = [];
  for (const st of ALL_REVIEW_STAGES) {
    if (!requestedStages.has(st)) continue;
    const sum = stageSummaries[st];
    if (sum.releaseImpact === 'BLOCKING' || sum.conclusion === 'FAIL') blockingStages.push(st);
    else if (sum.runState !== 'COMPLETED' || sum.conclusion === 'UNKNOWN' || sum.releaseImpact === 'UNVERIFIED_STAGE' || sum.releaseImpact === 'STALE_RESULTS') unverifiedStages.push(st);
  }
  if ([...requestedStages].every(stage => stageSummaries[stage].conclusion === 'NOT_APPLICABLE')) {
    unverifiedStages.push(...requestedStages);
  }
  if (requestedStages.has('SCH') && !blockingStages.includes('SCH') && !unverifiedStages.includes('SCH') &&
      (unmatched || datasheetLoadWarnings.length || unknownMinVoltageSet.size || !netlistAvailable || snapshot.schDocumentState === 'unknown')) {
    unverifiedStages.push('SCH');
  }
  for (const f of activeFindings) {
    if (f.conclusion !== 'RISK' || (f.severity !== 'critical' && f.severity !== 'high')) continue;
    const stage = f.stage ?? inferRuleStage(f.ruleId);
    if (!blockingStages.includes(stage)) blockingStages.push(stage);
    stageSummaries[stage].releaseImpact = 'BLOCKING';
  }
  const overallReleaseVerdict: AuditCoverage['overallReleaseVerdict'] =
    blockingStages.length > 0
      ? { status: 'BLOCKED', message: `存在阻断性失败或高危风险（阶段：${blockingStages.join(', ') || 'RISK'}），不满足审核放行条件。`, blockingStages, unverifiedStages, guaranteesFabricationSuccess: false }
      : unverifiedStages.length > 0
        ? { status: 'INCOMPLETE', message: `存在未完成、已过期或含关键 UNKNOWN 的审查阶段（${unverifiedStages.join(', ')}），暂未满足完整审核条件。`, blockingStages, unverifiedStages, guaranteesFabricationSuccess: false }
        : { status: 'MEETS_CURRENT_REVIEW_CRITERIA', message: '已请求阶段与关键确定性规则满足当前审核条件（不保证打板成功，仍需核对未覆盖工艺与实测验证）。', blockingStages, unverifiedStages, guaranteesFabricationSuccess: false };

  const fabMeta = gerberResult?.effectiveLimits
    ? { fabProfileId: gerberResult.effectiveLimits.profileId, fabProfileVersion: gerberResult.effectiveLimits.version }
    : options?.fabProfileId ? { fabProfileId: options.fabProfileId } : {};

  const coverage: AuditCoverage = {
    unknownRailNets: [...unknownRails.keys()].sort(),
    unknownSupplySpecs: Array.from(unknownSupplySpecsSet).sort(),
    unknownCapRated: Array.from(unknownCapRatedSet).sort(),
    ...(unknownMinVoltageSet.size > 0 ? { unknownMinVoltage: Array.from(unknownMinVoltageSet).sort() } : {}),
    ...(!requestedStages.has('SCH') || netlistAvailable || snapshot.schDocumentState === 'not_available' ? {} : { netlistUnavailable: true, skippedRules: [...CANVAS_FALLBACK_SKIPPED_RULES] }),
    ...(Object.keys(skippedByRule).length > 0 ? { skippedByRule } : {}),
    ...(datasheetLoadWarnings.length > 0 ? { datasheetLoadWarnings } : {}),
    ...(waivedFindings.length > 0 ? { waivedFindings } : {}),
    ...(passedFindingKeys.length ? { passedFindingKeys } : {}),
    engineeringResults, ruleEvaluations: Array.from(evalMap.values()),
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
