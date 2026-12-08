// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding } from '../analyzer/rules.ts';

export interface EvidenceDocumentRef {
  partNumber: string;
  revision: string;
  url: string;
  section: string;
  parameter: string;
}

export interface EvidenceAnchor {
  componentId: string;
  designator: string;
  pinId?: string;
  netId?: string;
  document?: EvidenceDocumentRef;
}

export type EvidenceStatus = 'CONFIRMED' | 'REVIEW_REQUIRED' | 'REJECTED';

export type ValidationLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'L5';

export interface VerifiedAuditFinding extends AuditFinding {
  evidenceStatus?: EvidenceStatus;
  validationLevel?: ValidationLevel;
  anchors?: EvidenceAnchor[];
}

export const MAX_RAW_RESPONSE_BYTES = 64 * 1024;
export const MAX_FINDINGS_PER_RESPONSE = 32;
