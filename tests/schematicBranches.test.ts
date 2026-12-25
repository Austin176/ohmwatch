// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { connectionGroups } from '../ui/src/lib/connectionGroups.ts';

function device(designator: string, displayName: string, ...pins: string[]): GraphSource {
  return { designator, displayName, pins: pins.map((pin,i) => {
    const [name,net] = pin.split('=');
    return { name, net, number: String(i+1) };
  }) };
}
const resistor = (id: string, a: string, b: string) => device(id,'Resistor','1='+a,'2='+b);
const button = (id: string, node: string) => device(id,'Push button','B='+node,'A=GND','C=GND','D=GND');
const lamp = (id: string, a: string, k: string) => device(id,'Indicator LED','A='+a,'K='+k);
const keys = [device('Host','Controller','GPIO5=in'),resistor('Limit','in','branch'),button('Press','branch')];
const lights = [device('Host','Controller','IO3=hi','IO1=lo'),resistor('Limit','hi','mid'),
  lamp('Green','mid','lo'),lamp('Yellow','lo','mid')];
const find = (input: GraphSource[]) => connectionGroups(buildUniversalGraph(input)).groups;
const anti = (input: GraphSource[]) => find(input).filter(g=>g.type==='LED' && g.hints.includes('Antiparallel LEDs'));

test('button path traces the resistor, control pin, contact and ground without naming conventions', () => {
  const paths = find([...keys].reverse()).filter(g=>g.type==='Key');
  assert.equal(paths.length,1);
  assert.deepEqual(paths[0].nets.flatMap(n=>n.terminals).sort(),['Host.1','Limit.1','Limit.2','Press.1','Press.2','Press.3','Press.4']);
  assert.ok(paths[0].nets.find(n=>n.name==='GND')?.boundary);
});

test('independent button channels stay separate on common ground and a shared controller', () => {
  const out = find([device('Cpu','Controller','IO1=a','IO2=b'), resistor('X','a','c'), resistor('Y','b','d'),
    button('Left','c'),button('Right','d'),device('Noise','Capacitor','1=z','2=GND')]);
  assert.deepEqual(out.filter(g=>g.type==='Key').map(g=>g.refs.sort().join()).sort(),['Cpu,Left,X','Cpu,Right,Y']);
});

test('no button from pull-downs, missing contacts, disconnected, shorted or loaded junctions', () => {
  for (const list of [
    [keys[0],keys[1],device('Other','Capacitor','1=branch','2=GND')],
    [keys[0],keys[1],device('Open','Push button','1=branch')],
    [keys[0],keys[1],button('Open','x')],
    [keys[0],resistor('Wrong','in','in'),button('Push','in')],
    [...keys,device('Tap','Header','1=branch')],
    [keys[0],keys[1],device('Other','Push button','1=branch','2=VCC')],
    [keys[0],keys[1],{...keys[2],fitted:false}],
  ]) assert.ok(!find(list).some(g=>g.type==='Key'));
});

test('opposite anodes and cathodes on the same two nodes with a common driver and series resistor', () => {
  const [g]=anti([lights[3],lights[0],lights[2],resistor('Limit','mid','hi')]);
  assert.ok(g);
  assert.deepEqual(g.refs.sort(),['Green','Host','Limit','Yellow']);
  assert.deepEqual(g.nets.flatMap(n=>n.terminals).sort(),['Green.1','Green.2','Host.1','Host.2','Limit.1','Limit.2','Yellow.1','Yellow.2']);
});

test('parallel, ambiguous, incomplete or non-light diodes do not yield an antiparallel LED pair', () => {
  for (const other of [
    lamp('Peer','mid','lo'),lamp('Peer','other','mid'),lamp('Peer','lo',''),lamp('Peer','lo','lo'),
    device('Peer','LED','1=lo','2=mid'),device('Peer','LED','A=lo'),device('Peer','Diode','A=lo','K=mid'),
    device('Peer','LED ESD protector','A=lo','K=mid'),device('Peer','LED driver','A=lo','K=mid'),
    {...lights[3],addIntoBom:false}, {...lights[3],fitted:false},
  ]) assert.equal(anti([...lights.slice(0,3),other]).length,0,other.displayName);
  assert.equal(anti(lights.slice(1)).length,0);
  assert.equal(anti([...lights,device('Tap','Controller','IO=mid')]).length,0);
  assert.equal(anti([device('First','Controller','IO=hi'),device('Second','Controller','IO=lo'),...lights.slice(1)]).length,0);
});

test('single series LED remains a single LED, not an antiparallel pair', () => {
  const input=[device('Host','Controller','IO=hi'), lamp('Light','hi','mid'), resistor('Limit','mid','GND')];
  assert.equal(anti(input).length,0);
  assert.equal(find(input).filter(g=>g.type==='LED').length,1);
});

test('two pairs sharing a return pin never absorb the other channel or ground loads', () => {
  const out=anti([device('Host','Controller','IO1=hi','IO2=lo','IO3=out'),...lights.slice(1),
    resistor('Second','out','inner'),lamp('Blue','inner','lo'),lamp('Red','lo','inner'),
    resistor('Load','else','GND')]);
  assert.deepEqual(out.map(g=>g.refs.sort().join()).sort(),['Blue,Host,Red,Second','Green,Host,Limit,Yellow']);
});

test('PCB inconsistency permits only a flagged schematic candidate and never clears rejected parts', () => {
  for(const [input,kind] of [[keys,'Key'],[lights,'LED']] as const) {
    const graph=buildUniversalGraph(input,[{designator:'Limit',pinNumber:'2',net:'different',layer:1,xMil:1,yMil:2}]);
    const before=JSON.stringify(graph);
    const result=connectionGroups(graph);
    assert.ok(result.groups.find(g=>g.type===kind)?.hints.includes('PCB UNKNOWN'));
    assert.ok(result.unknown.includes('Limit'));
    assert.equal(before,JSON.stringify(graph));
    assert.ok(!connectionGroups(graph,['Limit']).groups.some(g=>g.type===kind));
    assert.ok(!connectionGroups(graph,[],['Limit.2']).groups.some(g=>g.type===kind));
    for (const patch of [{fitted:false},{value:'DNP'},{addIntoBom:false}]) {
      const excluded=buildUniversalGraph(input.map(p=>p.designator==='Limit'?{...p,...patch}:p),
        [{designator:'Limit',pinNumber:'2',net:'different',layer:1,xMil:1,yMil:2}]);
      assert.ok(!connectionGroups(excluded).groups.some(g=>g.type===kind));
    }
  }
});

test('no recovery of explicit NC conflicts or repeated physical pins', () => {
  for (const patch of [{noConnect:true},{number:'1'},{number:''}]) {
    const bad={...lights[3],pins:lights[3].pins!.map((p,i)=>i?{...p,...patch}:p)};
    assert.equal(anti([...lights.slice(0,3),bad]).length,0);
  }
});

test('unrelated channels and ground-only paths never complete a pair', () => {
  const ground = [device('Host','Controller','LED1=hi','LED2=GND'), lights[1],
    lamp('Red','mid','GND'),lamp('Blue','GND','mid')];
  assert.equal(anti(ground).length,0);
  assert.equal(anti([lights[0],resistor('Short','lo','mid'),...lights.slice(2)]).length,0);
  assert.equal(anti([lights[0],...lights.slice(2)]).length,0);
});
