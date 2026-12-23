// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../../datasheet/profileLoader.ts';
import { precisionKind } from '../../datasheet/precisionDevices.ts';
import type { DatasheetConstraintProfile } from '../../datasheet/types.ts';
import type { CircuitContext } from '../circuitContext.ts';
import type { AuditFinding, DeterministicAuditOptions } from '../types.ts';
import { ADDRESS_RULE, automatic, definitions, engineeringRules } from './catalog.ts';
import { GROUND_NET_RE, parseCapacitanceUf } from '../netParsers.ts';
import { isCapacitor } from '../componentClassifiers.ts';
import { checked, na, unknown, type Outcome } from './electrical.ts';
import { evaluatePoint, uncertain } from './topology.ts';

export interface EngineeringResult {
  boardId?: string;
  boardName?: string;
  ruleId: string;
  ruleVersion: string;
  conclusion: Outcome['conclusion'] | 'NOT_RUN';
  designators: string[];
  nets: string[];
  detail: string;
  source: string;
  disposition?: 'WAIVED' | 'SHADOW';
  inputs?: Record<string, number>;
}

type Emit = (
  id: string,
  des: string[],
  nets: string[],
  result: Outcome,
  source?: string,
  inputs?: Record<string, number>
) => void;

function converters(
  s: ProjectSnapshot,
  ctx: CircuitContext,
  profiles: DatasheetConstraintProfile[],
  emit: Emit,
  options?: DeterministicAuditOptions
) {
  const capId = 'DS-ADC-BYPASS',
    rangeId = 'DS-ADC-AIN-WINDOW';
  const rails = options?.policy?.operatingConditions?.railVoltages;
  for (const c of s.components) {
    const profile = matchDatasheetProfile(c, profiles);
    if (precisionKind(profile) !== 'adc') continue;
    const source = profile!.documentRevision!;
    const vdd = c.pins.filter((t) => /^VDD$/i.test(t.name.trim()));
    const gnd = c.pins.filter((t) => /^GND$/i.test(t.name.trim()));
    const power = vdd[0]?.net?.trim(),
      ground = gnd[0]?.net?.trim();
    const invalid =
      s.netlistSource === 'canvas_fallback' ||
      s.schDocumentState === 'unknown' ||
      (s.coverage && (s.coverage.pagesScanned < s.coverage.pagesTotal || s.coverage.boardsTotal > 1)) ||
      uncertain(s, c) ||
      vdd.length !== 1 ||
      gnd.length !== 1 ||
      !power ||
      !ground ||
      power === ground ||
      s.components.some((t) => t !== c && t.designator === c.designator);
    if (c.addIntoBom === false || invalid) {
      for (const id of [capId, rangeId])
        emit(id, [c.designator], [], c.addIntoBom === false ? na('未装配') : unknown('无法唯一解析器件及供电'), source);
      continue;
    }
    const caps = (ctx.netToComponents.get(power) ?? []).filter(
      (t) =>
        t.addIntoBom !== false &&
        isCapacitor(t) &&
        t.pins.length === 2 &&
        t.pins.some((pin) => pin.net.trim() === ground)
    );
    const values = caps.map((t) => (uncertain(s, t) ? null : parseCapacitanceUf(t)));
    const best = values.reduce<number>((m, n) => Math.max(m, n ?? 0), 0);
    const detail = '直接旁路最大标称值 ' + best + ' µF，仅检查候选，未验证位置及有效容量';
    emit(
      capId,
      [c.designator, ...caps.map((t) => t.designator)],
      [power, ground],
      best < 0.1 && values.includes(null) ? unknown('旁路值不全') : checked(best < 0.1, detail),
      source
    );
    const pins = c.pins.filter((t) => /^AIN[0-3]$/i.test(t.name.trim()) && t.net.trim());
    if (!pins.length) emit(rangeId, [c.designator], [], unknown('无可识别的已连接 AINx'), source);
    for (const pin of pins) {
      const net = pin.net.trim(),
        supply = rails?.[power],
        vin = rails?.[net];
      const nets = [net, power, ground];
      if (net === ground || net === power) {
        emit(rangeId, [c.designator], nets, checked(false, pin.name + ' 与本地电源边界同网'), source);
      } else if (
        !supply ||
        !vin ||
        !GROUND_NET_RE.test(ground) ||
        Object.values(rails?.[ground] ?? {}).some((v) => v !== 0)
      ) {
        emit(
          rangeId,
          [c.designator],
          nets,
          unknown(pin.name + ' 需要相对本地地的 railVoltages 输入及 VDD 工况'),
          source
        );
      } else {
        const lo = vin.min ?? vin.nom,
          hi = vin.max ?? vin.nom,
          max = supply.min ?? supply.nom;
        const out =
          ![lo, hi, max].every(Number.isFinite) || max <= 0 || lo > hi
            ? unknown('电压范围无效')
            : checked(lo < 0 || hi > max, pin.name + '=[' + lo + ',' + hi + '] V，限制 [0,' + max + '] V');
        emit(rangeId, [c.designator], nets, out, source + ' · railVoltages', { minV: lo, maxV: hi, vddMinV: max });
      }
    }
  }
}

function straps(s: ProjectSnapshot, profiles: DatasheetConstraintProfile[], emit: Emit) {
  const targets: { c: ProjectComponent; bus: string[]; address: number; source: string }[] = [];
  for (const c of s.components) {
    const profile = matchDatasheetProfile(c, profiles);
    const kind = precisionKind(profile);
    if (!kind || !profile) continue;
    const source = profile.documentRevision!;
    if (c.addIntoBom === false) {
      emit(ADDRESS_RULE, [c.designator], [], na('未装配'), source);
      continue;
    }
    const pin = (pattern: RegExp) => {
      const pins = c.pins.filter((t) => pattern.test(t.name.trim()));
      return pins.length === 1 ? pins[0].net?.trim() : '';
    };
    const sda = pin(/^SDA$/i),
      scl = pin(/^SCL$/i);
    const refs = [pin(/^(GND|VSS)$/i), pin(kind === 'adc' ? /^(VDD|VCC)$/i : /^(VS[+]?|VCC|VDD)$/i), sda, scl];
    const codes = (kind === 'adc' ? [/^ADDR$/i] : [/^A1$/i, /^A0$/i]).map((re) => refs.indexOf(pin(re)));
    if (
      s.netlistSource === 'canvas_fallback' ||
      s.schDocumentState === 'unknown' ||
      (s.coverage && s.coverage.pagesScanned < s.coverage.pagesTotal) ||
      uncertain(s, c) ||
      s.components.some((other) => other !== c && other.designator === c.designator) ||
      !refs.every(Boolean) ||
      new Set(refs).size !== 4 ||
      codes.includes(-1)
    ) {
      emit(
        ADDRESS_RULE,
        [c.designator],
        [sda, scl].filter(Boolean),
        unknown('无法唯一解析直连地址、总线或器件'),
        source
      );
      continue;
    }
    targets.push({
      c,
      source,
      bus: [sda, scl],
      address: (kind === 'adc' ? 0x48 : 0x40) + codes.reduce((acc, n) => acc * 4 + n, 0),
    });
  }
  // Compare only devices with a verified address table. No claim about other targets.
  const buses = new Map<string, typeof targets>();
  for (const t of targets) {
    const key = JSON.stringify(t.bus),
      group = buses.get(key) ?? [];
    group.push(t);
    buses.set(key, group);
  }
  for (const group of buses.values()) {
    if (group.length === 1 && (s.coverage?.boardsTotal ?? 1) <= 1) {
      emit(
        ADDRESS_RULE,
        [group[0].c.designator],
        group[0].bus,
        na('仅一个可解码对象，地址 0x' + group[0].address.toString(16) + '，无可比较的地址对'),
        group[0].source
      );
      continue;
    }
    const occupied = new Map<number, string[]>();
    for (const t of group) {
      const ds = occupied.get(t.address) ?? [];
      ds.push(t.c.designator);
      occupied.set(t.address, ds);
    }
    const detail = [...occupied].map(([a, ds]) => ds.join('/') + '=0x' + a.toString(16)).join('，');
    const out =
      (s.coverage?.boardsTotal ?? 1) > 1
        ? unknown('多子板缺少总线作用域，候选 ' + detail)
        : checked(occupied.size < group.length, detail);
    emit(
      ADDRESS_RULE,
      group.map((t) => t.c.designator),
      group[0].bus,
      out,
      group.map((t) => t.source).join(', ')
    );
  }
}

export function runEngineering(
  stage: 'SCH' | 'PCB',
  s: ProjectSnapshot,
  ctx: CircuitContext,
  profiles: DatasheetConstraintProfile[],
  disabled: Set<string>,
  options?: DeterministicAuditOptions
) {
  const records: EngineeringResult[] = [],
    findings: AuditFinding[] = [];
  const emit: Emit = (ruleId, designators, nets, out, source, inputs) => {
    if (disabled.has(ruleId)) return;
    const d = definitions.get(ruleId)!;
    const evidence = [d.provenance, source, inputs && JSON.stringify(inputs), out.detail].filter(Boolean).join(' · ');
    records.push({
      ruleId,
      ruleVersion: d.ruleVersion,
      designators,
      nets,
      ...out,
      source: [d.provenance, source].filter(Boolean).join(' · '),
      inputs,
    });
    if (out.conclusion !== 'FAIL' && out.conclusion !== 'RISK') return;
    findings.push({
      ruleId,
      category: d.category,
      severity: d.defaultSeverity,
      title: d.name + ' · ' + designators.join('/'),
      stage,
      conclusion: out.conclusion,
      designators,
      nets,
      evidence,
      autoFixable: false,
      assumptions: d.scope + '。' + d.falsePositive,
      suggestion: d.remediationHint!,
      reviewStatus: out.conclusion === 'FAIL' ? 'CONFIRMED' : 'REVIEW_REQUIRED',
      factSources: [
        'eda_direct',
        automatic.has(ruleId) ? 'manufacturer_verified' : 'user_operating_condition',
        ...(ruleId === 'DS-ADC-AIN-WINDOW' ? ['user_operating_condition' as const] : []),
        'deterministic_formula',
      ],
      structuredEvidence: {
        target: designators.join('/') + ' @ ' + nets.join('/'),
        actualValue: out.detail,
        allowedValue: d.constraint,
        basis: d.provenance,
        applicability: d.scope,
        impact: d.name,
        exceptions: d.falsePositive,
        remediation: d.remediationHint!,
      },
    });
  };
  if (stage === 'SCH') {
    if (!disabled.has(ADDRESS_RULE)) straps(s, profiles, emit);
    converters(s, ctx, profiles, emit, options);
  }
  for (const p of options?.policy?.operatingConditions?.engineering ?? []) {
    if (definitions.get(p.ruleId)?.stage !== stage || disabled.has(p.ruleId) || automatic.has(p.ruleId)) continue;
    emit(
      p.ruleId,
      p.peer ? [p.designator, p.peer] : [p.designator],
      p.rail ? [p.net, p.rail] : [p.net],
      evaluatePoint(s, ctx, p, options?.policy),
      p.source,
      p.values
    );
  }
  for (const d of engineeringRules) {
    if (d.stage !== stage || records.some((r) => r.ruleId === d.ruleId)) continue;
    const off = disabled.has(d.ruleId);
    const hasEvidence =
      s.netlistSource !== 'canvas_fallback' &&
      s.schDocumentState !== 'unknown' &&
      (!s.coverage || s.coverage.pagesScanned === s.coverage.pagesTotal);
    records.push({
      ruleId: d.ruleId,
      ruleVersion: d.ruleVersion,
      designators: [],
      nets: [],
      source: d.provenance,
      conclusion: off || !automatic.has(d.ruleId) ? 'NOT_RUN' : hasEvidence ? 'NOT_APPLICABLE' : 'UNKNOWN',
      detail: off ? '规则已禁用' : automatic.has(d.ruleId) ? '无匹配器件或无完整网表' : '未指定检查工况',
    });
  }
  return { records, findings };
}
