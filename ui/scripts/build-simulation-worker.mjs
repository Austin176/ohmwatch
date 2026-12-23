// SPDX-License-Identifier: AGPL-3.0-only
import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

await build({
  entryPoints: [fileURLToPath(new URL('./simulationWorker.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('../../dist/simulationWorker.mjs', import.meta.url)),
  platform: 'node', target: 'node22', format: 'esm', bundle: true,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await copyFile(new URL('../public/ngspice-licenses.txt', import.meta.url),
  new URL('../../dist/ngspice-licenses.txt', import.meta.url));
