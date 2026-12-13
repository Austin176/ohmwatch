// SPDX-License-Identifier: AGPL-3.0-only
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
  type DatasheetConstraintProfile,
  type DatasheetProfileTrustLevel,
} from '../datasheet/specs.ts';
import {
  BUILTIN_BOARD_PRESETS,
  clonePresetPolicy,
  profileBoardFromSnapshot,
  type BoardPolicy,
  type BoardPresetName,
} from './boardPolicy.ts';

export type DesignBriefInterfaceTag = 'usb-c' | 'usb' | 'i2c' | 'can' | 'rs485' | 'uart' | 'power' | 'mcu';

export const ALL_DESIGN_BRIEF_INTERFACES: readonly DesignBriefInterfaceTag[] = [
  'usb-c',
  'usb',
  'i2c',
  'can',
  'rs485',
  'uart',
  'power',
  'mcu',
] as const;

export interface DesignBriefInput {
  chips?: readonly string[];
  projectSnapshot?: ProjectSnapshot;
  projectRootDir?: string;
  preset?: BoardPresetName;
  policy?: BoardPolicy;
  interfaces?: readonly string[];
  layers?: number;
  copperOz?: number;
}

export interface DesignBriefChipConstraint {
  query: string;
  matchedProfileId: string;
  trustLevel: DatasheetProfileTrustLevel;
  summary: string;
  documentSource?: string;
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  epSectionRef?: string;
  voltageSummary: string[];
  linearRegulator?: {
    voutNominal: number;
    minDropoutV: number;
    minInputCapUf?: number;
    maxSafeDropV?: number;
    sectionRef: string;
    stabilityNote?: string;
  };
  pinConstraints: Array<{
    ruleCode: string;
    pinPattern: string;
    sectionRef: string;
    title: string;
    requirement: string;
    suggestion: string;
  }>;
}

export interface DesignBriefGuardrail {
  id: string;
  domain: 'policy' | 'interface' | 'dfm';
  priority: 'mandatory' | 'recommended';
  title: string;
  rule: string;
  rationale: string;
  verifyBy: string[];
  caveat?: string;
}

export interface DesignBriefResult {
  schemaVersion: 'ohmwatch-design-brief-v1';
  generatedAt: string;
  preset: BoardPresetName;
  policySummary: {
    description: string;
    capDeratingFactor: number;
    i2cPullupPolicy: BoardPolicy['rules']['i2cPullupPolicy'];
    i2cPullupValue: BoardPolicy['autofix']['i2cPullupValue'];
    preferredPackage: BoardPolicy['autofix']['preferredPackage'];
    smtExtendedCheck: boolean;
  };
  fabBaseline: {
    layers: number;
    copperOz: number;
    standardMinTraceMil: number;
    standardMinViaMm: string;
    minAnnularRingMm: number;
  };
  interfaces: DesignBriefInterfaceTag[];
  matchedChips: DesignBriefChipConstraint[];
  uncoveredChips: string[];
  guardrails: DesignBriefGuardrail[];
  verificationCommand: string;
  honestyNote: string;
}

const NON_IC_DES_RE = /^(J|P|CN|CON|H|SW|KEY|BTN|LED|D|Q|Y|X|L|FB|F|TP|MH)\d*/i;

function normalizeInterfaceTag(raw: string): DesignBriefInterfaceTag | null {
  const s = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (s === 'usbc' || s === 'type-c' || s === 'typec' || s === 'usb-c') return 'usb-c';
  if (s === 'usb' || s === 'usb2' || s === 'usb-2.0') return 'usb';
  if (s === 'i2c' || s === 'iic') return 'i2c';
  if (s === 'can' || s === 'can-fd' || s === 'canfd') return 'can';
  if (s === 'rs485' || s === 'rs-485' || s === '485') return 'rs485';
  if (s === 'uart' || s === 'serial') return 'uart';
  if (s === 'power' || s === 'ldo' || s === 'dcdc' || s === 'dc-dc' || s === 'buck' || s === 'boost') return 'power';
  if (s === 'mcu' || s === 'dsp' || s === 'stm32' || s === 'esp32') return 'mcu';
  return null;
}

function inferInterfacesFromContext(
  explicit: readonly string[] | undefined,
  matchedProfiles: readonly DatasheetConstraintProfile[],
  snapshot?: ProjectSnapshot,
): DesignBriefInterfaceTag[] {
  const tags = new Set<DesignBriefInterfaceTag>();
  for (const raw of explicit ?? []) {
    const norm = normalizeInterfaceTag(raw);
    if (norm) tags.add(norm);
  }
  for (const p of matchedProfiles) {
    if (p.linearRegulator || /buck|boost|charger|tps54|mt3608|bq256|tp4056|ams1117|xc6206|tlv757|me6211|sc662/i.test(p.profileId)) {
      tags.add('power');
    }
    if (/stm32|esp32|rp2040|attiny|f2800/i.test(p.profileId)) tags.add('mcu');
    if (/ch340|cp2102|ft232|sl2\.1a|usb/i.test(p.profileId)) tags.add('usb');
  }
  if (snapshot) {
    if (snapshot.nets.some((n) => /(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(n.name))) tags.add('i2c');
    if (snapshot.components.some((c) => /type[-_ ]?c|usbc/i.test(`${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`))) {
      tags.add('usb-c');
      tags.add('usb');
    }
    if (snapshot.nets.some((n) => /(^|_)(can_?h|can_?l|canh|canl)($|_)/i.test(n.name))) tags.add('can');
    if (snapshot.nets.some((n) => /(^|_)(rs485|485_?[ab])($|_)/i.test(n.name))) tags.add('rs485');
  }
  if (tags.has('usb-c')) tags.add('usb');
  return ALL_DESIGN_BRIEF_INTERFACES.filter((t) => tags.has(t));
}

function summarizeVoltageConstraints(profile: DatasheetConstraintProfile): string[] {
  const vc = profile.voltageConstraints;
  if (!vc) return [];
  const out: string[] = [];
  if (vc.operatingRange) {
    out.push(`推荐工作电压: ${vc.operatingRange.min}V ~ ${vc.operatingRange.max}V (${vc.operatingRange.source})`);
  }
  if (vc.discreteRails) {
    const vals = vc.discreteRails.values.map((r: number) => `${r}V`).join(' / ');
    out.push(`离散供电档位: ${vals} (${vc.discreteRails.source})`);
  }
  if (vc.absoluteMaximum) {
    const minPrefix = vc.absoluteMaximum.min !== undefined ? `${vc.absoluteMaximum.min}V ~ ` : '<= ';
    out.push(`绝对最大耐压 (AbsMax): ${minPrefix}${vc.absoluteMaximum.max}V (${vc.absoluteMaximum.source})`);
  }
  return out;
}

function formatPinRuleRequirement(pr: NonNullable<DatasheetConstraintProfile['pinRules']>[number]): string {
  if (pr.requirement?.trim()) return pr.requirement.trim();
  const parts: string[] = [];
  if (pr.mustNotFloat) parts.push('禁止悬空');
  if (pr.mustNotConnectToNetRegex) parts.push(`禁止接至匹配 /${pr.mustNotConnectToNetRegex}/ 的网络`);
  if (pr.forbidExternalIcSupply) parts.push('内部稳压/偏置脚，禁止向外部 IC 供电');
  if (pr.requireLowEsrCeramicCap) parts.push('必须使用低 ESR 陶瓷电容（禁用钽/铝电解）');
  if (pr.maxCapacitiveLoadPf !== undefined) parts.push(`对地容性负载上限 <= ${pr.maxCapacitiveLoadPf} pF`);
  if (pr.whenSupplyAboveV !== undefined) parts.push(`当供电 > ${pr.whenSupplyAboveV}V 时生效`);
  return parts.length > 0 ? parts.join('；') : pr.suggestion;
}

export function buildDesignBrief(input: DesignBriefInput): DesignBriefResult {
  const loaded = loadProjectDatasheetProfilesWithTrust({ projectRootDir: input.projectRootDir });
  const trustedEval = loaded.evaluatedProfiles.filter(
    (e) => e.trustLevel === 'BUILTIN_VERIFIED' || e.trustLevel === 'PROJECT_APPROVED',
  );
  const trustedProfiles = trustedEval.map((e) => e.profile);
  const trustByProfileId = new Map<string, DatasheetProfileTrustLevel>(
    trustedEval.map((e) => [e.profile.profileId, e.trustLevel]),
  );

  const recommended = input.projectSnapshot ? profileBoardFromSnapshot(input.projectSnapshot) : undefined;
  const preset: BoardPresetName = input.preset ?? input.policy?.preset ?? recommended?.recommendedPreset ?? 'mcu-mainboard';
  const policy: BoardPolicy = input.policy ?? clonePresetPolicy(preset);

  const rawQueries: string[] = [];
  const seenQuery = new Set<string>();
  const addQuery = (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    const key = clean.toUpperCase();
    if (seenQuery.has(key)) return;
    seenQuery.add(key);
    rawQueries.push(clean);
  };
  for (const c of input.chips ?? []) addQuery(c);
  if (input.projectSnapshot) {
    for (const comp of input.projectSnapshot.components) {
      if (comp.addIntoBom === false || !isIcOrActive(comp) || comp.pins.length < 4 || NON_IC_DES_RE.test(comp.designator.trim())) continue;
      if (comp.partNumber?.trim()) addQuery(comp.partNumber.trim());
    }
  }

  const matchedChips: DesignBriefChipConstraint[] = [];
  const matchedProfileObjects: DatasheetConstraintProfile[] = [];
  const uncoveredChips: string[] = [];
  const seenProfileIds = new Set<string>();

  for (const query of rawQueries) {
    const probe: ProjectComponent = {
      uniqueId: `brief_${query}`,
      designator: 'U1',
      partNumber: query,
      displayName: query,
      pins: [],
    };
    const matched = matchDatasheetProfile(probe, trustedProfiles);
    if (!matched) {
      uncoveredChips.push(query);
      continue;
    }
    if (seenProfileIds.has(matched.profileId)) continue;
    seenProfileIds.add(matched.profileId);
    matchedProfileObjects.push(matched);

    const isLegacy1117 = /ams1117/i.test(matched.profileId);
    matchedChips.push({
      query,
      matchedProfileId: matched.profileId,
      trustLevel: trustByProfileId.get(matched.profileId) ?? 'BUILTIN_VERIFIED',
      summary: matched.summary,
      ...(matched.documentSource ? { documentSource: matched.documentSource } : {}),
      ...(matched.epConnection ? { epConnection: matched.epConnection } : {}),
      ...(matched.epSectionRef ? { epSectionRef: matched.epSectionRef } : {}),
      voltageSummary: summarizeVoltageConstraints(matched),
      ...(matched.linearRegulator
        ? {
            linearRegulator: {
              voutNominal: matched.linearRegulator.voutNominal,
              minDropoutV: matched.linearRegulator.minDropoutV,
              ...(matched.linearRegulator.minInputCapUf !== undefined ? { minInputCapUf: matched.linearRegulator.minInputCapUf } : {}),
              ...(matched.linearRegulator.maxSafeDropV !== undefined ? { maxSafeDropV: matched.linearRegulator.maxSafeDropV } : {}),
              sectionRef: matched.linearRegulator.sectionRef,
              ...(isLegacy1117
                ? { stabilityNote: '传统 1117 架构对输出电容 ESR 存在稳定窗口要求，若采用超低 ESR 陶瓷电容请务必核对所选具体厂商规格书是否明确标称兼容 MLCC。' }
                : {}),
            },
          }
        : {}),
      pinConstraints: (matched.pinRules ?? []).map((pr) => ({
        ruleCode: pr.ruleCode,
        pinPattern: pr.pinNameRegex,
        sectionRef: pr.sectionRef,
        title: pr.title,
        requirement: formatPinRuleRequirement(pr),
        suggestion: pr.suggestion,
      })),
    });
  }

  const layers = Math.max(2, Math.min(32, Math.trunc(input.layers ?? input.projectSnapshot?.pcbStackup?.layerCount ?? policy.operatingConditions?.pcbLayers ?? 2)));
  const copperOz = input.copperOz ?? policy.operatingConditions?.pcbCopperOz ?? 1;
  const isMultilayer = layers >= 4;
  const fabBaseline = {
    layers,
    copperOz,
    standardMinTraceMil: isMultilayer ? 3.5 : 5,
    standardMinViaMm: isMultilayer ? '0.20mm 孔 / 0.45mm 盘' : '0.30mm 孔 / 0.60mm 盘',
    minAnnularRingMm: isMultilayer ? 0.05 : 0.1,
  };

  const interfaces = inferInterfacesFromContext(input.interfaces, matchedProfileObjects, input.projectSnapshot);
  const guardrails: DesignBriefGuardrail[] = [
    {
      id: 'POLICY-CAP-DERATING',
      domain: 'policy',
      priority: 'mandatory',
      title: `电容耐压降额底线（${policy.rules.capDeratingFactor}x）`,
      rule: `所有接入已知电源轨的电容，其额定耐压必须 >= 两端最大工作压差的 ${policy.rules.capDeratingFactor} 倍（且严禁低于实际压差）。`,
      rationale: `基于板型预设 ${preset} 的可靠性与 MLCC 直流偏置降额约束。`,
      verifyBy: ['DERATE-CAP-VOLTAGE', 'ELEC-CAP-POLARITY-REVERSED'],
    },
    {
      id: 'POLICY-CROSS-DOMAIN',
      domain: 'policy',
      priority: 'mandatory',
      title: '跨电压域直连与电源轨显式命名',
      rule: '禁止不同 I/O 电压域器件直接互连（除非低电压侧引脚经原厂手册证实支持 5V-Tolerant/FT）；所有正电源网络名建议显式含电压值（如 +3V3、+5V、VIN_12V）。',
      rationale: '避免经 IO 内部 ESD 钳位二极管倒灌烧芯片，并确保自动审查无电压盲区。',
      verifyBy: ['ELEC-CROSS-VOLTAGE-DOMAIN', 'ELEC-BACKFEED-PATH', 'ELEC-POWER-COVERAGE-NOTICE'],
    },
    {
      id: 'DFM-FAB-GEOMETRY',
      domain: 'dfm',
      priority: 'recommended',
      title: `嘉立创 ${layers} 层 FR-4 工艺基线与叠层一致`,
      rule: `${layers} 层板常规走线宽 >= ${fabBaseline.standardMinTraceMil} mil，过孔 >= ${fabBaseline.standardMinViaMm}，单边焊环 >= ${fabBaseline.minAnnularRingMm} mm；图层管理器启用铜层数须与物理叠层管理器层数保持一致。`,
      rationale: '避免触发特种工艺加价、破盘断路或阻抗/制版叠层不匹配。',
      verifyBy: ['PCB-JLCPCB-PROCESS-UPCHARGE', 'PCB-VIA-ANNULAR-RING-SMALL', 'PCB-STACKUP-LAYER-MISMATCH'],
      caveat: '具体工艺能力以所选板厂和板厚/铜厚实际报价选项为准。',
    },
  ];

  if (interfaces.includes('usb-c')) {
    guardrails.push({
      id: 'IF-USBC-CC-RD',
      domain: 'interface',
      priority: 'mandatory',
      title: 'USB Type-C 受电端独立 5.1kΩ CC 下拉',
      rule: '5V 受电端（Sink/UFP）必须在 CC1 与 CC2 各自独立接一颗 5.1kΩ 电阻至 GND，禁止两脚短接共用单颗电阻；若由 PD 控制器管理则接入控制器对应引脚。',
      rationale: 'USB Type-C 规范 §4.5.2 强制要求，否则 C-to-C 线缆无法触发上游供出 5V。',
      verifyBy: ['PROTO-USBC-CC-PULLDOWN'],
    });
  }
  if (interfaces.includes('usb')) {
    guardrails.push({
      id: 'IF-USB-VBUS-ESD',
      domain: 'interface',
      priority: 'mandatory',
      title: 'USB VBUS 浪涌容值上限与 D+/D- ESD 布局顺序',
      rule: 'USB 设备端 VBUS 原始对地总电容应 <= 10µF（避免插入瞬间拉垮主机电源）；D+/D- 差分对需同极性直连、长度匹配，ESD 保护器件应紧贴 USB 母座放置并位于「母座 → ESD → 主控」路径前方。',
      rationale: 'USB 2.0 规范 §7.2.4.1 与 IEC 61000-4-2 静电泄放路径要求。',
      verifyBy: ['PROTO-USB-DP-DM-ERROR', 'PROTO-USB-VBUS-CAP-EXCEEDED', 'PCB-USB-ESD-PLACEMENT', 'PCB-DIFF-PAIR-LENGTH-MISMATCH'],
      caveat: 'USB Host/Hub 下行供电口按规范需要 >= 120µF 储能电容，不受设备端 10µF 限制。',
    });
  }
  if (interfaces.includes('i2c')) {
    guardrails.push({
      id: 'IF-I2C-PULLUP',
      domain: 'interface',
      priority: policy.rules.i2cPullupPolicy === 'required' ? 'mandatory' : 'recommended',
      title: `I2C 开漏总线上拉策略（${policy.rules.i2cPullupPolicy}）`,
      rule:
        policy.rules.i2cPullupPolicy === 'required'
          ? `SDA/SCL 必须上拉至所有挂接器件均兼容的合法 I/O 电源轨（推荐 ${policy.autofix.i2cPullupValue}Ω）。`
          : '当前预设为子板模式（external-on-host），默认由主板提供 I2C 上拉，避免多子板并联过强上拉。',
      rationale: 'NXP UM10204 I2C 开漏驱动规范。',
      verifyBy: ['PROTO-I2C-MISSING-PULLUP'],
    });
  }
  if (interfaces.includes('can') || interfaces.includes('rs485')) {
    guardrails.push({
      id: 'IF-DIFF-BUS-TERM',
      domain: 'interface',
      priority: 'recommended',
      title: 'CAN / RS-485 终端匹配电阻',
      rule: '总线物理端点节点需在差分对（CANH/CANL 或 A/B）之间并联 120Ω 终端电阻（中继/支线节点可预留 DNP 焊盘）。',
      rationale: '抑制长线反射与振铃。',
      verifyBy: ['PROTO-CAN-RS485-TERMINATION'],
    });
  }
  if (interfaces.includes('power')) {
    guardrails.push({
      id: 'IF-POWER-PROTECTION-AND-LAYOUT',
      domain: 'interface',
      priority: 'mandatory',
      title: '电源入口保护顺序、功率回路与散热过孔',
      rule: '带保险丝/PTC 与 TVS 的外部电源入口应按「连接器 → 保险丝/PTC → TVS → 后级电路」顺序连接；开关电源 SW/PH/LX 节点远离敏感模拟/反馈线（>= 1mm，推荐 >= 2mm）；带 EP 散热焊盘的功率 IC 底部需布置散热过孔阵列。',
      rationale: '确保过压钳位时保险丝可可靠熔断，降低开关噪声耦合与温升。',
      verifyBy: ['ELEC-POWER-PROTECTION-ORDER', 'ELEC-DCDC-INDUCTOR-MISSING', 'PCB-SWITCHING-NOISE-PROXIMITY', 'PCB-THERMAL-VIA-INSUFFICIENT'],
      caveat: '具体开关回路布局与散热过孔孔径/塞孔方式以芯片原厂 Layout Guidelines 为准。',
    });
  }
  if (interfaces.includes('mcu')) {
    guardrails.push({
      id: 'IF-MCU-MIN-SYSTEM',
      domain: 'interface',
      priority: 'mandatory',
      title: 'MCU 最小系统退耦、晶振与启动/复位脚约束',
      rule: '电源去耦电容紧贴芯片电源焊盘（<= 10mm，推荐 3–5mm）；无源高频晶振两脚须配对地负载电容并紧靠时钟引脚；BOOT/EN/CHIP_PU 等模式脚严禁悬空。',
      rationale: '防止上电复位异常、时钟不起振及高频噪声引起跑飞。',
      verifyBy: ['ELEC-XTAL-LOAD-CAP-MISSING', 'PCB-DECOUPLING-LOOP-DISTANCE', 'PCB-SWITCHING-NOISE-PROXIMITY'],
      caveat: '内置负载电容的陶瓷谐振器或芯片内部集成负载电容时按器件规格书豁免。',
    });
  }

  return {
    schemaVersion: 'ohmwatch-design-brief-v1',
    generatedAt: new Date().toISOString(),
    preset,
    policySummary: {
      description: policy.description ?? BUILTIN_BOARD_PRESETS[preset].description ?? preset,
      capDeratingFactor: policy.rules.capDeratingFactor,
      i2cPullupPolicy: policy.rules.i2cPullupPolicy,
      i2cPullupValue: policy.autofix.i2cPullupValue,
      preferredPackage: policy.autofix.preferredPackage,
      smtExtendedCheck: policy.rules.smtExtendedCheck,
    },
    fabBaseline,
    interfaces,
    matchedChips,
    uncoveredChips,
    guardrails,
    verificationCommand: `node src/index.ts scan --project <your-board.eprj3_or_epro2> --preset ${preset}`,
    honestyNote: '本约束简报仅基于 OhmWatch 已核验芯片规格档案、板型策略与确定性规则编译；未收录芯片严禁凭记忆猜测参数，请先查阅原厂 PDF 并通过 datasheet validate 纳入确定性库。',
  };
}

export function renderDesignBriefMarkdown(brief: DesignBriefResult): string {
  const lines: string[] = [
    '# OhmWatch 设计前硬件约束简报（Pre-Design Guardrail Brief）',
    '',
    `- **板型预设**：\`${brief.preset}\`（${brief.policySummary.description}）`,
    `- **策略参数**：电容降额 \`${brief.policySummary.capDeratingFactor}x\` · I2C 上拉 \`${brief.policySummary.i2cPullupPolicy}\`（推荐 \`${brief.policySummary.i2cPullupValue}Ω\`）· 偏好封装 \`${brief.policySummary.preferredPackage}\` · SMT 降本提示 \`${brief.policySummary.smtExtendedCheck ? '开' : '关'}\``,
    `- **制程基线**：${brief.fabBaseline.layers} 层 / ${brief.fabBaseline.copperOz}oz · 常规线宽 \`>= ${brief.fabBaseline.standardMinTraceMil} mil\` · 过孔 \`${brief.fabBaseline.standardMinViaMm}\` · 单边焊环 \`>= ${brief.fabBaseline.minAnnularRingMm} mm\``,
    `- **已激活场景**：${brief.interfaces.length ? brief.interfaces.map((i) => `\`${i}\``).join('、') : '通用基础约束'}`,
    '',
    `> ${brief.honestyNote}`,
  ];

  if (brief.matchedChips.length > 0) {
    lines.push('', `## 一、已核验芯片原厂硬约束（${brief.matchedChips.length} 款）`);
    for (const chip of brief.matchedChips) {
      lines.push('', `### ${chip.query} → \`${chip.matchedProfileId}\`（\`${chip.trustLevel}\`）`);
      lines.push(`- **概述**：${chip.summary}`);
      if (chip.documentSource) lines.push(`- **规格书来源**：${chip.documentSource}`);
      for (const v of chip.voltageSummary) lines.push(`- **供电约束**：${v}`);
      if (chip.epConnection) {
        lines.push(`- **散热焊盘 (EP)**：必须连接至 \`${chip.epConnection}\`${chip.epSectionRef ? `（${chip.epSectionRef}）` : ''}`);
      }
      if (chip.linearRegulator) {
        const lr = chip.linearRegulator;
        const capTxt = lr.minInputCapUf !== undefined ? ` · 最小输入电容 >= ${lr.minInputCapUf}µF` : '';
        const dropTxt = lr.maxSafeDropV !== undefined ? ` · 压差安全复核阈值 ${lr.maxSafeDropV}V` : '';
        lines.push(`- **线性稳压器约束**：标称输出 ${lr.voutNominal}V · 最小压差 >= ${lr.minDropoutV}V${capTxt}${dropTxt}（${lr.sectionRef}）`);
        if (lr.stabilityNote) lines.push(`  - *稳定性提示*：${lr.stabilityNote}`);
      }
      if (chip.pinConstraints.length > 0) {
        lines.push('- **关键引脚规则**：');
        for (const pr of chip.pinConstraints) {
          lines.push(`  - \`${pr.ruleCode}\` (/${pr.pinPattern}/): ${pr.requirement} — *${pr.sectionRef}*`);
          if (pr.suggestion && pr.suggestion !== pr.requirement) lines.push(`    - 建议：${pr.suggestion}`);
        }
      }
    }
  }

  if (brief.uncoveredChips.length > 0) {
    lines.push(
      '',
      `## 二、未收录芯片警告（${brief.uncoveredChips.length} 款，禁止凭记忆假设参数）`,
      '',
      ...brief.uncoveredChips.map(
        (u) => `- \`${u}\`：尚未纳入已核验规格库。请先获取原厂 PDF 手册，画板后运行 \`node src/index.ts datasheet gaps --project <path>\` 与 \`datasheet validate --strict-quotes\` 纳入确定性检查。`,
      ),
    );
  }

  lines.push('', `## ${brief.uncoveredChips.length > 0 ? '三' : '二'}、系统级与工艺约束清单（共 ${brief.guardrails.length} 条）`);
  for (const g of brief.guardrails) {
    lines.push(
      '',
      `### [${g.priority === 'mandatory' ? '强制' : '建议'}] \`${g.id}\` — ${g.title}`,
      `- **约束要求**：${g.rule}`,
      `- **工程依据**：${g.rationale}`,
      `- **设计后自动验收规则**：${g.verifyBy.map((r) => `\`${r}\``).join('、')}`,
    );
    if (g.caveat) lines.push(`- **适用前提/例外**：${g.caveat}`);
  }

  lines.push(
    '',
    '## 完成后机器验收命令',
    '',
    '```bash',
    brief.verificationCommand,
    '```',
  );
  return lines.join('\n') + '\n';
}
