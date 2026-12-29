// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { ToolErrorCode } from '../agent/types.ts';

const descriptions: Record<ToolErrorCode, string> = {
  FORBIDDEN_TOOL: 'Unknown or forbidden tool.',
  EXPOSURE_DENIED: 'Tool unavailable on this channel.',
  POLICY_VIOLATION: 'Request rejected by access policy.',
  INVALID_ARGUMENTS: 'Invalid tool arguments. Check the tool schema.',
  MIGRATION_REQUIRED: 'Migration required.',
  INVALID_ARCHIVE: 'Invalid project archive or manifest. Re-export the project and retry.',
  CURSOR_EXPIRED: 'Continuation evicted. Retry the original query to start a new snapshot.',
  NOT_FOUND: 'Requested resource unavailable.',
  EXECUTION_ERROR: 'Tool execution failed.',
  TOOL_TIMEOUT: 'Tool execution timed out.',
  CANCELLED: 'Tool execution cancelled.',
};

// Keep actionable, fixed diagnostics only. Never interpolate a path, JSON
// parser excerpt, unknown field name, supplied value or external exception.
const safeReasons = [
  'PATH_OUTSIDE_ALLOWED_ROOT', 'CROSS_PROJECT_DENIED', 'SYMLINK', 'symbolic link',
  'Run not found', 'maximum allowed length of 32 items', 'requires at least 1 item',
  'standalone Gerber packages have no schematic pages',
];

export function toolFailure(code: ToolErrorCode = 'EXECUTION_ERROR', correlationId: string = randomUUID(), detail?: string) {
  const reason = safeReasons.find(value => detail?.includes(value));
  const message = reason ? descriptions[code] + ' ' + reason : descriptions[code];
  return { code, correlationId, message };
}
