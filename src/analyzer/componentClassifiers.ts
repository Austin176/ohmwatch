// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';

const CRYSTAL_KW_RE = /\b(crystal|xtal|oscillator|resonator|tcxo|vcxo|mems\s*osc)\b|晶振|晶体|谐振器|振荡器/i;
const IC_FOOTPRINT_RE = /\b(sop|soic|tssop|msop|qfn|qfp|lqfp|bga|lga|to-252|to-263|sot-23-5|sot-223|esop|dip-\d+)\b/i;
const CONNECTOR_FOOTPRINT_RE = /\b(hdr|header|conn|jst|xh|ph\d|kf\d|terminal|testpoint)\b/i;

function componentDescription(c: ProjectComponent) {
  return `${c.partNumber} ${c.displayName} ${c.value ?? ''} ${c.description ?? ''}`;
}

export function hasOscillatorIdentity(c: ProjectComponent): boolean {
  if (/^(x|y|xtal|osc)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  const text = componentDescription(c);
  return CRYSTAL_KW_RE.test(text);
}

export function isCrystalOrOscillator(c: ProjectComponent): boolean {
  if (hasOscillatorIdentity(c)) return true;
  const text = componentDescription(c);
  if (/^(c|r|rn|rp|ra|l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return false;
  if (/(?:esr|等效串联电阻|容值|电容|电感|磁珠|ferrite|bead|capacitor|inductor)/i.test(text)) return false;
  return /\b\d+(?:\.\d+)?\s*(?:mhz|khz)\b/i.test(text.replace(/@\s*\d+(?:\.\d+)?\s*(?:mhz|khz)\b/gi, ''));
}

export function isCapacitor(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  if (/^(cn|conn|crystal|r|rn|rp|ra|l|fb|u|ic|q|d|led|j|p|h|sw|k|f|tp|usb|oled|screw|mh|bt|bat)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) return false;
  return (
    /^c(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /(?<![a-z])cap(?:acitor)?(?![a-z])|\b(mlcc|tantalum|electrolytic|c0(?:201|402|603|805)|c1206)\b|\d+(?:\.\d+)?\s*(?:pf|nf|uf|µf)|(?<![a-z0-9])\d+(?:\.\d+)?\s*[uµ](?=$|[\s,;:/)\-_])|电容|钽/i.test(
      `${c.partNumber} ${c.displayName} ${c.value ?? ''} ${c.footprint ?? ''}`,
    )
  );
}

export function isPolarizedCapacitor(c: ProjectComponent): boolean {
  if (!isCapacitor(c)) return false;
  return /tantalum|electrolytic|polar|钽|电解/i.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`) ||
    c.pins.some((p) => p.name === '+' || /^anode$/i.test(p.name));
}

export function isTantalumOrElectrolyticCapacitor(c: ProjectComponent): boolean {
  if (!isCapacitor(c)) return false;
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''} ${c.footprint ?? ''}`;
  if (/\b(?:tantalum|electrolytic|al[-_ ]?elec|taj[a-z]\d{2,}[a-z0-9]*|t49[145][a-z]\d{2,}[a-z0-9]*|tps[a-e]\d{2,}[a-z0-9]*|case[-_ ]?[abcde](?:[-_]\d+)?|cpol)\b|钽电容|铝电解|电解电容|固态电解/i.test(text)) return true;
  if (/\b(mlcc|ceramic|c0g|np0|x5r|x7r|x6s|x7s)\b|陶瓷/i.test(text)) return false;
  return c.pins.some((p) => p.name === '+' || /^anode$/i.test(p.name));
}

export function isResistor(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  if (/^(c|l|fb|u|ic|q|d|led|j|cn|conn|p|h|sw|k|f|tp|usb|oled|screw|mh|bt|bat)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) return false;
  return (
    /^r([npak]?\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /^(rn|rp|ra)\?$/i.test(c.designator) ||
    /(?<![a-z])res(?:istor)?(?![a-z])|res[-_ ]?array|network|yc164|yc124|\b(?:0(?:201|402|603|805|1206)wa[fj]|rc\d{4}|cr\d{4}|r0(?:201|402|603|805)|r1206)\b|排阻|电阻/i.test(
      `${c.partNumber} ${c.displayName} ${c.value ?? ''} ${c.footprint ?? ''}`,
    )
  );
}

// Shared by the BOM, electrical checks and simulation graph. NC/NM are
// assembly tokens in value fields only (a description can mention an NC pin).
export function isPopulated(c: Pick<ProjectComponent, 'addIntoBom' | 'value' | 'libraryValue' | 'description'> &
  { fitted?: boolean; displayName?: string }): boolean {
  return c.addIntoBom !== false && c.fitted !== false &&
    !/(?:^|[\s/,(;])(?:NM|NC)(?:$|[\s/),;])/i.test([c.value, c.libraryValue].join(' ')) &&
    !/\b(?:DNP|DNI|DNL|NO[\s-]+FIT)\b|不贴|不装/i.test([c.value, c.libraryValue, c.description, c.displayName].join(' '));
}

export function isPopulatedResistor(c: ProjectComponent): boolean {
  return isResistor(c) && isPopulated(c);
}

export function isInductorOrBead(c: ProjectComponent): boolean {
  if (isCrystalOrOscillator(c)) return false;
  return /^(l|fb)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) ||
    /\b(inductor|ferrite|bead|choke)\b|\d+(?:\.\d+)?\s*(?:nh|uh|µh|mh)\b|电感|磁珠/i.test(`${c.partNumber} ${c.displayName} ${c.value ?? ''}`);
}

export const isFuse = (c: ProjectComponent): boolean =>
  /^f(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) || /\b(fuse|ptc|polyfuse|pptc)\b|保险丝|自恢复/i.test(`${c.partNumber} ${c.displayName}`);

export const isTwoPinDiode = (c: ProjectComponent): boolean =>
  !isLed(c) && c.pins.length === 2 &&
  (/^d(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator) || /\b(diode|schottky|zener|tvs)\b|二极管|肖特基|稳压管/i.test(`${c.partNumber} ${c.displayName}`));

export function tvsDirection(c: ProjectComponent): 'bidirectional' | 'conflict' | 'other' {
  const text = [c.partNumber, c.displayName, c.description].join(' ');
  const bi = /\b(bi[-_ ]?dir(?:ectional)?|(?:sm[abj]j?|p[46]ke)\d+(?:\.\d+)?ca|pesd)\b|双向/i.test(text);
  if (!bi) return 'other';
  return /\b(uni[-_ ]?dir(?:ectional)?|(?:sm[abj]j?|p[46]ke)\d+(?:\.\d+)?a)\b|单向/i.test(text) ? 'conflict' : 'bidirectional';
}

export const isBidirectionalTvsOrSuppressor = (c: ProjectComponent): boolean => tvsDirection(c) === 'bidirectional';

export function isMechanicalOrMountingPart(c: ProjectComponent): boolean {
  if (c.pins.length > 2) return false;
  if (/^(screw|mh|hole|mount|fid|fiducial|logo|mark|standoff)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) return true;
  return /\b(mounting\s*hole|screw|fiducial|standoff|m[1-6]\s*hole)\b|螺丝|螺孔|定位孔|安装孔|固定孔|基准点|光学定位/i.test(`${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`);
}

export function isLed(c: ProjectComponent): boolean {
  if (c.pins.length > 4) return false;
  if (/^(rj|j|cn|conn|p|h|u|ic|usb|sw|k|r|c|l|fb|x|y|q|t|bt|bat|f|tp|mh|screw|oled|lcd|disp|cam|gps|esc|vtx|beep|boot)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) return false;
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  if (/不带\s*led|无\s*led|\b(?:no|without)\s+led\b/i.test(text)) return false;
  if (/\b(rj45|rj11|rj12|jack|socket|receptacle|conn|connector|header|jst|xh|sh1\.0|zh1\.5|ph2\.0|usb|type[-_ ]?c|terminal|switch|button)\b|插座|母座|连接器|排针|排母/i.test(text)) return false;
  return /^led(\d+|\?)$/i.test(c.designator) || /\bled\b|发光二极管/i.test(`${c.partNumber} ${c.displayName}`);
}

export function isTwoPinPassiveForOpenCheck(c: ProjectComponent): boolean {
  if (c.pins.length !== 2 || c.addIntoBom === false || isCrystalOrOscillator(c)) return false;
  if (/^(j|cn|conn|p|h|jp|sw|k|tp|mh|screw|bt|bat|ant|u|ic)(\d+|\?|_[a-z0-9_]+)?$/i.test(c.designator)) return false;
  if (/\b(short|jumper|header|conn|connector|testpoint|fiducial|switch|button)\b|排针|排母|跳线|测试点|短接/i.test(`${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`)) return false;
  return isResistor(c) || isCapacitor(c) || isInductorOrBead(c) || isFuse(c) || isLed(c) || isTwoPinDiode(c);
}

// Placement review needs a narrower classifier than isConnectorOrPassive.
// X is also used for crystals, and a USB controller is not a receptacle.
export function isConnectorPlacement(ref: string, footprint: string, part?: ProjectComponent): boolean {
  if (/^(?:r|c|rn|rp|ra|l|fb|d|led|tp|mh|y|xtal|osc)[_\d]/i.test(ref)) return false;
  if (/^(?:j|jp|cn|con|conn|p|usb|hdr|fpc|ffc|rj|dc|sim|sd|tf|tb|jst|xh|ph|vh)[_-]?\d/i.test(ref)) return true;
  const text = [footprint, part?.footprint, part?.partNumber, part?.displayName, part?.value].join(' ').replace(/_/g, ' ');
  if (/排针|排母|连接器|接插件|接线端子|插座|卡座|电源座|网口|\b(?:(?:pin|female|male)?[- ]?header|hdr|conn(?:ector)?|terminal(?:block)?|screw(?:terminal)?|socket|jack|jst|molex|fpc|ffc|rj45|dc[- ]?(?:jack|socket|power)|(?:micro[- ]?)?(?:sd|sim|tf)[- ]?(?:card|socket|slot)?|card|xh|ph|vh|kf\d+)(?=\b|\d)/i.test(text)) return true;
  return /\b(?:usb[- ]?(?:type[- ]?)?[abc]|type[- ]?c|usb[- ]?(?:smd|tht|th|micro|mini|receptacle))\b/i.test(text)
    && !/\b(?:controller|esd|tvs|switch|hub|driver|phy|uart)\b/i.test(text);
}

export function isConnectorOrPassive(c: ProjectComponent): boolean {
  if (isResistor(c) || isCapacitor(c) || isInductorOrBead(c) || isFuse(c) || isTwoPinDiode(c) || isCrystalOrOscillator(c)) return true;
  if (c.footprint && CONNECTOR_FOOTPRINT_RE.test(c.footprint)) return true;
  if (/^(j|cn|p|h|x|sw|k|bt|bat|tp|mh|f|fb|l|r|rn|rp|ra|c|d|led|q|y)(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  return /\b(type[-_ ]?c|usbc|usb|conn|connector|header|pinheader|socket|terminal|jst|xh|ph2?\.?0?|kf\d+|gh1\.25|sh1\.0|molex|fpc|ffc|sw|switch|button)\b|排针|排母|端子|连接器|插座|电池座|开关/i.test(
    `${c.designator} ${c.partNumber} ${c.displayName} ${c.description ?? ''}`,
  );
}

export function isSinglePinBomAccessoryPlaceholder(c: ProjectComponent): boolean {
  if (c.pins.length !== 1) return false;
  const text = `${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`;
  return (
    /^(?:cn|conn|j|p|tp)\d*$/i.test(c.designator.trim()) ||
    /\b(?:plug|housing|mating|shell|tab|pad|wj15edgk)\b|胶壳|插头|配对|焊盘/i.test(text)
  );
}

export function isNonIcHeaderOrPad(c: ProjectComponent): boolean {
  const text = `${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`;
  if (c.pins.length <= 2 && (isFuse(c) || /焊盘|\b(?:bat\s*tab|pad|test[-_ ]?point|tp|tab|fiducial)\b/i.test(text))) {
    return true;
  }
  return /\b(?:pin[-_ ]?header|female[-_ ]?header|2\.54[-_ ]?2\s*[*x×]\s*\d+|1\s*[*x×]\s*\d+p|hdr[-_ ]?\d|terminal[-_ ]?block)\b|排针|排母|直插排|接插件|接线端子|焊盘/i.test(text);
}

export function isIcOrActive(c: ProjectComponent): boolean {
  if (isNonIcHeaderOrPad(c)) return false;
  if (/^u(\d+|\?|_[a-z0-9_]+)$/i.test(c.designator)) return true;
  if (isConnectorOrPassive(c)) return false;
  return Boolean(c.footprint && IC_FOOTPRINT_RE.test(c.footprint)) || c.pins.length >= 5;
}

export const formatCompLabel = (c: ProjectComponent): string => (/\?$/.test(c.designator) ? `${c.designator}[${c.partNumber}]` : c.designator);
