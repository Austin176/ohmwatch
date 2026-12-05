import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { AuditFinding } from '../analyzer/rules.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';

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
function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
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

export class WorkflowStore {
  readonly stateDir: string;
  readonly scansDir: string;
  readonly plansDir: string;
  readonly approvalsDir: string;
  readonly runsDir: string;
  readonly locksDir: string;
  readonly auditLogPath: string;

  constructor(stateDir?: string) {
    this.stateDir = resolve(
      stateDir ||
        process.env.OHMWATCH_STATE_DIR ||
        join(process.env.OHMWATCH_TMP_DIR || join(process.cwd(), '.ohmwatch-tmp'), 'state'),
    );
    this.scansDir = join(this.stateDir, 'scans');
    this.plansDir = join(this.stateDir, 'plans');
    this.approvalsDir = join(this.stateDir, 'approvals');
    this.runsDir = join(this.stateDir, 'runs');
    this.locksDir = join(this.stateDir, 'locks');
    this.auditLogPath = join(this.stateDir, 'audit.jsonl');

    for (const d of [this.stateDir, this.scansDir, this.plansDir, this.approvalsDir, this.runsDir, this.locksDir]) {
      mkdirSync(d, { recursive: true });
    }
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

  saveRun(run: RunRecord): void {
    const file = join(this.runsDir, `${this.safeId(run.runId)}.json`);
    atomicWriteJson(file, run);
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

  appendAudit(event: Record<string, unknown>): void {
    const sanitized = redactAuditValue({
      ts: new Date().toISOString(),
      ...event,
    });
    appendFileSync(this.auditLogPath, JSON.stringify(sanitized) + '\n', 'utf-8');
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
