// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEpro1Archive } from '../src/collector/epro1Parser.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { connectionGroups } from '../ui/src/lib/connectionGroups.ts';

const rows = (...data: unknown[][]) => data.map(row => JSON.stringify(row)).join('\n');
function readWire(reverse = false, label = 'VIN', disconnected = false) {
  const full = ['WIRE','w',[[0,0,10,0],[10,0,10,10]]];
  const short = ['WIRE','w', disconnected ? [[40,0,50,0]] : [[10,10,10,0]]];
  return parseEpro1Archive([
    {name:'s.esym',text:rows(['PIN','p',1,null,0,0],['ATTR','a','p','NUMBER','1'])},
    {name:'1.esch',text:rows(['COMPONENT','x','X.1',0,0,0,0,{Designator:'U7',Symbol:'s'}],
      reverse ? short : full,['ATTR','a','w','NET','VIN'],
      reverse ? full : short,['ATTR','b','w','NET',label])},
  ], () => null);
}
test('a repeated label segment preserves the full wire in either order, without counting it twice', () => {
  for (const reverse of [true,false]) {
    const result = readWire(reverse);
    assert.equal(result.components[0].pins[0].net,'VIN');
    assert.equal(result.totalWireSegments,2);
  }
});
test('conflicting repeated labels remain uncertain and unrelated geometry is not bridged', () => {
  const result = readWire(false,'VOUT');
  assert.deepEqual(result.uncertainPinKeys,['U7.1']);
  assert.equal(result.components[0].pins[0].net,'');
  assert.notEqual(readWire(false,'VOUT',true).components[0].pins[0].net,'VOUT');
});

function supply(description = 'DC/DC module', secondary = 'AGND', pads = 4, blocked = false) {
  const pins = ['Vin','GND','Vo','0V'].map((name,i) =>
    ({name,number:String(i+1),net:['12V','GND','3V3',secondary][i]}));
  const g = buildUniversalGraph([{designator:'U71',partNumber:'MODULE',description,pins}],
    pins.slice(0,pads).map(p => ({designator:'U71',pinNumber:p.number,net:p.net,layer:1,xMil:0,yMil:0})));
  return connectionGroups(g,[],blocked ? ['U71.3'] : []).groups.filter(x=>x.type==='Isolated supply');
}
test('a corroborated converter displays two independent sides without adding any shared terminal', () => {
  const groups = supply();
  assert.equal(groups.length,1);
  assert.deepEqual(groups[0].pcb,{matched:4,total:4});
  assert.deepEqual(groups[0].nets.map(n=>[n.name,n.boundary,n.terminals]),[
    ['12V',true,['U71.1']],['GND',true,['U71.2']],['3V3',true,['U71.3']],['AGND',true,['U71.4']],
  ]);
});
test('shared returns, connectors, missing pads and withheld pins cannot establish conversion', () => {
  assert.deepEqual(supply(undefined,'GND'),[]);
  assert.deepEqual(supply('connector'),[]);
  assert.deepEqual(supply(undefined,undefined,3),[]);
  assert.deepEqual(supply(undefined,undefined,4,true),[]);
});
