// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';

let sessionKey: Buffer | undefined;

export function projectProofV1(path: string, sourceHash: string): string {
  sessionKey ??= randomBytes(32);
  return 'pp1_' + createHmac('sha256', sessionKey)
    .update(realpathSync(path) + '\n' + sourceHash).digest('hex').slice(0, 32);
}

const sorted = (items: string[]) => [...new Set(items.filter(Boolean))].sort();
const upper = (value: string) => value.trim().toUpperCase();

export function boardDigest(snapshot: Pick<ProjectSnapshot, 'components' | 'nets'>): string {
  const refs = sorted(snapshot.components.map(c => upper(c.designator))).join(',');
  const groups = sorted(snapshot.nets.map(net => {
    const pins = sorted(net.pins.map(p => upper(p.designator) + '.' + upper(String(p.pinNumber))));
    return pins.length >= 2 ? pins.join('+') : '';
  })).join(';');
  return 'bd1_' + createHash('sha256').update('ohmwatch-bd1\n' + refs + '\n' + groups).digest('hex').slice(0, 24);
}
