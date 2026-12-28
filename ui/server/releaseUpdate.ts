// SPDX-License-Identifier: AGPL-3.0-only
import { computeFileHash } from '../../src/security/integrity.ts';
import { dirname, join } from 'node:path';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { HttpInputError, compareSemver, parseSemver } from './requestGuard.ts';
import { trustedMsiSigner } from './updateSignature.ts';

export const GITHUB_RELEASES_API = 'https://api.github.com/repos/Austin176/ohmwatch/releases/latest';
const assetRoot = 'https://github.com/Austin176/ohmwatch/releases/download/';
const releasePage = 'https://github.com/Austin176/ohmwatch/releases/';

export type UpdateKind = 'msi' | 'portable';
interface Asset { name: string; url: string; size: number }

export async function readOfficialUpdate(version: string) {
  const response = await fetch(GITHUB_RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OhmWatch/' + version },
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 403 || response.status === 429) {
    throw new HttpInputError(502, 'GitHub rate limit', 'rate_limited');
  }
  if (!response.ok) throw new HttpInputError(502, 'GitHub Releases HTTP ' + response.status);
  const data = await response.json() as {
    tag_name?: string; draft?: boolean; prerelease?: boolean; name?: string; body?: string;
    published_at?: string; assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
  };
  const tag = data?.tag_name;
  const parsed = parseSemver(tag);
  if (!tag || !parsed) throw new HttpInputError(502, 'Invalid release tag', 'invalid_release_tag');
  // Both GA and RC clients follow the stable feed. Never download a preview from it.
  if (data.draft !== false || data.prerelease !== false || parsed.pre.length) {
    throw new HttpInputError(502, 'Expected a stable release', 'not_stable');
  }
  function findAsset(matches: (name: string) => boolean): Asset | null {
    const hits = (Array.isArray(data.assets) ? data.assets : []).filter(a =>
      typeof a?.name === 'string' && matches(a.name.toLowerCase()));
    if (hits.length !== 1) return null;
    const { name, browser_download_url: url, size } = hits[0]!;
    if (!name || !/^[a-z0-9][a-z0-9._-]*$/i.test(name) || url !== assetRoot + tag + '/' + name) return null;
    return { name, url, size: Number(size ?? 0) };
  }
  const windowsX64 = process.platform === 'win32' && process.arch === 'x64';
  const compatible = (name: string) => windowsX64 &&
    !/(?:^|[_.-])(arm64|aarch64|x86|ia32|linux|macos|darwin)(?:[_.-]|$)/.test(name);
  return {
    latestTag: tag,
    latestVersion: tag.replace(/^v/, ''),
    releaseName: data.name || tag,
    releaseNotes: String(data.body ?? '').slice(0, 4000),
    releaseUrl: releasePage + 'tag/' + tag,
    publishedAt: data.published_at ?? null,
    assets: {
      msi: findAsset(n => compatible(n) && n.endsWith('.msi') && /(?:^|[_-])x64(?:[_.-]|$)/.test(n)),
      portable: findAsset(n => compatible(n) && n.includes('portable') && n.endsWith('.zip')),
      sha256Sums: findAsset(n => n === 'sha256sums.txt'),
    },
  };
}

export function updateFailure(err: unknown) {
  if (err instanceof HttpInputError && err.errorCode) return err.errorCode;
  const cause = err instanceof Error ? err.cause ?? err : err;
  const code = String((cause as { code?: string } | null)?.code ?? '');
  if ((err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name)) ||
      ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return 'timeout';
  if (['ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND'].includes(code)) return 'offline';
  return 'network_error';
}

export async function checkOfficialUpdate(currentVersion: string) {
  try {
    const release = await readOfficialUpdate(currentVersion);
    const newer = compareSemver(release.latestVersion, currentVersion) > 0;
    const { msi, portable, sha256Sums } = release.assets;
    if (newer && (!sha256Sums || (!msi && !portable))) {
      throw new HttpInputError(502, 'No verifiable package', 'no_matching_asset');
    }
    return { ...release, currentVersion, ok: true, hasUpdate: newer,
      status: newer ? 'update_available' : 'up_to_date' };
  } catch (err) {
    const status = updateFailure(err);
    return { currentVersion, ok: false, hasUpdate: false, offline: status === 'offline',
      status, errorCode: status, error: status };
  }
}

export async function readUpdateBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpInputError(413, '更新文件体积超过安全上限');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (!size) throw new HttpInputError(502, '更新文件为空');
  return Buffer.concat(chunks, size);
}

export function assetChecksum(bytes: Buffer, assetName: string): string {
  const hashes = new Set<string>();
  for (const line of bytes.toString('utf8').trim().split(/\r?\n/)) {
    const match = /^([a-f\d]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match?.[2]?.trim().toLowerCase() === assetName.toLowerCase()) hashes.add(match[1]!.toLowerCase());
  }
  if (hashes.size !== 1) throw new HttpInputError(502, '更新清单缺少指定文件的 SHA-256，或存在冲突', 'invalid_checksum');
  return [...hashes][0]!;
}

export async function publishVerifiedUpdate(
  destination: string, assetName: string, bytes: Buffer, expectedHash: string, kind: UpdateKind,
  validateDestination: () => void,
) {
  const scratch = mkdtempSync(join(dirname(destination), '.ohmwatch-update-'));
  const staged = join(scratch, assetName);
  try {
    writeFileSync(staged, bytes, { flag: 'wx' });
    if (computeFileHash(staged) !== expectedHash) throw new HttpInputError(400, '更新包 SHA-256 校验失败', 'verification_failed');
    const signer = kind === 'msi' ? await trustedMsiSigner(staged) : null;
    if (kind === 'msi' && !signer) {
      throw new HttpInputError(403, 'MSI 未通过可信发布者签名验证。社区包请从官方发布页手动获取。', 'signature_rejected');
    }
    if (signer && computeFileHash(staged) !== expectedHash) {
      throw new HttpInputError(409, '签名验证期间更新文件发生变化', 'verification_failed');
    }
    validateDestination();
    renameSync(staged, destination);
    return signer;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
