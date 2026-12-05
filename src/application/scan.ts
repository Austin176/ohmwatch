import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { collectSnapshotFromEprj3, resolveEprj3Target } from '../collector/eprj3Loader.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { computeDirectoryHash } from '../security/integrity.ts';
import { generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';

export function findingFingerprint(f: AuditFinding): string {
  const des = [...f.designators].map((d) => d.trim().toUpperCase()).sort().join(',');
  const nets = [...f.nets].map((n) => n.trim().toUpperCase()).sort().join(',');
  const base = `${f.ruleId}|${f.category}|${des}|${nets}`;
  // P1-83: Aggregate DRC findings or findings without designators/nets must include a content digest
  // so violation count or detail changes never silently collapse to the same fingerprint.
  const isAggregate =
    f.ruleId === 'DFM-PCB-DRC-VIOLATION' ||
    f.ruleId === 'ELEC-SCH-DRC-ERROR' ||
    (f.designators.length === 0 && f.nets.length === 0);
  if (isAggregate) {
    const digest = createHash('sha256')
      .update(`${f.title}|${f.evidence}`, 'utf-8')
      .digest('hex')
      .slice(0, 8);
    return `${base}|agg:${digest}`;
  }
  return base;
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
  const store = options.store ?? new WorkflowStore();
  const resolved = resolveEprj3Target(options.projectPath, {
    allowedRoots: options.allowedRoots,
    enforceAllowedRoots: options.enforceAllowedRoots ?? true,
  });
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

  const rawFindings = runDeterministicAudit(snapshot, { projectRootDir: resolved.rootDir });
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
