// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';
import { ALL_MCP_TOOL_DEFINITIONS } from '../src/mcp/ext.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

/** @param {string} value */
export function escapePowerShellSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

/** @param {string} sourceDir @param {string} destinationZip */
export function buildCompressArchiveCommand(sourceDir, destinationZip) {
  const escapedSource = escapePowerShellSingleQuoted(sourceDir);
  const escapedDest = escapePowerShellSingleQuoted(destinationZip);
  return `Compress-Archive -Path '${escapedSource}\\*' -DestinationPath '${escapedDest}' -CompressionLevel Optimal -Force`;
}

export function getReleaseCapabilityCounts() {
  return {
    builtinChipCount: BUILTIN_DATASHEET_PROFILES.length,
    mcpToolCount: ALL_MCP_TOOL_DEFINITIONS.length,
  };
}

/** @param {string} filePath */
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

function findSignTool() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('where.exe', ['signtool.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) return out.split(/\r?\n/)[0].trim();
  } catch {}
  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (existsSync(kitsBin)) {
    const versions = readdirSync(kitsBin)
      .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const arch of ['x64', 'x86']) {
      for (const ver of versions) {
        const candidate = join(kitsBin, ver, arch, 'signtool.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** @param {string} filePath */
function maybeSignFile(filePath) {
  const pfx = process.env.OHMWATCH_SIGN_PFX?.trim();
  const pfxPass = process.env.OHMWATCH_SIGN_PASSWORD ?? '';
  const thumbprint = process.env.OHMWATCH_SIGN_THUMBPRINT?.trim();
  const timestampUrl = process.env.OHMWATCH_TIMESTAMP_URL?.trim() || 'http://timestamp.digicert.com';
  if (!pfx && !thumbprint) return false;

  const signtool = findSignTool();
  if (!signtool) {
    console.warn(`[OhmWatch Release] Signing env vars detected, but signtool.exe was not found on PATH; skipping sign for ${filePath}`);
    return false;
  }
  const args = ['sign', '/fd', 'SHA256', '/tr', timestampUrl, '/td', 'SHA256'];
  if (pfx) {
    args.push('/f', pfx);
    if (pfxPass) args.push('/p', pfxPass);
  } else if (thumbprint) {
    args.push('/sha1', thumbprint);
  }
  args.push(filePath);
  execFileSync(signtool, args, { stdio: 'inherit' });
  return true;
}

/** @param {string} filePath */
function inspectAuthenticode(filePath) {
  if (process.platform !== 'win32') return { signed: false, status: 'non-windows', subject: null };
  try {
    const escaped = filePath.replace(/'/g, "''");
    const raw = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'; [pscustomobject]@{ Status = [string]$sig.Status; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' } } | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const parsed = JSON.parse(raw);
    return {
      signed: parsed.Status === 'Valid',
      status: parsed.Status || 'Unknown',
      subject: parsed.Subject || null,
    };
  } catch {
    return { signed: false, status: 'Error', subject: null };
  }
}

const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
if (!version) throw new Error('Missing version in package.json');

/** @param {string} path */
function inspectArtifact(path) {
  if (!path.endsWith('.zip')) return inspectAuthenticode(path);
  // SignPath can replace the entire archive. Inspect only the executable at its root.
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-signature-'));
  try {
    const exe = join(dir, 'OhmWatch.exe');
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip = [IO.Compression.ZipFile]::OpenRead('${escapePowerShellSingleQuoted(path)}')
      try {
        $entries = @($zip.Entries | Where-Object { $_.FullName -eq 'OhmWatch.exe' })
        if ($entries.Count -ne 1) { throw 'Expected one portable OhmWatch.exe' }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], '${escapePowerShellSingleQuoted(exe)}')
      } finally { $zip.Dispose() }
    `]);
    return inspectAuthenticode(exe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const cleanBuild = process.argv.includes('--clean-build');
  const includeNsis = process.argv.includes('--include-nsis');
  const releaseRoot = process.env.OHMWATCH_RELEASE_DIR
    ? resolve(process.env.OHMWATCH_RELEASE_DIR)
    : resolve(REPO_ROOT, '..', 'ohmwatch-release-artifacts');

  const versionDir = join(releaseRoot, `v${version}`);
  const winDir = join(versionDir, 'windows-x64');
  if (process.argv.includes('--refresh-metadata')) {
    refreshReleaseMetadata(winDir);
    return;
  }
  mkdirSync(winDir, { recursive: true });

  const tauriTarget = join(REPO_ROOT, 'ui', 'src-tauri', 'target', 'release');
  const tauriResources = join(REPO_ROOT, 'ui', 'src-tauri', 'resources');
  const nsisSrc = join(tauriTarget, 'bundle', 'nsis', `OhmWatch_${version}_x64-setup.exe`);
  const msiSrc = join(tauriTarget, 'bundle', 'msi', `OhmWatch_${version}_x64_en-US.msi`);
  const desktopExeSrc = join(tauriTarget, 'ohmwatch-desktop.exe');

  if (!existsSync(msiSrc) || !existsSync(desktopExeSrc)) {
    throw new Error(
      `Missing Tauri build outputs. Run "npm run desktop:build --prefix ui" first.\nExpected:\n- ${msiSrc}\n- ${desktopExeSrc}`,
    );
  }

  const msiDest = join(winDir, `OhmWatch_${version}_x64_en-US.msi`);
  const portableDest = join(winDir, 'OhmWatch-Portable.zip');
  copyFileSync(msiSrc, msiDest);
  maybeSignFile(msiDest);

  // NSIS is opt-in only because unsigned NSIS stubs trigger higher AV heuristic false positives
  if (includeNsis) {
    const setupDest = join(winDir, 'OhmWatch-Setup.exe');
    copyFileSync(nsisSrc, setupDest);
    maybeSignFile(setupDest);
  } else if (existsSync(join(winDir, 'OhmWatch-Setup.exe'))) {
    throw new Error('Stale NSIS installer in release directory');
  }

  // Build portable zip in OS temp directory (outside repo)
  const stageDir = mkdtempSync(join(tmpdir(), `ohmwatch-portable-${version}-`));
  try {
    const appDir = join(stageDir, `OhmWatch-${version}-windows-x64`);
    mkdirSync(appDir, { recursive: true });
    const stagedExe = join(appDir, 'OhmWatch.exe');
    copyFileSync(desktopExeSrc, stagedExe);
    maybeSignFile(stagedExe);

    cpSync(tauriResources, join(appDir, 'resources'), { recursive: true });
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
        buildCompressArchiveCommand(appDir, portableDest),
      ],
      { stdio: 'inherit' },
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  refreshReleaseMetadata(winDir);
  if (cleanBuild) {
    for (const p of [join(REPO_ROOT, 'ui', 'src-tauri', 'target'), tauriResources]) {
      if (existsSync(p)) rmSync(p, { recursive: true, force: true });
    }
  }

}

/** @param {string} winDir */
export function refreshReleaseMetadata(winDir, inspect = inspectArtifact) {
  const versionDir = dirname(winDir);
  const types = new Map([
    [`OhmWatch_${version}_x64_en-US.msi`, 'msi-installer'],
    ['OhmWatch-Portable.zip', 'portable-zip'],
  ]);
  if (existsSync(join(winDir, 'OhmWatch-Setup.exe'))) types.set('OhmWatch-Setup.exe', 'nsis-installer');
  for (const file of readdirSync(winDir)) {
    if (/\.(msi|exe|zip)$/i.test(file) && !types.has(file)) throw new Error(`Unexpected release artifact: ${file}`);
  }
  const artifacts = Array.from(types, ([file, type]) => {
    const path = join(winDir, file);
    const bytes = statSync(path).size;
    if (!bytes) throw new Error(`Empty release artifact: ${file}`);
    const sig = inspect(path);
    return { file, type, bytes, sha256: sha256File(path), signed: sig.signed,
      signatureStatus: sig.status, signerSubject: sig.subject };
  });
  const allSigned = artifacts.every(a => a.signed);
  const signing = allSigned ? 'Signed (Authenticode verified)'
    : artifacts.every(a => a.signatureStatus === 'NotSigned') ? 'Unsigned community build'
    : 'Partial or unverified signatures';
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
    signed: allSigned,
    signing,
    signerSubject: artifacts.find(a => a.signed)?.signerSubject ?? null,
    artifacts,
  };
  writeFileSync(join(winDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const avChecklist = [
    `# OhmWatch v${version} Antivirus False-Positive Submission Checklist`,
    '',
    `- **Git HEAD**: \`${manifest.gitHead}\``,
    `- **Built At**: \`${manifest.builtAt}\``,
    `- **Signed**: \`${allSigned}\`${manifest.signerSubject ? ` (\`${manifest.signerSubject}\`)` : ' (configure SignPath / Azure Trusted Signing / PFX in `.github/workflows/release-windows.yml`)'}`,
    '',
    '## Artifact SHA-256 Hashes',
    ...artifacts.map((a) => `- \`${a.file}\` (${(a.bytes / 1048576).toFixed(2)} MiB, signed=\`${a.signed}\`) — SHA-256: \`${a.sha256}\``),
    '',
    '## Official Whitelist / False-Positive Submission Portals',
    '- **Microsoft Defender / SmartScreen**: https://www.microsoft.com/en-us/wdsi/filesubmission',
    '- **360安全卫士 / 软件安全中心**: https://open.soft.360.cn/',
    '- **火绒安全误报反馈**: https://www.huorong.cn/ (社区/误报邮箱: support@huorong.cn)',
    '- **腾讯电脑管家误报申诉**: https://guanjia.qq.com/online_server/complain_url.html',
    '- **VirusTotal Check**: https://www.virustotal.com/gui/home/upload',
    '',
    'See `docs/WINDOWS_CODE_SIGNING_AND_AV.md` in the repository for the complete signing & AV mitigation guide.',
    '',
  ].join('\n');
  writeFileSync(join(winDir, 'AV_SUBMISSION_CHECKLIST.md'), avChecklist, 'utf8');

  const { builtinChipCount, mcpToolCount } = getReleaseCapabilityCounts();
  const releaseNotesPath = join(versionDir, 'RELEASE_NOTES.md');
  const notes = [
    `# OhmWatch v${version} Release Notes`,
    '',
    `- **Version**: \`v${version}\``,
    `- **License**: \`${pkg.license}\``,
    `- **Platform**: Windows x64`,
    `- **Signed**: \`${allSigned}\``,
    '',
    '## Highlights',
    `- Three-stage hardware engineering review (**SCH -> PCB -> Gerber/CAM**) plus cross-stage **SYNC** (\`SCH<->PCB\`, \`PCB<->GBR\`) with **${builtinChipCount} built-in verified IC family profiles** and **${mcpToolCount} read-only/plan MCP tools** (including \`ohmwatch_investigation_brief\`).`,
    '- Simulate circuits offline with `ngspice 46` WASM and run schematic DC checks with `--sim-preflight`.',
    '- Review PCB and Gerber evidence for open circuits at layer changes with missing vias. Unresolved `VCC` voltages stay `UNKNOWN`.',
    '- Follow a three-stage bring-up checklist with probe pad coordinates, read findings in beginner Plain Mode and share bilingual single-file HTML reports offline.',
    '- Load fewer resources at startup, share one packaged `ngspice.mjs` and run the bundled MCP executable.',
    '- Cancel scans, match reports to their inputs and retry transient Windows NTFS lock creation errors within a fixed limit.',
    '',
    '## Windows x64 Artifacts (`windows-x64/`)',
    ...artifacts.map((a) => `- \`${a.file}\` (${(a.bytes / 1048576).toFixed(2)} MiB, signed=\`${a.signed}\`) — SHA-256: \`${a.sha256}\``),
    '',
    `- ${signing}. Portable signature status refers to OhmWatch.exe inside the ZIP.`,
    '',
  ].join('\n');
  writeFileSync(releaseNotesPath, notes, 'utf8');

  console.log('RELEASE_EXPORT_OK', JSON.stringify({ versionDir, winDir, signed: allSigned, artifacts }));
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  main();
}
