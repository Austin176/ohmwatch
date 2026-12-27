// SPDX-License-Identifier: AGPL-3.0-only
import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} outdir
 * @param {import('esbuild').Plugin[]} [plugins]
 */
export async function buildSimulationWorker(outdir, plugins = []) {
  await build({
    plugins,
    entryPoints: [fileURLToPath(new URL('./simulationWorker.ts', import.meta.url))],
    outfile: join(outdir, 'simulationWorker.mjs'),
    platform: 'node', target: 'node22', format: 'esm', bundle: true,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  await copyFile(new URL('../public/ngspice-licenses.txt', import.meta.url),
    join(outdir, 'ngspice-licenses.txt'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildSimulationWorker(fileURLToPath(new URL('../../dist/', import.meta.url)));
}
