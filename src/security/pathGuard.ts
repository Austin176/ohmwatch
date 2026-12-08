// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';

export interface PathGuardOptions {
  /** Trusted project roots configured by the operator (never model-controlled). */
  allowedRoots?: string[];
  /** Set false only for explicit internal tests that do not configure allowedRoots. Default true. */
  enforceAllowedRoots?: boolean;
}

function stripWinExtendedPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) {
    return '\\\\' + p.slice('\\\\?\\UNC\\'.length);
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice('\\\\?\\'.length);
  }
  return p;
}

export function isUncPath(p: string): boolean {
  const trimmed = p.trim();
  return /^(\\\\|\/\/)[^\\/]/.test(trimmed);
}

function normalizeForCompare(p: string): string {
  const resolved = stripWinExtendedPrefix(resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns true if `childPath` is identical to or strictly nested inside `parentDir`.
 * Handles Windows drive letters, case-insensitivity, UNC paths, and extended-length prefixes.
 */
export function isSameOrInside(parentDir: string, childPath: string): boolean {
  const normParent = normalizeForCompare(parentDir);
  const normChild = normalizeForCompare(childPath);
  if (normParent === normChild) return true;
  const rel = relative(normParent, normChild);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  // Different drive letter or UNC share on Windows yields an absolute path from path.relative()
  if (/^[a-zA-Z]:/.test(rel) || rel.startsWith(sep) || rel.startsWith('/') || rel.startsWith('\\')) {
    return false;
  }
  return true;
}

/**
 * Rejects symlinks, NTFS junctions, and non-regular files anywhere inside `rootDir`.
 * Never follows links during traversal.
 */
export function assertNoSymlinksRecursive(rootDir: string): void {
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Security error: symbolic link / junction is not allowed: ${rootDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Expected a project directory: ${rootDir}`);
  }

  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      const st = lstatSync(full);
      if (entry.isSymbolicLink() || st.isSymbolicLink()) {
        throw new Error(`Security error: symbolic link / junction detected inside project: ${full}`);
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (!st.isFile()) {
        throw new Error(`Security error: unsupported non-regular file inside project: ${full}`);
      }
    }
  }
}

/**
 * Resolves operator-configured trusted project roots.
 * Precedence: explicit options.allowedRoots > env OHMWATCH_ALLOWED_ROOTS > [process.cwd()].
 */
export function getTrustedProjectRoots(explicitRoots?: string[]): string[] {
  const rawRoots =
    explicitRoots && explicitRoots.length > 0
      ? explicitRoots
      : process.env.OHMWATCH_ALLOWED_ROOTS
        ? process.env.OHMWATCH_ALLOWED_ROOTS.split(delimiter)
            .map((s) => s.trim())
            .filter(Boolean)
        : [process.cwd()];

  const resolvedRoots: string[] = [];
  for (const r of rawRoots) {
    if (!r || r.includes('\0')) {
      throw new Error(`Security error: invalid allowed root: ${r}`);
    }
    const abs = resolve(r);
    if (!existsSync(abs)) {
      throw new Error(`Security error: configured allowed root does not exist: ${abs}`);
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`Security error: configured allowed root cannot be a symbolic link / junction: ${abs}`);
    }
    resolvedRoots.push(stripWinExtendedPrefix(realpathSync(abs)));
  }
  return resolvedRoots;
}

/**
 * Checks every path segment from `targetPath` up to `boundaryRoot` (inclusive of target)
 * to ensure no symlink or junction exists along the path.
 */
function assertNoSymlinkAncestors(absTarget: string, matchedRoot: string): void {
  let cur = absTarget;
  while (true) {
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Security error: symbolic link / junction is not allowed in path: ${cur}`);
    }
    if (normalizeForCompare(cur) === normalizeForCompare(matchedRoot)) {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Validates and resolves a project path (directory or .eprj3 file) against operator-configured
 * trusted roots, rejecting empty paths, null bytes, UNC paths, symlinks/junctions, and out-of-root traversal.
 */
export function resolveTrustedProjectPath(
  inputPath: string,
  options?: PathGuardOptions,
): { realPath: string; matchedRoot: string } {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new Error('Security error [INVALID_PATH]: projectPath must be a non-empty string.');
  }
  const trimmed = inputPath.trim();
  if (trimmed.includes('\0')) {
    throw new Error('Security error [INVALID_PATH]: projectPath contains null byte.');
  }
  if (isUncPath(trimmed)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: UNC network paths are not allowed: ${trimmed}`);
  }

  const abs = resolve(trimmed);
  if (!existsSync(abs)) {
    throw new Error(`Project path does not exist: ${abs}`);
  }

  const st = lstatSync(abs);
  if (st.isSymbolicLink()) {
    throw new Error(`Security error [SYMLINK_REJECTED]: symbolic link / junction is not allowed: ${abs}`);
  }

  const realPath = stripWinExtendedPrefix(realpathSync(abs));
  const enforce = options?.enforceAllowedRoots ?? true;
  if (!enforce) {
    return { realPath, matchedRoot: dirname(realPath) };
  }

  const allowedRoots = getTrustedProjectRoots(options?.allowedRoots);
  const matchedRoot = allowedRoots.find((root) => isSameOrInside(root, realPath));
  if (!matchedRoot) {
    throw new Error(
      `Security error [PATH_OUTSIDE_ALLOWED_ROOT]: path (${realPath}) is outside operator-configured allowed roots.`,
    );
  }

  // Also ensure the lexical path didn't traverse through a symlink/junction inside the allowed root
  if (isSameOrInside(matchedRoot, abs)) {
    assertNoSymlinkAncestors(abs, matchedRoot);
  }

  return { realPath, matchedRoot };
}

/**
 * Validates the dedicated temporary workspace root: must not be a symlink and must not
 * overlap (equal, ancestor, or descendant) with `sourceReal`.
 */
export function resolveSafeWorkspaceRoot(sourceReal: string, baseTmpDir?: string): string {
  const rawBase = baseTmpDir || process.env.OHMWATCH_TMP_DIR || join(process.cwd(), '.ohmwatch-tmp');
  if (typeof rawBase !== 'string' || !rawBase.trim() || rawBase.includes('\0')) {
    throw new Error('Security error [INVALID_WORKSPACE_ROOT]: workspace root must be a valid path.');
  }
  if (isUncPath(rawBase)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: workspace root cannot be a UNC path: ${rawBase}`);
  }
  const baseTmp = stripWinExtendedPrefix(resolve(rawBase));
  if (existsSync(baseTmp) && lstatSync(baseTmp).isSymbolicLink()) {
    throw new Error(`Security error [SYMLINK_REJECTED]: temporary workspace root cannot be a symbolic link / junction: ${baseTmp}`);
  }
  const baseTmpReal = existsSync(baseTmp) ? stripWinExtendedPrefix(realpathSync(baseTmp)) : baseTmp;
  if (isSameOrInside(sourceReal, baseTmpReal) || isSameOrInside(baseTmpReal, sourceReal)) {
    throw new Error(
      `Security error [OVERLAPPING_WORKSPACE]: workspace root (${baseTmpReal}) cannot overlap with source project (${sourceReal}).`,
    );
  }
  return baseTmpReal;
}
