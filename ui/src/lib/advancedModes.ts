// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, UniversalGraph } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck, type Plot } from './spice.ts';
import { portBench } from './portBench.ts';
import { modesBench } from './modesBench.ts';
import { cellBench } from './cellBench.ts';
import { switchBench } from './switchBench.ts';

const secondary = ['次级联动 · 额定内', '次级联动 · 过载', '次级联动 · 输入跌落'];
const ntc = 'IP5355 NTC ';
const cell = 'XB8886A 检测 ';
const coin = 'CR1220 取样 ';
const mode = 'TPS631000 MODE ';
const ntcVectors = [
  [100, 4000],
  [100, 10000],
  [30, 32000],
] as const;
const cellVectors = [
  [4.45, 200],
  [4.45, 50],
  [2.2, 80],
  [2.2, 4],
] as const;

export function advancedModes(
  g: UniversalGraph,
  m: GraphModule,
  opts: { voltage?: number; loadOhms?: number; currentA?: number; sweepA?: number } = {},
): SimulationJob[] {
  if (
    !['Polarized port', 'Charger', 'Buck-Boost', 'AC-DC port'].includes(m.type) ||
    opts.voltage !== undefined ||
    opts.loadOhms !== undefined ||
    opts.currentA !== undefined ||
    opts.sweepA !== undefined
  )
    return [];
  const parts = g.parts.filter((p) => p.fitted && !p.issues.length);
  const main = parts.find((p) => p.id === m.refs[0]);
  if (!main) return [];
  const pin = (num: number, name: string) => {
    const pins = main.endpoints.filter((e) => e.number === String(num));
    return pins.length === 1 && pins[0].name === name ? pins[0].node : '';
  };
  const passive = (k: string, a: string, b: string) =>
    parts.filter(
      (p) =>
        p.kind === k &&
        p.nodes.length === 2 &&
        p.nodes.includes(a) &&
        p.nodes.includes(b) &&
        Number.isFinite(p.si) &&
        p.si! > 0,
    );
  const jobs: SimulationJob[] = [];
  const add = (
    scenario: string,
    nets: Record<string, string>,
    devices: Record<string, string>,
    lines: string[],
    probe: string,
    params: string,
    note: string,
  ) => {
    const nodes = Object.fromEntries(Object.entries(nets).map(([alias, n]) => [n, alias]));
    if (nodes[''] !== undefined || Object.keys(nodes).length !== Object.keys(nets).length) return;
    jobs.push({
      scenario,
      mode: 'tran',
      moduleId: m.id,
      refs: Object.keys(devices),
      devices,
      nodes,
      probe,
      assumption: '局部功能等效 · ' + note,
      netlist: deck(lines.join('\n'), 'tran', params),
    });
  };
  if (m.type === 'Charger' && main.partNumber === 'IP5355_ABCC' && main.endpoints.length === 33) {
    const sensor = pin(16, 'NTC'),
      ret = pin(33, 'EPAD');
    const caps = passive('C', sensor, ret),
      ports = parts.filter(
        (p) =>
          p.partNumber === 'NTC_connector' &&
          p.nodes.length === 2 &&
          p.nodes.includes(sensor) &&
          p.nodes.includes(ret),
      );
    if (
      sensor &&
      ret &&
      m.ground === ret &&
      ports.length === 1 &&
      caps.length === 1 &&
      Math.abs(caps[0].si! - 1e-7) < 1e-12 &&
      parts.filter((p) => p.nodes.includes(sensor)).length === 3
    ) {
      for (const [ua, r] of ntcVectors) {
        add(
          ntc + ua + 'µA ' + r + 'Ω',
          { ntc: sensor, 0: ret },
          { [main.id]: 'Intc', [ports[0].id]: 'Rpin', [caps[0].id]: 'Cntc' },
          [
            'Intc 0 ntc PULSE(0 ' + ua + 'u 1m 1u 1u 40m 100m)',
            'Rpin ntc ext 0.05',
            'Rntc ext 0 ' + r,
            'Cntc ntc 0 ' + caps[0].si,
          ],
          'v(ntc)',
          '10u 35m',
          'https://www.injoinic.com/api/static/uploads/20250528/20250528153342_6836bc564df3d.pdf#page=25 · 外接电阻和50mΩ触点假设，分别预置100µA热端、30µA冷端量程。仅判稳态充电温度禁止条件，不模拟量程切换延时、温度转换或功率级。',
        );
      }
    }
  }
  if (m.type === 'Polarized port') {
    const path = g.modules.find((t) => t.type === 'Cell sense transient' && t.refs[2] === main.id);
    if (path && cellBench(g, path).length && path.parameters.tau > 0 && path.parameters.tau <= 0.0002) {
      const [pos, ret, neg, sense] = path.nets;
      const [, protect, port, r, c] = path.refs.map((id) => parts.find((p) => p.id === id)!);
      for (const [v, ms] of cellVectors) {
        add(
          cell + v + 'V ' + ms + 'ms',
          { pos, 0: ret, neg, sense },
          { [port.id]: 'Rcontact', [protect.id]: 'Iidle', [r.id]: 'Rfilter', [c.id]: 'Cfilter' },
          [
            'Vstim src neg PULSE(3.7 ' + v + ' 1m 10u 10u ' + ms + 'm 1)',
            'Rcontact src pos 0.05',
            'Rfilter pos sense ' + r.si,
            'Cfilter sense neg ' + c.si,
            'Iidle sense neg 3u',
            'Rpath neg 0 0.0085',
            'Eread sample 0 sense neg 1',
          ],
          'v(sample)',
          '40u 220m',
          'https://datasheet.lcsc.com/lcsc/2006242037_XySemi-XB8886A_C669690.pdf#page=3 · 端子外部电压夹具、假设50mΩ接触电阻、3µA静耗、导通回路8.5mΩ，比较RC滤波后跨门限持续时间与过压欠压检测延时范围。未模拟实际电芯、断开和恢复，禁止据此做保护安全结论。',
        );
      }
    }
    if (/CR1220/.test(main.description ?? '')) {
      const sw = g.modules.find((t) => t.type === 'Selector capacitor transient' && t.refs[1] === main.id);
      if (sw && switchBench(g, sw).length) {
        const [source, ret, load, tap] = sw.nets;
        const [selector, , hi, lo, ...caps] = sw.refs.map((id) => parts.find((p) => p.id === id)!);
        if (
          pin(1, '+') === source &&
          pin(2, '-') === ret &&
          hi.si &&
          lo.si &&
          caps.length &&
          caps.reduce((a, p) => a + p.si!, 0) < 50e-6
        ) {
          for (const z of [10, 100]) {
            add(
              coin + z + 'Ω',
              { source, 0: ret, load, tap },
              {
                [main.id]: 'Rholder',
                [selector.id]: 'Rcontact',
                [hi.id]: 'Rhi',
                [lo.id]: 'Rlo',
                ...Object.fromEntries(caps.map((p, i) => [p.id, 'Cout' + i])),
              },
              [
                'Vref oc 0 PULSE(0 3 1m 1m 1m 100m 1)',
                'Rsource oc cell ' + z,
                'Rholder cell source 0.05',
                'Rcontact source load 0.05',
                'Rhi load tap ' + hi.si,
                'Rlo tap 0 ' + lo.si,
                'Rfixture load 0 30000',
                ...caps.map((p, i) => 'Cout' + i + ' load 0 ' + p.si),
              ],
              'v(tap)',
              '10u 40m',
              'https://energy.panasonic.com/dam/master/pdf/en/datasheet/lithium/CR1220_Datasheet_EN.pdf · 以Panasonic CR1220标称3V和30kΩ测试负载为边界，假设施加1ms斜坡、源阻10/100Ω、两触点各50mΩ、2–3脚闭合，仅考察实接分压和储能。排除稳压器、ADC负载和电芯化学，不能预测寿命或整机供电。',
            );
          }
        }
      }
    }
  }
  if (m.type === 'Buck-Boost' && main.partNumber === 'TPS631000DRLR' && main.footprint === 'SOT-583') {
    const ctl = pin(6, 'MODE'),
      ret = pin(7, 'GND'),
      vin = pin(4, 'VIN');
    const top = passive('R', vin, ctl),
      bot = passive('R', ctl, ret);
    if (
      ctl &&
      vin &&
      ret &&
      top.length === 1 &&
      bot.length === 1 &&
      parts.filter((p) => p.nodes.includes(ctl)).length === 3 &&
      m.ground === ret
    ) {
      for (const bias of [-0.1, 0.1]) {
        add(
          mode + bias + 'µA',
          { vin, 0: ret, ctl },
          { [main.id]: 'Ibias', [top[0].id]: 'Rhi', [bot[0].id]: 'Rlo' },
          [
            'Vinput vin 0 PWL(0 1.7 1m 1.7 2m 3.3 3m 3.3)',
            'Rhi vin ctl ' + top[0].si,
            'Rlo ctl 0 ' + bot[0].si,
            'Ibias ctl 0 ' + bias + 'u',
          ],
          'v(ctl)',
          '2u 3m',
          'https://www.ti.com/lit/ds/symlink/tps631000.pdf#page=5 · 假设MODE偏流±0.1µA，扫描1.7–3.3V输入，按0.5V与1.2V保证门限判读模式请求。仅验证模式选择电平，不代表使能、实际PWM或输出有效，需另查反馈设定。',
        );
      }
    }
  }
  if (m.type === 'AC-DC port' && main.partNumber === 'WX-DC12003' && main.endpoints.length === 4) {
    const raw = pin(3, '+'),
      ret = pin(4, '-');
    const regulators = parts.filter(
      (p) =>
        p.partNumber === 'LT1117IST-3.3#PBF' &&
        p.footprint === 'SOT-223-3' &&
        p.endpoints.length === 4 &&
        p.endpoints.some((e) => e.number === '3' && e.name === 'IN' && e.node === raw) &&
        p.endpoints.some((e) => e.number === '1' && e.name === 'GND' && e.node === ret),
    );
    const regulator = regulators[0],
      output = regulator?.endpoints.find((e) => e.number === '2' && e.name === 'OUT')?.node;
    if (
      raw &&
      ret &&
      output &&
      new Set([raw, ret, output]).size === 3 &&
      m.outputs[0] === raw &&
      m.outputs[1] === ret &&
      g.nets.some((n) => n.id === ret && n.ground) &&
      regulators.length === 1 &&
      regulator.endpoints.some((e) => e.number === '4' && e.name === 'TAB' && e.node === output) &&
      g.modules.some((x) => x.type === 'LDO' && x.refs[0] === regulator.id && x.dependencies.includes(m.id))
    ) {
      const caps = passive('C', output, ret);
      if (caps.length && caps.length < 40 && caps.reduce((a, p) => a + p.si!, 0) < 100e-6) {
        for (const [index, scenario] of secondary.entries()) {
          const sag = index === 2,
            over = index === 1;
          add(
            scenario,
            { 0: ret, raw, out: output },
            {
              [main.id]: 'Vrail',
              [regulator.id]: 'Breg',
              ...Object.fromEntries(caps.map((p, i) => [p.id, 'Cout' + i])),
            },
            [
              'Vrail raw 0 ' + (sag ? 'PWL(0 5 1m 5 1.2m 4.2 2m 4.2 2.2m 5)' : '5'),
              'Vsense reg out 0',
              'Fdraw raw 0 Vsense 1',
              'Iidle raw 0 0.005',
              'Iload out 0 PULSE(0.1 ' + (over ? '0.75' : '0.5') + ' 0.5m 10u 10u 2m 5m)',
              ...caps.map((c, i) => 'Cout' + i + ' out 0 ' + c.si),
            ],
            'v(out)',
            '2u 3m',
            'https://www.hadex.cz/prohl/m393b.pdf 同型号次级5V/700mA，批次待核；https://www.analog.com/media/en/technical-documentation/data-sheets/1117fd.pdf#page=3 · 仅次级夹具与实接LT1117-3.3及其输出电容。假设5mA静耗、1.3V保守压差截断、理想稳压，负载和跌落均为注入。700mA仅作越界标记，超限后电压不可采信。一次侧缺网或未纳入；无隔离、限流、稳定性、热或安全结论。',
          );
          const job = jobs.at(-1)!;
          job.netlist = job.netlist.replace('.tran ', 'Breg reg 0 V=max(0,min(3.3,v(raw)-1.3))\n.tran ');
        }
      }
    }
  }
  if (!jobs.length) return [];
  const previous = modesBench(g, m, opts);
  return [...jobs, ...(previous.length ? previous : portBench(g, m, opts))];
}
import {verifyRoute} from './terminalBench.ts';
export function verifyAdvanced(j: SimulationJob, p: Plot) {
  const route = verifyRoute(j,p);
  if (route) return route;
  const name = j.scenario ?? '';
  if (!secondary.includes(name) && ![cell, ntc, coin, mode].some((prefix) => name.startsWith(prefix))) return;
  const y = p.traces.find((t) => t.name === j.probe)?.y;
  if (
    !y ||
    p.warnings.length ||
    p.x.length < 100 ||
    p.x.length !== y.length ||
    !p.x.every((x, i) => Number.isFinite(x) && (!i || x > p.x[i - 1])) ||
    !y.every(Number.isFinite)
  )
    return { status: 'UNKNOWN' };
  const v = y[y.length - 1];
  const result = (ok: boolean, detail: string) => ({ status: ok ? 'PASS' : 'FAIL', detail });
  const value = (id: string) =>
    Number(
      j.netlist
        .split('\n')
        .find((s) => s.startsWith(id + ' '))
        ?.split(' ')
        .at(-1),
    );
  if (secondary.includes(name)) {
    const input = p.traces.find((t) => t.name === 'v(raw)')?.y,
      current = p.traces.find((t) => t.name === 'i(vrail)')?.y;
    if (
      !input ||
      !current ||
      ![input, current].every((a) => a.length === y.length && a.every(Number.isFinite))
    )
      return { status: 'UNKNOWN' };
    const sample = [0.0003, 0.0008, 0.0015, 0.0024, 0.0028].map((t) =>
      p.x.findIndex((x) => x >= t && x < t + 0.00001),
    );
    if (sample.some((i) => i < 0)) return { status: 'UNKNOWN' };
    const limit = secondary.indexOf(name) === 1,
      sag = secondary.indexOf(name) === 2;
    const max = sample.reduce((a, i) => Math.max(a, -current[i]), 0);
    const ok = sample.every((i, k) => {
      const drop = sag && k === 2;
      const expected = k === 0 || k === 4 ? 0.105 : limit ? 0.755 : 0.505;
      return (
        Math.abs(input[i] - (drop ? 4.2 : 5)) < 0.001 &&
        Math.abs(current[i] + expected) < 0.001 &&
        Math.abs(y[i] - (drop ? 2.9 : 3.3)) < 0.001
      );
    });
    return result(
      ok,
      '次级稳态最大需求 ' +
        (1000 * max).toFixed(1) +
        ' mA · ' +
        (max > 0.7 ? '超700mA，不预测故障后电压' : sag ? '假设跌落下失去稳压' : '仅次级负载包络'),
    );
  }
  if (name.startsWith(cell)) {
    const vector = cellVectors.find(([level, ms]) => name === cell + level + 'V ' + ms + 'ms');
    if (!vector || p.x[p.x.length - 1] < 0.219) return { status: 'UNKNOWN' };
    const [level, ms] = vector;
    const high = level > 3;
    const longest = (limit: number) => {
      let start = -1,
        best = 0;
      y.forEach((v, i) => {
        if (high ? v > limit : v < limit) {
          if (start < 0) start = p.x[i];
          best = Math.max(best, p.x[i] - start);
        } else start = -1;
      });
      return best * 1000;
    };
    const sure = longest(high ? 4.35 : 2.3),
      possible = longest(high ? 4.25 : 2.5);
    const trigger = sure > (high ? 180 : 60),
      short = possible < (high ? 90 : 10);
    const peak = y.reduce((a, b) => (high ? Math.max(a, b) : Math.min(a, b)));
    return result(
      Math.abs(peak - level) < 0.02 && Math.abs(v - 3.7) < 0.02 && (ms <= (high ? 50 : 4) ? short : trigger),
      (high ? '过压' : '欠压') +
        ' · ' +
        sure.toFixed(2) +
        ' ms · ' +
        (trigger ? '满足检测延时' : short ? '未达到最短延时' : '不确定') +
        '，未验证切断',
    );
  }
  if (name.startsWith(ntc)) {
    const vector = ntcVectors.find(([ua, r]) => name === ntc + ua + 'µA ' + r + 'Ω');
    if (!vector || p.x[p.x.length - 1] < 0.034) return { status: 'UNKNOWN' };
    const [ua, r] = vector;
    const stop = ua === 100 ? v < 0.49 : v > 0.82;
    return result(
      Math.abs(v - ua * r * 1e-6) < 0.001 && stop === (r !== 10000) && Math.abs(y[0]) < 0.001,
      v.toFixed(3) + ' V · ' + (stop ? '达到暂停充电门限' : '未达到暂停门限'),
    );
  }
  const hi = value('Rhi'),
    lo = value('Rlo');
  if (!(hi > 0 && lo > 0)) return { status: 'UNKNOWN' };
  if (name.startsWith(coin)) {
    const z = value('Rsource') + 0.1,
      expected = ((3 / (1 + z * (1 / 30000 + 1 / (hi + lo)))) * lo) / (hi + lo);
    return result(
      Math.abs(v / expected - 1) < 0.002 && Math.abs(y[0]) < 0.001 && p.x[p.x.length - 1] > 0.039,
      '分压 ' + v.toFixed(4) + ' V · 仅指定负载',
    );
  }
  const bias = Number(name.slice(mode.length).replace('µA', '')) * 1e-6;
  const expected = (x: number) => (x / hi - bias) / (1 / hi + 1 / lo);
  const select = (x: number) => (x >= 1.2 ? '强制PWM请求' : x <= 0.5 ? '自动PFM请求' : '不确定');
  return result(
    Math.abs(y[0] - expected(1.7)) < 0.0001 &&
      Math.abs(v - expected(3.3)) < 0.0001 &&
      p.x[p.x.length - 1] > 0.0029,
    select(y[0]) + ' → ' + select(v) + ' · 未验证输出',
  );
}
