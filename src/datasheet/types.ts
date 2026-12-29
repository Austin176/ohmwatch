// SPDX-License-Identifier: AGPL-3.0-only
import type { Severity } from '../analyzer/types.ts';
import type { DeclarativeConstraint } from './declarativeConstraints.ts';
import type { DeviceCapabilityModel } from './deviceModels.ts';

export type DatasheetCoverageRequirement = 'REQUIRED' | 'OPTIONAL' | 'NOT_APPLICABLE' | 'UNKNOWN';
export type DatasheetProfileTrustLevel = 'BUILTIN_VERIFIED' | 'PROJECT_APPROVED' | 'PROJECT_UNVERIFIED' | 'INVALID';
export type DatasheetEvidenceTier =
  | 'A_DATASHEET_ERRATA' | 'B_APP_NOTE' | 'C_REF_DESIGN' | 'D_THIRD_PARTY_CATALOG' | 'E_CANDIDATE_INFERENCE';

export const DATASHEET_COVERAGE_POLICY_VERSION = 'phase4.2.1-tiered-v1';
export const DATASHEET_TRUST_MODEL_VERSION = 'phase4.2.2-trust-boundary-v1';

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

export interface PinDatasheetRule {
  pinNumber?: string;
  supplyPinName?: string;
  pinNameRegex: string;
  mustNotFloat?: boolean;
  mustNotConnectToNetRegex?: string;
  wrongNetRuleCode?: string;
  wrongNetTitle?: string;
  forbidExternalIcSupply?: boolean;
  externalSupplyRuleCode?: string;
  externalSupplyTitle?: string;
  maxCapacitiveLoadPf?: number;
  maxCapRuleCode?: string;
  maxCapTitle?: string;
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

export interface MosfetDeviceModel {
  channel: 'N' | 'P';
  vdsMaxV: number;
  vgsMaxV: number;
  vgsTestV?: number;
  rdsOnMaxOhm?: number;
  idContMaxA?: number;
  rThetaJaCPerW?: number;
  sectionRef: string;
}

export interface DigitalPinSpec {
  pinNameRegex: string;
  direction?: 'input' | 'output' | 'bidirectional' | 'open_drain';
  fiveVoltTolerant?: boolean;
  maxInputV?: number;
  /** Guaranteed push-pull levels for the specified operating conditions, never typical values. */
  vohMinV?: number;
  volMaxV?: number;
  supplyRangeV?: { min: number; max: number };
  vihMinV?: number;
  vilMaxV?: number;
  offStateTolerant?: boolean;
  sectionRef?: string;
}

export interface DatasheetConstraintProfile {
  profileId: string;
  partNumberRegex: string;
  lcscIds?: string[];
  epConnection?: 'GND' | 'VIN' | 'VOUT' | 'FLOAT';
  epSectionRef?: string;
  optionalPowerPinRegex?: string;
  ratedSupplyPins?: string[];
  voltageConstraints?: DatasheetVoltageConstraints;
  compatibleIoRails?: number[];
  fbVrefV?: number;
  fbVrefTolPct?: number;
  capacitorRatedVoltage?: DatasheetCapacitorRatedVoltageConstraint;
  summary: string;
  pinRules?: PinDatasheetRule[];
  linearRegulator?: LinearRegulatorThermalRule;
  mosfetModel?: MosfetDeviceModel;
  digitalPinSpecs?: DigitalPinSpec[];
  hasInternalXtalLoadCaps?: boolean;
  manufacturer?: string;
  exactPartNumbers?: string[];
  packageVariants?: string[];
  evidenceTier?: DatasheetEvidenceTier;
  errataNotes?: string[];
  verificationStatus?: 'verified' | 'candidate' | 'unverified';
  deviceModel?: 'ldo' | 'mosfet' | 'digital_ic' | 'dcdc' | 'charger' | 'transceiver' | 'sensor' | 'passive' | 'other';
  deviceCapabilities?: DeviceCapabilityModel[];
  verifiedFactKeys?: string[];
  declarativeConstraints?: DeclarativeConstraint[];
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
  readonly profiles: DatasheetConstraintProfile[];
  readonly trustedProfiles: DatasheetConstraintProfile[];
  readonly warnings: string[];
  readonly rejectedProfiles: RejectedProjectDatasheetProfile[];
  readonly approvedProjectProfileCount: number;
  readonly unverifiedProjectProfileCount: number;
  readonly invalidProjectProfileCount: number;
}
