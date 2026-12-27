// SPDX-License-Identifier: AGPL-3.0-only
const request = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (input !== 'http://127.0.0.1:11434/v1/chat/completions') return request(input, init);
  const body = JSON.parse(init.body);
  const hasToolResult = body.messages.some(({ role }) => role === 'tool');
  const chunk = (delta, finish_reason = null) =>
    'data: ' + JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
  const frames = hasToolResult
    ? chunk({ role: 'assistant', content: 'Complete' }, 'stop')
    : chunk({
      role: 'assistant',
      tool_calls: [{ index: 0, id: 'fixture-call', type: 'function', function: { name: 'scan_project', arguments: '{}' } }],
    }) + chunk({}, 'tool_calls');
  return Promise.resolve(new Response(frames + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
};
