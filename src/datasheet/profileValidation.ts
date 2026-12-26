// SPDX-License-Identifier: AGPL-3.0-only
import { validateDeclarativeConstraint } from './declarativeConstraints.ts';
import type { DatasheetConstraintProfile } from './types.ts';

const DANGEROUS_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_TRUST_KEYS = new Set([
  'trusted', 'trustLevel', 'approved', 'approvalStatus', 'approvalId', 'approvedBy', 'approvedAt', 'verified', 'builtin',
]);
const VALID_EP = new Set(['GND', 'VIN', 'VOUT', 'FLOAT']);
const VALID_SEV = new Set(['critical', 'high', 'medium', 'low']);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const REDOS_RE = /\([^)]*[+*][^)]*\)[+*{]/;
const CANARY_A = '__OHMWATCH_CANARY_UNRELATED_MPN_99999__';
const CANARY_B = 'ZZZ_NEVER_MATCH_CANARY_00000';
const CATCHALL_RE = new Set(['.*', '.+', '^.*$', '^.+$', '^.*', '^.+', '.*$', '.+$', '^', '$', '[^]*', '[\\s\\S]*', '^[\\s\\S]*$']);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isFin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPos = (v: unknown): v is number => isFin(v) && v > 0;
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function hasDangerousKeysRecursive(value: unknown, depth = 0): string | null {
  if (depth > 16 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = hasDangerousKeysRecursive(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_PROFILE_KEYS.has(k)) return k;
    const found = hasDangerousKeysRecursive(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function validateSafeRegex(
  pattern: string,
  kind: 'partNumber' | 'pinName',
): { ok: true } | { ok: false; reason: string } {
  const trimmed = pattern.trim();
  const norm = trimmed.replace(/\s+/g, '');
  if (kind === 'partNumber') {
    if (!trimmed || trimmed.length > 256) return fail('missing or invalid partNumberRegex');
    if (CATCHALL_RE.has(norm)) return fail(`catch-all partNumberRegex "${pattern}" is rejected (anti-forgery policy)`);
    if (REDOS_RE.test(trimmed)) return fail(`unsafe nested-quantifier partNumberRegex "${pattern}" is rejected`);
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test('') || (re.test(CANARY_A) && re.test(CANARY_B))) {
        return fail(`overly broad catch-all partNumberRegex "${pattern}" is rejected (anti-forgery policy)`);
      }
      return { ok: true };
    } catch (err) {
      return fail(`invalid partNumberRegex: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!trimmed || trimmed.length > 256) return fail('pinRules entry missing pinNameRegex');
  if (CATCHALL_RE.has(norm) || REDOS_RE.test(trimmed)) return fail(`pinRules entry has unsafe catch-all/ReDoS pinNameRegex "${pattern}"`);
  try {
    const re = new RegExp(pattern, 'i');
    return re.test('') ? fail(`pinRules entry pinNameRegex "${pattern}" must not match empty string`) : { ok: true };
  } catch {
    return fail(`pinRules entry has invalid pinNameRegex "${pattern}"`);
  }
}

export function hasValidVoltageConstraints(profile?: DatasheetConstraintProfile): boolean {
  const vc = profile?.voltageConstraints;
  if (!isObj(vc)) return false;
  const or = vc.operatingRange as Record<string, unknown> | undefined;
  const dr = vc.discreteRails as Record<string, unknown> | undefined;
  const am = vc.absoluteMaximum as Record<string, unknown> | undefined;
  const hasOp = Boolean(isObj(or) && isFin(or.min) && isFin(or.max) && or.min <= or.max && isStr(or.source));
  const hasDisc = Boolean(isObj(dr) && Array.isArray(dr.values) && dr.values.length > 0 && dr.values.every(isFin) && isStr(dr.source));
  const hasAbs = Boolean(isObj(am) && isFin(am.max) && (am.min === undefined || (isFin(am.min) && am.min <= am.max)) && isStr(am.source));
  return hasOp || hasDisc || hasAbs;
}

export function hasValidEpConnection(profile?: DatasheetConstraintProfile): boolean {
  return Boolean(profile?.epConnection && VALID_EP.has(profile.epConnection));
}

export function hasValidPinRules(profile?: DatasheetConstraintProfile): boolean {
  return Boolean(
    Array.isArray(profile?.pinRules) && profile.pinRules.length > 0 &&
      profile.pinRules.every((r) => isObj(r) && isStr(r.ruleCode) && isStr(r.sectionRef) && typeof r.pinNameRegex === 'string' && validateSafeRegex(r.pinNameRegex, 'pinName').ok),
  );
}

export function hasValidLinearRegulator(profile?: DatasheetConstraintProfile): boolean {
  const lr = profile?.linearRegulator;
  if (!isObj(lr) || !isStr(lr.vinPinRegex)) return false;
  try { new RegExp(lr.vinPinRegex, 'i'); } catch { return false; }
  return (
    isFin(lr.voutNominal) && isFin(lr.minDropoutV) && isFin(lr.maxSafeDropV) &&
    isFin(lr.rThetaJaCPerW) && isFin(lr.assumedLoadCurrentA) &&
    (lr.minInputCapUf === undefined || isPos(lr.minInputCapUf)) && isStr(lr.sectionRef)
  );
}

export function hasValidCapacitorRatedVoltage(profile?: DatasheetConstraintProfile): boolean {
  const cv = profile?.capacitorRatedVoltage;
  return Boolean(isObj(cv) && isPos(cv.valueV) && isStr(cv.source));
}

/** Returns ONLY rule IDs genuinely covered by validated structured constraints (never free-form summary prose). */
export function getProfileCoveredRules(profile?: DatasheetConstraintProfile): string[] {
  if (!profile) return [];
  const rules: string[] = [];
  if (hasValidVoltageConstraints(profile)) rules.push('ELEC-POWER-VOLTAGE-RANGE');
  if (hasValidEpConnection(profile)) rules.push('ELEC-EP-CONNECTION-REVIEW', 'DS-EP-WRONG-NET');
  if (hasValidPinRules(profile)) rules.push('CROSS-DATASHEET-PIN-RULES');
  if (hasValidLinearRegulator(profile)) rules.push('DS-LDO-DROPOUT-UNDERVOLT', 'DS-LDO-THERMAL-DISSIPATION');
  if (hasValidCapacitorRatedVoltage(profile)) rules.push('DERATE-CAP-VOLTAGE');
  if (profile.mosfetModel) rules.push('DS-MOSFET-VDS-EXCEEDED', 'DS-MOSFET-VGS-EXCEEDED');
  if (rules.length === 0 && profile.digitalPinSpecs?.length) rules.push('ELEC-CROSS-VOLTAGE-DOMAIN');
  if (profile.digitalPinSpecs?.some((d) => (d.direction === 'output' && (isFin(d.vohMinV) || isFin(d.volMaxV))) ||
      (d.direction === 'input' && (isFin(d.vihMinV) || isFin(d.vilMaxV))))) rules.push('ELEC-LOGIC-NOISE-MARGIN');
  return rules;
}

export function validateProjectDatasheetProfile(
  raw: unknown,
): { ok: true; profile: DatasheetConstraintProfile } | { ok: false; reason: string } {
  if (!isObj(raw)) return fail('profile must be a plain JSON object');
  const dangerous = hasDangerousKeysRecursive(raw);
  if (dangerous) return fail(`forbidden key "${dangerous}" in datasheet profile`);
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_TRUST_KEYS.has(key)) return fail(`self-declared trust/approval field "${key}" is forbidden in project datasheet profile`);
  }
  if (!isStr(raw.profileId) || raw.profileId.trim().length > 128) return fail('missing or invalid profileId');
  if (typeof raw.partNumberRegex !== 'string') return fail('missing or invalid partNumberRegex');
  const pnCheck = validateSafeRegex(raw.partNumberRegex, 'partNumber');
  if (!pnCheck.ok) return pnCheck;
  if (!isStr(raw.summary)) return fail('missing or empty summary');
  if (raw.lcscIds !== undefined && (!Array.isArray(raw.lcscIds) || !raw.lcscIds.every(isStr))) {
    return fail('lcscIds must be an array of non-empty strings');
  }
  if (raw.manufacturer !== undefined && !isStr(raw.manufacturer)) return fail('invalid manufacturer');
  if (raw.packageVariants !== undefined && (!Array.isArray(raw.packageVariants) || !raw.packageVariants.every(isStr))) {
    return fail('packageVariants must contain non-empty strings');
  }
  if (raw.epConnection !== undefined && (typeof raw.epConnection !== 'string' || !VALID_EP.has(raw.epConnection))) {
    return fail(`invalid epConnection "${String(raw.epConnection)}"`);
  }
  for (const k of ['epSectionRef', 'documentSource', 'documentRevision'] as const) {
    if (raw[k] !== undefined && !isStr(raw[k])) return fail(`${k} must be a non-empty string`);
  }
  if (raw.documentSha256 !== undefined && (typeof raw.documentSha256 !== 'string' || !SHA256_RE.test(raw.documentSha256.trim()))) {
    return fail('documentSha256 must be a valid 64-character hex SHA-256 digest');
  }
  const cand = raw as unknown as DatasheetConstraintProfile;
  if (raw.capacitorRatedVoltage !== undefined && !hasValidCapacitorRatedVoltage(cand)) return fail('invalid capacitorRatedVoltage constraint');

  if (raw.pinRules !== undefined) {
    if (!Array.isArray(raw.pinRules)) return fail('pinRules must be an array');
    for (const r of raw.pinRules) {
      if (!isObj(r)) return fail('pinRules entry must be an object');
      if (!isStr(r.ruleCode)) return fail('pinRules entry missing ruleCode');
      if (typeof r.pinNameRegex !== 'string') return fail('pinRules entry missing pinNameRegex');
      const pinCheck = validateSafeRegex(r.pinNameRegex, 'pinName');
      if (!pinCheck.ok) return pinCheck;
      if (!isStr(r.sectionRef)) return fail('pinRules entry missing sectionRef');
      if (r.mustNotConnectToNetRegex !== undefined) {
        if (!isStr(r.mustNotConnectToNetRegex)) return fail('pinRules entry has invalid mustNotConnectToNetRegex');
        try { new RegExp(r.mustNotConnectToNetRegex, 'i'); } catch { return fail(`pinRules entry has invalid mustNotConnectToNetRegex "${r.mustNotConnectToNetRegex}"`); }
      }
      if (r.severity !== undefined && (typeof r.severity !== 'string' || !VALID_SEV.has(r.severity))) return fail(`pinRules entry has invalid severity "${String(r.severity)}"`);
      if (r.pinNumber !== undefined && !isStr(r.pinNumber)) return fail('invalid pinNumber');
      if (r.supplyPinName !== undefined && !isStr(r.supplyPinName)) return fail('invalid supplyPinName');
      if (r.whenSupplyAboveV !== undefined && !isFin(r.whenSupplyAboveV)) return fail('pinRules entry has invalid whenSupplyAboveV');
      if (r.forbidExternalIcSupply !== undefined && typeof r.forbidExternalIcSupply !== 'boolean') return fail('pinRules entry has invalid forbidExternalIcSupply');
      if (r.requireLowEsrCeramicCap !== undefined && typeof r.requireLowEsrCeramicCap !== 'boolean') return fail('pinRules entry has invalid requireLowEsrCeramicCap');
      if (r.maxCapacitiveLoadPf !== undefined && !isPos(r.maxCapacitiveLoadPf)) return fail('pinRules entry has invalid maxCapacitiveLoadPf');
    }
  }

  if (raw.voltageConstraints !== undefined) {
    if (!isObj(raw.voltageConstraints)) return fail('voltageConstraints must be an object');
    const vc = raw.voltageConstraints;
    let hasAny = false;
    if (vc.operatingRange !== undefined) {
      hasAny = true;
      const or = vc.operatingRange;
      if (!isObj(or) || !isFin(or.min) || !isFin(or.max) || or.min > or.max || !isStr(or.source)) return fail('invalid voltageConstraints.operatingRange');
    }
    if (vc.discreteRails !== undefined) {
      hasAny = true;
      const dr = vc.discreteRails;
      if (!isObj(dr) || !Array.isArray(dr.values) || !dr.values.length || !dr.values.every(isFin) || !isStr(dr.source)) return fail('invalid voltageConstraints.discreteRails');
      if (dr.toleranceByRail !== undefined) {
        if (!isObj(dr.toleranceByRail)) return fail('invalid voltageConstraints.discreteRails.toleranceByRail');
        if (Object.values(dr.toleranceByRail).some((v) => !isFin(v) || v < 0)) return fail('invalid tolerance value in voltageConstraints.discreteRails.toleranceByRail');
      }
    }
    if (vc.absoluteMaximum !== undefined) {
      hasAny = true;
      const am = vc.absoluteMaximum;
      if (!isObj(am) || !isFin(am.max) || (am.min !== undefined && (!isFin(am.min) || am.min > am.max)) || !isStr(am.source)) return fail('invalid voltageConstraints.absoluteMaximum');
    }
    if (!hasAny) return fail('voltageConstraints must specify operatingRange, discreteRails, or absoluteMaximum');
  }

  if (raw.linearRegulator !== undefined && !hasValidLinearRegulator(cand)) return fail('invalid linearRegulator constraint');
  if (raw.mosfetModel !== undefined) {
    const mm = raw.mosfetModel;
    if (!isObj(mm) || (mm.channel !== 'N' && mm.channel !== 'P') || !isPos(mm.vdsMaxV) || !isPos(mm.vgsMaxV) || !isStr(mm.sectionRef)) {
      return fail('invalid mosfetModel constraint');
    }
  }
  if (raw.digitalPinSpecs !== undefined) {
    if (!Array.isArray(raw.digitalPinSpecs)) return fail('digitalPinSpecs must be an array');
    for (const d of raw.digitalPinSpecs) {
      if (!isObj(d)) return fail('digitalPinSpecs entry must be an object');
      if (typeof d.pinNameRegex !== 'string') return fail('digitalPinSpecs entry missing pinNameRegex');
      for (const key of ['vohMinV', 'volMaxV', 'vihMinV', 'vilMaxV']) {
        if (d[key] !== undefined && !isFin(d[key])) return fail(`digitalPinSpecs invalid ${key}`);
      }
      if ((isFin(d.vohMinV) && isFin(d.volMaxV) && d.vohMinV <= d.volMaxV) ||
          (isFin(d.vihMinV) && isFin(d.vilMaxV) && d.vihMinV <= d.vilMaxV)) return fail('digitalPinSpecs high must exceed low');
      const range = d.supplyRangeV;
      if (range !== undefined && (!isObj(range) || !isPos(range.min) || !isPos(range.max) || range.min > range.max)) {
        return fail('invalid digitalPinSpecs supplyRangeV');
      }
      const pinCheck = validateSafeRegex(d.pinNameRegex, 'pinName');
      if (!pinCheck.ok) return pinCheck;
    }
  }
  if (raw.declarativeConstraints !== undefined) {
    if (!Array.isArray(raw.declarativeConstraints)) return fail('declarativeConstraints must be an array');
    for (let i = 0; i < raw.declarativeConstraints.length; i++) {
      const check = validateDeclarativeConstraint(raw.declarativeConstraints[i]);
      if (!check.ok) return fail(`declarativeConstraints[${i}]: ${check.reason}`);
    }
  }

  // Phase 4.2.2 Anti-Forgery Gate: reject constraint-less summary-only profiles
  const hasActionable =
    hasValidVoltageConstraints(cand) || hasValidEpConnection(cand) || hasValidPinRules(cand) ||
    hasValidLinearRegulator(cand) || hasValidCapacitorRatedVoltage(cand) ||
    Boolean(cand.mosfetModel) || Boolean(cand.digitalPinSpecs?.length) || Boolean(cand.declarativeConstraints?.length);
  if (!hasActionable) return fail('profile lacks actionable electrical/pin/thermal constraints (summary-only profile is rejected)');
  return { ok: true, profile: cand };
}
