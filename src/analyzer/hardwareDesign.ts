// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { OperatingConditionsPolicy } from '../policy/boardPolicy.ts';
import type { CircuitContext } from './circuitContext.ts';
import { isCapacitor, isIcOrActive, isInductorOrBead, isPopulated, isResistor } from './componentClassifiers.ts';
import { isGroundNet, isPositivePowerRailNet, parseResistanceOhms } from './netParsers.ts';
import { segmentsIntersect } from './geometry2d.ts';
import type { AuditFinding } from './types.ts';

const AMP = 'ELEC-AMP-DC-RETURN', BYPASS = 'ELEC-DECOUPLING-RETURN', DROOP = 'ELEC-RAIL-TRANSIENT';
const DRIVE = 'ELEC-GATE-DRIVE-BUDGET', EDGE = 'PCB-EDGE-FLIGHT-TIME';
export const HARDWARE_RULES = [AMP, BYPASS, DROOP, DRIVE, EDGE] as const;
type Report = ReturnType<typeof reporter>;
const fmt = (x: number) => Number(x.toPrecision(6));
const otherEnd = (part: ProjectComponent, net: string) => part.pins.length === 2 ?
  part.pins.find((pin) => pin.net.trim() !== net)?.net.trim() : undefined;

function reporter(findings: AuditFinding[], passes: Map<string, number>) {
  return {
    pass(id: string) { passes.set(id, (passes.get(id) ?? 0) + 1); },
    note(ruleId: string, conclusion: 'RISK' | 'UNKNOWN', title: string, designators: string[], nets: string[], evidence: string, suggestion: string) {
      findings.push({ ruleId, conclusion, title, designators, nets, evidence, suggestion, category: 'electrical', severity: 'medium',
        authority: 'L2', reviewStatus: 'REVIEW_REQUIRED', autoFixable: false });
    },
  };
}

// Only explicit signal names on recognized families. A lone V+ or V- is a supply pin.
const amplifier = (c: ProjectComponent) => /^(?:LM358|LM324|TLV900[124]|AD620|AD623|INA333)(?!\d)[A-Z0-9/#.-]*$/i.test(c.partNumber.trim());
const signalName = (name: string) => name.toUpperCase().replace(/[ _()]/g, '').replace(/−/g, '-');
const input = (name: string) => /^(?:[ABCD1-4]?(?:V?IN[+-]|[+-]IN)|(?:V?IN[+-]|[+-]IN)[ABCD1-4]|V?IN[ABCD1-4][+-]|[ABCD][+-])$/.test(signalName(name));
const output = (name: string) => /^(?:[ABCD1-4]?V?OUT|V?OUT[ABCD1-4])$/.test(signalName(name));

type Uncertain = (part: ProjectComponent) => boolean;

function checkBias(c: ProjectComponent, ctx: CircuitContext, report: Report, uncertain: Uncertain) {
  for (const pin of c.pins) {
    const start = pin.net.trim();
    if (!input(pin.name) || !start || isGroundNet(start) || isPositivePowerRailNet(start)) continue;
    const visited = new Set([start]), caps = new Set<string>(), resistors = new Set<string>();
    let unknown = false, hasReturn = false, ambiguous = uncertain(c);
    // A resistor between two floating inputs is not a reference. Follow the whole resistor island.
    for (const net of visited) {
      if (ctx.resolveNetPotential(net) !== null || isPositivePowerRailNet(net)) { hasReturn = true; break; }
      for (const part of ctx.netToComponents.get(net) ?? []) {
        if (!isPopulated(part)) continue;
        if (uncertain(part)) ambiguous = true;
        const other = otherEnd(part, net);
        if (isResistor(part)) {
          if (!other || parseResistanceOhms(part) === null) { unknown = true; continue; }
          resistors.add(part.designator);
          visited.add(other);
        } else if (isCapacitor(part)) {
          if (!other) unknown = true;
          else if (!isGroundNet(other) && !isPositivePowerRailNet(other)) caps.add(part.designator);
        } else if (amplifier(part)) {
          for (const p of part.pins.filter((p) => p.net.trim() === net)) {
            if (output(p.name)) hasReturn = true;
            else if (!input(p.name)) unknown = true;
          }
        } else unknown = true;
      }
    }
    if (!caps.size) continue;
    if (ambiguous) {
      report.note(AMP, 'UNKNOWN', c.designator + ' 偏置网络存在歧义', [c.designator], [start], '离线解析器标记了不确定连接。', '核对原理图网表和相关引脚。');
      continue;
    }
    if (hasReturn) { report.pass(AMP); continue; }
    const label = c.designator + '.' + pin.name;
    report.note(AMP, unknown ? 'UNKNOWN' : 'RISK', label + (unknown ? ' 的偏置路径需要确认' : ' 未见直流偏置回路'),
      [c.designator, ...caps, ...resistors], [...visited],
      `输入网络 ${start} 经 ${[...caps].join('、')} 耦合。沿已装电阻未找到直流参考或反馈输出。` +
      (unknown ? '存在未识别的支路或外部接口。' : '电容不能长期提供输入偏置电流。'),
      '核对外部偏置、反馈及输入共模范围。单电源设计可考虑合适的中点参考，避免把差分输入之间的电阻当作回流路径。');
  }
}

function checkBypass(c: ProjectComponent, ctx: CircuitContext, report: Report, uncertain: Uncertain) {
  const returns = c.pins.filter((p) => /^(?:[ADP]?GND|VSS[A-D]?)\d*$/i.test(p.name.trim())).map((p) => p.net.trim());
  if (new Set(returns).size !== 1 || !isGroundNet(returns[0])) return;
  const ground = returns[0];
  const supplies = c.pins.filter((p) => /^(?:[AD]?VDD|VCC|VDDA|VDDIO|VDD3P3)\d*$/i.test(p.name.trim())).map((p) => p.net.trim());
  for (const rail of new Set(supplies)) {
    if (!rail || isGroundNet(rail)) continue;
    const caps = (ctx.netToComponents.get(rail) ?? []).filter((part) => isPopulated(part) && isCapacitor(part) && isGroundNet(otherEnd(part, rail) ?? ''));
    if (!caps.length) continue; // No bypass at all is handled by ELEC-IC-DECOUPLING-MISSING.
    const capGrounds = new Set(caps.map((cap) => otherEnd(cap, rail)!));
    if (uncertain(c) || caps.some(uncertain)) {
      report.note(BYPASS, 'UNKNOWN', c.designator + ' 去耦网络存在歧义', [c.designator], [rail, ground], '离线解析器标记了不确定连接。', '核对原理图供电和地引脚。');
      continue;
    }
    if (capGrounds.has(ground)) { report.pass(BYPASS); continue; }
    const link = (ctx.netToComponents.get(ground) ?? []).some((part) => isPopulated(part) &&
      (isResistor(part) || isInductorOrBead(part) || /net[-_ ]?tie/i.test(part.partNumber)) && capGrounds.has(otherEnd(part, ground) ?? ''));
    report.note(BYPASS, link ? 'UNKNOWN' : 'RISK', `${c.designator} 的 ${rail} 去耦电容只接到了其他地网`,
      [c.designator, ...caps.map((cap) => cap.designator)], [rail, ground, ...capGrounds],
      `芯片回流地为 ${ground}，电容回流地为 ${[...capGrounds].join('、')}。` + (link ? '发现跨地连接，其高频阻抗未知。' : '未发现同地网的直接去耦支路。'),
      '结合布局核对芯片供电引脚和对应回流引脚之间的高频环路，保留设计要求的隔离和单点连接。');
  }
}

export function auditHardwareSchematic(s: ProjectSnapshot, ctx: CircuitContext, oc: OperatingConditionsPolicy | undefined,
  findings: AuditFinding[], passes: Map<string, number>) {
  const report = reporter(findings, passes);
  const ambiguous = new Set([...(s.uncertainDesignators ?? []), ...(s.uncertainPinKeys ?? []).map((k) => k.slice(0, k.lastIndexOf('.')))]
    .map((d) => d.trim().toUpperCase()));
  const uncertain: Uncertain = (part) => ambiguous.has(part.designator.trim().toUpperCase());
  for (const part of s.components) {
    if (!isPopulated(part)) continue;
    if (amplifier(part)) checkBias(part, ctx, report, uncertain);
    if (isIcOrActive(part)) checkBypass(part, ctx, report, uncertain);
  }
  for (const [rail, spec] of Object.entries(oc?.railTransients ?? {})) {
    const { returnNet, stepA, holdUs, maxDroopMv, esrMohm, effectiveUf } = spec;
    const ids = Object.keys(effectiveUf);
    const bad = ids.filter((id) => {
      const parts = s.components.filter((c) => c.designator === id);
      return parts.length !== 1 || uncertain(parts[0]) || !isPopulated(parts[0]) || !isCapacitor(parts[0]) ||
        !parts[0].pins.some((p) => p.net.trim() === rail) || otherEnd(parts[0], rail) !== returnNet;
    });
    if (bad.length) {
      report.note(DROOP, 'UNKNOWN', rail + ' 的储能电容组未核实', bad, [rail, returnNet],
        `${bad.join('、')} 未唯一匹配到这两个网络之间的已装电容。`, '核对位号、装配选项、供电和回流网络。');
      continue;
    }
    const capacitance = Object.values(effectiveUf).reduce((sum, v) => sum + v, 0);
    const chargeMv = 1000 * stepA * holdUs / capacitance, esrMv = stepA * esrMohm;
    if (chargeMv + esrMv <= maxDroopMv) { report.pass(DROOP); continue; }
    report.note(DROOP, 'RISK', rail + ' 的估算压降超出分配预算', ids, [rail, returnNet],
      `恒定缺口 ${stepA} A 持续 ${holdUs} µs，Ceff=${fmt(capacitance)} µF，ESR=${esrMohm} mΩ。电荷项 ${fmt(chargeMv)} mV + ESR 项 ${fmt(esrMv)} mV = ${fmt(chargeMv + esrMv)} mV，预算 ${maxDroopMv} mV。`,
      '复核直流偏压、温度、容差下的有效电容与并联等效 ESR。另查 ESL、环路响应和稳压器稳定性，实测负载阶跃。');
  }
  for (const [net, spec] of Object.entries(oc?.gateDrives ?? {})) {
    const { switchingKhz, driveV, maxAverageMa, gateChargeNc } = spec;
    const ids = Object.keys(gateChargeNc);
    const gates = (ctx.netToComponents.get(net) ?? []).filter((c) => isPopulated(c) &&
      c.pins.some((p) => p.net.trim() === net && /^(?:G|GATE)\d*$/i.test(p.name.trim())));
    const knownGate = (c: ProjectComponent) => {
      const pins = c.pins.map((p) => p.name.trim());
      return !uncertain(c) && pins.filter((n) => /^(?:G|GATE)\d*$/i.test(n)).length === 1 &&
        pins.some((n) => /^(?:G|GATE)$/i.test(n)) && pins.some((n) => /^(?:D|DRAIN)$/i.test(n)) && pins.some((n) => /^(?:S|SOURCE)$/i.test(n));
    };
    if (gates.length !== ids.length || !gates.every(knownGate) || !ids.every((id) => gates.some((c) => c.designator === id) &&
        s.components.filter((c) => c.designator === id).length === 1)) {
      report.note(DRIVE, 'UNKNOWN', net + ' 栅极负载未核实', [...new Set([...ids, ...gates.map((c) => c.designator)])], [net],
        '所列位号与本网络直接连接的已装单栅器件不完全匹配。', '按栅极电阻之后的实际网名配置，逐一核对 G、D、S 引脚和并联器件。');
      continue;
    }
    const charge = Object.values(gateChargeNc).reduce((sum, q) => sum + q, 0);
    const ma = charge * switchingKhz / 1000;
    if (ma <= maxAverageMa) { report.pass(DRIVE); continue; }
    report.note(DRIVE, 'RISK', net + ' 的平均栅极充电电流超出预算', ids, [net],
      `ΣQg=${fmt(charge)} nC，f=${switchingKhz} kHz，Iavg=${fmt(ma)} mA，预算 ${maxAverageMa} mA。按 ${driveV} V 摆幅估算驱动回路功率 ${fmt(ma * driveV)} mW。`,
      '按实际栅极摆幅和漏极工况核对 Qg，另查驱动器峰值电流、米勒平台及开关损耗。不要将整个驱动回路功耗计入 MOS 管结温。');
  }
}

// Only sum a single open chain. A whole-net trace total is not a flight path on branched or disconnected nets.
function pointToPointMm(s: ProjectSnapshot, net: string) {
  const pads = s.pcbPads?.filter((pad) => pad.net === net) ?? [];
  const traces = s.pcbTraceSegments?.filter((t) => t.net === net) ?? [];
  if ((s.coverage?.boardsTotal ?? 1) > 1 || pads.length !== 2 || !traces.length || !s.pcbVias || !s.pcbCopperAreas ||
      s.pcbVias.some((v) => v.net === net) || s.pcbCopperAreas.some((a) => a.net === net)) return;
  const summary = s.pcbRouting?.netTraces.find((t) => t.net === net);
  if (summary && summary.segmentCount !== traces.length) return;
  const layer = traces[0].layer;
  if (pads.some((pad) => pad.layer !== layer && !(pad.drillMil && pad.drillMil > 0))) return;
  type Node = { x: number; y: number; neighbors: Set<Node> };
  const graph = new Map<string, Node>();
  function node(x: number, y: number): Node {
    const key = x + ',' + y;
    if (!graph.has(key)) graph.set(key, { x, y, neighbors: new Set() });
    return graph.get(key)!;
  }
  let length = 0;
  // A crossing within a segment or a collinear backtrack is a shortcut even when vertex degrees look correct.
  const seen: Array<[Node, Node]> = [];
  for (const t of traces) {
    const a = node(t.x1Mil, t.y1Mil), b = node(t.x2Mil, t.y2Mil);
    if (a === b || a.neighbors.has(b) || t.layer !== layer) return;
    for (const [u, v] of seen) {
      const common = a === u || a === v ? a : b === u || b === v ? b : undefined;
      if (!common) {
        if (segmentsIntersect(a.x, a.y, b.x, b.y, u.x, u.y, v.x, v.y)) return;
      } else {
        const p = common === a ? b : a, q = common === u ? v : u;
        const dx = p.x - common.x, dy = p.y - common.y, ex = q.x - common.x, ey = q.y - common.y;
        if (Math.abs(dx * ey - dy * ex) < 1e-8 && dx * ex + dy * ey > 0) return;
      }
    }
    seen.push([a, b]);
    a.neighbors.add(b);
    b.neighbors.add(a);
    length += Math.hypot(a.x - b.x, a.y - b.y);
  }
  const ends = [...graph.values()].filter((n) => n.neighbors.size === 1);
  if (ends.length !== 2 || [...graph.values()].some((n) => n.neighbors.size > 2)) return;
  const connected = new Set([ends[0]]);
  for (const n of connected) for (const next of n.neighbors) connected.add(next);
  if (connected.size !== graph.size) return;
  // Exported pad centres may be rounded to 0.01 mil.
  const matches = (n: Node, i: number) => Math.hypot(n.x - pads[i].xMil, n.y - pads[i].yMil) <= 0.01;
  if (!((matches(ends[0], 0) && matches(ends[1], 1)) || (matches(ends[0], 1) && matches(ends[1], 0)))) return;
  if (Number.isFinite(length)) return length * 0.0254;
}

export function auditSignalEdges(s: ProjectSnapshot, oc: OperatingConditionsPolicy | undefined, findings: AuditFinding[], passes: Map<string, number>) {
  const report = reporter(findings, passes);
  for (const [net, spec] of Object.entries(oc?.signalEdges ?? {})) {
    const length = pointToPointMm(s, net);
    const ids = [...new Set(s.pcbPads?.filter((p) => p.net === net).map((p) => p.designator))];
    if (length === undefined) {
      report.note(EDGE, 'UNKNOWN', net + ' 无法确认单层点对点路径', ids, [net],
        '需要两个焊盘中心间连续、无分支的单层线段，以及过孔和覆铜记录。', '复核网络名和几何采集结果。多点、跨层或覆铜网络请逐路径分析。');
      continue;
    }
    const fraction = spec.reviewFraction ?? 0.5;
    const flight = length * spec.delayPsPerMm, limit = 1000 * fraction * Math.min(spec.riseNs, spec.fallNs);
    if (flight < limit) { report.pass(EDGE); continue; }
    report.note(EDGE, 'RISK', net + ' 建议复核反射与端接', ids, [net],
      `路径 ${fmt(length)} mm，单位延时 ${spec.delayPsPerMm} ps/mm，单程延时 ${fmt(flight)} ps ≥ 较快边沿时间的 ${fmt(fraction * 100)}% 阈值 ${fmt(limit)} ps。`,
      '按实际叠层、驱动器边沿、已有端接与负载核对波形。此经验阈值仅触发复核，不能判定阻抗失配。');
  }
}
