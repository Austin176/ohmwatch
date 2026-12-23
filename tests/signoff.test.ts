// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessSignoff } from '../ui/src/lib/signoff.ts';
import { verifyDeviceDomains } from '../ui/src/lib/deviceDomain.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
import { yageo } from '../ui/src/lib/ohmicSpecs.ts';
import { dcDomain } from '../ui/src/lib/ohmicDomain.ts';
import type { Evidence, TestSolver } from '../ui/src/lib/modelProof.ts';

const solve: TestSolver = (j) => simulate(j.netlist);
async function fixture() {
  const part = 'RC0201FR-07100RL';
  const d = dcDomain(part, 10);
  const plot = await simulate(
    [
      'DC reference',
      'Vsource src 0 0',
      ...d.lines,
      '.options filetype=ascii tnom=25',
      '.dc Vsource -10 10 1',
      '.end',
      '',
    ].join('\n'),
  );
  const row: Evidence = {
    ref: 'R1',
    part,
    status: 'PASS',
    scope: 'test',
    shared: true,
    source: '',
    reason: '',
    checks: 840,
    cases: ['DC'],
    hash: yageo[part].sha256,
    dcDomain: d.verify(plot),
  };
  const rows = [row, { ...row, ref: 'R2' }];
  return { rows, stress: await verifyDeviceDomains(rows, solve) };
}
test('endurance waveform checks every plateau without granting hardware approval', async () => {
  const { rows, stress } = await fixture();
  let runs = 0;
  const result = await assessSignoff(rows, stress, (j) => {
    runs++;
    return solve(j);
  });
  assert.equal(runs, 1);
  assert.equal(result.length, 2);
  for (const x of result) {
    assert.equal(x.cycles, 500);
    assert.match(x.detail, /1000 h.*假设.*非整机/);
    assert.equal(x.status, 'PASS');
    assert.equal(x.fullSignoff, 'UNKNOWN');
    const expected = [45, -45, 15, -15].map((dt) => 135000 / (1 + dt * 0.0002));
    for (const [i, e] of x.energyJ.entries()) assert.ok(Math.abs(e - expected[i]) < 1e-6);
  }
});
test('reject incomplete evidence, mutated final cycle, and duplicate stress', async () => {
  const { rows, stress } = await fixture();
  const [a, b] = await assessSignoff(rows, [...stress, stress[1]], async (j) => {
    const p = await solve(j);
    const i = p.x.findIndex((x) => x > 3593000);
    p.traces.find((t) => t.name === 'i(vs3)')!.y[i] *= 1.02;
    return p;
  });
  assert.equal(a.status, 'FAIL');
  assert.equal(b.status, 'UNKNOWN');
  assert.equal(a.fullSignoff, 'UNKNOWN');
  assert.equal((await assessSignoff(rows, [], solve))[0].status, 'UNKNOWN');
  const c = new AbortController();
  c.abort();
  assert.deepEqual(await assessSignoff(rows, stress, solve, c.signal), []);
});

test('drift records are board-bound, guard-banded and cannot certify an entire device', async () => {
  const { compareDrift, driftTemplate } = await import('../ui/src/lib/drift.ts');
  const { rows, stress } = await fixture();
  const proof = await assessSignoff(rows, stress, solve);
  const graph = { parts: [{ id: 'R1', partNumber: rows[0].part, fitted: true, nodes: ['A','0'] }] } as unknown as Parameters<typeof driftTemplate>[0];
  const template = await driftTemplate(graph, proof);
  assert.equal(template.tests.length, 5);
  const sheet = structuredClone(template);
  const run = () => compareDrift(template, JSON.stringify(sheet));
  assert.ok(run().results.every(x => x.status === 'UNKNOWN'));
  sheet.tests.forEach((x,i) => Object.assign(x, { confirmed:true, record:'fixture', specimen:'sample'+i,
    beforeOhm:100, afterOhm:100.7, uncertaintyOhm:0.01 }));
  assert.deepEqual(run().results.map(x => x.status), ['PASS','PASS','PASS','FAIL','PASS']);
  sheet.tests[3].afterOhm = 100.55;
  assert.equal(run().results[3].status, 'UNKNOWN');
  sheet.tests[3].afterOhm = 100.1;
  assert.ok(run().results.every(x => x.status === 'PASS'));
  assert.equal(run().fullSignoff, 'UNKNOWN');
  sheet.tests[2].specimen = sheet.tests[0].specimen;
  assert.throws(run);
  sheet.tests[2].specimen = 'another';
  sheet.tests[1].afterOhm = 0;
  assert.equal(run().results[1].status,'FAIL');
  sheet.tests[2].uncertaintyOhm = 0;
  assert.throws(run);
  graph.parts[0].nodes[0] = 'B';
  assert.throws(() => compareDrift(template, JSON.stringify({ ...template, board: 'wrong' })));
  assert.notEqual((await driftTemplate(graph, proof)).board, template.board);
});

test('missing endurance evidence is UNKNOWN even with a probe or an exception', async () => {
  const { rows, stress } = await fixture();
  for (const fail of ['timeout', 'worker crashed', '解析值与仿真不符 1 / 2']) {
    const [r] = await assessSignoff(rows, stress, async () => { throw Error(fail); });
    assert.equal(r.status, 'UNKNOWN');
    assert.equal(r.fullSignoff, 'UNKNOWN');
  }
  const [r] = await assessSignoff(rows, stress, async j => {
    const plot = await solve(j);
    plot.x.pop();
    for (const trace of plot.traces) trace.y.pop();
    return plot;
  });
  assert.equal(r.status, 'UNKNOWN');
  assert.equal(r.cycles, 0);
});
