import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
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

function redactAuditValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/(Bearer\s+|sk-|api[_-]?key[=:\s]+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redactAuditValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/token|secret|apikey|password|authorization/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactAuditValue(v);
      }
    }
    return out;
  }
  return value;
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
    writeFileSync(file, JSON.stringify(scan, null, 2), 'utf-8');
  }

  getScan(scanId: string): ScanRecord | null {
    const file = join(this.scansDir, `${this.safeId(scanId)}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf-8')) as ScanRecord;
  }

  savePlan(plan: FixPlan): void {
    const file = join(this.plansDir, `${this.safeId(plan.planId)}.json`);
    writeFileSync(file, JSON.stringify(plan, null, 2), 'utf-8');
  }

  getPlan(planId: string): FixPlan | null {
    const file = join(this.plansDir, `${this.safeId(planId)}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf-8')) as FixPlan;
  }

  saveApproval(approval: ApprovalRecord): void {
    const file = join(this.approvalsDir, `${this.safeId(approval.planId)}.json`);
    writeFileSync(file, JSON.stringify(approval, null, 2), 'utf-8');
  }

  getApproval(planId: string): ApprovalRecord | null {
    const file = join(this.approvalsDir, `${this.safeId(planId)}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf-8')) as ApprovalRecord;
  }

  saveRun(run: RunRecord): void {
    const file = join(this.runsDir, `${this.safeId(run.runId)}.json`);
    writeFileSync(file, JSON.stringify(run, null, 2), 'utf-8');
  }

  getRun(runId: string): RunRecord | null {
    const file = join(this.runsDir, `${this.safeId(runId)}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf-8')) as RunRecord;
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
  },
): ApprovalRecord {
  assertValidPlanIntegrity(params.plan);
  if (!params.actorId.trim()) {
    throw new Error('Security error [INVALID_ACTOR]: actorId is required for human approval.');
  }
  const now = params.now ?? new Date();
  const ttlMs = params.ttlMs ?? 10 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

  const record: ApprovalRecord = {
    approvalId: generateId('apr'),
    planId: params.plan.planId,
    planHash: params.plan.planHash,
    sourceHash: params.plan.sourceHash,
    actorId: params.actorId.trim(),
    sessionId: params.sessionId.trim() || 'cli-tty',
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
    decision: record.decision,
    expiresAt: record.expiresAt,
  });
  return record;
}

/**
 * Atomically consumes a one-time human approval using an OS-level exclusive lock file (`wx`)
 * plus persisted `consumedAt`. Under concurrent attempts, strictly one caller succeeds.
 */
export function consumeApprovalAtomic(
  store: WorkflowStore,
  params: {
    planId: string;
    expectedPlanHash: string;
    expectedSourceHash: string;
    now?: Date;
  },
): ApprovalRecord {
  const lockPath = store.lockPathForPlan(params.planId);
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx');
  } catch {
    throw new Error(`Security error [APPROVAL_ALREADY_CONSUMED]: approval for plan ${params.planId} is locked or already being consumed.`);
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
    const now = params.now ?? new Date();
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
    if (existsSync(lockPath)) {
      unlinkSync(lockPath);
    }
  }
}
