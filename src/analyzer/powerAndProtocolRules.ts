// SPDX-License-Identifier: AGPL-3.0-only
import { isPrecisionAnalogPin, precisionKind } from '../datasheet/precisionDevices.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { hasValidVoltageConstraints, matchDatasheetProfile, type DatasheetConstraintProfile } from '../datasheet/specs.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { assignedPadNet, hasNonGroundReference, type CircuitContext } from './circuitContext.ts';
import {
  formatCompLabel,
  isBidirectionalTvsOrSuppressor,
  tvsDirection,
  isCapacitor, isPopulated,
  isConnectorOrPassive,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isPolarizedCapacitor,
  isResistor,
  isPopulatedResistor,
  isTwoPinDiode,
} from './componentClassifiers.ts';
import {
  CORE_POWER_PIN_RE,
  I2C_NET_RE,
  EXPOSED_PAD_PIN_RE,
  GROUND_NET_RE,
  supplyPinPattern,
  regulatorInputNets,
  extractCapacitorRatedVoltage,
  inferUsbCRole,
  inspectUsbCc,
  isUsbCPort,
  usbPinUncertain,
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parsePotentialFromNetName,
  parseResistanceOhms,
  parseResistorTolerancePct,
  parseSupplySpec,
  parseVoltageFromNetName,
} from './netParsers.ts';
import { checkTermination } from './termination.ts';
import type { AuditFinding } from './types.ts';

const NON_LOGIC_POWER_OR_REF_NET_RE = /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|avref|vreg|regn|vout|vsys|sys|bat|vbat)$/i;
const NON_LOGIC_POWER_OR_REF_PIN_RE =
  /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|vout|vreg|regn|vin|vcc|vdd|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5|gnd|vss|agnd|dgnd|pgnd|vssa|vssd)$/i;
const BOUNDED_TO_RAIL_UNKNOWN_NET_RE = /(?:^|_)(?:fb|vfb|feedback|adj|vsense|sense|comp|ss|softstart|en|enable|rst|reset|pg|pgood|sda|scl|tx|rx|cs|int|irq)(?:$|_|\d)/i;
const IO_SUPPLY_PIN_RE = /^(vio|vddio|vccio|iovdd|iovcc|vdd_io|vcc_io)$/i;
const UART_TX_PIN_RE = /^(?:u?art\d*[_-]?|usart\d*[_-]?)?txd?\d*$/i;
const UART_RX_PIN_RE = /^(?:u?art\d*[_-]?|usart\d*[_-]?)?rxd?\d*$/i;
const UART_NON_UART_BUS_RE = /can|eth|rf|vtx|spi|i2c|swd|jtag|ir|dmx|rs485|rs232/i;
const UART_EXCLUDE_PART_RE = /(?:max3232|sp3232|sp3485|max485|max13487|tja105|sn65hvd|sit104|txb01|txs01|iso\d|adum)/i;
const USB_DP_PIN_RE = /^(?:usb\d*[_-]?)?(?:d\+|dp\d*|ud\+|d_p)$/i;
const USB_DM_PIN_RE = /^(?:usb\d*[_-]?)?(?:d-|dm\d*|ud-|d_m)$/i;
const ESD_ARRAY_RE = /(?:esd|tvs|rclamp|usblc|prtr|tpd|srv05)/i;
const DECOUPLE_PIN_RE = /^(vdd|vcc|vdda|avdd|vddio|vdd3p3)$/i;
const CAN_RS485_XCVR_RE = /(?:tja10\d{2}|sn65hvd\d+|sit104\d|sit308\d|sit485|mcp2551|mcp2561|mcp2562|max485|sp3485|sp485|max3485|max13487|adm2483|adm258\d|adm305\d|iso1042|iso308\d|thvd\d+|h485\w*|bl3085|tp8485)|(?:rs-?485|can(?:-?fd)?)\s*(?:transceiver|xcvr|收发器)|(?:rs-?485|can(?:-?fd)?).*收发器/i;
const OPEN_COLLECTOR_COMP_RE = /\b(?:lm393|lm2903|lm339|lm2901|lmv331|lmv393|lmv339|ts393|ncp393|tl331)[a-z0-9_-]*/i;
const BACKFEED_EXEMPT_PIN_RE = /^(fb|vfb|feedback|en|enable|shdn|pg|pgood|sw|ph|lx|boot|bst|comp|ss|prog|stat|chrg|stdby)$/i;

export function compInstanceKey(uid?: string, des?: string): string {
  const u = uid?.trim() || '';
  const d = des?.trim() || '';
  if (u && d) return `${u}::${d}`;
  if (u) return `uid:${u}`;
  if (d) return `des:${d}`;
  return '';
}

export interface PowerRuleRunContext {
  snapshot: ProjectSnapshot;
  trustedProfiles: DatasheetConstraintProfile[];
  netToComponents: Map<string, ProjectComponent[]>;
  findings: AuditFinding[];
  onUnknownRail?: (net: string, component: ProjectComponent) => void;
  unknownSupplySpecsSet: Set<string>;
  unknownCapRatedSet: Set<string>;
  unknownMinVoltageSet: Set<string>;
  evaluated?: Set<string>;
  bumpSkipped: (ruleId: string) => void;
  policy?: BoardPolicy;
  circuitContext?: CircuitContext;
  onTerminationPass?: () => void;
}

const COMP_IDS = (c: ProjectComponent) => (c.uniqueId ? [c.uniqueId] : undefined);

export function runPowerAndProtocolRules(ctx: PowerRuleRunContext): void {
  const {
    snapshot, trustedProfiles, netToComponents, findings,
    unknownSupplySpecsSet,
    unknownCapRatedSet, unknownMinVoltageSet, bumpSkipped, policy, circuitContext,
  } = ctx;

  const resolveVoltage = (net: string): number | null => (circuitContext ? circuitContext.resolveNetVoltage(net) : parseVoltageFromNetName(net));
  const resolvePotential = (net: string): number | null => (circuitContext ? circuitContext.resolveNetPotential(net) : parsePotentialFromNetName(net));
  const railCandidate = (net: string) => circuitContext?.isRailCandidate(net) ?? isPositivePowerRailNet(net);
  const capDeratingFactor = policy?.rules.capDeratingFactor ?? 1.5;
  const usbcRoleOverride = policy?.rules.usbcRoleOverride ?? 'auto';
  const hasNetlist = snapshot.netlistSource !== 'canvas_fallback';

  // Pre-index components with composite (uniqueId, designator) identity to isolate duplicate sub-board designators & gge* IDs
  const uidsByDes = new Map<string, Set<string>>();
  const desByUid = new Map<string, Set<string>>();
  const pinsByInstanceKey = new Map<string, ProjectComponent['pins']>();
  const genericLoads = new Map<string, Set<ProjectComponent>>();
  const specified = new Set<string>();
  for (let idx = 0; idx < snapshot.components.length; idx++) {
    const c = snapshot.components[idx];
    const uid = c.uniqueId?.trim() || '';
    const des = c.designator?.trim() || '';
    if (des && !des.includes('?')) {
      const uidSet = uidsByDes.get(des) ?? new Set<string>();
      uidSet.add(uid || `idx_${idx}`);
      uidsByDes.set(des, uidSet);
    }
    if (uid && des) {
      const desSet = desByUid.get(uid) ?? new Set<string>();
      desSet.add(des);
      desByUid.set(uid, desSet);
    }
    const instKey = compInstanceKey(uid, des) || `idx_${idx}`;
    const list = pinsByInstanceKey.get(instKey) ?? [];
    if (isPopulated(c)) list.push(...c.pins);
    pinsByInstanceKey.set(instKey, list);
  }
  const ambiguousDesignators = new Set<string>();
  for (const [des, uidSet] of uidsByDes.entries()) if (uidSet.size > 1) ambiguousDesignators.add(des);
  const ambiguousUids = new Set<string>();
  for (const [uid, desSet] of desByUid.entries()) if (desSet.size > 1) ambiguousUids.add(uid);

  const compByKey = new Map<string, ProjectComponent>();
  const compByDes = new Map<string, ProjectComponent>();
  type CompDomain = { comp: ProjectComponent; rails: number[]; supplies: { net: string; minimumV: number }[]; profile?: DatasheetConstraintProfile };
  const compDomainsByKey = new Map<string, CompDomain>();
  const compDomainsByDes = new Map<string, CompDomain>();

  const lookupComp = (uid?: string, des?: string): ProjectComponent | undefined => {
    const u = uid?.trim() || '';
    const d = des?.trim() || '';
    const key = compInstanceKey(u, d);
    if (key && compByKey.has(key)) return compByKey.get(key);
    if (u && !d && !ambiguousUids.has(u)) {
      for (const c of compByKey.values()) if (c.uniqueId?.trim() === u) return c;
    }
    if (d && !d.includes('?') && !ambiguousDesignators.has(d)) {
      const byDes = compByDes.get(d);
      if (byDes && (!u || !byDes.uniqueId?.trim() || byDes.uniqueId.trim() === u || !desByUid.has(u))) return byDes;
    }
    return undefined;
  };
  const lookupDomain = (uid?: string, des?: string): { domain?: CompDomain; dedupeKey: string } => {
    const u = uid?.trim() || '';
    const d = des?.trim() || '';
    const key = compInstanceKey(u, d);
    if (key && compDomainsByKey.has(key)) return { domain: compDomainsByKey.get(key), dedupeKey: key };
    if (u && !d && !ambiguousUids.has(u)) {
      for (const [k, dom] of compDomainsByKey.entries()) if (dom.comp.uniqueId?.trim() === u) return { domain: dom, dedupeKey: k };
    }
    if (d && !d.includes('?') && !ambiguousDesignators.has(d)) {
      const byDes = compDomainsByDes.get(d);
      if (byDes && (!u || !byDes.comp.uniqueId?.trim() || byDes.comp.uniqueId.trim() === u || !desByUid.has(u))) {
        return { domain: byDes, dedupeKey: `des:${d}` };
      }
    }
    return { domain: undefined, dedupeKey: '' };
  };

  for (let idx = 0; idx < snapshot.components.length; idx++) {
    const c = snapshot.components[idx];
    const uid = c.uniqueId?.trim() || '';
    const des = c.designator?.trim() || '';
    const instKey = compInstanceKey(uid, des) || `idx_${idx}`;
    const instPins = pinsByInstanceKey.get(instKey) ?? c.pins;
    if (instKey && !compByKey.has(instKey)) compByKey.set(instKey, c);
    if (des && !des.includes('?') && !ambiguousDesignators.has(des) && !compByDes.has(des)) compByDes.set(des, c);
    const label = formatCompLabel(c);

    // Only an identified receptacle can own a CC termination requirement.
    if (isUsbCPort(c)) {
      const { role, endpoints, reason } = inspectUsbCc(c, snapshot, usbcRoleOverride);
      if (role === 'sink' || role === 'unknown') {
        const unknown = role === 'unknown';
        const affected = endpoints.filter(e => unknown || e.status !== 'rd');
        if (!unknown) ctx.evaluated?.add('PROTO-USBC-CC-PULLDOWN');
        if (unknown || affected.length) {
          const detail = affected.map(e => label + '.' + e.pin.name + '(' + e.pin.number + ') [' +
            (e.net || '开路') + '] ' + e.reason).join('，');
          findings.push({
            ruleId: 'PROTO-USBC-CC-PULLDOWN', category: 'protocol', severity: unknown ? 'low' : 'high',
            conclusion: unknown ? 'UNKNOWN' : 'FAIL',
            title: unknown ? 'USB-C ' + label + ' ' + reason : 'USB-C ' + label + ' 受电端缺少有效的独立 CC 下拉',
            designators: [label], componentIds: COMP_IDS(c),
            nets: [...new Set(affected.map(e => e.net || label + '.' + e.pin.name))],
            evidence: (unknown ? reason : 'Sink 端接异常') + '。' + (detail || label + ' 未识别到 CC1/CC2。'),
            suggestion: unknown ? '请核实原生网表、端口角色、控制器和实装状态，暂不改动端接。'
              : '核实受电端 CC1 与 CC2 分别通过独立 5.1kΩ Rd 接地，先排除共网、错值和已有控制器。',
            autoFixable: false, reviewStatus: unknown ? 'REVIEW_REQUIRED' : 'CONFIRMED',
          });
        }
      }
    }

    // Rule 2: ELEC-POWER-VOLTAGE-RANGE
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);
    // VBUS is a measurement input on INA current monitors, never the VS supply.
    const monitor = precisionKind(dsProfile) === 'monitor';
    if (!isPopulated(c)) continue;
    // Apply profile limits only to the rated supply pins, including on dual-rail parts.
    const supplyPin = supplyPinPattern(dsProfile);
    const inputs = dsProfile?.linearRegulator ? regulatorInputNets(instPins, supplyPin) : [];
    const corePin = dsProfile?.ratedSupplyPins?.length ? /^(?:GND|VSS|AGND|DGND|PGND)$/i :
      monitor ? /^(?:VS[+]?|VCC|VDD|GND|VSS)$/i : CORE_POWER_PIN_RE;
    const isCorePin = (name: string) => corePin.test(name) || supplyPin.test(name);
    if ('identityConflict' in c && typeof c.identityConflict === 'string') {
      unknownSupplySpecsSet.add(c.identityConflict);
      const possibleLdo = 'identityCandidates' in c && Array.isArray(c.identityCandidates) &&
        c.identityCandidates.some(partNumber => typeof partNumber === 'string' &&
          matchDatasheetProfile({ ...c, partNumber }, trustedProfiles)?.linearRegulator);
      if (possibleLdo) for (const ruleId of ['DS-LDO-DROPOUT-UNDERVOLT', 'DS-LDO-THERMAL-DISSIPATION']) {
        findings.push({ ruleId, category: 'electrical', severity: 'low', conclusion: 'UNKNOWN',
          title: '稳压器身份冲突，无法选择档案', evidence: c.identityConflict, designators: [label],
          componentIds: COMP_IDS(c), nets: c.pins.map(p => p.net).filter(Boolean), autoFixable: false,
          suggestion: '核实实例型号、供应商编号与库属性。' });
      }
      continue;
    }
    const parsedAttr = parseSupplySpec(c.supplyVoltage, 'component_attribute');
    const dsVc = hasValidVoltageConstraints(dsProfile) ? dsProfile?.voltageConstraints : undefined;
    if (c.supplyVoltage && parsedAttr.kind === 'unknown' && !dsVc) unknownSupplySpecsSet.add(`${label}:${c.supplyVoltage.trim()}`);

    const opRange = parsedAttr.kind === 'operatingRange' ? parsedAttr : dsVc?.operatingRange ? { kind: 'operatingRange' as const, ...dsVc.operatingRange } : null;
    const discRails = parsedAttr.kind === 'discreteRails' ? parsedAttr : dsVc?.discreteRails ? { kind: 'discreteRails' as const, ...dsVc.discreteRails } : null;
    const absMax = parsedAttr.kind === 'absoluteMaximum' ? parsedAttr : dsVc?.absoluteMaximum ? { kind: 'absoluteMaximum' as const, ...dsVc.absoluteMaximum } : null;
    if (absMax && absMax.min === undefined && !opRange && !discRails) {
      unknownMinVoltageSet.add(`${label}:${c.supplyVoltage?.trim() || `AbsMax ${absMax.max}V`}`);
    }

    const seenV = new Set<string>();
    const emitV = (key: string, severity: 'critical' | 'high', net: string, title: string, evidence: string, suggestion: string) => {
      if (seenV.has(key)) return;
      seenV.add(key);
      findings.push({ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', category: 'electrical', severity, title, designators: [label], componentIds: COMP_IDS(c), nets: [net], evidence, suggestion, autoFixable: false, reviewStatus: 'CONFIRMED' });
    };
    const coreNets = new Set(instPins.filter(p => /^(?:VCC|VDD)$/i.test(p.name.trim()) && p.net).map(p => p.net.trim()));
    const unknownSupplies = new Set<string>();
    if (inputs.length > 1) {
      findings.push({ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', severity: 'low', category: 'electrical', conclusion: 'UNKNOWN',
        title: '稳压器输入别名连接冲突', evidence: `${label} 的输入脚连接至 ${inputs.join('、')}，无法确定实际供电。`,
        designators: [label], componentIds: COMP_IDS(c), nets: inputs, autoFixable: false, suggestion: '核对输入脚及网表。' });
    }
    for (const p of c.pins) {
      if (!p.net || !supplyPin.test(p.name.trim())) continue;
      const netV = resolveVoltage(p.net);
      if (netV === null) {
        if (!GROUND_NET_RE.test(p.net.trim())) {
          if (isIcOrActive(c) || absMax || opRange || discRails) unknownSupplies.add(p.net.trim());
          ctx.onUnknownRail?.(p.net, c);
          const net = p.net.trim();
          if (/^(?:VCC|VDD)$/i.test(net) && isIcOrActive(c)) {
            if (/^\+?\d+(?:\.\d+)?\s*V(?:\s*(?:±|\+\/-)\s*\d+(?:\.\d+)?%)?$/i.test(c.supplyVoltage?.trim() ?? '') &&
                new Set(instPins.filter(pin => pin.net && supplyPin.test(pin.name.trim())).map(pin => pin.net)).size === 1) specified.add(net);
            const independentIo = IO_SUPPLY_PIN_RE.test(p.name.trim()) && coreNets.size > 0 && !coreNets.has(net);
            if (!independentIo && (opRange || discRails || absMax)) {
              const loads = genericLoads.get(net) ?? new Set<ProjectComponent>();
              loads.add(c);
              genericLoads.set(net, loads);
            }
          }
        }
        continue;
      }
      if (inputs.length > 1) continue;
      const io = IO_SUPPLY_PIN_RE.test(p.name.trim());
      const analog = /^(?:AVCC|AVDD|VDDA)$/i.test(p.name.trim());
      const independent = coreNets.size > 0 && !coreNets.has(p.net.trim());
      // Only apply a common rating where the matched profile actually covers
      // the separate domain (STM32 VDD/VDDA and C2000 VDDIO/VDDA).
      const sharedAnalog = /^(?:STM32(?:F1|F4|H7)-MCU|TMS320F280039C-MCU)$/.test(dsProfile?.profileId ?? '');
      const ratedIo = dsProfile?.compatibleIoRails?.length || dsProfile?.profileId === 'TMS320F280039C-MCU';
      if (independent && ((io && !ratedIo) || (analog && !sharedAnalog))) {
        const high = circuitContext?.resolveNetVoltageSpec(p.net)?.maxV ?? netV;
        if (high > (absMax?.max ?? opRange?.max ?? Infinity)) {
          findings.push({ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', category: 'electrical', severity: 'low', conclusion: 'UNKNOWN',
            title: '独立供电脚电压高于主供电规格，需核实独立域上限', designators: [label], componentIds: COMP_IDS(c), nets: [p.net],
            evidence: `${label}.${p.name} 接 ${p.net}，最高 ${high}V。未找到该独立供电域的额定范围。`,
            suggestion: '按独立供电脚对应的规格核对上限。', autoFixable: false });
        } else unknownSupplySpecsSet.add(`${label}.${p.name} (${p.net}) 独立供电域缺少电压规格`);
        continue;
      }
      if (absMax || opRange || discRails) ctx.evaluated?.add('ELEC-POWER-VOLTAGE-RANGE');
      const spec = circuitContext?.resolveNetVoltageSpec(p.net);
      const low = spec?.minV ?? netV, high = spec?.maxV ?? netV;
      const voltage = low === high ? `${netV}V` : `[${low}, ${high}] V`;
      if (absMax && (high > absMax.max || (absMax.min !== undefined && low < absMax.min))) {
        emitV(`${p.net}|absMax`, 'critical', p.net, '器件供电电压超过绝对最大额定值（Absolute Maximum 击穿烧毁风险）',
          `[${absMax.source}] 器件 ${label} 绝对最大耐压上限为 ${absMax.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${voltage})。`,
          `必须将供电电压降至推荐工作范围内（绝对最大上限 ${absMax.max}V 并非可长期工作的推荐范围）。`);
        continue;
      }
      if (opRange) {
        if (high > opRange.max) {
          emitV(`${p.net}|over`, 'critical', p.net, '器件供电电压超过推荐工作范围上限（过压风险）',
            `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${voltage})。`,
            `请改接至 ${opRange.min}V~${opRange.max}V 推荐范围内的电源轨，或在前端增加降压稳压器。`);
        } else if (low < opRange.min && !(io && dsProfile?.compatibleIoRails?.includes(low))) {
          emitV(`${p.net}|under`, 'high', p.net, '器件供电电压低于推荐工作范围下限（欠压异常风险）',
            `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${voltage})，低于最小工作电压 ${opRange.min}V。`,
            `请将供电改至 ${opRange.min}V~${opRange.max}V 范围内的电源轨，或更换宽压型号。`);
        }
      } else if (discRails && !discRails.values.some((r) => Math.max(Math.abs(low - r), Math.abs(high - r)) <= (discRails.toleranceByRail?.[r] ?? 1e-6))) {
        const railsStr = discRails.values.map((r) => `${r}V`);
        emitV(`${p.net}|discrete`, high > Math.max(...discRails.values) ? 'critical' : 'high', p.net, '器件供电电压不在离散允许档位内',
          `[${discRails.source}] 器件 ${label} 仅支持离散供电档位 ${railsStr.join(' / ')}，但其电源引脚 ${p.name} 接入了 ${p.net} (${voltage})。`,
          `请改接至规格书允许的离散电源档位（${railsStr.join(' 或 ')}），切勿取档位包络中间值。`);
      }
    }

    if (unknownSupplies.size) {
      const nets = [...unknownSupplies];
      const ids = ['ELEC-POWER-VOLTAGE-RANGE'];
      if (isIcOrActive(c)) ids.push('ELEC-CROSS-VOLTAGE-DOMAIN');
      for (const ruleId of ids) findings.push({
        ruleId, category: 'electrical', severity: 'low', conclusion: 'UNKNOWN',
        title: `${label} 的供电电压未知，无法核实${ruleId === ids[0] ? '供电范围' : '跨电压域兼容性'}`,
        evidence: `${label} 的供电引脚连接至 ${nets.join('、')}，缺少电压证据。`,
        suggestion: '明确上述电源轨的实际工作电压后复查。',
        designators: [label], componentIds: COMP_IDS(c), nets, autoFixable: false,
      });
    }

    // Build IC voltage domain map for Rule 3 & Rule 11c (aggregating multi-unit pins on the same uniqueId::designator)
    if (isIcOrActive(c)) {
      const opMax = parsedAttr.kind === 'operatingRange' ? parsedAttr.max : dsProfile?.voltageConstraints?.operatingRange?.max;
      const knownIoRails = new Set<number>();
      let hasUnknownIoPin = false;
      for (const p of instPins) {
        if (!p.net || !IO_SUPPLY_PIN_RE.test(p.name.trim())) continue;
        const v = resolveVoltage(p.net);
        if (v !== null) knownIoRails.add(v);
        else if (!GROUND_NET_RE.test(p.net.trim())) hasUnknownIoPin = true;
      }
      if (inputs.length <= 1 && !hasUnknownIoPin && !compDomainsByKey.has(instKey)) {
        const allRails = new Set<number>(), validRails = new Set<number>();
        for (const p of instPins) {
          if (!p.net || !supplyPin.test(p.name.trim())) continue;
          const v = resolveVoltage(p.net);
          if (v !== null) { allRails.add(v); if (opMax === undefined || v <= opMax + 0.05) validRails.add(v); }
        }
        const chosen = knownIoRails.size > 0 ? knownIoRails : validRails.size > 0 ? validRails : allRails;
        const supplies = instPins.flatMap(p => {
          if (!p.net || !(knownIoRails.size ? IO_SUPPLY_PIN_RE : supplyPin).test(p.name.trim())) return [];
          const v = resolveVoltage(p.net);
          return v !== null && chosen.has(v) ? [{ net: p.net.trim(), minimumV: circuitContext?.resolveNetVoltageSpec(p.net)?.minV ?? v }] : [];
        });
        if (dsProfile?.compatibleIoRails && chosen.size > 0) for (const ioV of dsProfile.compatibleIoRails) chosen.add(ioV);
        if (chosen.size > 0) {
          const entry: CompDomain = { comp: c, supplies, rails: Array.from(chosen).sort((a, b) => a - b), profile: dsProfile };
          compDomainsByKey.set(instKey, entry);
          if (des && !des.includes('?') && !ambiguousDesignators.has(des) && !compDomainsByDes.has(des)) compDomainsByDes.set(des, entry);
        }
      }

      // Rule 7: ELEC-IC-UNCONNECTED-POWER + EP Review
      const isUncertainComp =
        snapshot.netlistSource !== 'jlceda_netlist_v2' &&
        (snapshot.uncertainDesignators ?? []).some((d) => d.trim().toUpperCase() === c.designator.trim().toUpperCase());
      if (isUncertainComp) continue;
      if (c.pins.some((p) => isCorePin(p.name.trim()))) ctx.evaluated?.add('ELEC-IC-UNCONNECTED-POWER');
      const hasCorePwr = c.pins.some((p) => isCorePin(p.name.trim()) && Boolean(p.net) && !/^VBAT(_RTC)?$/i.test(p.name));
      if (c.pins.some((p) => EXPOSED_PAD_PIN_RE.test(p.name))) ctx.evaluated?.add('ELEC-EP-CONNECTION-REVIEW');
      const optionalPowerRe = dsProfile?.optionalPowerPinRegex ? new RegExp(dsProfile.optionalPowerPinRegex, 'i') : null;
      const hasAnyConnectedSupply =
        hasCorePwr ||
        c.pins.some((p) => Boolean(p.net) && /^(?:vbus\d*|vsys|vbat|bat|vout\d*)$/i.test(p.name.trim()));
      const floatingCore = c.pins.filter(
        (p) =>
          isCorePin(p.name.trim()) &&
          !p.net &&
          !(hasCorePwr && /^VBAT(_RTC)?$/i.test(p.name)) &&
          !(hasAnyConnectedSupply && optionalPowerRe?.test(p.name.trim())),
      );
      const floatingEp = c.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && !p.net);
      const mandatedEp = dsProfile?.epConnection === 'GND' ? floatingEp : [];
      const unknownEp = dsProfile?.epConnection === undefined ? floatingEp : [];
      const assigned: string[] = [];
      const confirmedFloating = [...floatingCore, ...mandatedEp].filter(p => {
        const net = assignedPadNet(snapshot, c, p.number);
        if (net) assigned.push(`${p.name}(#${p.number}) → ${net}`);
        return !net;
      });
      if (assigned.length) {
        findings.push({
          ruleId: 'ELEC-IC-UNCONNECTED-POWER', category: 'electrical', severity: 'medium', conclusion: 'RISK',
          title: '原理图电源脚缺网，PCB 焊盘已有网络', designators: [label], componentIds: COMP_IDS(c), nets: assigned,
          evidence: `${label} 原理图未读到连接，PCB 焊盘标为 ${assigned.join('、')}。`,
          suggestion: '核对隐式电源脚、符号与焊盘编号、网络电位和版本同步，再检查实际走线。',
          autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        });
      }
      if (confirmedFloating.length > 0) {
        findings.push({
          ruleId: 'ELEC-IC-UNCONNECTED-POWER', category: 'electrical', severity: 'critical',
          title: '芯片供电/接地或受控手册规定的散热焊盘悬空未连接', designators: [label], componentIds: COMP_IDS(c),
          nets: confirmedFloating.map((p) => `${label}.${p.name}(#${p.number})`),
          evidence: `器件 ${label} 的关键电源/地引脚 ${confirmedFloating.map((p) => `${p.name}(#${p.number})`).join(', ')} 尚未接入网络${mandatedEp.length > 0 && dsProfile?.epSectionRef ? `（依据 ${dsProfile.epSectionRef}）` : ''}。`,
          suggestion: '请按芯片规格书将 VCC/VDD、GND 及明确要求接地的散热焊盘连接至对应网络，并就近配置去耦电容。',
          autoFixable: false, reviewStatus: 'CONFIRMED',
        });
      }
      if (unknownEp.length > 0) {
        findings.push({
          ruleId: 'ELEC-EP-CONNECTION-REVIEW', category: 'electrical', severity: 'medium',
          title: '芯片底部散热焊盘 (EP/PAD) 悬空，需按封装规格书确认电位（严禁默认接地）', designators: [label], componentIds: COMP_IDS(c),
          nets: unknownEp.map((p) => `${label}.${p.name}(#${p.number})`),
          evidence: `器件 ${label}(${c.partNumber}) 的散热焊盘 ${unknownEp.map((p) => `${p.name}(#${p.number})`).join(', ')} 未连接，且当前受控资料库未收录该型号 EP 电位规定（部分负压/高压/运放/转换器芯片 EP 须接 VEE/VIN 或浮空）。`,
          suggestion: '请查阅该具体型号与封装后缀的原厂 Datasheet，确认 Exposed Pad 应接 GND、特定电源轨还是保持电气浮空，切勿盲目接地。',
          autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  }

  for (const [net, loads] of genericLoads) {
    if (specified.has(net) || circuitContext?.railConflicts.some(r => r.net === net)) continue;
    // Nominal labeling evidence only. Do not promote a filter or a catalog
    // description to a verified, tolerance-bounded source for voltage checks.
    const nominal = new Set<number>();
    for (const source of netToComponents.get(net) ?? []) {
      if (!isPopulated(source)) continue;
      if (source.pins.length === 2 && isInductorOrBead(source) &&
          /^(?:FB\d+)|bead|磁珠/i.test([source.designator, source.displayName, source.description].join(' '))) {
        const upstream = source.pins.find(pin => pin.net && pin.net.trim() !== net);
        const voltage = upstream && resolveVoltage(upstream.net);
        if (voltage && voltage > 0) nominal.add(voltage);
      }
      const desc = source.description ?? '';
      if (/\bOutput Type:\s*Fixed\b/i.test(desc) && source.pins.some(pin => pin.net.trim() === net && /^V?OUT$/i.test(pin.name.trim()))) {
        for (const match of desc.matchAll(/\bOutput Voltage:\s*(\d+(?:\.\d+)?)\s*V\b/gi)) {
          if (+match[1] > 0) nominal.add(+match[1]);
        }
      }
    }
    if (nominal.size === 1) continue;
    const designators = [...new Set([...loads].map(formatCompLabel))];
    findings.push({
      ruleId: 'PWR-GENERIC-RAIL-UNSPECIFIED', category: 'electrical', severity: 'medium', conclusion: 'RISK', authority: 'L2',
      title: `电源网仅标泛名 ${net}，无法确定供电电压`,
      designators, componentIds: [...new Set([...loads].map(c => c.uniqueId).filter(Boolean))], nets: [net],
      evidence: `${designators.join('、')} 有明确的供电限制，但仅凭 ${net} 无法区分是 3.3V 还是 5V。接错电压可能烧毁芯片。`,
      suggestion: '先核实上游电源和芯片允许的电压，再按实际值将电源网重命名为 +3V3、+5V 等，或填写电源轨标称电压。',
      autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
    });
  }

  // Rule 3: ELEC-CROSS-VOLTAGE-DOMAIN
  for (const net of snapshot.nets) {
    if (isPositivePowerRailNet(net.name) || resolveVoltage(net.name) !== null || GROUND_NET_RE.test(net.name.trim()) || NON_LOGIC_POWER_OR_REF_NET_RE.test(net.name.trim())) continue;
    const seenKeys = new Set<string>();
    const connected: Array<CompDomain & { pinNames: string[] }> = [];
    for (const pinRef of net.pins) {
      if (pinRef.pinName && NON_LOGIC_POWER_OR_REF_PIN_RE.test(pinRef.pinName.trim())) continue;
      if (!pinRef.uniqueId && (!pinRef.designator || pinRef.designator.includes('?'))) bumpSkipped('ELEC-CROSS-VOLTAGE-DOMAIN');
      const { domain, dedupeKey } = lookupDomain(pinRef.uniqueId, pinRef.designator);
      if (!domain || !dedupeKey || isPrecisionAnalogPin(domain.profile, pinRef.pinName ?? '')) continue;
      if (seenKeys.has(dedupeKey)) {
        const ex = connected.find((d) => compInstanceKey(d.comp.uniqueId, d.comp.designator) === dedupeKey || `des:${d.comp.designator}` === dedupeKey || d.comp === domain.comp);
        if (ex && pinRef.pinName && !ex.pinNames.includes(pinRef.pinName.trim())) ex.pinNames.push(pinRef.pinName.trim());
        continue;
      }
      seenKeys.add(dedupeKey);
      connected.push({ ...domain, pinNames: pinRef.pinName ? [pinRef.pinName.trim()] : [] });
    }
    if (connected.length < 2) continue;
    ctx.evaluated?.add('ELEC-CROSS-VOLTAGE-DOMAIN');

    const puRails = (netToComponents.get(net.name) ?? [])
      .filter((c) => isPopulatedResistor(c) && c.pins.length === 2)
      .flatMap((r) => r.pins.map((p) => (p.net && p.net !== net.name ? resolveVoltage(p.net) : null)))
      .filter((v): v is number => v !== null);

    if (I2C_NET_RE.test(net.name) && puRails.length > 0) {
      const puV = Math.max(...puRails);
      const allOk = connected.every((d) => {
        const maxOp = d.profile?.voltageConstraints?.operatingRange?.max ?? Math.max(...d.rails);
        return puV <= maxOp + 0.3 || (d.pinNames.length > 0 && d.pinNames.every((pn) =>
          d.profile?.digitalPinSpecs?.some((sp) => sp.fiveVoltTolerant && (sp.maxInputV ?? 5.5) >= puV && new RegExp(sp.pinNameRegex, 'i').test(pn))));
      });
      if (allOk) continue;
    }

    let maxMinGap = 0;
    let worstPair: [typeof connected[number], typeof connected[number]] | null = null;
    for (let i = 0; i < connected.length; i++) {
      for (let j = i + 1; j < connected.length; j++) {
        let minDiff = Infinity;
        for (const ra of connected[i].rails) for (const rb of connected[j].rails) { const d = Math.abs(ra - rb); if (d < minDiff) minDiff = d; }
        if (minDiff >= 1.2 && minDiff > maxMinGap) { maxMinGap = minDiff; worstPair = [connected[i], connected[j]]; }
      }
    }
    if (worstPair) {
      const [a, b] = worstPair;
      const lower = Math.max(...a.rails) <= Math.max(...b.rails) ? a : b;
      const higher = lower === a ? b : a;
      if (
        puRails.length > 0 &&
        OPEN_COLLECTOR_COMP_RE.test(`${higher.comp.partNumber} ${higher.comp.displayName}`) &&
        higher.pinNames.length > 0 &&
        higher.pinNames.every((pn) => /^out/i.test(pn))
      ) {
        const puV = Math.max(...puRails);
        const lowerMaxOp = lower.profile?.voltageConstraints?.operatingRange?.max ?? Math.max(...lower.rails);
        const lowerOk =
          puV <= lowerMaxOp + 0.3 ||
          (lower.pinNames.length > 0 &&
            lower.pinNames.every((pn) =>
              lower.profile?.digitalPinSpecs?.some((sp) => sp.fiveVoltTolerant && (sp.maxInputV ?? 5.5) >= puV && new RegExp(sp.pinNameRegex, 'i').test(pn)),
            ));
        if (lowerOk) continue;
      }
      const higherMaxV = Math.max(...higher.rails);
      const ftSpecs = lower.pinNames
        .map((pn) => lower.profile?.digitalPinSpecs?.find((sp) => sp.fiveVoltTolerant && (sp.maxInputV ?? 5.5) >= higherMaxV && new RegExp(sp.pinNameRegex, 'i').test(pn)))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      // A UART bridge supply does not establish TX VOH or receiver limits.
      const uncertainUart = higherMaxV <= 5.5 && /^(?:UART|USART)\d*[_-]?(?:RX|TX)D?$/i.test(net.name) &&
        higher.pinNames.some(p => /^(?:RXD|TXD)$/i.test(p)) &&
        !lower.profile?.digitalPinSpecs?.some(sp => sp.maxInputV != null &&
          lower.pinNames.some(p => new RegExp(sp.pinNameRegex, 'i').test(p)));
      const allFt = lower.pinNames.length > 0 && ftSpecs.length === lower.pinNames.length;
      const review = allFt || uncertainUart;
      findings.push({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN', category: 'electrical',
        severity: allFt ? 'low' : uncertainUart ? 'high' : 'critical', conclusion: review ? 'RISK' : 'FAIL', authority: review ? 'L2' : 'L1',
        title: allFt
          ? `跨电压域直连（已识别 ${formatCompLabel(lower.comp)} ${lower.pinNames.join('/')} 为 5V-Tolerant FT 引脚，请核对上电时序）`
          : '不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）',
        designators: [formatCompLabel(a.comp), formatCompLabel(b.comp)],
        componentIds: [a.comp.uniqueId, b.comp.uniqueId].filter(Boolean),
        nets: [net.name],
        evidence: allFt
          ? `[${ftSpecs[0].sectionRef || lower.profile?.profileId || 'Datasheet'}] 信号网络 ${net.name} 连接 ${formatCompLabel(lower.comp)}(${lower.rails.map((v) => `${v}V`).join('/')}) 的 5V-Tolerant 引脚 ${lower.pinNames.join(', ')} 与 ${formatCompLabel(higher.comp)}(${higher.rails.map((v) => `${v}V`).join('/')})；稳态耐压允许至 ${ftSpecs[0].maxInputV ?? 5.5}V，但仍需确认掉电状态与 VIH 电平。`
          : `信号网络 ${net.name} 同时直连了 ${formatCompLabel(a.comp)}(${a.rails.map((v) => `${v}V`).join('/')}) 与 ${formatCompLabel(b.comp)}(${b.rails.map((v) => `${v}V`).join('/')})，供电域无交集且最小压差达 ${maxMinGap.toFixed(1)}V。`,
        suggestion: uncertainUart
          ? '核对串口方向、发送端 VOH、接收端 VIH 和绝对最大输入电压，供电压差本身不足以证明损坏。'
          : allFt
          ? '若确认两路电源同时上电且高电平满足接收端 VIH，可保留直连或通过 policy waiver 豁免；若存在单侧掉电风险请加隔离/电平转换。'
          : '请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。',
        autoFixable: false, reviewStatus: review ? 'REVIEW_REQUIRED' : 'CONFIRMED',
      });
    }
  }

  // Rule 4: DERATE-CAP-VOLTAGE + Polarity + Unknown potential
  for (const c of snapshot.components) {
    if (!isPopulated(c) || !isCapacitor(c)) continue;
    const label = formatCompLabel(c);
    if (isPolarizedCapacitor(c) && c.pins.length >= 2) {
      const posPin = c.pins.find((p) => p.name === '+' || /^(a|anode|pos|1)$/i.test(p.name));
      const negPin = c.pins.find((p) => p !== posPin && (p.name === '-' || /^(c|cathode|neg|2)$/i.test(p.name)));
      if (posPin?.net && negPin?.net) {
        const vPos = resolvePotential(posPin.net), vNeg = resolvePotential(negPin.net);
        if (vPos !== null && vNeg !== null) ctx.evaluated?.add('ELEC-CAP-POLARITY-REVERSED');
        if (vPos !== null && vNeg !== null && vPos < vNeg) {
          findings.push({
            ruleId: 'ELEC-CAP-POLARITY-REVERSED', category: 'electrical', severity: 'critical',
            title: '极性电容正负极反接（反向偏置击穿/起火风险）', designators: [label], componentIds: COMP_IDS(c), nets: [posPin.net, negPin.net],
            evidence: `极性电容 ${label} 正极接入 ${posPin.net}(${vPos}V)，负极接入 ${negPin.net}(${vNeg}V)，承受反向电压 ${(vNeg - vPos).toFixed(1)}V。`,
            suggestion: '立即调换极性电容正负极连接，或改用无极性 MLCC 陶瓷电容。', autoFixable: false, reviewStatus: 'CONFIRMED',
          });
        }
      }
    }
    const ratedV = extractCapacitorRatedVoltage(c);
    if (ratedV === null) { unknownCapRatedSet.add(label); continue; }
    const known: Array<{ net: string; v: number }> = [], unknownNets: string[] = [];
    for (const p of c.pins) {
      if (!p.net) continue;
      const pot = resolvePotential(p.net);
      if (pot !== null) known.push({ net: p.net, v: pot });
      else unknownNets.push(p.net);
    }
    if (unknownNets.some(railCandidate)) {
      for (const net of unknownNets.filter(railCandidate)) ctx.onUnknownRail?.(net, c);
      findings.push({
        ruleId: 'DERATE-CAP-VOLTAGE', category: 'derating', severity: 'low', conclusion: 'UNKNOWN',
        title: `${label} 的电源轨电压未知，无法核实电容耐压降额`,
        evidence: `电容 ${label}（耐压 ${ratedV}V）缺少 ${unknownNets.join('、')} 的电势，无法计算两端压差。`,
        suggestion: '明确电源电压后核对两端最大压差及电容耐压。',
        designators: [label], componentIds: COMP_IDS(c), nets: c.pins.map(p => p.net).filter(Boolean),
        autoFixable: false,
      });
      continue;
    }
    if (known.length >= 2) {
      ctx.evaluated?.add('DERATE-CAP-VOLTAGE');
      let bestA = known[0], bestB = known[1], maxDiff = 0;
      for (let i = 0; i < known.length; i++) {
        for (let j = i + 1; j < known.length; j++) {
          const a = known[i], b = known[j];
          const va = circuitContext?.dividerPotentials?.get(a.net) ?? circuitContext?.resolveNetVoltageSpec(a.net);
          const vb = circuitContext?.dividerPotentials?.get(b.net) ?? circuitContext?.resolveNetVoltageSpec(b.net);
          const diff = Math.max(Math.abs((va?.maxV ?? a.v) - (vb?.minV ?? b.v)),
            Math.abs((vb?.maxV ?? b.v) - (va?.minV ?? a.v)));
          if (diff >= maxDiff) { maxDiff = diff; bestA = known[i]; bestB = known[j]; }
        }
      }
      const appliedV = Math.ceil(maxDiff * 1000 - 1e-9) / 1000;
      const citedNets = Array.from(new Set([bestA.net, bestB.net]));
      if (appliedV > 0 && ratedV < appliedV * capDeratingFactor) {
        const over = ratedV < appliedV;
        findings.push({
          ruleId: 'DERATE-CAP-VOLTAGE', category: 'derating',
          severity: ratedV <= appliedV ? 'critical' : ratedV < appliedV * 1.25 ? 'high' : 'low',
          authority: over ? 'L0' : ratedV === appliedV ? 'L2' : 'L3',
          conclusion: over ? 'FAIL' : 'RISK',
          title: over ? '电容额定耐压低于工作电压（过压击穿风险）' : '电容耐压降额裕量不足（DC-Bias 容值衰减工程建议）',
          designators: [label], componentIds: COMP_IDS(c), nets: citedNets,
          evidence: over
            ? `电容 ${label} 标称耐压 ${ratedV}V 低于两端估计最大稳态压差 ${appliedV}V（${citedNets.join(' ↔ ')}），存在明确过压击穿风险。`
            : `电容 ${label} 标称耐压 ${ratedV}V，两端估计最大稳态压差 ${appliedV}V（${citedNets.join(' ↔ ')}），虽未超出额定耐压但低于 ${capDeratingFactor}x 工程降额建议（建议 >= ${(appliedV * capDeratingFactor).toFixed(1)}V，注意 MLCC 直流偏置下的有效容值衰减）。`,
          suggestion: `建议结合纹波与瞬态尖峰更换为耐压 >= ${Math.ceil(appliedV * Math.max(2, capDeratingFactor))}V 的 X5R/X7R 电容。`,
          autoFixable: false, reviewStatus: over ? 'CONFIRMED' : 'REVIEW_REQUIRED',
        });
      }
    } else if (known.length === 1 && unknownNets.length > 0) {
      const k = known[0];
      if (k.v > 0 && unknownNets.every((u) => BOUNDED_TO_RAIL_UNKNOWN_NET_RE.test(u.trim())) && ratedV >= k.v * capDeratingFactor) continue;
      if (Math.abs(k.v) > 0) {
        findings.push({
          ruleId: 'DERATE-CAP-UNKNOWN-POTENTIAL', category: 'derating', severity: 'medium',
          title: '电容一端电势未知，无法自动判定压差降额（需人工复核）', designators: [label], componentIds: COMP_IDS(c), nets: [k.net, ...unknownNets],
          evidence: `电容 ${label}（耐压 ${ratedV}V）一端接 ${k.net}(${k.v}V)，另一端接未知电位网络 ${unknownNets.join(', ')}（如自举/开关/偏置节点），不能默认对地计算压差。`,
          suggestion: `请结合拓扑人工复核该电容两端最大稳态与瞬态压差是否满足 >=${capDeratingFactor}x 降额。`,
          autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  }

  if (!hasNetlist) return;

  // Rules 11, 11b, 11c, 13, 14, 15
  const usbNetRoles = new Map<string, { dps: string[]; dms: string[] }>();
  const decoupledRails = new Set<string>();
  let totalCapsOnBoard = 0;

  for (const c of snapshot.components) {
    const label = formatCompLabel(c);
    if (isCapacitor(c) && isPopulated(c)) {
      totalCapsOnBoard += 1;
      const nets = c.pins.map((p) => p.net?.trim()).filter((n): n is string => Boolean(n));
      if (nets.some((n) => GROUND_NET_RE.test(n))) for (const n of nets) if (!GROUND_NET_RE.test(n)) decoupledRails.add(n);
    }

    // Rule 11 & 11b & 15 on active ICs
    if (isPopulated(c) && isIcOrActive(c)) {
      if (!/[-_](?:3\.?3|5\.?0|12)\b|AP6320[35]/i.test(c.partNumber)) {
        const dsProfile = matchDatasheetProfile(c, trustedProfiles);
        const fbPin = dsProfile?.fbVrefV && dsProfile.fbVrefV > 0 ? c.pins.find((p) => p.net && /^(fb|vfb|feedback)$/i.test(p.name.trim())) : undefined;
        if (!hasNonGroundReference(c) && fbPin?.net && dsProfile?.fbVrefV) {
          const peers = netToComponents.get(fbPin.net) ?? [];
          if (!peers.some((o) => o !== c && isPopulated(o) && isIcOrActive(o))) {
            const topRes: Array<{ comp: ProjectComponent; ohms: number; net: string; vTarget: number }> = [];
            const botRes: Array<{ comp: ProjectComponent; ohms: number }> = [];
            let hasOther = false;
            for (const r of peers) {
              if (!isPopulatedResistor(r) || r.pins.length !== 2) continue;
              const otherNet = r.pins.find((p) => p.net !== fbPin.net)?.net?.trim() || '';
              const ohms = parseResistanceOhms(r);
              if (!otherNet || ohms === null || ohms <= 0) { hasOther = true; continue; }
              if (GROUND_NET_RE.test(otherNet)) botRes.push({ comp: r, ohms });
              else {
                // The independent target survives even if propagation of the conflicting output is blocked.
                const vt = policy?.operatingConditions?.railVoltages?.[otherNet]?.nom ?? parseVoltageFromNetName(otherNet);
                if (vt !== null && vt > 0) topRes.push({ comp: r, ohms, net: otherNet, vTarget: vt });
                else hasOther = true;
              }
            }
            if (!hasOther && topRes.length === 1 && botRes.length === 1) {
              const top = topRes[0], bot = botRes[0];
              const vrefTol = dsProfile.fbVrefTolPct ?? 0.02;
              const rTopTol = parseResistorTolerancePct(top.comp) ?? 0.01;
              const rBotTol = parseResistorTolerancePct(bot.comp) ?? 0.01;
              const vCalc = dsProfile.fbVrefV * (1 + top.ohms / bot.ohms);
              const vMin = dsProfile.fbVrefV * (1 - vrefTol) * (1 + (top.ohms * (1 - rTopTol)) / (bot.ohms * (1 + rBotTol)));
              const vMax = dsProfile.fbVrefV * (1 + vrefTol) * (1 + (top.ohms * (1 + rTopTol)) / (bot.ohms * (1 - rBotTol)));
              ctx.evaluated?.add('ELEC-BUCK-FB-VOUT-MISMATCH');
              const absErr = Math.abs(vCalc - top.vTarget);
              if (absErr / top.vTarget > 0.15 && absErr >= 0.35) {
                const vSwap = dsProfile.fbVrefV * (1 + bot.ohms / top.ohms);
                const swapped = Math.abs(vSwap - top.vTarget) / top.vTarget <= 0.12;
                const tLbl = formatCompLabel(top.comp), bLbl = formatCompLabel(bot.comp);
                findings.push({
                  ruleId: 'ELEC-BUCK-FB-VOUT-MISMATCH', category: 'electrical', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
                  factSources: ['eda_direct', 'manufacturer_verified', 'deterministic_formula'],
                  title: swapped
                    ? `DC-DC 反馈分压电阻疑似上下接反（理论输出 ${vCalc.toFixed(2)}V ≠ 目标 ${top.vTarget}V）`
                    : `DC-DC 反馈分压输出电压与目标电源轨不符（${vCalc.toFixed(2)}V ≠ ${top.vTarget}V）`,
                  designators: [label, tLbl, bLbl], componentIds: [c.uniqueId, top.comp.uniqueId, bot.comp.uniqueId].filter(Boolean),
                  nets: [fbPin.net, top.net],
                  evidence: `[${dsProfile.profileId} Vref=${dsProfile.fbVrefV}V ±${(vrefTol * 100).toFixed(1)}%] 反馈网络 ${fbPin.net} 上臂电阻 ${tLbl}(${top.ohms}Ω ±${(rTopTol * 100).toFixed(1)}%→${top.net}) 与下臂电阻 ${bLbl}(${bot.ohms}Ω ±${(rBotTol * 100).toFixed(1)}%→GND) 按 Vout=Vref*(1+R1/R2) 算得标称输出 ${vCalc.toFixed(2)}V（最坏容差包络 ${vMin.toFixed(2)}V~${vMax.toFixed(2)}V），与目标网络 ${top.net}(${top.vTarget}V) 相差 ${absErr.toFixed(2)}V${swapped ? `；若对调上下电阻则算得 ${vSwap.toFixed(2)}V（高度匹配目标电压）。` : '。'}`,
                  suggestion: swapped
                    ? `请立即对调上臂电阻 ${tLbl} 与下臂电阻 ${bLbl} 的阻值，防止上电过压烧毁后级芯片。`
                    : `请核查 ${label} 的 Vref=${dsProfile.fbVrefV}V 分压公式并调整 ${tLbl} / ${bLbl} 阻值。`,
                  structuredEvidence: {
                    target: `${label} FB divider (${tLbl} / ${bLbl})`,
                    actualValue: `${vCalc.toFixed(2)}V nominal (worst-case ${vMin.toFixed(2)}V..${vMax.toFixed(2)}V)`,
                    allowedValue: `${top.vTarget}V (±15% target rail ${top.net})`,
                    basis: `${dsProfile.profileId} Vout = Vref*(1 + R1/R2), Vref=${dsProfile.fbVrefV}V ±${(vrefTol * 100).toFixed(1)}%`,
                    applicability: 'Adjustable DC-DC converter with 2-resistor FB divider',
                    impact: 'Output rail voltage deviates severely from downstream design target',
                    remediation: swapped ? `Swap ${tLbl} and ${bLbl} values` : `Recalculate R1/R2 for Vref=${dsProfile.fbVrefV}V`,
                  },
                  autoFixable: false, reviewStatus: 'CONFIRMED',
                });
              }
            }
          }
        }
      }

      // Rule 11b: ELEC-DCDC-INDUCTOR-MISSING
      if (c.pins.some((p) => Boolean(p.net) && /^(vin|in|vbus|vbat|vcc|vdd|boot|bst|btst)$/i.test(p.name.trim()))) {
        const swNets = Array.from(new Set(c.pins.filter((p) => Boolean(p.net) && /^(sw|ph|lx|phase|sw\d+)$/i.test(p.name.trim())).map((p) => p.net.trim())));
        for (const swNet of swNets) {
          const peers = netToComponents.get(swNet) ?? [];
          ctx.evaluated?.add('ELEC-DCDC-INDUCTOR-MISSING');
          if (peers.some((o) => o !== c && isInductorOrBead(o) && o.addIntoBom !== false)) continue;
          const swIsDc = GROUND_NET_RE.test(swNet) || isPositivePowerRailNet(swNet) || resolveVoltage(swNet) !== null;
          const hasOtherIc = peers.some((o) => o !== c && isIcOrActive(o));
          const hasGndCap = peers.some((o) => o !== c && isCapacitor(o) && o.addIntoBom !== false && o.pins.some((p) => p.net && p.net.trim() !== swNet && GROUND_NET_RE.test(p.net.trim())));
          if (swIsDc || hasOtherIc || hasGndCap) {
            findings.push({
              ruleId: 'ELEC-DCDC-INDUCTOR-MISSING', category: 'electrical', severity: 'critical', authority: 'L0', conclusion: 'FAIL', factSources: ['eda_direct'],
              title: `开关稳压器开关节点 ${swNet} 未经功率电感直连电源轨/负载/对地电容`, designators: [label], componentIds: COMP_IDS(c), nets: [swNet],
              evidence: `开关电源芯片 ${label}(${c.partNumber}) 的开关引脚接入网络 ${swNet}，该节点未连接功率电感却直接连接了${swIsDc ? '直流电源轨或地' : hasOtherIc ? '其他主动芯片' : '对地电容'}，Buck/Boost 无法储能限流，上电将导致开关管过流击穿。`,
              suggestion: `请在 ${label} 的开关节点 ${swNet} 与输出/负载端之间按规格书选型串联功率电感（核对电感值与饱和电流 Isat）。`,
              structuredEvidence: {
                target: `${label} (${c.partNumber}) SW node ${swNet}`, actualValue: '0 inductors on SW/PH/LX net; directly tied to rail/GND/IC/GND-cap',
                allowedValue: '>= 1 power inductor isolating SW/PH/LX from DC output rail/GND', basis: 'Buck/Boost switching converter topology',
                applicability: 'Switching DC-DC IC with SW/PH/LX wired directly to rail, GND, active IC, or GND cap',
                impact: 'Converter cannot regulate and risks immediate switch overcurrent damage',
                remediation: `Insert a properly rated power inductor between ${label}.SW and the output rail`,
              },
              autoFixable: false, reviewStatus: 'CONFIRMED',
            });
          }
        }
      }

      // Rule 15: PROTO-CAN-RS485-TERMINATION
      if (c.addIntoBom !== false && CAN_RS485_XCVR_RE.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`)) {
        const posPin = c.pins.find((p) => p.net && /^(canh|can_h|a|d\+|tx\+)$/i.test(p.name.trim()));
        const negPin = c.pins.find((p) => p !== posPin && p.net && /^(canl|can_l|b|d-|tx-)$/i.test(p.name.trim()));
        if (posPin?.net && negPin?.net && posPin.net !== negPin.net) {
          const netPairs: Array<[string, string]> = [[posPin.net, negPin.net]];
          for (const peer of netToComponents.get(posPin.net) ?? []) {
            if (!isInductorOrBead(peer) || peer.pins.length !== 4 || peer.addIntoBom === false) continue;
            if (!peer.pins.some((p) => p.net?.trim() === negPin.net)) continue;
            const otherNets = Array.from(new Set(peer.pins.map((p) => p.net?.trim()).filter((n): n is string => Boolean(n) && n !== posPin.net && n !== negPin.net)));
            if (otherNets.length === 2) netPairs.push([otherNets[0], otherNets[1]]);
          }

          const busType = /can/i.test(`${posPin.name} ${negPin.name}`) ? 'CAN' : 'RS-485';
          const finding = checkTermination(c, busType, netPairs, netToComponents, resolveVoltage);
          if (finding) findings.push(finding);
          else ctx.onTerminationPass?.();
        }
      }
    }

    // Rule 11c Path A: Diode higher->lower rail backfeed
    if (isTwoPinDiode(c) && isPopulated(c) && tvsDirection(c) === 'other') {
      const aPin = c.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim()));
      const kPin = c.pins.find((p) => p !== aPin && /^(k|c|cathode|-)$/i.test(p.name.trim()));
      if (aPin?.net && kPin?.net && aPin.net !== kPin.net) {
        const vA = resolveVoltage(aPin.net), vK = resolveVoltage(kPin.net);
        if (vA !== null && vK !== null && vA > 0 && vK > 0 && vA - vK >= 1.0) {
          findings.push({
            ruleId: 'ELEC-BACKFEED-PATH', category: 'electrical', severity: 'high', authority: 'L1', conclusion: 'FAIL', factSources: ['eda_direct', 'deterministic_formula'],
            title: `二极管跨电源轨正向倒灌（${aPin.net} ${vA}V → ${kPin.net} ${vK}V）`, designators: [label], componentIds: COMP_IDS(c), nets: [aPin.net, kPin.net],
            evidence: `二极管 ${label}(${c.partNumber}) 阳极接较高电源轨 ${aPin.net}(${vA}V)、阴极接较低电源轨 ${kPin.net}(${vK}V)，压差 ${(vA - vK).toFixed(2)}V 足以使二极管持续正向导通，将低压电源轨抬升并倒灌烧毁后级器件。`,
            suggestion: `请核查二极管极性或 OR-ing 电路设计：确保高电压轨不会经正向二极管直接倒灌至低电压轨 ${kPin.net}。`,
            structuredEvidence: {
              target: `${label} (${c.partNumber})`, actualValue: `Anode=${vA}V (${aPin.net}) -> Cathode=${vK}V (${kPin.net})`,
              allowedValue: 'Va <= Vk + Vf (no forward conduction into lower voltage rail)', basis: 'PN/Schottky forward conduction across distinct positive rails',
              applicability: '2-pin unidirectional BOM diode bridging two positive rails', impact: 'Higher rail clamps and overvolts lower voltage rail',
              remediation: 'Reverse diode orientation or isolate power domains',
            },
            autoFixable: false, reviewStatus: 'CONFIRMED',
          });
        }
      }
    }

    // Rule 11c Path B: Pull-up resistor to higher rail on non-tolerant IC pin
    if (isPopulatedResistor(c) && c.pins.length === 2) {
      const ohms = parseResistanceOhms(c);
      const n0 = c.pins[0].net?.trim(), n1 = c.pins[1].net?.trim();
      if (ohms !== null && ohms > 1.0 && ohms <= 100_000 && n0 && n1 && n0 !== n1) {
        const v0 = circuitContext?.resolveNetVoltageSpec(n0)?.maxV ?? resolveVoltage(n0);
        const v1 = circuitContext?.resolveNetVoltageSpec(n1)?.maxV ?? resolveVoltage(n1);
        const [railNet, railV, sigNet] =
          v0 !== null && v0 > 0 && v1 === null && !GROUND_NET_RE.test(n1) ? [n0, v0, n1]
          : v1 !== null && v1 > 0 && v0 === null && !GROUND_NET_RE.test(n0) ? [n1, v1, n0]
          : [null, 0, null];
        if (railNet && sigNet && !NON_LOGIC_POWER_OR_REF_NET_RE.test(sigNet)) {
          const peers = netToComponents.get(sigNet) ?? [];
          // Screen the unloaded steady-state voltage only for an unambiguous two-leg divider.
          const branches = peers.filter(r => r !== c && isPopulatedResistor(r));
          const low = branches.length === 1 ? branches[0] : undefined;
          const lowerOhms = low?.pins.length === 2 && low.pins.some(p => GROUND_NET_RE.test(p.net.trim()))
            ? parseResistanceOhms(low) : null;
          const lowMax = low && lowerOhms && lowerOhms > 0 ? lowerOhms * (1 + (parseResistorTolerancePct(low) ?? 0)) : 0;
          const highMin = ohms * (1 - (parseResistorTolerancePct(c) ?? 0));
          const signalV = lowMax > 0 ? railV * lowMax / (highMin + lowMax) : railV;
          for (const ic of peers) {
            if (ic === c || !isPopulated(ic) || !isIcOrActive(ic)) continue;
            const domain = lookupDomain(ic.uniqueId, ic.designator).domain;
            if (!domain || domain.rails.length === 0) continue;
            const icPins = ic.pins.filter((p) => p.net?.trim() === sigNet && !NON_LOGIC_POWER_OR_REF_PIN_RE.test(p.name.trim()) && !isPrecisionAnalogPin(domain.profile, p.name));
            if (!icPins.length || !domain.supplies.length) continue;
            ctx.evaluated?.add('ELEC-BACKFEED-PATH');
            // A rail cannot be at opposite corners of its own tolerance simultaneously.
            const minima = domain.supplies.filter(s => s.net !== railNet).map(s => s.minimumV);
            if (!minima.length) continue;
            const icMinRail = Math.min(...minima);
            if (signalV <= icMinRail + 0.6) continue;
            const allTol = icPins.every((p) => {
              const pn = p.name.trim();
              return BACKFEED_EXEMPT_PIN_RE.test(pn) || Boolean(domain.profile?.digitalPinSpecs?.some((sp) => (sp.fiveVoltTolerant || sp.offStateTolerant) && (sp.maxInputV ?? 5.5) >= signalV && new RegExp(sp.pinNameRegex, 'i').test(pn)));
            });
            if (allTol) continue;
            const icLbl = formatCompLabel(ic), pinList = icPins.map((p) => p.name).join('/');
            const bias = Number(signalV.toPrecision(5));
            const divider = low && lowMax > 0 ? formatCompLabel(low) : undefined;
            findings.push({
              ruleId: 'ELEC-BACKFEED-PATH', category: 'electrical', severity: 'high', authority: 'L2', conclusion: 'RISK', factSources: ['eda_direct', 'conditional_inference'],
              title: divider ? `分压节点 ${sigNet} 估算 ${bias}V，高于 ${icLbl} 供电 ${icMinRail}V，需核实倒灌风险`
                : `上拉电阻跨压域倒灌风险（${label} 将 ${icLbl}.${pinList} 上拉至 ${railNet}=${railV}V > 供电 ${icMinRail}V）`,
              designators: [label, icLbl], componentIds: [c.uniqueId, ic.uniqueId].filter(Boolean), nets: [sigNet, railNet],
              evidence: divider ? `${railNet}（${railV}V）经 ${label} 与 ${divider} 分压，按高阻输入估算 ${sigNet} 可达 ${bias}V，需核实 ${icLbl}.${pinList} 的输入容限。`
                : `上拉电阻 ${label}(${c.value || `${ohms}Ω`}) 将信号网络 ${sigNet} 上拉至 ${railNet}(${railV}V)，但所连芯片 ${icLbl}（供电域 ${icMinRail}V）的引脚 ${pinList} 未被证实支持 ${railV}V 耐压，若存在对电源的钳位通路，可能倒灌至 ${icMinRail}V 电源轨。`,
              suggestion: `先核实该引脚的工作及断电容限和注入电流。必要时将上拉电阻 ${label} 改接至 ${icLbl} 同域电源轨（≤${icMinRail}V），或增加电平转换/隔离器件。`,
              structuredEvidence: {
                target: `${label} -> ${sigNet} -> ${icLbl}.${pinList}`, actualValue: divider ? `${label}/${divider} divider: ${bias}V > IC supply ${icMinRail}V` : `Pull-up rail ${railNet}=${railV}V > IC supply ${icMinRail}V`,
                allowedValue: `<= ${icMinRail}V (or verified tolerant pin)`, basis: 'Conditional screen for possible input clamps. A 0.6 V gap is not a device rating.',
                applicability: 'Pull-up resistor (<=100kΩ) tying signal net to higher rail than connected IC supply',
                impact: 'Back-feeding through IC ESD diode can latch up or damage the lower-voltage rail',
                remediation: `Re-terminate ${label} to ${icLbl}'s ${icMinRail}V supply rail or add level shifting`,
              },
              autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
            });
          }
        }
      }
    }

    // Check every physical contact. A6/B6 and A7/B7 are distinct even
    // when their logical names or nets coincide on a reversible connector.
    if (!ESD_ARRAY_RE.test(c.partNumber + ' ' + c.displayName)) {
      const port = isUsbCPort(c);
      const roles = new Set<string>();
      for (const pin of c.pins) {
        const name = pin.name.trim(), number = pin.number.trim().toUpperCase(), net = pin.net.trim();
        const physical = port && /^[AB][67]$/.test(number) ? (number.endsWith('6') ? 'DP' : 'DM') : undefined;
        const named = USB_DP_PIN_RE.test(name) ? 'DP' :
          USB_DM_PIN_RE.test(name) || (port && /^DN[12]?$/i.test(name)) ? 'DM' : undefined;
        const role = named ?? physical;
        if (!role || (!net && pin.noConnect)) continue;
        const endpoint = label + '.' + (name || role) + '(' + number + ')';
        const contradictory = physical && named !== physical && name && name.toUpperCase() !== number;
        if (usbPinUncertain(snapshot, c, pin) || !isPopulated(c) || contradictory) {
          findings.push({
            ruleId: 'PROTO-USB-DP-DM-ERROR', category: 'protocol', severity: 'low', conclusion: 'UNKNOWN',
            title: 'USB 数据脚映射或装配状态待确认', designators: [label], componentIds: COMP_IDS(c), nets: net ? [net] : [],
            evidence: endpoint + ' → ' + net + ' 的脚号、极性或实装信息不确定。', suggestion: '请核查物理脚号和原生网表。',
            autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          });
          continue;
        }
        if (!net) continue;
        roles.add(role);
        if (GROUND_NET_RE.test(net) || isPositivePowerRailNet(net) || resolveVoltage(net) !== null) {
          findings.push({
            ruleId: 'PROTO-USB-DP-DM-ERROR', category: 'protocol', severity: 'critical',
            title: 'USB 数据引脚 ' + endpoint + ' 误接电源或地（' + net + '）',
            designators: [label], componentIds: COMP_IDS(c), nets: [net],
            evidence: endpoint + ' 直接连接到了 ' + net + '，可能导致 USB 短路或枚举失败。',
            suggestion: '请核查该端点的 D+/D- 网络。', autoFixable: false, reviewStatus: 'CONFIRMED',
          });
          continue;
        }
        let entry = usbNetRoles.get(net);
        if (!entry) usbNetRoles.set(net, (entry = { dps: [], dms: [] }));
        (role === 'DP' ? entry.dps : entry.dms).push(endpoint);
      }
      if (roles.size === 2) ctx.evaluated?.add('PROTO-USB-DP-DM-ERROR');
    }
  }

  for (const [netName, roles] of [...usbNetRoles].sort(([a], [b]) => a.localeCompare(b))) {
    if (roles.dps.length > 0 && roles.dms.length > 0) {
      roles.dps.sort();
      roles.dms.sort();
      findings.push({
        ruleId: 'PROTO-USB-DP-DM-ERROR', category: 'protocol', severity: 'critical',
        title: `USB D+ 与 D- 极性反接（网络 ${netName}）`,
        designators: Array.from(new Set([...roles.dps, ...roles.dms].map((r) => r.split('.')[0]))), nets: [netName],
        evidence: `网络 ${netName} 同时连接了 D+ 引脚（${roles.dps.join(', ')}）与 D- 引脚（${roles.dms.join(', ')}），USB 差分极性交叉接反。`,
        suggestion: 'USB D+ 必须接 D+、D- 必须接 D-，请立即核查并改正交叉连接。', autoFixable: false, reviewStatus: 'CONFIRMED',
      });
    }
  }

  // Prefer the specific divider diagnosis when it explains the conflict.
  for (const conflict of circuitContext?.railConflicts ?? []) {
    if (findings.some(f => f.ruleId === 'ELEC-BUCK-FB-VOUT-MISMATCH' && f.nets.includes(conflict.net))) continue;
    findings.push({
      ruleId: 'ELEC-POWER-VOLTAGE-RANGE', category: 'electrical', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
      title: `电源轨电压来源冲突（${conflict.net}）`, designators: [], nets: [conflict.net],
      evidence: `${conflict.details}。实装稳压器输出、网名或用户声明的电压范围不相容，无法推导唯一电压。`,
      suggestion: '请立即核对稳压器型号（如 3.3V vs 5.0V 版本）与网络命名是否一致，确保器件实际输出电压与下游负载额定电压匹配。',
      autoFixable: false, reviewStatus: 'CONFIRMED',
    });
  }

  // Rule 12: ELEC-UART-TX-RX-CONFLICT (O(1) component lookup)
  for (const net of snapshot.nets) {
    if (isPositivePowerRailNet(net.name) || resolveVoltage(net.name) !== null || GROUND_NET_RE.test(net.name.trim()) || UART_NON_UART_BUS_RE.test(net.name)) continue;
    const txIcs = new Map<string, string>(), rxIcs = new Map<string, string>();
    let hasConnector = false;
    for (const pinRef of net.pins) {
      const comp = lookupComp(pinRef.uniqueId, pinRef.designator);
      if (!comp || !isPopulated(comp) || comp.uncertainPinsOnly) continue;
      if (isConnectorOrPassive(comp)) { hasConnector = true; continue; }
      if (!isIcOrActive(comp) || UART_EXCLUDE_PART_RE.test(comp.partNumber)) continue;
      const pName = (pinRef.pinName || '').trim();
      if (!pName || UART_NON_UART_BUS_RE.test(pName)) continue;
      const key = comp.uniqueId || comp.designator, desc = `${formatCompLabel(comp)}.${pName}`;
      if (UART_TX_PIN_RE.test(pName)) txIcs.set(key, desc);
      else if (UART_RX_PIN_RE.test(pName)) rxIcs.set(key, desc);
    }
    // Keep the existing multidrop / multiplexed UART rule, with a single
    // diagnostic for dedicated two-terminal TXD/RXD wiring.
    if (net.pins.length === 2 && (txIcs.size === 2 || rxIcs.size === 2) &&
        net.pins.every(p => /^(?:TXD|RXD)$/i.test(p.pinName?.trim()))) {
      if (!hasNetlist || snapshot.offlineCoverageWarnings?.length || snapshot.uncertainDesignators?.length ||
          net.pins.some(p => {
            const c = lookupComp(p.uniqueId, p.designator);
            return !c || !p.designator || p.designator.includes('?') || !c.partNumber ||
              /(?:module|模块|transceiver|\bCAN\b|RS[- ]?485)/i.test(`${c.partNumber} ${c.displayName}`);
          })) continue;
      const dir = txIcs.size ? 'TXD' : 'RXD';
      const refs = net.pins.map(p => p.designator);
      findings.push({
        ruleId: 'PROTO-UART-UNCROSSED', category: 'protocol', severity: 'high', authority: 'L1', conclusion: 'FAIL',
        factSources: ['eda_direct'], title: `UART 两端都是 ${dir}（${net.name}）`, designators: refs, nets: [net.name],
        evidence: `${refs.join(' 与 ')} 的 ${dir} 由 ${net.name} 直连，${txIcs.size ? '两端同时发送可能争用线路' : '没有发送端，收不到数据'}。`,
        suggestion: '交叉连接 2 根信号线：一端 TXD 接另一端 RXD，另一根反向连接。', autoFixable: false, reviewStatus: 'CONFIRMED',
      });
      continue;
    }
    if (txIcs.size + rxIcs.size >= 2) ctx.evaluated?.add('ELEC-UART-TX-RX-CONFLICT');
    if (txIcs.size >= 2 && rxIcs.size === 0) {
      const refs = Array.from(txIcs.values());
      findings.push({
        ruleId: 'ELEC-UART-TX-RX-CONFLICT', category: 'electrical', severity: 'high',
        title: `UART 发送引脚 TX↔TX 直连冲突（${net.name}）`, designators: refs.map((r) => r.split('.')[0]), nets: [net.name],
        evidence: `网络 ${net.name} 同时直连了多个主动芯片的 UART 发送引脚：${refs.join(' 与 ')}，两个输出推挽驱动将互相冲突且无法通信。`,
        suggestion: 'UART 互联必须交叉连接（一端 TX 接另一端 RX），请核查原理图是否画反 TX/RX。', autoFixable: false, reviewStatus: 'CONFIRMED',
      });
    } else if (rxIcs.size >= 2 && txIcs.size === 0 && !hasConnector) {
      const refs = Array.from(rxIcs.values());
      findings.push({
        ruleId: 'ELEC-UART-TX-RX-CONFLICT', category: 'electrical', severity: 'high',
        title: `UART 接收引脚 RX↔RX 直连（缺少发送端：${net.name}）`, designators: refs.map((r) => r.split('.')[0]), nets: [net.name],
        evidence: `网络 ${net.name} 仅连接了多个主动芯片的 UART 接收引脚：${refs.join(' 与 ')}，无发送端驱动。`,
        suggestion: '请核查是否将 TX 与 RX 接反（一端需为 TX 引脚）。', autoFixable: false, reviewStatus: 'CONFIRMED',
      });
    }
  }

  // Rule 14: ELEC-IC-DECOUPLING-MISSING
  if (snapshot.components.length >= 6 && totalCapsOnBoard >= 1) {
    const missingByRail = new Map<string, Set<string>>();
    for (const c of snapshot.components) {
      if (!isIcOrActive(c) || !isPopulated(c) || c.pins.length < 12) continue;
      const label = formatCompLabel(c);
      for (const p of c.pins) {
        if (!p.net || !DECOUPLE_PIN_RE.test(p.name.trim())) continue;
        const netName = p.net.trim();
        if (netName.startsWith('$') || (!isPositivePowerRailNet(netName) && resolveVoltage(netName) === null)) continue;
        ctx.evaluated?.add('ELEC-IC-DECOUPLING-MISSING');
        if (decoupledRails.has(netName)) continue;
        let set = missingByRail.get(netName);
        if (!set) missingByRail.set(netName, (set = new Set()));
        set.add(label);
      }
    }
    for (const [railNet, desSet] of missingByRail.entries()) {
      const designators = Array.from(desSet);
      findings.push({
        ruleId: 'ELEC-IC-DECOUPLING-MISSING', category: 'electrical', severity: 'medium',
        title: `供电轨 ${railNet} 未检测到对地退耦电容`, designators, nets: [railNet],
        evidence: `多引脚主动芯片 ${designators.join('、')} 的供电引脚接入了电源轨 ${railNet}，但整板在该电源轨与地之间未检测到任何退耦电容。`,
        suggestion: `请在 ${designators.join('、')} 供电引脚就近并联 100nF (0.1µF) X7R/X5R 陶瓷电容至 GND 以抑制高频电源噪声。`,
        autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
      });
    }
  }

  // Rule 15: PROTO-USB-VBUS-CAP-EXCEEDED (USB 2.0 §7.2.4.1 <= 10 uF device VBUS inrush cap limit; > 12 uF threshold)
  if (hasNetlist && usbcRoleOverride !== 'source' && usbcRoleOverride !== 'drp') {
    const USB_DEVICE_CONN_RE = /type[-_ ]?c|usbc|micro[-_ ]?usb|mini[-_ ]?usb|usb[-_ ]?b/i;
    const USB_HOST_CONN_RE = /usb[-_ ]?a|host|dfp/i;
    const USB_HUB_OR_SOURCE_IC_RE = /\b(?:sl2\.1a|fe1\.1|fe2\.1|ch334|tusb[24]\d+|gl850|usb251\d|tps20\d+|sy6280|ap21[45]\d|ip53\d+|ip55\d+|sw61\d+|sw62\d+|sw35\d+|sc88\d+|bq257\d+|tps257\d+|tps6598\d)\w*\b|usb[-_ ]?hub|power[-_ ]?bank/i;
    const checkedVbusNets = new Set<string>();
    for (const c of snapshot.components) {
      if (!isPopulated(c) || isIcOrActive(c)) continue;
      const connText = `${c.designator} ${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`;
      if (!USB_DEVICE_CONN_RE.test(connText) || USB_HOST_CONN_RE.test(connText)) continue;
      if (/type[-_ ]?c|usbc/i.test(connText)) {
        const inferredRole = inferUsbCRole(c, snapshot);
        if (inferredRole === 'source' || inferredRole === 'drp') continue;
      }
      const vbusPins = c.pins.filter((p) => p.net && !GROUND_NET_RE.test(p.net.trim()) && (/^vbus/i.test(p.name.trim()) || /^vbus\b|usb_?vbus/i.test(p.net.trim())));
      for (const vp of vbusPins) {
        const vbusNet = vp.net.trim();
        if (checkedVbusNets.has(vbusNet)) continue;
        checkedVbusNets.add(vbusNet);
        const peers = netToComponents.get(vbusNet) ?? [];
        if (peers.some((p) => isPopulated(p) && USB_HUB_OR_SOURCE_IC_RE.test(`${p.partNumber} ${p.displayName}`))) continue;
        let totalUf = 0;
        const capLabels: string[] = [], unresolved: string[] = [];
        for (const peer of peers) {
          if (!isPopulated(peer) || !isCapacitor(peer)) continue;
          const touchesGnd = peer.pins.some((pp) => pp.net && GROUND_NET_RE.test(pp.net.trim()));
          if (!touchesGnd) continue;
          const uf = parseCapacitanceUf(peer);
          if (uf === null || uf <= 0) { unresolved.push(formatCompLabel(peer)); continue; }
          totalUf += uf;
          capLabels.push(`${formatCompLabel(peer)}(${uf}µF)`);
        }
        if (unresolved.length && totalUf <= 12) {
          findings.push({ ruleId: 'PROTO-USB-VBUS-CAP-EXCEEDED', category: 'protocol', severity: 'low', conclusion: 'UNKNOWN',
            title: 'USB 设备端 VBUS 实装电容容值不完整', designators: [formatCompLabel(c), ...unresolved], nets: [vbusNet],
            evidence: `${vbusNet} 已知下界 ${totalUf} µF，${unresolved.join('、')} 容值未知。`,
            suggestion: '补全实装电容标称容值后复核浪涌限制。', autoFixable: false });
        } else if (totalUf > 0) ctx.evaluated?.add('PROTO-USB-VBUS-CAP-EXCEEDED');
        if (totalUf > 12) {
          const totalRounded = Number(totalUf.toFixed(2));
          const lowerBound = unresolved.length ? '至少 ' : '';
          findings.push({
            ruleId: 'PROTO-USB-VBUS-CAP-EXCEEDED',
            category: 'protocol',
            severity: 'medium',
            authority: 'L2',
            conclusion: 'RISK',
            factSources: ['eda_direct', 'deterministic_formula'],
            title: `USB 设备端 VBUS 直接对地电容过大：${vbusNet} 合计 ${lowerBound}${totalRounded} µF（> 10 µF 规范上限）`,
            designators: [formatCompLabel(c), ...capLabels.map((s) => s.split('(')[0])],
            nets: [vbusNet],
            evidence: `USB 连接器 ${formatCompLabel(c)} 的供电网络 ${vbusNet} 上直接并联了对地电容 ${capLabels.join(' + ')}，合计 ${lowerBound}${totalRounded} µF，超过 USB 2.0 规范 §7.2.4.1 规定的设备端最大裸电容 10 µF（已预留 20% 容差，按 >12 µF 触发），热插拔瞬间浪涌电流可能导致主机 USB 端口掉电或触发过流保护。`,
            suggestion: `建议将直接挂在 ${vbusNet} 上的电容控制在 10 µF 以内（如 4.7µF + 100nF）；若后级确实需要大容量储能电容，请在 VBUS 入口增加缓启动限流开关（Load Switch）或隔离后再放置大电容。`,
            assumptions: '依据 USB 2.0 §7.2.4.1 设备端 (Sink/UFP) 10 µF 浪涌上限（触发门槛 > 12 µF 以兼容 10µF+100nF）；已自动排除 USB Host/Hub 下行供电口。若本口仅用于非标准 5V 电源适配器供电，可按需在 board policy 中豁免。',
            manualCheckStep: `在原理图中统计 ${vbusNet} 经直连路径（未经过限流开关/串联电感阻尼）到 GND 的所有电容标称容值之和，确认热插拔浪涌满足供电主机规格。`,
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
          });
        }
      }
    }
  }

  // Rule 16: ELEC-POWER-PROTECTION-ORDER (Connector -> Fuse/PTC -> TVS -> Active Load)
  if (hasNetlist) {
    const POWER_CONN_RE = /^(?:j|cn|conn|p|usb|dc)\d+/i;
    const TVS_CLAMP_RE = /\b(?:tvs|sm[abj]j?\d|p[46]ke\d|pesd|esd\d|zener|mm[sb]z|bzt52)\w*\b|tvs|瞬态抑制|稳压管/i;
    const isExternalConnector = (comp: ProjectComponent): boolean =>
      !isIcOrActive(comp) &&
      (POWER_CONN_RE.test(comp.designator.trim()) || /type[-_ ]?c|usbc|usb|kf\d|dc[-_ ]?jack|barrel|jst|xh|xt30|xt60|terminal|端子|插座/i.test(`${comp.partNumber} ${comp.displayName} ${comp.footprint ?? ''}`));
    const isShuntTvsOnNet = (comp: ProjectComponent, net: string): boolean => {
      if (comp.addIntoBom === false || comp.pins.length > 4) return false;
      if (!isTwoPinDiode(comp) && !isBidirectionalTvsOrSuppressor(comp) && !TVS_CLAMP_RE.test(`${comp.partNumber} ${comp.displayName} ${comp.description ?? ''}`)) return false;
      if (!TVS_CLAMP_RE.test(`${comp.partNumber} ${comp.displayName} ${comp.description ?? ''}`)) return false;
      const touchesNet = comp.pins.some((p) => p.net.trim() === net);
      const touchesGnd = comp.pins.some((p) => p.net && GROUND_NET_RE.test(p.net.trim()));
      return touchesNet && touchesGnd;
    };

    const reportedProtectionFuses = new Set<string>();
    for (const fuse of snapshot.components) {
      if (fuse.addIntoBom === false || !isFuse(fuse) || fuse.pins.length !== 2) continue;
      const netA = fuse.pins[0]?.net.trim();
      const netB = fuse.pins[1]?.net.trim();
      if (!netA || !netB || netA === netB || GROUND_NET_RE.test(netA) || GROUND_NET_RE.test(netB)) continue;

      const peersA = (netToComponents.get(netA) ?? []).filter((p) => p !== fuse && p.addIntoBom !== false);
      const peersB = (netToComponents.get(netB) ?? []).filter((p) => p !== fuse && p.addIntoBom !== false);

      const checkDirection = (inNet: string, inPeers: ProjectComponent[], protNet: string, protPeers: ProjectComponent[]): boolean => {
        const conns = inPeers.filter(isExternalConnector);
        const inIcs = inPeers.filter(isIcOrActive);
        const protIcs = protPeers.filter(isIcOrActive);
        if (conns.length === 0 || inIcs.length > 0 || protIcs.length === 0) return false;
        const tvsOnIn = inPeers.filter((p) => isShuntTvsOnNet(p, inNet));
        const tvsOnProt = protPeers.filter((p) => isShuntTvsOnNet(p, protNet));
        if (tvsOnIn.length || tvsOnProt.length) ctx.evaluated?.add('ELEC-POWER-PROTECTION-ORDER');
        if (tvsOnIn.length === 0 || tvsOnProt.length > 0) return false;

        const key = `${fuse.designator}|${inNet}|${protNet}`;
        if (reportedProtectionFuses.has(key)) return true;
        reportedProtectionFuses.add(key);

        const tvsLabels = tvsOnIn.map(formatCompLabel);
        const connLabels = conns.map(formatCompLabel);
        findings.push({
          ruleId: 'ELEC-POWER-PROTECTION-ORDER',
          category: 'electrical',
          severity: 'medium',
          authority: 'L2',
          conclusion: 'RISK',
          factSources: ['eda_direct'],
          title: `电源入口过压/过流保护顺序倒置：TVS ${tvsLabels.join(', ')} 位于保险丝 ${formatCompLabel(fuse)} 之前`,
          designators: [...connLabels, formatCompLabel(fuse), ...tvsLabels],
          nets: [inNet, protNet],
          evidence: `外部电源连接器 ${connLabels.join(', ')} 经网络 ${inNet} 进入串联保险丝/PTC ${formatCompLabel(fuse)} 后向后级电路（${protNet}）供电，但对地 TVS ${tvsLabels.join(', ')} 接在了保险丝上游未保护侧（${inNet}），而受保护侧（${protNet}）无 TVS。遭遇持续过压或反接钳位时，大电流直接经 TVS 回路而不流经 ${formatCompLabel(fuse)}，保险丝无法熔断脱扣，TVS 易过热烧毁起火。`,
          suggestion: `建议调整为标准保护链顺序「${connLabels[0]} → ${formatCompLabel(fuse)}（保险丝/PTC）→ ${tvsLabels[0]}（对地 TVS）→ 后级稳压/负载」，确保 TVS 钳位导通时能可靠触发保险丝动作。`,
          assumptions: '仅在输入侧存在外部连接器 + 串联保险丝/PTC + 对地 TVS，且后级芯片全部位于保险丝下游时触发。若该 TVS 为专用高压初级防雷泄放管并配有独立前级保护，可在 board policy 中说明理由并豁免。',
          manualCheckStep: `沿电源输入路径检查原理图拓扑，确认过压钳位 TVS 并联在 ${formatCompLabel(fuse)} 下游网络 ${protNet} 对 GND 之间。`,
          autoFixable: false,
          reviewStatus: 'REVIEW_REQUIRED',
        });
        return true;
      };

      if (!checkDirection(netA, peersA, netB, peersB)) {
        checkDirection(netB, peersB, netA, peersA);
      }
    }

    // Rule 17: ELEC-BOOTSTRAP-CAP-MISSING
    const BOOT_PIN_RE = /^(?:boot|bst|btst)(\d+)?$|^vb(\d+)?$/i;
    const SW_PIN_RE = /^(?:sw|ph|lx|phase|vs)(\d+)?$/i;
    const reachableViaSmallResistor = (startNet: string): Set<string> => {
      const reach = new Set<string>([startNet]);
      for (const peer of netToComponents.get(startNet) ?? []) {
        if (peer.addIntoBom === false || !isResistor(peer) || peer.pins.length !== 2) continue;
        const ohms = parseResistanceOhms(peer);
        if (ohms === null || ohms < 0 || ohms > 47) continue;
        for (const p of peer.pins) {
          const n = p.net?.trim();
          if (n && !GROUND_NET_RE.test(n)) reach.add(n);
        }
      }
      return reach;
    };

    for (const c of snapshot.components) {
      if (c.addIntoBom === false || !isIcOrActive(c)) continue;
      const label = formatCompLabel(c);
      const swPins = c.pins
        .map((p) => ({ pin: p, m: SW_PIN_RE.exec(p.name.trim()) }))
        .filter((x): x is { pin: typeof x.pin; m: RegExpExecArray } => Boolean(x.m));
      const bootPins = c.pins
        .map((p) => ({ pin: p, m: BOOT_PIN_RE.exec(p.name.trim()) }))
        .filter((x): x is { pin: typeof x.pin; m: RegExpExecArray } => Boolean(x.m));
      if (swPins.length === 0 || bootPins.length === 0) continue;

      for (const bp of bootPins) {
        const ch = bp.m[1] ?? bp.m[2] ?? '';
        const isVbPin = /^vb/i.test(bp.pin.name.trim());
        const swMatch = ch
          ? swPins.find((sp) => (sp.m[1] ?? '') === ch && (!isVbPin || /^vs/i.test(sp.pin.name.trim()))) ??
            swPins.find((sp) => (sp.m[1] ?? '') === ch)
          : swPins.length === 1
            ? swPins[0]
            : swPins.find((sp) => !isVbPin || /^vs/i.test(sp.pin.name.trim()));
        const swNet = swMatch?.pin.net?.trim() ?? '';
        if (!swNet || GROUND_NET_RE.test(swNet)) continue;

        const bootNet = bp.pin.net?.trim() ?? '';
        if (!bootNet) {
          findings.push({
            ruleId: 'ELEC-BOOTSTRAP-CAP-MISSING', category: 'electrical', severity: 'high', authority: 'L1', conclusion: 'FAIL',
            factSources: ['eda_direct'],
            title: `自举供电引脚悬空缺失自举电容：${label}.${bp.pin.name}`,
            designators: [label], componentIds: COMP_IDS(c), nets: [`${label}.${bp.pin.name}(#${bp.pin.number})`, swNet],
            evidence: `器件 ${label}(${c.partNumber}) 开关节点 ${swMatch!.pin.name}(${swNet}) 已连接，但对应的自举引脚 ${bp.pin.name}(#${bp.pin.number}) 悬空未连接自举电容。`,
            suggestion: `请在 ${label}.${bp.pin.name}(#${bp.pin.number}) 与 ${swMatch!.pin.name}(${swNet}) 之间就近串联 100nF (0.1µF) 陶瓷自举电容。`,
            autoFixable: false, reviewStatus: 'CONFIRMED',
          });
          continue;
        }
        if (GROUND_NET_RE.test(bootNet) || bootNet === swNet) {
          findings.push({
            ruleId: 'ELEC-BOOTSTRAP-CAP-MISSING', category: 'electrical', severity: 'critical', authority: 'L1', conclusion: 'FAIL',
            factSources: ['eda_direct'],
            title: `自举引脚接错：${label}.${bp.pin.name} 直接短接至 ${bootNet}`,
            designators: [label], componentIds: COMP_IDS(c), nets: [bootNet, swNet],
            evidence: `器件 ${label}(${c.partNumber}) 的自举引脚 ${bp.pin.name}(#${bp.pin.number}) 直接接到了 ${bootNet}，无法在 ${swMatch!.pin.name}(${swNet}) 上建立浮地自举驱动电压。`,
            suggestion: `请移除 ${bp.pin.name} 到 ${bootNet} 的直连，并在 ${bp.pin.name} 与 ${swMatch!.pin.name}(${swNet}) 之间串联 100nF 陶瓷自举电容。`,
            autoFixable: false, reviewStatus: 'CONFIRMED',
          });
          continue;
        }

        const bootReach = reachableViaSmallResistor(bootNet);
        const swReach = reachableViaSmallResistor(swNet);
        let hasBootCap = false;
        for (const rn of bootReach) {
          for (const peer of netToComponents.get(rn) ?? []) {
            if (!isPopulated(peer) || !isCapacitor(peer)) continue;
            const peerNets = peer.pins.map((p) => p.net?.trim()).filter((n): n is string => Boolean(n));
            if (peerNets.some((n) => bootReach.has(n)) && peerNets.some((n) => swReach.has(n))) {
              hasBootCap = true;
              break;
            }
          }
          if (hasBootCap) break;
        }
        ctx.evaluated?.add('ELEC-BOOTSTRAP-CAP-MISSING');
        if (!hasBootCap) {
          findings.push({
            ruleId: 'ELEC-BOOTSTRAP-CAP-MISSING', category: 'electrical', severity: 'high', authority: 'L1', conclusion: 'FAIL',
            factSources: ['eda_direct'],
            title: `自举供电回路缺失电容：${label}.${bp.pin.name}(${bootNet}) ↔ ${swMatch!.pin.name}(${swNet})`,
            designators: [label], componentIds: COMP_IDS(c), nets: [bootNet, swNet],
            evidence: `器件 ${label}(${c.partNumber}) 的自举引脚 ${bp.pin.name}(${bootNet}) 与开关节点 ${swMatch!.pin.name}(${swNet}) 之间未检测到跨接 BOM 电容，高边开关管无法可靠导通。`,
            suggestion: `请在 ${bootNet} 与 ${swNet} 之间就近跨接 100nF (0.1µF) 陶瓷自举电容（可串联 ≤10Ω 阻尼电阻）。`,
            autoFixable: false, reviewStatus: 'CONFIRMED',
          });
        }
      }
    }

    // Rule 18: ELEC-ISOLATION-GROUND-SHORT
    const ISO_GND1_RE = /^(?:gnd1|gnda|vss1|vssa|gnd_in|gnd_p|pgnd1|gnd_pri|agnd1)$/i;
    const ISO_GND2_RE = /^(?:gnd2|gndb|vss2|vssb|gnd_out|gnd_s|pgnd2|gnd_sec|gnd_iso|agnd2)$/i;
    const ISO_PWR1_RE = /^(?:vdd1|vcc1|vdda|vin_iso|v_in)$/i;
    const ISO_PWR2_RE = /^(?:vdd2|vcc2|vddb|vout_iso|v_out)$/i;
    const ISOLATOR_PART_RE = /(?:adum\d|iso1\d{3}|iso3\d{3}|iso6\d{3}|iso7\d{3}|ca-?is\d|nsi\d{4}|si8[246]\d|adm2[45]\d|adm305\d|b\d{4}[sS]|f\d{4}[sS]|mornsun|tja105\d.*iso|pc817|el817|tlp\d{3}|6n13[5-9]|hcpl|acpl|ucc215\d|si82\d)/i;
    const ISOLATOR_DESC_RE = /\b(?:isolat(?:ed|or|ion)|optocoupler|opto-?isolator|galvanic)\b|隔离|光耦/i;
    const NON_ISOLATED_DESC_RE = /\b(?:non[-_ ]?isolated)\b|非隔离/i;
    const EXPLICIT_ISO_PIN_RE = /^(?:gnd_iso|gnd_pri|gnd_sec|vss_iso|v_iso|viso|visoout|visoin|vin_iso|vout_iso)$/i;

    for (const c of snapshot.components) {
      if (c.addIntoBom === false || !isIcOrActive(c)) continue;
      const idText = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
      const isConfirmedIsolator =
        !NON_ISOLATED_DESC_RE.test(idText) &&
        (ISOLATOR_PART_RE.test(`${c.partNumber} ${c.displayName}`) ||
          ISOLATOR_DESC_RE.test(idText) ||
          c.pins.some((p) => EXPLICIT_ISO_PIN_RE.test(p.name.trim())));
      if (!isConfirmedIsolator) continue;

      const label = formatCompLabel(c);
      const gnd1Pins = c.pins.filter((p) => p.net?.trim() && ISO_GND1_RE.test(p.name.trim()));
      const gnd2Pins = c.pins.filter((p) => p.net?.trim() && ISO_GND2_RE.test(p.name.trim()));
      const gnd1Nets = new Map(gnd1Pins.map((p) => [p.net.trim(), p]));
      if (gnd1Pins.length && gnd2Pins.length) ctx.evaluated?.add('ELEC-ISOLATION-GROUND-SHORT');
      let bridgedGnd = false;
      for (const p2 of gnd2Pins) {
        const n2 = p2.net.trim();
        const p1 = gnd1Nets.get(n2);
        if (p1) {
          bridgedGnd = true;
          findings.push({
            ruleId: 'ELEC-ISOLATION-GROUND-SHORT', category: 'electrical', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
            factSources: ['eda_direct'],
            title: `隔离器件原副边参考地被短接：${label} (${p1.name} ↔ ${p2.name} 同接 ${n2})`,
            designators: [label], componentIds: COMP_IDS(c), nets: [n2],
            evidence: `隔离器件 ${label}(${c.partNumber}) 的原边参考地 ${p1.name}(#${p1.number}) 与副边参考地 ${p2.name}(#${p2.number}) 共同连接到了同一网络 ${n2}，隔离栅已完全失效。`,
            suggestion: `请将 ${p1.name} 与 ${p2.name} 拆分至独立的原边地与副边隔离地网络（如 GND 与 GND_ISO），切勿跨隔离带直接短接。`,
            autoFixable: false, reviewStatus: 'CONFIRMED',
          });
          break;
        }
      }

      if (!bridgedGnd) {
        const pwr1Pins = c.pins.filter((p) => p.net?.trim() && ISO_PWR1_RE.test(p.name.trim()));
        const pwr2Pins = c.pins.filter((p) => p.net?.trim() && ISO_PWR2_RE.test(p.name.trim()));
        const pwr1Nets = new Map(pwr1Pins.map((p) => [p.net.trim(), p]));
        for (const p2 of pwr2Pins) {
          const n2 = p2.net.trim();
          const p1 = pwr1Nets.get(n2);
          if (p1) {
            findings.push({
              ruleId: 'ELEC-ISOLATION-GROUND-SHORT', category: 'electrical', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
              factSources: ['eda_direct'],
              title: `隔离器件原副边电源轨被短接：${label} (${p1.name} ↔ ${p2.name} 同接 ${n2})`,
              designators: [label], componentIds: COMP_IDS(c), nets: [n2],
              evidence: `隔离器件 ${label}(${c.partNumber}) 的原边供电 ${p1.name}(#${p1.number}) 与副边供电 ${p2.name}(#${p2.number}) 同接至 ${n2}，跨隔离带供电失去电气隔离。`,
              suggestion: `请为 ${p1.name} 与 ${p2.name} 配置相互隔离的原边电源与副边电源网络。`,
              autoFixable: false, reviewStatus: 'CONFIRMED',
            });
            break;
          }
        }
      }
    }

    // Rule 19: PROTO-SPI-CS-CONFLICT
    const SPI_CS_PIN_RE = /^(?:n?cs|n?ss|spi\d*_?n?(?:cs|ss)|cs_?n|ss_?n|csb)$/i;
    const SPI_MCU_MASTER_RE = /(?:stm32|esp32|esp8266|rp2040|atmega|attiny|ch32|gd32|nrf5\d|mspm0|f280\d|samd|pic\d+|lpc\d+|ra[246])/i;
    const SPI_DAISY_CHAIN_RE = /(?:74hc595|max7219|ws2812|tmc\d+)/i;

    for (const net of snapshot.nets) {
      if (isPositivePowerRailNet(net.name) || resolveVoltage(net.name) !== null || GROUND_NET_RE.test(net.name.trim())) continue;
      const csSlaves = new Map<string, string>();
      const clocks = new Set<string>(), returns = new Set<string>();
      let ambiguous = false;
      for (const pinRef of net.pins) {
        const comp = lookupComp(pinRef.uniqueId, pinRef.designator);
        if (!comp || !isPopulated(comp) || !isIcOrActive(comp)) continue;
        const pName = (pinRef.pinName || '').trim();
        const idText = `${comp.partNumber} ${comp.displayName}`;
        if (/(?:74(?:HC|HCT|LVC|LS)?(?:138|139|154)|decoder|demux|译码器)/i.test(idText)) ambiguous = true;
        if (!pName || !SPI_CS_PIN_RE.test(pName)) continue;
        if (SPI_MCU_MASTER_RE.test(idText) || SPI_DAISY_CHAIN_RE.test(idText)) continue;
        if (comp.uncertainPinsOnly || !comp.designator || comp.designator.includes('?')) { ambiguous = true; continue; }
        for (const pin of comp.pins) {
          if (!pin.net || pin.noConnect) continue;
          if (/^(?:SPI\d*_?)?S(?:C|CL)K$/i.test(pin.name)) clocks.add(pin.net);
          if (/^(?:MISO|SDO|SO)$/i.test(pin.name)) returns.add(pin.net);
        }
        const key = comp.uniqueId || comp.designator;
        csSlaves.set(key, `${formatCompLabel(comp)}.${pName}`);
      }
      if (!ambiguous && csSlaves.size >= 2 && clocks.size <= 1 && returns.size <= 1 &&
          (clocks.size || /(?:^|[_-])SPI\d*[_-]?(?:N?CS|N?SS)/i.test(net.name))) {
        const refs = Array.from(csSlaves.values());
        findings.push({
          ruleId: 'PROTO-SPI-CS-CONFLICT', category: 'protocol', severity: 'medium', authority: 'L2', conclusion: 'RISK',
          factSources: ['eda_direct'],
          title: `多颗 SPI 从器件共用同一片选信号（${net.name}）`,
          designators: Array.from(new Set(refs.map((r) => r.split('.')[0]))), nets: [net.name],
          evidence: `信号网络 ${net.name} 同时连接了 ${csSlaves.size} 颗非主控芯片的 SPI 片选引脚（${refs.join('、')}），同时选中可能导致命令串扰或 MISO 驱动冲突。`,
          suggestion: '请为每颗独立 SPI 从器件分配 1 根单独的 MCU GPIO 片选线（如 CS_FLASH、CS_IMU），若确为菊花链器件可忽略或豁免。',
          autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  }
}
