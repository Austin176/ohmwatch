// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { KnowledgeSourceId } from './sourceAdapters.ts';

export const DATASHEET_EXTRACTOR_VERSION = 'phase3-open-extractor-v1';
export type FactParameterType = 'min' | 'typ' | 'max' | 'abs_max' | 'range' | 'nominal' | 'categorical';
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
  documentSha256: string; source: KnowledgeSourceId; sourceUrl?: string;
}

export interface DocumentApplicabilityInfo {
  documentSha256: string; documentRevision?: string; detectedManufacturer?: string;
  matchedPartTokens: string[]; isApplicableToTarget: boolean; applicabilityReason: string;
  totalChars: number; isScannedOrEmpty: boolean;
}

export interface DatasheetExtractionResult {
  extractorVersion: string; documentSha256: string; applicability: DocumentApplicabilityInfo;
  facts: ExtractedDeviceFact[]; unparsedReasons: Record<string, string>;
  errataHighlights: string[]; rawText: string; fromDedupeCache: boolean;
}

const parsedDocCache = new Map<string, string>();
const MFR_HEAD_RE = /\b(Texas Instruments|STMicroelectronics|NXP|Microchip|Analog Devices|ON Semiconductor|onsemi|Infineon|Diodes Incorporated|Monolithic Power Systems|Nanjing Micro One|Microne|Holtek|Shanghai Belling|WCH|Espressif|Silergy|Alpha & Omega|Nexperia|Toshiba|ROHM|Richtek|Torex|SG Micro|3PEAK|AMS|Advanced Monolithic Systems|HGSEMI|UMW)\b/i;
const UNIT_MULT: Record<'V' | 'A' | 'Ohm' | 'uF', Array<[RegExp, number]>> = {
  V: [[/^mv$/i, 1e-3], [/^v$/i, 1]], A: [[/^ma$/i, 1e-3], [/^[uµ]a$/i, 1e-6], [/^a$/i, 1]],
  Ohm: [[/^m(?:ohm|Ω)$/i, 1e-3], [/^(?:ohm|Ω)$/i, 1], [/^k(?:ohm|Ω)$/i, 1e3]],
  uF: [[/^pf$/i, 1e-6], [/^nf$/i, 1e-3], [/^[uµ]f$/i, 1]],
};
const unitMult = (u: string, base: keyof typeof UNIT_MULT): number | null => UNIT_MULT[base].find(([re]) => re.test(u.trim()))?.[1] ?? null;

function layoutText(pdfBuffer: Buffer): string {
  const workDir = mkdtempSync(join(tmpdir(), 'ohmwatch-pdf-'));
  try {
    const tmpPdf = join(workDir, 'doc.pdf');
    writeFileSync(tmpPdf, pdfBuffer);
    const proc = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', tmpPdf, '-'], { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 20_000 });
    if (proc.status === 0 && typeof proc.stdout === 'string' && proc.stdout.trim()) {
      return proc.stdout;
    }
  } catch { /* fallback below */ } finally { rmSync(workDir, { recursive: true, force: true }); }

  return '';
}

async function unpdfPages(pdfBuffer: Buffer): Promise<string[]> {
  for (const rel of ['node_modules/unpdf/dist/index.mjs', 'ui/node_modules/unpdf/dist/index.mjs']) {
    const modPath = resolve(process.cwd(), rel);
    if (!existsSync(modPath)) continue;
    try {
      const mod = (await import(pathToFileURL(modPath).href)) as { extractText?: (d: Uint8Array, o?: { mergePages?: boolean }) => Promise<{ text: string | string[] }> };
      const res = await mod.extractText?.(new Uint8Array(pdfBuffer), { mergePages: false });
      if (Array.isArray(res?.text) && res.text.some(page => page.trim())) return res.text;
    } catch { /* try next */ }
  }
  return [];
}

export interface PdfCitation {
  readonly documentSha256: string;
  readonly page: number;
  readonly sourceQuote: string;
}

export interface PdfPageIndex {
  readonly documentSha256: string;
  readonly pages: readonly string[];
  readonly search: (query: string) => PdfCitation[];
}

const terms = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Keep blank pages so one-based citations always refer to physical PDF pages. */
export async function buildPdfPageIndex(buffer: Buffer): Promise<PdfPageIndex> {
  const bytes = Buffer.from(buffer);
  const documentSha256 = createHash('sha256').update(bytes).digest('hex');
  let pages = await unpdfPages(bytes);
  if (!pages.length) pages = layoutText(bytes).replace(/\f$/, '').split('\f');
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
    documentSha256, pages: Object.freeze(pages),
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
  const text = layoutText(pdfBuffer) || (await unpdfPages(pdfBuffer)).join('\n');
  if (text.trim()) parsedDocCache.set(sha256, text);
  return text;
}

export function stripHtmlToText(html: string): string {
  return html.replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, ' ').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, '\n').replace(/<\/(?:td|th)>/gi, ' | ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function checkDocumentApplicability(params: {
  text: string; documentSha256: string; targetMpn?: string; basePartNumber?: string; targetManufacturer?: string;
}): DocumentApplicabilityInfo {
  const text = params.text ?? '', isScannedOrEmpty = text.trim().length < 80, upper = text.toUpperCase();
  const matchedPartTokens: string[] = [];
  const fullMpn = params.targetMpn?.trim().toUpperCase(), basePart = params.basePartNumber?.trim().toUpperCase();
  const stripped = fullMpn?.replace(/[-_/](?:TR|T&R|REEL|TAPE|RL|LF|G4|E3|NOPB|PBF|115|215)$/i, '');
  for (const [tok, minLen] of [[fullMpn, 1], [basePart, 4], [stripped, 4]] as const) {
    if (tok && tok.length >= minLen && upper.includes(tok) && !matchedPartTokens.includes(tok)) matchedPartTokens.push(tok);
  }
  const detectedManufacturer = text.slice(0, 5000).match(MFR_HEAD_RE)?.[1];
  const documentRevision = text.slice(0, 6000).match(/\b(?:Rev(?:ision)?\.?\s*([A-Z0-9]+(?:\.[A-Z0-9]+)?)|Version\s*([0-9]+(?:\.[0-9]+)?)|DS\d{4,6}\s*-\s*Rev\s*\d+)\b/i)?.[0]?.trim();
  const isApplicableToTarget = !isScannedOrEmpty && (matchedPartTokens.length > 0 || !fullMpn);
  const applicabilityReason = isScannedOrEmpty ? 'DOCUMENT_EMPTY_OR_SCANNED_PDF'
    : matchedPartTokens.length ? `MATCHED_TOKENS(${matchedPartTokens.join(', ')})`
    : fullMpn ? `TARGET_MPN_NOT_FOUND_IN_DOCUMENT(${fullMpn})` : 'NO_TARGET_MPN_SPECIFIED';
  return {
    documentSha256: params.documentSha256, ...(documentRevision ? { documentRevision } : {}),
    ...(detectedManufacturer ? { detectedManufacturer } : {}), matchedPartTokens, isApplicableToTarget,
    applicabilityReason, totalChars: text.length, isScannedOrEmpty,
  };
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
  targetMpn?: string; basePartNumber?: string; targetManufacturer?: string;
  requestedFactKeys?: DeviceFactKey[]; includeErrataHighlights?: boolean;
}): DatasheetExtractionResult {
  const rawText = params.text ?? '';
  const applicability = checkDocumentApplicability(params);
  const requested = params.requestedFactKeys ? new Set<DeviceFactKey>(params.requestedFactKeys) : null;
  const facts: ExtractedDeviceFact[] = [], unparsedReasons: Record<string, string> = {}, errataHighlights: string[] = [];

  if (applicability.isScannedOrEmpty) {
    unparsedReasons['document'] = 'PDF 文本为空或疑似扫描件，无法可靠提取表格参数（保留 UNKNOWN）。';
    return { extractorVersion: DATASHEET_EXTRACTOR_VERSION, documentSha256: params.documentSha256, applicability, facts, unparsedReasons, errataHighlights, rawText, fromDedupeCache: false };
  }

  const lines = rawText.split(/\r?\n/);
  const footnoteMap = new Map<string, string>();
  for (const raw of lines) {
    const m = raw.trim().match(/^(?:Note\s*(\d+)|\(?(\d+)\)|(\*{1,2}))[\s:.\-–]+(.{8,240})$/i);
    const k = m ? (m[1] || m[2] || m[3] || '').trim() : '';
    if (k && !footnoteMap.has(k)) footnoteMap.set(k, m![4].trim());
  }

  let currentSection = 'Datasheet General', section: SectionKind = 'general', tableCols: Array<'min' | 'typ' | 'max'> | null = null;
  const pushFact = (factKey: DeviceFactKey, value: ExtractedDeviceFact['value'], parameterType: FactParameterType, line: string, unit?: string): void => {
    if (requested && !requested.has(factKey)) return;
    const fRefs = Array.from(new Set(Array.from(line.matchAll(/(?:Note\s*(\d+)|\((\d+)\))/gi), (m) => m[1] || m[2]).filter((id): id is string => Boolean(id && +id >= 1 && +id <= 15))));
    const fTexts = fRefs.map((r) => footnoteMap.get(r)).filter((t): t is string => Boolean(t));
    const conds = Array.from(new Set(Array.from(line.matchAll(/(?:TA|TJ|IOUT|ID|VGS|VIN|VOUT|VCC|VDD|fSW)\s*[=≤≥<>]\s*[-+]?\d+(?:\.\d+)?\s*(?:°?C|V|mV|A|mA|kHz|MHz)?/gi), (m) => m[0].trim()))).join(', ');
    facts.push({
      factKey, value, ...(unit ? { unit } : {}), parameterType, sectionRef: currentSection, sourceQuote: line.trim().slice(0, 260),
      ...(conds ? { conditions: conds } : {}), ...(fRefs.length ? { footnoteRefs: fRefs } : {}), ...(fTexts.length ? { footnoteTexts: fTexts } : {}),
      ...(applicability.matchedPartTokens.length ? { applicableVariants: applicability.matchedPartTokens } : {}),
      documentSha256: params.documentSha256, source: params.source, ...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
    });
  };
  const typOrMax = (line: string): FactParameterType => (/\btyp(?:ical)?\b/i.test(line) && !/\bmax(?:imum)?\b/i.test(line) ? 'typ' : 'max');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const secHit = SECTION_RULES.find(([re]) => re.test(line));
    if (secHit) { currentSection = line.slice(0, 80); section = secHit[1]; tableCols = null; continue; }

    if (/\bMIN\b/i.test(line) && /\bMAX\b/i.test(line) && line.length < 140) {
      const cols = ([['min', /\bMIN\b/i], ['typ', /\bTYP\b/i], ['max', /\bMAX\b/i]] as const)
        .map(([k, re]) => ({ k, idx: line.search(re) })).filter((x) => x.idx >= 0).sort((a, b) => a.idx - b.idx).map((x) => x.k);
      if (cols.length >= 2) tableCols = cols;
      continue;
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
      if (Number.isFinite(valA) && valA > 0 && valA <= 100) pushFact('ldo_max_output_current', valA, typOrMax(line), line, 'A');
    }
    for (const [re, key] of [[/(?:input\s+capacitor|cin\b|输入电容)/i, 'ldo_min_input_cap_uf'], [/(?:output\s+capacitor|cout\b|输出电容)/i, 'ldo_min_output_cap_uf']] as const) {
      if (!re.test(line)) continue;
      const m = line.match(/(?:min(?:imum)?|at\s+least|>=|≥|recommended)?\s*(\d+(?:\.\d+)?)\s*([uµn]F)\b/i), mult = m ? unitMult(m[2], 'uF') : null;
      if (m && mult) pushFact(key, Number(m[1]) * mult, 'min', line, 'uF');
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
      if (Number.isFinite(v) && v >= 5 && v <= 1500) pushFact('mosfet_vds_max', v, inAbs ? 'abs_max' : 'max', line, 'V');
    }
    if (/(?:gate-to-source\s+voltage|gate-source\s+voltage|V_?GS(?:S)?\b)/i.test(line) && !/threshold|VGS\(th\)|RDS/i.test(line)) {
      const v = Math.abs(Number(line.match(/(?:±|\+\/-)?\s*(\d+(?:\.\d+)?)\s*V\b/)?.[1]));
      if (Number.isFinite(v) && v >= 3 && v <= 50) pushFact('mosfet_vgs_max', v, inAbs ? 'abs_max' : 'max', line, 'V');
    }
    if (/(?:RDS\(on\)|static\s+drain-source\s+on-resistance)/i.test(line)) {
      const vgsT = line.match(/VGS\s*=\s*[-+]?(\d+(?:\.\d+)?)\s*V/i);
      if (vgsT) pushFact('mosfet_vgs_test', Math.abs(Number(vgsT[1])), 'nominal', line, 'V');
      const rds = line.match(/(?:max(?:imum)?\s*[:=]?\s*)?(\d+(?:\.\d+)?)\s*(m?(?:ohm|Ω))\b/i), mult = rds ? unitMult(rds[2], 'Ohm') : null;
      if (rds && mult) pushFact('mosfet_rds_on_max', Number(rds[1]) * mult, typOrMax(line), line, 'Ohm');
    }
    if (/(?:continuous\s+drain\s+current|I_?D\b)/i.test(line) && !/pulsed|leakage|gate/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?A)\b/), mult = m ? unitMult(m[2], 'A') : null, valA = m && mult ? Number(m[1]) * mult : NaN;
      if (valA > 0 && valA <= 500) pushFact('mosfet_id_cont_max', valA, 'max', line, 'A');
    }
    if (/\b5\s*V[- ]?tolerant\b/i.test(line)) pushFact('digital_io_five_volt_tolerant', true, 'categorical', line);
    if ((section === 'rec_op' || section === 'elec_char' || inAbs) && /(?:input\s+voltage|VI\b|VIH\b)/i.test(line)) {
      const vih = line.match(/\bVIH\b[^0-9]{0,20}(\d+(?:\.\d+)?)\s*V\b/i);
      if (vih) pushFact('digital_io_vih_min', Number(vih[1]), 'min', line, 'V');
    }
    if (/(?:exposed\s+(?:thermal\s+)?pad|thermal\s+pad|EP\s+pin)/i.test(line)) {
      if (/\b(?:must\s+be\s+)?connect(?:ed)?\s+to\s+(?:GND|ground|VSS|AGND|PGND)\b/i.test(line)) pushFact('exposed_pad_connection', 'GND', 'categorical', line);
      else if (/\b(?:leave\s+)?(?:floating|unconnected|no\s+connect)\b/i.test(line)) pushFact('exposed_pad_connection', 'FLOAT', 'categorical', line);
    }
    if (/(?:feedback\s+(?:reference\s+)?voltage|VFB\b|VREF\b)/i.test(line)) {
      const m = line.match(/(\d+(?:\.\d+)?)\s*(m?V)\b/), mult = m ? unitMult(m[2], 'V') : null, v = m && mult ? Number(m[1]) * mult : NaN;
      if (v >= 0.4 && v <= 2.5) pushFact('buck_fb_vref', v, 'nominal', line, 'V');
    }
  }
  return { extractorVersion: DATASHEET_EXTRACTOR_VERSION, documentSha256: params.documentSha256, applicability, facts, unparsedReasons, errataHighlights, rawText, fromDedupeCache: false };
}
