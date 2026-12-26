import { createScratchDir, cleanupScratchDir } from '../security/workspace.ts';
import { atomicWriteJson, withFileLock } from '../security/stateFiles.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePackageToken } from './deviceIdentity.ts';
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { closeSession, invokeCode, openProjectSession } from '../cli/lceda.ts';

export interface CliDeviceLookupQuery { lcscId?: string; partNumber?: string; designator?: string; }
export interface CliDeviceInfo {
  queryIndex: number; lcscId?: string; partNumber: string; manufacturer?: string;
  packageName?: string; description?: string; datasheetUrl?: string; supplyVoltageText?: string; source: 'lceda-cli';
}
export interface CliDeviceLookupOptions {
  cacheDir?: string; cacheTtlMs?: number; offlineOnly?: boolean; timeoutMs?: number; maxRetries?: number;
  invoker?: (queries: CliDeviceLookupQuery[]) => Promise<CliDeviceInfo[]>;
}
export interface CliDeviceLookupResult {
  results: CliDeviceInfo[]; status: 'ok' | 'cache_hit' | 'partial_cache' | 'offline' | 'error'; warnings: string[];
}
export interface ResolvedDeviceIdentity {
  lcscId?: string; manufacturer?: string; fullMpn?: string; packageName?: string; datasheetUrl?: string;
  matchConfidence: 'exact_lcsc' | 'exact_mpn' | 'fuzzy_candidate' | 'unmatched';
  eligibleForMandatoryRules: boolean; conflicts: string[]; candidateCount: number;
}

const CLI_LOOKUP_SCRIPT_TEMPLATE = `
const queries = __QUERIES_JSON__, results = [];
const extract = (raw, queryIndex) => {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw.otherProperty && typeof raw.otherProperty === 'object' ? raw.otherProperty : {};
  const a = raw.attributes && typeof raw.attributes === 'object' ? raw.attributes : {};
  const p = (k) => o[k] ?? a[k], s = (v) => String(v || '').trim() || undefined;
  const lcscId = s(raw.supplierId || raw.lcscId || p('Supplier Part') || p('LCSC Part'));
  const partNumber = String(raw.manufacturerId || p('Manufacturer Part') || raw.name || raw.displayTitle || raw.title || '').trim();
  const url = s(raw.datasheet || raw.pdfUrl || p('Datasheet') || p('PDF'));
  if (!partNumber && !lcscId) return null;
  return {
    queryIndex, lcscId, partNumber: partNumber || lcscId, manufacturer: s(raw.manufacturer || p('Manufacturer')),
    packageName: s(raw.footprintName || raw.footprint?.displayTitle || raw.footprint?.name || raw.package || p('Package') || p('Supplier Footprint')),
    description: s(raw.description || raw.intro || p('Description')),
    datasheetUrl: url && /^https?:\\/\\//i.test(url) ? url : undefined,
    supplyVoltageText: s(p('Voltage - Supply') || p('Supply Voltage') || p('Operating Supply Voltage') || p('Input Voltage') || p('工作电压') || p('供电电压')),
    source: 'lceda-cli',
  };
};
for (let i = 0; i < queries.length; i++) {
  const code = String(queries[i].lcscId || '').trim().toUpperCase();
  if (/^C\\d+$/.test(code) && eda.lib_Device?.getByLcscIds) try {
    const hit = await eda.lib_Device.getByLcscIds(code);
    for (const it of (Array.isArray(hit) ? hit : hit ? [hit] : []).slice(0, 2)) { const x = extract(it, i); if (x) results.push(x); }
  } catch {}
}
const pending = queries.map((q, i) => ({ origIdx: i, kw: String(q.lcscId || q.partNumber || '').trim() })).filter((e) => e.kw && !results.some((r) => r.queryIndex === e.origIdx));
if (pending.length && eda.lib_Device?.search) {
  let retried = false;
  const score = (x, kw) => (x.datasheetUrl ? 40 : 0) + (x.supplyVoltageText ? 20 : 0) + (x.manufacturer ? 15 : 0) + (x.lcscId && !/^C99\\d{6,}$/i.test(x.lcscId) ? 25 : 0) + (x.partNumber?.toUpperCase() === kw.toUpperCase() ? 15 : 0);
  for (const e of pending) {
    const run = () => eda.lib_Device.search(e.kw, undefined, undefined, undefined, 10, 1);
    try {
      let items;
      try { items = await run(); } catch (err) {
        if (!retried && /DOCUMENT_NOT_READY/i.test(String(err?.code || err?.message || err))) { retried = true; await new Promise((r) => setTimeout(r, 1500)); items = await run(); } else throw err;
      }
      const list = (Array.isArray(items) ? items : []).map((it) => extract(it, e.origIdx)).filter(Boolean);
      list.sort((a, b) => score(b, e.kw) - score(a, e.kw));
      results.push(...list.slice(0, 3));
    } catch {}
  }
}
const still = pending.filter((e) => !results.some((r) => r.queryIndex === e.origIdx));
if (still.length && eda.lib_Device?.batchSearchDevices) try {
  const res = await eda.lib_Device.batchSearchDevices({ queries: still.map((e) => ({ wd: e.kw, limit: 3 })) });
  for (const g of Array.isArray(res) ? res : Array.isArray(res?.results) ? res.results : []) {
    const wd = String(g?.wd || '').trim().toLowerCase(), items = Array.isArray(g?.devices) ? g.devices : Array.isArray(g?.items) ? g.items : Array.isArray(g) ? g : [];
    for (const e of still.filter((x) => x.kw.toLowerCase() === wd)) for (const it of items.slice(0, 3)) { const x = extract(it, e.origIdx); if (x) results.push(x); }
  }
} catch {}
return results;
`;

const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
interface CliLookupCacheFile { version: 1; entries: Record<string, { savedAtMs: number; items: CliDeviceInfo[] }>; }

const getCacheFilePath = (cacheDir?: string) => join(cacheDir ?? join(homedir(), '.ohmwatch', 'cache'), 'cli-device-lookup.json');
const makeQueryCacheKey = (q: CliDeviceLookupQuery): string | null => {
  const lcsc = q.lcscId?.trim().toUpperCase();
  if (lcsc && /^C\d+$/.test(lcsc)) return `lcsc:${lcsc}`;
  const pn = q.partNumber?.trim().toUpperCase();
  return pn ? `mpn:${pn}` : null;
};

function loadCliCache(cacheFile: string): CliLookupCacheFile {
  if (!existsSync(cacheFile)) return { version: 1, entries: {} };
  try {
    const p = JSON.parse(readFileSync(cacheFile, 'utf-8')) as Partial<CliLookupCacheFile>;
    if (p?.version === 1 && p.entries && typeof p.entries === 'object') return { version: 1, entries: p.entries };
  } catch { /* recover safely */ }
  return { version: 1, entries: {} };
}

async function defaultCliInvoker(queries: CliDeviceLookupQuery[], timeoutMs = 45_000): Promise<CliDeviceInfo[]> {
  const workDir = createScratchDir(join(tmpdir(), 'ohmwatch-cli-lookup-'));
  let sessionId: string | undefined;
  try {
    sessionId = (await openProjectSession(undefined, true, timeoutMs)).sessionId;
    const scriptFile = join(workDir, 'lookup.js');
    writeFileSync(scriptFile, CLI_LOOKUP_SCRIPT_TEMPLATE.replace('__QUERIES_JSON__', JSON.stringify(queries)), 'utf-8');
    const raw = await invokeCode<CliDeviceInfo[]>(sessionId, '', timeoutMs, { codeFile: scriptFile });
    return Array.isArray(raw) ? raw : [];
  } finally {
    if (sessionId) await closeSession(sessionId, true).catch(() => {});
    cleanupScratchDir(workDir);
  }
}

export async function lookupDevicesWithStatus(queries: CliDeviceLookupQuery[], options?: CliDeviceLookupOptions): Promise<CliDeviceLookupResult> {
  if (queries.length === 0) return { results: [], status: 'ok', warnings: [] };
  const ttlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS, cacheFile = getCacheFilePath(options?.cacheDir), cache = loadCliCache(cacheFile), now = Date.now();
  const warnings: string[] = [], results: CliDeviceInfo[] = [], missed: Array<{ origIndex: number; query: CliDeviceLookupQuery; cacheKey: string | null }> = [];
  let cacheHits = 0;

  queries.forEach((query, i) => {
    const key = makeQueryCacheKey(query), cached = key ? cache.entries[key] : undefined;
    if (cached && now - cached.savedAtMs <= ttlMs && cached.items?.length) {
      cacheHits++;
      results.push(...cached.items.map((item) => ({ ...item, queryIndex: i })));
    } else missed.push({ origIndex: i, query, cacheKey: key });
  });

  if (missed.length === 0) return { results, status: 'cache_hit', warnings };
  if (options?.offlineOnly) {
    warnings.push(`离线模式已跳过 ${missed.length} 项立创器件查询（不影响本地确定性检查）。`);
    return { results, status: cacheHits > 0 ? 'partial_cache' : 'offline', warnings };
  }

  const maxRetries = options?.maxRetries ?? 1, invoker = options?.invoker ?? ((qs) => defaultCliInvoker(qs, options?.timeoutMs ?? 45_000));
  let fetched: CliDeviceInfo[] | null = null, lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try { fetched = await invoker(missed.map((m) => m.query)); lastErr = null; break; } catch (err) { lastErr = err; }
  }
  if (fetched === null) {
    warnings.push(`立创商城 CLI 查询失败（已安全降级为本地离线检查）：${lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'CLI lookup failed')}`);
    return { results, status: cacheHits > 0 ? 'partial_cache' : 'error', warnings };
  }

  const updates: CliLookupCacheFile["entries"] = {};
  missed.forEach((m, mIdx) => {
    const items = fetched!.filter((r) => r.queryIndex === mIdx).map((r) => ({ ...r, queryIndex: m.origIndex }));
    results.push(...items);
    if (m.cacheKey && items.length) { updates[m.cacheKey] = { savedAtMs: now, items }; }
  });
  if (Object.keys(updates).length) try {
    withFileLock(cacheFile + '.lock', () => {
      const latest = loadCliCache(cacheFile);
      Object.assign(latest.entries, updates);
      atomicWriteJson(cacheFile, latest);
    });
  } catch { /* optional cache */ }
  return { results, status: 'ok', warnings };
}

export const lookupDevicesViaLcedaCli = async (queries: CliDeviceLookupQuery[], options?: CliDeviceLookupOptions): Promise<CliDeviceInfo[]> =>
  (await lookupDevicesWithStatus(queries, options)).results;

/** Resolves exact component identity from schematic attributes + LCSC/EasyEDA CLI candidates. */
export function resolveDeviceIdentity(comp: ProjectComponent, candidates: CliDeviceInfo[]): ResolvedDeviceIdentity {
  if (candidates.length === 0) {
    return { lcscId: comp.lcscId, manufacturer: comp.manufacturer, fullMpn: comp.partNumber || undefined, packageName: comp.footprint, datasheetUrl: comp.datasheetUrl, matchConfidence: 'unmatched', eligibleForMandatoryRules: false, conflicts: [], candidateCount: 0 };
  }
  const compLcsc = comp.lcscId?.trim().toUpperCase(), compMpn = comp.partNumber?.trim().toUpperCase();
  const exactLcscHit = compLcsc ? candidates.find((c) => c.lcscId?.trim().toUpperCase() === compLcsc) : undefined;
  const exactMpnHit = compMpn ? candidates.find((c) => c.partNumber?.trim().toUpperCase() === compMpn) : undefined;
  const chosen = exactLcscHit ?? exactMpnHit ?? candidates[0];
  const matchConfidence: ResolvedDeviceIdentity['matchConfidence'] = exactLcscHit ? 'exact_lcsc' : exactMpnHit ? 'exact_mpn' : 'fuzzy_candidate';
  const conflicts: string[] = [];
  const catMpn = exactLcscHit?.partNumber?.trim().toUpperCase();
  if (exactLcscHit && compMpn && catMpn && catMpn !== compMpn && !catMpn.includes(compMpn) && !compMpn.includes(catMpn)) {
    conflicts.push(`MPN_CONFLICT: schematic="${comp.partNumber}" vs catalog(${compLcsc})="${exactLcscHit.partNumber}"`);
  }
  const [schPkg, catPkg] = [normalizePackageToken(comp.footprint), normalizePackageToken(chosen.packageName)];
  if (schPkg && catPkg && !schPkg.includes(catPkg) && !catPkg.includes(schPkg)) conflicts.push(`PACKAGE_CONFLICT: schematic="${comp.footprint}" vs catalog="${chosen.packageName}"`);
  return {
    lcscId: chosen.lcscId ?? comp.lcscId, manufacturer: chosen.manufacturer ?? comp.manufacturer,
    fullMpn: chosen.partNumber || comp.partNumber || undefined, packageName: chosen.packageName ?? comp.footprint,
    datasheetUrl: chosen.datasheetUrl ?? comp.datasheetUrl, matchConfidence,
    eligibleForMandatoryRules: (matchConfidence === 'exact_lcsc' || matchConfidence === 'exact_mpn') && conflicts.length === 0,
    conflicts, candidateCount: candidates.length,
  };
}

/** Deterministically parse an operating voltage range from official EasyEDA Pro CLI device attributes. */
export function parseVoltageRangeFromDeviceText(text: string): { min: number; max: number } | null {
  const m = text.replace(/\s+/g, ' ').trim().match(/(\d+(?:\.\d+)?)\s*V?\s*(?:~|～|-|to)\s*(\d+(?:\.\d+)?)\s*V(?=$|[\s,;/)（(，。])/i);
  if (!m) return null;
  const [min, max] = [Number(m[1]), Number(m[2])];
  return Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > min && max <= 100 ? { min, max } : null;
}

export function deriveFamilyPartRegex(partNumber: string): string {
  const clean = partNumber.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!clean) return '^CUSTOM$';
  return `^${(clean.match(/^([A-Z]{2,6}\d{2,5}[A-Z]?)/)?.[1] ?? clean.slice(0, 12)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
}
