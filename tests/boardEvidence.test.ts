// SPDX-License-Identifier: AGPL-3.0-only
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { connectionGroups } from '../ui/src/lib/connectionGroups.ts';
import { manualPrompt, partPages, reviewManual } from '../ui/src/lib/manualEvidence.ts';

const part = (designator: string, ...nodes: string[]) => ({
  designator,
  pins: nodes.map((net, i) => ({ number: String(i+1), name: 'IO', net })),
});

test('unknown devices form RC and I²C groups without bridging rails or IC ports', () => {
  const graph = buildUniversalGraph([
    part('U7','IN','SDA','SCL','VDD','GND'), part('U8','SDA','SCL','GND','VDD'),
    part('R1','IN','OUT1'), part('C1','OUT1','GND'), part('C2','VDD','GND'),
    part('R2','SDA','VDD'), part('R3','SCL','VDD'), part('U9','VDD','GND'),
    { ...part('R4','IN','SCL'), fitted: false },
  ]);
  const {groups, unknown} = connectionGroups(graph);
  assert.deepEqual(groups.map(g=>g.type).sort(), ['I²C','RC','Supply C']);
  assert.deepEqual(unknown.sort(), ['R4','U9']);
  const rc = groups.find(g=>g.type==='RC')!;
  assert.deepEqual(rc.refs.sort(), ['C1','R1','U7']);
  assert.deepEqual(rc.nets.find(n=>n.name==='OUT1')!.terminals.sort(), ['C1.1','R1.2']);
  assert.ok(connectionGroups(graph, [], ['R1.2']).unknown.includes('R1'));
  assert.ok(connectionGroups(graph, ['U8']).unknown.includes('U8'));
});

test('same labels on separate boards and ambiguous parallel buses do not merge', () => {
  const graph = buildUniversalGraph(['A','B'].flatMap(boardId =>
    ['U1','U2'].map(ref => ({...part(ref,'SDA','SCL','SDA2','SCL2'), boardId}))));
  const { groups } = connectionGroups(graph);
  assert.equal(groups.length, 8);
  for (const group of groups) {
    assert.equal(group.nets.length,1);
    assert.equal(new Set(group.refs.map(id=>JSON.parse(id)[0])).size,1);
  }
});

const line = '• Input Voltage: 3.3 V (Maximum)';
const temp = 'Industrial Temperature: –40°C to +125°C';
const doc = {sha256:'a'.repeat(64), pages:['ABC123\n'+line+'\n'+temp, 'ABC123R\nAbsolute Voltage: 5 V (Maximum)']};
const req = {part:'ABC123R', request:'batch', page:1, sha256:doc.sha256};
const rows = [{quote:line}, {quote:temp}];
const check = (change: object) => reviewManual(doc, req, JSON.stringify({...req, rows, ...change}));

test('local extraction derives limits from full lines and binds exact SKU and selected page', () => {
  assert.deepEqual(partPages(doc,req.part),[2]);
  const prompt = manualPrompt(doc,req,true);
  assert.ok(prompt.includes(line) && !prompt.includes('Absolute Voltage'));
  const result = check({});
  assert.deepEqual(result.map(x=>x.values),[[3.3],[-40,125]]);
  assert.equal(result[0].qualifier,'Maximum');
  assert.ok(result.every(x=>x.status==='UNKNOWN'));
});

test('reject stale, mismatched, changed, incomplete and over-specified manual evidence', () => {
  for (const change of [{request:'old'}, {part:'ABC123S'}, {sha256:'b'.repeat(64)}, {page:2},
    {rows:[]}, {rows:[{quote:'Absolute Voltage: 5 V (Maximum)'}]}, {rows:[{quote:line.slice(2)}]},
    {rows:[{quote:line.replace('3.3','3.4')}]}, {rows:[{quote:line,value:4}]}, {rows:[...rows,...rows]},
    {action:'run'}, {rows:[{}]}]) assert.throws(()=>check(change));
  const wrong = {...doc, pages:[doc.pages[0], 'ABC123RX']};
  assert.throws(()=>reviewManual(wrong,req,JSON.stringify({...req,rows})));
  for (const quote of ['Input: 5 V to 3 V','Limit: 1 V to 2 A','Current: 1 mA','Operating: 5 V (Maximum) at 25°C']) {
    const invalid = {...doc, pages:['ABC123R\n'+quote]};
    assert.throws(()=>reviewManual(invalid,req,JSON.stringify({...req,rows:[{quote}]})));
  }
});

test('pairs require shared endpoints, correct role names and separate signal nodes', () => {
  const graph = buildUniversalGraph([
    part('U1','TX','RX','D+','D-','VDD'), part('U2','TX','RX','VDD'),
    part('J1','D+','D-','VDD'), part('J2','SDA','GND'), part('U3','SDA','SCL','GND'),
    part('J3','SCL','GND'),
  ]);
  const {groups} = connectionGroups(graph);
  assert.deepEqual(groups.map(g=>g.type).sort(), ['Signal','Signal','UART','USB D±']);
});

test('power-only branches do not merge ICs, unconnected pins or duplicate rail nodes', () => {
  const graph = buildUniversalGraph([
    part('R1','VBUS','GND'), part('C1','VBUS','GND'), part('R2','VBUS','VBUS'),
    part('R3','',''), part('U1','VBUS','GND',''),
  ]);
  const {groups,unknown} = connectionGroups(graph);
  assert.deepEqual(groups.map(g=>g.type).sort(), ['Supply C','Supply R']);
  assert.deepEqual(unknown.sort(), ['R2','R3','U1']);
  assert.ok(groups.every(g=>g.refs.length===1 && g.nets.every(n=>n.boundary)));
});

test('Chinese parameter lines retain units and qualifiers', () => {
  const lines = ['输入电压：3.3 V (最大值)', '工作温度：-40°C 至 85°C'];
  const manual = {...doc,pages:['ABC123R\n'+lines.join('\n')]};
  const result = reviewManual(manual, req, JSON.stringify({...req,rows:lines.map(quote=>({quote}))}));
  assert.deepEqual(result.map(r=>r.values),[[3.3],[-40,85]]);
});

// Independent reference paths from the Rev2 schematics. Validate each expected
// terminal against both original schematic pins and PCB pads before grouping.

const circuits = [
  {
    file: 'showcase/usb-diff-sync-lab/rev2/USB_Lab_Rev2.eprj3',
    expected: [
      { type: 'USB D±', pins: {
        USB_DP: 'J1.A6 J1.B6 R3.1', D_OUT_P: 'R3.2 J2.2',
        USB_DM: 'J1.A7 J1.B7 R4.1', D_OUT_M: 'R4.2 J2.3',
      } },
      { type: 'Filtered divider', pins: {
        VBUS: 'R5.1', SENSE: 'R5.2 R6.1 C3.1 J3.2', GND: 'R6.2 C3.2',
      } },
    ],
  },
  {
    file: 'showcase/stm32f103-minidev/rev2/STM32F103_MiniDev_Rev2.eprj3',
    expected: [
      { type: 'Crystal oscillator', pins: {
        HSE_IN: 'U1.5 Y1.1 C5.2', HSE_OUT: 'U1.6 Y1.2 C6.2', GND: 'C5.1 C6.1',
      } },
      { type: 'RC reset', pins: {
        '+3V3': 'R4.2', NRST: 'U1.7 R4.1 C13.2 SW1.1 SW1.2', GND: 'C13.1 SW1.3 SW1.4',
      } },
    ],
  },
];

for (const { file, expected } of circuits) test('schematic and PCB reference circuits: ' + file, () => {
  const snapshot = collectOfflineSnapshotFromProject(file);
  const b = snapshot.boards?.[0] ?? snapshot;
  const paths = expected.map(({ type, pins }) => {
    const refs = new Set<string>();
    for (const [net, pinList] of Object.entries(pins)) {
      for (const terminal of pinList.split(' ')) {
        const [ref, number] = terminal.split('.');
        refs.add(ref);
        assert.ok(b.components.some(c => c.designator === ref && c.pins?.some(p =>
          p.number === number && p.net === net)), 'schematic ' + terminal + ' ' + net);
        assert.ok(b.pcbPads?.some(p => p.designator === ref && p.pinNumber === number &&
          p.net === net), 'PCB ' + terminal + ' ' + net);
      }
    }
    return { type, pins, refs: [...refs].sort() };
  });
  const graph = buildUniversalGraph(b.components, b.pcbPads);
  const { groups } = connectionGroups(graph, b.uncertainDesignators, b.uncertainPinKeys);
  for (const { type, pins, refs } of paths) {
    const matches = groups.filter(g => g.type === type && g.refs.slice().sort().join() === refs.join());
    assert.equal(matches.length, 1, type + ' ' + refs.join());
    assert.deepEqual(matches[0].nets.map(n => n.name).sort(), Object.keys(pins).sort());
    for (const [net, pinList] of Object.entries(pins)) {
      assert.deepEqual(matches[0].nets.find(n => n.name === net)!.terminals.slice().sort(), pinList.split(' ').sort());
    }
  }
  // Connectors J1 and J3 really do share CC1, but not the data and
  // voltage-sense paths. Compare signal nets rather than connector names.
  const independent = paths.map(path => Object.keys(path.pins).filter(n => !['GND','VBUS','+3V3'].includes(n)));
  for (const g of groups) {
    assert.ok(!independent.every(names => g.nets.some(n => names.includes(n.name))));
  }
  if (file.includes('usb-diff')) {
    assert.ok(groups.some(g => g.refs.includes('J1') && g.refs.includes('J3') && g.nets.some(n => n.name === 'CC1')));
    for (const c of ['C1', 'C2']) assert.deepEqual(groups.filter(g=>g.refs.includes(c)).map(g=>g.refs), [[c]]);
  }
});

test('individually quoted limits are checked across pages even if the AI omits a conflicting page', () => {
  const quoted = 'Output current: 5 mA (Maximum) @ TA=25°C';
  const verify = (other: string) => reviewManual(
    {...doc,pages:['ABC123R\n'+quoted, 'ABC123R\n'+other]}, req,
    JSON.stringify({...req, rows:[{quote:quoted}]}));
  assert.throws(()=>verify('Output current: 6 mA (Maximum) @ TA=25°C'), /conflict/);
  assert.throws(()=>verify('Output current: 0.006 A (Minimum) @ Ta = 25 °C'), /conflict/);
  assert.equal(verify('Output current: 0.005 A (Maximum) @ TA=25°C').length,1);
  assert.equal(verify('Output current: 6 mA (Maximum) @ TA=85°C').length,1);
});


test('different conditions remain separate, while conflicting upper, lower and range limits are refused', () => {
  const base = 'Voltage: 5 V (Maximum) @ TA=25°C';
  const other = 'Voltage: 6 V (Maximum) @ TA=85°C';
  const checkLines = (...lines: string[]) => reviewManual({...doc, pages:['ABC123R\n'+lines.join('\n')]},
    req, JSON.stringify({...req, rows:lines.map(quote=>({quote}))}));
  const valid = checkLines(base, other, 'Voltage: 2 V (Minimum) @ TA=25°C');
  assert.deepEqual(valid.map(r=>r.condition),['TA=25°C','TA=85°C','TA=25°C']);
  assert.ok(valid.every(r=>r.status==='UNKNOWN'));
  assert.throws(()=>checkLines(base,'Voltage: 6000 mV (Maximum) at TA = 25 °C'), /conflict/);
  assert.throws(()=>checkLines(base,'Voltage: 6 V to 8 V @ TA=25°C'), /conflict/);
  assert.throws(()=>checkLines(base,'Voltage: 5 A (Maximum) @ TA=25°C'), /conflict/);
  assert.throws(()=>checkLines('Voltage: 2 V (Minimum)','Voltage: 1 V (Maximum)'), /conflict/);
  assert.throws(()=>checkLines('Voltage: 1 V to 3 V','Voltage: 4 V (Typical)'), /conflict/);
});

test('missing oscillator, series endpoint or switch does not manufacture a functional candidate', () => {
  const graph = buildUniversalGraph([
    part('U1','HSE_IN','HSE_OUT','USB_DP','USB_DM','NRST'), part('J2','HSE_IN','HSE_OUT','OUT_P','OUT_M'),
    part('R1','USB_DP','OUT_P'), part('R2','USB_DM','OUT_M'),
    part('C1','NRST','GND'), part('R3','NRST','3V3'),
  ]);
  const normal = connectionGroups(graph).groups;
  assert.ok(normal.some(g=>g.type==='USB D±'));
  assert.ok(!normal.some(g=>g.type==='Crystal oscillator' || g.type==='RC reset'));
  assert.ok(!connectionGroups(graph, ['R2']).groups.some(g=>g.type==='USB D±'));
});
