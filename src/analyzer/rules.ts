import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface AuditFinding {
  ruleId: string;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm';
  severity: Severity;
  title: string;
  designators: string[];
  nets: string[];
  evidence: string;
  suggestion: string;
  autoFixable: boolean;
}

const POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|gnd|vss|agnd|dgnd|pgnd|ep|pad)$/i;
const POSITIVE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd)$/i;

function parseVoltageFromNetName(netName: string): number | null {
  const upper = netName.toUpperCase();
  if (/(^|_)(VBUS|5V0?|VCC_5V|VDD_5V|USB_5V)($|_)/.test(upper)) return 5.0;
  if (/(^|_)(3V3|3\.3V|VCC_3V3|VDD_3V3)($|_)/.test(upper)) return 3.3;
  if (/(^|_)(1V8|1\.8V|VCC_1V8|VDD_1V8)($|_)/.test(upper)) return 1.8;
  if (/(^|_)(12V|VCC_12V|VIN_12V)($|_)/.test(upper)) return 12.0;
  if (/(^|_)(24V|VCC_24V|VIN_24V)($|_)/.test(upper)) return 24.0;
  const m = upper.match(/(?:^|_)(\d+)(?:V(\d+)|\.(\d+)V|V)(?:$|_)/);
  if (!m) return null;
  if (m[2]) return Number(`${m[1]}.${m[2]}`);
  if (m[3]) return Number(`${m[1]}.${m[3]}`);
  return Number(m[1]);
}

function parseSupplyRange(rangeStr?: string): { min: number; max: number } | null {
  if (!rangeStr) return null;
  const m = rangeStr.match(/(\d+(?:\.\d+)?)\s*V?\s*[~\-–—to]+\s*(\d+(?:\.\d+)?)\s*V/i);
  if (!m) return null;
  return { min: Number(m[1]), max: Number(m[2]) };
}

function isCapacitor(c: ProjectComponent): boolean {
  return /^c(\d+|\?)$/i.test(c.designator) || /cap|mlcc|电容/i.test(`${c.partNumber} ${c.displayName}`);
}

function isResistor(c: ProjectComponent): boolean {
  return /^r(\d+|\?)$/i.test(c.designator) || /res|电阻/i.test(`${c.partNumber} ${c.displayName}`);
}

function isLed(c: ProjectComponent): boolean {
  return /^led(\d+|\?)$/i.test(c.designator) || /\bled\b|发光二极管/i.test(`${c.partNumber} ${c.displayName}`);
}

function isIcOrActive(c: ProjectComponent): boolean {
  return /^u(\d+|\?)$/i.test(c.designator) || (c.pins.length >= 5 && !/type[-_ ]?c|usb|conn|header|sw/i.test(`${c.designator} ${c.partNumber}`));
}

/**
 * Layer 1 deterministic engineering rule engine (10 core rules).
 * Zero-hallucination checks covering electrical safety, protocol compliance, derating, and JLCPCB DFM.
 */
export function runDeterministicAudit(snapshot: ProjectSnapshot): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const netToComponents = new Map<string, ProjectComponent[]>();

  for (const c of snapshot.components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netToComponents.has(p.net)) netToComponents.set(p.net, []);
      netToComponents.get(p.net)!.push(c);
    }
  }

  // Rule 1: PROTO-USBC-CC-PULLDOWN
  for (const c of snapshot.components) {
    if (!/type[-_ ]?c|usbc/i.test(`${c.designator} ${c.partNumber}`)) continue;
    const ccPins = c.pins.filter((p) => /^cc[12]$/i.test(p.name));
    const unconnectedCc = ccPins.filter((p) => !p.net);
    if (ccPins.length > 0 && unconnectedCc.length > 0) {
      findings.push({
        ruleId: 'PROTO-USBC-CC-PULLDOWN',
        category: 'protocol',
        severity: 'high',
        title: 'Type-C CC 引脚未连接 5.1kΩ 下拉电阻',
        designators: [c.designator],
        nets: unconnectedCc.map((p) => `${c.designator}.${p.name}`),
        evidence: `检测到 Type-C 器件 ${c.designator} (${c.partNumber}) 的 ${unconnectedCc.map((p) => p.name).join(', ')} 引脚悬空，使用 C-to-C 线缆时将无法触发 5V 供电。`,
        suggestion: '在 CC1 与 CC2 引脚各自独立串联一颗 5.1kΩ 电阻到 GND（禁止共用单颗电阻）。',
        autoFixable: true,
      });
    }
  }

  // Rule 2: ELEC-POWER-VOLTAGE-RANGE
  for (const c of snapshot.components) {
    const range = parseSupplyRange(c.supplyVoltage);
    if (!range) continue;
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const netV = parseVoltageFromNetName(p.net);
      if (netV === null) continue;
      if (netV > range.max) {
        findings.push({
          ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
          category: 'electrical',
          severity: 'critical',
          title: '器件供电电压超过规格书上限（过压烧毁风险）',
          designators: [c.designator],
          nets: [p.net],
          evidence: `器件 ${c.designator} (${c.partNumber}) 标称供电范围为 ${c.supplyVoltage}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，超过最大额定电压 ${range.max}V。`,
          suggestion: `请改接至 ${range.min}V~${range.max}V 范围内的电源轨，或在前端增加降压 LDO/DC-DC。`,
          autoFixable: false,
        });
      } else if (netV < range.min) {
        findings.push({
          ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
          category: 'electrical',
          severity: 'high',
          title: '器件供电电压低于规格书下限（欠压无法工作风险）',
          designators: [c.designator],
          nets: [p.net],
          evidence: `器件 ${c.designator} (${c.partNumber}) 标称供电范围为 ${c.supplyVoltage}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，低于最小工作电压 ${range.min}V。`,
          suggestion: `请将供电改至 >= ${range.min}V 的电源轨，或更换低压版本型号。`,
          autoFixable: false,
        });
      }
    }
  }

  // Rule 3: ELEC-CROSS-VOLTAGE-DOMAIN
  const compDomainV = new Map<string, number>();
  for (const c of snapshot.components) {
    if (!isIcOrActive(c)) continue;
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v !== null) {
        compDomainV.set(c.designator, v);
        break;
      }
    }
  }
  for (const net of snapshot.nets) {
    if (parseVoltageFromNetName(net.name) !== null || /^gnd|vss/i.test(net.name)) continue;
    const connectedIcs = net.pins
      .map((p) => p.designator)
      .filter((d, idx, arr) => arr.indexOf(d) === idx && compDomainV.has(d));
    if (connectedIcs.length < 2) continue;
    const voltages = connectedIcs.map((d) => ({ d, v: compDomainV.get(d)! }));
    const minV = Math.min(...voltages.map((x) => x.v));
    const maxV = Math.max(...voltages.map((x) => x.v));
    if (maxV - minV >= 1.2) {
      findings.push({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        category: 'electrical',
        severity: 'critical',
        title: '不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）',
        designators: connectedIcs,
        nets: [net.name],
        evidence: `信号网络 ${net.name} 同时直连了 ${voltages.map((x) => `${x.d}(${x.v}V)`).join(' 与 ')}，电压域差异达 ${(maxV - minV).toFixed(1)}V。`,
        suggestion: '请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。',
        autoFixable: false,
      });
    }
  }

  // Rule 4: DERATE-CAP-VOLTAGE
  for (const c of snapshot.components) {
    if (!isCapacitor(c)) continue;
    const voltMatch = `${c.ratedVoltage ?? ''} ${c.partNumber} ${c.value ?? ''} ${c.description ?? ''}`.match(/(\d+(?:\.\d+)?)\s*V/i);
    if (!voltMatch) continue;
    const ratedV = Number(voltMatch[1]);
    for (const p of c.pins) {
      if (!p.net) continue;
      const netV = parseVoltageFromNetName(p.net);
      if (netV === null) continue;
      if (ratedV < netV * 1.5) {
        findings.push({
          ruleId: 'DERATE-CAP-VOLTAGE',
          category: 'derating',
          severity: ratedV <= netV ? 'critical' : 'high',
          title: '电容耐压裕量不足（DC-Bias 容值衰减或击穿风险）',
          designators: [c.designator],
          nets: [p.net],
          evidence: `电容 ${c.designator} (${c.partNumber}) 标称耐压 ${ratedV}V，接入 ${netV}V 网络 ${p.net}，低于 1.5x 工程降额要求（需 >= ${(netV * 1.5).toFixed(1)}V）。`,
          suggestion: `建议更换为耐压 >= ${Math.ceil(netV * 2)}V 的 X5R/X7R MLCC 电容。`,
          autoFixable: false,
        });
        break;
      }
    }
  }

  // Rule 5: ELEC-LED-CURRENT-LIMIT
  for (const c of snapshot.components) {
    if (!isLed(c)) continue;
    const connectedNets = c.pins.map((p) => p.net).filter(Boolean);
    const hasPower = connectedNets.some((n) => parseVoltageFromNetName(n) !== null);
    const hasGnd = connectedNets.some((n) => /^(gnd|vss|pgnd|agnd)$/i.test(n));
    if (hasPower && hasGnd) {
      findings.push({
        ruleId: 'ELEC-LED-CURRENT-LIMIT',
        category: 'electrical',
        severity: 'high',
        title: 'LED 两端疑似直连电源与地（缺少限流电阻）',
        designators: [c.designator],
        nets: connectedNets,
        evidence: `检测到 LED ${c.designator} (${c.partNumber}) 引脚直接接入了 ${connectedNets.join(' 与 ')}，回路中未串联限流电阻。`,
        suggestion: '请在 LED 支路串联合适阻值的限流电阻（如 5V 供电常见 330Ω~1kΩ，3.3V 常见 220Ω~470Ω）。',
        autoFixable: true,
      });
    }
  }

  // Rule 6: PROTO-I2C-MISSING-PULLUP
  for (const net of snapshot.nets) {
    if (!/(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(net.name)) continue;
    const compsOnNet = netToComponents.get(net.name) ?? [];
    const hasPullUp = compsOnNet.some((c) => {
      if (!isResistor(c)) return false;
      return c.pins.some((p) => p.net && p.net !== net.name && parseVoltageFromNetName(p.net) !== null);
    });
    if (!hasPullUp) {
      findings.push({
        ruleId: 'PROTO-I2C-MISSING-PULLUP',
        category: 'protocol',
        severity: 'medium',
        title: 'I2C 总线网络未检测到上拉电阻',
        designators: net.pins.map((p) => p.designator),
        nets: [net.name],
        evidence: `检测到 I2C 信号网络 ${net.name}，但未发现连接到正电源轨的上拉电阻（开漏总线无上拉将无法拉高通信）。`,
        suggestion: '在 SDA / SCL 网络分别增加 2.2kΩ~4.7kΩ 上拉电阻至对应 I/O 电压轨。',
        autoFixable: true,
      });
    }
  }

  // Rule 7: ELEC-IC-UNCONNECTED-POWER
  for (const c of snapshot.components) {
    if (!isIcOrActive(c)) continue;
    const floatingPowerPins = c.pins.filter((p) => POWER_PIN_RE.test(p.name) && !p.net);
    if (floatingPowerPins.length > 0) {
      findings.push({
        ruleId: 'ELEC-IC-UNCONNECTED-POWER',
        category: 'electrical',
        severity: 'critical',
        title: '芯片供电或接地引脚悬空未连接',
        designators: [c.designator],
        nets: floatingPowerPins.map((p) => `${c.designator}.${p.name}(#${p.number})`),
        evidence: `器件 ${c.designator} (${c.partNumber}) 的关键电源/地引脚 ${floatingPowerPins.map((p) => `${p.name}(#${p.number})`).join(', ')} 尚未接入任何网络。`,
        suggestion: '请将所有 VCC/VDD 与 GND 引脚正确连接至对应电源/地网络并就近放置 100nF 去耦电容。',
        autoFixable: false,
      });
    }
  }

  // Rule 8: ELEC-ISOLATED-COMPONENT
  const isolated = snapshot.components.filter((c) => c.pins.length > 0 && c.pins.every((p) => !p.net));
  if (isolated.length > 0) {
    findings.push({
      ruleId: 'ELEC-ISOLATED-COMPONENT',
      category: 'electrical',
      severity: 'high',
      title: '存在完全孤立器件（所有引脚均未连线）',
      designators: isolated.map((c) => `${c.designator}(${c.partNumber})`),
      nets: [],
      evidence: `共有 ${isolated.length} 个器件的所有引脚均未连接任何导线或网络标签，疑似漏连或冗余放置。`,
      suggestion: '核实这些器件是否遗漏连线，或将其从原理图中移除。',
      autoFixable: false,
    });
  }

  // Rule 9: DFM-UNANNOTATED-DESIGNATOR
  const unannotated = snapshot.components.filter((c) => /\?$/.test(c.designator));
  if (unannotated.length > 0) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '存在未编号位号（含 "?"），影响 BOM 与 SMT 贴片坐标对应',
      designators: unannotated.map((c) => `${c.designator}(${c.partNumber})`),
      nets: [],
      evidence: `共有 ${unannotated.length} 个器件尚未完成位号自动编号。`,
      suggestion: '执行原理图自动编号，确保每个器件具有唯一位号后再导出 BOM 与坐标文件。',
      autoFixable: true,
    });
  }

  // Rule 10: DFM-JLCPCB-SMT-EXTENDED & DFM-PCB-DRC-VIOLATION
  const extendedParts = snapshot.components.filter(
    (c) => /extended/i.test(c.partClass ?? '') && (isResistor(c) || isCapacitor(c)),
  );
  if (extendedParts.length > 0) {
    findings.push({
      ruleId: 'DFM-JLCPCB-SMT-EXTENDED',
      category: 'dfm',
      severity: 'low',
      title: '被动阻容器件使用了立创 SMT 扩展库（可替换基础库降本）',
      designators: extendedParts.map((c) => `${c.designator}(${c.lcscId || c.partNumber})`),
      nets: [],
      evidence: `检测到 ${extendedParts.length} 颗常规阻容属于 JLCPCB Extended Part，SMT 贴片将产生额外换料费（每款约 ¥15~20）。`,
      suggestion: '建议替换为同参数同封装的立创基础库（Basic Part）料号以显著降低打样贴片成本。',
      autoFixable: false,
    });
  }

  if (snapshot.pcbDrcItems.length > 0) {
    findings.push({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: `PCB DRC 检测到 ${snapshot.pcbDrcItems.length} 项物理/工艺违规`,
      designators: [],
      nets: [],
      evidence: snapshot.pcbDrcItems
        .slice(0, 5)
        .map((i) => `${i.ruleName}: ${i.message}`)
        .join(' | '),
      suggestion: '请逐项核查 PCB 安全间距、线宽、过孔孔环及板边距离是否满足嘉立创制板工艺红线。',
      autoFixable: false,
    });
  }

  return findings;
}
