// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeSession, LcedaInvokeError } from '../cli/lceda.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  executeLcedaSchematicOperations,
  SchematicApplyTimeoutError,
  type SchematicExecutorParams,
  type SchematicExecutorResult,
} from '../fixer/lcedaSchematicExecutor.ts';
import {
  assertValidPlanIntegrity,
  consumeApprovalAtomic,
  generateId,
  WorkflowStore,
  type Operation,
  type RunRecord,
} from '../security/approval.ts';
import { verifyDirectoryUnchanged } from '../security/integrity.ts';
import { cleanupOwnedTempDir, createIsolatedProjectCopy } from '../security/workspace.ts';
import { executeVerify } from './verify.ts';

export class ApplyTimeoutError extends Error {
  readonly sessionId: string;
  readonly cause: unknown;

  constructor(sessionId: string, cause: unknown) {
    super(`apply timed out; session ${sessionId} kept alive because the injected script may still be running`);
    this.name = 'ApplyTimeoutError';
    this.sessionId = sessionId;
    this.cause = cause;
  }
}

export type DesignatorExecutor = (
  params: SchematicExecutorParams,
) => Promise<SchematicExecutorResult>;

/**
 * Default EasyEDA Pro headless executor powered by official CLI `SCH_Source*` APIs
 * (supporting all V0.7.0 Tier-1 safe schematic operations across multi-page projects).
 */
export const defaultLcedaDesignatorExecutor: DesignatorExecutor = async (params) => {
  try {
    return await executeLcedaSchematicOperations(params);
  } catch (err) {
    if (err instanceof SchematicApplyTimeoutError) {
      throw new ApplyTimeoutError(err.sessionId, err.cause);
    }
    throw err;
  }
};

export interface ExecuteApplyFixOptions {
  planId: string;
  store?: WorkflowStore;
  allowedRoots?: string[];
  workspaceRootDir?: string;
  now?: Date;
  exportEpro2?: boolean;
  exportPng?: boolean;
  executor?: DesignatorExecutor;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export async function executeApplyFix(options: ExecuteApplyFixOptions): Promise<RunRecord> {
  const store = options.store ?? new WorkflowStore();
  const plan = store.getPlan(options.planId);
  if (!plan) {
    throw new Error(`Plan not found: ${options.planId}`);
  }

  // 1. Verify plan hash & operation policy integrity
  assertValidPlanIntegrity(plan);

  const now = options.now ?? new Date();
  if (now.getTime() > Date.parse(plan.expiresAt)) {
    throw new Error(`Security error [PLAN_EXPIRED]: plan ${plan.planId} expired at ${plan.expiresAt}.`);
  }

  // 2. Verify source project has not changed since baseline scan
  const sourceCheck = verifyDirectoryUnchanged(plan.projectPath, plan.sourceHash);
  if (!sourceCheck.unchanged) {
    throw new Error(
      `Security error [SOURCE_CHANGED]: source project hash changed since planning (${plan.sourceHash.slice(0, 12)} -> ${sourceCheck.currentHash.slice(0, 12)}).`,
    );
  }

  const beforeScan = store.getScan(plan.baselineScanId);
  if (!beforeScan) {
    throw new Error(`Baseline scan record not found: ${plan.baselineScanId}`);
  }

  // 3. Atomically consume one-time human approval
  const approval = consumeApprovalAtomic(store, {
    planId: plan.planId,
    expectedPlanHash: plan.planHash,
    expectedSourceHash: plan.sourceHash,
    now,
  });

  const run: RunRecord = {
    runId: generateId('run'),
    planId: plan.planId,
    projectId: plan.projectId,
    sourceHashBefore: plan.sourceHash,
    state: 'APPROVED',
    actorId: approval.actorId,
    approvalId: approval.approvalId,
    appliedOperationIds: [],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  store.saveRun(run);

  let isolatedContainerDir: string | undefined;

  try {
    run.state = 'APPLYING';
    run.updatedAt = new Date().toISOString();
    store.saveRun(run);

    const isolated = createIsolatedProjectCopy(plan.projectPath, {
      baseTmpDir: options.workspaceRootDir,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: true,
    });
    isolatedContainerDir = isolated.containerDir;
    run.isolatedContainerDir = isolatedContainerDir;
    store.saveRun(run);

    const executor = options.executor ?? defaultLcedaDesignatorExecutor;
    const exportOutputDir =
      options.exportEpro2 || options.exportPng ? join(isolated.containerDir, 'exports') : undefined;
    const execRes = await executor({
      eprj3File: isolated.eprj3File,
      operations: plan.operations,
      ...(options.exportEpro2 ? { exportEpro2: true } : {}),
      ...(options.exportPng ? { exportPng: true } : {}),
      ...(exportOutputDir ? { exportOutputDir } : {}),
    });
    run.appliedOperationIds = execRes.appliedIds;

    run.state = 'VERIFYING';
    run.updatedAt = new Date().toISOString();
    store.saveRun(run);

    // Use a separate non-overlapping temp staging root for independent re-scan verification
    const verifyStageRoot = mkdtempSync(join(tmpdir(), 'ohmwatch-verify-stage-'));
    let verifyResult;
    try {
      verifyResult = await executeVerify({
        plan,
        beforeScan,
        repairedProjectDir: isolated.rootDir,
        store,
        allowedRoots: options.allowedRoots,
        stagingBaseDir: verifyStageRoot,
        snapshotProvider: options.snapshotProvider,
      });
    } finally {
      rmSync(verifyStageRoot, { recursive: true, force: true });
    }
    run.verifyResult = verifyResult;

    if (verifyResult.status === 'PASS') {
      run.state = 'SUCCEEDED';
      run.publishedOutputDir = isolated.rootDir;
      if (execRes.exportedEpro2Path) run.exportedEpro2Path = execRes.exportedEpro2Path;
      if (execRes.exportedPngPaths && execRes.exportedPngPaths.length > 0) {
        run.exportedPngPaths = execRes.exportedPngPaths;
      }
    } else if (verifyResult.status === 'INCOMPLETE') {
      run.state = 'VERIFY_INCOMPLETE';
      run.publishedOutputDir = undefined;
      // N4: Clean up unverified isolated copy so INCOMPLETE runs do not leak orphaned temp dirs
      cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
    } else {
      run.state = 'FAILED';
      run.publishedOutputDir = undefined;
      cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
    }

    run.updatedAt = new Date().toISOString();
    store.saveRun(run);
    store.appendAudit({
      event: 'RUN_FINISHED',
      runId: run.runId,
      planId: run.planId,
      actorId: run.actorId,
      state: run.state,
      verifyStatus: verifyResult.status,
      publishedOutputDir: run.publishedOutputDir ?? null,
    });
    return run;
  } catch (err) {
    const isApplyTimeout = err instanceof ApplyTimeoutError;
    const isInvokeTimeout = err instanceof LcedaInvokeError && err.isTimeout();
    if (isApplyTimeout || isInvokeTimeout) {
      const sessionId = isApplyTimeout ? err.sessionId : undefined;
      run.state = 'TIMED_OUT';
      run.publishedOutputDir = undefined;
      run.errorCode = 'APPLY_TIMEOUT';
      run.errorMessage =
        `注入脚本超时。${sessionId ? `会话 ${sessionId} 与` : ''}隔离目录 ${isolatedContainerDir ?? '(unknown)'} 已保留，` +
        `脚本可能仍在运行；请运行 \`ohmwatch cleanup\` 回收后再重试。`;
      run.orphanedSessionId = sessionId;
      run.orphanedContainerDir = isolatedContainerDir;
      // N1: Do NOT call cleanupOwnedTempDir while editor session may still be writing to it
    } else {
      if (isolatedContainerDir) {
        cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
      }
      run.state = 'ROLLED_BACK';
      run.publishedOutputDir = undefined;
      run.errorCode = 'EXECUTION_FAILED';
      run.errorMessage = err instanceof Error ? err.message : String(err);
    }
    run.updatedAt = new Date().toISOString();
    store.saveRun(run);
    store.appendAudit({
      event: run.state === 'TIMED_OUT' ? 'RUN_TIMED_OUT' : 'RUN_ROLLED_BACK',
      runId: run.runId,
      planId: run.planId,
      actorId: run.actorId,
      state: run.state,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      orphanedSessionId: run.orphanedSessionId ?? null,
      orphanedContainerDir: run.orphanedContainerDir ?? null,
    });
    return run;
  }
}

/**
 * N1: Reclaims orphaned headless editor sessions and isolated temp directories left behind
 * by `TIMED_OUT` apply runs, transitioning them to `CLEANED`.
 */
export async function executeCleanupOrphanedRuns(options?: {
  store?: WorkflowStore;
  workspaceRootDir?: string;
  closeSessionFn?: (sessionId: string, destroy?: boolean) => Promise<void>;
}): Promise<{ cleanedRunIds: string[] }> {
  const store = options?.store ?? new WorkflowStore();
  const closer = options?.closeSessionFn ?? closeSession;
  const cleanedRunIds: string[] = [];

  for (const run of store.listRuns()) {
    if (run.state !== 'TIMED_OUT') continue;
    if (run.orphanedSessionId) {
      await closer(run.orphanedSessionId, true).catch(() => undefined);
    }
    if (run.orphanedContainerDir) {
      cleanupOwnedTempDir(run.orphanedContainerDir, options?.workspaceRootDir);
    }
    run.state = 'CLEANED';
    run.updatedAt = new Date().toISOString();
    store.saveRun(run);
    store.appendAudit({
      event: 'RUN_CLEANED',
      runId: run.runId,
      planId: run.planId,
      orphanedSessionId: run.orphanedSessionId ?? null,
      orphanedContainerDir: run.orphanedContainerDir ?? null,
    });
    cleanedRunIds.push(run.runId);
  }

  return { cleanedRunIds };
}
