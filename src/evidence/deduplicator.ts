// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding } from '../analyzer/rules.ts';
import type { VerifiedAuditFinding } from './schema.ts';

function normalizeRefToken(token: string): string {
  return token.trim().replace(/\(#\d+\)$/, '').toLowerCase();
}

function inferDefectTopic(text: string): string {
  const t = text.toLowerCase();
  if (/decoupl|去耦|退耦|滤波电容|旁路/.test(t)) return 'decouple';
  if (/voltage[-_ ]?range|过压|欠压|供电范围|额定电压|absolute max|离散/.test(t)) return 'voltage_range';
  if (/cross[-_ ]?voltage|电压域|电平冲突|5v[-_ ]?tolerant/.test(t)) return 'cross_domain';
  if (/pull[-_ ]?up|上拉/.test(t)) return 'pullup';
  if (/pull[-_ ]?down|下拉|cc[12]/.test(t)) return 'pulldown';
  if (/thermal|过热|热耗散|温升|ldo/.test(t)) return 'thermal';
  if (/derat|耐压裕量|dc[-_ ]?bias/.test(t)) return 'cap_derating';
  if (/限流|current[-_ ]?limit/.test(t)) return 'led_limit';
  if (/unconnected|float|open|悬空|未接/.test(t)) return 'floating_pin';
  return 'other';
}

export function isDuplicateOfDeterministic(
  candidate: { designators: string[]; nets: string[]; ruleId: string; title?: string; evidence?: string },
  deterministicFindings: AuditFinding[],
): boolean {
  const candDes = new Set(candidate.designators.map((d) => d.toLowerCase()));
  const candNets = new Set(candidate.nets.map(normalizeRefToken).filter(Boolean));
  if (candDes.size === 0) return false;

  const candTopic = inferDefectTopic(`${candidate.ruleId} ${candidate.title ?? ''} ${candidate.evidence ?? ''}`);

  for (const det of deterministicFindings) {
    if (det.ruleId.toLowerCase() === candidate.ruleId.toLowerCase()) return true;
    const detDes = det.designators.map((d) => d.toLowerCase());
    const sharesDes = detDes.some((d) => candDes.has(d));
    if (!sharesDes) continue;

    if (candNets.size > 0 && det.nets.length > 0) {
      const detNets = det.nets.map(normalizeRefToken);
      const sharedTokens = detNets.filter((n) => candNets.has(n));
      if (sharedTokens.length === 0) continue;

      // Exact pin-level overlap (e.g. U2.PROG) is a strong duplicate when topic is not explicitly different
      const hasPinLevelOverlap = sharedTokens.some((tok) => tok.includes('.'));
      const detTopic = inferDefectTopic(`${det.ruleId} ${det.title} ${det.evidence}`);

      if (hasPinLevelOverlap && (candTopic === detTopic || candTopic === 'other' || detTopic === 'floating_pin')) {
        return true;
      }
      // Net-level overlap (e.g. U1 on 3V3) is ONLY a duplicate when the defect topic matches!
      // Prevents dropping e.g. "U1 missing 100nF decoupling cap on 3V3" as duplicate of "U1 undervoltage on 3V3".
      if (candTopic !== 'other' && candTopic === detTopic) {
        return true;
      }
    }
  }
  return false;
}

export function semanticDedupeKey(f: VerifiedAuditFinding): string {
  const des = [...f.designators].map((d) => d.toLowerCase()).sort().join(',');
  const nets = [...f.nets].map(normalizeRefToken).sort().join(',');
  return `${f.ruleId.toLowerCase()}|${des}|${nets}|${f.title.trim().toLowerCase()}`;
}

export function deduplicateSemanticFindings(
  candidates: VerifiedAuditFinding[],
  deterministicFindings: AuditFinding[],
): {
  uniqueFindings: VerifiedAuditFinding[];
  duplicateDroppedCount: number;
} {
  const uniqueFindings: VerifiedAuditFinding[] = [];
  const seenKeys = new Set<string>();
  let duplicateDroppedCount = 0;

  for (const f of candidates) {
    if (isDuplicateOfDeterministic(f, deterministicFindings)) {
      duplicateDroppedCount++;
      continue;
    }
    const key = semanticDedupeKey(f);
    if (seenKeys.has(key)) {
      duplicateDroppedCount++;
      continue;
    }
    seenKeys.add(key);
    uniqueFindings.push(f);
  }

  return { uniqueFindings, duplicateDroppedCount };
}
