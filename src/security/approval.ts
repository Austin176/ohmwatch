import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { AuditFinding } from '../analyzer/rules.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  isSameOrInside,
  isUncPath,
  resolveTrustedProjectPath,
  type PathGuardOptions,
} from './pathGuard.ts';

export type RunState =
  | 'CREATED'
  | 'SCANNING'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'APPLYING'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'FAILED'
  | 'CANCELLED'
  | 'ROLLED_BACK'
  | 'VERIFY_INCOMPLETE'
  | 'TIMED_OUT'
  | 'CLEANED';

export interface AssignDesignatorOperation {
  id: string;
  kind: 'assign_designator';
  componentId: string;
  expectedBefore: string;
  after: string;
  findingId: string;
}

export type Operation = AssignDesignatorOperation;

export interface FixPlan {
  schemaVersion: 1;
  planId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  baselineScanId: string;
  operations: Operation[];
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
  /** Canonical real project root path (prevents cross-project and same-basename collision reuse). */
  projectPath: string;
  profileId: string;
  /** SHA-256 of canonicalJson(profile); any modification to profile content invalidates this approval. */
  profileSha256: string;
  /** Canonical path to the real datasheet document file hashed during human approval. */
  documentPath: string;
  documentSource: string;
  documentRevision: string;
  /** Real SHA-256 computed from the actual datasheet document bytes on disk. */
  documentSha256: string;
  /** Local OS operator username derived from os.userInfo().username (single-machine trust boundary). */
  actorId: string;
  /** Explicitly documents single-machine local OS identity (not multi-user PKI/SSO authentication). */
  identitySource: 'os_local_user';
  sessionId: string;
  decision: 'APPROVED' | 'REVOKED' | 'REJECTED';
  createdAt: string;
  expiresAt?: string;
  notes?: string;
  macAlgorithm: 'hmac-sha256';
  keyProtection: DatasheetApprovalKeyProtection;
  /** HMAC-SHA256 hex over canonicalJson(recordWithoutMac) keyed by OS-protected approval key outside project. */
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
}

export interface ScanRecord {
  scanId: string;
  projectId: string;
  projectPath: string;
  sourceHash: string;
  createdAt: string;
  edaExecuted: boolean;
  snapshot: ProjectSnapshot;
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
  orphanedSessionId?: string;
  orphanedContainerDir?: string;
  appliedOperationIds: string[];
  verifyResult?: VerifyResult;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
}

/**
 * Produces deterministic canonical JSON: object keys sorted lexicographically,
 * array order preserved (operation order is semantically significant).
 */
export function canonicalJson(value: unknown): string {
  // P3-81: Reject NaN / Infinity so non-finite numbers never silently collide with null
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Security error [INVALID_PLAN]: non-finite number (NaN/Infinity) is prohibited in canonicalJson.');
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

export function computePlanHash(plan: Omit<FixPlan, 'planHash'> & { planHash?: string }): string {
  const { planHash: _ignored, ...rest } = plan;
  return createHash('sha256').update(canonicalJson(rest), 'utf-8').digest('hex');
}

export function computeDatasheetProfileHash(profile: unknown): string {
  return createHash('sha256').update(canonicalJson(profile), 'utf-8').digest('hex');
}

export function assertValidPlanIntegrity(plan: FixPlan): void {
  if (!plan || plan.schemaVersion !== 1) {
    throw new Error('Security error [INVALID_PLAN]: unsupported plan schema version.');
  }
  // P3-80: Explicitly verify operations is an array before iterating
  if (!Array.isArray(plan.operations)) {
    throw new Error('Security error [INVALID_PLAN]: operations must be an array.');
  }
  for (const op of plan.operations) {
    if (op.kind !== 'assign_designator') {
      throw new Error(`Security error [UNSUPPORTED_OPERATION]: operation kind "${String((op as { kind?: unknown }).kind)}" is prohibited.`);
    }
    if (!op.componentId || !op.after || !/^[A-Za-z]+\d+$/.test(op.after)) {
      throw new Error(`Security error [INVALID_OPERATION]: invalid designator assignment "${op.after}".`);
    }
  }
  const expected = computePlanHash(plan);
  if (plan.planHash !== expected) {
    throw new Error('Security error [PLAN_HASH_MISMATCH]: FixPlan appears tampered after creation.');
  }
}

// P2-79: Redact Bearer tokens, API keys, URL userinfo credentials, and query ?key= parameters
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
      if (/token|secret|apikey|api_key|x-api-key|password|authorization/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactAuditValue(v);
      }
    }
    return out;
  }
  return value;
}

// P1-74: Atomic write (temp file + rename) and safe JSON parsing to prevent truncated state files on crash
function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode });
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // Best-effort on filesystems without POSIX mode support
    }
  }
  renameSync(tmpPath, filePath);
}

function safeReadJson<T>(filePath: string): T {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch (err) {
    throw new Error(
      `Security error [STATE_CORRUPTED]: failed to parse state file "${filePath}" (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

function stripWinPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice('\\\\?\\UNC\\'.length);
  if (p.startsWith('\\\\?\\')) return p.slice('\\\\?\\'.length);
  return p;
}

/**
 * Resolves the platform-standard user-level application data state directory.
 * NEVER depends on `process.cwd()` and NEVER falls back to `OHMWATCH_TMP_DIR`.
 */
export function resolveDefaultUserStateDir(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const base = localAppData && isAbsolute(localAppData) ? localAppData : join(homedir(), 'AppData', 'Local');
    return resolve(join(base, 'OhmWatch', 'state'));
  }
  if (process.platform === 'darwin') {
    return resolve(join(homedir(), 'Library', 'Application Support', 'OhmWatch', 'state'));
  }
  const xdgState = process.env.XDG_STATE_HOME?.trim();
  if (xdgState && isAbsolute(xdgState)) {
    return resolve(join(xdgState, 'ohmwatch', 'state'));
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  if (xdgData && isAbsolute(xdgData)) {
    return resolve(join(xdgData, 'ohmwatch', 'state'));
  }
  return resolve(join(homedir(), '.local', 'state', 'ohmwatch'));
}

/**
 * Walks every existing path segment from `targetPath` up to filesystem root and rejects
 * any symbolic link or NTFS junction along the chain.
 */
function assertNoSymlinksAlongPath(targetPath: string, label: string): void {
  let cur = stripWinPrefix(resolve(targetPath));
  while (true) {
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Security error [SYMLINK_REJECTED]: ${label} or its ancestor cannot be a symbolic link / junction: ${cur}`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Resolves the real physical path of a possibly non-existent directory by realpath-ing its
 * nearest existing ancestor and re-appending remaining segments, rejecting symlinks/junctions.
 */
function resolveRealPathAllowingMissingTail(inputPath: string, label: string): string {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
    throw new Error(`Security error [INVALID_STATE_DIR]: ${label} must be a non-empty valid path.`);
  }
  if (isUncPath(inputPath)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: ${label} cannot be a UNC network path: ${inputPath}`);
  }
  const abs = stripWinPrefix(resolve(inputPath.trim()));
  assertNoSymlinksAlongPath(abs, label);

  const tailSegments: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tailSegments.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? stripWinPrefix(realpathSync(cur)) : cur;
  return tailSegments.length > 0 ? resolve(realBase, ...tailSegments) : realBase;
}

/**
 * Enforces strict physical path isolation between a WorkflowStore state directory (and any
 * configured OHMWATCH_TMP_DIR) and a target EDA project directory.
 * Rejects exact equality, stateDir-inside-project, project-inside-stateDir, and symlink/junction bypasses.
 */
export function assertStateDirIsolatedFromProject(
  stateDir: string,
  projectPath: string,
  options?: PathGuardOptions,
): { realStateDir: string; realProjectDir: string } {
  const realStateDir = resolveRealPathAllowingMissingTail(stateDir, 'stateDir');
  const rawProjectAbs = resolveRealPathAllowingMissingTail(projectPath, 'projectPath');
  const projectTargetDir =
    existsSync(rawProjectAbs) && lstatSync(rawProjectAbs).isFile() ? dirname(rawProjectAbs) : rawProjectAbs;

  const resolvedProj = resolveTrustedProjectPath(projectTargetDir, {
    allowedRoots: options?.allowedRoots,
    enforceAllowedRoots: options?.enforceAllowedRoots ?? true,
  });
  const realProjectDir = resolvedProj.realPath;

  const lexicalState = stripWinPrefix(resolve(stateDir));
  const lexicalProj = stripWinPrefix(resolve(projectTargetDir));

  if (
    isSameOrInside(realProjectDir, realStateDir) ||
    isSameOrInside(lexicalProj, lexicalState)
  ) {
    throw new Error(
      `Security error [STATE_DIR_INSIDE_PROJECT]: state directory (${realStateDir}) must not reside inside target project (${realProjectDir}).`,
    );
  }
  if (
    isSameOrInside(realStateDir, realProjectDir) ||
    isSameOrInside(lexicalState, lexicalProj)
  ) {
    throw new Error(
      `Security error [STATE_DIR_OVERLAPS_PROJECT]: state directory (${realStateDir}) must not contain target project (${realProjectDir}).`,
    );
  }

  // Also reject OHMWATCH_TMP_DIR if configured inside or overlapping the target project
  const envTmp = process.env.OHMWATCH_TMP_DIR?.trim();
  if (envTmp) {
    const realTmp = resolveRealPathAllowingMissingTail(envTmp, 'OHMWATCH_TMP_DIR');
    const lexicalTmp = stripWinPrefix(resolve(envTmp));
    if (
      isSameOrInside(realProjectDir, realTmp) ||
      isSameOrInside(realTmp, realProjectDir) ||
      isSameOrInside(lexicalProj, lexicalTmp) ||
      isSameOrInside(lexicalTmp, lexicalProj)
    ) {
      throw new Error(
        `Security error [TMP_DIR_OVERLAPS_PROJECT]: OHMWATCH_TMP_DIR (${realTmp}) must not reside inside or overlap target project (${realProjectDir}).`,
      );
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
  if (res.status === 0 && res.stdout) {
    const m = res.stdout.match(/,\s*"(S-1-[0-9-]+)"/);
    if (m?.[1]) {
      cachedWindowsUserSid = m[1];
      return cachedWindowsUserSid;
    }
  }
  cachedWindowsUserSid = null;
  return null;
}

const UNTRUSTED_WINDOWS_ACE_RE =
  /(?:^|\\)(?:everyone|users|authenticated users|anonymous logon|world|guests|domain users|所有人)\s*:/i;

function verifyWindowsAclOutput(
  targetPath: string,
  icaclsStdout: string,
  expectedUsername: string,
): { ok: boolean; reason?: string } {
  const rawLines = icaclsStdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) {
    return { ok: false, reason: 'icacls returned empty ACL output' };
  }

  const normalizedTargetLower = targetPath.toLowerCase();
  const aceLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i].trim();
    if (i === 0 && line.toLowerCase().startsWith(normalizedTargetLower)) {
      line = line.slice(targetPath.length).trim();
    }
    // Real ACE lines contain principal:permissions ending in ')'
    if (!line || !line.includes(':') || !line.endsWith(')')) continue;
    aceLines.push(line);
  }

  if (aceLines.length === 0) {
    return { ok: false, reason: 'no parseable ACE entries found in icacls output' };
  }
  if (aceLines.length > 2) {
    return { ok: false, reason: `unexpected extra ACE entries (${aceLines.length}): ${aceLines.join('; ')}` };
  }

  let hasCurrentUser = false;
  const userLower = expectedUsername.trim().toLowerCase();
  for (const ace of aceLines) {
    if (/\(I\)/i.test(ace)) {
      return { ok: false, reason: `inherited ACE still present after /inheritance:r: ${ace}` };
    }
    if (UNTRUSTED_WINDOWS_ACE_RE.test(ace)) {
      return { ok: false, reason: `broad/untrusted principal still present in ACL: ${ace}` };
    }
    const colonIdx = ace.indexOf(':');
    const principal = (colonIdx > 0 ? ace.slice(0, colonIdx) : ace).trim().toLowerCase();
    if (
      userLower &&
      (principal === userLower || principal.endsWith(`\\${userLower}`))
    ) {
      hasCurrentUser = true;
    }
  }

  if (!hasCurrentUser) {
    return { ok: false, reason: `current user "${expectedUsername}" missing from verified ACL: ${aceLines.join('; ')}` };
  }
  return { ok: true };
}

/**
 * Applies AND verifies OS-appropriate restrictive permissions on an approval/state directory or file:
 * - POSIX: chmod 0o700 (dirs) / 0o600 (files) followed by actual lstat mode verification.
 * - Windows: locale-independent SID icacls restricting access strictly to current user + SYSTEM,
 *   followed by actual icacls read-back verification.
 */
export function hardenPathPermissions(
  targetPath: string,
  isDir: boolean,
): { applied: boolean; mechanism: string; detail?: string } {
  if (!existsSync(targetPath)) {
    return { applied: false, mechanism: 'not_found', detail: `target path does not exist: ${targetPath}` };
  }
  if (process.platform !== 'win32') {
    const expectedMode = isDir ? 0o700 : 0o600;
    try {
      chmodSync(targetPath, expectedMode);
    } catch (err) {
      return {
        applied: false,
        mechanism: 'posix-chmod-failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      const actualMode = lstatSync(targetPath).mode;
      if ((actualMode & 0o077) !== 0 || (actualMode & 0o777) !== expectedMode) {
        return {
          applied: false,
          mechanism: 'posix-mode-verification-failed',
          detail: `expected mode 0o${expectedMode.toString(8)}, observed 0o${(actualMode & 0o777).toString(8)} on ${targetPath}`,
        };
      }
    } catch (err) {
      return {
        applied: false,
        mechanism: 'posix-mode-verification-failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    return { applied: true, mechanism: isDir ? 'posix-chmod-0700' : 'posix-chmod-0600' };
  }

  const cacheKey = `${isDir ? 'D' : 'F'}:${targetPath.toLowerCase()}`;
  if (hardenedWindowsDirs.has(cacheKey)) {
    return { applied: true, mechanism: 'windows-icacls-user-system-only' };
  }
  const sid = getWindowsCurrentUserSid();
  if (!sid) {
    return {
      applied: false,
      mechanism: 'windows-sid-unavailable',
      detail: 'unable to resolve Windows current user SID via whoami',
    };
  }
  const grantUser = isDir ? `*${sid}:(OI)(CI)F` : `*${sid}:(F)`;
  const grantSystem = isDir ? '*S-1-5-18:(OI)(CI)F' : '*S-1-5-18:(F)';
  const applyRes = spawnSync(
    'icacls',
    [targetPath, '/inheritance:r', '/grant:r', grantUser, '/grant:r', grantSystem],
    { encoding: 'utf-8', timeout: 10_000 },
  );
  if (applyRes.status !== 0) {
    return {
      applied: false,
      mechanism: 'windows-icacls-failed',
      detail: (applyRes.stderr || applyRes.stdout || `icacls exited with status ${String(applyRes.status)}`).trim(),
    };
  }

  // Verify the resulting ACL on disk instead of trusting exit code alone
  const queryRes = spawnSync('icacls', [targetPath], { encoding: 'utf-8', timeout: 10_000 });
  if (queryRes.status !== 0 || !queryRes.stdout) {
    return {
      applied: false,
      mechanism: 'windows-acl-verification-failed',
      detail: (queryRes.stderr || `icacls verification exited with status ${String(queryRes.status)}`).trim(),
    };
  }
  const currentUser = resolveTrustedLocalOperator().actorId;
  const verified = verifyWindowsAclOutput(targetPath, queryRes.stdout, currentUser);
  if (!verified.ok) {
    return {
      applied: false,
      mechanism: 'windows-acl-verification-failed',
      detail: verified.reason,
    };
  }

  hardenedWindowsDirs.add(cacheKey);
  return { applied: true, mechanism: 'windows-icacls-user-system-only' };
}

/**
 * Fail-closed wrapper around `hardenPathPermissions()`. Throws immediately if OS permission
 * hardening or post-hardening verification fails (zero silent degradation).
 */
export function assertPathPermissionsHardened(
  targetPath: string,
  isDir: boolean,
  label: string,
): { applied: true; mechanism: string } {
  const res = hardenPathPermissions(targetPath, isDir);
  if (!res.applied) {
    const code =
      res.mechanism === 'windows-sid-unavailable'
        ? 'WINDOWS_SID_UNAVAILABLE'
        : res.mechanism.startsWith('windows-')
          ? 'WINDOWS_ACL_HARDEN_FAILED'
          : res.mechanism.startsWith('posix-')
            ? 'POSIX_PERMISSIONS_HARDEN_FAILED'
            : 'PERMISSIONS_HARDEN_FAILED';
    throw new Error(
      `Security error [${code}]: failed to harden permissions on ${label} (${targetPath}) via ${res.mechanism}${res.detail ? `: ${res.detail}` : ''}.`,
    );
  }
  return { applied: true, mechanism: res.mechanism };
}

function dpapiProtectWindows(rawKey: Buffer): string | null {
  if (process.platform !== 'win32') return null;
  const b64 = rawKey.toString('base64');
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$raw = [Convert]::FromBase64String($env:OW_KEY_B64); ' +
    '$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($enc))';
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8',
    timeout: 15_000,
    env: { ...process.env, OW_KEY_B64: b64 },
  });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim();
  }
  return null;
}

function dpapiUnprotectWindows(protectedBase64: string): Buffer | null {
  if (process.platform !== 'win32') return null;
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$enc = [Convert]::FromBase64String($env:OW_ENC_B64); ' +
    '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($raw))';
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8',
    timeout: 15_000,
    env: { ...process.env, OW_ENC_B64: protectedBase64 },
  });
  if (res.status === 0 && res.stdout.trim()) {
    const buf = Buffer.from(res.stdout.trim(), 'base64');
    if (buf.length === 32) return buf;
  }
  return null;
}

export interface WorkflowStoreOptions {
  /** Optional target project path; when supplied, physical stateDir-vs-project isolation is enforced before creating/reading state. */
  projectPath?: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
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
  private lastAuditSeq = 0;
  private lastAuditHash = 'GENESIS';
  private auditChainInitialized = false;

  constructor(stateDir?: string, options?: WorkflowStoreOptions) {
    const envStateDir = process.env.OHMWATCH_STATE_DIR?.trim();
    const rawStateDir =
      typeof stateDir === 'string' && stateDir.trim()
        ? stateDir.trim()
        : envStateDir || resolveDefaultUserStateDir();

    const realStateDir = resolveRealPathAllowingMissingTail(rawStateDir, 'stateDir');

    if (options?.projectPath) {
      assertStateDirIsolatedFromProject(realStateDir, options.projectPath, {
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: options.enforceAllowedRoots,
      });
    }

    this.stateDir = realStateDir;
    this.scansDir = join(this.stateDir, 'scans');
    this.plansDir = join(this.stateDir, 'plans');
    this.approvalsDir = join(this.stateDir, 'approvals');
    this.datasheetApprovalsDir = join(this.stateDir, 'datasheet-approvals');
    this.keysDir = join(this.stateDir, 'keys');
    this.llmOutputsDir = join(this.stateDir, 'llm-outputs');
    this.runsDir = join(this.stateDir, 'runs');
    this.locksDir = join(this.stateDir, 'locks');
    this.auditLogPath = join(this.stateDir, 'audit.jsonl');

    for (const d of [
      this.stateDir,
      this.scansDir,
      this.plansDir,
      this.approvalsDir,
      this.datasheetApprovalsDir,
      this.keysDir,
      this.llmOutputsDir,
      this.runsDir,
      this.locksDir,
    ]) {
      assertNoSymlinksAlongPath(d, `state subdirectory (${basename(d)})`);
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    // Fail-closed permission hardening for BOTH default user stateDir and custom OHMWATCH_STATE_DIR
    assertPathPermissionsHardened(this.stateDir, true, 'stateDir');
    assertPathPermissionsHardened(this.datasheetApprovalsDir, true, 'datasheetApprovalsDir');
    assertPathPermissionsHardened(this.keysDir, true, 'keysDir');
  }

  /**
   * Verifies that this WorkflowStore (and any OHMWATCH_TMP_DIR) is physically isolated from
   * `projectPath` and free of symlink/junction tampering.
   */
  assertIsolatedFromProject(
    projectPath: string,
    allowedRoots?: string[],
    enforceAllowedRoots = true,
  ): { realStateDir: string; realProjectDir: string } {
    assertNoSymlinksAlongPath(this.stateDir, 'stateDir');
    assertNoSymlinksAlongPath(this.datasheetApprovalsDir, 'datasheetApprovalsDir');
    assertNoSymlinksAlongPath(this.keysDir, 'keysDir');
    return assertStateDirIsolatedFromProject(this.stateDir, projectPath, {
      allowedRoots,
      enforceAllowedRoots,
    });
  }

  /**
   * Explicitly hardens OS permissions (POSIX 0700/0600 or Windows user+SYSTEM-only ACL)
   * on the state, approval, and key storage directories. Fail-closed on any error.
   */
  hardenApprovalStorePermissions(): { stateDir: string; approvalsDir: string; keysDir: string } {
    const s = assertPathPermissionsHardened(this.stateDir, true, 'stateDir');
    const a = assertPathPermissionsHardened(this.datasheetApprovalsDir, true, 'datasheetApprovalsDir');
    const k = assertPathPermissionsHardened(this.keysDir, true, 'keysDir');
    return { stateDir: s.mechanism, approvalsDir: a.mechanism, keysDir: k.mechanism };
  }

  private approvalKeyFilePath(): string {
    return join(this.keysDir, 'approval-hmac.key');
  }

  /**
   * Loads an EXISTING approval HMAC key without creating one.
   * Used during verification so pre-planted forged records without a trusted key fail closed.
   */
  loadExistingApprovalHmacKey(): { key: Buffer; protection: DatasheetApprovalKeyProtection } | null {
    assertNoSymlinksAlongPath(this.keysDir, 'keysDir');
    const keyFile = this.approvalKeyFilePath();
    if (!existsSync(keyFile)) return null;
    const st = lstatSync(keyFile);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Security error [SYMLINK_REJECTED]: approval key file is not a regular file: ${keyFile}`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(`Security error [INSECURE_KEY_PERMISSIONS]: approval key file must not be accessible by group/others: ${keyFile}`);
    }
    const cacheKey = keyFile.toLowerCase();
    const cached = cachedHmacKeys.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { key: cached.key, protection: cached.protection };
    }
    const parsed = safeReadJson<{
      version?: number;
      protection?: DatasheetApprovalKeyProtection;
      protectedKeyBase64?: string;
      keyHex?: string;
    }>(keyFile);
    if (!parsed || parsed.version !== 1) {
      throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: unsupported approval key file version.');
    }
    let key: Buffer;
    let protection: DatasheetApprovalKeyProtection;
    if (parsed.protection === 'windows-dpapi-current-user') {
      if (process.platform !== 'win32' || typeof parsed.protectedKeyBase64 !== 'string' || !parsed.protectedKeyBase64.trim()) {
        throw new Error('Security error [APPROVAL_KEY_CORRUPTED]: invalid Windows DPAPI approval key envelope.');
      }
      const unprotected = dpapiUnprotectWindows(parsed.protectedKeyBase64.trim());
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

  /**
   * Loads or creates the 256-bit OS-protected HMAC key inside `<stateDir>/keys/approval-hmac.key`.
   * Strictly outside any EDA project directory.
   */
  getOrCreateApprovalHmacKey(): { key: Buffer; protection: DatasheetApprovalKeyProtection } {
    this.hardenApprovalStorePermissions();
    const existing = this.loadExistingApprovalHmacKey();
    if (existing) return existing;

    const key = randomBytes(32);
    const keyFile = this.approvalKeyFilePath();
    let payload: Record<string, unknown>;
    let protection: DatasheetApprovalKeyProtection;

    if (process.platform === 'win32') {
      const protectedB64 = dpapiProtectWindows(key);
      if (!protectedB64) {
        throw new Error('Security error [APPROVAL_KEY_PROTECT_FAILED]: Windows DPAPI CurrentUser protection failed.');
      }
      protection = 'windows-dpapi-current-user';
      payload = {
        version: 1,
        protection,
        protectedKeyBase64: protectedB64,
        createdAt: new Date().toISOString(),
      };
    } else {
      protection = 'posix-0600-keyfile';
      payload = {
        version: 1,
        protection,
        keyHex: key.toString('hex'),
        createdAt: new Date().toISOString(),
      };
    }

    const fd = openSync(keyFile, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf-8');
    } finally {
      closeSync(fd);
    }
    try {
      assertPathPermissionsHardened(keyFile, false, 'approvalKeyFile');
    } catch (err) {
      try {
        unlinkSync(keyFile);
      } catch {
        // Best-effort cleanup of unhardened key file
      }
      throw err;
    }
    const st = lstatSync(keyFile);
    cachedHmacKeys.set(keyFile.toLowerCase(), { mtimeMs: st.mtimeMs, size: st.size, key, protection });
    return { key, protection };
  }

  private safeId(id: string): string {
    if (!/^[a-zA-Z0-9_-]{3,80}$/.test(id)) {
      throw new Error(`Security error [INVALID_ID]: malformed identifier "${id}".`);
    }
    return id;
  }

  saveScan(scan: ScanRecord): void {
    const file = join(this.scansDir, `${this.safeId(scan.scanId)}.json`);
    atomicWriteJson(file, scan);
  }

  getScan(scanId: string): ScanRecord | null {
    const file = join(this.scansDir, `${this.safeId(scanId)}.json`);
    if (!existsSync(file)) return null;
    return safeReadJson<ScanRecord>(file);
  }

  savePlan(plan: FixPlan): void {
    const file = join(this.plansDir, `${this.safeId(plan.planId)}.json`);
    atomicWriteJson(file, plan);
  }

  getPlan(planId: string): FixPlan | null {
    const file = join(this.plansDir, `${this.safeId(planId)}.json`);
    if (!existsSync(file)) return null;
    return safeReadJson<FixPlan>(file);
  }

  // P1-75: Store approvals append-only by approvalId so history and consumedAt are never overwritten
  saveApproval(approval: ApprovalRecord): void {
    const file = join(this.approvalsDir, `${this.safeId(approval.approvalId)}.json`);
    atomicWriteJson(file, approval);
  }

  listApprovalsForPlan(planId: string): ApprovalRecord[] {
    this.safeId(planId);
    if (!existsSync(this.approvalsDir)) return [];
    const matched: ApprovalRecord[] = [];
    for (const name of readdirSync(this.approvalsDir)) {
      if (!name.endsWith('.json')) continue;
      const rec = safeReadJson<ApprovalRecord>(join(this.approvalsDir, name));
      if (rec.planId === planId) {
        matched.push(rec);
      }
    }
    return matched.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
  }

  getApproval(planId: string): ApprovalRecord | null {
    const history = this.listApprovalsForPlan(planId);
    if (history.length === 0) return null;
    // If any approval for this plan was already consumed, return it so one-time semantics cannot be bypassed
    const consumed = history.find((a) => Boolean(a.consumedAt));
    if (consumed) return consumed;
    return history[history.length - 1];
  }

  /**
   * Exclusively creates a new datasheet approval file (`wx`), refusing any overwrite of an
   * existing `approvalId` and refusing symlink/junction targets.
   */
  saveDatasheetApproval(record: DatasheetProfileApprovalRecord): void {
    assertNoSymlinksAlongPath(this.datasheetApprovalsDir, 'datasheetApprovalsDir');
    this.hardenApprovalStorePermissions();
    const safeApprovalId = this.safeId(record.approvalId);
    const file = join(this.datasheetApprovalsDir, `${safeApprovalId}.json`);
    if (existsSync(file)) {
      throw new Error(
        `Security error [APPROVAL_ID_COLLISION]: datasheet approvalId "${safeApprovalId}" already exists and cannot be overwritten.`,
      );
    }
    let fd: number;
    try {
      fd = openSync(file, 'wx', 0o600);
    } catch {
      throw new Error(
        `Security error [APPROVAL_ID_COLLISION]: datasheet approvalId "${safeApprovalId}" already exists and cannot be overwritten.`,
      );
    }
    try {
      writeFileSync(fd, JSON.stringify(record, null, 2), 'utf-8');
    } finally {
      closeSync(fd);
    }
    try {
      assertPathPermissionsHardened(file, false, 'approvalRecordFile');
    } catch (err) {
      try {
        unlinkSync(file);
      } catch {
        // Best-effort cleanup of unhardened approval file
      }
      throw err;
    }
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
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Security error [SYMLINK_REJECTED]: approval entry is not a regular file: ${fullPath}`);
      }
      const rec = safeReadJson<DatasheetProfileApprovalRecord>(fullPath);
      const expectedId = name.slice(0, -'.json'.length);
      if (!rec || rec.approvalId !== expectedId) {
        throw new Error(
          `Security error [APPROVAL_FILENAME_MISMATCH]: file "${name}" does not match approvalId "${String(rec?.approvalId ?? '')}".`,
        );
      }
      if (seenIds.has(rec.approvalId)) {
        throw new Error(`Security error [DUPLICATE_APPROVAL_ID]: duplicate approvalId "${rec.approvalId}".`);
      }
      seenIds.add(rec.approvalId);
      if (filter?.projectId && rec.projectId !== filter.projectId) continue;
      if (filter?.profileId && rec.profileId !== filter.profileId) continue;
      matched.push(rec);
    }
    return matched.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
  }

  saveRun(run: RunRecord): void {
    const file = join(this.runsDir, `${this.safeId(run.runId)}.json`);
    atomicWriteJson(file, run);
  }

  /**
   * Persists an explicitly marked UNTRUSTED Phase 4.3.1 LLM output in the isolated `llm-outputs/`
   * directory (strictly separate from deterministic `scans/` and `datasheet-approvals/`).
   */
  saveUntrustedLlmOutput(record: {
    readonly requestId: string;
    readonly source: 'LLM';
    readonly trustLevel: 'UNTRUSTED';
    readonly validationStatus: 'NOT_YET_VALIDATED';
  }): void {
    if (
      record.source !== 'LLM' ||
      record.trustLevel !== 'UNTRUSTED' ||
      record.validationStatus !== 'NOT_YET_VALIDATED'
    ) {
      throw new Error(
        'Security error [INVALID_UNTRUSTED_LLM_RECORD]: LLM output must carry source=LLM, trustLevel=UNTRUSTED, validationStatus=NOT_YET_VALIDATED.',
      );
    }
    assertNoSymlinksAlongPath(this.llmOutputsDir, 'llmOutputsDir');
    const safeReqId = this.safeId(record.requestId);
    const file = join(this.llmOutputsDir, `${safeReqId}.json`);
    atomicWriteJson(file, record);
    assertPathPermissionsHardened(file, false, 'untrustedLlmOutputFile');
  }

  getUntrustedLlmOutput<T = Record<string, unknown>>(requestId: string): T | null {
    assertNoSymlinksAlongPath(this.llmOutputsDir, 'llmOutputsDir');
    const file = join(this.llmOutputsDir, `${this.safeId(requestId)}.json`);
    if (!existsSync(file)) return null;
    return safeReadJson<T>(file);
  }

  getRun(runId: string): RunRecord | null {
    const file = join(this.runsDir, `${this.safeId(runId)}.json`);
    if (!existsSync(file)) return null;
    return safeReadJson<RunRecord>(file);
  }

  listRuns(): RunRecord[] {
    if (!existsSync(this.runsDir)) return [];
    const out: RunRecord[] = [];
    for (const name of readdirSync(this.runsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(readFileSync(join(this.runsDir, name), 'utf-8')) as RunRecord);
      } catch {
        // Ignore corrupted run file
      }
    }
    return out;
  }

  private ensureAuditChainState(): void {
    if (this.auditChainInitialized) return;
    this.auditChainInitialized = true;
    if (!existsSync(this.auditLogPath)) return;
    try {
      const content = readFileSync(this.auditLogPath, 'utf-8').trim();
      if (!content) return;
      const lines = content.split(/\r?\n/).filter(Boolean);
      const last = JSON.parse(lines[lines.length - 1]) as { auditSeq?: number; auditHash?: string };
      if (typeof last.auditSeq === 'number' && Number.isInteger(last.auditSeq) && typeof last.auditHash === 'string') {
        this.lastAuditSeq = last.auditSeq;
        this.lastAuditHash = last.auditHash;
      } else {
        this.lastAuditSeq = lines.length;
        this.lastAuditHash = createHash('sha256').update(lines[lines.length - 1], 'utf-8').digest('hex');
      }
    } catch {
      // Leave defaults if prior log is unreadable
    }
  }

  appendAudit(event: Record<string, unknown>): void {
    this.ensureAuditChainState();
    const base = redactAuditValue({
      ts: new Date().toISOString(),
      ...event,
    }) as Record<string, unknown>;
    const auditSeq = this.lastAuditSeq + 1;
    const prevAuditHash = this.lastAuditHash;
    const payload = {
      ...base,
      auditSeq,
      prevAuditHash,
    };
    const auditHash = createHash('sha256').update(canonicalJson(payload), 'utf-8').digest('hex');
    const finalEntry = { ...payload, auditHash };
    appendFileSync(this.auditLogPath, JSON.stringify(finalEntry) + '\n', { encoding: 'utf-8', mode: 0o600 });
    this.lastAuditSeq = auditSeq;
    this.lastAuditHash = auditHash;
  }

  verifyAuditLogIntegrity(): { ok: boolean; entryCount: number; error?: string } {
    if (!existsSync(this.auditLogPath)) return { ok: true, entryCount: 0 };
    const st = lstatSync(this.auditLogPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, entryCount: 0, error: 'audit log is not a regular file' };
    }
    const raw = readFileSync(this.auditLogPath, 'utf-8').trim();
    if (!raw) return { ok: true, entryCount: 0 };
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let expectedPrev = 'GENESIS';
    let expectedSeq = 1;
    for (let i = 0; i < lines.length; i++) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(lines[i]) as Record<string, unknown>;
      } catch {
        return { ok: false, entryCount: i, error: `malformed JSON at audit line ${i + 1}` };
      }
      const { auditHash, ...rest } = parsed;
      if (typeof auditHash !== 'string' || parsed.auditSeq !== expectedSeq || parsed.prevAuditHash !== expectedPrev) {
        return { ok: false, entryCount: i, error: `audit chain mismatch at line ${i + 1}` };
      }
      const recomputed = createHash('sha256').update(canonicalJson(rest), 'utf-8').digest('hex');
      if (recomputed !== auditHash) {
        return { ok: false, entryCount: i, error: `audit hash mismatch at line ${i + 1}` };
      }
      expectedPrev = auditHash;
      expectedSeq++;
    }
    return { ok: true, entryCount: lines.length };
  }

  lockPathForPlan(planId: string): string {
    return join(this.locksDir, `${this.safeId(planId)}.lock`);
  }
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
  if (!actorId) {
    throw new Error('Security error [INVALID_ACTOR]: actorId is required for human approval.');
  }
  // P2-78: Require explicit non-empty sessionId instead of silently substituting 'cli-tty'
  const sessionId = params.sessionId.trim();
  if (!sessionId) {
    throw new Error('Security error [INVALID_SESSION]: sessionId is required for human approval.');
  }
  // P1-75: Never allow re-approving a plan that already has a consumed approval
  const existingHistory = store.listApprovalsForPlan(params.plan.planId);
  if (existingHistory.some((a) => Boolean(a.consumedAt))) {
    throw new Error(
      `Security error [APPROVAL_ALREADY_CONSUMED]: plan ${params.plan.planId} already has a consumed approval and cannot be re-approved.`,
    );
  }
  // P2-77: Track whether approver matches planner and optionally enforce independent actor
  const sameActorAsPlanner = Boolean(params.plan.plannedBy && params.plan.plannedBy === actorId);
  if (params.enforceIndependentActor && sameActorAsPlanner) {
    throw new Error(
      `Security error [SAME_ACTOR_FORBIDDEN]: approver "${actorId}" must be independent from planner "${params.plan.plannedBy}".`,
    );
  }

  const now = params.now ?? new Date();
  const ttlMs = params.ttlMs ?? 10 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

  const record: ApprovalRecord = {
    approvalId: generateId('apr'),
    planId: params.plan.planId,
    planHash: params.plan.planHash,
    sourceHash: params.plan.sourceHash,
    actorId,
    sessionId,
    decision: params.decision,
    createdAt: now.toISOString(),
    expiresAt,
  };
  store.saveApproval(record);
  store.appendAudit({
    event: 'APPROVAL_RECORDED',
    approvalId: record.approvalId,
    planId: record.planId,
    planHash: record.planHash,
    sourceHash: record.sourceHash,
    actorId: record.actorId,
    sessionId: record.sessionId,
    decision: record.decision,
    sameActorAsPlanner,
    priorDecisionsCount: existingHistory.length,
    expiresAt: record.expiresAt,
  });
  return record;
}

const DEFAULT_STALE_LOCK_MS = 60_000;

function isLockStale(lockPath: string, nowMs: number, staleLockMs: number): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf-8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { createdAt?: string };
      if (parsed.createdAt) {
        const age = nowMs - Date.parse(parsed.createdAt);
        if (Number.isFinite(age)) return age > staleLockMs;
      }
    }
  } catch {
    // Fall through to mtime check
  }
  try {
    const st = statSync(lockPath);
    return nowMs - st.mtimeMs > staleLockMs;
  } catch {
    return false;
  }
}

/**
 * Atomically consumes a one-time human approval using an OS-level exclusive lock file (`wx`)
 * with stale-lock recovery (P1-73), token-verified lock release (P2-76), plus persisted `consumedAt`.
 * Under concurrent attempts, strictly one caller succeeds.
 */
export function consumeApprovalAtomic(
  store: WorkflowStore,
  params: {
    planId: string;
    expectedPlanHash: string;
    expectedSourceHash: string;
    now?: Date;
    staleLockMs?: number;
  },
): ApprovalRecord {
  const lockPath = store.lockPathForPlan(params.planId);
  const now = params.now ?? new Date();
  const staleLockMs = params.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockToken = generateId('lck');

  const acquireLock = (): number => {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(
        fd,
        JSON.stringify({ token: lockToken, pid: process.pid, createdAt: now.toISOString() }),
        'utf-8',
      );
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
    // P1-73: Reclaim stale lock left behind by a crashed process
    if (isLockStale(lockPath, now.getTime(), staleLockMs)) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process may have already removed it
      }
      store.appendAudit({
        event: 'STALE_LOCK_RECLAIMED',
        planId: params.planId,
        lockPath,
      });
      try {
        fd = acquireLock();
      } catch {
        throw new Error(
          `Security error [APPROVAL_ALREADY_CONSUMED]: approval for plan ${params.planId} is locked or already being consumed.`,
        );
      }
    } else {
      throw new Error(
        `Security error [APPROVAL_ALREADY_CONSUMED]: approval for plan ${params.planId} is locked or already being consumed.`,
      );
    }
  }

  try {
    const approval = store.getApproval(params.planId);
    if (!approval) {
      throw new Error(`Security error [APPROVAL_REQUIRED]: no human approval found for plan ${params.planId}.`);
    }
    if (approval.decision !== 'APPROVED') {
      throw new Error(`Security error [APPROVAL_${approval.decision}]: plan ${params.planId} was ${approval.decision}.`);
    }
    if (approval.consumedAt) {
      throw new Error(`Security error [APPROVAL_ALREADY_CONSUMED]: approval ${approval.approvalId} was already consumed.`);
    }
    if (now.getTime() > Date.parse(approval.expiresAt)) {
      throw new Error(`Security error [APPROVAL_EXPIRED]: approval ${approval.approvalId} expired at ${approval.expiresAt}.`);
    }
    if (approval.planHash !== params.expectedPlanHash) {
      throw new Error('Security error [PLAN_HASH_MISMATCH]: approval planHash does not match current plan.');
    }
    if (approval.sourceHash !== params.expectedSourceHash) {
      throw new Error('Security error [SOURCE_HASH_MISMATCH]: approval sourceHash does not match target project.');
    }

    const consumed: ApprovalRecord = {
      ...approval,
      consumedAt: now.toISOString(),
    };
    store.saveApproval(consumed);
    store.appendAudit({
      event: 'APPROVAL_CONSUMED',
      approvalId: consumed.approvalId,
      planId: consumed.planId,
      actorId: consumed.actorId,
      consumedAt: consumed.consumedAt,
    });
    return consumed;
  } finally {
    closeSync(fd);
    // P2-76: Only unlink if the lock file still carries our own token (eliminates TOCTOU)
    try {
      const current = JSON.parse(readFileSync(lockPath, 'utf-8')) as { token?: string };
      if (current.token === lockToken) {
        unlinkSync(lockPath);
      }
    } catch {
      // Already removed or unreadable
    }
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const VALID_DATASHEET_DECISIONS = new Set(['APPROVED', 'REVOKED', 'REJECTED']);
const MAX_DATASHEET_DOC_BYTES = 100 * 1024 * 1024; // 100 MiB safety cap
const APPROVAL_ID_RE = /^dsapr_[a-zA-Z0-9_-]{4,70}$/;

function sameCanonicalApprovalPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export interface TrustedLocalOperatorIdentity {
  readonly actorId: string;
  readonly identitySource: 'os_local_user';
  readonly host: string;
  readonly pid: number;
}

/**
 * Resolves the trusted local OS operator identity (single-machine boundary, reusing cmdApprove's
 * os.userInfo().username mechanism). Never accepts caller-forged actorId strings.
 */
export function resolveTrustedLocalOperator(): TrustedLocalOperatorIdentity {
  let username = '';
  try {
    username = userInfo().username?.trim() || '';
  } catch {
    username = '';
  }
  if (!username) {
    throw new Error('Security error [OPERATOR_IDENTITY_UNAVAILABLE]: failed to resolve local OS operator username.');
  }
  return {
    actorId: username,
    identitySource: 'os_local_user',
    host: hostname(),
    pid: process.pid,
  };
}

export interface VerifiedDatasheetDocument {
  readonly canonicalPath: string;
  readonly byteLength: number;
  readonly sha256: string;
}

const PDF_MAGIC_HEADER = Buffer.from('%PDF-', 'ascii');

/**
 * Verifies a real PDF datasheet file on disk and computes its actual SHA-256 digest.
 * Enforces:
 * - `.pdf` extension (case-insensitive)
 * - `%PDF-` file header magic bytes (format gate only; does NOT parse full PDF body semantics)
 * - non-empty regular file <= 100 MiB
 * - no symlinks/junctions and no UNC paths
 * - exact SHA-256 verification against optional `expectedSha256`
 * Manual human review of electrical parameters against the real PDF content remains mandatory.
 */
export function verifyDatasheetDocumentFile(
  documentPath: string,
  options?: { expectedSha256?: string },
): VerifiedDatasheetDocument {
  if (typeof documentPath !== 'string' || !documentPath.trim() || documentPath.includes('\0')) {
    throw new Error('Security error [INVALID_DOCUMENT_PATH]: documentPath must be a non-empty file path.');
  }
  if (isUncPath(documentPath)) {
    throw new Error(`Security error [UNC_PATH_REJECTED]: datasheet documentPath cannot be a UNC path: ${documentPath}`);
  }
  const abs = stripWinPrefix(resolve(documentPath.trim()));
  if (extname(abs).toLowerCase() !== '.pdf') {
    throw new Error(
      `Security error [INVALID_DOCUMENT_FORMAT]: datasheet document must have a .pdf extension (received "${basename(abs)}").`,
    );
  }
  if (!existsSync(abs)) {
    throw new Error(`Security error [DOCUMENT_NOT_FOUND]: datasheet document file does not exist: ${abs}`);
  }
  assertNoSymlinksAlongPath(abs, 'datasheet documentPath');
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Security error [INVALID_DOCUMENT_FILE]: datasheet document must be a regular file: ${abs}`);
  }
  if (st.size <= 0) {
    throw new Error(`Security error [EMPTY_DOCUMENT_FILE]: datasheet document file cannot be empty (0 bytes): ${abs}`);
  }
  if (st.size > MAX_DATASHEET_DOC_BYTES) {
    throw new Error(`Security error [DOCUMENT_TOO_LARGE]: datasheet document exceeds ${MAX_DATASHEET_DOC_BYTES} bytes.`);
  }
  const canonicalPath = stripWinPrefix(realpathSync(abs));
  const buf = readFileSync(canonicalPath);
  if (buf.byteLength < PDF_MAGIC_HEADER.byteLength || !buf.subarray(0, PDF_MAGIC_HEADER.byteLength).equals(PDF_MAGIC_HEADER)) {
    throw new Error(
      `Security error [INVALID_PDF_HEADER]: datasheet document does not begin with a valid "%PDF-" header: ${canonicalPath}`,
    );
  }
  const sha256 = createHash('sha256').update(buf).digest('hex').toLowerCase();

  if (options?.expectedSha256 !== undefined) {
    const exp = options.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(exp) || exp !== sha256) {
      throw new Error(
        `Security error [DOCUMENT_HASH_MISMATCH]: actual file SHA-256 (${sha256}) does not match expected documentSha256 (${exp}).`,
      );
    }
  }

  return { canonicalPath, byteLength: buf.byteLength, sha256 };
}

/**
 * Computes HMAC-SHA256 over canonicalJson(recordWithoutMac) using the store's OS-protected key.
 */
function computeDatasheetApprovalMac(
  key: Buffer,
  recordWithoutMac: Omit<DatasheetProfileApprovalRecord, 'recordMac'>,
): string {
  return createHmac('sha256', key).update(canonicalJson(recordWithoutMac), 'utf-8').digest('hex').toLowerCase();
}

function validateDatasheetApprovalRecordSchema(
  raw: unknown,
  expectedFileApprovalId: string,
): { ok: true; record: DatasheetProfileApprovalRecord } | { ok: false; code: string; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'approval record is not a plain object' };
  }
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== 1) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'unsupported approval schemaVersion' };
  }
  if (typeof r.approvalId !== 'string' || !APPROVAL_ID_RE.test(r.approvalId)) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid approvalId format' };
  }
  if (r.approvalId !== expectedFileApprovalId) {
    return { ok: false, code: 'APPROVAL_FILENAME_MISMATCH', reason: `filename "${expectedFileApprovalId}.json" does not match approvalId "${r.approvalId}"` };
  }
  for (const field of [
    'projectId',
    'projectPath',
    'profileId',
    'documentPath',
    'documentSource',
    'documentRevision',
    'actorId',
    'sessionId',
  ] as const) {
    if (typeof r[field] !== 'string' || !(r[field] as string).trim()) {
      return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: `missing or empty required field "${field}"` };
    }
  }
  if (r.identitySource !== 'os_local_user') {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid or missing identitySource' };
  }
  if (typeof r.decision !== 'string' || !VALID_DATASHEET_DECISIONS.has(r.decision)) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: `invalid decision "${String(r.decision)}"` };
  }
  if (typeof r.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(r.createdAt) || Number.isNaN(Date.parse(r.createdAt))) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid createdAt ISO timestamp' };
  }
  if (r.expiresAt !== undefined && (typeof r.expiresAt !== 'string' || Number.isNaN(Date.parse(r.expiresAt)))) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid expiresAt ISO timestamp' };
  }
  if (typeof r.profileSha256 !== 'string' || !SHA256_HEX_RE.test(r.profileSha256)) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid profileSha256' };
  }
  if (typeof r.documentSha256 !== 'string' || !SHA256_HEX_RE.test(r.documentSha256)) {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid documentSha256' };
  }
  if (r.macAlgorithm !== 'hmac-sha256') {
    return { ok: false, code: 'APPROVAL_MAC_MISSING', reason: 'missing or unsupported macAlgorithm' };
  }
  if (r.keyProtection !== 'windows-dpapi-current-user' && r.keyProtection !== 'posix-0600-keyfile') {
    return { ok: false, code: 'APPROVAL_SCHEMA_INVALID', reason: 'invalid keyProtection metadata' };
  }
  if (typeof r.recordMac !== 'string' || !SHA256_HEX_RE.test(r.recordMac)) {
    return { ok: false, code: 'APPROVAL_MAC_MISSING', reason: 'missing or malformed recordMac' };
  }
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

/**
 * Unforgeable module-private WeakMap brand minted exclusively by `executeInteractiveDatasheetApproval()`
 * after interactive human TTY confirmation. Arbitrary callers or forged JSON can never mint this token.
 */
export interface DatasheetHumanConfirmationToken {
  readonly __brand: 'DatasheetHumanConfirmationToken';
  readonly sessionId: string;
}

const TRUSTED_DATASHEET_CONFIRMATIONS = new WeakMap<DatasheetHumanConfirmationToken, InternalConfirmationState>();

function mintConfirmationToken(state: InternalConfirmationState): DatasheetHumanConfirmationToken {
  const token: DatasheetHumanConfirmationToken = Object.freeze({
    __brand: 'DatasheetHumanConfirmationToken',
    sessionId: state.sessionId,
  });
  TRUSTED_DATASHEET_CONFIRMATIONS.set(token, state);
  return token;
}

const SUSPICIOUS_PLACEHOLDER_SOURCE_RE = /^(?:fake|dummy|test-only-placeholder|n\/a|none|unknown|todo|tbd|\.+|-+)$/i;

const FORBIDDEN_APPROVAL_OVERRIDE_KEYS: ReadonlyArray<string> = [
  'isTTY',
  'stdinIsTTY',
  'stdoutIsTTY',
  'askConfirmation',
  'print',
  'readConfirmation',
  'writeOutput',
  'permissionOps',
];

export interface InteractiveDatasheetApprovalParams {
  store: WorkflowStore;
  projectPath: string;
  profile: Record<string, unknown>;
  documentPath: string;
  documentSource?: string;
  documentRevision?: string;
  decision?: 'APPROVED' | 'REVOKED';
  /** Explicitly rejected fail-closed if true (blocks --yes / -y automation bypass). */
  nonInteractiveYes?: boolean;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  ttlMs?: number;
  now?: Date;
  notes?: string;
  /** Optional operator-override guard; any forged actorId !== OS userInfo().username is rejected fail-closed. */
  actorId?: string;
  /** Optional sessionId guard; any caller-supplied sessionId is rejected fail-closed. */
  sessionId?: string;
  /** Optional caller-asserted documentSha256; if supplied and != actual file hash, rejected fail-closed. */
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

/**
 * Production human-in-the-loop interactive approval workflow for project datasheet profiles.
 * Enforces:
 * 1. Rejects any programmatic override (`isTTY`, `askConfirmation`, `print`, `permissionOps`, etc.) at runtime.
 * 2. Inspects real `process.stdin.isTTY === true && process.stdout.isTTY === true` directly.
 * 3. Rejects --yes / non-interactive bypass.
 * 4. Writes summary directly to `process.stdout` and reads confirmation phrase directly from `process.stdin`.
 * 5. Enforces physical isolation + fail-closed OS ACL hardening + real `.pdf` (`%PDF-`) SHA-256 verification.
 * 6. Records HMAC-SHA256-protected approval strictly outside the target project.
 */
export async function executeInteractiveDatasheetApproval(
  params: InteractiveDatasheetApprovalParams,
): Promise<InteractiveDatasheetApprovalResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('Security error [INVALID_APPROVAL_PARAMS]: approval parameters must be a plain object.');
  }
  const rawRecord = params as unknown as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_APPROVAL_OVERRIDE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawRecord, forbiddenKey) && rawRecord[forbiddenKey] !== undefined) {
      throw new Error(
        `Security error [PROGRAMMATIC_APPROVAL_OVERRIDE_FORBIDDEN]: production executeInteractiveDatasheetApproval() forbids caller-supplied "${forbiddenKey}"; real interactive TTY I/O is mandatory.`,
      );
    }
  }
  if (params.nonInteractiveYes) {
    throw new Error(
      'Security error [NON_INTERACTIVE_APPROVAL_FORBIDDEN]: --yes / -y is forbidden for datasheet profile approval.',
    );
  }
  if (process.stdin.isTTY !== true) {
    throw new Error(
      'Security error [TTY_REQUIRED]: stdin is not an interactive TTY (piped or redirected input is forbidden for datasheet profile approval).',
    );
  }
  if (process.stdout.isTTY !== true) {
    throw new Error(
      'Security error [TTY_REQUIRED]: stdout is not an interactive TTY (redirected output is forbidden; approval summary must be displayed on a real terminal).',
    );
  }

  const operator = resolveTrustedLocalOperator();
  if (params.actorId !== undefined && params.actorId.trim() !== operator.actorId) {
    throw new Error(
      `Security error [FORGED_ACTOR_IDENTITY]: caller actorId "${params.actorId}" does not match trusted local OS operator "${operator.actorId}".`,
    );
  }
  if (params.sessionId !== undefined) {
    throw new Error(
      'Security error [FORGED_SESSION_IDENTITY]: caller-supplied sessionId is forbidden; interactive TTY sessionId is minted internally.',
    );
  }

  if (!params.profile || typeof params.profile !== 'object' || Array.isArray(params.profile)) {
    throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profile must be a plain object.');
  }
  const profileId = typeof params.profile.profileId === 'string' ? params.profile.profileId.trim() : '';
  if (!profileId || profileId.length > 128) {
    throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profileId is required.');
  }

  // Enforce physical stateDir-vs-project isolation AND fail-closed OS ACL hardening BEFORE reading or writing approvals
  const { realProjectDir } = params.store.assertIsolatedFromProject(
    params.projectPath,
    params.allowedRoots,
    params.enforceAllowedRoots ?? true,
  );
  params.store.hardenApprovalStorePermissions();

  const projectId = basename(realProjectDir);
  const profileSha256 = computeDatasheetProfileHash(params.profile);

  // Verify real PDF datasheet document file on disk and cross-check any declared documentSha256
  const profileDeclaredSha =
    typeof params.profile.documentSha256 === 'string' && params.profile.documentSha256.trim()
      ? params.profile.documentSha256.trim()
      : undefined;
  const verifiedDoc = verifyDatasheetDocumentFile(params.documentPath, {
    expectedSha256: params.expectedDocumentSha256,
  });
  if (profileDeclaredSha && profileDeclaredSha.toLowerCase() !== verifiedDoc.sha256) {
    throw new Error(
      `Security error [DOCUMENT_HASH_MISMATCH]: profile.documentSha256 (${profileDeclaredSha}) does not match actual datasheet file SHA-256 (${verifiedDoc.sha256}).`,
    );
  }

  const documentSource = (
    params.documentSource ??
    (typeof params.profile.documentSource === 'string' ? params.profile.documentSource : '')
  ).trim();
  const documentRevision = (
    params.documentRevision ??
    (typeof params.profile.documentRevision === 'string' ? params.profile.documentRevision : '')
  ).trim();
  if (!documentSource || documentSource.length < 3 || SUSPICIOUS_PLACEHOLDER_SOURCE_RE.test(documentSource)) {
    throw new Error(
      `Security error [INVALID_DOCUMENT_SOURCE]: documentSource "${documentSource}" is empty or a rejected placeholder; provide the real manufacturer/document title for manual verification.`,
    );
  }
  if (!documentRevision || SUSPICIOUS_PLACEHOLDER_SOURCE_RE.test(documentRevision)) {
    throw new Error(
      `Security error [INVALID_DOCUMENT_REVISION]: documentRevision "${documentRevision}" is empty or a rejected placeholder.`,
    );
  }

  const requestedDecision = params.decision ?? 'APPROVED';
  const mintedSessionId = `tty-${operator.pid}-${randomBytes(4).toString('hex')}`;
  const confirmationPhrase = `${requestedDecision === 'REVOKED' ? 'REVOKE' : 'APPROVE'} ${profileId} ${profileSha256.slice(0, 12)}`;
  const trustScopeDescription =
    requestedDecision === 'REVOKED'
      ? `Revokes PROJECT_APPROVED trust for profile "${profileId}" (SHA-256 ${profileSha256.slice(0, 16)}...) in project "${projectId}" only.`
      : `Grants PROJECT_APPROVED trust ONLY to project "${realProjectDir}" and ONLY while profile "${profileId}" canonical SHA-256 equals ${profileSha256}. Rule-level constraint checks remain enforced; electrical parameters must be manually verified against the real datasheet PDF.`;

  const summary: InteractiveDatasheetApprovalSummary = {
    canonicalProjectPath: realProjectDir,
    projectId,
    profileId,
    profileSha256,
    documentPath: verifiedDoc.canonicalPath,
    documentByteLength: verifiedDoc.byteLength,
    documentSha256: verifiedDoc.sha256,
    documentSource,
    documentRevision,
    actorId: operator.actorId,
    identitySource: operator.identitySource,
    sessionId: mintedSessionId,
    requestedDecision,
    confirmationPhrase,
    trustScopeDescription,
  };

  const summaryLines = [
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
  ];
  for (const line of summaryLines) {
    process.stdout.write(`${line}\n`);
  }

  const promptText = `\n请输入完整确认短语 "${confirmationPhrase}" 确认，或输入 "REJECT" 拒绝：`;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer = '';
  try {
    answer = (await rl.question(promptText)).trim();
  } finally {
    rl.close();
  }

  if (answer !== confirmationPhrase) {
    const cancelDecision: 'REJECTED' | 'CANCELLED' = answer.toUpperCase() === 'REJECT' ? 'REJECTED' : 'CANCELLED';
    params.store.appendAudit({
      event: 'DATASHEET_PROFILE_APPROVAL_CANCELLED',
      projectId,
      profileId,
      profileSha256,
      documentSha256: verifiedDoc.sha256,
      actorId: operator.actorId,
      identitySource: operator.identitySource,
      sessionId: mintedSessionId,
      decision: cancelDecision,
    });
    return {
      approved: false,
      decision: cancelDecision,
      summary,
    };
  }

  const token = mintConfirmationToken({
    actorId: operator.actorId,
    sessionId: mintedSessionId,
    canonicalProjectPath: realProjectDir,
    profileId,
    profileSha256,
    documentPath: verifiedDoc.canonicalPath,
    documentSha256: verifiedDoc.sha256,
    decision: requestedDecision,
  });

  const record = recordDatasheetProfileApproval(params.store, {
    projectPath: realProjectDir,
    allowedRoots: params.allowedRoots,
    enforceAllowedRoots: params.enforceAllowedRoots,
    profile: params.profile,
    documentPath: verifiedDoc.canonicalPath,
    documentSource,
    documentRevision,
    documentSha256: verifiedDoc.sha256,
    actorId: operator.actorId,
    sessionId: mintedSessionId,
    decision: requestedDecision,
    ttlMs: params.ttlMs,
    now: params.now,
    notes: params.notes,
    confirmationToken: token,
  });

  return {
    approved: requestedDecision === 'APPROVED',
    decision: requestedDecision,
    record,
    summary,
  };
}

/**
 * Records an independent, out-of-project, HMAC-SHA256-authenticated datasheet profile approval.
 * Strictly requires:
 * - an unforgeable `confirmationToken` minted by `executeInteractiveDatasheetApproval()`
 * - trusted local OS operator identity matching `resolveTrustedLocalOperator().actorId`
 * - real existing `documentPath` whose actual file SHA-256 matches `documentSha256` & `profile.documentSha256`
 * - physical isolation of `store.stateDir` (and `OHMWATCH_TMP_DIR`) from the target project.
 */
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
    throw new Error(
      'Security error [HUMAN_CONFIRMATION_REQUIRED]: datasheet profile approval requires a verified interactive TTY human confirmation token.',
    );
  }
  // Consume one-time confirmation token immediately
  TRUSTED_DATASHEET_CONFIRMATIONS.delete(params.confirmationToken);

  const operator = resolveTrustedLocalOperator();
  if (params.actorId !== undefined && params.actorId.trim() !== operator.actorId) {
    throw new Error(
      `Security error [FORGED_ACTOR_IDENTITY]: actorId "${params.actorId}" does not match local OS operator "${operator.actorId}".`,
    );
  }
  if (tokenState.actorId !== operator.actorId) {
    throw new Error('Security error [FORGED_ACTOR_IDENTITY]: confirmation token actor mismatch.');
  }
  if (params.sessionId !== undefined && params.sessionId.trim() !== tokenState.sessionId) {
    throw new Error(
      `Security error [FORGED_SESSION_IDENTITY]: sessionId "${params.sessionId}" does not match minted TTY session.`,
    );
  }
  if (params.decision !== tokenState.decision) {
    throw new Error('Security error [DECISION_MISMATCH]: decision does not match human-confirmed decision.');
  }

  const documentSource = params.documentSource.trim();
  const documentRevision = params.documentRevision.trim();
  if (!documentSource || !documentRevision) {
    throw new Error(
      'Security error [INVALID_DOCUMENT_PROVENANCE]: documentSource and documentRevision are required for datasheet approval.',
    );
  }
  if (!params.profile || typeof params.profile !== 'object' || Array.isArray(params.profile)) {
    throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profile must be a plain object.');
  }
  const profileId = typeof params.profile.profileId === 'string' ? params.profile.profileId.trim() : '';
  if (!profileId || profileId.length > 128) {
    throw new Error('Security error [INVALID_DATASHEET_PROFILE]: profileId is required.');
  }

  const { realProjectDir: canonicalProjectPath } = store.assertIsolatedFromProject(
    params.projectPath,
    params.allowedRoots,
    params.enforceAllowedRoots ?? true,
  );
  if (!sameCanonicalApprovalPath(canonicalProjectPath, tokenState.canonicalProjectPath)) {
    throw new Error('Security error [PROJECT_MISMATCH]: approval projectPath does not match confirmed project.');
  }

  const profileSha256 = computeDatasheetProfileHash(params.profile);
  if (profileId !== tokenState.profileId || profileSha256 !== tokenState.profileSha256) {
    throw new Error('Security error [PROFILE_HASH_MISMATCH]: profile changed between confirmation and recording.');
  }

  // Re-verify real datasheet document file bytes on disk
  const verifiedDoc = verifyDatasheetDocumentFile(params.documentPath, {
    expectedSha256: params.documentSha256 ?? tokenState.documentSha256,
  });
  if (verifiedDoc.sha256 !== tokenState.documentSha256) {
    throw new Error('Security error [DOCUMENT_HASH_MISMATCH]: document changed between confirmation and recording.');
  }
  const profileDeclaredSha =
    typeof params.profile.documentSha256 === 'string' && params.profile.documentSha256.trim()
      ? params.profile.documentSha256.trim().toLowerCase()
      : undefined;
  if (profileDeclaredSha && profileDeclaredSha !== verifiedDoc.sha256) {
    throw new Error(
      `Security error [DOCUMENT_HASH_MISMATCH]: profile.documentSha256 does not match actual datasheet file SHA-256.`,
    );
  }

  const projectId = basename(canonicalProjectPath);
  const now = params.now ?? new Date();
  const expiresAt =
    params.ttlMs !== undefined && Number.isFinite(params.ttlMs) && params.ttlMs > 0
      ? new Date(now.getTime() + params.ttlMs).toISOString()
      : undefined;

  const { key, protection } = store.getOrCreateApprovalHmacKey();
  const unsignedRecord: Omit<DatasheetProfileApprovalRecord, 'recordMac'> = {
    schemaVersion: 1,
    approvalId: generateId('dsapr'),
    projectId,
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
  const recordMac = computeDatasheetApprovalMac(key, unsignedRecord);
  const record: DatasheetProfileApprovalRecord = {
    ...unsignedRecord,
    recordMac,
  };

  store.saveDatasheetApproval(record);
  store.appendAudit({
    event: 'DATASHEET_PROFILE_APPROVAL_RECORDED',
    approvalId: record.approvalId,
    projectId: record.projectId,
    profileId: record.profileId,
    profileSha256: record.profileSha256,
    documentSource: record.documentSource,
    documentRevision: record.documentRevision,
    documentSha256: record.documentSha256,
    actorId: record.actorId,
    identitySource: record.identitySource,
    sessionId: record.sessionId,
    decision: record.decision,
    macAlgorithm: record.macAlgorithm,
    keyProtection: record.keyProtection,
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
  });

  return record;
}

export interface DatasheetProfileApprovalVerification {
  readonly approved: boolean;
  readonly approval?: DatasheetProfileApprovalRecord;
  readonly reason: string;
}

/**
 * Verifies whether a project datasheet profile has a cryptographically intact (HMAC-SHA256),
 * schema-valid, unexpired, non-revoked, project-bound, and SHA-256-bound approval record
 * in an isolated out-of-project WorkflowStore.
 * Default without any matching valid approval record is strictly fail-closed (`approved: false`).
 * Throws immediately if `store.stateDir` (or `OHMWATCH_TMP_DIR`) overlaps the target project.
 */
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
  // Hard security boundary: reject stateDir or OHMWATCH_TMP_DIR inside/overlapping target project
  const { realProjectDir: canonicalProjectPath } = store.assertIsolatedFromProject(
    params.projectPath,
    params.allowedRoots,
    params.enforceAllowedRoots ?? true,
  );
  const projectId = params.projectId?.trim() || basename(canonicalProjectPath);
  if (projectId !== basename(canonicalProjectPath)) {
    return { approved: false, reason: 'PROJECT_IDENTITY_MISMATCH' };
  }

  if (!existsSync(store.datasheetApprovalsDir)) {
    return { approved: false, reason: 'NO_APPROVAL_RECORD' };
  }

  let fileNames: string[];
  try {
    fileNames = readdirSync(store.datasheetApprovalsDir)
      .filter((n) => n.endsWith('.json'))
      .sort();
  } catch {
    return { approved: false, reason: 'APPROVAL_STORE_UNREADABLE' };
  }

  if (fileNames.length === 0) {
    return { approved: false, reason: 'NO_APPROVAL_RECORD' };
  }

  // Load existing OS-protected HMAC key WITHOUT creating one (pre-planted approvals without key fail closed!)
  let keyInfo: { key: Buffer; protection: DatasheetApprovalKeyProtection } | null;
  try {
    keyInfo = store.loadExistingApprovalHmacKey();
  } catch (err) {
    store.appendAudit({
      event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
      projectId,
      profileId: params.profileId,
      reason: 'APPROVAL_KEY_INVALID',
      detail: err instanceof Error ? err.message : String(err),
    });
    return { approved: false, reason: 'APPROVAL_KEY_INVALID' };
  }

  if (!keyInfo) {
    store.appendAudit({
      event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
      projectId,
      profileId: params.profileId,
      reason: 'APPROVAL_KEY_MISSING_FOR_EXISTING_RECORDS',
    });
    return { approved: false, reason: 'APPROVAL_KEY_MISSING_FOR_EXISTING_RECORDS' };
  }

  const verifiedAllForProfile: DatasheetProfileApprovalRecord[] = [];
  const seenIds = new Set<string>();

  for (const name of fileNames) {
    const fullPath = join(store.datasheetApprovalsDir, name);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      store.appendAudit({
        event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
        projectId,
        profileId: params.profileId,
        fileName: name,
        reason: 'APPROVAL_SYMLINK_REJECTED',
      });
      return { approved: false, reason: 'APPROVAL_SYMLINK_REJECTED' };
    }
    let rawObj: unknown;
    try {
      rawObj = JSON.parse(readFileSync(fullPath, 'utf-8'));
    } catch {
      store.appendAudit({
        event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
        projectId,
        profileId: params.profileId,
        fileName: name,
        reason: 'APPROVAL_JSON_CORRUPTED',
      });
      return { approved: false, reason: 'APPROVAL_JSON_CORRUPTED' };
    }

    const expectedFileId = name.slice(0, -'.json'.length);
    const schemaCheck = validateDatasheetApprovalRecordSchema(rawObj, expectedFileId);
    if (!schemaCheck.ok) {
      store.appendAudit({
        event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
        projectId,
        profileId: params.profileId,
        fileName: name,
        reason: schemaCheck.code,
        detail: schemaCheck.reason,
      });
      return { approved: false, reason: schemaCheck.code };
    }
    const rec = schemaCheck.record;
    if (seenIds.has(rec.approvalId)) {
      store.appendAudit({
        event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
        projectId,
        profileId: params.profileId,
        approvalId: rec.approvalId,
        reason: 'DUPLICATE_APPROVAL_ID',
      });
      return { approved: false, reason: 'DUPLICATE_APPROVAL_ID' };
    }
    seenIds.add(rec.approvalId);

    // Cryptographic HMAC-SHA256 verification (constant-time comparison)
    const { recordMac, ...unsigned } = rec;
    const expectedMac = computeDatasheetApprovalMac(keyInfo.key, unsigned);
    const actualBuf = Buffer.from(recordMac.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedMac, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      store.appendAudit({
        event: 'DATASHEET_APPROVAL_TAMPER_DETECTED',
        projectId,
        profileId: params.profileId,
        approvalId: rec.approvalId,
        fileName: name,
        reason: 'APPROVAL_MAC_INVALID',
      });
      return { approved: false, reason: 'APPROVAL_MAC_INVALID' };
    }

    if (rec.profileId === params.profileId) {
      verifiedAllForProfile.push(rec);
    }
  }

  verifiedAllForProfile.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));

  if (verifiedAllForProfile.length === 0) {
    return { approved: false, reason: 'NO_APPROVAL_RECORD' };
  }

  // Strictly match BOTH projectId AND canonical projectPath (blocks cross-project & basename collisions)
  const forThisProject = verifiedAllForProfile.filter(
    (rec) => rec.projectId === projectId && sameCanonicalApprovalPath(rec.projectPath, canonicalProjectPath),
  );

  if (forThisProject.length === 0) {
    const crossProjectSameHash = verifiedAllForProfile.some(
      (rec) => rec.profileSha256 === params.profileSha256 && rec.decision === 'APPROVED',
    );
    return {
      approved: false,
      reason: crossProjectSameHash ? 'CROSS_PROJECT_APPROVAL_DENIED' : 'NO_APPROVAL_FOR_PROJECT',
    };
  }

  const exactMatches = forThisProject.filter((rec) => rec.profileSha256 === params.profileSha256);
  if (exactMatches.length === 0) {
    return { approved: false, reason: 'PROFILE_HASH_MISMATCH_AFTER_MODIFICATION' };
  }

  // Latest append-only decision for this exact (project, profileId, profileSha256)
  const latest = exactMatches[exactMatches.length - 1];
  if (latest.decision !== 'APPROVED') {
    return { approved: false, reason: `APPROVAL_${latest.decision}` };
  }

  const now = params.now ?? new Date();
  if (latest.expiresAt && now.getTime() > Date.parse(latest.expiresAt)) {
    return { approved: false, reason: 'APPROVAL_EXPIRED' };
  }

  return { approved: true, approval: latest, reason: 'APPROVED' };
}
