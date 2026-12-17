// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { formatCompLabel, isCapacitor, isPopulatedResistor } from './componentClassifiers.ts';
import { isGroundNet, isPositivePowerRailNet, parseResistanceOhms } from './netParsers.ts';
import type { AuditFinding } from './types.ts';

// Series halves must have a private midpoint. A shunt capacitor there is open at DC.
export function checkTermination(xcvr: ProjectComponent, bus: 'CAN' | 'RS-485', pairs: Array<[string, string]>,
  byNet: Map<string, ProjectComponent[]>, voltage: (net: string) => number | null): AuditFinding | undefined {
  const resistors = (net: string) => (byNet.get(net) ?? []).filter((c) => isPopulatedResistor(c) && c.pins.length === 2);
  const other = (r: ProjectComponent, net: string) => r.pins.find((p) => p.net.trim() !== net)?.net.trim();
  const paths: ProjectComponent[][] = [];
  const seen = new Set<ProjectComponent>();
  for (const [a, b] of pairs) {
    for (const r of resistors(a)) {
      if (seen.has(r)) continue;
      const mid = other(r, a);
      if (mid === b) { paths.push([r]); seen.add(r); continue; }
      if (!mid || isGroundNet(mid) || isPositivePowerRailNet(mid) || voltage(mid) !== null) continue;
      const adjacent = resistors(mid);
      const partner = adjacent.find((c) => c !== r && other(c, mid) === b);
      if (adjacent.length !== 2 || !partner || seen.has(partner)) continue;
      if (byNet.get(mid)?.some((c) => c !== r && c !== partner && c.addIntoBom !== false &&
          !isCapacitor(c) && !(c === xcvr && c.pins.some((p) => p.net.trim() === mid && /^SPLIT$/i.test(p.name))))) continue;
      paths.push([r, partner]);
      seen.add(r);
      seen.add(partner);
    }
  }
  const nets = pairs[0]!;
  const comps = [xcvr, ...seen];
  const base = {
    ruleId: 'PROTO-CAN-RS485-TERMINATION', category: 'protocol', autoFixable: false, nets,
    designators: [...new Set(comps.map(formatCompLabel))], componentIds: comps.map((c) => c.uniqueId).filter(Boolean),
    reviewStatus: 'REVIEW_REQUIRED',
  } satisfies Partial<AuditFinding>;
  const prefix = `${bus} ${formatCompLabel(xcvr)} ${nets.join(' ↔ ')}`;
  const suggestion = '先确认节点位置和线缆特性阻抗 Z0。端点按 Z0 核对端接，中间节点通常无需再加端接。核实跳帽、DNP 和线缆端的电阻。';
  if (!paths.length) return {
    ...base, severity: 'low', authority: 'L3', conclusion: 'RISK', factSources: ['eda_direct'],
    title: `${bus} 收发器差分总线未检测到终端匹配电阻（常见端点为 120Ω）`,
    evidence: `${prefix} 未发现已装的直接或分裂端接，节点位置和外部端接未知。`, suggestion,
  };

  let conductance = 0, unresolved = false, asymmetric = false;
  const details = paths.map((path) => {
    const values = path.map(parseResistanceOhms);
    if (values.some((v) => v === null)) unresolved = true;
    else {
      const series = (values[0] ?? 0) + (values[1] ?? 0);
      conductance += 1 / series; // A 0-ohm bridge is a short, never an omitted term.
      if (values.length === 2 && values.some((v) => v! < 45 || v! > 75)) asymmetric = true;
    }
    return path.map((r, i) => `${formatCompLabel(r)}(${values[i] === null ? '阻值未知' : values[i] + 'Ω'}, ${r.partNumber})`).join(' + ');
  });
  const template = [...seen].some((r) => /^=\{[^}]+\}$/.test(r.partNumber.trim()));
  const ohms = 1 / conductance;
  const short = ohms === 0;
  const unknown = unresolved && !short;
  const mismatch = !unknown && (ohms < 90 || ohms > 150);
  if (!unknown && !mismatch && !template && !asymmetric) return;
  const definite = short || (mismatch && paths.length === 1 && paths[0]!.length === 1);
  const result = unknown ? '支路阻值不全，等效阻值未知' : `网表计算的直流等效阻值 ${Number(ohms.toPrecision(6))}Ω`;
  return {
    ...base, severity: 'medium', authority: definite ? 'L1' : 'L2', conclusion: unknown ? 'UNKNOWN' : definite ? 'FAIL' : 'RISK',
    factSources: unknown ? ['eda_direct', 'unknown_or_conflict'] : ['eda_direct', 'deterministic_formula'],
    reviewStatus: definite ? 'CONFIRMED' : 'REVIEW_REQUIRED',
    title: `${bus} ${short ? '差分线零欧姆短接' : unknown ? '端接参数未确认' : mismatch ? '端接偏离常见单端点范围' : asymmetric ? '分裂端接分压臂需复核' : '端接电阻料号未解析'}`,
    evidence: `${prefix}：${details.join(' ∥ ')}。 ${result}。${template ? '存在未解析模板料号。' : ''}`,
    assumptions: '按单端点 120Ω 和项目原有 90–150Ω 窗口筛查。两端各 120Ω 的完整总线可呈 60Ω。未测量线缆阻抗或反射。',
    suggestion: suggestion + (template ? '请补全具体订货料号。' : ''),
  };
}
