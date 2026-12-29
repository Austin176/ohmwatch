import { validFields } from '../mcp/frames.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import type { WorkflowStore } from '../security/approval.ts';
import { createImmutableStringSetView, trimString, type ImmutableStringSetView } from './safeJson.ts';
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

export type { ImmutableStringSetView };

const VERIFIED_PLAN_FIX_CAPABILITIES = new WeakSet<TrustedPlanFixCapability>();

const normalizePathForPolicyCompare = (p: string): string =>
  process.platform === 'win32' ? p.trim().toLowerCase() : p.trim();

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

export function verifyTrustedPlanFixCapability(
  cap: TrustedPlanFixCapability | undefined,
  authorizedProjectId?: string,
  authorizedProjectPath?: string,
): boolean {
  if (!cap || typeof cap !== 'object' || !VERIFIED_PLAN_FIX_CAPABILITIES.has(cap)) return false;
  if (cap.trustedPlanStepId !== 'step_plan_fix') return false;
  const authId = trimString(authorizedProjectId);
  const authPath = trimString(authorizedProjectPath);
  return Boolean(
    authId &&
      authPath &&
      cap.authorizedProjectId === authId &&
      normalizePathForPolicyCompare(cap.authorizedProjectPath) === normalizePathForPolicyCompare(authPath),
  );
}

const INTERNAL_PROHIBITED_TOOL_NAMES = new Set<string>(
  'shell exec eval bash sh cmd powershell run_command execute_code approve ohmwatch_approve self_approve apply ohmwatch_apply apply_fix write_project modify_project'.split(' '),
);
const INTERNAL_LEGACY_DISABLED_FIX_TOOLS = new Set<string>(['fix', 'ohmwatch_fix']);
const AGENT_PROJECT_BOUND_STATE_TOOLS = new Set<string>(['explain', 'get_plan', 'verify', 'validate_findings']);
const PROHIBITED_PERMISSION_STRINGS = new Set<string>(
  'exec:code exec:shell write:project approve:plan apply:fix'.split(' '),
);

export const isProhibitedToolName = (toolName: string): boolean =>
  typeof toolName === 'string' && INTERNAL_PROHIBITED_TOOL_NAMES.has(toolName.trim().toLowerCase());

export const listProhibitedToolNames = (): readonly string[] =>
  Object.freeze(Array.from(INTERNAL_PROHIBITED_TOOL_NAMES));

export const isLegacyDisabledFixTool = (toolName: string): boolean =>
  typeof toolName === 'string' && INTERNAL_LEGACY_DISABLED_FIX_TOOLS.has(toolName.trim().toLowerCase());

export const listLegacyDisabledFixTools = (): readonly string[] =>
  Object.freeze(Array.from(INTERNAL_LEGACY_DISABLED_FIX_TOOLS));

export const PROHIBITED_TOOL_NAMES: Readonly<ImmutableStringSetView> =
  createImmutableStringSetView(INTERNAL_PROHIBITED_TOOL_NAMES);

export const LEGACY_DISABLED_FIX_TOOLS: Readonly<ImmutableStringSetView> =
  createImmutableStringSetView(INTERNAL_LEGACY_DISABLED_FIX_TOOLS);

const deny = (code: ToolErrorCode, reason: string): PolicyDecision => ({ allowed: false, code, reason });

export function assertDescriptorSafe(descriptor: ToolDescriptor): void {
  const names = [descriptor.name, descriptor.agentName, descriptor.mcpName]
    .filter((n): n is string => Boolean(n))
    .map((n) => n.trim().toLowerCase());
  for (const n of names) {
    if (isProhibitedToolName(n) || isLegacyDisabledFixTool(n)) {
      throw new Error(`Policy error [FORBIDDEN_TOOL]: cannot register prohibited tool "${n}".`);
    }
  }
  if (descriptor.readonlyProject !== true) {
    throw new Error(`Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" must declare readonlyProject: true.`);
  }
  for (const perm of descriptor.permissions as readonly string[]) {
    if (PROHIBITED_PERMISSION_STRINGS.has(perm)) {
      throw new Error(`Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" requests prohibited permission "${perm}".`);
    }
  }
  if (descriptor.inputSchema.additionalProperties !== false) {
    throw new Error(`Policy error [POLICY_VIOLATION]: tool "${descriptor.name}" schema must set additionalProperties: false.`);
  }
}

function validateObjectFields(
  obj: Record<string, unknown>,
  spec: {
    properties?: Record<string, ToolJsonSchemaProperty>;
    required?: readonly string[];
    additionalProperties?: boolean;
  },
  pathPrefix: string,
  toolName: string,
  enforceAdditional: boolean,
): PolicyDecision {
  const isRoot = pathPrefix === '';
  const noun = isRoot ? 'argument' : 'property';
  const pluralNoun = isRoot ? 'arguments' : 'properties';
  const fullKey = (k: string) => (isRoot ? k : `${pathPrefix}.${k}`);
  const allowedKeys = new Set(Object.keys(spec.properties ?? {}));

  if (enforceAdditional) {
    for (const k of Object.keys(obj)) {
      if (!allowedKeys.has(k)) {
        const allowedList = Array.from(allowedKeys).join(', ') || '(none)';
        return deny('INVALID_ARGUMENTS', `Invalid argument "${fullKey(k)}" for ${toolName}. Allowed ${pluralNoun}: ${allowedList}`);
      }
    }
  }
  for (const reqKey of spec.required ?? []) {
    if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) {
      return deny('INVALID_ARGUMENTS', `Missing required ${noun} "${fullKey(reqKey)}" for ${toolName}.`);
    }
  }
  if (spec.properties) {
    for (const [k, childSpec] of Object.entries(spec.properties)) {
      if (!Object.hasOwn(obj, k) || obj[k] === undefined) continue;
      const decision = validateValueAgainstProperty(obj[k], childSpec, fullKey(k), toolName);
      if (!decision.allowed) return decision;
    }
  }
  return { allowed: true };
}

function validateValueAgainstProperty(
  val: unknown,
  propSpec: ToolJsonSchemaProperty,
  path: string,
  toolName: string,
): PolicyDecision {
  switch (propSpec.type) {
    case 'string':
      if (typeof val !== 'string' || !val.trim()) return deny('INVALID_ARGUMENTS', `${path} must be a non-empty string`);
      if (propSpec.enum && !propSpec.enum.includes(val)) {
        return deny('INVALID_ARGUMENTS', `${path} must strictly match one of: ${propSpec.enum.join(', ')} (got "${val}")`);
      }
      return { allowed: true };
    case 'array':
      if (!Array.isArray(val)) return deny('INVALID_ARGUMENTS', `${path} must be an array`);
      if (propSpec.minItems !== undefined && val.length < propSpec.minItems) {
        return deny('INVALID_ARGUMENTS', `${path} requires at least ${propSpec.minItems} item(s) (got ${val.length})`);
      }
      if (propSpec.maxItems !== undefined && val.length > propSpec.maxItems) {
        return deny('INVALID_ARGUMENTS', `${path} exceeds maximum allowed length of ${propSpec.maxItems} items (got ${val.length})`);
      }
      if (propSpec.items) {
        for (let i = 0; i < val.length; i++) {
          const d = validateValueAgainstProperty(val[i], propSpec.items, `${path}[${i}]`, toolName);
          if (!d.allowed) return d;
        }
      }
      return { allowed: true };
    case 'boolean':
      return typeof val === 'boolean' ? { allowed: true } : deny('INVALID_ARGUMENTS', `${path} must be a boolean`);
    case 'number':
      return typeof val === 'number' && Number.isFinite(val)
        ? { allowed: true }
        : deny('INVALID_ARGUMENTS', `${path} must be a finite number`);
    case 'object':
      if (val === null || typeof val !== 'object' || Array.isArray(val)) {
        return deny('INVALID_ARGUMENTS', `${path} must be a JSON object`);
      }
      return validateObjectFields(val as Record<string, unknown>, propSpec, path, toolName, propSpec.additionalProperties === false);
    default:
      return { allowed: true };
  }
}

export function validateArgsAgainstSchema(rawArgs: unknown, schema: ToolJsonSchema, toolName: string): PolicyDecision {
  const argsObj = rawArgs === undefined ? {} : rawArgs;
  if (argsObj === null || typeof argsObj !== 'object' || Array.isArray(argsObj)) {
    return deny('INVALID_ARGUMENTS', `Invalid arguments for ${toolName}: expected a JSON object.`);
  }
  return validateObjectFields(argsObj as Record<string, unknown>, schema, '', toolName, true);
}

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
  if (params.channel === 'mcp' && !validFields(params.args)) return deny('INVALID_ARGUMENTS', 'Tool arguments exceed field or nesting limits.');
  const normalized = params.rawToolName.trim().toLowerCase();

  if (isLegacyDisabledFixTool(normalized)) {
    if (params.channel === 'mcp' && params.args !== undefined) {
      const argCheck = validateArgsAgainstSchema(
        params.args,
        { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'], additionalProperties: false },
        params.rawToolName,
      );
      if (!argCheck.allowed) return argCheck;
    }
    return deny(
      'MIGRATION_REQUIRED',
      `MIGRATION_REQUIRED: ${params.rawToolName} is disabled in V0.6.1+. Use scan -> plan_fix, then approve and apply via trusted human CLI.`,
    );
  }
  if (isProhibitedToolName(normalized)) {
    return deny('FORBIDDEN_TOOL', `FORBIDDEN_OR_UNKNOWN_TOOL: "${params.rawToolName}" is strictly prohibited by security policy.`);
  }
  if (!params.descriptor || !params.schema) {
    return deny('FORBIDDEN_TOOL', `FORBIDDEN_OR_UNKNOWN_TOOL: "${params.rawToolName}" is not registered for channel "${params.channel}".`);
  }
  if (params.descriptor.exposure !== 'both' && params.descriptor.exposure !== params.channel) {
    return deny('EXPOSURE_DENIED', `EXPOSURE_DENIED: tool "${params.rawToolName}" is exposed only to "${params.descriptor.exposure}", not "${params.channel}".`);
  }
  if (params.descriptor.readonlyProject !== true) {
    return deny('POLICY_VIOLATION', `POLICY_VIOLATION: tool "${params.rawToolName}" violates original-project read-only policy.`);
  }

  if (params.channel === 'agent') {
    const hasAuth = Boolean(trimString(params.authContext?.authorizedProjectId) && trimString(params.authContext?.authorizedProjectPath));
    const toolName = params.descriptor.name;

    if (toolName === 'scan') {
      if (!hasAuth) {
        return deny('POLICY_VIOLATION', 'POLICY_VIOLATION: Agent scan requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).');
      }
      const rawPath =
        params.args && typeof params.args === 'object' && !Array.isArray(params.args)
          ? (params.args as Record<string, unknown>).projectPath
          : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        return deny('POLICY_VIOLATION', 'POLICY_VIOLATION: Agent scan requires an explicit non-empty projectPath; live-session fallback is forbidden on the Agent channel.');
      }
    } else if (toolName === 'plan_fix') {
      if (!verifyTrustedPlanFixCapability(params.authContext?.trustedPlanFixCapability, params.authContext?.authorizedProjectId, params.authContext?.authorizedProjectPath)) {
        return deny('POLICY_VIOLATION', 'POLICY_VIOLATION: Direct Agent invocation of plan_fix is forbidden without a PlanValidator-verified step_plan_fix capability.');
      }
    } else if (AGENT_PROJECT_BOUND_STATE_TOOLS.has(toolName) && !hasAuth) {
      return deny('POLICY_VIOLATION', `POLICY_VIOLATION: Agent ${toolName} requires trusted authorizedProjectId and authorizedProjectPath (fail-closed).`);
    }
  }

  return validateArgsAgainstSchema(params.args, params.schema, params.rawToolName);
}

const ERROR_CODE_RULES: ReadonlyArray<readonly [RegExp, ToolErrorCode]> = [
  [/POLICY_VIOLATION|AUTHORIZATION_REQUIRED|CROSS_PROJECT_DENIED|Security error/i, 'POLICY_VIOLATION'],
  [/^(?:EPRO2_(?:ZIP|ARCHIVE|ENTRY|EPRU)|ZIP_|EPRJ3_INVALID_MANIFEST|Archive file is empty)/i, 'INVALID_ARCHIVE'],
  [/\b(?:not found|does not exist|ENOENT)\b/i, 'NOT_FOUND'],
  [/MIGRATION_REQUIRED/i, 'MIGRATION_REQUIRED'],
  [/Invalid argument|must be a/i, 'INVALID_ARGUMENTS'],
];

export function defaultToolErrorMapper(err: unknown, toolName: string): ToolError {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error && 'code' in err ? err.code : undefined;
  const code = cause === 'ENOENT' ? 'NOT_FOUND' :
    cause === 'Z_BUF_ERROR' || cause === 'Z_DATA_ERROR' ? 'INVALID_ARCHIVE' :
    ERROR_CODE_RULES.find(([re]) => re.test(message))?.[1] ?? 'EXECUTION_ERROR';
  return { code, message, toolName };
}

const MAX_AUDIT_SUMMARY_CHARS = 512;

function truncateSummary(summary?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!summary) return undefined;
  const serialized = JSON.stringify(summary);
  return serialized.length <= MAX_AUDIT_SUMMARY_CHARS
    ? summary
    : { truncatedSummary: serialized.slice(0, MAX_AUDIT_SUMMARY_CHARS) + '...' };
}

export function recordToolAudit(
  store: WorkflowStore,
  entry: {
    channel: ToolChannel;
    toolName: string;
    ok: boolean;
    rejected: boolean;
    durationMs: number;
    errorCode?: ToolErrorCode;
    correlationId?: string;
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
    ...(entry.correlationId && { correlationId: entry.correlationId }),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(entry.scanId ? { scanId: entry.scanId } : {}),
    ...(entry.planId ? { planId: entry.planId } : {}),
    ...(entry.summary ? { summary: truncateSummary(entry.summary) } : {}),
  });
}
