import { createInterface } from 'node:readline';
import { listSessions, resolveLcedaBinary } from '../cli/lceda.ts';
import { collectProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import { executeScan } from '../application/scan.ts';
import { executePlanFix } from '../application/planFix.ts';
import { WorkflowStore } from '../security/approval.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * MCP tools exposed by OhmWatch V0.6.1:
 * - Never exposes `approve` (human approval must occur via an independent CLI/UI channel).
 * - Does not register `apply` in default read-only MCP mode where OS-level approval isolation
 *   cannot be guaranteed.
 * - Legacy `ohmwatch_fix` is not registered and explicitly returns MIGRATION_REQUIRED if called.
 */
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
      'Run OhmWatch deterministic electrical safety, cross-datasheet pin/thermal constraints, and JLCPCB DFM/DRC audit on a trusted .eprj3 project directory (read-only) or active EasyEDA session.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Optional path to a trusted .eprj3 directory or manifest file. Omit to scan active GUI session.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_explain',
    description: 'Retrieve structured evidence and remediation guidance for a specific findingId from a persisted scanId.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Scan identifier returned by ohmwatch_scan.' },
        findingId: { type: 'string', description: 'Finding identifier inside the scan.' },
      },
      required: ['scanId', 'findingId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_plan_fix',
    description:
      'Deterministically generate a frozen FixPlan (assign_designator only; all electrical/PCB items are manualSuggestions) awaiting independent human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Persisted scanId to plan from.' },
      },
      required: ['scanId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_get_plan',
    description: 'Inspect a frozen FixPlan and its current approval status (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan identifier returned by ohmwatch_plan_fix.' },
      },
      required: ['planId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_verify',
    description: 'Retrieve the independent verification result for a completed or incomplete runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier returned by approved apply.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ohmwatch_report',
    description: 'Retrieve a summary report for a persisted runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier to summarize.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
];

function parseToolArgs(raw: unknown, allowed: string[], toolName: string): Record<string, unknown> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid arguments for ${toolName}: expected a JSON object.`);
  }
  const args = raw as Record<string, unknown>;
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new Error(`Invalid argument "${key}" for ${toolName}. Allowed arguments: ${allowed.join(', ') || '(none)'}`);
    }
  }
  return args;
}

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return val.trim();
}

const SUPPORTED_MCP_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

export async function handleMcpRequest(
  req: JsonRpcRequest,
  toolVersion: string,
  store?: WorkflowStore,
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
      return { jsonrpc: '2.0', id: req.id, result: { tools: MCP_TOOLS } };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');

      if (name === 'ohmwatch_doctor') {
        parseToolArgs(req.params?.arguments, [], name);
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
        const args = parseToolArgs(req.params?.arguments, ['projectPath'], name);
        if (args.projectPath !== undefined && (typeof args.projectPath !== 'string' || !args.projectPath.trim())) {
          throw new Error('projectPath must be a non-empty string when provided');
        }
        const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';
        if (projectPath) {
          const scan = await executeScan({ projectPath, store: wfStore });
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      scanId: scan.scanId,
                      projectId: scan.projectId,
                      sourceHash: scan.sourceHash,
                      componentCount: scan.snapshot.components.length,
                      netCount: scan.snapshot.nets.length,
                      pcbDrcState: scan.snapshot.pcbDrcState,
                      findingCount: scan.findings.length,
                      findings: scan.findings,
                    },
                    null,
                    2,
                  ),
                },
              ],
            },
          };
        }

        const alive = await listSessions(true);
        if (alive.length === 0) {
          throw new Error('No active EasyEDA session found; pass projectPath for headless .eprj3 scan.');
        }
        const snapshot = await collectProjectSnapshot(alive[0].sessionId);
        const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot);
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
                    coverage,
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

      if (name === 'ohmwatch_explain') {
        const args = parseToolArgs(req.params?.arguments, ['scanId', 'findingId'], name);
        const scanId = requireNonEmptyString(args, 'scanId');
        const findingId = requireNonEmptyString(args, 'findingId');
        const scan = wfStore.getScan(scanId);
        if (!scan) throw new Error(`Scan not found: ${scanId}`);
        const finding = scan.findings.find((f) => f.findingId === findingId);
        if (!finding) throw new Error(`Finding not found: ${findingId} in scan ${scanId}`);
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ scanId, finding }, null, 2) }],
          },
        };
      }

      if (name === 'ohmwatch_plan_fix') {
        const args = parseToolArgs(req.params?.arguments, ['scanId'], name);
        const scanId = requireNonEmptyString(args, 'scanId');
        const plan = await executePlanFix({ scanId, store: wfStore });
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(plan, null, 2) }],
          },
        };
      }

      if (name === 'ohmwatch_get_plan') {
        const args = parseToolArgs(req.params?.arguments, ['planId'], name);
        const planId = requireNonEmptyString(args, 'planId');
        const plan = wfStore.getPlan(planId);
        if (!plan) throw new Error(`Plan not found: ${planId}`);
        const approval = wfStore.getApproval(planId);
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    plan,
                    approvalStatus: approval
                      ? {
                          decision: approval.decision,
                          expiresAt: approval.expiresAt,
                          consumed: Boolean(approval.consumedAt),
                        }
                      : { decision: 'PENDING' },
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        };
      }

      if (name === 'ohmwatch_verify' || name === 'ohmwatch_report') {
        const args = parseToolArgs(req.params?.arguments, ['runId'], name);
        const runId = requireNonEmptyString(args, 'runId');
        const run = wfStore.getRun(runId);
        if (!run) throw new Error(`Run not found: ${runId}`);
        const payload = name === 'ohmwatch_verify' ? { runId, state: run.state, verifyResult: run.verifyResult } : run;
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          },
        };
      }

      if (name === 'ohmwatch_fix') {
        const args = parseToolArgs(req.params?.arguments, ['projectPath'], name);
        requireNonEmptyString(args, 'projectPath');
        throw new Error(
          'MIGRATION_REQUIRED: ohmwatch_fix is disabled in V0.6.1. Use ohmwatch_scan -> ohmwatch_plan_fix, then approve and apply via trusted human CLI.',
        );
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
