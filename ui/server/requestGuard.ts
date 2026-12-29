// SPDX-License-Identifier: AGPL-3.0-only
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve, win32 } from 'node:path';
import { isSameOrInside, isUncPath, sameCanonicalPath, stripWinLocalVerbatimPrefix } from '../../src/security/pathGuard.ts';
import { dirname, extname, isAbsolute } from 'node:path';

export class HttpInputError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  constructor(status: number, message: string, errorCode?: string) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

export const SESSION_TOKEN_HEADER = 'x-ohmwatch-token';

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** Verify per-launch session token on all /api/* routes except /api/health probe and CORS preflight. */
export function checkSessionToken(
  headers: IncomingHttpHeaders,
  url: URL,
  method: string | undefined,
  expectedToken: string,
): string | null {
  if (method === 'OPTIONS') return null;
  if (!url.pathname.startsWith('/api/')) return null;
  if (method === 'GET' && url.pathname === '/api/health') return null;

  const headerVal = headers[SESSION_TOKEN_HEADER];
  const headerToken = typeof headerVal === 'string' ? headerVal.trim() : '';
  if (headerToken && timingSafeTokenEqual(headerToken, expectedToken)) return null;

  const allowQueryToken =
    method === 'GET' &&
    (url.pathname === '/api/image' || url.pathname.startsWith('/api/datasheet/pdf/'));
  if (allowQueryToken) {
    const queryToken = url.searchParams.get('token')?.trim() ?? '';
    if (queryToken && timingSafeTokenEqual(queryToken, expectedToken)) return null;
  }

  return 'Missing or invalid session token';
}

export function getAllowedViewerParentOrigins(port: number): string[] {
  return [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ];
}

export function resolveViewerParentOrigin(requested: string | null | undefined, port: number): string {
  const allowed = new Set(getAllowedViewerParentOrigins(port));
  const candidate = requested?.trim() ?? '';
  if (candidate && allowed.has(candidate)) return candidate;
  return `http://127.0.0.1:${port}`;
}

export function getBoundedLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  if (!map.has(key)) return undefined;
  const val = map.get(key)!;
  map.delete(key);
  map.set(key, val);
  return val;
}

export function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): K[] {
  const limit = Math.max(1, Math.floor(maxEntries));
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  const evicted: K[] = [];
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

/** The local server is privileged. Do not expose it to arbitrary websites or DNS rebinding. */
function isFocusOrigin(origin: string): boolean {
  if (origin === 'null') return true;
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
  return url.protocol === 'https:' && !url.port && /^(?:[a-z0-9-]+\.)+(?:lceda\.cn|easyeda\.com)$/.test(url.hostname);
}

export function checkLocalRequest(headers: IncomingHttpHeaders, port: number, method?: string, focus = false): string | null {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set(getAllowedViewerParentOrigins(port));
  if (!headers.host || !hosts.has(headers.host.toLowerCase())) return 'Untrusted Host';
  if (headers.origin && !origins.has(headers.origin) && !(focus && isFocusOrigin(headers.origin))) return 'Untrusted Origin';
  if (!headers.origin && headers['sec-fetch-site'] === 'cross-site') return 'Cross-site request blocked';
  if (method === 'POST' && headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return 'Expected application/json';
  return null;
}

// 25 MiB PDFs become ~33.4 MiB base64, plus metadata; bound actual bytes, not only Content-Length.
export async function readBoundedJson<T>(req: IncomingMessage, maxBytes = 36 * 1024 * 1024): Promise<T> {
  const length = Number(req.headers['content-length'] ?? 0);
  if (length > maxBytes) { req.resume(); throw new HttpInputError(413, 'Request body too large'); }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > maxBytes) { req.resume(); throw new HttpInputError(413, 'Request body too large'); }
    chunks.push(buf);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object');
    return parsed as T;
  } catch { throw new HttpInputError(400, 'Invalid JSON object'); }
}

/** Check real filesystem containment, not just a string prefix. */
export function existingPathWithin(target: string, root: string): boolean {
  try { return isSameOrInside(realpathSync(root), realpathSync(target)); }
  catch { return false; }
}

/** Only registered, regular assets may be served; reject link replacement. */
export function registeredFilePath(target: string, registered: ReadonlyMap<string, string>): string | null {
  const path = resolve(target);
  const expected = registered.get(path);
  if (!expected) return null;
  try {
    if (!lstatSync(path).isFile()) return null;
    const actual = realpathSync(path);
    return sameCanonicalPath(actual, expected) ? actual : null;
  } catch { return null; }
}

/** A structured opener invocation: never pass a URL through cmd.exe or a shell. */
export function githubOpenCommand(raw: string, platform = process.platform): { executable: string; args: string[] } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return null;
    if (platform === 'win32') return { executable: 'explorer.exe', args: [url.href] };
    return { executable: platform === 'darwin' ? 'open' : 'xdg-open', args: [url.href] };
  } catch { return null; }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:')) {
    return true;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

/** Open a public HTTPS link (GitHub, official datasheets) via a structured OS opener, never a shell. */
export function safePublicHttpsOpenCommand(
  raw: string,
  platform = process.platform,
): { executable: string; args: string[] } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (isPrivateOrLocalHost(url.hostname)) return null;
    if (platform === 'win32') return { executable: 'explorer.exe', args: [url.href] };
    return { executable: platform === 'darwin' ? 'open' : 'xdg-open', args: [url.href] };
  } catch {
    return null;
  }
}

function cleanLocalTargetPath(targetPath: string, platform = process.platform): string | null {
  if (typeof targetPath !== 'string') return null;
  const trimmed = targetPath.trim();
  if (!trimmed || /[\0\r\n"]/.test(trimmed)) return null;
  // Normalize a local-drive verbatim prefix independently of the host OS.
  // The command builder accepts an explicit platform for cross-platform tests
  // and desktop handoff, so relying on process.platform here rejects valid
  // Windows paths when exercised from Linux CI.
  const localVerbatim = /^\\\\\?\\([a-zA-Z]:[\\/].*)$/.exec(trimmed);
  const stripped = localVerbatim?.[1] ?? stripWinLocalVerbatimPrefix(trimmed);
  if (!stripped || /[\0\r\n"]/.test(stripped) || isUncPath(stripped)) return null;
  return platform === 'win32' ? win32.resolve(stripped) : resolve(stripped);
}

/** Structured OS command to reveal a file or open a directory in the native file manager. */
export function buildFileManagerOpenCommand(
  targetPath: string,
  isFile: boolean,
  platform = process.platform,
): { executable: string; args: string[]; windowsVerbatimArguments?: boolean } | null {
  const resolved = cleanLocalTargetPath(targetPath, platform);
  if (!resolved) return null;
  if (platform === 'win32') {
    return {
      executable: 'explorer.exe',
      args: [isFile ? `/select,"${resolved}"` : `"${resolved}"`],
      windowsVerbatimArguments: true,
    };
  }
  if (platform === 'darwin') {
    return { executable: 'open', args: isFile ? ['-R', resolved] : [resolved] };
  }
  return { executable: 'xdg-open', args: [isFile ? dirname(resolved) : resolved] };
}

/** Structured OS command to open a local file (e.g. PDF or MSI installer) in its default system app. */
export function buildDefaultAppOpenCommand(
  targetPath: string,
  platform = process.platform,
): { executable: string; args: string[]; windowsVerbatimArguments?: boolean } | null {
  const resolved = cleanLocalTargetPath(targetPath, platform);
  if (!resolved) return null;
  if (platform === 'win32') {
    return {
      executable: 'explorer.exe',
      args: [`"${resolved}"`],
      windowsVerbatimArguments: true,
    };
  }
  if (platform === 'darwin') return { executable: 'open', args: [resolved] };
  return { executable: 'xdg-open', args: [resolved] };
}

/** Validate a user-chosen local "Save As" destination path before writing. */
export function isSafeLocalWritePath(
  rawPath: string,
  allowedExts: readonly string[],
): { ok: true; resolved: string } | { ok: false; error: string } {
  const cleaned = cleanLocalTargetPath(rawPath);
  if (!cleaned) return { ok: false, error: '目标保存路径无效或包含非法字符' };
  if (!isAbsolute(rawPath.trim())) return { ok: false, error: '保存路径必须为绝对路径' };
  const ext = extname(cleaned).toLowerCase();
  const normalizedAllowed = new Set(allowedExts.map((e) => e.toLowerCase()));
  if (!normalizedAllowed.has(ext)) {
    return { ok: false, error: `不支持的保存文件扩展名：${ext || '(无)'}` };
  }
  const parent = dirname(cleaned);
  try {
    const pst = lstatSync(parent);
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      return { ok: false, error: '目标保存目录无效或为符号链接' };
    }
  } catch {
    return { ok: false, error: '目标保存目录不存在' };
  }
  try {
    const tst = lstatSync(cleaned);
    if (tst.isSymbolicLink() || !tst.isFile()) {
      return { ok: false, error: '目标位置不是可覆盖的普通文件' };
    }
  } catch {
    // Target does not exist yet — safe to create.
  }
  return { ok: true, resolved: cleaned };
}

export function parseSemver(raw: unknown) {
  if (typeof raw !== 'string') return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(raw);
  if (!match) return null;
  const pre = match[4]?.split('.') ?? [];
  if (pre.some(id => /^0\d+$/.test(id))) return null;
  return { core: match.slice(1, 4), pre };
}

// Compare numeric identifiers as decimal strings to avoid rounding large versions.
function compareIdentifier(a: string, b: string) {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  if (numericA && a.length !== b.length) return a.length - b.length;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) throw new RangeError('Invalid semantic version');
  for (let i = 0; i < 3; i++) {
    const diff = compareIdentifier(left.core[i]!, right.core[i]!);
    if (diff) return diff;
  }
  if (!left.pre.length || !right.pre.length) return Number(!left.pre.length) - Number(!right.pre.length);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const diff = compareIdentifier(left.pre[i]!, right.pre[i]!);
    if (diff) return diff;
  }
  return left.pre.length - right.pre.length;
}

/** Parse a SHA256SUMS.txt payload into a lowercase filename -> lowercase sha256 map. */
export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const hash = m[1]!.toLowerCase();
    const file = m[2]!.trim().replace(/^.*[\\/]/, '').toLowerCase();
    if (file) out.set(file, hash);
  }
  return out;
}
