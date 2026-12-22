// SPDX-License-Identifier: AGPL-3.0-only
import { rcSeries } from './ohmicSpecs.ts';
import { yageo } from './ohmicSpecs.ts';
import type { Evidence,TestSolver } from './modelProof.ts';
import { vector,close } from './proofWave.ts';

const source=rcSeries.source + '#page=9';
const seriesHash=rcSeries.sha256;

export type DeviceDomain={
 ref:string;part:string;status:'PASS'|'FAIL'|'UNKNOWN';detail:string;fullSignoff:'UNKNOWN';
 points:number;volts:number;joules:number;energyRangeJ?:number[];source:string;seriesHash:string;
};

function spec(part:string){
 const s=Object.hasOwn(yageo,part)?yageo[part]:undefined;
 if(!s||!part.startsWith('RC0201FR-')||s.pkg!=='0201'||s.volts!==25||s.tol!==.01||s.watts!==.05)return;
 return s;
}

// Post-stress drift must be measured on the same component. The stress
// waveform alone never implies recovery or long-term reliability.
export function postStressDrift(part:string,before:number,after:number){
 const s=spec(part);
 if(!s||!Number.isFinite(before)||!Number.isFinite(after)||before<=0||after<=0||Math.abs(before-s.ohms)>s.ohms*s.tol)return 'UNKNOWN';
 return Math.abs(after-before)<=before*.01+.05+1e-12*before?'PASS':'FAIL';
}

async function pulse(row:Evidence,solve:TestSolver){
 const s=spec(row.part)!;
 const volts=Math.min(50,2.5*Math.min(s.volts,Math.sqrt(s.ohms*s.watts)));
 const resistances=[1,1-s.tol,1+s.tol].map(x=>s.ohms*x);
 const lines=['RC0201 five second qualification stimulus',
 'Vdrive input 0 PWL(0 0 0.099 0 0.1 '+volts+' 5.1 '+volts+' 5.101 0 5.2 0)',
 ...resistances.flatMap((r,k)=>['Vmon'+k+' input pad'+k+' 0','Rdut'+k+' pad'+k+' 0 '+r]),
 '.temp 25','.options filetype=ascii','.tran 0.01 5.2 0 0.01','.end',''];
 const p=await solve({netlist:lines.join('\n'),moduleId:'qualification',scenario:'短时应力 · '+row.part,
 refs:[row.ref],nodes:{},devices:{[row.ref]:'Rdut0'},probe:'i(vmon0)',mode:'tran',
 assumption:source+' · 25°C，5秒平台，1ms边沿。仅核对理想电阻应力条件，不预测温升、损坏或恢复。'});
 const v=vector(p,'v(input)');
 if(p.x.length<500||p.x[0]>1e-6||p.x[0]<0||p.x[p.x.length-1]<5.19999)throw Error('缺完整瞬态');
 const energy=resistances.map((r,k)=>{
 const i=vector(p,'i(vmon'+k+')');
 let sum=0;
 for(let n=0;n<p.x.length;n++){
 const t=p.x[n],last=n?p.x[n-1]:0;
 if(n&&(t<=last||t-last>.010001))throw Error('时间轴无效');
 const scale=Math.max(0,Math.min(1,(t-.099)*1000,(5.101-t)*1000));
 if(Math.abs(v[n]-volts*scale)>volts*1e-6)throw Error('过载电压不符');
 close(i[n],v[n]/r);
 const dt=Math.min(t,5.1)-Math.max(last,.1);
 if(dt>0&&n)sum+=dt*(v[n]*i[n]+v[n-1]*i[n-1])/2;
 }
 close(sum,volts*volts*5/r);
 return sum;
 });
 return {points:3*p.x.length,volts,joules:energy[0],energyRangeJ:[energy[2],energy[1]]};
}

export async function verifyDeviceDomains(rows:readonly Evidence[],solve:TestSolver,signal?:AbortSignal):Promise<DeviceDomain[]>{
 const results:DeviceDomain[]=[], cache=new Map<string,ReturnType<typeof pulse>>();
 for(const row of rows){
 if(signal?.aborted)return [];
 const s=spec(row.part),d=row.dcDomain;
 if(!s||!row.shared||row.status!=='PASS'||row.hash!==s.sha256||!row.cases.length||!d||d.sha256!==seriesHash||d.tcrExtrapolated||d.lowC!==-55||d.highC!==125||d.checks!==840||d.ratedW!==s.watts)continue;
 const base={ref:row.ref,part:row.part,source,seriesHash,fullSignoff:'UNKNOWN' as const};
 try{
 if(!cache.has(row.part))cache.set(row.part,pulse(row,solve));
 results.push({...base,...await cache.get(row.part)!,status:'PASS',detail:'5秒应力激励与电能核对通过，缺应力前后阻值、热阻抗和射频寄生实测'});
 }catch(e){
 results.push({...base,status:'FAIL',detail:String(e),points:0,volts:0,joules:0});
 }
 }
 return signal?.aborted?[]:results;
}
