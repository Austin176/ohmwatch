import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  hasValidVoltageConstraints,
  loadProjectDatasheetProfilesWithTrust,
  matchDatasheetProfile,
  runCrossDatasheetChecks,
} from '../datasheet/specs.ts';
import type { WorkflowStore } from '../security/approval.ts';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface AuditFinding {
  ruleId: string;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm';
  severity: Severity;
  title: string;
  designators: string[];
  nets: string[];
  evidence: string;
  suggestion: string;
  datasheetUrl?: string;
  /** V0.6.1 policy: true ONLY for DFM-UNANNOTATED-DESIGNATOR; all electrical/PCB rules are false. */
  autoFixable: boolean;
  reviewStatus?: 'CONFIRMED' | 'REVIEW_REQUIRED';
  /** P1-66: LCSC IDs / part numbers kept separate from component designators. */
  relatedParts?: string[];
  /** P1-66: PCB object type pairs (e.g. "Track↔Track") kept separate from component designators. */
  objectTypes?: string[];
  /** P3-69: Explicit truncation notice when evidence shows only a prefix of violations. */
  truncated?: { shown: number; total: number };
  /** P1-83 (10.2): Total violation count for aggregate findings (directionally evaluated in verify). */
  aggregate?: { total: number };
  /** P2-82 (10.3): Stable component uniqueIds used for designator-rename-invariant fingerprinting. */
  componentIds?: string[];
}

const CORE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5|gnd|vss|agnd|dgnd|pgnd)$/i;
const EXPOSED_PAD_PIN_RE = /^(ep|pad|thermal_pad|exposed_pad|epd)$/i;
const POSITIVE_POWER_PIN_RE = /^(vcc|vdd|vin|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5)$/i;
const GROUND_NET_RE = /^(GND|VSS|AGND|DGND|PGND|GNDA|GNDD|CGND|SGND|EGND|0V)$/i;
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

const CRYSTAL_EVIDENCE_RE =
  /\b(crystal|xtal|oscillator|resonator|tcxo|vcxo|mems\s*osc)\b|\d+(?:\.\d+)?\s*(?:mhz|khz)\b|晶振|晶体|谐振器|振荡器/i;

function isCrystalOrOscillator(c: ProjectComponent): boolean {
  if (/^(x|y|xtal|osc)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  return CRYSTAL_EVIDENCE_RE.test(
    `${c.partNumber} ${c.displayName} ${c.value ?? ''} ${c.description ?? ''}`,
  );
}

export function isCapacitor(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  if (
    /^(cn|conn|crystal|r|rn|rp|ra|l|fb|u|ic|q|d|led|j|p|h|sw|k|f|tp|usb|oled|screw|mh|bt|bat)(\d+|\?|_[a-z0-9_]+)?$/i.test(
      c.designator,
    )
  ) {
    return false;
  }
  return (
    /^c(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(cap|capacitor|mlcc|tantalum|electrolytic)\b|\d+(?:\.\d+)?\s*(?:pf|nf|uf|µf)|电容|钽/i.test(
      `${c.partNumber} ${c.displayName} ${c.value ?? ''}`,
    )
  );
}

function isPolarizedCapacitor(c: ProjectComponent): boolean {
  if (!isCapacitor(c)) return false;
  if (/tantalum|electrolytic|polar|钽|电解/i.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`)) {
    return true;
  }
  return c.pins.some((p) => p.name === '+' || /^anode$/i.test(p.name));
}

function isResistor(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  if (
    /^(c|l|fb|u|ic|q|d|led|j|cn|conn|p|h|sw|k|f|tp|usb|oled|screw|mh|bt|bat)(\d+|\?|_[a-z0-9_]+)?$/i.test(
      c.designator,
    )
  ) {
    return false;
  }
  return (
    /^r([npak]?\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /^(rn|rp|ra)\?$/i.test(c.designator) ||
    /\bres(istor)?\b|res[-_ ]?array|network|yc164|yc124|排阻|电阻/i.test(`${c.partNumber} ${c.displayName}`)
  );
}

function isInductorOrBead(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  return (
    /^(l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(inductor|ferrite|bead|choke)\b|\d+(?:\.\d+)?\s*(?:nh|uh|µh|mh)\b|电感|磁珠/i.test(
      `${c.partNumber} ${c.displayName} ${c.value ?? ''}`,
    )
  );
}

function isFuse(c: ProjectComponent): boolean {
  return (
    /^f(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(fuse|ptc|polyfuse|pptc)\b|保险丝|自恢复/i.test(`${c.partNumber} ${c.displayName}`)
  );
}

function isTwoPinDiode(c: ProjectComponent): boolean {
  if (isLed(c)) return false;
  return (
    c.pins.length === 2 &&
    (/^d(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
      /\b(diode|schottky|zener|tvs)\b|二极管|肖特基|稳压管/i.test(`${c.partNumber} ${c.displayName}`))
  );
}

function isBidirectionalTvsOrSuppressor(c: ProjectComponent): boolean {
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  return /\b(bi[-_ ]?dir(?:ectional)?|sm[abj]j?\d+ca|p[46]ke\d+ca|pesd)\b|双向/i.test(text);
}

function isMechanicalOrMountingPart(c: ProjectComponent): boolean {
  if (c.pins.length > 2) return false;
  if (/^(screw|mh|hole|mount|fid|fiducial|logo|mark|standoff)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) {
    return true;
  }
  const text = `${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`;
  return /\b(mounting\s*hole|screw|fiducial|standoff|m[1-6]\s*hole)\b|螺丝|螺孔|定位孔|安装孔|固定孔|基准点|光学定位/i.test(
    text,
  );
}

function isLed(c: ProjectComponent): boolean {
  if (c.pins.length > 4) return false;
  if (
    /^(rj|j|cn|conn|p|h|u|ic|usb|sw|k|r|c|l|fb|x|y|q|t|bt|bat|f|tp|mh|screw|oled|lcd|disp|cam|gps|esc|vtx|beep|boot)(\d+|\?|_[a-z0-9_]+)?$/i.test(
      c.designator,
    )
  ) {
    return false;
  }
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  if (/不带\s*led|无\s*led|\b(?:no|without)\s+led\b/i.test(text)) return false;
  if (
    /\b(rj45|rj11|rj12|jack|socket|receptacle|conn|connector|header|jst|xh|sh1\.0|zh1\.5|ph2\.0|usb|type[-_ ]?c|terminal|switch|button)\b|插座|母座|连接器|排针|排母/i.test(
      text,
    )
  ) {
    return false;
  }
  return /^led(\d+|\?)$/i.test(c.designator) || /\bled\b|发光二极管/i.test(`${c.partNumber} ${c.displayName}`);
}

function isTwoPinPassiveForOpenCheck(c: ProjectComponent): boolean {
  if (c.pins.length !== 2 || c.addIntoBom === false) return false;
  if (isCrystalOrOscillator(c)) return false;
  if (/^(j|cn|conn|p|h|jp|sw|k|tp|mh|screw|bt|bat|ant|u|ic)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) {
    return false;
  }
  if (/\b(short|jumper|header|conn|connector|testpoint|fiducial|switch|button)\b|排针|排母|跳线|测试点|短接/i.test(
    `${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`,
  )) {
    return false;
  }
  return (
    isResistor(c) ||
    isCapacitor(c) ||
    isInductorOrBead(c) ||
    isFuse(c) ||
    isLed(c) ||
    isTwoPinDiode(c)
  );
}

const IC_FOOTPRINT_RE = /\b(sop|soic|tssop|msop|qfn|qfp|lqfp|bga|lga|to-252|to-263|sot-23-5|sot-223|esop|dip-\d+)\b/i;
const CONNECTOR_FOOTPRINT_RE = /\b(hdr|header|conn|jst|xh|ph\d|kf\d|terminal|testpoint)\b/i;

function isConnectorOrPassive(c: ProjectComponent): boolean {
  if (c.footprint && CONNECTOR_FOOTPRINT_RE.test(c.footprint)) {
    return true;
  }
  if (/^(j|cn|p|h|x|sw|k|bt|bat|tp|mh|f|fb|l|r|rn|rp|ra|c|d|led|q|y)(\d+|\?|[a-z_]?)/i.test(c.designator)) {
    // Exclude standard connector, switch, fuse, testpoint, and passive designators from IC classification
    if (/^(j|cn|p|h|x|sw|k|bt|bat|tp|mh|f|fb|l|r|rn|rp|ra|c|d|led|y)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) {
      return true;
    }
  }
  const desc = `${c.designator} ${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  return /\b(type[-_ ]?c|usbc|usb|conn|connector|header|pinheader|socket|terminal|jst|xh|ph2?\.?0?|kf\d+|gh1\.25|sh1\.0|molex|fpc|ffc|sw|switch|button)\b|排针|排母|端子|连接器|插座|电池座|开关/i.test(
    desc,
  );
}

function isIcOrActive(c: ProjectComponent): boolean {
  // Standard IC designator prefix (U1, U?, U_LDO1) is always an active IC regardless of "USB" in description (e.g. CH340 USB-UART)
  if (/^u(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  if (isConnectorOrPassive(c)) return false;
  if (c.footprint && IC_FOOTPRINT_RE.test(c.footprint)) return true;
  return c.pins.length >= 5;
}

function formatCompLabel(c: ProjectComponent): string {
  return /\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator;
}

export interface DeterministicAuditOptions {
  /** Optional project root directory used to load custom `<projectRootDir>/datasheets/*.json` profiles. */
  projectRootDir?: string;
  /** Optional independent WorkflowStore used to verify PROJECT_APPROVED datasheet profiles. */
  store?: WorkflowStore;
  /** Optional PathGuard allowedRoots used when verifying project-bound datasheet approvals. */
  allowedRoots?: string[];
}

export interface AuditCoverage {
  unknownRailNets: string[];
  unknownSupplySpecs: string[];
  unknownCapRated: string[];
  unknownMinVoltage?: string[];
  netlistUnavailable?: boolean;
  datasheetLoadWarnings?: string[];
  skippedRules?: string[];
  skippedByRule?: Record<string, number>;
}

/**
 * Non-breaking coverage-aware audit entrypoint: returns both findings and structured
 * coverage blind-spot telemetry (unknown power rails, unparsed supply specs, capacitors without rated voltage).
 */
export function runDeterministicAuditWithCoverage(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): { findings: AuditFinding[]; coverage: AuditCoverage } {
  const findings: AuditFinding[] = [];
  const unknownSupplySpecsSet = new Set<string>();
  const unknownCapRatedSet = new Set<string>();
  const unknownMinVoltageSet = new Set<string>();
  const skippedByRule: Record<string, number> = {};
  const bumpSkipped = (ruleId: string): void => {
    skippedByRule[ruleId] = (skippedByRule[ruleId] ?? 0) + 1;
  };
  const {
    profiles,
    trustedProfiles,
    warnings: datasheetLoadWarnings,
  } = loadProjectDatasheetProfilesWithTrust({
    projectRootDir: options?.projectRootDir,
    store: options?.store,
    allowedRoots: options?.allowedRoots,
  });
  const netlistAvailable = snapshot.netlistSource !== 'canvas_fallback';
  const compByUid = new Map<string, ProjectComponent>();
  const netToComponents = new Map<string, ProjectComponent[]>();

  snapshot.components.forEach((c, idx) => {
    const uid = c.uniqueId || `idx_${idx}`;
    compByUid.set(uid, c);
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netToComponents.has(p.net)) netToComponents.set(p.net, []);
      const list = netToComponents.get(p.net)!;
      if (!list.includes(c)) list.push(c);
    }
  });

  // Rule 1: PROTO-USBC-CC-PULLDOWN (role-aware; V0.6.1 advice-only, never modifies wrong/unknown role)
  for (const c of snapshot.components) {
    if (!/type[-_ ]?c|usbc/i.test(`${c.designator} ${c.partNumber}`)) continue;
    const role = inferUsbCRole(c, snapshot);
    if (role === 'controller_managed' || role === 'source') continue;

    const ccPins = c.pins.filter((p) => /^cc[12]$/i.test(p.name));
    const unconnectedCc = ccPins.filter((p) => !p.net);
    if (ccPins.length > 0 && unconnectedCc.length > 0) {
      const isKnownSink = role === 'sink';
      findings.push({
        ruleId: 'PROTO-USBC-CC-PULLDOWN',
        category: 'protocol',
        severity: isKnownSink ? 'high' : 'medium',
        title: isKnownSink
          ? 'Type-C 受电端 (Sink) CC 引脚未连接 5.1kΩ 下拉电阻'
          : 'Type-C CC 引脚悬空且端口角色待确认（需人工复核 Sink/Source/DRP）',
        designators: [formatCompLabel(c)],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: unconnectedCc.map((p) => `${formatCompLabel(c)}.${p.name}`),
        evidence: isKnownSink
          ? `检测到 Type-C 受电端口 ${formatCompLabel(c)} 的 ${unconnectedCc.map((p) => p.name).join(', ')} 引脚悬空，C-to-C 线缆供电时无法触发上游 5V 输出。`
          : `检测到 Type-C 连接器 ${formatCompLabel(c)} 的 ${unconnectedCc.map((p) => p.name).join(', ')} 悬空，但端口角色（Sink/Source/DRP）未能从网络拓扑唯一确认。`,
        suggestion: isKnownSink
          ? '若确认为纯 5V 受电端 (Sink/UFP)，请在 CC1 与 CC2 各自独立串联 5.1kΩ (Rd) 电阻至 GND（禁止两脚共用单颗电阻）。'
          : '请先人工确认端口角色：Sink 接独立 5.1kΩ 下拉至 GND；Source/DRP 请接入对应 Rp 或 PD/CC 协议控制器。',
        autoFixable: false,
        reviewStatus: isKnownSink ? 'CONFIRMED' : 'REVIEW_REQUIRED',
      });
    }
  }

  // Rule 2: ELEC-POWER-VOLTAGE-RANGE (independent operatingRange, discreteRails, and absoluteMaximum checks)
  const unknownVoltagePowerNets = new Set<string>();
  const unknownVoltageDevices = new Set<string>();
  for (const c of snapshot.components) {
    // Only TRUSTED profiles (BUILTIN_VERIFIED or PROJECT_APPROVED) with valid voltageConstraints
    // may satisfy voltage bounds or clear unknownSupplySpecs.
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);
    const parsedAttr = parseSupplySpec(c.supplyVoltage, 'component_attribute');
    const dsVc = hasValidVoltageConstraints(dsProfile) ? dsProfile?.voltageConstraints : undefined;
    if (c.supplyVoltage && parsedAttr.kind === 'unknown' && !dsVc) {
      unknownSupplySpecsSet.add(`${formatCompLabel(c)}:${c.supplyVoltage.trim()}`);
    }

    const opRange =
      parsedAttr.kind === 'operatingRange'
        ? parsedAttr
        : dsVc?.operatingRange
          ? { kind: 'operatingRange' as const, ...dsVc.operatingRange }
          : null;

    const discRails =
      parsedAttr.kind === 'discreteRails'
        ? parsedAttr
        : dsVc?.discreteRails
          ? { kind: 'discreteRails' as const, ...dsVc.discreteRails }
          : null;

    const absMax =
      parsedAttr.kind === 'absoluteMaximum'
        ? parsedAttr
        : dsVc?.absoluteMaximum
          ? { kind: 'absoluteMaximum' as const, ...dsVc.absoluteMaximum }
          : null;

    // P3-71: Record max-only supply specs where undervoltage cannot be evaluated
    if (absMax && absMax.min === undefined && !opRange && !discRails) {
      unknownMinVoltageSet.add(`${formatCompLabel(c)}:${c.supplyVoltage?.trim() || `AbsMax ${absMax.max}V`}`);
    }

    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const netV = parseVoltageFromNetName(p.net);
      if (netV === null) {
        if (!GROUND_NET_RE.test(p.net.trim())) {
          unknownVoltagePowerNets.add(p.net);
          unknownVoltageDevices.add(formatCompLabel(c));
        }
        continue;
      }
      const label = formatCompLabel(c);

      // Check absolute maximum independently first if exceeded
      if (absMax && (netV > absMax.max || (absMax.min !== undefined && netV < absMax.min))) {
        findings.push({
          ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
          category: 'electrical',
          severity: 'critical',
          title: '器件供电电压超过绝对最大额定值（Absolute Maximum 击穿烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [p.net],
          evidence: `[${absMax.source}] 器件 ${label} 绝对最大耐压上限为 ${absMax.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
          suggestion: `必须将供电电压降至推荐工作范围内（绝对最大上限 ${absMax.max}V 并非可长期工作的推荐范围）。`,
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
        continue;
      }

      if (opRange) {
        if (netV > opRange.max) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'critical',
            title: '器件供电电压超过推荐工作范围上限（过压风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请改接至 ${opRange.min}V~${opRange.max}V 推荐范围内的电源轨，或在前端增加降压稳压器。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        } else if (netV < opRange.min) {
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: 'high',
            title: '器件供电电压低于推荐工作范围下限（欠压异常风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${opRange.source}] 器件 ${label} 推荐工作电压为 ${opRange.min}V~${opRange.max}V，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)，低于最小工作电压 ${opRange.min}V。`,
            suggestion: `请将供电改至 ${opRange.min}V~${opRange.max}V 范围内的电源轨，或更换宽压型号。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      } else if (discRails) {
        const matchesRail = discRails.values.some((r) => {
          const tol = discRails.toleranceByRail?.[r] ?? 1e-6;
          return Math.abs(netV - r) <= tol;
        });
        if (!matchesRail) {
          const maxRail = Math.max(...discRails.values);
          findings.push({
            ruleId: 'ELEC-POWER-VOLTAGE-RANGE',
            category: 'electrical',
            severity: netV > maxRail ? 'critical' : 'high',
            title: '器件供电电压不在离散允许档位内',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [p.net],
            evidence: `[${discRails.source}] 器件 ${label} 仅支持离散供电档位 ${discRails.values.map((r) => `${r}V`).join(' / ')}，但其电源引脚 ${p.name} 接入了 ${p.net} (${netV}V)。`,
            suggestion: `请改接至规格书允许的离散电源档位（${discRails.values.map((r) => `${r}V`).join(' 或 ')}），切勿取档位包络中间值。`,
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      }
    }
  }

  // Rule 3: ELEC-CROSS-VOLTAGE-DOMAIN (indexed by uniqueId with safe fallback to non-ambiguous designator)
  // Excludes illegal over-voltage fault rails (exceeding datasheet/attribute operating max) from a component's valid I/O rail set
  const compDomainsByUid = new Map<string, { comp: ProjectComponent; rails: number[] }>();
  const compDomainsByDes = new Map<string, { comp: ProjectComponent; rails: number[] }>();
  snapshot.components.forEach((c, idx) => {
    if (!isIcOrActive(c)) return;
    const uid = c.uniqueId || `idx_${idx}`;
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);
    const parsedAttr = parseSupplySpec(c.supplyVoltage, 'component_attribute');
    const opMax =
      parsedAttr.kind === 'operatingRange'
        ? parsedAttr.max
        : dsProfile?.voltageConstraints?.operatingRange?.max;

    const allRails = new Set<number>();
    const validRails = new Set<number>();
    for (const p of c.pins) {
      if (!p.net || !POSITIVE_POWER_PIN_RE.test(p.name)) continue;
      const v = parseVoltageFromNetName(p.net);
      if (v !== null) {
        allRails.add(v);
        if (opMax === undefined || v <= opMax + 0.05) {
          validRails.add(v);
        }
      }
    }
    const chosen = validRails.size > 0 ? validRails : allRails;
    if (chosen.size > 0) {
      const entry = { comp: c, rails: Array.from(chosen).sort((a, b) => a - b) };
      compDomainsByUid.set(uid, entry);
      if (c.designator && !c.designator.includes('?') && !compDomainsByDes.has(c.designator)) {
        compDomainsByDes.set(c.designator, entry);
      }
    }
  });

const NON_LOGIC_POWER_OR_REF_NET_RE =
  /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|avref|vreg|regn|vout|vsys|sys|bat|vbat)$/i;
const NON_LOGIC_POWER_OR_REF_PIN_RE =
  /^(vref|vref[+-]?|vrefhi|vreflo|vbias|vcm|vout|vreg|regn|vin|vcc|vdd|vbus|vbat|avdd|dvdd|vdda|vddd|vddio|vccio|vdd5|gnd|vss|agnd|dgnd|pgnd|vssa|vssd)$/i;

  for (const net of snapshot.nets) {
    if (
      isPositivePowerRailNet(net.name) ||
      GROUND_NET_RE.test(net.name.trim()) ||
      NON_LOGIC_POWER_OR_REF_NET_RE.test(net.name.trim())
    ) {
      continue;
    }
    const seenKeys = new Set<string>();
    const connectedDomains: Array<{ comp: ProjectComponent; rails: number[] }> = [];
    for (const pinRef of net.pins) {
      if (pinRef.pinName && NON_LOGIC_POWER_OR_REF_PIN_RE.test(pinRef.pinName.trim())) continue;
      const uid = pinRef.uniqueId;
      let domain = uid ? compDomainsByUid.get(uid) : undefined;
      let dedupeKey = uid || '';
      // P2-52: When net.pins[] lacks uniqueId, safely fall back to non-ambiguous designator
      if (!domain && !uid) {
        if (pinRef.designator && !pinRef.designator.includes('?')) {
          domain = compDomainsByDes.get(pinRef.designator);
          dedupeKey = `des:${pinRef.designator}`;
        } else {
          bumpSkipped('ELEC-CROSS-VOLTAGE-DOMAIN');
        }
      }
      if (!domain || !dedupeKey || seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      connectedDomains.push(domain);
    }
    if (connectedDomains.length < 2) continue;

    // Check pairwise rail compatibility: if two ICs share a compatible rail (within 0.6V, e.g. multi-rail 5V+3.3V IC talking to 3.3V MCU), do NOT false-positive
    let maxMinGap = 0;
    let worstPair: [typeof connectedDomains[number], typeof connectedDomains[number]] | null = null;
    for (let i = 0; i < connectedDomains.length; i++) {
      for (let j = i + 1; j < connectedDomains.length; j++) {
        const a = connectedDomains[i];
        const b = connectedDomains[j];
        let minPairDiff = Infinity;
        for (const ra of a.rails) {
          for (const rb of b.rails) {
            const diff = Math.abs(ra - rb);
            if (diff < minPairDiff) minPairDiff = diff;
          }
        }
        if (minPairDiff >= 1.2 && minPairDiff > maxMinGap) {
          maxMinGap = minPairDiff;
          worstPair = [a, b];
        }
      }
    }

    if (worstPair) {
      const [a, b] = worstPair;
      findings.push({
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        category: 'electrical',
        severity: 'critical',
        title: '不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）',
        designators: [formatCompLabel(a.comp), formatCompLabel(b.comp)],
        componentIds: [a.comp.uniqueId, b.comp.uniqueId].filter(Boolean),
        nets: [net.name],
        evidence: `信号网络 ${net.name} 同时直连了 ${formatCompLabel(a.comp)}(${a.rails.map((v) => `${v}V`).join('/')}) 与 ${formatCompLabel(b.comp)}(${b.rails.map((v) => `${v}V`).join('/')})，供电域无交集且最小压差达 ${maxMinGap.toFixed(1)}V。`,
        suggestion: '请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。',
        autoFixable: false,
      });
    }
  }

  // Rule 4: DERATE-CAP-VOLTAGE + Polarity + Unknown potential review
  for (const c of snapshot.components) {
    if (!isCapacitor(c)) continue;
    const label = formatCompLabel(c);

    // Polarized reverse-bias check
    if (isPolarizedCapacitor(c) && c.pins.length >= 2) {
      const posPin = c.pins.find((p) => p.name === '+' || /^(a|anode|pos|1)$/i.test(p.name));
      const negPin = c.pins.find((p) => p !== posPin && (p.name === '-' || /^(c|cathode|neg|2)$/i.test(p.name)));
      if (posPin?.net && negPin?.net) {
        const vPos = parsePotentialFromNetName(posPin.net);
        const vNeg = parsePotentialFromNetName(negPin.net);
        if (vPos !== null && vNeg !== null && vPos < vNeg) {
          findings.push({
            ruleId: 'ELEC-CAP-POLARITY-REVERSED',
            category: 'electrical',
            severity: 'critical',
            title: '极性电容正负极反接（反向偏置击穿/起火风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: [posPin.net, negPin.net],
            evidence: `极性电容 ${label} 正极接入 ${posPin.net}(${vPos}V)，负极接入 ${negPin.net}(${vNeg}V)，承受反向电压 ${(vNeg - vPos).toFixed(1)}V。`,
            suggestion: '立即调换极性电容正负极连接，或改用无极性 MLCC 陶瓷电容。',
            autoFixable: false,
            reviewStatus: 'CONFIRMED',
          });
        }
      }
    }

    const ratedV = extractCapacitorRatedVoltage(c);
    if (ratedV === null) {
      unknownCapRatedSet.add(formatCompLabel(c));
      continue;
    }

    const connectedPins = c.pins.filter((p) => Boolean(p.net));
    if (connectedPins.length === 0) continue;

    const knownPotentials: Array<{ net: string; v: number }> = [];
    const unknownNets: string[] = [];
    for (const p of connectedPins) {
      const pot = parsePotentialFromNetName(p.net);
      if (pot !== null) {
        knownPotentials.push({ net: p.net, v: pot });
      } else {
        unknownNets.push(p.net);
      }
    }

    if (knownPotentials.length >= 2) {
      let bestA = knownPotentials[0];
      let bestB = knownPotentials[1];
      let maxDiff = 0;
      for (let i = 0; i < knownPotentials.length; i++) {
        for (let j = i + 1; j < knownPotentials.length; j++) {
          const diff = Math.abs(knownPotentials[i].v - knownPotentials[j].v);
          if (diff >= maxDiff) {
            maxDiff = diff;
            bestA = knownPotentials[i];
            bestB = knownPotentials[j];
          }
        }
      }
      const appliedV = Number(maxDiff.toFixed(2));
      const citedNets = Array.from(new Set([bestA.net, bestB.net]));
      if (appliedV > 0 && ratedV < appliedV * 1.5) {
        findings.push({
          ruleId: 'DERATE-CAP-VOLTAGE',
          category: 'derating',
          severity: ratedV <= appliedV ? 'critical' : 'high',
          title: '电容耐压裕量不足（DC-Bias 容值衰减或击穿风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: citedNets,
          evidence: `电容 ${label} 标称耐压 ${ratedV}V，两端实际电势差 ${appliedV}V（${citedNets.join(' ↔ ')}），低于 1.5x 工程降额要求（需 >= ${(appliedV * 1.5).toFixed(1)}V）。`,
          suggestion: `建议结合纹波与瞬态尖峰更换为耐压 >= ${Math.ceil(appliedV * 2)}V 的 X5R/X7R 电容。`,
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    } else if (knownPotentials.length === 1 && unknownNets.length > 0) {
      // One terminal on a known power rail, the other on an unknown non-GND node (e.g. bootstrap/SW node):
      // never silently assume 0V on the unknown side!
      const known = knownPotentials[0];
      if (Math.abs(known.v) > 0) {
        findings.push({
          ruleId: 'DERATE-CAP-UNKNOWN-POTENTIAL',
          category: 'derating',
          severity: 'medium',
          title: '电容一端电势未知，无法自动判定压差降额（需人工复核）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [known.net, ...unknownNets],
          evidence: `电容 ${label}（耐压 ${ratedV}V）一端接 ${known.net}(${known.v}V)，另一端接未知电位网络 ${unknownNets.join(', ')}（如自举/开关/偏置节点），不能默认对地计算压差。`,
          suggestion: '请结合拓扑人工复核该电容两端最大稳态与瞬态压差是否满足 >=1.5x 降额。',
          autoFixable: false,
          reviewStatus: 'REVIEW_REQUIRED',
        });
      }
    }
  }

  // Rule 5: ELEC-LED-CURRENT-LIMIT (covers direct power-to-GND AND direct GPIO/active-driver connections without series resistor)
  for (const c of snapshot.components) {
    if (!isLed(c) || c.pins.length !== 2) continue;
    const connectedNets = c.pins.map((p) => p.net).filter(Boolean);
    if (connectedNets.length < 2) continue;
    const hasPower = connectedNets.some((n) => parseVoltageFromNetName(n) !== null);
    const hasGnd = connectedNets.some((n) => GROUND_NET_RE.test(n.trim()));

    if (hasPower && hasGnd) {
      const label = formatCompLabel(c);
      findings.push({
        ruleId: 'ELEC-LED-CURRENT-LIMIT',
        category: 'electrical',
        severity: 'high',
        title: 'LED 两端直连电源与地（缺少串联限流电阻）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: connectedNets,
        evidence: `检测到 LED ${label} 引脚直接接入了 ${connectedNets.join(' 与 ')}，回路中未串联限流电阻。`,
        suggestion: '请确认 LED 正向压降 Vf、目标电流 I 与电阻功耗后，按简化直流模型 R=(Vdrive-Vf)/I 串联合适限流电阻。',
        autoFixable: false,
      });
      continue;
    }

    // Check high-side (VCC -> LED -> GPIO/active pin) or low-side (GPIO/active pin -> LED -> GND) direct drive
    if (hasPower || hasGnd) {
      const signalNet = connectedNets.find(
        (n) => parseVoltageFromNetName(n) === null && !GROUND_NET_RE.test(n.trim()),
      );
      if (signalNet) {
        const compsOnSig = (netToComponents.get(signalNet) ?? []).filter((other) => other !== c);
        const hasSeriesResistor = compsOnSig.some((other) => isResistor(other));
        const hasDirectIcOrGpio =
          compsOnSig.some((other) => isIcOrActive(other)) ||
          /(gpio|io|pa\d|pb\d|pc\d|pd\d|pe\d|pin|led_?ctrl|led_?drv)/i.test(signalNet);
        if (!hasSeriesResistor && hasDirectIcOrGpio) {
          const label = formatCompLabel(c);
          findings.push({
            ruleId: 'ELEC-LED-CURRENT-LIMIT',
            category: 'electrical',
            severity: 'high',
            title: 'LED 与驱动信号直连且未检测到串联限流电阻（过流/IO 损坏风险）',
            designators: [label],
            componentIds: c.uniqueId ? [c.uniqueId] : undefined,
            nets: connectedNets,
            evidence: `检测到 LED ${label} 一端接 ${hasPower ? '电源轨' : '地'}，另一端直连信号网络 ${signalNet}，节点上未发现串联限流电阻。`,
            suggestion: '请确认驱动芯片是否内置恒流源，否则必须在 LED 支路串联限流电阻（R=(Vdrive-Vf)/I）以防烧毁 LED 或 MCU IO 口。',
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
          });
        }
      }
    }
  }

  // Rule 6: PROTO-I2C-MISSING-PULLUP (verifies pull-up rail & bus domain; advice-only, autoFixable=false)
  for (const net of snapshot.nets) {
    if (!/(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(net.name)) continue;
    const compsOnNet = netToComponents.get(net.name) ?? [];
    const pullUpResistors = compsOnNet.filter((c) => {
      if (!isResistor(c)) return false;
      const connectedToSignal = c.pins.some((p) => p.net === net.name);
      const connectedToPositiveRail = c.pins.some(
        (p) => p.net && p.net !== net.name && isPositivePowerRailNet(p.net),
      );
      return connectedToSignal && connectedToPositiveRail;
    });

    if (pullUpResistors.length === 0) {
      findings.push({
        ruleId: 'PROTO-I2C-MISSING-PULLUP',
        category: 'protocol',
        severity: 'medium',
        title: 'I2C 总线网络未检测到上拉电阻',
        designators: net.pins.map((p) => p.designator),
        nets: [net.name],
        evidence: `检测到 I2C 信号网络 ${net.name}，但未发现两端分别连接该信号与合法 I/O 正电源轨的上拉电阻。`,
        suggestion: '请确认总线 I/O 电压域、速率模式与总线电容 Cb 后，按 NXP UM10204 公式 Rp_min=(Vpullup-VOLmax)/IOL、Rp_max=tr/(0.8473*Cb) 选型上拉电阻（未知电源域切勿盲目接 3.3V）。',
        autoFixable: false,
        reviewStatus: 'REVIEW_REQUIRED',
      });
    }
  }

  // Rule 7: ELEC-IC-UNCONNECTED-POWER + Explicit EP/Thermal Pad Datasheet Review
  for (const c of snapshot.components) {
    if (!isIcOrActive(c)) continue;
    const label = formatCompLabel(c);
    // Only TRUSTED profiles (BUILTIN_VERIFIED or PROJECT_APPROVED) may suppress ELEC-EP-CONNECTION-REVIEW
    const dsProfile = matchDatasheetProfile(c, trustedProfiles);

    const floatingCorePower = c.pins.filter((p) => CORE_POWER_PIN_RE.test(p.name) && !p.net);
    const floatingEpPins = c.pins.filter((p) => EXPOSED_PAD_PIN_RE.test(p.name) && !p.net);

    // If datasheet explicitly mandates EP -> GND (e.g. TP4056), include in unconnected power error
    const mandatedEpFloating = dsProfile?.epConnection === 'GND' ? floatingEpPins : [];
    const unknownEpFloating = dsProfile?.epConnection === undefined ? floatingEpPins : [];

    const confirmedFloating = [...floatingCorePower, ...mandatedEpFloating];
    if (confirmedFloating.length > 0) {
      findings.push({
        ruleId: 'ELEC-IC-UNCONNECTED-POWER',
        category: 'electrical',
        severity: 'critical',
        title: '芯片供电/接地或受控手册规定的散热焊盘悬空未连接',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: confirmedFloating.map((p) => `${label}.${p.name}(#${p.number})`),
        evidence: `器件 ${label} 的关键电源/地引脚 ${confirmedFloating.map((p) => `${p.name}(#${p.number})`).join(', ')} 尚未接入网络${mandatedEpFloating.length > 0 && dsProfile?.epSectionRef ? `（依据 ${dsProfile.epSectionRef}）` : ''}。`,
        suggestion: '请按芯片规格书将 VCC/VDD、GND 及明确要求接地的散热焊盘连接至对应网络，并就近配置去耦电容。',
        autoFixable: false,
        reviewStatus: 'CONFIRMED',
      });
    }

    if (unknownEpFloating.length > 0) {
      findings.push({
        ruleId: 'ELEC-EP-CONNECTION-REVIEW',
        category: 'electrical',
        severity: 'medium',
        title: '芯片底部散热焊盘 (EP/PAD) 悬空，需按封装规格书确认电位（严禁默认接地）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: unknownEpFloating.map((p) => `${label}.${p.name}(#${p.number})`),
        evidence: `器件 ${label}(${c.partNumber}) 的散热焊盘 ${unknownEpFloating.map((p) => `${p.name}(#${p.number})`).join(', ')} 未连接，且当前受控资料库未收录该型号 EP 电位规定（部分负压/高压/运放/转换器芯片 EP 须接 VEE/VIN 或浮空）。`,
        suggestion: '请查阅该具体型号与封装后缀的原厂 Datasheet，确认 Exposed Pad 应接 GND、特定电源轨还是保持电气浮空，切勿盲目接地。',
        autoFixable: false,
        reviewStatus: 'REVIEW_REQUIRED',
      });
    }
  }

  // Rule 8: ELEC-ISOLATED-COMPONENT + ELEC-PASSIVE-SINGLE-ENDED-OPEN + ELEC-POWER-RAIL-SHORT-RESISTOR + ELEC-DIODE-POLARITY-REVERSED
  // (skip under canvas_fallback where pin nets are always empty)
  if (netlistAvailable) {
    const isolated = snapshot.components.filter(
      (c) => !isMechanicalOrMountingPart(c) && c.pins.length > 0 && c.pins.every((p) => !p.net),
    );
    if (isolated.length > 0) {
      findings.push({
        ruleId: 'ELEC-ISOLATED-COMPONENT',
        category: 'electrical',
        severity: 'high',
        title: '存在完全孤立器件（所有引脚均未连线）',
        designators: isolated.map((c) => formatCompLabel(c)),
        componentIds: isolated.map((c) => c.uniqueId).filter(Boolean),
        nets: [],
        evidence: `共有 ${isolated.length} 个器件的所有引脚均未连接任何导线或网络标签，疑似漏连或冗余放置。`,
        suggestion: '核实这些器件是否遗漏连线，或将其从原理图中移除。',
        autoFixable: false,
      });
    }

    // Rule 8b: ELEC-PASSIVE-SINGLE-ENDED-OPEN (2-pin passive with exactly 1 pin connected and 1 pin OPEN)
    for (const c of snapshot.components) {
      if (!isTwoPinPassiveForOpenCheck(c)) continue;
      const connectedPins = c.pins.filter((p) => Boolean(p.net));
      const openPins = c.pins.filter((p) => !p.net);
      if (connectedPins.length === 1 && openPins.length === 1) {
        const label = formatCompLabel(c);
        const connPin = connectedPins[0];
        const openPin = openPins[0];
        const openRef = `${label}.${openPin.name || openPin.number}(#${openPin.number})`;
        findings.push({
          ruleId: 'ELEC-PASSIVE-SINGLE-ENDED-OPEN',
          category: 'electrical',
          severity: 'high',
          title: '两脚被动器件单端悬空（仅一端连线，未形成有效电气回路）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [connPin.net, openRef],
          evidence: `检测到两脚被动器件 ${label}(${c.partNumber}${c.value ? ` ${c.value}` : ''}) 仅引脚 ${connPin.name || connPin.number}(#${connPin.number}) 接入 ${connPin.net}，另一端 ${openRef} 处于悬空状态（OPEN），该器件实际未接入电路。`,
          suggestion: '请核实原理图导线/网络标号是否遗漏连接（如电源退耦电容、限流/上拉电阻或保险丝漏连）；若确为预留未贴片器件，请将其设为不加入 BOM（DNP）或移除。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    }

    // Rule 8c: ELEC-POWER-RAIL-SHORT-RESISTOR (ultra-low resistance <= 1 ohm directly bridging power<->GND or distinct power rails)
    for (const c of snapshot.components) {
      if (!isResistor(c) || c.pins.length !== 2 || c.addIntoBom === false) continue;
      const netA = c.pins[0].net?.trim();
      const netB = c.pins[1].net?.trim();
      if (!netA || !netB || netA === netB) continue;
      const ohms = parseResistanceOhms(c);
      if (ohms === null || ohms > 1.0) continue;

      const aIsGnd = GROUND_NET_RE.test(netA);
      const bIsGnd = GROUND_NET_RE.test(netB);
      const aIsPos = isPositivePowerRailNet(netA);
      const bIsPos = isPositivePowerRailNet(netB);
      const vA = parseVoltageFromNetName(netA);
      const vB = parseVoltageFromNetName(netB);

      const isPowerToGndShort = (aIsPos && bIsGnd) || (bIsPos && aIsGnd);
      const isRailToRailShort = vA !== null && vB !== null && Math.abs(vA - vB) >= 0.5;
      if (!isPowerToGndShort && !isRailToRailShort) continue;

      const label = formatCompLabel(c);
      const railV = isPowerToGndShort ? (aIsPos ? vA : vB) : Math.abs(vA! - vB!);
      const rDisplay = c.value?.trim() || `${ohms}Ω`;
      const estStr =
        railV !== null && ohms > 0
          ? `，在 ${railV.toFixed(2).replace(/\.00$/, '')}V 压差下理论短路电流约 ${(railV / ohms).toFixed(1)}A、功耗约 ${((railV * railV) / ohms).toFixed(1)}W`
          : '，相当于直接死短路';
      findings.push({
        ruleId: 'ELEC-POWER-RAIL-SHORT-RESISTOR',
        category: 'electrical',
        severity: 'critical',
        title: isPowerToGndShort
          ? '超低阻值电阻直跨正电源与地（电源死短路/烧毁风险）'
          : '超低阻值电阻直连不同电压电源轨（跨轨短路风险）',
        designators: [label],
        componentIds: c.uniqueId ? [c.uniqueId] : undefined,
        nets: [netA, netB],
        evidence: `检测到电阻 ${label}(${c.partNumber}，阻值 ${rDisplay}) 直接跨接在 ${netA} 与 ${netB} 之间${estStr}。`,
        suggestion: '请立即核查原理图连线与阻值选型：电流采样电阻应串联在负载/电源支路中（切勿并联在电源与地之间），0Ω 跳线不得跨接不同电势电源轨与地。',
        autoFixable: false,
        reviewStatus: 'CONFIRMED',
      });
    }

    // Rule 8d: ELEC-DIODE-POLARITY-REVERSED (catch/freewheeling diode A->SW/PH, K->GND or shunt diode A->+Rail, K->GND)
    const positiveSwitchNodes = new Map<string, string>();
    for (const ic of snapshot.components) {
      if (!isIcOrActive(ic)) continue;
      const hasPositiveSupplyOrBoot = ic.pins.some(
        (p) => Boolean(p.net) && /^(vin|in|vbus|vbat|vcc|vdd|boot|bst|btst)$/i.test(p.name),
      );
      if (!hasPositiveSupplyOrBoot) continue;
      for (const p of ic.pins) {
        if (p.net && /^(sw|ph|lx|phase|sw\d+)$/i.test(p.name)) {
          positiveSwitchNodes.set(p.net, `${formatCompLabel(ic)}.${p.name}(#${p.number})`);
        }
      }
    }

    for (const c of snapshot.components) {
      if (!isTwoPinDiode(c) || c.addIntoBom === false || isBidirectionalTvsOrSuppressor(c)) continue;
      const anodePin = c.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim()));
      const cathodePin = c.pins.find((p) => p !== anodePin && /^(k|c|cathode|-)$/i.test(p.name.trim()));
      if (!anodePin?.net || !cathodePin?.net || anodePin.net === cathodePin.net) continue;
      if (!GROUND_NET_RE.test(cathodePin.net.trim())) continue;

      const label = formatCompLabel(c);
      const swOwner = positiveSwitchNodes.get(anodePin.net);
      const anodeV = parseVoltageFromNetName(anodePin.net);
      if (swOwner) {
        findings.push({
          ruleId: 'ELEC-DIODE-POLARITY-REVERSED',
          category: 'electrical',
          severity: 'critical',
          title: '开关电源续流二极管正负极反接（上电直通短路烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [anodePin.net, cathodePin.net],
          evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 接开关节点 ${anodePin.net}（连接 ${swOwner}），阴极 ${cathodePin.name}(#${cathodePin.number}) 直接接 ${cathodePin.net}；当高边开关管导通时将正向直通对地短路。`,
          suggestion: '降压转换器续流二极管必须为阳极 (A) 接 GND、阴极 (K) 接 SW/PH 开关节点，请立即调换二极管方向。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      } else if (anodeV !== null && anodeV >= 1.5) {
        findings.push({
          ruleId: 'ELEC-DIODE-POLARITY-REVERSED',
          category: 'electrical',
          severity: 'critical',
          title: '电源轨并联二极管正负极反接（正向导通短路烧毁风险）',
          designators: [label],
          componentIds: c.uniqueId ? [c.uniqueId] : undefined,
          nets: [anodePin.net, cathodePin.net],
          evidence: `检测到二极管 ${label}(${c.partNumber}) 阳极 ${anodePin.name}(#${anodePin.number}) 直连正电源轨 ${anodePin.net}(${anodeV}V)，阴极 ${cathodePin.name}(#${cathodePin.number}) 接 ${cathodePin.net}，上电即正向导通造成电源短路。`,
          suggestion: '电源保护/防反接/单向 TVS 二极管并联在正电源与地之间时，阴极 (K) 必须接正电源轨、阳极 (A) 接 GND，请立即核查极性。',
          autoFixable: false,
          reviewStatus: 'CONFIRMED',
        });
      }
    }
  }

  // Rule 9: DFM-UNANNOTATED-DESIGNATOR (the ONLY autoFixable rule in V0.6.1; P3-70 distinct evidence branch)
  const unannotatedLabels = [
    ...snapshot.components.filter((c) => /\?$/.test(c.designator)).map((c) => formatCompLabel(c)),
    ...(snapshot.unannotatedFromSource ?? []),
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);
  const autoRefDesItems = snapshot.schDrcItems.filter((i) => i.rule === 'AUTOREFDES');
  if (unannotatedLabels.length > 0) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '存在未编号位号（含 "?" 或空位号），影响 BOM 与 SMT 贴片坐标对应',
      designators: unannotatedLabels,
      nets: [],
      evidence: `共有 ${unannotatedLabels.length} 个器件尚未完成位号自动编号。`,
      suggestion: '可通过 OhmWatch 受控审批计划（plan -> approve -> apply）在隔离副本中安全分配唯一位号。',
      autoFixable: true,
    });
  } else if (autoRefDesItems.length > 0) {
    findings.push({
      ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
      category: 'dfm',
      severity: 'medium',
      title: '原理图 DRC 报告存在未编号器件（AUTOREFDES）',
      designators: [],
      nets: [],
      evidence: `原理图 DRC 报告 ${autoRefDesItems.length} 项 AUTOREFDES 警告，但已采集器件中未发现 "?" 位号（可能位于未采集的图纸页或非 BOM 图元）。`,
      suggestion: '请检查全部原理图图纸页的位号编号状态，或在嘉立创EDA中执行自动编号检查。',
      autoFixable: false,
      reviewStatus: 'REVIEW_REQUIRED',
      aggregate: { total: autoRefDesItems.length },
    });
  }

  // Rule 10: DFM-JLCPCB-SMT-EXTENDED + Hard SCH/PCB DRC violations (P1-66 pure designators + P3-69 truncation notice)
  const extendedParts = snapshot.components.filter(
    (c) => /extended|扩展库/i.test(c.partClass ?? '') && (isResistor(c) || isCapacitor(c)),
  );
  if (extendedParts.length > 0) {
    findings.push({
      ruleId: 'DFM-JLCPCB-SMT-EXTENDED',
      category: 'dfm',
      severity: 'low',
      title: '被动阻容器件使用了立创 SMT 扩展库（可替换基础库降本）',
      designators: extendedParts.map((c) => formatCompLabel(c)),
      componentIds: extendedParts.map((c) => c.uniqueId).filter(Boolean),
      relatedParts: extendedParts.map((c) => c.lcscId || c.partNumber).filter(Boolean),
      nets: [],
      evidence: `检测到 ${extendedParts.length} 颗常规阻容属于 JLCPCB Extended Part（${extendedParts.map((c) => `${formatCompLabel(c)}=${c.lcscId || c.partNumber}`).join('、')}），SMT 贴片将产生额外换料费（每款约 ¥15~20）。`,
      suggestion: '建议替换为同参数同封装的立创基础库（Basic Part）料号以显著降低打样贴片成本。',
      autoFixable: false,
    });
  }

  const hardSchErrors = snapshot.schDrcItems.filter((i) => i.type === 'fatalError' || i.type === 'error');
  if (hardSchErrors.length > 0) {
    const shownSch = hardSchErrors.slice(0, 5);
    const schTrunc =
      hardSchErrors.length > shownSch.length
        ? { shown: shownSch.length, total: hardSchErrors.length }
        : undefined;
    findings.push({
      ruleId: 'ELEC-SCH-DRC-ERROR',
      category: 'electrical',
      severity: 'critical',
      title: `原理图 DRC 检测到 ${hardSchErrors.length} 项电气错误`,
      designators: [],
      nets: hardSchErrors.map((e) => e.net).filter((n): n is string => Boolean(n)),
      evidence:
        shownSch.map((e) => `${e.rule}${e.net ? `(${e.net})` : ''}`).join(', ') +
        (schTrunc ? `（仅显示前 ${schTrunc.shown} 项，共 ${schTrunc.total} 项）` : ''),
      suggestion: '请修复原理图引脚冲突（如 OUT-OUT 输出短路）或非法位号错误。',
      autoFixable: false,
      truncated: schTrunc,
      aggregate: { total: hardSchErrors.length },
    });
  }

  if (snapshot.pcbDrcItems.length > 0) {
    const typePairs = snapshot.pcbDrcItems
      .map((i) => (i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || i.obj1 || 'PCB'))
      .filter((v, idx, arr) => arr.indexOf(v) === idx);
    const shownPcb = snapshot.pcbDrcItems.slice(0, 5);
    const pcbTrunc =
      snapshot.pcbDrcItems.length > shownPcb.length
        ? { shown: shownPcb.length, total: snapshot.pcbDrcItems.length }
        : undefined;
    findings.push({
      ruleId: 'DFM-PCB-DRC-VIOLATION',
      category: 'dfm',
      severity: 'high',
      title: `PCB DRC 检测到 ${snapshot.pcbDrcItems.length} 项物理/工艺违规`,
      designators: [],
      objectTypes: typePairs.slice(0, 6),
      nets: [],
      evidence:
        shownPcb
          .map((i) => {
            const pair = i.obj2Type ? `${i.obj1Type || 'Obj'}↔${i.obj2Type}` : i.obj1Type || '';
            const pos = i.position ? `@(${i.position.x},${i.position.y})mil` : '';
            return `${i.errorType}[${i.ruleName}] ${pair}${pos}`.trim();
          })
          .join(' | ') +
        (pcbTrunc ? `（仅显示前 ${pcbTrunc.shown} 项，共 ${pcbTrunc.total} 项）` : ''),
      suggestion: 'V0.6.1 仅提供 PCB 规则审查建议（不自动推挤高速/阻抗/铜皮/走线），请在嘉立创EDA PCB 编辑器中人工调整线距、线宽或板框间距并重新运行完整 DRC。',
      autoFixable: false,
      truncated: pcbTrunc,
      aggregate: { total: snapshot.pcbDrcItems.length },
    });
  }

  if (unknownVoltagePowerNets.size > 0) {
    const netsList = Array.from(unknownVoltagePowerNets).sort();
    findings.push({
      ruleId: 'ELEC-POWER-COVERAGE-NOTICE',
      category: 'electrical',
      severity: 'low',
      title: `电压推断覆盖率提示：${netsList.length} 个电源网络电压未知，相关过压/欠压与跨电压域规则未评估`,
      designators: Array.from(unknownVoltageDevices).sort(),
      nets: netsList,
      evidence: `检测到正电源引脚连接至未包含电压数值的网络（${netsList.join(', ')}），静态命名解析无法确定其电压，因此 ELEC-POWER-VOLTAGE-RANGE 与 ELEC-CROSS-VOLTAGE-DOMAIN 未覆盖这些网络（请勿将未告警视为已验证安全）。`,
      suggestion: '建议采用显式含电压值的电源网络命名（如 +3V3、VCC_5V、VIN_12V），或人工核对上述电源轨电压范围与跨电压域电平兼容。',
      autoFixable: false,
      reviewStatus: 'REVIEW_REQUIRED',
    });
  }

  // Layer 1.5: Cross-datasheet pin & thermal specification checks (includes project datasheets/*.json)
  findings.push(...runCrossDatasheetChecks(snapshot, profiles));

  if (!netlistAvailable) {
    for (const rid of [
      'ELEC-ISOLATED-COMPONENT',
      'ELEC-PASSIVE-SINGLE-ENDED-OPEN',
      'ELEC-POWER-RAIL-SHORT-RESISTOR',
      'ELEC-DIODE-POLARITY-REVERSED',
      'ELEC-POWER-VOLTAGE-RANGE',
      'ELEC-CROSS-VOLTAGE-DOMAIN',
      'DERATE-CAP-VOLTAGE',
      'ELEC-LED-CURRENT-LIMIT',
      'PROTO-I2C-MISSING-PULLUP',
      'ELEC-IC-UNCONNECTED-POWER',
    ]) {
      bumpSkipped(rid);
    }
  }

  const coverage: AuditCoverage = {
    unknownRailNets: Array.from(unknownVoltagePowerNets).sort(),
    unknownSupplySpecs: Array.from(unknownSupplySpecsSet).sort(),
    unknownCapRated: Array.from(unknownCapRatedSet).sort(),
    ...(unknownMinVoltageSet.size > 0 ? { unknownMinVoltage: Array.from(unknownMinVoltageSet).sort() } : {}),
    ...(netlistAvailable
      ? {}
      : {
          netlistUnavailable: true,
          skippedRules: [
            'ELEC-ISOLATED-COMPONENT',
            'ELEC-PASSIVE-SINGLE-ENDED-OPEN',
            'ELEC-POWER-RAIL-SHORT-RESISTOR',
            'ELEC-DIODE-POLARITY-REVERSED',
            'ELEC-POWER-VOLTAGE-RANGE',
            'ELEC-CROSS-VOLTAGE-DOMAIN',
            'DERATE-CAP-VOLTAGE',
            'ELEC-LED-CURRENT-LIMIT',
            'PROTO-I2C-MISSING-PULLUP',
            'ELEC-IC-UNCONNECTED-POWER',
          ],
        }),
    ...(Object.keys(skippedByRule).length > 0 ? { skippedByRule } : {}),
    ...(datasheetLoadWarnings.length > 0 ? { datasheetLoadWarnings } : {}),
  };

  return { findings, coverage };
}

/**
 * Layer 1 deterministic engineering rule engine (backwards-compatible `AuditFinding[]` return).
 */
export function runDeterministicAudit(
  snapshot: ProjectSnapshot,
  options?: DeterministicAuditOptions,
): AuditFinding[] {
  return runDeterministicAuditWithCoverage(snapshot, options).findings;
}
