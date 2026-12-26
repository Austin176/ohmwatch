// SPDX-License-Identifier: AGPL-3.0-only
import { crc32 } from 'node:zlib';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Info-ZIP Unicode Path (0x7075) binds the replacement to the original bytes.
export function zipName(buffer: Buffer, offset: number, length: number, extraLength: number): string {
  const start = offset + 46, end = start + length, limit = end + extraLength;
  const raw = buffer.subarray(start, end);
  try {
    if (limit > buffer.length) throw new Error();
    if (buffer.readUInt16LE(offset + 8) & 0x800) return utf8.decode(raw);
    let unicode: string | undefined;
    for (let i = end; i < limit;) {
      const tag = buffer.readUInt16LE(i), size = buffer.readUInt16LE(i + 2);
      i += 4;
      if (i + size > limit) throw new Error();
      if (tag === 0x7075) {
        if (size <= 5 || buffer[i] !== 1 || buffer.readUInt32LE(i + 1) !== crc32(raw) || unicode !== undefined)
          throw new Error();
        unicode = utf8.decode(buffer.subarray(i + 5, i + size));
      }
      i += size;
    }
    if (unicode !== undefined) return unicode;
    if (raw.some(b => b >= 128)) throw new Error();
    return raw.toString('ascii');
  } catch {
    throw new Error('ZIP_FILENAME_ENCODING_UNKNOWN');
  }
}
