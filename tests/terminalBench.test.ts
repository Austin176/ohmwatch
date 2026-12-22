// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { antennaRoutes, verifyRoute, augmentTerminal, terminalBench } from '../ui/src/lib/terminalBench.ts';
import { parseEpro2SchematicRecordStream } from '../src/collector/epro2Schema.ts';
function make(
  designator: string,
  partNumber: string,
  manufacturer: string,
  pads: string[][],
  value?: string,
) {
  return {
    designator,
    partNumber,
    manufacturer,
    displayName: partNumber,
    value,
    pins: pads.map(([number, name, net]) => ({ number, name, net })),
  };
}
const tip = (name: string, n: string) => make(name, 'Test-Point', '', [['1', '1', n]]);
const r = (name: string, a: string, b: string, v: string) =>
  make(
    name,
    'R',
    '',
    [
      ['1', '1', a],
      ['2', '2', b],
    ],
    v,
  );
function jobs(parts: ReturnType<typeof make>[]) {
  const g = buildUniversalGraph(parts);
  augmentTerminal(g);
  return g.modules.flatMap((m) => terminalBench(g, m));
}
test('placement DNP overrides library nominal capacitance', () => {
  const row = (type: string, id: string, body: object) =>
    JSON.stringify({ type, id }) + '||' + JSON.stringify(body);
  const text = [
    row('DOCHEAD', 'd', { docType: 'DEVICE', uuid: 'dev' }),
    row('META', 'md', { attributes: { Value: '100nF' } }),
    row('DOCHEAD', 'p', { docType: 'SCH_PAGE', uuid: 'p' }),
    row('COMPONENT', 'a', { x: 1, y: 1 }),
    row('ATTR', 'r', { parentId: 'a', key: 'Designator', value: 'C42' }),
    row('ATTR', 'd', { parentId: 'a', key: 'Device', value: 'dev' }),
    row('ATTR', 'v', { parentId: 'a', key: 'Value', value: 'DNP' }),
  ].join('\n');
  const c = parseEpro2SchematicRecordStream(text).components[0];
  assert.equal(c.value, 'DNP');
  assert.equal(buildUniversalGraph([c]).parts[0].fitted, false);
});
test('coax includes only fitted jumpers and rejects a populated shunt', async () => {
  const parts = [
    make('J1', 'KH-IPEX-K501-29', 'kinghelm', [
      ['1', 'GND', 'GND'],
      ['2', 'GND', 'GND'],
      ['3', 'GND', 'GND'],
      ['4', 'SIG', 'hub'],
    ]),
    make('RAD', 'ANNA-B402-00B', 'U-BLOX', [
      ['4', 'GND', 'GND'],
      ['6', 'ANT', 'a'],
      ['5', 'ANT_INT', 'b'],
    ]),
    tip('TP5', 'a'),
    tip('TP6', 'b'),
    r('R45', 'hub', 'a', '0Ω'),
    r('R46', 'hub', 'b', '0Ω'),
    r('R48', 'hub', 'GND', 'DNP'),
  ];
  const j = jobs(parts);
  assert.equal(j.length, 2);
  assert.ok(!j[0].refs.includes('R48'));
  const plot = await simulate(j[0].netlist);
  assert.ok(Math.abs(plot.traces.find((t) => t.name === 'v(coax)')!.y[0] + 6.03) < 0.03);
  const g = buildUniversalGraph(parts);
  const routes = antennaRoutes(g, new Set(g.modules.map((m) => m.id)));
  assert.equal(routes.length, 4);
  for (const j of routes) {
    const t = await simulate(j.netlist);
    assert.equal(verifyRoute(j, t)?.status, 'PASS');
    t.traces.find((x) => x.name === j.probe)!.y[20] += 0.001;
    assert.equal(verifyRoute(j, t)?.status, 'FAIL');
  }
  parts[6].value = '100Ω';
  assert.equal(jobs(parts).length, 0);
  parts[6].value = 'DNP';
  parts[5].value = 'DNP';
  assert.equal(jobs(parts).length, 0);
});
test('isolated resistor fixture agrees with divider and requires both TVS returns', async () => {
  const d = (id: string, net: string) =>
    make(id, 'SP1005-01WTG', 'Littelfuse', [
      ['1', '1', 'GND'],
      ['2', '2', net],
    ]);
  const parts = [
    make('A', 'TLV8542RUGR', 'TI', [
      ['1', 'OUTA', 'src'],
      ['2', 'INA-', 'src'],
      ['4', 'V-', 'GND'],
      ['6', 'INB-', 'ret'],
    ]),
    r('R30', 'src', 'x', '41.2k'),
    r('R31', 'y', 'ret', '41.2k'),
    tip('TP6', 'x'),
    tip('TP7', 'y'),
    d('D9', 'x'),
    d('D10', 'y'),
  ];
  const j = jobs(parts);
  assert.equal(j.length, 3);
  const plot = await simulate(j[0].netlist);
  const gain = plot.traces.find((t) => t.name === 'v(sense)')!.y;
  assert.ok(Math.abs(gain[0] - 20 * Math.log10(41201 / 83401.1)) < 0.001);
  assert.ok(gain.at(-1)! < gain[0] - 10);
  parts.at(-1)!.pins[0].net = 'unrelated';
  assert.equal(jobs(parts).length, 0);
});
