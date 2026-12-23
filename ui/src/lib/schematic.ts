// SPDX-License-Identifier: AGPL-3.0-only
const ends = [
  [-60, 0],
  [60, 0],
];
const transistor = [
  [20, -60],
  [-60, 0],
  [20, 60],
];
export const sources = ['DC 5 1', 'SIN 0 1 1k 1', 'PULSE 0 5 0 1u 1u 5m 10m 1'];
export const library = {
  V: { name: ['电压源', 'Voltage'], value: sources[0], pins: ends },
  I: { name: ['电流源', 'Current'], value: 'DC 1m 1m', pins: ends },
  R: { name: ['电阻', 'Resistor'], value: '1k', pins: ends },
  C: { name: ['电容', 'Capacitor'], value: '1u', pins: ends },
  L: { name: ['电感', 'Inductor'], value: '1m', pins: ends },
  D: { name: ['二极管', 'Diode'], value: 'Si', pins: ends },
  Q: { name: ['NPN', 'NPN'], value: 'BJT', pins: transistor },
  M: { name: ['NMOS', 'NMOS'], value: 'FET', pins: transistor },
  E: {
    name: ['理想运放', 'Ideal op-amp'],
    value: '100000',
    pins: [
      [60, 0],
      [-60, -20],
      [-60, 20],
    ],
  },
  X: { name: ['子电路', 'Subcircuit'], value: '', pins: ends },
  GND: { name: ['接地', 'Ground'], value: '', pins: [[0, -20]] },
};
export type Kind = keyof typeof library;
export type Point = { x: number; y: number };
export type Device = Point & {
  id: string;
  kind: Kind;
  turn: number;
  value: string;
  labels?: string[];
  model?: string;
};
export type Wire = [string, string];
export type Sheet = { origin?: string; parts: Device[]; wires: Wire[]; probes: string[] };
export function device(kind: Kind, id: string, x: number, y: number): Device {
  return { kind, id, x, y, turn: kind === 'V' || kind === 'I' ? 1 : 0, value: library[kind].value };
}
export const sample: Sheet = {
  parts: [
    { ...device('V', 'V1', 160, 200), value: sources[2] },
    device('R', 'R1', 380, 100),
    { ...device('C', 'C1', 600, 200), turn: 1 },
    device('GND', 'GND1', 160, 340),
    device('GND', 'GND2', 600, 340),
  ],
  wires: [
    ['V1.1', 'R1.1'],
    ['R1.2', 'C1.1'],
    ['V1.2', 'GND1.1'],
    ['C1.2', 'GND2.1'],
  ],
  probes: ['V1.1', 'C1.1'],
};
export function terminals(d: Device) {
  const offsets =
    d.kind === 'X' && d.labels
      ? d.labels.map((_, i) => [
          i % 2 === 0 ? -80 : 80,
          20 * Math.floor(i / 2) - 10 * (Math.ceil(d.labels!.length / 2) - 1),
        ])
      : library[d.kind].pins;
  return offsets.map(([x, y], i) => {
    for (let j = 0; j < d.turn; j++) [x, y] = [-y, x];
    return { id: d.id + '.' + (i + 1), x: d.x + x, y: d.y + y, vertical: Math.abs(y) > Math.abs(x) };
  });
}

// A wire joins terminal IDs, independently of the screen coordinates.
export function networks(sheet: Sheet) {
  const groups = new Map<string, string>();
  for (const part of sheet.parts)
    for (const pin of terminals(part)) groups.set(pin.id, part.kind === 'GND' ? '0' : pin.id);
  for (const [a, b] of sheet.wires) {
    const left = groups.get(a),
      right = groups.get(b);
    if (!left || !right) throw Error('Invalid terminal');
    const name = left === '0' || right === '0' ? '0' : left;
    for (const [id, group] of groups) if (group === left || group === right) groups.set(id, name);
  }
  const labels = new Map<string, string>();
  for (const [id, group] of groups) {
    if (group === '0') continue;
    if (!labels.has(group)) labels.set(group, 'n' + (labels.size + 1));
    groups.set(id, labels.get(group)!);
  }
  return groups;
}
export function compile(sheet: Sheet, english = false) {
  const nets = networks(sheet);
  if (![...nets.values()].includes('0')) throw Error(english ? 'Add ground' : '请添加接地符号');
  const lines: string[] = [];
  const models = new Set<string>();
  for (const d of sheet.parts) {
    if (d.kind === 'GND') continue;
    const pins = terminals(d);
    const nodes = pins.map((p) => nets.get(p.id)!);
    for (const p of pins)
      if (!sheet.wires.some((w) => w.includes(p.id))) throw Error(p.id + (english ? ' is open' : ' 引脚未连接'));
    if (nodes.length === 2 && nodes[0] === nodes[1]) throw Error(d.id + (english ? ' is shorted' : ' 两端短接'));
    if (!d.value.trim() || /[\r\n]/.test(d.value))
      throw Error(d.id + (english ? ' needs a value' : ' 请填写参数'));
    let value = d.value;
    if (d.kind === 'V' || d.kind === 'I') {
      const [wave, ...fields] = value.split(' ');
      const ac = fields.pop();
      const numbers = [...fields, ac];
      if (
        fields.length !== ({ DC: 1, SIN: 3, PULSE: 7 } as Record<string, number>)[wave] ||
        numbers.some((s) => !s || !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:meg|[pnumkg])?$/i.test(s))
      )
        throw Error(d.id + (english ? ' invalid source parameters' : ' 信号源参数有误'));
      value =
        wave === 'DC' ? 'DC ' + fields[0] + ' AC ' + ac : 'AC ' + ac + ' ' + wave + '(' + fields.join(' ') + ')';
    }
    if (d.kind === 'X') {
      if (!d.model) throw Error('Missing subcircuit');
      models.add(d.model);
      lines.push(['X' + d.id, ...nodes, value].join(' '));
      continue;
    }
    if (d.kind === 'D') models.add('.model Si D(IS=2n N=1.8)');
    if (d.kind === 'Q') models.add('.model BJT NPN(IS=5f BF=100)');
    if (d.kind === 'M') {
      nodes.push(nodes[2]);
      models.add('.model FET NMOS(VTO=1 KP=100u)');
    }
    if (d.kind === 'E') nodes.splice(1, 0, '0');
    lines.push([d.id, ...nodes, value.trim(), ...(d.kind === 'M' ? ['W=100u L=1u'] : [])].join(' '));
  }
  if (!lines.some((l) => /^[VI]/.test(l))) throw Error(english ? 'Add a source' : '请添加电源');
  if (
    !lines.some((l) => /^\w+ (?:\w+ )*0 /.test(l)) ||
    !sheet.wires.some((w) => w.some((p) => p.startsWith('GND')))
  )
    throw Error(english ? 'Connect ground' : '请将地线接入电路');
  return [...lines, ...models].join('\n');
}
export function removeDevice(sheet: Sheet, id: string): Sheet {
  const other = (pin: string) => !pin.startsWith(id + '.');
  return {
    origin: sheet.origin,
    parts: sheet.parts.filter((p) => p.id !== id),
    wires: sheet.wires.filter((w) => w.every(other)),
    probes: sheet.probes.map((p) => (other(p) ? p : '')),
  };
}
