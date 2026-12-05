import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { ToolDefinition } from '../llm/provider.ts';
import { WorkflowStore } from '../security/approval.ts';
import { executeScan } from '../application/scan.ts';
import { executePlanFix } from '../application/planFix.ts';

export interface AgentToolContext {
  store: WorkflowStore;
  allowedRoots?: string[];
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export interface ToolExecutionOutcome {
  ok: boolean;
  rejected: boolean;
  output: unknown;
  scanId?: string;
  planId?: string;
}

/**
 * Strict whitelist of read-only and planning tools exposed to the bounded Agent.
 * - NEVER registers arbitrary shell, code execution, `approve`, or unapproved write tools.
 * - Models cannot register new tools or escalate permissions.
 */
export const AGENT_TOOL_DEFINITIONS: readonly ToolDefinition[] = Object.freeze([
  {
    name: 'scan',
    description: 'Run deterministic read-only audit on a trusted .eprj3 project directory.',
    parameters: {
      type: 'object',
      properties: { projectPath: { type: 'string' } },
      required: ['projectPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'explain',
    description: 'Inspect structured evidence for a specific findingId inside a scanId.',
    parameters: {
      type: 'object',
      properties: { scanId: { type: 'string' }, findingId: { type: 'string' } },
      required: ['scanId', 'findingId'],
      additionalProperties: false,
    },
  },
  {
    name: 'plan_fix',
    description: 'Build a frozen deterministic FixPlan (assign_designator only) awaiting human approval.',
    parameters: {
      type: 'object',
      properties: { scanId: { type: 'string' } },
      required: ['scanId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_plan',
    description: 'Read a persisted FixPlan and its current approval status.',
    parameters: {
      type: 'object',
      properties: { planId: { type: 'string' } },
      required: ['planId'],
      additionalProperties: false,
    },
  },
  {
    name: 'verify',
    description: 'Read independent verification status for a runId.',
    parameters: {
      type: 'object',
      properties: { runId: { type: 'string' } },
      required: ['runId'],
      additionalProperties: false,
    },
  },
]);

function assertExactKeys(args: Record<string, unknown>, required: string[]): void {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  const allowed = new Set(required);
  for (const k of Object.keys(args)) {
    if (!allowed.has(k)) {
      throw new Error(`Unexpected tool argument: "${k}".`);
    }
  }
  for (const req of required) {
    if (typeof args[req] !== 'string' || !(args[req] as string).trim()) {
      throw new Error(`Missing or invalid non-empty string argument: "${req}".`);
    }
  }
}

export async function dispatchWhitelistedTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<ToolExecutionOutcome> {
  try {
    if (toolName === 'scan') {
      assertExactKeys(args, ['projectPath']);
      const scan = await executeScan({
        projectPath: (args.projectPath as string).trim(),
        store: ctx.store,
        allowedRoots: ctx.allowedRoots,
        snapshotProvider: ctx.snapshotProvider,
      });
      return {
        ok: true,
        rejected: false,
        scanId: scan.scanId,
        output: {
          scanId: scan.scanId,
          projectId: scan.projectId,
          sourceHash: scan.sourceHash,
          findingCount: scan.findings.length,
          findings: scan.findings.map((f) => ({
            findingId: f.findingId,
            ruleId: f.ruleId,
            severity: f.severity,
            title: f.title,
            autoFixable: f.autoFixable,
          })),
        },
      };
    }

    if (toolName === 'explain') {
      assertExactKeys(args, ['scanId', 'findingId']);
      const scan = ctx.store.getScan((args.scanId as string).trim());
      if (!scan) throw new Error(`Scan not found: ${args.scanId}`);
      const finding = scan.findings.find((f) => f.findingId === (args.findingId as string).trim());
      if (!finding) throw new Error(`Finding not found: ${args.findingId}`);
      return { ok: true, rejected: false, output: finding };
    }

    if (toolName === 'plan_fix') {
      assertExactKeys(args, ['scanId']);
      const plan = await executePlanFix({
        scanId: (args.scanId as string).trim(),
        store: ctx.store,
      });
      return {
        ok: true,
        rejected: false,
        planId: plan.planId,
        output: {
          planId: plan.planId,
          planHash: plan.planHash,
          operationCount: plan.operations.length,
          operations: plan.operations,
          manualSuggestions: plan.manualSuggestions,
          nextStep: 'AWAITING_HUMAN_APPROVAL',
        },
      };
    }

    if (toolName === 'get_plan') {
      assertExactKeys(args, ['planId']);
      const plan = ctx.store.getPlan((args.planId as string).trim());
      if (!plan) throw new Error(`Plan not found: ${args.planId}`);
      const approval = ctx.store.getApproval(plan.planId);
      return {
        ok: true,
        rejected: false,
        planId: plan.planId,
        output: { plan, approvalDecision: approval?.decision ?? 'PENDING' },
      };
    }

    if (toolName === 'verify') {
      assertExactKeys(args, ['runId']);
      const run = ctx.store.getRun((args.runId as string).trim());
      if (!run) throw new Error(`Run not found: ${args.runId}`);
      return { ok: true, rejected: false, output: { runId: run.runId, state: run.state, verifyResult: run.verifyResult } };
    }

    return {
      ok: false,
      rejected: true,
      output: { error: `FORBIDDEN_OR_UNKNOWN_TOOL: "${toolName}" is not in the agent whitelist.` },
    };
  } catch (err) {
    return {
      ok: false,
      rejected: true,
      output: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
