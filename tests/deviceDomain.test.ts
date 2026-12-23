// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyDeviceDomains,postStressDrift} from '../ui/src/lib/deviceDomain.ts';
import {simulate} from '../ui/src/lib/spiceEngine.ts';
import {yageo} from '../ui/src/lib/ohmicSpecs.ts';
import {dcDomain} from '../ui/src/lib/ohmicDomain.ts';
import type {Evidence} from '../ui/src/lib/modelProof.ts';
async function row(part:string):Promise<Evidence>{
 const d=dcDomain(part,10);
 const plot=await simulate(['DC reference','Vsource src 0 0',...d.lines,'.options filetype=ascii tnom=25','.dc Vsource -10 10 1','.end',''].join('\n'));
 return {ref:'R2',part,status:'PASS',scope:'test',shared:true,source:'',reason:'',checks:840,cases:['DC'],hash:yageo[part].sha256,dcDomain:d.verify(plot)};
}
test('Yageo overload fixture distinguishes voltage and power limits without certifying hardware',async()=>{
 const a=await row('RC0201FR-07100RL'),b=await row('RC0201FR-071ML');
 let count=0;
 const r=await verifyDeviceDomains([a,b,{...a,ref:'R3'},{...b,hash:'stale'},{...b,shared:false}],async j=>{count++;return simulate(j.netlist);});
 assert.equal(count,2);assert.equal(r.length,3);
 assert.ok(r.every(t=>t.status==='PASS'&&t.fullSignoff==='UNKNOWN'));
 assert.ok(Math.abs(r[0].joules-1.5625)<1e-8);assert.equal(r[1].volts,50);
 assert.ok(Math.abs(r[1].joules-.0125)<1e-8);
 const [f]=await verifyDeviceDomains([a],async j=>{
 const p=await simulate(j.netlist);
 p.traces.find(t=>t.name==='i(vmon2)')!.y[100]*=.98;
 return p;});
 assert.equal(f.status,'FAIL');
 assert.equal(f.fullSignoff,'UNKNOWN');
});
test('post-stress comparison requires physical measurements with matching initial value',()=>{
 const part='RC0201FR-07100RL';
 assert.equal(postStressDrift(part,100,101.05),'PASS');
 assert.equal(postStressDrift(part,100,101.051),'FAIL');
 assert.equal(postStressDrift(part,110,110),'UNKNOWN');
 assert.equal(postStressDrift(part,100,NaN),'UNKNOWN');
 assert.equal(postStressDrift('unlisted',100,100),'UNKNOWN');
});
