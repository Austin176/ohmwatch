// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { closeScanSession, openScanSession, validateSourceFile, type FormatValidateResult } from '../cli/lceda.ts';
import { cleanupOwnedTempDir, createIsolatedStageCopy, resolveTrustedProjectPath, type WorkspaceCopyOptions } from '../security/workspace.ts';
import { collectOfflineSnapshotFromProject } from './offlineEdaParser.ts';
import { combineBoardSnapshots, collectProjectSnapshot, summarizeViaIssues, type ProjectSnapshot } from './lcedaCollector.ts';

export interface UnannotatedSourceComponent { pageId?: string; componentId: string; partId: string; designator: string }
export interface Eprj3ManifestInfo {
  rootDir: string; eprj3File: string; projectName: string;
  schematicFiles: string[]; pcbFiles: string[]; formatChecks: FormatValidateResult[];
  unannotatedParts: string[]; unannotatedComponents: UnannotatedSourceComponent[]; schParseMalformedLines: number;
}

const NON_COMPONENT_SYMBOL_DOCTYPES = new Set([18, 19, 20, 21, 22, 23]);
const DRAWING_FRAME_ATTR_KEYS = new Set(['Page Size', 'Title Block', 'Title Block Position', '@Page No', '@Page Count', '@Schematic Name']);
const EXCLUDED_DISCOVERY_DIRS = new Set(['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak', '__macosx']);

export function scanUnannotatedComponentsFromEsch2(
  esch2Files: string[], stats?: { malformedLines: number },
): UnannotatedSourceComponent[] {
  const result: UnannotatedSourceComponent[] = [];
  for (const file of esch2Files) {
    let pageId = '', inSchPage = false, currentSymbolUuid: string | null = null;
    const symbolDocTypes = new Map<string, number>();
    const comps = new Map<string, {
      pageId: string; componentId: string; partId: string; symbolUuid: string; addIntoBom: string;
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
          pageId = inSchPage ? String(body.uuid || '') : '';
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
            pageId, componentId: head.id, partId: partId.replace(/\.\d+$/, ''), symbolUuid: '', addIntoBom: '',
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
        result.push({ ...(rec.pageId ? {pageId: rec.pageId} : {}), componentId: rec.componentId, partId: rec.partId, designator: rec.designator || '?' });
      }
    }
  }
  return result;
}

export function collectFilesByExt(dir: string, exts: string[], warnings: string[] = [], depth = 0): string[] {
  if (!existsSync(dir)) return [];
  if (depth > 8) { warnings.push('PROJECT_DEPTH_UNKNOWN: ' + dir); return []; }
  const entries = readdirSync(dir, { withFileTypes: true });
  const manifests = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.eprj3'));
  if (manifests.length && exts.includes('.eprj3')) return manifests.map(e => join(dir, e.name));
  if (depth > 0 && manifests.length) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DISCOVERY_DIRS.has(entry.name.toLowerCase())) out.push(...collectFilesByExt(full, exts, warnings, depth + 1));
    } else if (entry.isFile() && exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function resolveEprj3Target(
  inputPath: string, options?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): { rootDir: string; eprj3File: string } {
  const { realPath: abs } = resolveTrustedProjectPath(inputPath, options);
  return selectManifest(abs);
}

export function selectManifest(abs: string, offlineWarnings?: string[]) {
  if (statSync(abs).isFile()) {
    if (!abs.toLowerCase().endsWith('.eprj3')) throw new Error(`Expected a .eprj3 file or project directory, got: ${abs}`);
    const rootDir = dirname(abs);
    const siblings = readdirSync(rootDir).filter((n) => n.toLowerCase().endsWith('.eprj3')).sort();
    if (!offlineWarnings && siblings.length > 1) {
      throw new Error(`Ambiguous project directory (${rootDir}): found multiple .eprj3 files (${siblings.join(', ')}). Move each project into its own directory before scanning an explicit manifest.`);
    }
    return { rootDir, eprj3File: abs };
  }
  const candidates = offlineWarnings ? collectFilesByExt(abs, ['.eprj3'], offlineWarnings)
    : readdirSync(abs, { withFileTypes: true }).filter(e => e.isFile() && e.name.toLowerCase().endsWith('.eprj3')).map(e => join(abs, e.name));
  if (!candidates.length && offlineWarnings) return {rootDir: abs, eprj3File: ''};
  if (!candidates.length) throw new Error(`No .eprj3 manifest file found inside directory: ${abs}`);
  if (candidates.length > 1) {
    throw new Error(`Ambiguous project directory (${abs}): found multiple .eprj3 files (${candidates.join(', ')}). Please pass the exact .eprj3 file path.`);
  }
  return { rootDir: dirname(candidates[0]!), eprj3File: candidates[0]! };
}

export async function inspectEprj3OnDisk(
  inputPath: string, runFormatValidate = true, pathOptions?: { allowedRoots?: string[]; enforceAllowedRoots?: boolean },
): Promise<Eprj3ManifestInfo> {
  const { rootDir, eprj3File } = resolveEprj3Target(inputPath, pathOptions);
  const rawJson = JSON.parse(readFileSync(eprj3File, 'utf-8')) as { name?: string };
  const discoveryWarnings: string[] = [];
  const schematicFiles = collectFilesByExt(rootDir, ['.esch2'], discoveryWarnings);
  if (discoveryWarnings.length) throw new Error(discoveryWarnings.join(', '));
  const pcbFiles = collectFilesByExt(rootDir, ['.epcb2']);
  const formatChecks = runFormatValidate ? await Promise.all([...schematicFiles, ...pcbFiles].map((file) => validateSourceFile(file))) : [];
  const parseStats = { malformedLines: 0 };
  const unannotatedComponents = scanUnannotatedComponentsFromEsch2(schematicFiles, parseStats);
  return {
    rootDir, eprj3File, projectName: rawJson.name || basename(rootDir), schematicFiles, pcbFiles, formatChecks,
    unannotatedParts: unannotatedComponents.map((c) => `${c.designator}[${c.partId}]`),
    unannotatedComponents, schParseMalformedLines: parseStats.malformedLines,
  };
}

// The live response is capped. Only recover omitted geometry when the original
// staged board, every returned segment and the full per-net counts agree.
function completeTraces(board: ProjectSnapshot, source: ProjectSnapshot): void {
  const traces = source.pcbTraceSegments, sample = board.pcbTraceSegments, routing = board.pcbRouting;
  if (!sample?.length || !traces || sample.length >= traces.length || traces.length !== routing?.totalTraceSegments) return;
  const byId = new Map(traces.map(t => [t.id, t]));
  if (byId.size !== traces.length || byId.has(undefined)) return;
  const counts = new Map(routing.netTraces.map(t => [t.net, { count: t.segmentCount, length: t.totalLengthMil, width: Infinity }]));
  if (counts.size !== routing.netTraces.length) return;
  for (const t of traces) {
    const remaining = counts.get(t.net);
    if (!remaining || remaining.count <= 0 || t.estimatedSize) return;
    remaining.count--;
    remaining.length -= Math.hypot(t.x2Mil - t.x1Mil, t.y2Mil - t.y1Mil);
    remaining.width = Math.min(remaining.width, t.widthMil);
  }
  for (const net of routing.netTraces) {
    const left = counts.get(net.net)!;
    if (left.count || !(Math.abs(left.length) <= 0.051) || !(Math.abs(left.width - net.minWidthMil) <= 0.01)) return;
  }
  for (const t of sample) {
    const s = byId.get(t.id);
    if (!s || s.net !== t.net || s.layer !== t.layer ||
        Math.hypot(s.x1Mil - t.x1Mil, s.y1Mil - t.y1Mil) > 0.01 ||
        Math.hypot(s.x2Mil - t.x2Mil, s.y2Mil - t.y2Mil) > 0.01 || Math.abs(s.widthMil - t.widthMil) > 0.01) return;
    byId.delete(t.id);
  }
  board.pcbTraceSegments = traces;
}

function refineViaDimensions(board: ProjectSnapshot, source: ProjectSnapshot): void {
  const live = board.pcbVias, vias = source.pcbVias;
  if (!live?.length || !vias || live.length !== vias.length || live.length !== board.pcbRouting?.totalVias) return;
  const byId = new Map(vias.map(v => [v.id, v]));
  if (byId.size !== vias.length) return;
  const agrees = (raw: number, value: number) => Math.abs(raw - value) <= 0.0051 || Math.round(raw * 5) / 5 === value;
  for (const v of live) {
    const ref = byId.get(v.id);
    if (!v.id || !ref || ref.estimatedSize || ref.net !== v.net || v.layers ||
        !(Math.hypot(v.xMil - ref.xMil, v.yMil - ref.yMil) <= 0.01) ||
        !agrees(ref.diameterMil, v.diameterMil) || !agrees(ref.holeDiameterMil, v.holeDiameterMil)) return;
    byId.delete(v.id);
  }
  board.pcbVias = vias;
  Object.assign(board.pcbRouting, summarizeViaIssues(vias));
}

export function supplementStagedGeometry(board: ProjectSnapshot, source?: ProjectSnapshot): void {
  if (!board.pcbDrillIssues?.includes('FOOTPRINT_DRILLS_UNAVAILABLE') || !source?.pcbPads?.length ||
      source.boardId !== board.boardId || source.malformedRecordCount || source.pcbDrcState === 'unknown' || source.offlineCoverageWarnings?.some(w => /BOARD_SCOPE_UNKNOWN|RECORDS_SKIPPED|Reuse Block/.test(w))) return;
  const placements = new Map(source.pcbComponents?.map(c => [c.designator, c]));
  if (!board.pcbComponents?.length || board.pcbComponents.length !== placements.size ||
      placements.size !== source.pcbComponents?.length ||
      new Set(board.pcbComponents.map(c => c.designator)).size !== placements.size) return;
  for (const c of board.pcbComponents) {
    const ref = placements.get(c.designator);
    if (!ref || c.layer !== ref.layer || !Number.isFinite(c.xMil + c.yMil + ref.xMil + ref.yMil) ||
        Math.hypot(c.xMil - ref.xMil, c.yMil - ref.yMil) > 0.1 ||
        (c.rotationDeg != null && ref.rotationDeg != null && Math.abs((c.rotationDeg - ref.rotationDeg) % 360) > 0.01)) return;
  }
  completeTraces(board, source);
  refineViaDimensions(board, source);
  const refs = new Set(source.pcbPads.map(p => p.designator));
  if (board.pcbComponents.some(c => !refs.has(c.designator))) return;
  const drills = source.pcbPads.filter(p => p.drillMil);
  const live = new Map(board.pcbPadDrills?.map(p => [p.id, p]));
  if (live.size !== drills.length || live.size !== board.pcbPadDrills?.length) return;
  for (const p of drills) {
    const id = p.id?.replace(':', '');
    const match = live.get(id);
    // Live coordinates are rounded to tenths of a mil, diameters to hundredths.
    if (!id || !match?.drillMil || Math.hypot(p.xMil - match.xMil, p.yMil - match.yMil) > 0.1 ||
        Math.abs(p.drillMil! - match.drillMil) > 0.01 ||
        Math.abs((p.slotLengthMil ?? 0) - (match.slotLengthMil ?? 0)) > 0.01) return;
    live.delete(id);
  }
  // Resolve library names without replacing the native schematic or its netlist.
  const schematic = new Map(source.components.map(c => [c.uniqueId, c]));
  for (const c of board.components) {
    const ref = schematic.get(c.uniqueId);
    if (ref?.libraryFootprint && ref.partNumber === c.partNumber && ref.designator === c.designator)
      c.libraryFootprint = ref.libraryFootprint;
  }
  for (const c of board.pcbComponents) c.footprint ||= placements.get(c.designator)?.footprint;
  const areas = source.pcbCopperAreas;
  if (areas?.length && board.pcbCopperAreas?.length && board.pcbCopperAreas.every(p =>
    p.id && areas.some(q => p.id === q.id && p.net === q.net && p.layer === q.layer && q.pourType === 'poured')))
    board.pcbCopperAreas = areas;
  board.pcbPadDrills = drills;
  board.pcbRoundCutouts = source.pcbRoundCutouts;
  board.pcbDrillIssues = board.pcbDrillIssues.filter(i => i !== 'FOOTPRINT_DRILLS_UNAVAILABLE');
}

export async function collectSnapshotFromStagedEprj3(stagedEprj3File: string, manifest: Eprj3ManifestInfo, signal?: AbortSignal): Promise<ProjectSnapshot> {
  const session = await openScanSession(stagedEprj3File, signal);
  try {
    let snapshot = await collectProjectSnapshot(session.sessionId, { waitForReady: true, signal });
    if (snapshot.pcbDrillIssues?.includes('FOOTPRINT_DRILLS_UNAVAILABLE')) {
      let source: ProjectSnapshot | undefined;
      try { source = collectOfflineSnapshotFromProject(stagedEprj3File); }
      catch { /* Keep the explicit incomplete-drill flag on unreadable sources. */ }
      if (snapshot.boards) {
        for (const board of snapshot.boards) supplementStagedGeometry(board, source?.boards?.find(b => b.boardId === board.boardId));
        snapshot = combineBoardSnapshots(snapshot.boards);
      } else if (!source?.boards) supplementStagedGeometry(snapshot, source);
    }
    for (const board of snapshot.boards ?? []) {
      const parts = manifest.unannotatedComponents.filter(c => c.pageId && board.schematicPageIds?.includes(c.pageId));
      board.unannotatedFromSource = parts.map(c => c.designator + '[' + c.partId + ']');
    }
    snapshot.unannotatedFromSource = manifest.unannotatedParts;
    (snapshot as ProjectSnapshot & { unannotatedSourceComponents?: UnannotatedSourceComponent[] }).unannotatedSourceComponents = manifest.unannotatedComponents;
    return snapshot;
  } finally {
    await closeScanSession(session);
  }
}

export async function collectSnapshotFromEprj3(
  inputPath: string,
  options?: { stagingBaseDir?: string; validateFormat?: boolean; allowedRoots?: string[]; enforceAllowedRoots?: boolean; expectedSourceHash?: string; signal?: AbortSignal },
): Promise<{ snapshot: ProjectSnapshot; manifest: Eprj3ManifestInfo }> {
  const pathOpts: WorkspaceCopyOptions = {
    baseTmpDir: options?.stagingBaseDir, allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true, expectedSourceHash: options?.expectedSourceHash,
  };
  options?.signal?.throwIfAborted();
  const manifest = await inspectEprj3OnDisk(inputPath, false, pathOpts);
  const staged = createIsolatedStageCopy(manifest.rootDir, pathOpts);
  try {
    const snapshot = await collectAndValidateStagedEprj3(staged.eprj3File, manifest, options);
    return { snapshot, manifest };
  } finally {
    cleanupOwnedTempDir(staged.containerDir, options?.stagingBaseDir);
  }
}

export async function collectAndValidateStagedEprj3(
  stagedFile: string,
  manifest: Eprj3ManifestInfo,
  { validateFormat = true, signal }: { validateFormat?: boolean; signal?: AbortSignal } = {},
): Promise<ProjectSnapshot> {
  const stagedRoot = dirname(stagedFile);
  const files = validateFormat ? [...manifest.schematicFiles, ...manifest.pcbFiles] : [];
  const checks = files.map(async (file) => {
    const stagedPath = join(stagedRoot, relative(manifest.rootDir, file));
    const result = await validateSourceFile(stagedPath, signal);
    // Keep the source path in reports after the temporary copy is removed.
    return { ...result, file };
  });
  // Await every owned command, including the session's finally, before removing staging.
  const [snapshot, ...formats] = await Promise.allSettled([
    collectSnapshotFromStagedEprj3(stagedFile, manifest, signal),
    ...checks,
  ] as const);
  if (snapshot.status === 'rejected') throw snapshot.reason;
  manifest.formatChecks = formats.map((format) => {
    if (format.status === 'rejected') throw format.reason;
    return format.value;
  });
  return snapshot.value;
}
