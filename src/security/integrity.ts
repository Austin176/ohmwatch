import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertNoSymlinksRecursive } from './pathGuard.ts';

/**
 * Computes a deterministic SHA-256 content digest of all regular files in `rootDir`.
 * Encodes sorted POSIX relative path + byte length + file contents unambiguously with NUL separators.
 * Does NOT rely on file modification timestamps (mtime).
 */
export function computeDirectoryHash(rootDir: string): string {
  assertNoSymlinksRecursive(rootDir);

  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        files.push(full);
      }
    }
  };
  walk(rootDir);

  const normalized = files
    .map((abs) => ({
      abs,
      rel: relative(rootDir, abs).split(sep).join('/'),
    }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash('sha256');
  for (const f of normalized) {
    const buf = readFileSync(f.abs);
    hash.update(f.rel, 'utf-8');
    hash.update('\0');
    hash.update(String(buf.byteLength), 'utf-8');
    hash.update('\0');
    hash.update(buf);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function verifyDirectoryUnchanged(
  rootDir: string,
  expectedHash: string,
): { unchanged: boolean; currentHash: string } {
  const currentHash = computeDirectoryHash(rootDir);
  return {
    unchanged: currentHash === expectedHash,
    currentHash,
  };
}
