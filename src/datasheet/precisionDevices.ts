// SPDX-License-Identifier: AGPL-3.0-only
import type { DatasheetConstraintProfile } from './types.ts';

interface Device {
  model: string;
  pattern: string;
  revision: string;
  sha: string;
  operatingMin: number;
  supplyPage: string;
  addressTable: string;
  lcsc?: string;
}
const devices: Device[] = [
  {
    model: 'INA219',
    pattern: 'INA219',
    operatingMin: 3,
    revision: 'SBOS448G',
    supplyPage: 'pp.3,4,6',
    addressTable: 'p.14 Table 1',
    lcsc: 'C87469',
    sha: '58004eda854d07478e6fc6f4398c114f60a3bcf18d4877471c7c1a306d1fa1cb',
  },
  {
    model: 'INA226',
    pattern: 'INA226',
    operatingMin: 2.7,
    revision: 'SBOS547C',
    supplyPage: 'pp.3,4,6',
    addressTable: 'p.18 Table 6-2',
    lcsc: 'C49851',
    sha: 'd47ac326aebaaa45c5502c2a1000c8441e37808e8d3a0c961f8349827e705dcb',
  },
  {
    model: 'INA228',
    pattern: 'INA228',
    operatingMin: 2.7,
    revision: 'SLYS021A',
    supplyPage: 'pp.3–4',
    addressTable: 'p.19 Table 7-2',
    sha: '6dd06c522c1ea8847ca6c7486b35fc59fc9571a7129f4f3b26e15bdd453abaf9',
  },
  {
    model: 'ADS1015',
    pattern: 'ADS101[345]',
    operatingMin: 2,
    revision: 'SBAS473F',
    supplyPage: 'p.4 §6.1/6.3',
    addressTable: 'p.16 Table 7-2',
    sha: '4617aa3843b16d23264f5eff63b90b1afffefff7af97ae29f0eb8c5a153156d4',
  },
  {
    model: 'ADS1115',
    pattern: 'ADS111[345]',
    operatingMin: 2,
    revision: 'SBAS444E',
    supplyPage: 'p.4 §5.1/5.3',
    addressTable: 'p.20 Table 7-2',
    sha: 'eefff4d412ce2dcd7e659f47238edc9b2fa02e5971f2625af730502033701834',
  },
];

export const precisionProfiles = devices.map((d): DatasheetConstraintProfile => {
  const adc = d.model.startsWith('ADS');
  const family = adc ? d.model.slice(0, -1) + 'x' : d.model;
  const source = 'TI ' + d.revision + ' ' + d.supplyPage;
  return {
    profileId: family + (adc ? '-ADC' : '-CURRENT'),
    partNumberRegex: '^(?:TI[ -]+|Sensor_Energy_)?' + d.pattern + '(?:$|[A-Z][A-Z0-9./+-]*$)',
    ...(d.lcsc ? { lcscIds: [d.lcsc] } : {}),
    summary: 'TI ' + family + ' 供电范围 ' + d.operatingMin + '–5.5 V。地址引脚须按数据表配置。',
    manufacturer: 'Texas Instruments',
    verificationStatus: 'verified',
    evidenceTier: 'A_DATASHEET_ERRATA',
    documentSource: 'https://www.ti.com/lit/ds/symlink/' + d.model.toLowerCase() + '.pdf',
    documentRevision: d.revision,
    documentSha256: d.sha,
    deviceModel: 'sensor',
    voltageConstraints: {
      operatingRange: { min: d.operatingMin, max: 5.5, source },
      absoluteMaximum: { max: adc ? 7 : 6, ...(adc ? { min: -0.3 } : {}), source },
    },
    pinRules: [
      {
        pinNameRegex: adc ? '^ADDR$' : '^A[01]$',
        severity: 'medium',
        mustNotFloat: true,
        ruleCode: adc ? 'DS-ADS-ADDR-FLOAT' : 'DS-INA226-ADDR-FLOAT',
        sectionRef: 'TI ' + d.revision + ' ' + d.addressTable,
        title: family + ' 地址选择引脚悬空',
        requirement: '必须建立确定的 I²C 地址绑带状态。',
        suggestion: '核对目标地址，接到 GND、供电、SDA 或 SCL，并核对保持时间。',
      },
    ],
  };
});

// Use the identity of the trusted built-in, not a user-supplied profile ID.
export function precisionKind(p?: DatasheetConstraintProfile): 'adc' | 'monitor' | undefined {
  if (!p || !precisionProfiles.includes(p)) return undefined;
  return p.profileId.endsWith('-ADC') ? 'adc' : 'monitor';
}

// TI INA226 SBOS547C §8.3, INA219 SBOS448G p.27 and INA228 SLYS021A pp.3–4.
// A differential shunt input is not a logic input with a presumed VDD clamp.
export function isPrecisionAnalogPin(p: DatasheetConstraintProfile | undefined, pin: string): boolean {
  const kind = precisionKind(p);
  if (kind === 'monitor') return /^(?:V?IN[+−–-]|VBUS|VS[+]?)$/i.test(pin.trim());
  return kind === 'adc' && /^AIN[0-3]$/i.test(pin.trim());
}
