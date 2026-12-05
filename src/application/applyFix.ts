import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeSession, invokeCode, LcedaInvokeError, openProjectSession } from '../cli/lceda.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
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

export type DesignatorExecutor = (params: {
  eprj3File: string;
  operations: Operation[];
}) => Promise<{ appliedIds: string[] }>;

/**
 * Default EasyEDA Pro headless executor that applies ONLY approved `assign_designator`
 * operations across all schematic pages (N2):
 * 1) Collects all schematic pages across all boards;
 * 2) Read-only locates every target component across all pages before mutating anything;
 * 3) Groups operations by page, verifies preconditions, mutates, and saves each page immediately.
 */
export const defaultLcedaDesignatorExecutor: DesignatorExecutor = async ({ eprj3File, operations }) => {
  if (operations.length === 0) return { appliedIds: [] };

  const opened = await openProjectSession(eprj3File, true);
  const scriptDir = mkdtempSync(join(tmpdir(), 'ohmwatch-script-'));
  try {
    const opsJson = JSON.stringify(operations);
    const scriptSource = `
        const ops = ${opsJson};
        const sleep = (ms) => new Promise(r => eda.sys_Timer.setTimeoutTimer('ap-' + Math.random(), ms, r));
        let proj = null;
        for (let i = 0; i < 40; i++) {
          proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
          if (proj && proj.uuid) break;
          await sleep(250);
        }
        if (!proj || !proj.uuid) throw new Error('Timed out loading project for approved apply');
        await eda.dmt_Project.waitForReady().catch(() => false);

        // 1) Collect all schematic pages across all boards (N2 & P2-56: never swallow API errors)
        const boards = await eda.dmt_Board.getAllBoardsInfo();
        const pageUuids = [];
        for (const b of boards ?? []) {
          const schUuid = b?.schematic?.uuid;
          if (!schUuid) continue;
          const schInfo = await eda.dmt_Schematic.getSchematicInfo(schUuid);
          for (const pg of schInfo?.page ?? []) {
            if (pg?.uuid && !pageUuids.includes(pg.uuid)) {
              pageUuids.push(pg.uuid);
            }
          }
        }
        if (pageUuids.length === 0) throw new Error('No schematic page found');

        // 2) Read-only locate every target component across all pages before modifying anything
        const located = new Map();
        for (const pageUuid of pageUuids) {
          const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
          if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
            await eda.dmt_EditorControl.waitForDocumentReady(tabId);
          }
          await sleep(800);
          const compsRaw = await eda.sch_PrimitiveComponent.getAll();
          if (!Array.isArray(compsRaw)) {
            throw new Error('sch_PrimitiveComponent.getAll() returned non-array on page ' + pageUuid);
          }
          for (const c of compsRaw) {
            const pid = String(c.getState_PrimitiveId?.() || '');
            if (pid && !located.has(pid)) located.set(pid, pageUuid);
          }
        }

        const missing = ops.filter((op) => !located.has(op.componentId)).map((op) => op.componentId);
        if (missing.length > 0) {
          throw new Error('Target component not found: ' + missing.join(', '));
        }

        // 3) Group operations by page, mutate with precondition check, and save each page immediately
        const byPage = new Map();
        for (const op of ops) {
          const pg = located.get(op.componentId);
          if (!byPage.has(pg)) byPage.set(pg, []);
          byPage.get(pg).push(op);
        }

        const applied = [];
        for (const [pageUuid, pageOps] of byPage) {
          const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
          if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
            await eda.dmt_EditorControl.waitForDocumentReady(tabId);
          }
          await sleep(800);
          const compsRaw = await eda.sch_PrimitiveComponent.getAll();
          if (!Array.isArray(compsRaw)) {
            throw new Error('sch_PrimitiveComponent.getAll() returned non-array on page ' + pageUuid);
          }
          const byId = new Map();
          for (const c of compsRaw) {
            const pid = String(c.getState_PrimitiveId?.() || '');
            if (pid) byId.set(pid, c);
          }

          for (const op of pageOps) {
            if (op.kind !== 'assign_designator') {
              throw new Error('Unsupported operation kind: ' + op.kind);
            }
            const comp = byId.get(op.componentId);
            if (!comp) {
              throw new Error('Component disappeared on page ' + pageUuid + ': ' + op.componentId);
            }
            const currentDes = String(comp.getState_Designator?.() || '').trim() || '?';
            const bothUnannotated = (currentDes === '?' || currentDes.includes('?')) && (op.expectedBefore === '?' || op.expectedBefore.includes('?'));
            if (currentDes !== op.expectedBefore && !bothUnannotated) {
              throw new Error('Precondition mismatch for ' + op.componentId + ': expected ' + op.expectedBefore + ', got ' + currentDes);
            }
            const modRes = await eda.sch_PrimitiveComponent.modify(op.componentId, { designator: op.after });
            if (modRes === false) {
              throw new Error('sch_PrimitiveComponent.modify returned false for ' + op.componentId);
            }
            applied.push(op.id);
          }

          // P0-54: Explicitly verify save() exists and did not return false for each modified page
          if (typeof eda.sch_Document?.save !== 'function') {
            throw new Error('sch_Document.save() is unavailable');
          }
          const saved = await eda.sch_Document.save();
          if (saved === false) {
            throw new Error('sch_Document.save() returned false on page ' + pageUuid);
          }
          await sleep(500);
        }
        return applied;
      `;
    const scriptFile = join(scriptDir, 'apply-designator.js');
    writeFileSync(scriptFile, scriptSource, 'utf-8');
    const appliedIds = await invokeCode<string[]>(opened.sessionId, '', 90_000, { codeFile: scriptFile });
    await closeSession(opened.sessionId, true);
    return { appliedIds };
  } catch (err) {
    const isTimeout =
      err instanceof LcedaInvokeError
        ? err.isTimeout()
        : err instanceof Error && /REQUEST_TIMEOUT/i.test(err.message);
    if (isTimeout) {
      // N1: Keep session alive because the injected script may still be running inside the editor
      throw new ApplyTimeoutError(opened.sessionId, err);
    }
    await closeSession(opened.sessionId, true);
    throw err;
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
};

export interface ExecuteApplyFixOptions {
  planId: string;
  store?: WorkflowStore;
  allowedRoots?: string[];
  workspaceRootDir?: string;
  now?: Date;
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
    const execRes = await executor({
      eprj3File: isolated.eprj3File,
      operations: plan.operations,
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
