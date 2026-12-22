// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentProbe, probeBench, probeLevels } from '../ui/src/lib/probeBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';

function make(designator: string, partNumber: string, footprint: string, pads: string[][]) {
  return {
    designator,
    displayName: partNumber.startsWith('PZ254') ? '排针' : partNumber,
    partNumber,
    footprint,
    manufacturer: 'MICROCHIP',
    pins: pads.map(([number, name, net]) => ({ number, name, net })),
  };
}
const point = (name: string, net: string) => make(name, 'Test-Point', 'pad', [['1', '1', net]]);
const host = make('MC', 'CH32V203F8U', 'QFN20_3x3', [
  ['16', 'PA13/SWD/PA12', 'data'],
  ['17', 'PA14/SWC/PA11', 'clock'],
  ['0', 'GND', 'GND'],
  ['19', 'VDD', '3V3'],
]);
const avr = make('A', 'ATTINY1616-MNR', 'QFN-20-EP(3x3)', [
  ['19', 'PA0/RESET#/UPDI', 'bus'],
  ['3', 'GND', 'GND'],
  ['4', 'VDD', 'supply'],
]);
const header = make(
  'H8',
  'PZ254V-11-08P',
  '插件,P=2.54mm',
  Array.from({ length: 8 }, (_, i) => [String(i + 1), String(i + 1), i === 2 ? 'bus' : 'port' + i]),
);
const jack = make('J1', 'SM03B-SRSS-TB(LF)(SN)', 'connector', [
  ['1', '1', 'bus'],
  ['2', '2', 'GND'],
  ['3', '3', 'supply'],
]);
function jobs(parts: ReturnType<typeof make>[], loadOhms?: number) {
  const g = buildUniversalGraph(parts);
  augmentProbe(g);
  return g.modules.flatMap((m) => probeBench(g, m, { loadOhms }));
}
for (const parts of [
  [host, point('TP4', 'data'), point('TP5', 'clock')],
  [avr, header, jack],
]) {
  test(parts[0].partNumber + ' probe capacitance delays settling; low impedance clamps high', async () => {
    const set = jobs(parts);
    assert.equal(set.length, 3);
    let prev = 0;
    for (const j of set) {
      const p = await simulate(j.netlist);
      const levels = probeLevels(j, p)!;
      assert.ok(levels.every((row) => row.settled && row.rise! > prev));
      prev = levels[0].rise!;
      assert.equal(probeLevels(j, { ...p, traces: [] }), undefined);
    }
    const short = jobs(parts, 10)[0];
    assert.ok(probeLevels(short, await simulate(short.netlist))!.every((row) => !row.settled));
    assert.equal(jobs(parts.slice(0, 2)).length, 0);
    assert.equal(jobs([...parts, point('TP8', parts[0].pins[0].net)]).length, 0);
  });
}

test('named singleton source to ADC pad uses real series resistance and assumed capacitance', async () => {
  const cpu = {...host, pins: [...host.pins, {number:'1',name:'PA0/WKUP/ADC0',net:'sample'}]};
  const series = {...make('R99','={Value}','0402',[['1','1','A_INPUT'],['2','2','sample']]),value:'10K'};
  const run = (chip:typeof host,...extra:ReturnType<typeof make>[]) => jobs([chip,series,point('TP3','clock'),point('TP4','data'),...extra]).filter(j=>j.refs.includes('R99'));
  const cases = run(cpu);
  assert.equal(cases.length,3);
  for (const [k,j] of cases.entries()) {
    assert.ok(j.diagnostic);
    const plot = await simulate(j.netlist);
    assert.deepEqual(plot.warnings,[]);
    const y = plot.traces.find((t)=>t.name===j.probe)!.y;
    const i = plot.x.findIndex((x)=>x>=100.5e-9 + 10000*[5,20,100][k]*1e-12);
    assert.ok(Math.abs(y[i]-(1-Math.exp(-1)))<0.02);
  }
  assert.equal(run(cpu,point('TP1','sample')).length,0);
  assert.equal(run(cpu,point('TP2','A_INPUT')).length,0);
  assert.equal(run(host).length,0);
});
