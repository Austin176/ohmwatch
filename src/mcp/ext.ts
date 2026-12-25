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
import { resolveTrustedProjectPath } from '../security/pathGuard.ts';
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
      'Read-only BOM cost-down & alternative-part analysis (returns structured NOT_AVAILABLE until the 2A BOM adapter is bound). Never mutates project files.',
    inputSchema: BOM_COSTDOWN_SCHEMA,
  }),
  Object.freeze({
    name: 'ohmwatch_whatif_preview',
    description:
      'Read-only in-memory what-if simulation preview for hypothetical component/net edits without modifying the project (returns structured NOT_AVAILABLE until the 2A What-If adapter is bound).',
    inputSchema: WHATIF_PREVIEW_SCHEMA,
  }),
  Object.freeze({
    name: 'ohmwatch_bringup_plan',
    description:
      'Read-only staged hardware bring-up checklist & safe power-on verification plan (returns structured NOT_AVAILABLE until the 2B Bring-Up adapter is bound). Never mutates project files.',
    inputSchema: BRINGUP_PLAN_SCHEMA,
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

assertBatch2ToolsReadonlyAndSafe(MCP_BATCH2_TOOL_DEFINITIONS);

export const ALL_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = Object.freeze([
  ...MCP_TOOL_DEFINITIONS,
  ...MCP_BATCH2_TOOL_DEFINITIONS,
]);

const BATCH2_TOOL_MAP = new Map<string, McpToolDefinition>(
  MCP_BATCH2_TOOL_DEFINITIONS.map((t) => [t.name, t]),
);

export const isBatch2McpTool = (name: string): name is Batch2McpToolName => BATCH2_TOOL_MAP.has(name);

export interface Batch2McpDispatchContext extends McpReadonlyAdapterContext {
  readonly batch2Adapters?: Partial<Batch2ReadonlyAdapters>;
}

function guardOptionalPath(inputPath: string | undefined, allowedRoots?: readonly string[]): string | undefined {
  if (!inputPath) return undefined;
  const trimmed = inputPath.trim();
  if (!trimmed) return undefined;
  if (allowedRoots && allowedRoots.length > 0) {
    return resolveTrustedProjectPath(trimmed, { allowedRoots: [...allowedRoots] }).realPath;
  }
  return trimmed;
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
  let projectPath = explicitProjectPath ? guardOptionalPath(explicitProjectPath, ctx.allowedRoots) : undefined;
  if (scanId && !projectPath) {
    const scan = ctx.store.getScan(scanId);
    if (scan) projectPath = scan.projectPath;
  }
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
    recordToolAudit(ctx.store, {
      channel: 'mcp',
      toolName: rawToolName,
      ok: false,
      rejected,
      durationMs,
      errorCode: code,
    });
    return {
      ok: false,
      rejected,
      error: { code, message, toolName: rawToolName },
      output: { error: message, errorCode: code },
      durationMs,
    };
  };

  if (!def) {
    return failOutcome('FORBIDDEN_TOOL', `FORBIDDEN_OR_UNKNOWN_TOOL: "${rawToolName}" is not a registered Batch 2 MCP tool.`, true);
  }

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

    if (rawToolName === 'ohmwatch_diff_revisions') {
      const req: DiffRevisionsRequest = {
        basePath: guardOptionalPath(String(args.basePath), ctx.allowedRoots)!,
        headPath: guardOptionalPath(String(args.headPath), ctx.allowedRoots)!,
        offline: args.offline !== false,
        policyPath: guardOptionalPath(trimString(args.policyPath), ctx.allowedRoots),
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
    return failOutcome(mapped.code, mapped.message, mapped.code === 'POLICY_VIOLATION');
  }
}
