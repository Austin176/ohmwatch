import { createInterface } from 'node:readline';
import { listSessions, resolveLcedaBinary } from '../cli/lceda.ts';
import { collectSnapshotFromEprj3 } from '../collector/eprj3Loader.ts';
import { collectProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runDeterministicAudit } from '../analyzer/rules.ts';
import { runAutoFixClosedLoop } from '../fixer/autoFixer.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'ohmwatch_doctor',
    description: 'Check EasyEDA Pro (嘉立创EDA专业版) CLI binary path and list active editor sessions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_scan',
    description:
      'Run OhmWatch deterministic electrical safety, cross-datasheet pin/thermal constraints, and JLCPCB DFM/DRC audit on a .eprj3 project directory (read-only headless mode) or the active EasyEDA session.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Optional path to a .eprj3 directory or .eprj3 manifest file. Omit to scan active GUI session.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_fix',
    description:
      'Execute surgical CLI auto-fixes on a newly created isolated copy (original .eprj3 is strictly read-only and SHA-256 verified) and re-verify via independent scan.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Path to the .eprj3 project directory or .eprj3 file to repair into a new isolated copy.',
        },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
  },
];

function assertAllowedKeys(args: Record<string, unknown>, allowed: string[], toolName: string): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new Error(`Invalid argument "${key}" for ${toolName}. Allowed arguments: ${allowed.join(', ') || '(none)'}`);
    }
  }
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  toolVersion: string,
): Promise<Record<string, unknown> | null> {
  if (req.method === 'notifications/initialized' || req.id === undefined) {
    return null;
  }

  try {
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ohmwatch', version: toolVersion },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id: req.id, result: {} };
    }

    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id: req.id, result: { tools: MCP_TOOLS } };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

      if (name === 'ohmwatch_doctor') {
        assertAllowedKeys(args, [], name);
        const bin = resolveLcedaBinary();
        const sessions = await listSessions(true);
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ bin, activeSessions: sessions }, null, 2) }],
          },
        };
      }

      if (name === 'ohmwatch_scan') {
        assertAllowedKeys(args, ['projectPath'], name);
        if (args.projectPath !== undefined && (typeof args.projectPath !== 'string' || !args.projectPath.trim())) {
          throw new Error('projectPath must be a non-empty string when provided');
        }
        const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';
        let snapshot;
        if (projectPath) {
          snapshot = (await collectSnapshotFromEprj3(projectPath)).snapshot;
        } else {
          const alive = await listSessions(true);
          if (alive.length === 0) {
            throw new Error('No active EasyEDA session found; pass projectPath for headless .eprj3 scan.');
          }
          snapshot = await collectProjectSnapshot(alive[0].sessionId);
        }
        const findings = runDeterministicAudit(snapshot);
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    projectName: snapshot.projectName,
                    componentCount: snapshot.components.length,
                    netCount: snapshot.nets.length,
                    pcbDrcState: snapshot.pcbDrcState,
                    findingCount: findings.length,
                    findings,
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        };
      }

      if (name === 'ohmwatch_fix') {
        assertAllowedKeys(args, ['projectPath'], name);
        if (typeof args.projectPath !== 'string' || !args.projectPath.trim()) {
          throw new Error('projectPath must be a non-empty string');
        }
        const res = await runAutoFixClosedLoop({
          projectPath: args.projectPath.trim(),
        });
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          },
        };
      }

      throw new Error(`Unknown MCP tool: ${name}`);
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
