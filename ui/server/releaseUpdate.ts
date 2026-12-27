// SPDX-License-Identifier: AGPL-3.0-only
import { computeFileHash } from '../../src/security/integrity.ts';
import { dirname, join } from 'node:path';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { HttpInputError } from './requestGuard.ts';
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
  if (!response.ok) throw new HttpInputError(502, 'GitHub Releases HTTP ' + response.status);
  const data = await response.json() as {
    tag_name?: string; draft?: boolean; prerelease?: boolean; name?: string; body?: string;
    published_at?: string; assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
  };
  const tag = data.tag_name;
  if (data.draft !== false || data.prerelease !== false || typeof tag !== 'string' || !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new HttpInputError(502, 'GitHub Release is not a formal version / 发布版本无效');
  }
  function findAsset(matches: (name: string) => boolean): Asset | null {
    const hits = (Array.isArray(data.assets) ? data.assets : []).filter(a =>
      typeof a?.name === 'string' && matches(a.name.toLowerCase()));
    if (hits.length !== 1) return null;
    const { name, browser_download_url: url, size } = hits[0]!;
    if (!name || !/^[a-z0-9][a-z0-9._-]*$/i.test(name) || url !== assetRoot + tag + '/' + name) return null;
    return { name, url, size: Number(size ?? 0) };
  }
  return {
    latestTag: tag,
    latestVersion: tag.replace(/^v/, ''),
    releaseName: data.name || tag,
    releaseNotes: String(data.body ?? '').slice(0, 4000),
    releaseUrl: releasePage + 'tag/' + tag,
    publishedAt: data.published_at ?? null,
    assets: {
      msi: findAsset(n => n.endsWith('.msi') && /(?:^|[_-])x64(?:[_.-]|$)/.test(n)),
      portable: findAsset(n => n.includes('portable') && n.endsWith('.zip')),
      sha256Sums: findAsset(n => n === 'sha256sums.txt'),
    },
  };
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
  if (hashes.size !== 1) throw new HttpInputError(502, '更新清单缺少指定文件的 SHA-256，或存在冲突');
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
    if (computeFileHash(staged) !== expectedHash) throw new HttpInputError(400, '更新包 SHA-256 校验失败');
    const signer = kind === 'msi' ? await trustedMsiSigner(staged) : null;
    if (kind === 'msi' && !signer) {
      throw new HttpInputError(403, 'MSI 未通过可信发布者签名验证。社区包请从官方发布页手动获取。');
    }
    if (signer && computeFileHash(staged) !== expectedHash) {
      throw new HttpInputError(409, '签名验证期间更新文件发生变化');
    }
    validateDestination();
    renameSync(staged, destination);
    return signer;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
