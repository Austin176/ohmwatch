// SPDX-License-Identifier: AGPL-3.0-only
import { withFileLock } from './stateFiles.ts';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, fstatSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { ReviewStatus } from '../analyzer/reviewStatus.ts';
import type { AuditFinding } from '../analyzer/rules.ts';
import type { ReviewStage } from '../analyzer/ruleContract.ts';
import type { StageDependencyHashes } from '../analyzer/stageInvalidation.ts';
import type { AuditProvenance, OverallReleaseVerdict, StageExecutionSummary } from '../analyzer/types.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { validateFixOperation, type AssignDesignatorOperation, type FixOperation } from '../fixer/operations.ts';
import type { DetectedPackageResult } from '../fixer/passiveCatalog.ts';
import { isSameOrInside, isUncPath, resolveTrustedProjectPath, stripWinExtendedPrefix, type PathGuardOptions } from './pathGuard.ts';

export type RunState =
  | 'CREATED' | 'SCANNING' | 'PLANNING' | 'AWAITING_APPROVAL' | 'APPROVED'
  | 'APPLYING' | 'VERIFYING' | 'SUCCEEDED' | 'REJECTED' | 'EXPIRED'
  | 'FAILED' | 'CANCELLED' | 'ROLLED_BACK' | 'VERIFY_INCOMPLETE' | 'TIMED_OUT' | 'CLEANED';

export type { AssignDesignatorOperation };
export type Operation = FixOperation;

export interface FixPlan {
  schemaVersion: 1;
  planId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  baselineScanId: string;
  operations: Operation[];
  packageInfo?: DetectedPackageResult;
  excluded?: Array<{ componentId: string; reason: string }>;
  manualSuggestions: string[];
  createdAt: string;
  expiresAt: string;
  policyVersion: string;
  plannedBy?: string;
  planHash: string;
}

export interface ApprovalRecord {
  approvalId: string;
  planId: string;
  planHash: string;
  sourceHash: string;
  actorId: string;
  sessionId: string;
  decision: 'APPROVED' | 'REJECTED' | 'CANCELLED';
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export type DatasheetApprovalKeyProtection = 'windows-dpapi-current-user' | 'posix-0600-keyfile';

export interface DatasheetProfileApprovalRecord {
  schemaVersion: 1;
  approvalId: string;
  projectId: string;
  projectPath: string;
  profileId: string;
  profileSha256: string;
  documentPath: string;
  documentSource: string;
  documentRevision: string;
  documentSha256: string;
  actorId: string;
  identitySource: 'os_local_user';
  sessionId: string;
  decision: 'APPROVED' | 'REVOKED' | 'REJECTED';
  createdAt: string;
  expiresAt?: string;
  notes?: string;
  macAlgorithm: 'hmac-sha256';
  keyProtection: DatasheetApprovalKeyProtection;
  recordMac: string;
}

export interface VerifyResult {
  status: 'PASS' | 'FAIL' | 'INCOMPLETE';
  sourceUnchanged: boolean;
  beforeScanId: string;
  afterScanId?: string;
  resolved: string[];
  improvements?: string[];
  newFindings: string[];
  regressions: string[];
  limitations: string[];
  pcbSyncRequired?: boolean;
  pcbSyncNote?: string;
}

export interface ScanRecord {
  projectProof?: string;
  boardDigest?: string;
  scanId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  createdAt: string;
  edaExecuted: boolean;
  snapshot: ProjectSnapshot;
  reviewStatus?: ReviewStatus;
  formatValidationProblems?: number;
  formatValidationWarnings?: number;
  snapshotCacheSchemaVersion?: number;
  edaBinaryFingerprint?: string;
  stages?: ReviewStage[];
  fabProfileId?: string;
  stageHashes?: StageDependencyHashes;
  stageSummaries?: Record<ReviewStage, StageExecutionSummary>;
  provenance?: AuditProvenance;
  overallReleaseVerdict?: OverallReleaseVerdict;
  missingOperatingConditions?: string[];
  findings: Array<AuditFinding & { findingId: string; fingerprint: string }>;
}

export interface RunRecord {
  runId: string;
  planId: string;
  projectId: string;
  sourceHashBefore: string;
  state: RunState;
  actorId?: string;
  approvalId?: string;
  isolatedContainerDir?: string;
  publishedOutputDir?: string;
  exportedEpro2Path?: string;
  exportedPngPaths?: string[];
  orphanedSessionId?: string;
  orphanedContainerDir?: string;
  appliedOperationIds: string[];
  verifyResult?: VerifyResult;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export const generateId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;

export function canonicalJson(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Security error [INVALID_PLAN]: non-finite number (NaN/Infinity) is prohibited in canonicalJson.');
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

export function computePlanHash(plan: Omit<FixPlan, 'planHash'> & { planHash?: string }): string {
  const { planHash: _ignored, ...rest } = plan;
  return createHash('sha256').update(canonicalJson(rest), 'utf-8').digest('hex');
}

export const computeDatasheetProfileHash = (profile: unknown): string =>
  createHash('sha256').update(canonicalJson(profile), 'utf-8').digest('hex');

export function assertValidPlanIntegrity(plan: FixPlan): void {
  if (!plan || plan.schemaVersion !== 1) throw new Error('Security error [INVALID_PLAN]: unsupported plan schema version.');
  if (!Array.isArray(plan.operations)) throw new Error('Security error [INVALID_PLAN]: operations must be an array.');
  for (const op of plan.operations) validateFixOperation(op);
  if (plan.planHash !== computePlanHash(plan)) {
    throw new Error('Security error [PLAN_HASH_MISMATCH]: FixPlan appears tampered after creation.');
  }
}

function redactAuditValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/(https?:\/\/)([^/\s:@]+:[^/\s@]+@)/gi, '$1[REDACTED]@')
      .replace(/([?&](?:key|api[_-]?key|apikey|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
      .replace(/(Bearer\s+|sk-|AIza|x-api-key[=:\s]+|api[_-]?key[=:\s]+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redactAuditValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const count = /^(?:maxOutputTokens|inputTokens|outputTokens|reasoningTokens|completionTokens|inputTokenCount|outputTokenCount)$/.test(k)
        && (v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0));
      out[k] = !count && /token|secret|apikey|api_key|x-api-key|password|authorization/i.test(k) ? '[REDACTED]' : redactAuditValue(v);
    }
    return out;
  }
  return value;
}

function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode });
  if (process.platform !== 'win32') {
    try { chmodSync(tmpPath, mode); } catch { /* best-effort */ }
  }
  renameSync(tmpPath, filePath);
}

function writeExclusiveHardenedJson(filePath: string, data: unknown, label: string, collisionError?: string): void {
  let fd: number;
  try {
    fd = openSync(filePath, 'wx', 0o600);
  } catch (err) {
    if (collisionError) throw new Error(collisionError);
    throw err;
  }
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2), 'utf-8');
  } finally {
    closeSync(fd);
  }
  try {
    assertPathPermissionsHardened(filePath, false, label);
  } catch (err) {
    try { unlinkSync(filePath); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

function safeReadJson<T>(filePath: string): T {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch (err) {
    throw new Error(`Security error [STATE_CORRUPTED]: failed to parse state file "${filePath}" (${err instanceof Error ? err.message : String(err)}).`);
  }
}

export function resolveDefaultUserStateDir(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA?.trim();
    return resolve(join(local && isAbsolute(local) ? local : join(homedir(), 'AppData', 'Local'), 'OhmWatch', 'state'));
  }
  if (process.platform === 'darwin') return resolve(join(homedir(), 'Library', 'Application Support', 'OhmWatch', 'state'));
  const xdgState = process.env.XDG_STATE_HOME?.trim();
  if (xdgState && isAbsolute(xdgState)) return resolve(join(xdgState, 'ohmwatch', 'state'));
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  if (xdgData && isAbsolute(xdgData)) return resolve(join(xdgData, 'ohmwatch', 'state'));
  return resolve(join(homedir(), '.local', 'state', 'ohmwatch'));
}

function assertNoSymlinksAlongPath(targetPath: string, label: string): void {
  for (let cur = stripWinExtendedPrefix(resolve(targetPath)); ; ) {
    if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Security error [SYMLINK_REJECTED]: ${label} or its ancestor cannot be a symbolic link / junction: ${cur}`);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function resolveRealPathAllowingMissingTail(inputPath: string, label: string): string {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
    throw new Error(`Security error [INVALID_STATE_DIR]: ${label} must be a non-empty valid path.`);
  }
  if (isUncPath(inputPath)) throw new Error(`Security error [UNC_PATH_REJECTED]: ${label} cannot be a UNC network path: ${inputPath}`);
  const abs = stripWinExtendedPrefix(resolve(inputPath.trim()));
  assertNoSymlinksAlongPath(abs, label);

  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? stripWinExtendedPrefix(realpathSync(cur)) : cur;
  return tail.length > 0 ? resolve(realBase, ...tail) : realBase;
}

export function assertStateDirIsolatedFromProject(
  stateDir: string,
  projectPath: string,
  options?: PathGuardOptions,
): { realStateDir: string; realProjectDir: string } {
  const realStateDir = resolveRealPathAllowingMissingTail(stateDir, 'stateDir');
  const rawProj = resolveRealPathAllowingMissingTail(projectPath, 'projectPath');
  const projTarget = existsSync(rawProj) && lstatSync(rawProj).isFile() ? dirname(rawProj) : rawProj;
  const realProjectDir = resolveTrustedProjectPath(projTarget, {
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true,
  }).realPath;

  const lexState = stripWinExtendedPrefix(resolve(stateDir));
  const lexProj = stripWinExtendedPrefix(resolve(projTarget));
  if (isSameOrInside(realProjectDir, realStateDir) || isSameOrInside(lexProj, lexState)) {
    throw new Error(`Security error [STATE_DIR_INSIDE_PROJECT]: state directory (${realStateDir}) must not reside inside target project (${realProjectDir}).`);
  }
  if (isSameOrInside(realStateDir, realProjectDir) || isSameOrInside(lexState, lexProj)) {
    throw new Error(`Security error [STATE_DIR_OVERLAPS_PROJECT]: state directory (${realStateDir}) must not contain target project (${realProjectDir}).`);
  }

  const envTmp = process.env.OHMWATCH_TMP_DIR?.trim();
  if (envTmp) {
    const realTmp = resolveRealPathAllowingMissingTail(envTmp, 'OHMWATCH_TMP_DIR');
    const lexTmp = stripWinExtendedPrefix(resolve(envTmp));
    if (
      isSameOrInside(realProjectDir, realTmp) || isSameOrInside(realTmp, realProjectDir) ||
      isSameOrInside(lexProj, lexTmp) || isSameOrInside(lexTmp, lexProj)
    ) {
      throw new Error(`Security error [TMP_DIR_OVERLAPS_PROJECT]: OHMWATCH_TMP_DIR (${realTmp}) must not reside inside or overlap target project (${realProjectDir}).`);
    }
  }
  return { realStateDir, realProjectDir };
}

let cachedWindowsUserSid: string | null | undefined;
const hardenedWindowsDirs = new Set<string>();
const cachedHmacKeys = new Map<string, { mtimeMs: number; size: number; key: Buffer; protection: DatasheetApprovalKeyProtection }>();

function getWindowsCurrentUserSid(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedWindowsUserSid !== undefined) return cachedWindowsUserSid;
  const res = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf-8', timeout: 5000 });
  const m = res.status === 0 && res.stdout ? res.stdout.match(/,\s*"(S-1-[0-9-]+)"/) : null;
  return (cachedWindowsUserSid = m?.[1] ?? null);
}

const UNTRUSTED_WINDOWS_ACE_RE =
  /(?:^|\\)(?:everyone|users|authenticated users|anonymous logon|world|guests|domain users|所有人)\s*:/i;

export function verifyWindowsAclOutput(targetPath: string, icaclsStdout: string, expectedUsername: string): { ok: boolean; reason?: string } {
  const rawLines = icaclsStdout.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return { ok: false, reason: 'icacls returned empty ACL output' };

  const targetLower = targetPath.toLowerCase();
  const aceLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i].trim();
    if (i === 0 && line.toLowerCase().startsWith(targetLower)) line = line.slice(targetPath.length).trim();
    if (line && line.includes(':') && line.endsWith(')')) aceLines.push(line);
  }
  if (aceLines.length === 0) return { ok: false, reason: 'no parseable ACE entries found in icacls output' };
  if (aceLines.length > 2) return { ok: false, reason: `unexpected extra ACE entries (${aceLines.length}): ${aceLines.join('; ')}` };

  let hasCurrentUser = false;
  const userLower = expectedUsername.trim().toLowerCase();
  for (const ace of aceLines) {
    if (/\(I\)/i.test(ace)) return { ok: false, reason: `inherited ACE still present after /inheritance:r: ${ace}` };
    if (UNTRUSTED_WINDOWS_ACE_RE.test(ace)) return { ok: false, reason: `broad/untrusted principal still present in ACL: ${ace}` };
    const idx = ace.indexOf(':');
    const principal = (idx > 0 ? ace.slice(0, idx) : ace).trim().toLowerCase();
    if (userLower && (principal === userLower || principal.endsWith(`\\${userLower}`))) hasCurrentUser = true;
  }
  return hasCurrentUser
    ? { ok: true }
    : { ok: false, reason: `current user "${expectedUsername}" missing from verified ACL: ${aceLines.join('; ')}` };
}

export function hardenPathPermissions(targetPath: string, isDir: boolean): { applied: boolean; mechanism: string; detail?: string } {
  if (!existsSync(targetPath)) return { applied: false, mechanism: 'not_found', detail: `target path does not exist: ${targetPath}` };
  if (process.platform !== 'win32') {
    const expected = isDir ? 0o700 : 0o600;
    try {
      chmodSync(targetPath, expected);
    } catch (err) {
      return { applied: false, mechanism: 'posix-chmod-failed', detail: err instanceof Error ? err.message : String(err) };
    }
    try {
      const mode = lstatSync(targetPath).mode;
      if ((mode & 0o077) !== 0 || (mode & 0o777) !== expected) {
        return { applied: false, mechanism: 'posix-mode-verification-failed', detail: `expected mode 0o${expected.toString(8)}, observed 0o${(mode & 0o777).toString(8)} on ${targetPath}` };
      }
    } catch (err) {
      return { applied: false, mechanism: 'posix-mode-verification-failed', detail: err instanceof Error ? err.message : String(err) };
    }
    return { applied: true, mechanism: isDir ? 'posix-chmod-0700' : 'posix-chmod-0600' };
  }

  const cacheKey = `${isDir ? 'D' : 'F'}:${targetPath.toLowerCase()}`;
  if (hardenedWindowsDirs.has(cacheKey)) return { applied: true, mechanism: 'windows-icacls-user-system-only' };
  const check = () => {
    const result = spawnSync('icacls', [targetPath], { encoding: 'utf-8', timeout: 10_000 });
    if (result.status !== 0 || !result.stdout) return false;
    if (!verifyWindowsAclOutput(targetPath, result.stdout, resolveTrustedLocalOperator().actorId).ok) return false;
    const grants = result.stdout.split(/\r?\n/).filter(line => line.includes(':('));
    return grants.length === 2 && grants.some(line => /\\SYSTEM:/i.test(line)) &&
      grants.every(line => line.trimEnd().endsWith(isDir ? ':(OI)(CI)(F)' : ':(F)'));
  };
  const success = () => {
    hardenedWindowsDirs.add(cacheKey);
    return { applied: true, mechanism: 'windows-icacls-user-system-only' };
  };
  if (check()) return success();
  const parent = isDir ? targetPath : dirname(targetPath);
  const lockRoot = existsSync(join(parent, 'locks')) ? parent : dirname(parent);
  return withFileLock(join(lockRoot, 'locks', 'acl-harden.lock'), () => {
    if (check()) return success();
    const sid = getWindowsCurrentUserSid();
    if (!sid) return { applied: false, mechanism: 'windows-sid-unavailable', detail: 'unable to resolve Windows current user SID via whoami' };
    const perms = isDir ? '(OI)(CI)F' : '(F)';
    const applyRes = spawnSync(
      'icacls',
      [
        targetPath,
        '/inheritance:r',
        '/remove', '*S-1-5-32-544',
        '/remove', '*S-1-5-32-545',
        '/remove', '*S-1-5-11',
        '/remove', '*S-1-1-0',
        '/remove', '*S-1-3-0',
        '/grant:r', `*${sid}:${perms}`,
        '/grant:r', `*S-1-5-18:${perms}`,
      ],
      { encoding: 'utf-8', timeout: 10_000 },
    );
    if (applyRes.status !== 0) {
      return { applied: false, mechanism: 'windows-icacls-failed', detail: (applyRes.stderr || applyRes.stdout || `icacls exited with status ${String(applyRes.status)}`).trim() };
    }
    if (!check()) return { applied: false, mechanism: 'windows-acl-verification-failed', detail: 'ACL did not match user and SYSTEM full access' };
    return success();
  });
}

export function assertPathPermissionsHardened(targetPath: string, isDir: boolean, label: string): { applied: true; mechanism: string } {
  const res = hardenPathPermissions(targetPath, isDir);
  if (!res.applied) {
    const code = res.mechanism === 'windows-sid-unavailable' ? 'WINDOWS_SID_UNAVAILABLE'
      : res.mechanism.startsWith('windows-') ? 'WINDOWS_ACL_HARDEN_FAILED'
      : res.mechanism.startsWith('posix-') ? 'POSIX_PERMISSIONS_HARDEN_FAILED'
      : 'PERMISSIONS_HARDEN_FAILED';
    throw new Error(`Security error [${code}]: failed to harden permissions on ${label} (${targetPath}) via ${res.mechanism}${res.detail ? `: ${res.detail}` : ''}.`);
  }
  return { applied: true, mechanism: res.mechanism };
}

function runWindowsDpapi(mode: 'Protect' | 'Unprotect', inputBase64: string): string | null {
  if (process.platform !== 'win32') return null;
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    `$in = [Convert]::FromBase64String($env:OW_DPAPI_B64); ` +
    `$out = [System.Security.Cryptography.ProtectedData]::${mode}($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    '[Console]::Out.Write([Convert]::ToBase64String($out))';
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8', timeout: 15_000, env: { ...process.env, OW_DPAPI_B64: inputBase64 },
  });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

export interface WorkflowStoreOptions {
  projectPath?: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
}

function auditTail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    let offset = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    while (offset > 0) {
      const chunk = Buffer.alloc(Math.min(4096, offset));
      offset -= chunk.length;
      if (readSync(fd, chunk, 0, chunk.length, offset) !== chunk.length) throw new Error('Incomplete audit read');
      chunks.unshift(chunk);
      // Ignore the terminating newline. Decode only after joining split UTF-8 characters.
      if (chunk.lastIndexOf(10, chunks.length === 1 ? chunk.length - 2 : chunk.length - 1) >= 0 && chunk.length > 1) break;
    }
    const tail = Buffer.concat(chunks).toString('utf8').trimEnd();
    return tail.slice(tail.lastIndexOf('\n') + 1);
  } finally { closeSync(fd); }
}

export class WorkflowStore {
  readonly stateDir: string;
  readonly scansDir: string;
  readonly plansDir: string;
  readonly approvalsDir: string;
  readonly datasheetApprovalsDir: string;
  readonly keysDir: string;
  readonly llmOutputsDir: string;
  readonly runsDir: string;
  readonly locksDir: string;
  readonly auditLogPath: string;

  constructor(stateDir?: string, options?: WorkflowStoreOptions) {
    const raw = typeof stateDir === 'string' && stateDir.trim()
      ? stateDir.trim()
      : process.env.OHMWATCH_STATE_DIR?.trim() || resolveDefaultUserStateDir();
    const realStateDir = resolveRealPathAllowingMissingTail(raw, 'stateDir');
    if (options?.projectPath) {
      assertStateDirIsolatedFromProject(realStateDir, options.projectPath, {
        allowedRoots: options.allowedRoots, enforceAllowedRoots: options.enforceAllowedRoots,
      });
    }
    this.stateDir = realStateDir;
    this.scansDir = join(realStateDir, 'scans');
    this.plansDir = join(realStateDir, 'plans');
    this.approvalsDir = join(realStateDir, 'approvals');
    this.datasheetApprovalsDir = join(realStateDir, 'datasheet-approvals');
    this.keysDir = join(realStateDir, 'keys');
    this.llmOutputsDir = join(realStateDir, 'llm-outputs');
    this.runsDir = join(realStateDir, 'runs');
    this.locksDir = join(realStateDir, 'locks');
    this.auditLogPath = join(realStateDir, 'audit.jsonl');

    for (const d of [
      this.stateDir, this.scansDir, this.plansDir, this.approvalsDir,
      this.datasheetApprovalsDir, this.keysDir, this.llmOutputsDir, this.runsDir, this.locksDir,
    ]) {
      assertNoSymlinksAlongPath(d, `state subdirectory (${basename(d)})`);
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    this.hardenApprovalStorePermissions();
  }

  assertIsolatedFromProject(projectPath: string, allowedRoots?: string[], enforceAllowedRoots = true): { realStateDir: string; realProjectDir: string } {
    assertNoSymlinksAlongPath(this.stateDir, 'stateDir');
    assertNoSymlinksAlongPath(this.datasheetApprovalsDir, 'datasheetApprovalsDir');
    assertNoSymlinksAlongPath(this.keysDir, 'keysDir');
    return assertStateDirIsolatedFromProject(this.stateDir, projectPath, { allowedRoots, enforceAllowedRoots });
  }

  hardenApprovalStorePermissions(): { stateDir: string; approvalsDir: string; keysDir: string } {
    return {
      stateDir: assertPathPermissionsHardened(this.stateDir, true, 'stateDir').mechanism,
      approvalsDir: assertPathPermissionsHardened(this.datasheetApprovalsDir, true, 'datasheetApprovalsDir').mechanism,
      keysDir: assertPathPermissionsHardened(this.keysDir, true, 'keysDir').mechanism,
    };
  }

  private approvalKeyFilePath(): string { return join(this.keysDir, 'approval-hmac.key'); }

  loadExistingApprovalHmacKey(): { key: Buffer; protection: DatasheetApprovalKeyProtection } | null {
    assertNoSymlinksAlongPath(this.keysDir, 'keysDir');
    const keyFile = this.approvalKeyFilePath();
    if (!existsSync(keyFile)) return null;
    const st = lstatSync(keyFile);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Security error [SYMLINK_REJECTED]: approval key file is not a regular file: ${keyFile}`);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(`Security error [INSECURE_KEY_PERMISSIONS]: approval key file must not be accessible by group/others: ${keyFile}`);
    }
    const cacheKey = keyFile.toLowerCase();
    const cached = cachedHmacKeys.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return { key: cached.key, protection: cached.protection };

    const parsed = safeReadJson<{ version?: number; protection?: DatasheetApprovalKeyProtection; protectedKeyBase64?: string; keyHex?: string }>(keyFile);
    if (!parsed || parsed.version !== 1) throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: unsupported approval key file version.');
    let key: Buffer;
    let protection: DatasheetApprovalKeyProtection;
    if (parsed.protection === 'windows-dpapi-current-user') {
      if (process.platform !== 'win32' || typeof parsed.protectedKeyBase64 !== 'string' || !parsed.protectedKeyBase64.trim()) {
        throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: invalid Windows DPAPI approval key envelope.');
      }
      const rawB64 = runWindowsDpapi('Unprotect', parsed.protectedKeyBase64.trim());
      const unprotected = rawB64 ? Buffer.from(rawB64, 'base64') : null;
      if (!unprotected || unprotected.length !== 32) {
        throw new Error('Security error [APPROVAL_KEY_DECRYPT_FAILED]: failed to unprotect Windows DPAPI approval key.');
      }
      key = unprotected;
      protection = 'windows-dpapi-current-user';
    } else if (parsed.protection === 'posix-0600-keyfile') {
      if (typeof parsed.keyHex !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.keyHex)) {
        throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: invalid hex key material.');
      }
      key = Buffer.from(parsed.keyHex, 'hex');
      protection = 'posix-0600-keyfile';
    } else {
      throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: unknown key protection mode.');
    }
    cachedHmacKeys.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, key, protection });
    return { key, protection };
  }

  getOrCreateApprovalHmacKey(): { key: Buffer; protection: DatasheetApprovalKeyProtection } {
    this.hardenApprovalStorePermissions();
    const existing = this.loadExistingApprovalHmacKey();
    if (existing) return existing;

    const key = randomBytes(32);
    const keyFile = this.approvalKeyFilePath();
    let protection: DatasheetApprovalKeyProtection;
    let payload: Record<string, unknown>;
    if (process.platform === 'win32') {
      const protectedKeyBase64 = runWindowsDpapi('Protect', key.toString('base64'));
      if (!protectedKeyBase64) throw new Error('Security error [APPROVAL_KEY_PROTECT_FAILED]: Windows DPAPI CurrentUser protection failed.');
      protection = 'windows-dpapi-current-user';
      payload = { version: 1, protection, protectedKeyBase64, createdAt: new Date().toISOString() };
    } else {
      protection = 'posix-0600-keyfile';
      payload = { version: 1, protection, keyHex: key.toString('hex'), createdAt: new Date().toISOString() };
    }
    writeExclusiveHardenedJson(keyFile, payload, 'approvalKeyFile');
    const st = lstatSync(keyFile);
    cachedHmacKeys.set(keyFile.toLowerCase(), { mtimeMs: st.mtimeMs, size: st.size, key, protection });
    return { key, protection };
  }

  private safeId(id: string): string {
    if (!/^[a-zA-Z0-9_-]{3,80}$/.test(id)) throw new Error(`Security error [INVALID_ID]: malformed identifier "${id}".`);
    return id;
  }

  private readJsonById<T>(dir: string, id: string): T | null {
    const file = join(dir, `${this.safeId(id)}.json`);
    return existsSync(file) ? safeReadJson<T>(file) : null;
  }

  private writeJsonById(dir: string, id: string, data: unknown): string {
    const file = join(dir, `${this.safeId(id)}.json`);
    atomicWriteJson(file, data);
    return file;
  }

  private static readonly latestScanByHashCache = new Map<string, string>();
  private static readonly MAX_LATEST_SCAN_CACHE_ENTRIES = 4096;

  private static rememberLatestScan(key: string, scanId: string): void {
    if (!WorkflowStore.latestScanByHashCache.has(key) && WorkflowStore.latestScanByHashCache.size >= WorkflowStore.MAX_LATEST_SCAN_CACHE_ENTRIES) {
      const oldest = WorkflowStore.latestScanByHashCache.keys().next().value;
      if (typeof oldest === 'string') WorkflowStore.latestScanByHashCache.delete(oldest);
    }
    WorkflowStore.latestScanByHashCache.set(key, scanId);
  }

  private scanHashCacheKey(projectPath: string, sourceHash: string): string {
    const norm = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
    return `${norm(this.stateDir)}\0${norm(projectPath)}\0${sourceHash}`;
  }

  saveScan(scan: ScanRecord): void {
    this.writeJsonById(this.scansDir, scan.scanId, scan);
    if (scan.projectPath && scan.sourceHash) {
      WorkflowStore.rememberLatestScan(this.scanHashCacheKey(scan.projectPath, scan.sourceHash), scan.scanId);
    }
  }

  getScan(scanId: string): ScanRecord | null { return this.readJsonById<ScanRecord>(this.scansDir, scanId); }

  findLatestScanByHash(projectPath: string, sourceHash: string): ScanRecord | null {
    const key = this.scanHashCacheKey(projectPath, sourceHash);
    const cachedId = WorkflowStore.latestScanByHashCache.get(key);
    if (cachedId) {
      const rec = this.getScan(cachedId);
      if (rec && rec.scanId === cachedId && rec.projectPath === projectPath && rec.sourceHash === sourceHash) return rec;
      WorkflowStore.latestScanByHashCache.delete(key);
    }
    if (!existsSync(this.scansDir)) return null;
    let best: ScanRecord | null = null;
    for (const name of readdirSync(this.scansDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = safeReadJson<ScanRecord>(join(this.scansDir, name));
        if (rec.projectPath === projectPath && rec.sourceHash === sourceHash && (!best || rec.createdAt > best.createdAt)) best = rec;
      } catch { /* ignore unreadable scan records */ }
    }
    if (best) WorkflowStore.rememberLatestScan(key, best.scanId);
    return best;
  }

  savePlan(plan: FixPlan): void { this.writeJsonById(this.plansDir, plan.planId, plan); }
  getPlan(planId: string): FixPlan | null { return this.readJsonById<FixPlan>(this.plansDir, planId); }
  saveApproval(approval: ApprovalRecord): void { this.writeJsonById(this.approvalsDir, approval.approvalId, approval); }

  listApprovalsForPlan(planId: string): ApprovalRecord[] {
    this.safeId(planId);
    if (!existsSync(this.approvalsDir)) return [];
    const matched: ApprovalRecord[] = [];
    for (const name of readdirSync(this.approvalsDir)) {
      if (!name.endsWith('.json')) continue;
      const rec = safeReadJson<ApprovalRecord>(join(this.approvalsDir, name));
      if (rec.planId === planId) matched.push(rec);
    }
    return matched.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
  }

  getApproval(planId: string): ApprovalRecord | null {
    const history = this.listApprovalsForPlan(planId);
    if (history.length === 0) return null;
    return history.find((a) => Boolean(a.consumedAt)) ?? history[history.length - 1];
  }

  saveDatasheetApproval(record: DatasheetProfileApprovalRecord): void {
    assertNoSymlinksAlongPath(this.datasheetApprovalsDir, 'datasheetApprovalsDir');
    this.hardenApprovalStorePermissions();
    const safeApprovalId = this.safeId(record.approvalId);
    const file = join(this.datasheetApprovalsDir, `${safeApprovalId}.json`);
    const collisionMsg = `Security error [APPROVAL_ID_COLLISION]: datasheet approvalId "${safeApprovalId}" already exists and cannot be overwritten.`;
    if (existsSync(file)) throw new Error(collisionMsg);
    writeExclusiveHardenedJson(file, record, 'approvalRecordFile', collisionMsg);
  }

  listDatasheetApprovals(filter?: { projectId?: string; profileId?: string }): DatasheetProfileApprovalRecord[] {
    assertNoSymlinksAlongPath(this.datasheetApprovalsDir, 'datasheetApprovalsDir');
    if (!existsSync(this.datasheetApprovalsDir)) return [];
    const matched: DatasheetProfileApprovalRecord[] = [];
    const seenIds = new Set<string>();
    for (const name of readdirSync(this.datasheetApprovalsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const fullPath = join(this.datasheetApprovalsDir, name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Security error [SYMLINK_REJECTED]: approval entry is not a regular file: ${fullPath}`);
      const rec = safeReadJson<DatasheetProfileApprovalRecord>(fullPath);
      const expectedId = name.slice(0, -5);
      if (!rec || rec.approvalId !== expectedId) {
        throw new Error(`Security error [APPROVAL_FILENAME_MISMATCH]: file "${name}" does not match approvalId "${String(rec?.approvalId ?? '')}".`);
      }
      if (seenIds.has(rec.approvalId)) throw new Error(`Security error [DUPLICATE_APPROVAL_ID]: duplicate approvalId "${rec.approvalId}".`);
      seenIds.add(rec.approvalId);
      if (filter?.projectId && rec.projectId !== filter.projectId) continue;
      if (filter?.profileId && rec.profileId !== filter.profileId) continue;
      matched.push(rec);
    }
    return matched.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
  }

  saveRun(run: RunRecord): void { this.writeJsonById(this.runsDir, run.runId, run); }

  saveUntrustedLlmOutput(record: {
    readonly requestId: string;
    readonly source: 'LLM';
    readonly trustLevel: 'UNTRUSTED';
    readonly validationStatus: 'NOT_YET_VALIDATED';
  }): void {
    if (record.source !== 'LLM' || record.trustLevel !== 'UNTRUSTED' || record.validationStatus !== 'NOT_YET_VALIDATED') {
      throw new Error('Security error [INVALID_UNTRUSTED_LLM_RECORD]: LLM output must carry source=LLM, trustLevel=UNTRUSTED, validationStatus=NOT_YET_VALIDATED.');
    }
    assertNoSymlinksAlongPath(this.llmOutputsDir, 'llmOutputsDir');
    const file = this.writeJsonById(this.llmOutputsDir, record.requestId, record);
    assertPathPermissionsHardened(file, false, 'untrustedLlmOutputFile');
  }

  getUntrustedLlmOutput<T = Record<string, unknown>>(requestId: string): T | null {
    assertNoSymlinksAlongPath(this.llmOutputsDir, 'llmOutputsDir');
    return this.readJsonById<T>(this.llmOutputsDir, requestId);
  }

  getRun(runId: string): RunRecord | null { return this.readJsonById<RunRecord>(this.runsDir, runId); }

  listRuns(): RunRecord[] {
    if (!existsSync(this.runsDir)) return [];
    const out: RunRecord[] = [];
    for (const name of readdirSync(this.runsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      try { out.push(JSON.parse(readFileSync(join(this.runsDir, name), 'utf-8')) as RunRecord); } catch { /* ignore */ }
    }
    return out;
  }

  appendAudit(event: Record<string, unknown>): void {
    withFileLock(join(this.locksDir, 'audit.lock'), () => {
      let auditSeq = 1;
      let prevAuditHash = 'GENESIS';
      if (existsSync(this.auditLogPath)) {
        const tail = auditTail(this.auditLogPath);
        if (tail) {
          const last = JSON.parse(tail);
          auditSeq = Number.isSafeInteger(last.auditSeq) ? last.auditSeq + 1 : readFileSync(this.auditLogPath, 'utf8').trimEnd().split('\n').length + 1;
          prevAuditHash = last.auditHash ?? createHash('sha256').update(tail).digest('hex');
        }
      }
      const base = redactAuditValue({ ts: new Date().toISOString(), ...event }) as Record<string, unknown>;
      if (typeof base.providerId === 'string' && base.providerId.startsWith('openai-compatible:custom:')) {
        base.providerId = 'openai-compatible:custom';
      }
      const payload = { ...base, auditSeq, prevAuditHash };
      const auditHash = createHash('sha256').update(canonicalJson(payload), 'utf-8').digest('hex');
      appendFileSync(this.auditLogPath, JSON.stringify({ ...payload, auditHash }) + '\n', { encoding: 'utf-8', mode: 0o600, flush: true });
    });
  }

  verifyAuditLogIntegrity(): { ok: boolean; entryCount: number; error?: string } {
    if (!existsSync(this.auditLogPath)) return { ok: true, entryCount: 0 };
    const st = lstatSync(this.auditLogPath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, entryCount: 0, error: 'audit log is not a regular file' };
    const raw = readFileSync(this.auditLogPath, 'utf-8').trim();
    if (!raw) return { ok: true, entryCount: 0 };
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let expectedPrev = 'GENESIS';
    for (let i = 0; i < lines.length; i++) {
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(lines[i]) as Record<string, unknown>; } catch {
        return { ok: false, entryCount: i, error: `malformed JSON at audit line ${i + 1}` };
      }
      const { auditHash, ...rest } = parsed;
      if (typeof auditHash !== 'string' || parsed.auditSeq !== i + 1 || parsed.prevAuditHash !== expectedPrev) {
        return { ok: false, entryCount: i, error: `audit chain mismatch at line ${i + 1}` };
      }
      if (createHash('sha256').update(canonicalJson(rest), 'utf-8').digest('hex') !== auditHash) {
        return { ok: false, entryCount: i, error: `audit hash mismatch at line ${i + 1}` };
      }
      expectedPrev = auditHash;
    }
    return { ok: true, entryCount: lines.length };
  }

  lockPathForPlan(planId: string): string { return join(this.locksDir, `${this.safeId(planId)}.lock`); }
}

export function recordHumanApproval(
  store: WorkflowStore,
  params: {
    plan: FixPlan;
    actorId: string;
    sessionId: string;
    decision: 'APPROVED' | 'REJECTED' | 'CANCELLED';
    ttlMs?: number;
    now?: Date;
    enforceIndependentActor?: boolean;
  },
): ApprovalRecord {
  assertValidPlanIntegrity(params.plan);
  const actorId = params.actorId.trim();
  if (!actorId) throw new Error('Security error [INVALID_ACTOR]: actorId is required for human approval.');
  const sessionId = params.sessionId.trim();
  if (!sessionId) throw new Error('Security error [INVALID_SESSION]: sessionId is required for human approval.');

  const existingHistory = store.listApprovalsForPlan(params.plan.planId);
  if (existingHistory.some((a) => Boolean(a.consumedAt))) {
    throw new Error(`Security error [APPROVAL_ALREADY_CONSUMED]: plan ${params.plan.planId} already has a consumed approval and cannot be re-approved.`);
  }
  const sameActorAsPlanner = Boolean(params.plan.plannedBy && params.plan.plannedBy === actorId);
  if (params.enforceIndependentActor && sameActorAsPlanner) {
    throw new Error(`Security error [SAME_ACTOR_FORBIDDEN]: approver "${actorId}" must be independent from planner "${params.plan.plannedBy}".`);
  }

  const now = params.now ?? new Date();
  const record: ApprovalRecord = {
    approvalId: generateId('apr'),
    planId: params.plan.planId,
    planHash: params.plan.planHash,
    sourceHash: params.plan.sourceHash,
    actorId,
    sessionId,
    decision: params.decision,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (params.ttlMs ?? 10 * 60 * 1000)).toISOString(),
  };
  store.saveApproval(record);
  store.appendAudit({
    event: 'APPROVAL_RECORDED', ...record, sameActorAsPlanner, priorDecisionsCount: existingHistory.length,
  });
  return record;
}

const DEFAULT_STALE_LOCK_MS = 60_000;

function isLockStale(lockPath: string, nowMs: number, staleLockMs: number): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf-8').trim();
    const parsed = raw ? (JSON.parse(raw) as { createdAt?: string }) : null;
    if (parsed?.createdAt) {
      const age = nowMs - Date.parse(parsed.createdAt);
      if (Number.isFinite(age)) return age > staleLockMs;
    }
  } catch { /* fall through to mtime */ }
  try { return nowMs - statSync(lockPath).mtimeMs > staleLockMs; } catch { return false; }
}

export function consumeApprovalAtomic(
  store: WorkflowStore,
  params: { planId: string; expectedPlanHash: string; expectedSourceHash: string; now?: Date; staleLockMs?: number },
): ApprovalRecord {
  const lockPath = store.lockPathForPlan(params.planId);
  const now = params.now ?? new Date();
  const staleLockMs = params.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockToken = generateId('lck');
  const lockErr = () => new Error(`Security error [APPROVAL_ALREADY_CONSUMED]: approval for plan ${params.planId} is locked or already being consumed.`);

  const acquireLock = (): number => {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, JSON.stringify({ token: lockToken, pid: process.pid, createdAt: now.toISOString() }), 'utf-8');
      return fd;
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  };

  let fd: number;
  try {
    fd = acquireLock();
  } catch {
    if (!isLockStale(lockPath, now.getTime(), staleLockMs)) throw lockErr();
    try { unlinkSync(lockPath); } catch { /* already removed */ }
    store.appendAudit({ event: 'STALE_LOCK_RECLAIMED', planId: params.planId, lockPath });
    try { fd = acquireLock(); } catch { throw lockErr(); }
  }

  try {
    const approval = store.getApproval(params.planId);
    if (!approval) throw new Error(`Security error [APPROVAL_REQUIRED]: no human approval found for plan ${params.planId}.`);
    if (approval.decision !== 'APPROVED') throw new Error(`Security error [APPROVAL_${approval.decision}]: plan ${params.planId} was ${approval.decision}.`);
    if (approval.consumedAt) throw new Error(`Security error [APPROVAL_ALREADY_CONSUMED]: approval ${approval.approvalId} was already consumed.`);
    if (now.getTime() > Date.parse(approval.expiresAt)) {
      throw new Error(`Security error [APPROVAL_EXPIRED]: approval ${approval.approvalId} expired at ${approval.expiresAt}.`);
    }
    if (approval.planHash !== params.expectedPlanHash) {
      throw new Error('Security error [PLAN_HASH_MISMATCH]: approval planHash does not match current plan.');
    }
    if (approval.sourceHash !== params.expectedSourceHash) {
      throw new Error('Security error [SOURCE_HASH_MISMATCH]: approval sourceHash does not match target project.');
    }
    const consumed: ApprovalRecord = { ...approval, consumedAt: now.toISOString() };
    store.saveApproval(consumed);
    store.appendAudit({ event: 'APPROVAL_CONSUMED', approvalId: consumed.approvalId, planId: consumed.planId, actorId: consumed.actorId, consumedAt: consumed.consumedAt });
    return consumed;
  } finally {
    closeSync(fd);
    try {
      if ((JSON.parse(readFileSync(lockPath, 'utf-8')) as { token?: string }).token === lockToken) unlinkSync(lockPath);
    } catch { /* already removed */ }
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const VALID_DATASHEET_DECISIONS = new Set(['APPROVED', 'REVOKED', 'REJECTED']);
const MAX_DATASHEET_DOC_BYTES = 100 * 1024 * 1024;
const APPROVAL_ID_RE = /^dsapr_[a-zA-Z0-9_-]{4,70}$/;
const PDF_MAGIC_HEADER = Buffer.from('%PDF-', 'ascii');
const SUSPICIOUS_PLACEHOLDER_SOURCE_RE = /^(?:fake|dummy|test-only-placeholder|n\/a|none|unknown|todo|tbd|\.+|-+)$/i;
const FORBIDDEN_APPROVAL_OVERRIDE_KEYS: ReadonlyArray<string> = [
  'isTTY', 'stdinIsTTY', 'stdoutIsTTY', 'askConfirmation', 'print', 'readConfirmation', 'writeOutput', 'permissionOps',
];

const sameCanonicalApprovalPath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export interface TrustedLocalOperatorIdentity {
  readonly actorId: string;
  readonly identitySource: 'os_local_user';
  readonly host: string;
  readonly pid: number;
}

export function resolveTrustedLocalOperator(): TrustedLocalOperatorIdentity {
  let username = '';
  try { username = userInfo().username?.trim() || ''; } catch { username = ''; }
  if (!username) throw new Error('Security error [OPERATOR_IDENTITY_UNAVAILABLE]: failed to resolve local OS operator username.');
  return { actorId: username, identitySource: 'os_local_user', host: hostname(), pid: process.pid };
}

export interface VerifiedDatasheetDocument {
  readonly canonicalPath: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export function verifyDatasheetDocumentFile(documentPath: string, options?: { expectedSha256?: string }): VerifiedDatasheetDocument {
  if (typeof documentPath !== 'string' || !documentPath.trim() || documentPath.includes('\0')) {
    throw new Error('Security error [INVALID_DOCUMENT_PATH]: documentPath must be a non-empty file path.');
  }
  if (isUncPath(documentPath)) throw new Error(`Security error [UNC_PATH_REJECTED]: datasheet documentPath cannot be a UNC path: ${documentPath}`);
  const abs = stripWinExtendedPrefix(resolve(documentPath.trim()));
  if (extname(abs).toLowerCase() !== '.pdf') {
    throw new Error(`Security error [INVALID_DOCUMENT_FORMAT]: datasheet document must have a .pdf extension (received "${basename(abs)}").`);
  }
  if (!existsSync(abs)) throw new Error(`Security error [DOCUMENT_NOT_FOUND]: datasheet document file does not exist: ${abs}`);
  assertNoSymlinksAlongPath(abs, 'datasheet documentPath');
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Security error [INVALID_DOCUMENT_FILE]: datasheet document must be a regular file: ${abs}`);
  if (st.size <= 0) throw new Error(`Security error [EMPTY_DOCUMENT_FILE]: datasheet document file cannot be empty (0 bytes): ${abs}`);
  if (st.size > MAX_DATASHEET_DOC_BYTES) throw new Error(`Security error [DOCUMENT_TOO_LARGE]: datasheet document exceeds ${MAX_DATASHEET_DOC_BYTES} bytes.`);

  const canonicalPath = stripWinExtendedPrefix(realpathSync(abs));
  const buf = readFileSync(canonicalPath);
  if (buf.byteLength < PDF_MAGIC_HEADER.byteLength || !buf.subarray(0, PDF_MAGIC_HEADER.byteLength).equals(PDF_MAGIC_HEADER)) {
    throw new Error(`Security error [INVALID_PDF_HEADER]: datasheet document does not begin with a valid "%PDF-" header: ${canonicalPath}`);
  }
  const sha256 = createHash('sha256').update(buf).digest('hex').toLowerCase();
  if (options?.expectedSha256 !== undefined) {
    const exp = options.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(exp) || exp !== sha256) {
      throw new Error(`Security error [DOCUMENT_HASH_MISMATCH]: actual file SHA-256 (${sha256}) does not match expected documentSha256 (${exp}).`);
    }
  }
  return { canonicalPath, byteLength: buf.byteLength, sha256 };
}

const computeDatasheetApprovalMac = (key: Buffer, unsigned: Omit<DatasheetProfileApprovalRecord, 'recordMac'>): string =>
  createHmac('sha256', key).update(canonicalJson(unsigned), 'utf-8').digest('hex').toLowerCase();

function validateDatasheetApprovalRecordSchema(
  raw: unknown,
  expectedFileApprovalId: string,
): { ok: true; record: DatasheetProfileApprovalRecord } | { ok: false; code: string; reason: string } {
  const err = (code: string, reason: string) => ({ ok: false as const, code, reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return err('APPROVAL_SCHEMA_INVALID', 'approval record is not a plain object');
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== 1) return err('APPROVAL_SCHEMA_INVALID', 'unsupported approval schemaVersion');
  if (typeof r.approvalId !== 'string' || !APPROVAL_ID_RE.test(r.approvalId)) return err('APPROVAL_SCHEMA_INVALID', 'invalid approvalId format');
  if (r.approvalId !== expectedFileApprovalId) {
    return err('APPROVAL_FILENAME_MISMATCH', `filename "${expectedFileApprovalId}.json" does not match approvalId "${r.approvalId}"`);
  }
  for (const f of ['projectId', 'projectPath', 'profileId', 'documentPath', 'documentSource', 'documentRevision', 'actorId', 'sessionId'] as const) {
    if (typeof r[f] !== 'string' || !(r[f] as string).trim()) return err('APPROVAL_SCHEMA_INVALID', `missing or empty required field "${f}"`);
  }
  if (r.identitySource !== 'os_local_user') return err('APPROVAL_SCHEMA_INVALID', 'invalid or missing identitySource');
  if (typeof r.decision !== 'string' || !VALID_DATASHEET_DECISIONS.has(r.decision)) return err('APPROVAL_SCHEMA_INVALID', `invalid decision "${String(r.decision)}"`);
  if (typeof r.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(r.createdAt) || Number.isNaN(Date.parse(r.createdAt))) {
    return err('APPROVAL_SCHEMA_INVALID', 'invalid createdAt ISO timestamp');
  }
  if (r.expiresAt !== undefined && (typeof r.expiresAt !== 'string' || Number.isNaN(Date.parse(r.expiresAt)))) {
    return err('APPROVAL_SCHEMA_INVALID', 'invalid expiresAt ISO timestamp');
  }
  if (typeof r.profileSha256 !== 'string' || !SHA256_HEX_RE.test(r.profileSha256)) return err('APPROVAL_SCHEMA_INVALID', 'invalid profileSha256');
  if (typeof r.documentSha256 !== 'string' || !SHA256_HEX_RE.test(r.documentSha256)) return err('APPROVAL_SCHEMA_INVALID', 'invalid documentSha256');
  if (r.macAlgorithm !== 'hmac-sha256') return err('APPROVAL_MAC_MISSING', 'missing or unsupported macAlgorithm');
  if (r.keyProtection !== 'windows-dpapi-current-user' && r.keyProtection !== 'posix-0600-keyfile') {
    return err('APPROVAL_SCHEMA_INVALID', 'invalid keyProtection metadata');
  }
  if (typeof r.recordMac !== 'string' || !SHA256_HEX_RE.test(r.recordMac)) return err('APPROVAL_MAC_MISSING', 'missing or malformed recordMac');
  return { ok: true, record: raw as DatasheetProfileApprovalRecord };
}

interface InternalConfirmationState {
  readonly actorId: string;
  readonly sessionId: string;
  readonly canonicalProjectPath: string;
  readonly profileId: string;
  readonly profileSha256: string;
  readonly documentPath: string;
  readonly documentSha256: string;
  readonly decision: 'APPROVED' | 'REVOKED' | 'REJECTED';
}

export interface DatasheetHumanConfirmationToken {
  readonly __brand: 'DatasheetHumanConfirmationToken';
  readonly sessionId: string;
}

const TRUSTED_DATASHEET_CONFIRMATIONS = new WeakMap<DatasheetHumanConfirmationToken, InternalConfirmationState>();

function mintConfirmationToken(state: InternalConfirmationState): DatasheetHumanConfirmationToken {
  const token: DatasheetHumanConfirmationToken = Object.freeze({ __brand: 'DatasheetHumanConfirmationToken', sessionId: state.sessionId });
  TRUSTED_DATASHEET_CONFIRMATIONS.set(token, state);
  return token;
}

function requireValidProfileId(profile: unknown): string {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profile must be a plain object.');
  }
  const profileId = typeof (profile as Record<string, unknown>).profileId === 'string' ? ((profile as Record<string, unknown>).profileId as string).trim() : '';
  if (!profileId || profileId.length > 128) throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profileId is required.');
  return profileId;
}

function assertProfileDeclaredShaMatches(profile: Record<string, unknown>, actualSha256: string): void {
  const declared = typeof profile.documentSha256 === 'string' && profile.documentSha256.trim() ? profile.documentSha256.trim() : undefined;
  if (declared && declared.toLowerCase() !== actualSha256) {
    throw new Error(`Security error [DOCUMENT_HASH_MISMATCH]: profile.documentSha256 (${declared}) does not match actual datasheet file SHA-256 (${actualSha256}).`);
  }
}

export interface InteractiveDatasheetApprovalParams {
  store: WorkflowStore;
  projectPath: string;
  profile: Record<string, unknown>;
  documentPath: string;
  documentSource?: string;
  documentRevision?: string;
  decision?: 'APPROVED' | 'REVOKED';
  nonInteractiveYes?: boolean;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  ttlMs?: number;
  now?: Date;
  notes?: string;
  actorId?: string;
  sessionId?: string;
  expectedDocumentSha256?: string;
}

export interface InteractiveDatasheetApprovalSummary {
  readonly canonicalProjectPath: string;
  readonly projectId: string;
  readonly profileId: string;
  readonly profileSha256: string;
  readonly documentPath: string;
  readonly documentByteLength: number;
  readonly documentSha256: string;
  readonly documentSource: string;
  readonly documentRevision: string;
  readonly actorId: string;
  readonly identitySource: 'os_local_user';
  readonly sessionId: string;
  readonly requestedDecision: 'APPROVED' | 'REVOKED';
  readonly confirmationPhrase: string;
  readonly trustScopeDescription: string;
}

export interface InteractiveDatasheetApprovalResult {
  readonly approved: boolean;
  readonly decision: 'APPROVED' | 'REVOKED' | 'REJECTED' | 'CANCELLED';
  readonly record?: DatasheetProfileApprovalRecord;
  readonly summary: InteractiveDatasheetApprovalSummary;
}

export async function executeInteractiveDatasheetApproval(
  params: InteractiveDatasheetApprovalParams,
): Promise<InteractiveDatasheetApprovalResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('Security error [INVALID_APPROVAL_PARAMS]: approval parameters must be a plain object.');
  }
  const rawRecord = params as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_APPROVAL_OVERRIDE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawRecord, key) && rawRecord[key] !== undefined) {
      throw new Error(`Security error [PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN]: production executeInteractiveDatasheetApproval() forbids caller-supplied "${key}"; real interactive TTY I/O is mandatory.`);
    }
  }
  if (params.nonInteractiveYes) throw new Error('Security error [NON_INTERACTIVE_APPROVAL_FORBIDDEN]: --yes / -y is forbidden for datasheet profile approval.');
  if (process.stdin.isTTY !== true) throw new Error('Security error [TTY_REQUIRED]: stdin is not an interactive TTY (piped or redirected input is forbidden for datasheet profile approval).');
  if (process.stdout.isTTY !== true) throw new Error('Security error [TTY_REQUIRED]: stdout is not an interactive TTY (redirected output is forbidden; approval summary must be displayed on a real terminal).');

  const operator = resolveTrustedLocalOperator();
  if (params.actorId !== undefined && params.actorId.trim() !== operator.actorId) {
    throw new Error(`Security error [FORGED_ACTOR_IDENTITY]: caller actorId "${params.actorId}" does not match trusted local OS operator "${operator.actorId}".`);
  }
  if (params.sessionId !== undefined) {
    throw new Error('Security error [FORGED_SESSION_IDENTITY]: caller-supplied sessionId is forbidden; interactive TTY sessionId is minted internally.');
  }

  const profileId = requireValidProfileId(params.profile);
  const { realProjectDir } = params.store.assertIsolatedFromProject(params.projectPath, params.allowedRoots, params.enforceAllowedRoots ?? true);
  params.store.hardenApprovalStorePermissions();

  const projectId = basename(realProjectDir);
  const profileSha256 = computeDatasheetProfileHash(params.profile);
  const verifiedDoc = verifyDatasheetDocumentFile(params.documentPath, { expectedSha256: params.expectedDocumentSha256 });
  assertProfileDeclaredShaMatches(params.profile, verifiedDoc.sha256);

  const documentSource = (params.documentSource ?? (typeof params.profile.documentSource === 'string' ? params.profile.documentSource : '')).trim();
  const documentRevision = (params.documentRevision ?? (typeof params.profile.documentRevision === 'string' ? params.profile.documentRevision : '')).trim();
  if (!documentSource || documentSource.length < 3 || SUSPICIOUS_PLACEHOLDER_SOURCE_RE.test(documentSource)) {
    throw new Error(`Security error [INVALID_DOCUMENT_SOURCE]: documentSource "${documentSource}" is empty or a rejected placeholder; provide the real manufacturer/document title for manual verification.`);
  }
  if (!documentRevision || SUSPICIOUS_PLACEHOLDER_SOURCE_RE.test(documentRevision)) {
    throw new Error(`Security error [INVALID_DOCUMENT_REVISION]: documentRevision "${documentRevision}" is empty or a rejected placeholder.`);
  }

  const requestedDecision = params.decision ?? 'APPROVED';
  const mintedSessionId = `tty-${operator.pid}-${randomBytes(4).toString('hex')}`;
  const confirmationPhrase = `${requestedDecision === 'REVOKED' ? 'REVOKE' : 'APPROVE'} ${profileId} ${profileSha256.slice(0, 12)}`;
  const trustScopeDescription = requestedDecision === 'REVOKED'
    ? `Revokes PROJECT_APPROVED trust for profile "${profileId}" (SHA-256 ${profileSha256.slice(0, 16)}...) in project "${projectId}" only.`
    : `Grants PROJECT_APPROVED trust ONLY to project "${realProjectDir}" and ONLY while profile "${profileId}" canonical SHA-256 equals ${profileSha256}. Rule-level constraint checks remain enforced; electrical parameters must be manually verified against the real datasheet PDF.`;

  const summary: InteractiveDatasheetApprovalSummary = {
    canonicalProjectPath: realProjectDir, projectId, profileId, profileSha256,
    documentPath: verifiedDoc.canonicalPath, documentByteLength: verifiedDoc.byteLength, documentSha256: verifiedDoc.sha256,
    documentSource, documentRevision, actorId: operator.actorId, identitySource: operator.identitySource,
    sessionId: mintedSessionId, requestedDecision, confirmationPhrase, trustScopeDescription,
  };

  for (const line of [
    '\n=== OhmWatch Datasheet Profile 独立人工审批 ===',
    `Project ID      : ${summary.projectId}`,
    `Project Path    : ${summary.canonicalProjectPath}`,
    `State Store     : ${params.store.stateDir}`,
    `Profile ID      : ${summary.profileId}`,
    `Profile SHA-256 : ${summary.profileSha256}`,
    `Document Path   : ${summary.documentPath} (${summary.documentByteLength} bytes, .pdf header verified)`,
    `Document SHA256 : ${summary.documentSha256} (computed from actual file bytes)`,
    `Document Source : ${summary.documentSource} [人工核对]`,
    `Document Rev    : ${summary.documentRevision} [人工核对]`,
    `Local Operator  : ${summary.actorId} (${summary.identitySource}, session=${summary.sessionId})`,
    `Trust Scope     : ${summary.trustScopeDescription}`,
  ]) process.stdout.write(`${line}\n`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer = '';
  try { answer = (await rl.question(`\n请输入完整确认短语 "${confirmationPhrase}" 确认，或输入 "REJECT" 拒绝：`)).trim(); } finally { rl.close(); }

  if (answer !== confirmationPhrase) {
    const decision: 'REJECTED' | 'CANCELLED' = answer.toUpperCase() === 'REJECT' ? 'REJECTED' : 'CANCELLED';
    params.store.appendAudit({
      event: 'DATASHEET_PROFILE_APPROVAL_CANCELLED', projectId, profileId, profileSha256,
      documentSha256: verifiedDoc.sha256, actorId: operator.actorId, identitySource: operator.identitySource, sessionId: mintedSessionId, decision,
    });
    return { approved: false, decision, summary };
  }

  const token = mintConfirmationToken({
    actorId: operator.actorId, sessionId: mintedSessionId, canonicalProjectPath: realProjectDir,
    profileId, profileSha256, documentPath: verifiedDoc.canonicalPath, documentSha256: verifiedDoc.sha256, decision: requestedDecision,
  });
  const record = recordDatasheetProfileApproval(params.store, {
    projectPath: realProjectDir, allowedRoots: params.allowedRoots, enforceAllowedRoots: params.enforceAllowedRoots,
    profile: params.profile, documentPath: verifiedDoc.canonicalPath, documentSource, documentRevision,
    documentSha256: verifiedDoc.sha256, actorId: operator.actorId, sessionId: mintedSessionId,
    decision: requestedDecision, ttlMs: params.ttlMs, now: params.now, notes: params.notes, confirmationToken: token,
  });
  return { approved: requestedDecision === 'APPROVED', decision: requestedDecision, record, summary };
}

export function recordDatasheetProfileApproval(
  store: WorkflowStore,
  params: {
    projectPath: string;
    allowedRoots?: string[];
    enforceAllowedRoots?: boolean;
    profile: Record<string, unknown>;
    documentPath: string;
    documentSource: string;
    documentRevision: string;
    documentSha256?: string;
    actorId?: string;
    sessionId?: string;
    decision: 'APPROVED' | 'REVOKED' | 'REJECTED';
    ttlMs?: number;
    now?: Date;
    notes?: string;
    confirmationToken: DatasheetHumanConfirmationToken;
  },
): DatasheetProfileApprovalRecord {
  const tokenState = params.confirmationToken ? TRUSTED_DATASHEET_CONFIRMATIONS.get(params.confirmationToken) : undefined;
  if (!tokenState) {
    throw new Error('Security error [HUMAN_CONFIRMATION_REQUIRED]: datasheet profile approval requires a verified interactive TTY human confirmation token.');
  }
  TRUSTED_DATASHEET_CONFIRMATIONS.delete(params.confirmationToken);

  const operator = resolveTrustedLocalOperator();
  if (params.actorId !== undefined && params.actorId.trim() !== operator.actorId) {
    throw new Error(`Security error [FORGED_ACTOR_IDENTITY]: actorId "${params.actorId}" does not match local OS operator "${operator.actorId}".`);
  }
  if (tokenState.actorId !== operator.actorId) throw new Error('Security error [FORGED_ACTOR_IDENTITY]: confirmation token actor mismatch.');
  if (params.sessionId !== undefined && params.sessionId.trim() !== tokenState.sessionId) {
    throw new Error(`Security error [FORGED_SESSION_IDENTITY]: sessionId "${params.sessionId}" does not match minted TTY session.`);
  }
  if (params.decision !== tokenState.decision) throw new Error('Security error [DECISION_MISMATCH]: decision does not match human-confirmed decision.');

  const documentSource = params.documentSource.trim();
  const documentRevision = params.documentRevision.trim();
  if (!documentSource || !documentRevision) {
    throw new Error('Security error [INVALID_DOCUMENT_PROVENANCE]: documentSource and documentRevision are required for datasheet approval.');
  }
  const profileId = requireValidProfileId(params.profile);

  const { realProjectDir: canonicalProjectPath } = store.assertIsolatedFromProject(params.projectPath, params.allowedRoots, params.enforceAllowedRoots ?? true);
  if (!sameCanonicalApprovalPath(canonicalProjectPath, tokenState.canonicalProjectPath)) {
    throw new Error('Security error [PROJECT_MISMATCH]: approval projectPath does not match confirmed project.');
  }
  const profileSha256 = computeDatasheetProfileHash(params.profile);
  if (profileId !== tokenState.profileId || profileSha256 !== tokenState.profileSha256) {
    throw new Error('Security error [PROFILE_HASH_MISMATCH]: profile changed between confirmation and recording.');
  }
  const verifiedDoc = verifyDatasheetDocumentFile(params.documentPath, { expectedSha256: params.documentSha256 ?? tokenState.documentSha256 });
  if (verifiedDoc.sha256 !== tokenState.documentSha256) {
    throw new Error('Security error [DOCUMENT_HASH_MISMATCH]: document changed between confirmation and recording.');
  }
  assertProfileDeclaredShaMatches(params.profile, verifiedDoc.sha256);

  const now = params.now ?? new Date();
  const expiresAt = params.ttlMs !== undefined && Number.isFinite(params.ttlMs) && params.ttlMs > 0
    ? new Date(now.getTime() + params.ttlMs).toISOString()
    : undefined;
  const { key, protection } = store.getOrCreateApprovalHmacKey();
  const unsignedRecord: Omit<DatasheetProfileApprovalRecord, 'recordMac'> = {
    schemaVersion: 1,
    approvalId: generateId('dsapr'),
    projectId: basename(canonicalProjectPath),
    projectPath: canonicalProjectPath,
    profileId,
    profileSha256,
    documentPath: verifiedDoc.canonicalPath,
    documentSource,
    documentRevision,
    documentSha256: verifiedDoc.sha256,
    actorId: operator.actorId,
    identitySource: operator.identitySource,
    sessionId: tokenState.sessionId,
    decision: params.decision,
    createdAt: now.toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    ...(params.notes?.trim() ? { notes: params.notes.trim() } : {}),
    macAlgorithm: 'hmac-sha256',
    keyProtection: protection,
  };
  const record: DatasheetProfileApprovalRecord = { ...unsignedRecord, recordMac: computeDatasheetApprovalMac(key, unsignedRecord) };
  store.saveDatasheetApproval(record);
  store.appendAudit({
    event: 'DATASHEET_PROFILE_APPROVAL_RECORDED',
    approvalId: record.approvalId, projectId: record.projectId, profileId: record.profileId,
    profileSha256: record.profileSha256, documentSource: record.documentSource, documentRevision: record.documentRevision,
    documentSha256: record.documentSha256, actorId: record.actorId, identitySource: record.identitySource,
    sessionId: record.sessionId, decision: record.decision, macAlgorithm: record.macAlgorithm, keyProtection: record.keyProtection,
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
  });
  return record;
}

export interface DatasheetProfileApprovalVerification {
  readonly approved: boolean;
  readonly approval?: DatasheetProfileApprovalRecord;
  readonly reason: string;
}

export function verifyDatasheetProfileApproval(
  store: WorkflowStore,
  params: {
    projectPath: string;
    projectId?: string;
    allowedRoots?: string[];
    enforceAllowedRoots?: boolean;
    profileId: string;
    profileSha256: string;
    now?: Date;
  },
): DatasheetProfileApprovalVerification {
  const { realProjectDir: canonicalProjectPath } = store.assertIsolatedFromProject(params.projectPath, params.allowedRoots, params.enforceAllowedRoots ?? true);
  const projectId = params.projectId?.trim() || basename(canonicalProjectPath);
  if (projectId !== basename(canonicalProjectPath)) return { approved: false, reason: 'PROJECT_IDENTITY_MISMATCH' };
  if (!existsSync(store.datasheetApprovalsDir)) return { approved: false, reason: 'NO_APPROVAL_RECORD' };

  let fileNames: string[];
  try { fileNames = readdirSync(store.datasheetApprovalsDir).filter((n) => n.endsWith('.json')).sort(); } catch {
    return { approved: false, reason: 'APPROVAL_STORE_UNREADABLE' };
  }
  if (fileNames.length === 0) return { approved: false, reason: 'NO_APPROVAL_RECORD' };

  const failTamper = (reason: string, extra?: Record<string, unknown>): DatasheetProfileApprovalVerification => {
    store.appendAudit({ event: 'DATASHEET_APPROVAL_TAMPER_DETECTED', projectId, profileId: params.profileId, reason, ...extra });
    return { approved: false, reason };
  };

  let keyInfo: { key: Buffer; protection: DatasheetApprovalKeyProtection } | null;
  try { keyInfo = store.loadExistingApprovalHmacKey(); } catch (err) {
    return failTamper('APPROVAL_KEY_INVALID', { detail: err instanceof Error ? err.message : String(err) });
  }
  if (!keyInfo) return failTamper('APPROVAL_KEY_MISSING_FOR_EXISTING_RECORDS');

  const verifiedAllForProfile: DatasheetProfileApprovalRecord[] = [];
  const seenIds = new Set<string>();
  for (const name of fileNames) {
    const fullPath = join(store.datasheetApprovalsDir, name);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return failTamper('APPROVAL_SYMLINK_REJECTED', { fileName: name });
    let rawObj: unknown;
    try { rawObj = JSON.parse(readFileSync(fullPath, 'utf-8')); } catch {
      return failTamper('APPROVAL_JSON_CORRUPTED', { fileName: name });
    }
    const schemaCheck = validateDatasheetApprovalRecordSchema(rawObj, name.slice(0, -5));
    if (!schemaCheck.ok) return failTamper(schemaCheck.code, { fileName: name, detail: schemaCheck.reason });

    const rec = schemaCheck.record;
    if (seenIds.has(rec.approvalId)) return failTamper('DUPLICATE_APPROVAL_ID', { approvalId: rec.approvalId });
    seenIds.add(rec.approvalId);

    const { recordMac, ...unsigned } = rec;
    const actualBuf = Buffer.from(recordMac.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(computeDatasheetApprovalMac(keyInfo.key, unsigned), 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return failTamper('APPROVAL_MAC_INVALID', { approvalId: rec.approvalId, fileName: name });
    }
    if (rec.profileId === params.profileId) verifiedAllForProfile.push(rec);
  }

  verifiedAllForProfile.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
  if (verifiedAllForProfile.length === 0) return { approved: false, reason: 'NO_APPROVAL_RECORD' };

  const forThisProject = verifiedAllForProfile.filter(
    (rec) => rec.projectId === projectId && sameCanonicalApprovalPath(rec.projectPath, canonicalProjectPath),
  );
  if (forThisProject.length === 0) {
    const crossProject = verifiedAllForProfile.some((rec) => rec.profileSha256 === params.profileSha256 && rec.decision === 'APPROVED');
    return { approved: false, reason: crossProject ? 'CROSS_PROJECT_APPROVAL_DENIED' : 'NO_APPROVAL_FOR_PROJECT' };
  }

  const exactMatches = forThisProject.filter((rec) => rec.profileSha256 === params.profileSha256);
  if (exactMatches.length === 0) return { approved: false, reason: 'PROFILE_HASH_MISMATCH_AFTER_MODIFICATION' };

  const latest = exactMatches[exactMatches.length - 1];
  if (latest.decision !== 'APPROVED') return { approved: false, reason: `APPROVAL_${latest.decision}` };
  if (latest.expiresAt && (params.now ?? new Date()).getTime() > Date.parse(latest.expiresAt)) {
    return { approved: false, reason: 'APPROVAL_EXPIRED' };
  }
  return { approved: true, approval: latest, reason: 'APPROVED' };
}
