// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { busFunctional, verifyBus } from '../ui/src/lib/busFunctional.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const make = (partNumber: string, manufacturer: string, footprint: string, names: string[], nets: string[]) =>
  buildUniversalGraph([
    {
      designator: 'renamed',
      manufacturer,
      partNumber,
      footprint,
      pins: names.map((name, i) => ({ name, net: nets[i], number: String(i + 1) })),
    },
  ]);
test('CAN driver follows TX, detects recessive and dominant voltages, rejects swapped bus pins', async () => {
  const g = make(
    'MCP2562FD-E/SN',
    'MICROCHIP',
    'SOIC-8',
    ['TXD', 'VSS', 'VDD', 'RXD', 'VIO', 'CANL', 'CANH', 'STBY'],
    ['t', 'GND', 'a', 'r', 'b', 'l', 'h', 'ctrl'],
  );
  for (const type of ['CAN', 'CAN logic']) {
    const m = g.modules.find((t) => t.type === type)!;
    const [job] = busFunctional(g, m);
    const plot = await simulate(job.netlist);
    assert.deepEqual(verifyBus(job, plot), { status: 'PASS', checked: 5 });
    plot.traces.find((t) => t.name === 'v(rx)')!.y.fill(0);
    assert.equal(verifyBus(job, plot)?.status, 'FAIL');
    plot.traces = [];
    assert.equal(verifyBus(job, plot)?.status, 'UNKNOWN');
    assert.deepEqual(busFunctional(g, m, { voltage: 5 }), []);
  }
  g.parts[0].endpoints.find((e) => e.number === '6')!.name = 'CANH';
  assert.deepEqual(
    busFunctional(
      g,
      g.modules.find((m) => m.type === 'CAN')!,
    ),
    [],
  );
});
test('UART frame recovery includes start, eight data bits, stop and idle guards', async () => {
  const g = make(
    'CH340C',
    'WCH',
    'SOP-16',
    [
      'GND',
      'TXD',
      'RXD',
      'V3',
      'UD+',
      'UD-',
      'NC',
      'OUT',
      'CTS',
      'DSR',
      'RI',
      'DCD',
      'DTR',
      'RTS',
      'R232',
      'VCC',
    ],
    ['GND', 'tx', 'rx', 'io', 'dp', 'dm', '', '', '', '', '', '', '', '', '', 'io'],
  );
  const m = g.modules.find((t) => t.type === 'UART')!;
  const jobs = busFunctional(g, m).filter((j) => !j.diagnostic);
  assert.equal(jobs.length, 2);
  for (const j of jobs) {
    const p = await simulate(j.netlist);
    assert.deepEqual(verifyBus(j, p), { status: 'PASS', checked: 12 });
    p.traces.find((t) => t.name === 'v(rx)')!.y.fill(3.3);
    assert.equal(verifyBus(j, p)?.status, 'FAIL');
  }
});
test('SPI phase and identity read vector reject corrupted response', async () => {
  const g = make(
    'LSM6DSV16XTR',
    'ST',
    'LGA-14(2.5x3)',
    [
      'SDO/SA0',
      'SDx',
      'SCx',
      'INT1',
      'Vdd_IO',
      'GND',
      'GND',
      'Vdd',
      'INT2',
      'OCS_Aux',
      'SDO_Aux',
      'CS',
      'SCL',
      'SDA',
    ],
    ['q', 'GND', 'GND', 'a', 'io', 'GND', 'GND', 'io', 'b', '', '', 'c', 's', 'd'],
  );
  const m = g.modules.find((t) => t.type === 'SPI mux')!;
  const [j] = busFunctional(g, m);
  const p = await simulate(j.netlist);
  assert.deepEqual(verifyBus(j, p), { status: 'PASS', checked: 16 });
  p.traces.find((t) => t.name === 'v(miso)')!.y.fill(0);
  assert.equal(verifyBus(j, p)?.status, 'FAIL');
});
test('USB simulation distinguishes J, K and both-low line states', async () => {
  const g = make(
    'CH340C',
    'WCH',
    'SOP-16',
    [
      'GND',
      'TXD',
      'RXD',
      'V3',
      'D+',
      'D-',
      'NC',
      'OUT',
      'CTS',
      'DSR',
      'RI',
      'DCD',
      'DTR',
      'RTS',
      'R232',
      'VCC',
    ],
    ['GND', 'tx', 'rx', 'io', 'dp', 'dm', '', '', '', '', '', '', '', '', '', 'io'],
  );
  const m = g.modules.find((t) => t.type === 'USB')!;
  const [j] = busFunctional(g, m);
  const p = await simulate(j.netlist);
  assert.deepEqual(verifyBus(j, p), { status: 'PASS', checked: 11 });
  p.traces.find((t) => t.name === 'v(dm)')!.y.fill(0);
  assert.equal(verifyBus(j, p)?.status, 'FAIL');
});
