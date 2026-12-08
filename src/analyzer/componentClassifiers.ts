// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';

const CRYSTAL_KEYWORD_RE =
  /\b(crystal|xtal|oscillator|resonator|tcxo|vcxo|mems\s*osc)\b|晶振|晶体|谐振器|振荡器/i;

export function isCrystalOrOscillator(c: ProjectComponent): boolean {
  if (/^(x|y|xtal|osc)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  const text = `${c.partNumber} ${c.displayName} ${c.value ?? ''} ${c.description ?? ''}`;
  if (CRYSTAL_KEYWORD_RE.test(text)) return true;
  // Standard passive designators (C/R/L/FB) or ESR/impedance test specs (e.g. "ESR:3Ω@100kHz", "600Ω@100MHz") are never crystals
  if (/^(c|r|rn|rp|ra|l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return false;
  if (/(?:esr|等效串联电阻|容值|电容|电感|磁珠|ferrite|bead|capacitor|inductor)/i.test(text)) return false;
  const cleaned = text.replace(/@\s*\d+(?:\.\d+)?\s*(?:mhz|khz)\b/gi, '');
  return /\b\d+(?:\.\d+)?\s*(?:mhz|khz)\b/i.test(cleaned);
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

export function isPolarizedCapacitor(c: ProjectComponent): boolean {
  if (!isCapacitor(c)) return false;
  if (/tantalum|electrolytic|polar|钽|电解/i.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`)) {
    return true;
  }
  return c.pins.some((p) => p.name === '+' || /^anode$/i.test(p.name));
}

export function isTantalumOrElectrolyticCapacitor(c: ProjectComponent): boolean {
  if (!isCapacitor(c)) return false;
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''} ${c.footprint ?? ''}`;
  const explicitTantalumOrElec =
    /\b(?:tantalum|electrolytic|al[-_ ]?elec|taj[a-z]\d{2,}[a-z0-9]*|t49[145][a-z]\d{2,}[a-z0-9]*|tps[a-e]\d{2,}[a-z0-9]*|case[-_ ]?[abcde](?:[-_]\d+)?|cpol)\b|钽电容|铝电解|电解电容|固态电解/i.test(
      text,
    );
  if (explicitTantalumOrElec) return true;
  if (/\b(mlcc|ceramic|c0g|np0|x5r|x7r|x6s|x7s)\b|陶瓷/i.test(text)) {
    return false;
  }
  return c.pins.some((p) => p.name === '+' || /^anode$/i.test(p.name));
}

export function isResistor(c: ProjectComponent): boolean {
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

export function isInductorOrBead(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  return (
    /^(l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(inductor|ferrite|bead|choke)\b|\d+(?:\.\d+)?\s*(?:nh|uh|µh|mh)\b|电感|磁珠/i.test(
      `${c.partNumber} ${c.displayName} ${c.value ?? ''}`,
    )
  );
}

export function isFuse(c: ProjectComponent): boolean {
  return (
    /^f(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(fuse|ptc|polyfuse|pptc)\b|保险丝|自恢复/i.test(`${c.partNumber} ${c.displayName}`)
  );
}

export function isTwoPinDiode(c: ProjectComponent): boolean {
  if (isLed(c)) return false;
  return (
    c.pins.length === 2 &&
    (/^d(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
      /\b(diode|schottky|zener|tvs)\b|二极管|肖特基|稳压管/i.test(`${c.partNumber} ${c.displayName}`))
  );
}

export function isBidirectionalTvsOrSuppressor(c: ProjectComponent): boolean {
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  return /\b(bi[-_ ]?dir(?:ectional)?|sm[abj]j?\d+ca|p[46]ke\d+ca|pesd)\b|双向/i.test(text);
}

export function isMechanicalOrMountingPart(c: ProjectComponent): boolean {
  if (c.pins.length > 2) return false;
  if (/^(screw|mh|hole|mount|fid|fiducial|logo|mark|standoff)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) {
    return true;
  }
  const text = `${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`;
  return /\b(mounting\s*hole|screw|fiducial|standoff|m[1-6]\s*hole)\b|螺丝|螺孔|定位孔|安装孔|固定孔|基准点|光学定位/i.test(
    text,
  );
}

export function isLed(c: ProjectComponent): boolean {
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

export function isTwoPinPassiveForOpenCheck(c: ProjectComponent): boolean {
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

export function isConnectorOrPassive(c: ProjectComponent): boolean {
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

export function isIcOrActive(c: ProjectComponent): boolean {
  // Standard IC designator prefix (U1, U?, U_LDO1) is always an active IC regardless of "USB" in description (e.g. CH340 USB-UART)
  if (/^u(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  if (isConnectorOrPassive(c)) return false;
  if (c.footprint && IC_FOOTPRINT_RE.test(c.footprint)) return true;
  return c.pins.length >= 5;
}

export function formatCompLabel(c: ProjectComponent): string {
  return /\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator;
}
