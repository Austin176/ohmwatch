// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalizeManufacturer, packageTokensIn, partVariantsIn } from './deviceIdentity.ts';
import type { FetchedDocumentArtifact, KnowledgeSourceId } from './sourceAdapters.ts';

export const DATASHEET_EXTRACTOR_VERSION = 'phase3-open-extractor-v2';
export type FactParameterType = 'min' | 'typ' | 'max' | 'recommended' | 'abs_max' | 'range' | 'nominal' | 'categorical';
export type DeviceFactKey =
  | 'operating_voltage_range' | 'absolute_maximum_voltage' | 'ldo_vout_nominal' | 'ldo_dropout_voltage'
  | 'ldo_max_output_current' | 'ldo_min_input_cap_uf' | 'ldo_min_output_cap_uf' | 'ldo_esr_range_ohm'
  | 'thermal_rtheta_ja' | 'mosfet_channel' | 'mosfet_vds_max' | 'mosfet_vgs_max' | 'mosfet_vgs_test'
  | 'mosfet_rds_on_max' | 'mosfet_id_cont_max' | 'digital_io_max_input_v' | 'digital_io_five_volt_tolerant'
  | 'digital_io_vih_min' | 'digital_io_vil_max' | 'exposed_pad_connection' | 'buck_fb_vref';

export interface ExtractedDeviceFact {
  page?: number;
  factKey: DeviceFactKey; value: number | string | boolean | { min: number; max: number }; unit?: string;
  parameterType: FactParameterType; sectionRef: string; sourceQuote: string; conditions?: string;
  footnoteRefs?: string[]; footnoteTexts?: string[]; applicableVariants?: string[];
  applicablePackages?: string[]; pinNames?: string[]; negativeOrException?: boolean;
  adjacentQualifiers?: string[]; tableColumns?: string[];
  documentSha256: string; source: KnowledgeSourceId; sourceUrl?: string;
}

export interface DocumentApplicabilityInfo {
  documentSha256: string; documentRevision?: string; detectedManufacturer?: string;
  matchedPartTokens: string[]; isApplicableToTarget: boolean; applicabilityReason: string;
  totalChars: number; isScannedOrEmpty: boolean;
  partVariants?: string[]; packageTokens?: string[]; textIssue?: string;
}

export interface DatasheetExtractionResult {
  extractorVersion: string; documentSha256: string; applicability: DocumentApplicabilityInfo;
  mimeType?: FetchedDocumentArtifact['mimeType'];
  facts: ExtractedDeviceFact[]; unparsedReasons: Record<string, string>;
  errataHighlights: string[]; rawText: string; fromDedupeCache: boolean;
}

const parsedDocCache = new Map<string, string>();
const MFR_HEAD_RE = /\b(Texas Instruments|STMicroelectronics|NXP|Microchip|Analog Devices|ON Semiconductor|onsemi|Infineon|Diodes Incorporated|Monolithic Power Systems|Nanjing Micro One|Microne|Holtek|Shanghai Belling|WCH|Espressif|Silergy|Alpha & Omega|Nexperia|Toshiba|ROHM|Richtek|Torex|SG Micro|3PEAK|AMS|Advanced Monolithic Systems|HGSEMI|UMW)\b/i;
const UNIT_MULT: Record<'V' | 'A' | 'Ohm' | 'uF', Array<[RegExp, number]>> = {
  V: [[/^mv$/i, 1e-3], [/^v$/i, 1]], A: [[/^ma$/i, 1e-3], [/^[uµ]a$/i, 1e-6], [/^a$/i, 1]],
  Ohm: [[/^m(?:ohm|Ω)$/i, 1e-3], [/^(?:ohm|Ω)$/i, 1], [/^k(?:ohm|Ω)$/i, 1e3]],
  uF: [[/^pf$/i, 1e-6], [/^nf$/i, 1e-3], [/^[uµμ]f$/i, 1]],
};
const unitMult = (u: string, base: keyof typeof UNIT_MULT): number | null => /^[MUNP]/.test(u) ? null : UNIT_MULT[base].find(([re]) => re.test(u.trim()))?.[1] ?? null;

function layoutText(pdfBuffer: Buffer): { text: string; issue?: string } {
  const proc = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', '-', '-'], {
    input: pdfBuffer, encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 20_000,
  });
  if (proc.status === 0) return { text: proc.stdout };
  const issue = (proc.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? '本机没有可用的 PDF 文本解析器'
    : /password|encrypted/i.test(proc.stderr ?? '') ? 'PDF 已加密，无法读取文本层'
    : 'PDF 解析失败，请检查文件是否完整或受保护';
  return { text: '', issue };
}

async function unpdfPages(pdfBuffer: Buffer): Promise<string[]> {
  for (const rel of ['node_modules/unpdf/dist/index.mjs', 'ui/node_modules/unpdf/dist/index.mjs']) {
    const modPath = resolve(process.cwd(), rel);
    if (!existsSync(modPath)) continue;
    try {
      const mod = (await import(pathToFileURL(modPath).href)) as { extractText?: (d: Uint8Array, o?: { mergePages?: boolean }) => Promise<{ text: string | string[] }> };
      const res = await mod.extractText?.(new Uint8Array(pdfBuffer), { mergePages: false });
      if (Array.isArray(res?.text)) return res.text;
    } catch { /* try next */ }
  }
  return [];
}

export interface PdfCitation {
  readonly documentSha256: string;
  readonly page: number;
  readonly sourceQuote: string;
}

export interface PdfPageEvidence {
  readonly documentSha256: string;
  readonly pages: readonly string[];
  readonly textIssue?: string;
}

export interface PdfPageIndex extends PdfPageEvidence {
  readonly search: (query: string) => PdfCitation[];
}

const terms = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Keep blank pages so one-based citations always refer to physical PDF pages. */
export async function buildPdfPageIndex(buffer: Buffer): Promise<PdfPageIndex> {
  const bytes = Buffer.from(buffer);
  const documentSha256 = createHash('sha256').update(bytes).digest('hex');
  let pages = await unpdfPages(bytes);
  let textIssue: string | undefined;
  if (!pages.some(page => page.trim())) {
    const layout = layoutText(bytes);
    if (!pages.length || layout.text.trim()) {
      pages = layout.text.replace(/\f$/, '').split('\f');
      textIssue = layout.issue;
    }
  }
  const postings = new Map<string, PdfCitation[]>();
  pages.forEach((text, i) => {
    for (const paragraph of text.split(/\r?\n+|(?<=[.!?。！？])\s+/)) {
      const sourceQuote = paragraph.trim();
      if (!sourceQuote) continue;
      const hit = Object.freeze({ documentSha256, page: i + 1, sourceQuote });
      for (const word of terms(sourceQuote)) {
        const list = postings.get(word) ?? [];
        list.push(hit);
        postings.set(word, list);
      }
    }
  });
  return Object.freeze({
    documentSha256, pages: Object.freeze(pages), ...(textIssue ? { textIssue } : {}),
    search(query: string) {
      const words = [...terms(query)];
      return (postings.get(words[0]) ?? []).filter(hit => {
        const tokens = terms(hit.sourceQuote);
        return words.every(word => tokens.has(word));
      });
    },
  });
}

/** Preserve layout for legacy table extraction and validate before cache lookup. */
export async function extractTextFromPdfBuffer(pdfBuffer: Buffer, sha256: string): Promise<string> {
  if (createHash('sha256').update(pdfBuffer).digest('hex') !== sha256.toLowerCase()) return '';
  const cached = parsedDocCache.get(sha256);
  if (cached !== undefined) return cached;
  const layout = layoutText(pdfBuffer).text;
  const text = layout.trim() ? layout : (await unpdfPages(pdfBuffer)).join('\f');
  if (text.trim()) parsedDocCache.set(sha256, text);
  return text;
}

export function stripHtmlToText(html: string): string {
  return html.replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, ' ').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, '\n').replace(/<\/(?:td|th)>/gi, ' | ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function documentTextIssue(text: string, index?: PdfPageEvidence): string | undefined {
  if (index?.textIssue) return index.textIssue;
  if (!text.trim()) return 'PDF 文本为空，可能是无文本层的扫描件';
  const pages = index?.pages ?? text.replace(/\f$/, '').split('\f');
  // A blank separator is harmless if subsequent pages contain real text.
  const bodyText = (page: string) => page.replace(/^\s*(?:page\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?\s*$/gim, '').trim();
  if (pages.length > 1 && pages[0].trim() && pages.slice(1).every(p => bodyText(p).length < 6)) {
    return '仅封面有可用文本，内页为空或只有页码，疑似混合扫描件';
  }
  if (text.trim().length < 80 && !(index && /\d\s*(?:m?V|m?A)\b|exposed pad|thermal pad/i.test(text))) {
    return 'PDF 可提取文本过少，无法可靠核对手册';
  }
  return undefined;
}

export function checkDocumentApplicability(params: {
  text: string; documentSha256: string; targetMpn?: string; basePartNumber?: string; targetManufacturer?: string; pdfIndex?: PdfPageEvidence;
}): DocumentApplicabilityInfo {
  const text = params.text ?? '', textIssue = documentTextIssue(text, params.pdfIndex), isScannedOrEmpty = Boolean(textIssue);
  const fullMpn = params.targetMpn?.trim().toUpperCase();
  const partVariants = partVariantsIn(text, fullMpn ?? '');
  const matchedPartTokens = partVariants.filter(token => token === fullMpn);
  const header = text.slice(0, 5000);
  const declared = params.targetManufacturer?.trim();
  const literal = declared?.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const detectedManufacturer = header.match(MFR_HEAD_RE)?.[1]
    ?? (literal && new RegExp(`(?<![a-z0-9])${literal}(?![a-z0-9])`, 'i').test(header) ? declared : undefined);
  const manufacturerMismatch = declared && canonicalizeManufacturer(declared) !== canonicalizeManufacturer(detectedManufacturer);
  const documentRevision = text.slice(0, 6000).match(/\b(?:Rev(?:ision)?\.?\s*([A-Z0-9]+(?:\.[A-Z0-9]+)?)|Version\s*([0-9]+(?:\.[0-9]+)?)|DS\d{4,6}\s*-\s*Rev\s*\d+)\b/i)?.[0]?.trim();
  const isApplicableToTarget = !isScannedOrEmpty && !manufacturerMismatch && (matchedPartTokens.length > 0 || !fullMpn);
  const applicabilityReason = isScannedOrEmpty ? 'DOCUMENT_EMPTY_OR_SCANNED_PDF'
    : manufacturerMismatch ? (detectedManufacturer ? 'MANUFACTURER_MISMATCH' : 'MANUFACTURER_UNCONFIRMED')
    : matchedPartTokens.length ? `MATCHED_TOKENS(${matchedPartTokens.join(', ')})`
    : fullMpn ? `TARGET_MPN_NOT_FOUND_IN_DOCUMENT(${fullMpn})` : 'NO_TARGET_MPN_SPECIFIED';
  return {
    documentSha256: params.documentSha256, ...(documentRevision ? { documentRevision } : {}),
    ...(detectedManufacturer ? { detectedManufacturer } : {}), matchedPartTokens, isApplicableToTarget,
    applicabilityReason, totalChars: text.length, isScannedOrEmpty, textIssue, partVariants, packageTokens: packageTokensIn(text),
  };
}

export function negatedOrExcepted(text: string): boolean {
  return /\b(?:not|no|never|cannot|neither|nor|without|except(?:ing|ion|ions)?|exclud(?:e[ds]?|ing)|unless|other than|prohibited|forbidden|avoid|non[- ]?tolerant)\b|n['’]t\b|禁止|严禁|不得|切勿|不可|不(?:能|允许|支持|耐|适用|可接)|除外|例外|除了|但不/i.test(text);
}

const SIGNAL_NAME = /\b(?:GPIO_?\d+|P[A-Z]?\d+(?:\.\d+)?|IO_?\d+|IN\d+|SDA\d*|SCL\d*|RXD?\d*|TXD?\d*|MISO|MOSI|SCK|D\d+)\b/gi;

/** Only explicit signal names can be mapped to the profile's pinNameRegex. */
export function digitalPinNames(line: string): string[] {
  return [...new Set(line.match(SIGNAL_NAME)?.map(pin => pin.toUpperCase()))];
}

/** Reject adjacent columns, endpoints of ranges and names outside the subject of the claim. */
export function namesTolerantPins(line: string): boolean {
  const sentence = line.replace(SIGNAL_NAME, '#');
  return /^[^#]*#(?:\s*(?:,(?:\s*and)?|and|&|\/)\s*#)*(?:\s+(?:pins?|inputs?))?(?:\s+(?:is|are))?\s+5\s*V[- ]?tolerant\b(?:\s*(?:\(\d+\)|\[\d+\]|\*+|[.]))*$/i.test(sentence);
}

type SectionKind = 'general' | 'abs_max' | 'rec_op' | 'elec_char' | 'other';
const SECTION_RULES: Array<[RegExp, SectionKind]> = [
  [/^(?:\d+(?:\.\d+)*\s+)?absolute\s+maximum\s+ratings?|极限参数|绝对最大额定|最大额定值/i, 'abs_max'],
  [/^(?:\d+(?:\.\d+)*\s+)?recommended\s+operating\s+conditions?|推荐工作条件/i, 'rec_op'],
  [/^(?:\d+(?:\.\d+)*\s+)?electrical\s+characteristics|电[气性]?特性|电[气性]参数|主要参数|工作特性/i, 'elec_char'],
  [/^(?:\d+(?:\.\d+)*\s+)?(?:thermal\s+information|pin\s+configuration|application\s+information|capacitor\s+selection)/i, 'other'],
];

/** Targeted on-demand extraction of structured electrical facts from datasheet text. */
export function extractStructuredFactsFromText(params: {
  text: string; documentSha256: string; source: KnowledgeSourceId; sourceUrl?: string;
  pdfIndex?: PdfPageEvidence; mimeType?: FetchedDocumentArtifact['mimeType'];
  targetMpn?: string; basePartNumber?: string; targetManufacturer?: string;
  requestedFactKeys?: DeviceFactKey[]; includeErrataHighlights?: boolean;
}): DatasheetExtractionResult {
  const pages = params.pdfIndex?.pages ?? (params.text ?? '').replace(/\f$/, '').split('\f');
  const rawText = params.pdfIndex ? pages.join('\f') : params.text ?? '';
  const applicability = checkDocumentApplicability({ ...params, text: rawText });
  const requested = params.requestedFactKeys ? new Set<DeviceFactKey>(params.requestedFactKeys) : null;
  const facts: ExtractedDeviceFact[] = [], unparsedReasons: Record<string, string> = {}, errataHighlights: string[] = [];
  const result: DatasheetExtractionResult = {
    extractorVersion: DATASHEET_EXTRACTOR_VERSION, documentSha256: params.documentSha256, applicability,
    mimeType: params.mimeType ?? 'application/pdf', facts, unparsedReasons, errataHighlights, rawText, fromDedupeCache: false,
  };

  if (applicability.isScannedOrEmpty) {
    unparsedReasons.document = `DOCUMENT_EMPTY_OR_SCANNED_PDF：${applicability.textIssue}。请提供带文本层的原厂手册，或人工核对物理页、封装列和引文。保留 UNKNOWN。`;
    return result;
  }

  let page = 0, adjacentQualifiers: string[] = [];
  const footnoteMap = new Map<string, string>();
  let currentSection = 'Datasheet General', section: SectionKind = 'general', tableCols: Array<'min' | 'typ' | 'max'> | null = null;
  const pushFact = (factKey: DeviceFactKey, value: ExtractedDeviceFact['value'], parameterType: FactParameterType, line: string, unit?: string): void => {
    if (requested && !requested.has(factKey)) return;
    const fRefs = [...new Set(Array.from(line.matchAll(/(?:Note\s*(\d+)|\((\d+)\)|\[(\d+)\]|(\*{1,2}))/gi), m => m[1] || m[2] || m[3] || m[4]))];
    const fTexts = fRefs.map((r) => footnoteMap.get(r)).filter((t): t is string => Boolean(t));
    const conds = Array.from(new Set(Array.from(line.matchAll(/(?:TA|TJ|IOUT|ID|VGS|VIN|VOUT|VCC|VDD|fSW)\s*[=≤≥<>]\s*[-+]?\d+(?:\.\d+)?\s*(?:°?C|V|mV|A|mA|kHz|MHz)?/gi), (m) => m[0].trim()))).join(', ');
    const qualified = [line, ...fTexts, ...adjacentQualifiers].join(' ');
    const applicableVariants = partVariantsIn(qualified, params.targetMpn ?? '');
    const applicablePackages = packageTokensIn(qualified);
    const pinNames = factKey.startsWith('digital_io_') ? digitalPinNames(line) : [];
    facts.push({
      factKey, value, ...(unit ? { unit } : {}), parameterType, sectionRef: currentSection, sourceQuote: line,
      ...(params.pdfIndex || pages.length > 1 ? { page } : {}),
      ...(conds ? { conditions: conds } : {}), ...(fRefs.length ? { footnoteRefs: fRefs } : {}), ...(fTexts.length ? { footnoteTexts: fTexts } : {}),
      ...(applicableVariants.length ? { applicableVariants } : {}), ...(applicablePackages.length ? { applicablePackages } : {}),
      ...(pinNames.length ? { pinNames } : {}), negativeOrException: negatedOrExcepted(qualified),
      ...(adjacentQualifiers.length ? { adjacentQualifiers } : {}), ...(tableCols ? { tableColumns: tableCols } : {}),
      documentSha256: params.documentSha256, source: params.source, ...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
    });
  };
  const direction = (line: string): FactParameterType => {
    if (/\brecommend(?:ed|ation)?\b|建议/i.test(line)) return 'recommended';
    if (/\btyp(?:ical)?\b|典型/i.test(line)) return 'typ';
    if (/\bmin(?:imum)?\b|at\s+least|>=|≥|最小/i.test(line)) return 'min';
    return /\bmax(?:imum)?\b|<=|≤|最大/i.test(line) ? 'max' : 'nominal';
  };

  // Do not carry table headers, sections or numbered notes across physical pages.
  for (const pageText of pages) {
    page++;
    currentSection = 'Datasheet General';
    section = 'general';
    tableCols = null;
    footnoteMap.clear();
    const lines = pageText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (const raw of lines) {
      const m = raw.match(/^(?:Note\s*(\d+)|\(?(\d+)\)|\[(\d+)\]|(\*{1,2}))[\s:.\-–]+(.{1,500})$/i);
      if (m) {
        const k = m[1] || m[2] || m[3] || m[4];
        footnoteMap.set(k, footnoteMap.has(k) ? '' : m[5].trim());
      }
    }
    for (const [i, line] of lines.entries()) {
      // Keep qualifiers as separate excerpts, never invent a contiguous multi-line quote.
      const before = lines[i - 1] ?? '', after = lines[i + 1] ?? '';
      adjacentQualifiers = [];
      if (/(?:\b(?:not|never|avoid|unless|except|without|if|when|during)\b[^.!?]{0,80}|不得|禁止|切勿|严禁)$/i.test(before)) adjacentQualifiers.push(before);
      if (/^(?:(?:except|excluding|unless|only (?:if|when)|when|if|during|provided that)\b|但不|除外|仅当)/i.test(after)) adjacentQualifiers.push(after);
      extractLine(line);
    }
  }
  return result;

  function extractLine(line: string): void {
    const secHit = SECTION_RULES.find(([re]) => re.test(line));
    if (secHit) { currentSection = line.slice(0, 80); section = secHit[1]; tableCols = null; return; }

    if (/\bMIN\b/i.test(line) && /\bMAX\b/i.test(line) && line.length < 140) {
      const cols = ([['min', /\bMIN\b/i], ['typ', /\bTYP\b/i], ['max', /\bMAX\b/i]] as const)
        .map(([k, re]) => ({ k, idx: line.search(re) })).filter((x) => x.idx >= 0).sort((a, b) => a.idx - b.idx).map((x) => x.k);
      if (cols.length >= 2) tableCols = cols;
      return;
    }

    if (params.includeErrataHighlights && errataHighlights.length < 12 && line.length >= 24 && line.length <= 260 && /\b(errata|caution|warning|must\s+not|do\s+not|stability|oscillat|latch[- ]?up)\b/i.test(line)) {
      errataHighlights.push(`[${currentSection}] ${line}`);
    }

    const inAbs = section === 'abs_max';
    if (inAbs && /(?:supply\s+voltage|input\s+voltage|vin|vcc|vdd)\b/i.test(line) && !/output|vout|feedback|fb|esd/i.test(line)) {
      const m = line.match(/(-?\d+(?:\.\d+)?)\s*(?:to|~|～)\s*\+?(\d+(?:\.\d+)?)\s*V\b/i) ?? line.match(/(?:max(?:imum)?|≤|<=|\s)\s*\+?(\d+(?:\.\d+)?)\s*V\b/i);
      const absMax = m ? Number(m[2] ?? m[1]) : NaN;
      if (Number.isFinite(absMax) && absMax > 0 && absMax <= 200) pushFact('absolute_maximum_voltage', absMax, 'abs_max', line, 'V');
    }
    if (!inAbs && /(?:supply\s+voltage|operating\s+(?:input\s+)?voltage|input\s+voltage\s+range|input\s+supply|vin\b|vcc\b|vdd\b|工作电压|输入电压)/i.test(line) && !/dropout|output\s+voltage|vout|threshold|undervoltage|uvlo|hysteresis|ripple/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*V?\s*(?:to|~|～|-|–)\s*(\d+(?:\.\d+)?)\s*V\b/i) ??
        (tableCols?.includes('min') && tableCols.includes('max') ? line.match(/(\d+(?:\.\d+)?)\s+(?:—|-|--|N\/A|\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*V\b/i) : null);
      if (m) {
        const [minV, maxV] = [Number(m[1]), Number(m[2])];
        if (Number.isFinite(minV) && Number.isFinite(maxV) && minV > 0 && maxV > minV && maxV <= 100) pushFact('operating_voltage_range', { min: minV, max: maxV }, 'range', line, 'V');
      }
    }
    if (!inAbs && /(?:output\s+voltage|vout|输出电压)/i.test(line) && !/accuracy|noise|ripple|drift/i.test(line)) {
      const v = Number(line.match(/(?:vout|output\s+voltage)[^0-9]{0,24}(\d+(?:\.\d+)?)\s*V\b/i)?.[1]);
      if (Number.isFinite(v) && v >= 0.5 && v <= 48) pushFact('ldo_vout_nominal', v, 'nominal', line, 'V');
    }
    if (!inAbs && /(?:dropout\s+voltage|vdo|压差)/i.test(line)) {
      const maxM = line.match(/\bmax(?:imum)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(m?V)\b/i);
      const typM = line.match(/\btyp(?:ical)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(m?V)\b/i);
      const col3 = tableCols?.length === 3 ? line.match(/(?:—|-|--|\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*(m?V)\b/i) : null;
      const pick: [string, string, FactParameterType] | null = maxM ? [maxM[1], maxM[2], 'max'] : col3 ? [col3[2], col3[3], 'max'] : typM ? [typM[1], typM[2], 'typ'] : null;
      const mult = pick ? unitMult(pick[1], 'V') : null;
      if (pick && mult) pushFact('ldo_dropout_voltage', Number(pick[0]) * mult, pick[2], line, 'V');
    }
    if (!inAbs && /(?:output\s+current|maximum\s+output\s+current|iout\s*\(?max\)?|最大输出电流)/i.test(line) && !/quiescent|ground|shutdown|leakage/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?A)\b/), mult = m ? unitMult(m[2], 'A') : null, valA = m && mult ? Number(m[1]) * mult : NaN;
      if (Number.isFinite(valA) && valA > 0 && valA <= 100) pushFact('ldo_max_output_current', valA, direction(line), line, 'A');
    }
    for (const [re, key] of [[/(?:input\s+capacitor|cin\b|输入电容)/i, 'ldo_min_input_cap_uf'], [/(?:output\s+capacitor|cout\b|输出电容)/i, 'ldo_min_output_cap_uf']] as const) {
      if (!re.test(line)) continue;
      const m = line.match(/(\d+(?:\.\d+)?)\s*([uµμnp]F)\b/), mult = m ? unitMult(m[2], 'uF') : null;
      if (m && mult) pushFact(key, Number(m[1]) * mult, direction(line), line, 'uF');
    }
    if (/\bESR\b/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?(?:ohm|Ω))?\s*(?:to|~|～|-|–)\s*(\d+(?:\.\d+)?)\s*(m?(?:ohm|Ω))/i);
      const multHi = m ? unitMult(m[4], 'Ohm') : null, multLo = m ? (m[2] ? unitMult(m[2], 'Ohm') : multHi) : null;
      if (m && multLo && multHi) pushFact('ldo_esr_range_ohm', { min: Number(m[1]) * multLo, max: Number(m[3]) * multHi }, 'range', line, 'Ohm');
    }
    if (/(?:RθJA|R_?theta_?JA|θJA|junction-to-ambient\s+thermal\s+resistance)/i.test(line)) {
      const val = Number(line.match(/(\d+(?:\.\d+)?)\s*°?C\/W/i)?.[1]);
      if (Number.isFinite(val) && val > 1 && val < 1000) pushFact('thermal_rtheta_ja', val, 'nominal', line, 'C/W');
    }
    if (/\bN-?Channel\b/i.test(line)) pushFact('mosfet_channel', 'N', 'categorical', line);
    else if (/\bP-?Channel\b/i.test(line)) pushFact('mosfet_channel', 'P', 'categorical', line);
    if (/(?:drain-to-source\s+voltage|drain-source\s+voltage|V_?DS(?:S)?\b)/i.test(line)) {
      const v = Math.abs(Number(line.match(/[-+]?(\d+(?:\.\d+)?)\s*V\b/)?.[1]));
      if (Number.isFinite(v) && v >= 5 && v <= 1500) pushFact('mosfet_vds_max', v, inAbs ? 'abs_max' : direction(line), line, 'V');
    }
    if (/(?:gate-to-source\s+voltage|gate-source\s+voltage|V_?GS(?:S)?\b)/i.test(line) && !/threshold|VGS\(th\)|RDS/i.test(line)) {
      const v = Math.abs(Number(line.match(/(?:±|\+\/-)?\s*(\d+(?:\.\d+)?)\s*V\b/)?.[1]));
      if (Number.isFinite(v) && v >= 3 && v <= 50) pushFact('mosfet_vgs_max', v, inAbs ? 'abs_max' : direction(line), line, 'V');
    }
    if (/(?:RDS\(on\)|static\s+drain-source\s+on-resistance)/i.test(line)) {
      const vgsT = line.match(/VGS\s*=\s*[-+]?(\d+(?:\.\d+)?)\s*V/i);
      if (vgsT) pushFact('mosfet_vgs_test', Math.abs(Number(vgsT[1])), 'nominal', line, 'V');
      const rds = line.match(/(?:max(?:imum)?\s*[:=]?\s*)?(\d+(?:\.\d+)?)\s*(m?(?:ohm|Ω))\b/i), mult = rds ? unitMult(rds[2], 'Ohm') : null;
      if (rds && mult) pushFact('mosfet_rds_on_max', Number(rds[1]) * mult, direction(line), line, 'Ohm');
    }
    if (/(?:continuous\s+drain\s+current|I_?D\b)/i.test(line) && !/pulsed|leakage|gate/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?A)\b/), mult = m ? unitMult(m[2], 'A') : null, valA = m && mult ? Number(m[1]) * mult : NaN;
      if (valA > 0 && valA <= 500) pushFact('mosfet_id_cont_max', valA, inAbs ? 'abs_max' : direction(line), line, 'A');
    }
    if (/(?<![\w.])5\s*V[- ]?tolerant\b/i.test(line)) pushFact('digital_io_five_volt_tolerant', true, 'categorical', line);
    if ((section === 'rec_op' || section === 'elec_char' || inAbs) && /(?:input\s+voltage|VI\b|VIH\b)/i.test(line)) {
      const vih = line.match(/\bVIH\b[^0-9]{0,20}(\d+(?:\.\d+)?)\s*V\b/i);
      if (vih) pushFact('digital_io_vih_min', Number(vih[1]), direction(line), line, 'V');
    }
    if (/(?:exposed\s+(?:thermal\s+)?pad|thermal\s+pad|\bEP\b)/i.test(line)) {
      if (/\bconnect(?:ed)?\s+(?:(?:the\s+)?(?:(?:exposed\s+)?(?:thermal\s+)?pad|EP)\s+)?to\s+(?:GND|ground|VSS|AGND|PGND)\b/i.test(line)) pushFact('exposed_pad_connection', 'GND', 'categorical', line);
      else if (/\b(?:leave\s+)?(?:floating|unconnected|no\s+connect)\b/i.test(line)) pushFact('exposed_pad_connection', 'FLOAT', 'categorical', line);
    }
    if (/(?:feedback\s+(?:reference\s+)?voltage|VFB\b|VREF\b)/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?V)\b/), mult = m ? unitMult(m[2], 'V') : null, v = m && mult ? Number(m[1]) * mult : NaN;
      if (v >= 0.4 && v <= 2.5) pushFact('buck_fb_vref', v, 'nominal', line, 'V');
    }
  }
}
