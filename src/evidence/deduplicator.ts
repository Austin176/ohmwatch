import type { AuditFinding } from '../analyzer/rules.ts';
import type { VerifiedAuditFinding } from './schema.ts';

function normalizeRefToken(token: string): string {
  return token.trim().replace(/\(#\d+\)$/, '').toLowerCase();
}

export function isDuplicateOfDeterministic(
  candidate: { designators: string[]; nets: string[]; ruleId: string },
  deterministicFindings: AuditFinding[],
): boolean {
  const candDes = new Set(candidate.designators.map((d) => d.toLowerCase()));
  const candNets = new Set(candidate.nets.map(normalizeRefToken).filter(Boolean));
  if (candDes.size === 0) return false;

  for (const det of deterministicFindings) {
    if (det.ruleId.toLowerCase() === candidate.ruleId.toLowerCase()) return true;
    const detDes = det.designators.map((d) => d.toLowerCase());
    const sharesDes = detDes.some((d) => candDes.has(d));
    if (!sharesDes) continue;

    if (candNets.size > 0 && det.nets.length > 0) {
      const detNets = det.nets.map(normalizeRefToken);
      if (detNets.some((n) => candNets.has(n))) {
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
