// SPDX-License-Identifier: AGPL-3.0-only
import { trustedProject, trustedScan } from './access.ts';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import { normalizeComponentPins } from '../analyzer/circuitContext.ts';
import type { CheckConclusion } from '../analyzer/ruleContract.ts';
import { auditBomSmtCostdown } from '../bom/smtCostAudit.ts';
import { buildBringupPlan, renderBringupMarkdown } from '../bringup/index.ts';
import type { BringupItemKind, BringupPlan } from '../bringup/types.ts';
import { collectSnapshotFromProject } from '../collector/eproImporter.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../collector/offlineEdaParser.ts';
import { loadEffectiveBoardPolicy, type BoardPolicy } from '../policy/boardPolicy.ts';
import { computeDirectoryHash, computeFileHash } from '../security/integrity.ts';
import { previewWhatIf } from '../whatif/simulator.ts';
import type { WhatIfMutation } from '../whatif/types.ts';
import {
  registerBatch2ReadonlyAdapters,
  type Batch2ReadonlyAdapters,
  type BomCostdownAdapter,
  type BomCostdownRequest,
  type BringupPlanAdapter,
  type BringupPlanRequest,
  type McpReadonlyAdapterContext,
  type WhatIfChangeSpec,
  type WhatIfPreviewAdapter,
  type WhatIfPreviewRequest,
} from './contracts.ts';

const PROTOCOL_PROBE_KINDS = new Set<BringupItemKind>([
  'i2c_check',
  'usb_check',
  'uart_check',
  'spi_check',
  'can_rs485_check',
]);

interface ResolvedReadonlyTarget {
  readonly snapshot: ProjectSnapshot;
  readonly sourceHash: string | null;
  readonly projectPath?: string;
  readonly projectRootDir?: string;
  readonly policy: BoardPolicy;
}

function withSourceHash(snapshot: ProjectSnapshot, sourceHash: string | null): ProjectSnapshot {
  if (!sourceHash || snapshot.sourceProvenance?.sourceHash) return snapshot;
  return {
    ...snapshot,
    sourceProvenance: {
      format: snapshot.sourceProvenance?.format ?? 'epro2',
      sourcePath: snapshot.sourceProvenance?.sourcePath ?? '',
      trusted: snapshot.sourceProvenance?.trusted ?? true,
      ...snapshot.sourceProvenance,
      sourceHash,
    },
  };
}

// Stored JSON has no runtime pin contract. Consumers use both the flattened BOM and individual boards.
function normalizeStoredSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  const normalized = normalizeComponentPins(snapshot);
  const original = snapshot.boards;
  if (!original?.length) return normalized;
  const boards = original.map(normalizeStoredSnapshot);
  return boards.some((board, i) => board !== original[i]) ? { ...normalized, boards } : normalized;
}

export async function resolveReadonlyTarget(
  req: { scanId?: string; projectPath?: string; offline?: boolean },
  ctx: McpReadonlyAdapterContext,
): Promise<ResolvedReadonlyTarget> {
  if (req.scanId) {
    const scan = trustedScan(req.scanId, ctx, req.projectPath);
    const projectPath = scan.projectPath;
    const projectRootDir = statSync(projectPath).isDirectory() ? projectPath : dirname(projectPath);
    const policy = loadEffectiveBoardPolicy({ projectPath }).policy;
    const sourceHash = scan.sourceHash || scan.snapshot.sourceProvenance?.sourceHash || null;
    return {
      snapshot: withSourceHash(normalizeStoredSnapshot(scan.snapshot), sourceHash),
      sourceHash,
      projectPath,
      projectRootDir,
      policy,
    };
  }

  if (!req.projectPath) {
    throw new Error('Missing target: provide either "scanId" or "projectPath".');
  }

  const abs = trustedProject(req.projectPath.trim(), ctx);
  if (!existsSync(abs)) {
    throw new Error(`Project path not found: ${abs}`);
  }
  const st = statSync(abs);
  const sourceHash = st.isDirectory() ? computeDirectoryHash(abs) : computeFileHash(abs);
  const policy = loadEffectiveBoardPolicy({ projectPath: abs }).policy;

  let snapshot: ProjectSnapshot;
  let projectRootDir: string;
  if (req.offline !== false) {
    snapshot = collectOfflineSnapshotFromProject(abs);
    const hasEvidence =
      snapshot.components.length > 0 ||
      Boolean(snapshot.pcbPads?.length) ||
      Boolean(snapshot.pcbTraceSegments?.length) ||
      Boolean(snapshot.boards?.some((b) => b.components.length > 0 || b.pcbPads?.length || b.pcbTraceSegments?.length));
    if (!hasEvidence) {
      throw new Error(`OFFLINE_NO_EVIDENCE: ${abs} 未解析出器件、焊盘或走线`);
    }
    projectRootDir = st.isDirectory() ? abs : dirname(abs);
  } else {
    const loaded = await collectSnapshotFromProject(abs);
    snapshot = loaded.snapshot;
    projectRootDir = loaded.projectRootDir;
  }

  return {
    snapshot: withSourceHash(snapshot, sourceHash),
    sourceHash,
    projectPath: abs,
    projectRootDir,
    policy,
  };
}

function parseDnpFlag(raw: string): boolean | null {
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'dnp') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'populate' || norm === 'populated') return false;
  return null;
}

const normDes = (s: string): string => s.trim().toUpperCase();

interface UnsupportedWhatIfChange {
  readonly change: WhatIfChangeSpec;
  readonly status: 'UNKNOWN';
  readonly reason: string;
}

function mapChangesToMutations(
  snapshot: ProjectSnapshot,
  changes: readonly WhatIfChangeSpec[],
): {
  mutations: WhatIfMutation[];
  unsupportedChanges: UnsupportedWhatIfChange[];
  beforeDriftWarnings: string[];
} {
  const mutations: WhatIfMutation[] = [];
  const unsupportedChanges: UnsupportedWhatIfChange[] = [];
  const beforeDriftWarnings: string[] = [];

  // Index value changes by designator so a paired ratedVoltage change merges cleanly.
  const valueMutationByDes = new Map<string, { index: number; designator: string; newValue: string; newRatedVoltage?: string }>();
  const pendingVoltageChanges: WhatIfChangeSpec[] = [];

  const findComponent = (designator: string) =>
    snapshot.components.find((c) => normDes(c.designator) === normDes(designator));

  for (const change of changes) {
    const comp = findComponent(change.designator);
    if (change.before !== undefined && comp) {
      const actual =
        change.field === 'value'
          ? (comp.value ?? comp.libraryValue ?? '')
          : change.field === 'ratedVoltage'
            ? (comp.ratedVoltage ?? '')
            : change.field === 'partNumber'
              ? comp.partNumber
              : change.field === 'footprint'
                ? (comp.footprint ?? comp.libraryFootprint ?? '')
                : undefined;
      if (actual !== undefined && actual.trim() && actual.trim().toLowerCase() !== change.before.trim().toLowerCase()) {
        beforeDriftWarnings.push(
          `${change.designator}.${change.field}: expected before="${change.before}", actual="${actual}".`,
        );
      }
    }

    if (change.field === 'value') {
      const entry = { index: mutations.length, designator: change.designator, newValue: change.after };
      valueMutationByDes.set(normDes(change.designator), entry);
      mutations.push({
        kind: 'change_value',
        designator: change.designator,
        newValue: change.after,
      });
    } else if (change.field === 'ratedVoltage') {
      pendingVoltageChanges.push(change);
    } else if (change.field === 'dnp') {
      const dnp = parseDnpFlag(change.after);
      if (dnp === null) {
        unsupportedChanges.push({
          change,
          status: 'UNKNOWN',
          reason: `Unrecognized DNP value "${change.after}" for ${change.designator}; expected true/false/dnp/populated.`,
        });
      } else {
        mutations.push({ kind: 'set_dnp', designator: change.designator, dnp });
      }
    } else {
      unsupportedChanges.push({
        change,
        status: 'UNKNOWN',
        reason: `Read-only what-if simulator currently models passive value/ratedVoltage and DNP toggles only; field "${change.field}" on ${change.designator} cannot be simulated and is marked UNKNOWN.`,
      });
    }
  }

  for (const vChange of pendingVoltageChanges) {
    const key = normDes(vChange.designator);
    const existing = valueMutationByDes.get(key);
    if (existing) {
      mutations[existing.index] = {
        kind: 'change_value',
        designator: existing.designator,
        newValue: existing.newValue,
        newRatedVoltage: vChange.after,
      };
      continue;
    }
    const comp = findComponent(vChange.designator);
    const currentValue = comp?.value?.trim() || comp?.libraryValue?.trim();
    if (comp && currentValue) {
      mutations.push({
        kind: 'change_value',
        designator: vChange.designator,
        newValue: currentValue,
        newRatedVoltage: vChange.after,
      });
    } else {
      unsupportedChanges.push({
        change: vChange,
        status: 'UNKNOWN',
        reason: comp
          ? `Component ${vChange.designator} has no parseable base passive value for standalone ratedVoltage simulation; marked UNKNOWN.`
          : `Component ${vChange.designator} was not found in snapshot; marked UNKNOWN.`,
      });
    }
  }

  return { mutations, unsupportedChanges, beforeDriftWarnings };
}

function filterBringupPlan(plan: BringupPlan, req: BringupPlanRequest): BringupPlan {
  const includeVoltage = req.includeVoltageChecks !== false;
  const includeCurrent = req.includeCurrentLimits !== false;
  const includeProtocol = req.includeProtocolProbes !== false;
  if (includeVoltage && includeCurrent && includeProtocol) return plan;

  return {
    ...plan,
    boards: plan.boards.map((board) => ({
      ...board,
      items: board.items
        .filter((item) => {
          if (!includeVoltage && item.kind === 'rail_voltage_check') return false;
          if (!includeProtocol && PROTOCOL_PROBE_KINDS.has(item.kind)) return false;
          return true;
        })
        .map((item) => {
          if (includeCurrent) return item;
          const { currentLimitAdvice: _omitted, ...rest } = item;
          return rest;
        }),
    })),
  };
}

export const defaultBomCostdownAdapter: BomCostdownAdapter = async (
  req: BomCostdownRequest,
  ctx: McpReadonlyAdapterContext,
) => {
  const target = await resolveReadonlyTarget(req, ctx);
  const audit = auditBomSmtCostdown(target.snapshot);
  const budgetEvaluationStatus: CheckConclusion =
    req.targetUnitPriceCny !== undefined ? 'UNKNOWN' : 'NOT_APPLICABLE';
  const stockFilterStatus: CheckConclusion =
    req.preferLocalStock === true ? 'UNKNOWN' : 'NOT_APPLICABLE';

  return {
    ...audit,
    sourceHash: target.sourceHash,
    offline: req.offline !== false,
    preferences: {
      preferBasicParts: req.preferBasicParts !== false,
      preferLocalStock: req.preferLocalStock === true,
      ...(req.targetUnitPriceCny !== undefined ? { targetUnitPriceCny: req.targetUnitPriceCny } : {}),
      ...(req.maxAlternativesPerPart !== undefined ? { maxAlternativesPerPart: req.maxAlternativesPerPart } : {}),
      budgetEvaluationStatus,
      stockFilterStatus,
    },
  };
};

export const defaultWhatIfPreviewAdapter: WhatIfPreviewAdapter = async (
  req: WhatIfPreviewRequest,
  ctx: McpReadonlyAdapterContext,
) => {
  const target = await resolveReadonlyTarget(req, ctx);
  const { mutations, unsupportedChanges, beforeDriftWarnings } = mapChangesToMutations(
    target.snapshot,
    req.changes,
  );

  const preview = previewWhatIf(
    target.snapshot,
    { mutations },
    {
      policy: target.policy,
      auditOptions: {
        projectRootDir: target.projectRootDir,
        store: ctx.store,
        ...(ctx.allowedRoots ? { allowedRoots: [...ctx.allowedRoots] } : {}),
        ...(req.stages ? { stages: [...req.stages] } : {}),
      },
      runDeterministicAudit: true,
    },
  );

  if (unsupportedChanges.length === 0) {
    return {
      ...preview,
      ...(beforeDriftWarnings.length > 0 ? { beforeDriftWarnings } : {}),
    };
  }

  const extraUnknowns = unsupportedChanges.map((u) => u.reason);
  const mergedUnknownItems = [...preview.riskSummary.unknownItems, ...extraUnknowns];
  const overallRiskDelta =
    mutations.length === 0
      ? 'UNKNOWN'
      : preview.riskSummary.overallRiskDelta === 'UNCHANGED'
        ? 'UNKNOWN'
        : preview.riskSummary.overallRiskDelta;
  const afterConclusion =
    mutations.length === 0 ? 'UNKNOWN' : preview.riskSummary.afterConclusion;

  return {
    ...preview,
    riskSummary: {
      ...preview.riskSummary,
      overallRiskDelta,
      afterConclusion,
      unknownItems: mergedUnknownItems,
      summary: `${preview.riskSummary.summary} (${unsupportedChanges.length} requested change(s) marked UNKNOWN as unsupported by offline passive/DNP simulator.)`,
    },
    unsupportedChanges,
    ...(beforeDriftWarnings.length > 0 ? { beforeDriftWarnings } : {}),
  };
};

export const defaultBringupPlanAdapter: BringupPlanAdapter = async (
  req: BringupPlanRequest,
  ctx: McpReadonlyAdapterContext,
) => {
  const target = await resolveReadonlyTarget(req, ctx);
  const audit = runDeterministicAuditWithCoverage(target.snapshot, {
    stageSourcePath: target.projectPath,
    projectRootDir: target.projectRootDir,
    policy: target.policy,
    store: ctx.store,
    ...(ctx.allowedRoots ? { allowedRoots: [...ctx.allowedRoots] } : {}),
  });

  const rawPlan = buildBringupPlan({
    snapshot: target.snapshot,
    findings: audit.findings,
    derivedRails: audit.coverage.derivedRails,
    policy: target.policy,
    projectName: target.snapshot.projectName,
    sourceHash: target.sourceHash ?? undefined,
  });

  const plan = filterBringupPlan(rawPlan, req);
  const stageCounts = { stage0: 0, stage1: 0, stage2: 0 };
  let totalItems = 0;
  let totalRails = 0;
  for (const board of plan.boards) {
    totalRails += board.rails.length;
    totalItems += board.items.length;
    for (const item of board.items) {
      if (item.stage === 0) stageCounts.stage0++;
      else if (item.stage === 1) stageCounts.stage1++;
      else stageCounts.stage2++;
    }
  }

  return {
    sourceHash: target.sourceHash,
    offline: req.offline !== false,
    summary: {
      boardCount: plan.boards.length,
      totalRails,
      totalItems,
      ...stageCounts,
      boardStatuses: plan.boards.map((b) => ({
        boardId: b.boardId,
        boardName: b.boardName,
        status: b.status,
        coordinateStatus: b.coordinateStatus,
      })),
    },
    plan,
    ...(req.includeMarkdown === true ? { markdown: renderBringupMarkdown(plan) } : {}),
  };
};

export function createDefaultBatch2ReadonlyAdapters(): Batch2ReadonlyAdapters {
  return {
    bomCostdown: defaultBomCostdownAdapter,
    whatIfPreview: defaultWhatIfPreviewAdapter,
    bringupPlan: defaultBringupPlanAdapter,
  };
}

export function registerDefaultBatch2ReadonlyAdapters(): void {
  registerBatch2ReadonlyAdapters(createDefaultBatch2ReadonlyAdapters());
}
