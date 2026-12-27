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

// Keep the HTTP routes, scan cache and persistence real. Replace only external work.
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/ui/server/index.ts')) return next(specifier, context);
    let replacement;
    if (specifier.endsWith('/dualEngineReview.ts')) {
      replacement = `
        export async function runDualEngineHardwareReview(snapshot, options) {
          if (options.modelIdForCache.endsWith(':paused')) {
            process.send('review-started');
            await new Promise(resolve => process.once('message', resolve));
          }
          return { aiFindings: [], aiRejectedFindings: [], aiVerifiedFindings: [],
            aiSupportedRisks: [], aiHypotheses: [], crossReviewNotes: [], toolCalls: [],
            warnings: [], telemetry: { aiComplete: false } };
        }
      `;
    } else if (specifier.endsWith('/datasheetCompiler.ts')) {
      replacement = `
        export * from '${new URL(specifier, context.parentURL).href}';
        export async function autoResolveGapsViaLcedaCli() { return { resolved: [], unresolved: [] }; }
        export async function compileDatasheetDeterministic() { return { pdfMeta: { sha256: 'fixture' } }; }
      `;
    } else return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(replacement) };
  },
});
