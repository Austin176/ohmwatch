// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { connectionGroups } from '../ui/src/lib/connectionGroups.ts';

const device = (designator:string, ...lines:string[]):GraphSource => ({
  designator, pins:lines.map((s,i) => {
    const [name, net] = s.split('=');
    return {name, net, number:String(i+1)};
  }),
});
const host = device('Host','TX=TX','RX=RX','GPIO=other');
const peer = device('Peer','RX=TX','TX=RX','IO=other');
const pads = [host,peer].flatMap(p => p.pins!.map(e => ({
  designator:p.designator,pinNumber:e.number!,net:e.net,layer:1,xMil:0,yMil:0,
})));
test('a voltage pin on an anonymous rail separates pull branches, ordinary signal taps stay joined',()=>{
  for (const label of ['3V3','+VO','IO3']) {
    const g = buildUniversalGraph([device('Bridge',label+'=$x','EN=a','GPIO=b','-VO=GND'),
      device('R8','1=a','2=$x'), device('R9','1=b','2=$x')]);
    const paths = connectionGroups(g).groups.map(x=>x.nets.flatMap(n=>n.terminals));
    assert.ok(paths.some(a=>a.includes('Bridge.2') && a.includes('R8.1')));
    assert.ok(paths.some(a=>a.includes('Bridge.3') && a.includes('R9.1')));
    assert.equal(paths.some(a=>a.includes('Bridge.2') && a.includes('Bridge.3')),label==='IO3');
  }
});
test('a pad conflict isolates its pin while preserving corroborated serial lanes',()=>{
  const g=buildUniversalGraph([host,peer],pads.map(p=>p.designator==='Host'&&p.pinNumber==='3'?{...p,net:'bad'}:p));
  const before=JSON.stringify(g);
  const {groups}=connectionGroups(g);
  assert.ok(groups.some(x=>x.type==='UART' && x.pcb?.matched===4));
  assert.ok(!groups.some(x=>x.refs.includes('Host') && x.nets.some(n=>n.name==='other')));
  assert.equal(JSON.stringify(g),before);
});
test('identity ambiguity wins even with a pin warning and matching lands',()=>{
  const g=buildUniversalGraph([host,peer],pads);
  assert.equal(connectionGroups(g,['Host'],['Host.3']).groups.length,0);
  assert.ok(!connectionGroups(g,[],['Host.3']).groups.some(x=>x.nets.some(n=>n.name==='other')));
});
test('partial display lanes require common peer, select and command pins',()=>{
  const screen=device('Screen','SDI=d','SCK=c','CS=s','DC=m','NC=bad');
  for(const end of ['m','else']){
    const cpu=device('CPU','IO=d','IO=c','IO=s','IO='+end);
    const lands=[screen,cpu].flatMap(p=>p.pins!.map(e=>({designator:p.designator,pinNumber:e.number!,
      net:e.net==='bad'?'other':e.net,layer:1,xMil:0,yMil:0})));
    const {groups}=connectionGroups(buildUniversalGraph([screen,cpu],lands));
    assert.equal(groups.some(x=>x.nets.some(n=>n.name==='d') && x.nets.some(n=>n.name==='c')),end==='m');
  }
});
test('distinct test points pair only on the same port and matching direction',()=>{
  for(const rx of ['RX2','RX1','TX2']){
    const graph=buildUniversalGraph([device('Controller','IO1/TX2=UART2_TX','IO2/'+rx+'=UART2_RX'),
      {...device('TP1','1=UART2_TX'),displayName:'Test point'},
      {...device('TP2','1=UART2_RX'),displayName:'Test point'}]);
    assert.equal(connectionGroups(graph).groups.some(g=>g.type==='UART'),rx==='RX2');
  }
});
test('solver-local recovery needs independent pad matches and rejects DNP or reused identities',()=>{
  for(const patch of [{},{fitted:false},{addIntoBom:false},{description:'DNP'}]){
    const g=buildUniversalGraph([{...host,uncertainPinsOnly:true,...patch},peer],pads);
    const result=connectionGroups(g,['Host'],['Host.3']);
    assert.equal(result.groups.some(x=>x.type==='UART'),!Object.keys(patch).length);
    assert.ok(result.groups.every(x=>x.nets.every(n=>!n.terminals.includes('Host.3'))));
  }
  const g=buildUniversalGraph([{...host,uncertainPinsOnly:true},peer],[]);
  assert.equal(connectionGroups(g,['Host'],['Host.3']).groups.length,0);
});
test('new supply boundaries retain all power pins without bridging the signal nets',()=>{
  const g=buildUniversalGraph([device('Reg','3V3=$rail','GND=GND'),
    device('R10','1=$rail','2=x'),device('R11','1=$rail','2=y'),
    device('Load','EN=x','KEY=y','IN=$rail')]);
  const {groups}=connectionGroups(g);
  const supply=groups.find(x=>x.type==='Supply net');
  assert.equal(supply?.nets.length,1);
  assert.deepEqual(supply?.nets[0].terminals.sort(),['Load.3','R10.1','R11.1','Reg.1']);
  assert.ok(!groups.some(x=>x.nets.some(n=>n.name==='x') && x.nets.some(n=>n.name==='y')));
});
test('ambiguous analog output labels alone do not split a signal',()=>{
  const g=buildUniversalGraph([device('Amplifier','+VO=out','IN=in'),
    device('R12','1=out','2=tap'),device('Monitor','ADC=tap')]);
  assert.ok(connectionGroups(g).groups.some(x=>x.refs.includes('Amplifier') && x.refs.includes('Monitor')));
});
