// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck, type Analysis } from './spice.ts';

const family = 'Device characterization';
type Profile = {
  source: string;
  pins: string[];
  parameters: Record<string, number>;
  kind: string;
};
function identify(g: UniversalGraph, p: GraphPart): Profile | undefined {
  if (!p.fitted || p.issues.length) return;
  const at = (n: number) => {
    const pins = p.endpoints.filter((e) => e.number === String(n));
    return pins.length === 1 ? pins[0] : undefined;
  };
  const net = (n: number) => at(n)?.node ?? '';
  const ground = (n: number) => g.nets.some((t) => t.id === net(n) && t.ground);
  const same = (i: number, j: number) => net(i) === net(j);
  const match = (vendor: string, part: string, pkg: string, roles: string) =>
    p.manufacturer?.split('(')[0] === vendor &&
    p.partNumber === part &&
    p.footprint === pkg &&
    roles.split(' ').length === p.endpoints.length &&
    roles.split(' ').every((name, i) => at(i + 1)?.name === name);
  function profile(
    kind: string,
    source: string,
    index: number[],
    parameters: Record<string, number>,
  ): Profile | undefined {
    const pins = index.map(net);
    if (pins.includes('') || new Set(pins).size !== index.length || index.slice(1).some(ground)) return;
    return { pins, source, kind, parameters };
  }
  if (match('CJ', 'UMH3N', 'SC-70-6(SOT-363)', 'E B C E B C') && same(1, 5) && same(2, 4) && !ground(1))
    return profile(
      'Cross coupled NPN',
      'https://www.jlc-smt.com/lcsc/562 · C62892，仅用于核对型号，内部参数及交叉配对为假设',
      [1, 2, 3, 6],
      { cross: 1 },
    );
  if (
    !p.manufacturer &&
    p.partNumber === 'EC1106S' &&
    p.footprint === 'EC1106S' &&
    p.endpoints.length === 7 &&
    ['A', 'C', 'B', 'E', 'D', 'EP', 'EP'].every((role, i) => at(i + 1)?.name === role) &&
    same(2, 4) &&
    ground(2) &&
    !net(6) &&
    !net(7)
  )
    return profile(
      'Rotary contacts',
      'https://www.etcelectronics.net/productdetail/etc4-ec1106s-100002106 · 同系列参考，BOM 未提供厂家',
      [2, 1, 3, 5],
      { encoder: 1 },
    );
  if (match('SHOU HAN', 'MSS22D18G2 125', '插件', '1 2 3 4 5 6') && !net(3) && !net(4) && !ground(1))
    return profile(
      'Double pole selector',
      'https://www.lcsc.com/product-detail/Slide-Switches_SHOU-HAN-MSS22D18G2-125_C2906278.html',
      [1, 2, 5, 6],
      { selector: 1 },
    );
  if (
    match('HMTCONN', 'TS2011C-411-03528', 'SMD-4P,4.8x2mm', '1 2 3 4') &&
    ground(3) &&
    same(3, 4) &&
    !ground(1)
  )
    return profile('Momentary contact', 'https://www.lcsc.com/product-detail/C42400804.html', [1, 2], {
      momentary: 1,
    });
  if (match('华能', 'MLT-8530', 'SMD,8.5x8.5mm', '+ 2 3 4') && !net(3) && !net(4))
    return profile(
      'Buzzer coil',
      'https://www.adrirobot.it/wp-content/uploads/2022/03/Datasheet_MLT-8530-speaker.pdf#page=2',
      [2, 1],
      { coil: 16, hz: 2700, peak: 3.6 },
    );
  if (match('FUET', 'FUET-4020', 'SMD,4x4mm', '+ 2') && ground(2))
    return profile('Buzzer coil', 'https://www.fsdzsz.com/eng/product/2_108', [2, 1], {
      coil: 17,
      hz: 4000,
      peak: 3,
    });
  if (match('CHEVRON', 'SBT2410 T7A 250V', 'SMD', '1 2'))
    return profile('Fuse path', 'https://secretspecs.com/brand/chevron/fuses/', [1, 2], { fuseA: 7 });
  if (match('HXY MOSFET', 'SS54', 'SMB', '1 2'))
    return profile(
      'Schottky port',
      'https://www.lcsc.com/product-detail/Schottky-Diodes_HXY-MOSFET-SS54_C5200096.html',
      [2, 1],
      { vf: 0.55, amp: 5, rs: 0.02, ideality: 1.1 },
    );
  // With pin 2 open, only diode 1 has a closed measurement path.
  if (match('Nexperia', 'BAT54SW,115', 'SOT-323', '1 2 3') && !net(2) && ground(1))
    return profile(
      'Schottky port',
      'https://assets.nexperia.com/documents/data-sheet/BAT54SW.pdf#page=1',
      [1, 3],
      { vf: 0.8, amp: 0.1, rs: 3, ideality: 1.1 },
    );
  if (
    !p.manufacturer &&
    p.partNumber === 'LED_0603-R' &&
    p.footprint === '0603' &&
    p.endpoints.length === 2 &&
    at(1)?.name === 'A' &&
    at(2)?.name === 'C' &&
    ground(2)
  )
    return profile('LED port', 'BOM 红色 0603，未提供厂家曲线', [2, 1], {
      vf: 2,
      amp: 0.005,
      rs: 10,
      ideality: 2,
      led: 1,
    });
  if (match('Nexperia', 'PESD5V0L4UG,115', 'SOT-353', '1 2 3 4 5') && ground(2))
    return profile(
      'ESD array',
      'https://assets.nexperia.com/documents/data-sheet/PESDXL4UF_G_W.pdf#page=2',
      [2, 1, 3, 4, 5],
      { pf: 16, maximum: 19 },
    );
  if (
    match('Littelfuse', 'SP3012-04UTG', 'UDFN-10(1x2.5)', '1 2 GND 4 5 6 7 GND 9 10') &&
    ground(3) &&
    same(3, 8) &&
    [6, 7, 9, 10].every((n) => !net(n))
  )
    return profile(
      'ESD array',
      'https://www.littelfuse.com/assetdocs/littelfuse-esd-and-port-protection-design-guide?assetguid=669a5b3c-80d9-4061-b269-aaae9b429959#page=16',
      [3, 1, 2, 4, 5],
      { pf: 0.5 },
    );
  if (
    match('GOODWORK', 'RCLAMP0522P', 'DFN1610-6L', '1 2 3 4 5 6') &&
    ground(3) &&
    same(3, 4) &&
    same(1, 6) &&
    same(2, 5)
  )
    return profile(
      'ESD array',
      'https://atta.szlcsc.com/upload/public/pdf/source/20240924/EDAE197F978AE44558E68FD643D0AE09.pdf#page=2',
      [3, 1, 2],
      { pf: 0.9 },
    );
  if (match('Littelfuse', 'SMBJ24A', 'DO-214AA', '1 2') && ground(2))
    return profile(
      'TVS',
      'https://www.littelfuse.com/~/media/electronics/datasheets/tvs_diodes/littelfuse_tvs_diode_smbj_datasheet.pdf.pdf#page=2',
      [2, 1],
      { min: 26.7, max: 29.5, clamp: 38.9, ipp: 15.4, it: 0.001 },
    );
  if (match('UMW', '78L12', 'SOT-89-3', 'OUTPUT GND INPUT') && ground(2))
    return profile(
      'Linear regulator',
      'https://www.umw-ic.com/static/pdf/062a960ee18cb68d3d22b8d04f842f45.pdf#page=5',
      [2, 1, 3],
      { vout: 12 },
    );
  if (
    match('onsemi', 'LM393DR2G', 'SOIC-8', 'OUT/A IN/A/2 IN/A GND IN/B IN/B/2 OUT/B VCC') &&
    ground(4) &&
    same(1, 7)
  )
    return profile(
      'Dual comparator',
      'https://www.onsemi.com/pdf/datasheet/lm393-d.pdf',
      [4, 1, 2, 3, 5, 6, 8],
      { supply: 5 },
    );
  if (
    match('xysemi', 'XB8886A', 'SOIC-8-EP', 'VM VM VM VM GND VDD GND GND EP') &&
    same(1, 2) &&
    same(1, 3) &&
    same(1, 4) &&
    same(5, 7) &&
    same(5, 8) &&
    same(5, 9)
  )
    return profile(
      'Battery protector',
      'https://xonstorage.blob.core.windows.net/pdf/xysemi_xb8886a_xonjuly20_20_link.pdf#page=1',
      [1, 5, 6],
      { ron: 0.0085, iq: 3e-6 },
    );
  if (
    p.manufacturer?.split('(')[0] === 'ST' &&
    p.partNumber === 'STM32G031F8P6' &&
    p.footprint === 'TSSOP-20' &&
    p.endpoints.length === 20 &&
    at(4)?.name === 'VDD/VDDA' &&
    at(5)?.name === 'VSS/VSSA' &&
    ground(5) &&
    at(18)?.name === 'PA13' &&
    at(19)?.name === 'PA15/PA14-BOOT0' &&
    net(4) &&
    !ground(4) &&
    !same(4, 18) &&
    !same(4, 19)
  )
    return profile(
      'MCU input',
      'https://www.st.com/resource/en/datasheet/stm32g031f6.pdf#page=71',
      [5, 18, 19],
      { pf: 5 },
    );
}
export function augmentExtra(g: UniversalGraph) {
  for (const p of g.parts) {
    if (
      !['Unknown', 'TVS', 'Button'].includes(p.kind) ||
      g.modules.some((m) => m.type === family && m.refs.includes(p.id))
    )
      continue;
    const spec = identify(g, p);
    if (!spec) continue;
    p.kind = spec.kind;
    g.modules.push({
      type: family,
      id: 'char' + g.modules.length,
      refs: [p.id],
      nets: [...spec.pins],
      inputs: spec.pins,
      outputs: [],
      evidence: [spec.source],
      parameters: spec.parameters,
      dependencies: [],
      controls: [],
      shared: [],
      feedback: false,
      simulatable: false,
      missing: ['独立端口测量，缺完整功能与实板校准'],
      confidence: 0.7,
    });
  }
}
export function extraBench(g: UniversalGraph, m: GraphModule, _opts?: unknown): SimulationJob[] {
  if (m.type !== family) return [];
  const part = g.parts.find((p) => p.id === m.refs[0]);
  const spec = part && identify(g, part);
  if (
    !spec ||
    m.refs.length !== 1 ||
    spec.pins.length !== m.inputs.length ||
    spec.pins.some((v, i) => v !== m.inputs[i])
  )
    throw Error('器件或引脚已改变，需重建台架');
  const [ref, a, b] = spec.pins;
  const { pf, maximum, min, max, clamp, ipp, it, vout, ron, iq, supply } = spec.parameters;
  function job(
    device: string,
    nodes: Record<string, string>,
    lines: string[],
    probe: string,
    scenario: string,
    detail: string,
    mode: Analysis = 'op',
    params = '',
  ): SimulationJob {
    return {
      moduleId: m.id,
      mode,
      refs: m.refs,
      nodes,
      devices: { [m.refs[0]]: device },
      probe,
      scenario,
      diagnostic: true,
      netlist: deck(lines.join('\n'), mode, params),
      assumption: spec!.source + ' · ' + detail + ' · 独立台架，未验证完整功能或板上工况',
    };
  }
  const { cross, encoder, selector, momentary, coil, hz, peak } = spec.parameters;
  const c = spec.pins[3];
  if (cross)
    return [
      job(
        'q1',
        { [ref]: 'ea', [a]: 'eb', [b]: 'cb', [c]: 'ca' },
        [
          'Vcc vcc 0 3.3',
          'Va ea 0 PULSE(0 3.3 10u 10n 10n 9.99u 20u)',
          'Vb eb 0 PULSE(0 3.3 20u 10n 10n 19.99u 40u)',
          'Ra vcc ca 10k',
          'Rb vcc cb 10k',
          'RinA eb ba 4.7k',
          'RinB ea bb 4.7k',
          'Q1 ca ba ea dual',
          'Q2 cb bb eb dual',
          '.model dual NPN(BF=100 IS=1e-14)',
        ],
        'v(ca)',
        '双 NPN 交叉控制 00/10/01/11',
        '按符号 E/B/C 与 1-2-6、4-5-3 假设，3.3 V 逻辑、10 kΩ 上拉、4.7 kΩ 输入，检查两路互斥，未验证启动时序',
        'tran',
        '100n 39u',
      ),
    ];
  if (encoder)
    return [false, true].map((reverse) =>
      job(
        'ma',
        { [ref]: '0', [a]: 'a', [b]: 'b', [c]: 'key' },
        [
          'Vcc vcc 0 3.3',
          'Ra vcc a 10k',
          'Rb vcc b 10k',
          'Rkey vcc key 10k',
          'Va ga 0 PULSE(0 1 ' + (reverse ? 2 : 1) + 'm 1u 1u 2m 6m)',
          'Vb gb 0 PULSE(0 1 ' + (reverse ? 1 : 2) + 'm 1u 1u 2m 6m)',
          'Vk gk 0 PULSE(0 1 4.5m 1u 1u 1m 6m)',
          'Ma a ga 0 0 touch',
          'Mb b gb 0 0 touch',
          'Mk key gk 0 0 touch',
          '.model touch NMOS(VTO=0.5 KP=20)',
        ],
        'v(a)',
        (reverse ? 'B' : 'A') + ' 相领先与独立按压',
        '假设 3.3 V、10 kΩ 上拉，1 ms 相差，NMOS 下拉等效触点，无抖动、机械定位和实测转速',
        'tran',
        '10u 6m',
      ),
    );
  if (selector)
    return [true, false].map((on) =>
      job(
        'ra',
        { [ref]: 'in1', [a]: 'out1', [b]: 'in2', [c]: 'out2' },
        [
          'V1 in1 0 1',
          'V2 in2 0 1',
          'Ra in1 out1 ' + (on ? '0.05' : '1e10'),
          'Rb in2 out2 ' + (on ? '1e10' : '0.05'),
          'Rl1 out1 0 1k',
          'Rl2 out2 0 1k',
        ],
        'v(out1)',
        on ? '1–2 闭合' : '5–6 闭合',
        '假设 2、5 为公共端，3、4 悬空，双极各 1 V、1 kΩ 夹具，50 mΩ 接触，不含换挡过程',
      ),
    );
  if (momentary)
    return [true, false].map((on) =>
      job(
        'rkey',
        { [ref]: 'out', [a]: 'in' },
        ['V1 in 0 1', 'Rkey in out ' + (on ? '0.1' : '1e10'), 'Rl out 0 1k'],
        'v(out)',
        on ? '按下' : '释放',
        '1–2 触点假设，3、4 同地视作安装脚，1 V、1 kΩ，接触 0.1 Ω',
      ),
    );
  if (coil)
    return [coil - 3, coil, coil + 3].map((r) =>
      job(
        'rcoil',
        { [ref]: '0', [a]: 'plus' },
        [
          'Vdrive plus 0 PULSE(0 ' + peak + ' 10u 100n 100n ' + (0.5 / hz - 1e-7) + ' ' + 1 / hz + ')',
          'Rcoil plus mid ' + r,
          'Lcoil mid 0 1m',
        ],
        'i(vdrive)',
        hz + ' Hz 线圈 ' + r + ' Ω',
        '额定峰值 ' + peak + ' V，50% 占空比，电感假设 1 mH，仅线圈电流，不含声压、反电动势耦合或热效应',
        'tran',
        '1u 2m',
      ),
    );
  const { fuseA, vf, amp, rs, ideality, led } = spec.parameters;
  if (fuseA)
    return [0.01, 0.05].map((r) =>
      job(
        'rfuse',
        { [ref]: '0', [a]: 'out' },
        ['Itest 0 out 0', 'Rfuse out 0 ' + r],
        'v(out)',
        '保险丝未熔断 ' + r + ' Ω',
        '按型号电流扫描，冷态电阻为假设，未建模发热、熔断和分断能力',
        'dc',
        'Itest 0 ' + fuseA + ' 0.07',
      ),
    );
  if (vf) {
    // Single-point Shockley approximation at the SPICE nominal temperature.
    const sat = amp / Math.expm1((vf - amp * rs) / (ideality * 8.617333262e-5 * 300.15));
    const forward = !!led;
    const pin = forward
      ? '阳极 1、阴极 2，电气参数全部假设，无光学模型'
      : amp === 5
        ? '假设 2 阳极、1 阴极，目录单点'
        : '1 阳极、3 阴极，仅第一结，2 悬空，采用 25°C 脉冲上限作拟合参考';
    return [
      job(
        'dport',
        { [ref]: '0', [a]: 'tip' },
        [
          forward ? 'Itest 0 tip 0' : 'Itest tip 0 0',
          forward ? 'Dport tip 0 df' : 'Dport 0 tip df',
          '.model df D(Is=' + sat + ' N=' + ideality + ' Rs=' + rs + ')',
        ],
        'v(tip)',
        '正向伏安 ' + amp + ' A',
        pin +
          '，拟合 ' +
          amp +
          ' A / ' +
          vf +
          ' V，理想因子与串阻为假设，27°C 静态近似，无反向、热或额定能力验证',
        'dc',
        'Itest 0 ' + amp + ' ' + amp / 100,
      ),
    ];
  }
  if (pf)
    return spec.pins
      .slice(1)
      .flatMap((n) =>
        (maximum ? [pf, maximum] : [pf]).map((c) =>
          job(
            'cport',
            { [ref]: '0', [n]: 'io' },
            ['Vtest io 0 DC 0 AC 1', 'Cport io 0 ' + c + 'p'],
            'i(vtest)',
            n + ' 对地电容 ' + c + ' pF',
            '1 MHz 参考，10 MHz 理想外推，单端加载，忽略互容、保护和逻辑',
            'ac',
            '1 1meg 10meg',
          ),
        ),
      );
  if (ipp)
    return [min, max].map((v) => {
      const r = (clamp - v) / (ipp - it);
      return job(
        'rslope',
        { [ref]: '0', [a]: 'line' },
        ['Itest 0 line 1m', 'Rslope line knee ' + r, 'Vknee knee 0 ' + (v - r * it)],
        'v(line)',
        '反向击穿 ' + v + ' V',
        '假设 1 阴极 2 阳极，按手册 15.4 A（BOM 15.5 A）对击穿与钳位两点线性插值，不代表持续工作或浪涌能力',
        'dc',
        'Itest 1m 15.4 0.15399',
      );
    });
  if (vout)
    return [14.5, 27].map((v) =>
      job(
        'fpass',
        { [ref]: '0', [a]: 'out', [b]: 'vin' },
        ['Vin vin 0 ' + v, 'Vreg out 0 ' + vout, 'Fpass 0 vin Vreg 1', 'Iload out 0 1m'],
        'i(vin)',
        v + ' V 输入负载扫描',
        '12 V 额定稳压区的电流传递，忽略静态电流、调整率、压差和热限制',
        'dc',
        'Iload 1m 40m 1m',
      ),
    );
  if (ron)
    return [
      job(
        'rpath',
        { [ref]: '0', [a]: 'bat', [b]: 'vdd' },
        ['Vcell vdd bat 3.7', 'Iq vdd bat ' + iq, 'Rpath bat 0 ' + ron, 'Itest 0 bat 0'],
        'v(bat)',
        '双向导通压降',
        '假设 3.7 V 已导通，±1 A 小信号电阻近似，未覆盖保护动作',
        'dc',
        'Itest -1 1 0.05',
      ),
    ];
  if (supply)
    return [
      job(
        'ma',
        Object.fromEntries(spec.pins.map((n, i) => [n, ['0', 'out', 'am', 'ap', 'bp', 'bm', 'vcc'][i]])),
        [
          'Vcc vcc 0 ' + supply,
          'Rpull vcc out 10k',
          'Vam am 0 1',
          'Vbm bm 0 1',
          'Vap ap 0 PULSE(0.9 1.1 10u 100n 100n 10u 20u)',
          'Vbp bp 0 PULSE(0.9 1.1 20u 100n 100n 20u 40u)',
          'Ea ga 0 am ap 30',
          'Eb gb 0 bm bp 30',
          'Ma out ga 0 0 sink',
          'Mb out gb 0 0 sink',
          '.model sink NMOS(VTO=1 KP=0.01)',
        ],
        'v(out)',
        '双比较器共用开集电极输出 00/10/01/11',
        '10 kΩ 上拉，1 V 阈值，MOS 等效下拉只验证逻辑，未校准饱和电压与延时',
        'tran',
        '100n 39u',
      ),
    ];
  return [];
}
