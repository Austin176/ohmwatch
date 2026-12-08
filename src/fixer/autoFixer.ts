// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding } from '../analyzer/rules.ts';

export interface FixActionRecord {
  ruleId: string;
  action: string;
  details: string;
}

export interface AutoFixClosedLoopReport {
  sourceProjectDir: string;
  outputProjectDir: string;
  inPlace: false;
  sourceHashBefore: string;
  sourceHashAfter: string;
  sourceUnchanged: boolean;
  appliedActions: FixActionRecord[];
  beforeFindings: AuditFinding[];
  afterFindings: AuditFinding[];
  resolvedRuleIds: string[];
  beforeCount: number;
  afterCount: number;
  beforePcbViolations: number;
  afterPcbViolations: number;
}

const ALLOWED_AUTO_FIX_KEYS = new Set(['projectPath', 'outProjectDir', 'inPlace', 'workspaceRootDir']);

/**
 * Legacy unapproved auto-fix entrypoint (permanently disabled since V0.6.1 Stage A).
 * Repairs must go through the deterministic `plan -> approve -> apply -> verify` workflow
 * in `src/application/planFix.ts` & `src/application/applyFix.ts`.
 */
export async function runAutoFixClosedLoop(options: {
  projectPath: string;
  outProjectDir?: string;
  inPlace?: boolean;
  workspaceRootDir?: string;
}): Promise<AutoFixClosedLoopReport> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Security error [INVALID_INPUT]: options must be a plain object.');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_AUTO_FIX_KEYS.has(key)) {
      throw new Error(`Security error [INVALID_INPUT]: unexpected option "${key}".`);
    }
  }
  if (typeof options.projectPath !== 'string' || !options.projectPath.trim()) {
    throw new Error('Security error [INVALID_INPUT]: projectPath must be a non-empty string.');
  }
  if (options.inPlace !== undefined) {
    if (typeof options.inPlace !== 'boolean') {
      throw new Error('Security error [INVALID_INPUT]: inPlace must be a boolean (and is disabled).');
    }
    if (options.inPlace) {
      throw new Error(
        'Security error: inPlace modification is disabled. OhmWatch always writes repairs to a new isolated copy.',
      );
    }
  }
  if (options.outProjectDir !== undefined) {
    throw new Error(
      'Security error: caller-specified outProjectDir is disabled to prevent accidental overwrite/deletion. Output is always created in a unique isolated directory.',
    );
  }

  throw new Error(
    'Security error [WRITE_DISABLED_UNTIL_APPROVED]: MIGRATION_REQUIRED — direct unapproved auto-fix is disabled. Read-only scan remains available; repairs require the approved plan/apply workflow.',
  );
}
