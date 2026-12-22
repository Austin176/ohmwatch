// SPDX-License-Identifier: AGPL-3.0-only
import { rcSeries } from './ohmicSpecs.ts';
import {proofStatus, solveForProof, type Evidence, type TestSolver} from './modelProof.ts';
import type {DeviceDomain} from './deviceDomain.ts';
import {yageo} from './ohmicSpecs.ts';
import {vector,close} from './proofWave.ts';

const source=rcSeries.source + '#page=8';
const sha=rcSeries.sha256;
export type Signoff={
 ref:string;part:string;source:string;detail:string;
 status:'PASS'|'FAIL'|'UNKNOWN';fullSignoff:'UNKNOWN'|'FAIL'|'PASS';
 cycles:number;energyJ:number[];missing:string[];
};
const cases=[[70,1],[70,-1],[40,1],[40,-1]];
async function endurance(row:Evidence,solve:TestSolver){
 const s=yageo[row.part];
 const level=Math.min(s.volts,Math.sqrt(s.ohms*s.watts));
 // One-second edges, 5400 s of constant voltage. The two transitions
 // are excluded from the rated plateau integral.
 const lines=['RC endurance electrical fixture',
 'Vload src 0 PULSE(0 '+level+' 0 1 1 5400 7200)',
 ...cases.flatMap(([t,sign],i)=>[
 'Vs'+i+' src p'+i+' 0',
 'Rtest'+i+' p'+i+' 0 '+s.ohms+' temp='+t+' tc1='+sign*s.ppm/1e6]),
 '.options filetype=ascii tnom=25',
 '.save v(src) i(vs0) i(vs1) i(vs2) i(vs3)',
 '.tran 450 3600000 0 450','.end',''];
 const plot=await solveForProof(solve,{
 moduleId:'qualification',scenario:'耐久电激励 · '+row.part,mode:'tran',refs:[row.ref],devices:{[row.ref]:'Rtest0'},nodes:{},netlist:lines.join('\n'),probe:'v(src)',
 assumption:source+' · 1000h，70°C 寿命与40°C 湿热试验的电压时序，升降各1秒，正负温漂。未模拟湿度、老化、散热或阻值漂移。'});
 const v=vector(plot,'v(src)'),x=plot.x;
 if(x[0]!==0||Math.abs(x[x.length-1]-3600000)>1e-4) throw Error('耐久扫描跨度缺失');
 const current=cases.map((_,i)=>vector(plot,'i(vs'+i+')'));
 const ohms=cases.map(([t,sign])=>s.ohms*(1+(t-25)*sign*s.ppm/1e6));
 const energyJ=cases.map(()=>0);
 const complete=new Uint8Array(500);
 for(let n=0;n<x.length;n++){
  const t=x[n],prev=n?x[n-1]:0;
  if(n&&(t<=prev||t-prev>450.001))throw Error('时序中断');
  const phase=t%7200,cycle=Math.floor(t/7200);
  close(v[n],level*Math.max(0,Math.min(1,phase,5402-phase)));
  const edge=[1,5401,5402].findIndex(p=>Math.abs(phase-p)<1e-5);
  if(edge>=0) complete[cycle]|=1<<edge;
  const dt=Math.max(0,Math.min(t,cycle*7200+5401)-Math.max(prev,cycle*7200+1));
  for(const [k,y] of current.entries()){
   close(y[n],v[n]/ohms[k]);
   if(dt>0&&n)energyJ[k]+=dt*(v[n]*y[n]+v[n-1]*y[n-1])/2;
  }
 }
 if(!complete.every(mask=>mask===7))throw Error('未完整采样500次平台和关断');
 energyJ.forEach((j,k)=>close(j,level*level/ohms[k]*5400*500));
 return energyJ;
}
export async function assessSignoff(rows:readonly Evidence[],stress:readonly DeviceDomain[],solve:TestSolver,signal?:AbortSignal):Promise<Signoff[]>{
 const cache=new Map<string,Promise<number[]>>();
 const result:Signoff[]=[];
 for(const row of rows){
  if(signal?.aborted)return [];
  const d=row.dcDomain,s=Object.hasOwn(yageo,row.part)?yageo[row.part]:undefined;
  if(!row.shared||row.status!=='PASS'||!row.cases.length||!s||!row.part.startsWith('RC0201FR-')||s.pkg!=='0201'||s.sha256!==row.hash||!d||d.sha256!==sha||d.tcrExtrapolated||d.checks!==840||d.lowC!==-55||d.highC!==125||d.ratedW!==s.watts)continue;
  const proof=stress.filter(a=>a.ref===row.ref&&a.part===row.part);
  const report:Signoff={ref:row.ref,part:row.part,source,cycles:0,energyJ:[],status:'UNKNOWN',fullSignoff:'UNKNOWN',detail:'缺唯一短时应力依据',missing:['应力前后同件阻值','湿热与热冲击试验','实装温升与热阻抗','实测高频寄生及适用带宽']};
  result.push(report);
  if(proof.length!==1||proof[0].seriesHash!==sha||proof[0].status!=='PASS'||![proof[0].points,proof[0].volts,proof[0].joules].every(Number.isFinite)||proof[0].points<1500||rows.filter(r=>r.ref===row.ref).length!==1)continue;
  try{
   const pulse=Math.min(50,2.5*Math.min(s.volts,Math.sqrt(s.ohms*s.watts)));
   close(proof[0].volts,pulse);close(proof[0].joules,pulse*pulse*5/s.ohms);
   if(!cache.has(row.part))cache.set(row.part,endurance(row,solve));
   report.energyJ=[...await cache.get(row.part)!];
   report.cycles=500;
   report.status='PASS';
   report.detail='1000 h 电激励假设 70/40°C、正负温漂，各500次通断及平台电能通过，未模拟湿度、老化或散热，非整机或实物可靠性签核';
  }catch(e){
   report.status=proofStatus(String(e));report.detail=String(e);
  }
 }
 return signal?.aborted?[]:result;
}
