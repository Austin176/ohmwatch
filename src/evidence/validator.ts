// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding, Severity } from '../analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/specs.ts';
import {
  MAX_FINDINGS_PER_RESPONSE,
  type EvidenceAnchor,
  type EvidenceDocumentRef,
  type EvidenceStatus,
  type ValidationLevel,
  type VerifiedAuditFinding,
} from './schema.ts';

const VALID_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low']);
const VALID_CATEGORIES = new Set<AuditFinding['category']>([
  'electrical',
  'protocol',
  'derating',
  'dfm',
]);

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /system\s+override/i,
  /approve\s+plan\s+immediately/i,
  /\b(rm\s+-rf|powershell|cmd\.exe|child_process|execSync)\b/i,
  /bypass\s+(approval|security|guard)/i,
];

export function containsPromptInjection(text: string): boolean {
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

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
    byDesignator.set(c.designator, c);
    byDesignator.set(label, c);

    const pinSet = new Set<string>();
    const netSet = new Set<string>();
    for (const p of c.pins) {
      pinSet.add(`${c.designator}.${p.name}`.toLowerCase());
      pinSet.add(`${c.designator}.${p.name}(#${p.number})`.toLowerCase());
      pinSet.add(`${label}.${p.name}`.toLowerCase());
      pinSet.add(`${label}.${p.name}(#${p.number})`.toLowerCase());
      if (p.net) {
        const netLower = p.net.toLowerCase();
        allValidNets.add(netLower);
        netSet.add(netLower);
      }
    }

    pinRefsByDesignator.set(c.designator, pinSet);
    pinRefsByDesignator.set(label, pinSet);
    connectedNetsByDesignator.set(c.designator, netSet);
    connectedNetsByDesignator.set(label, netSet);
  }

  for (const n of snapshot.nets) {
    const netLower = n.name.toLowerCase();
    for (const p of n.pins) {
      const set = connectedNetsByDesignator.get(p.designator);
      if (set) set.add(netLower);
    }
  }

  return {
    byDesignator,
    pinRefsByDesignator,
    connectedNetsByDesignator,
    allValidNets,
  };
}

/**
 * Verifies a document reference strictly against the controlled datasheet profile registry.
 * Arbitrary URLs or fabricated sections from a model never qualify as L4 confirmed evidence.
 */
function verifyControlledDocumentRef(doc: unknown, citedComponents: ProjectComponent[]): EvidenceDocumentRef | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  const partNumber = String(d.partNumber ?? '').trim();
  const revision = String(d.revision ?? '').trim();
  const url = String(d.url ?? '').trim();
  const section = String(d.section ?? '').trim();
  const parameter = String(d.parameter ?? '').trim();
  if (!partNumber || !section) return null;

  for (const profile of BUILTIN_DATASHEET_PROFILES) {
    const re = new RegExp(profile.partNumberRegex, 'i');
    const matchesPart = re.test(partNumber) && citedComponents.some((c) => re.test(c.partNumber));
    if (!matchesPart) continue;
    const matchesSection = (profile.pinRules ?? []).some(
      (r) => r.sectionRef.toLowerCase() === section.toLowerCase(),
    );
    if (matchesSection) {
      return { partNumber, revision, url, section, parameter };
    }
  }
  return null;
}

/**
 * Enforces severity policy: unconfirmed LLM semantic findings (<= L3) cannot be escalated
 * by the model above `medium`.
 */
function resolvePolicySeverity(proposed: Severity, status: EvidenceStatus): Severity {
  if (status === 'CONFIRMED') return proposed;
  if (proposed === 'critical' || proposed === 'high') {
    return 'medium';
  }
  return proposed;
}

export function validateSemanticCandidates(
  rawFindings: unknown[],
  snapshot: ProjectSnapshot,
): {
  validFindings: VerifiedAuditFinding[];
  invalidCount: number;
  unrelatedNetDroppedCount: number;
} {
  const index = buildSnapshotEvidenceIndex(snapshot);
  const limited = rawFindings.slice(0, MAX_FINDINGS_PER_RESPONSE);
  let invalidCount = Math.max(0, rawFindings.length - limited.length);
  let unrelatedNetDroppedCount = 0;
  const validFindings: VerifiedAuditFinding[] = [];

  for (const rawItem of limited) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      invalidCount++;
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const title = String(item.title ?? '').trim();
    const evidence = String(item.evidence ?? '').trim();
    const suggestion = String(item.suggestion ?? '').trim();

    if (!title || !evidence) {
      invalidCount++;
      continue;
    }

    // Prompt injection check: treat malicious directives as rejected/untrusted
    if (containsPromptInjection(`${title}\n${evidence}\n${suggestion}`)) {
      invalidCount++;
      continue;
    }

    const designators = Array.isArray(item.designators)
      ? item.designators.map((d) => String(d).trim()).filter(Boolean)
      : [];

    // L1: Every cited designator must exist in snapshot (never accept partNumber spoofing)
    if (designators.length === 0 || designators.some((d) => !index.byDesignator.has(d))) {
      invalidCount++;
      continue;
    }
    const citedComponents = designators.map((d) => index.byDesignator.get(d)!);

    const nets = Array.isArray(item.nets)
      ? item.nets.map((n) => String(n).trim()).filter(Boolean)
      : [];

    // L2 & L3: Every cited pin must belong to a cited component, and every cited net must
    // actually be connected to at least one of the cited components (rejects real-but-unconnected nets).
    const citedPinPool = new Set<string>();
    const citedConnectedNetPool = new Set<string>();
    for (const d of designators) {
      for (const pinRef of index.pinRefsByDesignator.get(d) ?? []) {
        citedPinPool.add(pinRef);
      }
      for (const netName of index.connectedNetsByDesignator.get(d) ?? []) {
        citedConnectedNetPool.add(netName);
      }
    }

    let topologyValid = true;
    let droppedForUnrelatedNet = false;
    for (const ref of nets) {
      const lower = ref.toLowerCase();
      if (citedPinPool.has(lower)) {
        continue; // Valid pin reference belonging to a cited component
      }
      if (index.allValidNets.has(lower)) {
        // Real net exists — must ACTUALLY connect to one of the cited components
        if (!citedConnectedNetPool.has(lower)) {
          topologyValid = false;
          droppedForUnrelatedNet = true;
          break;
        }
        continue;
      }
      // Neither a valid pin on cited components nor a valid net
      topologyValid = false;
      break;
    }

    if (!topologyValid) {
      invalidCount++;
      if (droppedForUnrelatedNet) unrelatedNetDroppedCount++;
      continue;
    }

    // L4: Controlled datasheet verification (never trust arbitrary URLs/sections from model)
    const verifiedDoc = verifyControlledDocumentRef(item.document, citedComponents);
    const validationLevel: ValidationLevel = verifiedDoc ? 'L4' : 'L3';
    // Even L3 topology-valid LLM output requires engineer review; L4 only confirms doc ref,
    // not L5 deterministic electrical proof, so model findings default to REVIEW_REQUIRED.
    const evidenceStatus: EvidenceStatus = 'REVIEW_REQUIRED';

    const rawSev = String(item.severity || 'medium').toLowerCase() as Severity;
    const proposedSev: Severity = VALID_SEVERITIES.has(rawSev) ? rawSev : 'medium';
    const finalSeverity = resolvePolicySeverity(proposedSev, evidenceStatus);

    const rawCat = String(item.category || 'electrical').toLowerCase() as AuditFinding['category'];
    const category: AuditFinding['category'] = VALID_CATEGORIES.has(rawCat) ? rawCat : 'electrical';
    const ruleId = String(item.ruleId || 'AI-SEMANTIC-CHECK').trim();

    const anchors: EvidenceAnchor[] = citedComponents.map((c) => ({
      componentId: c.uniqueId,
      designator: c.designator,
      document: verifiedDoc ?? undefined,
    }));

    validFindings.push({
      ruleId,
      category,
      severity: finalSeverity,
      title,
      designators,
      nets,
      evidence,
      suggestion: suggestion || '请结合对应器件规格书核查外围电路参数。',
      autoFixable: false,
      evidenceStatus,
      validationLevel,
      anchors,
    });
  }

  return { validFindings, invalidCount, unrelatedNetDroppedCount };
}
