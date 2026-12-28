// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locateComponentInLceda, type LocateComponentParams } from '../src/cli/locate.ts';
import { liveLocate } from '../ui/src/lib/liveLocate.ts';

const session = { sessionId: 's', path: 'C:/dirA/demo', title: 'demo', status: 'alive',
  headless: false, origin: 'gui', renderId: 1 };
const projectPath = 'c:\\dirA\\DEMO\\demo.eprj3';
const base = { projectPath, designator: 'U1', listSessionsFn: async () => [session] };

test('same title and ancestor paths require explicit session confirmation', async () => {
  let calls = 0;
  const invokeCodeFn = (async () => { calls++; return { located: true }; }) as LocateComponentParams['invokeCodeFn'];
  for (const path of ['C:/dirB/demo/demo.eprj3', 'C:/dirA', 'C:/dirA/demo/nested/demo.eprj3']) {
    const miss = await locateComponentInLceda({ ...base, projectPath: path, invokeCodeFn });
    assert.equal(miss.reason, 'no_matching_session');
    if (path.includes('dirB')) assert.equal(miss.candidates?.[0]?.sessionId, 's');
  }
  const ambiguous = await locateComponentInLceda({ ...base, invokeCodeFn,
    listSessionsFn: async () => [session, { ...session, sessionId: 'other' }] });
  assert.equal(ambiguous.reason, 'ambiguous_session');
  assert.equal(calls, 0);
  assert.equal((await locateComponentInLceda({ ...base, projectPath: 'D:/demo', sessionId: 's', invokeCodeFn })).located, true);
  assert.equal(calls, 1);
});

function editor(mode = '') {
  let active = '';
  const reads: string[] = [], selections: string[] = [];
  const eda = {
    dmt_Board: { getAllBoardsInfo: () => (mode === 'unique' ? ['A'] : ['A', 'B']).map(name =>
      ({ name, pcb: { uuid: 'pcb' + name }, schematic: { uuid: name } })) },
    dmt_Schematic: { getSchematicInfo: (id: string) => ({
      page: (mode === 'duplicate' ? [id, id + '2'] : [id]).map(name => ({ name, uuid: 'pg' + name })),
    }) },
    dmt_EditorControl: {
      openDocument: (id: string) => mode === 'open' ? undefined : id,
      activateDocument: (id: string) => { active = id; return mode !== 'activate'; },
      waitForDocumentReady: () => mode !== 'ready',
      zoomToSelectedPrimitives: () => {
        if (mode === 'throw') throw Error('viewport');
        return mode === 'false' ? false : {};
      },
    },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({
      uuid: mode === 'wrong' ? 'old' : active, tabId: mode === 'tab' ? 'old' : active,
    }) },
    sch_PrimitiveComponent: { getAll: () => {
      reads.push(active);
      return [{ getState_Designator: () => 'U1', getState_PrimitiveId: () => 'id' + active }];
    } },
    sch_SelectControl: {
      clearSelected: () => true,
      doSelectPrimitives: ([id]: string[]) => { selections.push(id!); return true; },
    },
  };
  const invokeCodeFn = async <T>(sid: string, code: string): Promise<T> => {
    assert.equal(sid, 's');
    return new Function('eda', 'return (async () => {' + code + '})()')(eda);
  };
  return { reads, selections, locate: (scope: LocateComponentParams = {}) =>
    locateComponentInLceda({ ...base, ...scope, invokeCodeFn }) };
}

test('board, page and primitive constraints are conjunctive', async () => {
  const e = editor();
  const scope = { boardId: 'pcbB', boardName: 'B', pageId: 'pgB', pageName: 'B', primitiveId: 'idpgB' };
  const hit = await e.locate(scope);
  assert.equal(hit.zoomed, true);
  assert.equal(hit.pageId, 'pgB');
  for (const key of Object.keys(scope)) assert.equal((await e.locate({ ...scope, [key]: 'wrong' })).located, false);
  assert.deepEqual(e.selections, ['idpgB']);
  assert.ok(e.reads.every(p => p === 'pgB'));
});

test('multiple boards or pages never select the first hit', async () => {
  for (const mode of ['', 'duplicate']) {
    const e = editor(mode);
    const result = await e.locate(mode ? { boardId: 'pcbA' } : {});
    assert.equal(result.ambiguous, true);
    assert.deepEqual(result.candidates?.map(c => c.pageId), ['pgA', mode ? 'pgA2' : 'pgB']);
    assert.deepEqual(e.selections, []);
  }
});

test('failed open, activation, readiness, page or tab checks stop before reading', async () => {
  for (const mode of ['open', 'activate', 'ready', 'wrong', 'tab']) {
    const e = editor(mode);
    assert.equal((await e.locate()).reason, 'page_not_ready');
    assert.deepEqual(e.reads, []);
    assert.deepEqual(e.selections, []);
  }
});

test('legacy unique locate and network-only semantics', async () => {
  const hit = await editor('unique').locate();
  assert.ok(hit.located && hit.selected && hit.zoomed);
  const net = await locateComponentInLceda({ projectPath, net: 'GND' });
  assert.ok(net.copyOnly && !net.selected && !net.located);
});

test('both false and thrown zoom preserve selection and expose failure', async () => {
  for (const mode of ['throw', 'false']) {
    const hit = await editor(mode).locate({ pageId: 'pgA' });
    assert.ok(hit.selected && hit.located && hit.zoomReason);
    assert.equal(hit.zoomed, false);
  }
});

for (const lang of ['zh', 'en']) test(lang + ' independent clipboard and live action feedback', async () => {
  const zh = lang === 'zh';
  const scan = { scanId: 'scan', sourceHash: 'hash' };
  const scope = { boardId: 'B', pageId: 'P', primitiveId: 'I' };
  const run = (data: object, copy = async () => {}, status = 200) =>
    liveLocate('/api/locate', lang, projectPath, 'U1', 'designator', scan, scope, copy, async (_, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), { projectPath, designator: 'U1', ...scan, ...scope });
      return Response.json(data, { status });
    });
  assert.match(await run({ selected: true, zoomed: true }), zh ? /已选中并缩放.*已复制/ : /Selected and zoomed.*Copied/);
  assert.match(await run({ selected: true, zoomed: false }), zh ? /已选中，但缩放失败/ : /Selected, zoom failed/);
  assert.match(await run({ ambiguous: true, candidates: [scope] }), zh ? /手动确认.*B\/P/ : /confirm.*B\/P/);
  assert.match(await run({ reason: 'no_matching_session' }), zh ? /会话不匹配/ : /matching project session/);
  assert.match(await run({ code: 'stale_scan' }, undefined, 409), zh ? /扫描已过期/ : /Stale scan/);
  const net = await liveLocate('', lang, projectPath, 'GND', 'net', scan, {}, async () => {});
  assert.match(net, zh ? /已复制.*Ctrl/ : /Copied.*Ctrl/);
  for (const reject of [() => Promise.reject(Error('denied')), () => { throw Error('unavailable'); }]) {
    const text = await run({ selected: true, zoomed: true }, reject);
    assert.match(text, zh ? /已选中.*复制失败/ : /Selected.*Copy failed/);
    assert.doesNotMatch(text, /已复制|Copied/i);
  }
});
