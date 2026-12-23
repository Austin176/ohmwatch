// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const family = 'Discrete fixture';
function identify(p: GraphPart) {
  const match = (vendor: string, id: string, pkg: string, roles = '12') =>
    p.partNumber === id &&
    p.manufacturer?.split('(')[0] === vendor &&
    p.footprint === pkg &&
    p.endpoints.length === roles.length &&
    [...roles].every((role, i) => p.endpoints.find((e) => e.number === String(i + 1))?.name === role);
  function model(kind: string, source: string, parameters: Record<string, number>) {
    return { kind, source, parameters };
  }
  if (match('LUTE', '3425L300/48QR', '3425'))
    return model(
      'PTC fuse',
      'https://datasheet.lcsc.com/datasheet/pdf/767f005c0130584b980306f5d2d31c41.pdf?productCode=C54937109',
      { min: 0.01, max: 0.06, hold: 3 },
    );
  if (match('BHFUSE', 'BSMD1812-260-13.2V', '1812'))
    return model(
      'PTC fuse',
      '手册版本不一致 https://xonstorage.z8.web.core.windows.net/pdf/bhfuse_bsmd181220012v_apr22_xonlink.pdf https://xonstorage.z8.web.core.windows.net/pdf/bhfuse_bsmd181207533v_apr22_xonlink.pdf',
      { min: 0.01, max: 0.07, alternate: 0.05, hold: 2.6 },
    );
  if (match('KENTO', 'KT-0603R', '0603', 'CA'))
    return model('LED', '分销商参数 https://item.szlcsc.com/2659.html', { vf: 1.8, max: 2.4, amps: 0.02 });
  if (p.displayName === '1N4148WS_C727111' && match('TWGMC', '1N4148WS', p.footprint ?? '', 'CA'))
    return model(
      'Switching diode',
      '按供应商编码 C727111 与 A/C 识别，封装未核实，分销商参数 https://item.szlcsc.com/774216.html',
      { vf: 1.25, amps: 0.15 },
    );
  if (match('RUILON', '14D241K', '插件') && p.description?.includes('710pF@1kHz'))
    return model('Varistor', '原理图标称电容', { mov: 710e-12 });
  if (match('Littelfuse', 'SMAJ5.0CA', 'DO-214AC(SMA)'))
    return model(
      'TVS',
      'https://www.littelfuse.com/assetdocs/littelfuse_tvs_diode_smaj_datasheet?assetguid=13c2a823-03b8-4d1f-9ddc-9b44670aed9d',
      { it: 0.01, min: 6.4, max: 7, clamp: 9.2, ipp: 43.5 },
    );
  if (match('Brightking', 'SMDJ36CA/TR13', 'SMC(DO-214AB)'))
    return model(
      'TVS',
      '分销商参数 https://item.szlcsc.com/293616.html · 44.2 V 上界和 1 mA 条件参考同系列，待确认后缀 https://datasheet.lcsc.com/datasheet/pdf/1fa69770c37449e73f40ef1115c5fdef.pdf',
      {
        it: 0.001,
        min: 40,
        max: 44.2,
        clamp: 58.1,
        ipp: 51.6,
      },
    );
  if (match('onsemi', 'MM3Z6V2T1G', 'SOD-323', 'CA'))
    return model('Zener', 'https://www.onsemi.com/download/data-sheet/pdf/mm3z2v4t1-d.pdf', {
      vz: 6.2,
      min: 5.8,
      max: 6.6,
    });
  if (match('DIODES', 'BZT52C5V1S-7-F', 'SOD-323', 'CA'))
    return model('Zener', 'https://www.diodes.com/part/view/BZT52C5V1S', { vz: 5.1, min: 4.8, max: 5.4 });
  if (match('BOURNS', 'CDSOT23-SM712', 'SOT-23', '123'))
    return model('TVS', 'https://www.bourns.com/docs/Product-Datasheets/CDSOT23-SM712.pdf', { c: 75e-12 });
  if (match('muRata', 'PRG18BB101MB1RB', '0603'))
    return model(
      'PTC',
      'https://www.murata.com/-/media/webrenewal/products/thermistor/ptc/prg/bc-e0160j-prg18bbmb1rb-e.ashx?cvid=20231016060000000000&la=en-us',
      { r: 100, min: 80, max: 120 },
    );
  if (match('BOURNS', '3224W-1-103E', 'SMD-3P,4.8x3.5mm', '123'))
    return model('Trimmer', 'https://www.bourns.com/pdfs/3224.pdf', { pot: 10000 });
  if (match('BOCHEN', '3296W-1-104', '插件-3P,9.5x4.9mm', '123'))
    return model('Trimmer', 'https://www.mantech.co.za/datasheets/products/3296W_BOCHEN.pdf', {
      pot: 100000,
    });
  if (match('CJ', 'MMBT3904(RANGE:100-300)', 'SOT-23', '123'))
    return model('NPN', 'https://www.jscj-elec.com/gallery/file/MMBT3904%20SOT-23V2.pdf', {
      beta: 100,
      max: 300,
    });
  if (match('baocheng', 'SS34', 'SMA', 'CA'))
    return model('Schottky', '分销商参数 https://item.szlcsc.com/49200019.html', { vf: 0.55, amps: 3 });
  if (match('GOODWORK', 'SL10100', 'SMB', 'CA'))
    return model('Schottky', '分销商参数 https://item.szlcsc.com/3161004.html', { vf: 0.65, amps: 10 });
  if (
    /发光颜色:/.test(p.description ?? '') &&
    match(p.manufacturer?.split('(')[0] ?? '', p.partNumber ?? '', p.footprint ?? '', 'CA')
  ) {
    const vf = /正向压降\(Vf\):(\d+(?:\.\d+)?)V;/.exec(p.description ?? '');
    const ma = /正向电流:(\d+(?:\.\d+)?)mA;/.exec(p.description ?? '');
    if (vf && ma && +vf[1] > 0 && +vf[1] < 5 && +ma[1] > 0 && +ma[1] <= 100)
      return model('LED', '原理图 Vf 与电流组合假设，未确认同一测量条件', {
        vf: +vf[1],
        amps: +ma[1] / 1000,
      });
  }
}
function nets(p: GraphPart) {
  return [...p.endpoints].sort((a, b) => Number(a.number) - Number(b.number)).map((e) => e.node);
}
export function augmentDiscretes(g: UniversalGraph) {
  for (const p of g.parts) {
    if (
      !['Unknown', 'Varistor', 'TVS'].includes(p.kind) ||
      g.modules.some((m) => m.type === family && m.refs[0] === p.id) ||
      !p.fitted ||
      p.issues.length ||
      !p.partNumber ||
      !p.manufacturer ||
      !p.footprint
    )
      continue;
    const spec = identify(p);
    if (!spec) continue;
    const pins = nets(p),
      unique = [...new Set(pins)];
    if (
      unique.includes('') ||
      unique.length < 2 ||
      (spec.parameters.pot ? pins[0] === pins[2] : pins.length !== unique.length)
    )
      continue;
    if (spec.parameters.c && !g.nets.some((n) => n.id === pins[2] && n.ground)) continue;
    p.kind = spec.kind;
    g.modules.push({
      type: family,
      id: 'disc' + g.modules.length,
      inputs: pins,
      outputs: [],
      nets: unique,
      refs: [p.id],
      evidence: [spec.source],
      parameters: spec.parameters,
      dependencies: [],
      controls: [],
      shared: [],
      feedback: false,
      simulatable: false,
      missing: ['独立端口工况，缺实测及完整模型'],
      confidence: 0.7,
    });
  }
}
export function discreteBench(g: UniversalGraph, m: GraphModule, _options?: unknown): SimulationJob[] {
  if (m.type !== family) return [];
  const p = g.parts.find((t) => t.id === m.refs[0]);
  if (!p || !p.fitted || p.issues.length || nets(p).some((n, i) => n !== m.inputs[i]))
    throw Error('分立件映射失效');
  const spec = identify(p);
  if (!spec) throw Error('器件档案不匹配');
  const { r, c, beta, min, max, vz, vf, amps, pot, hold, alternate, mov, it, clamp, ipp } = spec.parameters;
  const [a, b, d] = m.inputs;
  function job(
    device: string,
    nodes: Record<string, string>,
    lines: string,
    probe: string,
    scenario: string,
    assumption: string,
    diagnostic = true,
  ): SimulationJob {
    const mode = c || mov ? 'ac' : 'op';
    return {
      moduleId: m.id,
      mode,
      refs: m.refs,
      nodes,
      devices: { [m.refs[0]]: device },
      netlist: deck(lines, mode, c ? '1 1e6 1e7' : mov ? '1 1e3 1e4' : ''),
      probe,
      scenario,
      diagnostic,
      assumption: m.evidence[0] + ' · ' + assumption + ' · 隔离台架，未验证板上偏置或器件完整功能',
    };
  }
  if (mov)
    return [
      job(
        'cmov',
        { [a]: 'line', [b]: '0' },
        'Vtest line 0 DC 0 AC 1\nCmov line 0 ' + mov,
        'i(vtest)',
        '1 kHz 输入导纳',
        '710 pF，第二点为理想外推，无交流市电或浪涌结论',
      ),
    ];
  if (hold)
    return (alternate ? [min, alternate, max] : [min, max]).map((res) =>
      job(
        'rfuse',
        { [a]: 'hi', [b]: '0' },
        'Itest 0 hi ' + hold + '\nRfuse hi 0 ' + res,
        'v(hi)',
        (res === min ? '初始最小' : '恢复后上界') + ' ' + res * 1000 + ' mΩ',
        '25 ℃ 固定电阻，按保持电流 ' + hold + ' A 估算瞬时压降，未建模热保护',
      ),
    );
  // Two conducting-branch fits only. No extrapolation below breakdown or outside the specified pulse.
  if (clamp)
    return [min, max].flatMap((v) => {
      const rd = (clamp - v) / (ipp - it);
      return [it, ipp].flatMap((i) =>
        [1, -1].map((sign) =>
          job(
            'xtvs',
            { [a]: 'io', [b]: '0' },
            'Itest 0 io ' +
              sign * i +
              '\nXtvs io 0 branch\n.subckt branch port ret\nRd port knee ' +
              rd +
              '\nVoff knee ret ' +
              sign * (v - it * rd) +
              '\n.ends',
            'v(io)',
            '击穿边界 ' + v + ' V · ' + sign * i + ' A',
            '仅双向 TVS 导通段，击穿与脉冲上限间的割线假设，脉冲峰值取静态快照，不代表持续耐流、热或能量能力',
          ),
        ),
      );
    });
  if (c)
    return [a, b].map((n, i) =>
      job(
        'cio',
        { [n]: 'io', [d]: '0' },
        'Vtest io 0 DC 0 AC 1\nCio io 0 ' + c,
        'i(vtest)',
        '通道 ' + (i + 1) + ' 对地导纳',
        '0 V 偏置，1 MHz 典型 75 pF，第二点外推，不测浪涌',
      ),
    );
  if (beta)
    return [beta, max].map((h) =>
      job(
        'qtest',
        { [a]: 'base', [b]: '0', [d]: 'collector' },
        'Vce collector 0 1\nIb 0 base ' +
          0.01 / h +
          '\nQtest collector base 0 sample\n.model sample NPN(BF=' +
          h +
          ')',
        'i(vce)',
        'hFE ' + h,
        '1 V、10 mA 增益边界，BF 近似 hFE，基极电流 10 mA/hFE，其他参数默认，不测饱和',
      ),
    );
  if (r)
    return [min, r, max].map((v) =>
      job(
        'rptc',
        { [a]: 'x', [b]: '0' },
        'Itest 0 x 1m\nRptc x 0 ' + v,
        'v(x)',
        '冷态 ' + v + ' Ω',
        '25 ℃ 电阻边界，1 mA，不含自热和跳闸',
      ),
    );
  if (pot)
    return [0.1, 0.5, 0.9].map((f) => {
      const tied = a === b || b === d,
        w = a === b ? 'hi' : b === d ? '0' : 'w';
      return job(
        'xpot',
        { [a]: 'hi', [b]: w, [d]: '0' },
        'Vtest hi 0 1\nXpot hi ' +
          w +
          ' 0 pot\n.subckt pot top tap bot\nRa top tap ' +
          pot * f +
          '\nRb tap bot ' +
          pot * (1 - f) +
          '\n.ends',
        tied ? 'i(vtest)' : 'v(w)',
        '滑臂 ' + f * 100 + '%',
        '假设 2 为滑臂，1 V，1 至 2 电阻占比 ' + f + '，忽略接触电阻',
        false,
      );
    });
  if (vz)
    return [min, vz, max].map((v) =>
      job(
        'dz',
        { [a]: 'k', [b]: '0' },
        'Itest 0 k 5m\nDz 0 k zref\n.model zref D(BV=' + v + ' IBV=5m)',
        'v(k)',
        '稳压 ' + v + ' V',
        '反向 5 mA，BV 取规格边界或标称值，非脉冲钳位模型',
      ),
    );
  const n = spec.kind === 'LED' ? 4 : 1;
  return (max ? [vf, max] : [vf]).map((point) => {
    const is = amps / Math.expm1(point / (n * 8.617333262e-5 * 300.15));
    return job(
      'df',
      { [a]: '0', [b]: 'an' },
      'Itest 0 an ' + amps + '\nDf an 0 forward\n.model forward D(IS=' + is + ' N=' + n + ' TNOM=27)',
      'v(an)',
      '正向规格点 ' + amps + ' A · ' + point + ' V',
      '按 ' + point + ' V @ ' + amps + ' A 单点拟合，假设 N=' + n + '、27 ℃，未测反向及温升',
    );
  });
}
