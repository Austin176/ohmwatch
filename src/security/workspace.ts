// SPDX-License-Identifier: AGPL-3.0-only
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { computeDirectoryHash, verifyDirectoryUnchanged } from './integrity.ts';
import { getDefaultOhmWatchTmpDir, isSameOrInside, resolveSafeWorkspaceRoot, resolveTrustedProjectPath } from './pathGuard.ts';

export { computeDirectoryHash, computeFileHash, verifyDirectoryUnchanged, verifyFileUnchanged } from './integrity.ts';
export { assertNoSymlinksRecursive, getTrustedProjectRoots, isSameOrInside, resolveSafeWorkspaceRoot, resolveTrustedProjectPath } from './pathGuard.ts';

const OWNED_MARKER_FILE = '.ohmwatch-owned.json';
const OWNED_DIR_PREFIXES = ['ohmwatch-fix-', 'ohmwatch-stage-'] as const;

export interface WorkspaceCopyOptions {
  baseTmpDir?: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  expectedSourceHash?: string;
}

export interface IsolatedProjectCopy {
  containerDir: string;
  rootDir: string;
  eprj3File: string;
  sourceHash: string;
  copyHashBeforeManifestAlign: string;
  sourceVerifiedAfterCopy: boolean;
}

const normalizeCopyOptions = (opt?: string | WorkspaceCopyOptions): WorkspaceCopyOptions =>
  typeof opt === 'string' ? { baseTmpDir: opt } : opt ?? {};

function writeOwnedMarker(containerDir: string, kind: 'fix' | 'stage'): void {
  writeFileSync(
    join(containerDir, OWNED_MARKER_FILE),
    JSON.stringify({ owner: 'ohmwatch', kind, createdAt: new Date().toISOString(), pid: process.pid }, null, 2),
    'utf-8',
  );
}

const scratchDirs = new Set<string>();
export function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(prefix);
  scratchDirs.add(dir);
  return dir;
}

export function cleanupScratchDir(dir: string): void {
  if (!scratchDirs.has(dir)) return;
  rmSync(dir, { recursive: true, force: true });
  scratchDirs.delete(dir);
}

const stages = new Map<string, string>();
export function cleanupActiveStages(): void {
  for (const dir of scratchDirs) {
    try { cleanupScratchDir(dir); } catch { /* best effort on termination */ }
  }
  for (const [dir, base] of stages) {
    try { cleanupOwnedTempDir(dir, base); } catch { /* leave unverified paths alone */ }
  }
}

export function cleanupOwnedTempDir(containerDir: string, baseTmpDir?: string): void {
  function fail(msg: string): never { throw new Error(`Security error [UNOWNED_CLEANUP_REJECTED]: ${msg}`); }
  if (typeof containerDir !== 'string' || !containerDir.trim()) fail('containerDir must be a non-empty string.');
  const absContainer = resolve(containerDir);
  if (!existsSync(absContainer)) return;
  const st = lstatSync(absContainer);
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`target is not a regular directory: ${absContainer}`);

  const expectedBase = resolve(baseTmpDir || process.env.OHMWATCH_TMP_DIR || getDefaultOhmWatchTmpDir());
  const realBase = existsSync(expectedBase) ? realpathSync(expectedBase) : expectedBase;
  const realContainer = realpathSync(absContainer);
  if (!isSameOrInside(realBase, realContainer) || realBase.toLowerCase() === realContainer.toLowerCase()) {
    fail(`target (${realContainer}) is outside or equal to workspace root (${realBase}).`);
  }

  const dirName = basename(realContainer);
  if (!OWNED_DIR_PREFIXES.some((p) => dirName.startsWith(p))) {
    fail(`directory name (${dirName}) does not match OhmWatch temp prefix.`);
  }

  const markerPath = join(realContainer, OWNED_MARKER_FILE);
  if (!existsSync(markerPath) || lstatSync(markerPath).isSymbolicLink()) fail(`missing ownership marker inside ${realContainer}.`);
  let parsed: { owner?: string; kind?: string } | null = null;
  try {
    parsed = JSON.parse(readFileSync(markerPath, 'utf-8')) as { owner?: string; kind?: string };
  } catch {
    fail(`corrupted ownership marker inside ${realContainer}.`);
  }
  if (!parsed || parsed.owner !== 'ohmwatch' || (parsed.kind !== 'fix' && parsed.kind !== 'stage')) {
    fail(`invalid ownership marker inside ${realContainer}.`);
  }
  rmSync(realContainer, { recursive: true, force: true });
  stages.delete(absContainer);
}

export function createOwnedStageContainer(
  sourceReal: string,
  options?: string | WorkspaceCopyOptions,
): { containerDir: string; baseTmpDir: string } {
  const baseTmp = resolveSafeWorkspaceRoot(sourceReal, normalizeCopyOptions(options).baseTmpDir);
  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, 'ohmwatch-stage-'));
  writeOwnedMarker(containerDir, 'stage');
  stages.set(containerDir, baseTmp);
  return { containerDir, baseTmpDir: baseTmp };
}

function createIsolatedCopy(
  sourceRootDir: string,
  kind: 'stage' | 'fix',
  options?: string | WorkspaceCopyOptions,
): IsolatedProjectCopy {
  const opts = normalizeCopyOptions(options);
  const { realPath: sourceReal } = resolveTrustedProjectPath(sourceRootDir, {
    allowedRoots: opts.allowedRoots,
    enforceAllowedRoots: opts.enforceAllowedRoots ?? true,
  });
  const sourceHash = opts.expectedSourceHash ?? computeDirectoryHash(sourceReal);
  const baseTmp = resolveSafeWorkspaceRoot(sourceReal, opts.baseTmpDir);
  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, `ohmwatch-${kind}-`));
  writeOwnedMarker(containerDir, kind);
  if (kind === 'stage') stages.set(containerDir, baseTmp);

  const targetName = kind === 'fix' ? `fixed-${basename(sourceReal)}` : basename(sourceReal);
  const targetRoot = join(containerDir, targetName);
  cpSync(sourceReal, targetRoot, { recursive: true, verbatimSymlinks: true });

  const copyHash = computeDirectoryHash(targetRoot);
  if (copyHash !== sourceHash || !verifyDirectoryUnchanged(sourceReal, sourceHash).unchanged) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error('Security error [SOURCE_MODIFIED_DURING_COPY]: source directory changed or copy digest mismatch.');
  }

  const eprjFiles = readdirSync(targetRoot).filter((f) => f.toLowerCase().endsWith('.eprj3'));
  if (eprjFiles.length === 0) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error(`No .eprj3 manifest found inside ${kind === 'fix' ? 'copied' : 'staged'} project: ${targetRoot}`);
  }

  let eprj3File = join(targetRoot, eprjFiles[0]);
  if (kind === 'fix') {
    const newEprjPath = join(targetRoot, `${targetName}.eprj3`);
    const manifestObj = JSON.parse(readFileSync(eprj3File, 'utf-8')) as Record<string, unknown>;
    manifestObj.name = targetName;
    writeFileSync(newEprjPath, JSON.stringify(manifestObj, null, 2), 'utf-8');
    if (eprj3File !== newEprjPath && existsSync(eprj3File)) rmSync(eprj3File, { force: true });
    eprj3File = newEprjPath;
  }

  return {
    containerDir,
    rootDir: targetRoot,
    eprj3File,
    sourceHash,
    copyHashBeforeManifestAlign: copyHash,
    sourceVerifiedAfterCopy: true,
  };
}

export const createIsolatedStageCopy = (sourceRootDir: string, options?: string | WorkspaceCopyOptions): IsolatedProjectCopy =>
  createIsolatedCopy(sourceRootDir, 'stage', options);

export const createIsolatedProjectCopy = (sourceRootDir: string, options?: string | WorkspaceCopyOptions): IsolatedProjectCopy =>
  createIsolatedCopy(sourceRootDir, 'fix', options);
