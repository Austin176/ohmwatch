// SPDX-License-Identifier: AGPL-3.0-only
import { mutationMarkdown, runMutationSelfTest } from '../src/benchmark/mutationSelfTest.ts';

const report = runMutationSelfTest();
console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : mutationMarkdown(report));
if (!report.ok) process.exitCode = 1;
