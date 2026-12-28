// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbSilkscreenPath, PcbVectorPath, ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { buildCircuitContext } from './circuitContext.ts';
import {
  formatCompLabel,
  isCapacitor,
  isPopulated,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isLed,
  isMechanicalOrMountingPart,
  isResistor,
  isTwoPinDiode,
} from './componentClassifiers.ts';
import {
  GROUND_NET_RE,
  isUsbCPort,
  regulatorInputNets,
  supplyPinPattern,
  isPositivePowerRailNet,
  parseResistanceOhms,
  parseResistorRatedPowerW,
  parseVoltageFromNetName,
} from './netParsers.ts';
import type { AuditFinding } from './types.ts';

export type PowerOnPhaseIndex = 0 | 1 | 2 | 3;

export interface PowerOnSimOptions {
  ambientTempC?: number;
  loadScale?: number;
  railVoltageOverrides?: Record<string, number>;
  forceVbusSupply?: boolean;
  componentPowerOverridesW?: Record<string, { powerW: number; rThetaJaCPerW?: number }>;
}

export interface PowerOnThermalEstimate {
  model: 'ldo_linear' | 'dcdc_efficiency' | 'mosfet_conduction' | 'resistor_ohmic' | 'rail_short' | 'manual_override' | 'unknown';
  powerW: number | null;
  ratedPowerW?: number;
  deltaTC: number | null;
  tjC: number | null;
  rThetaJaCPerW?: number;
  vinV?: number;
  voutV?: number;
  assumedCurrentA?: number;
  resistanceOhms?: number;
  thermalStatus: 'cool' | 'warm' | 'hot' | 'critical' | 'unknown';
  formula: string;
  assumption: string;
  sectionRef?: string;
}

export interface PowerOnRailNode {
  id: string;
  net: string;
  voltageV: number | null;
  minV?: number;
  maxV?: number;
  source: string;
  basis: string;
  role: 'input' | 'regulated' | 'unknown';
  status: 'nominal' | 'overstressed' | 'shorted' | 'unpowered_cc' | 'unknown';
  vbusBlocked?: boolean;
  downstreamCompCount: number;
  healthyPassiveGroup?: {
    count: number;
    capacitors: number;
    resistors: number;
    others: number;
    designators: string[];
  };
  healthyHeaderGroup?: {
    count: number;
    designators: string[];
  };
}

export interface PowerOnComponentNode {
  id: string;
  designator: string;
  uniqueId?: string;
  partNumber: string;
  displayName: string;
  footprint?: string;
  category:
    | 'source'
    | 'bridge'
    | 'regulator'
    | 'ic'
    | 'mosfet'
    | 'header'
    | 'led'
    | 'diode'
    | 'capacitor'
    | 'resistor'
    | 'other';
  tier: 0 | 1 | 2 | 3;
  primaryRail: string | null;
  connectedRails: string[];
  supplyV: number | null;
  absMaxV?: number;
  opMinV?: number;
  opMaxV?: number;
  profileId?: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'ok';
  faultIds: string[];
  pcbPos?: { xMil: number; yMil: number; layer: number; rotationDeg?: number };
  thermal?: PowerOnThermalEstimate;
}

export interface PowerOnEdge {
  id: string;
  kind:
    | 'power_flow'
    | 'fault_overvoltage'
    | 'fault_backpower_esd'
    | 'fault_short'
    | 'fault_overcurrent'
    | 'fault_instability'
    | 'fault_startup';
  fromId: string;
  toId: string;
  net: string;
  voltageV?: number | null;
  deltaV?: number;
  phase: PowerOnPhaseIndex;
  severity: 'critical' | 'high' | 'medium' | 'ok';
  label: string;
  mechanism: string;
  findingRuleId?: string;
}

export interface PowerOnFaultEvent {
  id: string;
  phase: PowerOnPhaseIndex;
  timestampLabel: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  ruleId: string;
  title: string;
  pathologySummary: string;
  formula?: string;
  assumption?: string;
  evidence: string;
  suggestion: string;
  datasheetUrl?: string;
  designators: string[];
  nets: string[];
  affectedNodeIds: string[];
}

export interface PowerOnPcbGeometry {
  outlineMil: { minX: number; minY: number; maxX: number; maxY: number };
  outlinePaths?: PcbVectorPath[];
  mountingHoles?: Array<{ xMil: number; yMil: number; radiusMil: number }>;
  pads?: Array<{
    designator: string;
    pinNumber: string;
    net: string;
    layer: number;
    xMil: number;
    yMil: number;
    widthMil: number;
    heightMil: number;
    drillMil?: number;
    shape: 'rect' | 'ellipse' | 'oval' | 'polygon';
    rotationDeg?: number;
    kind: 'power' | 'fault' | 'signal' | 'hole';
  }>;
  silkscreenPaths?: PcbSilkscreenPath[];
  hasBottomComponents: boolean;
  geometrySource: 'epcb2_exact' | 'component_fallback';
  components: Array<{
    designator: string;
    partNumber: string;
    footprint?: string;
    pinCount?: number;
    layer: number;
    xMil: number;
    yMil: number;
    rotationDeg?: number;
    category: PowerOnComponentNode['category'];
    severity: PowerOnComponentNode['severity'];
    tjC: number | null;
    powerW: number | null;
    thermalStatus: PowerOnThermalEstimate['thermalStatus'];
    primaryRail: string | null;
  }>;
  traces: Array<{
    net: string;
    layer: number;
    x1Mil: number;
    y1Mil: number;
    x2Mil: number;
    y2Mil: number;
    widthMil: number;
    kind: 'power' | 'fault' | 'signal';
  }>;
  vias: Array<{
    net: string;
    xMil: number;
    yMil: number;
    diameterMil: number;
    kind: 'power' | 'fault' | 'signal';
  }>;
}

export interface PowerOnPhaseSummary {
  index: PowerOnPhaseIndex;
  timestampLabel: string;
  labelZh: string;
  labelEn: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'UNKNOWN';
  eventIds: string[];
}

export interface PowerOnSimulationModel {
  schemaVersion: 1;
  boardSummary: {
    projectName: string;
    boardName?: string;
    hasSchematic: boolean;
    hasPcbGeometry: boolean;
    pcbUnavailableReason?: string;
    componentCount: number;
    netCount: number;
    overallVerdict: 'DAMAGE_RISK' | 'INSTABILITY_RISK' | 'INCOMPLETE_DATA' | 'NOMINAL';
    worstTjC: number | null;
    worstThermalDesignator?: string;
    totalEstimatedPowerW: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    unknownRailCount: number;
    vbusBlockedByMissingCc: boolean;
  };
  conditions: {
    ambientTempC: number;
    loadScale: number;
    railVoltageOverrides: Record<string, number>;
    forceVbusSupply: boolean;
    componentPowerOverridesW: Record<string, { powerW: number; rThetaJaCPerW?: number }>;
  };
  phases: PowerOnPhaseSummary[];
  rails: PowerOnRailNode[];
  nodes: PowerOnComponentNode[];
  edges: PowerOnEdge[];
  events: PowerOnFaultEvent[];
  unknownFindings?: Pick<AuditFinding, 'ruleId' | 'designators' | 'nets' | 'evidence'>[];
  pcbGeometry?: PowerOnPcbGeometry;
}

const PHASE_META: ReadonlyArray<{
  index: PowerOnPhaseIndex;
  timestampLabel: string;
  labelZh: string;
  labelEn: string;
}> = [
  { index: 0, timestampLabel: 't = 0.0 ms', labelZh: '输入上电与耐压', labelEn: 'Input & Breakdown' },
  { index: 1, timestampLabel: 't = 1.0 ms', labelZh: '稳压建立与过压', labelEn: 'Regulator Ramp' },
  { index: 2, timestampLabel: 't = 10 ms', labelZh: '启动与跨域倒灌', labelEn: 'Startup & IO' },
  { index: 3, timestampLabel: 't = 10.0 s', labelZh: '稳态热平衡', labelEn: 'Thermal Steady' },
];

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  ok: 4,
};

const CONNECTOR_DES_RE = /^(j|cn|usb|pwr|bat|bt|dc|conn)(\d+|\?|_[a-z0-9_]+)?$/i;
const POWER_INPUT_KW_RE = /\b(type[-_ ]?c|usb[-_ ]?c|micro[-_ ]?usb|dc[-_ ]?jack|barrel|battery|xt[369]0|pwr[-_ ]?in)\b/i;
const REGULATOR_TEXT_RE = /\b(ldo|buck|boost|dcdc|dc-dc|step[-_ ]?down|step[-_ ]?up|regulator|charger|ams1117|xc62\d+|me6211|tps54\d+|tlv\d+|lm2596|mt3608|mp1584|sy8089|tp4056|bq25\d+|ip5306|ap63\d+|rt9193|sc662k)\b/i;
const VOUT_PIN_RE = /^(v?out\d*|sw\d*|ph|lx|phase|vreg|regout|bat)$/i;
const VIN_PIN_RE = /^(v?in\d*|vbus\d*|vcc|vdd|avdd|pvdd|vsys|vbat)$/i;
const VBUS_NET_RE = /(?:^|[_+\-])(vbus|vusb|usb[_+\-]?5v\d*)(?:$|[_+\-])/i;
const NON_POWER_DFM_RULE_RE = /^(DFM-JLCPCB-SMT-EXTENDED|DFM-UNANNOTATED-DESIGNATOR|DFM-PCB-|PCB-|GBR-|SYNC-)/i;
const MAX_PCB_TRACES = 1800;
const MAX_PCB_VIAS = 600;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function isUuidLikeFootprint(s?: string): boolean {
  if (!s) return true;
  const trimmed = s.trim();
  if (!trimmed) return true;
  return /^[0-9a-f]{12,32}$/i.test(trimmed);
}

function resolveHumanFootprint(schFootprint?: string, pcbFootprint?: string): string | undefined {
  if (schFootprint && !isUuidLikeFootprint(schFootprint)) return schFootprint.trim();
  if (pcbFootprint && !isUuidLikeFootprint(pcbFootprint)) return pcbFootprint.trim();
  return undefined;
}

function estimateFootprintHalfExtentMil(
  footprint: string | undefined,
  category: PowerOnComponentNode['category'],
  pinCount: number,
): { hx: number; hy: number } {
  const fp = (footprint ?? '').toUpperCase();
  if (/LQFP[-_]?100|QFP[-_]?100/.test(fp)) return { hx: 245, hy: 245 };
  if (/LQFP[-_]?64|QFP[-_]?64/.test(fp)) return { hx: 215, hy: 215 };
  if (/LQFP[-_]?48|QFP[-_]?48/.test(fp)) return { hx: 175, hy: 175 };
  if (/LQFP[-_]?32|QFP[-_]?32/.test(fp)) return { hx: 150, hy: 150 };
  if (/QFN/.test(fp)) return { hx: 110, hy: 110 };
  if (/SOT[-_]?223/.test(fp)) return { hx: 140, hy: 135 };
  if (/SOIC[-_]?16|SOP[-_]?16|ESOP[-_]?16/.test(fp)) return { hx: 195, hy: 120 };
  if (/SOIC[-_]?8|SOP[-_]?8|ESOP[-_]?8/.test(fp)) return { hx: 105, hy: 105 };
  if (/SOD[-_]?123/.test(fp)) return { hx: 78, hy: 38 };
  if (/SOT[-_]?23/.test(fp)) return { hx: 60, hy: 50 };
  if (/TYPE[-_ ]?C|USB[-_ ]?C/.test(fp)) return { hx: 145, hy: 185 };
  if (/0201/.test(fp)) return { hx: 22, hy: 14 };
  if (/0402/.test(fp)) return { hx: 28, hy: 16 };
  if (/0603/.test(fp)) return { hx: 42, hy: 24 };
  if (/0805/.test(fp)) return { hx: 52, hy: 30 };
  if (/1206/.test(fp)) return { hx: 72, hy: 40 };

  if (category === 'source') return { hx: 145, hy: 185 };
  if (category === 'header') {
    const n = Math.max(2, Math.min(20, pinCount || 4));
    return { hx: (n * 100) / 2, hy: 55 };
  }
  if (category === 'regulator') return { hx: 135, hy: 120 };
  if (category === 'ic') return { hx: 150, hy: 140 };
  return { hx: 44, hy: 26 };
}

function worseSeverity(
  a: PowerOnComponentNode['severity'],
  b: PowerOnComponentNode['severity'],
): PowerOnComponentNode['severity'] {
  return (SEVERITY_RANK[b] ?? 4) < (SEVERITY_RANK[a] ?? 4) ? b : a;
}

function isConnectorComponent(c: ProjectComponent): boolean {
  if (isIcOrActive(c)) return false;
  if (CONNECTOR_DES_RE.test(c.designator)) return true;
  return POWER_INPUT_KW_RE.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`);
}

function isExplicitPowerInputConnector(c: ProjectComponent): boolean {
  if (isIcOrActive(c)) return false;
  const text = `${c.designator} ${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  if (/^(usb|pwr|bat|bt|dc)/i.test(c.designator)) return true;
  return POWER_INPUT_KW_RE.test(text);
}

function isMosfetComponent(c: ProjectComponent, profile?: DatasheetConstraintProfile): boolean {
  if (profile?.mosfetModel || profile?.deviceModel === 'mosfet') return true;
  return (
    /^q(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(mosfet|ao340\d|irlz\d+|irf\d+)\b/i.test(`${c.partNumber} ${c.displayName}`)
  );
}

function isRegulatorComponent(c: ProjectComponent, profile?: DatasheetConstraintProfile): boolean {
  if (profile?.linearRegulator) return true;
  if (profile?.deviceModel === 'ldo' || profile?.deviceModel === 'dcdc' || profile?.deviceModel === 'charger') return true;
  if (REGULATOR_TEXT_RE.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`)) return true;
  const hasIn = c.pins.some((p) => VIN_PIN_RE.test(p.name.trim()) && p.net);
  const hasOut = c.pins.some((p) => VOUT_PIN_RE.test(p.name.trim()) && p.net);
  return isIcOrActive(c) && hasIn && hasOut;
}

interface PowerBridgeInfo {
  comp: ProjectComponent;
  fromNet: string;
  toNet: string;
}

function detectPowerBridge(
  c: ProjectComponent,
  railNetSet: Set<string>,
): PowerBridgeInfo | null {
  if (c.pins.length !== 2 || c.addIntoBom === false) return null;
  const netA = c.pins[0].net?.trim();
  const netB = c.pins[1].net?.trim();
  if (!netA || !netB || netA === netB) return null;
  if (!railNetSet.has(netA) || !railNetSet.has(netB)) return null;
  if (GROUND_NET_RE.test(netA) || GROUND_NET_RE.test(netB)) return null;

  const isBridgePart =
    isTwoPinDiode(c) ||
    isFuse(c) ||
    isInductorOrBead(c) ||
    (isResistor(c) && (() => {
      const ohms = parseResistanceOhms(c);
      return ohms !== null && ohms <= 10;
    })());
  if (!isBridgePart) return null;

  // Direction for diodes: Anode (+/A) -> Cathode (-/K)
  if (isTwoPinDiode(c)) {
    const anode = c.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim()));
    const cathode = c.pins.find((p) => p !== anode && /^(k|c|cathode|-)$/i.test(p.name.trim()));
    if (anode?.net && cathode?.net && railNetSet.has(anode.net.trim()) && railNetSet.has(cathode.net.trim())) {
      return { comp: c, fromNet: anode.net.trim(), toNet: cathode.net.trim() };
    }
  }

  // Otherwise prioritize VBUS/IN rail as source side
  const aIsVbus = VBUS_NET_RE.test(netA) || /[_-]IN$/i.test(netA);
  const bIsVbus = VBUS_NET_RE.test(netB) || /[_-]IN$/i.test(netB);
  if (bIsVbus && !aIsVbus) return { comp: c, fromNet: netB, toNet: netA };
  return { comp: c, fromNet: netA, toNet: netB };
}

function estimateIcRThetaJa(footprint?: string): number {
  const fp = (footprint ?? '').toUpperCase();
  if (/QFN|DFN|BGA|TO[-_]?252|TO[-_]?263|D2PAK/.test(fp)) return 45;
  if (/LQFP|QFP/.test(fp)) return 52;
  if (/SOT[-_]?223/.test(fp)) return 60;
  if (/ESOP|HSOP/.test(fp)) return 55;
  if (/SOIC[-_]?16|SOP[-_]?16/.test(fp)) return 78;
  if (/SOIC[-_]?8|SOP[-_]?8|TSSOP|MSOP/.test(fp)) return 95;
  if (/SOT[-_]?23/.test(fp)) return 180;
  return 75;
}

function estimateResistorRThetaJa(footprint?: string): { rThetaJa: number; pkgLabel: string } {
  const fp = (footprint ?? '').toUpperCase();
  if (fp.includes('0201')) return { rThetaJa: 450, pkgLabel: '0201' };
  if (fp.includes('0402')) return { rThetaJa: 350, pkgLabel: '0402' };
  if (fp.includes('0603')) return { rThetaJa: 250, pkgLabel: '0603' };
  if (fp.includes('0805')) return { rThetaJa: 200, pkgLabel: '0805' };
  if (fp.includes('1206')) return { rThetaJa: 150, pkgLabel: '1206' };
  if (fp.includes('2512')) return { rThetaJa: 90, pkgLabel: '2512' };
  return { rThetaJa: 240, pkgLabel: 'SMD' };
}

function classifyThermalStatus(
  tjC: number | null,
  powerW: number | null,
  ratedPowerW?: number,
): PowerOnThermalEstimate['thermalStatus'] {
  if (tjC === null && powerW === null) return 'unknown';
  if ((tjC !== null && tjC >= 115) || (ratedPowerW !== undefined && powerW !== null && powerW > ratedPowerW)) {
    return 'critical';
  }
  if ((tjC !== null && tjC >= 85) || (ratedPowerW !== undefined && powerW !== null && powerW > ratedPowerW * 0.7)) {
    return 'hot';
  }
  if (tjC !== null && tjC >= 60) return 'warm';
  return 'cool';
}

function classifyFindingPhaseAndEdge(finding: AuditFinding): {
  phase: PowerOnPhaseIndex;
  edgeKind: PowerOnEdge['kind'];
  pathologySummary: string;
} {
  const id = finding.ruleId.toUpperCase();
  if (id === 'ELEC-POWER-RAIL-SHORT-RESISTOR') {
    return {
      phase: 0,
      edgeKind: 'fault_short',
      pathologySummary: '上电瞬间形成低阻死短路路径，电流急剧飙升并可能瞬间烧毁走线或器件。',
    };
  }
  if (id === 'ELEC-DIODE-POLARITY-REVERSED') {
    return {
      phase: 0,
      edgeKind: 'fault_short',
      pathologySummary: '二极管反接导致上电即正向导通，将电源轨直接钳位对地短路。',
    };
  }
  if (id === 'DERATE-CAP-VOLTAGE') {
    return {
      phase: 0,
      edgeKind: 'fault_overvoltage',
      pathologySummary: '电容额定耐压低于或接近母线电压，上电浪涌下存在介质击穿/漏电风险。',
    };
  }
  if (id === 'PROTO-USBC-CC-PULLDOWN') {
    return {
      phase: 0,
      edgeKind: 'fault_startup',
      pathologySummary: '该 USB-C 端口 CC 端接异常，可能影响受电识别。仅对无其他已知来源的对应 VBUS 按未握手建模。',
    };
  }
  if (id === 'ELEC-IC-UNCONNECTED-POWER') {
    return {
      phase: 0,
      edgeKind: 'fault_instability',
      pathologySummary: '芯片电源或散热焊盘悬空，上电无法建立稳定内部供电或散热回路。',
    };
  }
  if (id === 'ELEC-POWER-VOLTAGE-RANGE' || id === 'ELEC-RAIL-CONFLICT') {
    return {
      phase: 1,
      edgeKind: 'fault_overvoltage',
      pathologySummary: '稳压或输入轨电压越过芯片工作范围或极限耐压，存在击穿或欠压无法启动风险。',
    };
  }
  if (
    id.includes('LDO-DROPOUT') ||
    id === 'DS-LDO-INPUT-CAP-INSUFFICIENT' ||
    id === 'DS-CH340-V3-DECOUPLE' ||
    id.includes('VREG') ||
    id.includes('REGN') ||
    id.startsWith('ELEC-BUCK-')
  ) {
    return {
      phase: 1,
      edgeKind: 'fault_instability',
      pathologySummary: '稳压建立阶段退耦不足或工作点越界，易引发电压跌落、自激振荡或异常重启。',
    };
  }
  if (id === 'ELEC-CROSS-VOLTAGE-DOMAIN') {
    return {
      phase: 2,
      edgeKind: 'fault_backpower_esd',
      pathologySummary: '高低压芯片 IO 直连，高电平通过低压芯片内部 ESD 钳位二极管产生倒灌电流。',
    };
  }
  if (id === 'ELEC-LED-CURRENT-LIMIT') {
    return {
      phase: 2,
      edgeKind: 'fault_overcurrent',
      pathologySummary: 'LED 支路缺乏串联限流电阻，导通后电流仅受内阻限制，极易烧毁 LED 或驱动 IO。',
    };
  }
  if (
    id === 'DS-STM32-BOOT0-FLOAT' ||
    id === 'DS-NE555-RESET-FLOAT' ||
    id === 'DS-TP4056-PROG-OPEN' ||
    id === 'PROTO-I2C-MISSING-PULLUP' ||
    id === 'ELEC-ISOLATED-COMPONENT' ||
    id === 'ELEC-PASSIVE-SINGLE-ENDED-OPEN'
  ) {
    return {
      phase: 2,
      edgeKind: 'fault_startup',
      pathologySummary: '启动配置脚、总线或关键无源件悬空/缺上拉，导致上电状态不确定或通信失败。',
    };
  }
  if (id === 'DS-LDO-THERMAL-DISSIPATION' || id === 'DERATE-RESISTOR-POWER') {
    return {
      phase: 3,
      edgeKind: 'fault_overcurrent',
      pathologySummary: '持续通电稳态功耗较高，局部发热将显著推高器件结温并加速老化或热保护关断。',
    };
  }
  return {
    phase: 2,
    edgeKind: 'fault_instability',
    pathologySummary: finding.title,
  };
}

function buildEffectivePolicy(
  policy: BoardPolicy | undefined,
  overrides: Record<string, number>,
): BoardPolicy | undefined {
  const entries = Object.entries(overrides).filter(([, v]) => Number.isFinite(v));
  if (entries.length === 0) return policy;
  const railVoltages: Record<string, { nom: number; min?: number; max?: number }> = {
    ...(policy?.operatingConditions?.railVoltages ?? {}),
  };
  for (const [net, val] of entries) {
    const trimmed = net.trim();
    if (!trimmed) continue;
    railVoltages[trimmed] = { nom: val, min: val, max: val };
  }
  return {
    schemaVersion: 1,
    rules: policy?.rules ?? {
      capDeratingFactor: 1.5,
      i2cPullupPolicy: 'required',
      smtExtendedCheck: true,
      usbcRoleOverride: 'auto',
    },
    autofix: policy?.autofix ?? {
      allowedKinds: ['assign_designator', 'ground_exposed_pad', 'attach_pin_passive', 'add_i2c_pullup'],
      preferredPackage: 'auto',
      i2cPullupValue: '4.7k',
      placementMode: 'hybrid',
    },
    waivers: policy?.waivers ?? [],
    ...(policy?.preset ? { preset: policy.preset } : {}),
    ...(policy?.description ? { description: policy.description } : {}),
    operatingConditions: {
      ...(policy?.operatingConditions ?? {}),
      railVoltages,
    },
  };
}

export function buildPowerOnSimulation(
  snapshot: ProjectSnapshot,
  findings: AuditFinding[],
  trustedProfiles: DatasheetConstraintProfile[],
  policy?: BoardPolicy,
  options: PowerOnSimOptions = {},
): PowerOnSimulationModel {
  const ambientTempC = clamp(Number.isFinite(options.ambientTempC) ? Number(options.ambientTempC) : 25, -40, 125);
  const loadScale = clamp(Number.isFinite(options.loadScale) ? Number(options.loadScale) : 1, 0.1, 5);
  const forceVbusSupply = Boolean(options.forceVbusSupply);
  const railVoltageOverrides: Record<string, number> = {};
  for (const [k, v] of Object.entries(options.railVoltageOverrides ?? {})) {
    const key = k.trim();
    if (key && Number.isFinite(v) && v >= 0 && v <= 200) railVoltageOverrides[key] = round3(v);
  }
  const componentPowerOverridesW: Record<string, { powerW: number; rThetaJaCPerW?: number }> = {};
  for (const [k, v] of Object.entries(options.componentPowerOverridesW ?? {})) {
    const key = k.trim();
    if (!key || !v || !Number.isFinite(v.powerW) || v.powerW < 0 || v.powerW > 200) continue;
    componentPowerOverridesW[key] = {
      powerW: round3(v.powerW),
      ...(typeof v.rThetaJaCPerW === 'number' && Number.isFinite(v.rThetaJaCPerW) && v.rThetaJaCPerW > 0
        ? { rThetaJaCPerW: round1(v.rThetaJaCPerW) }
        : {}),
    };
  }

  const populated = snapshot.components.filter(isPopulated);
  const effectivePolicy = buildEffectivePolicy(policy, railVoltageOverrides);
  const circuitCtx = buildCircuitContext(snapshot, trustedProfiles, effectivePolicy);

  // A CC fault belongs to a connector, not to every rail containing "VBUS".
  const blockedUsbPorts = new Set<ProjectComponent>();
  const vbusPorts = new Map<string, Set<ProjectComponent>>();
  for (const c of populated) {
    if (!isUsbCPort(c)) continue;
    if (findings.some(f => f.ruleId === 'PROTO-USBC-CC-PULLDOWN' && f.conclusion === 'FAIL' &&
        (!f.boardId || f.boardId === snapshot.boardId) && f.designators.includes(formatCompLabel(c)) &&
        (!f.componentIds?.length || f.componentIds.includes(c.uniqueId)))) blockedUsbPorts.add(c);
    for (const p of c.pins) {
      const net = p.net.trim();
      if (!net || !/^vbus/i.test(p.name.trim())) continue;
      if (!vbusPorts.has(net)) vbusPorts.set(net, new Set());
      vbusPorts.get(net)!.add(c);
    }
  }

  const profileByDes = new Map<string, DatasheetConstraintProfile>();
  const compByUpperDes = new Map<string, ProjectComponent>();
  const pcbPosByUpperDes = new Map<string, { xMil: number; yMil: number; layer: number; rotationDeg?: number }>();
  for (const pc of snapshot.pcbComponents ?? []) {
    pcbPosByUpperDes.set(pc.designator.trim().toUpperCase(), {
      xMil: pc.xMil,
      yMil: pc.yMil,
      layer: pc.layer,
      ...(pc.rotationDeg !== undefined ? { rotationDeg: pc.rotationDeg } : {}),
    });
  }
  for (const c of populated) {
    compByUpperDes.set(c.designator.trim().toUpperCase(), c);
    compByUpperDes.set(formatCompLabel(c).trim().toUpperCase(), c);
    const prof = matchDatasheetProfile(c, trustedProfiles);
    if (prof) profileByDes.set(c.designator, prof);
  }

  const resolveCompFromLabel = (raw: string): ProjectComponent | undefined => {
    const trimmed = raw.trim();
    const upper = trimmed.toUpperCase();
    const direct = compByUpperDes.get(upper);
    if (direct) return direct;
    const stripped = upper.replace(/\[.*\]$/, '').trim();
    return compByUpperDes.get(stripped);
  };

  // Discover all power rails
  const railNetSet = new Set<string>();
  const regulatedOutNets = new Set<string>();
  const explicitPowerSourceNets = new Set<string>();

  for (const c of populated) {
    const prof = profileByDes.get(c.designator);
    const isExpSrc = isExplicitPowerInputConnector(c);
    const isReg = isRegulatorComponent(c, prof);
    for (const p of c.pins) {
      const net = p.net?.trim();
      if (!net || GROUND_NET_RE.test(net) || net.startsWith('$')) continue;
      if (circuitCtx.isRailCandidate(net)) {
        railNetSet.add(net);
      }
      if (isExpSrc && (isPositivePowerRailNet(net) || parseVoltageFromNetName(net) !== null || railVoltageOverrides[net] !== undefined)) {
        railNetSet.add(net);
        explicitPowerSourceNets.add(net);
      }
      if (isReg && VOUT_PIN_RE.test(p.name.trim()) && (isPositivePowerRailNet(net) || circuitCtx.resolveNetVoltageSpec(net) !== null)) {
        railNetSet.add(net);
        regulatedOutNets.add(net);
      }
      if (isReg && VIN_PIN_RE.test(p.name.trim())) {
        railNetSet.add(net);
      }
    }
  }

  // Detect series power-path bridge parts (e.g., D1 B5819W: VBUS_5V -> +5V)
  const bridgeByDes = new Map<string, PowerBridgeInfo>();
  const bridgeDownstreamNets = new Set<string>();
  for (const c of populated) {
    const bridge = detectPowerBridge(c, railNetSet);
    if (bridge) {
      bridgeByDes.set(c.designator, bridge);
      bridgeDownstreamNets.add(bridge.toNet);
    }
  }

  // Filter electrical/power-on relevant findings (exclude pure PCB/DFM/Gerber/SYNC rules)
  const relevant = findings.filter(f => !NON_POWER_DFM_RULE_RE.test(f.ruleId) && (!f.boardId || f.boardId === snapshot.boardId));
  const powerOnFindings = relevant.filter(f => f.conclusion === 'FAIL' || f.conclusion === 'RISK');
  const unknown = relevant.filter(f => !f.conclusion || f.conclusion === 'UNKNOWN');
  const incompletePhases = new Set(unknown.map(f => classifyFindingPhaseAndEdge(f).phase));

  const findingsByCompDes = new Map<string, AuditFinding[]>();
  for (const f of powerOnFindings) {
    for (const rawDes of f.designators) {
      const comp = resolveCompFromLabel(rawDes);
      if (!comp) continue;
      const arr = findingsByCompDes.get(comp.designator) ?? [];
      arr.push(f);
      findingsByCompDes.set(comp.designator, arr);
    }
  }

  // Compute thermal estimates per component (manual probe override > LDO > DC-DC > MOSFET > resistor)
  const thermalByDes = new Map<string, PowerOnThermalEstimate>();
  for (const c of populated) {
    const manual = componentPowerOverridesW[c.designator] ?? componentPowerOverridesW[c.designator.toUpperCase()];
    if (manual) {
      const rThetaJa = manual.rThetaJaCPerW ?? estimateIcRThetaJa(c.footprint);
      const powerW = manual.powerW;
      const deltaTC = powerW * rThetaJa;
      const tjC = ambientTempC + deltaTC;
      thermalByDes.set(c.designator, {
        model: 'manual_override',
        powerW: round3(powerW),
        deltaTC: round1(deltaTC),
        tjC: round1(tjC),
        rThetaJaCPerW: rThetaJa,
        thermalStatus: classifyThermalStatus(tjC, powerW),
        formula: `P = ${powerW.toFixed(2)}W (手动注入); Tj = ${ambientTempC}°C + ${powerW.toFixed(2)}W × ${rThetaJa}°C/W = ${tjC.toFixed(1)}°C`,
        assumption: `使用用户手动输入的估算/实测功耗与 ${c.footprint || '典型 IC'} 热阻 RθJA=${rThetaJa}°C/W 估算（仅供工程定位参考）。`,
      });
      continue;
    }

    const prof = profileByDes.get(c.designator);
    if (prof?.linearRegulator) {
      const lr = prof.linearRegulator;
      const vinRe = new RegExp(lr.vinPinRegex, 'i');
      const inputs = regulatorInputNets(c.pins, vinRe);
      const vinV = inputs.length === 1 ? circuitCtx.resolveNetVoltageSpec(inputs[0])?.maxV ?? null : null;
      if (vinV !== null && vinV > lr.voutNominal) {
        const dropV = vinV - lr.voutNominal;
        const iLoad = lr.assumedLoadCurrentA * loadScale;
        const powerW = dropV * iLoad;
        const deltaTC = powerW * lr.rThetaJaCPerW;
        const tjC = ambientTempC + deltaTC;
        const status = classifyThermalStatus(tjC, powerW);
        thermalByDes.set(c.designator, {
          model: 'ldo_linear',
          powerW: round3(powerW),
          deltaTC: round1(deltaTC),
          tjC: round1(tjC),
          rThetaJaCPerW: lr.rThetaJaCPerW,
          vinV: round3(vinV),
          voutV: lr.voutNominal,
          assumedCurrentA: round3(iLoad),
          thermalStatus: status,
          formula: `P = (${vinV}V - ${lr.voutNominal}V) × ${Math.round(iLoad * 1000)}mA = ${powerW.toFixed(2)}W; Tj = ${ambientTempC}°C + ${powerW.toFixed(2)}W × ${lr.rThetaJaCPerW}°C/W = ${tjC.toFixed(1)}°C`,
          assumption: `基于简化线性稳压估算，基准假设负载电流 ${Math.round(lr.assumedLoadCurrentA * 1000)}mA × ${loadScale.toFixed(1)}x 与典型热阻 RθJA=${lr.rThetaJaCPerW}°C/W（实际取决于真实负载与 PCB 敷铜面积）。`,
          sectionRef: lr.sectionRef,
        });
      }
      continue;
    }

    const isDcdcPart =
      prof?.deviceModel === 'dcdc' ||
      (!prof?.linearRegulator && /buck|boost|dcdc|dc-dc|tps54\d+|tlv62\d+|mp1584|mp9943|sy8089|lm2596|mt3608|ap6320|tps61165|tps63900/i.test(`${prof?.profileId ?? ''} ${c.partNumber} ${c.displayName}`));
    if (isDcdcPart) {
      const vinPin = c.pins.find((p) => p.net && VIN_PIN_RE.test(p.name.trim()));
      const outPin = c.pins.find((p) => p.net && VOUT_PIN_RE.test(p.name.trim()));
      const vinV = vinPin?.net ? circuitCtx.resolveNetVoltage(vinPin.net.trim()) : null;
      const voutV = outPin?.net ? circuitCtx.resolveNetVoltage(outPin.net.trim()) : null;
      if (vinV !== null && voutV !== null && voutV > 0) {
        const eff = 0.88;
        const iOut = 0.5 * loadScale;
        const pOut = voutV * iOut;
        const pLoss = pOut * (1 / eff - 1);
        const rThetaJa = estimateIcRThetaJa(c.footprint);
        const deltaTC = pLoss * rThetaJa;
        const tjC = ambientTempC + deltaTC;
        thermalByDes.set(c.designator, {
          model: 'dcdc_efficiency',
          powerW: round3(pLoss),
          deltaTC: round1(deltaTC),
          tjC: round1(tjC),
          rThetaJaCPerW: rThetaJa,
          vinV: round3(vinV),
          voutV: round3(voutV),
          assumedCurrentA: round3(iOut),
          thermalStatus: classifyThermalStatus(tjC, pLoss),
          formula: `P_loss ≈ (${voutV}V × ${iOut.toFixed(2)}A) × (1/${eff} - 1) = ${pLoss.toFixed(2)}W; Tj ≈ ${ambientTempC}°C + ${pLoss.toFixed(2)}W × ${rThetaJa}°C/W = ${tjC.toFixed(1)}°C`,
          assumption: `基于典型开关效率 η=${Math.round(eff * 100)}% 与基准假设输出电流 0.5A × ${loadScale.toFixed(1)}x 估算，实际损耗取决于电感 DCR、开关频率与真实负载。`,
        });
      }
      continue;
    }

    if (prof?.mosfetModel?.rdsOnMaxOhm && prof.mosfetModel.rdsOnMaxOhm > 0) {
      const m = prof.mosfetModel;
      const iAssumed = 1.0 * loadScale;
      const powerW = iAssumed * iAssumed * m.rdsOnMaxOhm!;
      const rThetaJa = m.rThetaJaCPerW ?? estimateIcRThetaJa(c.footprint);
      const deltaTC = powerW * rThetaJa;
      const tjC = ambientTempC + deltaTC;
      thermalByDes.set(c.designator, {
        model: 'mosfet_conduction',
        powerW: round3(powerW),
        deltaTC: round1(deltaTC),
        tjC: round1(tjC),
        rThetaJaCPerW: rThetaJa,
        assumedCurrentA: round3(iAssumed),
        resistanceOhms: m.rdsOnMaxOhm,
        thermalStatus: classifyThermalStatus(tjC, powerW),
        formula: `P_cond = (${iAssumed.toFixed(2)}A)² × ${m.rdsOnMaxOhm}Ω = ${powerW.toFixed(3)}W; Tj ≈ ${ambientTempC}°C + ${powerW.toFixed(3)}W × ${rThetaJa}°C/W = ${tjC.toFixed(1)}°C`,
        assumption: `基于导通电阻 Rds(on)=${m.rdsOnMaxOhm}Ω 与基准电流 1.0A × ${loadScale.toFixed(1)}x 估算（不含开关损耗）。`,
        sectionRef: m.sectionRef,
      });
      continue;
    }

    if (isResistor(c) && c.pins.length === 2 && c.addIntoBom !== false) {
      const netA = c.pins[0].net?.trim();
      const netB = c.pins[1].net?.trim();
      if (!netA || !netB || netA === netB) continue;
      const ohms = parseResistanceOhms(c);
      if (ohms === null) continue;
      const vA = circuitCtx.resolveNetPotential(netA);
      const vB = circuitCtx.resolveNetPotential(netB);
      if (vA === null || vB === null) continue;
      const dv = Math.abs(vA - vB);
      if (dv < 0.5) continue;

      if (ohms <= 1.0) {
        const effOhms = Math.max(ohms, 0.001);
        const powerW = (dv * dv) / effOhms;
        const shortI = dv / effOhms;
        const tjEst = Math.min(350, ambientTempC + 250);
        thermalByDes.set(c.designator, {
          model: 'rail_short',
          powerW: round1(powerW),
          deltaTC: round1(tjEst - ambientTempC),
          tjC: round1(tjEst),
          vinV: round3(dv),
          resistanceOhms: ohms,
          thermalStatus: 'critical',
          formula: `I = ${dv.toFixed(2)}V / ${ohms}Ω ≈ ${shortI.toFixed(1)}A; P = V²/R ≈ ${powerW.toFixed(1)}W（理论死短路失控）`,
          assumption: `假设电源轨内阻可忽略，按纯欧姆模型估算瞬间短路趋势，结温封顶显示为 350°C 热失控警戒值。`,
        });
      } else {
        const powerW = (dv * dv) / ohms;
        if (powerW < 0.03) continue;
        const rated = parseResistorRatedPowerW(c);
        const { rThetaJa, pkgLabel } = estimateResistorRThetaJa(c.footprint);
        const deltaTC = powerW * rThetaJa;
        const tjC = ambientTempC + deltaTC;
        thermalByDes.set(c.designator, {
          model: 'resistor_ohmic',
          powerW: round3(powerW),
          ...(rated ? { ratedPowerW: rated.watts } : {}),
          deltaTC: round1(deltaTC),
          tjC: round1(tjC),
          rThetaJaCPerW: rThetaJa,
          vinV: round3(dv),
          resistanceOhms: ohms,
          thermalStatus: classifyThermalStatus(tjC, powerW, rated?.watts),
          formula: `P = (${dv.toFixed(2)}V)² / ${ohms}Ω = ${powerW.toFixed(3)}W; Tj ≈ ${ambientTempC}°C + ${powerW.toFixed(3)}W × ${rThetaJa}°C/W = ${tjC.toFixed(1)}°C`,
          assumption: rated
            ? `额定功率 ${rated.watts}W（${rated.basis}）；温升按 ${pkgLabel} 常见热阻 ${rThetaJa}°C/W 估算。`
            : `未识别额定功率；温升按 ${pkgLabel} 常见热阻 ${rThetaJa}°C/W 估算，仅供参考。`,
        });
      }
    }
  }

  // Build rail nodes
  const railsByNet = new Map<string, PowerOnRailNode>();
  const sortedRailNets = Array.from(railNetSet).sort((a, b) => {
    const va = circuitCtx.resolveNetVoltage(a) ?? -1;
    const vb = circuitCtx.resolveNetVoltage(b) ?? -1;
    if (va !== vb) return vb - va;
    return a.localeCompare(b);
  });

  for (const net of sortedRailNets) {
    const spec = circuitCtx.resolveNetVoltageSpec(net);
    const hasOverride = railVoltageOverrides[net] !== undefined;
    const isDerived = regulatedOutNets.has(net) || bridgeDownstreamNets.has(net);
    const ports = vbusPorts.get(net);
    const isBlockedVbus = !forceVbusSupply && !hasOverride && !isDerived && !!ports &&
      [...ports].every(c => blockedUsbPorts.has(c));
    const role: PowerOnRailNode['role'] =
      spec === null
        ? 'unknown'
        : explicitPowerSourceNets.has(net) || !isDerived
          ? 'input'
          : 'regulated';

    let status: PowerOnRailNode['status'] = spec === null ? 'unknown' : 'nominal';
    if (isBlockedVbus) status = 'unpowered_cc';

    railsByNet.set(net, {
      id: `rail:${net}`,
      net,
      voltageV: spec ? round3(spec.nomV) : null,
      ...(spec && spec.minV !== undefined ? { minV: round3(spec.minV) } : {}),
      ...(spec && spec.maxV !== undefined ? { maxV: round3(spec.maxV) } : {}),
      source: hasOverride ? 'user_override' : (spec?.source ?? 'unknown'),
      basis: hasOverride ? `手动注入测试电压 ${railVoltageOverrides[net]}V` : (spec?.basis ?? '未标注数值且无稳压器推导来源'),
      role,
      status,
      ...(isBlockedVbus ? { vbusBlocked: true } : {}),
      downstreamCompCount: 0,
    });
  }

  // Build component nodes with strict source vs expansion header classification & bridge promotion
  const nodes: PowerOnComponentNode[] = [];
  const nodeById = new Map<string, PowerOnComponentNode>();
  const compIdByDes = new Map<string, string>();
  const foldedBuckets = new Map<string, { capacitors: number; resistors: number; others: number; designators: string[] }>();

  for (const c of populated) {
    if (isMechanicalOrMountingPart(c)) continue;
    const prof = profileByDes.get(c.designator);
    const compFindings = findingsByCompDes.get(c.designator) ?? [];
    const thermal = thermalByDes.get(c.designator);
    const bridge = bridgeByDes.get(c.designator);
    const isConn = isConnectorComponent(c);
    const isReg = !bridge && isRegulatorComponent(c, prof);
    const isMos = isMosfetComponent(c, prof);
    const isIc = isIcOrActive(c);
    const isCap = isCapacitor(c);
    const isRes = isResistor(c);
    const isLedComp = isLed(c);
    const isDio = isTwoPinDiode(c);

    const connectedRails = Array.from(
      new Set(
        c.pins
          .map((p) => p.net?.trim() ?? '')
          .filter((n) => n && railsByNet.has(n)),
      ),
    );

    // Connector is a SOURCE only if explicit power input (USB/DC/BAT) OR tied to an unregulated input rail
    const isPowerSource =
      isConn &&
      connectedRails.length > 0 &&
      (isExplicitPowerInputConnector(c) ||
        connectedRails.some((r) => !regulatedOutNets.has(r) && !bridgeDownstreamNets.has(r)));
    const isHeader = isConn && !isPowerSource;

    let primaryRail: string | null = null;
    if (bridge) {
      primaryRail = bridge.fromNet;
    } else if (isReg) {
      const inputs = regulatorInputNets(c.pins, prof?.linearRegulator ? new RegExp(prof.linearRegulator.vinPinRegex, 'i') : VIN_PIN_RE);
      primaryRail = inputs.length === 1 && railsByNet.has(inputs[0]) ? inputs[0] : null;
    } else if (isIc) {
      const supply = supplyPinPattern(prof);
      const pwrPin = c.pins.find((p) => p.net && supply.test(p.name.trim()) && railsByNet.has(p.net.trim()));
      primaryRail = pwrPin?.net?.trim() ?? connectedRails[0] ?? null;
    } else {
      primaryRail = connectedRails[0] ?? null;
    }

    const hasSignificantThermal = thermal && thermal.powerW !== null && thermal.powerW >= 0.03;
    const hasFault = compFindings.length > 0;

    // Fold healthy non-bridge, non-header passives into their rail's summary pill
    if (!isPowerSource && !isHeader && !bridge && !isReg && !isIc && !hasFault && !hasSignificantThermal) {
      if (primaryRail) {
        const bucket = foldedBuckets.get(primaryRail) ?? { capacitors: 0, resistors: 0, others: 0, designators: [] };
        if (isCap) bucket.capacitors += 1;
        else if (isRes) bucket.resistors += 1;
        else bucket.others += 1;
        bucket.designators.push(c.designator);
        foldedBuckets.set(primaryRail, bucket);
        const rail = railsByNet.get(primaryRail);
        if (rail) rail.downstreamCompCount += 1;
      }
      continue;
    }

    const category: PowerOnComponentNode['category'] = isPowerSource
      ? 'source'
      : bridge
        ? 'bridge'
        : isReg
          ? 'regulator'
          : isMos
            ? 'mosfet'
            : isIc
              ? 'ic'
              : isHeader
                ? 'header'
                : isLedComp
                  ? 'led'
                  : isDio
                    ? 'diode'
                    : isCap
                      ? 'capacitor'
                      : isRes
                        ? 'resistor'
                        : 'other';

    const tier: PowerOnComponentNode['tier'] = isPowerSource
      ? 0
      : bridge || isReg
        ? 1
        : isIc || isMos
          ? 2
          : 3;

    let sev: PowerOnComponentNode['severity'] = 'ok';
    for (const f of compFindings) {
      sev = worseSeverity(sev, f.severity as PowerOnComponentNode['severity']);
    }
    if (thermal?.thermalStatus === 'critical') sev = worseSeverity(sev, 'critical');
    else if (thermal?.thermalStatus === 'hot') sev = worseSeverity(sev, 'high');

    const supplyV = primaryRail ? (railsByNet.get(primaryRail)?.voltageV ?? null) : null;
    const id = `comp:${c.designator}`;
    const cleanFp = resolveHumanFootprint(c.footprint);
    const node: PowerOnComponentNode = {
      id,
      designator: c.designator,
      ...(c.uniqueId ? { uniqueId: c.uniqueId } : {}),
      partNumber: c.partNumber,
      displayName: c.displayName,
      ...(cleanFp ? { footprint: cleanFp } : {}),
      category,
      tier,
      primaryRail,
      connectedRails,
      supplyV,
      ...(prof?.voltageConstraints?.absoluteMaximum ? { absMaxV: prof.voltageConstraints.absoluteMaximum.max } : {}),
      ...(prof?.voltageConstraints?.operatingRange
        ? { opMinV: prof.voltageConstraints.operatingRange.min, opMaxV: prof.voltageConstraints.operatingRange.max }
        : {}),
      ...(prof ? { profileId: prof.profileId } : {}),
      severity: sev,
      faultIds: [],
      ...(pcbPosByUpperDes.has(c.designator.trim().toUpperCase())
        ? { pcbPos: pcbPosByUpperDes.get(c.designator.trim().toUpperCase()) }
        : {}),
      ...(thermal ? { thermal } : {}),
    };
    nodes.push(node);
    nodeById.set(id, node);
    compIdByDes.set(c.designator, id);

    if (primaryRail && !isPowerSource) {
      const rail = railsByNet.get(primaryRail);
      if (rail) rail.downstreamCompCount += 1;
    }
  }

  for (const [net, bucket] of foldedBuckets.entries()) {
    const rail = railsByNet.get(net);
    if (!rail) continue;
    rail.healthyPassiveGroup = {
      count: bucket.designators.length,
      capacitors: bucket.capacitors,
      resistors: bucket.resistors,
      others: bucket.others,
      designators: bucket.designators,
    };
  }

  // Build directional power_flow edges
  const edges: PowerOnEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (edge: PowerOnEdge) => {
    const k = `${edge.kind}|${edge.fromId}|${edge.toId}|${edge.net}`;
    if (edgeKeys.has(k)) return;
    edgeKeys.add(k);
    edges.push(edge);
  };

  for (const node of nodes) {
    const comp = compByUpperDes.get(node.designator.trim().toUpperCase());
    if (!comp) continue;

    if (node.category === 'source') {
      for (const railNet of node.connectedRails) {
        const rail = railsByNet.get(railNet);
        if (!rail) continue;
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'power_flow',
          fromId: node.id,
          toId: rail.id,
          net: railNet,
          voltageV: rail.voltageV,
          phase: 0,
          severity: rail.vbusBlocked ? 'high' : 'ok',
          label: rail.voltageV !== null ? `${rail.voltageV}V` : railNet,
          mechanism: rail.vbusBlocked ? '该 USB-C 端口 CC 端接异常，按未握手建模' : `${node.designator} 输入供电至 ${railNet}`,
        });
      }
    } else if (node.category === 'bridge') {
      const bridge = bridgeByDes.get(node.designator);
      if (bridge) {
        const fromRail = railsByNet.get(bridge.fromNet);
        const toRail = railsByNet.get(bridge.toNet);
        if (fromRail) {
          addEdge({
            id: `edge:${edges.length}`,
            kind: 'power_flow',
            fromId: fromRail.id,
            toId: node.id,
            net: bridge.fromNet,
            voltageV: fromRail.voltageV,
            phase: 0,
            severity: 'ok',
            label: fromRail.voltageV !== null ? `${fromRail.voltageV}V` : bridge.fromNet,
            mechanism: `${bridge.fromNet} 经防反/隔离器件 ${node.designator} 输入`,
          });
        }
        if (toRail) {
          addEdge({
            id: `edge:${edges.length}`,
            kind: 'power_flow',
            fromId: node.id,
            toId: toRail.id,
            net: bridge.toNet,
            voltageV: toRail.voltageV,
            phase: 0,
            severity: 'ok',
            label: toRail.voltageV !== null ? `${toRail.voltageV}V` : bridge.toNet,
            mechanism: `${node.designator} 导通至下游母线 ${bridge.toNet}`,
          });
        }
      }
    } else if (node.category === 'regulator') {
      const inNets = Array.from(
        new Set(comp.pins.filter((p) => p.net && VIN_PIN_RE.test(p.name.trim()) && railsByNet.has(p.net.trim())).map((p) => p.net.trim())),
      );
      const outNets = Array.from(
        new Set(comp.pins.filter((p) => p.net && VOUT_PIN_RE.test(p.name.trim()) && railsByNet.has(p.net.trim())).map((p) => p.net.trim())),
      );
      const effIn = inNets.length > 0 ? inNets : node.connectedRails.slice(0, 1);
      for (const inNet of effIn) {
        const rail = railsByNet.get(inNet);
        if (!rail) continue;
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'power_flow',
          fromId: rail.id,
          toId: node.id,
          net: inNet,
          voltageV: rail.voltageV,
          phase: 0,
          severity: 'ok',
          label: rail.voltageV !== null ? `${rail.voltageV}V IN` : inNet,
          mechanism: `${inNet} 为稳压/电源器件 ${node.designator} 输入供电`,
        });
      }
      for (const outNet of outNets) {
        if (effIn.includes(outNet)) continue;
        const rail = railsByNet.get(outNet);
        if (!rail) continue;
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'power_flow',
          fromId: node.id,
          toId: rail.id,
          net: outNet,
          voltageV: rail.voltageV,
          phase: 1,
          severity: 'ok',
          label: rail.voltageV !== null ? `${rail.voltageV}V OUT` : outNet,
          mechanism: `${node.designator} 建立受控电源轨 ${outNet}`,
        });
      }
    } else if (node.primaryRail && railsByNet.has(node.primaryRail)) {
      const rail = railsByNet.get(node.primaryRail)!;
      addEdge({
        id: `edge:${edges.length}`,
        kind: 'power_flow',
        fromId: rail.id,
        toId: node.id,
        net: rail.net,
        voltageV: rail.voltageV,
        phase: node.tier === 2 ? 1 : 2,
        severity: 'ok',
        label: rail.voltageV !== null ? `${rail.voltageV}V` : rail.net,
        mechanism: `${rail.net} 为 ${node.designator} 供电`,
      });
    }
  }

  // Convert findings into 4-phase fault events and pathology edges
  const events: PowerOnFaultEvent[] = [];
  const faultNets = new Set<string>();

  for (const f of powerOnFindings) {
    const { phase, edgeKind, pathologySummary } = classifyFindingPhaseAndEdge(f);
    const affectedNodeIds: string[] = [];
    for (const rawDes of f.designators) {
      const comp = resolveCompFromLabel(rawDes);
      if (comp) {
        const nid = compIdByDes.get(comp.designator);
        if (nid && !affectedNodeIds.includes(nid)) affectedNodeIds.push(nid);
      }
    }
    for (const net of f.nets) {
      const trimmed = net.trim();
      if (!trimmed) continue;
      faultNets.add(trimmed);
      const rail = railsByNet.get(trimmed);
      if (rail) {
        if (!affectedNodeIds.includes(rail.id)) affectedNodeIds.push(rail.id);
        if (edgeKind === 'fault_short') rail.status = 'shorted';
        else if (edgeKind === 'fault_overvoltage' && rail.status !== 'shorted') rail.status = 'overstressed';
      }
    }

    const evtId = `evt:${events.length}:${f.ruleId}`;
    let formula: string | undefined;
    let assumption: string | undefined;
    if (f.ruleId === 'DS-LDO-THERMAL-DISSIPATION' || f.ruleId === 'DERATE-RESISTOR-POWER' || f.ruleId === 'ELEC-POWER-RAIL-SHORT-RESISTOR') {
      for (const rawDes of f.designators) {
        const comp = resolveCompFromLabel(rawDes);
        const th = comp ? thermalByDes.get(comp.designator) : undefined;
        if (th) {
          formula = th.formula;
          assumption = th.assumption;
          break;
        }
      }
    }

    events.push({
      id: evtId,
      phase,
      timestampLabel: PHASE_META[phase].timestampLabel,
      severity: f.severity,
      ruleId: f.ruleId,
      title: f.title,
      pathologySummary,
      ...(formula ? { formula } : {}),
      ...(assumption ? { assumption } : {}),
      evidence: f.evidence,
      suggestion: f.suggestion,
      ...(f.datasheetUrl ? { datasheetUrl: f.datasheetUrl } : {}),
      designators: f.designators,
      nets: f.nets,
      affectedNodeIds,
    });

    for (const nid of affectedNodeIds) {
      const node = nodeById.get(nid);
      if (node) node.faultIds.push(evtId);
    }

    const edgeSev: PowerOnEdge['severity'] =
      f.severity === 'critical' ? 'critical' : f.severity === 'high' ? 'high' : 'medium';

    if (f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && affectedNodeIds.length >= 2) {
      const compNodes = affectedNodeIds
        .map((id) => nodeById.get(id))
        .filter((n): n is PowerOnComponentNode => Boolean(n));
      if (compNodes.length >= 2) {
        const sorted = [...compNodes].sort((a, b) => (b.supplyV ?? 0) - (a.supplyV ?? 0));
        const src = sorted[0];
        const dst = sorted[1];
        const dv = src.supplyV !== null && dst.supplyV !== null ? Math.abs(src.supplyV - dst.supplyV) : undefined;
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'fault_backpower_esd',
          fromId: src.id,
          toId: dst.id,
          net: f.nets[0] ?? '',
          ...(dv !== undefined ? { deltaV: round3(dv) } : {}),
          phase,
          severity: edgeSev,
          label: dv !== undefined ? `ESD 倒灌 ΔV=${dv.toFixed(1)}V` : '跨压 ESD 倒灌',
          mechanism: pathologySummary,
          findingRuleId: f.ruleId,
        });
      }
    } else if (f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && affectedNodeIds.length >= 1) {
      const targetNode = affectedNodeIds.map((id) => nodeById.get(id)).find(Boolean);
      const railNet = f.nets.find((n) => railsByNet.has(n));
      if (targetNode && railNet) {
        const rail = railsByNet.get(railNet)!;
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'fault_overvoltage',
          fromId: rail.id,
          toId: targetNode.id,
          net: rail.net,
          voltageV: rail.voltageV,
          phase,
          severity: edgeSev,
          label:
            rail.voltageV !== null && targetNode.absMaxV !== undefined
              ? `${rail.voltageV}V > ${targetNode.absMaxV}V`
              : `${rail.net} 越界`,
          mechanism: pathologySummary,
          findingRuleId: f.ruleId,
        });
      }
    } else if (edgeKind === 'fault_short' && f.nets.length >= 1) {
      const railNet = f.nets.find((n) => railsByNet.has(n));
      const targetNode = affectedNodeIds.map((id) => nodeById.get(id)).find(Boolean);
      if (railNet && targetNode) {
        addEdge({
          id: `edge:${edges.length}`,
          kind: 'fault_short',
          fromId: railsByNet.get(railNet)!.id,
          toId: targetNode.id,
          net: railNet,
          phase,
          severity: edgeSev,
          label: 'DEAD SHORT',
          mechanism: pathologySummary,
          findingRuleId: f.ruleId,
        });
      }
    }
  }

  // Fold healthy headers per rail when a large board has >= 5 healthy headers on the same rail
  const healthyHeadersByRail = new Map<string, PowerOnComponentNode[]>();
  for (const n of nodes) {
    if (n.category === 'header' && n.faultIds.length === 0 && !n.thermal && n.primaryRail) {
      const arr = healthyHeadersByRail.get(n.primaryRail) ?? [];
      arr.push(n);
      healthyHeadersByRail.set(n.primaryRail, arr);
    }
  }
  const foldedHeaderIds = new Set<string>();
  for (const [railNet, list] of healthyHeadersByRail.entries()) {
    if (list.length < 5) continue;
    const rail = railsByNet.get(railNet);
    if (!rail) continue;
    rail.healthyHeaderGroup = {
      count: list.length,
      designators: list.map((h) => h.designator),
    };
    for (const h of list) foldedHeaderIds.add(h.id);
  }
  const activeNodes = foldedHeaderIds.size > 0 ? nodes.filter((n) => !foldedHeaderIds.has(n.id)) : nodes;

  // Synthesize dynamic What-If thermal events when Ta / loadScale pushes a part >= 85°C
  for (const node of nodes) {
    const th = node.thermal;
    if (!th || th.tjC === null || th.tjC < 85 || th.model === 'rail_short') continue;
    const alreadyCovered = events.some(
      (e) =>
        e.phase === 3 &&
        e.affectedNodeIds.includes(node.id) &&
        (e.ruleId === 'DS-LDO-THERMAL-DISSIPATION' || e.ruleId === 'DERATE-RESISTOR-POWER'),
    );
    if (alreadyCovered) continue;
    const sev: PowerOnFaultEvent['severity'] = th.tjC >= 115 ? 'critical' : 'high';
    const evtId = `evt:${events.length}:SIM-THERMAL-HOTSPOT`;
    events.push({
      id: evtId,
      phase: 3,
      timestampLabel: PHASE_META[3].timestampLabel,
      severity: sev,
      ruleId: 'SIM-THERMAL-HOTSPOT',
      title: `实验工况热预警：${node.designator} 估算结温 ${th.tjC.toFixed(1)}°C`,
      pathologySummary: `在当前实验工况（Ta=${ambientTempC}°C，负载倍率=${loadScale.toFixed(1)}x）下，${node.designator} 稳态功耗 ${th.powerW?.toFixed(2) ?? '?'}W，估算结温超过安全降额门限。`,
      formula: th.formula,
      assumption: th.assumption,
      evidence: th.formula,
      suggestion: '可尝试降低负载电流、增大敷铜/散热过孔或改用开关降压方案。',
      designators: [node.designator],
      nets: node.primaryRail ? [node.primaryRail] : [],
      affectedNodeIds: [node.id],
    });
    node.faultIds.push(evtId);
  }

  const rails = [...railsByNet.values()];
  const unknownRailCount = rails.filter(r => r.voltageV === null).length;
  const hasTopology = snapshot.schDocumentState !== 'not_available' && snapshot.netlistSource !== 'canvas_fallback' &&
    populated.some(c => !isMechanicalOrMountingPart(c) && c.pins.some(p => railsByNet.has(p.net.trim())) &&
      new Set(c.pins.map(p => p.net.trim()).filter(Boolean)).size >= 2);
  const evidence = [
    rails.some(r => r.role === 'input' && r.status === 'nominal') && !unknownRailCount,
    nodes.some(n => n.category === 'regulator' && n.supplyV !== null &&
      n.connectedRails.some(net => net !== n.primaryRail && railsByNet.get(net)?.role === 'regulated')),
    nodes.some(n => n.category === 'ic' && n.supplyV !== null),
    [...thermalByDes.values()].some(t => t.tjC !== null),
  ];
  const phases: PowerOnPhaseSummary[] = PHASE_META.map((meta) => {
    const phaseEvents = events.filter((e) => e.phase === meta.index);
    let status: PowerOnPhaseSummary['status'] = hasTopology && evidence[meta.index] && !incompletePhases.has(meta.index) ? 'PASS' : 'UNKNOWN';
    if (phaseEvents.some((e) => e.severity === 'critical' || e.severity === 'high')) status = 'FAIL';
    else if (phaseEvents.length > 0) status = 'WARN';
    return { ...meta, status, eventIds: phaseEvents.map((e) => e.id) };
  });

  let worstTjC: number | null = null;
  let worstThermalDesignator: string | undefined;
  let totalEstimatedPowerW = 0;
  for (const node of nodes) {
    const th = node.thermal;
    if (!th) continue;
    if (th.powerW !== null && th.model !== 'rail_short') {
      totalEstimatedPowerW += th.powerW;
    }
    if (th.tjC !== null && (worstTjC === null || th.tjC > worstTjC)) {
      worstTjC = th.tjC;
      worstThermalDesignator = node.designator;
    }
  }

  const criticalCount = events.filter((e) => e.severity === 'critical').length;
  const highCount = events.filter((e) => e.severity === 'high').length;
  const mediumCount = events.filter((e) => e.severity === 'medium').length;

  const overallVerdict: PowerOnSimulationModel['boardSummary']['overallVerdict'] =
    criticalCount > 0
      ? 'DAMAGE_RISK'
      : highCount > 0 || mediumCount > 0
        ? 'INSTABILITY_RISK'
        : !hasTopology || unknownRailCount > 0 || unknown.length > 0 || !evidence[0]
          ? 'INCOMPLETE_DATA'
          : 'NOMINAL';

  // Build compact PCB geometry with human-readable footprints & safe outline bounds
  const hasPcbData = Boolean(
    (snapshot.pcbComponents && snapshot.pcbComponents.length > 0) ||
      (snapshot.pcbTraceSegments && snapshot.pcbTraceSegments.length > 0) ||
      snapshot.pcbBoardOutlineMil,
  );
  let pcbGeometry: PowerOnPcbGeometry | undefined;
  let pcbUnavailableReason: string | undefined;

  if (hasPcbData) {
    const pcbComps: PowerOnPcbGeometry['components'] = (snapshot.pcbComponents ?? []).map((pc) => {
      const node = nodeById.get(`comp:${pc.designator}`);
      const orig = compByUpperDes.get(pc.designator.trim().toUpperCase());
      const th = thermalByDes.get(pc.designator);
      const cleanFp = resolveHumanFootprint(orig?.footprint, pc.footprint);
      const fallbackCat: PowerOnComponentNode['category'] = orig
        ? isExplicitPowerInputConnector(orig)
          ? 'source'
          : isConnectorComponent(orig)
            ? 'header'
            : isCapacitor(orig)
              ? 'capacitor'
              : isResistor(orig)
                ? 'resistor'
                : isLed(orig)
                  ? 'led'
                  : isTwoPinDiode(orig)
                    ? 'diode'
                    : 'other'
        : 'other';

      return {
        designator: pc.designator,
        partNumber: node?.partNumber ?? orig?.partNumber ?? pc.designator,
        ...(cleanFp ? { footprint: cleanFp } : {}),
        pinCount: orig?.pins.length ?? 0,
        layer: pc.layer,
        xMil: pc.xMil,
        yMil: pc.yMil,
        ...(pc.rotationDeg !== undefined ? { rotationDeg: pc.rotationDeg } : {}),
        category: node?.category ?? fallbackCat,
        severity: node?.severity ?? 'ok',
        tjC: th?.tjC ?? null,
        powerW: th?.powerW ?? null,
        thermalStatus: th?.thermalStatus ?? 'unknown',
        primaryRail: node?.primaryRail ?? null,
      };
    });

    const mountingHoles = (snapshot.pcbPads ?? [])
      .filter((p) => !p.designator && (p.isMountingHole || p.layer === 12 || (p.drillMil ?? 0) >= 60))
      .map((p) => ({
        xMil: p.xMil,
        yMil: p.yMil,
        radiusMil: Math.max(20, (p.padWidthMil ?? ((p.drillMil ?? 60) * 1.6)) / 2),
      }));

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const expand = (x: number, y: number) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    };

    if (snapshot.pcbBoardOutlineMil) {
      expand(snapshot.pcbBoardOutlineMil.minX, snapshot.pcbBoardOutlineMil.minY);
      expand(snapshot.pcbBoardOutlineMil.maxX, snapshot.pcbBoardOutlineMil.maxY);
    } else {
      for (const c of pcbComps) {
        const { hx, hy } = estimateFootprintHalfExtentMil(c.footprint, c.category, c.pinCount ?? 0);
        expand(c.xMil - hx, c.yMil - hy);
        expand(c.xMil + hx, c.yMil + hy);
      }
      for (const p of snapshot.pcbPads ?? []) expand(p.xMil, p.yMil);
      for (const seg of snapshot.pcbTraceSegments ?? []) {
        expand(seg.x1Mil, seg.y1Mil);
        expand(seg.x2Mil, seg.y2Mil);
      }
      for (const v of snapshot.pcbVias ?? []) expand(v.xMil, v.yMil);
      if (Number.isFinite(minX)) {
        minX -= 65;
        minY -= 65;
        maxX += 65;
        maxY += 65;
      }
    }

    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      const classifyNetKind = (net: string): 'power' | 'fault' | 'signal' => {
        const t = net.trim();
        if (faultNets.has(t)) return 'fault';
        if (railsByNet.has(t) && !GROUND_NET_RE.test(t)) return 'power';
        return 'signal';
      };

      const priority = { fault: 0, power: 1, signal: 2 } as const;
      const padPriority = { fault: 0, hole: 1, power: 2, signal: 3 } as const;
      const traces = (snapshot.pcbTraceSegments ?? [])
        .map((seg) => ({
          net: seg.net,
          layer: seg.layer,
          x1Mil: seg.x1Mil,
          y1Mil: seg.y1Mil,
          x2Mil: seg.x2Mil,
          y2Mil: seg.y2Mil,
          widthMil: seg.widthMil,
          kind: classifyNetKind(seg.net),
        }))
        .sort((a, b) => priority[a.kind] - priority[b.kind])
        .slice(0, MAX_PCB_TRACES);

      const vias = (snapshot.pcbVias ?? [])
        .map((v) => ({
          net: v.net,
          xMil: v.xMil,
          yMil: v.yMil,
          diameterMil: v.diameterMil,
          kind: classifyNetKind(v.net),
        }))
        .sort((a, b) => priority[a.kind] - priority[b.kind])
        .slice(0, MAX_PCB_VIAS);

      const exactPads = (snapshot.pcbPads ?? [])
        .filter((p) => !p.isMountingHole && Boolean(p.designator))
        .map((p) => {
          const nk = p.net ? classifyNetKind(p.net) : 'signal';
          const kind: 'power' | 'fault' | 'signal' | 'hole' = nk === 'fault' ? 'fault' : p.drillMil && p.drillMil > 0 ? 'hole' : nk;
          return {
            designator: p.designator,
            pinNumber: p.pinNumber,
            net: p.net,
            layer: p.layer,
            xMil: p.xMil,
            yMil: p.yMil,
            widthMil: p.padWidthMil ?? 24,
            heightMil: p.padHeightMil ?? p.padWidthMil ?? 24,
            ...(p.drillMil !== undefined ? { drillMil: p.drillMil } : {}),
            shape: p.shape ?? 'rect',
            ...(p.rotationDeg !== undefined ? { rotationDeg: p.rotationDeg } : {}),
            kind,
          };
        })
        .sort((a, b) => padPriority[a.kind] - padPriority[b.kind])
        .slice(0, 2400);

      const hasBottomComponents = pcbComps.some((c) => c.layer === 2) || traces.some((tr) => tr.layer === 2);
      const geometrySource: 'epcb2_exact' | 'component_fallback' =
        exactPads.length >= Math.max(4, pcbComps.length) ? 'epcb2_exact' : 'component_fallback';

      pcbGeometry = {
        outlineMil: { minX, minY, maxX, maxY },
        ...(snapshot.pcbOutlinePaths?.length ? { outlinePaths: snapshot.pcbOutlinePaths } : {}),
        ...(mountingHoles.length > 0 ? { mountingHoles } : {}),
        ...(exactPads.length > 0 ? { pads: exactPads } : {}),
        ...(snapshot.pcbSilkscreenPaths?.length ? { silkscreenPaths: snapshot.pcbSilkscreenPaths.slice(0, 2400) } : {}),
        hasBottomComponents,
        geometrySource,
        components: pcbComps,
        traces,
        vias,
      };
    } else {
      pcbUnavailableReason = 'PCB 几何坐标边界无效，已自动切换至电源树与病理传播视图。';
    }
  } else {
    pcbUnavailableReason = '当前工程未包含已布局/布线的 PCB 几何数据，已诚实降级为电源树视图。';
  }

  return {
    schemaVersion: 1,
    boardSummary: {
      projectName: snapshot.projectName,
      ...(snapshot.boardName ? { boardName: snapshot.boardName } : {}),
      hasSchematic: snapshot.schDocumentState !== 'not_available',
      hasPcbGeometry: Boolean(pcbGeometry),
      ...(pcbUnavailableReason ? { pcbUnavailableReason } : {}),
      componentCount: snapshot.components.length,
      netCount: snapshot.nets.length,
      overallVerdict,
      worstTjC,
      ...(worstThermalDesignator ? { worstThermalDesignator } : {}),
      totalEstimatedPowerW: round3(totalEstimatedPowerW),
      criticalCount,
      highCount,
      mediumCount,
      unknownRailCount,
      vbusBlockedByMissingCc: [...railsByNet.values()].some(r => r.vbusBlocked),
    },
    conditions: {
      ambientTempC,
      loadScale,
      railVoltageOverrides,
      forceVbusSupply,
      componentPowerOverridesW,
    },
    phases,
    rails: Array.from(railsByNet.values()),
    nodes: activeNodes,
    edges: activeNodes.length === nodes.length ? edges : edges.filter((e) => !foldedHeaderIds.has(e.fromId) && !foldedHeaderIds.has(e.toId)),
    events,
    ...(unknown.length ? { unknownFindings: unknown.map(({ ruleId, designators, nets, evidence }) =>
      ({ ruleId, designators, nets, evidence })) } : {}),
    ...(pcbGeometry ? { pcbGeometry } : {}),
  };
}
