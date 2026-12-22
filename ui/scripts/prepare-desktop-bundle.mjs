import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(UI_ROOT, '..');
const RESOURCES_ROOT = join(UI_ROOT, 'src-tauri', 'resources');
const SERVER_OUT_DIR = join(RESOURCES_ROOT, 'server');
const RUNTIME_OUT_DIR = join(RESOURCES_ROOT, 'runtime');
const EXAMPLES_OUT_DIR = join(RESOURCES_ROOT, 'examples');

console.log('[OhmWatch Bundle] Preparing standalone desktop resources...');

mkdirSync(SERVER_OUT_DIR, { recursive: true });
mkdirSync(RUNTIME_OUT_DIR, { recursive: true });

// 1. Bundle ui/server/index.ts + core engine into a single standalone ESM file
const serverOutFile = join(SERVER_OUT_DIR, 'ohmwatch-server.mjs');
await build({
  entryPoints: { 'ohmwatch-server': join(UI_ROOT, 'server', 'index.ts'), tiWorker: join(UI_ROOT,'server','tiWorker.ts') },
  outdir: SERVER_OUT_DIR,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  minify: false,
  treeShaking: true,
  banner: {
    js: [
      'import { createRequire as __ohmCreateRequire } from "node:module";',
      'const require = __ohmCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
});
console.log(`[OhmWatch Bundle] Server bundled -> ${serverOutFile}`);

// The Python solver runs out of process relative to the bundled server.
for (const file of ['solve.py', 'requirements.txt']) {
  copyFileSync(join(REPO_ROOT, 'src', 'analyzer', 'pdn', file), join(SERVER_OUT_DIR, file));
}

// 2. Copy portable Node runtime executable (zero Node dependency for end users)
const runtimeBinName = process.platform === 'win32' ? 'node.exe' : 'node';
const runtimeDest = join(RUNTIME_OUT_DIR, runtimeBinName);
copyFileSync(process.execPath, runtimeDest);
const sizeMb = (statSync(runtimeDest).size / (1024 * 1024)).toFixed(1);
console.log(`[OhmWatch Bundle] Embedded Node runtime (${process.version}, ${sizeMb} MB) -> ${runtimeDest}`);

// 3. Copy built-in demo example boards so first-time users can try real scans immediately
if (existsSync(EXAMPLES_OUT_DIR)) {
  rmSync(EXAMPLES_OUT_DIR, { recursive: true, force: true });
}
const demoCases = ['case1-555-charger', 'case2-mcu-board', 'case3-buck-power'];
for (const name of demoCases) {
  const srcDir = join(REPO_ROOT, 'examples', name);
  if (existsSync(srcDir)) {
    cpSync(srcDir, join(EXAMPLES_OUT_DIR, name), {
      recursive: true,
      filter: (src) => !src.includes('.ohmwatch') && !src.includes('node_modules'),
    });
  }
}
console.log(`[OhmWatch Bundle] Copied demo examples -> ${EXAMPLES_OUT_DIR}`);

// 3b. Copy full-flow tutorial showcase (STM32F103 MiniDev Rev1 buggy -> Rev2 0-finding reference)
const SHOWCASE_SRC_DIR = join(REPO_ROOT, 'showcase', 'stm32f103-minidev');
const SHOWCASE_OUT_DIR = join(RESOURCES_ROOT, 'showcase', 'stm32f103-minidev');
if (existsSync(SHOWCASE_OUT_DIR)) {
  rmSync(SHOWCASE_OUT_DIR, { recursive: true, force: true });
}
if (existsSync(SHOWCASE_SRC_DIR)) {
  mkdirSync(SHOWCASE_OUT_DIR, { recursive: true });
  for (const sub of ['rev1', 'rev2', 'gerber']) {
    const src = join(SHOWCASE_SRC_DIR, sub);
    if (existsSync(src)) {
      cpSync(src, join(SHOWCASE_OUT_DIR, sub), {
        recursive: true,
        filter: (p) => !p.includes('.ohmwatch') && !p.includes('node_modules'),
      });
    }
  }
  const walkthrough = join(SHOWCASE_SRC_DIR, 'DESIGN_AND_AUDIT_WALKTHROUGH.md');
  if (existsSync(walkthrough)) {
    copyFileSync(walkthrough, join(SHOWCASE_OUT_DIR, 'DESIGN_AND_AUDIT_WALKTHROUGH.md'));
  }
  console.log(`[OhmWatch Bundle] Copied tutorial showcase -> ${SHOWCASE_OUT_DIR}`);
}

// 4. Copy embedded Apache-2.0 EasyEDA Pro official offline viewer HTML
const viewerSrc = join(UI_ROOT, 'viewer', 'easyeda-viewer.html');
const viewerOutDir = join(RESOURCES_ROOT, 'viewer');
if (existsSync(viewerSrc)) {
  mkdirSync(viewerOutDir, { recursive: true });
  copyFileSync(viewerSrc, join(viewerOutDir, 'easyeda-viewer.html'));
  console.log(`[OhmWatch Bundle] Copied official EasyEDA viewer -> ${join(viewerOutDir, 'easyeda-viewer.html')}`);
}
