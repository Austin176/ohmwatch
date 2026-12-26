// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { buildPdfPageIndex, extractStructuredFactsFromText } from '../src/datasheet/datasheetExtractor.ts';
import { resolveOpenDeviceIdentity } from '../src/datasheet/deviceIdentity.ts';
import {
  getDynamicKnowledgeCachePath, getVerifiedDynamicProfiles, listDynamicKnowledgeEntries,
  lookupDynamicKnowledgeEntry, upsertDynamicKnowledgeEntry,
} from '../src/datasheet/dynamicCache.ts';
import { runAdaptiveAudit } from '../src/datasheet/dynamicPipeline.ts';
import { compileVerifiedFactsToProfile, verifyExtractedDeviceFacts } from '../src/datasheet/factVerifier.ts';

const target = { fullMpn: 'ZX4321-BGA', manufacturer: 'Example', packageName: 'BGA' };
const identity = resolveOpenDeviceIdentity({ inputs: [{ source: 'user_datasheet', ...target }] });
const shared = 'Example ZX4321-BGA and ZX4321-QFN MCU. Pin definitions by package. Revision 1.';
const title = 'Example ZX4321-BGA MCU. Pin definitions and electrical characteristics. Revision 1.';
const ground = 'Exposed pad must be connected to GND.';
const range = 'Operating voltage 2.5 to 5.5 V';
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

// Minimal ASCII PDF with one stream per physical page. null draws an image without a text layer.
function pdf(...pages: (string | null)[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + pages.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((page, i) => {
    const data = page === null ? 'q 400 0 0 500 0 0 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID 123456> EI Q\n'
      : 'BT /F1 9 Tf 20 700 Td 14 TL ' + page.split('\n').map(line => '(' + line.replace(/[()\\]/g, '\\$&') + ') Tj T*').join(' ') + ' ET\n';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + (5 + 2 * i) + ' 0 R >>',
      '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream');
  });
  const size = objects.length + 1;
  let data = '%PDF-1.4\n', xref = 'xref\n0 ' + size + '\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    xref += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return Buffer.from(data + xref + 'trailer\n<< /Size ' + size + ' /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n');
}

async function evidence(...pages: (string | null)[]) {
  const bytes = pdf(...pages);
  const pdfIndex = await buildPdfPageIndex(bytes);
  const extraction = extractStructuredFactsFromText({
    text: pdfIndex.pages.join('\f'), pdfIndex, documentSha256: hash(bytes), source: 'user_local_pdf',
    targetMpn: target.fullMpn, basePartNumber: identity.basePartNumber, targetManufacturer: target.manufacturer,
  });
  return { identity, extraction, pdfIndex };
}

test('ZX4321-BGA never inherits QFN EP or negated 5 V tolerance with or without a real PDF index', async () => {
  const text = [shared, 'QFN only: ' + ground, 'These inputs are not 5 V tolerant.'].join('\n');
  const indexed = await evidence(text);
  const raw = extractStructuredFactsFromText({ text, documentSha256: hash(text), source: 'user_local_pdf', targetMpn: target.fullMpn });
  for (const args of [{ identity, extraction: raw }, { identity, extraction: indexed.extraction }, indexed]) {
    assert.equal(args.extraction.facts.length, 2);
    const result = verifyExtractedDeviceFacts(args);
    assert.deepEqual(result.verifiedFactKeys, []);
    assert.equal(result.compiledProfile, undefined);
    assert.equal(result.pendingFacts.length, 2);
    assert.ok(result.pendingFacts.every(f => f.verificationReasons.length > 0));
  }
});

test('the same shared manual can prove QFN grounding and BGA operating limits independently', async () => {
  const args = await evidence(shared, '', 'QFN only: ' + ground + '\nBGA only: ' + range);
  const bga = verifyExtractedDeviceFacts(args);
  assert.deepEqual(bga.verifiedFactKeys, ['operating_voltage_range']);
  assert.equal(bga.verifiedFacts[0].page, 3);
  assert.equal(bga.verifiedFacts[0].citationStatus, 'PASS');
  assert.equal(bga.verifiedFacts[0].documentSha256, args.pdfIndex.documentSha256);
  assert.equal(bga.compiledProfile?.voltageConstraints?.operatingRange?.max, 5.5);
  assert.equal(bga.compiledProfile?.epConnection, undefined);
  const qfn = resolveOpenDeviceIdentity({ inputs: [{ ...target, source: 'user_datasheet', fullMpn: 'ZX4321-QFN', packageName: 'QFN' }] });
  const extraction = extractStructuredFactsFromText({ text: args.extraction.rawText, pdfIndex: args.pdfIndex,
    documentSha256: args.pdfIndex.documentSha256, source: 'user_local_pdf', targetMpn: qfn.fullMpn, targetManufacturer: qfn.manufacturer });
  const verified = verifyExtractedDeviceFacts({ ...args, identity: qfn, extraction });
  assert.deepEqual(verified.verifiedFactKeys, ['exposed_pad_connection']);
  assert.equal(verified.compiledProfile?.epConnection, 'GND');
});

test('PDF strong constraints require an exact full line, hash and a one-based physical page', async () => {
  const args = await evidence(title, range);
  assert.equal(verifyExtractedDeviceFacts(args).verifiedFacts.length, 1);
  for (const change of [{ page: undefined }, { page: 0 }, { page: 1 }, { page: 1.5 }, { page: 3 },
    { documentSha256: '0'.repeat(64) }, { sourceQuote: range.toLowerCase() }, { sourceQuote: 'voltage 2.5 to 5.5 V' }]) {
    const extraction = structuredClone(args.extraction);
    Object.assign(extraction.facts[0], change);
    const report = verifyExtractedDeviceFacts({ ...args, extraction });
    assert.equal(report.compiledProfile, undefined);
    assert.equal(report.pendingFacts.length, 1);
    assert.equal(report.verifiedFacts.length, 0);
  }
  const wrongIndex = { ...args.pdfIndex, documentSha256: '1'.repeat(64) };
  assert.equal(verifyExtractedDeviceFacts({ ...args, pdfIndex: wrongIndex }).verifiedFacts.length, 0);
  assert.equal(verifyExtractedDeviceFacts({ identity, extraction: args.extraction }).verifiedFacts.length, 0);
});

test('verified PDF rows remain bound to the original manufacturer, ordering code and package through compilation', async () => {
  const args = await evidence(title, range);
  const { verifiedFacts } = verifyExtractedDeviceFacts(args);
  assert.equal(verifiedFacts.length, 1);
  for (const change of [{ manufacturer: 'OtherVendor' }, { packageName: 'QFN' }, { fullMpn: 'ZX4321-BGA-TR' }]) {
    const wrong = resolveOpenDeviceIdentity({ inputs: [{ source: 'user_datasheet', ...target, ...change }] });
    assert.equal(compileVerifiedFactsToProfile({ identity: wrong, verifiedFacts, documentSha256: args.pdfIndex.documentSha256 }), undefined);
  }
  for (const edit of [{ applicableVariants: ['ZX4321-QFN'] }, { applicablePackages: ['QFN'] }, { value: { min: 2.5, max: 5 } }]) {
    const extraction = structuredClone(args.extraction);
    Object.assign(extraction.facts[0], edit);
    const changed = verifyExtractedDeviceFacts({ ...args, extraction });
    assert.equal(changed.verifiedFacts.length, 0);
    assert.equal(changed.pendingFacts.length, 1);
  }
});

test('an explicitly identified single-page device can prove a short positive limit', async () => {
  const args = await evidence('Example ZX4321-BGA\nBGA only: ' + range);
  const report = verifyExtractedDeviceFacts(args);
  assert.equal(report.compiledProfile?.voltageConstraints?.operatingRange?.max, 5.5);
  assert.equal(report.verifiedFacts[0].page, 1);
});

for (const [name, header, line, reason] of [
  ['different manufacturer', title.replace('Example', 'Texas Instruments'), range, /MANUFACTURER/],
  ['unconfirmed manufacturer', title.replace('Example', 'OtherVendor'), range, /MANUFACTURER/],
  ['longer ordering suffix', title.replace('BGA', 'BGA-TR'), range, /MPN|VARIANT|SUFFIX/],
  ['other package only', title, 'QFN only: ' + ground, /PACKAGE/],
  ['other variant of same package', title, 'ZX4321-BGA-5V0: ' + range, /VARIANT|SUFFIX|MPN/],
  ['package columns in one row', shared, 'BGA | QFN | ' + ground, /COLUMN|PACKAGE/],
  ['split package header', shared, 'BGA   QFN\n23 A1  ' + ground, /COLUMN|PACKAGE/],
  ['two voltage columns', title, range + '    1.8 to 3.3 V', /COLUMN|AMBIGUOUS/],
  ['no identified pins', title, 'These inputs are 5 V tolerant.', /PIN/],
  ['pin exception', title, 'GPIO1 and GPIO2 are 5 V tolerant except GPIO2.', /EXCEPTION|NEGAT/],
  ['negative instruction', title, 'Do not connect the exposed pad to GND.', /NEGAT/],
  ['negation on preceding line', title, 'GPIO1 is not\n5 V tolerant.', /NEGAT|PIN/],
  ['conditional tolerance', title, 'GPIO1 is 5 V tolerant only when VDD = 3.3 V.', /CONDITION/],
  ['incomplete condition', title, 'GPIO1 is 5 V tolerant when VDD =', /CONDITION/],
  ['unresolved footnote', title, 'GPIO1 is 5 V tolerant (1).', /FOOTNOTE/],
  ['exception in a footnote', title, 'GPIO1 is 5 V tolerant (1).\n(1) Except during reset.', /EXCEPTION|NEGAT|FOOTNOTE/],
  ['exception on a continuation line', title, 'GPIO1 and GPIO2 are 5 V tolerant\nexcept GPIO2.', /EXCEPTION|NEGAT/],
  ['prohibition on the preceding line', title, 'Do not\nconnect the exposed pad to GND.', /NEGAT/],
  ['optional ground connection', title, 'The exposed pad may be connected to GND.', /CONDITION|OPTIONAL/],
  ['grounding a different pin', title, 'Exposed pad information. GPIO1 must be connected to GND.', /PAD_CONNECTION/],
  ['conditional ground connection', title, 'Connect the exposed pad to GND only in debug mode.', /CONDITION/],
  ['unrelated floating pin', title, 'Exposed pad information. GPIO1 is floating.', /PAD_CONNECTION/],
  ['a signal input is not a device supply', title, 'GPIO1 input voltage range 1.8 to 3.3 V', /PIN/],
  ['separate domains are not a single supply', title, 'VDDIO operating voltage 1.8 to 3.3 V', /PIN/],
  ['unrelated signal in a different clause', title, 'GPIO1 is an output. GPIO2 is 5 V tolerant.', /PIN|COLUMN/],
  ['unrelated second pin in a following phrase', title, 'GPIO1 is 5 V tolerant, unlike GPIO2.', /PIN|NEGAT/],
  ['pin columns that lost their separators', title, 'GPIO1 GPIO2 5 V tolerant', /PIN|COLUMN/],
  ['package qualification in a footnote', title, 'BGA only: GPIO1 is 5 V tolerant (1).\n(1) QFN only.', /PACKAGE|FOOTNOTE/],
  ['reversed table header', title, 'Parameter MAX TYP MIN Unit\nSupply voltage 2.2 3.3 5.5 V', /COLUMN/],
] as const) {
  test('unverified PDF candidate retains its quote and reason for ' + name, async () => {
    const args = await evidence(header, line);
    const report = verifyExtractedDeviceFacts(args);
    assert.equal(report.compiledProfile, undefined);
    assert.equal(report.verifiedFacts.length, 0);
    assert.ok(report.pendingFacts.length > 0);
    assert.equal(report.pendingFacts[0].sourceQuote, args.extraction.facts[0].sourceQuote);
    assert.match(report.pendingFacts[0].verificationReasons.join(' '), reason);
  });
}

test('only positively named pins get 5 V tolerance, without extrapolation to 5.5 V or other GPIOs', async () => {
  const args = await evidence(title, 'GPIO1 and GPIO2 are 5 V tolerant.\nSDA is 5 V tolerant.\nGPIO3 is not 5 V tolerant.');
  const report = verifyExtractedDeviceFacts(args);
  const specs = report.compiledProfile?.digitalPinSpecs ?? [];
  const match = (pin: string) => specs.find(spec => new RegExp(spec.pinNameRegex, 'i').test(pin));
  for (const pin of ['GPIO1', 'GPIO2', 'SDA']) {
    assert.equal(match(pin)?.fiveVoltTolerant, true);
    assert.equal(match(pin)?.maxInputV, 5);
  }
  for (const pin of ['GPIO10', 'GPIO3', 'SCL', 'A', 'RX']) assert.equal(match(pin), undefined);
  assert.equal(report.pendingFacts.length, 1);
  assert.match(report.pendingFacts[0].verificationReasons.join(' '), /NEGAT/);
});

test('a contradictory denial on the same pin blocks that positive fact but leaves other pins intact', async () => {
  const args = await evidence(title, 'GPIO1 is 5 V tolerant.\nGPIO1 is not 5 V tolerant.\nGPIO2 is 5 V tolerant.');
  const report = verifyExtractedDeviceFacts(args);
  assert.deepEqual(report.compiledProfile?.digitalPinSpecs?.map(s => s.pinNameRegex), ['^GPIO2$']);
  assert.equal(report.pendingFacts.length + report.conflictedFacts.length, 2);
});

test('an explicitly conditioned MOSFET test stays bound to its stated gate voltage', async () => {
  const args = await evidence(title, 'N-Channel MOSFET\nAbsolute Maximum Ratings\nDrain-Source Voltage VDSS 60 V\nGate-Source Voltage VGSS 20 V\nElectrical Characteristics\nRDS(on) VGS = 10 V max 2.0 Ohm');
  const report = verifyExtractedDeviceFacts(args);
  assert.equal(report.compiledProfile?.mosfetModel?.vgsTestV, 10);
  assert.equal(report.compiledProfile?.mosfetModel?.rdsOnMaxOhm, 2);
  assert.equal(report.verifiedFacts.find(f => f.factKey === 'mosfet_rds_on_max')?.conditions, 'VGS = 10 V');
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-pdf-variant-'));
  const path = join(dir, 'manual.pdf'), cacheDir = join(dir, 'cache');
  const snapshot: ProjectSnapshot = {
    projectName: 'pdf-variant', capturedAt: '2026-12-26T00:00:00Z', netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [], pcbDrcState: 'clean', pcbDrcItems: [],
    components: [{ uniqueId: 'u1', designator: 'U1', displayName: 'Example MCU', partNumber: target.fullMpn,
      manufacturer: target.manufacturer, footprint: target.packageName, pins: [
        { number: '1', name: 'VDD', net: '5V' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'GPIO1', net: 'SIG' },
      ] }], nets: [],
  };
  const scan = () => runAdaptiveAudit(snapshot, { scanMode: 'dynamic', dynamicCacheDir: cacheDir,
    localDatasheets: { [target.fullMpn]: path }, sourceOptions: { offlineOnly: true } });
  return { path, cacheDir, scan, snapshot };
}

test('a replacement local PDF bypasses the old profile in both cache lookup and final audit', async () => {
  const { path, cacheDir, scan } = fixture();
  writeFileSync(path, pdf(title, range));
  const first = await scan();
  assert.equal(first.externalQueryCount, 0);
  assert.equal(first.cacheHitCount, 0);
  assert.equal(first.resolutions[0].compiledProfileId, 'DYN-ZX4321-BGA');
  assert.equal(listDynamicKnowledgeEntries(cacheDir)[0].verifiedFacts[0].page, 2);
  assert.equal((await scan()).cacheHitCount, 1);
  const next = pdf(title, 'Operating voltage 1.8 to 3.3 V');
  writeFileSync(path, next);
  const changed = await scan();
  assert.equal(changed.cacheHitCount, 0);
  assert.equal(changed.resolutions[0].documentSha256, hash(next));
  assert.ok(changed.findings.some(f => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.designators.includes('U1')));
  assert.equal(getVerifiedDynamicProfiles({ cacheDir })[0].voltageConstraints?.operatingRange?.max, 3.3);
  assert.equal(lookupDynamicKnowledgeEntry({ ...target, packageName: 'QFN', cacheDir }).hit, false);
  assert.equal(lookupDynamicKnowledgeEntry({ ...target, manufacturer: 'OtherVendor', cacheDir }).hit, false);
});

test('old extractor versions expire without removing the disk cache, even with identical bytes', async () => {
  const { path, cacheDir, scan } = fixture();
  const bytes = pdf(title, range);
  writeFileSync(path, bytes);
  upsertDynamicKnowledgeEntry({ ...target, documentSha256: hash(bytes), extractorVersion: 'phase3-open-extractor-v1',
    trustTier: 'pending_verification', source: 'user_local_pdf', conflicts: [], verifiedFacts: [], pendingFacts: [] }, { cacheDir });
  assert.equal(lookupDynamicKnowledgeEntry({ ...target, cacheDir }).hit, false);
  assert.ok(existsSync(getDynamicKnowledgeCachePath(cacheDir)));
  const result = await scan();
  assert.equal(result.cacheHitCount, 0);
  assert.deepEqual(result.resolutions[0].verification?.verifiedFactKeys, ['operating_voltage_range']);
});

test('a replacement scan or missing local manual cannot inject old constraints into the audit', async () => {
  const { path, snapshot, cacheDir, scan } = fixture();
  writeFileSync(path, pdf(title, 'Operating voltage 1.8 to 3.3 V'));
  const overvoltage = (result: Awaited<ReturnType<typeof scan>>) => result.findings.some(f => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE');
  const quick = () => runAdaptiveAudit(snapshot, { scanMode: 'quick', dynamicCacheDir: cacheDir });
  assert.equal(overvoltage(await scan()), true);
  assert.equal(overvoltage(await quick()), true);
  const missing = await runAdaptiveAudit(snapshot, { scanMode: 'dynamic', dynamicCacheDir: cacheDir,
    localDatasheets: { '*': path + '.missing' }, sourceOptions: { offlineOnly: true } });
  assert.equal(missing.cacheHitCount, 0);
  assert.equal(overvoltage(missing), false);
  writeFileSync(path, pdf(title + '\n' + range, null));
  const changed = await scan();
  assert.equal(changed.cacheHitCount, 0);
  assert.equal(overvoltage(changed), false);
  assert.match(changed.warnings.join(' '), /DOCUMENT_EMPTY_OR_SCANNED_PDF/);
  assert.equal(overvoltage(await quick()), false);
  assert.ok(existsSync(getDynamicKnowledgeCachePath(cacheDir)));
});

test('a local PDF hash mismatch cannot reuse a previously verified cache entry', async () => {
  const { path, snapshot, cacheDir, scan } = fixture();
  const bytes = pdf(title, range);
  writeFileSync(path, bytes);
  assert.ok((await scan()).resolutions[0].compiledProfileId);
  const wrong = await runAdaptiveAudit(snapshot, { scanMode: 'dynamic', dynamicCacheDir: cacheDir,
    localDatasheets: { '*': path }, sourceOptions: { offlineOnly: true },
    adapters: { localPdf: { id: 'user_local_pdf', priority: 10, requiresNetwork: false, async lookup() {
      return { source: 'user_local_pdf', status: 'ok', candidates: [], warnings: [], latencyMs: 0, document: {
        source: 'user_local_pdf', mimeType: 'application/pdf', sha256: hash(bytes), buffer: pdf(title, ground),
        fetchedAt: '2026-12-26T00:00:00Z', cached: false,
      } };
    } } } });
  assert.equal(wrong.cacheHitCount, 0);
  assert.equal(wrong.resolutions[0].compiledProfileId, undefined);
  assert.match(wrong.warnings.join(' '), /DOCUMENT_SHA256_MISMATCH/);
});

test('indexed BGA candidate reasons survive the dynamic scan and a cache hit', async () => {
  const { path, cacheDir, scan } = fixture();
  writeFileSync(path, pdf(shared, 'QFN only: ' + ground + '\nThese inputs are not 5 V tolerant.'));
  for (const hits of [0, 1]) {
    const result = await scan();
    assert.equal(result.cacheHitCount, hits);
    assert.equal(result.resolutions[0].compiledProfileId, undefined);
    const verification = result.resolutions[0].verification!;
    assert.deepEqual(verification.verifiedFactKeys, []);
    assert.equal(verification.pendingFactCount, 2);
    assert.match(verification.pendingReasons!.join(' '), /PACKAGE/);
    assert.match(verification.pendingReasons!.join(' '), /NEGATION/);
    assert.equal(listDynamicKnowledgeEntries(cacheDir)[0].trustTier, 'pending_verification');
    assert.equal(getVerifiedDynamicProfiles({ cacheDir }).length, 0);
  }
});

for (const [name, bytes, message] of [
  ['image-only', pdf(null, null), /无文本|没有.*文本|文本为空/],
  ['cover and scanned body', pdf(title + '\n' + range, null, null), /混合|封面|内页/],
  ['cover and page numbers', pdf(title + '\n' + range, 'Page 2 of 3', '3'), /混合|封面|内页/],
] as const) {
  test('offline scan reports actionable document warnings without caching ' + name, async () => {
    const { path, cacheDir, scan } = fixture();
    writeFileSync(path, bytes);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await scan();
      assert.equal(result.cacheHitCount, 0);
      assert.equal(result.externalQueryCount, 0);
      assert.equal(result.resolutions[0].compiledProfileId, undefined);
      for (const warnings of [result.warnings, result.resolutions[0].warnings]) {
        assert.match(warnings.join(' '), /DOCUMENT_EMPTY_OR_SCANNED_PDF/);
        assert.match(warnings.join(' '), message);
        assert.match(warnings.join(' '), /提供.*文本层/);
      }
    }
    assert.deepEqual(getVerifiedDynamicProfiles({ cacheDir }), []);
  });
}
