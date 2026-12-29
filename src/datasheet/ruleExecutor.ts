// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { formatCompLabel, isPopulated, isPopulatedResistor, isCapacitor, isIcOrActive, isTantalumOrElectrolyticCapacitor } from '../analyzer/componentClassifiers.ts';
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { GROUND_NET_RE, isPositivePowerRailNet, regulatorInputNets, parseResistanceOhms, supplyPinPattern, parseCapacitanceUf, parsePotentialFromNetName, parseVoltageFromNetName } from '../analyzer/netParsers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import { checkNamedSuppliesAndConnections } from './wave1_hot_connections.ts';
import { evaluateDeclarativeConstraints } from './declarativeConstraints.ts';
import { matchDatasheetProfile } from './profileLoader.ts';
import type { DatasheetConstraintProfile, LinearRegulatorThermalRule, MosfetDeviceModel, PinDatasheetRule } from './types.ts';

const EP_PIN_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
const EP_GND_RE = /^(gnd|vss|agnd|dgnd|pgnd|0v)$/i;
const LDO_GND_RE = /^(gnd|vss|agnd|dgnd|pgnd|gnda|gndd|0v)$/i;

const regexCache = new Map<string, RegExp>();
const cachedRegex = (p: string): RegExp => {
  let re = regexCache.get(p);
  if (!re) regexCache.set(p, (re = new RegExp(p, 'i')));
  return re;
};

const compLabel = (c: ProjectComponent) => (/\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator);
const fmtPf = (pf: number) => (pf >= 1e6 ? `${Number((pf / 1e6).toFixed(2))}µF` : pf >= 1e3 ? `${Number((pf / 1e3).toFixed(2))}nF` : `${Math.round(pf)}pF`);
const fmtUf = (uf: number) => (uf >= 1 ? `${Number(uf.toFixed(2))}µF` : `${Math.round(uf * 1000)}nF`);

function getComponentSupplyVoltage(comp: ProjectComponent, supply: RegExp, ctx?: CircuitContext, domain?: string): number | null {
  const supplies = comp.pins.filter(p => domain ? p.name.trim().toUpperCase() === domain.toUpperCase() : supply.test(p.name.trim()));
  const nets = new Set(supplies.map(p => p.net.trim()));
  const net = supplies[0]?.net.trim();
  return net && nets.size === 1 ? (ctx ? ctx.resolveNetVoltage(net) : parseVoltageFromNetName(net)) : null;
}

function findCapsToGnd(peers: ProjectComponent[], net: string, gndRe: RegExp, pred: (c: ProjectComponent) => boolean): ProjectComponent[] {
  return peers.filter((c) => {
    if (!pred(c) || !isPopulated(c) || c.pins.length !== 2) return false;
    const [n0, n1] = [c.pins[0].net?.trim(), c.pins[1].net?.trim()];
    return Boolean(n0 && n1 && ((n0 === net && gndRe.test(n1)) || (n1 === net && gndRe.test(n0))));
  });
}

function pushFinding(
  findings: AuditFinding[],
  comp: ProjectComponent,
  label: string,
  fields: Omit<AuditFinding, 'category' | 'designators' | 'componentIds' | 'datasheetUrl' | 'autoFixable'> &
    Partial<Pick<AuditFinding, 'category' | 'designators' | 'componentIds'>>,
): void {
  findings.push({ category: 'electrical', designators: [label], componentIds: comp.uniqueId ? [comp.uniqueId] : undefined, datasheetUrl: comp.datasheetUrl, autoFixable: false, ...fields });
}

function checkPinDatasheetRules(
  snapshot: ProjectSnapshot, comp: ProjectComponent, label: string, ctx: CircuitContext | undefined,
  profiles: DatasheetConstraintProfile[], supply: RegExp, pinRules: PinDatasheetRule[], findings: AuditFinding[], netToComponents?: Map<string, ProjectComponent[]>, evaluated?: Set<string>,
): void {
  const seen = new Set<string>();
  const hasNetlist = snapshot.netlistSource !== 'canvas_fallback';

  for (const pr of pinRules) {
    const compSupplyV = getComponentSupplyVoltage(comp, supply, ctx, pr.supplyPinName);
    if (pr.whenSupplyAboveV !== undefined && (compSupplyV === null || compSupplyV <= pr.whenSupplyAboveV)) continue;
    const matches = comp.pins.filter(p => cachedRegex(pr.pinNameRegex).test(p.name.trim()));
    if (pr.pinNumber && matches.length) {
      const observed = comp.pins.filter(p => p.number.trim() === pr.pinNumber || matches.includes(p));
      if (observed.length !== 1 || matches[0].number.trim() !== pr.pinNumber) {
        const actual = observed.map(p => `${p.name} #${p.number.trim() || '?'}`).sort().join(', ');
        pushFinding(findings, comp, label, {
          ruleId: 'DS-PIN-CONFLICT', severity: 'low', conclusion: 'UNKNOWN', title: '档案引脚名称与脚号不一致',
          evidence: `[${pr.sectionRef}] ${label} 预期 ${matches[0].name} #${pr.pinNumber}，观察到 ${actual}。`,
          suggestion: '核对封装、符号引脚编号和重复脚号后重新检查。', nets: [...new Set(observed.map(p => p.net).filter(Boolean))],
          pinTarget: { instance: comp.uniqueId || label, name: matches[0].name, number: pr.pinNumber,
            expected: matches[0].name + ' #' + pr.pinNumber, observed: actual },
        });
        continue;
      }
    }
    for (const mp of matches) {
      const pinTarget = { instance: comp.uniqueId || label, number: mp.number, name: mp.name,
        expected: pr.requirement, observed: mp.net || 'OPEN' };
      if (pr.mustNotFloat && !mp.net) {
        // A conflict on another pin must not suppress a reliable open-pin finding.
        const des = comp.designator.trim().toUpperCase();
        const uncertain = snapshot.uncertainPinKeys?.filter(k => k.startsWith(des + '.'));
        if (!hasNetlist || snapshot.schDocumentState === 'unknown' ||
            (snapshot.coverage && snapshot.coverage.pagesScanned < snapshot.coverage.pagesTotal) ||
            uncertain?.includes(des + '.' + mp.number.trim().toUpperCase()) ||
            (!uncertain?.length && snapshot.uncertainDesignators?.includes(des))) continue;
        pushFinding(findings, comp, label, {
          ruleId: pr.ruleCode, severity: pr.severity, title: pr.title, nets: [], pinTarget,
          evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 引脚悬空。${pr.requirement}`, suggestion: pr.suggestion,
        });
      } else if (pr.mustNotConnectToNetRegex && mp.net) {
        const net = mp.net.trim();
        const prog = pr.wrongNetRuleCode === 'DS-TP4056-PROG-WRONG-NET';
        const voltage = ctx ? ctx.resolveNetVoltage(net) : parseVoltageFromNetName(net);
        const sharedSupply = prog && comp.pins.some(p => /^VCC$/i.test(p.name.trim()) && p.net.trim() === net);
        const forbidden = prog ? sharedSupply || (voltage ?? 0) > 0 : cachedRegex(pr.mustNotConnectToNetRegex).test(net);
        const ambiguous = prog && !forbidden && (isPositivePowerRailNet(net) || ctx?.isRailCandidate(net));
        if (forbidden || ambiguous) pushFinding(findings, comp, label, {
          ruleId: pr.wrongNetRuleCode || `${pr.ruleCode}-WRONG-NET`, severity: ambiguous ? 'low' : 'critical',
          ...(ambiguous ? { conclusion: 'UNKNOWN' as const } : {}),
          title: ambiguous ? 'PROG 所接网络的电源属性待确认' : pr.wrongNetTitle || `${pr.title}（误接禁止网络 ${mp.net}）`,
          nets: [net], pinTarget,
          evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) ${ambiguous ? '连接到疑似电源网' : '误接至'} ${net}。${pr.requirement}`,
          suggestion: pr.suggestion,
        });
      }

      if (!mp.net || GROUND_NET_RE.test(mp.net.trim()) || !hasNetlist) continue;
      const peers = netToComponents?.get(mp.net.trim()) ?? snapshot.components;

      if (pr.forbidExternalIcSupply) {
        const code = pr.externalSupplyRuleCode || 'DS-INTERNAL-LDO-EXTERNAL-LOAD';
        if (!seen.has(`ext|${code}|${mp.net}`)) {
          evaluated?.add(code);
          const supplied = peers.flatMap((o) => {
            if (o === comp || !isPopulated(o) || !isIcOrActive(o)) return [];
            const peerSupply = supplyPinPattern(matchDatasheetProfile(o, profiles));
            const pwr = o.pins.find(p => p.net === mp.net && peerSupply.test(p.name.trim()));
            return pwr ? [{ ic: o, pinDesc: `${formatCompLabel(o)}.${pwr.name}(#${pwr.number})` }] : [];
          });
          if (supplied.length) {
            seen.add(`ext|${code}|${mp.net}`);
            pushFinding(findings, comp, label, {
              ruleId: code, severity: 'high', reviewStatus: 'CONFIRMED', nets: [mp.net],
              title: pr.externalSupplyTitle || `规格书约束违规：芯片内部自用稳压引脚 ${mp.name} 违规为外部 IC 供电`,
              designators: [label, ...supplied.map((s) => formatCompLabel(s.ic))],
              componentIds: [comp.uniqueId, ...supplied.map((s) => s.ic.uniqueId)].filter(Boolean),
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的内部稳压/偏置引脚 ${mp.name}(#${mp.number}) 通过网络 ${mp.net} 直接接入了外部器件电源输入脚 ${supplied.map((s) => s.pinDesc).join('、')}。${pr.requirement}`,
              suggestion: pr.suggestion,
            });
          }
        }
      }

      if (pr.maxCapacitiveLoadPf && pr.maxCapacitiveLoadPf > 0) {
        const code = pr.maxCapRuleCode || 'DS-PIN-CAP-LOAD-EXCEEDED';
        if (!seen.has(`cap|${code}|${mp.net}`)) {
          const parsed = findCapsToGnd(peers, mp.net, GROUND_NET_RE, isCapacitor)
            .map((cap) => ({ cap, uf: parseCapacitanceUf(cap) })).filter((x): x is { cap: ProjectComponent; uf: number } => x.uf !== null && x.uf > 0)
            .map((x) => ({ cap: x.cap, pf: x.uf * 1e6 }));
          const totalPf = parsed.reduce((s, x) => s + x.pf, 0);
          if (parsed.length) evaluated?.add(code);
          if (parsed.length && totalPf > pr.maxCapacitiveLoadPf * 1.05) {
            seen.add(`cap|${code}|${mp.net}`);
            pushFinding(findings, comp, label, {
              ruleId: code, severity: pr.severity, reviewStatus: 'CONFIRMED', nets: [mp.net],
              title: pr.maxCapTitle || `规格书约束违规：${mp.name} 直接容性负载超标（${fmtPf(totalPf)} > ${pr.maxCapacitiveLoadPf}pF）`,
              designators: [label, ...parsed.map((p) => formatCompLabel(p.cap))],
              componentIds: [comp.uniqueId, ...parsed.map((p) => p.cap.uniqueId)].filter(Boolean),
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 输出网络 ${mp.net} 对地直挂电容 ${parsed.map((p) => `${formatCompLabel(p.cap)}(${fmtPf(p.pf)})`).join(' + ')}（合计 ${fmtPf(totalPf)}），超过规格书最大容性负载上限 ${pr.maxCapacitiveLoadPf}pF。${pr.requirement}`,
              suggestion: pr.suggestion,
            });
          }
        }
      }

      if (pr.requireLowEsrCeramicCap) {
        const code = pr.capDielectricRuleCode || 'DS-VREG-CAP-DIELECTRIC-ESR';
        if (!seen.has(`esr|${code}|${mp.net}`)) {
          const bad = findCapsToGnd(peers, mp.net, GROUND_NET_RE, isTantalumOrElectrolyticCapacitor);
          if (bad.length) {
            seen.add(`esr|${code}|${mp.net}`);
            pushFinding(findings, comp, label, {
              ruleId: code, severity: pr.severity, reviewStatus: 'CONFIRMED', nets: [mp.net],
              title: pr.capDielectricTitle || `规格书约束违规：${mp.name} 内核稳压轨误用高 ESR 钽/电解电容（须用低 ESR 陶瓷电容）`,
              designators: [label, ...bad.map(formatCompLabel)],
              componentIds: [comp.uniqueId, ...bad.map((c) => c.uniqueId)].filter(Boolean),
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name} 稳压去耦网络 ${mp.net} 上挂载了高 ESR 钽/电解电容 ${bad.map((c) => `${formatCompLabel(c)}(${c.partNumber})`).join('、')}，违反规格书低 ESR 陶瓷电容（MLCC X5R/X7R）稳定性要求。${pr.requirement}`,
              suggestion: pr.suggestion,
            });
          }
        }
      }
    }
  }
}

function checkLinearRegulatorRules(
  snapshot: ProjectSnapshot, comp: ProjectComponent, label: string, lr: LinearRegulatorThermalRule,
  findings: AuditFinding[], ctx?: CircuitContext, policy?: BoardPolicy, onInputCap?: (status: 'PASS' | 'UNKNOWN') => void, evaluated?: Set<string>,
): void {
  const vin = cachedRegex(lr.vinPinRegex);
  const inputs = regulatorInputNets(comp.pins, vin);
  if (inputs.length > 1) {
    for (const ruleId of ['DS-LDO-DROPOUT-UNDERVOLT', 'DS-LDO-THERMAL-DISSIPATION']) {
      pushFinding(findings, comp, label, {
        ruleId, severity: 'low', conclusion: 'UNKNOWN', nets: inputs, title: '稳压器输入引脚连接冲突',
        evidence: `${label} 的输入别名连接至 ${inputs.join('、')}，无法确定实际输入电压。`,
        suggestion: '请核对输入引脚和引脚映射。',
      });
    }
    if (lr.minInputCapUf) onInputCap?.('UNKNOWN');
    return;
  }
  const vinPin = comp.pins.find(p => p.net.trim() && vin.test(p.name.trim()));
  const spec = vinPin && ctx?.resolveNetVoltageSpec(inputs[0]);
  const declared = policy?.operatingConditions?.railVoltages?.[inputs[0]];
  const nominal = ctx ? spec?.nomV : declared?.nom ?? (vinPin ? parseVoltageFromNetName(inputs[0]) : null);
  if (vinPin && nominal != null) {
    const minV = spec?.minV ?? declared?.min ?? nominal;
    const vinV = spec?.maxV ?? declared?.max ?? nominal;
    const minDrop = minV - lr.voutNominal;
    const dropV = vinV - lr.voutNominal;
    const display = (v: number) => Number(v.toPrecision(12));
    const userLoad = policy?.operatingConditions?.componentLoads?.[comp.designator];
    const ambientC = policy?.operatingConditions?.ambientTempC ?? 25;
    evaluated?.add('DS-LDO-DROPOUT-UNDERVOLT');
    if (minV < lr.voutNominal + lr.minDropoutV) {
      pushFinding(findings, comp, label, {
        ruleId: 'DS-LDO-DROPOUT-UNDERVOLT', severity: 'high', authority: 'L1', conclusion: 'FAIL', nets: [vinPin.net],
        title: `规格书约束违规：LDO 输入压差不足（${display(minDrop)}V < ${lr.minDropoutV}V）`,
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入接入 ${vinPin.net}（最低 ${minV}V），压差仅 ${display(minDrop)}V，低于规格书最小低压差 ${lr.minDropoutV}V，输出无法稳压在 ${lr.voutNominal}V。`,
        suggestion: `提高输入电源电压至 >= ${(lr.voutNominal + lr.minDropoutV).toFixed(1)}V，或更换超低压差 LDO。`,
      });
    }
    if (dropV >= lr.minDropoutV && userLoad && Number.isFinite(userLoad.currentA) && userLoad.currentA > 0) {
      const pdW = dropV * userLoad.currentA * (userLoad.dutyCycle ?? 1);
      const tjC = ambientC + pdW * lr.rThetaJaCPerW;
      evaluated?.add('DS-LDO-THERMAL-DISSIPATION');
      if (tjC > 100) {
        const over = tjC > 125;
        pushFinding(findings, comp, label, {
          ruleId: 'DS-LDO-THERMAL-DISSIPATION', category: 'derating', severity: over ? 'high' : 'medium', authority: 'L2', conclusion: over ? 'FAIL' : 'RISK',
          factSources: ['eda_direct', 'user_operating_condition', 'manufacturer_verified', 'deterministic_formula'],
          nets: [vinPin.net], reviewStatus: over ? 'CONFIRMED' : 'REVIEW_REQUIRED',
          title: `LDO 实测工况热耗散超限（估算结温 Tj≈${Math.round(tjC)}°C）`,
          evidence: `[${lr.sectionRef}] 基于用户声明工况 Iout=${(userLoad.currentA * 1000).toFixed(0)}mA、Ta=${ambientC}°C 与 RθJA=${lr.rThetaJaCPerW}°C/W，压差 ${display(dropV)}V 产生功耗 ${pdW.toFixed(2)}W，估算结温 Tj≈${Math.round(tjC)}°C（${over ? '>125°C 过热关断/损坏风险' : '>100°C 裕量偏紧'}）。`,
          suggestion: '建议降低输入电压、改用同步降压 DC-DC，或扩大铜皮散热面积与过孔阵。',
        });
      }
    } else if (dropV > lr.maxSafeDropV) {
      const iMa = Math.round(lr.assumedLoadCurrentA * 1000), pdW = (dropV * lr.assumedLoadCurrentA).toFixed(2), rise = Math.round(dropV * lr.assumedLoadCurrentA * lr.rThetaJaCPerW);
      pushFinding(findings, comp, label, {
        ruleId: 'DS-LDO-THERMAL-DISSIPATION', category: 'derating', severity: 'medium', authority: 'L2', conclusion: 'RISK',
        factSources: ['eda_direct', 'manufacturer_verified', 'conditional_inference'], nets: [vinPin.net], reviewStatus: 'REVIEW_REQUIRED',
        title: `规格书热降额预警：线性稳压器压差较高（ΔV=${display(dropV)}V）存在热耗散风险`,
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入 ${vinV}V、输出 ${lr.voutNominal}V，压差 ${display(dropV)}V；按简化线性稳压模型 P≈(Vin-Vout)*Iout，假设负载电流 Iout=${iMa}mA 且典型热阻 RθJA≈${lr.rThetaJaCPerW}°C/W 时，估算功耗约 ${pdW}W、估算温升约 +${rise}°C（基于工况假设的理论估算，实际温升取决于真实负载电流与 PCB 敷铜面积）。`,
        suggestion: '请结合真实负载电流与铜皮散热面积复核温升；若持续电流较大，建议改用同步降压 DC-DC 或增加散热过孔阵。',
      });
    }
  }

  if (lr.minInputCapUf && lr.minInputCapUf > 0) {
    if (!vinPin?.net.trim() || snapshot.netlistSource === 'canvas_fallback' || snapshot.schDocumentState === 'unknown') {
      onInputCap?.('UNKNOWN');
      return;
    }
    const railCaps = findCapsToGnd(ctx?.netToComponents.get(vinPin.net.trim()) ?? snapshot.components, vinPin.net.trim(), LDO_GND_RE, isCapacitor);
    let unknown = false, totalUf = 0;
    const details: string[] = [];
    for (const cap of railCaps) {
      const uf = parseCapacitanceUf(cap);
      if (uf === null) { unknown = true; break; }
      totalUf += uf;
      details.push(`${compLabel(cap)}(${fmtUf(uf)})`);
    }
    if (unknown) onInputCap?.('UNKNOWN');
    else if (totalUf >= lr.minInputCapUf * 0.95) onInputCap?.('PASS');
    if (!unknown && totalUf < lr.minInputCapUf * 0.95) {
      const disp = fmtUf(totalUf);
      pushFinding(findings, comp, label, {
        ruleId: 'DS-LDO-INPUT-CAP-INSUFFICIENT', severity: 'high', reviewStatus: 'CONFIRMED', nets: [vinPin.net],
        title: `规格书约束违规：LDO 输入端退耦总容值不足（${disp} < ${lr.minInputCapUf}µF）`,
        designators: [label, ...railCaps.map(compLabel)],
        componentIds: [comp.uniqueId, ...railCaps.map((c) => c.uniqueId)].filter(Boolean),
        evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入电源轨 ${vinPin.net} 对地总电容仅 ${disp}${details.length ? `（${details.join(' + ')}）` : '（未检测到对地输入电容）'}，低于芯片规格书推荐最小输入电容 ≥${lr.minInputCapUf}µF，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。`,
        suggestion: `请在 ${label} 的 ${vinPin.name} 与 GND 之间就近放置至少一颗 ≥${lr.minInputCapUf}µF 低 ESR 陶瓷电容（X5R/X7R，耐压满足 ≥1.5x 降额）。`,
      });
    }
  }
}

function checkMosfetModelRules(
  snapshot: ProjectSnapshot, comp: ProjectComponent, label: string, m: MosfetDeviceModel,
  findings: AuditFinding[], ctx?: CircuitContext, policy?: BoardPolicy, evaluated?: Set<string>,
): void {
  if (snapshot.netlistSource === 'canvas_fallback') return;
  const terminal = (role: RegExp) => {
    const pins = comp.pins.filter(p => role.test(p.name.trim()));
    const nets = new Set(pins.map(p => p.net.trim()));
    if (nets.size <= 1) return pins[0];
    pushFinding(findings, comp, label, {
      ruleId: 'DS-MOSFET-PIN-CONFLICT', severity: 'medium', conclusion: 'UNKNOWN', reviewStatus: 'REVIEW_REQUIRED',
      title: 'MOSFET 同一端子存在不同接网，无法确认工作电压',
      nets: [...nets].filter(Boolean),
      evidence: pins.map(p => p.name + '(#' + p.number + ')=' + (p.net || 'OPEN')).join(', '),
      suggestion: '请核对封装脚号与各单元的 G、D、S 对应关系。',
    });
    return undefined;
  };
  const gPin = terminal(/^(g|gate)$/i);
  const dPin = terminal(/^(d|drain)$/i);
  const sPin = terminal(/^(s|source)$/i);

  if (!gPin || !dPin || !sPin) return;

  const pot = (net?: string) => (net ? (ctx ? ctx.resolveNetPotential(net) : parsePotentialFromNetName(net)) : null);
  const [vg, vd, vs] = [pot(gPin.net), pot(dPin.net), pot(sPin.net)];
  const [dsNets, gsNets] = [[dPin.net, sPin.net].filter(Boolean), [gPin.net, sPin.net].filter(Boolean)];

  if (vd !== null && vs !== null) evaluated?.add('DS-MOSFET-VDS-EXCEEDED');
  if (vd !== null && vs !== null && Math.abs(vd - vs) > m.vdsMaxV) {
    const vds = Math.abs(vd - vs);
    pushFinding(findings, comp, label, {
      ruleId: 'DS-MOSFET-VDS-EXCEEDED', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
      factSources: ['eda_direct', 'manufacturer_verified'], nets: dsNets, reviewStatus: 'CONFIRMED',
      title: `MOSFET 漏源电压 |Vds| 超出绝对最大额定值（${vds.toFixed(1)}V > ${m.vdsMaxV}V）`,
      evidence: `[${m.sectionRef}] ${label}(${comp.partNumber}) VDS 绝对最大额定值为 ${m.vdsMaxV}V，当前 D(${dPin.net}=${vd}V) 与 S(${sPin.net}=${vs}V) 压差达 ${vds.toFixed(1)}V。`,
      suggestion: `请更换 VDS 额定耐压更高（建议 ≥ ${(vds * 1.3).toFixed(0)}V）的 MOSFET。`,
    });
  }

  let effVg = vg, gateDesc = gPin.net ?? '';
  if (effVg === null && gPin.net && ctx) {
    for (const { comp: peer } of ctx.findConnectedPeersThroughSeries(gPin.net, 1000)) {
      if (peer === comp || !isPopulated(peer) || !isIcOrActive(peer)) continue;
      const pv = getComponentSupplyVoltage(peer, supplyPinPattern(matchDatasheetProfile(peer)), ctx);
      if (pv !== null) { effVg = pv; gateDesc = `${gPin.net} (driven by ${formatCompLabel(peer)} @ ${pv}V)`; break; }
    }
  }

  if (effVg !== null && vs !== null) {
    const absVgs = Math.abs(effVg - vs);
    const drive = m.channel === 'N' ? effVg - vs : vs - effVg;
    evaluated?.add('DS-MOSFET-VGS-EXCEEDED');
    if (absVgs > m.vgsMaxV) {
      pushFinding(findings, comp, label, {
        ruleId: 'DS-MOSFET-VGS-EXCEEDED', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
        factSources: ['eda_direct', 'manufacturer_verified'], nets: gsNets, reviewStatus: 'CONFIRMED',
        title: `MOSFET 栅源电压 |Vgs| 超出绝对最大额定值（${absVgs.toFixed(1)}V > ${m.vgsMaxV}V）`,
        evidence: `[${m.sectionRef}] ${label}(${comp.partNumber}) VGS 绝对最大额定值为 ±${m.vgsMaxV}V，当前驱动压差 |Vgs|=${absVgs.toFixed(1)}V（${gateDesc} ↔ ${sPin.net}=${vs}V），将击穿栅极氧化层。`,
        suggestion: '请在栅极增加稳压二极管钳位或电阻分压驱动网络，将 |Vgs| 限制在安全范围内。',
      });
    } else if (m.vgsTestV !== undefined && drive > 0 && drive < m.vgsTestV - 0.05) {
      const vgsDrive = Number(drive.toFixed(2)), isN = m.channel === 'N';
      pushFinding(findings, comp, label, {
        ruleId: 'DS-MOSFET-INSUFFICIENT-VGS', severity: 'high', authority: 'L2', conclusion: 'RISK',
        factSources: ['eda_direct', 'manufacturer_verified', 'conditional_inference'], nets: gsNets, reviewStatus: 'REVIEW_REQUIRED',
        title: `${m.channel}-MOSFET 栅极驱动${isN ? '电压' : '压差'}不足以保证完全导通（${isN ? 'Vgs' : '|Vgs|'}=${vgsDrive}V < 手册测试条件 ${m.vgsTestV}V）`,
        evidence: isN
          ? `[${m.sectionRef}] ${label}(${comp.partNumber}) 的 RDS(on) 导通电阻是在 VGS=${m.vgsTestV}V 条件下保证的（切勿仅以阈值电压 VGS(th) 判断导通），当前栅极驱动 ${gateDesc} 相对源极 ${sPin.net}(${vs}V) 仅提供 ${vgsDrive}V，大电流下可能处于半导通高发热状态。`
          : `[${m.sectionRef}] ${label}(${comp.partNumber}) 的 RDS(on) 是在 |VGS|=${m.vgsTestV}V 条件下保证的，当前源极 ${sPin.net}(${vs}V) 相对栅极 ${gateDesc}(${effVg}V) 压差仅 ${vgsDrive}V，可能处于半导通高发热状态。`,
        suggestion: isN
          ? `请更换支持 ${vgsDrive}V 逻辑电平驱动的 MOSFET（RDS(on) 明确标定于 ≤${vgsDrive}V），或增加栅极升压/电平驱动电路。`
          : `请更换支持 |VGS|≤${vgsDrive}V 导通标定的 P-MOSFET，或拉低栅极驱动电平以提供足够 |Vgs|。`,
      });
    }
  }

  if (vd !== null && vs !== null) {
    const isN = m.channel === 'N';
    const [hiV, loV, hiPin, loPin, dir, hiSym, loSym] = isN ? [vs, vd, sPin, dPin, 'S→D', 'Vs', 'Vd'] : [vd, vs, dPin, sPin, 'D→S', 'Vd', 'Vs'];
    evaluated?.add('DS-MOSFET-BODY-DIODE-REVERSED');
    const isShort = hiV >= 1.5 && loV === 0, isBackfeed = !isShort && hiV > 0 && loV > 0 && hiV - loV > 0.7;
    if (isShort || isBackfeed) {
      const ch = `${m.channel}-MOSFET`;
      pushFinding(findings, comp, label, {
        ruleId: 'DS-MOSFET-BODY-DIODE-REVERSED', severity: isShort ? 'critical' : 'high', authority: isShort ? 'L0' : 'L1', conclusion: 'FAIL',
        factSources: ['eda_direct', 'manufacturer_verified'], nets: dsNets, reviewStatus: 'CONFIRMED',
        title: `${ch} 寄生体二极管${isShort ? '正偏短路至地' : '跨电源轨正向倒灌'}（${isN ? `S=${vs}V → D=${vd}V` : `D=${vd}V → S=${vs}V`}）`,
        evidence: isShort
          ? `[${m.sectionRef}] ${ch} ${label}(${comp.partNumber}) 体二极管方向为 ${dir}，当前${isN ? '源极' : '漏极'} ${hiPin.net}(${hiV}V) 高于接地${isN ? '漏极' : '源极'} ${loPin.net}(0V)，无论栅极如何控制均会经体二极管直接对地短路。`
          : `[${m.sectionRef}] ${ch} ${label}(${comp.partNumber}) 体二极管方向为 ${dir}，当前 ${isN ? 'S' : '漏极 '}(${hiPin.net}=${hiV}V) 高于 ${isN ? 'D' : '源极 '}(${loPin.net}=${loV}V) 达 ${(hiV - loV).toFixed(2)}V，关断时体二极管仍将持续向 ${loPin.net} 倒灌电流。`,
        suggestion: isShort
          ? (isN ? '低边 N-MOSFET 必须源极 (S) 接 GND、漏极 (D) 接负载/高电位侧，请立即纠正 D/S 连接方向。' : '高边 P-MOSFET 负载开关必须源极 (S) 接高电位输入电源、漏极 (D) 接负载侧，请立即纠正 D/S 方向。')
          : (isN ? '请调换 D/S 方向使体二极管在关断时反偏，或采用背靠背双 MOSFET 阻断双向电流。' : '高边开关应使源极 (S) 接较高电源轨、漏极 (D) 接负载侧；若需双向阻断请采用背靠背 P-MOSFET。'),
        structuredEvidence: {
          target: `${label} (${comp.partNumber}) ${ch} D/S`,
          actualValue: `${hiSym}=${hiV}V (${hiPin.net})${isShort ? ', ' : ' > '}${loSym}=${loV}V (${loPin.net})`,
          allowedValue: isShort ? `${loSym} >= ${hiSym} (body diode ${dir} reverse-biased in off state)` : `${loSym} >= ${hiSym} - 0.7V`,
          basis: `${m.sectionRef} ${m.channel}-channel MOSFET intrinsic body diode ${dir}`,
          applicability: isShort ? `${ch} with resolved D and S potentials` : `${ch} bridging two distinct positive rails`,
          impact: isShort ? 'Direct forward conduction through body diode shorts positive rail to GND' : 'Uncontrolled current back-feed via body diode',
          remediation: isShort ? (isN ? 'Connect Source (S) to GND and Drain (D) to load/higher potential' : 'Connect Source (S) to higher input supply and Drain (D) to load') : 'Swap D/S orientation or use back-to-back MOSFETs for bidirectional blocking',
        },
      });
    }
  }

  const userLoad = policy?.operatingConditions?.componentLoads?.[comp.designator];
  if (userLoad && Number.isFinite(userLoad.currentA) && userLoad.currentA > 0 && m.rdsOnMaxOhm !== undefined && m.rThetaJaCPerW !== undefined) {
    const ambientC = policy?.operatingConditions?.ambientTempC ?? 25;
    const pdW = userLoad.currentA * userLoad.currentA * m.rdsOnMaxOhm * (userLoad.dutyCycle ?? 1);
    const tjC = ambientC + pdW * m.rThetaJaCPerW;
    evaluated?.add('DS-MOSFET-THERMAL-RISK');
    if (tjC > 125) {
      pushFinding(findings, comp, label, {
        ruleId: 'DS-MOSFET-THERMAL-RISK', category: 'derating', severity: 'high', authority: 'L2', conclusion: 'RISK',
        factSources: ['eda_direct', 'user_operating_condition', 'manufacturer_verified', 'deterministic_formula'],
        nets: dsNets, reviewStatus: 'REVIEW_REQUIRED',
        title: `MOSFET 导通发热结温超限（估算 Tj≈${Math.round(tjC)}°C）`,
        evidence: `[${m.sectionRef}] 按 I=${userLoad.currentA}A、RDS(on)=${m.rdsOnMaxOhm}Ω、RθJA=${m.rThetaJaCPerW}°C/W、Ta=${ambientC}°C 估算导通损耗 ${pdW.toFixed(2)}W，结温 Tj≈${Math.round(tjC)}°C > 125°C。`,
        suggestion: '请选用更低 RDS(on) 的 MOSFET、并联分流或强化 PCB 铜皮散热。',
      });
    }
  }
}

// SLUSDN8 Table 8-2. Logic levels and the adjustable/reserved settings do
// not define a fixed voltage and must never be treated as a 0 V output.
const vsetKohm = new Map<number, number>([
  [205,3.3], [162,2.5], [133,1.8], [105,1.5], [68.1,1.35], [56.2,1.2], [44.2,1.1],
  [36.5,1.05], [28.7,1], [23.7,0.95], [18.7,0.9], [15.4,0.85], [12.1,0.8],
]);

function fixedFeedback(comp: ProjectComponent, profile: DatasheetConstraintProfile, ctx: CircuitContext) {
  if (profile.profileId === 'TPS62825-FIXED') return /^TPS6282518/i.test(comp.partNumber) ? 1.8 : 3.3;
  if (profile.profileId !== 'TPS62867-RQY') return;
  const mode = comp.pins.find(p => /^VSET(?:\/MODE)?$/i.test(p.name.trim()))?.net;
  if (!mode || GROUND_NET_RE.test(mode)) return;
  const peers = (ctx.netToComponents.get(mode) ?? []).filter(c => c !== comp && isPopulated(c));
  if (peers.length !== 1 || !isPopulatedResistor(peers[0]) || peers[0].pins.length !== 2 ||
      !peers[0].pins.some(p => GROUND_NET_RE.test(p.net))) return;
  return vsetKohm.get((parseResistanceOhms(peers[0]) ?? 0) / 1000);
}

export function runCrossDatasheetChecks(
  snapshot: ProjectSnapshot,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
  options?: { circuitContext?: CircuitContext; policy?: BoardPolicy; evaluated?: Set<string>; onInputCap?: (status: 'PASS' | 'UNKNOWN') => void },
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const comp of snapshot.components) {
    if (!isPopulated(comp)) continue;
    const profile = matchDatasheetProfile(comp, profiles);
    if (!profile) continue;
    const label = compLabel(comp);
    if (BUILTIN_DATASHEET_PROFILES.includes(profile)) {
      checkNamedSuppliesAndConnections(snapshot, comp, profile, options?.circuitContext,
        fields => pushFinding(findings, comp, label, fields));
    }
    if (profile.pinRules?.length) checkPinDatasheetRules(snapshot, comp, label, options?.circuitContext, profiles, supplyPinPattern(profile), profile.pinRules, findings, options?.circuitContext?.netToComponents, options?.evaluated);
    if (options?.circuitContext && snapshot.netlistSource !== 'canvas_fallback') {
      const expected = fixedFeedback(comp, profile, options.circuitContext);
      const fb = comp.pins.find(p => /^FB$/i.test(p.name.trim()))?.net;
      const vos = comp.pins.find(p => /^VOS$/i.test(p.name.trim()))?.net;
      if (expected && fb) {
        const rail = options.circuitContext.resolveNetPotential(fb);
        if (rail != null || (vos && vos !== fb)) options.evaluated?.add('DS-FIXED-BUCK-FEEDBACK');
        if ((vos && vos !== fb) || (rail != null && Math.abs(rail - expected) > 0.01 * expected + 1e-9)) {
          pushFinding(findings, comp, label, {
            ruleId: 'DS-FIXED-BUCK-FEEDBACK', severity: 'high', conclusion: 'RISK',
            title: `${label} 固定输出与反馈网络不一致`, nets: [...new Set([fb, ...(vos ? [vos] : [])])],
            evidence: `${profile.documentRevision}，选压 ${expected} V，FB=${fb}，VOS=${vos ?? '无'}。网络标称电压 ${rail ?? '未知'} V。`,
            suggestion: '核对料号后缀、选压电阻、输出网络名与反馈取样点。',
          });
        }
      }
    }
    if (profile.epConnection === 'GND') {
      for (const ep of comp.pins) {
        if (!EP_PIN_RE.test(ep.name) || !ep.net) continue;
        options?.evaluated?.add('DS-EP-WRONG-NET');
        if (EP_GND_RE.test(ep.net.trim())) continue;
        pushFinding(findings, comp, label, {
          ruleId: 'DS-EP-WRONG-NET', severity: 'critical', title: `规格书约束违规：${label} 底部散热焊盘 EP 误接至非地网络 ${ep.net}`,
          nets: [ep.net, `${label}.${ep.name}(#${ep.number})`],
          evidence: `[${profile.epSectionRef || profile.profileId}] 规格书明确规定 ${comp.partNumber} 的散热焊盘 ${ep.name}(#${ep.number}) 必须接 GND，但当前误接至 ${ep.net}（短路/烧毁风险）。`,
          suggestion: '立即将散热焊盘 EP 改接至 GND 铺铜网络。',
        });
      }
    }
    if (profile.linearRegulator) checkLinearRegulatorRules(snapshot, comp, label, profile.linearRegulator, findings, options?.circuitContext, options?.policy, options?.onInputCap, options?.evaluated);
    if (profile.mosfetModel) checkMosfetModelRules(snapshot, comp, label, profile.mosfetModel, findings, options?.circuitContext, options?.policy, options?.evaluated);
    if (profile.declarativeConstraints?.length) {
      findings.push(...evaluateDeclarativeConstraints({
        snapshot, comp, constraints: profile.declarativeConstraints,
        availableFactKeys: profile.verifiedFactKeys ? new Set(profile.verifiedFactKeys) : undefined,
        compSupplyV: getComponentSupplyVoltage(comp, supplyPinPattern(profile), options?.circuitContext), circuitContext: options?.circuitContext,
      }).findings);
    }
  }
  return findings;
}
