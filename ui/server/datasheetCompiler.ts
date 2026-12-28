// SPDX-License-Identifier: AGPL-3.0-only
import { HttpInputError } from './requestGuard.ts';
import { assertPublicDownloadUrl, downloadPublicResource } from '../../src/security/publicDownload.ts';
import { verifyPdfCitation } from '../../src/datasheet/factVerifier.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  renameSync,
  statSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { LanguageModel } from 'ai';

import type { ProjectComponent, ProjectSnapshot } from '../../src/collector/lcedaCollector.ts';
import {
  validateDatasheetDraft,
  type DatasheetDraftValidationResult,
} from '../../src/datasheet/draftValidator.ts';
import { validateProjectDatasheetProfile } from '../../src/datasheet/profileValidation.ts';
import {
  deriveFamilyPartRegex,
  lookupDevicesViaLcedaCli,
  parseVoltageRangeFromDeviceText,
} from '../../src/datasheet/cliDeviceLookup.ts';
import type { DatasheetConstraintProfile } from '../../src/datasheet/types.ts';

const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MiB hard cap
const MAX_EXCERPT_CHARS = 32_000;

export interface UserDatasheetLibraryEntry {
  profile: DatasheetConstraintProfile;
  rawProfile: Record<string, unknown>;
  fileName: string;
  savedAt: string;
  sourceType: 'lcsc' | 'url' | 'local-pdf' | 'manual';
  documentName?: string;
  documentSha256?: string;
  lcscId?: string;
}

export interface DatasheetLookupCandidate {
  lcscId?: string;
  partNumber: string;
  manufacturer?: string;
  packageName?: string;
  description?: string;
  datasheetUrl?: string;
  viewerUrl?: string;
  supplyVoltageText?: string;
  source: 'schematic' | 'lceda-cli';
}

export interface QuoteVerificationItem {
  ruleCode: string;
  sectionRef: string;
  sourceQuote: string;
  pdfHash: string;
  page?: number;
  quoteHash: string;
  candidatePages?: number[];
  verified: boolean;
}

export interface SmartPdfExtractionResult {
  sha256: string;
  totalPages: number;
  selectedPages: number[];
  isScannedPdf: boolean;
  fullTextLower: string;
  pages: string[];
  excerptText: string;
}

export function getUserDatasheetDir(): string {
  return join(homedir(), '.ohmwatch', 'user-datasheets');
}

// Stage every file before publishing anything. Keep previous profiles until both
// destinations succeed. Shared content-addressed PDFs never need replacement.
function publishProfiles(files: Array<{ path: string; data: string | Buffer }>) {
  const staged: Array<{ path: string; temp: string; backup?: string; published: boolean }> = [];
  const dirs = new Set(files.map(file => dirname(file.path)));
  for (const dir of dirs) {
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new HttpInputError(400, '保存目录无效。', 'invalid_export_dir');
  }
  try {
    for (const file of files) {
      mkdirSync(dirname(file.path), { recursive: true });
      const existing = lstatSync(file.path, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) throw new HttpInputError(400, '目标不是普通文件。', 'invalid_export_file');
      if (existing && Buffer.isBuffer(file.data)) {
        if (existing.size !== file.data.length || !readFileSync(file.path).equals(file.data))
          throw new HttpInputError(409, '已有 PDF 与摘要不一致。', 'pdf_hash_mismatch');
        continue;
      }
      const temp = file.path + '.' + randomUUID() + '.tmp';
      staged.push({ path: file.path, temp, published: false });
      writeFileSync(temp, file.data, { flag: 'wx' });
    }
    for (const item of staged) {
      if (existsSync(item.path)) {
        const backup = item.temp + '.bak';
        renameSync(item.path, backup);
        item.backup = backup;
      }
      renameSync(item.temp, item.path);
      item.published = true;
    }
  } catch (error) {
    for (const item of staged.reverse()) {
      rmSync(item.published ? item.path : item.temp, { force: true });
      if (item.backup) renameSync(item.backup, item.path);
    }
    throw error;
  }
  for (const item of staged) if (item.backup) rmSync(item.backup, { force: true });
}

function sanitizeFileSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'custom-ic'
  );
}

export function listUserDatasheetEntries(): UserDatasheetLibraryEntry[] {
  const root = getUserDatasheetDir();
  if (!existsSync(root)) return [];
  const entries: UserDatasheetLibraryEntry[] = [];

  for (const fn of readdirSync(root).sort()) {
    if (!fn.toLowerCase().endsWith('.json')) continue;
    try {
      const fullPath = join(root, fn);
      const parsed = JSON.parse(readFileSync(fullPath, 'utf-8')) as Record<string, unknown>;
      const rawProfile =
        parsed && typeof parsed.profile === 'object' && parsed.profile !== null
          ? (parsed.profile as Record<string, unknown>)
          : parsed;
      const checked = validateProjectDatasheetProfile(rawProfile);
      if (!checked.ok) continue;

      const meta =
        parsed && typeof parsed._ohmwatchUserLibrary === 'object' && parsed._ohmwatchUserLibrary !== null
          ? (parsed._ohmwatchUserLibrary as Record<string, unknown>)
          : {};

      entries.push({
        profile: checked.profile,
        rawProfile,
        fileName: fn,
        savedAt: typeof meta.savedAt === 'string' ? meta.savedAt : '',
        sourceType:
          meta.sourceType === 'lcsc' ||
          meta.sourceType === 'url' ||
          meta.sourceType === 'local-pdf'
            ? meta.sourceType
            : 'manual',
        documentName: typeof meta.documentName === 'string' ? meta.documentName : undefined,
        documentSha256:
          typeof checked.profile.documentSha256 === 'string'
            ? checked.profile.documentSha256
            : typeof meta.documentSha256 === 'string'
              ? meta.documentSha256
              : undefined,
        lcscId:
          typeof meta.lcscId === 'string'
            ? meta.lcscId
            : checked.profile.lcscIds?.[0],
      });
    } catch {
      // Skip corrupted files fail-closed
    }
  }
  return entries;
}

export function getUserDatasheetProfiles(): DatasheetConstraintProfile[] {
  return listUserDatasheetEntries().map((e) => e.profile);
}

export function saveUserDatasheetProfile(params: {
  rawProfile: Record<string, unknown>;
  snapshot?: ProjectSnapshot;
  pdfBuffer?: Buffer;
  documentName?: string;
  sourceType: 'lcsc' | 'url' | 'local-pdf' | 'manual';
  lcscId?: string;
  saveToGlobal?: boolean;
  exportProjectDir?: string;
}): {
  profile: DatasheetConstraintProfile;
  validation: DatasheetDraftValidationResult;
  globalPath?: string;
  projectExportPath?: string;
} {
  const root = getUserDatasheetDir();
  const profileCopy: Record<string, unknown> = { ...params.rawProfile };

  let pdfSha256 =
    typeof profileCopy.documentSha256 === 'string' ? profileCopy.documentSha256.trim() : '';

  if (params.pdfBuffer && params.pdfBuffer.length > 0) {
    const digest = createHash('sha256').update(params.pdfBuffer).digest('hex');
    if (pdfSha256 && pdfSha256 !== digest)
      throw new HttpInputError(400, '草案与 PDF 摘要不一致。', 'pdf_hash_mismatch');
    profileCopy.documentSha256 = pdfSha256 = digest;
  }

  if (params.lcscId && /^C\d+$/i.test(params.lcscId.trim())) {
    const normalizedLcsc = params.lcscId.trim().toUpperCase();
    const existing = Array.isArray(profileCopy.lcscIds)
      ? profileCopy.lcscIds.filter((x): x is string => typeof x === 'string')
      : [];
    if (!existing.includes(normalizedLcsc)) {
      profileCopy.lcscIds = [...existing, normalizedLcsc];
    }
  }

  const validation = validateDatasheetDraft({
    rawProfile: profileCopy,
    snapshot: params.snapshot,
    strictQuotes: false,
  });
  if (!validation.ok) {
    throw new HttpInputError(400, `规格书草案未通过校验：${validation.errors.join('；')}`);
  }

  const checked = validateProjectDatasheetProfile(profileCopy);
  if (!checked.ok) {
    throw new HttpInputError(400, `规格书 Schema 校验失败：${checked.reason}`);
  }

  const projectDir = params.exportProjectDir?.trim();
  if (params.exportProjectDir !== undefined && (!projectDir || !isAbsolute(projectDir) || !statSync(projectDir, { throwIfNoEntry: false })?.isDirectory()))
    throw new HttpInputError(400, '文件型工程需另选有效的导出目录。', 'invalid_export_dir');
  if (!projectDir && params.saveToGlobal === false)
    throw new HttpInputError(400, '请选择至少一个有效的保存目标。', 'missing_save_target');
  const files: Array<{ path: string; data: string | Buffer }> = [];
  const slug = sanitizeFileSlug(checked.profile.profileId);
  let globalPath: string | undefined;
  let projectExportPath: string | undefined;

  if (params.saveToGlobal !== false) {
    globalPath = join(root, `${slug}.json`);
    const envelope = {
      profile: profileCopy,
      _ohmwatchUserLibrary: {
        version: 1,
        savedAt: new Date().toISOString(),
        sourceType: params.sourceType,
        documentName: params.documentName,
        documentSha256: pdfSha256 || undefined,
        lcscId: params.lcscId,
      },
    };
    if (params.pdfBuffer?.length)
      files.push({ path: join(root, 'pdfs', pdfSha256 + '.pdf'), data: params.pdfBuffer });
    files.push({ path: globalPath, data: JSON.stringify(envelope, null, 2) });
  }

  if (projectDir) {
    projectExportPath = join(resolve(projectDir), 'datasheets', slug + '.json');
    files.push({ path: projectExportPath, data: JSON.stringify(profileCopy, null, 2) });
  }
  publishProfiles(files);

  return {
    profile: checked.profile,
    validation,
    globalPath,
    projectExportPath,
  };
}

export function deleteUserDatasheetProfile(profileId: string): boolean {
  const root = getUserDatasheetDir();
  if (!existsSync(root)) return false;
  const entries = listUserDatasheetEntries();
  const hit = entries.find((e) => e.profile.profileId === profileId);
  if (!hit) return false;
  const fullPath = join(root, hit.fileName);
  if (existsSync(fullPath)) {
    rmSync(fullPath, { force: true });
    return true;
  }
  return false;
}

export function getUserPdfPath(sha256: string): string | null {
  if (!/^[a-f0-9]{64}$/i.test(sha256.trim())) return null;
  const pdfPath = join(getUserDatasheetDir(), 'pdfs', `${sha256.trim().toLowerCase()}.pdf`);
  return existsSync(pdfPath) ? pdfPath : null;
}

export function extractPdfUrlFromHtml(html: string, baseUrl: string): string | null {
  if (!html) return null;
  const decoded = html.replace(/&amp;/gi, '&');
  const candidates: string[] = [];

  // 1. Absolute http(s) URLs ending with .pdf (with optional query/fragment)
  const absRe = /https?:\/\/[^"'\s<>\\]+\.pdf(?:[?#][^"'\s<>\\]*)?/gi;
  for (const m of decoded.matchAll(absRe)) {
    candidates.push(m[0]);
  }

  // 2. Protocol-relative or root/relative href/src/data attributes pointing to .pdf
  const relRe = /(?:href|src|data|url)\s*[:=]\s*["']([^"'\s<>]+\.pdf(?:[?#][^"'\s<>]*)?)["']/gi;
  for (const m of decoded.matchAll(relRe)) {
    candidates.push(m[1]);
  }

  for (const raw of candidates) {
    try {
      const resolved = new URL(raw, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      resolved.hash = '';
      return resolved.toString();
    } catch {
      // ignore malformed URL
    }
  }
  return null;
}

async function resolveHtmlDatasheetToPdf(rawUrl: string): Promise<string | null> {
  try {
    const resp = await downloadPublicResource(rawUrl, { maxBytes: MAX_PDF_BYTES, timeoutMs: 6_000 });
    if (resp.contentType.toLowerCase().includes('application/pdf') || resp.body.subarray(0, 5).toString('ascii') === '%PDF-') return resp.url;
    const extracted = extractPdfUrlFromHtml(resp.body.toString('utf8'), resp.url);
    return extracted ? assertPublicDownloadUrl(extracted).toString() : null;
  } catch { return null; }
}

export async function lookupComponentDatasheet(params: {
  lcscId?: string;
  partNumber?: string;
  existingUrl?: string;
}): Promise<{ candidates: DatasheetLookupCandidate[]; warnings: string[] }> {
  const candidates: DatasheetLookupCandidate[] = [];
  const warnings: string[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (item: DatasheetLookupCandidate) => {
    const key = `${(item.lcscId || '').toUpperCase()}|${item.partNumber.toUpperCase()}|${item.datasheetUrl || ''}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push(item);
  };

  if (params.existingUrl && /^https?:\/\//i.test(params.existingUrl.trim())) {
    pushUnique({
      lcscId: params.lcscId,
      partNumber: params.partNumber || '工程自带手册链接',
      datasheetUrl: params.existingUrl.trim(),
      description: '直接来自嘉立创原理图器件属性',
      source: 'schematic',
    });
  }

  const cliHits = await lookupDevicesViaLcedaCli([
    { lcscId: params.lcscId, partNumber: params.partNumber },
  ]);
  for (const hit of cliHits) {
    pushUnique({
      lcscId: hit.lcscId,
      partNumber: hit.partNumber,
      manufacturer: hit.manufacturer,
      packageName: hit.packageName,
      description: hit.description,
      datasheetUrl: hit.datasheetUrl,
      supplyVoltageText: hit.supplyVoltageText,
      source: 'lceda-cli',
    });
  }

  if (candidates.length === 0) {
    warnings.push('通过 lceda-pro CLI 未在系统元件库检索到匹配器件，可直接上传本地原厂 PDF 手册。');
  } else {
    // Resolve LCSC HTML datasheet viewer pages (e.g. item.szlcsc.com/datasheet/...html) to direct .pdf URLs
    await Promise.all(
      candidates.map(async (c) => {
        if (!c.datasheetUrl) return;
        const looksLikeHtml = /\.html?(?:$|[?#])/i.test(c.datasheetUrl) || /item\.szlcsc\.com\/datasheet\//i.test(c.datasheetUrl);
        if (!looksLikeHtml) return;
        const directPdf = await resolveHtmlDatasheetToPdf(c.datasheetUrl);
        if (directPdf) {
          c.viewerUrl = c.datasheetUrl;
          c.datasheetUrl = directPdf;
        }
      }),
    );
  }
  return { candidates, warnings };
}

export interface AutoResolveCliResult {
  resolved: Array<{ designator: string; partNumber: string; profileId: string; voltageRange: string }>;
  unresolved: Array<{ designator: string; partNumber: string; reason: string }>;
}

export function parseVoltageRangeFromPdfText(text: string): { min: number; max: number; snippet: string } | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, ' ');
  const patterns = [
    /(?:recommended\s+operating\s+(?:supply\s+)?voltage|operating\s+(?:supply\s+)?voltage\s+range|input\s+voltage\s+range|supply\s+voltage(?:\s+range)?|v(?:cc|dd|in|bus)\s*(?:operating\s+)?(?:supply\s+)?range|工作电压范围|供电电压范围|输入电压范围|推荐工作电压|工作电压)[^.\n;]{0,60}?(\d+(?:\.\d+)?)\s*V?\s*(?:~|～|-|to)\s*(\d+(?:\.\d+)?)\s*V/i,
    /(?:operates?\s+from|operating\s+from|wide\s+input\s+(?:voltage\s+)?range(?:\s+of)?)\s*(\d+(?:\.\d+)?)\s*V?\s*(?:~|～|-|to)\s*(\d+(?:\.\d+)?)\s*V/i,
    /\b(?:VIN|VDD|VCC|VS)\b\s*[:=]\s*(\d+(?:\.\d+)?)\s*V?\s*(?:~|～|-|to)\s*(\d+(?:\.\d+)?)\s*V/i,
    /(?:Supply\s+Voltage|Operating\s+Voltage|Input\s+Voltage)[^.\n;]{0,40}?\b(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)\s*\|?\s*V?\b/i,
  ];
  for (const re of patterns) {
    const m = normalized.match(re);
    if (!m) continue;
    const min = Number(m[1]);
    const max = Number(m[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > min && max <= 100) {
      return { min, max, snippet: m[0].slice(0, 140) };
    }
  }
  return null;
}

export async function compileDatasheetDeterministic(params: {
  pdfBuffer: Buffer;
  pdfFileName: string;
  designator?: string;
  partNumber: string;
  lcscId?: string;
  snapshot?: ProjectSnapshot;
  targetComponent?: ProjectComponent;
}): Promise<{
  draft: Record<string, unknown>;
  validation: DatasheetDraftValidationResult;
  quoteChecks: QuoteVerificationItem[];
  pdfMeta: {
    sha256: string;
    totalPages: number;
    selectedPages: number[];
    isScannedPdf: boolean;
    fileName: string;
  };
  repairedOnce: boolean;
}> {
  const boardPinNames = params.targetComponent
    ? params.targetComponent.pins.map((p) => `${p.name || p.number}(#${p.number})`)
    : [];
  const extracted = await extractSmartPdfContext(params.pdfBuffer, boardPinNames);
  const part = params.partNumber.trim() || params.targetComponent?.partNumber || 'CUSTOM-IC';
  const slug = sanitizeFileSlug(part).toUpperCase();
  const pdfRange = !extracted.isScannedPdf ? parseVoltageRangeFromPdfText(extracted.excerptText) : null;

  const draft: Record<string, unknown> = {
    profileId: `${slug}-PDF`,
    partNumberRegex: deriveFamilyPartRegex(part),
    ...(params.lcscId && /^C\d+$/i.test(params.lcscId.trim()) ? { lcscIds: [params.lcscId.trim().toUpperCase()] } : {}),
    documentSha256: extracted.sha256,
    documentSource: params.pdfFileName,
    verificationStatus: pdfRange ? 'candidate' : 'unverified',
    evidenceTier: pdfRange ? 'A_DATASHEET_ERRATA' : 'E_CANDIDATE_INFERENCE',
    summary: pdfRange
      ? `${part}（免 AI 从原厂 PDF 提取：工作电压 ${pdfRange.min}V~${pdfRange.max}V，需人工核对后审批）`
      : `${part}（已关联原厂 PDF，但未自动提取到工作电压范围；保持 UNKNOWN，请核对原厂手册后在 JSON 中补全）`,
    ...(pdfRange
      ? {
          voltageConstraints: {
            operatingRange: {
              min: pdfRange.min,
              max: pdfRange.max,
              source: `PDF Extracted: ${pdfRange.snippet}`.slice(0, 180),
            },
          },
        }
      : {}),
    pinRules: [],
  };

  const validation = validateDatasheetDraft({
    rawProfile: draft,
    snapshot: params.snapshot,
    strictQuotes: false,
  });

  return {
    draft,
    validation,
    quoteChecks: [],
    pdfMeta: {
      sha256: extracted.sha256,
      totalPages: extracted.totalPages,
      selectedPages: extracted.selectedPages,
      isScannedPdf: extracted.isScannedPdf,
      fileName: params.pdfFileName,
    },
    repairedOnce: false,
  };
}

/**
 * Resolve uncovered IC gaps strictly via official `lceda-pro` CLI device library (`LIB_Device`),
 * deterministically extracting verified operating voltage ranges (and downloading/parsing PDFs when available)
 * with ZERO external LLM APIs or API keys.
 */
export async function autoResolveGapsViaLcedaCli(params: {
  snapshot: ProjectSnapshot;
  gaps: Array<{ designator: string; partNumber: string; lcscId?: string }>;
}): Promise<AutoResolveCliResult> {
  const resolved: AutoResolveCliResult['resolved'] = [];
  const unresolved: AutoResolveCliResult['unresolved'] = [];
  if (params.gaps.length === 0) return { resolved, unresolved };

  const uniqueGaps = params.gaps.slice(0, 15);
  const cliHits = await lookupDevicesViaLcedaCli(
    uniqueGaps.map((g) => ({ lcscId: g.lcscId, partNumber: g.partNumber, designator: g.designator })),
  );

  const seenProfileIds = new Set<string>();
  for (let i = 0; i < uniqueGaps.length; i++) {
    const gap = uniqueGaps[i];
    const comp = params.snapshot.components.find(
      (c) => c.designator.toUpperCase() === gap.designator.toUpperCase(),
    );
    const hits = cliHits.filter((h) => h.queryIndex === i);
    const best = hits.find((h) => h.supplyVoltageText && h.datasheetUrl) ?? hits.find((h) => h.datasheetUrl) ?? hits[0];

    const voltageTextPool = [
      ...hits.map((h) => h.supplyVoltageText ?? ''),
      comp?.supplyVoltage ?? '',
      ...hits.map((h) => h.description ?? ''),
      comp?.description ?? '',
    ]
      .filter(Boolean)
      .join(' | ');

    let parsedRange = parseVoltageRangeFromDeviceText(voltageTextPool);
    let pdfBuffer: Buffer | undefined;
    let pdfSourceSnippet = '';
    const candidatePdfUrl = best?.datasheetUrl || comp?.datasheetUrl;

    if (candidatePdfUrl) {
      try {
        pdfBuffer = await downloadPdfBuffer(candidatePdfUrl);
        if (!parsedRange) {
          const extracted = await extractSmartPdfContext(pdfBuffer);
          if (!extracted.isScannedPdf) {
            const pdfRange = parseVoltageRangeFromPdfText(extracted.excerptText);
            if (pdfRange) {
              parsedRange = { min: pdfRange.min, max: pdfRange.max };
              pdfSourceSnippet = pdfRange.snippet;
            }
          }
        }
      } catch {
        // Non-fatal if PDF host is unreachable
      }
    }

    if (!parsedRange) {
      unresolved.push({
        designator: gap.designator,
        partNumber: gap.partNumber || best?.partNumber || '未知型号',
        reason: pdfBuffer
          ? '已找到原厂 PDF 并缓存，但未能自动提取工作电压范围，请在「芯片手册库」点「看 PDF」或配置模型后提取。'
          : best
            ? '已在 lceda-pro 官方库找到器件，但器件属性未标明工作电压范围，请上传原厂 PDF 补全。'
            : 'lceda-pro 官方库未命中该型号（可能处于离线模式或自定义符号），请上传原厂 PDF。',
      });
      continue;
    }

    const part = (gap.partNumber || best?.partNumber || gap.designator).trim();
    const slug = sanitizeFileSlug(part).toUpperCase();
    const profileId = `CLI-${slug}`;
    if (seenProfileIds.has(profileId)) continue;
    seenProfileIds.add(profileId);

    const rawProfile: Record<string, unknown> = {
      profileId,
      partNumberRegex: deriveFamilyPartRegex(part),
      ...(best?.lcscId || gap.lcscId ? { lcscIds: [best?.lcscId || gap.lcscId] } : {}),
      voltageConstraints: {
        operatingRange: {
          min: parsedRange.min,
          max: parsedRange.max,
          source: pdfSourceSnippet
            ? `Original PDF (${best?.lcscId || part}): ${pdfSourceSnippet}`.slice(0, 180)
            : `EasyEDA Pro CLI LIB_Device (${best?.lcscId || part}): ${best?.supplyVoltageText || best?.description || comp?.supplyVoltage || ''}`.slice(0, 180),
        },
      },
      summary: `${part}（通过 lceda-pro CLI ${pdfSourceSnippet ? '+ 原厂 PDF ' : ''}自动提取：工作电压 ${parsedRange.min}V~${parsedRange.max}V）`,
    };

    try {
      saveUserDatasheetProfile({
        rawProfile,
        snapshot: params.snapshot,
        pdfBuffer,
        documentName: pdfBuffer ? `${part}.pdf` : undefined,
        sourceType: 'lcsc',
        lcscId: best?.lcscId || gap.lcscId,
        saveToGlobal: true,
      });
      resolved.push({
        designator: gap.designator,
        partNumber: part,
        profileId,
        voltageRange: `${parsedRange.min}V~${parsedRange.max}V`,
      });
    } catch (err) {
      unresolved.push({
        designator: gap.designator,
        partNumber: part,
        reason: err instanceof Error ? err.message : '保存规则失败',
      });
    }
  }

  return { resolved, unresolved };
}

export async function downloadPdfBuffer(
  rawUrl: string,
  opts?: { referer?: string; depth?: number },
): Promise<Buffer> {
  const depth = opts?.depth ?? 0;
  const resp = await downloadPublicResource(rawUrl, { maxBytes: MAX_PDF_BYTES, timeoutMs: 18_000 });
  const buf = resp.body;
  if (buf.length >= 16 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return buf;
  }

  // If the URL points to an HTML datasheet viewer (e.g. LCSC item.szlcsc.com/datasheet/...html),
  // automatically extract the embedded .pdf link and download it.
  const contentType = resp.contentType.toLowerCase();
  const headText = buf.subarray(0, 512).toString('utf-8').trimStart();
  const isHtml =
    contentType.includes('text/html') ||
    headText.startsWith('<!') ||
    headText.toLowerCase().startsWith('<html');
  if (isHtml && depth < 1) {
    const html = buf.toString('utf-8');
    const embeddedPdf = extractPdfUrlFromHtml(html, resp.url);
    if (embeddedPdf) {
      return downloadPdfBuffer(embeddedPdf, { referer: resp.url, depth: depth + 1 });
    }
  }

  throw new Error('目标链接返回的不是有效 PDF 文件（可能是 HTML 页面或防盗链拦截），建议手动下载后拖入本地 PDF。');
}

const HARDWARE_PAGE_KEYWORDS: Array<{ re: RegExp; weight: number }> = [
  { re: /absolute\s+maximum\s+rating|极限参数|最大额定值/i, weight: 45 },
  { re: /recommended\s+operating\s+condition|推荐工作条件|工作电压/i, weight: 42 },
  { re: /pin\s+(description|configuration|function|assignment|definition)|引脚定义|引脚说明|管脚功能/i, weight: 40 },
  { re: /electrical\s+characteristic|电气特性/i, weight: 28 },
  { re: /exposed\s+pad|thermal\s+pad|powerpad|散热焊盘/i, weight: 25 },
  { re: /typical\s+application|application\s+(circuit|information)|典型应用|应用电路/i, weight: 22 },
  { re: /decoupling|bypass\s+capacitor|input\s+capacitor|output\s+capacitor|退耦|去耦|电容/i, weight: 18 },
  { re: /dropout|thermal\s+resistance|rθja|r_?theta|热阻|压差/i, weight: 16 },
  { re: /do\s+not\s+leave\s+floating|must\s+not\s+float|pull-?up|pull-?down|悬空|上拉|下拉/i, weight: 24 },
];

async function openBoundedPdf(bytes: Buffer) {
  if (bytes.length > MAX_PDF_BYTES) throw new HttpInputError(413, 'PDF 超过 25 MiB 上限。', 'pdf_too_large');
  const invalid = new HttpInputError(422, 'PDF 结构损坏或不完整，请重新选择文件。', 'invalid_pdf');
  const trailer = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.subarray(-4096).toString('latin1'));
  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-' || !trailer || Number(trailer[1]) >= bytes.length)
    throw invalid;
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(bytes), { stopAtErrors: true }).catch(() => { throw invalid; });
  if (doc.numPages < 1 || doc.numPages > 2000) {
    await doc.loadingTask.destroy();
    throw new HttpInputError(422, 'PDF 页数无效或超过 2000 页。', 'invalid_pdf');
  }
  return doc;
}

export async function validatePdfStructure(bytes: Buffer) {
  const doc = await openBoundedPdf(bytes);
  try {
    await doc.getPage(1);
    if (doc.numPages > 1) await doc.getPage(doc.numPages);
  } catch {
    throw new HttpInputError(422, 'PDF 页面损坏。', 'invalid_pdf');
  } finally { await doc.loadingTask.destroy(); }
}

export async function extractSmartPdfContext(
  pdfBuffer: Buffer,
  boardPinNames: string[] = [],
): Promise<SmartPdfExtractionResult> {
  const sha256 = createHash('sha256').update(pdfBuffer).digest('hex');
  const { extractText } = await import('unpdf');
  const doc = await openBoundedPdf(pdfBuffer);
  const { totalPages, text: pages } = await extractText(doc, { mergePages: false })
    .catch(() => { throw new HttpInputError(422, 'PDF 页面解析失败。', 'invalid_pdf'); })
    .finally(() => doc.loadingTask.destroy());

  const normalizedPinTokens = Array.from(
    new Set(
      boardPinNames
        .map((p) => p.replace(/\(#.*\)$/, '').trim())
        .filter((p) => p.length >= 2 && !/^(gnd|vcc|vdd|nc|io\d+)$/i.test(p)),
    ),
  ).slice(0, 24);

  const totalChars = pages.reduce((acc, p) => acc + p.trim().length, 0);
  const isScannedPdf = totalChars < 120;

  const scored = pages.map((pageText, idx) => {
    let score = idx === 0 ? 50 : idx <= 2 ? 15 : 0;
    for (const kw of HARDWARE_PAGE_KEYWORDS) {
      if (kw.re.test(pageText)) score += kw.weight;
    }
    let pinHits = 0;
    for (const pin of normalizedPinTokens) {
      if (pageText.toUpperCase().includes(pin.toUpperCase())) {
        pinHits += 1;
      }
    }
    score += Math.min(pinHits * 6, 30);
    if (/package\s+outline|tape\s+and\s+reel|mechanical\s+data/i.test(pageText) && score < 40) {
      score -= 15;
    }
    return { pageNum: idx + 1, text: pageText.trim(), score };
  });

  const selectedIndices = new Set<number>();
  let usedChars = 0;
  for (const item of [...scored].sort((a, b) => b.score - a.score)) {
    if (!item.text) continue;
    const chunkLen = Math.min(item.text.length, 4500);
    if (usedChars + chunkLen > MAX_EXCERPT_CHARS && selectedIndices.size >= 4) {
      continue;
    }
    selectedIndices.add(item.pageNum);
    usedChars += chunkLen;
    if (selectedIndices.size >= 18 || usedChars >= MAX_EXCERPT_CHARS) break;
  }

  const selectedPages = Array.from(selectedIndices).sort((a, b) => a - b);
  const excerptParts = selectedPages.map((pNum) => {
    const raw = pages[pNum - 1]?.trim() ?? '';
    const clipped = raw.length > 4500 ? `${raw.slice(0, 4500)}\n...[本页过长已截断]` : raw;
    return `=== [PDF Page ${pNum} / ${totalPages}] ===\n${clipped}`;
  });

  return {
    sha256,
    totalPages,
    selectedPages,
    isScannedPdf,
    pages,
    fullTextLower: pages.join('\n').replace(/\s+/g, ' ').toLowerCase(),
    excerptText: excerptParts.join('\n\n'),
  };
}

export function verifyQuotesAgainstPdf(
  rawProfile: Record<string, unknown>,
  pdf: Pick<SmartPdfExtractionResult, 'sha256' | 'pages'>,
): QuoteVerificationItem[] {
  const results: QuoteVerificationItem[] = [];
  const rawPinRules = Array.isArray(rawProfile.pinRules) ? rawProfile.pinRules : [];

  for (const item of rawPinRules) {
    if (!item || typeof item !== 'object') continue;
    const pr = item as Record<string, unknown>;
    const ruleCode = typeof pr.ruleCode === 'string' ? pr.ruleCode : 'UNKNOWN';
    const sectionRef = typeof pr.sectionRef === 'string' ? pr.sectionRef : '';
    const sourceQuote =
      typeof pr.sourceQuote === 'string'
        ? pr.sourceQuote.trim()
        : typeof pr.quote === 'string'
          ? pr.quote.trim()
          : '';

    const refs = [...sectionRef.matchAll(/(?:\b(?:page|p\.?)\s*[:#]?\s*(\d+)\b(?!\.\d)|第\s*(\d+)\s*页)/gi)]
      .map(match => Number(match[1] ?? match[2]));
    const page = pr.page === undefined ? refs[0] : typeof pr.page === 'number' ? pr.page : undefined;
    const pdfHash = pdf.sha256;
    const quoteHash = createHash('sha256').update(sourceQuote).digest('hex');
    // Substring matching must not drop a leading minus, a decimal digit or a unit suffix.
    const pageText = page === undefined ? '' : pdf.pages[page - 1] ?? '';
    const exactBoundary = sourceQuote.length >= 6 && pageText.includes(sourceQuote) &&
      pageText.split(sourceQuote).some((before, i, segments) => i + 1 < segments.length &&
        !(/^\d/.test(sourceQuote) && /(?:[+\-−]\s*|[\d.])$/.test(before)) &&
        !(/[\dA-Za-z]$/.test(sourceQuote) && /^(?:[\dA-Za-z]|[.]\d)/.test(segments[i + 1])));
    const ambiguousPage = /\b(?:page|p\.?)\s*[:#]?\s*\d+\s*(?:[-–,]\s*\d|\.\d)/i.test(sectionRef);
    const verified = !ambiguousPage && exactBoundary && rawProfile.documentSha256 === pdfHash &&
      (pr.documentSha256 === undefined || pr.documentSha256 === pdfHash) &&
      refs.every(ref => ref === page) &&
      verifyPdfCitation({ documentSha256: pdfHash, pages: pdf.pages },
        { documentSha256: pdfHash, page, sourceQuote }) === 'PASS';
    const candidatePages = page === undefined && sourceQuote.length >= 6
      ? pdf.pages.flatMap((text, i) => text.includes(sourceQuote) ? [i + 1] : []) : undefined;
    results.push({ ruleCode, sectionRef, sourceQuote, pdfHash, page, quoteHash, candidatePages, verified });
  }
  return results;
}

function parseJsonObjectFromLlm(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('模型未返回合法的 JSON 对象，请重试或更换更强模型。');
  }
  const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('模型返回的不是 JSON 对象。');
  }
  return parsed as Record<string, unknown>;
}

const COMPILER_SYSTEM_PROMPT = `你是 OhmWatch 原厂芯片数据手册规则编译器。
你必须严格只基于用户提供的【真实原厂 PDF 文本或文件】，提取结构化的 OhmWatch DatasheetConstraintProfile JSON，绝对禁止凭记忆编造任何电压阈值、引脚名称或电容值。

输出要求：只输出一个纯 JSON 对象（不要输出额外解释），严格遵守以下 Schema：
{
  "profileId": "芯片唯一标识（大写字母/数字/连字符，如 SY8089-CUSTOM）",
  "partNumberRegex": "匹配该芯片型号的正则（不含首尾斜杠，安全简单无嵌套量词，如 ^SY8089[A-Z0-9-]*$）",
  "lcscIds": ["可选，如 C78989"],
  "epConnection": "可选，仅当手册明确规定散热焊盘连接方式时填写：GND | VIN | VOUT | FLOAT",
  "epSectionRef": "可选，如 Section 4 Pin Functions",
  "summary": "一句话概述该芯片与关键电气约束（中文）",
  "documentSource": "手册来源/厂商名称",
  "documentRevision": "手册版本号或发布日期（PDF 中未写则填 unknown）",
  "voltageConstraints": {
    "operatingRange": { "min": 2.7, "max": 5.5, "source": "Section 6.3 Recommended Operating Conditions" },
    "absoluteMaximum": { "max": 6.0, "min": -0.3, "source": "Section 6.1 Absolute Maximum Ratings" }
  },
  "pinRules": [
    {
      "pinNameRegex": "必须精准匹配板上真实引脚名的正则（如 ^(EN|CE)$）",
      "mustNotFloat": true,
      "mustNotConnectToNetRegex": "可选，禁止连接的网络正则（如 ^(GND|PGND)$）",
      "wrongNetRuleCode": "可选，如 DS-SY8089-EN-GND",
      "wrongNetTitle": "可选",
      "forbidExternalIcSupply": false,
      "requireLowEsrCeramicCap": false,
      "severity": "critical | high | medium | low",
      "ruleCode": "DS-<CHIP>-<RULE>（大写字母/数字/连字符）",
      "sectionRef": "必填！原厂 PDF 章节号与页码，如 Page 4 / Section 6.2",
      "sourceQuote": "必填！直接摘自原厂 PDF 的英文或中文原句（逐字摘录，勿改写）",
      "title": "告警标题（中文）",
      "requirement": "手册硬约束说明（中文）",
      "suggestion": "整改建议（中文）"
    }
  ]
}

铁律：
1. pinNameRegex 必须优先对齐下面提供的【板上真实引脚列表】，严禁编造板上不存在的引脚名！
2. 仅提取手册明确写出的高价值安全约束（供电范围、不可悬空关键使能/复位/配置脚、散热焊盘 EP 接地、内部 LDO 禁外供、低 ESR 电容要求等）；不确定宁可不写，绝不瞎猜！
3. operatingRange 必须严格落在 absoluteMaximum 范围内。
4. 每条 pinRule 必须带有真实存在的 sectionRef 与逐字摘录的 sourceQuote。`;

export async function compileDatasheetWithAi(params: {
  model: LanguageModel;
  protocol: 'openai-compatible' | 'gemini' | 'anthropic';
  pdfBuffer: Buffer;
  pdfFileName: string;
  designator?: string;
  partNumber: string;
  lcscId?: string;
  snapshot?: ProjectSnapshot;
  targetComponent?: ProjectComponent;
}): Promise<{
  draft: Record<string, unknown>;
  validation: DatasheetDraftValidationResult;
  quoteChecks: QuoteVerificationItem[];
  pdfMeta: {
    sha256: string;
    totalPages: number;
    selectedPages: number[];
    isScannedPdf: boolean;
    fileName: string;
  };
  repairedOnce: boolean;
}> {
  const boardPinNames = params.targetComponent
    ? params.targetComponent.pins.map((p) => `${p.name || p.number}(#${p.number})`)
    : [];

  const extracted = await extractSmartPdfContext(params.pdfBuffer, boardPinNames);

  const supportsNativePdf = params.protocol === 'gemini' || params.protocol === 'anthropic';
  if (extracted.isScannedPdf && !supportsNativePdf) {
    throw new Error(
      '该 PDF 为纯扫描图片，无法提取可选文字；当前模型不支持原生 PDF 视觉读取，请在右上角「模型设置」切换为 Google Gemini 或 Anthropic Claude 后重试，或上传文字版原厂 PDF。',
    );
  }

  const boardContext = params.targetComponent
    ? [
        `目标器件位号: ${params.targetComponent.designator}`,
        `原理图型号 (partNumber): ${params.targetComponent.partNumber}`,
        params.targetComponent.lcscId ? `立创编号 (LCSC): ${params.targetComponent.lcscId}` : '',
        params.targetComponent.footprint ? `封装: ${params.targetComponent.footprint}` : '',
        `本板真实引脚名与当前连网 (${params.targetComponent.pins.length} pins):`,
        params.targetComponent.pins
          .map((p) => `  - #${p.number} "${p.name}" -> ${p.net || 'OPEN'}`)
          .join('\n'),
      ]
        .filter(Boolean)
        .join('\n')
    : `目标芯片型号: ${params.partNumber}${params.lcscId ? ` (LCSC: ${params.lcscId})` : ''}`;

  const baseUserText = [
    `请为芯片 "${params.partNumber}" 编译 OhmWatch DatasheetConstraintProfile JSON。`,
    boardContext,
    !extracted.isScannedPdf
      ? `\n以下是从原厂 PDF（共 ${extracted.totalPages} 页，已智能筛选关键页 ${extracted.selectedPages.join(', ')}）提取的真实文本：\n\n${extracted.excerptText}`
      : `\n请直接阅读附带的扫描版原厂 PDF 文件（共 ${extracted.totalPages} 页），提取结构化约束。`,
  ].join('\n\n');

  const { generateText } = await import('ai');
  const callModel = async (promptText: string) => {
    if (extracted.isScannedPdf && supportsNativePdf) {
      return generateText({
        model: params.model,
        system: COMPILER_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: promptText },
              {
                type: 'file',
                data: params.pdfBuffer,
                mediaType: 'application/pdf',
              },
            ],
          },
        ],
      });
    }
    return generateText({
      model: params.model,
      system: COMPILER_SYSTEM_PROMPT,
      prompt: promptText,
    });
  };

  const firstRun = await callModel(baseUserText);
  let draft = parseJsonObjectFromLlm(firstRun.text);
  draft.documentSha256 = extracted.sha256;
  if (params.lcscId && /^C\d+$/i.test(params.lcscId.trim())) {
    const code = params.lcscId.trim().toUpperCase();
    const cur = Array.isArray(draft.lcscIds) ? draft.lcscIds : [];
    if (!cur.includes(code)) draft.lcscIds = [...cur, code];
  }

  let validation = validateDatasheetDraft({
    rawProfile: draft,
    snapshot: params.snapshot,
    strictQuotes: true,
  });

  let repairedOnce = false;
  if (!validation.ok || validation.unmatchedPinRules.length > 0) {
    repairedOnce = true;
    const repairPrompt = [
      baseUserText,
      `\n你上一轮输出的 JSON 未完全通过 OhmWatch 干跑校验：\n${JSON.stringify(draft, null, 2)}`,
      `校验错误 (errors): ${JSON.stringify(validation.errors)}`,
      `校验警告 (warnings): ${JSON.stringify(validation.warnings)}`,
      `请严格修正上述错误（尤其是修复未命中真实引脚的 pinNameRegex、补齐 sectionRef/sourceQuote、确保安全正则），只输出修正后的纯 JSON 对象。`,
    ].join('\n\n');

    try {
      const repairRun = await callModel(repairPrompt);
      const repairedDraft = parseJsonObjectFromLlm(repairRun.text);
      repairedDraft.documentSha256 = extracted.sha256;
      if (params.lcscId && /^C\d+$/i.test(params.lcscId.trim())) {
        const code = params.lcscId.trim().toUpperCase();
        const cur = Array.isArray(repairedDraft.lcscIds) ? repairedDraft.lcscIds : [];
        if (!cur.includes(code)) repairedDraft.lcscIds = [...cur, code];
      }
      const reValidation = validateDatasheetDraft({
        rawProfile: repairedDraft,
        snapshot: params.snapshot,
        strictQuotes: true,
      });
      if (reValidation.errors.length <= validation.errors.length) {
        draft = repairedDraft;
        validation = reValidation;
      }
    } catch {
      // Keep original draft if repair pass fails
    }
  }

  const quoteChecks = verifyQuotesAgainstPdf(draft, extracted);

  return {
    draft,
    validation,
    quoteChecks,
    pdfMeta: {
      sha256: extracted.sha256,
      totalPages: extracted.totalPages,
      selectedPages: extracted.selectedPages,
      isScannedPdf: extracted.isScannedPdf,
      fileName: params.pdfFileName,
    },
    repairedOnce,
  };
}
