// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphModule, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck, type Plot } from './spice.ts';
import { rsBench, canHarness, verifyRS } from './differentialBench.ts';
import { portBench } from './portBench.ts';

const canSource =
  'https://ww1.microchip.com/downloads/aemDocuments/documents/APID/ProductDocuments/DataSheets/MCP2561-2FD-High-Speed-CAN-Flexible-Data-Rate-Transceiver-DS20005284.pdf';
const isoSource = 'https://www.analog.com/static/imported-files/data_sheets/ADM3053.pdf';
const uartSource =
  'https://docs.espressif.com/projects/esp-idf/en/latest/esp32/api-reference/peripherals/uart.html';
const serial = 'UART 8N1 · ';
const loop = 'CAN 收发回环';
const listen = 'CAN 接收判决';
const pin = (p: GraphPart, n: number, name: string) =>
  p.endpoints.find((e) => e.number === String(n) && e.name === name)?.node ?? '';
const distinct = (nets: string[]) => nets.every(Boolean) && new Set(nets).size === nets.length;
const bits = (value: number) => [1, 0, ...Array.from({ length: 8 }, (_, i) => (value >> i) & 1), 1, 1];
function waveform(values: number[], period: number) {
  const pairs = values.flatMap((v, i) => [i * period, v, (i + 0.998) * period, v]);
  return 'PWL(' + pairs.join(' ') + ')';
}
const tick = 1 / 115200;
const packages: Record<string, [number, number, string]> = {
  'ESP32-C3-MINI-1-N4': [31, 30, 'SMD,16.6x13.2mm'],
  'ESP32-WROOM-32-N4': [35, 34, 'SMD,18x25.5mm'],
  'ESP32-S3-MINI-1-N8': [39, 40, 'SMD'],
  'ESP32-S3-WROOM-1-N4': [37, 36, 'SMD,25.5x18mm'],
  'ESP32-H2-MINI-1-N4': [31, 30, 'COMM-SMD_ESP32-H2-MINI'],
  'ESP-12F(ESP8266MOD)': [16, 15, 'SMD,16x24mm'],
  CH340C: [2, 3, 'SOP-16'],
};
function uart(p: GraphPart, m: GraphModule): SimulationJob[] {
  const pn = p.partNumber ?? '';
  if (!Object.hasOwn(packages, pn) || !m.ground) return [];
  const [a, b, fp] = packages[pn];
  const bridge = pn === 'CH340C';
  const maker = bridge ? /^WCH\b/ : pn.startsWith('ESP-') ? /^Ai-Thinker\b/ : /^ESPRESSIF\b/;
  const tx = pin(p, a, bridge ? 'TXD' : 'TXD0'),
    rx = pin(p, b, bridge ? 'RXD' : 'RXD0');
  if (
    !maker.test(p.manufacturer ?? '') ||
    p.footprint !== fp ||
    !distinct([tx, rx, m.ground]) ||
    m.inputs[0] !== tx ||
    m.inputs[1] !== rx ||
    !p.endpoints.some((e) => e.name === 'GND' && e.node === m.ground)
  )
    return [];
  const caveat = bridge && pin(p, 4, 'V3') !== pin(p, 16, 'VCC') ? ' · V3 与 VCC 异网，须另核电源模式' : '';
  return [0x55, 0xa6].map((value) => ({
    moduleId: m.id,
    refs: [p.id],
    mode: 'tran',
    scenario: serial + '0x' + value.toString(16),
    probe: 'v(rx)',
    devices: { [p.id]: 'xuart' },
    nodes: { [tx]: 'tx', [rx]: 'rx', [m.ground!]: '0' },
    assumption:
      uartSource +
      ' · 通用 UART 端口帧等效，假设固件启用 115200、8N1、LSB 先发、3.3 V，50 Ω 输出、10 pF 输入，外接 100 Ω 回环夹具，采样阈值 0.25/0.75 VIO。隔离外部驱动，不推断板上已有回环、外设寄存器、固件、USB 或芯片功能' +
      caveat,
    netlist: deck(
      [
        'Vstim src 0 ' +
          waveform(
            bits(value).map((i) => i * 3.3),
            tick,
          ),
        'Xuart src tx rx pad',
        'Rfixture tx rx 100',
        '.subckt pad input output receive',
        'Rdrive input output 50',
        'Cin receive 0 10p',
        'Rin receive 0 10meg',
        '.ends',
      ].join('\n'),
      'tran',
      tick / 40 + ' ' + tick * 12,
    ),
  }));
}
const txVector = [1, 0, 1, 0, 1];
const receive = [0, 0.4, 1, 2, 0];
function can(p: GraphPart, m: GraphModule): SimulationJob[] {
  const iso =
    p.partNumber === 'ADM3053BRWZ-REEL7' &&
    /^ADI\b/.test(p.manufacturer ?? '') &&
    p.footprint === 'SOIC-20-300mil';
  if (
    !iso &&
    !(
      p.partNumber === 'MCP2562FD-E/SN' &&
      /^MICROCHIP\b/.test(p.manufacturer ?? '') &&
      p.footprint === 'SOIC-8'
    )
  )
    return [];
  const tx = pin(p, iso ? 5 : 1, 'TXD'),
    rx = pin(p, 4, 'RXD'),
    high = pin(p, iso ? 17 : 7, 'CANH'),
    low = pin(p, iso ? 15 : 6, 'CANL');
  const ground = pin(p, iso ? 1 : 2, iso ? 'GND1' : 'VSS'),
    ret = iso ? pin(p, 16, 'GND2') : ground;
  if (
    !distinct([
      tx,
      rx,
      high,
      low,
      ground,
      pin(p, iso ? 6 : 5, 'VIO'),
      pin(p, iso ? 8 : 3, iso ? 'VCC' : 'VDD'),
      ...(iso ? [ret] : [pin(p, 8, 'STBY')]),
    ])
  )
    return [];
  if (iso && (pin(p, 18, 'RS') !== ret || pin(p, 20, 'GND2') !== ret)) return [];
  const send = m.type === 'CAN logic';
  if (m.inputs[0] !== (send ? tx : high) || m.inputs[1] !== (send ? rx : low)) return [];
  const lines = [
    'Vio io 0 3.3',
    'Vbias mid bus 2.5',
    'Vreturn bus 0 0',
    'Vtx tx 0 ' +
      (send
        ? waveform(
            txVector.map((v) => 3.3 * v),
            2e-6,
          )
        : '3.3'),
    'Xphy tx rx hi lo mid bus io phy',
    'Rterm hi lo 60',
    'Cline hi lo 50p',
  ];
  if (!send) lines.push('Vbus hi lo ' + waveform(receive, 2e-6), 'Rcommon lo mid 1');
  lines.push(
    '.subckt phy tx rx hi lo mid bus io',
    'RbiasH hi mid 10000',
    'RbiasL lo mid 10000',
    'Ediff sense 0 hi lo 1',
    'Mdet rx sense 0 0 detector W=100u L=1u',
    'Rpull io rx 1000',
    'Crx rx 0 10p',
    '.model detector NMOS (VTO=0.7 KP=0.02)',
  );
  if (send)
    lines.push(
      'Edriver drive bus io tx 1',
      'Vhigh vh mid 2',
      'Vlow mid vl 2',
      'Etop gateh hi drive bus 1',
      'Ebottom gatel vl drive bus 1',
      'Mhigh nh gateh hi hi switcher W=100u L=1u',
      'Mlow nl gatel vl vl switcher W=100u L=1u',
      'Rh vh nh 30',
      'Rl lo nl 30',
      '.model switcher NMOS (VTO=1 KP=0.02)',
    );
  lines.push('.ends');
  const nodes: Record<string, string> = {
    [tx]: 'tx',
    [rx]: 'rx',
    [high]: 'hi',
    [low]: 'lo',
    [ground]: '0',
    [pin(p, iso ? 6 : 5, 'VIO')]: 'io',
  };
  if (iso) nodes[ret] = 'bus';
  return [
    {
      moduleId: m.id,
      refs: [p.id],
      mode: 'tran',
      scenario: send ? loop : listen,
      probe: 'v(rx)',
      devices: { [p.id]: 'xphy' },
      nodes,
      assumption:
        (iso ? isoSource : canSource) +
        ' · 正常工作模式假设，VIO 3.3 V，5 V 总线侧，60 Ω/50 pF 夹具。显性低、隐性高，差分判决 0.7 V 为不定区中值假设。驱动等效每端 30 Ω；仅逻辑状态，未验证时延、协议、故障、隔离耐压或实际终端。' +
        (iso
          ? '独立总线参考，夹具设两地电位差为零，假设隔离电源及磁珠正常，取 16/20 脚回路。'
          : '假设 STBY 低。'),
      netlist: deck(lines.join('\n'), 'tran', '40n 10u'),
    },
  ];
}

export function busFunctional(
  g: UniversalGraph,
  m: GraphModule,
  options: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type === 'Half duplex RS485') return rsBench(g, m);
  if (
    !['UART', 'CAN', 'CAN logic', 'USB', 'SPI mux'].includes(m.type) ||
    options.voltage !== undefined ||
    options.loadOhms !== undefined
  )
    return [];
  const p = g.parts.find((p) => p.id === m.refs[0]);
  if (!p?.fitted || p.issues.length || new Set(p.endpoints.map((e) => e.number)).size !== p.endpoints.length)
    return [];
  const jobs =
    m.type === 'USB'
      ? usb(p, m)
      : m.type === 'SPI mux'
        ? spi(p, m)
        : m.type === 'UART'
          ? uart(p, m)
          : can(p, m);
  if (m.type === 'CAN logic' && jobs[0]) jobs.push(...canHarness(g, jobs[0]));
  return jobs.length ? [...jobs, ...portBench(g, m, options)] : [];
}

export function verifyBus(
  job: SimulationJob,
  plot: Plot,
): { status: 'PASS' | 'UNKNOWN' | 'FAIL'; checked: number } | undefined {
  const rs = verifyRS(job, plot);
  if (rs) return rs;
  const s = job.scenario ?? '';
  if (s === spiName || s.startsWith(usbName)) return vectorCheck(plot, s === spiName);
  const frame = s === serial + '0x55' || s === serial + '0xa6';
  if (!frame && s !== loop && s !== listen) return;
  const expected = frame
    ? bits(s.endsWith('55') ? 85 : 166)
    : s === loop
      ? txVector
      : receive.map((d) => +(d < 0.5));
  const period = frame ? tick : 2e-6;
  let checked = 0;
  if (plot.warnings.length) return { status: 'UNKNOWN', checked };
  for (const [k, state] of expected.entries()) {
    const index = plot.x.findIndex((x) => x >= (k + 0.5) * period && x <= (k + 0.55) * period);
    const at = (name: string) => plot.traces.find((t) => t.name === 'v(' + name + ')')?.y[index] ?? NaN;
    const rx = at('rx'),
      tx = at('tx'),
      diff = frame ? 0 : at('hi') - at('lo');
    if (index < 0 || ![rx, tx, diff].every(Number.isFinite)) return { status: 'UNKNOWN', checked };
    checked++;
    const valid = (v: number, high: number) => (high ? v >= 2.475 && v <= 3.6 : v >= -0.3 && v <= 0.825);
    if (
      !valid(rx, state) ||
      !valid(tx, s === listen ? 1 : state) ||
      (!frame && (state ? Math.abs(diff) >= 0.5 : diff <= 0.9))
    )
      return { status: 'FAIL', checked };
  }
  return { status: 'PASS', checked };
}

const spiName = 'SPI 模式 3 · WHO_AM_I 读取';
const usbName = 'USB FS · J/K/SE0 · ';
const usbStates = 'JKJKJKK00JJ';
function usb(p: GraphPart, m: GraphModule): SimulationJob[] {
  const [dp, dm] = m.inputs;
  if (!m.ground || !distinct([dp, dm, m.ground])) return [];
  const bridge =
    p.partNumber === 'CH340C' &&
    p.footprint === 'SOP-16' &&
    /^WCH\b/.test(p.manufacturer ?? '') &&
    pin(p, 1, 'GND') === m.ground &&
    pin(p, 5, 'D+') === dp &&
    pin(p, 6, 'D-') === dm;
  const sides = ['A', 'B'];
  const connector =
    p.partNumber === '2305018-2' &&
    p.footprint === 'SMD' &&
    /^TE Connectivity\b/.test(p.manufacturer ?? '') &&
    sides.every((side) =>
      [
        ['6', 'D+', dp],
        ['7', 'D-', dm],
        ['1', 'GND', m.ground],
      ].every(([n, name, node]) =>
        p.endpoints.some((e) => e.number === side + n && e.name === name && e.node === node),
      ),
    );
  if (!bridge && !connector) return [];
  return (bridge ? ['PHY'] : sides).map((side) => {
    const lines = [
      'Xport outp outm dp dm pads',
      'Rpd dp 0 15k',
      'Rmd dm 0 15k',
      'Cp dp 0 25p',
      'Cm dm 0 25p',
    ];
    for (const [key, sym] of [
      ['p', 'J'],
      ['m', 'K'],
    ]) {
      lines.push(
        'V' +
          key +
          ' drive' +
          key +
          ' 0 ' +
          waveform(
            [...usbStates].map((t) => (t === sym ? 3.3 : 0)),
            1 / 12e6,
          ),
        'R' + key + ' drive' + key + ' out' + key + ' ' + (bridge ? '1' : '45'),
      );
    }
    const r = bridge ? '44' : '0.05';
    lines.push('.subckt pads a b c d', 'Rp a c ' + r, 'Rm b d ' + r, '.ends');
    return {
      moduleId: m.id,
      refs: [p.id],
      mode: 'tran',
      scenario: usbName + side,
      probe: 'v(dp)',
      devices: { [p.id]: 'xport' },
      nodes: { [dp]: 'dp', [dm]: 'dm', [m.ground!]: '0' },
      assumption:
        (bridge
          ? 'https://www.wch-ic.com/products/productsCenter/mcuInterface?categoryId=1 · 假设 PHY 已正常供电，单端输出阻抗合计 45 Ω'
          : 'https://www.te.com/en/product-2305018-2.html · ' +
            side +
            '6/7 单面插入，假设每触点 50 mΩ、源阻 45 Ω') +
        ' · 12 Mbit/s，外接每端 25 pF 和 15 kΩ，测 J/K 与双低电平，仅端口线态，无枚举、PD 或眼图合规结论',
      netlist: deck(lines.join('\n'), 'tran', '2n ' + usbStates.length / 12e6),
    };
  });
}
function spi(p: GraphPart, m: GraphModule): SimulationJob[] {
  if (
    p.partNumber !== 'LSM6DSV16XTR' ||
    p.footprint !== 'LGA-14(2.5x3)' ||
    !/^ST\b/.test(p.manufacturer ?? '') ||
    !m.ground
  )
    return [];
  const io = [pin(p, 12, 'CS'), pin(p, 13, 'SCL'), pin(p, 14, 'SDA'), pin(p, 1, 'SDO/SA0')];
  if (
    !distinct([...io, m.ground, pin(p, 5, 'Vdd_IO')]) ||
    pin(p, 6, 'GND') !== m.ground ||
    pin(p, 7, 'GND') !== m.ground ||
    io[1] !== m.inputs[0] ||
    io[2] !== m.inputs[1]
  )
    return [];
  const nodes: Record<string, string> = { [m.ground]: '0' };
  const lines = ['Ximu cs clk mosi miso reply sensor', 'Cload miso 0 20p'];
  const streams = [
    '1' + '0'.repeat(34) + '1',
    '11' + '01'.repeat(16) + '11',
    '00' +
      '10001111'
        .split('')
        .map((b) => b + b)
        .join('') +
      '0'.repeat(18),
    '0'.repeat(18) +
      '01110000'
        .split('')
        .map((b) => b + b)
        .join('') +
      '00',
  ];
  for (const [i, key] of ['cs', 'clk', 'mosi', 'miso'].entries()) {
    nodes[io[i]] = key;
    lines.push(
      'V' +
        key +
        ' src' +
        i +
        ' 0 ' +
        waveform(
          [...streams[i]].map((t) => Number(t) * 3.3),
          0.5e-6,
        ),
      'R' + key + ' src' + i + ' ' + (i === 3 ? 'reply' : key) + ' 50',
    );
  }
  lines.push(
    '.subckt sensor cs clk din dout reply',
    'Ccs cs 0 10p',
    'Cclk clk 0 10p',
    'Cin din 0 10p',
    'Eout drive 0 reply 0 1',
    'Rout drive dout 50',
    'Rreply reply 0 1meg',
    '.ends',
  );
  return [
    {
      moduleId: m.id,
      refs: [p.id],
      mode: 'tran',
      scenario: spiName,
      probe: 'v(miso)',
      devices: { [p.id]: 'ximu' },
      nodes,
      assumption:
        'https://www.st.com/resource/en/datasheet/lsm6dsv16x.pdf · 假设 3.3 V、1 MHz、50 Ω、输入 10 pF、MISO 20 pF。四线 SPI 模式 3，固定读向量 0x8F，按只读标识 0x70 预置响应，核对采样边沿与位序。无任意命令解码、传感器或寄存器组结论',
      netlist: deck(lines.join('\n'), 'tran', '20n 18u'),
    },
  ];
}
function vectorCheck(plot: Plot, spiMode: boolean): { status: 'PASS' | 'UNKNOWN' | 'FAIL'; checked: number } {
  let checked = 0;
  if (plot.warnings.length) return { status: 'UNKNOWN', checked };
  const expected = spiMode ? Array.from({ length: 16 }, (_, i) => (0x8f70 >> (15 - i)) & 1) : [...usbStates];
  for (const [i, v] of expected.entries()) {
    const period = spiMode ? 1e-6 : 1 / 12e6;
    const at = (name: string, offset: number) => {
      const j = plot.x.findIndex((t) => t >= (i + offset) * period && t < (i + offset + 0.04) * period);
      return plot.traces.find((t) => t.name === 'v(' + name + ')')?.y[j] ?? NaN;
    };
    const read = spiMode
      ? [at('cs', 1.48), at('clk', 1.45), at('clk', 1.55), at(i < 8 ? 'mosi' : 'miso', 1.48)]
      : [at('dp', 0.5), at('dm', 0.5)];
    const want = spiMode ? [0, 0, 1, v] : [+(v === 'J'), +(v === 'K')];
    if (!read.every(Number.isFinite)) return { status: 'UNKNOWN', checked };
    checked++;
    if (!read.every((x, k) => (want[k] ? x > 2.475 && x < 3.6 : x >= -0.3 && x < 0.825)))
      return { status: 'FAIL', checked };
  }
  return { status: 'PASS', checked };
}
