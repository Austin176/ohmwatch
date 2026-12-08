// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import {
  collectSnapshotFromProject,
  isEproArchivePath,
  resolveEproArchiveTarget,
} from '../collector/eproImporter.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  loadEffectiveBoardPolicy,
  type BoardPolicy,
  type BoardPresetName,
} from '../policy/boardPolicy.ts';
import { computeDirectoryHash, computeFileHash } from '../security/integrity.ts';
import { generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';

export function findingFingerprint(f: AuditFinding): string {
  // P2-82 (10.3): Prefer stable componentIds (uniqueId) over mutable designators when available
  const ids = [...(f.componentIds ?? [])].map((d) => d.trim()).filter(Boolean).sort().join(',');
  const des = [...f.designators].map((d) => d.trim().toUpperCase()).sort().join(',');
  const nets = [...f.nets].map((n) => n.trim().toUpperCase()).sort().join(',');
  const identity = ids || des;
  // P1-83 (10.2): Keep aggregate DRC fingerprint stable; direction of count change is evaluated via aggregate.total in verify.ts
  return `${f.ruleId}|${f.category}|${identity}|${nets}`;
}

export function findingIdFromFingerprint(fingerprint: string, index: number): string {
  const hash = createHash('sha256').update(`${fingerprint}#${index}`, 'utf-8').digest('hex').slice(0, 10);
  return `fnd_${hash}`;
}

export interface ExecuteScanOptions {
  projectPath: string;
  store?: WorkflowStore;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  stagingBaseDir?: string;
  policy?: BoardPolicy;
  policyPath?: string;
  presetName?: BoardPresetName;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export async function executeScan(options: ExecuteScanOptions): Promise<ScanRecord> {
  const isArchive = isEproArchivePath(options.projectPath);
  const targetInfo = isArchive
    ? (() => {
        const arc = resolveEproArchiveTarget(options.projectPath, {
          allowedRoots: options.allowedRoots,
          enforceAllowedRoots: options.enforceAllowedRoots ?? true,
        });
        return {
          recordPath: arc.archiveFile,
          projectId: basename(arc.archiveFile),
          datasheetRootDir: arc.parentDir,
          isolationCheckPath: arc.parentDir,
          sourceHash: computeFileHash(arc.archiveFile),
        };
      })()
    : (() => {
        const resolved = resolveEprj3Target(options.projectPath, {
          allowedRoots: options.allowedRoots,
          enforceAllowedRoots: options.enforceAllowedRoots ?? true,
        });
        return {
          recordPath: resolved.rootDir,
          projectId: basename(resolved.rootDir),
          datasheetRootDir: resolved.rootDir,
          isolationCheckPath: resolved.rootDir,
          sourceHash: computeDirectoryHash(resolved.rootDir),
        };
      })();

  const store =
    options.store ??
    new WorkflowStore(undefined, {
      projectPath: targetInfo.isolationCheckPath,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: options.enforceAllowedRoots ?? true,
    });
  store.assertIsolatedFromProject(
    targetInfo.isolationCheckPath,
    options.allowedRoots,
    options.enforceAllowedRoots ?? true,
  );
  const sourceHash = targetInfo.sourceHash;

  let snapshot: ProjectSnapshot;
  let edaExecuted = true;

  if (options.snapshotProvider) {
    snapshot = await options.snapshotProvider(targetInfo.recordPath);
    edaExecuted = snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
  } else {
    const loaded = await collectSnapshotFromProject(targetInfo.recordPath, {
      stagingBaseDir: options.stagingBaseDir,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: options.enforceAllowedRoots ?? true,
    });
    snapshot = loaded.snapshot;
    edaExecuted = snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
  }

  const effectivePolicy =
    options.policy ??
    loadEffectiveBoardPolicy({
      projectPath: targetInfo.recordPath,
      explicitPolicyPath: options.policyPath,
      presetName: options.presetName,
    }).policy;

  const rawFindings = runDeterministicAudit(snapshot, {
    projectRootDir: targetInfo.datasheetRootDir,
    store,
    allowedRoots: options.allowedRoots,
    policy: effectivePolicy,
  });
  const findings = rawFindings.map((f, idx) => {
    const fingerprint = findingFingerprint(f);
    return {
      ...f,
      fingerprint,
      findingId: findingIdFromFingerprint(fingerprint, idx),
    };
  });

  const scanRecord: ScanRecord = {
    scanId: generateId('scan'),
    projectId: targetInfo.projectId,
    projectPath: targetInfo.recordPath,
    sourceHash,
    createdAt: new Date().toISOString(),
    edaExecuted,
    snapshot,
    findings,
  };

  store.saveScan(scanRecord);
  store.appendAudit({
    event: 'SCAN_COMPLETED',
    scanId: scanRecord.scanId,
    projectId: scanRecord.projectId,
    sourceHash: scanRecord.sourceHash,
    findingCount: findings.length,
    edaExecuted,
  });

  return scanRecord;
}
