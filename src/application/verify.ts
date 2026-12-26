// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isGroundNet } from '../analyzer/netParsers.ts';
import type { Severity } from '../analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { isSchematicAdditivePlan } from '../fixer/operations.ts';
import { poseDriftRegressions } from '../fixer/poseDriftGate.ts';
import { WorkflowStore, type FixPlan, type ScanRecord, type VerifyResult } from '../security/approval.ts';
import { verifyDirectoryUnchanged } from '../security/integrity.ts';
import { executeScan, findingFingerprint } from './scan.ts';

const SEVERITY_RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3, critical: 4 };
export type AggregateDeltaClassification = 'regression' | 'improvement' | 'unchanged';
export const classifyAggregateDelta = (beforeTotal: number, afterTotal: number): AggregateDeltaClassification =>
  afterTotal > beforeTotal ? 'regression' : afterTotal < beforeTotal ? 'improvement' : 'unchanged';

export function topologySignature(snapshot: ProjectSnapshot): string[] {
  return snapshot.components
    .map((c) => `${c.uniqueId}|${c.partNumber}|${c.footprint || ''}|${c.value || ''}|${[...c.pins].map((p) => `${p.number}:${p.name}=${p.net || ''}`).sort().join(',')}`)
    .sort();
}

export interface ExecuteVerifyOptions {
  plan: FixPlan; beforeScan: ScanRecord; repairedProjectDir: string; store: WorkflowStore;
  allowedRoots?: string[]; stagingBaseDir?: string; gerberPath?: string;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

type FpEntry = { count: number; total: number; maxSeverity: Severity };
const isTransientGgeId = (id: string) => /^gge\d+$/i.test(id.trim());
const isPcbSyncItem = (item: { ruleName?: string; errorType?: string; explanation?: string }) =>
  /netlist|inconsist|网表|未导入|sync/i.test(`${item.ruleName ?? ''} ${item.errorType ?? ''} ${item.explanation ?? ''}`);

function collectEpcb2Digests(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || !existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak'].includes(ent.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (ent.name.toLowerCase().endsWith('.epcb2')) {
        const rel = relative(rootDir, full).replace(/\\/g, '/').toLowerCase();
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
        out.set(rel, hash);
      }
    }
  };
  try {
    if (statSync(rootDir).isDirectory()) walk(rootDir, 0);
  } catch { /* return empty map on error */ }
  return out;
}

function arePcbFilesUnchanged(sourceDir: string, repairedDir: string): boolean {
  const a = collectEpcb2Digests(sourceDir);
  const b = collectEpcb2Digests(repairedDir);
  if (a.size === 0 || a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function samePinNumberSet(a: ProjectComponent, b: ProjectComponent): boolean {
  if (a.pins.length !== b.pins.length) return false;
  const numsA = a.pins.map((p) => p.number.trim()).sort();
  const numsB = b.pins.map((p) => p.number.trim()).sort();
  return numsA.every((n, i) => n === numsB[i]);
}

export async function executeVerify(options: ExecuteVerifyOptions): Promise<VerifyResult> {
  const { plan, beforeScan, repairedProjectDir, store } = options;
  const sourceCheck = verifyDirectoryUnchanged(plan.projectPath, plan.sourceHash), limitations: string[] = [];
  const incomplete = (afterScanId?: string): VerifyResult => ({
    status: 'INCOMPLETE', sourceUnchanged: sourceCheck.unchanged, beforeScanId: beforeScan.scanId,
    ...(afterScanId ? { afterScanId } : {}), resolved: [], newFindings: [], regressions: [], limitations,
  });

  let afterScan: ScanRecord;
  try {
    afterScan = await executeScan({
      projectPath: repairedProjectDir, store, allowedRoots: options.allowedRoots, enforceAllowedRoots: false, forceRescan: true,
      stagingBaseDir: options.stagingBaseDir, gerberPath: options.gerberPath, snapshotProvider: options.snapshotProvider,
    });
  } catch (err) {
    limitations.push(`Independent re-scan failed: ${err instanceof Error ? err.message : String(err)}`);
    return incomplete();
  }

  const pcbState = afterScan.snapshot.pcbDrcState;
  const badPcb = pcbState === 'error' || pcbState === 'apiFailed' || pcbState === 'unknown' ||
    (pcbState === 'notChecked' && Boolean(afterScan.snapshot.coverage?.boardsTotal && afterScan.snapshot.coverage.boardsScanned === 0));
  if (!afterScan.edaExecuted || badPcb || afterScan.snapshot.schDrcDegraded) {
    limitations.push(`EDA DRC/verification did not complete cleanly (pcbDrcState=${pcbState}, schDrcDegraded=${Boolean(afterScan.snapshot.schDrcDegraded)}, edaExecuted=${afterScan.edaExecuted}).`);
    return incomplete(afterScan.scanId);
  }

  const beforeCompById = new Map(beforeScan.snapshot.components.map((c) => [c.uniqueId, c]));
  const renameMap = new Map<string, string>();
  for (const op of plan.operations) {
    if (op.kind !== 'assign_designator') continue;
    const bc = beforeCompById.get(op.componentId), afterDes = op.after.trim().toUpperCase();
    renameMap.set(op.expectedBefore.trim().toUpperCase(), afterDes);
    if (bc) {
      const lbl = /\?$/.test(bc.designator) ? `${bc.designator}[${bc.partNumber}]` : bc.designator;
      renameMap.set(bc.designator.trim().toUpperCase(), afterDes);
      renameMap.set(lbl.trim().toUpperCase(), afterDes);
    }
  }

  const additive = isSchematicAdditivePlan(plan.operations);
  const stableKey = (f: ScanRecord['findings'][number], mapDes?: (d: string) => string): string => {
    const mapped = mapDes ? f.designators.map(mapDes) : f.designators;
    if (additive && f.componentIds?.length && f.componentIds.every(isTransientGgeId) && mapped.length) {
      return findingFingerprint({ ...f, componentIds: undefined, designators: mapped });
    }
    if (f.ruleId !== 'DFM-UNANNOTATED-DESIGNATOR' && !f.componentIds?.length && mapDes && f.designators.length) {
      return findingFingerprint({ ...f, designators: mapped });
    }
    return f.fingerprint;
  };
  const buildFpMap = (findings: ScanRecord['findings'], mapDes?: (d: string) => string) => {
    const m = new Map<string, FpEntry>();
    for (const f of findings) {
      const fp = stableKey(f, mapDes), total = f.aggregate?.total ?? 1, prev = m.get(fp);
      if (!prev) m.set(fp, { count: 1, total, maxSeverity: f.severity });
      else { prev.count++; prev.total += total; if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[prev.maxSeverity]) prev.maxSeverity = f.severity; }
    }
    return m;
  };

  const beforeMap = buildFpMap(beforeScan.findings, renameMap.size ? (d) => renameMap.get(d.trim().toUpperCase()) ?? d : undefined);
  const afterMap = buildFpMap(afterScan.findings);
  const crossEngineBaseline = beforeScan.snapshot.netlistSource === 'epro2_schema' && afterScan.snapshot.netlistSource !== 'epro2_schema';
  const hasExistingPcb = beforeScan.snapshot.pcbDrcState !== 'empty' && beforeScan.snapshot.pcbDrcState !== 'notChecked';
  const pcbSyncRequired = hasExistingPcb && plan.operations.some((op) => op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup');
  const expectedSyncDelta = pcbSyncRequired
    ? Math.max(0, afterScan.snapshot.pcbDrcItems.filter(isPcbSyncItem).length - beforeScan.snapshot.pcbDrcItems.filter(isPcbSyncItem).length) : 0;
  const pcbFilesByteUnchanged = additive && beforeScan.snapshot.pcbDrcState === 'skipped' && afterScan.snapshot.pcbDrcState !== 'skipped'
    ? arePcbFilesUnchanged(plan.projectPath, repairedProjectDir)
    : false;

  const allowedNewPre = new Set<string>();
  for (const op of plan.operations) {
    if (op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup') {
      allowedNewPre.add(op.newDesignator.trim().toUpperCase());
    }
  }

  const resolved: string[] = [], improvements: string[] = [], newFindings: string[] = [], regressions: string[] = [];
  if (afterScan.formatValidationProblems) regressions.push(`FORMAT_INVALID: 格式校验发现 ${afterScan.formatValidationProblems} 个错误。`);
  // Offline and native collectors expose different fields and coordinate precision.
  if (!(crossEngineBaseline && (pcbFilesByteUnchanged || arePcbFilesUnchanged(plan.projectPath, repairedProjectDir))))
    regressions.push(...poseDriftRegressions(beforeScan.snapshot, afterScan.snapshot));
  for (const [fp, b] of beforeMap.entries()) {
    const a = afterMap.get(fp);
    if (!a) { resolved.push(fp); continue; }
    const isPcb = fp.startsWith('DFM-PCB-DRC-VIOLATION|');
    const effTotal = isPcb && expectedSyncDelta > 0 ? Math.max(b.total, a.total - expectedSyncDelta) : a.total;
    const delta = classifyAggregateDelta(b.total, effTotal);
    if (delta === 'regression') regressions.push(`${fp} (total ${b.total} -> ${a.total})`);
    else if (delta === 'improvement') improvements.push(`${fp} (total ${b.total} -> ${a.total})`);
    else if (isPcb && a.total > b.total && expectedSyncDelta > 0) limitations.push(`PCB DRC increased by ${a.total - b.total} expected schematic-to-PCB netlist sync item(s) because existing PCB was intentionally left untouched.`);
    if (SEVERITY_RANK[a.maxSeverity] > SEVERITY_RANK[b.maxSeverity]) regressions.push(`${fp} (${b.maxSeverity} -> ${a.maxSeverity})`);
    if (a.count > b.count && effTotal === b.total) regressions.push(`${fp} (count ${b.count} -> ${a.count})`);
  }

  for (const fp of afterMap.keys()) {
    if (beforeMap.has(fp)) continue;
    if (fp.startsWith('SYNC-SCH-PCB-COMPONENT|') && pcbSyncRequired && allowedNewPre.size > 0) {
      const matching = afterScan.findings.filter((f) => stableKey(f) === fp);
      const onlyApprovedNew = matching.length > 0 && matching.every(
        (f) => f.designators.length > 0 && f.designators.every((d) => allowedNewPre.has(d.trim().toUpperCase())),
      );
      if (onlyApprovedNew) {
        limitations.push(`Expected schematic-to-PCB sync notice for newly added schematic part(s) (${[...allowedNewPre].join(', ')}) because existing PCB was intentionally left untouched.`);
        continue;
      }
    }
    if (pcbFilesByteUnchanged && (fp.startsWith('DFM-PCB-DRC-VIOLATION|') || fp.startsWith('PCB-UNROUTED-RATLINE|'))) {
      limitations.push(`Pre-existing ${fp} reported by native EasyEDA Pro DRC after offline baseline skipped PCB DRC (verified all .epcb2 files are byte-unchanged).`);
      continue;
    }
    if (fp.startsWith('DFM-PCB-DRC-VIOLATION|') && pcbSyncRequired && afterScan.snapshot.pcbDrcItems.length > 0 && afterScan.snapshot.pcbDrcItems.every(isPcbSyncItem)) {
      limitations.push(`PCB DRC reported ${afterScan.snapshot.pcbDrcItems.length} expected schematic-to-PCB netlist sync item(s) because existing PCB was intentionally left untouched.`);
      continue;
    }
    if (fp.startsWith('ELEC-IC-DECOUPLING-MISSING|') && beforeScan.snapshot.components.length < 6 && afterScan.snapshot.components.length >= 6) {
      const railNets = afterScan.findings.filter((f) => findingFingerprint(f) === fp).flatMap((f) => f.nets ?? []);
      const hadCap = railNets.length > 0 && beforeScan.snapshot.components.some((c) => {
        if (c.addIntoBom === false || !(/^C/i.test(c.designator ?? '') || /\bcap/i.test(`${c.displayName ?? ''} ${c.partNumber ?? ''}`))) return false;
        const nets = c.pins.map((p) => p.net?.trim()).filter((n): n is string => Boolean(n));
        return nets.some(isGroundNet) && nets.some((n) => railNets.includes(n));
      });
      if (!hadCap) { limitations.push(`Pre-existing ${fp} became visible after fix additions brought component count to ${afterScan.snapshot.components.length} (>= 6).`); continue; }
    }
    newFindings.push(fp);
  }

  const seenDes = new Set<string>();
  for (const comp of afterScan.snapshot.components) {
    const d = comp.designator.trim().toUpperCase();
    if (d && !d.includes('?')) { if (seenDes.has(d)) regressions.push(`DUPLICATE_DESIGNATOR:${d}`); seenDes.add(d); }
  }

  const afterById = new Map(afterScan.snapshot.components.map((c) => [c.uniqueId, c]));
  const afterByDes = new Map(afterScan.snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]));
  const isCrossEngineMatch = (cand: ProjectComponent, ref: ProjectComponent): boolean => {
    if (!samePinNumberSet(cand, ref)) return false;
    if (cand.lcscId && ref.lcscId) return cand.lcscId.trim().toUpperCase() === ref.lcscId.trim().toUpperCase();
    return (cand.footprint || '') === (ref.footprint || '');
  };
  const resolveAfter = (id: string, des?: string, part?: string, beforeComp?: ProjectComponent): ProjectComponent | undefined => {
    const byDes = des ? afterByDes.get(des.trim().toUpperCase()) : undefined;
    if (byDes && (!part || byDes.partNumber === part)) return byDes;
    const byId = afterById.get(id);
    if (byId && (!part || byId.partNumber === part)) return byId;
    if (crossEngineBaseline && beforeComp) {
      if (byDes && isCrossEngineMatch(byDes, beforeComp)) return byDes;
      if (byId && isCrossEngineMatch(byId, beforeComp)) return byId;
    }
    return isTransientGgeId(id) ? undefined : (byDes ?? byId);
  };

  const allowedPins = new Set<string>(), allowedNew = new Set<string>(), renamedDes = new Set<string>(), addedPassives: string[] = [];
  for (const op of plan.operations) {
    if (op.kind === 'assign_designator') {
      const up = op.after.toUpperCase(), bc = beforeCompById.get(op.componentId), byDes = afterByDes.get(up);
      renamedDes.add(up);
      const ok = (afterById.get(op.componentId)?.designator.trim().toUpperCase() === up) ||
        (Boolean(byDes) && (!bc || byDes!.partNumber === bc.partNumber) && !(afterScan.snapshot.unannotatedFromSource ?? []).some((u) => u.includes(op.expectedBefore)));
      if (!ok) regressions.push(`OPERATION_NOT_REFLECTED:${op.componentId}:${op.after}`);
    } else if (op.kind === 'ground_exposed_pad') {
      allowedPins.add(`${op.componentId}::${op.pinNumber}`); allowedPins.add(`${op.designator.trim().toUpperCase()}::${op.pinNumber}`);
      const pin = resolveAfter(op.componentId, op.designator, beforeCompById.get(op.componentId)?.partNumber, beforeCompById.get(op.componentId))?.pins.find((p) => p.number === op.pinNumber || p.name.toUpperCase() === op.pinName.toUpperCase());
      if (!pin?.net || !isGroundNet(pin.net)) regressions.push(`OPERATION_NOT_REFLECTED:${op.id}:${op.designator}.${op.pinName}->GND`);
    } else if (op.kind === 'attach_pin_passive') {
      allowedPins.add(`${op.componentId}::${op.pinNumber}`); allowedPins.add(`${op.designator.trim().toUpperCase()}::${op.pinNumber}`);
      allowedNew.add(op.newDesignator.trim().toUpperCase()); addedPassives.push(op.newDesignator);
      const tPin = resolveAfter(op.componentId, op.designator, beforeCompById.get(op.componentId)?.partNumber, beforeCompById.get(op.componentId))?.pins.find((p) => p.number === op.pinNumber || p.name.toUpperCase() === op.pinName.toUpperCase());
      const nc = afterByDes.get(op.newDesignator.trim().toUpperCase()), pinNet = tPin?.net?.trim() || '';
      const railMatch = (net: string) => isGroundNet(op.targetRailNet) ? isGroundNet(net) : net.trim().toUpperCase() === op.targetRailNet.trim().toUpperCase();
      if (!tPin || !pinNet || !nc?.pins.some((p) => p.net.trim() === pinNet) || !nc.pins.some((p) => railMatch(p.net))) {
        regressions.push(`OPERATION_NOT_REFLECTED:${op.id}:${op.designator}.${op.pinName}->${op.newDesignator}->${op.targetRailNet}`);
      }
    } else if (op.kind === 'add_i2c_pullup') {
      allowedNew.add(op.newDesignator.trim().toUpperCase()); addedPassives.push(op.newDesignator);
      const nc = afterByDes.get(op.newDesignator.trim().toUpperCase());
      if (!nc?.pins.some((p) => p.net.trim() === op.targetNet) || !nc.pins.some((p) => p.net.trim().toUpperCase() === op.pullupRailNet.trim().toUpperCase())) {
        regressions.push(`OPERATION_NOT_REFLECTED:${op.id}:${op.targetNet}->${op.newDesignator}->${op.pullupRailNet}`);
      }
    }
  }

  if (!additive) {
    const bt = topologySignature(beforeScan.snapshot), at = topologySignature(afterScan.snapshot);
    if (bt.length !== at.length || bt.some((v, i) => v !== at[i])) regressions.push('TOPOLOGY_CHANGED_UNEXPECTEDLY');
  } else {
    const beforeDesMap = new Map(beforeScan.snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]));
    const matchedAfterIds = new Set<string>();
    const isAllowedPin = (c: ProjectComponent, n: string) => allowedPins.has(`${c.uniqueId}::${n}`) || allowedPins.has(`${c.designator.trim().toUpperCase()}::${n}`);
    for (const bc of beforeScan.snapshot.components) {
      const bcDes = bc.designator.trim().toUpperCase();
      const ac = resolveAfter(bc.uniqueId, renameMap.get(bcDes) ?? bcDes, bc.partNumber, bc) ??
        afterScan.snapshot.components.find((cand) => !matchedAfterIds.has(cand.uniqueId) && renamedDes.has(cand.designator.trim().toUpperCase()) && cand.partNumber === bc.partNumber);
      if (!ac) { regressions.push(`PREEXISTING_COMPONENT_MISSING:${bc.designator}(${bc.uniqueId})`); continue; }
      matchedAfterIds.add(ac.uniqueId);
      const partMismatch = crossEngineBaseline
        ? !isCrossEngineMatch(ac, bc)
        : ac.partNumber !== bc.partNumber;
      if (partMismatch || (ac.footprint || '') !== (bc.footprint || '')) regressions.push(`PREEXISTING_COMPONENT_MUTATED:${bc.designator}`);
      const afterPinMap = new Map(ac.pins.map((p) => [`${p.number}:${p.name}`, p.net || '']));
      for (const bp of bc.pins) {
        if (isAllowedPin(bc, bp.number)) continue;
        const afterNet = afterPinMap.get(`${bp.number}:${bp.name}`);
        if (afterNet !== (bp.net || '')) regressions.push(`UNAPPROVED_PIN_NET_CHANGE:${bc.designator}.${bp.name}(#${bp.number}):${bp.net || 'OPEN'}->${afterNet ?? 'MISSING'}`);
      }
    }
    for (const ac of afterScan.snapshot.components) {
      const d = ac.designator.trim().toUpperCase();
      if (!matchedAfterIds.has(ac.uniqueId) && !beforeDesMap.has(d) && !renamedDes.has(d) && !allowedNew.has(d)) regressions.push(`UNEXPECTED_NEW_COMPONENT:${ac.designator}(${ac.partNumber})`);
    }
  }

  const pcbSyncNote = pcbSyncRequired
    ? `原理图已安全新增 ${addedPassives.length} 颗器件（${addedPassives.join(', ')}），既有 PCB 未被改动；导入嘉立创 EDA 后请点击「设计 → 更新/转换原理图到 PCB」完成新器件布局布线。` : undefined;
  return {
    status: sourceCheck.unchanged && !newFindings.length && !regressions.length ? 'PASS' : 'FAIL',
    sourceUnchanged: sourceCheck.unchanged, beforeScanId: beforeScan.scanId, afterScanId: afterScan.scanId,
    resolved, improvements, newFindings, regressions, limitations, ...(pcbSyncRequired ? { pcbSyncRequired, pcbSyncNote } : {}),
  };
}
