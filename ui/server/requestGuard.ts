// SPDX-License-Identifier: AGPL-3.0-only
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { isSameOrInside, sameCanonicalPath } from '../../src/security/pathGuard.ts';

export class HttpInputError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** The local server is privileged. Do not expose it to arbitrary websites or DNS rebinding. */
export function checkLocalRequest(headers: IncomingHttpHeaders, port: number, method?: string): string | null {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...Array.from(hosts, (host) => `http://${host}`),
    'http://localhost:5173', 'http://127.0.0.1:5173', 'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);
  if (!headers.host || !hosts.has(headers.host.toLowerCase())) return 'Untrusted Host';
  if (headers.origin && !origins.has(headers.origin)) return 'Untrusted Origin';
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
    if (platform === 'win32') return { executable: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url.href] };
    return { executable: platform === 'darwin' ? 'open' : 'xdg-open', args: [url.href] };
  } catch { return null; }
}
