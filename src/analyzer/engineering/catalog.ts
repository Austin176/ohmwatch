// SPDX-License-Identifier: AGPL-3.0-only
import type { RuleContract } from '../ruleContract.ts';

// Names here are also the exact units used in policy JSON. A source is a board
// engineer's statement of the operating point, never a trusted datasheet import.
export interface OperatingPoint {
  ruleId: string;
  designator: string;
  net: string;
  partNumber?: string;
  footprint?: string;
  peer?: string;
  rail?: string;
  source?: string;
  values: Record<string, number>;
}

type Definition = RuleContract & { name: string; inputs: string[]; falsePositive: string; testCase: string };
function define(
  ruleId: string,
  name: string,
  scope: string,
  fields: string,
  constraint: string,
  provenance: string,
  falsePositive: string,
  remediationHint: string,
  hard = false
): Definition {
  const inputs = fields.split(' ').filter(Boolean);
  const stage = ruleId.startsWith('PCB-') ? 'PCB' : 'SCH';
  return {
    ruleId,
    name,
    scope,
    inputs,
    stage,
    ruleVersion: '1.0.0',
    lifecycle: 'ACTIVE',
    category: stage === 'PCB' ? 'dfm' : ruleId.startsWith('PROTO-') ? 'protocol' : 'electrical',
    authority: hard ? 'L1' : 'L2',
    defaultSeverity: hard ? 'high' : 'medium',
    defaultConclusion: hard ? 'FAIL' : 'RISK',
    blocksTapeoutByDefault: hard,
    applicableWhen: scope + '。' + constraint,
    constraint,
    provenance,
    falsePositive,
    exceptions: [falsePositive],
    remediationHint,
    onMissingEvidence: 'UNKNOWN',
    autofixEligibility: 'none',
    requiredFacts: [
      stage === 'PCB' ? 'eda_direct:trace_and_pads' : 'eda_direct:pin_nets',
      ...(ruleId === 'PROTO-I2C-STRAP-COLLISION' || ruleId.startsWith('DS-ADC-')
        ? ['manufacturer_verified:device_profile']
        : ['user_operating_condition:source']),
      ...(['DS-ADC-AIN-WINDOW', 'PROTO-I2C-PULLUP-WINDOW'].includes(ruleId)
        ? ['user_operating_condition:railVoltages']
        : []),
      ...inputs.map((k) => 'user_operating_condition:' + k),
    ],
    testCase: 'tests/engineering.test.ts#' + ruleId,
  };
}

const buck = 'TI SLVA477C pp.2–3,5–6';
const gate = 'TI SLUA618A pp.12–14';
const amp = 'TI TLV900x SBOS833R p.26 §8.3.2–3 (方法示例，限值取目标器件)';
const line = '单层、无过孔、两个端点之间的连续无分支走线';
export const engineeringRules = [
  define(
    'DS-ADC-AIN-WINDOW',
    'ADC 引脚直流输入范围',
    'ADS101x / ADS111x 直流引脚，采用同一参考下已声明的电源和输入范围',
    '',
    '每个 AINx 的正常工作范围为 GND 至 VDD (V)，不能用 PGA 差分满量程代替',
    'TI SBAS444E p.4 §5.3, SBAS473F p.4 §6.3',
    '独立极值不一定同时出现。电源斜坡、保护钳位和瞬态需另查。',
    '限制输入范围，核查最小 VDD、单端电压、差分信号和缓冲驱动。'
  ),
  define(
    'DS-ADC-BYPASS',
    'ADC 直接旁路标称容量',
    'ADS101x / ADS111x，逐个查 VDD 与本地 GND 之间直连的已装配电容',
    '',
    '至少一个已解析标称容量 ≥ 0.1 µF 的直接旁路候选，仅验证原理图候选',
    'TI SBAS444E §10.2 p.37, SBAS473F §9.3.2 p.33',
    '共享电源、并联小电容、模块外置旁路、DC 偏压和物理距离需复核。',
    '按原厂要求在电源引脚附近配置低阻抗旁路，核对实际偏压下有效容量。'
  ),
  define(
    'PROTO-I2C-STRAP-COLLISION',
    'I²C 硬件地址重合',
    '同一 SDA/SCL 上有多个已建模的装配器件',
    '',
    'GND/电源/SDA/SCL 编码 0..3。ADS 地址=0x48+ADDR，INA 地址=0x40+4×A1+A0，比较七位地址',
    'TI SBAS444E p.20, SBAS473F p.16, SLYS021A p.19 表7-2, SBOS448G p.14 表1, SBOS547C p.18 表6-2',
    '互斥上电、隔离开关或只写广播可有意复用地址。未覆盖其它从机和跨缓冲段。',
    '改变地址接线或分离总线，复核 SDA 绑带的保持时间。'
  ),
  define(
    'PROTO-I2C-PULLUP-WINDOW',
    'I²C 并联上拉窗口',
    '直接接至同一 rail 的无源开漏上拉，modeKhz 为 100、400 或 1000',
    'modeKhz busPf volMaxV iolMa tolerancePct',
    'Rmin=(Vmax−VOL)/IOL，Rmax=tr/(0.8473 Cb)，并联 Rp 的公差范围须在窗口内 (Ω)',
    'NXP UM10204 §7.1, TI SLVA689A p.3 (1),(5),(6), 表2-1',
    '加速器、主板上拉、电平转换、分段总线不适用此单段模型。',
    '检查总线总电容与最弱灌电流，调整并联上拉或降速，在远端测量上升时间。'
  ),
  define(
    'PROTO-DC-NOISE-MARGIN',
    '推挽接口直流噪声裕量',
    '同网推挽输出至 peer 输入，阈值适用于实际供电、温度和电流',
    'vohMinV volMaxV vihMinV vilMaxV requiredMarginV',
    'min(VOHmin−VIHmin, VILmax−VOLmax) ≥ 板级裕量 (V)',
    'TI SZZA036C pp.56–57',
    '禁止套用到开漏、三态未使能或电流型接口。负裕量表示设计保证不足。',
    '选择满足两端门限的缓冲器或电平转换器，复核负载。',
    true
  ),
  define(
    'ELEC-STARTUP-INRUSH',
    '启动充电电流',
    '线性电压斜坡，目标为电源网上的已装配电容，输入整网有效电容上界',
    'effectiveUf swingV rampUs budgetA',
    'I=Ceff×ΔV/Δt (µF·V/µs=A) ≤ 扣除负载后的电流预算',
    'TI SLVA670A p.2 (1)',
    '非线性软启动、电容偏压与限流会改变峰值。',
    '延长斜坡或分批打开负载，验证电源跌落。'
  ),
  define(
    'ELEC-BUCK-PEAK-CURRENT',
    '降压电感峰值与饱和',
    '连续导通降压，net 为输出，rail 为开关节点，目标为电感',
    'vinV voutV duty fsKhz inductanceUh loadA isatA',
    'ΔI=(Vin−Vo)D/(fL)，Ipk=Io+ΔI/2 ≤ Isat (A)',
    buck + ' (2),(4)',
    '跳脉冲、非连续导通、启动及短路须另算。Isat 取工作温度和指定降感比。',
    '增大饱和电流余量，复核峰值限流和热额定。'
  ),
  define(
    'ELEC-BUCK-RIPPLE',
    '输出电容与 ESR 纹波',
    '外部补偿连续降压，指定输出电容组与最坏纹波',
    'rippleA fsKhz effectiveUf esrMohm budgetMv',
    'ΔVpp 上界估算=ΔI/(8 f Ceff)+ESR×ΔI (mV) ≤ 预算',
    buck + ' (12),(13), TI SLUP346 fig.15',
    '两项峰值可错相，未模拟 ESL、环路和高频振铃。',
    '按直流偏压与温度校正电容，核对 ESR、稳定性与实测纹波。'
  ),
  define(
    'ELEC-BUCK-UNLOAD',
    '降压卸载过冲',
    '连续降压正输出电容组，负载电流下降',
    'stepA inductanceUh voutV allowedMv effectiveUf',
    'Ceff ≥ ΔI² L/(2 Vo Vos) (µF)',
    buck + ' (14)',
    '仅作卸载筛查，主动泄放或特殊控制器需实测。',
    '复核有效容量、允许过冲和环路补偿，用电子负载验证。'
  ),
  define(
    'ELEC-OPAMP-WINDOW',
    '运放共模与摆幅',
    '给出实际负载、供电与温度下保证的共模和输出区间',
    'cmMinV cmMaxV outMinV outMaxV cmLowV cmHighV swingLowV swingHighV',
    '[cmMin,cmMax] ⊆ [cmLow,cmHigh] 且 [outMin,outMax] ⊆ [swingLow,swingHigh] (V)',
    amp,
    '典型值不能代替保证值，轨到轨仍受负载限制。',
    '调整偏置、增益或电源，复核全温区保证的摆幅。',
    true
  ),
  define(
    'ELEC-OPAMP-SLEW',
    '正弦全功率压摆率',
    '线性运放的正弦输出',
    'vppV frequencyKhz slewVPerUs',
    'SR > π Vpp f (V/µs)',
    'TI Op Amps for Everyone SLOD006B ch.16 表16-3 前, ADI Basic Linear Design ch.1 PDF p.70',
    '非正弦波要按最大斜率核算，恰好相等不留余量。',
    '降低输出幅度或频率，选择更高全功率带宽的放大器。'
  ),
  define(
    'ELEC-INAMP-BIAS-RETURN',
    '交流耦合输入偏置回路',
    '无内部偏置的仪放输入，rail 为已确认的直流参考',
    '',
    '信号线上除目标输入仅见串联电容且无到参考的直流通道时提示风险',
    'ADI A Designer’s Guide to Instrumentation Amplifiers 3rd ed. ch.5 figs.5-3A,5-4',
    '内部偏置、变压器中心抽头、多级反馈需复核。',
    '为每个输入提供合适的直流偏置回路，检查偏置误差和共模范围。'
  ),
  define(
    'ELEC-ADC-ACQUISITION',
    '采样保持建立时间',
    '一阶 SAR 采样模型，满幅跳变，半 LSB 误差',
    'bits sourceOhm switchOhm internalOhm holdPf amplifierUs temperatureUs acquisitionUs',
    'tacq ≥ tamp + (Rs+Rss+Ric) Chold ln(2^(n+1)−1) + ttemp (µs)',
    'Microchip ADC Acquisition Requirements §43.3 eq.43-1',
    '不适用于 ΣΔ、主动驱动多极点或储能电容网络。',
    '增加采样窗、降低源阻抗或加缓冲，再核对切换通道后的建立误差。'
  ),
  define(
    'ELEC-XTAL-LOAD-VALUE',
    '晶体实际负载电容',
    '双端无源 Pierce 晶体直接对 rail 接两组负载电容，允许两个接到同一参考的外壳地焊盘',
    'strayPf targetPf tolerancePf',
    '|C1 C2/(C1+C2)+Cs−CL| ≤ 设计容差 (pF)',
    'ST AN2867 Rev 24 §3.3 p.12',
    '片内可调电容、串联阻尼或多支路需提取等效参数。',
    '调整负载电容，并实测频偏和启动裕量。'
  ),
  define(
    'ELEC-GATE-CHARGE',
    '栅极平均驱动预算',
    '常规单极驱动，目标 MOSFET 的 G 极，Qg 与工作点相符',
    'chargeNc driveV fsKhz budgetMa budgetMw',
    'Iavg=Qg f (mA)，Pgate=Vdrive Iavg (mW)，分别核对预算',
    gate + ' (9)',
    '此功耗分布在整个栅极回路，不能全部计入驱动芯片。',
    '复核驱动供电与损耗分配，降低开关频率或选用较低 Qg 器件。'
  ),
  define(
    'ELEC-MILLER-TURNON',
    '米勒平台与开通损耗',
    '硬开通 N 沟道 MOSFET，给出相应工况下的等效电容和阻抗',
    'driveV plateauV thresholdV driverOhm gateOhm internalOhm cissPf crssPf vdsV loadA fsKhz budgetMw',
    'I2,3=(Vdrv−{(Vpl+Vth)/2,Vpl})/ΣR，t2=Ciss(Vpl−Vth)/I2，t3=Crss Vds/I3，Pon=Vds IL(t2+t3) f/2 (mW)',
    gate + ' (11)–(14)',
    '不包括关断、反向恢复、寄生振铃或软开关。Crss 非线性。',
    '复核平台电流与栅阻，用双脉冲测试测量开通能量。'
  ),
  define(
    'PCB-DC-PATH',
    '电源路径压降与温升',
    '单源单负载，走线端点连接，均匀铜厚。viaMohm 为每颗跨两层过孔的实测或声明电阻，无过孔填 0',
    'currentA copperOz ambientC maxRiseC maxDropMv viaMohm',
    '节点电导求解并联电流及压降，IPC-2221 温升筛查',
    'TI TIDUCS7 pp.8–9, copper resistance and Eq.7',
    '仅计算直流正向路径和沿线连续铺铜，未覆盖返回路径、焊点电阻、瞬态及板级热耦合。',
    '复核源端与负载端的工作压差、支路分流及实测温升。'
  ),
  define(
    'PCB-EDGE-DELAY',
    '边沿与传播延时',
    line + '，未按传输线处理的点对点数字信号',
    'riseNs fallNs delayPsPerMm',
    'td=长度×单位延时，td ≥ min(tr,tf)/2 时复核端接',
    'ADI MT-097 p.1, High Speed System Applications §4 slides 4.35–4.37',
    '已仿真端接、损耗线和慢边沿源需按实际波形判定。',
    '用叠层传播参数和 IBIS 模型复核阻抗、反射与端接。'
  ),
  define(
    'PCB-RS485-STUB',
    'RS-485 分支电长度',
    line + '，收发器到干线接点的独立支线',
    'riseNs delayPsPerMm',
    'td=长度×单位延时，td > tr/10 时复核 (ns)',
    'TI SLLA272D §6 p.3 (1)',
    '不能以整条干线代替支线，电缆段须单独考虑。',
    '缩短支线或选择较慢边沿的驱动器，验证远端波形。'
  ),
  define(
    'PCB-ESD-BEND',
    '静电入口至 TVS 折角',
    line + '，入口至 TVS 焊盘的直线段布线',
    '',
    '任一相邻线段方向改变超过 45° 时复核',
    'TI SLVA680A §2.2 p.5 fig.2-3',
    '圆弧离散、焊盘内折线和特殊回流方案需人工判断。',
    '缩短入口至 TVS 路径，优先直线或大半径圆弧，检查泄放回流。'
  ),
  define(
    'ELEC-ADJ-OUTPUT',
    '可调线性稳压器输出范围',
    'OUT 与 ADJ 间为 R1，ADJ 与 rail 间为 R2，ADJ 向外供电流，已满足最小负载及压差',
    'refMinV refMaxV adjMinUa adjMaxUa tolerancePct allowedMinV allowedMaxV',
    'Vo=Vref(1+R2/R1)+Iadj R2 (V)，以独立极值计算上下界，超出板级区间时复核',
    'Horowitz & Hill, The Art of Electronics 3e p.605 (9.1), TI LM317 Rev Z p.8',
    '负向调整电流、远程取样、电位器和主动设定网络需另算。电阻公差按共同上界输入。',
    '核实引脚电流方向及全温范围，调整两电阻和精度，确认最小负载。'
  ),
  define(
    'ELEC-HEATSINK-JUNCTION',
    '独立散热器稳态结温',
    '单热源经外壳、界面和独立散热器散热，必须绑定目标封装',
    'ambientC powerW jcKPerW csKPerW saKPerW limitC',
    'Tj=Ta+P(θJC+θCS+θSA) (°C)，高于设计上限时复核',
    'Horowitz & Hill, The Art of Electronics 3e §9.4.1 p.624 (9.2)',
    '共享散热器、并联热路和瞬态需独立模型。θJA 不能作为 θJC 使用。',
    '按安装方向、风速和界面材料重核热阻，实测壳温。'
  ),
  define(
    'ELEC-BUCK-CCM-BOUNDARY',
    '降压连续导通边界',
    '要求正电流连续导通的理想固定频率降压，电感在 rail 开关节点与 net 输出之间',
    'vinMaxV voutV fsMinKhz inductanceMinUh loadMinA',
    'Icrit=Vo(1−Vo/Vin,max)/(2 fmin Lmin) (A)，Iload,min ≤ Icrit 时复核',
    'Horowitz & Hill, The Art of Electronics 3e §9.6 pp.643–644 (9.3c,e,h), Ex.9.8',
    '允许断续、跳脉冲或强制反向电流的设计无需套用此约束。轻载边界与饱和上限分别检查。',
    '验证轻载模式与环路稳定性，按偏压和温度核实有效电感。'
  ),
  define(
    'ELEC-COMMON-IMPEDANCE',
    '共阻抗耦合噪声',
    '主器件与 peer 共用指定电源或回流网，已确认同一频点的共享路径与电流分量幅值',
    'frequencyKhz sharedZMohm currentMa budgetMv',
    'Vnoise=|Zshared| × |I| (mV)，单频噪声幅值超过接收端预算时复核',
    'Henry W. Ott, Electromagnetic Compatibility Engineering §1.13.2 Figs.1-9,1-10，按共用阻抗压降换算',
    '同网只表明连通。需给出共享段的实测或提取阻抗及实际流经该段的干扰电流，不能代入整网直流电阻或负载总电流。',
    '降低公共回路阻抗，缩短共享路径，测量接收端参考电位。'
  ),
  define(
    'PCB-FIRST-ARRIVAL',
    '传输线首次到达电压',
    line + '，零初始电压、正向阶跃、均匀低损耗单端线、等效纯电阻源与负载',
    'sourceV sourceOhm z0Ohm loadOhm riseNs delayPsPerMm allowedMinV allowedMaxV',
    'Vi=Vs Z0/(Rs+Z0)，ΓL=(RL−Z0)/(RL+Z0)，V1=Vi(1+ΓL) (V)，首次平台超出指定区间时复核',
    'Eric Bogatin, Signal and Power Integrity – Simplified 3e §7.12 Fig.7-17, ADI TNJ-039 (13) Figs.9–11',
    '需上升时间短于往返延时以区分首个平台。钳位、容性输入、分支及后续反射须仿真。',
    '核对阻抗、驱动与端接，结合 IBIS 和实际采样时刻检查接收波形。'
  ),
];

export const ADDRESS_RULE = 'PROTO-I2C-STRAP-COLLISION';
export const automatic = new Set([ADDRESS_RULE, 'DS-ADC-AIN-WINDOW', 'DS-ADC-BYPASS']);
export const definitions = new Map(engineeringRules.map((d) => [d.ruleId, d]));

export function parseOperatingPoints(raw: unknown, errors: string[]): OperatingPoint[] {
  const result: OperatingPoint[] = [];
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
  if (!Array.isArray(raw)) {
    errors.push('operatingConditions.engineering 必须为数组');
    return result;
  }
  raw.forEach((item, i) => {
    const key = 'operatingConditions.engineering[' + i + ']';
    if (
      !object(item) ||
      !str(item.ruleId) ||
      !str(item.designator) ||
      !str(item.net) ||
      automatic.has(item.ruleId) ||
      !definitions.has(item.ruleId)
    ) {
      errors.push(key + ' 需要有效的工况规则 ID、位号及网络');
      return;
    }
    // Reject explicit direction overrides in fields displayed in audit reports.
    // Ordinary RTL and multilingual labels are allowed.
    for (const field of ['designator', 'net', 'peer', 'rail', 'source', 'partNumber', 'footprint']) {
      const value = item[field];
      if (typeof value === 'string' && /[\u202a-\u202e\u2066-\u2069]/u.test(value)) {
        errors.push(key + '.' + field + ' 含有显式双向文本控制字符');
        return;
      }
    }
    const d = definitions.get(item.ruleId)!;
    const point: OperatingPoint = {
      ruleId: d.ruleId,
      designator: item.designator.trim(),
      net: item.net.trim(),
      values: {},
    };
    for (const k of Object.keys(item)) {
      if (!['ruleId', 'designator', 'net', 'values', 'source', 'peer', 'rail', 'partNumber', 'footprint'].includes(k))
        errors.push(key + ' 未知字段 ' + k);
    }
    for (const k of ['peer', 'rail', 'source', 'partNumber', 'footprint'] as const) {
      const v = item[k];
      if (v !== undefined) {
        if (!str(v)) errors.push(key + '.' + k + ' 必须是非空字符串');
        else point[k] = v.trim();
      }
    }
    if (item.values !== undefined && !object(item.values)) {
      errors.push(key + '.values 必须是对象');
      return;
    }
    for (const [k, v] of Object.entries(item.values ?? {})) {
      if (!d.inputs.includes(k) || typeof v !== 'number' || !Number.isFinite(v))
        errors.push(key + ' 未知参数或数值非法 ' + k);
      else point.values[k] = v;
    }
    result.push(point);
  });
  return result;
}
