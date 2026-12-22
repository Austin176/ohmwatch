// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { TestSolver } from './modelProof.ts';
import { vector } from './proofWave.ts';
import { roundTrip } from './ddrRoundTrip.ts';
import type { ReadResult } from './ddrRead.ts';

export function gpioLoads(graph: UniversalGraph, base: SimulationJob) {
  const nets = new Map(graph.nets.map(n => [n.id,n]));
  const seen = new Set(base.refs);
  const branches = [];
  for (const p of graph.parts) {
    if (!p.fitted || p.kind !== 'R' || seen.has(p.id) || p.nodes.length !== 2 ||
        !p.si || !Number.isFinite(p.si) || p.si < 1000 || p.si > 100000) continue;
    const rail = p.nodes.find(n => Object.hasOwn(base.nodes, n));
    const net = p.nodes.find(n => n && !Object.hasOwn(base.nodes,n));
    if (!rail || !net || base.nodes[rail] === '0' || !/^n[0-9]+$/.test(base.nodes[rail])) continue;
    const io = nets.get(net), supply = nets.get(rail);
    if (!io || !supply || io.ground || supply.ground || io.sources.length) continue;
    const pins = io.pins.filter(pin => seen.has(pin.ref));
    if (pins.length !== 1 || !/^GPIO[0-9]+$/i.test(pins[0].role)) continue;
    const chip = pins[0].ref;
    if (!supply.pins.some(pin => pin.ref === chip && /^VDD/i.test(pin.role))) continue;
    if (io.pins.some(pin => pin.ref !== p.id && pin.ref !== chip && !/^\d+$/.test(pin.role))) continue;
    if (graph.parts.some(q => q.fitted && q.id !== p.id && q.id !== chip && q.nodes.includes(net) &&
        !['Connector','Unknown'].includes(q.kind))) continue;
    branches.push({ ref: p.id, net, ohms: p.si, rail, node: base.nodes[rail], chip });
  }
  return branches;
}

export async function gpioBurst(graph: UniversalGraph, base: SimulationJob, phase: number, read: ReadResult, solve: TestSolver) {
  const branches = gpioLoads(graph,base);
  if (!branches.length) return;
  let peakA = 0;
  const result = await roundTrip(base, phase, read, async job => {
    const devices = { ...job.devices }, nodes = { ...job.nodes };
    const lines = ['Vioctrl ioctrl 0 PULSE(0 1 2410002000p 50p 50p 6000p 1m)',
      '.model gpdrive SW(Ron=25 Roff=1e12 Vt=0.5 Vh=0.01)'];
    const saves = new Set<string>();
    branches.forEach(({net,ref,node,ohms},i) => {
      const name = 'gload'+i;
      nodes[net] = name;
      devices[ref] = 'Rpullgpio'+i;
      lines.push(devices[ref]+' '+node+' '+name+' '+ohms, 'Cpadgpio'+i+' '+name+' 0 2p',
        'Ssinkgpio'+i+' '+name+' 0 ioctrl 0 gpdrive');
      saves.add('v('+name+')');
      saves.add('v('+node+')');
    });
    if (!job.netlist.includes('\n.save ')) throw Error('未找到输出探针');
    const p = await solve({ ...job, nodes, devices, refs: [...job.refs,...branches.map(b => b.ref)],
      scenario:'GPIO 上拉负载与 DDR 反向翻转',
      assumption:job.assumption+' · 真实上拉电阻及供电网，假设每脚2pF、25Ω下拉6ns，其余外设高阻，不判断复用及协议。',
      netlist: job.netlist.replace('\n.save ', '\n'+lines.join('\n')+'\n.save '+[...saves].join(' ')+' ') });
    const sum = p.x.map(() => 0);
    branches.forEach(({node,ohms},i) => {
      const v = vector(p,'v(gload'+i+')'), rail = vector(p,'v('+node+')');
      let high=0, low=0;
      p.x.forEach((x,k) => {
        const ps = x*1e12-2410000000;
        if (rail[k] <= 0 || v[k] < -0.05 || v[k] > rail[k]+0.05) throw Error('GPIO 供电或端口越界');
        if (ps < 1900 && v[k] > rail[k]*0.95) high++;
        if (ps > 3000 && ps < 7900) {
          if (Math.abs(v[k] - rail[k]*25/(25+ohms)) > 0.001) throw Error('GPIO 下拉分压异常');
          low++;
          sum[k] += (rail[k]-v[k])/ohms;
        }
      });
      if (high < 10 || low < 10 || v.at(-1)! <= v[p.x.findIndex(x => x*1e12-2410000000 > 7800)] + 0.01)
        throw Error('GPIO 高低转换或释放未验证');
    });
    peakA = Math.max(...sum);
    return p;
  }, 'opposite');
  return { ...result, branches, peakA, parts: base.refs.length+branches.length };
}
