// SPDX-License-Identifier: AGPL-3.0-only
import type { DatasheetConstraintProfile } from './types.ts';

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

export function validateProjectDatasheetProfile(
  raw: unknown,
): { ok: true; profile: DatasheetConstraintProfile } | { ok: false; reason: string } {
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
