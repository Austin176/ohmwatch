// SPDX-License-Identifier: AGPL-3.0-only
import { parentPort, workerData } from 'node:worker_threads';
import type { ProjectSnapshot } from '../../src/collector/lcedaCollector.ts';
import type { PreflightMessage } from '../../src/application/simulationPreflight.ts';
import { buildUniversalGraph } from '../src/lib/universalGraph.ts';
import { coverage, planSimulation, type SimulationJob } from '../src/lib/universalSimulation.ts';
import { analysisNumbers, type Plot } from '../src/lib/spice.ts';
import { simulate, verifyDc } from '../src/lib/spiceEngine.ts';

export function probeResult(job: Pick<SimulationJob, 'probe' | 'mode' | 'netlist'>, plot: Plot) {
  const trace = plot.traces.find(t => t.name === job.probe);
  if (!trace) throw Error('测点缺失 · ' + job.probe);
  const { x } = plot;
  const { y, unit } = trace;
  if (!y.length || !y.every(Number.isFinite)) throw Error('测点采样缺失或非有限值');
  if (job.mode === 'op') {
    if (x.length || y.length !== 1) throw Error('工作点采样数量异常');
    verifyDc(job.netlist, plot);
    return { samples: 1, value: y[0], unit };
  }
  const scan = /^\.dc[ \t]+\S+[ \t]+(.+)$/im.exec(job.netlist);
  if (job.mode !== 'dc' || !scan) throw Error('无法核实直流扫描范围');
  const [start, stop, step] = analysisNumbers(scan[1].trim().split(/\s+/));
  const n = Math.round((stop - start) / step) + 1;
  const tolerance = Math.max(Math.abs(start), Math.abs(stop), Math.abs(step)) * 1e-8;
  if (![start, stop, step].every(Number.isFinite) || n < 2 || x.length !== n || y.length !== n ||
      x.some((v, i) => !Number.isFinite(v) || Math.abs(v - (start + i * step)) > tolerance) ||
      Math.abs(x[n - 1] - stop) > tolerance) throw Error('直流扫描采样或终点不完整');
  verifyDc(job.netlist, plot);
  return { samples: n, value: y[n - 1], unit, end: x[n - 1] };
}

async function run(snapshot: Pick<ProjectSnapshot, 'components' | 'pcbPads' | 'schDocumentState' | 'uncertainPinKeys' | 'uncertainDesignators'>) {
  const { components, pcbPads } = snapshot;
  const send = (message: PreflightMessage) => parentPort!.postMessage(message);
  const graph = buildUniversalGraph(components, pcbPads, snapshot);
  const plan = planSimulation(graph);
  const metrics = coverage(graph, plan, [], 0);
  const items = graph.emptyPads ?? [];
  const counts = { SCHEMATIC_NC: 0, PCB_EMPTY: 0, MAPPING_MISSING_OR_AMBIGUOUS: 0 };
  for (const item of items) counts[item.reason]++;
  send({ plan: {
    coverage: {
      classified: metrics.元件分类, connectedPins: metrics['非 NC 引脚有网（非还原准确率）'],
      solvedParts: metrics.实际求解涉及元件, converged: metrics.工况收敛,
    },
    jobs: plan.jobs.map(({ moduleId, refs, mode, probe, assumption, diagnostic }) => ({
      moduleId, refs, mode, probe, assumption, diagnostic,
      ...(mode === 'op' || mode === 'dc' ? { state: 'unattempted' } :
        { state: 'outOfScope', reason: '仅支持 op/dc' }),
    })),
    skipped: plan.skipped.filter(s => s.kind !== 'rejected'),
    rejected: plan.skipped.filter(s => s.kind === 'rejected'),
    regulatorTraces: graph.modules.flatMap(m => m.regulatorTrace ?
      [{ moduleId: m.id, refs: m.refs, steps: m.regulatorTrace }] : []),
    emptyPads: { available: !!pcbPads?.length, counts, items },
  } });
  for (const [index, job] of plan.jobs.entries()) {
    if (job.mode !== 'op' && job.mode !== 'dc') continue;
    send({ start: index });
    try {
      send({ index, result: probeResult(job, await simulate(job.netlist)) });
    } catch (err) {
      send({ index, error: err instanceof Error ? err.message : String(err) });
    }
  }
  send({ done: true });
}

if (parentPort) await run(workerData);
