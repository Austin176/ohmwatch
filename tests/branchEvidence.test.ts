// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { connectionGroups } from '../ui/src/lib/connectionGroups.ts';
import { parseEpro1Archive } from '../src/collector/epro1Parser.ts';

function part(designator:string,...lines:string[]):GraphSource {
  return {designator,pins:lines.map((s,i)=>{
    const [name,net]=s.split('=');
    return {name,net,number:String(i+1)};
  })};
}
function run(input:GraphSource[],skip='',uncertain:string[]=[]) {
  const pads=input.flatMap(p=>p.pins!.filter(e=>p.designator+'.'+e.number!==skip).map(e=>({
    designator:p.designator,pinNumber:e.number!,net:e.net,layer:1,xMil:0,yMil:0,
  })));
  const g=buildUniversalGraph(input,pads);
  const before=JSON.stringify(g);
  const result=connectionGroups(g,[],uncertain);
  assert.equal(JSON.stringify(g),before);
  return result.groups;
}
const contacts=(nets:string[],displayName='SW_Push4')=>({...part('Contact',...nets),displayName});
const cpu=part('Host','IO=a','IO=b');
const four=contacts(['A1=a','A2=a','B1=GND','B2=GND']);
const terms=(g:ReturnType<typeof run>[number])=>g.nets.flatMap(n=>n.terminals);
test('four contacts retain separate lands, buttons sharing ground never join',()=>{
  const groups=run([cpu,four,{...part('Second','1=b','2=GND'),displayName:'SW_Push'}]);
  assert.ok(groups.some(g=>terms(g).includes('Contact.3')&&terms(g).includes('Contact.4')));
  assert.ok(groups.some(g=>terms(g).includes('Second.2')));
  assert.ok(groups.every(g=>!g.refs.includes('Contact')||!g.refs.includes('Second')));
});
test('contact return requires complete evidence, two sides, and positive classification',()=>{
  for(const groups of [run([cpu,four],'Contact.3'),run([cpu,four],'',['Contact.3']),
    run([cpu,contacts(['1=a','2=b','3=GND','4=GND'])]),
    run([cpu,contacts(['1=a','2=GND'],'SW_DIP')]),run([cpu,contacts(['1=a','2=GND'],'LED_SW_Push')])])
    assert.ok(!groups.some(g=>g.refs.includes('Contact')&&g.nets.some(n=>n.name==='GND')));
});
test('legacy pushbutton tags must be valid and agree between symbol and device',()=>{
  const ok='["Switches","Pushbutton Switches"]';
  const rows=(...rs:unknown[][])=>rs.map(r=>JSON.stringify(r)).join('\n');
  for(const tag of [ok,'broken','["Switches"]','["Slide Switches"]']){
    const result=parseEpro1Archive([
      {name:'project.json',text:JSON.stringify({devices:{dev:{custom_tags:ok,attributes:{Symbol:'sym'}}},symbols:{sym:{custom_tags:tag}}})},
      {name:'SYMBOL/sym.esym',text:rows(['PIN','p',1,1,0,0,10,0],['ATTR','a','p','NUMBER','1'],['PIN','q',1,1,10,0,10,0],['ATTR','b','q','NUMBER','2'])},
      {name:'SHEET/S/1.esch',text:rows(['COMPONENT','c','Part.1',0,0,0,0,{}],['ATTR','a','c','Designator','X'],['ATTR','b','c','Device','dev'])}
    ],()=>null);
    assert.equal('connectionHint' in result.components[0],tag===ok);
  }
});
const status=(net='VDD_OK',name='VDD_OK')=>[part('Monitor',name+'='+net),part('Load','EN='+net),part('R9','1='+net,'2=GND')];
test('verified status and enable retain bias but no other rail branches',()=>{
  const groups=run([...status(),part('R7','1=VDD_RAW','2=GND')]);
  assert.ok(groups.some(g=>g.type==='Status'&&terms(g).length===4&&!g.refs.includes('R7')));
});
test('rail suffix alone, a power tap, missing and conflicting pins cannot establish status',()=>{
  for(const groups of [run(status('VDD_RAW','VDD_RAW')),run(status('VDD_OK','OUT')),
    run([...status(),part('Extra','VIN=VDD_OK')]),run(status(),'Monitor.1'),run(status(),'',['Load.1'])])
    assert.ok(!groups.some(g=>g.type==='Status'));
});
test('a verified single pad test point belongs to the status net',()=>{
  const groups=run([...status(),{...part('Point','1=VDD_OK'),displayName:'Test point'}]);
  assert.ok(groups.some(g=>g.type==='Status'&&terms(g).includes('Point.1')));
});
const led={...part('Lamp','A=light','K=GND'),displayName:'Green LED'};
const driver=part('Controller','P5=control');
const limit=part('R8','1=control','2=light');
test('local LED includes its cathode without other ground branches',()=>{
  const groups=run([driver,limit,led,part('R2','1=VCC','2=GND')]);
  assert.deepEqual(terms(groups.find(g=>g.type==='Ground LED')!).sort(),
    ['Controller.1','Lamp.1','Lamp.2','R8.1','R8.2']);
});
test('protection parts, reverse polarity, missing lands and shared taps are not grounded LEDs',()=>{
  for(const g of [run([driver,limit,{...led,displayName:'ESD TVS LED driver'}]),
    run([driver,limit,{...led,displayName:'Diode'}]),run([driver,limit,{...led,pins:part('X','K=light','A=GND').pins}]),
    run([driver,limit,led],'Lamp.2'),run([driver,limit,led],'',['Lamp.2']),
    run([driver,limit,led,part('Tap','IN=light')]),run([driver,limit,{...led,fitted:false}])])
    assert.ok(!g.some(x=>x.type==='Ground LED'));
});
const holder={...part('Slot','1=line','2=load'),displayName:'Fuse holder'};
const supply=part('Input','1=line'),load=part('Board','1=load');
test('holder adds a two-net view, does not replace original paths or short nets',()=>{
  const groups=run([supply,holder,load]);
  const local=groups.find(g=>g.type==='Fuse holder')!;
  assert.ok(local);
  assert.deepEqual(local.nets.map(n=>n.terminals.sort()).sort(),[['Board.1','Slot.2'],['Input.1','Slot.1']]);
  assert.equal(groups.filter(g=>g.nets.length===1).length,2);
});
test('no holder path from name prefix, third terminal, missing evidence, conflict or shared sockets',()=>{
  for(const groups of [run([supply,load,{...holder,displayName:'Fuse'}]),
    run([supply,load,{...holder,pins:part('X','1=line','2=load','3=GND').pins}]),
    run([supply,load,{...holder,pins:part('X','1=line','2=line').pins}]),
    run([supply,holder,load],'Slot.2'),run([supply,holder,load],'',['Slot.1']),
    run([supply,load,holder,{...holder,designator:'Other'}]),run([supply,load,{...holder,addIntoBom:false}])])
    assert.ok(!groups.some(x=>x.type==='Fuse holder'));
});
