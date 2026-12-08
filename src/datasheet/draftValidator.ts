// SPDX-License-Identifier: AGPL-3.0-only
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
} from './profileLoader.ts';
import { validateProjectDatasheetProfile } from './profileValidation.ts';
import { runCrossDatasheetChecks } from './ruleExecutor.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export interface UncoveredIcGap {
  designator: string;
  partNumber: string;
  displayName: string;
  footprint?: string;
  pinCount: number;
  pinNames: string[];
  suggestedProfileId: string;
  suggestedFileName: string;
}

export interface PinRuleDryRunMatch {
  ruleCode: string;
  pinNameRegex: string;
  matchedPins: Array<{ designator: string; pinNumber: string; pinName: string; net: string }>;
}

export interface DatasheetDraftValidationResult {
  ok: boolean;
  profileId?: string;
  errors: string[];
  warnings: string[];
  matchedComponents: Array<{ designator: string; partNumber: string; pinCount: number }>;
  pinRuleMatches: PinRuleDryRunMatch[];
  unmatchedPinRules: string[];
  dryRunFindings: AuditFinding[];
}

function sanitizeProfileSlug(partNumber: string): string {
  return (
    partNumber
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'CUSTOM-IC'
  );
}

/**
 * Discovers active ICs on the board that are not covered by any currently trusted
 * datasheet profile (27 builtin verified + project-approved profiles).
 */
export function findUncoveredActiveIcs(
  snapshot: ProjectSnapshot,
  options?: { projectRootDir?: string; trustedProfiles?: DatasheetConstraintProfile[] },
): UncoveredIcGap[] {
  const trusted =
    options?.trustedProfiles ??
    loadProjectDatasheetProfilesWithTrust({ projectRootDir: options?.projectRootDir }).trustedProfiles;

  const gaps: UncoveredIcGap[] = [];
  const seenKey = new Set<string>();

  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false) continue;
    if (!isIcOrActive(comp)) continue;
    if (comp.pins.length < 4) continue; // Skip 2-3 pin diodes/transistors without IC pinouts
    const des = comp.designator.trim();
    if (/^(J|P|CN|CON|H|SW|KEY|BTN|LED|D|Q|Y|X|L|FB|F|TP|MH)\d*/i.test(des)) continue;

    const matched = matchDatasheetProfile(comp, trusted);
    if (matched) continue;

    const key = `${des.toUpperCase()}|${comp.partNumber.trim().toUpperCase()}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);

    const slug = sanitizeProfileSlug(comp.partNumber);
    gaps.push({
      designator: des || '?',
      partNumber: comp.partNumber,
      displayName: comp.displayName,
      ...(comp.footprint ? { footprint: comp.footprint } : {}),
      pinCount: comp.pins.length,
      pinNames: comp.pins.map((p) => `${p.name || p.number}(#${p.number})`).slice(0, 24),
      suggestedProfileId: `${slug}-CUSTOM`,
      suggestedFileName: `datasheets/${slug.toLowerCase()}.json`,
    });
  }

  return gaps.sort((a, b) => a.designator.localeCompare(b.designator));
}

function extractQuoteFields(obj: Record<string, unknown>): string {
  const q = obj.sourceQuote ?? obj.quote ?? obj.evidenceQuote;
  return typeof q === 'string' ? q.trim() : '';
}

/**
 * Validates an AI-extracted or hand-authored `datasheets/*.json` draft offline:
 * 1) Base schema & safety validation (`validateProjectDatasheetProfile`);
 * 2) Physics consistency checks (`operatingRange` inside `absoluteMaximum`);
 * 3) Evidence-grounding checks (`sectionRef` + `sourceQuote` to block hallucinated specs);
 * 4) Real-board pin dry-run preview when `snapshot` is provided (flags pinNameRegex matching
 *    zero real pins and previews the exact findings the draft would emit after approval).
 */
export function validateDatasheetDraft(params: {
  rawProfile: unknown;
  snapshot?: ProjectSnapshot;
  strictQuotes?: boolean;
}): DatasheetDraftValidationResult {
  const { rawProfile, snapshot, strictQuotes = false } = params;
  const errors: string[] = [];
  const warnings: string[] = [];

  const base = validateProjectDatasheetProfile(rawProfile);
  if (!base.ok) {
    return {
      ok: false,
      errors: [base.reason],
      warnings,
      matchedComponents: [],
      pinRuleMatches: [],
      unmatchedPinRules: [],
      dryRunFindings: [],
    };
  }

  const profile = base.profile;
  const rawObj = rawProfile as Record<string, unknown>;

  // Physics consistency check: operatingRange must lie inside absoluteMaximum
  const vc = profile.voltageConstraints;
  if (vc?.operatingRange && vc?.absoluteMaximum) {
    if (
      vc.operatingRange.min !== undefined &&
      vc.absoluteMaximum.min !== undefined &&
      vc.operatingRange.min < vc.absoluteMaximum.min
    ) {
      errors.push(
        `物理边界冲突：operatingRange.min (${vc.operatingRange.min}V) < absoluteMaximum.min (${vc.absoluteMaximum.min}V)。`,
      );
    }
    if (
      vc.operatingRange.max !== undefined &&
      vc.absoluteMaximum.max !== undefined &&
      vc.operatingRange.max > vc.absoluteMaximum.max
    ) {
      errors.push(
        `物理边界冲突：operatingRange.max (${vc.operatingRange.max}V) > absoluteMaximum.max (${vc.absoluteMaximum.max}V)。`,
      );
    }
  }

  // Evidence-grounding check: every pinRule should carry sectionRef + verbatim sourceQuote from the real PDF
  const pinRules = profile.pinRules ?? [];
  const rawPinRules = Array.isArray(rawObj.pinRules) ? rawObj.pinRules : [];
  for (let i = 0; i < pinRules.length; i++) {
    const pr = pinRules[i];
    const rawPr = (rawPinRules[i] ?? {}) as Record<string, unknown>;
    const quote = extractQuoteFields(rawPr);
    if (!pr.sectionRef || !pr.sectionRef.trim()) {
      errors.push(`pinRules[${i}] (${pr.ruleCode}) 缺少原厂手册章节号 sectionRef。`);
    }
    if (!quote) {
      const msg = `pinRules[${i}] (${pr.ruleCode}) 缺少原厂 PDF 原文摘录 sourceQuote（建议补齐以便人工 10 秒核验防幻觉）。`;
      if (strictQuotes) errors.push(msg);
      else warnings.push(msg);
    }
  }

  if (vc && !vc.operatingRange?.source && !vc.absoluteMaximum?.source) {
    const msg = 'voltageConstraints 缺少原厂手册章节来源 source 字段。';
    if (strictQuotes) errors.push(msg);
    else warnings.push(msg);
  }

  // Real-board pin dry-run preview
  const matchedComponents: DatasheetDraftValidationResult['matchedComponents'] = [];
  const pinRuleMatches: PinRuleDryRunMatch[] = [];
  const unmatchedPinRules: string[] = [];
  let dryRunFindings: AuditFinding[] = [];

  if (snapshot) {
    const matchedComps: ProjectComponent[] = [];
    for (const c of snapshot.components) {
      if (matchDatasheetProfile(c, [profile])) {
        matchedComps.push(c);
        matchedComponents.push({
          designator: c.designator,
          partNumber: c.partNumber,
          pinCount: c.pins.length,
        });
      }
    }

    if (matchedComps.length === 0) {
      warnings.push(
        `partNumberRegex "${profile.partNumberRegex}" 未命中当前工程中的任何器件（请核对芯片型号或正则）。`,
      );
    } else {
      for (const pr of pinRules) {
        const re = new RegExp(pr.pinNameRegex, 'i');
        const hits: PinRuleDryRunMatch['matchedPins'] = [];
        for (const c of matchedComps) {
          for (const p of c.pins) {
            if (re.test(p.name)) {
              hits.push({
                designator: c.designator,
                pinNumber: p.number,
                pinName: p.name,
                net: p.net || 'OPEN',
              });
            }
          }
        }
        pinRuleMatches.push({
          ruleCode: pr.ruleCode,
          pinNameRegex: pr.pinNameRegex,
          matchedPins: hits,
        });
        if (hits.length === 0) {
          unmatchedPinRules.push(pr.ruleCode);
          warnings.push(
            `引脚规则 ${pr.ruleCode} 的 pinNameRegex "${pr.pinNameRegex}" 在当前板卡命中器件上匹配到 0 个真实引脚（警惕 AI 编造引脚名）。`,
          );
        }
      }

      // Dry-run cross-datasheet rules with ONLY this draft profile to preview findings
      dryRunFindings = runCrossDatasheetChecks(snapshot, [profile]);
    }
  }

  return {
    ok: errors.length === 0,
    profileId: profile.profileId,
    errors,
    warnings,
    matchedComponents,
    pinRuleMatches,
    unmatchedPinRules,
    dryRunFindings,
  };
}

export function renderDatasheetExtractionPrompt(gap: UncoveredIcGap): string {
  return [
    `请阅读我提供的 ${gap.partNumber} 原厂 PDF 数据手册，为 OhmWatch 生成结构化规则草案文件 \`${gap.suggestedFileName}\`：`,
    `- 板上器件：\`${gap.designator}\`（型号 \`${gap.partNumber}\`，封装 \`${gap.footprint ?? '未知'}\`，真实引脚：${gap.pinNames.join(', ')}）`,
    `- 每条规则必须附带原厂 PDF 章节号 \`sectionRef\` 与原文摘录 \`sourceQuote\`，严禁凭记忆编造容值/耐压/引脚定义；`,
    `- 生成后请先运行 \`node src/index.ts datasheet validate --file ${gap.suggestedFileName} --project <工程路径> --strict-quotes\` 做真实引脚干跑预览，确认无误后再由我在终端执行 \`datasheet approve\`。`,
  ].join('\n');
}
