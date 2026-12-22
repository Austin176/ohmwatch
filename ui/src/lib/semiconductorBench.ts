// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deviceJob, modelKey, type LocalLibrary } from './boardModels.ts';
import { deck } from './spice.ts';

type Options = { voltage?: number; loadOhms?: number; library?: LocalLibrary };
const diodeTypes = ['Diode', 'ESD', 'LED limiter', 'Rectifier', 'Reverse protection'];
const transistorTypes = ['MOS', 'NMOS', 'PMOS', 'BJT', 'NPN switch', 'PNP switch'];
const valid = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0;

// Only consume the narrow numeric card emitted by discreteCard, not a general
// subcircuit. Recheck the physical port order against the current role map.
function cachedCard(p: GraphPart, order: string[], library?: LocalLibrary) {
  const pn = p.partNumber?.toUpperCase();
  if (!library || !pn || !p.footprint) return;
  const hit = library[modelKey(deviceJob(p))];
  if (hit?.tested !== 'SPICE') return;
  const invalid = () => {
    throw Error(p.id + ' 缓存模型来源、格式或物理脚序不符，请重新验证');
  };
  if (
    !hit.archive ||
    !hit.archiveHash?.match(/^[a-f0-9]{64}$/i) ||
    !hit.definition ||
    hit.definition.length > 12000
  )
    return invalid();
  const lines = hit.definition.trim().split(/\r?\n/);
  const pins = order.map((net) => p.endpoints.find((e) => e.node === net)?.number).join(' ');
  if (lines.length !== 4 || lines[0] !== '.subckt ' + pn + ' ' + pins || lines[3] !== '.ends')
    return invalid();
  const match = /^\.model dev (NPN|PNP|D) \(([a-zA-Z0-9_ +.=-]+)\)$/.exec(lines[2]);
  if (
    !match ||
    !match[2]
      .split(' ')
      .every(
        (v) =>
          /^[a-z]\w*=[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) &&
          Number.isFinite(Number(v.split('=')[1])),
      )
  )
    return invalid();
  if (lines[1] !== (match[1] === 'D' ? 'D1 ' : 'Q1 ') + pins + ' dev') return invalid();
  return {
    kind: match[1],
    card: lines[2],
    source: hit.archive + ' SHA256 ' + hit.archiveHash + ' · 原验证仅限 21 点 DC',
  };
}

export function semiconductorBench(
  g: UniversalGraph,
  m: GraphModule,
  options: Options = {},
): SimulationJob[] {
  const diode = diodeTypes.includes(m.type);
  if (!diode && !transistorTypes.includes(m.type)) return [];
  const p = g.parts.find((t) => t.id === m.refs[0]);
  if (!p?.fitted || p.issues.length || p.nodes.some((n) => !n) || new Set(p.nodes).size !== (diode ? 2 : 3))
    return [];
  const mos = ['MOS', 'NMOS', 'PMOS'].includes(m.type);
  const roles = diode
    ? [/^(A|ANODE)$/, /^(K|CATHODE)$/]
    : mos
      ? [/^(D|DRAIN)$/, /^(G|GATE)$/, /^(S|SOURCE)$/]
      : [/^(C|COLLECTOR)$/, /^(B|BASE)$/, /^(E|EMITTER)$/];
  if (
    p.endpoints.some((e) => !roles.some((r) => r.test(e.role))) ||
    (!mos && p.endpoints.length !== roles.length)
  )
    return [];
  const order = roles.map((r) => [...new Set(p.endpoints.filter((e) => r.test(e.role)).map((e) => e.node))]);
  if (!order.every((a) => a.length === 1)) return [];
  const ns = order.map((a) => a[0]);
  const nets = ns.map((n) => g.nets.find((t) => t.id === n));
  if (nets.some((n) => !n || !n.members.includes(p.id)) || nets.filter((n) => n?.ground).length > 1)
    return [];
  if (!nets.some((n) => n!.ground || n!.members.length > 1)) return [];
  if (
    (options.loadOhms !== undefined && !valid(options.loadOhms)) ||
    (options.voltage !== undefined && !valid(options.voltage))
  )
    throw Error('激励和电阻必须是有限正数');
  const text = [p.displayName, p.description, p.partClass, p.value].join(' ');
  const led = m.type === 'LED limiter' || /LED|发光|[红绿蓝白黄]灯/i.test(text);
  const cached = mos ? undefined : cachedCard(p, ns, options.library);
  const np = mos
    ? /NMOS|N[- ]?CH|N沟道/i.test(text) || m.type === 'NMOS'
    : /NPN/i.test(text) || m.type === 'NPN switch';
  const pp = mos
    ? /PMOS|P[- ]?CH|P沟道/i.test(text) || m.type === 'PMOS'
    : /PNP/i.test(text) ||
      m.type === 'PNP switch' ||
      (/^(S8550|MMBT5401(?:\(RANGE:\d+-\d+\))?)$/i.test(p.partNumber ?? '') &&
        ['B', 'E', 'C'].every((role, i) =>
          p.endpoints.some((e) => e.number === String(i + 1) && e.role === role),
        ));
  if (!diode && ((np && pp) || (!np && !pp && !cached))) return [];
  const kind = diode ? 'D' : np ? (mos ? 'NMOS' : 'NPN') : pp ? (mos ? 'PMOS' : 'PNP') : cached?.kind;
  if (cached && kind !== cached.kind) throw Error(p.id + ' 缓存模型极性不符');
  const voltage = options.voltage ?? (diode ? (led ? 3 : 1) : 5);
  const device = diode ? 'd1' : mos ? 'm1' : 'q1';
  const nodes: Record<string, string> = Object.create(null);
  const devices: Record<string, string> = { [p.id]: device };
  const refs = [p.id];
  const lines: string[] = [];
  const notes = [
    '仅隔离端口测试，区外连接与负载不参与',
    '激励 ' + voltage + ' V ' + (options.voltage === undefined ? '假设' : '用户输入'),
  ];
  const jobs: SimulationJob[] = [];
  function push(mode: 'dc' | 'tran', drive: string, params: string, probe: string, description: string) {
    jobs.push({
      moduleId: m.id,
      mode,
      nodes,
      devices,
      refs,
      assumption: [...notes, description].join(' · '),
      probe,
      netlist: deck(['Vdrive drive 0 ' + drive, ...lines].join('\n'), mode, params),
    });
  }
  const resistor = (n: string) =>
    g.parts.filter(
      (t) =>
        t.fitted &&
        t.kind === 'R' &&
        t.nodes.includes(n) &&
        t.nodes.length === 2 &&
        t.nodes.every(Boolean) &&
        new Set(t.nodes).size === 2 &&
        valid(t.si),
    );
  const connect = (r: GraphPart, id: string) => {
    refs.push(r.id);
    devices[r.id] = id;
    lines.push([id, ...r.nodes.map((n) => nodes[n]), r.si].join(' '));
    notes.push(r.id + ' 原图 ' + r.si + ' Ω');
  };
  if (diode) {
    const [a, k] = ns;
    // Include a series resistor only at an unbranched junction.
    const choices = ns.flatMap((net, i) =>
      nets[i]!.members.length === 2 && !nets[i]!.ground
        ? resistor(net)
            .filter((r) => !r.nodes.includes(ns[1 - i]))
            .map((r) => ({ net, r }))
        : [],
    );
    const rectifying = m.type === 'Rectifier' || m.type === 'Reverse protection';
    // A supply pin on the cathode is a parallel consumer. Preserve a unique
    // physical shunt to the return instead of inventing a replacement load.
    if (rectifying && !choices.some((c) => c.net === k)) {
      const returns = resistor(k).filter(r => r.nodes.some(n => g.nets.some(t=>t.id===n && t.ground)));
      if(returns.length===1) choices.push({net:k,r:returns[0]});
    }
    const series = rectifying
      ? choices.find((c) => c.net === k)
      : choices.length === 1
        ? choices[0]
        : undefined;
    if (m.type === 'LED limiter' && !series) return [];
    const highSide = series ? series.net === a : !nets[0]!.ground;
    const end = series?.r.nodes.find((n) => n !== series.net);
    const ret = highSide ? k : a;
    if (rectifying) {
      if (nets.some((n) => n!.ground)) return [];
      nodes[a] = 'drive';
      nodes[k] = 'out';
      if (end) nodes[end] = '0';
      notes.push('串联支路阳极激励，阴极测量，独立负载返回端为局部参考');
    } else if (end && g.nets.find((n) => n.id === end)?.ground && !nets.some((n) => n!.ground)) {
      nodes[end] = '0';
      nodes[ret] = 'drive';
      nodes[series!.net] = 'out';
    } else {
      if (end && g.nets.find((n) => n.id === end)?.ground) return [];
      nodes[ret] = '0';
      nodes[highSide ? a : k] = 'out';
      if (end) nodes[end] = 'drive';
    }
    if (series) {
      connect(series.r, 'r1');
      if (options.loadOhms !== undefined) {
        lines.push('Rload out 0 ' + options.loadOhms);
        notes.push('用户并联负载 ' + options.loadOhms + ' Ω');
      }
    } else {
      lines.push((rectifying ? 'Rload out 0 ' : 'Rlimit drive out ') + (options.loadOhms ?? 1000));
      notes.push(
        (options.loadOhms === undefined ? '假设' : '用户') +
          (rectifying ? '阴极负载 ' : '串联限流 ') +
          (options.loadOhms ?? 1000) +
          ' Ω',
      );
    }
    const card =
      cached?.card ?? (led ? '.model dev D (IS=1e-20 N=2 RS=5)' : '.model dev D (IS=1e-14 N=1 RS=1)');
    lines.push('d1 ' + nodes[a] + ' ' + nodes[k] + ' dev', card);
    notes.push(cached?.source ?? '假设通用结模型 ' + card, '不验证击穿、浪涌、反向恢复或发光性能');
    push(
      'dc',
      '0',
      'Vdrive ' + -voltage + ' ' + voltage + ' ' + voltage / 100,
      'i(vdrive)',
      '正反扫，电流以流入激励源为正',
    );
    if (m.type === 'Diode' && series?.net === k && nodes[k] === 'out' && nodes[a] === 'drive')
      notes.push('用途未知，分别扫描直流反向偏置和交流输入，不推断端口用途');
    if (
      m.type === 'Rectifier' ||
      m.type === 'Reverse protection' ||
      (m.type === 'Diode' && series?.net === k && nodes[k] === 'out' && nodes[a] === 'drive')
    )
      push('tran', 'SIN(0 ' + voltage + ' 1000)', '1u 2m', 'v(out)', '假设 1 kHz 正弦，仅核对半波响应');
  } else {
    const [d, gate, s] = ns;
    if (nets[1]!.ground || nets[0]!.ground) return [];
    const sign = kind === 'PNP' || kind === 'PMOS' ? -1 : 1;
    nodes[s] = '0';
    nodes[d] = 'out';
    nodes[gate] = 'ctrl';
    notes.push('以源极或发射极为局部参考，假设静态偏置 ' + sign * voltage + ' V');
    const series = resistor(gate).filter((r) => !r.nodes.includes(s) && !r.nodes.includes(d));
    const loads = resistor(d).filter((r) => !r.nodes.includes(s) && !r.nodes.includes(gate));
    const use = (rs: GraphPart[], node: string, to: string, id: string, fallback: number) => {
      const r = rs[0],
        end = r?.nodes.find((n) => n !== node);
      if (rs.length === 1 && end && !nodes[end] && !g.nets.find((n) => n.id === end)?.ground) {
        nodes[end] = to;
        connect(r, id);
      } else {
        lines.push(id + ' ' + to + ' ' + nodes[node] + ' ' + fallback);
        notes.push('假设 ' + id + ' ' + fallback + ' Ω');
      }
    };
    use(series, gate, 'drive', 'rdrive', mos ? 100 : 10000);
    if (options.loadOhms !== undefined) {
      lines.push('Rload bus out ' + options.loadOhms);
      notes.push('用户负载 ' + options.loadOhms + ' Ω');
    } else use(loads, d, 'bus', 'rload', 1000);
    // Static subset from the Diodes table. The selected gain bin is
    // unspecified by this card, so keep this a hypothesis.
    const family = !cached && kind === 'PNP' && /^MMBT5401(?:\(|$)/i.test(p.partNumber ?? '');
    if (family) notes.push('Diodes MMBT5401 静态参数子集 · github.com/peteut/spice-models · 未验证增益分档');
    const card =
      cached?.card ??
      (family
        ? '.model dev PNP (IS=6e-14 BF=130 VAF=360 ISE=6e-14 NE=1.5 BR=6.5 VAR=37 RC=0.08 RB=1 RE=0.25)'
        : '.model dev ' + kind + (mos ? ' (LEVEL=1 VTO=' + sign * 2 + ' KP=0.02)' : ' (BF=100 IS=1e-15)'));
    lines.push('Vbus bus 0 ' + sign * voltage, device + ' out ctrl 0 ' + (mos ? '0 ' : '') + 'dev', card);
    notes.push(cached?.source ?? '假设通用静态模型 ' + card, '不验证驱动速度、热耗、耐压和安全工作区');
    push('dc', '0', 'Vdrive 0 ' + sign * voltage + ' ' + (sign * voltage) / 100, 'v(out)', '控制端扫描');
    push(
      'tran',
      'PULSE(0 ' + sign * voltage + ' 1u 100n 100n 50u 100u)',
      '100n 200u',
      'v(out)',
      '假设 10 kHz PWM，50% 占空比',
    );
  }
  return jobs;
}

