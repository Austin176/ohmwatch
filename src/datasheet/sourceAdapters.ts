// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { lookupDevicesWithStatus, type CliDeviceInfo, type CliDeviceLookupOptions } from './cliDeviceLookup.ts';

export type KnowledgeSourceId =
  | 'verified_local_knowledge' | 'lceda_cli' | 'user_local_pdf' | 'project_cached_datasheet'
  | 'official_datasheet_url' | 'ti_product_api' | 'digikey_product_api' | 'manufacturer_errata' | 'ibis_spice_model';

export interface PublicDeviceQuery {
  lcscId?: string; manufacturer?: string; partNumber?: string; datasheetUrl?: string; localPdfPath?: string;
}

export interface FetchedDocumentArtifact {
  source: KnowledgeSourceId; sourceUrl?: string; localPath?: string;
  mimeType: 'application/pdf' | 'text/plain' | 'text/html' | 'application/json';
  sha256: string; buffer?: Buffer; textContent?: string; fetchedAt: string; cached: boolean;
}

export interface SourceAdapterLookupResult {
  source: KnowledgeSourceId; status: 'ok' | 'not_found' | 'offline' | 'rate_limited' | 'error' | 'disabled';
  candidates: CliDeviceInfo[]; document?: FetchedDocumentArtifact; warnings: string[]; latencyMs: number;
}

export interface DeviceKnowledgeSourceAdapter {
  readonly id: KnowledgeSourceId; readonly priority: number; readonly requiresNetwork: boolean;
  lookup(query: PublicDeviceQuery, options?: SourceFetchOptions): Promise<SourceAdapterLookupResult>;
}

export interface SourceFetchOptions {
  offlineOnly?: boolean; timeoutMs?: number; deadlineAtMs?: number; signal?: AbortSignal;
  maxConcurrentRequests?: number; maxBytes?: number; rateLimitMinIntervalMs?: number;
  cliOptions?: CliDeviceLookupOptions; fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000, DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024, DEFAULT_RATE_LIMIT_MS = 250;
const BUDGET_MSG = '外网检索时间预算已耗尽或请求已取消。';

const makeResult = (
  source: KnowledgeSourceId, t0: number, status: SourceAdapterLookupResult['status'],
  extra?: Partial<Pick<SourceAdapterLookupResult, 'candidates' | 'document' | 'warnings'>>,
): SourceAdapterLookupResult => ({
  source, status, candidates: extra?.candidates ?? [], ...(extra?.document ? { document: extra.document } : {}),
  warnings: extra?.warnings ?? [], latencyMs: Date.now() - t0,
});

/** Strips private paths/excess text from external lookup queries. */
export function sanitizePublicDeviceQuery(query: PublicDeviceQuery): PublicDeviceQuery {
  const clean = (v?: string, maxLen = 80) =>
    v?.replace(/[A-Za-z]:\\[^\s]+/g, '').replace(/\/(?:Users|home|root|var|tmp|etc|mnt)\/[^\s]+/g, '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen) || undefined;
  const lcscRaw = clean(query.lcscId, 20)?.toUpperCase(), mfr = clean(query.manufacturer, 64), pn = clean(query.partNumber, 64);
  return {
    ...(lcscRaw && /^C\d+$/.test(lcscRaw) ? { lcscId: lcscRaw } : {}),
    ...(mfr ? { manufacturer: mfr } : {}), ...(pn ? { partNumber: pn } : {}),
    ...(query.datasheetUrl ? { datasheetUrl: query.datasheetUrl.trim() } : {}),
    ...(query.localPdfPath ? { localPdfPath: query.localPdfPath } : {}),
  };
}

/** SSRF guard for external datasheet URLs: allows only http(s) to public hosts. */
export function assertSafeExternalDatasheetUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl.trim()); } catch { throw new Error(`Invalid datasheet URL: ${rawUrl}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error(`Blocked non-public host: ${host}`);
  if (isIP(host) && /^(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[0-1])\.|fc|fd|fe80)/.test(host)) throw new Error(`Blocked private IP address: ${host}`);
  return parsed;
}

export function extractPdfUrlFromHtmlPage(html: string, baseUrl: string): string | null {
  if (!html) return null;
  const decoded = html.replace(/&amp;/gi, '&');
  const candidates = [
    ...Array.from(decoded.matchAll(/https?:\/\/[^"'\s<>\\]+\.pdf(?:[?#][^"'\s<>\\]*)?/gi), (m) => m[0]),
    ...Array.from(decoded.matchAll(/(?:href|src|data|url)\s*[:=]\s*["']([^"'\s<>]+\.pdf(?:[?#][^"'\s<>]*)?)["']/gi), (m) => m[1]),
  ];
  for (const raw of candidates) {
    try {
      const resolved = new URL(raw, baseUrl);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') { resolved.hash = ''; return resolved.toString(); }
    } catch { /* ignore */ }
  }
  return null;
}

export const sha256Buffer = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

async function readResponseBodyLimited(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('DATASHEET_RESPONSE_TOO_LARGE');
    return buf;
  }
  const reader = response.body.getReader(), chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); throw new Error('DATASHEET_RESPONSE_TOO_LARGE'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total);
}

/** Adapter 1: User-provided local PDF (offline-capable, zero network). */
export class UserLocalPdfAdapter implements DeviceKnowledgeSourceAdapter {
  readonly id: KnowledgeSourceId = 'user_local_pdf'; readonly priority = 10; readonly requiresNetwork = false;

  async lookup(query: PublicDeviceQuery, options?: SourceFetchOptions): Promise<SourceAdapterLookupResult> {
    const t0 = Date.now();
    if (!query.localPdfPath) return makeResult(this.id, t0, 'not_found');
    const fullPath = resolve(query.localPdfPath);
    if (!existsSync(fullPath)) return makeResult(this.id, t0, 'error', { warnings: [`本地 PDF 不存在：${query.localPdfPath}`] });
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_PDF_BYTES, buf = readFileSync(fullPath);
    if (buf.length > maxBytes) return makeResult(this.id, t0, 'error', { warnings: [`本地 PDF 超过大小上限 (${buf.length} > ${maxBytes} bytes)`] });
    const isText = /\.(?:txt|md)$/i.test(fullPath);
    return makeResult(this.id, t0, 'ok', {
      document: { source: this.id, localPath: fullPath, mimeType: isText ? 'text/plain' : 'application/pdf', sha256: sha256Buffer(buf), buffer: buf, ...(isText ? { textContent: buf.toString('utf-8') } : {}), fetchedAt: new Date().toISOString(), cached: true },
    });
  }
}

/** Adapter 2: Official LCSC / EasyEDA Pro CLI lookup. */
export class LcedaCliSourceAdapter implements DeviceKnowledgeSourceAdapter {
  readonly id: KnowledgeSourceId = 'lceda_cli'; readonly priority = 20; readonly requiresNetwork = true;

  async lookup(query: PublicDeviceQuery, options?: SourceFetchOptions): Promise<SourceAdapterLookupResult> {
    const t0 = Date.now();
    if (options?.signal?.aborted || (options?.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs)) return makeResult(this.id, t0, 'offline', { warnings: [BUDGET_MSG] });
    const clean = sanitizePublicDeviceQuery(query);
    if (!clean.lcscId && !clean.partNumber) return makeResult(this.id, t0, 'not_found');
    const res = await lookupDevicesWithStatus([{ lcscId: clean.lcscId, partNumber: clean.partNumber }], {
      ...options?.cliOptions, offlineOnly: options?.offlineOnly ?? options?.cliOptions?.offlineOnly, timeoutMs: options?.timeoutMs ?? options?.cliOptions?.timeoutMs,
    });
    const status = res.status === 'offline' ? 'offline' : res.status === 'error' ? 'error' : res.results.length ? 'ok' : 'not_found';
    return makeResult(this.id, t0, status, { candidates: res.results, warnings: res.warnings });
  }
}

/** Adapter 3: Official Datasheet URL fetcher with timeout, rate-limit, SSRF guard, and HTML->PDF resolution. */
export class OfficialDatasheetUrlAdapter implements DeviceKnowledgeSourceAdapter {
  readonly id: KnowledgeSourceId = 'official_datasheet_url'; readonly priority = 30; readonly requiresNetwork = true;
  private lastRequestMs = 0;

  async lookup(query: PublicDeviceQuery, options?: SourceFetchOptions): Promise<SourceAdapterLookupResult> {
    const t0 = Date.now();
    if (!query.datasheetUrl) return makeResult(this.id, t0, 'not_found');
    if (options?.offlineOnly) return makeResult(this.id, t0, 'offline', { warnings: ['离线模式已跳过外部 Datasheet URL 下载。'] });
    const expired = () => options?.signal?.aborted || (options?.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs);
    if (expired()) return makeResult(this.id, t0, 'offline', { warnings: [BUDGET_MSG] });

    const minInt = options?.rateLimitMinIntervalMs ?? DEFAULT_RATE_LIMIT_MS, elapsed = Date.now() - this.lastRequestMs;
    if (this.lastRequestMs > 0 && elapsed < minInt) await new Promise((r) => setTimeout(r, minInt - elapsed));
    this.lastRequestMs = Date.now();
    if (expired()) return makeResult(this.id, t0, 'offline', { warnings: [BUDGET_MSG] });

    const remMs = options?.deadlineAtMs !== undefined ? options.deadlineAtMs - Date.now() : Number.POSITIVE_INFINITY;
    const timeoutMs = Math.max(1, Math.min(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, remMs));
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_PDF_BYTES, fetchFn = options?.fetchImpl ?? fetch;

    try {
      let targetUrl = assertSafeExternalDatasheetUrl(query.datasheetUrl).toString();
      const first = await this.fetchWithTimeout(fetchFn, targetUrl, timeoutMs, maxBytes, options?.signal);
      if (!first.response.ok) return makeResult(this.id, t0, first.response.status === 429 ? 'rate_limited' : 'error', { warnings: [`Datasheet URL 请求失败 (HTTP ${first.response.status}): ${targetUrl}`] });

      const ct = (first.response.headers.get('content-type') || '').toLowerCase();
      let buf = first.body;
      if (ct.includes('text/html') || buf.subarray(0, 20).toString('utf-8').trimStart().startsWith('<')) {
        const html = buf.toString('utf-8'), resolvedPdf = extractPdfUrlFromHtmlPage(html, targetUrl);
        if (!resolvedPdf) {
          return makeResult(this.id, t0, 'ok', {
            document: { source: this.id, sourceUrl: targetUrl, mimeType: 'text/html', sha256: sha256Buffer(buf), buffer: buf, textContent: html, fetchedAt: new Date().toISOString(), cached: false },
            warnings: ['目标链接返回 HTML 页面且未找到直接 PDF 链接，已回退为页面文本分析。'],
          });
        }
        targetUrl = assertSafeExternalDatasheetUrl(resolvedPdf).toString();
        const pdfFetch = await this.fetchWithTimeout(fetchFn, targetUrl, timeoutMs, maxBytes, options?.signal);
        if (!pdfFetch.response.ok) return makeResult(this.id, t0, pdfFetch.response.status === 429 ? 'rate_limited' : 'error', { warnings: [`解析后的 PDF 链接下载失败 (HTTP ${pdfFetch.response.status}): ${targetUrl}`] });
        buf = pdfFetch.body;
      }

      if (buf.length > maxBytes) return makeResult(this.id, t0, 'error', { warnings: [`下载的 Datasheet 超过大小限制 (${buf.length} > ${maxBytes} bytes)`] });
      const isPdf = buf.subarray(0, 5).toString('ascii') === '%PDF-';
      return makeResult(this.id, t0, 'ok', {
        document: { source: this.id, sourceUrl: targetUrl, mimeType: isPdf ? 'application/pdf' : 'text/plain', sha256: sha256Buffer(buf), buffer: buf, ...(isPdf ? {} : { textContent: buf.toString('utf-8') }), fetchedAt: new Date().toISOString(), cached: false },
      });
    } catch (err) {
      return makeResult(this.id, t0, 'error', { warnings: [`Datasheet 获取失败：${err instanceof Error ? err.message : String(err)}`] });
    }
  }

  private async fetchWithTimeout(fetchFn: typeof fetch, url: string, timeoutMs: number, maxBytes: number, externalSignal?: AbortSignal): Promise<{ response: Response; body: Buffer }> {
    const controller = new AbortController(), onAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) controller.abort(externalSignal.reason);
    else externalSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('EXTERNAL_REQUEST_TIMEOUT')), timeoutMs);
    try {
      const response = await fetchFn(url, { signal: controller.signal, headers: { 'User-Agent': 'OhmWatch/0.8 (Hardware Electrical Audit Engine)', Accept: 'application/pdf,text/html,text/plain,*/*' } });
      return { response, body: response.ok ? await readResponseBodyLimited(response, maxBytes) : Buffer.alloc(0) };
    } finally { clearTimeout(timer); externalSignal?.removeEventListener('abort', onAbort); }
  }
}
