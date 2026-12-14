// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeSession, LcedaInvokeError } from '../cli/lceda.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  executeLcedaSchematicOperations, SchematicApplyTimeoutError,
  type SchematicExecutorParams, type SchematicExecutorResult,
} from '../fixer/lcedaSchematicExecutor.ts';
import { assertValidPlanIntegrity, consumeApprovalAtomic, generateId, WorkflowStore, type RunRecord } from '../security/approval.ts';
import { verifyDirectoryUnchanged } from '../security/integrity.ts';
import { cleanupOwnedTempDir, createIsolatedProjectCopy } from '../security/workspace.ts';
import { executeVerify } from './verify.ts';

export class ApplyTimeoutError extends Error {
  readonly sessionId: string; readonly cause: unknown;
  constructor(sessionId: string, cause: unknown) {
    super(`apply timed out; session ${sessionId} kept alive because the injected script may still be running`);
    this.name = 'ApplyTimeoutError'; this.sessionId = sessionId; this.cause = cause;
  }
}

export type DesignatorExecutor = (params: SchematicExecutorParams) => Promise<SchematicExecutorResult>;

export const defaultLcedaDesignatorExecutor: DesignatorExecutor = async (params) => {
  try { return await executeLcedaSchematicOperations(params); }
  catch (err) {
    if (err instanceof SchematicApplyTimeoutError) throw new ApplyTimeoutError(err.sessionId, err.cause);
    throw err;
  }
};

export interface ExecuteApplyFixOptions {
  planId: string; store?: WorkflowStore; allowedRoots?: string[]; workspaceRootDir?: string; now?: Date;
  exportEpro2?: boolean; exportPng?: boolean; gerberPath?: string; executor?: DesignatorExecutor;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export async function executeApplyFix(options: ExecuteApplyFixOptions): Promise<RunRecord> {
  const store = options.store ?? new WorkflowStore();
  const plan = store.getPlan(options.planId);
  if (!plan) throw new Error(`Plan not found: ${options.planId}`);

  assertValidPlanIntegrity(plan);
  const now = options.now ?? new Date();
  if (now.getTime() > Date.parse(plan.expiresAt)) throw new Error(`Security error [PLAN_EXPIRED]: plan ${plan.planId} expired at ${plan.expiresAt}.`);
  const sourceCheck = verifyDirectoryUnchanged(plan.projectPath, plan.sourceHash);
  if (!sourceCheck.unchanged) {
    throw new Error(`Security error [SOURCE_CHANGED]: source project hash changed since planning (${plan.sourceHash.slice(0, 12)} -> ${sourceCheck.currentHash.slice(0, 12)}).`);
  }
  const beforeScan = store.getScan(plan.baselineScanId);
  if (!beforeScan) throw new Error(`Baseline scan record not found: ${plan.baselineScanId}`);

  const approval = consumeApprovalAtomic(store, {
    planId: plan.planId, expectedPlanHash: plan.planHash, expectedSourceHash: plan.sourceHash, now,
  });
  const run: RunRecord = {
    runId: generateId('run'), planId: plan.planId, projectId: plan.projectId, sourceHashBefore: plan.sourceHash,
    state: 'APPROVED', actorId: approval.actorId, approvalId: approval.approvalId,
    appliedOperationIds: [], createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  const saveState = (state?: RunRecord['state']) => { if (state) run.state = state; run.updatedAt = new Date().toISOString(); store.saveRun(run); };
  store.saveRun(run);

  let isolatedContainerDir: string | undefined;
  try {
    saveState('APPLYING');
    const isolated = createIsolatedProjectCopy(plan.projectPath, {
      baseTmpDir: options.workspaceRootDir, allowedRoots: options.allowedRoots, enforceAllowedRoots: true, expectedSourceHash: plan.sourceHash,
    });
    isolatedContainerDir = isolated.containerDir;
    run.isolatedContainerDir = isolatedContainerDir;
    store.saveRun(run);

    const exportOutputDir = options.exportEpro2 || options.exportPng ? join(isolated.containerDir, 'exports') : undefined;
    const execRes = await (options.executor ?? defaultLcedaDesignatorExecutor)({
      eprj3File: isolated.eprj3File, operations: plan.operations,
      ...(options.exportEpro2 ? { exportEpro2: true } : {}), ...(options.exportPng ? { exportPng: true } : {}),
      ...(exportOutputDir ? { exportOutputDir } : {}),
    });
    run.appliedOperationIds = execRes.appliedIds;
    saveState('VERIFYING');

    const verifyStageRoot = mkdtempSync(join(tmpdir(), 'ohmwatch-verify-stage-'));
    let verifyResult;
    try {
      verifyResult = await executeVerify({
        plan, beforeScan, repairedProjectDir: isolated.rootDir, store,
        allowedRoots: options.allowedRoots, stagingBaseDir: verifyStageRoot, gerberPath: options.gerberPath,
        snapshotProvider: options.snapshotProvider,
      });
    } finally { rmSync(verifyStageRoot, { recursive: true, force: true }); }
    run.verifyResult = verifyResult;

    if (verifyResult.status === 'PASS') {
      run.state = 'SUCCEEDED'; run.publishedOutputDir = isolated.rootDir;
      if (execRes.exportedEpro2Path) run.exportedEpro2Path = execRes.exportedEpro2Path;
      if (execRes.exportedPngPaths?.length) run.exportedPngPaths = execRes.exportedPngPaths;
    } else {
      run.state = verifyResult.status === 'INCOMPLETE' ? 'VERIFY_INCOMPLETE' : 'FAILED';
      run.publishedOutputDir = undefined;
      cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
    }
    saveState();
    store.appendAudit({
      event: 'RUN_FINISHED', runId: run.runId, planId: run.planId, actorId: run.actorId,
      state: run.state, verifyStatus: verifyResult.status, publishedOutputDir: run.publishedOutputDir ?? null,
    });
    return run;
  } catch (err) {
    const isApplyTimeout = err instanceof ApplyTimeoutError;
    if (isApplyTimeout || (err instanceof LcedaInvokeError && err.isTimeout())) {
      const sessionId = isApplyTimeout ? err.sessionId : undefined;
      run.state = 'TIMED_OUT'; run.publishedOutputDir = undefined; run.errorCode = 'APPLY_TIMEOUT';
      run.errorMessage = `注入脚本超时。${sessionId ? `会话 ${sessionId} 与` : ''}隔离目录 ${isolatedContainerDir ?? '(unknown)'} 已保留，脚本可能仍在运行；请运行 \`ohmwatch cleanup\` 回收后再重试。`;
      run.orphanedSessionId = sessionId; run.orphanedContainerDir = isolatedContainerDir;
    } else {
      if (isolatedContainerDir) cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
      run.state = 'ROLLED_BACK'; run.publishedOutputDir = undefined; run.errorCode = 'EXECUTION_FAILED';
      run.errorMessage = err instanceof Error ? err.message : String(err);
    }
    saveState();
    store.appendAudit({
      event: run.state === 'TIMED_OUT' ? 'RUN_TIMED_OUT' : 'RUN_ROLLED_BACK',
      runId: run.runId, planId: run.planId, actorId: run.actorId, state: run.state,
      errorCode: run.errorCode, errorMessage: run.errorMessage,
      orphanedSessionId: run.orphanedSessionId ?? null, orphanedContainerDir: run.orphanedContainerDir ?? null,
    });
    return run;
  }
}

export async function executeCleanupOrphanedRuns(options?: {
  store?: WorkflowStore; workspaceRootDir?: string; closeSessionFn?: (sessionId: string, destroy?: boolean) => Promise<void>;
}): Promise<{ cleanedRunIds: string[] }> {
  const store = options?.store ?? new WorkflowStore(), closer = options?.closeSessionFn ?? closeSession;
  const cleanedRunIds: string[] = [];
  for (const run of store.listRuns()) {
    if (run.state !== 'TIMED_OUT') continue;
    if (run.orphanedSessionId) await closer(run.orphanedSessionId, true).catch(() => undefined);
    if (run.orphanedContainerDir) cleanupOwnedTempDir(run.orphanedContainerDir, options?.workspaceRootDir);
    run.state = 'CLEANED'; run.updatedAt = new Date().toISOString(); store.saveRun(run);
    store.appendAudit({
      event: 'RUN_CLEANED', runId: run.runId, planId: run.planId,
      orphanedSessionId: run.orphanedSessionId ?? null, orphanedContainerDir: run.orphanedContainerDir ?? null,
    });
    cleanedRunIds.push(run.runId);
  }
  return { cleanedRunIds };
}
