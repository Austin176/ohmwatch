// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { scanMessageCode, statusMessage } from '../ui/src/lib/updateState.ts';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chatBaseUrl } from '../src/llm/providers/openaiCompatibleProvider.ts';
import { ControlledLLMGateway, createLlmProviderFromEnv } from '../src/llm/provider.ts';
import { ALL_MCP_TOOL_DEFINITIONS } from '../src/mcp/ext.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { verifyQuotesAgainstPdf } from '../ui/server/datasheetCompiler.ts';

const sample = resolve('showcase/stm32f103-minidev');
const gerber = (rev: number) => join(sample, 'gerber', `STM32F103_MiniDev_Rev${rev}_Gerber.zip`);
const temp = () => mkdtempSync(join(tmpdir(), 'lane2-'));
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const quote = 'Operating voltage 2.5 to 5.5 V';

function pdf(text = quote) {
  const stream = `BT /F1 10 Tf 20 700 Td (RT9013 electrical characteristics and recommended operating conditions) Tj 0 -16 Td (Regulator typical application circuit and pin assignments.) Tj 0 -16 Td (${text}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let data = '%PDF-1.4\n', xref = 'xref\n0 7\n0000000000 65535 f \n';
  objects.forEach((object, i) => {
    xref += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += `${i+1} 0 obj\n${object}\nendobj\n`;
  });
  return Buffer.from(data + xref + `trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n${data.length}\n%%EOF\n`);
}

async function server(t: TestContext, resources?: string, preload?: string) {
  const root = temp(), token = randomUUID();
  const binary = resources ? join(resources, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath;
  const entry = resources ? join(resources, 'server/ohmwatch-server.mjs') : resolve('ui/server/index.ts');
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, OHMWATCH_STATE_DIR: join(root, 'state'),
    OHMWATCH_DIAGNOSTICS_DIR: root, OHMWATCH_UI_PORT: '0', OHMWATCH_TAURI_MODE: '1', OHMWATCH_SESSION_TOKEN: token,
    ...(resources && { OHMWATCH_UI_ROOT: resources, OHMWATCH_REPO_ROOT: resources, PATH: process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32') : '', NODE_PATH: '', NODE_OPTIONS: '' }),
  };
  if (resources) {
    const probe = spawnSync('node', ['--version'], { env, cwd:resources, windowsHide:true });
    assert.equal((probe.error as NodeJS.ErrnoException)?.code, 'ENOENT');
  }
  const child = spawn(binary, [...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []), entry],
    { cwd: resources ?? root, windowsHide: true, env, stdio: ['pipe','pipe','inherit'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [line] = await once(createInterface({ input: child.stdout }), 'line', { signal: AbortSignal.timeout(30000) });
  assert.match(line, /^OHMWATCH_UI_PORT=\d+$/);
  const api = (route: string, body?: object, signal = AbortSignal.timeout(30000)) =>
    fetch(`http://127.0.0.1:${line.split('=')[1]}/api/${route}`, {
      method: body ? 'POST' : 'GET', signal, headers: { 'content-type':'application/json', 'x-ohmwatch-token':token },
      body: JSON.stringify(body),
    });
  async function check(route: string, body?: object, status = 200) {
    const res = await api(route, body);
    const data = await res.json();
    assert.equal(res.status, status, route + ' ' + data.error);
    return data;
  }
  const events = () => readFileSync(join(root, 'scan.jsonl'), 'utf8').split('\n').slice(0,-1).map(row => JSON.parse(row));
  return { api, check, root, events, env, binary };
}

test('T01/T02/T03/T10/T11 validate exact PDF evidence and publish only selected targets', async t => {
  const { api, check, root } = await server(t);
  const board = join(root, 'board'), library = join(root, '.ohmwatch/user-datasheets');
  mkdirSync(board);
  const bytes = pdf(), pdfSha256 = digest(bytes), pdfBase64 = bytes.toString('base64');
  const { draft } = await check('datasheet/compile', { mode: 'deterministic', pdfBase64, partNumber: 'RT9013' });
  const save = { rawProfile: draft, pdfSha256, saveToGlobal: false };
  await check('datasheet/save', save, 400);
  await check('datasheet/save', { ...save, rawProfile: {}, saveToGlobal: true }, 400);
  for (const name of ['board.eprj3', 'board.epro2']) {
    const projectPath = join(board, name);
    writeFileSync(projectPath, '{}');
    for (const saveToGlobal of [false, true])
      await check('datasheet/save', { ...save, projectPath, exportToProject: true, saveToGlobal }, 400);
    assert.ok(!existsSync(library) && !existsSync(join(board, 'datasheets')));
  }
  const project = await check('datasheet/save', { ...save, projectPath: join(board, 'board.eprj3'), exportToProject: true, exportProjectDir: board });
  assert.equal(read(project.projectExportPath).profileId, draft.profileId);
  assert.ok(!existsSync(library));
  const both = await check('datasheet/save', { ...save, projectPath: board, exportToProject: true, saveToGlobal: true });
  assert.equal(read(both.projectExportPath).profileId, draft.profileId);
  assert.equal(read(both.globalPath).profile.profileId, draft.profileId);
  const stored = join(library, 'pdfs', pdfSha256 + '.pdf');
  assert.deepEqual(readFileSync(stored), bytes);
  const blocked = join(root, 'blocked');
  mkdirSync(join(blocked, 'datasheets', 'rt9013-pdf.json'), { recursive: true });
  const other = pdf('Other voltage range');
  await check('datasheet/save', { saveToGlobal: true, exportToProject: true, projectPath: blocked,
    rawProfile: { ...draft, documentSha256: digest(other) }, pdfBase64: other.toString('base64') }, 400);
  assert.deepEqual(readdirSync(join(library, 'pdfs')), [pdfSha256 + '.pdf']);
  assert.equal(read(both.globalPath).profile.documentSha256, pdfSha256);
  const rule = { ruleCode: 'SUPPLY', sectionRef: 'Page 2', sourceQuote: quote };
  const verify = async (changes: object) => (await check('datasheet/validate',
    { pdfSha256, rawProfile: { ...draft, pinRules: [{ ...rule, ...changes }] } })).quoteChecks[0];
  const hit = await verify({});
  assert.equal(hit.verified, true);
  assert.deepEqual([hit.pdfHash, hit.page, hit.ruleCode, hit.quoteHash], [pdfSha256, 2, 'SUPPLY', digest(quote)]);
  for (const change of [{ sectionRef: 'Page 1' }, { sectionRef: 'Page 2.5' }, { sectionRef: 'Page 2-3' }, { page: 1 }, { documentSha256: 'a'.repeat(64) },
    { sourceQuote: quote.replace('5.5', '9.5') }, { sourceQuote: quote + 'A' }, { sourceQuote: 'Entirely unrelated quote' }])
    assert.equal((await verify(change)).verified, false);
  const candidate = await verify({ sectionRef: 'Table 4' });
  assert.equal(candidate.verified, false);
  assert.deepEqual(candidate.candidatePages, [2]);
  const pages = ['-2.5 to 5.5 V', 'operating voltage'];
  for (const sourceQuote of ['2.5 to 5.5 V', '-2.5 to 5.5 V operating voltage']) {
    assert.equal(verifyQuotesAgainstPdf({ ...draft, pinRules: [{ ...rule, page: 1, sectionRef: 'Page 1', sourceQuote }] },
      { sha256: pdfSha256, pages })[0].verified, false);
  }
  const ids = [];
  for (let i=0; i<6; i++) ids.push((await check('datasheet/preview-pdf', { pdfBase64: pdf('page '+i).toString('base64') })).sha256);
  const damaged = bytes.subarray(0, bytes.length - 10);
  for (const route of ['preview-pdf', 'compile']) {
    const result = await check('datasheet/' + route, { mode: 'deterministic', pdfBase64: damaged.toString('base64') }, 422);
    assert.equal(result.errorCode, 'invalid_pdf');
  }
  assert.equal((await api('datasheet/pdf/' + digest(damaged))).status, 404);
  for (const id of ids) assert.deepEqual(digest(Buffer.from(await (await api('datasheet/pdf/' + id)).arrayBuffer())), id);
});

test('T04 cancelling during collection and audit preserves the prior report and persistent records', async t => {
  const { api, check, root, events } = await server(t, undefined, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/ui/server/index.ts') && specifier.endsWith('/simulationPreflight.ts')) {
        return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(
          "export function runSimulationPreflight(_, { signal }) { return new Promise(done => signal.addEventListener('abort', done, {once:true})); }")};
      }
      return next(specifier, context);
    }});
  `);
  const body = { projectPath: join(sample,'STM32F103_MiniDev_Rev1.epro2'), gerberPath: gerber(1), forceFullRescan: true };
  const { scan } = await check('scan', body);
  const identity = { projectPath: scan.projectPath, scanId: scan.scanId, sourceHash: scan.sourceHash };
  const records = () => readdirSync(join(root, 'state/scans'));
  const before = records();
  async function waitFor(predicate: () => boolean) {
    for (let i=0; i<3000; i++) {
      if (predicate()) return;
      await delay(2);
    }
    assert.fail('expected diagnostic event');
  }
  for (const stage of ['collect','collect','collect','audit']) {
    const start = events().length;
    const controller = new AbortController();
    const pending = api('scan', body, controller.signal);
    await waitFor(() => events().slice(start).some(e => e.stage === stage));
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await waitFor(() => events().slice(start).some(e => e.result === 'cancelled'));
    assert.deepEqual(records(), before);
    assert.equal((await check('report', identity)).scanId, scan.scanId);
  }
  const start = events().length;
  const first = new AbortController(), queued = new AbortController();
  const paused = api('scan', { ...body, simPreflight:true }, first.signal);
  await waitFor(() => events().slice(start).some(e => e.stage === 'preflight'));
  const next = api('scan', body, queued.signal);
  await waitFor(() => events().slice(start).filter(e => e.stage === 'queue').length === 2);
  queued.abort();
  await assert.rejects(next, { name:'AbortError' });
  first.abort();
  await assert.rejects(paused, { name:'AbortError' });
  await waitFor(() => events().slice(start).filter(e => e.result === 'cancelled').length === 2);
  assert.deepEqual(records(), before);
  assert.equal((await check('report',identity)).scanId, scan.scanId);
});

test('T05/T09/T6 packaged health launches the final registry in isolation and fails closed if missing', async t => {
  const desktopDir = temp(), resources = join(desktopDir, 'resources');
  const { prepareDesktopBundle } = await import(new URL('../ui/scripts/prepare-desktop-bundle.mjs', import.meta.url).href);
  const manifest = await prepareDesktopBundle({ desktopDir });
  assert.ok(manifest.files.length >= 33);
  assert.ok(!readdirSync(resources, {recursive: true, encoding: 'utf8'}).some(f => f.includes('node_modules')));
  for (const file of manifest.files) assert.equal(digest(readFileSync(join(resources, file.path))), file.sha256);
  const { check, env, binary } = await server(t, resources);
  const health = await check('health');
  const { command, args } = health.mcpConfig.mcpServers.ohmwatch;
  assert.equal(command, binary);
  assert.deepEqual(args, [join(resources, 'server/ohmwatch-mcp.mjs')]);
  const input = ['initialize','tools/list'].map((method, id) =>
    JSON.stringify({ jsonrpc:'2.0', method, id:id+1, params:{} })).join('\n') + '\n';
  const processResult = spawnSync(command, args, { cwd: resources, windowsHide:true, env, input, timeout:30000, encoding:'utf8' });
  assert.equal(processResult.status, 0, processResult.stderr);
  const [init,list] = processResult.stdout.trim().split('\n').map(row => JSON.parse(row).result);
  assert.ok(init.capabilities.tools);
  assert.equal(health.mcpToolCount, 22);
  assert.equal(health.mcpToolCount, list.tools.length);
  assert.deepEqual(list.tools.map((tool: {name:string}) => tool.name), ALL_MCP_TOOL_DEFINITIONS.map(tool => tool.name));
  const help = spawnSync(process.execPath, ['src/index.ts', 'mcp', '--help'], { windowsHide:true, encoding:'utf8' });
  assert.match(help.stdout, new RegExp(list.tools.length + ' read-only'));
  renameSync(args[0], args[0] + '.disabled');
  const disabled = await check('health');
  assert.equal(disabled.mcpAvailable, false);
  assert.equal(disabled.mcpConfig, null);
});

test('T06/T12/T13 stage validation, status, source and fab agree across CLI, MCP and HTTP', async t => {
  const { check, root } = await server(t);
  const projectPath = join(root, 'board'), gerberPath = join(root, 'board.zip');
  cpSync(join(sample,'rev2'), projectPath, { recursive:true });
  copyFileSync(gerber(2), gerberPath);
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ['src/index.ts','scan','--offline','--json','--project',projectPath,'--gerber',gerberPath,...args], {
      env:{ ...process.env, OHMWATCH_STATE_DIR: join(root, 'cli'), OHMWATCH_ALLOWED_ROOTS:root },
      windowsHide:true, encoding:'utf8', maxBuffer:12e6,
    });
  for (const stage of ['PBX,ALL', 'ALL,PBX', ',']) assert.equal(cli('--stage', stage).status, 1);
  const store = new WorkflowStore(join(root,'mcp'));
  for (const fabProfileId of [undefined,'jlcpcb-fr4','none']) {
    const request = { projectPath, gerberPath, fabProfileId, offline: true };
    const { scan } = await check('scan', request);
    const result = cli('--stage','all,sch,SCH', ...(fabProfileId ? ['--fab',fabProfileId] : []));
    assert.equal(result.status, 0, result.stderr);
    const rpc = await handleMcpRequest({ jsonrpc:'2.0', id:1, method:'tools/call',
      params:{ name:'ohmwatch_scan', arguments:JSON.parse(JSON.stringify(request)) } }, '1.3.0', store, { allowedRoots:[root] });
    const payload = rpc?.result as { content: {text:string}[] };
    for (const channel of [scan, JSON.parse(result.stdout), JSON.parse(payload.content[0].text)]) {
      assert.equal(channel.fabProfileId, fabProfileId ?? 'jlcpcb-fr4');
      assert.equal(channel.fabProfileSource, fabProfileId ? 'explicit' : 'default');
      assert.equal(channel.sourceHash, scan.sourceHash);
      assert.deepEqual(channel.reviewStatus, scan.reviewStatus);
      const ids = (list: {ruleId:string}[]) => list.map(f => f.ruleId).sort();
      assert.deepEqual(ids(channel.findings), ids(scan.findings));
      assert.equal(ids(channel.findings).includes('GBR-DRILL-ANNULAR-RING'), fabProfileId !== 'none');
    }
  }
});

test('T07/T08 Responses retries only explicit budget exhaustion and compatible URLs retain relay prefixes', async () => {
  for (const suffix of ['', '/', '/chat/completions', '/chat/completions/'])
    assert.equal(chatBaseUrl('https://example.org/relay/v1' + suffix), 'https://example.org/relay/v1');
  assert.equal(chatBaseUrl('https://example.org/chat/completions/relay'), 'https://example.org/chat/completions/relay');
  const output = (content: string) => [{type:'message',role:'assistant',content:[{type:'output_text',
    text: JSON.stringify({schemaVersion:'1.0',status:'OK',summary:'ok',content})}]}];
  const limit = {status:'incomplete',incomplete_details:{reason:'max_output_tokens'}};
  const sent: number[] = [];
  async function run(...replies: object[]) {
    sent.length = 0;
    const provider = createLlmProviderFromEnv({
      OHMWATCH_LLM_PROVIDER:'openai-responses', OHMWATCH_LLM_MODEL:'model-1', OHMWATCH_LLM_API_KEY:'local-test-only',
    }, { fetchFn:async (_,init) => {
      sent.push(JSON.parse(String(init?.body)).max_output_tokens);
      return Response.json(replies.shift());
    } });
    return new ControlledLLMGateway({ provider, store:new WorkflowStore(temp()), enableAiReview:true,
      budget:{maxRetries:1,maxOutputTokens:256,maxRetryOutputTokens:512} }).invoke({runId:randomUUID(),untrustedData:'ping'});
  }
  for (const cut of [limit, {...limit,output:output('truncated')}]) {
    const result = await run(cut,{status:'completed',output:output('complete')});
    assert.deepEqual(sent,[256,512]);
    assert.equal(result.output?.payload.content,'complete');
  }
  await assert.rejects(run(limit,limit),{code:'LLM_OUTPUT_TOO_LARGE'});
  assert.deepEqual(sent,[256,512]);
  for (const bad of [{...limit,status:'failed'}, {...limit,incomplete_details:{reason:'content_filter'}},
    {...limit,output:[{type:'message',content:[{type:'refusal'}]}]}]) {
    await assert.rejects(run(bad), { code:'LLM_RESPONSE_INVALID' });
    assert.deepEqual(sent,[256]);
  }
});

// Recursive cpSync can crash on Windows Node 22 with Unicode destination paths.
function copyFixture(source: string, target: string) {
  mkdirSync(target);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(target, entry.name);
    if (entry.isDirectory()) copyFixture(from, to);
    else copyFileSync(from, to);
  }
}

test('Track 5 T1/T4/T5/T7/T9 canonical project identity, attachment freshness, Unicode exports and 4xx input errors', async t => {
  const { root, check } = await server(t);
  const projectPath = join(root, '电源 板 #甲'), other = join(root, '电源 板 #乙');
  for (const dir of [projectPath, other]) copyFixture(join(sample, 'rev1'), dir);
  const manifest = join(projectPath,'STM32F103_MiniDev_Rev1.eprj3');
  const zip = join(root,'打样 文件 #1.zip');
  copyFileSync(gerber(1),zip);
  const { scan } = await check('scan',{ projectPath:manifest, gerberPath:zip });
  const identity = { projectPath:scan.projectPath, scanId:scan.scanId, sourceHash:scan.sourceHash, format:'html' };
  const report = await check('report',identity);
  assert.match(report.filename,/电源 板 #甲/);
  assert.equal((await check('report',{...identity,projectPath:manifest})).filename,report.filename);
  await check('power-on/simulate',identity);
  await check('power-on/pdn', { ...identity, conditions:{} });
  copyFileSync(gerber(2),zip);
  for (const route of ['report','power-on/pdn','power-on/simulate','ai-review'])
    assert.equal((await check(route,identity,409)).errorCode,'source_changed');
  await check('scan',{projectPath,gerberPath:zip});
  assert.equal((await check('report',{...identity,projectPath:manifest},409)).errorCode,'stale_scan');
  const cam = join(root,'cam');
  mkdirSync(cam);
  const layer = join(cam,'top.gtl');
  writeFileSync(layer,'%FSLAX24Y24*%\n%MOMM*%\nM02*');
  const next = (await check('scan',{projectPath:other,gerberPath:cam})).scan;
  const id = { projectPath:other, scanId:next.scanId,sourceHash:next.sourceHash };
  assert.match((await check('report',id)).filename,/电源 板 #乙/);
  writeFileSync(layer,'M02*');
  await check('report',id,409);
  renameSync(cam,cam+'-missing');
  await check('report',id,409);
  for (const inner of ['sch', 'sch/Schematic1/p1.esch2', 'pcb/pcb1.epcb2']) {
    const found = await check('scan',{projectPath:join(projectPath,inner)});
    assert.equal(found.scan.projectPath, scan.projectPath);
  }
  writeFileSync(join(projectPath,'other.eprj3'),'{}');
  for (const path of [manifest, projectPath]) {
    const result = await check('scan',{projectPath:path},400);
    assert.equal(result.errorCode,'ambiguous_project');
    assert.equal(scanMessageCode(result.errorCode, result.error, 400), 'ambiguous_project');
    assert.match(result.error,/请将每个工程放入单独目录/);
  }
  for (const [file,status,errorCode] of [['',400,'manifest_missing'], ['bad.epro2',422,'invalid_archive'],
    ['bad.zip',422,'invalid_archive'], ['board.eprj3',422,'offline_no_evidence'], ['data.csv',400,'unsupported_project']] as const) {
    const path = join(temp(),file);
    if (file) writeFileSync(path,'{}');
    const result = await check('scan',{projectPath:path},status);
    assert.equal(result.errorCode,errorCode);
    const code = scanMessageCode(result.errorCode, result.error, status);
    assert.equal(code, errorCode);
    assert.notEqual(statusMessage('en', code), statusMessage('zh', code));
  }
});

test('T7 unexpected internal failure stays HTTP 500 with redacted request_failed diagnostics', async t => {
  const { check, events } = await server(t, undefined, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/ui/server/index.ts') && specifier.endsWith('/simulationPreflight.ts')) {
        return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(
          "export function runSimulationPreflight(){ throw new Error('internal_private_marker'); }")};
      }
      return next(specifier, context);
    }});
  `);
  await check('scan',{projectPath:resolve('examples/case1-555-charger'), simPreflight:true},500);
  assert.equal(events().at(-1).errorCode,'request_failed');
  assert.doesNotMatch(JSON.stringify(events()), /internal_private_marker/);
});
