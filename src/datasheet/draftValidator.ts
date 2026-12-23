// SPDX-License-Identifier: AGPL-3.0-only
import type { PdfPageIndex } from './datasheetExtractor.ts';
import { verifyPdfCitation } from './factVerifier.ts';
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { loadProjectDatasheetProfilesWithTrust, matchDatasheetProfile } from './profileLoader.ts';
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
  /** Only pin-rule quotations are checked, never the correctness of the rule itself. */
  pinCitationStatus: 'PASS' | 'UNKNOWN';
  profileId?: string;
  errors: string[];
  warnings: string[];
  matchedComponents: Array<{ designator: string; partNumber: string; pinCount: number }>;
  pinRuleMatches: PinRuleDryRunMatch[];
  unmatchedPinRules: string[];
  dryRunFindings: AuditFinding[];
}

const sanitizeSlug = (pn: string) => pn.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'CUSTOM-IC';

/** Discovers active ICs on the board not covered by any currently trusted datasheet profile. */
export function findUncoveredActiveIcs(
  snapshot: ProjectSnapshot,
  options?: { projectRootDir?: string; trustedProfiles?: DatasheetConstraintProfile[] },
): UncoveredIcGap[] {
  const trusted = options?.trustedProfiles ?? loadProjectDatasheetProfilesWithTrust({ projectRootDir: options?.projectRootDir }).trustedProfiles;
  const gaps: UncoveredIcGap[] = [];
  const seen = new Set<string>();

  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false || !isIcOrActive(comp) || comp.pins.length < 4) continue;
    const des = comp.designator.trim();
    if (/^(J|P|CN|CON|H|SW|KEY|BTN|LED|D|Q|Y|X|L|FB|F|TP|MH)\d*/i.test(des)) continue;
    if (matchDatasheetProfile(comp, trusted)) continue;
    const key = `${des.toUpperCase()}|${comp.partNumber.trim().toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const slug = sanitizeSlug(comp.partNumber);
    gaps.push({
      designator: des || '?', partNumber: comp.partNumber, displayName: comp.displayName,
      ...(comp.footprint ? { footprint: comp.footprint } : {}),
      pinCount: comp.pins.length,
      pinNames: comp.pins.map((p) => `${p.name || p.number}(#${p.number})`).slice(0, 24),
      suggestedProfileId: `${slug}-CUSTOM`,
      suggestedFileName: `datasheets/${slug.toLowerCase()}.json`,
    });
  }
  return gaps.sort((a, b) => a.designator.localeCompare(b.designator));
}

/** Validates an AI-extracted or hand-authored `datasheets/*.json` draft offline with physics, quote, and pin dry-run checks. */
export function validateDatasheetDraft(params: {
  rawProfile: unknown;
  snapshot?: ProjectSnapshot;
  strictQuotes?: boolean;
  /** undefined preserves legacy validation. null means the requested ID was unavailable. */
  pdfIndex?: PdfPageIndex | null;
}): DatasheetDraftValidationResult {
  const { rawProfile, snapshot, strictQuotes = false } = params;
  const errors: string[] = [];
  const warnings: string[] = [];
  const base = validateProjectDatasheetProfile(rawProfile);
  if (!base.ok) {
    return { ok: false, pinCitationStatus: 'UNKNOWN', errors: [base.reason], warnings, matchedComponents: [], pinRuleMatches: [], unmatchedPinRules: [], dryRunFindings: [] };
  }

  const profile = base.profile;
  const rawObj = rawProfile as Record<string, unknown>;
  const vc = profile.voltageConstraints;
  if (vc?.operatingRange && vc?.absoluteMaximum) {
    if (vc.operatingRange.min !== undefined && vc.absoluteMaximum.min !== undefined && vc.operatingRange.min < vc.absoluteMaximum.min) {
      errors.push(`物理边界冲突：operatingRange.min (${vc.operatingRange.min}V) < absoluteMaximum.min (${vc.absoluteMaximum.min}V)。`);
    }
    if (vc.operatingRange.max !== undefined && vc.absoluteMaximum.max !== undefined && vc.operatingRange.max > vc.absoluteMaximum.max) {
      errors.push(`物理边界冲突：operatingRange.max (${vc.operatingRange.max}V) > absoluteMaximum.max (${vc.absoluteMaximum.max}V)。`);
    }
  }

  const pushQuoteIssue = (msg: string) => (strictQuotes ? errors : warnings).push(msg);
  const pinRules = profile.pinRules ?? [];
  const rawPinRules = Array.isArray(rawObj.pinRules) ? rawObj.pinRules : [];
  const index = params.pdfIndex;
  let allVerified = !!index && pinRules.length > 0;
  if (index === null) errors.push('UNKNOWN: trusted PDF index unavailable.');
  if (index && !pinRules.length) errors.push('UNKNOWN: no pin-rule citations to verify.');
  pinRules.forEach((pr, i) => {
    const rawPr = (rawPinRules[i] ?? {}) as Record<string, unknown>;
    const q = rawPr.sourceQuote ?? rawPr.quote ?? rawPr.evidenceQuote;
    if (index) {
      const hash = rawPr.documentSha256 === undefined ? rawObj.documentSha256 : rawPr.documentSha256;
      const page = rawPr.page;
      if (typeof hash !== 'string' || typeof page !== 'number' || typeof q !== 'string' ||
          (rawObj.documentSha256 !== undefined && rawObj.documentSha256 !== hash) ||
          verifyPdfCitation(index, { documentSha256: hash, page, sourceQuote: q }) !== 'PASS' ||
          !index.search(q).some(hit => hit.documentSha256 === hash && hit.page === page && hit.sourceQuote.includes(q))) {
        allVerified = false;
        errors.push(`UNKNOWN: pinRules[${i}] citation could not be verified against the specified PDF page.`);
      }
    }
    if (!pr.sectionRef?.trim()) errors.push(`pinRules[${i}] (${pr.ruleCode}) 缺少原厂手册章节号 sectionRef。`);
    if (typeof q !== 'string' || !q.trim()) {
      pushQuoteIssue(`pinRules[${i}] (${pr.ruleCode}) 缺少原厂 PDF 原文摘录 sourceQuote（建议补齐以便人工 10 秒核验防幻觉）。`);
    }
  });
  if (vc && !vc.operatingRange?.source && !vc.absoluteMaximum?.source) {
    pushQuoteIssue('voltageConstraints 缺少原厂手册章节来源 source 字段。');
  }

  const matchedComponents: DatasheetDraftValidationResult['matchedComponents'] = [];
  const pinRuleMatches: PinRuleDryRunMatch[] = [];
  const unmatchedPinRules: string[] = [];
  let dryRunFindings: AuditFinding[] = [];

  if (snapshot) {
    const matchedComps = snapshot.components.filter((c) => Boolean(matchDatasheetProfile(c, [profile])));
    matchedComps.forEach((c) => matchedComponents.push({ designator: c.designator, partNumber: c.partNumber, pinCount: c.pins.length }));

    if (matchedComps.length === 0) {
      warnings.push(`partNumberRegex "${profile.partNumberRegex}" 未命中当前工程中的任何器件（请核对芯片型号或正则）。`);
    } else {
      for (const pr of pinRules) {
        const re = new RegExp(pr.pinNameRegex, 'i');
        const matchedPins = matchedComps.flatMap((c) =>
          c.pins.filter((p) => re.test(p.name)).map((p) => ({ designator: c.designator, pinNumber: p.number, pinName: p.name, net: p.net || 'OPEN' })),
        );
        pinRuleMatches.push({ ruleCode: pr.ruleCode, pinNameRegex: pr.pinNameRegex, matchedPins });
        if (matchedPins.length === 0) {
          unmatchedPinRules.push(pr.ruleCode);
          warnings.push(`引脚规则 ${pr.ruleCode} 的 pinNameRegex "${pr.pinNameRegex}" 在当前板卡命中器件上匹配到 0 个真实引脚（警惕 AI 编造引脚名）。`);
        }
      }
      dryRunFindings = runCrossDatasheetChecks(snapshot, [profile]);
    }
  }

  return { ok: errors.length === 0, pinCitationStatus: allVerified ? 'PASS' : 'UNKNOWN', profileId: profile.profileId, errors, warnings, matchedComponents, pinRuleMatches, unmatchedPinRules, dryRunFindings };
}

export function renderDatasheetExtractionPrompt(gap: UncoveredIcGap): string {
  return [
    `请阅读我提供的 ${gap.partNumber} 原厂 PDF 数据手册，为 OhmWatch 生成结构化规则草案文件 \`${gap.suggestedFileName}\`：`,
    `- 板上器件：\`${gap.designator}\`（型号 \`${gap.partNumber}\`，封装 \`${gap.footprint ?? '未知'}\`，真实引脚：${gap.pinNames.join(', ')}）`,
    `- 每条规则必须附带原厂 PDF 章节号 \`sectionRef\` 与原文摘录 \`sourceQuote\`，严禁凭记忆编造容值/耐压/引脚定义；`,
    `- 生成后请先运行 \`node src/index.ts datasheet validate --file ${gap.suggestedFileName} --project <工程路径> --strict-quotes\` 做真实引脚干跑预览，确认无误后再由我在终端执行 \`datasheet approve\`。`,
  ].join('\n');
}
