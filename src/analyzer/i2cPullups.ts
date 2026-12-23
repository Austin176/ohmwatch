// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy, OperatingConditionsPolicy } from '../policy/boardPolicy.ts';
import type { CircuitContext } from './circuitContext.ts';
import { formatCompLabel, isPopulatedResistor, isResistor } from './componentClassifiers.ts';
import {
  computeI2cPullupBounds, i2cModeForSpeed, I2C_NET_RE, isGroundNet, isPositivePowerRailNet,
  parseResistanceOhms, parseResistorTolerancePct,
} from './netParsers.ts';
import type { AuditFinding } from './types.ts';

export const I2C_SIZING = 'PROTO-I2C-PULLUP-RANGE';
export const I2C_MISSING = 'PROTO-I2C-MISSING-PULLUP';
// TI SCEA054. PCA9306, TCA9517, ISO154x and LTC4311 do NOT provide a steady pull-up.
const TXS = /\bTXS010(?:1|2|4|8)[A-Z0-9-]*\b/i;
const ACTIVE_PATH = /\b(?:PCA9306|TCA9517|LTC4311|ISO154[01])[A-Z0-9-]*\b/i;
export const isActiveI2cPath = (text: string) => TXS.test(text) || ACTIVE_PATH.test(text);
const fmt = (x: number) => Number(x.toPrecision(6));

export function configuredI2cNets(oc?: OperatingConditionsPolicy): Set<string> {
  return new Set([...Object.keys(oc?.i2cBusSpeedKhz ?? {}), ...Object.keys(oc?.i2cBusCapPf ?? {}), ...Object.keys(oc?.i2cSinkLimits ?? {})]);
}

export const maxI2cBusCapPf = (speedKhz: number) => speedKhz <= 400 ? 400 : 550;

export function i2cLimits(oc: OperatingConditionsPolicy | undefined, net: string, voltage: number) {
  return computeI2cPullupBounds({
    vPullup: voltage, cbPf: oc?.i2cBusCapPf?.[net], mode: i2cModeForSpeed(oc?.i2cBusSpeedKhz?.[net] ?? 0),
    ...oc?.i2cSinkLimits?.[net],
  });
}

export function auditI2cPullups(snapshot: ProjectSnapshot, ctx: CircuitContext, policy: BoardPolicy | undefined,
  findings: AuditFinding[], bumpSkipped: (id: string) => void, onPass?: (id: string, net: string) => void) {
  const oc = policy?.operatingConditions;
  const external = new Set((oc?.externalPullups ?? []).map((s) => s.trim().toUpperCase()));
  const uncertain = new Set((snapshot.uncertainDesignators ?? []).map((s) => s.trim().toUpperCase()));
  const uncertainPins = new Set(snapshot.uncertainPinKeys ?? []);
  const pinOwners = new Set([...uncertainPins].map((k) => k.split('.')[0]));
  const configured = configuredI2cNets(oc);
  const nets = new Map(snapshot.nets.map((n) => [n.name, n]));
  const targets = new Set([...snapshot.nets.map((n) => n.name).filter((n) => I2C_NET_RE.test(n)), ...configured]);
  const passed = { [I2C_MISSING]: 0, [I2C_SIZING]: 0 };

  for (const net of targets) {
    const requested = configured.has(net);
    const signal = nets.get(net);
    const unknown = (why: string) => {
      if (!requested) return;
      findings.push({
        ruleId: I2C_SIZING, category: 'protocol', severity: 'low', conclusion: 'UNKNOWN', authority: 'L2',
        title: 'I2C 上拉阻值范围待核实', designators: [], nets: [net], evidence: `${net}：${why}`,
        suggestion: '核对网名、总线速率、每条线总电容、上拉电源和最弱器件的 VOL/IOL。复杂拓扑请分段验证。',
        factSources: ['user_operating_condition', 'unknown_or_conflict'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
      });
    };
    if (!signal || snapshot.netlistSource === 'canvas_fallback' || isGroundNet(net) || isPositivePowerRailNet(net) || ctx.resolveNetVoltage(net) !== null) {
      unknown('网表中未能确认该信号网络。');
      continue;
    }
    if (policy?.rules.i2cPullupPolicy === 'external-on-host' || external.has(net.trim().toUpperCase())) {
      bumpSkipped(I2C_MISSING);
      unknown('已声明外部上拉，无法从本板确定总并联阻值。');
      continue;
    }
    const peers = ctx.findConnectedPeersThroughSeries(net, 330).filter(({ comp }) => comp.addIntoBom !== false && (!isResistor(comp) || isPopulatedResistor(comp)));
    // An unrelated pin of a multi-pin IC can have an ambiguous label. A pull-up depends on both resistor pins.
    if (peers.some(({ comp, viaNet }) => {
      const des = comp.designator.trim().toUpperCase();
      if (uncertain.has(des) && !pinOwners.has(des)) return true;
      return comp.pins.some((p) => (isResistor(comp) || p.net.trim() === viaNet) &&
        uncertainPins.has(`${des}.${p.number.trim().toUpperCase()}`));
    })) {
      unknown('离线网表中有器件连接不确定。');
      findings.push({
        ruleId: I2C_MISSING, category: 'protocol', severity: 'low', conclusion: 'UNKNOWN', authority: 'L2',
        title: 'I2C 上拉连接待确认', designators: signal.pins.map((p) => p.designator), nets: [net],
        evidence: `${net} 上的器件连接存在解析歧义。`, suggestion: '请用原生网表核实器件和引脚连接。',
        autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
      });
      continue;
    }
    const integrated = peers.some(({ comp }) => TXS.test(`${comp.partNumber} ${comp.displayName}`));
    const active = peers.some(({ comp }) => ACTIVE_PATH.test(`${comp.partNumber} ${comp.displayName}`));
    const branches = peers.flatMap(({ comp, viaNet }) => {
      if (!isResistor(comp)) return [];
      const rail = comp.pins.map((p) => p.net.trim()).find((n) => n && n !== viaNet && !isGroundNet(n) &&
        (isPositivePowerRailNet(n) || (ctx.resolveNetVoltage(n) ?? 0) > 0));
      return rail ? [{ comp, rail }] : [];
    });
    if (!integrated && !branches.length) {
      findings.push({
        ruleId: I2C_MISSING, category: 'protocol', severity: 'medium', conclusion: 'RISK', authority: 'L1',
        title: 'I2C 总线网络未检测到上拉电阻', designators: signal.pins.map((p) => p.designator), nets: [net],
        evidence: `检测到 I2C 信号网络 ${net}，未发现连接到正电源轨的已装上拉电阻（含串联电阻后）。${active ? '电平转换、隔离或边沿加速器不等于稳态上拉。' : ''}`,
        suggestion: '确认开漏模式及外部上拉，按 NXP UM10204 §7.1 核对各段电压、速率、灌电流和总电容。主板提供上拉时可配置 externalPullups。',
        autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
      });
      unknown('无可计算的已装上拉电阻。');
      continue;
    }
    passed[I2C_MISSING]++;
    onPass?.(I2C_MISSING, net);
    if (!requested) continue;
    const speed = oc?.i2cBusSpeedKhz?.[net], cb = oc?.i2cBusCapPf?.[net];
    if (!speed || !cb || !i2cModeForSpeed(speed)) {
      unknown('需同时提供 i2cBusSpeedKhz（0–1000 kHz，不含 0）和 i2cBusCapPf（pF）。');
      continue;
    }
    const hasOtherResistors = peers.filter(({ comp }) => isResistor(comp)).length !== branches.length;
    if (integrated || active || peers.some((p) => p.viaNet !== net) ||
        branches.some((b) => b.comp.pins.length !== 2) || hasOtherResistors) {
      unknown('检测到有源器件、串联支路、排阻或其他电阻网络，单一 RC 模型不适用。');
      continue;
    }
    const rails = new Set(branches.map((b) => b.rail));
    const rail = branches[0]!.rail;
    const spec = ctx.resolveNetVoltageSpec(rail);
    if (rails.size !== 1 || !spec || spec.minV <= 0 || ctx.railConflicts.some((c) => c.net === rail)) {
      unknown('上拉电源不唯一、电压未知或存在电源冲突。');
      continue;
    }
    const limits = i2cLimits(oc, net, spec.maxV);
    const { rpMinOhm: min, rpMaxOhm: max } = limits;
    if (min === undefined || max === undefined || (spec.minV <= 2 && spec.maxV > 2 && !oc?.i2cSinkLimits?.[net])) {
      unknown('供电条件下需要明确给出匹配的 i2cSinkLimits（volMaxV、iolMa）。');
      continue;
    }
    let gMin = 0, gMax = 0;
    const labels: string[] = [];
    for (const { comp } of branches) {
      const r = parseResistanceOhms(comp);
      if (r === null) break;
      const tol = parseResistorTolerancePct(comp) ?? 0;
      gMin += 1 / (r * (1 + tol));
      gMax += 1 / (r * (1 - tol));
      labels.push(`${formatCompLabel(comp)}=${r}Ω${tol ? '±' + fmt(100 * tol) + '%' : ''}`);
    }
    if (labels.length !== branches.length) { unknown('至少一条并联上拉支路阻值未知。'); continue; }
    const rLow = 1 / gMax, rHigh = 1 / gMin;
    const problems = [];
    if (limits.status === 'CONFLICT') problems.push('灌电流和上升时间要求无共同解');
    else {
      if (rLow < min) problems.push('等效阻值过小，低电平灌电流可能超限');
      if (rHigh > max) problems.push('等效阻值过大，上升时间可能超限');
    }
    if (cb > maxI2cBusCapPf(speed)) problems.push('电容超出常规模式负载范围');
    if (!problems.length) { passed[I2C_SIZING]++; onPass?.(I2C_SIZING, net); continue; }
    const sink = oc?.i2cSinkLimits?.[net];
    findings.push({
      ruleId: I2C_SIZING, category: 'protocol', authority: 'L2', severity: 'medium', conclusion: 'RISK',
      title: `I2C 上拉：${problems.join('，')}`, designators: branches.map((b) => formatCompLabel(b.comp)),
      componentIds: branches.map((b) => b.comp.uniqueId).filter(Boolean), nets: [net],
      evidence: `${net}，${rail} 上限 ${spec.maxV} V，${speed} kHz，Cb=${cb} pF。${labels.join(' ∥ ')} → Rp=${fmt(rLow)}–${fmt(rHigh)}Ω，` +
        `Rp_min=${fmt(min)}Ω，Rp_max=${fmt(max)}Ω，估算 tr_max=${fmt(0.8473 * rHigh * cb / 1000)} ns。[${limits.sourceRef}]`,
      factSources: [...new Set(['eda_direct', 'user_operating_condition', 'deterministic_formula', spec.source] as const)],
      assumptions: `${sink ? 'VOL=' + sink.volMaxV + ' V，IOL=' + sink.iolMa + ' mA' : '使用 UM10204 模式参考值'}。未标公差的电阻按标称值计算。电源依据：${spec.basis}。`,
      suggestion: '核对最弱器件的 VOL/IOL 及总线总电容。核查所有并联上拉，必要时降低速率、减小负载或分段，并实测上升时间。',
      autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
    });
  }
  return passed;
}
