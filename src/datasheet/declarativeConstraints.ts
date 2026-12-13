// SPDX-License-Identifier: AGPL-3.0-only
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { formatCompLabel, isCapacitor, isResistor, isTantalumOrElectrolyticCapacitor } from '../analyzer/componentClassifiers.ts';
import { GROUND_NET_RE, parseCapacitanceUf, parseResistanceOhms, parseVoltageFromNetName } from '../analyzer/netParsers.ts';
import type { AuditFinding, Severity } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';

/** Strictly bounded, non-executable declarative constraint kinds (ZERO eval / dynamic JS). */
export type DeclarativeConstraintType =
  | 'voltage_range' | 'current_limit' | 'required_connection' | 'forbidden_connection'
  | 'component_value_range' | 'effective_capacitance_range' | 'esr_range' | 'pin_state'
  | 'level_compatibility' | 'power_sequence' | 'thermal_limit' | 'conditional_requirement' | 'allowed_topologies';

export type DeclarativeParameterType = 'min' | 'max' | 'range' | 'abs_max' | 'categorical';

export interface DeclarativeConstraintCondition {
  whenSupplyAboveV?: number;
  whenSupplyBelowV?: number;
  packageRegex?: string;
  mode?: string;
}

export interface DeclarativeConstraintEvidence {
  sectionRef: string;
  sourceQuote: string;
  documentSha256?: string;
}

export interface DeclarativeConstraint {
  id: string;
  type: DeclarativeConstraintType;
  ruleCode: string;
  title: string;
  target: string;
  appliesTo: string;
  requiredFacts: string[];
  condition?: DeclarativeConstraintCondition;
  unit?: 'V' | 'A' | 'Ohm' | 'uF' | 'pF' | 'C' | 'C/W';
  parameterType: DeclarativeParameterType;
  params: {
    min?: number;
    max?: number;
    allowedNetRegex?: string;
    forbiddenNetRegex?: string;
    pinState?: 'must_not_float' | 'must_connect_gnd' | 'must_connect_supply' | 'pullup_required';
    componentKind?: 'resistor' | 'capacitor';
    requireLowEsrCeramic?: boolean;
    maxInputV?: number;
    dependencyRailPinRegex?: string;
    allowedTopologyDescriptions?: string[];
  };
  evidence: DeclarativeConstraintEvidence;
  verificationStatus: 'verified' | 'pending_verification' | 'conflicted';
  exceptions?: string[];
  severity: Severity;
  suggestion: string;
}

export interface DeclarativeEvaluationSummary {
  findings: AuditFinding[];
  executedCount: number;
  skippedUnverifiedCount: number;
  unknownMissingFacts: Array<{ constraintId: string; ruleCode: string; missingFacts: string[] }>;
}

const ALLOWED_TYPES = new Set<DeclarativeConstraintType>([
  'voltage_range', 'current_limit', 'required_connection', 'forbidden_connection', 'component_value_range',
  'effective_capacitance_range', 'esr_range', 'pin_state', 'level_compatibility', 'power_sequence',
  'thermal_limit', 'conditional_requirement', 'allowed_topologies',
]);
const ALLOWED_PARAM_TYPES = new Set<DeclarativeParameterType>(['min', 'max', 'range', 'abs_max', 'categorical']);
const VERIFY_STATES = new Set(['verified', 'pending_verification', 'conflicted']);
const SAFE_REGEX_DANGER_RE = /(\([^)]*[+*][^)]*\)[+*]|\\1|(?<!\\)\(\?[<=!])/;

function isSafeBoundedRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 160 || SAFE_REGEX_DANGER_RE.test(pattern)) return false;
  try { new RegExp(pattern, 'i'); return true; } catch { return false; }
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Validates a declarative constraint strictly against the allowed schema. */
export function validateDeclarativeConstraint(raw: unknown): { ok: true; constraint: DeclarativeConstraint } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('DeclarativeConstraint must be an object');
  const c = raw as Record<string, unknown>;
  if (!isNonEmptyStr(c.id)) return fail('Missing constraint id');
  if (typeof c.type !== 'string' || !ALLOWED_TYPES.has(c.type as DeclarativeConstraintType)) return fail(`Unsupported declarative constraint type: ${String(c.type)}`);
  if (!isNonEmptyStr(c.ruleCode)) return fail('Missing ruleCode');
  if (!isNonEmptyStr(c.title)) return fail('Missing title');
  if (typeof c.target !== 'string' || !isSafeBoundedRegex(c.target)) return fail(`Invalid or unsafe target regex: ${String(c.target)}`);
  if (!isNonEmptyStr(c.appliesTo)) return fail('Missing appliesTo');
  if (!Array.isArray(c.requiredFacts) || c.requiredFacts.length === 0) return fail('DeclarativeConstraint must declare non-empty requiredFacts');
  if (typeof c.parameterType !== 'string' || !ALLOWED_PARAM_TYPES.has(c.parameterType as DeclarativeParameterType)) return fail(`Invalid parameterType: ${String(c.parameterType)}`);
  const ev = c.evidence as Record<string, unknown> | undefined;
  if (!ev || !isNonEmptyStr(ev.sectionRef) || !isNonEmptyStr(ev.sourceQuote)) return fail('DeclarativeConstraint requires evidence.sectionRef and evidence.sourceQuote');
  if (typeof c.verificationStatus !== 'string' || !VERIFY_STATES.has(c.verificationStatus)) return fail(`Invalid verificationStatus: ${String(c.verificationStatus)}`);
  if (!c.params || typeof c.params !== 'object' || Array.isArray(c.params)) return fail('Missing params object');
  const p = c.params as Record<string, unknown>;
  if (typeof p.allowedNetRegex === 'string' && !isSafeBoundedRegex(p.allowedNetRegex)) return fail('Unsafe allowedNetRegex');
  if (typeof p.forbiddenNetRegex === 'string' && !isSafeBoundedRegex(p.forbiddenNetRegex)) return fail('Unsafe forbiddenNetRegex');
  return { ok: true, constraint: c as unknown as DeclarativeConstraint };
}

function getAdjacentCapsToGnd(snapshot: ProjectSnapshot, netName: string): ProjectComponent[] {
  return snapshot.components.filter((c) => {
    if (!isCapacitor(c) || c.addIntoBom === false || c.pins.length !== 2) return false;
    const [n0, n1] = [c.pins[0].net?.trim(), c.pins[1].net?.trim()];
    return Boolean(n0 && n1 && ((n0 === netName && GROUND_NET_RE.test(n1)) || (n1 === netName && GROUND_NET_RE.test(n0))));
  });
}

function getAdjacentResistors(snapshot: ProjectSnapshot, netName: string): ProjectComponent[] {
  return snapshot.components.filter((c) =>
    isResistor(c) && c.addIntoBom !== false && c.pins.length === 2 &&
    (c.pins[0].net?.trim() === netName || c.pins[1].net?.trim() === netName),
  );
}

/** Executes verified declarative constraints for a component at fact-level granularity. */
export function evaluateDeclarativeConstraints(params: {
  snapshot: ProjectSnapshot;
  comp: ProjectComponent;
  constraints: DeclarativeConstraint[];
  availableFactKeys?: Set<string>;
  compSupplyV?: number | null;
  circuitContext?: CircuitContext;
}): DeclarativeEvaluationSummary {
  const { snapshot, comp, constraints, availableFactKeys, compSupplyV = null, circuitContext } = params;
  const label = formatCompLabel(comp);
  const findings: AuditFinding[] = [];
  let executedCount = 0;
  let skippedUnverifiedCount = 0;
  const unknownMissingFacts: DeclarativeEvaluationSummary['unknownMissingFacts'] = [];
  const hasNetlist = snapshot.netlistSource !== 'canvas_fallback';
  const resolveNetV = (net: string) => (circuitContext ? circuitContext.resolveNetVoltage(net) : parseVoltageFromNetName(net));

  const emit = (c: DeclarativeConstraint, nets: string[], body: string, extraComps: ProjectComponent[] = []): void => {
    findings.push({
      ruleId: c.ruleCode, category: 'electrical', severity: c.severity, conclusion: 'FAIL', title: c.title,
      designators: [label, ...extraComps.map(formatCompLabel)],
      componentIds: extraComps.length
        ? [comp.uniqueId, ...extraComps.map((x) => x.uniqueId)].filter(Boolean)
        : comp.uniqueId ? [comp.uniqueId] : undefined,
      nets, evidence: `[${c.evidence.sectionRef}] ${label}(${comp.partNumber}) 的 ${body}依据：${c.evidence.sourceQuote}`,
      suggestion: c.suggestion, datasheetUrl: comp.datasheetUrl, autoFixable: false,
    });
  };

  for (const raw of constraints) {
    const validated = validateDeclarativeConstraint(raw);
    if (!validated.ok || validated.constraint.verificationStatus !== 'verified') { skippedUnverifiedCount++; continue; }
    const c = validated.constraint;

    if (availableFactKeys) {
      const missing = c.requiredFacts.filter((rk) => !rk.startsWith('eda_direct:') && !availableFactKeys.has(rk));
      if (missing.length > 0) { unknownMissingFacts.push({ constraintId: c.id, ruleCode: c.ruleCode, missingFacts: missing }); continue; }
    }
    if (c.condition) {
      if (c.condition.whenSupplyAboveV !== undefined && (compSupplyV === null || compSupplyV <= c.condition.whenSupplyAboveV)) continue;
      if (c.condition.whenSupplyBelowV !== undefined && (compSupplyV === null || compSupplyV >= c.condition.whenSupplyBelowV)) continue;
      if (c.condition.packageRegex && comp.footprint && isSafeBoundedRegex(c.condition.packageRegex) && !new RegExp(c.condition.packageRegex, 'i').test(comp.footprint)) continue;
    }
    if (c.type === 'allowed_topologies') { executedCount++; continue; }

    const pinRe = new RegExp(c.target, 'i');
    const matchedPins = comp.pins.filter((p) => pinRe.test(p.name));
    if (matchedPins.length === 0) continue;
    executedCount++;

    for (const mp of matchedPins) {
      const net = mp.net?.trim() || '';
      const pinTag = `${label}.${mp.name}(#${mp.number})`;

      if (c.type === 'pin_state') {
        if (c.params.pinState === 'must_not_float' && !net) emit(c, [pinTag], `${mp.name}(#${mp.number}) 引脚悬空。`);
        else if (c.params.pinState === 'must_connect_gnd' && (!net || !GROUND_NET_RE.test(net))) emit(c, [net || pinTag], `${mp.name} 当前连接 "${net || 'OPEN'}"，要求接地。`);
      } else if (c.type === 'forbidden_connection' && net && c.params.forbiddenNetRegex) {
        if (new RegExp(c.params.forbiddenNetRegex, 'i').test(net)) emit(c, [net, pinTag], `${mp.name} 误接至禁止网络 ${net}。`);
      } else if (c.type === 'required_connection' && c.params.allowedNetRegex) {
        if (!net || !new RegExp(c.params.allowedNetRegex, 'i').test(net)) emit(c, [net || pinTag], `${mp.name} 连接 "${net || 'OPEN'}"，未满足必需连接约束。`);
      } else if (c.type === 'voltage_range' || c.type === 'level_compatibility') {
        if (!net) continue;
        const v = resolveNetV(net);
        if (v === null) { unknownMissingFacts.push({ constraintId: c.id, ruleCode: c.ruleCode, missingFacts: [`resolved_net_voltage:${net}`] }); continue; }
        const maxAllowed = c.type === 'level_compatibility' ? c.params.maxInputV ?? c.params.max : c.params.max;
        const minAllowed = c.params.min;
        if ((maxAllowed !== undefined && v > maxAllowed * 1.02) || (minAllowed !== undefined && v < minAllowed * 0.98)) {
          emit(c, [net], `${mp.name} 网络 ${net} (${v}V) 超出允许范围 [${minAllowed ?? '-∞'}V, ${maxAllowed ?? '+∞'}V]。`);
        }
      } else if (c.type === 'effective_capacitance_range' && net && hasNetlist) {
        const caps = getAdjacentCapsToGnd(snapshot, net);
        let totalUf = 0, parsedAny = false;
        for (const cap of caps) { const uf = parseCapacitanceUf(cap); if (uf !== null && uf > 0) { totalUf += uf; parsedAny = true; } }
        if (c.params.min !== undefined && (!parsedAny || totalUf < c.params.min * 0.85)) {
          emit(c, [net], `${mp.name} 网络 ${net} 对地电容合计 ${parsedAny ? `${totalUf.toFixed(2)}µF` : '0µF（缺失）'}，低于要求下限 ${c.params.min}µF。`, caps);
        } else if (c.params.max !== undefined && parsedAny && totalUf > c.params.max * 1.1) {
          emit(c, [net], `${mp.name} 网络 ${net} 对地电容合计 ${totalUf.toFixed(2)}µF，超过要求上限 ${c.params.max}µF。`, caps);
        }
      } else if (c.type === 'esr_range' && net && c.params.requireLowEsrCeramic && hasNetlist) {
        const bad = getAdjacentCapsToGnd(snapshot, net).filter(isTantalumOrElectrolyticCapacitor);
        if (bad.length > 0) emit(c, [net], `${mp.name} 网络 ${net} 检测到高 ESR 钽/电解电容 ${bad.map(formatCompLabel).join('、')}。`, bad);
      } else if (c.type === 'component_value_range' && net && c.params.componentKind === 'resistor' && hasNetlist) {
        for (const r of getAdjacentResistors(snapshot, net)) {
          const ohms = parseResistanceOhms(r);
          if (ohms !== null && ((c.params.min !== undefined && ohms < c.params.min * 0.95) || (c.params.max !== undefined && ohms > c.params.max * 1.05))) {
            emit(c, [net], `${mp.name} 外围电阻 ${formatCompLabel(r)} (${ohms}Ω) 超出允许范围 [${c.params.min ?? '-∞'}Ω, ${c.params.max ?? '+∞'}Ω]。`, [r]);
          }
        }
      }
    }
  }
  return { findings, executedCount, skippedUnverifiedCount, unknownMissingFacts };
}
