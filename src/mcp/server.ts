// SPDX-License-Identifier: AGPL-3.0-only
import { createInterface } from 'node:readline';
import { dispatchMcpTool, MCP_TOOL_DEFINITIONS } from '../agent/toolRegistry.ts';
import type { ToolExecutionContext } from '../agent/types.ts';
import { WorkflowStore } from '../security/approval.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const SUPPORTED_MCP_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const IGNORED_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled']);

export type McpContextOverrides = Partial<Omit<ToolExecutionContext, 'channel' | 'store'>>;

const ok = (id: JsonRpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const toolErr = (id: JsonRpcRequest['id'], text: string) =>
  ok(id, { isError: true, content: [{ type: 'text', text }] });

export async function handleMcpRequest(
  req: JsonRpcRequest,
  toolVersion: string,
  store?: WorkflowStore,
  ctxOverrides?: McpContextOverrides,
): Promise<Record<string, unknown> | null> {
  if (IGNORED_NOTIFICATIONS.has(req.method) || req.id === undefined) return null;
  const wfStore = store ?? new WorkflowStore();

  try {
    if (req.method === 'initialize') {
      const requested = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion.trim() : '';
      return ok(req.id, {
        protocolVersion: SUPPORTED_MCP_PROTOCOLS.has(requested) ? requested : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'ohmwatch', version: toolVersion },
      });
    }
    if (req.method === 'ping') return ok(req.id, {});
    if (req.method === 'tools/list') return ok(req.id, { tools: MCP_TOOL_DEFINITIONS });
    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      const outcome = await dispatchMcpTool(name, req.params?.arguments, { store: wfStore, ...ctxOverrides });
      if (!outcome.ok) return toolErr(req.id, outcome.error?.message || `Tool call failed: ${name}`);
      return ok(req.id, { content: [{ type: 'text', text: JSON.stringify(outcome.output, null, 2) }] });
    }
    return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } };
  } catch (err) {
    return toolErr(req.id, err instanceof Error ? err.message : String(err));
  }
}

export async function startMcpStdioServer(toolVersion: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      const resp = await handleMcpRequest(JSON.parse(trimmed) as JsonRpcRequest, toolVersion);
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        }) + '\n',
      );
    }
  }
}
