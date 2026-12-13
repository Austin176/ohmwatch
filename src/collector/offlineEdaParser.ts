// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { parseEpro2SchematicRecordStream, readZipEntry, zipEntries, type Epro2SchematicParseResult } from './epro2Schema.ts';
import { scanUnannotatedComponentsFromEsch2, type UnannotatedSourceComponent } from './eprj3Loader.ts';
import type {
  PcbComponentPlacement, PcbCopperAreaSummary, PcbNetTraceSummary, PcbPadSummary,
  PcbTraceSegment, PcbViaIssueSummary, PcbViaRecord, ProjectComponent, ProjectNet, ProjectSnapshot,
} from './lcedaCollector.ts';

const EXCLUDED_DIRS = new Set(['.ohmwatch-tmp', '.git', 'node_modules', 'backup', 'bak', '__macosx']);
const num = (v: unknown, fallback = 0): number => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : fallback; };
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const isCopperLayer = (l: number) => l === 1 || l === 2 || (l >= 15 && l <= 46);

function collectFilesRecursive(dir: string, exts: string[], depth = 0): string[] {
  if (!existsSync(dir) || depth > 8) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!EXCLUDED_DIRS.has(ent.name.toLowerCase())) out.push(...collectFilesRecursive(full, exts, depth + 1));
    } else if (exts.some((ext) => ent.name.toLowerCase().endsWith(ext))) out.push(full);
  }
  return out;
}

interface ParsedPcbData {
  boardCount: number; traceSegments: PcbTraceSegment[]; vias: PcbViaRecord[]; pads: PcbPadSummary[];
  copperAreas: PcbCopperAreaSummary[]; components: PcbComponentPlacement[]; copperLayerIds: Set<number>;
}

export function parsePcbRecordStream(text: string): ParsedPcbData {
  const traceSegments: PcbTraceSegment[] = [], vias: PcbViaRecord[] = [], pads: PcbPadSummary[] = [];
  const copperAreas: PcbCopperAreaSummary[] = [], compMap = new Map<string, PcbComponentPlacement>(), copperLayerIds = new Set<number>();
  let boardCount = 0, inPcb = false;

  for (const raw of text.split(/\r?\n/)) {
    const sep = raw.indexOf('||');
    if (sep === -1) continue;
    let bodyStr = raw.slice(sep + 2).trim();
    if (bodyStr.endsWith('|')) bodyStr = bodyStr.slice(0, -1);
    let head: { type?: string; id?: string }, body: Record<string, unknown>;
    try { head = JSON.parse(raw.slice(0, sep)); body = JSON.parse(bodyStr); } catch { continue; }
    const type = str(head.type).toUpperCase(), id = str(head.id);
    if (type === 'DOCHEAD') { inPcb = str(body.docType).toUpperCase() === 'PCB'; if (inPcb) boardCount++; continue; }
    if (!inPcb) continue;

    if (type === 'LINE' || type === 'TRACK') {
      const layer = num(body.layer ?? body.layerId, 1);
      if (isCopperLayer(layer)) {
        copperLayerIds.add(layer);
        const w = num(body.width ?? body.lineWidth ?? body.strokeWidth, 10);
        const x1 = num(body.startX ?? body.x1), y1 = num(body.startY ?? body.y1), x2 = num(body.endX ?? body.x2), y2 = num(body.endY ?? body.y2);
        if (x1 !== x2 || y1 !== y2) traceSegments.push({ id: id || undefined, net: str(body.net ?? body.netName), layer, x1Mil: x1, y1Mil: y1, x2Mil: x2, y2Mil: y2, widthMil: w > 0 ? w : 10 });
      }
    } else if (type === 'VIA') {
      const hole = num(body.holeDiameter ?? body.drill ?? body.holeRadius ? num(body.holeRadius) * 2 : 12, 12);
      const dia = num(body.diameter ?? body.outerDiameter ?? body.radius ? num(body.radius) * 2 : 24, 24);
      vias.push({ id: id || undefined, net: str(body.net ?? body.netName), xMil: num(body.x ?? body.centerX), yMil: num(body.y ?? body.centerY), holeDiameterMil: hole > 0 ? hole : 12, diameterMil: dia > 0 ? dia : 24 });
    } else if (type === 'PAD') {
      const layer = num(body.layer ?? body.layerId, 1);
      if (layer === 1 || layer === 2) copperLayerIds.add(layer);
      const w = num(body.width ?? body.sizeX, 30), h = num(body.height ?? body.sizeY, w);
      pads.push({
        id: id || undefined, designator: str(body.designator ?? body.parentDesignator ?? ''), pinNumber: str(body.number ?? body.padNumber),
        net: str(body.net ?? body.netName), layer, xMil: num(body.x ?? body.centerX), yMil: num(body.y ?? body.centerY),
        padWidthMil: w > 0 ? w : 30, padHeightMil: h > 0 ? h : 30, drillMil: body.holeDiameter !== undefined ? num(body.holeDiameter) : undefined,
      });
    } else if (type === 'POUR' || type === 'POURED' || type === 'FILL') {
      const layer = num(body.layer ?? body.layerId, 1);
      if (isCopperLayer(layer)) { copperLayerIds.add(layer); copperAreas.push({ id: id || undefined, net: str(body.net ?? body.netName), layer, pourType: type.toLowerCase() }); }
    } else if (type === 'COMPONENT' && id) {
      compMap.set(id, { designator: str(body.designator || body.name || ''), footprint: str(body.footprint || body.footprintName || ''), xMil: num(body.x), yMil: num(body.y), rotationDeg: num(body.rotation), layer: num(body.layer ?? body.layerId, 1) });
    } else if (type === 'ATTR') {
      const comp = compMap.get(str(body.parentId)), key = str(body.key), val = str(body.value);
      if (comp && val) { if (key === 'Designator') comp.designator = val; if (key === 'Footprint') comp.footprint = val; }
    }
  }
  return { boardCount, traceSegments, vias, pads, copperAreas, components: [...compMap.values()].filter((c) => Boolean(c.designator)), copperLayerIds };
}

function buildPcbRoutingSummary(pcb: ParsedPcbData): ProjectSnapshot['pcbRouting'] {
  const netMap = new Map<string, PcbNetTraceSummary>();
  for (const s of pcb.traceSegments) {
    const net = s.net || '(unassigned)', len = Math.hypot(s.x2Mil - s.x1Mil, s.y2Mil - s.y1Mil);
    const cur = netMap.get(net) ?? { net, segmentCount: 0, totalLengthMil: 0, minWidthMil: Infinity, narrowLengthMil: 0, sub8MilLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 };
    cur.segmentCount++; cur.totalLengthMil += len;
    if (s.widthMil < cur.minWidthMil) cur.minWidthMil = s.widthMil;
    if (s.widthMil < 10) cur.narrowLengthMil += len;
    if (s.widthMil < 8) cur.sub8MilLengthMil = (cur.sub8MilLengthMil ?? 0) + len;
    if (s.widthMil < 5) cur.sub5MilLengthMil += len;
    if (s.widthMil < 3.5) cur.sub3p5MilLengthMil += len;
    netMap.set(net, cur);
  }
  const upchargeVias: PcbViaIssueSummary[] = [], extremeVias: PcbViaIssueSummary[] = [], annularRingVias: PcbViaIssueSummary[] = [];
  for (const v of pcb.vias) {
    const item = { net: v.net, holeDiameterMil: v.holeDiameterMil, diameterMil: v.diameterMil, x: v.xMil, y: v.yMil };
    if (v.holeDiameterMil < 6) extremeVias.push(item);
    else if (v.holeDiameterMil < 12) upchargeVias.push(item);
    if ((v.diameterMil - v.holeDiameterMil) / 2 < 4) annularRingVias.push(item);
  }
  const hasInner = [...pcb.copperLayerIds].some((id) => id >= 15 && id <= 46);
  const r1 = (n: number) => Number(n.toFixed(1));
  return {
    hasRouting: pcb.traceSegments.length > 0 || pcb.vias.length > 0,
    copperLayerCount: hasInner ? Math.max(4, pcb.copperLayerIds.size) : 2,
    totalTraceSegments: pcb.traceSegments.length, totalVias: pcb.vias.length,
    netTraces: [...netMap.values()].map((e) => ({
      ...e, totalLengthMil: r1(e.totalLengthMil), minWidthMil: Number((Number.isFinite(e.minWidthMil) ? e.minWidthMil : 0).toFixed(2)),
      narrowLengthMil: r1(e.narrowLengthMil), sub8MilLengthMil: r1(e.sub8MilLengthMil ?? 0), sub5MilLengthMil: r1(e.sub5MilLengthMil), sub3p5MilLengthMil: r1(e.sub3p5MilLengthMil),
    })),
    upchargeVias, extremeVias, annularRingVias,
  };
}

function mergeSchematicResults(results: Epro2SchematicParseResult[]): Epro2SchematicParseResult {
  const components: ProjectComponent[] = [], netMap = new Map<string, ProjectNet['pins']>(), warnings: string[] = [];
  let pageCount = 0, totalWireSegments = 0, malformedRecordCount = 0;
  for (const r of results) {
    pageCount += r.pageCount; totalWireSegments += r.totalWireSegments; malformedRecordCount += r.malformedRecordCount;
    warnings.push(...r.warnings); components.push(...r.components);
    for (const n of r.nets) { const cur = netMap.get(n.name) ?? []; cur.push(...n.pins); netMap.set(n.name, cur); }
  }
  return {
    archiveRecognized: results.some((r) => r.archiveRecognized), schematicAvailable: pageCount > 0, pageCount, components,
    nets: [...netMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, pins]) => ({ name, pins })),
    totalWireSegments, malformedRecordCount, warnings,
  };
}

function mergePcbResults(results: ParsedPcbData[]): ParsedPcbData {
  const merged: ParsedPcbData = { boardCount: 0, traceSegments: [], vias: [], pads: [], copperAreas: [], components: [], copperLayerIds: new Set() };
  for (const r of results) {
    merged.boardCount += r.boardCount; merged.traceSegments.push(...r.traceSegments); merged.vias.push(...r.vias);
    merged.pads.push(...r.pads); merged.copperAreas.push(...r.copperAreas); merged.components.push(...r.components);
    for (const l of r.copperLayerIds) merged.copperLayerIds.add(l);
  }
  return merged;
}

export function collectOfflineSnapshotFromProject(inputPath: string): ProjectSnapshot {
  const abs = resolve(inputPath.trim());
  if (!existsSync(abs)) throw new Error(`工程路径不存在: ${abs}`);
  const st = statSync(abs);
  let projectName = basename(abs), sourceFormat: 'epro2' | 'eprj3' = 'eprj3';
  const schResults: Epro2SchematicParseResult[] = [], pcbResults: ParsedPcbData[] = [];
  let unannotatedComponents: UnannotatedSourceComponent[] = [];

  if (st.isDirectory()) {
    const eprj3Files = collectFilesRecursive(abs, ['.eprj3'], 0);
    const rootDir = eprj3Files.length ? resolve(eprj3Files[0]!, '..') : abs;
    if (eprj3Files.length) { try { const m = JSON.parse(readFileSync(eprj3Files[0]!, 'utf-8')) as { name?: string }; if (m.name) projectName = m.name; } catch { /* keep basename */ } }
    const eschFiles = collectFilesRecursive(rootDir, ['.esch2']);
    for (const f of eschFiles) schResults.push(parseEpro2SchematicRecordStream(readFileSync(f, 'utf-8')));
    for (const f of collectFilesRecursive(rootDir, ['.epcb2'])) pcbResults.push(parsePcbRecordStream(readFileSync(f, 'utf-8')));
    if (eschFiles.length) unannotatedComponents = scanUnannotatedComponentsFromEsch2(eschFiles);
  } else {
    const ext = extname(abs).toLowerCase();
    if (ext === '.eprj3') return collectOfflineSnapshotFromProject(resolve(abs, '..'));
    if (ext === '.esch2') { schResults.push(parseEpro2SchematicRecordStream(readFileSync(abs, 'utf-8'))); unannotatedComponents = scanUnannotatedComponentsFromEsch2([abs]); }
    else if (ext === '.epcb2') pcbResults.push(parsePcbRecordStream(readFileSync(abs, 'utf-8')));
    else if (ext === '.epro2' || ext === '.epro' || ext === '.zip') {
      sourceFormat = 'epro2';
      const buf = readFileSync(abs);
      for (const ent of zipEntries(buf)) {
        const lower = ent.name.toLowerCase();
        if (lower.endsWith('.eprj3') || lower.endsWith('project2.json')) {
          try { const m = JSON.parse(readZipEntry(buf, ent).toString('utf8')) as { name?: string; title?: string }; if (m.name || m.title) projectName = String(m.name || m.title); } catch { /* ignore */ }
        } else if (lower.endsWith('.epru')) {
          const text = readZipEntry(buf, ent).toString('utf8');
          schResults.push(parseEpro2SchematicRecordStream(text)); pcbResults.push(parsePcbRecordStream(text));
        } else if (lower.endsWith('.esch2')) schResults.push(parseEpro2SchematicRecordStream(readZipEntry(buf, ent).toString('utf8')));
        else if (lower.endsWith('.epcb2')) pcbResults.push(parsePcbRecordStream(readZipEntry(buf, ent).toString('utf8')));
        else if (lower.endsWith('.epro2') || lower.endsWith('.epro')) {
          const innerBuf = readZipEntry(buf, ent);
          for (const ie of zipEntries(innerBuf)) {
            if (ie.name.toLowerCase().endsWith('.epru')) {
              const text = readZipEntry(innerBuf, ie).toString('utf8');
              schResults.push(parseEpro2SchematicRecordStream(text)); pcbResults.push(parsePcbRecordStream(text));
            }
          }
        }
      }
    } else throw new Error(`离线解析暂不支持该文件格式: ${basename(abs)}`);
  }

  const sch = mergeSchematicResults(schResults), pcb = mergePcbResults(pcbResults), pcbRouting = buildPcbRoutingSummary(pcb);
  const hasPcbLayout = pcb.traceSegments.length > 0 || pcb.vias.length > 0 || pcb.pads.length > 0 || pcb.components.length > 0;
  const boards = Math.max(pcb.boardCount, hasPcbLayout ? 1 : 0);

  return {
    projectName, capturedAt: new Date().toISOString(), netlistSource: 'epro2_schema',
    schDocumentState: sch.schematicAvailable ? 'available' : 'not_available',
    sourceProvenance: { format: sourceFormat, sourcePath: abs, trusted: true },
    components: sch.components, nets: sch.nets,
    schDrcPassed: false, schDrcStrictPassed: false, schDrcDegraded: true, schDrcItems: [],
    pcbDrcState: hasPcbLayout ? 'skipped' : 'empty', pcbDrcItems: [],
    pcbRouting, pcbStackup: { layerCount: pcbRouting?.copperLayerCount ?? 2 },
    ...(pcb.traceSegments.length ? { pcbTraceSegments: pcb.traceSegments } : {}),
    ...(pcb.vias.length ? { pcbVias: pcb.vias } : {}),
    ...(pcb.pads.length ? { pcbPads: pcb.pads } : {}),
    ...(pcb.copperAreas.length ? { pcbCopperAreas: pcb.copperAreas } : {}),
    ...(pcb.components.length ? { pcbComponents: pcb.components } : {}),
    schRouting: { totalWireSegments: sch.totalWireSegments, danglingWireEndpoints: [], detachedNetLabels: [] },
    unannotatedFromSource: unannotatedComponents.map((c) => `${c.designator}[${c.partId}]`),
    unannotatedSourceComponents: unannotatedComponents,
    coverage: { boardsTotal: boards, boardsScanned: boards, pagesTotal: sch.pageCount, pagesScanned: sch.pageCount },
  } as ProjectSnapshot;
}
