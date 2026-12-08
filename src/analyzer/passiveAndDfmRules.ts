// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  formatCompLabel,
  isBidirectionalTvsOrSuppressor,
  isCapacitor,
  isIcOrActive,
  isLed,
  isMechanicalOrMountingPart,
  isResistor,
  isTwoPinDiode,
  isTwoPinPassiveForOpenCheck,
} from './componentClassifiers.ts';
import {
  GROUND_NET_RE,
  isPositivePowerRailNet,
  parseResistanceOhms,
  parseVoltageFromNetName,
} from './netParsers.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { AuditFinding } from './types.ts';

export interface PassiveAndDfmContext {
  snapshot: ProjectSnapshot;
  netlistAvailable: boolean;
  netToComponents: Map<string, ProjectComponent[]>;
  findings: AuditFinding[];
  policy?: BoardPolicy;
  bumpSkipped?: (ruleId: string) => void;
}

/**
 * Rules 5, 8, 9, 10: LED current limiting, isolated components, single-ended open passives,
 * power-rail shorting resistors, reversed catch/shunt diodes, unannotated designators,
 * JLCPCB SMT extended parts, and native SCH/PCB DRC propagation.
 */
export function runPassiveAndDfmRules(ctx: PassiveAndDfmContext): void {
  const { snapshot, netlistAvailable, netToComponents, findings, policy, bumpSkipped } = ctx;

  // Rule 5: ELEC-LED-CURRENT-LIMIT (covers direct power-to-GND AND direct GPIO/active-driver connections without series resistor)
  for (const c of snapshot.components) {
    if (!isLed(c) || c.pins.length !== 2) continue;
    const connectedNets = c.pins.map((p) => p.net).filter(Boolean);
    if (connectedNets.length < 2) continue;
    const hasPower = connectedNets.some((n) => parseVoltageFromNetName(n) !== null);
    const hasGnd = connectedNets.some((n) => GROUND_NET_RE.test(n.trim()));

    if (hasPower && hasGnd) {
      const label = formatCompLabel(c);
      findings.push({
        ruleId: 'ELEC-LED-CURRENT-LIMIT',
        category: 'electrical',
        severity: 'high',
        title: 'LED 两端直连电源与地（缺少串联限流电阻）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: connectedNets,
        evidence: `检测到 LED ${label} 引脚直接接入了 ${connectedNets.join(' 与 ')}，回路中未串联限流电阻。`,
        suggestion: '请确认 LED 正向压降 Vf、目标电流 I 与电阻功耗后，按简化直流模型 R=(Vdrive-Vf)/I 串联合适限流电阻。',
        autoFixable: false,
      });
      continue;
    }

    // Check high-side (VCC -> LED -> GPIO/active pin) or low-side (GPIO/active pin -> LED -> GND) direct drive
    if (hasPower || hasGnd) {
      const signalNet = connectedNets.find(
        (n) => parseVoltageFromNetName(n) === null && !GROUND_NET_RE.test(n.trim()),
      );
      if (signalNet) {
        const compsOnSig = (netToComponents.get(signalNet) ?? []).filter((other) => other !== c);
        const hasSeriesResistor = compsOnSig.some((other) => isResistor(other));
        const hasDirectIcOrGpio =
          compsOnSig.some((other) => isIcOrActive(other)) ||
          /(gpio|io|pa\d|pb\d|pc\d|pd\d|pe\d|pin|led_?ctrl|led_?drv)/i.test(signalNet);
        if (!hasSeriesResistor && hasDirectIcOrGpio) {
          const label = formatCompLabel(c);
          findings.push({
            ruleId: 'ELEC-LED-CURRENT-LIMIT',
            category: 'electrical',
            severity: 'high',
            title: 'LED 与驱动信号直连且未检测到串联限流电阻（过流/IO 损坏风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: connectedNets,
            evidence: `检测到 LED ${label} 一端接 ${hasPower ? '电源轨' : '地'}，另一端直连信号网络 ${signalNet}，节点上未发现串联限流电阻。`,
            suggestion: '请确认驱动芯片是否内置恒流源，否则必须在 LED 支路串联限流电阻（R=(Vdrive-Vf)/I）以防烧毁 LED 或 MCU IO 口。',
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
          });
        }
      }
    }
  }

  // Rule 8: ELEC-ISOLATED-COMPONENT + ELEC-PASSIVE-SINGLE-ENDED-OPEN + ELEC-POWER-RAIL-SHORT-RESISTOR + ELEC-DIODE-POLARITY-REVERSED
  // (skip under canvas_fallback where pin nets are always empty)
  if (netlistAvailable) {
    const isolated = snapshot.components.filter(
      (c) => !isMechanicalOrMountingPart(c) && c.pins.length > 0 && c.pins.every((p) => !p.net),
    );
    if (isolated.length > 0) {
      findings.push({
        ruleId: 'ELEC-ISOLATED-COMPONENT',
        category: 'electrical',
        severity: 'high',
        title: '存在完全孤立器件（所有引脚均未连线）',
        designators: isolated.map((c) => formatCompLabel(c)),
        componentIds: isolated.map((c) => c.uniqueId).filter(Boolean),
        nets: [],
        evidence: `共有 ${isolated.length} 个器件的所有引脚均未连接任何导线或网络标签，疑似漏连或冗余放置。`,
        suggestion: '核实这些器件是否遗漏连线，或将其从原理图中移除。',
        autoFixable: false,
      });
    }

    // Rule 8b: ELEC-PASSIVE-SINGLE-ENDED-OPEN (2-pin passive with exactly 1 pin connected and 1 pin OPEN)
    for (const c of snapshot.components) {
      if (!isTwoPinPassiveForOpenCheck(c)) continue;
      const connectedPins = c.pins.filter((p) => Boolean(p.net));
      const openPins = c.pins.filter((p) => !p.net);
      if (connectedPins.length === 1 && openPins.length === 1) {
        const label = formatCompLabel(c);
        const connPin = connectedPins[0];
        const openPin = openPins[0];
        const openRef = `${label}.${openPin.name || openPin.number}(#${openPin.number})`;
        findings.push({
          ruleId: 'ELEC-PASSIVE-SINGLE-ENDED-OPEN',
          category: 'electrical',
          severity: 'high',
          title: '两脚被动器件单端悬空（仅一端连线，未形成有效电气回路）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [connPin.net, openRef],
          evidence: `检测到两脚被动器件 ${label}(${c.partNumber}${c.value ? ` ${c.value}` : ''}) 仅引脚 ${connPin.name || connPin.number}(#${connPin.number}) 接入 ${connPin.net}，另一端 ${openRef} 处于悬空状态（OPEN），该器件实际未接入电路。`,
          suggestion: '请核实原理图导线/网络标号是否遗漏连接（如电源退耦电容、限流/上拉电阻或保险丝漏连）；若确为预留未贴片器件，请将其设为不加入 BOM（DNP）或移除。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    }

    // Rule 8c: ELEC-POWER-RAIL-SHORT-RESISTOR (ultra-low resistance <= 1 ohm directly bridging power<->GND or distinct power rails)
    for (const c of snapshot.components) {
      if (!isResistor(c) || c.pins.length !== 2 || c.addIntoBom === false) continue;
      const netA = c.pins[0].net?.trim();
      const netB = c.pins[1].net?.trim();
      if (!netA || !netB || netA === netB) continue;
      const ohms = parseResistanceOhms(c);
      if (ohms === null || ohms > 1.0) continue;

      const aIsGnd = GROUND_NET_RE.test(netA);
      const bIsGnd = GROUND_NET_RE.test(netB);
      const aIsPos = isPositivePowerRailNet(netA);
      const bIsPos = isPositivePowerRailNet(netB);
      const vA = parseVoltageFromNetName(netA);
      const vB = parseVoltageFromNetName(netB);

      const isPowerToGndShort = (aIsPos && bIsGnd) || (bIsPos && aIsGnd);
      const isRailToRailShort = vA !== null && vB !== null && Math.abs(vA - vB) >= 0.5;
      if (!isPowerToGndShort && !isRailToRailShort) continue;

      const label = formatCompLabel(c);
      const railV = isPowerToGndShort ? (aIsPos ? vA : vB) : Math.abs(vA! - vB!);
      const rDisplay = c.value?.trim() || `${ohms}Ω`;
      const estStr =
        railV !== null && ohms > 0
          ? `，在 ${railV.toFixed(2).replace(/\.00$/, '')}V 压差下理论短路电流约 ${(railV / ohms).toFixed(1)}A、功耗约 ${((railV * railV) / ohms).toFixed(1)}W`
          : '，相当于直接死短路';
      findings.push({
        ruleId: 'ELEC-POWER-RAIL-SHORT-RESISTOR',
        category: 'electrical',
        severity: 'critical',
        title: isPowerToGndShort
          ? '超低阻值电阻直跨正电源与地（电源死短路/烧毁风险）'
          : '超低阻值电阻直连不同电压电源轨（跨轨短路风险）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: [netA, netB],
        evidence: `检测到电阻 ${label}(${c.partNumber}，阻值 ${rDisplay}) 直接跨接在 ${netA} 与 ${netB} 之间${estStr}。`,
        suggestion: '请立即核查原理图连线与阻值选型：电流采样电阻应串联在负载/电源支路中（切勿并联在电源与地之间），0Ω 跳线不得跨接不同电势电源轨与地。',
        autoFixable: false,
        reviewStatus: 'CONFIRMED',
      });
    }

    // Rule 8d: ELEC-DIODE-POLARITY-REVERSED (catch/freewheeling diode A->SW/PH, K->GND or shunt diode A->+Rail, K->GND)
    const positiveSwitchNodes = new Map<string, string>();
    for (const ic of snapshot.components) {
      if (!isIcOrActive(ic)) continue;
      const hasPositiveSupplyOrBoot = ic.pins.some(
        (p) => Boolean(p.net) && /^(vin|in|vbus|vbat|vcc|vdd|boot|bst|btst)$/i.test(p.name),
      );
      if (!hasPositiveSupplyOrBoot) continue;
      for (const p of ic.pins) {
        if (p.net && /^(sw|ph|lx|phase|sw\d+)$/i.test(p.name)) {
          positiveSwitchNodes.set(p.net, `${formatCompLabel(ic)}.${p.name}(#${p.number})`);
        }
      }
    }

    for (const c of snapshot.components) {
      if (!isTwoPinDiode(c) || c.addIntoBom === false || isBidirectionalTvsOrSuppressor(c)) continue;
      const anodePin = c.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim()));
      const cathodePin = c.pins.find((p) => p !== anodePin && /^(k|c|cathode|-)$/i.test(p.name.trim()));
      if (!anodePin?.net || !cathodePin?.net || anodePin.net === cathodePin.net) continue;
      if (!GROUND_NET_RE.test(cathodePin.net.trim())) continue;

      const label = formatCompLabel(c);
      const swOwner = positiveSwitchNodes.get(anodePin.net);
      const anodeV = parseVoltageFromNetName(anodePin.net);
      if (swOwner) {
        findings.push({
          ruleId: 'ELEC-DIODE-POLARITY-REVERSED',
          category: 'electrical',
          severity: 'critical',
          title: '开关电源续流二极管正负极反接（上电直通短路烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [anodePin.net, cathodePin.net],
          evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 接开关节点 ${anodePin.net}（连接 ${swOwner}），阴极 ${cathodePin.name}(#${cathodePin.number}) 直接接 ${cathodePin.net}；当高边开关管导通时将正向直通对地短路。`,
          suggestion: '降压转换器续流二极管必须为阳极 (A) 接 GND、阴极 (K) 接 SW/PH 开关节点，请立即调换二极管方向。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      } else if (anodeV !== null && anodeV >= 1.5) {
        findings.push({
          ruleId: 'ELEC-DIODE-POLARITY-REVERSED',
          category: 'electrical',
          severity: 'critical',
          title: '电源轨并联二极管正负极反接（正向导通短路烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [anodePin.net, cathodePin.net],
          evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 直连正电源轨 ${anodePin.net}(${anodeV}V)，阴极 ${cathodePin.name}(#${cathodePin.number}) 接 ${cathodePin.net}，上电即正向导通造成电源短路。`,
          suggestion: '电源保护/防反接/单向 TVS 二极管并联在正电源与地之间时，阴极 (K) 必须接正电源轨、阳极 (A) 接 GND，请立即核查极性。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    }
  }

  // Rule 9: DFM-UNANNOTATED-DESIGNATOR (the ONLY autoFixable rule in V0.6.1; P3-70 distinct evidence branch)
  const unannotatedLabels = [
    ...snapshot.components.filter((c) => /\?$/.test(c.designator)).map((c) => formatCompLabel(c)),
    ...(snapshot.unannotatedFromSource ?? []),
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);
  const autoRefDesItems = snapshot.schDrcItems.filter((i) => i.rule === 'AUTOREFDES');
  if (unannotatedLabels.length > 0) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '存在未编号位号（含 "?" 或空位号），影响 BOM 与 SMT 贴片坐标对应',
      designators: unannotatedLabels,
      nets: [],
      evidence: `共有 ${unannotatedLabels.length} 个器件尚未完成位号自动编号。`,
      suggestion: '可通过 OhmWatch 受控审批计划（plan -> approve -> apply）在隔离副本中安全分配唯一位号。',
      autoFixable: true,
    });
  } else if (autoRefDesItems.length > 0) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '原理图 DRC 报告存在未编号器件（AUTOREFDES）',
      designators: [],
      nets: [],
      evidence: `原理图 DRC 报告 ${autoRefDesItems.length} 项 AUTOREFDES 警告，但已采集器件中未发现 "?" 位号（可能位于未采集的图纸页或非 BOM 图元）。`,
      suggestion: '请检查全部原理图图纸页的位号编号状态，或在嘉立创EDA中执行自动编号检查。',
      autoFixable: false,
      reviewStatus: 'REVIEW_REQUIRED',
      aggregate: { total: autoRefDesItems.length },
    });
  }

  // Rule 10: DFM-JLCPCB-SMT-EXTENDED (skipped on hand-solder / precision-audio boards when smtExtendedCheck=false)
  if (policy?.rules.smtExtendedCheck !== false) {
    const extendedParts = snapshot.components.filter(
      (c) => /extended|扩展库/i.test(c.partClass ?? '') && (isResistor(c) || isCapacitor(c)),
    );
    if (extendedParts.length > 0) {
      findings.push({
        ruleId: 'DFM-JLCPCB-SMT-EXTENDED',
        category: 'dfm',
        severity: 'low',
        title: '被动阻容器件使用了立创 SMT 扩展库（可替换基础库降本）',
        designators: extendedParts.map((c) => formatCompLabel(c)),
        componentIds: extendedParts.map((c) => c.uniqueId).filter(Boolean),
        relatedParts: extendedParts.map((c) => c.lcscId || c.partNumber).filter(Boolean),
        nets: [],
        evidence: `检测到 ${extendedParts.length} 颗常规阻容属于 JLCPCB Extended Part（${extendedParts.map((c) => `${formatCompLabel(c)}=${c.lcscId || c.partNumber}`).join('、')}），SMT 贴片将产生额外换料费（每款约 ¥15~20）。`,
        suggestion: '建议替换为同参数同封装的立创基础库（Basic Part）料号以显著降低打样贴片成本。',
        autoFixable: false,
      });
    }
  } else {
    bumpSkipped?.('DFM-JLCPCB-SMT-EXTENDED');
  }

  const hardSchErrors = snapshot.schDrcItems.filter((i) => i.type === 'fatalError' || i.type === 'error');
  if (hardSchErrors.length > 0) {
    const shownSch = hardSchErrors.slice(0, 5);
    const schTrunc =
      hardSchErrors.length > shownSch.length
        ? { shown: shownSch.length, total: hardSchErrors.length }
        : undefined;
    findings.push({
      ruleId: 'ELEC-SCH-DRC-ERROR',
      category: 'electrical',
      severity: 'critical',
      title: `原理图 DRC 检测到 ${hardSchErrors.length} 项电气错误`,
      designators: [],
      nets: hardSchErrors.map((e) => e.net).filter((n): n is string => Boolean(n)),
      evidence:
        shownSch.map((e) => `${e.rule}${e.net ? `(${e.net})` : ''}`).join(', ') +
        (schTrunc ? `（仅显示前 ${schTrunc.shown} 项，共 ${schTrunc.total} 项）` : ''),
      suggestion: '请修复原理图引脚冲突（如 OUT-OUT 输出短路）或非法位号错误。',
      autoFixable: false,
      truncated: schTrunc,
      aggregate: { total: hardSchErrors.length },
    });
  }

  if (snapshot.pcbDrcItems.length > 0) {
    const typePairs = snapshot.pcbDrcItems
      .map((i) => (i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || i.obj1 || 'PCB'))
      .filter((v, idx, arr) => arr.indexOf(v) === idx);
    const shownPcb = snapshot.pcbDrcItems.slice(0, 5);
    const pcbTrunc =
      snapshot.pcbDrcItems.length > shownPcb.length
        ? { shown: shownPcb.length, total: snapshot.pcbDrcItems.length }
        : undefined;
    findings.push({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: `PCB DRC 检测到 ${snapshot.pcbDrcItems.length} 项物理/工艺违规`,
      designators: [],
      objectTypes: typePairs.slice(0, 6),
      nets: [],
      evidence:
        shownPcb
          .map((i) => {
            const pair = i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || '';
            const pos = i.position ? `@(${i.position.x},${i.position.y})mil` : '';
            return `${i.errorType}[${i.ruleName}] ${pair}${pos}`.trim();
          })
          .join(' | ') +
        (pcbTrunc ? `（仅显示前 ${pcbTrunc.shown} 项，共 ${pcbTrunc.total} 项）` : ''),
      suggestion: 'V0.6.1 仅提供 PCB 规则审查建议（不自动推挤高速/阻抗/铜皮/走线），请在嘉立创EDA PCB 编辑器中人工调整线距、线宽或板框间距并重新运行完整 DRC。',
      autoFixable: false,
      truncated: pcbTrunc,
      aggregate: { total: snapshot.pcbDrcItems.length },
    });
  }
}
