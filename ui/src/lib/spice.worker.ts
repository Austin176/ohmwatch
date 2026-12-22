// SPDX-License-Identifier: AGPL-3.0-only
import { summarizeTransient } from './transientPlot.ts';
import { simulate } from './spiceEngine.ts';

self.onmessage = async ({ data }) => {
  try {
    if (typeof data === 'string') self.postMessage({ plot: await simulate(data) });
    else self.postMessage(summarizeTransient(await simulate(data.input, true), data));
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
