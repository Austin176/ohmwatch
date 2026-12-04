import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { parseVoltageFromNetName, type AuditFinding, type Severity } from '../analyzer/rules.ts';

export interface PinDatasheetRule {
  pinNameRegex: string;
  mustNotFloat?: boolean;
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
  sectionRef: string;
}

export interface DatasheetConstraintProfile {
  profileId: string;
  partNumberRegex: string;
  lcscIds?: string[];
  epMustTieGnd?: boolean;
  summary: string;
  pinRules?: PinDatasheetRule[];
  linearRegulator?: LinearRegulatorThermalRule;
}

export const BUILTIN_DATASHEET_PROFILES: DatasheetConstraintProfile[] = [
  {
    profileId: 'TP4056-CHARGER',
    partNumberRegex: '^TP4056',
    lcscIds: ['C16581', 'C382139'],
    epMustTieGnd: true,
    summary: '1A 线性锂电充电管理：PROG 须接 1.2kΩ~10kΩ 设定充电电流；不用 NTC 时 TEMP 须接 GND；EP 散热焊盘须接 GND。',
    pinRules: [
      {
        pinNameRegex: '^PROG$',
        mustNotFloat: true,
        severity: 'high',
        ruleCode: 'DS-TP4056-PROG-OPEN',
        sectionRef: 'TP4056 Datasheet §Pin Description (Pin 2 PROG)',
        title: '规格书约束违规：TP4056 PROG 充电电流设定脚悬空',
        requirement: 'PROG 引脚通过 Rprog 对地电阻设定恒流充电电流 I_BAT = 1200V / Rprog，悬空将导致无法正常充电。',
        suggestion: '在 PROG(#2) 与 GND 之间串联 1.2kΩ（1A）~ 10kΩ（130mA）精度 1% 电阻。',
      },
    ],
  },
  {
    profileId: 'NE555-TIMER',
    partNumberRegex: '^(NE555|LM555|SA555|SE555|TLC555)',
    lcscIds: ['C46749'],
    summary: '555 定时器：VCC 4.5V~16V（双极型），RESET#(Pin 4) 低电平有效（<0.7V 强制复位），不用时严禁悬空须接 VCC。',
    pinRules: [
      {
        pinNameRegex: '^RESET#?$',
        mustNotFloat: true,
        severity: 'medium',
        ruleCode: 'DS-NE555-RESET-FLOAT',
        sectionRef: 'TI NE555 Datasheet §7.4 Functional Modes (Pin 4 RESET)',
        title: '规格书约束违规：555 定时器低有效 RESET 引脚悬空',
        requirement: 'RESET 引脚阈值约 0.7V，悬空时易受耦合噪声触发误复位导致停振。',
        suggestion: '不使用外部复位时，请将 RESET(#4) 直接连接至 VCC。',
      },
    ],
  },
  {
    profileId: 'STM32F1-MCU',
    partNumberRegex: '^STM32F103',
    lcscIds: ['C8734'],
    summary: 'STM32F103 MCU：VDD/VDDA 2.0V~3.6V（PA0~PA7 等模拟复用脚非 5V 耐受）；BOOT0 严禁悬空，须经 10kΩ 下拉至 GND 以从主闪存启动。',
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
    summary: 'CH340 USB 转串口：5V 供电时 V3 引脚必须外接 100nF 退耦电容至 GND（严禁悬空或误接 5V）；3.3V 供电时 V3 直连 3.3V。',
    pinRules: [
      {
        pinNameRegex: '^V3$',
        mustNotFloat: true,
        whenSupplyAboveV: 4.2,
        severity: 'high',
        ruleCode: 'DS-CH340-V3-DECOUPLE',
        sectionRef: 'WCH CH340 Datasheet §5 Power Supply (V3 Pin)',
        title: '规格书约束违规：CH340 在 5V 供电下 V3 内部稳压输出脚悬空',
        requirement: '当 VCC 接 5V 时，芯片内部 3.3V LDO 通过 V3 引脚供电给 USB 收发器，V3 悬空会导致 USB 枚举失败或断连。',
        suggestion: '在 CH340 的 V3 引脚与 GND 之间就近连接一颗 100nF (0.1uF) 退耦电容。',
      },
    ],
  },
  {
    profileId: 'AMS1117-3V3-LDO',
    partNumberRegex: '^AMS1117[-_]3\\.?3',
    lcscIds: ['C6186'],
    summary: 'AMS1117-3.3 线性稳压器：最大输入 15V，典型压差 1.1V，SOT-223 热阻 RθJA≈90°C/W，高压差下功耗 Pd=(Vin-3.3)*Iload 极易过热保护。',
    linearRegulator: {
      vinPinRegex: '^(VIN|IN)$',
      voutNominal: 3.3,
      minDropoutV: 1.1,
      maxSafeDropV: 5.5,
      rThetaJaCPerW: 90,
      sectionRef: 'AMS1117 Datasheet §Thermal Considerations (SOT-223 RθJA≈90°C/W)',
    },
  },
];

export function loadProjectDatasheetProfiles(projectRootDir?: string): DatasheetConstraintProfile[] {
  const custom: DatasheetConstraintProfile[] = [];
  if (projectRootDir) {
    const dsDir = join(projectRootDir, 'datasheets');
    if (existsSync(dsDir)) {
      for (const fn of readdirSync(dsDir)) {
        if (!fn.toLowerCase().endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
          if (Array.isArray(parsed)) custom.push(...parsed);
          else if (parsed && typeof parsed === 'object') custom.push(parsed as DatasheetConstraintProfile);
        } catch {
          // Ignore malformed custom profile
        }
      }
    }
  }
  return [...custom, ...BUILTIN_DATASHEET_PROFILES];
}

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  return profiles.find((p) => {
    if (comp.lcscId && p.lcscIds?.includes(comp.lcscId)) return true;
    return new RegExp(p.partNumberRegex, 'i').test(comp.partNumber);
  });
}

function getComponentSupplyVoltage(comp: ProjectComponent): number | null {
  for (const p of comp.pins) {
    if (!p.net || !/^(vcc|vdd|vin|vbus|vbat)$/i.test(p.name)) continue;
    const v = parseVoltageFromNetName(p.net);
    if (v !== null) return v;
  }
  return null;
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
            nets: [`${label}.${mp.name}(#${mp.number})`],
            evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 引脚悬空。${pr.requirement}`,
            suggestion: pr.suggestion,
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
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入接入 ${vinPin.net}(${vinV}V)，压差仅 ${dropV}V，低于规格书最小低压差 ${lr.minDropoutV}V，输出无法稳压在 ${lr.voutNominal}V。`,
            suggestion: `提高输入电源电压至 >= ${(lr.voutNominal + lr.minDropoutV).toFixed(1)}V，或更换超低压差 LDO。`,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        } else if (dropV > lr.maxSafeDropV) {
          const pdAt150mA = (dropV * 0.15).toFixed(2);
          const tempRise = Math.round(dropV * 0.15 * lr.rThetaJaCPerW);
          findings.push({
            ruleId: 'DS-LDO-THERMAL-DISSIPATION',
            category: 'derating',
            severity: 'medium',
            title: `规格书热降额预警：线性稳压器压差过高（ΔV=${dropV}V）易过温关断`,
            designators: [label],
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入 ${vinV}V、输出 ${lr.voutNominal}V，压差达 ${dropV}V；仅在 150mA 负载下热耗散即达 ${pdAt150mA}W（估算温升 ΔT≈+${tempRise}°C），极易触发芯片过热保护。`,
            suggestion: '若负载电流 > 80mA，建议改用同步降压 DC-DC 芯片，或在 PCB 上对散热焊盘做大面积铺铜并打散热过孔阵。',
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        }
      }
    }
  }

  return findings;
}
