// SPDX-License-Identifier: AGPL-3.0-only
import { devicePorts } from './devicePorts.ts';
import { matchPart, type Part, type parseModels } from './edaCircuit.ts';
import { deck, type Analysis } from './spice.ts';

export type Binding = { kind: string; pins: string[]; value?: string };
export type PortSetting = { binding?: Binding; port?: string; resistance?: string; pressed?: boolean };
export type OriginalModel = {
  id: string;
  labels: string[];
  category: string;
  detail: string;
  nominalV?: number;
  regulator?: 'fixed' | 'adjust' | 'ldo';
  ports?: string[];
  definition?: string;
  render: (nodes: string[]) => string[];
};
const grounded = (s: string) => /^(GND|0)$/i.test(s);
export function originalModel(
  p: Part,
  lib: ReturnType<typeof parseModels>,
  setting: PortSetting = {},
): OriginalModel | undefined {
  const id = p.designator,
    mpn = p.partNumber?.toUpperCase() ?? '',
    pins = p.pins ?? [];
  if (setting.binding) {
    const { kind, pins: order, value } = setting.binding;
    const name = kind.startsWith('X:') ? kind.slice(2) : '';
    const sub = lib.get(name);
    if (!id.trim() || (!sub && !['R', 'C', 'L', 'I'].includes(kind))) return;
    if (order.length !== (sub?.pins.length ?? 2) || new Set(order).size !== order.length) return;
    const labels = Array.from(order, (number) => {
      const matches = pins.filter((pin) => pin.number === number);
      return number && matches.length === 1 ? matches[0].net : '';
    });
    if (labels.some((net) => !net?.trim()) || new Set(labels).size < 2) return;
    const v = Number(value);
    if (!sub && (!Number.isFinite(v) || v <= 0 || !/^[0-9.eE+-]+$/.test(value ?? ''))) return;
    // Keep arbitrary schematic references out of executable SPICE text.
    const ref = (sub ? 'X' : kind) + 'bind_' + Array.from(id, (c) => c.codePointAt(0)).join('_');
    return {
      id,
      labels,
      definition: sub?.body,
      category: name || kind + ' ' + v,
      detail: '手动映射 · ' + order.join(' → ') + ' · 仅模拟映射端口',
      render: (nodes) => [[ref, ...nodes, name || v].join(' ')],
    };
  }
  if (
    !/^[a-z]\w*$/i.test(id) ||
    !pins.length ||
    pins.some((q) => !q.number) ||
    new Set(pins.map((q) => q.number)).size !== pins.length
  )
    return;
  const mapped = matchPart(p, lib);
  if (mapped)
    return {
      id,
      labels: mapped.labels,
      category: mapped.kind === 'X' ? 'SUBCKT' : mapped.value,
      detail: mapped.model ? '本地子电路 · 物理脚号匹配' : '基础元件 · ' + mapped.value,
      definition: mapped.model,
      render: (n) => [[mapped.kind === 'X' ? 'X' + id : id, ...n, mapped.value].join(' ')],
    };
  if (!mpn || lib.has(mpn)) return;
  const pin = (num: string) => pins.find((q) => q.number === num);
  function model(
    numbers: string,
    category: string,
    detail: string,
    render: OriginalModel['render'],
  ): OriginalModel | undefined {
    const labels = numbers.split(' ').map((num) => pin(num)?.net ?? '');
    if (labels.every(Boolean)) return { id, labels, category, detail, render };
  }
  const two = pins.length === 2;
  if (two && mpn === 'MPZ1608S101ATAH0')
    return model('1 2', '磁珠', '30 mΩ + 159 nH 低频近似，未模拟损耗曲线与饱和', ([a, b]) => [
      'R' + id + ' ' + a + ' m' + id + ' 30m',
      'L' + id + ' m' + id + ' ' + b + ' 159n',
    ]);
  if (two && mpn === 'BSMD1812-400-12V')
    return model('1 2', 'PTC', '冷态 25 mΩ 假设，不模拟跳闸', ([a, b]) => ['R' + id + ' ' + a + ' ' + b + ' 25m']);
  if (two && mpn === 'TS-KG07U')
    return model('1 2', '按键', '开路 100 MΩ，按下 100 mΩ 假设，无抖动', ([a, b]) => [
      'R' + id + ' ' + a + ' ' + b + (setting.pressed ? ' 100m' : ' 100Meg'),
    ]);
  if (two && mpn === 'SMAJ5.0A' && pin('1')?.name === 'K' && pin('2')?.name === 'A')
    return model('2 1', 'TVS', '单向，BV 7 V，动态电阻取 50 mΩ，仅作近似', ([a, k]) => [
      'D' + id + ' ' + a + ' ' + k + ' tv' + id,
      '.model tv' + id + ' D(BV=7 IBV=1m RS=0.05)',
    ]);
  if ((mpn === 'ESD5B5.0ST1G' && two) || (mpn === 'ESD122DMXR' && pins.length === 3 && pin('1')?.name === 'GND')) {
    const dual = mpn === 'ESD122DMXR';
    return model(
      dual ? '1 2 3' : '2 1',
      'ESD',
      dual ? '双路双向 · 0.2 pF/路，近似钳位，非浪涌认证' : '双向近似钳位 · 支路 BV 5.8 V，未计结电容',
      ([g, ...io]) => [
        '.model cl' + id + ' D(BV=' + (dual ? '7.9' : '5.8') + ' IBV=1m RS=0.25)',
        ...io.flatMap((n, i) => [
          'Da' + id + i + ' ' + n + ' k' + id + i + ' cl' + id,
          'Db' + id + i + ' ' + g + ' k' + id + i + ' cl' + id,
          ...(dual ? ['C' + id + i + ' ' + n + ' ' + g + ' 0.2p'] : []),
        ]),
      ],
    );
  }
  if (
    (mpn === 'X322524MOB4SI' && pins.length === 4 && ['2', '4'].every((n) => grounded(pin(n)?.net ?? ''))) ||
    (mpn === 'SC-32S32.768KHZ20PPM7PF' && two)
  ) {
    const fast = !two,
      f = fast ? 24e6 : 32768,
      cm = fast ? 10e-15 : 3e-15;
    return model(fast ? '1 3' : '1 2', '晶体', 'BVD 标称频率近似 · Rm/Cm/C0 假设，不判断起振', ([a, b]) => [
      'R' + id + ' ' + a + ' r' + id + (fast ? ' 40' : ' 50k'),
      'L' + id + ' r' + id + ' l' + id + ' ' + 1 / ((2 * Math.PI * f) ** 2 * cm),
      'Cm' + id + ' l' + id + ' ' + b + ' ' + cm,
      'Cp' + id + ' ' + a + ' ' + b + (fast ? ' 3p' : ' 1p'),
    ]);
  }
  const ldo = mpn === 'TLV75518PDBVR',
    adjust = mpn === 'TPS62825DMQR';
  if (ldo || adjust || ['TPS6282518DMQR', 'TPS6282533DMQR'].includes(mpn)) {
    const order = ldo ? '1 3 2 5' : '6 1 4 5 3';
    if (
      pins.length !== (ldo ? 5 : 6) ||
      order
        .split(' ')
        .map((n) => pin(n)?.name)
        .join(' ') !== (ldo ? 'IN EN GND OUT' : 'VIN EN GND SW FB')
    )
      return;
    const target = mpn === 'TPS6282533DMQR' ? 3.3 : adjust ? 0.6 : 1.8;
    const result = model(
      order,
      ldo ? 'LDO' : 'Buck',
      '直流近似 · 需 VIN、EN 偏置' +
        (ldo ? '' : adjust ? '及外部 L 和反馈 (FB 0.6 V)' : '及外部 L 和反馈') +
        '；无开关、限流、PG 或输入功耗',
      ([vin, en, g, out, fb]) => {
        const ref = adjust ? '0.6+1000*(0.6-v(' + fb + ',' + g + '))' : String(target);
        return [
          'Rin' + id + ' ' + vin + ' ' + g + ' 1G',
          'Ren' + id + ' ' + en + ' ' + g + ' 1G',
          'B' +
            id +
            ' reg' +
            id +
            ' ' +
            g +
            ' V=(v(' +
            en +
            ',' +
            g +
            ')>1)*max(0,min(v(' +
            vin +
            ',' +
            g +
            ')-' +
            (ldo ? '0.2' : '0') +
            ',' +
            ref +
            '))',
          'Ro' + id + ' reg' + id + ' ' + out + ' 0.03',
        ];
      },
    );
    if (result && !adjust) result.nominalV = target;
    if (result) result.regulator = ldo ? 'ldo' : adjust ? 'adjust' : 'fixed';
    return result;
  }
  const { socket, supply } = devicePorts(mpn,pins.length);
  if ((socket || supply) && pins.some((q) => grounded(q.net))) {
    const ports = [
      ...new Set(
        pins.filter((q) => q.net && !grounded(q.net) && (socket || supply?.test(q.name))).map((q) => q.net),
      ),
    ];
    if (!ports.length) return;
    const net = setting.port && ports.includes(setting.port) ? setting.port : ports[0];
    return {
      id,
      ports,
      labels: [net, '0'],
      category: socket ? '接口负载' : '电源负载',
      detail: '仅选定端口对地电阻，需填写假设阻值。无内部逻辑、时序或协议。',
      render: ([n]) => {
        const r = Number(setting.resistance);
        if (!Number.isFinite(r) || r <= 0) throw Error(id + ' · 请填写端口等效电阻 (Ω)');
        return ['Rload' + id + ' ' + n + ' 0 ' + r];
      },
    };
  }
}

export type Stimulus = { net: string; value: string };
export function originalDeck(
  models: OriginalModel[],
  sources: Stimulus[],
  mode: Analysis,
  params: string,
  reference = '',
) {
  const nodes = new Map<string, string>(),
    defs = new Set<string>(),
    lines: string[] = [];
  if (!models.length) throw Error('请选择原图元件');
  if (
    reference &&
    (!models.some((m) => m.labels.includes(reference)) || models.some((m) => m.labels.some(grounded)))
  )
    throw Error('请核对参考地，不能合并不同地网');
  const node = (name: string) => {
    if (grounded(name) || name === reference) return '0';
    if (!nodes.has(name)) nodes.set(name, 'n' + (nodes.size + 1));
    return nodes.get(name)!;
  };
  for (const m of models) {
    if (m.regulator && mode !== 'op' && mode !== 'dc') throw Error(m.id + ' · 仅支持直流分析');
    const ns = m.labels.map(node);
    if (m.regulator && ns[2] !== '0') throw Error(m.id + ' · GND 未连接');
    if (ns.length === 2 && ns[0] === ns[1]) throw Error(m.id + ' · 两端短接');
    if (m.definition) defs.add(m.definition);
    lines.push(...m.render(ns));
  }
  const driven = new Set<string>();
  sources.forEach(({ net, value }, i) => {
    if (!nodes.has(net) || driven.has(net) || !/^[a-z\d+.,() -]+$/i.test(value) || !value.trim())
      throw Error('请核对激励网络与数值');
    driven.add(net);
    lines.push('Vdrive' + (i + 1) + ' ' + node(net) + ' 0 ' + value);
  });
  if (!driven.size) throw Error('请选择激励网络');
  for (const m of models)
    if (m.regulator) {
      const [vin, en, g, sw, fb] = m.labels;
      if (
        (!grounded(g) && g !== reference) ||
        ![vin, en].every((n) => driven.has(n) || models.some((other) => other !== m && other.labels.includes(n)))
      )
        throw Error(m.id + ' · 请接入 VIN、EN 和地');
      if (
        fb &&
        (!models.some(
          (other) =>
            other.id.startsWith('L') &&
            other.labels.includes(sw) &&
            (m.regulator === 'adjust' || other.labels.includes(fb)),
        ) ||
          !models.some((other) => other !== m && other.labels.includes(fb)))
      )
        throw Error(m.id + ' · 缺电感或反馈网络');
    }
  if (new Set(models.map((m) => m.id.toUpperCase())).size !== models.length) throw Error('Duplicate reference');
  const input = deck([...lines, ...defs].join('\n'), mode, params);
  return { input, nodes };
}
