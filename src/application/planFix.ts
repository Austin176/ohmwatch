import {
  computePlanHash,
  generateId,
  WorkflowStore,
  type FixPlan,
  type Operation,
  type ScanRecord,
} from '../security/approval.ts';
import { executeScan, type ExecuteScanOptions } from './scan.ts';

export const POLICY_VERSION = 'v0.6.1-assign-designator-only';

function inferPrefix(designator: string, partNumber: string): string {
  const m = designator.trim().match(/^([A-Za-z]+)\??$/);
  if (m && m[1]) return m[1].toUpperCase();
  if (/res|ohm/i.test(partNumber)) return 'R';
  if (/cap|uf|nf|pf/i.test(partNumber)) return 'C';
  if (/led/i.test(partNumber)) return 'LED';
  return 'U';
}

export interface ExecutePlanFixOptions {
  scanId?: string;
  projectPath?: string;
  store?: WorkflowStore;
  ttlMs?: number;
  scanOptions?: Omit<ExecuteScanOptions, 'projectPath' | 'store'>;
}

/**
 * Deterministically builds a frozen FixPlan from a persisted ScanRecord.
 * V0.6.1 policy: ONLY `assign_designator` for unannotated components is allowed as an
 * executable operation. All electrical / protocol / thermal / PCB issues are emitted as
 * `manualSuggestions` only.
 */
export async function executePlanFix(options: ExecutePlanFixOptions): Promise<FixPlan> {
  const store = options.store ?? new WorkflowStore();
  let scan: ScanRecord | null = null;

  if (options.scanId) {
    scan = store.getScan(options.scanId);
    if (!scan) {
      throw new Error(`Scan record not found: ${options.scanId}`);
    }
  } else if (options.projectPath) {
    scan = await executeScan({
      projectPath: options.projectPath,
      store,
      ...options.scanOptions,
    });
  } else {
    throw new Error('Either scanId or projectPath must be provided to build a FixPlan.');
  }

  const usedDesignators = new Set<string>();
  for (const c of scan.snapshot.components) {
    const d = c.designator.trim();
    if (d && !d.includes('?')) {
      usedDesignators.add(d.toUpperCase());
    }
  }

  const allocDesignator = (prefix: string): string => {
    let n = 1;
    while (usedDesignators.has(`${prefix}${n}`.toUpperCase())) n++;
    const next = `${prefix}${n}`;
    usedDesignators.add(next.toUpperCase());
    return next;
  };

  const unannotatedFinding = scan.findings.find((f) => f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR');
  const operations: Operation[] = [];

  // Deterministic ordering by uniqueId / partNumber so planHash is reproducible
  const unannotatedComps = scan.snapshot.components
    .filter((c) => !c.designator.trim() || c.designator.includes('?'))
    .sort((a, b) => a.uniqueId.localeCompare(b.uniqueId));

  for (let i = 0; i < unannotatedComps.length; i++) {
    const comp = unannotatedComps[i];
    const prefix = inferPrefix(comp.designator, comp.partNumber);
    const after = allocDesignator(prefix);
    operations.push({
      id: `op_${i + 1}`,
      kind: 'assign_designator',
      componentId: comp.uniqueId,
      expectedBefore: comp.designator.trim() || '?',
      after,
      findingId: unannotatedFinding?.findingId ?? 'fnd_unannotated',
    });
  }

  const manualSuggestions: string[] = [];
  for (const f of scan.findings) {
    if (f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR') continue;
    manualSuggestions.push(
      `[${f.severity.toUpperCase()}] ${f.ruleId} (${f.designators.join(', ') || 'board'}): ${f.suggestion}`,
    );
  }

  const now = new Date();
  const ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  const planWithoutHash: Omit<FixPlan, 'planHash'> = {
    schemaVersion: 1,
    planId: generateId('plan'),
    projectId: scan.projectId,
    projectPath: scan.projectPath,
    sourceHash: scan.sourceHash,
    baselineScanId: scan.scanId,
    operations,
    manualSuggestions,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    policyVersion: POLICY_VERSION,
  };

  const plan: FixPlan = {
    ...planWithoutHash,
    planHash: computePlanHash(planWithoutHash),
  };

  store.savePlan(plan);
  store.appendAudit({
    event: 'PLAN_CREATED',
    planId: plan.planId,
    planHash: plan.planHash,
    projectId: plan.projectId,
    baselineScanId: plan.baselineScanId,
    operationCount: plan.operations.length,
    manualSuggestionCount: plan.manualSuggestions.length,
    state: 'AWAITING_APPROVAL',
  });

  return plan;
}
