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

export interface ProjectComponent {
  designator: string;
  name: string;
  value?: string;
  packageName?: string;
  lcscId?: string;
  pins?: Array<{ number: string; name: string; net?: string }>;
}

export interface ProjectSnapshot {
  projectName: string;
  projectUuid?: string;
  components: ProjectComponent[];
  nets: Array<{ name: string; pins: string[] }>;
  schDrcPassed?: boolean;
  pcbDrcErrors?: unknown[];
}

/**
 * Deterministic engineering rule engine (Layer 1).
 * Catches high-confidence electrical / protocol / derating hazards before LLM semantic review.
 */
export function runDeterministicAudit(snapshot: ProjectSnapshot): AuditFinding[] {
  const findings: AuditFinding[] = [];

  // Rule 1: Type-C connector CC1/CC2 pull-down check
  const usbConnectors = snapshot.components.filter((c) =>
    /type[-_ ]?c|usbc/i.test(`${c.designator} ${c.name}`),
  );
  for (const usb of usbConnectors) {
    const ccPins = (usb.pins ?? []).filter((p) => /^cc[12]$/i.test(p.name));
    const unconnectedCc = ccPins.filter((p) => !p.net || p.net.trim() === '');
    if (ccPins.length > 0 && unconnectedCc.length > 0) {
      findings.push({
        ruleId: 'PROTO-USBC-CC-PULLDOWN',
        category: 'protocol',
        severity: 'high',
        title: 'Type-C CC 引脚未连接 5.1kΩ 下拉电阻',
        designators: [usb.designator],
        nets: unconnectedCc.map((p) => `${usb.designator}.${p.name}`),
        evidence: `检测到 Type-C 器件 ${usb.designator} (${usb.name}) 的 ${unconnectedCc.map((p) => p.name).join(', ')} 引脚悬空，使用 C-to-C 线缆时将无法触发 5V 供电。`,
        suggestion: '在 CC1 与 CC2 引脚各自独立串联一颗 5.1kΩ 电阻到 GND（禁止共用单颗电阻）。',
        autoFixable: true,
      });
    }
  }

  // Rule 2: Isolated / unannotated components check
  const unannotated = snapshot.components.filter((c) => /\?$/.test(c.designator));
  if (unannotated.length > 0) {
    findings.push({
      ruleId: 'SCH-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '存在未编号位号（含 "?"），影响 BOM 与 SMT 贴片坐标对应',
      designators: unannotated.map((c) => `${c.designator}(${c.name})`),
      nets: [],
      evidence: `共有 ${unannotated.length} 个器件尚未完成位号自动编号。`,
      suggestion: '执行原理图自动编号，确保每个器件具有唯一位号后再导出 BOM 与坐标文件。',
      autoFixable: true,
    });
  }

  // Rule 3: Capacitor voltage derating check (e.g., 6.3V cap on 5V rail -> < 50% derating margin)
  const highVoltageNets = new Set(
    snapshot.nets
      .filter((n) => /(^|_)(5v|vbus|vcc_5v|12v|24v)($|_)/i.test(n.name))
      .map((n) => n.name),
  );
  for (const comp of snapshot.components) {
    if (!/^c\d*|\?$/i.test(comp.designator) && !/cap|电容/i.test(comp.name)) continue;
    const voltMatch = `${comp.name} ${comp.value ?? ''}`.match(/(\d+(?:\.\d+)?)\s*v/i);
    if (!voltMatch) continue;
    const ratedV = Number(voltMatch[1]);
    const connectedNets = (comp.pins ?? [])
      .map((p) => p.net)
      .filter((n): n is string => Boolean(n && highVoltageNets.has(n)));
    if (connectedNets.length > 0 && ratedV <= 6.3) {
      findings.push({
        ruleId: 'DERATE-CAP-VOLTAGE',
        category: 'derating',
        severity: 'high',
        title: '电容耐压裕量不足（DC-Bias 衰减与击穿风险）',
        designators: [comp.designator],
        nets: connectedNets,
        evidence: `电容 ${comp.designator} 标称耐压 ${ratedV}V，接入网络 ${connectedNets.join(', ')}，未满足 >= 1.5x~2x 工程降额要求。`,
        suggestion: '建议更换为耐压 >= 10V 或 16V 的同封装/更大封装 X5R/X7R MLCC 电容。',
        autoFixable: false,
      });
    }
  }

  return findings;
}
