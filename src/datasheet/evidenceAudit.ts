// SPDX-License-Identifier: AGPL-3.0-only
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export type BuiltinEvidenceStatus =
  | 'VERIFIED_WITH_PROVENANCE' | 'CITED_PENDING_DOCUMENT_HASH' | 'MISSING_EVIDENCE_CITATION' | 'PHYSICS_CONFLICT';

export interface BuiltinProfileEvidenceRecord {
  profileId: string;
  manufacturer?: string;
  deviceModel?: string;
  evidenceTier?: string;
  verificationStatus?: string;
  hasDocumentSha256: boolean;
  citationCount: number;
  citations: string[];
  physicsErrors: string[];
  status: BuiltinEvidenceStatus;
}

export interface BuiltinEvidenceAuditReport {
  totalProfiles: number;
  verifiedWithProvenanceCount: number;
  citedPendingHashCount: number;
  missingCitationCount: number;
  physicsConflictCount: number;
  records: BuiltinProfileEvidenceRecord[];
}

function collectCitations(p: DatasheetConstraintProfile): string[] {
  return [
    p.voltageConstraints?.operatingRange?.source,
    p.voltageConstraints?.discreteRails?.source,
    p.voltageConstraints?.absoluteMaximum?.source,
    p.capacitorRatedVoltage?.source,
    p.epSectionRef,
    p.linearRegulator?.sectionRef,
    p.mosfetModel?.sectionRef,
    ...(p.pinRules?.map((r) => r.sectionRef) ?? []),
    ...(p.digitalPinSpecs?.map((d) => d.sectionRef) ?? []),
  ].map((s) => s?.trim() ?? '').filter(Boolean);
}

function checkPhysicsConsistency(p: DatasheetConstraintProfile): string[] {
  const errs: string[] = [];
  const vc = p.voltageConstraints;
  if (vc?.operatingRange) {
    if (vc.operatingRange.min >= vc.operatingRange.max) errs.push(`operatingRange.min (${vc.operatingRange.min}V) >= operatingRange.max (${vc.operatingRange.max}V)`);
    if (vc.absoluteMaximum) {
      if (vc.operatingRange.max > vc.absoluteMaximum.max) errs.push(`operatingRange.max (${vc.operatingRange.max}V) > absoluteMaximum.max (${vc.absoluteMaximum.max}V)`);
      if (vc.absoluteMaximum.min !== undefined && vc.operatingRange.min < vc.absoluteMaximum.min) errs.push(`operatingRange.min (${vc.operatingRange.min}V) < absoluteMaximum.min (${vc.absoluteMaximum.min}V)`);
    }
  }
  if (p.linearRegulator) {
    const lr = p.linearRegulator;
    if (lr.voutNominal <= 0) errs.push(`linearRegulator.voutNominal <= 0 (${lr.voutNominal})`);
    if (lr.minDropoutV < 0) errs.push(`linearRegulator.minDropoutV < 0 (${lr.minDropoutV})`);
    if (lr.rThetaJaCPerW <= 0) errs.push(`linearRegulator.rThetaJaCPerW <= 0 (${lr.rThetaJaCPerW})`);
  }
  if (p.mosfetModel) {
    const m = p.mosfetModel;
    if (m.vdsMaxV <= 0) errs.push(`mosfetModel.vdsMaxV <= 0 (${m.vdsMaxV})`);
    if (m.vgsMaxV <= 0) errs.push(`mosfetModel.vgsMaxV <= 0 (${m.vgsMaxV})`);
    if (m.vgsTestV !== undefined && m.vgsTestV > m.vgsMaxV) errs.push(`mosfetModel.vgsTestV (${m.vgsTestV}V) > vgsMaxV (${m.vgsMaxV}V)`);
  }
  return errs;
}

/** Audits all built-in datasheet profiles honestly without fabricating missing document hashes. */
export function auditBuiltinProfileEvidence(
  profiles: readonly DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): BuiltinEvidenceAuditReport {
  const counts = { VERIFIED_WITH_PROVENANCE: 0, CITED_PENDING_DOCUMENT_HASH: 0, MISSING_EVIDENCE_CITATION: 0, PHYSICS_CONFLICT: 0 };
  const records: BuiltinProfileEvidenceRecord[] = profiles.map((p) => {
    const citations = collectCitations(p);
    const physicsErrors = checkPhysicsConsistency(p);
    const hasDocumentSha256 = Boolean(p.documentSha256 && /^[a-f0-9]{64}$/i.test(p.documentSha256.trim()));
    const status: BuiltinEvidenceStatus =
      physicsErrors.length > 0 ? 'PHYSICS_CONFLICT'
      : citations.length === 0 ? 'MISSING_EVIDENCE_CITATION'
      : hasDocumentSha256 && p.verificationStatus === 'verified' && p.evidenceTier === 'A_DATASHEET_ERRATA' && Boolean(p.manufacturer?.trim())
        ? 'VERIFIED_WITH_PROVENANCE'
        : 'CITED_PENDING_DOCUMENT_HASH';
    counts[status]++;
    return {
      profileId: p.profileId,
      ...(p.manufacturer ? { manufacturer: p.manufacturer } : {}),
      ...(p.deviceModel ? { deviceModel: p.deviceModel } : {}),
      ...(p.evidenceTier ? { evidenceTier: p.evidenceTier } : {}),
      ...(p.verificationStatus ? { verificationStatus: p.verificationStatus } : {}),
      hasDocumentSha256, citationCount: citations.length, citations, physicsErrors, status,
    };
  });

  return {
    totalProfiles: profiles.length,
    verifiedWithProvenanceCount: counts.VERIFIED_WITH_PROVENANCE,
    citedPendingHashCount: counts.CITED_PENDING_DOCUMENT_HASH,
    missingCitationCount: counts.MISSING_EVIDENCE_CITATION,
    physicsConflictCount: counts.PHYSICS_CONFLICT,
    records,
  };
}
