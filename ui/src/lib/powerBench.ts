// SPDX-License-Identifier: AGPL-3.0-only
import { BUILTIN_DATASHEET_PROFILES } from '../../../src/datasheet/builtinProfiles.ts';
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { LocalLibrary } from './boardModels.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { originalModel } from './originalCircuit.ts';
import { portBench } from './portBench.ts';
import { deck } from './spice.ts';

export type PowerStamp = {
  stage: GraphModule;
  vin: number;
  target?: number;
  portIn: string;
  portOut: string;
  ratio: number;
  gain: number;
};
type Options = {
  onStamp?: (stamp: PowerStamp) => void;
  sweepA?: number;
  voltage?: number;
  loadOhms?: number;
  library?: LocalLibrary;
};
const power = new Set(['Buck', 'Boost', 'LDO', 'Load switch']);
const switched = (m: GraphModule) => m.type === 'Buck' || m.type === 'Boost';
const profiles = BUILTIN_DATASHEET_PROFILES.map((profile) => ({
  profile,
  pattern: new RegExp(profile.partNumberRegex, 'i'),
}));
const positive = (x?: number): x is number => x !== undefined && Number.isFinite(x) && x > 0;

function terminals(p: GraphPart, pattern: RegExp) {
  return [...new Set(p.endpoints.filter((e) => pattern.test(e.role)).map((e) => e.node))];
}
function channelPins(ic: GraphPart, stage: GraphModule, role: 'FB' | 'SW' | 'EN') {
  const ch = stage.parameters.channel;
  if (!ch)
    return terminals(
      ic,
      role === 'FB'
        ? /^FB$/
        : role === 'EN'
          ? /^(EN|CE|EN\/UV|EN\/UVLO)$/
          : stage.type === 'Boost'
            ? /^(SW|L)$/
            : /^SW$/,
    );
  const names = new RegExp('^' + (role === 'SW' ? '(LX|SW|PH)' : role) + ch + '$', 'i');
  return [...new Set(ic.endpoints.filter((e) => names.test(e.name ?? '')).map((e) => e.node))];
}
function between(p: GraphPart, a: string, b: string) {
  return p.nodes.length === 2 && a !== b && p.nodes.includes(a) && p.nodes.includes(b);
}

export function powerDiagnostics(g: UniversalGraph, m: GraphModule): string[] {
  if (!power.has(m.type)) return [];
  const ref = m.refs[0],
    ic = g.parts.find((p) => p.id === ref),
    input = m.inputs[0],
    out = m.outputs[0],
    ground = m.ground;
  if (!ic?.fitted || !ground || !g.nets.some((n) => n.id === ground && n.ground))
    return [ref + ' · 缺少唯一参考地或有效器件'];
  const errors: string[] = [];
  if (
    !input ||
    !out ||
    new Set([input, out, ground]).size !== 3 ||
    [input, out].some((net) => !g.nets.some((n) => n.id === net && !n.ground))
  )
    errors.push('输入输出开路、参考地冲突或端口短接');
  if (!terminals(ic, /^(VIN|IN)$/).includes(input) || !terminals(ic, /^GND$/).includes(ground))
    errors.push('输入或地引脚映射不完整');
  for (const en of channelPins(ic, m, 'EN')) {
    if (!en) errors.push('使能引脚未连接');
    else if (en === ground || g.nets.some((n) => n.id === en && n.ground))
      errors.push('使能接地，拒绝按导通仿真');
  }
  if (!switched(m) && !terminals(ic, /^OUT$/).includes(out)) errors.push('输出引脚映射不符');
  if (switched(m)) {
    const sw = channelPins(ic, m, 'SW');
    if (sw.length !== 1 || !sw[0] || [out, input, ground].includes(sw[0])) errors.push('SW 缺失、歧义或短接');
    if (!positive(m.parameters.L)) errors.push('电感缺失或无有效参数');
    if (!positive(m.parameters.Cout)) errors.push('输出电容缺失或无有效参数');
    if (!positive(m.parameters.Cin)) errors.push('输入电容缺失或无有效参数');
    const fb = channelPins(ic, m, 'FB');
    if (fb.length && (!fb[0] || fb.length !== 1 || [ground, sw[0], input].includes(fb[0])))
      errors.push('反馈断开、歧义或错误参考');
  }
  return errors.map((s) => ref + ' · ' + s);
}

// One upstream supply chain per observation port. Do not merge grounds, add
// unrelated branches, or count a shared filter twice at intermediate rails.
function pathTo(g: UniversalGraph, m: GraphModule) {
  const stages = [m];
  const seen = new Set([m.outputs[0]]);
  for (;;) {
    const head = stages[0];
    const issues = powerDiagnostics(g, head);
    if (issues.length) throw Error(issues.join('；'));
    const input = head.inputs[0];
    if (seen.has(input)) throw Error(head.refs[0] + ' · 电源路径成环');
    seen.add(input);
    const parents = g.modules.filter((t) => power.has(t.type) && t.outputs[0] === input);
    if (!parents.length) return stages;
    if (parents.length > 1 || parents[0].ground !== head.ground)
      throw Error(head.refs[0] + ' · 多源或跨参考域，拒绝自动串接');
    stages.unshift(parents[0]);
    if (stages.length > 32) throw Error('电源链超过 32 级');
  }
}

export function powerBench(g: UniversalGraph, m: GraphModule, options: Options = {}): SimulationJob[] {
  if (
    ['Ideal diode', 'Charger', 'VIN-OUT', 'Buck-Boost', 'Diode'].includes(m.type) &&
    options.voltage === undefined &&
    options.loadOhms === undefined &&
    options.sweepA === undefined &&
    !options.onStamp
  ) {
    const ic = g.parts.find((p) => p.id === m.refs[0]);
    if (!ic) return [];
    if (m.type === 'Diode') return oringBench(g, m, ic);
    if (m.type === 'Ideal diode') return priorityBench(g, m, ic);
    if (m.type === 'Charger') return chargingBench(g, m, ic);
    const checks = referenceChecks(g, m, ic);
    if (checks.length) return [...portBench(g, m, options), ...checks];
  }
  if (!power.has(m.type)) return [];
  const chain = pathTo(g, m);
  const index = new Map(g.parts.map((p) => [p.id, p]));
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  const lines: string[] = [],
    notes: string[] = [];
  const ground = m.ground!;
  nodes[ground] = '0';
  let serial = 0;
  const node = (n: string) => (nodes[n] ??= 'n' + ++serial);
  const profileFor = (p: GraphPart) => {
    const hits = profiles.filter((x) => p.partNumber && x.pattern.test(p.partNumber));
    return hits.length === 1 ? hits[0].profile : undefined;
  };
  const first = profileFor(index.get(chain[0].refs[0])!);
  const firstParams = chain[0].parameters;
  const range =
    firstParams.minInput && firstParams.maxInput
      ? { min: firstParams.minInput, max: firstParams.maxInput }
      : first?.voltageConstraints?.operatingRange;
  const known = chain[0].parameters.Vout;
  // Restrict only the assumed test input to the feasible converter interval.
  // Never silently change an explicitly supplied stimulus.
  const lower = range && known && chain[0].type === 'Buck' ? Math.max(known, range.min) : range?.min;
  const upper = range && known && chain[0].type === 'Boost' ? Math.min(known, range.max) : range?.max;
  const v =
    options.voltage ??
    (lower !== undefined && upper !== undefined
      ? (lower + upper) / 2
      : known && chain[0].type === 'LDO'
        ? known * 1.1
        : 1);
  if (!positive(v) || (options.loadOhms !== undefined && !positive(options.loadOhms)))
    throw Error('输入和负载须为有限正数');
  notes.push(
    (options.voltage === undefined ? '假设输入 ' : '用户输入 ') +
      v +
      ' V' +
      (range && options.voltage === undefined ? '（器件档案与变换方向可用区间中点）' : ''),
  );
  const source = node(chain[0].inputs[0]);
  let vin = v;
  let scale = 0;
  function addPassive(p: GraphPart) {
    if (devices[p.id]) return;
    if (
      !p.fitted ||
      !positive(p.si) ||
      !['R', 'C', 'L'].includes(p.kind) ||
      p.nodes.length !== 2 ||
      p.nodes.some((n) => !n)
    )
      throw Error(p.id + ' · 外围参数或端口不完整');
    const id = p.kind.toLowerCase() + (Object.keys(devices).length + 1);
    devices[p.id] = id;
    lines.push([id, ...p.nodes.map(node), p.si].join(' '));
  }
  for (const [i, stage] of chain.entries()) {
    const ref = stage.refs[0],
      ic = index.get(ref)!,
      profile = profileFor(ic);
    if (stage.missing.some((s) => s.includes('二极管极性'))) notes.push('二极管方向 UNKNOWN，未验证整流器件');
    const input = stage.inputs[0],
      out = stage.outputs[0];
    if (devices[ref]) throw Error(ref + ' · 同一多通道器件级联，禁止重复实例化');
    const supply = node(input),
      output = node(out);
    const sw = channelPins(ic, stage, 'SW')[0],
      fb = channelPins(ic, stage, 'FB')[0];
    // Use the same physical pin checks as the manual schematic model, with a
    // local SPICE-safe identifier independent of the schematic annotation.
    const legacy = originalModel({ ...ic, designator: 'Device' }, new Map());
    if (legacy?.regulator === 'fixed' && fb !== out) throw Error(ref + ' · 固定输出感测未直接连接输出');
    const explicit = stage.parameters.Vout ?? legacy?.nominalV;
    const rating = profile?.linearRegulator;
    const limits =
      stage.parameters.minInput && stage.parameters.maxInput
        ? { min: stage.parameters.minInput, max: stage.parameters.maxInput }
        : profile?.voltageConstraints?.operatingRange;
    const network = stage.refs.slice(1).map((id) => index.get(id)!);
    if (network.some((p) => !p)) throw Error(ref + ' · 缺失支路');
    const top = network.filter((p) => p.kind === 'R' && between(p, out, fb));
    const low = network.filter((p) => p.kind === 'R' && between(p, fb, ground));
    const simpleFB =
      fb &&
      fb !== out &&
      top.length === 1 &&
      low.length === 1 &&
      g.parts.every(
        (p) =>
          !p.fitted ||
          p === ic ||
          !p.nodes.includes(fb) ||
          top.includes(p) ||
          low.includes(p) ||
          (p.kind === 'C' && between(p, out, fb)),
      );
    if (legacy?.regulator === 'adjust' && !simpleFB) throw Error(ref + ' · 可调输出反馈不完整或存在附加支路');
    const target =
      explicit ??
      (stage.type === 'LDO' ? rating?.voutNominal : undefined) ??
      (simpleFB && profile?.documentSha256 && profile.fbVrefV && positive(stage.parameters.ratio)
        ? profile.fbVrefV / stage.parameters.ratio
        : undefined);
    if (
      stage === m &&
      target &&
      stage.parameters.maxA &&
      options.loadOhms &&
      target / options.loadOhms > stage.parameters.maxA
    )
      throw Error(
        ref +
          ' · 用户负载要求 ' +
          target / options.loadOhms +
          ' A，超过已知额定 ' +
          stage.parameters.maxA +
          ' A',
      );
    if (limits && (vin < limits.min || vin > limits.max))
      throw Error(ref + ' · 测试输入 ' + vin + ' V 超出档案工作范围 ' + limits.min + '–' + limits.max + ' V');
    if (
      target !== undefined &&
      (!positive(target) ||
        (stage.type === 'Boost' ? target <= vin : target + (rating?.minDropoutV ?? 0) > vin))
    )
      throw Error(ref + ' · 测试输入与设定输出或压差不兼容');
    // Never infer a rail voltage from net names. With no setpoint only an
    // explicitly normalised open-loop transfer experiment is meaningful.
    const ratio =
      target !== undefined
        ? target / vin
        : stage.type === 'Boost'
          ? 2
          : stage.type === 'Load switch'
            ? 1
            : 0.5;
    const gain = switched(stage) ? ratio : 1;
    notes.push(
      ref +
        ' ' +
        stage.type +
        ' ' +
        (target !== undefined
          ? '档案设定 ' + target.toPrecision(5) + ' V ' + (profile?.profileId ?? '')
          : stage.type === 'Load switch'
            ? '假设理想导通'
            : '输出 UNKNOWN，假设归一化增益 ' + ratio),
    );
    if (switched(stage)) {
      const coils = network.filter(
        (p) => p.kind === 'L' && between(p, sw, stage.type === 'Boost' ? input : out),
      );
      if (coils.length !== 1) throw Error(ref + ' · 功率电感映射不唯一');
      addPassive(coils[0]);
      scale = Math.max(scale, Math.sqrt(stage.parameters.L * stage.parameters.Cout));
    }
    for (const p of network) {
      if (p.kind === 'C' && (between(p, input, ground) || between(p, out, ground))) addPassive(p);
      if (simpleFB && p.kind === 'C' && between(p, out, fb)) addPassive(p);
    }
    if (simpleFB) {
      addPassive(top[0]);
      addPassive(low[0]);
    }
    const portIn = stage.type === 'Boost' ? node(sw) : supply;
    const portOut = stage.type === 'Buck' ? node(sw) : output;
    devices[ref] = 'e' + i;
    lines.push(
      'E' + i + ' src' + i + ' 0 ' + portIn + ' 0 ' + ratio,
      'Vsense' + i + ' src' + i + ' ' + portOut + ' 0',
      'F' + i + ' ' + portIn + ' 0 Vsense' + i + ' ' + gain,
    );
    options.onStamp?.({
      stage,
      vin,
      target,
      portIn: stage.type === 'Boost' ? sw : input,
      portOut: stage.type === 'Buck' ? sw : out,
      ratio,
      gain,
    });
    vin *= ratio;
  }
  const refs = Object.keys(devices);
  if (refs.length > 300) throw Error('电源联合模型超过 300 件');
  const out = node(m.outputs[0]);
  if (options.loadOhms !== undefined) lines.push('Rload ' + out + ' 0 ' + options.loadOhms);
  notes.push(
    options.loadOhms === undefined ? '无附加电阻' : '用户负载 ' + options.loadOhms + ' Ω',
    '仅理想导通平均双端口，按工作点固定变比，假设已使能；未模拟闭环、开关、限流、外部支路和寄生',
  );
  const jobs: SimulationJob[] = [];
  function add(
    mode: SimulationJob['mode'],
    cmd: string,
    drive: string,
    extra: string[],
    description: string,
  ) {
    jobs.push({
      moduleId: m.id,
      mode,
      nodes,
      devices,
      refs,
      step: mode === 'tran' ? { start: scale, release: 9.1 * scale } : undefined,
      probe: 'v(' + out + ')',
      assumption: [...notes, description].join(' · '),
      netlist: deck(['Vdrive ' + source + ' 0 ' + drive, ...lines, ...extra].join('\n'), mode, cmd),
    });
  }
  add('op', '', String(v), [], '静态工作点');
  if (scale > 0) {
    const f = 1 / (2 * Math.PI * scale);
    add(
      'ac',
      '30 ' + f / 51 + ' ' + f * 50,
      'DC ' + v + ' AC 1',
      [],
      '单位输入扰动，开环滤波响应；不代表环路稳定性',
    );
    const amp = options.loadOhms === undefined ? 0.001 : vin / options.loadOhms;
    const params = [0, amp, scale, scale / 20, scale / 20, scale * 8, scale * 20];
    add(
      'tran',
      scale / 50 + ' ' + scale * 18,
      String(v),
      ['Itest ' + out + ' 0 PULSE(' + params.join(' ') + ')'],
      '假设附加负载 0→' + amp + '→0 A，按 LC 时间尺度；无阻尼振铃不代表实物纹波',
    );
  } else {
    add(
      'dc',
      'Vdrive ' + 0.95 * v + ' ' + 1.05 * v + ' ' + v / 100,
      String(v),
      [],
      '假设输入 ±5% 扫描，仅检查固定比例传递，无稳压反馈',
    );
  }
  if (options.sweepA !== undefined) {
    const full = options.sweepA;
    if (!positive(full) || full > 1e4) throw Error('负载扫描上限须为有限正数且不超过 10 kA');
    if (options.loadOhms !== undefined) throw Error('请在扫负载和固定电阻中选一项，避免重复计入');
    if (m.parameters.maxA && full > m.parameters.maxA)
      throw Error(m.refs[0] + ' · 扫描上限超过档案额定电流 ' + m.parameters.maxA + ' A');
    const span = scale || 1e-4;
    const extension = (
      mode: 'dc' | 'tran',
      cmd: string,
      drive: string,
      extra: string[],
      scenario: string,
      detail: string,
    ) => {
      add(mode, cmd, drive, extra, detail);
      const last = jobs[jobs.length - 1];
      last.scenario = scenario;
      delete last.step;
    };
    extension(
      'dc',
      'Iload 0 ' + full + ' ' + full / 100,
      String(v),
      ['Iload ' + out + ' 0 0'],
      '负载扫描',
      '外加负载 0–' + full + ' A，用户指定扫描上限，保留实装反馈支路，理想模型不含限流与热保护',
    );
    extension(
      'tran',
      span / 80 + ' ' + span * 24,
      'PWL(0 0 ' + span * 4 + ' ' + v + ')',
      [
        'Iload ' +
          out +
          ' 0 PWL(0 0 ' +
          span * 6 +
          ' 0 ' +
          span * 7 +
          ' ' +
          full * 0.1 +
          ' ' +
          span * 10 +
          ' ' +
          full * 0.1 +
          ' ' +
          span * 11 +
          ' ' +
          full * 0.5 +
          ' ' +
          span * 14 +
          ' ' +
          full * 0.5 +
          ' ' +
          span * 15 +
          ' ' +
          full +
          ' ' +
          span * 19 +
          ' ' +
          full +
          ' ' +
          span * 20 +
          ' 0)',
      ],
      '斜坡及分级加载',
      '输入由零线性爬升，按用户上限 ' +
        full +
        ' A 的 0%、10%、50%、100%、0% 加载。仅开环响应，不能预测启动阈值、调节和实物过冲',
    );
  }
  return jobs;
}

// Exact symbol signatures only. Numeric labels never enter the SPICE deck.
function packagePins(p: GraphPart, names: string) {
  const labels = names.split(' ');
  return (
    p.fitted &&
    labels.length === p.endpoints.length &&
    labels.every((name, i) =>
      p.endpoints.some((e) => e.number === String(i + 1) && e.name?.toUpperCase() === name),
    )
  );
}
function railPair(p: GraphPart, a: string, b: string) {
  return (
    p.fitted &&
    p.nodes.length === 2 &&
    p.nodes.includes(a) &&
    p.nodes.includes(b) &&
    a !== b &&
    positive(p.si)
  );
}
function chargingBench(g: UniversalGraph, m: GraphModule, ic: GraphPart): SimulationJob[] {
  const tp =
    ic.partNumber === 'TP4056X-42-ESOP8' &&
    /^TOPPOWER\b/i.test(ic.manufacturer ?? '') &&
    ic.footprint === 'SOP-8-EP-150mil' &&
    packagePins(ic, 'TEMP PROG GND VCC BAT STDBY# CHRG# CE EP');
  const me =
    ic.partNumber === 'ME4054BM5G-N' &&
    /^MICRONE\b/i.test(ic.manufacturer ?? '') &&
    ic.footprint === 'SOT-23-5' &&
    packagePins(ic, 'CHRG GND BAT VCC PROG');
  if (!tp && !me) return [];
  const pin = (n: number) => ic.endpoints.find((e) => e.number === String(n))!.node;
  const ground = m.ground!,
    input = pin(4),
    bat = pin(tp ? 5 : 3),
    prog = pin(tp ? 2 : 5);
  if (
    !ground ||
    !input ||
    !bat ||
    !prog ||
    new Set([ground, input, bat, prog]).size !== 4 ||
    pin(tp ? 3 : 2) !== ground ||
    (tp && (pin(1) !== ground || pin(9) !== ground || !pin(8) || [bat, prog, ground].includes(pin(8))))
  )
    return [];
  const others = g.parts.filter((p) => p.fitted && p !== ic && p.nodes.includes(prog));
  const r = others[0];
  if (others.length !== 1 || r.kind !== 'R' || !railPair(r, prog, ground)) return [];
  const k = tp ? 1100 : 1000;
  const cc = k / r.si!;
  if (cc > (tp ? 1 : 0.5) || cc < (tp ? 0.1 : 0.02)) return [];
  const independent = tp && pin(8) !== input;
  const nodes: Record<string, string> = { [ground]: '0', [input]: 'source', [bat]: 'cell', [prog]: 'prog' };
  if (independent) nodes[pin(8)] = 'ce';
  const ref = tp
    ? 'TOPPOWER TP4056X §电气特性、PROG 引脚'
    : 'MICRONE ME4054B-N §Pin description / Electrical characteristics';
  const base = ['Vdrive source 0 5', 'Rset prog 0 ' + r.si];
  const jobs: SimulationJob[] = [];
  for (const phase of ['CC', 'CV', ...(independent ? ['OFF'] : [])]) {
    const cv = phase === 'CV',
      off = phase === 'OFF';
    const lines = [...base];
    if (independent) lines.push('Venable ce 0 ' + (off ? 0 : 5));
    if (cv) {
      // Load current is sampled strictly above termination and below CC.
      lines.push(
        'Vfloat cell 0 4.2',
        'Finput source 0 Vfloat -1',
        'Iload cell 0 0',
        'Fprogram 0 prog Vfloat ' + -1 / k,
      );
    } else {
      lines.push(
        'Vcell cell 0 3.3',
        'Eset target 0 ' + (independent ? 'ce' : 'source') + ' 0 0.2',
        'Vsense target prog 0',
        'Fcharge source cell Vsense ' + k,
      );
    }
    jobs.push({
      moduleId: m.id,
      refs: [ic.id, r.id],
      devices: { [ic.id]: cv ? 'vfloat' : 'fcharge', [r.id]: 'rset' },
      nodes,
      mode: 'dc',
      scenario: cv ? '恒压区负载扫描' : off ? 'CE 关断' : '恒流区电池扫描',
      probe: cv ? 'v(cell)' : 'i(vcell)',
      netlist: deck(
        lines.join('\n'),
        'dc',
        cv ? 'Iload ' + cc * 0.4 + ' ' + cc * 0.9 + ' ' + cc * 0.01 : 'Vcell 3.3 4.0 0.01',
      ),
      assumption:
        ref +
        ' · 5 V 独立端口，' +
        (independent ? '假设 CE=' + (off ? 0 : 5) + ' V，未求上游 · ' : '') +
        'RPROG=' +
        r.si +
        ' Ω，Icc=' +
        k +
        '/RPROG=' +
        cc.toPrecision(5) +
        ' A，4.2 V 理想恒压。分段稳态，不含涓流、热限制、终止、静态损耗和电芯动力学',
    });
  }
  return jobs;
}

// TI SLVSEZ8A §6.5 and §9.2.2. Two settled states, outside the
// hysteresis band. Solve the real ST pull-up and the shared load once.
function priorityBench(g: UniversalGraph, m: GraphModule, ic: GraphPart): SimulationJob[] {
  const ground = m.ground!,
    out = m.outputs[0];
  if (!ground || !out) return [];
  const pair = g.parts.filter(
    (p) =>
      p.fitted &&
      p.nodes.includes(out) &&
      /^LM66100DCK[RT]$/.test(p.partNumber ?? '') &&
      /^TI\b|^Texas Instruments\b/i.test(p.manufacturer ?? '') &&
      p.footprint === 'SC-70-6' &&
      packagePins(p, 'VIN GND CE# NC ST VOUT'),
  );
  const pin = (p: GraphPart, n: number) => p.endpoints.find((e) => e.number === String(n))!.node;
  if (
    pair.length !== 2 ||
    !pair.includes(ic) ||
    !pair.every((p) => pin(p, 2) === ground && !pin(p, 4) && pin(p, 6) === out)
  )
    return [];
  const a = pair.find(
    (p) =>
      pin(p, 3) ===
      pin(
        pair.find((q) => q !== p)!,
        1,
      ),
  );
  if (!a) return [];
  const b = pair.find((p) => p !== a)!;
  const main = pin(a, 1),
    backup = pin(b, 1),
    st = pin(a, 5);
  if (
    pin(b, 3) !== st ||
    !main ||
    !backup ||
    !st ||
    new Set([main, backup, ground, st, out]).size !== 5 ||
    [main, backup, ground, st, out].includes(pin(b, 5))
  )
    return [];
  const other = g.parts.filter((p) => p.fitted && !pair.includes(p) && p.nodes.includes(st));
  const r = other[0];
  if (other.length !== 1 || r.kind !== 'R' || !railPair(r, main, st) || r.si! < 5000 || r.si! > 100000)
    return [];
  const caps = g.parts.filter(
    (p) => p.kind === 'C' && [main, backup, out].some((n) => railPair(p, n, ground)),
  );
  const nodes: Record<string, string> = {
    [ground]: '0',
    [main]: 'main',
    [backup]: 'backup',
    [out]: 'bus',
    [st]: 'status',
  };
  const devices: Record<string, string> = { [a.id]: 'rmain', [b.id]: 'rbackup', [r.id]: 'rpull' };
  const lines = caps.map((p, i) => {
    devices[p.id] = 'c' + i;
    return devices[p.id] + ' ' + p.nodes.map((n) => nodes[n]).join(' ') + ' ' + p.si;
  });
  return [true, false].map((active) => ({
    moduleId: m.id,
    refs: [a.id, b.id, r.id, ...caps.map((p) => p.id)],
    devices,
    nodes,
    mode: 'dc',
    scenario: active ? '主路带载' : '备用带载',
    probe: 'v(bus)',
    netlist: deck(
      [
        'Vmain main 0 ' + (active ? 5 : 3),
        'Vbackup backup 0 3.6',
        'Rpull main status ' + r.si,
        'Rstatus status 0 ' + (active ? '1e12' : '100'),
        'Rmain main bus ' + (active ? '0.079' : '1e12'),
        'Rbackup backup bus ' + (active ? '1e12' : '0.091'),
        'Iload bus 0 0',
        ...lines,
      ].join('\n'),
      'dc',
      'Iload 0.01 0.2 0.005',
    ),
    assumption:
      'TI SLVSEZ8A §6.5、9.2.2 · 双路 ORing，共用输出 · 假设主路 ' +
      (active ? 5 : 3) +
      ' V、备用 3.6 V · 25 ℃ 典型 79/91 mΩ，ST 下拉按 1 mA 低电平上限等效 100 Ω，关断取 1 TΩ。仅稳态，不含切换延迟、体二极管、反接及外部支路',
  }));
}

function referenceChecks(g: UniversalGraph, m: GraphModule, p: GraphPart): SimulationJob[] {
  if (!/^TI\b|^Texas Instruments\b/i.test(p.manufacturer ?? '') || !m.ground) return [];
  const pin = (n: number) => p.endpoints.find((e) => e.number === String(n))?.node;
  const ground = m.ground;
  if (
    m.type === 'Buck-Boost' &&
    p.partNumber === 'TPS631000DRLR' &&
    p.footprint === 'SOT-583' &&
    packagePins(p, 'VOUT LX2 LX1 VIN EN MODE GND FB')
  ) {
    const out = pin(1)!,
      fb = pin(8)!,
      input = pin(4)!;
    if (pin(7) !== ground || !out || !fb || !input || new Set([out, fb, ground, input]).size !== 4) return [];
    const legs = g.parts.filter((q) => q !== p && q.fitted && q.nodes.includes(fb));
    const top = legs.find((q) => q.kind === 'R' && railPair(q, out, fb));
    const low = legs.find((q) => q.kind === 'R' && railPair(q, ground, fb));
    if (!top || !low || legs.length !== 2) return [];
    const target = 0.5 * (1 + top.si! / low.si!);
    const cap = (net: string) =>
      g.parts.filter((q) => q.kind === 'C' && railPair(q, net, ground)).reduce((sum, q) => sum + q.si!, 0);
    const note =
      'TI SLVSFH3C §6.3.3 · FB 495–505 mV，理想高增益静态调节 · 分压目标 ' +
      target.toPrecision(5) +
      ' V' +
      (target < 1.2 || target > 5.3 ? ' 超出 1.2–5.3 V 范围，拒绝视为实际输出' : '') +
      ' · 直接输入/输出标称电容 ' +
      (cap(input) * 1e6).toPrecision(4) +
      ' / ' +
      (cap(out) * 1e6).toPrecision(4) +
      ' µF，输入建议至少 4.2 µF。仅检验设定值，不模拟开关、功率传递、保护或启动';
    return [
      {
        moduleId: m.id,
        refs: [p.id, top.id, low.id],
        devices: { [p.id]: 'eloop', [top.id]: 'rtop', [low.id]: 'rlow' },
        nodes: { [ground]: '0', [fb]: 'feedback', [out]: 'target' },
        probe: 'v(target)',
        scenario: '反馈设定范围核查',
        diagnostic: true,
        mode: 'dc',
        netlist: deck(
          [
            'Vref reference 0 0.5',
            'Eloop target 0 reference feedback 1e6',
            'Rtop target feedback ' + top.si,
            'Rlow feedback 0 ' + low.si,
          ].join('\n'),
          'dc',
          'Vref 0.495 0.505 0.001',
        ),
        assumption: note,
      },
    ];
  }
  if (
    m.type === 'VIN-OUT' &&
    p.partNumber === 'LM5050MKX-1/NOPB' &&
    p.footprint === 'TSOT-23-6' &&
    packagePins(p, 'VS GND OFF IN GATE OUT')
  ) {
    const vs = pin(1)!,
      input = pin(4)!,
      gate = pin(5)!,
      out = pin(6)!;
    if (
      pin(2) !== ground ||
      pin(3) ||
      ![vs, input, gate, out].every(Boolean) ||
      new Set([vs, input, gate, out, ground]).size !== 5
    )
      return [];
    const gates = g.parts.filter((q) => q.fitted && q !== p && q.nodes.includes(gate));
    const q = gates[0];
    if (
      gates.length !== 1 ||
      q.partNumber !== 'SI2312CDS-T1-GE3' ||
      q.footprint !== 'SOT-23' ||
      !/^VISHAY\b/i.test(q.manufacturer ?? '') ||
      !packagePins(q, 'G S D') ||
      ![gate, input, out].every((net, i) =>
        q.endpoints.some((e) => e.number === String(i + 1) && e.node === net),
      )
    )
      return [];
    const filter = g.parts.filter((t) => t.fitted && t !== p && t.nodes.includes(vs));
    const r = filter.find((t) => t.kind === 'R' && railPair(t, out, vs)),
      c = filter.find((t) => t.kind === 'C' && railPair(t, ground, vs));
    if (!r || !c || filter.length !== 2) return [];
    return [
      {
        moduleId: m.id,
        refs: [p.id, q.id, r.id, c.id],
        devices: { [p.id]: 'ibias', [q.id]: 'rpass', [r.id]: 'rfilter', [c.id]: 'cfilter' },
        nodes: { [ground]: '0', [vs]: 'bias', [input]: 'source', [out]: 'load', [gate]: 'gate' },
        probe: 'v(bias)',
        scenario: 'VS 供电裕量',
        diagnostic: true,
        mode: 'dc',
        netlist: deck(
          [
            'Vdrive source 0 5',
            'Vgate gate source 4.5',
            'Rpass source load 0.0265',
            'Rfilter load bias ' + r.si,
            'Cfilter bias 0 ' + c.si,
            'Ibias bias 0 75u',
            'Iload load 0 0.1',
          ].join('\n'),
          'dc',
          'Vdrive 4.9 5.2 0.005',
        ),
        assumption:
          'TI SNVS629F、Vishay 66596 · 假设 100 mA、VS 典型偏置 75 µA、强制 VGS=4.5 V 时 Rds=26.5 mΩ。VS 低于 5 V 的数据仅排查供电不足。5 V 且 VS=IN、OUT=IN−175 mV 时驱动规格上限 9 V 高于 MOS ±8 V，实际 VS 经 RC 取自 OUT，需复核。未模拟闭环、启动、关断或反灌。',
      },
    ];
  }
  return [];
}

// TI SNOSD17G §6.5: isolate the two guaranteed comparator regions.
// The 20 mV regulation zone and dead band are deliberately not interpolated.
function oringBench(g: UniversalGraph, m: GraphModule, p: GraphPart): SimulationJob[] {
  const ground = m.ground!,
    out = m.outputs[0];
  if (!ground || !out || out === ground) return [];
  const pin = (part: GraphPart, n: number) => part.endpoints.find((e) => e.number === String(n))?.node;
  const controllers = g.parts.filter(
    (t) =>
      t.partNumber === 'LM74700QDBVTQ1' &&
      t.footprint === 'SOT-23-6' &&
      /^(TI\b|Texas Instruments\b)/i.test(t.manufacturer ?? '') &&
      packagePins(t, 'VCAP GND EN CATHODE GATE ANODE') &&
      pin(t, 2) === ground &&
      pin(t, 4) === out,
  );
  if (!controllers.includes(p) || controllers.length > 2) return [];
  const mos = g.parts.filter(
    (t) =>
      t.partNumber === 'NCE6005AS' &&
      /^NCE\b/i.test(t.manufacturer ?? '') &&
      t.footprint === 'SOP-8' &&
      packagePins(t, 'S2 G2 S1 G1 D1 D1 D2 D2') &&
      [5, 6, 7, 8].every((n) => pin(t, n) === out),
  );
  if (mos.length !== 1) return [];
  const q = mos[0];
  const nodes: Record<string, string> = { [ground]: '0', [out]: 'bus' };
  const devices: Record<string, string> = { [q.id]: 'm1' };
  const lines = ['.model pass NMOS (LEVEL=1 VTO=1.6 KP=4.614)'];
  const gates = new Map<string, string>();
  for (const [i, t] of controllers.entries()) {
    const gate = pin(t, 5)!,
      source = pin(t, 6)!,
      vcap = pin(t, 1)!,
      en = pin(t, 3)!;
    if (
      !gate ||
      !source ||
      !vcap ||
      !en ||
      [gate, source, vcap].some((net) => Object.hasOwn(nodes, net)) ||
      new Set([gate, source, vcap]).size !== 3 ||
      g.parts.some((u) => u.fitted && u !== q && u !== t && u.nodes.includes(gate))
    )
      return [];
    const capParts = g.parts.filter((u) => u.fitted && u !== t && u.nodes.includes(vcap));
    const c = capParts[0];
    if (capParts.length !== 1 || c.kind !== 'C' || !railPair(c, vcap, source) || c.si! < 1e-7) return [];
    gates.set(gate, source);
    const a = (nodes[source] = 'a' + i),
      b = (nodes[vcap] = 'cap' + i),
      h = (nodes[gate] = 'gate' + i);
    devices[c.id] = 'c' + i;
    devices[t.id] = 'edriver' + i;
    lines.push(
      'Vin' + i + ' ' + a + ' 0 ' + (p === t ? '12' : '11.8'),
      devices[c.id] + ' ' + b + ' ' + a + ' ' + c.si,
    );
    let enable = a,
      high = t === p ? 12 : 11.8;
    if (en !== source) {
      if (Object.hasOwn(nodes, en)) return [];
      const rs = g.parts.filter((u) => u.fitted && u !== t && u.nodes.includes(en));
      const down = rs.find((u) => u.kind === 'R' && railPair(u, en, ground)),
        up = rs.find((u) => u !== down && u.kind === 'R' && positive(u.si) && u.nodes.length === 2);
      const ctrl = up?.nodes.find((n) => n !== en);
      if (rs.length !== 2 || !down || !up || !ctrl || Object.hasOwn(nodes, ctrl)) return [];
      enable = nodes[en] = 'enable' + i;
      nodes[ctrl] = 'logic' + i;
      devices[down.id] = 'rdown' + i;
      devices[up.id] = 'rup' + i;
      high = (3.3 * down.si!) / (down.si! + up.si!);
      if (high - 5e-6 * up.si! < 2.6) return [];
      lines.push(
        'Vlogic' + i + ' ' + nodes[ctrl] + ' 0 3.3',
        devices[up.id] + ' ' + nodes[ctrl] + ' ' + enable + ' ' + up.si,
        devices[down.id] + ' ' + enable + ' 0 ' + down.si,
      );
    }
    lines.push(
      'Epump' + i + ' ' + b + ' ' + a + ' ' + enable + ' 0 ' + 12 / high,
      'Iidle' + i + ' ' + a + ' 0 80u',
      devices[t.id] + ' ' + h + ' ' + a + ' ' + b + ' ' + a + ' ' + (t === p ? 'GAIN' : '0'),
    );
  }
  for (const i of [1, 3]) {
    const source = pin(q, i)!,
      gate = pin(q, i + 1)!;
    if (!gate || !source || gates.get(gate) !== source) return [];
    lines.push(
      'M' + i + ' bus ' + nodes[gate] + ' ' + nodes[source] + ' ' + nodes[source] + ' pass W=1u L=1u',
    );
  }
  if (new Set([pin(q, 2), pin(q, 4)]).size !== controllers.length) return [];
  return [true, false].map((on) => ({
    moduleId: m.id,
    refs: Object.keys(devices),
    nodes,
    devices,
    mode: 'dc',
    scenario: on ? '正向全导通' : '反向阻断',
    probe: 'i(vbus)',
    assumption:
      'TI SNOSD17G §6.5 + NCE6005AS 表 2 · 假设选中输入 12 V、其他输入 11.8 V，EN 接原输入或经原分压接假设 3.3 V，忽略 EN 漏电，VCAP 差压按 12 V。' +
      (on
        ? '压差 100→60 mV，高于全导通上限 57 mV，VGS 按 10 V'
        : '压差 −20→−100 mV，低于反向阻断下限 −17 mV，VGS 按 0 V') +
      ' · 25 ℃，双 MOS 各按 26 mΩ@5 A、阈值 1.6 V 拟合。钳位输出，未模拟 20 mV 调节区、换向时间、实际反向漏电和栅电荷。',
    netlist: deck(
      ['Vbus bus 0 12', ...lines].join('\n').replace('GAIN', on ? String(10 / 12) : '0'),
      'dc',
      on ? 'Vbus 11.9 11.94 0.001' : 'Vbus 12.02 12.1 0.001',
    ),
  }));
}
