// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { createScratchDir, cleanupScratchDir } from '../security/workspace.ts';
import { zipEntries, readZipEntry, MAX_EPRU_ENTRY_BYTES } from './epro2Schema.ts';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { closeScanSession, invokeCode, openScanSession, toPosixPath } from '../cli/lceda.ts';
import {
  assertNoSymlinksRecursive, cleanupOwnedTempDir, computeFileHash, createOwnedStageContainer,
  resolveTrustedProjectPath, verifyFileUnchanged, type WorkspaceCopyOptions,
} from '../security/workspace.ts';
import { collectAndValidateStagedEprj3, collectSnapshotFromEprj3, inspectEprj3OnDisk, type Eprj3ManifestInfo } from './eprj3Loader.ts';
import { combineBoardSnapshots, type ProjectSnapshot } from './lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from './offlineEdaParser.ts';

export const MAX_EPRO_ARCHIVE_BYTES = 128 * 1024 * 1024;
const BASE64_CHUNK_CHARS = 400_000;

export const isEproArchivePath = (p: string): boolean => { const l = p.trim().toLowerCase(); return l.endsWith('.epro') || l.endsWith('.epro2'); };
export const isZipArchivePath = (p: string): boolean => p.trim().toLowerCase().endsWith('.zip');
export const isSupportedArchivePath = (p: string): boolean => isEproArchivePath(p) || isZipArchivePath(p);

function findNestedProjectTarget(rootDir: string, maxDepth = 4): string | null {
  const projectDirs: string[] = [], archiveFiles: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) throw new Error('PROJECT_DEPTH_UNKNOWN: ' + dir);
    const entries = readdirSync(dir, { withFileTypes: true });
    const manifests = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.eprj3')).map((e) => e.name).sort();
    if (manifests.length > 1) {
      throw new Error(`Ambiguous nested project directory (${dir}): found multiple .eprj3 files (${manifests.join(', ')}). Please select one project directory explicitly.`);
    }
    if (manifests.length === 1) projectDirs.push(dir);
    for (const e of entries) {
      if (e.name === '__MACOSX' || e.name === 'node_modules' || e.name.startsWith('.ohmwatch')) continue;
      if (e.isFile() && isEproArchivePath(e.name)) archiveFiles.push(join(dir, e.name));
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== '__MACOSX' && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(rootDir, 0);
  if (projectDirs.length > 1) throw new Error(`Ambiguous nested project selection (${rootDir}): found multiple project directories (${projectDirs.sort().join(', ')}). Please pass the intended project directory explicitly.`);
  if (projectDirs.length && archiveFiles.length) throw new Error('Ambiguous nested project and archive selection');
  if (projectDirs.length === 1) return projectDirs[0]!;
  if (archiveFiles.length > 1) throw new Error(`Ambiguous nested archive selection (${rootDir}): found multiple .epro/.epro2 files (${archiveFiles.sort().join(', ')}). Please pass the intended archive explicitly.`);
  return archiveFiles[0] ?? null;
}

function assertArchiveHash(actual: string, expected?: string): void {
  if (expected && actual !== expected) {
    throw new Error('SOURCE_CHANGED_DURING_SCAN: archive changed before native collection.');
  }
}

function extractZipSafely(buffer: Buffer, outDir: string): void {
  const entries = zipEntries(buffer);
  let remaining = MAX_EPRO_ARCHIVE_BYTES;
  for (const entry of entries) {
    if (entry.name.split('/').some(part => /[:<>\"|?*]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))
      throw new Error('EPRO2_UNSAFE_PATH');
    if (entry.uncompressedSize > MAX_EPRU_ENTRY_BYTES || entry.uncompressedSize > remaining)
      throw new Error('EPRO2_EXPANDED_LIMIT');
    remaining -= entry.uncompressedSize;
  }
  // readZipEntry caps inflation at the declared length and verifies exact output.
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const target = join(outDir, entry.name);
    const data = readZipEntry(buffer, entry);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, data, {flag: 'wx'});
  }
}

export function resolveEproArchiveTarget(
  inputPath: string, options?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): { archiveFile: string; parentDir: string; byteLength: number } {
  const { realPath: abs } = resolveTrustedProjectPath(inputPath, options);
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`Expected a regular .epro/.epro2 archive file, got: ${abs}`);
  if (!isSupportedArchivePath(abs)) throw new Error(`Expected a .epro, .epro2, or .zip file, got: ${abs}`);
  const st = statSync(abs);
  if (st.size <= 0) throw new Error(`Archive file is empty: ${abs}`);
  if (st.size > MAX_EPRO_ARCHIVE_BYTES) {
    throw new Error(`Security error [ARCHIVE_TOO_LARGE]: archive (${st.size} bytes) exceeds maximum allowed size (${MAX_EPRO_ARCHIVE_BYTES} bytes).`);
  }
  return { archiveFile: abs, parentDir: dirname(abs), byteLength: st.size };
}

export type EproArchiveImporterFn = (params: { archiveFile: string; outDir: string; scriptWorkDir: string; signal?: AbortSignal }) => Promise<void>;

async function defaultHeadlessLcedaArchiveImporter(params: Parameters<EproArchiveImporterFn>[0], sourceHash: string): Promise<void> {
  const bytes = readFileSync(params.archiveFile);
  assertArchiveHash(createHash('sha256').update(bytes).digest('hex'), sourceHash);
  const b64 = bytes.toString('base64');
  const session = await openScanSession(undefined, params.signal);
  const sid = session.sessionId;
  try {
    await invokeCode(sid, 'globalThis.__owImportChunks = []; return true;', 30_000, { signal: params.signal });
    const chunkScriptPath = join(params.scriptWorkDir, 'chunk-upload.js');
    for (let pos = 0; pos < b64.length; pos += BASE64_CHUNK_CHARS) {
      writeFileSync(chunkScriptPath, `globalThis.__owImportChunks.push(${JSON.stringify(b64.slice(pos, pos + BASE64_CHUNK_CHARS))}); return globalThis.__owImportChunks.length;`, 'utf-8');
      await invokeCode(sid, '', 45_000, { codeFile: chunkScriptPath, signal: params.signal });
    }
    const importScriptPath = join(params.scriptWorkDir, 'do-import.js');
    writeFileSync(importScriptPath, `
      const fullB64 = (globalThis.__owImportChunks || []).join(''); globalThis.__owImportChunks = [];
      const binStr = atob(fullB64), bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      const res = await eda.sys_FileManager.importProjectByProjectFile(
        new File([bytes], ${JSON.stringify(basename(params.archiveFile))}), 'JLCEDA Pro', { importOption: 'ImportDocument' },
        { operation: 'Offline Client Local Path', folderPath: ${JSON.stringify(toPosixPath(params.outDir))}, fileFormat: 'eprj3' }
      );
      if (!res?.uuid) throw new Error('LCEDA importProjectByProjectFile did not return a valid project handle');
      return { uuid: res.uuid, friendlyName: res.friendlyName || '' };
    `, 'utf-8');
    await invokeCode(sid, '', 120_000, { codeFile: importScriptPath, signal: params.signal });
  } finally {
    await closeScanSession(session);
  }
}

function findExportedEprj3Dir(importedDir: string): { rootDir: string; eprj3File: string } {
  if (!existsSync(importedDir)) throw new Error(`Isolated import output directory does not exist: ${importedDir}`);
  assertNoSymlinksRecursive(importedDir);
  const direct = readdirSync(importedDir).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
  if (direct.length === 1) return { rootDir: importedDir, eprj3File: join(importedDir, direct[0]!) };
  const matches: Array<{ rootDir: string; eprj3File: string }> = [];
  for (const sub of readdirSync(importedDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const subPath = join(importedDir, sub);
    for (const m of readdirSync(subPath).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort()) {
      matches.push({ rootDir: subPath, eprj3File: join(subPath, m) });
    }
  }
  if (!matches.length) throw new Error(`No .eprj3 project was produced when importing archive into: ${importedDir}`);
  if (matches.length > 1) throw new Error(`Ambiguous archive import output: found multiple .eprj3 projects (${matches.map((m) => basename(m.eprj3File)).join(', ')}).`);
  return matches[0]!;
}

export interface ImportedEproWorkspace {
  containerDir: string; baseTmpDir: string; importedRootDir: string; importedEprj3File: string;
  sourceFile: string; sourceHash: string; cleanup: () => void;
}

export async function importEproArchiveToIsolatedEprj3(
  inputPath: string, options?: WorkspaceCopyOptions & { archiveImporter?: EproArchiveImporterFn; signal?: AbortSignal },
): Promise<ImportedEproWorkspace> {
  options?.signal?.throwIfAborted();
  const enforce = options?.enforceAllowedRoots ?? true;
  const { archiveFile } = resolveEproArchiveTarget(inputPath, { allowedRoots: options?.allowedRoots, enforceAllowedRoots: enforce });
  const sourceHash = computeFileHash(archiveFile);
  assertArchiveHash(sourceHash, options?.expectedSourceHash);
  const { containerDir, baseTmpDir } = createOwnedStageContainer(archiveFile, { baseTmpDir: options?.baseTmpDir, allowedRoots: options?.allowedRoots, enforceAllowedRoots: enforce });
  const importedDir = join(containerDir, 'imported'), scriptWorkDir = join(containerDir, 'scripts');
  mkdirSync(importedDir, { recursive: true }); mkdirSync(scriptWorkDir, { recursive: true });
  try {
    const params = { archiveFile, outDir: importedDir, scriptWorkDir, ...(options?.signal ? { signal: options.signal } : {}) };
    if (options?.archiveImporter) await options.archiveImporter(params);
    else await defaultHeadlessLcedaArchiveImporter(params, sourceHash);
    options?.signal?.throwIfAborted();
    const exported = findExportedEprj3Dir(importedDir);
    if (!verifyFileUnchanged(archiveFile, sourceHash).unchanged) {
      throw new Error('Security error [SOURCE_MODIFIED_DURING_IMPORT]: source .epro/.epro2 archive changed during import.');
    }
    return {
      containerDir, baseTmpDir, importedRootDir: exported.rootDir, importedEprj3File: exported.eprj3File,
      sourceFile: archiveFile, sourceHash, cleanup: () => cleanupOwnedTempDir(containerDir, baseTmpDir),
    };
  } catch (err) {
    cleanupOwnedTempDir(containerDir, baseTmpDir);
    throw err;
  }
}

export interface CollectedProjectResult {
  snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo;
  sourceKind: 'eprj3' | 'epro_archive'; sourceFile: string; sourceHash?: string; projectRootDir: string;
}

export async function collectSnapshotFromProject(
  inputPath: string,
  options?: {
    stagingBaseDir?: string; validateFormat?: boolean; allowedRoots?: string[]; enforceAllowedRoots?: boolean;
    archiveImporter?: EproArchiveImporterFn; eprj3Collector?: typeof collectSnapshotFromEprj3; expectedSourceHash?: string; signal?: AbortSignal;
  },
): Promise<CollectedProjectResult> {
  options?.signal?.throwIfAborted();
  if (isZipArchivePath(inputPath)) {
    const { realPath: absZip } = resolveTrustedProjectPath(inputPath, { allowedRoots: options?.allowedRoots, enforceAllowedRoots: options?.enforceAllowedRoots });
    const st = lstatSync(absZip);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Expected a regular .zip archive file, got: ${absZip}`);
    if (st.size <= 0 || st.size > MAX_EPRO_ARCHIVE_BYTES) {
      throw new Error(`Security error [ARCHIVE_TOO_LARGE]: zip archive (${st.size} bytes) must be between 1 and ${MAX_EPRO_ARCHIVE_BYTES} bytes.`);
    }
    const zipBytes = readFileSync(absZip);
    const zipHashBefore = createHash('sha256').update(zipBytes).digest('hex');
    assertArchiveHash(zipHashBefore, options?.expectedSourceHash);
    const container = createScratchDir(join(tmpdir(), 'ohmwatch-zip-extract-'));
    try {
      const extractDir = join(container, 'extracted');
      extractZipSafely(zipBytes, extractDir);
      assertNoSymlinksRecursive(extractDir);
      const innerTarget = findNestedProjectTarget(extractDir, 5);
      if (!innerTarget) throw new Error(`ZIP 压缩包内未找到嘉立创工程文件（.epro2 / .epro / .eprj3）：${basename(absZip)}`);
      const res = await collectSnapshotFromProject(innerTarget, { ...options, expectedSourceHash: undefined, allowedRoots: [container], enforceAllowedRoots: true });
      if (!verifyFileUnchanged(absZip, zipHashBefore).unchanged) {
        throw new Error('Security error [SOURCE_MODIFIED_DURING_SCAN]: source .zip changed during scan.');
      }
      return { ...res, sourceFile: absZip, sourceHash: zipHashBefore, projectRootDir: dirname(absZip) };
    } finally { cleanupScratchDir(container); }
  }

  if (!isEproArchivePath(inputPath)) {
    const { realPath: trustedInput } = resolveTrustedProjectPath(inputPath.trim(), { allowedRoots: options?.allowedRoots, enforceAllowedRoots: options?.enforceAllowedRoots });
    if (existsSync(trustedInput) && statSync(trustedInput).isDirectory() && !readdirSync(trustedInput).some((n) => n.toLowerCase().endsWith('.eprj3'))) {
      const nested = findNestedProjectTarget(trustedInput, 4);
      if (nested && resolve(nested) !== trustedInput) return collectSnapshotFromProject(nested, options);
    }
    const loaded = await (options?.eprj3Collector ?? collectSnapshotFromEprj3)(inputPath, {
      stagingBaseDir: options?.stagingBaseDir, validateFormat: options?.validateFormat,
      allowedRoots: options?.allowedRoots, enforceAllowedRoots: options?.enforceAllowedRoots, expectedSourceHash: options?.expectedSourceHash, signal: options?.signal,
    });
    return { snapshot: loaded.snapshot, manifest: loaded.manifest, sourceKind: 'eprj3', sourceFile: loaded.manifest.eprj3File, projectRootDir: loaded.manifest.rootDir };
  }

  const imported = await importEproArchiveToIsolatedEprj3(inputPath, {
    baseTmpDir: options?.stagingBaseDir, allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots, archiveImporter: options?.archiveImporter, expectedSourceHash: options?.expectedSourceHash, signal: options?.signal,
  });
  try {
    let loaded: { snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo };
    if (options?.eprj3Collector) {
      loaded = await options.eprj3Collector(imported.importedRootDir, {
        stagingBaseDir: options?.stagingBaseDir, validateFormat: options?.validateFormat,
        allowedRoots: [imported.containerDir], enforceAllowedRoots: true, signal: options?.signal,
      });
    } else {
      const manifest = await inspectEprj3OnDisk(imported.importedRootDir, false, { allowedRoots: [imported.containerDir], enforceAllowedRoots: true });
      const snapshot = await collectAndValidateStagedEprj3(imported.importedEprj3File, manifest, options);
      loaded = { snapshot, manifest };
    }
    let { snapshot } = loaded;
    if (imported.sourceFile.toLowerCase().endsWith('.epro2')) {
      const sourceProvenance = { format: 'epro2' as const, sourcePath: imported.sourceFile, sourceHash: imported.sourceHash, trusted: true };
      let archive: ProjectSnapshot | undefined;
      try {
        archive = collectOfflineSnapshotFromProject(imported.sourceFile);
      } catch (error) {
        if (error instanceof Error && /^(BOARD_SCOPE_|NO_ACTIVE_BOARD_DOCUMENTS)/.test(error.message)) throw error;
      }
      // Never merge equal references across boards. Only overlay a matching PCB's original schematic.
      const enrich = (board: ProjectSnapshot, source?: ProjectSnapshot): ProjectSnapshot => {
        if (!source) return { ...board, sourceProvenance, schDrcDegraded: true, schDocumentState: 'unknown' };
        const warnings = source.offlineCoverageWarnings ?? [];
        const absent = source.schDocumentState === 'not_available' && !warnings.some(w => w.startsWith('EPRO2_RECORDS_SKIPPED'))
          && board.netlistSource === 'canvas_fallback' && !board.components.length;
        return {
          ...board, sourceProvenance,
          schDocumentState: source.schDocumentState === 'available' ? 'available' : absent ? 'not_available' : 'unknown',
          ...(source.components.length ? {
            netlistSource: source.netlistSource, components: source.components, nets: source.nets,
            uncertainDesignators: source.uncertainDesignators, uncertainPinKeys: source.uncertainPinKeys,
          } : {}),
          ...(board.boardId && !board.pcbPads?.length ? { pcbPads: source.pcbPads } : {}),
          schDrcDegraded: Boolean(board.schDrcDegraded || warnings.length),
          offlineCoverageWarnings: source.offlineCoverageWarnings,
          malformedRecordCount: source.malformedRecordCount,
          coverage: {
            boardsTotal: board.coverage?.boardsTotal ?? 0, boardsScanned: board.coverage?.boardsScanned ?? 0,
            pagesTotal: Math.max(board.coverage?.pagesTotal ?? 0, source.coverage?.pagesTotal ?? 0),
            pagesScanned: source.schDocumentState === 'unknown' ? 0 : Math.max(board.coverage?.pagesScanned ?? 0, source.coverage?.pagesScanned ?? 0),
          },
          schRouting: {
            totalWireSegments: Math.max(board.schRouting?.totalWireSegments ?? 0, source.schRouting?.totalWireSegments ?? 0),
            danglingWireEndpoints: board.schRouting?.danglingWireEndpoints ?? [],
            detachedNetLabels: board.schRouting?.detachedNetLabels ?? [],
          },
        };
      };
      if (snapshot.boards?.length || archive?.boards?.length) {
        const sources = new Map(archive?.boards?.map(b => [b.boardId, b]));
        const native = snapshot.boards ?? [{ ...snapshot, boardId: snapshot.pcbUuid }];
        const boards = native.map(board => {
          const source = sources.get(board.boardId);
          sources.delete(board.boardId);
          return enrich(board, source);
        });
        for (const orphan of sources.values()) {
          if (!orphan.offlineCoverageWarnings?.some(w => w.startsWith('BOARD_SCOPE_UNKNOWN')))
            throw new Error('BOARD_SCOPE_AMBIGUOUS: unmatched archive board');
          boards.push({ ...orphan, sourceProvenance });
        }
        snapshot = combineBoardSnapshots(boards);
      } else {
        snapshot = enrich(snapshot, archive);
      }
    }
    if (!verifyFileUnchanged(imported.sourceFile, imported.sourceHash).unchanged) {
      throw new Error('Security error [SOURCE_MODIFIED_DURING_SCAN]: source .epro/.epro2 archive changed during scan.');
    }
    return { snapshot, manifest: loaded.manifest, sourceKind: 'epro_archive', sourceFile: imported.sourceFile, sourceHash: imported.sourceHash, projectRootDir: dirname(imported.sourceFile) };
  } finally {
    imported.cleanup();
  }
}
