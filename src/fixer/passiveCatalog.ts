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

const mkRes = (pkg: PassivePackage, role: PassiveRole, lcscId: string, partNumber: string, value: string, pwr: string, ratedVoltage: string): PassivePartSpec => ({
  role, package: pkg, lcscId, partNumber, value, ratedVoltage,
  specSummary: `${value} ±1% ${pwr} ${ratedVoltage} ${pkg} 立创基础库`, designatorPrefix: 'R',
});
const mkCap = (pkg: PassivePackage, lcscId: string, partNumber: string, ratedVoltage: string): PassivePartSpec => ({
  role: 'cap_100n', package: pkg, lcscId, partNumber, value: '100nF', ratedVoltage,
  specSummary: `100nF ${ratedVoltage} X7R ±10% ${pkg} 立创基础库`, designatorPrefix: 'C',
});

export const VERIFIED_BASIC_PASSIVE_CATALOG: Record<PassivePackage, Record<PassiveRole, PassivePartSpec>> = {
  '0402': {
    res_10k: mkRes('0402', 'res_10k', 'C25744', '0402WGF1002TCE', '10kΩ', '62.5mW', '50V'),
    res_4k7: mkRes('0402', 'res_4k7', 'C25900', '0402WGF4701TCE', '4.7kΩ', '62.5mW', '50V'),
    res_2k2: mkRes('0402', 'res_2k2', 'C25879', '0402WGF2201TCE', '2.2kΩ', '62.5mW', '50V'),
    res_5k1: mkRes('0402', 'res_5k1', 'C25905', '0402WGF5101TCE', '5.1kΩ', '62.5mW', '50V'),
    cap_100n: mkCap('0402', 'C1525', 'CL05B104KO5NNNC', '16V'),
  },
  '0603': {
    res_10k: mkRes('0603', 'res_10k', 'C25804', '0603WAF1002T5E', '10kΩ', '100mW', '75V'),
    res_4k7: mkRes('0603', 'res_4k7', 'C23162', '0603WAF4701T5E', '4.7kΩ', '100mW', '75V'),
    res_2k2: mkRes('0603', 'res_2k2', 'C4190', '0603WAF2201T5E', '2.2kΩ', '100mW', '75V'),
    res_5k1: mkRes('0603', 'res_5k1', 'C23186', '0603WAF5101T5E', '5.1kΩ', '100mW', '75V'),
    cap_100n: mkCap('0603', 'C14663', 'CC0603KRX7R9BB104', '50V'),
  },
  '0805': {
    res_10k: mkRes('0805', 'res_10k', 'C17414', '0805W8F1002T5E_C17414', '10kΩ', '125mW', '150V'),
    res_4k7: mkRes('0805', 'res_4k7', 'C17673', '0805W8F4701T5E', '4.7kΩ', '125mW', '150V'),
    res_2k2: mkRes('0805', 'res_2k2', 'C17520', '0805W8F2201T5E', '2.2kΩ', '125mW', '150V'),
    res_5k1: mkRes('0805', 'res_5k1', 'C27834', '0805W8F5101T5E', '5.1kΩ', '125mW', '150V'),
    cap_100n: mkCap('0805', 'C49678', 'CC0805KRX7R9BB104', '50V'),
  },
};

export const isSupportedPassivePackage = (value: string): value is PassivePackage =>
  value === '0402' || value === '0603' || value === '0805';

export const resolvePassivePart = (role: PassiveRole, pkg: PassivePackage): PassivePartSpec =>
  ({ ...VERIFIED_BASIC_PASSIVE_CATALOG[pkg][role] });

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

export function detectDominantSmdPackage(snapshot: ProjectSnapshot, override?: PassivePackage): DetectedPackageResult {
  const counts: Record<PassivePackage, number> = { '0402': 0, '0603': 0, '0805': 0 };
  for (const c of snapshot.components) {
    if (c.addIntoBom === false || (!/^[RCL]\d+/i.test(c.designator.trim()) && c.pins.length !== 2)) continue;
    const hay = `${c.footprint ?? ''} ${c.partNumber ?? ''} ${c.displayName ?? ''}`;
    const hit = PKG_PATTERNS.find(({ regex }) => regex.test(hay));
    if (hit) counts[hit.pkg]++;
  }
  if (override) return { package: override, counts, source: 'override' };
  if (counts['0402'] + counts['0603'] + counts['0805'] === 0) return { package: '0603', counts, source: 'default' };
  let best: PassivePackage = '0603';
  for (const pkg of ['0603', '0402', '0805'] as const) if (counts[pkg] > counts[best]) best = pkg;
  return { package: best, counts, source: 'detected' };
}
