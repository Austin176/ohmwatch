// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { portBench } from './portBench.ts';
import { deck } from './spice.ts';

// HJC 1N4148W Rev 2 p.2. Fit the 1 and 10 mA maximum Vf points with
// assumed 1.30 ohm series resistance. This is a DC corner, not a typical curve.
const source =
  'https://datasheet.lcsc.com/datasheet/pdf/5f1d9aafe4d1215d83e688f367810bbd.pdf?productCode=C7420318';
const model = '.model rect D(IS=2.73689n N=2.15427 RS=1.30)';
function node(p: GraphPart, role: string) {
  const pins = p.endpoints.filter((e) => e.role === role);
  return pins.length === 1 ? pins[0].node : '';
}
type Branch = { key: GraphPart; diode: GraphPart; row: string; col: string; mid: string };
function branches(g: UniversalGraph, m: GraphModule) {
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const keys = new Map<string, Branch>();
  const owner = new Map<string, Branch>();
  for (const mod of g.modules) {
    if (mod.type !== 'Digital chain' || mod.ground !== m.ground) continue;
    const key = parts.get(mod.refs[0]);
    if (
      !key?.fitted ||
      key.issues.length ||
      !/KAILH|键轴|key\s*switch/i.test([key.partNumber, key.description, key.displayName].join(' '))
    )
      continue;
    const mid = node(key, 'IN'),
      row = node(key, 'OUT');
    const ids = nets.get(mid)?.members;
    if (ids?.length !== 2) continue;
    const diode = parts.get(ids.find((id) => id !== key.id) ?? '');
    if (
      !diode?.fitted ||
      diode.issues.length ||
      diode.kind !== 'Diode' ||
      diode.endpoints.length !== 2 ||
      diode.partNumber !== '1N4148W' ||
      diode.lcscId !== 'C7420318' ||
      diode.footprint !== 'SOD-123' ||
      !/^R\+O\b/i.test(diode.manufacturer ?? '') ||
      node(diode, 'K') !== mid ||
      !diode.endpoints.every((e) => e.number === (e.role === 'A' ? '1' : '2'))
    )
      continue;
    const col = node(diode, 'A');
    if (
      ![mid, row, col].every(
        (n) =>
          n && nets.has(n) && !nets.get(n)?.ground && !mod.inputs.includes(n) && !mod.outputs.includes(n),
      ) ||
      new Set([mid, row, col]).size !== 3
    )
      continue;
    const branch = { key, diode, row, col, mid };
    keys.set(key.id, branch);
    owner.set(diode.id, branch);
  }
  const start = keys.get(m.refs[0]);
  if (!start) return [];
  // Only include the connected matrix, requiring a common controller with
  // exactly one GPIO pin per line. Reject partial branches or other loads.
  let controller: string | undefined;
  const found = new Set([start]);
  const seen = new Set<string>();
  for (const branch of found) {
    for (const side of ['row', 'col'] as const) {
      const n = branch[side];
      if (seen.has(n)) continue;
      seen.add(n);
      const pins = nets.get(n)!.pins;
      const gpio = pins.filter((e) => /^(GPIO|IO)\d+$/.test(e.role));
      if (gpio.length !== 1 || !parts.get(gpio[0].ref)?.fitted) return [];
      controller ??= gpio[0].ref;
      if (controller !== gpio[0].ref) return [];
      for (const e of pins) {
        if (e === gpio[0]) continue;
        const next = (side === 'row' ? keys : owner).get(e.ref);
        if (!next || next[side] !== n) return [];
        found.add(next);
      }
    }
  }
  const all = [...found];
  if (
    !controller ||
    !parts.get(controller)?.nodes.includes(m.ground!) ||
    all.length > 64 ||
    new Set(all.map((b) => JSON.stringify([b.row, b.col]))).size !== all.length ||
    new Set(all.map((b) => b.row)).size < 2 ||
    new Set(all.map((b) => b.col)).size < 2
  )
    return [];
  return all;
}
export function functionalBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type === 'BTL audio') return audioBench(g, m, cfg);
  if (m.type === 'Logic gate') return logicJobs(g, m, cfg);
  if (m.type !== 'Digital chain' || !m.ground) return [];
  const all = branches(g, m);
  if (!all.length) return [];
  const first = all[0],
    v = cfg.voltage ?? 3.3,
    pull = cfg.loadOhms ?? 10000;
  if (!(v > 0 && v <= 5.5 && pull >= 1000 && pull <= 100000)) return [];
  const jobs = portBench(g, m, cfg);
  const rows = [...new Set(all.map((b) => b.row))],
    cols = [...new Set(all.map((b) => b.col))];
  for (const state of ['全释放', '单键按下', '同列异行按下', '全键按下']) {
    const nodes: Record<string, string> = Object.create(null),
      devices: Record<string, string> = Object.create(null);
    nodes[m.ground] = '0';
    const lines = ['Vdd rail 0 ' + v, model];
    rows.forEach((n, i) => {
      nodes[n] = 'row' + i;
      lines.push('Rdrive' + i + ' ' + nodes[n] + ' ' + (n === first.row ? '0' : 'rail') + ' 20');
    });
    cols.forEach((n, i) => {
      nodes[n] = 'col' + i;
      lines.push('Rpull' + i + ' ' + nodes[n] + ' rail ' + pull);
    });
    all.forEach((b, i) => {
      const on =
        state === '全键按下' ||
        (state === '单键按下' && b === first) ||
        (state === '同列异行按下' && b.col === first.col && b.row !== first.row);
      nodes[b.mid] = 'tap' + i;
      devices[b.key.id] = 'rkey' + i;
      devices[b.diode.id] = 'dkey' + i;
      lines.push(
        'dkey' + i + ' ' + nodes[b.col] + ' ' + nodes[b.mid] + ' rect',
        'rkey' + i + ' ' + nodes[b.mid] + ' ' + nodes[b.row] + ' ' + (on ? '0.1' : '1e10'),
      );
    });
    if (state === '同列异行按下' && !all.some((b) => b.col === first.col && b.row !== first.row)) continue;
    jobs.push({
      moduleId: m.id,
      mode: 'op',
      scenario: '矩阵 · ' + state,
      refs: all.flatMap((b) => [b.key.id, b.diode.id]),
      nodes,
      devices,
      probe: 'v(' + nodes[first.col] + ')',
      netlist: deck(lines.join('\n'), 'op', ''),
      assumption: [
        state,
        first.key.id + ' · ' + first.row + ' 行拉低，其余行拉高，读取 ' + first.col,
        all.length +
          ' 个原图触点及隔离二极管联合直流等效，假设 GPIO 20 Ω、触点 0.1 Ω/10 GΩ，供电 ' +
          v +
          ' V，上拉 ' +
          pull +
          ' Ω',
        '1N4148W 按 1/10 mA 最大正向压降拟合，低电流外推，未验证实际固件、灯珠、抖动及温度。' + source,
      ].join(' · '),
    });
  }
  return jobs;
}
export function augmentLogic(g: UniversalGraph) {
  addLogic(g);
  addAudio(g);
}
type Family = {
  part: string;
  vendor: RegExp;
  pkg: string;
  pins: string;
  mode: 'AND' | 'OE' | 'OE#';
  channels: number[][];
  source: string;
};
const families: Family[] = [
  {
    part: 'SN74LVC1G08DBVR',
    vendor: /^(TI\b|Texas Instruments\b)/i,
    pkg: 'SOT-23-5',
    pins: 'A B GND Y VCC',
    mode: 'AND',
    channels: [[1, 2, 4]],
    source: 'https://www.ti.com/product/SN74LVC1G08',
  },
  {
    part: 'SN74LVC1G126DBVR',
    vendor: /^(TI\b|Texas Instruments\b)/i,
    pkg: 'SOT-23-5',
    pins: 'OE A GND Y VCC',
    mode: 'OE',
    channels: [[1, 2, 4]],
    source: 'https://www.ti.com/lit/ds/symlink/sn74lvc1g126.pdf',
  },
  {
    part: 'SN74LVC1G125DBVR-TP',
    vendor: /^TECH PUBLIC\b/i,
    pkg: 'SOT-23-5',
    pins: 'G# INA GND OUTY VCC',
    mode: 'OE#',
    channels: [[1, 2, 4]],
    source: 'https://jlcpcb.com/partdetail/TECHPUBLIC-SN74LVC1G125DBVRTP/C3040625',
  },
  {
    part: 'SN74LVC2G125DCUR',
    vendor: /^(TI\b|Texas Instruments\b)/i,
    pkg: 'VSSOP-8',
    pins: '1OE# 1A 2Y GND 2A 1Y 2OE# VCC',
    mode: 'OE#',
    channels: [
      [1, 2, 6],
      [7, 5, 3],
    ],
    source: 'https://www.ti.com/lit/ds/symlink/sn74lvc2g125.pdf',
  },
  {
    part: '74HC126D',
    vendor: /^TOSHIBA\b/i,
    pkg: 'SOIC-14',
    pins: '1G 1A 1Y 2G 2A 2Y GND 3Y 3A 3G 4Y 4A 4G VCC',
    mode: 'OE',
    channels: [
      [1, 2, 3],
      [4, 5, 6],
      [10, 9, 8],
      [13, 12, 11],
    ],
    source:
      'https://toshiba.semicon-storage.com/info/74HC126D_datasheet_en_20160804.pdf?did=37028&prodName=74HC126D',
  },
];
function logicPins(p: GraphPart) {
  const f = families.find(
    (t) =>
      t.part === p.partNumber?.toUpperCase() && t.vendor.test(p.manufacturer ?? '') && t.pkg === p.footprint,
  );
  if (!f || !p.fitted || p.issues.length) return;
  const pins = f.pins.split(' '),
    physical = pins.map(
      (name, i) =>
        p.endpoints.find((e) => e.number === String(i + 1) && e.name?.toUpperCase() === name)?.node ?? '',
    );
  if (physical.length !== p.endpoints.length || physical.some((n) => !n)) return;
  const vcc = physical[pins.indexOf('VCC')],
    gnd = physical[pins.indexOf('GND')];
  if (vcc === gnd) return;
  const signals = f.channels.map((c) => c.map((n) => physical[n - 1]));
  const inputs = [...new Set(signals.flatMap(([a, b]) => [a, b]).filter((n) => n !== gnd && n !== vcc))];
  const outputs: string[] = [];
  for (const [en, , y] of signals) {
    if (y === vcc || y === gnd) {
      if ((f.mode === 'OE' && en === gnd) || (f.mode === 'OE#' && en === vcc)) continue;
      return;
    }
    if (outputs.includes(y) || inputs.includes(y)) return;
    outputs.push(y);
  }
  if (!outputs.length || inputs.length > 5) return;
  return { f, gnd, vcc, inputs, outputs, physical, pins };
}
function addLogic(g: UniversalGraph) {
  const used = new Set(g.modules.map((m) => m.id));
  let id = g.modules.length;
  for (const p of g.parts) {
    const q = logicPins(p);
    if (!q || g.modules.some((m) => m.type === 'Logic gate' && m.refs[0] === p.id)) continue;
    const { f, gnd, vcc, inputs, outputs } = q;
    if (
      !g.nets.some((n) => n.id === gnd && n.ground) ||
      g.nets.some((n) => n.ground && n.id !== gnd && p.nodes.includes(n.id))
    )
      continue;
    while (used.has('m' + id)) id++;
    g.modules.push({
      id: 'm' + id++,
      type: 'Logic gate',
      refs: [p.id],
      inputs,
      outputs,
      ground: gnd,
      controls: [vcc],
      parameters: { channels: f.channels.length },
      shared: [],
      dependencies: [],
      feedback: false,
      nets: p.nodes,
      confidence: 0.9,
      evidence: [f.part + ' · ' + f.mode + ' · ' + f.source],
      missing: ['仅板上可达静态逻辑组合，未验证动态时序和实际负载'],
      simulatable: false,
    });
    if (p.kind === 'Unknown') p.kind = 'Logic gate';
  }
}
function logicJobs(g: UniversalGraph, m: GraphModule, cfg: { voltage?: number; loadOhms?: number }) {
  const p = g.parts.find((t) => t.id === m.refs[0]);
  if (!p) return [];
  const q = logicPins(p);
  if (!q) return [];
  const { f, gnd, vcc, inputs, outputs, physical, pins } = q;
  const v = cfg.voltage ?? 3.3,
    r = cfg.loadOhms ?? 10000;
  if (!(v >= 2 && v <= 5.5 && r >= 1000 && r <= 100000)) return [];
  const nodes: Record<string, string> = Object.create(null);
  nodes[gnd] = '0';
  nodes[vcc] = 'rail';
  inputs.forEach((n, i) => (nodes[n] = 'in' + i));
  outputs.forEach((n, i) => (nodes[n] = 'out' + i));
  const supply = 'p' + (pins.indexOf('VCC') + 1),
    ground = 'p' + (pins.indexOf('GND') + 1);
  const body = [
    '.subckt gate ' + physical.map((_, i) => 'p' + (i + 1)).join(' '),
    '.model contact SW(Ron=10 Roff=1e10 Vt=' + v / 2 + ' Vh=0.01)',
  ];
  // Explicit switch networks conserve supply current and float the output
  // when disabled. Input combinations are applied externally at physical pins.
  for (const [i, [a, b, y]] of f.channels.entries()) {
    const enable = f.mode === 'OE#' ? supply + ' p' + a : 'p' + a + ' ' + ground;
    body.push(
      'Sh' + i + ' ' + supply + ' u' + i + ' p' + b + ' ' + ground + ' contact',
      'Se' + i + ' u' + i + ' p' + y + ' ' + enable + ' contact',
    );
    if (f.mode === 'AND')
      body.push(
        'Sl' + i + ' p' + y + ' ' + ground + ' ' + supply + ' p' + a + ' contact',
        'Sm' + i + ' p' + y + ' ' + ground + ' ' + supply + ' p' + b + ' contact',
      );
    else
      body.push(
        'Sl' + i + ' d' + i + ' ' + ground + ' ' + supply + ' p' + b + ' contact',
        'Sm' + i + ' p' + y + ' d' + i + ' ' + enable + ' contact',
      );
  }
  if (/^SN74LVC1G(?:08|126)DBVR$/.test(f.part)) {
    // Internal low-pass delay is fitted for the 15 pF test. Preserve static pin order.
    for (let i=2;i<body.length;i++) body[i]=body[i].replace(/\bp([12])\b/g,'sense$1');
    for (const k of [1,2]) body.push('Rin'+k+' p'+k+' sense'+k+' 560','Cin'+k+' sense'+k+' '+ground+' 4p');
  }
  body.push('.ends gate');
  const jobs: SimulationJob[] = [];
  for (let mask = 0; mask < 2 ** inputs.length; mask++)
    for (const up of [false, true]) {
      const states = inputs.map((_, i) => (mask >> i) & 1);
      const scenario = '逻辑 ' + states.join('') + (up ? ' 上拉' : ' 下拉');
      const netlist = [
        'Logic truth table',
        'Vdd rail 0 ' + v,
        ...states.map((b, i) => 'V' + i + ' in' + i + ' 0 ' + b * v),
        ...outputs.map((_, i) => 'Rload' + i + ' out' + i + (up ? ' rail ' : ' 0 ') + r),
        'Xgate ' + physical.map((n) => nodes[n]).join(' ') + ' gate',
        ...body,
        '.options filetype=ascii',
        '.op',
        '.end',
        '',
      ].join('\n');
      jobs.push({
        moduleId: m.id,
        mode: 'op',
        scenario,
        netlist,
        refs: [p.id],
        devices: { [p.id]: 'xgate' },
        nodes,
        probe: 'v(out0)',
        assumption: [
          f.mode + ' 输入位序 ' + inputs.join(', '),
          scenario,
          '按原始脚序和固定电平，隔离静态真值表，假设 ' +
            v +
            ' V、每开关 10 Ω/10 GΩ、负载 ' +
            r +
            ' Ω，未验证时序、驱动极限或整板行为',
          f.source,
        ].join(' · '),
      });
    }
  return jobs;
}

const ampSource = 'https://www.diodes.com/datasheet/download/PAM8406.pdf';
function pamChannel(g: UniversalGraph, p: GraphPart, right: boolean) {
  if (
    p.partNumber !== 'PAM8406DR' ||
    !/^DIODES\b/i.test(p.manufacturer ?? '') ||
    p.footprint !== 'SOIC-16' ||
    !p.fitted ||
    p.issues.length
  )
    return;
  const names =
    '+OUT_L PGNDL -OUT_L PVDDL MUTE# VDD INL VREF MODE INR GND SHDN# PVDDR -OUT_R PGNDR +OUT_R'.split(' ');
  const ns = names.map(
    (name, i) => p.endpoints.find((e) => e.name === name && e.number === String(i + 1))?.node ?? '',
  );
  if (p.endpoints.length !== 16 || ns.some((n) => !n)) return;
  const supply = ns[3],
    ground = ns[10],
    analog = ns[5],
    reference = ns[7],
    input = ns[right ? 9 : 6],
    positive = ns[right ? 15 : 0],
    negative = ns[right ? 13 : 2];
  if (
    ns[12] !== supply ||
    ns[1] !== ground ||
    ns[14] !== ground ||
    !g.nets.some((n) => n.id === ground && n.ground)
  )
    return;
  const branches = g.parts.filter((t) => t.fitted && t.nodes.length === 2 && !t.issues.length);
  const other = (t: GraphPart, n: string) => t.nodes.find((s) => s !== n) ?? '';
  function single(a: string, accept: (t: GraphPart) => boolean) {
    const candidates = branches.filter((t) => t.nodes.includes(a) && accept(t));
    return candidates.length === 1 ? candidates[0] : undefined;
  }
  const dcr = (t: GraphPart) => Number(/DCR\)[:：]\s*([\d.]+)mΩ/i.exec(t.description ?? '')?.[1]) / 1000;
  const bead = (n: string) => single(n, (t) => dcr(t) > 0 && /阻抗@频率/.test(t.description ?? ''));
  const link = (n: string) => single(n, (t) => t.kind === 'R' && t.si === 0 && t.nodes.includes(supply));
  const mute = link(ns[4]),
    enable = link(ns[11]),
    mode = link(ns[8]),
    fb = bead(analog),
    plus = bead(positive),
    minus = bead(negative);
  const series = single(input, (t) => t.kind === 'R' && !!t.si && t.si > 0);
  if (!mute || !enable || !mode || !fb || !plus || !minus || !series || !fb.nodes.includes(supply)) return;
  const mid = other(series, input),
    couple = single(mid, (t) => t.kind === 'C' && !!t.si && t.si > 0 && !t.nodes.includes(ground));
  if (!couple) return;
  const src = other(couple, mid),
    op = other(plus, positive),
    om = other(minus, negative);
  const pinNets = [
    supply,
    ground,
    analog,
    reference,
    input,
    positive,
    negative,
    ns[4],
    ns[11],
    ns[8],
    mid,
    src,
    op,
    om,
  ];
  if (
    pinNets.some((n) => !n) ||
    new Set(pinNets).size !== pinNets.length ||
    g.nets.some((n) => n.ground && n.id !== ground && pinNets.includes(n.id))
  )
    return;
  const caps = branches.filter(
    (t) =>
      t.kind === 'C' &&
      t.si &&
      t.si > 0 &&
      t.nodes.includes(ground) &&
      [analog, reference, op, om].includes(other(t, ground)),
  );
  const terminals = g.parts.filter(t=>t.fitted && !t.issues.length && t.kind==='Connector' &&
    t.nodes.length===2 && t.nodes.includes(op) && t.nodes.includes(om) &&
    t.endpoints.every(e=>!/^(NC|SHIELD|MP|CASE|TAB)/.test(e.role)));
  const socket = terminals.length===1 ? terminals : [];
  const refs = [p, mute, enable, mode, fb, plus, minus, series, couple, ...caps,...socket].map((t) => t.id);
  if (new Set(refs).size !== refs.length) return;
  for (const n of [input, mid, positive, negative, analog, reference, ns[4], ns[11], ns[8]]) {
    if (g.nets.find((t) => t.id === n)?.members.some((id) => !refs.includes(id))) return;
  }
  const nodes: Record<string, string> = Object.create(null);
  const aliases = 'rail 0 analog bias input plus minus mute enable mode mid src op om'.split(' ');
  pinNets.forEach((n, i) => (nodes[n] = aliases[i]));
  const devices: Record<string, string> = Object.create(null);
  const labels = [
    'xamp',
    'vmute',
    'venable',
    'vmode',
    'rsupply',
    'rplus',
    'rminus',
    'rin',
    'cin',
    ...caps.map((_, i) => 'cb' + i),
    ...socket.map(()=>'rjackp'),
  ];
  refs.forEach((id, i) => (devices[id] = labels[i]));
  const lines = [
    'vmute rail mute 0',
    'venable rail enable 0',
    'vmode rail mode 0',
    'rsupply rail analog ' + dcr(fb),
    'rplus plus op ' + dcr(plus),
    'rminus minus om ' + dcr(minus),
    ...(socket.length ? ['rjackp op speakerp 0.05','rjackn om speakern 0.05'] : []),
    'rin mid input ' + series.si,
    'cin src mid ' + couple.si,
    ...caps.map((t, i) => 'cb' + i + ' ' + nodes[other(t, ground)] + ' 0 ' + t.si),
  ];
  return {
    refs,
    nodes,
    devices,
    lines,
    src,
    op,
    om,
    ground,
    supply,
    pinNets,
    controls: [ns[4], ns[11], ns[8]],
    resistance: series.si!,
    capacitance: couple.si!,
  };
}
function addAudio(g: UniversalGraph) {
  const used = new Set(g.modules.map((m) => m.id));
  let id = g.modules.length;
  for (const p of g.parts)
    for (const right of [false, true]) {
      const q = pamChannel(g, p, right);
      if (!q) continue;
      if (g.modules.some((m) => m.type === 'BTL audio' && m.refs[0] === p.id && m.outputs[0] === q.op))
        continue;
      while (used.has('m' + id)) id++;
      g.modules.push({
        id: 'm' + id++,
        type: 'BTL audio',
        refs: q.refs,
        inputs: [q.src, q.supply],
        outputs: [q.op, q.om],
        ground: q.ground,
        controls: q.controls,
        parameters: {
          right: right ? 1 : 0,
          cutoffHz: 1 / (2 * Math.PI * (18000 + q.resistance) * q.capacitance),
        },
        shared: [],
        dependencies: [],
        feedback: false,
        nets: q.pinNets,
        confidence: 0.9,
        evidence: ['PAM8406DR · ' + ampSource],
        missing: ['单通道桥接小信号，不含调制和保护'],
        simulatable: false,
      });
      if (p.kind === 'Unknown') p.kind = 'BTL audio';
    }
}
function audioBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number; loadOhms?: number },
): SimulationJob[] {
  const p = g.parts.find((t) => t.id === m.refs[0]);
  if (!p) return [];
  const q = pamChannel(g, p, !!m.parameters.right);
  const load = cfg.loadOhms ?? 8;
  if (!q || (cfg.voltage ?? 5) !== 5 || !(load >= 2 && load <= 100000)) return [];
  const socket = Object.values(q.devices).includes('rjackp');
  const endpoints = socket ? 'speakerp speakern ' : 'op om ';
  // The published 5 V Class-D bias is total IC current. Use one channel
  // per isolated test; never sum the two channel bias results.
  const lines = [
    'BTL small signal',
    'Vdd rail 0 5',
    'Vsignal src 0 DC 0 AC 0.01',
    ...q.lines,
    'Rload ' + endpoints + load,
    'Ediff sense 0 ' + endpoints + '1',
    'Xamp rail analog bias enable mute mode input plus minus audio',
    '.subckt audio supply va ref en mu md sig yp ym',
    'Iidle va 0 0.01',
    'Eref ref 0 va 0 0.5',
    'Ri sig ref 18000',
    'Edrive drive 0 sig ref ' + 142000 / 18000,
    '.model pass SW(Ron=0.001 Roff=1e10 Vt=0.9 Vh=0.5)',
    'Senable drive a en 0 pass',
    'Smute a b mu 0 pass',
    'Smode b gain md 0 pass',
    'Rbias gain 0 1e6',
    'Eplus yp ref gain 0 1',
    'Eminus ym ref gain 0 -1',
    '.ends audio',
    '.options filetype=ascii',
  ];
  return (['op', 'ac'] as const).map((mode) => ({
    moduleId: m.id,
    refs: q.refs,
    nodes: q.nodes,
    devices: q.devices,
    mode,
    scenario: mode === 'op' ? '桥接静态偏置' : '桥接差分频响',
    probe: mode === 'op' ? 'i(vdd)' : 'v(sense)',
    assumption:
      (socket?'双针端子每触点假设 50 mΩ，差分探头在外部负载端。':'') +
      '5 V D 类 · 典型整片静态 10 mA 假设由模拟电源供给，零欧控制跳线理想，假设参考半电源。单通道 10 mV 小信号，Ri=18 kΩ、Rf=142 kΩ 增益上界，磁珠仅计原图 DCR，外接 ' +
      load +
      ' Ω。忽略输出级内阻、开关调制、效率及失真。' +
      ampSource,
    netlist: [...lines, mode === 'op' ? '.op' : '.ac dec 20 1 1e5', '.end', ''].join('\n'),
  }));
}

// Compare every reachable state under both pull directions with Boolean logic.
// A missing trace, an evicted plot or an interrupted queue cannot establish PASS.
export function verifyTruthTable(
  g: UniversalGraph,
  m: GraphModule,
  jobs: SimulationJob[],
  runs: { job: SimulationJob; plot?: import('./spice.ts').Plot; error?: string }[],
) {
  const p = g.parts.find((p) => p.id === m.refs[0]),
    q = p && logicPins(p);
  const group = jobs.filter((j) => j.moduleId === m.id && !j.diagnostic);
  const expected = q ? 2 ** q.inputs.length * 2 * q.outputs.length : 0;
  let passed = 0,
    failed = false;
  const states = new Set<string>();
  if (q)
    for (const j of group) {
      const r = runs.find((t) => t.job === j);
      if (r?.error) {
        failed = true;
        continue;
      }
      const plot = r?.plot;
      if (!plot || plot.warnings.length) continue;
      const val = (net: string) =>
        net === q.gnd ? 0 : (plot.traces.find((t) => t.name === 'v(' + j.nodes[net] + ')')?.y[0] ?? NaN);
      const rail = val(q.vcc);
      if (!Number.isFinite(rail) || rail <= 0) continue;
      const high = (n: number) => val(q.physical[n - 1]) > rail / 2;
      const up = j.scenario?.endsWith('上拉');
      if (up === undefined || !q.inputs.every((n) => Number.isFinite(val(n)))) continue;
      const state = q.inputs.map((n) => Number(val(n) > rail / 2)).join('') + String(up);
      if (states.has(state)) {
        failed = true;
        continue;
      }
      states.add(state);
      for (const [a, b, y] of q.f.channels) {
        const net = q.physical[y - 1];
        if (!q.outputs.includes(net)) continue;
        const want = q.f.mode === 'AND' ? high(a) && high(b) : high(a) === (q.f.mode === 'OE') ? high(b) : up;
        const v = val(net) / rail;
        if (Number.isFinite(v) && Math.abs(v - Number(want)) <= 0.05) passed++;
        else failed = true;
      }
    }
  return {
    id: m.id,
    ref: m.refs[0],
    passed,
    expected,
    status: failed ? 'FAIL' : expected && passed === expected ? 'PASS' : 'UNKNOWN',
  };
}
