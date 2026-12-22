// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';
import { portBench } from './portBench.ts';

const series = (p: GraphPart, a: string, b: string) =>
  p.fitted && p.nodes.length === 2 && p.nodes.includes(a) && p.nodes.includes(b) && a !== b;
const ti = (p: GraphPart) => /^(TI\b|Texas Instruments\b|德州仪器)/i.test(p.manufacturer ?? '');
function pins(p: GraphPart, roles: string[]) {
  return (
    p.fitted &&
    !p.issues.length &&
    p.endpoints.length === roles.length &&
    roles.every((role, i) => p.endpoints.find((e) => e.number === String(i + 1))?.role === role)
  );
}
export function qualifyLdo(p: GraphPart, m: GraphModule) {
  if (
    ti(p) &&
    /^TLV70433DBV[RT]$/i.test(p.partNumber ?? '') &&
    p.footprint === 'SOT-23-5' &&
    pins(p, ['GND', 'IN', 'OUT', 'NC', 'NC']) &&
    p.endpoints.every((e) => e.role !== 'NC' || !e.node)
  ) {
    Object.assign(m.parameters, { Vout: 3.3, maxA: 0.15, minInput: 4.3, maxInput: 24 });
    m.evidence.push(
      'TLV70433 DBV 固定 3.3 V，按输入至少高出 1 V 筛查 · https://www.ti.com/lit/ds/symlink/tlv704.pdf',
    );
  }
}
export function addChannelModels(g: UniversalGraph) {
  for (const p of g.parts) {
    const lf = /^Littelfuse\b/i.test(p.manufacturer ?? '');
    const onsemi =
      /^onsemi\b/i.test(p.manufacturer ?? '') &&
      p.partNumber === 'ESD5B5.0ST1G' &&
      p.footprint === 'SOD-523' &&
      pins(p, ['1', '2']);
    const sp = lf && p.partNumber === 'SP1005-01WTG' && p.footprint === '0201' && pins(p, ['1', '2']);
    const can =
      lf && p.partNumber === 'SM24CANB-02HTG' && p.footprint === 'SOT-23' && pins(p, ['1', '2', '3']);
    if (!ti(p) && !onsemi && !sp && !can) continue;
    const esd =
      p.partNumber === 'ESD122DMXR' && p.footprint === 'X2-SON-3(0.6x1)' && pins(p, ['GND', 'IO1', 'IO2']);
    const tpd =
      p.partNumber === 'TPD2E001DRLR' &&
      p.footprint === 'SOT-553-5' &&
      pins(p, ['VIN', 'NC', 'IO1', 'GND', 'IO2']) &&
      p.endpoints.some((e) => e.number === '1' && e.name === 'VCC');
    if (!esd && !tpd && !onsemi && !sp && !can) continue;
    const at = (role: string) => p.endpoints.find((e) => e.role === role)?.node ?? '';
    const ground = at(can ? '3' : onsemi ? '2' : sp ? '1' : 'GND'),
      inputs = can ? [at('1'), at('2')] : sp ? [at('2')] : onsemi ? [at('1')] : [at('IO1'), at('IO2')],
      controls = tpd ? [at('VIN')] : [],
      nets = [ground, ...inputs, ...controls];
    if (
      nets.some((n) => !n) ||
      new Set(nets).size !== nets.length ||
      at('NC') ||
      !g.nets.some((n) => n.id === ground && n.ground) ||
      [...inputs, ...controls].some((id) => g.nets.some((n) => n.id === id && n.ground))
    )
      continue;
    p.kind = 'TVS';
    g.modules.push({
      id: 'esd' + g.modules.length,
      type: 'ESD loading',
      refs: [p.id],
      inputs,
      outputs: [],
      controls,
      nets,
      ground,
      simulatable: false,
      evidence: [
        onsemi
          ? 'https://www.onsemi.com/pdf/datasheet/esd5b5.0st1-d.pdf'
          : can
            ? 'https://www.littelfuse.com/assetdocs/littelfuse_tvs_diode_array_sm24canb_datasheet.pdf?assetguid=09dc84a6-1ff8-409f-a80f-5e92aedec8fe'
            : sp
              ? 'https://www.littelfuse.com/assetdocs/littelfuse_tvs_diode_array_sp1005_datasheet.pdf?assetguid=52a245c3-fc07-42d4-9891-4cdd6cceab3f'
              : 'https://www.ti.com/lit/ds/symlink/' + (esd ? 'esd122' : 'tpd2e001') + '.pdf',
      ],
      missing: ['无瞬态钳位、放电及浪涌参数验证'],
      confidence: 0.9,
      parameters: {
        c: can ? 30e-12 : onsemi ? 32e-12 : sp ? 23e-12 : esd ? 0.2e-12 : 1.5e-12,
        f: tpd ? 1e7 : 1e6,
        bias: tpd || sp ? 2.5 : 0,
        assumedFrequency: sp ? 1 : 0,
      },
      dependencies: [],
      shared: [],
      feedback: false,
    });
  }
}
type Options = { voltage?: number; loadOhms?: number; currentA?: number };
export function measuredBench(g: UniversalGraph, m: GraphModule, cfg: Options = {}): SimulationJob[] {
  if (m.type === 'ESD loading') {
    return m.inputs.map((n, i) => {
      const nodes: Record<string, string> = { [n]: 'io', [m.ground!]: '0' };
      const bias = m.parameters.bias;
      const lines = ['Vtest io 0 DC ' + bias + ' AC 1', 'Cio io 0 ' + m.parameters.c];
      return {
        moduleId: m.id,
        mode: 'ac',
        scenario: '通道 ' + (i + 1) + ' 输入导纳',
        diagnostic: true,
        refs: m.refs,
        nodes,
        devices: { [m.refs[0]]: 'cio' },
        probe: 'i(vtest)',
        netlist: deck(lines.join('\n'), 'ac', '1 ' + m.parameters.f + ' ' + m.parameters.f * 10),
        assumption:
          m.evidence[0] +
          ' · 仅单路输入电容典型值 ' +
          m.parameters.c +
          ' F，' +
          (m.controls.length ? '假设 VCC=5 V，偏置 2.5 V' : bias + ' V 偏置，25 ℃') +
          (m.parameters.assumedFrequency
            ? '，频率仅为假设，未测钳位'
            : '，仅首点对应数据手册频率，次点为理想外推，未测钳位'),
      };
    });
  }
  if (m.type !== 'Boundary' && m.type !== 'Divider') return [];
  const old = portBench(g, m, cfg);
  if (!old.length) return [];
  const part = (id: string) => g.parts.find((p) => p.id === id)!;
  const link = part(m.refs[0]);
  if (m.type === 'Divider') {
    const ntc = part(m.refs[1]);
    if (!ntc || !/NTC/i.test(ntc.partNumber ?? '') || !link.si || !m.ground) return [];
    const value = /阻值[:：]([\d.]+)(k?)Ω/i.exec(ntc.description ?? '');
    const betas = [
      ...new Set(
        [
          /B值\(25℃\/50℃\)[:：](\d+)K/.exec(ntc.description ?? '')?.[1],
          /\b(\d{4})K\b/.exec(ntc.displayName ?? '')?.[1],
        ]
          .filter(Boolean)
          .map(Number),
      ),
    ];
    if (!value || !betas.length) return [];
    const r25 = Number(value[1]) * (value[2] ? 1000 : 1);
    for (const beta of betas)
      for (const temp of [25, 37.5, 50]) {
        if (temp === 25 && beta !== betas[0]) continue;
        const r = r25 * Math.exp(beta * (1 / (temp + 273.15) - 1 / 298.15));
        if (!(r > 0 && Number.isFinite(r))) continue;
        const v = cfg.voltage ?? 3.3;
        old.push({
          moduleId: m.id,
          mode: 'op',
          scenario: temp + ' ℃ · B=' + beta,
          refs: m.refs,
          nodes: { [m.inputs[0]]: 'src', [m.outputs[0]]: 'out', [m.ground]: '0' },
          devices: { [link.id]: 'rtop', [ntc.id]: 'rntc' },
          netlist: deck(
            [
              'Vtest src 0 ' + v,
              'Rtop src out ' + link.si,
              'Rntc out 0 ' + r,
              ...(cfg.loadOhms ? ['Rload out 0 ' + cfg.loadOhms] : []),
            ].join('\n'),
            'op',
            '',
          ),
          probe: 'v(out)',
          assumption:
            'NTC 分压温度等效，' +
            v +
            ' V · R25=' +
            r25 +
            ' Ω，25–50 ℃ 单 B 近似，未计自热。' +
            (betas.length > 1 ? '原图 B 参数冲突，分支比较，实际曲线 UNKNOWN' : 'B 参数取自原图'),
        });
      }
    return old;
  }
  if (link.si !== 0) return [];
  for (const tap of link.nodes) {
    const ldos = g.modules.filter(
      (x) => x.type === 'LDO' && x.inputs[0] === tap && x.parameters.Vout && x.ground,
    );
    if (ldos.length === 1) {
      const ldo = ldos[0],
        ic = part(ldo.refs[0]),
        ground = ldo.ground!,
        out = ldo.outputs[0];
      const src = link.nodes.find((n) => n !== tap)!;
      if (
        !src ||
        new Set([src, tap, out, ground]).size !== 4 ||
        g.nets.some((n) => [src, tap, out].includes(n.id) && n.ground)
      )
        continue;
      if (
        !g.parts.some(
          (p) => p.fitted && p.kind === 'Connector' && p.nodes.includes(src) && p.nodes.includes(ground),
        )
      )
        continue;
      if (
        !/^TLV70433DBV[RT]$/i.test(ic.partNumber ?? '') ||
        !ti(ic) ||
        !pins(ic, ['GND', 'IN', 'OUT', 'NC', 'NC'])
      )
        continue;
      const caps = ldo.refs
        .slice(1)
        .map(part)
        .filter(
          (p) => p.kind === 'C' && p.si && p.si > 0 && (series(p, tap, ground) || series(p, out, ground)),
        );
      if (!caps.some((p) => p.nodes.includes(out)) || !caps.some((p) => p.nodes.includes(tap))) continue;
      const v = cfg.voltage ?? 5,
        load = cfg.loadOhms ?? 1000;
      if (v < 4.3 || v > 24 || 3.3 / load > 0.15) continue;
      const nodes: Record<string, string> = { [src]: 'src', [tap]: 'input', [ground]: '0', [out]: 'out' };
      const devices: Record<string, string> = { [ic.id]: 'ereg', [link.id]: 'vlink' };
      const lines = [
        'Vinput src 0 ' + v,
        'Vlink src input 0',
        'Ereg target 0 input 0 ' + 3.3 / v,
        'Vsense target out 0',
        'Fdraw input 0 Vsense 1',
        'Rload out 0 ' + load,
      ];
      caps.forEach((p, i) => {
        devices[p.id] = 'c' + i;
        lines.push(['c' + i, ...p.nodes.map((n) => nodes[n]), p.si].join(' '));
      });
      old.push({
        moduleId: m.id,
        mode: 'op',
        scenario: '连接器至稳压负载',
        nodes,
        devices,
        refs: Object.keys(devices),
        probe: 'i(vlink)',
        netlist: deck(lines.join('\n'), 'op', ''),
        assumption:
          '原图端口、零欧跳线、TLV70433 及输入输出电容联解。输入 ' +
          v +
          ' V，负载 ' +
          load +
          ' Ω，3.3 V 定点等效，忽略静态电流、瞬态及限流。https://www.ti.com/lit/ds/symlink/tlv704.pdf',
      });
      return old;
    }
    const adc = link.nodes.find((n) => n !== tap)!;
    const branches = g.parts.filter((p) => p.fitted && p.nodes.includes(tap) && p !== link);
    const resistors = branches.filter((p) => p.kind === 'R' && p.si && p.si > 0);
    if (
      resistors.length !== 2 ||
      branches.length !== 3 ||
      !g.nets.some((n) => n.id === adc && !n.ground && n.members.length === 2)
    )
      continue;
    const ground = g.nets.find((n) => n.ground && resistors.some((p) => series(p, tap, n.id)))?.id;
    if (!ground || !g.nets.some((n) => n.id === tap && !n.ground)) continue;
    const low = resistors.find((p) => series(p, tap, ground))!,
      high = resistors.find((p) => p !== low)!;
    const rail = high.nodes.find((n) => n !== tap);
    const c = branches.find((p) => p.kind === 'C' && p.si && p.si > 0 && series(p, tap, ground));
    if (
      !rail ||
      !c ||
      !series(high, tap, rail) ||
      !g.nets.some((n) => n.id === rail && !n.ground) ||
      new Set([tap, rail, ground, adc]).size !== 4
    )
      continue;
    const v = cfg.voltage ?? 1,
      load = cfg.loadOhms ?? 1e6;
    const tau = c.si! / (1 / high.si! + 1 / low.si! + 1 / load);
    const lines = [
      'Rhi src tap ' + high.si,
      'Rlo tap 0 ' + low.si,
      'Cfilter tap 0 ' + c.si,
      'Vlink tap adc 0',
      'Rload adc 0 ' + load,
    ];
    const common = {
      moduleId: m.id,
      refs: [link.id, high.id, low.id, c.id],
      nodes: { [rail]: 'src', [tap]: 'tap', [adc]: 'adc', [ground]: '0' },
      devices: { [link.id]: 'vlink', [high.id]: 'rhi', [low.id]: 'rlo', [c.id]: 'cfilter' },
      probe: 'v(adc)',
      assumption:
        '原图分压、滤波及零欧联解，假设输入 ' +
        v +
        ' V 和接收端 ' +
        load +
        ' Ω，不含芯片采样开关，τ=' +
        tau +
        ' s',
    };
    old.push(
      {
        ...common,
        mode: 'op',
        scenario: '带载分压',
        netlist: deck(['Vtest src 0 ' + v, ...lines].join('\n'), 'op', ''),
      },
      {
        ...common,
        mode: 'tran',
        scenario: '采样建立时间',
        netlist: deck(
          ['Vtest src 0 PWL(0 0 ' + tau / 1000 + ' ' + v + ')', ...lines].join('\n'),
          'tran',
          tau / 100 + ' ' + tau * 8,
        ),
      },
    );
    return old;
  }
  return [];
}
