export interface FixPlanOperation {
  id?: string;
  kind: string;
  findingId?: string;
  componentId?: string;
  designator?: string;
  expectedBefore?: string;
  after?: string;
  pinNumber?: string;
  pinName?: string;
  targetNet?: string;
  existingNet?: string;
  fallbackNetName?: string;
  targetRailNet?: string;
  pullupRailNet?: string;
  newDesignator?: string;
  passiveRole?: string;
  part?: {
    value?: string;
    package?: string;
    lcscId?: string;
    ratedVoltage?: string;
    partNumber?: string;
  };
  rationale?: string;
  // Backward-compatibility fields if older cached plans exist
  targetDesignator?: string;
  netName?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface FixPlanVerifyResult {
  status?: 'PASS' | 'FAIL' | 'INCOMPLETE';
  passed?: boolean;
  sourceUnchanged?: boolean;
  resolved?: string[];
  improvements?: string[];
  newFindings?: string[];
  regressions?: string[];
  limitations?: string[];
  pcbSyncRequired?: boolean;
  pcbSyncNote?: string;
  beforeFindingCount?: number;
  afterFindingCount?: number;
}

export const OP_KIND_LABELS: Record<string, { zh: string; en: string }> = {
  assign_designator: { zh: '补齐未编号位号', en: 'Assign Unannotated Designator' },
  ground_exposed_pad: { zh: '散热焊盘接地 (EP→GND)', en: 'Ground Exposed Pad (EP→GND)' },
  attach_pin_passive: { zh: '补齐引脚退耦/上拉/下拉阻容', en: 'Attach Pin Decoupling / Pull Resistor' },
  add_i2c_pullup: { zh: '补齐 I2C 总线上拉电阻', en: 'Add I2C Bus Pull-Up Resistor' },
};

export interface DescribedFixOperation {
  kindLabelZh: string;
  kindLabelEn: string;
  targetBadge?: string;
  netBadge?: string;
  summary: string;
}

export function describeFixOperation(op: FixPlanOperation, locale: 'zh' | 'en' = 'zh'): DescribedFixOperation {
  const meta = OP_KIND_LABELS[op.kind];
  const kindLabelZh = meta?.zh ?? op.kind;
  const kindLabelEn = meta?.en ?? op.kind;
  const targetBadge = op.designator || op.targetDesignator || op.componentId || op.targetNet;
  const netBadge = op.targetNet || op.targetRailNet || op.pullupRailNet || op.existingNet || op.netName;

  if (op.summary && op.summary.trim()) {
    return { kindLabelZh, kindLabelEn, targetBadge, netBadge, summary: op.summary.trim() };
  }

  switch (op.kind) {
    case 'assign_designator':
      return {
        kindLabelZh,
        kindLabelEn,
        targetBadge: op.after || op.componentId,
        netBadge: undefined,
        summary: (locale === 'en' ? `Assign ${op.componentId ?? "?"} the designator "${op.after ?? "?"}" (previously "${op.expectedBefore ?? "?"}").` : `将未编号器件 ${op.componentId ?? '?'} 从 "${op.expectedBefore ?? '?'}" 规范编号为 "${op.after ?? '?'}"`),
      };
    case 'ground_exposed_pad':
      return {
        kindLabelZh,
        kindLabelEn,
        targetBadge: op.designator || op.componentId,
        netBadge: op.targetNet || 'GND',
        summary: (locale === 'en' ? `Connect ${op.designator ?? op.componentId ?? 'IC'}.${op.pinName || 'EP'} (#${op.pinNumber ?? '?'}) to ${op.targetNet || 'GND'} along the pin direction.` : `将 ${op.designator ?? op.componentId ?? 'IC'}.${op.pinName || 'EP'}(#${op.pinNumber ?? '?'}) 顺引脚方向外挂接地至 ${op.targetNet || 'GND'}`),
      };
    case 'attach_pin_passive': {
      const partText = op.part
        ? `${op.part.value ?? ''} (${[op.part.package, op.part.lcscId, op.part.ratedVoltage ? `${locale === 'en' ? 'Rated' : '耐压'} ${op.part.ratedVoltage}` : ''].filter(Boolean).join(' / ')})`
        : '';
      const base = (locale === 'en' ? `Add ${op.newDesignator ?? 'passive'} ${partText} at ${op.designator ?? op.componentId ?? 'IC'}.${op.pinName || 'PIN'} (#${op.pinNumber ?? '?'})` : `在 ${op.designator ?? op.componentId ?? 'IC'}.${op.pinName || 'PIN'}(#${op.pinNumber ?? '?'}) 新增 ${op.newDesignator ?? '阻容'} ${partText}`).trim();
      const tail = op.targetRailNet ? (locale === 'en' ? ` to ${op.targetRailNet}` : ` 接至 ${op.targetRailNet}`) : '';
      return {
        kindLabelZh,
        kindLabelEn,
        targetBadge: op.designator || op.componentId,
        netBadge: op.existingNet || op.targetRailNet || op.fallbackNetName,
        summary: `${base}${tail}${op.rationale ? ` — ${op.rationale}` : ''}`,
      };
    }
    case 'add_i2c_pullup': {
      const partText = op.part
        ? `${op.part.value ?? ''} (${[op.part.package, op.part.lcscId].filter(Boolean).join(' / ')})`
        : '';
      return {
        kindLabelZh,
        kindLabelEn,
        targetBadge: op.newDesignator || op.targetNet,
        netBadge: op.pullupRailNet || op.targetNet,
        summary: (locale === 'en' ? `Add pull-up ${op.newDesignator ?? 'R?'} ${partText} on I2C bus ${op.targetNet ?? ''} to ${op.pullupRailNet ?? ''}${op.rationale ? ` — ${op.rationale}` : ''}` : `在 I2C 总线 ${op.targetNet ?? ''} 新增上拉电阻 ${op.newDesignator ?? 'R?'} ${partText} 上拉至 ${op.pullupRailNet ?? ''}${op.rationale ? ` — ${op.rationale}` : ''}`).trim(),
      };
    }
    default:
      return {
        kindLabelZh,
        kindLabelEn,
        targetBadge,
        netBadge,
        summary: op.rationale || (locale === 'en' ? `Apply ${op.kind}` : `执行 ${op.kind} 操作`),
      };
  }
}

export function summarizeVerifyResult(vr: FixPlanVerifyResult | undefined | null): {
  passed: boolean;
  status?: 'PASS' | 'FAIL' | 'INCOMPLETE';
  resolvedCount?: number;
  newCount?: number;
  regressionCount?: number;
  beforeCount?: number;
  afterCount?: number;
  pcbSyncNote?: string;
  regressions: string[];
  newFindings: string[];
  limitations: string[];
} {
  const passed = vr?.status === 'PASS' || vr?.passed === true;
  const regressions = Array.isArray(vr?.regressions) ? vr.regressions : [];
  const newFindings = Array.isArray(vr?.newFindings) ? vr.newFindings : [];
  const limitations = Array.isArray(vr?.limitations) ? vr.limitations : [];
  return {
    passed,
    status: vr?.status,
    resolvedCount: Array.isArray(vr?.resolved) ? vr.resolved.length : undefined,
    newCount: Array.isArray(vr?.newFindings) ? vr.newFindings.length : undefined,
    regressionCount: Array.isArray(vr?.regressions) ? vr.regressions.length : undefined,
    beforeCount: typeof vr?.beforeFindingCount === 'number' ? vr.beforeFindingCount : undefined,
    afterCount: typeof vr?.afterFindingCount === 'number' ? vr.afterFindingCount : undefined,
    pcbSyncNote: typeof vr?.pcbSyncNote === 'string' && vr.pcbSyncNote.trim() ? vr.pcbSyncNote.trim() : undefined,
    regressions,
    newFindings,
    limitations,
  };
}

export function describeRepairRun(run?: { state?: string; verifyResult?: FixPlanVerifyResult }) {
  const verification = summarizeVerifyResult(run?.verifyResult);
  const success = run?.state === 'SUCCEEDED' && verification.status !== 'FAIL' && verification.status !== 'INCOMPLETE';
  const message = success ? (verification.passed ? '复扫验证通过' : '已完成隔离副本应用')
    : `修复未成功（${run?.state ?? 'UNKNOWN'}，验证 ${verification.status ?? 'UNKNOWN'}）`;
  return { success, message };
}
