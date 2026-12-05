import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { parseVoltageFromNetName, type AuditFinding, type Severity } from '../analyzer/rules.ts';

export interface PinDatasheetRule {
  pinNameRegex: string;
  mustNotFloat?: boolean;
  /** Optional regex of forbidden net names (e.g. GND on active-low RESET, or 5V on CH340 V3). */
  mustNotConnectToNetRegex?: string;
  wrongNetRuleCode?: string;
  wrongNetTitle?: string;
  whenSupplyAboveV?: number;
  severity: Severity;
  ruleCode: string;
  sectionRef: string;
  title: string;
  requirement: string;
  suggestion: string;
}

export interface LinearRegulatorThermalRule {
  vinPinRegex: string;
  voutNominal: number;
  minDropoutV: number;
  maxSafeDropV: number;
  rThetaJaCPerW: number;
  assumedLoadCurrentA: number;
  sectionRef: string;
}

export interface DatasheetVoltageConstraints {
  operatingRange?: { min: number; max: number; source: string };
  discreteRails?: { values: number[]; toleranceByRail?: Record<number, number>; source: string };
  absoluteMaximum?: { max: number; min?: number; source: string };
}

export interface DatasheetConstraintProfile {
  profileId: string;
  partNumberRegex: string;
  lcscIds?: string[];
  /** Explicit EP/thermal pad connection mandated by package datasheet; omit if unknown. */
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  epSectionRef?: string;
  voltageConstraints?: DatasheetVoltageConstraints;
  summary: string;
  pinRules?: PinDatasheetRule[];
  linearRegulator?: LinearRegulatorThermalRule;
}

export const BUILTIN_DATASHEET_PROFILES: DatasheetConstraintProfile[] = [
  {
    profileId: 'TP4056-CHARGER',
    partNumberRegex: '^TP4056',
    lcscIds: ['C16581', 'C382139'],
    epConnection: 'GND',
    epSectionRef: 'TP4056 Datasheet §Package Thermal Pad (ESOP-8 Exposed Pad -> GND)',
    voltageConstraints: {
      operatingRange: { min: 4.0, max: 8.0, source: 'TP4056 Datasheet §Electrical Characteristics (VCC 4.0V~8.0V)' },
      absoluteMaximum: { min: -0.3, max: 8.5, source: 'TP4056 Datasheet §Absolute Maximum Ratings (VCC -0.3V~8.5V)' },
    },
    summary: '1A 线性锂电充电管理：PROG 须接 1.2kΩ~10kΩ 设定充电电流；不用 NTC 时 TEMP 须接 GND；ESOP-8 底部散热焊盘 EP 按手册须接 GND。',
    pinRules: [
      {
        pinNameRegex: '^PROG$',
        mustNotFloat: true,
        mustNotConnectToNetRegex: '^(?:\\+)?(vbus|5v0?|3v3|3\\.3v|12v|vcc|vdd)',
        wrongNetRuleCode: 'DS-TP4056-PROG-WRONG-NET',
        wrongNetTitle: '规格书约束违规：TP4056 PROG 引脚误接电源轨（应经设定电阻接地）',
        severity: 'high',
        ruleCode: 'DS-TP4056-PROG-OPEN',
        sectionRef: 'TP4056 Datasheet §Pin Description (Pin 2 PROG)',
        title: '规格书约束违规：TP4056 PROG 充电电流设定脚悬空',
        requirement: 'PROG 引脚通过 Rprog 对地电阻设定恒流充电电流 I_BAT = 1200V / Rprog，悬空或误接电源将导致无法正常充电或芯片异常。',
        suggestion: '在 PROG(#2) 与 GND 之间串联 1.2kΩ（1A）~ 10kΩ（130mA）精度 1% 电阻。',
      },
    ],
  },
  {
    profileId: 'NE555-TIMER',
    partNumberRegex: '^(NE555|LM555|SA555|SE555|TLC555)',
    lcscIds: ['C46749'],
    voltageConstraints: {
      operatingRange: { min: 4.5, max: 16.0, source: 'TI NE555 Datasheet §6.3 Recommended Operating Conditions (VCC 4.5V~16V)' },
      absoluteMaximum: { min: -0.3, max: 18.0, source: 'TI NE555 Datasheet §6.1 Absolute Maximum Ratings (VCC 18V)' },
    },
    summary: '555 定时器：推荐工作电压 VCC 4.5V~16V（绝对最大 18V），RESET#(Pin 4) 低电平有效（<0.7V 强制复位），不用时严禁悬空须接 VCC。',
    pinRules: [
      {
        pinNameRegex: '^RESET#?$',
        mustNotFloat: true,
        mustNotConnectToNetRegex: '^(gnd|vss|agnd|dgnd|pgnd|0v)$',
        wrongNetRuleCode: 'DS-NE555-RESET-TIED-GND',
        wrongNetTitle: '规格书约束违规：555 定时器低有效 RESET 引脚误接 GND（芯片被永久复位）',
        severity: 'medium',
        ruleCode: 'DS-NE555-RESET-FLOAT',
        sectionRef: 'TI NE555 Datasheet §7.4 Functional Modes (Pin 4 RESET)',
        title: '规格书约束违规：555 定时器低有效 RESET 引脚悬空',
        requirement: 'RESET 引脚阈值约 0.7V，悬空易误复位，误接 GND 将强制永久复位导致无法起振。',
        suggestion: '不使用外部复位时，请将 RESET(#4) 直接连接至 VCC。',
      },
    ],
  },
  {
    profileId: 'STM32F1-MCU',
    partNumberRegex: '^STM32F103',
    lcscIds: ['C8734'],
    voltageConstraints: {
      operatingRange: { min: 2.0, max: 3.6, source: 'ST STM32F103x8 Datasheet §5.3.1 General Operating Conditions (VDD 2.0V~3.6V)' },
      absoluteMaximum: { min: -0.3, max: 4.0, source: 'ST STM32F103x8 Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)' },
    },
    summary: 'STM32F103 MCU：推荐 VDD/VDDA 2.0V~3.6V（绝对最大 4.0V）；BOOT0 严禁悬空，须经 10kΩ 下拉至 GND 以从主闪存启动。',
    pinRules: [
      {
        pinNameRegex: '^BOOT0$',
        mustNotFloat: true,
        severity: 'high',
        ruleCode: 'DS-STM32-BOOT0-FLOAT',
        sectionRef: 'ST AN2586 §4.1 Boot Configuration (BOOT0)',
        title: '规格书约束违规：STM32 BOOT0 启动模式选择脚悬空',
        requirement: '上电复位第 4 个 SYSCLK 上升沿锁存 BOOT0 电平，引脚高阻悬空会导致随机进入内置 Bootloader 无法运行用户固件。',
        suggestion: '将 BOOT0 串联 10kΩ 下拉电阻至 GND（若需 ISP 升级可预留跳线至 3V3）。',
      },
    ],
  },
  {
    profileId: 'CH340-USB-UART',
    partNumberRegex: '^CH340[CGNTEB]?',
    lcscIds: ['C84681', 'C14267'],
    voltageConstraints: {
      discreteRails: {
        values: [3.3, 5.0],
        toleranceByRail: { 3.3: 0.3, 5.0: 0.5 },
        source: 'WCH CH340 Datasheet §6 Electrical Parameters (3.3V mode: 3.0~3.6V; 5V mode: 4.5~5.5V)',
      },
      absoluteMaximum: { min: -0.5, max: 6.5, source: 'WCH CH340 Datasheet §5 Absolute Maximum Ratings (VCC 6.5V)' },
    },
    summary: 'CH340 USB 转串口：离散支持 5V 或 3.3V 模式；5V 供电时 V3 引脚必须外接 100nF 退耦电容至 GND；3.3V 供电时 V3 直连 3.3V。',
    pinRules: [
      {
        pinNameRegex: '^V3$',
        mustNotFloat: true,
        mustNotConnectToNetRegex: '^(?:\\+)?(vbus|5v0?|vcc_5v|vdd_5v|usb_5v|12v)$',
        wrongNetRuleCode: 'DS-CH340-V3-WRONG-NET',
        wrongNetTitle: '规格书约束违规：CH340 在 5V 供电下 V3 引脚严禁直连 5V 电源轨',
        whenSupplyAboveV: 4.2,
        severity: 'high',
        ruleCode: 'DS-CH340-V3-DECOUPLE',
        sectionRef: 'WCH CH340 Datasheet §5 Power Supply (V3 Pin)',
        title: '规格书约束违规：CH340 在 5V 供电下 V3 内部稳压输出脚悬空',
        requirement: '当 VCC 接 5V 时，芯片内部 3.3V LDO 通过 V3 引脚供电给 USB 收发器，V3 悬空会导致枚举失败，误接 5V 可能损坏内部稳压器。',
        suggestion: '在 CH340 的 V3 引脚与 GND 之间就近连接一颗 100nF (0.1uF) 退耦电容。',
      },
    ],
  },
  {
    profileId: 'AMS1117-3V3-LDO',
    partNumberRegex: '^AMS1117[-_]3\\.?3',
    lcscIds: ['C6186'],
    voltageConstraints: {
      operatingRange: { min: 4.5, max: 15.0, source: 'AMS1117 Datasheet §Electrical Characteristics (VIN 4.5V~15V for 3.3V out)' },
      absoluteMaximum: { max: 15.0, source: 'AMS1117 Datasheet §Absolute Maximum Ratings (VIN max 15V)' },
    },
    summary: 'AMS1117-3.3 线性稳压器：推荐输入 4.5V~15V（绝对最大 15V），典型压差 1.1V，SOT-223 典型热阻 RθJA≈90°C/W。',
    linearRegulator: {
      vinPinRegex: '^(VIN|IN)$',
      voutNominal: 3.3,
      minDropoutV: 1.1,
      maxSafeDropV: 5.5,
      rThetaJaCPerW: 90,
      assumedLoadCurrentA: 0.15,
      sectionRef: 'AMS1117 Datasheet §Thermal Considerations (SOT-223 RθJA≈90°C/W)',
    },
  },
];

export function loadProjectDatasheetProfilesWithWarnings(projectRootDir?: string): {
  profiles: DatasheetConstraintProfile[];
  warnings: string[];
} {
  const custom: DatasheetConstraintProfile[] = [];
  const warnings: string[] = [];
  if (projectRootDir) {
    const dsDir = join(projectRootDir, 'datasheets');
    if (existsSync(dsDir)) {
      for (const fn of readdirSync(dsDir)) {
        if (!fn.toLowerCase().endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
          if (Array.isArray(parsed)) custom.push(...parsed);
          else if (parsed && typeof parsed === 'object') custom.push(parsed as DatasheetConstraintProfile);
        } catch (err) {
          warnings.push(`${fn}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }
  return { profiles: [...custom, ...BUILTIN_DATASHEET_PROFILES], warnings };
}

export function loadProjectDatasheetProfiles(projectRootDir?: string): DatasheetConstraintProfile[] {
  return loadProjectDatasheetProfilesWithWarnings(projectRootDir).profiles;
}

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  // P3-34: Do not match bare-IC datasheet profiles against assembled breakout modules (e.g. TP4056-MODULE)
  if (/[-_ ]module\b|模块/i.test(`${comp.partNumber} ${comp.displayName}`)) {
    return undefined;
  }
  return profiles.find((p) => {
    if (comp.lcscId && p.lcscIds?.includes(comp.lcscId)) return true;
    return new RegExp(p.partNumberRegex, 'i').test(comp.partNumber);
  });
}

function getComponentSupplyVoltage(comp: ProjectComponent): number | null {
  // P1-29: Scan ALL positive power pins and take the highest rail so e.g. VDD(3V3) cannot mask VCC(5V)
  let maxV: number | null = null;
  for (const p of comp.pins) {
    if (!p.net || !/^(vcc|vdd|vin|vbus|vbat)$/i.test(p.name)) continue;
    const v = parseVoltageFromNetName(p.net);
    if (v !== null && (maxV === null || v > maxV)) {
      maxV = v;
    }
  }
  return maxV;
}

export function runCrossDatasheetChecks(
  snapshot: ProjectSnapshot,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  for (const comp of snapshot.components) {
    const profile = matchDatasheetProfile(comp, profiles);
    if (!profile) continue;

    const compSupplyV = getComponentSupplyVoltage(comp);
    const label = /\?$/.test(comp.designator) ? `${comp.designator}[${comp.partNumber}]` : comp.designator;

    for (const pr of profile.pinRules ?? []) {
      if (pr.whenSupplyAboveV !== undefined && (compSupplyV === null || compSupplyV <= pr.whenSupplyAboveV)) {
        continue;
      }
      const pinRe = new RegExp(pr.pinNameRegex, 'i');
      const matchedPins = comp.pins.filter((p) => pinRe.test(p.name));
      for (const mp of matchedPins) {
        if (pr.mustNotFloat && !mp.net) {
          findings.push({
            ruleId: pr.ruleCode,
            category: 'electrical',
            severity: pr.severity,
            title: pr.title,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [`${label}.${mp.name}(#${mp.number})`],
            evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 引脚悬空。${pr.requirement}`,
            suggestion: pr.suggestion,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        } else if (pr.mustNotConnectToNetRegex && mp.net) {
          const forbiddenRe = new RegExp(pr.mustNotConnectToNetRegex, 'i');
          if (forbiddenRe.test(mp.net.trim())) {
            findings.push({
              ruleId: pr.wrongNetRuleCode || `${pr.ruleCode}-WRONG-NET`,
              category: 'electrical',
              severity: 'critical',
              title: pr.wrongNetTitle || `${pr.title}（误接禁止网络 ${mp.net}）`,
              designators: [label],
              componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
              nets: [mp.net, `${label}.${mp.name}(#${mp.number})`],
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 误接至 ${mp.net}。${pr.requirement}`,
              suggestion: pr.suggestion,
              datasheetUrl: comp.datasheetUrl,
              autoFixable: false,
            });
          }
        }
      }
    }

    // P1-28: Verify explicit EP/thermal pad connection (e.g. TP4056 EP connected to 5V instead of GND)
    if (profile.epConnection === 'GND') {
      const epPins = comp.pins.filter((p) => /^(ep|pad|thermal_pad|exposed_pad|epd)$/i.test(p.name) && p.net);
      for (const ep of epPins) {
        if (!/^(gnd|vss|agnd|dgnd|pgnd|0v)$/i.test(ep.net.trim())) {
          findings.push({
            ruleId: 'DS-EP-WRONG-NET',
            category: 'electrical',
            severity: 'critical',
            title: `规格书约束违规：${label} 底部散热焊盘 EP 误接至非地网络 ${ep.net}`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [ep.net, `${label}.${ep.name}(#${ep.number})`],
            evidence: `[${profile.epSectionRef || profile.profileId}] 规格书明确规定 ${comp.partNumber} 的散热焊盘 ${ep.name}(#${ep.number}) 必须接 GND，但当前误接至 ${ep.net}（短路/烧毁风险）。`,
            suggestion: '立即将散热焊盘 EP 改接至 GND 铺铜网络。',
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        }
      }
    }

    if (profile.linearRegulator) {
      const lr = profile.linearRegulator;
      const vinRe = new RegExp(lr.vinPinRegex, 'i');
      const vinPin = comp.pins.find((p) => vinRe.test(p.name) && p.net);
      const vinV = vinPin ? parseVoltageFromNetName(vinPin.net) : null;
      if (vinPin && vinV !== null) {
        const dropV = Number((vinV - lr.voutNominal).toFixed(2));
        if (dropV < lr.minDropoutV) {
          findings.push({
            ruleId: 'DS-LDO-DROPOUT-UNDERVOLT',
            category: 'electrical',
            severity: 'high',
            title: `规格书约束违规：LDO 输入压差不足（${dropV}V < ${lr.minDropoutV}V）`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入接入 ${vinPin.net}(${vinV}V)，压差仅 ${dropV}V，低于规格书最小低压差 ${lr.minDropoutV}V，输出无法稳压在 ${lr.voutNominal}V。`,
            suggestion: `提高输入电源电压至 >= ${(lr.voutNominal + lr.minDropoutV).toFixed(1)}V，或更换超低压差 LDO。`,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        } else if (dropV > lr.maxSafeDropV) {
          const iAssumedMa = Math.round(lr.assumedLoadCurrentA * 1000);
          const pdAssumedW = (dropV * lr.assumedLoadCurrentA).toFixed(2);
          const tempRiseAssumed = Math.round(dropV * lr.assumedLoadCurrentA * lr.rThetaJaCPerW);
          findings.push({
            ruleId: 'DS-LDO-THERMAL-DISSIPATION',
            category: 'derating',
            severity: 'medium',
            title: `规格书热降额预警：线性稳压器压差较高（ΔV=${dropV}V）存在热耗散风险`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入 ${vinV}V、输出 ${lr.voutNominal}V，压差 ${dropV}V；按简化线性稳压模型 P≈(Vin-Vout)*Iout，假设负载电流 Iout=${iAssumedMa}mA 且典型热阻 RθJA≈${lr.rThetaJaCPerW}°C/W 时，估算功耗约 ${pdAssumedW}W、估算温升约 +${tempRiseAssumed}°C（基于工况假设的理论估算，实际温升取决于真实负载电流与 PCB 敷铜面积）。`,
            suggestion: '请结合真实负载电流与铜皮散热面积复核温升；若持续电流较大，建议改用同步降压 DC-DC 或增加散热过孔阵。',
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
          });
        }
      }
    }
  }

  return findings;
}
