// SPDX-License-Identifier: AGPL-3.0-only

export const GERBER_PARSER_VERSION = 'gerber-parser-1.6.0';
export type GerberUnit = 'mm' | 'inch';
export type GerberPolarity = 'dark' | 'clear';
export interface GerberBBoxMm { minX: number; minY: number; maxX: number; maxY: number }

type Outline = Array<{ xMm: number; yMm: number }>;
export interface GerberAperture {
  clearOutlinesMm?: Outline[];
  outlineMm?: Outline;
  code: number; shape: 'circle' | 'rect' | 'obround' | 'polygon' | 'macro';
  widthMm: number; heightMm: number; holeDiameterMm?: number; cornerRadiusMm?: number; macroName?: string; aperFunction?: string;
}
export interface GerberSegment {
  x1Mm: number; y1Mm: number; x2Mm: number; y2Mm: number; widthMm: number;
  apertureCode: number; polarity: GerberPolarity; isArc: boolean; chordErrorMm?: number; netName?: string;
}
export interface GerberFlash {
  clearOutlinesMm?: Outline[]; holeDiameterMm?: number;
  outlineMm?: Outline; // relative to the flash origin, shared with its aperture
  xMm: number; yMm: number; widthMm: number; heightMm: number; shape: GerberAperture['shape'];
  cornerRadiusMm?: number; apertureCode: number; polarity: GerberPolarity; aperFunction?: string; netName?: string;
}
export interface GerberRegion {
  points: Array<{ xMm: number; yMm: number }>; polarity: GerberPolarity; bbox: GerberBBoxMm; netName?: string;
}
export interface ParsedGerberLayer {
  filePath: string; format: 'rs274x' | 'unknown'; unit: GerberUnit | null;
  unitSource?: 'MOMM' | 'MOIN' | 'G70' | 'G71';
  untrustedCoordinates?: boolean;
  coordinateFormat?: { zeroSuppression: 'L' | 'T'; coordMode: 'A' | 'I'; xInt: number; xDec: number; yInt: number; yDec: number };
  x2FileFunction?: string; x2FilePolarity?: 'Positive' | 'Negative' | string; x2GenerationSoftware?: string;
  hasNegativePolarity: boolean; clearObjectCount: number; hasEofM02: boolean;
  apertures: Record<number, GerberAperture>; segments: GerberSegment[]; flashes: GerberFlash[]; regions: GerberRegion[];
  arcCount: number; macroNames: string[]; bbox: GerberBBoxMm | null;
  errors: string[]; warnings: string[]; unsupportedFeatures: string[];
}
export interface ExcellonDrillHit { xMm: number; yMm: number; diameterMm: number; toolCode: string; plated: boolean }
export interface ExcellonSlot {
  x1Mm: number; y1Mm: number; x2Mm: number; y2Mm: number; widthMm: number; lengthMm: number; toolCode: string; plated: boolean;
}
export interface ParsedExcellonFile {
  filePath: string; format: 'excellon'; unit: GerberUnit | null; zeroSuppression: 'LZ' | 'TZ';
  unitSource?: 'METRIC' | 'INCH' | 'M71' | 'M72';
  coordinateFormat?: { intDigits: number; decDigits: number; source: 'FILE_FORMAT' | 'FORMAT' | 'unit' };
  zeroSuppressionSource?: 'declaration' | 'FORMAT';
  x2FileFunction?: string;
  plated: boolean; platedSource: 'x2_attribute' | 'type_comment' | 'filename' | 'gbrjob' | 'default_pth'; hasEofM30: boolean;
  tools: Record<string, number>; hits: ExcellonDrillHit[]; slots: ExcellonSlot[];
  bbox: GerberBBoxMm | null; errors: string[]; warnings: string[]; unsupportedFeatures: string[];
}
export interface ParsedGerberJobFile {
  filePath: string; layerNumber?: number; boardThicknessMm?: number; sizeMm?: { x: number; y: number };
  filesAttributes: Array<{ path: string; fileFunction?: string; filePolarity?: string }>; errors: string[];
}

const INCH_TO_MM = 25.4;

export function geometryCount(file: ParsedGerberLayer | ParsedExcellonFile): number {
  // Older snapshots can carry the format only on the enclosing file.
  return 'hits' in file ? (file.hits?.length ?? 0) + (file.slots?.length ?? 0)
    : (file.segments?.length ?? 0) + (file.flashes?.length ?? 0) + (file.regions?.length ?? 0);
}

export function hasGeometryGaps(file: ParsedGerberLayer | ParsedExcellonFile): boolean {
  return !geometryCount(file) || !file.unit || !!file.errors?.length || !!file.unsupportedFeatures?.length;
}

function unsupportedRecorder(file: ParsedGerberLayer | ParsedExcellonFile) {
  const seen = new Set<string>();
  return (message: string) => {
    const short = message.slice(0, 240);
    if (seen.has(short) || seen.size >= 100) return;
    seen.add(short);
    file.unsupportedFeatures.push(short);
  };
}

function updateBBox(bbox: GerberBBoxMm | null, x: number, y: number, padX = 0, padY = 0): GerberBBoxMm {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return bbox ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const x0 = x - padX, x1 = x + padX, y0 = y - padY, y1 = y + padY;
  return bbox
    ? { minX: Math.min(bbox.minX, x0), minY: Math.min(bbox.minY, y0), maxX: Math.max(bbox.maxX, x1), maxY: Math.max(bbox.maxY, y1) }
    : { minX: x0, minY: y0, maxX: x1, maxY: y1 };
}

function parseCoord(raw: string, intDigits: number, decDigits: number, trailingZero: boolean, unitScaleMm: number): number {
  const sign = raw.startsWith('-') ? -1 : 1;
  const digits = raw.replace(/^[+-]/, '');
  if (!/^\d+$/.test(digits)) return Number.NaN;
  const total = intDigits + decDigits;
  if (digits.length > total || total > 15) return Number.NaN;
  const padded = trailingZero ? digits.padEnd(total, '0') : digits;
  return sign * (Number.parseInt(padded, 10) / Math.pow(10, decDigits)) * unitScaleMm;
}

interface MacroDefinition { name: string; body: string; hasUnsupportedSyntax: boolean; unsupportedReason?: string }

// EasyEDA's axis-aligned round rectangle is a filled four-vertex core with
// a stroke on each edge and a disk at each corner. Match the actual primitives,
// not the macro name. $1 is the stroke diameter, not the flash width.
const corners = ['$2,$3', '$4,$5', '0-$2,0-$3', '0-$4,0-$5'];
const roundRectBody = [
  ...corners.map((p) => '1,1,$1,' + p),
  ...corners.map((p, i) => '20,1,$1,' + p + ',' + corners[(i+1) % 4] + ',0'),
  '4,1,4,' + corners.join(',') + ',' + corners[0] + ',0',
].join('*');

function regularPolygon(d: number, count: number, degrees: number): Outline {
  return Array.from({ length: count }, (_, i) => {
    const a = degrees * Math.PI / 180 + 2 * Math.PI * i / count;
    return { xMm: d / 2 * Math.cos(a), yMm: d / 2 * Math.sin(a) };
  });
}

function evaluateMacroDimensions(macro: MacroDefinition, params: number[], unitScaleMm: number): {
  widthMm: number; heightMm: number; cornerRadiusMm?: number; outlineMm?: Outline; clearOutlinesMm?: Outline[]; unsupported?: string;
} {
  const fail = (unsupported: string) => ({ widthMm: 0, heightMm: 0, unsupported });
  if (macro.hasUnsupportedSyntax) return fail(macro.unsupportedReason ?? `Complex macro ${macro.name}`);
  const blocks = macro.body.split('*').map((b) => b.trim()).filter((b) => b.length > 0 && !b.startsWith('0 '));
  if (blocks.join('*').replace(/\s/g, '') === roundRectBody) {
    const [d, x1, y1, x2, y2] = params;
    if (params.length !== 5 || d <= 0 || !((x1 === -x2 && y1 === y2) || (x1 === x2 && y1 === -y2))) {
      return fail('Unsupported rotated or malformed round rectangle ' + macro.name);
    }
    return {
      widthMm: (2 * Math.abs(x1) + d) * unitScaleMm,
      heightMm: (2 * Math.abs(y1) + d) * unitScaleMm,
      cornerRadiusMm: d * unitScaleMm / 2,
    };
  }
  // A macro's clear primitives subtract only from its own exposure, never
  // from the surrounding layer. Preserve local holes on each flash.
  if (blocks.length > 1 && blocks.length <= 64 && /^4,1,/.test(blocks[0]) &&
      blocks.slice(1).every(b => /^4,0,/.test(b))) {
    const rings: Outline[] = [];
    for (const block of blocks) {
      const part = evaluateMacroDimensions({ ...macro, body: block.replace(/^4,0,/, '4,1,') }, params, unitScaleMm);
      if (!part.outlineMm) return fail(part.unsupported ?? 'Invalid compound outline');
      rings.push(part.outlineMm);
    }
    const [outlineMm, ...clearOutlinesMm] = rings;
    return { widthMm: 2 * Math.max(...outlineMm.map(p => Math.abs(p.xMm))),
      heightMm: 2 * Math.max(...outlineMm.map(p => Math.abs(p.yMm))), outlineMm, clearOutlinesMm };
  }
  if (blocks.length !== 1) return fail('Unsupported compound aperture ' + macro.name);
  const resolveVal = (tok: string): number | null => {
    const t = tok.trim();
    if (/^\$\d+$/.test(t)) { const i = Number.parseInt(t.slice(1), 10) - 1; return i >= 0 && i < params.length ? params[i]! : null; }
    if (/[+\-xX\/()]/.test(t.replace(/^[+-]/, ''))) return null;
    const v = t ? Number(t) : NaN;
    return Number.isFinite(v) ? v : null;
  };

  const [kind, exposure, ...values] = blocks[0].split(',').map(resolveVal);
  if (exposure !== 1 || values.includes(null)) return fail('Unsupported exposure or expression in ' + macro.name);
  const v = values as number[];
  if (kind === 1 && v[0] > 0 && v[1] === 0 && v[2] === 0) {
    return { widthMm: v[0] * unitScaleMm, heightMm: v[0] * unitScaleMm };
  }
  // Never interpret an outline's largest dimension as a solid circular pad.
  const angle = (v.at(-1) ?? 0) * Math.PI / 180;
  const point = (x: number, y: number) => ({
    xMm: (x * Math.cos(angle) - y * Math.sin(angle)) * unitScaleMm,
    yMm: (x * Math.sin(angle) + y * Math.cos(angle)) * unitScaleMm,
  });
  let outlineMm: Outline;
  if (kind === 4) {
    const n = v[0];
    if (!Number.isInteger(n) || n < 3 || n > 5000 || v.length !== 2 * n + 4 ||
        v[1] !== v[2 * n + 1] || v[2] !== v[2 * n + 2]) return fail('Invalid or open outline ' + macro.name);
    outlineMm = Array.from({ length: n }, (_, i) => point(v[2*i+1], v[2*i+2]));
  } else if ((kind === 21 || kind === 22) && v.length === 5 && v[0] > 0 && v[1] > 0) {
    const [w,h,x,y] = v, l = kind === 21 ? x-w/2 : x, b = kind === 21 ? y-h/2 : y;
    outlineMm = [point(l,b), point(l+w,b), point(l+w,b+h), point(l,b+h)];
  } else if (kind === 20 && v.length === 6 && v[0] > 0) {
    const [w,x,y,u,t] = v, len = Math.hypot(u-x,t-y);
    if (!len) return fail('Empty vector stroke ' + macro.name);
    const dx = (y-t)*w/(2*len), dy = (u-x)*w/(2*len);
    outlineMm = [point(x+dx,y+dy), point(u+dx,t+dy), point(u-dx,t-dy), point(x-dx,y-dy)];
  } else if (kind === 5 && v.length === 5 && Number.isInteger(v[0]) && v[0] >= 3 && v[0] <= 12 && v[3] > 0) {
    outlineMm = regularPolygon(v[3], v[0], 0).map(p => point(v[1]+p.xMm, v[2]+p.yMm));
  } else return fail('Unsupported aperture macro primitive in ' + macro.name);
  // Grid bounds must also include off-centre and rotated primitives.
  const widthMm = 2 * Math.max(...outlineMm.map(p => Math.abs(p.xMm)));
  const heightMm = 2 * Math.max(...outlineMm.map(p => Math.abs(p.yMm)));
  if (!(widthMm > 0 && heightMm > 0)) return fail('Degenerate aperture ' + macro.name);
  return { widthMm, heightMm, outlineMm };
}

function discretizeArc(x1: number, y1: number, x2: number, y2: number, iOff: number, jOff: number, cw: boolean, multiQuadrant: boolean, tolerance: number, remaining: number): Array<{ x: number; y: number; error: number }> {
  const r = Math.hypot(iOff, jOff);
  if (!(r > 0)) return [];
  const candidates = new Map<string, { cx: number; cy: number; a1: number; sweep: number }>();
  for (const dx of multiQuadrant ? [iOff] : [iOff, -iOff]) {
    for (const dy of multiQuadrant ? [jOff] : [jOff, -jOff]) {
      const cx = x1 + dx, cy = y1 + dy;
      if (Math.abs(Math.hypot(x2 - cx, y2 - cy) - r) > tolerance) continue;
      const a1 = Math.atan2(y1 - cy, x1 - cx);
      let sweep = Math.atan2(y2 - cy, x2 - cx) - a1;
      if (cw && sweep >= 0) sweep -= 2 * Math.PI;
      if (!cw && sweep <= 0) sweep += 2 * Math.PI;
      if (!multiQuadrant && Math.abs(sweep) > Math.PI / 2 + 1e-9) continue;
      candidates.set(cx + ',' + cy, { cx, cy, a1, sweep });
    }
  }
  if (candidates.size !== 1) return [];
  const { cx, cy, a1, sweep } = [...candidates.values()][0];
  // Bound chord error to 1 µm, including large-radius profiles.
  const step = 2 * Math.acos(1 - Math.min(1, 0.001 / r));
  const steps = Math.max(8, Math.ceil(Math.abs(sweep) / step));
  if (!Number.isSafeInteger(steps) || steps > Math.min(16384, remaining)) return [];
  const sagitta = r * (1 - Math.cos(sweep / (2 * steps)));
  const endError = Math.abs(Math.hypot(x2 - cx, y2 - cy) - r);
  return Array.from({ length: steps }, (_, i) => {
    const s = i + 1, a = a1 + (sweep * s) / steps;
    return s === steps ? { x: x2, y: y2, error: sagitta + endError }
      : { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), error: sagitta };
  });
}

export function parseGerberFile(filePath: string, content: string): ParsedGerberLayer {
  const result: ParsedGerberLayer = {
    filePath, format: 'rs274x', unit: null, hasNegativePolarity: false, clearObjectCount: 0, hasEofM02: false,
    apertures: {}, segments: [], flashes: [], regions: [], arcCount: 0, macroNames: [],
    bbox: null, errors: [], warnings: [], unsupportedFeatures: [],
  };
  if (!content.trim()) { result.format = 'unknown'; result.errors.push('Gerber file is empty.'); return result; }

  let line = 1;
  function diagnostic(message: string) {
    const text = 'Line ' + line + ': ' + message;
    return text.length <= 240 ? text : text.slice(0, 225) + '… [truncated]';
  }
  function report(list: string[], message: string) {
    if (list.length < 100) list.push(diagnostic(message));
    else if (list.length === 100) {
      result.untrustedCoordinates = true;
      list.push(diagnostic('Diagnostic limit exceeded [truncated]'));
    }
  }
  function* commands() {
    let remainingCommands = 500_000;
    for (let idx = 0; idx < content.length;) {
      const ch = content[idx];
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' || content[idx-1] !== '\r') line++;
        idx++;
        continue;
      }
      if (ch === ' ' || ch === '\t') { idx++; continue; }
      const ext = ch === '%';
      const start = ext ? idx + 1 : idx;
      const end = content.indexOf(ext ? '%' : '*', start);
      const size = (end < 0 ? content.length : end) - start;
      if (size > 65536 || end < 0) {
        result.untrustedCoordinates = true;
        report(result.errors, (size > 65536 ? 'Gerber block limit exceeded [truncated]' :
          ext ? 'Unterminated extended command (%)' : 'Unterminated Gerber command block') + ': ' + content.slice(start, start+80));
        return;
      }
      const raw = content.slice(start, end);
      remainingCommands -= ext ? Math.max(1, (raw.match(/\*/g) ?? []).length) : 1;
      if (remainingCommands < 0) {
        result.untrustedCoordinates = true;
        report(result.errors, 'Gerber command limit exceeded [truncated]');
        return;
      }
      const text = ext ? raw.trim() : raw.replace(/[\r\n]/g, '').trim();
      if (text) yield {offset: idx, kind: ext ? 'ext' : 'cmd', text};
      line += (raw.match(/\r\n?|\n/g) ?? []).length;
      idx = end + 1;
    }
  }

  const macros = new Map<string, MacroDefinition>();
  let unitScaleMm = 1, polarity: GerberPolarity = 'dark', currentAperture: number | null = null;
  let currentAperFunction: string | undefined, currentNetName: string | undefined;
  let interpMode: 'linear' | 'cw' | 'ccw' = 'linear', multiQuadrant = false, inRegion = false;
  let regionPoints: Array<{ xMm: number; yMm: number }> = [], curX = 0, curY = 0;
  let lastOp: 'D01' | 'D02' | 'D03' = 'D02';
  const unsupported = unsupportedRecorder(result);
  const recordUnsupported = (message: string) => {
    result.untrustedCoordinates = true;
    unsupported(diagnostic(message));
  };
  const declareUnit = (source: NonNullable<ParsedGerberLayer['unitSource']>) => {
    const unit = source === 'MOMM' || source === 'G71' ? 'mm' : 'inch';
    if (result.unit && result.unit !== unit) {
      recordUnsupported(`Conflicting Gerber units: ${result.unitSource} and ${source}.`);
      return;
    }
    result.unit = unit;
    result.unitSource ??= source;
    unitScaleMm = unit === 'mm' ? 1 : INCH_TO_MM;
  };

  let remaining = 500_000;
  for (const tok of commands()) {
    if (result.hasEofM02) {
      if (tok.kind !== 'cmd' || !tok.text.startsWith('G04')) recordUnsupported('Command after M02 at offset ' + tok.offset);
      continue;
    }
    if (tok.kind === 'ext') {
      const rawExt = tok.text;
      if (rawExt.startsWith('AM')) {
        const firstStar = rawExt.indexOf('*');
        if (firstStar === -1) { report(result.errors, `Malformed aperture macro definition: %${rawExt.slice(0, 40)}%`); continue; }
        const macroName = rawExt.slice(2, firstStar).trim(), macroBody = rawExt.slice(firstStar + 1);
        const hasComplex = /\$[0-9]+\s*=/.test(macroBody);
        if (!macros.has(macroName)) result.macroNames.push(macroName);
        macros.set(macroName, { name: macroName, body: macroBody, hasUnsupportedSyntax: hasComplex, unsupportedReason: hasComplex ? `Aperture macro ${macroName} contains arithmetic variable definitions` : undefined });
        continue;
      }
      for (const stmt of rawExt.split('*').map((s) => s.trim()).filter(Boolean)) {
        if (stmt === 'MOMM' || stmt === 'MOIN') declareUnit(stmt);
        else if (stmt.startsWith('FS')) {
          const m = /^FS([LT])([AI])X(\d)(\d)Y(\d)(\d)$/.exec(stmt);
          if (!m) recordUnsupported(`Unsupported or malformed format specification: %${stmt}*%`);
          else {
            const prior = result.coordinateFormat;
            if (prior && stmt !== `FS${prior.zeroSuppression}${prior.coordMode}X${prior.xInt}${prior.xDec}Y${prior.yInt}${prior.yDec}`) {
              recordUnsupported(`Conflicting Gerber coordinate format: ${stmt}.`);
              continue;
            }
            result.coordinateFormat = { zeroSuppression: m[1] as 'L' | 'T', coordMode: m[2] as 'A' | 'I', xInt: +m[3], xDec: +m[4], yInt: +m[5], yDec: +m[6] };
            if (m[2] === 'I') recordUnsupported('Incremental coordinate mode (%FS.I%) is not supported for exact geometry checks.');
          }
        } else if (stmt === 'LPD') polarity = 'dark';
        else if (stmt === 'LPC') { polarity = 'clear'; result.hasNegativePolarity = true; }
        else if (stmt.startsWith('SR')) recordUnsupported(`Step-and-repeat (%${stmt}*%) is not expanded for geometry verification.`);
        else if (stmt.startsWith('AB')) recordUnsupported(`Aperture block (%${stmt}*%) is not expanded for geometry verification.`);
        else if (stmt.startsWith('TF.FileFunction,')) {
          const fn = stmt.slice(16).trim();
          if (result.x2FileFunction && result.x2FileFunction !== fn) recordUnsupported(`Conflicting TF.FileFunction: ${fn}.`);
          else result.x2FileFunction = fn;
        } else if (stmt.startsWith('TF.FilePolarity,')) {
          const declared = stmt.slice(16).trim();
          if (!/^(positive|negative)$/i.test(declared) || (result.x2FilePolarity && result.x2FilePolarity.toLowerCase() !== declared.toLowerCase()))
            recordUnsupported('Invalid or conflicting TF.FilePolarity.');
          result.x2FilePolarity = declared;
          if (result.x2FilePolarity.toLowerCase() === 'negative') result.hasNegativePolarity = true;
        } else if (stmt.startsWith('TF.GenerationSoftware,')) result.x2GenerationSoftware = stmt.slice(22).trim();
        else if (stmt.startsWith('TA.AperFunction,')) currentAperFunction = stmt.slice(16).trim();
        else if (stmt.startsWith('TO.N,')) currentNetName = stmt.slice(5).trim() || undefined;
        else if (stmt === 'TD' || stmt === 'TD.AperFunction') { currentAperFunction = undefined; if (stmt === 'TD') currentNetName = undefined; }
        else if (stmt === 'TD.N') currentNetName = undefined;
        else if (stmt.startsWith('ADD')) {
          if (!result.unit) recordUnsupported('Gerber aperture defined before units.');
          const m = /^ADD(\d+)([A-Za-z_.$][A-Za-z0-9_.$]*)(?:,(.+))?$/.exec(stmt);
          if (!m) { report(result.errors, `Malformed aperture definition: %${stmt}*%`); continue; }
          const code = Number.parseInt(m[1], 10), typeName = m[2];
          const params = m[3] ? m[3].split('X').map(v => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v) ? Number(v) : NaN) : [];
          if (params.some((v) => !Number.isFinite(v))) { report(result.errors, `Invalid numeric aperture parameter in %${stmt}*%`); continue; }
          const sc = (i: number) => params[i] !== undefined ? params[i]! * unitScaleMm : undefined;
          if (typeName === 'C' && params.length >= 1) {
            const d = sc(0)!; result.apertures[code] = { code, shape: 'circle', widthMm: d, heightMm: d, holeDiameterMm: sc(1), aperFunction: currentAperFunction };
          } else if ((typeName === 'R' || typeName === 'O') && params.length >= 2) {
            result.apertures[code] = { code, shape: typeName === 'R' ? 'rect' : 'obround', widthMm: sc(0)!, heightMm: sc(1)!, holeDiameterMm: sc(2), aperFunction: currentAperFunction };
          } else if (typeName === 'P' && params.length >= 2) {
            const d = sc(0)!, count = params[1];
            if (!Number.isInteger(count) || count < 3 || count > 12) { report(result.errors, 'Invalid polygon vertex count D' + code); continue; }
            result.apertures[code] = { code, shape: 'polygon', widthMm: d, heightMm: d,
              outlineMm: regularPolygon(d, count, params[2] ?? 0), holeDiameterMm: sc(3), aperFunction: currentAperFunction };
          } else {
            const macro = macros.get(typeName);
            const ev = macro ? evaluateMacroDimensions(macro, params, unitScaleMm) : { widthMm: 0, heightMm: 0, unsupported: `Undefined aperture macro "${typeName}" referenced by D${code}.` };
            // Missing aperture geometry does not invalidate positions or
            // widths of independent primitives drawn with other apertures.
            if (ev.unsupported) unsupported(ev.unsupported);
            result.apertures[code] = { code, shape: 'macro', widthMm: ev.widthMm, heightMm: ev.heightMm, cornerRadiusMm: ev.cornerRadiusMm, outlineMm: ev.outlineMm, clearOutlinesMm: ev.clearOutlinesMm, macroName: typeName, aperFunction: currentAperFunction };
          }
        } else if (!/^(?:TF|TA|TO|TD)\./.test(stmt)) recordUnsupported(`Unsupported Gerber directive %${stmt}*%.`);
      }
      continue;
    }

    const cmd = tok.text;
    if (cmd.startsWith('G04')) continue;
    if (cmd === 'M02') { result.hasEofM02 = true; continue; }
    if (cmd === 'M00') { recordUnsupported('Program stop M00 at offset ' + tok.offset); continue; }
    if (cmd === 'G70' || cmd === 'G71') { declareUnit(cmd); continue; }
    if (cmd === 'G90') continue;
    if (cmd === 'G36') { if (inRegion) recordUnsupported('Nested G36.'); inRegion = true; regionPoints = []; continue; }
    if (cmd === 'G37') {
      if (!inRegion || regionPoints.length < 3) recordUnsupported('Invalid G36/G37 contour.');
      if (inRegion && regionPoints.length >= 3) {
        const first = regionPoints[0], last = regionPoints.at(-1)!;
        if (first.xMm !== last.xMm || first.yMm !== last.yMm) recordUnsupported('Open G36/G37 contour.');
        let rBox: GerberBBoxMm | null = null;
        for (const p of regionPoints) { rBox = updateBBox(rBox, p.xMm, p.yMm); result.bbox = updateBBox(result.bbox, p.xMm, p.yMm); }
        if (rBox) { result.regions.push({ points: regionPoints, polarity, bbox: rBox, netName: currentNetName }); if (polarity === 'clear') result.clearObjectCount++; }
      }
      inRegion = false; regionPoints = []; continue;
    }

    let rest = cmd;
    for (let gm = /^(G0?1|G0?2|G0?3|G54|G74|G75)/.exec(rest); gm; gm = /^(G0?1|G0?2|G0?3|G54|G74|G75)/.exec(rest)) {
      const g = gm[1];
      if (g === 'G01' || g === 'G1') interpMode = 'linear';
      else if (g === 'G02' || g === 'G2') interpMode = 'cw';
      else if (g === 'G03' || g === 'G3') interpMode = 'ccw';
      else if (g === 'G74') multiQuadrant = false;
      else if (g === 'G75') multiQuadrant = true;
      rest = rest.slice(g.length);
    }
    if (!rest) continue;

    const apSel = /^D(\d+)$/.exec(rest);
    if (apSel && Number.parseInt(apSel[1], 10) >= 10) {
      currentAperture = Number.parseInt(apSel[1], 10);
      if (!result.apertures[currentAperture]) report(result.warnings, `Aperture D${currentAperture} selected before definition.`);
      continue;
    }

    // Consume the entire block. A prefix match on X1.2345 used to silently
    // produce X1, including when the offending field was an arc offset.
    const fields = /^(?:X([+-]?\d+))?(?:Y([+-]?\d+))?(?:I([+-]?\d+))?(?:J([+-]?\d+))?(?:D0?([123]))?$/.exec(rest);
    if (!fields) {
      recordUnsupported(`Invalid Gerber coordinate or unsupported command "${cmd}".`);
      continue;
    }
    const [, x, y, i, j, d] = fields;
    const fmt = result.coordinateFormat;
    if (!fmt || !result.unit) { recordUnsupported('Gerber coordinates precede format or units.'); continue; }
    const tz = fmt.zeroSuppression === 'T';
    const nextX = x ? parseCoord(x, fmt.xInt, fmt.xDec, tz, unitScaleMm) : curX;
    const nextY = y ? parseCoord(y, fmt.yInt, fmt.yDec, tz, unitScaleMm) : curY;
    const iOff = i ? parseCoord(i, fmt.xInt, fmt.xDec, tz, unitScaleMm) : 0;
    const jOff = j ? parseCoord(j, fmt.yInt, fmt.yDec, tz, unitScaleMm) : 0;
    if (![nextX, nextY, iOff, jOff].every(v => Number.isSafeInteger(Math.floor(v * 1e6)))) { recordUnsupported(`Invalid coordinate in block "${cmd}".`); continue; }

    const op: 'D01' | 'D02' | 'D03' = d ? (`D0${d}` as 'D01' | 'D02' | 'D03') : lastOp;
    lastOp = op;
    const ap = currentAperture !== null ? result.apertures[currentAperture] : undefined;
    if ((op === 'D03' || (op === 'D01' && !inRegion)) && (!ap || (ap.shape === 'macro' && !ap.widthMm))) {
      if (!ap) recordUnsupported(`Undefined aperture D${currentAperture} in ${cmd}.`);
      // Preserve modal position, never invent a circular land for an unknown macro.
      curX = nextX; curY = nextY; continue;
    }
    if (op === 'D02') {
      curX = nextX; curY = nextY;
      if (inRegion) {
        if (regionPoints.length) recordUnsupported('Multiple contours in a single G36 region require contour-aware filling.');
        regionPoints.push({ xMm: curX, yMm: curY });
      }
    } else if (op === 'D01') {
      if (!inRegion && (ap?.shape !== 'circle' || ap.holeDiameterMm !== undefined)) {
        recordUnsupported('Unsupported sweep without a solid circular aperture D' + currentAperture);
        curX = nextX; curY = nextY; continue;
      }
      const tolerance = Math.min(0.001, 2 * unitScaleMm * 10 ** -Math.min(fmt.xDec, fmt.yDec));
      const pts = interpMode === 'linear' ? [{ x: nextX, y: nextY }]
        : (result.arcCount++, discretizeArc(curX, curY, nextX, nextY, iOff, jOff, interpMode === 'cw', multiQuadrant, tolerance, remaining));
      if (!pts.length || (remaining -= pts.length) < 0) {
        recordUnsupported('Invalid arc or geometry budget exceeded at offset ' + tok.offset);
        break;
      }
      if (inRegion) {
        if (!regionPoints.length) regionPoints.push({ xMm: curX, yMm: curY });
        for (const pt of pts) regionPoints.push({ xMm: pt.x, yMm: pt.y });
      } else {
        const widthMm = ap!.widthMm, apCode = currentAperture ?? -1, half = widthMm / 2;
        let px = curX, py = curY;
        for (const pt of pts) {
          result.segments.push({ x1Mm: px, y1Mm: py, x2Mm: pt.x, y2Mm: pt.y, widthMm, apertureCode: apCode, polarity, isArc: interpMode !== 'linear',
            ...('error' in pt ? { chordErrorMm: pt.error } : {}), netName: currentNetName });
          result.bbox = updateBBox(updateBBox(result.bbox, px, py, half, half), pt.x, pt.y, half, half);
          px = pt.x; py = pt.y;
        }
        if (polarity === 'clear') result.clearObjectCount++;
      }
      curX = nextX; curY = nextY;
    } else {
      if (ap?.holeDiameterMm != null && (!(ap.holeDiameterMm > 0) || ap.holeDiameterMm >= Math.min(ap.widthMm, ap.heightMm)))
        recordUnsupported('Invalid flash aperture hole.');
      const w = ap?.widthMm ?? 0, h = ap?.heightMm ?? 0;
      if (!(w > 0 && h > 0 && Number.isFinite(w + h))) recordUnsupported('Invalid flash dimensions.');
      if (--remaining < 0) { recordUnsupported('Geometry budget exceeded at offset ' + tok.offset); break; }
      result.flashes.push({ xMm: nextX, yMm: nextY, widthMm: w, heightMm: h, shape: ap?.shape ?? 'circle', cornerRadiusMm: ap?.cornerRadiusMm, outlineMm: ap?.outlineMm, clearOutlinesMm: ap?.clearOutlinesMm, holeDiameterMm: ap?.holeDiameterMm, apertureCode: currentAperture ?? -1, polarity, aperFunction: ap?.aperFunction, netName: currentNetName });
      result.bbox = updateBBox(result.bbox, nextX, nextY, w / 2, h / 2);
      if (polarity === 'clear') result.clearObjectCount++;
      curX = nextX; curY = nextY;
    }
  }

  if (inRegion) report(result.errors, 'Unclosed G36 region at end of Gerber file (missing G37*).');
  if (!result.coordinateFormat) recordUnsupported('Missing %FS...*% format specification (legacy RS-274D or corrupt Gerber).');
  if (!result.unit) recordUnsupported('Missing Gerber unit specification (%MOMM*% / %MOIN*% / G70 / G71).');
  if (!result.hasEofM02) report(result.errors, 'Missing M02* end-of-file marker (Gerber file may be truncated).');
  return result;
}

type DrillFormat = NonNullable<ParsedExcellonFile['coordinateFormat']>;
type DrillPoint = { x: number; y: number };
const MAX_REPEAT_HITS = 10_000;

// The tool table and all the points must use the same unit and plating
// evidence, even if M71/M72 or a file attribute follows the tool definitions.
function readDrillProgram(result: ParsedExcellonFile, content: string, jobPlated: boolean | undefined, unsupported: (msg: string) => void) {
  const commands: string[] = [];
  const plating = new Map<ParsedExcellonFile['platedSource'], boolean>();
  const declarePlating = (source: ParsedExcellonFile['platedSource'], value: boolean) => {
    for (const [prior, plated] of plating) {
      if (plated !== value) unsupported(`Conflicting Excellon plating: ${prior}=${plated ? 'PTH' : 'NPTH'}, ${source}=${value ? 'PTH' : 'NPTH'}.`);
    }
    plating.set(source, value);
  };
  const name = result.filePath.split(/[\\/]/).at(-1)!;
  if (/npth|non[-_ ]?plated/i.test(name)) declarePlating('filename', false);
  else if (/(?:^|[-_. ])(?:pth|plated)(?:[-_. ]|$)/i.test(name)) declarePlating('filename', true);
  if (jobPlated !== undefined) declarePlating('gbrjob', jobPlated);

  const declareFormat = (intDigits: number, decDigits: number, source: DrillFormat['source']) => {
    const f = result.coordinateFormat;
    if (intDigits < 1 || decDigits < 1 || intDigits + decDigits > 15) {
      unsupported(`Invalid Excellon coordinate format ${intDigits}:${decDigits} (${source}).`);
    } else if (f && (f.intDigits !== intDigits || f.decDigits !== decDigits)) {
      unsupported(`Conflicting Excellon formats: ${f.source} ${f.intDigits}:${f.decDigits}, ${source} ${intDigits}:${decDigits}.`);
    } else if (!f || source === 'FILE_FORMAT') result.coordinateFormat = { intDigits, decDigits, source };
  };
  const declareZeros = (mode: 'LZ' | 'TZ', source: 'declaration' | 'FORMAT') => {
    if (result.zeroSuppressionSource && result.zeroSuppression !== mode) unsupported('Conflicting Excellon zero modes LZ and TZ.');
    else { result.zeroSuppression = mode; result.zeroSuppressionSource = source; }
  };
  let commentUnit: GerberUnit | undefined;
  for (const match of content.matchAll(/[^\r\n]+/g)) {
    const raw = match[0];
    if (result.hasEofM30) {
      if (raw.split(';', 1)[0].trim()) unsupported('Command after M30 at offset ' + match.index);
      continue;
    }
    const line = raw.trim().toUpperCase();
    if (!line) continue;
    if (line.startsWith(';')) {
      const type = /^;\s*TYPE\s*=\s*(NON[-_ ]?PLATED|PLATED|NPTH|PTH)\b/.exec(line);
      const x2 = /TF\.FILEFUNCTION,\s*(NONPLATED|PLATED)\b/.exec(line);
      if (type) declarePlating('type_comment', !type[1].startsWith('N'));
      if (x2) {
        declarePlating('x2_attribute', x2[1] === 'PLATED');
        const fn = line.slice(x2.index + 'TF.FILEFUNCTION,'.length).split('*')[0].replace(/\s/g, '');
        if (result.x2FileFunction && result.x2FileFunction !== fn) unsupported('Conflicting Excellon FileFunction');
        result.x2FileFunction = fn;
      }
      const ff = /^;\s*FILE_FORMAT\s*=\s*(\d+)\s*[:.]\s*(\d+)\s*$/.exec(line);
      if (ff) declareFormat(+ff[1], +ff[2], 'FILE_FORMAT');
      else if (/^;\s*FILE_FORMAT\b/.test(line)) unsupported(`Invalid Excellon FILE_FORMAT: ${line}.`);
      const fmt = /^;\s*FORMAT\s*=\s*\{\s*(\d+|-):(\d+|-)\s*\/\s*(\w+)\s*\/\s*(METRIC|MM|INCH)\s*\/\s*([^}]+)\}/.exec(line);
      if (fmt) {
        if (fmt[1] !== '-' && fmt[2] !== '-') declareFormat(+fmt[1], +fmt[2], 'FORMAT');
        if (fmt[3] !== 'ABSOLUTE') unsupported(`Unsupported Excellon mode ${fmt[3]}.`);
        commentUnit = fmt[4] === 'INCH' ? 'inch' : 'mm';
        if (fmt[5].includes('SUPPRESS LEADING')) declareZeros('TZ', 'FORMAT');
        if (fmt[5].includes('SUPPRESS TRAILING')) declareZeros('LZ', 'FORMAT');
      }
      continue;
    }
    const cmd = line.split(';', 1)[0].replace(/\s/g, '');
    if (cmd === 'M30') { result.hasEofM30 = true; continue; }
    if (cmd === 'M00') { unsupported('Program stop M00 at offset ' + match.index); continue; }
    if (['M48', 'M95', '%', 'FMAT,2', 'G90', 'ICI,OFF'].includes(cmd)) continue;
    const [source, ...options] = cmd.split(',');
    if (source === 'METRIC' || source === 'INCH' || source === 'M71' || source === 'M72') {
      const unit = source === 'METRIC' || source === 'M71' ? 'mm' : 'inch';
      if (result.unit && result.unit !== unit) unsupported(`Conflicting Excellon units: ${result.unitSource} and ${source}.`);
      else { result.unit = unit; result.unitSource ??= source; }
      for (const option of options) {
        if (option === 'TZ' || option === 'LZ') declareZeros(option, 'declaration');
        else {
          const mask = /^(0+)\.(0+)$/.exec(option);
          const digits = /^(\d)[:.](\d)$/.exec(option);
          if (mask) declareFormat(mask[1].length, mask[2].length, 'unit');
          else if (digits) declareFormat(+digits[1], +digits[2], 'unit');
          else unsupported(`Unsupported Excellon unit option ${cmd}.`);
        }
      }
      continue;
    }
    if (cmd === 'LZ' || cmd === 'TZ') { declareZeros(cmd, 'declaration'); continue; }
    commands.push(cmd);
  }
  for (const source of ['x2_attribute', 'type_comment', 'gbrjob', 'filename'] as const) {
    const plated = plating.get(source);
    if (plated !== undefined) { result.platedSource = source; result.plated = plated; break; }
  }
  if (!result.unit) unsupported('Missing Excellon unit declaration (METRIC/INCH/M71/M72).');
  else if (commentUnit && result.unit !== commentUnit) unsupported('Excellon FORMAT unit contradicts the unit declaration.');
  if (!result.hasEofM30) result.errors.push('Missing M30 end-of-file marker in Excellon drill file (may be truncated).');
  return commands;
}

export function parseExcellonFile(filePath: string, content: string, jobPlated?: boolean): ParsedExcellonFile {
  const result: ParsedExcellonFile = {
    filePath, format: 'excellon', unit: null, zeroSuppression: 'LZ', plated: true, platedSource: 'default_pth',
    hasEofM30: false, tools: {}, hits: [], slots: [], bbox: null, errors: [], warnings: [], unsupportedFeatures: [],
  };
  if (!content.trim()) { result.errors.push('Excellon drill file is empty.'); return result; }
  const unsupported = unsupportedRecorder(result);
  const commands = readDrillProgram(result, content, jobPlated, unsupported);
  if (!result.unit) return result;
  const scale = result.unit === 'inch' ? INCH_TO_MM : 1;
  const coordinate = (raw: string): number => {
    if (raw.includes('.')) return /^[+-]?(?:\d+\.\d*|\.\d+)$/.test(raw) ? Number(raw) * scale : NaN;
    const fmt = result.coordinateFormat;
    if (!fmt) { unsupported('Missing Excellon format for fixed-point coordinates.'); return NaN; }
    if (!result.zeroSuppressionSource && raw.replace(/^[+-]/, '').length < fmt.intDigits + fmt.decDigits && Number(raw)) {
      unsupported('Missing Excellon LZ/TZ for shortened fixed-point coordinates.');
      return NaN;
    }
    // Excellon LZ retains leading zeros (pad on the right). FS L does the opposite.
    return parseCoord(raw, fmt.intDigits, fmt.decDigits, result.zeroSuppression === 'LZ', scale);
  };
  const point = (text: string, start: DrillPoint): DrillPoint | undefined => {
    const m = /^(?:X([+-]?[\d.]+))?(?:Y([+-]?[\d.]+))?$/.exec(text);
    if (m && text) {
      const x = m[1] ? coordinate(m[1]) : start.x, y = m[2] ? coordinate(m[2]) : start.y;
      if ([x, y].every(v => Number.isSafeInteger(Math.floor(v * 1e6)))) return { x, y };
    }
    unsupported(`Invalid Excellon coordinate "${text}".`);
    return undefined;
  };
  let tool = '', position = { x: 0, y: 0 }, canRepeat = false, routing = false, repeated = 0;
  const hit = (p: DrillPoint, diameterMm: number) => {
    result.hits.push({ xMm: p.x, yMm: p.y, diameterMm, toolCode: tool, plated: result.plated });
    result.bbox = updateBBox(result.bbox, p.x, p.y, diameterMm / 2, diameterMm / 2);
    position = p;
    canRepeat = true;
  };
  const slot = (from: DrillPoint, to: DrillPoint, widthMm: number) => {
    const lengthMm = Math.hypot(to.x - from.x, to.y - from.y) + widthMm;
    result.slots.push({ x1Mm: from.x, y1Mm: from.y, x2Mm: to.x, y2Mm: to.y, widthMm, lengthMm, toolCode: tool, plated: result.plated });
    for (const p of [from, to]) result.bbox = updateBBox(result.bbox, p.x, p.y, widthMm / 2, widthMm / 2);
    position = to;
  };

  for (let i = 0; i < commands.length; i++) {
    const line = commands[i];
    const wasHit = canRepeat;
    canRepeat = false;
    const def = /^T(\d+)(?:[FS]\d+\.?\d*)*C(\d+\.?\d*|\.\d+)(?:[FS]\d+\.?\d*)*$/.exec(line);
    if (def) {
      const code = `T${+def[1]}`, diameter = Number(def[2]) * scale;
      if (!(diameter > 0 && Number.isFinite(diameter))) result.errors.push(`Invalid drill tool diameter in "${line}".`);
      else if (result.tools[code] && result.tools[code] !== diameter) unsupported(`Conflicting diameters for ${code}.`);
      else result.tools[code] = diameter;
      continue;
    }
    const select = /^T(\d+)$/.exec(line);
    if (select) { tool = +select[1] ? `T${+select[1]}` : ''; continue; }
    if (line === 'G05' || line === 'G5') { routing = false; continue; }
    const diameter = result.tools[tool];
    if (!diameter) { unsupported(`Excellon command "${line}" has no defined active tool.`); continue; }

    // Commit only a complete, single straight tool-down cut. In particular,
    // a rapid move is never a drill hit and M16 does not restore drill mode.
    if (/^G0?0[XY]/.test(line)) {
      routing = true;
      const cut = /^G0?1([XY].*)$/.exec(commands[i + 2] ?? '');
      if (commands[i + 1] !== 'M15' || !cut || commands[i + 3] !== 'M16') {
        unsupported(`Unsupported or incomplete Excellon route at "${line}" (expected M15, G01, M16).`);
        continue;
      }
      const from = point(line.replace(/^G0?0/, ''), position);
      const to = from && point(cut[1], from);
      if (from && to) slot(from, to, diameter);
      i += 3;
      continue;
    }
    if (routing) { unsupported(`Unsupported routing command "${line}".`); continue; }
    const g85 = /^([XY].*?)G85([XY].*)$/.exec(line);
    if (g85) {
      const from = point(g85[1], position);
      const to = from && point(g85[2], from);
      if (from && to) slot(from, to, diameter);
      continue;
    }
    const repeat = /^R(\d+)([XY].*)$/.exec(line);
    if (repeat) {
      const count = Number(repeat[1]);
      if (!wasHit || !count || repeated + count > MAX_REPEAT_HITS) {
        unsupported(`Unsupported Excellon repeat "${line}": requires a preceding hit and at most ${MAX_REPEAT_HITS} additional hits per file.`);
        continue;
      }
      const delta = point(repeat[2], { x: 0, y: 0 });
      if (!delta) continue;
      const origin = position;
      repeated += count;
      for (let n = 1; n <= count; n++) hit({ x: origin.x + n * delta.x, y: origin.y + n * delta.y }, diameter);
      continue;
    }
    if (/^[XY]/.test(line)) {
      const p = point(line, position);
      if (p) hit(p, diameter);
    } else unsupported(`Unsupported Excellon command "${line}".`);
  }
  return result;
}

export function parseGerberJobFile(filePath: string, content: string): ParsedGerberJobFile {
  const out: ParsedGerberJobFile = { filePath, filesAttributes: [], errors: [] };
  try {
    const data = JSON.parse(content) as Record<string, unknown>;
    const general = data.GeneralSpecs as Record<string, unknown> | undefined;
    if (general) {
      if (typeof general.LayerNumber === 'number') out.layerNumber = general.LayerNumber;
      if (typeof general.BoardThickness === 'number') out.boardThicknessMm = general.BoardThickness;
      const sz = general.Size as Record<string, unknown> | undefined;
      if (sz && typeof sz.X === 'number' && typeof sz.Y === 'number') out.sizeMm = { x: sz.X, y: sz.Y };
    }
    if (Array.isArray(data.FilesAttributes)) {
      for (const item of data.FilesAttributes) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).Path === 'string') {
          const rec = item as Record<string, unknown>;
          out.filesAttributes.push({
            path: rec.Path as string,
            fileFunction: typeof rec.FileFunction === 'string' ? rec.FileFunction : undefined,
            filePolarity: typeof rec.FilePolarity === 'string' ? rec.FilePolarity : undefined,
          });
        }
      }
    }
  } catch (err) {
    out.errors.push(`Invalid .gbrjob JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}
