// SPDX-License-Identifier: AGPL-3.0-only
import type { DatasheetConstraintProfile, PinDatasheetRule } from './types.ts';
import { canonicalizeManufacturer } from './deviceIdentity.ts';

export type Rail = [pinNames: string, minV: number, maxV: number];
type Source = [manufacturer: string, url: string];
type Options = {
  source?: Source;
  second?: Rail;
  differential?: boolean;
  feedback?: number;
  groundPadPage?: number;
  lcsc?: string[];
  note?: string;
};

// Keep pin-specific limits separate from the global supply range. For example,
// treating VBUS as VDD on a PD controller would reject a valid 20 V contract.
export interface NamedSupplyProfile extends DatasheetConstraintProfile {
  rails: Rail[];
  negative?: string;
}

export function device(
  part: string, suffixes: string, page: string, hash: string | null,
  supply: Rail, ground: string, required = '', options: Options = {},
): NamedSupplyProfile {
  const [maker, documentSource] = options.source ??
    ['TEXAS INSTRUMENTS', `https://www.ti.com/lit/ds/symlink/${part.toLowerCase()}.pdf`];
  const manufacturer = canonicalizeManufacturer(maker) ?? maker;
  const module = part.includes('WROOM');
  const sectionRef = `${manufacturer} ${part} ${page} · Pin functions / supply`;
  const exactPartNumbers = [part, ...suffixes.split(' ').filter(Boolean).map(s => part + s)];
  if (part.startsWith('SN74')) exactPartNumbers.push(part.slice(2));
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = part.startsWith('SN74') ? '(?:SN)?' + part.slice(2) : part === 'MPU6050' ? 'MPU-?6050' : part;
  if (part === 'MPU6050') exactPartNumbers.push('MPU-6050');
  const suffix = suffixes ? `(?:${suffixes.split(' ').map(escape).join('|')})?` : '';
  const rails = options.second ? [supply, options.second] : [supply];
  // A component-wide rating is unsafe for independent rails, split supplies,
  // sense inputs, backup power and parts with internal regulator outputs.
  const common = !options.second && !options.differential &&
    !/^(?:INA|ADS|FUSB|TUSB322|DS3231|STM32G|GD32|TMC|BQ|DRV87|DRV88|MSP430FR69|MPU6050)/.test(part);
  const summary = rails.map(([pins, min, max]) => `${pins} ${min}–${max} V`).join('，');
  const pin = (names: string, role: string, ruleCode: string): PinDatasheetRule => ({
    pinNameRegex: `^(?:${names})$`, mustNotFloat: true, severity: 'high', ruleCode, sectionRef,
    title: `${part} ${role}悬空`, requirement: `正常工作时请连接${role}（${names}）。`,
    suggestion: `核对 ${part} 的引脚表和应用电路，确认${role}接线。供电条件：${summary}。`,
  });
  const pinRules = [pin(supply[0], '供电端', 'DS-SUPPLY-OPEN'), pin(ground, '参考端', 'DS-RETURN-OPEN')];
  if (module) {
    const id = part.split('-').slice(0, 2).join('');
    pinRules.push({ ...pin('EN|CHIP_EN|CHIP_PU', '使能端', `DS-${id}-EN-FLOAT`),
      mustNotConnectToNetRegex: '^(?:GND|VSS|0V)$', wrongNetRuleCode: `DS-${id}-EN-TIED-GND`,
      wrongNetTitle: `${part} EN 接地，模组保持关闭`, suggestion: '核对 EN 上拉与上电复位时序。' });
  } else if (required) pinRules.push(pin(required, '工作所需引脚', 'DS-FUNCTION-OPEN'));
  return {
    profileId: part + (module ? '-MOD' : '-IC'), partNumberRegex: `^${prefix}${suffix}$`,
    exactPartNumbers, pinRules, manufacturer, documentSource, rails,
    ...(options.lcsc ? { lcscIds: options.lcsc } : {}),
    ...(options.groundPadPage ? { epConnection: 'GND', epSectionRef: `${maker} ${part} p.${options.groundPadPage} · exposed pad` } : {}),
    ...(common ? { voltageConstraints: { operatingRange: { min: supply[1], max: supply[2], source: sectionRef } } } : {}),
    ...(options.differential ? { negative: ground } : {}),
    ...(options.feedback ? { fbVrefV: options.feedback } : {}),
    summary: `${part}：${summary}。${options.note ?? ''}`,
    ...(hash ? { documentSha256: hash, verificationStatus: 'verified', evidenceTier: 'A_DATASHEET_ERRATA' } : {}),
  };
}
