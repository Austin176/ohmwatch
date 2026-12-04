import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runCrossDatasheetChecks } from '../datasheet/specs.ts';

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
  datasheetUrl?: string;
  autoFixable: boolean;
}

const POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|gnd|vss|agnd|dgnd|pgnd|ep|pad)$/i;
const POSITIVE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd)$/i;

export function parseVoltageFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  // Exclude sense/enable/power-good logic signals from being treated as power rails
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  if (/^(?:\+)?(VBUS|5V0?|VCC_5V|VDD_5V|USB_5V|SYS_5V)$/.test(upper)) return 5.0;
  if (/^(?:\+)?(3V3|3\.3V|VCC_3V3|VDD_3V3|SYS_3V3)$/.test(upper)) return 3.3;
  if (/^(?:\+)?(1V8|1\.8V|VCC_1V8|VDD_1V8)$/.test(upper)) return 1.8;
  if (/^(?:\+)?(12V|VCC_12V|VIN_12V)$/.test(upper)) return 12.0;
  if (/^(?:\+)?(24V|VCC_24V|VIN_24V)$/.test(upper)) return 24.0;
  const m = upper.match(/^(?:VCC_|VDD_|VIN_|VBUS_|\+)?(\d+)(?:V(\d+)|\.(\d+)V|V)$/);
  if (!m) return null;
  if (m[2]) return Number(`${m[1]}.${m[2]}`);
  if (m[3]) return Number(`${m[1]}.${m[3]}`);
  return Number(m[1]);
}

export type SupplyVoltageSpec =
  | { kind: 'operatingRange'; min: number; max: number }
  | { kind: 'discreteRails'; rails: number[]; toleranceRatio: number }
  | { kind: 'maxOnly'; max: number }
  | { kind: 'unknown' };

export function parsePotentialFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  if (/^(GND|VSS|AGND|DGND|PGND|0V)$/.test(upper)) return 0;
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  // Negative rails e.g. -12V, -5V, VEE_-12V, N12V
  const negMatch = upper.match(/^(?:VEE_|VSS_)?-(\d+)(?:V(\d+)|\.(\d+)V|V)$/);
  if (negMatch) {
    const mag = negMatch[2]
      ? Number(`${negMatch[1]}.${negMatch[2]}`)
      : negMatch[3]
        ? Number(`${negMatch[1]}.${negMatch[3]}`)
        : Number(negMatch[1]);
    return -mag;
  }
  return parseVoltageFromNetName(netName);
}

export function parseSupplySpec(rangeStr?: string): SupplyVoltageSpec {
  if (!rangeStr || !rangeStr.trim()) return { kind: 'unknown' };
  const rangeMatch = rangeStr.match(/(\d+(?:\.\d+)?)\s*V?\s*[~\-–—to]+\s*(\d+(?:\.\d+)?)\s*V/i);
  if (rangeMatch) {
    const min = Number(rangeMatch[1]);
    const max = Number(rangeMatch[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return { kind: 'operatingRange', min, max };
    }
  }
  // Multi-rail discrete list e.g. "3.3V；5V" or "3.3V/5V" — never expand into a continuous envelope
  if (/[;；/,،]/.test(rangeStr)) {
    const nums = Array.from(rangeStr.matchAll(/(\d+(?:\.\d+)?)\s*V/gi))
      .map((m) => Number(m[1]))
      .filter((v) => Number.isFinite(v));
    if (nums.length >= 2) {
      return { kind: 'discreteRails', rails: Array.from(new Set(nums)).sort((a, b) => a - b), toleranceRatio: 0.1 };
    }
  }
  // Single voltage rating e.g. "15V" on LDOs — treat as upper bound only, do not infer min=0
  const singleMatch = rangeStr.trim().match(/^(\d+(?:\.\d+)?)\s*V$/i);
  if (singleMatch) {
    return { kind: 'maxOnly', max: Number(singleMatch[1]) };
  }
  return { kind: 'unknown' };
}

export function parseSupplyRange(rangeStr?: string): { min: number; max: number } | null {
  const spec = parseSupplySpec(rangeStr);
  if (spec.kind === 'operatingRange') return { min: spec.min, max: spec.max };
  if (spec.kind === 'maxOnly') return { min: 0, max: spec.max };
  return null;
}

function extractCapacitorRatedVoltage(c: ProjectComponent): number | null {
  if (c.ratedVoltage) {
    const m = c.ratedVoltage.match(/(\d+(?:\.\d+)?)\s*V/i);
    if (m) return Number(m[1]);
  }
  const text = `${c.value ?? ''} ${c.displayName} ${c.description ?? ''}`;
  const m = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*V(?:DC|AC)?(?=$|[\s,;:/)])/i);
  return m ? Number(m[1]) : null;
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
  return (
    /^u(\d+|\?)$/i.test(c.designator) ||
    (c.pins.length >= 5 && !/type[-_ ]?c|usb|conn|header|sw/i.test(`${c.designator} ${c.partNumber}`))
  );
}

function formatCompLabel(c: ProjectComponent): string {
  return /\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator;
}

/**
 * Layer 1 deterministic engineering rule engine (10 core rule families).
 * Uses Unique ID indexing to prevent unannotated designator collisions.
 */
export function runDeterministicAudit(snapshot: ProjectSnapshot): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const compByUid = new Map<string, ProjectComponent>();
  const netToComponents = new Map<string, ProjectComponent[]>();

  snapshot.components.forEach((c, idx) => {
    const uid = c.uniqueId || `idx_${idx}`;
    compByUid.set(uid, c);
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netToComponents.has(p.net)) netToComponents.set(p.net, []);
      const list = netToComponents.get(p.net)!;
      if (!list.includes(c)) list.push(c);
    }
  });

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
        designators: [formatCompLabel(c)],
        nets: unconnectedCc.map((p) => `${formatCompLabel(c)}.${p.name}`),
        evidence: `检测到 Type-C 器件 ${formatCompLabel(c)} 的 ${unconnectedCc.map((p) => p.name).join(', ')} 引脚悬空，使用 C-to-C 线缆时将无法触发 5V 供电。`,
        suggestion: '在 CC1 与 CC2 引脚各自独立串联一颗 5.1kΩ 电阻到 GND（禁止共用单颗电阻）。',
        autoFixable: true,
      });
    }
  }

  // Rule 2: ELEC-POWER-VOLTAGE-RANGE (explicit operatingRange / discreteRails / maxOnly semantics)
  for (const c of snapshot.components) {
    const spec = parseSupplySpec(c.supplyVoltage);
    if (spec.kind === 'unknown') continue;
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const netV = parseVoltageFromNetName(p.net);
      if (netV === null) continue;
      const label = formatCompLabel(c);

      if (spec.kind === 'operatingRange') {
        if (netV > spec.max) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'critical',
            title: '器件供电电压超过规格书上限（过压烧毁风险）',
            designators: [label],
            nets: [p.net],
            evidence: `器件 ${label} 标称供电范围为 ${c.supplyVoltage}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，超过最大额定电压 ${spec.max}V。`,
            suggestion: `请改接至 ${spec.min}V~${spec.max}V 范围内的电源轨，或在前端增加降压 LDO/DC-DC。`,
            autoFixable: false,
          });
        } else if (netV < spec.min) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'high',
            title: '器件供电电压低于规格书下限（欠压无法工作风险）',
            designators: [label],
            nets: [p.net],
            evidence: `器件 ${label} 标称供电范围为 ${c.supplyVoltage}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，低于最小工作电压 ${spec.min}V。`,
            suggestion: `请将供电改至 >= ${spec.min}V 的电源轨，或更换低压版本型号。`,
            autoFixable: false,
          });
        }
      } else if (spec.kind === 'discreteRails') {
        const matchesRail = spec.rails.some((r) => Math.abs(netV - r) <= r * spec.toleranceRatio);
        if (!matchesRail) {
          const maxRail = Math.max(...spec.rails);
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: netV > maxRail * (1 + spec.toleranceRatio) ? 'critical' : 'high',
            title: '器件供电电压不在离散允许档位内',
            designators: [label],
            nets: [p.net],
            evidence: `器件 ${label} 仅支持离散供电档位 ${spec.rails.map((r) => `${r}V`).join(' / ')}（±${Math.round(spec.toleranceRatio * 100)}%），但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请改接至规格书允许的离散电源档位（${spec.rails.map((r) => `${r}V`).join(' 或 ')}）。`,
            autoFixable: false,
          });
        }
      } else if (spec.kind === 'maxOnly') {
        if (netV > spec.max) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'critical',
            title: '器件供电电压超过最大额定上限（过压烧毁风险）',
            designators: [label],
            nets: [p.net],
            evidence: `器件 ${label} 标称最大电压为 ${spec.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请将输入电压降至 <= ${spec.max}V（并核对规格书最小工作电压要求）。`,
            autoFixable: false,
          });
        }
      }
    }
  }

  // Rule 3: ELEC-CROSS-VOLTAGE-DOMAIN (indexed by uniqueId to avoid U? collisions)
  const compDomainByUid = new Map<string, { comp: ProjectComponent; v: number }>();
  snapshot.components.forEach((c, idx) => {
    if (!isIcOrActive(c)) return;
    const uid = c.uniqueId || `idx_${idx}`;
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v !== null) {
        compDomainByUid.set(uid, { comp: c, v });
        break;
      }
    }
  });

  for (const net of snapshot.nets) {
    if (parseVoltageFromNetName(net.name) !== null || /^(gnd|vss|agnd|dgnd|pgnd)$/i.test(net.name)) continue;
    const seenUids = new Set<string>();
    const connectedDomains: Array<{ comp: ProjectComponent; v: number }> = [];
    for (const pinRef of net.pins) {
      const uid = pinRef.uniqueId;
      if (!uid || seenUids.has(uid)) continue;
      const domain = compDomainByUid.get(uid);
      if (domain) {
        seenUids.add(uid);
        connectedDomains.push(domain);
      }
    }
    if (connectedDomains.length < 2) continue;
    const minV = Math.min(...connectedDomains.map((x) => x.v));
    const maxV = Math.max(...connectedDomains.map((x) => x.v));
    if (maxV - minV >= 1.2) {
      findings.push({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        category: 'electrical',
        severity: 'critical',
        title: '不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）',
        designators: connectedDomains.map((x) => formatCompLabel(x.comp)),
        nets: [net.name],
        evidence: `信号网络 ${net.name} 同时直连了 ${connectedDomains.map((x) => `${formatCompLabel(x.comp)}(${x.v}V)`).join(' 与 ')}，电压域差异达 ${(maxV - minV).toFixed(1)}V。`,
        suggestion: '请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。',
        autoFixable: false,
      });
    }
  }

  // Rule 4: DERATE-CAP-VOLTAGE (uses differential voltage across capacitor terminals when both potentials are known)
  for (const c of snapshot.components) {
    if (!isCapacitor(c)) continue;
    const ratedV = extractCapacitorRatedVoltage(c);
    if (ratedV === null) continue;

    const pinPotentials: Array<{ net: string; v: number }> = [];
    for (const p of c.pins) {
      if (!p.net) continue;
      const pot = parsePotentialFromNetName(p.net);
      if (pot !== null) pinPotentials.push({ net: p.net, v: pot });
    }
    if (pinPotentials.length === 0) continue;

    let appliedV = 0;
    let citedNets: string[] = [];
    if (pinPotentials.length >= 2) {
      let bestA = pinPotentials[0];
      let bestB = pinPotentials[1];
      let maxDiff = 0;
      for (let i = 0; i < pinPotentials.length; i++) {
        for (let j = i + 1; j < pinPotentials.length; j++) {
          const diff = Math.abs(pinPotentials[i].v - pinPotentials[j].v);
          if (diff >= maxDiff) {
            maxDiff = diff;
            bestA = pinPotentials[i];
            bestB = pinPotentials[j];
          }
        }
      }
      appliedV = Number(maxDiff.toFixed(2));
      citedNets = Array.from(new Set([bestA.net, bestB.net]));
    } else {
      appliedV = Math.abs(pinPotentials[0].v);
      citedNets = [pinPotentials[0].net];
    }

    if (appliedV > 0 && ratedV < appliedV * 1.5) {
      const label = formatCompLabel(c);
      findings.push({
        ruleId: 'DERATE-CAP-VOLTAGE',
        category: 'derating',
        severity: ratedV <= appliedV ? 'critical' : 'high',
        title: '电容耐压裕量不足（DC-Bias 容值衰减或击穿风险）',
        designators: [label],
        nets: citedNets,
        evidence: `电容 ${label} 标称耐压 ${ratedV}V，两端承受电势差 ${appliedV}V（${citedNets.join(' ↔ ')}），低于 1.5x 工程降额要求（需 >= ${(appliedV * 1.5).toFixed(1)}V）。`,
        suggestion: `建议更换为耐压 >= ${Math.ceil(appliedV * 2)}V 的 X5R/X7R MLCC 电容。`,
        autoFixable: false,
      });
    }
  }

  // Rule 5: ELEC-LED-CURRENT-LIMIT
  for (const c of snapshot.components) {
    if (!isLed(c)) continue;
    const connectedNets = c.pins.map((p) => p.net).filter(Boolean);
    const hasPower = connectedNets.some((n) => parseVoltageFromNetName(n) !== null);
    const hasGnd = connectedNets.some((n) => /^(gnd|vss|pgnd|agnd)$/i.test(n));
    if (hasPower && hasGnd) {
      const label = formatCompLabel(c);
      findings.push({
        ruleId: 'ELEC-LED-CURRENT-LIMIT',
        category: 'electrical',
        severity: 'high',
        title: 'LED 两端直连电源与地（缺少限流电阻）',
        designators: [label],
        nets: connectedNets,
        evidence: `检测到 LED ${label} 引脚直接接入了 ${connectedNets.join(' 与 ')}，回路中未串联限流电阻。`,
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
      const label = formatCompLabel(c);
      findings.push({
        ruleId: 'ELEC-IC-UNCONNECTED-POWER',
        category: 'electrical',
        severity: 'critical',
        title: '芯片供电或接地引脚悬空未连接',
        designators: [label],
        nets: floatingPowerPins.map((p) => `${label}.${p.name}(#${p.number})`),
        evidence: `器件 ${label} 的关键电源/地引脚 ${floatingPowerPins.map((p) => `${p.name}(#${p.number})`).join(', ')} 尚未接入任何网络。`,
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
      designators: isolated.map((c) => formatCompLabel(c)),
      nets: [],
      evidence: `共有 ${isolated.length} 个器件的所有引脚均未连接任何导线或网络标签，疑似漏连或冗余放置。`,
      suggestion: '核实这些器件是否遗漏连线，或将其从原理图中移除。',
      autoFixable: false,
    });
  }

  // Rule 9: DFM-UNANNOTATED-DESIGNATOR
  const unannotatedLabels = [
    ...snapshot.components.filter((c) => /\?$/.test(c.designator)).map((c) => formatCompLabel(c)),
    ...(snapshot.unannotatedFromSource ?? []),
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);
  const hasAutoRefDesWarn = snapshot.schDrcItems.some((i) => i.rule === 'AUTOREFDES');
  if (unannotatedLabels.length > 0 || hasAutoRefDesWarn) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '存在未编号位号（含 "?" 或空位号），影响 BOM 与 SMT 贴片坐标对应',
      designators: unannotatedLabels,
      nets: [],
      evidence: `共有 ${unannotatedLabels.length || '若干'} 个器件尚未完成位号自动编号。`,
      suggestion: '执行原理图自动编号，确保每个器件具有唯一位号后再导出 BOM 与坐标文件。',
      autoFixable: true,
    });
  }

  // Rule 10: DFM-JLCPCB-SMT-EXTENDED + Hard SCH/PCB DRC violations
  const extendedParts = snapshot.components.filter(
    (c) => /extended/i.test(c.partClass ?? '') && (isResistor(c) || isCapacitor(c)),
  );
  if (extendedParts.length > 0) {
    findings.push({
      ruleId: 'DFM-JLCPCB-SMT-EXTENDED',
      category: 'dfm',
      severity: 'low',
      title: '被动阻容器件使用了立创 SMT 扩展库（可替换基础库降本）',
      designators: extendedParts.map((c) => `${formatCompLabel(c)}(${c.lcscId || c.partNumber})`),
      nets: [],
      evidence: `检测到 ${extendedParts.length} 颗常规阻容属于 JLCPCB Extended Part，SMT 贴片将产生额外换料费（每款约 ¥15~20）。`,
      suggestion: '建议替换为同参数同封装的立创基础库（Basic Part）料号以显著降低打样贴片成本。',
      autoFixable: false,
    });
  }

  const hardSchErrors = snapshot.schDrcItems.filter((i) => i.type === 'fatalError' || i.type === 'error');
  if (hardSchErrors.length > 0) {
    findings.push({
      ruleId: 'ELEC-SCH-DRC-ERROR',
      category: 'electrical',
      severity: 'critical',
      title: `原理图 DRC 检测到 ${hardSchErrors.length} 项电气错误`,
      designators: [],
      nets: hardSchErrors.map((e) => e.net).filter((n): n is string => Boolean(n)),
      evidence: hardSchErrors
        .slice(0, 5)
        .map((e) => `${e.rule}${e.net ? `(${e.net})` : ''}`)
        .join(', '),
      suggestion: '请修复原理图引脚冲突（如 OUT-OUT 输出短路）或非法位号错误。',
      autoFixable: false,
    });
  }

  if (snapshot.pcbDrcItems.length > 0) {
    findings.push({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: `PCB DRC 检测到 ${snapshot.pcbDrcItems.length} 项物理/工艺违规`,
      designators: snapshot.pcbDrcItems
        .map((i) => (i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || i.obj1 || 'PCB'))
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .slice(0, 6),
      nets: [],
      evidence: snapshot.pcbDrcItems
        .slice(0, 5)
        .map((i) => {
          const pair = i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || '';
          const pos = i.position ? `@(${i.position.x},${i.position.y})mil` : '';
          return `${i.errorType}[${i.ruleName}] ${pair}${pos}`.trim();
        })
        .join(' | '),
      suggestion: '请逐项核查 PCB 安全间距、线宽、过孔孔环及板边距离是否满足嘉立创制板工艺红线。',
      autoFixable: snapshot.pcbDrcItems.some((i) => /safe spacing/i.test(i.errorType)),
    });
  }

  // Layer 1.5: Cross-datasheet pin & thermal specification checks
  findings.push(...runCrossDatasheetChecks(snapshot));

  return findings;
}
