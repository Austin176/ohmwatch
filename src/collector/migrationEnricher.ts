// SPDX-License-Identifier: AGPL-3.0-only
import { parsePassiveValue } from '../analyzer/netParsers.ts';
import type { ProjectComponent, ProjectSnapshot, ResistorArrayChannel } from './lcedaCollector.ts';

const TEMPLATE_RE = /^=\{([^{}]+)\}$/;
const HEX_UUID_RE = /^[0-9a-f]{16,32}$/i;
const DNP_RE = /^(?:DNP|DNI|DNL|NM|NO\s*FIT|DO\s*NOT\s*(?:POPULATE|INSTALL|STUFF)|不贴|不装)$/i;
const RESISTOR_ARRAY_DES_RE = /^R(?:N|P|A)(?:\d+|\?|_|$)/i;
const RESISTOR_ARRAY_HINT_RE = /(?:res(?:istor)?[-_ ]?(?:array|net(?:work)?|pack)|r[-_ ]?(?:array|pack|network)|yc1[26]4|cn3[45]|cay1[67]|exb[-_ ]?[23]8|4\s*[x*×]\s*0[468]0[235]|0[468]0[235]\s*[x*×]\s*[48]|排阻)/i;
const DUAL_INLINE_ARRAY_PKG_RE = /(?:yc1[26]4|cn3[45]|cay1[67]|exb[-_ ]?[23]8|r[-_ ]?array[-_ ]?(?:convex|concave)[-_ ]?[48]x|r[-_ ]?pack0?[48]|res[-_ ]?array[-_ ]?smd[-_ ]?(?:8|16)p|[48]\s*[x*×]\s*0[468]0[235]|0[468]0[235]\s*[x*×]\s*[48]|rp4|排阻)/i;
const KICAD_LIB_FOOTPRINT_RE = /^([A-Za-z][A-Za-z0-9_.+-]{1,60}):([^:\s].*)$/;
const RANGE_OR_ALT_RE = /[~～]|\b\d+(?:\.\d+)?\s*[pnumµμkKMG]?(?:[fFhH]|Ω|ohm|r)\s*(?:[-–—/]|to)\s*\d+(?:\.\d+)?\s*[pnumµμkKMG]?(?:[fFhH]|Ω|ohm|r)/i;

const FOOTPRINT_FALLBACK_KEYS = [
  'Footprint', 'Supplier Footprint', 'FootprintName', 'Footprint Name',
  'PCB Footprint', 'Package', 'KiCad Footprint', 'KiCad_Footprint',
  'Altium Footprint', 'Altium_Footprint', 'EAGLE Package', 'EAGLE_Package',
  '3D Model Title',
];

const HIDDEN_PIN_MAP_KEYS = ['Hidden Pins', 'HiddenPins', 'Power Pins', 'PowerPins', 'PinMap', 'Pin Names'];

function lookupAttrCaseInsensitive(
  map: ReadonlyMap<string, string | null> | undefined,
  key: string,
): string | undefined {
  if (!map) return undefined;
  const direct = map.get(key);
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const lower = key.trim().toLowerCase();
  for (const [k, v] of map.entries()) {
    if (k.trim().toLowerCase() === lower && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function isTemplateExpression(value: string | null | undefined): boolean {
  return typeof value === 'string' && TEMPLATE_RE.test(value.trim());
}

/**
 * Resolves EasyEDA/Altium/KiCad/EAGLE `={AttrKey}` template expressions against
 * placement attributes first, then optional device attributes, with cycle protection.
 */
export function resolveAttributeTemplate(
  rawValue: string | null | undefined,
  placement: ReadonlyMap<string, string | null>,
  device?: ReadonlyMap<string, string>,
  options?: { allowDeviceFallback?: boolean },
): string | undefined {
  if (!rawValue) return undefined;
  let current = rawValue.trim();
  const allowDevice = options?.allowDeviceFallback !== false;
  const visited = new Set<string>();
  for (let depth = 0; depth < 4; depth++) {
    const match = TEMPLATE_RE.exec(current);
    if (!match) return current || undefined;
    const refKey = match[1]!.trim();
    const normKey = refKey.toLowerCase();
    if (!refKey || visited.has(normKey)) return undefined;
    visited.add(normKey);
    const next =
      lookupAttrCaseInsensitive(placement, refKey) ??
      (allowDevice ? lookupAttrCaseInsensitive(device, refKey) : undefined);
    if (!next) return undefined;
    current = next.trim();
  }
  return isTemplateExpression(current) ? undefined : (current || undefined);
}

function inferPassiveKind(
  designator: string,
  pinCount: number,
  placement?: ReadonlyMap<string, string | null>,
  device?: ReadonlyMap<string, string>,
): { kind: 'R' | 'C' | 'L' | null; isResistorArray: boolean } {
  const des = designator.trim();
  const hintText = [
    placement?.get('Name'),
    placement?.get('DeviceName'),
    placement?.get('Footprint'),
    device?.get('Name'),
    device?.get('__title'),
    device?.get('Footprint'),
  ].filter(Boolean).join(' ');
  const isResArray =
    RESISTOR_ARRAY_DES_RE.test(des) ||
    (pinCount >= 4 && pinCount <= 16 && RESISTOR_ARRAY_HINT_RE.test(hintText));
  if (isResArray) return { kind: 'R', isResistorArray: true };
  if (pinCount === 2) {
    if (/^R(?:\d|\?|_)/i.test(des)) return { kind: 'R', isResistorArray: false };
    if (/^C(?:\d|\?|_)/i.test(des)) return { kind: 'C', isResistorArray: false };
    if (/^(?:L|FB)(?:\d|\?|_)/i.test(des)) return { kind: 'L', isResistorArray: false };
  }
  return { kind: null, isResistorArray: false };
}

function extractSingleCapacitorVoltage(raw: string): string | undefined {
  const s = raw.trim();
  if (!s || /[~～]|\d+(?:\.\d+)?\s*[vV]\s*[-–—/]\s*\d+(?:\.\d+)?\s*[vV]/.test(s)) return undefined;
  const matches = [...s.matchAll(/(?:^|[\s_,;:/(|-])(\d+(?:\.\d+)?)\s*([vV](?:DC)?)(?=$|[\s_,;:/)|%±-])/g)];
  const distinct = [...new Set(matches.map((m) => `${m[1]}V`))];
  if (distinct.length !== 1) return undefined;
  const numeric = Number(matches[0]![1]);
  if (!Number.isFinite(numeric) || numeric < 1 || numeric > 10000) return undefined;
  return distinct[0];
}

function extractSinglePassiveToken(kind: 'R' | 'C' | 'L', raw: string, isResistorArray: boolean): string | undefined {
  const s = raw.trim();
  if (!s || s.length > 128 || /[\r\n]/.test(s) || isTemplateExpression(s) || RANGE_OR_ALT_RE.test(s)) {
    return undefined;
  }

  // Handle resistor array shorthand such as "4x10k", "10k*4", "4X33R", "8x100Ω".
  if (kind === 'R' && isResistorArray) {
    const arrPrefix = /(?:^|[\s_,;:/(-])(?:[248])\s*[x*×]\s*([0-9]+(?:\.[0-9]+)?\s*(?:[kKmM]|Meg)?(?:Ω|ohm|R)?|[0-9]+[kKmMrR][0-9]+)(?=$|[\s_,;:/)|%±-])/i.exec(s);
    const arrSuffix = /(?:^|[\s_,;:/(-])([0-9]+(?:\.[0-9]+)?\s*(?:[kKmM]|Meg)?(?:Ω|ohm|R)?|[0-9]+[kKmMrR][0-9]+)\s*[x*×]\s*(?:[248])(?=$|[\s_,;:/)|%±-])/i.exec(s);
    const tok = (arrPrefix?.[1] ?? arrSuffix?.[1])?.trim();
    if (tok && parsePassiveValue('R', tok)) return tok;
  }

  // Direct strict passive value (e.g. "10k", "4k7", "100nF 16V", "4.7uH ±10%", "104").
  // For resistors coming from Comment/Name/DeviceName, refuse bare package codes like "0603", "0402", "0805", "1206"
  // or bare unmarked integers (other than "0"); require an explicit electrical unit (Ω/ohm/R/k/M).
  const isBareNumeric = /^\d+(?:\.\d+)?$/.test(s);
  const allowDirect = kind !== 'R' || !isBareNumeric || s === '0';
  if (allowDirect && parsePassiveValue(kind, s)) {
    // Strip trailing voltage/tolerance when returning a clean value if present in Comment/Name,
    // or keep simple nominal token so downstream parsePassiveValue succeeds immediately.
    const cleaned = s
      .replace(/(?:\s*±\s*|\s+\+\/-\s*|\s+)\d+(?:\.\d+)?\s*%$/i, '')
      .trim()
      .replace(/(?:\s*\/\s*|\s+)\d+(?:\.\d+)?\s*(?:[vV](?:DC)?|m?W)$/i, '')
      .trim();
    if (parsePassiveValue(kind, cleaned)) return cleaned;
    return s;
  }

  // Structured migration strings like "0603_10k_1%", "C_0603_100nF_25V_X7R", "R_0402_4.7K", "100nF 16V X7R".
  // Reject bare numbers (package sizes like 0603, 0402, 1608) by requiring explicit electrical units.
  const tokenRegex =
    kind === 'R'
      ? /(?:^|[\s_,;:/(|-])(\d+(?:\.\d+)?\s*(?:mΩ|MΩ|kΩ|KΩ|Ω|ohm|ohms|[kK][ΩωrR]?|[Mm][Ee][Gg]Ω?|[rR])|\d+[kKmMrR]\d+|[rR]\d+)(?=$|[\s_,;:/)|%±-])/g
      : kind === 'C'
        ? /(?:^|[\s_,;:/(|-])(\d+(?:\.\d+)?\s*[pnuµμm][fF])(?=$|[\s_,;:/)|%±-])/g
        : /(?:^|[\s_,;:/(|-])(\d+(?:\.\d+)?\s*[pnuµμm][hH])(?=$|[\s_,;:/)|%±-])/g;

  const found: Array<{ token: string; si: number }> = [];
  for (const m of s.matchAll(tokenRegex)) {
    const candidate = m[1]!.trim();
    const parsed = parsePassiveValue(kind, candidate);
    if (parsed) found.push({ token: candidate, si: parsed.si });
  }
  if (!found.length) return undefined;
  const distinctSi = new Set(found.map((f) => Number(f.si.toPrecision(6))));
  if (distinctSi.size !== 1) return undefined;
  return found[0]!.token;
}

/**
 * Lossless passive value & rated-voltage fallback for KiCad / EAGLE / Altium migrated parts
 * whose parameters landed in `Comment`, `Name`, `DeviceName`, or `={...}` template expressions.
 * Never call this to overwrite an already-valid explicit `Value`.
 */
export function extractPassiveValueFallback(
  designator: string,
  pinCount: number,
  placement: ReadonlyMap<string, string | null>,
  device?: ReadonlyMap<string, string>,
): { value?: string; ratedVoltage?: string } {
  const { kind, isResistorArray } = inferPassiveKind(designator, pinCount, placement, device);
  if (!kind) return {};

  const desLower = designator.trim().toLowerCase();
  const candidates: Array<{ source: string; raw: string; allowDnp: boolean }> = [];
  const pushCandidate = (source: string, raw: string | undefined, allowDnp: boolean) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === desLower) return;
    const resolved = isTemplateExpression(trimmed)
      ? resolveAttributeTemplate(trimmed, placement, device)
      : trimmed;
    if (resolved && resolved.toLowerCase() !== desLower) {
      candidates.push({ source, raw: resolved, allowDnp });
    }
  };

  // 1. If Value itself is a template like `={Comment}` / `={Name}` / `={DeviceName}`, resolve it first.
  const rawPlacedVal = placement.get('Value');
  if (isTemplateExpression(rawPlacedVal)) {
    pushCandidate('ValueTemplate', rawPlacedVal ?? undefined, true);
  }
  const rawDevVal = device?.get('Value');
  if (isTemplateExpression(rawDevVal)) {
    pushCandidate('DeviceValueTemplate', rawDevVal, false);
  }

  // 2. Placement Comment -> Name -> DeviceName, then Device Comment -> Name -> DeviceName.
  pushCandidate('Placement.Comment', lookupAttrCaseInsensitive(placement, 'Comment'), true);
  pushCandidate('Placement.Name', lookupAttrCaseInsensitive(placement, 'Name'), false);
  pushCandidate('Placement.DeviceName', lookupAttrCaseInsensitive(placement, 'DeviceName'), false);
  pushCandidate('Device.Comment', lookupAttrCaseInsensitive(device, 'Comment'), false);
  pushCandidate('Device.Name', lookupAttrCaseInsensitive(device, 'Name'), false);
  pushCandidate('Device.DeviceName', lookupAttrCaseInsensitive(device, 'DeviceName'), false);

  let value: string | undefined;
  let ratedVoltage: string | undefined;

  for (const c of candidates) {
    if (!value) {
      if (c.allowDnp && DNP_RE.test(c.raw)) {
        value = c.raw;
      } else {
        const extracted = extractSinglePassiveToken(kind, c.raw, isResistorArray);
        if (extracted) value = extracted;
      }
    }
    if (kind === 'C' && !ratedVoltage) {
      ratedVoltage = extractSingleCapacitorVoltage(c.raw);
    }
    if (value && (kind !== 'C' || ratedVoltage)) break;
  }

  return {
    ...(value ? { value } : {}),
    ...(ratedVoltage ? { ratedVoltage } : {}),
  };
}

/**
 * Recovers footprints from migrated KiCad/EAGLE/Altium attributes when missing or unresolved UUID,
 * and strips KiCad `Library:Footprint` prefixes while preserving the raw string in `libraryFootprint`.
 */
export function recoverMigratedFootprint(
  rawFootprint: string | undefined,
  placement?: ReadonlyMap<string, string | null>,
  device?: ReadonlyMap<string, string>,
  existingLibraryFootprint?: string,
): { footprint?: string; libraryFootprint?: string } {
  let fp = rawFootprint?.trim() ?? '';
  let libFp = existingLibraryFootprint?.trim() || undefined;

  if (isTemplateExpression(fp) && placement) {
    fp = resolveAttributeTemplate(fp, placement, device) ?? '';
  }

  if (!fp || HEX_UUID_RE.test(fp)) {
    if (libFp && !HEX_UUID_RE.test(libFp)) {
      fp = libFp;
    } else if (placement || device) {
      for (const key of FOOTPRINT_FALLBACK_KEYS) {
        const candidate =
          lookupAttrCaseInsensitive(placement, key) ??
          lookupAttrCaseInsensitive(device, key);
        if (!candidate || HEX_UUID_RE.test(candidate) || isTemplateExpression(candidate)) continue;
        fp = candidate;
        break;
      }
    }
  }

  if (!fp) return libFp ? { libraryFootprint: libFp } : {};

  // Strip KiCad "LibraryName:FootprintName" prefix (e.g. "Resistor_SMD:R_0603_1608Metric")
  // while preserving the raw library-qualified string in `libraryFootprint`.
  const kicadMatch = KICAD_LIB_FOOTPRINT_RE.exec(fp);
  if (kicadMatch) {
    const stripped = kicadMatch[2]!.trim();
    if (stripped) {
      if (!libFp) libFp = fp;
      fp = stripped;
    }
  }

  return {
    footprint: fp,
    ...(libFp ? { libraryFootprint: libFp } : {}),
  };
}

/**
 * Parses explicit hidden/power pin maps stored in component or device attributes by EDA importers
 * (e.g. `Hidden Pins: "14:VCC,7:GND"` or `Power Pins: "VCC=14;GND=7"` or JSON `{"14":"VCC"}`).
 * Never invents pin names from connected nets.
 */
export function parseHiddenPinMap(
  placement?: ReadonlyMap<string, string | null>,
  device?: ReadonlyMap<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  const addEntry = (pinNum: string, pinName: string) => {
    const num = pinNum.trim();
    const name = pinName.trim();
    if (!num || !name || num === name) return;
    if (!map.has(num)) map.set(num, name);
  };

  for (const source of [placement, device]) {
    if (!source) continue;
    for (const key of HIDDEN_PIN_MAP_KEYS) {
      const raw = lookupAttrCaseInsensitive(source, key);
      if (!raw) continue;
      if (raw.startsWith('{') && raw.endsWith('}')) {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' || typeof v === 'number') addEntry(k, String(v));
          }
          continue;
        } catch { /* fall through to delimited parser */ }
      }
      for (const token of raw.split(/[;,|\n]+/)) {
        const pair = token.trim();
        if (!pair) continue;
        const m = /^([^:=]+)\s*[:=]\s*([^:=]+)$/.exec(pair);
        if (!m) continue;
        const left = m[1]!.trim(), right = m[2]!.trim();
        // Support both "14=VCC" (pinNumber=pinName) and "VCC=14" (pinName=pinNumber).
        if (/^\d+$/.test(left) && !/^\d+$/.test(right)) addEntry(left, right);
        else if (/^\d+$/.test(right) && !/^\d+$/.test(left)) addEntry(right, left);
        else if (/^[A-Z]\d+$/i.test(left) && !/^[A-Z]\d+$/i.test(right)) addEntry(left, right);
        else addEntry(left, right);
      }
    }
  }
  return map;
}

/**
 * Recovers a hidden pin name strictly from symbol/component metadata when the visible pin name
 * is absent or identical to the pin number.
 */
export function recoverHiddenPinName(
  pin: { number: string; name: string },
  options?: {
    pinBody?: Record<string, unknown>;
    hiddenPinMap?: ReadonlyMap<string, string>;
  },
): string {
  const num = pin.number.trim();
  const cur = pin.name.trim();
  const hasMeaningfulName = Boolean(cur && cur !== num && !/^e\d+$/i.test(cur));
  if (hasMeaningfulName) return cur;

  const body = options?.pinBody;
  if (body) {
    for (const field of ['pinName', 'name', 'signal', 'hiddenName', 'displayName']) {
      const raw = body[field];
      if (typeof raw === 'string' && raw.trim() && raw.trim() !== num) {
        return raw.trim();
      }
    }
  }

  const mapped = num ? options?.hiddenPinMap?.get(num) : undefined;
  if (mapped && mapped !== num) return mapped;

  return cur || num;
}

function parseUnitSuffixIndex(partId: string): { prefix: string; index: number; isLetter: boolean } | null {
  const trimmed = partId.trim();
  if (!trimmed) return null;

  // Bare single digit or letter A..H
  if (/^([1-9]\d?)$/.test(trimmed)) {
    return { prefix: '', index: Number(trimmed), isLetter: false };
  }
  if (/^([A-H])$/i.test(trimmed)) {
    return { prefix: '', index: trimmed.toUpperCase().charCodeAt(0) - 64, isLetter: true };
  }

  // Suffixed ".1", "_2", ":3", "-4"
  const numMatch = /^(.*?)[.:_-]([1-9]\d?)$/.exec(trimmed);
  if (numMatch) {
    return { prefix: numMatch[1]!.trim(), index: Number(numMatch[2]!), isLetter: false };
  }

  // Suffixed ".A" .. ".H" or "_A" .. "_H"
  const letterMatch = /^(.*?)[.:_-]([A-H])$/i.exec(trimmed);
  if (letterMatch) {
    return {
      prefix: letterMatch[1]!.trim(),
      index: letterMatch[2]!.toUpperCase().charCodeAt(0) - 64,
      isLetter: true,
    };
  }

  return null;
}

/**
 * Fail-closed unit matcher for migrated multi-unit symbols (e.g. KiCad/Altium/EAGLE resistor arrays
 * where symbol sections use `.1/.2/.3/.4` and component instances use `.A/.B/.C/.D` or renamed prefix).
 * Returns `null` on any ambiguity or out-of-range index so existing `uncertainDesignators` guardrails
 * remain 100% intact.
 */
export function resolveMigratedUnitPins<T extends { partId: string }>(
  allPins: readonly T[],
  compPartId: string,
  designator: string,
): T[] | null {
  const unitIds = [...new Set(allPins.map((p) => p.partId.trim()).filter(Boolean))];
  if (unitIds.length < 2) return null;

  const compParsed = parseUnitSuffixIndex(compPartId);
  if (!compParsed) return null;

  // Build strict 1-to-1 index -> unitId table; abort if any symbol unit is unparseable or duplicated.
  const unitByIndex = new Map<number, { unitId: string; prefix: string; isLetter: boolean }>();
  for (const uid of unitIds) {
    const parsed = parseUnitSuffixIndex(uid);
    if (!parsed || unitByIndex.has(parsed.index)) return null;
    unitByIndex.set(parsed.index, { unitId: uid, prefix: parsed.prefix, isLetter: parsed.isLetter });
  }

  const target = unitByIndex.get(compParsed.index);
  if (!target) return null;

  // Allow resolution ONLY for genuine migration mismatches:
  // 1) Letter-vs-numeric unit convention mismatch on same prefix (e.g. "R_Pack04.B" vs "R_Pack04.2")
  // 2) Bare unit index ("2" or "B")
  // 3) Resistor array prefix rename across EDA migration (e.g. "RN1.2" vs "R_Network04.2")
  const samePrefix = compParsed.prefix.toLowerCase() === target.prefix.toLowerCase();
  const isResArray = RESISTOR_ARRAY_DES_RE.test(designator.trim());
  const conventionMismatch = samePrefix && compParsed.isLetter !== target.isLetter;
  const bareIndex = compParsed.prefix === '';
  const migratedResArrayPrefix = isResArray && !samePrefix;

  if (!conventionMismatch && !bareIndex && !migratedResArrayPrefix) {
    return null;
  }

  const matched = allPins.filter((p) => p.partId.trim() === target.unitId);
  return matched.length > 0 ? matched : null;
}

function canonicalResistorArrayBase(designator: string): { base: string; unitLabel?: string } | null {
  const des = designator.trim().toUpperCase();
  const splitMatch = /^(R(?:N|P|A)\d+)(?:[.:_-]?([A-H]|\d+))$/.exec(des);
  if (splitMatch) {
    return { base: splitMatch[1]!, unitLabel: splitMatch[2]! };
  }
  if (/^R(?:N|P|A)\d+$/.test(des)) {
    return { base: des };
  }
  return null;
}

function inferMonolithicArrayChannels(comp: ProjectComponent): ResistorArrayChannel[] | undefined {
  const n = comp.pins.length;
  if (n < 4 || n > 16 || n % 2 !== 0) return undefined;

  // 1. Explicit paired pin names: e.g. "1A"/"1B", "A1"/"B1", "R1.1"/"R1.2", "IN1"/"OUT1", "1_1"/"1_2"
  const pairGroups = new Map<string, Array<{ role: string; pin: ProjectComponent['pins'][number] }>>();
  let allNamedPairs = true;
  for (const pin of comp.pins) {
    const label = (pin.name || '').trim().toUpperCase();
    const m1 = /^(?:R)?(\d+)[._-]?([AB12]|IN|OUT)$/.exec(label);
    const m2 = /^([AB]|IN|OUT)[._-]?(\d+)$/.exec(label);
    if (m1) {
      const groupKey = m1[1]!;
      const arr = pairGroups.get(groupKey) ?? [];
      arr.push({ role: m1[2]!, pin });
      pairGroups.set(groupKey, arr);
    } else if (m2) {
      const groupKey = m2[2]!;
      const arr = pairGroups.get(groupKey) ?? [];
      arr.push({ role: m2[1]!, pin });
      pairGroups.set(groupKey, arr);
    } else {
      allNamedPairs = false;
      break;
    }
  }

  if (allNamedPairs && pairGroups.size === n / 2 && [...pairGroups.values()].every((g) => g.length === 2)) {
    return [...pairGroups.entries()]
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([idx, pair]) => {
        const sorted = [...pair].sort((x, y) => x.role.localeCompare(y.role));
        return {
          channel: `CH${idx}`,
          pinA: sorted[0]!.pin.number,
          pinB: sorted[1]!.pin.number,
          netA: sorted[0]!.pin.net,
          netB: sorted[1]!.pin.net,
        };
      });
  }

  // 2. Standard isolated dual-in-line SMD/DIP resistor array packages (YC164, CN34, R_Array_Convex_4x0603, etc.):
  // Opposite-pin channel layout: (1, N), (2, N-1), ..., (N/2, N/2+1).
  const hintText = `${comp.partNumber} ${comp.displayName} ${comp.footprint ?? ''} ${comp.libraryFootprint ?? ''}`;
  if (!DUAL_INLINE_ARRAY_PKG_RE.test(hintText)) return undefined;

  const byNum = new Map<number, ProjectComponent['pins'][number]>();
  for (const pin of comp.pins) {
    if (!/^\d+$/.test(pin.number.trim())) return undefined;
    const k = Number(pin.number.trim());
    if (k < 1 || k > n || byNum.has(k)) return undefined;
    byNum.set(k, pin);
  }
  if (byNum.size !== n) return undefined;

  const channels: ResistorArrayChannel[] = [];
  for (let i = 1; i <= n / 2; i++) {
    const a = byNum.get(i)!;
    const b = byNum.get(n - i + 1)!;
    channels.push({
      channel: `CH${i}`,
      pinA: a.number,
      pinB: b.number,
      netA: a.net,
      netB: b.net,
    });
  }
  return channels;
}

/**
 * Losslessly enriches resistor array multi-unit and monolithic channel mappings
 * without modifying original pins, designators, or weakening `uncertainDesignators`.
 */
export function enrichResistorArrayChannels(
  components: ProjectComponent[],
  uncertainDesignators?: readonly string[],
): ProjectComponent[] {
  const uncertain = new Set((uncertainDesignators ?? []).map((d) => d.trim().toUpperCase()));
  const result = components.map((c) => ({ ...c }));

  // Group multi-unit 2-pin resistor array units by canonical base designator (e.g. RN1, RN1A..RN1D, RN1.1..RN1.4).
  const splitGroups = new Map<string, Array<{ index: number; unitLabel: string }>>();
  for (let i = 0; i < result.length; i++) {
    const c = result[i]!;
    if (c.pins.length !== 2) continue;
    const desUpper = c.designator.trim().toUpperCase();
    if (uncertain.has(desUpper)) continue;
    const baseInfo = canonicalResistorArrayBase(c.designator);
    if (!baseInfo || uncertain.has(baseInfo.base)) continue;
    const arr = splitGroups.get(baseInfo.base) ?? [];
    arr.push({ index: i, unitLabel: baseInfo.unitLabel ?? String(arr.length + 1) });
    splitGroups.set(baseInfo.base, arr);
  }

  for (const [, units] of splitGroups.entries()) {
    if (units.length < 2) continue;
    const channels: ResistorArrayChannel[] = units.map((u, idx) => {
      const comp = result[u.index]!;
      return {
        channel: `CH${idx + 1}`,
        pinA: comp.pins[0]!.number,
        pinB: comp.pins[1]!.number,
        netA: comp.pins[0]!.net,
        netB: comp.pins[1]!.net,
        unitPartId: u.unitLabel,
      };
    });
    for (const u of units) {
      if (!result[u.index]!.resistorArrayChannels) {
        result[u.index]!.resistorArrayChannels = channels;
      }
    }
  }

  // Enrich single monolithic multi-pin resistor arrays (4..16 pins).
  for (let i = 0; i < result.length; i++) {
    const c = result[i]!;
    if (c.resistorArrayChannels || c.pins.length < 4) continue;
    const desUpper = c.designator.trim().toUpperCase();
    if (uncertain.has(desUpper)) continue;
    const hintText = `${c.partNumber} ${c.displayName} ${c.footprint ?? ''} ${c.libraryFootprint ?? ''}`;
    if (!RESISTOR_ARRAY_DES_RE.test(desUpper) && !RESISTOR_ARRAY_HINT_RE.test(hintText)) continue;
    const channels = inferMonolithicArrayChannels(c);
    if (channels?.length) {
      result[i] = { ...c, resistorArrayChannels: channels };
    }
  }

  return result;
}

function enrichSingleBoardSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  const uncertain = snapshot.uncertainDesignators;
  const enrichedComponents = snapshot.components.map((comp) => {
    let next = comp;

    // 1. Clean KiCad library-prefixed footprints losslessly (preserving libraryFootprint).
    if (next.footprint && KICAD_LIB_FOOTPRINT_RE.test(next.footprint.trim())) {
      const fp = recoverMigratedFootprint(next.footprint, undefined, undefined, next.libraryFootprint);
      if (fp.footprint !== next.footprint || fp.libraryFootprint !== next.libraryFootprint) {
        next = {
          ...next,
          ...(fp.footprint ? { footprint: fp.footprint } : {}),
          ...(fp.libraryFootprint ? { libraryFootprint: fp.libraryFootprint } : {}),
        };
      }
    }

    // 2. If value is missing or an unresolved `={...}` template on a passive, attempt lossless fallback
    //    from displayName / partNumber without ever overwriting an explicit valid Value.
    const rawVal = next.value?.trim();
    if (!rawVal || isTemplateExpression(rawVal)) {
      const attrs = new Map<string, string | null>();
      if (next.displayName) attrs.set('Name', next.displayName);
      if (next.partNumber) attrs.set('DeviceName', next.partNumber);
      const fb = extractPassiveValueFallback(next.designator, next.pins.length, attrs);
      if (fb.value || (fb.ratedVoltage && !next.ratedVoltage)) {
        next = {
          ...next,
          ...(fb.value ? { value: fb.value } : {}),
          ...(!next.ratedVoltage && fb.ratedVoltage ? { ratedVoltage: fb.ratedVoltage } : {}),
        };
      }
    }

    return next;
  });

  const withChannels = enrichResistorArrayChannels(enrichedComponents, uncertain);
  return {
    ...snapshot,
    components: withChannels,
  };
}

/**
 * Top-level lossless migration enricher for ProjectSnapshot (single-board or multi-board).
 * Preserves all existing `uncertainDesignators`, `uncertainPinKeys`, `uncertainPinsOnly`, and explicit `Value` fields.
 */
export function enrichMigratedSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  if (snapshot.boards?.length) {
    const enrichedBoards = snapshot.boards.map((b) => enrichSingleBoardSnapshot(b));
    return {
      ...snapshot,
      boards: enrichedBoards,
      components: enrichedBoards.flatMap((b) => b.components),
    };
  }
  return enrichSingleBoardSnapshot(snapshot);
}
