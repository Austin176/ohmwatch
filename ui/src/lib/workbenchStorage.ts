import { renderSimulationPreflight } from '../../../src/report/markdown.ts';
import {
  EMPTY_PAD_GROUP_LABELS,
  EMPTY_PAD_GROUP_ORDER,
  formatPreflightRatio,
  REGULATOR_STEP_LABELS,
  REGULATOR_STEP_ORDER,
  SIM_PREFLIGHT_BOUNDARY_NOTE,
} from './simulationPreflightDisplay.ts';
import {
  DEFAULT_MODEL_CONFIG,
  type BoardPolicyModel,
  type ModelConfig,
  type Finding,
  type ScanDiffSummary,
  type ScanRecord,
  type SimulationPreflight,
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

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderHtmlPreflightSection(preflight: SimulationPreflight): string {
  const boardsHtml = preflight.boards
    .map((board) => {
      const { counts: c, coverage: v, emptyPads: pads } = board;
      const jobsHtml = board.jobs.length
        ? `<div class="pf-block"><div class="pf-sub">局部工况 (${board.jobs.length})</div><ul class="pf-list">${board.jobs
            .map((j) => {
              const val = j.result ? `${j.result.value} ${j.result.unit}` : j.reason || '';
              return `<li><code>${escapeHtml(j.moduleId)}</code> · <code>${escapeHtml(j.mode)}</code> · <code>${escapeHtml(j.probe)}</code> · <strong>${escapeHtml(j.state)}</strong>${val ? ` · ${escapeHtml(val)}` : ''}${j.assumption ? ` <span class="pf-dim">(${escapeHtml(j.assumption)})</span>` : ''}</li>`;
            })
            .join('')}</ul></div>`
        : '';

      const rejSkipItems = [
        ...board.rejected.map(
          (item) =>
            `<li><span class="pf-tag warn">拒绝 ${escapeHtml(item.code || '')}</span> <code>${escapeHtml(item.moduleId)}</code> · ${escapeHtml(item.reason)}</li>`,
        ),
        ...board.skipped.map(
          (item) =>
            `<li><span class="pf-tag">跳过</span> <code>${escapeHtml(item.moduleId)}</code> · ${escapeHtml(item.reason)}</li>`,
        ),
      ];
      const rejSkipHtml = rejSkipItems.length
        ? `<div class="pf-block"><div class="pf-sub">拒绝 (${board.rejected.length}) 与跳过 (${board.skipped.length})</div><ul class="pf-list">${rejSkipItems.join('')}</ul></div>`
        : '';

      const tracesHtml = board.regulatorTraces.length
        ? `<div class="pf-block"><div class="pf-sub">开关稳压器六步追踪（拓扑证据）</div>${board.regulatorTraces
            .map((trace) => {
              const stepsHtml = REGULATOR_STEP_ORDER.map((key) => {
                const step = trace.steps[key];
                const pins = step.candidates
                  .map((p) => `${p.ref}.${p.pin}=${p.net || p.node}`)
                  .join(', ');
                return `<li><strong>${escapeHtml(REGULATOR_STEP_LABELS[key].zh)}</strong>: <code>${escapeHtml(step.result)}</code>${step.reason ? ` · ${escapeHtml(step.reason)}` : ''}${pins ? ` · <code>${escapeHtml(pins)}</code>` : ''}</li>`;
              }).join('');
              return `<div class="pf-trace"><code>${escapeHtml(trace.moduleId)}</code> [${escapeHtml(trace.refs.join(', '))}]<ul class="pf-list">${stepsHtml}</ul></div>`;
            })
            .join('')}</div>`
        : '';

      const padsHtml = !pads.available
        ? `<div class="pf-block"><div class="pf-sub">空网焊盘</div><div class="pf-dim">UNKNOWN · 未采集 PCB 焊盘（不得解读为零异常）</div></div>`
        : `<div class="pf-block"><div class="pf-sub">空网焊盘三类归因</div><ul class="pf-list">${EMPTY_PAD_GROUP_ORDER.map((groupKey) => {
            const label = EMPTY_PAD_GROUP_LABELS[groupKey].zh;
            const count = pads.counts[groupKey] ?? 0;
            const groupItems = pads.items
              .filter((p) => p.reason === groupKey)
              .map((p) => `${p.designator}.${p.pinNumber}${p.schematicNet ? `(${p.schematicNet})` : ''}`)
              .join(', ');
            return `<li><strong>${escapeHtml(label)} (${escapeHtml(groupKey)})</strong>: ${count}${groupItems ? ` · <code>${escapeHtml(groupItems)}</code>` : ''}</li>`;
          }).join('')}</ul></div>`;

      return `<details class="pf-board" open>
  <summary><strong>${escapeHtml(board.boardId)}</strong> · ${escapeHtml(board.reason)}</summary>
  <div class="pf-stats">
    <span>元件分类 ${escapeHtml(formatPreflightRatio(v.classified))}</span>
    <span>非 NC 引脚有网 ${escapeHtml(formatPreflightRatio(v.connectedPins))}</span>
    <span>实际求解涉及元件 ${escapeHtml(formatPreflightRatio(v.solvedParts))}</span>
    <span>工况收敛 ${escapeHtml(formatPreflightRatio(v.converged))}</span>
    <span>成功/尝试 ${c.succeeded}/${c.attempted}</span>
    <span>跳过 ${c.skipped}</span>
    <span>拒绝 ${c.rejected}</span>
    <span>执行错误 ${c.errors}</span>
    <span>范围外 ${c.outOfScope}</span>
    <span>未运行 ${c.unattempted}</span>
  </div>
  ${jobsHtml}${rejSkipHtml}${tracesHtml}${padsHtml}
</details>`;
    })
    .join('\n');

  return `<section class="preflight">
  <div class="pf-head">
    <strong>${escapeHtml(preflight.scope)}</strong>
    <span class="pf-tag">功能: ${escapeHtml(preflight.status)}</span>
  </div>
  <div class="pf-note">${escapeHtml(SIM_PREFLIGHT_BOUNDARY_NOTE)} · ${escapeHtml(preflight.reason)}</div>
  <div class="pf-dim">首版报告不内嵌直流波形图；如需交互查看直流/瞬态曲线，请在桌面端前往「电路仿真」实验室重新运行。</div>
  ${boardsHtml}
</section>`;
}

/**
 * Self-contained interactive offline HTML audit report (inspired by InteractiveHtmlBom):
 * zero external CDN dependencies, filterable by severity, searchable, and checkable in any browser.
 */
export function buildInteractiveHtmlReport(scan: ScanRecord, presetName: string): string {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of scan.findings) {
    counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  }
  const verdictText = counts.critical > 0 ? `发现 ${counts.critical} 项致命告警 · ${reviewStatusLabel(scan)}` : reviewStatusLabel(scan);
  const verdictTone = counts.critical > 0 ? 'danger' : counts.high > 0 || scan.reviewStatus?.state !== 'NO_KNOWN_FINDINGS' ? 'warn' : 'ok';

  const stageStripHtml = scan.stageSummaries
    ? `<div class="meta" style="margin-top:6px;">分阶段结论: ${(['SCH', 'PCB', 'GBR', 'SYNC'] as const)
        .map((st) => {
          const s = scan.stageSummaries?.[st];
          const cnt = s ? (s.findingsCount ?? s.findingCount ?? 0) : 0;
          return s ? `${st}=${escapeHtml(s.runState)}:${escapeHtml(s.conclusion)}(${cnt})` : '';
        })
        .filter(Boolean)
        .join(' · ')}</div>`
    : '';
  const provenanceHtml = scan.provenance
    ? `<div class="meta" style="margin-top:4px;">版本追溯: 解析器 ${escapeHtml(scan.provenance.parserVersion)} · 工艺 ${escapeHtml(scan.provenance.fabProfileId ?? '未指定')} · 导出链 ${escapeHtml(scan.provenance.gerberExportTrust ?? 'not_applicable')}</div>`
    : '';
  const preflightHtml = scan.simulationPreflight ? renderHtmlPreflightSection(scan.simulationPreflight) : '';

  const cardsHtml =
    scan.findings.length === 0
      ? '<div class="empty">当前 0 项告警；请核对采集和证据覆盖。</div>'
      : scan.findings
          .map((f, idx) => {
            const sevLabels: Record<string, string> = {
              critical: '致命烧板',
              high: '高危隐患',
              medium: '建议整改',
              low: '优化提示',
              info: '信息',
            };
            const chips = [
              ...f.designators.map((d) => `<span class="chip dev">${escapeHtml(d)}</span>`),
              ...f.nets.map((n) => `<span class="chip net">${escapeHtml(n)}</span>`),
            ].join('');
            const searchHay = escapeHtml(
              `${f.ruleId} ${f.title} ${f.evidence ?? ''} ${f.designators.join(' ')} ${f.nets.join(' ')}`.toLowerCase(),
            );
            return `
<article class="card" data-sev="${escapeHtml(f.severity)}" data-search="${searchHay}">
  <header class="card-head">
    <label class="chk-wrap"><input type="checkbox" onchange="toggleCard(this)" /></label>
    <span class="badge ${escapeHtml(f.severity)}">${escapeHtml(sevLabels[f.severity] ?? f.severity)}</span>
    <span class="title">${idx + 1}. ${escapeHtml(f.title)}</span>
    <span class="chips">${chips}</span>
  </header>
  <div class="card-body">
    ${f.evidence ? `<p class="ev">${escapeHtml(f.evidence)}</p>` : ''}
    ${f.suggestion ? `<div class="sug"><strong>怎么改：</strong>${escapeHtml(f.suggestion)}</div>` : ''}
    <div class="meta-row">
      <code>${escapeHtml(f.ruleId)}</code>
      ${f.datasheetUrl && safeExternalLink(f.datasheetUrl) ? `<a href="${escapeHtml(safeExternalLink(f.datasheetUrl)!)}" target="_blank" rel="noreferrer">查看原厂 Datasheet →</a>` : ''}
    </div>
  </div>
</article>`;
          })
          .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OhmWatch 体检报告 - ${escapeHtml(scan.projectId)}</title>
<style>
  :root { --bg:#f5f7fb; --card:#fff; --text:#0f172a; --sub:#475569; --border:#e2e8f0; --accent:#2563eb; --danger:#dc2626; --warn:#d97706; --ok:#059669; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0b1120; --card:#111827; --text:#f1f5f9; --sub:#94a3b8; --border:#1e293b; --accent:#3b82f6; }
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--text); line-height:1.55; }
  .wrap { max-width:960px; margin:24px auto; padding:0 16px; }
  .banner { border-radius:16px; padding:18px 20px; border:1px solid var(--border); background:var(--card); margin-bottom:14px; }
  .banner.danger { border-color:rgba(220,38,38,.35); background:rgba(220,38,38,.08); }
  .banner.warn { border-color:rgba(217,119,6,.35); background:rgba(217,119,6,.08); }
  .banner.ok { border-color:rgba(5,150,105,.35); background:rgba(5,150,105,.08); }
  .verdict { font-size:18px; font-weight:700; margin-bottom:6px; }
  .meta { font-size:12px; color:var(--sub); font-family:ui-monospace,monospace; word-break:break-all; }
  .toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; margin:14px 0; }
  .tabs { display:flex; gap:6px; flex-wrap:wrap; }
  .tab { border:1px solid var(--border); background:var(--card); color:var(--sub); border-radius:10px; padding:6px 12px; font-size:12px; cursor:pointer; }
  .tab.active { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; }
  input[type=search] { border:1px solid var(--border); background:var(--card); color:var(--text); border-radius:10px; padding:7px 12px; font-size:12px; min-width:220px; }
  .card { border:1px solid var(--border); background:var(--card); border-radius:14px; margin-bottom:10px; overflow:hidden; }
  .card.done { opacity:.55; }
  .card.done .title { text-decoration:line-through; }
  .card-head { display:flex; align-items:center; gap:10px; padding:12px 16px; border-bottom:1px solid var(--border); flex-wrap:wrap; }
  .badge { font-size:11px; font-weight:700; padding:2px 8px; border-radius:99px; }
  .badge.critical { background:rgba(220,38,38,.14); color:var(--danger); }
  .badge.high { background:rgba(217,119,6,.14); color:var(--warn); }
  .badge.medium { background:rgba(100,116,139,.14); color:var(--text); }
  .badge.low,.badge.info { background:rgba(37,99,235,.12); color:var(--accent); }
  .title { font-size:14px; font-weight:600; flex:1; min-width:200px; }
  .chips { display:flex; gap:4px; flex-wrap:wrap; }
  .chip { font-family:ui-monospace,monospace; font-size:11px; padding:2px 7px; border-radius:6px; border:1px solid var(--border); }
  .chip.net { color:var(--accent); }
  .card-body { padding:12px 16px; font-size:13px; }
  .ev { margin:0 0 8px; }
  .sug { background:rgba(5,150,105,.09); color:var(--ok); padding:8px 12px; border-radius:10px; margin-bottom:8px; }
  .meta-row { display:flex; justify-content:space-between; font-size:11px; color:var(--sub); }
  .empty { text-align:center; padding:40px; border:1px solid var(--border); border-radius:14px; background:var(--card); color:var(--ok); font-weight:600; }
  .preflight { border:1px solid var(--border); background:var(--card); border-radius:14px; padding:14px 16px; margin-bottom:14px; font-size:12.5px; }
  .pf-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:4px; }
  .pf-note { font-size:12px; color:var(--sub); margin-bottom:4px; }
  .pf-dim { font-size:11.5px; color:var(--sub); }
  .pf-tag { display:inline-block; font-family:ui-monospace,monospace; font-size:10.5px; font-weight:700; padding:1px 6px; border-radius:6px; border:1px solid var(--border); color:var(--sub); }
  .pf-tag.warn { border-color:rgba(217,119,6,.35); background:rgba(217,119,6,.1); color:var(--warn); }
  .pf-board { border:1px solid var(--border); border-radius:10px; padding:8px 10px; margin-top:10px; }
  .pf-board summary { cursor:pointer; font-size:12.5px; }
  .pf-stats { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0; font-family:ui-monospace,monospace; font-size:11px; color:var(--sub); }
  .pf-stats span { border:1px solid var(--border); border-radius:6px; padding:2px 6px; }
  .pf-block { margin-top:8px; }
  .pf-sub { font-weight:600; font-size:12px; margin-bottom:4px; }
  .pf-list { margin:4px 0 0 18px; padding:0; }
  .pf-list li { margin-bottom:3px; word-break:break-word; }
  .pf-trace { margin-top:6px; }
</style>
</head>
<body>
<div class="wrap">
  <section class="banner ${verdictTone}">
    <div class="verdict">${escapeHtml(verdictText)}</div>
    <div class="meta">采集缺口: ${escapeHtml(scan.reviewStatus?.collectionIssues.join(', ') || (scan.reviewStatus ? '无已知缺口' : '未知'))} · 证据缺口: ${escapeHtml(scan.reviewStatus?.evidenceGaps.join(', ') || (scan.reviewStatus ? '无已知缺口' : '未知'))} · 豁免: ${scan.reviewStatus?.waivedCount ?? '未知'}</div>
    <div class="meta">本报告不构成打样许可或硬件安全认证。</div>
    <div class="meta">工程: ${escapeHtml(scan.projectId)} · 策略: ${escapeHtml(presetName)} · 器件: ${scan.snapshot?.components?.length ?? 0} · 网络: ${scan.snapshot?.nets?.length ?? 0} · SHA-256: ${escapeHtml(scan.sourceHash.slice(0, 16))}</div>
    ${stageStripHtml}
    ${provenanceHtml}
  </section>
  ${preflightHtml}
  <div class="toolbar">
    <div class="tabs">
      <button class="tab active" onclick="setSev('all',this)">全部 (${scan.findings.length})</button>
      <button class="tab" onclick="setSev('critical',this)">致命 (${counts.critical})</button>
      <button class="tab" onclick="setSev('high',this)">高危 (${counts.high})</button>
      <button class="tab" onclick="setSev('medium',this)">建议 (${counts.medium})</button>
      <button class="tab" onclick="setSev('low',this)">提示 (${counts.low})</button>
    </div>
    <input type="search" id="q" placeholder="搜索位号 / 网络 / 规则..." oninput="applyFilter()" />
  </div>
  <main id="list">${cardsHtml}</main>
</div>
<script>
let curSev = 'all';
function setSev(sev, btn) {
  curSev = sev;
  document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  applyFilter();
}
function applyFilter() {
  const q = (document.getElementById('q').value || '').trim().toLowerCase();
  document.querySelectorAll('.card').forEach(el => {
    const okSev = curSev === 'all' || el.dataset.sev === curSev;
    const okQ = !q || (el.dataset.search || '').includes(q);
    el.style.display = (okSev && okQ) ? '' : 'none';
  });
}
function toggleCard(chk) {
  chk.closest('.card').classList.toggle('done', chk.checked);
}
</script>
</body>
</html>`;
}
