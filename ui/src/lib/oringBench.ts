// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
import { deck } from './spice.ts';
const label = 'ORing 直流反馈 ';
export function oringBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number; currentA?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (
    m.type !== 'VIN-OUT' ||
    cfg.voltage !== undefined ||
    cfg.currentA !== undefined ||
    cfg.loadOhms !== undefined
  )
    return [];
  const ic = g.parts.find((p) => p.id === m.refs[0]);
  if (!ic?.fitted || ic.issues.length || ic.partNumber !== 'LM5050MKX-1/NOPB' || ic.endpoints.length !== 6)
    return [];
  const [vs, ground, off, input, gate, out] = ['VS', 'GND', 'OFF', 'IN', 'GATE', 'OUT'].map(
    (name, i) => ic.endpoints.find((e) => e.name === name && e.number === String(i + 1))?.node,
  );
  if (
    !vs ||
    !ground ||
    off !== '' ||
    !input ||
    !gate ||
    !out ||
    new Set([vs, ground, input, gate, out]).size !== 5 ||
    !g.nets.some((n) => n.id === ground && n.ground)
  )
    return [];
  const valid = g.parts.filter((p) => p.fitted && !p.issues.length && p.id !== ic.id);
  const fet = valid.filter(
    (p) =>
      p.partNumber === 'SI2312CDS-T1-GE3' &&
      p.endpoints.length === 3 &&
      ['G', 'S', 'D'].every((name, i) =>
        p.endpoints.some(
          (e) => e.number === String(i + 1) && e.name === name && e.node === [gate, input, out][i],
        ),
      ),
  );
  const resist = valid.filter(
    (p) =>
      p.kind === 'R' &&
      p.nodes.length === 2 &&
      p.nodes.includes(vs) &&
      p.nodes.includes(out) &&
      p.si &&
      Number.isFinite(p.si) &&
      p.si > 0,
  );
  if (resist.length !== 1 || fet.length !== 1 || valid.some((p) => p !== fet[0] && p.nodes.includes(gate)))
    return [];
  const r = resist[0];
  const nodes = { [vs]: 'vs', [ground]: '0', [input]: 'vin', [out]: 'out', [gate]: 'gate' };
  const devices = { [ic.id]: 'Bdrive', [fet[0].id]: 'Mpass', [r.id]: 'Rvs' };
  const refs = Object.keys(devices);
  return [4, 7, 9].map((limit) => {
    const lines = [
      'Vin vin 0 5.2',
      'Iload out 0 0.1',
      'Rvs out vs ' + r.si,
      'Ivs vs 0 0.0001',
      'Mpass internal gate vin vin channel W=1 L=1',
      '.model channel NMOS(VTO=0.8 KP=40)',
      'Rfloor internal out 0.0164',
      'Rleak out 0 1e9',
      'Edrop drop 0 vin out 1',
      'Egs gs 0 gate vin 1',
    ];
    const ctrl = 'Bdrive gate vin V=max(0,min(' + limit + ',5000*(v(vin,out)-0.022)))';
    const netlist = deck(lines.join('\n'), 'dc', 'Iload 0.01 2 0.01').replace(
      '.dc ',
      ctrl + '\n.nodeset v(vin)=5.2 v(out)=5.1778 v(internal)=5.178 v(gate)=6.01\n.dc ',
    );
    return {
      refs,
      nodes,
      devices,
      moduleId: m.id,
      scenario: label + limit + ' V',
      mode: 'dc',
      probe: 'v(gs)',
      netlist,
      assumption:
        'https://www.ti.com/lit/ds/symlink/lm5050-1.pdf#page=5 及 https://www.vishay.com/docs/66596/si2312cd.pdf · 5.2V 台架，VS 负载假设100µA，OFF 按内部下拉，22mV静态目标，假设误差放大5000倍。以5V规格4/7/9V作驱动上限敏感度，非5.2V保证值。MOS为1.8V下41.4mΩ的简化拟合，VGS绝对上限±8V。未验证反向关断、热与启动。原板若仅5V，压降后需复核最低工作电压。',
    };
  });
}
export function checkOring(job: SimulationJob, p: Plot) {
  if (!job.scenario?.startsWith(label)) return;
  const read = (n: string) => p.traces.find((t) => t.name === 'v(' + n + ')')?.y;
  const gs = read('gs'),
    drop = read('drop'),
    vs = read('vs');
  if (
    !gs ||
    !drop ||
    !vs ||
    p.warnings.length ||
    p.x.length !== 200 ||
    ![gs, drop, vs].every((y) => y.length === 200 && y.every(Number.isFinite))
  )
    return { state: 'UNKNOWN' };
  const peak = Math.max(...gs.map(Math.abs)),
    minVs = Math.min(...vs);
  const regulated = drop.slice(0, 40).every((v) => Math.abs(v - 0.022) < 0.001);
  return {
    peak,
    minVs,
    regulated,
    state: peak > 8 ? '栅压超限' : minVs < 5 ? 'VS 欠压' : regulated ? '轻载稳压' : '未稳压',
  };
}
