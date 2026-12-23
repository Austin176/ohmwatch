// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { interfaceBench } from './interfaceBench.ts';

import { gpioMaster, ioLoad } from './i2cMaster.ts';

const devices: [string, RegExp, string, number, number, number, string, number, string][] = [
  [
    'FUSB302B01MPX',
    /^onsemi\b/i,
    'MLP-14(2.5x2.5)',
    6,
    7,
    9,
    'GND',
    0x23,
    'https://www.onsemi.com/pdf/datasheet/fusb302b-d.pdf',
  ],
  [
    'FUSB302BMPX',
    /^onsemi\b/i,
    'WFQFN-14(2.5x2.5)',
    6,
    7,
    9,
    'GND',
    0x22,
    'https://www.onsemi.com/pdf/datasheet/fusb302b-d.pdf',
  ],
  [
    'PCF8563T/5,518',
    /^NXP\b/,
    'SO-8',
    6,
    5,
    4,
    'VSS',
    0x51,
    'https://www.nxp.com/docs/en/data-sheet/PCF8563.pdf',
  ],
  [
    'LSM6DSV16XTR',
    /^ST\b/,
    'LGA-14(2.5x3)',
    13,
    14,
    6,
    'GND',
    0x6a,
    'https://www.st.com/resource/en/datasheet/lsm6dsv16x.pdf',
  ],
  [
    'MAXM86161EFD+',
    /^ADI\b|^MAXIM\b/,
    'OLGA-14(2.9x4.3)',
    2,
    1,
    10,
    'GND_DIG',
    0x62,
    'https://www.analog.com/media/en/technical-documentation/data-sheets/MAXM86161.pdf',
  ],
  [
    'TLV320AIC3104IRHBR',
    /^TI\b/,
    'HVQFN-32-EP(5x5)',
    8,
    9,
    6,
    'DVSS',
    0x18,
    'https://www.ti.com/lit/ds/symlink/tlv320aic3104.pdf',
  ],
  ['INA226AIDGSR', /^TI\b/, 'VSSOP-10', 5, 4, 7, 'GND', 0x40, 'https://www.ti.com/lit/ds/symlink/ina226.pdf'],
  [
    'INA228AIDGSR',
    /^TI\b/,
    'VSSOP-10-0.5mm',
    5,
    4,
    7,
    'GND',
    0x40,
    'https://www.ti.com/lit/ds/symlink/ina228.pdf',
  ],
];
function identify(p: GraphPart, m: GraphModule, rail: string) {
  if (
    p.partNumber === 'BQ25120AYFPR' &&
    /^TI\b/.test(p.manufacturer ?? '') &&
    p.footprint === 'DSBGA-25' &&
    !p.issues.length
  ) {
    const at = (n: string, label: string) =>
      p.endpoints.find((e) => e.number === n && e.name === label)?.node;
    if (
      at('E5', 'SCL') === m.inputs[0] &&
      at('E4', 'SDA') === m.inputs[1] &&
      at('A1', 'GND') === m.ground &&
      at('D5', 'GND') === m.ground &&
      at('B5', 'SYS') === rail
    )
      return [{ p, address: 0x6a, url: 'https://www.ti.com/lit/ds/symlink/bq25120a.pdf#page=33' }];
  }
  const row = devices.find(
    ([pn, maker, fp]) => pn === p.partNumber && fp === p.footprint && maker.test(p.manufacturer ?? ''),
  );
  if (!row || p.issues.length || new Set(p.endpoints.map((e) => e.number)).size !== p.endpoints.length)
    return [];
  const [pn, , , clk, data, ret, ref, addr, url] = row;
  const at = (k: number, label: string) =>
    p.endpoints.find((e) => e.number === String(k) && e.name?.toUpperCase() === label)?.node;
  if (at(clk, 'SCL') !== m.inputs[0] || at(data, 'SDA') !== m.inputs[1] || at(ret, ref) !== m.ground)
    return [];
  let address = addr;
  if (pn.startsWith('INA')) {
    const vs = at(6, pn.startsWith('INA226') ? 'VS+' : 'VS');
    if (!vs || vs === m.ground || at(1, 'A1') !== m.ground) return [];
    if (at(2, 'A0') === vs) address++;
    else if (at(2, 'A0') !== m.ground) return [];
  }
  if (pn === 'LSM6DSV16XTR') {
    if (at(5, 'VDD_IO') !== rail || at(12, 'CS') !== rail) return [];
    if (at(1, 'SDO/SA0') === rail) address++;
    else if (at(1, 'SDO/SA0') !== m.ground) return [];
  }
  return [{ p, address, url }];
}
const pattern = (a: number) => a.toString(2).padStart(7, '0').split('').map(Number);
const label = 'I²C 地址写 ';
export function i2cBench(
  g: UniversalGraph,
  m: GraphModule,
  options: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== 'I2C' || !m.ground || m.inputs.length !== 2 || options.loadOhms !== undefined) return [];
  const [clk, data] = m.inputs;
  const parts = g.parts.filter((p) => p.fitted && m.refs.includes(p.id));
  const pulls = parts.filter((p) => p.kind === 'R');
  if (
    pulls.length !== 2 ||
    pulls.some((p) => p.nodes.length !== 2 || !p.si || p.si <= 0 || !Number.isFinite(p.si))
  )
    return [];
  const rail = pulls[0].nodes.find((n) => n !== clk && n !== data);
  if (
    !rail ||
    rail === m.ground ||
    !pulls.every((p) => p.nodes.includes(rail)) ||
    !m.inputs.every((n) => pulls.some((p) => p.nodes.includes(n)))
  )
    return [];
  const targets = parts.flatMap((p) => identify(p, m, rail));
  const host = gpioMaster(g, m, rail);
  const loads = parts.filter((p) => ioLoad(p, m, rail));
  if (!targets.length && (!loads.length || !host)) return [];
  const v = options.voltage ?? (targets.some((t) => t.address === 0x62) ? 1.8 : 3.3);
  if (v < 1.7 || v > 3.6 || !Number.isFinite(v)) return [];
  const nodes = { [m.ground]: '0', [clk]: 'scl', [data]: 'sda', [rail]: 'rail' };
  const map: Record<string, string> = Object.create(null);
  const body = [
    'Vdd rail 0 ' + v,
    '.model od SW(Ron=20 Roff=1e12 Vt=0.5 Vh=0.01)',
    '.model bit SW(Ron=2 Roff=1e12 Vt=' + v / 2 + ' Vh=0.01)',
    'Cscl scl 0 30p',
    'Csda sda 0 30p',
  ];
  if (host) {
    map[host.p.id] = 'xmaster';
    body.push(
      'Xmaster scl sda clk tx gpio',
      '.subckt gpio scl sda clk tx',
      'Cclk scl 0 4p',
      'Cdata sda 0 4p',
    );
  }
  body.push('Sclk scl 0 clk 0 od', 'Sdata sda 0 tx 0 od');
  if (host) body.push('.ends');
  if (loads.length) body.push('.subckt portload scl sda', 'Cclk scl 0 4p', 'Cdata sda 0 4p', '.ends');
  loads.forEach((p, i) => {
    map[p.id] = 'xload' + i;
    body.push('Xload' + i + ' scl sda portload');
  });
  const origin =
    (host ? host.p.id + ' ' + host.url + ' · 假定 GPIO 配置为开漏，导通 20 Ω。' : '') +
    (loads.length ? loads.map((p) => p.id).join(',') + ' 只计端口容性负载，地址及寄存器未确认。' : '');
  pulls.forEach((p, i) => {
    map[p.id] = 'rp' + i;
    body.push('Rp' + i + ' rail ' + (p.nodes.includes(clk) ? 'scl' : 'sda') + ' ' + p.si);
  });
  const timing: SimulationJob[] =
    host && loads.length
      ? [30, 150].map((cap) => ({
          moduleId: m.id,
          scenario: 'I²C 释放沿 ' + cap + ' pF',
          diagnostic: true,
          mode: 'tran',
          refs: Object.keys(map),
          devices: { ...map },
          nodes,
          probe: 'v(sda)',
          assumption:
            origin +
            '两线分别下拉和释放，估计每端 4 pF，布线 ' +
            cap +
            ' pF。未计地址模型器件。按 30% 到 70% 测上升时间。https://www.nxp.com/docs/en/user-guide/UM10204.pdf',
          netlist: [
            'GPIO release',
            ...body.map((x) => x.replace(' 30p', ' ' + cap + 'p')),
            'Vclk clk 0 PULSE(0 1 1u 1n 1n 4u 30u)',
            'Vtx tx 0 PULSE(0 1 2u 1n 1n 5u 30u)',
            '.save v(scl) v(sda) v(rail) i(vdd)',
            '.options filetype=ascii',
            '.tran 5n 16u',
            '.end',
            '',
          ].join('\n'),
        }))
      : [];
  if (!targets.length) return [...timing, ...interfaceBench(g, m, options)];
  // Sample actual SDA only during a high SCL, then store seven bits for the ACK window.
  body.push('Sclocked sda lat scl 0 bit', 'Ridle lat 0 1e10', 'Vack ack 0 PULSE(0 1 91u 10n 10n 9u 1m)');
  for (let i = 0; i < 7; i++)
    body.push(
      'Vsample' + i + ' t' + i + ' 0 PULSE(0 1 ' + (17 + 10 * i) + 'u 10n 10n 1u 1m)',
      'Shold' + i + ' lat b' + i + ' t' + i + ' 0 od',
      'Chold' + i + ' b' + i + ' 0 1p',
      'Rhold' + i + ' b' + i + ' 0 1e12',
    );
  const bits = 'b0 b1 b2 b3 b4 b5 b6';
  targets.forEach(({ p, address }, i) => {
    map[p.id] = 'xdev' + i;
    body.push(
      'Xdev' + i + ' sda scl rail ack ' + bits + ' dev' + i,
      '.subckt dev' + i + ' data clk v en ' + bits,
      'Cclk clk 0 4p',
      'Cdata data 0 4p',
      'Sack data n0 en 0 od',
    );
    pattern(address).forEach((high, k) =>
      body.push(
        'Sm' +
          k +
          ' n' +
          k +
          ' ' +
          (k === 6 ? '0' : 'n' + (k + 1)) +
          ' ' +
          (high ? 'b' + k + ' 0' : 'v b' + k) +
          ' bit',
        'Rbleed' + k + ' n' + k + ' 0 1e12',
      ),
    );
    body.push('.ends');
  });
  const addresses = [...new Set(targets.map((t) => t.address))];
  const jobs: SimulationJob[] = [...addresses, 0x77].map((a) => {
    const wave = ['0 0', '4u 0', '4.01u 1'],
      clock = ['0 0'];
    [...pattern(a), 0, 1].forEach((b, i) => {
      const t = 10 + 10 * i;
      clock.push(t + 'u 0', t + '.01u 1', t + 5 + 'u 1', t + 5 + '.01u 0');
      wave.push(
        t + 1 + 'u ' + (i === 0 ? 1 : i === 8 ? 1 : 1 - pattern(a)[i - 1]),
        t + 1 + '.01u ' + (1 - b),
      );
    });
    clock.push('100u 0', '100.01u 1', '105u 1', '105.01u 0');
    wave.push('101u 0', '101.01u 1', '110u 1', '110.01u 0');
    const count = targets.filter((t) => t.address === a).length;
    return {
      moduleId: m.id,
      scenario: label + '0x' + a.toString(16) + ' ' + (count > 1 ? '冲突' : count ? 'ACK' : 'NACK'),
      mode: 'tran',
      refs: Object.keys(map),
      devices: map,
      nodes,
      probe: 'v(sda)',
      assumption:
        origin +
        targets.map((t) => t.p.id + ' 0x' + t.address.toString(16) + ' ' + t.url).join(' · ') +
        ' · 实接上拉，假设器件供电就绪、总线 ' +
        v +
        ' V、每线30 pF 加每端4 pF，100 kHz 预定采样窗。只含匹配的地址端口，未建模寄存器、时钟拉伸及其他设备。',
      netlist: [
        'Address match',
        ...body,
        'Vmaster clk 0 PWL(' + clock.join(' ') + ')',
        'Vdrive tx 0 PWL(' + wave.join(' ') + ')',
        '.save v(scl) v(sda) v(rail) i(vdd)',
        '.options filetype=ascii',
        '.tran 50n 115u',
        '.end',
        '',
      ].join('\n'),
    };
  });
  return [...jobs, ...timing, ...interfaceBench(g, m, options)];
}
export function verifyAddress(job: SimulationJob, plot: Plot) {
  if (!job.scenario?.startsWith(label)) return;
  const [, hex, result] = job.scenario.slice(label.length).match(/^0x([\da-f]+) (ACK|NACK|冲突)$/) ?? [];
  if (!hex || plot.warnings.length) return 'UNKNOWN';
  if (result === '冲突') return 'FAIL';
  for (const [i, b] of [...pattern(parseInt(hex, 16)), 0, Number(result === 'NACK')].entries()) {
    const k = plot.x.findIndex((t) => t >= (18 + 10 * i) * 1e-6 && t <= (19 + 10 * i) * 1e-6);
    const get = (n: string) => plot.traces.find((t) => t.name === 'v(' + n + ')')?.y[k] ?? NaN;
    const v = get('rail'),
      data = get('sda'),
      clk = get('scl');
    if (k < 0 || ![v, data, clk].every(Number.isFinite) || v <= 0) return 'UNKNOWN';
    if (clk < 0.7 * v || (b ? data < 0.7 * v : data > 0.3 * v)) return 'FAIL';
  }
  return 'PASS';
}

export function verifyRelease(job: SimulationJob, plot: Plot) {
  if (!job.scenario?.startsWith('I²C 释放沿 ') || plot.warnings.length) return;
  const rail = plot.traces.find((t) => t.name === 'v(rail)')?.y[0];
  if (!rail || rail <= 0 || !Number.isFinite(rail)) return;
  const rise = (name: string, start: number) => {
    const y = plot.traces.find((t) => t.name === 'v(' + name + ')')?.y;
    if (!y) return;
    const first = plot.x.findIndex((t) => t >= start - 0.5e-6);
    if (first < 0 || !(y[first] < 0.3 * rail)) return;
    const cross = (level: number) => {
      for (let i = first + 1; i < plot.x.length; i++) {
        if (y[i - 1] < level && y[i] >= level)
          return plot.x[i - 1] + ((plot.x[i] - plot.x[i - 1]) * (level - y[i - 1])) / (y[i] - y[i - 1]);
      }
      return NaN;
    };
    return cross(0.7 * rail) - cross(0.3 * rail);
  };
  const scl = rise('scl', 5e-6),
    sda = rise('sda', 7e-6);
  if (!scl || !sda || !Number.isFinite(scl + sda) || Math.min(scl, sda) <= 0) return;
  return { scl, sda, standardMode: Math.max(scl, sda) <= 1e-6, fastMode: Math.max(scl, sda) <= 300e-9 };
}
