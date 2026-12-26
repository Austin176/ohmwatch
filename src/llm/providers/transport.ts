import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { assertResolvedEndpointNotPrivate, type DnsLookupFn } from '../providerConfig.ts';

// Keep the URL authority for Host, SNI and certificate checks. Never reuse a
// socket or resolve a second time between address validation and connect.
export async function checkedFetch(url: string, init: RequestInit, lookup?: DnsLookupFn, injected?: typeof fetch) {
  const target = new URL(url);
  const signal = init.signal ?? undefined;
  if (target.protocol === 'http:') {
    if (target.hostname !== '127.0.0.1') throw new TypeError('Only validated local models may use HTTP');
    return injected ? injected(url, init) : fetch(url, init);
  }
  const address = (!injected || lookup) ? await assertResolvedEndpointNotPrivate(target, lookup, signal) : undefined;
  signal?.throwIfAborted();
  if (injected) return injected(url, init);
  return new Promise<Response>((resolve, reject) => {
    const req = request(target, {
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)), signal,
      ...pinnedOptions(address!),
    }, res => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value !== undefined) headers.set(key, String(value));
      }
      const status = res.statusCode ?? 502;
      const empty = [204, 205, 304].includes(status);
      if (empty) res.resume();
      try {
        resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on('error', reject);
    req.end(init.body ?? undefined);
  });
}

export function pinnedOptions(address: string) {
  const family = isIP(address);
  if (!family) throw new TypeError('Missing verified address');
  return {
    agent: false as const, family, autoSelectFamily: false, rejectUnauthorized: true,
    lookup: (_host: string, _options: unknown, done: (err: null, address: string, family: number) => void) => done(null, address, family),
  };
}
