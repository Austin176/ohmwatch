// SPDX-License-Identifier: AGPL-3.0-only
import { VERIFIED_BASIC_PASSIVE_CATALOG } from '../fixer/passiveCatalog.ts';

export type SmtLibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';
export type PassiveCatalogCategory = 'resistor' | 'capacitor';
export type CapacitorDielectric = 'C0G' | 'NP0' | 'X7R' | 'X7S' | 'X6S' | 'X5R' | 'Y5V' | 'Z5U';
export type CatalogSource = 'builtin_verified' | 'external_mapping';

export interface BasicCatalogEntry {
  readonly lcscId: string;
  readonly category: PassiveCatalogCategory;
  readonly package: string;
  readonly partNumber: string;
  readonly valueDisplay: string;
  readonly nominalOhms?: number;
  readonly nominalUf?: number;
  /** Tolerance in percent (e.g. 1 for ±1%, 10 for ±10%). Smaller is stricter. */
  readonly tolerancePct: number;
  readonly ratedVoltageV: number;
  readonly ratedPowerW?: number;
  readonly dielectric?: CapacitorDielectric;
  readonly libraryTier: 'basic';
  readonly source: CatalogSource;
  /** Caller-supplied only. Never fabricated by built-in tables. */
  readonly unitPriceCny?: number;
  /** Caller-supplied only. Never fabricated by built-in tables. */
  readonly stockQty?: number;
}

export interface ExternalPartMarketInfo {
  readonly unitPriceCny?: number;
  readonly stockQty?: number;
  readonly libraryTier?: SmtLibraryTier;
  readonly source?: string;
}

export interface ExternalCatalogOverlay {
  readonly entries?: readonly BasicCatalogEntry[];
  readonly marketByLcscId?: Readonly<Record<string, ExternalPartMarketInfo>>;
  /** Caller-supplied SMT extended-library feeder fee per unique extended part (CNY). Never defaulted or fabricated. */
  readonly extendedFeederFeeCny?: number;
}

/** Dielectric quality hierarchy: C0G/NP0 > X7R > X7S > X6S > X5R > Y5V/Z5U. */
export const DIELECTRIC_QUALITY_RANK: Readonly<Record<CapacitorDielectric, number>> = {
  C0G: 50,
  NP0: 50,
  X7R: 40,
  X7S: 35,
  X6S: 32,
  X5R: 30,
  Y5V: 10,
  Z5U: 10,
};

const PSEUDO_LCSC_ID_RE = /^C99/i;
const SMD_PACKAGE_RE = /(?:^|[\s_\-/(]|[RC])(0201|0402|0603|0805|1206|1210|2010|2512)(?=$|[\s_\-/)]|[A-Z])/i;

// Nominal equality absorbs floating point conversion noise, never tolerance bands.
export function sameNominalValue(a: number, b: number): boolean {
  if (a === b) return true;
  const maxAbs = Math.max(Math.abs(a), Math.abs(b));
  return maxAbs > 0 && Math.abs(a - b) / maxAbs <= 4 * Number.EPSILON;
}

export function normalizeLcscId(raw?: string): string | null {
  const trimmed = raw?.trim().toUpperCase();
  if (!trimmed) return null;
  return /^C\d+$/i.test(trimmed) ? trimmed : null;
}

/** EasyEDA/LCSC C99* IDs are private/placeholder/pseudo IDs and must never be treated as valid standard parts. */
export function isPseudoLcscId(raw?: string): boolean {
  const trimmed = raw?.trim();
  return Boolean(trimmed && PSEUDO_LCSC_ID_RE.test(trimmed));
}

export function normalizeSmdPackage(raw?: string): string | null {
  if (!raw) return null;
  const m = raw.match(SMD_PACKAGE_RE);
  return m ? m[1] : null;
}

export function normalizeDielectric(raw?: string): CapacitorDielectric | null {
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (/\b(?:C0G|COG)\b/.test(upper)) return 'C0G';
  if (/\b(?:NP0|NPO)\b/.test(upper)) return 'NP0';
  if (/\bX7R\b/.test(upper)) return 'X7R';
  if (/\bX7S\b/.test(upper)) return 'X7S';
  if (/\bX6S\b/.test(upper)) return 'X6S';
  if (/\bX5R\b/.test(upper)) return 'X5R';
  if (/\bY5V\b/.test(upper)) return 'Y5V';
  if (/\bZ5U\b/.test(upper)) return 'Z5U';
  return null;
}

export function isDielectricNonDegrading(
  candidate: CapacitorDielectric,
  required: CapacitorDielectric,
): boolean {
  return DIELECTRIC_QUALITY_RANK[candidate] >= DIELECTRIC_QUALITY_RANK[required];
}

const mkRes = (
  pkg: string,
  lcscId: string,
  partNumber: string,
  valueDisplay: string,
  nominalOhms: number,
  ratedPowerW: number,
  ratedVoltageV: number,
  tolerancePct = 1,
): BasicCatalogEntry => ({
  lcscId,
  category: 'resistor',
  package: pkg,
  partNumber,
  valueDisplay,
  nominalOhms,
  tolerancePct,
  ratedVoltageV,
  ratedPowerW,
  libraryTier: 'basic',
  source: 'builtin_verified',
});

const mkCap = (
  pkg: string,
  lcscId: string,
  partNumber: string,
  valueDisplay: string,
  nominalUf: number,
  ratedVoltageV: number,
  dielectric: CapacitorDielectric,
  tolerancePct: number,
): BasicCatalogEntry => ({
  lcscId,
  category: 'capacitor',
  package: pkg,
  partNumber,
  valueDisplay,
  nominalUf,
  tolerancePct,
  ratedVoltageV,
  dielectric,
  libraryTier: 'basic',
  source: 'builtin_verified',
});

const fixer0402 = VERIFIED_BASIC_PASSIVE_CATALOG['0402'];
const fixer0603 = VERIFIED_BASIC_PASSIVE_CATALOG['0603'];
const fixer0805 = VERIFIED_BASIC_PASSIVE_CATALOG['0805'];

/**
 * Built-in verified JLCPCB/LCSC SMT Basic Library passive table.
 * Intentionally omits unitPriceCny and stockQty so offline runs never fabricate live market data.
 */
export const BUILTIN_VERIFIED_BASIC_CATALOG: readonly BasicCatalogEntry[] = Object.freeze([
  // 0402 Resistors (±1%, 62.5mW, 50V)
  mkRes('0402', 'C25076', '0402WGF1000TCE', '100Ω', 100, 0.0625, 50),
  mkRes('0402', 'C25104', '0402WGF3300TCE', '330Ω', 330, 0.0625, 50),
  mkRes('0402', 'C11702', '0402WGF1001TCE', '1kΩ', 1_000, 0.0625, 50),
  mkRes('0402', fixer0402.res_2k2.lcscId, fixer0402.res_2k2.partNumber, '2.2kΩ', 2_200, 0.0625, 50),
  mkRes('0402', fixer0402.res_4k7.lcscId, fixer0402.res_4k7.partNumber, '4.7kΩ', 4_700, 0.0625, 50),
  mkRes('0402', fixer0402.res_5k1.lcscId, fixer0402.res_5k1.partNumber, '5.1kΩ', 5_100, 0.0625, 50),
  mkRes('0402', fixer0402.res_10k.lcscId, fixer0402.res_10k.partNumber, '10kΩ', 10_000, 0.0625, 50),
  mkRes('0402', 'C25792', '0402WGF4702TCE', '47kΩ', 47_000, 0.0625, 50),
  mkRes('0402', 'C25741', '0402WGF1003TCE', '100kΩ', 100_000, 0.0625, 50),

  // 0603 Resistors (±1%, 100mW, 75V)
  mkRes('0603', 'C22775', '0603WAF1000T5E', '100Ω', 100, 0.1, 75),
  mkRes('0603', 'C23138', '0603WAF3300T5E', '330Ω', 330, 0.1, 75),
  mkRes('0603', 'C21190', '0603WAF1001T5E', '1kΩ', 1_000, 0.1, 75),
  mkRes('0603', fixer0603.res_2k2.lcscId, fixer0603.res_2k2.partNumber, '2.2kΩ', 2_200, 0.1, 75),
  mkRes('0603', fixer0603.res_4k7.lcscId, fixer0603.res_4k7.partNumber, '4.7kΩ', 4_700, 0.1, 75),
  mkRes('0603', fixer0603.res_5k1.lcscId, fixer0603.res_5k1.partNumber, '5.1kΩ', 5_100, 0.1, 75),
  mkRes('0603', fixer0603.res_10k.lcscId, fixer0603.res_10k.partNumber, '10kΩ', 10_000, 0.1, 75),
  mkRes('0603', 'C25819', '0603WAF4702T5E', '47kΩ', 47_000, 0.1, 75),
  mkRes('0603', 'C25803', '0603WAF1003T5E', '100kΩ', 100_000, 0.1, 75),

  // 0805 Resistors (±1%, 125mW, 150V)
  mkRes('0805', 'C17408', '0805W8F1000T5E', '100Ω', 100, 0.125, 150),
  mkRes('0805', 'C17630', '0805W8F3300T5E', '330Ω', 330, 0.125, 150),
  mkRes('0805', 'C17513', '0805W8F1001T5E', '1kΩ', 1_000, 0.125, 150),
  mkRes('0805', fixer0805.res_2k2.lcscId, fixer0805.res_2k2.partNumber, '2.2kΩ', 2_200, 0.125, 150),
  mkRes('0805', fixer0805.res_4k7.lcscId, fixer0805.res_4k7.partNumber, '4.7kΩ', 4_700, 0.125, 150),
  mkRes('0805', fixer0805.res_5k1.lcscId, fixer0805.res_5k1.partNumber, '5.1kΩ', 5_100, 0.125, 150),
  mkRes('0805', fixer0805.res_10k.lcscId, '0805W8F1002T5E', '10kΩ', 10_000, 0.125, 150),
  mkRes('0805', 'C17713', '0805W8F4702T5E', '47kΩ', 47_000, 0.125, 150),
  mkRes('0805', 'C17407', '0805W8F1003T5E', '100kΩ', 100_000, 0.125, 150),

  // 0402 MLCC Capacitors
  mkCap('0402', 'C1555', 'CL05C220JB5NNNC', '22pF', 0.000022, 50, 'C0G', 5),
  mkCap('0402', 'C1523', 'CL05B103KB5NNNC', '10nF', 0.01, 50, 'X7R', 10),
  mkCap('0402', fixer0402.cap_100n.lcscId, fixer0402.cap_100n.partNumber, '100nF', 0.1, 16, 'X7R', 10),
  mkCap('0402', 'C52923', 'CL05A105KA5NQNC', '1uF', 1, 25, 'X5R', 10),
  mkCap('0402', 'C15525', 'CL05A106MP5NUNC', '10uF', 10, 10, 'X5R', 20),

  // 0603 MLCC Capacitors
  mkCap('0603', 'C1653', 'CL10C220JB8NNNC', '22pF', 0.000022, 50, 'C0G', 5),
  mkCap('0603', 'C57112', 'CL10B103KB8NNNC', '10nF', 0.01, 50, 'X7R', 10),
  mkCap('0603', fixer0603.cap_100n.lcscId, fixer0603.cap_100n.partNumber, '100nF', 0.1, 50, 'X7R', 10),
  mkCap('0603', 'C15849', 'CL10A105KB8NNNC', '1uF', 1, 50, 'X5R', 10),
  mkCap('0603', 'C19702', 'CL10A106KP8NNNC', '10uF', 10, 10, 'X5R', 10),
  mkCap('0603', 'C96446', 'CL10A106MA8NRNC', '10uF', 10, 25, 'X5R', 20),

  // 0805 MLCC Capacitors
  mkCap('0805', 'C1804', 'CL21C220JBANNNC', '22pF', 0.000022, 50, 'C0G', 5),
  mkCap('0805', fixer0805.cap_100n.lcscId, fixer0805.cap_100n.partNumber, '100nF', 0.1, 50, 'X7R', 10),
  mkCap('0805', 'C28323', 'CL21B105KBFNNNE', '1uF', 1, 50, 'X7R', 10),
  mkCap('0805', 'C15850', 'CL21A106KAYNNNE', '10uF', 10, 25, 'X5R', 10),
]);

function isValidCatalogEntry(entry: BasicCatalogEntry): boolean {
  const id = normalizeLcscId(entry.lcscId);
  if (!id || isPseudoLcscId(id)) return false;
  if (entry.libraryTier !== 'basic') return false;
  if (!normalizeSmdPackage(entry.package)) return false;
  if (!Number.isFinite(entry.tolerancePct) || entry.tolerancePct <= 0 || entry.tolerancePct > 50) return false;
  if (!Number.isFinite(entry.ratedVoltageV) || entry.ratedVoltageV <= 0) return false;
  if (entry.category === 'resistor') {
    return (
      typeof entry.nominalOhms === 'number' &&
      Number.isFinite(entry.nominalOhms) &&
      entry.nominalOhms >= 1 &&
      typeof entry.ratedPowerW === 'number' &&
      Number.isFinite(entry.ratedPowerW) &&
      entry.ratedPowerW > 0
    );
  }
  if (entry.category === 'capacitor') {
    return (
      typeof entry.nominalUf === 'number' &&
      Number.isFinite(entry.nominalUf) &&
      entry.nominalUf > 0 &&
      entry.dielectric !== undefined &&
      DIELECTRIC_QUALITY_RANK[entry.dielectric] !== undefined
    );
  }
  return false;
}

/**
 * Merge built-in verified basic catalog with optional caller-supplied external entries.
 * Invalid, non-basic, <1Ω resistor, or C99* pseudo-ID external entries are rejected.
 */
export function resolveBasicCatalog(
  overlay?: ExternalCatalogOverlay,
): { entries: BasicCatalogEntry[]; rejectedExternalIds: string[] } {
  const byId = new Map<string, BasicCatalogEntry>();
  for (const e of BUILTIN_VERIFIED_BASIC_CATALOG) {
    byId.set(e.lcscId, e);
  }
  const rejectedExternalIds: string[] = [];
  for (const raw of overlay?.entries ?? []) {
    if (!isValidCatalogEntry(raw)) {
      rejectedExternalIds.push(raw.lcscId || raw.partNumber || 'INVALID_ENTRY');
      continue;
    }
    const id = normalizeLcscId(raw.lcscId)!;
    const pkg = normalizeSmdPackage(raw.package)!;
    byId.set(id, {
      ...raw,
      lcscId: id,
      package: pkg,
      source: 'external_mapping',
    });
  }
  return { entries: Array.from(byId.values()), rejectedExternalIds };
}
