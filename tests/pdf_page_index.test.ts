// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTrustedPdfIndexes } from '../src/mcp/server.ts';
import { createHash } from 'node:crypto';
import { buildPdfPageIndex, extractStructuredFactsFromText, extractTextFromPdfBuffer } from '../src/datasheet/datasheetExtractor.ts';
import { verifyExtractedDeviceFacts, verifyPdfCitation } from '../src/datasheet/factVerifier.ts';
import { resolveOpenDeviceIdentity } from '../src/datasheet/deviceIdentity.ts';

const quote = 'Operating voltage 2.5 to 5.5 V';
function samplePdf() {
  const pages = ['Richtek RT9013-33GB SOT-23-5 Electrical characteristics and device information for the regulator.', '', quote];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((text, i) => {
    const stream = `BT /F1 10 Tf 20 700 Td (${text}) Tj ET\n`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  });
  let pdf = '%PDF-1.4\n';
  let xref = 'xref\n0 10\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  return Buffer.from(pdf + xref + `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

const pdf = samplePdf();
const documentSha256 = createHash('sha256').update(pdf).digest('hex');
const index = await buildPdfPageIndex(pdf);
const citation = { documentSha256, page: 3, sourceQuote: quote };

test('PDF search preserves a blank page, SHA and exact source spelling', async () => {
  assert.deepEqual(index.search('VOLTAGE operating'), [citation]);
  assert.deepEqual(index.search('voltage information'), []);
  assert.deepEqual(index.search(''), []);
  assert.equal(verifyPdfCitation(index, citation), 'PASS');
  assert.ok((await extractTextFromPdfBuffer(pdf, documentSha256)).includes(quote));
  assert.equal(await extractTextFromPdfBuffer(Buffer.from('different'), documentSha256), '');
});

test('PDF evidence is UNKNOWN for missing, altered, wrong-page or cross-document citations', () => {
  assert.equal(verifyPdfCitation(index), 'UNKNOWN');
  assert.equal(verifyPdfCitation(index, {}), 'UNKNOWN');
  for (const bad of [{ page: 1 }, { page: 0 }, { page: 3.1 }, { page: 4 }, { page: undefined },
    { documentSha256: 'a'.repeat(64) }, { sourceQuote: '' }, { sourceQuote: quote.toLowerCase() },
    { sourceQuote: quote.replace(' ', '  ') }]) {
    assert.equal(verifyPdfCitation(index, { ...citation, ...bad }), 'UNKNOWN');
  }
  assert.equal(verifyPdfCitation(undefined, citation), 'UNKNOWN');
});

test('indexed facts cannot fall back to whole-document verification on missing or wrong pages', () => {
  const identity = resolveOpenDeviceIdentity({
    inputs: [{ source: 'manufacturer_mpn', manufacturer: 'Richtek', fullMpn: 'RT9013-33GB', packageName: 'SOT-23-5' }],
  });
  const extraction = extractStructuredFactsFromText({ text: index.pages.join('\n'), documentSha256,
    source: 'user_local_pdf', targetMpn: 'RT9013-33GB' });
  assert.equal(extraction.facts.length, 1);
  for (const page of [undefined, 1, 3]) {
    extraction.facts[0].page = page;
    const report = verifyExtractedDeviceFacts({ identity, extraction, pdfIndex: index });
    assert.equal(report.verifiedFacts.length, page === 3 ? 1 : 0);
    if (page !== 3) {
      assert.equal(report.pendingFacts[0].citationStatus, 'UNKNOWN');
      assert.equal(report.compiledProfile, undefined);
    }
  }
});

test('host manifest pins PDF bytes and excludes traversal, absolute paths, links and mismatched hashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-index-'));
  const root = join(dir, 'root');
  mkdirSync(root);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'manual.pdf'), pdf);
  writeFileSync(join(dir, 'outside.pdf'), pdf);
  linkSync(join(dir, 'outside.pdf'), join(root, 'hard.pdf'));
  symlinkSync(join(root, 'docs'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const entry = { pdfIndexId: 'manual', path: 'docs/manual.pdf', sha256: documentSha256 };
  writeFileSync(join(root, 'manifest.json'), JSON.stringify([
    entry, { ...entry, pdfIndexId: 'wrong', sha256: '0'.repeat(64) },
    { ...entry, pdfIndexId: 'outside', path: '../outside.pdf' },
    { ...entry, pdfIndexId: 'absolute', path: join(root, 'docs', 'manual.pdf') },
    { ...entry, pdfIndexId: 'link', path: 'alias/manual.pdf' },
    { ...entry, pdfIndexId: 'hardlink', path: 'hard.pdf' },
  ]));
  const indexes = await loadTrustedPdfIndexes(root);
  assert.deepEqual([...indexes.keys()], ['manual']);
  assert.equal(indexes.get('manual')?.pages[2].trim(), quote);
});

test('host PDF root accepts Windows case variants but rejects linked ancestors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-case-'));
  const root = join(dir, 'Parent', 'Manuals');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'Manual.pdf'), pdf);
  const windows = process.platform === 'win32';
  writeFileSync(join(root, 'manifest.json'), JSON.stringify([
    { pdfIndexId: 'manual', path: windows ? 'manual.pdf' : 'Manual.pdf', sha256: documentSha256 },
  ]));
  const supplied = windows ? join(dir, 'pARENT', 'manuals').replace(/^[A-Z]:/, drive => drive.toLowerCase()) : root;
  assert.deepEqual([...(await loadTrustedPdfIndexes(supplied)).keys()], ['manual']);
  symlinkSync(join(dir, 'Parent'), join(dir, 'alias'), windows ? 'junction' : 'dir');
  assert.equal((await loadTrustedPdfIndexes(join(dir, 'alias', 'Manuals'))).size, 0);
});
