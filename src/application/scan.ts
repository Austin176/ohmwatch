// SPDX-License-Identifier: AGPL-3.0-only
import { boardDigest, projectProofV1 } from './projectProof.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { legacyFindingRefs } from '../analyzer/findingEvidence.ts';
import { assessReviewStatus } from '../analyzer/reviewStatus.ts';
import type { ReviewStage } from '../analyzer/ruleContract.ts';
import { runDeterministicAuditWithCoverage, type AuditFinding } from '../analyzer/rules.ts';
import { resolveLcedaBinary } from '../cli/lceda.ts';
import { collectOfflineSnapshotFromProject } from '../collector/offlineEdaParser.ts';
import { zipEntries } from '../collector/epro2Schema.ts';
import { resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { collectSnapshotFromProject, isSupportedArchivePath, resolveEproArchiveTarget } from '../collector/eproImporter.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { runAdaptiveAudit, type ScanMode } from '../datasheet/dynamicPipeline.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import { createStandaloneGerberSnapshot, DEFAULT_GERBER_SECURITY_LIMITS, importGerberPackage, toGerberDataSummary } from '../gerber/gerberImporter.ts';
import { loadEffectiveBoardPolicy, type BoardPolicy, type BoardPresetName } from '../policy/boardPolicy.ts';
import { generateId, WorkflowStore, type ScanRecord } from '../security/approval.ts';
import { resolveTrustedProjectPath } from '../security/pathGuard.ts';
import { computeDirectoryHash, computeFileHash } from '../security/integrity.ts';

export function findingFingerprint(f: AuditFinding): string {
  const ids = [...(f.componentIds ?? [])].map((d) => d.trim()).filter(Boolean).sort().join(',');
  const des = [...f.designators].map((d) => d.trim().toUpperCase()).sort().join(',');
  const nets = legacyFindingRefs(f).map((n) => n.trim().toUpperCase()).sort().join(',');
  return `${f.boardId ? f.boardId + '|' : ''}${f.ruleId}|${f.category}|${ids || des}|${nets}`;
}

export const findingIdFromFingerprint = (fingerprint: string, index: number): string =>
  `fnd_${createHash('sha256').update(`${fingerprint}#${index}`, 'utf-8').digest('hex').slice(0, 10)}`;

export interface ExecuteScanOptions {
  projectPath: string; store?: WorkflowStore; allowedRoots?: string[]; enforceAllowedRoots?: boolean; stagingBaseDir?: string;
  policy?: BoardPolicy; policyPath?: string; presetName?: BoardPresetName; extraTrustedProfiles?: DatasheetConstraintProfile[];
  scanMode?: ScanMode; externalLookupBudgetMs?: number; externalRequestTimeoutMs?: number; maxConcurrentExternalRequests?: number;
  dynamicCacheDir?: string; localDatasheets?: Record<string, string>;
  offline?: boolean;
  reuseOfflineSnapshot?: boolean;
  deferPersistence?: boolean;
  checkpoint?: () => Promise<void>;
  onAuditStart?: () => void;
  collectedScan?: ScanRecord & { gerberAttachment?: GerberAttachment };
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  cachedScan?: ScanRecord; forceRescan?: boolean; onSnapshotReuse?: (reused: boolean) => void;
  stages?: ReviewStage[]; gerberPath?: string; fabProfileId?: string; signal?: AbortSignal; disabledRuleIds?: string[];
}

const GERBER_FILE_EXT_RE = /\.(gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm\d+|g\d+|gbr|ger|art|drl|xln|ncd|exc|gbrjob)$/i;
export const SNAPSHOT_CACHE_SCHEMA_VERSION = 5;

export function getEdaBinaryFingerprint(): string | undefined {
  try {
    const p = resolveLcedaBinary(), st = statSync(p);
    return st.isFile() ? createHash('sha256').update(`${resolve(p)}\\0${st.size}\\0${st.mtimeMs}\\0${st.ctimeMs}`, 'utf-8').digest('hex') : undefined;
  } catch { return undefined; }
}

export function isStandaloneGerberTarget(rawPath: string): boolean {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) return false;
  if (statSync(abs).isDirectory()) {
    const entries = readdirSync(abs);
    if (entries.some((n) => n === 'project.json' || /\.(eprj3|esch2|epcb2|epro|epro2)$/i.test(n))) return false;
    return entries.some((n) => GERBER_FILE_EXT_RE.test(n));
  }
  if (extname(abs).toLowerCase() === '.zip') {
    if (statSync(abs).size > DEFAULT_GERBER_SECURITY_LIMITS.maxArchiveBytes) return false;
    try {
      // Classify the directory listing only. Project archives can contain CAM exports too.
      const entries = zipEntries(readFileSync(abs));
      return !entries.some(({ name }) => /\.(?:eprj3|epru|epro2?|esch2?|epcb2?)$/i.test(name)) &&
        entries.some(({ name }) => GERBER_FILE_EXT_RE.test(name));
    } catch { return false; }
  }
  return GERBER_FILE_EXT_RE.test(abs);
}

// An attachment belongs to the current request, not to a reusable project snapshot.
export function withoutGerberAttachment(snapshot: ProjectSnapshot): ProjectSnapshot {
  if (!snapshot.gerberData) return snapshot;
  const source = { ...snapshot };
  delete source.gerberData;
  return source;
}

export function canReuseScanSnapshot(cached: ScanRecord, projectPath: string, sourceHash: string, edaFp?: string): boolean {
  const { snapshot: s } = cached, cov = s.coverage, schNA = s.schDocumentState === 'not_available';
  return cached.projectPath === projectPath && cached.sourceHash === sourceHash &&
    cached.snapshotCacheSchemaVersion === SNAPSHOT_CACHE_SCHEMA_VERSION && Boolean(edaFp) && cached.edaBinaryFingerprint === edaFp &&
    cached.edaExecuted && (schNA || s.netlistSource === 'jlceda_netlist_v2' || s.netlistSource === 'epro2_schema') &&
    (schNA || (!s.schDrcDegraded && typeof s.schDrcStrictPassed === 'boolean')) &&
    !s.pcbDrcApiFailures?.length && ['pass', 'passed', 'clean', 'fail', 'failed'].includes(s.pcbDrcState) &&
    Boolean(cov) && cov!.boardsTotal > 0 && cov!.boardsScanned === cov!.boardsTotal &&
    (schNA || (cov!.pagesTotal > 0 && cov!.pagesScanned === cov!.pagesTotal));
}

export function resolveScanFab(raw: string | undefined, hasGerber: boolean) {
  const value = raw?.trim();
  if (value) return { fabProfileId: value.toLowerCase() === 'none' ? 'none' : value, fabProfileSource: 'explicit' } as const;
  return hasGerber ? { fabProfileId: 'jlcpcb-fr4', fabProfileSource: 'default' } as const
    : { fabProfileSource: 'unspecified' } as const;
}

export interface GerberAttachment { path: string; sourceSha256: string }

export function attachmentCurrent(attachment: GerberAttachment): boolean {
  try {
    const { path, sourceSha256 } = attachment;
    const stat = statSync(path);
    if (!sourceSha256 || (!stat.isDirectory() && stat.size > DEFAULT_GERBER_SECURITY_LIMITS.maxArchiveBytes)) return false;
    return (stat.isDirectory() ? importGerberPackage(path).sourceSha256 : computeFileHash(path)) === sourceSha256;
  } catch { return false; }
}

export type ExecuteScanResult = ScanRecord & ReturnType<typeof resolveScanFab> & {
  gerberAttachment?: GerberAttachment;
  coverage: ReturnType<typeof runDeterministicAuditWithCoverage>['coverage'];
};

function resolveTarget(options: ExecuteScanOptions, absPath: string, standaloneGerber: boolean, isArchive: boolean) {
  const rootOpts = { allowedRoots: options.allowedRoots, enforceAllowedRoots: options.enforceAllowedRoots ?? true };
  if (standaloneGerber) {
    const isDir = existsSync(absPath) && statSync(absPath).isDirectory(), dir = isDir ? absPath : dirname(absPath);
    return { recordPath: absPath, projectId: basename(absPath), datasheetRootDir: dir, isolationCheckPath: dir, sourceHash: isDir ? computeDirectoryHash(absPath) : computeFileHash(absPath) };
  }
  if (isArchive) {
    const arc = resolveEproArchiveTarget(options.projectPath, rootOpts);
    return { recordPath: arc.archiveFile, projectId: basename(arc.archiveFile), datasheetRootDir: arc.parentDir, isolationCheckPath: arc.parentDir, sourceHash: computeFileHash(arc.archiveFile) };
  }
  const r = resolveEprj3Target(options.projectPath, rootOpts);
  return { recordPath: r.rootDir, projectId: basename(r.rootDir), datasheetRootDir: r.rootDir, isolationCheckPath: r.rootDir, sourceHash: computeDirectoryHash(r.rootDir) };
}

export async function executeScan(options: ExecuteScanOptions): Promise<ExecuteScanResult> {
  if (options.signal?.aborted) throw new Error('SCAN_CANCELLED: scan aborted before start.');
  if (options.offline && options.scanMode && options.scanMode !== 'quick')
    throw new Error('Offline collection requires quick mode.');
  const absProjectPath = resolve(options.projectPath);
  if (extname(absProjectPath).toLowerCase() === '.zip') resolveTrustedProjectPath(absProjectPath, options);
  const standaloneGerber = isStandaloneGerberTarget(absProjectPath);
  const fab = resolveScanFab(options.fabProfileId, standaloneGerber || !!options.gerberPath?.trim());
  let gerberAttachment: GerberAttachment | undefined;
  const isArchive = !standaloneGerber && isSupportedArchivePath(options.projectPath);
  const target = resolveTarget(options, absProjectPath, standaloneGerber, isArchive);
  const enforceRoots = options.enforceAllowedRoots ?? true;

  const store = options.store ?? new WorkflowStore(undefined, { projectPath: target.isolationCheckPath, allowedRoots: options.allowedRoots, enforceAllowedRoots: enforceRoots });
  store.assertIsolatedFromProject(target.isolationCheckPath, options.allowedRoots, enforceRoots);
  const edaBinaryFingerprint = standaloneGerber || options.offline ? undefined : getEdaBinaryFingerprint();
  const effectiveStages: ReviewStage[] | undefined = options.stages?.length ? options.stages : standaloneGerber ? ['GBR'] : undefined;

  let snapshot: ProjectSnapshot, edaExecuted = true, formatValidationProblems: number | undefined, formatValidationWarnings: number | undefined;
  if (standaloneGerber) {
    options.onSnapshotReuse?.(false);
    snapshot = createStandaloneGerberSnapshot(target.recordPath, { fabProfileId: fab.fabProfileId }).snapshot;
    edaExecuted = false;
  } else {
    const collected = options.collectedScan;
    if (collected && (collected.projectPath !== target.recordPath || collected.sourceHash !== target.sourceHash)) {
      throw new Error('SOURCE_CHANGED_DURING_SCAN: project changed before policy re-evaluation.');
    }
    const cached = options.cachedScan ?? (!options.offline && !options.forceRescan && !options.snapshotProvider
      ? store.findLatestScanByHash(target.recordPath, target.sourceHash) ?? undefined : undefined);
    const reused = Boolean(!options.forceRescan && cached && (options.offline
      ? options.reuseOfflineSnapshot && cached.projectPath === target.recordPath && cached.sourceHash === target.sourceHash &&
        cached.snapshotCacheSchemaVersion === SNAPSHOT_CACHE_SCHEMA_VERSION && !cached.edaExecuted &&
        cached.snapshot.nativeDrcExecuted === false
      : canReuseScanSnapshot(cached, target.recordPath, target.sourceHash, edaBinaryFingerprint)));
    options.onSnapshotReuse?.(reused);
    const reusable = collected ?? (reused ? cached : undefined);
    if (reusable) {
      ({ snapshot, edaExecuted, formatValidationProblems, formatValidationWarnings } = reusable);
      snapshot = withoutGerberAttachment(snapshot);
    } else if (options.offline) {
      snapshot = collectOfflineSnapshotFromProject(target.recordPath);
      if (!snapshot.components.length && snapshot.schDocumentState !== 'available' && !snapshot.pcbPads?.length && !snapshot.pcbTraceSegments?.length)
        throw new Error('OFFLINE_NO_EVIDENCE: no components, pads or traces parsed');
      edaExecuted = false;
    } else if (options.snapshotProvider) {
      snapshot = await options.snapshotProvider(target.recordPath);
      edaExecuted = snapshot.nativeDrcExecuted !== false && snapshot.pcbDrcState !== 'skipped' && !snapshot.schDrcDegraded && snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
    } else {
      const loaded = await collectSnapshotFromProject(target.recordPath, {
        stagingBaseDir: options.stagingBaseDir, allowedRoots: options.allowedRoots, enforceAllowedRoots: enforceRoots,
        expectedSourceHash: target.sourceHash, signal: options.signal,
      });
      snapshot = loaded.snapshot;
      formatValidationProblems = loaded.manifest.formatChecks.reduce((s, c) => s + c.problemCount, 0);
      formatValidationWarnings = loaded.manifest.formatChecks.reduce((s, c) => s + (c.warningCount ?? 0), 0);
      edaExecuted = snapshot.pcbDrcState !== 'error' && snapshot.pcbDrcState !== 'apiFailed';
    }
    if (options.gerberPath?.trim()) {
      const previous = collected?.gerberAttachment;
      const selectedPath = options.gerberPath.trim();
      if (!existsSync(selectedPath)) throw new Error('SOURCE_CHANGED_DURING_SCAN: Gerber attachment disappeared.');
      const path = realpathSync(selectedPath);
      const pkg = importGerberPackage(path);
      if (previous && (previous.path !== path || previous.sourceSha256 !== pkg.sourceSha256))
        throw new Error('SOURCE_CHANGED_DURING_SCAN: Gerber changed before policy re-evaluation.');
      if (!pkg.sourceSha256) throw new Error('GERBER_INPUT_INVALID: expected a readable Gerber ZIP or directory within limits.');
      gerberAttachment = { path, sourceSha256: pkg.sourceSha256 };
      snapshot = { ...snapshot, gerberData: toGerberDataSummary(pkg, fab.fabProfileId) };
    }
  }

  if (options.signal?.aborted) throw new Error('SCAN_CANCELLED: scan aborted after snapshot collection.');
  if (options.checkpoint) await options.checkpoint();
  options.onAuditStart?.();
  const effectivePolicy = options.policy ?? loadEffectiveBoardPolicy({ projectPath: target.recordPath, explicitPolicyPath: options.policyPath, presetName: options.presetName }).policy;
  const baseOpts = {
    stageSourcePath: target.recordPath, projectRootDir: target.datasheetRootDir, store, allowedRoots: options.allowedRoots, policy: effectivePolicy,
    extraTrustedProfiles: options.extraTrustedProfiles, stages: effectiveStages, fabProfileId: fab.fabProfileId,
    signal: options.signal, disabledRuleIds: options.disabledRuleIds,
  };
  const audit = options.scanMode && options.scanMode !== 'quick'
    ? await runAdaptiveAudit(snapshot, {
        ...baseOpts, scanMode: options.scanMode, externalLookupBudgetMs: options.externalLookupBudgetMs,
        externalRequestTimeoutMs: options.externalRequestTimeoutMs, maxConcurrentExternalRequests: options.maxConcurrentExternalRequests,
        dynamicCacheDir: options.dynamicCacheDir, localDatasheets: options.localDatasheets,
      })
    : runDeterministicAuditWithCoverage(snapshot, baseOpts);

  if (options.checkpoint) await options.checkpoint();
  const findings = audit.findings.map((f, idx) => { const fp = findingFingerprint(f); return { ...f, fingerprint: fp, findingId: findingIdFromFingerprint(fp, idx) }; });
  const isTargetFile = isArchive || (standaloneGerber && existsSync(target.recordPath) && !statSync(target.recordPath).isDirectory());
  if ((isTargetFile ? computeFileHash(target.recordPath) : computeDirectoryHash(target.recordPath)) !== target.sourceHash) {
    throw new Error('SOURCE_CHANGED_DURING_SCAN: project changed during collection or audit; rescan required.');
  }

  const cov = audit.coverage;
  const scanRecord = {
    projectProof: projectProofV1(target.recordPath, target.sourceHash),
    boardDigest: boardDigest(snapshot),
    scanId: generateId('scan'), projectId: target.projectId, projectPath: target.recordPath,
    sourceHash: target.sourceHash, createdAt: new Date().toISOString(), edaExecuted, snapshot, findings,
    formatValidationProblems, formatValidationWarnings,
    ...(effectiveStages ? { stages: effectiveStages } : {}), ...fab,
    ...(gerberAttachment ? { gerberAttachment } : {}),
    ...(cov.stageHashes ? { stageHashes: cov.stageHashes } : {}), ...(cov.stageSummaries ? { stageSummaries: cov.stageSummaries } : {}),
    ...(cov.provenance ? { provenance: cov.provenance } : {}), ...(cov.overallReleaseVerdict ? { overallReleaseVerdict: cov.overallReleaseVerdict } : {}),
    ...(cov.missingOperatingConditions?.length ? { missingOperatingConditions: cov.missingOperatingConditions } : {}),
    reviewStatus: assessReviewStatus({ ...snapshot, formatValidationProblems }, findings, cov),
    ...(!standaloneGerber ? { snapshotCacheSchemaVersion: SNAPSHOT_CACHE_SCHEMA_VERSION, edaBinaryFingerprint } : {}),
  };
  if (options.signal?.aborted) throw new Error('SCAN_CANCELLED: scan aborted before persistence.');
  if (!options.deferPersistence) {
    if (gerberAttachment && !attachmentCurrent(gerberAttachment))
      throw new Error('SOURCE_CHANGED_DURING_SCAN: Gerber attachment changed.');
    persistScan(store, scanRecord);
  }
  return { ...scanRecord, coverage: cov };
}

export function persistScan(store: WorkflowStore, scan: ScanRecord): void {
  store.saveScan(scan);
  store.appendAudit({
    event: 'SCAN_COMPLETED', scanId: scan.scanId, projectId: scan.projectId,
    sourceHash: scan.sourceHash, findingCount: scan.findings.length, edaExecuted: scan.edaExecuted,
  });
}
