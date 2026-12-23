// SPDX-License-Identifier: AGPL-3.0-only
import { deck } from './spice.ts';
import type { GraphPart as P, GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';

const type = 'Connected terminal fixture';
const at = (p: P, n: string, name?: string) =>
  p.endpoints.find((e) => e.number === n && (!name || e.name === name))?.node ?? '';
const other = (p: P, n: string) => p.nodes.find((v) => v && v !== n) ?? '';
const passive = (p: P, k: string) =>
  p.kind === k &&
  p.nodes.length === 2 &&
  p.nodes.every(Boolean) &&
  p.nodes[0] !== p.nodes[1] &&
  Number.isFinite(p.si) &&
  p.si! > 0;
const one = <T>(a: T[]) => (a.length === 1 ? a[0] : undefined);
type Test = {
  name: string;
  nodes: Record<string, string>;
  branches: [P, string][];
  extra: string[];
  note: string;
  tran?: string;
  probe?: string;
};

function fixture(g: UniversalGraph, p: P): Test | undefined {
  if (!p.fitted || p.issues.length || p.kind !== 'Connector') return;
  const parts = g.parts.filter((q) => q !== p && q.fitted && !q.issues.length);
  const ground = (n: string) => !!n && g.nets.some((x) => x.id === n && x.ground);
  const adjacent = (n: string) => parts.filter((q) => n && q.nodes.includes(n));
  const pn = p.partNumber;
  // A lone return on the schematic must not silently become board ground.
  if (p.nodes.length === 2 && !p.nodes.some(ground) && p.nodes.every(Boolean)) {
    for (const supply of p.nodes) {
      const ret = other(p, supply);
      if (!ret || adjacent(ret).length || g.nets.find((n) => n.id === ret)?.members.length !== 1) continue;
      const charger = one(
        adjacent(supply).filter(
          (q) => q.partNumber === 'ME4054BM5G-N' && at(q, '3', 'BAT') === supply && ground(at(q, '2', 'GND')),
        ),
      );
      if (!charger) continue;
      const gnd = at(charger, '2', 'GND');
      const cap = one(adjacent(supply).filter((q) => passive(q, 'C') && other(q, supply) === gnd));
      if (!cap || cap.si! < 1e-10 || cap.si! > 1e-4) continue;
      const tau = 1e7 * cap.si!;
      return {
        name: '孤立回流 · 差分探测',
        nodes: { sense: supply, ret, 0: gnd },
        branches: [
          [p, 'Rpos tip sense 0.05'],
          [cap, 'Cboard sense 0 ' + cap.si],
        ],
        extra: [
          'Rneg tail ret 0.05',
          'Rmeter ret 0 10meg',
          'Vfixture tip tail PWL(0 0 ' + tau / 1000 + ' 0.1)',
        ],
        tran: tau / 500 + ' ' + 6 * tau,
        note: '原图负端孤立，保留原网。假设100mV浮置测试源、每触点50mΩ和外部10MΩ探头返回，隔离其余支路。仅分析端口电容充电，须复核PCB负端网络，未将其并地或推断电池供电。',
      };
    }
  }
  if (pn === 'B2P-VH(LF)(SN)' && p.manufacturer === 'JST' && p.nodes.length === 2) {
    // Three complete two-pin sockets in a triangle. Select the port parallel to the converter input.
    const [a, b] = p.nodes;
    const ac = one(
      adjacent(a).filter(
        (q) =>
          q.partNumber === 'HLK-5M03' &&
          [a, b].every((n) => q.endpoints.some((e) => e.name === 'AC' && e.node === n)),
      ),
    );
    if (!ac || !b || a === b || ground(a) || ground(b)) return;
    const side = (n: string) =>
      one(
        adjacent(n).filter(
          (q) =>
            q.kind === 'Connector' &&
            q.manufacturer === p.manufacturer &&
            q.partNumber === pn &&
            q.nodes.length === 2 &&
            !q.nodes.includes(n === a ? b : a),
        ),
      );
    const l = side(a),
      r = side(b);
    if (!l || !r) return;
    const mid = other(l, a);
    if (!mid || ground(mid) || mid !== other(r, b)) return;
    return {
      name: '三插座隔离通断',
      nodes: { a, b, mid },
      branches: [
        [p, 'Rleft src a 0.01'],
        [l, 'Rlink a j 0.01'],
        [r, 'Rend mid k 0.01'],
      ],
      extra: [
        'Vsrc src 0 0.01',
        'Rreturn b 0 0.01',
        'Rlink2 j2 mid 0.01',
        'Rend2 k2 b 0.01',
        'Rjumper j j2 1',
        'Rtest k k2 10',
        'Ediff sense 0 k k2 1',
      ],
      note: '仅隔离取出三连接器，两个外部端子分别假设1Ω、10Ω桥接，第三端口10mV，未接电源模块或市电。触点取同系列10mΩ，非本型号保证 https://www.jst-mfg.com/product/pdf/eng/eVH-H.pdf',
    };
  }
  const grounds = [...new Set(p.nodes.filter(ground))];
  const ret = grounds.length === 1 ? grounds[0] : '';
  const lines = [...new Set(p.nodes.filter((n) => n && !ground(n)))];
  if (ret && lines.length) {
    const pos =
      pn === 'TYPE-C 16PIN 2MD(073)' && at(p, '2', 'VBUS') === at(p, '11', 'VBUS')
        ? at(p, '2', 'VBUS')
        : pn === 'DB125-3.81-4P-GN-S'
          ? at(p, '3')
          : lines.length === 1
            ? lines[0]
            : '';
    const input = one(
      adjacent(pos).filter(
        (q) =>
          ((['SS24', 'SS34', 'SL10100', 'B5819WS'].includes(q.partNumber ?? '') &&
            q.endpoints.some((e) => e.node === pos && e.name === 'A') &&
            q.endpoints.some((e) => e.node !== pos && /^(C|K)$/.test(e.name ?? ''))) ||
            q.partNumber === '3425L300/48QR' ||
            q.partNumber === 'SBT2410 T7A 250V') &&
          q.nodes.length === 2,
      ),
    );
    if (input) {
      const nodes: Record<string, string> = { a: pos, 0: ret };
      const branches: [P, string][] = [[p, 'Rpositive src a 0.05']];
      const extra = [
        'Vsrc src 0 PULSE(0 1 100u 100u 100u 6m 12m)',
        'Rreturn rtn 0 0.05',
        'Rload sense 0 1000',
        '.model dtest D(Is=1u N=1.2 Rs=0.2)',
      ];
      // Float the external generator return with respect to the board.
      extra[0] = extra[0].replace('src 0', 'src rtn');
      let output = other(input, pos);
      if (/^(3425L|SBT)/.test(input.partNumber ?? '')) {
        const rectifier = one(
          adjacent(output).filter(
            (q) => q.partNumber === 'SL10100' && at(q, '2', 'A') === output && at(q, '1', 'C'),
          ),
        );
        branches.push([input, 'Rfuse a ' + (rectifier ? 'mid' : 'sense') + ' 0.05']);
        if (rectifier) {
          nodes.mid = output;
          output = at(rectifier, '1', 'C');
          branches.push([rectifier, 'Dseries mid sense dtest']);
        }
      } else branches.push([input, 'Dseries a sense dtest']);
      nodes.sense = output;
      const caps = adjacent(output).filter((q) => passive(q, 'C') && q.nodes.includes(ret));
      if (caps.length && caps.length <= 25) {
        caps.forEach((q, i) => branches.push([q, 'Cb' + i + ' sense 0 ' + q.si]));
        return {
          name: '插座至去耦充放电',
          nodes,
          branches,
          extra,
          tran: '2u 10m',
          note: '1V独立脉冲、1kΩ泄放。假设单触点50mΩ，多脚同网只用一对，保险丝冷态50mΩ，二极管Is=1µA、N=1.2、Rs=0.2Ω。忽略并联源和其他负载，不验证保护或USB协商',
        };
      }
    }
    const net = lines[0];
    if (lines.length === 1) {
      const supply = one(
        adjacent(net).filter(
          (q) => q.partNumber === 'HLK-5M03' && at(q, '4', '+VO') === net && at(q, '3', '-VO') === ret,
        ),
      );
      if (supply)
        return {
          name: '次级插座负载',
          nodes: { out: net, 0: ret },
          branches: [
            [supply, 'Rout src out 0.1'],
            [p, 'Rjack out sense 0.05'],
          ],
          extra: ['Vdc src 0 3.3', 'Rret rtn 0 0.05', 'Iload sense rtn PULSE(0.01 0.5 10u 1u 1u 50u 200u)'],
          tran: '0.1u 100u',
          note: '隔离次级端口3.3V，源阻0.1Ω、触点50mΩ均假设。未验证一次侧与隔离 https://datasheet.lcsc.com/lcsc/1909111105_HI-LINK-HLK-5M03_C209906.pdf',
        };
    }
    // Drive a line through the physical series resistor and socket.
    for (const n of lines) {
      const r = one(adjacent(n).filter((q) => passive(q, 'R') && q.si! <= 1000 && !ground(other(q, n))));
      if (!r) continue;
      const raw = other(r, n);
      const host = one(
        adjacent(raw).filter(
          (q) =>
            q.endpoints.some((e) => e.name === 'GND' && e.node === ret) &&
            ((q.partNumber === 'ESP32-S3-WROOM-1-N4' &&
              q.endpoints.some((e) => e.node === raw && /^IO\d+$/.test(e.name ?? ''))) ||
              (q.partNumber === 'SN74LVC2G125DCUR' && at(q, '6', '1Y') === raw && at(q, '5', '2A') === n)),
        ),
      );
      if (host)
        return {
          name: '串联限流与外接负载',
          nodes: { raw, pin: n, 0: ret },
          branches: [
            [host, 'Rdriver drv raw 30'],
            [r, 'Rseries raw pin ' + r.si],
            [p, 'Rpin pin sense 0.05'],
          ],
          extra: [
            'Vdrive drv 0 PULSE(0 3.3 1u 10n 10n 5u 20u)',
            'Rret ret 0 0.05',
            'Rload sense ret 1000',
            'Cload sense ret 100p',
          ],
          tran: '2n 10u',
          note: '假设输出已使能，3.3V源阻30Ω，触点50mΩ，外部1kΩ并100pF。仅测负载响应，未验证协议或外部设备',
        };
    }
  }
  if (pn === 'HX-XH2.54-2PZZ' && p.nodes.length === 2) {
    const drain = at(p, '1'),
      supply = at(p, '2');
    const diode = one(
      adjacent(drain).filter((q) => q.partNumber === 'SS54' && at(q, '1') === supply && at(q, '2') === drain),
    );
    const fet = one(
      adjacent(drain).filter(
        (q) => q.partNumber === '2N7002' && at(q, '3', 'D') === drain && ground(at(q, '2', 'S')),
      ),
    );
    if (diode && fet)
      return {
        name: '外接感性负载续流',
        nodes: { 0: at(fet, '2'), gate: at(fet, '1', 'G'), drain, supply },
        branches: [
          [p, 'Rpin supply load 0.05'],
          [diode, 'Dclamp drain supply flyback'],
          [fet, 'Mpull drain gate 0 0 channel'],
        ],
        extra: [
          'Vrail supply 0 5',
          'Vgate gate 0 PULSE(0 5 10u 100n 100n 100u 500u)',
          'Rcoil load coil 100',
          'Lcoil coil rtn 1m',
          'Rreturn rtn drain 0.05',
          'Cpar drain 0 100p',
          '.model flyback D(Is=1u N=1.2 Rs=0.2)',
          '.model channel NMOS(VTO=2 KP=0.08)',
        ],
        probe: 'v(drain)',
        tran: '50n 200u',
        note: '外接100Ω与1mH串联，触点50mΩ。强制5V栅极，假设VTO=2、KP=0.08，续流管Is=1µA，漏极寄生100pF。仅看换流路径，不预测耐压',
      };
  }
  if (pn === 'HX PM2.54-2x5P WT' && p.nodes.length === 10) {
    const a = at(p, '10'),
      b = at(p, '1');
    const host = one(
      adjacent(a).filter(
        (q) =>
          q.partNumber === 'F1C200S' &&
          at(q, '48', 'PE1') === a &&
          at(q, '49', 'PE0') === b &&
          ground(at(q, '89', 'GND')),
      ),
    );
    if (host)
      return {
        name: '双引脚跳接回读',
        nodes: { out: a, sense: b, 0: at(host, '89') },
        branches: [
          [host, 'Rdrive drv out 50'],
          [p, 'Rtx out tx 0.05'],
        ],
        extra: [
          'Vdrv drv 0 PULSE(0 3.3 1u 10n 10n 4u 12u)',
          'Rjumper tx rx 1000',
          'Rrx rx sense 0.05',
          'Rinput sense 0 1meg',
          'Cinput sense 0 20p',
        ],
        tran: '2n 10u',
        note: '假设PE1输出、PE0高阻输入，外接1kΩ回环。50Ω源阻、3.3V、50mΩ触点、20pF并1MΩ，内部共地，未验证固件、复用或串口协议 https://download.kamami.pl/p585165-Allwinner_F1C200s_Datasheet_V1.0.pdf#page=14',
      };
  }
  if (p.nodes.length === 1 && lines.length === 1) {
    const n = lines[0];
    for (const q of adjacent(n)) {
      const pg = q.partNumber === 'LT8641EUDC#TRPBF' && at(q, '19', 'PG') === n;
      const clock = q.partNumber === 'MCP2518FDT-E/SL' && at(q, '3', 'CLKO/SOF') === n;
      const bus = q.partNumber === 'INA228AIDGSR' && at(q, '8', 'VBUS') === n && at(q, '10', 'IN+') === n;
      if (!pg && !clock && !bus) continue;
      const base = clock ? at(q, '7', 'VSS') : at(q, pg ? '18' : '7', 'GND');
      if (!ground(base)) continue;
      const nodes: Record<string, string> = { 0: base, pad: n };
      const branches: [P, string][] = [[p, 'Rpin pad sense 0.05']];
      const extra = ['Rscope sense 0 1meg', 'Cscope sense 0 30p'];
      let note = '',
        tran = '5n 20u';
      if (pg) {
        const pull = one(adjacent(n).filter((r) => passive(r, 'R') && !ground(other(r, n))));
        if (!pull) continue;
        nodes.rail = other(pull, n);
        branches.push([pull, 'Rpull rail pad ' + pull.si], [q, 'Mpg pad gate 0 0 channel']);
        extra.push(
          'Vrail rail 0 3.3',
          'Vgate gate 0 PULSE(3.3 0 1u 1n 1n 15u 30u)',
          '.model channel NMOS(VTO=1 KP=0.08)',
        );
        note =
          '假设3.3V上拉、PG开漏VTO=1、KP=0.08，强制释放 https://www.analog.com/media/en/technical-documentation/data-sheets/lt8641.pdf#page=11';
      } else if (clock) {
        branches.push([q, 'Rout drv pad 50']);
        extra.push('Vdrive drv 0 PULSE(0 3.3 10n 1n 1n 49n 100n)');
        tran = '0.2n 1u';
        note = '假设CLKO已启用，10MHz、3.3V、50Ω输出 https://www.microchip.com/en-us/product/mcp2518fd';
      } else {
        const shunt = one(
          adjacent(n).filter(
            (r) => passive(r, 'R') && other(r, n) === (at(q, '9', 'IN–') || at(q, '9', 'IN-')),
          ),
        );
        if (!shunt) continue;
        nodes.low = other(shunt, n);
        branches.push([shunt, 'Rshunt pad low ' + shunt.si], [q, 'Rin pad low 1meg']);
        extra.push('Vbus src 0 5', 'Rout src pad 0.1', 'Istep low 0 PULSE(0 1 1u 100n 100n 10u 25u)');
        note = '假设5V、0.1Ω源、1A负载脉冲和1MΩ差分输入，不模拟ADC或PD协商';
      }
      return {
        name: '单针探头负载',
        nodes,
        branches,
        extra,
        tran,
        note: note + '。外部探头返回接该芯片地，假设50mΩ触点、1MΩ并30pF',
      };
    }
  }
}

function valid(t: Test) {
  const nets = Object.values(t.nodes);
  return (
    nets.every(Boolean) &&
    new Set(nets).size === nets.length &&
    new Set(t.branches.map(([q]) => q.id)).size === t.branches.length
  );
}
export function augmentPortLoads(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = fixture(g, p);
    if (!t || !valid(t) || g.modules.some((m) => m.type === type && m.refs[0] === p.id)) continue;
    t.branches.sort(([a], [b]) => Number(b === p) - Number(a === p));
    const nets = Object.values(t.nodes);
    g.modules.push({
      type,
      id: 'terminalLoad' + g.modules.length,
      refs: t.branches.map(([q]) => q.id),
      nets,
      inputs: p.nodes.filter((n) => nets.includes(n)),
      outputs: [],
      ground: t.nodes['0'],
      shared: [],
      dependencies: [],
      controls: [],
      simulatable: false,
      feedback: false,
      parameters: {},
      missing: ['未确认真实外部设备与触点参数'],
      evidence: [t.note],
      confidence: 0.6,
    });
  }
}
export function portLoads(g: UniversalGraph, m: GraphModule, _opts?: unknown): SimulationJob[] {
  if (m.type !== type) return [];
  const p = g.parts.find((q) => q.id === m.refs[0]);
  const t = p && fixture(g, p);
  t?.branches.sort(([a], [b]) => Number(b === p) - Number(a === p));
  if (
    !t ||
    !valid(t) ||
    t.branches.length !== m.refs.length ||
    t.branches.some(([q], i) => m.refs[i] !== q.id)
  )
    return [];
  const mode = t.tran ? 'tran' : 'op';
  return [
    {
      moduleId: m.id,
      refs: m.refs,
      devices: Object.fromEntries(t.branches.map(([q, s]) => [q.id, s.split(' ')[0]])),
      nodes: Object.fromEntries(Object.entries(t.nodes).map(([k, v]) => [v, k])),
      probe: t.probe ?? 'v(sense)',
      mode,
      scenario: t.name,
      diagnostic: true,
      assumption: '局部诊断 · 固定独立夹具 · ' + t.note,
      netlist: deck([...t.branches.map(([, s]) => s), ...t.extra].join('\n'), mode, t.tran ?? ''),
    },
  ];
}
