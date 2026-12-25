// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEpro1Archive } from '../src/collector/epro1Parser.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';

const entry = (name: string, rows: unknown[][]) => ({
  name, text: rows.map(row => JSON.stringify(row)).join('\n'),
});
function land(extra: unknown[], graphic: unknown[] = ['POLY','art',0,'',3]) {
  const result = parseEpro1Archive([
    entry('f.efoo', [['PAD','p',0,'',1,'1',0,0,0], graphic]),
    entry('b.epcb', [
      ['COMPONENT','c',0,1,0,0,0,{Footprint:'f'}],
      ['ATTR','a',0,'c',0,0,0,'Designator','R1'],
      ['PAD_NET','c','1','SIG','p'], ['PAD_NET','c',...extra],
    ]),
  ], () => null);
  assert.equal(result.pads.length,1);
  return result.pads[0].net;
}
test('empty links to identified footprint graphics do not invalidate real pads', () => {
  assert.equal(land(['','','art']), 'SIG');
  assert.equal(land(['','','art'],['FILL','art',0,'',12]), 'SIG');
});
test('unresolved, copper, malformed, conflicting and duplicate pad links remain unknown', () => {
  for (const link of [['','','absent'],['','','p'],['1','SIG','p'],['1','OTHER','p'],
    ['','SIG','art'],[null,null,'art']]) assert.equal(land(link),'');
  assert.equal(land(['','','art'],['POLY','art',0,'',1]),'');
  assert.equal(land(['','','p'],['POLY','p',0,'',3]),'');
});
function units(second: string, number = '2') {
  const unit = (id:string, n:string) => [
    ['PART',id], ['PIN','pin',1,null,0,0],
    ['ATTR',id+'a','pin','NUMBER',n],
  ];
  return parseEpro1Archive([
    entry('s.esym',[...unit('X.1','1'),...unit('X.2',number)]),
    entry('p.esch',['X.1',second].map((part,i) =>
      ['COMPONENT','c'+i,part,100*i,0,0,0,{Designator:'U1',Symbol:'s'}])),
  ], () => null);
}
test('PART scopes pins even if both PIN records carry index 1', () => {
  const a=units('X.2');
  assert.deepEqual(a.components.map(c=>c.pins.map(p=>p.number)),[['1'],['2']]);
  const b=units('X.3');
  assert.ok(b.uncertainDesignators.includes('U1'));
  assert.equal(b.components.flatMap(c=>c.pins).length,1);
});
test('physical duplicates across selected sections remain uncertain', () => {
  const a=units('X.2','1');
  const graph=buildUniversalGraph(a.components,a.pads);
  assert.deepEqual(a.uncertainDesignators,['U1']);
  assert.deepEqual(a.uncertainPinKeys,['U1.1']);
  assert.equal(graph.pcbEvidence?.['U1.1'],undefined);
});
