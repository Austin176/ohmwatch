// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const read = f => readFileSync(resolve(root, f), 'utf8');
const json = f => JSON.parse(read(f));
const pkg = json('package.json');
const version = pkg.version;
const ref = process.env.GITHUB_REF;
const tags = ref?.startsWith('refs/tags/v') ? [ref.slice('refs/tags/'.length)] : [];
for (const [i, arg] of process.argv.entries()) {
  if (arg === '--tag') tags.push(process.argv[i + 1] ?? '');
  if (arg.startsWith('--tag=')) tags.push(arg.slice(6));
}
for (const tag of tags) {
  if (tag !== 'v' + version) throw new Error('Expected release tag v' + version + ', got ' + tag);
}
const checks = [
  ['core lock', json('package-lock.json').version],
  ['core lock root', json('package-lock.json').packages[''].version],
  ['UI package', json('ui/package.json').version],
  ['UI lock', json('ui/package-lock.json').version],
  ['UI lock root', json('ui/package-lock.json').packages[''].version],
  ['Tauri config', json('ui/src-tauri/tauri.conf.json').version],
  ['Cargo package', read('ui/src-tauri/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1]],
  ['Cargo lock', read('ui/src-tauri/Cargo.lock').match(/name = "ohmwatch-desktop"\r?\nversion = "([^"]+)"/)?.[1]],
  ['CLI', read('src/index.ts').match(/TOOL_VERSION = '([^']+)'/)?.[1]],
  ['API', read('ui/server/index.ts').match(/const APP_VERSION = '([^']+)'/)?.[1]],
  ['UI workbenchCore', read('ui/src/lib/workbenchCore.ts').match(/WORKBENCH_APP_VERSION = '([^']+)'/)?.[1]],
  ['Learned knowledge', read('src/policy/learnedKnowledge.ts').match(/ohmwatchVersion:\s*'([^']+)'/)?.[1]],
];
for (const [label, value] of checks) if (value !== version) throw new Error(`${label}: expected ${version}, got ${value}`);
if (!read('ui/src/App.tsx').includes('useState<string>(WORKBENCH_APP_VERSION)')) {
  throw new Error('UI App.tsx must initialize appVersion from WORKBENCH_APP_VERSION');
}
if (json('package-lock.json').packages[''].license !== pkg.license) throw new Error('Root license metadata mismatch');
console.log(`Release metadata verified: ${version} (${pkg.license})`);
if (process.argv.includes('--versions-only')) process.exit(0);
const [major,minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) throw new Error('Node >=22.18 is required');
const isWin = process.platform === 'win32';
const cmd = isWin ? 'cmd.exe' : 'npm';
for (const args of [['ci'], ['ci','--prefix','ui'], ['run','typecheck'], ['run','typecheck','--prefix','ui'], ['run','build','--prefix','ui'], ['test'], ['run','build:server','--prefix','ui']]) {
  console.log(`\n> npm ${args.join(' ')}`);
  const spawnArgs = isWin ? ['/d', '/s', '/c', 'npm.cmd', ...args] : args;
  const result = spawnSync(cmd, spawnArgs, { cwd: root, stdio: 'inherit', shell: false });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('Automated release checks passed. Real EDA, model API, desktop install and independent board validation still required.');
