// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';

const kind = 'Debug pad loading';
const wch = 'https://www.hestore.hu/prod_getfile.php?id=17115';
const micro =
  'https://ww1.microchip.com/downloads/en/DeviceDoc/ATtiny1614-1616-1617-Auto-DataSheet-DS40002021C.pdf#page=18';
function path(g: UniversalGraph, p: GraphPart) {
  if (!p.fitted || p.issues.length) return;
  const pin = (q: GraphPart, i: number, re: RegExp) =>
    q.endpoints.find((e) => e.number === String(i) && re.test(e.name ?? ''))?.node;
  const avr =
    p.partNumber === 'ATTINY1616-MNR' &&
    p.footprint === 'QFN-20-EP(3x3)' &&
    /^MICROCHIP/i.test(p.manufacturer ?? '');
  const ch = /^CH32V203F8U6?$/.test(p.partNumber ?? '') && p.footprint === 'QFN20_3x3';
  if (!avr && !ch) return;
  const ground = pin(p, avr ? 3 : 0, /^GND$/),
    rail = pin(p, avr ? 4 : 19, /^VDD$/);
  const lines = avr
    ? [pin(p, 19, /^PA0\/RESET#?\/UPDI$/)]
    : [pin(p, 16, /^PA13\/SWD\//), pin(p, 17, /^PA14\/SWC\//)];
  if (
    !ground ||
    !rail ||
    !lines.every(Boolean) ||
    new Set([...lines, ground, rail]).size !== lines.length + 2 ||
    !g.nets.some((n) => n.id === ground && n.ground) ||
    g.nets.some((n) => n.ground && (lines.includes(n.id) || rail === n.id))
  )
    return;
  const contacts: GraphPart[] = [];
  for (const n of lines) {
    const ends = g.parts.filter((q) => q !== p && q.fitted && q.nodes.includes(n!));
    if (ends.some((q) => q.issues.length) || p.endpoints.filter((e) => e.node === n).length !== 1) return;
    if (avr) {
      const jack = ends.find(
        (q) =>
          q.kind === 'Connector' &&
          q.partNumber === 'SM03B-SRSS-TB(LF)(SN)' &&
          pin(q, 1, /^1$/) === n &&
          pin(q, 2, /^2$/) === ground &&
          pin(q, 3, /^3$/) === rail,
      );
      const header = ends.find(
        (q) =>
          q.kind === 'Connector' &&
          q.partNumber === 'PZ254V-11-08P' &&
          q.endpoints.length === 8 &&
          q.endpoints.filter((e) => e.node === n).length === 1,
      );
      if (!jack || !header || ends.length !== 2) return;
      contacts.push(jack, header);
    } else {
      if (ends.length !== 1 || ends[0].kind !== 'Test point' || ends[0].endpoints.length !== 1) return;
      contacts.push(ends[0]);
    }
  }
  if (new Set(contacts).size !== contacts.length) return;
  return { ground, rail, lines: lines as string[], avr, contacts, url: avr ? micro : wch };
}

const seriesKind = 'Series ADC input';

function seriesPath(g: UniversalGraph, r: GraphPart) {
  if (!r.fitted || r.kind !== 'R' || r.issues.length || !Number.isFinite(r.si) || !(r.si! > 0) ||
      r.endpoints.length !== 2 || r.nodes.length !== 2 || r.nodes[0] === r.nodes[1]) return;
  const nets = r.nodes.map((node) => g.nets.find((n) => n.id === node && node && !n.ground));
  const source = nets.find((n) => n?.pins.length === 1 && /(?:^|[_-])(?:AIN|INPUT)\d*$/i.test(n.name));
  const sink = nets.find((n) => n?.pins.length === 2);
  if (!source || !sink || source.pins[0].ref !== r.id || !sink.members.includes(r.id)) return;
  const pad = sink.pins.find((e) => e.ref !== r.id && /(?:^|\/)ADC\d+(?:\/|$)/i.test(e.name ?? ''));
  const chip = pad && g.parts.find((q) => q.id === pad.ref && q.fitted && !q.issues.length && q.kind === 'MCU');
  if (!chip || !pad) return;
  const ground = chip.endpoints.find((e) => /^(GND|VSS|VSSA)$/.test(e.name ?? '') &&
    g.nets.some((n) => n.id === e.node && n.ground))?.node;
  if (!ground) return;
  return {source:source.id, sink:sink.id, ground, chip, pad};
}

export function augmentProbe(g: UniversalGraph) {

  for (const p of g.parts) {
    const t = path(g, p);
    if (!t || g.modules.some((m) => m.type === kind && m.refs[0] === p.id)) continue;
    if (p.kind === 'Unknown') p.kind = 'MCU';
    g.modules.push({
      id: 'dbg' + g.modules.length,
      type: kind,
      refs: [p.id, ...t.contacts.map((c) => c.id)],
      inputs: t.lines,
      outputs: [],
      ground: t.ground,
      nets: [...t.lines, t.ground, t.rail],
      evidence: [t.url],
      parameters: {},
      controls: [],
      shared: [],
      dependencies: [],
      simulatable: false,
      confidence: 0.6,
      feedback: false,
      missing: ['仅测输入端口负载，未验证调试模式、芯片门限、协议及固件'],
    });
  }
  for (const r of g.parts) {
    const t = seriesPath(g, r);
    if (!t || g.modules.some((m) => m.type === seriesKind && m.refs.includes(r.id))) continue;
    g.modules.push({
      id: 'adc' + g.modules.length, type: seriesKind, refs: [r.id, t.chip.id],
      inputs: [t.source], outputs: [t.sink], ground: t.ground, nets: [t.source,t.sink,t.ground],
      evidence: [t.pad.name ?? 'ADC'], parameters: {}, controls: [], shared: [], dependencies: [],
      simulatable: false, confidence: 0.6, feedback: false,
      missing: ['单端网络未见实际信号源，ADC 配置和采样保持参数未知'],
    });
  }
}

export function probeBench(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type === seriesKind) {
    const r = g.parts.find((q) => q.id === m.refs[0]);
    const t = r && seriesPath(g, r);
    if (!r || !t || m.refs.length !== 2 || t.chip.id !== m.refs[1] || m.inputs[0] !== t.source ||
        m.outputs[0] !== t.sink || m.ground !== t.ground) return [];
    return [5,20,100].map((cap) => ({
      moduleId: m.id, mode: 'tran', diagnostic: true, refs: m.refs,
      scenario: 'ADC 串阻输入 · ' + cap + ' pF',
      devices: {[r.id]: 'Rseries',[t.chip.id]: 'Cpad'},
      nodes: {[t.source]: 'src',[t.sink]: 'pad',[t.ground]: '0'},
      probe: 'v(pad)',
      netlist: ['Input loading sensitivity','Vdrive src 0 PULSE(0 1 100n 1n 1n 6u 15u)',
        'Rseries src pad '+r.si, 'Cpad pad 0 '+cap+'p',
        '.save v(src) v(pad) i(vdrive) @rseries[i]', '.options filetype=ascii', '.tran 2n 12u', '.end', ''].join('\n'),
      assumption: t.source + ' 仅连接串阻，外加 1 V 理想阶跃；' + t.chip.id + '.' + t.pad.name +
        ' 假定输入电容 ' + cap + ' pF。仅诊断输入建立时间，未证实信号源、引脚模式和 ADC 精度。',
    }));
  }
  if (m.type !== kind) return [];
  const p = g.parts.find((q) => q.id === m.refs[0]);
  const t = p && path(g, p);
  if (
    !p ||
    !t ||
    m.refs.length !== t.contacts.length + 1 ||
    t.contacts.some((c, i) => c.id !== m.refs[i + 1]) ||
    m.ground !== t.ground ||
    m.inputs.join('|') !== t.lines.join('|')
  )
    return [];
  const v = opts.voltage ?? 3.3,
    load = opts.loadOhms ?? 1e7;
  if (
    !Number.isFinite(v) ||
    v < (t.avr ? 1.8 : 3) ||
    v > (t.avr ? 5.5 : 3.6) ||
    !Number.isFinite(load) ||
    load <= 0
  )
    throw Error('探头负载或假设工作电压无效');
  const r = t.avr ? 1000 : 50;
  const nodes: Record<string, string> = { [t.ground]: '0', [t.rail]: 'rail' };
  const devices: Record<string, string> = { [p.id]: 'xinput' };
  t.contacts.forEach((q, i) => (devices[q.id] = 'rcontact' + i));
  return [2, 15, 100].map((cap) => {
    const net = ['Debug input sensitivity', 'Vdd rail 0 ' + v];
    const pins = t.lines.map((n, i) => {
      const pin = 'pin' + i;
      nodes[n] = pin;
      const probe = t.avr ? 'tip' : 'touch' + i;
      net.push(
        'Vgate' + i + ' g' + i + ' 0 PULSE(0 1 ' + (100 + 100 * i) + 'n 1n 1n 500n 2u)',
        'Edrive' + i + ' src' + i + ' 0 g' + i + ' 0 ' + v,
        'Rdrive' + i + ' src' + i + ' touch' + i + ' ' + r,
        'Rcontact' + i + ' touch' + i + ' ' + pin + ' 0.1',
        'Ctip' + i + ' ' + probe + ' 0 ' + cap + 'p',
        'Rtip' + i + ' ' + probe + ' 0 ' + load,
      );
      if (t.avr) net.push('Rcontact1 pin0 tip 0.1');
      return pin;
    });
    const ports = pins.join(' ');
    net.push('Xinput ' + ports + ' rail 0 port', '.subckt port ' + ports + ' vssupply ret');
    pins.forEach((pin, i) =>
      net.push(
        'Cpad' + i + ' ' + pin + ' ret 5p',
        'Rleak' + i + ' ' + pin + ' ret 1e9',
        'Cup' + i + ' ' + pin + ' vssupply 1p',
      ),
    );
    net.push(
      '.ends',
      '.save v(rail) ' + pins.map((n) => 'v(' + n + ')').join(' '),
      '.options filetype=ascii',
      '.tran 0.2n 1.3u',
      '.end',
      '',
    );
    return {
      moduleId: m.id,
      mode: 'tran',
      diagnostic: true,
      scenario: (t.avr ? 'UPDI' : 'SWD') + ' 探头 ' + cap + ' pF',
      refs: m.refs,
      devices,
      nodes,
      probe: 'v(pin0)',
      netlist: net.join('\n'),
      assumption:
        t.url +
        ' · ' +
        (t.avr
          ? '三针座激励，八针排针并接测量，VCC 未标电压。'
          : '按 F8U6 对应脚核对，料号尾码未确认，两测试点各接激励及探头。') +
        '假定外部共地、' +
        v +
        ' V，源阻 ' +
        r +
        ' Ω，接触 0.1 Ω，输入 6 pF，探头 ' +
        load +
        ' Ω 并联 ' +
        cap +
        ' pF。仅比较负载和电平，不推断调试响应。',
    };
  });
}

export function probeLevels(job: SimulationJob, plot: Plot) {
  if (!job.scenario?.match(/^(UPDI|SWD) 探头 /) || plot.warnings.length) return;
  const v = plot.traces.find((t) => t.name === 'v(rail)')?.y[0];
  if (!v || !Number.isFinite(v) || v <= 0) return;
  const rows = [];
  for (let i = 0; i < (job.scenario.startsWith('SWD') ? 2 : 1); i++) {
    const y = plot.traces.find((t) => t.name === 'v(pin' + i + ')')?.y;
    if (!y) return;
    const start = (100 + i * 100) * 1e-9;
    const sample = (dt: number) => y[plot.x.findIndex((x) => x >= start + dt)];
    const high = sample(450e-9),
      low = sample(950e-9);
    if (!Number.isFinite(high + low)) return;
    const crossing = (f: number) => plot.x.find((x, k) => x >= start && x < start + 500e-9 && y[k] >= f * v);
    const a = crossing(0.3),
      b = crossing(0.7);
    rows.push({ high, low, rise: a && b ? b - a : undefined, settled: low < 0.3 * v && high > 0.7 * v });
  }
  return rows;
}
