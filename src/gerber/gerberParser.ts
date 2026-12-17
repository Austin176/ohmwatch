// SPDX-License-Identifier: AGPL-3.0-only

export type GerberUnit = 'mm' | 'inch';
export type GerberPolarity = 'dark' | 'clear';
export interface GerberBBoxMm { minX: number; minY: number; maxX: number; maxY: number }

export interface GerberAperture {
  code: number; shape: 'circle' | 'rect' | 'obround' | 'polygon' | 'macro';
  widthMm: number; heightMm: number; holeDiameterMm?: number; cornerRadiusMm?: number; macroName?: string; aperFunction?: string;
}
export interface GerberSegment {
  x1Mm: number; y1Mm: number; x2Mm: number; y2Mm: number; widthMm: number;
  apertureCode: number; polarity: GerberPolarity; isArc: boolean; netName?: string;
}
export interface GerberFlash {
  xMm: number; yMm: number; widthMm: number; heightMm: number; shape: GerberAperture['shape'];
  cornerRadiusMm?: number; apertureCode: number; polarity: GerberPolarity; aperFunction?: string; netName?: string;
}
export interface GerberRegion {
  points: Array<{ xMm: number; yMm: number }>; polarity: GerberPolarity; bbox: GerberBBoxMm; netName?: string;
}
export interface ParsedGerberLayer {
  filePath: string; format: 'rs274x' | 'unknown'; unit: GerberUnit | null;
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
  plated: boolean; platedSource: 'x2_attribute' | 'filename' | 'default_pth'; hasEofM30: boolean;
  tools: Record<string, number>; hits: ExcellonDrillHit[]; slots: ExcellonSlot[];
  bbox: GerberBBoxMm | null; errors: string[]; warnings: string[]; unsupportedFeatures: string[];
}
export interface ParsedGerberJobFile {
  filePath: string; layerNumber?: number; boardThicknessMm?: number; sizeMm?: { x: number; y: number };
  filesAttributes: Array<{ path: string; fileFunction?: string; filePolarity?: string }>; errors: string[];
}

const INCH_TO_MM = 25.4;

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
  const padded = trailingZero ? digits.padEnd(total, '0') : digits.padStart(total, '0');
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

function evaluateMacroDimensions(macro: MacroDefinition, params: number[], unitScaleMm: number): { widthMm: number; heightMm: number; cornerRadiusMm?: number; unsupported?: string } {
  const fail = (unsupported: string, w = 0.25, h = 0.25) => ({ widthMm: w, heightMm: h, unsupported });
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
  let maxW = 0, maxH = 0;
  const resolveVal = (tok: string): number | null => {
    const t = tok.trim();
    if (/^\$\d+$/.test(t)) { const i = Number.parseInt(t.slice(1), 10) - 1; return i >= 0 && i < params.length ? params[i]! : null; }
    if (/[+\-xX\/()]/.test(t.replace(/^[+-]/, ''))) return null;
    const v = Number.parseFloat(t);
    return Number.isFinite(v) ? v : null;
  };

  for (const block of blocks) {
    if (block.startsWith('$')) return fail(`Macro ${macro.name} uses variable expressions (${block})`);
    const parts = block.split(',').map((p) => p.trim());
    const prim = Number.parseInt(parts[0] ?? '', 10);
    if (prim === 1 && parts.length >= 3) {
      const d = resolveVal(parts[2]!);
      if (d === null) return fail(`Macro ${macro.name} circle expression`);
      maxW = Math.max(maxW, Math.abs(d) * unitScaleMm); maxH = Math.max(maxH, Math.abs(d) * unitScaleMm);
    } else if ((prim === 21 || prim === 22) && parts.length >= 4) {
      const w = resolveVal(parts[2]!), h = resolveVal(parts[3]!);
      if (w === null || h === null) return fail(`Macro ${macro.name} rect expression`);
      maxW = Math.max(maxW, Math.abs(w) * unitScaleMm); maxH = Math.max(maxH, Math.abs(h) * unitScaleMm);
    } else if (prim === 20 && parts.length >= 7) {
      const vals = [2, 3, 4, 5, 6].map((i) => resolveVal(parts[i]!));
      if (vals.some((v) => v === null)) return fail(`Macro ${macro.name} vector line expression`);
      const [w, sx, sy, ex, ey] = vals as number[];
      maxW = Math.max(maxW, (Math.hypot(ex - sx, ey - sy) + Math.abs(w)) * unitScaleMm);
      maxH = Math.max(maxH, Math.abs(w) * unitScaleMm);
    } else if (prim === 4 && parts.length >= 6) {
      const nVerts = resolveVal(parts[2]!);
      if (nVerts === null || nVerts < 3) return fail(`Macro ${macro.name} outline vertex count`);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i <= nVerts; i++) {
        const vx = resolveVal(parts[3 + i * 2] ?? ''), vy = resolveVal(parts[4 + i * 2] ?? '');
        if (vx === null || vy === null) return fail(`Macro ${macro.name} outline coord expression`);
        minX = Math.min(minX, vx); maxX = Math.max(maxX, vx); minY = Math.min(minY, vy); maxY = Math.max(maxY, vy);
      }
      maxW = Math.max(maxW, (maxX - minX) * unitScaleMm); maxH = Math.max(maxH, (maxY - minY) * unitScaleMm);
    } else if (prim === 5 && parts.length >= 6) {
      const d = resolveVal(parts[5]!);
      if (d === null) return fail(`Macro ${macro.name} polygon expression`);
      maxW = Math.max(maxW, Math.abs(d) * unitScaleMm); maxH = Math.max(maxH, Math.abs(d) * unitScaleMm);
    } else return fail(`Unsupported aperture macro primitive code ${prim} in ${macro.name}`, Math.max(maxW, 0.25), Math.max(maxH, 0.25));
  }
  return { widthMm: maxW || 0.25, heightMm: maxH || 0.25 };
}

function discretizeArc(x1: number, y1: number, x2: number, y2: number, iOff: number, jOff: number, cw: boolean, multiQuadrant: boolean): Array<{ x: number; y: number }> {
  let cx = x1 + iOff, cy = y1 + jOff;
  if (!multiQuadrant) {
    const absI = Math.abs(iOff), absJ = Math.abs(jOff);
    let bestErr = Infinity;
    for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]] as const) {
      const ccx = x1 + sx * absI, ccy = y1 + sy * absJ;
      const err = Math.abs(Math.hypot(x1 - ccx, y1 - ccy) - Math.hypot(x2 - ccx, y2 - ccy));
      if (err < bestErr) { bestErr = err; cx = ccx; cy = ccy; }
    }
  }
  const r = Math.hypot(x1 - cx, y1 - cy);
  if (r < 1e-6) return [{ x: x2, y: y2 }];
  const a1 = Math.atan2(y1 - cy, x1 - cx), a2 = Math.atan2(y2 - cy, x2 - cx);
  let sweep = a2 - a1;
  if (cw) { if (sweep >= 0) sweep -= 2 * Math.PI; if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) sweep = -2 * Math.PI; }
  else { if (sweep <= 0) sweep += 2 * Math.PI; if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) sweep = 2 * Math.PI; }
  const steps = Math.max(8, Math.min(64, Math.ceil((Math.abs(sweep) / (Math.PI / 2)) * 12)));
  return Array.from({ length: steps }, (_, i) => {
    const s = i + 1, a = a1 + (sweep * s) / steps;
    return s === steps ? { x: x2, y: y2 } : { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
  });
}

export function parseGerberFile(filePath: string, content: string): ParsedGerberLayer {
  const result: ParsedGerberLayer = {
    filePath, format: 'rs274x', unit: null, hasNegativePolarity: false, clearObjectCount: 0, hasEofM02: false,
    apertures: {}, segments: [], flashes: [], regions: [], arcCount: 0, macroNames: [],
    bbox: null, errors: [], warnings: [], unsupportedFeatures: [],
  };
  if (!content.trim()) { result.format = 'unknown'; result.errors.push('Gerber file is empty.'); return result; }

  const tokens: Array<{ kind: 'ext' | 'cmd'; text: string }> = [];
  for (let idx = 0; idx < content.length;) {
    const ch = content[idx];
    if (ch === '\r' || ch === '\n' || ch === ' ' || ch === '\t') { idx++; continue; }
    if (ch === '%') {
      const end = content.indexOf('%', idx + 1);
      if (end === -1) { result.errors.push('Unterminated extended command (%) in Gerber file.'); break; }
      tokens.push({ kind: 'ext', text: content.slice(idx + 1, end).trim() });
      idx = end + 1;
      continue;
    }
    const star = content.indexOf('*', idx);
    if (star === -1) {
      const tail = content.slice(idx).trim();
      if (tail) result.errors.push(`Unterminated Gerber command block without '*': "${tail.slice(0, 40)}"`);
      break;
    }
    const block = content.slice(idx, star).replace(/[\r\n]/g, '').trim();
    if (block) tokens.push({ kind: 'cmd', text: block });
    idx = star + 1;
  }

  const macros = new Map<string, MacroDefinition>();
  let unitScaleMm = 1, polarity: GerberPolarity = 'dark', currentAperture: number | null = null;
  let currentAperFunction: string | undefined, currentNetName: string | undefined;
  let interpMode: 'linear' | 'cw' | 'ccw' = 'linear', multiQuadrant = false, inRegion = false;
  let regionPoints: Array<{ xMm: number; yMm: number }> = [], curX = 0, curY = 0;
  let lastOp: 'D01' | 'D02' | 'D03' = 'D02';
  const recordUnsupported = (msg: string) => { if (!result.unsupportedFeatures.includes(msg)) result.unsupportedFeatures.push(msg); };

  for (const tok of tokens) {
    if (tok.kind === 'ext') {
      const rawExt = tok.text;
      if (rawExt.startsWith('AM')) {
        const firstStar = rawExt.indexOf('*');
        if (firstStar === -1) { result.errors.push(`Malformed aperture macro definition: %${rawExt.slice(0, 40)}%`); continue; }
        const macroName = rawExt.slice(2, firstStar).trim(), macroBody = rawExt.slice(firstStar + 1);
        const hasComplex = /\$[0-9]+\s*=/.test(macroBody);
        macros.set(macroName, { name: macroName, body: macroBody, hasUnsupportedSyntax: hasComplex, unsupportedReason: hasComplex ? `Aperture macro ${macroName} contains arithmetic variable definitions` : undefined });
        if (!result.macroNames.includes(macroName)) result.macroNames.push(macroName);
        continue;
      }
      for (const stmt of rawExt.split('*').map((s) => s.trim()).filter(Boolean)) {
        if (stmt === 'MOMM') { result.unit = 'mm'; unitScaleMm = 1; }
        else if (stmt === 'MOIN') { result.unit = 'inch'; unitScaleMm = INCH_TO_MM; }
        else if (stmt.startsWith('FS')) {
          const m = /^FS([LT])([AI])X(\d)(\d)Y(\d)(\d)$/.exec(stmt);
          if (!m) result.errors.push(`Unsupported or malformed format specification: %${stmt}*%`);
          else {
            result.coordinateFormat = { zeroSuppression: m[1] as 'L' | 'T', coordMode: m[2] as 'A' | 'I', xInt: +m[3], xDec: +m[4], yInt: +m[5], yDec: +m[6] };
            if (m[2] === 'I') recordUnsupported('Incremental coordinate mode (%FS.I%) is not supported for exact geometry checks.');
          }
        } else if (stmt === 'LPD') polarity = 'dark';
        else if (stmt === 'LPC') { polarity = 'clear'; result.hasNegativePolarity = true; }
        else if (stmt.startsWith('SR') && stmt !== 'SR') recordUnsupported(`Step-and-repeat (%${stmt}*%) is not expanded for geometry verification.`);
        else if (stmt.startsWith('AB') && stmt !== 'AB') recordUnsupported(`Aperture block (%${stmt}*%) is not expanded for geometry verification.`);
        else if (stmt.startsWith('TF.FileFunction,')) result.x2FileFunction = stmt.slice(16).trim();
        else if (stmt.startsWith('TF.FilePolarity,')) {
          result.x2FilePolarity = stmt.slice(16).trim();
          if (result.x2FilePolarity.toLowerCase() === 'negative') result.hasNegativePolarity = true;
        } else if (stmt.startsWith('TF.GenerationSoftware,')) result.x2GenerationSoftware = stmt.slice(22).trim();
        else if (stmt.startsWith('TA.AperFunction,')) currentAperFunction = stmt.slice(16).trim();
        else if (stmt.startsWith('TO.N,')) currentNetName = stmt.slice(5).trim() || undefined;
        else if (stmt === 'TD' || stmt === 'TD.AperFunction') { currentAperFunction = undefined; if (stmt === 'TD') currentNetName = undefined; }
        else if (stmt === 'TD.N') currentNetName = undefined;
        else if (stmt.startsWith('ADD')) {
          const m = /^ADD(\d+)([A-Za-z_.$][A-Za-z0-9_.$]*)(?:,(.+))?$/.exec(stmt);
          if (!m) { result.errors.push(`Malformed aperture definition: %${stmt}*%`); continue; }
          const code = Number.parseInt(m[1], 10), typeName = m[2];
          const params = (m[3] ?? '').split('X').filter(Boolean).map(Number.parseFloat);
          if (params.some((v) => !Number.isFinite(v))) { result.errors.push(`Invalid numeric aperture parameter in %${stmt}*%`); continue; }
          const sc = (i: number) => params[i] !== undefined ? params[i]! * unitScaleMm : undefined;
          if (typeName === 'C' && params.length >= 1) {
            const d = sc(0)!; result.apertures[code] = { code, shape: 'circle', widthMm: d, heightMm: d, holeDiameterMm: sc(1), aperFunction: currentAperFunction };
          } else if ((typeName === 'R' || typeName === 'O') && params.length >= 2) {
            result.apertures[code] = { code, shape: typeName === 'R' ? 'rect' : 'obround', widthMm: sc(0)!, heightMm: sc(1)!, holeDiameterMm: sc(2), aperFunction: currentAperFunction };
          } else if (typeName === 'P' && params.length >= 2) {
            const d = sc(0)!; result.apertures[code] = { code, shape: 'polygon', widthMm: d, heightMm: d, holeDiameterMm: sc(3), aperFunction: currentAperFunction };
          } else {
            const macro = macros.get(typeName);
            const ev = macro ? evaluateMacroDimensions(macro, params, unitScaleMm) : { widthMm: 0.25, heightMm: 0.25, unsupported: `Undefined aperture macro "${typeName}" referenced by D${code}.` };
            if (ev.unsupported) recordUnsupported(ev.unsupported);
            result.apertures[code] = { code, shape: 'macro', widthMm: ev.widthMm, heightMm: ev.heightMm, cornerRadiusMm: ev.cornerRadiusMm, macroName: typeName, aperFunction: currentAperFunction };
          }
        }
      }
      continue;
    }

    const cmd = tok.text;
    if (cmd.startsWith('G04')) continue;
    if (cmd === 'M02' || cmd === 'M00') { result.hasEofM02 = true; break; }
    if (cmd === 'G70') { result.unit = 'inch'; unitScaleMm = INCH_TO_MM; continue; }
    if (cmd === 'G71') { result.unit = 'mm'; unitScaleMm = 1; continue; }
    if (cmd === 'G36') { inRegion = true; regionPoints = []; continue; }
    if (cmd === 'G37') {
      if (inRegion && regionPoints.length >= 3) {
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
      if (!result.apertures[currentAperture]) result.warnings.push(`Aperture D${currentAperture} selected before definition.`);
      continue;
    }

    const xm = /X([+-]?\d+)/.exec(rest), ym = /Y([+-]?\d+)/.exec(rest);
    const im = /I([+-]?\d+)/.exec(rest), jm = /J([+-]?\d+)/.exec(rest), dm = /D0?([123])$/.exec(rest);
    if (!xm && !ym && !im && !jm && !dm) continue;

    const fmt = result.coordinateFormat ?? { zeroSuppression: 'L' as const, coordMode: 'A' as const, xInt: 3, xDec: 4, yInt: 3, yDec: 4 };
    const tz = fmt.zeroSuppression === 'T';
    const nextX = xm ? parseCoord(xm[1], fmt.xInt, fmt.xDec, tz, unitScaleMm) : curX;
    const nextY = ym ? parseCoord(ym[1], fmt.yInt, fmt.yDec, tz, unitScaleMm) : curY;
    const iOff = im ? parseCoord(im[1], fmt.xInt, fmt.xDec, tz, unitScaleMm) : 0;
    const jOff = jm ? parseCoord(jm[1], fmt.yInt, fmt.yDec, tz, unitScaleMm) : 0;
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) { result.errors.push(`Invalid coordinate in block "${cmd}".`); continue; }

    const op: 'D01' | 'D02' | 'D03' = dm ? (`D0${dm[1]}` as 'D01' | 'D02' | 'D03') : lastOp;
    lastOp = op;
    if (op === 'D02') {
      curX = nextX; curY = nextY;
      if (inRegion) regionPoints.push({ xMm: curX, yMm: curY });
    } else if (op === 'D01') {
      if (inRegion) {
        if (!regionPoints.length) regionPoints.push({ xMm: curX, yMm: curY });
        if (interpMode === 'linear') regionPoints.push({ xMm: nextX, yMm: nextY });
        else { result.arcCount++; for (const pt of discretizeArc(curX, curY, nextX, nextY, iOff, jOff, interpMode === 'cw', multiQuadrant)) regionPoints.push({ xMm: pt.x, yMm: pt.y }); }
      } else {
        const ap = currentAperture !== null ? result.apertures[currentAperture] : undefined;
        const widthMm = ap ? Math.min(ap.widthMm, ap.heightMm) : 0, apCode = currentAperture ?? -1, half = widthMm / 2;
        const pts = interpMode === 'linear' ? [{ x: nextX, y: nextY }] : (result.arcCount++, discretizeArc(curX, curY, nextX, nextY, iOff, jOff, interpMode === 'cw', multiQuadrant));
        let px = curX, py = curY;
        for (const pt of pts) {
          result.segments.push({ x1Mm: px, y1Mm: py, x2Mm: pt.x, y2Mm: pt.y, widthMm, apertureCode: apCode, polarity, isArc: interpMode !== 'linear', netName: currentNetName });
          result.bbox = updateBBox(updateBBox(result.bbox, px, py, half, half), pt.x, pt.y, half, half);
          px = pt.x; py = pt.y;
        }
        if (polarity === 'clear') result.clearObjectCount++;
      }
      curX = nextX; curY = nextY;
    } else {
      const ap = currentAperture !== null ? result.apertures[currentAperture] : undefined;
      const w = ap?.widthMm ?? 0, h = ap?.heightMm ?? 0;
      result.flashes.push({ xMm: nextX, yMm: nextY, widthMm: w, heightMm: h, shape: ap?.shape ?? 'circle', cornerRadiusMm: ap?.cornerRadiusMm, apertureCode: currentAperture ?? -1, polarity, aperFunction: ap?.aperFunction, netName: currentNetName });
      result.bbox = updateBBox(result.bbox, nextX, nextY, w / 2, h / 2);
      if (polarity === 'clear') result.clearObjectCount++;
      curX = nextX; curY = nextY;
    }
  }

  if (inRegion) result.errors.push('Unclosed G36 region at end of Gerber file (missing G37*).');
  if (!result.coordinateFormat) result.errors.push('Missing %FS...*% format specification (legacy RS-274D or corrupt Gerber).');
  if (!result.unit) result.errors.push('Missing %MOMM*%/ %MOIN*% unit specification.');
  if (!result.hasEofM02) result.errors.push('Missing M02* end-of-file marker (Gerber file may be truncated).');
  return result;
}

function parseExcellonCoord(raw: string, unit: GerberUnit, zeroSuppression: 'LZ' | 'TZ'): number {
  const scale = unit === 'inch' ? INCH_TO_MM : 1;
  if (raw.includes('.')) return Number.parseFloat(raw) * scale;
  return parseCoord(raw, unit === 'inch' ? 2 : 3, unit === 'inch' ? 4 : 3, zeroSuppression === 'TZ', scale);
}

export function parseExcellonFile(filePath: string, content: string): ParsedExcellonFile {
  const lowerPath = filePath.toLowerCase();
  const isNpth = /npth|non[-_]?plated/.test(lowerPath), isPth = !isNpth && /pth|plated/.test(lowerPath);
  const result: ParsedExcellonFile = {
    filePath, format: 'excellon', unit: null, zeroSuppression: 'LZ',
    plated: !isNpth, platedSource: isNpth || isPth ? 'filename' : 'default_pth',
    hasEofM30: false, tools: {}, hits: [], slots: [], bbox: null, errors: [], warnings: [], unsupportedFeatures: [],
  };
  if (!content.trim()) { result.errors.push('Excellon drill file is empty.'); return result; }

  let currentTool: string | null = null, curX = 0, curY = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(';')) {
      if (/TF\.FileFunction,\s*NonPlated/i.test(line)) { result.plated = false; result.platedSource = 'x2_attribute'; }
      else if (/TF\.FileFunction,\s*Plated/i.test(line)) { result.plated = true; result.platedSource = 'x2_attribute'; }
      continue;
    }
    if (line === 'M30' || line === 'M00') { result.hasEofM30 = true; break; }
    if (line.startsWith('METRIC') || line.startsWith('INCH')) {
      result.unit = line.startsWith('METRIC') ? 'mm' : 'inch';
      if (line.includes('TZ')) result.zeroSuppression = 'TZ';
      else if (line.includes('LZ')) result.zeroSuppression = 'LZ';
      continue;
    }
    if (line === 'M71' || line === 'M72') { result.unit = line === 'M71' ? 'mm' : 'inch'; continue; }

    const toolDef = /^(T\d+).*C([+-]?\d*\.?\d+)/i.exec(line);
    if (toolDef) {
      const code = `T${Number.parseInt(toolDef[1].slice(1), 10)}`, rawDiam = Number.parseFloat(toolDef[2]);
      if (Number.isFinite(rawDiam) && rawDiam > 0) result.tools[code] = rawDiam * ((result.unit ?? 'mm') === 'inch' ? INCH_TO_MM : 1);
      else result.errors.push(`Invalid drill tool diameter in "${line}".`);
      continue;
    }
    const toolSel = /^(T\d+)$/i.exec(line);
    if (toolSel) { const n = Number.parseInt(toolSel[1].slice(1), 10); currentTool = n === 0 ? null : `T${n}`; continue; }

    const slotMatch = /^X([+-]?[\d.]+)Y([+-]?[\d.]+)G85X([+-]?[\d.]+)Y([+-]?[\d.]+)$/i.exec(line);
    if (slotMatch) {
      const u = result.unit ?? 'mm', diam = currentTool ? result.tools[currentTool] : undefined;
      if (!diam) { result.errors.push(`Slot command "${line}" has no active drill tool.`); continue; }
      const [x1, y1, x2, y2] = [1, 2, 3, 4].map((i) => parseExcellonCoord(slotMatch[i]!, u, result.zeroSuppression)) as [number, number, number, number];
      result.slots.push({ x1Mm: x1, y1Mm: y1, x2Mm: x2, y2Mm: y2, widthMm: diam, lengthMm: Math.hypot(x2 - x1, y2 - y1) + diam, toolCode: currentTool!, plated: result.plated });
      result.bbox = updateBBox(updateBBox(result.bbox, x1, y1, diam / 2, diam / 2), x2, y2, diam / 2, diam / 2);
      curX = x2; curY = y2; continue;
    }
    if (/^[XY][+-]?[\d.]+/i.test(line)) {
      const u = result.unit ?? 'mm', xm = /X([+-]?[\d.]+)/i.exec(line), ym = /Y([+-]?[\d.]+)/i.exec(line);
      const x = xm ? parseExcellonCoord(xm[1], u, result.zeroSuppression) : curX;
      const y = ym ? parseExcellonCoord(ym[1], u, result.zeroSuppression) : curY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) { result.errors.push(`Invalid Excellon coordinate in "${line}".`); continue; }
      const diam = currentTool ? result.tools[currentTool] : undefined;
      if (!diam) { result.errors.push(`Drill hit "${line}" has no active tool defined.`); continue; }
      result.hits.push({ xMm: x, yMm: y, diameterMm: diam, toolCode: currentTool!, plated: result.plated });
      result.bbox = updateBBox(result.bbox, x, y, diam / 2, diam / 2);
      curX = x; curY = y;
    }
  }
  if (!result.unit) result.warnings.push('Excellon file did not explicitly declare METRIC or INCH; defaulted to mm.');
  if (!result.hasEofM30) result.errors.push('Missing M30 end-of-file marker in Excellon drill file (may be truncated).');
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
