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

export type McpContextOverrides = Partial<Omit<ToolExecutionContext, 'channel' | 'store'>>;

/**
 * MCP JSON-RPC request handler backed by the unified Tool Registry (MCP Adapter):
 * - Exposes only descriptors with exposure `'mcp' | 'both'` (`MCP_TOOL_DEFINITIONS`).
 * - Never exposes `approve`, `apply`, `shell`, or `exec`.
 * - Preserves `ohmwatch_verify({ runId })` semantics and adds `ohmwatch_validate_findings({ scanId, findings })`.
 * - Preserves `ohmwatch_scan` live-session branch when `projectPath` is omitted.
 */
export async function handleMcpRequest(
  req: JsonRpcRequest,
  toolVersion: string,
  store?: WorkflowStore,
  ctxOverrides?: McpContextOverrides,
): Promise<Record<string, unknown> | null> {
  if (
    req.method === 'notifications/initialized' ||
    req.method === 'notifications/cancelled' ||
    req.id === undefined
  ) {
    return null;
  }

  const wfStore = store ?? new WorkflowStore();

  try {
    if (req.method === 'initialize') {
      const requestedVersion =
        typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion.trim() : '';
      const negotiatedVersion = SUPPORTED_MCP_PROTOCOLS.has(requestedVersion)
        ? requestedVersion
        : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'ohmwatch', version: toolVersion },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id: req.id, result: {} };
    }

    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id: req.id, result: { tools: MCP_TOOL_DEFINITIONS } };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      const outcome = await dispatchMcpTool(name, req.params?.arguments, {
        store: wfStore,
        ...ctxOverrides,
      });

      if (!outcome.ok) {
        const errMessage = outcome.error?.message || `Tool call failed: ${name}`;
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errMessage }],
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome.output, null, 2) }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      },
    };
  }
}

export async function startMcpStdioServer(toolVersion: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await handleMcpRequest(req, toolVersion);
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + '\n');
      }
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
