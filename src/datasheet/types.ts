// SPDX-License-Identifier: AGPL-3.0-only
import type { Severity } from '../analyzer/types.ts';

export type DatasheetCoverageRequirement = 'REQUIRED' | 'OPTIONAL' | 'NOT_APPLICABLE' | 'UNKNOWN';

export type DatasheetProfileTrustLevel =
  | 'BUILTIN_VERIFIED'
  | 'PROJECT_APPROVED'
  | 'PROJECT_UNVERIFIED'
  | 'INVALID';

export interface ComponentDatasheetCoveragePolicy {
  readonly uniqueId: string;
  readonly designator: string;
  readonly partNumber?: string;
  readonly matched: boolean;
  readonly trustLevel?: DatasheetProfileTrustLevel;
  readonly profileId?: string;
  readonly profileSha256?: string;
  readonly approvalId?: string;
  readonly requirement: DatasheetCoverageRequirement;
  readonly blocking: boolean;
  readonly reasonCode: string;
  readonly basis: string;
  readonly affectedRules: readonly string[];
  readonly coveredRules?: readonly string[];
  readonly missingConstraintRules?: readonly string[];
}

export const DATASHEET_COVERAGE_POLICY_VERSION = 'phase4.2.1-tiered-v1';
export const DATASHEET_TRUST_MODEL_VERSION = 'phase4.2.2-trust-boundary-v1';

export interface PinDatasheetRule {
  pinNameRegex: string;
  mustNotFloat?: boolean;
  /** Optional regex of forbidden net names (e.g. GND on active-low RESET, or 5V on CH340 V3). */
  mustNotConnectToNetRegex?: string;
  wrongNetRuleCode?: string;
  wrongNetTitle?: string;
  /** If true, this pin is an internal bias/gate-drive LDO output that must NOT power an external IC's positive supply input pin. */
  forbidExternalIcSupply?: boolean;
  externalSupplyRuleCode?: string;
  externalSupplyTitle?: string;
  /** Optional maximum capacitive load (in pF) directly connected from this pin's net to GND (e.g. buffered DAC / reference output). */
  maxCapacitiveLoadPf?: number;
  maxCapRuleCode?: string;
  maxCapTitle?: string;
  /** If true, capacitors decoupling this pin's net to GND must be low-ESR ceramic (flags high-ESR tantalum/electrolytic capacitors). */
  requireLowEsrCeramicCap?: boolean;
  capDielectricRuleCode?: string;
  capDielectricTitle?: string;
  whenSupplyAboveV?: number;
  severity: Severity;
  ruleCode: string;
  sectionRef: string;
  title: string;
  requirement: string;
  suggestion: string;
}

export interface LinearRegulatorThermalRule {
  vinPinRegex: string;
  voutNominal: number;
  minDropoutV: number;
  maxSafeDropV: number;
  rThetaJaCPerW: number;
  assumedLoadCurrentA: number;
  /** Optional minimum recommended input decoupling capacitance in µF from official datasheet. */
  minInputCapUf?: number;
  sectionRef: string;
}

export interface DatasheetVoltageConstraints {
  operatingRange?: { min: number; max: number; source: string };
  discreteRails?: { values: number[]; toleranceByRail?: Record<number, number>; source: string };
  absoluteMaximum?: { max: number; min?: number; source: string };
}

export interface DatasheetCapacitorRatedVoltageConstraint {
  valueV: number;
  source: string;
}

export interface DatasheetConstraintProfile {
  profileId: string;
  partNumberRegex: string;
  lcscIds?: string[];
  /** Explicit EP/thermal pad connection mandated by package datasheet; omit if unknown. */
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  epSectionRef?: string;
  voltageConstraints?: DatasheetVoltageConstraints;
  capacitorRatedVoltage?: DatasheetCapacitorRatedVoltageConstraint;
  summary: string;
  pinRules?: PinDatasheetRule[];
  linearRegulator?: LinearRegulatorThermalRule;
  /** Optional official datasheet document provenance metadata. */
  documentSource?: string;
  documentRevision?: string;
  documentSha256?: string;
}

export interface EvaluatedDatasheetProfile {
  readonly profile: DatasheetConstraintProfile;
  readonly source: 'builtin_profile' | 'project_datasheet_json';
  readonly trustLevel: DatasheetProfileTrustLevel;
  readonly profileSha256: string;
  readonly approvalId?: string;
  readonly trustReason: string;
  readonly fileName?: string;
}

export interface RejectedProjectDatasheetProfile {
  readonly fileName: string;
  readonly index: number;
  readonly profileId?: string;
  readonly reason: string;
}

export interface LoadProjectDatasheetProfilesWithTrustResult {
  readonly evaluatedProfiles: EvaluatedDatasheetProfile[];
  /** Profiles ordered by trust priority: PROJECT_APPROVED > BUILTIN_VERIFIED > PROJECT_UNVERIFIED. */
  readonly profiles: DatasheetConstraintProfile[];
  /** Strictly trusted profiles only: PROJECT_APPROVED + BUILTIN_VERIFIED (never PROJECT_UNVERIFIED). */
  readonly trustedProfiles: DatasheetConstraintProfile[];
  readonly warnings: string[];
  readonly rejectedProfiles: RejectedProjectDatasheetProfile[];
  readonly approvedProjectProfileCount: number;
  readonly unverifiedProjectProfileCount: number;
  readonly invalidProjectProfileCount: number;
}
