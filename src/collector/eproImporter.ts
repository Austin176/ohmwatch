// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { closeSession, invokeCode, openProjectSession, toPosixPath } from '../cli/lceda.ts';
import {
  assertNoSymlinksRecursive,
  cleanupOwnedTempDir,
  computeFileHash,
  createOwnedStageContainer,
  resolveTrustedProjectPath,
  verifyFileUnchanged,
  type WorkspaceCopyOptions,
} from '../security/workspace.ts';
import {
  collectSnapshotFromEprj3,
  collectSnapshotFromStagedEprj3,
  inspectEprj3OnDisk,
  type Eprj3ManifestInfo,
} from './eprj3Loader.ts';
import type { ProjectSnapshot } from './lcedaCollector.ts';

/** Upper bound on single-file `.epro`/`.epro2` archive size to guard against oversized DoS inputs. */
export const MAX_EPRO_ARCHIVE_BYTES = 32 * 1024 * 1024;
const BASE64_CHUNK_CHARS = 400_000;

export function isEproArchivePath(inputPath: string): boolean {
  const lower = inputPath.trim().toLowerCase();
  return lower.endsWith('.epro') || lower.endsWith('.epro2');
}

export function resolveEproArchiveTarget(
  inputPath: string,
  options?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): { archiveFile: string; parentDir: string; byteLength: number } {
  const { realPath: abs } = resolveTrustedProjectPath(inputPath, options);
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Expected a regular .epro/.epro2 archive file, got: ${abs}`);
  }
  if (!isEproArchivePath(abs)) {
    throw new Error(`Expected a .epro or .epro2 file, got: ${abs}`);
  }
  const st = statSync(abs);
  if (st.size <= 0) {
    throw new Error(`Archive file is empty: ${abs}`);
  }
  if (st.size > MAX_EPRO_ARCHIVE_BYTES) {
    throw new Error(
      `Security error [ARCHIVE_TOO_LARGE]: archive (${st.size} bytes) exceeds maximum allowed size (${MAX_EPRO_ARCHIVE_BYTES} bytes).`,
    );
  }
  return {
    archiveFile: abs,
    parentDir: dirname(abs),
    byteLength: st.size,
  };
}

export type EproArchiveImporterFn = (params: {
  archiveFile: string;
  outDir: string;
  scriptWorkDir: string;
}) => Promise<void>;

async function defaultHeadlessLcedaArchiveImporter(params: {
  archiveFile: string;
  outDir: string;
  scriptWorkDir: string;
}): Promise<void> {
  const buf = readFileSync(params.archiveFile);
  const b64 = buf.toString('base64');
  const fileName = basename(params.archiveFile);
  const posixOutDir = toPosixPath(params.outDir);

  const opened = await openProjectSession(undefined, true, 60_000);
  const sid = opened.sessionId;
  try {
    await invokeCode(sid, 'globalThis.__owImportChunks = []; return true;', 30_000);
    const chunkScriptPath = join(params.scriptWorkDir, 'chunk-upload.js');
    for (let pos = 0; pos < b64.length; pos += BASE64_CHUNK_CHARS) {
      const slice = b64.slice(pos, pos + BASE64_CHUNK_CHARS);
      writeFileSync(
        chunkScriptPath,
        `globalThis.__owImportChunks.push(${JSON.stringify(slice)}); return globalThis.__owImportChunks.length;`,
        'utf-8',
      );
      await invokeCode(sid, '', 45_000, { codeFile: chunkScriptPath });
    }

    const importScriptPath = join(params.scriptWorkDir, 'do-import.js');
    writeFileSync(
      importScriptPath,
      `
        const fullB64 = (globalThis.__owImportChunks || []).join('');
        globalThis.__owImportChunks = [];
        const binStr = atob(fullB64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        const fileObj = new File([bytes], ${JSON.stringify(fileName)});
        const res = await eda.sys_FileManager.importProjectByProjectFile(
          fileObj,
          'JLCEDA Pro',
          { importOption: 'ImportDocument' },
          { operation: 'Offline Client Local Path', folderPath: ${JSON.stringify(posixOutDir)}, fileFormat: 'eprj3' }
        );
        if (!res || !res.uuid) {
          throw new Error('LCEDA importProjectByProjectFile did not return a valid project handle');
        }
        return { uuid: res.uuid, friendlyName: res.friendlyName || '' };
      `,
      'utf-8',
    );
    await invokeCode(sid, '', 120_000, { codeFile: importScriptPath });
  } finally {
    await closeSession(sid, true);
  }
}

function findExportedEprj3Dir(importedDir: string): { rootDir: string; eprj3File: string } {
  if (!existsSync(importedDir)) {
    throw new Error(`Isolated import output directory does not exist: ${importedDir}`);
  }
  assertNoSymlinksRecursive(importedDir);

  const directManifests = readdirSync(importedDir)
    .filter((n) => n.toLowerCase().endsWith('.eprj3'))
    .sort();
  if (directManifests.length === 1) {
    return { rootDir: importedDir, eprj3File: join(importedDir, directManifests[0]) };
  }

  const subDirs = readdirSync(importedDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const matches: Array<{ rootDir: string; eprj3File: string }> = [];
  for (const sub of subDirs) {
    const subPath = join(importedDir, sub);
    const manifests = readdirSync(subPath)
      .filter((n) => n.toLowerCase().endsWith('.eprj3'))
      .sort();
    for (const m of manifests) {
      matches.push({ rootDir: subPath, eprj3File: join(subPath, m) });
    }
  }

  if (matches.length === 0) {
    throw new Error(`No .eprj3 project was produced when importing archive into: ${importedDir}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous archive import output: found multiple .eprj3 projects (${matches.map((m) => basename(m.eprj3File)).join(', ')}).`,
    );
  }
  return matches[0];
}

export interface ImportedEproWorkspace {
  containerDir: string;
  baseTmpDir: string;
  importedRootDir: string;
  importedEprj3File: string;
  sourceFile: string;
  sourceHash: string;
  cleanup: () => void;
}

/**
 * Imports a `.epro` / `.epro2` single-file archive into a program-owned isolated temporary
 * `.eprj3` directory with PathGuard enforcement and pre/post SHA-256 verification guaranteeing
 * 100% zero modification to the original archive file.
 */
export async function importEproArchiveToIsolatedEprj3(
  inputPath: string,
  options?: WorkspaceCopyOptions & {
    archiveImporter?: EproArchiveImporterFn;
  },
): Promise<ImportedEproWorkspace> {
  const { archiveFile } = resolveEproArchiveTarget(inputPath, {
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true,
  });

  const sourceHash = computeFileHash(archiveFile);
  const { containerDir, baseTmpDir } = createOwnedStageContainer(archiveFile, {
    baseTmpDir: options?.baseTmpDir,
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true,
  });

  const importedDir = join(containerDir, 'imported');
  const scriptWorkDir = join(containerDir, 'scripts');
  mkdirSync(importedDir, { recursive: true });
  mkdirSync(scriptWorkDir, { recursive: true });

  const importer = options?.archiveImporter ?? defaultHeadlessLcedaArchiveImporter;
  try {
    await importer({ archiveFile, outDir: importedDir, scriptWorkDir });
    const exported = findExportedEprj3Dir(importedDir);
    const check = verifyFileUnchanged(archiveFile, sourceHash);
    if (!check.unchanged) {
      throw new Error('Security error [SOURCE_MODIFIED_DURING_IMPORT]: source .epro/.epro2 archive changed during import.');
    }
    return {
      containerDir,
      baseTmpDir,
      importedRootDir: exported.rootDir,
      importedEprj3File: exported.eprj3File,
      sourceFile: archiveFile,
      sourceHash,
      cleanup: () => cleanupOwnedTempDir(containerDir, baseTmpDir),
    };
  } catch (err) {
    cleanupOwnedTempDir(containerDir, baseTmpDir);
    throw err;
  }
}

export interface CollectedProjectResult {
  snapshot: ProjectSnapshot;
  manifest: Eprj3ManifestInfo;
  sourceKind: 'eprj3' | 'epro_archive';
  sourceFile: string;
  sourceHash?: string;
  projectRootDir: string;
}

/**
 * Unified read-only headless project collector supporting both `.eprj3` project folders/files
 * and single-file `.epro` / `.epro2` EasyEDA Pro archives.
 */
export async function collectSnapshotFromProject(
  inputPath: string,
  options?: {
    stagingBaseDir?: string;
    validateFormat?: boolean;
    allowedRoots?: string[];
    enforceAllowedRoots?: boolean;
    archiveImporter?: EproArchiveImporterFn;
    eprj3Collector?: typeof collectSnapshotFromEprj3;
  },
): Promise<CollectedProjectResult> {
  if (!isEproArchivePath(inputPath)) {
    const collector = options?.eprj3Collector ?? collectSnapshotFromEprj3;
    const loaded = await collector(inputPath, {
      stagingBaseDir: options?.stagingBaseDir,
      validateFormat: options?.validateFormat,
      allowedRoots: options?.allowedRoots,
      enforceAllowedRoots: options?.enforceAllowedRoots,
    });
    return {
      snapshot: loaded.snapshot,
      manifest: loaded.manifest,
      sourceKind: 'eprj3',
      sourceFile: loaded.manifest.eprj3File,
      projectRootDir: loaded.manifest.rootDir,
    };
  }

  const imported = await importEproArchiveToIsolatedEprj3(inputPath, {
    baseTmpDir: options?.stagingBaseDir,
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots,
    archiveImporter: options?.archiveImporter,
  });

  try {
    let loaded: { snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo };
    if (options?.eprj3Collector) {
      loaded = await options.eprj3Collector(imported.importedRootDir, {
        stagingBaseDir: options?.stagingBaseDir,
        validateFormat: options?.validateFormat,
        allowedRoots: [imported.containerDir],
        enforceAllowedRoots: true,
      });
    } else {
      // Imported .eprj3 is already inside our isolated program-owned stage container;
      // inspect & open it directly without a redundant overlapping stage copy.
      const manifest = await inspectEprj3OnDisk(
        imported.importedRootDir,
        options?.validateFormat ?? true,
        {
          allowedRoots: [imported.containerDir],
          enforceAllowedRoots: true,
        },
      );
      const snapshot = await collectSnapshotFromStagedEprj3(imported.importedEprj3File, manifest);
      loaded = { snapshot, manifest };
    }
    const postCheck = verifyFileUnchanged(imported.sourceFile, imported.sourceHash);
    if (!postCheck.unchanged) {
      throw new Error('Security error [SOURCE_MODIFIED_DURING_SCAN]: source .epro/.epro2 archive changed during scan.');
    }
    return {
      snapshot: loaded.snapshot,
      manifest: loaded.manifest,
      sourceKind: 'epro_archive',
      sourceFile: imported.sourceFile,
      sourceHash: imported.sourceHash,
      projectRootDir: dirname(imported.sourceFile),
    };
  } finally {
    imported.cleanup();
  }
}
