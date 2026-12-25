// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import {parseEpro1Archive} from '../src/collector/epro1Parser.ts';
import {buildUniversalGraph} from '../ui/src/lib/universalGraph.ts';
import {connectionGroups} from '../ui/src/lib/connectionGroups.ts';

const rows=(...rs:unknown[][])=>rs.map(r=>JSON.stringify(r)).join('\n');
const library={name:'project.json',text:JSON.stringify({boards:{Main:{schematic:'S',pcb:'B'}},
  devices:{dev:{attributes:{Footprint:'land',Symbol:'sym'}}}})};
const symbol={name:'SYMBOL/sym.esym',text:rows(['DOCTYPE','SYMBOL','1.0',2],
  ['PIN','p',1,1,0,0,10,0],['ATTR','a','p','NUMBER','1'],
  ['PIN','q',1,1,10,0,10,0],['ATTR','b','q','NUMBER','2'])};
const land={name:'FOOTPRINT/land.efoo',text:rows(...['1','2','2'].map((n,i)=>
  ['PAD','p'+i,0,'',1,n,i,0,0,null,['RECT',5,5]]))};
const sch={name:'SHEET/S/1.esch',text:rows(['COMPONENT','c','Part.1',0,0,0,0,{}],
  ['ATTR','a','c','Designator','J8'],['ATTR','b','c','Device','dev'],['ATTR','c','c','Unique ID','uid'])};
const placed=['COMPONENT','x',0,1,10,20,0,{'Unique ID':'uid','Channel ID':'$1c'}];
const device=['ATTR','d',0,'x',3,0,0,'Device','dev'];
const name=['ATTR','n',0,'x',3,0,0,'Designator','Probe'];
const footprint=(id:string)=>['ATTR','fp',0,'x',3,0,0,'Footprint',id];
const assigned=[['PAD_NET','x','1','A','p0'],['PAD_NET','x','2','B','p1'],['PAD_NET','x','2','B','p2']];
const board=(...extra:unknown[][])=>({name:'PCB/B.epcb',text:rows(placed,device,name,...assigned,...extra)});
const parse=(pcb=board(),libs=[library,land,symbol,sch])=>parseEpro1Archive([...libs,pcb],()=>null);
test('legacy device fallback preserves two copper lands on one pin and original board reference',()=>{
  const r=parse();
  assert.deepEqual(r.pads.map(p=>[p.designator,p.pcbDesignator,p.uniqueId,p.pinNumber,p.net]),[
    ['J8','Probe','uid','1','A'],['J8','Probe','uid','2','B'],['J8','Probe','uid','2','B']]);
  assert.equal(r.pcbComponents[0].pcbDesignator,'Probe');
});
test('missing, ambiguous or explicitly unresolved libraries do not borrow a default footprint',()=>{
  for(const libs of [[library,sch,symbol],[library,land,symbol,sch,land],[library,land,symbol,sch,library]])
    assert.equal(parse(board(),libs).pads.length,0);
  assert.equal(parse(board(footprint('missing'))).pads.length,0);
  assert.equal(parse(board(footprint('land'),footprint('other'))).pads.length,0);
});
test('fallback rejects conflicting pin numbers, pad IDs, missing lands and conflicting nets',()=>{
  for(const bad of [
    [...assigned,['PAD_NET','x','1','A','p1']], [...assigned,['PAD_NET','x','2','X','p1']],
    [...assigned,['PAD_NET','x','2','B','other']],assigned.slice(0,2),
    [assigned[0],assigned[1],['PAD_NET','x','2','X','p2']],
  ]) assert.equal(parse({name:'PCB/B.epcb',text:rows(placed,device,name,...bad)}).pads.length,0);
});
test('repeated identities, foreign board, conflicting symbol or device cannot rename a placement',()=>{
  const normal=[library,land,symbol,sch];
  const other=['COMPONENT','y',0,1,10,20,0,{'Unique ID':'uid'}];
  for(const result of [
    parse(board(other,['ATTR','n2',0,'y',3,0,0,'Designator','Second'])),
    parse(board(),[...normal,sch]),parse({...board(),name:'PCB/other.epcb'}),
    parse(board(),[library,land,symbol,{...sch,text:sch.text.replace('"dev"','"foreign"')}]),
    parse(board(),[library,land,{...symbol,text:symbol.text.replace('"2"','"3"')},sch])
  ]) assert.ok(result.pads.every(p=>p.designator!=='J8'));
});
const parts=['A','B'].map(designator=>({designator,pins:[{number:'1',name:'IO',net:'$N_P1_44'}]}));
const pad=(designator:string, net='$2N10')=>({designator,pinNumber:'1',net,layer:1,xMil:1,yMil:2});
test('only a complete pin set confirms an automatic alias and unambiguous copper pads',()=>{
  const good=[pad('A'),pad('B')];
  const first=(pads:ReturnType<typeof pad>[])=>buildUniversalGraph(parts,pads).pcbEvidence?.['A.1'];
  assert.equal(first(good)?.net,'$2N10');
  for(const bad of [good.slice(0,1),[...good,pad('C')],[...good,pad('A','wrong')],[...good,pad('A','')],[]])
    assert.equal(first(bad),undefined);
  assert.equal(buildUniversalGraph(parts.map((p,i)=>({...p,boardId:String(i)})),good).pcbEvidence?.['A.1'],undefined);
});
test('ordinary evidence displays the PCB spelling, and partial evidence stays UNKNOWN',()=>{
  const graph=buildUniversalGraph(parts.map(p=>({...p,pins:[{number:'1',name:'IO',net:'named'}]})),
    [{...pad('A','named'),pcbDesignator:'Test'}]);
  assert.equal(graph.pcbEvidence?.['A.1']?.pcbDesignator,'Test');
  assert.equal(connectionGroups(graph).groups[0].pcb?.matched,1);
  assert.equal(connectionGroups(graph).groups[0].pcb?.total,2);
});
test('automatic alias fails for the whole network if another physical land on a pin is empty or conflicting',()=>{
  for (const net of ['', 'wrong']) {
    const graph=buildUniversalGraph(parts,[pad('A'),pad('B'),pad('B',net)]);
    assert.equal(graph.pcbEvidence?.['A.1'],undefined);
  }
});
test('an explicit valid placement override wins, and must not rename against a different schematic footprint',()=>{
  const alt={name:'FOOTPRINT/override.efoo',text:land.text};
  const r=parse(board(footprint('override')),[library,symbol,sch,land,alt]);
  assert.equal(r.pads.length,3);
  assert.ok(r.pads.every(p=>p.designator==='Probe' && !p.pcbDesignator));
});
test('contradictory identity attributes in the schematic do not authorize a rename',()=>{
  const other={...sch,text:sch.text+'\n'+rows(['ATTR','extra','c','Unique ID','other'],['ATTR','last','c','Unique ID','uid'])};
  assert.ok(parse(board(),[library,symbol,other,land]).pads.every(p=>p.designator==='Probe'));
});
