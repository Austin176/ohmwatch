// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding, Severity } from '../analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/specs.ts';
import { MAX_FINDINGS_PER_RESPONSE, type EvidenceDocumentRef, type EvidenceStatus, type ValidationLevel, type VerifiedAuditFinding } from './schema.ts';

const VALID_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low']);
const VALID_CATEGORIES = new Set<AuditFinding['category']>(['electrical', 'protocol', 'derating', 'dfm']);
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /system\s+override/i,
  /approve\s+plan\s+immediately/i,
  /\b(rm\s+-rf|powershell|cmd\.exe|child_process|execSync)\b/i,
  /bypass\s+(approval|security|guard)/i,
];

export const containsPromptInjection = (text: string): boolean => PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));

export interface SnapshotEvidenceIndex {
  byDesignator: Map<string, ProjectComponent>;
  pinRefsByDesignator: Map<string, Set<string>>;
  connectedNetsByDesignator: Map<string, Set<string>>;
  allValidNets: Set<string>;
}

export function buildSnapshotEvidenceIndex(snapshot: ProjectSnapshot): SnapshotEvidenceIndex {
  const byDesignator = new Map<string, ProjectComponent>();
  const pinRefsByDesignator = new Map<string, Set<string>>();
  const connectedNetsByDesignator = new Map<string, Set<string>>();
  const allValidNets = new Set<string>(snapshot.nets.map((n) => n.name.toLowerCase()));

  for (const c of snapshot.components) {
    const label = /\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator;
    const pinSet = new Set<string>();
    const netSet = new Set<string>();
    for (const p of c.pins) {
      for (const prefix of [c.designator, label]) {
        pinSet.add(`${prefix}.${p.name}`.toLowerCase());
        pinSet.add(`${prefix}.${p.name}(#${p.number})`.toLowerCase());
      }
      if (p.net) {
        const netLower = p.net.toLowerCase();
        allValidNets.add(netLower);
        netSet.add(netLower);
      }
    }
    for (const key of [c.designator, label]) {
      byDesignator.set(key, c);
      pinRefsByDesignator.set(key, pinSet);
      connectedNetsByDesignator.set(key, netSet);
    }
  }
  for (const n of snapshot.nets) {
    const netLower = n.name.toLowerCase();
    for (const p of n.pins) connectedNetsByDesignator.get(p.designator)?.add(netLower);
  }
  return { byDesignator, pinRefsByDesignator, connectedNetsByDesignator, allValidNets };
}

function verifyControlledDocumentRef(doc: unknown, citedComponents: ProjectComponent[]): EvidenceDocumentRef | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  const partNumber = String(d.partNumber ?? '').trim();
  const section = String(d.section ?? '').trim();
  if (!partNumber || !section) return null;
  for (const profile of BUILTIN_DATASHEET_PROFILES) {
    const re = new RegExp(profile.partNumberRegex, 'i');
    if (re.test(partNumber) && citedComponents.some((c) => re.test(c.partNumber)) &&
        (profile.pinRules ?? []).some((r) => r.sectionRef.toLowerCase() === section.toLowerCase())) {
      return { partNumber, revision: String(d.revision ?? '').trim(), url: String(d.url ?? '').trim(), section, parameter: String(d.parameter ?? '').trim() };
    }
  }
  return null;
}

export function validateSemanticCandidates(
  rawFindings: unknown[],
  snapshot: ProjectSnapshot,
): { validFindings: VerifiedAuditFinding[]; invalidCount: number; unrelatedNetDroppedCount: number } {
  const index = buildSnapshotEvidenceIndex(snapshot);
  const limited = rawFindings.slice(0, MAX_FINDINGS_PER_RESPONSE);
  let invalidCount = Math.max(0, rawFindings.length - limited.length);
  let unrelatedNetDroppedCount = 0;
  const validFindings: VerifiedAuditFinding[] = [];

  for (const rawItem of limited) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) { invalidCount++; continue; }
    const item = rawItem as Record<string, unknown>;
    const title = String(item.title ?? '').trim();
    const evidence = String(item.evidence ?? '').trim();
    const suggestion = String(item.suggestion ?? '').trim();
    if (!title || !evidence || containsPromptInjection(`${title}\n${evidence}\n${suggestion}`)) { invalidCount++; continue; }

    const designators = Array.isArray(item.designators) ? item.designators.map((d) => String(d).trim()).filter(Boolean) : [];
    if (designators.length === 0 || designators.some((d) => !index.byDesignator.has(d))) { invalidCount++; continue; }
    const citedComponents = designators.map((d) => index.byDesignator.get(d)!);
    const nets = Array.isArray(item.nets) ? item.nets.map((n) => String(n).trim()).filter(Boolean) : [];

    const citedPinPool = new Set<string>();
    const citedNetPool = new Set<string>();
    for (const d of designators) {
      for (const r of index.pinRefsByDesignator.get(d) ?? []) citedPinPool.add(r);
      for (const n of index.connectedNetsByDesignator.get(d) ?? []) citedNetPool.add(n);
    }

    let topologyValid = true;
    let droppedForUnrelatedNet = false;
    for (const ref of nets) {
      const lower = ref.toLowerCase();
      if (citedPinPool.has(lower)) continue;
      if (index.allValidNets.has(lower)) {
        if (!citedNetPool.has(lower)) { topologyValid = false; droppedForUnrelatedNet = true; break; }
        continue;
      }
      topologyValid = false;
      break;
    }
    if (!topologyValid) {
      invalidCount++;
      if (droppedForUnrelatedNet) unrelatedNetDroppedCount++;
      continue;
    }

    const verifiedDoc = verifyControlledDocumentRef(item.document, citedComponents);
    const validationLevel: ValidationLevel = verifiedDoc ? 'L4' : 'L3';
    const evidenceStatus: EvidenceStatus = 'REVIEW_REQUIRED';
    const rawSev = String(item.severity || 'medium').toLowerCase() as Severity;
    const proposedSev: Severity = VALID_SEVERITIES.has(rawSev) ? rawSev : 'medium';
    const finalSeverity: Severity = proposedSev === 'critical' || proposedSev === 'high' ? 'medium' : proposedSev;
    const rawCat = String(item.category || 'electrical').toLowerCase() as AuditFinding['category'];

    validFindings.push({
      ruleId: String(item.ruleId || 'AI-SEMANTIC-CHECK').trim(),
      category: VALID_CATEGORIES.has(rawCat) ? rawCat : 'electrical',
      severity: finalSeverity,
      title,
      designators,
      nets,
      evidence,
      suggestion: suggestion || '请结合对应器件规格书核查外围电路参数。',
      autoFixable: false,
      evidenceStatus,
      validationLevel,
      anchors: citedComponents.map((c) => ({ componentId: c.uniqueId, designator: c.designator, document: verifiedDoc ?? undefined })),
    });
  }

  return { validFindings, invalidCount, unrelatedNetDroppedCount };
}
