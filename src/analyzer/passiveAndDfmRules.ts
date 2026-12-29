// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { assignedPadNet, type CircuitContext } from './circuitContext.ts';
import {
  formatCompLabel,
  tvsDirection,
  isCapacitor,
  isIcOrActive,
  isLed,
  isMechanicalOrMountingPart,
  isPopulated,
  isPopulatedResistor,
  isResistor,
  isSinglePinBomAccessoryPlaceholder,
  isTwoPinDiode,
  isTwoPinPassiveForOpenCheck,
} from './componentClassifiers.ts';
import {
  GROUND_NET_RE,
  isPositivePowerRailNet,
  parsePotentialFromNetName,
  parseResistanceOhms,
  parseResistorRatedPowerW,
  parseVoltageFromNetName,
} from './netParsers.ts';
import { auditBomSmtCostdown } from '../bom/smtCostAudit.ts';
import type { AuditFinding } from './types.ts';

export interface PassiveAndDfmContext {
  snapshot: ProjectSnapshot;
  netlistAvailable: boolean;
  netToComponents: Map<string, ProjectComponent[]>;
  findings: AuditFinding[];
  policy?: BoardPolicy;
  circuitContext?: CircuitContext;
  evaluated?: Set<string>;
  onUnknownRail?: (net: string, component: ProjectComponent) => void;
  bumpSkipped?: (ruleId: string) => void;
  includeSch?: boolean;
  includePcb?: boolean;
}

const COMP_IDS = (c: ProjectComponent) => (c.uniqueId ? [c.uniqueId] : undefined);

/**
 * Rules 5, 8, 9, 10: LED current limiting, isolated components, single-ended open passives,
 * power-rail shorting & power-derating resistors, reversed catch/shunt diodes, unannotated designators,
 * JLCPCB SMT extended parts, and native SCH/PCB DRC propagation.
 */
export function runPassiveAndDfmRules(ctx: PassiveAndDfmContext): void {
  const { snapshot, netlistAvailable, netToComponents, findings, policy, circuitContext, bumpSkipped, includeSch = true, includePcb = true } = ctx;
  const resolveVoltage = (net: string): number | null => (circuitContext ? circuitContext.resolveNetVoltage(net) : parseVoltageFromNetName(net));
  const resolvePotential = (net: string): number | null => (circuitContext ? circuitContext.resolveNetPotential(net) : parsePotentialFromNetName(net));
  const uncertainDesSet = new Set((snapshot.uncertainDesignators ?? []).map((d) => d.trim().toUpperCase()));
  const isUncertainComp = (c: ProjectComponent): boolean =>
    snapshot.netlistSource !== 'jlceda_netlist_v2' && uncertainDesSet.has(c.designator.trim().toUpperCase());

  if (includeSch) {
    // Follow installed resistors only. Zero-ohm paths have priority over
    // every positive-resistance path, and supply/driver nodes end a path.
    const traceTerminal = (start: string, other: string) => {
      const direct = new Set([start]), series = new Set<string>();
      const seen = new Set<string>();
      const endpoints: { net: string; kind: 'rail' | 'ground' | 'driver' | 'unknown'; limited: boolean }[] = [];
      for (const queue of [direct, series]) {
        const limited = queue === series;
        for (const net of queue) {
          if (seen.has(net) || net === other) continue;
          seen.add(net);
          const peers = (netToComponents.get(net) ?? []).filter(isPopulated);
          // An enable input is a load on the indicator node, not a parallel driver.
          const drivers = peers.filter(d => isIcOrActive(d) &&
            d.pins.some(p => p.net.trim() === net && !/^(?:EN|ENABLE|SHDN)$/i.test(p.name.trim())));
          const uncertainDriver = drivers.some(d => /constant[- ]current|恒流/i.test([d.partNumber, d.displayName, d.description].join(' ')));
          const kind = GROUND_NET_RE.test(net) ? 'ground'
            : (circuitContext?.isRailCandidate(net) ?? isPositivePowerRailNet(net)) ? 'rail'
            : uncertainDriver ? 'unknown'
            : drivers.length || /^(?:gpio|io|p[a-e]\d|pin|led_?ctrl|led_?drv)/i.test(net) ? 'driver' : null;
          if (kind) {
            endpoints.push({ net, kind, limited });
            continue;
          }
          for (const r of peers) {
            if (!isPopulatedResistor(r)) continue;
            const ohms = parseResistanceOhms(r);
            if (ohms === null || ohms < 0) continue;
            const pairs = r.pins.length === 2 ? [[r.pins[0].net, r.pins[1].net]]
              : r.resistorArrayChannels?.map(ch => [ch.netA, ch.netB]) ?? [];
            for (const [a, b] of pairs) {
              const next = a.trim() === net ? b.trim() : b.trim() === net ? a.trim() : '';
              if (next && next !== net) (limited || ohms > 0 ? series : direct).add(next);
            }
          }
        }
        if (endpoints.length) break;
      }
      return endpoints;
    };
    for (const c of snapshot.components) {
      if (!isPopulated(c) || !isLed(c) || c.pins.length !== 2) continue;
      const [a, b] = c.pins.map(p => p.net.trim());
      if (!a || !b || a === b) continue;
      const sides = [traceTerminal(a, b), traceTerminal(b, a)];
      const terminals = sides.flat();
      const nets = [...new Set([a, b, ...terminals.map(t => t.net)])];
      const label = formatCompLabel(c);
      const hasPower = terminals.some(t => t.kind === 'rail');
      const hasGnd = terminals.some(t => t.kind === 'ground');
      const limited = terminals.some(t => t.limited);
      const unknownRails = terminals.filter(t => t.kind === 'rail' && resolveVoltage(t.net) === null).map(t => t.net);
      for (const net of unknownRails) ctx.onUnknownRail?.(net, c);
      const direct = !limited && hasPower && hasGnd;
      const base = { ruleId: 'ELEC-LED-CURRENT-LIMIT', category: 'electrical' as const, severity: 'high' as const,
        designators: [label], componentIds: COMP_IDS(c), nets, autoFixable: false };
      if (unknownRails.length || sides.some(s => s.length !== 1) || terminals.some(t => t.kind === 'unknown') ||
          (terminals[0].kind === terminals[1].kind && terminals[0].kind !== 'driver')) {
        findings.push({ ...base, conclusion: 'UNKNOWN', reviewStatus: 'REVIEW_REQUIRED',
          title: 'LED 驱动或供电证据不足，限流无法核实',
          evidence: `LED ${label} 接入 ${nets.join('、')}。${direct ? '两端直连电源与地，回路中未串联限流电阻。' : ''}` +
            (unknownRails.length ? unknownRails.join('、') + ' 的电压未知。' : '无法确认唯一电流路径或恒流驱动方式。'),
          suggestion: '核实驱动方式、电源电压及实装串联电阻。' });
      } else if (limited) {
        ctx.evaluated?.add(base.ruleId);
      } else {
        findings.push({ ...base, conclusion: direct ? 'FAIL' : 'RISK',
          title: direct ? 'LED 两端直连电源与地（缺少串联限流电阻）' : 'LED 与驱动信号直连且未检测到串联限流电阻（过流/IO 损坏风险）',
          evidence: `检测到 LED ${label} 直接接入 ${nets.join(' 与 ')}，回路中未串联限流电阻。`,
          suggestion: '请确认驱动芯片是否内置恒流源，否则必须在 LED 支路串联合适的限流电阻（R=(Vdrive-Vf)/I）。',
          reviewStatus: direct ? 'CONFIRMED' : 'REVIEW_REQUIRED' });
      }
    }

    // Rule 8: isolated, open BJT emitter, single-ended open passives, short/over-power resistors, reversed diodes
    if (netlistAvailable) {
      const isolated: ProjectComponent[] = [];
      const positiveSwitchNodes = new Map<string, string>();
      const instanceGroups = new Map<string, ProjectComponent[]>();
      for (let i = 0; i < snapshot.components.length; i++) {
        const c = snapshot.components[i];
        const uid = c.uniqueId?.trim() || '';
        const des = c.designator?.trim() || '';
        const key = uid && des ? `${uid}::${des}` : `idx_${i}`;
        const list = instanceGroups.get(key) ?? [];
        list.push(c);
        instanceGroups.set(key, list);
        if (isIcOrActive(c) && c.pins.some((p) => Boolean(p.net) && /^(vin|in|vbus|vbat|vcc|vdd|boot|bst|btst)$/i.test(p.name))) {
          for (const p of c.pins) if (p.net && /^(sw|ph|lx|phase|sw\d+)$/i.test(p.name)) positiveSwitchNodes.set(p.net, `${formatCompLabel(c)}.${p.name}(#${p.number})`);
        }
      }

      for (const group of instanceGroups.values()) {
        if (group.some(isUncertainComp)) continue;
        if (group.some((c) => isMechanicalOrMountingPart(c) || isSinglePinBomAccessoryPlaceholder(c))) continue;
        const totalPins = group.reduce((sum, c) => sum + c.pins.length, 0);
        if (totalPins > 0) ctx.evaluated?.add('ELEC-ISOLATED-COMPONENT');
        if (totalPins > 0 && group.every((c) => c.pins.every((p) => !p.net))) isolated.push(group.find(c => c.addIntoBom !== false) ?? group[0]);
      }

      const excluded = isolated.filter(c => c.addIntoBom === false);
      if (excluded.length) {
        findings.push({
          ruleId: 'ELEC-ISOLATED-COMPONENT', category: 'electrical', severity: 'low', conclusion: 'RISK',
          title: '未纳入 BOM 的孤立器件', designators: excluded.map(formatCompLabel),
          componentIds: excluded.map(c => c.uniqueId).filter(Boolean), nets: [],
          evidence: '器件未纳入 BOM 且无已解析的网络连接。', suggestion: '确认是否为预留或草稿器件。', autoFixable: false,
        });
      }
      const populated = isolated.filter(c => c.addIntoBom !== false);
      if (populated.length > 0) {
        findings.push({
          ruleId: 'ELEC-ISOLATED-COMPONENT', category: 'electrical', severity: 'high',
          title: '存在完全孤立器件（所有引脚均未连线）',
          designators: populated.map(formatCompLabel), componentIds: populated.map((c) => c.uniqueId).filter(Boolean), nets: [],
          evidence: `共有 ${populated.length} 个器件的所有引脚均未连接任何导线或网络标签，疑似漏连或冗余放置。`,
          suggestion: '核实这些器件是否遗漏连线，或将其从原理图中移除。', autoFixable: false,
        });
      }

      for (const c of snapshot.components) {
        if (isUncertainComp(c)) continue;
        // 8a: Open BJT Emitter
        if (c.addIntoBom !== false && c.pins.length === 3 && !isIcOrActive(c)) {
          const bPin = c.pins.find((p) => /^b(?:ase)?$/i.test(p.name.trim()));
          const cPin = c.pins.find((p) => p !== bPin && /^c(?:ollector)?$/i.test(p.name.trim()));
          const ePin = c.pins.find((p) => p !== bPin && p !== cPin && /^e(?:mitter)?$/i.test(p.name.trim()));
          if (bPin && cPin && ePin && (bPin.net?.trim() || cPin.net?.trim())) ctx.evaluated?.add('ELEC-BJT-OPEN-EMITTER');
          if (bPin && cPin && ePin && !ePin.net?.trim() && (Boolean(bPin.net?.trim()) || Boolean(cPin.net?.trim()))) {
            const label = formatCompLabel(c);
            const connNets = [bPin.net?.trim(), cPin.net?.trim()].filter((n): n is string => Boolean(n));
            const openRef = `${label}.${ePin.name}(#${ePin.number})`;
            findings.push({
              ruleId: 'ELEC-BJT-OPEN-EMITTER', category: 'electrical', severity: 'high', authority: 'L1', conclusion: 'FAIL',
              factSources: ['eda_direct'],
              title: `三极管发射极悬空（${label}.${ePin.name} -> OPEN）`,
              designators: [label], componentIds: COMP_IDS(c), nets: [...connNets, openRef],
              evidence: `检测到三极管 ${label}(${c.partNumber}) 的基极/集电极已接入电路（${connNets.join(', ')}），但发射极 ${ePin.name}(#${ePin.number}) 处于悬空状态（OPEN），晶体管无法形成有效导通/偏置回路。`,
              suggestion: `请核实 ${label} 发射极 ${ePin.name}(#${ePin.number}) 是否漏接地、串联采样电阻或接电源轨；若为预留未贴片器件请设为 DNP。`,
              autoFixable: false, reviewStatus: 'CONFIRMED',
            });
          }
        }
        // 8b: Single-ended open 2-pin passive
        if (isTwoPinPassiveForOpenCheck(c)) {
          ctx.evaluated?.add('ELEC-PASSIVE-SINGLE-ENDED-OPEN');
          const conn = c.pins.filter((p) => Boolean(p.net));
          const open = c.pins.filter((p) => !p.net);
          if (conn.length === 1 && open.length === 1) {
            const label = formatCompLabel(c);
            const padNet = assignedPadNet(snapshot, c, open[0].number);
            if (padNet) {
              findings.push({
                ruleId: 'ELEC-PASSIVE-SINGLE-ENDED-OPEN', category: 'electrical', severity: 'medium',
                conclusion: 'RISK', reviewStatus: 'REVIEW_REQUIRED', autoFixable: false,
                title: '原理图单端缺网，PCB 焊盘已有网络', designators: [label], componentIds: COMP_IDS(c), nets: [padNet],
                evidence: `${label}.${open[0].number} 原理图未读到连接，PCB 焊盘标为 ${padNet}。`,
                suggestion: '核对符号与焊盘编号、隐式连接和版本同步，再检查实际走线。',
              });
              continue;
            }
            const openRef = `${label}.${open[0].name || open[0].number}(#${open[0].number})`;
            findings.push({
              ruleId: 'ELEC-PASSIVE-SINGLE-ENDED-OPEN', category: 'electrical', severity: 'high',
              title: '两脚被动器件单端悬空（仅一端连线，未形成有效电气回路）',
              designators: [label], componentIds: COMP_IDS(c), nets: [conn[0].net, openRef],
              evidence: `检测到两脚被动器件 ${label}(${c.partNumber}${c.value ? ` ${c.value}` : ''}) 仅引脚 ${conn[0].name || conn[0].number}(#${conn[0].number}) 接入 ${conn[0].net}，另一端 ${openRef} 处于悬空状态（OPEN），该器件实际未接入电路。`,
              suggestion: '请核实原理图导线/网络标号是否遗漏连接（如电源退耦电容、限流/上拉电阻或保险丝漏连）；若确为预留未贴片器件，请将其设为不加入 BOM（DNP）或移除。',
              autoFixable: false, reviewStatus: 'CONFIRMED',
            });
          }
        }

        // 8c & 8c2: Resistor short (<=1 ohm) and power derating (>1 ohm)
        if (isPopulatedResistor(c) && c.pins.length === 2) {
          const netA = c.pins[0].net?.trim(), netB = c.pins[1].net?.trim();
          const ohms = netA && netB && netA !== netB ? parseResistanceOhms(c) : null;
          if (ohms !== null && netA && netB) {
            const label = formatCompLabel(c);
            const rDisplay = c.value?.trim() || `${ohms}Ω`;
            if (ohms <= 1.0) {
              const aGnd = GROUND_NET_RE.test(netA), bGnd = GROUND_NET_RE.test(netB);
              const vA = resolveVoltage(netA), vB = resolveVoltage(netB);
              const aPos = isPositivePowerRailNet(netA) || (vA !== null && vA > 0);
              const bPos = isPositivePowerRailNet(netB) || (vB !== null && vB > 0);
              ctx.evaluated?.add('ELEC-POWER-RAIL-SHORT-RESISTOR');
              const p2g = (aPos && bGnd) || (bPos && aGnd);
              const r2r = vA !== null && vB !== null && Math.abs(vA - vB) >= 0.5;
              if (p2g || r2r) {
                const railV = p2g ? (aPos ? vA : vB) : Math.abs(vA! - vB!);
                const estStr = railV !== null && ohms > 0
                  ? `，在 ${railV.toFixed(2).replace(/\.00$/, '')}V 压差下理论短路电流约 ${(railV / ohms).toFixed(1)}A、功耗约 ${((railV * railV) / ohms).toFixed(1)}W`
                  : '，相当于直接死短路';
                findings.push({
                  ruleId: 'ELEC-POWER-RAIL-SHORT-RESISTOR', category: 'electrical', severity: 'critical',
                  title: p2g ? '超低阻值电阻直跨正电源与地（电源死短路/烧毁风险）' : '超低阻值电阻直连不同电压电源轨（跨轨短路风险）',
                  designators: [label], componentIds: COMP_IDS(c), nets: [netA, netB],
                  evidence: `检测到电阻 ${label}(${c.partNumber}，阻值 ${rDisplay}) 直接跨接在 ${netA} 与 ${netB} 之间${estStr}。`,
                  suggestion: '请立即核查原理图连线与阻值选型：电流采样电阻应串联在负载/电源支路中（切勿并联在电源与地之间），0Ω 跳线不得跨接不同电势电源轨与地。',
                  autoFixable: false, reviewStatus: 'CONFIRMED',
                });
              }
            } else {
              const vA = resolvePotential(netA), vB = resolvePotential(netB);
              const dv = vA !== null && vB !== null ? Math.abs(vA - vB) : 0;
              const pW = dv >= 0.5 ? (dv * dv) / ohms : 0;
              if (pW >= 0.03) {
                const rated = parseResistorRatedPowerW(c);
                if (rated !== null) ctx.evaluated?.add('DERATE-RESISTOR-POWER');
                const recW = (pW / 0.7).toFixed(2);
                const baseMeta = { ruleId: 'DERATE-RESISTOR-POWER', category: 'derating' as const, designators: [label], componentIds: COMP_IDS(c), nets: [netA, netB], autoFixable: false };
                if (rated && pW > rated.watts) {
                  findings.push({
                    ...baseMeta, severity: 'critical', authority: 'L0', conclusion: 'FAIL', factSources: ['eda_direct', 'deterministic_formula'], reviewStatus: 'CONFIRMED',
                    title: `电阻稳态功耗超出额定功率（${pW.toFixed(3)}W > ${rated.watts}W，过热烧毁风险）`,
                    evidence: `电阻 ${label}(${c.partNumber}，${rDisplay}) 跨接在 ${netA}(${vA}V) 与 ${netB}(${vB}V) 之间，压差 ${dv.toFixed(2)}V，按 P=V²/R 算得稳态功耗 ${pW.toFixed(3)}W，超出额定功率 ${rated.watts}W（${rated.basis}）。`,
                    suggestion: `请增大阻值或更换额定功率 ≥ ${recW}W 的大封装/功率电阻（建议满足 70% 功率降额）。`,
                    structuredEvidence: {
                      target: `${label} (${rDisplay})`, actualValue: `${pW.toFixed(3)}W (ΔV=${dv.toFixed(2)}V across ${ohms}Ω)`,
                      allowedValue: `<= ${rated.watts}W rated (<= ${(rated.watts * 0.7).toFixed(3)}W derated @70%)`, basis: `P = V^2 / R; ${rated.basis}`,
                      applicability: '2-pin BOM resistor > 1Ω bridging two resolved potentials', impact: 'Resistor exceeds maximum power rating and risks thermal failure or PCB scorching',
                      remediation: `Increase resistance or upgrade to >= ${recW}W rated resistor`,
                    },
                  });
                } else if (rated && pW > rated.watts * 0.7) {
                  const pct = ((pW / rated.watts) * 100).toFixed(0);
                  findings.push({
                    ...baseMeta, severity: 'medium', authority: 'L2', conclusion: 'RISK', factSources: ['eda_direct', 'deterministic_formula'], reviewStatus: 'REVIEW_REQUIRED',
                    title: `电阻稳态功耗超出 70% 降额裕量（${pW.toFixed(3)}W / ${rated.watts}W）`,
                    evidence: `电阻 ${label}(${c.partNumber}，${rDisplay}) 跨接在 ${netA}(${vA}V) 与 ${netB}(${vB}V) 之间，按 P=V²/R 算得功耗 ${pW.toFixed(3)}W，占额定功率 ${rated.watts}W（${rated.basis}）的 ${pct}%，超过 70% 工程降额建议。`,
                    suggestion: `建议升级至更大封装或更高额定功率（≥ ${recW}W）以留足高温降额裕量。`,
                    structuredEvidence: {
                      target: `${label} (${rDisplay})`, actualValue: `${pW.toFixed(3)}W (${pct}% of ${rated.watts}W)`,
                      allowedValue: `<= ${(rated.watts * 0.7).toFixed(3)}W (70% derating)`, basis: `P = V^2 / R; ${rated.basis}`,
                      applicability: '2-pin BOM resistor > 1Ω bridging two resolved potentials', impact: 'Elevated operating temperature reduces reliability under high ambient temperatures',
                      remediation: `Upgrade resistor power rating to >= ${recW}W`,
                    },
                  });
                } else if (!rated && pW >= 0.125) {
                  findings.push({
                    ...baseMeta, severity: 'medium', authority: 'L2', conclusion: 'UNKNOWN', factSources: ['eda_direct', 'deterministic_formula', 'unknown_or_conflict'], reviewStatus: 'REVIEW_REQUIRED',
                    title: `电阻功耗达 ${pW.toFixed(3)}W 但缺少封装/额定功率信息（需人工核对）`,
                    evidence: `电阻 ${label}(${c.partNumber}，${rDisplay}) 跨接在 ${netA}(${vA}V) 与 ${netB}(${vB}V) 之间，按 P=V²/R 算得稳态功耗 ${pW.toFixed(3)}W，但未能从元件属性或封装识别其额定功率，无法判定是否过载。`,
                    suggestion: `请补充该电阻的封装或额定功率参数，并确认其额定功率 ≥ ${recW}W。`,
                    structuredEvidence: {
                      target: `${label} (${rDisplay})`, actualValue: `${pW.toFixed(3)}W (ΔV=${dv.toFixed(2)}V across ${ohms}Ω)`,
                      allowedValue: 'Unknown (missing resistor package/wattage rating)', basis: 'P = V^2 / R; resistor power rating absent',
                      applicability: '2-pin BOM resistor > 1Ω with P >= 0.125W and unknown power rating', impact: 'Cannot verify thermal safety without resistor rated wattage',
                      remediation: `Specify resistor wattage/package and ensure rating >= ${recW}W`,
                    },
                  });
                }
              }
            }
          }
        }

        // 8d: Reversed diode
        if (isTwoPinDiode(c) && isPopulated(c)) {
          const direction = tvsDirection(c);
          if (direction === 'bidirectional') continue;
          if (direction === 'conflict') {
            findings.push({ ruleId: 'ELEC-DIODE-POLARITY-REVERSED', category: 'electrical', severity: 'low', conclusion: 'UNKNOWN',
              title: 'TVS 极性资料冲突', designators: [formatCompLabel(c)], componentIds: COMP_IDS(c),
              nets: c.pins.map(p => p.net).filter(Boolean), evidence: [c.partNumber, c.displayName, c.description].join(' '),
              suggestion: '核对完整型号及单向、双向说明后检查极性。', autoFixable: false });
            continue;
          }
          const anodePin = c.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim()));
          const cathodePin = c.pins.find((p) => p !== anodePin && /^(k|c|cathode|-)$/i.test(p.name.trim()));
          if (anodePin?.net && cathodePin?.net && anodePin.net !== cathodePin.net && GROUND_NET_RE.test(cathodePin.net.trim())) {
            const label = formatCompLabel(c);
            const swOwner = positiveSwitchNodes.get(anodePin.net);
            const anodeV = resolveVoltage(anodePin.net);
            if (anodeV !== null || swOwner) ctx.evaluated?.add('ELEC-DIODE-POLARITY-REVERSED');
            if (swOwner) {
              findings.push({
                ruleId: 'ELEC-DIODE-POLARITY-REVERSED', category: 'electrical', severity: 'critical',
                title: '开关电源续流二极管正负极反接（上电直通短路烧毁风险）', designators: [label], componentIds: COMP_IDS(c), nets: [anodePin.net, cathodePin.net],
                evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 接开关节点 ${anodePin.net}（连接 ${swOwner}），阴极 ${cathodePin.name}(#${cathodePin.number}) 直接接 ${cathodePin.net}；当高边开关管导通时将正向直通对地短路。`,
                suggestion: '降压转换器续流二极管必须为阳极 (A) 接 GND、阴极 (K) 接 SW/PH 开关节点，请立即调换二极管方向。',
                autoFixable: false, reviewStatus: 'CONFIRMED',
              });
            } else if (anodeV !== null && anodeV >= 1.5) {
              findings.push({
                ruleId: 'ELEC-DIODE-POLARITY-REVERSED', category: 'electrical', severity: 'critical',
                title: '电源轨并联二极管正负极反接（正向导通短路烧毁风险）', designators: [label], componentIds: COMP_IDS(c), nets: [anodePin.net, cathodePin.net],
                evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 直连正电源轨 ${anodePin.net}(${anodeV}V)，阴极 ${cathodePin.name}(#${cathodePin.number}) 接 ${cathodePin.net}，上电即正向导通造成电源短路。`,
                suggestion: '电源保护/防反接/单向 TVS 二极管并联在正电源与地之间时，阴极 (K) 必须接正电源轨、阳极 (A) 接 GND，请立即核查极性。',
                autoFixable: false, reviewStatus: 'CONFIRMED',
              });
            }
          }
        }
      }
    }

    // Rule 9: DFM-UNANNOTATED-DESIGNATOR
    if (snapshot.components.length) ctx.evaluated?.add('DFM-UNANNOTATED-DESIGNATOR');
    const unannotatedLabels = Array.from(new Set([
      ...snapshot.components.filter((c) => /\?$/.test(c.designator)).map(formatCompLabel),
      ...(snapshot.unannotatedFromSource ?? []),
    ]));
    const autoRefDesItems = snapshot.schDrcItems.filter((i) => i.rule === 'AUTOREFDES');
    if (unannotatedLabels.length > 0) {
      findings.push({
        ruleId: 'DFM-UNANNOTATED-DESIGNATOR', category: 'dfm', severity: 'medium',
        title: '存在未编号位号（含 "?" 或空位号），影响 BOM 与 SMT 贴片坐标对应', designators: unannotatedLabels, nets: [],
        evidence: `共有 ${unannotatedLabels.length} 个器件尚未完成位号自动编号。`,
        suggestion: '可通过 OhmWatch 受控审批计划（plan -> approve -> apply）在隔离副本中安全分配唯一位号。', autoFixable: true,
      });
    } else if (autoRefDesItems.length > 0) {
      findings.push({
        ruleId: 'DFM-UNANNOTATED-DESIGNATOR', category: 'dfm', severity: 'medium',
        title: '原理图 DRC 报告存在未编号器件（AUTOREFDES）', designators: [], nets: [],
        evidence: `原理图 DRC 报告 ${autoRefDesItems.length} 项 AUTOREFDES 警告，但已采集器件中未发现 "?" 位号（可能位于未采集的图纸页或非 BOM 图元）。`,
        suggestion: '请检查全部原理图图纸页的位号编号状态，或在嘉立创EDA中执行自动编号检查。',
        autoFixable: false, reviewStatus: 'REVIEW_REQUIRED', aggregate: { total: autoRefDesItems.length },
      });
    }

    // Rule 9b: DFM-DUPLICATE-DESIGNATOR (distinct uniqueIds sharing same annotated designator)
    const byAnnotatedDes = new Map<string, Map<string, ProjectComponent>>();
    for (let i = 0; i < snapshot.components.length; i++) {
      const c = snapshot.components[i];
      const des = c.designator.trim();
      if (!des || des.includes('?')) continue;
      const norm = des.toUpperCase();
      const instKey = c.uniqueId?.trim() || `idx_${i}`;
      let map = byAnnotatedDes.get(norm);
      if (!map) byAnnotatedDes.set(norm, (map = new Map()));
      if (!map.has(instKey)) map.set(instKey, c);
    }
    if (byAnnotatedDes.size) ctx.evaluated?.add('DFM-DUPLICATE-DESIGNATOR');
    const duplicateCollisions = Array.from(byAnnotatedDes.entries())
      .filter(([, instMap]) => instMap.size > 1)
      .map(([, instMap]) => Array.from(instMap.values()));
    if (duplicateCollisions.length > 0) {
      const shown = duplicateCollisions.slice(0, 15);
      const trunc = duplicateCollisions.length > shown.length ? { shown: shown.length, total: duplicateCollisions.length } : undefined;
      const sampleText = shown.slice(0, 8).map((comps) => `${comps[0]!.designator}(${comps.map((x) => x.partNumber || x.uniqueId).join(' vs ')})`).join('、');
      findings.push({
        ruleId: 'DFM-DUPLICATE-DESIGNATOR', category: 'dfm', severity: 'medium', authority: 'L1', conclusion: 'FAIL',
        factSources: ['eda_direct'],
        title: `存在跨页/拼板重复位号冲突（${duplicateCollisions.length} 组位号指向多个不同物理器件）`,
        designators: shown.map((comps) => comps[0]!.designator),
        componentIds: shown.flatMap((comps) => comps.map((x) => x.uniqueId)).filter(Boolean),
        nets: [],
        evidence: `检测到 ${duplicateCollisions.length} 个位号同时绑定到多个不同 uniqueId 的物理器件（常见于直接合并子板或复用页未重编位号）：${sampleText}${trunc ? ` 等共 ${trunc.total} 组` : ''}。重复位号会导致 BOM 统计、贴片坐标与网表对应关系混淆。`,
        suggestion: '请在嘉立创 EDA 中按全工程重新执行唯一位号编号，确保每颗物理器件拥有唯一位号（多单元符号的各子单元须共享同一 uniqueId）。',
        autoFixable: false, reviewStatus: 'CONFIRMED',
        ...(trunc ? { truncated: trunc } : {}),
        aggregate: { total: duplicateCollisions.length },
      });
    }

    // Rule 10: DFM-JLCPCB-SMT-EXTENDED
    if (policy?.rules.smtExtendedCheck !== false) {
      if (snapshot.components.some((c) => c.partClass && (isResistor(c) || isCapacitor(c)))) ctx.evaluated?.add('DFM-JLCPCB-SMT-EXTENDED');
      const ext = snapshot.components.filter((c) => isPopulated(c) && /extended|扩展库/i.test(c.partClass ?? '') && (isResistor(c) || isCapacitor(c)));
      if (ext.length > 0) {
        const parts = [...new Set(ext.map(c => c.lcscId || c.partNumber).filter(Boolean))];
        const preferred = ext.filter(c => /preferred|优选/i.test(c.partClass ?? ''));
        const lowOhm = ext.filter(c => isResistor(c) && (parseResistanceOhms(c) ?? Infinity) < 1);
        const smtAudit = auditBomSmtCostdown(snapshot, { extendedOnly: true });
        const replaceable = smtAudit.items.filter((i) => i.action === 'REPLACEABLE' && i.candidate);
        const blockedPseudoOrShunt = smtAudit.items.filter(
          (i) => i.rejectReason === 'PSEUDO_LCSC_ID' || i.rejectReason === 'LOW_OHM_SHUNT_RESISTOR',
        );
        const unknownParams = smtAudit.items.filter((i) => i.action === 'UNKNOWN');
        const candidateNote = replaceable.length
          ? ` 核验基础库无损平替候选（${replaceable.length} 颗，价格/库存=${smtAudit.summary.priceDataStatus}/${smtAudit.summary.stockDataStatus}）：` +
            replaceable.slice(0, 6).map((i) => `${i.designator}->${i.candidate!.lcscId}(${i.candidate!.package} ${i.candidate!.valueDisplay})`).join('、') +
            (replaceable.length > 6 ? ` 等共 ${replaceable.length} 颗。` : '。')
          : '';
        const guardNote =
          blockedPseudoOrShunt.length || unknownParams.length
            ? ` 防降级拦截：${blockedPseudoOrShunt.length ? `${blockedPseudoOrShunt.length} 颗（伪料号/低阻采样阻）禁替；` : ''}${unknownParams.length ? `${unknownParams.length} 颗缺关键参数标 UNKNOWN 禁盲替。` : ''}`
            : '';
        findings.push({
          ruleId: 'DFM-JLCPCB-SMT-EXTENDED', category: 'dfm', severity: 'low',
          title: '立创 SMT 扩展库阻容需核对贴装费用',
          designators: ext.map(formatCompLabel), componentIds: ext.map((c) => c.uniqueId).filter(Boolean),
          relatedParts: parts, nets: [],
          evidence: `BOM 中有 ${ext.length} 颗扩展库阻容，已识别 ${parts.length} 款料号（${parts.join('、') || '缺少料号'}）。` +
            (preferred.length ? `其中 ${preferred.length} 颗标为优选，经济型贴装可能免上料费。` : '') +
            '费用取决于贴装类型及下单时的物料分类。',
          suggestion: (lowOhm.length ? `${lowOhm.map(formatCompLabel).join('、')} 为低阻器件，替换前核对采样精度、温漂、额定功率和封装。` : '') +
            '先核对报价，替换前确认阻容精度、耐压、直流偏压特性和电路用途。' +
            candidateNote +
            guardNote,
          autoFixable: false,
        });
      }
    } else {
      bumpSkipped?.('DFM-JLCPCB-SMT-EXTENDED');
    }

    const hardSchErrors = snapshot.schDrcItems.filter((i) => i.type === 'fatalError' || i.type === 'error');
    if (hardSchErrors.length > 0) {
      const shown = hardSchErrors.slice(0, 5);
      const trunc = hardSchErrors.length > shown.length ? { shown: shown.length, total: hardSchErrors.length } : undefined;
      findings.push({
        ruleId: 'ELEC-SCH-DRC-ERROR', category: 'electrical', severity: 'critical',
        title: `原理图 DRC 检测到 ${hardSchErrors.length} 项电气错误`, designators: [],
        nets: hardSchErrors.map((e) => e.net).filter((n): n is string => Boolean(n)),
        evidence: shown.map((e) => `${e.rule}${e.net ? `(${e.net})` : ''}`).join(', ') + (trunc ? `（仅显示前 ${trunc.shown} 项，共 ${trunc.total} 项）` : ''),
        suggestion: '请修复原理图引脚冲突（如 OUT-OUT 输出短路）或非法位号错误。',
        autoFixable: false, truncated: trunc, aggregate: { total: hardSchErrors.length },
      });
    }
  }

  if (includePcb && snapshot.pcbDrcItems.length > 0 && snapshot.pcbDrcState !== 'passed') {
    const typePairs = Array.from(new Set(snapshot.pcbDrcItems.map((i) => (i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || i.obj1 || 'PCB'))));
    const shown = snapshot.pcbDrcItems.slice(0, 5);
    const trunc = snapshot.pcbDrcItems.length > shown.length ? { shown: shown.length, total: snapshot.pcbDrcItems.length } : undefined;
    findings.push({
      ruleId: 'DFM-PCB-DRC-VIOLATION', category: 'dfm', severity: 'high',
      title: `PCB DRC 检测到 ${snapshot.pcbDrcItems.length} 项物理/工艺违规`, designators: [], objectTypes: typePairs.slice(0, 6), nets: [],
      evidence:
        shown.map((i) => `${i.errorType}[${i.ruleName}] ${i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || ''}${i.position ? `@(${i.position.x},${i.position.y})mil` : ''}`.trim()).join(' | ') +
        (trunc ? `（仅显示前 ${trunc.shown} 项，共 ${trunc.total} 项）` : ''),
      suggestion: '当前仅提供 PCB 规则审查建议（不自动推挤高速/阻抗/铜皮/走线），请在嘉立创EDA PCB 编辑器中人工调整线距、线宽或板框间距并重新运行完整 DRC。',
      autoFixable: false, truncated: trunc, aggregate: { total: snapshot.pcbDrcItems.length },
    });
  }
}
