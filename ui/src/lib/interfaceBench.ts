// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { LocalLibrary } from './boardModels.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const distinct = (items: string[]) => [...new Set(items.filter(Boolean))];
const busTypes = new Set([
  'UART',
  'CAN',
  'USB',
  'RS485',
  'SPI',
  'I2C',
  'Ethernet',
  'DDR',
  'DDR termination',
  'Crystal',
  'Reset',
  'Pull-up',
  'Boot strap',
]);
const passive = (p: GraphPart) => p.fitted && (p.kind === 'R' || p.kind === 'C');
const supplies = /^(VIN|VCC[AB]|VS\+|V\+|VDDQ|VDDIO|VDDR|VTT|VCCIO)$/;
const signature = (type: string, ns: string[]) => JSON.stringify([type, ns]);

// Run before the owner/producer index so that newly discovered ports and
// shared passives participate in dependency and feedback analysis.
export function enrichGraph(g: UniversalGraph): void {
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  const at = (n: string) => (nets.get(n)?.members ?? []).map((id) => parts.get(id)!).filter(passive);
  const isGround = (n: string) => !!nets.get(n)?.ground;
  const known = new Set(g.modules.map((m) => signature(m.type, m.inputs)));
  for (const p of g.parts) {
    if (!p.fitted || p.endpoints.length < 3 || passive(p)) continue;
    const roles = p.endpoints.filter((e) => e.node);
    const select = (re: RegExp) => distinct(roles.filter((e) => re.test(e.role)).map((e) => e.node));
    const grounds = distinct(p.nodes.filter(isGround));
    const ground = grounds.length === 1 ? grounds[0] : undefined;
    function add(type: string, inputs: string[], evidence: string, controls: string[] = []) {
      if (!inputs.length || inputs.some(isGround) || new Set(inputs).size !== inputs.length) return;
      const key = signature(type, inputs);
      if (known.has(key)) return;
      known.add(key);
      g.modules.push({
        id: 'm' + g.modules.length,
        type,
        refs: [p.id],
        inputs,
        outputs: [],
        controls,
        ground,
        nets: distinct([...inputs, ...controls, ...grounds]),
        evidence: [evidence],
        confidence: 0.7,
        missing: ['仅端口候选，缺少芯片及传输线模型'],
        shared: [],
        dependencies: [],
        feedback: false,
        parameters: {},
        simulatable: false,
      });
    }
    // Match corresponding channel numbers on symbol pins, never on net names.
    for (const [type, pattern] of [
      ['USB', /^(USB\d*)D(P|\+|M|-)$/],
      ['Ethernet', /^((?:ETH|RGMII|MDI|PHY)(?:TX|RX|TD|RD)?\d*|TD|RD)(P|\+|M|N|-)$/],
      ['Crystal', /^([A-Z0-9]*?)(XIN|XOUT)$/],
      ['I2C', /^((?:IIC|I2C)\d*)(SCL|SDA)$/],
    ] as const) {
      const pairs = new Map<string, [Set<string>, Set<string>]>();
      for (const e of roles) {
        const hit = pattern.exec(e.role);
        if (!hit) continue;
        const row = pairs.get(hit[1]) ?? [new Set<string>(), new Set<string>()];
        row[/^(P|\+|XIN|SCL)$/.test(hit[2]) ? 0 : 1].add(e.node);
        pairs.set(hit[1], row);
      }
      for (const [name, [a, b]] of pairs)
        if (a.size === 1 && b.size === 1) add(type, [...a, ...b], name + ' 对应通道的成对功能引脚');
    }
    const dq = select(/^(DDR)?DQ\d+/),
      strobe = select(/^(DDR)?DQS/),
      rails = select(/^(VDDQ|VREFDQ|VREFCA|VTT)$/);
    if (dq.length >= 2 && strobe.length && rails.length) {
      add('DDR', [...strobe, ...dq], '数据、选通和供电或参考引脚共存', rails);
      for (const signal of [...strobe, ...dq]) {
        const terms = at(signal).filter(
          (t) =>
            t.kind === 'R' &&
            t.nodes.some(
              (n) =>
                n !== signal && nets.get(n)?.pins.some((e) => e.role === 'VTT' && parts.get(e.ref)?.fitted),
            ),
        );
        if (terms.length) add('DDR termination', [signal], '数据或选通端经外部电阻接 VTT', rails);
      }
    }
    for (const node of select(/^(BOOT|STRAP|MODESEL)\d*$/))
      if (at(node).some((t) => t.kind === 'R')) add('Boot strap', [node], '启动配置端带外接电阻');
    const a = select(/^VCCA$/),
      b = select(/^VCCB$/);
    if (a.length === 1 && b.length === 1 && select(/^A\d+$/).length && select(/^B\d+$/).length)
      add('Level shifter', [a[0], b[0]], '双电源域及 A/B 两侧信号端，方向未确定', select(/^(OE|DIR)$/));
    const reset = select(/^(RESETN|NRST#|RSTN|NRESET)$/);
    if (reset.length === 1) add('Reset', reset, '低有效复位端');
  }
  // Each bus is an electrical network, not an independent pull-up per IC.
  const seen = new Map<string, GraphModule>();
  const merged = new Set<GraphModule>();
  for (const m of g.modules) {
    if (!busTypes.has(m.type)) continue;
    const signals = m.type === 'Pull-up' ? m.outputs : m.inputs;
    const neighbours = signals.flatMap(at);
    const returns = distinct(
      neighbours.filter((p) => p.kind === 'C').flatMap((p) => p.nodes.filter(isGround)),
    );
    if (!m.ground && returns.length === 1 && ['Reset', 'Pull-up', 'Crystal'].includes(m.type)) {
      m.ground = returns[0];
      m.evidence.push('仅取对地电容所在参考网测局部支路，不合并器件其他回流端');
    }
    const key = signature(m.type, [m.ground ?? '', ...signals]);
    if (m.type === 'I2C' && m.ground && seen.has(key)) {
      const first = seen.get(key)!;
      first.refs = distinct([...first.refs, ...m.refs]);
      first.nets = distinct([...first.nets, ...m.nets]);
      first.controls = distinct([...first.controls, ...m.controls]);
      merged.add(m);
      continue;
    }
    seen.set(key, m);
    const rails = distinct(
      neighbours
        .filter((t) => t.kind === 'R')
        .flatMap((t) =>
          t.nodes.filter(
            (n) =>
              !signals.includes(n) &&
              nets.get(n)?.pins.some((e) => supplies.test(e.role) && parts.get(e.ref)?.fitted),
          ),
        ),
    );
    m.controls = distinct([...m.controls, ...rails]);
    m.refs = distinct([...m.refs, ...neighbours.map((p) => p.id)]);
    m.nets = distinct([...m.nets, ...neighbours.flatMap((p) => p.nodes)]);
    if (rails.length === 1) m.evidence.push('电阻另一端接已识别的电源端口 ' + rails[0]);
    if (!m.ground) m.missing = distinct([...m.missing, '参考地不唯一或未知']);
  }
  if (merged.size) {
    const keep = g.modules.filter((m) => !merged.has(m));
    g.modules.length = 0;
    for (const m of keep) g.modules.push(m);
  }
}

type Options = { voltage?: number; loadOhms?: number; library?: LocalLibrary };
export function interfaceBench(g: UniversalGraph, m: GraphModule, options: Options = {}): SimulationJob[] {
  if (!busTypes.has(m.type)) return [];
  const ground = m.ground;
  if (!ground) return [];
  const pins = m.type === 'Pull-up' ? m.outputs : m.inputs;
  if (!pins.length || pins.some((n) => !n || n === ground) || new Set(pins).size !== pins.length) return [];
  const v = options.voltage ?? 1;
  if (!(Number.isFinite(v) && v > 0)) throw Error('激励必须为正数');
  const load = options.loadOhms;
  if (load !== undefined && !(Number.isFinite(load) && load > 0)) throw Error('负载必须为正数');
  const refs = new Set(m.refs);
  const fitted = g.parts.filter((p) => refs.has(p.id) && p.fitted);
  const passives = fitted.filter(passive);
  if (
    !passives.length ||
    passives.length > 300 ||
    passives.some(
      (t) => !t.si || !Number.isFinite(t.si) || !t.nodes.every(Boolean) || new Set(t.nodes).size !== 2,
    )
  )
    return [];
  const touched = new Set(passives.flatMap((t) => t.nodes));
  const nets = g.nets.filter((n) => touched.has(n.id));
  if (nets.length !== touched.size || nets.some((n) => n.ground && n.id !== ground)) return [];
  const rails = nets
    .filter(
      (n) =>
        !pins.includes(n.id) &&
        !n.ground &&
        n.pins.some((e) => supplies.test(e.role) && n.members.includes(e.ref)),
    )
    .map((n) => n.id);
  const nodes: Record<string, string> = Object.create(null),
    devices: Record<string, string> = Object.create(null);
  nodes[ground] = '0';
  let serial = 0;
  const node = (n: string) => (nodes[n] ??= 'n' + ++serial);
  const lines = passives.map((t, i) => {
    const id = (devices[t.id] = t.kind.toLowerCase() + (i + 1));
    return [id, ...t.nodes.map(node), t.si].join(' ');
  });
  function job(mode: SimulationJob['mode'], params: string, probe: string, scope: string): SimulationJob[] {
    return [
      {
        moduleId: m.id,
        mode,
        refs: passives.map((t) => t.id),
        nodes,
        devices,
        netlist: deck(lines.join('\n'), mode, params),
        probe,
        assumption: [
          options.voltage === undefined ? '假设 1 V' : '用户激励 ' + v + ' V',
          load === undefined ? '无附加负载' : '用户并联负载 ' + load + ' Ω',
          scope,
          '仅原图无源支路，不含芯片、传输线或协议验证',
        ].join(' · '),
      },
    ];
  }
  const resistors = passives.filter((p) => p.kind === 'R');
  const capacitors = passives.filter((p) => p.kind === 'C');
  const pin = pins[0],
    rail = rails[0];
  const pulls =
    rails.length === 1 &&
    resistors.length &&
    resistors.every((r) => r.nodes.includes(rail) && r.nodes.some((n) => pins.includes(n))) &&
    pins.every((n) => resistors.some((r) => r.nodes.includes(n)));
  const groundedCaps = capacitors.every(
    (c) => c.nodes.includes(ground) && c.nodes.some((n) => pins.includes(n)),
  );
  if (m.type === 'DDR termination' && pins.length === 1 && pulls && groundedCaps) {
    lines.push('Vbias ' + node(rail) + ' 0 0', 'Vdrive ' + node(pin) + ' 0 0');
    if (load !== undefined) lines.push('Rload ' + node(pin) + ' 0 ' + load);
    return job(
      'dc',
      'Vdrive ' + -v + ' ' + v + ' ' + v / 50,
      'i(vbias)',
      '相对 VTT 正负偏移扫描，VTT 为局部增量零点，测终端电流，未包含片上端接',
    );
  }
  if (m.type === 'Pull-up' && pins.length === 1 && pulls && !capacitors.length) {
    // This is an independent single-line sink scan. The paired fixture
    // measures total supply current, never add these independent runs.
    const bus = g.modules.find((t) => t.type === 'I2C' && t.inputs.includes(pin));
    if (
      bus &&
      !bus.inputs.every((line) =>
        bus.refs.some((ref) => {
          const r = g.parts.find((q) => q.id === ref);
          return r?.kind === 'R' && r.fitted && r.si && r.nodes.includes(line) && r.nodes.includes(rail);
        }),
      )
    )
      return [];
    lines.push('Vrail ' + node(rail) + ' 0 ' + v, 'Vclamp ' + node(pin) + ' 0 0');
    if (load !== undefined) lines.push('Rload ' + node(pin) + ' 0 ' + load);
    return job(
      'dc',
      'Vclamp 0 ' + v + ' ' + v / 100,
      'i(vclamp)',
      '单端口钳位扫描，测维持逻辑低电平所需吸收电流，未验证输入漏电和时序',
    );
  }
  if (m.type === 'I2C' && pins.length === 2 && pulls && groundedCaps) {
    lines.push(
      'Vrail ' + node(rail) + ' 0 ' + v,
      'Vclamp ' + node(pin) + ' 0 0',
      'Emirror ' + node(pins[1]) + ' 0 ' + node(pin) + ' 0 1',
    );
    if (load !== undefined)
      for (const [i, n] of pins.entries()) lines.push('Rload' + i + ' ' + node(n) + ' 0 ' + load);
    return job(
      'dc',
      'Vclamp 0 ' + v + ' ' + v / 100,
      'i(vrail)',
      '两路独立理想钳位同步扫描，电源流出为负，仅测上拉总电流',
    );
  }
  if (
    ['Reset', 'Boot strap', 'Pull-up'].includes(m.type) &&
    pins.length === 1 &&
    pulls &&
    groundedCaps &&
    capacitors.length
  ) {
    const conductance = resistors.reduce((s, r) => s + 1 / r.si!, load === undefined ? 0 : 1 / load);
    const tau = capacitors.reduce((s, c) => s + c.si!, 0) / conductance;
    if (load !== undefined) lines.push('Rload ' + node(pin) + ' 0 ' + load);
    lines.push(
      'Vrail ' +
        node(rail) +
        ' 0 PULSE(0 ' +
        v +
        ' 0 ' +
        tau / 1000 +
        ' ' +
        tau / 1000 +
        ' ' +
        8 * tau +
        ' ' +
        16 * tau +
        ')',
    );
    return job(
      'tran',
      tau / 100 + ' ' + 8 * tau,
      'v(' + node(pin) + ')',
      '假设电源上升沿为 RC 时间常数的 0.1%，仅测充电时序，不推断门限',
    );
  }
  if (
    pins.length === 2 &&
    !rails.length &&
    ['RS485', 'CAN', 'Ethernet', 'USB', 'Crystal', 'UART', 'SPI'].includes(m.type) &&
    pins.every((n) => touched.has(n)) &&
    [...touched].every((n) => pins.includes(n) || n === ground)
  ) {
    if (m.type === 'Crystal' && resistors.length) return [];
    const differential = ['RS485', 'CAN', 'Ethernet', 'USB'].includes(m.type);
    if (!differential && !groundedCaps) return [];
    if (!differential && resistors.some((r) => !r.nodes.includes(ground))) return [];
    lines.push('Vdrive ' + node(pin) + ' 0 DC 0 AC ' + (differential ? v / 2 : v));
    lines.push('Epair ' + node(pins[1]) + ' 0 ' + node(pin) + ' 0 ' + (differential ? -1 : 1));
    if (load !== undefined)
      lines.push('Rload ' + node(pin) + ' ' + (differential ? node(pins[1]) : '0') + ' ' + load);
    return job(
      'ac',
      '20 1 1e6',
      'i(vdrive)',
      (differential ? '差分反相激励' : '两路同相激励') + '，假设 1 Hz–1 MHz，测首端口交流电流',
    );
  }
  return [];
}
