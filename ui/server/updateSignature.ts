// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const allowedSigners = new Set((process.env.OHMWATCH_UPDATE_SIGNER_SHA256 ?? '')
  .split(',').map(value => value.trim().toLowerCase()).filter(value => /^[a-f0-9]{64}$/.test(value)));

export async function trustedMsiSigner(path: string): Promise<string | null> {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !allowedSigners.size) return null;
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const script = [
      '$ErrorActionPreference = "Stop"',
      '$s = Get-AuthenticodeSignature -LiteralPath $env:OHMWATCH_VERIFY_MSI_PATH',
      'if ($s.Status -ne "Valid" -or $s.SignatureType -ne "Authenticode" -or !$s.SignerCertificate) { exit 1 }',
      '$h = [Security.Cryptography.SHA256]::Create()',
      '[BitConverter]::ToString($h.ComputeHash($s.SignerCertificate.RawData)).Replace("-", "")',
    ].join('; ');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: { ...process.env, OHMWATCH_VERIFY_MSI_PATH: path },
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 4096,
    });
    const fingerprint = stdout.trim().toLowerCase();
    return allowedSigners.has(fingerprint) ? fingerprint : null;
  } catch {
    return null;
  }
}
