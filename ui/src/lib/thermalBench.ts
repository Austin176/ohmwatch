// SPDX-License-Identifier: AGPL-3.0-only
import { deck, type Plot } from './spice.ts';
import type { UniversalGraph, GraphModule, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
const source = 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX31855.pdf#page=10';
const type = 'Thermocouple serial output';
const vectors = [
  { label: '热端 100°C', temp: 100, cold: 25, fault: 0 },
  { label: '热端 −10.25°C', temp: -10.25, cold: -1.5, fault: 0 },
  { label: '热偶开路', temp: null, cold: 25, fault: 1 },
];
function pins(p: GraphPart) {
  if (!p.fitted || p.issues.length || p.partNumber !== 'MAX31855KASA+T' || p.endpoints.length !== 8) return;
  const a = ['GND', 'T-', 'T+', 'VCC', 'SCK', 'CS#', 'SO', 'DNC'].map(
    (name, i) => p.endpoints.find((e) => e.number === String(i + 1) && e.name === name)?.node,
  );
  if (a[7] !== '' || !a.slice(0, 7).every(Boolean) || new Set(a).size !== 8) return;
  return a.slice(0, 7) as string[];
}
export function augmentThermal(g: UniversalGraph) {
  for (const p of g.parts) {
    const a = pins(p);
    if (!a) continue;
    const [ground, , , vcc, clk, cs, so] = a;
    const pulls = [clk, cs].map((n) =>
      g.parts.filter(
        (q) =>
          q.kind === 'R' &&
          q.fitted &&
          !q.issues.length &&
          q.nodes.length === 2 &&
          q.nodes.includes(n) &&
          q.nodes.includes(vcc) &&
          Number.isFinite(q.si) &&
          q.si! > 0,
      ),
    );
    if (pulls.some((ps) => ps.length !== 1) || !g.nets.some((n) => n.id === ground && n.ground)) continue;
    g.modules.push({
      id: 'thermo' + g.modules.length,
      type,
      refs: [p.id, ...pulls.flat().map((q) => q.id)],
      ground,
      nets: [ground, vcc, clk, cs, so],
      inputs: [vcc, clk, cs],
      outputs: [so],
      evidence: [source],
      confidence: 0.75,
      parameters: {},
      shared: [],
      dependencies: [],
      controls: [],
      feedback: false,
      simulatable: false,
      missing: ['热端转换及冷端精度未验证'],
    });
  }
}
export function thermalBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number } = {},
): SimulationJob[] {
  if (m.type !== type) return [];
  const v = cfg.voltage ?? 3.3;
  if (v < 3 || v > 3.6) throw Error('MAX31855 供电测试范围 3.0–3.6 V');
  const [part, r, s] = m.refs.map((id) => g.parts.find((p) => p.id === id)!);
  if (!part || !pins(part) || !r?.si || !s?.si) return [];
  const [supply, clock, select] = m.inputs;
  return vectors.map(({ label, temp, cold, fault }) => {
    const word =
      (((temp === null ? 8191 : temp * 4) & 16383) << 18) |
      (fault << 16) |
      (((cold * 16) & 4095) << 4) |
      fault;
    const points = ['0 0'];
    let prev = 0;
    for (let i = 0; i <= 32; i++) {
      const b = i === 32 ? 0 : ((word >>> (31 - i)) & 1) * v;
      if (b !== prev) {
        const t = i === 0 ? 1 : i === 32 ? 66 : 2 * i + 0.55;
        points.push(t + 'u ' + prev, t + 0.02 + 'u ' + b);
        prev = b;
      }
    }
    const lines = [
      'Vdd vdd 0 ' + v,
      'Rclk vdd clk ' + r.si,
      'Rcs vdd cs ' + s.si,
      'Vcs cs 0 PULSE(' + v + ' 0 1u 20n 20n 64u 100u)',
      'Vclk clk 0 PULSE(0 ' + v + ' 2u 20n 20n 0.5u 2u)',
      'Vframe raw 0 PWL(' + points.join(' ') + ')',
      'Rso raw so 50',
      'Cso so 0 20p',
    ];
    return {
      moduleId: m.id,
      scenario: label,
      refs: m.refs,
      mode: 'tran',
      nodes: { [supply]: 'vdd', [clock]: 'clk', [select]: 'cs', [m.ground!]: '0', [m.outputs[0]]: 'so' },
      devices: { [part.id]: 'Rso', [r.id]: 'Rclk', [s.id]: 'Rcs' },
      probe: 'v(so)',
      netlist: deck(lines.join('\n'), 'tran', '10n 67u'),
      assumption:
        '按手册预置转换完成后的32位串行帧，500 kHz、50 Ω、20 pF。仅检验编码与电平，未模拟温度转换、实际断线检测和三态释放。' +
        source,
    };
  });
}
export function checkThermal(j: SimulationJob, p: Plot) {
  const vector = vectors.find((x) => x.label === j.scenario);
  if (!vector) return;
  const read = (s: string) => p.traces.find((t) => t.name === 'v(' + s + ')')?.y;
  const [supply, cs, clk, so] = ['vdd', 'cs', 'clk', 'so'].map(read);
  if (p.warnings.length || !supply || !cs || !clk || !so) return { status: 'UNKNOWN' };
  let word = 0,
    edges = 0;
  for (let i = 1; i < p.x.length; i++) {
    const v = supply[i];
    if (![v, cs[i], clk[i], so[i]].every(Number.isFinite)) return { status: 'UNKNOWN' };
    if (v < 3 || v > 3.6) return { status: 'FAIL' };
    if (cs[i] > 0.3 * v || clk[i - 1] >= 0.7 * v || clk[i] < 0.7 * v) continue;
    if (so[i] > 0.3 * v && so[i] < 0.7 * v) return { status: 'FAIL' };
    word = word * 2 + Number(so[i] >= 0.7 * v);
    edges++;
  }
  const hot = (word >> 18) / 4,
    cold = ((word << 16) >> 20) / 16,
    fault = word & 7;
  const ok =
    edges === 32 &&
    !(word & 0x20008) &&
    ((word >>> 16) & 1) === Number(fault !== 0) &&
    fault === vector.fault &&
    cold === vector.cold &&
    hot === (vector.temp ?? 2047.75);
  return { status: ok ? 'PASS' : 'FAIL', hot: fault ? null : hot, cold, fault, edges };
}
