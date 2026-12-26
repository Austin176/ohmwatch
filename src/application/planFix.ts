// SPDX-License-Identifier: AGPL-3.0-only
import { configuredI2cNets, i2cLimits, isActiveI2cPath, maxI2cBusCapPf } from '../analyzer/i2cPullups.ts';
import { EXPOSED_PAD_PIN_RE, inspectUsbCc, isUsbCPort, isGroundNet, isPositivePowerRailNet, parseVoltageFromNetName } from '../analyzer/netParsers.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { loadProjectDatasheetProfilesWithTrust, matchDatasheetProfile } from '../datasheet/specs.ts';
import type { FixOperation, FixOperationKind } from '../fixer/operations.ts';
import { detectDominantSmdPackage, resolvePassivePart, type PassivePackage, type PassiveRole } from '../fixer/passiveCatalog.ts';
import { loadEffectiveBoardPolicy, type BoardPolicy, type BoardPresetName } from '../policy/boardPolicy.ts';
import { computePlanHash, generateId, WorkflowStore, type FixPlan, type Operation, type ScanRecord } from '../security/approval.ts';
import { executeScan, type ExecuteScanOptions } from './scan.ts';

export const POLICY_VERSION = 'v0.7.0-tier1-schematic-safe';

function inferPrefix(designator: string, partNumber: string): string {
  const m = designator.trim().match(/^([A-Za-z]+)\??$/);
  if (m?.[1]) return m[1].toUpperCase();
  if (/res|ohm|^rc\d/i.test(partNumber)) return 'R';
  if (/cap|uf|nf|pf|^cl\d|^cc\d|^c0\d/i.test(partNumber)) return 'C';
  return /led/i.test(partNumber) ? 'LED' : 'U';
}

const sanitizeNetSegment = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'PIN';

function inferUnambiguousI2cPullupRail(snapshot: ProjectSnapshot, i2cNetName: string): { railNet: string; voltage: number } | null {
  const net = snapshot.nets.find((n) => n.name === i2cNetName);
  if (!net) return null;
  const compById = new Map(snapshot.components.map((c) => [c.uniqueId, c]));
  const compByDes = new Map(snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]));
  const rails = new Map<string, number>();

  for (const pinRef of net.pins) {
    const comp = compById.get(pinRef.uniqueId) ?? compByDes.get(pinRef.designator.trim().toUpperCase());
    if (comp && isActiveI2cPath(`${comp.partNumber} ${comp.displayName}`)) return null;
    if (!comp || (!/^U\d+/i.test(comp.designator.trim()) && comp.pins.length < 6)) continue;
    for (const p of comp.pins) {
      if (!p.net || isGroundNet(p.net) || !isPositivePowerRailNet(p.net)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v !== null && v > 0 && v <= 5.5) rails.set(p.net, v);
    }
  }
  if (!rails.size) return null;
  const voltages = [...rails.values()];
  if (Math.max(...voltages) - Math.min(...voltages) > 0.15) return null;
  const [railNet, voltage] = [...rails.entries()].sort((a, b) => a[0].length - b[0].length || a[0].localeCompare(b[0]))[0]!;
  return { railNet, voltage };
}

function findComponentForFinding(snapshot: ProjectSnapshot, finding: ScanRecord['findings'][number]): ProjectComponent | undefined {
  if (finding.componentIds?.length) {
    const byId = snapshot.components.find((c) => finding.componentIds!.includes(c.uniqueId));
    if (byId) return byId;
  }
  if (finding.designators.length) {
    const raw = finding.designators[0]!.replace(/\[.*\]$/, '').trim().toUpperCase();
    return snapshot.components.find((c) => c.designator.trim().toUpperCase() === raw);
  }
  return undefined;
}

export interface ExecutePlanFixOptions {
  scanId?: string; projectPath?: string; store?: WorkflowStore; ttlMs?: number; plannedBy?: string;
  allowedKinds?: FixOperationKind[]; excludeOperationIds?: string[]; preferredPackage?: PassivePackage;
  policy?: BoardPolicy; policyPath?: string; presetName?: BoardPresetName;
  scanOptions?: Omit<ExecuteScanOptions, 'projectPath' | 'store'>;
}

export async function executePlanFix(options: ExecutePlanFixOptions): Promise<FixPlan> {
  const store = options.store ?? new WorkflowStore();
  const loadPolicy = (projectPath?: string) =>
    options.policy ?? loadEffectiveBoardPolicy({ projectPath, explicitPolicyPath: options.policyPath, presetName: options.presetName }).policy;

  let scan: ScanRecord | null = null;
  if (options.scanId) {
    scan = store.getScan(options.scanId);
    if (!scan) throw new Error(`Scan record not found: ${options.scanId}`);
  } else if (options.projectPath) {
    scan = await executeScan({ projectPath: options.projectPath, store, policy: loadPolicy(options.projectPath), ...options.scanOptions });
  } else throw new Error('Either scanId or projectPath must be provided to build a FixPlan.');

  if (scan.snapshot.boards?.length || (scan.snapshot.coverage?.boardsTotal ?? 0) > 1) {
    throw new Error('MULTI_BOARD_FIX_REQUIRES_SELECTION: 请单独扫描需要修复的板，避免按重复位号修改其他板。');
  }
  const effectivePolicy = loadPolicy(scan.projectPath);
  const allowedKindSet = new Set<FixOperationKind>(options.allowedKinds?.length ? options.allowedKinds : effectivePolicy.autofix.allowedKinds);
  const excludedOpIds = new Set((options.excludeOperationIds ?? []).map((id) => id.trim()).filter(Boolean));
  const pkgOverride = options.preferredPackage ?? (effectivePolicy.autofix.preferredPackage !== 'auto' ? effectivePolicy.autofix.preferredPackage : undefined);
  const packageInfo = detectDominantSmdPackage(scan.snapshot, pkgOverride);
  const { placementMode } = effectivePolicy.autofix;
  const i2cPullupRole: PassiveRole = effectivePolicy.autofix.i2cPullupValue === '2.2k' ? 'res_2k2' : 'res_4k7';
  const { trustedProfiles } = loadProjectDatasheetProfilesWithTrust({ projectRootDir: scan.projectPath, store });

  const usedDes = new Set(scan.snapshot.components.map((c) => c.designator.trim()).filter((d) => d && !d.includes('?')).map((d) => d.toUpperCase()));
  const allocDes = (prefix: string): string => {
    let n = 1; while (usedDes.has(`${prefix}${n}`.toUpperCase())) n++;
    const next = `${prefix}${n}`; usedDes.add(next.toUpperCase()); return next;
  };

  const candidates: FixOperation[] = [], coveredFindingIds = new Set<string>();
  let opSeq = 1;
  const nextOpId = () => `op_${opSeq++}`;

  // 1) assign_designator
  const unannotatedFinding = scan.findings.find((f) => f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR');
  const isUnann = (c: ProjectComponent) => !c.designator.trim() || c.designator.includes('?');
  const unannFromSnap = scan.snapshot.components.filter((c) => c.addIntoBom !== false && isUnann(c))
    .map((c) => ({ componentId: c.uniqueId, partNumber: c.partNumber, expectedBefore: c.designator.trim() || '?' }));
  const excluded = scan.snapshot.components.filter((c) => c.addIntoBom === false && isUnann(c))
    .map((c) => ({ componentId: c.uniqueId, reason: 'Add into BOM = no' }));
  const sourceUnann = (scan.snapshot as ProjectSnapshot & { unannotatedSourceComponents?: Array<{ componentId: string; partId: string; designator: string }> }).unannotatedSourceComponents ?? [];
  const seenIds = new Set(unannFromSnap.map((u) => u.componentId));
  const combinedUnann = [
    ...unannFromSnap,
    ...sourceUnann.filter((s) => !seenIds.has(s.componentId) && Boolean(seenIds.add(s.componentId)))
      .map((s) => ({ componentId: s.componentId, partNumber: s.partId, expectedBefore: s.designator || '?' })),
  ].sort((a, b) => a.componentId.localeCompare(b.componentId));

  if (allowedKindSet.has('assign_designator')) {
    for (const comp of combinedUnann) {
      candidates.push({
        id: nextOpId(), kind: 'assign_designator', componentId: comp.componentId, expectedBefore: comp.expectedBefore,
        after: allocDes(inferPrefix(comp.expectedBefore, comp.partNumber)), findingId: unannotatedFinding?.findingId ?? 'fnd_unannotated',
      });
      if (unannotatedFinding) coveredFindingIds.add(unannotatedFinding.findingId);
    }
  }

  const sortedFindings = [...scan.findings].sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.fingerprint.localeCompare(b.fingerprint));

  // 2) ground_exposed_pad
  if (allowedKindSet.has('ground_exposed_pad')) {
    const seenEp = new Set<string>();
    for (const f of sortedFindings) {
      if (f.ruleId !== 'ELEC-IC-UNCONNECTED-POWER') continue;
      const comp = findComponentForFinding(scan.snapshot, f);
      if (!comp?.uniqueId || matchDatasheetProfile(comp, trustedProfiles)?.epConnection !== 'GND') continue;
      const floatingEp = comp.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && !p.net);
      for (const pin of floatingEp) {
        const key = `${comp.uniqueId}:${pin.number}`;
        if (seenEp.has(key)) continue;
        seenEp.add(key);
        candidates.push({ id: nextOpId(), kind: 'ground_exposed_pad', componentId: comp.uniqueId, designator: comp.designator.trim(), pinNumber: pin.number, pinName: pin.name || 'EP', targetNet: 'GND', findingId: f.findingId });
      }
      if (floatingEp.length && !comp.pins.some((p) => !EXPOSED_PAD_PIN_RE.test(p.name) && /^(vcc|vdd|vbat|vin|vbus|gnd|vss|avss|dgnd)$/i.test(p.name) && !p.net)) {
        coveredFindingIds.add(f.findingId);
      }
    }
  }

  // 3) attach_pin_passive
  if (allowedKindSet.has('attach_pin_passive')) {
    const seenPinPassive = new Set<string>();
    const addPinPassive = (comp: ProjectComponent, pin: ProjectComponent['pins'][number], role: PassiveRole, suffix: string, findingId: string, rationale: string, existingNet?: string): boolean => {
      const key = `${comp.uniqueId}:${pin.number}`;
      if (seenPinPassive.has(key)) return false;
      seenPinPassive.add(key);
      const part = resolvePassivePart(role, packageInfo.package), des = comp.designator.trim();
      candidates.push({
        id: nextOpId(), kind: 'attach_pin_passive', componentId: comp.uniqueId, designator: des, pinNumber: pin.number, pinName: pin.name,
        ...(existingNet ? { existingNet } : {}), fallbackNetName: `FIX_${sanitizeNetSegment(des)}_${suffix}`, targetRailNet: 'GND',
        passiveRole: role, newDesignator: allocDes(part.designatorPrefix), part, placementMode, findingId, rationale,
      });
      return true;
    };
    for (const f of sortedFindings) {
      const comp = findComponentForFinding(scan.snapshot, f);
      if (!comp) continue;
      if (f.ruleId === 'DS-STM32-BOOT0-FLOAT' || f.ruleId === 'DS-STM32F4-BOOT0-FLOAT') {
        const pin = comp.pins.find((p) => /^BOOT0$/i.test(p.name) && !p.net);
        if (pin && addPinPassive(comp, pin, 'res_10k', 'BOOT0', f.findingId, 'STM32 BOOT0 经 10kΩ 下拉至 GND，避免上电随机进入 Bootloader')) coveredFindingIds.add(f.findingId);
      } else if (f.ruleId === 'DS-CH340-V3-DECOUPLE') {
        const pin = comp.pins.find((p) => /^V3$/i.test(p.name) && !p.net);
        if (pin && addPinPassive(comp, pin, 'cap_100n', 'V3', f.findingId, 'CH340 5V 供电下 V3 内部 3.3V LDO 经 100nF 退耦至 GND')) coveredFindingIds.add(f.findingId);
      } else if (f.ruleId === 'PROTO-USBC-CC-PULLDOWN') {
        if (f.conclusion !== 'FAIL' || f.reviewStatus !== 'CONFIRMED' || !comp.uniqueId ||
            (f.boardId && f.boardId !== scan.snapshot.boardId) || (f.componentIds?.length && !f.componentIds.includes(comp.uniqueId)) ||
            !f.designators.includes(comp.designator) || !isUsbCPort(comp) ||
            scan.snapshot.components.filter(o => o.uniqueId === comp.uniqueId).length !== 1) continue;
        // Re-check the actual snapshot. No parallel patch on shared, occupied,
        // uncertain or wrong-value branches, even when reading legacy findings.
        const check = inspectUsbCc(comp, scan.snapshot, effectivePolicy.rules.usbcRoleOverride);
        if (!check.canAddRd) continue;
        const missing = check.endpoints.filter(e => e.status === 'missing');
        if (!missing.length || missing.some(e => !f.nets.includes(e.net || comp.designator + '.' + e.pin.name))) continue;
        if (missing.some(e => e.net && scan.snapshot.nets.some(n => n.name === e.net &&
          n.pins.some(p => p.uniqueId !== comp.uniqueId || p.pinNumber !== e.pin.number)))) continue;
        for (const { pin, net } of missing) {
          if (addPinPassive(comp, pin, 'res_5k1', sanitizeNetSegment(pin.name), f.findingId,
            'USB Type-C Sink ' + pin.name + ' 独立经 5.1kΩ 下拉至 GND（USB-C Rd 规范）', net || undefined))
            coveredFindingIds.add(f.findingId);
        }
      }
    }
  }

  // 4) add_i2c_pullup
  if (allowedKindSet.has('add_i2c_pullup') && effectivePolicy.rules.i2cPullupPolicy === 'required') {
    const seenI2c = new Set<string>();
    const oc = effectivePolicy.operatingConditions;
    const sized = configuredI2cNets(oc);
    for (const f of sortedFindings) {
      if (f.ruleId !== 'PROTO-I2C-MISSING-PULLUP' || f.conclusion === 'UNKNOWN') continue;
      const netName = f.nets[0]?.trim();
      if (!netName || seenI2c.has(netName)) continue;
      const inferred = inferUnambiguousI2cPullupRail(scan.snapshot, netName);
      if (!inferred) continue;
      if (sized.has(netName)) {
        const rail = oc?.railVoltages?.[inferred.railNet];
        const range = i2cLimits(oc, netName, rail?.max ?? rail?.nom ?? inferred.voltage);
        const r = i2cPullupRole === 'res_2k2' ? 2200 : 4700;
        const cb = oc?.i2cBusCapPf?.[netName], speed = oc?.i2cBusSpeedKhz?.[netName];
        if (!cb || !speed || cb > maxI2cBusCapPf(speed) || range.status !== 'OK' ||
            r < range.rpMinOhm! || r > range.rpMaxOhm!) continue;
      }
      seenI2c.add(netName);
      const part = resolvePassivePart(i2cPullupRole, packageInfo.package);
      candidates.push({
        id: nextOpId(), kind: 'add_i2c_pullup', targetNet: netName, pullupRailNet: inferred.railNet,
        passiveRole: i2cPullupRole, newDesignator: allocDes(part.designatorPrefix), part, findingId: f.findingId,
        rationale: `I2C 总线 ${netName} 经 ${part.value} 上拉至已确认电源域 ${inferred.railNet} (${inferred.voltage}V)`,
      });
      coveredFindingIds.add(f.findingId);
    }
  }

  const operations: Operation[] = [], activeCovered = new Set<string>();
  for (const op of candidates) {
    if (excludedOpIds.has(op.id)) continue;
    operations.push(op);
    if (coveredFindingIds.has(op.findingId)) activeCovered.add(op.findingId);
  }
  const hasAssign = operations.some((op) => op.kind === 'assign_designator');
  const manualSuggestions = scan.findings
    .filter((f) => !activeCovered.has(f.findingId) && !(f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR' && hasAssign))
    .map((f) => `[${f.severity.toUpperCase()}] ${f.ruleId} (${f.designators.length ? f.designators.join(', ') : f.objectTypes?.join(', ') || f.relatedParts?.join(', ') || 'board'}): ${f.suggestion}`);

  const now = new Date();
  const planWithoutHash: Omit<FixPlan, 'planHash'> = {
    schemaVersion: 1, planId: generateId('plan'), projectId: scan.projectId, projectPath: scan.projectPath,
    sourceHash: scan.sourceHash, baselineScanId: scan.scanId, operations, packageInfo,
    ...(excluded.length ? { excluded } : {}), manualSuggestions,
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + (options.ttlMs ?? 10 * 60 * 1000)).toISOString(),
    policyVersion: POLICY_VERSION, ...(options.plannedBy ? { plannedBy: options.plannedBy } : {}),
  };
  const plan: FixPlan = { ...planWithoutHash, planHash: computePlanHash(planWithoutHash) };
  store.savePlan(plan);
  store.appendAudit({
    event: 'PLAN_CREATED', planId: plan.planId, planHash: plan.planHash, projectId: plan.projectId,
    baselineScanId: plan.baselineScanId, operationCount: plan.operations.length,
    manualSuggestionCount: plan.manualSuggestions.length, package: packageInfo.package, state: 'AWAITING_APPROVAL',
  });
  return plan;
}
