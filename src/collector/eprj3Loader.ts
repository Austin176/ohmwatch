// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  closeSession,
  invokeCode,
  openProjectSession,
  validateSourceFile,
  type FormatValidateResult,
} from '../cli/lceda.ts';
import {
  cleanupOwnedTempDir,
  createIsolatedStageCopy,
  resolveTrustedProjectPath,
  type WorkspaceCopyOptions,
} from '../security/workspace.ts';
import { collectProjectSnapshot, type ProjectSnapshot } from './lcedaCollector.ts';

export interface UnannotatedSourceComponent {
  componentId: string;
  partId: string;
  designator: string;
}

export interface Eprj3ManifestInfo {
  rootDir: string;
  eprj3File: string;
  projectName: string;
  schematicFiles: string[];
  pcbFiles: string[];
  formatChecks: FormatValidateResult[];
  unannotatedParts: string[];
  unannotatedComponents: UnannotatedSourceComponent[];
  schParseMalformedLines: number;
}

const NON_COMPONENT_SYMBOL_DOCTYPES = new Set([18, 19, 20, 21, 22, 23]);
const DRAWING_FRAME_ATTR_KEYS = new Set([
  'Page Size',
  'Title Block',
  'Title Block Position',
  '@Page No',
  '@Page Count',
  '@Schematic Name',
]);

/**
 * Directly parses .esch2 record streams on disk (100% pure read-only) to find
 * SCH_PAGE components whose Designator attribute is null, empty, or ends with '?'.
 * Excludes non-BOM schematic symbols (drawing frames, power/net flags, net ports,
 * short symbols) using embedded SYMBOL META.docType (18/19/20/21/22/23) and
 * frame/net-flag attributes.
 */
export function scanUnannotatedComponentsFromEsch2(
  esch2Files: string[],
  stats?: { malformedLines: number },
): UnannotatedSourceComponent[] {
  const result: UnannotatedSourceComponent[] = [];
  for (const file of esch2Files) {
    const lines = readFileSync(file, 'utf-8').split(/\r?\n/);
    let inSchPage = false;
    let currentSymbolUuid: string | null = null;
    const symbolDocTypes = new Map<string, number>();
    const comps = new Map<
      string,
      {
        componentId: string;
        partId: string;
        symbolUuid: string;
        addIntoBom: string;
        designator: string | null;
        hasDesignatorAttr: boolean;
        hasDrawingFrameAttr: boolean;
        hasGlobalNetAttr: boolean;
      }
    >();

    for (const rawLine of lines) {
      const sep = rawLine.indexOf('||');
      if (sep === -1) continue;
      const headStr = rawLine.slice(0, sep);
      let bodyStr = rawLine.slice(sep + 2).trim();
      if (bodyStr.endsWith('|')) bodyStr = bodyStr.slice(0, -1);

      try {
        const head = JSON.parse(headStr) as { type?: string; id?: string };
        const body = JSON.parse(bodyStr) as Record<string, unknown>;

        if (head.type === 'DOCHEAD') {
          inSchPage = body.docType === 'SCH_PAGE';
          currentSymbolUuid =
            body.docType === 'SYMBOL'
              ? String(body.uuid || head.id || '').trim() || null
              : null;
          continue;
        }
        if (currentSymbolUuid && head.type === 'META') {
          if (typeof body.docType === 'number' && Number.isFinite(body.docType)) {
            symbolDocTypes.set(currentSymbolUuid, body.docType);
          }
          continue;
        }
        if (!inSchPage) continue;

        if (head.type === 'COMPONENT' && head.id) {
          const partId = String(body.partId || '');
          if (/^pid|drawing-symbol|frame/i.test(partId)) continue;
          comps.set(head.id, {
            componentId: head.id,
            partId: partId.replace(/\.\d+$/, ''),
            symbolUuid: '',
            addIntoBom: '',
            designator: null,
            hasDesignatorAttr: false,
            hasDrawingFrameAttr: false,
            hasGlobalNetAttr: false,
          });
        } else if (head.type === 'ATTR') {
          const parentId = String(body.parentId || '');
          const rec = comps.get(parentId);
          if (!rec) continue;
          const attrKey = typeof body.key === 'string' ? body.key : '';
          if (attrKey === 'Symbol') {
            rec.symbolUuid = String(body.value ?? '').trim();
          } else if (attrKey === 'Add into BOM') {
            rec.addIntoBom = String(body.value ?? '').trim();
          } else if (attrKey === 'Designator') {
            rec.hasDesignatorAttr = true;
            rec.designator = body.value === null || body.value === undefined ? null : String(body.value).trim();
          } else if (attrKey === 'Global Net Name') {
            rec.hasGlobalNetAttr = true;
          }
          if (DRAWING_FRAME_ATTR_KEYS.has(attrKey)) {
            rec.hasDrawingFrameAttr = true;
          }
        }
      } catch {
        if (stats) stats.malformedLines++;
      }
    }

    for (const rec of comps.values()) {
      if (rec.addIntoBom.toLowerCase() === 'no') continue;
      if (rec.hasDrawingFrameAttr) continue;
      const symDocType = rec.symbolUuid ? symbolDocTypes.get(rec.symbolUuid) : undefined;
      if (symDocType !== undefined && NON_COMPONENT_SYMBOL_DOCTYPES.has(symDocType)) continue;
      if (rec.hasGlobalNetAttr && !rec.hasDesignatorAttr && rec.addIntoBom.toLowerCase() !== 'yes') continue;
      if (!rec.designator || rec.designator.includes('?')) {
        result.push({
          componentId: rec.componentId,
          partId: rec.partId,
          designator: rec.designator || '?',
        });
      }
    }
  }
  return result;
}

export function scanUnannotatedFromEsch2(
  esch2Files: string[],
  stats?: { malformedLines: number },
): string[] {
  return scanUnannotatedComponentsFromEsch2(esch2Files, stats).map((c) => `${c.designator}[${c.partId}]`);
}

const EXCLUDED_DISCOVERY_DIRS = new Set(['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak']);

function collectFilesByExt(dir: string, exts: string[], depth = 0): string[] {
  if (!existsSync(dir) || depth > 8) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DISCOVERY_DIRS.has(entry.name.toLowerCase())) continue;
      out.push(...collectFilesByExt(full, exts, depth + 1));
    } else if (exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function resolveEprj3Target(
  inputPath: string,
  options?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): { rootDir: string; eprj3File: string } {
  const { realPath: abs } = resolveTrustedProjectPath(inputPath, options);
  const st = statSync(abs);
  if (st.isFile()) {
    if (!abs.toLowerCase().endsWith('.eprj3')) {
      throw new Error(`Expected a .eprj3 file or project directory, got: ${abs}`);
    }
    return { rootDir: dirname(abs), eprj3File: abs };
  }

  const eprj3Candidates = readdirSync(abs)
    .filter((n) => n.toLowerCase().endsWith('.eprj3'))
    .sort();
  if (eprj3Candidates.length === 0) {
    throw new Error(`No .eprj3 manifest file found inside directory: ${abs}`);
  }
  // P2-44: Reject ambiguous directories with multiple .eprj3 manifests instead of silently picking [0]
  if (eprj3Candidates.length > 1) {
    throw new Error(
      `Ambiguous project directory (${abs}): found multiple .eprj3 files (${eprj3Candidates.join(', ')}). Please pass the exact .eprj3 file path.`,
    );
  }
  return { rootDir: abs, eprj3File: join(abs, eprj3Candidates[0]) };
}

export async function inspectEprj3OnDisk(
  inputPath: string,
  runFormatValidate = true,
  pathOptions?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): Promise<Eprj3ManifestInfo> {
  const { rootDir, eprj3File } = resolveEprj3Target(inputPath, pathOptions);
  const rawJson = JSON.parse(readFileSync(eprj3File, 'utf-8')) as { name?: string };
  // P2-45: Recursively discover .esch2 / .epcb2 across the whole project root instead of hardcoding sch/ & pcb/
  const schematicFiles = collectFilesByExt(rootDir, ['.esch2']);
  const pcbFiles = collectFilesByExt(rootDir, ['.epcb2']);

  const formatChecks: FormatValidateResult[] = [];
  if (runFormatValidate) {
    for (const f of [...schematicFiles, ...pcbFiles]) {
      formatChecks.push(await validateSourceFile(f));
    }
  }

  const parseStats = { malformedLines: 0 };
  const unannotatedComponents = scanUnannotatedComponentsFromEsch2(schematicFiles, parseStats);
  const unannotatedParts = unannotatedComponents.map((c) => `${c.designator}[${c.partId}]`);

  return {
    rootDir,
    eprj3File,
    projectName: rawJson.name || basename(rootDir),
    schematicFiles,
    pcbFiles,
    formatChecks,
    unannotatedParts,
    unannotatedComponents,
    schParseMalformedLines: parseStats.malformedLines,
  };
}

/**
 * Opens an already-isolated staged `.eprj3` file in headless LCEDA Pro, collects the full
 * ProjectSnapshot, attaches on-disk unannotated source metadata, and destroys the session.
 * Caller is responsible for staging isolation and temp container cleanup.
 */
export async function collectSnapshotFromStagedEprj3(
  stagedEprj3File: string,
  manifest: Eprj3ManifestInfo,
): Promise<ProjectSnapshot> {
  let sessionId: string | undefined;
  try {
    const opened = await openProjectSession(stagedEprj3File, true);
    sessionId = opened.sessionId;

    // Poll until asynchronous .eprj3 loading finishes inside the headless renderer, then open sheet 1
    await invokeCode(
      sessionId,
      `
        const sleep = (ms) => new Promise(r => eda.sys_Timer.setTimeoutTimer('ow-' + Math.random(), ms, r));
        let proj = null;
        for (let i = 0; i < 40; i++) {
          proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
          if (proj && proj.uuid) break;
          await sleep(250);
        }
        if (!proj || !proj.uuid) {
          throw new Error('Timed out waiting for headless .eprj3 project load');
        }
        await eda.dmt_Project.waitForReady().catch(() => false);
        const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
        const schUuid = boards[0]?.schematic?.uuid;
        if (schUuid) {
          const schInfo = await eda.dmt_Schematic.getSchematicInfo(schUuid).catch(() => null);
          const pageUuid = schInfo?.page?.[0]?.uuid;
          if (pageUuid) {
            const tabId = await eda.dmt_EditorControl.openDocument(pageUuid).catch(() => null);
            if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
              await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => false);
            }
          }
        }
        return proj.uuid;
      `,
      30_000,
    );

    const snapshot = await collectProjectSnapshot(sessionId);
    snapshot.unannotatedFromSource = manifest.unannotatedParts;
    (snapshot as ProjectSnapshot & { unannotatedSourceComponents?: UnannotatedSourceComponent[] }).unannotatedSourceComponents =
      manifest.unannotatedComponents;
    return snapshot;
  } finally {
    if (sessionId) {
      await closeSession(sessionId, true);
    }
  }
}

/**
 * Opens a .eprj3 project inside an isolated temporary staging directory (defaulting to
 * `<cwd>/.ohmwatch-tmp`) using `lceda-pro open --headless true`, collects the full
 * ProjectSnapshot, and destroys the headless session + staging directory afterwards.
 *
 * Guarantees 100% zero side effects on the user's original .eprj3 project files.
 */
export async function collectSnapshotFromEprj3(
  inputPath: string,
  options?: {
    stagingBaseDir?: string;
    validateFormat?: boolean;
    allowedRoots?: string[];
    enforceAllowedRoots?: boolean;
  },
): Promise<{ snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo }> {
  const pathOpts: WorkspaceCopyOptions = {
    baseTmpDir: options?.stagingBaseDir,
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true,
  };
  const manifest = await inspectEprj3OnDisk(inputPath, options?.validateFormat ?? true, pathOpts);
  const staged = createIsolatedStageCopy(manifest.rootDir, pathOpts);

  try {
    const snapshot = await collectSnapshotFromStagedEprj3(staged.eprj3File, manifest);
    return { snapshot, manifest };
  } finally {
    cleanupOwnedTempDir(staged.containerDir, options?.stagingBaseDir);
  }
}
