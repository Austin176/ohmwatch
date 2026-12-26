// SPDX-License-Identifier: AGPL-3.0-only
import { atomicWriteJson, withFileLock } from '../security/stateFiles.ts';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DATASHEET_EXTRACTOR_VERSION } from './datasheetExtractor.ts';
import { canonicalizeManufacturer, normalizePackageToken } from './deviceIdentity.ts';
import type { VerifiedDeviceFact } from './factVerifier.ts';
import type { KnowledgeSourceId } from './sourceAdapters.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export type KnowledgeTrustTier =
  | 'builtin_verified' | 'local_dynamic_verified' | 'user_declared'
  | 'pending_verification' | 'conflicted' | 'expired';

const TRUST_RANK: Record<KnowledgeTrustTier, number> = {
  builtin_verified: 100, local_dynamic_verified: 80, user_declared: 60,
  pending_verification: 30, conflicted: 20, expired: 10,
};

export interface DynamicKnowledgeEntry {
  cacheKey: string;
  manufacturer?: string;
  canonicalManufacturer?: string;
  fullMpn: string;
  packageName?: string;
  lcscId?: string;
  datasheetRevision?: string;
  documentSha256: string;
  extractorVersion: string;
  trustTier: KnowledgeTrustTier;
  applicabilityConditions?: string[];
  source: KnowledgeSourceId;
  sourceUrl?: string;
  conflicts: string[];
  verifiedFacts: VerifiedDeviceFact[];
  pendingFacts: VerifiedDeviceFact[];
  compiledProfile?: DatasheetConstraintProfile;
  cachedAt: string;
  expiresAt: string;
}

interface DynamicKnowledgeCacheFile {
  version: 1;
  entries: Record<string, DynamicKnowledgeEntry>;
}

const DEFAULT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function getDynamicKnowledgeCachePath(cacheDir?: string): string {
  return join(cacheDir ?? join(homedir(), '.ohmwatch', 'dynamic-knowledge'), 'cache.json');
}

export function buildDynamicKnowledgeKey(params: { manufacturer?: string; fullMpn: string; packageName?: string }): string {
  const mfr = canonicalizeManufacturer(params.manufacturer) ?? 'ANY_MFR';
  const mpn = params.fullMpn.trim().toUpperCase();
  const pkg = normalizePackageToken(params.packageName) || 'ANY_PKG';
  return `${mfr}|${mpn}|${pkg}`;
}

function loadCacheFile(cacheDir?: string): DynamicKnowledgeCacheFile {
  const path = getDynamicKnowledgeCachePath(cacheDir);
  if (!existsSync(path)) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<DynamicKnowledgeCacheFile>;
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return { version: 1, entries: parsed.entries };
    }
  } catch { /* fail-closed on corrupted cache */ }
  return { version: 1, entries: {} };
}

function saveCacheFile(cache: DynamicKnowledgeCacheFile, cacheDir?: string): void {
  const path = getDynamicKnowledgeCachePath(cacheDir);
  mkdirSync(join(path, '..'), { recursive: true });
  atomicWriteJson(path, cache);
}

export function isDynamicEntryFresh(
  entry: DynamicKnowledgeEntry,
  options?: { nowMs?: number; expectedExtractorVersion?: string; expectedDocumentSha256?: string; expectedDatasheetRevision?: string },
): { fresh: boolean; reason?: string } {
  const nowMs = options?.nowMs ?? Date.now();
  const expMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expMs) || nowMs > expMs) return { fresh: false, reason: 'TTL_EXPIRED' };
  if (entry.trustTier === 'expired') return { fresh: false, reason: 'MARKED_EXPIRED' };
  const expectedVer = options?.expectedExtractorVersion ?? DATASHEET_EXTRACTOR_VERSION;
  if (entry.extractorVersion !== expectedVer) return { fresh: false, reason: `EXTRACTOR_VERSION_CHANGED(${entry.extractorVersion} -> ${expectedVer})` };
  if (options?.expectedDocumentSha256 && entry.documentSha256 !== options.expectedDocumentSha256) return { fresh: false, reason: 'DOCUMENT_SHA256_CHANGED' };
  if (options?.expectedDatasheetRevision && entry.datasheetRevision && entry.datasheetRevision !== options.expectedDatasheetRevision) {
    return { fresh: false, reason: 'DATASHEET_REVISION_CHANGED' };
  }
  return { fresh: true };
}

export function listDynamicKnowledgeEntries(cacheDir?: string): DynamicKnowledgeEntry[] {
  return Object.values(loadCacheFile(cacheDir).entries).sort((a, b) => a.fullMpn.localeCompare(b.fullMpn));
}

export function lookupDynamicKnowledgeEntry(params: {
  manufacturer?: string;
  fullMpn: string;
  packageName?: string;
  lcscId?: string;
  cacheDir?: string;
  nowMs?: number;
  expectedExtractorVersion?: string;
  expectedDocumentSha256?: string;
  expectedDatasheetRevision?: string;
}): { entry?: DynamicKnowledgeEntry; hit: boolean; staleReason?: string } {
  const cache = loadCacheFile(params.cacheDir);
  let entry: DynamicKnowledgeEntry | undefined = cache.entries[buildDynamicKnowledgeKey(params)];
  if (!entry && !params.manufacturer) {
    // A catalog match cannot override a different ordering suffix or package.
    const matches = Object.values(cache.entries).filter(e =>
      e.fullMpn.trim().toUpperCase() === params.fullMpn.trim().toUpperCase() &&
      normalizePackageToken(e.packageName) === normalizePackageToken(params.packageName) &&
      (!params.lcscId || e.lcscId?.toUpperCase() === params.lcscId.trim().toUpperCase()));
    if (matches.length === 1) entry = matches[0];
  }
  if (!entry) return { hit: false };
  const freshness = isDynamicEntryFresh(entry, params);
  return freshness.fresh ? { entry, hit: true } : { entry: { ...entry, trustTier: 'expired' }, hit: false, staleReason: freshness.reason };
}

/** Inserts/updates dynamic knowledge with strict anti-downgrade protection. */
export function upsertDynamicKnowledgeEntry(
  incoming: Omit<DynamicKnowledgeEntry, 'cacheKey' | 'cachedAt' | 'expiresAt'> & { ttlMs?: number },
  options?: { cacheDir?: string; force?: boolean; nowMs?: number },
): { saved: boolean; entry: DynamicKnowledgeEntry; rejectedReason?: string } {
  return withFileLock(getDynamicKnowledgeCachePath(options?.cacheDir) + '.lock', () => {
    const cache = loadCacheFile(options?.cacheDir);
    const cacheKey = buildDynamicKnowledgeKey(incoming);
    const nowMs = options?.nowMs ?? Date.now();
    const existing = cache.entries[cacheKey];

    if (existing && !options?.force && isDynamicEntryFresh(existing, { nowMs }).fresh && TRUST_RANK[incoming.trustTier] < TRUST_RANK[existing.trustTier]) {
      return {
        saved: false,
        entry: existing,
        rejectedReason: `ANTI_DOWNGRADE: refused to overwrite ${existing.trustTier} entry with ${incoming.trustTier}`,
      };
    }
    const { ttlMs = DEFAULT_CACHE_TTL_MS, ...rest } = incoming;
    const entry: DynamicKnowledgeEntry = {
      ...rest,
      cacheKey,
      canonicalManufacturer: canonicalizeManufacturer(incoming.manufacturer),
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    cache.entries[cacheKey] = entry;
    saveCacheFile(cache, options?.cacheDir);
    return { saved: true, entry };
  });
}

export function getVerifiedDynamicProfiles(options?: { cacheDir?: string; nowMs?: number }): DatasheetConstraintProfile[] {
  return listDynamicKnowledgeEntries(options?.cacheDir)
    .filter((e) => (e.trustTier === 'local_dynamic_verified' || e.trustTier === 'builtin_verified') && e.compiledProfile && isDynamicEntryFresh(e, { nowMs: options?.nowMs }).fresh)
    .map((e) => e.compiledProfile!);
}

export function clearDynamicKnowledgeCache(options?: { cacheDir?: string; mpnFilter?: string }): { removedCount: number } {
  return withFileLock(getDynamicKnowledgeCachePath(options?.cacheDir) + '.lock', () => {
    const path = getDynamicKnowledgeCachePath(options?.cacheDir);
    if (!existsSync(path)) return { removedCount: 0 };
    const cache = loadCacheFile(options?.cacheDir);
    if (!options?.mpnFilter) {
      const prevCount = Object.keys(cache.entries).length;
      rmSync(path, { force: true });
      return { removedCount: prevCount };
    }
    const target = options.mpnFilter.trim().toUpperCase();
    let removedCount = 0;
    for (const [k, v] of Object.entries(cache.entries)) {
      if (v.fullMpn.trim().toUpperCase() === target || k.includes(target)) {
        delete cache.entries[k];
        removedCount++;
      }
    }
    if (removedCount > 0) saveCacheFile(cache, options?.cacheDir);
    return { removedCount };
  });
}

export function markDynamicKnowledgeForRevalidation(options?: { cacheDir?: string; mpnFilter?: string; cacheKey?: string }): { markedCount: number } {
  return withFileLock(getDynamicKnowledgeCachePath(options?.cacheDir) + '.lock', () => {
    const cache = loadCacheFile(options?.cacheDir);
    const target = options?.mpnFilter?.trim().toUpperCase();
    let markedCount = 0;
    for (const entry of Object.values(cache.entries)) {
      if (options?.cacheKey && entry.cacheKey !== options.cacheKey) continue;
      if (!target || entry.fullMpn.trim().toUpperCase() === target) {
        entry.trustTier = 'expired';
        markedCount++;
      }
    }
    if (markedCount > 0) saveCacheFile(cache, options?.cacheDir);
    return { markedCount };
  });
}
