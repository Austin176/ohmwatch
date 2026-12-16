// SPDX-License-Identifier: AGPL-3.0-only
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { formatCompLabel, isIcOrActive, isResistor } from '../analyzer/componentClassifiers.ts';
import {
  CORE_POWER_PIN_RE,
  EXPOSED_PAD_PIN_RE,
  GROUND_NET_RE,
  POSITIVE_POWER_PIN_RE,
  parseResistanceOhms,
} from '../analyzer/netParsers.ts';
import type { AuditCoverage, AuditFinding, Severity } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { findUncoveredActiveIcs, type UncoveredIcGap } from '../datasheet/draftValidator.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';

const FB_PIN_RE = /^(?:fb|vfb|feedback|vsense|adj)$/i;
const IO_SUPPLY_PIN_RE = /^(?:vio|vddio|vccio|iovdd|iovcc|vdd_io|vcc_io)$/i;
const CRITICAL_UNCONNECTED_PIN_RE = /^(?:en|ena|enable|rst|nrst|reset|boot\d*|v3|intvcc|ep|pad|thermal_pad|exposed_pad|vcc|vdd|vin|gnd|vss)$/i;
const TEMPLATE_PART_RE = /^=\{[^}]+\}$/;
const SEV_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export interface DividerOrThermalLead {
  kind: 'feedback_divider' | 'ldo_thermal';
  designator: string;
  partNumber: string;
  pinRef: string;
  fbNet?: string;
  rTop?: { designator: string; ohms: number; rawValue?: string };
  rBot?: { designator: string; ohms: number; rawValue?: string };
  targetRailNet?: string;
  targetRailVoltageV?: number | null;
  knownVrefV?: number | null;
  computedVoutV?: number | null;
  vinV?: number | null;
  voutV?: number | null;
  dropV?: number | null;
  vrefStatus?: 'known_verified' | 'lookup_required';
  question: string;
}

export interface UncoveredIcLead {
  designator: string;
  partNumber: string;
  lcscId?: string;
  footprint?: string;
  pinCount: number;
  supplyVoltage?: string;
  datasheetUrl?: string;
  powerConnections: Array<{ pin: string; net: string; resolvedV: number | null }>;
  floatingCriticalPins: string[];
  datasheetQuestions: string[];
}

export interface ConnectionAnomalyLead {
  kind: 'duplicate_designator' | 'dual_supply_vio' | 'open_pin' | 'unknown_rail' | 'template_part_number';
  designators: string[];
  nets: string[];
  summary: string;
  question: string;
}

export interface CrossReviewTargetItem {
  ruleId: string;
  severity: Severity;
  conclusion?: string;
  title: string;
  designators: string[];
  nets: string[];
  evidence: string;
}

export interface CitedComponentContext {
  designator: string;
  uniqueId: string;
  partNumber: string;
  value?: string;
  supplyVoltage?: string;
  description?: string;
  pins: string[];
}

export interface RecommendedToolCall {
  tool: string;
  mcpTool: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface InvestigationPacket {
  schemaVersion: '1.0';
  projectName: string;
  scanId?: string;
  projectPath?: string;
  componentCount: number;
  netCount: number;
  summaryCounts: {
    dividerAndThermalLeads: number;
    uncoveredIcLeads: number;
    connectionAnomalies: number;
    unknownRailNets: number;
    deterministicCrossReviewTargets: number;
  };
  dividerAndThermalLeads: DividerOrThermalLead[];
  uncoveredIcLeads: UncoveredIcLead[];
  connectionAnomalies: ConnectionAnomalyLead[];
  unknownRailNets: string[];
  deterministicCrossReviewTargets: CrossReviewTargetItem[];
  citedComponents: CitedComponentContext[];
  recommendedToolCalls: RecommendedToolCall[];
  guidedPrompt: string;
  guidedPromptEn: string;
}

function collectDividerAndThermalLeads(
  snapshot: ProjectSnapshot,
  circuitContext: CircuitContext,
  trustedProfiles: DatasheetConstraintProfile[],
): DividerOrThermalLead[] {
  const leads: DividerOrThermalLead[] = [];
  const seenFb = new Set<string>();
  const seenLdo = new Set<string>();

  for (const c of snapshot.components) {
    if (c.addIntoBom === false || !isIcOrActive(c)) continue;
    const label = formatCompLabel(c);
    const profile = matchDatasheetProfile(c, trustedProfiles);

    const fbPin = c.pins.find((p) => p.net?.trim() && FB_PIN_RE.test(p.name.trim()));
    if (fbPin?.net && !seenFb.has(`${c.uniqueId || label}:${fbPin.net}`)) {
      seenFb.add(`${c.uniqueId || label}:${fbPin.net}`);
      const fbNet = fbPin.net.trim();
      const peers = (circuitContext.netToComponents.get(fbNet) ?? []).filter((r) => r !== c && isResistor(r) && r.pins.length === 2 && r.addIntoBom !== false);
      let top: { comp: ProjectComponent; ohms: number; net: string; vTarget: number | null } | undefined;
      let bot: { comp: ProjectComponent; ohms: number } | undefined;
      for (const r of peers) {
        const otherNet = r.pins.find((p) => p.net?.trim() !== fbNet)?.net?.trim() || '';
        const ohms = parseResistanceOhms(r);
        if (!otherNet || ohms === null || ohms <= 0) continue;
        if (GROUND_NET_RE.test(otherNet)) {
          if (!bot) bot = { comp: r, ohms };
        } else if (!top) {
          top = { comp: r, ohms, net: otherNet, vTarget: circuitContext.resolveNetVoltage(otherNet) };
        }
      }
      if (top && bot) {
        const knownVref = profile?.fbVrefV && profile.fbVrefV > 0 ? profile.fbVrefV : null;
        const computedVout = knownVref !== null ? Number((knownVref * (1 + top.ohms / bot.ohms)).toFixed(3)) : null;
        const targetStr = top.vTarget !== null ? `${top.net}(${top.vTarget}V)` : top.net;
        leads.push({
          kind: 'feedback_divider',
          designator: label,
          partNumber: c.partNumber,
          pinRef: `${label}.${fbPin.name}(#${fbPin.number})`,
          fbNet,
          rTop: { designator: formatCompLabel(top.comp), ohms: top.ohms, ...(top.comp.value ? { rawValue: top.comp.value } : {}) },
          rBot: { designator: formatCompLabel(bot.comp), ohms: bot.ohms, ...(bot.comp.value ? { rawValue: bot.comp.value } : {}) },
          targetRailNet: top.net,
          targetRailVoltageV: top.vTarget,
          knownVrefV: knownVref,
          computedVoutV: computedVout,
          vrefStatus: knownVref !== null ? 'known_verified' : 'lookup_required',
          question: knownVref !== null
            ? `核对 ${label}(${c.partNumber}) ${fbPin.name} 分压：已知 Vref=${knownVref}V，${formatCompLabel(top.comp)}=${top.ohms}Ω→${targetStr}、${formatCompLabel(bot.comp)}=${bot.ohms}Ω→GND，算得 Vout=${computedVout}V 是否匹配目标轨 ${targetStr}（含上电后级负载耐压）。`
            : `请检索 ${c.partNumber} 原厂手册的 ${fbPin.name} 参考电压 Vref（或分压公式），并用 buck_fb_vout 代入 Rtop=${formatCompLabel(top.comp)}(${top.ohms}Ω→${targetStr})、Rbot=${formatCompLabel(bot.comp)}(${bot.ohms}Ω→GND) 验算实际输出是否与 ${targetStr} 一致！`,
        });
      }
    }

    const vinPin = c.pins.find((p) => p.net?.trim() && /^(?:vin|in|vcc)$/i.test(p.name.trim()));
    const voutPin = c.pins.find((p) => p.net?.trim() && /^(?:vout|out)$/i.test(p.name.trim()));
    if (vinPin?.net && voutPin?.net && !seenLdo.has(c.uniqueId || label)) {
      const vinV = circuitContext.resolveNetVoltage(vinPin.net);
      const voutV = circuitContext.resolveNetVoltage(voutPin.net);
      const isSw = c.pins.some((p) => /^(?:sw|ph|lx|boot|bst)$/i.test(p.name.trim()));
      if (!isSw && vinV !== null && voutV !== null && vinV - voutV >= 2.5 && (profile?.linearRegulator || /1117|6206|6214|7333|78\d\d|lm317|tps7a|xc62|rt9193|ldo/i.test(`${c.partNumber} ${c.displayName}`))) {
        seenLdo.add(c.uniqueId || label);
        const dropV = Number((vinV - voutV).toFixed(2));
        leads.push({
          kind: 'ldo_thermal',
          designator: label,
          partNumber: c.partNumber,
          pinRef: `${label}.${vinPin.name}->${voutPin.name}`,
          vinV,
          voutV,
          dropV,
          question: `核算线性稳压器 ${label}(${c.partNumber}) 压差 ΔV=${dropV}V（${vinPin.net}=${vinV}V → ${voutPin.net}=${voutV}V）在最大负载电流下的温升 Tj = Ta + ΔV * Iload * RθJA。`,
        });
      }
    }
  }

  return leads.slice(0, 12);
}

function collectUncoveredIcLeads(
  snapshot: ProjectSnapshot,
  circuitContext: CircuitContext,
  uncoveredIcs: UncoveredIcGap[],
): UncoveredIcLead[] {
  const compsByDes = new Map<string, ProjectComponent[]>();
  for (const c of snapshot.components) {
    const k = c.designator.trim().toUpperCase();
    const arr = compsByDes.get(k) ?? [];
    arr.push(c);
    compsByDes.set(k, arr);
  }

  return uncoveredIcs.slice(0, 16).map((gap) => {
    const matched = compsByDes.get(gap.designator.trim().toUpperCase()) ?? [];
    const primary = matched.find((m) => m.partNumber === gap.partNumber) ?? matched[0];
    const allPins = matched.flatMap((m) => m.pins);
    const powerConnections: UncoveredIcLead['powerConnections'] = [];
    const seenPower = new Set<string>();
    const floatingCriticalPins: string[] = [];

    for (const p of allPins) {
      const pn = p.name.trim();
      const net = p.net?.trim() || '';
      if (net && (POSITIVE_POWER_PIN_RE.test(pn) || CORE_POWER_PIN_RE.test(pn) || EXPOSED_PAD_PIN_RE.test(pn))) {
        const k = `${pn}(#${p.number})->${net}`;
        if (!seenPower.has(k)) {
          seenPower.add(k);
          powerConnections.push({ pin: `${pn}(#${p.number})`, net, resolvedV: circuitContext.resolveNetVoltage(net) });
        }
      } else if (!net && CRITICAL_UNCONNECTED_PIN_RE.test(pn)) {
        const ref = `${pn}(#${p.number})`;
        if (!floatingCriticalPins.includes(ref)) floatingCriticalPins.push(ref);
      }
    }

    const questions: string[] = [];
    if (floatingCriticalPins.some((p) => /^(?:ep|pad|thermal|exposed)/i.test(p))) {
      questions.push(`核对封装散热焊盘 (${floatingCriticalPins.filter((p) => /^(?:ep|pad|thermal|exposed)/i.test(p)).join(', ')}) 原厂手册要求：必须接 GND、特定电位还是浮空？`);
    }
    if (allPins.some((p) => /^(?:v3|intvcc|vcap|vreg|regn)$/i.test(p.name.trim()))) {
      questions.push('核对内部 LDO/稳压脚（V3/INTVCC/VCAP/REGN）在当前供电电压下是外接退耦电容还是短接电源轨。');
    }
    if (allPins.some((p) => FB_PIN_RE.test(p.name.trim()))) {
      questions.push('核对反馈引脚 (FB/VSENSE/ADJ) 参考电压 Vref 与上下分压阻值是否匹配目标输出轨。');
    }
    if (allPins.some((p) => IO_SUPPLY_PIN_RE.test(p.name.trim()))) {
      questions.push('核对双电源逻辑脚 (VIO/VDDIO) 允许电压范围及与主供电 (VCC/VDD) 的上电时序要求。');
    }
    if (floatingCriticalPins.some((p) => !/^(?:ep|pad|thermal|exposed)/i.test(p))) {
      questions.push(`核对未连接关键脚（${floatingCriticalPins.filter((p) => !/^(?:ep|pad|thermal|exposed)/i.test(p)).join(', ')}）是否允许悬空或有内部上拉/下拉。`);
    }
    if (questions.length === 0) {
      questions.push('核对推荐供电电压范围、最小输入/输出去耦电容及外围必需阻容配置。');
    }

    return {
      designator: gap.designator,
      partNumber: gap.partNumber,
      ...(primary?.lcscId ? { lcscId: primary.lcscId } : {}),
      ...(gap.footprint ? { footprint: gap.footprint } : {}),
      pinCount: gap.pinCount,
      ...(primary?.supplyVoltage ? { supplyVoltage: primary.supplyVoltage } : {}),
      ...(primary?.datasheetUrl ? { datasheetUrl: primary.datasheetUrl } : {}),
      powerConnections: powerConnections.slice(0, 10),
      floatingCriticalPins: floatingCriticalPins.slice(0, 10),
      datasheetQuestions: questions,
    };
  });
}

function collectConnectionAnomalies(snapshot: ProjectSnapshot, coverage: AuditCoverage): ConnectionAnomalyLead[] {
  const leads: ConnectionAnomalyLead[] = [];

  // 1. Cross-page duplicate designators (distinct uniqueIds)
  const desInsts = new Map<string, Set<string>>();
  for (let i = 0; i < snapshot.components.length; i++) {
    const c = snapshot.components[i];
    const des = c.designator.trim();
    if (!des || des.includes('?')) continue;
    const set = desInsts.get(des.toUpperCase()) ?? new Set<string>();
    set.add(c.uniqueId?.trim() || `idx_${i}`);
    desInsts.set(des.toUpperCase(), set);
  }
  const dupDes = Array.from(desInsts.entries()).filter(([, set]) => set.size > 1).map(([d]) => d);
  if (dupDes.length > 0) {
    leads.push({
      kind: 'duplicate_designator',
      designators: dupDes.slice(0, 12),
      nets: [],
      summary: `检测到 ${dupDes.length} 组同位号多物理实例（${dupDes.slice(0, 8).join(', ')}${dupDes.length > 8 ? ' 等' : ''}）`,
      question: '查询重复位号时请检查 query_component.allInstances，避免将子板 A 的芯片脚误归因到主控或另一同名位号器件。',
    });
  }

  // 2. Dual-supply VIO ICs
  const dualVioDes: string[] = [];
  for (const c of snapshot.components) {
    if (c.addIntoBom === false || !isIcOrActive(c)) continue;
    const hasCore = c.pins.some((p) => p.net?.trim() && POSITIVE_POWER_PIN_RE.test(p.name) && !IO_SUPPLY_PIN_RE.test(p.name.trim()));
    const vioPin = c.pins.find((p) => p.net?.trim() && IO_SUPPLY_PIN_RE.test(p.name.trim()));
    if (hasCore && vioPin?.net) {
      const label = formatCompLabel(c);
      if (!dualVioDes.includes(label)) dualVioDes.push(label);
    }
  }
  if (dualVioDes.length > 0) {
    leads.push({
      kind: 'dual_supply_vio',
      designators: dualVioDes.slice(0, 10),
      nets: [],
      summary: `双电源接口芯片（含独立 VIO/VDDIO）：${dualVioDes.slice(0, 8).join(', ')}`,
      question: '核对核心供电 VCC/VDD 与逻辑接口供电 VIO 的电平域及信号上下电顺序（防止单侧掉电倒灌）。',
    });
  }

  // 3. Unresolved ={...} template part numbers on active ICs or resistors
  const tmplComps = snapshot.components
    .filter((c) => c.addIntoBom !== false && TEMPLATE_PART_RE.test((c.partNumber || '').trim()))
    .map((c) => `${formatCompLabel(c)}(${c.partNumber}${c.value ? `/${c.value}` : ''})`);
  if (tmplComps.length > 0) {
    leads.push({
      kind: 'template_part_number',
      designators: snapshot.components.filter((c) => c.addIntoBom !== false && TEMPLATE_PART_RE.test((c.partNumber || '').trim())).slice(0, 10).map(formatCompLabel),
      nets: [],
      summary: `存在 ${tmplComps.length} 颗未解析模板料号器件：${tmplComps.slice(0, 6).join('、')}`,
      question: '核实这些器件的阻容值、封装、精度/耐压及终端电阻是否与所在关键电路（分压/总线端接/退耦）一致，并提醒补全可下单型号。',
    });
  }

  // 4. Open pins on active ICs (EN/RST/V3/BOOT/EP) or 3-pin BJTs
  const openRefs: string[] = [];
  const openDes: string[] = [];
  for (const c of snapshot.components) {
    if (c.addIntoBom === false) continue;
    const label = formatCompLabel(c);
    if (c.pins.length === 3 && !isIcOrActive(c)) {
      const ePin = c.pins.find((p) => /^e(?:mitter)?$/i.test(p.name.trim()) && !p.net?.trim());
      if (ePin && c.pins.some((p) => Boolean(p.net?.trim()))) {
        openRefs.push(`${label}.${ePin.name}(#${ePin.number})`);
        openDes.push(label);
      }
    }
  }
  if (openRefs.length > 0) {
    leads.push({
      kind: 'open_pin',
      designators: Array.from(new Set(openDes)).slice(0, 10),
      nets: [],
      summary: `存在疑似异常悬空发射极/控制脚：${openRefs.slice(0, 6).join(', ')}`,
      question: '核实这些悬空引脚是否为漏连线或未设 DNP 的预留电路。',
    });
  }

  // 5. Unknown rail nets
  if (coverage.unknownRailNets.length > 0) {
    leads.push({
      kind: 'unknown_rail',
      designators: [],
      nets: coverage.unknownRailNets.slice(0, 12),
      summary: `${coverage.unknownRailNets.length} 个电源网络电压未确定（${coverage.unknownRailNets.slice(0, 6).join(', ')}）`,
      question: '沿稳压器输出/输入连接追溯这些未知网络实际工作电压，并检查下游芯片与电容耐压是否满足要求。',
    });
  }

  return leads;
}

export function renderInvestigationPacketMarkdown(
  packet: Omit<InvestigationPacket, 'guidedPrompt' | 'guidedPromptEn'>,
  opts?: { lang?: 'zh' | 'en'; includeMcpWorkflow?: boolean },
): string {
  const lang = opts?.lang ?? 'zh';
  const includeMcp = opts?.includeMcpWorkflow ?? Boolean(packet.scanId);

  if (lang === 'en') {
    const lines: string[] = [
      `# OhmWatch Board-Level Hardware Investigation Brief — ${packet.projectName}`,
      `- **Scope**: ${packet.componentCount} components, ${packet.netCount} nets${packet.scanId ? ` | scanId=\`${packet.scanId}\`` : ''}${packet.projectPath ? ` | project=\`${packet.projectPath}\`` : ''}`,
      `- **Lead Counts**: ${packet.summaryCounts.dividerAndThermalLeads} divider/thermal, ${packet.summaryCounts.uncoveredIcLeads} uncovered ICs, ${packet.summaryCounts.connectionAnomalies} connection anomalies, ${packet.summaryCounts.unknownRailNets} unknown rails, ${packet.summaryCounts.deterministicCrossReviewTargets} deterministic findings for cross-review.`,
      '',
    ];
    if (packet.dividerAndThermalLeads.length > 0) {
      lines.push('## 1. Regulator Feedback Dividers & Thermal Leads (Compute Math)');
      for (const l of packet.dividerAndThermalLeads) {
        lines.push(`- **${l.designator}** (${l.partNumber}) \`${l.pinRef}\`: ${l.question}`);
      }
      lines.push('');
    }
    if (packet.uncoveredIcLeads.length > 0) {
      lines.push('## 2. Uncovered Active ICs (Verify Official Datasheet PDF)');
      for (const ic of packet.uncoveredIcLeads) {
        const meta = [ic.lcscId ? `LCSC:${ic.lcscId}` : '', ic.footprint || '', ic.supplyVoltage ? `Supply:${ic.supplyVoltage}` : ''].filter(Boolean).join(', ');
        lines.push(`- **${ic.designator}** (\`${ic.partNumber}\`${meta ? `, ${meta}` : ''}) — Power: ${ic.powerConnections.map((p) => `${p.pin}->${p.net}`).join('; ') || 'none'}; Floating critical: ${ic.floatingCriticalPins.join(', ') || 'none'}`);
        for (const q of ic.datasheetQuestions) lines.push(`  - Check: ${q}`);
      }
      lines.push('');
    }
    if (packet.connectionAnomalies.length > 0) {
      lines.push('## 3. Connection & Naming Anomalies');
      for (const a of packet.connectionAnomalies) {
        lines.push(`- **${a.kind}**: ${a.summary} — ${a.question}`);
      }
      lines.push('');
    }
    if (packet.deterministicCrossReviewTargets.length > 0) {
      lines.push('## 4. Deterministic Findings for Cross-Review (Never Auto-Delete)');
      for (const f of packet.deterministicCrossReviewTargets.slice(0, 12)) {
        lines.push(`- [${f.severity.toUpperCase()}] \`${f.ruleId}\` (${f.designators.join(', ') || 'board'} | ${f.nets.join(', ') || '-'}): ${f.title}`);
      }
      lines.push('');
    }
    if (includeMcp) {
      lines.push('## 5. Required Verification Discipline');
      lines.push('- Read official datasheets/LCSC catalog before claiming device limits; use `ohmwatch_query_circuit` & `ohmwatch_compute_math` to verify exact pins, nets, and divider equations.');
      lines.push('- Pass ALL new candidate findings through `ohmwatch_verify_candidates` (dot `U1.VSENSE` or colon `U1:VSENSE` pin syntax both supported) before reporting.');
    }
    return lines.join('\n').trim();
  }

  const lines: string[] = [
    `# OhmWatch 板级审图任务包（InvestigationBrief）— ${packet.projectName}`,
    `- **工程规模**：${packet.componentCount} 颗器件 / ${packet.netCount} 条网络${packet.scanId ? ` | scanId=\`${packet.scanId}\`` : ''}${packet.projectPath ? ` | 路径=\`${packet.projectPath}\`` : ''}`,
    `- **线索总览**：分压/热耗散线索 ${packet.summaryCounts.dividerAndThermalLeads} 项 · 未收录主动 IC ${packet.summaryCounts.uncoveredIcLeads} 颗 · 异常连接/命名线索 ${packet.summaryCounts.connectionAnomalies} 项 · 未知电压电源轨 ${packet.summaryCounts.unknownRailNets} 条 · 待交叉复核确定性告警 ${packet.summaryCounts.deterministicCrossReviewTargets} 条`,
    '',
  ];

  if (packet.dividerAndThermalLeads.length > 0) {
    lines.push('## 一、待验算分压与热降额线索（请逐项核算公式）');
    for (const l of packet.dividerAndThermalLeads) {
      lines.push(`- **${l.designator}**（\`${l.partNumber}\` · \`${l.pinRef}\`）：${l.question}`);
    }
    lines.push('');
  }

  if (packet.uncoveredIcLeads.length > 0) {
    lines.push('## 二、待查原厂规格书的未收录主动 IC');
    for (const ic of packet.uncoveredIcLeads) {
      const meta = [ic.lcscId ? `立创:${ic.lcscId}` : '', ic.footprint || '', ic.supplyVoltage ? `标称供电:${ic.supplyVoltage}` : ''].filter(Boolean).join(' · ');
      const pwr = ic.powerConnections.map((p) => `${p.pin}->${p.net}${p.resolvedV !== null ? `(${p.resolvedV}V)` : ''}`).join('，') || '未识别电源脚';
      lines.push(`- **${ic.designator}**（\`${ic.partNumber}\`${meta ? `，${meta}` : ''}）：供电=${pwr}${ic.floatingCriticalPins.length ? `；悬空关键脚=${ic.floatingCriticalPins.join(', ')}` : ''}`);
      for (const q of ic.datasheetQuestions) lines.push(`  - 核查项：${q}`);
    }
    lines.push('');
  }

  if (packet.connectionAnomalies.length > 0) {
    lines.push('## 三、异常连接、未知电源轨与模板料号线索');
    for (const a of packet.connectionAnomalies) {
      lines.push(`- **${a.summary}**：${a.question}`);
    }
    lines.push('');
  }

  if (packet.deterministicCrossReviewTargets.length > 0) {
    lines.push('## 四、待交叉复核确定性告警（严禁自动删除，仅作旁注核实）');
    for (const f of packet.deterministicCrossReviewTargets.slice(0, 12)) {
      lines.push(`- [${f.severity.toUpperCase()}] \`${f.ruleId}\`（${f.designators.join(', ') || '全板'} | ${f.nets.join(', ') || '-'}）：${f.title}`);
    }
    lines.push('');
  }

  lines.push('## 五、查证与防幻觉门禁要求');
  if (includeMcp) {
    lines.push('- 使用 `ohmwatch_query_circuit`、`ohmwatch_compute_math` 与官方 PDF / 联网检索核实每一项参数，严禁凭记忆编造器件规格。');
    lines.push('- 所有新发现必须先过 `ohmwatch_verify_candidates`（点号 `U1.VSENSE` 与冒号 `U1:VSENSE` 引脚格式均已兼容），区分 `SUPPORTED_RISK` 与 `HYPOTHESIS`，丢弃 `REJECTED`。');
  } else {
    lines.push('- 请先查阅官方 PDF Datasheet / 立创规格确认参数后再下结论，严禁凭记忆臆测；所有建议仅供人工复核，不直接改动原工程。');
  }

  return lines.join('\n').trim();
}

export function buildInvestigationPacket(params: {
  snapshot: ProjectSnapshot;
  circuitContext: CircuitContext;
  deterministicFindings: AuditFinding[];
  coverage: AuditCoverage;
  uncoveredIcs?: UncoveredIcGap[];
  trustedProfiles?: DatasheetConstraintProfile[];
  scanId?: string;
  projectPath?: string;
}): InvestigationPacket {
  const { snapshot, circuitContext, deterministicFindings, coverage, scanId, projectPath } = params;
  const trustedProfiles = params.trustedProfiles ?? [];
  const uncoveredIcs = params.uncoveredIcs ?? findUncoveredActiveIcs(snapshot, { trustedProfiles });

  const dividerAndThermalLeads = collectDividerAndThermalLeads(snapshot, circuitContext, trustedProfiles);
  const uncoveredIcLeads = collectUncoveredIcLeads(snapshot, circuitContext, uncoveredIcs);
  const connectionAnomalies = collectConnectionAnomalies(snapshot, coverage);

  const sortedDet = [...deterministicFindings].sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));
  const deterministicCrossReviewTargets: CrossReviewTargetItem[] = sortedDet.slice(0, 20).map((f) => ({
    ruleId: f.ruleId,
    severity: f.severity,
    ...(f.conclusion ? { conclusion: f.conclusion } : {}),
    title: f.title,
    designators: f.designators,
    nets: f.nets,
    evidence: f.evidence,
  }));

  const citedDes = new Set(deterministicCrossReviewTargets.flatMap((f) => f.designators).map((d) => d.trim().toUpperCase()).filter(Boolean));
  const citedComponents: CitedComponentContext[] = snapshot.components
    .filter((c) => citedDes.has(c.designator.trim().toUpperCase()))
    .slice(0, 24)
    .map((c) => ({
      designator: c.designator,
      uniqueId: c.uniqueId,
      partNumber: c.partNumber,
      ...(c.value ? { value: c.value } : {}),
      ...(c.supplyVoltage ? { supplyVoltage: c.supplyVoltage } : {}),
      ...(c.description ? { description: c.description.slice(0, 160) } : {}),
      pins: c.pins.slice(0, 24).map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
    }));

  const recommendedToolCalls: RecommendedToolCall[] = [];
  for (const lead of dividerAndThermalLeads.slice(0, 4)) {
    if (lead.kind === 'feedback_divider' && lead.rTop && lead.rBot) {
      recommendedToolCalls.push({
        tool: lead.knownVrefV ? 'compute_electrical_math' : 'lookup_lcsc_device',
        mcpTool: lead.knownVrefV ? 'ohmwatch_compute_math' : 'ohmwatch_query_circuit',
        args: lead.knownVrefV
          ? { formula: 'buck_fb_vout', vrefV: lead.knownVrefV, rTopOhms: lead.rTop.ohms, rBotOhms: lead.rBot.ohms }
          : { ...(scanId ? { scanId } : {}), queryType: 'lcsc_lookup', partNumber: lead.partNumber },
        reason: `Verify ${lead.designator}(${lead.partNumber}) feedback divider against ${lead.targetRailNet || 'output rail'}`,
      });
    }
  }
  if (uncoveredIcLeads.length > 0) {
    for (const ic of uncoveredIcLeads.slice(0, 3)) {
      recommendedToolCalls.push({
        tool: 'lookup_lcsc_device',
        mcpTool: 'ohmwatch_query_circuit',
        args: { ...(scanId ? { scanId } : {}), queryType: 'lcsc_lookup', ...(ic.lcscId ? { lcscId: ic.lcscId } : { partNumber: ic.partNumber }) },
        reason: `Fetch official datasheet URL and identity for uncovered IC ${ic.designator}(${ic.partNumber})`,
      });
    }
  }
  if (coverage.unknownRailNets.length > 0) {
    recommendedToolCalls.push({
      tool: 'query_power_tree',
      mcpTool: 'ohmwatch_query_circuit',
      args: { ...(scanId ? { scanId } : {}), queryType: 'power_tree' },
      reason: `Inspect resolved/derived power rails for ${coverage.unknownRailNets.slice(0, 4).join(', ')}`,
    });
  }
  if (scanId) {
    recommendedToolCalls.push({
      tool: 'verify_candidates',
      mcpTool: 'ohmwatch_verify_candidates',
      args: { scanId, candidates: [] },
      reason: 'Mandatory evidence & lie-detector gate for every newly discovered AI candidate finding',
    });
  }

  const basePacket: Omit<InvestigationPacket, 'guidedPrompt' | 'guidedPromptEn'> = {
    schemaVersion: '1.0',
    projectName: snapshot.projectName,
    ...(scanId ? { scanId } : {}),
    ...(projectPath ? { projectPath } : {}),
    componentCount: snapshot.components.length,
    netCount: snapshot.nets.length,
    summaryCounts: {
      dividerAndThermalLeads: dividerAndThermalLeads.length,
      uncoveredIcLeads: uncoveredIcLeads.length,
      connectionAnomalies: connectionAnomalies.length,
      unknownRailNets: coverage.unknownRailNets.length,
      deterministicCrossReviewTargets: deterministicCrossReviewTargets.length,
    },
    dividerAndThermalLeads,
    uncoveredIcLeads,
    connectionAnomalies,
    unknownRailNets: [...coverage.unknownRailNets],
    deterministicCrossReviewTargets,
    citedComponents,
    recommendedToolCalls,
  };

  return {
    ...basePacket,
    guidedPrompt: renderInvestigationPacketMarkdown(basePacket, { lang: 'zh', includeMcpWorkflow: Boolean(scanId) }),
    guidedPromptEn: renderInvestigationPacketMarkdown(basePacket, { lang: 'en', includeMcpWorkflow: Boolean(scanId) }),
  };
}

/**
 * Projects ONLY neutral board-level investigation leads (strictly omitting deterministic findings)
 * so Round 1 independent AI review stays uncontaminated while still receiving exact divider, uncovered IC, and anomaly leads.
 */
export function buildCompactInvestigationHints(packet: InvestigationPacket): Record<string, unknown> {
  return {
    dividerAndThermalLeads: packet.dividerAndThermalLeads.slice(0, 6).map((l) => ({
      kind: l.kind,
      designator: l.designator,
      partNumber: l.partNumber,
      pinRef: l.pinRef,
      ...(l.rTop ? { rTop: l.rTop, rBot: l.rBot } : {}),
      ...(l.targetRailNet ? { targetRailNet: l.targetRailNet, targetRailVoltageV: l.targetRailVoltageV } : {}),
      ...(l.knownVrefV !== undefined ? { knownVrefV: l.knownVrefV, computedVoutV: l.computedVoutV } : {}),
      question: l.question,
    })),
    uncoveredIcLeads: packet.uncoveredIcLeads.slice(0, 8).map((ic) => ({
      designator: ic.designator,
      partNumber: ic.partNumber,
      ...(ic.lcscId ? { lcscId: ic.lcscId } : {}),
      powerConnections: ic.powerConnections.slice(0, 4),
      floatingCriticalPins: ic.floatingCriticalPins.slice(0, 4),
      questions: ic.datasheetQuestions.slice(0, 2),
    })),
    connectionAnomalies: packet.connectionAnomalies.slice(0, 6).map((a) => ({
      kind: a.kind,
      designators: a.designators.slice(0, 6),
      nets: a.nets.slice(0, 6),
      summary: a.summary,
    })),
    unknownRailNets: packet.unknownRailNets.slice(0, 10),
  };
}
