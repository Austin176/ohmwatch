// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { modelIdentity } from '../src/llm/providerResponse.ts';
import { providerCacheKey } from '../src/llm/providerConfig.ts';
import { createHttpStatusLlmError } from '../src/llm/providerErrors.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { parseReviewContent, extractJsonObject } from '../src/analyzer/semanticAudit.ts';
import { solvePageSchematicNets } from '../src/collector/schematicNetSolver.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { parseGerberFile } from '../src/gerber/gerberParser.ts';
import { createStandaloneGerberSnapshot } from '../src/gerber/gerberImporter.ts';
import { parsePassiveValue, parseCapacitanceUf } from '../src/analyzer/netParsers.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { auditBomSmtCostdown } from '../src/bom/smtCostAudit.ts';
import { computeRevisionDiff } from '../src/diff/revisionDiff.ts';

test('model identity keeps unconfirmed snapshots separate and hashes protocol and limits', () => {
  for (const echo of ['model-2026-12-26','MODEL','vendor/model',undefined]) {
    const id = modelIdentity('vendor','model',echo);
    assert.equal(id.echoedModel,echo ?? null);
    assert.equal(id.actualSnapshot,null);
    assert.equal(id.modelEchoMatches,false);
  }
  assert.ok(modelIdentity('vendor','model','model').modelEchoMatches);
  const cfg = {providerId:'vendor',model:'model',apiKey:'',endpoint:'local'};
  for (const option of [{apiVersion:'next'},{maxOutputTokens:10},{maxOutputBytes:15},{timeoutMs:100}])
    assert.notEqual(providerCacheKey(cfg),providerCacheKey({...cfg,...option}));
});

test('MCP returns correlated, safe errors and suppresses external diagnostic bodies', async () => {
  const store = new WorkflowStore(mkdtempSync(join(tmpdir(),'ow-mcp-safe-')));
  const marker = '/private/unknown-sensitive-fragment';
  const reply = await handleMcpRequest({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:marker,arguments:{path:marker}}}, 'test', store);
  const result = reply?.result as {isError:boolean;content:{text:string}[];structuredContent:{error:{code:string;correlationId:string}}};
  const error = result.structuredContent.error;
  assert.equal(result.isError,true);
  assert.match(error.code,/^[A-Z_]+$/);
  assert.match(error.correlationId,/^[a-f0-9-]{36}$/);
  assert.ok(result.content[0].text.includes(error.code));
  const audit = readFileSync(store.auditLogPath,'utf8');
  assert.ok(audit.includes(error.correlationId));
  assert.ok(!(JSON.stringify(reply)+audit).includes(marker));
  for (const status of [400,401,402,403,429,500])
    assert.ok(!createHttpStatusLlmError(status,{bodySnippet:marker}).message.includes(marker));
});

test('single JSON object only, no reasoning answer, prose, truncation or second object', () => {
  const raw = '{"findings":[],"toolRequests":[]}';
  const fence = '\x60\x60\x60';
  assert.deepEqual(parseReviewContent(fence+'json\r'+raw+'\r'+fence,'SCH'),JSON.parse(raw));
  for (const bad of [raw+raw,'note '+raw,raw.slice(0,-1),'<think>'+raw+'</think>',raw+' extra'])
    assert.throws(()=>extractJsonObject(bad));
});

test('page index preserves T junctions, non-junction crossings and conflicts on sparse large pages', () => {
  const wire = (startX:number,startY:number,endX:number,endY:number,...labels:string[]) =>
    ({segments:[{startX,startY,endX,endY}],netNames:new Set(labels)});
  const pin = (x:number,y:number) => ({pos:{x,y},designator:'R1',pinNumber:'1'});
  const wires = Array.from({length:12000},(_,i)=>wire(0,i*64,100,i*64,'N'+i));
  const pins = wires.map((_,i)=>pin(0,i*64));
  wires.push(wire(40,0,40,12),wire(80,-20,80,20,'CROSS'));
  const solved = solvePageSchematicNets(1,wires,[],[...pins,pin(40,12),pin(80,20)]);
  assert.deepEqual(solved.pinNets.slice(-3),['N11999','N0','CROSS']);
  assert.equal(solvePageSchematicNets(1,[wire(0,0,50,0,'A'),wire(25,0,25,20,'B')],[],[pin(0,0)]).conflictingNetLabelCount,1);
  assert.throws(()=>solvePageSchematicNets(1,[wire(0,0,1e10,0)],[],[]),/WORK_LIMIT/);
});

test('directory byte budget rejects oversize schematic before parsing', () => {
  const dir = mkdtempSync(join(tmpdir(),'ow-budget-'));
  writeFileSync(join(dir,'a.eprj3'),'{}');
  const path = join(dir,'a.esch2');
  writeFileSync(path,'');
  truncateSync(path,128*1024*1024);
  try { assert.throws(()=>collectOfflineSnapshotFromProject(dir),/SOURCE_BYTE_LIMIT/); }
  finally { truncateSync(path,0); }
});

test('Gerber command, block and diagnostic budgets mark incomplete geometry with line numbers', () => {
  for (const input of ['\r\n'+'X'.repeat(70000)+'*','G04*'.repeat(500001)+'M02*','\n%FS'+'X'.repeat(500)+'*%M02*']) {
    const layer = parseGerberFile('a.gtl',input);
    assert.equal(layer.untrustedCoordinates,true);
    const diagnostics = [...layer.errors,...layer.unsupportedFeatures];
    assert.ok(diagnostics.some(d=>/Line \d+:.*truncated/.test(d)));
    assert.ok(diagnostics.every(d=>d.length<=240));
  }
});

test('passive ratings and package suffixes agree across graph and deterministic rules', () => {
  const pins = [{name:'1',number:'1',net:'A'},{name:'2',number:'2',net:'GND'}];
  for (const value of ['100nF 50V 0603 ±10%','0.1μF','0.1µF','0.1uF','100纳法 50V','100纳法 50伏 0603 ±10%']) {
    const c = {uniqueId:'c',designator:'C1',value,partNumber:'CAP',displayName:'CAP',pins};
    assert.equal(parseCapacitanceUf(c),0.1);
    const part = buildUniversalGraph([c]).parts[0];
    assert.ok(Math.abs(part.si! - 1e-7)<1e-15);
    assert.equal(part.valueSource,'value:nominal');
  }
  for (const [value,si] of Object.entries({'4R7':4.7,'4k7':4700,'1MΩ':1e6,'1mΩ':0.001,'1千欧姆':1000}))
    assert.equal(parsePassiveValue('R',value)?.si,si);
  for (const value of ['100nF / 0603','100nF 220nF','100nF-220nF','0603 100nF'])
    assert.equal(parsePassiveValue('C',value),undefined);
});

test('external BOM and placement tables remain UNKNOWN across package, cost and diff metadata', () => {
  const dir = mkdtempSync(join(tmpdir(),'ow-tables-'));
  const files = ['BOM.csv','CPL.xlsx','placement.pos'];
  for (const file of files) writeFileSync(join(dir,file),'M02*');
  const {snapshot,gerberPackage} = createStandaloneGerberSnapshot(dir);
  const side = {label:'board',sourceKind:'snapshot' as const,projectName:'test',offline:true,snapshot,findings:[]};
  const diff = computeRevisionDiff(side,side);
  for (const item of [snapshot,gerberPackage,snapshot.gerberData!,auditBomSmtCostdown(snapshot),diff.base,diff.head]) {
    assert.deepEqual(item.externalTables?.files,files);
    assert.equal(item.externalTables?.status,'UNKNOWN');
    assert.match(item.externalTables!.reason,/镜像.*英制.*旋转零点.*数量/);
  }
});
