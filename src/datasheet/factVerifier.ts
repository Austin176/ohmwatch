// SPDX-License-Identifier: AGPL-3.0-only
import type { OpenDeviceIdentity } from './deviceIdentity.ts';
import type { DatasheetExtractionResult, DeviceFactKey, ExtractedDeviceFact, PdfCitation, PdfPageIndex } from './datasheetExtractor.ts';
import type { DeviceCapabilityModel } from './deviceModels.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export type FactVerificationStatus = 'verified' | 'pending_verification' | 'conflicted';

export interface VerifiedDeviceFact extends ExtractedDeviceFact {
  citationStatus?: 'PASS' | 'UNKNOWN';
  verificationStatus: FactVerificationStatus;
  verificationReasons: string[];
}

export interface FactVerificationReport {
  identityEligible: boolean;
  documentApplicable: boolean;
  verifiedFacts: VerifiedDeviceFact[];
  pendingFacts: VerifiedDeviceFact[];
  conflictedFacts: VerifiedDeviceFact[];
  verifiedFactKeys: DeviceFactKey[];
  conflicts: string[];
  compiledProfile?: DatasheetConstraintProfile;
}

export function verifyPdfCitation(index?: PdfPageIndex, citation?: Partial<PdfCitation> | null): 'PASS' | 'UNKNOWN' {
  const page = citation?.page;
  const quote = citation?.sourceQuote;
  if (!index || !/^[a-f0-9]{64}$/.test(index.documentSha256) || citation?.documentSha256 !== index.documentSha256 ||
      typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 ||
      typeof quote !== 'string' || quote.trim().length < 6) return 'UNKNOWN';
  return index.pages[page - 1]?.includes(quote) ? 'PASS' : 'UNKNOWN';
}
const approxEq = (a: number, b: number, rel = 0.02, abs = 1e-4) => Math.abs(a - b) <= Math.max(abs, Math.abs(a) * rel);

function quoteAppearsInDocument(sourceQuote: string, rawDocumentText: string): boolean {
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
  const quote = normalize(sourceQuote);
  return quote.length >= 6 && normalize(rawDocumentText).includes(quote);
}

function numericValuesMatchQuote(fact: ExtractedDeviceFact): boolean {
  if (typeof fact.value === 'boolean' || typeof fact.value === 'string') return true;
  const nums = Array.from(fact.sourceQuote.matchAll(/\d+(?:\.\d+)?/g), (m) => Number(m[0])).filter(Number.isFinite);
  const hit = (t: number) =>
    nums.some((n) => [1, 1e-3, 1e-6, 1e3].some((s) => Math.abs(n * s - t) <= Math.max(s === 1 ? 1e-4 : s === 1e-3 ? 1e-5 : s === 1e-6 ? 1e-7 : 1e-2, t * 1e-3)));
  return typeof fact.value === 'number' ? hit(fact.value) : hit(fact.value.min) && hit(fact.value.max);
}

function factValuesEqual(a: ExtractedDeviceFact['value'], b: ExtractedDeviceFact['value']): boolean {
  if (typeof a === 'number' && typeof b === 'number') return approxEq(a, b);
  if (typeof a === 'object' && typeof b === 'object' && a && b) return approxEq(a.min, b.min) && approxEq(a.max, b.max);
  return a === b;
}

/** Objective, evidence-grounded fact-level verifier. Never trusts ungrounded claims or promotes `typ` to guaranteed bounds. */
export function verifyExtractedDeviceFacts(params: {
  identity: OpenDeviceIdentity;
  extraction: DatasheetExtractionResult;
  pdfIndex?: PdfPageIndex;
  capabilities?: DeviceCapabilityModel[];
}): FactVerificationReport {
  const { identity, extraction } = params;
  const verifiedFacts: VerifiedDeviceFact[] = [];
  const pendingFacts: VerifiedDeviceFact[] = [];
  const conflictedFacts: VerifiedDeviceFact[] = [];
  const conflicts: string[] = [...identity.conflicts];

  const identityEligible = identity.eligibleForMandatoryRules && Boolean(identity.fullMpn) && identity.conflicts.length === 0;
  const documentApplicable = extraction.applicability.isApplicableToTarget;
  const validDocHash = /^[a-f0-9]{64}$/i.test(extraction.documentSha256);

  const byKey = new Map<DeviceFactKey, ExtractedDeviceFact[]>();
  for (const f of extraction.facts) {
    if (!f.sourceQuote?.trim() || f.documentSha256 !== extraction.documentSha256 ||
        ((params.pdfIndex || f.page !== undefined) && verifyPdfCitation(params.pdfIndex, f) !== 'PASS')) {
      pendingFacts.push({ ...f, citationStatus: 'UNKNOWN', verificationStatus: 'pending_verification',
        verificationReasons: ['DOCUMENT_CITATION_UNVERIFIED'] });
      continue;
    }
    const arr = byKey.get(f.factKey) ?? [];
    arr.push(f);
    byKey.set(f.factKey, arr);
  }

  for (const [factKey, group] of byKey) {
    const distinct: ExtractedDeviceFact[] = [];
    for (const item of group) if (!distinct.some((d) => factValuesEqual(d.value, item.value))) distinct.push(item);

    const hasConflict = distinct.length > 1 &&
      distinct.some((a, i) => distinct.slice(i + 1).some((b) => (a.conditions ?? '') === (b.conditions ?? '')));
    if (hasConflict) {
      const msg = `DATA_CONFLICT on "${factKey}": multiple contradictory values extracted (${distinct.map((d) => JSON.stringify(d.value)).join(' vs ')})`;
      conflicts.push(msg);
      distinct.forEach((item) => conflictedFacts.push({ ...item, verificationStatus: 'conflicted', verificationReasons: [msg] }));
      continue;
    }

    const primary = distinct[0];
    const reasons: string[] = [];
    if (!identityEligible) reasons.push(`IDENTITY_NOT_CONFIRMED(confidence=${identity.matchConfidence}, conflicts=${identity.conflicts.length})`);
    if (!validDocHash) reasons.push('MISSING_VALID_DOCUMENT_SHA256');
    if (!documentApplicable) reasons.push(`DOCUMENT_APPLICABILITY_UNCONFIRMED(${extraction.applicability.applicabilityReason})`);
    if (!quoteAppearsInDocument(primary.sourceQuote, extraction.rawText)) reasons.push('SOURCE_QUOTE_NOT_FOUND_IN_RAW_DOCUMENT');
    if (!numericValuesMatchQuote(primary)) reasons.push('NUMERIC_VALUE_MISMATCH_WITH_SOURCE_QUOTE');
    if (primary.parameterType === 'typ') reasons.push('TYPICAL_VALUE_NOT_GUARANTEED_BOUND');

    if (reasons.length === 0) verifiedFacts.push({ ...primary, verificationStatus: 'verified', verificationReasons: ['VERIFIED_AGAINST_RAW_DOCUMENT_EVIDENCE'] });
    else pendingFacts.push({ ...primary, verificationStatus: 'pending_verification', verificationReasons: reasons });
  }

  // Cross-fact physics consistency check: operatingRange.max <= absMax
  const opRangeFact = verifiedFacts.find((f) => f.factKey === 'operating_voltage_range');
  const absMaxFact = verifiedFacts.find((f) => f.factKey === 'absolute_maximum_voltage');
  if (opRangeFact && absMaxFact && typeof opRangeFact.value === 'object' && typeof absMaxFact.value === 'number' && opRangeFact.value.max > absMaxFact.value) {
    const msg = `PHYSICS_CONFLICT: operating_voltage_range.max (${opRangeFact.value.max}V) > absolute_maximum_voltage (${absMaxFact.value}V)`;
    conflicts.push(msg);
    for (const bad of [opRangeFact, absMaxFact]) {
      const idx = verifiedFacts.indexOf(bad);
      if (idx >= 0) verifiedFacts.splice(idx, 1);
      conflictedFacts.push({ ...bad, verificationStatus: 'conflicted', verificationReasons: [msg] });
    }
  }

  const compiledProfile = verifiedFacts.length > 0 && identity.fullMpn
    ? compileVerifiedFactsToProfile({
        identity, verifiedFacts, documentSha256: extraction.documentSha256,
        documentRevision: extraction.applicability.documentRevision, capabilities: params.capabilities,
      })
    : undefined;

  return {
    identityEligible, documentApplicable, verifiedFacts, pendingFacts, conflictedFacts,
    verifiedFactKeys: verifiedFacts.map((f) => f.factKey), conflicts,
    ...(compiledProfile ? { compiledProfile } : {}),
  };
}

/** Compiles ONLY verified device facts into a partial `DatasheetConstraintProfile`. */
export function compileVerifiedFactsToProfile(params: {
  identity: OpenDeviceIdentity;
  verifiedFacts: VerifiedDeviceFact[];
  documentSha256: string;
  documentRevision?: string;
  capabilities?: DeviceCapabilityModel[];
}): DatasheetConstraintProfile | undefined {
  const { identity, verifiedFacts } = params;
  if (!identity.fullMpn || verifiedFacts.length === 0) return undefined;

  const get = (k: DeviceFactKey) => verifiedFacts.find((f) => f.factKey === k && f.verificationStatus === 'verified');
  const num = (k: DeviceFactKey) => { const f = get(k); return f && typeof f.value === 'number' ? f.value : undefined; };

  const opRange = get('operating_voltage_range');
  const absMax = get('absolute_maximum_voltage');
  const epFact = get('exposed_pad_connection');
  const fbVrefV = num('buck_fb_vref');

  const voltageConstraints: DatasheetConstraintProfile['voltageConstraints'] = {};
  if (opRange && typeof opRange.value === 'object') {
    voltageConstraints.operatingRange = { min: opRange.value.min, max: opRange.value.max, source: `${opRange.sectionRef}: ${opRange.sourceQuote.slice(0, 100)}` };
  }
  if (absMax && typeof absMax.value === 'number') {
    voltageConstraints.absoluteMaximum = { max: absMax.value, source: `${absMax.sectionRef}: ${absMax.sourceQuote.slice(0, 100)}` };
  }

  const [ldoVout, ldoDropFact, rTheta] = [num('ldo_vout_nominal'), get('ldo_dropout_voltage'), num('thermal_rtheta_ja')];
  const ldoIout = num('ldo_max_output_current');
  const ldoMinCin = num('ldo_min_input_cap_uf');
  const linearRegulator: DatasheetConstraintProfile['linearRegulator'] =
    ldoVout !== undefined && ldoDropFact && typeof ldoDropFact.value === 'number' && rTheta !== undefined
      ? (() => {
          const assumedLoadCurrentA = ldoIout !== undefined ? Math.min(ldoIout * 0.5, 0.5) : 0.2;
          return {
            vinPinRegex: '^(vin|in|vdd|vcc)$', voutNominal: ldoVout, minDropoutV: ldoDropFact.value,
            maxSafeDropV: Number((55 / rTheta / Math.max(assumedLoadCurrentA, 0.05)).toFixed(2)),
            rThetaJaCPerW: rTheta, assumedLoadCurrentA,
            ...(ldoMinCin !== undefined ? { minInputCapUf: ldoMinCin } : {}), sectionRef: ldoDropFact.sectionRef,
          };
        })()
      : undefined;

  const [mosChan, mosVdsFact, mosVgs] = [get('mosfet_channel'), get('mosfet_vds_max'), num('mosfet_vgs_max')];
  const [mosVgsTest, mosRds, mosId] = [num('mosfet_vgs_test'), num('mosfet_rds_on_max'), num('mosfet_id_cont_max')];
  const mosfetModel: DatasheetConstraintProfile['mosfetModel'] =
    mosChan && (mosChan.value === 'N' || mosChan.value === 'P') && mosVdsFact && typeof mosVdsFact.value === 'number' && mosVgs !== undefined
      ? {
          channel: mosChan.value, vdsMaxV: mosVdsFact.value, vgsMaxV: mosVgs,
          ...(mosVgsTest !== undefined ? { vgsTestV: mosVgsTest } : {}),
          ...(mosRds !== undefined ? { rdsOnMaxOhm: mosRds } : {}),
          ...(mosId !== undefined ? { idContMaxA: mosId } : {}),
          ...(rTheta !== undefined ? { rThetaJaCPerW: rTheta } : {}),
          sectionRef: mosVdsFact.sectionRef,
        }
      : undefined;

  const fiveVTol = get('digital_io_five_volt_tolerant');
  const digitalPinSpecs: DatasheetConstraintProfile['digitalPinSpecs'] =
    fiveVTol?.value === true
      ? [{ pinNameRegex: '^(?:I|IN|A|B|IO|GPIO|SDA|SCL|RX|TX|D\\d+)', fiveVoltTolerant: true, maxInputV: 5.5, sectionRef: fiveVTol.sectionRef }]
      : undefined;

  const hasVc = Boolean(voltageConstraints.operatingRange || voltageConstraints.absoluteMaximum);
  if (!hasVc && !epFact && fbVrefV === undefined && !linearRegulator && !mosfetModel && !digitalPinSpecs) return undefined;

  const mpn = identity.fullMpn.trim();
  const slug = mpn.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36);
  return {
    profileId: `DYN-${slug}`,
    partNumberRegex: `^${mpn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    ...(identity.lcscId ? { lcscIds: [identity.lcscId] } : {}),
    ...(identity.manufacturer ? { manufacturer: identity.manufacturer } : {}),
    exactPartNumbers: [mpn],
    ...(identity.packageName ? { packageVariants: [identity.packageName] } : {}),
    ...(epFact && (epFact.value === 'GND' || epFact.value === 'VIN' || epFact.value === 'VOUT' || epFact.value === 'FLOAT')
      ? { epConnection: epFact.value, epSectionRef: epFact.sectionRef } : {}),
    ...(hasVc ? { voltageConstraints } : {}),
    ...(fbVrefV !== undefined ? { fbVrefV } : {}),
    ...(linearRegulator ? { linearRegulator } : {}),
    ...(mosfetModel ? { mosfetModel } : {}),
    ...(digitalPinSpecs ? { digitalPinSpecs } : {}),
    ...(params.capabilities?.length ? { deviceCapabilities: params.capabilities } : {}),
    verifiedFactKeys: verifiedFacts.map((f) => f.factKey),
    evidenceTier: 'A_DATASHEET_ERRATA',
    verificationStatus: 'verified',
    documentSource: verifiedFacts[0]?.sourceUrl ?? verifiedFacts[0]?.source,
    ...(params.documentRevision ? { documentRevision: params.documentRevision } : {}),
    documentSha256: params.documentSha256,
    summary: `Dynamic evidence-verified facts for ${identity.manufacturer ?? 'Unknown Mfr'} ${identity.fullMpn} (${verifiedFacts.length} verified facts).`,
  };
}
