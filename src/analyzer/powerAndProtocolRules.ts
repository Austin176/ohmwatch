// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  hasValidVoltageConstraints,
  matchDatasheetProfile,
  type DatasheetConstraintProfile,
} from '../datasheet/specs.ts';
import {
  formatCompLabel,
  isCapacitor,
  isIcOrActive,
  isPolarizedCapacitor,
  isResistor,
} from './componentClassifiers.ts';
import {
  CORE_POWER_PIN_RE,
  EXPOSED_PAD_PIN_RE,
  GROUND_NET_RE,
  POSITIVE_POWER_PIN_RE,
  extractCapacitorRatedVoltage,
  inferUsbCRole,
  isPositivePowerRailNet,
  parsePotentialFromNetName,
  parseSupplySpec,
  parseVoltageFromNetName,
} from './netParsers.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { AuditFinding } from './types.ts';

const NON_LOGIC_POWER_OR_REF_NET_RE =
  /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|avref|vreg|regn|vout|vsys|sys|bat|vbat)$/i;
const NON_LOGIC_POWER_OR_REF_PIN_RE =
  /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|vout|vreg|regn|vin|vcc|vdd|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5|gnd|vss|agnd|dgnd|pgnd|vssa|vssd)$/i;

export interface PowerRuleRunContext {
  snapshot: ProjectSnapshot;
  trustedProfiles: DatasheetConstraintProfile[];
  netToComponents: Map<string, ProjectComponent[]>;
  findings: AuditFinding[];
  unknownVoltagePowerNets: Set<string>;
  unknownVoltageDevices: Set<string>;
  unknownSupplySpecsSet: Set<string>;
  unknownCapRatedSet: Set<string>;
  unknownMinVoltageSet: Set<string>;
  bumpSkipped: (ruleId: string) => void;
  policy?: BoardPolicy;
}

/**
 * Rules 1–4 & 6–7: Type-C CC, power supply ranges, cross-voltage domain checks,
 * capacitor voltage derating & polarity, I2C pull-ups, and IC power/EP pins.
 */
export function runPowerAndProtocolRules(ctx: PowerRuleRunContext): void {
  const {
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
    policy,
  } = ctx;

  const capDeratingFactor = policy?.rules.capDeratingFactor ?? 1.5;
  const i2cPullupPolicy = policy?.rules.i2cPullupPolicy ?? 'required';
  const usbcRoleOverride = policy?.rules.usbcRoleOverride ?? 'auto';

  // Rule 1: PROTO-USBC-CC-PULLDOWN (role-aware; honors policy usbcRoleOverride)
  for (const c of snapshot.components) {
    if (!/type[-_ ]?c|usbc/i.test(`${c.designator} ${c.partNumber}`)) continue;
    const role =
      usbcRoleOverride === 'auto'
        ? inferUsbCRole(c, snapshot)
        : usbcRoleOverride === 'drp'
          ? 'controller_managed'
          : usbcRoleOverride;
    if (role === 'controller_managed' || role === 'source') continue;

    const ccPins = c.pins.filter((p) => /^cc[12]$/i.test(p.name));
    const unconnectedCc = ccPins.filter((p) => !p.net);
    if (ccPins.length > 0 && unconnectedCc.length > 0) {
      const isKnownSink = role === 'sink';
      findings.push({
        ruleId: 'PROTO-USBC-CC-PULLDOWN',
        category: 'protocol',
        severity: isKnownSink ? 'high' : 'medium',
        title: isKnownSink
          ? 'Type-C 受电端 (Sink) CC 引脚未连接 5.1kΩ 下拉电阻'
          : 'Type-C CC 引脚悬空且端口角色待确认（需人工复核 Sink/Source/DRP）',
        designators: [formatCompLabel(c)],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: unconnectedCc.map((p) => `${formatCompLabel(c)}.${p.name}`),
        evidence: isKnownSink
          ? `检测到 Type-C 受电端口 ${formatCompLabel(c)} 的 ${unconnectedCc.map((p) => p.name).join(', ')} 引脚悬空，C-to-C 线缆供电时无法触发上游 5V 输出。`
          : `检测到 Type-C 连接器 ${formatCompLabel(c)} 的 ${unconnectedCc.map((p) => p.name).join(', ')} 悬空，但端口角色（Sink/Source/DRP）未能从网络拓扑唯一确认。`,
        suggestion: isKnownSink
          ? '若确认为纯 5V 受电端 (Sink/UFP)，请在 CC1 与 CC2 各自独立串联 5.1kΩ (Rd) 电阻至 GND（禁止两脚共用单颗电阻）。'
          : '请先人工确认端口角色：Sink 接独立 5.1kΩ 下拉至 GND；Source/DRP 请接入对应 Rp 或 PD/CC 协议控制器。',
        autoFixable: false,
        reviewStatus: isKnownSink ? 'CONFIRMED' : 'REVIEW_REQUIRED',
      });
    }
  }

  // Rule 2: ELEC-POWER-VOLTAGE-RANGE (independent operatingRange, discreteRails, and absoluteMaximum checks)
  for (const c of snapshot.components) {
    // Only TRUSTED profiles (BUILTIN_VERIFIED or PROJECT_APPROVED) with valid voltageConstraints
    // may satisfy voltage bounds or clear unknownSupplySpecs.
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);
    const parsedAttr = parseSupplySpec(c.supplyVoltage, 'component_attribute');
    const dsVc = hasValidVoltageConstraints(dsProfile) ? dsProfile?.voltageConstraints : undefined;
    if (c.supplyVoltage && parsedAttr.kind === 'unknown' && !dsVc) {
      unknownSupplySpecsSet.add(`${formatCompLabel(c)}:${c.supplyVoltage.trim()}`);
    }

    const opRange =
      parsedAttr.kind === 'operatingRange'
        ? parsedAttr
        : dsVc?.operatingRange
          ? { kind: 'operatingRange' as const, ...dsVc.operatingRange }
          : null;

    const discRails =
      parsedAttr.kind === 'discreteRails'
        ? parsedAttr
        : dsVc?.discreteRails
          ? { kind: 'discreteRails' as const, ...dsVc.discreteRails }
          : null;

    const absMax =
      parsedAttr.kind === 'absoluteMaximum'
        ? parsedAttr
        : dsVc?.absoluteMaximum
          ? { kind: 'absoluteMaximum' as const, ...dsVc.absoluteMaximum }
          : null;

    // P3-71: Record max-only supply specs where undervoltage cannot be evaluated
    if (absMax && absMax.min === undefined && !opRange && !discRails) {
      unknownMinVoltageSet.add(`${formatCompLabel(c)}:${c.supplyVoltage?.trim() || `AbsMax ${absMax.max}V`}`);
    }

    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const netV = parseVoltageFromNetName(p.net);
      if (netV === null) {
        if (!GROUND_NET_RE.test(p.net.trim())) {
          unknownVoltagePowerNets.add(p.net);
          unknownVoltageDevices.add(formatCompLabel(c));
        }
        continue;
      }
      const label = formatCompLabel(c);

      // Check absolute maximum independently first if exceeded
      if (absMax && (netV > absMax.max || (absMax.min !== undefined && netV < absMax.min))) {
        findings.push({
          ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
          category: 'electrical',
          severity: 'critical',
          title: '器件供电电压超过绝对最大额定值（Absolute Maximum 击穿烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [p.net],
          evidence: `[${absMax.source}] 器件 ${label} 绝对最大耐压上限为 ${absMax.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
          suggestion: `必须将供电电压降至推荐工作范围内（绝对最大上限 ${absMax.max}V 并非可长期工作的推荐范围）。`,
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
        continue;
      }

      if (opRange) {
        if (netV > opRange.max) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'critical',
            title: '器件供电电压超过推荐工作范围上限（过压风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请改接至 ${opRange.min}V~${opRange.max}V 推荐范围内的电源轨，或在前端增加降压稳压器。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        } else if (netV < opRange.min) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'high',
            title: '器件供电电压低于推荐工作范围下限（欠压异常风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，低于最小工作电压 ${opRange.min}V。`,
            suggestion: `请将供电改至 ${opRange.min}V~${opRange.max}V 范围内的电源轨，或更换宽压型号。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      } else if (discRails) {
        const matchesRail = discRails.values.some((r) => {
          const tol = discRails.toleranceByRail?.[r] ?? 1e-6;
          return Math.abs(netV - r) <= tol;
        });
        if (!matchesRail) {
          const maxRail = Math.max(...discRails.values);
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: netV > maxRail ? 'critical' : 'high',
            title: '器件供电电压不在离散允许档位内',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${discRails.source}] 器件 ${label} 仅支持离散供电档位 ${discRails.values.map((r) => `${r}V`).join(' / ')}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请改接至规格书允许的离散电源档位（${discRails.values.map((r) => `${r}V`).join(' 或 ')}），切勿取档位包络中间值。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      }
    }
  }

  // Rule 3: ELEC-CROSS-VOLTAGE-DOMAIN (indexed by uniqueId with safe fallback to non-ambiguous designator)
  // Excludes illegal over-voltage fault rails (exceeding datasheet/attribute operating max) from a component's valid I/O rail set
  const compDomainsByUid = new Map<string, { comp: ProjectComponent; rails: number[] }>();
  const compDomainsByDes = new Map<string, { comp: ProjectComponent; rails: number[] }>();
  snapshot.components.forEach((c, idx) => {
    if (!isIcOrActive(c)) return;
    const uid = c.uniqueId || `idx_${idx}`;
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);
    const parsedAttr = parseSupplySpec(c.supplyVoltage, 'component_attribute');
    const opMax =
      parsedAttr.kind === 'operatingRange'
        ? parsedAttr.max
        : dsProfile?.voltageConstraints?.operatingRange?.max;

    const allRails = new Set<number>();
    const validRails = new Set<number>();
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v !== null) {
        allRails.add(v);
        if (opMax === undefined || v <= opMax + 0.05) {
          validRails.add(v);
        }
      }
    }
    const chosen = validRails.size > 0 ? validRails : allRails;
    if (chosen.size > 0) {
      const entry = { comp: c, rails: Array.from(chosen).sort((a, b) => a - b) };
      compDomainsByUid.set(uid, entry);
      if (c.designator && !c.designator.includes('?') && !compDomainsByDes.has(c.designator)) {
        compDomainsByDes.set(c.designator, entry);
      }
    }
  });

  for (const net of snapshot.nets) {
    if (
      isPositivePowerRailNet(net.name) ||
      GROUND_NET_RE.test(net.name.trim()) ||
      NON_LOGIC_POWER_OR_REF_NET_RE.test(net.name.trim())
    ) {
      continue;
    }
    const seenKeys = new Set<string>();
    const connectedDomains: Array<{ comp: ProjectComponent; rails: number[] }> = [];
    for (const pinRef of net.pins) {
      if (pinRef.pinName && NON_LOGIC_POWER_OR_REF_PIN_RE.test(pinRef.pinName.trim())) continue;
      const uid = pinRef.uniqueId;
      let domain = uid ? compDomainsByUid.get(uid) : undefined;
      let dedupeKey = uid || '';
      // P2-52: When net.pins[] lacks uniqueId, safely fall back to non-ambiguous designator
      if (!domain && !uid) {
        if (pinRef.designator && !pinRef.designator.includes('?')) {
          domain = compDomainsByDes.get(pinRef.designator);
          dedupeKey = `des:${pinRef.designator}`;
        } else {
          bumpSkipped('ELEC-CROSS-VOLTAGE-DOMAIN');
        }
      }
      if (!domain || !dedupeKey || seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      connectedDomains.push(domain);
    }
    if (connectedDomains.length < 2) continue;

    // Check pairwise rail compatibility: if two ICs share a compatible rail (within 0.6V), do NOT false-positive
    let maxMinGap = 0;
    let worstPair: [typeof connectedDomains[number], typeof connectedDomains[number]] | null = null;
    for (let i = 0; i < connectedDomains.length; i++) {
      for (let j = i + 1; j < connectedDomains.length; j++) {
        const a = connectedDomains[i];
        const b = connectedDomains[j];
        let minPairDiff = Infinity;
        for (const ra of a.rails) {
          for (const rb of b.rails) {
            const diff = Math.abs(ra - rb);
            if (diff < minPairDiff) minPairDiff = diff;
          }
        }
        if (minPairDiff >= 1.2 && minPairDiff > maxMinGap) {
          maxMinGap = minPairDiff;
          worstPair = [a, b];
        }
      }
    }

    if (worstPair) {
      const [a, b] = worstPair;
      findings.push({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        category: 'electrical',
        severity: 'critical',
        title: '不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）',
        designators: [formatCompLabel(a.comp), formatCompLabel(b.comp)],
        componentIds: [a.comp.uniqueId, b.comp.uniqueId].filter(Boolean),
        nets: [net.name],
        evidence: `信号网络 ${net.name} 同时直连了 ${formatCompLabel(a.comp)}(${a.rails.map((v) => `${v}V`).join('/')}) 与 ${formatCompLabel(b.comp)}(${b.rails.map((v) => `${v}V`).join('/')})，供电域无交集且最小压差达 ${maxMinGap.toFixed(1)}V。`,
        suggestion: '请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。',
        autoFixable: false,
      });
    }
  }

  // Rule 4: DERATE-CAP-VOLTAGE + Polarity + Unknown potential review
  for (const c of snapshot.components) {
    if (!isCapacitor(c)) continue;
    const label = formatCompLabel(c);

    // Polarized reverse-bias check
    if (isPolarizedCapacitor(c) && c.pins.length >= 2) {
      const posPin = c.pins.find((p) => p.name === '+' || /^(a|anode|pos|1)$/i.test(p.name));
      const negPin = c.pins.find((p) => p !== posPin && (p.name === '-' || /^(c|cathode|neg|2)$/i.test(p.name)));
      if (posPin?.net && negPin?.net) {
        const vPos = parsePotentialFromNetName(posPin.net);
        const vNeg = parsePotentialFromNetName(negPin.net);
        if (vPos !== null && vNeg !== null && vPos < vNeg) {
          findings.push({
            ruleId: 'ELEC-CAP-POLARITY-REVERSED',
            category: 'electrical',
            severity: 'critical',
            title: '极性电容正负极反接（反向偏置击穿/起火风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [posPin.net, negPin.net],
            evidence: `极性电容 ${label} 正极接入 ${posPin.net}(${vPos}V)，负极接入 ${negPin.net}(${vNeg}V)，承受反向电压 ${(vNeg - vPos).toFixed(1)}V。`,
            suggestion: '立即调换极性电容正负极连接，或改用无极性 MLCC 陶瓷电容。',
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      }
    }

    const ratedV = extractCapacitorRatedVoltage(c);
    if (ratedV === null) {
      unknownCapRatedSet.add(formatCompLabel(c));
      continue;
    }

    const connectedPins = c.pins.filter((p) => Boolean(p.net));
    if (connectedPins.length === 0) continue;

    const knownPotentials: Array<{ net: string; v: number }> = [];
    const unknownNets: string[] = [];
    for (const p of connectedPins) {
      const pot = parsePotentialFromNetName(p.net);
      if (pot !== null) {
        knownPotentials.push({ net: p.net, v: pot });
      } else {
        unknownNets.push(p.net);
      }
    }

    if (knownPotentials.length >= 2) {
      let bestA = knownPotentials[0];
      let bestB = knownPotentials[1];
      let maxDiff = 0;
      for (let i = 0; i < knownPotentials.length; i++) {
        for (let j = i + 1; j < knownPotentials.length; j++) {
          const diff = Math.abs(knownPotentials[i].v - knownPotentials[j].v);
          if (diff >= maxDiff) {
            maxDiff = diff;
            bestA = knownPotentials[i];
            bestB = knownPotentials[j];
          }
        }
      }
      const appliedV = Number(maxDiff.toFixed(2));
      const citedNets = Array.from(new Set([bestA.net, bestB.net]));
      if (appliedV > 0 && ratedV < appliedV * capDeratingFactor) {
        findings.push({
          ruleId: 'DERATE-CAP-VOLTAGE',
          category: 'derating',
          severity: ratedV <= appliedV ? 'critical' : 'high',
          title: '电容耐压裕量不足（DC-Bias 容值衰减或击穿风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: citedNets,
          evidence: `电容 ${label} 标称耐压 ${ratedV}V，两端实际电势差 ${appliedV}V（${citedNets.join(' ↔ ')}），低于 ${capDeratingFactor}x 工程降额要求（需 >= ${(appliedV * capDeratingFactor).toFixed(1)}V）。`,
          suggestion: `建议结合纹波与瞬态尖峰更换为耐压 >= ${Math.ceil(appliedV * Math.max(2, capDeratingFactor))}V 的 X5R/X7R 电容。`,
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    } else if (knownPotentials.length === 1 && unknownNets.length > 0) {
      const known = knownPotentials[0];
      if (Math.abs(known.v) > 0) {
        findings.push({
          ruleId: 'DERATE-CAP-UNKNOWN-POTENTIAL',
          category: 'derating',
          severity: 'medium',
          title: '电容一端电势未知，无法自动判定压差降额（需人工复核）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [known.net, ...unknownNets],
          evidence: `电容 ${label}（耐压 ${ratedV}V）一端接 ${known.net}(${known.v}V)，另一端接未知电位网络 ${unknownNets.join(', ')}（如自举/开关/偏置节点），不能默认对地计算压差。`,
          suggestion: `请结合拓扑人工复核该电容两端最大稳态与瞬态压差是否满足 >=${capDeratingFactor}x 降额。`,
          autoFixable: false,
          reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  }

  // Rule 6: PROTO-I2C-MISSING-PULLUP (skipped on sensor-breakout boards where host provides pull-ups)
  if (i2cPullupPolicy === 'required') {
    for (const net of snapshot.nets) {
      if (!/(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(net.name)) continue;
      const compsOnNet = netToComponents.get(net.name) ?? [];
      const pullUpResistors = compsOnNet.filter((c) => {
        if (!isResistor(c)) return false;
        const connectedToSignal = c.pins.some((p) => p.net === net.name);
        const connectedToPositiveRail = c.pins.some(
          (p) => p.net && p.net !== net.name && isPositivePowerRailNet(p.net),
        );
        return connectedToSignal && connectedToPositiveRail;
      });

      if (pullUpResistors.length === 0) {
        findings.push({
          ruleId: 'PROTO-I2C-MISSING-PULLUP',
          category: 'protocol',
          severity: 'medium',
          title: 'I2C 总线网络未检测到上拉电阻',
          designators: net.pins.map((p) => p.designator),
          nets: [net.name],
          evidence: `检测到 I2C 信号网络 ${net.name}，但未发现两端分别连接该信号与合法 I/O 正电源轨的上拉电阻。`,
          suggestion: '请确认总线 I/O 电压域、速率模式与总线电容 Cb 后，按 NXP UM10204 公式 Rp_min=(Vpullup-VOLmax)/IOL、Rp_max=tr/(0.8473*Cb) 选型上拉电阻（未知电源域切勿盲目接 3.3V）。',
          autoFixable: false,
          reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  } else {
    bumpSkipped('PROTO-I2C-MISSING-PULLUP');
  }

  // Rule 7: ELEC-IC-UNCONNECTED-POWER + Explicit EP/Thermal Pad Datasheet Review
  for (const c of snapshot.components) {
    if (!isIcOrActive(c)) continue;
    const label = formatCompLabel(c);
    // Only TRUSTED profiles (BUILTIN_VERIFIED or PROJECT_APPROVED) may suppress ELEC-EP-CONNECTION-REVIEW
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);

    const floatingCorePower = c.pins.filter((p) => CORE_POWER_PIN_RE.test(p.name) && !p.net);
    const floatingEpPins = c.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && !p.net);

    // If datasheet explicitly mandates EP -> GND (e.g. TP4056), include in unconnected power error
    const mandatedEpFloating = dsProfile?.epConnection === 'GND' ? floatingEpPins : [];
    const unknownEpFloating = dsProfile?.epConnection === undefined ? floatingEpPins : [];

    const confirmedFloating = [...floatingCorePower, ...mandatedEpFloating];
    if (confirmedFloating.length > 0) {
      findings.push({
        ruleId: 'ELEC-IC-UNCONNECTED-POWER',
        category: 'electrical',
        severity: 'critical',
        title: '芯片供电/接地或受控手册规定的散热焊盘悬空未连接',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: confirmedFloating.map((p) => `${label}.${p.name}(#${p.number})`),
        evidence: `器件 ${label} 的关键电源/地引脚 ${confirmedFloating.map((p) => `${p.name}(#${p.number})`).join(', ')} 尚未接入网络${mandatedEpFloating.length > 0 && dsProfile?.epSectionRef ? `（依据 ${dsProfile.epSectionRef}）` : ''}。`,
        suggestion: '请按芯片规格书将 VCC/VDD、GND 及明确要求接地的散热焊盘连接至对应网络，并就近配置去耦电容。',
        autoFixable: false,
        reviewStatus: 'CONFIRMED',
      });
    }

    if (unknownEpFloating.length > 0) {
      findings.push({
        ruleId: 'ELEC-EP-CONNECTION-REVIEW',
        category: 'electrical',
        severity: 'medium',
        title: '芯片底部散热焊盘 (EP/PAD) 悬空，需按封装规格书确认电位（严禁默认接地）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: unknownEpFloating.map((p) => `${label}.${p.name}(#${p.number})`),
        evidence: `器件 ${label}(${c.partNumber}) 的散热焊盘 ${unknownEpFloating.map((p) => `${p.name}(#${p.number})`).join(', ')} 未连接，且当前受控资料库未收录该型号 EP 电位规定（部分负压/高压/运放/转换器芯片 EP 须接 VEE/VIN 或浮空）。`,
        suggestion: '请查阅该具体型号与封装后缀的原厂 Datasheet，确认 Exposed Pad 应接 GND、特定电源轨还是保持电气浮空，切勿盲目接地。',
        autoFixable: false,
        reviewStatus: 'REVIEW_REQUIRED',
      });
    }
  }
}
