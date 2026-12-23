// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph, type GraphSource } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { mergeSymbols } from '../ui/src/lib/edaCircuit.ts';

function part(designator: string, ...pins: [string, string][]): GraphSource {
  return { designator, pins: pins.map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
const regulator = {
  ...part('chip', ['GND', 'GND'], ['OUT', 'out'], ['VIN', 'in']),
  partNumber: 'HR1117V-3.3', description: '工作电压:15V;输出电压:3.3V;输出电流:1A;',
};
const lamp = {
  ...part('light', ['+', 'mid'], ['-', 'GND']),
  partNumber: 'YLED0603R', description: '正向压降(Vf):1.8V~2.4V;正向电流:25mA;',
};
const resistor = { ...part('feed', ['', 'mid'], ['', 'drive']), value: '2kΩ' };

test('exact pin order and rated loads yield diagnostic DC curves only', async () => {
  for (const parts of [[regulator], [lamp, resistor]]) {
    const plan = planSimulation(buildUniversalGraph(parts));
    const job = plan.jobs.find(j => j.refs.includes(parts[0].designator))!;
    assert.ok(job?.diagnostic);
    const plot = await simulate(job.netlist);
    const end = plot.traces.find(t => t.name === job.probe)!.y.at(-1)!;
    assert.ok(parts[0] === regulator ? Math.abs(end - 3.3) < 1e-6 : end < 0 && -end < 0.025);
  }
});

test('missing model, unknown return, wrong polarity, absent ratings and overload reject', () => {
  function reject(parts: GraphSource[], reason: RegExp, loadOhms?: number) {
    const graph = buildUniversalGraph(parts);
    const m = graph.modules.find(m => m.refs[0] === parts[0].designator)!;
    const plan = planSimulation(graph, { loadOhms });
    assert.ok(!plan.jobs.some(j => j.moduleId === m.id));
    assert.match(plan.skipped.find(s => s.moduleId === m.id)!.reason, reason);
  }
  reject([{ ...regulator, partNumber: 'unknown' }], /未匹配/);
  reject([{ ...regulator, ...part('chip', ['GND', ''], ['OUT', 'out'], ['VIN', 'in']) }], /参考地未知/);
  reject([{ ...regulator, ...part('chip', ['GND', 'GND'], ['VIN', 'in'], ['OUT', 'out']) }], /脚序/);
  reject([{ ...regulator, partNumber: 'HT7333', description: '' }], /额定电流/);
  reject([regulator], /负载/, 1);
  reject([{ ...lamp, partNumber: 'NCD0805R1' }, resistor], /极性脚序/);
  reject([{ ...lamp, ...part('light', ['+', 'mid'], ['-', 'floating']) }, resistor], /参考地未知/);
  reject([lamp, { ...resistor, value: '10Ω' }], /额定电流/);
});

test('multiple switch rails preserve all candidates without diagnosing a short or an open', () => {
  const chip = part('switcher', ['VIN', 'in'], ['SW1', 'a'], ['SW2', 'b'], ['GND', 'GND']);
  const coil = { ...part('coil', ['', 'a'], ['', 'b']), value: '1uH' };
  const cap = { ...part('bypass', ['', 'in'], ['', 'GND']), value: '1uF' };
  const trace = buildUniversalGraph([chip, coil, cap]).modules.find(m => m.regulatorTrace)!.regulatorTrace!;
  assert.deepEqual(trace.sw.candidates.map(c => c.net), ['a', 'b']);
  assert.equal(trace.inductor.candidates.length, 2);
  assert.equal(trace.inputCap.result, 'MATCHED');
  for (const step of [trace.sw, trace.inductor, trace.feedback, trace.outputCap, trace.output]) {
    assert.equal(step.result, 'UNKNOWN');
    assert.ok(step.reason);
  }
});

test('grounded output, isolated output and missing inductor mapping are distinct', () => {
  for (const [net, expected] of [['GND', 'SHORT_TO_GROUND'], ['lonely', 'OPEN'], ['', 'UNKNOWN']]) {
    const chip = part('switcher', ['VIN', 'in'], ['SW', 'a'], ['GND', 'GND']);
    const coil = { ...part('coil', ['', 'a'], ['', net]), value: '1uH' };
    const m = buildUniversalGraph([chip, coil]).modules.find(m => m.regulatorTrace)!;
    assert.equal(m.regulatorTrace!.output.result, expected);
    assert.ok(!m.simulatable);
  }
});

test('boost output evidence excludes the input side of the inductor', () => {
  const chip = part('boost', ['VIN', 'input'], ['SW', 'sw'], ['OUT', 'rail'], ['FB', 'rail'], ['GND', 'GND']);
  const coil = { ...part('coil', ['', 'input'], ['', 'sw']), value: '1uH' };
  const trace = buildUniversalGraph([chip, coil]).modules.find(m => m.type === 'Boost')!.regulatorTrace!;
  assert.deepEqual(trace.output.candidates.map(c => c.net), ['rail', 'rail']);
});

test('family identification is independent of reference and does not imply a solver', () => {
  const ids = ['ESP32-S3FN8', 'NodeMCU-32SLua', 'FP7209mR-G1', 'PY32F003F16U6TR',
    'MBR2045MFST1G', 'USBLC6-2SC6', 'PESD5V0S1UB', 'ESP-PSRAM64H', 'FP7209-fake'];
  const g = buildUniversalGraph(ids.map((partNumber, i) => ({ ...part('item' + i, ['1', '']), partNumber })));
  assert.deepEqual(g.parts.map(p => p.kind), ['SoC', 'MCU module', 'Switching controller', 'MCU',
    'Schottky diode', 'ESD protection', 'ESD protection', 'PSRAM', 'Unknown']);
  assert.equal(g.modules.length, 0);
});

const pad = (pinNumber: string, net = '') => ({ designator: 'chip', pinNumber, net, xMil: 0, yMil: 0, layer: 1 });
test('empty PCB pads retain raw and schematic evidence, including missing pin mappings', () => {
  const chip = part('chip', ['EN', ''], ['GPIO', 'data'], ['NC', '']);
  chip.pins![0].noConnect = true;
  const g = buildUniversalGraph([chip], [pad('1'), pad('2', ' '), pad('3'), pad('4'), pad('5', 'real')]);
  assert.deepEqual(g.emptyPads?.map(e => e.reason), ['SCHEMATIC_NC', 'PCB_EMPTY', 'PCB_EMPTY', 'MAPPING_MISSING_OR_AMBIGUOUS']);
  assert.equal(g.emptyPads?.[1].schematicNet, 'data');
  assert.equal(g.emptyPads?.[1].net, ' ');
});

test('wired NC names preserve the buck trace while explicit NC blocks enable', () => {
  const chip = { ...part('chip', ['BOOT', 'boot'], ['NC', 'GND'], ['NC', 'GND'], ['FB', 'sense'],
    ['EN', ''], ['GND', 'GND'], ['VIN', '12V'], ['SW', 'sw']), partNumber: 'RT8279GSP' };
  chip.pins![4].noConnect = true;
  const coil = { ...part('coil', ['', 'sw'], ['', 'rail']), value: '10uH' };
  const pads = [pad('2', 'GND'), pad('3', 'GND'), pad('5')];
  const g = buildUniversalGraph([chip, coil], pads);
  assert.ok(g.parts[0].fitted);
  assert.equal(g.parts[0].kind, 'Buck');
  assert.deepEqual(g.parts[0].nodes.slice(1, 5), ['GND', 'GND', 'sense', '']);
  const m = g.modules.find(m => m.type === 'Buck')!;
  assert.equal(m.regulatorTrace!.sw.candidates[0].pin, '8');
  assert.equal(m.regulatorTrace!.feedback.candidates[0].pin, '4');
  assert.ok(planSimulation(g).skipped.some(s => s.moduleId === m.id && /使能|EN/.test(s.reason)));
  assert.ok(!buildUniversalGraph([chip], [pad('2', 'other')]).parts[0].fitted);
  chip.pins![1].noConnect = true;
  const conflict = buildUniversalGraph([chip], pads).parts[0];
  assert.ok(!conflict.fitted);
  assert.equal(conflict.nodes[1], '');
  assert.equal(conflict.endpoints[1].net, 'GND');
});

test('independent equal-valued placements retain identity through symbol merging and pad matching', () => {
  const parts = ['a', 'b', 'c', 'd'].map(uniqueId => ({
    ...part('10uF', ['1', uniqueId], ['2', 'GND']), uniqueId, value: '10uF',
  }));
  const pads = parts.flatMap(p => p.pins!.map(e => ({
    ...pad(e.number, e.net), designator: p.designator, uniqueId: p.uniqueId,
  })));
  assert.equal(mergeSymbols(parts).length, 4);
  const g = buildUniversalGraph(parts, pads);
  assert.equal(new Set(g.parts.map(p => p.id)).size, 4);
  assert.ok(g.parts.every(p => p.fitted && p.kind === 'C' && p.units.length === 1));
  assert.deepEqual(g.parts.map(p => p.uniqueId), ['a', 'b', 'c', 'd']);
  pads[0].net = 'other';
  assert.deepEqual(buildUniversalGraph(parts, pads).parts.map(p => p.fitted), [false, true, true, true]);
  assert.ok(buildUniversalGraph(parts, pads.map(p => ({ ...p, uniqueId: undefined }))).parts.every(p => !p.fitted));
  const units = parts.slice(0, 2).map((p, i) => ({ ...p, pins: [p.pins![i]] }));
  assert.equal(mergeSymbols(units).length, 1);
  assert.equal(buildUniversalGraph(units).parts.length, 1);
});

test('generated aliases require identical complete pin sets and never override named nets', () => {
  const chip = part('chip', ['A', '$N_P1_2'], ['B', '$N_P1_2']);
  const pads = [pad('1', '$2N5'), pad('2', '$2N5')];
  assert.ok(buildUniversalGraph([chip], [...pads, pads[0]]).parts[0].fitted);
  for (const mismatch of [[pads[0]], [...pads, pad('3', '$2N5')], [pad('1', 'VCC'), pad('2', 'VCC')]])
    assert.ok(!buildUniversalGraph([chip], mismatch).parts[0].fitted);
});
