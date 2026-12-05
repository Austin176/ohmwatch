import type { LcedaSession } from '../cli/lceda.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { WorkflowStore } from '../security/approval.ts';

export type ToolExposure = 'agent' | 'mcp' | 'both';
export type ToolChannel = 'agent' | 'mcp';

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
  | 'EXECUTION_ERROR';

export interface ToolError {
  code: ToolErrorCode;
  message: string;
  toolName?: string;
}

export interface ToolExecutionContext {
  channel: ToolChannel;
  store: WorkflowStore;
  allowedRoots?: string[];
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  /** Injectable hooks for deterministic unit testing of MCP live-session and doctor branches. */
  listSessionsFn?: (onlyAlive?: boolean) => Promise<LcedaSession[]>;
  collectLiveSnapshotFn?: (sessionId: string) => Promise<ProjectSnapshot>;
  resolveLcedaBinaryFn?: () => string;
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
