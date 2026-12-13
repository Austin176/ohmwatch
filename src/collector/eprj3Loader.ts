// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { closeSession, openProjectSession, validateSourceFile, type FormatValidateResult } from '../cli/lceda.ts';
import { cleanupOwnedTempDir, createIsolatedStageCopy, resolveTrustedProjectPath, type WorkspaceCopyOptions } from '../security/workspace.ts';
import { collectProjectSnapshot, type ProjectSnapshot } from './lcedaCollector.ts';

export interface UnannotatedSourceComponent { componentId: string; partId: string; designator: string }
export interface Eprj3ManifestInfo {
  rootDir: string; eprj3File: string; projectName: string;
  schematicFiles: string[]; pcbFiles: string[]; formatChecks: FormatValidateResult[];
  unannotatedParts: string[]; unannotatedComponents: UnannotatedSourceComponent[]; schParseMalformedLines: number;
}

const NON_COMPONENT_SYMBOL_DOCTYPES = new Set([18, 19, 20, 21, 22, 23]);
const DRAWING_FRAME_ATTR_KEYS = new Set(['Page Size', 'Title Block', 'Title Block Position', '@Page No', '@Page Count', '@Schematic Name']);
const EXCLUDED_DISCOVERY_DIRS = new Set(['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak']);

export function scanUnannotatedComponentsFromEsch2(
  esch2Files: string[], stats?: { malformedLines: number },
): UnannotatedSourceComponent[] {
  const result: UnannotatedSourceComponent[] = [];
  for (const file of esch2Files) {
    let inSchPage = false, currentSymbolUuid: string | null = null;
    const symbolDocTypes = new Map<string, number>();
    const comps = new Map<string, {
      componentId: string; partId: string; symbolUuid: string; addIntoBom: string;
      designator: string | null; hasDesignatorAttr: boolean; hasDrawingFrameAttr: boolean; hasGlobalNetAttr: boolean;
    }>();

    for (const rawLine of readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const sep = rawLine.indexOf('||');
      if (sep === -1) continue;
      let bodyStr = rawLine.slice(sep + 2).trim();
      if (bodyStr.endsWith('|')) bodyStr = bodyStr.slice(0, -1);
      try {
        const head = JSON.parse(rawLine.slice(0, sep)) as { type?: string; id?: string };
        const body = JSON.parse(bodyStr) as Record<string, unknown>;
        if (head.type === 'DOCHEAD') {
          inSchPage = body.docType === 'SCH_PAGE';
          currentSymbolUuid = body.docType === 'SYMBOL' ? String(body.uuid || head.id || '').trim() || null : null;
          continue;
        }
        if (currentSymbolUuid && head.type === 'META') {
          if (typeof body.docType === 'number' && Number.isFinite(body.docType)) symbolDocTypes.set(currentSymbolUuid, body.docType);
          continue;
        }
        if (!inSchPage) continue;
        if (head.type === 'COMPONENT' && head.id) {
          const partId = String(body.partId || '');
          if (/^pid|drawing-symbol|frame/i.test(partId)) continue;
          comps.set(head.id, {
            componentId: head.id, partId: partId.replace(/\.\d+$/, ''), symbolUuid: '', addIntoBom: '',
            designator: null, hasDesignatorAttr: false, hasDrawingFrameAttr: false, hasGlobalNetAttr: false,
          });
        } else if (head.type === 'ATTR') {
          const rec = comps.get(String(body.parentId || ''));
          if (!rec) continue;
          const attrKey = typeof body.key === 'string' ? body.key : '';
          if (attrKey === 'Symbol') rec.symbolUuid = String(body.value ?? '').trim();
          else if (attrKey === 'Add into BOM') rec.addIntoBom = String(body.value ?? '').trim();
          else if (attrKey === 'Designator') {
            rec.hasDesignatorAttr = true;
            rec.designator = body.value === null || body.value === undefined ? null : String(body.value).trim();
          } else if (attrKey === 'Global Net Name') rec.hasGlobalNetAttr = true;
          if (DRAWING_FRAME_ATTR_KEYS.has(attrKey)) rec.hasDrawingFrameAttr = true;
        }
      } catch { if (stats) stats.malformedLines++; }
    }

    for (const rec of comps.values()) {
      if (rec.addIntoBom.toLowerCase() === 'no' || rec.hasDrawingFrameAttr || (!rec.partId && !rec.hasDesignatorAttr)) continue;
      const symDocType = rec.symbolUuid ? symbolDocTypes.get(rec.symbolUuid) : undefined;
      if (symDocType !== undefined && NON_COMPONENT_SYMBOL_DOCTYPES.has(symDocType)) continue;
      if (rec.hasGlobalNetAttr && !rec.hasDesignatorAttr && rec.addIntoBom.toLowerCase() !== 'yes') continue;
      if (!rec.designator || rec.designator.includes('?')) {
        result.push({ componentId: rec.componentId, partId: rec.partId, designator: rec.designator || '?' });
      }
    }
  }
  return result;
}

function collectFilesByExt(dir: string, exts: string[], depth = 0): string[] {
  if (!existsSync(dir) || depth > 8) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  if (depth > 0 && entries.some((e) => e.isFile() && e.name.toLowerCase().endsWith('.eprj3'))) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DISCOVERY_DIRS.has(entry.name.toLowerCase())) out.push(...collectFilesByExt(full, exts, depth + 1));
    } else if (exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function resolveEprj3Target(
  inputPath: string, options?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): { rootDir: string; eprj3File: string } {
  const { realPath: abs } = resolveTrustedProjectPath(inputPath, options);
  if (statSync(abs).isFile()) {
    if (!abs.toLowerCase().endsWith('.eprj3')) throw new Error(`Expected a .eprj3 file or project directory, got: ${abs}`);
    const rootDir = dirname(abs);
    const siblings = readdirSync(rootDir).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
    if (siblings.length > 1) {
      throw new Error(`Ambiguous project directory (${rootDir}): found multiple .eprj3 files (${siblings.join(', ')}). Move each project into its own directory before scanning an explicit manifest.`);
    }
    return { rootDir, eprj3File: abs };
  }
  const candidates = readdirSync(abs).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
  if (!candidates.length) throw new Error(`No .eprj3 manifest file found inside directory: ${abs}`);
  if (candidates.length > 1) {
    throw new Error(`Ambiguous project directory (${abs}): found multiple .eprj3 files (${candidates.join(', ')}). Please pass the exact .eprj3 file path.`);
  }
  return { rootDir: abs, eprj3File: join(abs, candidates[0]!) };
}

export async function inspectEprj3OnDisk(
  inputPath: string, runFormatValidate = true, pathOptions?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): Promise<Eprj3ManifestInfo> {
  const { rootDir, eprj3File } = resolveEprj3Target(inputPath, pathOptions);
  const rawJson = JSON.parse(readFileSync(eprj3File, 'utf-8')) as { name?: string };
  const schematicFiles = collectFilesByExt(rootDir, ['.esch2']);
  const pcbFiles = collectFilesByExt(rootDir, ['.epcb2']);
  const formatChecks = runFormatValidate ? await Promise.all([...schematicFiles, ...pcbFiles].map(validateSourceFile)) : [];
  const parseStats = { malformedLines: 0 };
  const unannotatedComponents = scanUnannotatedComponentsFromEsch2(schematicFiles, parseStats);
  return {
    rootDir, eprj3File, projectName: rawJson.name || basename(rootDir), schematicFiles, pcbFiles, formatChecks,
    unannotatedParts: unannotatedComponents.map((c) => `${c.designator}[${c.partId}]`),
    unannotatedComponents, schParseMalformedLines: parseStats.malformedLines,
  };
}

export async function collectSnapshotFromStagedEprj3(stagedEprj3File: string, manifest: Eprj3ManifestInfo): Promise<ProjectSnapshot> {
  let sessionId: string | undefined;
  try {
    sessionId = (await openProjectSession(stagedEprj3File, true)).sessionId;
    const snapshot = await collectProjectSnapshot(sessionId, { waitForReady: true });
    snapshot.unannotatedFromSource = manifest.unannotatedParts;
    (snapshot as ProjectSnapshot & { unannotatedSourceComponents?: UnannotatedSourceComponent[] }).unannotatedSourceComponents = manifest.unannotatedComponents;
    return snapshot;
  } finally {
    if (sessionId) await closeSession(sessionId, true);
  }
}

export async function collectSnapshotFromEprj3(
  inputPath: string,
  options?: { stagingBaseDir?: string; validateFormat?: boolean; allowedRoots?: string[]; enforceAllowedRoots?: boolean; expectedSourceHash?: string },
): Promise<{ snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo }> {
  const pathOpts: WorkspaceCopyOptions = {
    baseTmpDir: options?.stagingBaseDir, allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true, expectedSourceHash: options?.expectedSourceHash,
  };
  const manifest = await inspectEprj3OnDisk(inputPath, false, pathOpts);
  const staged = createIsolatedStageCopy(manifest.rootDir, pathOpts);
  try {
    const formatPromise = (options?.validateFormat ?? true)
      ? Promise.all([...manifest.schematicFiles, ...manifest.pcbFiles].map(validateSourceFile))
      : Promise.resolve<FormatValidateResult[]>([]);
    const [snapshot, formatChecks] = await Promise.all([collectSnapshotFromStagedEprj3(staged.eprj3File, manifest), formatPromise]);
    manifest.formatChecks = formatChecks;
    return { snapshot, manifest };
  } finally {
    cleanupOwnedTempDir(staged.containerDir, options?.stagingBaseDir);
  }
}
