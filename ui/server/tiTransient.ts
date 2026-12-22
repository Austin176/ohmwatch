// SPDX-License-Identifier: AGPL-3.0-only
import type { TiNetwork } from '../src/lib/tiPeriphery.ts';
import { createHash } from 'node:crypto';
export const fixtures = {
  TPS62825DMQR: {
    file: 'TPS62825_TRANS.LIB',
    zip: 'SLVMCL1',
    sha: 'd9467a5e4718d87c0c310e0236d22df6c8e45d22f31b788942bacc5d2bed1f24',
    nominal: 1.2,
    endUs: 1750,
    stepUs: 1500,
  },
  TLV75518PDBVR: {
    file: 'TLV75518P_TRANS.LIB',
    zip: 'SBVM840',
    sha: '0bd1bceca2aca3ca91658e8c05b99553bfbef1ee6d40ee635308251518dc04d7',
    nominal: 1.8,
    endUs: 600,
    stepUs: 350,
  },
};
export type Fixture = keyof typeof fixtures;
export function tiTransient(part: Fixture, bytes: Buffer, network?: TiNetwork) {
  const spec = fixtures[part];
  if (createHash('sha256').update(bytes).digest('hex') !== spec.sha)
    throw Error('TI model revision mismatch');
  let lib = bytes.toString('latin1');
  lib = lib.slice(lib.search(/^\.subckt/im));
  lib = convertTiLibrary(lib);
  const buck = part === 'TPS62825DMQR';
  const b = network?.buck;
  if (network && buck !== !!b) throw Error('TI peripheral mismatch');
  const circuit = buck
    ? [
        'Vin in 0 5',
        'Ven en 0 PWL(0 0 1u 0 2u 3.3)',
        'X1 en fb 0 sw in pg TPS62825_TRANS',
        'Rpg in pg 100k',
        'L1 sw out ' + (b?.l ?? '470n'),
        ...(b?.feed === 0 ? [] : ['Cff out fb ' + (b?.feed ?? '120p')]),
        'R1 out fb ' + (b?.top ?? '100k'),
        'R2 fb 0 ' + (b?.bottom ?? '100k'),
        'C1 out 0 ' + (network?.cout ?? '56u'),
      ]
    : [
        'Vin in 0 PWL(0 0 1u 0 2u 5)',
        'X1 in 0 in out nc TLV75518P_TRANS',
        'C1 out 0 ' + (network?.cout ?? '5u'),
      ];
  const s = spec.stepUs;
  return [
    'OhmWatch TI ' + part,
    ...circuit,
    'Rout out 0 100k',
    `I1 out 0 PWL(0 0 ${s - 150}u 0 ${s - 140}u 0.05 ${s}u 0.05 ${s + 1}u 0.2 ${s + 100}u 0.2 ${s + 101}u 0.05)`,
    '.options filetype=ascii method=gear' + (buck ? ' cshunt=10f reltol=0.003 itl4=100' : ''),
    '.save v(out)',
    '.tran ' + (buck ? '100n' : '50n') + ' ' + spec.endUs + 'u',
    lib,
    '.end',
    '',
  ].join('\n');
}

export function convertTiLibrary(lib: string) {
  // WASM lacks XSPICE. Smooth log resistance for switches, clipped ramps for tables.
  function convert(lib: string) {
    const models = new Map<string, Record<string, string>>();
    lib = lib.replace(/^\.model\s+(\S+)\s+vswitch\s+([^\r\n]+)/gim, (_, name, params: string) => {
      const ps = Object.fromEntries(
        params
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .map((pair) => pair.split('=')),
      );
      models.set(name.toLowerCase(), ps);
      return '';
    });
    return lib.replace(/^s(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gim, (line, id, a, b, c, d, k) => {
      const m = models.get(k.toLowerCase());
      if (!m) return line;
      const x = `min(1,max(0,(v(${c},${d})-(${m.voff}))/((${m.von})-(${m.voff}))))`;
      return `B${id} ${a} ${b} I=v(${a},${b})*exp(-ln(${m.roff})+ln(${m.roff}/${m.ron})*(${x})^2*(3-2*${x}))`;
    });
  }
  lib = convert(lib);

  lib = lib
    .replace(/\r?\n\+\s*/g, ' ')
    .replace(
      /^([eg])(\S+)\s+(\S+)\s+(\S+)\s+table\s*\{([^}]+)\}\s*(.*)$/gim,
      (_, t, id, a, b, x, ps: string) => {
        const pts = [...ps.matchAll(/\(([-\w.]+),([-\w.]+)\)/g)].map((p) => p.slice(1));
        const ramps = pts.slice(1).map(([u, v], i) => {
          const [prevX, prevY] = pts[i];
          return `+((${v})-(${prevY}))*min(1,max(0,(${x}-(${prevX}))/((${u})-(${prevX}))))`;
        });
        return `B${id} ${a} ${b} ${t.toUpperCase() === 'E' ? 'V' : 'I'}=${pts[0][1]}${ramps.join('')}`;
      },
    );

  return lib;
}
