#!/usr/bin/env node
/**
 * Reproducible real EasyEDA Pro (lceda-pro.exe) integration verification script (Stage F).
 * - Scans case1, case2, case3 using real headless lceda-pro and verifies SHA-256 source integrity
 *   and ground-truth expectedDeterministicRules coverage.
 * - Runs end-to-end approved `assign_designator` + independent re-scan verification + 2nd plan
 *   idempotency on an isolated temporary copy of case2 (never touches repository fixtures).
 * - Saves sanitized evidence artifacts to `evidence/stage-f/`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveLcedaBinary } from '../src/cli/lceda.ts';
import { computeDirectoryHash, verifyDirectoryUnchanged } from '../src/security/integrity.ts';
import { WorkflowStore, recordHumanApproval } from '../src/security/approval.ts';
import { executeScan } from '../src/application/scan.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeApplyFix } from '../src/application/applyFix.ts';

function gitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const evidenceDir = join(repoRoot, 'evidence', 'stage-f');
  mkdirSync(evidenceDir, { recursive: true });

  const lcedaBin = resolveLcedaBinary();
  const cases = ['case1-555-charger', 'case2-mcu-board', 'case3-buck-power'];
  const tmpStateRoot = mkdtempSync(join(tmpdir(), 'ohmwatch-stagef-'));
  const store = new WorkflowStore(join(tmpStateRoot, 'state'));

  const caseSummaries: Array<Record<string, unknown>> = [];

  try {
    // 1. Real EDA read-only scans on all 3 cases
    for (const caseId of cases) {
      const caseDir = join(repoRoot, 'examples', caseId);
      const gt = JSON.parse(readFileSync(join(caseDir, 'ground-truth.json'), 'utf-8')) as {
        expectedDeterministicRules: string[];
      };

      const hashBefore = computeDirectoryHash(caseDir);
      const t0 = Date.now();
      const scan = await executeScan({
        projectPath: caseDir,
        store,
        allowedRoots: [repoRoot],
        stagingBaseDir: join(tmpStateRoot, 'stage'),
      });
      const durationMs = Date.now() - t0;
      const hashCheck = verifyDirectoryUnchanged(caseDir, hashBefore);

      const detectedRuleIds = new Set(scan.findings.map((f) => f.ruleId));
      const matchedExpected = gt.expectedDeterministicRules.filter((r) => detectedRuleIds.has(r));
      const missingExpected = gt.expectedDeterministicRules.filter((r) => !detectedRuleIds.has(r));

      const summary = {
        caseId,
        scanId: scan.scanId,
        durationMs,
        sourceHashBefore: hashBefore,
        sourceHashAfter: hashCheck.currentHash,
        sourceUnchanged: hashCheck.unchanged,
        edaExecuted: scan.edaExecuted,
        componentCount: scan.snapshot.components.length,
        netCount: scan.snapshot.nets.length,
        pcbDrcState: scan.snapshot.pcbDrcState,
        pcbDrcCount: scan.snapshot.pcbDrcItems.length,
        findingCount: scan.findings.length,
        expectedDeterministicCount: gt.expectedDeterministicRules.length,
        matchedExpected,
        missingExpected,
        allExpectedHit: missingExpected.length === 0,
      };
      caseSummaries.push(summary);

      writeFileSync(
        join(evidenceDir, `${caseId}-scan.json`),
        JSON.stringify({ summary, findings: scan.findings }, null, 2),
        'utf-8',
      );
      console.log(
        `[Stage-F] ${caseId}: findings=${scan.findings.length}, expected=${matchedExpected.length}/${gt.expectedDeterministicRules.length}, sourceUnchanged=${hashCheck.unchanged}, ${durationMs}ms`,
      );
    }

    // 2. Real EDA closed-loop approved assign_designator test on a temp copy of case2
    const fixtureSandbox = join(tmpStateRoot, 'fixture-case2-copy');
    cpSync(join(repoRoot, 'examples', 'case2-mcu-board'), fixtureSandbox, { recursive: true });
    const sandboxHashBefore = computeDirectoryHash(fixtureSandbox);

    const beforeScan = await executeScan({
      projectPath: fixtureSandbox,
      store,
      allowedRoots: [tmpStateRoot],
      stagingBaseDir: join(tmpStateRoot, 'stage-fix'),
    });
    const plan1 = await executePlanFix({ scanId: beforeScan.scanId, store });

    // Confirm unapproved apply is rejected
    let unapprovedRejected = false;
    try {
      await executeApplyFix({
        planId: plan1.planId,
        store,
        allowedRoots: [tmpStateRoot],
        workspaceRootDir: join(tmpStateRoot, 'ws-fix'),
      });
    } catch {
      unapprovedRejected = true;
    }

    // Test-harness approval strictly on temp copy (never on user project)
    recordHumanApproval(store, {
      plan: plan1,
      actorId: 'stage-f-integration-harness',
      sessionId: 'temp-fixture-only',
      decision: 'APPROVED',
    });

    const run = await executeApplyFix({
      planId: plan1.planId,
      store,
      allowedRoots: [tmpStateRoot],
      workspaceRootDir: join(tmpStateRoot, 'ws-fix'),
    });

    const sandboxHashAfter = verifyDirectoryUnchanged(fixtureSandbox, sandboxHashBefore);
    let secondPlanOps = -1;
    if (run.verifyResult?.afterScanId) {
      const plan2 = await executePlanFix({ scanId: run.verifyResult.afterScanId, store });
      secondPlanOps = plan2.operations.length;
    }

    const fixLoopEvidence = {
      fixtureBase: 'examples/case2-mcu-board (temp copy)',
      planId: plan1.planId,
      planHash: plan1.planHash,
      operationCount: plan1.operations.length,
      operations: plan1.operations,
      unapprovedRejected,
      runId: run.runId,
      state: run.state,
      appliedOperationIds: run.appliedOperationIds,
      sourceUnchanged: sandboxHashAfter.unchanged,
      verifyResult: run.verifyResult,
      secondPlanOperationCount: secondPlanOps,
    };

    writeFileSync(
      join(evidenceDir, 'case2-approved-fix-verify.json'),
      JSON.stringify(fixLoopEvidence, null, 2),
      'utf-8',
    );
    console.log(
      `[Stage-F] case2 fix loop: state=${run.state}, verify=${run.verifyResult?.status}, sourceUnchanged=${sandboxHashAfter.unchanged}, 2ndPlanOps=${secondPlanOps}`,
    );

    // 3. Check whether any real LLM API keys are present (booleans only, NEVER log values)
    const apiKeyPresence = {
      DEEPSEEK_API_KEY: Boolean(process.env.DEEPSEEK_API_KEY),
      DASHSCOPE_API_KEY: Boolean(process.env.DASHSCOPE_API_KEY),
      OPENAI_API_KEY: Boolean(process.env.OPENAI_API_KEY),
      ANTHROPIC_API_KEY: Boolean(process.env.ANTHROPIC_API_KEY),
      GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY),
    };

    const manifest = {
      capturedAt: new Date().toISOString(),
      gitSha: gitSha(),
      nodeVersion: process.version,
      platform: process.platform,
      lcedaBinary: lcedaBin.replace(/\\/g, '/'),
      cases: caseSummaries,
      realFixLoop: fixLoopEvidence,
      realLlmApiKeysConfigured: Object.values(apiKeyPresence).some(Boolean),
    };
    writeFileSync(join(evidenceDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

    const allCasesOk = caseSummaries.every((c) => c.allExpectedHit === true && c.sourceUnchanged === true);
    const fixOk =
      unapprovedRejected &&
      run.state === 'SUCCEEDED' &&
      run.verifyResult?.status === 'PASS' &&
      sandboxHashAfter.unchanged &&
      secondPlanOps === 0;

    if (!allCasesOk || !fixOk) {
      console.error('[Stage-F] Real EDA integration check reported failures. Inspect evidence/stage-f/manifest.json');
      process.exitCode = 1;
    }
  } finally {
    rmSync(tmpStateRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[Stage-F] Fatal error:', err);
  process.exit(1);
});
