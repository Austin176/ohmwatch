// SPDX-License-Identifier: AGPL-3.0-only
import { passiveComponent } from './spice.ts';
import { device, terminals, library, type Device, type Sheet } from './schematic.ts';
import type { ScanRecord } from '../types/workbench.ts';

export type Part = NonNullable<NonNullable<ScanRecord['snapshot']>['components']>[number];

// Split repeated complete pin sets with independent instance IDs. Disjoint
// units of one package (and units sharing only supply pins) still merge.
export function physicalRefs(parts: Part[]) {
  const seen = new Map<string, string>();
  const repeated = new Set<string>();
  for (const p of parts) {
    if (!p.uniqueId || !p.designator || !p.pins?.length) continue;
    const numbers = p.pins.map(pin => pin.number?.trim()).sort();
    if (!numbers.every(Boolean)) continue;
    const key = JSON.stringify([p.designator, numbers]);
    const prev = seen.get(key);
    if (prev && prev !== p.uniqueId) repeated.add(p.designator);
    seen.set(key, p.uniqueId);
  }
  return (p: Pick<Part, 'designator' | 'uniqueId'>) =>
    repeated.has(p.designator) ? JSON.stringify([p.designator, p.uniqueId]) : p.designator;
}

export function mergeSymbols(parts: Part[]) {
  const ref = physicalRefs(parts);
  const grouped = new Map<string, Part>();
  for (const p of parts) {
    const prev = grouped.get(ref(p));
    if (!prev) {
      grouped.set(ref(p), { ...p, pins: [...(p.pins ?? [])] });
      continue;
    }
    if (prev.lcscId !== p.lcscId) prev.lcscId = undefined;
    if (prev.partNumber !== p.partNumber || prev.value !== p.value) {
      prev.partNumber = undefined;
      prev.value = undefined;
    }
    for (const pin of p.pins ?? []) {
      if (!prev.pins!.some((q) => q.number === pin.number && q.net === pin.net)) prev.pins!.push(pin);
    }
  }
  return [...grouped.values()];
}

// Bare SPICE model cards have electrical roles, not package pin numbers.
// Wrap only numeric primitives and require the user to bind the role order.
export function normalizeLocalModel(filename: string, data: string) {
  if (/\.(ibs|ibis)$/i.test(filename) || /^\s*\[IBIS Ver\]/im.test(data))
    throw Error('IBIS · 仅识别格式，须使用外部信号完整性求解器，未加载');
  if (/\.(s\d+p|ts)$/i.test(filename) || /^\s*#\s*(?:[kmg]?hz)\s+s\s+(?:ma|db|ri)\b/im.test(data))
    throw Error('Touchstone · 仅识别格式，须使用外部网络参数求解器，未加载');
  if (/\$CDNENCSTART|^\s*\.protect\b/im.test(data)) throw Error('受保护模型仅支持原厂指定的外部求解器');
  if (data.length > 12000) throw Error('Model library > 12 KB');
  const clean = data
    .split(/\r?\n/)
    .filter((l) => !/^\s*\*/.test(l))
    .join('\n')
    .trim();
  if (!/^\.model\s/i.test(clean)) return data;
  return clean
    .replace(/\r?\n\s*\+\s*/g, ' ')
    .split(/\n+/)
    .map((line) => {
      const match = /^\.model\s+([\w.-]+)\s+(D|NPN|PNP|NMOS|PMOS)\s*(.*)$/i.exec(line.trim());
      if (!match) throw Error('仅支持独立的二极管、BJT、MOS 数字参数卡');
      const [, name, type, raw] = match;
      const params = raw
        .replace(/^\((.*)\)$/, '$1')
        .replace(/\s*=\s*/g, '=')
        .trim()
        .split(/[\s,]+/);
      if (!params.every((p) => /^[A-Z]\w*=[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:meg|[pnumkg])?$/i.test(p)))
        throw Error('不支持表达式、指令或未识别的参数');
      const [device, ports] = /^D$/i.test(type)
        ? ['D', 'A K']
        : /MOS$/i.test(type)
          ? ['M', 'D G S B']
          : ['Q', 'C B E'];
      return [
        '.subckt ' + name + ' ' + ports,
        device + '1 ' + ports + ' localcard',
        '.model localcard ' + type + ' (' + params.join(' ') + ')',
        '.ends',
      ].join('\n');
    })
    .join('\n');
}

// Automatic matches require the exact MPN and physical pin numbers. Manual mappings use header order.
export function parseModels(text: string) {
  const models = new Map<string, { pins: string[]; body: string }>();
  let name = '',
    pins: string[] = [],
    lines: string[] = [];
  if (text.length > 12000) throw Error('Model library > 12 KB');
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith('*')) continue;
    if (!name) {
      const [cmd, key, ...order] = l.split(/\s+/);
      if (
        cmd.toLowerCase() !== '.subckt' ||
        !key ||
        !/^[\w.-]+$/.test(key) ||
        order.length < 2 ||
        order.length > 16 ||
        new Set(order.map((s) => s.toUpperCase())).size !== order.length ||
        order.some((s) => !/^\w+$/.test(s) || s === '0') ||
        models.has(key.toUpperCase())
      )
        throw Error('Expected .SUBCKT MPN pin1 pin2 …');
      name = key.toUpperCase();
      pins = order;
      lines = [l];
      continue;
    }
    if (/^\.ends(?:\s|$)/i.test(l)) {
      const endName = l.split(/\s+/).slice(1).join(' ').toUpperCase();
      if (lines.length < 2 || (endName && endName !== name)) throw Error('Invalid .ENDS');
      models.set(name, { pins, body: [...lines, '.ends'].join('\n') });
      name = '';
      continue;
    }
    if (
      !/^(?:[rclvidqmegfhk]\w*\s|\.model\s+\w+\s+(?:d|npn|pnp|nmos|pmos)\b)/i.test(l) ||
      !/^[\w.+(),= \t-]+$/.test(l)
    )
      throw Error('Unsupported model line: ' + l);
    lines.push(l);
  }
  if (name) throw Error('Missing .ENDS');
  return models;
}
export function matchPart(p: Part, models: ReturnType<typeof parseModels>) {
  const pins = p.pins ?? [],
    id = p.designator;
  if (
    !/^[a-z]\w*$/i.test(id) ||
    !pins.length ||
    pins.some((pin) => !pin.net?.trim() || !pin.number) ||
    new Set(pins.map((pin) => pin.number)).size !== pins.length
  )
    return;
  const model = models.get(p.partNumber?.toUpperCase() ?? '');
  if (model) {
    if (model.pins.length !== pins.length || !model.pins.every((n) => pins.some((pin) => pin.number === n)))
      return;
    return {
      ...device('X', id, 0, 0),
      value: p.partNumber!,
      model: model.body,
      labels: model.pins.map((n) => pins.find((pin) => pin.number === n)!.net),
    };
  }
  const component = passiveComponent(p);
  if (component) return { ...device(id[0].toUpperCase() as 'R' | 'L' | 'C', id, 0, 0), ...component };
}
export function extract(parts: Device[], origin: string): Sheet {
  if (!parts.length || parts.length > 300) throw Error('Select 1–300 devices');
  if (new Set(parts.map((p) => p.id.toUpperCase())).size !== parts.length)
    throw Error('Duplicate designator');
  const sheet: Sheet = { parts: [], wires: [], probes: ['', ''], origin };
  const last = new Map<string, string>();
  let row = 0,
    col = 0;
  for (const part of parts) {
    const shunt =
      part.kind !== 'X' ? (part.labels?.findIndex((label) => /^(0|gnd)$/i.test(label)) ?? -1) : -1;
    const x = 100 + col * 200,
      y = 120 + row * 300 + (shunt >= 0 ? 60 : 0);
    const d = { ...part, x, y, turn: shunt === 0 ? 3 : shunt === 1 ? 1 : part.turn };
    sheet.parts.push(d);
    if (++col === 4) {
      col = 0;
      row++;
    }
    terminals(d).forEach((pin, i) => {
      const key = d.labels![i];
      const ground = /^(gnd|0)$/i.test(key);
      const prev = last.get(ground ? '0' : key);
      if (ground && (d.kind !== 'X' || !prev)) {
        const g = device(
          'GND',
          'GND' + sheet.parts.length,
          d.kind === 'X' ? x : pin.x,
          d.kind === 'X' ? y + 116 : pin.y + 60,
        );
        sheet.parts.push(g);
        sheet.wires.push([pin.id, g.id + '.1']);
      } else if (prev) sheet.wires.push([prev, pin.id]);
      last.set(ground ? '0' : key, pin.id);
    });
  }
  return sheet;
}
export function restoreSheet(s: Sheet) {
  if (
    !Array.isArray(s?.parts) ||
    s.parts.length > 1000 ||
    !Array.isArray(s.wires) ||
    s.wires.length > 5000 ||
    !Array.isArray(s.probes) ||
    s.probes.length !== 2
  )
    throw Error('Invalid draft');
  if (s.origin !== undefined && typeof s.origin !== 'string') throw Error('Invalid origin');
  const pins = new Set<string>(),
    ids = new Set<string>();
  for (const d of s.parts) {
    if (
      !Object.hasOwn(library, d.kind) ||
      typeof d.value !== 'string' ||
      !Number.isFinite(d.x) ||
      !Number.isFinite(d.y) ||
      !Number.isInteger(d.turn) ||
      d.turn < 0 ||
      d.turn > 3 ||
      typeof d.id !== 'string' ||
      !/^[a-z]\w*$/i.test(d.id) ||
      ids.has(d.id)
    )
      throw Error('Invalid part');
    if (
      d.kind === 'X' &&
      (!d.model ||
        !d.labels ||
        parseModels(d.model).get(d.value.toUpperCase())?.pins.length !== d.labels.length)
    )
      throw Error('Invalid model');
    if (
      d.labels &&
      (!Array.isArray(d.labels) || d.labels.length > 16 || d.labels.some((l) => typeof l !== 'string'))
    )
      throw Error('Invalid labels');
    ids.add(d.id);
    for (const p of terminals(d)) pins.add(p.id);
  }
  if (
    s.wires.some((w) => !Array.isArray(w) || w.length !== 2 || w.some((id) => !pins.has(id))) ||
    s.probes.some((id) => id !== '' && !pins.has(id))
  )
    throw Error('Invalid wires');
  return s;
}
