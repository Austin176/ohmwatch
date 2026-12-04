import { createHash } from 'node:crypto';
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
import { basename, join, relative, resolve, sep } from 'node:path';

function normalizeForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns true if `childPath` is identical to or nested inside `parentDir`.
 */
export function isSameOrInside(parentDir: string, childPath: string): boolean {
  const rel = relative(normalizeForCompare(parentDir), normalizeForCompare(childPath));
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !/^[a-zA-Z]:/.test(rel) && !rel.startsWith(sep));
}

/**
 * Rejects symlinks / NTFS junctions anywhere inside `rootDir`.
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
 * Computes a deterministic SHA-256 content digest of all regular files in `rootDir`.
 * Encodes sorted POSIX relative path + byte length + file contents unambiguously.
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

export interface IsolatedProjectCopy {
  containerDir: string;
  rootDir: string;
  eprj3File: string;
  sourceHash: string;
}

/**
 * Creates a brand-new, program-owned isolated copy of a `.eprj3` project directory
 * using `mkdtempSync`. Never deletes or overwrites any caller-supplied or existing directory.
 */
export function createIsolatedProjectCopy(
  sourceRootDir: string,
  baseTmpDir?: string,
): IsolatedProjectCopy {
  if (!existsSync(sourceRootDir)) {
    throw new Error(`Project directory does not exist: ${sourceRootDir}`);
  }
  const sourceStat = lstatSync(sourceRootDir);
  if (sourceStat.isSymbolicLink()) {
    throw new Error(`Security error: source project cannot be a symbolic link or junction: ${sourceRootDir}`);
  }
  const sourceReal = realpathSync(sourceRootDir);
  const sourceHash = computeDirectoryHash(sourceReal);

  const baseTmp = resolve(
    baseTmpDir || process.env.OHMWATCH_TMP_DIR || join(process.cwd(), '.ohmwatch-tmp'),
  );
  if (existsSync(baseTmp) && lstatSync(baseTmp).isSymbolicLink()) {
    throw new Error(`Security error: temporary workspace root cannot be a symbolic link: ${baseTmp}`);
  }
  if (isSameOrInside(sourceReal, baseTmp) || isSameOrInside(baseTmp, sourceReal)) {
    throw new Error(
      `Security error: workspace root (${baseTmp}) cannot overlap with source project (${sourceReal})`,
    );
  }

  mkdirSync(baseTmp, { recursive: true });
  const containerDir = mkdtempSync(join(baseTmp, 'ohmwatch-fix-'));
  const targetName = `fixed-${basename(sourceReal)}`;
  const targetRoot = join(containerDir, targetName);

  cpSync(sourceReal, targetRoot, { recursive: true, verbatimSymlinks: true });

  // Align .eprj3 filename and internal "name" with targetRoot folder name (required by EasyEDA Pro .eprj3 spec)
  const oldEprjFiles = readdirSync(targetRoot).filter((f) => f.toLowerCase().endsWith('.eprj3'));
  if (oldEprjFiles.length === 0) {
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
  };
}
