// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { UniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentSwitches, switchBench } from '../ui/src/lib/switchBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const part = (id: string, kind: string, nodes: string[], si?: number) => ({
  id,
  kind,
  nodes,
  si,
  fitted: true,
  issues: [],
  endpoints: nodes.map((node, i) => ({
    node,
    number: String(i + 1),
    name: kind === 'Polarized port' ? (i ? '-' : '+') : String(i + 1),
  })),
});
test('selector charges capacitors, drives the wired divider and discharges after release', async () => {
  const g = {
    parts: [
      {
        ...part('A', 'Unknown', ['', 'src', 'out', 'GND', 'GND']),
        partNumber: '拨动开关_侧',
        footprint: '插件',
      },
      part('X', 'Polarized port', ['src', 'GND']),
      part('Y', 'R', ['out', 'tap'], 300000),
      part('Z', 'R', ['tap', 'GND'], 100000),
      part('C', 'C', ['out', 'GND'], 20e-6),
    ],
    nets: [{ id: 'GND', ground: true }],
    modules: [],
  } as unknown as UniversalGraph;
  augmentSwitches(g);
  augmentSwitches(g);
  assert.equal(g.modules.length, 1);
  const [j] = switchBench(g, g.modules[0]);
  const p = await simulate(j.netlist);
  const peak = (n: string) => Math.max(...p.traces.find((t) => t.name === n)!.y);
  assert.ok(Math.abs(peak('v(load)') - 0.908) < 0.002);
  assert.ok(Math.abs(peak('v(tap)') / peak('v(load)') - 0.25) < 1e-6);
  assert.ok(p.traces.find((t) => t.name === j.probe)!.y.at(-1)! < 0.003);
  g.parts[0].endpoints[0].node = 'other';
  assert.throws(() => switchBench(g, g.modules[0]));
});
test('unloaded tactile contact is marked diagnostic and never joins a similarly named net', async () => {
  const g = {
    parts: [
      {
        ...part('A', 'Button', ['GND', 'CLK', 'GND', 'GND']),
        partNumber: 'TS24CA',
        manufacturer: 'SHOU HAN',
        footprint: 'SMD,4.6x1.8mm',
      },
    ],
    nets: [
      { id: 'GND', ground: true },
      { id: 'CLK', members: ['A'] },
      { id: 'SCLK', members: ['other'] },
    ],
    modules: [],
  } as unknown as UniversalGraph;
  augmentSwitches(g);
  const js = switchBench(g, g.modules[0]);
  assert.equal(js.length, 2);
  for (const j of js) {
    assert.ok(j.diagnostic);
    assert.deepEqual(j.refs, ['A']);
    assert.equal(j.nodes.SCLK, undefined);
  }
  g.nets[1].members.push('other');
  assert.throws(() => switchBench(g, g.modules[0]));
});
