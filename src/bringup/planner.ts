// SPDX-License-Identifier: AGPL-3.0-only
// Pure browser/Node isomorphic 3-stage anti-smoke bring-up planner and evaluator.
// Zero `node:*` dependencies.

import {
  hasOscillatorIdentity,
  isCapacitor,
  isConnectorPlacement,
  isCrystalOrOscillator,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isPopulated,
  isResistor,
  isTwoPinDiode,
} from '../analyzer/componentClassifiers.ts';
import {
  I2C_NET_RE,
  isUsbCPort,
  POSITIVE_POWER_PIN_RE,
  isPositivePowerRailNet,
  parseResistanceOhms,
  parseVoltageFromNetName,
} from '../analyzer/netParsers.ts';
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { isGroundNet } from '../netClass.ts';
import { extractSafeBasename } from '../report/sanitize.ts';
import { createPadRankerIndex, rankProbePadsForNet } from './padRanker.ts';
import type {
  BoardBringupPlan,
  BringupCheckItem,
  BringupCoordinateStatus,
  BringupDerivedRailLike,
  BringupEvaluationResult,
  BringupFindingLike,
  BringupMeasurement,
  BringupPlan,
  BringupPlanInput,
  BringupPolicyLike,
  BringupPowerOnModelLike,
  BringupPowerTopologyEdge,
  BringupProgressSummary,
  BringupRailSummary,
  BringupSnapshotComponent,
  BringupSnapshotLike,
  BringupTargetStatus,
} from './types.ts';

const REGULATOR_KW_RE =
  /\b(?:ams1117|lm1117|ld1117|rt9013|xc6206|me6211|ap2112|lp2985|mic5205|lm78\d{2}|7805|7812|lm317|lm2596|mp1584|mp2307|mp2315|mp2451|tps54\d+|tps56\d+|tps62\d+|tps63\d+|sy808\d|sy811\d|sy820\d|xl4015|xl1509|mt3608|sx1308|eta\d{4}|ry\d{4}|jw\d{4}|eg\d{4}|ldo|buck|boost|dc[-_]?dc|regulator|pmic)\w*\b|稳压|降压|升压|电源芯片/i;
const VIN_PIN_RE = /^(?:v?in\d*|vbus|vbat|vdd_in|vcc_in|pvdd|pvin|avdd_in|sup)$/i;
const VOUT_PIN_RE = /^(?:v?out\d*|vreg|ldo_out|sw\d*|lx\d*|ph\d*|vdd_out|vcc_out)$/i;
const SOURCE_CONN_RE = /\b(?:usb|type[-_ ]?c|usbc|dc[-_ ]?(?:jack|in|pwr)|barrel|bat(?:tery)?|pwr[-_ ]?in|xt30|xt60|vin)\b|电源座|电池|供电/i;
const LOW_RES_CORE_RAIL_RE = /(?:^|[_-])(?:vcore|vdd[_-]?core|core[_-]?vdd|vcc[_-]?core|vdd[_-]?cpu|vdd[_-]?soc|vdd[_-]?fpga|vdd[_-]?int|vdd[_-]?dsp)(?:$|[_-])/i;
const MULTI_SEG_POWER_RAIL_V_RE = /^(?:\+)?(?:A|D|P|IO)?(?:VDD|VCC|VPP|VPWR|PWR|RAIL|CORE|SYS|BUCK|LDO)[A-Z0-9_-]*[_-](\d+)(?:V(\d+)|\.(\d+)V|V)$/i;
const NON_RAIL_SIGNAL_SUFFIX_RE = /(?:^|[_-])(?:EN|ENABLE|PG|PGOOD|FAULT|FB|CTRL|PWM|DET|SENSE|ADC|TX|RX|SDA|SCL|CLK|CS|RST|RESET|INT|IRQ|SW|LX|PH)$/i;

function parseBringupRailVoltage(netName: string): number | null {
  const direct = parseVoltageFromNetName(netName);
  if (direct !== null) return direct;
  const trimmed = netName.trim();
  if (!trimmed || isGroundNet(trimmed) || trimmed.startsWith('-') || NON_RAIL_SIGNAL_SUFFIX_RE.test(trimmed)) {
    return null;
  }
  const m = trimmed.match(MULTI_SEG_POWER_RAIL_V_RE);
  if (!m) return null;
  const v = m[2] ? Number(`${m[1]}.${m[2]}`) : m[3] ? Number(`${m[1]}.${m[3]}`) : Number(m[1]);
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : null;
}

function isBringupPowerRailNet(netName: string): boolean {
  return isPositivePowerRailNet(netName) || parseBringupRailVoltage(netName) !== null;
}

const RESET_PIN_OR_NET_RE = /^(?:n?rst|n?reset|rst[_-]?n|reset[_-]?n|mclr|sys[_-]?rst|mcu[_-]?rst|por[_-]?n)$/i;
const BOOT_DEBUG_NET_RE = /^(?:boot\d*|swdio|swclk|swd[_-]?(?:io|clk)|jtag[_-]?(?:tck|tms|tdi|tdo)|tck|tms|tdi|tdo)$/i;
const USB_CC_NET_RE = /(?:^|[_-])(?:usb\d*[_-]?)?cc[12](?:$|[_-])/i;
const USB_DATA_NET_RE = /(?:^|[_-])(?:usb\d*[_-]?)?(?:d[+-]|d[pm]\d*|d_[pm]|ud[+-])(?:$|[_-])/i;
const UART_NET_RE = /(?:^|[_-])(?:u?s?art\d*[_-]?)?(?:txd?|rxd?)\d*(?:$|[_-])/i;
const SPI_NET_RE = /(?:^|[_-])(?:spi\d*[_-]?)?(?:sck|sclk|mosi|miso|n?cs\d*|cs[_-]?n|nss)(?:$|[_-])/i;
const CAN_RS485_NET_RE = /(?:^|[_-])(?:can\d*[_-]?[hl]|can[hl]|rs485[_-]?[ab]|485[_-]?[ab]|modbus[_-]?[ab])(?:$|[_-])/i;
const CAN_RS485_IC_RE = /(?:tja10\d{2}|sn65hvd\d+|sit104\d|sit308\d|sit485|mcp2551|mcp256\d|max485|sp3485|sp485|max3485|max13487|adm2483|adm258\d|iso1042|thvd\d+)/i;

const PRE_POWER_CRITICAL_RULES = new Set<string>([
  'ELEC-POWER-RAIL-SHORT-RESISTOR',
  'ELEC-DIODE-POLARITY-REVERSED',
  'ELEC-CAP-POLARITY-REVERSED',
  'ELEC-POWER-VOLTAGE-RANGE',
  'ELEC-CROSS-VOLTAGE-DOMAIN',
  'ELEC-IC-UNCONNECTED-POWER',
  'PROTO-USBC-CC-PULLDOWN',
]);

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function toClassifierComp(c: BringupSnapshotComponent): ProjectComponent {
  return {
    uniqueId: c.uniqueId ?? c.designator,
    designator: c.designator,
    partNumber: c.partNumber ?? '',
    displayName: c.displayName ?? c.partNumber ?? c.designator,
    footprint: c.footprint,
    libraryFootprint: c.libraryFootprint,
    partClass: c.partClass,
    value: c.value,
    libraryValue: c.libraryValue,
    description: c.description,
    addIntoBom: c.addIntoBom,
    pins: (c.pins ?? []).map((p) => ({
      number: p.number,
      name: p.name,
      net: p.net,
      noConnect: p.noConnect,
    })),
  };
}

function slugifyId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || 'item';
}

function makeFindingKey(f: BringupFindingLike, idx: number): string {
  return f.findingKey || `${f.ruleId}|${f.boardId ?? ''}|${idx}`;
}

function isRegulatorComponent(c: BringupSnapshotComponent): boolean {
  const cls = toClassifierComp(c);
  if (!isIcOrActive(cls) && !/^u\d/i.test(c.designator)) return false;
  const text = `${c.partNumber ?? ''} ${c.displayName ?? ''} ${c.partClass ?? ''} ${c.description ?? ''}`;
  if (REGULATOR_KW_RE.test(text)) return true;
  const pins = c.pins ?? [];
  const hasVin = pins.some((p) => VIN_PIN_RE.test(p.name.trim()));
  const hasVout = pins.some((p) => VOUT_PIN_RE.test(p.name.trim()));
  return hasVin && hasVout;
}

function isSeriesBridgeComponent(c: BringupSnapshotComponent): boolean {
  const cls = toClassifierComp(c);
  if (!isPopulated(cls)) return false;
  if (isFuse(cls) || isInductorOrBead(cls) || isTwoPinDiode(cls)) return true;
  if (isResistor(cls)) {
    const ohms = parseResistanceOhms(cls);
    return ohms !== null && ohms <= 10;
  }
  return false;
}

function isSourceConnector(c: BringupSnapshotComponent): boolean {
  const cls = toClassifierComp(c);
  if (!isConnectorPlacement(c.designator, c.footprint ?? '', cls)) return false;
  const text = `${c.designator} ${c.partNumber ?? ''} ${c.displayName ?? ''} ${c.description ?? ''}`;
  return SOURCE_CONN_RE.test(text) || (c.pins ?? []).some((p) => /^(?:vbus|vin|vbat|pwr|dc\+)$/i.test(p.name.trim()));
}

function isReturnNet(net: string) {
  return isGroundNet(net) || /^(?:(?:iso|sec|secondary)[_-]?\d*[_-]?gnd\d*|gnd[_-]?(?:iso|sec|secondary)[_-]?\d+)$/i.test(net.trim());
}

function resolveGroundNets(snapshot: BringupSnapshotLike) {
  const named = new Set<string>();
  const duplicate = new Set<string>();
  for (const n of snapshot.nets ?? []) {
    const key = n.name.trim();
    if (named.has(key)) duplicate.add(key);
    named.add(key);
  }
  const pads = snapshot.pcbPads ?? [];
  const grounds = new Set([...named, ...(snapshot.components ?? []).flatMap(c => (c.pins ?? []).map(p => p.net.trim())),
    ...pads.map(p => p.net.trim())].filter(isReturnNet));
  const located = (net: string) => !duplicate.has(net) && pads.some(p => p.net.trim() === net && p.designator && p.pinNumber &&
    Number.isFinite(p.xMil) && Number.isFinite(p.yMil) && !p.isMountingHole);
  const primaryGnd = snapshot.netlistSource !== 'canvas_fallback' && grounds.size === 1 && located([...grounds][0]) ? [...grounds][0] : undefined;
  const pick = (rail: string, peers: BringupSnapshotComponent[]) => {
    if (duplicate.has(rail) || snapshot.netlistSource === 'canvas_fallback') return '';
    const returns = new Set<string>();
    for (const c of peers) {
      const cls = toClassifierComp(c);
      if (!isPopulated(cls) || !isCapacitor(cls) || c.pins?.length !== 2 || !c.pins.some(p => p.net.trim() === rail)) continue;
      for (const p of c.pins) if (grounds.has(p.net.trim())) returns.add(p.net.trim());
    }
    if (returns.size !== 1) return '';
    const [net] = returns;
    return located(net) ? net : '';
  };
  return { primaryGnd, pick };
}

function extractFrequencyMhz(c: BringupSnapshotComponent): { nominalMhz: number | null; rawLabel: string | null } {
  const text = `${c.value ?? ''} ${c.displayName ?? ''} ${c.partNumber ?? ''} ${c.description ?? ''}`;
  const mhz = text.match(/\b(\d+(?:\.\d+)?)\s*mhz\b/i);
  if (mhz) {
    const v = Number(mhz[1]);
    if (Number.isFinite(v) && v > 0) return { nominalMhz: round3(v), rawLabel: `${v} MHz` };
  }
  const khz = text.match(/\b(\d+(?:\.\d+)?)\s*khz\b/i);
  if (khz) {
    const v = Number(khz[1]);
    if (Number.isFinite(v) && v > 0) return { nominalMhz: round3(v / 1000), rawLabel: `${v} kHz` };
  }
  return { nominalMhz: null, rawLabel: null };
}

function resolveRailVoltage(
  net: string,
  policy: BringupPolicyLike | null | undefined,
  derivedMap: Map<string, BringupDerivedRailLike>,
  powerOnRailMap: Map<string, NonNullable<BringupPowerOnModelLike['rails']>[number]>,
): {
  nominalV: number | null;
  minV: number | null;
  maxV: number | null;
  targetStatus: BringupTargetStatus;
  voltageBasis: string;
} {
  const policySpec = policy?.operatingConditions?.railVoltages?.[net];
  if (policySpec && Number.isFinite(policySpec.nom) && policySpec.nom > 0) {
    const nom = round3(policySpec.nom);
    const min =
      typeof policySpec.min === 'number' && Number.isFinite(policySpec.min)
        ? round3(policySpec.min)
        : round3(nom * 0.95);
    const max =
      typeof policySpec.max === 'number' && Number.isFinite(policySpec.max)
        ? round3(policySpec.max)
        : round3(nom * 1.05);
    return {
      nominalV: nom,
      minV: min,
      maxV: max,
      targetStatus: 'SPECIFIED',
      voltageBasis: '策略工况声明 (operatingConditions.railVoltages)',
    };
  }

  const derived = derivedMap.get(net);
  if (derived && Number.isFinite(derived.voltageV) && derived.voltageV > 0) {
    const nom = round3(derived.voltageV);
    const hasBand =
      typeof derived.minV === 'number' &&
      typeof derived.maxV === 'number' &&
      Number.isFinite(derived.minV) &&
      Number.isFinite(derived.maxV) &&
      derived.maxV > derived.minV;
    const min = hasBand ? round3(derived.minV!) : round3(nom * 0.95);
    const max = hasBand ? round3(derived.maxV!) : round3(nom * 1.05);
    return {
      nominalV: nom,
      minV: min,
      maxV: max,
      targetStatus: 'SPECIFIED',
      voltageBasis: hasBand
        ? (derived.basis || '器件稳压公式/分压推导')
        : `${derived.basis || '器件稳压推导'}（点估计附 ±5% 参考窗口）`,
    };
  }

  const pom = powerOnRailMap.get(net);
  if (pom && typeof pom.voltageV === 'number' && Number.isFinite(pom.voltageV) && pom.voltageV > 0) {
    const nom = round3(pom.voltageV);
    const hasBand =
      typeof pom.minV === 'number' &&
      typeof pom.maxV === 'number' &&
      Number.isFinite(pom.minV) &&
      Number.isFinite(pom.maxV) &&
      pom.maxV > pom.minV;
    const min = hasBand ? round3(pom.minV!) : round3(nom * 0.95);
    const max = hasBand ? round3(pom.maxV!) : round3(nom * 1.05);
    return {
      nominalV: nom,
      minV: min,
      maxV: max,
      targetStatus: 'SPECIFIED',
      voltageBasis: hasBand
        ? (pom.basis || '虚拟上电模型推导')
        : `${pom.basis || '虚拟上电模型推导'}（附 ±5% 参考窗口）`,
    };
  }

  const parsed = parseBringupRailVoltage(net);
  if (parsed !== null && Number.isFinite(parsed) && parsed > 0) {
    const nom = round3(parsed);
    return {
      nominalV: nom,
      minV: round3(nom * 0.95),
      maxV: round3(nom * 1.05),
      targetStatus: 'SPECIFIED',
      voltageBasis: '经验参考 ±5%（由网络名推断，未查器件手册容差）',
    };
  }

  return {
    nominalV: null,
    minV: null,
    maxV: null,
    targetStatus: 'UNSPECIFIED',
    voltageBasis: '未知标称电压（缺少规格书或工况声明，录入实测后仅记 MANUAL 人工复核）',
  };
}

function buildBoardPlan(
  boardSnap: BringupSnapshotLike,
  boardId: string,
  boardName: string,
  boardFindings: ReadonlyArray<BringupFindingLike>,
  options: {
    derivedRails?: ReadonlyArray<BringupDerivedRailLike>;
    powerOnModel?: BringupPowerOnModelLike | null;
    policy?: BringupPolicyLike | null;
  },
): BoardBringupPlan {
  const coverageWarnings: string[] = [];
  const topologyWarnings: string[] = [];

  const isGerberOnly =
    boardSnap.sourceProvenance?.format === 'gerber' ||
    ((boardSnap.components?.length ?? 0) === 0 &&
      (boardSnap.nets?.length ?? 0) === 0 &&
      Boolean(boardSnap.gerberData));

  if (isGerberOnly) {
    return {
      boardId,
      boardName,
      status: 'UNKNOWN',
      statusReason: '当前输入为独立 Gerber/光绘包（无原理图器件与网表），无法生成电气上电点测工单。',
      coordinateStatus: 'UNKNOWN',
      topologySource: 'none',
      topologyWarnings,
      coverageWarnings: ['独立 Gerber 不含电气网表与元件参数，须打开原理图/工程文件 (.epro2/.eprj3) 生成点测工单。'],
      rails: [],
      topologyEdges: [],
      items: [],
      findings: [...boardFindings],
    };
  }

  const components = boardSnap.components ?? [];
  const nets = boardSnap.nets ?? [];
  if (components.length === 0 && nets.length === 0) {
    return {
      boardId,
      boardName,
      status: 'UNKNOWN',
      statusReason: '当前快照无元件与网表数据，无法生成上电点测工单。',
      coordinateStatus: 'UNKNOWN',
      topologySource: 'none',
      topologyWarnings,
      coverageWarnings: ['快照为空，请先完成原理图/工程扫描。'],
      rails: [],
      topologyEdges: [],
      items: [],
      findings: [...boardFindings],
    };
  }

  if (boardSnap.netlistSource === 'canvas_fallback') {
    coverageWarnings.push('当前网表源为 canvas_fallback（降级解析），网络连通性可能不完整，上电前务必对照原理图人工复核。');
  }

  const padIndex = createPadRankerIndex(boardSnap);
  const boardCoordStatus: BringupCoordinateStatus = padIndex.hasPcbPads ? 'EXACT' : 'UNKNOWN';
  if (!padIndex.hasPcbPads) {
    coverageWarnings.push('当前快照缺少 PCB 焊盘坐标数据，所有测点坐标诚实标注为 UNKNOWN，仅提供原理图推荐位号与引脚。');
  }

  // Build quick net -> connected components map
  const compByDes = new Map<string, BringupSnapshotComponent>();
  const netToComps = new Map<string, BringupSnapshotComponent[]>();
  const addNetComp = (net: string, comp: BringupSnapshotComponent) => {
    const clean = net.trim();
    if (!clean) return;
    let list = netToComps.get(clean);
    if (!list) {
      list = [];
      netToComps.set(clean, list);
    }
    if (!list.includes(comp)) list.push(comp);
  };

  for (const c of components) {
    if (!c.designator) continue;
    compByDes.set(c.designator.trim().toUpperCase(), c);
    for (const p of c.pins ?? []) {
      if (p.net) addNetComp(p.net, c);
    }
  }
  for (const n of nets) {
    for (const p of n.pins ?? []) {
      const c = compByDes.get(p.designator.trim().toUpperCase());
      if (c) addNetComp(n.name, c);
    }
  }

  const grounds = resolveGroundNets(boardSnap);
  const derivedMap = new Map<string, BringupDerivedRailLike>();
  for (const dr of options.derivedRails ?? []) {
    if (dr.net?.trim()) derivedMap.set(dr.net.trim(), dr);
  }
  const powerOnRailMap = new Map<string, NonNullable<BringupPowerOnModelLike['rails']>[number]>();
  for (const pr of options.powerOnModel?.rails ?? []) {
    if (pr.net?.trim()) powerOnRailMap.set(pr.net.trim(), pr);
  }

  // 1. Discover power rails on this board (strictly scoped to this board's nets/components)
  const boardNetNames = new Set<string>();
  for (const n of nets) {
    if (n.name?.trim()) boardNetNames.add(n.name.trim());
  }
  for (const c of components) {
    for (const p of c.pins ?? []) {
      if (p.net?.trim()) boardNetNames.add(p.net.trim());
    }
  }

  const railNetSet = new Set<string>();
  for (const pr of options.powerOnModel?.rails ?? []) {
    const n = pr.net?.trim();
    if (n && !isGroundNet(n) && (boardNetNames.size === 0 || boardNetNames.has(n))) {
      railNetSet.add(n);
    }
  }
  for (const dr of options.derivedRails ?? []) {
    const n = dr.net?.trim();
    if (n && !isGroundNet(n) && boardNetNames.has(n)) {
      railNetSet.add(n);
    }
  }
  for (const n of boardNetNames) {
    if (isReturnNet(n)) continue;
    if (isBringupPowerRailNet(n)) railNetSet.add(n);
  }
  // Also catch unnamed/custom rails connected to IC positive power pins (e.g. VCC_AUX, PWR_A)
  for (const c of components) {
    const cls = toClassifierComp(c);
    if (!isPopulated(cls) || !isIcOrActive(cls)) continue;
    for (const p of c.pins ?? []) {
      const n = (p.net ?? '').trim();
      if (!n || isGroundNet(n)) continue;
      if (
        POSITIVE_POWER_PIN_RE.test(p.name.trim()) &&
        !I2C_NET_RE.test(n) &&
        !RESET_PIN_OR_NET_RE.test(n) &&
        !BOOT_DEBUG_NET_RE.test(n) &&
        !UART_NET_RE.test(n) &&
        !SPI_NET_RE.test(n) &&
        !USB_DATA_NET_RE.test(n) &&
        !/^(?:n?\$|net[_-]?\d+|unconnected)/i.test(n)
      ) {
        railNetSet.add(n);
      }
    }
  }

  const railResolved = new Map<string, ReturnType<typeof resolveRailVoltage>>();
  for (const rNet of railNetSet) {
    railResolved.set(rNet, resolveRailVoltage(rNet, options.policy, derivedMap, powerOnRailMap));
  }

  // 2. Reconstruct power-tree directed edges (upstream rail -> downstream rail)
  const edges: BringupPowerTopologyEdge[] = [];
  const undirected = new Set<string>();
  for (const c of components) {
    if (!isTwoPinDiode(toClassifierComp(c))) continue;
    const pins = c.pins ?? [];
    if (!pins.some(p => /^(?:a|anode|\+)$/i.test(p.name.trim())) || !pins.some(p => /^(?:k|c|cathode|-)$/i.test(p.name.trim()))) {
      undirected.add(c.designator.toUpperCase());
      const nets = pins.map(p => p.net.trim()).filter(n => railNetSet.has(n));
      if (nets.length === 2) topologyWarnings.push(c.designator + ' 连接 ' + nets.join(' ↔ ') + '，极性待确认。');
    }
  }
  const edgeKeys = new Set<string>();
  const addEdge = (fromRail: string, toRail: string, viaDesignator: string, viaKind: 'regulator' | 'bridge') => {
    if (undirected.has(viaDesignator.toUpperCase())) return;
    if (!fromRail || !toRail || fromRail === toRail) return;
    if (!railNetSet.has(fromRail) || !railNetSet.has(toRail)) return;
    const key = `${fromRail}->${toRail}@${viaDesignator.toUpperCase()}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ fromRail, toRail, viaDesignator, viaKind });
  };

  let topologySource: BoardBringupPlan['topologySource'] = 'offline_reconstructed';

  // 2a. Consume powerOnModel edges if provided (single-board)
  if (options.powerOnModel?.edges?.length && options.powerOnModel.rails?.length) {
    topologySource = 'power_on_model';
    const railIdToNet = new Map<string, string>();
    for (const r of options.powerOnModel.rails) railIdToNet.set(r.id, r.net);
    const nodeById = new Map<string, { designator: string; category: string }>();
    for (const nd of options.powerOnModel.nodes ?? []) {
      nodeById.set(nd.id, { designator: nd.designator, category: nd.category });
    }
    const incomingToNode = new Map<string, string[]>();
    const outgoingFromNode = new Map<string, string[]>();
    for (const e of options.powerOnModel.edges) {
      if (e.kind !== 'power_flow') continue;
      if (railIdToNet.has(e.fromId) && nodeById.has(e.toId)) {
        const list = incomingToNode.get(e.toId) ?? [];
        list.push(railIdToNet.get(e.fromId)!);
        incomingToNode.set(e.toId, list);
      } else if (nodeById.has(e.fromId) && railIdToNet.has(e.toId)) {
        const list = outgoingFromNode.get(e.fromId) ?? [];
        list.push(railIdToNet.get(e.toId)!);
        outgoingFromNode.set(e.fromId, list);
      }
    }
    for (const [nodeId, ins] of incomingToNode.entries()) {
      const outs = outgoingFromNode.get(nodeId) ?? [];
      const nd = nodeById.get(nodeId);
      if (!nd || outs.length === 0) continue;
      const viaKind = nd.category === 'regulator' ? 'regulator' : 'bridge';
      for (const fromRail of ins) {
        for (const toRail of outs) {
          addEdge(fromRail, toRail, nd.designator, viaKind);
        }
      }
    }
  }

  // 2b. Offline deterministic topology reconstruction (essential for multi-board & offline HTML)
  const sourceRailSet = new Set<string>();
  for (const c of components) {
    if (!isSourceConnector(c)) continue;
    for (const p of c.pins ?? []) {
      const n = (p.net ?? '').trim();
      if (n && railNetSet.has(n)) sourceRailSet.add(n);
    }
  }
  for (const rNet of railNetSet) {
    if (/^(?:\+)?(?:vbus|vusb|vin|v_in|vbat|dc_?in|pwr_?in|12v_?in|24v_?in|5v_?in)/i.test(rNet)) {
      sourceRailSet.add(rNet);
    }
  }

  for (const c of components) {
    const cls = toClassifierComp(c);
    if (!isPopulated(cls)) continue;

    if (isRegulatorComponent(c)) {
      const inRails = new Set<string>();
      const outRails = new Set<string>();
      const otherRails = new Set<string>();
      for (const p of c.pins ?? []) {
        const n = (p.net ?? '').trim();
        if (!n || !railNetSet.has(n)) continue;
        const pn = p.name.trim();
        if (VIN_PIN_RE.test(pn)) inRails.add(n);
        else if (VOUT_PIN_RE.test(pn)) outRails.add(n);
        else otherRails.add(n);
      }
      // If regulator drives an inductor/SW node -> follow 1 hop through inductor to output rail
      const swPin = (c.pins ?? []).find((p) => /^(?:sw\d*|lx\d*|ph\d*)$/i.test(p.name.trim()) && p.net);
      if (swPin?.net && !railNetSet.has(swPin.net.trim())) {
        const swPeers = netToComps.get(swPin.net.trim()) ?? [];
        for (const peer of swPeers) {
          if (peer === c || !isInductorOrBead(toClassifierComp(peer))) continue;
          for (const pp of peer.pins ?? []) {
            const pNet = (pp.net ?? '').trim();
            if (pNet && pNet !== swPin.net.trim() && railNetSet.has(pNet)) {
              outRails.add(pNet);
            }
          }
        }
      }
      // Fallback: if 2 distinct rails touch a regulator with unlabeled pins, higher voltage -> lower voltage
      if (inRails.size === 0 || outRails.size === 0) {
        const touched = Array.from(new Set([...inRails, ...outRails, ...otherRails]));
        if (touched.length === 2) {
          const [a, b] = touched;
          const va = railResolved.get(a)?.nominalV;
          const vb = railResolved.get(b)?.nominalV;
          if (va !== null && va !== undefined && vb !== null && vb !== undefined && va !== vb) {
            if (va > vb) {
              inRails.add(a);
              outRails.add(b);
            } else {
              inRails.add(b);
              outRails.add(a);
            }
          } else if (sourceRailSet.has(a) && !sourceRailSet.has(b)) {
            inRails.add(a);
            outRails.add(b);
          } else if (sourceRailSet.has(b) && !sourceRailSet.has(a)) {
            inRails.add(b);
            outRails.add(a);
          }
        }
      }
      for (const fromRail of inRails) {
        for (const toRail of outRails) {
          addEdge(fromRail, toRail, c.designator, 'regulator');
        }
      }
      continue;
    }

    if (isSeriesBridgeComponent(c)) {
      const touched = Array.from(
        new Set(
          (c.pins ?? [])
            .map((p) => (p.net ?? '').trim())
            .filter((n) => n && railNetSet.has(n)),
        ),
      );
      if (touched.length === 2) {
        const [a, b] = touched;
        // For diodes, respect anode -> cathode pin naming when present
        if (isTwoPinDiode(toClassifierComp(c))) {
          const anodePin = (c.pins ?? []).find((p) => /^(?:a|anode|\+)$/i.test(p.name.trim()));
          const cathodePin = (c.pins ?? []).find((p) => /^(?:k|c|cathode|-)$/i.test(p.name.trim()));
          const aNet = anodePin?.net?.trim();
          const kNet = cathodePin?.net?.trim();
          if (aNet && kNet && aNet !== kNet && railNetSet.has(aNet) && railNetSet.has(kNet)) {
            addEdge(aNet, kNet, c.designator, 'bridge');
            continue;
          }
        }
        if (undirected.has(c.designator.toUpperCase())) continue;
        const aIsSrc = sourceRailSet.has(a);
        const bIsSrc = sourceRailSet.has(b);
        const va = railResolved.get(a)?.nominalV ?? null;
        const vb = railResolved.get(b)?.nominalV ?? null;
        if (aIsSrc && !bIsSrc) {
          addEdge(a, b, c.designator, 'bridge');
        } else if (bIsSrc && !aIsSrc) {
          addEdge(b, a, c.designator, 'bridge');
        } else if (va !== null && vb !== null && va !== vb) {
          addEdge(va > vb ? a : b, va > vb ? b : a, c.designator, 'bridge');
        } else {
          // Prefer VBUS/VIN -> VCC/VDD naming heuristic
          const rankName = (n: string) =>
            /vbus|vin|vbat|in$/i.test(n) ? 0 : /sys|main|pwr/i.test(n) ? 1 : 2;
          const ra = rankName(a);
          const rb = rankName(b);
          if (ra < rb) addEdge(a, b, c.designator, 'bridge');
          else if (rb < ra) addEdge(b, a, c.designator, 'bridge');
        }
      }
    }
  }

  // 3. Kahn topological sort of power rails
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const rNet of railNetSet) {
    inDegree.set(rNet, 0);
    adj.set(rNet, []);
  }
  for (const e of edges) {
    const list = adj.get(e.fromRail)!;
    if (!list.includes(e.toRail)) {
      list.push(e.toRail);
      inDegree.set(e.toRail, (inDegree.get(e.toRail) ?? 0) + 1);
    }
  }

  const compareRails = (a: string, b: string): number => {
    const aSrc = sourceRailSet.has(a) || powerOnRailMap.get(a)?.role === 'input' ? 0 : 1;
    const bSrc = sourceRailSet.has(b) || powerOnRailMap.get(b)?.role === 'input' ? 0 : 1;
    if (aSrc !== bSrc) return aSrc - bSrc;
    const va = railResolved.get(a)?.nominalV;
    const vb = railResolved.get(b)?.nominalV;
    if (va !== null && va !== undefined && vb !== null && vb !== undefined && va !== vb) {
      return vb - va; // higher voltage upstream first
    }
    if (va !== null && va !== undefined && (vb === null || vb === undefined)) return -1;
    if ((va === null || va === undefined) && vb !== null && vb !== undefined) return 1;
    return a.localeCompare(b, 'en', { numeric: true });
  };

  const orderedRails: string[] = [];
  const queue = Array.from(railNetSet)
    .filter((r) => (inDegree.get(r) ?? 0) === 0)
    .sort(compareRails);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    orderedRails.push(cur);
    const nexts = (adj.get(cur) ?? []).slice().sort(compareRails);
    for (const nxt of nexts) {
      const deg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, deg);
      if (deg === 0) {
        queue.push(nxt);
        queue.sort(compareRails);
      }
    }
  }

  if (orderedRails.length < railNetSet.size) {
    const remaining = Array.from(railNetSet)
      .filter((r) => !orderedRails.includes(r))
      .sort(compareRails);
    topologyWarnings.push(
      `电源拓扑检测到回环或双向桥接（涉及：${remaining.join(', ')}），已按标称电压降序确定性打破回边排列。`,
    );
    orderedRails.push(...remaining);
  }

  // Pre-index findings by net & designator for fast attachment
  const findingMeta = boardFindings.map((f, idx) => ({
    key: makeFindingKey(f, idx),
    finding: f,
    desUpper: new Set(f.designators.map((d) => d.toUpperCase())),
    netSet: new Set(f.nets.map((n) => n.trim())),
  }));

  const findRelated = (targetNet?: string, targetDes?: ReadonlyArray<string>) => {
    const keys: string[] = [];
    const rules = new Set<string>();
    const desSet = new Set((targetDes ?? []).map((d) => d.toUpperCase()));
    for (const fm of findingMeta) {
      const hitNet = targetNet ? fm.netSet.has(targetNet) : false;
      const hitDes = targetDes ? targetDes.some((d) => fm.desUpper.has(d.toUpperCase())) : false;
      const hitRev = targetNet ? false : Array.from(desSet).some((d) => fm.desUpper.has(d));
      if (hitNet || hitDes || hitRev) {
        keys.push(fm.key);
        rules.add(fm.finding.ruleId);
      }
    }
    return { keys, rules: Array.from(rules) };
  };

  const usbPorts = components.filter(c => isUsbCPort(toClassifierComp(c)));
  const ccFindings = boardFindings.filter(f => f.ruleId === 'PROTO-USBC-CC-PULLDOWN');
  const ccFault = (c: BringupSnapshotComponent) => ccFindings.some(f =>
    (f.conclusion === 'FAIL' || f.conclusion === 'RISK') && f.designators.includes(c.designator));

  // 4. Build BringupRailSummary list
  const rails: BringupRailSummary[] = orderedRails.map((net, idx) => {
    const resolved = railResolved.get(net)!;
    const compsOnNet = netToComps.get(net) ?? [];
    const returnGroundNet = grounds.pick(net, compsOnNet);
    if (!returnGroundNet) coverageWarnings.push(net + ' 缺少唯一同域去耦回路或可定位参考地焊盘，待确认。');
    const connectedDesignators = compsOnNet.map((c) => c.designator).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const decouplingCapCount = compsOnNet.filter((c) => {
      const cls = toClassifierComp(c);
      if (!isCapacitor(cls) || !isPopulated(cls)) return false;
      return (c.pins ?? []).some((p) => p.net && isReturnNet(p.net));
    }).length;

    const incomingEdges = edges.filter((e) => e.toRail === net);
    const upstreamRails = Array.from(new Set(incomingEdges.map((e) => e.fromRail)));
    const upstreamComponents = Array.from(
      new Set(incomingEdges.filter((e) => e.viaKind === 'regulator').map((e) => e.viaDesignator)),
    );
    const bridgeComponents = Array.from(
      new Set(incomingEdges.filter((e) => e.viaKind === 'bridge').map((e) => e.viaDesignator)),
    );

    const role: BringupRailSummary['role'] =
      incomingEdges.length > 0
        ? 'regulated'
        : sourceRailSet.has(net) || powerOnRailMap.get(net)?.role === 'input'
          ? 'input'
          : resolved.nominalV !== null
            ? 'regulated'
            : 'unknown';

    const isLowResistanceCoreRail =
      (resolved.nominalV !== null && resolved.nominalV <= 1.2) ||
      (resolved.nominalV === null && LOW_RES_CORE_RAIL_RE.test(net));

    const affectedPorts = usbPorts.filter(c => ccFault(c) &&
      c.pins?.some(p => /^vbus/i.test(p.name.trim()) && p.net.trim() === net)).map(c => c.designator);
    const vbusCcWarning = affectedPorts.length || powerOnRailMap.get(net)?.vbusBlocked
      ? (affectedPorts.join(' / ') || net) + ' 的 USB-C 端接存在风险，先核实该口 CC、角色和独立供电路径。'
      : undefined;

    return {
      net,
      returnGroundNet,
      topologyRank: idx + 1,
      role,
      nominalV: resolved.nominalV,
      minV: resolved.minV,
      maxV: resolved.maxV,
      targetStatus: resolved.targetStatus,
      voltageBasis: resolved.voltageBasis,
      isLowResistanceCoreRail,
      upstreamRails,
      upstreamComponents,
      bridgeComponents,
      decouplingCapCount,
      connectedDesignators,
      ...(vbusCcWarning ? { vbusCcWarning } : {}),
    };
  });

  const items: BringupCheckItem[] = [];

  // ======================== STAGE 0: 断电外观与蜂鸣档测短路 ========================
  let s0Order = 1;
  const prePowerFindingMeta = findingMeta.filter(
    (fm) => PRE_POWER_CRITICAL_RULES.has(fm.finding.ruleId) || fm.finding.severity === 'critical',
  );
  const visualDes = Array.from(new Set(prePowerFindingMeta.flatMap((fm) => fm.finding.designators))).slice(0, 12);
  const visualCautions: string[] = [
    '确认所有极性器件（二极管、钽/电解电容、IC 一脚方向、电源接口）与丝印极性一致，无连锡/立碑/错料。',
  ];
  if (prePowerFindingMeta.length > 0) {
    visualCautions.push(
      `本板存在 ${prePowerFindingMeta.length} 项上电前高危静态告警（${Array.from(new Set(prePowerFindingMeta.map((fm) => fm.finding.ruleId))).slice(0, 4).join(', ')}），务必在通电前核查消除。`,
    );
  }
  items.push({
    id: `${boardId}::s0::visual`,
    boardId,
    stage: 0,
    order: s0Order++,
    kind: 'visual_check',
    title: '断电外观与极性/焊接目检',
    subtitle: '上电前先目视排查连锡、极性反接、漏贴与高危静态告警',
    designators: visualDes,
    targetStatus: 'UNSPECIFIED',
    targetSummary: '无连锡、无极性反接、无明显焊接缺陷（人工勾选）',
    thresholds: { unit: 'check' },
    cautionNotes: visualCautions,
    coordinateStatus: boardCoordStatus,
    recommendedPads: [],
    bestPad: null,
    relatedFindingKeys: prePowerFindingMeta.map((fm) => fm.key),
    relatedRuleIds: Array.from(new Set(prePowerFindingMeta.map((fm) => fm.finding.ruleId))),
  });

  for (const rail of rails) {
    const padResult = rankProbePadsForNet(rail.net, boardSnap, { index: padIndex, maxCandidates: 3 });
    const rel = findRelated(rail.net, [...rail.upstreamComponents, ...rail.bridgeComponents]);
    const lowResWarn = rail.isLowResistanceCoreRail
      ? `低阻核轨防误判警示：${rail.net}${rail.nominalV !== null ? ` (${rail.nominalV}V)` : ''} 属于 <=1.2V 低压核心轨，正常冷态对地阻值可能仅数欧姆至十几欧姆，万用表蜂鸣档（<30~50Ω）极易误报短路！请改用电阻档读数并核对正常低阻范围。`
      : undefined;

    const cautions: string[] = [
      `黑表笔接参考地 ${rail.returnGroundNet}，红表笔点测 ${rail.net} 推荐焊盘（待去耦电容充电读数稳定后再记录）。`,
    ];
    if (rail.returnGroundNet !== grounds.primaryGnd) {
      cautions.push(`注意隔离地域：${rail.net} 须相对隔离参考地 ${rail.returnGroundNet} 测量，禁止跨隔离栅接主地。`);
    }
    if (padResult.bestPad?.probeWarning === 'FINE_PITCH_AVOID') {
      cautions.push('该轨仅匹配到密脚 IC 兜底焊盘，点测时务必防表笔打滑短接相邻引脚。');
    }

    items.push({
      id: `${boardId}::s0::rail::${slugifyId(rail.net)}`,
      boardId,
      stage: 0,
      order: s0Order++,
      kind: 'rail_short_check',
      title: `${rail.net} 对 ${rail.returnGroundNet} 断电测短路`,
      subtitle: rail.isLowResistanceCoreRail
        ? `低阻核轨 (${rail.nominalV !== null ? `${rail.nominalV}V` : '<=1.2V'}) · 建议电阻档精确读数`
        : `常规电源轨 (${rail.nominalV !== null ? `${rail.nominalV}V` : '电压未知'}) · 蜂鸣档/电阻档核对无短路`,
      net: rail.net,
      referenceNet: rail.returnGroundNet || undefined,
      designators: rail.connectedDesignators.slice(0, 12),
      targetStatus: 'SPECIFIED',
      targetSummary: rail.isLowResistanceCoreRail
        ? '电阻档读数 >= 20Ω 自动 PASS；0.5~20Ω 标 MANUAL 人工复核；< 0.5Ω 判 FAIL'
        : '蜂鸣档无长鸣且对地阻值 >= 10Ω（< 10Ω 判 FAIL 短路）',
      thresholds: rail.isLowResistanceCoreRail
        ? {
            unit: 'Ω',
            shortThresholdOhm: 0.5,
            manualBandMaxOhm: 20,
            toleranceBasis: '低阻核轨防误判分段阈值（<0.5Ω 死短路，0.5~20Ω 人工复核，>=20Ω 正常）',
          }
        : {
            unit: 'Ω',
            shortThresholdOhm: 10,
            toleranceBasis: '常规电源轨断电防短路阈值 (>=10Ω)',
          },
      isLowResistanceCoreRail: rail.isLowResistanceCoreRail,
      ...(lowResWarn ? { lowResistanceWarning: lowResWarn } : {}),
      cautionNotes: cautions,
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // ======================== STAGE 1: 限流上电按电源树拓扑序测轨压 ========================
  let s1Order = 1;
  for (const rail of rails) {
    const padResult = rankProbePadsForNet(rail.net, boardSnap, { index: padIndex, maxCandidates: 3 });
    const rel = findRelated(rail.net, [...rail.upstreamComponents, ...rail.bridgeComponents]);

    const currentLimitAdvice =
      rail.upstreamRails.length === 0
        ? `拓扑第 ${rail.topologyRank} 级（输入源轨）：实验室可调电源先设输出 ${rail.nominalV !== null ? `${rail.nominalV}V` : '目标输入电压'}、限流 100~200mA 后上电，观察无恒流保护（CC）与异常发热再测压。`
        : `拓扑第 ${rail.topologyRank} 级（下游稳压轨）：确认上游轨 ${rail.upstreamRails.join(', ')} 电压正常后再测 ${rail.net}（经 ${[...rail.upstreamComponents, ...rail.bridgeComponents].join(', ') || '上游器件'}）。`;

    const cautions: string[] = [];
    if (rail.vbusCcWarning) cautions.push(rail.vbusCcWarning);
    if (rail.targetStatus === 'UNSPECIFIED') {
      cautions.push('该轨缺少明确目标电压与容差定义，录入实测电压后系统将诚实标注为 MANUAL（人工复核），不会瞎判 PASS/FAIL。');
    }
    if (padResult.bestPad?.probeWarning === 'FINE_PITCH_AVOID') {
      cautions.push('通电测量密脚 IC 焊盘极易打滑烧板，建议优先寻找同网测试点或外围无源元件端头。');
    }

    const targetSummary =
      rail.targetStatus === 'SPECIFIED' && rail.nominalV !== null && rail.minV !== null && rail.maxV !== null
        ? `目标 ${rail.nominalV}V（允许 ${rail.minV}V ~ ${rail.maxV}V）`
        : '目标电压未指定（录入后判 MANUAL 人工复核）';

    items.push({
      id: `${boardId}::s1::rail::${slugifyId(rail.net)}`,
      boardId,
      stage: 1,
      order: s1Order++,
      kind: 'rail_voltage_check',
      title: `[#${rail.topologyRank}] ${rail.net} 轨压点测`,
      subtitle:
        rail.upstreamRails.length > 0
          ? `上游 ${rail.upstreamRails.join(' + ')} → ${[...rail.upstreamComponents, ...rail.bridgeComponents].join(', ') || '转换'} → ${rail.net}（参考地 ${rail.returnGroundNet}）`
          : `电源输入级轨（参考地 ${rail.returnGroundNet}）`,
      net: rail.net,
      referenceNet: rail.returnGroundNet || undefined,
      designators: Array.from(new Set([...rail.upstreamComponents, ...rail.bridgeComponents, ...rail.connectedDesignators])).slice(0, 12),
      targetStatus: rail.targetStatus,
      targetSummary,
      thresholds: {
        unit: 'V',
        nominal: rail.nominalV,
        min: rail.minV,
        max: rail.maxV,
        toleranceBasis: rail.voltageBasis,
      },
      isLowResistanceCoreRail: rail.isLowResistanceCoreRail,
      currentLimitAdvice,
      cautionNotes: cautions,
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // ======================== STAGE 2: 晶振 / 复位 / 通信接口核对 ========================
  let s2Order = 1;
  const railNominalMap = new Map<string, number>();
  for (const r of rails) {
    if (r.nominalV !== null) railNominalMap.set(r.net, r.nominalV);
  }

  // 2.1 Clocks / Crystals
  // Frequency in a part description can be the MCU rating. Require a clock endpoint.
  const clockSignal = /(?:^|[^a-z0-9])(?:OSC(?:IN|OUT)?|XTAL|HSE|LSE|MCO|(?:B|M|F|S|H|P|R|TX|RX|SYS)?CLK|CLOCK|SCK|SCL|XIN|XOUT)[0-9]*(?:$|[^a-z0-9])/i;
  const crystals = components
    .filter((c) => isPopulated(toClassifierComp(c)) && isCrystalOrOscillator(toClassifierComp(c)))
    .sort((a, b) => a.designator.localeCompare(b.designator, 'en', { numeric: true }));

  const sourceNets = new Set(crystals.filter(c => hasOscillatorIdentity(toClassifierComp(c)))
    .flatMap(c => (c.pins ?? []).map(p => p.net?.trim())));
  for (const xtal of crystals) {
    const isSource = hasOscillatorIdentity(toClassifierComp(xtal));
    const sigNets = Array.from(
      new Set(
        (xtal.pins ?? [])
          .filter((p) => clockSignal.test(p.net ?? '') ||
            (clockSignal.test(p.name ?? '') && !/(?:^|[_-])(?:LED|KEY|BUTTON|BTN|GPIO)[0-9]*(?:$|[_-])/i.test(p.net ?? '')))
          .map((p) => (p.net ?? '').trim())
          .filter((n) => n && !isGroundNet(n) && !railNetSet.has(n)),
      ),
    );
    // A dedicated source already covers this controller. Bus checks follow below.
    if (!sigNets.length || (!isSource && sigNets.some(n => sourceNets.has(n)))) continue;
    const primaryNet = sigNets[0];
    const padResult = primaryNet
      ? rankProbePadsForNet(primaryNet, boardSnap, { index: padIndex, maxCandidates: 3 })
      : { net: '', coordinateStatus: boardCoordStatus as BringupCoordinateStatus, candidates: [], bestPad: null };

    const loadCaps: string[] = [];
    for (const sNet of sigNets) {
      for (const peer of netToComps.get(sNet) ?? []) {
        if (peer !== xtal && isCapacitor(toClassifierComp(peer))) {
          loadCaps.push(peer.designator);
        }
      }
    }
    const uniqueCaps = Array.from(new Set(loadCaps));
    // A controller's rated speed is not a nominal crystal or bus frequency.
    const freq = isSource
      ? extractFrequencyMhz(xtal) : { nominalMhz: null, rawLabel: null };
    const rel = findRelated(primaryNet, [xtal.designator, ...uniqueCaps]);

    const hasFreqTarget = freq.nominalMhz !== null;
    items.push({
      id: `${boardId}::s2::clock::${slugifyId(xtal.designator)}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'clock_check',
      title: `晶振/时钟 ${xtal.designator}${freq.rawLabel ? ` (${freq.rawLabel})` : ''} 起振核对`,
      subtitle: primaryNet
        ? `信号网络 ${sigNets.join(' / ')}${uniqueCaps.length ? ` · 负载电容 ${uniqueCaps.join(', ')}` : ' · 未检测到对地负载电容'}`
        : '未解析到晶振信号网络',
      ...(primaryNet ? { net: primaryNet } : {}),
      referenceNet: grounds.primaryGnd,
      designators: [xtal.designator, ...uniqueCaps],
      targetStatus: hasFreqTarget ? 'SPECIFIED' : 'UNSPECIFIED',
      targetSummary: hasFreqTarget
        ? `示波器 10x 探头测得频率约 ${freq.nominalMhz} MHz（±5%）且波形稳定`
        : '频率未标注（示波器 10x 探头核对起振，录入后判 MANUAL）',
      thresholds: hasFreqTarget
        ? {
            unit: 'MHz',
            nominal: freq.nominalMhz,
            min: round3(freq.nominalMhz! * 0.95),
            max: round3(freq.nominalMhz! * 1.05),
            toleranceBasis: '晶振标称频率粗测窗口 ±5%（精确频偏需频率计）',
          }
        : { unit: 'MHz', nominal: null, min: null, max: null, toleranceBasis: '元件未标注标称频率' },
      cautionNotes: [
        '测量无源晶振必须使用示波器 10x 探头轻触输出端（XTAL_OUT），1x 探头电容易压停起振。',
      ],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // 2.2 Reset / Boot / Debug nets
  const resetBootNets = Array.from(boardNetNames)
    .filter((n) => !isGroundNet(n) && !railNetSet.has(n) && (RESET_PIN_OR_NET_RE.test(n) || BOOT_DEBUG_NET_RE.test(n)))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

  for (const rbNet of resetBootNets) {
    const isReset = RESET_PIN_OR_NET_RE.test(rbNet);
    const padResult = rankProbePadsForNet(rbNet, boardSnap, { index: padIndex, maxCandidates: 3 });
    const peers = netToComps.get(rbNet) ?? [];
    const peerDes = peers.map((c) => c.designator);
    // Find pull-up rail if a resistor connects rbNet to a known positive rail
    let pullupRail: string | null = null;
    const pullResistors: string[] = [];
    for (const peer of peers) {
      if (!isResistor(toClassifierComp(peer)) || !isPopulated(toClassifierComp(peer))) continue;
      for (const pp of peer.pins ?? []) {
        const pn = (pp.net ?? '').trim();
        if (pn && pn !== rbNet && railNetSet.has(pn)) {
          pullupRail = pn;
          pullResistors.push(peer.designator);
        }
      }
    }
    const pullV = pullupRail ? (railNominalMap.get(pullupRail) ?? null) : null;
    const activeLowResetWithPullup = isReset && pullV !== null && /(?:n?rst|nrst|rst_n|reset_n|mclr)/i.test(rbNet);
    const rel = findRelated(rbNet, peerDes);

    items.push({
      id: `${boardId}::s2::reset::${slugifyId(rbNet)}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'reset_boot_check',
      title: `${isReset ? '复位链路' : '启动/调试引脚'} ${rbNet} 电平核对`,
      subtitle: pullupRail
        ? `上拉电阻 ${pullResistors.join(', ')} → ${pullupRail}${pullV !== null ? ` (${pullV}V)` : ''}`
        : `关联器件：${peerDes.slice(0, 6).join(', ') || '无'}`,
      net: rbNet,
      referenceNet: grounds.primaryGnd,
      designators: peerDes.slice(0, 12),
      targetStatus: activeLowResetWithPullup ? 'SPECIFIED' : 'UNSPECIFIED',
      targetSummary: activeLowResetWithPullup
        ? `释放态高电平 ${round2(pullV! * 0.7)}V ~ ${round2(pullV! * 1.05)}V（上拉至 ${pullupRail}）`
        : '未确定有效电平极性或上拉供电轨（实测后人工确认 MANUAL）',
      thresholds: activeLowResetWithPullup
        ? {
            unit: 'V',
            nominal: pullV,
            min: round2(pullV! * 0.7),
            max: round2(pullV! * 1.05),
            toleranceBasis: `低有效复位上拉轨 ${pullupRail} 释放高电平参考 (0.7×~1.05×)`,
          }
        : { unit: 'V', nominal: null, min: null, max: null, toleranceBasis: '极性/目标电平未声明' },
      cautionNotes: [
        isReset
          ? '确认复位按键未卡死、RC 延时正常且未持续拉低主控复位脚。'
          : '确认启动模式引脚（如 BOOT0）或 SWD/JTAG 调试接口电平未被异常拉偏或短路。',
      ],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // 2.3 I2C Bus
  const i2cNets = Array.from(boardNetNames)
    .filter((n) => !isGroundNet(n) && !railNetSet.has(n) && I2C_NET_RE.test(n))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

  for (const i2cNet of i2cNets) {
    const padResult = rankProbePadsForNet(i2cNet, boardSnap, { index: padIndex, maxCandidates: 3 });
    const peers = netToComps.get(i2cNet) ?? [];
    const peerDes = peers.map((c) => c.designator);
    let pullupRail: string | null = null;
    const pullupRes: string[] = [];
    for (const peer of peers) {
      if (!isResistor(toClassifierComp(peer)) || !isPopulated(toClassifierComp(peer))) continue;
      for (const pp of peer.pins ?? []) {
        const pn = (pp.net ?? '').trim();
        if (pn && pn !== i2cNet && railNetSet.has(pn)) {
          pullupRail = pn;
          pullupRes.push(peer.designator);
        }
      }
    }
    const rel = findRelated(i2cNet, peerDes);
    const missingPullup = rel.rules.includes('PROTO-I2C-MISSING-PULLUP') || !pullupRail;
    const pullV = pullupRail ? (railNominalMap.get(pullupRail) ?? null) : null;
    const hasTarget = !missingPullup && pullV !== null;

    items.push({
      id: `${boardId}::s2::i2c::${slugifyId(i2cNet)}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'i2c_check',
      title: `I2C 总线 ${i2cNet} 空闲电平核对`,
      subtitle: pullupRail
        ? `上拉 ${pullupRes.join(', ')} → ${pullupRail}${pullV !== null ? ` (${pullV}V)` : ''}`
        : '未检测到本板上拉电阻（需核对是否外置上拉或漏贴）',
      net: i2cNet,
      referenceNet: grounds.primaryGnd,
      designators: peerDes.slice(0, 12),
      targetStatus: hasTarget ? 'SPECIFIED' : 'UNSPECIFIED',
      targetSummary: hasTarget
        ? `空闲高电平 ${round2(pullV! * 0.85)}V ~ ${round2(pullV! * 1.05)}V（上拉轨 ${pullupRail}）`
        : '缺少明确本板上拉轨电压（录入实测电压后判 MANUAL 人工复核）',
      thresholds: hasTarget
        ? {
            unit: 'V',
            nominal: pullV,
            min: round2(pullV! * 0.85),
            max: round2(pullV! * 1.05),
            toleranceBasis: `I2C 空闲上拉轨 ${pullupRail} ±10% 窗口`,
          }
        : { unit: 'V', nominal: null, min: null, max: null, toleranceBasis: '缺少已确认上拉轨电压' },
      cautionNotes: [
        missingPullup
          ? '未确认本板有效上拉电阻，若测得总线悬空或 0V 请优先检查上拉电阻与从设备拉死问题。'
          : '空闲态 SDA/SCL 应稳定在高电平，若持续被拉低则排查从设备死锁或总线短路。',
      ],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // 2.4 USB / USB-C
  // Keep connector evidence separate, including on boards sharing VBUS.
  // Retain the net-only checklist when no receptacle is identified.
  for (const port of usbPorts.length ? usbPorts : [undefined]) {
    const portPins = port?.pins ?? [];
    const names = new Set(port ? portPins.filter(p => /^(?:cc[12]|d[pmn]\d*|d[+-])$/i.test(p.name.trim()))
      .map(p => p.net.trim()).filter(Boolean) : Array.from(boardNetNames).filter(n => USB_CC_NET_RE.test(n) || USB_DATA_NET_RE.test(n)));
    const usbNets = [...names].sort((a,b) => Number(USB_CC_NET_RE.test(b)) - Number(USB_CC_NET_RE.test(a)) || a.localeCompare(b));
    const primaryUsbNet = usbNets[0] || portPins.find(p => /^vbus/i.test(p.name) && p.net)?.net;
    if (!primaryUsbNet) continue;
    const padResult = rankProbePadsForNet(primaryUsbNet, boardSnap, { index: padIndex, maxCandidates: 3 });
    const usbPeers = port ? [port.designator] : Array.from(
      new Set(usbNets.flatMap(n => (netToComps.get(n) ?? []).map(c => c.designator))));
    const rel = findRelated(primaryUsbNet, usbPeers);
    const fault = port && ccFault(port);
    const uncertain = port && ccFindings.some(f => f.conclusion === 'UNKNOWN' && f.designators.includes(port.designator));
    const checkCc = port ? portPins.some(p => /^cc[12]$/i.test(p.name)) : usbNets.some(n => USB_CC_NET_RE.test(n));
    items.push({
      id: boardId + '::s2::usb::' + slugifyId(port?.designator ?? primaryUsbNet),
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'usb_check',
      title: 'USB 接口 ' + (port?.designator ?? '') + ' (' + usbNets.slice(0, 4).join(' / ') + ') 核对',
      subtitle: checkCc ? '核实此端口角色、独立 CC 路径和数据脚极性' : '核对 USB D+/D- 极性及短路',
      net: primaryUsbNet,
      referenceNet: grounds.primaryGnd,
      designators: usbPeers.slice(0, 12),
      targetStatus: 'UNSPECIFIED',
      targetSummary: fault ? '断电核实该受电口 CC1、CC2 是否各经独立 5.1kΩ 接地'
        : checkCc ? '按端口角色和控制器手册确认 CC 接法，复核适用的数据通路' : '核实数据脚无反接或对地短路',
      thresholds: { unit: 'check', toleranceBasis: 'USB 静态/枚举核对' },
      cautionNotes: [uncertain ? 'CC 证据不足，先核实端口角色、脚映射及装配，暂不改动端接。'
        : fault ? 'PROTO-USBC-CC-PULLDOWN 仅涉及本端口，请先复核共网和错值。'
        : '请按实际端口用途确认控制器配置与枚举要求。'],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // 2.5 UART / SPI / CAN / RS-485
  const uartNets = Array.from(boardNetNames)
    .filter((n) => !isGroundNet(n) && !railNetSet.has(n) && UART_NET_RE.test(n) && !CAN_RS485_NET_RE.test(n))
    .sort();
  if (uartNets.length > 0) {
    const primary = uartNets[0];
    const padResult = rankProbePadsForNet(primary, boardSnap, { index: padIndex, maxCandidates: 3 });
    const peers = Array.from(new Set(uartNets.flatMap((n) => (netToComps.get(n) ?? []).map((c) => c.designator))));
    const rel = findRelated(primary, peers);
    items.push({
      id: `${boardId}::s2::uart::${slugifyId(primary)}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'uart_check',
      title: `UART 串口 (${uartNets.slice(0, 4).join(' / ')}) 核对`,
      subtitle: '核对 TX/RX 收发交叉无冲突、空闲高电平与电平域匹配',
      net: primary,
      referenceNet: grounds.primaryGnd,
      designators: peers.slice(0, 12),
      targetStatus: 'UNSPECIFIED',
      targetSummary: '串口空闲态 TX 为逻辑高电平，收发回环/日志输出正常（人工复核）',
      thresholds: { unit: 'V', nominal: null, min: null, max: null, toleranceBasis: 'UART 逻辑域取决于主控供电' },
      cautionNotes: ['确认 TX↔RX 交叉连接且跨压域串口无 5V 倒灌 3.3V IO。'],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  const spiNets = Array.from(boardNetNames)
    .filter((n) => !isGroundNet(n) && !railNetSet.has(n) && SPI_NET_RE.test(n))
    .sort();
  if (spiNets.length > 0) {
    const primary = spiNets[0];
    const padResult = rankProbePadsForNet(primary, boardSnap, { index: padIndex, maxCandidates: 3 });
    const peers = Array.from(new Set(spiNets.flatMap((n) => (netToComps.get(n) ?? []).map((c) => c.designator))));
    const rel = findRelated(primary, peers);
    items.push({
      id: `${boardId}::s2::spi::${slugifyId(primary)}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'spi_check',
      title: `SPI 总线 (${spiNets.slice(0, 4).join(' / ')}) 核对`,
      subtitle: '核对片选 CS 空闲拉高、SCK/MOSI/MISO 连通与无片选冲突',
      net: primary,
      referenceNet: grounds.primaryGnd,
      designators: peers.slice(0, 12),
      targetStatus: 'UNSPECIFIED',
      targetSummary: '未通信时 CS 保持释放态，读取外设 ID/寄存器正常（人工复核）',
      thresholds: { unit: 'check', toleranceBasis: 'SPI 静态/通信核对' },
      cautionNotes: ['多从机共用 SPI 时确认各从机 CS 独立且未悬空。'],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  const canNets = Array.from(boardNetNames)
    .filter((n) => !isGroundNet(n) && !railNetSet.has(n) && CAN_RS485_NET_RE.test(n))
    .sort();
  const canXcvrs = components.filter((c) => CAN_RS485_IC_RE.test(`${c.partNumber ?? ''} ${c.displayName ?? ''}`));
  if (canNets.length > 0 || canXcvrs.length > 0) {
    const primary = canNets[0];
    const padResult = primary
      ? rankProbePadsForNet(primary, boardSnap, { index: padIndex, maxCandidates: 3 })
      : { net: '', coordinateStatus: boardCoordStatus, candidates: [], bestPad: null };
    const peers = Array.from(
      new Set([
        ...canXcvrs.map((c) => c.designator),
        ...canNets.flatMap((n) => (netToComps.get(n) ?? []).map((c) => c.designator)),
      ]),
    );
    const rel = findRelated(primary, peers);
    items.push({
      id: `${boardId}::s2::can_rs485::${slugifyId(primary || canXcvrs[0]?.designator || 'bus')}`,
      boardId,
      stage: 2,
      order: s2Order++,
      kind: 'can_rs485_check',
      title: `CAN / RS-485 差分总线 (${canNets.slice(0, 4).join(' / ') || canXcvrs[0]?.designator}) 核对`,
      subtitle: '核对 120Ω 终端电阻、隐性共模电平与收发器供电',
      ...(primary ? { net: primary } : {}),
      referenceNet: grounds.primaryGnd,
      designators: peers.slice(0, 12),
      targetStatus: 'UNSPECIFIED',
      targetSummary: '断电测差分线间端接电阻（单端 120Ω / 双端并联 ~60Ω），上电隐性电平正常（人工复核）',
      thresholds: { unit: 'check', toleranceBasis: 'CAN / RS-485 终端与共模核对' },
      cautionNotes: ['确认终端节点是否已贴装或短接 120Ω 终端电阻，避免总线反射丢帧。'],
      coordinateStatus: padResult.coordinateStatus,
      recommendedPads: padResult.candidates,
      bestPad: padResult.bestPad,
      relatedFindingKeys: rel.keys,
      relatedRuleIds: rel.rules,
    });
  }

  // Preserve measurement IDs and thresholds for saved work orders, while
  // withholding actionable instructions until a return path is established.
  for (const item of items) {
    if (item.referenceNet || (item.stage === 0 && !item.net)) continue;
    item.title = (item.stage === 2 ? item.title : item.net || item.title) + ' · 参考地待确认';
    item.subtitle = '请核实同域回流路径和地焊盘，确认前禁止接线或上电。';
    delete item.currentLimitAdvice;
    item.cautionNotes = [item.subtitle, ...item.cautionNotes.filter(note => /USB-C/.test(note))];
  }

  const boardStatus: BoardBringupPlan['status'] =
    rails.length === 0 && items.length <= 1
      ? 'PARTIAL'
      : boardSnap.netlistSource === 'canvas_fallback'
        ? 'PARTIAL'
        : 'READY';

  return {
    boardId,
    boardName,
    status: boardStatus,
    ...(boardStatus === 'PARTIAL' && rails.length === 0
      ? { statusReason: '未识别出标准命名或电源引脚正电源轨，仅生成通用外观与信号核对项。' }
      : {}),
    coordinateStatus: boardCoordStatus,
    topologySource: rails.length > 0 ? topologySource : 'none',
    topologyWarnings,
    coverageWarnings,
    rails,
    topologyEdges: edges,
    items,
    findings: [...boardFindings],
  };
}

export function buildBringupPlan(input: BringupPlanInput): BringupPlan {
  const snap = input.snapshot ?? null;
  const rawProjectName =
    input.projectName?.trim() ||
    snap?.projectName?.trim() ||
    snap?.boardName?.trim() ||
    'OhmWatch-Project';
  const projectName = extractSafeBasename(rawProjectName, 'OhmWatch-Project');
  const allFindings = input.findings ?? [];

  if (!snap) {
    return {
      schemaVersion: '1.0',
      projectName,
      ...(input.sourceHash ? { sourceHash: input.sourceHash } : {}),
      multiBoard: false,
      boards: [
        {
          boardId: 'main',
          boardName: projectName,
          status: 'UNKNOWN',
          statusReason: '缺少工程快照数据，请先加载并扫描工程。',
          coordinateStatus: 'UNKNOWN',
          topologySource: 'none',
          topologyWarnings: [],
          coverageWarnings: ['未传入工程快照。'],
          rails: [],
          topologyEdges: [],
          items: [],
          findings: [],
        },
      ],
    };
  }

  const isMulti = Array.isArray(snap.boards) && snap.boards.length > 1;
  const rawBoards: Array<{ boardId: string; boardName: string; snap: BringupSnapshotLike }> =
    Array.isArray(snap.boards) && snap.boards.length > 0
      ? snap.boards.map((b, idx) => {
          const bid = (b.boardId || b.boardName || `board-${idx + 1}`).trim();
          const bname = (b.boardName || b.boardId || `子板 ${idx + 1}`).trim();
          return { boardId: bid, boardName: bname, snap: b };
        })
      : [
          {
            boardId: extractSafeBasename(snap.boardId || snap.boardName || projectName || 'main', 'main'),
            boardName: extractSafeBasename(snap.boardName || snap.projectName || projectName || '主控板', '主控板'),
            snap,
          },
        ];

  const boards: BoardBringupPlan[] = rawBoards.map((rb) => {
    // Strict boardId isolation on multi-board projects: never bleed findings or powerOnModel across boards
    const scopedFindings = isMulti
      ? allFindings.filter((f) => (f.boardId ?? '').trim() === rb.boardId)
      : allFindings.filter((f) => !f.boardId || f.boardId.trim() === rb.boardId);

    return buildBoardPlan(rb.snap, rb.boardId, rb.boardName, scopedFindings, {
      derivedRails: isMulti ? undefined : input.derivedRails,
      powerOnModel: isMulti ? null : input.powerOnModel,
      policy: input.policy,
    });
  });

  return {
    schemaVersion: '1.0',
    projectName,
    ...(input.sourceHash ? { sourceHash: input.sourceHash } : {}),
    multiBoard: boards.length > 1,
    boards,
  };
}

export function evaluateBringupMeasurement(
  item: BringupCheckItem,
  measurement?: BringupMeasurement | null,
): BringupEvaluationResult {
  if (!measurement) {
    return {
      itemId: item.id,
      verdict: 'PENDING',
      reason: '尚未录入实测数据',
      formattedReading: '—',
    };
  }

  const hasNumeric = typeof measurement.measuredValue === 'number' && Number.isFinite(measurement.measuredValue);
  const val = hasNumeric ? measurement.measuredValue! : null;
  const beep = Boolean(measurement.continuityBeep);
  const manual = measurement.manualStatus;

  // Stage 0: rail short check
  if (item.kind === 'rail_short_check') {
    const shortLimit = item.thresholds.shortThresholdOhm ?? (item.isLowResistanceCoreRail ? 0.5 : 10);
    const manualBandMax = item.thresholds.manualBandMaxOhm;

    if (val !== null) {
      const formatted = `${round2(val)} Ω${beep ? ' (蜂鸣)' : ''}`;
      if (val < 0) {
        return {
          itemId: item.id,
          verdict: 'MANUAL',
          reason: '阻值读数为负，请检查是否已完全断电并放净电容余电',
          formattedReading: formatted,
        };
      }
      if (val < shortLimit) {
        return {
          itemId: item.id,
          verdict: 'FAIL',
          faultMode: 'short_to_gnd',
          reason: `实测对地阻值 ${round2(val)} Ω 低于短路阈值 ${shortLimit} Ω，严禁直接通电！`,
          formattedReading: formatted,
        };
      }
      if (item.isLowResistanceCoreRail && typeof manualBandMax === 'number' && val < manualBandMax) {
        return {
          itemId: item.id,
          verdict: 'MANUAL',
          reason: `低阻核轨实测 ${round2(val)} Ω 处于低阻人工复核区间 (${shortLimit}~${manualBandMax} Ω)，请对照芯片手册或同批次良板确认非短路`,
          formattedReading: formatted,
        };
      }
      return {
        itemId: item.id,
        verdict: 'PASS',
        reason: `实测对地阻值 ${round2(val)} Ω 高于安全门槛`,
        formattedReading: formatted,
      };
    }

    if (beep) {
      if (item.isLowResistanceCoreRail) {
        return {
          itemId: item.id,
          verdict: 'MANUAL',
          reason: '低阻核轨蜂鸣档易误报短路，请改用电阻档录入精确欧姆读数再确认',
          formattedReading: '蜂鸣档导通（需电阻档复测）',
        };
      }
      return {
        itemId: item.id,
        verdict: 'FAIL',
        faultMode: 'short_to_gnd',
        reason: '蜂鸣档导通报警，判定对地短路，严禁通电！',
        formattedReading: '蜂鸣档短路',
      };
    }

    if (manual) {
      return {
        itemId: item.id,
        verdict: manual,
        ...(manual === 'FAIL' ? { faultMode: 'short_to_gnd' as const } : {}),
        reason: manual === 'PASS' ? '人工确认无短路' : manual === 'FAIL' ? '人工判定存在短路异常' : '已标记待人工复核',
        formattedReading: manual,
      };
    }

    return { itemId: item.id, verdict: 'PENDING', reason: '尚未录入实测数据', formattedReading: '—' };
  }

  // Stage 1: rail voltage check
  if (item.kind === 'rail_voltage_check') {
    if (val !== null) {
      const formatted = `${round3(val)} V`;
      if (item.targetStatus === 'UNSPECIFIED' || item.thresholds.min == null || item.thresholds.max == null) {
        return {
          itemId: item.id,
          verdict: 'MANUAL',
          reason: '该轨缺少明确目标电压与允许范围，诚实标记为 MANUAL（人工复核），不自动判 PASS/FAIL',
          formattedReading: formatted,
        };
      }
      if (val >= item.thresholds.min && val <= item.thresholds.max) {
        return {
          itemId: item.id,
          verdict: 'PASS',
          reason: `实测 ${round3(val)} V 落在允许范围 [${item.thresholds.min}V, ${item.thresholds.max}V] 内`,
          formattedReading: formatted,
        };
      }
      if (val <= 0.1) {
        return {
          itemId: item.id,
          verdict: 'FAIL',
          faultMode: 'rail_zero_volt',
          reason: `实测 ${round3(val)} V（无输出/0V），期望 [${item.thresholds.min}V, ${item.thresholds.max}V]`,
          formattedReading: formatted,
        };
      }
      if (val > item.thresholds.max) {
        return {
          itemId: item.id,
          verdict: 'FAIL',
          faultMode: 'rail_overvoltage',
          reason: `实测 ${round3(val)} V 超过上限 ${item.thresholds.max} V（过压危险，立即断电！）`,
          formattedReading: formatted,
        };
      }
      return {
        itemId: item.id,
        verdict: 'FAIL',
        faultMode: 'rail_undervoltage',
        reason: `实测 ${round3(val)} V 低于下限 ${item.thresholds.min} V（欠压异常）`,
        formattedReading: formatted,
      };
    }

    if (manual) {
      const coerced = item.targetStatus === 'UNSPECIFIED' && manual !== 'FAIL' ? 'MANUAL' : manual;
      return {
        itemId: item.id,
        verdict: coerced,
        ...(coerced === 'FAIL' ? { faultMode: 'rail_zero_volt' as const } : {}),
        reason: coerced === 'PASS' ? '人工确认轨压正常' : coerced === 'FAIL' ? '人工判定轨压异常' : '标记人工复核',
        formattedReading: coerced,
      };
    }

    return { itemId: item.id, verdict: 'PENDING', reason: '尚未录入实测电压', formattedReading: '—' };
  }

  // Stage 2 & Visual checks
  const defaultFailMode =
    item.kind === 'visual_check'
      ? 'visual_fault'
      : item.kind === 'clock_check'
        ? 'clock_fault'
        : item.kind === 'reset_boot_check'
          ? 'reset_fault'
          : 'bus_fault';

  if (val !== null) {
    const unit = item.thresholds.unit === 'check' ? '' : ` ${item.thresholds.unit}`;
    const formatted = `${round3(val)}${unit}`;
    if (item.targetStatus === 'UNSPECIFIED' || item.thresholds.min == null || item.thresholds.max == null) {
      return {
        itemId: item.id,
        verdict: 'MANUAL',
        reason: '该项缺少确定性数值阈值，已记录实测值并标为 MANUAL（人工复核）',
        formattedReading: formatted,
      };
    }
    if (val >= item.thresholds.min && val <= item.thresholds.max) {
      return {
        itemId: item.id,
        verdict: 'PASS',
        reason: `实测 ${formatted} 落在目标范围 [${item.thresholds.min}, ${item.thresholds.max}]${unit} 内`,
        formattedReading: formatted,
      };
    }
    return {
      itemId: item.id,
      verdict: 'FAIL',
      faultMode: defaultFailMode,
      reason: `实测 ${formatted} 超出目标范围 [${item.thresholds.min}, ${item.thresholds.max}]${unit}`,
      formattedReading: formatted,
    };
  }

  if (manual) {
    return {
      itemId: item.id,
      verdict: manual,
      ...(manual === 'FAIL' ? { faultMode: defaultFailMode } : {}),
      reason: manual === 'PASS' ? '工程师勾选通过' : manual === 'FAIL' ? '工程师标记异常' : '工程师标记需人工复核',
      formattedReading: manual,
    };
  }

  return { itemId: item.id, verdict: 'PENDING', reason: '尚未录入实测结果', formattedReading: '—' };
}

export function summarizeBringupProgress(
  boardPlan: BoardBringupPlan,
  measurements?: Record<string, BringupMeasurement>,
): BringupProgressSummary {
  const byStage: BringupProgressSummary['byStage'] = {
    0: { total: 0, pass: 0, fail: 0, manual: 0, pending: 0 },
    1: { total: 0, pass: 0, fail: 0, manual: 0, pending: 0 },
    2: { total: 0, pass: 0, fail: 0, manual: 0, pending: 0 },
  };
  let total = 0;
  let pass = 0;
  let fail = 0;
  let manual = 0;
  let pending = 0;

  for (const item of boardPlan.items) {
    const res = evaluateBringupMeasurement(item, measurements?.[item.id]);
    const bucket = byStage[item.stage];
    total += 1;
    bucket.total += 1;
    if (res.verdict === 'PASS') {
      pass += 1;
      bucket.pass += 1;
    } else if (res.verdict === 'FAIL') {
      fail += 1;
      bucket.fail += 1;
    } else if (res.verdict === 'MANUAL') {
      manual += 1;
      bucket.manual += 1;
    } else {
      pending += 1;
      bucket.pending += 1;
    }
  }

  return { total, pass, fail, manual, pending, byStage };
}
