// SPDX-License-Identifier: AGPL-3.0-only
// Classification evidence only. Port voltages and current constraints are
// applied only with matching package, symbol pinout and BOM evidence.
export function powerFamily(mpn: string) {
  if (/^LT1117IST-(?:3\.3|5)#PBF$/i.test(mpn))
    return { kind: 'LDO', source: 'https://www.analog.com/en/products/lt1117.html' };
  if (/^XC6206P\d{2}2MR(?:-G)?$/i.test(mpn))
    return { kind: 'LDO', source: 'https://product.torexsemi.com/en/series/xc6206' };
  if (/^TPS709\d{2,3}DBV[RT]$/i.test(mpn))
    return { kind: 'LDO', source: 'https://www.ti.com/product/TPS709' };
  if (/^BQ25185DLH[RT]$/i.test(mpn))
    return { kind: 'Charger', source: 'https://www.ti.com/product/BQ25185' };
  if (/^TLV704(?:18|30|33|36|50)DBV[RT]$/i.test(mpn))
    return { kind: 'LDO', source: 'https://www.ti.com/product/TLV704' };
  if (/^ME6217C33M5G$/i.test(mpn))
    return {
      kind: 'LDO',
      source:
        'https://datasheet.lcsc.com/lcsc/1912111437_MICRONE-Nanjing-Micro-One-Elec-ME6217C33M5G_C427602.pdf',
    };
  if (/^BQ25120AYFP[RT]$/i.test(mpn))
    return { kind: 'Charger', source: 'https://www.ti.com/product/BQ25120A' };
  if (/^TPS7A20(?:\d{2,3})P?(?:DBV|DQN|DLX|YCH)[RT]$/i.test(mpn))
    return { kind: 'LDO', source: 'https://www.ti.com/product/TPS7A20', maxA: 0.3 };
  if (/^IP5355(?:_[A-Z]{4})?$/i.test(mpn))
    return {
      kind: 'Charger',
      source: 'https://www.injoinic.com/api/static/uploads/20250528/20250528153342_6836bc564df3d.pdf',
    };
}
export function devicePorts(mpn: string, count: number) {
  const socket =
    new Map([
      ['B-2100S14P-A110', 14],
      ['TYPE-C-31-M-12', 16],
      ['FPC-05F-20PH20', 22],
    ]).get(mpn) === count;
  const supply = new Map([
    ['K230', /^A?VDD/],
    ['RS128M32LD3D1LMZ-125BT', /^VDD/],
    ['W25Q128JWSIM', /^VCC$/],
  ]).get(mpn);
  return { socket, supply };
}

// TI SLUSDN8 §8.4.3, table 8-2. No interpolation, adjustable or reserved codes.
const fixedCodes = new Map<number, number>([
  [205000, 3.3],
  [162000, 2.5],
  [133000, 1.8],
  [105000, 1.5],
  [68100, 1.35],
  [56200, 1.2],
  [44200, 1.1],
  [36500, 1.05],
  [28700, 1],
  [23700, 0.95],
  [18700, 0.9],
  [15400, 0.85],
  [12100, 0.8],
]);
export function fixedCodeVoltage(
  ic: import('./universalGraph.ts').GraphPart,
  rail: string,
  ground: string | undefined,
  branch: import('./universalGraph.ts').GraphPart[],
) {
  if (!/^TPS6286[57]RQY[RT]$/i.test(ic.partNumber ?? '') || !rail || !ground || branch.length !== 1) return;
  const r = branch[0];
  if (r.kind !== 'R' || !r.si || !r.nodes.includes(ground) || !r.fitted) return;
  const pins = ic.endpoints;
  const pin = (number: string, role: string) =>
    pins.find((e) => e.number === number && e.role === role)?.node;
  const set = pin('6', 'VSET/MODE');
  if (
    !set ||
    !r.nodes.includes(set) ||
    new Set([ground, rail, set]).size !== 3 ||
    pin('8', 'VOS') !== rail ||
    pin('9', 'FB') !== rail ||
    pin('1', 'GND') !== ground ||
    pin('2', 'GND') !== ground ||
    !pin('3', 'VIN') ||
    !pin('7', 'SW') ||
    pins.filter((e) => e.node === set).length !== 1
  )
    return;
  const tolerance = Number(/(?:精度[:：]\s*|±)(?:±)?([\d.]+)%/.exec(r.description ?? '')?.[1]);
  if (!(tolerance > 0 && tolerance <= 1)) return;
  return fixedCodes.get(r.si);
}
