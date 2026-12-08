// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertNoSymlinksRecursive } from './pathGuard.ts';

/**
 * Computes a deterministic SHA-256 digest of a single regular file (rejecting symlinks/directories).
 */
export function computeFileHash(filePath: string): string {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Security error: symbolic link / junction is not allowed: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Expected a regular file: ${filePath}`);
  }
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

export function verifyFileUnchanged(
  filePath: string,
  expectedHash: string,
): { unchanged: boolean; currentHash: string } {
  const currentHash = computeFileHash(filePath);
  return {
    unchanged: currentHash === expectedHash,
    currentHash,
  };
}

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
