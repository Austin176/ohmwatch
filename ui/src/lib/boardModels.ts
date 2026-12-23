// SPDX-License-Identifier: AGPL-3.0-only
import type { Part } from './edaCircuit.ts';
import type { Binding } from './originalCircuit.ts';
import { publicPart } from './modelAdvice.ts';
import { passiveComponent } from './spice.ts';

export type Job = ReturnType<typeof deviceJob>;
export function deviceJob(p: Part) {
  const passive = passiveComponent(p);
  return {
    ...publicPart(p),
    manufacturer: p.manufacturer,
    footprint: p.footprint,
    datasheetUrl: p.datasheetUrl,
    pins: (p.pins ?? [])
      .map((q) => ({ number: q.number, name: q.name ?? '' }))
      .sort((a, b) => a.number.localeCompare(b.number)),
    basic: passive ? { kind: p.designator[0].toUpperCase(), value: passive.value } : undefined,
  };
}
export function modelKey(j: Partial<Job>) {
  return JSON.stringify([
    j.lcscId,
    j.partNumber,
    j.footprint,
    j.basic,
    j.pins,
    ...(/^(2N|BC\d|1N|STPS)/i.test(j.partNumber ?? '') ? [j.manufacturer] : []),
  ]);
}
export type Result = {
  reference?: {
    sha256: string;
    condition: string;
    stats: {
      samples: number;
      last?: number;
      vgs?: number[];
      peak?: number;
      low?: number;
      high?: number;
      warnings?: string[];
    };
  };
  validation?: {
    engine: string;
    revision: string;
    fingerprint: string;
    condition: string;
    verifiedAt: string;
  };
  pdf?: string;
  pages?: number;
  pdfHash?: string;
  archive?: string;
  archiveHash?: string;
  note: string;
  tested?: 'RLC' | 'AI' | 'SPICE';
  binding?: Binding;
  definition?: string;
  quote?: string;
};
export type LocalLibrary = Record<string, Result>;
export function groupParts(parts: Part[]) {
  const rows = new Map<string, { job: Job; ids: string[] }>();
  for (const p of parts) {
    const job = deviceJob(p);
    const key = modelKey(job);
    const row = rows.get(key) ?? { job, ids: [] };
    row.ids.push(p.designator);
    rows.set(key, row);
  }
  return rows;
}
