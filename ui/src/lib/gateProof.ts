// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphPart } from './universalGraph.ts';
import { functionalBench, verifyTruthTable } from './functionalBench.ts';
import type { Evidence, WaveRun, TestSolver } from './modelProof.ts';
import { vector, close } from './proofWave.ts';
export async function qualifyGate(
  g: UniversalGraph,
  p: GraphPart,
  group: WaveRun[],
  solve: TestSolver,
): Promise<Evidence | undefined> {
  const module = g.modules.find((m) => m.type === 'Logic gate' && m.refs[0] === p.id);
  if (!module) return;
  const part = p.partNumber!,
    and = part === 'SN74LVC1G08DBVR';
  const source = 'https://www.ti.com/lit/ds/symlink/sn74lvc1g' + (and ? '08' : '126') + '.pdf#page=6';
  const row: Evidence = {
    part,
    ref: p.id,
    scope: '3.0–3.6V 单门数字功能 · 25°C，15pF，静态全组合和动态翻转，未验证工艺极限',
    source,
    status: 'UNKNOWN',
    reason: '缺全部静态工况或实接外围',
    checks: 0,
    cases: [],
  };
  const canonical = functionalBench(g, module, {});
  const matched = group.filter((r) => r.job.moduleId === module.id);
  if (
    canonical.length !== 8 ||
    matched.length !== 8 ||
    module.inputs.length !== 2 ||
    !canonical.every((j) =>
      matched.some(
        (r) =>
          r.job.netlist === j.netlist && r.job.scenario === j.scenario && r.job.probe === j.probe && r.plot,
      ),
    )
  )
    return row;
  const truth = verifyTruthTable(
    g,
    module,
    matched.map((r) => r.job),
    matched,
  );
  if (truth.status !== 'PASS')
    return { ...row, status: truth.status === 'FAIL' ? 'FAIL' : 'UNKNOWN', reason: '静态真值表不完整或错误' };
  const pins = Array.from({ length: 5 }, (_, i) => p.endpoints.find((e) => e.number === String(i + 1))!.node);
  const [a, b, ground, out, rail] = pins;
  if (
    new Set(pins).size !== 5 ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    !g.nets.some((n) => n.id === rail && !n.ground)
  )
    return row;
  const pulls = g.parts.filter(
    (q) =>
      q.fitted &&
      q.kind === 'R' &&
      q.nodes.length === 2 &&
      q.nodes.some((n) => [a, b, out].includes(n)) &&
      q.nodes.some((n) => [rail, ground].includes(n)),
  );
  if (!pulls.length || pulls.some((q) => q.issues.length || !q.si || !Number.isFinite(q.si) || q.si < 1000))
    return row;
  const nodes: Record<string, string> = {
    [a]: 'in0',
    [b]: 'in1',
    [ground]: '0',
    [out]: 'out0',
    [rail]: 'rail',
  };
  const staticDeck = canonical[0].netlist;
  const model = staticDeck.slice(staticDeck.indexOf('Xgate '), staticDeck.indexOf('.options'));
  row.checks = truth.passed;
  try {
    for (const entry of matched) {
      const raw = entry.plot!;
      close(vector(raw, 'v(rail)')[0], 3.3);
      for (const n of ['in0', 'in1']) {
        const u = vector(raw, 'v(' + n + ')')[0];
        close(u, u > 1.65 ? 3.3 : 0);
      }
    }
    for (const v of [3, 3.3, 3.6]) {
      for (const up of [false, true]) {
        const lines = [
          'TI gate qualification',
          'Vdd rail 0 ' + v,
          'V0 in0 0 PULSE(0 ' + v + ' 80n 1n 1n 159n 320n)',
          'V1 in1 0 PULSE(0 ' + v + ' 40n 1n 1n 79n 160n)',
          'Ctest out0 0 15p',
          'Rbias out0 ' + (up ? 'rail' : '0') + ' 1000',
          ...pulls.map((q, k) => 'Rboard' + k + ' ' + q.nodes.map((n) => nodes[n]).join(' ') + ' ' + q.si),
          model.replace('Vt=1.65 ', 'Vt=' + v / 2 + ' '),
          '.temp 25',
          '.options filetype=ascii',
          '.tran 0.05n 321n',
          '.end',
          '',
        ];
        const plot = await solve({
          ...canonical[0],
          moduleId: 'qualification',
          mode: 'tran',
          scenario: part + ' ' + v + 'V ' + (up ? '上拉' : '下拉'),
          nodes,
          refs: [p.id, ...pulls.map((q) => q.id)],
          devices: { [p.id]: 'Xgate', ...Object.fromEntries(pulls.map((q, k) => [q.id, 'Rboard' + k])) },
          netlist: lines.join('\n'),
          assumption:
            source + ' · 4pF输入典型值，内部560Ω拟合延迟，15pF测试负载及原图直连上下拉，仅作数字功能核对',
        });
        const x = plot.x.map((t) => t * 1e9);
        if (!x.length || !x.every((n, k) => !k || n > x[k - 1])) throw Error('时间轴无效');
        const [power, first, second, y] = ['rail', 'in0', 'in1', 'out0'].map((n) =>
          vector(plot, 'v(' + n + ')'),
        );
        const outputPulls = pulls.filter((q) => q.nodes.includes(out));
        const gu = outputPulls
          .filter((q) => q.nodes.includes(rail))
          .reduce((s, q) => s + 1 / q.si!, up ? 0.001 : 0);
        const gd = outputPulls
          .filter((q) => q.nodes.includes(ground))
          .reduce((s, q) => s + 1 / q.si!, up ? 0 : 0.001);
        for (let k = 0; k < 8; k++) {
          const i = x.findIndex((t) => t >= k * 40 + 37);
          if (i < 0) throw Error('缺状态');
          close(power[i], v);
          close(first[i], k >= 2 && k < 6 ? v : 0);
          close(second[i], [1, 2, 5, 6].includes(k) ? v : 0);
          const driven = and || (k >= 2 && k < 6);
          const high = k === 2 || k === 5;
          if (
            driven ? (high ? y[i] < v - 0.4 : y[i] > 0.4) : Math.abs(y[i] - (v * gu) / (gu + gd)) > 0.13 * v
          )
            throw Error('动态真值/高阻偏差 ' + k + ' ' + y[i]);
          row.checks++;
        }
        for (const edge of [120, 200]) {
          const rising = edge === 200;
          const cross = (signal: number[]) =>
            x.find(
              (t, i) => t >= edge && t <= edge + 8 && (rising ? signal[i] >= v / 2 : signal[i] <= v / 2),
            );
          const delay = (cross(y) ?? NaN) - (cross(second) ?? NaN);
          if (!(delay >= (and ? 0.8 : 0.6) && delay <= (and ? 3.6 : 3.7)))
            throw Error('传播延迟超窗 ' + delay);
          row.checks++;
        }
        row.cases.push(v + 'V ' + (up ? '上拉' : '下拉'));
      }
    }
    return {
      ...row,
      status: 'PASS',
      reason: '全输入状态、双向负载和数据传播延迟通过，外围 ' + pulls.map((q) => q.id).join('/'),
    };
  } catch (e) {
    return { ...row, status: 'FAIL', reason: String(e) };
  }
}
