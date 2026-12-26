// SPDX-License-Identifier: AGPL-3.0-only
import { advancedModes } from './advancedModes.ts';
import { boundEvidence,type Evidence } from './modelProof.ts';
import { antennaRoutes,terminalBench } from './terminalBench.ts';
import { micBench } from './micBench.ts';
import { switchBench } from './switchBench.ts';
import { probeBench } from './probeBench.ts';
import { cellBench } from './cellBench.ts';
import { pixelBench } from './pixelBench.ts';
import { differentialPorts } from './differentialPorts.ts';
import { contactLoopBench } from './contactBench.ts';
import { deviceJob, modelKey, type LocalLibrary } from './boardModels.ts';
import { deck, type Analysis, type Plot } from './spice.ts';
import type { UniversalGraph, GraphPart, GraphModule } from './universalGraph.ts';
import { semiconductorBench } from './semiconductorBench.ts';
import { powerBench } from './powerBench.ts';
import { interfaceBench } from './interfaceBench.ts';
import { portBench, rejectPort } from './portBench.ts';
import { contactBench, appendPeripheralJobs } from './contactNetwork.ts';
import { functionalBench } from './functionalBench.ts';
import { measuredBench } from './measuredBench.ts';
import { supplyFunctional } from './supplyFunctional.ts';
import { i2cBench } from './i2cBench.ts';
import { linkBench } from './linkBench.ts';
import { amplifierBench } from './amplifierBench.ts';
import { crystalBench } from './crystalBench.ts';
import { accessBench } from './accessBench.ts';
import { bridgeBench } from './bridgeBench.ts';
import { discreteBench } from './discreteBench.ts';
import { busFunctional } from './busFunctional.ts';
import { poweredSPI } from './poweredSPI.ts';
import { modesBench } from './modesBench.ts';
import { displayBench } from './displayBench.ts';
import { oringBench } from './oringBench.ts';
import { thermalBench } from './thermalBench.ts';
import { nandBench } from './nandBench.ts';
import {groundBench} from './groundContact.ts';
import {openPorts} from './openPorts.ts';
import {localWire} from './localWire.ts';
import { portLoads } from './portLoads.ts';
import { extraBench } from './extraDevices.ts';
import { boardPowerBench } from './boardPower.ts';
import { passiveNetwork } from './passiveNetwork.ts';
import { senseBench } from './senseBench.ts';

type Options = {
  sweepA?: number;
  currentA?: number;
  voltage?: number;
  faultNet?:string;
  domainOhms?: number;
  loadOhms?: number;
  library?: LocalLibrary;
};
export type PartModel = {
  ref: string;
  kind: string;
  source: string;
  status: 'UNKNOWN' | 'RISK';
  reason: string;
  scope: 'bench' | 'nominal' | 'linear' | 'vendor-candidate' | 'port-candidate' | 'none';
  hash?: string;
  tested?: string;
};
import type { SimulationJob } from '../../../src/application/simulationTypes.ts';
export type { SimulationJob } from '../../../src/application/simulationTypes.ts';
export type SimulationPlan = {
  models: PartModel[];
  jobs: SimulationJob[];
  skipped: import('../../../src/application/simulationTypes.ts').SkippedJob[];
};
const positive = (x?: number): x is number => x !== undefined && Number.isFinite(x) && x > 0;
function match(p: GraphPart, library?: LocalLibrary): PartModel {
  const ref = p.id,
    kind = p.kind;
  const unknown = (reason: string): PartModel => ({
    ref,
    kind,
    source: 'UNKNOWN',
    status: 'UNKNOWN',
    reason,
    scope: 'none',
  });
  if (!p.fitted) return unknown(p.issues.includes('无引脚') ? '缺少电气引脚，装配状态需独立核对' : '未装配或引脚冲突');
  const pins = p.pins ?? [];
  if (
    pins.length < 2 ||
    pins.some((q) => !q.number?.trim()) ||
    new Set(pins.map((q) => q.number)).size !== pins.length
  )
    return unknown('物理脚号缺失或冲突，请核对多单元合并与引脚映射');
  const job = deviceJob(p),
    cached = library?.[modelKey(job)];
  if (['R', 'L', 'C'].includes(kind)) {
    if (p.nodes.length !== 2 || p.nodes.some((n) => !n) || p.nodes[0] === p.nodes[1])
      return unknown('两端开路或同网');
    if (!positive(p.si)) return unknown('缺少正值参数，零欧边界不自动短接');
    const tested = cached?.tested === 'RLC' && job.basic?.kind === kind ? cached.note : undefined;
    return {
      ref,
      kind,
      source: '原图标称值 · ' + (p.value ?? p.si),
      status: 'RISK',
      reason: '理想元件，未计容差、寄生和温度',
      scope: 'nominal',
      tested,
    };
  }
  // Cache keys include package, physical numbers and names. Never inject
  // arbitrary cached library bodies based on a limited bench result.
  if (
    job.partNumber &&
    job.footprint &&
    cached?.tested === 'SPICE' &&
    cached.definition &&
    cached.archive &&
    /^[a-f0-9]{64}$/i.test(cached.archiveHash ?? '')
  ) {
    return {
      ref,
      kind,
      source: cached.archive,
      hash: cached.archiveHash,
      status: 'RISK',
      reason: cached.note + ' · 仅候选，请核对工况后在原图应用',
      scope: 'vendor-candidate',
    };
  }
  if (
    job.partNumber &&
    job.footprint &&
    cached?.tested === 'AI' &&
    cached.binding &&
    cached.pdf &&
    /^[a-f0-9]{64}$/i.test(cached.pdfHash ?? '') &&
    cached.binding.pins.length === 2 &&
    new Set(cached.binding.pins).size === 2 &&
    cached.binding.pins.every((n) => pins.some((q) => q.number === n && q.net?.trim()))
  ) {
    return {
      ref,
      kind,
      source: cached.pdf,
      hash: cached.pdfHash,
      status: 'RISK',
      reason: cached.note + ' · 仅端口候选，需手动应用',
      scope: 'port-candidate',
    };
  }
  return unknown('无适用模型，请查询整板模型库或手动映射');
}

function compile(m: GraphModule, parts: GraphPart[], options: Options): SimulationJob[] {
  const ground = m.ground,
    input = m.inputs[0],
    output = m.outputs[0];
  if (!ground || !input || !output) throw Error('缺少参考地、输入或输出');
  if (input === ground || output === ground) throw Error('端口与参考地短路');
  const v = options.voltage ?? 1,
    load = options.loadOhms;
  if (!positive(v) || (load !== undefined && !positive(load))) throw Error('激励及负载必须为有限正数');
  if (!parts.length || parts.length > 300) throw Error('局部求解支持 1–300 个元件');
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  nodes[ground] = '0';
  let serial = 0;
  const node = (id: string) => (nodes[id] ??= 'n' + ++serial);
  const linear = m.parameters.openLoopAssumption;
  const lines = parts.map((p, i) => {
    if (i === 0 && linear) {
      const port = (re: RegExp) => {
        const candidates = p.endpoints.filter((e) => re.test(e.role) && e.node);
        if (candidates.length !== 1) throw Error('运放输入引脚有歧义');
        return node(candidates[0].node);
      };
      devices[p.id] = 'e1';
      return [
        'E1',
        node(output),
        '0',
        port(/^(IN\+|VIN\+|\+|INP|\+IN)$/),
        port(/^(IN-|VIN-|-|INN|-IN)$/),
        linear,
      ].join(' ');
    }
    const id = (devices[p.id] = p.kind.toLowerCase() + (i + 1));
    return [id, ...p.nodes.map(node), p.si].join(' ');
  });
  if (!parts.some((p) => p.nodes.includes(ground)) || !nodes[input] || !nodes[output])
    throw Error('端口未接入本分区');
  // Capacitors are open at DC. Never add leakage to force convergence.
  const anchored = new Set([ground, input]);
  if (linear) anchored.add(output);
  if (load !== undefined) {
    anchored.add(output);
    lines.push('Rload ' + nodes[output] + ' 0 ' + load);
  }
  function propagate(reach: Set<string>, edges: GraphPart[]) {
    for (let count = -1; count !== reach.size;) {
      count = reach.size;
      for (const p of edges) if (p.nodes.some((n) => reach.has(n))) p.nodes.forEach((n) => reach.add(n));
    }
    return reach;
  }
  propagate(
    anchored,
    parts.filter((p) => p.kind === 'R' || p.kind === 'L'),
  );
  if (Object.keys(nodes).some((n) => !anchored.has(n))) throw Error('存在直流浮空节点');
  if (
    propagate(
      new Set([input]),
      parts.filter((p) => p.kind === 'L'),
    ).has(ground)
  )
    throw Error('理想源与电感直流短路冲突');
  const source = 'Vdrive ' + nodes[input] + ' 0 ';
  const jobs: SimulationJob[] = [];
  function add(mode: Analysis, drive: string, params: string, detail: string) {
    jobs.push({
      moduleId: m.id,
      mode,
      nodes,
      devices,
      refs: m.refs,
      probe: input === output ? 'i(vdrive)' : 'v(' + nodes[output] + ')',
      assumption: [
        '隔离局部理想测试，未计区外器件',
        (options.voltage === undefined ? '假设 ' : '用户输入 ') + v + ' V',
        load === undefined ? '无附加负载' : '用户负载 ' + load + ' Ω',
        detail,
      ].join(' · '),
      netlist: deck([source + drive, ...lines].join('\n'), mode, params),
    });
  }
  const sum = (kind: string, filter = (_p: GraphPart) => true) =>
    parts.reduce((a, p) => a + (p.kind === kind && filter(p) ? p.si! : 0), 0);
  const c = sum('C', (p) => p.nodes.includes(output)),
    l = sum('L'),
    r = sum('R');
  if (linear) {
    add(
      'ac',
      'DC 0 AC ' + v,
      '10 1 1e6',
      '假设运放开环增益 ' + linear + ' 的线性受控源，1 Hz–1 MHz；仅测闭环增益，不含带宽、限幅及供电电流',
    );
  } else if (!sum('C') && !l) {
    add('op', String(v), '', '直流工作点');
    add('dc', '0', 'Vdrive 0 ' + v + ' ' + v / 100, '线性输入扫描');
  } else {
    const tau = l && c ? Math.sqrt(l * c) : c && r ? r * c : 0;
    const f = tau ? 1 / (2 * Math.PI * tau) : undefined;
    // Bracket the characteristic scale without forcing a sample directly
    // on an ideal undamped pole. No artificial damping is introduced.
    add(
      'ac',
      'DC 0 AC ' + v,
      f ? '40 ' + f / 99 + ' ' + f * 100 : '40 1 1e6',
      f ? '按标称时间尺度扫描频率' : '假设 1 Hz–1 MHz 测量输入电流',
    );
    if (tau && r && !l) {
      const edge = tau / 1000;
      add(
        'tran',
        ['PULSE(0', v, 0, edge, edge, 6 * tau, 12 * tau].join(' ') + ')',
        tau / 100 + ' ' + 12 * tau,
        '假设脉冲，按标称 RC 定时',
      );
    }
  }
  return jobs;
}

export function planSimulation(graph: UniversalGraph, options: Options = {}): SimulationPlan {
  const models = graph.parts.map((p) => match(p, options.library));
  const parts = new Map(graph.parts.map((p, i) => [p.id, { p, model: models[i] }]));
  const nets = new Map(graph.nets.map((n) => [n.id, n]));
  const plan: SimulationPlan = { models, jobs: [], skipped: [] };
  const blocked = new Set<string>();
  for (const p of graph.parts) {
    for (const reason of p.pinReviews ?? []) plan.skipped.push({ moduleId: p.id, reason });
    for (const reason of p.inputConflicts ?? []) {
      blocked.add(p.id);
      plan.skipped.push({ moduleId: p.id, kind: 'rejected', code: 'UNTRUSTED_INPUT', reason });
    }
  }
  for (const m of graph.modules) {
    if (m.refs.some(ref => blocked.has(ref))) continue;
    try {
      if ([options.voltage, options.domainOhms, options.loadOhms, options.currentA].some((x) => x !== undefined && !positive(x)))
        throw Error('输入参数必须为有限正数');
      if (!m.simulatable) {
        for (const build of [
          poweredSPI,
          differentialPorts,
          pixelBench,
          cellBench,
          probeBench,
          displayBench,
          oringBench,
          switchBench,
          micBench,
          terminalBench,
          thermalBench,
          nandBench,
          groundBench,
          openPorts,
          localWire,
          portLoads,
          extraBench,
          boardPowerBench,
          supplyFunctional,
          i2cBench,
          amplifierBench,
          crystalBench,
          accessBench,
          bridgeBench,
          discreteBench,
          busFunctional,
          contactLoopBench,
          contactBench,
          passiveNetwork,
          semiconductorBench,
          advancedModes,
          powerBench,
          interfaceBench,
          functionalBench,
          measuredBench,
          linkBench,
          modesBench,
          portBench,
        ]) {
          let extra: SimulationJob[];
          try {
            extra = build(graph, m, options);
          } catch (error) {
            if (
              options.sweepA !== undefined ||
              options.voltage !== undefined ||
              options.loadOhms !== undefined ||
              build !== powerBench ||
              !['LDO', 'Boost', 'Buck', 'Load switch'].includes(m.type) ||
              !(error instanceof Error) ||
              !/跨参考域|工作范围|压差不兼容|输出电容缺失|使能接地/.test(error.message)
            )
              throw error;
            extra = portBench(graph, m, options);
            if (!extra.length) throw error;
            for (const j of extra) j.assumption = error.message + ' · ' + j.assumption;
          }
          if (!extra.length) continue;
          // A peripheral measurement can succeed without exercising the primary device.
          if (build !== modesBench && build !== portBench && extra.every(j => j.diagnostic)) {
            const modes = modesBench(graph, m, options).filter(j => !j.diagnostic);
            extra = [...modes, ...extra];
          }
          if (
            extra.some(
              (j) =>
                !j.refs.length ||
                new Set(j.refs).size !== j.refs.length ||
                j.refs.some((id) => !parts.get(id)?.p.fitted),
            )
          )
            throw Error('工况引用缺失、未装配或重复的元件');
          for (const j of extra)
            for (const ref of j.refs) {
              const model = parts.get(ref)!.model;
              if (model.scope === 'none')
                Object.assign(model, {
                  scope: 'bench',
                  source: j.diagnostic
                    ? '局部诊断假设'
                    : build === powerBench
                      ? '开环平均等效'
                      : '局部行为等效',
                  reason: '工况假设见网表说明，未验证完整器件功能',
                  status: 'RISK',
                });
            }
          plan.jobs.push(...extra);
          break;
        }
        if (plan.jobs.at(-1)?.moduleId === m.id) continue;
        const sense = senseBench(graph, m, options.currentA);
        if (sense.length) {
          if (m.type === 'Boundary')
            Object.assign(parts.get(m.refs[0])!.model, {
              scope: 'bench',
              source: m.parameters.maxDcr ? '厂家 DCR 上限' : '原图 DCR',
              reason: '仅直流电阻',
              status: 'RISK',
            });
          for (const job of sense)
            job.assumption = (options.currentA === undefined ? '假设' : '用户设置') + ' · ' + job.assumption;
          plan.jobs.push(...sense);
          continue;
        }
      }
      if (!m.simulatable && ['VIN-OUT', 'Polarized port'].includes(m.type))
        throw rejectPort('PORT_MODEL', [parts.get(m.refs[0])?.p.partNumber || '料号未知', '未匹配可核验的端口模型、脚序及负载', ...m.missing].join(' · '));
      if (!m.simulatable) throw Error(m.missing.join(' · ') || '缺少适用的已核验功能模型或边界条件');
      if (!m.ground || !nets.get(m.ground)?.ground) throw Error('参考地缺失');
      if (new Set(m.refs).size !== m.refs.length) throw Error('分区元件重复');
      const selected = m.refs.map((ref, i) => {
        const entry = parts.get(ref);
        if (i === 0 && m.parameters.openLoopAssumption && entry?.p.fitted && entry.p.kind === m.type) {
          return entry.p;
        }
        if (!entry || entry.model.scope !== 'nominal')
          throw Error(ref + ' · ' + (entry?.model.reason ?? '元件缺失'));
        if (entry.p.nodes.some((n) => !nets.has(n) || (n !== m.ground && nets.get(n)?.ground)))
          throw Error(ref + ' · 网络缺失或参考地冲突');
        return entry.p;
      });
      plan.jobs.push(...compile(m, selected, options));
      if (m.parameters.openLoopAssumption)
        Object.assign(parts.get(m.refs[0])!.model, {
          source: '受控电压源 · 假设',
          scope: 'linear',
          status: 'RISK',
          reason: '仅闭环小信号增益，无带宽或饱和限制',
        });
    } catch (err) {
      const code = err instanceof Error && 'kind' in err && err.kind === 'rejected' &&
        'code' in err && typeof err.code === 'string' ? err.code : undefined;
      plan.skipped.push({
        moduleId: m.id, reason: err instanceof Error ? err.message : String(err),
        ...(code ? { kind: 'rejected', code } : {}),
      });
    }
  }
  appendPeripheralJobs(graph, plan, options);
  plan.jobs.push(...antennaRoutes(graph,new Set(plan.jobs.map(j=>j.moduleId))));
  // Peripheral builders can add jobs outside the main module loop.
  plan.jobs = plan.jobs.filter(job => !job.refs.some(ref => blocked.has(ref)));
  for (const job of plan.jobs) {
    for (const ref of job.refs) {
      const p = parts.get(ref)?.p;
      if (p?.libraryValue && p.si !== undefined)
        job.assumption += ' · ' + ref + ' 原理图 ' + p.value + '（库默认 ' + p.libraryValue + '，请核对装配）';
    }
  }
  return plan;
}

export function coverage(
  graph: UniversalGraph,
  plan: SimulationPlan,
  successfulJobs: SimulationJob[],
  attempted: number,
  evidence: readonly Evidence[] = [],
) {
  const total = graph.parts.length;
  const pins = graph.parts.flatMap((p) => p.endpoints).filter((e) => e.role !== 'NC');

  const ran = new Set(successfulJobs.filter(j=>plan.jobs.includes(j)).flatMap(j=>j.refs));
  const accepted = new Map(boundEvidence(graph,plan,successfulJobs,evidence).filter(r=>ran.has(r.ref)&&r.status==='PASS'&&r.checks>0&&r.cases.length>0&&graph.parts.some(p=>p.id===r.ref&&p.fitted&&!p.issues.length&&p.partNumber===r.part)).map(r=>[r.ref,r]));
  const count = (n: number, d = total) => ({ n, d });
  return {
    '原理图解析（缺原始总量）': count(0, 0),
    元件分类: count(graph.parts.filter((p) => p.kind !== 'Unknown').length),
    '非 NC 引脚有网（非还原准确率）': count(pins.filter((p) => p.node).length, pins.length),
    '拓扑识别（需人工真值）': count(0, 0),
    分区涉及元件: count(total - graph.unclassified.length),
    官方模型候选: count(plan.models.filter((m) => m.scope === 'vendor-candidate').length),
    标称或端口等效匹配: count(
      plan.models.filter(
        (m) =>
          m.scope === 'nominal' ||
          m.scope === 'bench' ||
          m.scope === 'linear' ||
          m.scope === 'port-candidate',
      ).length,
    ),
    '限定范围模型核验': count(accepted.size,evidence.length),
    实际求解涉及元件: count(new Set(successfulJobs.flatMap((j) => j.refs)).size),
    局部诊断工况: count(successfulJobs.filter((j) => j.diagnostic).length, successfulJobs.length),
    工况收敛: count(successfulJobs.length, attempted),
    完整功能模型: count([...accepted.values()].filter(r=>r.shared&&r.hash).length),
    '限定范围功能通过': count(accepted.size),
    '额定直流域实接（不含温漂外推）': count([...accepted.values()].filter(r=>r.shared&&r.dcDomain&&!r.dcDomain.tcrExtrapolated).length),
    '额定直流域实接（含高温外推的型号）': count([...accepted.values()].filter(r=>r.shared&&r.dcDomain?.tcrExtrapolated).length),
    '其中直流电阻功能': count([...accepted.values()].filter(r=>r.hash).length),
    '其中数字门功能': count([...accepted.values()].filter(r=>!r.hash).length),
    无标称校验证据: count(total - new Set([...accepted.keys(), ...plan.models.filter(m=>m.tested).map(m=>m.ref)]).size),
  };
}

// SPICE suffixes are case insensitive (M means milli). TSTOP is absolute even with TSTART.
const seconds: Record<string, number> = { '': 1, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, k: 1e3, meg: 1e6 };
function completeTransient(job: SimulationJob, plot: Plot, samples: number[]) {
  const token = job.netlist.match(/^[ \t]*\.tran[ \t]+\S+[ \t]+(\S+)/im)?.[1];
  const match = token?.toLowerCase().match(/^(\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[munpfk])?s?$/);
  if (!match) return false;
  const stop = Number(match[1]) * seconds[match[2] ?? ''];
  const x = plot.x;
  return Number.isFinite(stop) && stop > 0 && Array.isArray(x) && x.length >= 2 &&
    Array.isArray(samples) && samples.length === x.length && samples.every(Number.isFinite) &&
    x.every((t, i) => Number.isFinite(t) && (i === 0 || t > x[i - 1])) &&
    Math.abs(x[x.length - 1] - stop) <= stop * 1e-8;
}

// Reuse the existing WASM worker. Each job gets a fresh module and kill switch.
export function solveJob(job: SimulationJob, signal?: AbortSignal): Promise<Plot> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL('./spice.worker.ts', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => fail('ngspice 超时'), 30000);
    function clear() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate();
    }
    function fail(reason: string) {
      clear();
      reject(Error(job.moduleId + ' · ' + reason));
    }
    function abort() {
      clear();
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
    worker.onerror = (e) => fail(e.message);
    worker.onmessageerror = () => fail('无法读取波形');
    worker.onmessage = ({ data }) => {
      const plot: Plot = data.plot;
      const probe = plot?.traces?.find((t) => t.name === job.probe);
      if (data.error || !probe) return fail(data.error ?? '测点缺失');
      if (job.mode === 'tran' && !completeTransient(job, plot, probe.y))
        return fail('瞬态波形不完整或终点无法核实 · ' + job.assumption);
      clear();
      resolve(plot);
    };
    worker.postMessage(job.netlist);
  });
}







