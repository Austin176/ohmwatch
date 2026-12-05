import type { WorkflowStore } from '../security/approval.ts';
import type {
  PolicyDecision,
  ToolChannel,
  ToolDescriptor,
  ToolError,
  ToolErrorCode,
  ToolJsonSchema,
  ToolJsonSchemaProperty,
} from './types.ts';

/**
 * Tools that are strictly forbidden from ever being registered or invoked through
 * either the Agent or MCP adapter (no arbitrary code execution, no autonomous approval,
 * no direct project mutation).
 */
export const PROHIBITED_TOOL_NAMES = new Set<string>([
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

export const LEGACY_DISABLED_FIX_TOOLS = new Set<string>(['fix', 'ohmwatch_fix']);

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
    if (PROHIBITED_TOOL_NAMES.has(n) || LEGACY_DISABLED_FIX_TOOLS.has(n)) {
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
}): PolicyDecision {
  const normalized = params.rawToolName.trim().toLowerCase();

  if (LEGACY_DISABLED_FIX_TOOLS.has(normalized)) {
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

  if (PROHIBITED_TOOL_NAMES.has(normalized)) {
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

  return validateArgsAgainstSchema(params.args, params.schema, params.rawToolName);
}

export function defaultToolErrorMapper(err: unknown, toolName: string): ToolError {
  const message = err instanceof Error ? err.message : String(err);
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
