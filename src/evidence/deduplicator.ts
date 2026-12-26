// SPDX-License-Identifier: AGPL-3.0-only
import { legacyFindingRefs } from '../analyzer/findingEvidence.ts';
import type { AuditFinding } from '../analyzer/rules.ts';
import type { VerifiedAuditFinding } from './schema.ts';

const normalizeRefToken = (token: string): string => token.trim().replace(/\(#\d+\)$/, '').toLowerCase();

const TOPIC_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['decouple', /decoupl|去耦|退耦|滤波电容|旁路/],
  ['voltage_range', /voltage[-_ ]?range|过压|欠压|供电范围|额定电压|absolute max|离散/],
  ['cross_domain', /cross[-_ ]?voltage|电压域|电平冲突|5v[-_ ]?tolerant/],
  ['pullup', /pull[-_ ]?up|上拉/],
  ['pulldown', /pull[-_ ]?down|下拉|cc[12]/],
  ['thermal', /thermal|过热|热耗散|温升|ldo/],
  ['cap_derating', /derat|耐压裕量|dc[-_ ]?bias/],
  ['led_limit', /限流|current[-_ ]?limit/],
  ['floating_pin', /unconnected|float|open|悬空|未接/],
];

function inferDefectTopic(text: string): string {
  const t = text.toLowerCase();
  return TOPIC_PATTERNS.find(([, re]) => re.test(t))?.[0] ?? 'other';
}

export function isDuplicateOfDeterministic(
  candidate: { designators: string[]; nets: string[]; ruleId: string; title?: string; evidence?: string },
  deterministicFindings: AuditFinding[],
): boolean {
  const candDes = new Set(candidate.designators.map((d) => d.toLowerCase()));
  if (candDes.size === 0) return false;
  const candNets = new Set(candidate.nets.map(normalizeRefToken).filter(Boolean));
  const candTopic = inferDefectTopic(`${candidate.ruleId} ${candidate.title ?? ''} ${candidate.evidence ?? ''}`);
  const candRuleLower = candidate.ruleId.toLowerCase();

  for (const det of deterministicFindings) {
    if (det.ruleId.toLowerCase() === candRuleLower) return true;
    if (!det.designators.some((d) => candDes.has(d.toLowerCase()))) continue;
    if (candNets.size === 0) continue;
    const shared = legacyFindingRefs(det).map(normalizeRefToken).filter((n) => candNets.has(n));
    if (shared.length === 0) continue;
    const detTopic = inferDefectTopic(`${det.ruleId} ${det.title} ${det.evidence}`);
    if (shared.some((tok) => tok.includes('.')) && (candTopic === detTopic || candTopic === 'other' || detTopic === 'floating_pin')) return true;
    if (candTopic !== 'other' && candTopic === detTopic) return true;
  }
  return false;
}

export function semanticDedupeKey(f: VerifiedAuditFinding): string {
  const des = f.designators.map((d) => d.toLowerCase()).sort().join(',');
  const nets = f.nets.map(normalizeRefToken).sort().join(',');
  return `${f.ruleId.toLowerCase()}|${des}|${nets}|${f.title.trim().toLowerCase()}`;
}

export function deduplicateSemanticFindings(
  candidates: VerifiedAuditFinding[],
  deterministicFindings: AuditFinding[],
): { uniqueFindings: VerifiedAuditFinding[]; duplicateDroppedCount: number } {
  const uniqueFindings: VerifiedAuditFinding[] = [];
  const seenKeys = new Set<string>();
  let duplicateDroppedCount = 0;
  for (const f of candidates) {
    const key = semanticDedupeKey(f);
    if (isDuplicateOfDeterministic(f, deterministicFindings) || seenKeys.has(key)) {
      duplicateDroppedCount++;
      continue;
    }
    seenKeys.add(key);
    uniqueFindings.push(f);
  }
  return { uniqueFindings, duplicateDroppedCount };
}
