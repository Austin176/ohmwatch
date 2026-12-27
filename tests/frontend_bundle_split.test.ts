// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { requestHtmlReport } from '../ui/src/lib/reportRequest.ts';
import { buildInteractiveHtmlReport } from '../ui/src/lib/workbenchStorage.ts';
import type { ScanRecord } from '../ui/src/types/workbench.ts';

const legacy: ScanRecord = {
  scanId: 'history', projectId: 'demo', projectPath: 'demo.epro2',
  sourceHash: 'ab12', createdAt: '2026-12-24T00:00:00Z', findings: [],
};

test('HTML export uses the server filename and never loads the fallback on success or HTTP errors', async (t) => {
  let status = 200;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ html: '<p>server</p>', filename: ' server.html ' }, { status }));
  let loads = 0;
  const request = () => requestHtmlReport('/api/report', {}, legacy, 'auto', async () => {
    loads++;
    throw new Error('unexpected import');
  });
  assert.deepEqual(await request(), { text: '<p>server</p>', filename: 'server.html' });
  for (status of [400, 404, 500, 503]) await assert.rejects(request(), new RegExp('HTTP ' + status));
  assert.equal(loads, 0);
});

test('network TypeError loads the synchronous-equivalent HTML renderer for history, preflight and missing evidence', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
  const scans: ScanRecord[] = [
    legacy,
    { ...legacy, simulationPreflight: { scope: 'DC', status: 'UNKNOWN', reason: 'no pads', boards: [] } },
    { ...legacy, reviewStatus: { state: 'INCOMPLETE', collectionIssues: [], evidenceGaps: ['Missing PCB'], findingsCount: 0, waivedCount: 0 } },
  ];
  for (const scan of scans) {
    const report = await requestHtmlReport('/api/report', {}, scan, 'auto');
    const expected = buildInteractiveHtmlReport(scan, 'auto');
    assert.ok(expected.length > 1000);
    assert.equal(report.text, expected);
    assert.equal(report.filename, '');
  }
});

test('offline HTML module load failure is actionable in both languages and retains the cause', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
  const cause = new Error('chunk missing');
  await assert.rejects(requestHtmlReport('/api/report', {}, legacy, 'auto', async () => { throw cause; }),
    (error: Error) => error.cause === cause && /无法加载.*Failed to load/.test(error.message));
});
