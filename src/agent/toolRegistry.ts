// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runDeterministicAuditWithCoverage, type AuditCoverage } from '../analyzer/rules.ts';
import { executePlanFix } from '../application/planFix.ts';
import { executeScan } from '../application/scan.ts';
import { listSessions, resolveLcedaBinary } from '../cli/lceda.ts';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { collectProjectSnapshot, type ProjectComponent, type ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  BUILTIN_DATASHEET_PROFILES,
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
import { validateSemanticCandidates } from '../evidence/validator.ts';
import type { ToolDefinition } from '../llm/provider.ts';
import { WorkflowStore, type ScanRecord } from '../security/approval.ts';
import {
  assertNoSymlinksRecursive,
  isSameOrInside,
  resolveTrustedProjectPath,
} from '../security/pathGuard.ts';
import {
  assertDescriptorSafe,
  defaultToolErrorMapper,
  evaluateToolCallPolicy,
  recordToolAudit,
  verifyTrustedPlanFixCapability,
} from './policy.ts';
import type {
  ToolChannel,
  ToolDescriptor,
  ToolDispatchOutcome,
  ToolExecutionContext,
  ToolExecutionSemantics,
  ToolJsonSchema,
  ToolRetrySafety,
  TrustedPlanFixCapability,
} from './types.ts';

export interface AgentToolContext {
  store: WorkflowStore;
  allowedRoots?: string[];
  /** Trusted project authorization identity (never sourced from model arguments). */
  authorizedProjectId?: string;
  /** Trusted canonical project root path bound at runtime initialization. */
  authorizedProjectPath?: string;
  /** PlanValidator-minted capability required for Agent-channel `plan_fix` execution. */
  trustedPlanFixCapability?: TrustedPlanFixCapability;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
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
  retrySafety: 'UNSAFE',
  businessSideEffect: 'external_process',
  auditSideEffect: 'appends_audit_log',
});

/**
 * Only explicitly audited `SAFE` tools may be auto-retried by Recovery.
 * `UNSAFE`, `IDEMPOTENCY_KEY_REQUIRED`, and missing/unaudited metadata always return `false`.
 */
export function isToolSafeToAutoRetry(retrySafety?: ToolRetrySafety): boolean {
  return retrySafety === 'SAFE';
}

function sameCanonicalPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assertAuthorizedScanTarget(requestedProjectPath: string, ctx: ToolExecutionContext): void {
  const authPathRaw = typeof ctx.authorizedProjectPath === 'string' ? ctx.authorizedProjectPath.trim() : '';
  const authIdRaw = typeof ctx.authorizedProjectId === 'string' ? ctx.authorizedProjectId.trim() : '';
  if (!authPathRaw && !authIdRaw) {
    return;
  }

  const target = resolveEprj3Target(requestedProjectPath, { allowedRoots: ctx.allowedRoots });
  const targetReal = resolveTrustedProjectPath(target.rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
  const targetProjectId = basename(targetReal);

  if (authPathRaw) {
    const authResolved = resolveEprj3Target(authPathRaw, { allowedRoots: ctx.allowedRoots });
    const authReal = resolveTrustedProjectPath(authResolved.rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
    if (!sameCanonicalPath(targetReal, authReal)) {
      throw new Error(
        `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scan target "${requestedProjectPath}" does not match authorized project path.`,
      );
    }
  }

  if (authIdRaw && targetProjectId !== authIdRaw) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scan target project "${targetProjectId}" does not match authorized project "${authIdRaw}".`,
    );
  }
}

export interface BoundedAuditCoverage {
  unknownRailNets: string[];
  unknownSupplySpecs: string[];
  unknownCapRated: string[];
  unknownMinVoltage?: string[];
  netlistUnavailable?: boolean;
  skippedRules?: string[];
  skippedByRule?: Record<string, number>;
  datasheetLoadWarnings?: string[];
  totals: {
    unknownRailNets: number;
    unknownSupplySpecs: number;
    unknownCapRated: number;
    unknownMinVoltage: number;
    skippedRules: number;
    skippedByRule: number;
    datasheetLoadWarnings: number;
  };
  returned: {
    unknownRailNets: number;
    unknownSupplySpecs: number;
    unknownCapRated: number;
    unknownMinVoltage: number;
    skippedRules: number;
    skippedByRule: number;
    datasheetLoadWarnings: number;
  };
  truncated: boolean;
  truncationReasons: string[];
}

function boundAuditCoverage(raw: AuditCoverage, maxItems = MAX_INSPECT_COVERAGE_ITEMS): BoundedAuditCoverage {
  const truncationReasons: string[] = [];

  const sliceList = (name: string, list: readonly string[] | undefined): { items: string[]; total: number } => {
    const src = list ?? [];
    const items = src.slice(0, maxItems);
    if (src.length > items.length) {
      truncationReasons.push(`${name}: returned ${items.length} of ${src.length}`);
    }
    return { items, total: src.length };
  };

  const rail = sliceList('unknownRailNets', raw.unknownRailNets);
  const supply = sliceList('unknownSupplySpecs', raw.unknownSupplySpecs);
  const cap = sliceList('unknownCapRated', raw.unknownCapRated);
  const minV = sliceList('unknownMinVoltage', raw.unknownMinVoltage);
  const skippedRules = sliceList('skippedRules', raw.skippedRules);
  const dsWarnings = sliceList('datasheetLoadWarnings', raw.datasheetLoadWarnings);

  const skippedEntries = Object.entries(raw.skippedByRule ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const boundedSkippedEntries = skippedEntries.slice(0, maxItems);
  if (skippedEntries.length > boundedSkippedEntries.length) {
    truncationReasons.push(`skippedByRule: returned ${boundedSkippedEntries.length} of ${skippedEntries.length}`);
  }

  return {
    unknownRailNets: rail.items,
    unknownSupplySpecs: supply.items,
    unknownCapRated: cap.items,
    ...(minV.total > 0 ? { unknownMinVoltage: minV.items } : {}),
    ...(raw.netlistUnavailable ? { netlistUnavailable: true } : {}),
    ...(skippedRules.total > 0 ? { skippedRules: skippedRules.items } : {}),
    ...(skippedEntries.length > 0 ? { skippedByRule: Object.fromEntries(boundedSkippedEntries) } : {}),
    ...(dsWarnings.total > 0 ? { datasheetLoadWarnings: dsWarnings.items } : {}),
    totals: {
      unknownRailNets: rail.total,
      unknownSupplySpecs: supply.total,
      unknownCapRated: cap.total,
      unknownMinVoltage: minV.total,
      skippedRules: skippedRules.total,
      skippedByRule: skippedEntries.length,
      datasheetLoadWarnings: dsWarnings.total,
    },
    returned: {
      unknownRailNets: rail.items.length,
      unknownSupplySpecs: supply.items.length,
      unknownCapRated: cap.items.length,
      unknownMinVoltage: minV.items.length,
      skippedRules: skippedRules.items.length,
      skippedByRule: boundedSkippedEntries.length,
      datasheetLoadWarnings: dsWarnings.items.length,
    },
    truncated: truncationReasons.length > 0,
    truncationReasons,
  };
}

export interface DatasheetFact {
  partNumber: string;
  profileId: string;
  source: 'builtin_profile' | 'project_datasheet_json';
  trustLevel: DatasheetProfileTrustLevel;
  profileSha256?: string;
  approvalId?: string;
  section: string;
  sections: string[];
  totalSectionCount: number;
  returnedSectionCount: number;
  sectionsTruncated: boolean;
  summary: string;
  summaryTruncated: boolean;
  lcscIds?: string[];
  totalLcscIdCount?: number;
  returnedLcscIdCount?: number;
  lcscIdsTruncated?: boolean;
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  voltageConstraints?: DatasheetConstraintProfile['voltageConstraints'];
  pinRules?: Array<{
    ruleCode: string;
    pinNameRegex: string;
    sectionRef: string;
    requirement: string;
    suggestion: string;
  }>;
  totalPinRuleCount?: number;
  returnedPinRuleCount?: number;
  pinRulesTruncated?: boolean;
  truncated: boolean;
}

function truncateTextBounded(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const suffix = '...';
  const cut = Math.max(0, maxChars - suffix.length);
  return { text: text.slice(0, cut) + suffix, truncated: true };
}

function requireAuthorizedProjectId(ctx: ToolExecutionContext, expectedProjectId?: string): string {
  const authorized = typeof ctx.authorizedProjectId === 'string' ? ctx.authorizedProjectId.trim() : '';
  if (!authorized) {
    throw new Error(
      'Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — authorizedProjectId is missing (fail-closed).',
    );
  }
  if (expectedProjectId !== undefined && expectedProjectId.trim() !== authorized) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — expectedProjectId "${expectedProjectId.trim()}" does not match authorized project "${authorized}".`,
    );
  }
  return authorized;
}

function requireTrustedProjectPath(ctx: ToolExecutionContext): string {
  const authPathRaw = typeof ctx.authorizedProjectPath === 'string' ? ctx.authorizedProjectPath.trim() : '';
  if (!authPathRaw) {
    throw new Error(
      'Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — authorizedProjectPath is missing (fail-closed).',
    );
  }
  try {
    const authResolved = resolveEprj3Target(authPathRaw, { allowedRoots: ctx.allowedRoots });
    return resolveTrustedProjectPath(authResolved.rootDir, { allowedRoots: ctx.allowedRoots }).realPath;
  } catch (err) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — invalid authorizedProjectPath (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

function requireTrustedProjectContext(
  ctx: ToolExecutionContext,
  expectedProjectId?: string,
): { authorizedProjectId: string; authorizedRealPath: string } {
  const authorizedProjectId = requireAuthorizedProjectId(ctx, expectedProjectId);
  const authorizedRealPath = requireTrustedProjectPath(ctx);
  if (basename(authorizedRealPath) !== authorizedProjectId) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — authorizedProjectId "${authorizedProjectId}" does not match canonical authorizedProjectPath.`,
    );
  }
  return { authorizedProjectId, authorizedRealPath };
}

function assertAuthorizedScanAccess(
  scan: ScanRecord,
  ctx: ToolExecutionContext,
  expectedProjectId?: string,
  options?: { requireAuthorizedProjectPath?: boolean },
): { authorizedProjectId: string; trustedProjectDir: string } {
  const authorizedProjectId = requireAuthorizedProjectId(ctx, expectedProjectId);
  const requireAuthPath = options?.requireAuthorizedProjectPath === true;
  const authPathRaw = typeof ctx.authorizedProjectPath === 'string' ? ctx.authorizedProjectPath.trim() : '';

  let authReal: string | undefined;
  if (requireAuthPath || authPathRaw) {
    authReal = requireTrustedProjectPath(ctx);
    if (basename(authReal) !== authorizedProjectId) {
      throw new Error(
        `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — authorizedProjectId "${authorizedProjectId}" does not match canonical authorizedProjectPath.`,
      );
    }
  }

  if (scan.projectId !== authorizedProjectId) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scanId "${scan.scanId}" belongs to project "${scan.projectId}", not authorized project "${authorizedProjectId}".`,
    );
  }

  let realPath: string;
  try {
    realPath = resolveTrustedProjectPath(scan.projectPath, { allowedRoots: ctx.allowedRoots }).realPath;
  } catch (err) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scanId "${scan.scanId}" project path failed path guard (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  if (authReal && !sameCanonicalPath(realPath, authReal)) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — scanId "${scan.scanId}" project path does not match authorized project path.`,
    );
  }
  return { authorizedProjectId, trustedProjectDir: realPath };
}

function collectProfileSections(profile: DatasheetConstraintProfile): string[] {
  const sections: string[] = [];
  if (profile.voltageConstraints?.operatingRange?.source) {
    sections.push(profile.voltageConstraints.operatingRange.source);
  }
  if (profile.voltageConstraints?.discreteRails?.source) {
    sections.push(profile.voltageConstraints.discreteRails.source);
  }
  if (profile.voltageConstraints?.absoluteMaximum?.source) {
    sections.push(profile.voltageConstraints.absoluteMaximum.source);
  }
  if (profile.epSectionRef) {
    sections.push(profile.epSectionRef);
  }
  for (const pr of profile.pinRules ?? []) {
    if (pr.sectionRef) sections.push(pr.sectionRef);
  }
  if (profile.linearRegulator?.sectionRef) {
    sections.push(profile.linearRegulator.sectionRef);
  }
  return Array.from(new Set(sections));
}

export interface ToolExecutionOutcome {
  ok: boolean;
  rejected: boolean;
  output: unknown;
  scanId?: string;
  planId?: string;
  errorCode?: string;
  durationMs?: number;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
}

const BUILTIN_TOOL_DESCRIPTORS: readonly ToolDescriptor[] = [
  {
    name: 'doctor',
    mcpName: 'ohmwatch_doctor',
    description: 'Check EasyEDA Pro (嘉立创EDA专业版) CLI binary path and list active editor sessions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissions: ['read:eda_session'],
    exposure: 'mcp',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (_args, ctx) => {
      const resolveBin = ctx.resolveLcedaBinaryFn ?? resolveLcedaBinary;
      const listSess = ctx.listSessionsFn ?? listSessions;
      const bin = resolveBin();
      const sessions = await listSess(true);
      return {
        output: { bin, activeSessions: sessions },
        auditSummary: { activeSessionCount: sessions.length },
      };
    },
  },
  {
    name: 'scan',
    agentName: 'scan',
    mcpName: 'ohmwatch_scan',
    description:
      'Run OhmWatch deterministic electrical safety, cross-datasheet pin/thermal constraints, and JLCPCB DFM/DRC audit on a trusted .eprj3 project directory (read-only) or active EasyEDA session (MCP only).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Path to a trusted .eprj3 directory or manifest file.',
        },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    agentInputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Path to a trusted .eprj3 directory or manifest file.',
        },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    mcpInputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Optional path to a trusted .eprj3 directory or manifest file. Omit to scan active GUI session.',
        },
      },
      additionalProperties: false,
    },
    permissions: ['read:project', 'read:eda_session'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'IDEMPOTENCY_KEY_REQUIRED',
      businessSideEffect: 'writes_scan_record',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';

      // P1-1 Defense-in-depth: Agent channel MUST have trusted project identity/path and non-empty projectPath;
      // Agent may NEVER fall back to the live-session branch.
      if (ctx.channel === 'agent') {
        const authId = typeof ctx.authorizedProjectId === 'string' ? ctx.authorizedProjectId.trim() : '';
        const authPath = typeof ctx.authorizedProjectPath === 'string' ? ctx.authorizedProjectPath.trim() : '';
        if (!authId || !authPath) {
          throw new Error(
            'Policy error [POLICY_VIOLATION]: AUTHORIZATION_REQUIRED — Agent scan requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).',
          );
        }
        if (!projectPath) {
          throw new Error(
            'Policy error [POLICY_VIOLATION]: Agent scan requires an explicit non-empty projectPath; live-session fallback is forbidden on the Agent channel.',
          );
        }
      }

      if (projectPath) {
        // P1-4: Bind scan to the runtime-authorized project path/id BEFORE executing scan or persisting ScanRecord
        assertAuthorizedScanTarget(projectPath, ctx);

        const scan = await executeScan({
          projectPath,
          store: ctx.store,
          allowedRoots: ctx.allowedRoots,
          snapshotProvider: ctx.snapshotProvider,
        });

        if (ctx.channel === 'agent') {
          return {
            scanId: scan.scanId,
            output: {
              scanId: scan.scanId,
              projectId: scan.projectId,
              sourceHash: scan.sourceHash,
              findingCount: scan.findings.length,
              findings: scan.findings.map((f) => ({
                findingId: f.findingId,
                ruleId: f.ruleId,
                severity: f.severity,
                title: f.title,
                autoFixable: f.autoFixable,
              })),
            },
            auditSummary: { mode: 'eprj3', findingCount: scan.findings.length },
          };
        }

        return {
          scanId: scan.scanId,
          output: {
            scanId: scan.scanId,
            projectId: scan.projectId,
            sourceHash: scan.sourceHash,
            componentCount: scan.snapshot.components.length,
            netCount: scan.snapshot.nets.length,
            pcbDrcState: scan.snapshot.pcbDrcState,
            findingCount: scan.findings.length,
            findings: scan.findings,
          },
          auditSummary: { mode: 'eprj3', findingCount: scan.findings.length },
        };
      }

      // Live-session branch (MCP only — Agent schema requires projectPath)
      const listSess = ctx.listSessionsFn ?? listSessions;
      const collectLive = ctx.collectLiveSnapshotFn ?? collectProjectSnapshot;
      const alive = await listSess(true);
      if (alive.length === 0) {
        throw new Error('No active EasyEDA session found; pass projectPath for headless .eprj3 scan.');
      }
      const snapshot = await collectLive(alive[0].sessionId);
      const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot);
      return {
        output: {
          projectName: snapshot.projectName,
          componentCount: snapshot.components.length,
          netCount: snapshot.nets.length,
          pcbDrcState: snapshot.pcbDrcState,
          coverage,
          findingCount: findings.length,
          findings,
        },
        auditSummary: { mode: 'live-session', findingCount: findings.length },
      };
    },
  },
  {
    name: 'explain',
    agentName: 'explain',
    mcpName: 'ohmwatch_explain',
    description: 'Retrieve structured evidence and remediation guidance for a specific findingId from a persisted scanId.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Scan identifier returned by scan.' },
        findingId: { type: 'string', description: 'Finding identifier inside the scan.' },
      },
      required: ['scanId', 'findingId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      if (ctx.channel === 'agent') {
        requireTrustedProjectContext(ctx);
      }
      const scanId = (args.scanId as string).trim();
      const findingId = (args.findingId as string).trim();
      const scan = ctx.store.getScan(scanId);
      if (!scan) throw new Error(`Scan not found: ${scanId}`);
      if (ctx.channel === 'agent') {
        assertAuthorizedScanAccess(scan, ctx, undefined, { requireAuthorizedProjectPath: true });
      }
      const finding = scan.findings.find((f) => f.findingId === findingId);
      if (!finding) throw new Error(`Finding not found: ${findingId} in scan ${scanId}`);
      return {
        scanId,
        output: ctx.channel === 'agent' ? finding : { scanId, finding },
        auditSummary: { findingId, ruleId: finding.ruleId },
      };
    },
  },
  {
    name: 'plan_fix',
    agentName: 'plan_fix',
    mcpName: 'ohmwatch_plan_fix',
    description:
      'Deterministically generate a frozen FixPlan (assign_designator only; all electrical/PCB items are manualSuggestions) awaiting independent human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Persisted scanId to plan from.' },
      },
      required: ['scanId'],
      additionalProperties: false,
    },
    permissions: ['read:state', 'write:plan'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'UNSAFE',
      businessSideEffect: 'writes_fix_plan',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim();
      if (ctx.channel === 'agent') {
        if (
          !verifyTrustedPlanFixCapability(
            ctx.trustedPlanFixCapability,
            ctx.authorizedProjectId,
            ctx.authorizedProjectPath,
          )
        ) {
          throw new Error(
            'Policy error [POLICY_VIOLATION]: PLAN_FIX_CAPABILITY_REQUIRED — direct Agent invocation of plan_fix is forbidden without a PlanValidator-verified step_plan_fix capability.',
          );
        }
        const scan = ctx.store.getScan(scanId);
        if (!scan) throw new Error(`Scan not found: ${scanId}`);
        assertAuthorizedScanAccess(scan, ctx);
      }
      const plan = await executePlanFix({ scanId, store: ctx.store });
      if (ctx.channel === 'agent') {
        return {
          scanId,
          planId: plan.planId,
          output: {
            planId: plan.planId,
            planHash: plan.planHash,
            operationCount: plan.operations.length,
            operations: plan.operations,
            manualSuggestions: plan.manualSuggestions,
            nextStep: 'AWAITING_HUMAN_APPROVAL',
          },
          auditSummary: { operationCount: plan.operations.length },
        };
      }
      return {
        scanId,
        planId: plan.planId,
        output: plan,
        auditSummary: { operationCount: plan.operations.length },
      };
    },
  },
  {
    name: 'get_plan',
    agentName: 'get_plan',
    mcpName: 'ohmwatch_get_plan',
    description: 'Inspect a frozen FixPlan and its current approval status (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan identifier returned by plan_fix.' },
      },
      required: ['planId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const agentAuth = ctx.channel === 'agent' ? requireTrustedProjectContext(ctx) : undefined;
      const planId = (args.planId as string).trim();
      const plan = ctx.store.getPlan(planId);
      if (!plan) throw new Error(`Plan not found: ${planId}`);

      if (agentAuth) {
        const baselineScanId = typeof plan.baselineScanId === 'string' ? plan.baselineScanId.trim() : '';
        if (!baselineScanId) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — plan "${plan.planId}" is missing baselineScanId.`,
          );
        }
        const baselineScan = ctx.store.getScan(baselineScanId);
        if (!baselineScan) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — baseline scan "${baselineScanId}" for plan "${plan.planId}" not found.`,
          );
        }
        assertAuthorizedScanAccess(baselineScan, ctx, undefined, { requireAuthorizedProjectPath: true });

        if (plan.projectId !== agentAuth.authorizedProjectId) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — plan "${plan.planId}" belongs to project "${plan.projectId}", not authorized project "${agentAuth.authorizedProjectId}".`,
          );
        }
        let planRealPath: string;
        try {
          planRealPath = resolveTrustedProjectPath(plan.projectPath, { allowedRoots: ctx.allowedRoots }).realPath;
        } catch (err) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — plan "${plan.planId}" project path failed path guard (${err instanceof Error ? err.message : String(err)}).`,
          );
        }
        if (!sameCanonicalPath(planRealPath, agentAuth.authorizedRealPath)) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — plan "${plan.planId}" project path does not match authorized project path.`,
          );
        }
      }

      const approval = ctx.store.getApproval(planId);
      if (ctx.channel === 'agent') {
        return {
          planId: plan.planId,
          output: { plan, approvalDecision: approval?.decision ?? 'PENDING' },
          auditSummary: { approvalDecision: approval?.decision ?? 'PENDING' },
        };
      }
      return {
        planId: plan.planId,
        output: {
          plan,
          approvalStatus: approval
            ? {
                decision: approval.decision,
                expiresAt: approval.expiresAt,
                consumed: Boolean(approval.consumedAt),
              }
            : { decision: 'PENDING' },
        },
        auditSummary: { approvalDecision: approval?.decision ?? 'PENDING' },
      };
    },
  },
  {
    name: 'verify',
    agentName: 'verify',
    mcpName: 'ohmwatch_verify',
    description: 'Retrieve the independent verification result for a completed or incomplete runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier returned by approved apply.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const agentAuth = ctx.channel === 'agent' ? requireTrustedProjectContext(ctx) : undefined;
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);

      if (agentAuth) {
        if (run.projectId !== agentAuth.authorizedProjectId) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — run "${run.runId}" belongs to project "${run.projectId}", not authorized project "${agentAuth.authorizedProjectId}".`,
          );
        }

        const planId = typeof run.planId === 'string' ? run.planId.trim() : '';
        const plan = planId ? ctx.store.getPlan(planId) : null;
        if (!plan) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing plan "${planId}" for run "${run.runId}" could not be verified.`,
          );
        }
        if (plan.projectId !== agentAuth.authorizedProjectId) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing plan "${plan.planId}" for run "${run.runId}" belongs to project "${plan.projectId}", not authorized project "${agentAuth.authorizedProjectId}".`,
          );
        }
        let planRealPath: string;
        try {
          planRealPath = resolveTrustedProjectPath(plan.projectPath, { allowedRoots: ctx.allowedRoots }).realPath;
        } catch (err) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing plan "${plan.planId}" project path failed path guard (${err instanceof Error ? err.message : String(err)}).`,
          );
        }
        if (!sameCanonicalPath(planRealPath, agentAuth.authorizedRealPath)) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing plan "${plan.planId}" project path does not match authorized project path.`,
          );
        }

        const scanIdsToVerify = new Set<string>();
        const baselineScanId = typeof plan.baselineScanId === 'string' ? plan.baselineScanId.trim() : '';
        if (baselineScanId) scanIdsToVerify.add(baselineScanId);
        const beforeScanId =
          typeof run.verifyResult?.beforeScanId === 'string' ? run.verifyResult.beforeScanId.trim() : '';
        if (beforeScanId) scanIdsToVerify.add(beforeScanId);

        if (scanIdsToVerify.size === 0) {
          throw new Error(
            `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — run "${run.runId}" has no verifiable baseline scanId.`,
          );
        }
        for (const sid of scanIdsToVerify) {
          const backingScan = ctx.store.getScan(sid);
          if (!backingScan) {
            throw new Error(
              `Policy error [POLICY_VIOLATION]: CROSS_PROJECT_DENIED — backing scan "${sid}" for run "${run.runId}" not found.`,
            );
          }
          assertAuthorizedScanAccess(backingScan, ctx, undefined, { requireAuthorizedProjectPath: true });
        }
      }

      return {
        output: { runId: run.runId, state: run.state, verifyResult: run.verifyResult },
        auditSummary: { runId: run.runId, state: run.state },
      };
    },
  },
  {
    name: 'validate_findings',
    agentName: 'validate_findings',
    mcpName: 'ohmwatch_validate_findings',
    description:
      'Validate candidate AI findings (designators, pins, connected nets, datasheet refs) against a persisted scanId without triggering a rescan.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Persisted scanId whose snapshot is used for evidence validation.' },
        findings: {
          type: 'array',
          description: 'Array of candidate finding objects (0..32) to validate against the persisted scan.',
          minItems: 0,
          maxItems: MAX_FINDINGS_PER_RESPONSE,
          items: {
            type: 'object',
            properties: {
              ruleId: { type: 'string' },
              category: { type: 'string', enum: ['electrical', 'protocol', 'derating', 'dfm'] },
              severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
              title: { type: 'string' },
              designators: { type: 'array', minItems: 1, items: { type: 'string' } },
              nets: { type: 'array', items: { type: 'string' } },
              evidence: { type: 'string' },
              suggestion: { type: 'string' },
              document: {
                type: 'object',
                properties: {
                  partNumber: { type: 'string' },
                  revision: { type: 'string' },
                  url: { type: 'string' },
                  section: { type: 'string' },
                  parameter: { type: 'string' },
                },
                required: ['partNumber', 'section'],
                additionalProperties: false,
              },
            },
            required: ['title', 'evidence', 'designators'],
            additionalProperties: false,
          },
        },
      },
      required: ['scanId', 'findings'],
      additionalProperties: false,
    },
    permissions: ['read:state', 'validate:findings'],
    exposure: 'both',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      if (ctx.channel === 'agent') {
        requireTrustedProjectContext(ctx);
      }
      const scanId = (args.scanId as string).trim();
      const rawFindings = args.findings as unknown[];
      const scan = ctx.store.getScan(scanId);
      if (!scan) throw new Error(`Scan not found: ${scanId}`);
      if (ctx.channel === 'agent') {
        assertAuthorizedScanAccess(scan, ctx, undefined, { requireAuthorizedProjectPath: true });
      }

      const { validFindings, invalidCount, unrelatedNetDroppedCount } = validateSemanticCandidates(
        rawFindings,
        scan.snapshot,
      );
      const { uniqueFindings, duplicateDroppedCount } = deduplicateSemanticFindings(
        validFindings,
        scan.findings,
      );

      return {
        scanId,
        output: {
          scanId,
          rawItemCount: rawFindings.length,
          validatedCount: uniqueFindings.length,
          hallucinationDroppedCount: invalidCount,
          unrelatedNetDroppedCount,
          duplicateDroppedCount,
          findings: uniqueFindings,
        },
        auditSummary: {
          rawItemCount: rawFindings.length,
          validatedCount: uniqueFindings.length,
          hallucinationDroppedCount: invalidCount,
          unrelatedNetDroppedCount,
          duplicateDroppedCount,
        },
      };
    },
  },
  {
    name: 'inspect_project',
    agentName: 'inspect_project',
    description:
      'Read a bounded component, net, and coverage summary from an already-persisted scanId belonging to the authorized project (no rescan, no arbitrary disk reads).',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Persisted scanId belonging to the authorized project.' },
        expectedProjectId: {
          type: 'string',
          description: 'Optional caller-asserted projectId; cross-checked against trusted authorizedProjectId.',
        },
        maxComponents: {
          type: 'number',
          description: `Optional maximum components to return (1..${MAX_INSPECT_COMPONENTS}).`,
        },
        maxNets: {
          type: 'number',
          description: `Optional maximum nets to return (1..${MAX_INSPECT_NETS}).`,
        },
        componentUniqueId: {
          type: 'string',
          description: 'Optional component uniqueId to paginate pins for a single component.',
        },
        componentDesignator: {
          type: 'string',
          description: 'Optional component designator to paginate pins for a single component.',
        },
        pinOffset: {
          type: 'number',
          description: 'Optional zero-based pin pagination offset (>= 0).',
        },
        pinLimit: {
          type: 'number',
          description: `Optional maximum pins per page (1..${MAX_INSPECT_PINS_PER_COMPONENT}; larger positive integers are clamped).`,
        },
      },
      required: ['scanId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'agent',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const expectedProjectId =
        typeof args.expectedProjectId === 'string' ? args.expectedProjectId.trim() : undefined;
      // Fail-closed BEFORE reading state if trusted authorization context is absent
      requireAuthorizedProjectId(ctx, expectedProjectId);

      const scanId = (args.scanId as string).trim();
      const scan = ctx.store.getScan(scanId);
      if (!scan) throw new Error(`Scan not found: ${scanId}`);

      const { trustedProjectDir: inspectTrustedDir } = assertAuthorizedScanAccess(scan, ctx, expectedProjectId);

      const rawMaxComponents = args.maxComponents as number | undefined;
      const rawMaxNets = args.maxNets as number | undefined;
      const rawPinOffset = args.pinOffset as number | undefined;
      const rawPinLimit = args.pinLimit as number | undefined;
      const targetUid = typeof args.componentUniqueId === 'string' ? args.componentUniqueId.trim() : '';
      const targetDes = typeof args.componentDesignator === 'string' ? args.componentDesignator.trim() : '';

      if (rawMaxComponents !== undefined && (!Number.isInteger(rawMaxComponents) || rawMaxComponents < 1)) {
        throw new Error('Invalid argument "maxComponents": must be a positive integer.');
      }
      if (rawMaxNets !== undefined && (!Number.isInteger(rawMaxNets) || rawMaxNets < 1)) {
        throw new Error('Invalid argument "maxNets": must be a positive integer.');
      }
      if (rawPinOffset !== undefined && (!Number.isInteger(rawPinOffset) || rawPinOffset < 0)) {
        throw new Error('Invalid argument "pinOffset": must be a non-negative integer.');
      }
      if (rawPinLimit !== undefined && (!Number.isInteger(rawPinLimit) || rawPinLimit < 1)) {
        throw new Error('Invalid argument "pinLimit": must be a positive integer.');
      }

      const maxComponents = Math.min(rawMaxComponents ?? MAX_INSPECT_COMPONENTS, MAX_INSPECT_COMPONENTS);
      const maxNets = Math.min(rawMaxNets ?? MAX_INSPECT_NETS, MAX_INSPECT_NETS);
      const pinOffset = rawPinOffset ?? 0;
      const pinLimit = Math.min(rawPinLimit ?? MAX_INSPECT_PINS_PER_COMPONENT, MAX_INSPECT_PINS_PER_COMPONENT);

      const totalComponentCount = scan.snapshot.components.length;
      const totalNetCount = scan.snapshot.nets.length;

      let selectedComponents: ProjectComponent[];
      const isSingleComponentPinQuery = Boolean(targetUid || targetDes);
      if (isSingleComponentPinQuery) {
        const matched = scan.snapshot.components.filter((c) => {
          const uidOk = !targetUid || c.uniqueId === targetUid;
          const desOk = !targetDes || c.designator === targetDes;
          return uidOk && desOk;
        });
        if (matched.length === 0) {
          throw new Error(
            `Invalid argument: targeted component (uniqueId="${targetUid}", designator="${targetDes}") not found in scan "${scanId}".`,
          );
        }
        if (matched.length > 1 && !targetUid) {
          throw new Error(
            `Invalid argument: ambiguous componentDesignator "${targetDes}" matched ${matched.length} components; specify componentUniqueId.`,
          );
        }
        const single = matched[0];
        if ((single.pins.length > 0 && pinOffset >= single.pins.length) || (single.pins.length === 0 && pinOffset > 0)) {
          throw new Error(
            `Invalid argument "pinOffset": offset ${pinOffset} is out of bounds for component "${single.designator}" (totalPinCount=${single.pins.length}).`,
          );
        }
        selectedComponents = [single];
      } else {
        selectedComponents = scan.snapshot.components.slice(0, maxComponents);
        if (
          pinOffset > 0 &&
          selectedComponents.every((c) => (c.pins.length > 0 ? pinOffset >= c.pins.length : pinOffset > 0))
        ) {
          throw new Error(
            `Invalid argument "pinOffset": offset ${pinOffset} exceeds pin count of all selected components.`,
          );
        }
      }

      let componentPinsTruncatedCount = 0;
      const components = selectedComponents.map((c) => {
        const totalPinCount = c.pins.length;
        const slicedPins = c.pins.slice(pinOffset, pinOffset + pinLimit);
        const returnedPinCount = slicedPins.length;
        const hasMorePins = pinOffset + returnedPinCount < totalPinCount;
        const nextPinOffset = hasMorePins ? pinOffset + returnedPinCount : null;
        const pinsTruncated = pinOffset > 0 || hasMorePins;
        if (pinsTruncated) componentPinsTruncatedCount++;
        return {
          uniqueId: c.uniqueId,
          designator: c.designator,
          partNumber: c.partNumber,
          displayName: c.displayName,
          ...(c.lcscId ? { lcscId: c.lcscId } : {}),
          ...(c.footprint ? { footprint: c.footprint } : {}),
          ...(c.value ? { value: c.value } : {}),
          ...(c.supplyVoltage ? { supplyVoltage: c.supplyVoltage } : {}),
          ...(c.ratedVoltage ? { ratedVoltage: c.ratedVoltage } : {}),
          pinCount: totalPinCount,
          totalPinCount,
          pinOffset,
          pinLimit,
          returnedPinCount,
          hasMorePins,
          nextPinOffset,
          pinsTruncated,
          pins: slicedPins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
        };
      });

      let netConnectionsTruncatedCount = 0;
      const nets = isSingleComponentPinQuery
        ? []
        : scan.snapshot.nets.slice(0, maxNets).map((n) => {
            const connectionsTruncated = n.pins.length > MAX_INSPECT_CONNECTIONS_PER_NET;
            if (connectionsTruncated) netConnectionsTruncatedCount++;
            return {
              name: n.name,
              pinCount: n.pins.length,
              connectionsTruncated,
              connections: n.pins
                .slice(0, MAX_INSPECT_CONNECTIONS_PER_NET)
                .map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})`),
            };
          });

      // Pure in-memory bounded coverage computation from persisted snapshot (no rescan, no arbitrary disk reads)
      const { coverage: rawCoverage } = runDeterministicAuditWithCoverage(scan.snapshot, {
        projectRootDir: inspectTrustedDir,
        store: ctx.store,
        allowedRoots: ctx.allowedRoots,
      });
      const coverage = boundAuditCoverage(rawCoverage, MAX_INSPECT_COVERAGE_ITEMS);

      const componentsTruncated = isSingleComponentPinQuery ? false : totalComponentCount > components.length;
      const netsTruncated = isSingleComponentPinQuery ? false : totalNetCount > nets.length;
      const truncated =
        componentsTruncated ||
        netsTruncated ||
        componentPinsTruncatedCount > 0 ||
        netConnectionsTruncatedCount > 0 ||
        coverage.truncated;

      return {
        scanId,
        output: {
          scanId: scan.scanId,
          projectId: scan.projectId,
          sourceHash: scan.sourceHash,
          totalComponentCount,
          totalNetCount,
          returnedComponentCount: components.length,
          returnedNetCount: nets.length,
          ...(isSingleComponentPinQuery
            ? {
                pinPagination: {
                  componentUniqueId: components[0].uniqueId,
                  componentDesignator: components[0].designator,
                  totalPinCount: components[0].totalPinCount,
                  pinOffset: components[0].pinOffset,
                  pinLimit: components[0].pinLimit,
                  returnedPinCount: components[0].returnedPinCount,
                  hasMorePins: components[0].hasMorePins,
                  nextPinOffset: components[0].nextPinOffset,
                },
              }
            : {}),
          truncated,
          truncationDetails: {
            componentsTruncated,
            netsTruncated,
            componentPinsTruncatedCount,
            netConnectionsTruncatedCount,
            coverageTruncated: coverage.truncated,
            coverageTruncationReasons: coverage.truncationReasons,
          },
          pcbDrcState: scan.snapshot.pcbDrcState,
          schDrcPassed: scan.snapshot.schDrcPassed,
          coverage,
          components,
          nets,
        },
        auditSummary: {
          projectId: scan.projectId,
          totalComponentCount,
          totalNetCount,
          ...(isSingleComponentPinQuery
            ? {
                pinPaginationComponent: components[0].designator,
                pinOffset,
                pinLimit,
                returnedPinCount: components[0].returnedPinCount,
              }
            : {}),
          truncated,
        },
      };
    },
  },
  {
    name: 'query_datasheet',
    agentName: 'query_datasheet',
    description:
      'Query controlled built-in datasheet profiles and (when scanId is provided) safe project-local datasheets/*.json within the authorized project directory.',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: { type: 'string', description: 'Optional component part number (MPN) to look up.' },
        scanId: {
          type: 'string',
          description: 'Optional persisted scanId belonging to the authorized project.',
        },
        expectedProjectId: {
          type: 'string',
          description: 'Optional caller-asserted projectId; cross-checked against trusted authorizedProjectId.',
        },
        maxFacts: {
          type: 'number',
          description: `Optional maximum datasheet facts to return (1..${MAX_DATASHEET_FACTS}).`,
        },
        maxWarnings: {
          type: 'number',
          description: `Optional maximum warnings to return (1..${MAX_DATASHEET_WARNINGS}).`,
        },
      },
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'agent',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const expectedProjectId =
        typeof args.expectedProjectId === 'string' ? args.expectedProjectId.trim() : undefined;
      requireAuthorizedProjectId(ctx, expectedProjectId);

      const rawPartNumber = typeof args.partNumber === 'string' ? args.partNumber.trim() : '';
      const rawScanId = typeof args.scanId === 'string' ? args.scanId.trim() : '';
      if (!rawPartNumber && !rawScanId) {
        throw new Error('Invalid argument: provide at least one of "partNumber" or "scanId".');
      }

      const rawMaxFacts = args.maxFacts as number | undefined;
      const rawMaxWarnings = args.maxWarnings as number | undefined;
      if (rawMaxFacts !== undefined && (!Number.isInteger(rawMaxFacts) || rawMaxFacts < 1)) {
        throw new Error('Invalid argument "maxFacts": must be a positive integer.');
      }
      if (rawMaxWarnings !== undefined && (!Number.isInteger(rawMaxWarnings) || rawMaxWarnings < 1)) {
        throw new Error('Invalid argument "maxWarnings": must be a positive integer.');
      }
      const maxFacts = Math.min(rawMaxFacts ?? MAX_DATASHEET_FACTS, MAX_DATASHEET_FACTS);
      const maxWarnings = Math.min(rawMaxWarnings ?? MAX_DATASHEET_WARNINGS, MAX_DATASHEET_WARNINGS);

      let evaluatedProfiles: EvaluatedDatasheetProfile[] = [];
      const allWarnings: string[] = [];
      let scan: ScanRecord | null = null;
      let trustedProjectDir: string | undefined;
      let approvedProjectProfileCount = 0;
      let unverifiedProjectProfileCount = 0;
      let invalidProjectProfileCount = 0;

      if (rawScanId) {
        scan = ctx.store.getScan(rawScanId);
        if (!scan) throw new Error(`Scan not found: ${rawScanId}`);
        const access = assertAuthorizedScanAccess(scan, ctx, expectedProjectId);
        trustedProjectDir = access.trustedProjectDir;

        const dsDir = join(trustedProjectDir, 'datasheets');
        if (existsSync(dsDir)) {
          if (!isSameOrInside(trustedProjectDir, dsDir)) {
            throw new Error(
              'Policy error [POLICY_VIOLATION]: datasheets directory escapes authorized project directory.',
            );
          }
          // Reject any symlink/junction inside datasheets/ before reading JSON files
          assertNoSymlinksRecursive(dsDir);
          const loaded = loadProjectDatasheetProfilesWithTrust({
            projectRootDir: trustedProjectDir,
            projectId: scan.projectId,
            store: ctx.store,
            allowedRoots: ctx.allowedRoots,
          });
          evaluatedProfiles = loaded.evaluatedProfiles;
          approvedProjectProfileCount = loaded.approvedProjectProfileCount;
          unverifiedProjectProfileCount = loaded.unverifiedProjectProfileCount;
          invalidProjectProfileCount = loaded.invalidProjectProfileCount;
          allWarnings.push(...loaded.warnings);

          // Audit every project-level datasheet profile trust decision
          for (const rej of loaded.rejectedProfiles) {
            ctx.store.appendAudit({
              event: 'DATASHEET_PROFILE_REJECTED',
              scanId: rawScanId,
              projectId: scan.projectId,
              fileName: rej.fileName,
              index: rej.index,
              ...(rej.profileId ? { profileId: rej.profileId } : {}),
              trustLevel: 'INVALID',
              reason: rej.reason,
            });
          }
          for (const ev of evaluatedProfiles) {
            if (ev.source !== 'project_datasheet_json') continue;
            if (ev.trustLevel === 'PROJECT_APPROVED') {
              ctx.store.appendAudit({
                event: 'DATASHEET_PROFILE_TRUST_VERIFIED',
                scanId: rawScanId,
                projectId: scan.projectId,
                profileId: ev.profile.profileId,
                profileSha256: ev.profileSha256,
                approvalId: ev.approvalId,
                trustLevel: ev.trustLevel,
                reason: ev.trustReason,
                ...(ev.fileName ? { fileName: ev.fileName } : {}),
              });
            } else {
              ctx.store.appendAudit({
                event: 'DATASHEET_PROFILE_UNVERIFIED',
                scanId: rawScanId,
                projectId: scan.projectId,
                profileId: ev.profile.profileId,
                profileSha256: ev.profileSha256,
                trustLevel: ev.trustLevel,
                reason: ev.trustReason,
                ...(ev.fileName ? { fileName: ev.fileName } : {}),
              });
            }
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
        ? [
            {
              uniqueId: 'query_pn',
              designator: 'QUERY',
              partNumber: rawPartNumber,
              displayName: rawPartNumber,
              pins: [],
            },
          ]
        : (scan?.snapshot.components ?? []);

      const auditCoverage = scan
        ? runDeterministicAuditWithCoverage(scan.snapshot, {
            projectRootDir: trustedProjectDir,
            store: ctx.store,
            allowedRoots: ctx.allowedRoots,
          }).coverage
        : undefined;

      const seenPartProfile = new Set<string>();
      const queryPartNumberSet = new Set<string>();
      const unmatchedPartNumberSet = new Set<string>();
      const unmatchedDesignatorSet = new Set<string>();
      const seenUnmatchedCompRefKeys = new Set<string>();
      const allUnmatchedComponentRefs: Array<{ uniqueId: string; designator: string; partNumber?: string }> = [];
      const allUnknownComponentRefs: Array<{ uniqueId: string; designator: string; partNumber?: string }> = [];
      const allPolicyBreakdown: ComponentDatasheetCoveragePolicy[] = [];
      const allOptionalDisclosures: ComponentDatasheetCoveragePolicy[] = [];
      const allFacts: DatasheetFact[] = [];
      let queriedComponentCount = 0;
      let matchedComponentCount = 0;
      let unmatchedComponentCount = 0;
      let missingPartNumberComponentCount = 0;
      let requiredComponentCount = 0;
      let requiredMatchedCount = 0;
      let requiredUnmatchedCount = 0;
      let optionalComponentCount = 0;
      let optionalMatchedCount = 0;
      let optionalUnmatchedCount = 0;
      let notApplicableComponentCount = 0;
      let unknownComponentCount = 0;
      let unverifiedBlockingComponentCount = 0;

      for (let compIdx = 0; compIdx < targetComponents.length; compIdx++) {
        const comp = targetComponents[compIdx];
        const pn = comp.partNumber.trim();
        const designatorLabel = comp.designator?.trim() || comp.uniqueId || '(unknown)';
        const uniqueIdLabel = comp.uniqueId?.trim() || `idx_${compIdx}`;
        const refKey = `${uniqueIdLabel}::${designatorLabel}`;
        queriedComponentCount++;

        const matched = pn ? matchDatasheetProfile(comp, allProfiles) : undefined;
        const matchedEval = matched ? evalByProfile.get(matched) : undefined;
        const policyEntry = classifyComponentDatasheetCoverage({
          comp,
          matchedProfile: matched,
          matchedProfileTrustLevel: matchedEval?.trustLevel,
          matchedProfileApprovalId: matchedEval?.approvalId,
          matchedProfileSha256: matchedEval?.profileSha256,
          matchedProfileTrustReason: matchedEval?.trustReason,
          auditCoverage,
          index: compIdx,
        });
        allPolicyBreakdown.push(policyEntry);

        const satisfiedTrusted = policyEntry.matched && !policyEntry.blocking;
        if (policyEntry.blocking && policyEntry.trustLevel === 'PROJECT_UNVERIFIED') {
          unverifiedBlockingComponentCount++;
        }

        if (policyEntry.requirement === 'REQUIRED') {
          requiredComponentCount++;
          if (satisfiedTrusted) requiredMatchedCount++;
          else requiredUnmatchedCount++;
        } else if (policyEntry.requirement === 'OPTIONAL') {
          optionalComponentCount++;
          if (satisfiedTrusted) optionalMatchedCount++;
          else {
            optionalUnmatchedCount++;
            allOptionalDisclosures.push(policyEntry);
          }
        } else if (policyEntry.requirement === 'NOT_APPLICABLE') {
          notApplicableComponentCount++;
          if (!satisfiedTrusted) allOptionalDisclosures.push(policyEntry);
        } else {
          unknownComponentCount++;
          allUnknownComponentRefs.push({
            uniqueId: uniqueIdLabel,
            designator: designatorLabel,
            ...(pn ? { partNumber: pn } : {}),
          });
        }

        if (!pn) {
          unmatchedComponentCount++;
          missingPartNumberComponentCount++;
          unmatchedDesignatorSet.add(designatorLabel);
          if (!seenUnmatchedCompRefKeys.has(refKey)) {
            seenUnmatchedCompRefKeys.add(refKey);
            allUnmatchedComponentRefs.push({ uniqueId: uniqueIdLabel, designator: designatorLabel });
          }
          continue;
        }
        queryPartNumberSet.add(pn);

        if (!matched) {
          unmatchedComponentCount++;
          unmatchedPartNumberSet.add(pn);
          unmatchedDesignatorSet.add(designatorLabel);
          if (!seenUnmatchedCompRefKeys.has(refKey)) {
            seenUnmatchedCompRefKeys.add(refKey);
            allUnmatchedComponentRefs.push({
              uniqueId: uniqueIdLabel,
              designator: designatorLabel,
              partNumber: pn,
            });
          }
          continue;
        }

        if (policyEntry.blocking) {
          // Matched an UNVERIFIED or rule-incomplete profile: still track as blocking/unmatched for fail-closed visibility
          unmatchedComponentCount++;
          unmatchedPartNumberSet.add(pn);
          unmatchedDesignatorSet.add(designatorLabel);
          if (!seenUnmatchedCompRefKeys.has(refKey)) {
            seenUnmatchedCompRefKeys.add(refKey);
            allUnmatchedComponentRefs.push({
              uniqueId: uniqueIdLabel,
              designator: designatorLabel,
              partNumber: pn,
            });
          }
        } else {
          matchedComponentCount++;
        }

        const dedupKey = `${pn.toUpperCase()}::${matched.profileId}`;
        if (seenPartProfile.has(dedupKey)) continue;
        seenPartProfile.add(dedupKey);

        const allSections = collectProfileSections(matched);
        const boundedSections = allSections.slice(0, MAX_DATASHEET_FACT_SECTIONS);
        const sectionsTruncated = allSections.length > boundedSections.length;

        const boundedSummary = truncateTextBounded(matched.summary, MAX_DATASHEET_SUMMARY_CHARS);

        const allLcscIds = matched.lcscIds ? [...matched.lcscIds] : undefined;
        const boundedLcscIds = allLcscIds ? allLcscIds.slice(0, MAX_DATASHEET_FACT_LCSC_IDS) : undefined;
        const lcscIdsTruncated = allLcscIds ? allLcscIds.length > (boundedLcscIds?.length ?? 0) : false;

        const allPinRules = matched.pinRules
          ? matched.pinRules.map((r) => ({
              ruleCode: r.ruleCode,
              pinNameRegex: r.pinNameRegex,
              sectionRef: r.sectionRef,
              requirement: r.requirement,
              suggestion: r.suggestion,
            }))
          : undefined;
        const boundedPinRules = allPinRules ? allPinRules.slice(0, MAX_DATASHEET_FACT_PIN_RULES) : undefined;
        const pinRulesTruncated = allPinRules ? allPinRules.length > (boundedPinRules?.length ?? 0) : false;

        const factTruncated =
          sectionsTruncated || boundedSummary.truncated || lcscIdsTruncated || pinRulesTruncated;

        allFacts.push({
          partNumber: pn,
          profileId: matched.profileId,
          source: matchedEval?.source ?? 'builtin_profile',
          trustLevel: matchedEval?.trustLevel ?? 'PROJECT_UNVERIFIED',
          ...(matchedEval?.profileSha256 ? { profileSha256: matchedEval.profileSha256 } : {}),
          ...(matchedEval?.approvalId ? { approvalId: matchedEval.approvalId } : {}),
          section: allSections[0] ?? `${matched.profileId} Summary`,
          sections: boundedSections,
          totalSectionCount: allSections.length,
          returnedSectionCount: boundedSections.length,
          sectionsTruncated,
          summary: boundedSummary.text,
          summaryTruncated: boundedSummary.truncated,
          ...(boundedLcscIds
            ? {
                lcscIds: boundedLcscIds,
                totalLcscIdCount: allLcscIds!.length,
                returnedLcscIdCount: boundedLcscIds.length,
                lcscIdsTruncated,
              }
            : {}),
          ...(matched.epConnection ? { epConnection: matched.epConnection } : {}),
          ...(matched.voltageConstraints ? { voltageConstraints: matched.voltageConstraints } : {}),
          ...(boundedPinRules
            ? {
                pinRules: boundedPinRules,
                totalPinRuleCount: allPinRules!.length,
                returnedPinRuleCount: boundedPinRules.length,
                pinRulesTruncated,
              }
            : {}),
          truncated: factTruncated,
        });
      }

      const queryPartNumbers = Array.from(queryPartNumberSet);
      const boundedQueryPartNumbers = queryPartNumbers.slice(0, MAX_DATASHEET_QUERY_PART_NUMBERS);
      const totalQueryPartNumberCount = queryPartNumbers.length;
      const returnedQueryPartNumberCount = boundedQueryPartNumbers.length;
      const queryPartNumbersTruncated = totalQueryPartNumberCount > returnedQueryPartNumberCount;

      const allUnmatchedPartNumbers = Array.from(unmatchedPartNumberSet);
      const boundedUnmatchedPartNumbers = allUnmatchedPartNumbers.slice(0, MAX_DATASHEET_UNMATCHED_PART_NUMBERS);
      const totalUnmatchedPartNumberCount = allUnmatchedPartNumbers.length;
      const returnedUnmatchedPartNumberCount = boundedUnmatchedPartNumbers.length;
      const unmatchedPartNumbersTruncated = totalUnmatchedPartNumberCount > returnedUnmatchedPartNumberCount;

      const allUnmatchedDesignators = Array.from(unmatchedDesignatorSet);
      const boundedUnmatchedDesignators = allUnmatchedDesignators.slice(0, MAX_DATASHEET_UNMATCHED_DESIGNATORS);
      const totalUnmatchedDesignatorCount = allUnmatchedDesignators.length;
      const returnedUnmatchedDesignatorCount = boundedUnmatchedDesignators.length;
      const unmatchedDesignatorsTruncated = totalUnmatchedDesignatorCount > returnedUnmatchedDesignatorCount;

      const boundedUnmatchedComponentRefs = allUnmatchedComponentRefs.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);
      const totalUnmatchedComponentRefCount = allUnmatchedComponentRefs.length;
      const returnedUnmatchedComponentRefCount = boundedUnmatchedComponentRefs.length;
      const unmatchedComponentRefsTruncated = totalUnmatchedComponentRefCount > returnedUnmatchedComponentRefCount;

      const facts = allFacts.slice(0, maxFacts);
      let warningTextTruncatedCount = 0;
      const warnings = allWarnings.slice(0, maxWarnings).map((w) => {
        const res = truncateTextBounded(w, MAX_DATASHEET_WARNING_CHARS);
        if (res.truncated) warningTextTruncatedCount++;
        return res.text;
      });
      const nestedFactFieldsTruncatedCount = facts.filter((f) => f.truncated).length;

      const totalFactCount = allFacts.length;
      const returnedFactCount = facts.length;
      const totalWarningCount = allWarnings.length;
      const returnedWarningCount = warnings.length;
      const factsTruncated = totalFactCount > returnedFactCount;
      const warningsTruncated = totalWarningCount > returnedWarningCount;
      const truncated =
        queryPartNumbersTruncated ||
        unmatchedPartNumbersTruncated ||
        unmatchedDesignatorsTruncated ||
        unmatchedComponentRefsTruncated ||
        factsTruncated ||
        warningsTruncated ||
        warningTextTruncatedCount > 0 ||
        nestedFactFieldsTruncatedCount > 0;

      const blockingUnmatchedCount = requiredUnmatchedCount + unknownComponentCount;
      const nonBlockingUnmatchedCount = optionalUnmatchedCount + notApplicableComponentCount;
      const requiredCoverageRatio =
        requiredComponentCount > 0 ? Number((requiredMatchedCount / requiredComponentCount).toFixed(4)) : null;
      const optionalCoverageRatio =
        optionalComponentCount > 0 ? Number((optionalMatchedCount / optionalComponentCount).toFixed(4)) : null;
      const boundedUnknownComponentRefs = allUnknownComponentRefs.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);
      const boundedOptionalDisclosures = allOptionalDisclosures.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);
      const boundedPolicyBreakdown = allPolicyBreakdown.slice(0, MAX_DATASHEET_UNMATCHED_COMPONENT_REFS);

      return {
        ...(rawScanId ? { scanId: rawScanId } : {}),
        output: {
          found: totalFactCount > 0,
          policyVersion: DATASHEET_COVERAGE_POLICY_VERSION,
          trustModelVersion: DATASHEET_TRUST_MODEL_VERSION,
          approvedProjectProfileCount,
          unverifiedProjectProfileCount,
          invalidProjectProfileCount,
          unverifiedBlockingComponentCount,
          queriedComponentCount,
          matchedComponentCount,
          unmatchedComponentCount,
          requiredComponentCount,
          requiredMatchedCount,
          requiredUnmatchedCount,
          optionalComponentCount,
          optionalMatchedCount,
          optionalUnmatchedCount,
          notApplicableComponentCount,
          unknownComponentCount,
          blockingUnmatchedCount,
          nonBlockingUnmatchedCount,
          requiredCoverageRatio,
          optionalCoverageRatio,
          unknownComponentRefs: boundedUnknownComponentRefs,
          optionalDisclosures: boundedOptionalDisclosures,
          componentPolicyBreakdown: boundedPolicyBreakdown,
          missingPartNumberComponentCount,
          unmatchedPartNumbers: boundedUnmatchedPartNumbers,
          totalUnmatchedPartNumberCount,
          returnedUnmatchedPartNumberCount,
          unmatchedPartNumbersTruncated,
          unmatchedDesignators: boundedUnmatchedDesignators,
          totalUnmatchedDesignatorCount,
          returnedUnmatchedDesignatorCount,
          unmatchedDesignatorsTruncated,
          unmatchedComponentRefs: boundedUnmatchedComponentRefs,
          totalUnmatchedComponentRefCount,
          returnedUnmatchedComponentRefCount,
          unmatchedComponentRefsTruncated,
          queryPartNumbers: boundedQueryPartNumbers,
          totalQueryPartNumberCount,
          returnedQueryPartNumberCount,
          queryPartNumbersTruncated,
          totalFactCount,
          returnedFactCount,
          totalWarningCount,
          returnedWarningCount,
          factsTruncated,
          warningsTruncated,
          warningTextTruncatedCount,
          nestedFactFieldsTruncatedCount,
          truncated,
          facts,
          warnings,
        },
        auditSummary: {
          found: totalFactCount > 0,
          policyVersion: DATASHEET_COVERAGE_POLICY_VERSION,
          trustModelVersion: DATASHEET_TRUST_MODEL_VERSION,
          approvedProjectProfileCount,
          unverifiedProjectProfileCount,
          invalidProjectProfileCount,
          unverifiedBlockingComponentCount,
          queriedComponentCount,
          matchedComponentCount,
          unmatchedComponentCount,
          requiredComponentCount,
          requiredUnmatchedCount,
          optionalUnmatchedCount,
          notApplicableComponentCount,
          unknownComponentCount,
          blockingUnmatchedCount,
          missingPartNumberComponentCount,
          totalFactCount,
          returnedFactCount,
          totalWarningCount,
          returnedWarningCount,
          truncated,
          queryCount: totalQueryPartNumberCount,
        },
      };
    },
  },
  {
    name: 'report',
    mcpName: 'ohmwatch_report',
    description: 'Retrieve a summary report for a persisted runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier to summarize.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'mcp',
    readonlyProject: true,
    executionSemantics: {
      retrySafety: 'SAFE',
      businessSideEffect: 'none',
      auditSideEffect: 'appends_audit_log',
    },
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      return {
        output: run,
        auditSummary: { runId: run.runId, state: run.state },
      };
    },
  },
];

function deepFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  const copy = (Array.isArray(value) ? value.map((v) => deepFreezeJson(v)) : Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepFreezeJson(v)]),
  )) as T;
  return Object.freeze(copy);
}

function freezeDescriptor(descriptor: ToolDescriptor): ToolDescriptor {
  return Object.freeze({
    name: descriptor.name,
    ...(descriptor.agentName !== undefined ? { agentName: descriptor.agentName } : {}),
    ...(descriptor.mcpName !== undefined ? { mcpName: descriptor.mcpName } : {}),
    description: descriptor.description,
    inputSchema: deepFreezeJson(descriptor.inputSchema),
    ...(descriptor.agentInputSchema ? { agentInputSchema: deepFreezeJson(descriptor.agentInputSchema) } : {}),
    ...(descriptor.mcpInputSchema ? { mcpInputSchema: deepFreezeJson(descriptor.mcpInputSchema) } : {}),
    permissions: Object.freeze([...descriptor.permissions]),
    exposure: descriptor.exposure,
    readonlyProject: descriptor.readonlyProject,
    ...(descriptor.executionSemantics
      ? { executionSemantics: Object.freeze({ ...descriptor.executionSemantics }) }
      : {}),
    executionHandler: descriptor.executionHandler,
    errorMapping: descriptor.errorMapping,
  });
}

export class UnifiedToolRegistry {
  private readonly descriptors: ToolDescriptor[] = [];
  private readonly byCanonicalName = new Map<string, ToolDescriptor>();
  private readonly byAgentName = new Map<string, ToolDescriptor>();
  private readonly byMcpName = new Map<string, ToolDescriptor>();
  private readonly ownerByAnyName = new Map<string, string>();
  private sealed = false;

  constructor(initial: readonly ToolDescriptor[] = []) {
    for (const d of initial) {
      this.register(d);
    }
  }

  seal(): void {
    this.sealed = true;
  }

  isSealed(): boolean {
    return this.sealed;
  }

  register(descriptor: ToolDescriptor): void {
    if (this.sealed) {
      throw new Error(
        `Registry error [REGISTRY_SEALED]: cannot register tool "${descriptor.name}" on a sealed registry.`,
      );
    }
    assertDescriptorSafe(descriptor);

    const canonicalKey = descriptor.name.trim();
    const agentKey = (descriptor.agentName ?? descriptor.name).trim();
    const mcpKey = (descriptor.mcpName ?? `ohmwatch_${descriptor.name}`).trim();

    if (this.byCanonicalName.has(canonicalKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: canonical tool name "${canonicalKey}" is already registered.`,
      );
    }
    if (this.byAgentName.has(agentKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: agent tool name "${agentKey}" is already registered.`,
      );
    }
    if (this.byMcpName.has(mcpKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: mcp tool name "${mcpKey}" is already registered.`,
      );
    }

    // Check cross-entrypoint name collisions against all previously registered descriptors
    const candidateNames = new Set([canonicalKey, agentKey, mcpKey]);
    for (const candidate of candidateNames) {
      const existingOwner = this.ownerByAnyName.get(candidate);
      if (existingOwner) {
        throw new Error(
          `Registry error [CROSS_ENTRYPOINT_CONFLICT]: name "${candidate}" conflicts with already registered tool "${existingOwner}".`,
        );
      }
    }

    const frozen = freezeDescriptor(descriptor);
    this.descriptors.push(frozen);
    this.byCanonicalName.set(canonicalKey, frozen);
    this.byAgentName.set(agentKey, frozen);
    this.byMcpName.set(mcpKey, frozen);
    for (const candidate of candidateNames) {
      this.ownerByAnyName.set(candidate, canonicalKey);
    }
  }

  listDescriptors(): readonly ToolDescriptor[] {
    return Object.freeze([...this.descriptors]);
  }

  listForAgent(): readonly ToolDefinition[] {
    return Object.freeze(
      this.descriptors
        .filter((d) => d.exposure === 'agent' || d.exposure === 'both')
        .map((d) => ({
          name: d.agentName ?? d.name,
          description: d.description,
          parameters: (d.agentInputSchema ?? d.inputSchema) as unknown as Record<string, unknown>,
        })),
    );
  }

  listForMcp(): readonly McpToolDefinition[] {
    return Object.freeze(
      this.descriptors
        .filter((d) => d.exposure === 'mcp' || d.exposure === 'both')
        .map((d) => ({
          name: d.mcpName ?? `ohmwatch_${d.name}`,
          description: d.description,
          inputSchema: d.mcpInputSchema ?? d.inputSchema,
        })),
    );
  }

  getToolExecutionSemantics(
    toolName: string,
    channel: ToolChannel = 'agent',
  ): Readonly<ToolExecutionSemantics> {
    const { descriptor } = this.resolve(channel, toolName);
    if (!descriptor || !descriptor.executionSemantics) {
      return DEFAULT_UNAUDITED_EXECUTION_SEMANTICS;
    }
    return descriptor.executionSemantics;
  }

  getToolRetrySafety(toolName: string, channel: ToolChannel = 'agent'): ToolRetrySafety {
    return this.getToolExecutionSemantics(toolName, channel).retrySafety;
  }

  resolve(
    channel: ToolChannel,
    rawToolName: string,
  ): { descriptor?: ToolDescriptor; schema?: ToolJsonSchema } {
    const desc =
      channel === 'agent'
        ? this.byAgentName.get(rawToolName) ?? this.byMcpName.get(rawToolName)
        : this.byMcpName.get(rawToolName) ?? this.byAgentName.get(rawToolName);
    if (!desc) return {};
    // Do not allow invoking an MCP-prefixed name through the agent channel unless it matches agentName
    if (channel === 'agent' && (desc.agentName ?? desc.name) !== rawToolName && desc.exposure !== 'mcp') {
      return {};
    }
    if (channel === 'mcp' && (desc.mcpName ?? `ohmwatch_${desc.name}`) !== rawToolName && desc.exposure !== 'agent') {
      return {};
    }
    const schema =
      channel === 'agent'
        ? desc.agentInputSchema ?? desc.inputSchema
        : desc.mcpInputSchema ?? desc.inputSchema;
    return { descriptor: desc, schema };
  }

  async dispatch(
    channel: ToolChannel,
    rawToolName: string,
    rawArgs: unknown,
    ctx: Omit<ToolExecutionContext, 'channel'>,
  ): Promise<ToolDispatchOutcome> {
    const t0 = Date.now();
    const { descriptor, schema } = this.resolve(channel, rawToolName);

    const decision = evaluateToolCallPolicy({
      channel,
      rawToolName,
      descriptor,
      schema,
      args: rawArgs,
      authContext: {
        authorizedProjectId: ctx.authorizedProjectId,
        authorizedProjectPath: ctx.authorizedProjectPath,
        trustedPlanFixCapability: ctx.trustedPlanFixCapability,
      },
    });

    if (!decision.allowed) {
      const durationMs = Date.now() - t0;
      const errObj = {
        code: decision.code ?? 'POLICY_VIOLATION',
        message: decision.reason ?? 'Tool call rejected by policy.',
        toolName: rawToolName,
      };
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: false,
        rejected: true,
        durationMs,
        errorCode: errObj.code,
      });
      return {
        ok: false,
        rejected: true,
        error: errObj,
        output: { error: errObj.message, errorCode: errObj.code },
        durationMs,
      };
    }

    try {
      const normalizedArgs =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const res = await descriptor!.executionHandler(normalizedArgs, { ...ctx, channel });
      const durationMs = Date.now() - t0;
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: true,
        rejected: false,
        durationMs,
        scanId: res.scanId,
        planId: res.planId,
        summary: res.auditSummary,
      });
      return {
        ok: true,
        rejected: false,
        output: res.output,
        scanId: res.scanId,
        planId: res.planId,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const mapped = descriptor!.errorMapping(err, rawToolName);
      // Policy / project-isolation denials thrown during execution are recorded as REJECTED;
      // runtime exceptions (e.g. NOT_FOUND / EXECUTION_ERROR) are recorded as ERROR.
      const isPolicyDenial = mapped.code === 'POLICY_VIOLATION';
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: false,
        rejected: isPolicyDenial,
        durationMs,
        errorCode: mapped.code,
      });
      return {
        ok: false,
        rejected: isPolicyDenial,
        error: mapped,
        output: { error: mapped.message, errorCode: mapped.code },
        durationMs,
      };
    }
  }
}

/**
 * Static built-in tool registry, sealed immediately after construction so exported
 * `AGENT_TOOL_DEFINITIONS` and `MCP_TOOL_DEFINITIONS` can never drift from dispatch state.
 */
export const DEFAULT_TOOL_REGISTRY = new UnifiedToolRegistry(BUILTIN_TOOL_DESCRIPTORS);
DEFAULT_TOOL_REGISTRY.seal();

/**
 * Strict whitelist of read-only and planning tools exposed to the bounded Agent.
 * Derived directly from DEFAULT_TOOL_REGISTRY (exposure: 'agent' | 'both').
 */
export const AGENT_TOOL_DEFINITIONS: readonly ToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForAgent();

/**
 * MCP tools exposed by OhmWatch (exposure: 'mcp' | 'both').
 * Derived directly from DEFAULT_TOOL_REGISTRY.
 */
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForMcp();

export async function dispatchWhitelistedTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<ToolExecutionOutcome> {
  const res = await DEFAULT_TOOL_REGISTRY.dispatch('agent', toolName, args, {
    store: ctx.store,
    allowedRoots: ctx.allowedRoots,
    authorizedProjectId: ctx.authorizedProjectId,
    authorizedProjectPath: ctx.authorizedProjectPath,
    trustedPlanFixCapability: ctx.trustedPlanFixCapability,
    snapshotProvider: ctx.snapshotProvider,
  });
  return {
    ok: res.ok,
    rejected: res.rejected,
    output: res.output,
    scanId: res.scanId,
    planId: res.planId,
    errorCode: res.error?.code,
    durationMs: res.durationMs,
  };
}

export async function dispatchMcpTool(
  toolName: string,
  args: unknown,
  ctx: Omit<ToolExecutionContext, 'channel'>,
): Promise<ToolDispatchOutcome> {
  return DEFAULT_TOOL_REGISTRY.dispatch('mcp', toolName, args, ctx);
}
