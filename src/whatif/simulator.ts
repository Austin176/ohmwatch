// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { buildCircuitContext, type CircuitContext } from '../analyzer/circuitContext.ts';
import {
  isCapacitor,
  isConnectorPlacement,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isLed,
  isPopulated,
  isResistor,
  isTwoPinDiode,
} from '../analyzer/componentClassifiers.ts';
import {
  GROUND_NET_RE,
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parsePassiveValue,
  parseResistanceOhms,
  parseResistorRatedPowerW,
  parseVoltageFromNetName,
} from '../analyzer/netParsers.ts';
import type { CheckConclusion } from '../analyzer/ruleContract.ts';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import type { AuditFinding, DeterministicAuditOptions } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { loadProjectDatasheetProfilesWithTrust, matchDatasheetProfile } from '../datasheet/specs.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type {
  AffectedPathSummary,
  AppliedMutationRecord,
  AuditFindingSummary,
  OperatingPointComparison,
  OperatingPointSnapshot,
  WhatIfAuditDiff,
  WhatIfDnpRole,
  WhatIfMutation,
  WhatIfPreviewOptions,
  WhatIfPreviewRequest,
  WhatIfPreviewResult,
  WhatIfRiskDelta,
} from './types.ts';

const CONCLUSION_RANK: Record<CheckConclusion, number> = {
  NOT_APPLICABLE: 0,
  PASS: 1,
  UNKNOWN: 2,
  RISK: 3,
  FAIL: 4,
};

const RESET_OR_DELAY_NET_RE =
  /(?:^|[_./-])(?:n?rst|reset|nrst|mclr|por|chip_pu|en|enable|delay)(?=$|[_./-]|\d)/i;
const RESET_OR_DELAY_PIN_RE = /^(?:n?rst|reset|mclr|chip_pu|en|enable|shdn)$/i;
const FB_PIN_RE = /^(?:fb|vfb|feedback|adj)$/i;
const VIN_PIN_RE = /^(?:vin|in|vbus|vbat|vdd_?in|vcc_?in)$/i;
const VOUT_PIN_RE = /^(?:vout|out|vdd_?out|vcc_?out)$/i;
const POWER_INPUT_NET_RE = /^(?:\+)?(?:vbus|vin|vbat|dc_?in|pwr_?in|usb_?5v|\d+v\d*[_-]?in)$/i;
const CONNECTOR_DES_RE = /^(?:j|jp|cn|con|conn|p|usb|hdr|fpc|ffc|rj|dc|tb)(\d+|\?|_[a-z0-9_]+)?$/i;
const REGULATOR_TEXT_RE =
  /\b(?:ldo|ams1117|lm1117|xc6206|me6211|rt9013|ht7333|tlv757|tps7|mic52|ap2112|spx3819|lm317|ld1117)\b|线性稳压|低压差/i;

const round = (n: number, digits = 3): number => Number(n.toFixed(digits));
const normDes = (s: string): string => s.trim().toUpperCase();

function otherNet(c: ProjectComponent, net: string): string | null {
  if (c.pins.length !== 2) return null;
  const target = net.trim();
  const hit = c.pins.find((p) => p.net?.trim() && p.net.trim() !== target);
  return hit?.net?.trim() || null;
}

function twoPinNets(c: ProjectComponent): [string, string] | null {
  if (c.pins.length !== 2) return null;
  const a = c.pins[0]?.net?.trim();
  const b = c.pins[1]?.net?.trim();
  if (!a || !b || a === b) return null;
  return [a, b];
}

function isConnectorComp(c: ProjectComponent): boolean {
  return (
    isConnectorPlacement(c.designator, c.footprint ?? '', c) ||
    CONNECTOR_DES_RE.test(c.designator.trim())
  );
}

function isPowerRailNet(net: string, ctx: CircuitContext): boolean {
  const t = net.trim();
  if (!t || GROUND_NET_RE.test(t)) return false;
  return (
    isPositivePowerRailNet(t) ||
    ctx.resolvedRails.has(t) ||
    ctx.resolveNetVoltage(t) !== null ||
    /(?:^|[_-])(?:vin|vout|vbus|vbat|vsys|vcc|vdd|pwr|rail|prot)(?:$|[_-]|\d)/i.test(t)
  );
}

function isLdoComponent(c: ProjectComponent, profile?: DatasheetConstraintProfile): boolean {
  if (profile?.linearRegulator) return true;
  if (profile?.deviceModel === 'ldo') return true;
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  const hasIn = c.pins.some((p) => VIN_PIN_RE.test(p.name.trim()) && p.net?.trim());
  const hasOut = c.pins.some((p) => VOUT_PIN_RE.test(p.name.trim()) && p.net?.trim());
  return (isIcOrActive(c) && hasIn && hasOut && REGULATOR_TEXT_RE.test(text)) || (REGULATOR_TEXT_RE.test(text) && hasIn && hasOut);
}

function isAnyRegulator(c: ProjectComponent, profile?: DatasheetConstraintProfile): boolean {
  if (isLdoComponent(c, profile)) return true;
  if (profile?.deviceModel === 'dcdc' || profile?.deviceModel === 'charger' || profile?.fbVrefV) return true;
  const hasIn = c.pins.some((p) => VIN_PIN_RE.test(p.name.trim()) && p.net?.trim());
  const hasOut = c.pins.some((p) => VOUT_PIN_RE.test(p.name.trim()) && p.net?.trim());
  return isIcOrActive(c) && hasIn && hasOut;
}

/** Deterministic SHA-256 digest of a snapshot for read-only immutability proofs. */
export function computeSnapshotDigest(snapshot: ProjectSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function classifyDnpRole(c: ProjectComponent, ctx: CircuitContext): WhatIfDnpRole {
  if (isFuse(c)) return 'fuse';
  if (isLed(c)) return 'led';
  if (isCapacitor(c)) {
    const nets = twoPinNets(c);
    if (nets) {
      const [a, b] = nets;
      if ((isPowerRailNet(a, ctx) && GROUND_NET_RE.test(b)) || (isPowerRailNet(b, ctx) && GROUND_NET_RE.test(a))) {
        return 'decoupling_capacitor';
      }
    }
  }
  if (isResistor(c)) return 'series_resistor';
  if (isConnectorComp(c)) return 'spare_connector';
  return 'unknown';
}

/**
 * Pure deep-clone mutation applier. Never modifies the input snapshot.
 */
export function applyWhatIfMutations(
  snapshot: ProjectSnapshot,
  mutations: readonly WhatIfMutation[],
  beforeCtx?: CircuitContext,
): { clonedSnapshot: ProjectSnapshot; appliedMutations: AppliedMutationRecord[] } {
  const clonedSnapshot = structuredClone(snapshot);
  const ctx = beforeCtx ?? buildCircuitContext(snapshot, []);
  const appliedMutations: AppliedMutationRecord[] = [];

  for (const mutation of mutations) {
    const targetNorm = normDes(mutation.designator);
    const matching = clonedSnapshot.components.filter((c) => normDes(c.designator) === targetNorm);
    const origMatching = snapshot.components.filter((c) => normDes(c.designator) === targetNorm);

    if (matching.length === 0) {
      appliedMutations.push({
        mutation,
        applied: false,
        status: 'UNKNOWN',
        designator: mutation.designator,
        affectedNets: [],
        note: `未在原快照中找到位号 ${mutation.designator}，无法预演该变更。`,
      });
      continue;
    }

    const comp = matching[0]!;
    const orig = origMatching[0]!;
    const nets = Array.from(new Set(comp.pins.map((p) => p.net?.trim()).filter((n): n is string => Boolean(n))));
    const beforePopulated = isPopulated(orig);

    if (mutation.kind === 'change_value') {
      const isRes = isResistor(comp);
      const isCap = isCapacitor(comp);
      if (!isRes && !isCap) {
        appliedMutations.push({
          mutation,
          applied: false,
          status: 'UNKNOWN',
          designator: comp.designator,
          beforeValue: orig.value,
          beforePopulated,
          afterPopulated: beforePopulated,
          affectedNets: nets,
          note: `位号 ${comp.designator} 不是阻容器件，What-if 改值仅支持电阻/电容。`,
        });
        continue;
      }

      const parsed = parsePassiveValue(isRes ? 'R' : 'C', mutation.newValue);
      if (!parsed) {
        appliedMutations.push({
          mutation,
          applied: false,
          status: 'UNKNOWN',
          designator: comp.designator,
          beforeValue: orig.value,
          beforePopulated,
          afterPopulated: beforePopulated,
          affectedNets: nets,
          note: `新标称值 "${mutation.newValue}" 无法解析为有效${isRes ? '阻值' : '容值'}，标记 UNKNOWN。`,
        });
        continue;
      }

      const nextValue = mutation.newTolerance
        ? `${mutation.newValue.trim()} ${mutation.newTolerance.trim()}`
        : mutation.newValue.trim();

      for (const m of matching) {
        m.value = nextValue;
        m.libraryValue = undefined;
        if (mutation.newRatedVoltage) m.ratedVoltage = mutation.newRatedVoltage.trim();
      }

      appliedMutations.push({
        mutation,
        applied: true,
        status: 'PASS',
        designator: comp.designator,
        beforeValue: orig.value,
        afterValue: nextValue,
        beforePopulated,
        afterPopulated: isPopulated(comp),
        affectedNets: nets,
        note: `内存副本已将 ${comp.designator} 标称值由 ${orig.value ?? '未标注'} 改为 ${nextValue}。`,
      });
      continue;
    }

    // set_dnp
    const setDnp = mutation.dnp ?? true;
    const role = classifyDnpRole(orig, ctx);
    for (const m of matching) {
      if (setDnp) {
        m.addIntoBom = false;
        const base = (m.value ?? '').replace(/\s*\(DNP\)\s*$/i, '').trim();
        m.value = base ? `${base} (DNP)` : 'DNP';
      } else {
        m.addIntoBom = true;
        if (m.value) {
          m.value = m.value.replace(/\s*\(DNP\)\s*$/i, '').replace(/^DNP$/i, '').trim() || undefined;
        }
      }
    }

    appliedMutations.push({
      mutation,
      applied: true,
      status: 'PASS',
      designator: comp.designator,
      dnpRole: role,
      beforeValue: orig.value,
      afterValue: comp.value,
      beforePopulated,
      afterPopulated: isPopulated(comp),
      affectedNets: nets,
      note: setDnp
        ? `内存副本已将 ${comp.designator}（角色=${role}）置为 DNP / 留空。`
        : `内存副本已恢复 ${comp.designator}（角色=${role}）装配状态。`,
    });
  }

  return { clonedSnapshot, appliedMutations };
}

interface PowerTreeState {
  readonly allPowerRails: Set<string>;
  readonly rootRails: Set<string>;
  readonly poweredRails: Set<string>;
  readonly unpoweredRails: Set<string>;
  readonly railToDownstream: Map<string, Set<string>>;
  readonly edges: Array<{ from: string; to: string; via: string; kind: 'fuse' | 'series' | 'regulator' }>;
}

function buildPowerTreeState(
  snapshot: ProjectSnapshot,
  ctx: CircuitContext,
  trustedProfiles: DatasheetConstraintProfile[],
  referenceRootRails?: ReadonlySet<string>,
): PowerTreeState {
  const allPowerRails = new Set<string>();
  for (const c of snapshot.components) {
    for (const p of c.pins) {
      const n = p.net?.trim();
      if (n && isPowerRailNet(n, ctx)) allPowerRails.add(n);
    }
  }
  for (const n of ctx.resolvedRails.keys()) {
    if (!GROUND_NET_RE.test(n)) allPowerRails.add(n);
  }

  const edges: PowerTreeState['edges'] = [];
  const incomingCount = new Map<string, number>();
  const connectorRails = new Set<string>();

  for (const c of snapshot.components) {
    if (!isPopulated(c)) continue;
    if (isConnectorComp(c)) {
      for (const p of c.pins) {
        const n = p.net?.trim();
        if (n && allPowerRails.has(n)) connectorRails.add(n);
      }
    }
  }

  // Regulator VIN -> VOUT edges
  for (const c of snapshot.components) {
    if (!isPopulated(c)) continue;
    const profile = matchDatasheetProfile(c, trustedProfiles);
    if (!isAnyRegulator(c, profile)) continue;
    const vinNets = Array.from(
      new Set(c.pins.filter((p) => VIN_PIN_RE.test(p.name.trim()) && p.net?.trim()).map((p) => p.net.trim())),
    );
    const voutNets = Array.from(
      new Set(c.pins.filter((p) => VOUT_PIN_RE.test(p.name.trim()) && p.net?.trim()).map((p) => p.net.trim())),
    );
    for (const vin of vinNets) {
      if (!allPowerRails.has(vin)) continue;
      for (const vout of voutNets) {
        if (!allPowerRails.has(vout) || vin === vout) continue;
        edges.push({ from: vin, to: vout, via: c.designator, kind: 'regulator' });
        incomingCount.set(vout, (incomingCount.get(vout) ?? 0) + 1);
      }
    }
  }

  // 2-pin series power bridges (fuse, inductor/bead, diode, low-ohm or power-bridging resistor)
  for (const c of snapshot.components) {
    if (!isPopulated(c)) continue;
    const pair = twoPinNets(c);
    if (!pair) continue;
    const [a, b] = pair;
    if (!allPowerRails.has(a) || !allPowerRails.has(b)) continue;

    const isFusePart = isFuse(c);
    const isResBridge = isResistor(c) && ((parseResistanceOhms(c) ?? Infinity) <= 100 || /0[rRΩ]?|jump|fb|feed|pre/i.test(`${c.value ?? ''} ${c.displayName} ${c.description ?? ''}`));
    const isBridge = isFusePart || isInductorOrBead(c) || isTwoPinDiode(c) || isResBridge;
    if (!isBridge) continue;

    let from = a;
    let to = b;
    if (isTwoPinDiode(c)) {
      const anode = c.pins.find((p) => /^(?:a|anode|\+)$/i.test(p.name.trim()))?.net?.trim();
      const cathode = c.pins.find((p) => /^(?:k|c|cathode|-)$/i.test(p.name.trim()))?.net?.trim();
      if (anode && cathode && anode !== cathode) {
        from = anode;
        to = cathode;
      }
    } else {
      const aScore = (connectorRails.has(a) ? 4 : 0) + (POWER_INPUT_NET_RE.test(a) ? 2 : 0);
      const bScore = (connectorRails.has(b) ? 4 : 0) + (POWER_INPUT_NET_RE.test(b) ? 2 : 0);
      if (bScore > aScore) {
        from = b;
        to = a;
      }
    }
    edges.push({ from, to, via: c.designator, kind: isFusePart ? 'fuse' : 'series' });
    incomingCount.set(to, (incomingCount.get(to) ?? 0) + 1);
  }

  const rootRails = new Set<string>();
  if (referenceRootRails) {
    // Re-evaluate which baseline roots still have a populated source after DNP.
    for (const r of referenceRootRails) {
      const hadConnector = connectorRails.has(r);
      const hasAnyPopulated = (ctx.netToComponents.get(r) ?? []).some(isPopulated);
      // If a root was solely fed by a connector that got DNP'd, check if connector still populates it.
      const hadConnectorOnNet = snapshot.components.some(
        (c) => isConnectorComp(c) && c.pins.some((p) => p.net?.trim() === r),
      );
      if (hadConnectorOnNet) {
        if (hadConnector) rootRails.add(r);
      } else if (hasAnyPopulated) {
        rootRails.add(r);
      }
    }
  } else {
    for (const r of allPowerRails) {
      if ((incomingCount.get(r) ?? 0) === 0) rootRails.add(r);
    }
    if (rootRails.size === 0) {
      for (const r of connectorRails) rootRails.add(r);
    }
  }

  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    let set = adj.get(e.from);
    if (!set) adj.set(e.from, (set = new Set()));
    set.add(e.to);
  }

  const poweredRails = new Set<string>();
  const queue = Array.from(rootRails);
  for (const r of queue) poweredRails.add(r);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!poweredRails.has(next)) {
        poweredRails.add(next);
        queue.push(next);
      }
    }
  }

  const unpoweredRails = new Set<string>();
  for (const r of allPowerRails) {
    if (!poweredRails.has(r)) unpoweredRails.add(r);
  }

  return { allPowerRails, rootRails, poweredRails, unpoweredRails, railToDownstream: adj, edges };
}

function compareConclusionsRiskDelta(
  before: CheckConclusion,
  after: CheckConclusion,
): WhatIfRiskDelta {
  if (before === 'UNKNOWN' || after === 'UNKNOWN') return 'UNKNOWN';
  const bRank = CONCLUSION_RANK[before];
  const aRank = CONCLUSION_RANK[after];
  if (aRank > bRank) return 'DEGRADED';
  if (aRank < bRank) return 'IMPROVED';
  return 'UNCHANGED';
}

function computeDelta(
  beforeVal: number | null,
  afterVal: number | null,
  unit?: string,
): { numericDelta: number | null; percentDelta: number | null; unit?: string; summary: string } {
  if (beforeVal === null || afterVal === null || !Number.isFinite(beforeVal) || !Number.isFinite(afterVal)) {
    return { numericDelta: null, percentDelta: null, unit, summary: '存在未知工作点（UNKNOWN），无法计算数值变化量。' };
  }
  const diff = round(afterVal - beforeVal, 4);
  const pct = Math.abs(beforeVal) > 1e-12 ? round(((afterVal - beforeVal) / beforeVal) * 100, 2) : null;
  const sign = diff > 0 ? '+' : '';
  const unitStr = unit ? ` ${unit}` : '';
  const pctStr = pct !== null ? `（${pct > 0 ? '+' : ''}${pct}%）` : '';
  return {
    numericDelta: diff,
    percentDelta: pct,
    unit,
    summary: `${round(beforeVal, 4)}${unitStr} -> ${round(afterVal, 4)}${unitStr}（${sign}${diff}${unitStr}${pctStr}）`,
  };
}

function parseExplicitLedVfV(c: ProjectComponent, options?: WhatIfPreviewOptions): number | null {
  const explicit = options?.ledVfByDesignatorV?.[c.designator] ?? options?.ledVfByDesignatorV?.[normDes(c.designator)];
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  const text = `${c.value ?? ''} ${c.displayName} ${c.description ?? ''}`;
  const m = text.match(/(?:vf|v_f|正向压降)\s*[=:：]?\s*(\d+(?:\.\d+)?)\s*v/i);
  if (m) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > 0 && v < 10) return v;
  }
  if (typeof options?.defaultLedVfV === 'number' && Number.isFinite(options.defaultLedVfV) && options.defaultLedVfV > 0) {
    return options.defaultLedVfV;
  }
  return null;
}

function evaluateVoltageDividers(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  beforeCtx: CircuitContext,
  afterCtx: CircuitContext,
  beforePower: PowerTreeState,
  afterPower: PowerTreeState,
  mutatedDesignators: ReadonlySet<string>,
  trustedProfiles: DatasheetConstraintProfile[],
  options?: WhatIfPreviewOptions,
): { comparisons: OperatingPointComparison[]; paths: AffectedPathSummary[] } {
  const comparisons: OperatingPointComparison[] = [];
  const paths: AffectedPathSummary[] = [];

  // Candidate midpoint nets: any non-rail, non-GND net touched by a mutated resistor
  const candidateMidNets = new Set<string>();
  for (const c of beforeSnap.components) {
    if (!mutatedDesignators.has(normDes(c.designator)) || !isResistor(c)) continue;
    for (const p of c.pins) {
      const n = p.net?.trim();
      if (n && !GROUND_NET_RE.test(n) && !isPowerRailNet(n, beforeCtx)) {
        candidateMidNets.add(n);
      }
    }
  }

  for (const midNet of candidateMidNets) {
    const beforePeers = beforeCtx.netToComponents.get(midNet) ?? [];
    const beforeRes = beforePeers.filter((c) => isResistor(c) && c.pins.length === 2);
    if (beforeRes.length < 2) continue;

    // Identify top resistor (to positive rail) and bottom resistor (to GND)
    let topDes: string | null = null;
    let botDes: string | null = null;
    let topRail: string | null = null;
    for (const r of beforeRes) {
      const other = otherNet(r, midNet);
      if (!other) continue;
      if (GROUND_NET_RE.test(other) && !botDes) {
        botDes = r.designator;
      } else if (isPowerRailNet(other, beforeCtx) && !topDes) {
        topDes = r.designator;
        topRail = other;
      }
    }
    if (!topDes || !botDes || !topRail) continue;

    // Check if midNet is a regulator FB/ADJ node
    const fbReg = beforePeers.find(
      (c) => isIcOrActive(c) && c.pins.some((p) => p.net?.trim() === midNet && FB_PIN_RE.test(p.name.trim())),
    );
    const fbProfile = fbReg ? matchDatasheetProfile(fbReg, trustedProfiles) : undefined;
    const vrefV = fbReg
      ? (options?.vrefByDesignatorV?.[fbReg.designator] ?? fbProfile?.fbVrefV ?? null)
      : null;

    const evalSide = (
      snap: ProjectSnapshot,
      ctx: CircuitContext,
      power: PowerTreeState,
    ): OperatingPointSnapshot => {
      const rTopComp = snap.components.find((c) => normDes(c.designator) === normDes(topDes!));
      const rBotComp = snap.components.find((c) => normDes(c.designator) === normDes(botDes!));
      const topPop = Boolean(rTopComp && isPopulated(rTopComp));
      const botPop = Boolean(rBotComp && isPopulated(rBotComp));

      if (fbReg && vrefV !== null) {
        if (!topPop && !botPop) {
          return { status: 'FAIL', value: null, unit: 'V', summary: `反馈分压 ${topDes}/${botDes} 均留空，${fbReg.designator} FB 引脚悬空失控。` };
        }
        if (!topPop) {
          return { status: 'FAIL', value: null, unit: 'V', summary: `上分压 ${topDes} 留空，FB 被 ${botDes} 拉低至地，稳压器输出将过压跑飞。` };
        }
        if (!botPop) {
          return { status: 'FAIL', value: round(vrefV, 3), unit: 'V', summary: `下分压 ${botDes} 留空，反馈增益退化为 1，输出跌落至 Vref=${vrefV}V。` };
        }
        const rTop = parseResistanceOhms(rTopComp!);
        const rBot = parseResistanceOhms(rBotComp!);
        if (rTop === null || rBot === null || rTop <= 0 || rBot <= 0) {
          return { status: 'UNKNOWN', value: null, unit: 'V', summary: '反馈分压阻值缺失或非法，无法计算输出电压。' };
        }
        const vout = round(vrefV * (1 + rTop / rBot), 3);
        const namedRailV = parseVoltageFromNetName(topRail!);
        const driftPct = namedRailV ? Math.abs(vout - namedRailV) / namedRailV : 0;
        const status: CheckConclusion = namedRailV && driftPct > 0.1 ? 'FAIL' : namedRailV && driftPct > 0.05 ? 'RISK' : 'PASS';
        return {
          status,
          value: vout,
          unit: 'V',
          summary: `Vout = ${vrefV}*(1 + ${rTop}/${rBot}) = ${vout}V` + (namedRailV ? `（目标轨 ${topRail}=${namedRailV}V）` : ''),
          details: { rTopOhm: rTop, rBotOhm: rBot, vrefV, voutV: vout, ratio: round(rBot / (rTop + rBot), 4) },
        };
      }

      const railPowered = power.poweredRails.has(topRail!) || !power.unpoweredRails.has(topRail!);
      const vin = railPowered ? ctx.resolveNetVoltage(topRail!) : 0;

      if (!topPop && !botPop) {
        return { status: 'FAIL', value: null, unit: 'ratio', summary: `分压电阻 ${topDes} 与 ${botDes} 均留空，节点 ${midNet} 悬空。` };
      }
      if (!topPop) {
        return {
          status: 'RISK',
          value: 0,
          unit: vin !== null ? 'V' : 'ratio',
          summary: `上分压 ${topDes} 留空，${midNet} 被 ${botDes} 下拉至 0V（分压比=0）。`,
          details: { ratio: 0, vMidV: 0, topPopulated: false, botPopulated: true },
        };
      }
      if (!botPop) {
        const val = vin !== null ? vin : 1;
        return {
          status: 'FAIL',
          value: val,
          unit: vin !== null ? 'V' : 'ratio',
          summary: `下分压 ${botDes} 留空，${midNet} 直接上拉至 ${topRail}${vin !== null ? `(${vin}V)` : ''}（分压比=1，存在下游过压风险）。`,
          details: { ratio: 1, vMidV: vin, topPopulated: true, botPopulated: false },
        };
      }

      const rTop = parseResistanceOhms(rTopComp!);
      const rBot = parseResistanceOhms(rBotComp!);
      if (rTop === null || rBot === null || rTop < 0 || rBot < 0 || rTop + rBot === 0) {
        return { status: 'UNKNOWN', value: null, unit: 'ratio', summary: `分压阻值解析失败（${topDes}/${botDes}），标记 UNKNOWN。` };
      }
      const ratio = round(rBot / (rTop + rBot), 4);
      if (vin === null) {
        return {
          status: 'UNKNOWN',
          value: ratio,
          unit: 'ratio',
          summary: `分压比 k = ${ratio}（${rBot}Ω / (${rTop}Ω + ${rBot}Ω)），但 ${topRail} 电压未知（Vmid=UNKNOWN）。`,
          details: { rTopOhm: rTop, rBotOhm: rBot, ratio, vMidV: null },
        };
      }
      const vMid = round(vin * ratio, 3);
      // Check if midNet feeds a lower-voltage IC supply domain
      let maxAllowedV: number | null = null;
      for (const peer of ctx.netToComponents.get(midNet) ?? []) {
        if (!isIcOrActive(peer) || !isPopulated(peer)) continue;
        for (const p of peer.pins) {
          if (/^(?:vdd|vcc|vdda|vddio)$/i.test(p.name.trim()) && p.net?.trim()) {
            const v = ctx.resolveNetVoltage(p.net.trim());
            if (v !== null) maxAllowedV = maxAllowedV === null ? v : Math.min(maxAllowedV, v);
          }
        }
      }
      const status: CheckConclusion =
        maxAllowedV !== null && vMid > maxAllowedV + 0.3
          ? 'FAIL'
          : maxAllowedV !== null && vMid > maxAllowedV
            ? 'RISK'
            : 'PASS';
      return {
        status,
        value: vMid,
        unit: 'V',
        summary: `分压比 k=${ratio}，${midNet} 稳态电压 ${vMid}V（输入 ${topRail}=${vin}V` + (maxAllowedV !== null ? `，下游域上限 ${maxAllowedV}V` : '') + '）',
        details: { rTopOhm: rTop, rBotOhm: rBot, ratio, vinV: vin, vMidV: vMid, maxAllowedV },
      };
    };

    const before = evalSide(beforeSnap, beforeCtx, beforePower);
    const after = evalSide(afterSnap, afterCtx, afterPower);
    const unit = after.unit ?? before.unit;
    const riskDelta = compareConclusionsRiskDelta(before.status, after.status);
    const designators = fbReg ? [topDes, botDes, fbReg.designator] : [topDes, botDes];
    const nets = [topRail, midNet, 'GND'];

    comparisons.push({
      kind: 'voltage_divider',
      label: fbReg ? `${fbReg.designator} 反馈分压网络 (${topDes}/${botDes})` : `电阻分压网络 (${topDes}/${botDes} -> ${midNet})`,
      designators,
      nets,
      before,
      after,
      delta: computeDelta(before.value, after.value, unit),
      riskDelta,
      assumptions: '静态直流分压模型，未计入下游输入漏电流或瞬态负载效应。',
    });
    paths.push({
      kind: 'divider',
      nets,
      components: designators,
      impact: `分压工作点变化：${before.summary} -> ${after.summary}`,
    });
  }

  return { comparisons, paths };
}

function evaluateLedBranches(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  beforeCtx: CircuitContext,
  afterCtx: CircuitContext,
  beforePower: PowerTreeState,
  afterPower: PowerTreeState,
  mutatedDesignators: ReadonlySet<string>,
  options?: WhatIfPreviewOptions,
): { comparisons: OperatingPointComparison[]; paths: AffectedPathSummary[] } {
  const comparisons: OperatingPointComparison[] = [];
  const paths: AffectedPathSummary[] = [];
  const handledLeds = new Set<string>();

  for (const led of beforeSnap.components) {
    if (!isLed(led) || led.pins.length !== 2) continue;
    const pair = twoPinNets(led);
    if (!pair) continue;

    // Identify series resistor (if any) on either pin of the LED
    let railNet: string | null = null;
    let gndNet: string | null = null;
    let seriesRes: ProjectComponent | null = null;
    let midNet: string | null = null;

    const [n1, n2] = pair;
    if (isPowerRailNet(n1, beforeCtx) && GROUND_NET_RE.test(n2)) {
      railNet = n1;
      gndNet = n2;
    } else if (isPowerRailNet(n2, beforeCtx) && GROUND_NET_RE.test(n1)) {
      railNet = n2;
      gndNet = n1;
    } else {
      for (const [endNet, otherEnd] of [[n1, n2], [n2, n1]] as const) {
        if (GROUND_NET_RE.test(endNet)) {
          gndNet = endNet;
          midNet = otherEnd;
          const res = (beforeCtx.netToComponents.get(otherEnd) ?? []).find(
            (c) => c !== led && isResistor(c) && c.pins.length === 2 && isPowerRailNet(otherNet(c, otherEnd) ?? '', beforeCtx),
          );
          if (res) {
            seriesRes = res;
            railNet = otherNet(res, otherEnd);
          }
        } else if (isPowerRailNet(endNet, beforeCtx)) {
          railNet = endNet;
          midNet = otherEnd;
          const res = (beforeCtx.netToComponents.get(otherEnd) ?? []).find(
            (c) => c !== led && isResistor(c) && c.pins.length === 2 && GROUND_NET_RE.test(otherNet(c, otherEnd) ?? ''),
          );
          if (res) {
            seriesRes = res;
            gndNet = otherNet(res, otherEnd);
          }
        }
      }
    }

    const touched =
      mutatedDesignators.has(normDes(led.designator)) ||
      (seriesRes !== null && mutatedDesignators.has(normDes(seriesRes.designator))) ||
      (railNet !== null && beforePower.poweredRails.has(railNet) && afterPower.unpoweredRails.has(railNet));
    if (!touched || handledLeds.has(normDes(led.designator))) continue;
    handledLeds.add(normDes(led.designator));

    const explicitVf = parseExplicitLedVfV(led, options);

    const evalLed = (
      snap: ProjectSnapshot,
      ctx: CircuitContext,
      power: PowerTreeState,
    ): { snap: OperatingPointSnapshot; assumedNote?: string } => {
      const ledComp = snap.components.find((c) => normDes(c.designator) === normDes(led.designator));
      const resComp = seriesRes ? snap.components.find((c) => normDes(c.designator) === normDes(seriesRes!.designator)) : undefined;
      const ledPop = Boolean(ledComp && isPopulated(ledComp));
      const resPop = seriesRes ? Boolean(resComp && isPopulated(resComp)) : false;

      if (!ledPop) {
        return {
          snap: {
            status: 'PASS',
            value: 0,
            unit: 'mA',
            summary: `指示灯 ${led.designator} 留空（DNP），支路电流 0 mA，不影响主电路。`,
            details: { currentMa: 0, ledPopulated: false, resistorPopulated: resPop },
          },
        };
      }

      if (railNet && power.unpoweredRails.has(railNet)) {
        return {
          snap: {
            status: 'RISK',
            value: 0,
            unit: 'mA',
            summary: `供电轨 ${railNet} 已断电，LED ${led.designator} 电流降至 0 mA。`,
            details: { currentMa: 0, railPowered: false },
          },
        };
      }

      if (seriesRes && !resPop) {
        return {
          snap: {
            status: 'RISK',
            value: 0,
            unit: 'mA',
            summary: `限流电阻 ${seriesRes.designator} 留空（DNP），LED ${led.designator} 支路断路，电流 0 mA。`,
            details: { currentMa: 0, ledPopulated: true, resistorPopulated: false },
          },
        };
      }

      const vDrive = railNet ? ctx.resolveNetVoltage(railNet) : null;
      if (vDrive === null) {
        return {
          snap: {
            status: 'UNKNOWN',
            value: null,
            unit: 'mA',
            summary: `LED ${led.designator} 驱动电源轨电压未知，无法计算支路电流（UNKNOWN）。`,
          },
        };
      }

      if (!seriesRes) {
        return {
          snap: {
            status: 'FAIL',
            value: null,
            unit: 'mA',
            summary: `LED ${led.designator} 跨接在 ${railNet}(${vDrive}V) 与 ${gndNet} 之间且无限流电阻，存在过流烧毁风险。`,
            details: { vDriveV: vDrive, seriesResistorPresent: false },
          },
        };
      }

      const ohms = parseResistanceOhms(resComp!);
      if (ohms === null || ohms <= 0) {
        return {
          snap: {
            status: 'UNKNOWN',
            value: null,
            unit: 'mA',
            summary: `限流电阻 ${seriesRes.designator} 阻值无法解析或为 0，标记 UNKNOWN。`,
          },
        };
      }

      const vf = explicitVf ?? (vDrive >= 3.3 ? 2.0 : null);
      if (vf === null) {
        return {
          snap: {
            status: 'UNKNOWN',
            value: null,
            unit: 'mA',
            summary: `驱动电压 ${vDrive}V < 3.3V 且未提供 LED 正向压降 Vf，无法可靠判定导通电流（UNKNOWN）。`,
          },
        };
      }

      const assumedNote = explicitVf === null ? '未提供精确 Vf，按常见指示灯 Vf≈2.0V 估算（区间参考 1.8V~3.2V）。' : undefined;
      const currentMa = round(Math.max(0, ((vDrive - vf) / ohms) * 1000), 2);
      const powerMw = round(((currentMa / 1000) ** 2) * ohms * 1000, 2);
      const ratedW = parseResistorRatedPowerW(resComp!)?.watts ?? null;
      const overPower = ratedW !== null && powerMw / 1000 > ratedW;
      const status: CheckConclusion =
        currentMa > 20 || overPower
          ? 'FAIL'
          : currentMa > 15 || currentMa < 0.5
            ? 'RISK'
            : 'PASS';

      return {
        snap: {
          status,
          value: currentMa,
          unit: 'mA',
          summary: `I_LED ≈ ${currentMa} mA（Vdrive=${vDrive}V, Vf=${vf}V, R=${ohms}Ω, P_R=${powerMw}mW）`,
          details: { vDriveV: vDrive, vfV: vf, rOhm: ohms, currentMa, resistorPowerMw: powerMw, ratedResistorW: ratedW },
        },
        assumedNote,
      };
    };

    const beforeEval = evalLed(beforeSnap, beforeCtx, beforePower);
    const afterEval = evalLed(afterSnap, afterCtx, afterPower);
    const designators = seriesRes ? [led.designator, seriesRes.designator] : [led.designator];
    const nets = [railNet, midNet, gndNet].filter((n): n is string => Boolean(n));
    const riskDelta = compareConclusionsRiskDelta(beforeEval.snap.status, afterEval.snap.status);

    comparisons.push({
      kind: 'led_current',
      label: `LED 指示灯电流支路 (${designators.join(' + ')})`,
      designators,
      nets,
      before: beforeEval.snap,
      after: afterEval.snap,
      delta: computeDelta(beforeEval.snap.value, afterEval.snap.value, 'mA'),
      riskDelta,
      assumptions: afterEval.assumedNote ?? beforeEval.assumedNote ?? '简化直流模型 I=(Vdrive-Vf)/R。',
    });
    paths.push({
      kind: 'led_branch',
      nets,
      components: designators,
      impact: `LED 支路工作点变化：${beforeEval.snap.summary} -> ${afterEval.snap.summary}`,
    });
  }

  return { comparisons, paths };
}

function evaluateLdoThermal(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  beforeCtx: CircuitContext,
  afterCtx: CircuitContext,
  beforePower: PowerTreeState,
  afterPower: PowerTreeState,
  mutatedDesignators: ReadonlySet<string>,
  trustedProfiles: DatasheetConstraintProfile[],
  options?: WhatIfPreviewOptions,
): { comparisons: OperatingPointComparison[]; paths: AffectedPathSummary[] } {
  const comparisons: OperatingPointComparison[] = [];
  const paths: AffectedPathSummary[] = [];
  const ambientC = options?.ambientTempC ?? 25;

  for (const c of beforeSnap.components) {
    const profile = matchDatasheetProfile(c, trustedProfiles);
    if (!isLdoComponent(c, profile)) continue;

    const vinPin = c.pins.find((p) => VIN_PIN_RE.test(p.name.trim()) && p.net?.trim());
    const voutPin = c.pins.find((p) => VOUT_PIN_RE.test(p.name.trim()) && p.net?.trim());
    const fbPin = c.pins.find((p) => FB_PIN_RE.test(p.name.trim()) && p.net?.trim());
    const vinNet = vinPin?.net?.trim() ?? null;
    const voutNet = voutPin?.net?.trim() ?? null;
    const fbNet = fbPin?.net?.trim() ?? null;
    if (!vinNet || !voutNet) continue;

    // Detect optional series pre-drop resistor feeding VIN
    const vinSeriesRes = (beforeCtx.netToComponents.get(vinNet) ?? []).find(
      (r) => r !== c && isResistor(r) && r.pins.length === 2 && isPowerRailNet(otherNet(r, vinNet) ?? '', beforeCtx),
    );
    const fbResistors = fbNet
      ? (beforeCtx.netToComponents.get(fbNet) ?? []).filter((r) => isResistor(r) && r.pins.length === 2)
      : [];
    const vinCaps = (beforeCtx.netToComponents.get(vinNet) ?? []).filter((cap) => isCapacitor(cap) && cap.pins.length === 2);

    const touched =
      mutatedDesignators.has(normDes(c.designator)) ||
      (vinSeriesRes !== undefined && mutatedDesignators.has(normDes(vinSeriesRes.designator))) ||
      fbResistors.some((r) => mutatedDesignators.has(normDes(r.designator))) ||
      vinCaps.some((cap) => mutatedDesignators.has(normDes(cap.designator))) ||
      (beforePower.poweredRails.has(vinNet) && afterPower.unpoweredRails.has(vinNet));

    if (!touched) continue;

    const iLoadA =
      options?.ldoLoadCurrentByDesignatorA?.[c.designator] ??
      options?.ldoLoadCurrentByDesignatorA?.[normDes(c.designator)] ??
      profile?.linearRegulator?.assumedLoadCurrentA ??
      null;
    const rThetaJa =
      options?.ldoRThetaJaByDesignator?.[c.designator] ??
      options?.ldoRThetaJaByDesignator?.[normDes(c.designator)] ??
      profile?.linearRegulator?.rThetaJaCPerW ??
      null;
    const minDropoutV = profile?.linearRegulator?.minDropoutV ?? 0.3;

    const evalLdo = (
      snap: ProjectSnapshot,
      ctx: CircuitContext,
      power: PowerTreeState,
    ): OperatingPointSnapshot => {
      const ldoComp = snap.components.find((x) => normDes(x.designator) === normDes(c.designator));
      if (!ldoComp || !isPopulated(ldoComp)) {
        return { status: 'FAIL', value: 0, unit: 'W', summary: `LDO ${c.designator} 留空（DNP），下游轨 ${voutNet} 失电。` };
      }
      if (power.unpoweredRails.has(vinNet)) {
        return {
          status: 'FAIL',
          value: 0,
          unit: 'W',
          summary: `输入轨 ${vinNet} 已断电，LDO ${c.designator} 功耗 0W，下游 ${voutNet} 停止输出。`,
          details: { vinPowered: false, powerLossW: 0 },
        };
      }

      const resolveBridgeSourceVoltage = (startNet: string, visited = new Set<string>()): number | null => {
        if (visited.has(startNet)) return null;
        visited.add(startNet);
        const direct = ctx.resolveNetVoltage(startNet);
        if (direct !== null) return direct;
        for (const e of power.edges) {
          if (e.to === startNet && e.kind !== 'regulator') {
            const v = resolveBridgeSourceVoltage(e.from, visited);
            if (v !== null) return v;
          }
        }
        return null;
      };
      let vinV = resolveBridgeSourceVoltage(vinNet);
      let preDropV = 0;
      if (vinSeriesRes) {
        const srComp = snap.components.find((x) => normDes(x.designator) === normDes(vinSeriesRes.designator));
        if (!srComp || !isPopulated(srComp)) {
          return {
            status: 'FAIL',
            value: 0,
            unit: 'W',
            summary: `前级串联电阻 ${vinSeriesRes.designator} 留空，LDO ${c.designator} 输入失电。`,
            details: { vinPowered: false, powerLossW: 0 },
          };
        }
        const upstreamNet = otherNet(srComp, vinNet);
        const upstreamV = upstreamNet ? resolveBridgeSourceVoltage(upstreamNet) : null;
        const rSeries = parseResistanceOhms(srComp);
        if (upstreamV !== null && rSeries !== null && iLoadA !== null) {
          preDropV = round(iLoadA * rSeries, 3);
          vinV = round(Math.max(0, upstreamV - preDropV), 3);
        }
      }

      // Determine Vout (adjustable FB divider takes precedence if present)
      let voutV: number | null = profile?.linearRegulator?.voutNominal ?? ctx.resolveNetVoltage(voutNet);
      const vrefV = options?.vrefByDesignatorV?.[c.designator] ?? profile?.fbVrefV ?? null;
      if (fbNet && vrefV !== null && fbResistors.length === 2) {
        const rTopOrig = fbResistors.find((r) => !GROUND_NET_RE.test(otherNet(r, fbNet) ?? ''));
        const rBotOrig = fbResistors.find((r) => GROUND_NET_RE.test(otherNet(r, fbNet) ?? ''));
        const rTopComp = rTopOrig ? snap.components.find((x) => normDes(x.designator) === normDes(rTopOrig.designator)) : undefined;
        const rBotComp = rBotOrig ? snap.components.find((x) => normDes(x.designator) === normDes(rBotOrig.designator)) : undefined;
        if (!rTopComp || !isPopulated(rTopComp) || !rBotComp || !isPopulated(rBotComp)) {
          return { status: 'FAIL', value: null, unit: 'W', summary: `LDO ${c.designator} 反馈分压断路，输出电压与热耗失控。` };
        }
        const rTop = parseResistanceOhms(rTopComp);
        const rBot = parseResistanceOhms(rBotComp);
        if (rTop === null || rBot === null || rTop <= 0 || rBot <= 0) {
          return { status: 'UNKNOWN', value: null, unit: 'W', summary: `LDO ${c.designator} 反馈阻值未知，无法计算热耗。` };
        }
        voutV = round(vrefV * (1 + rTop / rBot), 3);
      }

      if (vinV === null || voutV === null || iLoadA === null) {
        return {
          status: 'UNKNOWN',
          value: null,
          unit: 'W',
          summary: `LDO ${c.designator} 缺少必要参数（Vin=${vinV ?? 'UNKNOWN'}, Vout=${voutV ?? 'UNKNOWN'}, Iload=${iLoadA ?? 'UNKNOWN'}），标记 UNKNOWN。`,
        };
      }

      const vDrop = round(vinV - voutV, 3);
      if (vDrop < minDropoutV) {
        return {
          status: 'FAIL',
          value: round(Math.max(0, vDrop) * iLoadA, 3),
          unit: 'W',
          summary: `LDO ${c.designator} 压差不足（Vin=${vinV}V - Vout=${voutV}V = ${vDrop}V < 最小压差 ${minDropoutV}V），稳压跌落。`,
          details: { vinV, voutV, vDropV: vDrop, iLoadA, preDropV },
        };
      }

      const pLossW = round(vDrop * iLoadA, 3);
      if (rThetaJa === null) {
        return {
          status: 'UNKNOWN',
          value: pLossW,
          unit: 'W',
          summary: `LDO ${c.designator} 热耗 P=${pLossW}W（ΔV=${vDrop}V @ ${iLoadA}A），但缺少 RθJA 热阻参数，结温标 UNKNOWN。`,
          details: { vinV, voutV, vDropV: vDrop, iLoadA, powerLossW: pLossW, tjC: null },
        };
      }

      const tjC = round(ambientC + pLossW * rThetaJa, 1);
      const status: CheckConclusion = tjC >= 125 ? 'FAIL' : tjC >= 85 ? 'RISK' : 'PASS';
      return {
        status,
        value: pLossW,
        unit: 'W',
        summary: `P_LDO=${pLossW}W（Vin=${vinV}V, Vout=${voutV}V, I=${iLoadA}A），估算结温 Tj≈${tjC}°C（Ta=${ambientC}°C, RθJA=${rThetaJa}°C/W）`,
        details: { vinV, voutV, vDropV: vDrop, iLoadA, powerLossW: pLossW, rThetaJa, tjC, preDropV },
      };
    };

    const before = evalLdo(beforeSnap, beforeCtx, beforePower);
    const after = evalLdo(afterSnap, afterCtx, afterPower);
    const riskDelta = compareConclusionsRiskDelta(before.status, after.status);
    const designators = [
      c.designator,
      ...(vinSeriesRes ? [vinSeriesRes.designator] : []),
      ...fbResistors.map((r) => r.designator),
    ];
    const nets = [vinNet, voutNet, ...(fbNet ? [fbNet] : [])];

    comparisons.push({
      kind: 'ldo_thermal',
      label: `LDO 稳压器热耗 (${c.designator})`,
      designators,
      nets,
      before,
      after,
      delta: computeDelta(before.value, after.value, 'W'),
      riskDelta,
      assumptions: `稳态线性热耗模型 P=(Vin-Vout)*Iload，Ta=${ambientC}°C。`,
    });
    paths.push({
      kind: 'power_rail',
      nets,
      components: designators,
      impact: `LDO 热耗变化：${before.summary} -> ${after.summary}`,
    });
  }

  return { comparisons, paths };
}

function evaluateRcResetNetworks(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  beforeCtx: CircuitContext,
  mutatedDesignators: ReadonlySet<string>,
): { comparisons: OperatingPointComparison[]; paths: AffectedPathSummary[] } {
  const comparisons: OperatingPointComparison[] = [];
  const paths: AffectedPathSummary[] = [];

  const candidateNets = new Set<string>();
  for (const c of beforeSnap.components) {
    if (!mutatedDesignators.has(normDes(c.designator)) || (!isResistor(c) && !isCapacitor(c))) continue;
    for (const p of c.pins) {
      const n = p.net?.trim();
      if (!n || GROUND_NET_RE.test(n) || isPowerRailNet(n, beforeCtx)) continue;
      const peers = beforeCtx.netToComponents.get(n) ?? [];
      const isResetPin = peers.some(
        (peer) => isIcOrActive(peer) && peer.pins.some((pp) => pp.net?.trim() === n && RESET_OR_DELAY_PIN_RE.test(pp.name.trim())),
      );
      if (RESET_OR_DELAY_NET_RE.test(n) || isResetPin) {
        candidateNets.add(n);
      }
    }
  }

  for (const rcNet of candidateNets) {
    const peers = beforeCtx.netToComponents.get(rcNet) ?? [];
    const rCompOrig = peers.find((c) => isResistor(c) && c.pins.length === 2 && !GROUND_NET_RE.test(otherNet(c, rcNet) ?? ''));
    const cCompOrig = peers.find((c) => isCapacitor(c) && c.pins.length === 2 && GROUND_NET_RE.test(otherNet(c, rcNet) ?? ''));
    if (!rCompOrig || !cCompOrig) continue;

    const evalRc = (snap: ProjectSnapshot): OperatingPointSnapshot => {
      const rComp = snap.components.find((c) => normDes(c.designator) === normDes(rCompOrig.designator));
      const cComp = snap.components.find((c) => normDes(c.designator) === normDes(cCompOrig.designator));
      const rPop = Boolean(rComp && isPopulated(rComp));
      const cPop = Boolean(cComp && isPopulated(cComp));

      if (!rPop) {
        return {
          status: 'FAIL',
          value: null,
          unit: 'ms',
          summary: `上拉/充电电阻 ${rCompOrig.designator} 留空（DNP），复位网络 ${rcNet} 失去上拉通路并悬空。`,
          details: { rPopulated: false, cPopulated: cPop },
        };
      }
      if (!cPop) {
        return {
          status: 'RISK',
          value: 0,
          unit: 'ms',
          summary: `复位电容 ${cCompOrig.designator} 留空（DNP），RC 复位时间常数退化为 0 ms（无上电延时滤波）。`,
          details: { rPopulated: true, cPopulated: false, tauMs: 0 },
        };
      }
      const rOhm = parseResistanceOhms(rComp!);
      const cUf = parseCapacitanceUf(cComp!);
      if (rOhm === null || cUf === null || rOhm <= 0 || cUf <= 0) {
        return {
          status: 'UNKNOWN',
          value: null,
          unit: 'ms',
          summary: `RC 复位网络 ${rcNet} 缺少可解析阻值或容值，时间常数标 UNKNOWN。`,
        };
      }
      // tau (ms) = R (Ω) * C (µF) * 1e-6 (F/µF) * 1e3 (ms/s) = R * C_uF * 1e-3
      const tauMs = round(rOhm * cUf * 1e-3, 4);
      const t70Ms = round(tauMs * 1.2, 4);
      const status: CheckConclusion = tauMs < 0.1 || tauMs > 5000 ? 'RISK' : 'PASS';
      return {
        status,
        value: tauMs,
        unit: 'ms',
        summary: `τ = R*C = ${tauMs} ms（至 70% 阈值约 ${t70Ms} ms；R=${rOhm}Ω, C=${cUf}µF）`,
        details: { rOhm, cUf, tauMs, t70Ms },
      };
    };

    const before = evalRc(beforeSnap);
    const after = evalRc(afterSnap);
    const riskDelta = compareConclusionsRiskDelta(before.status, after.status);
    const designators = [rCompOrig.designator, cCompOrig.designator];
    const pullNet = otherNet(rCompOrig, rcNet);
    const nets = [pullNet, rcNet, 'GND'].filter((n): n is string => Boolean(n));

    comparisons.push({
      kind: 'rc_reset',
      label: `RC 复位/延时时间常数 (${rcNet})`,
      designators,
      nets,
      before,
      after,
      delta: computeDelta(before.value, after.value, 'ms'),
      riskDelta,
      assumptions: '一阶 RC 充电模型 τ = R*C，未计入芯片内部施密特触发器迟滞与输入漏电流。',
    });
    paths.push({
      kind: 'rc_reset',
      nets,
      components: designators,
      impact: `RC 复位时间常数变化：${before.summary} -> ${after.summary}`,
    });
  }

  return { comparisons, paths };
}

function evaluatePowerTreeAndDnpRoles(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  beforeCtx: CircuitContext,
  afterCtx: CircuitContext,
  beforePower: PowerTreeState,
  afterPower: PowerTreeState,
  appliedMutations: readonly AppliedMutationRecord[],
): { comparisons: OperatingPointComparison[]; paths: AffectedPathSummary[]; extraAffectedNets: string[]; extraAffectedComps: string[] } {
  const comparisons: OperatingPointComparison[] = [];
  const paths: AffectedPathSummary[] = [];
  const extraAffectedNets: string[] = [];
  const extraAffectedComps: string[] = [];

  // 1. Power-tree continuity comparison when any powered rail is lost or restored
  const lostRails = Array.from(beforePower.poweredRails).filter((r) => !afterPower.poweredRails.has(r)).sort();
  const restoredRails = Array.from(afterPower.poweredRails).filter((r) => !beforePower.poweredRails.has(r)).sort();

  if (lostRails.length > 0 || restoredRails.length > 0) {
    const unpoweredComps = afterSnap.components
      .filter((c) => isPopulated(c) && c.pins.some((p) => lostRails.includes(p.net?.trim() ?? '')))
      .map((c) => c.designator);
    extraAffectedNets.push(...lostRails, ...restoredRails);
    extraAffectedComps.push(...unpoweredComps);

    const mutDes = appliedMutations.filter((m) => m.applied).map((m) => m.designator);
    const beforeSnapState: OperatingPointSnapshot = {
      status: beforePower.unpoweredRails.size > 0 ? 'RISK' : 'PASS',
      value: beforePower.poweredRails.size,
      unit: 'rails',
      summary: `变更前电源树导通 ${beforePower.poweredRails.size}/${beforePower.allPowerRails.size} 条电源轨。`,
      details: { poweredCount: beforePower.poweredRails.size, totalRails: beforePower.allPowerRails.size },
    };
    const afterSnapState: OperatingPointSnapshot = {
      status: lostRails.length > 0 ? 'FAIL' : 'PASS',
      value: afterPower.poweredRails.size,
      unit: 'rails',
      summary:
        lostRails.length > 0
          ? `电源树通路阻断：${lostRails.join('、')} 失电（受影响下游器件：${unpoweredComps.join('、') || '无'}）。`
          : `电源树恢复导通：${restoredRails.join('、')} 恢复供电。`,
      details: {
        poweredCount: afterPower.poweredRails.size,
        totalRails: afterPower.allPowerRails.size,
        lostRails: lostRails.join(', ') || null,
      },
    };
    comparisons.push({
      kind: 'power_tree_continuity',
      label: '电源树供电通路连续性',
      designators: Array.from(new Set([...mutDes, ...unpoweredComps])),
      nets: Array.from(new Set([...lostRails, ...restoredRails])),
      before: beforeSnapState,
      after: afterSnapState,
      delta: computeDelta(beforePower.poweredRails.size, afterPower.poweredRails.size, 'rails'),
      riskDelta: lostRails.length > 0 ? 'DEGRADED' : 'IMPROVED',
    });
    paths.push({
      kind: 'power_rail',
      nets: lostRails.length > 0 ? lostRails : restoredRails,
      components: Array.from(new Set([...mutDes, ...unpoweredComps])),
      impact: afterSnapState.summary,
    });
  }

  // 2. Decoupling capacitor budget check on rails touched by mutated capacitors
  const decouplingRails = new Set<string>();
  for (const rec of appliedMutations) {
    if (!rec.applied) continue;
    const orig = beforeSnap.components.find((c) => normDes(c.designator) === normDes(rec.designator));
    if (!orig || !isCapacitor(orig)) continue;
    const pair = twoPinNets(orig);
    if (!pair) continue;
    const [a, b] = pair;
    if (isPowerRailNet(a, beforeCtx) && GROUND_NET_RE.test(b)) decouplingRails.add(a);
    else if (isPowerRailNet(b, beforeCtx) && GROUND_NET_RE.test(a)) decouplingRails.add(b);
  }

  for (const rail of decouplingRails) {
    const calcDecoupling = (ctx: CircuitContext) => {
      const caps = (ctx.netToComponents.get(rail) ?? []).filter((c) => {
        if (!isPopulated(c) || !isCapacitor(c)) return false;
        const other = otherNet(c, rail);
        return Boolean(other && GROUND_NET_RE.test(other));
      });
      let totalUf = 0;
      let hasUnknownCap = false;
      for (const cap of caps) {
        const uf = parseCapacitanceUf(cap);
        if (uf === null) hasUnknownCap = true;
        else totalUf += uf;
      }
      const activeIcs = (ctx.netToComponents.get(rail) ?? []).filter((c) => isPopulated(c) && isIcOrActive(c));
      return { caps, totalUf: round(totalUf, 6), hasUnknownCap, activeIcDes: activeIcs.map((i) => i.designator) };
    };

    const b = calcDecoupling(beforeCtx);
    const a = calcDecoupling(afterCtx);
    const beforeStatus: CheckConclusion =
      b.caps.length === 0 && b.activeIcDes.length > 0 ? 'FAIL' : b.hasUnknownCap ? 'UNKNOWN' : 'PASS';
    const afterStatus: CheckConclusion =
      a.caps.length === 0 && a.activeIcDes.length > 0
        ? 'FAIL'
        : a.hasUnknownCap
          ? 'UNKNOWN'
          : b.totalUf > 0 && a.totalUf < b.totalUf * 0.5
            ? 'RISK'
            : 'PASS';

    const riskDelta: WhatIfRiskDelta =
      afterStatus === 'FAIL' && beforeStatus !== 'FAIL'
        ? 'DEGRADED'
        : afterStatus === 'RISK' && beforeStatus === 'PASS'
          ? 'DEGRADED'
          : beforeStatus === 'FAIL' && afterStatus === 'PASS'
            ? 'IMPROVED'
            : compareConclusionsRiskDelta(beforeStatus, afterStatus);

    const involvedDes = Array.from(
      new Set([...b.caps.map((c) => c.designator), ...a.caps.map((c) => c.designator), ...a.activeIcDes]),
    );
    comparisons.push({
      kind: 'decoupling_budget',
      label: `电源轨 ${rail} 去耦电容裕量`,
      designators: involvedDes,
      nets: [rail, 'GND'],
      before: {
        status: beforeStatus,
        value: b.hasUnknownCap ? null : b.totalUf,
        unit: 'uF',
        summary: `已装去耦电容 ${b.caps.length} 颗，标称总容值 ${b.hasUnknownCap ? 'UNKNOWN' : `${b.totalUf} µF`}。`,
        details: { capCount: b.caps.length, totalUf: b.hasUnknownCap ? null : b.totalUf, activeIcCount: b.activeIcDes.length },
      },
      after: {
        status: afterStatus,
        value: a.hasUnknownCap ? null : a.totalUf,
        unit: 'uF',
        summary:
          a.caps.length === 0 && a.activeIcDes.length > 0
            ? `已装去耦电容降至 0 颗，轨上仍有有源器件 ${a.activeIcDes.join('、')}，高频退耦缺失。`
            : `已装去耦电容 ${a.caps.length} 颗，标称总容值 ${a.hasUnknownCap ? 'UNKNOWN' : `${a.totalUf} µF`}。`,
        details: { capCount: a.caps.length, totalUf: a.hasUnknownCap ? null : a.totalUf, activeIcCount: a.activeIcDes.length },
      },
      delta: computeDelta(b.hasUnknownCap ? null : b.totalUf, a.hasUnknownCap ? null : a.totalUf, 'uF'),
      riskDelta,
      assumptions: '仅统计标称容值之和，未计入直流偏压衰减与寄生 ESL/ESR。',
    });
    paths.push({
      kind: 'decoupling',
      nets: [rail, 'GND'],
      components: involvedDes,
      impact: `去耦容量变化：${b.totalUf}µF (${b.caps.length}颗) -> ${a.totalUf}µF (${a.caps.length}颗)`,
    });
  }

  // 3. Spare connector DNP evaluation
  for (const rec of appliedMutations) {
    if (!rec.applied || rec.mutation.kind !== 'set_dnp' || rec.dnpRole !== 'spare_connector') continue;
    const isDnp = rec.mutation.dnp ?? true;
    if (!isDnp) continue;

    const powerCut = lostRails.some((r) => rec.affectedNets.includes(r));
    const signalNets = rec.affectedNets.filter((n) => !GROUND_NET_RE.test(n) && !isPowerRailNet(n, beforeCtx));
    const status: CheckConclusion = powerCut ? 'FAIL' : 'PASS';
    const riskDelta: WhatIfRiskDelta = powerCut ? 'DEGRADED' : 'UNCHANGED';
    comparisons.push({
      kind: 'spare_interface_dnp',
      label: `接口连接器留空评估 (${rec.designator})`,
      designators: [rec.designator],
      nets: rec.affectedNets,
      before: {
        status: 'PASS',
        value: rec.affectedNets.length,
        unit: 'nets',
        summary: `接口 ${rec.designator} 已装配，连接 ${rec.affectedNets.length} 条网络。`,
      },
      after: {
        status,
        value: 0,
        unit: 'nets',
        summary: powerCut
          ? `连接器 ${rec.designator} 为主供电入口，留空导致电源轨 ${lostRails.join('、')} 断电。`
          : `备用/扩展接口 ${rec.designator} 留空（DNP），不影响主电源树与板内闭环` +
            (signalNets.length ? `（外部悬空引脚网络：${signalNets.join('、')}）` : '') +
            '。',
      },
      delta: {
        numericDelta: -rec.affectedNets.length,
        percentDelta: rec.affectedNets.length > 0 ? -100 : 0,
        unit: 'nets',
        summary: powerCut ? '供电入口中断' : '备用接口安全留空（无主回路阻断）',
      },
      riskDelta,
    });
    paths.push({
      kind: 'interface',
      nets: rec.affectedNets,
      components: [rec.designator],
      impact: powerCut ? '主供电入口连接器留空导致断电' : '备用接口留空，主功能路径未受破坏',
    });
  }

  return { comparisons, paths, extraAffectedNets, extraAffectedComps };
}

function findingFingerprint(f: AuditFinding): string {
  const des = [...f.designators].sort().join(',');
  const nets = [...f.nets].sort().join(',');
  return `${f.ruleId}::${des}::${nets}::${f.severity}`;
}

function toFindingSummary(f: AuditFinding): AuditFindingSummary {
  return {
    ruleId: f.ruleId,
    severity: f.severity,
    conclusion: f.conclusion ?? 'RISK',
    title: f.title,
    designators: f.designators,
    nets: f.nets,
  };
}

function diffDeterministicAudits(
  beforeSnap: ProjectSnapshot,
  afterSnap: ProjectSnapshot,
  options?: WhatIfPreviewOptions,
): WhatIfAuditDiff {
  if (options?.runDeterministicAudit === false) {
    return { executed: false, addedFindings: [], resolvedFindings: [], unchangedCount: 0 };
  }
  const auditOpts: DeterministicAuditOptions = {
    ...(options?.auditOptions ?? {}),
    policy: options?.policy,
    stages: options?.auditOptions?.stages ?? ['SCH'],
  };
  const beforeRes = runDeterministicAuditWithCoverage(beforeSnap, auditOpts);
  const afterRes = runDeterministicAuditWithCoverage(afterSnap, auditOpts);

  const beforeMap = new Map<string, AuditFinding>();
  for (const f of beforeRes.findings) beforeMap.set(findingFingerprint(f), f);
  const afterMap = new Map<string, AuditFinding>();
  for (const f of afterRes.findings) afterMap.set(findingFingerprint(f), f);

  const addedFindings: AuditFindingSummary[] = [];
  const resolvedFindings: AuditFindingSummary[] = [];
  let unchangedCount = 0;

  for (const [k, f] of afterMap.entries()) {
    if (beforeMap.has(k)) unchangedCount++;
    else addedFindings.push(toFindingSummary(f));
  }
  for (const [k, f] of beforeMap.entries()) {
    if (!afterMap.has(k)) resolvedFindings.push(toFindingSummary(f));
  }

  return { executed: true, addedFindings, resolvedFindings, unchangedCount };
}

/**
 * Pure read-only in-memory What-if simulator for passive value changes and DNP previews.
 *
 * Hard invariants:
 * - Never modifies the input `snapshot` or `snapshot.sourceProvenance.sourceHash`.
 * - Never touches disk or EDA project files.
 * - Honestly marks UNKNOWN whenever parameters or circuit models are insufficient.
 */
export function previewWhatIf(
  snapshot: ProjectSnapshot,
  request: WhatIfPreviewRequest,
  options?: WhatIfPreviewOptions,
): WhatIfPreviewResult {
  const originalSourceHashBefore = snapshot.sourceProvenance?.sourceHash ?? null;
  const beforeSnapshotDigest = computeSnapshotDigest(snapshot);

  const { trustedProfiles } = loadProjectDatasheetProfilesWithTrust({
    projectRootDir: options?.auditOptions?.projectRootDir,
    store: options?.auditOptions?.store,
    allowedRoots: options?.auditOptions?.allowedRoots,
  });

  const beforeCtx = buildCircuitContext(snapshot, trustedProfiles, options?.policy);
  const { clonedSnapshot, appliedMutations } = applyWhatIfMutations(snapshot, request.mutations, beforeCtx);
  const afterCtx = buildCircuitContext(clonedSnapshot, trustedProfiles, options?.policy);

  const beforePower = buildPowerTreeState(snapshot, beforeCtx, trustedProfiles);
  const afterPower = buildPowerTreeState(clonedSnapshot, afterCtx, trustedProfiles, beforePower.rootRails);

  const mutatedDesignators = new Set(
    appliedMutations.filter((m) => m.applied).map((m) => normDes(m.designator)),
  );

  const dividerEval = evaluateVoltageDividers(
    snapshot,
    clonedSnapshot,
    beforeCtx,
    afterCtx,
    beforePower,
    afterPower,
    mutatedDesignators,
    trustedProfiles,
    options,
  );
  const ledEval = evaluateLedBranches(
    snapshot,
    clonedSnapshot,
    beforeCtx,
    afterCtx,
    beforePower,
    afterPower,
    mutatedDesignators,
    options,
  );
  const ldoEval = evaluateLdoThermal(
    snapshot,
    clonedSnapshot,
    beforeCtx,
    afterCtx,
    beforePower,
    afterPower,
    mutatedDesignators,
    trustedProfiles,
    options,
  );
  const rcEval = evaluateRcResetNetworks(
    snapshot,
    clonedSnapshot,
    beforeCtx,
    mutatedDesignators,
  );
  const powerAndDnpEval = evaluatePowerTreeAndDnpRoles(
    snapshot,
    clonedSnapshot,
    beforeCtx,
    afterCtx,
    beforePower,
    afterPower,
    appliedMutations,
  );

  const operatingPoints: OperatingPointComparison[] = [
    ...powerAndDnpEval.comparisons,
    ...dividerEval.comparisons,
    ...ledEval.comparisons,
    ...ldoEval.comparisons,
    ...rcEval.comparisons,
  ];
  const affectedPaths: AffectedPathSummary[] = [
    ...powerAndDnpEval.paths,
    ...dividerEval.paths,
    ...ledEval.paths,
    ...ldoEval.paths,
    ...rcEval.paths,
  ];

  // Collect all affected nets & peer components
  const affectedNetSet = new Set<string>();
  const affectedCompSet = new Set<string>();
  for (const m of appliedMutations) {
    if (m.applied) affectedCompSet.add(m.designator);
    for (const n of m.affectedNets) affectedNetSet.add(n);
  }
  for (const n of powerAndDnpEval.extraAffectedNets) affectedNetSet.add(n);
  for (const d of powerAndDnpEval.extraAffectedComps) affectedCompSet.add(d);
  for (const op of operatingPoints) {
    for (const n of op.nets) affectedNetSet.add(n);
    for (const d of op.designators) affectedCompSet.add(d);
  }
  for (const n of Array.from(affectedNetSet)) {
    if (GROUND_NET_RE.test(n)) continue;
    for (const peer of beforeCtx.netToComponents.get(n) ?? []) {
      affectedCompSet.add(peer.designator);
    }
  }

  const auditDiff = diffDeterministicAudits(snapshot, clonedSnapshot, options);

  // Aggregate risk delta & conclusions
  const degradedItems: string[] = [];
  const improvedItems: string[] = [];
  const unknownItems: string[] = [];

  for (const m of appliedMutations) {
    if (!m.applied) unknownItems.push(`${m.designator}: ${m.note}`);
  }
  for (const op of operatingPoints) {
    if (op.riskDelta === 'DEGRADED') degradedItems.push(`${op.label}: ${op.after.summary}`);
    else if (op.riskDelta === 'IMPROVED') improvedItems.push(`${op.label}: ${op.after.summary}`);
    else if (op.riskDelta === 'UNKNOWN') unknownItems.push(`${op.label}: ${op.after.summary}`);
  }
  for (const f of auditDiff.addedFindings) {
    if (f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium') {
      degradedItems.push(`新增规则告警 ${f.ruleId} (${f.severity}): ${f.title}`);
    }
  }
  for (const f of auditDiff.resolvedFindings) {
    if (f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium') {
      improvedItems.push(`消除规则告警 ${f.ruleId} (${f.severity}): ${f.title}`);
    }
  }

  // If mutations were applied but no specialized model or audit diff could evaluate them, report UNKNOWN honestly.
  if (
    appliedMutations.some((m) => m.applied) &&
    operatingPoints.length === 0 &&
    auditDiff.addedFindings.length === 0 &&
    auditDiff.resolvedFindings.length === 0
  ) {
    unknownItems.push('受影响器件未命中内置稳态电路模型（分压/LED/LDO/RC/电源树/去耦），实际电气影响标 UNKNOWN。');
  }

  const beforeConclusions: CheckConclusion[] = operatingPoints.map((op) => op.before.status);
  const afterConclusions: CheckConclusion[] = [
    ...operatingPoints.map((op) => op.after.status),
    ...appliedMutations.filter((m) => !m.applied).map((m) => m.status),
  ];
  if (auditDiff.addedFindings.some((f) => f.severity === 'critical' || f.severity === 'high')) {
    afterConclusions.push('FAIL');
  } else if (auditDiff.addedFindings.some((f) => f.severity === 'medium')) {
    afterConclusions.push('RISK');
  }
  if (auditDiff.resolvedFindings.some((f) => f.severity === 'critical' || f.severity === 'high')) {
    beforeConclusions.push('FAIL');
  } else if (auditDiff.resolvedFindings.some((f) => f.severity === 'medium')) {
    beforeConclusions.push('RISK');
  }

  const worstOf = (list: CheckConclusion[]): CheckConclusion => {
    if (list.length === 0) return 'UNKNOWN';
    return list.reduce((acc, cur) => (CONCLUSION_RANK[cur] > CONCLUSION_RANK[acc] ? cur : acc), list[0]!);
  };

  const beforeConclusion = worstOf(beforeConclusions);
  const afterConclusion = worstOf(afterConclusions);

  const overallRiskDelta: WhatIfRiskDelta =
    degradedItems.length > 0
      ? 'DEGRADED'
      : unknownItems.length > 0 && improvedItems.length === 0
        ? 'UNKNOWN'
        : improvedItems.length > 0
          ? 'IMPROVED'
          : 'UNCHANGED';

  const summary =
    overallRiskDelta === 'DEGRADED'
      ? `预演后风险上升（${degradedItems.length} 项恶化${improvedItems.length ? `，${improvedItems.length} 项改善` : ''}）。`
      : overallRiskDelta === 'IMPROVED'
        ? `预演后风险下降（${improvedItems.length} 项改善，无新增恶化）。`
        : overallRiskDelta === 'UNKNOWN'
          ? `存在 ${unknownItems.length} 项参数不足或模型未覆盖情形，结论标 UNKNOWN，需人工复核。`
          : '预演后工作点与规则风险整体保持不变。';

  // Hard read-only immutability verification
  const originalSourceHashAfter = snapshot.sourceProvenance?.sourceHash ?? null;
  const afterSnapshotDigest = computeSnapshotDigest(snapshot);
  const originalSnapshotUnchanged = beforeSnapshotDigest === afterSnapshotDigest;
  const sourceHashUnchanged = originalSourceHashBefore === originalSourceHashAfter;

  return {
    projectName: snapshot.projectName,
    scenarioLabel: request.scenarioLabel,
    appliedMutations,
    affectedNets: Array.from(affectedNetSet).sort(),
    affectedComponents: Array.from(affectedCompSet).sort(),
    affectedPaths,
    operatingPoints,
    auditDiff,
    riskSummary: {
      overallRiskDelta,
      beforeConclusion,
      afterConclusion,
      degradedItems,
      improvedItems,
      unknownItems,
      summary,
    },
    invariants: {
      readOnly: true,
      originalSnapshotUnchanged,
      originalSourceHashBefore,
      originalSourceHashAfter,
      sourceHashUnchanged,
      beforeSnapshotDigest,
      afterSnapshotDigest,
    },
  };
}
