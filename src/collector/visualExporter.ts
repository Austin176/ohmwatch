// SPDX-License-Identifier: AGPL-3.0-only
import { createScratchDir, cleanupScratchDir } from '../security/workspace.ts';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { closeSession, invokeCode, openProjectSession, toPosixPath } from '../cli/lceda.ts';
import { assertNoSymlinksRecursive, cleanupOwnedTempDir, createIsolatedProjectCopy, createOwnedStageContainer } from '../security/workspace.ts';
import { resolveEprj3Target } from './eprj3Loader.ts';
import { isSupportedArchivePath, resolveEproArchiveTarget } from './eproImporter.ts';

export interface ExportVisualOptions {
  projectPath: string;
  outputDir?: string;
  width?: number;
  maxPages?: number;
  allowedRoots?: string[];
}

export interface ExportVisualResult {
  projectPath: string;
  outputDir: string;
  exportedPngPaths: Array<{ pageName: string; path: string }>;
}

const BASE64_CHUNK_CHARS = 400_000;

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  return typeof val === 'number' && Number.isFinite(val)
    ? Math.max(min, Math.min(max, Math.floor(val)))
    : fallback;
}

function findExportedEprj3(rootDir: string): string {
  assertNoSymlinksRecursive(rootDir);
  const direct = readdirSync(rootDir).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
  if (direct.length === 1) return join(rootDir, direct[0]!);
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = join(rootDir, entry.name);
    const hit = readdirSync(sub).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
    if (hit.length === 1) return join(sub, hit[0]!);
  }
  throw new Error(`No .eprj3 project produced when staging archive into: ${rootDir}`);
}

export async function exportProjectSchematicPngs(
  options: ExportVisualOptions,
): Promise<ExportVisualResult> {
  const width = clampInt(options.width, 2000, 800, 3200);
  const maxPages = clampInt(options.maxPages, 6, 1, 12);
  const isArchive = isSupportedArchivePath(options.projectPath);
  const scriptDir = createScratchDir(join(tmpdir(), 'ohmwatch-visual-script-'));

  let ownedContainerDir: string | undefined;
  let isolatedEprj3File: string;
  let canonicalSourcePath: string;
  let projectBaseName: string;

  try {
    if (isArchive) {
      const arc = resolveEproArchiveTarget(options.projectPath, {
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: true,
      });
      canonicalSourcePath = arc.archiveFile;
      projectBaseName = basename(arc.archiveFile).replace(/\.(epro2|epro|zip)$/i, '');
      const stage = createOwnedStageContainer(arc.parentDir, {
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: true,
      });
      ownedContainerDir = stage.containerDir;
      const importedDir = join(stage.containerDir, 'imported');
      mkdirSync(importedDir, { recursive: true });

      const b64 = readFileSync(arc.archiveFile).toString('base64');
      const importSid = (await openProjectSession(undefined, true, 60_000)).sessionId;
      try {
        await invokeCode(importSid, 'globalThis.__owImportChunks = []; return true;', 30_000);
        const chunkScriptPath = join(scriptDir, 'chunk-upload.js');
        for (let pos = 0; pos < b64.length; pos += BASE64_CHUNK_CHARS) {
          writeFileSync(
            chunkScriptPath,
            `globalThis.__owImportChunks.push(${JSON.stringify(b64.slice(pos, pos + BASE64_CHUNK_CHARS))}); return globalThis.__owImportChunks.length;`,
            'utf-8',
          );
          await invokeCode(importSid, '', 45_000, { codeFile: chunkScriptPath });
        }
        const importScriptPath = join(scriptDir, 'do-import.js');
        writeFileSync(
          importScriptPath,
          `
          const fullB64 = (globalThis.__owImportChunks || []).join(''); globalThis.__owImportChunks = [];
          const binStr = atob(fullB64), bytes = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
          const res = await eda.sys_FileManager.importProjectByProjectFile(
            new File([bytes], ${JSON.stringify(basename(arc.archiveFile))}), 'JLCEDA Pro', { importOption: 'ImportDocument' },
            { operation: 'Offline Client Local Path', folderPath: ${JSON.stringify(toPosixPath(importedDir))}, fileFormat: 'eprj3' }
          );
          if (!res?.uuid) throw new Error('LCEDA importProjectByProjectFile did not return a valid project handle');
          return { uuid: res.uuid };
          `,
          'utf-8',
        );
        await invokeCode(importSid, '', 120_000, { codeFile: importScriptPath });
      } finally {
        await closeSession(importSid, true);
      }
      isolatedEprj3File = findExportedEprj3(importedDir);
    } else {
      const target = resolveEprj3Target(options.projectPath, {
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: true,
      });
      canonicalSourcePath = target.rootDir;
      projectBaseName = basename(target.eprj3File, '.eprj3');
      const isolated = createIsolatedProjectCopy(target.rootDir, {
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: true,
      });
      ownedContainerDir = isolated.containerDir;
      isolatedEprj3File = isolated.eprj3File;
    }

    const opened = await openProjectSession(isolatedEprj3File, true);
    let raw: { pngExports?: Array<{ pageName: string; fileName: string; base64: string }> };
    try {
      const exportScript = `
const { projectBaseName, width, maxPages } = ${JSON.stringify({ projectBaseName, width, maxPages })};
const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('ow-' + Math.random(), ms, r));
const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
  reader.onerror = () => reject(new Error('FileReader failed to convert Blob to base64'));
  reader.readAsDataURL(blob);
});

let boards = [];
for (let attempt = 0; attempt < 20; attempt++) {
  boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
  if (boards.length > 0) break;
  await sleep(300);
}
const pages = [];
for (const b of boards) {
  if (!b?.schematic?.uuid) continue;
  const info = await eda.dmt_Schematic.getSchematicInfo(b.schematic.uuid).catch(() => null);
  for (const pg of info?.page || []) {
    if (pg?.uuid && !pages.some((p) => p.uuid === pg.uuid)) pages.push(pg);
  }
}
const pngExports = [];
for (const pg of pages.slice(0, maxPages)) {
  const tabId = await eda.dmt_EditorControl.openDocument(pg.uuid).catch(() => null);
  if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => false);
  }
  await sleep(250);
  const safePage = String(pg.name || pg.uuid).replace(/[<>:"/\\\\|?*]/g, '_');
  const fileName = projectBaseName + '_' + safePage + '.png';
  const pngBlob = await eda.sch_ManufactureData.getPngFile(fileName, { width });
  if (!pngBlob) continue;
  const base64 = await blobToBase64(pngBlob);
  if (!base64) continue;
  pngExports.push({ pageName: String(pg.name || pg.uuid), fileName, base64 });
}
return { pngExports };
`;
      const scriptFile = join(scriptDir, 'export-visual.js');
      writeFileSync(scriptFile, exportScript, 'utf-8');
      raw = await invokeCode<typeof raw>(opened.sessionId, '', 90_000, { codeFile: scriptFile });
    } finally {
      await closeSession(opened.sessionId, true);
    }

    const outDir = resolve(
      options.outputDir ?? join(tmpdir(), 'ohmwatch-visuals', randomBytes(6).toString('hex')),
    );
    mkdirSync(outDir, { recursive: true });
    const exportedPngPaths: Array<{ pageName: string; path: string }> = [];
    for (const item of raw.pngExports ?? []) {
      if (!item.base64) continue;
      const safeName = item.fileName.replace(/[<>:"/\\|?*]/g, '_');
      const fullPath = join(outDir, safeName);
      writeFileSync(fullPath, Buffer.from(item.base64, 'base64'));
      exportedPngPaths.push({ pageName: item.pageName, path: fullPath });
    }

    return {
      projectPath: canonicalSourcePath,
      outputDir: outDir,
      exportedPngPaths,
    };
  } finally {
    cleanupScratchDir(scriptDir);
    if (ownedContainerDir) cleanupOwnedTempDir(ownedContainerDir);
  }
}
