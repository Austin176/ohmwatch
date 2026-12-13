// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { isFuse, isMechanicalOrMountingPart } from '../analyzer/componentClassifiers.ts';
import { extractCapacitorRatedVoltage, parseCapacitanceUf, parseResistanceOhms } from '../analyzer/netParsers.ts';
import type { AuditCoverage } from '../analyzer/types.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import { getProfileCoveredRules, hasValidCapacitorRatedVoltage, hasValidEpConnection, hasValidVoltageConstraints } from './profileValidation.ts';
import type { ComponentDatasheetCoveragePolicy, DatasheetConstraintProfile, DatasheetCoverageRequirement, DatasheetProfileTrustLevel } from './types.ts';

const ACTIVE_PWR_RE = /^(vcc|vdd|vin|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5)$/i;
const EP_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
const XTAL_RE = /\b(crystal|xtal|oscillator|resonator|tcxo|vcxo)\b|\d+(?:\.\d+)?\s*(?:mhz|khz)\b|晶振|晶体|谐振器|振荡器/i;
const RES_RE = /(?<![a-z])res(?:istor)?(?![a-z])|厚膜电阻|贴片电阻|电阻|\b(?:0(?:201|402|603|805|1206)wa[fj]\d*|rc\d{4}[fj]|cr\d{4}|rm\d{2}|r0(?:201|402|603|805)|r1206)\b|\d+(?:\.\d+)?\s*(?:m?ω|kω|mω|ohm|[kKmM](?=$|[\s,;:/)])|[rR](?=$|[\s,;:/)\d]))/i;
const CAP_RE = /(?<![a-z])cap(?:acitor)?(?![a-z])|\b(mlcc|tantalum|electrolytic|c0(?:201|402|603|805)|c1206)\b|\d+(?:\.\d+)?\s*(?:[pnuµ]f)(?=$|[\s,;:/)\-_])|(?<![a-z0-9])\d+(?:\.\d+)?\s*[uµ](?=$|[\s,;:/)\-_])|容值|电容|钽/i;
const IND_RE = /\b(inductor|ferrite|bead|choke|balun|balf[a-z0-9-]+|harmonic\s*filter)\b|\b(?:srn\d+|swpa\d+|cdrh?\d+|nr\d{4}|vls\d{4})\b|\d+(?:\.\d+)?\s*(?:nh|uh|µh|mh)\b|电感|磁珠|巴伦/i;
const LED_RE = /\bled\b|发光二极管|发光颜色/i;
const LED_VF_RE = /(?:vf|正向压降|forward\s*voltage)(?:\s*\([^)]*\))?\s*[:：)]*\s*\d+(?:\.\d+)?\s*v/i;
const CONN_RE = /\b(type[-_ ]?c|usbc|usb|conn|connector|header|pin[-_ ]?header|socket|terminal|jst|xh|molex|fpc|ffc|receptacle|s\d+b-ph|b\d+b-ph|sh1\.0|gh1\.25|zh1\.5|mx1\.25|ph2\.0|xh2\.54|kf301|kf2edg|pz2\.54|rj-?\d+|sm\d+b-srss|smqs-\d+|sm\d+b-|gh\d+\.\d+|zh\d+\.\d+|mx\d+\.\d+|ph\d+\.\d+|xh\d+\.\d+|fh\d+w-|afc\d+-s\d+fcc|tf-\d+|micro\s*sd|sd[-_ ]?card|sim[-_ ]?card)\b|\b(?:pz\d+|hdr[-_ ]?\d*)|连接器|排针|排母|针座|接插件|简牛|牛角座|端子|插座|插针结构|核心板接口|卧贴|交错脚/i;
const MECH_RE = /\b(switch|tact|button|key|buzzer|beep|speaker|servo|sg90|ts665|ts24|bx-ts|relay)\b|拨动开关|轻触开关|按键|按钮|蜂鸣器|喇叭|舵机|继电器/i;
const DIODE_RE = /\b(diode|tvs|schottky|zener|rectifier|1n\d{4}|ss\d{2}|b\d{4}w?|b5819\w*|mbr\d+|bat54\w*|es1[a-z]|us1[a-z]|sma|smb|smc|pesd\d+\w*|esd\d+\w*)\b|\b(?:smaj|smbj|smcj|sod-?\d+|do-?214)|二极管|瞬态抑制|肖特基|稳压管/i;
const IC_DES_RE = /^(u|ic)(\d+|\?|_[a-z0-9_]+)$/i;
const IC_FP_RE = /\b(sop|soic|tssop|msop|qfn|qfp|lqfp|bga|lga|to-252|to-263|sot-23-5|sot-223|esop|dip-\d+)\b/i;

/** Evidence-based device-level, rule-level, and trust-boundary Datasheet Coverage Policy classifier. */
export function classifyComponentDatasheetCoverage(params: {
  comp: ProjectComponent; matchedProfile?: DatasheetConstraintProfile; matchedProfileTrustLevel?: DatasheetProfileTrustLevel;
  matchedProfileApprovalId?: string; matchedProfileSha256?: string; matchedProfileTrustReason?: string;
  auditCoverage?: AuditCoverage; exemptPartNumbers?: Set<string>; index?: number;
}): ComponentDatasheetCoveragePolicy {
  const { comp, matchedProfile, matchedProfileApprovalId, matchedProfileSha256, matchedProfileTrustReason, auditCoverage, index = 0 } = params;
  const uniqueId = comp.uniqueId?.trim() || `idx_${index}`;
  const designator = comp.designator?.trim() || uniqueId;
  const pn = comp.partNumber?.trim() || '';
  const desc = `${comp.partNumber} ${comp.displayName} ${comp.value ?? ''} ${comp.description ?? ''} ${comp.footprint ?? ''}`;
  const pinCount = comp.pins.length;
  const hasPwr = comp.pins.some((p) => ACTIVE_PWR_RE.test(p.name));
  const hasEp = comp.pins.some((p) => EP_RE.test(p.name));
  const isIcDes = IC_DES_RE.test(designator);
  const hasIcFp = Boolean(comp.footprint && IC_FP_RE.test(comp.footprint));
  const isXtal = !isIcDes && (/^(x|y|xtal|osc)(\d+|\?|_[a-z0-9_]+)$/i.test(designator) || XTAL_RE.test(desc));
  const isCap = !isIcDes && !isXtal && pinCount === 2 && !hasPwr && (/^c(\d+|\?|_[a-z0-9_]+)$/i.test(designator) || CAP_RE.test(desc)) && (CAP_RE.test(desc) || parseCapacitanceUf(comp) !== null);
  const label = /\?$/.test(designator) ? `${designator}[${pn}]` : designator;

  const inUnkCap = Boolean(auditCoverage?.unknownCapRated?.some((e) => e === label || e === designator || (pn && e.includes(pn))));
  const inUnkSup = Boolean(auditCoverage?.unknownSupplySpecs?.some((e) => e.startsWith(`${label}:`) || e.startsWith(`${designator}:`)));
  const trustLevel: DatasheetProfileTrustLevel | undefined = matchedProfile
    ? params.matchedProfileTrustLevel ?? (BUILTIN_DATASHEET_PROFILES.includes(matchedProfile) ? 'BUILTIN_VERIFIED' : 'PROJECT_UNVERIFIED') : undefined;

  if (matchedProfile && (trustLevel === 'BUILTIN_VERIFIED' || trustLevel === 'PROJECT_APPROVED')) {
    const coveredRules = getProfileCoveredRules(matchedProfile);
    const missingRules: string[] = [], missingReasons: string[] = [];
    const hasV = hasValidVoltageConstraints(matchedProfile);
    if ((inUnkCap || (isCap && extractCapacitorRatedVoltage(comp) === null)) && !hasValidCapacitorRatedVoltage(matchedProfile)) {
      missingRules.push('DERATE-CAP-VOLTAGE'); missingReasons.push('profile lacks verified capacitor ratedVoltage evidence');
    }
    if (inUnkSup && !hasV) { missingRules.push('ELEC-POWER-VOLTAGE-RANGE'); missingReasons.push('profile lacks valid voltageConstraints for unresolved supplyVoltage'); }
    if (hasEp && !hasValidEpConnection(matchedProfile)) { missingRules.push('ELEC-EP-CONNECTION-REVIEW'); missingReasons.push('profile lacks explicit epConnection constraint for Exposed Pad'); }
    if ((isIcDes || hasIcFp || hasPwr || pinCount >= 5) && !hasV && !missingRules.includes('ELEC-POWER-VOLTAGE-RANGE')) {
      missingRules.push('ELEC-POWER-VOLTAGE-RANGE'); missingReasons.push('critical IC profile lacks valid operatingRange/discreteRails/absoluteMaximum voltageConstraints');
    }
    const common = {
      uniqueId, designator, ...(pn ? { partNumber: pn } : {}), matched: true, trustLevel, profileId: matchedProfile.profileId,
      ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}), ...(matchedProfileApprovalId ? { approvalId: matchedProfileApprovalId } : {}),
      requirement: 'REQUIRED' as const, coveredRules,
    };
    if (missingRules.length) {
      const reasonCode = missingRules.includes('DERATE-CAP-VOLTAGE') ? 'PROFILE_MISSING_CAPACITOR_RATED_VOLTAGE'
        : missingRules.includes('ELEC-EP-CONNECTION-REVIEW') ? 'PROFILE_MISSING_EP_CONNECTION'
        : inUnkSup ? 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS_FOR_UNKNOWN_SUPPLY' : 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS';
      return { ...common, blocking: true, reasonCode, basis: `Matched ${trustLevel} profile "${matchedProfile.profileId}", but required rule constraints are incomplete (${missingReasons.join('; ')}).`, affectedRules: Array.from(new Set([...coveredRules, ...missingRules])), missingConstraintRules: missingRules };
    }
    return { ...common, blocking: false, reasonCode: trustLevel === 'BUILTIN_VERIFIED' ? 'MATCHED_BUILTIN_VERIFIED_PROFILE' : 'MATCHED_PROJECT_APPROVED_PROFILE', basis: `Matched ${trustLevel} datasheet profile "${matchedProfile.profileId}" with verified rule-level constraints (${coveredRules.join(', ') || 'none'}).`, affectedRules: coveredRules };
  }

  const out = (requirement: DatasheetCoverageRequirement, blocking: boolean, reasonCode: string, basis: string, affectedRules: string[], includePn = true): ComponentDatasheetCoveragePolicy => {
    const base: ComponentDatasheetCoveragePolicy = { uniqueId, designator, ...(includePn && pn ? { partNumber: pn } : {}), matched: false, requirement, blocking, reasonCode, basis, affectedRules };
    if (!matchedProfile || !trustLevel) return base;
    const meta = { trustLevel, profileId: matchedProfile.profileId, ...(matchedProfileSha256 ? { profileSha256: matchedProfileSha256 } : {}) };
    return !blocking ? { ...base, ...meta } : {
      ...base, ...meta, matched: false, blocking: true,
      reasonCode: trustLevel === 'INVALID' ? 'PROJECT_PROFILE_INVALID' : 'PROJECT_PROFILE_UNVERIFIED',
      basis: `${base.basis} Project profile "${matchedProfile.profileId}" is ${trustLevel} (${matchedProfileTrustReason || 'unapproved'}) and cannot unblock REQUIRED/UNKNOWN coverage.`,
    };
  };

  if (!pn) return out('UNKNOWN', true, 'MISSING_PART_NUMBER', 'Component lacks a non-empty partNumber; datasheet necessity cannot be safely determined.', ['ELEC-POWER-VOLTAGE-RANGE', 'DERATE-CAP-VOLTAGE', 'CROSS-DATASHEET-PIN-RULES'], false);
  if (inUnkCap) return out('REQUIRED', true, 'RULE_REQUIRES_CAPACITOR_RATED_VOLTAGE', 'DERATE-CAP-VOLTAGE requires rated voltage evidence, which is missing from trusted project attributes and trusted datasheet profiles.', ['DERATE-CAP-VOLTAGE']);
  if (inUnkSup) return out('REQUIRED', true, 'RULE_REQUIRES_SUPPLY_VOLTAGE_SPEC', 'ELEC-POWER-VOLTAGE-RANGE encountered an unparsed or ambiguous supplyVoltage attribute without a trusted datasheet profile.', ['ELEC-POWER-VOLTAGE-RANGE']);
  if (hasEp) return out('REQUIRED', true, 'RULE_REQUIRES_EP_POTENTIAL', 'Component has an Exposed Pad (EP) pin whose mandated potential requires a trusted datasheet profile.', ['ELEC-EP-CONNECTION-REVIEW', 'ELEC-IC-UNCONNECTED-POWER']);

  if (!hasIcFp && !hasPwr && (isMechanicalOrMountingPart(comp) || /^(tp|testpoint|fid|mh|screw|hole|short)(\d+|\?|_[a-z0-9_]+)?$/i.test(designator) || /\b(testpoin[t]?|short_small|net[-_ ]?tie|fiducial|mounting\s*hole)\b|螺丝|定位孔|安装孔|测试点/i.test(desc))) {
    return out('NOT_APPLICABLE', false, 'MECHANICAL_OR_TESTPOINT_NO_PROFILE_REQUIRED', 'Mechanical part, mounting hole, testpoint, or net-tie short requires no datasheet profile.', []);
  }

  const isResDes = /^r([npak]?\d+|\?|_[a-z0-9_]+)$/i.test(designator);
  const nonRes = isCap || isXtal || IND_RE.test(desc) || LED_RE.test(desc) || DIODE_RE.test(desc);
  if (!isIcDes && pinCount === 2 && !hasPwr && (isResDes || RES_RE.test(desc)) && (RES_RE.test(desc) || (isResDes && (parseResistanceOhms(comp) !== null || (!hasIcFp && !nonRes))))) {
    return out('NOT_APPLICABLE', false, 'STANDARD_PASSIVE_RESISTOR_NO_PROFILE_REQUIRED', '2-pin passive resistor verified by structural pin count and component value/description; current deterministic rules require topology only.', ['PROTO-I2C-MISSING-PULLUP', 'ELEC-LED-CURRENT-LIMIT', 'ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED']);
  }

  if (isCap) {
    const ratedV = extractCapacitorRatedVoltage(comp);
    return ratedV !== null && Number.isFinite(ratedV) && ratedV > 0
      ? out('NOT_APPLICABLE', false, 'CAPACITOR_RATED_VOLTAGE_PROVIDED_BY_PROJECT_ATTRS', `2-pin passive capacitor has trusted rated voltage (${ratedV}V) in project attributes; DERATE-CAP-VOLTAGE can run without a separate datasheet profile.`, ['DERATE-CAP-VOLTAGE', 'ELEC-CAP-POLARITY-REVERSED', 'DFM-JLCPCB-SMT-EXTENDED'])
      : out('REQUIRED', true, 'CAPACITOR_MISSING_RATED_VOLTAGE_EVIDENCE', '2-pin capacitor lacks trusted rated voltage in project attributes and has no trusted datasheet profile; DERATE-CAP-VOLTAGE cannot verify voltage derating.', ['DERATE-CAP-VOLTAGE']);
  }

  const isBalun = !isIcDes && !hasPwr && pinCount <= 8 && /\b(balun|balf[a-z0-9-]+|harmonic\s*filter)\b|巴伦|射频匹配/i.test(desc);
  if (isBalun || (!isIcDes && pinCount === 2 && !hasPwr && /^(l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(designator) && IND_RE.test(desc))) {
    return out('OPTIONAL', false, 'PASSIVE_INDUCTOR_OPTIONAL_PROFILE', '2-pin passive inductor/bead; current deterministic rules do not require saturation current profile, disclosed as optional coverage gap.', ['ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED']);
  }
  if (isXtal && !hasPwr && pinCount <= 4) {
    return out('OPTIONAL', false, 'PASSIVE_CRYSTAL_OPTIONAL_PROFILE', 'Passive crystal/resonator verified by designator/frequency metadata; current deterministic rules do not require a crystal datasheet profile.', ['ELEC-ISOLATED-COMPONENT']);
  }
  if (!isIcDes && !hasIcFp && !hasPwr && pinCount === 2 && (isFuse(comp) || /\b(bsmd\d+|k\d{4}l\d+|smd\d{4}p\d+|mf-?msmf|ptc|pptc|polyfuse|fuse)\b|保险丝|自恢复/i.test(desc))) {
    return out('OPTIONAL', false, 'PASSIVE_FUSE_OPTIONAL_PROFILE', '2-pin fuse/PPTC verified by designator/part metadata; optional datasheet profile.', ['ELEC-ISOLATED-COMPONENT']);
  }

  const notLed = /不带\s*led|无\s*led|\b(?:no|without)\s+led\b/i.test(desc) || CONN_RE.test(desc) || DIODE_RE.test(desc);
  if (!isIcDes && !notLed && (/^(led|d)(\d+|\?)$/i.test(designator) || LED_RE.test(desc)) && LED_RE.test(desc)) {
    return pinCount === 2 && !hasPwr && (LED_VF_RE.test(desc) || Boolean(comp.ratedVoltage?.trim()))
      ? out('OPTIONAL', false, 'DISCRETE_LED_WITH_PROJECT_VF_OPTIONAL_PROFILE', '2-pin discrete LED provides forward voltage/electrical metadata in project attributes; ELEC-LED-CURRENT-LIMIT checks series-resistor topology (disclosed as optional).', ['ELEC-LED-CURRENT-LIMIT'])
      : out('REQUIRED', true, 'LED_MISSING_ELECTRICAL_PARAMS_OR_MULTI_PIN', 'LED lacks forward-voltage metadata in project attributes or has >2 pins (smart/driver LED); trusted datasheet profile is required.', ['ELEC-LED-CURRENT-LIMIT', 'ELEC-POWER-VOLTAGE-RANGE']);
  }

  if (!isIcDes && !hasIcFp && pinCount === 2 && !hasPwr && (/^(d|tvs|dz|vd)(\d+|\?|_[a-z0-9_]+)$/i.test(designator) || DIODE_RE.test(desc)) && DIODE_RE.test(desc)) {
    return out('OPTIONAL', false, 'DISCRETE_DIODE_OPTIONAL_PROFILE', '2-pin discrete diode/TVS verified by designator and component metadata; no active IC datasheet profile required.', ['ELEC-ISOLATED-COMPONENT', 'DFM-JLCPCB-SMT-EXTENDED']);
  }

  const isMos = !isIcDes && !hasPwr && pinCount <= 9 && /\b(mosfet|n-ch|p-ch|n-channel|p-channel|场效应管|aon\d+|aod\d+|ao\d{4}|irl[mr]\d+|si\d{4}|fds\d{4}|bsc\d{3,4})\b/i.test(desc) && !/\b(driver|gate[-_ ]?driver|half[-_ ]?bridge)\b|驱动/i.test(desc);
  if (isMos || (!isIcDes && !hasIcFp && !hasPwr && /^q(\d+|\?|_[a-z0-9_]+)$/i.test(designator) && pinCount <= 8)) {
    return out('OPTIONAL', false, 'DISCRETE_TRANSISTOR_OPTIONAL_PROFILE', 'Discrete transistor/MOSFET (Q*) verified by designator and pin count; no active IC datasheet profile required.', ['ELEC-ISOLATED-COMPONENT']);
  }

  const isConnDes = /^(usbc|usb|j|p|cn|con|h|sw|k|key|boot|beep|m|led|cam|gps|esc|vtx|bat|receiver)(\d+|\?|[a-z_]?)$/i.test(designator);
  const hasConn = CONN_RE.test(desc) || MECH_RE.test(desc) || (/^(usbc|usb|j|cn|con|p)(\d+|\?)$/i.test(designator) && /(?:^|[,;\s])P=\d+(?:\.\d+)?mm|卧贴|直插/i.test(comp.footprint ?? ''));
  if (!hasIcFp && (!hasPwr || (!isIcDes && (isConnDes || (pinCount <= 3 && MECH_RE.test(desc))))) && hasConn) {
    return out('OPTIONAL', false, 'PASSIVE_CONNECTOR_OPTIONAL_PROFILE', `Passive electromechanical connector/switch/actuator verified by ${isConnDes ? 'designator/' : ''}description/footprint (disclosed as optional).`, ['PROTO-USBC-CC-PULLDOWN', 'ELEC-ISOLATED-COMPONENT']);
  }
  if (params.exemptPartNumbers?.has(pn.toUpperCase())) {
    return out('OPTIONAL', false, 'USER_LEARNED_NON_IC_EXEMPT', 'Part number was explicitly marked as non-IC / exempt in the user global learning library.', ['ELEC-ISOLATED-COMPONENT']);
  }
  if (isIcDes || hasIcFp || hasPwr || pinCount >= 5) {
    return out('REQUIRED', true, 'ACTIVE_IC_REQUIRES_CONTROLLED_DATASHEET', 'Active IC or multi-pin semiconductor requires a trusted datasheet profile to verify supply limits, pin constraints, and thermal/EP rules.', ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-IC-UNCONNECTED-POWER', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'CROSS-DATASHEET-PIN-RULES']);
  }
  return out('UNKNOWN', true, 'UNCLASSIFIED_COMPONENT_CONSERVATIVE_FAIL_CLOSED', 'Component lacks sufficient structural/attribute evidence to classify as optional or not-applicable; kept fail-closed as UNKNOWN.', ['ELEC-POWER-VOLTAGE-RANGE', 'CROSS-DATASHEET-PIN-RULES']);
}
