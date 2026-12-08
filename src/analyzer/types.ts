// SPDX-License-Identifier: AGPL-3.0-only
import type { BoardPolicy, WaivedFindingRecord } from '../policy/boardPolicy.ts';
import type { WorkflowStore } from '../security/approval.ts';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface AuditFinding {
  ruleId: string;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm';
  severity: Severity;
  title: string;
  designators: string[];
  nets: string[];
  evidence: string;
  suggestion: string;
  datasheetUrl?: string;
  /** V0.6.1 policy: true ONLY for DFM-UNANNOTATED-DESIGNATOR; all electrical/PCB rules are false. */
  autoFixable: boolean;
  reviewStatus?: 'CONFIRMED' | 'REVIEW_REQUIRED';
  /** P1-66: LCSC IDs / part numbers kept separate from component designators. */
  relatedParts?: string[];
  /** P1-66: PCB object type pairs (e.g. "Track↔Track") kept separate from component designators. */
  objectTypes?: string[];
  /** P3-69: Explicit truncation notice when evidence shows only a prefix of violations. */
  truncated?: { shown: number; total: number };
  /** P1-83 (10.2): Total violation count for aggregate findings (directionally evaluated in verify). */
  aggregate?: { total: number };
  /** P2-82 (10.3): Stable component uniqueIds used for designator-rename-invariant fingerprinting. */
  componentIds?: string[];
}

export interface DeterministicAuditOptions {
  /** Optional project root directory used to load custom `<projectRootDir>/datasheets/*.json` profiles. */
  projectRootDir?: string;
  /** Optional independent WorkflowStore used to verify PROJECT_APPROVED datasheet profiles. */
  store?: WorkflowStore;
  /** Optional PathGuard allowedRoots used when verifying project-bound datasheet approvals. */
  allowedRoots?: string[];
  /** Optional board-type policy customizing contextual thresholds, rule modes, and explicit waivers. */
  policy?: BoardPolicy;
}

export interface AuditCoverage {
  unknownRailNets: string[];
  unknownSupplySpecs: string[];
  unknownCapRated: string[];
  unknownMinVoltage?: string[];
  netlistUnavailable?: boolean;
  datasheetLoadWarnings?: string[];
  skippedRules?: string[];
  skippedByRule?: Record<string, number>;
  waivedFindings?: WaivedFindingRecord[];
}
