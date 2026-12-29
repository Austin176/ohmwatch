// SPDX-License-Identifier: AGPL-3.0-only
import { zipName } from '../security/zipName.ts';
import { inflateRawSync } from 'node:zlib';
import { partitionBoardSources } from './boardScopes.ts';
import { asRecord, textValue, parseRecordLine } from './edaRecords.ts';
export { parseRecordLine } from './edaRecords.ts';
import type { ProjectComponent, ProjectNet } from './lcedaCollector.ts';
import {
  extractPassiveValueFallback,
  isTemplateExpression,
  parseHiddenPinMap,
  recoverHiddenPinName,
  recoverMigratedFootprint,
  resolveAttributeTemplate,
  resolveMigratedUnitPins,
} from './migrationEnricher.ts';
import {
  BoardNets,
  NET_MARKER_SYMBOL_DOCTYPES,
  NON_COMPONENT_SYMBOL_DOCTYPES,
  solvePageSchematicNets,
} from './schematicNetSolver.ts';

export const MAX_EPRO2_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const MAX_EPRU_ENTRY_BYTES = 64 * 1024 * 1024;
const HEX_UUID_RE = /^[0-9a-f]{16,32}$/i;

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number }
interface Epro2Record { docType: string; pageIndex: number; type: string; id: string; body: Record<string, unknown> }
interface MutablePin { id: string; partId: string; x: number; y: number; number: string; name: string }
interface MutableSymbol { originX?: number; originY?: number; docType: number | null; pins: Map<string, MutablePin>; attrs: Array<{ parentId: string; partId: string; key: string; value: string }> }
interface MutableComponent { id: string; pageIndex: number; body: Record<string, unknown>; attrs: Map<string, string | null> }
interface MutableWire { id: string; pageIndex: number; segments: Array<{ startX: number; startY: number; endX: number; endY: number }>; netNames: Set<string>; global?: boolean }
interface ParsedPage {
  yAxisUp: boolean;
  components: MutableComponent[]; wires: MutableWire[];
  lines: Array<{ lineGroup: string; startX: number; startY: number; endX: number; endY: number }>;
  attributes: Array<{ parentId: string; key: string; value: string | null }>;
}

export interface Epro2SchematicParseResult {
  archiveRecognized: boolean; schematicAvailable: boolean; pageCount: number;
  components: ProjectComponent[]; nets: ProjectNet[];
  totalWireSegments: number; malformedRecordCount: number; warnings: string[];
  uncertainDesignators?: string[];
  uncertainPinKeys?: string[];
}

// Both archive generations keep placement attributes separate from shared DEVICE defaults.
const passiveKeys = {
  R: ['Resistance', '阻值', '电阻值'],
  C: ['Capacitance', '容值', '电容值'],
  L: ['Inductance', '感值', '电感值'],
};
export function schematicValue(designator: string, pinCount: number, placement: ReadonlyMap<string, string | null>,
  device: ReadonlyMap<string, string>, fallback?: string): Pick<ProjectComponent, 'value' | 'libraryValue'> {
  const kind = pinCount === 2 && /^([RCL])(?:\d|\?|_)/i.exec(designator)?.[1].toUpperCase();
  function read(attrs: ReadonlyMap<string, string | null>) {
    const raw = attrs.get('Value');
    if (raw) {
      if (!isTemplateExpression(raw)) return raw;
      const resolved = resolveAttributeTemplate(raw, attrs, undefined, { allowDeviceFallback: false });
      if (resolved) return resolved;
    }
    if (kind === 'R' || kind === 'C' || kind === 'L') {
      for (const key of passiveKeys[kind]) {
        const v = attrs.get(key);
        if (v && !isTemplateExpression(v)) return v;
      }
    }
  }
  const placed = read(placement), library = read(device);
  const migFallback = !placed && !library && !fallback
    ? extractPassiveValueFallback(designator, pinCount, placement, device).value
    : undefined;
  const value = placed || library || fallback || migFallback || placement.get('Value') || device.get('Value');
  if (placed && library && placed !== library && !/\b(DNP|DNI|DNL|NO FIT)\b|不装|不贴/i.test(placed))
    return { value: placed, libraryValue: library };
  return value ? { value } : {};
}

const numberValue = (v: unknown): number | null => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : null; };

const MAX_ENTRIES = 10000;
export function zipEntries(buffer: Buffer, remaining = MAX_ENTRIES): ZipEntry[] {
  if (buffer.length < 22 || buffer.length > MAX_EPRO2_ARCHIVE_BYTES) throw new Error('EPRO2_ARCHIVE_SIZE_INVALID');
  let eocdOffset = -1;
  for (let i = buffer.length - 22, min = Math.max(0, buffer.length - 0xffff - 22); i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error('EPRO2_ZIP_DIRECTORY_MISSING');
  const disk = buffer.readUInt16LE(eocdOffset + 4), dirDisk = buffer.readUInt16LE(eocdOffset + 6);
  const onDisk = buffer.readUInt16LE(eocdOffset + 8), count = buffer.readUInt16LE(eocdOffset + 10);
  const dirSize = buffer.readUInt32LE(eocdOffset + 12), dirOff = buffer.readUInt32LE(eocdOffset + 16);
  if (disk !== 0 || dirDisk !== 0 || onDisk !== count || count === 0xffff || dirOff === 0xffffffff || dirOff + dirSize > eocdOffset) {
    throw new Error('EPRO2_ZIP64_OR_MULTI_DISK_UNSUPPORTED');
  }
  if (count > remaining) throw new Error('EPRO2_ENTRY_LIMIT');
  const names = new Set<string>();
  const entries: ZipEntry[] = [];
  let offset = dirOff;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('EPRO2_ZIP_DIRECTORY_CORRUPT');
    const nameLen = buffer.readUInt16LE(offset + 28), extraLen = buffer.readUInt16LE(offset + 30), commentLen = buffer.readUInt16LE(offset + 32);
    const nameStart = offset + 46, nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > buffer.length) throw new Error('EPRO2_ZIP_ENTRY_BOUNDS_INVALID');
    const mode = buffer.readUInt32LE(offset + 38) >>> 16;
    if ((mode & 0o170000) === 0o120000) throw new Error('EPRO2_SYMLINK_REJECTED');
    const raw = zipName(buffer, offset, nameLen, extraLen).replace(/\\/g, '/');
    const segments = raw.split('/');
    const name = segments.filter(p => p && p !== '.').join('/').normalize('NFC');
    if (!name || raw.startsWith('/') || /^[a-z]:/i.test(name) || segments.includes('..') || raw.includes('\0'))
      throw new Error('EPRO2_UNSAFE_PATH');
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error('EPRO2_DUPLICATE_PATH');
    names.add(key);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    if (localHeaderOffset + 30 > dirOff || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50)
      throw new Error('EPRO2_ZIP_LOCAL_HEADER_INVALID');
    const localName = localHeaderOffset + 30;
    if (buffer.readUInt16LE(localHeaderOffset + 26) !== nameLen ||
        !buffer.subarray(localName, localName + nameLen).equals(buffer.subarray(nameStart, nameEnd)))
      throw new Error('EPRO2_ZIP_NAME_MISMATCH');
    entries.push({
      name: raw.endsWith('/') ? name + '/' : name,
      method: buffer.readUInt16LE(offset + 10),
      compressedSize: buffer.readUInt32LE(offset + 20),
      uncompressedSize: buffer.readUInt32LE(offset + 24),
      localHeaderOffset,
    });
    offset = nameEnd + extraLen + commentLen;
  }
  return entries;
}

export function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const off = entry.localHeaderOffset;
  if (entry.uncompressedSize > MAX_EPRU_ENTRY_BYTES || off + 30 > buffer.length) throw new Error('EPRO2_EPRU_ENTRY_SIZE_OR_OFFSET_INVALID');
  if (buffer.readUInt32LE(off) !== 0x04034b50) throw new Error('EPRO2_ZIP_LOCAL_HEADER_INVALID');
  const dataStart = off + 30 + buffer.readUInt16LE(off + 26) + buffer.readUInt16LE(off + 28);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length || dataEnd < dataStart) throw new Error('EPRO2_ZIP_ENTRY_DATA_BOUNDS_INVALID');
  const slice = buffer.subarray(dataStart, dataEnd);
  let output: Buffer;
  if (entry.method === 0) output = slice;
  else if (entry.method === 8) output = inflateRawSync(slice, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  else throw new Error('EPRO2_ZIP_COMPRESSION_UNSUPPORTED_' + entry.method);
  if (output.length !== entry.uncompressedSize) throw new Error('EPRO2_ZIP_ENTRY_LENGTH_MISMATCH');
  return output;
}

// Root is depth zero. Charge both the inner archive and its extracted documents.
export function archivePackages(buffer: Buffer, accepts: RegExp, onEntry?: (name: string) => void) {
  const packages: { path: string[]; files: {name: string; text: string}[] }[] = [];
  let entriesLeft = MAX_ENTRIES, bytesLeft = MAX_EPRO2_ARCHIVE_BYTES;
  function visit(buf: Buffer, path: string[]) {
    const entries = zipEntries(buf, entriesLeft);
    entriesLeft -= entries.length;
    const files: {name: string; text: string}[] = [];
    packages.push({ path, files });
    for (const entry of entries) {
      onEntry?.([...path, entry.name].join("/"));
      const nested = /\.(epro2?|zip)$/i.test(entry.name);
      if (!nested && !accepts.test(entry.name)) continue;
      if (nested && path.length >= 3) throw new Error('EPRO2_DEPTH_LIMIT');
      if (entry.uncompressedSize > bytesLeft) throw new Error('EPRO2_EXPANDED_LIMIT');
      const data = readZipEntry(buf, entry);
      bytesLeft -= data.length;
      if (nested) visit(data, [...path, entry.name]);
      else files.push({name: entry.name, text: data.toString('utf8')});
    }
  }
  visit(buffer, []);
  return packages.filter(pkg => pkg.files.length);
}

function parseRecords(text: string): { records: Epro2Record[]; pageCount: number; malformed: number } {
  const records: Epro2Record[] = [];
  let docType = '', pageIndex = -1, pageCount = 0, malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseRecordLine(line);
    if (!parsed) {
      malformed++;
      if (line.includes('DOCHEAD')) docType = '';
      continue;
    }
    if (parsed.type === 'DOCHEAD') {
      docType = textValue(parsed.body.docType).toUpperCase();
      if (docType === 'SCH_PAGE') pageIndex = ++pageCount;
    }
    records.push({ docType, pageIndex, ...parsed });
  }
  return { records, pageCount, malformed };
}

function transformPin(component: MutableComponent, pin: MutablePin, symbol: MutableSymbol | undefined, pageYAxisUp: boolean): { x: number; y: number } | null {
  const x0 = numberValue(component.body.x), y0 = numberValue(component.body.y);
  if (x0 === null || y0 === null) return null;
  // Symbol coordinates are absolute on the symbol canvas. The instance
  // placement reflects the rotated offset about the page's vertical axis.
  const x = pin.x - (symbol?.originX ?? 0), y = pin.y - (symbol?.originY ?? 0);
  const mirror = component.body.isMirror === true || component.body.mirrored === true ? -1 : 1;
  const yUp = textValue(component.body.yAxisDirection).toLowerCase() === 'up' || pageYAxisUp;
  const rotSign = yUp ? 1 : -1;
  const rad = (rotSign * (numberValue(component.body.rotation ?? component.body.angle) ?? 0) * Math.PI) / 180;
  return { x: x0 + mirror * (x * Math.cos(rad) - y * Math.sin(rad)), y: y0 + x * Math.sin(rad) + y * Math.cos(rad) };
}

export function parseEpro2SchematicRecordStream(text: string, pageOffset = 0, board?: BoardNets): Epro2SchematicParseResult {
  const parsed = parseRecords(text);
  const registry = board ?? new BoardNets();
  const warnings: string[] = [];
  const symbols = new Map<string, MutableSymbol>();
  const devices = new Map<string, Map<string, string>>();
  const footprintNames = new Map<string, string>();
  const pages = new Map<number, ParsedPage>();
  let curSym = '', curDev = '', curFp = '';

  for (const r of parsed.records) {
    if (r.type === 'DOCHEAD' && r.docType === 'SYMBOL') {
      curSym = textValue(r.body.uuid); curFp = ''; curDev = '';
      if (curSym) symbols.set(curSym, { docType: null, pins: new Map(), attrs: [] });
      continue;
    }
    if (r.type === 'DOCHEAD' && r.docType === 'DEVICE') { curDev = textValue(r.body.uuid); curSym = ''; curFp = ''; if (curDev) devices.set(curDev, new Map()); continue; }
    if (r.type === 'DOCHEAD' && r.docType === 'FOOTPRINT') { curFp = textValue(r.body.uuid); curSym = ''; curDev = ''; continue; }
    if (r.docType === 'FOOTPRINT' && curFp) {
      if (r.type === 'ATTR' && ['Name', 'Footprint'].includes(textValue(r.body.key)) && !footprintNames.has(curFp)) {
        const val = textValue(r.body.value);
        if (val) footprintNames.set(curFp, val);
      }
      continue;
    }
    if (r.docType === 'SYMBOL' && curSym) {
      const sym = symbols.get(curSym);
      if (!sym) continue;
      if (r.type === 'CANVAS') {
        sym.originX = numberValue(r.body.originX) ?? 0;
        sym.originY = numberValue(r.body.originY) ?? 0;
      } else if (r.type === 'META') {
        const dt = numberValue(r.body.docType);
        if (dt !== null) sym.docType = dt;
      } else if (r.type === 'PIN') {
        const x = numberValue(r.body.x), y = numberValue(r.body.y);
        if (x !== null && y !== null) {
          const key = JSON.stringify([textValue(r.body.partId), r.id]);
          if (sym.pins.has(key)) {
            warnings.push('EPRO2_DUPLICATE_PIN_UNKNOWN: ' + key);
            sym.pins.get(key)!.number = '';
            continue;
          }
          sym.pins.set(key, {
            id: r.id,
            partId: textValue(r.body.partId),
            x,
            y,
            number: textValue(r.body.pinNumber ?? r.body.number),
            name: textValue(r.body.pinName ?? r.body.name ?? r.body.signal),
          });
        }
      } else if (r.type === 'ATTR') {
        const parentId = textValue(r.body.parentId), key = textValue(r.body.key).toLowerCase(), value = textValue(r.body.value);
        if (parentId && key && value) sym.attrs.push({ parentId, partId: textValue(r.body.partId), key, value });
      }
      continue;
    }
    if (r.docType === 'DEVICE' && curDev) {
      if (r.type === 'META') {
        const target = devices.get(curDev);
        const title = textValue(r.body.title);
        if (title && target && !target.has('__title')) target.set('__title', title);
        const attrs = asRecord(r.body.attributes);
        if (attrs && target) for (const [k, v] of Object.entries(attrs)) { const t = textValue(v); if (t) target.set(k, t); }
      }
      continue;
    }
    if (r.docType !== 'SCH_PAGE' || r.pageIndex < 1) continue;
    let page = pages.get(r.pageIndex);
    if (!page) { page = { yAxisUp: false, components: [], wires: [], lines: [], attributes: [] }; pages.set(r.pageIndex, page); }
    if (/^(SHEET|SHEET_SYMBOL|SHEET_PORT|HIERARCHY|PORT)$/.test(r.type) ||
        r.body.instancePath || r.body.sheetId || r.body.hierarchyId)
      warnings.push('EPRO2_HIERARCHY_UNKNOWN: ' + r.pageIndex);
    if (r.type === 'CANVAS' && textValue(r.body.yAxisDirection).toLowerCase() === 'up') page.yAxisUp = true;
    else if (r.type === 'COMPONENT') {
      if (textValue(r.body.yAxisDirection).toLowerCase() === 'up') page.yAxisUp = true;
      page.components.push({ id: r.id, pageIndex: r.pageIndex, body: r.body, attrs: new Map() });
    } else if (r.type === 'WIRE') page.wires.push({ id: r.id, pageIndex: r.pageIndex, segments: [], netNames: new Set() });
    else if (r.type === 'LINE') {
      const lg = textValue(r.body.lineGroup), sx = numberValue(r.body.startX), sy = numberValue(r.body.startY), ex = numberValue(r.body.endX), ey = numberValue(r.body.endY);
      if (lg && sx !== null && sy !== null && ex !== null && ey !== null) page.lines.push({ lineGroup: lg, startX: sx, startY: sy, endX: ex, endY: ey });
    } else if (r.type === 'ATTR') {
      const parentId = textValue(r.body.parentId), key = textValue(r.body.key);
      // A null net marker attribute carries display settings and leaves the
      // DEVICE value inherited. Preserve explicit empty strings as overrides.
      const value = r.body.value === null && (key === 'Name' || key === 'Global Net Name') ? null : textValue(r.body.value);
      if (parentId && key) page.attributes.push({ parentId, key, value });
    }
  }

  for (const sym of symbols.values()) {
    const byId = new Map<string, MutablePin | null>();
    for (const pin of sym.pins.values()) byId.set(pin.id, byId.has(pin.id) ? null : pin);
    for (const a of sym.attrs) {
      const pin = a.partId ? sym.pins.get(JSON.stringify([a.partId, a.parentId])) : byId.get(a.parentId);
      if (pin === null) warnings.push('EPRO2_PIN_ATTRIBUTE_UNKNOWN: ' + a.parentId);
      if (!pin) continue;
      if (a.key === 'pin number' || a.key === 'number') pin.number = a.value;
      if (a.key === 'pin name' || a.key === 'name') pin.name = a.value;
      if ((a.key === 'pin alias' || a.key === 'alias' || a.key === 'signal' || a.key === 'hidden pin name' || a.key === 'original pin name') &&
          (!pin.name || pin.name === pin.number)) {
        pin.name = a.value;
      }
    }
  }

  const outputComponents: ProjectComponent[] = [];
  const uncertainDesignators = new Set<string>(), uncertainPinKeys = new Set<string>();
  const unitPinKeys = new Set<string>();
  let totalWireSegments = 0, conflictingNetLabelCount = 0, missingSymbolCount = 0;

  for (const [pageIndex, page] of pages.entries()) {
    const compById = new Map(page.components.map((c) => [c.id, c])), wireById = new Map(page.wires.map((w) => [w.id, w]));
    const noConnect = new Set<string>();
    for (const a of page.attributes) {
      if (a.key === 'NO_CONNECT') {
        if (a.value === 'yes') noConnect.add(a.parentId);
        else noConnect.delete(a.parentId);
      }
      compById.get(a.parentId)?.attrs.set(a.key, a.value);
      const wire = wireById.get(a.parentId);
      if (wire && a.key === 'Global Net Name' && a.value) { wire.netNames.add(a.value); wire.global = true; }
      if (wire && a.key.toUpperCase() === 'NET' && a.value) wire.netNames.add(a.value);
    }
    for (const l of page.lines) wireById.get(l.lineGroup)?.segments.push({ startX: l.startX, startY: l.startY, endX: l.endX, endY: l.endY });

    const bridges: Array<Array<{ x: number; y: number }>> = [];
    const netMarkers: Array<{ label: string; global: boolean; points: Array<{ x: number; y: number }> }> = [];
    const compEntries: Array<{
      component: MutableComponent;
      designator: string;
      sym: MutableSymbol | undefined;
      reuseBlock: string;
      pinStartIdx: number;
      pins: Array<{ pin: MutablePin; pos: { x: number; y: number } | null }>;
    }> = [];
    const solverPins: Array<{ designator: string; pinNumber: string; pos: { x: number; y: number } | null; missingSymbol: boolean }> = [];

    for (const c of page.components) {
      const dev = devices.get(c.attrs.get('Device') ?? '');
      const sym = symbols.get(c.attrs.get('Symbol') || dev?.get('Symbol') || '');
      if (sym?.docType === 22 && sym.pins.size === 2 && !c.attrs.get('Designator')) {
        const points = [...sym.pins.values()].map(p => transformPin(c, p, sym, page.yAxisUp));
        if (points[0] && points[1]) bridges.push([points[0], points[1]]);
        continue;
      }
      const markerSymbol = NET_MARKER_SYMBOL_DOCTYPES.has(sym?.docType ?? -1);
      const globalName = c.attrs.get('Global Net Name');
      if (markerSymbol || globalName != null) {
        // Only inherit from a matching device. Some flags store the default
        // under Name and explicitly request inheritance via an instance null.
        const name = c.attrs.get('Name');
        const deviceSymbol = dev?.get('Symbol');
        const matches = deviceSymbol && (!c.attrs.get('Symbol') || c.attrs.get('Symbol') === deviceSymbol);
        const inherited = matches && globalName == null
          ? dev?.get('Global Net Name') || (markerSymbol && name === null ? dev?.get('Name') : undefined)
          : undefined;
        const label = globalName || name || inherited || '';
        const global = !!(globalName || (inherited && inherited === dev?.get('Global Net Name')));
        const x = numberValue(c.body.x), y = numberValue(c.body.y);
        if ((label || markerSymbol) && x !== null && y !== null) {
          const pts: Array<{ x: number; y: number }> = [];
          if (sym && sym.pins.size > 0) {
            for (const p of sym.pins.values()) {
              const tp = transformPin(c, p, sym, page.yAxisUp);
              if (tp) pts.push(tp);
            }
          }
          if (pts.length === 0) pts.push({ x, y });
          netMarkers.push({ label, global, points: pts });
        }
        continue;
      }

      const designator = c.attrs.get('Designator') ?? '';
      if (!designator) continue;
      if (sym?.docType !== null && sym?.docType !== undefined && NON_COMPONENT_SYMBOL_DOCTYPES.has(sym.docType)) continue;
      if (!sym) missingSymbolCount++;

      const allPins = [...(sym?.pins.values() ?? [])];
      const compPartId = textValue(c.body.partId);
      const partMatchedPins = compPartId ? allPins.filter((p) => p.partId === compPartId) : [];
      const multiUnit = new Set(allPins.map(pin => pin.partId).filter(Boolean)).size > 1;
      const migratedPins = multiUnit && !partMatchedPins.length && compPartId
        ? resolveMigratedUnitPins(allPins, compPartId, designator)
        : null;
      const selectedPins = multiUnit || partMatchedPins.length
        ? (partMatchedPins.length ? partMatchedPins : (migratedPins ?? []))
        : allPins;
      if (multiUnit && !selectedPins.length) {
        uncertainDesignators.add(designator.trim().toUpperCase());
        warnings.push('EPRO2_UNIT_UNKNOWN: ' + designator);
      }
      const pinStartIdx = solverPins.length;
      const resolvedPins = selectedPins.map((pin) => {
        const pos = transformPin(c, pin, sym, page.yAxisUp);
        solverPins.push({
          designator,
          pinNumber: pin.number,
          pos,
          missingSymbol: !sym,
        });
        return { pin, pos };
      });
      compEntries.push({
        component: c,
        designator,
        sym,
        reuseBlock: c.attrs.get('Reuse Block') || textValue(c.body.instancePath ?? c.body.hierarchyId ?? c.body.sheetId),
        pinStartIdx,
        pins: resolvedPins,
      });
    }

    const hints = new Map<string, Set<string>>();
    const solved = solvePageSchematicNets(pageOffset + pageIndex, page.wires, netMarkers, solverPins, { bridges, hints });
    // A bridge on another sheet must not qualify same-spelled local nets here.
    const pageNames = new Set(solved.pinNets);
    for (const [name, peers] of hints) {
      if (!pageNames.has(name)) continue;
      for (const peer of peers) {
        if (peer && !pageNames.has(peer)) continue;
        let targets = registry.mergeHints.get(name);
        if (!targets) registry.mergeHints.set(name, targets = new Set());
        targets.add(peer);
      }
    }
    totalWireSegments += solved.totalWireSegments;
    conflictingNetLabelCount += solved.conflictingNetLabelCount;
    const uncertainIndices = new Set(solved.uncertainPinIndices);
    for (const pIdx of uncertainIndices) {
      const sp = solverPins[pIdx]!;
      uncertainDesignators.add(sp.designator.trim().toUpperCase());
      uncertainPinKeys.add(`${sp.designator.trim().toUpperCase()}.${sp.pinNumber.trim().toUpperCase()}`);
    }

    for (const entry of compEntries) {
      const c = entry.component;
      const designator = entry.designator;
      if (!entry.sym || entry.reuseBlock) uncertainDesignators.add(designator.trim().toUpperCase());
      const d = devices.get(c.attrs.get('Device') ?? '') ?? new Map<string, string>();
      const rawPartIdBase = textValue(c.body.partId).replace(/\.\d+$/, '');
      const meaningfulPartId = rawPartIdBase && !/^\d+$/.test(rawPartIdBase) ? rawPartIdBase : '';
      const placedPart = c.attrs.get('Manufacturer Part')?.trim();
      const devicePart = d.get('Manufacturer Part')?.trim();
      const placedId = c.attrs.get('Supplier Part')?.trim();
      const deviceId = d.get('Supplier Part')?.trim();
      const conflict = (placedPart && devicePart && placedPart.toUpperCase() !== devicePart.toUpperCase()) ||
        (placedId && deviceId && placedId.toUpperCase() !== deviceId.toUpperCase());
      const partNumber =
        placedPart || devicePart ||
        d.get('Name') ||
        d.get('__title') ||
        c.attrs.get('Name') ||
        meaningfulPartId ||
        designator;
      const displayName =
        d.get('LCSC Part Name') ??
        d.get('Name') ??
        d.get('__title') ??
        c.attrs.get('Name') ??
        partNumber;
      const bomTxt = (c.attrs.get('Add into BOM')?.trim() || d.get('Add into BOM')?.trim() || 'yes').toLowerCase();
      const identityConflict = conflict ? [designator, 'placement', placedPart, placedId, 'DEVICE', devicePart, deviceId].filter(Boolean).join(' ') : undefined;
      if (identityConflict) warnings.push('EPRO2_IDENTITY_UNKNOWN: ' + identityConflict);
      const uniqueId = c.attrs.get('Unique ID') || c.id;
      const hiddenPinMap = parseHiddenPinMap(c.attrs, d);
      const pins = entry.pins.map(({ pin }, idx) => {
        const pinNum = pin.number;
        if (pinNum && pin.partId) {
          const ref = designator.trim().toUpperCase(), key = ref + '.' + pinNum.toUpperCase();
          if (unitPinKeys.has(key)) {
            uncertainDesignators.add(ref);
            uncertainPinKeys.add(key);
            warnings.push('EPRO2_DUPLICATE_NUMBER_UNKNOWN: ' + key);
          }
          unitPinKeys.add(key);
        }
        if (!pinNum) {
          uncertainDesignators.add(designator.trim().toUpperCase());
          warnings.push('EPRO2_PIN_NUMBER_UNKNOWN: ' + designator + '/' + pin.id);
        }
        return {
          number: pinNum,
          name: recoverHiddenPinName({ number: pinNum, name: pin.name }, { hiddenPinMap }),
          net: solved.pinNets[entry.pinStartIdx + idx] ?? '',
          ...(noConnect.has(c.id + '-' + pin.id) ? { noConnect: true } : {}),
          ...(solved.localWires.has(entry.pinStartIdx+idx) ? { localWire: solved.localWires.get(entry.pinStartIdx+idx) } : {}),
        };
      });
      const rawCompFp = c.attrs.get('Footprint') ?? '';
      // Keep supplier package labels for part lookups. SYNC compares the actual
      // library land pattern when the component or device points to one.
      const libraryId = rawCompFp || d.get('Footprint') || '';
      const resolvedFpFromUuid = HEX_UUID_RE.test(libraryId) ? footprintNames.get(libraryId) : undefined;
      const rawFp =
        (!HEX_UUID_RE.test(rawCompFp) && rawCompFp) ||
        d.get('Supplier Footprint') ||
        d.get('Footprint Name') ||
        d.get('Footprint') ||
        resolvedFpFromUuid ||
        rawCompFp;
      const { footprint: fp, libraryFootprint: libFp } = recoverMigratedFootprint(rawFp, c.attrs, d, resolvedFpFromUuid);
      // A library title may state a single explicit capacitance even if the
      // Value field is absent. Do not decode part numbers or ranges.
      const titleCap = pins.length === 2
        ? /^(\d+(?:\.\d+)?)\s*([pnumµμ]?)[fF]\s*(?:陶瓷|瓷片|薄膜|电解)?电容(?:直插|贴片)?$/.exec(d.get('__title')?.trim() ?? '')
        : null;
      const rv =
        c.attrs.get('Voltage Rating') ||
        c.attrs.get('Rated Voltage') ||
        c.attrs.get('Voltage - Rated') ||
        d.get('Voltage Rating') ||
        d.get('Rated Voltage') ||
        d.get('Voltage - Rated') ||
        extractPassiveValueFallback(designator, pins.length, c.attrs, d).ratedVoltage;
      const ds = d.get('Datasheet'), sp = placedId || deviceId;
      const pinOnly = entry.sym && !entry.reuseBlock && entry.pins.some((_, i) =>
        uncertainIndices.has(entry.pinStartIdx + i));
      // Imported libraries may leave a template in Name but retain an
      // explicit optical classification on the schematic instance.
      const description = c.attrs.get('Description') ?? '';
      const indicator = /\bLED Illumination Color:\s*[A-Za-z]/i.test(description) &&
        !/\b(TVS|ESD|driver|controller|protector)\b/i.test(description);
      outputComponents.push({
        ...(indicator ? { connectionHint: 'indicator' as const } : {}),
        ...(pinOnly ? { uncertainPinsOnly: true } : {}),
        uniqueId, designator, partNumber, displayName,
        // Keep both identities for review but withhold conflicting profile keys.
        ...(identityConflict ? { identityConflict, partNumber: '', displayName: partNumber,
          identityCandidates: [placedPart, devicePart].filter(Boolean) } : {}),
        ...(d.get('Manufacturer') ? { manufacturer: d.get('Manufacturer') } : {}),
        ...(!identityConflict && sp && /^C\d+$/i.test(sp) ? { lcscId: sp } : {}),
        ...(fp ? { footprint: fp } : {}),
        ...(libFp ? { libraryFootprint: libFp } : {}),
        ...(d.get('JLCPCB Part Class') ? { partClass: d.get('JLCPCB Part Class') } : {}),
        ...(ds && /^https?:\/\//i.test(ds) ? { datasheetUrl: ds } : {}),
        ...(!identityConflict && d.get('Voltage - Supply') ? { supplyVoltage: d.get('Voltage - Supply') } : {}),
        ...schematicValue(designator, pins.length, c.attrs, d, titleCap ? titleCap[1] + titleCap[2] + 'F' : undefined),
        ...(rv ? { ratedVoltage: rv } : {}),
        ...(description || d.get('Description') ? { description: [...new Set([description, d.get('Description')].filter(Boolean))].join(' ') } : {}),
        addIntoBom: !/^(?:no|false|0|dnp|dni|nc|nm)$/.test(bomTxt),
        pins,
      });
      if (entry.reuseBlock) warnings.push('EPRO2_HIERARCHY_UNKNOWN: ' + entry.reuseBlock);
      pins.forEach((pin, i) => {
        const scope = solved.scopes[entry.pinStartIdx + i]!;
        registry.add(pin, uniqueId, designator, entry.reuseBlock && scope !== 'global'
          ? JSON.stringify([scope, entry.reuseBlock]) : scope);
      });
    }
  }

  if (parsed.malformed > 0) warnings.push('EPRO2_RECORDS_SKIPPED:' + parsed.malformed);
  if (missingSymbolCount > 0) warnings.push('EPRO2_COMPONENT_SYMBOL_MISSING:' + missingSymbolCount);
  if (conflictingNetLabelCount > 0) warnings.push('EPRO2_CONFLICTING_NET_LABELS:' + conflictingNetLabelCount);
  if (parsed.pageCount > 0 && !outputComponents.length) warnings.push('EPRO2_SCHEMATIC_HAS_NO_COMPONENTS');

  return {
    archiveRecognized: parsed.records.length > 0, schematicAvailable: parsed.pageCount > 0, pageCount: parsed.pageCount,
    components: outputComponents,
    nets: board ? [] : registry.finish(),
    totalWireSegments, malformedRecordCount: parsed.malformed, warnings,
    ...(uncertainDesignators.size ? { uncertainDesignators: [...uncertainDesignators] } : {}),
    ...(uncertainPinKeys.size ? { uncertainPinKeys: [...uncertainPinKeys] } : {}),
  };
}

export function parseEpro2SchematicArchive(buffer: Buffer): Epro2SchematicParseResult {
  const packages = archivePackages(buffer, /\.epru$/i);
  if (!packages.length) {
    return { archiveRecognized: true, schematicAvailable: false, pageCount: 0, components: [], nets: [], totalWireSegments: 0, malformedRecordCount: 0, warnings: ['EPRO2_NO_EPRU_DOCUMENT'] };
  }
  const combined: Epro2SchematicParseResult = {
    archiveRecognized: true, schematicAvailable: false, pageCount: 0, components: [], nets: [], totalWireSegments: 0, malformedRecordCount: 0, warnings: [],
  };
  const uncertainDes = new Set<string>(), uncertainPins = new Set<string>();
  for (const pkg of packages) for (const {sources: files} of partitionBoardSources(pkg.files)) {
    const localNets = new BoardNets();
    for (const {text} of files) {
      const p = parseEpro2SchematicRecordStream(text, combined.pageCount, localNets);
      combined.schematicAvailable ||= p.schematicAvailable;
      combined.pageCount += p.pageCount;
      combined.components.push(...p.components);
      combined.totalWireSegments += p.totalWireSegments;
      combined.malformedRecordCount += p.malformedRecordCount;
      combined.warnings.push(...p.warnings);
      for (const d of p.uncertainDesignators ?? []) uncertainDes.add(d);
      for (const k of p.uncertainPinKeys ?? []) uncertainPins.add(k);
    }
    combined.nets.push(...localNets.finish());
  }
  if (uncertainDes.size) combined.uncertainDesignators = [...uncertainDes];
  if (uncertainPins.size) combined.uncertainPinKeys = [...uncertainPins];
  return combined;
}
