// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { canReuseFactsAcrossSuffix, normalizePackageToken, packageTokensIn, type OpenDeviceIdentity } from './deviceIdentity.ts';
import {
  digitalPinNames, extractStructuredFactsFromText, namesTolerantPins, negatedOrExcepted,
  type DatasheetExtractionResult, type DeviceFactKey, type DocumentApplicabilityInfo,
  type ExtractedDeviceFact, type PdfCitation, type PdfPageEvidence,
} from './datasheetExtractor.ts';
import type { DeviceCapabilityModel } from './deviceModels.ts';
import { buildDynamicKnowledgeKey } from './dynamicCache.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export type FactVerificationStatus = 'verified' | 'pending_verification' | 'conflicted';

export interface VerifiedDeviceFact extends ExtractedDeviceFact {
  citationStatus?: 'PASS' | 'UNKNOWN';
  verifiedFor?: string;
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

export function verifyPdfCitation(index?: PdfPageEvidence, citation?: Partial<PdfCitation> | null): 'PASS' | 'UNKNOWN' {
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

function factValuesEqual(a: ExtractedDeviceFact['value'], b: ExtractedDeviceFact['value']): boolean {
  if (typeof a === 'number' && typeof b === 'number') return approxEq(a, b);
  if (typeof a === 'object' && typeof b === 'object' && a && b) return approxEq(a.min, b.min) && approxEq(a.max, b.max);
  return a === b;
}

function scopeIssues(f: ExtractedDeviceFact, identity: OpenDeviceIdentity, document: DocumentApplicabilityInfo): string[] {
  const reasons: string[] = [];
  const mpn = identity.fullMpn?.trim().toUpperCase() ?? '';
  const [suffixPackage] = packageTokensIn(mpn);
  const pkg = normalizePackageToken(identity.packageName) || suffixPackage;
  const packages = f.applicablePackages ?? [], variants = f.applicableVariants ?? [];
  const allPackages = document.packageTokens ?? [], allVariants = document.partVariants ?? [];
  if (!identity.manufacturer || !document.detectedManufacturer) reasons.push('MANUFACTURER_UNCONFIRMED');
  if (!pkg || !allPackages.includes(pkg) || (suffixPackage && suffixPackage !== pkg)) reasons.push('PACKAGE_UNCONFIRMED');
  if (packages.length > 1 || (!packages.length && allPackages.length > 1)) reasons.push('AMBIGUOUS_PACKAGE_COLUMN');
  if (packages.some(p => p !== pkg)) reasons.push('PACKAGE_MISMATCH');
  for (const variant of variants.length ? variants : document.matchedPartTokens) {
    const match = canReuseFactsAcrossSuffix({
      sourceMpn: variant, targetMpn: mpn, constraintKind: f.factKey,
      sourceManufacturer: document.detectedManufacturer, targetManufacturer: identity.manufacturer,
    });
    if (!match.allowed) reasons.push(`VARIANT_UNCONFIRMED(${match.reason})`);
  }
  // A package qualifier can disambiguate a shared manual only if exactly one SKU maps to that package.
  if (!variants.length && allVariants.length > 1) {
    const possible = allVariants.filter(code => !packageTokensIn(code).length || packageTokensIn(code).includes(pkg));
    if (packages.length !== 1 || possible.length !== 1 || possible[0] !== mpn) reasons.push('AMBIGUOUS_VARIANT');
  }
  if (/[|│\t]/.test(f.sourceQuote) || (f.tableColumns && f.tableColumns.join(',') !== 'min,typ,max') ||
      (f.sourceQuote.match(/\d+(?:\.\d+)?\s*V?\s*(?:to|~|～|-|–)\s*\d+(?:\.\d+)?\s*V\b/gi)?.length ?? 0) > 1) {
    reasons.push('AMBIGUOUS_TABLE_COLUMNS');
  }
  if (f.footnoteRefs?.length && f.footnoteRefs.length !== f.footnoteTexts?.length) reasons.push('FOOTNOTE_UNRESOLVED');
  const evidence = [f.sourceQuote, ...(f.footnoteTexts ?? []), ...(f.adjacentQualifiers ?? [])].join(' ');
  // A profile that cannot express a precondition must never turn it into an unconditional bound.
  const vgsTest = (f.factKey === 'mosfet_vgs_test' || f.factKey === 'mosfet_rds_on_max') &&
    /^VGS\s*=\s*[-+]?\d+(?:\.\d+)?\s*V$/i.test(f.conditions ?? '');
  if (/\b(?:when|if|while|provided|during|subject to|depending on|conditional|under|may|optional(?:ly)?|only in|in \w+ mode|at \d+(?:\.\d+)?\s*V)\b|仅当|条件下|取决于/i.test(evidence) ||
      (!vgsTest && (f.conditions || /\b(?:TA|TJ|IOUT|ID|VGS|VIN|VOUT|VCC|VDD|fSW)\s*[=≤≥<>]/i.test(evidence)))) {
    reasons.push('CONDITION_NOT_ENFORCEABLE');
  }
  return reasons;
}

function semanticIssues(f: ExtractedDeviceFact): string[] {
  const reasons: string[] = [];
  if (f.negativeOrException || [f.sourceQuote, f.conditions ?? '', ...(f.footnoteTexts ?? [])].some(negatedOrExcepted)) {
    reasons.push('NEGATION_OR_EXCEPTION');
  }
  if (f.factKey === 'digital_io_vih_min' && f.parameterType !== 'min') reasons.push('MINIMUM_UNCONFIRMED');
  if (f.factKey.startsWith('digital_io_') && !f.pinNames?.length) reasons.push('PIN_SCOPE_UNCONFIRMED');
  if (f.factKey === 'digital_io_five_volt_tolerant' && !namesTolerantPins(f.sourceQuote)) {
    reasons.push('AMBIGUOUS_PIN_SCOPE');
  }
  if (f.factKey === 'exposed_pad_connection') {
    // An EP mention elsewhere in the row cannot establish the subject of a connection.
    const claim = f.sourceQuote.replace(/\b(?:exposed\s+(?:thermal\s+)?pad|thermal\s+pad|EP)\b/gi, '#');
    const direct = f.value === 'GND'
      ? /\bconnect\s+(?:the\s+)?#\s+to\s+(?:GND|ground|VSS)\b|#\s+(?:(?:must|shall|should)\s+be\s+|is\s+)?connected\s+to\s+(?:GND|ground|VSS)\b/i
      : /\bleave\s+(?:the\s+)?#\s+(?:floating|unconnected)\b|#\s+(?:(?:must|shall|should)\s+be\s+|is\s+)?(?:left\s+)?(?:floating|unconnected)\b/i;
    if (!direct.test(claim)) reasons.push('PAD_CONNECTION_UNCONFIRMED');
  }
  if ((f.factKey === 'operating_voltage_range' || f.factKey === 'absolute_maximum_voltage') &&
      (digitalPinNames(f.sourceQuote).length || /\b(?:pins?|balls?|signals?|I\/?O|VDD\w+|VCC\w+|AVDD|DVDD|VBAT|VIO)\b/i.test(f.sourceQuote))) {
    reasons.push('PIN_SPECIFIC_VOLTAGE_NOT_GLOBAL');
  }
  if (f.factKey === 'ldo_min_input_cap_uf' || f.factKey === 'ldo_min_output_cap_uf') {
    const subject = f.factKey === 'ldo_min_input_cap_uf' ? /^(?:input\s+capacitor|cin\b|输入电容)/i : /^(?:output\s+capacitor|cout\b|输出电容)/i;
    const claim = f.sourceQuote.replace(subject, '#');
    if (f.parameterType !== 'min' || f.unit !== 'uF' ||
        !/^#\s*[:=]?\s*(?:min(?:imum)?|at\s+least|>=|≥|最小)\s*[:=]?\s*\d+(?:\.\d+)?\s*[uµμnp]F(?:\s+ceramic)?[.]?$/i.test(claim))
      reasons.push('MINIMUM_CAPACITANCE_UNCONFIRMED');
  }
  if (/^(?:ldo_max_output_current|ldo_dropout_voltage|mosfet_(?:vds_max|vgs_max|rds_on_max|id_cont_max))$/.test(f.factKey) &&
      f.parameterType !== 'max' && f.parameterType !== 'abs_max') reasons.push('MAXIMUM_UNCONFIRMED');
  if (f.parameterType === 'max' && /\b(?:min(?:imum)?|typ(?:ical)?|recommended)\b/i.test(f.sourceQuote))
    reasons.push('AMBIGUOUS_MAXIMUM');
  if (f.parameterType === 'abs_max' && /\b(?:min(?:imum)?|typ(?:ical)?|recommended)\b/i.test(f.sourceQuote))
    reasons.push('ABSOLUTE_MAXIMUM_UNCONFIRMED');
  if (f.parameterType === 'range' && /\btyp(?:ical)?\b/i.test(f.sourceQuote))
    reasons.push('TYPICAL_RANGE_NOT_GUARANTEED');
  if (f.factKey === 'ldo_vout_nominal' && /\b(?:min(?:imum)?|max(?:imum)?|recommended|typ(?:ical)?)\b/i.test(f.sourceQuote))
    reasons.push('NOMINAL_OUTPUT_UNCONFIRMED');
  if (f.parameterType === 'typ') reasons.push('TYPICAL_VALUE_NOT_GUARANTEED_BOUND');
  return reasons;
}

const rowKey = (f: ExtractedDeviceFact) => `${f.page}:${f.factKey}:${f.sourceQuote}`;

/** Objective, evidence-grounded fact-level verifier. Never trusts ungrounded claims or promotes `typ` to guaranteed bounds. */
export function verifyExtractedDeviceFacts(params: {
  identity: OpenDeviceIdentity;
  extraction: DatasheetExtractionResult;
  pdfIndex?: PdfPageEvidence;
  capabilities?: DeviceCapabilityModel[];
}): FactVerificationReport {
  const { identity, extraction, pdfIndex } = params;
  const verifiedFacts: VerifiedDeviceFact[] = [];
  const pendingFacts: VerifiedDeviceFact[] = [];
  const conflictedFacts: VerifiedDeviceFact[] = [];
  const conflicts: string[] = [...identity.conflicts];

  const identityEligible = identity.eligibleForMandatoryRules && Boolean(identity.fullMpn) && identity.conflicts.length === 0;
  const verifiedFor = buildDynamicKnowledgeKey({ ...identity, fullMpn: identity.fullMpn ?? '' });
  // Reconstruct whole rows from the trusted index. A substring alone could omit "not", a package or a footnote.
  const indexed = extraction.facts.length ? extractStructuredFactsFromText({
    text: extraction.rawText, pdfIndex, documentSha256: extraction.documentSha256, source: extraction.facts[0].source,
    targetMpn: identity.fullMpn, targetManufacturer: identity.manufacturer,
    requestedFactKeys: [...new Set(extraction.facts.map(f => f.factKey))],
  }) : undefined;
  const rows = new Map<string, ExtractedDeviceFact | null>();
  for (const row of indexed?.facts ?? []) rows.set(rowKey(row), rows.has(rowKey(row)) ? null : row);
  const document = indexed?.applicability ?? extraction.applicability;
  const documentApplicable = document.isApplicableToTarget && extraction.applicability.isApplicableToTarget;
  const validDocHash = /^[a-f0-9]{64}$/.test(extraction.documentSha256) &&
    extraction.applicability.documentSha256 === extraction.documentSha256;
  // Older text-only callers provide a digest of the text itself, never a PDF digest.
  const textDigestMatches = !pdfIndex && createHash('sha256').update(extraction.rawText).digest('hex') === extraction.documentSha256;
  const byKey = new Map<DeviceFactKey, VerifiedDeviceFact[]>();
  const denied = (indexed?.facts ?? []).filter(row => row.negativeOrException &&
    (row.factKey === 'digital_io_five_volt_tolerant' || row.factKey === 'exposed_pad_connection') &&
    !scopeIssues(row, identity, document).some(s => /PACKAGE|VARIANT/.test(s)));
  for (const candidate of extraction.facts) {
    const textOnly = extraction.mimeType === 'text/html' || (textDigestMatches &&
      (extraction.mimeType === 'text/plain' || (!extraction.mimeType && candidate.source !== 'user_local_pdf')));
    const isPdf = !textOnly || Boolean(pdfIndex || candidate.page !== undefined || /\.pdf(?:$|[?#])/i.test(candidate.sourceUrl ?? ''));
    const citationStatus = isPdf ? verifyPdfCitation(pdfIndex, candidate) : undefined;
    const row = rows.get(rowKey(candidate));
    const reasons: string[] = [];
    if (!identityEligible) reasons.push(`IDENTITY_NOT_CONFIRMED(confidence=${identity.matchConfidence}, conflicts=${identity.conflicts.length})`);
    if (!validDocHash || candidate.documentSha256 !== extraction.documentSha256 ||
        (pdfIndex && pdfIndex.documentSha256 !== extraction.documentSha256)) reasons.push('DOCUMENT_SHA256_MISMATCH');
    if (!documentApplicable) reasons.push(`DOCUMENT_APPLICABILITY_UNCONFIRMED(${document.applicabilityReason})`);
    if (isPdf && citationStatus !== 'PASS') reasons.push(pdfIndex ? 'DOCUMENT_CITATION_UNVERIFIED' : 'PDF_INDEX_UNAVAILABLE');
    if (!row || JSON.stringify(row.value) !== JSON.stringify(candidate.value) || row.parameterType !== candidate.parameterType ||
          row.unit !== candidate.unit || row.conditions !== candidate.conditions) reasons.push(isPdf ? 'PDF_ROW_OR_VALUE_UNCONFIRMED' : 'TEXT_ROW_OR_VALUE_UNCONFIRMED');
    if (row) {
      reasons.push(...scopeIssues(row, identity, document));
      if (candidate.applicableVariants?.some(v => v.toUpperCase() !== identity.fullMpn?.toUpperCase())) reasons.push('VARIANT_MISMATCH');
      if (candidate.applicablePackages?.some(p => !row.applicablePackages?.includes(p))) reasons.push('PACKAGE_MISMATCH');
      if (candidate.pinNames?.some(pin => !row.pinNames?.includes(pin))) reasons.push('PIN_SCOPE_MISMATCH');
      if (!row.negativeOrException && denied.some(d => d.factKey === row.factKey &&
        (!d.pinNames?.length || d.pinNames.some(p => row.pinNames?.includes(p))))) reasons.push('CONTRADICTORY_NEGATION_OR_EXCEPTION');
    }
    const f = row ? { ...row, source: candidate.source, sourceUrl: candidate.sourceUrl } : candidate;
    if (!f.sourceQuote || !(isPdf ? extraction.rawText.includes(f.sourceQuote) : quoteAppearsInDocument(f.sourceQuote, extraction.rawText))) {
      reasons.push('SOURCE_QUOTE_NOT_FOUND_IN_RAW_DOCUMENT');
    }
    reasons.push(...semanticIssues(f));
    if (reasons.length) {
      pendingFacts.push({ ...candidate, citationStatus, verificationStatus: 'pending_verification', verificationReasons: reasons });
      continue;
    }
    const arr = byKey.get(f.factKey) ?? [];
    arr.push({ ...f, citationStatus, verifiedFor, verificationStatus: 'verified',
      verificationReasons: [isPdf ? 'VERIFIED_AGAINST_INDEXED_PDF_ROW' : 'VERIFIED_AGAINST_RAW_DOCUMENT_EVIDENCE'] });
    byKey.set(f.factKey, arr);
  }

  for (const [factKey, eligible] of byKey) {
    if (factKey === 'digital_io_five_volt_tolerant') {
      verifiedFacts.push(...eligible);
      continue;
    }
    const distinct: VerifiedDeviceFact[] = [];
    for (const item of eligible) if (!distinct.some((d) => factValuesEqual(d.value, item.value))) distinct.push(item);
    if (distinct.length > 1) {
      const msg = `DATA_CONFLICT on "${factKey}": multiple contradictory values extracted (${distinct.map((d) => JSON.stringify(d.value)).join(' vs ')})`;
      conflicts.push(msg);
      eligible.forEach((item) => conflictedFacts.push({ ...item, verificationStatus: 'conflicted', verificationReasons: [msg] }));
      continue;
    }

    verifiedFacts.push(distinct[0]);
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
        documentRevision: document.documentRevision, capabilities: params.capabilities,
      })
    : undefined;

  return {
    identityEligible, documentApplicable, verifiedFacts, pendingFacts, conflictedFacts,
    verifiedFactKeys: [...new Set(verifiedFacts.map((f) => f.factKey))], conflicts,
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
  const { identity } = params;
  if (!identity.eligibleForMandatoryRules || identity.conflicts.length || !identity.fullMpn) return undefined;
  const target = buildDynamicKnowledgeKey({ ...identity, fullMpn: identity.fullMpn });
  const verifiedFacts = params.verifiedFacts.filter(f => f.verificationStatus === 'verified' && f.verifiedFor === target &&
    f.documentSha256 === params.documentSha256 && !semanticIssues(f).length &&
    (f.citationStatus === undefined ? f.page === undefined
      : f.citationStatus === 'PASS' && f.page !== undefined && Number.isSafeInteger(f.page) && f.page >= 1));
  if (!verifiedFacts.length) return undefined;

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

  const digitalPinSpecs: DatasheetConstraintProfile['digitalPinSpecs'] = verifiedFacts
    .filter(f => f.factKey === 'digital_io_five_volt_tolerant' && f.value === true)
    .flatMap(f => digitalPinNames(f.sourceQuote).map(pin => ({
      pinNameRegex: `^${pin.replace(/\./g, '\\.')}$`, fiveVoltTolerant: true, maxInputV: 5, sectionRef: f.sectionRef,
    })));

  const hasVc = Boolean(voltageConstraints.operatingRange || voltageConstraints.absoluteMaximum);
  if (!hasVc && !epFact && fbVrefV === undefined && !linearRegulator && !mosfetModel && !digitalPinSpecs.length) return undefined;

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
    ...(digitalPinSpecs.length ? { digitalPinSpecs } : {}),
    ...(params.capabilities?.length ? { deviceCapabilities: params.capabilities } : {}),
    verifiedFactKeys: [...new Set(verifiedFacts.map((f) => f.factKey))],
    evidenceTier: 'A_DATASHEET_ERRATA',
    verificationStatus: 'verified',
    documentSource: verifiedFacts[0]?.sourceUrl ?? verifiedFacts[0]?.source,
    ...(params.documentRevision ? { documentRevision: params.documentRevision } : {}),
    documentSha256: params.documentSha256,
    summary: `Dynamic evidence-verified facts for ${identity.manufacturer ?? 'Unknown Mfr'} ${identity.fullMpn} (${verifiedFacts.length} verified facts).`,
  };
}
