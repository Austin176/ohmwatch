// SPDX-License-Identifier: AGPL-3.0-only
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

/** Conservative IPv4-only policy: no private, local, special-use or multicast routes. */
export function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a,b,c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
export function assertPublicDownloadUrl(raw: string): URL {
  const url = new URL(raw.trim());
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !host || !host.includes('.') || host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.home.arpa') || (isIP(host) && !isPublicIpv4(host))) {
    throw new Error('安全限制：仅允许标准端口的公开 HTTP(S) 规格书链接。');
  }
  url.hash = '';
  return url;
}

export interface PublicDownloadResult { url: string; contentType: string; body: Buffer }
export async function downloadPublicResource(rawUrl: string, options: { maxBytes: number; timeoutMs: number }): Promise<PublicDownloadResult> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0 || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('Invalid download limits');
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = assertPublicDownloadUrl(rawUrl);
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted();
    // DNS itself does not accept AbortSignal; race it and remove the listener on completion.
    const addresses = await new Promise<Awaited<ReturnType<typeof resolveAddresses>>>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      resolveAddresses(url.hostname).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
    if (!addresses.length || addresses.some(a => !isPublicIpv4(a.address))) throw new Error('安全限制：DNS 返回非公开 IPv4 地址。');
    const address = addresses[0].address;
    const response = await new Promise<{ location?: string; contentType: string; body: Buffer }>((resolve, reject) => {
      const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = transport(url, {
        signal, family: 4, agent: false,
        // Pin the checked address so the socket cannot perform a second DNS lookup.
        lookup: (_host, _opts, cb) => cb(null, address, 4),
        headers: { 'User-Agent': 'OhmWatch/0.7', Accept: 'application/pdf,text/html,*/*', 'Accept-Encoding': 'identity' },
      }, res => {
        res.on('error', reject);
        const status = res.statusCode ?? 0;
        if ([301,302,303,307,308].includes(status)) {
          const location = res.headers.location;
          if (!location) { reject(new Error('Redirect missing Location')); res.destroy(); return; }
          resolve({ location, contentType: '', body: Buffer.alloc(0) }); res.destroy(); return;
        }
        if (status < 200 || status >= 300) { reject(new Error(`HTTP ${status}`)); res.destroy(); return; }
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') { reject(new Error('Unsupported content encoding')); res.destroy(); return; }
        if (Number(res.headers['content-length'] ?? 0) > options.maxBytes) { reject(new Error('Download size limit exceeded')); res.destroy(); return; }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) { reject(new Error('Download size limit exceeded')); res.destroy(); return; }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ contentType: res.headers['content-type'] ?? '', body: Buffer.concat(chunks) }));
        res.on('aborted', () => reject(new Error('Download interrupted')));
      });
      req.on('error', reject); req.end();
    });
    if (!response.location) return { url: url.toString(), contentType: response.contentType, body: response.body };
    if (redirects === 5) throw new Error('Too many redirects');
    const next = assertPublicDownloadUrl(new URL(response.location, url).toString());
    if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('HTTPS downgrade blocked');
    url = next;
  }
  throw new Error('Too many redirects');
}
function resolveAddresses(host: string) { return lookup(host, { family: 4, all: true }); }
