// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, writeFileSync } from 'node:fs';
import { executeInteractiveDatasheetApproval, WorkflowStore } from '../../src/security/approval.ts';

interface ChildRequest {
  stateDir: string;
  projectPath: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  profile: Record<string, unknown>;
  documentPath: string;
  documentSource?: string;
  documentRevision?: string;
  decision?: 'APPROVED' | 'REVOKED';
  nonInteractiveYes?: boolean;
  ttlMs?: number;
  nowIso?: string;
  notes?: string;
  actorId?: string;
  sessionId?: string;
  expectedDocumentSha256?: string;
}

const reqPath = process.argv[2];
const resPath = process.argv[3];

async function run(): Promise<void> {
  if (!reqPath || !resPath) {
    throw new Error('Missing request or result path argument.');
  }
  const req = JSON.parse(readFileSync(reqPath, 'utf-8')) as ChildRequest;
  const store = new WorkflowStore(req.stateDir);
  const res = await executeInteractiveDatasheetApproval({
    store,
    projectPath: req.projectPath,
    allowedRoots: req.allowedRoots,
    enforceAllowedRoots: req.enforceAllowedRoots,
    profile: req.profile,
    documentPath: req.documentPath,
    documentSource: req.documentSource,
    documentRevision: req.documentRevision,
    decision: req.decision,
    nonInteractiveYes: req.nonInteractiveYes,
    ttlMs: req.ttlMs,
    now: req.nowIso ? new Date(req.nowIso) : undefined,
    notes: req.notes,
    actorId: req.actorId,
    sessionId: req.sessionId,
    expectedDocumentSha256: req.expectedDocumentSha256,
  });
  writeFileSync(resPath, JSON.stringify({ ok: true, result: res }), 'utf-8');
}

run().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (resPath) {
    writeFileSync(resPath, JSON.stringify({ ok: false, errorMessage: message }), 'utf-8');
  }
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
