// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { isCapacitor, isResistor } from './componentClassifiers.ts';

export const CORE_POWER_PIN_RE =
  /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5|gnd|vss|agnd|dgnd|pgnd)$/i;
export const EXPOSED_PAD_PIN_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
export const POSITIVE_POWER_PIN_RE =
  /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5)$/i;
export const GROUND_NET_RE = /^(GND|VSS|AGND|DGND|PGND|GNDA|GNDD|CGND|SGND|EGND|0V)$/i;

const NON_RAIL_SIGNAL_PREFIX_RE =
  /^(?:UART|SPI|I2C|CAN|PWM|ADC|DAC|GPIO|IO|TIM|CLK|SWD|JTAG|LED|KEY|BTN|SIG|DATA|BUS|TX|RX|SDA|SCL|MOSI|MISO|CS|RST|INT|IRQ|EN|PG|FB|SENSE)[_-]/;
const NON_RAIL_SIGNAL_SUFFIX_RE =
  /(?:^|_|-)(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET|TX|RX|TXD|RXD|SDA|SCL|CLK|CS|MOSI|MISO|RST|RESET|INT|IRQ|DRV|SW|SIGNAL|SIG|LED|BTN|KEY)$/;
const GENERIC_POSITIVE_RAIL_RE =
  /^(?:\+)?(VCC|VDD|VDDA|VDDD|AVDD|DVDD|AVCC|DVCC|IOVDD|VDDIO|VCCIO|VIO|VCC_IO|VDD_IO|VSYS|V_SYS|VBAT|VIN|V_IN|VDD_MCU|VCC_MCU|VDD_CORE|VDD_MAIN|VCC_MAIN|VLOGIC|VDD_LOGIC|VPU|V_PU)$/i;
const RAIL_SUBSYSTEM_SUFFIX_RE =
  '(?:A|D|P|ANALOG|DIGITAL|SYS|IN|OUT|RAIL|PWR|MAIN|ISO|CORE|IO|MCU|IMU|BARO|OSD|ESP|STM|DSP|RF|GPS|CAM|VTX|LCD|OLED|SD|FLASH|SENSOR|PERIPH|SERVO|MOTOR|FAN|LOGIC|AUDIO|USB|FT|CH|CAN|RS232|LDO|BUCK|REG|AUX|EXT|STBY|BKUP|BKP)';
const GENERAL_RAIL_VOLTAGE_RE = new RegExp(
  `^(?:(?:A|D|P|AV|DV|PV|IO)?(?:VCC|VDD|VIN|VBUS|VUSB|VBAT|VSYS|SYS|USB|PWR|FT|MCU|IMU|ESP|STM|EXT|AUX|LDO|BUCK)[_+\\-]?|[ADPV]\\+?|\\+)?(\\d+)(?:V(\\d+)|\\.(\\d+)V|V)(?:[_\\-]${RAIL_SUBSYSTEM_SUFFIX_RE}(?:\\/${RAIL_SUBSYSTEM_SUFFIX_RE})*|[ADP])?$`,
);

export function parseVoltageFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  if (!upper || GROUND_NET_RE.test(upper)) return null;
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  if (NON_RAIL_SIGNAL_PREFIX_RE.test(upper) || NON_RAIL_SIGNAL_SUFFIX_RE.test(upper)) return null;
  if (/^(?:\+)?(VBUS|VUSB|5V0?|VCC[_+\-]?5V0?|VDD[_+\-]?5V0?|USB[_+\-]?5V0?|SYS[_+\-]?5V0?)$/.test(upper)) return 5.0;
  if (/^(?:\+)?(3V3|3\.3V|V3V3|VCC[_+\-]?3V3|VDD[_+\-]?3V3|SYS[_+\-]?3V3|VCC[_+\-]?3\.3V|VDD[_+\-]?3\.3V)$/.test(upper)) return 3.3;
  if (/^(?:\+)?(1V8|1\.8V|V1V8|VCC[_+\-]?1V8|VDD[_+\-]?1V8|VCC[_+\-]?1\.8V|VDD[_+\-]?1\.8V)$/.test(upper)) return 1.8;
  if (/^(?:\+)?(12V|VCC[_+\-]?12V|VIN[_+\-]?12V)$/.test(upper)) return 12.0;
  if (/^(?:\+)?(24V|VCC[_+\-]?24V|VIN[_+\-]?24V)$/.test(upper)) return 24.0;
  // Support explicit V<num>_OUT / V<num>_IN / V<num>_PWR (e.g. V12_OUT, V5_OUT) without matching V1/V2/V3 pin labels
  const vRailOutMatch = upper.match(/^V(\d+)(?:V(\d+)|\.(\d+))?[_-](?:OUT|IN|PWR|RAIL|SYS|MAIN|AUX|EXT)$/);
  if (vRailOutMatch) {
    const val = vRailOutMatch[2]
      ? Number(`${vRailOutMatch[1]}.${vRailOutMatch[2]}`)
      : vRailOutMatch[3]
        ? Number(`${vRailOutMatch[1]}.${vRailOutMatch[3]}`)
        : Number(vRailOutMatch[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  const m = upper.match(GENERAL_RAIL_VOLTAGE_RE);
  if (!m) return null;
  const val = m[2] ? Number(`${m[1]}.${m[2]}`) : m[3] ? Number(`${m[1]}.${m[3]}`) : Number(m[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/**
 * Returns true when `netName` denotes a positive power rail (either with an explicit
 * parseable voltage like `3V3`, `VCC+5V`, `D3V3`, or a standard positive supply rail
 * name such as `VDD`, `VCC`, `VDDIO`, `AVDD`, `VSYS`). Never matches GND/negative nets.
 */
export function isPositivePowerRailNet(netName: string): boolean {
  const trimmed = netName.trim();
  if (!trimmed || GROUND_NET_RE.test(trimmed) || trimmed.startsWith('-')) return false;
  if (parseVoltageFromNetName(trimmed) !== null) return true;
  return GENERIC_POSITIVE_RAIL_RE.test(trimmed);
}

/**
 * Parses a resistor component's resistance in ohms strictly from `value` (with fallback
 * to explicit ohm-unit tokens in `displayName`). Distinguishes milliohm (`mΩ`/`mR`)
 * from megaohm (`MΩ`/`M`). Returns null when resistance cannot be reliably determined.
 */
export function parseResistanceOhms(c: ProjectComponent): number | null {
  const parseToken = (raw: string, allowBareNumber: boolean): number | null => {
    const s = raw.trim();
    if (!s) return null;

    // 1. Milliohm notation (strictly lowercase 'm' to avoid confusing megaohm 'M')
    const milliMatch = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*m(?:Ω|ω|[oO][hH][mM]|[rR])(?=$|[\s,;:/)%±])/);
    if (milliMatch) return Number(milliMatch[1]) * 1e-3;

    // 2. Megaohm notation (strictly uppercase 'M' or explicit Mohm/MΩ)
    const megaMatch = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*M(?:Ω|ω|[oO][hH][mM]|[rR])?(?=$|[\s,;:/)%±])/);
    if (megaMatch) return Number(megaMatch[1]) * 1e6;
    const megaInline = s.match(/(?:^|[\s,;:/(])(\d+)M(\d+)(?=$|[\s,;:/)%±])/);
    if (megaInline) return Number(`${megaInline[1]}.${megaInline[2]}`) * 1e6;

    // 3. Kiloohm notation (e.g. 10k, 4.7kΩ, 4K7)
    const kiloMatch = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*[kK](?:Ω|ω|ohm|r)?(?=$|[\s,;:/)%±])/);
    if (kiloMatch) return Number(kiloMatch[1]) * 1e3;
    const kiloInline = s.match(/(?:^|[\s,;:/(])(\d+)[kK](\d+)(?=$|[\s,;:/)%±])/);
    if (kiloInline) return Number(`${kiloInline[1]}.${kiloInline[2]}`) * 1e3;

    // 4. Shunt / fractional R notation (e.g. R0015 -> 0.0015Ω, R010 -> 0.01Ω, 0R05 -> 0.05Ω, 4R7 -> 4.7Ω)
    const rLeadMatch = s.match(/(?:^|[\s,;:/(])[rR](\d+)(?=$|[\s,;:/)%±])/);
    if (rLeadMatch) return Number(`0.${rLeadMatch[1]}`);
    const rMidMatch = s.match(/(?:^|[\s,;:/(])(\d+)[rR](\d+)(?=$|[\s,;:/)%±])/);
    if (rMidMatch) return Number(`${rMidMatch[1]}.${rMidMatch[2]}`);

    // 5. Direct ohm notation (e.g. 0Ω, 0R, 0.1Ω, 100Ω, 100R, 10ohm)
    const ohmMatch = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*(?:Ω|ω|ohm|[rR])(?=$|[\s,;:/)%±])/i);
    if (ohmMatch) return Number(ohmMatch[1]);

    // 6. Bare number ONLY in explicit `value` field (e.g. "0", "100")
    if (allowBareNumber && /^\d+(?:\.\d+)?$/.test(s)) {
      return Number(s);
    }
    return null;
  };

  if (c.value) {
    const v = parseToken(c.value, true);
    if (v !== null && Number.isFinite(v) && v >= 0) return v;
  }
  if (c.displayName) {
    const v = parseToken(c.displayName, false);
    if (v !== null && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

/**
 * Parses a capacitor's capacitance in microfarads (µF) from `value`, `displayName`,
 * or exact 3-digit EIA code (`104` -> 0.1µF, `105` -> 1µF) on confirmed capacitors.
 * Returns null when capacitance cannot be reliably parsed.
 */
export function parseCapacitanceUf(c: ProjectComponent): number | null {
  if (!isCapacitor(c)) return null;
  const parseUnit = (raw: string): number | null => {
    const s = raw.trim();
    if (!s) return null;
    const m = s.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)f(?=$|[\s,;:/)%±])/i);
    if (m) {
      const val = Number(m[1]);
      if (!Number.isFinite(val) || val <= 0) return null;
      const unit = m[2];
      if (unit === 'p' || unit === 'P') return Number((val / 1e6).toPrecision(10));
      if (unit === 'n' || unit === 'N') return Number((val / 1e3).toPrecision(10));
      if (unit === 'u' || unit === 'U' || unit === 'µ' || unit === 'μ') return val;
      if (unit === 'm' || unit === 'M') return Number((val * 1e3).toPrecision(10));
    }
    return null;
  };

  for (const src of [c.value ?? '', c.displayName, c.partNumber]) {
    const parsed = parseUnit(src);
    if (parsed !== null) return parsed;
  }
  // Exact 3-digit EIA capacitor code (e.g. "104" -> 10 * 10^4 pF = 0.1 uF) in value or bare partNumber
  for (const src of [c.value ?? '', c.partNumber]) {
    const eia = src.trim().match(/^(\d{2})([0-6])$/);
    if (eia) {
      const pf = Number(eia[1]) * Math.pow(10, Number(eia[2]));
      return Number((pf / 1e6).toPrecision(10));
    }
  }
  return null;
}

/**
 * Explicit discriminated union for voltage specifications with provenance (`source`).
 * - Raw single-value strings without semantic qualifiers (e.g. "15V") resolve to `unknown`
 *   and NEVER infer `0..max`.
 * - Discrete rails never expand into a continuous envelope; tolerances come strictly from datasheet.
 * - Absolute maximum ratings are modeled distinctly from recommended operating ranges.
 */
export type SupplyVoltageSpec =
  | { kind: 'operatingRange'; min: number; max: number; source: string }
  | { kind: 'discreteRails'; values: number[]; toleranceByRail?: Record<number, number>; source: string }
  | { kind: 'absoluteMaximum'; max: number; min?: number; source: string }
  | { kind: 'unknown'; raw?: string };

export function parsePotentialFromNetName(netName: string): number | null {
  const upper = netName.trim().toUpperCase();
  if (GROUND_NET_RE.test(upper)) return 0;
  if (/(SENSE|ADC|EN|PG|PGOOD|FAULT|FB|CTRL|PWM|DET)$/.test(upper)) return null;
  const negMatch = upper.match(/^(?:VEE_|VSS_)?-(\d+)(?:V(\d+)|\.(\d+)V|V)$/);
  if (negMatch) {
    const mag = negMatch[2]
      ? Number(`${negMatch[1]}.${negMatch[2]}`)
      : negMatch[3]
        ? Number(`${negMatch[1]}.${negMatch[3]}`)
        : Number(negMatch[1]);
    return -mag;
  }
  return parseVoltageFromNetName(netName);
}

export function parseSupplySpec(rangeStr?: string, source = 'component_attribute'): SupplyVoltageSpec {
  if (!rangeStr || !rangeStr.trim()) return { kind: 'unknown' };
  const trimmed = rangeStr.trim();

  // Explicit Absolute Maximum qualifier e.g. "Abs Max 18V" or "Absolute Max -0.3V~6.5V"
  const absRangeMatch = trimmed.match(/(?:abs(?:olute)?\s*max(?:imum)?|极限|绝对最大)[^0-9\-]*(-?\d+(?:\.\d+)?)\s*V?\s*[~\-–—to]+\s*(-?\d+(?:\.\d+)?)\s*V/i);
  if (absRangeMatch) {
    const min = Number(absRangeMatch[1]);
    const max = Number(absRangeMatch[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return { kind: 'absoluteMaximum', min, max, source };
    }
  }
  const absSingleMatch = trimmed.match(/(?:abs(?:olute)?\s*max(?:imum)?|极限|绝对最大)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*V/i);
  if (absSingleMatch) {
    return { kind: 'absoluteMaximum', max: Number(absSingleMatch[1]), source };
  }

  // Operating range e.g. "2.0V~3.6V" or "-0.3V to 5.5V"
  const rangeMatch = trimmed.match(/(-?\d+(?:\.\d+)?)\s*V?\s*(?:~|to|–|—|(?<=\d)\s*-\s*(?=-?\d))\s*(-?\d+(?:\.\d+)?)\s*V/i);
  if (rangeMatch) {
    const min = Number(rangeMatch[1]);
    const max = Number(rangeMatch[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return { kind: 'operatingRange', min, max, source };
    }
  }

  // Tolerance syntax e.g. "5V ±5%" or "3.3V +/-10%" -> operatingRange
  const tolMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*V\s*(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*%$/i);
  if (tolMatch) {
    const nominal = Number(tolMatch[1]);
    const pct = Number(tolMatch[2]) / 100;
    if (Number.isFinite(nominal) && Number.isFinite(pct) && pct > 0 && pct < 1) {
      const min = Number((nominal * (1 - pct)).toFixed(4));
      const max = Number((nominal * (1 + pct)).toFixed(4));
      return { kind: 'operatingRange', min, max, source };
    }
  }

  // Multi-rail discrete list e.g. "3.3V；5V", "3.3V/5V", or space-separated "3.3V 5V"
  const multiVoltMatches = Array.from(trimmed.matchAll(/(-?\d+(?:\.\d+)?)\s*V\b/gi))
    .map((m) => Number(m[1]))
    .filter((v) => Number.isFinite(v));
  if (multiVoltMatches.length >= 2 && (/[;；/,،]/.test(trimmed) || /^\s*(-?\d+(?:\.\d+)?\s*V\s+)+-?\d+(?:\.\d+)?\s*V\s*$/i.test(trimmed))) {
    return {
      kind: 'discreteRails',
      values: Array.from(new Set(multiVoltMatches)).sort((a, b) => a - b),
      source,
    };
  }

  // Single raw voltage string (e.g. "15V") without semantic qualifier -> unknown (do NOT infer 0..max)
  return { kind: 'unknown', raw: trimmed };
}

export function parseSupplyRange(rangeStr?: string): { min: number; max: number } | null {
  const spec = parseSupplySpec(rangeStr);
  if (spec.kind === 'operatingRange') return { min: spec.min, max: spec.max };
  return null;
}

/**
 * NXP UM10204 §7.1 I2C-bus pull-up resistor sizing calculator:
 *   Rp_min = (Vpullup - VOLmax) / IOL
 *   Rp_max = tr / (0.8473 * Cb)
 * Never falls back to 3.3V when parameters are missing; detects lower/upper bound conflicts.
 */
export function computeI2cPullupBounds(params: {
  vPullup?: number;
  mode?: 'standard' | 'fast' | 'fast-plus';
  cbPf?: number;
  volMaxV?: number;
  iolMa?: number;
}): {
  status: 'OK' | 'INCOMPLETE_PARAMS' | 'CONFLICT';
  rpMinOhm?: number;
  rpMaxOhm?: number;
  sourceRef: string;
} {
  const sourceRef = 'NXP UM10204 I2C-bus specification §7.1 Pull-up resistor sizing';
  if (
    params.vPullup === undefined ||
    !Number.isFinite(params.vPullup) ||
    params.vPullup <= 0 ||
    !params.mode ||
    params.cbPf === undefined ||
    !Number.isFinite(params.cbPf) ||
    params.cbPf <= 0
  ) {
    return { status: 'INCOMPLETE_PARAMS', sourceRef };
  }

  const volMax = params.volMaxV ?? (params.vPullup > 2.0 ? 0.4 : 0.2 * params.vPullup);
  const iolA = (params.iolMa ?? (params.mode === 'fast-plus' ? 20 : 3)) / 1000;
  const trSec =
    params.mode === 'standard'
      ? 1000e-9
      : params.mode === 'fast'
        ? 300e-9
        : 120e-9;
  const cbFarad = params.cbPf * 1e-12;

  const rpMinOhm = (params.vPullup - volMax) / iolA;
  const rpMaxOhm = trSec / (0.8473 * cbFarad);

  if (rpMinOhm > rpMaxOhm) {
    return { status: 'CONFLICT', rpMinOhm, rpMaxOhm, sourceRef };
  }
  return { status: 'OK', rpMinOhm, rpMaxOhm, sourceRef };
}

/**
 * Simple DC series current-limiting resistor model for an indicator LED:
 *   R = (Vdrive - Vf_mid) / I_target
 * Refuses calculation when Vdrive, Vf range, or target current is unknown.
 */
export function computeLedSeriesResistor(params: {
  vDrive?: number;
  vfMin?: number;
  vfMax?: number;
  targetCurrentMa?: number;
}): {
  status: 'OK' | 'INCOMPLETE_PARAMS' | 'INVALID_HEADROOM';
  nominalOhm?: number;
  powerMw?: number;
} {
  if (
    params.vDrive === undefined ||
    params.vfMin === undefined ||
    params.vfMax === undefined ||
    params.targetCurrentMa === undefined ||
    params.targetCurrentMa <= 0
  ) {
    return { status: 'INCOMPLETE_PARAMS' };
  }
  const vfMid = (params.vfMin + params.vfMax) / 2;
  if (params.vDrive <= params.vfMax) {
    return { status: 'INVALID_HEADROOM' };
  }
  const iA = params.targetCurrentMa / 1000;
  const nominalOhm = (params.vDrive - vfMid) / iA;
  const powerMw = (params.vDrive - params.vfMin) * params.targetCurrentMa;
  return { status: 'OK', nominalOhm, powerMw };
}

export type UsbCRole = 'sink' | 'source' | 'drp' | 'controller_managed' | 'unknown';

export function inferUsbCRole(usbComp: ProjectComponent, snapshot: ProjectSnapshot): UsbCRole {
  const labelText = `${usbComp.designator} ${usbComp.partNumber} ${usbComp.displayName} ${usbComp.description ?? ''}`;
  if (/\b(source|dfp|host)\b/i.test(labelText)) return 'source';
  if (/\bdrp\b/i.test(labelText)) return 'drp';

  const ccPins = usbComp.pins.filter((p) => /^cc[12]$/i.test(p.name));
  const connectedCcNets = ccPins.map((p) => p.net).filter(Boolean);

  // Check if CC pins connect to a dedicated PD / Type-C controller IC or pull-up rail
  if (connectedCcNets.length > 0) {
    for (const netName of connectedCcNets) {
      for (const other of snapshot.components) {
        if (other === usbComp) continue;
        const onThisNet = other.pins.some((p) => p.net === netName);
        if (!onThisNet) continue;
        if (/(fusb302|ch224|ip2721|tusb320|husb238|ucpd|stusb)/i.test(other.partNumber)) {
          return 'controller_managed';
        }
        if (isResistor(other)) {
          const otherEnd = other.pins.find((p) => p.net && p.net !== netName)?.net;
          if (otherEnd && isPositivePowerRailNet(otherEnd)) {
            return 'source';
          }
          if (otherEnd && GROUND_NET_RE.test(otherEnd.trim())) {
            return 'sink';
          }
        }
      }
    }
  }

  // If VBUS is named as standard 5V/VBUS input rail feeding downstream circuit -> sink receptor
  const vbusPin = usbComp.pins.find((p) => /^vbus$/i.test(p.name) && p.net);
  if (vbusPin && parseVoltageFromNetName(vbusPin.net) === 5.0) {
    return 'sink';
  }

  return 'unknown';
}

export function extractCapacitorRatedVoltage(c: ProjectComponent): number | null {
  if (c.ratedVoltage) {
    const m = c.ratedVoltage.match(/(\d+(?:\.\d+)?)\s*V/i);
    if (m) return Number(m[1]);
  }
  const text = `${c.value ?? ''} ${c.displayName} ${c.description ?? ''}`;
  const m = text.match(/(?:^|[\s,;:/(])(\d+(?:\.\d+)?)\s*V(?:DC|AC)?(?=$|[\s,;:/)])/i);
  return m ? Number(m[1]) : null;
}
