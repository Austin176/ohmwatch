import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { HttpInputError, readBoundedJson } from './requestGuard.ts';

import { validFocusField, type FocusField } from '../../src/focusFields.ts';
type Payload = Partial<Record<FocusField, string>>;
export type PendingFocus = Payload & { id: string; ambiguous?: boolean };

function reject(): never {
  throw new HttpInputError(400, 'Invalid focus request');
}

function validate(body: Record<string, unknown>) {
  const focus: Payload = {};
  for (const [key, raw] of Object.entries(body)) {
    if (!validFocusField(key, raw)) reject();
    focus[key as FocusField] = key === 'summary' ? raw : raw.trim();
  }
  if ((!focus.ref && !focus.net) || (focus.pin && !focus.ref)) reject();
  return focus;
}

export function isLoopback(ip: string | undefined): boolean {
  return ip === '127.0.0.1' || ip === '::1';
}

type Session = { projectId: string; projectPath: string; projectProof?: string; snapshot: { projectName: string } };

// A single expiring slot. Reading never consumes it. An old prompt cannot clear a newer one.
export function createHandoff(sessions?: () => Iterable<Session>) {
  let pending: PendingFocus | null = null;
  let expires = 0;
  return async (req: IncomingMessage, route: string) => {
    const ip = req.socket.remoteAddress;
    if (!isLoopback(ip)) throw new HttpInputError(403, 'Loopback only');
    if (Date.now() >= expires) pending = null;
    if (req.method === 'GET' && route === 'pending') {
      const name = pending?.project;
      if (name && sessions && !pending?.projectProof && !pending?.projectUuid && !pending?.boardDigest) {
        const paths = new Set([...sessions()].filter(s => s.projectId === name || s.snapshot.projectName === name)
          .map(s => s.projectPath));
        if (paths.size > 1) return { pending: { ...pending, ambiguous: true } };
      }
      return { pending };
    }
    if (req.method !== 'POST') reject();
    const body = await readBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    if (route === 'focus') {
      const focus = validate(body);
      if (focus.projectProof && sessions && ![...sessions()].some(s => s.projectProof === focus.projectProof)) reject();
      pending = { ...focus, id: randomUUID() };
      expires = Date.now() + 120_000;
      return { id: pending.id };
    }
    if (route !== 'consume' || Object.keys(body).length !== 1 || typeof body.id !== 'string') reject();
    if (!pending || body.id !== pending.id || Date.now() >= expires) throw new HttpInputError(409, 'Focus request expired');
    pending = null;
    return { consumed: true };
  };
}
