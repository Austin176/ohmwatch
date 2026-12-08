import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  formatCompLabel,
  isCapacitor,
  isIcOrActive,
  isTantalumOrElectrolyticCapacitor,
} from '../analyzer/componentClassifiers.ts';
import {
  GROUND_NET_RE,
  POSITIVE_POWER_PIN_RE,
  extractCapacitorRatedVoltage,
  parseCapacitanceUf,
  parseVoltageFromNetName,
} from '../analyzer/netParsers.ts';
import type { AuditCoverage, AuditFinding, Severity } from '../analyzer/types.ts';
import {
  computeDatasheetProfileHash,
  verifyDatasheetProfileApproval,
  type WorkflowStore,
} from '../security/approval.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';

export { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';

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

const DANGEROUS_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_SELF_DECLARED_TRUST_KEYS = new Set([
  'trusted',
  'trustLevel',
  'approved',
  'approvalStatus',
  'approvalId',
  'approvedBy',
  'approvedAt',
  'verified',
  'builtin',
]);
const VALID_EP_CONNECTIONS = new Set(['GND', 'VIN', 'VOUT', 'FLOAT']);
const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const NESTED_QUANTIFIER_REDOS_RE = /\([^)]*[+*][^)]*\)[+*{]/;
const CANARY_UNRELATED_MPN_A = '__OHMWATCH_CANARY_UNRELATED_MPN_99999__';
const CANARY_UNRELATED_MPN_B = 'ZZZ_NEVER_MATCH_CANARY_00000';
const FORGED_CATCHALL_REGEX_PATTERNS = new Set([
  '.*',
  '.+',
  '^.*$',
  '^.+$',
  '^.*',
  '^.+',
  '.*$',
  '.+$',
  '^',
  '$',
  '[^]*',
  '[\\s\\S]*',
  '^[\\s\\S]*$',
]);

function hasDangerousKeysRecursive(value: unknown, depth = 0): string | null {
  if (depth > 16 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = hasDangerousKeysRecursive(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_PROFILE_KEYS.has(key)) return key;
    const found = hasDangerousKeysRecursive((value as Record<string, unknown>)[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function validateSafePartNumberRegex(pattern: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 256) {
    return { ok: false, reason: 'missing or invalid partNumberRegex' };
  }
  const normalizedRe = trimmed.replace(/\s+/g, '');
  if (FORGED_CATCHALL_REGEX_PATTERNS.has(normalizedRe)) {
    return { ok: false, reason: `catch-all partNumberRegex "${pattern}" is rejected (anti-forgery policy)` };
  }
  if (NESTED_QUANTIFIER_REDOS_RE.test(trimmed)) {
    return { ok: false, reason: `unsafe nested-quantifier partNumberRegex "${pattern}" is rejected` };
  }
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'i');
  } catch (err) {
    return { ok: false, reason: `invalid partNumberRegex: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (re.test('') || (re.test(CANARY_UNRELATED_MPN_A) && re.test(CANARY_UNRELATED_MPN_B))) {
    return { ok: false, reason: `overly broad catch-all partNumberRegex "${pattern}" is rejected (anti-forgery policy)` };
  }
  return { ok: true };
}

function validateSafePinNameRegex(pattern: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 256) {
    return { ok: false, reason: 'pinRules entry missing pinNameRegex' };
  }
  const normalizedRe = trimmed.replace(/\s+/g, '');
  if (FORGED_CATCHALL_REGEX_PATTERNS.has(normalizedRe) || NESTED_QUANTIFIER_REDOS_RE.test(trimmed)) {
    return { ok: false, reason: `pinRules entry has unsafe catch-all/ReDoS pinNameRegex "${pattern}"` };
  }
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'i');
  } catch {
    return { ok: false, reason: `pinRules entry has invalid pinNameRegex "${pattern}"` };
  }
  if (re.test('')) {
    return { ok: false, reason: `pinRules entry pinNameRegex "${pattern}" must not match empty string` };
  }
  return { ok: true };
}

export function hasValidVoltageConstraints(profile?: DatasheetConstraintProfile): boolean {
  const vc = profile?.voltageConstraints;
  if (!vc || typeof vc !== 'object') return false;
  const hasOp = Boolean(
    vc.operatingRange &&
      typeof vc.operatingRange.min === 'number' &&
      typeof vc.operatingRange.max === 'number' &&
      Number.isFinite(vc.operatingRange.min) &&
      Number.isFinite(vc.operatingRange.max) &&
      vc.operatingRange.min <= vc.operatingRange.max &&
      typeof vc.operatingRange.source === 'string' &&
      vc.operatingRange.source.trim().length > 0,
  );
  const hasDisc = Boolean(
    vc.discreteRails &&
      Array.isArray(vc.discreteRails.values) &&
      vc.discreteRails.values.length > 0 &&
      vc.discreteRails.values.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
      typeof vc.discreteRails.source === 'string' &&
      vc.discreteRails.source.trim().length > 0,
  );
  const hasAbs = Boolean(
    vc.absoluteMaximum &&
      typeof vc.absoluteMaximum.max === 'number' &&
      Number.isFinite(vc.absoluteMaximum.max) &&
      (vc.absoluteMaximum.min === undefined ||
        (typeof vc.absoluteMaximum.min === 'number' &&
          Number.isFinite(vc.absoluteMaximum.min) &&
          vc.absoluteMaximum.min <= vc.absoluteMaximum.max)) &&
      typeof vc.absoluteMaximum.source === 'string' &&
      vc.absoluteMaximum.source.trim().length > 0,
  );
  return hasOp || hasDisc || hasAbs;
}

export function hasValidEpConnection(profile?: DatasheetConstraintProfile): boolean {
  return Boolean(profile?.epConnection && VALID_EP_CONNECTIONS.has(profile.epConnection));
}

export function hasValidPinRules(profile?: DatasheetConstraintProfile): boolean {
  if (!profile?.pinRules || !Array.isArray(profile.pinRules) || profile.pinRules.length === 0) {
    return false;
  }
  return profile.pinRules.every(
    (r) =>
      r &&
      typeof r === 'object' &&
      typeof r.ruleCode === 'string' &&
      r.ruleCode.trim().length > 0 &&
      typeof r.sectionRef === 'string' &&
      r.sectionRef.trim().length > 0 &&
      typeof r.pinNameRegex === 'string' &&
      validateSafePinNameRegex(r.pinNameRegex).ok,
  );
}

export function hasValidLinearRegulator(profile?: DatasheetConstraintProfile): boolean {
  const lr = profile?.linearRegulator;
  if (!lr || typeof lr !== 'object') return false;
  if (typeof lr.vinPinRegex !== 'string' || !lr.vinPinRegex.trim()) return false;
  try {
    new RegExp(lr.vinPinRegex, 'i');
  } catch {
    return false;
  }
  return (
    typeof lr.voutNominal === 'number' &&
    Number.isFinite(lr.voutNominal) &&
    typeof lr.minDropoutV === 'number' &&
    Number.isFinite(lr.minDropoutV) &&
    typeof lr.maxSafeDropV === 'number' &&
    Number.isFinite(lr.maxSafeDropV) &&
    typeof lr.rThetaJaCPerW === 'number' &&
    Number.isFinite(lr.rThetaJaCPerW) &&
    typeof lr.assumedLoadCurrentA === 'number' &&
    Number.isFinite(lr.assumedLoadCurrentA) &&
    (lr.minInputCapUf === undefined ||
      (typeof lr.minInputCapUf === 'number' && Number.isFinite(lr.minInputCapUf) && lr.minInputCapUf > 0)) &&
    typeof lr.sectionRef === 'string' &&
    lr.sectionRef.trim().length > 0
  );
}

export function hasValidCapacitorRatedVoltage(profile?: DatasheetConstraintProfile): boolean {
  const cv = profile?.capacitorRatedVoltage;
  return Boolean(
    cv &&
      typeof cv === 'object' &&
      typeof cv.valueV === 'number' &&
      Number.isFinite(cv.valueV) &&
      cv.valueV > 0 &&
      typeof cv.source === 'string' &&
      cv.source.trim().length > 0,
  );
}

/**
 * Returns ONLY the rule IDs genuinely covered by validated structured constraints on the profile.
 * Never infers rule coverage from free-form `summary` prose alone.
 */
export function getProfileCoveredRules(profile?: DatasheetConstraintProfile): string[] {
  if (!profile) return [];
  const rules: string[] = [];
  if (hasValidVoltageConstraints(profile)) {
    rules.push('ELEC-POWER-VOLTAGE-RANGE');
  }
  if (hasValidEpConnection(profile)) {
    rules.push('ELEC-EP-CONNECTION-REVIEW', 'DS-EP-WRONG-NET');
  }
  if (hasValidPinRules(profile)) {
    rules.push('CROSS-DATASHEET-PIN-RULES');
  }
  if (hasValidLinearRegulator(profile)) {
    rules.push('DS-LDO-DROPOUT-UNDERVOLT', 'DS-LDO-THERMAL-DISSIPATION');
  }
  if (hasValidCapacitorRatedVoltage(profile)) {
    rules.push('DERATE-CAP-VOLTAGE');
  }
  return rules;
}

export function validateProjectDatasheetProfile(raw: unknown): { ok: true; profile: DatasheetConstraintProfile } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'profile must be a plain JSON object' };
  }
  const dangerousKey = hasDangerousKeysRecursive(raw);
  if (dangerousKey) {
    return { ok: false, reason: `forbidden key "${dangerousKey}" in datasheet profile` };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SELF_DECLARED_TRUST_KEYS.has(key)) {
      return {
        ok: false,
        reason: `self-declared trust/approval field "${key}" is forbidden in project datasheet profile`,
      };
    }
  }
  if (typeof obj.profileId !== 'string' || !obj.profileId.trim() || obj.profileId.trim().length > 128) {
    return { ok: false, reason: 'missing or invalid profileId' };
  }
  if (typeof obj.partNumberRegex !== 'string') {
    return { ok: false, reason: 'missing or invalid partNumberRegex' };
  }
  const pnRegexCheck = validateSafePartNumberRegex(obj.partNumberRegex);
  if (!pnRegexCheck.ok) {
    return pnRegexCheck;
  }
  if (typeof obj.summary !== 'string' || !obj.summary.trim()) {
    return { ok: false, reason: 'missing or empty summary' };
  }
  if (obj.lcscIds !== undefined) {
    if (!Array.isArray(obj.lcscIds) || !obj.lcscIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
      return { ok: false, reason: 'lcscIds must be an array of non-empty strings' };
    }
  }
  if (obj.epConnection !== undefined) {
    if (typeof obj.epConnection !== 'string' || !VALID_EP_CONNECTIONS.has(obj.epConnection)) {
      return { ok: false, reason: `invalid epConnection "${String(obj.epConnection)}"` };
    }
  }
  if (obj.epSectionRef !== undefined) {
    if (typeof obj.epSectionRef !== 'string' || !obj.epSectionRef.trim()) {
      return { ok: false, reason: 'epSectionRef must be a non-empty string' };
    }
  }
  if (obj.documentSource !== undefined && (typeof obj.documentSource !== 'string' || !obj.documentSource.trim())) {
    return { ok: false, reason: 'documentSource must be a non-empty string' };
  }
  if (obj.documentRevision !== undefined && (typeof obj.documentRevision !== 'string' || !obj.documentRevision.trim())) {
    return { ok: false, reason: 'documentRevision must be a non-empty string' };
  }
  if (obj.documentSha256 !== undefined && (typeof obj.documentSha256 !== 'string' || !SHA256_HEX_RE.test(obj.documentSha256.trim()))) {
    return { ok: false, reason: 'documentSha256 must be a valid 64-character hex SHA-256 digest' };
  }
  if (obj.capacitorRatedVoltage !== undefined) {
    const cv = obj.capacitorRatedVoltage as Record<string, unknown>;
    if (
      !cv ||
      typeof cv !== 'object' ||
      Array.isArray(cv) ||
      typeof cv.valueV !== 'number' ||
      !Number.isFinite(cv.valueV) ||
      cv.valueV <= 0 ||
      typeof cv.source !== 'string' ||
      !cv.source.trim()
    ) {
      return { ok: false, reason: 'invalid capacitorRatedVoltage constraint' };
    }
  }
  if (obj.pinRules !== undefined) {
    if (!Array.isArray(obj.pinRules)) {
      return { ok: false, reason: 'pinRules must be an array' };
    }
    for (const pr of obj.pinRules) {
      if (!pr || typeof pr !== 'object' || Array.isArray(pr)) {
        return { ok: false, reason: 'pinRules entry must be an object' };
      }
      const r = pr as Record<string, unknown>;
      if (typeof r.ruleCode !== 'string' || !r.ruleCode.trim()) {
        return { ok: false, reason: 'pinRules entry missing ruleCode' };
      }
      if (typeof r.pinNameRegex !== 'string') {
        return { ok: false, reason: 'pinRules entry missing pinNameRegex' };
      }
      const pinReCheck = validateSafePinNameRegex(r.pinNameRegex);
      if (!pinReCheck.ok) {
        return pinReCheck;
      }
      if (typeof r.sectionRef !== 'string' || !r.sectionRef.trim()) {
        return { ok: false, reason: 'pinRules entry missing sectionRef' };
      }
      if (r.mustNotConnectToNetRegex !== undefined) {
        if (typeof r.mustNotConnectToNetRegex !== 'string' || !r.mustNotConnectToNetRegex.trim()) {
          return { ok: false, reason: 'pinRules entry has invalid mustNotConnectToNetRegex' };
        }
        try {
          new RegExp(r.mustNotConnectToNetRegex, 'i');
        } catch {
          return { ok: false, reason: `pinRules entry has invalid mustNotConnectToNetRegex "${r.mustNotConnectToNetRegex}"` };
        }
      }
      if (r.severity !== undefined && (typeof r.severity !== 'string' || !VALID_SEVERITIES.has(r.severity))) {
        return { ok: false, reason: `pinRules entry has invalid severity "${String(r.severity)}"` };
      }
      if (r.whenSupplyAboveV !== undefined && (typeof r.whenSupplyAboveV !== 'number' || !Number.isFinite(r.whenSupplyAboveV))) {
        return { ok: false, reason: 'pinRules entry has invalid whenSupplyAboveV' };
      }
      if (r.forbidExternalIcSupply !== undefined && typeof r.forbidExternalIcSupply !== 'boolean') {
        return { ok: false, reason: 'pinRules entry has invalid forbidExternalIcSupply' };
      }
      if (r.requireLowEsrCeramicCap !== undefined && typeof r.requireLowEsrCeramicCap !== 'boolean') {
        return { ok: false, reason: 'pinRules entry has invalid requireLowEsrCeramicCap' };
      }
      if (
        r.maxCapacitiveLoadPf !== undefined &&
        (typeof r.maxCapacitiveLoadPf !== 'number' || !Number.isFinite(r.maxCapacitiveLoadPf) || r.maxCapacitiveLoadPf <= 0)
      ) {
        return { ok: false, reason: 'pinRules entry has invalid maxCapacitiveLoadPf' };
      }
    }
  }
  if (obj.voltageConstraints !== undefined) {
    if (!obj.voltageConstraints || typeof obj.voltageConstraints !== 'object' || Array.isArray(obj.voltageConstraints)) {
      return { ok: false, reason: 'voltageConstraints must be an object' };
    }
    const vc = obj.voltageConstraints as Record<string, unknown>;
    let hasAnyVcField = false;
    if (vc.operatingRange !== undefined) {
      hasAnyVcField = true;
      const or = vc.operatingRange as Record<string, unknown>;
      if (
        !or ||
        typeof or !== 'object' ||
        Array.isArray(or) ||
        typeof or.min !== 'number' ||
        typeof or.max !== 'number' ||
        !Number.isFinite(or.min) ||
        !Number.isFinite(or.max) ||
        or.min > or.max ||
        typeof or.source !== 'string' ||
        !or.source.trim()
      ) {
        return { ok: false, reason: 'invalid voltageConstraints.operatingRange' };
      }
    }
    if (vc.discreteRails !== undefined) {
      hasAnyVcField = true;
      const dr = vc.discreteRails as Record<string, unknown>;
      if (
        !dr ||
        typeof dr !== 'object' ||
        Array.isArray(dr) ||
        !Array.isArray(dr.values) ||
        dr.values.length === 0 ||
        !dr.values.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
        typeof dr.source !== 'string' ||
        !dr.source.trim()
      ) {
        return { ok: false, reason: 'invalid voltageConstraints.discreteRails' };
      }
      if (dr.toleranceByRail !== undefined) {
        if (!dr.toleranceByRail || typeof dr.toleranceByRail !== 'object' || Array.isArray(dr.toleranceByRail)) {
          return { ok: false, reason: 'invalid voltageConstraints.discreteRails.toleranceByRail' };
        }
        for (const v of Object.values(dr.toleranceByRail as Record<string, unknown>)) {
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
            return { ok: false, reason: 'invalid tolerance value in voltageConstraints.discreteRails.toleranceByRail' };
          }
        }
      }
    }
    if (vc.absoluteMaximum !== undefined) {
      hasAnyVcField = true;
      const am = vc.absoluteMaximum as Record<string, unknown>;
      if (
        !am ||
        typeof am !== 'object' ||
        Array.isArray(am) ||
        typeof am.max !== 'number' ||
        !Number.isFinite(am.max) ||
        (am.min !== undefined && (typeof am.min !== 'number' || !Number.isFinite(am.min) || am.min > am.max)) ||
        typeof am.source !== 'string' ||
        !am.source.trim()
      ) {
        return { ok: false, reason: 'invalid voltageConstraints.absoluteMaximum' };
      }
    }
    if (!hasAnyVcField) {
      return { ok: false, reason: 'voltageConstraints must specify operatingRange, discreteRails, or absoluteMaximum' };
    }
  }
  if (obj.linearRegulator !== undefined) {
    if (!hasValidLinearRegulator(obj as unknown as DatasheetConstraintProfile)) {
      return { ok: false, reason: 'invalid linearRegulator constraint' };
    }
  }

  // Phase 4.2.2 Anti-Forgery Gate: reject constraint-less summary-only (e.g. 3-field) profiles!
  const candidateProfile = obj as unknown as DatasheetConstraintProfile;
  const hasActionableConstraint =
    hasValidVoltageConstraints(candidateProfile) ||
    hasValidEpConnection(candidateProfile) ||
    hasValidPinRules(candidateProfile) ||
    hasValidLinearRegulator(candidateProfile) ||
    hasValidCapacitorRatedVoltage(candidateProfile);

  if (!hasActionableConstraint) {
    return {
      ok: false,
      reason:
        'profile lacks actionable electrical/pin/thermal constraints (summary-only profile is rejected)',
    };
  }

  return { ok: true, profile: candidateProfile };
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

export function loadProjectDatasheetProfilesWithTrust(options?: {
  projectRootDir?: string;
  projectId?: string;
  store?: WorkflowStore;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  now?: Date;
}): LoadProjectDatasheetProfilesWithTrustResult {
  const approvedProject: EvaluatedDatasheetProfile[] = [];
  const unverifiedProject: EvaluatedDatasheetProfile[] = [];
  const warnings: string[] = [];
  const rejectedProfiles: RejectedProjectDatasheetProfile[] = [];

  if (options?.projectRootDir) {
    const dsDir = join(options.projectRootDir, 'datasheets');
    if (existsSync(dsDir)) {
      for (const fn of readdirSync(dsDir).sort()) {
        if (!fn.toLowerCase().endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
          const items = Array.isArray(parsed) ? parsed : [parsed];
          items.forEach((item, idx) => {
            const checked = validateProjectDatasheetProfile(item);
            if (!checked.ok) {
              const rawId =
                item && typeof item === 'object' && typeof (item as Record<string, unknown>).profileId === 'string'
                  ? String((item as Record<string, unknown>).profileId)
                  : undefined;
              warnings.push(`${fn}[${idx}]: rejected invalid datasheet profile (${checked.reason})`);
              rejectedProfiles.push({
                fileName: fn,
                index: idx,
                ...(rawId ? { profileId: rawId } : {}),
                reason: checked.reason,
              });
              return;
            }

            const profileSha256 = computeDatasheetProfileHash(checked.profile);
            if (options.store) {
              const verification = verifyDatasheetProfileApproval(options.store, {
                projectPath: options.projectRootDir!,
                projectId: options.projectId,
                allowedRoots: options.allowedRoots,
                enforceAllowedRoots: options.enforceAllowedRoots,
                profileId: checked.profile.profileId,
                profileSha256,
                now: options.now,
              });
              if (verification.approved && verification.approval) {
                approvedProject.push({
                  profile: checked.profile,
                  source: 'project_datasheet_json',
                  trustLevel: 'PROJECT_APPROVED',
                  profileSha256,
                  approvalId: verification.approval.approvalId,
                  trustReason: verification.reason,
                  fileName: fn,
                });
              } else {
                unverifiedProject.push({
                  profile: checked.profile,
                  source: 'project_datasheet_json',
                  trustLevel: 'PROJECT_UNVERIFIED',
                  profileSha256,
                  trustReason: verification.reason,
                  fileName: fn,
                });
              }
            } else {
              unverifiedProject.push({
                profile: checked.profile,
                source: 'project_datasheet_json',
                trustLevel: 'PROJECT_UNVERIFIED',
                profileSha256,
                trustReason: 'NO_APPROVAL_STORE',
                fileName: fn,
              });
            }
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          warnings.push(`${fn}: ${reason}`);
          rejectedProfiles.push({
            fileName: fn,
            index: 0,
            reason,
          });
        }
      }
    }
  }

  const builtinEvaluated: EvaluatedDatasheetProfile[] = BUILTIN_DATASHEET_PROFILES.map((profile) => ({
    profile,
    source: 'builtin_profile',
    trustLevel: 'BUILTIN_VERIFIED',
    profileSha256: computeDatasheetProfileHash(profile),
    trustReason: 'BUILTIN_VERIFIED',
  }));

  // Trust-priority order: PROJECT_APPROVED > BUILTIN_VERIFIED > PROJECT_UNVERIFIED
  // Ensures an untrusted project JSON can NEVER shadow a BUILTIN_VERIFIED profile!
  const evaluatedProfiles = [...approvedProject, ...builtinEvaluated, ...unverifiedProject];
  const trustedProfiles = [...approvedProject.map((e) => e.profile), ...BUILTIN_DATASHEET_PROFILES];

  return {
    evaluatedProfiles,
    profiles: evaluatedProfiles.map((e) => e.profile),
    trustedProfiles,
    warnings,
    rejectedProfiles,
    approvedProjectProfileCount: approvedProject.length,
    unverifiedProjectProfileCount: unverifiedProject.length,
    invalidProjectProfileCount: rejectedProfiles.length,
  };
}

export function loadProjectDatasheetProfilesWithWarnings(projectRootDir?: string): {
  profiles: DatasheetConstraintProfile[];
  warnings: string[];
} {
  const loaded = loadProjectDatasheetProfilesWithTrust({ projectRootDir });
  return { profiles: loaded.profiles, warnings: loaded.warnings };
}

const ACTIVE_POWER_PIN_RE = /^(vcc|vdd|vin|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5)$/i;
const EXPOSED_PAD_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
const CRYSTAL_POLICY_RE =
  /\b(crystal|xtal|oscillator|resonator|tcxo|vcxo)\b|\d+(?:\.\d+)?\s*(?:mhz|khz)\b|晶振|晶体|谐振器|振荡器/i;
const RESISTOR_EVIDENCE_RE = /\bres(istor)?\b|厚膜电阻|贴片电阻|电阻|\d+(?:\.\d+)?\s*(?:m?ω|kω|mω|ohm)\b/i;
const CAPACITOR_EVIDENCE_RE = /\b(cap|capacitor|mlcc|tantalum|electrolytic)\b|\d+(?:\.\d+)?\s*(?:pf|nf|uf|µf)|容值|电容|钽/i;
const INDUCTOR_EVIDENCE_RE = /\b(inductor|ferrite|bead|choke)\b|\d+(?:\.\d+)?\s*(?:nh|uh|µh|mh)\b|电感|磁珠/i;
const LED_EVIDENCE_RE = /\bled\b|发光二极管|发光颜色|正向压降/i;
const LED_ELECTRICAL_PARAM_RE = /(?:vf|正向压降|forward\s*voltage)(?:\s*\([^)]*\))?\s*[:：)]*\s*\d+(?:\.\d+)?\s*v/i;
const CONNECTOR_EVIDENCE_RE =
  /\b(type[-_ ]?c|usbc|usb|conn|connector|header|pinheader|socket|terminal|jst|xh|molex|fpc|ffc|receptacle)\b|连接器|排针|排母|端子|插座/i;
const ACTIVE_IC_DESIGNATOR_RE = /^(u|ic)(\d+|\?|_[a-z0-9_]+)$/i;
const IC_FOOTPRINT_POLICY_RE = /\b(sop|soic|tssop|msop|qfn|qfp|lqfp|bga|lga|to-252|to-263|sot-23-5|sot-223|esop|dip-\d+)\b/i;

/**
 * Evidence-based device-level, rule-level, and trust-boundary Datasheet Coverage Policy classifier
 * (Phase 4.2.1 + Phase 4.2.2).
 * - Never guesses solely by designator name.
 * - Never allows PROJECT_UNVERIFIED or INVALID project profiles to unblock REQUIRED/UNKNOWN components.
 * - Even when a BUILTIN_VERIFIED or PROJECT_APPROVED profile matches, verifies rule-level parameter
 *   completeness (voltageConstraints, epConnection, capacitor ratedVoltage, valid pinRules) and
 *   never clears unknownCapRated or unknownSupplySpecs without authoritative structured evidence.
 */
export function classifyComponentDatasheetCoverage(params: {
  comp: ProjectComponent;
  matchedProfile?: DatasheetConstraintProfile;
  matchedProfileTrustLevel?: DatasheetProfileTrustLevel;
  matchedProfileApprovalId?: string;
  matchedProfileSha256?: string;
  matchedProfileTrustReason?: string;
  auditCoverage?: AuditCoverage;
  index?: number;
}): ComponentDatasheetCoveragePolicy {
  const {
    comp,
    matchedProfile,
    matchedProfileApprovalId,
    matchedProfileSha256,
    matchedProfileTrustReason,
    auditCoverage,
    index = 0,
  } = params;
  const uniqueId = comp.uniqueId?.trim() || `idx_${index}`;
  const designator = comp.designator?.trim() || uniqueId;
  const pn = comp.partNumber?.trim() || '';
  const descText = `${comp.partNumber} ${comp.displayName} ${comp.value ?? ''} ${comp.description ?? ''}`;
  const pinCount = comp.pins.length;
  const hasActivePowerPin = comp.pins.some((p) => ACTIVE_POWER_PIN_RE.test(p.name));
  const hasExposedPad = comp.pins.some((p) => EXPOSED_PAD_RE.test(p.name));
  const isActiveIcDesignator = ACTIVE_IC_DESIGNATOR_RE.test(designator);
  const hasIcFootprint = Boolean(comp.footprint && IC_FOOTPRINT_POLICY_RE.test(comp.footprint));
  const isCapDesignator = /^c(\d+|\?|_[a-z0-9_]+)$/i.test(designator);
  const isCrystalByEvidence =
    !isActiveIcDesignator &&
    (/^(x|y|xtal|osc)(\d+|\?|_[a-z0-9_]+)$/i.test(designator) || CRYSTAL_POLICY_RE.test(descText));
  const isCapByEvidence =
    !isActiveIcDesignator &&
    !isCrystalByEvidence &&
    pinCount === 2 &&
    !hasActivePowerPin &&
    (isCapDesignator || CAPACITOR_EVIDENCE_RE.test(descText)) &&
    CAPACITOR_EVIDENCE_RE.test(descText);
  const label = /\?$/.test(designator) ? `${designator}[${pn}]` : designator;

  const inUnknownCapRated = Boolean(
    auditCoverage?.unknownCapRated?.some((entry) => entry === label || entry === designator || (pn && entry.includes(pn))),
  );
  const inUnknownSupplySpecs = Boolean(
    auditCoverage?.unknownSupplySpecs?.some((entry) => entry.startsWith(`${label}:`) || entry.startsWith(`${designator}:`)),
  );

  // Determine effective trust level (fail-closed: non-builtin profiles default to PROJECT_UNVERIFIED)
  const effectiveTrustLevel: DatasheetProfileTrustLevel | undefined = matchedProfile
    ? params.matchedProfileTrustLevel ??
      (BUILTIN_DATASHEET_PROFILES.includes(matchedProfile) ? 'BUILTIN_VERIFIED' : 'PROJECT_UNVERIFIED')
    : undefined;
  const isTrustedProfile =
    effectiveTrustLevel === 'BUILTIN_VERIFIED' || effectiveTrustLevel === 'PROJECT_APPROVED';

  // 1. Matched a TRUSTED profile (BUILTIN_VERIFIED or PROJECT_APPROVED) -> still enforce rule-level parameter completeness!
  if (matchedProfile && isTrustedProfile) {
    const coveredRules = getProfileCoveredRules(matchedProfile);
    const missingConstraintRules: string[] = [];
    const missingReasons: string[] = [];

    const profileHasVoltage = hasValidVoltageConstraints(matchedProfile);
    const profileHasEp = hasValidEpConnection(matchedProfile);
    const profileHasCapRated = hasValidCapacitorRatedVoltage(matchedProfile);

    // 1a. unknownCapRated or unrated capacitor MUST have reliable rated voltage evidence
    const capMissingRated =
      inUnknownCapRated || (isCapByEvidence && extractCapacitorRatedVoltage(comp) === null);
    if (capMissingRated && !profileHasCapRated) {
      missingConstraintRules.push('DERATE-CAP-VOLTAGE');
      missingReasons.push('profile lacks verified capacitor ratedVoltage evidence');
    }

    // 1b. unknownSupplySpecs MUST have valid voltageConstraints
    if (inUnknownSupplySpecs && !profileHasVoltage) {
      missingConstraintRules.push('ELEC-POWER-VOLTAGE-RANGE');
      missingReasons.push('profile lacks valid voltageConstraints for unresolved supplyVoltage');
    }

    // 1c. Exposed Pad component MUST have explicit epConnection
    if (hasExposedPad && !profileHasEp) {
      missingConstraintRules.push('ELEC-EP-CONNECTION-REVIEW');
      missingReasons.push('profile lacks explicit epConnection constraint for Exposed Pad');
    }

    // 1d. Active IC / multi-pin semiconductor MUST have valid voltageConstraints
    const isActiveIc = isActiveIcDesignator || hasIcFootprint || hasActivePowerPin || pinCount >= 5;
    if (isActiveIc && !profileHasVoltage && !missingConstraintRules.includes('ELEC-POWER-VOLTAGE-RANGE')) {
      missingConstraintRules.push('ELEC-POWER-VOLTAGE-RANGE');
      missingReasons.push('critical IC profile lacks valid operatingRange/discreteRails/absoluteMaximum voltageConstraints');
    }

    if (missingConstraintRules.length > 0) {
      const primaryReasonCode = missingConstraintRules.includes('DERATE-CAP-VOLTAGE')
        ? 'PROFILE_MISSING_CAPACITOR_RATED_VOLTAGE'
        : missingConstraintRules.includes('ELEC-EP-CONNECTION-REVIEW')
          ? 'PROFILE_MISSING_EP_CONNECTION'
          : inUnknownSupplySpecs
            ? 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS_FOR_UNKNOWN_SUPPLY'
            : 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS';

      return {
        uniqueId,
        designator,
        ...(pn ? { partNumber: pn } : {}),
        matched: true,
        trustLevel: effectiveTrustLevel,
        profileId: matchedProfile.profileId,
        ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}),
        ...(matchedProfileApprovalId ? { approvalId: matchedProfileApprovalId } : {}),
        requirement: 'REQUIRED',
        blocking: true,
        reasonCode: primaryReasonCode,
        basis: `Matched ${effectiveTrustLevel} profile "${matchedProfile.profileId}", but required rule constraints are incomplete (${missingReasons.join('; ')}).`,
        affectedRules: Array.from(new Set([...coveredRules, ...missingConstraintRules])),
        coveredRules,
        missingConstraintRules,
      };
    }

    return {
      uniqueId,
      designator,
      ...(pn ? { partNumber: pn } : {}),
      matched: true,
      trustLevel: effectiveTrustLevel,
      profileId: matchedProfile.profileId,
      ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}),
      ...(matchedProfileApprovalId ? { approvalId: matchedProfileApprovalId } : {}),
      requirement: 'REQUIRED',
      blocking: false,
      reasonCode:
        effectiveTrustLevel === 'BUILTIN_VERIFIED'
          ? 'MATCHED_BUILTIN_VERIFIED_PROFILE'
          : 'MATCHED_PROJECT_APPROVED_PROFILE',
      basis: `Matched ${effectiveTrustLevel} datasheet profile "${matchedProfile.profileId}" with verified rule-level constraints (${coveredRules.join(', ') || 'none'}).`,
      affectedRules: coveredRules,
      coveredRules,
    };
  }

  // Helper to attach unverified/invalid profile metadata without ever clearing blocking
  const attachUntrustedProfileMeta = (
    base: ComponentDatasheetCoveragePolicy,
  ): ComponentDatasheetCoveragePolicy => {
    if (!matchedProfile || !effectiveTrustLevel) return base;
    if (!base.blocking) {
      return {
        ...base,
        trustLevel: effectiveTrustLevel,
        profileId: matchedProfile.profileId,
        ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}),
      };
    }
    return {
      ...base,
      matched: false,
      trustLevel: effectiveTrustLevel,
      profileId: matchedProfile.profileId,
      ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}),
      blocking: true,
      reasonCode:
        effectiveTrustLevel === 'INVALID'
          ? 'PROJECT_PROFILE_INVALID'
          : 'PROJECT_PROFILE_UNVERIFIED',
      basis: `${base.basis} Project profile "${matchedProfile.profileId}" is ${effectiveTrustLevel} (${matchedProfileTrustReason || 'unapproved'}) and cannot unblock REQUIRED/UNKNOWN coverage.`,
    };
  };

  // 2. Missing partNumber -> UNKNOWN (conservative fail-closed)
  if (!pn) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      matched: false,
      requirement: 'UNKNOWN',
      blocking: true,
      reasonCode: 'MISSING_PART_NUMBER',
      basis: 'Component lacks a non-empty partNumber; datasheet necessity cannot be safely determined.',
      affectedRules: ['ELEC-POWER-VOLTAGE-RANGE', 'DERATE-CAP-VOLTAGE', 'CROSS-DATASHEET-PIN-RULES'],
    });
  }

  // 3. Rule-level dependency overrides (fail-closed whenever an active deterministic rule lacks required electrical parameters)
  if (inUnknownCapRated) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE',
      basis: 'DERATE-CAP-VOLTAGE requires rated voltage evidence, which is missing from trusted project attributes and trusted datasheet profiles.',
      affectedRules: ['DERATE-CAP-VOLTAGE'],
    });
  }

  if (inUnknownSupplySpecs) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'RULE_REQUIRES_SUPPLY_VOLTAGE_SPEC',
      basis: 'ELEC-POWER-VOLTAGE-RANGE encountered an unparsed or ambiguous supplyVoltage attribute without a trusted datasheet profile.',
      affectedRules: ['ELEC-POWER-VOLTAGE-RANGE'],
    });
  }

  if (hasExposedPad) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'RULE_REQUIRES_EP_POTENTIAL',
      basis: 'Component has an Exposed Pad (EP) pin whose mandated potential requires a trusted datasheet profile.',
      affectedRules: ['ELEC-EP-CONNECTION-REVIEW', 'ELEC-IC-UNCONNECTED-POWER'],
    });
  }

  // 4. Device-level structural + attribute evidence classification

  // 4a. Standard 2-pin passive resistor (multi-signal: designator OR resistor evidence + 2 pins + no active power pin)
  const isResDesignator = /^r([npak]?\d+|\?|_[a-z0-9_]+)$/i.test(designator);
  if (!isActiveIcDesignator && pinCount === 2 && !hasActivePowerPin && (isResDesignator || RESISTOR_EVIDENCE_RE.test(descText)) && RESISTOR_EVIDENCE_RE.test(descText)) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'NOT_APPLICABLE',
      blocking: false,
      reasonCode: 'STANDARD_PASSIVE_RESISTOR_NO_PROFILE_REQUIRED',
      basis: '2-pin passive resistor verified by structural pin count and component value/description; current deterministic rules require topology only.',
      affectedRules: ['PROTO-I2C-MISSING-PULLUP', 'ELEC-LED-CURRENT-LIMIT', 'ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED'],
    });
  }

  // 4b. Standard 2-pin passive capacitor — rule-level check for rated voltage!
  if (isCapByEvidence) {
    const ratedV = extractCapacitorRatedVoltage(comp);
    if (ratedV !== null && Number.isFinite(ratedV) && ratedV > 0) {
      return attachUntrustedProfileMeta({
        uniqueId,
        designator,
        partNumber: pn,
        matched: false,
        requirement: 'NOT_APPLICABLE',
        blocking: false,
        reasonCode: 'CAPACITOR_RATED_VOLTAGE_PROVIDED_BY_PROJECT_ATTRS',
        basis: `2-pin passive capacitor has trusted rated voltage (${ratedV}V) in project attributes; DERATE-CAP-VOLTAGE can run without a separate datasheet profile.`,
        affectedRules: ['DERATE-CAP-VOLTAGE', 'ELEC-CAP-POLARITY-REVERSED', 'DFM-JLCPCB-SMT-EXTENDED'],
      });
    }
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE',
      basis: '2-pin capacitor lacks trusted rated voltage in project attributes and has no trusted datasheet profile; DERATE-CAP-VOLTAGE cannot verify voltage derating.',
      affectedRules: ['DERATE-CAP-VOLTAGE'],
    });
  }

  // 4c. Standard 2-pin passive inductor / ferrite bead
  const isIndDesignator = /^(l|fb)(\d+|\?)$/i.test(designator);
  if (!isActiveIcDesignator && pinCount === 2 && !hasActivePowerPin && isIndDesignator && INDUCTOR_EVIDENCE_RE.test(descText)) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'OPTIONAL',
      blocking: false,
      reasonCode: 'PASSIVE_INDUCTOR_OPTIONAL_PROFILE',
      basis: '2-pin passive inductor/bead; current deterministic rules do not require saturation current profile, disclosed as optional coverage gap.',
      affectedRules: ['ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED'],
    });
  }

  // 4c-2. Passive quartz crystal / resonator (never misclassify 18pF/20pF load-cap text as a capacitor)
  if (isCrystalByEvidence && !hasActivePowerPin && pinCount <= 4) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'OPTIONAL',
      blocking: false,
      reasonCode: 'PASSIVE_CRYSTAL_OPTIONAL_PROFILE',
      basis: 'Passive crystal/resonator verified by designator/frequency metadata; current deterministic rules do not require a crystal datasheet profile.',
      affectedRules: ['ELEC-ISOLATED-COMPONENT'],
    });
  }

  // 4d. Discrete LED vs active/parameter-missing LED
  const isLedDesignator = /^(led|d)(\d+|\?)$/i.test(designator);
  if (!isActiveIcDesignator && (isLedDesignator || LED_EVIDENCE_RE.test(descText)) && LED_EVIDENCE_RE.test(descText)) {
    const hasVfOrElectricalMeta =
      LED_ELECTRICAL_PARAM_RE.test(descText) || Boolean(comp.ratedVoltage && comp.ratedVoltage.trim());
    if (pinCount === 2 && !hasActivePowerPin && hasVfOrElectricalMeta) {
      return attachUntrustedProfileMeta({
        uniqueId,
        designator,
        partNumber: pn,
        matched: false,
        requirement: 'OPTIONAL',
        blocking: false,
        reasonCode: 'DISCRETE_LED_WITH_PROJECT_VF_OPTIONAL_PROFILE',
        basis: '2-pin discrete LED provides forward voltage/electrical metadata in project attributes; ELEC-LED-CURRENT-LIMIT checks series-resistor topology (disclosed as optional).',
        affectedRules: ['ELEC-LED-CURRENT-LIMIT'],
      });
    }
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'LED_MISSING_ELECTRICAL_PARAMS_OR_MULTI_PIN',
      basis: 'LED lacks forward-voltage metadata in project attributes or has >2 pins (smart/driver LED); trusted datasheet profile is required.',
      affectedRules: ['ELEC-LED-CURRENT-LIMIT', 'ELEC-POWER-VOLTAGE-RANGE'],
    });
  }

  // 4e. Passive connector (e.g., USB-C receptacle, pin header) — strictly exclude active IC designators (U1/IC1) & IC footprints
  const isConnDesignator = /^(usbc|usb|j|p|cn|con|h)(\d+|\?)$/i.test(designator);
  if (!isActiveIcDesignator && !hasIcFootprint && (isConnDesignator || CONNECTOR_EVIDENCE_RE.test(descText)) && CONNECTOR_EVIDENCE_RE.test(descText)) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'OPTIONAL',
      blocking: false,
      reasonCode: 'PASSIVE_CONNECTOR_OPTIONAL_PROFILE',
      basis: 'Passive electromechanical connector verified by designator/description/footprint; protocol rules (e.g. PROTO-USBC-CC-PULLDOWN) rely on pin names & topology (disclosed as optional).',
      affectedRules: ['PROTO-USBC-CC-PULLDOWN', 'ELEC-ISOLATED-COMPONENT'],
    });
  }

  // 4f. Active IC (designator U*/IC*, IC footprint, active power pins, or >=5 non-connector pins) -> REQUIRED (fail-closed)
  if (isActiveIcDesignator || hasIcFootprint || hasActivePowerPin || pinCount >= 5) {
    return attachUntrustedProfileMeta({
      uniqueId,
      designator,
      partNumber: pn,
      matched: false,
      requirement: 'REQUIRED',
      blocking: true,
      reasonCode: 'ACTIVE_IC_REQUIRES_CONTROLLED_DATASHEET',
      basis: 'Active IC or multi-pin semiconductor requires a trusted datasheet profile to verify supply limits, pin constraints, and thermal/EP rules.',
      affectedRules: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-IC-UNCONNECTED-POWER', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'CROSS-DATASHEET-PIN-RULES'],
    });
  }

  // 5. Fallback: UNKNOWN (conservative fail-closed)
  return attachUntrustedProfileMeta({
    uniqueId,
    designator,
    partNumber: pn,
    matched: false,
    requirement: 'UNKNOWN',
    blocking: true,
    reasonCode: 'UNCLASSIFIED_COMPONENT_CONSERVATIVE_FAIL_CLOSED',
    basis: 'Component lacks sufficient structural/attribute evidence to classify as optional or not-applicable; kept fail-closed as UNKNOWN.',
    affectedRules: ['ELEC-POWER-VOLTAGE-RANGE', 'CROSS-DATASHEET-PIN-RULES'],
  });
}

export function loadProjectDatasheetProfiles(projectRootDir?: string): DatasheetConstraintProfile[] {
  return loadProjectDatasheetProfilesWithWarnings(projectRootDir).profiles;
}

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  // P3-34: Do not match bare-IC datasheet profiles against assembled breakout modules (e.g. TP4056-MODULE)
  if (/[-_ ]module\b|模块/i.test(`${comp.partNumber} ${comp.displayName}`)) {
    return undefined;
  }
  return profiles.find((p) => {
    if (comp.lcscId && p.lcscIds?.includes(comp.lcscId)) return true;
    return new RegExp(p.partNumberRegex, 'i').test(comp.partNumber);
  });
}

function getComponentSupplyVoltage(comp: ProjectComponent): number | null {
  // P1-29: Scan ALL positive power pins and take the highest rail so e.g. VDD(3V3) cannot mask VCC(5V)
  let maxV: number | null = null;
  for (const p of comp.pins) {
    if (!p.net || !/^(vcc|vdd|vin|vbus|vbat|vddio|vccio|vdd5)$/i.test(p.name)) continue;
    const v = parseVoltageFromNetName(p.net);
    if (v !== null && (maxV === null || v > maxV)) {
      maxV = v;
    }
  }
  return maxV;
}

export function runCrossDatasheetChecks(
  snapshot: ProjectSnapshot,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  for (const comp of snapshot.components) {
    const profile = matchDatasheetProfile(comp, profiles);
    if (!profile) continue;

    const compSupplyV = getComponentSupplyVoltage(comp);
    const label = /\?$/.test(comp.designator) ? `${comp.designator}[${comp.partNumber}]` : comp.designator;

    const emittedExternalSupplyKeys = new Set<string>();
    const emittedCapLoadKeys = new Set<string>();
    const emittedCapDielectricKeys = new Set<string>();

    for (const pr of profile.pinRules ?? []) {
      if (pr.whenSupplyAboveV !== undefined && (compSupplyV === null || compSupplyV <= pr.whenSupplyAboveV)) {
        continue;
      }
      const pinRe = new RegExp(pr.pinNameRegex, 'i');
      const matchedPins = comp.pins.filter((p) => pinRe.test(p.name));
      for (const mp of matchedPins) {
        if (pr.mustNotFloat && !mp.net) {
          findings.push({
            ruleId: pr.ruleCode,
            category: 'electrical',
            severity: pr.severity,
            title: pr.title,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [`${label}.${mp.name}(#${mp.number})`],
            evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 引脚悬空。${pr.requirement}`,
            suggestion: pr.suggestion,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        } else if (pr.mustNotConnectToNetRegex && mp.net) {
          const forbiddenRe = new RegExp(pr.mustNotConnectToNetRegex, 'i');
          if (forbiddenRe.test(mp.net.trim())) {
            findings.push({
              ruleId: pr.wrongNetRuleCode || `${pr.ruleCode}-WRONG-NET`,
              category: 'electrical',
              severity: 'critical',
              title: pr.wrongNetTitle || `${pr.title}（误接禁止网络 ${mp.net}）`,
              designators: [label],
              componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
              nets: [mp.net, `${label}.${mp.name}(#${mp.number})`],
              evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 误接至 ${mp.net}。${pr.requirement}`,
              suggestion: pr.suggestion,
              datasheetUrl: comp.datasheetUrl,
              autoFixable: false,
            });
          }
        }

        // P2-3a: Internal bias/gate-drive LDO pin must NOT power external IC supply input pins
        if (
          pr.forbidExternalIcSupply &&
          mp.net &&
          !GROUND_NET_RE.test(mp.net.trim()) &&
          snapshot.netlistSource !== 'canvas_fallback'
        ) {
          const dedupeKey = `${pr.externalSupplyRuleCode || 'DS-INTERNAL-LDO-EXTERNAL-LOAD'}|${mp.net}`;
          if (!emittedExternalSupplyKeys.has(dedupeKey)) {
            const suppliedIcs: Array<{ ic: ProjectComponent; pinDesc: string }> = [];
            for (const other of snapshot.components) {
              if (other === comp || !isIcOrActive(other)) continue;
              const pwrPin = other.pins.find(
                (p) => p.net === mp.net && (POSITIVE_POWER_PIN_RE.test(p.name) || /^in$/i.test(p.name)),
              );
              if (pwrPin) {
                suppliedIcs.push({
                  ic: other,
                  pinDesc: `${formatCompLabel(other)}.${pwrPin.name}(#${pwrPin.number})`,
                });
              }
            }
            if (suppliedIcs.length > 0) {
              emittedExternalSupplyKeys.add(dedupeKey);
              findings.push({
                ruleId: pr.externalSupplyRuleCode || 'DS-INTERNAL-LDO-EXTERNAL-LOAD',
                category: 'electrical',
                severity: 'high',
                title:
                  pr.externalSupplyTitle ||
                  `规格书约束违规：芯片内部自用稳压引脚 ${mp.name} 违规为外部 IC 供电`,
                designators: [label, ...suppliedIcs.map((s) => formatCompLabel(s.ic))],
                componentIds: [comp.uniqueId, ...suppliedIcs.map((s) => s.ic.uniqueId)].filter(Boolean),
                nets: [mp.net],
                evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的内部稳压/偏置引脚 ${mp.name}(#${mp.number}) 通过网络 ${mp.net} 直接接入了外部器件电源输入脚 ${suppliedIcs.map((s) => s.pinDesc).join('、')}。${pr.requirement}`,
                suggestion: pr.suggestion,
                datasheetUrl: comp.datasheetUrl,
                autoFixable: false,
                reviewStatus: 'CONFIRMED',
              });
            }
          }
        }

        // P2-3b: Pin maximum direct capacitive load to GND (e.g., buffered DAC outputs)
        if (
          pr.maxCapacitiveLoadPf !== undefined &&
          pr.maxCapacitiveLoadPf > 0 &&
          mp.net &&
          !GROUND_NET_RE.test(mp.net.trim()) &&
          snapshot.netlistSource !== 'canvas_fallback'
        ) {
          const dedupeKey = `${pr.maxCapRuleCode || 'DS-PIN-CAP-LOAD-EXCEEDED'}|${mp.net}`;
          if (!emittedCapLoadKeys.has(dedupeKey)) {
            const loadCaps = snapshot.components.filter((cap) => {
              if (!isCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) return false;
              const n0 = cap.pins[0].net?.trim();
              const n1 = cap.pins[1].net?.trim();
              if (!n0 || !n1) return false;
              return (
                (n0 === mp.net && GROUND_NET_RE.test(n1)) ||
                (n1 === mp.net && GROUND_NET_RE.test(n0))
              );
            });
            let totalPf = 0;
            const parsedCaps: Array<{ cap: ProjectComponent; pf: number }> = [];
            for (const cap of loadCaps) {
              const uf = parseCapacitanceUf(cap);
              if (uf !== null && uf > 0) {
                const pf = uf * 1e6;
                totalPf += pf;
                parsedCaps.push({ cap, pf });
              }
            }
            if (parsedCaps.length > 0 && totalPf > pr.maxCapacitiveLoadPf * 1.05) {
              emittedCapLoadKeys.add(dedupeKey);
              const fmtCap = (pf: number): string =>
                pf >= 1e6
                  ? `${Number((pf / 1e6).toFixed(2))}µF`
                  : pf >= 1e3
                    ? `${Number((pf / 1e3).toFixed(2))}nF`
                    : `${Math.round(pf)}pF`;
              findings.push({
                ruleId: pr.maxCapRuleCode || 'DS-PIN-CAP-LOAD-EXCEEDED',
                category: 'electrical',
                severity: pr.severity,
                title:
                  pr.maxCapTitle ||
                  `规格书约束违规：${mp.name} 直接容性负载超标（${fmtCap(totalPf)} > ${pr.maxCapacitiveLoadPf}pF）`,
                designators: [label, ...parsedCaps.map((p) => formatCompLabel(p.cap))],
                componentIds: [comp.uniqueId, ...parsedCaps.map((p) => p.cap.uniqueId)].filter(Boolean),
                nets: [mp.net],
                evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name}(#${mp.number}) 输出网络 ${mp.net} 对地直挂电容 ${parsedCaps.map((p) => `${formatCompLabel(p.cap)}(${fmtCap(p.pf)})`).join(' + ')}（合计 ${fmtCap(totalPf)}），超过规格书最大容性负载上限 ${pr.maxCapacitiveLoadPf}pF。${pr.requirement}`,
                suggestion: pr.suggestion,
                datasheetUrl: comp.datasheetUrl,
                autoFixable: false,
                reviewStatus: 'CONFIRMED',
              });
            }
          }
        }

        // P2-3c: Low-ESR ceramic capacitor requirement on internal VREG / core rails (flag tantalum/electrolytic)
        if (
          pr.requireLowEsrCeramicCap &&
          mp.net &&
          !GROUND_NET_RE.test(mp.net.trim()) &&
          snapshot.netlistSource !== 'canvas_fallback'
        ) {
          const dedupeKey = `${pr.capDielectricRuleCode || 'DS-VREG-CAP-DIELECTRIC-ESR'}|${mp.net}`;
          if (!emittedCapDielectricKeys.has(dedupeKey)) {
            const badCaps = snapshot.components.filter((cap) => {
              if (!isTantalumOrElectrolyticCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) {
                return false;
              }
              const n0 = cap.pins[0].net?.trim();
              const n1 = cap.pins[1].net?.trim();
              if (!n0 || !n1) return false;
              return (
                (n0 === mp.net && GROUND_NET_RE.test(n1)) ||
                (n1 === mp.net && GROUND_NET_RE.test(n0))
              );
            });
            if (badCaps.length > 0) {
              emittedCapDielectricKeys.add(dedupeKey);
              findings.push({
                ruleId: pr.capDielectricRuleCode || 'DS-VREG-CAP-DIELECTRIC-ESR',
                category: 'electrical',
                severity: pr.severity,
                title:
                  pr.capDielectricTitle ||
                  `规格书约束违规：${mp.name} 内核稳压轨误用高 ESR 钽/电解电容（须用低 ESR 陶瓷电容）`,
                designators: [label, ...badCaps.map((cap) => formatCompLabel(cap))],
                componentIds: [comp.uniqueId, ...badCaps.map((cap) => cap.uniqueId)].filter(Boolean),
                nets: [mp.net],
                evidence: `[${pr.sectionRef}] ${label}(${comp.partNumber}) 的 ${mp.name} 稳压去耦网络 ${mp.net} 上挂载了高 ESR 钽/电解电容 ${badCaps.map((cap) => `${formatCompLabel(cap)}(${cap.partNumber})`).join('、')}，违反规格书低 ESR 陶瓷电容（MLCC X5R/X7R）稳定性要求。${pr.requirement}`,
                suggestion: pr.suggestion,
                datasheetUrl: comp.datasheetUrl,
                autoFixable: false,
                reviewStatus: 'CONFIRMED',
              });
            }
          }
        }
      }
    }

    // P1-28: Verify explicit EP/thermal pad connection (e.g. TP4056 EP connected to 5V instead of GND)
    if (profile.epConnection === 'GND') {
      const epPins = comp.pins.filter((p) => /^(ep|pad|thermal_pad|exposed_pad|epd)$/i.test(p.name) && p.net);
      for (const ep of epPins) {
        if (!/^(gnd|vss|agnd|dgnd|pgnd|0v)$/i.test(ep.net.trim())) {
          findings.push({
            ruleId: 'DS-EP-WRONG-NET',
            category: 'electrical',
            severity: 'critical',
            title: `规格书约束违规：${label} 底部散热焊盘 EP 误接至非地网络 ${ep.net}`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [ep.net, `${label}.${ep.name}(#${ep.number})`],
            evidence: `[${profile.epSectionRef || profile.profileId}] 规格书明确规定 ${comp.partNumber} 的散热焊盘 ${ep.name}(#${ep.number}) 必须接 GND，但当前误接至 ${ep.net}（短路/烧毁风险）。`,
            suggestion: '立即将散热焊盘 EP 改接至 GND 铺铜网络。',
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        }
      }
    }

    if (profile.linearRegulator) {
      const lr = profile.linearRegulator;
      const vinRe = new RegExp(lr.vinPinRegex, 'i');
      const vinPin = comp.pins.find((p) => vinRe.test(p.name) && p.net);
      const vinV = vinPin ? parseVoltageFromNetName(vinPin.net) : null;
      if (vinPin && vinV !== null) {
        const dropV = Number((vinV - lr.voutNominal).toFixed(2));
        if (dropV < lr.minDropoutV) {
          findings.push({
            ruleId: 'DS-LDO-DROPOUT-UNDERVOLT',
            category: 'electrical',
            severity: 'high',
            title: `规格书约束违规：LDO 输入压差不足（${dropV}V < ${lr.minDropoutV}V）`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入接入 ${vinPin.net}(${vinV}V)，压差仅 ${dropV}V，低于规格书最小低压差 ${lr.minDropoutV}V，输出无法稳压在 ${lr.voutNominal}V。`,
            suggestion: `提高输入电源电压至 >= ${(lr.voutNominal + lr.minDropoutV).toFixed(1)}V，或更换超低压差 LDO。`,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
          });
        } else if (dropV > lr.maxSafeDropV) {
          const iAssumedMa = Math.round(lr.assumedLoadCurrentA * 1000);
          const pdAssumedW = (dropV * lr.assumedLoadCurrentA).toFixed(2);
          const tempRiseAssumed = Math.round(dropV * lr.assumedLoadCurrentA * lr.rThetaJaCPerW);
          findings.push({
            ruleId: 'DS-LDO-THERMAL-DISSIPATION',
            category: 'derating',
            severity: 'medium',
            title: `规格书热降额预警：线性稳压器压差较高（ΔV=${dropV}V）存在热耗散风险`,
            designators: [label],
            componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入 ${vinV}V、输出 ${lr.voutNominal}V，压差 ${dropV}V；按简化线性稳压模型 P≈(Vin-Vout)*Iout，假设负载电流 Iout=${iAssumedMa}mA 且典型热阻 RθJA≈${lr.rThetaJaCPerW}°C/W 时，估算功耗约 ${pdAssumedW}W、估算温升约 +${tempRiseAssumed}°C（基于工况假设的理论估算，实际温升取决于真实负载电流与 PCB 敷铜面积）。`,
            suggestion: '请结合真实负载电流与铜皮散热面积复核温升；若持续电流较大，建议改用同步降压 DC-DC 或增加散热过孔阵。',
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
          });
        }
      }

      // Datasheet-backed minimum input decoupling capacitance check (skip on IC-only synthetic snapshots with zero capacitors or unparsed caps on the rail)
      if (
        snapshot.netlistSource !== 'canvas_fallback' &&
        lr.minInputCapUf !== undefined &&
        lr.minInputCapUf > 0 &&
        vinPin?.net &&
        snapshot.components.some((c) => isCapacitor(c))
      ) {
        const gndNetRe = /^(gnd|vss|agnd|dgnd|pgnd|gnda|gndd|0v)$/i;
        const railCaps = snapshot.components.filter((cap) => {
          if (!isCapacitor(cap) || cap.addIntoBom === false || cap.pins.length !== 2) return false;
          const n0 = cap.pins[0].net?.trim();
          const n1 = cap.pins[1].net?.trim();
          if (!n0 || !n1) return false;
          return (
            (n0 === vinPin.net && gndNetRe.test(n1)) ||
            (n1 === vinPin.net && gndNetRe.test(n0))
          );
        });
        let hasUnknownCapValue = false;
        let totalUf = 0;
        const capDetails: string[] = [];
        for (const cap of railCaps) {
          const uf = parseCapacitanceUf(cap);
          if (uf === null) {
            hasUnknownCapValue = true;
            break;
          }
          totalUf += uf;
          const capLabel = /\?$/.test(cap.designator) ? `${cap.designator}[${cap.partNumber}]` : cap.designator;
          capDetails.push(`${capLabel}(${uf >= 1 ? `${Number(uf.toFixed(2))}µF` : `${Math.round(uf * 1000)}nF`})`);
        }
        if (!hasUnknownCapValue && totalUf < lr.minInputCapUf * 0.95) {
          const totalDisplay =
            totalUf >= 1 ? `${Number(totalUf.toFixed(2))}µF` : `${Math.round(totalUf * 1000)}nF`;
          findings.push({
            ruleId: 'DS-LDO-INPUT-CAP-INSUFFICIENT',
            category: 'electrical',
            severity: 'high',
            title: `规格书约束违规：LDO 输入端退耦总容值不足（${totalDisplay} < ${lr.minInputCapUf}µF）`,
            designators: [label, ...railCaps.map((cap) => (/\?$/.test(cap.designator) ? `${cap.designator}[${cap.partNumber}]` : cap.designator))],
            componentIds: [comp.uniqueId, ...railCaps.map((cap) => cap.uniqueId)].filter(Boolean),
            nets: [vinPin.net],
            evidence: `[${lr.sectionRef}] ${label}(${comp.partNumber}) 输入电源轨 ${vinPin.net} 对地总电容仅 ${totalDisplay}${capDetails.length > 0 ? `（${capDetails.join(' + ')}）` : '（未检测到对地输入电容）'}，低于芯片规格书推荐最小输入电容 ≥${lr.minInputCapUf}µF，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。`,
            suggestion: `请在 ${label} 的 ${vinPin.name} 与 GND 之间就近放置至少一颗 ≥${lr.minInputCapUf}µF 低 ESR 陶瓷电容（X5R/X7R，耐压满足 ≥1.5x 降额）。`,
            datasheetUrl: comp.datasheetUrl,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      }
    }
  }

  return findings;
}
