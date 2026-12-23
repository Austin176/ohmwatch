// SPDX-License-Identifier: AGPL-3.0-only
import { powerBench, type PowerStamp } from './powerBench.ts';
import { deck, type Plot } from './spice.ts';
import type { UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';

const kind = 'Board power network';
const converters = new Set(['Buck', 'Boost', 'LDO', 'Load switch']);
type Options = { faultNet?: string; domainOhms?: number; voltage?: number; loadOhms?: number };
type StageSet = { stamps: PowerStamp[]; refs: Set<string> };

// Follow real two-terminal bead links. Keep all DCR paths inside the reached domains, including loops.
// Group supply balls by electrical net: a BGA rail is one load, not one per pin.
function distribution(g: UniversalGraph, outputs: string[], ground: string) {
  const domains = new Set(outputs);
  const links = new Map<string, number>();
  const candidates = g.modules.filter(
    (m) =>
      m.type === 'Boundary' &&
      m.refs.length === 1 &&
      m.parameters.dcrOhm > 0 &&
      Number.isFinite(m.parameters.dcrOhm),
  );
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  const edges = new Map<string, GraphModule[]>();
  for (const m of candidates) {
    const p = parts.get(m.refs[0]);
    if (!p?.fitted || p.issues.length || p.nodes.length !== 2 || p.nodes[0] === p.nodes[1]) continue;
    for (const n of p.nodes) {
      if (!edges.has(n)) edges.set(n, []);
      edges.get(n)!.push(m);
    }
  }
  // Set iteration also visits newly reached nets. Never cross into unknown sources or returns.
  for (const net of domains) {
    for (const m of edges.get(net) ?? []) {
      const ref = m.refs[0];
      const [a, b] = parts.get(ref)!.nodes;
      const dst = a === net ? b : a;
      const target = nets.get(dst);
      if (!dst || !target || target.ground || (!domains.has(dst) && target.sources.length)) continue;
      domains.add(dst);
      links.set(ref, m.parameters.dcrOhm);
    }
  }
  const loads = new Map<string, string[]>();
  for (const p of g.parts) {
    if (
      !p.fitted ||
      p.issues.length ||
      !p.partNumber ||
      !p.footprint ||
      !/(?:BGA|QFP|QFN|SOIC|SOP|DFN|WLCSP|TSSOP|DIP)[-_( ]?\d/i.test(p.footprint) ||
      p.endpoints.length < 5 ||
      ['Connector', 'Button', 'TVS', 'Boundary', 'Test point'].includes(p.kind) ||
      g.modules.some((m) => converters.has(m.type) && m.refs[0] === p.id)
    )
      continue;
    const returns = p.endpoints.filter((e) => /^(?:A?VSS|GND|PGND|AGND|DGND)/i.test(e.name ?? ''));
    const supplies = p.endpoints.filter((e) => /^(?:A?VDD|VAA|VCC)(?:[0-9_]|IO|Q|CA|$)/i.test(e.name ?? ''));
    if (
      !returns.length ||
      returns.some((e) => e.node !== ground) ||
      !supplies.length ||
      supplies.some((e) => !domains.has(e.node)) ||
      [...returns, ...supplies].some((e) => !e.number)
    )
      continue;
    loads.set(p.id, [...new Set(supplies.map((e) => e.node))]);
  }
  return { domains, links, loads };
}
function collect(g: UniversalGraph, stages: GraphModule[], voltage?: number): StageSet {
  const refs = new Set<string>(),
    unique = new Map<string, PowerStamp>();
  for (const m of stages) {
    const path: PowerStamp[] = [];
    const op = powerBench(g, m, { voltage, onStamp: (s) => path.push(s) }).find((j) => j.mode === 'op');
    if (!op || !path.length) throw Error('无法提取电源双端口');
    for (const s of path) {
      if (!s.target || !s.portIn || !s.portOut || !stages.includes(s.stage))
        throw Error(s.stage.refs[0] + ' 缺少独立设定值或上游不完整');
      const prev = unique.get(s.stage.refs[0]);
      if (prev && (prev.stage !== s.stage || prev.ratio !== s.ratio)) throw Error('重复通道或电源参数冲突');
      unique.set(s.stage.refs[0], s);
    }
    for (const ref of op.refs) refs.add(ref);
  }
  return { stamps: [...unique.values()], refs };
}

// Build one connected network per physical root. No connection across local returns.
export function appendBoardPower(g: UniversalGraph) {
  const power = g.modules.filter((m) => converters.has(m.type));
  if (power.length < 2) return;
  const groups = new Map<
    string,
    { root: string; ground: string; volts: Set<number>; members: GraphModule[] }
  >();
  for (const m of power) {
    const path: PowerStamp[] = [];
    try {
      powerBench(g, m, { onStamp: (s) => path.push(s) });
    } catch {
      continue;
    }
    if (!path.length || path.some((s) => !s.target) || !m.ground) continue;
    const root = path[0].stage.inputs[0],
      key = JSON.stringify([m.ground, root]);
    if (!groups.has(key)) groups.set(key, { root, ground: m.ground, volts: new Set(), members: [] });
    const group = groups.get(key)!;
    group.volts.add(path[0].vin);
    for (const s of path) if (!group.members.includes(s.stage)) group.members.push(s.stage);
  }
  for (const { root, ground, volts, members } of groups.values()) {
    if (
      members.length < 2 ||
      members.some((m) => power.some((other) => other !== m && other.outputs[0] === m.outputs[0]))
    )
      continue;
    for (const voltage of [...volts].sort((a, b) => a - b)) {
      let set: StageSet;
      try {
        set = collect(g, members, voltage);
      } catch {
        continue;
      }
      const outputs = members.map((m) => m.outputs[0]),
        rails = new Set([root, ground, ...outputs]);
      const distributionMap = distribution(g, outputs, ground);
      for (const n of distributionMap.domains) rails.add(n);
      for (const ref of [...distributionMap.links.keys(), ...distributionMap.loads.keys()]) set.refs.add(ref);
      // Add real direct rail loads only. A capacitor to a floating signal is not a load to ground.
      for (const p of g.parts)
        if (
          p.fitted &&
          ['R', 'C'].includes(p.kind) &&
          p.si &&
          p.si > 0 &&
          p.nodes.length === 2 &&
          p.nodes[0] !== p.nodes[1] &&
          p.nodes.every((n) => rails.has(n))
        )
          set.refs.add(p.id);
      const paths = g.parts.filter(
        (p) =>
          p.fitted &&
          !p.issues.length &&
          p.nodes.length === 2 &&
          p.nodes.includes(root) &&
          p.footprint === '1812' &&
          p.partNumber === 'BSMD1812-400-12V' &&
          /^BHFUSE\b/i.test(p.manufacturer ?? '') &&
          p.nodes.every(Boolean) &&
          new Set(p.endpoints.map((e) => e.number)).size === 2,
      );
      const external = paths.length === 1 ? paths[0].nodes.find((n) => n !== root) : undefined;
      const useFuse =
        external &&
        !rails.has(external) &&
        !g.nets.find((n) => n.id === external)?.ground &&
        g.parts.some(
          (p) => p.fitted && p.kind === 'Connector' && p.nodes.includes(external) && p.nodes.includes(ground),
        );
      if (useFuse) {
        set.refs.add(paths[0].id);
        paths[0].kind = 'PTC fuse';
        rails.add(external!);
      }
      // Include RC terminations, reference dividers and reset delays on physical rails.
      // A node needs a DC feed, a return branch and no other known source.
      const biasNodes: string[] = [];
      const byNet = new Map(g.nets.map((n) => [n.id, n]));
      const branches = new Map<string, typeof g.parts>();
      for (const p of g.parts) {
        if (!p.fitted || p.nodes.length !== 2 || !['R', 'C'].includes(p.kind)) continue;
        const mid = p.nodes.find((n) => n && !rails.has(n));
        if (!mid) continue;
        for (const n of p.nodes.filter((n) => n && !rails.has(n))) {
          if (!branches.has(n)) branches.set(n, []);
          branches.get(n)!.push(p);
        }
      }
      for (const [net, ps] of branches) {
        const info = byNet.get(net);
        if (
          !info ||
          info.ground ||
          info.sources.length ||
          ps.length < 2 ||
          ps.some(
            (p) =>
              p.issues.length || !(p.si! > 0) || !Number.isFinite(p.si) || !p.nodes.some((n) => rails.has(n)),
          )
        )
          continue;
        if (
          !ps.some((p) => p.nodes.includes(ground)) ||
          !ps.some((p) => p.kind === 'R' && !p.nodes.includes(ground))
        )
          continue;
        if (ps.some((p) => set.refs.has(p.id))) continue;
        const feeds = new Set(ps.flatMap((p) => p.nodes.filter((n) => n !== ground && n !== net)));
        if (feeds.size !== 1) continue;
        biasNodes.push(net);
        for (const p of ps) set.refs.add(p.id);
      }
      const refs = [...set.refs];
      g.modules.push({
        id: 'board' + g.modules.length,
        type: kind,
        refs,
        inputs: useFuse ? [external!, root] : [root],
        outputs,
        ground,
        parameters: {
          voltage,
          stages: members.length,
          domains: distributionMap.domains.size,
          consumers: distributionMap.loads.size,
        },
        biasNodes,
        nets: [...rails, ...biasNodes],
        dependencies: members.map((m) => m.id),
        evidence: ['同源同参考电源级，共用源阻、实接外围和负载回流'],
        controls: [...new Set(members.flatMap((m) => m.controls))],
        shared: refs.filter((r) => members.some((m) => m.refs.includes(r))),
        feedback: false,
        simulatable: false,
        confidence: 0.6,
        missing: ['平均变比模型，假设同时使能，无芯片内部时序或实际动态负载'],
      });
      g.unclassified = g.unclassified.filter((id) => !set.refs.has(id));
      break;
    }
  }
}

export function boardPowerBench(g: UniversalGraph, m: GraphModule, options: Options = {}): SimulationJob[] {
  if (m.type !== kind) return [];
  const voltage = options.voltage ?? m.parameters.voltage,
    load = options.loadOhms ?? 1000;
  if (![voltage, load].every((v) => Number.isFinite(v) && v > 0)) throw Error('供电与负载须为正');
  const stages = g.modules.filter((s) => m.dependencies.includes(s.id));
  const { stamps } = collect(g, stages, voltage);
  if (stamps.length !== m.parameters.stages || !m.ground) throw Error('供电路径发生变化');
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  nodes[m.ground] = '0';
  let count = 0;
  const node = (n: string) => (nodes[n] ??= 'n' + ++count);
  const root = node(m.inputs[0]);
  const lines = ['Rfeed source ' + root + ' 0.05'];
  const fuse = g.parts.find((p) => p.kind === 'PTC fuse' && m.refs.includes(p.id));
  if (fuse) {
    if (voltage > 12 || m.inputs.length !== 2) throw Error('PTC 输入边界不适用');
    devices[fuse.id] = 'rptc';
    lines.push('Rptc ' + root + ' ' + node(m.inputs[1]) + ' 0.025');
  }
  const pulses: string[] = [];
  for (const [k, s] of stamps.entries()) {
    const a = node(s.portIn),
      b = node(s.portOut),
      out = node(s.stage.outputs[0]);
    if (s.stage.parameters.maxA && s.target! / load + 0.001 > s.stage.parameters.maxA)
      throw Error('负载超过已知额定');
    devices[s.stage.refs[0]] = 'e' + k;
    lines.push(
      'E' + k + ' x' + k + ' 0 ' + a + ' 0 ' + s.ratio,
      'Vs' + k + ' x' + k + ' ' + b + ' 0',
      'F' + k + ' ' + a + ' 0 Vs' + k + ' ' + s.gain,
      'Rtest' + k + ' ' + out + ' 0 ' + load,
    );
    pulses.push('Itest' + k + ' ' + out + ' 0 PULSE(0 0.001 1.2m 10u 10u 400u 3m)');
  }
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const grid = distribution(g, m.outputs, m.ground);
  const domainOhms = options.domainOhms ?? 1000;
  if (!Number.isFinite(domainOhms) || domainOhms <= 0) throw Error('端口负载必须为正');
  let k = 0;
  for (const [ref, r] of grid.links) {
    const p = parts.get(ref)!;
    devices[ref] = 'rbead' + k++;
    lines.push([devices[ref], ...p.nodes.map(node), r].join(' '));
  }
  for (const [ref, rails] of grid.loads) {
    const id = 'domain' + k++;
    devices[ref] = 'x' + id;
    const pins = rails.map((_, i) => 'p' + i);
    lines.push(
      [devices[ref], ...rails.map(node), '0', id].join(' '),
      ['.subckt', id, ...pins, 'ret'].join(' '),
      ...pins.map((pin, i) => 'Rport' + i + ' ' + pin + ' ret ' + domainOhms),
      '.ends',
    );
  }
  for (const ref of m.refs) {
    if (devices[ref]) continue;
    const p = parts.get(ref);
    if (
      !p?.fitted ||
      !['R', 'C', 'L'].includes(p.kind) ||
      !p.si ||
      p.si <= 0 ||
      !Number.isFinite(p.si) ||
      p.nodes.length !== 2 ||
      !p.nodes.every(Boolean)
    )
      throw Error(ref + ' 外围参数不完整');
    const id = (devices[ref] = p.kind.toLowerCase() + Object.keys(devices).length);
    lines.push([id, ...p.nodes.map(node), p.si].join(' '));
  }
  const fault = options.faultNet && m.biasNodes?.includes(options.faultNet) ? options.faultNet : undefined;
  const dcFault = fault ? ['Rinject ' + node(fault) + ' 0 10'] : [];
  if (fault)
    pulses.push(
      'Vfault ctl 0 PULSE(0 1 1.3m 1u 1u 200u 3m)',
      'Sinject ' + node(fault) + ' 0 ctl 0 loadfault', '.model loadfault SW(Ron=10 Roff=1e12 Vt=0.5 Vh=0.01)',
    );
  const assumption =
    (fault ? '偏置故障 ' + fault + ' 对地 10 Ω，直流持续，瞬态 1.3 ms 接入 200 µs · ' : '') +
    (m.biasNodes?.length ? '实接 RC 偏置及终端 ' + m.biasNodes.length + ' 路，芯片信号端假设高阻 · ' : '') +
    (fuse
      ? 'BSMD1812-400-12V · 按 R1max 25 mΩ，未计热跳闸 · https://datasheet.lcsc.com/lcsc/2203021230_BHFUSE-BSMD1812-350-6V_C910833.pdf · '
      : '') +
    (grid.loads.size
      ? '供电端口等效 · ' +
        [...grid.loads].map(([id, n]) => id + '(' + n.join('/') + ')').join('、') +
        ' 每个独立域假设 ' +
        domainOhms +
        ' Ω，不代表芯片实际功耗 · '
      : '') +
    '同一网表 · 假设输入 ' +
    voltage +
    ' V，源阻 50 mΩ，各输出 ' +
    load +
    ' Ω，假设同步使能 · 固定变比及理想储能，LDO 按等电流回传，未建模闭环、ESR、限流和负载芯片';
  const probe = 'v(' + root + ')';
  const job = {
    moduleId: m.id,
    refs: m.refs,
    devices,
    nodes,
    probe: fault ? 'v(' + node(fault) + ')' : probe,
    assumption,
  };
  const tran = deck(
    ['Vbus source 0 PWL(0 0 1m ' + voltage + ' 2m ' + voltage + ')', ...lines, ...pulses].join('\n'),
    'tran',
    '4u 2m',
  );
  return [
    {
      ...job,
      mode: 'op',
      scenario: '联合工作点',
      netlist: deck(['Vbus source 0 ' + voltage, ...lines, ...dcFault].join('\n'), 'op', ''),
    },
    {
      ...job,
      mode: 'tran',
      scenario: '联合上电与同步阶跃',
      assumption: assumption + ' · 1 ms 线性上升，1.2 ms 各输出同时增加 1 mA',
      netlist: tran.replace(' savecurrents', '').replace(
        '.tran ',
        '.save i(vbus) ' +
          Object.values(nodes)
            .filter((n) => n !== '0')
            .map((n) => 'v(' + n + ')')
            .join(' ') +
          ' ' +
          stamps.map((_, i) => 'i(vs' + i + ')').join(' ') +
          '\n.tran ',
      ),
    },
  ];
}

// Prefer a matched profile. Only accept single, explicitly labelled schematic fields.
function ratings(g: UniversalGraph, stage: GraphModule) {
  const spec = g.parts.find((p) => p.id === stage.refs[0])?.description ?? '';
  const amps = [...spec.matchAll(/(?:^|[;；])\s*输出电流[:：]\s*(\d+(?:\.\d+)?)\s*(m?A)\s*(?=[;；]|$)/g)];
  const range = [
    ...spec.matchAll(
      /(?:^|[;；])\s*工作电压[:：]\s*(\d+(?:\.\d+)?)V\s*[~～]\s*(\d+(?:\.\d+)?)V\s*(?=[;；]|$)/g,
    ),
  ];
  const { maxA, minInput, maxInput } = stage.parameters;
  return {
    maxA: maxA || (amps.length === 1 ? Number(amps[0][1]) * (amps[0][2] === 'mA' ? 0.001 : 1) : 0),
    minInput: minInput ?? (range.length === 1 ? Number(range[0][1]) : NaN),
    maxInput: maxInput ?? (range.length === 1 ? Number(range[0][2]) : NaN),
  };
}

// Independent DC power accounting. Branch orientation uses the physical two-port, not net labels.
export function boardBalance(
  g: UniversalGraph,
  m: GraphModule,
  j: SimulationJob,
  plot: Plot,
  options: Options = {},
) {
  if (m.type !== kind || j.mode !== 'op' || j.moduleId !== m.id || plot.warnings.length) return;
  const value = (name: string) => plot.traces.find((t) => t.name === name)?.y[0] ?? NaN;
  const v = (n: string) => (n === m.ground ? 0 : value('v(' + j.nodes[n] + ')'));
  const input = value('v(source)'),
    current = -value('i(vbus)'),
    watts = input * current;
  const rails = m.outputs.map((n) => ({
    net: n,
    volts: v(n),
    loadW: v(n) ** 2 / (options.loadOhms ?? 1000),
  }));
  const feed = (input - v(m.inputs[0])) ** 2 / 0.05;
  const passive = g.parts
    .filter((p) => p.kind === 'R' && j.devices[p.id])
    .reduce((sum, p) => sum + (v(p.nodes[0]) - v(p.nodes[1])) ** 2 / p.si!, 0);
  // Read actual port currents: fixture resistance alone omits downstream and domain loads.
  let linear = 0;
  const violations: string[] = [];
  for (const t of g.modules.filter((t) => m.dependencies.includes(t.id))) {
    const ref = t.refs[0];
    const amps = value('i(vs' + j.devices[ref].slice(1) + ')');
    const vin = v(t.inputs[0]);
    if (!Number.isFinite(amps) || !Number.isFinite(vin)) return;
    const { maxA, minInput, maxInput } = ratings(g, t);
    if (amps < -1e-9) violations.push(ref + ' 反向电流 ' + amps.toPrecision(5) + ' A，未建模反灌');
    if (maxA > 0 && amps > maxA + 1e-9)
      violations.push(ref + ' 输出电流 ' + amps.toPrecision(5) + ' A 超过 ' + maxA + ' A');
    if (vin < minInput - 1e-9)
      violations.push(ref + ' 输入 ' + vin.toPrecision(5) + ' V 低于 ' + minInput + ' V');
    if (vin > maxInput + 1e-9)
      violations.push(ref + ' 输入 ' + vin.toPrecision(5) + ' V 超过 ' + maxInput + ' V');
    if (t.type === 'LDO') linear += (vin - v(t.outputs[0])) * amps;
  }
  if (m.inputs.length === 2 && current > 4)
    violations.push('BSMD1812-400-12V 输入电流超过 4 A 保持电流参考，需核对温度和跳闸曲线');
  const fuseLoss = m.inputs.length === 2 ? (v(m.inputs[0]) - v(m.inputs[1])) ** 2 / 0.025 : 0;
  const grid = distribution(g, m.outputs, m.ground!);
  const ports = [...grid.loads].flatMap(([ref, nets]) =>
    nets.map((net) => ({ ref, net, volts: v(net), watts: v(net) ** 2 / (options.domainOhms ?? 1000) })),
  );
  const portLoss = ports.reduce((s, t) => s + t.watts, 0);
  const beads = [...grid.links].map(([ref, r]) => {
    const p = g.parts.find((x) => x.id === ref)!;
    const drop = v(p.nodes[0]) - v(p.nodes[1]);
    return { ref, drop, current: drop / r, watts: (drop * drop) / r };
  });
  const beadLoss = beads.reduce((s, t) => s + t.watts, 0);
  const bias = (m.biasNodes ?? []).map((net) => {
    const ps = g.parts.filter((p) => j.devices[p.id] && p.nodes.includes(net) && p.kind === 'R');
    const rail = ps.flatMap((p) => p.nodes).find((n) => n !== net && n !== m.ground)!;
    const ratio = v(rail) > 0 ? v(net) / v(rail) : undefined;
    const pins = g.parts.flatMap((p) =>
      p.fitted
        ? p.endpoints
            .filter((e) => e.node === net && /^VREF(DQ|CA)$/i.test(e.name ?? ''))
            .map((e) => p.id + '.' + e.name)
        : [],
    );
    return {
      net,
      rail,
      volts: v(net),
      ratio,
      pins,
      refs: ps.map((p) => p.id),
      watts: ps.reduce((w, p) => w + (v(p.nodes[0]) - v(p.nodes[1])) ** 2 / p.si!, 0),
    };
  });
  const fault = bias.find(
    (b) =>
      j.probe === 'v(' + j.nodes[b.net] + ')' && j.netlist.includes('Rinject ' + j.nodes[b.net] + ' 0 10'),
  );
  const faultW = fault ? fault.volts ** 2 / 10 : 0;
  const errorW =
    watts -
    faultW -
    portLoss -
    beadLoss -
    feed -
    fuseLoss -
    passive -
    linear -
    rails.reduce((s, r) => s + r.loadW, 0);
  if (!Number.isFinite(errorW)) return;
  return {
    watts,
    current,
    feed,
    fuseLoss,
    bias,
    faultW,
    ports,
    beads,
    portLoss,
    beadLoss,
    passive,
    linear,
    rails,
    errorW,
    violations,
    balanced: Math.abs(errorW) <= 1e-9 + Math.abs(watts) * 1e-5,
  };
}

// A continuous current rating is a review threshold, not a pulsed SOA limit.
export function boardPeaks(g: UniversalGraph, m: GraphModule, j: SimulationJob, plot: Plot) {
  if (m.type !== kind || j.mode !== 'tran' || m.id !== j.moduleId || plot.warnings.length || !plot.x.length)
    return;
  const peaks = [];
  for (const stage of g.modules.filter((t) => m.dependencies.includes(t.id))) {
    const ref = stage.refs[0],
      limit = ratings(g, stage).maxA;
    const y = plot.traces.find((t) => t.name === 'i(vs' + j.devices[ref]?.slice(1) + ')')?.y;
    if (!y || y.length !== plot.x.length || !y.every(Number.isFinite)) return;
    let k = 0;
    for (let i = 1; i < y.length; i++) if (y[i] > y[k]) k = i;
    peaks.push({ ref, limit, peak: y[k], time: plot.x[k], over: limit > 0 && y[k] > limit + 1e-9 });
  }
  return peaks;
}


