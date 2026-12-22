// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { ReadResult } from './ddrRead.ts';
import type { TestSolver } from './modelProof.ts';
import { gpioBurst, gpioLoads } from './gpioLoad.ts';
import { vector } from './proofWave.ts';

type Meter = { ref: string; model: string; probes: string[]; peakA?: number };
function classify(p: GraphPart, signals: string[]) {
  const part = p.partNumber?.toUpperCase();
  if (!p.fitted || p.issues.length || !signals.length) return;
  if ((p.kind === 'R' || p.kind === 'C') && p.si && p.si > 0 && Number.isFinite(p.si) &&
      p.nodes.length === 2 && p.nodes.every(Boolean) && p.nodes[0] !== p.nodes[1]) return p.kind;
  if (p.kind === 'Connector' || (p.kind === 'Unknown' && /触点数量/.test(p.description ?? '') &&
      /FPC|FFC/i.test(part ?? ''))) return 'contact';
  if (p.kind === 'Crystal device' && signals.length === 2 && signals[0] !== signals[1]) {
    const f = p.value?.trim().match(/^(\d+(?:\.\d+)?)\s*([kM])Hz$/i);
    if (f && +f[1] > 0) return +f[1]*(f[2].toLowerCase()==='m'?1e6:1e3);
  }
  if (p.kind === 'Button' && p.nodes.length === 2 && signals.length === 1 && /单刀单掷/.test(p.description ?? '')) return 'open';
  if (!['TVS','ESD'].includes(p.kind)) return;
  if (part === 'ESD122DMXR' && p.nodes.length===3 && signals.length===2 &&
      p.endpoints.filter(e=>signals.includes(e.node) && /^IO[12]$/.test(e.role)).length===2) return 'dual';
  if (p.nodes.length===2 && signals.length===1) {
    if (part === 'ESD5B5.0ST1G') return 'esd';
    if (part === 'SMAJ5.0A' && p.endpoints.some(e=>e.role==='K' && e.node===signals[0])) return 'reverse';
  }
}

// Off-state loading and small-signal diagnostics. Never infer digital states from these fixtures.
export function addPeripherals(graph: UniversalGraph, job: SimulationJob, supply: string) {
  if (!Object.values(job.nodes).includes(supply) || !/^n\d+$/.test(supply) || !job.netlist.includes('\n.save '))
    throw Error('缺少共用供电或采样声明');
  const nodes = { ...job.nodes }, devices = { ...job.devices }, refs = [...job.refs];
  const meters: Meter[] = [];
  const lines = ['Vauxgate auxgate 0 PULSE(0 1 2410001000p 100p 100p 6500p 1m)',
    '.model auxswitch SW(Ron=10 Roff=1e13 Vt=0.5 Vh=0.01)'];
  const nets = new Map(graph.nets.map(n=>[n.id,n]));
  let count=0;
  function pin(key:string) {
    if (Object.hasOwn(nodes,key)) return nodes[key];
    const i=count++, name='auxn'+i;
    nodes[key]=name;
    // A weak, switched bias from the actual shared rail. No artificial return on existing nodes.
    lines.push('Saux'+i+' '+supply+' auxsrc'+i+' auxgate 0 auxswitch',
      'Raux'+i+' auxsrc'+i+' '+name+' '+(50000+5000*(i%7)),
      'Rauxret'+i+' '+name+' 0 1000');
    return name;
  }
  for (const p of graph.parts) {
    if (refs.includes(p.id) || Object.hasOwn(devices,p.id)) continue;
    const keys=p.nodes.filter(Boolean);
    if (!keys.every(k=>nets.get(k)?.pins.some(e=>e.ref===p.id) && (!nets.get(k)?.ground || job.nodes[k]==='0'))) continue;
    const signals=keys.filter(k=>job.nodes[k]!=='0');
    const kind=classify(p,signals);
    if (!kind || (!['R','C','contact'].includes(String(kind)) && typeof kind!=='number' && keys.length!==p.nodes.length)) continue;
    if (kind==='contact' && !keys.some(k=>job.nodes[k]==='0')) continue;
    if (signals.some(k => !Object.hasOwn(job.nodes,k) &&
        !nets.get(k)?.pins.some(e=>e.ref!==p.id && graph.parts.some(q=>q.id===e.ref && q.fitted)))) continue;
    const id=meters.length, probes:string[]=[];
    const sense=(key:string,i:number) => {
      const label=id+'x'+i, tap='auxin'+label;
      lines.push('Vtap'+label+' '+pin(key)+' '+tap+' 0');
      probes.push('i(vtap'+label+')');
      return tap;
    };
    // Probe the element itself on passive branches. A zero-volt source next to a
    // stiff bypass node can lose the nanoamp leakage in the matrix current sum.
    const direct=(device:string,key:string) => {
      probes.push('i(@'+device.toLowerCase()+'[i])');
      return pin(key);
    };
    const prefix='per'+id;
    let model:string, device:string;
    if (kind==='R'||kind==='C') {
      device=kind+prefix;
      lines.push(device+' '+direct(device,signals[0])+' '+pin(keys.find(k=>k!==signals[0])!)+' '+p.si);
      model=kind==='R'?'标称电阻':'标称电容';
    } else if (typeof kind==='number') {
      const cm=kind<1e6?3e-15:10e-15;
      const lm=1/((2*Math.PI*kind)**2*cm);
      const a=sense(signals[0],0), b=pin(signals[1]);
      device='R'+prefix;
      lines.push(device+' '+a+' '+prefix+'r '+(kind<1e6?70000:40),
        'L'+prefix+' '+prefix+'r '+prefix+'l '+lm,
        'C'+prefix+' '+prefix+'l '+b+' '+cm,
        'Csh'+prefix+' '+a+' '+b+' '+(kind<1e6?'1p':'2p'));
      model='晶体小信号 BVD 假设 '+kind+' Hz';
    } else if (kind==='contact') {
      device='R'+prefix+'x0';
      signals.forEach((key,i)=>{
        const x=prefix+'x'+i;
        lines.push('R'+x+' '+direct('R'+x,key)+' '+x+' 0.05','Rload'+x+' '+x+' '+prefix+'ret 1meg');
      });
      lines.push('Rret'+prefix+' '+prefix+'ret 0 0.05');
      model='接触及外接高阻负载';
    } else {
      device='R'+prefix+'x0';
      signals.forEach((key,i)=>{
        const x=prefix+'x'+i, a=kind==='reverse'||kind==='open'?direct('R'+x,key):sense(key,i);
        lines.push('R'+x+' '+a+' 0 '+(kind==='open'?'100meg':'1g'));
        if (kind==='dual'||kind==='esd') lines.push('C'+x+' '+a+' 0 '+(kind==='dual'?'0.2p':'32p'));
      });
      if (kind==='dual') lines.push('Cmut'+prefix+' auxin'+id+'x0 auxin'+id+'x1 0.1p');
      model=kind==='open'?'按键断开绝缘':kind==='reverse'?'单向保护反偏漏电假设':'双向保护关断电容及漏电';
    }
    refs.push(p.id);
    devices[p.id]=device;
    meters.push({ref:p.id,model,probes});
  }

  return { meters, job:{...job,refs,devices,nodes,scenario:'外围端口与 DDR 同步负载',
    assumption:job.assumption+' 新增未建模端点施加共轨弱偏置和1kΩ回流，连接器50mΩ、外接1MΩ，保护关断漏电1GΩ，晶体采用假设运动参数。无协议、起振及浪涌验证。',
    netlist:job.netlist.replace('.options filetype=ascii','.options filetype=ascii method=gear maxord=2').replace('\n.save ','\n'+lines.join('\n')+'\n.save ')} };
}

export async function peripheralBurst(graph:UniversalGraph,base:SimulationJob,phase:number,read:ReadResult,solve:TestSolver) {
  const loads=gpioLoads(graph,base);
  if (!loads.length || loads.some(b=>b.node!==loads[0].node)) return;
  if (!addPeripherals(graph,base,loads[0].node).meters.some(m=>!loads.some(b=>b.ref===m.ref))) return;
  let meters:Meter[]=[];
  const result=await gpioBurst(graph,base,phase,read,async job=>{
    const expanded=addPeripherals(graph,job,loads[0].node);
    const plot=await solve(expanded.job);
    // Same equations, separate probe list to keep both raw files within the solver limits.
    const deck=expanded.job.netlist;
    const probes=expanded.meters.flatMap(m=>m.probes).map(name=>name.startsWith('i(@')?name.slice(2,-1):name);
    if (!probes.length) return plot;
    const audit=await solve({...expanded.job, scenario:'外围支路电流复核', probe:'v(vv)',
      netlist:deck.replace(/^\.save .*$/m,'.save v(vv) '+probes.join(' '))});
    const rail=vector(plot,'v(vv)'), check=vector(audit,'v(vv)');
    if (plot.x.length!==audit.x.length || plot.x.some((x,i)=>x!==audit.x[i] || rail[i]!==check[i]))
      throw Error('外围支路复核与主仿真不一致');
    meters=expanded.meters.map(m=>{
      let peakA=0;
      for (const probe of m.probes) for (const current of vector(audit,probe)) peakA=Math.max(peakA,Math.abs(current));
      return {...m,peakA};
    });
    return plot;
  });
  if (!result || !meters.length) return;
  const measured=meters.filter(m=>(m.peakA??0)>1e-12).length;
  return {...result, meters, measured, parts:result.parts+measured, total:graph.parts.length};
}
