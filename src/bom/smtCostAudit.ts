// SPDX-License-Identifier: AGPL-3.0-only
import { combinedTables } from '../collector/externalTables.ts';
import {
  formatCompLabel,
  isCapacitor,
  isCrystalOrOscillator,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isLed,
  isMechanicalOrMountingPart,
  isPolarizedCapacitor,
  isPopulated,
  isResistor,
  isTantalumOrElectrolyticCapacitor,
  isTwoPinDiode,
} from '../analyzer/componentClassifiers.ts';
import {
  extractCapacitorRatedVoltage,
  parseCapacitanceUf,
  parseResistanceOhms,
  parseResistorTolerancePct,
} from '../analyzer/netParsers.ts';
import type { CheckConclusion } from '../analyzer/ruleContract.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  DIELECTRIC_QUALITY_RANK,
  isDielectricNonDegrading,
  isPseudoLcscId,
  normalizeDielectric,
  normalizeLcscId,
  normalizeSmdPackage,
  resolveBasicCatalog,
  sameNominalValue,
  type BasicCatalogEntry,
  type CapacitorDielectric,
  type ExternalCatalogOverlay,
  type SmtLibraryTier,
} from './basicCatalog.ts';

export type SmtAuditAction =
  | 'REPLACEABLE'
  | 'KEEP_BASIC'
  | 'BLOCKED'
  | 'NO_MATCH'
  | 'UNKNOWN'
  | 'SKIPPED_DNP';

export type SmtRejectReason =
  | 'PSEUDO_LCSC_ID'
  | 'LOW_OHM_SHUNT_RESISTOR'
  | 'NON_PASSIVE_IC'
  | 'NON_PASSIVE_OPAMP_OR_COMPARATOR'
  | 'NON_PASSIVE_DIODE_OR_LED'
  | 'NON_PASSIVE_TRANSISTOR'
  | 'NON_PASSIVE_OTHER'
  | 'POLARIZED_OR_ELECTROLYTIC_CAP'
  | 'RESISTOR_ARRAY'
  | 'MISSING_CRITICAL_PARAMS'
  | 'DEGRADATION_BLOCKED'
  | 'NO_CATALOG_MATCH';

export type DegradationReason =
  | 'PACKAGE_MISMATCH'
  | 'VOLTAGE_DOWNGRADE'
  | 'POWER_DOWNGRADE'
  | 'TOLERANCE_DOWNGRADE'
  | 'DIELECTRIC_DOWNGRADE';

export type MarketFieldStatus = 'KNOWN' | 'UNKNOWN';

export interface ParsedPassiveSpec {
  readonly category: 'resistor' | 'capacitor';
  readonly package: string | null;
  readonly nominalOhms?: number | null;
  readonly nominalUf?: number | null;
  readonly tolerancePct: number | null;
  readonly ratedVoltageV: number | null;
  readonly ratedPowerW?: number | null;
  readonly dielectric?: CapacitorDielectric | null;
}

export interface RejectedCandidateDetail {
  readonly lcscId: string;
  readonly partNumber: string;
  readonly reasons: readonly DegradationReason[];
}

export interface BasicReplacementCandidate {
  readonly lcscId: string;
  readonly partNumber: string;
  readonly package: string;
  readonly valueDisplay: string;
  readonly tolerancePct: number;
  readonly ratedVoltageV: number;
  readonly ratedPowerW?: number;
  readonly dielectric?: CapacitorDielectric;
  readonly source: 'builtin_verified' | 'external_mapping';
  readonly unitPriceCny: number | null;
  readonly priceStatus: MarketFieldStatus;
  readonly stockQty: number | null;
  readonly stockStatus: MarketFieldStatus;
}

export interface SmtCostAuditItem {
  readonly designator: string;
  readonly uniqueId: string;
  readonly currentLcscId: string | null;
  readonly currentPartNumber: string;
  readonly currentLibraryTier: SmtLibraryTier;
  readonly action: SmtAuditAction;
  readonly conclusion: CheckConclusion;
  readonly rejectReason?: SmtRejectReason;
  readonly missingParams?: readonly string[];
  readonly parsedSpec?: ParsedPassiveSpec;
  readonly candidate?: BasicReplacementCandidate;
  readonly rejectedCandidates?: readonly RejectedCandidateDetail[];
  readonly currentUnitPriceCny: number | null;
  readonly currentPriceStatus: MarketFieldStatus;
  readonly currentStockQty: number | null;
  readonly currentStockStatus: MarketFieldStatus;
  readonly reason: string;
}

export interface SmtCostAuditSummary {
  readonly totalComponents: number;
  readonly populatedComponents: number;
  readonly extendedPassiveCount: number;
  readonly replaceableComponentCount: number;
  readonly eliminatedExtendedPartCount: number;
  readonly keepBasicCount: number;
  readonly blockedCount: number;
  readonly unknownCount: number;
  readonly noMatchCount: number;
  readonly skippedDnpCount: number;
  readonly estimatedFeeSavingCny: number | null;
  readonly feeSavingStatus: MarketFieldStatus;
  readonly priceDataStatus: 'KNOWN' | 'PARTIAL' | 'UNKNOWN';
  readonly stockDataStatus: 'KNOWN' | 'PARTIAL' | 'UNKNOWN';
  readonly overallConclusion: CheckConclusion;
}

export interface SmtCostAuditResult {
  readonly projectName: string;
  externalTables?: import('../collector/externalTables.ts').ExternalTables;
  readonly catalogSourceSummary: {
    readonly builtinEntries: number;
    readonly externalEntriesAccepted: number;
    readonly externalEntriesRejected: readonly string[];
  };
  readonly items: readonly SmtCostAuditItem[];
  readonly summary: SmtCostAuditSummary;
}

export interface SmtCostAuditOptions {
  /** Optional caller-supplied external catalog & verified price/stock mapping. */
  readonly externalCatalog?: ExternalCatalogOverlay;
  /**
   * When false (default), evaluates all populated components so forbidden devices
   * (C99*, <1Ω shunts, ICs/op-amps/comparators/diodes/transistors) are explicitly audited and intercepted.
   * When true, skips components already marked as Basic Library in `items`? Still kept in summary counts.
   */
  readonly extendedOnly?: boolean;
}

const OPAMP_OR_COMPARATOR_RE =
  /\b(?:op[-_ ]?amp|comparator|lm358|lm324|lm393|lm339|lm2903|lm2901|lmv3\d+|tl07\d|tl08\d|ne5532|opa\d+|tlv9\d+|ad8\d+|mcp60\d+|ina\d+|gs85\d+|cos\d+|tp1\d+|ts393|ncp393|tl331)\b|运放|运算放大器|比较器/i;
const OPAMP_DES_RE = /^(?:op|amp|cmp)(\d+|\?|_[a-z0-9_]+)?$/i;
const TRANSISTOR_RE =
  /\b(?:mosfet|bjt|transistor|igbt|jfet|s8050|s8550|mmbt\d+|2n\d{4}|ao34\d+|irlz\d+|irf\d+|si23\d+|bss138|bc8\d{2}|ss8050|ss8550)\b|三极管|晶体管|场效应管|mos管/i;
const TRANSISTOR_DES_RE = /^(?:q|vt|mos|fet)(\d+|\?|_[a-z0-9_]+)$/i;
const DIODE_DES_RE = /^(?:d|zd|tvs|esd|led)(\d+|\?|_[a-z0-9_]+)$/i;
const DIODE_TEXT_RE = /\b(?:diode|schottky|zener|tvs|esd|led|1n4148|ss\d{2}|bav\d+|bat54|smaj|smbj|smcj|p[46]ke)\b|二极管|稳压管|肖特基|发光二极管/i;
const RES_ARRAY_RE = /^(?:rn|rp|ra)(\d+|\?|_[a-z0-9_]+)$/i;

const SAMSUNG_DIELECTRIC_MAP: Record<string, CapacitorDielectric> = {
  C: 'C0G',
  B: 'X7R',
  A: 'X5R',
  F: 'Y5V',
};
const EIA_CAP_TOL_MAP: Record<string, number> = {
  F: 1,
  G: 2,
  J: 5,
  K: 10,
  M: 20,
};

function classifyLibraryTier(
  c: ProjectComponent,
  externalTier?: SmtLibraryTier,
): SmtLibraryTier {
  if (externalTier && externalTier !== 'unknown') return externalTier;
  const raw = c.partClass?.trim() ?? '';
  if (!raw) return 'unknown';
  if (/extended|扩展库/i.test(raw)) return 'extended';
  if (/preferred|优选/i.test(raw)) return 'preferred';
  if (/basic|基础库/i.test(raw)) return 'basic';
  return 'unknown';
}

function parseExplicitResistorPowerW(c: ProjectComponent): number | null {
  const text = `${c.value ?? ''} ${c.displayName} ${c.partNumber} ${c.description ?? ''}`;
  const frac = text.match(/(?:^|[\s,;:/(])(\d+)\s*\/\s*(\d+)\s*W(?=$|[\s,;:/)])/i);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (num > 0 && den > 0) return Number((num / den).toFixed(4));
  }
  const mw = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*mW(?=$|[\s,;:/)])/);
  if (mw) {
    const v = Number(mw[1]);
    if (v > 0) return Number((v / 1000).toFixed(4));
  }
  const w = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*W(?=$|[\s,;:/)])/i);
  if (w) {
    const v = Number(w[1]);
    if (v > 0 && v <= 500) return v;
  }
  return null;
}

function parseExplicitVoltageV(c: ProjectComponent): number | null {
  if (c.ratedVoltage) {
    const m = c.ratedVoltage.match(/(\d+(?:\.\d+)?)\s*V/i);
    if (m) return Number(m[1]);
  }
  const text = `${c.value ?? ''} ${c.displayName} ${c.description ?? ''}`;
  const m = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*V(?:DC|AC)?(?=$|[\s,;:/)])/i);
  return m ? Number(m[1]) : null;
}

function parseCapacitorDielectric(c: ProjectComponent): CapacitorDielectric | null {
  const explicit = normalizeDielectric(`${c.value ?? ''} ${c.displayName} ${c.partNumber} ${c.description ?? ''}`);
  if (explicit) return explicit;
  const pn = (c.partNumber || '').trim().toUpperCase();
  const sam = pn.match(/^CL\d{2}([CBAF])\d{3}[A-Z]/);
  if (sam && SAMSUNG_DIELECTRIC_MAP[sam[1]]) return SAMSUNG_DIELECTRIC_MAP[sam[1]];
  return null;
}

function parseCapacitorTolerancePct(c: ProjectComponent): number | null {
  const pctFrac = parseResistorTolerancePct(c);
  if (pctFrac !== null) return Number((pctFrac * 100).toFixed(4));
  const pn = (c.partNumber || '').trim().toUpperCase();
  const sam = pn.match(/^CL\d{2}[A-Z]\d{3}([FGJKM])[A-Z]/);
  if (sam && EIA_CAP_TOL_MAP[sam[1]] !== undefined) return EIA_CAP_TOL_MAP[sam[1]];
  const yag = pn.match(/^CC\d{4}([FGJKM])R(?:NPO|C0G|X7R|X5R|Y5V)/);
  if (yag && EIA_CAP_TOL_MAP[yag[1]] !== undefined) return EIA_CAP_TOL_MAP[yag[1]];
  return null;
}

function extractPackage(c: ProjectComponent): string | null {
  return (
    normalizeSmdPackage(c.footprint) ??
    normalizeSmdPackage(c.libraryFootprint) ??
    normalizeSmdPackage(c.partNumber) ??
    normalizeSmdPackage(c.displayName)
  );
}

function resolveMarketFields(
  lcscId: string | null,
  overlay?: ExternalCatalogOverlay,
  entry?: BasicCatalogEntry,
): { unitPriceCny: number | null; priceStatus: MarketFieldStatus; stockQty: number | null; stockStatus: MarketFieldStatus } {
  const ext = lcscId ? overlay?.marketByLcscId?.[lcscId] : undefined;
  const rawPrice = ext?.unitPriceCny ?? entry?.unitPriceCny;
  const rawStock = ext?.stockQty ?? entry?.stockQty;
  const validPrice = typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : null;
  const validStock = typeof rawStock === 'number' && Number.isFinite(rawStock) && rawStock >= 0 ? rawStock : null;
  return {
    unitPriceCny: validPrice,
    priceStatus: validPrice !== null ? 'KNOWN' : 'UNKNOWN',
    stockQty: validStock,
    stockStatus: validStock !== null ? 'KNOWN' : 'UNKNOWN',
  };
}

function classifyNonPassiveBlock(c: ProjectComponent): { rejectReason: SmtRejectReason; label: string } | null {
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  const des = c.designator.trim();

  if (OPAMP_DES_RE.test(des) || OPAMP_OR_COMPARATOR_RE.test(text)) {
    return { rejectReason: 'NON_PASSIVE_OPAMP_OR_COMPARATOR', label: '运放/比较器' };
  }
  if (TRANSISTOR_DES_RE.test(des) || TRANSISTOR_RE.test(text)) {
    return { rejectReason: 'NON_PASSIVE_TRANSISTOR', label: '晶体管/MOSFET' };
  }
  if (isLed(c) || isTwoPinDiode(c) || DIODE_DES_RE.test(des) || DIODE_TEXT_RE.test(text)) {
    return { rejectReason: 'NON_PASSIVE_DIODE_OR_LED', label: '二极管/LED/保护管' };
  }
  if (isIcOrActive(c) || /^(?:u|ic)(\d+|\?|_[a-z0-9_]+)$/i.test(des)) {
    return { rejectReason: 'NON_PASSIVE_IC', label: '有源 IC' };
  }
  if (isCrystalOrOscillator(c) || isInductorOrBead(c) || isFuse(c) || isMechanicalOrMountingPart(c)) {
    return { rejectReason: 'NON_PASSIVE_OTHER', label: '非阻容器件（晶振/电感/保险丝/结构件）' };
  }
  if (isPolarizedCapacitor(c) || isTantalumOrElectrolyticCapacitor(c)) {
    return { rejectReason: 'POLARIZED_OR_ELECTROLYTIC_CAP', label: '极性电容（钽电容/电解电容）' };
  }
  if (RES_ARRAY_RE.test(des) || /res[-_ ]?array|排阻/i.test(text) || (isResistor(c) && c.pins.length > 2)) {
    return { rejectReason: 'RESISTOR_ARRAY', label: '排阻/多单元电阻网络' };
  }
  if (!isResistor(c) && !isCapacitor(c)) {
    return { rejectReason: 'NON_PASSIVE_OTHER', label: '非阻容器件' };
  }
  return null;
}

function evaluateCandidateDegradation(
  spec: ParsedPassiveSpec,
  candidate: BasicCatalogEntry,
): DegradationReason[] {
  const reasons: DegradationReason[] = [];
  if (spec.package && candidate.package !== spec.package) {
    reasons.push('PACKAGE_MISMATCH');
  }
  if (spec.ratedVoltageV !== null && candidate.ratedVoltageV < spec.ratedVoltageV) {
    reasons.push('VOLTAGE_DOWNGRADE');
  }
  if (spec.tolerancePct !== null && candidate.tolerancePct > spec.tolerancePct + 1e-9) {
    reasons.push('TOLERANCE_DOWNGRADE');
  }
  if (spec.category === 'resistor') {
    if (
      spec.ratedPowerW !== null &&
      spec.ratedPowerW !== undefined &&
      (candidate.ratedPowerW === undefined || candidate.ratedPowerW + 1e-9 < spec.ratedPowerW)
    ) {
      reasons.push('POWER_DOWNGRADE');
    }
  } else if (spec.category === 'capacitor') {
    if (
      spec.dielectric &&
      (!candidate.dielectric || !isDielectricNonDegrading(candidate.dielectric, spec.dielectric))
    ) {
      reasons.push('DIELECTRIC_DOWNGRADE');
    }
  }
  return reasons;
}

function pickBestCandidate(
  spec: ParsedPassiveSpec,
  matches: BasicCatalogEntry[],
): BasicCatalogEntry {
  return [...matches].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'builtin_verified' ? -1 : 1;
    if (spec.category === 'capacitor' && a.dielectric && b.dielectric) {
      const rankDiff = DIELECTRIC_QUALITY_RANK[b.dielectric] - DIELECTRIC_QUALITY_RANK[a.dielectric];
      if (rankDiff !== 0) return rankDiff;
    }
    if (a.tolerancePct !== b.tolerancePct) return a.tolerancePct - b.tolerancePct;
    if (a.ratedVoltageV !== b.ratedVoltageV) return b.ratedVoltageV - a.ratedVoltageV;
    if ((a.ratedPowerW ?? 0) !== (b.ratedPowerW ?? 0)) return (b.ratedPowerW ?? 0) - (a.ratedPowerW ?? 0);
    return a.lcscId.localeCompare(b.lcscId);
  })[0]!;
}

/**
 * Pure read-only JLCPCB/LCSC SMT Basic Library lossless cost-down audit.
 *
 * Hard invariants:
 * - Trusts only BUILTIN_VERIFIED_BASIC_CATALOG and explicit caller-supplied overlay.
 * - Missing live price/stock is always marked UNKNOWN (never fabricated).
 * - Strictly blocks C99* pseudo LCSC IDs, <1Ω low-ohm shunts, all active/semiconductor parts,
 *   and passives with missing critical parameters.
 * - Strictly enforces same package and non-degrading voltage/power/tolerance/dielectric (C0G/NP0 > X7R > X5R).
 */
export function auditBomSmtCostdown(
  snapshot: ProjectSnapshot,
  options?: SmtCostAuditOptions,
): SmtCostAuditResult {
  const overlay = options?.externalCatalog;
  const { entries: catalog, rejectedExternalIds } = resolveBasicCatalog(overlay);
  const items: SmtCostAuditItem[] = [];

  let populatedComponents = 0;
  let extendedPassiveCount = 0;
  let replaceableComponentCount = 0;
  let keepBasicCount = 0;
  let blockedCount = 0;
  let unknownCount = 0;
  let noMatchCount = 0;
  let skippedDnpCount = 0;

  const replaceableExtendedPartKeys = new Set<string>();
  const nonReplaceableExtendedPartKeys = new Set<string>();

  const catalogIdSet = new Set(catalog.map((e) => e.lcscId));

  for (const c of snapshot.components) {
    const label = formatCompLabel(c);
    const rawLcsc = c.lcscId?.trim() || null;
    const normLcsc = normalizeLcscId(rawLcsc ?? undefined);
    const extMarket = normLcsc ? overlay?.marketByLcscId?.[normLcsc] : undefined;
    const rawTier = classifyLibraryTier(c, extMarket?.libraryTier);
    const tier: SmtLibraryTier =
      rawTier === 'unknown' && normLcsc && catalogIdSet.has(normLcsc) ? 'basic' : rawTier;
    const currentMarket = resolveMarketFields(normLcsc, overlay);

    if (!isPopulated(c)) {
      skippedDnpCount++;
      if (!options?.extendedOnly) {
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'SKIPPED_DNP',
          conclusion: 'NOT_APPLICABLE',
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: '器件未加入 BOM 或标记为 DNP，跳过 SMT 基础库替换审计。',
        });
      }
      continue;
    }

    populatedComponents++;

    // 1. Hard block: C99* pseudo LCSC ID (checked first regardless of part class)
    if (isPseudoLcscId(rawLcsc ?? undefined) || isPseudoLcscId(c.partNumber)) {
      blockedCount++;
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'BLOCKED',
        conclusion: 'FAIL',
        rejectReason: 'PSEUDO_LCSC_ID',
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `拦截伪料号 ${rawLcsc ?? c.partNumber}（C99* 非立创标准可购料号），严禁自动平替。`,
      });
      continue;
    }

    // 2. Hard block: active ICs, op-amps, comparators, diodes, transistors, polarized caps, non-passives
    const nonPassiveBlock = classifyNonPassiveBlock(c);
    if (nonPassiveBlock) {
      blockedCount++;
      if (!options?.extendedOnly || tier === 'extended') {
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'BLOCKED',
          conclusion: 'NOT_APPLICABLE',
          rejectReason: nonPassiveBlock.rejectReason,
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: `拦截${nonPassiveBlock.label} ${label}（${c.partNumber || rawLcsc || '未标注型号'}），仅允许核验阻容无损平替，严禁替换有源/半导体/非阻容器件。`,
        });
      }
      continue;
    }

    // 3. Resistor / Capacitor path: check <1Ω shunt hard block BEFORE tier shortcut
    const isRes = isResistor(c);
    const parsedOhms = isRes ? parseResistanceOhms(c) : null;
    if (isRes && parsedOhms !== null && parsedOhms < 1) {
      blockedCount++;
      if (tier === 'extended') {
        extendedPassiveCount++;
        nonReplaceableExtendedPartKeys.add(normLcsc ?? c.partNumber ?? label);
      }
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'BLOCKED',
        conclusion: 'RISK',
        rejectReason: 'LOW_OHM_SHUNT_RESISTOR',
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `拦截低阻采样电阻 ${label}（${parsedOhms}Ω < 1Ω），涉及采样精度、温漂与脉冲功率，严禁基础库盲替。`,
      });
      continue;
    }

    // 4. Already in Basic Library -> keep as PASS
    if (tier === 'basic') {
      keepBasicCount++;
      if (!options?.extendedOnly) {
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'KEEP_BASIC',
          conclusion: 'PASS',
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: '当前器件已属立创 SMT 基础库，无需替换。',
        });
      }
      continue;
    }

    // Extended, preferred, or unknown library tier passive
    if (options?.extendedOnly && tier !== 'extended') {
      continue;
    }
    if (tier === 'extended') extendedPassiveCount++;

    const partKey = normLcsc ?? (c.partNumber.trim() || label);
    const pkg = extractPackage(c);

    if (isRes) {
      const tolFrac = parseResistorTolerancePct(c);
      const tolerancePct = tolFrac !== null ? Number((tolFrac * 100).toFixed(4)) : null;
      const ratedPowerW = parseExplicitResistorPowerW(c);
      const ratedVoltageV = parseExplicitVoltageV(c);
      const spec: ParsedPassiveSpec = {
        category: 'resistor',
        package: pkg,
        nominalOhms: parsedOhms,
        tolerancePct,
        ratedVoltageV,
        ratedPowerW,
      };
      const missingParams: string[] = [];
      if (!pkg) missingParams.push('package');
      if (parsedOhms === null) missingParams.push('resistanceOhms');
      if (tolerancePct === null) missingParams.push('tolerancePct');
      if (ratedPowerW === null) missingParams.push('ratedPowerW');
      if (!ratedVoltageV) missingParams.push('ratedVoltageV');

      const sameValueCandidates = catalog.filter(
        (e) =>
          e.category === 'resistor' &&
          e.lcscId !== normLcsc &&
          typeof e.nominalOhms === 'number' &&
          sameNominalValue(e.nominalOhms, parsedOhms!),
      );
      const lossless: BasicCatalogEntry[] = [];
      const rejectedCandidates: RejectedCandidateDetail[] = [];
      for (const cand of sameValueCandidates) {
        const deg = evaluateCandidateDegradation(spec, cand);
        if (deg.length === 0) lossless.push(cand);
        else rejectedCandidates.push({ lcscId: cand.lcscId, partNumber: cand.partNumber, reasons: deg });
      }

      // A known downgrade is conclusive even if the original voltage is missing.
      const allBlocked = rejectedCandidates.length > 0 && !lossless.length;
      if (missingParams.some(param => param !== 'ratedVoltageV' || !allBlocked)) {
        unknownCount++;
        if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'UNKNOWN',
          conclusion: 'UNKNOWN',
          rejectReason: 'MISSING_CRITICAL_PARAMS',
          missingParams,
          parsedSpec: spec,
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: `关键参数缺失（${missingParams.join(', ')}），标记 UNKNOWN 并禁止盲替。`,
        });
        continue;
      }

      if (lossless.length > 0) {
        const best = pickBestCandidate(spec, lossless);
        const candMarket = resolveMarketFields(best.lcscId, overlay, best);
        replaceableComponentCount++;
        if (tier === 'extended') replaceableExtendedPartKeys.add(partKey);
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'REPLACEABLE',
          conclusion: 'PASS',
          parsedSpec: spec,
          candidate: {
            lcscId: best.lcscId,
            partNumber: best.partNumber,
            package: best.package,
            valueDisplay: best.valueDisplay,
            tolerancePct: best.tolerancePct,
            ratedVoltageV: best.ratedVoltageV,
            ratedPowerW: best.ratedPowerW,
            source: best.source,
            unitPriceCny: candMarket.unitPriceCny,
            priceStatus: candMarket.priceStatus,
            stockQty: candMarket.stockQty,
            stockStatus: candMarket.stockStatus,
          },
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: `命中立创基础库无损平替 ${best.lcscId}（${best.partNumber}，${best.package} ${best.valueDisplay} ±${best.tolerancePct}% ${best.ratedPowerW}W ${best.ratedVoltageV}V）；价格状态=${candMarket.priceStatus}，库存状态=${candMarket.stockStatus}。`,
        });
      } else if (rejectedCandidates.length > 0) {
        blockedCount++;
        if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'BLOCKED',
          conclusion: 'RISK',
          rejectReason: 'DEGRADATION_BLOCKED',
          parsedSpec: spec,
          rejectedCandidates,
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: `存在同阻值基础库候选，但均触发防降级拦截（${Array.from(new Set(rejectedCandidates.flatMap((r) => r.reasons))).join(', ')}），拒绝替换。`,
        });
      } else {
        noMatchCount++;
        if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
        items.push({
          designator: label,
          uniqueId: c.uniqueId,
          currentLcscId: rawLcsc,
          currentPartNumber: c.partNumber,
          currentLibraryTier: tier,
          action: 'NO_MATCH',
          conclusion: 'RISK',
          rejectReason: 'NO_CATALOG_MATCH',
          parsedSpec: spec,
          currentUnitPriceCny: currentMarket.unitPriceCny,
          currentPriceStatus: currentMarket.priceStatus,
          currentStockQty: currentMarket.stockQty,
          currentStockStatus: currentMarket.stockStatus,
          reason: `内置核验基础库与外部映射中未找到 ${parsedOhms}Ω ${pkg} 的无损基础库候选。`,
        });
      }
      continue;
    }

    // Capacitor path
    const nominalUf = parseCapacitanceUf(c);
    const ratedVoltageV = extractCapacitorRatedVoltage(c);
    const dielectric = parseCapacitorDielectric(c);
    const tolerancePct = parseCapacitorTolerancePct(c);
    const spec: ParsedPassiveSpec = {
      category: 'capacitor',
      package: pkg,
      nominalUf,
      tolerancePct,
      ratedVoltageV,
      dielectric,
    };
    const missingParams: string[] = [];
    if (!pkg) missingParams.push('package');
    if (nominalUf === null) missingParams.push('capacitanceUf');
    if (ratedVoltageV === null) missingParams.push('ratedVoltageV');
    if (!dielectric) missingParams.push('dielectric');
    if (tolerancePct === null) missingParams.push('tolerancePct');

    if (missingParams.length > 0) {
      unknownCount++;
      if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'UNKNOWN',
        conclusion: 'UNKNOWN',
        rejectReason: 'MISSING_CRITICAL_PARAMS',
        missingParams,
        parsedSpec: spec,
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `关键参数缺失（${missingParams.join(', ')}），标记 UNKNOWN 并禁止盲替。`,
      });
      continue;
    }

    const sameValueCandidates = catalog.filter(
      (e) =>
        e.category === 'capacitor' &&
        e.lcscId !== normLcsc &&
        typeof e.nominalUf === 'number' &&
        sameNominalValue(e.nominalUf, nominalUf!),
    );
    const lossless: BasicCatalogEntry[] = [];
    const rejectedCandidates: RejectedCandidateDetail[] = [];
    for (const cand of sameValueCandidates) {
      const deg = evaluateCandidateDegradation(spec, cand);
      if (deg.length === 0) lossless.push(cand);
      else rejectedCandidates.push({ lcscId: cand.lcscId, partNumber: cand.partNumber, reasons: deg });
    }

    if (lossless.length > 0) {
      const best = pickBestCandidate(spec, lossless);
      const candMarket = resolveMarketFields(best.lcscId, overlay, best);
      replaceableComponentCount++;
      if (tier === 'extended') replaceableExtendedPartKeys.add(partKey);
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'REPLACEABLE',
        conclusion: 'PASS',
        parsedSpec: spec,
        candidate: {
          lcscId: best.lcscId,
          partNumber: best.partNumber,
          package: best.package,
          valueDisplay: best.valueDisplay,
          tolerancePct: best.tolerancePct,
          ratedVoltageV: best.ratedVoltageV,
          dielectric: best.dielectric,
          source: best.source,
          unitPriceCny: candMarket.unitPriceCny,
          priceStatus: candMarket.priceStatus,
          stockQty: candMarket.stockQty,
          stockStatus: candMarket.stockStatus,
        },
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `命中立创基础库无损平替 ${best.lcscId}（${best.partNumber}，${best.package} ${best.valueDisplay} ${best.ratedVoltageV}V ${best.dielectric} ±${best.tolerancePct}%）；价格状态=${candMarket.priceStatus}，库存状态=${candMarket.stockStatus}。`,
      });
    } else if (rejectedCandidates.length > 0) {
      blockedCount++;
      if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'BLOCKED',
        conclusion: 'RISK',
        rejectReason: 'DEGRADATION_BLOCKED',
        parsedSpec: spec,
        rejectedCandidates,
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `存在同容值基础库候选，但均触发防降级拦截（${Array.from(new Set(rejectedCandidates.flatMap((r) => r.reasons))).join(', ')}），拒绝替换。`,
      });
    } else {
      noMatchCount++;
      if (tier === 'extended') nonReplaceableExtendedPartKeys.add(partKey);
      items.push({
        designator: label,
        uniqueId: c.uniqueId,
        currentLcscId: rawLcsc,
        currentPartNumber: c.partNumber,
        currentLibraryTier: tier,
        action: 'NO_MATCH',
        conclusion: 'RISK',
        rejectReason: 'NO_CATALOG_MATCH',
        parsedSpec: spec,
        currentUnitPriceCny: currentMarket.unitPriceCny,
        currentPriceStatus: currentMarket.priceStatus,
        currentStockQty: currentMarket.stockQty,
        currentStockStatus: currentMarket.stockStatus,
        reason: `内置核验基础库与外部映射中未找到 ${nominalUf}uF ${pkg} 的无损基础库候选。`,
      });
    }
  }

  // An extended LCSC part number is eliminated only if every occurrence on the board is replaceable.
  let eliminatedExtendedPartCount = 0;
  for (const key of replaceableExtendedPartKeys) {
    if (!nonReplaceableExtendedPartKeys.has(key)) eliminatedExtendedPartCount++;
  }

  const feePerPart = overlay?.extendedFeederFeeCny;
  const hasFee = typeof feePerPart === 'number' && Number.isFinite(feePerPart) && feePerPart >= 0;
  const estimatedFeeSavingCny = hasFee ? Number((eliminatedExtendedPartCount * feePerPart).toFixed(2)) : null;
  const feeSavingStatus: MarketFieldStatus = hasFee ? 'KNOWN' : 'UNKNOWN';

  const marketChecked = items.filter((i) => i.action === 'REPLACEABLE');
  const knownPrices = marketChecked.filter((i) => i.candidate?.priceStatus === 'KNOWN').length;
  const knownStocks = marketChecked.filter((i) => i.candidate?.stockStatus === 'KNOWN').length;
  const priceDataStatus: 'KNOWN' | 'PARTIAL' | 'UNKNOWN' =
    marketChecked.length === 0 || knownPrices === 0
      ? 'UNKNOWN'
      : knownPrices === marketChecked.length
        ? 'KNOWN'
        : 'PARTIAL';
  const stockDataStatus: 'KNOWN' | 'PARTIAL' | 'UNKNOWN' =
    marketChecked.length === 0 || knownStocks === 0
      ? 'UNKNOWN'
      : knownStocks === marketChecked.length
        ? 'KNOWN'
        : 'PARTIAL';

  const overallConclusion: CheckConclusion = items.some((i) => i.conclusion === 'FAIL')
    ? 'FAIL'
    : items.some((i) => i.conclusion === 'RISK')
      ? 'RISK'
      : items.some((i) => i.conclusion === 'UNKNOWN')
        ? 'UNKNOWN'
        : items.some((i) => i.conclusion === 'PASS')
          ? 'PASS'
          : 'NOT_APPLICABLE';

  const builtinEntries = catalog.filter((e) => e.source === 'builtin_verified').length;
  const externalEntriesAccepted = catalog.length - builtinEntries;

  return {
    projectName: snapshot.projectName,
    externalTables: combinedTables(snapshot),
    catalogSourceSummary: {
      builtinEntries,
      externalEntriesAccepted,
      externalEntriesRejected: rejectedExternalIds,
    },
    items,
    summary: {
      totalComponents: snapshot.components.length,
      populatedComponents,
      extendedPassiveCount,
      replaceableComponentCount,
      eliminatedExtendedPartCount,
      keepBasicCount,
      blockedCount,
      unknownCount,
      noMatchCount,
      skippedDnpCount,
      estimatedFeeSavingCny,
      feeSavingStatus,
      priceDataStatus,
      stockDataStatus,
      overallConclusion,
    },
  };
}
