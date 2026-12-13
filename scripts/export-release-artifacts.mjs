// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function getGitHead() {
  try {
    return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function main() {
  const cleanBuild = process.argv.includes('--clean-build');
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!version) throw new Error('Missing version in package.json');

  const releaseRoot = process.env.OHMWATCH_RELEASE_DIR
    ? resolve(process.env.OHMWATCH_RELEASE_DIR)
    : resolve(REPO_ROOT, '..', 'ohmwatch-release-artifacts');

  const versionDir = join(releaseRoot, `v${version}`);
  const winDir = join(versionDir, 'windows-x64');
  mkdirSync(winDir, { recursive: true });

  const tauriTarget = join(REPO_ROOT, 'ui', 'src-tauri', 'target', 'release');
  const tauriResources = join(REPO_ROOT, 'ui', 'src-tauri', 'resources');
  const nsisSrc = join(tauriTarget, 'bundle', 'nsis', `OhmWatch_${version}_x64-setup.exe`);
  const msiSrc = join(tauriTarget, 'bundle', 'msi', `OhmWatch_${version}_x64_en-US.msi`);
  const desktopExeSrc = join(tauriTarget, 'ohmwatch-desktop.exe');

  if (!existsSync(nsisSrc) || !existsSync(msiSrc) || !existsSync(desktopExeSrc)) {
    throw new Error(
      `Missing Tauri build outputs. Run "npm run desktop:build --prefix ui" first.\nExpected:\n- ${nsisSrc}\n- ${msiSrc}\n- ${desktopExeSrc}`,
    );
  }

  const setupDest = join(winDir, 'OhmWatch-Setup.exe');
  const msiDest = join(winDir, `OhmWatch_${version}_x64_en-US.msi`);
  const portableDest = join(winDir, 'OhmWatch-Portable.zip');

  copyFileSync(nsisSrc, setupDest);
  copyFileSync(msiSrc, msiDest);

  // Verify copied installers match source hashes byte-for-byte
  const setupHash = sha256File(setupDest);
  const msiHash = sha256File(msiDest);
  if (setupHash !== sha256File(nsisSrc)) throw new Error('SHA256 mismatch on OhmWatch-Setup.exe');
  if (msiHash !== sha256File(msiSrc)) throw new Error('SHA256 mismatch on MSI installer');

  // Build portable zip in OS temp directory (outside repo)
  const stageDir = mkdtempSync(join(tmpdir(), `ohmwatch-portable-${version}-`));
  try {
    const appDir = join(stageDir, `OhmWatch-${version}-windows-x64`);
    mkdirSync(appDir, { recursive: true });
    copyFileSync(desktopExeSrc, join(appDir, 'OhmWatch.exe'));
    if (existsSync(tauriResources)) {
      cpSync(tauriResources, join(appDir, 'resources'), { recursive: true });
    }
    for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'README.zh-CN.md']) {
      const src = join(REPO_ROOT, doc);
      if (existsSync(src)) copyFileSync(src, join(appDir, doc));
    }
    if (existsSync(portableDest)) rmSync(portableDest, { force: true });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${appDir}\\*' -DestinationPath '${portableDest}' -CompressionLevel Optimal -Force`,
      ],
      { stdio: 'inherit' },
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  const portableHash = sha256File(portableDest);
  const artifacts = [
    { file: 'OhmWatch-Setup.exe', type: 'nsis-installer', bytes: statSync(setupDest).size, sha256: setupHash },
    { file: `OhmWatch_${version}_x64_en-US.msi`, type: 'msi-installer', bytes: statSync(msiDest).size, sha256: msiHash },
    { file: 'OhmWatch-Portable.zip', type: 'portable-zip', bytes: statSync(portableDest).size, sha256: portableHash },
  ];

  const sumsContent = artifacts.map((a) => `${a.sha256}  ${a.file}`).join('\n') + '\n';
  writeFileSync(join(winDir, 'SHA256SUMS.txt'), sumsContent, 'utf8');

  const manifest = {
    name: pkg.name,
    version,
    license: pkg.license,
    platform: 'windows',
    arch: 'x64',
    gitHead: getGitHead(),
    builtAt: new Date().toISOString(),
    nodeVersion: process.version,
    signed: false,
    artifacts,
  };
  writeFileSync(join(winDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const releaseNotesPath = join(versionDir, 'RELEASE_NOTES.md');
  const notes = [
    `# OhmWatch v${version} Release Notes`,
    '',
    `- **Version**: \`v${version}\``,
    `- **License**: \`${pkg.license}\``,
    `- **Platform**: Windows x64`,
    '',
    '## Highlights',
    '- Three-stage hardware engineering review (**SCH -> PCB -> Gerber/CAM**) plus cross-stage **SYNC** (`SCH<->PCB`, `PCB<->GBR`).',
    '- Deterministic rules first with explicit `PASS / FAIL / UNKNOWN` separation; negative-polarity Gerber layers (`%LPC*%`) and incomplete inputs stay `UNKNOWN` rather than falsely passing.',
    '- Controlled isolated fix & re-scan verification loop (original project files remain SHA-256 unchanged).',
    '- Bundled desktop backend (`ohmwatch-server.mjs` + embedded Node runtime) with CLI and 9-tool MCP stdio server.',
    '',
    '## Windows x64 Artifacts (`windows-x64/`)',
    ...artifacts.map((a) => `- \`${a.file}\` (${(a.bytes / 1048576).toFixed(2)} MiB) — SHA-256: \`${a.sha256}\``),
    '',
    '## Notes',
    '- These installers are unsigned local release builds; Windows SmartScreen may display a prompt on first launch.',
    '',
  ].join('\n');
  writeFileSync(releaseNotesPath, notes, 'utf8');

  if (cleanBuild) {
    for (const p of [join(REPO_ROOT, 'ui', 'src-tauri', 'target'), tauriResources]) {
      if (existsSync(p)) rmSync(p, { recursive: true, force: true });
    }
  }

  console.log('RELEASE_EXPORT_OK', JSON.stringify({ versionDir, winDir, cleanBuild, artifacts }));
}

main();
