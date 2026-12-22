import assert from 'node:assert/strict';
import test from 'node:test';
import { netKind, schematicLayout, topologyHit } from '../ui/src/lib/fallbackSchematicLayout.ts';

test('fallback distinguishes signed rails, reference grounds and signals', () => {
  for (const name of ['+3V3', '+5V', '+1V8', '+12V', '-5V', '+3.3V', '3V3', '5V', 'VBUS_5V', 'VBAT1', 'VIN_SYS', 'VOUT2', 'vddio', 'VCC', 'VDDA']) {
    assert.equal(netKind(name), 'power', name);
  }
  for (const name of ['GND2', 'AGND', 'DGND', 'PGND', 'VSS1', 'VSSA', 'GND_RF']) {
    assert.equal(netKind(name), 'ground', name);
  }
  for (const name of ['UART1_TX', 'I2C1_SDA', 'GPIO_PA0', '5VOLT_ENABLE', 'TX_VCC']) {
    assert.equal(netKind(name), 'signal', name);
  }
});

const partNumber = 'STM32F103C8T6-EXTENDED-PART-NUMBER';
const parts = ['R1', 'U1', 'J1', 'U2', 'C1', 'D1', 'C2', 'R2'].map(designator => ({
  designator, partNumber: designator === 'U1' ? partNumber : designator === 'U2' ? 'AMS1117' : '',
}));
const pins = Array.from({ length: 24 }, (_, i) => ({
  designator: parts[i % parts.length].designator, pinNumber: String(i + 1), pinName: 'GND',
}));
const nets = [{ name: 'GND', pins }, { name: 'UART1_TX', pins: [
  { designator: 'U1', pinNumber: '33', pinName: 'TX' },
  { designator: 'J1', pinNumber: '4', pinName: 'TX' },
] }];

test('overview reports omitted connections and focus restores every individual port', () => {
  const overview = schematicLayout(parts, nets, null);
  assert.equal(overview.omitted, 8);
  assert.equal(overview.routes[0].ports.length, 16);
  const layout = schematicLayout(parts, nets, 'GND');
  assert.equal(layout.omitted, 0);
  assert.deepEqual(layout.boxes, overview.boxes);
  const route = layout.routes.find(r => r.active)!;
  assert.deepEqual(route.ports.map(p => p.pin), pins);
  for (const port of route.ports) {
    assert.equal(topologyHit(layout, port, 1), 'GND');
    assert.ok(route.segments.some(([a, b]) => a.x === port.x && a.y === port.y && b.y < a.y));
  }
});

test('functional groups keep distinct boxes and orthogonal wires outside all bodies', () => {
  const layout = schematicLayout(parts, nets, 'GND');
  assert.deepEqual(layout.boxes.slice(0, 4).map(b => b.comp.designator), ['U2', 'U1', 'J1', 'R1']);
  for (const [i, b] of layout.boxes.entries()) {
    for (const other of layout.boxes.slice(i + 1)) {
      assert.ok(b.x + b.w <= other.x || other.x + other.w <= b.x || b.y + b.h <= other.y || other.y + other.h <= b.y);
    }
    for (const route of layout.routes) {
      for (const [a, z] of route.segments) {
        assert.ok(a.x === z.x || a.y === z.y);
        assert.ok(Math.max(a.x, z.x) <= b.x || Math.min(a.x, z.x) >= b.x + b.w ||
          Math.max(a.y, z.y) <= b.y || Math.min(a.y, z.y) >= b.y + b.h);
      }
    }
  }
});

test('full part metadata and attached net names survive layout', () => {
  const box = schematicLayout(parts, nets, null).byDes.get('U1')!;
  assert.equal(box.comp.partNumber, partNumber);
  assert.deepEqual([...box.names], ['GND', 'UART1_TX']);
});

test('wire hits identify the net even with a missing component record', () => {
  const layout = schematicLayout([], [nets[1]], null);
  assert.equal(layout.byDes.get('J1')?.missing, true);
  const [a, b] = layout.routes[0].segments.find(([a, b]) => a.y === b.y)!;
  assert.equal(topologyHit(layout, { x: (a.x + b.x) / 2, y: a.y }, 2), 'UART1_TX');
  assert.equal(topologyHit(layout, { x: 0, y: 0 }, 2), undefined);
});
