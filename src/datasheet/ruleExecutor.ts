// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  formatCompLabel,
  isCapacitor,
  isIcOrActive,
  isTantalumOrElectrolyticCapacitor,
} from '../analyzer/componentClassifiers.ts';
import {
  GROUND_NET_RE,
  POSITIVE_POWER_PIN_RE,
  parseCapacitanceUf,
  parseVoltageFromNetName,
} from '../analyzer/netParsers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import { matchDatasheetProfile } from './profileLoader.ts';
import type { DatasheetConstraintProfile, LinearRegulatorThermalRule, PinDatasheetRule } from './types.ts';

const COMPONENT_SUPPLY_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|vddio|vccio|vdd5)$/i;
const EXPOSED_PAD_PIN_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
const EP_VALID_GND_NET_RE = /^(gnd|vss|agnd|dgnd|pgnd|0v)$/i;
const LDO_INPUT_CAP_GND_NET_RE = /^(gnd|vss|agnd|dgnd|pgnd|gnda|gndd|0v)$/i;

function getComponentSupplyVoltage(comp: ProjectComponent): number | null {
  // P1-29: Scan ALL positive power pins and take the highest rail so e.g. VDD(3V3) cannot mask VCC(5V)
  let maxV: number | null = null;
  for (const p of comp.pins) {
    if (!p.net || !COMPONENT_SUPPLY_PIN_RE.test(p.name)) continue;
    const v = parseVoltageFromNetName(p.net);
    if (v !== null && (maxV === null || v > maxV)) {
      maxV = v;
    }
  }
  return maxV;
}

function formatCapacitancePf(pf: number): string {
  return pf >= 1e6
    ? `${Number((pf / 1e6).toFixed(2))}µF`
    : pf >= 1e3
      ? `${Number((pf / 1e3).toFixed(2))}nF`
      : `${Math.round(pf)}pF`;
}

function checkPinDatasheetRules(
  snapshot: ProjectSnapshot,
  comp: ProjectComponent,
  label: string,
  compSupplyV: number | null,
  pinRules: PinDatasheetRule[],
  findings: AuditFinding[],
): void {
  const emittedExternalSupplyKeys = new Set<string>();
  const emittedCapLoadKeys = new Set<string>();
  const emittedCapDielectricKeys = new Set<string>();

  for (const pr of pinRules) {
    if (pr.whenSupplyAboveV !== undefined && (compSupplyV === null || compSupplyV <= pr.whenSupplyAboveV)) {
      continue;
    }
    const pinRe = new RegExp(pr.pinNameRegex, 'i');
    const matchedPins = comp.pins.filter((p) => pinRe.test(p.name));
    for (const mp of matchedPins) {
      if (pr.mustNotFloat && !mp.net) {
        findings.push({
          ruleId: pr.ruleCode,
          category: 'electrical',
          severity: pr.severity,
          title: pr.title,
          designators: [label],
          componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
          nets: [`${label}.${mp.name}(#${mp.number})`],
          evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 引脚悬空。${pr.requirement}`,
          suggestion: pr.suggestion,
          datasheetUrl: comp.datasheetUrl,
          autoFixable: false,
        });
      } else if (pr.mustNotConnectToNetRegex && mp.net) {
        const forbiddenRe = new RegExp(pr.mustNotConnectToNetRegex, 'i');
        if (forbiddenRe.test(mp.net.trim())) {
          findings.push({
            ruleId: pr.wrongNetRuleCode || `${pr.ruleCode}-WRONG-NET`,
            category: 'electrical',
            severity: 'critical',
            title: pr.wrongNetTitle || `${pr.title}（误接禁止网络 ${mp.net}）`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [mp.net, `${label}.${mp.name}(#${mp.number})`],
            evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 误接至 ${mp.net}。${pr.requirement}`,
            suggestion: pr.suggestion,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        }
      }

      // P2-3a: Internal bias/gate-drive LDO pin must NOT power external IC supply input pins
      if (
        pr.forbidExternalIcSupply &&
        mp.net &&
        !GROUND_NET_RE.test(mp.net.trim()) &&
        snapshot.netlistSource !== 'canvas_fallback'
      ) {
        const dedupeKey = `${pr.externalSupplyRuleCode || 'DS-INTERNAL-LDO-EXTERNAL-LOAD'}|${mp.net}`;
        if (!emittedExternalSupplyKeys.has(dedupeKey)) {
          const suppliedIcs: Array<{ ic: ProjectComponent; pinDesc: string }> = [];
          for (const other of snapshot.components) {
            if (other === comp || !isIcOrActive(other)) continue;
            const pwrPin = other.pins.find(
              (p) => p.net === mp.net && (POSITIVE_POWER_PIN_RE.test(p.name) || /^in$/i.test(p.name)),
            );
            if (pwrPin) {
              suppliedIcs.push({
                ic: other,
                pinDesc: `${formatCompLabel(other)}.${pwrPin.name}(#${pwrPin.number})`,
              });
            }
          }
          if (suppliedIcs.length > 0) {
            emittedExternalSupplyKeys.add(dedupeKey);
            findings.push({
              ruleId: pr.externalSupplyRuleCode || 'DS-INTERNAL-LDO-EXTERNAL-LOAD',
              category: 'electrical',
              severity: 'high',
              title:
                pr.externalSupplyTitle ||
                `规格书约束违规：芯片内部自用稳压引脚 ${mp.name} 违规为外部 IC 供电`,
              designators: [label, ...suppliedIcs.map((s) => formatCompLabel(s.ic))],
              componentIds: [comp.uniqueId, ...suppliedIcs.map((s) => s.ic.uniqueId)].filter(Boolean),
              nets: [mp.net],
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的内部稳压/偏置引脚 ${mp.name}(#${mp.number}) 通过网络 ${mp.net} 直接接入了外部器件电源输入脚 ${suppliedIcs.map((s) => s.pinDesc).join('、')}。${pr.requirement}`,
              suggestion: pr.suggestion,
              datasheetUrl: comp.datasheetUrl,
              autoFixable: false,
              reviewStatus: 'CONFIRMED',
            });
          }
        }
      }

      // P2-3b: Pin maximum direct capacitive load to GND (e.g., buffered DAC outputs)
      if (
        pr.maxCapacitiveLoadPf !== undefined &&
        pr.maxCapacitiveLoadPf > 0 &&
        mp.net &&
        !GROUND_NET_RE.test(mp.net.trim()) &&
        snapshot.netlistSource !== 'canvas_fallback'
      ) {
        const dedupeKey = `${pr.maxCapRuleCode || 'DS-PIN-CAP-LOAD-EXCEEDED'}|${mp.net}`;
        if (!emittedCapLoadKeys.has(dedupeKey)) {
          const loadCaps = snapshot.components.filter((cap) => {
            if (!isCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) return false;
            const n0 = cap.pins[0].net?.trim();
            const n1 = cap.pins[1].net?.trim();
            if (!n0 || !n1) return false;
            return (
              (n0 === mp.net && GROUND_NET_RE.test(n1)) ||
              (n1 === mp.net && GROUND_NET_RE.test(n0))
            );
          });
          let totalPf = 0;
          const parsedCaps: Array<{ cap: ProjectComponent; pf: number }> = [];
          for (const cap of loadCaps) {
            const uf = parseCapacitanceUf(cap);
            if (uf !== null && uf > 0) {
              const pf = uf * 1e6;
              totalPf += pf;
              parsedCaps.push({ cap, pf });
            }
          }
          if (parsedCaps.length > 0 && totalPf > pr.maxCapacitiveLoadPf * 1.05) {
            emittedCapLoadKeys.add(dedupeKey);
            findings.push({
              ruleId: pr.maxCapRuleCode || 'DS-PIN-CAP-LOAD-EXCEEDED',
              category: 'electrical',
              severity: pr.severity,
              title:
                pr.maxCapTitle ||
                `规格书约束违规：${mp.name} 直接容性负载超标（${formatCapacitancePf(totalPf)} > ${pr.maxCapacitiveLoadPf}pF）`,
              designators: [label, ...parsedCaps.map((p) => formatCompLabel(p.cap))],
              componentIds: [comp.uniqueId, ...parsedCaps.map((p) => p.cap.uniqueId)].filter(Boolean),
              nets: [mp.net],
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 输出网络 ${mp.net} 对地直挂电容 ${parsedCaps.map((p) => `${formatCompLabel(p.cap)}(${formatCapacitancePf(p.pf)})`).join(' + ')}（合计 ${formatCapacitancePf(totalPf)}），超过规格书最大容性负载上限 ${pr.maxCapacitiveLoadPf}pF。${pr.requirement}`,
              suggestion: pr.suggestion,
              datasheetUrl: comp.datasheetUrl,
              autoFixable: false,
              reviewStatus: 'CONFIRMED',
            });
          }
        }
      }

      // P2-3c: Low-ESR ceramic capacitor requirement on internal VREG / core rails (flag tantalum/electrolytic)
      if (
        pr.requireLowEsrCeramicCap &&
        mp.net &&
        !GROUND_NET_RE.test(mp.net.trim()) &&
        snapshot.netlistSource !== 'canvas_fallback'
      ) {
        const dedupeKey = `${pr.capDielectricRuleCode || 'DS-VREG-CAP-DIELECTRIC-ESR'}|${mp.net}`;
        if (!emittedCapDielectricKeys.has(dedupeKey)) {
          const badCaps = snapshot.components.filter((cap) => {
            if (!isTantalumOrElectrolyticCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) {
              return false;
            }
            const n0 = cap.pins[0].net?.trim();
            const n1 = cap.pins[1].net?.trim();
            if (!n0 || !n1) return false;
            return (
              (n0 === mp.net && GROUND_NET_RE.test(n1)) ||
              (n1 === mp.net && GROUND_NET_RE.test(n0))
            );
          });
          if (badCaps.length > 0) {
            emittedCapDielectricKeys.add(dedupeKey);
            findings.push({
              ruleId: pr.capDielectricRuleCode || 'DS-VREG-CAP-DIELECTRIC-ESR',
              category: 'electrical',
              severity: pr.severity,
              title:
                pr.capDielectricTitle ||
                `规格书约束违规：${mp.name} 内核稳压轨误用高 ESR 钽/电解电容（须用低 ESR 陶瓷电容）`,
              designators: [label, ...badCaps.map((cap) => formatCompLabel(cap))],
              componentIds: [comp.uniqueId, ...badCaps.map((cap) => cap.uniqueId)].filter(Boolean),
              nets: [mp.net],
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name} 稳压去耦网络 ${mp.net} 上挂载了高 ESR 钽/电解电容 ${badCaps.map((cap) => `${formatCompLabel(cap)}(${cap.partNumber})`).join('、')}，违反规格书低 ESR 陶瓷电容（MLCC X5R/X7R）稳定性要求。${pr.requirement}`,
              suggestion: pr.suggestion,
              datasheetUrl: comp.datasheetUrl,
              autoFixable: false,
              reviewStatus: 'CONFIRMED',
            });
          }
        }
      }
    }
  }
}

function checkExposedPadRule(
  comp: ProjectComponent,
  label: string,
  profile: DatasheetConstraintProfile,
  findings: AuditFinding[],
): void {
  // P1-28: Verify explicit EP/thermal pad connection (e.g. TP4056 EP connected to 5V instead of GND)
  if (profile.epConnection !== 'GND') return;
  const epPins = comp.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && p.net);
  for (const ep of epPins) {
    if (!EP_VALID_GND_NET_RE.test(ep.net.trim())) {
      findings.push({
        ruleId: 'DS-EP-WRONG-NET',
        category: 'electrical',
        severity: 'critical',
        title: `规格书约束违规：${label} 底部散热焊盘 EP 误接至非地网络 ${ep.net}`,
        designators: [label],
        componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
        nets: [ep.net, `${label}.${ep.name}(#${ep.number})`],
        evidence: `[${profile.epSectionRef || profile.profileId}] 规格书明确规定 ${comp.partNumber} 的散热焊盘 ${ep.name}(#${ep.number}) 必须接 GND，但当前误接至 ${ep.net}（短路/烧毁风险）。`,
        suggestion: '立即将散热焊盘 EP 改接至 GND 铺铜网络。',
        datasheetUrl: comp.datasheetUrl,
        autoFixable: false,
      });
    }
  }
}

function checkLinearRegulatorRules(
  snapshot: ProjectSnapshot,
  comp: ProjectComponent,
  label: string,
  lr: LinearRegulatorThermalRule,
  findings: AuditFinding[],
): void {
  const vinRe = new RegExp(lr.vinPinRegex, 'i');
  const vinPin = comp.pins.find((p) => vinRe.test(p.name) && p.net);
  const vinV = vinPin ? parseVoltageFromNetName(vinPin.net) : null;
  if (vinPin && vinV !== null) {
    const dropV = Number((vinV - lr.voutNominal).toFixed(2));
    if (dropV < lr.minDropoutV) {
      findings.push({
        ruleId: 'DS-LDO-DROPOUT-UNDERVOLT',
        category: 'electrical',
        severity: 'high',
        title: `规格书约束违规：LDO 输入压差不足（${dropV}V < ${lr.minDropoutV}V）`,
        designators: [label],
        componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
        nets: [vinPin.net],
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入接入 ${vinPin.net}(${vinV}V)，压差仅 ${dropV}V，低于规格书最小低压差 ${lr.minDropoutV}V，输出无法稳压在 ${lr.voutNominal}V。`,
        suggestion: `提高输入电源电压至 >= ${(lr.voutNominal + lr.minDropoutV).toFixed(1)}V，或更换超低压差 LDO。`,
        datasheetUrl: comp.datasheetUrl,
        autoFixable: false,
      });
    } else if (dropV > lr.maxSafeDropV) {
      const iAssumedMa = Math.round(lr.assumedLoadCurrentA * 1000);
      const pdAssumedW = (dropV * lr.assumedLoadCurrentA).toFixed(2);
      const tempRiseAssumed = Math.round(dropV * lr.assumedLoadCurrentA * lr.rThetaJaCPerW);
      findings.push({
        ruleId: 'DS-LDO-THERMAL-DISSIPATION',
        category: 'derating',
        severity: 'medium',
        title: `规格书热降额预警：线性稳压器压差较高（ΔV=${dropV}V）存在热耗散风险`,
        designators: [label],
        componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
        nets: [vinPin.net],
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入 ${vinV}V、输出 ${lr.voutNominal}V，压差 ${dropV}V；按简化线性稳压模型 P≈(Vin-Vout)*Iout，假设负载电流 Iout=${iAssumedMa}mA 且典型热阻 RθJA≈${lr.rThetaJaCPerW}°C/W 时，估算功耗约 ${pdAssumedW}W、估算温升约 +${tempRiseAssumed}°C（基于工况假设的理论估算，实际温升取决于真实负载电流与 PCB 敷铜面积）。`,
        suggestion: '请结合真实负载电流与铜皮散热面积复核温升；若持续电流较大，建议改用同步降压 DC-DC 或增加散热过孔阵。',
        datasheetUrl: comp.datasheetUrl,
        autoFixable: false,
        reviewStatus: 'REVIEW_REQUIRED',
      });
    }
  }

  // Datasheet-backed minimum input decoupling capacitance check (skip on IC-only synthetic snapshots with zero capacitors or unparsed caps on the rail)
  if (
    snapshot.netlistSource !== 'canvas_fallback' &&
    lr.minInputCapUf !== undefined &&
    lr.minInputCapUf > 0 &&
    vinPin?.net &&
    snapshot.components.some((c) => isCapacitor(c))
  ) {
    const railCaps = snapshot.components.filter((cap) => {
      if (!isCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) return false;
      const n0 = cap.pins[0].net?.trim();
      const n1 = cap.pins[1].net?.trim();
      if (!n0 || !n1) return false;
      return (
        (n0 === vinPin.net && LDO_INPUT_CAP_GND_NET_RE.test(n1)) ||
        (n1 === vinPin.net && LDO_INPUT_CAP_GND_NET_RE.test(n0))
      );
    });
    let hasUnknownCapValue = false;
    let totalUf = 0;
    const capDetails: string[] = [];
    for (const cap of railCaps) {
      const uf = parseCapacitanceUf(cap);
      if (uf === null) {
        hasUnknownCapValue = true;
        break;
      }
      totalUf += uf;
      const capLabel = /\?$/.test(cap.designator) ? `${cap.designator}[${cap.partNumber}]` : cap.designator;
      capDetails.push(`${capLabel}(${uf >= 1 ? `${Number(uf.toFixed(2))}µF` : `${Math.round(uf * 1000)}nF`})`);
    }
    if (!hasUnknownCapValue && totalUf < lr.minInputCapUf * 0.95) {
      const totalDisplay =
        totalUf >= 1 ? `${Number(totalUf.toFixed(2))}µF` : `${Math.round(totalUf * 1000)}nF`;
      findings.push({
        ruleId: 'DS-LDO-INPUT-CAP-INSUFFICIENT',
        category: 'electrical',
        severity: 'high',
        title: `规格书约束违规：LDO 输入端退耦总容值不足（${totalDisplay} < ${lr.minInputCapUf}µF）`,
        designators: [label, ...railCaps.map((cap) => (/\?$/.test(cap.designator) ? `${cap.designator}[${cap.partNumber}]` : cap.designator))],
        componentIds: [comp.uniqueId, ...railCaps.map((cap) => cap.uniqueId)].filter(Boolean),
        nets: [vinPin.net],
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入电源轨 ${vinPin.net} 对地总电容仅 ${totalDisplay}${capDetails.length > 0 ? `（${capDetails.join(' + ')}）` : '（未检测到对地输入电容）'}，低于芯片规格书推荐最小输入电容 ≥${lr.minInputCapUf}µF，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。`,
        suggestion: `请在 ${label} 的 ${vinPin.name} 与 GND 之间就近放置至少一颗 ≥${lr.minInputCapUf}µF 低 ESR 陶瓷电容（X5R/X7R，耐压满足 ≥1.5x 降额）。`,
        datasheetUrl: comp.datasheetUrl,
        autoFixable: false,
        reviewStatus: 'CONFIRMED',
      });
    }
  }
}

export function runCrossDatasheetChecks(
  snapshot: ProjectSnapshot,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  for (const comp of snapshot.components) {
    const profile = matchDatasheetProfile(comp, profiles);
    if (!profile) continue;

    const compSupplyV = getComponentSupplyVoltage(comp);
    const label = /\?$/.test(comp.designator) ? `${comp.designator}[${comp.partNumber}]` : comp.designator;

    if (profile.pinRules && profile.pinRules.length > 0) {
      checkPinDatasheetRules(snapshot, comp, label, compSupplyV, profile.pinRules, findings);
    }

    checkExposedPadRule(comp, label, profile, findings);

    if (profile.linearRegulator) {
      checkLinearRegulatorRules(snapshot, comp, label, profile.linearRegulator, findings);
    }
  }

  return findings;
}
