import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseEpro2SchematicArchive,
  parseEpro2SchematicRecordStream,
} from '../src/collector/epro2Schema.ts';

function record(left: Record<string, unknown>, right: Record<string, unknown>): string {
  return JSON.stringify(left) + '||' + JSON.stringify(right);
}

function schematicRecordStream(): string {
  return [
    record({ type: 'DOCHEAD', id: 'symbol-doc' }, { docType: 'SYMBOL', uuid: 'symbol-1' }),
    record({ type: 'PIN', id: 'pin-1' }, { x: 0, y: 0 }),
    record({ type: 'ATTR', id: 'pin-number' }, { parentId: 'pin-1', key: 'Pin Number', value: '1' }),
    record({ type: 'ATTR', id: 'pin-name' }, { parentId: 'pin-1', key: 'Pin Name', value: 'VIN' }),
    record({ type: 'DOCHEAD', id: 'device-doc' }, { docType: 'DEVICE', uuid: 'device-1' }),
    record({ type: 'META', id: 'device-meta' }, {
      attributes: {
        'Manufacturer Part': 'TEST-IC',
        Name: 'Test power IC',
        Manufacturer: 'Example Semiconductor',
        'Add into BOM': 'yes',
        'Supplier Part': 'C1234567',
        Datasheet: 'https://example.invalid/test-ic.pdf',
      },
    }),
    record({ type: 'DOCHEAD', id: 'schematic-page' }, { docType: 'SCH_PAGE', uuid: 'page-1' }),
    record({ type: 'COMPONENT', id: 'component-1' }, { partId: 'TEST-IC.1', x: 100, y: 100, rotation: 0 }),
    record({ type: 'ATTR', id: 'component-1-designator' }, { parentId: 'component-1', key: 'Designator', value: 'U1' }),
    record({ type: 'ATTR', id: 'component-1-symbol' }, { parentId: 'component-1', key: 'Symbol', value: 'symbol-1' }),
    record({ type: 'ATTR', id: 'component-1-device' }, { parentId: 'component-1', key: 'Device', value: 'device-1' }),
    record({ type: 'WIRE', id: 'wire-1' }, { zIndex: 1 }),
    record({ type: 'LINE', id: 'line-1' }, {
      lineGroup: 'wire-1', startX: 100, startY: 100, endX: 100, endY: 110,
    }),
    record({ type: 'ATTR', id: 'wire-1-net' }, { parentId: 'wire-1', key: 'NET', value: 'VIN' }),
    // Newer .epru streams can store the record header on the right side of ||.
    record({ zIndex: 2 }, { type: 'WIRE', id: 'wire-2' }),
    record({ lineGroup: 'wire-2', startX: 100, startY: 110, endX: 100, endY: 120 }, {
      type: 'LINE', id: 'line-2',
    }),
    record({ type: 'COMPONENT', id: 'component-2' }, { partId: 'TEST-IC.1', x: 100, y: 120, rotation: 0 }),
    record({ type: 'ATTR', id: 'component-2-designator' }, { parentId: 'component-2', key: 'Designator', value: 'U2' }),
    record({ type: 'ATTR', id: 'component-2-symbol' }, { parentId: 'component-2', key: 'Symbol', value: 'symbol-1' }),
    record({ type: 'ATTR', id: 'component-2-device' }, { parentId: 'component-2', key: 'Device', value: 'device-1' }),
  ].join('\n');
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(filename: string, data: Buffer): Buffer {
  const name = Buffer.from(filename, 'utf8');
  const checksum = crc32(data);
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(data.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(name.length, 26);
  const local = Buffer.concat([localHeader, name, data]);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(data.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(name.length, 28);
  centralHeader.writeUInt32LE(0, 42);
  const central = Buffer.concat([centralHeader, name]);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

test('parses .epru schematic components, symbol pins and connected named nets', () => {
  const parsed = parseEpro2SchematicRecordStream(schematicRecordStream());
  assert.equal(parsed.schematicAvailable, true);
  assert.equal(parsed.pageCount, 1);
  assert.equal(parsed.components.length, 2);
  assert.equal(parsed.totalWireSegments, 2);
  assert.equal(parsed.warnings.length, 0);
  assert.deepEqual(parsed.components.map((component) => component.designator), ['U1', 'U2']);
  assert.deepEqual(parsed.components.map((component) => component.pins[0]?.net), ['VIN', 'VIN']);
  assert.equal(parsed.components[0]?.partNumber, 'TEST-IC');
  assert.equal(parsed.components[0]?.pins[0]?.number, '1');
  assert.equal(parsed.nets.length, 1);
  assert.equal(parsed.nets[0]?.name, 'VIN');
  assert.equal(parsed.nets[0]?.pins.length, 2);
});

test('reads the .epru stream from an .epro2 ZIP archive', () => {
  const archive = storedZip('project/schematic.epru', Buffer.from(schematicRecordStream(), 'utf8'));
  const parsed = parseEpro2SchematicArchive(archive);
  assert.equal(parsed.archiveRecognized, true);
  assert.equal(parsed.schematicAvailable, true);
  assert.equal(parsed.components.length, 2);
  assert.equal(parsed.nets[0]?.name, 'VIN');
});

test('distinguishes a valid PCB-only .epro2 document from an unreadable schematic', () => {
  const parsed = parseEpro2SchematicRecordStream(
    record({ type: 'DOCHEAD', id: 'pcb-doc' }, { docType: 'PCB', uuid: 'pcb-1' }),
  );
  assert.equal(parsed.archiveRecognized, true);
  assert.equal(parsed.schematicAvailable, false);
  assert.equal(parsed.pageCount, 0);
  assert.equal(parsed.warnings.length, 0);
});
