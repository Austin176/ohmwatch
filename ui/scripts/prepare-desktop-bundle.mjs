import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildSimulationWorker } from './build-simulation-worker.mjs';
import { copyTutorial } from './copyTutorial.ts';

const UI_ROOT = fileURLToPath(new URL('../', import.meta.url));
const sample = 'showcase/stm32f103-minidev';
const walkthrough = 'DESIGN_AND_AUDIT_WALKTHROUGH.md';
const requiredTutorial = [
  walkthrough,
  ...[1, 2].flatMap(n => [
    `rev${n}/STM32F103_MiniDev_Rev${n}.eprj3`,
    `rev${n}/pcb/pcb1.epcb2`,
    `rev${n}/sch/Schematic1/p1.esch2`,
    `rev${n}/sch/Schematic1/schematic1.ecfg`,
    `gerber/STM32F103_MiniDev_Rev${n}_Gerber.zip`,
  ]),
  ...['01_rev1_schematic', '01b_rev1_schematic_canvas', '02_rev1_pcb_placement', '03_rev1_pcb_2d',
    '03a_rev1_pcb_layout', '04_rev1_pcb_3d', '05_rev2_schematic', '05b_rev2_schematic_canvas',
    '06_rev2_pcb_2d', '06a_rev2_pcb_placement', '06b_rev2_pcb_layout', '07_rev2_pcb_3d']
    .map(name => `images/${name}.png`),
];

/** @param {string} path */
function requireFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`Missing or empty desktop resource: ${path}`);
  return stat.size;
}

export async function prepareDesktopBundle({
  desktopDir = join(UI_ROOT, 'src-tauri'),
  viewer = join(UI_ROOT, 'viewer/easyeda-viewer.html'),
  tutorial = join(UI_ROOT, '..', sample),
  runtime = process.execPath,
  target = process.env.TAURI_ENV_TARGET_TRIPLE,
} = {}) {
  const root = resolve(desktopDir, 'resources');
  rmSync(root, { recursive: true, force: true });
  const server = join(root, 'server');
  mkdirSync(server, { recursive: true });

  // Only the running Node binary is supported. Never silently ship a host runtime for a cross build.
  const { platform, arch, version } = process;
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : '';
  const os = platform === 'win32' ? 'pc-windows' : platform === 'darwin' ? 'apple-darwin' :
    platform === 'linux' ? 'unknown-linux' : '';
  if (!cpu || !os || (target && !(`${target}-`).startsWith(`${cpu}-${os}-`))) {
    throw new Error(`Incompatible desktop target ${target} for Node ${platform}/${arch}`);
  }
  requireFile(runtime);
  if (runtime !== process.execPath) throw new Error('Expected Node runtime from process.execPath');
  requireFile(viewer);
  for (const file of requiredTutorial) requireFile(join(tutorial, file));

  // Only desktop entries share the factory. Standalone worker builds stay self-contained.
  /** @type {import('esbuild').Plugin[]} */
  const plugins = [{
    name: 'desktop-ngspice',
    setup(builder) {
      builder.onResolve({ filter: /^@o\.z\/ngspice-wasm$/ }, () => ({
        path: './ngspice.mjs', external: true,
      }));
    },
  }];
  /** @type {import('esbuild').BuildOptions} */
  const options = {
    plugins,
    outdir: server,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    define: { 'process.env.OHMWATCH_UPDATE_SIGNER_SHA256': JSON.stringify(process.env.OHMWATCH_UPDATE_SIGNER_SHA256 ?? '') },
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
  };
  await build({
    ...options,
    splitting: true,
    entryPoints: {
      'ohmwatch-server': join(UI_ROOT, 'server', 'index.ts'),
      'ohmwatch-mcp': join(UI_ROOT, 'server', 'mcpEntry.mjs'),
    },
  });
  await build({
    ...options,
    entryPoints: {
      tiWorker: join(UI_ROOT, 'server', 'tiWorker.ts'),
      ngspice: fileURLToPath(import.meta.resolve('@o.z/ngspice-wasm')),
    },
  });
  await buildSimulationWorker(server, plugins);
  for (const file of ['solve.py', 'requirements.txt']) {
    copyFileSync(join(UI_ROOT, '../src/analyzer/pdn', file), join(server, file));
  }

  const binary = platform === 'win32' ? 'runtime/node.exe' : 'runtime/node';
  mkdirSync(join(root, 'runtime'));
  copyFileSync(runtime, join(root, binary));
  mkdirSync(join(root, 'viewer'));
  copyFileSync(viewer, join(root, 'viewer/easyeda-viewer.html'));
  copyTutorial(tutorial, join(root, sample));
  copyFileSync(join(tutorial, walkthrough), join(root, sample, walkthrough));

  const required = [
    binary, 'viewer/easyeda-viewer.html', 'server/ohmwatch-server.mjs', 'server/ohmwatch-mcp.mjs', 'server/tiWorker.mjs',
    'server/simulationWorker.mjs', 'server/ngspice.mjs', 'server/ngspice-licenses.txt',
    'server/solve.py', 'server/requirements.txt',
    ...requiredTutorial.map(file => `${sample}/${file}`),
  ];
  for (const file of required) requireFile(join(root, file));
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(path => !lstatSync(join(root, path)).isDirectory())
    .map(path => path.replaceAll('\\', '/')).sort().map(path => ({
      path, bytes: requireFile(join(root, path)),
      sha256: createHash('sha256').update(readFileSync(join(root, path))).digest('hex'),
    }));
  const manifest = { platform, arch, node: { version, arch, source: runtime }, files };
  writeFileSync(join(root, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareDesktopBundle();
}
