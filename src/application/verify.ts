// SPDX-License-Identifier: AGPL-3.0-only
import type { Severity } from '../analyzer/rules.ts';
import { GROUND_NET_RE } from '../analyzer/netParsers.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { isSchematicAdditivePlan } from '../fixer/operations.ts';

function isGroundNet(net: string): boolean {
  return GROUND_NET_RE.test(net.trim());
}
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

  const additive = isSchematicAdditivePlan(plan.operations);
  const isTransientGgeId = (id: string) => /^gge\d+$/i.test(id.trim());

  // Stable fingerprint normalizer for additive plans where EasyEDA Pro re-numbers
  // transient `ggeN` netlist IDs after inserting new schematic components.
  const stableCompareKey = (
    f: ScanRecord['findings'][number],
    mapDes?: (d: string) => string,
  ): string => {
    const mappedDes = mapDes ? f.designators.map(mapDes) : f.designators;
    const hasOnlyTransientGge =
      Boolean(f.componentIds && f.componentIds.length > 0) &&
      f.componentIds!.every((id) => isTransientGgeId(id));
    if (additive && hasOnlyTransientGge && mappedDes.length > 0) {
      return findingFingerprint({ ...f, componentIds: undefined, designators: mappedDes });
    }
    if (
      f.ruleId !== 'DFM-UNANNOTATED-DESIGNATOR' &&
      (!f.componentIds || f.componentIds.length === 0) &&
      mapDes &&
      f.designators.length > 0
    ) {
      return findingFingerprint({ ...f, designators: mappedDes });
    }
    return f.fingerprint;
  };

  const beforeMap = new Map<string, { count: number; total: number; maxSeverity: Severity }>();
  for (const f of beforeScan.findings) {
    const aggTotal = f.aggregate?.total ?? 1;
    const key = stableCompareKey(
      f,
      designatorRenameMap.size > 0
        ? (d) => designatorRenameMap.get(d.trim().toUpperCase()) ?? d
        : undefined,
    );
    addToMap(beforeMap, key, f.severity, aggTotal);
  }
  const afterMap = new Map<string, { count: number; total: number; maxSeverity: Severity }>();
  for (const f of afterScan.findings) {
    const key = stableCompareKey(f);
    addToMap(afterMap, key, f.severity, f.aggregate?.total ?? 1);
  }

  const hasExistingPcb =
    beforeScan.snapshot.pcbDrcState !== 'empty' &&
    beforeScan.snapshot.pcbDrcState !== 'notChecked';
  const addedPassiveOps = plan.operations.filter(
    (op) => op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup',
  );
  const pcbSyncRequired = hasExistingPcb && addedPassiveOps.length > 0;

  // Count how many PCB DRC items in afterScan are expected schematic-vs-PCB netlist sync mismatches
  const isPcbNetlistSyncItem = (item: { ruleName?: string; errorType?: string; explanation?: string }) =>
    /netlist|inconsist|网表|未导入|sync/i.test(
      `${item.ruleName ?? ''} ${item.errorType ?? ''} ${item.explanation ?? ''}`,
    );
  const beforeSyncPcbCount = beforeScan.snapshot.pcbDrcItems.filter(isPcbNetlistSyncItem).length;
  const afterSyncPcbCount = afterScan.snapshot.pcbDrcItems.filter(isPcbNetlistSyncItem).length;
  const expectedPcbSyncDelta = pcbSyncRequired ? Math.max(0, afterSyncPcbCount - beforeSyncPcbCount) : 0;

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
    const isPcbViolationFp = fp.startsWith('DFM-PCB-DRC-VIOLATION|');
    const effectiveAfterTotal =
      isPcbViolationFp && expectedPcbSyncDelta > 0
        ? Math.max(beforeEntry.total, afterEntry.total - expectedPcbSyncDelta)
        : afterEntry.total;
    if (effectiveAfterTotal > beforeEntry.total) {
      regressions.push(`${fp} (total ${beforeEntry.total} -> ${afterEntry.total})`);
    } else if (afterEntry.total < beforeEntry.total) {
      improvements.push(`${fp} (total ${beforeEntry.total} -> ${afterEntry.total})`);
    } else if (isPcbViolationFp && afterEntry.total > beforeEntry.total && expectedPcbSyncDelta > 0) {
      limitations.push(
        `PCB DRC increased by ${afterEntry.total - beforeEntry.total} expected schematic-to-PCB netlist sync item(s) because existing PCB was intentionally left untouched.`,
      );
    }
    if (SEVERITY_RANK[afterEntry.maxSeverity] > SEVERITY_RANK[beforeEntry.maxSeverity]) {
      regressions.push(`${fp} (${beforeEntry.maxSeverity} -> ${afterEntry.maxSeverity})`);
    }
    if (afterEntry.count > beforeEntry.count && effectiveAfterTotal === beforeEntry.total) {
      regressions.push(`${fp} (count ${beforeEntry.count} -> ${afterEntry.count})`);
    }
  }
  for (const fp of afterMap.keys()) {
    if (!beforeMap.has(fp)) {
      if (
        fp.startsWith('DFM-PCB-DRC-VIOLATION|') &&
        pcbSyncRequired &&
        afterScan.snapshot.pcbDrcItems.length > 0 &&
        afterScan.snapshot.pcbDrcItems.every(isPcbNetlistSyncItem)
      ) {
        limitations.push(
          `PCB DRC reported ${afterScan.snapshot.pcbDrcItems.length} expected schematic-to-PCB netlist sync item(s) because existing PCB was intentionally left untouched.`,
        );
        continue;
      }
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

  // Resolve a pre-existing component in afterScan safely even when EasyEDA Pro shifts transient ggeN IDs
  const resolveAfterComponent = (componentId: string, designator?: string, expectedPartNumber?: string): ProjectComponent | undefined => {
    const byDes = designator ? afterByDes.get(designator.trim().toUpperCase()) : undefined;
    if (byDes && (!expectedPartNumber || byDes.partNumber === expectedPartNumber)) return byDes;
    const byId = afterById.get(componentId);
    if (byId && (!expectedPartNumber || byId.partNumber === expectedPartNumber)) return byId;
    if (isTransientGgeId(componentId)) return undefined;
    return byDes ?? byId;
  };

  // Verify each approved operation took effect in the independent re-scan
  const allowedTargetPinKeys = new Set<string>(); // "uid|DES::pinNum"
  const allowedNewDesignators = new Set<string>();
  const renamedDesignators = new Set<string>();
  const addedPassiveDesignators: string[] = [];

  for (const op of plan.operations) {
    if (op.kind === 'assign_designator') {
      renamedDesignators.add(op.after.trim().toUpperCase());
      const compById = afterById.get(op.componentId);
      const matchedById = compById && compById.designator.trim().toUpperCase() === op.after.toUpperCase();
      // P3-87: When falling back to matchedByUniqueAfter, also verify partNumber matches the original component
      const afterCompByDes = afterByDes.get(op.after.toUpperCase());
      const beforeComp = beforeCompById.get(op.componentId);
      const partMatches = !beforeComp || !afterCompByDes || afterCompByDes.partNumber === beforeComp.partNumber;
      const matchedByUniqueAfter =
        Boolean(afterCompByDes) &&
        partMatches &&
        !(afterScan.snapshot.unannotatedFromSource ?? []).some((u) => u.includes(op.expectedBefore));
      if (!matchedById && !matchedByUniqueAfter) {
        regressions.push(`OPERATION_NOT_REFLECTED:${op.componentId}:${op.after}`);
      }
      continue;
    }

    if (op.kind === 'ground_exposed_pad') {
      allowedTargetPinKeys.add(`${op.componentId}::${op.pinNumber}`);
      allowedTargetPinKeys.add(`${op.designator.trim().toUpperCase()}::${op.pinNumber}`);
      const beforeComp = beforeCompById.get(op.componentId);
      const targetComp = resolveAfterComponent(op.componentId, op.designator, beforeComp?.partNumber);
      const pin = targetComp?.pins.find(
        (p) => p.number === op.pinNumber || p.name.toUpperCase() === op.pinName.toUpperCase(),
      );
      if (!pin || !pin.net || !isGroundNet(pin.net)) {
        regressions.push(`OPERATION_NOT_REFLECTED:${op.id}:${op.designator}.${op.pinName}->GND`);
      }
      continue;
    }

    if (op.kind === 'attach_pin_passive') {
      allowedTargetPinKeys.add(`${op.componentId}::${op.pinNumber}`);
      allowedTargetPinKeys.add(`${op.designator.trim().toUpperCase()}::${op.pinNumber}`);
      allowedNewDesignators.add(op.newDesignator.trim().toUpperCase());
      addedPassiveDesignators.push(op.newDesignator);

      const beforeComp = beforeCompById.get(op.componentId);
      const targetComp = resolveAfterComponent(op.componentId, op.designator, beforeComp?.partNumber);
      const targetPin = targetComp?.pins.find(
        (p) => p.number === op.pinNumber || p.name.toUpperCase() === op.pinName.toUpperCase(),
      );
      const newComp = afterByDes.get(op.newDesignator.trim().toUpperCase());
      const pinNet = targetPin?.net?.trim() || '';
      const railMatch = (net: string) =>
        isGroundNet(op.targetRailNet) ? isGroundNet(net) : net.trim().toUpperCase() === op.targetRailNet.trim().toUpperCase();
      const newCompConnected =
        Boolean(newComp) &&
        Boolean(pinNet) &&
        newComp!.pins.some((p) => p.net.trim() === pinNet) &&
        newComp!.pins.some((p) => railMatch(p.net));
      if (!targetPin || !pinNet || !newCompConnected) {
        regressions.push(
          `OPERATION_NOT_REFLECTED:${op.id}:${op.designator}.${op.pinName}->${op.newDesignator}->${op.targetRailNet}`,
        );
      }
      continue;
    }

    if (op.kind === 'add_i2c_pullup') {
      allowedNewDesignators.add(op.newDesignator.trim().toUpperCase());
      addedPassiveDesignators.push(op.newDesignator);
      const newComp = afterByDes.get(op.newDesignator.trim().toUpperCase());
      const newCompConnected =
        Boolean(newComp) &&
        newComp!.pins.some((p) => p.net.trim() === op.targetNet) &&
        newComp!.pins.some((p) => p.net.trim().toUpperCase() === op.pullupRailNet.trim().toUpperCase());
      if (!newCompConnected) {
        regressions.push(
          `OPERATION_NOT_REFLECTED:${op.id}:${op.targetNet}->${op.newDesignator}->${op.pullupRailNet}`,
        );
      }
    }
  }

  // Verify topology preservation:
  // - Pure designator plans enforce 100% byte-for-byte topology invariance.
  // - Additive Tier-1 schematic plans enforce allowlisted topology diff:
  //   all pre-existing components & non-target pins stay identical, and ONLY approved new passives may appear.
  if (!additive) {
    const beforeTopo = topologySignature(beforeScan.snapshot);
    const afterTopo = topologySignature(afterScan.snapshot);
    if (beforeTopo.length !== afterTopo.length || beforeTopo.some((v, i) => v !== afterTopo[i])) {
      regressions.push('TOPOLOGY_CHANGED_UNEXPECTEDLY');
    }
  } else {
    const beforeDesMap = new Map(
      beforeScan.snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]),
    );
    const matchedAfterIds = new Set<string>();
    const isAllowedPin = (c: ProjectComponent, pinNum: string) =>
      allowedTargetPinKeys.has(`${c.uniqueId}::${pinNum}`) ||
      allowedTargetPinKeys.has(`${c.designator.trim().toUpperCase()}::${pinNum}`);

    for (const bc of beforeScan.snapshot.components) {
      const bcDes = bc.designator.trim().toUpperCase();
      const renamedDes = designatorRenameMap.get(bcDes) ?? bcDes;
      const ac =
        resolveAfterComponent(bc.uniqueId, renamedDes, bc.partNumber) ??
        afterScan.snapshot.components.find(
          (cand) =>
            !matchedAfterIds.has(cand.uniqueId) &&
            renamedDesignators.has(cand.designator.trim().toUpperCase()) &&
            cand.partNumber === bc.partNumber,
        );
      if (!ac) {
        regressions.push(`PREEXISTING_COMPONENT_MISSING:${bc.designator}(${bc.uniqueId})`);
        continue;
      }
      matchedAfterIds.add(ac.uniqueId);
      if (ac.partNumber !== bc.partNumber || (ac.footprint || '') !== (bc.footprint || '')) {
        regressions.push(`PREEXISTING_COMPONENT_MUTATED:${bc.designator}`);
      }
      const afterPinMap = new Map(ac.pins.map((p) => [`${p.number}:${p.name}`, p.net || '']));
      for (const bp of bc.pins) {
        if (isAllowedPin(bc, bp.number)) continue;
        const afterNet = afterPinMap.get(`${bp.number}:${bp.name}`);
        if (afterNet !== (bp.net || '')) {
          regressions.push(
            `UNAPPROVED_PIN_NET_CHANGE:${bc.designator}.${bp.name}(#${bp.number}):${bp.net || 'OPEN'}->${afterNet ?? 'MISSING'}`,
          );
        }
      }
    }

    for (const ac of afterScan.snapshot.components) {
      const acDes = ac.designator.trim().toUpperCase();
      if (matchedAfterIds.has(ac.uniqueId) || beforeDesMap.has(acDes) || renamedDesignators.has(acDes)) {
        continue;
      }
      if (!allowedNewDesignators.has(acDes)) {
        regressions.push(`UNEXPECTED_NEW_COMPONENT:${ac.designator}(${ac.partNumber})`);
      }
    }
  }

  const pcbSyncNote = pcbSyncRequired
    ? `原理图已安全新增 ${addedPassiveDesignators.length} 颗器件（${addedPassiveDesignators.join(', ')}），既有 PCB 未被改动；导入嘉立创 EDA 后请点击「设计 → 更新/转换原理图到 PCB」完成新器件布局布线。`
    : undefined;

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
    ...(pcbSyncRequired ? { pcbSyncRequired, pcbSyncNote } : {}),
  };
}
