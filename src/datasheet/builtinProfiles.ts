// SPDX-License-Identifier: AGPL-3.0-only
import { precisionProfiles } from './precisionDevices.ts';
import { mcuProfiles } from './wave1_hot_profiles_mcu.ts';
import { usbProfiles } from './wave1_hot_profiles_usb.ts';
import { powerProfiles } from './wave1_hot_profiles_power.ts';
import { motorProfiles } from './wave1_hot_profiles_motor.ts';
import { analogProfiles } from './wave1_hot_profiles_analog.ts';
import { busProfiles } from './wave1_hot_profiles_bus.ts';
import { sensorProfiles } from './wave1_hot_profiles_sensor.ts';
import { peripheralProfiles } from './wave1_hot_profiles_peripheral.ts';
import type { DatasheetConstraintProfile, DatasheetVoltageConstraints, DigitalPinSpec, LinearRegulatorThermalRule, MosfetDeviceModel, PinDatasheetRule } from './types.ts';

const DS = '规格书约束违规：';
const GND_LC = '^(gnd|vss|agnd|dgnd|pgnd|0v)$';
const GND_UC = '^(GND|VSS|AGND|DGND|PGND)$';
const V5_NET = '^(?:\\+)?(vbus|5v0?|vcc[_+\\-]?5v0?|vdd[_+\\-]?5v0?|usb_5v|12v)$';

type PinOpts = Partial<Omit<PinDatasheetRule, 'pinNameRegex' | 'severity' | 'ruleCode' | 'sectionRef' | 'title' | 'requirement' | 'suggestion'>>;
interface Opts {
  packages?: string[]; lcsc?: string[]; verified?: [string, NonNullable<DatasheetConstraintProfile['deviceModel']>];
  xtalCaps?: boolean; fbVrefV?: number; ep?: string; optPwr?: string; vc?: DatasheetVoltageConstraints;
  ratedSupplyPins?: string[];
  ioRails?: number[]; digitalPinSpecs?: DigitalPinSpec[]; mosfet?: MosfetDeviceModel;
  pins?: PinDatasheetRule[]; ldo?: LinearRegulatorThermalRule;
}

const vc = (opMin: number, opMax: number, opSrc: string, absMax: number, absSrc: string, absMin: number | null = -0.3): DatasheetVoltageConstraints => ({
  operatingRange: { min: opMin, max: opMax, source: opSrc },
  absoluteMaximum: absMin === null ? { max: absMax, source: absSrc } : { min: absMin, max: absMax, source: absSrc },
});
const dvc = (values: number[], toleranceByRail: Record<number, number>, source: string, min: number, max: number, absSrc: string): DatasheetVoltageConstraints => ({
  discreteRails: { values, toleranceByRail, source }, absoluteMaximum: { min, max, source: absSrc },
});
const ldo = (voutNominal: number, minDropoutV: number, maxSafeDropV: number, rThetaJaCPerW: number, assumedLoadCurrentA: number, sectionRef: string, vinPinRegex = '^(VIN|IN)$'): LinearRegulatorThermalRule =>
  ({ vinPinRegex, voutNominal, minDropoutV, maxSafeDropV, rThetaJaCPerW, assumedLoadCurrentA, minInputCapUf: 1.0, sectionRef });
const mos = (vdsMaxV: number, vgsMaxV: number, vgsTestV: number, rdsOnMaxOhm: number, idContMaxA: number, rThetaJaCPerW: number, sectionRef: string): MosfetDeviceModel =>
  ({ channel: 'N', vdsMaxV, vgsMaxV, vgsTestV, rdsOnMaxOhm, idContMaxA, rThetaJaCPerW, sectionRef });

function pr(pinNameRegex: string, severity: PinDatasheetRule['severity'], ruleCode: string, sectionRef: string, title: string, requirement: string, suggestion: string, o: PinOpts = {}): PinDatasheetRule {
  const r: Record<string, unknown> = { pinNameRegex };
  for (const k of ['pinNumber', 'supplyPinName', 'mustNotFloat', 'mustNotConnectToNetRegex', 'wrongNetRuleCode', 'wrongNetTitle', 'forbidExternalIcSupply', 'externalSupplyRuleCode', 'externalSupplyTitle', 'maxCapacitiveLoadPf', 'maxCapRuleCode', 'requireLowEsrCeramicCap', 'capDielectricRuleCode', 'capDielectricTitle', 'whenSupplyAboveV'] as const) {
    if (o[k] !== undefined) r[k] = o[k];
  }
  return Object.assign(r, { severity, ruleCode, sectionRef, title: `${DS}${title}`, requirement, suggestion }) as unknown as PinDatasheetRule;
}

function mp(profileId: string, partNumberRegex: string, summary: string, o: Opts): DatasheetConstraintProfile {
  const p: Record<string, unknown> = { profileId, partNumberRegex };
  if (o.packages) p.packageVariants = o.packages;
  if (o.lcsc) p.lcscIds = o.lcsc;
  if (o.verified) Object.assign(p, { manufacturer: o.verified[0], evidenceTier: 'A_DATASHEET_ERRATA', verificationStatus: 'verified', deviceModel: o.verified[1] });
  if (o.xtalCaps) p.hasInternalXtalLoadCaps = true;
  if (o.fbVrefV !== undefined) p.fbVrefV = o.fbVrefV;
  if (o.ep) Object.assign(p, { epConnection: 'GND', epSectionRef: o.ep });
  if (o.optPwr) p.optionalPowerPinRegex = o.optPwr;
  if (o.ratedSupplyPins) p.ratedSupplyPins = o.ratedSupplyPins;
  if (o.vc) p.voltageConstraints = o.vc;
  if (o.ioRails) p.compatibleIoRails = o.ioRails;
  if (o.digitalPinSpecs) p.digitalPinSpecs = o.digitalPinSpecs;
  if (o.mosfet) p.mosfetModel = o.mosfet;
  p.summary = summary;
  if (o.pins) p.pinRules = o.pins;
  if (o.ldo) p.linearRegulator = o.ldo;
  return p as unknown as DatasheetConstraintProfile;
}

/** Built-in verified datasheet constraint profiles (BUILTIN_VERIFIED). */
export const BUILTIN_DATASHEET_PROFILES: DatasheetConstraintProfile[] = [
  ...mcuProfiles,
  ...usbProfiles,
  ...powerProfiles,
  ...motorProfiles,
  ...analogProfiles,
  ...busProfiles,
  ...sensorProfiles,
  ...peripheralProfiles,
  {
    ...mp('K230-SOC', '^K230$', 'K230 USB VBUS 检测端需经 30 kΩ (1%) 接到 5 V，禁止直接连接。', {
      pins: [pr('^USB[01]_VBUS$', 'high', 'DS-K230-VBUS', 'K230 Hardware Design Guide §USB, USB_VBUS',
        'USB VBUS 检测端接线异常', 'VBUS 检测端需要 30 kΩ 串联电阻。', '核对 5 V 来源和 30 kΩ (1%) 串联电阻。',
        { mustNotFloat: true, mustNotConnectToNetRegex: '^(?:USB_?VBUS|VBUS|[+]?5V0?|SYS_5V|GND)$' })],
    }),
    manufacturer: 'Canaan', evidenceTier: 'B_APP_NOTE',
    documentSource: 'https://www.kendryte.com/k230/en/v2.1-rc.1/00_hardware/K230_Hardware_Design_Guide.html',
  },
  {
    ...mp('RS128M32-LPDDR3', '^RS128M32LD3D1LMZ-125BT$', 'LPDDR3 参考电压输入。K230 参考设计中 VREFCA 为 0.6 V，VREFDQ 为 0.8 V。', {
      pins: [pr('^VREF(?:CA|DQ)$', 'high', 'DS-RS128M32-VREF', 'K230 Hardware Design Guide §LPDDR3, Figures 3-10/11',
        'LPDDR3 参考电压输入异常', 'VREFCA 和 VREFDQ 需要独立的参考电位。', '检查参考分压电阻和旁路电容。',
        { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC })],
    }),
    manufacturer: 'Rayson', evidenceTier: 'C_REF_DESIGN',
    documentSource: 'https://www.kendryte.com/k230/en/v2.1-rc.1/00_hardware/K230_Hardware_Design_Guide.html',
  },
  {
    ...mp('TPS62825-DMQ', '^TPS62825DMQ[RT]?$', 'TPS62825 2 A 可调降压转换器，反馈参考电压 600 mV。', {
      fbVrefV: 0.6,
      verified: ['Texas Instruments', 'dcdc'],
      vc: vc(2.4, 5.5, 'TI SLVSEF9I §6.3 VIN', 6, 'TI SLVSEF9I §6.1 VIN'),
      pins: [pr('^FB$', 'high', 'DS-TPS62825-FB', 'TI SLVSEF9I §5 Pin Functions', '反馈端悬空',
        '固定版本需要直接感测输出，可调版本需要反馈分压。', '按器件后缀检查 FB。', { mustNotFloat: true })],
    }),
    fbVrefTolPct: 0.01,
    documentSource: 'https://www.ti.com/lit/ds/symlink/tps62825.pdf', documentRevision: 'SLVSEF9I',
    documentSha256: '8a309f2a40486a380242d3f178eb4bda3ef4dca3deca647fa82f763d14866f63',
  },
  {
    ...mp('TPS62825-FIXED', '^TPS62825(?:18|33)DMQ[RT]?$', 'TPS6282518 / TPS6282533 固定电压版本，FB 直接感测输出。', {
      verified: ['Texas Instruments', 'dcdc'],
      vc: vc(2.4, 5.5, 'TI SLVSEF9I §6.3 VIN', 6, 'TI SLVSEF9I §6.1 VIN'),
      pins: [pr('^FB$', 'high', 'DS-TPS62825-FIXED-FB', 'TI SLVSEF9I §5 Pin Functions', '固定输出感测端悬空',
        '固定版本需要直接感测输出。', '检查 FB 是否直接连接负载电源。', { mustNotFloat: true })],
    }),
    documentSource: 'https://www.ti.com/lit/ds/symlink/tps62825.pdf', documentRevision: 'SLVSEF9I',
    documentSha256: '8a309f2a40486a380242d3f178eb4bda3ef4dca3deca647fa82f763d14866f63',
  },
  {
    ...mp('TPS62867-RQY', '^TPS62867RQY[RT]?$', 'TPS62867 6 A 降压转换器，启动时通过 VSET/MODE 选择输出。', {
      verified: ['Texas Instruments', 'dcdc'],
      vc: vc(2.4, 5.5, 'TI SLUSDN8 §7.3 VIN', 6, 'TI SLUSDN8 §7.1 VIN'),
      pins: [pr('^(?:VOS|FB)$', 'high', 'DS-TPS62867-FB', 'TI SLUSDN8 Table 8-2', '输出感测或反馈端悬空',
        '固定电压模式下 FB 应直连输出。', '检查 VOS、FB 和 VSET/MODE 选压电阻。', { mustNotFloat: true })],
    }),
    documentSource: 'https://www.ti.com/lit/ds/symlink/tps62867.pdf', documentRevision: 'SLUSDN8',
    documentSha256: 'ac7581af75302a4cb6fd6e338df0e3a82a0eab5bf71534fd7b1e020ca2a5b02e',
  },
  // Guaranteed DC levels only. Exact ordering families, not generic "04" or all CMOS.
  {
    ...mp('SN74LS04-LOGIC', '^SN74LS04(?:N|D|DR|NSR|DBR)?$', 'SN74LS04 六反相器，4.75–5.25 V。按额定负载检查直流逻辑电平。', {
      verified: ['Texas Instruments', 'digital_ic'],
      vc: { operatingRange: { min: 4.75, max: 5.25, source: 'TI SDLS029C p.6 Recommended operating conditions' } },
      digitalPinSpecs: [
        { pinNameRegex: '^(?:[1-6]?Y|Y[1-6])$', direction: 'output', vohMinV: 2.7, volMaxV: 0.5,
          sectionRef: 'TI SDLS029C p.6 SN74LS04, VCC(min), IOH=-0.4 mA, IOL=8 mA' },
        { pinNameRegex: '^(?:[1-6]?A|A[1-6])$', direction: 'input', vihMinV: 2, vilMaxV: 0.8,
          sectionRef: 'TI SDLS029C p.6 SN74LS04 VIH/VIL' },
      ],
    }),
    documentSource: 'https://www.ti.com/lit/ds/symlink/sn74ls04.pdf', documentRevision: 'SDLS029C',
    documentSha256: '2bb2aab44ff4f4f885726f6fe2e45c54ad8e4a3270d81103a6b9af34116e9c23',
  },
  {
    ...mp('SN74HCT04-LOGIC', '^SN74HCT04(?:N|D|DR|NSR|DBR|PW|PWR)?$', 'SN74HCT04 六反相器，4.5–5.5 V，TTL 兼容输入。', {
      verified: ['Texas Instruments', 'digital_ic'],
      vc: { operatingRange: { min: 4.5, max: 5.5, source: 'TI SCLS042F §5.2' } },
      digitalPinSpecs: [
        { pinNameRegex: '^(?:[1-6]?A|A[1-6])$', direction: 'input', vihMinV: 2, vilMaxV: 0.8, sectionRef: 'TI SCLS042F §5.2 SN74HCT04' },
        { pinNameRegex: '^(?:[1-6]?Y|Y[1-6])$', direction: 'output', vohMinV: 3.84, volMaxV: 0.33,
          sectionRef: 'TI SCLS042F §5.4 SN74HCT04, IOH=-4 mA at 4.5 V / IOL=4 mA at 5.5 V' },
      ],
    }),
    documentSource: 'https://www.ti.com/lit/ds/symlink/sn74hct04.pdf', documentRevision: 'SCLS042F',
    documentSha256: '75bcfed061ffcf32d8fb46b04d59b35f7ee6c1c73a6314bd11161795fd4fbc1b',
  },
  {
    ...mp('CD4001B-LOGIC', '^CD4001B(?:E|F3A|M|M96|NSR|PW|PWR)?$', 'CD4001B 四路或非门，仅收录 VDD=5 V 的输入门限。', {
      verified: ['Texas Instruments', 'digital_ic'],
      digitalPinSpecs: [{ pinNameRegex: '^(?:[A-H]|[1-4][AB]|[AB][1-4])$', direction: 'input', vihMinV: 3.5, vilMaxV: 1.5,
        supplyRangeV: { min: 5, max: 5 }, sectionRef: 'TI SCHS015C p.1 Static electrical characteristics, VDD=5 V' }],
    }),
    documentSource: 'https://www.ti.com/lit/ds/symlink/cd4001b.pdf', documentRevision: 'SCHS015C',
    documentSha256: 'e8e0eb77343a8ffe45b292163b277874004eadc322f8f20e928d33591dae5519',
  },
  mp('TP4056-CHARGER', '^TP4056(?:[-_](?:42|4\\.2|ESOP-?8|SOP-?8))*$', '1A 线性锂电充电管理：PROG 须接 1.2kΩ~10kΩ 设定充电电流；不用 NTC 时 TEMP 须接 GND；ESOP-8 底部散热焊盘 EP 按手册须接 GND。', {
    packages: ['ESOP8', 'SOP8'], lcsc: ['C16581', 'C382139'], ep: 'TP4056 Datasheet §Package Thermal Pad (ESOP-8 Exposed Pad -> GND)',
    vc: vc(4.0, 8.0, 'TP4056 Datasheet §Electrical Characteristics (VCC 4.0V~8.0V)', 8.5, 'TP4056 Datasheet §Absolute Maximum Ratings (VCC -0.3V~8.5V)'),
    pins: [pr('^PROG$', 'high', 'DS-TP4056-PROG-OPEN', 'TP4056 Datasheet §Pin Description (Pin 2 PROG)', 'TP4056 PROG 充电电流设定脚悬空',
      'PROG 引脚通过 Rprog 对地电阻设定恒流充电电流 I_BAT = 1200V / Rprog，悬空或误接电源将导致无法正常充电或芯片异常。',
      '在 PROG(#2) 与 GND 之间串联 1.2kΩ（1A）~ 10kΩ（130mA）精度 1% 电阻。',
      { mustNotFloat: true, mustNotConnectToNetRegex: '^(?:\\+)?(?:vbus|vcc|vdd)$', pinNumber: '2', wrongNetRuleCode: 'DS-TP4056-PROG-WRONG-NET', wrongNetTitle: `${DS}TP4056 PROG 引脚误接电源轨（应经设定电阻接地）` })],
  }),
  mp('NE555-TIMER', '^(NE555|LM555|SA555|SE555)', '双极型 555 定时器 (NE555/LM555/SA555/SE555)：推荐工作电压 VCC 4.5V~16V（绝对最大 18V），RESET#(Pin 4) 低电平有效（<0.7V 强制复位），不用时严禁悬空须接 VCC。', {
    lcsc: ['C46749'], verified: ['Texas Instruments', 'other'],
    vc: vc(4.5, 16.0, 'TI NE555 Datasheet §6.3 Recommended Operating Conditions (VCC 4.5V~16V)', 18.0, 'TI NE555 Datasheet §6.1 Absolute Maximum Ratings (VCC 18V)'),
    pins: [pr('^RESET#?$', 'medium', 'DS-NE555-RESET-FLOAT', 'TI NE555 Datasheet §7.4 Functional Modes (Pin 4 RESET)', '555 定时器低有效 RESET 引脚悬空',
      'RESET 引脚阈值约 0.7V，悬空易误复位，误接 GND 将强制永久复位导致无法起振。', '不使用外部复位时，请将 RESET(#4) 直接连接至 VCC。',
      { mustNotFloat: true, mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-NE555-RESET-TIED-GND', wrongNetTitle: `${DS}555 定时器低有效 RESET 引脚误接 GND（芯片被永久复位）` })],
  }),
  mp('TLC555-CMOS-TIMER', '^(TLC555|LMC555|ICM7555)', 'CMOS 低功耗 555 定时器 (TLC555/LMC555/ICM7555)：支持低至 2.0V 供电（2.0V~15V，绝对最大 18V），切勿与 4.5V 起步的双极型 NE555 混用欠压阈值；RESET# 严禁悬空或误接地。', {
    verified: ['Texas Instruments', 'other'],
    vc: vc(2.0, 15.0, 'TI TLC555 Datasheet (SLFS043) §6.3 Recommended Operating Conditions (VDD 2.0V~15V)', 18.0, 'TI TLC555 Datasheet (SLFS043) §6.1 Absolute Maximum Ratings (VDD 18V)'),
    pins: [pr('^RESET#?$', 'medium', 'DS-TLC555-RESET-FLOAT', 'TI TLC555 Datasheet (SLFS043) §7.4 Functional Modes (Pin 4 RESET)', 'TLC555 低有效 RESET 引脚悬空',
      'CMOS 555 高阻输入对浮空敏感，不用外部复位时必须接 VDD。', '不使用外部复位时，请将 RESET(#4) 直接连接至 VDD。',
      { mustNotFloat: true, mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-TLC555-RESET-TIED-GND', wrongNetTitle: `${DS}TLC555 低有效 RESET 引脚误接 GND（芯片被永久复位）` })],
  }),
  mp('STM32F1-MCU', '^STM32F103', 'STM32F103 MCU：推荐 VDD/VDDA 2.0V~3.6V（绝对最大 4.0V）；BOOT0 严禁悬空，须经 10kΩ 下拉至 GND 以从主闪存启动。', {
    lcsc: ['C8734'], verified: ['STMicroelectronics', 'digital_ic'],
    vc: vc(2.0, 3.6, 'ST STM32F103x8 Datasheet §5.3.1 General Operating Conditions (VDD 2.0V~3.6V)', 4.0, 'ST STM32F103x8 Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)'),
    digitalPinSpecs: [{ pinNameRegex: '^(PA(?:8|9|10|11|12|13|14|15)|PB(?:2|3|4|6|7|8|9|10|11|12|13|14|15))(?:$|[-_/])', direction: 'bidirectional', fiveVoltTolerant: true, maxInputV: 5.5, offStateTolerant: false, sectionRef: 'ST STM32F103x8 Datasheet (DS5319) §3 Table 5 (FT 5V-tolerant I/O)' }],
    pins: [pr('^BOOT0$', 'high', 'DS-STM32-BOOT0-FLOAT', 'ST AN2586 §4.1 Boot Configuration (BOOT0)', 'STM32 BOOT0 启动模式选择脚悬空',
      '上电复位第 4 个 SYSCLK 上升沿锁存 BOOT0 电平，引脚高阻悬空会导致随机进入内置 Bootloader 无法运行用户固件。',
      '将 BOOT0 串联 10kΩ 下拉电阻至 GND（若需 ISP 升级可预留跳线至 3V3）。', { mustNotFloat: true })],
  }),
  mp('CH340-USB-UART', '^CH340[CGNTEBK]?$', 'CH340 USB 转串口：离散支持 5V 或 3.3V 模式；5V 供电时 V3 引脚必须外接 100nF 退耦电容至 GND；3.3V 供电时 V3 直连 3.3V。', {
    lcsc: ['C84681', 'C14267', 'C2977777'],
    vc: dvc([3.3, 5.0], { 3.3: 0.3, 5.0: 0.5 }, 'WCH CH340 Datasheet §6 Electrical Parameters (3.3V mode: 3.0~3.6V; 5V mode: 4.5~5.5V)', -0.5, 6.5, 'WCH CH340 Datasheet §5 Absolute Maximum Ratings (VCC 6.5V)'),
    pins: [pr('^V3$', 'high', 'DS-CH340-V3-DECOUPLE', 'WCH CH340 Datasheet §5 Power Supply (V3 Pin)', 'CH340 在 5V 供电下 V3 内部稳压输出脚悬空',
      '当 VCC 接 5V 时，芯片内部 3.3V LDO 通过 V3 引脚供电给 USB 收发器，V3 悬空会导致枚举失败，误接 5V 可能损坏内部稳压器。',
      '在 CH340 的 V3 引脚与 GND 之间就近连接一颗 100nF (0.1uF) 退耦电容。',
      { mustNotFloat: true, mustNotConnectToNetRegex: V5_NET, wrongNetRuleCode: 'DS-CH340-V3-WRONG-NET', wrongNetTitle: `${DS}CH340 在 5V 供电下 V3 引脚严禁直连 5V 电源轨`, forbidExternalIcSupply: true, externalSupplyRuleCode: 'DS-INTERNAL-LDO-EXTERNAL-LOAD', externalSupplyTitle: `${DS}CH340 内部 3.3V 稳压脚 V3 不得为外部 IC 供电`, supplyPinName: 'VCC', whenSupplyAboveV: 4.2 })],
  }),
  mp('AMS1117-3V3-LDO', '^AMS1117[-_]3\\.?3', 'AMS1117-3.3 线性稳压器：推荐输入 4.5V~15V（绝对最大 15V），典型压差 1.1V，SOT-223 典型热阻 RθJA≈90°C/W。', {
    lcsc: ['C6186'], vc: vc(4.5, 15.0, 'AMS1117 Datasheet §Electrical Characteristics (VIN 4.5V~15V for 3.3V out)', 15.0, 'AMS1117 Datasheet §Absolute Maximum Ratings (VIN max 15V)', null),
    ldo: ldo(3.3, 1.1, 5.5, 90, 0.15, 'AMS1117 Datasheet §Thermal Considerations (SOT-223 RθJA≈90°C/W)'),
  }),
  mp('AMS1117-5V0-LDO', '^AMS1117[-_]5\\.?0', 'AMS1117-5.0 线性稳压器：推荐输入 6.2V~15V（绝对最大 15V），典型压差 1.1V，SOT-223 典型热阻 RθJA≈90°C/W。', {
    lcsc: ['C6188', 'C33960103'], vc: vc(6.2, 15.0, 'AMS1117 Datasheet §Electrical Characteristics (VIN 6.2V~15V for 5.0V out)', 15.0, 'AMS1117 Datasheet §Absolute Maximum Ratings (VIN max 15V)', null),
    ldo: ldo(5.0, 1.1, 5.5, 90, 0.15, 'AMS1117 Datasheet §Thermal Considerations (SOT-223 RθJA≈90°C/W)'),
  }),
  mp('BQ25622-CHARGER', '^BQ2562[02]', 'TI BQ25620/BQ25622 I2C 同步降压单节锂电充电管理：VBUS 推荐 3.9V~18V（极限 26V）；ILIM 与 TS 引脚严禁悬空。', {
    lcsc: ['C17702457'], vc: vc(3.9, 18.0, 'TI BQ25620/BQ25622 Datasheet (SLUSEN5) §6.3 Recommended Operating Conditions (VBUS 3.9V~18V)', 26.0, 'TI BQ25620/BQ25622 Datasheet (SLUSEN5) §6.1 Absolute Maximum Ratings (VBUS -2V~26V)', -2.0),
    pins: [
      pr('^ILIM$', 'high', 'DS-BQ25622-ILIM-OPEN', 'TI BQ25620/BQ25622 Datasheet (SLUSEN5) §6 Pin Configuration & §8.3.4.3 Input Current Limit (ILIM)', 'BQ25622 硬件输入限流引脚 ILIM 悬空',
        'ILIM 引脚需通过外接电阻 R_ILIM 接地设定硬件输入限流阈值（或直接接地按手册逻辑处理），悬空会导致输入限流基准异常或充电受限。',
        '请按 TI BQ25622 手册在 ILIM 引脚与 GND 之间接入匹配的限流电阻 R_ILIM（若无需硬件限流则按手册规范接地或配置对应电路）。', { mustNotFloat: true }),
      pr('^TS$', 'high', 'DS-BQ25622-TS-OPEN', 'TI BQ25620/BQ25622 Datasheet (SLUSEN5) §8.3.8.2 JEITA Temperature Qualification (TS)', 'BQ25622 电池温度检测引脚 TS 悬空',
        'TS 引脚用于电池 NTC 温度保护；若未接 NTC 或 TS_BIAS 固定分压网络而直接悬空，充电器可能判定热故障并中止充电。',
        '请在 TS_BIAS、TS 与 GND 之间接入电池 NTC 热敏电阻网络，或按手册接入固定比例分压电阻（如 10kΩ/10kΩ）以保持 TS 处于正常温区。', { mustNotFloat: true }),
      pr('^REGN$', 'high', 'DS-BQ25622-REGN-EXTERNAL-LOAD', 'TI BQ25620/BQ25622 Datasheet (SLUSEN5) §8.3.3.1 REGN LDO & §8.3.1 Power Path (SYS)', 'BQ25622 内部驱动稳压脚 REGN 违规为外部 IC 供电',
        'REGN 仅为充电芯片内部 MOSFET 栅极驱动、BTST 与 TS 偏置服务的低电流内部 LDO（且无 VBUS 时掉电），不能作为外部系统 LDO 或 MCU 的供电来源。',
        '请将外部 LDO 或系统负载的输入电源改接至充电芯片的功率路径输出端 SYS（或 VBAT 经保护回路），REGN 仅就近接 4.7µF 陶瓷退耦电容及 BTST/TS 偏置。',
        { forbidExternalIcSupply: true, externalSupplyRuleCode: 'DS-INTERNAL-LDO-EXTERNAL-LOAD', externalSupplyTitle: `${DS}BQ25622 内部驱动稳压脚 REGN 违规为外部 IC/LDO 供电` }),
    ],
  }),
  mp('XC6206-3V3-LDO', '^XC6206P33', 'XC6206P332 3.3V 低压差 LDO（SOT-23）：推荐输入 3.55V~6.0V（绝对最大 6.5V），压差约 250mV@100mA，输入输出各需 ≥1µF 陶瓷电容。', {
    lcsc: ['C5446', 'C347376'], vc: vc(3.55, 6.0, 'Torex XC6206 Series Datasheet §Electrical Characteristics (VIN 3.55V~6.0V for 3.3V out)', 6.5, 'Torex XC6206 Series Datasheet §Absolute Maximum Ratings (VIN 6.5V)'),
    ldo: ldo(3.3, 0.25, 2.5, 250, 0.1, 'Torex XC6206 Series Datasheet §Power Dissipation (SOT-23 RθJA≈250°C/W)'),
  }),
  mp('TLV75733-LDO', '^TLV75733P', 'TI TLV75733P 1A 3.3V 低压差 LDO（SOT-23-5）：推荐输入 3.5V~5.5V（极限 6.0V）；EN 严禁悬空，不使用使能控制时须直连 IN。', {
    lcsc: ['C485517'], vc: vc(3.5, 5.5, 'TI TLV757P Datasheet (SBVS322) §6.3 Recommended Operating Conditions (VIN 3.5V~5.5V for 3.3V out)', 6.0, 'TI TLV757P Datasheet (SBVS322) §6.1 Absolute Maximum Ratings (VIN 6.0V)'),
    pins: [pr('^EN$', 'high', 'DS-TLV757P-EN-FLOAT', 'TI TLV757P Datasheet (SBVS322) §6 Pin Configuration and Functions (EN)', 'TLV75733P 使能引脚 EN 悬空', 'TLV757P 的 EN 引脚无内部上拉，悬空会导致稳压器输出状态不确定或无法启动。', '不使用外部关断控制时，请将 EN 引脚直接连接至 IN 输入电源轨。', { mustNotFloat: true })],
    ldo: ldo(3.3, 0.2, 2.2, 212, 0.2, 'TI TLV757P Datasheet (SBVS322) §6.3-6.4 Recommended Operating & Thermal (C_IN≥1µF, RθJA≈212°C/W)'),
  }),
  mp('SL2.1A-USB-HUB', '^SL2\\.1A', 'CoreChips SL2.1A 4口 USB 2.0 Hub：VDD5 供电 4.5V~5.5V；内部集成晶振负载电容；VDD33/VDD18 为内部稳压退耦输出脚，须接退耦电容至地且严禁接 5V。', {
    lcsc: ['C192893'], xtalCaps: true, vc: vc(4.5, 5.5, 'CoreChips SL2.1A Datasheet §Electrical Characteristics (VDD5 4.5V~5.5V)', 6.0, 'CoreChips SL2.1A Datasheet §Absolute Maximum Ratings (VDD5 6.0V)'),
    pins: [pr('^(VDD33|VDD18)$', 'high', 'DS-SL21A-LDO-PIN-OPEN', 'CoreChips SL2.1A Datasheet §Pin Description (VDD33 / VDD18)', 'SL2.1A 内部稳压输出脚 VDD33/VDD18 悬空',
      'VDD33 与 VDD18 为芯片内部 LDO 稳压输出端，悬空会导致 USB Hub 工作不稳定或枚举失败，误接 5V 会烧毁内部稳压器。', '请在 VDD33 与 VDD18 引脚各自就近连接 4.7µF~10µF 退耦电容至 GND。',
      { mustNotFloat: true, mustNotConnectToNetRegex: V5_NET, wrongNetRuleCode: 'DS-SL21A-LDO-PIN-WRONG-NET', wrongNetTitle: `${DS}SL2.1A 内部稳压脚 VDD33/VDD18 误接 5V 电源轨`, forbidExternalIcSupply: true, externalSupplyRuleCode: 'DS-INTERNAL-LDO-EXTERNAL-LOAD', externalSupplyTitle: `${DS}SL2.1A 内部稳压脚 VDD33/VDD18 不得为外部 IC 供电` })],
  }),
  mp('REF2033-VREF', '^REF2033', 'TI REF2033 双路 3.3V/1.65V 电压基准：输入 3.32V~5.5V（极限 6.0V）；EN 引脚严禁悬空。', {
    lcsc: ['C440747'], vc: vc(3.32, 5.5, 'TI REF20xx Datasheet (SBOS600) §6.3 Recommended Operating Conditions (VIN 3.32V~5.5V for REF2033)', 6.0, 'TI REF20xx Datasheet (SBOS600) §6.1 Absolute Maximum Ratings (VIN 6.0V)'),
    pins: [pr('^EN$', 'high', 'DS-REF2033-EN-FLOAT', 'TI REF20xx Datasheet (SBOS600) §7.3.1 Enable Pin (EN)', 'REF2033 使能引脚 EN 悬空', 'REF2033 的 EN 引脚悬空将导致基准源输出处于不确定或关闭状态。', '不使用外部关断控制时，请将 EN 直接连接至 VIN。', { mustNotFloat: true })],
  }),
  mp('TMS320F280039C-MCU', '^(?:TMS320)?F2800(?:3[79]|4[159])C', 'TI C2000 TMS320F280039C DSP：VDDIO/VDDA 推荐 3.3V（3.135V~3.465V），内核 VDD 为 1.2V（内部 VREG 须配低 ESR 陶瓷电容）；缓冲 DAC 输出最大容性负载 100pF。', {
    lcsc: ['C20345419'], vc: dvc([1.2, 3.3], { 1.2: 0.06, 3.3: 0.2 }, 'TI TMS320F28003x Datasheet (SPRSP61) §6.3 Recommended Operating Conditions (VDD=1.2V, VDDIO/VDDA=3.3V)', -0.3, 4.6, 'TI TMS320F28003x Datasheet (SPRSP61) §6.1 Absolute Maximum Ratings (VDDIO/VDDA 4.6V)'),
    pins: [
      pr('(?:^|[-_/])DAC[AB]_OUT$', 'medium', 'DS-F28003X-DAC-CAP-LOAD', 'TI TMS320F28003x Datasheet (SPRSP61) §7.11.4 Buffered DAC Electrical Characteristics (CL max = 100pF)', 'F28003x 缓冲 DAC 输出容性负载超过 100pF 上限', '内置缓冲 DAC 输出直挂过大电容会导致相位裕度下降、输出振铃甚至振荡失稳。', '请将 DAC 输出端对地电容降至 ≤100pF（或通过串联隔离电阻/外部运放缓冲驱动大容性负载）。', { maxCapacitiveLoadPf: 100, maxCapRuleCode: 'DS-PIN-CAP-LOAD-EXCEEDED' }),
      pr('^VDD$', 'medium', 'DS-F28003X-VDD-CAP-ESR', 'TI TMS320F28003x Datasheet (SPRSP61) §6.3 & §7.10.1 Internal VREG Decoupling (Low-ESR Ceramic)', 'F28003x 内核 VDD 稳压轨误用高 ESR 钽/电解电容', '内部 1.2V VREG 环路要求 VDD 去耦电容采用低 ESR 多层陶瓷电容（X5R/X7R），高 ESR 钽电容会导致环路稳定性恶化与瞬态跌落。', '请将 VDD 上的钽/电解电容替换为同容值低 ESR X5R/X7R MLCC 陶瓷电容（总容值按手册要求满足 20µF 范围并分散贴近各 VDD 引脚）。', { requireLowEsrCeramicCap: true, capDielectricRuleCode: 'DS-VREG-CAP-DIELECTRIC-ESR' }),
    ],
  }),
  mp('ATTINY1616-MCU', '^ATTINY(161[467]|321[67]|81[467])', 'Microchip ATtiny1616 tinyAVR MCU：推荐 VDD 1.8V~5.5V（绝对最大 6.0V）；QFN 封装底部散热焊盘 EP 须连接 GND。', { lcsc: ['C507118'], ep: 'Microchip ATtiny1614/1616/1617 Datasheet (DS40002204) §Package Thermal Pad (QFN EP -> GND)', vc: vc(1.8, 5.5, 'Microchip ATtiny1614/1616/1617 Datasheet (DS40002204) §Electrical Characteristics (VDD 1.8V~5.5V)', 6.0, 'Microchip ATtiny1614/1616/1617 Datasheet (DS40002204) §Absolute Maximum Ratings (VDD 6.0V)', -0.5) }),
  mp('ME6211-3V3-LDO', '^ME6211C33', 'ME6211C33 500mA 3.3V LDO：推荐输入 3.5V~6.0V（极限 6.5V）；CE/EN 使能脚严禁悬空。', {
    lcsc: ['C82942', 'C6187'], vc: vc(3.5, 6.0, 'Microne ME6211 Datasheet §Electrical Characteristics (VIN 3.5V~6.0V for 3.3V out)', 6.5, 'Microne ME6211 Datasheet §Absolute Maximum Ratings (VIN 6.5V)'),
    pins: [pr('^(CE|EN)$', 'high', 'DS-ME6211-CE-FLOAT', 'Microne ME6211 Datasheet §Pin Description (CE)', 'ME6211 使能引脚 CE/EN 悬空', 'ME6211 使能引脚悬空会导致 LDO 输出不确定或无法开启。', '常开应用请将 CE/EN 直接连接至 VIN。', { mustNotFloat: true })],
    ldo: ldo(3.3, 0.12, 2.5, 250, 0.15, 'Microne ME6211 Datasheet §Package Thermal Information (SOT-23-5 RθJA≈250°C/W)'),
  }),
  mp('ESP32-S3-MCU', '^ESP32-S3(?!-WROOM)', 'Espressif ESP32-S3 Wi-Fi/BLE MCU：推荐供电 3.0V~3.6V（极限 3.6V）；CHIP_PU/EN 严禁悬空或常接 GND，须配 RC 上拉延时复位网络；EP 须接 GND。', {
    ep: 'Espressif ESP32-S3 Datasheet §2.2 Pin Description (QFN Exposed Pad -> GND)',
    vc: vc(3.0, 3.6, 'Espressif ESP32-S3 Datasheet §4.2 Recommended Operating Conditions (VDD 3.0V~3.6V)', 3.6, 'Espressif ESP32-S3 Datasheet §4.1 Absolute Maximum Ratings (VDD 3.6V)'),
    pins: [pr('^(EN|CHIP_PU)$', 'high', 'DS-ESP32S3-EN-FLOAT', 'Espressif ESP32-S3 Hardware Design Guidelines §Power-up Timing (CHIP_PU)', 'ESP32-S3 CHIP_PU/EN 使能复位脚悬空', 'CHIP_PU/EN 为高电平使能输入脚，严禁悬空或直连 GND，否则芯片无法完成上电复位启动。', '请在 CHIP_PU/EN 上接入 10kΩ 上拉至 3V3 并联 1µF 电容至 GND 的 RC 延时复位电路。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-ESP32S3-EN-TIED-GND', wrongNetTitle: `${DS}ESP32-S3 CHIP_PU/EN 误接 GND（芯片永久关断）` })],
  }),
  mp('ESP32-C3-MCU', '^ESP32-C3(?!-WROOM)', 'Espressif ESP32-C3 RISC-V Wi-Fi/BLE MCU：推荐供电 3.0V~3.6V；CHIP_EN/EN 严禁悬空或直连 GND；QFN EP 须接 GND。', {
    lcsc: ['C2838502'], ep: 'Espressif ESP32-C3 Datasheet §2.2 Pin Description (QFN Exposed Pad -> GND)',
    vc: vc(3.0, 3.6, 'Espressif ESP32-C3 Datasheet §4.2 Recommended Operating Conditions (VDD 3.0V~3.6V)', 3.6, 'Espressif ESP32-C3 Datasheet §4.1 Absolute Maximum Ratings (VDD 3.6V)'),
    pins: [pr('^(EN|CHIP_EN|CHIP_PU)$', 'high', 'DS-ESP32C3-EN-FLOAT', 'Espressif ESP32-C3 Hardware Design Guidelines §Power-up Timing (CHIP_EN)', 'ESP32-C3 CHIP_EN/EN 使能复位脚悬空', 'CHIP_EN/EN 悬空或接 GND 将导致芯片无法正常复位启动。', '请在 CHIP_EN/EN 上接入 10kΩ 上拉至 3V3 并联 1µF 电容至 GND 的 RC 复位网络。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-ESP32C3-EN-TIED-GND', wrongNetTitle: `${DS}ESP32-C3 CHIP_EN/EN 误接 GND（芯片永久关断）` })],
  }),
  mp('RP2040-MCU', '^RP2040', 'Raspberry Pi RP2040 MCU：IOVDD/USB_VDD 推荐 3.3V，内核 DVDD 为 1.1V；QFN-56 底部焊盘 EP 为唯一主地必须接 GND；RUN 低有效复位脚严禁常接 GND。', {
    lcsc: ['C2040'], ep: 'Raspberry Pi RP2040 Datasheet §1.4 Pinout (QFN-56 Exposed Pad -> GND)',
    vc: dvc([1.1, 3.3], { 1.1: 0.1, 3.3: 0.3 }, 'Raspberry Pi RP2040 Datasheet §5.5.3 Electrical Characteristics (DVDD=1.1V, IOVDD/USB_VDD=3.3V)', -0.5, 3.63, 'Raspberry Pi RP2040 Datasheet §5.5.2 Absolute Maximum Ratings (IOVDD 3.63V)'),
    pins: [
      pr('^RUN$', 'high', 'DS-RP2040-RUN-WRONG-NET', 'Raspberry Pi RP2040 Datasheet §2.10 Reset (RUN Pin)', 'RP2040 RUN 引脚连接异常', 'RUN 为低电平有效全局复位脚，直接接地将永久锁死在复位状态。', '常规工作请将 RUN 经 10kΩ 上拉至 3V3（或悬空利用内部上拉并接复位按键至 GND）。', { mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-RP2040-RUN-TIED-GND', wrongNetTitle: `${DS}RP2040 低有效复位脚 RUN 误接 GND（芯片被永久复位）` }),
      pr('^VREG_VOUT$', 'medium', 'DS-RP2040-VREG-CAP-ESR', 'Raspberry Pi RP2040 Datasheet §2.10.3 Core Voltage Regulator (Low-ESR 1µF Ceramic)', 'RP2040 内核稳压输出 VREG_VOUT 误用高 ESR 钽/电解电容', 'RP2040 内部 1.1V 稳压器要求在 VREG_VOUT 就近配置低 ESR 陶瓷电容（MLCC）以维持环路稳定。', '请改用低 ESR X5R/X7R 陶瓷电容（1µF 及各 DVDD 引脚 100nF）。', { requireLowEsrCeramicCap: true, capDielectricRuleCode: 'DS-VREG-CAP-DIELECTRIC-ESR' }),
    ],
  }),
  mp('CP2102N-USB-UART', '^CP2102N?', 'Silicon Labs CP2102/CP2102N USB 转串口：VREGIN/VDD 推荐 3.0V~5.25V；QFN 底部散热焊盘 EP 须接 GND；低有效复位脚 RSTb/RST# 严禁直连 GND。', {
    lcsc: ['C6568', 'C969151'], ep: 'Silicon Labs CP2102N Datasheet §5 Pin Definitions (QFN Thermal Pad -> GND)',
    vc: vc(3.0, 5.25, 'Silicon Labs CP2102N Datasheet §3.1 Recommended Operating Conditions (VDD/VREGIN 3.0V~5.25V)', 5.8, 'Silicon Labs CP2102N Datasheet §3.2 Absolute Maximum Ratings (VREGIN 5.8V)'),
    pins: [pr('^(RSTb|RST#|NRST)$', 'high', 'DS-CP2102-RST-WRONG-NET', 'Silicon Labs CP2102N Datasheet §5 Pin Definitions (RSTb)', 'CP2102N RSTb 引脚连接异常', 'RSTb 为低电平有效复位引脚，直连 GND 将使芯片长期处于复位态无法枚举。', '请将 RSTb 经 1kΩ~4.7kΩ 电阻上拉至 VDD（3V3）。', { mustNotConnectToNetRegex: GND_LC, wrongNetRuleCode: 'DS-CP2102-RST-TIED-GND', wrongNetTitle: `${DS}CP2102N 低有效复位脚 RSTb 误接 GND（芯片永久复位）` })],
  }),
  mp('STM32F4-MCU', '^STM32F4(0[57]|1[157]|2[79]|46)', 'ST STM32F4 系列 Cortex-M4 MCU：推荐 VDD/VDDA 1.8V~3.6V（绝对最大 4.0V）；BOOT0 严禁悬空，须经下拉电阻接地以从主闪存启动。', {
    lcsc: ['C15742'], vc: vc(1.8, 3.6, 'ST STM32F405xx/407xx Datasheet §5.3.1 General Operating Conditions (VDD 1.8V~3.6V)', 4.0, 'ST STM32F405xx/407xx Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)'),
    pins: [
      pr('^BOOT0$', 'high', 'DS-STM32F4-BOOT0-FLOAT', 'ST AN4488 §4.1 Boot Mode Selection (BOOT0)', 'STM32F4 BOOT0 启动模式选择脚悬空', 'BOOT0 悬空会导致上电随机进入系统 Bootloader 而无法运行用户固件。', '请将 BOOT0 经 10kΩ 下拉电阻连接至 GND（需要 DFU 时可并联按键上拉至 3V3）。', { mustNotFloat: true }),
      pr('^VCAP_?[12]?$', 'high', 'DS-STM32F4-VCAP-SPEC', 'ST STM32F405xx/407xx Datasheet §5.3.16 Voltage Regulator (VCAP_1/VCAP_2 Low-ESR Ceramic <2Ω, No External Load)', 'STM32F4 VCAP 内核稳压脚违反规格书去耦要求', 'VCAP_1/VCAP_2 为内部 1.2V 内核稳压输出端，手册严禁为外部器件供电，且必须接入 2.2µF 低 ESR (<2Ω) 陶瓷电容（禁用钽/电解电容）。', '请仅在 VCAP_1 与 VCAP_2 对地各接一颗 2.2µF 低 ESR X5R/X7R MLCC 陶瓷电容，切勿挂载外部芯片负载或钽电容。',
        { forbidExternalIcSupply: true, externalSupplyRuleCode: 'DS-INTERNAL-LDO-EXTERNAL-LOAD', externalSupplyTitle: `${DS}STM32F4 内部内核稳压脚 VCAP 不得为外部 IC 供电`, requireLowEsrCeramicCap: true, capDielectricRuleCode: 'DS-VREG-CAP-DIELECTRIC-ESR', capDielectricTitle: `${DS}STM32F4 VCAP 内核稳压脚误用高 ESR 钽/电解电容（须用低 ESR 陶瓷电容 <2Ω）` }),
      pr('(?:^|[-_/])DAC_?OUT[12]$', 'medium', 'DS-STM32F4-DAC-CAP-LOAD', 'ST STM32F405xx/407xx Datasheet §5.3.23 DAC Electrical Characteristics (CL <= 50pF)', 'STM32F4 DAC 输出容性负载超过 50pF 上限', 'STM32F4 内部 DAC 输出缓冲器最大容性负载为 50pF，超限会导致建立时间恶化或输出振荡。', '请将 DAC 输出端对地电容控制在 ≤50pF，或外加隔离电阻与运放缓冲。', { maxCapacitiveLoadPf: 50, maxCapRuleCode: 'DS-PIN-CAP-LOAD-EXCEEDED' }),
    ],
  }),
  mp('TPS5450-BUCK', '^TPS54(?:30(?!2)|31|50|51|360)', 'TI TPS5450/5430 宽压非同步降压转换器：VIN 5.5V~36V（极限 40V）；底部 PowerPAD EP 须接 GND；外置续流肖特基二极管须阳极接地、阴极接 PH。', { lcsc: ['C114425'], fbVrefV: 1.221, ep: 'TI TPS5450 Datasheet (SLVS757) §5 Pin Configuration (PowerPAD EP -> GND)', vc: vc(5.5, 36.0, 'TI TPS5450 Datasheet (SLVS757) §6.3 Recommended Operating Conditions (VIN 5.5V~36V)', 40.0, 'TI TPS5450 Datasheet (SLVS757) §6.1 Absolute Maximum Ratings (VIN 40V)') }),
  mp('SC662K-3V3-LDO', '^SC662K[-_]?3\\.?3', 'SC662K-3.3V 250mA SOT-23 LDO：推荐输入 3.5V~6.0V（绝对最大 6.5V），输入输出各需 ≥1µF 陶瓷电容。', { lcsc: ['C83932'], vc: vc(3.5, 6.0, 'SC662K Datasheet §Electrical Characteristics (VDD 3.5V~6.0V for 3.3V out)', 6.5, 'SC662K Datasheet §Absolute Maximum Ratings (VDD 6.5V)'), ldo: ldo(3.3, 0.2, 2.5, 250, 0.1, 'SC662K Datasheet §Typical Application & Thermal (C_IN≥1µF, SOT-23 RθJA≈250°C/W)', '^(VIN|IN|VDD)$') }),
  mp('W25Q-SPI-FLASH', '^W25Q(?:16|32|64|128|256)(?:[FJ]V[A-Z0-9]{0,6})?$', 'Winbond W25Qxx 3V SPI NOR Flash：推荐供电 VCC 2.7V~3.6V（极限 4.0V）。', { lcsc: ['C97521'], ep: 'Winbond W25QxxJV Datasheet §3.3 Package Types (WSON-8 Exposed Pad -> GND)', vc: vc(2.7, 3.6, 'Winbond W25Q128JV Datasheet §9.2 DC Characteristics (VCC 2.7V~3.6V)', 4.0, 'Winbond W25Q128JV Datasheet §9.1 Absolute Maximum Ratings (VCC 4.0V)', -0.6) }),
  mp('MPU6500-IMU', '^MPU[-_]?(6500|9250)', 'InvenSense MPU-6500/9250 IMU：推荐供电 1.71V~3.45V（严禁接 5V）；REGOUT 必须接 0.1µF 滤波电容至地；QFN EP 须接 GND。', {
    lcsc: ['C50278'], ep: 'InvenSense MPU-6500 Datasheet §5 Pinout (QFN-24 Exposed Pad -> GND)',
    vc: vc(1.71, 3.45, 'InvenSense MPU-6500 Datasheet §3.4 Electrical Specifications (VDD/VDDIO 1.71V~3.45V)', 4.0, 'InvenSense MPU-6500 Datasheet §3.5 Absolute Maximum Ratings (VDD 4.0V)', -0.5),
    pins: [pr('^REGOUT$', 'high', 'DS-MPU6500-REGOUT-OPEN', 'InvenSense MPU-6500 Datasheet §5 Pinout (Pin 10 REGOUT)', 'MPU IMU 内部稳压滤波脚 REGOUT 悬空', 'REGOUT 为芯片内部 LDO 滤波电容端，悬空将导致传感器内部电源不稳定或无法工作。', '请在 REGOUT 与 GND 之间就近连接一颗 0.1µF (100nF) 陶瓷电容。', { mustNotFloat: true, forbidExternalIcSupply: true, externalSupplyRuleCode: 'DS-INTERNAL-LDO-EXTERNAL-LOAD', externalSupplyTitle: `${DS}MPU IMU 内部稳压脚 REGOUT 不得为外部 IC 供电` })],
  }),
  mp('BMP280-BARO', '^BMP280$', 'Bosch BMP280 气压温度传感器：推荐 VDD 1.71V~3.6V（绝对最大 4.25V，严禁接 5V）。', { lcsc: ['C83291'], vc: vc(1.71, 3.6, 'Bosch BMP280 Datasheet §1 Specification (VDD 1.71V~3.6V, VDDIO 1.2V~3.6V)', 4.25, 'Bosch BMP280 Datasheet §1.1 Absolute Maximum Ratings (VDD 4.25V)') }),
  mp('FT232R-USB-UART', '^FT232R[LQ]?', 'FTDI FT232RL/RQ USB 转串口：VCC 推荐 3.3V~5.25V，VCCIO 支持 1.8V~5.25V（绝对最大 6.0V）。', { lcsc: ['C8690'], vc: vc(1.8, 5.25, 'FTDI FT232R Datasheet §5.2 DC Characteristics (VCC 3.3V~5.25V, VCCIO 1.8V~5.25V)', 6.0, 'FTDI FT232R Datasheet §5.1 Absolute Maximum Ratings (VCC 6.0V)', -0.5) }),
  mp('MAX3232-RS232', '^MAX3232', 'MAX3232 RS-232 电荷泵收发器：推荐供电 VCC 3.0V~5.5V（绝对最大 6.0V），需外配 4 颗 0.1µF 电荷泵电容。', { lcsc: ['C7258'], vc: vc(3.0, 5.5, 'TI/Maxim MAX3232 Datasheet §Recommended Operating Conditions (VCC 3.0V~5.5V)', 6.0, 'TI/Maxim MAX3232 Datasheet §Absolute Maximum Ratings (VCC 6.0V)') }),
  mp('MT3608-BOOST', '^MT3608', 'AeroSemi MT3608 2A 升压 DC-DC：推荐输入 2.0V~24V（极限 26V）；EN 使能脚严禁悬空。', {
    lcsc: ['C84817'], fbVrefV: 0.6, vc: vc(2.0, 24.0, 'AeroSemi MT3608 Datasheet §Electrical Characteristics (VIN 2.0V~24V)', 26.0, 'AeroSemi MT3608 Datasheet §Absolute Maximum Ratings (VIN 26V)'),
    pins: [pr('^EN$', 'high', 'DS-MT3608-EN-FLOAT', 'AeroSemi MT3608 Datasheet §Pin Description (Pin 4 EN)', 'MT3608 升压芯片使能引脚 EN 悬空', 'EN 引脚用于控制芯片启停，悬空会导致升压输出状态不确定。', '常开应用请将 EN 连接至 IN 输入电源轨。', { mustNotFloat: true })],
  }),
  mp('CH343-USB-UART', '^CH343[PGKE]?', 'WCH CH343P/G/K 高速免晶振 USB 转串口：VCC 支持 5V/3.3V，V3 为内部 LDO 滤波端，必须接 0.1µF 退耦电容且严禁外供。', {
    lcsc: ['C2937678', 'C2879480'], vc: dvc([3.3, 5.0], { 3.3: 0.35, 5.0: 0.5 }, 'WCH CH343 Datasheet §5.2 Electrical Characteristics (VCC 3.3V or 5V)', -0.5, 6.0, 'WCH CH343 Datasheet §5.1 Absolute Maximum Ratings (VCC 6.0V)'),
    pins: [pr('^V3$', 'high', 'DS-CH343-V3-OPEN', 'WCH CH343 Datasheet §4 Pinout (V3)', 'CH343 的 V3 引脚悬空', '5V 供电时 V3 必须外接 0.1µF 退耦电容到地；3.3V 供电时 V3 必须与 VCC 短接。', '请在 V3 与 GND 之间就近接 100nF 陶瓷电容（3.3V 供电时并接至 3V3 电源轨）。', { mustNotFloat: true, forbidExternalIcSupply: true })],
  }),
  mp('CH224K-USB-PD', '^CH224[KDQ]?', 'WCH CH224K/D USB PD 快充诱骗芯片：芯片核心 VDD 为 3.3V 钳位供电（从 VBUS 经 1kΩ 限流电阻供电，严禁直接将 9V~20V VBUS 接到 VDD）。', { ratedSupplyPins: ['VDD'], lcsc: ['C970725', 'C2935723'], vc: vc(3.0, 3.6, 'WCH CH224K Datasheet §5 Electrical Characteristics (VDD 3.0V~3.6V, internal clamp via 1kΩ from VBUS)', 4.5, 'WCH CH224K Datasheet §5 Absolute Maximum Ratings (VDD max 4.5V)') }),
  mp('SY8089-BUCK', '^SY808[89]', 'Silergy SY8089/SY8088 1.5MHz 同步降压 DC-DC：输入 2.7V~5.5V（极限 6.0V，严禁接 12V）；EN 使能脚不可悬空。', {
    lcsc: ['C78989', 'C20710'], fbVrefV: 0.6, vc: vc(2.7, 5.5, 'Silergy SY8089 Datasheet §Recommended Operating Conditions (VIN 2.7V~5.5V)', 6.0, 'Silergy SY8089 Datasheet §Absolute Maximum Ratings (VIN 6.0V)'),
    pins: [pr('^EN$', 'high', 'DS-SY8089-EN-FLOAT', 'Silergy SY8089 Datasheet §Pin Description (Pin 1 EN)', 'SY8089 降压芯片使能脚 EN 悬空', 'EN 悬空会导致芯片无法可靠开启或误关断。', '请将 EN 通过 10kΩ 上拉电阻或直接接至 VIN 输入电源。', { mustNotFloat: true })],
  }),
  mp('MP1584-BUCK', '^MP1584', 'MPS MP1584EN 28V 3A 降压 DC-DC：输入 4.5V~28V（绝对最大 30V）；EN 脚内置电流源或需分压控制，切勿误接地。', {
    lcsc: ['C14259'], fbVrefV: 0.8, ep: 'MPS MP1584EN Datasheet §Pin Functions (Exposed Pad -> GND)',
    vc: vc(4.5, 28.0, 'MPS MP1584EN Datasheet §Electrical Characteristics (VIN 4.5V~28V)', 30.0, 'MPS MP1584EN Datasheet §Absolute Maximum Ratings (VIN 30V)'),
    pins: [pr('^EN$', 'high', 'DS-MP1584-EN-GROUNDED', 'MPS MP1584EN Datasheet §Pin Functions (Pin 2 EN)', 'MP1584 使能脚 EN 被直接接地', 'EN 拉低将强制关闭 MP1584 降压输出。', '请将 EN 通过 100kΩ 电阻上拉至 VIN 或接 UVLO 分压网络。', { mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('TPS54302-BUCK', '^TPS54[23]02', 'TI TPS54302/TPS54202 28V 同步降压：推荐输入 4.5V~28V（极限 30V）；EN 不可误接地。', {
    lcsc: ['C225036', 'C117003'], fbVrefV: 0.596, vc: vc(4.5, 28.0, 'TI TPS54302 Datasheet §6.3 Recommended Operating Conditions (VIN 4.5V~28V)', 30.0, 'TI TPS54302 Datasheet §6.1 Absolute Maximum Ratings (VIN 30V)'),
    pins: [pr('^EN$', 'high', 'DS-TPS54302-EN-GROUNDED', 'TI TPS54302 Datasheet §5 Pin Functions (Pin 5 EN)', 'TPS54302 使能脚 EN 被直接接地', 'EN 直接接地会导致降压转换器永久关断无输出。', '常开应用可悬空（内部上拉）或经分压电阻接 VIN 设置欠压保护。', { mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('LM2596-BUCK', '^LM2596', 'TI LM2596 40V 3A 开关降压：输入 4.5V~40V（极限 45V）；ON/OFF 脚低电平有效，不可悬空。', {
    lcsc: ['C347421', 'C29781'], fbVrefV: 1.23, vc: vc(4.5, 40.0, 'TI LM2596 Datasheet §6.3 Recommended Operating Conditions (VIN 4.5V~40V)', 45.0, 'TI LM2596 Datasheet §6.1 Absolute Maximum Ratings (VIN 45V)'),
    pins: [pr('^(ON/?OFF|EN|SD)$', 'high', 'DS-LM2596-ONOFF-FLOAT', 'TI LM2596 Datasheet §5 Pin Functions (Pin 5 ON/OFF)', 'LM2596 控制引脚 ON/OFF 悬空', 'ON/OFF 引脚为低电平使能，悬空可能导致芯片无法正常开启。', '常开应用请将 Pin 5 (ON/OFF) 直接接地（GND）。', { mustNotFloat: true })],
  }),
  mp('IP5306-POWERBANK', '^IP5306', '英集芯 IP5306 2.4A 充放电移动电源 SOC：输入 VIN 4.5V~5.5V（极限 6.5V），底部散热焊盘 EP 必须可靠接地。', { lcsc: ['C181692'], vc: vc(4.5, 5.5, 'Injoinic IP5306 Datasheet §Electrical Characteristics (VIN 4.5V~5.5V)', 6.5, 'Injoinic IP5306 Datasheet §Absolute Maximum Ratings (VIN 6.5V)') }),
  mp('ESP32-WROOM-MOD', '^ESP32-?(WROOM|WROVER|PICO)', '乐鑫 ESP32-WROOM/WROVER 模组：供电 3.0V~3.6V（严禁接 5V）；EN 需外接 10kΩ 上拉 + 0.1~1µF 电容实现可靠上电复位。', {
    lcsc: ['C701341', 'C529584'], vc: vc(3.0, 3.6, 'Espressif ESP32-WROOM-32 Datasheet §4.2 Recommended Operating Conditions (VDD 3.0V~3.6V)', 3.6, 'Espressif ESP32-WROOM-32 Datasheet §4.1 Absolute Maximum Ratings (VDD 3.6V)'),
    pins: [pr('^(EN|CHIP_PU)$', 'high', 'DS-ESP32-WROOM-EN-INVALID', 'Espressif ESP32-WROOM-32 Datasheet §2.2 Pin Description (Pin 3 EN)', 'ESP32 模组使能引脚 EN 悬空或误接地', 'EN 引脚严禁悬空或直接接地，否则模组无法启动或反复异常复位。', '请将 EN 通过 10kΩ 电阻上拉至 3V3，并对地接 1µF 延迟电容。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('ESP8266-MOD', '^(ESP-?(12[EFNS]|01S?|07S?)|ESP8266)', '乐鑫 ESP8266 / ESP-12F 模组：供电 3.0V~3.6V（严禁接 5V）；EN/CH_PD 必须上拉至 3V3 才能启动。', {
    lcsc: ['C82891', 'C77954'], vc: vc(3.0, 3.6, 'Espressif ESP8266EX Datasheet §5.2 Recommended Operating Conditions (VDD 3.0V~3.6V)', 3.6, 'Espressif ESP8266EX Datasheet §5.1 Absolute Maximum Ratings (VDD 3.6V)'),
    pins: [pr('^(EN|CH_PD|CHIP_EN)$', 'high', 'DS-ESP8266-EN-INVALID', 'Espressif ESP8266 Hardware Design Guidelines §1.4.3 (CHIP_EN)', 'ESP8266 使能引脚 EN/CH_PD 悬空或误接地', 'EN/CH_PD 必须通过上拉电阻接 3V3，悬空或接地将导致模组完全无法启动。', '请将 EN/CH_PD 通过 10kΩ 电阻上拉至 3V3。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('STM32G0-MCU', '^STM32G0[345678BC]', 'ST STM32G0 系列 MCU：推荐供电 2.0V~3.6V（绝对最大 4.0V，严禁接 5V）。', { lcsc: ['C529332', 'C432211'], vc: vc(1.7, 3.6, 'ST STM32G0x0/G0x1 Datasheet §5.3.1 General Operating Conditions (VDD 1.7V/2.0V~3.6V)', 4.0, 'ST STM32G0x0/G0x1 Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)') }),
  mp('ATMEGA328P-MCU', '^ATMEGA328P', 'Microchip ATmega328P MCU：推荐供电 1.8V~5.5V（绝对最大 6.0V；16MHz 运行需 ≥ 4.5V）。', { lcsc: ['C14877'], vc: vc(1.8, 5.5, 'Microchip ATmega328P Datasheet §28.1 Electrical Characteristics (VCC 1.8V~5.5V)', 6.0, 'Microchip ATmega328P Datasheet §28.1 Absolute Maximum Ratings (VCC 6.0V)', -0.5) }),
  mp('DRV8833-MOTOR', '^DRV8833', 'TI DRV8833 双 H 桥电机驱动：VM 推荐 2.7V~10.8V（极限 11.8V，严禁接 12V！）；nSLEEP 悬空会进入休眠导致电机不转。', {
    lcsc: ['C50506'], vc: vc(2.7, 10.8, 'TI DRV8833 Datasheet §6.3 Recommended Operating Conditions (VM 2.7V~10.8V)', 11.8, 'TI DRV8833 Datasheet §6.1 Absolute Maximum Ratings (VM 11.8V)'),
    pins: [pr('^N?SLEEP$', 'high', 'DS-DRV8833-NSLEEP-INVALID', 'TI DRV8833 Datasheet §5 Pin Functions (Pin 1 nSLEEP)', 'DRV8833 休眠控制脚 nSLEEP 悬空或接地', 'nSLEEP 内部下拉，悬空或接地芯片将处于低功耗休眠模式，电机无输出。', '请将 nSLEEP 接 MCU 控制脚或通过 10kΩ 电阻上拉至逻辑电源/VM。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('TB6612FNG-MOTOR', '^TB6612FNG', 'Toshiba TB6612FNG 双路电机驱动：逻辑 VCC 2.7V~5.5V，电机 VM ≤ 13.5V；STBY 脚必须拉高才能输出。', {
    lcsc: ['C112028'], vc: vc(2.7, 5.5, 'Toshiba TB6612FNG Datasheet §Operating Ranges (VCC 2.7V~5.5V; VM 2.5V~13.5V)', 6.0, 'Toshiba TB6612FNG Datasheet §Absolute Maximum Ratings (VCC 6.0V; VM 15V)', -0.2),
    pins: [pr('^STBY$', 'high', 'DS-TB6612-STBY-INVALID', 'Toshiba TB6612FNG Datasheet §Pin Description (Pin 19 STBY)', 'TB6612FNG 待机脚 STBY 悬空或接地', 'STBY 拉低或悬空将使 H 桥输出高阻态，电机无法转动。', '请将 STBY 接至 VCC（常开）或 MCU GPIO 控制。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC })],
  }),
  mp('TJA1050-CAN', '^TJA1050', 'NXP TJA1050 高速 CAN 收发器：必须 5V 供电（4.75V~5.25V），3.3V 供电将导致总线无法正常显性驱动。', { lcsc: ['C6812'], vc: vc(4.75, 5.25, 'NXP TJA1050 Datasheet §Limiting Values (VCC 4.75V~5.25V)', 7.0, 'NXP TJA1050 Datasheet §Limiting Values (VCC max 7.0V)') }),
  mp('TJA1051-3-CAN', '^TJA1051(?:T|TK)?\\/3', 'NXP TJA1051T/3 / TJA1051TK/3 高速 CAN 收发器：VCC 需 4.5V~5.5V，VIO（/3 型号）支持 2.8V~5.5V 兼容 3.3V MCU。', { lcsc: ['C38695'], verified: ['NXP', 'transceiver'], ep: 'NXP TJA1051 Datasheet §Pinning (HVSON8/VDFN-8 EP -> GND)', ioRails: [3.3, 5.0], vc: vc(2.8, 5.5, 'NXP TJA1051T/3 Datasheet §Limiting Values (VCC 4.5V~5.5V, VIO 2.8V~5.5V)', 7.0, 'NXP TJA1051 Datasheet §Limiting Values (VCC/VIO max 7.0V)') }),
  mp('TJA1051-CAN', '^TJA1051(?!.*\\/3)', 'NXP TJA1051T 标准 5V 高速 CAN 收发器（非 /3 型号）：无 VIO 引脚，必须 4.5V~5.5V 供电且数字逻辑为 5V 域。', { verified: ['NXP', 'transceiver'], ep: 'NXP TJA1051 Datasheet §Pinning (HVSON8/VDFN-8 EP -> GND)', vc: vc(4.5, 5.5, 'NXP TJA1051T Datasheet §Limiting Values (VCC 4.5V~5.5V, no VIO pin)', 7.0, 'NXP TJA1051 Datasheet §Limiting Values (VCC max 7.0V)') }),
  mp('SN65HVD230-CAN', '^SN65HVD23[012]', 'TI SN65HVD230/231/232 3.3V CAN 收发器：推荐供电 3.0V~3.6V（勿与 5V TJA1050 混淆接 5V）。', { lcsc: ['C12084'], vc: vc(3.0, 3.6, 'TI SN65HVD230 Datasheet §6.3 Recommended Operating Conditions (VCC 3.0V~3.6V)', 6.0, 'TI SN65HVD230 Datasheet §6.1 Absolute Maximum Ratings (VCC 6.0V)') }),
  mp('SP3485-RS485', '^(SP|MAX)3485', 'SP3485/MAX3485 3.3V RS-485 收发器：推荐 3.0V~3.6V 供电（切勿误接 5V）。', { lcsc: ['C8963'], vc: vc(3.0, 3.6, 'MaxLinear SP3485 Datasheet §Recommended Operating Conditions (VCC 3.0V~3.6V)', 6.0, 'MaxLinear SP3485 Datasheet §Absolute Maximum Ratings (VCC 6.0V)') }),
  ...precisionProfiles,
  mp('STM32H7-MCU', '^STM32H7', 'ST STM32H7 系列 Cortex-M7 MCU：推荐 VDD/VDDA 1.62V~3.6V（绝对最大 4.0V），多数数字 GPIO 为 5V-Tolerant (FT)。', { vc: vc(1.62, 3.6, 'ST STM32H743xI Datasheet §6.3.1 General Operating Conditions (VDD 1.62V~3.6V)', 4.0, 'ST STM32H743xI Datasheet §6.2 Absolute Maximum Ratings (VDD-VSS 4.0V)') }),
  mp('AT7456E-OSD', '^AT7456E?', 'AT7456E 模拟视频叠加 OSD 芯片：供电 2.7V~5.5V，SPI 数字输入兼容 3.3V/5V 电平。', { ep: 'AT7456E Datasheet §Pin Description (EP -> GND)', ioRails: [3.3, 5.0], vc: vc(2.7, 5.5, 'AT7456E Datasheet (DVDD/AVDD/PVDD 2.7V~5.5V)', 6.0, 'AT7456E Datasheet (Absolute Max 6.0V)') }),
  mp('MAX7456-OSD', '^MAX7456', 'MAX7456 模拟视频叠加 OSD 芯片：供电 4.75V~5.25V，SPI 数字输入兼容 3.3V TTL/CMOS 电平（VIH>=2.0V）。', { ep: 'MAX7456 Datasheet §Pin Description (EP -> GND)', ioRails: [3.3, 5.0], vc: vc(4.75, 5.25, 'MAX7456 Datasheet (DVDD/AVDD/PVDD 4.75V~5.25V)', 6.0, 'MAX7456 Datasheet (Absolute Max 6.0V)') }),
  mp('USBLC6-ESD', '^USBLC6-?(?:2SC6|2P6|4SC6)', 'ST USBLC6-2SC6 USB 2.0 低电容 ESD 保护阵列：VBUS 0V~5.5V，禁止用于 >5.5V 高压总线。', { lcsc: ['C7519', 'C2827654'], vc: vc(0, 5.5, 'ST USBLC6-2SC6 Datasheet §Table 2 Operating VBUS 0V~5.5V', 6.0, 'ST USBLC6-2SC6 Datasheet §Table 1 Abs Max VBUS 6.0V') }),
  mp('ESP32-P4-MCU', '^ESP32-P4', '乐鑫 ESP32-P4 高性能双核 RISC-V SoC：IO/模拟供电 3.0V~3.6V、内核 1.1V~1.26V（极限 3.6V），EP 须接地，CHIP_PU/EN 禁悬空。', {
    ep: 'Espressif ESP32-P4 Datasheet §Pin Definitions (Exposed Pad -> GND)', vc: vc(1.1, 3.6, 'Espressif ESP32-P4 Datasheet §Recommended Operating Conditions (VDD 1.1V~3.6V)', 3.6, 'Espressif ESP32-P4 Datasheet §Absolute Maximum Ratings (VDD max 3.6V)'),
    pins: [pr('^(EN|CHIP_PU)$', 'critical', 'DS-ESP32P4-EN-FLOAT', 'Espressif ESP32-P4 Datasheet §Chip Enable (CHIP_PU)', 'ESP32-P4 使能脚 EN/CHIP_PU 悬空', 'CHIP_PU/EN 悬空或接地将导致芯片无法启动。', '请通过 RC 延迟电路（10kΩ 上拉至 3V3 + 1µF 电容至 GND）控制 CHIP_PU/EN。', { mustNotFloat: true, mustNotConnectToNetRegex: GND_UC, wrongNetRuleCode: 'DS-ESP32P4-EN-GROUNDED', wrongNetTitle: `${DS}ESP32-P4 使能脚 EN/CHIP_PU 被直接接地` })],
  }),
  mp('RCLAMP0854P-ESD', '^RCLAMP(?:0854|0524|0504)', 'Semtech RClamp0854P 高速 USB ESD 保护阵列：工作 0V~5.5V，散热焊盘须接 GND。', { ep: 'Semtech RClamp0854P Datasheet §Pin Configuration (EP -> GND)', vc: vc(0, 5.5, 'Semtech RClamp0854P Datasheet §Electrical Characteristics (VBUS 0V~5.5V)', 6.0, 'Semtech RClamp0854P Datasheet §Absolute Maximum Ratings (6.0V)') }),
  mp('TLV755-LDO', '^TLV755', 'TI TLV755P 500mA 低压差 LDO：推荐输入 1.45V~5.5V（绝对最大 6.0V）。', { vc: vc(1.45, 5.5, 'TI TLV755P Datasheet §6.3 Recommended Operating Conditions (VIN 1.45V~5.5V)', 6.0, 'TI TLV755P Datasheet §6.1 Absolute Maximum Ratings (VIN 6.0V)') }),
  mp('TLV62569-BUCK', '^TLV6256[89]', 'TI TLV62569 2A 同步降压 DC-DC：推荐输入 2.5V~5.5V，EN 禁悬空。', {
    fbVrefV: 0.6, vc: vc(2.5, 5.5, 'TI TLV62569 Datasheet §6.3 Recommended Operating Conditions (VIN 2.5V~5.5V)', 6.0, 'TI TLV62569 Datasheet §6.1 Absolute Maximum Ratings (VIN 6.0V)'),
    pins: [pr('^EN$', 'high', 'DS-TLV62569-EN-FLOAT', 'TI TLV62569 Datasheet §7.3.2 Enable (EN)', 'TLV62569 使能脚 EN 悬空', 'EN 脚无内部上拉，悬空会导致工作状态不确定。', '请将 EN 接至 VIN 或 MCU GPIO 控制信号。', { mustNotFloat: true })],
  }),
  mp('AP6320X-BUCK', '^AP6320[0135]', 'Diodes AP63201 32V 2A 同步降压 DC-DC：推荐输入 3.8V~32V（绝对最大 35V）。', { fbVrefV: 0.8, vc: vc(3.8, 32.0, 'Diodes AP63201 Datasheet §Recommended Operating Conditions (VIN 3.8V~32V)', 35.0, 'Diodes AP63201 Datasheet §Absolute Maximum Ratings (VIN 35V)') }),
  mp('TUSB320-USBC', '^TUSB320', 'TI TUSB320 Type-C CC 逻辑控制器：VDD 推荐 2.7V~5.5V（绝对最大 6.0V）。', { vc: vc(2.7, 5.5, 'TI TUSB320LAI Datasheet §6.3 Recommended Operating Conditions (VDD 2.7V~5.5V)', 6.0, 'TI TUSB320LAI Datasheet §6.1 Absolute Maximum Ratings (VDD 6.0V)') }),
  mp('TPS2553-SWITCH', '^TPS255[23]', 'TI TPS2553 可调限流配电开关：输入 2.5V~6.5V（绝对最大 7.0V）。', { vc: vc(2.5, 6.5, 'TI TPS2553 Datasheet §6.3 Recommended Operating Conditions (IN 2.5V~6.5V)', 7.0, 'TI TPS2553 Datasheet §6.1 Absolute Maximum Ratings (IN 7.0V)') }),
  mp('TPS22919-LOADSW', '^TPS2291[6789]', 'TI TPS22919 负载开关：输入 1.6V~5.5V（绝对最大 6.0V）。', { vc: vc(1.6, 5.5, 'TI TPS22919 Datasheet §6.3 Recommended Operating Conditions (VIN 1.6V~5.5V)', 6.0, 'TI TPS22919 Datasheet §6.1 Absolute Maximum Ratings (VIN 6.0V)') }),
  mp('LM66200-ORING', '^LM66200', 'TI LM66200 双路理想二极管电源切换芯片：输入 1.6V~5.5V（绝对最大 6.0V）。', { vc: vc(1.6, 5.5, 'TI LM66200 Datasheet §6.3 Recommended Operating Conditions (VIN 1.6V~5.5V)', 6.0, 'TI LM66200 Datasheet §6.1 Absolute Maximum Ratings (VIN 6.0V)') }),
  mp('TPS3700-SUPERVISOR', '^TPS370[012]', 'TI TPS3700 宽压双路窗口电压监控器：VDD 1.8V~18V（绝对最大 20V）。', { vc: vc(1.8, 18.0, 'TI TPS3700 Datasheet §6.3 Recommended Operating Conditions (VDD 1.8V~18V)', 20.0, 'TI TPS3700 Datasheet §6.1 Absolute Maximum Ratings (VDD 20V)') }),
  mp('TPS61165-BOOST', '^TPS6116[15]', 'TI TPS61165 背光升压 LED 驱动器：VIN 3.0V~18V（绝对最大 20V），EP 须接 GND。', { ep: 'TI TPS61165 Datasheet §5 Pin Configuration (Thermal Pad -> GND)', vc: vc(3.0, 18.0, 'TI TPS61165 Datasheet §6.3 Recommended Operating Conditions (VIN 3.0V~18V)', 20.0, 'TI TPS61165 Datasheet §6.1 Absolute Maximum Ratings (VIN 20V)') }),
  mp('ICM42688P-IMU', '^ICM-?42688', 'TDK ICM-42688-P 6 轴高精度 IMU：VDD/VDDIO 1.71V~3.6V（严禁接 5V）。', { vc: vc(1.71, 3.6, 'TDK ICM-42688-P Datasheet §3.4 Electrical Characteristics (VDD/VDDIO 1.71V~3.6V)', 3.6, 'TDK ICM-42688-P Datasheet §3.5 Absolute Maximum Ratings (3.6V)') }),
  mp('DPS310-BARO', '^DPS310', 'Infineon DPS310 数字气压计：VDD/VDDIO 1.7V~3.6V（极限 4.0V）。', { vc: vc(1.7, 3.6, 'Infineon DPS310 Datasheet §4.1 Operating Range (VDD/VDDIO 1.7V~3.6V)', 4.0, 'Infineon DPS310 Datasheet §4.2 Absolute Maximum Ratings (4.0V)') }),
  mp('IST8310-MAG', '^IST8310', 'iSentek IST8310 三轴磁力计：VDD 2.4V~3.6V（极限 4.0V）。', { vc: vc(2.4, 3.6, 'iSentek IST8310 Datasheet §Electrical Characteristics (VDD 2.4V~3.6V)', 4.0, 'iSentek IST8310 Datasheet §Absolute Maximum Ratings (4.0V)') }),
  mp('MP9943-BUCK', '^MP9943', 'MPS MP9943 36V 3A 高效同步降压 DC-DC：VIN 4.0V~36V（极限 40V）。', { fbVrefV: 0.8, vc: vc(4.0, 36.0, 'MPS MP9943 Datasheet §Recommended Operating Conditions (VIN 4V~36V)', 40.0, 'MPS MP9943 Datasheet §Absolute Maximum Ratings (VIN 40V)') }),
  mp('RT9193-LDO', '^RT9193', 'Richtek RT9193 300mA 低噪声 LDO：VIN 2.5V~5.5V（极限 6.0V）。', { vc: vc(2.5, 5.5, 'Richtek RT9193 Datasheet §Recommended Operating Conditions (VIN 2.5V~5.5V)', 6.0, 'Richtek RT9193 Datasheet §Absolute Maximum Ratings (VIN 6.0V)') }),
  mp('AP2210-LDO', '^AP2210', 'Diodes AP2210 300mA LDO：VIN 2.5V~13.2V（极限 16V）。', { vc: vc(2.5, 13.2, 'Diodes AP2210 Datasheet §Recommended Operating Conditions (VIN 2.5V~13.2V)', 16.0, 'Diodes AP2210 Datasheet §Absolute Maximum Ratings (VIN 16V)') }),
  mp('FD6288-GATE-DRIVER', '^FD6288', '峰岹 FD6288 三相半桥栅极驱动器：VCC 5.5V~20V（极限 25V），HIN/LIN 输入兼容 3.3V/5V TTL 电平，EP 须接 GND。', { ep: 'Fortior FD6288Q Datasheet §Pin Configuration (EP -> GND)', ioRails: [3.3, 5.0], vc: vc(5.5, 20.0, 'Fortior FD6288Q Datasheet §Recommended Operating Conditions (VCC 5.5V~20V)', 25.0, 'Fortior FD6288Q Datasheet §Absolute Maximum Ratings (VCC 25V)') }),
  mp('INA139-CURRENT', '^INA13[89]', 'TI INA139 高边电流分流监测器：供电 2.7V~40V（极限 40V）。', { vc: vc(2.7, 40.0, 'TI INA139 Datasheet §6.3 Recommended Operating Conditions (V+ 2.7V~40V)', 40.0, 'TI INA139 Datasheet §6.1 Absolute Maximum Ratings (V+ 40V)') }),
  mp('L78L12-LDO', '^(?:L|LM|UA)?78L?12', '78L12 / 7812 12V 线性稳压器：推荐输入 14.5V~35V（注意压差 >=2.5V）。', { vc: vc(14.5, 35.0, 'ST L78L12 Datasheet §Electrical Characteristics (VI 14.5V~35V)', 35.0, 'ST L78L12 Datasheet §Absolute Maximum Ratings (VI 35V)') }),
  mp('XC6220-LDO', '^XC6220', 'Torex XC6220 1A 超低静态电流 LDO：输入 1.6V~6.0V（极限 6.5V）。', { vc: vc(1.6, 6.0, 'Torex XC6220 Datasheet §Electrical Characteristics (VIN 1.6V~6.0V)', 6.5, 'Torex XC6220 Datasheet §Absolute Maximum Ratings (VIN 6.5V)') }),
  mp('STM32WLE5-MCU', '^STM32WLE?5', 'ST STM32WLE5 Sub-GHz LoRa SoC：VDD 1.8V~3.6V（极限 3.9V），UFQFN48 底部焊盘须接 GND。', { ep: 'ST STM32WLE5xx Datasheet §Pinouts and pin description (UFQFN48 Exposed Pad -> VSS/GND)', vc: vc(1.8, 3.6, 'ST STM32WLE5xx Datasheet §General operating conditions (VDD 1.8V~3.6V)', 3.9, 'ST STM32WLE5xx Datasheet §Absolute maximum ratings (VDD 3.9V)') }),
  mp('TPS63900-BUCKBOOST', '^TPS63900', 'TI TPS63900 超低功耗升降压芯片：输入 1.8V~5.5V（极限 6.0V），WSON-10 散热焊盘须接 GND。', { ep: 'TI TPS63900 Datasheet §Pin Configuration (WSON-10 Thermal Pad -> GND)', vc: vc(1.8, 5.5, 'TI TPS63900 Datasheet §Recommended Operating Conditions (VIN 1.8V~5.5V)', 6.0, 'TI TPS63900 Datasheet §Absolute Maximum Ratings (VIN 6.0V)') }),
  mp('BQ25185-CHARGER', '^BQ25185', 'TI BQ25185 I2C/独立 1A 锂电充电路径管理：推荐输入 3.0V~6.0V（耐压 25V），底部焊盘须接 GND。', { ep: 'TI BQ25185 Datasheet §Pin Configuration (WSON-10 Thermal Pad -> GND)', vc: vc(3.0, 6.0, 'TI BQ25185 Datasheet §Recommended Operating Conditions (VIN 3.0V~6.0V)', 25.0, 'TI BQ25185 Datasheet §Absolute Maximum Ratings (VIN 25V)') }),
  mp('AO3400A-MOSFET', '^AO3400A?', 'AOS AO3400A 逻辑电平 N-MOSFET：VDS≤30V，VGS≤±12V，2.5V 栅极驱动即可可靠导通（RDS(on)≤52mΩ@2.5V）。', { lcsc: ['C20917'], verified: ['Alpha & Omega Semiconductor', 'mosfet'], mosfet: mos(30, 12, 2.5, 0.052, 5.7, 125, 'AOS AO3400A Datasheet §Absolute Maximum Ratings & Electrical Characteristics (VDS 30V, VGS ±12V, RDS(on) @ VGS=2.5V)') }),
  mp('IRLZ44N-MOSFET', '^IRLZ44N?', 'IRLZ44N 逻辑电平 N-MOSFET：VDS≤55V，VGS≤±16V，RDS(on) 在 VGS=4.0V/5.0V 下保证导通（3.3V 直驱存在导通不足风险）。', { verified: ['Infineon / IR', 'mosfet'], mosfet: mos(55, 16, 4.0, 0.035, 47, 62, 'Infineon IRLZ44N Datasheet §Absolute Maximum Ratings & Static Characteristics (VDS 55V, VGS ±16V, RDS(on) @ VGS=4.0V)') }),
  mp('IRF540N-MOSFET', '^IRF540N?', 'IRF540N 标准栅压 N-MOSFET：VDS≤100V，VGS≤±20V，RDS(on) 仅在 VGS=10V 下保证导通（严禁仅凭 VGS(th) 用 3.3V/5V MCU 直驱大负载）。', { verified: ['Infineon / IR', 'mosfet'], mosfet: mos(100, 20, 10.0, 0.044, 33, 62, 'Infineon IRF540N Datasheet §Absolute Maximum Ratings & Static Characteristics (VDS 100V, VGS ±20V, RDS(on) @ VGS=10V)') }),
  mp('SCT2650-BUCK', '^SCT2650', '芯洲 SCT2650 60V 5A 同步降压 DC-DC：推荐输入 4.5V~60V（绝对最大 65V），基准 VREF=0.8V，散热焊盘 EP 须接 GND。', { fbVrefV: 0.8, ep: 'SCT2650 Datasheet §Pin Configuration (Exposed Pad -> GND)', vc: vc(4.5, 60.0, 'SCT2650 Datasheet §Recommended Operating Conditions (VIN 4.5V~60V)', 65.0, 'SCT2650 Datasheet §Absolute Maximum Ratings (VIN 65V)') }),
  mp('IP5355-POWERBANK', '^IP535[56]', '英集芯 IP5355/IP5356 22.5W 双 C 口 PD 3.0 移动电源 SoC：VBUS/VIN 耐压 16V（工作 3.0V~14V），EPAD 须接 GND；未使用的独立 VIN 充电子口在双 C 口方案中允许悬空。', { ep: 'Injoinic IP5355 Datasheet §Pin Configuration (EPAD -> GND)', optPwr: '^VIN$', vc: vc(3.0, 14.0, 'Injoinic IP5355 Datasheet §Electrical Characteristics (VBUS/VIN 5V~12V PD/QC)', 16.0, 'Injoinic IP5355 Datasheet §Absolute Maximum Ratings (VBUS/VIN 16V)') }),
  mp('XB8886-LI-PROT', '^XB8886', '赛芯微 XB8886A 单节锂电一体化保护 IC：工作电压 VDD 1.5V~5.5V（绝对最大 6.0V）。', { vc: vc(1.5, 5.5, 'XySemi XB8886A Datasheet §Electrical Characteristics (VDD 1.5V~5.5V)', 6.0, 'XySemi XB8886A Datasheet §Absolute Maximum Ratings (VDD 6.0V)') }),
  mp('ME6214-3V3-LDO', '^ME6214[AC]?33', '微盟 ME6214C33 18V 高耐压 3.3V LDO：推荐输入 4.0V~18V（极限 20V），适合 12V 转 3.3V 低功耗供电。', { vc: vc(4.0, 18.0, 'Microne ME6214 Datasheet §Electrical Characteristics (VIN 4.0V~18V for 3.3V out)', 20.0, 'Microne ME6214 Datasheet §Absolute Maximum Ratings (VIN 20V)', null), ldo: ldo(3.3, 0.4, 8.0, 200, 0.1, 'Microne ME6214 Datasheet §Thermal Characteristics (SOT23-5 RθJA≈200°C/W)') }),
  mp('CH32V203-MCU', '^CH32V203', '沁恒 CH32V203 RISC-V MCU：推荐 VDD 2.4V~3.6V（极限 4.0V）；BOOT0 上电采样脚禁止悬空，须下拉至 GND 以从用户闪存启动。', {
    vc: vc(2.4, 3.6, 'WCH CH32V203 Datasheet §Electrical Characteristics (VDD 2.4V~3.6V)', 4.0, 'WCH CH32V203 Datasheet §Absolute Maximum Ratings (VDD 4.0V)'),
    pins: [pr('^BOOT0$', 'high', 'DS-CH32V203-BOOT0-FLOAT', 'WCH CH32V203 Reference Manual §Boot Configuration (BOOT0)', 'CH32V203 BOOT0 启动模式选择脚悬空', '上电复位时采样 BOOT0 电平决定从主闪存还是系统引导区启动，悬空将导致随机无法运行固件。', '将 BOOT0 经 10kΩ 下拉电阻接至 GND（需要串口/USB 烧录时可加按键上拉至 3V3）。', { mustNotFloat: true })],
  }),
];
