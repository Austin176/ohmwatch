// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';
import { portBench } from './portBench.ts';

const pin = (p: GraphPart, i: number, name: string) => {
  const es = p.endpoints.filter((e) => e.number === String(i));
  return es.length === 1 && es[0].name === name ? es[0].node : '';
};
const other = (q: GraphPart, n: string) => q.nodes.find((x) => x !== n) || '';
const usable = (p: GraphPart) => p.fitted && !p.issues.length;
const mt = 'https://xonstorage.z8.web.core.windows.net/pdf/xianaerosemitech_mt3608_apr22_xonlink.pdf';
export function modesBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number; loadOhms?: number; currentA?: number } = {},
): SimulationJob[] {
  if (cfg.voltage !== undefined || cfg.currentA !== undefined || cfg.loadOhms !== undefined) return [];
  const p = g.parts.find((q) => q.id === m.refs[0]);
  if (!p || !usable(p)) return [];
  const pn = p.partNumber;
  const jobs: SimulationJob[] = [];
  const at = (i: number, name: string) => pin(p, i, name);
  function passive(kind: string, n: string, end?: string) {
    const matches = g.parts.filter(
      (q) =>
        usable(q) &&
        q.kind === kind &&
        q.nodes.length === 2 &&
        q.nodes.includes(n) &&
        (end === undefined || q.nodes.includes(end)) &&
        Number.isFinite(q.si) &&
        q.si! > 0,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  function add(
    scenario: string,
    source: string,
    note: string,
    nets: Record<string, string>,
    devices: Record<string, string>,
    lines: string[],
    probe: string,
    mode: SimulationJob['mode'] = 'op',
    params = '',
  ) {
    const nodes = Object.fromEntries(Object.entries(nets).map(([alias, n]) => [n, alias]));
    if (nodes[''] !== undefined || Object.keys(nodes).length !== Object.keys(nets).length) return;
    jobs.push({
      scenario,
      moduleId: m.id,
      nodes,
      devices,
      refs: Object.keys(devices),
      netlist: deck(lines.join('\n'), mode, params),
      probe,
      mode,
      assumption: '局部功能等效 · ' + note + ' · 未覆盖完整芯片或整板 · ' + source,
    });
  }
  if (m.type === 'VIN-OUT' && pn === 'OT3EL89CJI-111YLC-12M' && at(1, 'Tri-state') === at(4, 'VDD')) {
    for (const ppm of [0, -20, 20]) {
      const t = 1 / (12e6 * (1 + ppm * 1e-6));
      add(
        'CMOS ' + ppm + ' ppm',
        'https://www.lcsc.com/product-detail/C7425459.html',
        '使能接电源，假设3.3V、50%占空、1ns边沿、50Ω驱动、15pF负载，未模拟起振',
        { 0: at(2, 'GND'), vdd: at(4, 'VDD'), out: at(3, 'OUT') },
        { [p.id]: 'Ebuf' },
        [
          'Vdd vdd 0 3.3',
          'Vgate gate 0 pulse(0 1 2n 1n 1n ' + (t / 2 - 1e-9) + ' ' + t + ')',
          'Ebuf clk 0 gate 0 3.3',
          'Rout clk out 50',
          'Cload out 0 15p',
        ],
        'v(out)',
        'tran',
        '0.25n 500n',
      );
    }
  }
  if (m.type === 'VIN-OUT' && pn === 'LMA2718T421-OA5-2' && at(2, 'GND') === at(3, 'GND') && at(4, 'VDD')) {
    const out = at(1, 'OUT'),
      c = passive('C', out);
    if (c && other(c, out) !== at(4, 'VDD'))
      for (const db of [-42, -43, -41])
        add(
          '1Pa ' + db + ' dBV',
          'https://doc.chipmall.com/datasheet/rev_2412070333_linkmems-lma2718t421-oa5-2_c91957913.pdf',
          '1kHz灵敏度，假设已供电、300Ω源阻抗及10kΩ接收端，仅交流小信号',
          { 0: at(2, 'GND'), mic: out, out: other(c, out) },
          { [p.id]: 'Emic', [c.id]: 'Cac' },
          [
            'Vpa pa 0 AC 1',
            'Emic sig 0 pa 0 ' + 10 ** (db / 20),
            'Rsrc sig mic 300',
            'Cac mic out ' + c.si,
            'Rload out 0 10k',
          ],
          'v(out)',
          'ac',
          '10 1000 10000',
        );
  }
  if (m.type === 'Polarized port' && pn === 'LTST-C190KGKT') {
    const an = at(2, '+'),
      r = passive('R', an);
    if (r)
      for (const vf of [1.9, 2.4])
        add(
          'Vf ' + vf + 'V @20mA',
          'https://xonstorage.z8.web.core.windows.net/pdf/liteon_ltstc190kgkt_apr22_xonlink.pdf',
          '单点拟合，假设N=4和理想3.3V驱动，未标定弱电流或亮度',
          { 0: at(1, '-'), led: an, src: other(r, an) },
          { [p.id]: 'Dled', [r.id]: 'Rlim' },
          [
            'Vin src 0 0',
            'Rlim src led ' + r.si,
            'Dled led 0 green',
            '.model green D(N=4 Is=' + 0.02 / Math.expm1(vf / (4 * 0.025865)) + ')',
          ],
          'i(vin)',
          'dc',
          'Vin 0 3.3 0.01',
        );
  }
  if (m.type === 'Reset' && pn === 'ESP-12F(ESP8266MOD)') {
    const reset = at(1, 'RST'),
      vdd = at(8, 'VCC'),
      r = passive('R', reset, vdd);
    if (r)
      for (const c of ['10p', '1n'])
        add(
          'RST ' + c,
          'https://www.espressif.com/sites/default/files/documentation/esp8266_hardware_design_guidelines_en.pdf',
          '外部开漏复位1ms，假设50k内拉及端口总电容' + c + '，未判定固件启动',
          { 0: at(9, 'GND'), vdd, rst: reset },
          { [p.id]: 'Rinternal', [r.id]: 'Rpull' },
          [
            'Vdd vdd 0 3.3',
            'Rinternal vdd rst 50k',
            'Rpull vdd rst ' + r.si,
            'Cpin rst 0 ' + c,
            'Vctrl ctl 0 pulse(0 3.3 100u 10n 10n 1m 2m)',
            'Mreset rst ctl 0 0 sink',
            '.model sink NMOS(Vto=1 Kp=0.02)',
          ],
          'v(rst)',
          'tran',
          '0.2u 1.2m',
        );
  }
  if (m.type === 'Load switch' && pn === 'PW1515' && p.endpoints.length === 5) {
    const input = at(5, 'VIN'),
      out = at(1, 'VOUT'),
      gnd = at(2, 'GND'),
      adj = at(3, 'IADJ');
    const ci = passive('C', input, gnd),
      co = passive('C', out, gnd),
      r = passive('R', adj, gnd);
    if (
      ci &&
      co &&
      r &&
      at(4, 'EN') === gnd &&
      g.nets.some((n) => n.id === gnd && n.ground) &&
      adj !== input &&
      adj !== out
    ) {
      for (const end of [5.5, 7]) {
        add(
          'OVP ' + end + ' V',
          'https://www.pwchip.com/product/PW1515-261.html',
          '按EN低有效、导通0.12Ω及约6.1V过压关断（比较器补偿70mV门源裕量），假设已开启、100Ω负载、关断仅负载泄放，未计IADJ限流及延迟',
          { 0: gnd, vin: input, out },
          { [p.id]: 'Mpath', [ci.id]: 'Cin', [co.id]: 'Cout' },
          [
            'Vsrc src 0 PWL(0 5 50u 5 250u ' + end + ' 1m ' + end + ')',
            'Rsrc src vin 0.2',
            'Cin vin 0 ' + ci.si,
            'Vtrip trip 0 6.17',
            'Rpath vin sw 0.12',
            'Ecmp cmp 0 trip vin 100',
            'Mpath sw cmp out 0 ovp',
            '.model ovp NMOS(VTO=1 KP=10)',
            'Cout out 0 ' + co.si,
            'Rload out 0 100',
          ],
          'v(out)',
          'tran',
          '0.5u 1m',
        );
      }
    }
  }
  if (m.type === 'Reset' && pn === 'GEK100xx' && p.endpoints.length === 6 && at(1, 'KEY') && !at(5, 'OUTH')) {
    const rst = at(3, 'RST'),
      out = at(4, 'OUTL'),
      gnd = at(2, 'GND'),
      vdd = at(6, 'VDD');
    if (g.nets.some((n) => n.id === gnd && n.ground) && m.inputs.includes(rst))
      for (const width of [20, 350]) {
        add(
          'RST ' + width + ' ms',
          'https://gsctek.com/uploads/allimg/20251225/1-251225110HM63.pdf#page=5',
          '假设已开机、3.3V、无按键，RST内下拉33kΩ，1V触发后用RC近似典型64ms复位，电容保持OUTL高；短脉冲与350ms长脉冲对照，未模拟型号相关按键时间',
          { 0: gnd, rst, out, vdd },
          { [p.id]: 'Mreset' },
          [
            'Vdd vdd 0 3.3',
            'Vdrv src 0 PULSE(0 3.3 10m 1u 1u ' + width + 'm 1 2)',
            'Rdrv src rst 50',
            'Rpd rst 0 33k',
            'Ecmp cmp 0 rst 0 30',
            'Mreset vdd cmp gate 0 trigger',
            '.model trigger NMOS(VTO=30 KP=0.01)',
            'Rgate gate 0 10k',
            'Rtimer gate delay 64k',
            'Ctimer delay 0 1u',
            'Eset set 0 delay 0 100',
            'Mset vdd set held 0 timed',
            '.model timed NMOS(VTO=208.6 KP=0.01)',
            'Chold held 0 1u',
            'Rhold held 0 1e10',
            'Edriver out 0 held 0 1',
          ],
          'v(out)',
          'tran',
          '0.1m 400m',
        );
      }
  }
  const boost = pn === 'MT3608' && m.type === 'Boost',
    bb = pn === 'TPS631000DRLR' && m.type === 'Buck-Boost';
  if (boost || bb) {
    const fb = at(boost ? 3 : 8, 'FB'),
      ground = at(boost ? 2 : 7, 'GND'),
      lo = passive('R', fb, ground);
    const upper = g.parts.filter(
      (q) =>
        usable(q) &&
        q.kind === 'R' &&
        q.nodes.length === 2 &&
        q.nodes.includes(fb) &&
        !q.nodes.includes(ground) &&
        Number.isFinite(q.si) &&
        q.si! > 0,
    );
    const hi = upper[0];
    if (
      lo &&
      upper.length === 1 &&
      (bb ? other(hi, fb) === at(1, 'VOUT') : m.outputs.includes(other(hi, fb)))
    )
      for (const v of boost ? [0.6] : [0.5, 0.495, 0.505]) {
        const target = v * (1 + hi.si! / lo.si!);
        const invalid = bb && (target < 1.2 || target > 5.3 || lo.si! > 100000);
        const before = jobs.length;
        add(
          (invalid ? '超限 · ' : '') + 'FB ' + v + 'V',
          boost ? mt : 'https://www.ti.com/lit/ds/symlink/tps631000.pdf',
          (invalid
            ? '分压目标 ' + target.toFixed(3) + ' V，违反 1.2–5.3 V 输出或下臂≤100 kΩ 限制，仅作诊断。'
            : '') + '反馈分压设定点，假设已使能、无限余量、误差增益1万，超出调节范围时不可作为实际输出',
          { 0: ground, fb, out: other(hi, fb) },
          { [p.id]: 'Eloop', [hi.id]: 'Rtop', [lo.id]: 'Rbot' },
          ['Vref ref 0 ' + v, 'Eloop out 0 ref fb 10000', 'Rtop out fb ' + hi.si, 'Rbot fb 0 ' + lo.si],
          'v(out)',
        );
        if (invalid && jobs.length > before) jobs[before].diagnostic = true;
      }
  }
  if (m.type === 'Buck' && pn === 'TPS92512HVDGQR') {
    const adj = at(6, 'IADJ'),
      ground = at(9, 'GND');
    const pots = g.parts.filter(
      (q) =>
        usable(q) && q.partNumber === '3296W-1-104' && pin(q, 2, '2') === adj && pin(q, 3, '3') === ground,
    );
    if (pots.length === 1) {
      const pot = pots[0],
        top = pin(pot, 1, '1'),
        r = passive('R', top);
      if (r)
        for (const w of [10, 50, 90]) {
          const full = (3.3 * 1e5) / (r.si! + 1e5);
          const iadj = (full * w) / 100;
          if (iadj < 0.18 || iadj > 1.8) continue;
          add(
            'IADJ ' + w + '%',
            'https://www.ti.com/lit/ds/symlink/tps92512hv.pdf',
            '假设3.3V驱动、线性100k电位器，IADJ/6仅为ISENSE目标，未模拟LED电流' +
              (full > 1.8 ? '，满程超出1.8V，未建模钳位' : ''),
            { 0: ground, top, adj, vdd: other(r, top) },
            { [p.id]: 'Etarget', [pot.id]: 'Rhi', [r.id]: 'Rfeed' },
            [
              'Vdd vdd 0 3.3',
              'Rfeed vdd top ' + r.si,
              'Rhi top adj ' + (100 - w) + 'k',
              'Rlo adj 0 ' + w + 'k',
              'Etarget target 0 adj 0 0.1666666667',
            ],
            'v(target)',
          );
        }
    }
  }
  if (m.type === 'AC-DC port' && pn === 'HLK-5M03' && m.inputs.length === 2 && m.inputs.every(Boolean)) {
    for (const [vin, eta] of [
      [115, 0.69],
      [230, 0.7],
    ])
      add(
        'RMS ' + vin + 'V',
        'https://datasheet.lcsc.com/lcsc/1909111105_HI-LINK-HLK-5M03_C209906.pdf',
        '满载效率下限折算输入有功电流分量，初次级间1TΩ仅供数值参考，未模拟波形与隔离',
        { 0: at(3, '-VO'), out: at(4, '+VO'), a: at(1, 'AC'), b: at(2, 'AC') },
        { [p.id]: 'Fpower' },
        [
          'Vin b a ' + vin,
          'Rref a 0 1e12',
          'Vreg reg 0 3.3',
          'Vsense reg out 0',
          'Rload out 0 2.2',
          'Fpower b a Vsense ' + 3.3 / (eta * vin),
        ],
        'i(vin)',
      );
  }
  if (m.type === 'Boundary' && pn === '0603WAF0000T5E' && p.si === 0 && p.nodes.length === 2) {
    for (const q of g.parts.filter((q) => usable(q) && q.nodes.some((n) => p.nodes.includes(n)))) {
      if (
        q.partNumber === 'ICS-43434' &&
        p.nodes.includes(pin(q, 2, 'LR')) &&
        p.nodes.includes(pin(q, 3, 'GND'))
      )
        for (const r of ['0.05', '1e12'])
          add(
            'LR ' + r + 'Ω',
            'https://www.mouser.com/datasheet/2/400/ds_000069_ics_43434_v1_2-2581173.pdf',
            'LR低选择左声道，假设施加100k测试上拉，比对50mΩ跳线与开路，未模拟I²S数据',
            { 0: pin(q, 3, 'GND'), lr: pin(q, 2, 'LR'), vdd: pin(q, 5, 'VDD') },
            { [p.id]: 'Rstrap' },
            ['Vdd vdd 0 3.3', 'Rtest vdd lr 100k', 'Rstrap lr 0 ' + r],
            'v(lr)',
          );
      const analogGround = pin(q, 20, 'VSSA'),
        ref = pin(q, 21, 'VREF+'),
        digitalGround = pin(q, 10, 'VSS');
      if (
        q.partNumber === 'GD32F407VET6' &&
        analogGround &&
        digitalGround &&
        ref &&
        ref === pin(q, 22, 'VDDA') &&
        p.nodes.includes(analogGround) &&
        p.nodes.includes(digitalGround) &&
        g.nets.some((n) => n.id === digitalGround && n.ground)
      ) {
        const filters = g.modules.filter(
          (b) => b.type === 'Boundary' && b.inputs.includes(ref) && b.parameters.dcrOhm > 0,
        );
        const caps = g.parts.filter(
          (c) =>
            usable(c) &&
            c.kind === 'C' &&
            c.nodes.length === 2 &&
            c.nodes.includes(ref) &&
            c.nodes.includes(digitalGround) &&
            c.si &&
            Number.isFinite(c.si) &&
            c.si > 0,
        );
        if (filters.length === 1 && caps.length) {
          const f = filters[0],
            rail = f.inputs.find((n) => n !== ref)!;
          for (const z of [0.05, 10])
            add(
              'ADC 回流 ' + z + 'Ω',
              'https://gd32mcu.com/data/documents/datasheet/GD32F407xx_Datasheet_Rev2.5.pdf',
              '实接共用VDDA/VREF+、去耦及VSSA回路，假设模拟端1→5mA，磁珠仅计DCR。比较正常与劣化回流对参考跨度的影响，不模拟ADC量化',
              { 0: digitalGround, rail, ref, ag: analogGround },
              {
                [p.id]: 'Rlink',
                [q.id]: 'Ianalog',
                [f.refs[0]]: 'Rfb',
                ...Object.fromEntries(caps.map((c, i) => [c.id, 'Cdec' + i])),
              },
              [
                'Vsrc rail 0 3.3',
                'Rfb rail ref ' + f.parameters.dcrOhm,
                'Rlink ag 0 ' + z,
                'Ianalog ref ag PULSE(1m 5m 10u 1u 1u 20u 100u)',
                'Espan span 0 ref ag 1',
                ...caps.map((c, i) => 'Cdec' + i + ' ref 0 ' + c.si),
              ],
              'v(span)',
              'tran',
              '50n 50u',
            );
        }
      }
      if (q.partNumber === 'TLV320AIC3104IRHBR') {
        const signal = pin(q, 14, 'MIC2L/LINE2L/MICDET'),
          ground = pin(q, 17, 'AVSS1');
        if (
          signal &&
          ground &&
          p.nodes.includes(signal) &&
          p.nodes.includes(ground) &&
          g.nets.some((n) => n.id === ground && n.ground)
        )
          for (const z of [0.05, 1e12])
            add(
              'MIC2L 交流接地 ' + z + 'Ω',
              'https://www.ti.com/lit/ds/symlink/tlv320aic3104.pdf#page=41',
              '假设ADC PGA选通且输入级0dB，20kΩ典型交流输入。通过1kΩ注入10mV干扰，比较跳线正常及开路。未验证实际寄存器及偏置',
              { 0: ground, mic: signal },
              { [p.id]: 'Rlink', [q.id]: 'Rin' },
              ['Vnoise src 0 DC 0 AC 0.01', 'Rdrive src mic 1000', 'Rlink mic 0 ' + z, 'Rin mic 0 20000'],
              'v(mic)',
              'ac',
              '10 20 20000',
            );
      }
      if (q.partNumber === 'MT3608' && p.nodes.includes(pin(q, 4, 'EN'))) {
        const en = pin(q, 4, 'EN'),
          vdd = pin(q, 5, 'IN'),
          r = passive('R', en, vdd);
        if (r)
          for (const z of [20, 50])
            add(
              'EN ' + z + 'Ω',
              mt,
              'EN≤0.4V关闭、≥1.5V开启，假设3.7V供电、50mΩ跳线、1M输入及驱动源阻抗' + z + 'Ω',
              { 0: pin(q, 2, 'GND'), en, vdd, gpio: other(p, en) },
              { [p.id]: 'Rstrap', [r.id]: 'Rpull' },
              [
                'Vdd vdd 0 3.7',
                'Vin src 0 0',
                'Rdrv src gpio ' + z,
                'Rstrap gpio en 0.05',
                'Rpull vdd en ' + r.si,
                'Rin en 0 1meg',
              ],
              'v(en)',
              'dc',
              'Vin 0 3.3 0.01',
            );
      }
    }
  }
  return jobs.length ? [...jobs, ...portBench(g, m, cfg)] : [];
}
