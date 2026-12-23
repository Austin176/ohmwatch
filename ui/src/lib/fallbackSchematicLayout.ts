import type { ScanRecord } from '../types/workbench.ts';
import { isGroundNet } from '../../../src/netClass.ts';

type Snapshot = NonNullable<ScanRecord['snapshot']>;
type Part = NonNullable<Snapshot['components']>[number];
type Net = NonNullable<Snapshot['nets']>[number];
type PartRecord = { comp: Part; names: Set<string>; count: number; missing: boolean };
type Point = { x: number; y: number };

export function netKind(name: string): 'power' | 'ground' | 'signal' {
  const n = name.trim();
  if (isGroundNet(n) || /^(?:GND|VSS)[A-Z0-9_-]*$/i.test(n)) return 'ground';
  return /^(?:(?:VBUS|VBAT|VIN|VOUT|VDD|VCC)[A-Z0-9_-]*|[+-]?\d+(?:\.\d+V|V\d*)(?:[_-].+)?)$/i.test(n)
    ? 'power' : 'signal';
}

function section(c: Part) {
  const info = [c.partClass, c.partNumber, c.displayName, c.value].join(' ');
  if (/regulator|power|buck|boost|ldo|ams1117|lm2596|稳压|电源/i.test(info) || /^(VR|BAT|BT)\d/i.test(c.designator)) return 0;
  if (/connector|header|连接器/i.test(info) || /^(J|P|CN|USB|CON)\d/i.test(c.designator)) return 2;
  return /^(U|IC|MCU)\d/i.test(c.designator) || /mcu|microcontroller|处理器/i.test(info) ? 1 : 3;
}

export const overviewLimit = 16;

export function schematicLayout(parts: Part[], nets: Net[], focus: string | null) {
  const records = new Map<string, PartRecord>(parts.map(c => [c.designator.toUpperCase(), {
    comp: c, names: new Set<string>(), count: 0, missing: false,
  }]));
  // Reserve every port before sampling so switching focus never moves a part.
  const networks = nets.map(net => ({
    name: net.name,
    pins: (net.pins ?? []).map(pin => {
      const key = pin.designator.toUpperCase();
      let record = records.get(key);
      if (!record) {
        record = { comp: { designator: pin.designator }, names: new Set(), count: 0, missing: true };
        records.set(key, record);
      }
      record.names.add(net.name);
      return { pin, key, slot: record.count++ };
    }),
  }));
  const cols = Math.max(1, Math.ceil(Math.sqrt(records.size)));
  const groups = [0, 1, 2, 3].map(() => [] as PartRecord[]);
  for (const record of records.values()) groups[section(record.comp)].push(record);
  let row = 0;
  const boxes = groups.flatMap((group, category) => {
    const start = row;
    row += Math.ceil(group.length / cols);
    return group.map((record, i) => ({
      ...record, category, x: 64 + (i % cols) * 264, y: 92 + (start + Math.floor(i / cols)) * 148,
      w: 204, h: 56,
    }));
  });
  const byDes = new Map(boxes.map(b => [b.comp.designator.toUpperCase(), b]));
  let omitted = 0;
  const routes = networks.map(({ name, pins }, index) => {
    const active = name === focus;
    const visible = active ? pins : pins.slice(0, overviewLimit);
    omitted += pins.length - visible.length;
    const ports = visible.map(({ pin, key, slot }) => {
      const box = byDes.get(key)!;
      return { pin, x: box.x + 6 + (slot + 0.5) * (box.w - 12) / box.count, y: box.y };
    });
    // One horizontal bus per occupied row, joined in a gap beside the first port.
    const lane = 12 + (index % 12) * 3;
    const spine = ports.length ? byDes.get(visible[0].key)!.x - lane : 0;
    const rows = new Map<number, number[]>();
    const segments: [Point, Point][] = [];
    for (const { x, y } of ports) {
      const bus = y - lane;
      segments.push([{ x, y }, { x, y: bus }]);
      const xs = rows.get(bus) ?? [];
      xs.push(x);
      rows.set(bus, xs);
    }
    for (const [y, xs] of rows) {
      if (rows.size > 1) xs.push(spine);
      if (xs.length > 1) segments.push([{ x: Math.min(...xs), y }, { x: Math.max(...xs), y }]);
    }
    if (rows.size > 1) segments.push([{ x: spine, y: Math.min(...rows.keys()) }, { x: spine, y: Math.max(...rows.keys()) }]);
    return { name, active, ports, segments, kind: netKind(name) };
  });
  routes.sort((a, b) => Number(a.active) - Number(b.active));
  return { boxes, byDes, routes, omitted, width: cols * 264 + 64, height: row * 148 + 32 };
}

export function topologyHit(layout: ReturnType<typeof schematicLayout>, p: Point, radius: number) {
  let closest = radius;
  let name: string | undefined;
  for (const route of layout.routes) {
    for (const [a, b] of route.segments) {
      const distance = Math.hypot(Math.max(a.x - p.x, p.x - b.x, 0), Math.max(Math.min(a.y, b.y) - p.y, p.y - Math.max(a.y, b.y), 0));
      if (distance <= closest) {
        closest = distance;
        name = route.name;
      }
    }
  }
  return name;
}
