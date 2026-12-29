// SPDX-License-Identifier: AGPL-3.0-only
import { toolFailure } from '../mcp/toolFailure.ts';
import { trustedPath, trustedProject, trustedScan } from '../mcp/access.ts';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { buildCircuitContext } from '../analyzer/circuitContext.ts';
import { computeI2cToolBounds, computeLedSeriesResistor } from '../analyzer/netParsers.ts';
import type { ReviewStage } from '../analyzer/ruleContract.ts';
import { runDeterministicAuditWithCoverage, type AuditCoverage } from '../analyzer/rules.ts';
import { buildDeterministicBoardUnderstanding } from '../ai/boardIntent.ts';
import { verifyAiCandidateFinding } from '../ai/findingVerifier.ts';
import { HardwareAnalysisToolset } from '../ai/hardwareTools.ts';
import { buildInvestigationPacket } from '../ai/investigationPacket.ts';
import type { AiCandidateFinding, AiReviewStage, VerifiedAiFinding } from '../ai/reviewTypes.ts';
import { executePlanFix } from '../application/planFix.ts';
import { executeScan, isStandaloneGerberTarget } from '../application/scan.ts';
import { listSessions } from '../cli/lceda.ts';
import { executeDoctor } from '../application/doctor.ts';
import { locateComponentInLceda } from '../cli/locate.ts';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { collectProjectSnapshot, type ProjectComponent, type ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { exportProjectSchematicPngs } from '../collector/visualExporter.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/builtinProfiles.ts';
import { findUncoveredActiveIcs, validateDatasheetDraft } from '../datasheet/draftValidator.ts';
import { getVerifiedDynamicProfiles } from '../datasheet/dynamicCache.ts';
import {
  classifyComponentDatasheetCoverage,
  DATASHEET_COVERAGE_POLICY_VERSION,
  DATASHEET_TRUST_MODEL_VERSION,
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
  type ComponentDatasheetCoveragePolicy,
  type DatasheetConstraintProfile,
  type DatasheetProfileTrustLevel,
  type EvaluatedDatasheetProfile,
} from '../datasheet/specs.ts';
import { deduplicateSemanticFindings } from '../evidence/deduplicator.ts';
import { MAX_FINDINGS_PER_RESPONSE } from '../evidence/schema.ts';
import { containsPromptInjection, validateSemanticCandidates } from '../evidence/validator.ts';
import type { ToolDefinition } from '../llm/provider.ts';
import {
  ALL_BOARD_PRESETS,
  BUILTIN_BOARD_PRESETS,
  clonePresetPolicy,
  isBoardPresetName,
  profileBoardFromSnapshot,
  validateBoardPolicy,
  type BoardPresetName,
} from '../policy/boardPolicy.ts';
import { buildDesignBrief, renderDesignBriefMarkdown } from '../policy/designBrief.ts';
import { WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { assertNoSymlinksRecursive, isSameOrInside, resolveTrustedProjectPath, sameCanonicalPath } from '../security/pathGuard.ts';
import { assertDescriptorSafe, defaultToolErrorMapper, evaluateToolCallPolicy, recordToolAudit, verifyTrustedPlanFixCapability } from './policy.ts';
import { deepFreezePlain, trimString, truncateTextBounded } from './safeJson.ts';
import type {
  ToolChannel, ToolDescriptor, ToolDispatchOutcome, ToolExecutionContext, ToolExecutionSemantics,
  ToolHandlerResult, ToolJsonSchema, ToolJsonSchemaProperty, ToolPermission, ToolRetrySafety, TrustedPlanFixCapability,
} from './types.ts';

export interface AgentToolContext {
  store: WorkflowStore; allowedRoots?: string[]; authorizedProjectId?: string; authorizedProjectPath?: string;
  trustedPlanFixCapability?: TrustedPlanFixCapability; snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export const MAX_INSPECT_COMPONENTS = 60;
export const MAX_INSPECT_NETS = 100;
export const MAX_INSPECT_PINS_PER_COMPONENT = 16;
export const MAX_INSPECT_CONNECTIONS_PER_NET = 16;
export const MAX_INSPECT_COVERAGE_ITEMS = 20;
export const MAX_DATASHEET_FACTS = 50;
export const MAX_DATASHEET_WARNINGS = 20;
export const MAX_DATASHEET_QUERY_PART_NUMBERS = 100;
export const MAX_DATASHEET_UNMATCHED_PART_NUMBERS = 100;
export const MAX_DATASHEET_UNMATCHED_DESIGNATORS = 100;
export const MAX_DATASHEET_UNMATCHED_COMPONENT_REFS = 100;
export const MAX_DATASHEET_FACT_SECTIONS = 20;
export const MAX_DATASHEET_FACT_PIN_RULES = 32;
export const MAX_DATASHEET_FACT_LCSC_IDS = 20;
export const MAX_DATASHEET_SUMMARY_CHARS = 2000;
export const MAX_DATASHEET_WARNING_CHARS = 1000;

export const DEFAULT_UNAUDITED_EXECUTION_SEMANTICS: Readonly<ToolExecutionSemantics> = Object.freeze({
  retrySafety: 'UNSAFE', businessSideEffect: 'external_process', auditSideEffect: 'appends_audit_log',
});
const SAFE_READ_SEMANTICS: ToolExecutionSemantics = {
  retrySafety: 'SAFE', businessSideEffect: 'none', auditSideEffect: 'appends_audit_log',
};

export const isToolSafeToAutoRetry = (retrySafety?: ToolRetrySafety): boolean => retrySafety === 'SAFE';

const schemaObj = (properties: Record<string, ToolJsonSchemaProperty>, required?: readonly string[]): ToolJsonSchema => ({
  type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false,
});

function sliceBounded<T>(items: readonly T[], max: number): { items: T[]; total: number; returned: number; truncated: boolean } {
  const sliced = items.slice(0, max);
  return { items: sliced, total: items.length, returned: sliced.length, truncated: items.length > sliced.length };
}

function assertBoundedIntArg(val: unknown, name: string, min: 0 | 1): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min) {
    throw new Error(`Invalid argument "${name}": must be a ${min === 1 ? 'positive' : 'non-negative'} integer.`);
  }
  return val;
}

function assertAuthorizedScanTarget(requestedProjectPath: string, ctx: ToolExecutionContext): void {
  const authPathRaw = trimString(ctx.authorizedProjectPath), authIdRaw = trimString(ctx.authorizedProjectId);
  if (!authPathRaw && !authIdRaw) return;
  const targetReal = resolveTrustedProjectPath(resolveEprj3Target(requestedProjectPath, { allowedRoots: ctx.allowedRoots }).rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
  const targetProjectId = basename(targetReal);
  if (authPathRaw) {
    const authReal = resolveTrustedProjectPath(resolveEprj3Target(authPathRaw, { allowedRoots: ctx.allowedRoots }).rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
    if (!sameCanonicalPath(targetReal, authReal)) {
      throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scan target "${requestedProjectPath}" does not match authorized project path.`);
    }
  }
  if (authIdRaw && targetProjectId !== authIdRaw) {
    throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scan target project "${targetProjectId}" does not match authorized project "${authIdRaw}".`);
  }
}

export interface BoundedAuditCoverage {
  unknownRailNets: string[]; unknownSupplySpecs: string[]; unknownCapRated: string[];
  unknownMinVoltage?: string[]; netlistUnavailable?: boolean; skippedRules?: string[];
  skippedByRule?: Record<string, number>; datasheetLoadWarnings?: string[];
  totals: { unknownRailNets: number; unknownSupplySpecs: number; unknownCapRated: number; unknownMinVoltage: number; skippedRules: number; skippedByRule: number; datasheetLoadWarnings: number };
  returned: { unknownRailNets: number; unknownSupplySpecs: number; unknownCapRated: number; unknownMinVoltage: number; skippedRules: number; skippedByRule: number; datasheetLoadWarnings: number };
  truncated: boolean; truncationReasons: string[];
}

function boundAuditCoverage(raw: AuditCoverage, maxItems = MAX_INSPECT_COVERAGE_ITEMS): BoundedAuditCoverage {
  const truncationReasons: string[] = [];
  const sliceList = <T>(name: string, list?: readonly T[]) => {
    const r = sliceBounded(list ?? [], maxItems);
    if (r.truncated) truncationReasons.push(`${name}: returned ${r.returned} of ${r.total}`);
    return r;
  };
  const rail = sliceList('unknownRailNets', raw.unknownRailNets);
  const supply = sliceList('unknownSupplySpecs', raw.unknownSupplySpecs);
  const cap = sliceList('unknownCapRated', raw.unknownCapRated);
  const minV = sliceList('unknownMinVoltage', raw.unknownMinVoltage);
  const skippedRules = sliceList('skippedRules', raw.skippedRules);
  const dsWarnings = sliceList('datasheetLoadWarnings', raw.datasheetLoadWarnings);
  const skippedEntries = sliceList('skippedByRule', Object.entries(raw.skippedByRule ?? {}).sort(([a], [b]) => a.localeCompare(b)));

  return {
    unknownRailNets: rail.items, unknownSupplySpecs: supply.items, unknownCapRated: cap.items,
    ...(minV.total > 0 ? { unknownMinVoltage: minV.items } : {}),
    ...(raw.netlistUnavailable ? { netlistUnavailable: true } : {}),
    ...(skippedRules.total > 0 ? { skippedRules: skippedRules.items } : {}),
    ...(skippedEntries.total > 0 ? { skippedByRule: Object.fromEntries(skippedEntries.items) } : {}),
    ...(dsWarnings.total > 0 ? { datasheetLoadWarnings: dsWarnings.items } : {}),
    totals: { unknownRailNets: rail.total, unknownSupplySpecs: supply.total, unknownCapRated: cap.total, unknownMinVoltage: minV.total, skippedRules: skippedRules.total, skippedByRule: skippedEntries.total, datasheetLoadWarnings: dsWarnings.total },
    returned: { unknownRailNets: rail.returned, unknownSupplySpecs: supply.returned, unknownCapRated: cap.returned, unknownMinVoltage: minV.returned, skippedRules: skippedRules.returned, skippedByRule: skippedEntries.returned, datasheetLoadWarnings: dsWarnings.returned },
    truncated: truncationReasons.length > 0, truncationReasons,
  };
}

export interface DatasheetFact {
  partNumber: string; profileId: string; source: 'builtin_profile' | 'project_datasheet_json';
  trustLevel: DatasheetProfileTrustLevel; profileSha256?: string; approvalId?: string;
  section: string; sections: string[]; totalSectionCount: number; returnedSectionCount: number; sectionsTruncated: boolean;
  summary: string; summaryTruncated: boolean;
  lcscIds?: string[]; totalLcscIdCount?: number; returnedLcscIdCount?: number; lcscIdsTruncated?: boolean;
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  voltageConstraints?: DatasheetConstraintProfile['voltageConstraints'];
  pinRules?: Array<{ ruleCode: string; pinNameRegex: string; sectionRef: string; requirement: string; suggestion: string }>;
  totalPinRuleCount?: number; returnedPinRuleCount?: number; pinRulesTruncated?: boolean; truncated: boolean;
}

function requireAuthorizedProjectId(ctx: ToolExecutionContext, expectedProjectId?: string): string {
  const authorized = trimString(ctx.authorizedProjectId);
  if (!authorized) throw new Error('Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — authorizedProjectId is missing (fail-closed).');
  if (expectedProjectId !== undefined && expectedProjectId.trim() !== authorized) {
    throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — expectedProjectId "${expectedProjectId.trim()}" does not match authorized project "${authorized}".`);
  }
  return authorized;
}

function requireTrustedProjectPath(ctx: ToolExecutionContext): string {
  const authPathRaw = trimString(ctx.authorizedProjectPath);
  if (!authPathRaw) throw new Error('Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — authorizedProjectPath is missing (fail-closed).');
  try {
    return resolveTrustedProjectPath(resolveEprj3Target(authPathRaw, { allowedRoots: ctx.allowedRoots }).rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
  } catch (err) {
    throw new Error(`Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — invalid authorizedProjectPath (${err instanceof Error ? err.message : String(err)}).`);
  }
}

function requireTrustedProjectContext(ctx: ToolExecutionContext, expectedProjectId?: string) {
  const authorizedProjectId = requireAuthorizedProjectId(ctx, expectedProjectId);
  const authorizedRealPath = requireTrustedProjectPath(ctx);
  if (basename(authorizedRealPath) !== authorizedProjectId) {
    throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — authorizedProjectId "${authorizedProjectId}" does not match canonical authorizedProjectPath.`);
  }
  return { authorizedProjectId, authorizedRealPath };
}

function assertRecordProjectOwnership(
  recordProjectId: string, recordProjectPath: string,
  auth: { authorizedProjectId: string; authorizedRealPath?: string },
  ctx: ToolExecutionContext, label: string,
): string {
  if (recordProjectId !== auth.authorizedProjectId) {
    throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — ${label} belongs to project "${recordProjectId}", not authorized project "${auth.authorizedProjectId}".`);
  }
  let realPath: string;
  try { realPath = resolveTrustedProjectPath(recordProjectPath, { allowedRoots: ctx.allowedRoots }).realPath; }
  catch (err) { throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — ${label} project path failed path guard (${err instanceof Error ? err.message : String(err)}).`); }
  if (auth.authorizedRealPath && !sameCanonicalPath(realPath, auth.authorizedRealPath)) {
    throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — ${label} project path does not match authorized project path.`);
  }
  return realPath;
}

function assertAuthorizedScanAccess(
  scan: ScanRecord, ctx: ToolExecutionContext, expectedProjectId?: string, options?: { requireAuthorizedProjectPath?: boolean },
) {
  const authorizedProjectId = requireAuthorizedProjectId(ctx, expectedProjectId);
  const authReal = options?.requireAuthorizedProjectPath === true || trimString(ctx.authorizedProjectPath)
    ? requireTrustedProjectContext(ctx, expectedProjectId).authorizedRealPath
    : undefined;
  return {
    authorizedProjectId,
    trustedProjectDir: assertRecordProjectOwnership(scan.projectId, scan.projectPath, { authorizedProjectId, authorizedRealPath: authReal }, ctx, `scanId "${scan.scanId}"`),
  };
}

function getScanCheckedForAgent(scanId: string, ctx: ToolExecutionContext): ScanRecord {
  if (ctx.channel === 'mcp') return trustedScan(scanId, ctx);
  requireTrustedProjectContext(ctx);
  const scan = ctx.store.getScan(scanId);
  if (!scan) throw new Error(`Scan not found: ${scanId}`);
  if (ctx.channel === 'agent') assertAuthorizedScanAccess(scan, ctx, undefined, { requireAuthorizedProjectPath: true });
  return scan;
}

function collectProfileSections(profile: DatasheetConstraintProfile): string[] {
  const sections: string[] = [];
  const add = (s?: string) => { if (s) sections.push(s); };
  add(profile.voltageConstraints?.operatingRange?.source);
  add(profile.voltageConstraints?.discreteRails?.source);
  add(profile.voltageConstraints?.absoluteMaximum?.source);
  add(profile.epSectionRef);
  for (const pr of profile.pinRules ?? []) add(pr.sectionRef);
  add(profile.linearRegulator?.sectionRef);
  return Array.from(new Set(sections));
}

export interface ToolExecutionOutcome {
  ok: boolean; rejected: boolean; output: unknown;
  scanId?: string; planId?: string; errorCode?: string; durationMs?: number;
}
export interface McpToolDefinition { name: string; description: string; inputSchema: ToolJsonSchema; }

async function handleInspectProject(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolHandlerResult> {
  const expectedProjectId = typeof args.expectedProjectId === 'string' ? args.expectedProjectId.trim() : undefined;
  requireAuthorizedProjectId(ctx, expectedProjectId);
  const scanId = (args.scanId as string).trim();
  const scan = ctx.store.getScan(scanId);
  if (!scan) throw new Error(`Scan not found: ${scanId}`);
  const { trustedProjectDir } = assertAuthorizedScanAccess(scan, ctx, expectedProjectId);

  const maxComponents = Math.min(assertBoundedIntArg(args.maxComponents, 'maxComponents', 1) ?? MAX_INSPECT_COMPONENTS, MAX_INSPECT_COMPONENTS);
  const maxNets = Math.min(assertBoundedIntArg(args.maxNets, 'maxNets', 1) ?? MAX_INSPECT_NETS, MAX_INSPECT_NETS);
  const pinOffset = assertBoundedIntArg(args.pinOffset, 'pinOffset', 0) ?? 0;
  const pinLimit = Math.min(assertBoundedIntArg(args.pinLimit, 'pinLimit', 1) ?? MAX_INSPECT_PINS_PER_COMPONENT, MAX_INSPECT_PINS_PER_COMPONENT);
  const targetUid = trimString(args.componentUniqueId), targetDes = trimString(args.componentDesignator);
  const totalComponentCount = scan.snapshot.components.length, totalNetCount = scan.snapshot.nets.length;

  let selectedComponents: ProjectComponent[];
  const isSingle = Boolean(targetUid || targetDes);
  if (isSingle) {
    const matched = scan.snapshot.components.filter((c) => (!targetUid || c.uniqueId === targetUid) && (!targetDes || c.designator === targetDes));
    if (matched.length === 0) throw new Error(`Invalid argument: targeted component (uniqueId="${targetUid}", designator="${targetDes}") not found in scan "${scanId}".`);
    if (matched.length > 1 && !targetUid) throw new Error(`Invalid argument: ambiguous componentDesignator "${targetDes}" matched ${matched.length} components; specify componentUniqueId.`);
    const single = matched[0];
    if ((single.pins.length > 0 && pinOffset >= single.pins.length) || (single.pins.length === 0 && pinOffset > 0)) {
      throw new Error(`Invalid argument "pinOffset": offset ${pinOffset} is out of bounds for component "${single.designator}" (totalPinCount=${single.pins.length}).`);
    }
    selectedComponents = [single];
  } else {
    selectedComponents = scan.snapshot.components.slice(0, maxComponents);
    if (pinOffset > 0 && selectedComponents.every((c) => (c.pins.length > 0 ? pinOffset >= c.pins.length : pinOffset > 0))) {
      throw new Error(`Invalid argument "pinOffset": offset ${pinOffset} exceeds pin count of all selected components.`);
    }
  }

  let componentPinsTruncatedCount = 0;
  const components = selectedComponents.map((c) => {
    const totalPinCount = c.pins.length;
    const slicedPins = c.pins.slice(pinOffset, pinOffset + pinLimit);
    const returnedPinCount = slicedPins.length;
    const hasMorePins = pinOffset + returnedPinCount < totalPinCount;
    const pinsTruncated = pinOffset > 0 || hasMorePins;
    if (pinsTruncated) componentPinsTruncatedCount++;
    return {
      uniqueId: c.uniqueId, designator: c.designator, partNumber: c.partNumber, displayName: c.displayName,
      ...(c.lcscId ? { lcscId: c.lcscId } : {}), ...(c.footprint ? { footprint: c.footprint } : {}),
      ...(c.value ? { value: c.value } : {}), ...(c.supplyVoltage ? { supplyVoltage: c.supplyVoltage } : {}),
      ...(c.ratedVoltage ? { ratedVoltage: c.ratedVoltage } : {}),
      pinCount: totalPinCount, totalPinCount, pinOffset, pinLimit, returnedPinCount, hasMorePins,
      nextPinOffset: hasMorePins ? pinOffset + returnedPinCount : null, pinsTruncated,
      pins: slicedPins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
    };
  });

  let netConnectionsTruncatedCount = 0;
  const nets = isSingle ? [] : scan.snapshot.nets.slice(0, maxNets).map((n) => {
    const connectionsTruncated = n.pins.length > MAX_INSPECT_CONNECTIONS_PER_NET;
    if (connectionsTruncated) netConnectionsTruncatedCount++;
    return {
      name: n.name, pinCount: n.pins.length, connectionsTruncated,
      connections: n.pins.slice(0, MAX_INSPECT_CONNECTIONS_PER_NET).map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})`),
    };
  });

  const { coverage: rawCoverage } = runDeterministicAuditWithCoverage(scan.snapshot, {
    projectRootDir: trustedProjectDir, store: ctx.store, allowedRoots: ctx.allowedRoots,
  });
  const coverage = boundAuditCoverage(rawCoverage, MAX_INSPECT_COVERAGE_ITEMS);
  const componentsTruncated = !isSingle && totalComponentCount > components.length;
  const netsTruncated = !isSingle && totalNetCount > nets.length;
  const truncated = componentsTruncated || netsTruncated || componentPinsTruncatedCount > 0 || netConnectionsTruncatedCount > 0 || coverage.truncated;

  return {
    scanId,
    output: {
      scanId: scan.scanId, projectId: scan.projectId, sourceHash: scan.sourceHash,
      totalComponentCount, totalNetCount, returnedComponentCount: components.length, returnedNetCount: nets.length,
      ...(isSingle ? {
        pinPagination: {
          componentUniqueId: components[0].uniqueId, componentDesignator: components[0].designator,
          totalPinCount: components[0].totalPinCount, pinOffset: components[0].pinOffset, pinLimit: components[0].pinLimit,
          returnedPinCount: components[0].returnedPinCount, hasMorePins: components[0].hasMorePins, nextPinOffset: components[0].nextPinOffset,
        },
      } : {}),
      truncated,
      truncationDetails: {
        componentsTruncated, netsTruncated, componentPinsTruncatedCount, netConnectionsTruncatedCount,
        coverageTruncated: coverage.truncated, coverageTruncationReasons: coverage.truncationReasons,
      },
      pcbDrcState: scan.snapshot.pcbDrcState, schDrcPassed: scan.snapshot.schDrcPassed, coverage, components, nets,
    },
    auditSummary: {
      projectId: scan.projectId, totalComponentCount, totalNetCount,
      ...(isSingle ? { pinPaginationComponent: components[0].designator, pinOffset, pinLimit, returnedPinCount: components[0].returnedPinCount } : {}),
      truncated,
    },
  };
}

async function handleQueryDatasheet(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolHandlerResult> {
  const expectedProjectId = typeof args.expectedProjectId === 'string' ? args.expectedProjectId.trim() : undefined;
  requireAuthorizedProjectId(ctx, expectedProjectId);
  const rawPartNumber = trimString(args.partNumber), rawScanId = trimString(args.scanId);
  if (!rawPartNumber && !rawScanId) throw new Error('Invalid argument: provide at least one of "partNumber" or "scanId".');

  const maxFacts = Math.min(assertBoundedIntArg(args.maxFacts, 'maxFacts', 1) ?? MAX_DATASHEET_FACTS, MAX_DATASHEET_FACTS);
  const maxWarnings = Math.min(assertBoundedIntArg(args.maxWarnings, 'maxWarnings', 1) ?? MAX_DATASHEET_WARNINGS, MAX_DATASHEET_WARNINGS);

  let evaluatedProfiles: EvaluatedDatasheetProfile[] = [];
  const allWarnings: string[] = [];
  let scan: ScanRecord | null = null;
  let trustedProjectDir: string | undefined;
  let approvedProjectProfileCount = 0, unverifiedProjectProfileCount = 0, invalidProjectProfileCount = 0;

  if (rawScanId) {
    scan = ctx.store.getScan(rawScanId);
    if (!scan) throw new Error(`Scan not found: ${rawScanId}`);
    trustedProjectDir = assertAuthorizedScanAccess(scan, ctx, expectedProjectId).trustedProjectDir;
    const dsDir = join(trustedProjectDir, 'datasheets');
    if (existsSync(dsDir)) {
      if (!isSameOrInside(trustedProjectDir, dsDir)) throw new Error('Policy error [POLICY_VIOLATION]: datasheets directory escapes authorized project directory.');
      assertNoSymlinksRecursive(dsDir);
      const loaded = loadProjectDatasheetProfilesWithTrust({
        projectRootDir: trustedProjectDir, projectId: scan.projectId, store: ctx.store, allowedRoots: ctx.allowedRoots,
      });
      ({ evaluatedProfiles, approvedProjectProfileCount, unverifiedProjectProfileCount, invalidProjectProfileCount } = loaded);
      allWarnings.push(...loaded.warnings);
      for (const rej of loaded.rejectedProfiles) {
        ctx.store.appendAudit({
          event: 'DATASHEET_PROFILE_REJECTED', scanId: rawScanId, projectId: scan.projectId,
          fileName: rej.fileName, index: rej.index, ...(rej.profileId ? { profileId: rej.profileId } : {}),
          trustLevel: 'INVALID', reason: rej.reason,
        });
      }
      for (const ev of evaluatedProfiles) {
        if (ev.source !== 'project_datasheet_json') continue;
        ctx.store.appendAudit({
          event: ev.trustLevel === 'PROJECT_APPROVED' ? 'DATASHEET_PROFILE_TRUST_VERIFIED' : 'DATASHEET_PROFILE_UNVERIFIED',
          scanId: rawScanId, projectId: scan.projectId, profileId: ev.profile.profileId, profileSha256: ev.profileSha256,
          ...(ev.approvalId ? { approvalId: ev.approvalId } : {}), trustLevel: ev.trustLevel, reason: ev.trustReason,
          ...(ev.fileName ? { fileName: ev.fileName } : {}),
        });
      }
    } else {
      evaluatedProfiles = loadProjectDatasheetProfilesWithTrust({}).evaluatedProfiles;
    }
  } else {
    evaluatedProfiles = loadProjectDatasheetProfilesWithTrust({}).evaluatedProfiles;
  }

  const allProfiles = evaluatedProfiles.map((e) => e.profile);
  const evalByProfile = new Map(evaluatedProfiles.map((e) => [e.profile, e]));
  const targetComponents: ProjectComponent[] = rawPartNumber
    ? [{ uniqueId: 'query_pn', designator: 'QUERY', partNumber: rawPartNumber, displayName: rawPartNumber, pins: [] }]
    : (scan?.snapshot.components ?? []);
  const auditCoverage = scan
    ? runDeterministicAuditWithCoverage(scan.snapshot, { projectRootDir: trustedProjectDir, store: ctx.store, allowedRoots: ctx.allowedRoots }).coverage
    : undefined;

  const seenPartProfile = new Set<string>(), queryPartNumberSet = new Set<string>();
  const unmatchedPartNumberSet = new Set<string>(), unmatchedDesignatorSet = new Set<string>(), seenUnmatchedKeys = new Set<string>();
  const allUnmatchedRefs: Array<{ uniqueId: string; designator: string; partNumber?: string }> = [];
  const allUnknownRefs: Array<{ uniqueId: string; designator: string; partNumber?: string }> = [];
  const allPolicyBreakdown: ComponentDatasheetCoveragePolicy[] = [], allOptionalDisclosures: ComponentDatasheetCoveragePolicy[] = [];
  const allFacts: DatasheetFact[] = [];
  const cnt = {
    queried: 0, matched: 0, unmatched: 0, missingPn: 0, req: 0, reqMatched: 0, reqUnmatched: 0,
    opt: 0, optMatched: 0, optUnmatched: 0, na: 0, unknown: 0, unverifiedBlocking: 0,
  };

  const trackUnmatched = (uniqueId: string, designator: string, refKey: string, pn?: string) => {
    cnt.unmatched++;
    if (pn) unmatchedPartNumberSet.add(pn);
    unmatchedDesignatorSet.add(designator);
    if (!seenUnmatchedKeys.has(refKey)) {
      seenUnmatchedKeys.add(refKey);
      allUnmatchedRefs.push({ uniqueId, designator, ...(pn ? { partNumber: pn } : {}) });
    }
  };

  for (let i = 0; i < targetComponents.length; i++) {
    const comp = targetComponents[i];
    const pn = comp.partNumber.trim();
    const des = comp.designator?.trim() || comp.uniqueId || '(unknown)';
    const uid = comp.uniqueId?.trim() || `idx_${i}`;
    const refKey = `${uid}::${des}`;
    cnt.queried++;

    const matched = pn ? matchDatasheetProfile(comp, allProfiles) : undefined;
    const matchedEval = matched ? evalByProfile.get(matched) : undefined;
    const pe = classifyComponentDatasheetCoverage({
      comp, matchedProfile: matched, matchedProfileTrustLevel: matchedEval?.trustLevel,
      matchedProfileApprovalId: matchedEval?.approvalId, matchedProfileSha256: matchedEval?.profileSha256,
      matchedProfileTrustReason: matchedEval?.trustReason, auditCoverage, index: i,
    });
    allPolicyBreakdown.push(pe);

    const satisfied = pe.matched && !pe.blocking;
    if (pe.blocking && pe.trustLevel === 'PROJECT_UNVERIFIED') cnt.unverifiedBlocking++;
    if (pe.requirement === 'REQUIRED') { cnt.req++; if (satisfied) cnt.reqMatched++; else cnt.reqUnmatched++; }
    else if (pe.requirement === 'OPTIONAL') { cnt.opt++; if (satisfied) cnt.optMatched++; else { cnt.optUnmatched++; allOptionalDisclosures.push(pe); } }
    else if (pe.requirement === 'NOT_APPLICABLE') { cnt.na++; if (!satisfied) allOptionalDisclosures.push(pe); }
    else { cnt.unknown++; allUnknownRefs.push({ uniqueId: uid, designator: des, ...(pn ? { partNumber: pn } : {}) }); }

    if (!pn) { cnt.missingPn++; trackUnmatched(uid, des, refKey); continue; }
    queryPartNumberSet.add(pn);
    if (!matched) { trackUnmatched(uid, des, refKey, pn); continue; }
    if (pe.blocking) trackUnmatched(uid, des, refKey, pn); else cnt.matched++;

    const dedupKey = `${pn.toUpperCase()}::${matched.profileId}`;
    if (seenPartProfile.has(dedupKey)) continue;
    seenPartProfile.add(dedupKey);

    const sec = sliceBounded(collectProfileSections(matched), MAX_DATASHEET_FACT_SECTIONS);
    const boundedSummary = truncateTextBounded(matched.summary, MAX_DATASHEET_SUMMARY_CHARS);
    const lcsc = matched.lcscIds ? sliceBounded([...matched.lcscIds], MAX_DATASHEET_FACT_LCSC_IDS) : undefined;
    const rules = matched.pinRules
      ? sliceBounded(matched.pinRules.map(({ ruleCode, pinNameRegex, sectionRef, requirement, suggestion }) => ({
          ruleCode, pinNameRegex, sectionRef, requirement, suggestion,
        })), MAX_DATASHEET_FACT_PIN_RULES)
      : undefined;

    allFacts.push({
      partNumber: pn, profileId: matched.profileId,
      source: matchedEval?.source ?? 'builtin_profile', trustLevel: matchedEval?.trustLevel ?? 'PROJECT_UNVERIFIED',
      ...(matchedEval?.profileSha256 ? { profileSha256: matchedEval.profileSha256 } : {}),
      ...(matchedEval?.approvalId ? { approvalId: matchedEval.approvalId } : {}),
      section: sec.items[0] ?? `${matched.profileId} Summary`,
      sections: sec.items, totalSectionCount: sec.total, returnedSectionCount: sec.returned, sectionsTruncated: sec.truncated,
      summary: boundedSummary.text, summaryTruncated: boundedSummary.truncated,
      ...(lcsc ? { lcscIds: lcsc.items, totalLcscIdCount: lcsc.total, returnedLcscIdCount: lcsc.returned, lcscIdsTruncated: lcsc.truncated } : {}),
      ...(matched.epConnection ? { epConnection: matched.epConnection } : {}),
      ...(matched.voltageConstraints ? { voltageConstraints: matched.voltageConstraints } : {}),
      ...(rules ? { pinRules: rules.items, totalPinRuleCount: rules.total, returnedPinRuleCount: rules.returned, pinRulesTruncated: rules.truncated } : {}),
      truncated: sec.truncated || boundedSummary.truncated || Boolean(lcsc?.truncated) || Boolean(rules?.truncated),
    });
  }

  const qPn = sliceBounded(Array.from(queryPartNumberSet), MAX_DATASHEET_QUERY_PART_NUMBERS);
  const uPn = sliceBounded(Array.from(unmatchedPartNumberSet), MAX_DATASHEET_UNMATCHED_PART_NUMBERS);
  const uDes = sliceBounded(Array.from(unmatchedDesignatorSet), MAX_DATASHEET_UNMATCHED_DESIGNATORS);
  const uRef = sliceBounded(allUnmatchedRefs, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);
  const factsSlice = sliceBounded(allFacts, maxFacts);
  const warnSlice = sliceBounded(allWarnings, maxWarnings);

  let warningTextTruncatedCount = 0;
  const warnings = warnSlice.items.map((w) => { const r = truncateTextBounded(w, MAX_DATASHEET_WARNING_CHARS); if (r.truncated) warningTextTruncatedCount++; return r.text; });
  const nestedFactFieldsTruncatedCount = factsSlice.items.filter((f) => f.truncated).length;
  const truncated = qPn.truncated || uPn.truncated || uDes.truncated || uRef.truncated || factsSlice.truncated || warnSlice.truncated || warningTextTruncatedCount > 0 || nestedFactFieldsTruncatedCount > 0;
  const blockingUnmatchedCount = cnt.reqUnmatched + cnt.unknown;

  const sharedMetrics = {
    found: factsSlice.total > 0, policyVersion: DATASHEET_COVERAGE_POLICY_VERSION, trustModelVersion: DATASHEET_TRUST_MODEL_VERSION,
    approvedProjectProfileCount, unverifiedProjectProfileCount, invalidProjectProfileCount,
    unverifiedBlockingComponentCount: cnt.unverifiedBlocking, queriedComponentCount: cnt.queried,
    matchedComponentCount: cnt.matched, unmatchedComponentCount: cnt.unmatched,
    requiredComponentCount: cnt.req, requiredUnmatchedCount: cnt.reqUnmatched,
    optionalUnmatchedCount: cnt.optUnmatched, notApplicableComponentCount: cnt.na,
    unknownComponentCount: cnt.unknown, blockingUnmatchedCount, missingPartNumberComponentCount: cnt.missingPn,
    totalFactCount: factsSlice.total, returnedFactCount: factsSlice.returned,
    totalWarningCount: warnSlice.total, returnedWarningCount: warnSlice.returned, truncated,
  };

  return {
    ...(rawScanId ? { scanId: rawScanId } : {}),
    output: {
      ...sharedMetrics,
      requiredMatchedCount: cnt.reqMatched, optionalComponentCount: cnt.opt, optionalMatchedCount: cnt.optMatched,
      nonBlockingUnmatchedCount: cnt.optUnmatched + cnt.na,
      requiredCoverageRatio: cnt.req > 0 ? Number((cnt.reqMatched / cnt.req).toFixed(4)) : null,
      optionalCoverageRatio: cnt.opt > 0 ? Number((cnt.optMatched / cnt.opt).toFixed(4)) : null,
      unknownComponentRefs: allUnknownRefs.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS),
      optionalDisclosures: allOptionalDisclosures.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS),
      componentPolicyBreakdown: allPolicyBreakdown.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS),
      unmatchedPartNumbers: uPn.items, totalUnmatchedPartNumberCount: uPn.total, returnedUnmatchedPartNumberCount: uPn.returned, unmatchedPartNumbersTruncated: uPn.truncated,
      unmatchedDesignators: uDes.items, totalUnmatchedDesignatorCount: uDes.total, returnedUnmatchedDesignatorCount: uDes.returned, unmatchedDesignatorsTruncated: uDes.truncated,
      unmatchedComponentRefs: uRef.items, totalUnmatchedComponentRefCount: uRef.total, returnedUnmatchedComponentRefCount: uRef.returned, unmatchedComponentRefsTruncated: uRef.truncated,
      queryPartNumbers: qPn.items, totalQueryPartNumberCount: qPn.total, returnedQueryPartNumberCount: qPn.returned, queryPartNumbersTruncated: qPn.truncated,
      factsTruncated: factsSlice.truncated, warningsTruncated: warnSlice.truncated,
      warningTextTruncatedCount, nestedFactFieldsTruncatedCount, facts: factsSlice.items, warnings,
    },
    auditSummary: { ...sharedMetrics, queryCount: qPn.total },
  };
}

function makeTool(spec: {
  name: string; description: string; inputSchema: ToolJsonSchema;
  agentInputSchema?: ToolJsonSchema; mcpInputSchema?: ToolJsonSchema;
  permissions: readonly ToolPermission[]; exposure: ToolDescriptor['exposure'];
  executionSemantics?: ToolExecutionSemantics;
  executionHandler: ToolDescriptor['executionHandler'];
}): ToolDescriptor {
  return {
    name: spec.name,
    ...(spec.exposure !== 'mcp' ? { agentName: spec.name } : {}),
    ...(spec.exposure !== 'agent' ? { mcpName: `ohmwatch_${spec.name}` } : {}),
    description: spec.description,
    inputSchema: spec.inputSchema,
    ...(spec.agentInputSchema ? { agentInputSchema: spec.agentInputSchema } : {}),
    ...(spec.mcpInputSchema ? { mcpInputSchema: spec.mcpInputSchema } : {}),
    permissions: spec.permissions, exposure: spec.exposure, readonlyProject: true,
    executionSemantics: spec.executionSemantics ?? SAFE_READ_SEMANTICS,
    errorMapping: defaultToolErrorMapper, executionHandler: spec.executionHandler,
  };
}

function buildMcpToolset(
  scan: ScanRecord,
  ctx: ToolExecutionContext,
  opts?: { offlineOnly?: boolean },
) {
  let projectTrusted: DatasheetConstraintProfile[] = [];
  try {
    projectTrusted = loadProjectDatasheetProfilesWithTrust({
      projectRootDir: scan.projectPath,
      projectId: scan.projectId,
      store: ctx.store,
      allowedRoots: ctx.allowedRoots,
    }).trustedProfiles;
  } catch {
    projectTrusted = [];
  }
  const trustedProfiles: DatasheetConstraintProfile[] = [
    ...BUILTIN_DATASHEET_PROFILES,
    ...projectTrusted,
    ...getVerifiedDynamicProfiles(),
  ];
  const circuitContext = buildCircuitContext(scan.snapshot, trustedProfiles);
  const toolset = new HardwareAnalysisToolset({
    snapshot: scan.snapshot,
    circuitContext,
    trustedProfiles,
    maxToolCalls: 20,
    offlineOnly: opts?.offlineOnly ?? true,
  });
  return { trustedProfiles, circuitContext, toolset };
}

function getScanForMcp(scanId: string, ctx: ToolExecutionContext): ScanRecord {
  return trustedScan(scanId, ctx);

}

const PROJECT_PATH_PROP: ToolJsonSchemaProperty = { type: 'string', description: 'Path to a trusted .eprj3 directory or manifest file.' };

const BUILTIN_TOOL_DESCRIPTORS: readonly ToolDescriptor[] = [
  makeTool({
    name: 'doctor', exposure: 'mcp', permissions: ['read:eda_session'],
    description: 'Check Node, EasyEDA Pro and active sessions, isolated workspace, optional PDN and AI/MCP configuration.',
    inputSchema: schemaObj({}),
    executionHandler: async (_args, ctx) => {
      const output = await executeDoctor({ bin: ctx.resolveLcedaBinaryFn?.(), listSessionsFn: ctx.listSessionsFn });
      return { output, auditSummary: { activeSessionCount: output.sessionsKnown ? output.activeSessions.length : null } };
    },
  }),
  makeTool({
    name: 'scan', exposure: 'both', permissions: ['read:project', 'read:eda_session'],
    description: 'Run OhmWatch deterministic electrical safety, cross-datasheet pin/thermal constraints, Gerber/CAM, and JLCPCB DFM/DRC audit on a trusted .eprj3/.epro/.epro2 project or Gerber package (read-only) or active EasyEDA session (MCP only).',
    inputSchema: schemaObj({ projectPath: PROJECT_PATH_PROP }, ['projectPath']),
    agentInputSchema: schemaObj({ projectPath: PROJECT_PATH_PROP }, ['projectPath']),
    mcpInputSchema: schemaObj({
      projectPath: { type: 'string', description: 'Optional path to a trusted .eprj3, .epro, .epro2, or Gerber dir/file. Omit to scan active GUI session or standalone gerberPath.' },
      gerberPath: { type: 'string', description: 'Optional Gerber ZIP or directory to attach for GBR/SYNC stages, or standalone Gerber scan if projectPath is omitted.' },
      stages: { type: 'array', description: 'Optional review stages subset (SCH, PCB, GBR, SYNC).', minItems: 1, maxItems: 4, items: { type: 'string', enum: ['SCH', 'PCB', 'GBR', 'SYNC'] } },
      fabProfileId: { type: 'string', description: 'Defaults to "jlcpcb-fr4" with Gerber. Use "none" to disable process checks.' },
      presetName: { type: 'string', description: `Optional board-type policy preset (${ALL_BOARD_PRESETS.join(', ')}).`, enum: [...ALL_BOARD_PRESETS] },
      policyPath: { type: 'string', description: 'Optional explicit path to ohmwatch.policy.json.' },
      scanMode: { type: 'string', description: 'Scan mode: "quick" (offline deterministic, default) or "dynamic" (with unknown-IC lookup).', enum: ['quick', 'dynamic'] },
      offline: { type: 'boolean', description: 'Read project files locally with the offline parser in quick mode, without native ERC or PCB DRC.' },
      forceRescan: { type: 'boolean', description: 'Set true to bypass snapshot cache and recollect.' },
    }),
    executionSemantics: { retrySafety: 'IDEMPOTENCY_KEY_REQUIRED', businessSideEffect: 'writes_scan_record', auditSideEffect: 'appends_audit_log' },
    executionHandler: async (args, ctx) => {
      const projectPath = trimString(args.projectPath);
      const gerberPath = ctx.channel === 'mcp' ? trimString(args.gerberPath) : '';
      if (ctx.channel === 'agent') {
        if (!trimString(ctx.authorizedProjectId) || !trimString(ctx.authorizedProjectPath)) {
          throw new Error('Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — Agent scan requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).');
        }
        if (!projectPath) throw new Error('Policy error [POLICY_VIOLATION]: Agent scan requires an explicit non-empty projectPath; live-session fallback is forbidden on the Agent channel.');
      }
      const offline = ctx.channel === 'mcp' && args.offline === true;
      if (offline && !projectPath) throw new Error('offline requires projectPath');
      if (projectPath || gerberPath) {
        if (projectPath) assertAuthorizedScanTarget(projectPath, ctx);
        const targetPath = projectPath || gerberPath;
        const stages = ctx.channel === 'mcp' && Array.isArray(args.stages) ? (args.stages as ReviewStage[]) : undefined;
        const fabProfileId = ctx.channel === 'mcp' ? trimString(args.fabProfileId) || undefined : undefined;
        const presetRaw = ctx.channel === 'mcp' ? trimString(args.presetName) : '';
        const presetName = presetRaw && isBoardPresetName(presetRaw) ? presetRaw : undefined;
        const policyPath = ctx.channel === 'mcp' ? trimString(args.policyPath) || undefined : undefined;
        const scanModeRaw = ctx.channel === 'mcp' ? trimString(args.scanMode) : '';
        const scanMode = scanModeRaw === 'dynamic' || scanModeRaw === 'quick' ? scanModeRaw : undefined;
        const forceRescan = ctx.channel === 'mcp' ? args.forceRescan === true : undefined;

        const scan = await executeScan({
          projectPath: targetPath, offline,
          ...(projectPath && gerberPath ? { gerberPath } : {}),
          store: ctx.store,
          allowedRoots: ctx.allowedRoots,
          snapshotProvider: ctx.snapshotProvider,
          ...(stages ? { stages } : {}),
          ...(fabProfileId ? { fabProfileId } : {}),
          ...(presetName ? { presetName } : {}),
          ...(policyPath ? { policyPath } : {}),
          ...(scanMode ? { scanMode } : {}),
          ...(forceRescan ? { forceRescan } : {}),
        });
        const uncoveredIcs = findUncoveredActiveIcs(scan.snapshot, { projectRootDir: scan.projectPath });
        const output = ctx.channel === 'agent'
          ? { scanId: scan.scanId, projectId: scan.projectId, sourceHash: scan.sourceHash, findingCount: scan.findings.length, findings: scan.findings.map(({ findingId, ruleId, severity, title, autoFixable }) => ({ findingId, ruleId, severity, title, autoFixable })) }
          : (() => {
              const { trustedProfiles, circuitContext } = buildMcpToolset(scan, ctx);
              const packet = buildInvestigationPacket({
                snapshot: scan.snapshot,
                circuitContext,
                deterministicFindings: scan.findings,
                coverage: scan.coverage,
                uncoveredIcs,
                trustedProfiles,
                scanId: scan.scanId,
                projectPath: scan.projectPath,
              });
              return {
                scanId: scan.scanId,
                projectId: scan.projectId,
                sourceHash: scan.sourceHash,
                projectProof: scan.projectProof,
                boardDigest: scan.boardDigest,
                projectUuid: scan.snapshot.projectUuid,
                componentCount: scan.snapshot.components.length,
                netCount: scan.snapshot.nets.length,
                pcbDrcState: scan.snapshot.pcbDrcState,
                findingCount: scan.findings.length,
                findings: scan.findings,
                reviewStatus: scan.reviewStatus,
                fabProfileId: scan.fabProfileId,
                fabProfileSource: scan.fabProfileSource,
                stageSummaries: scan.stageSummaries,
                coverage: scan.coverage,
                missingOperatingConditions: scan.missingOperatingConditions ?? [],
                uncoveredIcs,
                investigationSummary: {
                  ...packet.summaryCounts,
                  nextToolHint: 'Call ohmwatch_investigation_brief(scanId) to obtain concrete board-level leads (feedback dividers, uncovered ICs, connection anomalies) and the guided audit prompt.',
                },
              };
            })();
        return { scanId: scan.scanId, output, auditSummary: { mode: projectPath ? 'eprj3' : 'gerber', findingCount: scan.findings.length } };
      }
      const alive = await (ctx.listSessionsFn ?? listSessions)(true);
      if (alive.length === 0) throw new Error('No active EasyEDA session found; pass projectPath for headless .eprj3 scan.');
      const snapshot = await (ctx.collectLiveSnapshotFn ?? collectProjectSnapshot)(alive[0].sessionId);
      const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot);
      return {
        output: { projectName: snapshot.projectName, componentCount: snapshot.components.length, netCount: snapshot.nets.length, pcbDrcState: snapshot.pcbDrcState, coverage, findingCount: findings.length, findings },
        auditSummary: { mode: 'live-session', findingCount: findings.length },
      };
    },
  }),
  makeTool({
    name: 'explain', exposure: 'both', permissions: ['read:state'],
    description: 'Retrieve structured evidence and remediation guidance for a specific findingId from a persisted scanId.',
    inputSchema: schemaObj({ scanId: { type: 'string', description: 'Scan identifier returned by scan.' }, findingId: { type: 'string', description: 'Finding identifier inside the scan.' } }, ['scanId', 'findingId']),
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim(), findingId = (args.findingId as string).trim();
      const scan = getScanCheckedForAgent(scanId, ctx);
      const finding = scan.findings.find((f) => f.findingId === findingId);
      if (!finding) throw new Error(`Finding not found: ${findingId} in scan ${scanId}`);
      return { scanId, output: ctx.channel === 'agent' ? finding : { scanId, finding }, auditSummary: { findingId, ruleId: finding.ruleId } };
    },
  }),
  makeTool({
    name: 'plan_fix', exposure: 'both', permissions: ['read:state', 'write:plan'],
    description: 'Deterministically generate a frozen FixPlan (assign_designator only; all electrical/PCB items are manualSuggestions) awaiting independent human approval.',
    inputSchema: schemaObj({ scanId: { type: 'string', description: 'Persisted scanId to plan from.' } }, ['scanId']),
    executionSemantics: { retrySafety: 'UNSAFE', businessSideEffect: 'writes_fix_plan', auditSideEffect: 'appends_audit_log' },
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim();
      if (ctx.channel === 'agent') {
        if (!verifyTrustedPlanFixCapability(ctx.trustedPlanFixCapability, ctx.authorizedProjectId, ctx.authorizedProjectPath)) {
          throw new Error('Policy error [POLICY_VIOLATION]: PLAN_FIX_CAPABILITY_REQUIRED — direct Agent invocation of plan_fix is forbidden without a PlanValidator-verified step_plan_fix capability.');
        }
        const scan = ctx.store.getScan(scanId);
        if (!scan) throw new Error(`Scan not found: ${scanId}`);
        assertAuthorizedScanAccess(scan, ctx);
      }
      const plan = await executePlanFix({ scanId, store: ctx.store });
      const output = ctx.channel === 'agent'
        ? { planId: plan.planId, planHash: plan.planHash, operationCount: plan.operations.length, operations: plan.operations, manualSuggestions: plan.manualSuggestions, nextStep: 'AWAITING_HUMAN_APPROVAL' }
        : plan;
      return { scanId, planId: plan.planId, output, auditSummary: { operationCount: plan.operations.length } };
    },
  }),
  makeTool({
    name: 'get_plan', exposure: 'both', permissions: ['read:state'],
    description: 'Inspect a frozen FixPlan and its current approval status (read-only).',
    inputSchema: schemaObj({ planId: { type: 'string', description: 'Plan identifier returned by plan_fix.' } }, ['planId']),
    executionHandler: async (args, ctx) => {
      const agentAuth = ctx.channel === 'agent' ? requireTrustedProjectContext(ctx) : undefined;
      const planId = (args.planId as string).trim();
      const plan = ctx.store.getPlan(planId);
      if (!plan) throw new Error(`Plan not found: ${planId}`);
      if (ctx.channel === 'mcp') {
        const baseline = trustedScan(plan.baselineScanId, ctx, plan.projectPath);
        if (baseline.projectId !== plan.projectId) throw new Error('Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED');
      }
      if (agentAuth) {
        const baselineScanId = trimString(plan.baselineScanId);
        if (!baselineScanId) throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — plan "${plan.planId}" is missing baselineScanId.`);
        const baselineScan = ctx.store.getScan(baselineScanId);
        if (!baselineScan) throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — baseline scan "${baselineScanId}" for plan "${plan.planId}" not found.`);
        assertAuthorizedScanAccess(baselineScan, ctx, undefined, { requireAuthorizedProjectPath: true });
        assertRecordProjectOwnership(plan.projectId, plan.projectPath, agentAuth, ctx, `plan "${plan.planId}"`);
      }
      const approval = ctx.store.getApproval(planId);
      const approvalDecision = approval?.decision ?? 'PENDING';
      const output = ctx.channel === 'agent'
        ? { plan, approvalDecision }
        : { plan, approvalStatus: approval ? { decision: approval.decision, expiresAt: approval.expiresAt, consumed: Boolean(approval.consumedAt) } : { decision: 'PENDING' } };
      return { planId: plan.planId, output, auditSummary: { approvalDecision } };
    },
  }),
  makeTool({
    name: 'verify', exposure: 'both', permissions: ['read:state'],
    description: 'Retrieve the independent verification result for a completed or incomplete runId.',
    inputSchema: schemaObj({ runId: { type: 'string', description: 'Run identifier returned by approved apply.' } }, ['runId']),
    executionHandler: async (args, ctx) => {
      const agentAuth = ctx.channel === 'agent' ? requireTrustedProjectContext(ctx) : undefined;
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      if (ctx.channel === 'mcp') {
        const plan = ctx.store.getPlan(run.planId);
        if (!plan || run.projectId !== plan.projectId) throw new Error('Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED');
        for (const id of new Set([plan.baselineScanId, run.verifyResult?.beforeScanId])) {
          if (id && trustedScan(id, ctx, plan.projectPath).projectId !== run.projectId) {
            throw new Error('Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED');
          }
        }
      }
      if (agentAuth) {
        if (run.projectId !== agentAuth.authorizedProjectId) {
          throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — run "${run.runId}" belongs to project "${run.projectId}", not authorized project "${agentAuth.authorizedProjectId}".`);
        }
        const planId = trimString(run.planId);
        const plan = planId ? ctx.store.getPlan(planId) : null;
        if (!plan) throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing plan "${planId}" for run "${run.runId}" could not be verified.`);
        assertRecordProjectOwnership(plan.projectId, plan.projectPath, agentAuth, ctx, `backing plan "${plan.planId}" for run "${run.runId}"`);
        const scanIds = new Set<string>([trimString(plan.baselineScanId), trimString(run.verifyResult?.beforeScanId)].filter(Boolean));
        if (scanIds.size === 0) throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — run "${run.runId}" has no verifiable baseline scanId.`);
        for (const sid of scanIds) {
          const backingScan = ctx.store.getScan(sid);
          if (!backingScan) throw new Error(`Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing scan "${sid}" for run "${run.runId}" not found.`);
          assertAuthorizedScanAccess(backingScan, ctx, undefined, { requireAuthorizedProjectPath: true });
        }
      }
      return { output: { runId: run.runId, state: run.state, verifyResult: run.verifyResult }, auditSummary: { runId: run.runId, state: run.state } };
    },
  }),
  makeTool({
    name: 'validate_findings', exposure: 'both', permissions: ['read:state', 'validate:findings'],
    description: 'Validate candidate AI findings (designators, pins, connected nets, datasheet refs) against a persisted scanId without triggering a rescan.',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId whose snapshot is used for evidence validation.' },
      findings: {
        type: 'array', description: 'Array of candidate finding objects (0..32) to validate against the persisted scan.',
        minItems: 0, maxItems: MAX_FINDINGS_PER_RESPONSE,
        items: {
          type: 'object',
          properties: {
            ruleId: { type: 'string' }, category: { type: 'string', enum: ['electrical', 'protocol', 'derating', 'dfm'] },
            severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }, title: { type: 'string' },
            designators: { type: 'array', minItems: 1, items: { type: 'string' } }, nets: { type: 'array', items: { type: 'string' } },
            evidence: { type: 'string' }, suggestion: { type: 'string' },
            document: {
              type: 'object',
              properties: { partNumber: { type: 'string' }, revision: { type: 'string' }, url: { type: 'string' }, section: { type: 'string' }, parameter: { type: 'string' } },
              required: ['partNumber', 'section'], additionalProperties: false,
            },
          },
          required: ['title', 'evidence', 'designators'], additionalProperties: false,
        },
      },
    }, ['scanId', 'findings']),
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim(), rawFindings = args.findings as unknown[];
      const scan = getScanCheckedForAgent(scanId, ctx);
      const { validFindings, invalidCount, unrelatedNetDroppedCount } = validateSemanticCandidates(rawFindings, scan.snapshot);
      const { uniqueFindings, duplicateDroppedCount } = deduplicateSemanticFindings(validFindings, scan.findings);
      const stats = { rawItemCount: rawFindings.length, validatedCount: uniqueFindings.length, hallucinationDroppedCount: invalidCount, unrelatedNetDroppedCount, duplicateDroppedCount };
      return { scanId, output: { scanId, ...stats, findings: uniqueFindings }, auditSummary: stats };
    },
  }),
  makeTool({
    name: 'inspect_project', exposure: 'agent', permissions: ['read:state'],
    description: 'Read a bounded component, net, and coverage summary from an already-persisted scanId belonging to the authorized project (no rescan, no arbitrary disk reads).',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId belonging to the authorized project.' },
      expectedProjectId: { type: 'string', description: 'Optional caller-asserted projectId; cross-checked against trusted authorizedProjectId.' },
      maxComponents: { type: 'number', description: `Optional maximum components to return (1..${MAX_INSPECT_COMPONENTS}).` },
      maxNets: { type: 'number', description: `Optional maximum nets to return (1..${MAX_INSPECT_NETS}).` },
      componentUniqueId: { type: 'string', description: 'Optional component uniqueId to paginate pins for a single component.' },
      componentDesignator: { type: 'string', description: 'Optional component designator to paginate pins for a single component.' },
      pinOffset: { type: 'number', description: 'Optional zero-based pin pagination offset (>= 0).' },
      pinLimit: { type: 'number', description: `Optional maximum pins per page (1..${MAX_INSPECT_PINS_PER_COMPONENT}; larger positive integers are clamped).` },
    }, ['scanId']),
    executionHandler: handleInspectProject,
  }),
  makeTool({
    name: 'query_datasheet', exposure: 'agent', permissions: ['read:state'],
    description: 'Query controlled built-in datasheet profiles and (when scanId is provided) safe project-local datasheets/*.json within the authorized project directory.',
    inputSchema: schemaObj({
      partNumber: { type: 'string', description: 'Optional component part number (MPN) to look up.' },
      scanId: { type: 'string', description: 'Optional persisted scanId belonging to the authorized project.' },
      expectedProjectId: { type: 'string', description: 'Optional caller-asserted projectId; cross-checked against trusted authorizedProjectId.' },
      maxFacts: { type: 'number', description: `Optional maximum datasheet facts to return (1..${MAX_DATASHEET_FACTS}).` },
      maxWarnings: { type: 'number', description: `Optional maximum warnings to return (1..${MAX_DATASHEET_WARNINGS}).` },
    }),
    executionHandler: handleQueryDatasheet,
  }),
  makeTool({
    name: 'design_brief', exposure: 'mcp', permissions: ['read:state'],
    description: 'Generate a deterministic pre-design hardware guardrail brief from OhmWatch verified datasheet profiles, board-type policy presets, and JLCPCB fabrication baselines (100% read-only, zero hallucinated specs).',
    inputSchema: schemaObj({
      chips: { type: 'array', description: 'Optional list of IC part numbers / families (e.g. ["STM32F103C8T6", "CH340C", "AMS1117-3.3"]).', minItems: 0, maxItems: 40, items: { type: 'string' } },
      preset: { type: 'string', description: `Optional board-type policy preset (${ALL_BOARD_PRESETS.join(', ')}).`, enum: [...ALL_BOARD_PRESETS] },
      interfaces: { type: 'array', description: 'Optional interface/domain tags (e.g. ["usb-c", "i2c", "power", "mcu", "can", "rs485"]).', minItems: 0, maxItems: 16, items: { type: 'string' } },
      layers: { type: 'number', description: 'Optional PCB copper layer count (2..32, default 2).' },
      format: { type: 'string', description: 'Output format: "json" (default) or "markdown".', enum: ['json', 'markdown'] },
    }),
    executionHandler: async (args) => {
      const chips = Array.isArray(args.chips) ? args.chips.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : [];
      const interfaces = Array.isArray(args.interfaces) ? args.interfaces.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : [];
      const presetRaw = trimString(args.preset);
      let preset: BoardPresetName | undefined;
      if (presetRaw) {
        if (!isBoardPresetName(presetRaw)) throw new Error(`Invalid argument "preset": unknown preset "${presetRaw}".`);
        preset = presetRaw;
      }
      const layersRaw = assertBoundedIntArg(args.layers, 'layers', 1);
      if (layersRaw !== undefined && (layersRaw < 2 || layersRaw > 32)) {
        throw new Error('Invalid argument "layers": must be an integer between 2 and 32.');
      }
      const brief = buildDesignBrief({ chips, preset, interfaces, layers: layersRaw });
      const format = trimString(args.format) === 'markdown' ? 'markdown' : 'json';
      return {
        output: format === 'markdown' ? { schemaVersion: brief.schemaVersion, markdown: renderDesignBriefMarkdown(brief), summary: { preset: brief.preset, matchedChipCount: brief.matchedChips.length, uncoveredChipCount: brief.uncoveredChips.length, guardrailCount: brief.guardrails.length } } : brief,
        auditSummary: { preset: brief.preset, matchedChipCount: brief.matchedChips.length, uncoveredChipCount: brief.uncoveredChips.length, guardrailCount: brief.guardrails.length },
      };
    },
  }),
  makeTool({
    name: 'report', exposure: 'mcp', permissions: ['read:state'],
    description: 'Retrieve a summary report for a persisted runId.',
    inputSchema: schemaObj({ runId: { type: 'string', description: 'Run identifier to summarize.' } }, ['runId']),
    executionHandler: async (args, ctx) => {
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      return { output: run, auditSummary: { runId: run.runId, state: run.state } };
    },
  }),
  makeTool({
    name: 'query_circuit', exposure: 'mcp', permissions: ['read:state'],
    description: 'Query persisted scan netlist, board overview, component pins/facts, power tree, local N-hop subcircuit, PCB geometry, Gerber CAM summary, device identity, minimal repro snapshot, or LCSC catalog (zero rescan).',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId returned by ohmwatch_scan.' },
      queryType: {
        type: 'string',
        description: 'Kind of read-only hardware query to execute.',
        enum: ['overview', 'component', 'net', 'power_tree', 'subcircuit', 'pcb_geometry', 'gerber', 'minimal_repro', 'device_identity', 'lcsc_lookup'],
      },
      designator: { type: 'string', description: 'Component designator (for component, subcircuit, pcb_geometry, device_identity).' },
      net: { type: 'string', description: 'Net name (for net, subcircuit, pcb_geometry).' },
      hops: { type: 'number', description: 'Hop count (1..2) for subcircuit query.' },
      designators: { type: 'array', description: 'List of designators for minimal_repro query.', maxItems: 24, items: { type: 'string' } },
      partNumber: { type: 'string', description: 'Part number for lcsc_lookup query.' },
      lcscId: { type: 'string', description: 'LCSC C-code for lcsc_lookup query.' },
      allowNetwork: { type: 'boolean', description: 'Allow live network lookup for lcsc_lookup (default false).' },
    }, ['scanId', 'queryType']),
    executionHandler: async (args, ctx) => {
      const scan = getScanForMcp(String(args.scanId), ctx);
      const queryType = String(args.queryType).trim();
      const { circuitContext, toolset } = buildMcpToolset(scan, ctx, {
        offlineOnly: queryType === 'lcsc_lookup' ? args.allowNetwork !== true : true,
      });

      const unwrap = (res: { ok: boolean; data?: unknown; error?: string }) => {
        if (!res.ok) throw new Error(res.error || `query_circuit(${queryType}) failed`);
        return res.data;
      };

      let output: unknown;
      switch (queryType) {
        case 'overview':
          output = {
            scanId: scan.scanId,
            projectId: scan.projectId,
            boardUnderstanding: buildDeterministicBoardUnderstanding(scan.snapshot, circuitContext),
            componentCount: scan.snapshot.components.length,
            netCount: scan.snapshot.nets.length,
            components: scan.snapshot.components.slice(0, 80).map((c) => ({
              designator: c.designator,
              partNumber: c.partNumber,
              ...(c.value ? { value: c.value } : {}),
              ...(c.footprint ? { footprint: c.footprint } : {}),
              pinCount: c.pins.length,
            })),
            componentsTruncated: scan.snapshot.components.length > 80,
            nets: scan.snapshot.nets.slice(0, 120).map((n) => ({ name: n.name, pinCount: n.pins.length })),
            netsTruncated: scan.snapshot.nets.length > 120,
          };
          break;
        case 'component': {
          const des = trimString(args.designator);
          if (!des) throw new Error('Invalid argument "designator": required for queryType="component".');
          const component = unwrap(await toolset.invoke('query_component', { designator: des }));
          const verifiedFacts = unwrap(await toolset.invoke('query_verified_facts', { designator: des }));
          output = { component, verifiedFacts };
          break;
        }
        case 'net': {
          const netName = trimString(args.net);
          if (!netName) throw new Error('Invalid argument "net": required for queryType="net".');
          output = unwrap(await toolset.invoke('query_pin_and_net', { net: netName }));
          break;
        }
        case 'power_tree':
          output = unwrap(await toolset.invoke('query_power_tree', {}));
          break;
        case 'subcircuit': {
          const des = trimString(args.designator);
          const netName = trimString(args.net);
          if (!des && !netName) throw new Error('Invalid argument: provide "designator" or "net" for queryType="subcircuit".');
          output = unwrap(await toolset.invoke('query_local_subcircuit', {
            ...(des ? { designator: des } : {}),
            ...(netName ? { net: netName } : {}),
            ...(typeof args.hops === 'number' ? { hops: args.hops } : {}),
          }));
          break;
        }
        case 'pcb_geometry':
          output = unwrap(await toolset.invoke('query_pcb_geometry', {
            ...(trimString(args.designator) ? { designator: trimString(args.designator) } : {}),
            ...(trimString(args.net) ? { net: trimString(args.net) } : {}),
          }));
          break;
        case 'gerber':
          output = unwrap(await toolset.invoke('query_gerber_manufacturing', {}));
          break;
        case 'minimal_repro': {
          const desList = Array.isArray(args.designators) ? args.designators : [];
          if (desList.length === 0) throw new Error('Invalid argument "designators": provide at least one designator for queryType="minimal_repro".');
          output = unwrap(await toolset.invoke('build_minimal_repro_circuit', { designators: desList }));
          break;
        }
        case 'device_identity': {
          const des = trimString(args.designator);
          if (!des) throw new Error('Invalid argument "designator": required for queryType="device_identity".');
          output = unwrap(await toolset.invoke('query_device_identity', { designator: des }));
          break;
        }
        case 'lcsc_lookup': {
          const pn = trimString(args.partNumber);
          const lcsc = trimString(args.lcscId);
          if (!pn && !lcsc) throw new Error('Invalid argument: provide "partNumber" or "lcscId" for queryType="lcsc_lookup".');
          output = unwrap(await toolset.invoke('lookup_lcsc_device', {
            ...(pn ? { partNumber: pn } : {}),
            ...(lcsc ? { lcscId: lcsc } : {}),
          }));
          break;
        }
        default:
          throw new Error(`Invalid argument "queryType": unsupported value "${queryType}".`);
      }
      return { scanId: scan.scanId, output, auditSummary: { queryType } };
    },
  }),
  makeTool({
    name: 'compute_math', exposure: 'mcp', permissions: ['read:state'],
    description: 'Run deterministic electrical engineering formulas (voltage divider, buck feedback Vout, LDO thermal Tj, MOSFET conduction loss, I2C pull-up bounds, LED series resistor, capacitor derating).',
    inputSchema: schemaObj({
      formula: {
        type: 'string',
        description: 'Formula identifier to compute.',
        enum: ['voltage_divider', 'buck_fb_vout', 'ldo_thermal', 'mosfet_conduction', 'i2c_pullup', 'led_resistor', 'cap_derating'],
      },
      vinV: { type: 'number', description: 'Input voltage (V).' },
      vrefV: { type: 'number', description: 'Feedback reference voltage (V) for buck_fb_vout.' },
      voutV: { type: 'number', description: 'Output voltage (V) for ldo_thermal.' },
      rTopOhms: { type: 'number', description: 'Top resistor value (Ohm).' },
      rBotOhms: { type: 'number', description: 'Bottom resistor value (Ohm).' },
      loadA: { type: 'number', description: 'Load current (A).' },
      ambientC: { type: 'number', description: 'Ambient temperature (°C, default 25).' },
      rThetaJaCPerW: { type: 'number', description: 'Thermal resistance RθJA (°C/W).' },
      rdsOnOhm: { type: 'number', description: 'MOSFET RDS(on) (Ohm).' },
      vddV: { type: 'number', description: 'I2C pull-up rail voltage (V, default 3.3).' },
      busCapPf: { type: 'number', description: 'I2C bus capacitance (pF, default 100).' },
      fastMode: { type: 'boolean', description: 'Use I2C 400kHz fast mode bounds when true.' },
      speedKhz: { type: 'number', description: 'I2C speed in kHz (0 < speed <= 1000), overrides fastMode.' },
      iolMa: { type: 'number', description: 'Guaranteed I2C sink current in mA at volMaxV.' },
      volMaxV: { type: 'number', description: 'Guaranteed I2C low voltage in V at iolMa.' },
      vccV: { type: 'number', description: 'LED drive voltage (V, default 5).' },
      vfV: { type: 'number', description: 'LED forward voltage (V, default 2.0).' },
      targetMa: { type: 'number', description: 'Target LED current (mA, default 10).' },
      ratedV: { type: 'number', description: 'Capacitor rated voltage (V) for cap_derating.' },
      appliedV: { type: 'number', description: 'Applied DC voltage across capacitor (V) for cap_derating.' },
      deratingFactor: { type: 'number', description: 'Required derating factor (default 1.5).' },
    }, ['formula']),
    executionHandler: async (args) => {
      const formula = String(args.formula).trim();
      const reqNum = (key: string): number => {
        const v = Number(args[key]);
        if (!Number.isFinite(v)) throw new Error(`Invalid argument "${key}": expected a finite number for ${formula}.`);
        return v;
      };
      let output: unknown;
      switch (formula) {
        case 'voltage_divider': {
          const vin = reqNum('vinV');
          const rTop = reqNum('rTopOhms');
          const rBot = reqNum('rBotOhms');
          if (!(rTop > 0 && rBot > 0)) throw new Error('Invalid argument: rTopOhms and rBotOhms must be positive.');
          output = {
            voutV: Number(((vin * rBot) / (rTop + rBot)).toFixed(4)),
            currentMa: Number(((vin / (rTop + rBot)) * 1000).toFixed(4)),
          };
          break;
        }
        case 'buck_fb_vout': {
          const vref = reqNum('vrefV');
          const rTop = reqNum('rTopOhms');
          const rBot = reqNum('rBotOhms');
          if (!(vref > 0 && rTop >= 0 && rBot > 0)) throw new Error('Invalid argument: vrefV > 0, rTopOhms >= 0, and rBotOhms > 0 required.');
          const vout = vref * (1 + rTop / rBot);
          output = {
            voutV: Number(vout.toFixed(4)),
            currentMa: Number(((vout / (rTop + rBot)) * 1000).toFixed(4)),
          };
          break;
        }
        case 'ldo_thermal': {
          const vin = reqNum('vinV');
          const vout = reqNum('voutV');
          const loadA = reqNum('loadA');
          const rThetaJa = reqNum('rThetaJaCPerW');
          const ambientC = typeof args.ambientC === 'number' && Number.isFinite(args.ambientC) ? args.ambientC : 25;
          const pdW = Math.max(0, (vin - vout) * loadA);
          output = { pdW: Number(pdW.toFixed(4)), tjC: Number((ambientC + pdW * rThetaJa).toFixed(2)), ambientC };
          break;
        }
        case 'mosfet_conduction': {
          const loadA = reqNum('loadA');
          const rdsOn = reqNum('rdsOnOhm');
          const ambientC = typeof args.ambientC === 'number' && Number.isFinite(args.ambientC) ? args.ambientC : 25;
          const rThetaJa = typeof args.rThetaJaCPerW === 'number' && Number.isFinite(args.rThetaJaCPerW) ? args.rThetaJaCPerW : 62;
          const pdW = loadA * loadA * rdsOn;
          output = { pdW: Number(pdW.toFixed(4)), tjC: Number((ambientC + pdW * rThetaJa).toFixed(2)), ambientC, rThetaJaCPerW: rThetaJa };
          break;
        }
        case 'i2c_pullup':
          output = computeI2cToolBounds(args);
          break;
        case 'led_resistor': {
          const vf = typeof args.vfV === 'number' ? args.vfV : 2.0;
          output = computeLedSeriesResistor({
            vDrive: typeof args.vccV === 'number' ? args.vccV : 5,
            vfMin: vf,
            vfMax: vf,
            targetCurrentMa: typeof args.targetMa === 'number' ? args.targetMa : 10,
          });
          break;
        }
        case 'cap_derating': {
          const ratedV = reqNum('ratedV');
          const appliedV = reqNum('appliedV');
          const requiredFactor = typeof args.deratingFactor === 'number' && Number.isFinite(args.deratingFactor) && args.deratingFactor > 0 ? args.deratingFactor : 1.5;
          if (!(ratedV > 0 && appliedV >= 0)) throw new Error('Invalid argument: ratedV > 0 and appliedV >= 0 required.');
          const recommendedMinRatedV = appliedV * requiredFactor;
          const actualRatio = appliedV > 0 ? Number((ratedV / appliedV).toFixed(3)) : null;
          output = {
            ratedV,
            appliedV,
            requiredFactor,
            actualRatio,
            recommendedMinRatedV: Number(recommendedMinRatedV.toFixed(3)),
            compliant: ratedV >= recommendedMinRatedV,
          };
          break;
        }
        default:
          throw new Error(`Invalid argument "formula": unsupported formula "${formula}".`);
      }
      return { output, auditSummary: { formula } };
    },
  }),
  makeTool({
    name: 'datasheet_gaps', exposure: 'mcp', permissions: ['read:state'],
    description: 'List active ICs from a persisted scanId that are not yet covered by built-in or project-approved datasheet profiles.',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId returned by ohmwatch_scan.' },
    }, ['scanId']),
    executionHandler: async (args, ctx) => {
      const scan = getScanForMcp(String(args.scanId), ctx);
      const gaps = findUncoveredActiveIcs(scan.snapshot, { projectRootDir: scan.projectPath });
      return {
        scanId: scan.scanId,
        output: {
          scanId: scan.scanId,
          projectId: scan.projectId,
          builtinChipCount: BUILTIN_DATASHEET_PROFILES.length,
          uncoveredCount: gaps.length,
          gaps,
        },
        auditSummary: { uncoveredCount: gaps.length },
      };
    },
  }),
  makeTool({
    name: 'validate_datasheet_draft', exposure: 'mcp', permissions: ['read:state'],
    description: 'Validate an AI-compiled DatasheetConstraintProfile JSON draft (with optional real-board pin dry-run against a persisted scanId and strict verbatim quote checks).',
    inputSchema: schemaObj({
      draftJson: { type: 'string', description: 'JSON string of a DatasheetConstraintProfile draft compiled from an official PDF datasheet.' },
      scanId: { type: 'string', description: 'Optional persisted scanId to dry-run pin rules against real board pins.' },
      pdfIndexId: { type: 'string', description: 'Trusted host PDF index ID. Supply documentSha256 on the draft or each pin rule, plus one-based page and exact sourceQuote per pin rule.' },
      strictQuotes: { type: 'boolean', description: 'Enforce sectionRef and verbatim sourceQuote presence on pinRules (default true).' },
    }, ['draftJson']),
    executionHandler: async (args, ctx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(args.draftJson));
      } catch (err) {
        throw new Error(`Invalid argument: draftJson is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
      }
      const scanId = trimString(args.scanId);
      const scan = scanId ? getScanForMcp(scanId, ctx) : undefined;
      const result = validateDatasheetDraft({
        rawProfile: parsed,
        snapshot: scan?.snapshot,
        strictQuotes: args.strictQuotes !== false,
        ...(args.pdfIndexId !== undefined && { pdfIndex: ctx.trustedPdfIndexes?.get(trimString(args.pdfIndexId)) ?? null }),
      });
      const profileId = result.profileId ?? '<profileId>';
      const projectHint = scan?.projectPath ?? '<project_path>';
      return {
        ...(scan ? { scanId: scan.scanId } : {}),
        output: {
          ...result,
          nextHumanStep: `Review the dry-run summary, save the JSON under <project>/datasheets/, and run interactively: node src/index.ts datasheet approve --project "${projectHint}" --profile "${profileId}" --document "<official.pdf>"`,
        },
        auditSummary: { ok: result.ok, errorCount: result.errors.length, profileId: result.profileId ?? null },
      };
    },
  }),
  makeTool({
    name: 'policy_tool', exposure: 'mcp', permissions: ['read:state'],
    description: 'List built-in board policy presets, propose an ohmwatch.policy.json from a persisted scanId (including unknownRailNets), or validate a policy JSON.',
    inputSchema: schemaObj({
      action: { type: 'string', description: 'Policy operation to run.', enum: ['presets', 'propose', 'validate'] },
      scanId: { type: 'string', description: 'Persisted scanId (required when action="propose").' },
      presetName: { type: 'string', description: `Optional preset override (${ALL_BOARD_PRESETS.join(', ')}).`, enum: [...ALL_BOARD_PRESETS] },
      policyJson: { type: 'string', description: 'JSON string of ohmwatch.policy.json (required when action="validate").' },
    }, ['action']),
    executionHandler: async (args, ctx) => {
      const action = String(args.action).trim();
      if (action === 'presets') {
        return { output: { presets: BUILTIN_BOARD_PRESETS }, auditSummary: { action } };
      }
      if (action === 'propose') {
        const scanId = trimString(args.scanId);
        if (!scanId) throw new Error('Invalid argument: scanId is required when action="propose".');
        const scan = getScanForMcp(scanId, ctx);
        const profile = profileBoardFromSnapshot(scan.snapshot);
        const presetRaw = trimString(args.presetName);
        const chosenPreset: BoardPresetName = presetRaw && isBoardPresetName(presetRaw) ? presetRaw : profile.recommendedPreset;
        const proposedPolicy = clonePresetPolicy(chosenPreset);
        const { coverage } = runDeterministicAuditWithCoverage(scan.snapshot);
        return {
          scanId: scan.scanId,
          output: {
            scanId: scan.scanId,
            suggestedPreset: profile.recommendedPreset,
            chosenPreset,
            profile,
            proposedPolicy,
            unknownRailNets: coverage.unknownRailNets,
            note: 'Read-only proposal. Save as ohmwatch.policy.json after user confirmation.',
          },
          auditSummary: { action, chosenPreset, unknownRailCount: coverage.unknownRailNets.length },
        };
      }
      if (action === 'validate') {
        const policyJson = trimString(args.policyJson);
        if (!policyJson) throw new Error('Invalid argument: policyJson is required when action="validate".');
        let parsed: unknown;
        try {
          parsed = JSON.parse(policyJson);
        } catch (err) {
          throw new Error(`Invalid argument: policyJson is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
        }
        const checked = validateBoardPolicy(parsed);
        return { output: checked, auditSummary: { action, ok: checked.ok, errorCount: checked.errors.length } };
      }
      throw new Error(`Invalid argument "action": unsupported value "${action}".`);
    },
  }),
  makeTool({
    name: 'verify_candidates', exposure: 'mcp', permissions: ['read:state', 'validate:findings'],
    description: 'Run the objective OhmWatch evidence & counter-evidence verifier (topology, PCB geometry, Gerber layers, datasheet spec limits, duplicate detection) on candidate findings proposed by an external AI.',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId returned by ohmwatch_scan.' },
      candidates: {
        type: 'array',
        description: `Candidate findings (0..${MAX_FINDINGS_PER_RESPONSE}) to verify objectively against the persisted snapshot.`,
        minItems: 0,
        maxItems: MAX_FINDINGS_PER_RESPONSE,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'evidence', 'designators'],
          properties: {
            id: { type: 'string' },
            ruleId: { type: 'string' },
            stage: { type: 'string', enum: ['SCH', 'PCB', 'GBR'] },
            category: { type: 'string', enum: ['electrical', 'protocol', 'derating', 'dfm', 'topology', 'power_integrity'] },
            severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
            title: { type: 'string' },
            designators: { type: 'array', minItems: 0, items: { type: 'string' } },
            pins: { type: 'array', items: { type: 'string' } },
            nets: { type: 'array', items: { type: 'string' } },
            pcbRegion: { type: 'string' },
            gerberLayers: { type: 'array', items: { type: 'string' } },
            claimedSpecValue: {
              type: 'object',
              additionalProperties: false,
              required: ['designator', 'parameter', 'valueV'],
              properties: {
                designator: { type: 'string' },
                parameter: { type: 'string', enum: ['abs_max_v', 'operating_v_max', 'operating_v_min'] },
                valueV: { type: 'number' },
              },
            },
            discoveryReason: { type: 'string' },
            triggerCondition: { type: 'string' },
            knownFacts: { type: 'array', items: { type: 'string' } },
            missingFacts: { type: 'array', items: { type: 'string' } },
            evidence: { type: 'string' },
            legalAlternatives: { type: 'array', items: { type: 'string' } },
            impact: { type: 'string' },
            recommendedVerification: { type: 'string' },
            objectiveCheckKind: {
              type: 'string',
              enum: ['inductive_flyback_absence', 'partial_power_backfeed', 'floating_critical_pin', 'pcb_geometry_recheck', 'gerber_manufacturing_recheck', 'custom_unverified'],
            },
          },
        },
      },
    }, ['scanId', 'candidates']),
    executionHandler: async (args, ctx) => {
      const scan = getScanForMcp(String(args.scanId), ctx);
      const rawCandidates = args.candidates as Array<Record<string, unknown>>;
      const { trustedProfiles, circuitContext } = buildMcpToolset(scan, ctx);
      const results: VerifiedAiFinding[] = [];
      const seenKeys = new Set<string>();
      const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);

      for (let i = 0; i < rawCandidates.length; i++) {
        const obj = rawCandidates[i]!;
        const stage = typeof obj.stage === 'string' && (obj.stage === 'SCH' || obj.stage === 'PCB' || obj.stage === 'GBR')
          ? (obj.stage as AiReviewStage)
          : undefined;
        const candidate: AiCandidateFinding = {
          id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `mcp_cand_${i + 1}`,
          ...(typeof obj.ruleId === 'string' && obj.ruleId.trim() ? { ruleId: obj.ruleId.trim() } : {}),
          ...(stage ? { stage } : {}),
          category: (typeof obj.category === 'string' ? obj.category : 'electrical') as AiCandidateFinding['category'],
          severity: (typeof obj.severity === 'string' ? obj.severity : 'medium') as AiCandidateFinding['severity'],
          title: String(obj.title ?? '').trim(),
          designators: strArr(obj.designators),
          ...(Array.isArray(obj.pins) ? { pins: strArr(obj.pins) } : {}),
          nets: strArr(obj.nets),
          ...(typeof obj.pcbRegion === 'string' && obj.pcbRegion.trim() ? { pcbRegion: obj.pcbRegion.trim() } : {}),
          ...(Array.isArray(obj.gerberLayers) ? { gerberLayers: strArr(obj.gerberLayers) } : {}),
          ...(obj.claimedSpecValue && typeof obj.claimedSpecValue === 'object'
            ? { claimedSpecValue: obj.claimedSpecValue as AiCandidateFinding['claimedSpecValue'] }
            : {}),
          discoveryReason: String(obj.discoveryReason ?? '').trim(),
          triggerCondition: String(obj.triggerCondition ?? '').trim(),
          knownFacts: strArr(obj.knownFacts),
          missingFacts: strArr(obj.missingFacts),
          evidence: String(obj.evidence ?? '').trim(),
          legalAlternatives: strArr(obj.legalAlternatives),
          impact: String(obj.impact ?? '').trim(),
          recommendedVerification: String(obj.recommendedVerification ?? '').trim(),
          optionalFixes: [],
          ...(typeof obj.objectiveCheckKind === 'string'
            ? { objectiveCheckKind: obj.objectiveCheckKind as AiCandidateFinding['objectiveCheckKind'] }
            : {}),
        };
        if (containsPromptInjection(`${candidate.title}\n${candidate.evidence}\n${candidate.discoveryReason}`)) {
          results.push({
            ...candidate,
            stage: stage ?? 'SCH',
            autoFixable: false,
            verificationStatus: 'REJECTED',
            verificationBasis: ['BLOCKED_PROMPT_INJECTION'],
            rejectionReasons: ['PROMPT_INJECTION_DETECTED'],
            sourceEngine: 'ai_independent_review',
            toolEvidenceUsed: [],
          });
          continue;
        }
        const verified = verifyAiCandidateFinding({
          candidate,
          snapshot: scan.snapshot,
          circuitContext,
          trustedProfiles,
          existingDeterministicFindings: scan.findings,
          stage,
        });
        const dedupeKey = `${verified.stage}|${verified.designators.slice().sort().join(',')}|${verified.nets.slice().sort().join(',')}|${verified.title.trim().toLowerCase()}`;
        if (verified.verificationStatus !== 'REJECTED' && seenKeys.has(dedupeKey)) {
          results.push({ ...verified, verificationStatus: 'REJECTED', rejectionReasons: ['DUPLICATE_AI_CANDIDATE'] });
        } else {
          if (verified.verificationStatus !== 'REJECTED') seenKeys.add(dedupeKey);
          results.push(verified);
        }
      }

      const byStatus = (s: VerifiedAiFinding['verificationStatus']) => results.filter((r) => r.verificationStatus === s);
      const verified = byStatus('VERIFIED');
      const supportedRisks = byStatus('SUPPORTED_RISK');
      const hypotheses = byStatus('HYPOTHESIS');
      const rejected = byStatus('REJECTED');
      const summary = {
        rawCount: results.length,
        verifiedCount: verified.length,
        supportedRiskCount: supportedRisks.length,
        hypothesisCount: hypotheses.length,
        rejectedCount: rejected.length,
      };
      return {
        scanId: scan.scanId,
        output: { scanId: scan.scanId, summary, verified, supportedRisks, hypotheses, rejected },
        auditSummary: summary,
      };
    },
  }),
  makeTool({
    name: 'locate', exposure: 'mcp', permissions: ['read:eda_session'],
    description: 'Select and zoom to a component designator inside an active EasyEDA Pro (嘉立创EDA专业版) editor session.',
    inputSchema: schemaObj({
      designator: { type: 'string', description: 'Component designator to locate (e.g. "U1", "C3").' },
      projectPath: { type: 'string', description: 'Optional project path to match the target EasyEDA session.' },
      scanId: { type: 'string', description: 'Optional persisted scanId to resolve projectPath from.' },
    }, ['designator']),
    executionHandler: async (args, ctx) => {
      const designator = String(args.designator).trim();
      const explicitPath = trimString(args.projectPath);
      const scanId = trimString(args.scanId);
      const resolvedPath = explicitPath || (scanId ? getScanForMcp(scanId, ctx).projectPath : undefined);
      const result = await (ctx.locateComponentFn ?? locateComponentInLceda)({
        projectPath: resolvedPath,
        designator,
      });
      return { ...(scanId ? { scanId } : {}), output: result, auditSummary: { designator, located: result.located } };
    },
  }),
  makeTool({
    name: 'investigation_brief', exposure: 'mcp', permissions: ['read:state'],
    description: 'Generate a unified board-level InvestigationPacket (feedback dividers, uncovered IC datasheet leads, connection anomalies, unknown rails, cross-review targets, recommended tool calls, and guided prompt) from a persisted scanId with zero rescan.',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Persisted scanId returned by ohmwatch_scan.' },
      format: { type: 'string', description: 'Output format: "both" (default), "json", or "markdown".', enum: ['both', 'json', 'markdown'] },
      lang: { type: 'string', description: 'Guided prompt language: "zh" (default) or "en".', enum: ['zh', 'en'] },
    }, ['scanId']),
    executionHandler: async (args, ctx) => {
      const scan = getScanForMcp(String(args.scanId), ctx);
      const { trustedProfiles, circuitContext } = buildMcpToolset(scan, ctx);
      const { coverage } = runDeterministicAuditWithCoverage(scan.snapshot, {
        projectRootDir: scan.projectPath,
        store: ctx.store,
        allowedRoots: ctx.allowedRoots,
        extraTrustedProfiles: trustedProfiles,
      });
      const packet = buildInvestigationPacket({
        snapshot: scan.snapshot,
        circuitContext,
        deterministicFindings: scan.findings,
        coverage,
        trustedProfiles,
        scanId: scan.scanId,
        projectPath: scan.projectPath,
      });
      const format = trimString(args.format) || 'both';
      const lang = trimString(args.lang) === 'en' ? 'en' : 'zh';
      const guidedPrompt = lang === 'en' ? packet.guidedPromptEn : packet.guidedPrompt;
      return {
        scanId: scan.scanId,
        output: format === 'markdown'
          ? { scanId: scan.scanId, summaryCounts: packet.summaryCounts, guidedPrompt }
          : format === 'json'
            ? { scanId: scan.scanId, packet: { ...packet, guidedPrompt: undefined, guidedPromptEn: undefined } }
            : { scanId: scan.scanId, packet, guidedPrompt },
        auditSummary: { ...packet.summaryCounts, format, lang },
      };
    },
  }),
  makeTool({
    name: 'export_visual', exposure: 'mcp', permissions: ['read:project', 'read:eda_session'],
    description: 'Export schematic page PNG images from an isolated read-only copy of a trusted project so multimodal AI clients can visually inspect the circuit.',
    inputSchema: schemaObj({
      projectPath: { type: 'string', description: 'Optional path to a trusted .eprj3, .epro, or .epro2 project.' },
      scanId: { type: 'string', description: 'Optional persisted scanId to resolve projectPath from.' },
      width: { type: 'number', description: 'Optional PNG width in pixels (800..3200, default 2000).' },
      maxPages: { type: 'number', description: 'Optional max schematic pages to export (1..12, default 6).' },
    }),
    executionHandler: async (args, ctx) => {
      const explicitPath = trimString(args.projectPath);
      const scanId = trimString(args.scanId);
      const targetPath = explicitPath || (scanId ? getScanForMcp(scanId, ctx).projectPath : '');
      if (!targetPath) throw new Error('Invalid argument: provide at least one of "projectPath" or "scanId".');
      if (isStandaloneGerberTarget(targetPath)) {
        throw new Error('Invalid argument: standalone Gerber packages have no schematic pages to export via ohmwatch_export_visual.');
      }
      assertAuthorizedScanTarget(targetPath, ctx);
      const result = await (ctx.exportVisualFn ?? exportProjectSchematicPngs)({
        projectPath: targetPath,
        ...(typeof args.width === 'number' ? { width: args.width } : {}),
        ...(typeof args.maxPages === 'number' ? { maxPages: args.maxPages } : {}),
        allowedRoots: ctx.allowedRoots,
      });
      return {
        ...(scanId ? { scanId } : {}),
        output: result,
        auditSummary: { exportedCount: result.exportedPngPaths.length },
      };
    },
  }),
];

function freezeDescriptor(d: ToolDescriptor): ToolDescriptor {
  return Object.freeze({
    name: d.name, ...(d.agentName !== undefined ? { agentName: d.agentName } : {}),
    ...(d.mcpName !== undefined ? { mcpName: d.mcpName } : {}), description: d.description,
    inputSchema: deepFreezePlain(d.inputSchema),
    ...(d.agentInputSchema ? { agentInputSchema: deepFreezePlain(d.agentInputSchema) } : {}),
    ...(d.mcpInputSchema ? { mcpInputSchema: deepFreezePlain(d.mcpInputSchema) } : {}),
    permissions: Object.freeze([...d.permissions]), exposure: d.exposure, readonlyProject: d.readonlyProject,
    ...(d.executionSemantics ? { executionSemantics: Object.freeze({ ...d.executionSemantics }) } : {}),
    executionHandler: d.executionHandler, errorMapping: d.errorMapping,
  });
}

export class UnifiedToolRegistry {
  private readonly descriptors: ToolDescriptor[] = [];
  private readonly byCanonicalName = new Map<string, ToolDescriptor>();
  private readonly byAgentName = new Map<string, ToolDescriptor>();
  private readonly byMcpName = new Map<string, ToolDescriptor>();
  private readonly ownerByAnyName = new Map<string, string>();
  private sealed = false;

  constructor(initial: readonly ToolDescriptor[] = []) { for (const d of initial) this.register(d); }
  seal(): void { this.sealed = true; }
  isSealed(): boolean { return this.sealed; }

  register(descriptor: ToolDescriptor): void {
    if (this.sealed) throw new Error(`Registry error [REGISTRY_SEALED]: cannot register tool "${descriptor.name}" on a sealed registry.`);
    assertDescriptorSafe(descriptor);
    const canonicalKey = descriptor.name.trim();
    const agentKey = (descriptor.agentName ?? descriptor.name).trim();
    const mcpKey = (descriptor.mcpName ?? `ohmwatch_${descriptor.name}`).trim();
    for (const [kind, map, key] of [['canonical', this.byCanonicalName, canonicalKey], ['agent', this.byAgentName, agentKey], ['mcp', this.byMcpName, mcpKey]] as const) {
      if (map.has(key)) throw new Error(`Registry error [DUPLICATE_TOOL_NAME]: ${kind} tool name "${key}" is already registered.`);
    }
    const candidateNames = new Set([canonicalKey, agentKey, mcpKey]);
    for (const c of candidateNames) {
      const owner = this.ownerByAnyName.get(c);
      if (owner) throw new Error(`Registry error [CROSS_ENTRYPOINT_CONFLICT]: name "${c}" conflicts with already registered tool "${owner}".`);
    }
    const frozen = freezeDescriptor(descriptor);
    this.descriptors.push(frozen);
    this.byCanonicalName.set(canonicalKey, frozen);
    this.byAgentName.set(agentKey, frozen);
    this.byMcpName.set(mcpKey, frozen);
    for (const c of candidateNames) this.ownerByAnyName.set(c, canonicalKey);
  }

  listDescriptors(): readonly ToolDescriptor[] { return Object.freeze([...this.descriptors]); }
  listForAgent(): readonly ToolDefinition[] {
    return Object.freeze(this.descriptors.filter((d) => d.exposure === 'agent' || d.exposure === 'both').map((d) => ({
      name: d.agentName ?? d.name, description: d.description, parameters: (d.agentInputSchema ?? d.inputSchema) as unknown as Record<string, unknown>,
    })));
  }
  listForMcp(): readonly McpToolDefinition[] {
    return Object.freeze(this.descriptors.filter((d) => d.exposure === 'mcp' || d.exposure === 'both').map((d) => ({
      name: d.mcpName ?? `ohmwatch_${d.name}`, description: d.description, inputSchema: d.mcpInputSchema ?? d.inputSchema,
    })));
  }
  getToolExecutionSemantics(toolName: string, channel: ToolChannel = 'agent'): Readonly<ToolExecutionSemantics> {
    return this.resolve(channel, toolName).descriptor?.executionSemantics ?? DEFAULT_UNAUDITED_EXECUTION_SEMANTICS;
  }
  getToolRetrySafety(toolName: string, channel: ToolChannel = 'agent'): ToolRetrySafety {
    return this.getToolExecutionSemantics(toolName, channel).retrySafety;
  }
  resolve(channel: ToolChannel, rawToolName: string): { descriptor?: ToolDescriptor; schema?: ToolJsonSchema } {
    const desc = channel === 'agent' ? this.byAgentName.get(rawToolName) ?? this.byMcpName.get(rawToolName) : this.byMcpName.get(rawToolName) ?? this.byAgentName.get(rawToolName);
    if (!desc) return {};
    if (channel === 'agent' && (desc.agentName ?? desc.name) !== rawToolName && desc.exposure !== 'mcp') return {};
    if (channel === 'mcp' && (desc.mcpName ?? `ohmwatch_${desc.name}`) !== rawToolName && desc.exposure !== 'agent') return {};
    return { descriptor: desc, schema: channel === 'agent' ? desc.agentInputSchema ?? desc.inputSchema : desc.mcpInputSchema ?? desc.inputSchema };
  }

  async dispatch(channel: ToolChannel, rawToolName: string, rawArgs: unknown, ctx: Omit<ToolExecutionContext, 'channel'>): Promise<ToolDispatchOutcome> {
    const t0 = Date.now();
    const { descriptor, schema } = this.resolve(channel, rawToolName);
    const decision = evaluateToolCallPolicy({
      channel, rawToolName, descriptor, schema, args: rawArgs,
      authContext: { authorizedProjectId: ctx.authorizedProjectId, authorizedProjectPath: ctx.authorizedProjectPath, trustedPlanFixCapability: ctx.trustedPlanFixCapability },
    });
    const failOutcome = (errObj: { code: NonNullable<ToolDispatchOutcome['error']>['code']; message: string; toolName: string }, rejected: boolean): ToolDispatchOutcome => {
      const durationMs = Date.now() - t0;
      const toolName = channel === 'mcp' && !descriptor ? 'unknown' : rawToolName;
      const error: NonNullable<ToolDispatchOutcome['error']> = channel === 'mcp' ? { ...toolFailure(errObj.code, undefined, errObj.message), toolName } : errObj;
      recordToolAudit(ctx.store, { channel, toolName, correlationId: error.correlationId, ok: false, rejected, durationMs, errorCode: errObj.code });
      return { ok: false, rejected, error, output: { error: error.message, errorCode: error.code }, durationMs };
    };
    if (!decision.allowed) {
      return failOutcome({ code: decision.code ?? 'POLICY_VIOLATION', message: decision.reason ?? 'Tool call rejected by policy.', toolName: rawToolName }, true);
    }
    try {
      const normalizedArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
      if (channel === 'mcp') {
        const path = trimString(normalizedArgs.projectPath);
        if (path) trustedProject(path, ctx);
        if (trimString(normalizedArgs.gerberPath)) trustedPath(String(normalizedArgs.gerberPath), ctx);
        if (trimString(normalizedArgs.policyPath)) trustedPath(String(normalizedArgs.policyPath), ctx);
        for (const key of ['scanId', 'baselineScanId']) {
          const id = trimString(normalizedArgs[key]);
          if (id) trustedScan(id, ctx, key === 'scanId' ? path : undefined);
        }
      }
      const res = await descriptor!.executionHandler(normalizedArgs, { ...ctx, channel });
      const durationMs = Date.now() - t0;
      recordToolAudit(ctx.store, { channel, toolName: rawToolName, ok: true, rejected: false, durationMs, scanId: res.scanId, planId: res.planId, summary: res.auditSummary });
      return { ok: true, rejected: false, output: res.output, scanId: res.scanId, planId: res.planId, durationMs };
    } catch (err) {
      const mapped = descriptor!.errorMapping(err, rawToolName);
      return failOutcome({ ...mapped, toolName: mapped.toolName ?? rawToolName }, mapped.code === 'POLICY_VIOLATION');
    }
  }
}

export const DEFAULT_TOOL_REGISTRY = new UnifiedToolRegistry(BUILTIN_TOOL_DESCRIPTORS);
DEFAULT_TOOL_REGISTRY.seal();
export const AGENT_TOOL_DEFINITIONS: readonly ToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForAgent();
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForMcp();

export async function dispatchWhitelistedTool(toolName: string, args: Record<string, unknown>, ctx: AgentToolContext): Promise<ToolExecutionOutcome> {
  const res = await DEFAULT_TOOL_REGISTRY.dispatch('agent', toolName, args, {
    store: ctx.store, allowedRoots: ctx.allowedRoots, authorizedProjectId: ctx.authorizedProjectId,
    authorizedProjectPath: ctx.authorizedProjectPath, trustedPlanFixCapability: ctx.trustedPlanFixCapability, snapshotProvider: ctx.snapshotProvider,
  });
  return { ok: res.ok, rejected: res.rejected, output: res.output, scanId: res.scanId, planId: res.planId, errorCode: res.error?.code, durationMs: res.durationMs };
}

export async function dispatchMcpTool(toolName: string, args: unknown, ctx: Omit<ToolExecutionContext, 'channel'>): Promise<ToolDispatchOutcome> {
  return DEFAULT_TOOL_REGISTRY.dispatch('mcp', toolName, args, ctx);
}
