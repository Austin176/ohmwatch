// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  runCrossDatasheetChecks,
} from '../datasheet/specs.ts';
import { applyPolicyWaivers } from '../policy/boardPolicy.ts';
import { runPassiveAndDfmRules } from './passiveAndDfmRules.ts';
import { runPowerAndProtocolRules } from './powerAndProtocolRules.ts';
import type {
  AuditCoverage,
  AuditFinding,
  DeterministicAuditOptions,
} from './types.ts';

// Re-export full public surface for 100% backwards compatibility
export type {
  AuditCoverage,
  AuditFinding,
  DeterministicAuditOptions,
  Severity,
} from './types.ts';
export {
  isCapacitor,
  isTantalumOrElectrolyticCapacitor,
} from './componentClassifiers.ts';
export {
  computeI2cPullupBounds,
  computeLedSeriesResistor,
  extractCapacitorRatedVoltage,
  inferUsbCRole,
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parsePotentialFromNetName,
  parseResistanceOhms,
  parseSupplyRange,
  parseSupplySpec,
  parseVoltageFromNetName,
  type SupplyVoltageSpec,
  type UsbCRole,
} from './netParsers.ts';

const CANVAS_FALLBACK_SKIPPED_RULES = [
  'ELEC-ISOLATED-COMPONENT',
  'ELEC-PASSIVE-SINGLE-ENDED-OPEN',
  'ELEC-POWER-RAIL-SHORT-RESISTOR',
  'ELEC-DIODE-POLARITY-REVERSED',
  'ELEC-POWER-VOLTAGE-RANGE',
  'ELEC-CROSS-VOLTAGE-DOMAIN',
  'DERATE-CAP-VOLTAGE',
  'ELEC-LED-CURRENT-LIMIT',
  'PROTO-I2C-MISSING-PULLUP',
  'ELEC-IC-UNCONNECTED-POWER',
];

/**
 * Non-breaking coverage-aware audit entrypoint: returns both findings and structured
 * coverage blind-spot telemetry (unknown power rails, unparsed supply specs, capacitors without rated voltage).
 */
export function runDeterministicAuditWithCoverage(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): { findings: AuditFinding[]; coverage: AuditCoverage } {
  const findings: AuditFinding[] = [];
  const unknownVoltagePowerNets = new Set<string>();
  const unknownVoltageDevices = new Set<string>();
  const unknownSupplySpecsSet = new Set<string>();
  const unknownCapRatedSet = new Set<string>();
  const unknownMinVoltageSet = new Set<string>();
  const skippedByRule: Record<string, number> = {};
  const bumpSkipped = (ruleId: string): void => {
    skippedByRule[ruleId] = (skippedByRule[ruleId] ?? 0) + 1;
  };

  const {
    profiles,
    trustedProfiles,
    warnings: datasheetLoadWarnings,
  } = loadProjectDatasheetProfilesWithTrust({
    projectRootDir: options?.projectRootDir,
    store: options?.store,
    allowedRoots: options?.allowedRoots,
  });

  const netlistAvailable = snapshot.netlistSource !== 'canvas_fallback';
  const netToComponents = new Map<string, ProjectComponent[]>();

  for (const c of snapshot.components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netToComponents.has(p.net)) netToComponents.set(p.net, []);
      const list = netToComponents.get(p.net)!;
      if (!list.includes(c)) list.push(c);
    }
  }

  // Layer 1a: Type-C, power supply range, cross-voltage domain, capacitor derating/polarity, I2C pull-up, IC power/EP
  runPowerAndProtocolRules({
    snapshot,
    trustedProfiles,
    netToComponents,
    findings,
    unknownVoltagePowerNets,
    unknownVoltageDevices,
    unknownSupplySpecsSet,
    unknownCapRatedSet,
    unknownMinVoltageSet,
    bumpSkipped,
    policy: options?.policy,
  });

  // Layer 1b: LED current limiting, isolated/open passives, power-rail shorting resistors, diode polarity, DFM & DRC
  runPassiveAndDfmRules({
    snapshot,
    netlistAvailable,
    netToComponents,
    findings,
    policy: options?.policy,
    bumpSkipped,
  });

  // Transparent coverage notice for unnamed/non-numeric positive power rails
  if (unknownVoltagePowerNets.size > 0) {
    const netsList = Array.from(unknownVoltagePowerNets).sort();
    findings.push({
      ruleId: 'ELEC-POWER-COVERAGE-NOTICE',
      category: 'electrical',
      severity: 'low',
      title: `电压推断覆盖率提示：${netsList.length} 个电源网络电压未知，相关过压/欠压与跨电压域规则未评估`,
      designators: Array.from(unknownVoltageDevices).sort(),
      nets: netsList,
      evidence: `检测到正电源引脚连接至未包含电压数值的网络（${netsList.join(', ')}），静态命名解析无法确定其电压，因此 ELEC-POWER-VOLTAGE-RANGE 与 ELEC-CROSS-VOLTAGE-DOMAIN 未覆盖这些网络（请勿将未告警视为已验证安全）。`,
      suggestion: '建议采用显式含电压值的电源网络命名（如 +3V3、VCC_5V、VIN_12V），或人工核对上述电源轨电压范围与跨电压域电平兼容。',
      autoFixable: false,
      reviewStatus: 'REVIEW_REQUIRED',
    });
  }

  // Layer 1.5: Cross-datasheet pin, thermal & load specification checks (includes project datasheets/*.json)
  findings.push(...runCrossDatasheetChecks(snapshot, profiles));

  const { activeFindings, waivedFindings } = applyPolicyWaivers(findings, options?.policy);

  if (!netlistAvailable) {
    for (const rid of CANVAS_FALLBACK_SKIPPED_RULES) {
      bumpSkipped(rid);
    }
  }

  const coverage: AuditCoverage = {
    unknownRailNets: Array.from(unknownVoltagePowerNets).sort(),
    unknownSupplySpecs: Array.from(unknownSupplySpecsSet).sort(),
    unknownCapRated: Array.from(unknownCapRatedSet).sort(),
    ...(unknownMinVoltageSet.size > 0 ? { unknownMinVoltage: Array.from(unknownMinVoltageSet).sort() } : {}),
    ...(netlistAvailable
      ? {}
      : {
          netlistUnavailable: true,
          skippedRules: [...CANVAS_FALLBACK_SKIPPED_RULES],
        }),
    ...(Object.keys(skippedByRule).length > 0 ? { skippedByRule } : {}),
    ...(datasheetLoadWarnings.length > 0 ? { datasheetLoadWarnings } : {}),
    ...(waivedFindings.length > 0 ? { waivedFindings } : {}),
  };

  return { findings: activeFindings, coverage };
}

/**
 * Layer 1 deterministic engineering rule engine (backwards-compatible `AuditFinding[]` return).
 */
export function runDeterministicAudit(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): AuditFinding[] {
  return runDeterministicAuditWithCoverage(snapshot, options).findings;
}
