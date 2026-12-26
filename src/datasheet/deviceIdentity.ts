// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import type { CliDeviceInfo } from './cliDeviceLookup.ts';

export type DeviceIdentityInputSource =
  | 'lcsc_code' | 'manufacturer_mpn' | 'schematic_field' | 'bom_row'
  | 'user_manual' | 'user_datasheet' | 'cached_identity' | 'lceda_cli';

export type IdentityMatchConfidence =
  | 'exact_lcsc' | 'exact_mfr_mpn' | 'exact_mpn' | 'user_declared' | 'fuzzy_candidate' | 'unmatched';

export interface DeviceIdentityInput {
  source: DeviceIdentityInputSource; lcscId?: string; manufacturer?: string; fullMpn?: string;
  packageName?: string; temperatureGrade?: string; siliconRevision?: string; subVariant?: string;
  datasheetUrl?: string; localDatasheetPath?: string;
}

export interface OrderingSuffixAnalysis {
  fullMpn: string; basePartNumber: string; orderingSuffix?: string; voltageVariantToken?: string;
  packageSuffixToken?: string; temperatureGradeToken?: string; packingOnlySuffix?: string; revisionToken?: string;
}

export interface SuffixEquivalenceEvidence {
  basePartNumber: string; documentedSuffixes: string[]; unaffectedConstraints: string[];
  sourceRef: string; documentSha256?: string;
}

export interface OpenDeviceIdentity {
  lcscId?: string; manufacturer?: string; canonicalManufacturer?: string; fullMpn?: string;
  basePartNumber?: string; orderingSuffix?: string; packageName?: string; temperatureGrade?: string;
  siliconRevision?: string; subVariant?: string; datasheetUrl?: string; localDatasheetPath?: string;
  inputSources: DeviceIdentityInputSource[]; matchConfidence: IdentityMatchConfidence;
  eligibleForMandatoryRules: boolean; conflicts: string[];
  candidates: Array<{ lcscId?: string; manufacturer?: string; fullMpn: string; packageName?: string; datasheetUrl?: string; source: string }>;
}

const MFR_GROUPS = [
  'TEXAS INSTRUMENTS:TI|TEXAS INSTRUMENTS|TEXAS INSTRUMENTS INC',
  'STMICROELECTRONICS:ST|STM|STMICRO|STMICROELECTRONICS',
  'NXP SEMICONDUCTORS:NXP|NXP SEMICONDUCTORS',
  'MICROCHIP TECHNOLOGY:MICROCHIP|MICROCHIP TECHNOLOGY|ATMEL',
  'ON SEMICONDUCTOR:ONSEMI|ON SEMICONDUCTOR', 'INFINEON TECHNOLOGIES:INFINEON|INFINEON TECHNOLOGIES',
  'ANALOG DEVICES:ADI|ANALOG DEVICES|MAXIM', 'DIODES INCORPORATED:DIODES|DIODES INC|DIODES INCORPORATED',
  'MONOLITHIC POWER SYSTEMS:MPS|MONOLITHIC POWER|MONOLITHIC POWER SYSTEMS',
  'ADVANCED MONOLITHIC SYSTEMS:AMS|ADVANCED MONOLITHIC SYSTEMS',
  'NANJING MICRO ONE:MICROONE|MICRONE|NANJING MICRO ONE|南京微盟|微盟电子',
  'HOLTEK SEMICONDUCTOR:HOLTEK|HOLTEK SEMICONDUCTOR|合泰', 'SHANGHAI BELLING:BELLING|SHANGHAI BELLING|上海贝岭',
  'WCH (JIANGSU QINHENG):WCH|JIANGSU QINHENG|沁恒', 'ESPRESSIF SYSTEMS:ESPRESSIF|ESPRESSIF SYSTEMS|乐鑫',
  'SILERGY CORP:SILERGY|SILERGY CORP|矽力杰', 'ALPHA & OMEGA SEMICONDUCTOR:AOS|ALPHA & OMEGA|ALPHA & OMEGA SEMICONDUCTOR',
  'JIANGSU CHANGJING ELECTRONICS:CHANGJIANG|CJ|CJE|长电|长晶', 'HGSEMI:HGSEMI|华冠',
  'UMW (YOUTAI SEMICONDUCTOR):UMW|友台', 'NEXPERIA:NEXPERIA', 'TOSHIBA:TOSHIBA',
  'ROHM SEMICONDUCTOR:ROHM', 'RICHTEK TECHNOLOGY:RICHTEK', 'TOREX SEMICONDUCTOR:TOREX',
  'SG MICRO:SGMICRO|圣邦微', '3PEAK:3PEAK|思瑞浦',
];

const MANUFACTURER_ALIAS_MAP = new Map<string, string>(
  MFR_GROUPS.flatMap((row) => { const [canon, list] = row.split(':'); return list.split('|').map((a) => [a, canon] as [string, string]); }),
);

export function canonicalizeManufacturer(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const upper = raw.trim().toUpperCase();
  const cleaned = upper.replace(/[.,()]/g, ' ').replace(/\b(CO|LTD|CORP|CORPORATION|INC|ELECTRONICS|SEMICONDUCTOR|TECH|TECHNOLOGY)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const hit = MANUFACTURER_ALIAS_MAP.get(upper) ?? MANUFACTURER_ALIAS_MAP.get(cleaned);
  if (hit) return hit;
  for (const [alias, canon] of MANUFACTURER_ALIAS_MAP) if (alias.length >= 3 && upper.includes(alias)) return canon;
  return cleaned || upper;
}

export const normalizePackageToken = (pkg?: string): string => (pkg ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

/** A package column is a whole identifier. BGA, BGA64 and FBGA64 are not interchangeable. */
export function packageTokensIn(text: string): string[] {
  const packages = text.match(/(?<![a-z0-9])(?:[a-z]{0,4}(?:BGA|QFN|DFN|QFP|LGA|CSP)|SOT|SOIC|[a-z]{0,3}SOP|DIP|TO(?=-\d))(?:-?\d+(?:-\d+)*)?(?![a-z0-9])/gi) ?? [];
  return [...new Set(packages.map(normalizePackageToken))];
}

/** Keep complete ordering codes, including voltage, temperature and packing suffixes. */
export function partVariantsIn(text: string, targetMpn: string): string[] {
  const { basePartNumber } = analyzeOrderingSuffix(targetMpn);
  if (!basePartNumber) return [];
  const tokens = text.toUpperCase().match(/[A-Z0-9]+(?:[-_./+][A-Z0-9]+)*/g) ?? [];
  return [...new Set(tokens.filter(token => token.startsWith(basePartNumber)))];
}

/** Parses MPN structure WITHOUT stripping ordering suffixes for matching. */
export function analyzeOrderingSuffix(mpn: string): OrderingSuffixAnalysis {
  const fullMpn = mpn.trim().toUpperCase();
  if (!fullMpn) return { fullMpn: '', basePartNumber: '' };
  const voltageVariantToken = fullMpn.match(/(?:[-_ ]?(1\.2|1\.5|1\.8|2\.5|2\.8|3\.0|3\.3|3V3|5\.0|5V0|12V|ADJ))(?=$|[-_A-Z0-9])/i)?.[1]?.toUpperCase();
  const packingOnlySuffix = fullMpn.match(/(?:[-_/](?:TR|T&R|REEL|TAPE|RL|LF|G4|E3|NOPB|PBF|ROHS|115|215))+$/i)?.[0]?.replace(/^[-_/]/, '');
  const revM = fullMpn.match(/(?:[-_/]REV\.?([A-Z0-9]+)|[-_](V\d+(?:\.\d+)?))$/i);
  const revisionToken = revM ? (revM[1] ?? revM[2] ?? '').toUpperCase() : undefined;
  const temperatureGradeToken = fullMpn.match(/[-_](?:I|E|Q|A|M|C|H|T)(?=[A-Z0-9]{0,3}$)/)?.[0]?.slice(1);
  const basePartNumber = fullMpn.match(/^([A-Z]{1,6}\d{2,5}[A-Z]?)/)?.[1] ?? fullMpn;
  const orderingSuffix = fullMpn.length > basePartNumber.length ? fullMpn.slice(basePartNumber.length) : undefined;
  return {
    fullMpn, basePartNumber, ...(orderingSuffix ? { orderingSuffix } : {}),
    ...(voltageVariantToken ? { voltageVariantToken } : {}), ...(temperatureGradeToken ? { temperatureGradeToken } : {}),
    ...(packingOnlySuffix ? { packingOnlySuffix } : {}), ...(revisionToken ? { revisionToken } : {}),
  };
}

/** Checks whether facts from `sourceMpn` can be legally reused for `targetMpn` on `constraintKind`. */
export function canReuseFactsAcrossSuffix(params: {
  sourceMpn: string; targetMpn: string; sourceManufacturer?: string; targetManufacturer?: string;
  constraintKind: string; equivalenceEvidence?: SuffixEquivalenceEvidence;
}): { allowed: boolean; reason: string } {
  const [srcMpn, tgtMpn] = [params.sourceMpn.trim().toUpperCase(), params.targetMpn.trim().toUpperCase()];
  if (!srcMpn || !tgtMpn) return { allowed: false, reason: 'EMPTY_MPN' };
  const [srcMfr, tgtMfr] = [canonicalizeManufacturer(params.sourceManufacturer), canonicalizeManufacturer(params.targetManufacturer)];
  if (srcMfr && tgtMfr && srcMfr !== tgtMfr) return { allowed: false, reason: `MANUFACTURER_MISMATCH: "${params.sourceManufacturer}" vs "${params.targetManufacturer}"` };
  if (srcMpn === tgtMpn) return { allowed: true, reason: 'EXACT_MPN_MATCH' };
  const [srcA, tgtA] = [analyzeOrderingSuffix(srcMpn), analyzeOrderingSuffix(tgtMpn)];
  if (srcA.basePartNumber !== tgtA.basePartNumber) return { allowed: false, reason: `BASE_PART_MISMATCH: "${srcA.basePartNumber}" vs "${tgtA.basePartNumber}"` };
  if (srcA.voltageVariantToken !== tgtA.voltageVariantToken) return { allowed: false, reason: `VOLTAGE_VARIANT_MISMATCH: "${srcA.voltageVariantToken ?? 'none'}" vs "${tgtA.voltageVariantToken ?? 'none'}"` };
  const ev = params.equivalenceEvidence;
  if (!ev) return { allowed: false, reason: `UNPROVEN_SUFFIX_DIFFERENCE: "${srcMpn}" vs "${tgtMpn}" (no official ordering-info equivalence evidence)` };
  const evBase = ev.basePartNumber.trim().toUpperCase();
  if (!srcMpn.startsWith(evBase) || !tgtMpn.startsWith(evBase)) return { allowed: false, reason: 'EQUIVALENCE_EVIDENCE_BASE_MISMATCH' };
  const doc = new Set(ev.documentedSuffixes.map((s) => s.trim().toUpperCase()));
  const covered = (m: string, s?: string) => doc.has(m) || Boolean(s && doc.has(s)) || Boolean(m.slice(evBase.length) && doc.has(m.slice(evBase.length)));
  if (!covered(srcMpn, srcA.orderingSuffix) || !covered(tgtMpn, tgtA.orderingSuffix) || !(ev.unaffectedConstraints.includes('*') || ev.unaffectedConstraints.includes(params.constraintKind))) {
    return { allowed: false, reason: `EQUIVALENCE_EVIDENCE_INCOMPLETE: suffix or constraint "${params.constraintKind}" not covered by ${ev.sourceRef}` };
  }
  return { allowed: true, reason: `PROVEN_SUFFIX_EQUIVALENCE(${ev.sourceRef})` };
}

const SOURCE_PRIORITY: Record<DeviceIdentityInputSource, number> = {
  user_manual: 1, user_datasheet: 2, lcsc_code: 3, manufacturer_mpn: 4, bom_row: 5, schematic_field: 6, cached_identity: 7, lceda_cli: 8,
};

/** Resolves full open device identity from multiple sources without promoting fuzzy candidates. */
export function resolveOpenDeviceIdentity(params: {
  comp?: ProjectComponent; inputs?: DeviceIdentityInput[]; cliCandidates?: CliDeviceInfo[];
}): OpenDeviceIdentity {
  const inputs: DeviceIdentityInput[] = [...(params.inputs ?? [])];
  if (params.comp) {
    inputs.push({ source: 'schematic_field', lcscId: params.comp.lcscId, manufacturer: params.comp.manufacturer, fullMpn: params.comp.partNumber || undefined, packageName: params.comp.footprint, datasheetUrl: params.comp.datasheetUrl });
  }
  inputs.sort((a, b) => SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source]);
  const pick = (g: (i: DeviceIdentityInput) => string | undefined) => { for (const x of inputs) { const v = g(x)?.trim(); if (v) return v; } return undefined; };

  const lcscId = pick((i) => i.lcscId)?.toUpperCase(), declaredMfr = pick((i) => i.manufacturer), declaredMpn = pick((i) => i.fullMpn);
  const declaredPkg = pick((i) => i.packageName), declaredTemp = pick((i) => i.temperatureGrade), declaredRev = pick((i) => i.siliconRevision);
  const declaredSub = pick((i) => i.subVariant), declaredUrl = pick((i) => i.datasheetUrl), localDatasheetPath = pick((i) => i.localDatasheetPath);
  const inputSources = Array.from(new Set(inputs.map((i) => i.source)));
  const cliCandidates = params.cliCandidates ?? [];
  const conflicts: string[] = [];

  const distinctMfrs = new Set(inputs.map((i) => canonicalizeManufacturer(i.manufacturer)).filter((m): m is string => Boolean(m)));
  if (distinctMfrs.size > 1) conflicts.push(`MANUFACTURER_CONFLICT: multiple manufacturers in inputs (${Array.from(distinctMfrs).join(' vs ')})`);

  const build = (finalLcsc: string | undefined, finalMfr: string | undefined, finalMpn: string | undefined, finalPkg: string | undefined, finalUrl: string | undefined, sources: DeviceIdentityInputSource[], matchConfidence: IdentityMatchConfidence, eligible: boolean, candidates: OpenDeviceIdentity['candidates']): OpenDeviceIdentity => {
    const suf = finalMpn ? analyzeOrderingSuffix(finalMpn) : undefined;
    const temp = declaredTemp ?? suf?.temperatureGradeToken, rev = declaredRev ?? suf?.revisionToken, sub = declaredSub ?? suf?.voltageVariantToken;
    return {
      ...(finalLcsc ? { lcscId: finalLcsc.toUpperCase() } : {}),
      ...(finalMfr ? { manufacturer: finalMfr, canonicalManufacturer: canonicalizeManufacturer(finalMfr) } : {}),
      ...(finalMpn ? { fullMpn: finalMpn } : {}), ...(suf?.basePartNumber ? { basePartNumber: suf.basePartNumber } : {}),
      ...(suf?.orderingSuffix ? { orderingSuffix: suf.orderingSuffix } : {}), ...(finalPkg ? { packageName: finalPkg } : {}),
      ...(temp ? { temperatureGrade: temp } : {}), ...(rev ? { siliconRevision: rev } : {}), ...(sub ? { subVariant: sub } : {}),
      ...(finalUrl ? { datasheetUrl: finalUrl } : {}), ...(localDatasheetPath ? { localDatasheetPath } : {}),
      inputSources: sources, matchConfidence, eligibleForMandatoryRules: eligible, conflicts, candidates,
    };
  };

  if (cliCandidates.length === 0) {
    const hasUser = inputs.some((i) => i.source === 'user_manual' || i.source === 'user_datasheet');
    const conf: IdentityMatchConfidence = hasUser ? 'user_declared' : declaredMfr && declaredMpn ? 'exact_mfr_mpn' : 'unmatched';
    return build(lcscId, declaredMfr, declaredMpn, declaredPkg, declaredUrl, inputSources, conf, (conf === 'user_declared' || conf === 'exact_mfr_mpn') && Boolean(declaredMpn) && conflicts.length === 0, []);
  }

  const upperMpn = declaredMpn?.toUpperCase(), canonDeclaredMfr = canonicalizeManufacturer(declaredMfr);
  const exactLcscHit = lcscId ? cliCandidates.find((c) => c.lcscId?.trim().toUpperCase() === lcscId) : undefined;
  const exactMpnHits = upperMpn ? cliCandidates.filter((c) => c.partNumber.trim().toUpperCase() === upperMpn) : [];
  let exactMfrMpnHit: CliDeviceInfo | undefined, exactMpnHit: CliDeviceInfo | undefined;
  if (exactMpnHits.length > 0) {
    if (canonDeclaredMfr) {
      exactMfrMpnHit = exactMpnHits.find((c) => canonicalizeManufacturer(c.manufacturer) === canonDeclaredMfr);
      if (!exactMfrMpnHit) conflicts.push(`MANUFACTURER_CONFLICT: declared="${declaredMfr}" vs catalog="${Array.from(new Set(exactMpnHits.map((c) => c.manufacturer || 'UNKNOWN'))).join(', ')}" for MPN "${declaredMpn}"`);
    } else {
      const mfrSet = new Set(exactMpnHits.map((c) => canonicalizeManufacturer(c.manufacturer)).filter((m): m is string => Boolean(m)));
      if (mfrSet.size > 1) conflicts.push(`AMBIGUOUS_MANUFACTURER: MPN "${declaredMpn}" matches multiple manufacturers (${Array.from(mfrSet).join(', ')}); specify manufacturer or LCSC C-code`);
      else exactMpnHit = exactMpnHits[0];
    }
  }

  const chosen = exactLcscHit ?? exactMfrMpnHit ?? exactMpnHit ?? cliCandidates[0];
  const conf: IdentityMatchConfidence = exactLcscHit ? 'exact_lcsc' : exactMfrMpnHit ? 'exact_mfr_mpn' : exactMpnHit ? 'exact_mpn' : 'fuzzy_candidate';
  if (exactLcscHit && upperMpn && exactLcscHit.partNumber.trim().toUpperCase() !== upperMpn) {
    const [schA, catA] = [analyzeOrderingSuffix(upperMpn), analyzeOrderingSuffix(exactLcscHit.partNumber)];
    if (schA.basePartNumber !== catA.basePartNumber || schA.voltageVariantToken !== catA.voltageVariantToken) {
      conflicts.push(`MPN_CONFLICT: input="${declaredMpn}" vs catalog(${lcscId})="${exactLcscHit.partNumber}"`);
    }
  }
  const chosenMfrCanon = canonicalizeManufacturer(chosen.manufacturer);
  if (canonDeclaredMfr && chosenMfrCanon && canonDeclaredMfr !== chosenMfrCanon) {
    const msg = `MANUFACTURER_CONFLICT: input="${declaredMfr}" vs catalog="${chosen.manufacturer}"`;
    if (!conflicts.includes(msg)) conflicts.push(msg);
  }
  const [inPkg, catPkg] = [normalizePackageToken(declaredPkg), normalizePackageToken(chosen.packageName)];
  if (inPkg && catPkg && !inPkg.includes(catPkg) && !catPkg.includes(inPkg)) conflicts.push(`PACKAGE_CONFLICT: input="${declaredPkg}" vs catalog="${chosen.packageName}"`);

  return build(
    chosen.lcscId ?? lcscId, chosen.manufacturer ?? declaredMfr, chosen.partNumber || declaredMpn,
    chosen.packageName ?? declaredPkg, chosen.datasheetUrl ?? declaredUrl,
    Array.from(new Set([...inputSources, 'lceda_cli'])), conf,
    (conf === 'exact_lcsc' || conf === 'exact_mfr_mpn' || conf === 'exact_mpn') && conflicts.length === 0,
    cliCandidates.map((c) => ({ ...(c.lcscId ? { lcscId: c.lcscId } : {}), ...(c.manufacturer ? { manufacturer: c.manufacturer } : {}), fullMpn: c.partNumber, ...(c.packageName ? { packageName: c.packageName } : {}), ...(c.datasheetUrl ? { datasheetUrl: c.datasheetUrl } : {}), source: c.source })),
  );
}
