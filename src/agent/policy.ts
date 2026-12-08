// SPDX-License-Identifier: AGPL-3.0-only
import type { WorkflowStore } from '../security/approval.ts';
import type {
  PolicyDecision,
  ToolChannel,
  ToolDescriptor,
  ToolError,
  ToolErrorCode,
  ToolJsonSchema,
  ToolJsonSchemaProperty,
  TrustedPlanFixCapability,
} from './types.ts';

/**
 * Unforgeable runtime registry of PlanValidator-minted `plan_fix` capability tokens.
 * Plain objects crafted by untrusted callers or models are not in this WeakSet and fail closed.
 */
const VERIFIED_PLAN_FIX_CAPABILITIES = new WeakSet<TrustedPlanFixCapability>();

function normalizePathForPolicyCompare(p: string): string {
  const trimmed = p.trim();
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Internal mint helper invoked strictly by `authorizeValidatedPlanFixStep` in `planner.ts`
 * after `PlanValidator` approves the plan against its `TrustedPlanEnvelope`.
 */
export function mintTrustedPlanFixCapability(params: {
  planId: string;
  authorizedProjectId: string;
  authorizedProjectPath: string;
}): TrustedPlanFixCapability {
  const cap: TrustedPlanFixCapability = Object.freeze({
    planId: params.planId,
    trustedPlanStepId: 'step_plan_fix',
    authorizedProjectId: params.authorizedProjectId.trim(),
    authorizedProjectPath: params.authorizedProjectPath.trim(),
    validatedAt: new Date().toISOString(),
  });
  VERIFIED_PLAN_FIX_CAPABILITIES.add(cap);
  return cap;
}

/**
 * Verifies that a capability token was genuinely minted by `PlanValidator` and matches
 * the runtime-bound authorized project identity and path.
 */
export function verifyTrustedPlanFixCapability(
  cap: TrustedPlanFixCapability | undefined,
  authorizedProjectId?: string,
  authorizedProjectPath?: string,
): boolean {
  if (!cap || typeof cap !== 'object') return false;
  if (!VERIFIED_PLAN_FIX_CAPABILITIES.has(cap)) return false;
  if (cap.trustedPlanStepId !== 'step_plan_fix') return false;
  const authId = typeof authorizedProjectId === 'string' ? authorizedProjectId.trim() : '';
  const authPath = typeof authorizedProjectPath === 'string' ? authorizedProjectPath.trim() : '';
  if (!authId || !authPath) return false;
  if (cap.authorizedProjectId !== authId) return false;
  if (normalizePathForPolicyCompare(cap.authorizedProjectPath) !== normalizePathForPolicyCompare(authPath)) {
    return false;
  }
  return true;
}

export interface ImmutableStringSetView {
  readonly size: number;
  has(value: string): boolean;
  values(): IterableIterator<string>;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  forEach(callbackfn: (value: string, value2: string) => void): void;
  [Symbol.iterator](): IterableIterator<string>;
}

function createImmutableStringSetView(source: Set<string>): Readonly<ImmutableStringSetView> {
  return Object.freeze({
    get size(): number {
      return source.size;
    },
    has(value: string): boolean {
      return source.has(value);
    },
    values(): IterableIterator<string> {
      return source.values();
    },
    keys(): IterableIterator<string> {
      return source.keys();
    },
    entries(): IterableIterator<[string, string]> {
      return source.entries();
    },
    forEach(callbackfn: (value: string, value2: string) => void): void {
      for (const v of source) {
        callbackfn(v, v);
      }
    },
    [Symbol.iterator](): IterableIterator<string> {
      return source[Symbol.iterator]();
    },
  });
}

/**
 * Tools that are strictly forbidden from ever being registered or invoked through
 * either the Agent or MCP adapter (no arbitrary code execution, no autonomous approval,
 * no direct project mutation).
 * Underlying Set is module-private so external code cannot mutate it via Set.prototype.
 */
const INTERNAL_PROHIBITED_TOOL_NAMES = new Set<string>([
  'shell',
  'exec',
  'eval',
  'bash',
  'sh',
  'cmd',
  'powershell',
  'run_command',
  'execute_code',
  'approve',
  'ohmwatch_approve',
  'self_approve',
  'apply',
  'ohmwatch_apply',
  'apply_fix',
  'write_project',
  'modify_project',
]);

const INTERNAL_LEGACY_DISABLED_FIX_TOOLS = new Set<string>(['fix', 'ohmwatch_fix']);

/**
 * Agent-channel state-reading tools that MUST fail closed when trusted project identity
 * (`authorizedProjectId` + `authorizedProjectPath`) is absent before reading any WorkflowStore records.
 */
const AGENT_PROJECT_BOUND_STATE_TOOLS = new Set<string>([
  'explain',
  'get_plan',
  'verify',
  'validate_findings',
]);

export function isProhibitedToolName(toolName: string): boolean {
  if (typeof toolName !== 'string') return false;
  return INTERNAL_PROHIBITED_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

export function listProhibitedToolNames(): readonly string[] {
  return Object.freeze(Array.from(INTERNAL_PROHIBITED_TOOL_NAMES));
}

export function isLegacyDisabledFixTool(toolName: string): boolean {
  if (typeof toolName !== 'string') return false;
  return INTERNAL_LEGACY_DISABLED_FIX_TOOLS.has(toolName.trim().toLowerCase());
}

export function listLegacyDisabledFixTools(): readonly string[] {
  return Object.freeze(Array.from(INTERNAL_LEGACY_DISABLED_FIX_TOOLS));
}

/**
 * Backward-compatible frozen non-Set read-only views backed by private internal Sets.
 * Cannot be mutated via `.add/.delete/.clear` or `Set.prototype.*.call(...)`.
 */
export const PROHIBITED_TOOL_NAMES: Readonly<ImmutableStringSetView> =
  createImmutableStringSetView(INTERNAL_PROHIBITED_TOOL_NAMES);

export const LEGACY_DISABLED_FIX_TOOLS: Readonly<ImmutableStringSetView> =
  createImmutableStringSetView(INTERNAL_LEGACY_DISABLED_FIX_TOOLS);

const PROHIBITED_PERMISSION_STRINGS = new Set<string>([
  'exec:code',
  'exec:shell',
  'write:project',
  'approve:plan',
  'apply:fix',
]);

/**
 * Registration-time policy check ensuring no unsafe tool can enter the unified registry.
 */
export function assertDescriptorSafe(descriptor: ToolDescriptor): void {
  const namesToCheck = [descriptor.name, descriptor.agentName, descriptor.mcpName]
    .filter((n): n is string => Boolean(n))
    .map((n) => n.trim().toLowerCase());

  for (const n of namesToCheck) {
    if (isProhibitedToolName(n) || isLegacyDisabledFixTool(n)) {
      throw new Error(`Policy error [FORBIDDEN_TOOL]: cannot register prohibited tool "${n}".`);
    }
  }

  if (descriptor.readonlyProject !== true) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" must declare readonlyProject: true.`,
    );
  }

  for (const perm of descriptor.permissions as readonly string[]) {
    if (PROHIBITED_PERMISSION_STRINGS.has(perm)) {
      throw new Error(
        `Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" requests prohibited permission "${perm}".`,
      );
    }
  }

  if (descriptor.inputSchema.additionalProperties !== false) {
    throw new Error(
      `Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" schema must set additionalProperties: false.`,
    );
  }
}

function validateValueAgainstProperty(
  val: unknown,
  propSpec: ToolJsonSchemaProperty,
  path: string,
  toolName: string,
): PolicyDecision {
  if (propSpec.type === 'string') {
    if (typeof val !== 'string' || !val.trim()) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must be a non-empty string`,
      };
    }
    // Strict exact enum match (no case folding or implicit mutation)
    if (propSpec.enum && !propSpec.enum.includes(val)) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must strictly match one of: ${propSpec.enum.join(', ')} (got "${val}")`,
      };
    }
    return { allowed: true };
  }

  if (propSpec.type === 'array') {
    if (!Array.isArray(val)) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must be an array`,
      };
    }
    if (propSpec.minItems !== undefined && val.length < propSpec.minItems) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} requires at least ${propSpec.minItems} item(s) (got ${val.length})`,
      };
    }
    if (propSpec.maxItems !== undefined && val.length > propSpec.maxItems) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} exceeds maximum allowed length of ${propSpec.maxItems} items (got ${val.length})`,
      };
    }
    if (propSpec.items) {
      for (let i = 0; i < val.length; i++) {
        const itemDecision = validateValueAgainstProperty(val[i], propSpec.items, `${path}[${i}]`, toolName);
        if (!itemDecision.allowed) return itemDecision;
      }
    }
    return { allowed: true };
  }

  if (propSpec.type === 'boolean') {
    if (typeof val !== 'boolean') {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must be a boolean`,
      };
    }
    return { allowed: true };
  }

  if (propSpec.type === 'number') {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must be a finite number`,
      };
    }
    return { allowed: true };
  }

  if (propSpec.type === 'object') {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `${path} must be a JSON object`,
      };
    }
    const obj = val as Record<string, unknown>;
    const allowedKeys = new Set(Object.keys(propSpec.properties ?? {}));
    // Enforce additionalProperties=false even when `properties` is omitted
    if (propSpec.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!allowedKeys.has(k)) {
          const allowedList = Array.from(allowedKeys).join(', ') || '(none)';
          return {
            allowed: false,
            code: 'INVALID_ARGUMENTS',
            reason: `Invalid argument "${path}.${k}" for ${toolName}. Allowed properties: ${allowedList}`,
          };
        }
      }
    }
    // Use Object.hasOwn so prototype-inherited properties cannot satisfy required
    for (const reqKey of propSpec.required ?? []) {
      if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) {
        return {
          allowed: false,
          code: 'INVALID_ARGUMENTS',
          reason: `Missing required property "${path}.${reqKey}" for ${toolName}.`,
        };
      }
    }
    if (propSpec.properties) {
      for (const [k, childSpec] of Object.entries(propSpec.properties)) {
        if (!Object.hasOwn(obj, k) || obj[k] === undefined) continue;
        const childDecision = validateValueAgainstProperty(obj[k], childSpec, `${path}.${k}`, toolName);
        if (!childDecision.allowed) return childDecision;
      }
    }
    return { allowed: true };
  }

  return { allowed: true };
}

/**
 * Runtime strict JSON-Schema validator for tool arguments (supports nested objects,
 * array items, minItems, maxItems, strict enum, Object.hasOwn required checks, and additionalProperties=false).
 */
export function validateArgsAgainstSchema(
  rawArgs: unknown,
  schema: ToolJsonSchema,
  toolName: string,
): PolicyDecision {
  const argsObj = rawArgs === undefined ? {} : rawArgs;
  if (argsObj === null || typeof argsObj !== 'object' || Array.isArray(argsObj)) {
    return {
      allowed: false,
      code: 'INVALID_ARGUMENTS',
      reason: `Invalid arguments for ${toolName}: expected a JSON object.`,
    };
  }

  const args = argsObj as Record<string, unknown>;
  const allowedKeys = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      const allowedList = Array.from(allowedKeys).join(', ') || '(none)';
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `Invalid argument "${key}" for ${toolName}. Allowed arguments: ${allowedList}`,
      };
    }
  }

  for (const reqKey of schema.required ?? []) {
    if (!Object.hasOwn(args, reqKey) || args[reqKey] === undefined) {
      return {
        allowed: false,
        code: 'INVALID_ARGUMENTS',
        reason: `Missing required argument "${reqKey}" for ${toolName}.`,
      };
    }
  }

  for (const [key, propSpec] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
    const decision = validateValueAgainstProperty(args[key], propSpec, key, toolName);
    if (!decision.allowed) return decision;
  }

  return { allowed: true };
}

/**
 * Evaluates all policy rules before a tool handler is ever invoked:
 * 1. Legacy unapproved fix entrypoints -> MIGRATION_REQUIRED
 * 2. Prohibited tools (shell/exec/approve/apply) -> FORBIDDEN_TOOL
 * 3. Unknown tools -> FORBIDDEN_TOOL
 * 4. Channel exposure isolation (agent vs mcp) -> EXPOSURE_DENIED
 * 5. Original project read-only invariant -> POLICY_VIOLATION
 * 6. Strict argument schema conformance -> INVALID_ARGUMENTS
 */
export function evaluateToolCallPolicy(params: {
  channel: ToolChannel;
  rawToolName: string;
  descriptor?: ToolDescriptor;
  schema?: ToolJsonSchema;
  args: unknown;
  authContext?: {
    authorizedProjectId?: string;
    authorizedProjectPath?: string;
    trustedPlanFixCapability?: TrustedPlanFixCapability;
  };
}): PolicyDecision {
  const normalized = params.rawToolName.trim().toLowerCase();

  if (isLegacyDisabledFixTool(normalized)) {
    // Still validate legacy `ohmwatch_fix` args shape so strict schema tests (A-01b) get clean errors
    if (params.channel === 'mcp' && params.args !== undefined) {
      const argCheck = validateArgsAgainstSchema(
        params.args,
        {
          type: 'object',
          properties: { projectPath: { type: 'string' } },
          required: ['projectPath'],
          additionalProperties: false,
        },
        params.rawToolName,
      );
      if (!argCheck.allowed) return argCheck;
    }
    return {
      allowed: false,
      code: 'MIGRATION_REQUIRED',
      reason:
        `MIGRATION_REQUIRED: ${params.rawToolName} is disabled in V0.6.1+. ` +
        `Use scan -> plan_fix, then approve and apply via trusted human CLI.`,
    };
  }

  if (isProhibitedToolName(normalized)) {
    return {
      allowed: false,
      code: 'FORBIDDEN_TOOL',
      reason: `FORBIDDEN_OR_UNKNOWN_TOOL: "${params.rawToolName}" is strictly prohibited by security policy.`,
    };
  }

  if (!params.descriptor || !params.schema) {
    return {
      allowed: false,
      code: 'FORBIDDEN_TOOL',
      reason: `FORBIDDEN_OR_UNKNOWN_TOOL: "${params.rawToolName}" is not registered for channel "${params.channel}".`,
    };
  }

  const allowedOnChannel =
    params.descriptor.exposure === 'both' || params.descriptor.exposure === params.channel;
  if (!allowedOnChannel) {
    return {
      allowed: false,
      code: 'EXPOSURE_DENIED',
      reason: `EXPOSURE_DENIED: tool "${params.rawToolName}" is exposed only to "${params.descriptor.exposure}", not "${params.channel}".`,
    };
  }

  if (params.descriptor.readonlyProject !== true) {
    return {
      allowed: false,
      code: 'POLICY_VIOLATION',
      reason: `POLICY_VIOLATION: tool "${params.rawToolName}" violates original-project read-only policy.`,
    };
  }

  // P1-1: Agent-channel `scan` requires trusted project identity/path and an explicit non-empty projectPath
  // (never allowed to fall back to live-session scanning on the Agent channel).
  if (params.channel === 'agent' && params.descriptor.name === 'scan') {
    const rawId: unknown = params.authContext?.authorizedProjectId;
    const rawAuthPath: unknown = params.authContext?.authorizedProjectPath;
    const authId = typeof rawId === 'string' ? rawId.trim() : '';
    const authPath = typeof rawAuthPath === 'string' ? rawAuthPath.trim() : '';
    if (!authId || !authPath) {
      return {
        allowed: false,
        code: 'POLICY_VIOLATION',
        reason:
          'POLICY_VIOLATION: Agent scan requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).',
      };
    }
    const rawPath =
      params.args && typeof params.args === 'object' && !Array.isArray(params.args)
        ? (params.args as Record<string, unknown>).projectPath
        : undefined;
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      return {
        allowed: false,
        code: 'POLICY_VIOLATION',
        reason:
          'POLICY_VIOLATION: Agent scan requires an explicit non-empty projectPath; live-session fallback is forbidden on the Agent channel.',
      };
    }
  }

  // P1-2: Agent-channel `plan_fix` requires a PlanValidator-minted trusted capability bound to the authorized project.
  // Checked BEFORE schema validation so forged model arguments (e.g. trustedPlanStepId) still audit as POLICY_VIOLATION.
  if (params.channel === 'agent' && params.descriptor.name === 'plan_fix') {
    const hasValidCap = verifyTrustedPlanFixCapability(
      params.authContext?.trustedPlanFixCapability,
      params.authContext?.authorizedProjectId,
      params.authContext?.authorizedProjectPath,
    );
    if (!hasValidCap) {
      return {
        allowed: false,
        code: 'POLICY_VIOLATION',
        reason:
          'POLICY_VIOLATION: Direct Agent invocation of plan_fix is forbidden without a PlanValidator-verified step_plan_fix capability.',
      };
    }
  }

  // C2-A0: Agent-channel state-reading tools (explain / get_plan / verify / validate_findings)
  // require both trusted authorizedProjectId and authorizedProjectPath BEFORE any store lookup or schema check.
  if (params.channel === 'agent' && AGENT_PROJECT_BOUND_STATE_TOOLS.has(params.descriptor.name)) {
    const rawId: unknown = params.authContext?.authorizedProjectId;
    const rawPath: unknown = params.authContext?.authorizedProjectPath;
    const authId = typeof rawId === 'string' ? rawId.trim() : '';
    const authPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!authId || !authPath) {
      return {
        allowed: false,
        code: 'POLICY_VIOLATION',
        reason: `POLICY_VIOLATION: Agent ${params.descriptor.name} requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).`,
      };
    }
  }

  return validateArgsAgainstSchema(params.args, params.schema, params.rawToolName);
}

export function defaultToolErrorMapper(err: unknown, toolName: string): ToolError {
  const message = err instanceof Error ? err.message : String(err);
  if (/POLICY_VIOLATION|AUTHORIZATION_REQUIRED|CROSS_PROJECT_DENIED|Security error/i.test(message)) {
    return { code: 'POLICY_VIOLATION', message, toolName };
  }
  if (/not found/i.test(message)) {
    return { code: 'NOT_FOUND', message, toolName };
  }
  if (/MIGRATION_REQUIRED/i.test(message)) {
    return { code: 'MIGRATION_REQUIRED', message, toolName };
  }
  if (/Invalid argument|must be a/i.test(message)) {
    return { code: 'INVALID_ARGUMENTS', message, toolName };
  }
  return { code: 'EXECUTION_ERROR', message, toolName };
}

const MAX_AUDIT_SUMMARY_CHARS = 512;

function truncateSummary(summary?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!summary) return undefined;
  const serialized = JSON.stringify(summary);
  if (serialized.length <= MAX_AUDIT_SUMMARY_CHARS) return summary;
  return { truncatedSummary: serialized.slice(0, MAX_AUDIT_SUMMARY_CHARS) + '...' };
}

/**
 * Records a bounded, redacted audit entry for every tool invocation (allowed or rejected).
 * Sensitive engineering data is never dumped verbatim; WorkflowStore.appendAudit redacts secrets.
 */
export function recordToolAudit(
  store: WorkflowStore,
  entry: {
    channel: ToolChannel;
    toolName: string;
    ok: boolean;
    rejected: boolean;
    durationMs: number;
    errorCode?: ToolErrorCode;
    scanId?: string;
    planId?: string;
    summary?: Record<string, unknown>;
  },
): void {
  store.appendAudit({
    event: 'TOOL_INVOCATION',
    channel: entry.channel,
    toolName: entry.toolName,
    status: entry.ok ? 'OK' : entry.rejected ? 'REJECTED' : 'ERROR',
    durationMs: entry.durationMs,
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(entry.scanId ? { scanId: entry.scanId } : {}),
    ...(entry.planId ? { planId: entry.planId } : {}),
    ...(entry.summary ? { summary: truncateSummary(entry.summary) } : {}),
  });
}
