// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PcbPadSummary, ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { runPcbPhysicalTraps } from '../src/analyzer/wave1_pcb_physical_traps.ts';
import { RF, TRACE, VIA, XTAL } from '../src/analyzer/wave1_pcb_contracts.ts';
import { runRoutingRules } from '../src/analyzer/routingRules.ts';
import { getRuleContract } from '../src/analyzer/ruleContract.ts';
import type { AuditFinding } from '../src/analyzer/types.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

const part = (designator: string, partNumber: string, pins: string[][]): ProjectComponent => ({
  designator, partNumber, uniqueId: designator, displayName: partNumber,
  pins: pins.map(([name, net],i) => ({ name, net, number: String(i+1) })),
});
const pad = (designator: string, n: number, net: string, xMil: number, yMil: number, layer = 1): PcbPadSummary =>
  ({ designator, pinNumber: String(n), net, xMil, yMil, layer, shape: 'rect', padWidthMil: 24, padHeightMil: 24 });
const line = (net: string, layer: number, x1Mil: number, y1Mil: number, x2Mil: number, y2Mil: number, widthMil = 8) =>
  ({ net, layer, x1Mil, y1Mil, x2Mil, y2Mil, widthMil });
const ring = (size: number) => [[-1,-1], [1,-1], [1,1], [-1,1]].map(([x,y]) => ({ xMil: size*x, yMil: size*y }));
const board = (): ProjectSnapshot => ({
  projectName: 'pcb', capturedAt: '', netlistSource: 'epro2_schema', components: [], nets: [],
  schDrcPassed: true, schDrcStrictPassed: true, schDrcItems: [], pcbDrcState: 'clean', pcbDrcItems: [],
  pcbPads: [], pcbComponents: [], pcbVias: [], pcbTraceSegments: [], pcbCopperAreas: [],
});
function findings(s: ProjectSnapshot, currentA?: number) {
  const out: AuditFinding[] = [];
  const policy = clonePresetPolicy('mcu-mainboard');
  if (currentA != null) policy.operatingConditions = { componentLoads: { U1: { currentA } } };
  runPcbPhysicalTraps(s, out, { policy });
  return out;
}
function power() {
  const s = board();
  s.components = [part('J1','USB Type-C',[['VBUS','VBUS']]), part('U1','Buck',[['VIN','VBUS'],['SW','LX']])];
  s.pcbPads = [pad('J1',1,'VBUS',0,0), pad('U1',1,'VBUS',300,0,2)];
  s.pcbTraceSegments = [line('VBUS',1,0,0,200,0), line('VBUS',2,200,0,300,0,30)];
  s.pcbVias = [{ net:'VBUS', xMil:200, yMil:0, holeDiameterMil:12, diameterMil:24 }];
  return s;
}

test('power cut vertices produce two localized conditional risks', () => {
  const out = findings(power());
  assert.deepEqual(out.map(f => f.ruleId), [TRACE,VIA]);
  assert.deepEqual(out[0].pcbRegion, { x:2.54, y:0, layer:'L1' });
  for (const f of out) {
    assert.equal(f.conclusion,'RISK');
    assert.match(f.evidence,/1.5 A/);
    assert.deepEqual(f.nets,['VBUS']);
    assert.match(f.suggestion,/mm/);
  }
});
test('unknown signal, small declared load, estimated data and open circuit are excluded', () => {
  const s = power();
  assert.deepEqual(findings(s,0.2),[]);
  s.components[0].partNumber = s.components[0].displayName = 'header';
  assert.deepEqual(findings(s),[]);
  s.pcbTraceSegments![0].estimatedSize = true;
  assert.deepEqual(findings(s,2),[]);
  s.pcbTraceSegments![0] = line('VBUS',1,0,0,100,0);
  assert.deepEqual(findings(s,2),[]);
});
test('motor VM terminal with explicit current, short fanout and long side branch', () => {
  const s = power();
  s.components[0] = part('J1','connector',[['VIN','VBUS']]);
  s.components[1] = part('U1','DRV8833',[['VM','VBUS']]);
  assert.deepEqual(findings(s,2).map(f => f.ruleId),[TRACE,VIA]);
  s.pcbTraceSegments = [line('VBUS',1,0,0,200,0,32),line('VBUS',1,100,0,100,200),
    line('VBUS',2,200,0,245,0,32),line('VBUS',2,245,0,300,0)];
  assert.deepEqual(findings(s,2).map(f => f.ruleId),[VIA]);
});
test('parallel copper, heavy copper and parallel vias suppress bottlenecks', () => {
  const s = power();
  s.pcbCopperAreas = [{ net:'VBUS', layer:1, contoursMil:[ring(400)] }];
  assert.deepEqual(findings(s),[]);
  s.pcbCopperAreas = [];
  s.pcbVias!.push({ ...s.pcbVias![0], xMil:230 });
  s.pcbTraceSegments!.push(line('VBUS',1,200,0,230,0,32));
  assert.deepEqual(findings(s).map(f => f.ruleId),[TRACE]);
  s.pcbStackup = { layerCount:2, copperWeightOz:2 };
  assert.deepEqual(findings(s),[]);
  s.pcbStackup = undefined;
  s.pcbTraceSegments!.push(line('VBUS',1,0,0,200,0,32));
  assert.deepEqual(findings(s),[]);
});

function moduleBoard(turn: number) {
  const s = board();
  const point = (x:number,y:number) => {
    for (let i = 0; i < turn; i++) [x,y] = [-y,x];
    return [x,y] as const;
  };
  s.pcbComponents = [{ designator:'U5', footprint:'ESP32-WROOM-32E', xMil:0,yMil:0, layer:1, rotationDeg:turn*90 }];
  for (const x of [-340,340]) for (let i=0;i<14;i++)
    s.pcbPads!.push(pad('U5',s.pcbPads!.length+1,'',...point(x,350-i*50)));
  for (let i=0;i<10;i++) s.pcbPads!.push(pad('U5',29+i,'',...point(-225+i*50,-350)));
  s.pcbTraceSegments = [line('SCK',15,...point(-500,470),...point(500,470))];
  return s;
}
for (const turn of [0,1,2,3]) test('integrated antenna at ' + turn*90 + ' degrees, no routing summary', () => {
  const s = moduleBoard(turn);
  const out: AuditFinding[] = [];
  runRoutingRules(s,out,{ includeSch:false,includePcb:true });
  assert.equal(out.find(f => f.ruleId === RF)?.nets[0],'SCK');
  s.pcbCopperAreas = [{ net:'GND', layer:2, contoursMil:[ring(800)] }];
  assert.equal(findings(s)[0].nets[0],'GND');
  s.pcbTraceSegments = [];
  s.pcbCopperAreas[0].contoursMil!.push(ring(600));
  assert.deepEqual(findings(s),[]);
});
test('C3-WROOM-02 requires both numbered side rows with 1.5 mm pitch', () => {
  const s = moduleBoard(0);
  s.pcbComponents![0].footprint = 'ESP32-C3-WROOM-02';
  s.pcbPads = [];
  for (let i = 0; i < 9; i++) {
    const y = 350 - i * 1.5 / 0.0254;
    s.pcbPads.push(pad('U5',i+1,'',-330,y),pad('U5',18-i,'',330,y));
  }
  assert.equal(findings(s)[0].ruleId, RF);
  s.pcbPads[0].pinNumber = '?';
  assert.deepEqual(findings(s), []);
});
test('antenna overhang, unknown direction, external variant and unfilled outline', () => {
  const s = moduleBoard(0);
  s.pcbBoardOutlineMil = {minX:-800,minY:-800,maxX:800,maxY:400};
  assert.deepEqual(findings(s),[]);
  s.pcbBoardOutlineMil = undefined;
  s.pcbComponents![0].footprint = 'ESP32-WROOM-32UE';
  assert.deepEqual(findings(s),[]);
  s.pcbComponents![0].footprint = 'ESP32-S3-WROOM-1';
  s.pcbTraceSegments = [];
  s.pcbCopperAreas = [{net:'GND',layer:1,outlineOnly:true,contoursMil:[ring(800)]}];
  assert.deepEqual(findings(s),[]);
  s.pcbVias = [{net:'GND',xMil:0,yMil:470,holeDiameterMil:10,diameterMil:22}];
  assert.equal(findings(s)[0].ruleId,RF);
  s.pcbPads = s.pcbPads!.slice(0,28);
  assert.deepEqual(findings(s),[]);
});
function oscillator() {
  const s = board();
  s.components = [part('Y1','16MHz',[['1','XI'],['2','XO']]),part('U2','MCU',[['OSC_IN','XI'],['OSC_OUT','XO']]),
    part('C1','12pF',[['1','XI'],['2','GND']]),part('U3','Buck',[['VIN','VCC'],['SW','SW']])];
  s.pcbPads = [pad('Y1',1,'XI',0,0),pad('Y1',2,'XO',100,0),pad('U2',1,'XI',0,100),pad('U2',2,'XO',100,100)];
  s.pcbStackup = {layerCount:2};
  return s;
}
test('crystal distance requires a matched controller pair', () => {
  const s = oscillator();
  assert.deepEqual(findings(s),[]);
  s.pcbPads![2].yMil = 800;
  assert.deepEqual(findings(s)[0].designators,['Y1','U2','C1']);
  s.components[1].pins[0].name = 'GPIO';
  assert.deepEqual(findings(s),[]);
});
test('adjacent buck SW crossing vs unrelated SW and nonadjacent layer', () => {
  const s = oscillator();
  s.pcbTraceSegments = [line('SW',2,50,-200,50,200)];
  assert.equal(findings(s)[0].ruleId,XTAL);
  s.pcbStackup!.layerCount = 4;
  assert.deepEqual(findings(s),[]);
  s.pcbTraceSegments[0].layer = 15;
  assert.equal(findings(s)[0].ruleId,XTAL);
  s.components.pop();
  assert.deepEqual(findings(s),[]);
});
test('registered contracts and real offline example and showcase boards', () => {
  for (const id of [TRACE,VIA,RF,XTAL]) assert.equal(getRuleContract(id).stage,'PCB');
  const files = ['examples','showcase'].flatMap(dir => readdirSync(dir,{recursive:true,encoding:'utf8'})
    .filter(f => /\.(eprj3|epro2)$/i.test(f)).map(f => join(dir,f)));
  assert.ok(files.filter(f => /MiniDev.*epro2/i.test(f)).length >= 2);
  for (const file of files) {
    const s = collectOfflineSnapshotFromProject(file);
    for (const board of s.boards?.length ? s.boards : [s]) assert.deepEqual(findings(board),[],file);
    if (/MiniDev_Rev2\.epro2$/i.test(file)) {
      const crystal = s.pcbPads!.filter(p => p.designator === 'Y1');
      assert.ok(crystal.length >= 2);
      for (const p of crystal) p.xMil -= 800;
      const issue = findings(s).find(f => f.ruleId === XTAL);
      assert.ok(issue?.designators.includes('U1') && issue.designators.includes('Y1'));
    }
  }
});
