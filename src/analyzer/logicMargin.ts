// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile, DigitalPinSpec } from '../datasheet/types.ts';
import type { CircuitContext } from './circuitContext.ts';
import { formatCompLabel } from './componentClassifiers.ts';
import { isGroundNet, isPositivePowerRailNet } from './netParsers.ts';
import type { AuditFinding } from './types.ts';

export const LOGIC_MARGIN = 'ELEC-LOGIC-NOISE-MARGIN';

interface Endpoint {
  comp: ProjectComponent;
  name: string;
  spec: DigitalPinSpec;
  supply: string;
  applicable: boolean;
}

function endpoint(comp: ProjectComponent, name: string, spec: DigitalPinSpec, profile: DatasheetConstraintProfile, ctx: CircuitContext): Endpoint {
  const range = spec.supplyRangeV ?? profile.voltageConstraints?.operatingRange;
  const io = comp.pins.filter((p) => /^(?:VDDIO|VCCIO|VIO|IOVDD|VDD_IO|VCC_IO)$/i.test(p.name));
  const pins = io.length ? io : comp.pins.filter((p) => /^(?:VCC|VDD)$/i.test(p.name));
  const nets = new Set(pins.map((p) => p.net.trim()));
  const rail = nets.size === 1 ? ctx.resolveNetVoltageSpec(pins[0]!.net) : null;
  const applicable = !!rail && rail.minV > 0 && (!range || (rail.minV >= range.min && rail.maxV <= range.max))
    && !ctx.railConflicts.some((c) => c.net === rail.net);
  return { comp, name: `${formatCompLabel(comp)}.${name}`, spec, applicable,
    supply: rail ? `${rail.net} (${rail.minV}–${rail.maxV} V)` : '供电待核实' };
}

const grounds = (p: Endpoint) => p.comp.pins.filter((pin) => /^(?:GND|VSS)$/i.test(pin.name)).map((pin) => pin.net.trim()).filter(Boolean);

// TI SZZA036C Fig. 50. Compare guaranteed DC levels, independently of supply overlap or FT ratings.
export function auditLogicMargins(snapshot: ProjectSnapshot, profiles: DatasheetConstraintProfile[], ctx: CircuitContext, findings: AuditFinding[]): number {
  const nets = new Map<string, Endpoint[]>();
  const ambiguous = new Set<string>();
  const uncertain = new Set((snapshot.uncertainDesignators ?? []).map((s) => s.trim().toUpperCase()));
  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false) continue;
    const profile = matchDatasheetProfile(comp, profiles);
    if (!profile?.digitalPinSpecs?.length) continue;
    for (const pin of comp.pins) {
      const net = pin.net.trim();
      if (!net || isGroundNet(net) || isPositivePowerRailNet(net) || ctx.resolveNetVoltage(net) !== null) continue;
      const specs = profile.digitalPinSpecs.filter((sp) => new RegExp(sp.pinNameRegex, 'i').test(pin.name.trim()));
      if (!specs.length) continue;
      const sp = specs[0]!;
      if (specs.length !== 1 || uncertain.has(comp.designator.trim().toUpperCase()) || (sp.direction !== 'input' && sp.direction !== 'output')) {
        ambiguous.add(net);
        continue;
      }
      const list = nets.get(net) ?? [];
      list.push(endpoint(comp, pin.name, sp, profile, ctx));
      nets.set(net, list);
    }
  }

  let passed = 0;
  for (const [net, pins] of nets) {
    const drivers = pins.filter((p) => p.spec.direction === 'output');
    if (!drivers.length) continue;
    const tx = drivers[0]!;
    for (const rx of pins.filter((p) => p.spec.direction === 'input')) {
      const { vohMinV: oh, volMaxV: ol } = tx.spec;
      const { vihMinV: ih, vilMaxV: il } = rx.spec;
      const txGround = grounds(tx), rxGround = grounds(rx);
      const differentGrounds = txGround.length && rxGround.length && !txGround.some((n) => rxGround.includes(n));
      const valid = drivers.length === 1 && !ambiguous.has(net) && tx.applicable && rx.applicable && !differentGrounds;
      const high = valid && oh !== undefined && ih !== undefined ? oh - ih : undefined;
      const low = valid && il !== undefined && ol !== undefined ? il - ol : undefined;
      const margins = [
        ...(high === undefined ? [] : [`NMH = VOHmin ${oh} − VIHmin ${ih} = ${Number(high.toPrecision(6))} V`]),
        ...(low === undefined ? [] : [`NML = VILmax ${il} − VOLmax ${ol} = ${Number(low.toPrecision(6))} V`]),
      ];
      const risk = (high !== undefined && high <= 0) || (low !== undefined && low <= 0);
      if (!risk && high !== undefined && low !== undefined) { passed++; continue; }
      const endpoints = [...drivers, rx];
      const basis = endpoints.map((p) => `${p.name} ${p.supply} [${p.spec.sectionRef ?? p.comp.partNumber}]`).join(' → ');
      findings.push({
        ruleId: LOGIC_MARGIN, category: 'electrical', authority: 'L2', severity: risk ? 'medium' : 'low',
        conclusion: risk ? 'RISK' : 'UNKNOWN', autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        title: risk ? '数字直连的高电平或低电平噪声裕量不足' : '数字直连的噪声裕量缺少适用条件',
        designators: [...new Set(endpoints.map((p) => formatCompLabel(p.comp)))],
        componentIds: [...new Set(endpoints.map((p) => p.comp.uniqueId).filter(Boolean))], nets: [net],
        evidence: `${net}：${basis}。${margins.join('，')}${!valid ? '供电范围、参考地、连接或驱动方向无法唯一确认。' : margins.length < 2 ? ' 部分门限缺失。' : ''}`,
        factSources: valid ? ['eda_direct', 'manufacturer_verified', 'deterministic_formula'] : ['eda_direct', 'unknown_or_conflict'],
        assumptions: '仅比较已匹配的推挽输出和输入，假设共地并满足手册的温度和负载条件。未校验扇出、时序或绝对最大额定值。',
        suggestion: '核对两端供电、共地、负载电流和手册保证值。裕量不足时选用输入门限兼容的器件或电平转换器。',
      });
    }
  }
  return passed;
}
