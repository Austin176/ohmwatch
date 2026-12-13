// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface PathGuardOptions {
  /** Trusted project roots configured by the operator (never model-controlled). */
  allowedRoots?: string[];
  /** Set false only for explicit internal tests that do not configure allowedRoots. Default true. */
  enforceAllowedRoots?: boolean;
}

/** Strips Windows local-drive verbatim prefix (`\\?\C:\...` -> `C:\...`), never UNC or device paths. */
export function stripWinLocalVerbatimPrefix(p: string): string {
  const trimmed = p.trim();
  if (process.platform !== 'win32') return trimmed;
  const m = /^\\\\\?\\([a-zA-Z]:[\\/].*)$/.exec(trimmed);
  return m ? m[1] : trimmed;
}

export function stripWinExtendedPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

export function isUncPath(p: string): boolean {
  return /^(\\\\|\/\/)[^\\/]/.test(stripWinLocalVerbatimPrefix(p));
}

function normalizeForCompare(p: string): string {
  const r = stripWinExtendedPrefix(resolve(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function isSameOrInside(parentDir: string, childPath: string): boolean {
  const p = normalizeForCompare(parentDir);
  const c = normalizeForCompare(childPath);
  if (p === c) return true;
  const rel = relative(p, c);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  return !(/^[a-zA-Z]:/.test(rel) || rel.startsWith(sep) || rel.startsWith('/') || rel.startsWith('\\'));
}

/** Walks `rootDir` without following links, rejecting symlinks/junctions/non-regular files, and returns regular file paths. */
export function collectRegularFilesNoSymlinks(rootDir: string): string[] {
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) throw new Error(`Security error: symbolic link / junction is not allowed: ${rootDir}`);
  if (!rootStat.isDirectory()) throw new Error(`Expected a project directory: ${rootDir}`);

  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      const st = lstatSync(full);
      if (entry.isSymbolicLink() || st.isSymbolicLink()) {
        throw new Error(`Security error: symbolic link / junction detected inside project: ${full}`);
      }
      if (st.isDirectory()) stack.push(full);
      else if (st.isFile()) files.push(full);
      else throw new Error(`Security error: unsupported non-regular file inside project: ${full}`);
    }
  }
  return files;
}

export function assertNoSymlinksRecursive(rootDir: string): void {
  collectRegularFilesNoSymlinks(rootDir);
}

/** Precedence: explicit options.allowedRoots > env OHMWATCH_ALLOWED_ROOTS > [process.cwd()]. */
export function getTrustedProjectRoots(explicitRoots?: string[]): string[] {
  const rawRoots = explicitRoots?.length
    ? explicitRoots
    : process.env.OHMWATCH_ALLOWED_ROOTS
      ? process.env.OHMWATCH_ALLOWED_ROOTS.split(delimiter).map((s) => s.trim()).filter(Boolean)
      : [process.cwd()];

  return rawRoots.map((r) => {
    if (!r || r.includes('\0')) throw new Error(`Security error: invalid allowed root: ${r}`);
    const abs = resolve(stripWinLocalVerbatimPrefix(r));
    if (!existsSync(abs)) throw new Error(`Security error: configured allowed root does not exist: ${abs}`);
    if (lstatSync(abs).isSymbolicLink()) {
      throw new Error(`Security error: configured allowed root cannot be a symbolic link / junction: ${abs}`);
    }
    return stripWinExtendedPrefix(realpathSync(abs));
  });
}

function assertNoSymlinkAncestors(absTarget: string, matchedRoot: string): void {
  const targetNorm = normalizeForCompare(matchedRoot);
  for (let cur = absTarget; ; ) {
    if (lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Security error: symbolic link / junction is not allowed in path: ${cur}`);
    }
    if (normalizeForCompare(cur) === targetNorm) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export function resolveTrustedProjectPath(
  inputPath: string,
  options?: PathGuardOptions,
): { realPath: string; matchedRoot: string } {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new Error('Security error [INVALID_PATH]: projectPath must be a non-empty string.');
  }
  const trimmed = inputPath.trim();
  if (trimmed.includes('\0')) throw new Error('Security error [INVALID_PATH]: projectPath contains null byte.');
  const normalized = stripWinLocalVerbatimPrefix(trimmed);
  if (isUncPath(normalized)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: UNC network paths are not allowed: ${trimmed}`);
  }

  const abs = resolve(normalized);
  if (!existsSync(abs)) throw new Error(`Project path does not exist: ${abs}`);
  if (lstatSync(abs).isSymbolicLink()) {
    throw new Error(`Security error [SYMLINK_REJECTED]: symbolic link / junction is not allowed: ${abs}`);
  }

  const realPath = stripWinExtendedPrefix(realpathSync(abs));
  if (!(options?.enforceAllowedRoots ?? true)) return { realPath, matchedRoot: dirname(realPath) };

  const matchedRoot = getTrustedProjectRoots(options?.allowedRoots).find((root) => isSameOrInside(root, realPath));
  if (!matchedRoot) {
    throw new Error(
      `Security error [PATH_OUTSIDE_ALLOWED_ROOT]: path (${realPath}) is outside operator-configured allowed roots.`,
    );
  }
  if (isSameOrInside(matchedRoot, abs)) assertNoSymlinkAncestors(abs, matchedRoot);
  return { realPath, matchedRoot };
}

export function getDefaultOhmWatchTmpDir(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA?.trim();
    return resolve(join(local && isAbsolute(local) ? local : join(homedir(), 'AppData', 'Local'), 'OhmWatch', 'tmp'));
  }
  if (process.platform === 'darwin') return resolve(join(homedir(), 'Library', 'Caches', 'OhmWatch', 'tmp'));
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  return resolve(join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.cache'), 'ohmwatch', 'tmp'));
}

export function resolveSafeWorkspaceRoot(sourceReal: string, baseTmpDir?: string): string {
  const rawBase = baseTmpDir || process.env.OHMWATCH_TMP_DIR || getDefaultOhmWatchTmpDir();
  if (typeof rawBase !== 'string' || !rawBase.trim() || rawBase.includes('\0')) {
    throw new Error('Security error [INVALID_WORKSPACE_ROOT]: workspace root must be a valid path.');
  }
  const normalizedBase = stripWinLocalVerbatimPrefix(rawBase);
  if (isUncPath(normalizedBase)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: workspace root cannot be a UNC path: ${rawBase}`);
  }
  const baseTmp = stripWinExtendedPrefix(resolve(normalizedBase));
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

export function sameCanonicalPath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}
