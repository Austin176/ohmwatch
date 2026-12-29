// SPDX-License-Identifier: AGPL-3.0-only
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import { precisionKind } from '../datasheet/precisionDevices.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { isCapacitor, isConnectorPlacement, isPopulated, isResistor } from './componentClassifiers.ts';

import { GROUND_NET_RE } from '../netClass.ts';
export { GROUND_NET_RE, isGroundNet } from '../netClass.ts';

// Accept delimited aliases (e.g. I2C1_SDA/PB7), not substrings such as SCLK or SDA_EN.
export const I2C_NET_RE = /(?:^|[_./-])(?:i2c\d*[_-]?)?s(?:da|cl)\d*(?=$|[_./-])(?![_-](?:EN|ENABLE|SEL|TEST|CTRL|DIR)$)/i;

export const CORE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|avcc|dvcc|vdda|vddd|vdd_?io|vcc_?io|iovdd|iovcc|vio|vdd5|gnd|vss|agnd|dgnd|pgnd)$/i;
export const EXPOSED_PAD_PIN_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
export const POSITIVE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|avcc|dvcc|vdda|vddd|vdd_?io|vcc_?io|iovdd|iovcc|vio|vdd5)$/i;
// IN can be a signal, and VBUS is a measurement input on INA monitors.
export function supplyPinPattern(profile?: DatasheetConstraintProfile): RegExp {
  if (profile?.ratedSupplyPins?.length) {
    const names = profile.ratedSupplyPins.filter(name => /^[A-Z0-9_]+$/i.test(name));
    if (names.length) return new RegExp('^(?:' + names.join('|') + ')$', 'i');
  }
  if (profile?.linearRegulator) return new RegExp(profile.linearRegulator.vinPinRegex, 'i');
  return precisionKind(profile) === 'monitor' ? /^(?:VS[+]?|VCC|VDD)$/i : POSITIVE_POWER_PIN_RE;
}

export function regulatorInputNets(pins: ProjectComponent['pins'], vin: RegExp): string[] {
  return [...new Set(pins.filter(p => vin.test(p.name.trim())).map(p => p.net.trim()).filter(Boolean))].sort();
}

const NON_RAIL_PREFIX_RE = /^(?:UART|SPI|I2C|CAN|PWM|ADC|DAC|GPIO|IO|TIM|CLK|SWD|JTAG|LED|KEY|BTN|SIG|DATA|BUS|TX|RX|SDA|SCL|MOSI|MISO|CS|RST|INT|IRQ|EN|PG|FB|SENSE|SW|LX|PH|BOOT|BST)\d*[_-]/;
const NON_RAIL_SUFFIX_RE = /(?:^|_|-)(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET|TX|RX|TXD|RXD|SDA|SCL|CLK|CS|MOSI|MISO|RST|RESET|INT|IRQ|DRV|SW|SIGNAL|SIG|LED|BTN|KEY)$/;
const GENERIC_POSITIVE_RAIL_RE =
  /^(?:\+)?(VCC|VDD|VDDA|VDDD|AVDD|DVDD|AVCC|DVCC|IOVDD|VDDIO|VCCIO|VIO|VCC_IO|VDD_IO|VSYS|V_SYS|VBAT|VIN|V_IN|VDD_MCU|VCC_MCU|VDD_CORE|VDD_MAIN|VCC_MAIN|VLOGIC|VDD_LOGIC|VPU|V_PU)$/i;
const USB_RAIL_RE = /^\+?(?:[A-Z][A-Z0-9]{0,11}[_-])?(?:VBUS|VUSB)(?:[_-](?:IN|OUT|USB|PWR))?$/i;
const SUBSYS_SFX = '(?:A|D|P|ANALOG|DIGITAL|SYS|IN|OUT|RAIL|PWR|MAIN|ISO|CORE|IO|MCU|IMU|BARO|OSD|ESP|STM|DSP|RF|GPS|CAM|VTX|LCD|OLED|SD|FLASH|SENSOR|PERIPH|SERVO|MOTOR|FAN|LOGIC|AUDIO|USB|FT|CH|CAN|RS232|LDO|BUCK|REG|AUX|EXT|STBY|BKUP|BKP)';
const GENERAL_RAIL_VOLTAGE_RE = new RegExp(
  `^(?:(?:A|D|P|AV|DV|PV|IO)?(?:VCC|VDD|VIN|VBUS|VUSB|VBAT|VSYS|SYS|USB|PWR|FT|MCU|IMU|ESP|STM|EXT|AUX|LDO|BUCK)[_+\\-]?|[ADPV]\\+?|\\+)?(\\d+)(?:V(\\d+)|\\.(\\d+)V|V)(?:[_\\-]${SUBSYS_SFX}(?:\\/${SUBSYS_SFX})*|[ADP])?$`,
);

const parseMatchedDecimal = (m: RegExpMatchArray): number =>
  m[2] ? Number(`${m[1]}.${m[2]}`) : m[3] ? Number(`${m[1]}.${m[3]}`) : Number(m[1]);

export function parseVoltageFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  if (!upper || GROUND_NET_RE.test(upper) || /^NEG[_-]\d/.test(upper)) return null;
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  if (NON_RAIL_PREFIX_RE.test(upper) || NON_RAIL_SUFFIX_RE.test(upper)) return null;
  if (/^(?:\+)?(5V0?|VCC[_+\-]?5V0?|VDD[_+\-]?5V0?|USB[_+\-]?5V0?|SYS[_+\-]?5V0?|VBUS[_-]5V0?|5P0V|V5P0)$/i.test(upper)) return 5.0;
  if (/^[A-Z][A-Z0-9]{0,11}[_-]VBUS[_-]5V0?$/i.test(upper)) return 5.0;
  if (/^(?:\+)?(3V3|3\.3V|V3V3|3P3V|V3P3|VCC[_+\-]?3V3|VDD[_+\-]?3V3|SYS[_+\-]?3V3|VCC[_+\-]?3\.3V?|VDD[_+\-]?3\.3V?|3V3[_-](?:SYS|MCU|MAIN|IO|DIG|ANA|REG|LDO|OUT|PWR))$/i.test(upper)) return 3.3;
  if (/^(?:\+)?(1V8|1\.8V|V1V8|1P8V|V1P8|VCC[_+\-]?1V8|VDD[_+\-]?1V8|VCC[_+\-]?1\.8V?|VDD[_+\-]?1\.8V?)$/i.test(upper)) return 1.8;
  if (/^(?:\+)?(12V0?|VCC[_+\-]?12V|VIN[_+\-]?12V|12V[_-](?:IN|OUT|PWR|SYS|MAIN|BUS))$/i.test(upper)) return 12.0;
  if (/^(?:\+)?(24V0?|VCC[_+\-]?24V|VIN[_+\-]?24V|24V[_-](?:IN|OUT|PWR|SYS|MAIN|BUS))$/i.test(upper)) return 24.0;
  const pDec = upper.match(/^(?:\+)?V?(\d+)P(\d+)V?(?:[_-](?:SYS|MCU|MAIN|IO|DIG|ANA|CORE|REG|LDO|OUT|IN|PWR))?$/);
  if (pDec) { const v = Number(`${pDec[1]}.${pDec[2]}`); return Number.isFinite(v) && v > 0 && v <= 100 ? v : null; }
  const vOut = upper.match(/^V(\d+)(?:V(\d+)|\.(\d+))?[_-](?:OUT|IN|PWR|RAIL|SYS|MAIN|AUX|EXT)$/);
  if (vOut) { const v = parseMatchedDecimal(vOut); return Number.isFinite(v) && v > 0 ? v : null; }
  const sub = upper.match(/^[A-Z][A-Z0-9]{0,11}[_-]\+?(\d+)(?:V(\d+)|\.(\d+)V|V)(?:[_-](?:A|D|P|IN|OUT|PWR|RAIL|SYS|MAIN|IO|CORE|REG|LDO|BUCK))?$/);
  if (sub) { const v = parseMatchedDecimal(sub); if (Number.isFinite(v) && v > 0 && v <= 100) return v; }
  const m = upper.match(GENERAL_RAIL_VOLTAGE_RE);
  if (!m) return null;
  const val = parseMatchedDecimal(m);
  return Number.isFinite(val) && val > 0 ? val : null;
}

export function isPositivePowerRailNet(netName: string): boolean {
  const t = netName.trim();
  return Boolean(t) && !GROUND_NET_RE.test(t) && !t.startsWith('-') && (parseVoltageFromNetName(t) !== null || GENERIC_POSITIVE_RAIL_RE.test(t) || (USB_RAIL_RE.test(t) && !NON_RAIL_PREFIX_RE.test(t.toUpperCase())));
}

type PassiveKind = 'R' | 'C' | 'L';
const passiveScale: Record<string, number> = {
  '': 1, p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, Meg: 1e6, G: 1e9, g: 1e9,
};

const chinesePrefix: Record<string, string> = { 皮: 'p', 纳: 'n', 微: 'u', 毫: 'm' };

// Parse one EDA value field. Never pass arbitrary suffixes or a second value to SPICE.
export function parsePassiveValue(kind: PassiveKind, raw?: string) {
  if (!raw || raw.length > 128 || /[\r\n]/.test(raw)) return;
  let token = raw.trim()
    .replace(/[０-９Ａ-Ｚａ-ｚ．，％]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[µμ]/g, 'u').replace(/[Ωω]|ohms?/gi, 'Ω')
    .replace(/千欧姆?/g, 'kΩ').replace(/兆欧姆?/g, 'MΩ').replace(/毫欧姆?/g, 'mΩ').replace(/欧姆?/g, 'Ω')
    .replace(/([皮纳微毫])([法亨])/g, (_, scale: string, unit: string) =>
      chinesePrefix[scale] + (unit === '法' ? 'F' : 'H'));
  // Strip only complete, delimited ratings. Keep ranges and ambiguous lists unresolved.
  const tolerance = /(?:\s*±\s*|\s+\+\/-\s*|\s+)\d+(?:\.\d+)?\s*%$/;
  const rating = /(?:\s*\/\s*|\s+)\d+(?:\.\d+)?\s*(?:[vV](?:DC)?|伏特?|m?W)$/;
  const packageSuffix = /\s+(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)$/;
  let footprint: string | undefined;
  // A package is a whitespace-delimited suffix, never an alternative after /.
  for (const suffix of [tolerance, rating, packageSuffix, tolerance, rating, tolerance]) {
    if (suffix === packageSuffix) footprint = suffix.exec(token)?.[1];
    token = token.replace(suffix, '').trim();
  }
  const eia = kind === 'C' && /^\d{3}$/.test(token);
  if (eia) {
    const code = /^([1-9]\d)([0-6])$/.exec(token);
    if (!code) return;
    token = String(Number(code[1]) * 10 ** Number(code[2])) + 'p';
  }
  const unit = kind === 'R' ? /(?:Ω|[rR])$/ : kind === 'C' ? /[fF]$/ : /[hH]$/;
  const explicitUnit = unit.test(token);
  token = token.replace(unit, '').trim()
    .replace(/^(\d+),(\d{1,2})(?!\d)/, '$1.$2')
    .replace(/^(\d+(?:\.\d+)?|\.\d+)\s+([a-zA-Z]+)$/, '$1$2')
    .replace(/^(\d+)([pnuPNUmkKMG])(\d+)$/, '$1.$3$2');
  if (kind === 'R') token = token.replace(/^(\d*)[rR](\d+)$/, '$1.$2');
  else token = token.replace(/[PNU]$/, c => c.toLowerCase());
  const match = /^(\d+\.?\d*|\.\d+)([pnumkKgGM]|[Mm][Ee][Gg])?$/.exec(token);
  if (!match) return;
  const prefix = match[2] ?? '';
  // Unmarked C/L numbers have no unambiguous unit apart from the EIA code above.
  if (kind !== 'R' && !(prefix ? /^[pnum]$/.test(prefix) : explicitUnit)) return;
  const scale = prefix === 'M' || prefix.length === 3 ? 'Meg' : prefix;
  const si = Number(match[1]) * passiveScale[scale];
  if (!Number.isFinite(si) || (si === 0 && kind !== 'R')) return;
  return { si, spice: match[1] + scale, source: eia ? 'EIA' : 'nominal', footprint };
}

// The descriptive fallback must not select one side of a range, an alternative
// value, or a library default when the instance specifies an unreadable override.
function ambiguousValue(c: ProjectComponent) {
  return c.libraryValue !== undefined ||
    /[\r\n~～]|\d,\d|[0-9a-zΩΩµμ]\s*[-–—/]\s*\d|\d\s*(?:[pnumµμ]f|[kmr]Ω?|Ω)\s+\d+(?:\.\d+)?\s*(?:[pnumµμ]f|[kmr]Ω?|Ω)(?=$|\s)/i.test(c.value ?? '');
}

export function parseResistanceOhms(c: ProjectComponent): number | null {
  const nominal = parsePassiveValue('R', c.value);
  if (nominal) return nominal.si;
  if (ambiguousValue(c)) return null;
  const parseToken = (raw: string, allowBare: boolean): number | null => {
    const s = raw.trim().replace(/Ω/g, 'Ω').replace(/ohms?\b/gi, 'Ω');
    if (!allowBare && s.toLowerCase() === c.designator.toLowerCase()) return null;
    if (!s) return null;
    let m: RegExpMatchArray | null;
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*m(?:Ω|ω|[oO][hH][mM]|[rR])(?=$|[\s,;:/)%±])/))) return Number(m[1]) * 1e-3;
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*M(?:Ω|ω|[oO][hH][mM]|[rR])?(?=$|[\s,;:/)%±])/))) return Number(m[1]) * 1e6;
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+)M(\d+)(?:Ω|ω)?(?=$|[\s,;:/)%±])/))) return Number(`${m[1]}.${m[2]}`) * 1e6;
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*[kK](?:Ω|ω|ohm|r)?(?=$|[\s,;:/)%±])/))) return Number(m[1]) * 1e3;
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+)[kK](\d+)(?:Ω|ω)?(?=$|[\s,;:/)%±])/))) return Number(`${m[1]}.${m[2]}`) * 1e3;
    if ((m = s.match(/(?:^|[\s,;:/(])[rR](\d+)(?=$|[\s,;:/)%±])/))) return Number(`0.${m[1]}`);
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+)[rR](\d+)(?:Ω|ω)?(?=$|[\s,;:/)%±])/))) return Number(`${m[1]}.${m[2]}`);
    if ((m = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*(?:Ω|ω|ohm|[rR])(?=$|[\s,;:/)%±])/i))) return Number(m[1]);
    return allowBare && /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : null;
  };
  for (const [src, bare] of [[c.value, true], [c.displayName, false]] as const) {
    if (!src) continue;
    const v = parseToken(src, bare);
    if (v !== null && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

export function parseCapacitanceUf(c: ProjectComponent): number | null {
  if (!isCapacitor(c) || !isPopulated(c)) return null;
  const nominal = parsePassiveValue('C', c.value);
  if (nominal) return Number((nominal.si * 1e6).toPrecision(12));
  if (ambiguousValue(c)) return null;
  for (const src of [c.value ?? '', c.displayName, c.partNumber]) {
    const m = src.trim().match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)f(?=$|[\s,;:/)%±])/i);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        const u = m[2].toLowerCase();
        if (u === 'p') return Number((val / 1e6).toPrecision(10));
        if (u === 'n') return Number((val / 1e3).toPrecision(10));
        if (u === 'm') return Number((val * 1e3).toPrecision(10));
        return val;
      }
    }
  }
  if (/^\d{3}$/.test(c.partNumber.trim())) {
    const eia = parsePassiveValue('C', c.partNumber);
    if (eia) return Number((eia.si * 1e6).toPrecision(12));
  }
  return null;
}

export type SupplyVoltageSpec =
  | { kind: 'operatingRange'; min: number; max: number; source: string }
  | { kind: 'discreteRails'; values: number[]; toleranceByRail?: Record<number, number>; source: string }
  | { kind: 'absoluteMaximum'; max: number; min?: number; source: string }
  | { kind: 'unknown'; raw?: string };

export function parsePotentialFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  if (GROUND_NET_RE.test(upper)) return 0;
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  const neg = upper.match(/^(?:(?:VEE_|VSS_)?-|NEG[_-])(\d+)(?:V(\d+)|\.(\d+)V|V)$/);
  if (neg) {
    const volts = parseMatchedDecimal(neg);
    return Number.isFinite(volts) ? -volts : null;
  }
  return parseVoltageFromNetName(netName);
}

export function parseSupplySpec(rangeStr?: string, source = 'component_attribute'): SupplyVoltageSpec {
  const trimmed = rangeStr?.trim();
  if (!trimmed) return { kind: 'unknown' };
  const absRange = trimmed.match(/(?:abs(?:olute)?\s*max(?:imum)?|极限|绝对最大)[^0-9\-]*(-?\d+(?:\.\d+)?)\s*V?\s*[~\-–—to]+\s*(-?\d+(?:\.\d+)?)\s*V/i);
  if (absRange) {
    const min = Number(absRange[1]), max = Number(absRange[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return { kind: 'absoluteMaximum', min, max, source };
  }
  const absSingle = trimmed.match(/(?:abs(?:olute)?\s*max(?:imum)?|极限|绝对最大)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*V/i);
  if (absSingle) return { kind: 'absoluteMaximum', max: Number(absSingle[1]), source };
  const range = trimmed.match(/(-?\d+(?:\.\d+)?)\s*V?\s*(?:~|to|–|—|(?<=\d)\s*-\s*(?=-?\d))\s*(-?\d+(?:\.\d+)?)\s*V/i);
  if (range) {
    const min = Number(range[1]), max = Number(range[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return { kind: 'operatingRange', min, max, source };
  }
  const tol = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*V\s*(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*%$/i);
  if (tol) {
    const nom = Number(tol[1]), pct = Number(tol[2]) / 100;
    if (Number.isFinite(nom) && Number.isFinite(pct) && pct > 0 && pct < 1) {
      return { kind: 'operatingRange', min: Number((nom * (1 - pct)).toFixed(4)), max: Number((nom * (1 + pct)).toFixed(4)), source };
    }
  }
  const multi = Array.from(trimmed.matchAll(/(-?\d+(?:\.\d+)?)\s*V\b/gi)).map((m) => Number(m[1])).filter(Number.isFinite);
  if (multi.length >= 2 && (/[;；/,،]/.test(trimmed) || /^\s*(-?\d+(?:\.\d+)?\s*V\s+)+-?\d+(?:\.\d+)?\s*V\s*$/i.test(trimmed))) {
    return { kind: 'discreteRails', values: Array.from(new Set(multi)).sort((a, b) => a - b), source };
  }
  return { kind: 'unknown', raw: trimmed };
}

export function parseSupplyRange(rangeStr?: string): { min: number; max: number } | null {
  const spec = parseSupplySpec(rangeStr);
  return spec.kind === 'operatingRange' ? { min: spec.min, max: spec.max } : null;
}

export function computeI2cPullupBounds(params: {
  vPullup?: number; mode?: 'standard' | 'fast' | 'fast-plus'; cbPf?: number; volMaxV?: number; iolMa?: number;
}): { status: 'OK' | 'INCOMPLETE_PARAMS' | 'CONFLICT'; rpMinOhm?: number; rpMaxOhm?: number; sourceRef: string } {
  const sourceRef = 'NXP UM10204 I2C-bus specification §7.1 Pull-up resistor sizing';
  if (!params.vPullup || !Number.isFinite(params.vPullup) || params.vPullup <= 0 || !params.mode || !params.cbPf || !Number.isFinite(params.cbPf) || params.cbPf <= 0) {
    return { status: 'INCOMPLETE_PARAMS', sourceRef };
  }
  // UM10204 electrical characteristics: VOL2 is a 2 mA test point for Fm/Fm+ only.
  const lowSupply = params.vPullup <= 2;
  if (lowSupply && params.mode === 'standard' && (params.iolMa === undefined || params.volMaxV === undefined)) {
    return { status: 'INCOMPLETE_PARAMS', sourceRef };
  }
  const volMax = params.volMaxV ?? (lowSupply ? 0.2 * params.vPullup : 0.4);
  const iolA = (params.iolMa ?? (lowSupply ? 2 : params.mode === 'fast-plus' ? 20 : 3)) / 1000;
  if (!Number.isFinite(volMax) || volMax < 0 || volMax >= params.vPullup || !Number.isFinite(iolA) || iolA <= 0) {
    return { status: 'INCOMPLETE_PARAMS', sourceRef };
  }
  const trSec = params.mode === 'standard' ? 1000e-9 : params.mode === 'fast' ? 300e-9 : 120e-9;
  const rpMinOhm = (params.vPullup - volMax) / iolA;
  const rpMaxOhm = trSec / (0.8473 * params.cbPf * 1e-12);
  return { status: rpMinOhm > rpMaxOhm ? 'CONFLICT' : 'OK', rpMinOhm, rpMaxOhm, sourceRef };
}

export function i2cModeForSpeed(khz: number): 'standard' | 'fast' | 'fast-plus' | undefined {
  if (!Number.isFinite(khz) || khz <= 0 || khz > 1000) return undefined;
  return khz <= 100 ? 'standard' : khz <= 400 ? 'fast' : 'fast-plus';
}

// Preserve legacy fastMode and calculator defaults. The board audit never assumes a bus capacitance.
export function computeI2cToolBounds(args: Record<string, unknown>) {
  return computeI2cPullupBounds({
    vPullup: Number(args.vddV ?? 3.3), cbPf: Number(args.busCapPf ?? 100),
    mode: args.speedKhz === undefined ? (args.fastMode ? 'fast' : 'standard') : i2cModeForSpeed(Number(args.speedKhz)),
    iolMa: args.iolMa === undefined ? undefined : Number(args.iolMa),
    volMaxV: args.volMaxV === undefined ? undefined : Number(args.volMaxV),
  });
}

export function computeLedSeriesResistor(params: {
  vDrive?: number; vfMin?: number; vfMax?: number; targetCurrentMa?: number;
}): { status: 'OK' | 'INCOMPLETE_PARAMS' | 'INVALID_HEADROOM'; nominalOhm?: number; powerMw?: number } {
  if (params.vDrive === undefined || params.vfMin === undefined || params.vfMax === undefined || params.targetCurrentMa === undefined || params.targetCurrentMa <= 0) {
    return { status: 'INCOMPLETE_PARAMS' };
  }
  if (params.vDrive <= params.vfMax) return { status: 'INVALID_HEADROOM' };
  const vfMid = (params.vfMin + params.vfMax) / 2;
  return { status: 'OK', nominalOhm: (params.vDrive - vfMid) / (params.targetCurrentMa / 1000), powerMw: (params.vDrive - params.vfMin) * params.targetCurrentMa };
}

export type UsbCRole = 'sink' | 'source' | 'drp' | 'controller_managed' | 'unknown';

export const BIDIR_DRP_POWER_IC_RE = /\b(?:ip53\d+|ip55\d+|sw61\d+|sw62\d+|sw35\d+|sc88\d+|bq257\d+|tps257\d+|tps6598\d)\w*/i;

type UsbPin = ProjectComponent['pins'][number];
type CcStatus = 'rd' | 'missing' | 'wrong' | 'shared' | 'unknown' | 'managed' | 'rp';
const CONTROLLER_RE = /fusb30[12]|ch22[14]|ip2721|tusb32[01]|husb23[89]|ucpd|stusb|tps257|tps6598/i;

export function isUsbCPort(c: ProjectComponent): boolean {
  return /type[-_ ]?c|usb[-_ ]?c/i.test([c.designator, c.partNumber, c.displayName, c.footprint].join(' ')) &&
    isConnectorPlacement(c.designator, c.footprint ?? '', c) &&
    !CONTROLLER_RE.test(c.partNumber) && !BIDIR_DRP_POWER_IC_RE.test(c.partNumber);
}

export function usbPinUncertain(snapshot: ProjectSnapshot, c: ProjectComponent, pin: UsbPin): boolean {
  const ref = c.designator.trim().toUpperCase(), number = pin.number.trim().toUpperCase();
  return snapshot.netlistSource === 'canvas_fallback' || pin.noConnect === true || !number || !ref || ref.includes('?') ||
    c.pins.filter(p => p.number.trim().toUpperCase() === number).length !== 1 ||
    snapshot.components.some(o => o !== c && (o.designator.trim().toUpperCase() === ref || (!!c.uniqueId && o.uniqueId === c.uniqueId))) ||
    !!snapshot.uncertainDesignators?.some(d => d.toUpperCase() === ref) ||
    !!snapshot.uncertainPinKeys?.some(k => k.toUpperCase() === ref + '.' + number);
}

// A named singleton is still open. Never use another channel, port or BOM-only
// exclusion as evidence that the physical pull-down is fitted.
export function inspectUsbCc(c: ProjectComponent, snapshot: ProjectSnapshot, override: 'auto' | 'source' | 'sink' | 'drp' = 'auto') {
  const pins = c.pins.filter(p => /^cc[12]$/i.test(p.name.trim()) || /^[AB]5$/i.test(p.number.trim()))
    .sort((a, b) => a.name.localeCompare(b.name) || a.number.localeCompare(b.number));
  const text = [c.designator, c.partNumber, c.displayName, c.description].join(' ').replace(/_/g, ' ');
  const source = override === 'source' || /\b(source|dfp|host)\b/i.test(text);
  const sink = override === 'sink' || /\b(sink|ufp)\b/i.test(text);
  const drp = override === 'drp' || /\bdrp\b/i.test(text);
  const shared = !!pins[0]?.net.trim() && pins[0].net.trim() === pins[1]?.net.trim();
  const groundPins = c.pins.filter(p => /^gnd\d*$/i.test(p.name.trim()) && p.net);
  const grounds = new Set(groundPins.map(p => p.net.trim()));
  const controllerIds = new Set<ProjectComponent>();
  const endpoints = pins.map(pin => {
    const net = pin.net.trim();
    const peers = net ? snapshot.components.filter(o => o !== c && o.pins.some(p => p.net.trim() === net)) : [];
    const result = (status: CcStatus, reason: string) => ({ pin, net, status, reason });
    if (!net) return result('missing', '未连接');
    if (c.pins.some(p => !pins.includes(p) && p.net.trim() === net && usbPinUncertain(snapshot, c, p)))
      return result('unknown', '同网脚映射待核实');
    if (GROUND_NET_RE.test(net) || isPositivePowerRailNet(net)) return result('wrong', '直接连接电源或地');
    if (c.pins.some(p => !pins.includes(p) && p.net.trim() === net))
      return result('unknown', '与本端口其他功能脚同网');
    if (peers.some(o => !isPopulated(o) || o.pins.some(p => (p.net.trim() === net || isResistor(o)) && usbPinUncertain(snapshot, o, p))))
      return result('unknown', '端接装配或脚映射待核实');
    if (shared) {
      const refs = peers.filter(isResistor).map(o => o.designator).sort();
      return result('shared', '两脚共网' + (refs.length ? '，共用 ' + refs.join('/') : ''));
    }
    if (!peers.length) return result('missing', '仅此脚有网名，未见端接');
    const controllers = peers.filter(o => (CONTROLLER_RE.test(o.partNumber) || BIDIR_DRP_POWER_IC_RE.test(o.partNumber)) &&
      o.pins.some(p => p.net.trim() === net && /^(?:UCPD\d*[_-]?)?CC[_-]?[12]?$/i.test(p.name.trim())));
    const terminations = peers.filter(o => !isCapacitor(o) && !/^tp\d+$/i.test(o.designator) && !/esd|tvs/i.test(o.partNumber));
    if (controllers.length === 1 && terminations.length === 1 && terminations[0] === controllers[0]) {
      controllerIds.add(controllers[0]);
      return result('managed', controllers[0].partNumber);
    }
    const r = terminations[0];
    if (terminations.length !== 1 || !isResistor(r) || r.pins.length !== 2)
      return result('unknown', '非单一无源支路或未知控制器');
    const other = r.pins.find(p => p.net.trim() !== net)?.net.trim();
    if (other && pins.some(p => p.net.trim() === other))
      return result('shared', r.designator + ' 跨接两个 CC 脚，未独立接地');
    if (other && isPositivePowerRailNet(other)) return result('rp', r.designator + ' → ' + other);
    if (!other || !GROUND_NET_RE.test(other) || (grounds.size && !grounds.has(other)))
      return result('unknown', r.designator + ' 回路未证实');
    const ohms = parseResistanceOhms(r);
    if (ohms === null) return result('unknown', r.designator + ' 阻值不明');
    // Passive sink, no current-advertisement detection assumed (ST UM2191 table 3).
    return result(ohms >= 4080 && ohms <= 6120 ? 'rd' : 'wrong', r.designator + ' ' + ohms + 'Ω → ' + other);
  });
  const has = (s: CcStatus) => endpoints.some(e => e.status === s);
  const mapped = pins.length === 2 && ['CC1', 'CC2'].every(name => pins.some(p => p.name.trim().toUpperCase() === name)) &&
    pins.every(p => !usbPinUncertain(snapshot, c, p) &&
      (!/^[AB]5$/i.test(p.number.trim()) || p.number.trim().toUpperCase() === (p.name.trim().toUpperCase() === 'CC1' ? 'A5' : 'B5'))) &&
    !groundPins.some(p => usbPinUncertain(snapshot, c, p));
  // A shared pair is malformed, but a single installed Rd to the port's
  // return still gives independent evidence of intended sink operation.
  const sharedRd = shared && snapshot.components.some(r => isPopulated(r) && isResistor(r) && r.pins.length === 2 &&
    r.pins.some(p => p.net.trim() === pins[0].net.trim()) && r.pins.some(p => grounds.has(p.net.trim())) &&
    Math.abs((parseResistanceOhms(r) ?? 0) - 5100) <= 1020);
  const down = has('rd') || has('wrong') || sharedRd;
  const conflict = ((source || has('rp')) && (sink || down)) || (drp && (source || sink || down)) ||
    controllerIds.size > 1;
  let role: UsbCRole = 'unknown';
  if (mapped && isPopulated(c) && !conflict && !has('unknown')) {
    if (has('managed')) {
      if (endpoints.every(e => e.status === 'managed'))
        role = [...controllerIds].some(o => BIDIR_DRP_POWER_IC_RE.test(o.partNumber)) ? 'drp' : 'controller_managed';
    } else if (drp) role = 'drp';
    else if (source || has('rp')) role = 'source';
    else if (sink || down) role = 'sink';
  }
  const reason = !mapped ? 'CC 脚映射不完整或有歧义' : conflict ? '供电角色与端接证据冲突' : '端口角色、装配或端接待核实';
  const canAddRd = role === 'sink' && (sink || has('rd')) && !shared &&
    endpoints.every(e => e.status === 'missing' || e.status === 'rd') && grounds.size === 1 && grounds.has('GND');
  return { role, endpoints, reason, canAddRd };
}

export function inferUsbCRole(usbComp: ProjectComponent, snapshot: ProjectSnapshot): UsbCRole {
  return inspectUsbCc(usbComp, snapshot).role;
}

const SAMSUNG_CL_V: Record<string, number> = { R: 4, Q: 6.3, P: 10, O: 16, A: 25, L: 35, B: 50, C: 100, D: 200, E: 250, G: 500, H: 630, I: 1000, J: 2000, K: 3000 };
const EIA_MLCC_V: Record<string, number> = { '4R0': 4, '6R3': 6.3, '100': 10, '160': 16, '250': 25, '350': 35, '500': 50, '101': 100, '201': 200, '251': 250, '501': 500, '631': 630, '102': 1000 };
const SMD_R_WATTS: Record<string, number> = { '0201': 0.05, '0402': 0.0625, '0603': 0.1, '0805': 0.125, '1206': 0.25, '1210': 0.5, '2010': 0.75, '2512': 1.0 };

export function extractCapacitorRatedVoltage(c: ProjectComponent): number | null {
  // Placement fields supersede catalog descriptions, which may still
  // describe the library default after an explicit rating override.
  const placed = [c.ratedVoltage, c.value].join(' ');
  const text = /\d\s*V/i.test(placed) ? placed : [c.libraryValue, c.displayName, c.description].join(' ');
  const ratings = new Set<number>();
  for (const m of text.matchAll(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*V(DC|AC)?(?=$|[\s,;:/)])/gi)) {
    const volts = Number(m[1]);
    if (!Number.isFinite(volts) || volts <= 0 || m[2]?.toUpperCase() === 'AC') return null;
    ratings.add(volts);
  }
  if (ratings.size) return ratings.size === 1 ? [...ratings][0] : null;
  const pn = (c.partNumber || '').trim().toUpperCase();
  if (!pn) return null;
  const sam = pn.match(/^CL\d{2}[A-Z]\d{3}[A-Z]([RQPOALBCDEGHIJK])[A-Z0-9]{4,}/);
  if (sam && SAMSUNG_CL_V[sam[1]]) return SAMSUNG_CL_V[sam[1]];
  const eia = pn.match(/^(?:0201|0402|0603|0805|1206|1210)(?:CG|NP0|C0G|X7R|X5R|X6S|X7S|B|F|Y5V)\d{2,3}[A-Z](4R0|6R3|100|160|250|350|500|101|201|251|501|631|102)[A-Z]{1,4}/);
  return eia && EIA_MLCC_V[eia[1]] ? EIA_MLCC_V[eia[1]] : null;
}

export function parseResistorTolerancePct(c: ProjectComponent): number | null {
  const m = `${c.value ?? ''} ${c.displayName} ${c.partNumber} ${c.description ?? ''}`.match(/(?:^|[\s,;:/(±])(\d+(?:\.\d+)?)\s*%(?=$|[\s,;:/)])/);
  if (!m) return null;
  const pct = Number(m[1]);
  return Number.isFinite(pct) && pct > 0 && pct <= 50 ? pct / 100 : null;
}

export function parseResistorRatedPowerW(c: ProjectComponent): { watts: number; source: 'explicit_spec' | 'package_standard'; basis: string } | null {
  const text = `${c.value ?? ''} ${c.displayName} ${c.partNumber} ${c.description ?? ''}`;
  const frac = text.match(/(?:^|[\s,;:/(])(\d+)\s*\/\s*(\d+)\s*W(?=$|[\s,;:/)])/i);
  if (frac) {
    const num = Number(frac[1]), den = Number(frac[2]);
    if (num > 0 && den > 0) return { watts: Number((num / den).toFixed(4)), source: 'explicit_spec', basis: `Explicit resistor rating ${frac[1]}/${frac[2]}W` };
  }
  const mw = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*mW(?=$|[\s,;:/)])/);
  if (mw) { const v = Number(mw[1]); if (v > 0) return { watts: Number((v / 1000).toFixed(4)), source: 'explicit_spec', basis: `Explicit resistor rating ${v}mW` }; }
  const w = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*W(?=$|[\s,;:/)])/i);
  if (w) { const v = Number(w[1]); if (v > 0 && v <= 500) return { watts: v, source: 'explicit_spec', basis: `Explicit resistor rating ${v}W` }; }
  const pkg = `${c.footprint ?? ''} ${c.displayName} ${c.partNumber}`.match(/(?:^|[\s_\-/(]|R)(0201|0402|0603|0805|1206|1210|2010|2512)(?=$|[\s_\-/)]|[A-Z])/i);
  if (pkg && SMD_R_WATTS[pkg[1]] !== undefined) {
    const watts = SMD_R_WATTS[pkg[1]];
    return { watts, source: 'package_standard', basis: `Standard SMD ${pkg[1]} package nominal rating (${watts}W)` };
  }
  return null;
}
