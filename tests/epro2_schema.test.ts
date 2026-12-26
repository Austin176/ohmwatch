import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectOfflineSnapshotFromProject, parsePcbRecordStream } from '../src/collector/offlineEdaParser.ts';
import { collectSnapshotFromProject } from '../src/collector/eproImporter.ts';
import { importGerberPackage, readZipEntriesSafely } from '../src/gerber/gerberImporter.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  zipEntries,
  parseEpro2SchematicArchive,
  parseEpro2SchematicRecordStream,
} from '../src/collector/epro2Schema.ts';

function record(left: Record<string, unknown>, right: Record<string, unknown>): string {
  return JSON.stringify(left) + '||' + JSON.stringify(right);
}

function schematicRecordStream(capTitle?: string): string {
  return [
    record({ type: 'DOCHEAD', id: 'symbol-doc' }, { docType: 'SYMBOL', uuid: 'symbol-1' }),
    record({ type: 'PIN', id: 'pin-1' }, { x: 0, y: 0 }),
    record({ type: 'ATTR', id: 'pin-number' }, { parentId: 'pin-1', key: 'Pin Number', value: '1' }),
    record({ type: 'ATTR', id: 'pin-name' }, { parentId: 'pin-1', key: 'Pin Name', value: 'VIN' }),
    ...(capTitle ? [
      record({ type: 'PIN', id: 'pin-2' }, { x: 10, y: 0 }),
      record({ type: 'ATTR', id: 'pin-number-2' }, { parentId: 'pin-2', key: 'Pin Number', value: '2' }),
    ] : []),
    record({ type: 'DOCHEAD', id: 'device-doc' }, { docType: 'DEVICE', uuid: 'device-1' }),
    record({ type: 'META', id: 'device-meta' }, {
      title: capTitle,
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

function storedZip(...files: [string, Buffer][]): Buffer {
  const locals: Buffer[] = [], headers: Buffer[] = [];
  let offset = 0;
  for (const [filename, data] of files) {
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
    centralHeader.writeUInt32LE(offset, 42);
    headers.push(centralHeader, name);
    locals.push(local);
    offset += local.length;
  }
  const local = Buffer.concat(locals), central = Buffer.concat(headers);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

test('a single explicit capacitance in the device title fills an absent value only', () => {
  function read(title: string, value?: string) {
    const attr = record({ type: 'ATTR', id: 'v' }, { parentId: 'component-1', key: 'Value', value });
    return parseEpro2SchematicRecordStream(schematicRecordStream(title) + '\n' + attr).components[0].value;
  }
  assert.equal(read('0.1uf陶瓷电容直插'), '0.1uF');
  assert.equal(read('0.1uf陶瓷电容直插', '22nF'), '22nF');
  assert.equal(read('0.1uf陶瓷电容直插', 'DNP'), 'DNP');
  for (const title of ['陶瓷电容', '0.1uf~1uf电容', 'C104', '10uF/1uF电容'])
    assert.equal(read(title), undefined);
});

test('modern placements override a shared DEVICE without changing its other instances', () => {
  const source = schematicRecordStream('resistor').replace('"Manufacturer Part"', '"Value":"10K","Manufacturer Part"')
    .replace('"U1"', '"R6"').replace('"U2"', '"R7"');
  const attr = (key: string, value: string | number) => record({ type: 'ATTR', id: key }, { parentId: 'component-1', key, value });
  const read = (...attrs: string[]) => parseEpro2SchematicRecordStream([source, ...attrs].join('\n')).components;
  const [placed, inherited] = read(attr('Value', 120));
  assert.equal(placed.value, '120');
  assert.equal(placed.libraryValue, '10K');
  assert.equal(inherited.value, '10K');
  assert.equal(inherited.libraryValue, undefined);
  assert.equal(read(attr('Value', '={Value}'))[0].value, '10K');
  assert.equal(read(attr('Value', '={Resistance}'), attr('阻值', '4k7'))[0].value, '4k7');
  assert.equal(read(attr('Resistance', 0))[0].value, '0');
  assert.equal(read(attr('Value', 'DNP'), attr('Resistance', '1k'))[0].value, 'DNP');
  assert.equal(read(attr('Capacitance', '5pF'))[0].value, '10K');
});

test('missing nominal values can use dedicated passive attributes in both archive generations', () => {
  const stream = schematicRecordStream('MLCC').replace('"U1"', '"C1"')
    .replace('"Manufacturer Part"', '"Capacitance":"104","Manufacturer Part"');
  const [cap, ic] = parseEpro2SchematicRecordStream(stream).components;
  assert.equal(cap.value, '104');
  assert.equal(ic.value, undefined);
  const files = legacyFiles();
  files[0]!.text = JSON.stringify({ devices: { r: { attributes: { Resistance: '1k' } } } });
  files[2]!.text = files[2]!.text.replace('"Designator"', '"Device":"r","电阻值":"2k2","Designator"').replace('GND', 'OUT');
  const snapshot = readWrappedProject('legacy.epro', storedZip(...files.map(({ name, text }): [string, Buffer] => [name, Buffer.from(text)])));
  const resistor = snapshot.components[0]!;
  assert.equal(resistor.value, '2k2');
  assert.equal(resistor.libraryValue, '1k');
  const graph = buildUniversalGraph([resistor, { designator: 'R2', value: '1k',
    pins: [{ number: '1', name: '', net: 'OUT' }, { number: '2', name: '', net: 'GND' }] }]);
  assert.equal(graph.parts[0].si, 2200);
  assert.match(planSimulation(graph, { voltage: 3 }).jobs[0].assumption, /R10.*2k2.*1k/);
});

test('NO_CONNECT belongs to an instance pin and does not erase wiring evidence', () => {
  const parsed = parseEpro2SchematicRecordStream([
    schematicRecordStream(),
    record({ type: 'ATTR', id: 'nc' }, { parentId: 'component-1-pin-1', key: 'NO_CONNECT', value: 'yes' }),
    record({ type: 'ATTR', id: 'used' }, { parentId: 'component-2-pin-1', key: 'NO_CONNECT', value: 'no' }),
  ].join('\n'));
  assert.deepEqual(parsed.components.map(c => c.pins[0].noConnect), [true, undefined]);
  assert.equal(parsed.components[0].pins[0].net, 'VIN');
});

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
  const archive = storedZip(['project/schematic.epru', Buffer.from(schematicRecordStream(), 'utf8')]);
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

test('resolves pin numbers when ATTR precedes PIN, NetFlag Name attrs, and implicit unlabeled wire nets while preserving real dangling pins', () => {
  const stream = [
    record({ type: 'DOCHEAD', id: 'sym-cap' }, { docType: 'SYMBOL', uuid: 'sym-cap' }),
    record({ type: 'META', id: 'meta-cap' }, { docType: 2 }),
    record({ type: 'ATTR', id: 'a1' }, { parentId: 'e1', key: 'Pin Number', value: '1' }),
    record({ type: 'ATTR', id: 'a2' }, { parentId: 'e1', key: 'Pin Name', value: '1' }),
    record({ type: 'PIN', id: 'e1' }, { partId: '0.1u.1', x: -20, y: 0 }),
    record({ type: 'ATTR', id: 'a3' }, { parentId: 'e7', key: 'Pin Number', value: '2' }),
    record({ type: 'ATTR', id: 'a4' }, { parentId: 'e7', key: 'Pin Name', value: '2' }),
    record({ type: 'PIN', id: 'e7' }, { partId: '0.1u.1', x: 20, y: 0 }),
    record({ type: 'DOCHEAD', id: 'sym-gnd' }, { docType: 'SYMBOL', uuid: 'sym-gnd' }),
    record({ type: 'META', id: 'meta-gnd' }, { docType: 18 }),
    record({ type: 'PIN', id: 'g1' }, { partId: '1', x: 0, y: 0 }),
    record({ type: 'DOCHEAD', id: 'sch-1' }, { docType: 'SCH_PAGE', uuid: 'p-1' }),
    // C19 at (100, 100): pin 1 at (80, 100), pin 2 at (120, 100)
    record({ type: 'COMPONENT', id: 'c19' }, { partId: '0.1u.1', x: 100, y: 100, rotation: 0 }),
    record({ type: 'ATTR', id: 'c19-des' }, { parentId: 'c19', key: 'Designator', value: 'C19' }),
    record({ type: 'ATTR', id: 'c19-sym' }, { parentId: 'c19', key: 'Symbol', value: 'sym-cap' }),
    // R59 at (40, 100): pin 1 at (20, 100) [dangling stub], pin 2 at (60, 100) [connects to C19 pin 1 via unlabeled wire]
    record({ type: 'COMPONENT', id: 'r59' }, { partId: '0.1u.1', x: 40, y: 100, rotation: 0 }),
    record({ type: 'ATTR', id: 'r59-des' }, { parentId: 'r59', key: 'Designator', value: 'R59' }),
    record({ type: 'ATTR', id: 'r59-sym' }, { parentId: 'r59', key: 'Symbol', value: 'sym-cap' }),
    // GND netflag directly on C19 pin 2 (120, 100) using Name attribute (no Global Net Name)
    record({ type: 'COMPONENT', id: 'gnd-1' }, { partId: '1', x: 120, y: 100, rotation: 0 }),
    record({ type: 'ATTR', id: 'gnd-sym' }, { parentId: 'gnd-1', key: 'Symbol', value: 'sym-gnd' }),
    record({ type: 'ATTR', id: 'gnd-name' }, { parentId: 'gnd-1', key: 'Name', value: 'GND' }),
    // Unlabeled wire connecting R59.2 (60, 100) to C19.1 (80, 100)
    record({ type: 'WIRE', id: 'w-conn' }, { zIndex: 1 }),
    record({ type: 'LINE', id: 'l-conn' }, { lineGroup: 'w-conn', startX: 60, startY: 100, endX: 80, endY: 100 }),
    // Dangling unlabeled wire stub on R59.1 (20, 100) -> (10, 100)
    record({ type: 'WIRE', id: 'w-open' }, { zIndex: 2 }),
    record({ type: 'LINE', id: 'l-open' }, { lineGroup: 'w-open', startX: 20, startY: 100, endX: 10, endY: 100 }),
  ].join('\n');

  const parsed = parseEpro2SchematicRecordStream(stream);
  const c19 = parsed.components.find((c) => c.designator === 'C19');
  const r59 = parsed.components.find((c) => c.designator === 'R59');
  assert.ok(c19 && r59);
  assert.deepEqual(c19.pins.map((p) => p.number), ['1', '2']);
  assert.equal(c19.pins[1]?.net, 'GND');
  assert.ok(c19.pins[0]?.net.startsWith('$N_P1_'));
  assert.equal(r59.pins[1]?.net, c19.pins[0]?.net);
  // Dangling unlabeled wire touching only R59.1 must remain unconnected ('')
  assert.equal(r59.pins[0]?.net, '');
});

test('handles Y-down rotation sign, flags conflicting wire labels as uncertain instead of open, and parses .epro V1 records', async () => {
  const { parseEpro1Archive } = await import('../src/collector/epro1Parser.ts');
  const { tessellateEasyEdaPath } = await import('../src/collector/offlineEdaParser.ts');

  // Y-down 90-deg component (no yAxisDirection:"up") with pin (-20, 0) rotated -> (0, +20), plus conflicting net labels on wire
  const yDownStream = [
    record({ type: 'DOCHEAD', id: 'sym-q' }, { docType: 'SYMBOL', uuid: 'sym-q' }),
    record({ type: 'ATTR', id: 'qa1' }, { parentId: 'p1', key: 'Pin Number', value: '1' }),
    record({ type: 'PIN', id: 'p1' }, { x: -20, y: 0 }),
    record({ type: 'ATTR', id: 'qa2' }, { parentId: 'p2', key: 'Pin Number', value: '2' }),
    record({ type: 'PIN', id: 'p2' }, { x: 20, y: 0 }),
    record({ type: 'DOCHEAD', id: 'sch-yd' }, { docType: 'SCH_PAGE', uuid: 'p-yd' }),
    record({ type: 'COMPONENT', id: 'c-yd' }, { partId: 'RES.1', x: 100, y: 100, rotation: 90 }),
    record({ type: 'ATTR', id: 'c-yd-d' }, { parentId: 'c-yd', key: 'Designator', value: 'R1' }),
    record({ type: 'ATTR', id: 'c-yd-s' }, { parentId: 'c-yd', key: 'Symbol', value: 'sym-q' }),
    record({ type: 'WIRE', id: 'w-a' }, { zIndex: 1 }),
    record({ type: 'LINE', id: 'l-a' }, { lineGroup: 'w-a', startX: 100, startY: 120, endX: 140, endY: 120 }),
    record({ type: 'ATTR', id: 'w-a-n' }, { parentId: 'w-a', key: 'NET', value: 'NET_A' }),
    record({ type: 'WIRE', id: 'w-b' }, { zIndex: 2 }),
    record({ type: 'LINE', id: 'l-b' }, { lineGroup: 'w-b', startX: 100, startY: 80, endX: 140, endY: 80 }),
    record({ type: 'ATTR', id: 'w-b-n1' }, { parentId: 'w-b', key: 'NET', value: 'NET_B1' }),
    record({ type: 'ATTR', id: 'w-b-n2' }, { parentId: 'w-b', key: 'NET', value: 'NET_B2' }),
  ].join('\n');

  const yDownParsed = parseEpro2SchematicRecordStream(yDownStream);
  const r1 = yDownParsed.components.find((c) => c.designator === 'R1');
  assert.ok(r1);
  assert.equal(r1.pins[0]?.net, 'NET_A');
  assert.ok(yDownParsed.uncertainDesignators?.includes('R1'));

  const v1 = parseEpro1Archive(
    legacyFiles(),
    tessellateEasyEdaPath,
  );
  assert.equal(v1.projectName, 'V1Board');
  assert.equal(v1.components.length, 1);
  assert.deepEqual(v1.components[0]?.pins.map((p) => p.net), ['VCC_5V', 'GND']);
});

test('device footprint references resolve library geometry independently of the supplier label', () => {
  const uuid = '0123456789abcdef';
  const header = [
    record({ type: 'DOCHEAD' }, { docType: 'FOOTPRINT', uuid }),
    record({ type: 'ATTR', id: 'fp-label' }, { key: 'Footprint', value: 'IND-SMD_L2.0-W1.6' }),
  ];
  const stream = schematicRecordStream().replace('"Manufacturer Part":', '"Supplier Footprint":"0806","Footprint":"' + uuid + '","Manufacturer Part":');
  const result = parseEpro2SchematicRecordStream([...header, stream].join('\n'));
  const u = result.components.find(c => c.designator === 'U1')!;
  assert.equal(u.footprint, '0806');
  assert.equal(u.libraryFootprint, 'IND-SMD_L2.0-W1.6');
  assert.equal(parseEpro2SchematicRecordStream(stream).components[0].libraryFootprint, undefined);
});

test('net marker defaults require matching device symbol and no explicit override',()=>{
 function net(symbol:string,override?:string|null,deviceKey='Global Net Name',name?:string|null){
 const stream=[
 record({type:'DOCHEAD',id:'s'},{docType:'SYMBOL',uuid:'s'}),
 record({type:'PIN',id:'p'},{x:0,y:0}),
 record({type:'ATTR',id:'pn'},{parentId:'p',key:'Pin Number',value:'1'}),
 record({type:'DOCHEAD',id:'g'},{docType:'SYMBOL',uuid:'g'}),
 record({type:'META',id:'mg'},{docType:18}),
 record({type:'PIN',id:'gp'},{x:0,y:0}),
 record({type:'DOCHEAD',id:'dev'},{docType:'DEVICE',uuid:'dev'}),
 record({type:'META',id:'md'},{attributes:{Symbol:symbol,[deviceKey]:'GND'}}),
 record({type:'DOCHEAD',id:'page'},{docType:'SCH_PAGE',uuid:'page'}),
 record({type:'COMPONENT',id:'a'},{x:100,y:100,rotation:0}),
 record({type:'ATTR',id:'a1'},{parentId:'a',key:'Designator',value:'A'}),
 record({type:'ATTR',id:'a2'},{parentId:'a',key:'Symbol',value:'s'}),
 record({type:'COMPONENT',id:'b'},{x:100,y:100,rotation:0}),
 record({type:'ATTR',id:'b1'},{parentId:'b',key:'Symbol',value:'g'}),
 record({type:'ATTR',id:'b2'},{parentId:'b',key:'Device',value:'dev'}),
 ...(name===undefined?[]:[record({type:'ATTR',id:'b4'},{parentId:'b',key:'Name',value:name})]),
 ...(override===undefined?[]:[record({type:'ATTR',id:'b3'},{parentId:'b',key:'Global Net Name',value:override})])
 ].join('\n');
 return parseEpro2SchematicRecordStream(stream).components[0].pins[0].net;
 }
 assert.equal(net('g'),'GND');
 assert.equal(net('g',null),'GND');
 assert.equal(net('g',null,'Name',null),'GND');
 assert.equal(net('g',undefined,'Name',null),'GND');
 assert.equal(net('g',null,'Name','VREF'),'VREF');
 assert.notEqual(net('g',null,'Name',''),'GND');
 assert.notEqual(net('g',null,'Name'),'GND');
 assert.notEqual(net('g','','Name',null),'GND');
 assert.notEqual(net('different',null,'Name',null),'GND');
 assert.notEqual(net('different',null),'GND');
 assert.equal(net('g','VREF'),'VREF');
 assert.notEqual(net('g',''),'GND');
 assert.notEqual(net('different'),'GND');
});

test('subtracts the symbol canvas origin before rotation and reflects the rotated offset', () => {
  const stream = [
    record({ type: 'DOCHEAD' }, { docType: 'SYMBOL', uuid: 'offset' }),
    record({ type: 'PIN', id: 'p' }, { x: -15, y: 35 }),
    record({ type: 'CANVAS' }, { originX: -25, originY: 55 }),
    record({ type: 'DOCHEAD' }, { docType: 'SYMBOL', uuid: 'flag' }),
    record({ type: 'META' }, { docType: 18 }),
    record({ type: 'DOCHEAD' }, { docType: 'SCH_PAGE', uuid: 'page' }),
    record({ type: 'COMPONENT', id: 'a' }, { x: 100, y: 100, rotation: 270, isMirror: true }),
    record({ type: 'ATTR' }, { parentId: 'a', key: 'Designator', value: 'P1' }),
    record({ type: 'ATTR' }, { parentId: 'a', key: 'Symbol', value: 'offset' }),
    ...[[80, 110, 'MATCH'], [120, 90, 'WRONG_ORDER'], [135, 85, 'NO_ORIGIN']].flatMap(([x,y,value], i) => [
      record({ type: 'COMPONENT', id: String(i) }, { x, y }),
      record({ type: 'ATTR' }, { parentId: String(i), key: 'Symbol', value: 'flag' }),
      record({ type: 'ATTR' }, { parentId: String(i), key: 'Global Net Name', value }),
    ]),
  ].join('\n');
  assert.equal(parseEpro2SchematicRecordStream(stream).components[0].pins[0].net, 'MATCH');
});

function legacyFiles() {
  return [
    { name: 'project.json', text: JSON.stringify({ schematics: { s1: { name: 'V1Board' } } }) },
    {
      name: 'SYMBOL/sym1.esym',
      text: [
        '["DOCTYPE","SYMBOL","1.1"]',
        '["HEAD",{"symbolType":2}]',
        '["PIN","e1",1,null,-20,0,10,0,null,0,0,1]',
        '["ATTR","e2","e1","NUMBER","1",false,true,0,0,0,"st1",0]',
        '["PIN","e3",1,null,20,0,10,180,null,0,0,1]',
        '["ATTR","e4","e3","NUMBER","2",false,true,0,0,0,"st1",0]',
      ].join('\n'),
    },
    {
      name: 'SHEET/s1/1.esch',
      text: [
        '["DOCTYPE","SCH","1.1"]',
        '["COMPONENT","c1","RES.1",100,100,0,0,{"Designator":"R10","Symbol":"sym1","Manufacturer Part":"10k"},0]',
        '["WIRE","w1",[[80,100,40,100]],"st1",0]',
        '["ATTR","a1","w1","NET","VCC_5V",false,true,60,100,0,"st1",0]',
        '["WIRE","w2",[[120,100,160,100]],"st1",0]',
        '["ATTR","a2","w2","NET","GND",false,true,140,100,0,"st1",0]',
      ].join('\n'),
    },
  ];
}

function readWrappedProject(name: string, inner: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-nested-'));
  try {
    const path = join(dir, 'wrapped.zip');
    writeFileSync(path, storedZip([name, inner]));
    return collectOfflineSnapshotFromProject(path);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('nested legacy project retains library pins and named nets', () => {
  const archive = storedZip(...legacyFiles().map(({ name, text }): [string, Buffer] => [name, Buffer.from(text)]));
  const snapshot = readWrappedProject('legacy.EPRO', archive);
  assert.equal(snapshot.components[0]?.designator, 'R10');
  assert.deepEqual(snapshot.components[0]?.pins.map(p => p.net), ['VCC_5V', 'GND']);
});

test('separate streams isolate anonymous nets and retain global labels in both archive readers', () => {
  const named = schematicRecordStream() + '\n' +
    record({ type: 'ATTR', id: 'wire-1-net-global' }, { parentId: 'wire-1', key: 'Global Net Name', value: 'VIN' });
  const anonymous = named.split('\n').filter(line => !line.includes('wire-1-net')).join('\n');
  const stream = (offset: number, text: string) => Buffer.from(text.replace('U1', 'U' + (offset + 1)).replace('U2', 'U' + (offset + 2)));
  const archive = storedZip(['a.epru', stream(0, anonymous)], ['b.epru', stream(2, anonymous)],
    ['c.epru', stream(4, named)], ['d.epru', stream(6, named)]);
  for (const result of [parseEpro2SchematicArchive(archive), readWrappedProject('new.epro2', archive)]) {
    const nets = result.nets.filter(n => n.name.startsWith('$N_P'));
    assert.equal(nets.length, 2);
    assert.deepEqual(nets.map(n => n.pins.length), [2, 2]);
    assert.equal(result.nets.find(n => n.name === 'VIN')?.pins.length, 4);
    const pins = result.components.slice(0, 4).map(c => c.pins[0]!.net);
    assert.match(pins[0]!, /^\$N_P1_/);
    assert.match(pins[2]!, /^\$N_P2_/);
    assert.deepEqual(pins, [nets[0]!.name, nets[0]!.name, nets[1]!.name, nets[1]!.name]);
  }
});

test('legacy instance DNP overrides device value and excludes the divider from simulation', () => {
  const files = legacyFiles();
  files[0]!.text = JSON.stringify({ devices: { r: { attributes: { Value: '10k' } } } });
  files[2]!.text = files[2]!.text.replace('"Designator"', '"Device":"r","Value":"DNP","Designator"').replace('GND', 'OUT');
  const snapshot = readWrappedProject('legacy.epro', storedZip(...files.map(({ name, text }): [string, Buffer] => [name, Buffer.from(text)])));
  const resistor = snapshot.components[0]!;
  assert.equal(resistor.value, 'DNP');
  const lower = { designator: 'R2', value: '1k', pins: [{ number: '1', name: '', net: 'OUT' }, { number: '2', name: '', net: 'GND' }] };
  const graph = buildUniversalGraph([resistor, lower]);
  assert.equal(graph.parts.find(p => p.id === 'R10')?.fitted, false);
  assert.equal(planSimulation(graph, { voltage: 3 }).jobs.length, 0);
  assert.ok(planSimulation(buildUniversalGraph([{ ...resistor, value: '10k' }, lower]), { voltage: 3 }).jobs.length > 0);
});

test('three nested packages isolate sibling names, profiles and identical net labels', () => {
  const board = (name: string) => storedZip(
    ['project2.json', Buffer.from(JSON.stringify({ name, profile: { boards: { [name]: {} } } }))],
    ['same.epru', Buffer.from(schematicRecordStream())]);
  const siblings = storedZip(['a.epro2', board('A')], ['b.epro2', board('B')]);
  const level = storedZip(['project2.json', Buffer.from('{"name":"wrapper"}')], ['inside.zip', siblings]);
  const result = readWrappedProject('top.epro2', level);
  assert.deepEqual(result.boards?.map(b => [b.projectName, b.components.length]), [['A', 2], ['B', 2]]);
  assert.equal(new Set(result.boards?.map(b => b.boardId)).size, 2);
  assert.deepEqual(parseEpro2SchematicArchive(level).nets.filter(n => n.name === 'VIN').map(n => n.pins.length), [2, 2]);
  assert.throws(() => readWrappedProject('top.epro2', storedZip(['extra.zip', level])), /DEPTH_LIMIT/);
});

test('reject absolute paths, parent segments, normalized collisions and cumulative entry overflow', () => {
  const empty = Buffer.alloc(0);
  for (const name of ['/a', 'C:\\a', '\\\\host\\share', 'a/../b'])
    assert.throws(() => parseEpro2SchematicArchive(storedZip([name, empty])), /UNSAFE_PATH/);
  assert.throws(() => parseEpro2SchematicArchive(storedZip(['a/./b', empty], ['A\\b', empty])), /DUPLICATE_PATH/);
  const mismatch = storedZip(['a.epru', empty]);
  mismatch[30] = 47;
  assert.throws(() => parseEpro2SchematicArchive(mismatch), /NAME_MISMATCH/);
  const many = storedZip(...Array.from({length: 5000}, (_, i): [string, Buffer] => [String(i), empty]));
  assert.throws(() => parseEpro2SchematicArchive(storedZip(['a.zip', many], ['b.zip', many])), /ENTRY_LIMIT/);
});

test('nested bytes count against the shared budget before reading the next document', () => {
  const inner = storedZip(['x.epru', Buffer.alloc(0)]);
  inner.writeUInt32LE(64 * 1024 * 1024, inner.readUInt32LE(inner.length - 6) + 24);
  const payload = Buffer.alloc(32 * 1024 * 1024);
  const outer = storedZip(['a.epru', payload], ['b.epru', payload], ['nested.zip', inner]);
  assert.throws(() => parseEpro2SchematicArchive(outer), /EXPANDED_LIMIT/);
});

test('unmatched multi-unit symbol never inherits other units pins', () => {
  const stream = schematicRecordStream().split('\n');
  stream.splice(1, 1, ...['A', 'B'].map(id => record({type:'PIN', id}, {partId:id, x:0, y:0})));
  const result = parseEpro2SchematicRecordStream(stream.join('\n'));
  assert.deepEqual(result.uncertainDesignators, ['U1', 'U2']);
  assert.ok(result.components.every(c => !c.pins.length));
});

test('irregular pads with a shared physical number reject conflicting net records', () => {
  const stream = [
    record({type:'DOCHEAD'}, {docType:'FOOTPRINT', uuid:'fp'}),
    ...['a','b'].map(id => record({type:'PAD', id}, {num:'EP', shape:'POLYGON'})),
    record({type:'DOCHEAD'}, {docType:'PCB'}),
    record({type:'COMPONENT', id:'u'}, {designator:'U1', footprint:'fp'}),
    ...['a','b'].map(id => record({type:'PAD_NET', id:JSON.stringify(['PAD_NET','u','EP',id])}, {net:id})),
  ].join('\n');
  assert.deepEqual(parsePcbRecordStream(stream).pads.map(p => p.net), ['', '']);
  assert.deepEqual(parsePcbRecordStream(stream.replace('"net":"b"', '"net":"a"')).pads.map(p => p.net), ['a','a']);
});

test('B08 explicit manifest stays selected, nested projects stop traversal and depth loss is visible', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-scope-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const sub = join(dir, 'child'), chosen = join(dir, 'b.eprj3');
  mkdirSync(sub);
  writeFileSync(join(dir, 'a.eprj3'), '{"name":"A"}');
  writeFileSync(chosen, '{"name":"B"}');
  writeFileSync(join(sub, 'c.eprj3'), '{"name":"C"}');
  writeFileSync(join(sub, 'child.esch2'), schematicRecordStream());
  assert.throws(() => collectOfflineSnapshotFromProject(dir), /Ambiguous/);
  assert.equal(collectOfflineSnapshotFromProject(chosen).projectName, 'B');
  assert.equal(collectOfflineSnapshotFromProject(chosen).components.length, 0);
  mkdirSync(join(dir, '1/2/3/4/5/6/7/8/9'), {recursive: true});
  assert.ok(collectOfflineSnapshotFromProject(chosen).offlineCoverageWarnings?.some(w => w.includes('DEPTH_UNKNOWN')));
  writeFileSync(chosen, 'null');
  assert.equal(collectOfflineSnapshotFromProject(chosen).malformedRecordCount, 1);
});

test('B09 repeated labels are page-local and cannot alias an anonymous ID', () => {
  const named = schematicRecordStream().replace('"key":"NET","value":"VIN"', '"key":"NET","value":"DATA"');
  const anonymous = named.split('\n').filter(line => !line.includes('wire-1-net')).join('\n');
  const id = parseEpro2SchematicRecordStream(anonymous).nets[0]!.name;
  const bytes = storedZip(['first.epru', Buffer.from(anonymous)], ['second.epru', Buffer.from(named.replace('DATA', id))],
    ['third.epru', Buffer.from(named)], ['fourth.epru', Buffer.from(named)]);
  for (const result of [parseEpro2SchematicArchive(bytes), readWrappedProject('test.epro2', bytes)]) {
    assert.equal(result.nets.length, 4);
    assert.equal(new Set(result.components.flatMap(c => c.pins.map(p => p.net))).size, 4);
    assert.ok(result.nets.every(n => n.pins.length === 2));
  }
  const hierarchy = named + '\n' + ['1','2'].map(id => record({type:'ATTR'}, {
    parentId:'component-' + id, key:'Reuse Block', value:'block-' + id,
  })).join('\n');
  const result = readWrappedProject('hier.epro2', storedZip(['sheet.epru', Buffer.from(hierarchy)]));
  assert.equal(result.schDocumentState, 'unknown');
  assert.equal(result.nets.length, 2);
  assert.equal(result.coverage?.pagesScanned, 0);
});

test('B10 reused PIN id keeps each unit number, ignoring ambiguous attributes and numeric display names', () => {
  const lines = [record({type:'DOCHEAD'}, {docType:'SYMBOL', uuid:'sym'})];
  for (const partId of ['A','B','C']) {
    lines.push(record({type:'PIN', id:'p'}, {partId, x:0, y:0, pinName:'3'}));
    if (partId !== 'C') lines.push(record({type:'ATTR'}, {parentId:'p', partId, key:'Pin Number', value:partId === 'A' ? '1' : '2'}));
  }
  lines.push(record({type:'ATTR'}, {parentId:'p', key:'Pin Number', value:'9'}),
    record({type:'DOCHEAD'}, {docType:'SCH_PAGE'}));
  for (const partId of ['A','B','C']) lines.push(
    record({type:'COMPONENT', id:partId}, {partId, x:0, y:0}),
    record({type:'ATTR'}, {parentId:partId, key:'Symbol', value:'sym'}),
    record({type:'ATTR'}, {parentId:partId, key:'Designator', value:'U1' + partId}));
  const result = parseEpro2SchematicRecordStream(lines.join('\n'));
  assert.deepEqual(result.components.map(c => c.pins[0]!.number), ['1','2','']);
  assert.equal(result.components[2]!.pins[0]!.name, '3');
  assert.ok(result.uncertainDesignators?.includes('U1C'));
  assert.equal(result.nets[0]!.pins[2]!.pinNumber, '');
  const duplicate = parseEpro2SchematicRecordStream(lines.join('\n').replaceAll(/U1[ABC]/g, 'U1').replace('"value":"2"', '"value":"1"'));
  assert.ok(duplicate.uncertainPinKeys?.includes('U1.1'));
});

test('B11 nulls, syntax errors and broken legacy metadata count by source without granting coverage', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-record-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'bad.epcb2');
  const text = [record({type:'DOCHEAD'}, {docType:'PCB'}), 'null||{}', '{"type":"PAD"}||null', 'bad', '{"type":"DOCHEAD"}||null'].join('\n');
  writeFileSync(path, text);
  const result = collectOfflineSnapshotFromProject(path);
  assert.equal(parsePcbRecordStream(text).malformedRecordCount, 4);
  assert.equal(result.malformedRecordCount, 4);
  assert.ok(result.offlineCoverageWarnings?.some(w => w.endsWith('bad.epcb2:5')));
  assert.equal(result.coverage?.boardsScanned, 0);
  assert.equal(result.pcbDrcState, 'unknown');
  const deleted = '{"type":"LINE","ticket":2,"id":"old"}|||';
  assert.equal(parsePcbRecordStream(deleted).malformedRecordCount, 0);
  const old = readWrappedProject('bad.epro', storedZip(['project.json', Buffer.from('{')],
    ['page.esch', Buffer.from('["DOCTYPE","SCH"]\nnull\n[bad')]));
  assert.equal(old.malformedRecordCount, 3);
  assert.equal(old.schDocumentState, 'unknown');
  assert.equal(old.coverage?.pagesScanned, 0);
});

test('B11 mixed generations keep the only usable schematic and only usable PCB in either direction', () => {
  const pcb = record({type:'DOCHEAD'}, {docType:'PCB'}) + '\n' + record({type:'VIA'}, {x:10, y:20});
  const modern = readWrappedProject('mixed.epro2', storedZip(['board.epcb2', Buffer.from(pcb)],
    ...legacyFiles().map(({name,text}): [string,Buffer] => [name,Buffer.from(text)])));
  assert.equal(modern.components[0]?.designator, 'R10');
  assert.equal(modern.pcbVias?.length, 1);
  const legacy = readWrappedProject('mixed.epro2', storedZip(['sheet.esch2', Buffer.from(schematicRecordStream())],
    ['old.epcb', Buffer.from('["LINE","t",0,"N",1,0,0,20,0,5]')]));
  assert.equal(legacy.components.length, 2);
  assert.equal(legacy.pcbTraceSegments?.length, 1);
});

test('B12 native ZIP rejects unsafe, over-budget and competing projects before native collection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-native-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'input.zip'), data = Buffer.from('{}');
  const check = async (buf: Buffer, message: RegExp) => {
    writeFileSync(path, buf);
    await assert.rejects(collectSnapshotFromProject(path, {allowedRoots:[dir],
      eprj3Collector: async () => { throw new Error('unexpected collection'); }}), message);
  };
  const zip = storedZip(['a.eprj3', data], ['b.epro2', data]);
  await check(zip, /Ambiguous/);
  await check(storedZip(['../a.eprj3', data]), /UNSAFE_PATH/);
  const cd = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt32LE(0xa0000000, cd + 38);
  await check(zip, /SYMLINK/);
  zip.writeUInt32LE(0, cd + 38);
  zip.writeUInt32LE(65 * 1024 ** 2, cd + 24);
  await check(zip, /EXPANDED_LIMIT/);
  const many = storedZip(['a',data], ['b',data], ['c',data]);
  for (let i = 0; i < 3; i++) many.writeUInt32LE(50 * 1024 ** 2, many.readUInt32LE(many.length - 6) + 47*i + 24);
  await check(many, /EXPANDED_LIMIT/);
});

test('B13 require trusted ZIP names, including CRC-bound Unicode paths in both readers', () => {
  const flagged = storedZip(['??.gbr', Buffer.from('x')]);
  flagged.writeUInt16LE(0x800, 6);
  flagged.writeUInt16LE(0x800, flagged.readUInt32LE(flagged.length - 6) + 8);
  assert.equal(zipEntries(flagged)[0]?.name, '??.gbr');
  assert.equal(readZipEntriesSafely(flagged).entries[0]?.relativePath, '??.gbr');
  const zip = storedZip(['a.gbr', Buffer.from('x')]);
  const cd = zip.readUInt32LE(zip.length - 6);
  zip[30] = zip[cd + 46] = 0xff;
  assert.throws(() => zipEntries(zip), /ENCODING_UNKNOWN/);
  assert.equal(readZipEntriesSafely(zip).securityIssues[0]?.code, 'CORRUPT_ARCHIVE');
  const unicode = Buffer.from('??.gbr'), extra = Buffer.alloc(9);
  extra.writeUInt16LE(0x7075); extra.writeUInt16LE(5 + unicode.length, 2);
  extra[4] = 1; extra.writeUInt32LE(crc32(zip.subarray(30,35)), 5);
  const length = extra.length + unicode.length;
  zip.writeUInt16LE(length, cd + 30);
  zip.writeUInt32LE(51 + length, zip.length - 10);
  const valid = Buffer.concat([zip.subarray(0,-22), extra, unicode, zip.subarray(-22)]);
  assert.equal(zipEntries(valid)[0]?.name, '??.gbr');
  assert.equal(readZipEntriesSafely(valid).entries[0]?.relativePath, '??.gbr');
  valid[cd + 56] ^= 1;
  assert.throws(() => zipEntries(valid), /ENCODING_UNKNOWN/);
});

test('B13 job metadata never follows an unrelated basename, but unique relative case folding works', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-job-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'job.zip');
  const role = (ref: string) => {
    const job = JSON.stringify({FilesAttributes:[{Path:ref,FileFunction:'Copper,L1,Top'}]});
    writeFileSync(path, storedZip(['one/job.gbrjob',Buffer.from(job)], ['one/sub/layer.gbr',Buffer.from('M02*')]));
    return importGerberPackage(path).files.find(f => f.relativePath.endsWith('.gbr'))?.roleSource;
  };
  assert.notEqual(role('layer.gbr'), 'gbrjob');
  assert.notEqual(role('other/layer.gbr'), 'gbrjob');
  assert.equal(role('sub/LAYER.gbr'), 'gbrjob');
});
