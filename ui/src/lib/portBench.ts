// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

export function rejectPort(code: string, reason: string) {
  return Object.assign(Error(reason), { kind: 'rejected' as const, code });
}

type Setup = { voltage?: number; loadOhms?: number; currentA?: number };
const kinds = new Set([
  'Load switch',
  'Pull-up',
  'Reset',
  'Buck',
  'AC-DC port',
  'Ideal diode',
  'Buck-Boost',
  'DDR',
  'USB',
  'CAN',
  'CAN logic',
  'UART',
  'SPI mux',
  'I2C',
  'Digital chain',
  'Boot strap',
  'Boundary',
  'Divider',
  'RC-low',
  'Polarized port',
  'Diode',
  'VIN-OUT',
  'Charger',
  'Isolated supply',
  'Boost',
  'LDO',
]);
const distinct = (ids: string[]) => ids.every(Boolean) && new Set(ids).size === ids.length;

// Diagnostic fixtures are subordinate to mapped models. A floating return is
// local to a two-terminal measurement, never an alias for a PCB ground.
export function portBench(g: UniversalGraph, m: GraphModule, cfg: Setup): SimulationJob[] {
  if (!kinds.has(m.type)) return [];
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const main = parts.get(m.refs[0]);
  if (!main?.fitted || main.issues.length) return [];
  const pn = main.partNumber ?? '';
  const ground = m.ground;
  const [a, b] = m.inputs;
  const out = m.outputs[0];
  const v = cfg.voltage ?? 1;
  const load = cfg.loadOhms ?? 1000;
  const pin = (re: RegExp, p: GraphPart = main) => {
    const ns = new Set(p.endpoints.filter((e) => re.test(e.role)).map((e) => e.node));
    return ns.size === 1 ? [...ns][0] : '';
  };
  const nodes: Record<string, string> = Object.create(null);
  const devices: Record<string, string> = Object.create(null);
  const lines: string[] = [];
  const jobs: SimulationJob[] = [];
  function map(net: string, id: string) {
    if (!net || (nodes[net] && nodes[net] !== id)) throw rejectPort('PORT_CONNECTION', '局部端口同网或开路');
    nodes[net] = id;
  }
  function use(p: GraphPart, id: string, line: string) {
    if (!p.fitted || p.issues.length || devices[p.id]) throw rejectPort('DEVICE_UNAVAILABLE', '局部器件不可用或重复');
    devices[p.id] = id;
    lines.push(id + ' ' + line);
  }
  function job(mode: SimulationJob['mode'], cmd: string, probe: string, note: string, extra: string[] = []) {
    jobs.push({
      moduleId: m.id,
      mode,
      probe,
      nodes: { ...nodes },
      devices: { ...devices },
      refs: Object.keys(devices),
      netlist: deck([...lines, ...extra].join('\n'), mode, cmd),
      diagnostic: true,
      assumption: '局部诊断 · ' + note + ' · 未标明来源的参数均为假设，未验证芯片内部或整板行为',
    });
  }
  const scan = (amp: number) => 'Vtest 0 ' + amp + ' ' + amp / 100;
  const pair = (p: GraphPart, x: string, y: string) =>
    p.nodes.length === 2 && p.nodes.includes(x) && p.nodes.includes(y) && x !== y;
  const adjacent = (s: string) => g.parts.filter((p) => p.fitted && p.nodes.includes(s) && p !== main);
  if (
    m.type === 'Boundary' &&
    main.si === 0 &&
    !!pn &&
    !!main.footprint &&
    pair(main, a, b) &&
    distinct([a, b]) &&
    /0\s*(Ω|ohm)/i.test(main.value ?? '')
  ) {
    const i = cfg.currentA ?? 0.1;
    map(a, 'in');
    map(b, '0');
    use(main, 'Vlink', 'in 0 0');
    job(
      'dc',
      'Itest 0 ' + i + ' ' + i / 100,
      'i(vlink)',
      '原图零欧跳线，独立理想导通电流扫描至 ' +
        i +
        ' A，仅验证端口方向，不合并原图两网，不预测压降与额定电流',
      ['Itest 0 in 0'],
    );
    lines.length = 0;
    devices[main.id] = 'Rlink';
    job(
      'dc',
      'Rlink 0.001 0.05 0.001',
      'v(in)',
      '跳线直流电阻假设 1–50 mΩ，固定 ' + i + ' A，扫描压降，范围非厂家规格',
      ['Rlink in 0 0.001', 'Itest 0 in ' + i],
    );
    jobs[jobs.length - 1].scenario = '跳线压降';
  }
  if (
    m.type === 'Pull-up' &&
    !ground &&
    main.si &&
    pair(main, a, out) &&
    distinct([a, out]) &&
    m.refs.length === 1
  ) {
    map(a, 'in');
    map(out, '0');
    use(main, 'Rpull', 'in 0 ' + main.si);
    job('dc', scan(v), 'i(vtest)', '缺少芯片参考地，仅跨电阻两端扫描压差，不能判断逻辑电平', [
      'Vtest in 0 0',
    ]);
  }
  if (m.type === 'Reset' && a && m.refs.length === 2) {
    const r = parts.get(m.refs[1]);
    const rail = r?.nodes.find((n) => n !== a);
    if (!r?.si || !rail || !pair(r, rail, a) || r.kind !== 'R') return [];
    if (ground) {
      if (
        !distinct([ground, rail, a]) ||
        !main.endpoints.some((e) => e.role === 'GND' && e.node === ground) ||
        !main.endpoints.some((e) => e.role === 'VIN' && e.node === rail) ||
        g.nets.some((n) => n.ground && [rail, a].includes(n.id))
      )
        return [];
      map(ground, '0');
    }
    map(a, 'sig');
    map(rail, 'rail');
    use(r, 'Rpull', 'rail sig ' + r.si);
    job(
      'tran',
      '10n 5u',
      'v(sig)',
      (ground ? '原图电源与地' : '芯片地未知') + '，独立上拉电阻与假设 10 pF，不能推断复位时序',
      ['Vtest rail 0 PULSE(0 ' + v + ' 1u 10n 10n 2u 6u)', 'Ctest sig 0 10p'],
    );
  }
  if (m.type === 'Load switch' && /^PW1515$/i.test(pn) && ground && pin(/^IADJ$/)) {
    const set = pin(/^IADJ$/);
    const branch = adjacent(set).filter((p) => p.kind === 'R' && p.si && pair(p, set, ground));
    if (branch.length !== 1) return [];
    map(set, 'set');
    map(ground, '0');
    use(branch[0], 'Rset', 'set 0 ' + branch[0].si);
    job('dc', scan(v), 'i(vtest)', '仅限流设置电阻伏安扫描。使能极性与关断状态待核，未对通路作导通假设', [
      'Vtest set 0 0',
    ]);
  }
  if (m.type === 'Boot strap' && a && m.refs.length === 2) {
    const r = parts.get(m.refs[1]);
    const ret = r?.nodes.find((n) => n !== a && g.nets.some((t) => t.id === n && t.ground));
    if (!r || !ret || !pair(r, a, ret) || !r.si || r.kind !== 'R') return [];
    map(a, 'in');
    map(ret, '0');
    use(r, 'Rbias', 'in 0 ' + r.si);
    job('dc', scan(v), 'i(vtest)', '仅下拉电阻钳位电流，参考端取电阻接地端，不推断 MCU 采样状态', [
      'Vtest in 0 0',
    ]);
  }
  if (m.type === 'Divider' && ground && m.refs.length === 2 && distinct([a, out, ground])) {
    const ntc = parts.get(m.refs[1]);
    if (
      !ntc ||
      !/NTC/i.test(ntc.partNumber ?? '') ||
      !pair(main, a, out) ||
      !pair(ntc, out, ground) ||
      !main.si
    )
      return [];
    const value = /阻值[:：]([\d.]+)(k?)Ω/i.exec(ntc.description ?? '');
    if (!value) return [];
    const r = Number(value[1]) * (value[2] ? 1000 : 1);
    if (!(r > 0 && Number.isFinite(r))) return [];
    map(a, 'in');
    map(out, 'out');
    map(ground, '0');
    use(main, 'Rtop', 'in out ' + main.si);
    use(ntc, 'Rntc', 'out 0 ' + r);
    job('dc', scan(v), 'v(out)', '原图 NTC 标称 ' + r + ' Ω，假设 25 ℃，B 值未核验，不外推温度', [
      'Vtest in 0 0',
    ]);
  }
  if (m.type === 'RC-low' && ground && distinct([a, out, ground]) && m.refs.length === 2) {
    const c = parts.get(m.refs[1]);
    const value = /DCR\)[:：]([\d.]+)mΩ/i.exec(main.description ?? '');
    if (!value || !c?.si || c.kind !== 'C' || !pair(main, a, out) || !pair(c, out, ground)) return [];
    const r = Number(value[1]) / 1000;
    if (!(r > 0 && Number.isFinite(r))) return [];
    map(a, 'in');
    map(out, 'out');
    map(ground, '0');
    use(main, 'Rdc', 'in out ' + r);
    use(c, 'Cout', 'out 0 ' + c.si);
    job(
      'tran',
      '100n 50u',
      'v(out)',
      '磁珠原图 DCR ' + r + ' Ω 与实装电容的低频小阶跃，忽略磁珠频变，不将高频阻抗当直流电阻',
      ['Vtest in 0 PULSE(0 ' + v + ' 1u 10u 10u 20u 60u)', 'Rload out 0 ' + load],
    );
  }
  if (
    m.type === 'Digital chain' &&
    /KAILH|键轴|key\s*switch/i.test([pn, main.description, main.displayName].join(' '))
  ) {
    const x = pin(/^IN$/),
      y = pin(/^OUT$/);
    if (!distinct([x, y, a]) || (out && [a, x, y].includes(out))) return [];
    map(x, 'in');
    map(y, '0');
    use(main, 'Rcontact', 'in 0 1');
    job(
      'dc',
      'Rcontact 0.01 1.01 0.01',
      'v(in)',
      '独立触点闭合电阻 10 mΩ–1.01 Ω 扫描，' +
        load +
        ' Ω 上拉，第二端为局部零点。DIN/DOUT 与触点分离，未验证灯珠时序',
      ['Vs rail 0 ' + v, 'Rpull rail in ' + load],
    );
  }
  if (
    ['Reset', 'DDR', 'USB', 'UART', 'CAN', 'CAN logic', 'SPI mux', 'I2C'].includes(m.type) &&
    pn &&
    distinct(m.inputs) &&
    (m.inputs.length >= 2 || (m.type === 'Reset' && m.refs.length === 1 && !!a))
  ) {
    const diff = ['USB', 'CAN'].includes(m.type);
    const spi = m.type === 'SPI mux';
    if (m.type === 'I2C' && !spi) return [];
    if (m.type === 'DDR' && !main.endpoints.some((e) => /^(?:DDR)?DQ\d+$/.test(e.role))) return [];
    const inputs =
      m.type === 'DDR'
        ? main.endpoints
            .filter((e) => /^(?:DDR)?DQ\d+$/.test(e.role) && m.inputs.includes(e.node))
            .map((e) => e.node)
        : m.inputs;
    if (
      !distinct(inputs) ||
      inputs.length > 64 ||
      !inputs.length ||
      inputs.some((n) => g.nets.find((t) => t.id === n)?.ground)
    )
      return [];
    const r = cfg.loadOhms ?? (diff ? (m.type === 'USB' ? 90 : 60) : 1e6);
    const returns = main.endpoints.filter((e) => e.role === 'GND').map((e) => e.node);
    const warning =
      ground && !returns.some((n) => !n || n !== ground) ? '' : '原图参考地缺失或分裂，禁止用于板级判定。';
    if (ground && returns.length && returns.every((n) => n === ground)) map(ground, '0');
    const mcp =
      m.type === 'CAN' &&
      pn.toUpperCase() === 'MCP2562FD-E/SN' &&
      main.footprint === 'SOIC-8' &&
      inputs.length === 2 &&
      main.endpoints.length === 8 &&
      ['CANL', 'CANH'].every((role, i) =>
        main.endpoints.some(
          (e) =>
            e.number === String(i + 6) &&
            e.role === role &&
            inputs.includes(e.node) &&
            pin(new RegExp('^' + role + '$')) === e.node,
        ),
      );
    if (mcp) use(main, 'Cdiff', 'p0 p1 10p');
    // Measure the isolated pin capacitance seen by a finite source.
    // The two phases are opposite only for differential interfaces.
    for (const [i, n] of inputs.entries()) {
      map(n, 'p' + i);
      const cap = 'p' + i + ' 0 5p';
      if (!mcp) {
        if (!i) use(main, 'Cpin0', cap);
        else lines.push('Cpin' + i + ' ' + cap);
      }
      lines.push('Rsrc' + i + ' ' + (diff && i === 1 ? 'neg' : 'drive') + ' p' + i + ' 50');
      if (!diff) lines.push('Rload' + i + ' p' + i + ' 0 ' + r);
    }
    if (diff) lines.push('Eneg neg 0 drive 0 -1', 'Rterm p0 p1 ' + r, 'Ediff diff 0 p0 p1 1');
    const label = spi
      ? '复用时钟与数据脚，CS 可控，须确认 SPI 模式。'
      : m.type === 'DDR'
        ? '仅 DQ 总线同步翻转，未测 DQS。'
        : '';
    job(
      'tran',
      '20p 40n',
      diff ? 'v(diff)' : 'i(vtest)',
      warning +
        label +
        '端口灵敏度测试，' +
        inputs.length +
        ' 路，' +
        (mcp ? 'Microchip DS20005284A p.10，假设 TXD=VDD，差分输入电容取上限 10 pF' : '每脚假设 5 pF') +
        '、源阻 50 Ω、' +
        (diff ? '差分' : '单端') +
        '负载 ' +
        r +
        ' Ω，' +
        v +
        ' V 阶跃。无 IBIS、互连、协议或时序结论',
      ['Vtest drive 0 PULSE(0 ' + (diff ? v / 2 : v) + ' 2n 1n 1n 15n 32n)'],
    );
  }
  if (m.type === 'Charger' && ground) {
    const bat = pin(/^(BAT|VBAT)$/);
    const caps = adjacent(bat).filter((p) => p.kind === 'C' && pair(p, bat, ground));
    if (!bat || bat === ground || !caps.length || caps.some((p) => !p.si)) return [];
    map(ground, '0');
    map(bat, 'bat');
    caps.forEach((c, i) => use(c, 'Cbat' + i, 'bat 0 ' + c.si));
    const amp = cfg.currentA ?? 0.001;
    const c = caps.reduce((sum, p) => sum + p.si!, 0);
    const width = (c * 0.01) / amp;
    job(
      'tran',
      width / 100 + ' ' + width * 4,
      'v(bat)',
      '电池端去耦脉冲测试，原图总电容 ' +
        c +
        ' F，增量电流 ' +
        amp +
        ' A，假设并联 ' +
        load +
        ' Ω。未接电芯或充电器内部，不预测充电曲线',
      [
        'Rload bat 0 ' + load,
        'Istep 0 bat PULSE(0 ' +
          amp +
          ' ' +
          [width, width / 100, width / 100, width, 5 * width].join(' ') +
          ')',
      ],
    );
  }
  // Only the local DC operating point is exercised. Ratings are from the
  // actual component record, never inferred from a similar part number.
  const ordered = (...roles: string[]) => main.endpoints.length === roles.length &&
    roles.every((role, i) => main.endpoints.some(e => e.number === String(i + 1) && e.role === role && e.node));
  if ((m.type === 'VIN-OUT' && /^(HT7333|HR1117V-3\.3)$/i.test(pn)) ||
      (m.type === 'Polarized port' && /^(YLED0603R|NCD0805R1)$/i.test(pn))) {
    if (!ground || !g.nets.some(n => n.id === ground && n.ground && !n.loads.length))
      throw rejectPort('GROUND', pn + ' 参考地未知或冲突');
    const desc = main.description ?? '';
    if (m.type === 'VIN-OUT') {
      if (!ordered('GND', 'OUT', 'VIN') || !distinct([a, out, ground]) ||
          pin(/^GND$/) !== ground || pin(/^VIN$/) !== a || pin(/^OUT$/) !== out)
        throw rejectPort('PIN_ORDER', pn + ' 需核实 1 GND / 2 OUT / 3 VIN 脚序');
      const maxV = Number(/工作电压[:：]([\d.]+)V/.exec(desc)?.[1]);
      const rated = /输出电流[:：]([\d.]+)(m?)A/.exec(desc);
      const maxI = rated && Number(rated[1]) * (rated[2] ? 0.001 : 1);
      if (!maxI || !Number.isFinite(maxI) || !maxV || !Number.isFinite(maxV) || !/输出电压[:：]3\.3V/.test(desc))
        throw rejectPort('RATINGS', pn + ' 缺少工作电压、3.3 V 输出或额定电流证据');
      const supply = cfg.voltage ?? 5;
      if (supply < 5 || supply > maxV || 3.3 / load > maxI)
        throw rejectPort('LOAD_LIMIT', pn + ' 输入超出夹具范围或负载超过额定电流');
      map(a, 'n1');
      map(out, 'reg1');
      map(ground, '0');
      use(main, 'Breg', 'reg1 0 V=(v(n1,0)>1)*max(0,min(v(n1,0)-0,3.3))');
      job('dc', scan(supply), 'v(reg1)', pn + ' 理想限幅，假设零压差，负载 ' + load +
        ' Ω，工程上限 ' + maxV + ' V / ' + maxI + ' A，不验证启动、稳定性和散热',
        ['Vtest n1 0 0', 'Rload reg1 0 ' + load]);
    } else {
      if (!(pn.toUpperCase() === 'YLED0603R' ? ordered('+', '-') : ordered('-', '+')) ||
          ground !== b || !distinct([a, b]) || pin(/^\+$/) !== a || pin(/^-$/) !== b)
        throw rejectPort('POLARITY', pn + ' 极性脚序或回流不匹配');
      const r = parts.get(m.refs[1]);
      const drive = r?.nodes.find(n => n !== a);
      if (!r || r.kind !== 'R' || !r.si || r.si <= 0 || !Number.isFinite(r.si) || !drive ||
          m.refs.length !== 2 || !pair(r, drive, a) || !distinct([drive, a, b]) ||
          g.nets.some(n => n.id === drive && n.ground) || (cfg.loadOhms !== undefined && cfg.loadOhms !== r.si))
        throw rejectPort('SERIES_LOAD', pn + ' 需要唯一原图串联限流负载');
      const vf = /正向压降\(Vf\)[:：]([\d.]+)V~([\d.]+)V/.exec(desc);
      const lo = Number(vf?.[1]), hi = Number(vf?.[2]);
      const current = Number(/正向电流[:：]([\d.]+)mA/.exec(desc)?.[1]) / 1000;
      const power = /功率[:：]([\d.]+)mW/.exec(desc);
      const supply = cfg.voltage ?? 3.3;
      if (!(lo > 0 && hi >= lo && hi < supply && current > 0 && Number.isFinite(current)))
        throw rejectPort('LED_RATINGS', pn + ' 正向压降、额定电流或激励范围未核实');
      if (supply / r.si > current || (power && !(supply ** 2 / (4 * r.si) <= Number(power[1]) / 1000)))
        throw rejectPort('LED_LOAD_LIMIT', pn + ' 负载可能超过额定电流或功率');
      const is = current / Math.expm1((lo + hi) / (2 * 2 * 0.02585));
      map(a, 'out');
      map(drive, 'drive');
      map(b, '0');
      use(r, 'Rlimit', 'drive out ' + r.si);
      use(main, 'Dled', 'out 0 lamp');
      job('dc', scan(supply), 'i(vtest)', pn + ' 原图 ' + r.si + ' Ω，按 Vf 中值和 ' + current +
        ' A 假设标定，N=2，未验证光强或温升', ['Vtest drive 0 0', '.model lamp D (IS=' + is + ' N=2)']);
    }
    return jobs;
  }
  if (m.type === 'Polarized port' && distinct([a, b])) {
    const r = parts.get(m.refs[1]);
    if (!r && /电池底座|battery holder/i.test(main.description ?? '')) {
      map(a, 'out');
      map(b, '0');
      use(main, 'Rcontacts', 'src out 0.1');
      job('dc', scan(v), 'v(out)', '仅电池座接触电阻假设 0.1 Ω、负载 ' + load + ' Ω，未建电芯模型', [
        'Vtest src 0 0',
        'Rload out 0 ' + load,
      ]);
      return jobs;
    }
    if (!r?.si || r.kind !== 'R' || m.refs.length !== 2 || !r.nodes.includes(a)) return [];
    const end = r.nodes.find((n) => n !== a);
    if (!end || end === b) return [];
    map(b, '0');
    if (/发光颜色|LED/i.test(main.description ?? '') && /正向压降\(Vf\):2V/.test(main.description ?? '')) {
      map(a, 'out');
      map(end, 'drive');
      use(r, 'Rlimit', 'drive out ' + r.si);
      use(main, 'Dled', 'out 0 lamp');
      job(
        'dc',
        scan(cfg.voltage ?? 3.3),
        'i(vtest)',
        'LED 正向压降标称 2 V，以 20 mA 为假设标定点、N=2，串联原图电阻，未验证光强和热限制',
        ['Vtest drive 0 0', '.model lamp D (IS=3.23e-19 N=2)'],
      );
    } else if (/^=\{/.test(pn)) {
      map(a, 'drive');
      map(end, 'out');
      use(r, 'Rfeed', 'drive out ' + r.si);
      job(
        'dc',
        scan(v),
        'v(out)',
        '未知极性器件仅作外部电压端口，保留串联支路，末端假设 ' + load + ' Ω，不给未知件分配电池模型',
        ['Vtest drive 0 0', 'Rload out 0 ' + load],
      );
    }
  }
  if (m.type === 'VIN-OUT' && ground && distinct([a, out, ground])) {
    const clock = /^([\d.]+)MHz$/i.exec(main.value ?? '');
    const mic = /灵敏度:([-\d.]+)dB.*阻抗:([\d.]+)Ω/.exec(main.description ?? '');
    if (clock && pin(/^TRI-STATE$/) === a && Number(clock[1]) > 0) {
      const period = 1e-6 / Number(clock[1]);
      map(out, 'out');
      map(ground, '0');
      use(
        main,
        'Vclk',
        'driver 0 PULSE(0 ' + v + ' 0 ' + [period / 100, period / 100, period * 0.49, period].join(' ') + ')',
      );
      job(
        'tran',
        period / 100 + ' ' + period * 8,
        'v(out)',
        '原图 ' + clock[0] + ' 时钟，假设已使能、50% 占空、50 Ω 输出及 10 pF 负载，不验证启动和抖动',
        ['Rsrc driver out 50', 'Cpin out 0 10p', 'Rload out 0 ' + load],
      );
    } else if (mic && /MEMS|MIC/i.test(main.value ?? '') && Number(mic[2]) > 0) {
      map(out, 'out');
      map(ground, '0');
      use(main, 'Vmic', 'driver 0 AC ' + 10 ** (Number(mic[1]) / 20));
      job(
        'ac',
        '20 20 20000',
        'v(out)',
        '灵敏度按 ' +
          mic[1] +
          ' dBV/Pa 解释，1 Pa 小信号，源阻 ' +
          mic[2] +
          ' Ω，负载 ' +
          load +
          ' Ω，假设平坦响应，不推断声学特性',
        ['Rsrc driver out ' + mic[2], 'Rload out 0 ' + load],
      );
    }
  }
  if (
    ['Diode', 'VIN-OUT'].includes(m.type) &&
    ground &&
    distinct([a, out, ground]) &&
    pin(/^GATE$/) &&
    /^(LM74700QDBVTQ1|LM5050MKX-1\/NOPB)$/i.test(pn)
  ) {
    const gate = pin(/^GATE$/);
    const fets = adjacent(gate).filter((p) => /N沟道|N-CH/i.test(p.description ?? ''));
    if (fets.length !== 1) return [];
    const fet = fets[0];
    const channels = fet.endpoints
      .filter((e) => /^G\d*$/.test(e.role) && e.node === gate)
      .map((e) => e.role.slice(1));
    if (
      !channels.length ||
      channels.some(
        (s) => pin(new RegExp('^S' + s + '$'), fet) !== a || pin(new RegExp('^D' + s + '$'), fet) !== out,
      )
    )
      return [];
    const ron = /RDS\(on\)\):([\d.]+)mΩ/i.exec(fet.description ?? '');
    if (!ron || !(Number(ron[1]) > 0)) return [];
    map(a, 'in');
    map(out, 'out');
    const amp = cfg.currentA ?? 0.1;
    // Force current across the pass device without driving the gate.
    use(fet, 'Ron', 'in out ' + Number(ron[1]) / 1000 / channels.length);
    job(
      'dc',
      'Itest 0 ' + amp + ' ' + amp / 100,
      'v(in)',
      '理想二极管外置 MOS 导通测试，按 G/S/D 分组匹配 ' +
        channels.length +
        ' 通道，原图单路 ' +
        ron[1] +
        ' mΩ，假设满足标注栅压。未实例化控制器，不验证反接关断',
      ['Itest out in 0', 'Vref out 0 0'],
    );
  }
  if (
    m.type === 'Isolated supply' &&
    b &&
    m.outputs[1] &&
    distinct([a, b, out, m.outputs[1]]) &&
    /isolated|隔离/i.test(main.displayName ?? '')
  ) {
    const ret = m.outputs[1];
    const caps = adjacent(out).filter((p) => p.kind === 'C' && pair(p, out, ret));
    if (!caps.length || caps.some((p) => !p.si)) return [];
    // Only the secondary has physical nodes here. A numerical test
    // signal represents the primary differential voltage, never its return.
    map(out, 'sec');
    map(ret, '0');
    use(main, 'Exfer', 'ideal 0 stimulus 0 1');
    caps.forEach((p, i) => use(p, 'Csec' + i, 'sec 0 ' + p.si));
    job(
      'ac',
      '20 1 1e7',
      'v(sec)',
      '假设单位差模传递、1 Ω 输出阻抗、负载 ' +
        load +
        ' Ω，仅映射次级，刺激量表示原边差压，不引入原边地，未测变比、绝缘、共模与耐压',
      ['Vtest stimulus 0 DC 0 AC 1', 'Rsrc ideal sec 1', 'Rload sec 0 ' + load],
    );
  }
  if (
    m.type === 'Boost' &&
    ground &&
    distinct([a, out, ground]) &&
    !m.parameters.Cin &&
    !m.parameters.Cout &&
    m.parameters.ratio
  ) {
    const fb = pin(/^FB$/);
    if (!fb || [a, out, ground].includes(fb)) return [];
    const rs = adjacent(fb).filter((p) => p.kind === 'R' && p.si && m.refs.includes(p.id));
    const top = rs.find((p) => pair(p, out, fb)),
      low = rs.find((p) => pair(p, ground, fb));
    if (!top || !low || rs.length !== 2) return [];
    map(out, 'out');
    map(fb, 'fb');
    map(ground, '0');
    use(top, 'Rtop', 'out fb ' + top.si);
    use(low, 'Rlow', 'fb 0 ' + low.si);
    job(
      'dc',
      scan(cfg.voltage ?? 5),
      'v(fb)',
      '仅反向激励输出核对反馈比，输入输出旁路或参考回路缺失，禁止据此判断升压可工作',
      ['Vtest out 0 0'],
    );
  }
  if (
    m.type === 'LDO' &&
    ground &&
    distinct([a, out, ground]) &&
    !m.missing.some((s) => s.includes('悬空')) &&
    pin(/^(VIN|IN)$/) === a &&
    pin(/^OUT$/) === out &&
    pin(/^GND$/) === ground
  ) {
    const nominal = Number(/输出电压[:：]([\d.]+)V/.exec(main.description ?? '')?.[1]);
    if (!nominal || !/输出类型[:：]固定/.test(main.description ?? '')) return [];
    const parent = g.modules.filter((t) => t.outputs[0] === a && ['Boost', 'Buck', 'LDO'].includes(t.type));
    if (parent.length !== 1) return [];
    const cross = parent[0].ground !== ground;
    const headroom = parent[0].parameters.Vout - nominal;
    if (!cross && !(headroom <= 0)) return [];
    const input = cfg.voltage ?? parent[0].parameters.Vout ?? nominal * 1.1;
    map(a, 'in');
    map(out, 'out');
    map(ground, '0');
    use(main, 'Rpass', 'in out 1');
    job(
      'dc',
      scan(input),
      'v(out)',
      (cross ? '上游参考地不同，断开上游单测。' : '上游设定无压差裕量。') +
        '原图设定 ' +
        nominal +
        ' V，假设调整管全开等效 1 Ω、负载 ' +
        load +
        ' Ω，只测失稳压时的电阻压降，超过设定点的输出不代表稳压值',
      ['Vtest in 0 0', 'Rload out 0 ' + load],
    );
  }
  if (m.type === 'Ideal diode' && ground && distinct([a, out, ground]) && pin(/^CE#?$/)) {
    const ron = /([\d.]+)-?mΩ/i.exec(main.displayName ?? '');
    if (ron && Number(ron[1]) > 0) {
      map(a, 'in');
      map(out, 'out');
      use(main, 'Rpass', 'in out ' + Number(ron[1]) / 1000);
      job('dc', scan(v), 'v(out)', '仅独立强制导通，原图导通电阻 ' + ron[1] + ' mΩ，不验证使能和多源切换', [
        'Vtest in 0 0',
        'Rload out 0 ' + load,
      ]);
    }
  }
  const secondaryOnly = m.type === 'AC-DC port' && /^WX-DC12003$/i.test(pn) &&
    distinct([out, m.outputs[1]]) && main.endpoints.some(e => /^(L|N)$/.test(e.role) && !e.node);
  if (m.type === 'AC-DC port' && (distinct([a, b, out, m.outputs[1]]) || secondaryOnly)) {
    const ret = m.outputs[1];
    map(out, 'out');
    map(ret, '0');
    for (const p of adjacent(out).filter((p) => p.kind === 'C' && p.si && pair(p, out, ret)))
      use(p, 'C' + lines.length, 'out 0 ' + p.si);
    const nominal = /^HLK-5M03$/i.test(pn) ? 3.3 : /^WX-DC12003$/i.test(pn) ? 5 : undefined;
    if (nominal) {
      use(main, 'Rsource', 'src out 0.1');
      job(
        'dc',
        'Iload 0 ' + (cfg.currentA ?? 0.1) + ' ' + (cfg.currentA ?? 0.1) / 100,
        'v(out)',
        (secondaryOnly ? '交流端缺网或冲突，次级独立施加电压。' : '') +
          (/^WX-DC12003$/i.test(pn) ? 'https://www.hadex.cz/prohl/m393b.pdf 同型号规格假设，未核实批次。' : '') +
          '仅次级负载扫描，' +
          nominal +
          ' V ' +
          (nominal === 3.3 ? 'Hi-Link 规格' : '同名模块资料假设，版本未确认') +
          '，假设源阻 0.1 Ω，未连接交流端，不能评估绝缘及安规',
        ['Vsource src 0 ' + nominal, 'Iload out 0 0'],
      );
    } else if (lines.length)
      job('ac', '20 1 1e6', 'v(out)', '仅次级输出电容和负载阻抗，不接入交流端或假设隔离性能', [
        'Itest 0 out DC 0 AC 1',
        'Rload out 0 ' + load,
      ]);
  }
  if (
    (m.type === 'Boost' && pin(/^OVP$/) && pin(/^EN\/PWM$/) && !m.parameters.Cout) ||
    m.type === 'Buck-Boost' ||
    (m.type === 'Buck' && pin(/^ISENSE$/) && pin(/^IADJ$/))
  ) {
    const coil = m.refs.map((ref) => parts.get(ref)).filter((p) => p?.kind === 'L' && p.si);
    if (coil.length !== 1 || !coil[0] || !distinct(coil[0].nodes)) return [];
    const l = coil[0];
    map(l.nodes[0], 'in');
    map(l.nodes[1], '0');
    use(l, 'Ltest', 'in 0 ' + l.si);
    job(
      'tran',
      '5n 4u',
      'i(vtest)',
      '电感独立伏秒响应，假设 1 µs 电压脉冲及 1 Ω 测试源阻，无开关控制与饱和模型',
      ['Vtest drive 0 PULSE(0 ' + v + ' 1u 10n 10n 1u 5u)', 'Rsrc drive in 1'],
    );
  }
  return jobs;
}
