// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { extractCapacitorRatedVoltage } from '../analyzer/netParsers.ts';
import type { AuditCoverage } from '../analyzer/types.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import {
  getProfileCoveredRules,
  hasValidCapacitorRatedVoltage,
  hasValidEpConnection,
  hasValidVoltageConstraints,
} from './profileValidation.ts';
import type {
  ComponentDatasheetCoveragePolicy,
  DatasheetConstraintProfile,
  DatasheetProfileTrustLevel,
} from './types.ts';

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
