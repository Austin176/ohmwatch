// SPDX-License-Identifier: AGPL-3.0-only
import { externalTable, externalTables } from '../collector/externalTables.ts';
import { zipName } from '../security/zipName.ts';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, posix, relative, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { GerberDataSummary, GerberFileEntry, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  geometryCount, hasGeometryGaps, parseExcellonFile, parseGerberFile, parseGerberJobFile,
  type ParsedExcellonFile, type ParsedGerberJobFile, type ParsedGerberLayer,
} from './gerberParser.ts';

export interface GerberImportSecurityLimits {
  maxArchiveBytes: number; maxEntryCount: number; maxSingleFileBytes: number;
  maxTotalUncompressedBytes: number; maxCompressionRatio: number;
}

export const DEFAULT_GERBER_SECURITY_LIMITS: GerberImportSecurityLimits = {
  maxArchiveBytes: 64 * 1024 * 1024, maxEntryCount: 256, maxSingleFileBytes: 32 * 1024 * 1024,
  maxTotalUncompressedBytes: 128 * 1024 * 1024, maxCompressionRatio: 100,
};

export type GerberLayerRole =
  | 'copper_top' | 'copper_bottom' | 'copper_inner' | 'soldermask_top' | 'soldermask_bottom'
  | 'silkscreen_top' | 'silkscreen_bottom' | 'paste_top' | 'paste_bottom' | 'profile'
  | 'drill_pth' | 'drill_npth' | 'job_file' | 'other';

export interface ClassifiedGerberFile {
  relativePath: string; sha256: string; byteLength: number;
  format: 'rs274x' | 'excellon' | 'gbrjob' | 'unknown';
  role: GerberLayerRole; innerLayerIndex?: number;
  roleSource: 'x2_attribute' | 'type_comment' | 'gbrjob' | 'filename_heuristic' | 'unknown';
  ambiguousRole?: boolean;
  gerber?: ParsedGerberLayer; excellon?: ParsedExcellonFile; jobFile?: ParsedGerberJobFile;
}

export interface GerberSecurityIssue {
  code: 'PATH_TRAVERSAL' | 'SYMLINK_REJECTED' | 'DUPLICATE_PATH' | 'ZIP_BOMB_COUNT'
    | 'ZIP_BOMB_SIZE' | 'ZIP_BOMB_RATIO' | 'CORRUPT_ARCHIVE' | 'ARCHIVE_TOO_LARGE';
  message: string; entryPath?: string;
}

export interface GerberPackageSummary {
  externalTables?: import('../collector/externalTables.ts').ExternalTables;
  sourcePath: string; sourceKind: 'zip' | 'directory'; sourceSha256: string; parsed: boolean;
  securityIssues: GerberSecurityIssue[]; files: ClassifiedGerberFile[]; jobFile?: ParsedGerberJobFile;
  copperLayerCount: number; specCoverage: { supported: string[]; limitations: string[] };
}

interface RawExtractedEntry { relativePath: string; content: Buffer }
const sha256Hex = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

function validateEntryPath(rawPath: string): { ok: true; normalized: string } | { ok: false; issue: GerberSecurityIssue } {
  const fail = (message: string) => ({ ok: false as const, issue: { code: 'PATH_TRAVERSAL' as const, message, entryPath: rawPath } });
  if (rawPath.includes('\0')) return fail(`Null byte in archive path "${rawPath}".`);
  const unixPath = rawPath.replace(/\\/g, '/');
  if (unixPath.startsWith('/') || /^[A-Za-z]:/.test(unixPath)) return fail(`Absolute or drive-letter path rejected in Gerber archive: "${rawPath}".`);
  const segments = unixPath.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.includes('..')) return fail(`Path traversal segment ("..") rejected in Gerber archive: "${rawPath}".`);
  if (!segments.length) return fail(`Empty normalized path in Gerber archive: "${rawPath}".`);
  return { ok: true, normalized: segments.join('/') };
}

export function readZipEntriesSafely(
  zipBuffer: Buffer, limits: GerberImportSecurityLimits = DEFAULT_GERBER_SECURITY_LIMITS,
): { entries: RawExtractedEntry[]; securityIssues: GerberSecurityIssue[] } {
  const securityIssues: GerberSecurityIssue[] = [], entries: RawExtractedEntry[] = [];
  const pushIssue = (code: GerberSecurityIssue['code'], message: string, entryPath?: string) =>
    securityIssues.push({ code, message, ...(entryPath ? { entryPath } : {}) });

  if (zipBuffer.length > limits.maxArchiveBytes) {
    pushIssue('ARCHIVE_TOO_LARGE', `Archive size (${zipBuffer.length} bytes) exceeds limit (${limits.maxArchiveBytes} bytes).`);
    return { entries, securityIssues };
  }

  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22, min = Math.max(0, zipBuffer.length - 65557); i >= min; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) {
    pushIssue('CORRUPT_ARCHIVE', 'ZIP End-of-Central-Directory (EOCD) signature not found; archive is corrupt or not a valid ZIP.');
    return { entries, securityIssues };
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries > limits.maxEntryCount) {
    pushIssue('ZIP_BOMB_COUNT', `ZIP entry count (${totalEntries}) exceeds security limit (${limits.maxEntryCount}).`);
    return { entries, securityIssues };
  }
  if (cdOffset + cdSize > zipBuffer.length) {
    pushIssue('CORRUPT_ARCHIVE', 'ZIP Central Directory extends past end of file.');
    return { entries, securityIssues };
  }

  const seenPaths = new Set<string>();
  let totalUncompressed = 0, offset = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > zipBuffer.length || zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
      pushIssue('CORRUPT_ARCHIVE', `Invalid Central Directory entry header at index ${i}.`);
      return { entries: [], securityIssues };
    }
    const versionMadeBy = zipBuffer.readUInt16LE(offset + 4);
    const method = zipBuffer.readUInt16LE(offset + 10);
    const compSize = zipBuffer.readUInt32LE(offset + 20);
    const uncompSize = zipBuffer.readUInt32LE(offset + 24);
    const nameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const externalAttr = zipBuffer.readUInt32LE(offset + 38);
    const localOff = zipBuffer.readUInt32LE(offset + 42);
    let rawName: string;
    try { rawName = zipName(zipBuffer, offset, nameLen, extraLen); }
    catch { pushIssue('CORRUPT_ARCHIVE', 'ZIP_FILENAME_ENCODING_UNKNOWN'); return {entries: [], securityIssues}; }
    offset += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/') || rawName.startsWith('__MACOSX/')) continue;
    const hostOs = (versionMadeBy >>> 8) & 0xff, unixMode = (externalAttr >>> 16) & 0xffff;
    if ((hostOs === 3 || unixMode !== 0) && (unixMode & 0o170000) === 0o120000) {
      pushIssue('SYMLINK_REJECTED', `Symbolic link entry rejected in Gerber archive: "${rawName}".`, rawName);
      continue;
    }
    const pathCheck = validateEntryPath(rawName);
    if (!pathCheck.ok) { securityIssues.push(pathCheck.issue); continue; }
    const norm = pathCheck.normalized;
    const dedupKey = norm.toLowerCase();
    if (seenPaths.has(dedupKey)) {
      pushIssue('DUPLICATE_PATH', `Duplicate path entry detected in Gerber archive: "${norm}".`, norm);
      continue;
    }
    seenPaths.add(dedupKey);

    if (uncompSize > limits.maxSingleFileBytes) {
      pushIssue('ZIP_BOMB_SIZE', `Entry "${norm}" uncompressed size (${uncompSize} bytes) exceeds limit (${limits.maxSingleFileBytes}).`, norm);
      continue;
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      pushIssue('ZIP_BOMB_SIZE', `Total uncompressed archive size exceeds limit (${limits.maxTotalUncompressedBytes} bytes).`, norm);
      return { entries: [], securityIssues };
    }
    if (uncompSize > 64 * 1024 && compSize > 0 && uncompSize / compSize > limits.maxCompressionRatio) {
      pushIssue('ZIP_BOMB_RATIO', `Entry "${norm}" compression ratio (${(uncompSize / compSize).toFixed(1)}x) exceeds limit (${limits.maxCompressionRatio}x).`, norm);
      continue;
    }
    if (localOff + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localOff) !== 0x04034b50) {
      pushIssue('CORRUPT_ARCHIVE', `Invalid local file header for "${norm}".`, norm);
      continue;
    }
    const dataStart = localOff + 30 + zipBuffer.readUInt16LE(localOff + 26) + zipBuffer.readUInt16LE(localOff + 28);
    if (dataStart + compSize > zipBuffer.length) {
      pushIssue('CORRUPT_ARCHIVE', `Truncated entry data for "${norm}".`, norm);
      continue;
    }
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
    let content: Buffer;
    if (method === 0) content = Buffer.from(compressedSlice);
    else if (method === 8) {
      try { content = inflateRawSync(compressedSlice, { maxOutputLength: limits.maxSingleFileBytes }); }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushIssue(/buffer|length/i.test(msg) ? 'ZIP_BOMB_SIZE' : 'CORRUPT_ARCHIVE', `Failed to safely inflate "${norm}": ${msg}`, norm);
        continue;
      }
    } else {
      pushIssue('CORRUPT_ARCHIVE', `Unsupported ZIP compression method (${method}) for "${norm}".`, norm);
      continue;
    }
    if (content.length > limits.maxSingleFileBytes) {
      pushIssue('ZIP_BOMB_SIZE', `Actual inflated size of "${norm}" (${content.length} bytes) exceeds limit.`, norm);
      continue;
    }
    if (content.length > 64 * 1024 && compressedSlice.length > 0 && content.length / compressedSlice.length > limits.maxCompressionRatio) {
      pushIssue('ZIP_BOMB_RATIO', `Actual compression ratio of "${norm}" exceeds limit (${limits.maxCompressionRatio}x).`, norm);
      continue;
    }
    entries.push({ relativePath: norm, content });
  }
  return { entries, securityIssues };
}

function readDirectoryEntriesSafely(rootDir: string, limits = DEFAULT_GERBER_SECURITY_LIMITS) {
  const securityIssues: GerberSecurityIssue[] = [], entries: RawExtractedEntry[] = [];
  let totalBytes = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__MACOSX' || ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name), rel = relative(rootDir, full);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) { securityIssues.push({ code: 'SYMLINK_REJECTED', message: `Symbolic link rejected in Gerber directory: "${rel}".`, entryPath: rel }); continue; }
      if (lst.isDirectory()) { walk(full, depth + 1); continue; }
      if (!lst.isFile()) continue;
      if (entries.length >= limits.maxEntryCount) { securityIssues.push({ code: 'ZIP_BOMB_COUNT', message: `File count in Gerber directory exceeds limit (${limits.maxEntryCount}).` }); return; }
      if (lst.size > limits.maxSingleFileBytes) { securityIssues.push({ code: 'ZIP_BOMB_SIZE', message: `File "${rel}" (${lst.size} bytes) exceeds size limit.`, entryPath: rel }); continue; }
      totalBytes += lst.size;
      if (totalBytes > limits.maxTotalUncompressedBytes) { securityIssues.push({ code: 'ZIP_BOMB_SIZE', message: `Total Gerber directory size exceeds limit (${limits.maxTotalUncompressedBytes} bytes).` }); return; }
      entries.push({ relativePath: rel.replace(/\\/g, '/'), content: readFileSync(full) });
    }
  };
  walk(rootDir, 0);
  return { entries, securityIssues };
}

function classifyFromX2Function(fn: string): { role: GerberLayerRole; innerLayerIndex?: number } | null {
  const parts = fn.split(',').map((s) => s.trim().toLowerCase());
  const head = parts[0], isBot = parts.includes('bot') || parts.includes('bottom');
  if (head === 'copper') {
    if (parts.includes('top')) return { role: 'copper_top' };
    if (isBot) return { role: 'copper_bottom' };
    const lm = /^l(\d+)$/.exec(parts[1] ?? '');
    if (parts.includes('inr') || parts.includes('inner') || lm) return { role: 'copper_inner', innerLayerIndex: lm ? Number.parseInt(lm[1], 10) : undefined };
    return { role: 'copper_top' };
  }
  if (head === 'soldermask') return { role: isBot ? 'soldermask_bottom' : 'soldermask_top' };
  if (head === 'legend' || head === 'silkscreen') return { role: isBot ? 'silkscreen_bottom' : 'silkscreen_top' };
  if (head === 'paste') return { role: isBot ? 'paste_bottom' : 'paste_top' };
  if (head === 'profile') return { role: 'profile' };
  if (head === 'plated') return { role: 'drill_pth' };
  if (head === 'nonplated') return { role: 'drill_npth' };
  return null;
}

function classifyFromFilename(filePath: string, format: ClassifiedGerberFile['format']): { role: GerberLayerRole; innerLayerIndex?: number } {
  const lower = basename(filePath).toLowerCase(), ext = extname(lower);
  if (format === 'gbrjob' || ext === '.gbrjob') return { role: 'job_file' };
  if (format === 'excellon' || ext === '.drl' || ext === '.xln' || ext === '.ncd') return { role: /npth|non[-_]?plated/.test(lower) ? 'drill_npth' : 'drill_pth' };
  if (ext === '.gtl' || ext === '.cmp' || /(^|[-_.])(f[._-]cu|top_?copper|toplayer|gtl)([-_.]|$)/.test(lower)) return { role: 'copper_top' };
  if (ext === '.gbl' || ext === '.sol' || /(^|[-_.])(b[._-]cu|bottom_?copper|bottomlayer|gbl)([-_.]|$)/.test(lower)) return { role: 'copper_bottom' };
  const innerExt = /^\.g(\d+)$/.exec(ext);
  if (innerExt) return { role: 'copper_inner', innerLayerIndex: Number.parseInt(innerExt[1], 10) };
  const innerName = /in(\d+)[-_]?cu|inner[-_]?(\d+)|l(\d+)[-_]?cu/.exec(lower);
  if (innerName) return { role: 'copper_inner', innerLayerIndex: Number.parseInt(innerName[1] ?? innerName[2] ?? innerName[3] ?? '2', 10) };
  if (ext === '.gts' || /(f[._-]mask|top_?solder|topsolder|gts)/.test(lower)) return { role: 'soldermask_top' };
  if (ext === '.gbs' || /(b[._-]mask|bottom_?solder|bottomsolder|gbs)/.test(lower)) return { role: 'soldermask_bottom' };
  if (ext === '.gto' || /(f[._-]silk|top_?silk|topsilk|gto)/.test(lower)) return { role: 'silkscreen_top' };
  if (ext === '.gbo' || /(b[._-]silk|bottom_?silk|bottomsilk|gbo)/.test(lower)) return { role: 'silkscreen_bottom' };
  if (ext === '.gtp' || /(f[._-]paste|top_?paste|gtp)/.test(lower)) return { role: 'paste_top' };
  if (ext === '.gbp' || /(b[._-]paste|bottom_?paste|gbp)/.test(lower)) return { role: 'paste_bottom' };
  if (ext === '.gko' || /(edge[._-]?cuts|outline|boardoutline|profile|keepout|gko)/.test(lower)) return { role: 'profile' };
  return { role: 'other' };
}

const GERBER_EXTS = new Set(['.cmp', '.sol', '.gbr', '.gtl', '.gbl', '.gts', '.gbs', '.gto', '.gbo', '.gtp', '.gbp', '.gko', '.gm1', '.ger', '.art']);
function detectFileFormat(filePath: string, text: string): ClassifiedGerberFile['format'] {
  const ext = extname(filePath.toLowerCase());
  if (ext === '.gbrjob') return 'gbrjob';
  if (ext === '.drl' || ext === '.xln' || ext === '.ncd' || ext === '.exc' ||
      (/^\s*T\d+C[\d.]+/im.test(text) && /^\s*(?:METRIC|INCH|M7[12]|M30)\b/im.test(text)) || (/^\s*M48\b/im.test(text) && /^\s*T\d+/im.test(text))) return 'excellon';
  if (GERBER_EXTS.has(ext) || /^\.g\d+$/.test(ext) || /%FS[LT][AI]|%MO(?:MM|IN)\*%|%ADD\d+/.test(text)) return 'rs274x';
  return 'unknown';
}

// Resolve only relative to the job. Preserve exact case before a unique folded match.
const folded = (path: string) => path.normalize('NFC').toLowerCase();
function indexJobRoles(entries: RawExtractedEntry[]) {
  const jobs = new Map<string, ParsedGerberJobFile>();
  const paths = new Map<string, string[]>();
  for (const entry of entries) {
    const path = entry.relativePath;
    if (path.toLowerCase().endsWith('.gbrjob')) {
      jobs.set(path, parseGerberJobFile(path, entry.content.toString('utf-8')));
    } else {
      const key = folded(path);
      const group = paths.get(key) ?? [];
      group.push(path);
      paths.set(key, group);
    }
  }
  const roles = new Map<string, ParsedGerberJobFile['filesAttributes'][number]>();
  const ambiguous = new Set<string>(), unresolved = new Set<string>();
  for (const [path, job] of jobs) {
    for (const attr of job.filesAttributes) {
      if (!attr.fileFunction && !attr.filePolarity) continue;
      const ref = attr.path.replace(/\\/g, '/');
      if (/^(?:\/|[a-z]:)/i.test(ref) || ref.split('/').includes('..')) continue;
      const local = posix.join(posix.dirname(path), ref);
      const candidates = paths.get(folded(local)) ?? [];
      const exact = candidates.filter(c => c === local);
      const matches = exact.length ? exact : candidates;
      if (!matches.length) unresolved.add(folded(posix.basename(ref)));
      for (const key of matches) {
        if (matches.length !== 1 || roles.has(key)) ambiguous.add(key);
        else roles.set(key, attr);
      }
    }
  }
  // An unresolved reference cannot supply a role. Flag unbound lookalikes so
  // filename defaults cannot certify them as matching the job either.
  for (const [key, group] of paths) if (unresolved.has(posix.basename(key))) {
    for (const path of group) if (!roles.has(path)) ambiguous.add(path);
  }
  return { jobs, roles, ambiguous };
}

export function importGerberPackage(inputPath: string, limits = DEFAULT_GERBER_SECURITY_LIMITS): GerberPackageSummary {
  const absPath = resolve(inputPath), st = statSync(absPath);
  const isZip = st.isFile() && absPath.toLowerCase().endsWith('.zip');
  let rawEntries: RawExtractedEntry[] = [], securityIssues: GerberSecurityIssue[] = [], sourceSha256 = '';

  if (isZip && st.size > limits.maxArchiveBytes) {
    securityIssues.push({
      code: 'ARCHIVE_TOO_LARGE',
      message: `Archive size (${st.size} bytes) exceeds limit (${limits.maxArchiveBytes} bytes).`,
    });
  } else if (isZip) {
    const buf = readFileSync(absPath);
    sourceSha256 = sha256Hex(buf);
    ({ entries: rawEntries, securityIssues } = readZipEntriesSafely(buf, limits));
  } else if (st.isDirectory()) {
    ({ entries: rawEntries, securityIssues } = readDirectoryEntriesSafely(absPath, limits));
    const h = createHash('sha256');
    for (const e of [...rawEntries].sort((a, b) => a.relativePath.localeCompare(b.relativePath))) h.update(e.relativePath).update(e.content);
    sourceSha256 = h.digest('hex');
  } else {
    securityIssues.push({ code: 'CORRUPT_ARCHIVE', message: `Gerber input must be a directory or .zip file, got: "${absPath}".` });
  }

  const { jobs, roles, ambiguous } = indexJobRoles(rawEntries);
  const jobFile = jobs.size === 1 ? jobs.values().next().value : undefined;

  const files: ClassifiedGerberFile[] = rawEntries.map((ent) => {
    if (externalTable.test(ent.relativePath)) return {
      relativePath: ent.relativePath, sha256: sha256Hex(ent.content), byteLength: ent.content.length,
      format: 'unknown', role: 'other', roleSource: 'unknown',
    };
    const text = ent.content.toString('utf-8');
    const detected = detectFileFormat(ent.relativePath, text);
    const base = { relativePath: ent.relativePath, sha256: sha256Hex(ent.content), byteLength: ent.content.length };
    const key = ent.relativePath;
    const jobCls = ambiguous.has(key) ? null : classifyFromX2Function(roles.get(key)?.fileFunction ?? '');
    const format = detected === 'unknown' && jobCls ? (jobCls.role.startsWith('drill_') ? 'excellon' : 'rs274x') : detected;
    if (format === 'gbrjob') {
      return { ...base, format, role: 'job_file', roleSource: 'gbrjob', jobFile: jobs.get(key) };
    }
    if (format === 'excellon') {
      const jobPlated = jobCls?.role === 'drill_pth' ? true : jobCls?.role === 'drill_npth' ? false : undefined;
      const exc = parseExcellonFile(ent.relativePath, text, jobPlated);
      if (ambiguous.has(key) || (jobCls && jobPlated === undefined))
        exc.unsupportedFeatures.push(`Ambiguous or incompatible .gbrjob role for ${ent.relativePath}.`);
      return {
        ...base, format, excellon: exc,
        role: exc.plated ? 'drill_pth' : 'drill_npth',
        roleSource: exc.platedSource === 'default_pth' ? 'unknown' : exc.platedSource === 'filename' ? 'filename_heuristic' : exc.platedSource,
      };
    }
    if (format === 'rs274x') {
      const gbr = parseGerberFile(ent.relativePath, text);
      const polarity = roles.get(key)?.filePolarity?.trim();
      if (polarity) {
        if (!/^(positive|negative)$/i.test(polarity) || (gbr.x2FilePolarity && gbr.x2FilePolarity.toLowerCase() !== polarity.toLowerCase()))
          gbr.unsupportedFeatures.push('Conflicting or invalid .gbrjob / X2 FilePolarity.');
        gbr.x2FilePolarity ??= polarity;
        if (/^negative$/i.test(polarity)) gbr.hasNegativePolarity = true;
      }
      const x2Cls = gbr.x2FileFunction ? classifyFromX2Function(gbr.x2FileFunction) : null;
      const ambiguousRole = ambiguous.has(key) || !!jobCls?.role.startsWith('drill_') || !!(x2Cls && jobCls &&
        (x2Cls.role !== jobCls.role || x2Cls.innerLayerIndex !== jobCls.innerLayerIndex));
      if (ambiguousRole) gbr.unsupportedFeatures.push(`Ambiguous .gbrjob / X2 layer assignment for ${ent.relativePath}.`);
      const cls = x2Cls ?? jobCls ?? classifyFromFilename(ent.relativePath, format);
      // Drill drawing glyphs are fully represented by the local difference.
      // Solid-only distance routines cannot certify a hollow manufacturing land.
      if (cls.role !== 'other' && gbr.flashes.some(f => f.clearOutlinesMm?.length || f.holeDiameterMm))
        gbr.unsupportedFeatures.push('Hollow manufacturing lands require subtractive clearance analysis.');
      const roleSource: ClassifiedGerberFile['roleSource'] = x2Cls ? 'x2_attribute' : jobCls ? 'gbrjob' : cls.role === 'other' ? 'unknown' : 'filename_heuristic';
      return { ...base, format, role: cls.role, innerLayerIndex: cls.innerLayerIndex, roleSource, gerber: gbr, ambiguousRole };
    }
    return { ...base, format: 'unknown', role: 'other', roleSource: 'unknown' };
  });

  // Never combine different exports into a synthetic board. A unique job
  // may explicitly bind files from several subdirectories.
  const projects = new Set<string>();
  const copperDirs = new Set<string>();
  for (const f of files) {
    if (!f.gerber && !f.excellon) continue;
    const key = f.relativePath;
    if (jobs.size === 1 && roles.has(key)) continue;
    if (f.role.startsWith('copper_')) copperDirs.add(posix.dirname(key));
    const name = posix.basename(key).toLowerCase();
    const stem = name.replace(/\.(?:gtl|gbl|gko|cmp|sol|gts|gbs|gto|gbo|gtp|gbp|g\d+)$/, '')
      .replace(/(?:^|[-_.])(?:[fb][._-](?:cu|mask|silks?|paste)|edge[._-]?cuts|in\d+[._-]cu)\.gbr$/, '')
      .replace(/(?:^|[-_.])(?:l\d+|(?:top|bot(?:tom)?)(?:[_-]?(?:copper|mask|silk|silkscreen|soldermask|pastemask))?(?:layer)?|(?:board)?outline(?:layer)?|profile|edge|cu|inner\d*|mask|silk)$/, '');
    if (stem && stem !== name) projects.add(posix.join(posix.dirname(key), stem));
  }
  if (jobs.size > 1 || projects.size > 1 || copperDirs.size > 1) {
    for (const f of files) {
      const parsed = f.gerber ?? f.excellon;
      if (!parsed) continue;
      f.ambiguousRole = true;
      parsed.unsupportedFeatures.push('Multiple manufacturing projects or jobs. Import one export at a time.');
    }
  }

  return {
    sourcePath: absPath, sourceKind: isZip ? 'zip' : 'directory', sourceSha256,
    parsed: securityIssues.length === 0 && files.some(f => f.gerber ? geometryCount(f.gerber) : f.excellon && geometryCount(f.excellon)),
    securityIssues, files, jobFile, externalTables: externalTables(files.map(f => f.relativePath)),
    copperLayerCount: files.filter((f) => f.role === 'copper_top' || f.role === 'copper_bottom' || f.role === 'copper_inner').length,
    specCoverage: {
      supported: [
        'RS-274X / Gerber X2 (%FSLA/%FSTA, %MOMM/%MOIN, %ADD C/R/O/P, basic %AM primitives 1/4/5/20/21/22)',
        'Linear (G01), Arc (G02/G03 G74/G75), Region (G36/G37), Polarity (%LPD/%LPC)',
        'Gerber X2 attributes (%TF.FileFunction, %TF.FilePolarity, %TA.AperFunction, %TO.N)',
        'Gerber Job File (.gbrjob JSON) and Excellon (METRIC/INCH/M71/M72, FILE_FORMAT, LZ/TZ, PTH/NPTH, G85, G00/M15/G01/M16, R repeats)',
      ],
      limitations: [
        'Standalone Gerber lacks full schematic net semantics (unless X2 %TO.N or IPC-D-356 netlist is provided).',
        'Complex aperture macro expressions ($n=..., primitives 6/7), %SR step-and-repeat, %AB aperture blocks, and negative polarity (%LPC) subtractive clearances are explicitly flagged as UNKNOWN rather than auto-passed.',
      ],
    },
  };
}

// A through-drill export can include a second, via-only view. Keep the raw
// files intact. Exclude a view only when every hit also occurs in its parent.
export function physicalDrillFiles(pkg: GerberPackageSummary, viaHits?: Set<ParsedExcellonFile['hits'][number]>): ClassifiedGerberFile[] {
  const files = pkg.files.filter(f => f.format === 'excellon' && f.excellon);
  const key = (hit: ParsedExcellonFile['hits'][number]) =>
    [hit.xMm, hit.yMm, hit.diameterMm, hit.plated].join('|');
  return files.filter(file => {
    const view = file.excellon!;
    const parentName = file.relativePath.replace(/_via(?=\.(?:drl|xln|exc)$)/i, '');
    if (parentName === file.relativePath || !view.plated || !view.hits.length ||
        view.slots.length || hasGeometryGaps(view)) return true;
    const candidates = files.filter(other => folded(other.relativePath) === folded(parentName));
    const parent = (candidates.find(other => other.relativePath === parentName) ??
      (candidates.length === 1 ? candidates[0] : undefined))?.excellon;
    if (!parent?.plated || hasGeometryGaps(parent)) return true;
    const available = new Map(parent.hits.map(hit => [key(hit), hit]));
    if (available.size !== parent.hits.length) return true;
    const matched: typeof parent.hits = [];
    for (const hit of view.hits) {
      const id = key(hit), original = available.get(id);
      if (!original || !hit.plated) return true;
      matched.push(original);
      available.delete(id);
    }
    // Classify parent objects only after proving the entire one-to-one subset.
    if (viaHits) for (const hit of matched) viaHits.add(hit);
    return false;
  });
}

export function toGerberDataSummary(pkg: GerberPackageSummary, fabProfileId?: string): GerberDataSummary {
  const files: GerberFileEntry[] = pkg.files.map((f) => ({
    path: f.relativePath, layerRole: f.role, sha256: f.sha256,
    format: f.format === 'rs274x' ? 'rs274x' : f.format === 'excellon' ? 'excellon' : 'unknown',
  }));
  return {
    externalTables: pkg.externalTables, sourceDir: pkg.sourcePath, files, parsed: pkg.parsed,
    ...(pkg.securityIssues.length ? { unsupportedReason: `Gerber archive security violation: ${pkg.securityIssues.map((s) => s.code).join(', ')}` } : {}),
    packageData: pkg, fabProfileId,
  };
}

export function createStandaloneGerberSnapshot(
  gerberPath: string, options?: { fabProfileId?: string; limits?: GerberImportSecurityLimits },
): { snapshot: ProjectSnapshot; gerberPackage: GerberPackageSummary } {
  const pkg = importGerberPackage(gerberPath, options?.limits);
  return {
    gerberPackage: pkg,
    snapshot: {
      externalTables: pkg.externalTables, projectName: basename(pkg.sourcePath), capturedAt: new Date().toISOString(), netlistSource: 'canvas_fallback',
      sourceProvenance: { format: 'gerber', sourcePath: pkg.sourcePath, sourceHash: pkg.sourceSha256, trusted: pkg.securityIssues.length === 0 },
      nativeDrcExecuted: false, schDocumentState: 'not_available',
      components: [], nets: [], schDrcPassed: false, schDrcStrictPassed: false, schDrcDegraded: false,
      schDrcItems: [], pcbDrcState: 'empty', pcbDrcItems: [], gerberData: toGerberDataSummary(pkg, options?.fabProfileId),
    },
  };
}
