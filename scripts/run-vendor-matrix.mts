// SPDX-License-Identifier: AGPL-3.0-only
import { parseArgs } from 'node:util';
import { runConfiguredMatrix } from '../src/benchmark/flagshipMatrix.ts';
import { runVendorMatrix } from '../src/benchmark/vendorMatrixRunner.ts';

const { values } = parseArgs({ options: {
  'single-probe': { type: 'boolean' }, configured: { type: 'boolean' }, minidev: { type: 'boolean' }, 'allow-external-upload': { type: 'boolean' },
  mock: { type: 'boolean' }, live: { type: 'boolean' }, 'allow-paid': { type: 'boolean' }, json: { type: 'boolean' },
} });
if (values.mock && values.live) throw new Error('Choose one mode');
if (values['single-probe'] && !values.configured) throw new Error('Single probe requires configured mode');
if (values.configured) {
  try {
    const report = await runConfiguredMatrix({ live: values.live, allowPaid: values['allow-paid'],
      singleProbe: values['single-probe'], minidev: values.minidev, allowExternalUpload: values['allow-external-upload'] });
    console.log(JSON.stringify(report, null, 2));
    if (!report.liveVerified || (values.minidev && (!('boardReview' in report) || report.boardReview?.status !== 'PASS' || !('boardLiveVerified' in report && report.boardLiveVerified)))) process.exitCode = 1;
  } catch {
    console.error('Invalid configured matrix. Check provider, model, endpoint, --live --allow-paid and upload consent.');
    process.exitCode = 1;
  }
} else {
  if (values.minidev || values['allow-external-upload']) throw new Error('Board review requires --configured.');
  const report = await runVendorMatrix({ live: values.live, allowPaid: values['allow-paid'] });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.mode, 'liveVerified', report.liveVerified);
    console.table(report.rows);
  }
  if (report.passed !== report.rows.length) process.exitCode = 1;
}
