// SPDX-License-Identifier: AGPL-3.0-only
import { deck, type Plot } from './spice.ts';
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
const cases = ['显示复位 · 休眠退出', '显示复位 · 窄脉冲', '显示复位 · 数据误选'];
export function displayBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number } = {},
): SimulationJob[] {
  if (m.type !== 'Reset' || opts.voltage !== undefined) return [];
  const display = g.parts.find((p) => p.id === m.refs[0]);
  if (!display?.fitted || display.issues.length || !/^ST7789\b/.test(display.partNumber ?? '')) return [];
  const net = (name: string) => display.endpoints.filter((e) => e.name === name).map((e) => e.node);
  const signals = ['RST', 'CS', 'DC', 'DATA', 'CLOCK', 'VDD'];
  const ground = net('GND')[0];
  if (!ground || net('GND').some((n) => n !== ground) || signals.some((n) => net(n).length !== 1)) return [];
  const nodes = signals.map((n) => net(n)[0]);
  if (
    !nodes.every(Boolean) ||
    new Set([...nodes, ground]).size !== 7 ||
    !g.nets.some((n) => n.id === ground && n.ground)
  )
    return [];
  const host = g.parts.filter(
    (p) =>
      p.fitted &&
      !p.issues.length &&
      p.partNumber === 'ESP32-S3-WROOM-1-N4' &&
      p.endpoints.some((e) => e.name === 'GND' && e.node === ground) &&
      nodes.every((n, i) =>
        p.endpoints.some((e) => e.node === n && (i === 5 ? e.name === '3V3' : /^IO\d+$/.test(e.name ?? ''))),
      ),
  );
  if (host.length !== 1) return [];
  return cases.map((scenario, k) => {
    const lines = [
      'Vrail rail 0 3.3',
      'Vreset r 0 PULSE(3.3 0 1m 20n 20n ' + (k === 1 ? '3u' : '20u') + ' 200m)',
      'Vselect s 0 PULSE(3.3 0 122m 20n 20n 8m 200m)',
      'Vdc d 0 ' + (k === 2 ? '3.3' : '0'),
      'Vclock c 0 PULSE(0 3.3 122.5m 20n 20n 300u 1m)',
      'Vdata x 0 PULSE(0 3.3 125m 20n 20n 900u 4m)',
    ];
    const map: Record<string, string> = { [ground]: '0', [nodes[5]]: 'rail' };
    ['r', 's', 'd', 'x', 'c'].forEach((alias, i) => {
      map[nodes[i]] = alias + 'in';
      lines.push('R' + alias + ' ' + alias + ' ' + alias + 'in 30', 'C' + alias + ' ' + alias + 'in 0 10p');
    });
    return {
      scenario,
      moduleId: m.id,
      refs: [display.id, host[0].id],
      devices: { [display.id]: 'Cr', [host[0].id]: 'Rr' },
      mode: 'tran',
      probe: 'v(rin)',
      nodes: map,
      netlist: deck(lines.join('\n'), 'tran', '15u 131m'),
      assumption:
        'https://dl.espressif.com/dl/schematics/LCD_ST7789.pdf#page=48 · 假设ST7789V四线串行配置、3.3V、30Ω驱动、10pF端口。复位低脉冲及120ms等待后采样11h，未模拟背光、像素显存和固件。',
    };
  });
}
export function verifyDisplay(j: SimulationJob, p: Plot) {
  const k = cases.indexOf(j.scenario ?? '');
  if (k < 0) return;
  const read = (s: string) => p.traces.find((t) => t.name === 'v(' + s + 'in)')?.y;
  const [rst, cs, dc, data, clk] = ['r', 's', 'd', 'x', 'c'].map(read);
  if (!rst || !cs || !dc || !data || !clk || p.warnings.length) return { status: 'UNKNOWN' };
  const begin = rst.findIndex((v) => v < 0.99),
    end = rst.findIndex((v, i) => i > begin && v > 2.31);
  if (begin < 0 || end <= begin) return { status: 'UNKNOWN' };
  const width = (p.x[end] - p.x[begin]) * 1e6;
  let word = 0,
    clocks = 0,
    command = true;
  for (let i = 1; i < p.x.length; i++) {
    if (clk[i - 1] >= 2.31 || clk[i] < 2.31 || cs[i] >= 0.99) continue;
    if (p.x[i] - p.x[end] < 0.12 || rst[i] < 2.31 || ![dc[i], data[i]].every((v) => v < 0.99 || v > 2.31))
      return { status: 'FAIL' };
    command = command && dc[i] < 0.99;
    word = word * 2 + Number(data[i] > 2.31);
    clocks++;
  }
  const ok = (k === 1 ? width < 5 : width >= 10) && clocks === 8 && word === 17 && command === (k !== 2);
  return { status: ok ? 'PASS' : 'FAIL', width, clocks, word: word.toString(16), command };
}
