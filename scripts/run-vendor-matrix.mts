// SPDX-License-Identifier: AGPL-3.0-only
import { parseArgs } from 'node:util';
import { runVendorMatrix } from '../src/benchmark/vendorMatrixRunner.ts';

const { values } = parseArgs({ options: {
  mock: { type: 'boolean' }, live: { type: 'boolean' }, 'allow-paid': { type: 'boolean' }, json: { type: 'boolean' },
} });
if (values.mock && values.live) throw new Error('Choose one mode');
const report = await runVendorMatrix({ live: values.live, allowPaid: values['allow-paid'] });
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(report.mode, 'liveVerified', report.liveVerified);
  console.table(report.rows);
}
if (report.passed !== report.rows.length) process.exitCode = 1;
