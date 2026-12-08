// SPDX-License-Identifier: AGPL-3.0-only
import {
  EXPOSED_PAD_PIN_RE,
  GROUND_NET_RE,
  isPositivePowerRailNet,
  parseVoltageFromNetName,
} from '../analyzer/netParsers.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
} from '../datasheet/specs.ts';
import {
  ALL_FIX_OPERATION_KINDS,
  type FixOperation,
  type FixOperationKind,
} from '../fixer/operations.ts';
import {
  detectDominantSmdPackage,
  resolvePassivePart,
  type PassivePackage,
} from '../fixer/passiveCatalog.ts';
import {
  loadEffectiveBoardPolicy,
  type BoardPolicy,
  type BoardPresetName,
} from '../policy/boardPolicy.ts';
import {
  computePlanHash,
  generateId,
  WorkflowStore,
  type FixPlan,
  type Operation,
  type ScanRecord,
} from '../security/approval.ts';
import { executeScan, type ExecuteScanOptions } from './scan.ts';

export const POLICY_VERSION = 'v0.7.0-tier1-schematic-safe';

function isGroundNet(net: string): boolean {
  return GROUND_NET_RE.test(net.trim());
}

function inferPrefix(designator: string, partNumber: string): string {
  const m = designator.trim().match(/^([A-Za-z]+)\??$/);
  if (m && m[1]) return m[1].toUpperCase();
  if (/res|ohm|^rc\d/i.test(partNumber)) return 'R';
  if (/cap|uf|nf|pf|^cl\d|^cc\d|^c0\d/i.test(partNumber)) return 'C';
  if (/led/i.test(partNumber)) return 'LED';
  return 'U';
}

function sanitizeNetSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'PIN';
}

/**
 * Infers a single unambiguous positive I/O power rail (<= 5.5V) for an I2C net from
 * the active ICs connected to that net. Returns null if zero or multiple conflicting
 * rails exist so OhmWatch never blindly guesses 3.3V on unknown voltage domains.
 */
function inferUnambiguousI2cPullupRail(
  snapshot: ProjectSnapshot,
  i2cNetName: string,
): { railNet: string; voltage: number } | null {
  const net = snapshot.nets.find((n) => n.name === i2cNetName);
  if (!net) return null;

  const compById = new Map(snapshot.components.map((c) => [c.uniqueId, c]));
  const compByDes = new Map(snapshot.components.map((c) => [c.designator.trim().toUpperCase(), c]));

  const candidateRails = new Map<string, number>();
  for (const pinRef of net.pins) {
    const comp =
      compById.get(pinRef.uniqueId) ?? compByDes.get(pinRef.designator.trim().toUpperCase());
    if (!comp) continue;
    // Only inspect ICs (multi-pin active devices, skipping bare headers/connectors)
    if (!/^U\d+/i.test(comp.designator.trim()) && comp.pins.length < 6) continue;

    for (const p of comp.pins) {
      if (!p.net || isGroundNet(p.net)) continue;
      if (!/^(vcc|vdd|vddio|vio|vdd_io|vdda|3v3|\+3v3|5v|\+5v|v_?io|dvdd)/i.test(p.name) && !isPositivePowerRailNet(p.net)) {
        continue;
      }
      if (!isPositivePowerRailNet(p.net)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v === null || v <= 0 || v > 5.5) continue;
      candidateRails.set(p.net, v);
    }
  }

  if (candidateRails.size === 0) return null;

  // All discovered rails must agree on the same nominal voltage domain (within 0.15V)
  const voltages = [...candidateRails.values()];
  const minV = Math.min(...voltages);
  const maxV = Math.max(...voltages);
  if (maxV - minV > 0.15) return null;

  // Prefer canonical shortest rail name (e.g. +3V3 or 3V3 over +3V3_SUB)
  const sortedRails = [...candidateRails.entries()].sort((a, b) => a[0].length - b[0].length || a[0].localeCompare(b[0]));
  return { railNet: sortedRails[0][0], voltage: sortedRails[0][1] };
}

function findComponentForFinding(
  snapshot: ProjectSnapshot,
  finding: ScanRecord['findings'][number],
): ProjectComponent | undefined {
  if (finding.componentIds && finding.componentIds.length > 0) {
    const byId = snapshot.components.find((c) => finding.componentIds!.includes(c.uniqueId));
    if (byId) return byId;
  }
  if (finding.designators.length > 0) {
    const raw = finding.designators[0].replace(/\[.*\]$/, '').trim().toUpperCase();
    return snapshot.components.find((c) => c.designator.trim().toUpperCase() === raw);
  }
  return undefined;
}

export interface ExecutePlanFixOptions {
  scanId?: string;
  projectPath?: string;
  store?: WorkflowStore;
  ttlMs?: number;
  plannedBy?: string;
  allowedKinds?: FixOperationKind[];
  excludeOperationIds?: string[];
  preferredPackage?: PassivePackage;
  policy?: BoardPolicy;
  policyPath?: string;
  presetName?: BoardPresetName;
  scanOptions?: Omit<ExecuteScanOptions, 'projectPath' | 'store'>;
}

/**
 * Deterministically builds a frozen FixPlan from a persisted ScanRecord.
 * V0.7.0 Tier-1 safe policy: allows only zero-break schematic additive operations
 * (`assign_designator`, `ground_exposed_pad`, `attach_pin_passive`, `add_i2c_pullup`)
 * filtered by `allowedKinds` / `excludeOperationIds`. All other electrical, protocol,
 * thermal, and PCB issues remain in `manualSuggestions`.
 */
export async function executePlanFix(options: ExecutePlanFixOptions): Promise<FixPlan> {
  const store = options.store ?? new WorkflowStore();
  let scan: ScanRecord | null = null;

  const resolvedPolicy = options.policy
    ? { policy: options.policy }
    : loadEffectiveBoardPolicy({
        projectPath: options.projectPath,
        explicitPolicyPath: options.policyPath,
        presetName: options.presetName,
      });

  if (options.scanId) {
    scan = store.getScan(options.scanId);
    if (!scan) {
      throw new Error(`Scan record not found: ${options.scanId}`);
    }
  } else if (options.projectPath) {
    scan = await executeScan({
      projectPath: options.projectPath,
      store,
      policy: resolvedPolicy.policy,
      ...options.scanOptions,
    });
  } else {
    throw new Error('Either scanId or projectPath must be provided to build a FixPlan.');
  }

  const effectivePolicy = options.policy
    ? options.policy
    : loadEffectiveBoardPolicy({
        projectPath: scan.projectPath,
        explicitPolicyPath: options.policyPath,
        presetName: options.presetName,
      }).policy;

  // Precedence: explicit CLI flags > BoardPolicy > builtin defaults
  const effectiveAllowedKinds =
    options.allowedKinds && options.allowedKinds.length > 0
      ? options.allowedKinds
      : effectivePolicy.autofix.allowedKinds;
  const allowedKindSet = new Set<FixOperationKind>(effectiveAllowedKinds);
  const excludedOpIds = new Set(
    (options.excludeOperationIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const effectivePkgOverride =
    options.preferredPackage ??
    (effectivePolicy.autofix.preferredPackage !== 'auto'
      ? effectivePolicy.autofix.preferredPackage
      : undefined);
  const packageInfo = detectDominantSmdPackage(scan.snapshot, effectivePkgOverride);
  const placementMode = effectivePolicy.autofix.placementMode;
  const i2cPullupRole = effectivePolicy.autofix.i2cPullupValue === '2.2k' ? 'res_2k2' : 'res_4k7';
  const { trustedProfiles } = loadProjectDatasheetProfilesWithTrust({
    projectRootDir: scan.projectPath,
    store,
  });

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

  const candidates: FixOperation[] = [];
  const coveredFindingIds = new Set<string>();
  let opSeq = 1;
  const nextOpId = () => `op_${opSeq++}`;

  // 1) assign_designator (existing deterministic unannotated allocation)
  const unannotatedFinding = scan.findings.find((f) => f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR');
  const unannotatedFromSnap = scan.snapshot.components
    .filter((c) => c.addIntoBom !== false && (!c.designator.trim() || c.designator.includes('?')))
    .map((c) => ({
      componentId: c.uniqueId,
      partNumber: c.partNumber,
      expectedBefore: c.designator.trim() || '?',
    }));

  const excluded = scan.snapshot.components
    .filter((c) => c.addIntoBom === false && (!c.designator.trim() || c.designator.includes('?')))
    .map((c) => ({ componentId: c.uniqueId, reason: 'Add into BOM = no' }));

  const sourceUnann =
    (
      scan.snapshot as typeof scan.snapshot & {
        unannotatedSourceComponents?: Array<{ componentId: string; partId: string; designator: string }>;
      }
    ).unannotatedSourceComponents ?? [];

  const seenIds = new Set(unannotatedFromSnap.map((u) => u.componentId));
  const combinedUnannotated = [...unannotatedFromSnap];
  for (const s of sourceUnann) {
    if (!seenIds.has(s.componentId)) {
      seenIds.add(s.componentId);
      combinedUnannotated.push({
        componentId: s.componentId,
        partNumber: s.partId,
        expectedBefore: s.designator || '?',
      });
    }
  }
  combinedUnannotated.sort((a, b) => a.componentId.localeCompare(b.componentId));

  if (allowedKindSet.has('assign_designator')) {
    for (const comp of combinedUnannotated) {
      const prefix = inferPrefix(comp.expectedBefore, comp.partNumber);
      const after = allocDesignator(prefix);
      const findingId = unannotatedFinding?.findingId ?? 'fnd_unannotated';
      candidates.push({
        id: nextOpId(),
        kind: 'assign_designator',
        componentId: comp.componentId,
        expectedBefore: comp.expectedBefore,
        after,
        findingId,
      });
      if (unannotatedFinding) coveredFindingIds.add(unannotatedFinding.findingId);
    }
  }

  // Deterministic ordering of non-unannotated findings
  const sortedFindings = [...scan.findings].sort(
    (a, b) => a.ruleId.localeCompare(b.ruleId) || a.fingerprint.localeCompare(b.fingerprint),
  );

  // 2) ground_exposed_pad (ONLY for trusted datasheet-mandated EP -> GND floating pins)
  if (allowedKindSet.has('ground_exposed_pad')) {
    const seenEpKeys = new Set<string>();
    for (const f of sortedFindings) {
      if (f.ruleId !== 'ELEC-IC-UNCONNECTED-POWER') continue;
      const comp = findComponentForFinding(scan.snapshot, f);
      if (!comp || !comp.uniqueId) continue;
      const ds = matchDatasheetProfile(comp, trustedProfiles);
      if (ds?.epConnection !== 'GND') continue;

      const floatingEpPins = comp.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && !p.net);
      for (const pin of floatingEpPins) {
        const key = `${comp.uniqueId}:${pin.number}`;
        if (seenEpKeys.has(key)) continue;
        seenEpKeys.add(key);
        candidates.push({
          id: nextOpId(),
          kind: 'ground_exposed_pad',
          componentId: comp.uniqueId,
          designator: comp.designator.trim(),
          pinNumber: pin.number,
          pinName: pin.name || 'EP',
          targetNet: 'GND',
          findingId: f.findingId,
        });
      }
      // Only mark finding covered if ALL floating pins in that finding were mandated EPs
      const nonEpFloating = comp.pins.filter((p) => !EXPOSED_PAD_PIN_RE.test(p.name) && /^(vcc|vdd|vbat|vin|vbus|gnd|vss|avss|dgnd)$/i.test(p.name) && !p.net);
      if (floatingEpPins.length > 0 && nonEpFloating.length === 0) {
        coveredFindingIds.add(f.findingId);
      }
    }
  }

  // 3) attach_pin_passive (STM32 BOOT0 10k, CH340 V3 100nF, Type-C CC1/CC2 5.1k)
  if (allowedKindSet.has('attach_pin_passive')) {
    const seenPinPassive = new Set<string>();
    for (const f of sortedFindings) {
      if (f.ruleId === 'DS-STM32-BOOT0-FLOAT' || f.ruleId === 'DS-STM32F4-BOOT0-FLOAT') {
        const comp = findComponentForFinding(scan.snapshot, f);
        const pin = comp?.pins.find((p) => /^BOOT0$/i.test(p.name) && !p.net);
        if (!comp || !pin) continue;
        const key = `${comp.uniqueId}:${pin.number}`;
        if (seenPinPassive.has(key)) continue;
        seenPinPassive.add(key);
        const part = resolvePassivePart('res_10k', packageInfo.package);
        const des = comp.designator.trim();
        candidates.push({
          id: nextOpId(),
          kind: 'attach_pin_passive',
          componentId: comp.uniqueId,
          designator: des,
          pinNumber: pin.number,
          pinName: pin.name,
          fallbackNetName: `FIX_${sanitizeNetSegment(des)}_BOOT0`,
          targetRailNet: 'GND',
          passiveRole: 'res_10k',
          newDesignator: allocDesignator(part.designatorPrefix),
          part,
          placementMode,
          findingId: f.findingId,
          rationale: 'STM32 BOOT0 经 10kΩ 下拉至 GND，避免上电随机进入 Bootloader',
        });
        coveredFindingIds.add(f.findingId);
      } else if (f.ruleId === 'DS-CH340-V3-DECOUPLE') {
        const comp = findComponentForFinding(scan.snapshot, f);
        const pin = comp?.pins.find((p) => /^V3$/i.test(p.name) && !p.net);
        if (!comp || !pin) continue;
        const key = `${comp.uniqueId}:${pin.number}`;
        if (seenPinPassive.has(key)) continue;
        seenPinPassive.add(key);
        const part = resolvePassivePart('cap_100n', packageInfo.package);
        const des = comp.designator.trim();
        candidates.push({
          id: nextOpId(),
          kind: 'attach_pin_passive',
          componentId: comp.uniqueId,
          designator: des,
          pinNumber: pin.number,
          pinName: pin.name,
          fallbackNetName: `FIX_${sanitizeNetSegment(des)}_V3`,
          targetRailNet: 'GND',
          passiveRole: 'cap_100n',
          newDesignator: allocDesignator(part.designatorPrefix),
          part,
          placementMode,
          findingId: f.findingId,
          rationale: 'CH340 5V 供电下 V3 内部 3.3V LDO 经 100nF 退耦至 GND',
        });
        coveredFindingIds.add(f.findingId);
      } else if (f.ruleId === 'PROTO-USBC-CC-PULLDOWN') {
        const comp = findComponentForFinding(scan.snapshot, f);
        if (!comp) continue;
        const ccPins = comp.pins.filter((p) => /^CC[12]$/i.test(p.name));
        let addedCount = 0;
        for (const pin of ccPins) {
          const existingNet = pin.net?.trim() || undefined;
          // Skip pins that already have a resistor connecting this net to GND
          if (existingNet) {
            const alreadyPulled = scan.snapshot.components.some(
              (other) =>
                /^R\d+/i.test(other.designator.trim()) &&
                other.pins.some((op) => op.net === existingNet) &&
                other.pins.some((op) => op.net && isGroundNet(op.net)),
            );
            if (alreadyPulled) continue;
          }
          const key = `${comp.uniqueId}:${pin.number}`;
          if (seenPinPassive.has(key)) continue;
          seenPinPassive.add(key);
          const part = resolvePassivePart('res_5k1', packageInfo.package);
          const des = comp.designator.trim();
          candidates.push({
            id: nextOpId(),
            kind: 'attach_pin_passive',
            componentId: comp.uniqueId,
            designator: des,
            pinNumber: pin.number,
            pinName: pin.name,
            ...(existingNet ? { existingNet } : {}),
            fallbackNetName: `FIX_${sanitizeNetSegment(des)}_${sanitizeNetSegment(pin.name)}`,
            targetRailNet: 'GND',
            passiveRole: 'res_5k1',
            newDesignator: allocDesignator(part.designatorPrefix),
            part,
            placementMode,
            findingId: f.findingId,
            rationale: `USB Type-C Sink ${pin.name} 独立经 5.1kΩ 下拉至 GND（USB-C Rd 规范）`,
          });
          addedCount++;
        }
        if (addedCount > 0) coveredFindingIds.add(f.findingId);
      }
    }
  }

  // 4) add_i2c_pullup (ONLY when single unambiguous positive I/O rail <= 5.5V is verified and policy requires on-board pull-ups)
  if (allowedKindSet.has('add_i2c_pullup') && effectivePolicy.rules.i2cPullupPolicy === 'required') {
    const seenI2cNets = new Set<string>();
    for (const f of sortedFindings) {
      if (f.ruleId !== 'PROTO-I2C-MISSING-PULLUP') continue;
      const netName = f.nets[0]?.trim();
      if (!netName || seenI2cNets.has(netName)) continue;
      const inferred = inferUnambiguousI2cPullupRail(scan.snapshot, netName);
      if (!inferred) continue; // Unknown or ambiguous voltage domain -> keep in manualSuggestions!
      seenI2cNets.add(netName);
      const part = resolvePassivePart(i2cPullupRole, packageInfo.package);
      candidates.push({
        id: nextOpId(),
        kind: 'add_i2c_pullup',
        targetNet: netName,
        pullupRailNet: inferred.railNet,
        passiveRole: i2cPullupRole,
        newDesignator: allocDesignator(part.designatorPrefix),
        part,
        findingId: f.findingId,
        rationale: `I2C 总线 ${netName} 经 ${part.value} 上拉至已确认电源域 ${inferred.railNet} (${inferred.voltage}V)`,
      });
      coveredFindingIds.add(f.findingId);
    }
  }

  // Apply explicit --exclude op IDs while re-verifying finding coverage
  const operations: Operation[] = [];
  const activeCoveredFindings = new Set<string>();
  for (const op of candidates) {
    if (excludedOpIds.has(op.id)) continue;
    operations.push(op);
    if (coveredFindingIds.has(op.findingId)) {
      activeCoveredFindings.add(op.findingId);
    }
  }

  const manualSuggestions: string[] = [];
  for (const f of scan.findings) {
    if (activeCoveredFindings.has(f.findingId)) continue;
    if (f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR' && operations.some((op) => op.kind === 'assign_designator')) {
      continue;
    }
    const subject =
      f.designators.length > 0
        ? f.designators.join(', ')
        : f.objectTypes?.join(', ') || f.relatedParts?.join(', ') || 'board';
    manualSuggestions.push(`[${f.severity.toUpperCase()}] ${f.ruleId} (${subject}): ${f.suggestion}`);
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
    packageInfo,
    ...(excluded.length > 0 ? { excluded } : {}),
    manualSuggestions,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    policyVersion: POLICY_VERSION,
    ...(options.plannedBy ? { plannedBy: options.plannedBy } : {}),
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
    package: packageInfo.package,
    state: 'AWAITING_APPROVAL',
  });

  return plan;
}
