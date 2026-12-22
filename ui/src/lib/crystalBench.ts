// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const family = 'Crystal loading';
const evidence =
  'https://www.st.com/resource/en/application_note/an2867-oscillator-design-guide-for-stm8afals-stm32-mcus-and-mpus-stmicroelectronics.pdf';
function network(g: UniversalGraph, p: GraphPart) {
  if (!p.fitted || p.kind !== 'Crystal device' || p.issues.length || !p.partNumber) return;
  const four = p.footprint === 'SMD3225-4P';
  if ((!four && p.footprint !== 'SMD3215-2P') || p.endpoints.length !== (four ? 4 : 2)) return;
  const spec = p.description ?? '';
  const rates = [...spec.matchAll(/(?:^|;)频率:(\d+(?:\.\d+)?)(k|M)Hz(?=;|$)/g)];
  const loads = [...spec.matchAll(/(?:^|;)(?:外接)?负载电容:(\d+(?:\.\d+)?)pF(?=;|$)/g)];
  if (rates.length !== 1 || loads.length !== 1) return;
  const f = Number(rates[0][1]) * (rates[0][2] === 'k' ? 1000 : 1e6),
    cl = Number(loads[0][1]);
  if (f < 30000 || f > 60e6 || cl < 1 || cl > 50) return;
  const at = (k: number) => p.endpoints.find((e) => e.number === String(k));
  const a = at(1)?.node,
    b = at(four ? 3 : 2)?.node;
  if (!a || !b || a === b || g.nets.some((n) => n.ground && (n.id === a || n.id === b))) return;
  const branches = g.parts.filter(
    (q) => q.kind === 'C' && q.fitted && q.nodes.some((n) => n === a || n === b),
  );
  if (
    branches.length !== 2 ||
    branches.some(
      (q) => q.issues.length || q.nodes.length !== 2 || !q.si || q.si <= 0 || !Number.isFinite(q.si),
    )
  )
    return;
  const ground = branches[0].nodes.find((n) => g.nets.some((e) => e.id === n && e.ground));
  if (
    !ground ||
    !branches[1].nodes.includes(ground) ||
    !branches.some((q) => q.nodes.includes(a)) ||
    !branches.some((q) => q.nodes.includes(b))
  )
    return;
  if (four && ![2, 4].every((k) => at(k)?.node === ground && at(k)?.name === 'GND')) return;
  const [x, y] = branches.map((q) => q.si!);
  return { a, b, ground, branches, f, cl, needed: cl - (1e12 * x * y) / (x + y) };
}
export function augmentCrystals(g: UniversalGraph) {
  for (const p of g.parts) {
    const pair = oscillator(g, p);
    if (pair) {
      const { a, b, ground, host } = pair;
      p.kind = 'Crystal device';
      host.kind = 'MCU';
      g.modules.push({
        id: 'cer' + g.modules.length,
        type: ceramic,
        refs: [p.id, host.id],
        inputs: [a, b],
        outputs: [],
        ground,
        nets: [a, b, ground],
        evidence: [murata, avr],
        parameters: { frequency: 16e6, loadPF: 15, maxOhms: 40 },
        controls: [],
        shared: [],
        dependencies: [],
        simulatable: false,
        confidence: 0.6,
        feedback: false,
        missing: ['交流断环假设，未验证振荡启动、熔丝配置及 MCU 功能'],
      });
      continue;
    }
    const t = network(g, p);
    if (!t) continue;
    g.modules.push({
      id: 'xtal' + g.modules.length,
      type: family,
      refs: [p.id, ...t.branches.map((q) => q.id)],
      inputs: [t.a, t.b],
      outputs: [],
      ground: t.ground,
      nets: [t.a, t.b, t.ground],
      evidence: [evidence],
      parameters: { frequency: t.f, loadPF: t.cl, strayNeededPF: t.needed },
      controls: [],
      shared: [],
      dependencies: [],
      simulatable: false,
      confidence: 0.6,
      feedback: false,
      missing: ['未验证动态参数、负阻裕量和起振。按图纸标称值反算所需杂散 ' + t.needed.toFixed(3) + ' pF'],
    });
  }
}
export function crystalBench(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type === ceramic) return loopSweep(g, m);
  if (m.type !== family) return [];
  const p = g.parts.find((t) => t.id === m.refs[0]),
    t = p && network(g, p);
  if (!t || !p) return [];
  const { a, b, ground, branches, f, cl, needed } = t;
  const nodes: Record<string, string> = { [ground]: '0', [a]: 'xp', [b]: 'xn' };
  const slow = f < 1e6,
    rm = slow ? 50000 : 40,
    cm = slow ? 3e-15 : 8e-15,
    c0 = slow ? 1e-12 : 3e-12;
  // Calibrate the lossless loaded resonance to nominal. No inferred ESR or startup claim.
  const lm = (1 / cm + 1 / (c0 + cl * 1e-12)) / (2 * Math.PI * f) ** 2;
  const lines = [
    'Itest xn xp AC 1u',
    'Rdc xp 0 1e10',
    'Rdc2 xn 0 1e10',
    'Xxtal xp xn crystal',
    '.subckt crystal a b',
    'Cm a m ' + cm,
    'Rm m l ' + rm,
    'Lm l b ' + lm,
    'Cp a b ' + c0,
    '.ends',
  ];
  const devices: Record<string, string> = { [p.id]: 'xxtal' };
  branches.forEach((q, i) => {
    devices[q.id] = 'cl' + i;
    lines.push('Cl' + i + ' ' + q.nodes.map((n) => nodes[n]).join(' ') + ' ' + q.si);
  });
  lines.push('Ediff sense 0 xp xn 1');
  return [1, 3, 5].map((stray) => ({
    moduleId: m.id,
    mode: 'ac',
    scenario: '晶体 · 杂散 ' + stray + ' pF',
    diagnostic: true,
    refs: m.refs,
    devices,
    nodes,
    probe: 'v(sense)',
    assumption:
      evidence +
      ' · 原图 ' +
      f +
      ' Hz、CL ' +
      cl +
      ' pF。外接两电容串联后需等效杂散 ' +
      needed.toFixed(3) +
      ' pF。假设并联杂散 ' +
      stray +
      ' pF，动电容 ' +
      cm +
      ' F、静电容 ' +
      c0 +
      ' F、动电阻 ' +
      rm +
      ' Ω，按标称负载校准无损谐振。1 µA 差分注入，未模拟振荡器起振或实物频差。',
    netlist: deck(
      [...lines, 'Cstray xp xn ' + stray + 'p'].join('\n'),
      'ac',
      '10 ' + f * 0.995 + ' ' + f * 1.005,
    ).replace('.ac dec 10 ', '.ac lin 1001 '),
  }));
}
const ceramic = 'Ceramic oscillator loop';
const murata = 'https://www.murata.com/en-us/api/pdfdownloadapi?partno=CSTCE16M0V53-R0#page=2';
const avr =
  'https://ww1.microchip.com/downloads/en/DeviceDoc/ATmega48A-PA-88A-PA-168A-PA-328-P-DS-DS40002061B.pdf#page=38';

function oscillator(g: UniversalGraph, p: GraphPart) {
  if (!p.fitted || p.partNumber !== 'CSTCE16M0V53-R0' || p.endpoints.length !== 3) return;
  const pin = (q: GraphPart, n: number) => q.endpoints.find((e) => e.number === String(n));
  const [a, ground, b] = [1, 2, 3].map((n) => pin(p, n)?.node);
  if (
    !a ||
    !ground ||
    !b ||
    new Set([a, b, ground]).size !== 3 ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && [a, b].includes(n.id))
  )
    return;
  const others = g.parts.filter((q) => q.fitted && q !== p && q.nodes.some((n) => n === a || n === b));
  const host = others[0];
  if (
    others.length !== 1 ||
    host.partNumber !== 'ATMEGA328P_PDIP' ||
    pin(host, 9)?.node !== a ||
    !pin(host, 9)?.name?.includes('XTAL1') ||
    pin(host, 10)?.node !== b ||
    !pin(host, 10)?.name?.includes('XTAL2') ||
    ![8, 22].every((n) => pin(host, n)?.node === ground) ||
    !pin(host, 7)?.node ||
    pin(host, 7)?.node !== pin(host, 20)?.node ||
    [a, b, ground].includes(pin(host, 7)!.node)
  )
    return;
  return { a, b, ground, host };
}

function loopSweep(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  const p = g.parts.find((q) => q.id === m.refs[0]);
  const t = p && oscillator(g, p);
  if (!p || !t || t.host.id !== m.refs[1]) return [];
  const { a, b, ground, host } = t;
  // Break the loop at the inverter input, retaining input capacitance on XTAL1.
  const cm = 0.1e-12,
    c0 = 3e-12;
  return [0.995, 1, 1.005].map((scale) => {
    const freq = 16e6 * scale;
    const lm = (1 / cm + 1 / (c0 + 7.5e-12)) / (2 * Math.PI * freq) ** 2;
    return {
      moduleId: m.id,
      mode: 'ac',
      diagnostic: true,
      refs: m.refs,
      devices: { [p.id]: 'xcer', [host.id]: 'xavr' },
      nodes: { [a]: 'xi', [b]: 'xo', [ground]: '0' },
      scenario: '陶瓷谐振器 · ' + freq / 1e6 + ' MHz',
      probe: 'v(xi)',
      assumption:
        murata +
        ' · ' +
        avr +
        ' · 内置两侧各 15 pF，R1 按上限 40 Ω；以频差 ±0.5% 校准无损负载谐振。假设动电容 0.1 pF、静电容 3 pF、已上电反相器增益 5、输出 100 Ω、输入 3 pF。断环交流响应，不代表起振或 MCU 执行。',
      netlist: deck(
        [
          'Vstim drive 0 AC 1',
          'Xavr drive xi xo 0 avr',
          'Xcer xi 0 xo cer',
          '.subckt avr test xi xo ref',
          'Einv src ref test ref -5',
          'Ro src xo 100',
          'Cin xi ref 3p',
          'Ri xi ref 10meg',
          '.ends',
          '.subckt cer a ref b',
          'Ca a ref 15p',
          'Cb b ref 15p',
          'Cp a b 3p',
          'Cm a c 0.1p',
          'Rm c l 40',
          'Lm l b ' + lm,
          '.ends',
        ].join('\n'),
        'ac',
        '10 15500000 16500000',
      ).replace('.ac dec 10 ', '.ac lin 1001 '),
    };
  });
}
