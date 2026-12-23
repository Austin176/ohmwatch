// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { verifyAddress } from '../ui/src/lib/i2cBench.ts';
import { verifyBridge } from '../ui/src/lib/bridgeBench.ts';

const make = (
  designator: string,
  partNumber: string,
  names: string[],
  nets: string[],
  manufacturer = '',
  footprint = '',
) => ({
  displayName: partNumber,
  designator,
  partNumber,
  manufacturer,
  footprint,
  pins: names.map((name, k) => ({ name, number: String(k + 1), net: nets[k] })),
});
test('probe needs a real return path and reproduces source current including contact loss', async () => {
  const a = make('a', 'Test-Point', ['1'], ['sig']),
    b = make('b', 'Test-Point', ['1'], ['GND']);
  const jobs = () => {
    const g = buildUniversalGraph([a, b, { ...make('r', 'R', ['1', '2'], ['sig', 'GND']), value: '1kΩ' }]);
    return planSimulation(g).jobs.filter((j) => j.scenario?.startsWith('单针'));
  };
  const [j] = jobs();
  assert.equal(j.refs.length, 3);
  const plot = await simulate(j.netlist);
  assert.ok(Math.abs(plot.traces.find((t) => t.name === j.probe)!.y[0] - 20 * Math.log10(1 / 1050.1)) < 1e-5);
  a.pins[0].net = 'unconnected';
  assert.equal(jobs().length, 0);
});
test('six-step bridge requires real gate paths and checks each loaded phase', async () => {
  const names =
    'LIN1 LIN2 LIN3 VCC NC COM NC NC LO3 LO2 LO1 VS3 HO3 VB3 VS2 HO2 VB2 VS1 HO1 VB1 NC HIN1 HIN2 HIN3 EP'.split(
      ' ',
    );
  const p = make(
    'driver',
    'FD6288Q',
    names,
    names.map((n) => (['COM', 'EP'].includes(n) ? 'GND' : n === 'NC' ? '' : n)),
    'Fortior Tech',
    'QFN-24-EP(4x4)',
  );
  const parts = [p];
  for (const net of ['rail', 'GND', 'VS1', 'VS2', 'VS3']) parts.push(make('pad' + net, '焊盘', ['1'], [net]));
  for (const i of [1, 2, 3])
    for (const side of ['H', 'L']) {
      const d = side === 'H' ? 'rail' : 'VS' + i,
        s = side === 'H' ? 'VS' + i : 'GND',
        gate = 'gate' + side + i;
      parts.push(
        make(
          'Q' + side + i,
          'HYG015N04LS1C2',
          'S S S G D D D D D'.split(' '),
          [s, s, s, gate, d, d, d, d, d],
          'HUAYI',
          'DFN-8(5.2x5.9)',
        ),
      );
      parts.push(
        Object.assign(make('R' + side + i, 'R', ['1', '2'], [side + 'O' + i, gate]), { value: '10Ω' }),
      );
    }
  const jobs = () =>
    planSimulation(buildUniversalGraph(parts)).jobs.filter((j) => j.scenario?.startsWith('三相六步'));
  const [j] = jobs();
  const plot = await simulate(j.netlist);
  assert.equal(verifyBridge(plot), 'PASS');
  plot.traces.find((t) => t.name === 'v(phase0)')!.y.fill(0);
  assert.equal(verifyBridge(plot), 'FAIL');
  parts.pop();
  assert.equal(jobs().length, 0);
});

test('shared I2C resolves two strapped devices, an absent address and a collision from the sampled voltage', async () => {
  const sensor = (designator: string, a0: string) =>
    make(
      designator,
      'INA226AIDGSR',
      ['A1', 'A0', 'Alert', 'SDA', 'SCL', 'VS+', 'GND', 'VBUS', 'VIN-', 'VIN+'],
      ['GND', a0, 'alert', 'SDA', 'SCL', '3V3', 'GND', 'bus', 'low', 'high'],
      'TI',
      'VSSOP-10',
    );
  const jobs = (a0: string) =>
    planSimulation(
      buildUniversalGraph([
        sensor('A', 'GND'),
        sensor('B', a0),
        ...['SCL', 'SDA'].map((n, i) => ({
          ...make('pull' + i, 'R', ['1', '2'], [n, '3V3']),
          value: '4.7kΩ',
        })),
      ]),
    ).jobs.filter((j) => j.scenario?.startsWith('I²C 地址写'));
  const list = jobs('3V3');
  assert.equal(list.length, 3);
  for (const j of list) {
    const plot = await simulate(j.netlist);
    assert.equal(verifyAddress(j, plot), 'PASS');
    plot.traces.find((t) => t.name === 'v(sda)')!.y.fill(0);
    assert.equal(verifyAddress(j, plot), 'FAIL');
  }
  const clash = jobs('GND')[0];
  assert.equal(verifyAddress(clash, await simulate(clash.netlist)), 'FAIL');
});
import { referencePart, runReference } from '../ui/server/tiReference.ts';
import { linkBench } from '../ui/src/lib/linkBench.ts';
test('op amp library selection requires exact package pins and pinned archive', async () => {
  const p = make(
    'ic',
    'TLV8542RUGR',
    'OUTA INA- INA+ V- INB+ INB- OUTB V+'.split(' '),
    [],
    'TI',
    'X2-QFN-8(1.5x1.5)',
  );
  assert.equal(referencePart(p)?.key, 'TLV8542RUGR');
  await assert.rejects(runReference('TLV8542RUGR', Buffer.from('wrong revision')));
  p.pins[0].name = 'OUTB';
  assert.equal(referencePart(p), undefined);
});
test('BOOT0 depends on a physical rail and jumper, a pull-down and other drivers', async () => {
  const g = buildUniversalGraph([
    make(
      'chip',
      'GD32F407VET6',
      ['VSS', 'VDD', 'BOOT0'],
      ['GND', '3V3', 'str'],
      'GigaDevice',
      'LQFP-100(14x14)',
    ),
    make('header', 'Connector', ['1', '2'], ['3V3', 'str']),
    { ...make('res', 'R', ['1', '2'], ['str', 'GND']), value: '10kΩ' },
  ]);
  const m = g.modules.find((m) => m.type === 'Boot strap')!;
  g.parts[0].endpoints[2].number = '94';
  const jobs = linkBench(g, m, {}).filter((j) => j.scenario?.startsWith('BOOT0'));
  assert.equal(jobs.length, 4);
  for (const [i, j] of jobs.entries()) {
    const v = (await simulate(j.netlist)).traces.find((t) => t.name === j.probe)!.y[0];
    assert.ok(i ? v > 3.2 : v < 0.1);
  }
});
import { verifyBus } from '../ui/src/lib/busFunctional.ts';
test('RS485 requires a tied direction input and explicit connector, detects receiver failure', async () => {
  const p = make(
    'ic',
    'SP3485EN-L/TR',
    ['RO', '#RE', 'DE', 'DI', 'GND', 'A', 'B', 'VCC'],
    ['rx', 'e', 'e', 'tx', 'GND', 'a', 'b', '3V3'],
    'MaxLinear',
    'SOIC-8',
  );
  const h = make('jack', 'Connector', ['1', '2', '3'], ['GND', 'a', 'b']);
  const jobs = () =>
    planSimulation(buildUniversalGraph([p, h])).jobs.filter((j) => j.scenario?.startsWith('RS485'));
  const j = jobs();
  assert.equal(j.length, 2);
  for (const t of j) {
    const plot = await simulate(t.netlist);
    assert.equal(verifyBus(t, plot)?.status, 'PASS');
    if (t.scenario?.endsWith('接收')) {
      plot.traces.find((t) => t.name === 'v(rx)')!.y.fill(0);
      assert.equal(verifyBus(t, plot)?.status, 'FAIL');
    }
  }
  p.pins[1].net = 'enable2';
  assert.equal(jobs().length, 0);
});
test('crystal load uses the series combination and rejects split returns', async () => {
  const x = {
    ...make('crystal', 'X', '1 2'.split(' '), ['in', 'out'], 'test', 'SMD3215-2P'),
    displayName: '晶振',
    description: '晶振类型:贴片晶振;频率:32.768kHz;负载电容:7pF;',
  };
  const caps = ['in', 'out'].map((n, i) => ({
    ...make('C' + i, 'C', ['1', '2'], [n, 'GND']),
    value: '10pF',
  }));
  const build = () => buildUniversalGraph([x, ...caps]);
  const g = build(),
    m = g.modules.find((m) => m.type === 'Crystal loading')!;
  assert.equal(m.parameters.strayNeededPF, 2);
  const jobs = planSimulation(g).jobs.filter((j) => j.moduleId === m.id);
  assert.equal(jobs.length, 3);
  for (const j of jobs) {
    const t = await simulate(j.netlist);
    assert.equal(t.x.length, 1001);
    assert.ok(j.diagnostic);
  }
  caps[1].pins[1].net = 'AGND';
  assert.ok(!build().modules.some((m) => m.type === 'Crystal loading'));
});
