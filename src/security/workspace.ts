// SPDX-License-Identifier: AGPL-3.0-only
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { computeDirectoryHash, verifyDirectoryUnchanged } from './integrity.ts';
import {
  assertNoSymlinksRecursive,
  isSameOrInside,
  resolveSafeWorkspaceRoot,
  resolveTrustedProjectPath,
} from './pathGuard.ts';

export {
  computeDirectoryHash,
  computeFileHash,
  verifyDirectoryUnchanged,
  verifyFileUnchanged,
} from './integrity.ts';
export {
  assertNoSymlinksRecursive,
  getTrustedProjectRoots,
  isSameOrInside,
  resolveSafeWorkspaceRoot,
  resolveTrustedProjectPath,
} from './pathGuard.ts';

const OWNED_MARKER_FILE = '.ohmwatch-owned.json';
const OWNED_DIR_PREFIXES = ['ohmwatch-fix-', 'ohmwatch-stage-'] as const;

export interface WorkspaceCopyOptions {
  baseTmpDir?: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
}

export interface IsolatedProjectCopy {
  containerDir: string;
  rootDir: string;
  eprj3File: string;
  sourceHash: string;
  copyHashBeforeManifestAlign: string;
  sourceVerifiedAfterCopy: boolean;
}

function normalizeCopyOptions(opt?: string | WorkspaceCopyOptions): WorkspaceCopyOptions {
  if (typeof opt === 'string') {
    return { baseTmpDir: opt };
  }
  return opt ?? {};
}

function writeOwnedMarker(containerDir: string, kind: 'fix' | 'stage'): void {
  const markerPath = join(containerDir, OWNED_MARKER_FILE);
  writeFileSync(
    markerPath,
    JSON.stringify(
      {
        owner: 'ohmwatch',
        kind,
        createdAt: new Date().toISOString(),
        pid: process.pid,
      },
      null,
      2,
    ),
    'utf-8',
  );
}

/**
 * Safely deletes ONLY a verified program-owned temporary container directory created by
 * `createIsolatedProjectCopy` or `createIsolatedStageCopy`.
 * Rejects any arbitrary, unowned, overlapping, or symlink path so user directories can never be deleted.
 */
export function cleanupOwnedTempDir(containerDir: string, baseTmpDir?: string): void {
  if (typeof containerDir !== 'string' || !containerDir.trim()) {
    throw new Error('Security error [UNOWNED_CLEANUP_REJECTED]: containerDir must be a non-empty string.');
  }
  const absContainer = resolve(containerDir);
  if (!existsSync(absContainer)) {
    return;
  }
  const st = lstatSync(absContainer);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Security error [UNOWNED_CLEANUP_REJECTED]: target is not a regular directory: ${absContainer}`);
  }

  const expectedBase = resolve(
    baseTmpDir || process.env.OHMWATCH_TMP_DIR || join(process.cwd(), '.ohmwatch-tmp'),
  );
  const realBase = existsSync(expectedBase) ? realpathSync(expectedBase) : expectedBase;
  const realContainer = realpathSync(absContainer);

  if (
    !isSameOrInside(realBase, realContainer) ||
    realBase.toLowerCase() === realContainer.toLowerCase()
  ) {
    throw new Error(
      `Security error [UNOWNED_CLEANUP_REJECTED]: target (${realContainer}) is outside or equal to workspace root (${realBase}).`,
    );
  }

  const dirName = basename(realContainer);
  if (!OWNED_DIR_PREFIXES.some((prefix) => dirName.startsWith(prefix))) {
    throw new Error(
      `Security error [UNOWNED_CLEANUP_REJECTED]: directory name (${dirName}) does not match OhmWatch temp prefix.`,
    );
  }

  const markerPath = join(realContainer, OWNED_MARKER_FILE);
  if (!existsSync(markerPath) || lstatSync(markerPath).isSymbolicLink()) {
    throw new Error(
      `Security error [UNOWNED_CLEANUP_REJECTED]: missing ownership marker inside ${realContainer}.`,
    );
  }
  let parsed: { owner?: string; kind?: string } | null = null;
  try {
    parsed = JSON.parse(readFileSync(markerPath, 'utf-8')) as { owner?: string; kind?: string };
  } catch {
    throw new Error(
      `Security error [UNOWNED_CLEANUP_REJECTED]: corrupted ownership marker inside ${realContainer}.`,
    );
  }
  if (!parsed || parsed.owner !== 'ohmwatch' || (parsed.kind !== 'fix' && parsed.kind !== 'stage')) {
    throw new Error(
      `Security error [UNOWNED_CLEANUP_REJECTED]: invalid ownership marker inside ${realContainer}.`,
    );
  }

  rmSync(realContainer, { recursive: true, force: true });
}

/**
 * Creates an empty, program-owned staging container directory (`ohmwatch-stage-*`) outside
 * `sourceReal` with the ownership marker required by `cleanupOwnedTempDir`.
 */
export function createOwnedStageContainer(
  sourceReal: string,
  options?: string | WorkspaceCopyOptions,
): { containerDir: string; baseTmpDir: string } {
  const opts = normalizeCopyOptions(options);
  const baseTmp = resolveSafeWorkspaceRoot(sourceReal, opts.baseTmpDir);
  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, 'ohmwatch-stage-'));
  writeOwnedMarker(containerDir, 'stage');
  return { containerDir, baseTmpDir: baseTmp };
}

/**
 * Creates a brand-new, program-owned isolated read-only staging copy of a `.eprj3` project
 * for headless scanning, with full pathGuard, symlink rejection, and pre/post source hash verification.
 */
export function createIsolatedStageCopy(
  sourceRootDir: string,
  options?: string | WorkspaceCopyOptions,
): IsolatedProjectCopy {
  const opts = normalizeCopyOptions(options);
  const { realPath: sourceReal } = resolveTrustedProjectPath(sourceRootDir, {
    allowedRoots: opts.allowedRoots,
    enforceAllowedRoots: opts.enforceAllowedRoots ?? true,
  });

  const sourceHash = computeDirectoryHash(sourceReal);
  const baseTmp = resolveSafeWorkspaceRoot(sourceReal, opts.baseTmpDir);

  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, 'ohmwatch-stage-'));
  writeOwnedMarker(containerDir, 'stage');

  const targetRoot = join(containerDir, basename(sourceReal));
  cpSync(sourceReal, targetRoot, { recursive: true, verbatimSymlinks: true });

  const copyHash = computeDirectoryHash(targetRoot);
  const sourceCheck = verifyDirectoryUnchanged(sourceReal, sourceHash);
  if (copyHash !== sourceHash || !sourceCheck.unchanged) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error('Security error [SOURCE_MODIFIED_DURING_COPY]: source directory changed or copy digest mismatch.');
  }

  const eprjFiles = readdirSync(targetRoot).filter((f) => f.toLowerCase().endsWith('.eprj3'));
  if (eprjFiles.length === 0) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error(`No .eprj3 manifest found inside staged project: ${targetRoot}`);
  }

  return {
    containerDir,
    rootDir: targetRoot,
    eprj3File: join(targetRoot, eprjFiles[0]),
    sourceHash,
    copyHashBeforeManifestAlign: copyHash,
    sourceVerifiedAfterCopy: true,
  };
}

/**
 * Creates a brand-new, program-owned isolated copy of a `.eprj3` project directory
 * using `mkdtempSync`. Never deletes or overwrites any caller-supplied or existing directory.
 * Verifies source digest before and after copying, and marks container ownership for safe cleanup.
 */
export function createIsolatedProjectCopy(
  sourceRootDir: string,
  options?: string | WorkspaceCopyOptions,
): IsolatedProjectCopy {
  const opts = normalizeCopyOptions(options);
  const { realPath: sourceReal } = resolveTrustedProjectPath(sourceRootDir, {
    allowedRoots: opts.allowedRoots,
    enforceAllowedRoots: opts.enforceAllowedRoots ?? true,
  });

  const sourceHash = computeDirectoryHash(sourceReal);
  const baseTmp = resolveSafeWorkspaceRoot(sourceReal, opts.baseTmpDir);

  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, 'ohmwatch-fix-'));
  writeOwnedMarker(containerDir, 'fix');

  const targetName = `fixed-${basename(sourceReal)}`;
  const targetRoot = join(containerDir, targetName);

  cpSync(sourceReal, targetRoot, { recursive: true, verbatimSymlinks: true });

  const copyHashBeforeManifestAlign = computeDirectoryHash(targetRoot);
  const sourceCheck = verifyDirectoryUnchanged(sourceReal, sourceHash);
  if (copyHashBeforeManifestAlign !== sourceHash || !sourceCheck.unchanged) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error('Security error [SOURCE_MODIFIED_DURING_COPY]: source directory changed or copy digest mismatch.');
  }

  // Align .eprj3 filename and internal "name" with targetRoot folder name (required by EasyEDA Pro .eprj3 spec)
  const oldEprjFiles = readdirSync(targetRoot).filter((f) => f.toLowerCase().endsWith('.eprj3'));
  if (oldEprjFiles.length === 0) {
    cleanupOwnedTempDir(containerDir, baseTmp);
    throw new Error(`No .eprj3 manifest found inside copied project: ${targetRoot}`);
  }
  const oldEprjPath = join(targetRoot, oldEprjFiles[0]);
  const newEprjPath = join(targetRoot, `${targetName}.eprj3`);

  const manifestObj = JSON.parse(readFileSync(oldEprjPath, 'utf-8')) as Record<string, unknown>;
  manifestObj.name = targetName;
  writeFileSync(newEprjPath, JSON.stringify(manifestObj, null, 2), 'utf-8');
  if (oldEprjPath !== newEprjPath && existsSync(oldEprjPath)) {
    rmSync(oldEprjPath, { force: true });
  }

  return {
    containerDir,
    rootDir: targetRoot,
    eprj3File: newEprjPath,
    sourceHash,
    copyHashBeforeManifestAlign,
    sourceVerifiedAfterCopy: true,
  };
}
