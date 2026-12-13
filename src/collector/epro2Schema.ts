// SPDX-License-Identifier: AGPL-3.0-only
import { inflateRawSync } from 'node:zlib';
import type { ProjectComponent, ProjectNet } from './lcedaCollector.ts';

const MAX_EPRO2_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_EPRU_ENTRY_BYTES = 64 * 1024 * 1024;
const SCHEMATIC_POINT_TOLERANCE = 2;

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number }
interface Epro2Record { docType: string; pageIndex: number; type: string; id: string; body: Record<string, unknown> }
interface MutablePin { id: string; x: number; y: number; number: string; name: string }
interface MutableComponent { id: string; pageIndex: number; body: Record<string, unknown>; attrs: Map<string, string> }
interface MutableWire { id: string; pageIndex: number; segments: Array<{ startX: number; startY: number; endX: number; endY: number }>; netNames: Set<string> }
interface ParsedPage {
  components: MutableComponent[]; wires: MutableWire[];
  lines: Array<{ lineGroup: string; startX: number; startY: number; endX: number; endY: number }>;
  attributes: Array<{ parentId: string; key: string; value: string }>;
}

export interface Epro2SchematicParseResult {
  archiveRecognized: boolean; schematicAvailable: boolean; pageCount: number;
  components: ProjectComponent[]; nets: ProjectNet[];
  totalWireSegments: number; malformedRecordCount: number; warnings: string[];
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const textValue = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const numberValue = (v: unknown): number | null => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : null; };

export function zipEntries(buffer: Buffer): ZipEntry[] {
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
  const entries: ZipEntry[] = [];
  let offset = dirOff;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('EPRO2_ZIP_DIRECTORY_CORRUPT');
    const nameLen = buffer.readUInt16LE(offset + 28), extraLen = buffer.readUInt16LE(offset + 30), commentLen = buffer.readUInt16LE(offset + 32);
    const nameStart = offset + 46, nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > buffer.length) throw new Error('EPRO2_ZIP_ENTRY_BOUNDS_INVALID');
    entries.push({
      name: buffer.subarray(nameStart, nameEnd).toString('utf8').replace(/\\/g, '/'),
      method: buffer.readUInt16LE(offset + 10),
      compressedSize: buffer.readUInt32LE(offset + 20),
      uncompressedSize: buffer.readUInt32LE(offset + 24),
      localHeaderOffset: buffer.readUInt32LE(offset + 42),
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
  if (entry.method === 0) output = Buffer.from(slice);
  else if (entry.method === 8) output = inflateRawSync(slice, { maxOutputLength: MAX_EPRU_ENTRY_BYTES });
  else throw new Error('EPRO2_ZIP_COMPRESSION_UNSUPPORTED_' + entry.method);
  if (output.length !== entry.uncompressedSize) throw new Error('EPRO2_ZIP_ENTRY_LENGTH_MISMATCH');
  return output;
}

function parseRecordLine(line: string): { type: string; id: string; body: Record<string, unknown> } | null {
  const sep = line.indexOf('||');
  if (sep < 0) return null;
  let left: Record<string, unknown> | null = null, right: Record<string, unknown> | null = null;
  try { left = asRecord(JSON.parse(line.slice(0, sep).trim())); } catch { return null; }
  const rightText = line.slice(sep + 2).trim().replace(/\|+$/, '').trim();
  if (rightText) { try { right = asRecord(JSON.parse(rightText)); } catch { return null; } }
  const header = typeof left?.type === 'string' ? left : typeof right?.type === 'string' ? right : null;
  if (!header) return null;
  return { type: textValue(header.type), id: textValue(header.id), body: (header === left ? right : left) ?? {} };
}

function parseRecords(text: string): { records: Epro2Record[]; pageCount: number; malformed: number } {
  const records: Epro2Record[] = [];
  let docType = '', pageIndex = -1, pageCount = 0, malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('||')) continue;
    const parsed = parseRecordLine(line);
    if (!parsed) { malformed++; continue; }
    if (parsed.type === 'DOCHEAD') {
      docType = textValue(parsed.body.docType).toUpperCase();
      if (docType === 'SCH_PAGE') pageIndex = ++pageCount;
    }
    records.push({ docType, pageIndex, ...parsed });
  }
  return { records, pageCount, malformed };
}

function pointToSegmentDistance(pt: { x: number; y: number }, seg: { startX: number; startY: number; endX: number; endY: number }): number {
  const dx = seg.endX - seg.startX, dy = seg.endY - seg.startY, len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(pt.x - seg.startX, pt.y - seg.startY);
  const t = Math.max(0, Math.min(1, ((pt.x - seg.startX) * dx + (pt.y - seg.startY) * dy) / len2));
  return Math.hypot(pt.x - (seg.startX + t * dx), pt.y - (seg.startY + t * dy));
}

function transformPin(component: MutableComponent, pin: MutablePin): { x: number; y: number } | null {
  const x0 = numberValue(component.body.x), y0 = numberValue(component.body.y);
  if (x0 === null || y0 === null) return null;
  const x = (component.body.isMirror === true || component.body.mirrored === true) ? -pin.x : pin.x, y = pin.y;
  const rad = ((numberValue(component.body.rotation ?? component.body.angle) ?? 0) * Math.PI) / 180;
  return { x: x0 + x * Math.cos(rad) - y * Math.sin(rad), y: y0 + x * Math.sin(rad) + y * Math.cos(rad) };
}

export function parseEpro2SchematicRecordStream(text: string): Epro2SchematicParseResult {
  const parsed = parseRecords(text);
  const symbols = new Map<string, Map<string, MutablePin>>();
  const devices = new Map<string, Map<string, string>>();
  const pages = new Map<number, ParsedPage>();
  let curSym = '', curDev = '';

  for (const r of parsed.records) {
    if (r.type === 'DOCHEAD' && r.docType === 'SYMBOL') { curSym = textValue(r.body.uuid); if (curSym) symbols.set(curSym, new Map()); continue; }
    if (r.type === 'DOCHEAD' && r.docType === 'DEVICE') { curDev = textValue(r.body.uuid); if (curDev) devices.set(curDev, new Map()); continue; }
    if (r.docType === 'SYMBOL' && curSym) {
      const pins = symbols.get(curSym);
      if (!pins) continue;
      if (r.type === 'PIN') {
        const x = numberValue(r.body.x), y = numberValue(r.body.y);
        if (x !== null && y !== null) pins.set(r.id, { id: r.id, x, y, number: '', name: '' });
      } else if (r.type === 'ATTR') {
        const pin = pins.get(textValue(r.body.parentId)), k = textValue(r.body.key).toLowerCase(), v = textValue(r.body.value);
        if (pin && v) { if (k === 'pin number' || k === 'number') pin.number = v; if (k === 'pin name' || k === 'name') pin.name = v; }
      }
      continue;
    }
    if (r.docType === 'DEVICE' && curDev) {
      if (r.type === 'META') {
        const attrs = asRecord(r.body.attributes), target = devices.get(curDev);
        if (attrs && target) for (const [k, v] of Object.entries(attrs)) { const t = textValue(v); if (t) target.set(k, t); }
      }
      continue;
    }
    if (r.docType !== 'SCH_PAGE' || r.pageIndex < 1) continue;
    let page = pages.get(r.pageIndex);
    if (!page) { page = { components: [], wires: [], lines: [], attributes: [] }; pages.set(r.pageIndex, page); }
    if (r.type === 'COMPONENT') page.components.push({ id: r.id, pageIndex: r.pageIndex, body: r.body, attrs: new Map() });
    else if (r.type === 'WIRE') page.wires.push({ id: r.id, pageIndex: r.pageIndex, segments: [], netNames: new Set() });
    else if (r.type === 'LINE') {
      const lg = textValue(r.body.lineGroup), sx = numberValue(r.body.startX), sy = numberValue(r.body.startY), ex = numberValue(r.body.endX), ey = numberValue(r.body.endY);
      if (lg && sx !== null && sy !== null && ex !== null && ey !== null) page.lines.push({ lineGroup: lg, startX: sx, startY: sy, endX: ex, endY: ey });
    } else if (r.type === 'ATTR') {
      const parentId = textValue(r.body.parentId), key = textValue(r.body.key);
      if (parentId && key) page.attributes.push({ parentId, key, value: textValue(r.body.value) });
    }
  }

  const warnings: string[] = [], netPinMap = new Map<string, ProjectNet['pins']>(), outputComponents: ProjectComponent[] = [];
  let totalWireSegments = 0, conflictingNetLabelCount = 0, missingSymbolCount = 0;

  for (const page of pages.values()) {
    const compById = new Map(page.components.map((c) => [c.id, c])), wireById = new Map(page.wires.map((w) => [w.id, w]));
    for (const a of page.attributes) {
      compById.get(a.parentId)?.attrs.set(a.key, a.value);
      const wire = wireById.get(a.parentId);
      if (wire && a.key.toUpperCase() === 'NET' && a.value) wire.netNames.add(a.value);
    }
    for (const l of page.lines) wireById.get(l.lineGroup)?.segments.push({ startX: l.startX, startY: l.startY, endX: l.endX, endY: l.endY });
    totalWireSegments += page.wires.reduce((s, w) => s + w.segments.length, 0);

    const parents = page.wires.map((_, i) => i);
    const findRoot = (i: number): number => {
      let r = i; while (parents[r] !== r) r = parents[r]!;
      while (parents[i] !== i) { const n = parents[i]!; parents[i] = r; i = n; }
      return r;
    };
    const touches = (pt: { x: number; y: number }, w: MutableWire) =>
      w.segments.some((seg) => pointToSegmentDistance(pt, seg) <= SCHEMATIC_POINT_TOLERANCE);
    const wiresTouch = (a: MutableWire, b: MutableWire) =>
      a.segments.some((s) => touches({ x: s.startX, y: s.startY }, b) || touches({ x: s.endX, y: s.endY }, b));

    for (let i = 0; i < page.wires.length; i++) {
      for (let j = i + 1; j < page.wires.length; j++) {
        if (wiresTouch(page.wires[i]!, page.wires[j]!) || wiresTouch(page.wires[j]!, page.wires[i]!)) {
          const ra = findRoot(i), rb = findRoot(j);
          if (ra !== rb) parents[rb] = ra;
        }
      }
    }

    const labelsByRoot = new Map<number, Set<string>>();
    const addLabel = (root: number, label: string) => {
      const s = labelsByRoot.get(root) ?? new Set<string>(); s.add(label); labelsByRoot.set(root, s);
    };
    page.wires.forEach((w, i) => { for (const lbl of w.netNames) addLabel(findRoot(i), lbl); });
    for (const c of page.components) {
      const label = c.attrs.get('Global Net Name') ?? '', x = numberValue(c.body.x), y = numberValue(c.body.y);
      if (label && x !== null && y !== null) page.wires.forEach((w, i) => { if (touches({ x, y }, w)) addLabel(findRoot(i), label); });
    }
    if ([...labelsByRoot.values()].some((s) => s.size > 1)) conflictingNetLabelCount++;

    const resolvePinNet = (pt: { x: number; y: number }): string => {
      const labels = new Set<string>();
      page.wires.forEach((w, i) => { if (touches(pt, w)) for (const l of labelsByRoot.get(findRoot(i)) ?? []) labels.add(l); });
      return labels.size === 1 ? [...labels][0]! : '';
    };

    for (const c of page.components) {
      const designator = c.attrs.get('Designator') ?? '';
      if (!designator) continue;
      const symbolPins = symbols.get(c.attrs.get('Symbol') ?? '');
      if (!symbolPins) missingSymbolCount++;
      const d = devices.get(c.attrs.get('Device') ?? '') ?? new Map<string, string>();
      const partNumber = d.get('Manufacturer Part') || c.attrs.get('Manufacturer Part') || textValue(c.body.partId).replace(/\.\d+$/, '') || c.attrs.get('Name') || designator;
      const displayName = d.get('LCSC Part Name') ?? d.get('Name') ?? c.attrs.get('Name') ?? partNumber;
      const bomTxt = (d.get('Add into BOM') ?? c.attrs.get('Add into BOM') ?? 'yes').toLowerCase();
      const uniqueId = c.attrs.get('Unique ID') || c.id;
      const pins = [...(symbolPins?.values() ?? [])].map((pin) => {
        const pos = transformPin(c, pin);
        return { number: pin.number || pin.name || pin.id, name: pin.name || pin.number || pin.id, net: pos ? resolvePinNet(pos) : '' };
      });
      const fp = c.attrs.get('Footprint') || d.get('Supplier Footprint') || d.get('Footprint');
      const val = d.get('Value') || c.attrs.get('Value');
      const rv = d.get('Voltage Rating') || d.get('Rated Voltage') || d.get('Voltage - Rated');
      const ds = d.get('Datasheet'), sp = d.get('Supplier Part');
      outputComponents.push({
        uniqueId, designator, partNumber, displayName,
        ...(d.get('Manufacturer') ? { manufacturer: d.get('Manufacturer') } : {}),
        ...(sp && /^C\d+$/i.test(sp) ? { lcscId: sp } : {}),
        ...(fp ? { footprint: fp } : {}),
        ...(d.get('JLCPCB Part Class') ? { partClass: d.get('JLCPCB Part Class') } : {}),
        ...(ds && /^https?:\/\//i.test(ds) ? { datasheetUrl: ds } : {}),
        ...(d.get('Voltage - Supply') ? { supplyVoltage: d.get('Voltage - Supply') } : {}),
        ...(val ? { value: val } : {}),
        ...(rv ? { ratedVoltage: rv } : {}),
        ...(d.get('Description') ? { description: d.get('Description') } : {}),
        addIntoBom: bomTxt !== 'no' && bomTxt !== 'false',
        pins,
      });
      for (const pin of pins) {
        if (!pin.net) continue;
        const arr = netPinMap.get(pin.net) ?? [];
        arr.push({ uniqueId, designator, pinNumber: pin.number, pinName: pin.name });
        netPinMap.set(pin.net, arr);
      }
    }
  }

  if (parsed.malformed > 0) warnings.push('EPRO2_RECORDS_SKIPPED:' + parsed.malformed);
  if (missingSymbolCount > 0) warnings.push('EPRO2_COMPONENT_SYMBOL_MISSING:' + missingSymbolCount);
  if (conflictingNetLabelCount > 0) warnings.push('EPRO2_CONFLICTING_NET_LABELS:' + conflictingNetLabelCount);
  if (parsed.pageCount > 0 && !outputComponents.length) warnings.push('EPRO2_SCHEMATIC_HAS_NO_COMPONENTS');

  return {
    archiveRecognized: parsed.records.length > 0, schematicAvailable: parsed.pageCount > 0, pageCount: parsed.pageCount,
    components: outputComponents,
    nets: [...netPinMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, pins]) => ({ name, pins })),
    totalWireSegments, malformedRecordCount: parsed.malformed, warnings,
  };
}

export function parseEpro2SchematicArchive(buffer: Buffer): Epro2SchematicParseResult {
  const epruEntries = zipEntries(buffer).filter((e) => e.name.toLowerCase().endsWith('.epru'));
  if (!epruEntries.length) {
    return { archiveRecognized: true, schematicAvailable: false, pageCount: 0, components: [], nets: [], totalWireSegments: 0, malformedRecordCount: 0, warnings: ['EPRO2_NO_EPRU_DOCUMENT'] };
  }
  const combined: Epro2SchematicParseResult = {
    archiveRecognized: true, schematicAvailable: false, pageCount: 0, components: [], nets: [], totalWireSegments: 0, malformedRecordCount: 0, warnings: [],
  };
  for (const entry of epruEntries) {
    const p = parseEpro2SchematicRecordStream(readZipEntry(buffer, entry).toString('utf8'));
    combined.schematicAvailable ||= p.schematicAvailable;
    combined.pageCount += p.pageCount;
    combined.components.push(...p.components);
    combined.totalWireSegments += p.totalWireSegments;
    combined.malformedRecordCount += p.malformedRecordCount;
    combined.warnings.push(...p.warnings);
    for (const net of p.nets) {
      const existing = combined.nets.find((c) => c.name === net.name);
      if (existing) existing.pins.push(...net.pins);
      else combined.nets.push({ name: net.name, pins: [...net.pins] });
    }
  }
  return combined;
}
