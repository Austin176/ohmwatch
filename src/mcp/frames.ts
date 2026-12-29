import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';

export const MAX_FRAME = 1024 * 1024;
const MAX_FIELD = 128 * 1024;
const PAGE = 48 * 1024;

export function validFields(input: unknown, depth = 0): boolean {
  if (depth > 48) return false;
  if (typeof input === 'string') return Buffer.byteLength(input) <= MAX_FIELD;
  return !input || typeof input !== 'object' || Object.entries(input).every(([key, value]) =>
    Buffer.byteLength(key) <= MAX_FIELD && validFields(value, depth + 1));
}

// Discard the rest of an oversized line before accepting another request.
export async function* readFrames(input: AsyncIterable<Uint8Array>) {
  const frame = Buffer.allocUnsafe(MAX_FRAME);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  function decode() {
    if (size > MAX_FRAME) return null;
    try { return decoder.decode(frame.subarray(0, size)); } catch { return null; }
  }
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (size + end - start <= MAX_FRAME) frame.set(chunk.subarray(start, end), size);
      size += end - start;
      if (newline < 0) break;
      yield decode();
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield decode();
}

export async function writeFrame(output: Writable, response: unknown) {
  const json = JSON.stringify(response);
  const line = Buffer.byteLength(json) <= MAX_FRAME ? json :
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Response exceeds frame limit' } });
  if (!output.write(line + '\n')) await once(output, 'drain');
}

// Connection-local snapshot. Continuations never repeat a tool or its side effects.
// Split bytes, including large strings, with explicit encoding and exact offsets.
export class CursorExpired extends Error {
  readonly code = 'CURSOR_EXPIRED';
}

// Up to 16 active snapshots per connection, still capped at 64 MiB total.
export class ToolPages {
  private readonly expired = new Set<string>();
  private retained = 0;
  private readonly pages = new Map<string, { name: string; bytes: Buffer; offset: number }>();
  start(name: string, value: unknown) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(JSON.stringify(json)) <= MAX_FRAME / 2) return json;
    if (Buffer.byteLength(json) > 16 * MAX_FRAME) throw new Error('Tool output exceeds snapshot limit. Narrow the query.');
    return this.page(name, Buffer.from(json), 0);
  }
  next(name: string, token: string) {
    if (this.expired.has(token)) throw new CursorExpired('CURSOR_EXPIRED: retry the original query.');
    const saved = this.pages.get(token);
    if (!saved || saved.name !== name) throw new Error('Invalid or expired continuation.');
    this.pages.delete(token);
    this.retained -= saved.bytes.length;
    return this.page(name, saved.bytes, saved.offset);
  }
  private page(name: string, bytes: Buffer, offset: number) {
    const end = Math.min(bytes.length, offset + PAGE);
    const next = end < bytes.length ? randomUUID() : null;
    if (next) {
      while (this.pages.size >= 16 || this.retained + bytes.length > 64 * MAX_FRAME) {
        const oldest = this.pages.keys().next().value!;
        this.retained -= this.pages.get(oldest)!.bytes.length;
        this.pages.delete(oldest);
        this.expired.add(oldest);
        if (this.expired.size > 256) this.expired.delete(this.expired.values().next().value!);
      }
      this.retained += bytes.length;
      this.pages.set(next, { name, bytes, offset: end });
    }
    return JSON.stringify({ tool: name, encoding: 'base64-json-utf8', total: bytes.length,
      offset, truncated: !!next, next, data: bytes.subarray(offset, end).toString('base64') });
  }
}
