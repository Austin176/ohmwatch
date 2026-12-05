import type { Severity } from '../analyzer/rules.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { verifyDirectoryUnchanged } from '../security/integrity.ts';
import {
  WorkflowStore,
  type FixPlan,
  type ScanRecord,
  type VerifyResult,
} from '../security/approval.ts';
import { executeScan, findingFingerprint } from './scan.ts';

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

// P2-85: Include footprint and value alongside pin/net connectivity so accidental attribute changes are caught
function topologySignature(snapshot: ProjectSnapshot): string[] {
  return snapshot.components
    .map((c) => {
      const pins = [...c.pins]
        .map((p) => `${p.number}:${p.name}=${p.net || ''}`)
        .sort()
        .join(',');
      return `${c.uniqueId}|${c.partNumber}|${c.footprint || ''}|${c.value || ''}|${pins}`;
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

  // P2-84: Treat any silent collector degradation (apiFailed / unknown / schDrcDegraded / uncollected boards) as INCOMPLETE
  const pcbState = afterScan.snapshot.pcbDrcState;
  const badPcbState =
    pcbState === 'error' ||
    pcbState === 'apiFailed' ||
    pcbState === 'unknown' ||
    (pcbState === 'notChecked' &&
      Boolean(afterScan.snapshot.coverage && afterScan.snapshot.coverage.boardsTotal > 0 && afterScan.snapshot.coverage.boardsScanned === 0));
  if (!afterScan.edaExecuted || badPcbState || afterScan.snapshot.schDrcDegraded) {
    limitations.push(
      `EDA DRC/verification did not complete cleanly (pcbDrcState=${pcbState}, schDrcDegraded=${Boolean(afterScan.snapshot.schDrcDegraded)}, edaExecuted=${afterScan.edaExecuted}).`,
    );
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

  // P1-82: Build rename map from approved assign_designator operations so existing findings on renamed
  // components are recognized as the same pre-existing issue rather than falsely flagged as newFindings.
  const beforeCompById = new Map(beforeScan.snapshot.components.map((c) => [c.uniqueId, c]));
  const designatorRenameMap = new Map<string, string>();
  for (const op of plan.operations) {
    if (op.kind !== 'assign_designator') continue;
    const beforeComp = beforeCompById.get(op.componentId);
    const afterDes = op.after.trim().toUpperCase();
    designatorRenameMap.set(op.expectedBefore.trim().toUpperCase(), afterDes);
    if (beforeComp) {
      const label = /\?$/.test(beforeComp.designator)
        ? `${beforeComp.designator}[${beforeComp.partNumber}]`
        : beforeComp.designator;
      designatorRenameMap.set(beforeComp.designator.trim().toUpperCase(), afterDes);
      designatorRenameMap.set(label.trim().toUpperCase(), afterDes);
    }
  }

  // P1-83 (10.2) & P3-86: Track count, aggregate total, and maxSeverity per fingerprint
  // so aggregate DRC improvements (e.g. 6 -> 4) are recorded as `improvements` (PASS) while
  // increases (e.g. 4 -> 6) are flagged as `regressions` (FAIL).
  const addToMap = (
    map: Map<string, { count: number; total: number; maxSeverity: Severity }>,
    fp: string,
    sev: Severity,
    aggTotal: number,
  ): void => {
    const prev = map.get(fp);
    if (!prev) {
      map.set(fp, { count: 1, total: aggTotal, maxSeverity: sev });
    } else {
      prev.count++;
      prev.total += aggTotal;
      if (SEVERITY_RANK[sev] > SEVERITY_RANK[prev.maxSeverity]) {
        prev.maxSeverity = sev;
      }
    }
  };

  const beforeMap = new Map<string, { count: number; total: number; maxSeverity: Severity }>();
  for (const f of beforeScan.findings) {
    const aggTotal = f.aggregate?.total ?? 1;
    if (
      f.ruleId !== 'DFM-UNANNOTATED-DESIGNATOR' &&
      (!f.componentIds || f.componentIds.length === 0) &&
      designatorRenameMap.size > 0 &&
      f.designators.length > 0
    ) {
      const mappedDes = f.designators.map((d) => designatorRenameMap.get(d.trim().toUpperCase()) ?? d);
      const renamedFp = findingFingerprint({ ...f, designators: mappedDes });
      addToMap(beforeMap, renamedFp, f.severity, aggTotal);
    } else {
      addToMap(beforeMap, f.fingerprint, f.severity, aggTotal);
    }
  }
  const afterMap = new Map<string, { count: number; total: number; maxSeverity: Severity }>();
  for (const f of afterScan.findings) {
    addToMap(afterMap, f.fingerprint, f.severity, f.aggregate?.total ?? 1);
  }

  const resolved: string[] = [];
  const improvements: string[] = [];
  const newFindings: string[] = [];
  const regressions: string[] = [];

  for (const [fp, beforeEntry] of beforeMap.entries()) {
    const afterEntry = afterMap.get(fp);
    if (!afterEntry) {
      resolved.push(fp);
      continue;
    }
    if (afterEntry.total > beforeEntry.total) {
      regressions.push(`${fp} (total ${beforeEntry.total} -> ${afterEntry.total})`);
    } else if (afterEntry.total < beforeEntry.total) {
      improvements.push(`${fp} (total ${beforeEntry.total} -> ${afterEntry.total})`);
    }
    if (SEVERITY_RANK[afterEntry.maxSeverity] > SEVERITY_RANK[beforeEntry.maxSeverity]) {
      regressions.push(`${fp} (${beforeEntry.maxSeverity} -> ${afterEntry.maxSeverity})`);
    }
    if (afterEntry.count > beforeEntry.count && afterEntry.total === beforeEntry.total) {
      regressions.push(`${fp} (count ${beforeEntry.count} -> ${afterEntry.count})`);
    }
  }
  for (const fp of afterMap.keys()) {
    if (!beforeMap.has(fp)) {
      newFindings.push(fp);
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
    // P3-87: When falling back to matchedByUniqueAfter, also verify partNumber matches the original component
    const afterCompByDes = afterByDes.get(op.after.toUpperCase());
    const beforeComp = beforeCompById.get(op.componentId);
    const partMatches = !beforeComp || !afterCompByDes || afterCompByDes.partNumber === beforeComp.partNumber;
    const matchedByUniqueAfter =
      !compById &&
      Boolean(afterCompByDes) &&
      partMatches &&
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
    improvements,
    newFindings,
    regressions,
    limitations,
  };
}
