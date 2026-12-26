import { renderSimulationPreflight, type ScanReportData } from '../../../src/report/markdown.ts';
import { renderInteractiveHtmlReport } from '../../../src/report/interactiveHtml.ts';
import type { AuditCoverage, AuditFinding, StageExecutionSummary } from '../../../src/analyzer/types.ts';
import type { ReviewStage } from '../../../src/analyzer/ruleContract.ts';
import {
  DEFAULT_MODEL_CONFIG,
  type BoardPolicyModel,
  type ModelConfig,
  type Finding,
  type ScanDiffSummary,
  type ScanRecord,
} from '../types/workbench.ts';

const STORAGE_KEYS = {
  modelConfig: 'ohmwatch_ui_model_config',
  theme: 'ohmwatch_ui_theme',
  recentProjects: 'ohmwatch_ui_recent_projects',
  checklistPrefix: 'ohmwatch_ui_checklist_v1:',
  lastScanPrefix: 'ohmwatch_ui_last_scan_v1:',
} as const;

export function loadSavedModelConfig(): ModelConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.modelConfig);
    if (raw) {
      const config = { ...DEFAULT_MODEL_CONFIG, ...JSON.parse(raw), apiKey: '', crossReviewApiKey: '' } as ModelConfig;
      // Remove legacy plaintext keys on first load; do not keep them in storage.
      saveModelConfigToStorage(config);
      return config;
    }
  } catch {
    // ignore
  }
  return DEFAULT_MODEL_CONFIG;
}

export function saveModelConfigToStorage(next: ModelConfig): void {
  try {
    localStorage.setItem(STORAGE_KEYS.modelConfig, JSON.stringify({ ...next, apiKey: '', crossReviewApiKey: '' }));
  } catch {
    // ignore
  }
}

export type ThemePreference = 'light' | 'dark' | 'system';

export function loadSavedTheme(): ThemePreference {
  try {
    const t = localStorage.getItem(STORAGE_KEYS.theme);
    if (t === 'dark' || t === 'light' || t === 'system') return t;
  } catch {
    // ignore
  }
  return 'system';
}

export function resolveEffectiveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function loadRecentProjects(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.recentProjects);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.filter((x): x is string => typeof x === 'string').slice(0, 8);
    }
  } catch {
    // ignore
  }
  return [];
}

export function saveRecentProject(pathStr: string): string[] {
  const clean = pathStr.trim();
  const prev = loadRecentProjects().filter((p) => p !== clean);
  const next = clean ? [clean, ...prev].slice(0, 8) : prev;
  try {
    localStorage.setItem(STORAGE_KEYS.recentProjects, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

/**
 * Normalize a project identity so rescanning Rev1 -> Rev2 or re-exporting .epro2
 * can match the same board cleanly.
 */
export function normalizeBoardKey(projectId: string, projectPath: string): string {
  const raw = (projectId || projectPath.split(/[/\\]/).filter(Boolean).pop() || 'board')
    .toLowerCase()
    .replace(/\.(epro2|epro|eprj3|esch2)$/i, '')
    .replace(/[-_ ]?(rev|v)\d+(\.\d+)?$/i, '')
    .trim();
  return raw || 'board';
}

export function withWaiver(entries: BoardPolicyModel['waivers'], f: Finding, reason: string) {
  const { findingKey, evidenceHash, ruleId } = f;
  if (!findingKey || !evidenceHash) return entries;
  const target = (f.nets[0] || f.designators[0] || ruleId).trim();
  const kept = entries.filter(w => w.findingKey !== findingKey || (f.waiverStatus !== 'stale' && w.evidenceHash !== evidenceHash));
  return [...kept, {ruleId, target, reason, findingKey, evidenceHash}];
}

export function findingFingerprint(f: Finding): string {
  if (f.findingKey && f.evidenceHash) return f.findingKey + '|' + f.evidenceHash;
  const devs = [...(f.designators ?? [])].map((d) => d.trim().toUpperCase()).sort().join(',');
  const nets = [...(f.nets ?? [])].map((n) => n.trim().toUpperCase()).sort().join(',');
  return `${f.ruleId}|${devs}|${nets}|${f.title.trim()}`;
}

export function loadCheckedFindings(boardKey: string): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.checklistPrefix + boardKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // ignore
  }
  return [];
}

export function saveCheckedFindings(boardKey: string, fingerprints: string[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.checklistPrefix + boardKey, JSON.stringify(fingerprints));
  } catch {
    // ignore
  }
}

interface StoredScanSnapshot {
  scanId: string;
  sourceHash: string;
  createdAt: string;
  findings: Finding[];
}

export function loadPreviousScanSnapshot(boardKey: string): StoredScanSnapshot | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.lastScanPrefix + boardKey);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredScanSnapshot;
      if (parsed && Array.isArray(parsed.findings)) return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function saveScanSnapshotForDiff(boardKey: string, scan: ScanRecord): void {
  const payload: StoredScanSnapshot = {
    scanId: scan.scanId,
    sourceHash: scan.sourceHash,
    createdAt: scan.createdAt,
    findings: scan.findings,
  };
  try {
    localStorage.setItem(STORAGE_KEYS.lastScanPrefix + boardKey, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

export function computeScanDiff(
  previous: StoredScanSnapshot | null,
  current: ScanRecord,
): ScanDiffSummary | null {
  if (!previous) return null;
  if (previous.scanId === current.scanId) return null;

  const fixed: Finding[] = [], remaining: Finding[] = [], added: Finding[] = [];
  const changed: Finding[] = [], waived: Finding[] = [], unverified: Finding[] = [];
  const passes = new Set(current.coverage?.passedFindingKeys);
  const suppressed = new Set(current.coverage?.waivedFindings?.map(f => f.findingKey + '|' + f.evidenceHash));
  const pending = new Set(current.findings);
  function group(key: (f: Finding) => string | undefined) {
    const groups = new Map<string, Finding[]>();
    for (const f of pending) {
      const k = key(f);
      if (!k) continue;
      const bucket = groups.get(k);
      if (bucket) bucket.push(f);
      else groups.set(k, [f]);
    }
    return groups;
  }
  const exact = group(findingFingerprint);
  const missing: Finding[] = [];
  for (const f of previous.findings) {
    const match = exact.get(findingFingerprint(f))?.pop();
    if (match) { remaining.push(match); pending.delete(match); }
    else missing.push(f);
  }
  const byKey = group(f => f.findingKey);
  for (const f of missing) {
    if (suppressed.has(findingFingerprint(f))) { waived.push(f); continue; }
    const match = f.findingKey && byKey.get(f.findingKey)?.pop();
    if (match) { changed.push(match); pending.delete(match); }
    else if (f.findingKey && previous.sourceHash && current.sourceHash && previous.sourceHash !== current.sourceHash &&
             passes.has(f.findingKey)) fixed.push(f);
    else unverified.push(f);
  }
  added.push(...pending);
  if (!missing.length && !added.length && previous.sourceHash === current.sourceHash) return null;
  return {
    fixed, remaining, added, changed, waived, unverified,
    previousScanAt: previous.createdAt,
  };
}

export function buildAiPromptForFinding(f: Finding, boardName: string): string {
  const lines = [
    `我在嘉立创 EDA 专业版设计了一块电路板「${boardName || '当前工程'}」，上电前体检发现以下硬件风险，请帮我用通俗易懂的语言解释失效机理，并给出在嘉立创原理图里一步步修改的具体操作（含推荐阻容值/封装/立创基础库建议）：`,
    ``,
    `- **风险等级**：${f.severity.toUpperCase()}`,
    `- **问题标题**：${f.title}`,
    `- **规则编号**：${f.ruleId}`,
  ];
  if (f.designators.length > 0) lines.push(`- **涉事器件位号**：${f.designators.join(', ')}`);
  if (f.nets.length > 0) lines.push(`- **涉事网络名**：${f.nets.join(', ')}`);
  if (f.evidence) lines.push(`- **检测证据与芯片手册依据**：${f.evidence}`);
  if (f.suggestion) lines.push(`- **引擎给出的初步建议**：${f.suggestion}`);
  if (f.datasheetUrl) lines.push(`- **原厂 Datasheet 链接**：${f.datasheetUrl}`);
  return lines.join('\n');
}

export function buildMcpHandoffPrompt(params: {
  scan: ScanRecord;
  projectPath?: string;
  presetName: string;
  lang: 'zh' | 'en';
  uncoveredIcs?: Array<{ designator: string; partNumber: string }>;
}): string {
  const { scan, projectPath, presetName, lang, uncoveredIcs = [] } = params;
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of scan.findings) {
    if (f.severity in counts) counts[f.severity as keyof typeof counts] += 1;
  }
  const gapSummary = uncoveredIcs.slice(0, 8).map((g) => `${g.designator}(${g.partNumber || '?'})`).join(', ');
  const targetRef = projectPath?.trim() || scan.projectPath || scan.projectId;
  const sha = (scan.sourceHash || '').slice(0, 16);

  if (lang === 'en') {
    return [
      `Use OhmWatch MCP tools in read-only mode to perform a deep hardware audit of this EasyEDA Pro project (do NOT modify source files):`,
      `- **Project**: \`${targetRef}\``,
      `- **Scan ID**: \`${scan.scanId}\` (SHA-256: \`${sha}\`, preset: \`${presetName}\`)`,
      `- **Baseline findings**: ${scan.findings.length} (Critical ${counts.critical} / High ${counts.high} / Medium ${counts.medium} / Low ${counts.low})`,
      ...(gapSummary ? [`- **Uncovered ICs**: ${gapSummary}`] : []),
      ``,
      `Suggested MCP workflow:`,
      `1. Call \`ohmwatch_query_circuit\` (\`overview\`, \`power_tree\`, \`subcircuit\`, \`pcb_geometry\`, \`gerber\`) to inspect key subsystems.`,
      `2. Call \`ohmwatch_datasheet_gaps\` and read official PDFs before proposing any spec limits (then verify drafts via \`ohmwatch_validate_datasheet_draft\`).`,
      `3. Call \`ohmwatch_export_visual\` if visual schematic inspection helps, and run \`ohmwatch_compute_math\` for exact divider/thermal/derating checks.`,
      `4. Validate ALL new candidate findings via \`ohmwatch_verify_candidates\` (separate \`VERIFIED\`/\`SUPPORTED_RISK\` from \`HYPOTHESIS\`, drop \`REJECTED\`).`,
      `5. Highlight key parts in EasyEDA Pro via \`ohmwatch_locate\` and propose Tier-1 fixes only via \`ohmwatch_plan_fix\`.`,
    ].join('\n');
  }

  return [
    `请使用 OhmWatch MCP 工具（只读模式，严禁修改源工程）对以下嘉立创 EDA 工程做深度硬件审查与排查：`,
    `- **工程路径**: \`${targetRef}\``,
    `- **Scan ID**: \`${scan.scanId}\`（SHA-256: \`${sha}\`，策略: \`${presetName}\`）`,
    `- **当前确定性基线**: 共 ${scan.findings.length} 项（致命 ${counts.critical} / 高危 ${counts.high} / 建议 ${counts.medium} / 提示 ${counts.low}）`,
    ...(gapSummary ? [`- **未收录关键芯片**: ${gapSummary}`] : []),
    ``,
    `建议调用步骤：`,
    `1. 调用 \`ohmwatch_query_circuit\`（\`overview\` / \`power_tree\` / \`subcircuit\` / \`pcb_geometry\` / \`gerber\`）排查跨子系统暗雷。`,
    `2. 调用 \`ohmwatch_datasheet_gaps\`；涉及未收录芯片请先查真实原厂 PDF（严禁凭记忆猜参数），用 \`ohmwatch_validate_datasheet_draft\` 干跑校验。`,
    `3. 如需看图检查原理图/端口/环路，调用 \`ohmwatch_export_visual\`；所有数值推导请走 \`ohmwatch_compute_math\`。`,
    `4. 所有新增 AI 候选结论必须过 \`ohmwatch_verify_candidates\` 测谎仪，严格区分 \`VERIFIED\`/\`SUPPORTED_RISK\` 与 \`HYPOTHESIS\`，丢弃 \`REJECTED\`。`,
    `5. 可用 \`ohmwatch_locate\` 在嘉立创 EDA 中高亮定位问题器件；如需自动修复请只调用 \`ohmwatch_plan_fix\`，审批交给我本人执行。`,
  ].join('\n');
}

export function reviewStatusLabel(scan: ScanRecord): string {
  const labels = { ISSUES_FOUND: '发现问题', INCOMPLETE: '审查不完整', REVIEW_REQUIRED: '需要人工复核', NO_KNOWN_FINDINGS: '已执行检查未发现已知问题' };
  return scan.reviewStatus ? labels[scan.reviewStatus.state] : '历史记录缺少审查状态，请复扫';
}
export function safeExternalLink(raw: string): string | null {
  try { const url = new URL(raw); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : null; }
  catch { return null; }
}

export function buildMarkdownReport(scan: ScanRecord, presetName: string): string {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of scan.findings) {
    if (f.severity in counts) counts[f.severity as keyof typeof counts] += 1;
  }
  const lines: string[] = [
    `# OhmWatch 硬件安全与 DFM 审查报告`,
    ``,
    `- **工程名称**: \`${scan.projectId}\``,
    `- **板型策略**: \`${presetName}\``,
    `- **源工程 SHA-256（只读校验）**: \`${scan.sourceHash}\``,
    `- **扫描时间**: ${scan.createdAt}`,
    `- DRC 执行 ${scan.snapshot?.nativeDrcExecuted ?? 'UNKNOWN'} · SCH ${scan.snapshot?.schDrcItems?.length ?? 'UNKNOWN'} · PCB ${scan.snapshot?.pcbDrcState ?? 'UNKNOWN'} / ${scan.snapshot?.pcbDrcItems?.length ?? 'UNKNOWN'}`,
    ...(scan.coverage?.waivedFindings ?? []).map(w => `- 豁免 ${w.ruleId ?? w.findingKey ?? 'UNKNOWN'} · ${w.waiver?.target ?? 'UNKNOWN'} · ${w.waiver?.reason ?? 'UNKNOWN'}`),
    `- **审查状态**: ${reviewStatusLabel(scan)}`,
    `- **采集缺口**: ${scan.reviewStatus?.collectionIssues.join(', ') || (scan.reviewStatus ? '无已知缺口' : '未知')}`,
    `- **证据缺口**: ${scan.reviewStatus?.evidenceGaps.join(', ') || (scan.reviewStatus ? '无已知缺口' : '未知')}；豁免 ${scan.reviewStatus?.waivedCount ?? '未知'} 项`,
    `> 本报告仅覆盖已执行检查，不构成打样许可或硬件安全认证。`,
    `- **统计**: Critical \`${counts.critical}\` · High \`${counts.high}\` · Medium \`${counts.medium}\` · Low \`${counts.low}\` · 器件 \`${scan.snapshot?.components?.length ?? 0}\` · 网络 \`${scan.snapshot?.nets?.length ?? 0}\``,
    ``,
    `## 告警明细（共 ${scan.findings.length} 项）`,
    ``,
  ];
  if (scan.findings.length === 0) {
    lines.push(`> 当前 0 项告警；请结合审查状态及证据缺口判断。`);
  } else {
    scan.findings.forEach((f, idx) => {
      lines.push(`### ${idx + 1}. [${f.severity.toUpperCase()}] \`${f.ruleId}\` — ${f.title}`);
      if (f.designators.length > 0) lines.push(`- **涉事位号**: ${f.designators.map((d) => `\`${d}\``).join(', ')}`);
      if (f.nets.length > 0) lines.push(`- **涉事网络**: ${f.nets.map((n) => `\`${n}\``).join(', ')}`);
      if (f.evidence) lines.push(`- **证据**: ${f.evidence}`);
      if (f.suggestion) lines.push(`- **修复建议**: ${f.suggestion}`);
      if (f.datasheetUrl && safeExternalLink(f.datasheetUrl)) lines.push(`- **原厂手册**: ${safeExternalLink(f.datasheetUrl)}`);
      lines.push('');
    });
  }
  if (scan.simulationPreflight) {
    lines.push('', renderSimulationPreflight(scan.simulationPreflight), '');
  }
  return lines.join('\n');
}

/**
 * Thin adapter delegating offline single-file interactive HTML report generation
 * to the shared pure-TS renderer in `src/report/interactiveHtml.ts`.
 */
export const WORKBENCH_APP_VERSION = '1.2.0';

export function buildInteractiveHtmlReport(scan: ScanRecord, presetName: string): string {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  const mappedFindings: AuditFinding[] = scan.findings.map((f) => {
    const sev: AuditFinding['severity'] =
      f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium' || f.severity === 'low'
        ? f.severity
        : 'low';
    counts[sev] += 1;
    const cat: AuditFinding['category'] =
      f.category === 'electrical' || f.category === 'protocol' || f.category === 'derating' || f.category === 'dfm'
        ? f.category
        : 'electrical';
    return {
      boardId: f.boardId,
      findingKey: f.findingKey,
      evidenceHash: f.evidenceHash,
      waiverStatus: f.waiverStatus,
      ruleId: f.ruleId,
      category: cat,
      severity: sev,
      title: f.title,
      designators: f.designators ?? [],
      nets: f.nets ?? [],
      evidence: f.evidence ?? '',
      suggestion: f.suggestion ?? '',
      datasheetUrl: f.datasheetUrl,
      autoFixable: Boolean(f.autoFixable),
      stage: f.stage,
      authority: f.authority as AuditFinding['authority'],
      conclusion: f.conclusion,
      pcbRegion: f.pcbRegion,
      gerberLayers: f.gerberLayers,
    };
  });

  const stageSummaries = scan.stageSummaries
    ? (Object.fromEntries(
        (['SCH', 'PCB', 'GBR', 'SYNC'] as const)
          .filter((st) => Boolean(scan.stageSummaries?.[st]))
          .map((st) => {
            const s = scan.stageSummaries![st];
            const mapped: StageExecutionSummary = {
              stage: st,
              runState: (s.runState === 'RUNNING' ? 'NOT_RUN' : s.runState) as StageExecutionSummary['runState'],
              conclusion: s.conclusion,
              executedRules: 0,
              counts: { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 },
              findingsCount: s.findingsCount ?? s.findingCount ?? 0,
              coverageNote: s.coverageNote ?? s.reason,
              releaseImpact: s.conclusion === 'FAIL' ? 'BLOCKING' : 'NONE',
              staleReason: s.staleReason,
              errorMessage: s.errorMessage,
            };
            return [st, mapped];
          }),
      ) as Record<ReviewStage, StageExecutionSummary>)
    : undefined;

  const coverage: AuditCoverage | undefined =
    scan.coverage || stageSummaries || scan.provenance || scan.overallReleaseVerdict || scan.missingOperatingConditions
      ? {
          unknownRailNets: [],
          unknownSupplySpecs: [],
          unknownCapRated: [],
          passedFindingKeys: scan.coverage?.passedFindingKeys,
          engineeringResults: scan.coverage?.engineeringResults as AuditCoverage['engineeringResults'],
          waivedFindings: (scan.coverage?.waivedFindings ?? []).map(w => ({
          ...w, ruleId: w.ruleId ?? 'UNKNOWN', title: w.title ?? 'UNKNOWN',
          designators: w.designators ?? [], nets: w.nets ?? [],
          waiver: w.waiver ?? { ruleId: w.ruleId ?? 'UNKNOWN', target: 'UNKNOWN', reason: 'UNKNOWN' },
        })),
        missingOperatingConditions: scan.missingOperatingConditions,
          stageSummaries,
          provenance: scan.provenance
            ? {
                parserVersion: scan.provenance.parserVersion,
                fabProfileId: scan.provenance.fabProfileId,
                fabProfileVersion: scan.provenance.fabProfileVersion,
                gerberExportTrust: scan.provenance.gerberExportTrust ?? 'not_applicable',
                verifiedGraphicsMatch: scan.provenance.verifiedGraphicsMatch ?? null,
                provenanceNote: scan.provenance.provenanceNote ?? '',
              }
            : undefined,
          overallReleaseVerdict: scan.overallReleaseVerdict,
        }
      : undefined;

  const reportData: ScanReportData = {
    tool: 'OhmWatch',
    version: WORKBENCH_APP_VERSION,
    mode: 'offline-readonly',
    ...(scan.simulationPreflight ? { simulationPreflight: scan.simulationPreflight } : {}),
    project: {
      name: scan.snapshot?.projectName || scan.projectId || 'OhmWatch-Project',
      boardName: scan.snapshot?.boardName,
      capturedAt: scan.createdAt,
      netlistSource: scan.snapshot?.netlistSource || 'unknown',
      schDocumentState: scan.snapshot?.schDocumentState,
      formatValidationProblems: 0,
      componentCount: scan.snapshot?.components?.length ?? 0,
      netCount: scan.snapshot?.nets?.length ?? 0,
      nativeDrcExecuted: scan.snapshot?.nativeDrcExecuted ?? false,
      schDrcPassed: scan.snapshot?.schDrcPassed ?? false,
      schDrcStrictPassed: scan.snapshot?.schDrcStrictPassed,
      schDrcDegraded: scan.snapshot?.schDrcDegraded,
      schDrcItemCount: scan.snapshot?.schDrcItems?.length ?? 0,
      pcbDrcState: scan.snapshot?.pcbDrcState || 'NOT_RUN',
      pcbDrcCount: scan.snapshot?.pcbDrcItems?.length ?? 0,
    },
    semanticModel: null,
    coverage,
    summary: {
      total: mappedFindings.length,
      deterministicCount: mappedFindings.length,
      semanticCount: 0,
      critical: counts.critical,
      high: counts.high,
      medium: counts.medium,
      low: counts.low,
      autoFixable: mappedFindings.filter((f) => f.autoFixable).length,
    },
    findings: mappedFindings,
  };

  return renderInteractiveHtmlReport(reportData, {
    snapshot: scan.snapshot ?? null,
    presetName,
    sourceHash: scan.sourceHash,
    reviewStatus: scan.reviewStatus ?? null,
    legacyReviewStatusMissing: !scan.reviewStatus,
  });
}
