// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';

export type PassivePackage = '0402' | '0603' | '0805';

export type PassiveRole = 'res_10k' | 'res_4k7' | 'res_2k2' | 'res_5k1' | 'cap_100n';

export interface PassivePartSpec {
  role: PassiveRole;
  package: PassivePackage;
  lcscId: string;
  partNumber: string;
  value: string;
  ratedVoltage: string;
  specSummary: string;
  designatorPrefix: 'R' | 'C';
}

/**
 * Verified JLCPCB SMT Basic Library passive parts (verified via local `lceda-pro`
 * `lib_Device.getByLcscIds` against EasyEDA Pro V4.1.126 system library).
 */
export const VERIFIED_BASIC_PASSIVE_CATALOG: Record<PassivePackage, Record<PassiveRole, PassivePartSpec>> = {
  '0402': {
    res_10k: {
      role: 'res_10k',
      package: '0402',
      lcscId: 'C25744',
      partNumber: '0402WGF1002TCE',
      value: '10kΩ',
      ratedVoltage: '50V',
      specSummary: '10kΩ ±1% 62.5mW 50V 0402 立创基础库',
      designatorPrefix: 'R',
    },
    res_4k7: {
      role: 'res_4k7',
      package: '0402',
      lcscId: 'C25900',
      partNumber: '0402WGF4701TCE',
      value: '4.7kΩ',
      ratedVoltage: '50V',
      specSummary: '4.7kΩ ±1% 62.5mW 50V 0402 立创基础库',
      designatorPrefix: 'R',
    },
    res_2k2: {
      role: 'res_2k2',
      package: '0402',
      lcscId: 'C25879',
      partNumber: '0402WGF2201TCE',
      value: '2.2kΩ',
      ratedVoltage: '50V',
      specSummary: '2.2kΩ ±1% 62.5mW 50V 0402 立创基础库',
      designatorPrefix: 'R',
    },
    res_5k1: {
      role: 'res_5k1',
      package: '0402',
      lcscId: 'C25905',
      partNumber: '0402WGF5101TCE',
      value: '5.1kΩ',
      ratedVoltage: '50V',
      specSummary: '5.1kΩ ±1% 62.5mW 50V 0402 立创基础库',
      designatorPrefix: 'R',
    },
    cap_100n: {
      role: 'cap_100n',
      package: '0402',
      lcscId: 'C1525',
      partNumber: 'CL05B104KO5NNNC',
      value: '100nF',
      ratedVoltage: '16V',
      specSummary: '100nF 16V X7R ±10% 0402 立创基础库',
      designatorPrefix: 'C',
    },
  },
  '0603': {
    res_10k: {
      role: 'res_10k',
      package: '0603',
      lcscId: 'C25804',
      partNumber: '0603WAF1002T5E',
      value: '10kΩ',
      ratedVoltage: '75V',
      specSummary: '10kΩ ±1% 100mW 75V 0603 立创基础库',
      designatorPrefix: 'R',
    },
    res_4k7: {
      role: 'res_4k7',
      package: '0603',
      lcscId: 'C23162',
      partNumber: '0603WAF4701T5E',
      value: '4.7kΩ',
      ratedVoltage: '75V',
      specSummary: '4.7kΩ ±1% 100mW 75V 0603 立创基础库',
      designatorPrefix: 'R',
    },
    res_2k2: {
      role: 'res_2k2',
      package: '0603',
      lcscId: 'C4190',
      partNumber: '0603WAF2201T5E',
      value: '2.2kΩ',
      ratedVoltage: '75V',
      specSummary: '2.2kΩ ±1% 100mW 75V 0603 立创基础库',
      designatorPrefix: 'R',
    },
    res_5k1: {
      role: 'res_5k1',
      package: '0603',
      lcscId: 'C23186',
      partNumber: '0603WAF5101T5E',
      value: '5.1kΩ',
      ratedVoltage: '75V',
      specSummary: '5.1kΩ ±1% 100mW 75V 0603 立创基础库',
      designatorPrefix: 'R',
    },
    cap_100n: {
      role: 'cap_100n',
      package: '0603',
      lcscId: 'C14663',
      partNumber: 'CC0603KRX7R9BB104',
      value: '100nF',
      ratedVoltage: '50V',
      specSummary: '100nF 50V X7R ±10% 0603 立创基础库',
      designatorPrefix: 'C',
    },
  },
  '0805': {
    res_10k: {
      role: 'res_10k',
      package: '0805',
      lcscId: 'C17414',
      partNumber: '0805W8F1002T5E_C17414',
      value: '10kΩ',
      ratedVoltage: '150V',
      specSummary: '10kΩ ±1% 125mW 150V 0805 立创基础库',
      designatorPrefix: 'R',
    },
    res_4k7: {
      role: 'res_4k7',
      package: '0805',
      lcscId: 'C17673',
      partNumber: '0805W8F4701T5E',
      value: '4.7kΩ',
      ratedVoltage: '150V',
      specSummary: '4.7kΩ ±1% 125mW 150V 0805 立创基础库',
      designatorPrefix: 'R',
    },
    res_2k2: {
      role: 'res_2k2',
      package: '0805',
      lcscId: 'C17520',
      partNumber: '0805W8F2201T5E',
      value: '2.2kΩ',
      ratedVoltage: '150V',
      specSummary: '2.2kΩ ±1% 125mW 150V 0805 立创基础库',
      designatorPrefix: 'R',
    },
    res_5k1: {
      role: 'res_5k1',
      package: '0805',
      lcscId: 'C27834',
      partNumber: '0805W8F5101T5E',
      value: '5.1kΩ',
      ratedVoltage: '150V',
      specSummary: '5.1kΩ ±1% 125mW 150V 0805 立创基础库',
      designatorPrefix: 'R',
    },
    cap_100n: {
      role: 'cap_100n',
      package: '0805',
      lcscId: 'C49678',
      partNumber: 'CC0805KRX7R9BB104',
      value: '100nF',
      ratedVoltage: '50V',
      specSummary: '100nF 50V X7R ±10% 0805 立创基础库',
      designatorPrefix: 'C',
    },
  },
};

export function isSupportedPassivePackage(value: string): value is PassivePackage {
  return value === '0402' || value === '0603' || value === '0805';
}

export function resolvePassivePart(role: PassiveRole, pkg: PassivePackage): PassivePartSpec {
  return { ...VERIFIED_BASIC_PASSIVE_CATALOG[pkg][role] };
}

export interface DetectedPackageResult {
  package: PassivePackage;
  counts: Record<PassivePackage, number>;
  source: 'override' | 'detected' | 'default';
}

const PKG_PATTERNS: Array<{ pkg: PassivePackage; regex: RegExp }> = [
  { pkg: '0402', regex: /(?:^|[^0-9])0402(?:[^0-9]|$)/ },
  { pkg: '0603', regex: /(?:^|[^0-9])0603(?:[^0-9]|$)/ },
  { pkg: '0805', regex: /(?:^|[^0-9])0805(?:[^0-9]|$)/ },
];

/**
 * Inspects passive components (R/C/L) in the snapshot to choose the board's dominant SMD
 * footprint (`0402` / `0603` / `0805`), falling back cleanly to `0603` on ties or absence.
 */
export function detectDominantSmdPackage(
  snapshot: ProjectSnapshot,
  override?: PassivePackage,
): DetectedPackageResult {
  const counts: Record<PassivePackage, number> = { '0402': 0, '0603': 0, '0805': 0 };
  for (const c of snapshot.components) {
    if (c.addIntoBom === false) continue;
    if (!/^[RCL]\d+/i.test(c.designator.trim()) && c.pins.length !== 2) continue;
    const hay = `${c.footprint ?? ''} ${c.partNumber ?? ''} ${c.displayName ?? ''}`;
    for (const { pkg, regex } of PKG_PATTERNS) {
      if (regex.test(hay)) {
        counts[pkg]++;
        break;
      }
    }
  }

  if (override) {
    return { package: override, counts, source: 'override' };
  }

  const total = counts['0402'] + counts['0603'] + counts['0805'];
  if (total === 0) {
    return { package: '0603', counts, source: 'default' };
  }

  // Tie-break preference: 0603 > 0402 > 0805
  const ordered: PassivePackage[] = ['0603', '0402', '0805'];
  let best: PassivePackage = '0603';
  for (const pkg of ordered) {
    if (counts[pkg] > counts[best]) {
      best = pkg;
    }
  }
  return { package: best, counts, source: 'detected' };
}
