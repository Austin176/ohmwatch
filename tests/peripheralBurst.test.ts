// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { addPeripherals } from '../ui/src/lib/peripheralBurst.ts';
import type { UniversalGraph } from '../ui/src/lib/universalGraph.ts';
import type { SimulationJob } from '../ui/src/lib/universalSimulation.ts';

function fixture() {
  const parts = [
    { id:'load', kind:'R', fitted:true, issues:[], nodes:['port','return'], si:5100 },
    { id:'probe', kind:'Connector', fitted:true, issues:[], nodes:['port','return'] },
    { id:'host', kind:'Unknown', fitted:true, issues:[], nodes:['rail','return'] },
  ];
  const nets = ['port','return','rail'].map(id => ({
    id, ground:id==='return', pins:parts.filter(p=>p.nodes.includes(id)).map(p=>({ ref:p.id })),
  }));
  const graph = {parts,nets} as unknown as UniversalGraph;
  const job = {refs:['host'], nodes:{rail:'n8',return:'0'}, devices:{host:'Xhost'},
    netlist:'test\n.options filetype=ascii\n.save v(vv)\n.end', assumption:''} as unknown as SimulationJob;
  return {graph,job};
}
test('dynamic extension shares the physical net and does not mutate the source job', () => {
  const {graph,job}=fixture();
  const result=addPeripherals(graph,job,'n8');
  assert.equal(result.meters.length,2);
  assert.deepEqual(result.job.refs,['host','load','probe']);
  assert.deepEqual(job.refs,['host']);
  assert.equal(result.job.nodes.port,'auxn0');
  assert.match(result.job.netlist,/Rper0 auxn0 0 5100/);
  assert.match(result.job.netlist,/Rper1x0 auxn0 per1x0 0.05/);
  assert.deepEqual(result.meters[0].probes,['i(@rper0[i])']);
  assert.throws(()=>addPeripherals(graph,job,'n99'));
});
test('unwired, unpopulated, duplicate and unknown-value devices do not enter the extension', () => {
  const {graph,job}=fixture();
  graph.parts[1].fitted=false;
  assert.equal(addPeripherals(graph,job,'n8').meters.length,0);
  graph.parts[1].fitted=true;
  graph.nets[0].pins=[];
  assert.equal(addPeripherals(graph,job,'n8').meters.length,0);
  const other=fixture();
  other.graph.parts[0].si=undefined;
  other.job.refs.push('probe');
  assert.equal(addPeripherals(other.graph,other.job,'n8').meters.length,0);
});
