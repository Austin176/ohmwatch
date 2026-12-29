import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHandoff } from '../ui/server/handoff.ts';
import { HttpInputError } from '../ui/server/requestGuard.ts';
import { focusDesktop } from '../src/mcp/focus.ts';

test('API and MCP preserve plain summaries and reject unsafe fields without replacing pending', async t => {
  const route = createHandoff();
  const server = createServer(async (req, res) => {
    try {
      res.end(JSON.stringify(await route(req, req.url!.slice('/api/handoff/'.length))));
    } catch (error) {
      res.writeHead(error instanceof HttpInputError ? error.status : 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const url = 'http://127.0.0.1:' + port + '/api/handoff/';
  const post = (body: object) => fetch(url + 'focus', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const pending = async () => (await (await fetch(url + 'pending')).json()).pending;
  const anchors = { project: 'Rev1', ref: 'U1', pin: '1', net: 'SDA', ruleId: 'R-1' };
  for (const symbol of ['<', '>', '≤', '＜', '＞', '&', '"', "'"]) {
    const body = { ...anchors, summary: ' R1 ' + symbol + ' 5Ω ' };
    const response = await post(body);
    assert.equal(response.status, 200, symbol);
    const { id } = await response.json();
    assert.deepEqual(await pending(), { ...body, id });
    assert.deepEqual(await focusDesktop({ port, ...body }), { delivered: true });
    const next = await pending();
    assert.notEqual(next.id, id);
    assert.deepEqual(next, { ...body, id: next.id });
  }

  const last = await pending();
  async function reject(body: object) {
    assert.equal((await post(body)).status, 400);
    await assert.rejects(focusDesktop({ port, ...body }), /plain anchors only/);
    assert.deepEqual(await pending(), last);
  }
  await reject({ ...anchors, summary: '电阻 < 5Ω，电压 > 3V\n电流 ＜ 2A，容差 ≤ 5%' });
  for (const key of Object.keys(anchors)) {
    for (const symbol of ['<', '>', '＜', '＞']) await reject({ ...anchors, [key]: 'A' + symbol + '1' });
  }
  for (const summary of ['A\0B', 'A\tB', 'A\x7fB', 'a\\b', '/tmp', 'a /tmp', 'a//b', 'C:/x',
    'a..b', '.hidden', '%2f', 'board.epro2', 'Ａ＼Ｂ', '   ', 'x'.repeat(513)]) {
    await reject({ ...anchors, summary });
  }
});
