import { toolFailure } from '../mcp/toolFailure.ts';
import { focusDesktop } from './focus.ts';
import { reviewTarget } from './review.ts';
import { validFields } from './frames.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import type { ReviewStage } from '../analyzer/ruleContract.ts';
import {
  defaultToolErrorMapper,
  isLegacyDisabledFixTool,
  isProhibitedToolName,
  recordToolAudit,
  validateArgsAgainstSchema,
} from '../agent/policy.ts';
import { deepFreezePlain, trimString } from '../agent/safeJson.ts';
import { MCP_TOOL_DEFINITIONS, type McpToolDefinition } from '../agent/toolRegistry.ts';
import type { ToolDispatchOutcome, ToolJsonSchema, ToolJsonSchemaProperty } from '../agent/types.ts';
import { renderRevisionDiffMarkdown } from '../diff/markdown.ts';
import { diffRevisionTargets } from '../diff/revisionDiff.ts';
import { trustedPath, trustedProject, trustedScan } from './access.ts';
import {
  createNotAvailableResult,
  getBatch2ReadonlyAdapters,
  type Batch2McpToolName,
  type Batch2ReadonlyAdapters,
  type BomCostdownRequest,
  type BringupPlanRequest,
  type DiffRevisionsRequest,
  type McpReadonlyAdapterContext,
  type WhatIfChangeSpec,
  type WhatIfPreviewRequest,
} from './contracts.ts';

const STAGE_ENUM = ['SCH', 'PCB', 'GBR', 'SYNC'] as const;
const WHATIF_FIELD_ENUM = ['value', 'ratedVoltage', 'partNumber', 'footprint', 'dnp', 'net'] as const;

/** Permanently excluded write/execution tokens that may NEVER appear in MCP tool names. */
export const PERMANENTLY_EXCLUDED_MCP_TOKENS = Object.freeze(['approve', 'apply', 'fix', 'shell', 'exec'] as const);

const schemaObj = (
  properties: Record<string, ToolJsonSchemaProperty>,
  required?: readonly string[],
): ToolJsonSchema =>
  deepFreezePlain({
    type: 'object',
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false,
  });

const DIFF_REVISIONS_SCHEMA = schemaObj(
  {
    basePath: {
      type: 'string',
      description: 'Path to base revision (.epro2, .epro, .eprj3, project directory, or scan report JSON).',
    },
    headPath: {
      type: 'string',
      description: 'Path to head revision (.epro2, .epro, .eprj3, project directory, or scan report JSON).',
    },
    offline: {
      type: 'boolean',
      description: 'Parse projects offline without invoking EasyEDA Pro GUI (default true).',
    },
    policyPath: {
      type: 'string',
      description: 'Optional path to ohmwatch.policy.json applied to both revisions.',
    },
    stages: {
      type: 'array',
      description: 'Optional review stages subset to audit (SCH, PCB, GBR, SYNC).',
      items: { type: 'string', enum: STAGE_ENUM },
      minItems: 1,
      maxItems: 4,
    },
    includeMarkdown: {
      type: 'boolean',
      description: 'When true, include rendered Markdown diff summary alongside structured report.',
    },
  },
  ['basePath', 'headPath'],
);

const BOM_COSTDOWN_SCHEMA = schemaObj({
  scanId: { type: 'string', description: 'Persisted scanId from ohmwatch_scan.' },
  projectPath: { type: 'string', description: 'Optional project path (.eprj3/.epro/.epro2) when scanId is not supplied.' },
  targetUnitPriceCny: { type: 'number', description: 'Optional target per-board BOM budget in CNY.' },
  preferBasicParts: { type: 'boolean', description: 'Prefer JLCPCB/LCSC basic SMT parts when suggesting alternatives.' },
  preferLocalStock: { type: 'boolean', description: 'Prefer in-stock parts only.' },
  maxAlternativesPerPart: { type: 'number', description: 'Maximum candidate alternatives returned per BOM line (1..10).' },
  offline: { type: 'boolean', description: 'Restrict evaluation to local/offline BOM catalogs only (default true).' },
});

const WHATIF_PREVIEW_SCHEMA = schemaObj(
  {
    scanId: { type: 'string', description: 'Persisted scanId from ohmwatch_scan.' },
    projectPath: { type: 'string', description: 'Optional project path (.eprj3/.epro/.epro2) when scanId is not supplied.' },
    changes: {
      type: 'array',
      description: 'Non-destructive hypothetical component or net edits to evaluate in memory.',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['designator', 'field', 'after'],
        properties: {
          designator: { type: 'string', description: 'Target component designator (e.g. R12, C4).' },
          field: { type: 'string', enum: WHATIF_FIELD_ENUM, description: 'Component/pin attribute to simulate.' },
          before: { type: 'string', description: 'Optional expected current value for drift checking.' },
          after: { type: 'string', description: 'Hypothetical new value to simulate (read-only).' },
          pin: { type: 'string', description: 'Pin number or name when field is "net".' },
        },
      },
    },
    stages: {
      type: 'array',
      description: 'Optional review stages subset to re-evaluate (SCH, PCB, GBR, SYNC).',
      items: { type: 'string', enum: STAGE_ENUM },
      minItems: 1,
      maxItems: 4,
    },
    offline: { type: 'boolean', description: 'Run preview completely offline without mutating project files (default true).' },
  },
  ['changes'],
);

const BRINGUP_PLAN_SCHEMA = schemaObj({
  scanId: { type: 'string', description: 'Persisted scanId from ohmwatch_scan.' },
  projectPath: { type: 'string', description: 'Optional project path (.eprj3/.epro/.epro2) when scanId is not supplied.' },
  includeVoltageChecks: { type: 'boolean', description: 'Include staged power-rail continuity & voltage bring-up checklist.' },
  includeCurrentLimits: { type: 'boolean', description: 'Include recommended bench PSU current-limit thresholds.' },
  includeProtocolProbes: { type: 'boolean', description: 'Include I2C/SPI/UART/USB/CAN initial bring-up probe points.' },
  includeMarkdown: { type: 'boolean', description: 'Include rendered Markdown checklist alongside structured JSON.' },
  offline: { type: 'boolean', description: 'Generate plan strictly offline from snapshot/project data (default true).' },
});

const targetFields = { projectPath: { type: 'string' }, scanId: { type: 'string' } } as const;
const portSchema = { type: 'number', minimum: 1024, maximum: 65535, multipleOf: 1 } as const;

export const MCP_BATCH2_TOOL_DEFINITIONS: readonly McpToolDefinition[] = Object.freeze([
  Object.freeze({
    name: 'ohmwatch_diff_revisions',
    description:
      'Read-only structured revision diff between two EasyEDA Pro projects (.epro2/.epro/.eprj3) or OhmWatch JSON reports: components, pin rewiring, nets, PCB geometry, high-risk changes, 5-way findings classification, and waiver linkage.',
    inputSchema: DIFF_REVISIONS_SCHEMA,
  }),
  Object.freeze({
    name: 'ohmwatch_bom_costdown',
    description:
      'Read-only LCSC/JLCPCB SMT basic-library BOM cost-down & non-degrading passive replacement audit. Never mutates project files or fabricates live price/stock.',
    inputSchema: BOM_COSTDOWN_SCHEMA,
  }),
  Object.freeze({
    name: 'ohmwatch_whatif_preview',
    description:
      'Read-only in-memory what-if simulation preview for hypothetical passive value/ratedVoltage or DNP edits without modifying the project or sourceHash.',
    inputSchema: WHATIF_PREVIEW_SCHEMA,
  }),
  Object.freeze({
    name: 'ohmwatch_bringup_plan',
    description:
      'Read-only 3-stage anti-smoke hardware bring-up checklist, rail topology ordering, and safe probe-pad ranking plan. Never mutates project files.',
    inputSchema: BRINGUP_PLAN_SCHEMA,
  }),
]);

const wave3Tools: readonly McpToolDefinition[] = Object.freeze([
  Object.freeze({
    name: 'ohmwatch_fab_readiness_summary',
    description: 'Read-only offline fabrication gate, blockers, basic SMT alternatives and three-stage probes. Supply projectPath or scanId.',
    inputSchema: schemaObj(targetFields),
  }),
  Object.freeze({
    name: 'ohmwatch_build_diagnostic_brief',
    description: 'Read-only local evidence, pins and rail derivations. Supply projectPath or scanId and exactly one findingId, ref or net.',
    inputSchema: schemaObj({ ...targetFields, findingId: { type: 'string' }, ref: { type: 'string' }, net: { type: 'string' } }),
  }),
  Object.freeze({
    name: 'ohmwatch_focus_desktop_target',
    description: 'Focus the local desktop canvas without editing the board. Supply port and ref or net. Use OHMWATCH_DESKTOP_TOKEN or the session token from desktop Model settings. Plain text only, no paths.',
    inputSchema: schemaObj({
      scanId: { type: 'string', description: 'Use the saved desktop session proof. Stale sessions are rejected.' },
      projectUuid: { type: 'string' }, projectProof: { type: 'string' }, boardDigest: { type: 'string' },
      port: portSchema, token: { type: 'string' }, project: { type: 'string' }, projectHint: { type: 'string' }, ref: { type: 'string' }, pin: { type: 'string' },
      net: { type: 'string' }, ruleId: { type: 'string' }, summary: { type: 'string' },
    }, ['port']),
  }),
]);

function assertBatch2ToolsReadonlyAndSafe(tools: readonly McpToolDefinition[]): void {
  const seen = new Set<string>();
  for (const t of tools) {
    const lower = t.name.toLowerCase();
    if (seen.has(lower)) throw new Error(`Registry error [DUPLICATE_TOOL_NAME]: duplicate MCP tool "${t.name}".`);
    seen.add(lower);
    if (isProhibitedToolName(lower) || isLegacyDisabledFixTool(lower)) {
      throw new Error(`Policy error [FORBIDDEN_TOOL]: prohibited MCP tool "${t.name}".`);
    }
    for (const token of PERMANENTLY_EXCLUDED_MCP_TOKENS) {
      if (new RegExp(`(?:^|_)${token}(?:$|_)`).test(lower)) {
        throw new Error(`Policy error [FORBIDDEN_TOOL]: MCP tool "${t.name}" matches permanently excluded token "${token}".`);
      }
    }
    if (t.inputSchema.additionalProperties !== false) {
      throw new Error(`Policy error [POLICY_VIOLATION]: MCP tool "${t.name}" must enforce additionalProperties: false.`);
    }
  }
}

const extensions = [...MCP_BATCH2_TOOL_DEFINITIONS, ...wave3Tools];
assertBatch2ToolsReadonlyAndSafe(extensions);

export const ALL_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = Object.freeze([
  ...MCP_TOOL_DEFINITIONS,
  ...extensions,
]);

const BATCH2_TOOL_MAP = new Map<string, McpToolDefinition>(
  extensions.map((t) => [t.name, t]),
);

export const isBatch2McpTool = (name: string): name is Batch2McpToolName => BATCH2_TOOL_MAP.has(name);

export interface Batch2McpDispatchContext extends McpReadonlyAdapterContext {
  readonly batch2Adapters?: Partial<Batch2ReadonlyAdapters>;
}

function resolveScanOrProjectTarget(
  args: Record<string, unknown>,
  ctx: Batch2McpDispatchContext,
  toolName: string,
): { scanId?: string; projectPath?: string } {
  const scanId = trimString(args.scanId);
  const explicitProjectPath = trimString(args.projectPath);
  if (!scanId && !explicitProjectPath) {
    throw new Error(`Invalid argument for ${toolName}: provide at least one of "scanId" or "projectPath".`);
  }
  const projectPath = scanId ? trustedScan(scanId, ctx, explicitProjectPath).projectPath : trustedProject(explicitProjectPath!, ctx);
  return { ...(scanId ? { scanId } : {}), ...(projectPath ? { projectPath } : {}) };
}

export async function dispatchBatch2McpTool(
  rawToolName: string,
  rawArgs: unknown,
  ctx: Batch2McpDispatchContext,
): Promise<ToolDispatchOutcome> {
  const t0 = Date.now();
  const def = BATCH2_TOOL_MAP.get(rawToolName);

  const failOutcome = (
    code: NonNullable<ToolDispatchOutcome['error']>['code'],
    message: string,
    rejected: boolean,
  ): ToolDispatchOutcome => {
    const durationMs = Date.now() - t0;
    const error = toolFailure(code, undefined, message);
    const toolName = def ? rawToolName : 'unknown';
    recordToolAudit(ctx.store, {
      channel: 'mcp',
      toolName, correlationId: error.correlationId,
      ok: false,
      rejected,
      durationMs,
      errorCode: code,
    });
    return {
      ok: false,
      rejected,
      error: { ...error, toolName },
      output: { error: error.message, errorCode: code, correlationId: error.correlationId },
      durationMs,
    };
  };

  if (!def) {
    return failOutcome('FORBIDDEN_TOOL', `FORBIDDEN_OR_UNKNOWN_TOOL: "${rawToolName}" is not a registered Batch 2 MCP tool.`, true);
  }

  if (!validFields(rawArgs)) return failOutcome('INVALID_ARGUMENTS', 'Tool arguments exceed field or nesting limits.', true);
  const schemaCheck = validateArgsAgainstSchema(rawArgs, def.inputSchema, rawToolName);
  if (!schemaCheck.allowed) {
    return failOutcome(schemaCheck.code ?? 'INVALID_ARGUMENTS', schemaCheck.reason ?? 'Invalid arguments.', true);
  }

  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};
  const adapters = getBatch2ReadonlyAdapters(ctx.batch2Adapters);
  const adapterCtx: McpReadonlyAdapterContext = {
    store: ctx.store,
    toolVersion: ctx.toolVersion,
    allowedRoots: ctx.allowedRoots,
    authorizedProjectId: ctx.authorizedProjectId,
    authorizedProjectPath: ctx.authorizedProjectPath,
  };

  try {
    let output: unknown;
    let scanId: string | undefined;
    let auditSummary: Record<string, unknown> | undefined;

    if (rawToolName === 'ohmwatch_focus_desktop_target') {
      if (args.scanId !== undefined) {
        scanId = trimString(args.scanId);
        if (!scanId) throw new Error('Invalid argument: scanId');
        const saved = trustedScan(scanId, ctx);
        if (!saved.projectProof || (args.projectProof !== undefined && args.projectProof !== saved.projectProof))
          throw new Error('Invalid argument: missing or conflicting scan proof');
        output = await focusDesktop({ ...args, projectProof: saved.projectProof });
      } else output = await focusDesktop(args);
    } else if (rawToolName === 'ohmwatch_fab_readiness_summary' || rawToolName === 'ohmwatch_build_diagnostic_brief') {
      const target = resolveScanOrProjectTarget(args, ctx, rawToolName);
      scanId = target.scanId;
      output = await reviewTarget(target, adapterCtx, rawToolName === 'ohmwatch_build_diagnostic_brief' ? args : undefined);
    } else if (rawToolName === 'ohmwatch_diff_revisions') {
      const req: DiffRevisionsRequest = {
        basePath: trustedProject(String(args.basePath), ctx),
        headPath: trustedProject(String(args.headPath), ctx),
        offline: args.offline !== false,
        policyPath: trimString(args.policyPath) ? trustedPath(String(args.policyPath), ctx) : undefined,
        stages: Array.isArray(args.stages) ? (args.stages as ReviewStage[]) : undefined,
        includeMarkdown: args.includeMarkdown === true,
      };
      const report = await diffRevisionTargets({
        basePath: req.basePath,
        headPath: req.headPath,
        offline: req.offline,
        policyPath: req.policyPath,
        stages: req.stages ? [...req.stages] : undefined,
        toolVersion: ctx.toolVersion,
      });
      output = req.includeMarkdown
        ? { status: 'OK', tool: rawToolName, readonly: true, report, markdown: renderRevisionDiffMarkdown(report) }
        : { status: 'OK', tool: rawToolName, readonly: true, report };
      auditSummary = {
        componentsAdded: report.summary.componentsAdded,
        componentsRemoved: report.summary.componentsRemoved,
        highRiskChanges: report.summary.highRiskChanges,
        newFindings: report.summary.findings.new,
      };
    } else if (rawToolName === 'ohmwatch_bom_costdown') {
      const target = resolveScanOrProjectTarget(args, ctx, rawToolName);
      scanId = target.scanId;
      if (typeof args.maxAlternativesPerPart === 'number' && (!Number.isInteger(args.maxAlternativesPerPart) || args.maxAlternativesPerPart < 1 || args.maxAlternativesPerPart > 10)) {
        throw new Error('Invalid argument "maxAlternativesPerPart": must be an integer between 1 and 10.');
      }
      if (typeof args.targetUnitPriceCny === 'number' && args.targetUnitPriceCny <= 0) {
        throw new Error('Invalid argument "targetUnitPriceCny": must be a positive number.');
      }
      if (!adapters.bomCostdown) {
        output = createNotAvailableResult(
          'ohmwatch_bom_costdown',
          'bom-costdown',
          'Bind a read-only BomCostdownAdapter via registerBatch2ReadonlyAdapters({ bomCostdown }) when Batch 2A is merged.',
        );
        auditSummary = { status: 'NOT_AVAILABLE' };
      } else {
        const req: BomCostdownRequest = {
          ...target,
          ...(typeof args.targetUnitPriceCny === 'number' ? { targetUnitPriceCny: args.targetUnitPriceCny } : {}),
          ...(typeof args.preferBasicParts === 'boolean' ? { preferBasicParts: args.preferBasicParts } : {}),
          ...(typeof args.preferLocalStock === 'boolean' ? { preferLocalStock: args.preferLocalStock } : {}),
          ...(typeof args.maxAlternativesPerPart === 'number' ? { maxAlternativesPerPart: args.maxAlternativesPerPart } : {}),
          offline: args.offline !== false,
        };
        const result = await adapters.bomCostdown(req, adapterCtx);
        output = { status: 'OK', tool: rawToolName, readonly: true, result };
        auditSummary = { status: 'OK' };
      }
    } else if (rawToolName === 'ohmwatch_whatif_preview') {
      const target = resolveScanOrProjectTarget(args, ctx, rawToolName);
      scanId = target.scanId;
      if (!adapters.whatIfPreview) {
        output = createNotAvailableResult(
          'ohmwatch_whatif_preview',
          'whatif-preview',
          'Bind a read-only WhatIfPreviewAdapter via registerBatch2ReadonlyAdapters({ whatIfPreview }) when Batch 2A is merged.',
        );
        auditSummary = { status: 'NOT_AVAILABLE' };
      } else {
        const req: WhatIfPreviewRequest = {
          ...target,
          changes: args.changes as readonly WhatIfChangeSpec[],
          ...(Array.isArray(args.stages) ? { stages: args.stages as ReviewStage[] } : {}),
          offline: args.offline !== false,
        };
        const result = await adapters.whatIfPreview(req, adapterCtx);
        output = { status: 'OK', tool: rawToolName, readonly: true, result };
        auditSummary = { status: 'OK', changeCount: req.changes.length };
      }
    } else {
      const target = resolveScanOrProjectTarget(args, ctx, rawToolName);
      scanId = target.scanId;
      if (!adapters.bringupPlan) {
        output = createNotAvailableResult(
          'ohmwatch_bringup_plan',
          'bringup-plan',
          'Bind a read-only BringupPlanAdapter via registerBatch2ReadonlyAdapters({ bringupPlan }) when Batch 2B is merged.',
        );
        auditSummary = { status: 'NOT_AVAILABLE' };
      } else {
        const req: BringupPlanRequest = {
          ...target,
          ...(typeof args.includeVoltageChecks === 'boolean' ? { includeVoltageChecks: args.includeVoltageChecks } : {}),
          ...(typeof args.includeCurrentLimits === 'boolean' ? { includeCurrentLimits: args.includeCurrentLimits } : {}),
          ...(typeof args.includeProtocolProbes === 'boolean' ? { includeProtocolProbes: args.includeProtocolProbes } : {}),
          ...(typeof args.includeMarkdown === 'boolean' ? { includeMarkdown: args.includeMarkdown } : {}),
          offline: args.offline !== false,
        };
        const result = await adapters.bringupPlan(req, adapterCtx);
        output = { status: 'OK', tool: rawToolName, readonly: true, result };
        auditSummary = { status: 'OK' };
      }
    }

    const durationMs = Date.now() - t0;
    recordToolAudit(ctx.store, {
      channel: 'mcp',
      toolName: rawToolName,
      ok: true,
      rejected: false,
      durationMs,
      scanId,
      summary: auditSummary,
    });
    return { ok: true, rejected: false, output, scanId, durationMs };
  } catch (err) {
    const mapped = defaultToolErrorMapper(err, rawToolName);
    // Filesystem and parser errors can contain absolute paths or source excerpts.
    const detail = mapped.code === 'NOT_FOUND' || mapped.code === 'INVALID_ARCHIVE' ? '' : mapped.message;
    return failOutcome(mapped.code, detail, mapped.code === 'POLICY_VIOLATION');
  }
}
