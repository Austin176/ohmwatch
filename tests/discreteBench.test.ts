// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { augmentDiscretes, discreteBench } from '../ui/src/lib/discreteBench.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
function fixture(
  manufacturer: string,
  partNumber: string,
  footprint: string,
  roles: string,
  nets: string[],
  description = '',
) {
  const pins = [...roles].map((name, i) => ({ name, number: String(i + 1), net: nets[i] })).reverse();
  const g = buildUniversalGraph([
    { designator: 'sample', manufacturer, partNumber, footprint, pins, description },
  ]);
  augmentDiscretes(g);
  return g.modules.filter((m) => m.type === 'Discrete fixture').flatMap((m) => discreteBench(g, m));
}
async function measure(jobs: ReturnType<typeof fixture>) {
  return Promise.all(
    jobs.map(async (job) => {
      const plot = await simulate(job.netlist);
      assert.deepEqual(plot.warnings, []);
      return plot.traces.find((t) => t.name === job.probe)!.y[0];
    }),
  );
}
test('reverse zener limits depend on current and exact physical pin order', async () => {
  const run = (roles = 'CA', nets = ['signal', 'GND']) =>
    fixture('onsemi', 'MM3Z6V2T1G', 'SOD-323', roles, nets);
  assert.equal(run('AC').length, 0);
  assert.equal(run('CA', ['signal', '']).length, 0);
  assert.deepEqual(
    (await measure(run())).map((v) => +v.toFixed(3)),
    [5.8, 6.2, 6.6],
  );
});
test('CJ NPN and single-point LED calibration reproduce reference currents and voltages', async () => {
  const bjt = fixture('CJ', 'MMBT3904(RANGE:100-300)', 'SOT-23', '123', ['input', 'GND', 'output']);
  assert.deepEqual(
    (await measure(bjt)).map((v) => +v.toFixed(6)),
    [-0.01, -0.01],
  );
  const led = fixture(
    'sample',
    'green',
    '0603',
    'CA',
    ['GND', 'a'],
    '发光颜色:绿色;正向压降(Vf):3.3V;正向电流:20mA;',
  );
  assert.deepEqual(
    (await measure(led)).map((v) => +v.toFixed(4)),
    [3.3],
  );
});
test('potentiometer keeps the strapped wiper topology', async () => {
  const sweep = fixture('BOURNS', '3224W-1-103E', 'SMD-3P,4.8x3.5mm', '123', ['x', 'x', 'y']);
  assert.deepEqual(
    (await measure(sweep)).map((v) => Math.round(-1 / v)),
    [9000, 5000, 1000],
  );
});
test('SM712 requires dual lines and a dedicated common return', async () => {
  const run = (ret: string) => fixture('BOURNS', 'CDSOT23-SM712', 'SOT-23', '123', ['a', 'b', ret]);
  assert.equal(run('line').length, 0);
  assert.deepEqual(
    (await measure(run('GND'))).map((v) => Math.round((10 ** (v / 20) / 2 / Math.PI) * 1e6)),
    [75, 75],
  );
});
test('bidirectional TVS boundaries reflect both polarities and pulse current points', async () => {
  const jobs = fixture('Littelfuse', 'SMAJ5.0CA', 'DO-214AC(SMA)', '12', ['a', 'b']);
  assert.deepEqual(
    (await measure(jobs)).map((v) => +v.toFixed(3)),
    [6.4, -6.4, 9.2, -9.2, 7, -7, 9.2, -9.2],
  );
  assert.ok(jobs.every((j) => j.diagnostic));
});
test('PPTC retains conflicting resistance limits instead of choosing one', async () => {
  const jobs = fixture('BHFUSE', 'BSMD1812-260-13.2V', '1812', '12', ['a', 'b']);
  assert.deepEqual(
    (await measure(jobs)).map((v) => +v.toFixed(3)),
    [0.026, 0.13, 0.182],
  );
});
