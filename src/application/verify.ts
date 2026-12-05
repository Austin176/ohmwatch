import type { Severity } from '../analyzer/rules.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { verifyDirectoryUnchanged } from '../security/integrity.ts';
import {
  WorkflowStore,
  type FixPlan,
  type ScanRecord,
  type VerifyResult,
} from '../security/approval.ts';
import { executeScan } from './scan.ts';

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function topologySignature(snapshot: ProjectSnapshot): string[] {
  return snapshot.components
    .map((c) => {
      const pins = [...c.pins]
        .map((p) => `${p.number}:${p.name}=${p.net || ''}`)
        .sort()
        .join(',');
      return `${c.uniqueId}|${c.partNumber}|${pins}`;
    })
    .sort();
}

export interface ExecuteVerifyOptions {
  plan: FixPlan;
  beforeScan: ScanRecord;
  repairedProjectDir: string;
  store: WorkflowStore;
  allowedRoots?: string[];
  stagingBaseDir?: string;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

/**
 * Independently re-opens and re-scans the repaired isolated copy (never reusing the
 * mutator's in-memory snapshot), checks source integrity, designator uniqueness,
 * topology invariance, and stable finding fingerprint deltas.
 */
export async function executeVerify(options: ExecuteVerifyOptions): Promise<VerifyResult> {
  const { plan, beforeScan, repairedProjectDir, store } = options;
  const sourceCheck = verifyDirectoryUnchanged(plan.projectPath, plan.sourceHash);
  const limitations: string[] = [];

  let afterScan: ScanRecord;
  try {
    afterScan = await executeScan({
      projectPath: repairedProjectDir,
      store,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: false, // isolated copy lives in program-owned temp workspace
      stagingBaseDir: options.stagingBaseDir,
      snapshotProvider: options.snapshotProvider,
    });
  } catch (err) {
    limitations.push(`Independent re-scan failed: ${err instanceof Error ? err.message : String(err)}`);
    return {
      status: 'INCOMPLETE',
      sourceUnchanged: sourceCheck.unchanged,
      beforeScanId: beforeScan.scanId,
      resolved: [],
      newFindings: [],
      regressions: [],
      limitations,
    };
  }

  if (!afterScan.edaExecuted || afterScan.snapshot.pcbDrcState === 'error' || afterScan.snapshot.pcbDrcState === 'apiFailed') {
    limitations.push('EDA DRC/verification did not complete cleanly (pcbDrcState=error/apiFailed or EDA unavailable).');
    return {
      status: 'INCOMPLETE',
      sourceUnchanged: sourceCheck.unchanged,
      beforeScanId: beforeScan.scanId,
      afterScanId: afterScan.scanId,
      resolved: [],
      newFindings: [],
      regressions: [],
      limitations,
    };
  }

  const beforeMap = new Map<string, Severity>();
  for (const f of beforeScan.findings) {
    beforeMap.set(f.fingerprint, f.severity);
  }
  const afterMap = new Map<string, Severity>();
  for (const f of afterScan.findings) {
    afterMap.set(f.fingerprint, f.severity);
  }

  const resolved: string[] = [];
  for (const fp of beforeMap.keys()) {
    if (!afterMap.has(fp)) resolved.push(fp);
  }

  const newFindings: string[] = [];
  const regressions: string[] = [];
  for (const [fp, afterSev] of afterMap.entries()) {
    if (!beforeMap.has(fp)) {
      newFindings.push(fp);
    } else {
      const beforeSev = beforeMap.get(fp)!;
      if (SEVERITY_RANK[afterSev] > SEVERITY_RANK[beforeSev]) {
        regressions.push(`${fp} (${beforeSev} -> ${afterSev})`);
      }
    }
  }

  // Verify designator uniqueness and target operation completion
  const seenDes = new Set<string>();
  for (const comp of afterScan.snapshot.components) {
    const d = comp.designator.trim().toUpperCase();
    if (d && !d.includes('?')) {
      if (seenDes.has(d)) {
        regressions.push(`DUPLICATE_DESIGNATOR:${d}`);
      }
      seenDes.add(d);
    }
  }

  const afterById = new Map(afterScan.snapshot.components.map((c) => [c.uniqueId, c]));
  const afterByDes = new Map(
    afterScan.snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]),
  );
  for (const op of plan.operations) {
    const compById = afterById.get(op.componentId);
    const matchedById = compById && compById.designator.trim().toUpperCase() === op.after.toUpperCase();
    const matchedByUniqueAfter =
      !compById &&
      afterByDes.has(op.after.toUpperCase()) &&
      !(afterScan.snapshot.unannotatedFromSource ?? []).some((u) => u.includes(op.expectedBefore));
    if (!matchedById && !matchedByUniqueAfter) {
      regressions.push(`OPERATION_NOT_REFLECTED:${op.componentId}:${op.after}`);
    }
  }

  // Verify component/pin/net topology invariance
  const beforeTopo = topologySignature(beforeScan.snapshot);
  const afterTopo = topologySignature(afterScan.snapshot);
  if (beforeTopo.length !== afterTopo.length || beforeTopo.some((v, i) => v !== afterTopo[i])) {
    regressions.push('TOPOLOGY_CHANGED_UNEXPECTEDLY');
  }

  const passed = sourceCheck.unchanged && newFindings.length === 0 && regressions.length === 0;

  return {
    status: passed ? 'PASS' : 'FAIL',
    sourceUnchanged: sourceCheck.unchanged,
    beforeScanId: beforeScan.scanId,
    afterScanId: afterScan.scanId,
    resolved,
    newFindings,
    regressions,
    limitations,
  };
}
