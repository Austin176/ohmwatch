// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { executeScan } from '../application/scan.ts';
import { BUILTIN_DATASHEET_PROFILES, classifyComponentDatasheetCoverage, matchDatasheetProfile } from '../datasheet/specs.ts';
import { profileBoardFromSnapshot } from '../policy/boardPolicy.ts';
import { getExemptPartSet } from '../policy/learnedKnowledge.ts';

export interface CorpusBoardTarget { name: string; path: string; kind: 'epro2' | 'eprj3' }
export interface CorpusBoardSummary extends CorpusBoardTarget {
  ok: boolean; error?: string; componentCount: number; netCount: number;
  riskCount: number; lowCount: number; gapCount: number; durationMs: number; riskFindings: string[]; gaps: string[];
}
export interface CorpusCalibrationReport {
  dirPath: string; scannedAt: string; totalBoards: number; passedScanCount: number; zeroRiskBoards: number;
  boards: CorpusBoardSummary[];
  topRiskRules: Array<{ ruleId: string; count: number; boards: string[]; sampleTitle: string }>;
  topLowRules: Array<{ ruleId: string; count: number; boards: string[] }>;
  topUnknownPowerNets: Array<{ net: string; count: number; boards: string[] }>;
  topGapParts: Array<{ partNumber: string; reasonCode: string; count: number; boards: string[] }>;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'runs', 'variants', 'backups', 'dist', 'target']);

export function discoverBoardTargets(rootDir: string, limit = 50): CorpusBoardTarget[] {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) return [];
  const rootStat = statSync(absRoot);
  if (rootStat.isFile() && /\.epro2?$/i.test(absRoot)) return [{ name: basename(absRoot).replace(/\.epro2?$/i, ''), path: absRoot, kind: 'epro2' }];
  const targets: CorpusBoardTarget[] = [];
  const walk = (dir: string) => {
    if (targets.length >= limit) return;
    let entries: string[];
    try { entries = readdirSync(dir).sort(); } catch { return; }
    if (entries.some((e) => /\.eprj3$/i.test(e))) { targets.push({ name: basename(dir), path: dir, kind: 'eprj3' }); return; }
    for (const entry of entries) {
      if (targets.length >= limit || SKIP_DIRS.has(entry.toLowerCase())) continue;
      const full = join(dir, entry);
      let st; try { st = statSync(full); } catch { continue; }
      if (st.isFile() && /\.epro2?$/i.test(entry)) targets.push({ name: entry.replace(/\.epro2?$/i, ''), path: full, kind: 'epro2' });
      else if (st.isDirectory()) walk(full);
    }
  };
  if (rootStat.isDirectory()) walk(absRoot);
  return targets.slice(0, limit);
}

function addAgg<T extends { count: number; boards: Set<string> }>(map: Map<string, T>, key: string, board: string, init: () => T): void {
  const cur = map.get(key) ?? init();
  cur.count++; cur.boards.add(board); map.set(key, cur);
}

export async function runCorpusCalibration(options: {
  dirPath: string; limit?: number; exemptPartNumbers?: Set<string>; onProgress?: (msg: string) => void;
}): Promise<CorpusCalibrationReport> {
  const targets = discoverBoardTargets(options.dirPath, options.limit ?? 30);
  const exemptSet = options.exemptPartNumbers ?? getExemptPartSet();
  const boards: CorpusBoardSummary[] = [];
  const riskRuleAgg = new Map<string, { count: number; boards: Set<string>; sampleTitle: string }>();
  const lowRuleAgg = new Map<string, { count: number; boards: Set<string> }>();
  const unknownNetAgg = new Map<string, { count: number; boards: Set<string> }>();
  const gapPartAgg = new Map<string, { partNumber: string; reasonCode: string; count: number; boards: Set<string> }>();

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx]!, started = Date.now();
    try {
      let scan = await executeScan({ projectPath: target.path, enforceAllowedRoots: false });
      const bp = profileBoardFromSnapshot(scan.snapshot);
      if (bp.recommendedPreset !== 'mcu-mainboard') {
        scan = await executeScan({ projectPath: target.path, policy: bp.suggestedPolicy, enforceAllowedRoots: false, snapshotProvider: async () => scan.snapshot });
      }
      const risk = scan.findings.filter((f) => f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium');
      const low = scan.findings.filter((f) => f.severity === 'low');
      for (const f of risk) addAgg(riskRuleAgg, f.ruleId, target.name, () => ({ count: 0, boards: new Set(), sampleTitle: f.title }));
      for (const f of low) {
        addAgg(lowRuleAgg, f.ruleId, target.name, () => ({ count: 0, boards: new Set() }));
        if (f.ruleId === 'ELEC-POWER-COVERAGE-NOTICE') for (const net of f.nets) addAgg(unknownNetAgg, net, target.name, () => ({ count: 0, boards: new Set() }));
      }
      const gaps: string[] = [];
      scan.snapshot.components.forEach((comp, i) => {
        const pol = classifyComponentDatasheetCoverage({ comp, matchedProfile: matchDatasheetProfile(comp, BUILTIN_DATASHEET_PROFILES), exemptPartNumbers: exemptSet, index: i });
        if ((pol.requirement === 'REQUIRED' || pol.requirement === 'UNKNOWN') && (!pol.matched || pol.blocking)) {
          const pn = comp.partNumber?.trim() || 'UNKNOWN';
          gaps.push(`${comp.designator}:${pn}[${pol.reasonCode}]`);
          addAgg(gapPartAgg, `${pn.toUpperCase()}|${pol.reasonCode}`, target.name, () => ({ partNumber: pn, reasonCode: pol.reasonCode, count: 0, boards: new Set() }));
        }
      });
      const durationMs = Date.now() - started;
      options.onProgress?.(`[${idx + 1}/${targets.length}] ${target.name}: ok, risk=${risk.length}, low=${low.length}, gap=${gaps.length} (${(durationMs / 1000).toFixed(1)}s)`);
      boards.push({
        ...target, ok: true, componentCount: scan.snapshot.components.length, netCount: scan.snapshot.nets.length,
        riskCount: risk.length, lowCount: low.length, gapCount: gaps.length, durationMs, gaps,
        riskFindings: risk.map((f) => `[${f.severity}] ${f.ruleId}: ${f.title} (${f.designators.slice(0, 3).join(',') || f.nets.slice(0, 2).join(',')})`),
      });
    } catch (err) {
      const durationMs = Date.now() - started, errMsg = err instanceof Error ? err.message : String(err);
      options.onProgress?.(`[${idx + 1}/${targets.length}] ${target.name}: err (${errMsg}) (${(durationMs / 1000).toFixed(1)}s)`);
      boards.push({ ...target, ok: false, error: errMsg, componentCount: 0, netCount: 0, riskCount: 0, lowCount: 0, gapCount: 0, durationMs, riskFindings: [], gaps: [] });
    }
  }
  const byCount = <T extends { count: number }>(arr: T[]) => arr.sort((a, b) => b.count - a.count);
  return {
    dirPath: resolve(options.dirPath), scannedAt: new Date().toISOString(), totalBoards: boards.length,
    passedScanCount: boards.filter((b) => b.ok).length, zeroRiskBoards: boards.filter((b) => b.ok && b.riskCount === 0).length, boards,
    topRiskRules: byCount([...riskRuleAgg.entries()].map(([ruleId, v]) => ({ ruleId, count: v.count, boards: [...v.boards], sampleTitle: v.sampleTitle }))),
    topLowRules: byCount([...lowRuleAgg.entries()].map(([ruleId, v]) => ({ ruleId, count: v.count, boards: [...v.boards] }))),
    topUnknownPowerNets: byCount([...unknownNetAgg.entries()].map(([net, v]) => ({ net, count: v.count, boards: [...v.boards] }))),
    topGapParts: byCount([...gapPartAgg.values()].map((v) => ({ partNumber: v.partNumber, reasonCode: v.reasonCode, count: v.count, boards: [...v.boards] }))),
  };
}

export function renderCorpusReportMarkdown(report: CorpusCalibrationReport): string {
  const lines = [
    '# OhmWatch 批量样本校准报告', `- 目录：\`${report.dirPath}\``,
    `- 扫描板数：${report.passedScanCount}/${report.totalBoards} | 零风险板数：${report.zeroRiskBoards}`, '',
    '## 各板扫描汇总', '| 板名 | 类型 | 器件/网络 | 风险告警 | 低危提示 | 芯片缺口 | 耗时 |', '| --- | :---: | :---: | :---: | :---: | :---: | :---: |',
    ...report.boards.map((b) => !b.ok
      ? `| ${b.name} | ${b.kind} | ERROR | - | - | - | ${(b.durationMs / 1000).toFixed(1)}s |`
      : `| ${b.name} | ${b.kind} | ${b.componentCount}/${b.netCount} | ${b.riskCount} | ${b.lowCount} | ${b.gapCount} | ${(b.durationMs / 1000).toFixed(1)}s |`),
  ];
  if (report.topRiskRules.length) lines.push('', '## 高频风险规则分布', ...report.topRiskRules.slice(0, 15).map((r) => `- \`${r.ruleId}\` (${r.count} 次 · ${r.boards.join(', ')}) — ${r.sampleTitle}`));
  if (report.topUnknownPowerNets.length) lines.push('', '## 未识别电压电源轨 Top 15', ...report.topUnknownPowerNets.slice(0, 15).map((n) => `- \`${n.net}\` (${n.count} 次 · ${n.boards.join(', ')})`));
  if (report.topGapParts.length) lines.push('', '## 高频未覆盖器件 Top 20', ...report.topGapParts.slice(0, 20).map((g) => `- \`${g.partNumber}\` [${g.reasonCode}] (${g.count} 次 · ${g.boards.join(', ')})`));
  const flagged = report.boards.filter((b) => !b.ok || b.riskCount > 0);
  if (flagged.length) {
    lines.push('', '## 有风险告警的板子明细');
    for (const b of flagged) {
      if (!b.ok) lines.push(`- **${b.name}** (ERROR): ${b.error || '未知错误'}`);
      else lines.push(`- **${b.name}** (${b.riskCount} 项风险):`, ...b.riskFindings.map((rf) => `  - ${rf}`));
    }
  }
  return lines.join('\n');
}
