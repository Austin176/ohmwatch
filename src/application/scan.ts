import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { collectSnapshotFromEprj3, resolveEprj3Target } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { computeDirectoryHash } from '../security/integrity.ts';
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
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
}

export async function executeScan(options: ExecuteScanOptions): Promise<ScanRecord> {
  const resolved = resolveEprj3Target(options.projectPath, {
    allowedRoots: options.allowedRoots,
    enforceAllowedRoots: options.enforceAllowedRoots ?? true,
  });
  const store =
    options.store ??
    new WorkflowStore(undefined, {
      projectPath: resolved.rootDir,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: options.enforceAllowedRoots ?? true,
    });
  store.assertIsolatedFromProject(resolved.rootDir, options.allowedRoots, options.enforceAllowedRoots ?? true);
  const sourceHash = computeDirectoryHash(resolved.rootDir);

  let snapshot: ProjectSnapshot;
  let edaExecuted = true;

  if (options.snapshotProvider) {
    snapshot = await options.snapshotProvider(resolved.rootDir);
    edaExecuted = snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
  } else {
    const loaded = await collectSnapshotFromEprj3(resolved.rootDir, {
      stagingBaseDir: options.stagingBaseDir,
      allowedRoots: options.allowedRoots,
      enforceAllowedRoots: options.enforceAllowedRoots ?? true,
    });
    snapshot = loaded.snapshot;
    edaExecuted = snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
  }

  const rawFindings = runDeterministicAudit(snapshot, {
    projectRootDir: resolved.rootDir,
    store,
    allowedRoots: options.allowedRoots,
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
    projectId: basename(resolved.rootDir),
    projectPath: resolved.rootDir,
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
