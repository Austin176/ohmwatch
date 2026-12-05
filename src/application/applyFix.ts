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

export type DesignatorExecutor = (params: {
  eprj3File: string;
  operations: Operation[];
}) => Promise<{ appliedIds: string[] }>;

/**
 * Default EasyEDA Pro headless executor that applies ONLY approved `assign_designator`
 * operations, verifying each component's `expectedBefore` designator before modifying.
 */
export const defaultLcedaDesignatorExecutor: DesignatorExecutor = async ({ eprj3File, operations }) => {
  if (operations.length === 0) return { appliedIds: [] };

  const opened = await openProjectSession(eprj3File, true);
  const scriptDir = mkdtempSync(join(tmpdir(), 'ohmwatch-script-'));
  let timedOut = false;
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

        // P2-56: Do NOT swallow critical EDA API failures into empty arrays
        const boards = await eda.dmt_Board.getAllBoardsInfo();
        const schUuid = boards?.[0]?.schematic?.uuid;
        if (!schUuid) throw new Error('No schematic found in project');
        const schInfo = await eda.dmt_Schematic.getSchematicInfo(schUuid);
        const pageUuid = schInfo?.page?.[0]?.uuid;
        if (!pageUuid) throw new Error('No schematic page found');
        const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
        if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
          await eda.dmt_EditorControl.waitForDocumentReady(tabId);
        }
        await sleep(800);

        const compsRaw = await eda.sch_PrimitiveComponent.getAll();
        if (!Array.isArray(compsRaw)) {
          throw new Error('sch_PrimitiveComponent.getAll() returned non-array');
        }
        const byId = new Map();
        for (const c of compsRaw) {
          const pid = String(c.getState_PrimitiveId?.() || '');
          if (pid) byId.set(pid, c);
        }

        const applied = [];
        for (const op of ops) {
          if (op.kind !== 'assign_designator') {
            throw new Error('Unsupported operation kind: ' + op.kind);
          }
          const comp = byId.get(op.componentId);
          if (!comp) {
            throw new Error('Target component not found: ' + op.componentId);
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

        // P0-54: Explicitly verify save() exists and did not return false
        if (typeof eda.sch_Document?.save !== 'function') {
          throw new Error('sch_Document.save() is unavailable');
        }
        const saved = await eda.sch_Document.save();
        if (saved === false) {
          throw new Error('sch_Document.save() returned false; aborting apply');
        }
        await sleep(500);
        return applied;
      `;
    const scriptFile = join(scriptDir, 'apply-designator.js');
    writeFileSync(scriptFile, scriptSource, 'utf-8');
    const appliedIds = await invokeCode<string[]>(opened.sessionId, '', 90_000, { codeFile: scriptFile });
    return { appliedIds };
  } catch (err) {
    if (err instanceof LcedaInvokeError && err.isTimeout()) {
      timedOut = true;
    } else if (err instanceof Error && /REQUEST_TIMEOUT/i.test(err.message)) {
      timedOut = true;
    }
    throw err;
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
    if (!timedOut) {
      await closeSession(opened.sessionId, true);
    }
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
    const isTimeout = err instanceof LcedaInvokeError && err.isTimeout();
    // On invoke timeout the headless editor session was intentionally left open so running code
    // is not torn down mid-write; do not delete the isolated copy while the editor may still hold it.
    if (isolatedContainerDir && !isTimeout) {
      cleanupOwnedTempDir(isolatedContainerDir, options.workspaceRootDir);
    }
    run.state = 'ROLLED_BACK';
    run.publishedOutputDir = undefined;
    run.errorCode = isTimeout ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED';
    run.errorMessage = isTimeout
      ? `${err instanceof Error ? err.message : String(err)} (isolated directory preserved without publishing because editor session may still be active)`
      : err instanceof Error
        ? err.message
        : String(err);
    run.updatedAt = new Date().toISOString();
    store.saveRun(run);
    store.appendAudit({
      event: 'RUN_ROLLED_BACK',
      runId: run.runId,
      planId: run.planId,
      actorId: run.actorId,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
    });
    return run;
  }
}
