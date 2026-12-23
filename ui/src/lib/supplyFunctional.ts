// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphPart, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { portBench } from './portBench.ts';
import { senseBench } from './senseBench.ts';
import { deck } from './spice.ts';
type Options = { currentA?: number; voltage?: number; loadOhms?: number; sweepA?: number };
const pin = (p: GraphPart, n: number) => p.endpoints.find((t) => t.number === String(n));
function pins(p: GraphPart, order: string) {
  const names = order.split(' ');
  return (
    p.endpoints.length === names.length &&
    names.every(
      (name, i) =>
        pin(p, i + 1)
          ?.name?.toUpperCase()
          .replace(/–/g, '-') === name,
    )
  );
}

export function supplyFunctional(g: UniversalGraph, m: GraphModule, options: Options = {}): SimulationJob[] {
  if (
    !['Charger', 'Current sense', 'LDO'].includes(m.type) ||
    !m.ground ||
    !g.nets.some((n) => n.id === m.ground && n.ground)
  )
    return [];
  const p = g.parts.find((a) => a.id === m.refs[0]);
  if (!p?.fitted || p.issues.length) return [];
  if (m.type === 'Charger' && p.partNumber === 'BQ25120AYFPR') return chargeGate(g, m, p, options);
  if (m.type === 'LDO') return linearStages(g, m, p, options);
  const at = (n: number) => pin(p, n)?.node ?? '';
  const ground = m.ground;
  if (m.type === 'Current sense' && /^TI\b/i.test(p.manufacturer ?? '')) {
    const amp =
      p.partNumber === 'INA199A1DCKR' &&
      p.footprint === 'SOT-363(SC-70-6)' &&
      pins(p, 'REF GND V+ IN+ IN- OUT');
    const ina226 =
      p.partNumber === 'INA226AIDGSR' &&
      p.footprint === 'VSSOP-10' &&
      pins(p, 'A1 A0 ALERT SDA SCL VS+ GND VBUS VIN- VIN+');
    const ina228 =
      p.partNumber === 'INA228AIDGSR' &&
      p.footprint === 'VSSOP-10-0.5mm' &&
      pins(p, 'A1 A0 ALERT SDA SCL VS GND VBUS IN- IN+');
    if (!amp && !ina226 && !ina228) return [];
    const [hi, lo] = m.inputs,
      [pos, neg] = m.outputs;
    const vs = at(amp ? 3 : 6);
    if (!vs || [hi, lo, pos, neg, ground].includes(vs) || at(amp ? 4 : 10) !== pos || at(amp ? 5 : 9) !== neg)
      return [];
    if (
      amp
        ? at(1) !== ground ||
          at(2) !== ground ||
          lo !== ground ||
          !at(6) ||
          [hi, lo, pos, neg, vs].includes(at(6))
        : at(7) !== ground || ![hi, lo].includes(at(8)) || [hi, lo, pos, neg].includes(ground)
    )
      return [];
    const current = options.currentA ?? 1;
    const jobs = senseBench(g, m, current);
    const dc = jobs[0];
    if (!dc) return [];
    const gain = amp ? 50 : ina226 ? 400000 : 3200000;
    const scale = current * m.parameters.shuntOhm * gain;
    if (scale >= (amp ? 4.8 : ina226 ? 32768 : 524288) || (amp && scale < 0.1))
      throw Error('电流超出线性增益或 ADC 量程测试范围');
    const nodes = { ...dc.nodes, [vs]: 'supply' };
    // Retain the physical differential RC network and its original DC and AC fixtures.
    const branches = g.parts
      .filter((q) => dc.refs.includes(q.id))
      .map((q) => [dc.devices[q.id], ...q.nodes.map((n) => nodes[n]), q.si].join(' '));
    const lines = [
      'Vdd supply 0 ' + (amp ? 5 : 3.3),
      ...branches,
      'Itest ' + nodes[lo] + ' ' + nodes[hi] + ' 0',
      'Escale result 0 ' + nodes[pos] + ' ' + nodes[neg] + ' ' + gain,
    ];
    if (amp) {
      nodes[at(6)] = 'result';
      lines.push('Vlow ' + nodes[lo] + ' 0 0', 'Rload result 0 100000');
    } else {
      nodes[ground] = '0';
      lines.push(
        'Vlow ' + nodes[lo] + ' 0 5',
        'Ebus buscode 0 ' + nodes[at(8)] + ' 0 ' + (ina226 ? 800 : 5120),
      );
    }
    const start = amp ? current * 0.5 : -current;
    const source =
      'https://www.ti.com/lit/ds/symlink/' + (amp ? 'ina199' : ina226 ? 'ina226' : 'ina228') + '.pdf';
    return [
      ...jobs,
      {
        moduleId: m.id,
        mode: 'dc',
        refs: [p.id, ...dc.refs],
        devices: { ...dc.devices, [p.id]: 'escale' },
        nodes,
        probe: 'v(result)',
        scenario: amp ? '低侧放大器线性区' : '双向分流与母线 ADC 标度',
        netlist: deck(
          lines.join('\n'),
          'dc',
          'Itest ' + start + ' ' + current + ' ' + (current - start) / 100,
        ),
        assumption:
          source +
          ' · ' +
          (amp
            ? '假设供电 5 V、100 kΩ 负载，A1 增益 50 V/V，未验证输出摆幅'
            : '假设供电 3.3 V、分流低侧 5 V，result 与 buscode 每伏表示一个未量化 LSB，' +
              (ina226 ? '2.5 µV 与 1.25 mV' : 'ADCRANGE=0，312.5 nV 与 195.3125 µV') +
              '，无 I²C、校准或转换时序') +
          ' · 独立标称测试，忽略偏置、静态功耗和热效应',
      },
    ];
  }
  if (
    m.type === 'Charger' &&
    p.partNumber === 'TP4056' &&
    /^UMW\b/.test(p.manufacturer ?? '') &&
    p.footprint === 'ESOP-8' &&
    pins(p, 'TEMP PROG GND VCC BAT STDBY# CHRG# CE EP')
  ) {
    const input = at(4),
      prog = at(2),
      bat = at(5);
    if (
      at(1) !== ground ||
      at(3) !== ground ||
      at(9) !== ground ||
      at(8) !== input ||
      !prog ||
      !input ||
      !bat ||
      new Set([ground, input, prog, bat]).size !== 4
    )
      return [];
    const others = g.parts.filter((t) => t !== p && t.fitted && t.nodes.includes(prog));
    const r = others[0];
    if (
      others.length !== 1 ||
      r.kind !== 'R' ||
      r.nodes.length !== 2 ||
      !r.nodes.includes(ground) ||
      !r.si ||
      r.si < 1200 ||
      r.si > 10000 ||
      r.issues.length
    )
      return [];
    const cc = 1200 / r.si;
    const nodes = { [ground]: '0', [input]: 'vin', [prog]: 'prog', [bat]: 'cell' };
    const base = ['Vinput vin 0 5', 'Rprog prog 0 ' + r.si];
    return ['预充', '恒流', '恒压'].map((stage, i) => {
      const cv = i === 2;
      const lines = cv
        ? [
            'Vfloat cell 0 4.2',
            'Finput vin 0 Vfloat -1',
            'Fprog 0 prog Vfloat ' + -1 / 1200,
            'Iload cell 0 0',
          ]
        : [
            'Vcell cell 0 3.6',
            'Eref ref 0 vin 0 ' + (i === 0 ? 0.02 : 0.2),
            'Vsense ref prog 0',
            'Fcharge vin cell Vsense 1200',
          ];
      const scan = cv
        ? 'Iload ' + cc * 0.2 + ' ' + cc * 0.9 + ' ' + cc * 0.01
        : i === 0
          ? 'Vcell 2.4 2.7 0.01'
          : 'Vcell 3.2 4.0 0.01';
      return {
        moduleId: m.id,
        mode: 'dc',
        refs: [p.id, r.id],
        nodes,
        devices: { [p.id]: cv ? 'vfloat' : 'fcharge', [r.id]: 'rprog' },
        scenario: 'UMW ' + stage + '区',
        probe: cv ? 'v(cell)' : 'i(vcell)',
        netlist: deck([...base, ...lines].join('\n'), 'dc', scan),
        assumption:
          'https://www.umw-ic.com/static/pdf/1c10411cf0937f9f813d2f3f7dea7cda.pdf · 5 V 独立台架，CE 接输入，TEMP 接地，原图 RPROG=' +
          r.si +
          ' Ω，标称 1200/RPROG A，预充取十分之一，恒压 4.2 V。分区静态扫描，未模拟温控、终止、切换及电池动态',
      };
    });
  }
  return [];
}
function linearStages(g: UniversalGraph, m: GraphModule, p: GraphPart, options: Options): SimulationJob[] {
  const ground = m.ground!,
    input = m.inputs[0],
    out = m.outputs[0];
  if (
    !input ||
    !out ||
    new Set([ground, input, out]).size !== 3 ||
    options.sweepA !== undefined ||
    options.loadOhms !== undefined ||
    options.voltage !== undefined
  )
    return [];
  const me = (q: GraphPart, a: string, b: string) =>
    q.fitted &&
    !q.issues.length &&
    q.partNumber === 'ME6217C33M5G' &&
    /^MICRONE\b/i.test(q.manufacturer ?? '') &&
    q.footprint === 'SOT-23-5' &&
    pins(q, 'VIN VSS CE NC VOUT') &&
    pin(q, 1)?.node === a &&
    pin(q, 2)?.node === ground &&
    pin(q, 3)?.node === a &&
    !pin(q, 4)?.node &&
    pin(q, 5)?.node === b;
  const xc =
    p.partNumber === 'XC6206P332MR-MS' &&
    /^MSKSEMI\b/i.test(p.manufacturer ?? '') &&
    p.footprint === 'SOT-23' &&
    pins(p, 'VSS VOUT VIN') &&
    pin(p, 1)?.node === ground &&
    pin(p, 2)?.node === out &&
    pin(p, 3)?.node === input;
  if (!xc && !me(p, input, out)) return [];
  const upstream = g.modules.filter((t) => t.type === 'LDO' && t.outputs[0] === input && t.ground === ground);
  const pre = upstream.length === 1 ? g.parts.find((q) => q.id === upstream[0].refs[0]) : undefined;
  if (
    xc &&
    (!pre ||
      !me(pre, upstream[0].inputs[0], input) ||
      [ground, input, out, ''].includes(upstream[0].inputs[0]))
  )
    return [];
  const root = xc ? upstream[0].inputs[0] : input;
  const nodes: Record<string, string> = { [ground]: '0', [root]: 'source', [out]: xc ? 'panel' : 'reg' };
  if (xc) nodes[input] = 'reg';
  const first = xc ? pre! : p;
  const devices: Record<string, string> = { [first.id]: 'vset' };
  const branches: string[] = [];
  const rails = xc ? [root, input, out] : [root, out];
  for (const rail of rails) {
    const caps = g.parts.filter(
      (q) =>
        q.kind === 'C' &&
        q.fitted &&
        !q.issues.length &&
        q.nodes.length === 2 &&
        q.nodes.includes(rail) &&
        q.nodes.includes(ground) &&
        q.si &&
        q.si > 0,
    );
    if (!caps.length) return [];
    for (const c of caps) {
      devices[c.id] = 'c' + branches.length;
      branches.push(devices[c.id] + ' ' + nodes[rail] + ' 0 ' + c.si);
    }
  }
  const ref =
    'https://datasheet.lcsc.com/lcsc/1912111437_MICRONE-Nanjing-Micro-One-Elec-ME6217C33M5G_C427602.pdf';
  const base = ['Vinput source 0 5', 'Vset reg 0 3.3', 'Fdraw source 0 Vset -1', ...branches];
  const prior = portBench(g, m, options);
  if (!xc)
    return [
      ...prior,
      {
        moduleId: m.id,
        mode: 'dc',
        refs: Object.keys(devices),
        nodes,
        devices,
        probe: 'v(reg)',
        scenario: '恒定负载 · 输入线性调整率典型斜率',
        netlist: deck(
          [
            ...base.map((s) => (s.startsWith('Vset') ? 'Vset baseline 0 3.3' : s)),
            'Vcenter center 0 4.3',
            'Eline reg baseline source center 0.0033',
            'Iload reg 0 0.1',
          ].join('\n'),
          'dc',
          'Vinput 3.8 6.5 0.05',
        ),
        assumption:
          ref +
          ' · 断开上游单测，CE 随输入，100 mA，4.3 V 输入时假设 3.3 V，典型 0.1 %/V 按正斜率估算。实图电容不同于手册条件，未验证稳定性或真实斜率方向',
      },
    ];
  devices[p.id] = 'vdrop';
  const assumptions =
    ref +
    ' · https://datasheet.lcsc.com/datasheet/pdf/53aa68e77044587b638b16f2ce44f3c8.pdf · 隔离跨地上游，两级同网表，首级假设稳压 3.3 V。次级同为 3.3 V，压差不足，按 100 mA 压降估算，不能保证稳压。未建模动态、温升或静态功耗';
  return [
    ...prior,
    ...[0.19, 0.35].map((drop): SimulationJob => ({
      moduleId: m.id,
      mode: 'op',
      refs: Object.keys(devices),
      nodes,
      devices,
      probe: 'v(panel)',
      scenario: '双 LDO 串联 · 100 mA 压降 ' + drop + ' V',
      netlist: deck([...base, 'Vdrop reg panel ' + drop, 'Iload panel 0 0.1'].join('\n'), 'op', ''),
      assumption: assumptions,
    })),
  ];
}
function chargeGate(g: UniversalGraph, m: GraphModule, p: GraphPart, options: Options): SimulationJob[] {
  const ground = m.ground!;
  if (p.footprint !== 'DSBGA-25' || !/^TI\b/i.test(p.manufacturer ?? '') || p.endpoints.length !== 25)
    return [];
  const pinMap = new Map(p.endpoints.map((t) => [t.number, t]));
  const order =
    'GND IN PMID SW PGND BAT BAT PMID VINLS SYS ISET ILIM TS VINLS LS/LDO IPRETERM INT RESET PG# GND MR# CD# LSCTRL SDA SCL'.split(
      ' ',
    );
  if (order.some((name, i) => pinMap.get('ABCDE'[Math.floor(i / 5)] + ((i % 5) + 1))?.name !== name))
    return [];
  const at = (k: string) => pinMap.get(k)?.node ?? '';
  const input = at('A2'),
    bat = at('B1'),
    cd = at('E2');
  if (
    !input ||
    !bat ||
    !cd ||
    at('B2') !== bat ||
    new Set([ground, input, bat, cd]).size !== 4 ||
    ['A1', 'A5', 'D5', 'C1', 'C2', 'D1'].some((k) => at(k) !== ground)
  )
    return [];
  const states = ['CD 高电平禁止', 'CD 低电平且温度有效', 'CD 低电平且温度故障'];
  return [
    ...portBench(g, m, options),
    ...states.map((scenario, i): SimulationJob => {
      const high = i === 0,
        thermalFault = i === 2;
      // Only the CD logic endpoints are evaluated. TS fault is an independent register state.
      return {
        moduleId: m.id,
        mode: 'dc',
        refs: [p.id],
        devices: { [p.id]: 'gcharge' },
        nodes: { [ground]: '0', [input]: 'vin', [bat]: 'cell', [cd]: 'cd' },
        probe: 'i(vcell)',
        scenario,
        netlist: deck(
          [
            'Vinput vin 0 5',
            'Vref logic 0 1.8',
            'Vcd cd 0 ' + (high ? 1.8 : 0),
            'Vcell cell 0 3.6',
            'Gcharge vin cell logic cd ' + (thermalFault ? 0 : 0.01 / 1.8),
          ].join('\n'),
          'dc',
          'Vcell 3.4 3.9 0.01',
        ),
        assumption:
          'https://www.ti.com/lit/ds/symlink/bq25120a.pdf · 表 1、14 与 10.2。5 V 独立激励，ISET 接地按默认 10 mA；假设充电寄存器允许，CD 仅测 0/1.8 V 两态，温度状态为外加条件。' +
          (!at('C3') ? '风险：TS 未连网，不能确认温度有效，禁止据此认定可充电。' : '未求 TS 实际分压。') +
          '未模拟系统负载、寄存器通信、限流与充电时序',
      };
    }),
  ];
}
