// SPDX-License-Identifier: AGPL-3.0-only
import type { LcedaSession } from '../cli/lceda.ts';
import type { locateComponentInLceda } from '../cli/locate.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { exportProjectSchematicPngs } from '../collector/visualExporter.ts';
import type { PdfPageIndex } from '../datasheet/datasheetExtractor.ts';
import type { WorkflowStore } from '../security/approval.ts';

export type ToolExposure = 'agent' | 'mcp' | 'both';
export type ToolChannel = 'agent' | 'mcp';

/**
 * Trusted execution/retry safety classification registered by trusted code (never model-controlled).
 * - `SAFE`: Pure read / in-memory computation with zero business-state writes (only appends audit log).
 * - `IDEMPOTENCY_KEY_REQUIRED`: Persists business records (e.g. ScanRecord); automatic retry is forbidden
 *   until durable idempotency-key deduplication is implemented.
 * - `UNSAFE`: Mutates workflow state (e.g. creates FixPlan) or is unaudited; automatic retry is forbidden.
 */
export type ToolRetrySafety = 'SAFE' | 'UNSAFE' | 'IDEMPOTENCY_KEY_REQUIRED';

export type ToolBusinessSideEffect =
  | 'none'
  | 'writes_scan_record'
  | 'writes_fix_plan'
  | 'writes_run_record'
  | 'external_process';

export interface ToolExecutionSemantics {
  retrySafety: ToolRetrySafety;
  businessSideEffect: ToolBusinessSideEffect;
  auditSideEffect: 'appends_audit_log';
}

/**
 * Opaque, unforgeable trusted capability token authorizing Agent-channel execution of `plan_fix`.
 * May ONLY be minted after `PlanValidator` verifies a trusted baseline `step_plan_fix` against its
 * `TrustedPlanEnvelope`. Plain forged objects or model arguments are rejected fail-closed.
 */
export interface TrustedPlanFixCapability {
  readonly planId: string;
  readonly trustedPlanStepId: 'step_plan_fix';
  readonly authorizedProjectId: string;
  readonly authorizedProjectPath: string;
  readonly validatedAt: string;
}

/**
 * Allowed fine-grained permissions for registered tools.
 * Arbitrary code execution (`exec:code`), direct project mutation (`write:project`),
 * and autonomous approval (`approve:plan`) are intentionally excluded from this union.
 */
export type ToolPermission =
  | 'read:project'
  | 'read:state'
  | 'read:eda_session'
  | 'write:plan'
  | 'validate:findings';

export interface ToolJsonSchemaProperty {
  type: 'string' | 'array' | 'object' | 'boolean' | 'number';
  description?: string;
  enum?: readonly string[];
  minItems?: number;
  maxItems?: number;
  items?: ToolJsonSchemaProperty;
  properties?: Record<string, ToolJsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<string, ToolJsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties: false;
}

export type ToolErrorCode =
  | 'FORBIDDEN_TOOL'
  | 'EXPOSURE_DENIED'
  | 'POLICY_VIOLATION'
  | 'INVALID_ARGUMENTS'
  | 'MIGRATION_REQUIRED'
  | 'NOT_FOUND'
  | 'INVALID_ARCHIVE'
  | 'CURSOR_EXPIRED'
  | 'EXECUTION_ERROR'
  | 'TOOL_TIMEOUT'
  | 'CANCELLED';

export interface ToolError {
  correlationId?: string;
  code: ToolErrorCode;
  message: string;
  toolName?: string;
}

export interface ToolExecutionContext {
  /** Host-provided indexes only. Tool arguments can select an ID, never a path or PDF. */
  readonly trustedPdfIndexes?: ReadonlyMap<string, PdfPageIndex>;
  channel: ToolChannel;
  store: WorkflowStore;
  allowedRoots?: string[];
  /**
   * Trusted operator/runtime-bound project identifier for fail-closed project isolation.
   * Must NEVER be populated from untrusted model arguments (e.g. `expectedProjectId`).
   */
  authorizedProjectId?: string;
  /**
   * Trusted canonical project root path bound at runtime initialization.
   * Prevents models from scanning sibling projects under the same `allowedRoots`.
   */
  authorizedProjectPath?: string;
  /**
   * Trusted internal capability authorizing Agent-channel `plan_fix` execution.
   * Absent by default; never sourced from model arguments or natural language.
   */
  trustedPlanFixCapability?: TrustedPlanFixCapability;
  /** Optional cancellation signal propagated by trusted Executor. */
  signal?: AbortSignal;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  /** Injectable hooks for deterministic unit testing of MCP live-session and doctor branches. */
  listSessionsFn?: (onlyAlive?: boolean) => Promise<LcedaSession[]>;
  collectLiveSnapshotFn?: (sessionId: string) => Promise<ProjectSnapshot>;
  resolveLcedaBinaryFn?: () => string;
  locateComponentFn?: typeof locateComponentInLceda;
  exportVisualFn?: typeof exportProjectSchematicPngs;
}

export interface ToolHandlerResult {
  output: unknown;
  scanId?: string;
  planId?: string;
  auditSummary?: Record<string, unknown>;
}

export interface ToolDescriptor {
  /** Canonical tool name inside the unified registry. */
  name: string;
  /** Tool name exposed to the Agent adapter (defaults to `name`). */
  agentName?: string;
  /** Tool name exposed to the MCP adapter (defaults to `ohmwatch_${name}`). */
  mcpName?: string;
  description: string;
  /** Default strict JSON Schema for arguments. */
  inputSchema: ToolJsonSchema;
  /** Optional Agent-specific schema override (e.g. requiring `projectPath` on Agent). */
  agentInputSchema?: ToolJsonSchema;
  /** Optional MCP-specific schema override (e.g. optional `projectPath` for live session). */
  mcpInputSchema?: ToolJsonSchema;
  permissions: readonly ToolPermission[];
  exposure: ToolExposure;
  /** Compile-time & runtime invariant: registered tools never mutate the original project. */
  readonlyProject: true;
  /**
   * Trusted execution/retry safety metadata. If omitted on an unaudited descriptor,
   * callers MUST fail-closed to `UNSAFE` (never auto-retry).
   */
  executionSemantics?: ToolExecutionSemantics;
  executionHandler: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolHandlerResult>;
  errorMapping: (err: unknown, toolName: string) => ToolError;
}

export interface PolicyDecision {
  allowed: boolean;
  code?: ToolErrorCode;
  reason?: string;
}

export interface ToolDispatchOutcome {
  ok: boolean;
  rejected: boolean;
  output: unknown;
  error?: ToolError;
  scanId?: string;
  planId?: string;
  durationMs: number;
}
