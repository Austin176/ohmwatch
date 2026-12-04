import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { AuditFinding, Severity } from './rules.ts';
import { matchDatasheetProfile } from '../datasheet/specs.ts';
import {
  defaultHttpTransport,
  type LlmModelConfig,
  type LlmTransport,
} from '../llm/provider.ts';

export interface SemanticAuditResult {
  vendor: string;
  model: string;
  durationMs: number;
  findings: AuditFinding[];
  hallucinationDroppedCount: number;
  rawItemCount: number;
}

const SYSTEM_PROMPT = `你是一名资深硬件审图与 DFM 审查专家（OhmWatch Semantic Engine）。
你将收到一份从嘉立创EDA (.eprj3 / JLCEDA v2 网表) 提取的真实电路工程摘要，以及第一层确定性规则引擎已检出的问题列表。

你的任务：
1. 结合器件型号（MPN）、供电范围、引脚功能与电路连接拓扑，挖掘【第一层确定性规则尚未覆盖】的跨芯片规格书语义隐患，例如：
   - 充电/电源管理芯片关键配置引脚缺失外围阻容（如 TP4056 的 PROG 引脚悬空将无法设定充电电流、TEMP 引脚悬空未接地导致充电异常）；
   - 定时器/振荡器/运放关键控制引脚悬空或接法错误（如 NE555 的 RESET# 未接高电平、TRIG/THRES/DISCH 未构成 RC 充放电回路）；
   - 芯片电源入口缺失就近去耦电容（100nF/10uF）；
   - LDO/线性充电器在高输入压差与大电流下的热耗散超限风险；
   - 复位/BOOT/EN 使能引脚缺少确定默认电平。
2. 严禁编造工程中不存在的器件位号或网络名称！每条结论中的 designators 必须严格来自输入组件的 designator 列表。
3. 严禁重复输出第一层确定性规则已经检出的同一问题。
4. 仅输出合法 JSON 对象，格式严格如下（不要输出任何额外解释文字）：
{
  "findings": [
    {
      "ruleId": "AI-SEMANTIC-<SHORT_CODE>",
      "category": "electrical | protocol | derating | dfm",
      "severity": "critical | high | medium | low",
      "title": "简明中文问题标题",
      "designators": ["真实存在的位号"],
      "nets": ["真实存在的网络或 位号.引脚名"],
      "evidence": "基于输入引脚连接与芯片手册特性的具体事实依据",
      "suggestion": "明确可执行的原理图或 PCB 修改建议"
    }
  ]
}`;

export function buildSemanticPrompt(
  snapshot: ProjectSnapshot,
  deterministicFindings: AuditFinding[],
): string {
  const compactPayload = {
    projectName: snapshot.projectName,
    components: snapshot.components.map((c) => {
      const dsProfile = matchDatasheetProfile(c);
      return {
        designator: c.designator,
        partNumber: c.partNumber,
        lcscId: c.lcscId,
        footprint: c.footprint,
        supplyVoltage: c.supplyVoltage,
        ratedVoltage: c.ratedVoltage,
        value: c.value,
        datasheetUrl: c.datasheetUrl,
        datasheetNotes: dsProfile?.summary,
        description: c.description?.slice(0, 160),
        pins: c.pins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
      };
    }),
    nets: snapshot.nets.map((n) => ({
      name: n.name,
      connections: n.pins.map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})`),
    })),
    alreadyDetectedByLayer1: deterministicFindings.map((f) => ({
      ruleId: f.ruleId,
      designators: f.designators,
      title: f.title,
    })),
  };

  return `请审查以下嘉立创EDA工程拓扑并按要求返回 JSON：\n${JSON.stringify(compactPayload, null, 2)}`;
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Model response did not contain a JSON object: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

const VALID_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low']);
const VALID_CATEGORIES = new Set<AuditFinding['category']>([
  'electrical',
  'protocol',
  'derating',
  'dfm',
]);

/**
 * Grounding verifier: drops any LLM finding that cites non-existent component designators.
 */
export function verifyAndNormalizeSemanticFindings(
  parsed: unknown,
  snapshot: ProjectSnapshot,
): { findings: AuditFinding[]; hallucinationDroppedCount: number; rawItemCount: number } {
  const obj = parsed as { findings?: unknown[] };
  if (!obj || !Array.isArray(obj.findings)) {
    throw new Error('JSON object missing "findings" array');
  }

  const validDesignators = new Set<string>();
  for (const c of snapshot.components) {
    validDesignators.add(c.designator);
    validDesignators.add(`${c.designator}[${c.partNumber}]`);
    validDesignators.add(c.partNumber);
  }

  const findings: AuditFinding[] = [];
  let hallucinationDroppedCount = 0;

  for (const rawItem of obj.findings) {
    const item = rawItem as Record<string, unknown>;
    const designators = Array.isArray(item.designators)
      ? item.designators.map((d) => String(d).trim()).filter(Boolean)
      : [];

    // Every cited designator must exist in the real schematic snapshot
    if (designators.length === 0 || designators.some((d) => !validDesignators.has(d))) {
      hallucinationDroppedCount++;
      continue;
    }

    const rawSev = String(item.severity || 'medium').toLowerCase() as Severity;
    const rawCat = String(item.category || 'electrical').toLowerCase() as AuditFinding['category'];

    const title = String(item.title || '').trim();
    const evidence = String(item.evidence || '').trim();
    const suggestion = String(item.suggestion || '').trim();
    if (!title || !evidence) {
      hallucinationDroppedCount++;
      continue;
    }

    findings.push({
      ruleId: String(item.ruleId || 'AI-SEMANTIC-CHECK').trim(),
      category: VALID_CATEGORIES.has(rawCat) ? rawCat : 'electrical',
      severity: VALID_SEVERITIES.has(rawSev) ? rawSev : 'medium',
      title,
      designators,
      nets: Array.isArray(item.nets) ? item.nets.map((n) => String(n).trim()).filter(Boolean) : [],
      evidence,
      suggestion: suggestion || '请结合对应器件规格书核查外围电路参数。',
      autoFixable: false,
    });
  }

  return {
    findings,
    hallucinationDroppedCount,
    rawItemCount: obj.findings.length,
  };
}

export async function runSemanticAudit(
  snapshot: ProjectSnapshot,
  deterministicFindings: AuditFinding[],
  modelConfig: LlmModelConfig,
  transport: LlmTransport = defaultHttpTransport,
): Promise<SemanticAuditResult> {
  const userPrompt = buildSemanticPrompt(snapshot, deterministicFindings);
  const res = await transport(modelConfig, {
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
  });

  const parsed = extractJsonObject(res.content);
  const verified = verifyAndNormalizeSemanticFindings(parsed, snapshot);

  return {
    vendor: modelConfig.vendor,
    model: res.resolvedModel,
    durationMs: res.durationMs,
    findings: verified.findings,
    hallucinationDroppedCount: verified.hallucinationDroppedCount,
    rawItemCount: verified.rawItemCount,
  };
}
