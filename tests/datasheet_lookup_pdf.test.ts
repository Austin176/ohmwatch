// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

import { extractPdfUrlFromHtml, getUserPdfPath, parseVoltageRangeFromPdfText } from '../ui/server/datasheetCompiler.ts';
import { classifyComponentDatasheetCoverage } from '../src/datasheet/coveragePolicy.ts';

test('extractPdfUrlFromHtml extracts embedded LCSC PDF URL and strips fragment/entities', () => {
  const html = `
    <!doctype html>
    <html>
      <body>
        <iframe src="https://atta.szlcsc.com/upload/public/pdf/source/20260402/1D7D06A89B11714CFCC5DE4C8F902BE4.pdf#page=1&amp;view=fitH"></iframe>
      </body>
    </html>
  `;
  const pdf = extractPdfUrlFromHtml(html, 'https://item.szlcsc.com/datasheet/SY8089AAC/5860741.html');
  assert.equal(
    pdf,
    'https://atta.szlcsc.com/upload/public/pdf/source/20260402/1D7D06A89B11714CFCC5DE4C8F902BE4.pdf',
  );
});

test('extractPdfUrlFromHtml resolves relative PDF href against baseUrl and rejects non-http protocols', () => {
  const relHtml = `<a href="/files/chip-ds.pdf?v=2#p1">Download</a>`;
  assert.equal(
    extractPdfUrlFromHtml(relHtml, 'https://example.com/parts/123.html'),
    'https://example.com/files/chip-ds.pdf?v=2',
  );

  const badHtml = `<a href="javascript:alert(1)//foo.pdf">bad</a>`;
  assert.equal(extractPdfUrlFromHtml(badHtml, 'https://example.com/parts/123.html'), null);
});

test('getUserPdfPath rejects invalid sha256 strings safely', () => {
  assert.equal(getUserPdfPath('not-a-sha256'), null);
  assert.equal(getUserPdfPath('../../etc/passwd'), null);
});

test('classifyComponentDatasheetCoverage treats pin headers, JST connectors, and TVS diodes as OPTIONAL (not uncovered ICs)', () => {
  const headerPolicy = classifyComponentDatasheetCoverage({
    comp: {
      uniqueId: 'j1',
      designator: 'J1',
      partNumber: 'PZ254V-11-01P',
      displayName: 'PZ254V-11-01P',
      footprint: 'HDR-M-2.54_1x11',
      pins: Array.from({ length: 11 }, (_, i) => ({ number: String(i + 1), name: String(i + 1), net: `N${i + 1}` })),
    },
  });
  assert.equal(headerPolicy.blocking, false);
  assert.equal(headerPolicy.requirement, 'OPTIONAL');

  const jstPolicy = classifyComponentDatasheetCoverage({
    comp: {
      uniqueId: 'j2',
      designator: 'J2',
      partNumber: 'S2B-PH-SM4-TB(LF)(SN)',
      displayName: 'S2B-PH-SM4-TB(LF)(SN)',
      footprint: 'CONN-SMD_2P-P2.00',
      pins: [
        { number: '1', name: '1', net: 'VIN' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  });
  assert.equal(jstPolicy.blocking, false);
  assert.equal(jstPolicy.requirement, 'OPTIONAL');

  const tvsPolicy = classifyComponentDatasheetCoverage({
    comp: {
      uniqueId: 'd1',
      designator: 'D1',
      partNumber: 'SMAJ5.0A',
      displayName: 'SMAJ5.0A',
      footprint: 'SMA_DO-214AC',
      pins: [
        { number: '1', name: 'K', net: 'VBUS' },
        { number: '2', name: 'A', net: 'GND' },
      ],
    },
  });
  assert.equal(tvsPolicy.blocking, false);
  assert.equal(tvsPolicy.requirement, 'OPTIONAL');
});

test('parseVoltageRangeFromPdfText extracts operating voltage range from datasheet text', () => {
  const res = parseVoltageRangeFromPdfText(
    'Recommended Operating Conditions: Supply Voltage Range 2.7 V to 5.5 V, TA = -40C to 85C.',
  );
  assert.ok(res);
  assert.equal(res.min, 2.7);
  assert.equal(res.max, 5.5);
});

test('parseVoltageRangeFromPdfText handles table and equation voltage formats', () => {
  const eq = parseVoltageRangeFromPdfText('Electrical Characteristics: VIN = 4.5V to 18V, IOUT = 3A.');
  assert.ok(eq);
  assert.equal(eq.min, 4.5);
  assert.equal(eq.max, 18);

  const tbl = parseVoltageRangeFromPdfText('Supply Voltage | VCC | 2.7 - 5.5 | V');
  assert.ok(tbl);
  assert.equal(tbl.min, 2.7);
  assert.equal(tbl.max, 5.5);
});
