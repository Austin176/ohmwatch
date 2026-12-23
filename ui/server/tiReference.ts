// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readZipEntriesSafely } from '../../src/gerber/gerberImporter.ts';
import { simulate } from '../src/lib/spiceEngine.ts';
import { summarizeTransient } from '../src/lib/transientPlot.ts';
import { convertTiLibrary, fixtures, tiTransient } from './tiTransient.ts';

const controller = 'LM5050MKX-1/NOPB';
const revision = '3b1282f19a01c53a46e9089e2129d012398273e95a710b2a3858d13f106b54af';
const specs = {
  TLV8542RUGR: {
    names: 'OUTA INA- INA+ V- INB+ INB- OUTB V+',
    pkg: /^X2-QFN-8\(1\.5x1\.5\)$/i,
    zip: 'snom625',
  },
  OPA2192IDR: { names: 'VOUTA VINA- VINA+ VSS VINB+ VINB- VOUTB VDD', pkg: /^SOIC-8$/i, zip: 'sbom862f' },
  TPS61240YFFR: { names: 'VIN GND L VOUT EN FB', pkg: /^DSBGA-6$/i, zip: 'SLVMAT6A' },
  [controller]: { names: 'VS GND OFF IN GATE OUT', pkg: /^TSOT-23-6$/i, zip: 'SNVM010' },
  TPS62825DMQR: {
    names: 'EN PG FB GND SW VIN',
    pkg: /^VSON-6(?:\(1\.5x1\.5\))?$/i,
    zip: fixtures.TPS62825DMQR.zip,
  },
  TLV75518PDBVR: { names: 'IN GND EN NC OUT', pkg: /^SOT-23-5$/i, zip: fixtures.TLV75518PDBVR.zip },
};
export function referencePart(j: {
  partNumber?: string;
  footprint?: string;
  manufacturer?: string;
  pins: { name: string; number: string }[];
}) {
  const key = j.partNumber?.toUpperCase() as keyof typeof specs;
  if (!Object.hasOwn(specs, key)) return;
  const spec = specs[key],
    names = spec.names.split(' ');
  if (
    !/^(?:TI\b|Texas Instruments\b|德州仪器)/i.test(j.manufacturer ?? '') ||
    !spec.pkg.test(j.footprint ?? '') ||
    names.length !== j.pins.length ||
    !names.every((n, i) =>
      j.pins.some(
        (p) =>
          p.number === (key === 'TPS61240YFFR' ? ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'][i] : String(i + 1)) &&
          p.name.toUpperCase() === n,
      ),
    )
  )
    return;
  return { key, url: 'https://www.ti.com/lit/zip/' + spec.zip } as const;
}
function unpack(bytes: Buffer) {
  const z = readZipEntriesSafely(bytes, {
    maxArchiveBytes: 25e6,
    maxEntryCount: 256,
    maxSingleFileBytes: 8e6,
    maxTotalUncompressedBytes: 32e6,
    maxCompressionRatio: 100,
  });
  // The pinned TI package also contains a highly compressed OrCAD design.
  // Keep that entry rejected. Only read the separately hash-pinned LIB.
  const skippedDesign =
    z.securityIssues.length === 1 &&
    z.securityIssues[0].code === 'ZIP_BOMB_RATIO' &&
    z.securityIssues[0].entryPath === 'SLVMAT6/TPS61240_PSPICE_TRANS/TPS61240_TRANS.DSN' &&
    createHash('sha256').update(bytes).digest('hex') ===
      '379fae5a3c8dd4c74b3e0cb65625a1632b4263d232a96e9313aa61d096bb6219';
  if ((z.securityIssues.length && !skippedDesign) || !z.entries.length) throw Error('TI 归档检查失败');
  return z.entries;
}
export type AmplifierKey = 'TLV8542RUGR' | 'OPA2192IDR';
export function amplifierLibrary(key: AmplifierKey, zip: Buffer) {
  const tlv = key === 'TLV8542RUGR';
  const sha256 = tlv
    ? '2c9f14c72467a5549e413be8be0025d3ee6eb2787a43bcced737ec60cfd5e539'
    : '1c438e45e978ffaf5aa13c7e2bb18ad5da70259775522ec41f47633a5db99033';
  const archive = tlv
    ? '771e455b6420b79744b5127ee71da065c895079985ba9c276d7d0757d4397844'
    : '07c9eb54287a98b31d8c3e54517203d3f2efc9a91cd28e726703fae3d4c4be4e';
  if (createHash('sha256').update(zip).digest('hex') !== archive) throw Error('TI 运放归档版本不匹配');
  const lib = unpack(zip).find((e) => e.relativePath === (tlv ? 'TLV8542.LIB' : 'OPAx192.LIB'));
  if (!lib || createHash('sha256').update(lib.content).digest('hex') !== sha256)
    throw Error('TI 运放库版本不匹配');
  const raw = lib.content.toString('latin1').replace(/\r/g, '');
  // The pinned OPAx192 has two clamped current tables and five VSWITCH models.
  // Use ngspice PWL and threshold hysteresis for these DC tests only.
  const body = tlv
    ? raw
    : raw
        .replace(
          /G1 IOUT\+ IOUT- TABLE .*\n((?:\+.*\n)+)/g,
          (_, lines: string) =>
            'B1 IOUT+ IOUT- I=pwl(max(0,min(68.9,V(VC+,VC-))),' +
            [...lines.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]).join(',') +
            ')\n',
        )
        .replaceAll('VSWITCH ROFF=1E9 RON=10M VOFF=0.0V VON=10MV', 'SW(ROFF=1E9 RON=10M VT=5m VH=5m)')
        .replaceAll('VSWITCH(RON=50 ROFF=1E12 VON=700E-3 VOFF=100E-3)', 'SW(RON=50 ROFF=1E12 VT=0.4 VH=0.3)')
        .replaceAll(
          'VSWITCH(RON=1E-3 ROFF=1E9 VON=900E-3 VOFF=800E-3)',
          'SW(RON=1E-3 ROFF=1E9 VT=0.85 VH=0.05)',
        );
  return { body, sha256 };
}
export async function runReference(key: keyof typeof specs, zip: Buffer) {
  if (key === 'TLV8542RUGR' || key === 'OPA2192IDR') {
    const { body, sha256 } = amplifierLibrary(key, zip);
    const tlv = key === 'TLV8542RUGR';
    const input = [
      'Dual DC reference',
      'Vcc vdd 0 ' + (tlv ? 1.8 : 5),
      'Vin in 0 0.9',
      'Ecom neg 0 in 0 1',
      tlv ? 'Xa 0 vdd a in a TLV8542' : 'Xa in a vdd 0 a OPAx192',
      tlv ? 'Xb 0 vdd b neg b TLV8542' : 'Xb neg b vdd 0 b OPAx192',
      'Ra a 0 1meg',
      'Rb b 0 1meg',
      body,
      '.save v(a) v(b) i(vcc)',
      '.options filetype=ascii',
      '.dc Vin 0.2 1.6 0.1',
      '.end',
      '',
    ].join('\n');
    const plot = await simulate(input, true);
    const trace = (name: string) => plot.traces.find((t) => t.name === name)?.y;
    const a = trace('v(a)'),
      b = trace('v(b)'),
      supply = trace('i(vcc)');
    if (
      plot.warnings.length ||
      plot.x.length !== 15 ||
      !a ||
      !b ||
      !supply ||
      !plot.x.every(
        (x, i) =>
          Math.abs(x - (0.2 + 0.1 * i)) < 1e-6 &&
          Math.abs(a[i] - x) < 0.002 &&
          Math.abs(b[i] - x) < 0.002 &&
          supply[i] < 0 &&
          Number.isFinite(supply[i]),
      )
    )
      throw Error('双通道跟随扫点超差或供电异常');
    return {
      sha256,
      condition:
        (tlv ? '1.8 V 原库' : '5 V 表格分段线性化、开关滞回近似') +
        ' · 两单通道实例同步扫 0.2–1.6 V，各 1 MΩ，误差 <2 mV 为台架判据，不含通道串扰及动态验证',
      stats: {
        samples: plot.x.length,
        last: a.at(-1)!,
        peak: Math.max(...a),
        low: Math.min(...b),
        high: Math.max(...b),
        warnings: plot.warnings,
      },
    };
  }
  const entries = unpack(zip);
  if (key === 'TPS61240YFFR') {
    const lib = entries.find((e) => e.relativePath.endsWith('/TPS61240_TRANS.LIB'));
    if (!lib) throw Error('缺少 TPS61240 瞬态库');
    const input = boostDeck(lib.content);
    const plot = await simulate(input, true);
    const out = plot.traces.find((t) => t.name === 'v(out)')?.y;
    const enable = plot.traces.find((t) => t.name === 'v(x1.u4_n02322)')?.y;
    if (!out || !enable || plot.x.at(-1)! < 0.001799 || !enable.slice(-1000).every((v) => v > 0.9))
      throw Error('启动时长不足或内部使能未保持');
    const tail = out.slice(-1000);
    return {
      sha256: boostHash,
      condition:
        '3.6 V / 1 µH / 20 µF / 500 Ω · 假设 DCR 50 mΩ、ESR 10 mΩ，跳过直流初态，插值采样，末 100 µs · 未验证过冲及稳定性',
      stats: {
        samples: out.length,
        last: out.at(-1)!,
        peak: Math.max(...out),
        low: Math.min(...tail),
        high: Math.max(...tail),
        warnings: plot.warnings,
      },
    };
  }
  if (key !== controller) {
    const f = fixtures[key],
      e = entries.find((e) => e.relativePath.split('/').pop()?.toUpperCase() === f.file);
    if (!e) throw Error('TI 型号不匹配');
    const input = tiTransient(key, e.content);
    const { plot, ...stats } = summarizeTransient(await simulate(input, true), { ...f, input });
    if (Math.abs(stats.last / f.nominal - 1) > 0.05) throw Error('末值偏差超过 5%');
    return { sha256: f.sha, condition: '5 V · 50→200→50 mA · 末值 ±5% 筛查', stats };
  }
  const inner = entries.find((e) => e.relativePath === 'LM5050_PSPICE.zip');
  const lib = inner && unpack(inner.content).find((e) => e.relativePath.endsWith('/Library/LM5050-1.LIB'));
  if (!lib || createHash('sha256').update(lib.content).digest('hex') !== revision)
    throw Error('LM5050-1 库版本不匹配');
  // DC only. No propagation delay, switch in the OFF/ON gap approximated by hysteresis.
  // Remove unsupported diode breakdown fit and zero high-injection parameter.
  const body = convertTiLibrary(
    lib.content
      .toString('latin1')
      .replace(/VSWITCH (.*) TD=\S+/g, 'SW $1')
      .replace(/VSWITCH (.*) Voff=.*$/gm, 'SW $1 VT=0.55 VH=0.45')
      .replace(/\b(?:Ibvl|Nbvl|Tbv1)=\S+?(?=[ )])/gi, '')
      .replace('Ikf=0 ', '')
      .replace(/\(([-\w.]+) ([-\w.]+)\)/g, '($1,$2)'),
  );
  const input = [
    'LM5050 DC',
    'Vin in 0 12',
    'Vout out 0 11.9',
    'Voff off 0 0',
    'Rload gate in 10Meg',
    'X1 in 0 off in gate out LM5050-1',
    '.options filetype=ascii',
    '.save v(gate)',
    '.dc Vout 11.9 12.1 0.02 Voff 0 3.3 3.3',
    body,
    '.end',
    '',
  ].join('\n');
  const p = await simulate(input, true);
  const vgs = p.traces.find((t) => t.name === 'v(gate)')?.y.map((v) => v - 12);
  if (
    p.warnings.length ||
    !vgs ||
    vgs.length !== 22 ||
    p.x.length !== 22 ||
    !p.x.every((v, i) => Math.abs(v - 11.9 - (i % 11) * 0.02) < 1e-6) ||
    !vgs.every(Number.isFinite) ||
    !vgs.slice(0, 4).every((v) => v > 5 && v < 16) ||
    !vgs.slice(7).every((v) => Math.abs(v) < 0.1)
  )
    throw Error('LM5050-1 栅极静态扫描失败');
  return {
    sha256: revision,
    condition: '12 V · OUT 11.9→12.1 V · OFF 0/3.3 V · 无外部 MOS，忽略延迟',
    stats: { samples: vgs.length, vgs },
  };
}

const boostHash = '65281ee2263733c0d5768a5e2d754928daa7aff57a144e36ed7169046891e419';
export function boostDeck(bytes: Buffer) {
  if (createHash('sha256').update(bytes).digest('hex') !== boostHash) throw Error('TPS61240 版本不匹配');
  // Explicitly hold the internal startup pulse beyond the transient window.
  // The PSpice source omits width and period, which can deassert UVLO_N early.
  const lib = convertTiLibrary(
    bytes
      .toString('latin1')
      .replace(/\r/g, '')
      .replace('1.2*1.006', '1.2072')
      .replace('{123Meg}', '123Meg')
      .replace('PULSE 0 1 100n 10n 10n', 'PULSE(0 1 100n 10n 10n 10m 20m)'),
  );
  return [
    'TI TPS61240',
    'V1 vin 0 PWL(0 0 1u 3.6)',
    'V2 en 0 PULSE(0 3.6 2u 100n 100n 2m 4m)',
    'C1 vin 0 3.2u',
    'L1 vin a 1u',
    'Rdc a lx 0.05',
    'C2 b 0 20u',
    'Resr out b 0.01',
    'R1 out 0 500',
    'X1 en out 0 lx vin out TPS61240_TRANS',
    lib,
    '.options filetype=ascii method=gear reltol=0.005 itl4=100 interp',
    '.save v(out) i(v1) v(x1.u4_n02322) v(x1.sdwn)',
    '.tran 100n 1800u 100n 10n uic',
    '.end',
    '',
  ].join('\n');
}
