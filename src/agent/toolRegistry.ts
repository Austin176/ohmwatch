import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import { executePlanFix } from '../application/planFix.ts';
import { executeScan } from '../application/scan.ts';
import { listSessions, resolveLcedaBinary } from '../cli/lceda.ts';
import { collectProjectSnapshot, type ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { deduplicateSemanticFindings } from '../evidence/deduplicator.ts';
import { MAX_FINDINGS_PER_RESPONSE } from '../evidence/schema.ts';
import { validateSemanticCandidates } from '../evidence/validator.ts';
import type { ToolDefinition } from '../llm/provider.ts';
import { WorkflowStore } from '../security/approval.ts';
import {
  assertDescriptorSafe,
  defaultToolErrorMapper,
  evaluateToolCallPolicy,
  recordToolAudit,
} from './policy.ts';
import type {
  ToolChannel,
  ToolDescriptor,
  ToolDispatchOutcome,
  ToolExecutionContext,
  ToolJsonSchema,
} from './types.ts';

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
  errorCode?: string;
  durationMs?: number;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
}

const BUILTIN_TOOL_DESCRIPTORS: readonly ToolDescriptor[] = [
  {
    name: 'doctor',
    mcpName: 'ohmwatch_doctor',
    description: 'Check EasyEDA Pro (嘉立创EDA专业版) CLI binary path and list active editor sessions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissions: ['read:eda_session'],
    exposure: 'mcp',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (_args, ctx) => {
      const resolveBin = ctx.resolveLcedaBinaryFn ?? resolveLcedaBinary;
      const listSess = ctx.listSessionsFn ?? listSessions;
      const bin = resolveBin();
      const sessions = await listSess(true);
      return {
        output: { bin, activeSessions: sessions },
        auditSummary: { activeSessionCount: sessions.length },
      };
    },
  },
  {
    name: 'scan',
    agentName: 'scan',
    mcpName: 'ohmwatch_scan',
    description:
      'Run OhmWatch deterministic electrical safety, cross-datasheet pin/thermal constraints, and JLCPCB DFM/DRC audit on a trusted .eprj3 project directory (read-only) or active EasyEDA session (MCP only).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Path to a trusted .eprj3 directory or manifest file.',
        },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    agentInputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Path to a trusted .eprj3 directory or manifest file.',
        },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    mcpInputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: 'Optional path to a trusted .eprj3 directory or manifest file. Omit to scan active GUI session.',
        },
      },
      additionalProperties: false,
    },
    permissions: ['read:project', 'read:eda_session'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';

      if (projectPath) {
        const scan = await executeScan({
          projectPath,
          store: ctx.store,
          allowedRoots: ctx.allowedRoots,
          snapshotProvider: ctx.snapshotProvider,
        });

        if (ctx.channel === 'agent') {
          return {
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
            auditSummary: { mode: 'eprj3', findingCount: scan.findings.length },
          };
        }

        return {
          scanId: scan.scanId,
          output: {
            scanId: scan.scanId,
            projectId: scan.projectId,
            sourceHash: scan.sourceHash,
            componentCount: scan.snapshot.components.length,
            netCount: scan.snapshot.nets.length,
            pcbDrcState: scan.snapshot.pcbDrcState,
            findingCount: scan.findings.length,
            findings: scan.findings,
          },
          auditSummary: { mode: 'eprj3', findingCount: scan.findings.length },
        };
      }

      // Live-session branch (MCP only — Agent schema requires projectPath)
      const listSess = ctx.listSessionsFn ?? listSessions;
      const collectLive = ctx.collectLiveSnapshotFn ?? collectProjectSnapshot;
      const alive = await listSess(true);
      if (alive.length === 0) {
        throw new Error('No active EasyEDA session found; pass projectPath for headless .eprj3 scan.');
      }
      const snapshot = await collectLive(alive[0].sessionId);
      const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot);
      return {
        output: {
          projectName: snapshot.projectName,
          componentCount: snapshot.components.length,
          netCount: snapshot.nets.length,
          pcbDrcState: snapshot.pcbDrcState,
          coverage,
          findingCount: findings.length,
          findings,
        },
        auditSummary: { mode: 'live-session', findingCount: findings.length },
      };
    },
  },
  {
    name: 'explain',
    agentName: 'explain',
    mcpName: 'ohmwatch_explain',
    description: 'Retrieve structured evidence and remediation guidance for a specific findingId from a persisted scanId.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Scan identifier returned by scan.' },
        findingId: { type: 'string', description: 'Finding identifier inside the scan.' },
      },
      required: ['scanId', 'findingId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim();
      const findingId = (args.findingId as string).trim();
      const scan = ctx.store.getScan(scanId);
      if (!scan) throw new Error(`Scan not found: ${scanId}`);
      const finding = scan.findings.find((f) => f.findingId === findingId);
      if (!finding) throw new Error(`Finding not found: ${findingId} in scan ${scanId}`);
      return {
        scanId,
        output: ctx.channel === 'agent' ? finding : { scanId, finding },
        auditSummary: { findingId, ruleId: finding.ruleId },
      };
    },
  },
  {
    name: 'plan_fix',
    agentName: 'plan_fix',
    mcpName: 'ohmwatch_plan_fix',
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
    permissions: ['read:state', 'write:plan'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim();
      const plan = await executePlanFix({ scanId, store: ctx.store });
      if (ctx.channel === 'agent') {
        return {
          scanId,
          planId: plan.planId,
          output: {
            planId: plan.planId,
            planHash: plan.planHash,
            operationCount: plan.operations.length,
            operations: plan.operations,
            manualSuggestions: plan.manualSuggestions,
            nextStep: 'AWAITING_HUMAN_APPROVAL',
          },
          auditSummary: { operationCount: plan.operations.length },
        };
      }
      return {
        scanId,
        planId: plan.planId,
        output: plan,
        auditSummary: { operationCount: plan.operations.length },
      };
    },
  },
  {
    name: 'get_plan',
    agentName: 'get_plan',
    mcpName: 'ohmwatch_get_plan',
    description: 'Inspect a frozen FixPlan and its current approval status (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Plan identifier returned by plan_fix.' },
      },
      required: ['planId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const planId = (args.planId as string).trim();
      const plan = ctx.store.getPlan(planId);
      if (!plan) throw new Error(`Plan not found: ${planId}`);
      const approval = ctx.store.getApproval(planId);
      if (ctx.channel === 'agent') {
        return {
          planId: plan.planId,
          output: { plan, approvalDecision: approval?.decision ?? 'PENDING' },
          auditSummary: { approvalDecision: approval?.decision ?? 'PENDING' },
        };
      }
      return {
        planId: plan.planId,
        output: {
          plan,
          approvalStatus: approval
            ? {
                decision: approval.decision,
                expiresAt: approval.expiresAt,
                consumed: Boolean(approval.consumedAt),
              }
            : { decision: 'PENDING' },
        },
        auditSummary: { approvalDecision: approval?.decision ?? 'PENDING' },
      };
    },
  },
  {
    name: 'verify',
    agentName: 'verify',
    mcpName: 'ohmwatch_verify',
    description: 'Retrieve the independent verification result for a completed or incomplete runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier returned by approved apply.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      return {
        output: { runId: run.runId, state: run.state, verifyResult: run.verifyResult },
        auditSummary: { runId: run.runId, state: run.state },
      };
    },
  },
  {
    name: 'validate_findings',
    agentName: 'validate_findings',
    mcpName: 'ohmwatch_validate_findings',
    description:
      'Validate candidate AI findings (designators, pins, connected nets, datasheet refs) against a persisted scanId without triggering a rescan.',
    inputSchema: {
      type: 'object',
      properties: {
        scanId: { type: 'string', description: 'Persisted scanId whose snapshot is used for evidence validation.' },
        findings: {
          type: 'array',
          description: 'Array of candidate finding objects (0..32) to validate against the persisted scan.',
          minItems: 0,
          maxItems: MAX_FINDINGS_PER_RESPONSE,
          items: {
            type: 'object',
            properties: {
              ruleId: { type: 'string' },
              category: { type: 'string', enum: ['electrical', 'protocol', 'derating', 'dfm'] },
              severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
              title: { type: 'string' },
              designators: { type: 'array', minItems: 1, items: { type: 'string' } },
              nets: { type: 'array', items: { type: 'string' } },
              evidence: { type: 'string' },
              suggestion: { type: 'string' },
              document: {
                type: 'object',
                properties: {
                  partNumber: { type: 'string' },
                  revision: { type: 'string' },
                  url: { type: 'string' },
                  section: { type: 'string' },
                  parameter: { type: 'string' },
                },
                required: ['partNumber', 'section'],
                additionalProperties: false,
              },
            },
            required: ['title', 'evidence', 'designators'],
            additionalProperties: false,
          },
        },
      },
      required: ['scanId', 'findings'],
      additionalProperties: false,
    },
    permissions: ['read:state', 'validate:findings'],
    exposure: 'both',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const scanId = (args.scanId as string).trim();
      const rawFindings = args.findings as unknown[];
      const scan = ctx.store.getScan(scanId);
      if (!scan) throw new Error(`Scan not found: ${scanId}`);

      const { validFindings, invalidCount, unrelatedNetDroppedCount } = validateSemanticCandidates(
        rawFindings,
        scan.snapshot,
      );
      const { uniqueFindings, duplicateDroppedCount } = deduplicateSemanticFindings(
        validFindings,
        scan.findings,
      );

      return {
        scanId,
        output: {
          scanId,
          rawItemCount: rawFindings.length,
          validatedCount: uniqueFindings.length,
          hallucinationDroppedCount: invalidCount,
          unrelatedNetDroppedCount,
          duplicateDroppedCount,
          findings: uniqueFindings,
        },
        auditSummary: {
          rawItemCount: rawFindings.length,
          validatedCount: uniqueFindings.length,
          hallucinationDroppedCount: invalidCount,
          unrelatedNetDroppedCount,
          duplicateDroppedCount,
        },
      };
    },
  },
  {
    name: 'report',
    mcpName: 'ohmwatch_report',
    description: 'Retrieve a summary report for a persisted runId.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier to summarize.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    permissions: ['read:state'],
    exposure: 'mcp',
    readonlyProject: true,
    errorMapping: defaultToolErrorMapper,
    executionHandler: async (args, ctx) => {
      const runId = (args.runId as string).trim();
      const run = ctx.store.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      return {
        output: run,
        auditSummary: { runId: run.runId, state: run.state },
      };
    },
  },
];

function deepFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  const copy = (Array.isArray(value) ? value.map((v) => deepFreezeJson(v)) : Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepFreezeJson(v)]),
  )) as T;
  return Object.freeze(copy);
}

function freezeDescriptor(descriptor: ToolDescriptor): ToolDescriptor {
  return Object.freeze({
    name: descriptor.name,
    ...(descriptor.agentName !== undefined ? { agentName: descriptor.agentName } : {}),
    ...(descriptor.mcpName !== undefined ? { mcpName: descriptor.mcpName } : {}),
    description: descriptor.description,
    inputSchema: deepFreezeJson(descriptor.inputSchema),
    ...(descriptor.agentInputSchema ? { agentInputSchema: deepFreezeJson(descriptor.agentInputSchema) } : {}),
    ...(descriptor.mcpInputSchema ? { mcpInputSchema: deepFreezeJson(descriptor.mcpInputSchema) } : {}),
    permissions: Object.freeze([...descriptor.permissions]),
    exposure: descriptor.exposure,
    readonlyProject: descriptor.readonlyProject,
    executionHandler: descriptor.executionHandler,
    errorMapping: descriptor.errorMapping,
  });
}

export class UnifiedToolRegistry {
  private readonly descriptors: ToolDescriptor[] = [];
  private readonly byCanonicalName = new Map<string, ToolDescriptor>();
  private readonly byAgentName = new Map<string, ToolDescriptor>();
  private readonly byMcpName = new Map<string, ToolDescriptor>();
  private readonly ownerByAnyName = new Map<string, string>();
  private sealed = false;

  constructor(initial: readonly ToolDescriptor[] = []) {
    for (const d of initial) {
      this.register(d);
    }
  }

  seal(): void {
    this.sealed = true;
  }

  isSealed(): boolean {
    return this.sealed;
  }

  register(descriptor: ToolDescriptor): void {
    if (this.sealed) {
      throw new Error(
        `Registry error [REGISTRY_SEALED]: cannot register tool "${descriptor.name}" on a sealed registry.`,
      );
    }
    assertDescriptorSafe(descriptor);

    const canonicalKey = descriptor.name.trim();
    const agentKey = (descriptor.agentName ?? descriptor.name).trim();
    const mcpKey = (descriptor.mcpName ?? `ohmwatch_${descriptor.name}`).trim();

    if (this.byCanonicalName.has(canonicalKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: canonical tool name "${canonicalKey}" is already registered.`,
      );
    }
    if (this.byAgentName.has(agentKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: agent tool name "${agentKey}" is already registered.`,
      );
    }
    if (this.byMcpName.has(mcpKey)) {
      throw new Error(
        `Registry error [DUPLICATE_TOOL_NAME]: mcp tool name "${mcpKey}" is already registered.`,
      );
    }

    // Check cross-entrypoint name collisions against all previously registered descriptors
    const candidateNames = new Set([canonicalKey, agentKey, mcpKey]);
    for (const candidate of candidateNames) {
      const existingOwner = this.ownerByAnyName.get(candidate);
      if (existingOwner) {
        throw new Error(
          `Registry error [CROSS_ENTRYPOINT_CONFLICT]: name "${candidate}" conflicts with already registered tool "${existingOwner}".`,
        );
      }
    }

    const frozen = freezeDescriptor(descriptor);
    this.descriptors.push(frozen);
    this.byCanonicalName.set(canonicalKey, frozen);
    this.byAgentName.set(agentKey, frozen);
    this.byMcpName.set(mcpKey, frozen);
    for (const candidate of candidateNames) {
      this.ownerByAnyName.set(candidate, canonicalKey);
    }
  }

  listDescriptors(): readonly ToolDescriptor[] {
    return Object.freeze([...this.descriptors]);
  }

  listForAgent(): readonly ToolDefinition[] {
    return Object.freeze(
      this.descriptors
        .filter((d) => d.exposure === 'agent' || d.exposure === 'both')
        .map((d) => ({
          name: d.agentName ?? d.name,
          description: d.description,
          parameters: (d.agentInputSchema ?? d.inputSchema) as unknown as Record<string, unknown>,
        })),
    );
  }

  listForMcp(): readonly McpToolDefinition[] {
    return Object.freeze(
      this.descriptors
        .filter((d) => d.exposure === 'mcp' || d.exposure === 'both')
        .map((d) => ({
          name: d.mcpName ?? `ohmwatch_${d.name}`,
          description: d.description,
          inputSchema: d.mcpInputSchema ?? d.inputSchema,
        })),
    );
  }

  resolve(
    channel: ToolChannel,
    rawToolName: string,
  ): { descriptor?: ToolDescriptor; schema?: ToolJsonSchema } {
    const desc =
      channel === 'agent'
        ? this.byAgentName.get(rawToolName) ?? this.byMcpName.get(rawToolName)
        : this.byMcpName.get(rawToolName) ?? this.byAgentName.get(rawToolName);
    if (!desc) return {};
    // Do not allow invoking an MCP-prefixed name through the agent channel unless it matches agentName
    if (channel === 'agent' && (desc.agentName ?? desc.name) !== rawToolName && desc.exposure !== 'mcp') {
      return {};
    }
    if (channel === 'mcp' && (desc.mcpName ?? `ohmwatch_${desc.name}`) !== rawToolName && desc.exposure !== 'agent') {
      return {};
    }
    const schema =
      channel === 'agent'
        ? desc.agentInputSchema ?? desc.inputSchema
        : desc.mcpInputSchema ?? desc.inputSchema;
    return { descriptor: desc, schema };
  }

  async dispatch(
    channel: ToolChannel,
    rawToolName: string,
    rawArgs: unknown,
    ctx: Omit<ToolExecutionContext, 'channel'>,
  ): Promise<ToolDispatchOutcome> {
    const t0 = Date.now();
    const { descriptor, schema } = this.resolve(channel, rawToolName);

    const decision = evaluateToolCallPolicy({
      channel,
      rawToolName,
      descriptor,
      schema,
      args: rawArgs,
    });

    if (!decision.allowed) {
      const durationMs = Date.now() - t0;
      const errObj = {
        code: decision.code ?? 'POLICY_VIOLATION',
        message: decision.reason ?? 'Tool call rejected by policy.',
        toolName: rawToolName,
      };
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: false,
        rejected: true,
        durationMs,
        errorCode: errObj.code,
      });
      return {
        ok: false,
        rejected: true,
        error: errObj,
        output: { error: errObj.message, errorCode: errObj.code },
        durationMs,
      };
    }

    try {
      const normalizedArgs =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const res = await descriptor!.executionHandler(normalizedArgs, { ...ctx, channel });
      const durationMs = Date.now() - t0;
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: true,
        rejected: false,
        durationMs,
        scanId: res.scanId,
        planId: res.planId,
        summary: res.auditSummary,
      });
      return {
        ok: true,
        rejected: false,
        output: res.output,
        scanId: res.scanId,
        planId: res.planId,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const mapped = descriptor!.errorMapping(err, rawToolName);
      // Handler runtime exception is recorded as ERROR (not REJECTED, which is reserved for policy/schema/auth denials)
      recordToolAudit(ctx.store, {
        channel,
        toolName: rawToolName,
        ok: false,
        rejected: false,
        durationMs,
        errorCode: mapped.code,
      });
      return {
        ok: false,
        rejected: false,
        error: mapped,
        output: { error: mapped.message, errorCode: mapped.code },
        durationMs,
      };
    }
  }
}

/**
 * Static built-in tool registry, sealed immediately after construction so exported
 * `AGENT_TOOL_DEFINITIONS` and `MCP_TOOL_DEFINITIONS` can never drift from dispatch state.
 */
export const DEFAULT_TOOL_REGISTRY = new UnifiedToolRegistry(BUILTIN_TOOL_DESCRIPTORS);
DEFAULT_TOOL_REGISTRY.seal();

/**
 * Strict whitelist of read-only and planning tools exposed to the bounded Agent.
 * Derived directly from DEFAULT_TOOL_REGISTRY (exposure: 'agent' | 'both').
 */
export const AGENT_TOOL_DEFINITIONS: readonly ToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForAgent();

/**
 * MCP tools exposed by OhmWatch (exposure: 'mcp' | 'both').
 * Derived directly from DEFAULT_TOOL_REGISTRY.
 */
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = DEFAULT_TOOL_REGISTRY.listForMcp();

export async function dispatchWhitelistedTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<ToolExecutionOutcome> {
  const res = await DEFAULT_TOOL_REGISTRY.dispatch('agent', toolName, args, {
    store: ctx.store,
    allowedRoots: ctx.allowedRoots,
    snapshotProvider: ctx.snapshotProvider,
  });
  return {
    ok: res.ok,
    rejected: res.rejected,
    output: res.output,
    scanId: res.scanId,
    planId: res.planId,
    errorCode: res.error?.code,
    durationMs: res.durationMs,
  };
}

export async function dispatchMcpTool(
  toolName: string,
  args: unknown,
  ctx: Omit<ToolExecutionContext, 'channel'>,
): Promise<ToolDispatchOutcome> {
  return DEFAULT_TOOL_REGISTRY.dispatch('mcp', toolName, args, ctx);
}
