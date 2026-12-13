// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { collectRegularFilesNoSymlinks } from './pathGuard.ts';

export function computeFileHash(filePath: string): string {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) throw new Error(`Security error: symbolic link / junction is not allowed: ${filePath}`);
  if (!st.isFile()) throw new Error(`Expected a regular file: ${filePath}`);
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function verifyFileUnchanged(filePath: string, expectedHash: string): { unchanged: boolean; currentHash: string } {
  const currentHash = computeFileHash(filePath);
  return { unchanged: currentHash === expectedHash, currentHash };
}

/** Deterministic SHA-256 over all regular files (sorted POSIX relative path + byte length + contents, NUL-delimited). */
export function computeDirectoryHash(rootDir: string): string {
  const files = collectRegularFilesNoSymlinks(rootDir)
    .map((abs) => ({ abs, rel: relative(rootDir, abs).split(sep).join('/') }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash('sha256');
  for (const f of files) {
    const buf = readFileSync(f.abs);
    hash.update(f.rel, 'utf-8').update('\0').update(String(buf.byteLength), 'utf-8').update('\0').update(buf).update('\0');
  }
  return hash.digest('hex');
}

export function verifyDirectoryUnchanged(rootDir: string, expectedHash: string): { unchanged: boolean; currentHash: string } {
  const currentHash = computeDirectoryHash(rootDir);
  return { unchanged: currentHash === expectedHash, currentHash };
}
